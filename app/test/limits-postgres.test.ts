import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { postgresKv, postgresRateLimiter, type QueryExecutor } from "@/server/limits";
import { postgresJsExecutor } from "@/server/log";

const MIGRATION = readFileSync(new URL("../db/migrations/0002_limits_kv.sql", import.meta.url), "utf8");
const DROP = "drop table if exists rate_limit_hits, kv_entries cascade";

interface Backend {
  name: string;
  exec: QueryExecutor;
  run(sql: string): Promise<void>;
  close(): Promise<void>;
}

function pglite(): Backend {
  const db = new PGlite();
  return {
    name: "PGlite",
    exec: async (text, params) => (await db.query<Record<string, unknown>>(text, [...params])).rows,
    run: async (sql) => {
      await db.exec(sql);
    },
    close: () => db.close(),
  };
}

function server(url: string): Backend {
  // Several connections, so the concurrency tests really race.
  const sql = postgres(url, { max: 8, prepare: false, onnotice: () => {} });
  return {
    name: "Postgres server via postgres.js",
    exec: postgresJsExecutor(sql),
    run: async (text) => {
      await sql.unsafe(text);
    },
    close: () => sql.end({ timeout: 5 }),
  };
}

const BACKENDS: (() => Backend)[] = [pglite];
if (process.env.TEST_DATABASE_URL) {
  const url = process.env.TEST_DATABASE_URL;
  BACKENDS.push(() => server(url));
}

const MINUTE = 60_000;
const T0 = 1_797_091_200_000; // a window boundary (multiple of 60 s)
const never = () => 1; // no sweeps unless a test asks for one

for (const make of BACKENDS) {
  const b = make();
  afterAll(() => b.close());

  describe(`Postgres rate limiter on ${b.name}`, () => {
    beforeEach(async () => {
      await b.run(DROP);
      await b.run(MIGRATION);
    });

    it("the migration is idempotent", async () => {
      await b.run(MIGRATION);
    });

    it("allows max requests per window, then refuses with a retry time", async () => {
      let now = T0 + 5_000;
      const rl = postgresRateLimiter(b.exec, "attest", 3, MINUTE, { nowMs: () => now, random: never });
      for (let i = 0; i < 3; i++) expect(await rl.limit("1.2.3.4")).toEqual({ ok: true, retryAfterSecs: 0 });
      const refused = await rl.limit("1.2.3.4");
      expect(refused.ok).toBe(false);
      // Not the rest of this window (55 s): at the next window's start the 4 hits
      // here still count in full. Half of them have slid out 30 s later: 2 + 1 <= 3.
      expect(refused.retryAfterSecs).toBe(85);
      now += 1_000;
      expect((await rl.limit("1.2.3.4")).ok).toBe(false);
    });

    it("keys and prefixes are independent", async () => {
      const now = () => T0;
      const a = postgresRateLimiter(b.exec, "attest", 1, MINUTE, { nowMs: now, random: never });
      const q = postgresRateLimiter(b.exec, "quote", 1, MINUTE, { nowMs: now, random: never });
      expect((await a.limit("ip1")).ok).toBe(true);
      expect((await a.limit("ip2")).ok).toBe(true);
      expect((await q.limit("ip1")).ok).toBe(true);
      expect((await a.limit("ip1")).ok).toBe(false);
    });

    it("weighs the previous window like a sliding window", async () => {
      let now = T0;
      const rl = postgresRateLimiter(b.exec, "w", 4, MINUTE, { nowMs: () => now, random: never });
      for (let i = 0; i < 4; i++) expect((await rl.limit("k")).ok).toBe(true);
      // 15 s into the next window, 3/4 of the previous 4 hits still count: 3 + 1 = 4 allowed.
      now = T0 + MINUTE + 15_000;
      expect((await rl.limit("k")).ok).toBe(true);
      // 3 + 2 = 5 > 4. The next request adds itself: 4w + 2 + 1 <= 4 once w <= 1/4, at 45 s.
      const refused = await rl.limit("k");
      expect(refused).toEqual({ ok: false, retryAfterSecs: 30 });
      // At 45 s a quarter of the old hits counts: 1 + 3 (the refused call is counted too) = 4: allowed.
      now = T0 + MINUTE + 45_000;
      expect((await rl.limit("k")).ok).toBe(true);
      expect((await rl.limit("k")).ok).toBe(false); // 1 + 4 = 5
      // Halfway through the window after: 4 * 0.5 + 1 = 3: allowed.
      now = T0 + 2 * MINUTE + 30_000;
      expect((await rl.limit("k")).ok).toBe(true);
    });

    it("lets exactly max of many concurrent requests through", async () => {
      const rl = postgresRateLimiter(b.exec, "race", 6, MINUTE, { nowMs: () => T0 + 1_000, random: never });
      const results = await Promise.all(Array.from({ length: 25 }, () => rl.limit("same-ip")));
      expect(results.filter((r) => r.ok)).toHaveLength(6);
    });

    it("sweeps windows older than an hour, for every prefix, in the background", async () => {
      let now = T0;
      const rl = postgresRateLimiter(b.exec, "s", 5, MINUTE, { nowMs: () => now, random: never });
      await rl.limit("old");
      await postgresRateLimiter(b.exec, "other", 5, 10 * MINUTE, { nowMs: () => now, random: never }).limit("x");
      now = T0 + 30 * MINUTE;
      await rl.limit("recent");
      now = T0 + 61 * MINUTE;
      const sweeping = postgresRateLimiter(b.exec, "s", 5, MINUTE, { nowMs: () => now, random: () => 0 });
      await sweeping.limit("new");
      await expect
        .poll(async () => (await b.exec("select key from rate_limit_hits order by key", [])).map((r) => r.key))
        .toEqual(["s:new", "s:recent"]);
    });

    it("P6: a client that keeps hammering stays refused without a write per request", async () => {
      const rl = postgresRateLimiter(b.exec, "h", 3, MINUTE, { nowMs: () => T0 + 1_000, random: never });
      const results = [];
      for (let i = 0; i < 30; i++) results.push(await rl.limit("ip"));
      expect(results.filter((r) => r.ok)).toHaveLength(3);
      const rows = await b.exec("select hits from rate_limit_hits where key = 'h:ip'", []);
      expect(rows.map((r) => Number(r.hits))).toEqual([4]);
    });
  });

  describe(`Postgres KV store on ${b.name}`, () => {
    beforeEach(async () => {
      await b.run(DROP);
      await b.run(MIGRATION);
    });

    it("gets what it set until the entry expires", async () => {
      let now = T0;
      const kv = postgresKv(b.exec, { nowMs: () => now, random: never });
      expect(await kv.get("deal")).toBeNull();
      await kv.set("deal", '{"a":1}', 10_000);
      expect(await kv.get("deal")).toBe('{"a":1}');
      await kv.set("deal", '{"a":2}', 10_000);
      expect(await kv.get("deal")).toBe('{"a":2}');
      now += 10_000;
      expect(await kv.get("deal")).toBeNull();
    });

    it("setIfAbsent takes a missing or expired key, never a live one", async () => {
      let now = T0;
      const kv = postgresKv(b.exec, { nowMs: () => now, random: never });
      expect(await kv.setIfAbsent("lock", "1", 5_000)).toBe(true);
      expect(await kv.setIfAbsent("lock", "2", 5_000)).toBe(false);
      expect(await kv.get("lock")).toBe("1");
      now += 5_000;
      expect(await kv.setIfAbsent("lock", "3", 5_000)).toBe(true);
      expect(await kv.get("lock")).toBe("3");
      await kv.del("lock");
      expect(await kv.setIfAbsent("lock", "4", 5_000)).toBe(true);
    });

    it("B14: delIfEquals removes a lock only for the token that holds it", async () => {
      let now = T0;
      const kv = postgresKv(b.exec, { nowMs: () => now, random: never });
      expect(await kv.setIfAbsent("lock", "a", 5_000)).toBe(true);
      now += 5_000; // A's lock expires; B takes it
      expect(await kv.setIfAbsent("lock", "b", 5_000)).toBe(true);
      expect(await kv.delIfEquals("lock", "a")).toBe(false);
      expect(await kv.get("lock")).toBe("b");
      expect(await kv.delIfEquals("lock", "b")).toBe(true);
      expect(await kv.get("lock")).toBeNull();
    });

    it("only one of many concurrent setIfAbsent calls wins", async () => {
      const kv = postgresKv(b.exec, { nowMs: () => T0, random: never });
      const wins = await Promise.all(Array.from({ length: 20 }, (_, i) => kv.setIfAbsent("deal-lock", String(i), 5_000)));
      expect(wins.filter(Boolean)).toHaveLength(1);
    });

    it("sweeps expired entries and prefixes its keys", async () => {
      let now = T0;
      const kv = postgresKv(b.exec, { nowMs: () => now, random: never });
      await kv.set("old", "x", 1_000);
      now += 2_000;
      await postgresKv(b.exec, { nowMs: () => now, random: () => 0 }).set("new", "y", 1_000);
      await expect
        .poll(async () => (await b.exec("select key from kv_entries order by key", [])).map((r) => r.key))
        .toEqual(["midpoint:kv:new"]);
    });
  });
}
