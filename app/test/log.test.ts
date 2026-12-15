import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { SourceRecord } from "@midpoint/core/evaluate";
import type { GuardReport } from "@midpoint/core/guards";

import { sha256Hex } from "@midpoint/core/http";

import {
  type AttestationLog,
  type AttestationRecord,
  INSERT_SQL,
  insertParams,
  LogError,
  memoryLog,
  postgresJsExecutor,
  pruneRefusals,
  type SqlExecutor,
  sqlLog,
} from "@/server/log";

const migration = (name: string) => readFileSync(new URL(`../db/migrations/${name}`, import.meta.url), "utf8");
const V1 = migration("0001_attestations.sql");
const MIGRATION = [V1, migration("0003_source_bodies.sql"), migration("0004_drop_unused_indexes.sql")].join("\n");

function report(decision: "accepted" | "rejected"): GuardReport {
  const accepted = decision === "accepted";
  return {
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    mode: "live",
    evaluatedAt: 1_797_090_960,
    windowStart: 1_797_089_160,
    windowEnd: 1_797_090_960,
    decision,
    reason: accepted ? null : "guard4_token_rules",
    code: accepted ? null : "MintAuthorityActive",
    message: accepted ? "accepted" : "mint authority must be revoked",
    guards: {} as GuardReport["guards"],
    pools: [
      {
        address: "poolA",
        name: "A",
        dex: "orca",
        side: "base",
        reserveUsd: "1000",
        createdAt: 1,
        liveUsd: "1",
        estimateUsd: "1",
        estimateUsdE18: "1",
        candleCount: 30,
        deviation: "0",
        status: "used",
        reason: null,
      } as GuardReport["pools"][number],
    ],
    priceUsd: accepted ? "0.000001897047900778" : null,
    priceUsdE18: accepted ? "1897047900778" : null,
    liquidityUsdCents: accepted ? "24027809" : null,
    poolCount: accepted ? 2 : 0,
    flags: 0,
    poolsHashHex: accepted ? "9a".repeat(32) : null,
    notes: [],
    thresholds: {} as GuardReport["thresholds"],
  };
}

const SOURCES: SourceRecord[] = [
  {
    kind: "token",
    pool: null,
    url: "https://pro-api.coingecko.com/api/v3/onchain/x",
    sha256: "aa".repeat(32),
    fetchedAtMs: 1_797_090_955_000,
    text: '{"data":1}',
  },
  {
    kind: "candles",
    pool: "poolA",
    url: "https://pro-api.coingecko.com/api/v3/onchain/y",
    sha256: "bb".repeat(32),
    fetchedAtMs: 1_797_090_956_000,
    text: '{"data":2}',
  },
];

function record(decision: "accepted" | "rejected", digest = "cd".repeat(32)): AttestationRecord {
  return {
    deal: "4s1vQVQCKGhax3u6KiHaJ5nevr9uxoj35KWPVTBsXC6Q",
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    mode: "fixture",
    report: report(decision),
    signed:
      decision === "accepted"
        ? {
            issuedAt: 1_797_090_970n,
            expiresAt: 1_797_091_150n,
            messageHex: "00".repeat(232),
            digestHex: digest,
            signatureHex: "11".repeat(64),
          }
        : null,
    attester: "BuVx1NcZQpMZs6yWYJY99d7wF3eZGZZC1WN8vwqmTvwj",
    sources: SOURCES,
  };
}

/**
 * A Postgres backend for the shared suites. PGlite always runs; a real server
 * runs too when TEST_DATABASE_URL is set (CI sets it), through the same
 * postgres.js executor production uses: PGlite alone missed a parameter-typing
 * bug that only real Postgres with postgres.js shows.
 */
interface PgBackend {
  name: string;
  /** Empty database: no tables. */
  reset(): Promise<void>;
  migrate(): Promise<void>;
  /** Runs SQL text (several statements). */
  run(text: string): Promise<void>;
  exec: SqlExecutor;
  close(): Promise<void>;
}

function pgliteBackend(): PgBackend {
  let db = new PGlite();
  return {
    name: "PGlite",
    async reset() {
      await db.close();
      db = new PGlite();
    },
    async migrate() {
      await db.exec(MIGRATION);
    },
    async run(text) {
      await db.exec(text);
    },
    exec: async (text, params) => (await db.query<Record<string, unknown>>(text, [...params])).rows,
    close: () => db.close(),
  };
}

function postgresBackend(url: string): PgBackend {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  return {
    name: "Postgres server via postgres.js",
    async reset() {
      await sql.unsafe("drop table if exists attestation_sources, attestations, source_bodies cascade");
    },
    async migrate() {
      await sql.unsafe(MIGRATION);
    },
    async run(text) {
      await sql.unsafe(text);
    },
    exec: postgresJsExecutor(sql),
    close: () => sql.end({ timeout: 5 }),
  };
}

const BACKENDS: (() => PgBackend)[] = [pgliteBackend];
if (process.env.TEST_DATABASE_URL) {
  const url = process.env.TEST_DATABASE_URL;
  BACKENDS.push(() => postgresBackend(url));
}

for (const makeBackend of BACKENDS) {
  const backend = makeBackend();
  // Both suites below share the backend; close it once the file is done.
  afterAll(() => backend.close());
  const exec = backend.exec;
  const rows = async (text: string) => Array.from(await exec(text, []));

  describe(`attestation log on ${backend.name}`, () => {
    beforeEach(async () => {
      await backend.reset();
      await backend.migrate();
    });
    it("the migration is idempotent", async () => {
      await backend.migrate();
    });

    it("stores an accepted decision with every source, in one statement", async () => {
      const log = sqlLog(exec);
      const id = await log.record(record("accepted"));
      const stored = await rows("select * from attestations");
      expect(stored).toHaveLength(1);
      const row = stored[0]!;
      expect(String(row.id)).toBe(id);
      expect(row.decision).toBe("accepted");
      expect(row.mode).toBe("fixture");
      expect(String(row.price_usd_e18)).toBe("1897047900778");
      expect(String(row.liquidity_usd_cents)).toBe("24027809");
      expect(row.pool_count).toBe(2);
      expect(String(row.issued_at)).toBe("1797090970");
      expect(row.signature_hex).toBe("11".repeat(64));
      expect((row.guard_report_json as GuardReport).priceUsdE18).toBe("1897047900778");
      expect((row.source_hashes_json as unknown[]).length).toBe(2);
      expect(JSON.stringify(row.source_hashes_json)).not.toContain('"text"');

      // JSON columns hold structured JSON, not a JSON-encoded string.
      expect(
        await rows(
          "select jsonb_typeof(pools_json) as pools, jsonb_typeof(guard_report_json) as report, jsonb_typeof(source_hashes_json) as hashes from attestations",
        ),
      ).toEqual([{ pools: "array", report: "object", hashes: "array" }]);

      const sources = await rows("select * from attestation_sources order by ordinal");
      expect(sources.map((s) => [s.kind, s.pool, s.body])).toEqual([
        ["token", null, '{"data":1}'],
        ["candles", "poolA", '{"data":2}'],
      ]);
    });

    it("stores a rejection without signature fields", async () => {
      await sqlLog(exec).record(record("rejected"));
      const row = (await rows("select * from attestations"))[0]!;
      expect(row.decision).toBe("rejected");
      expect(row.code).toBe("MintAuthorityActive");
      expect(row.message_hex).toBeNull();
      expect(row.price_usd_e18).toBeNull();
    });

    it("refuses an accepted decision without a signature, in code and in the schema", async () => {
      expect(() => insertParams({ ...record("accepted"), signed: null })).toThrow(LogError);
      expect(() => insertParams({ ...record("rejected"), signed: record("accepted").signed })).toThrow(LogError);

      const params = insertParams(record("accepted"));
      params[15] = null; // message_hex
      await expect(exec(INSERT_SQL, params)).rejects.toThrow(/accepted_is_signed/);
    });

    it("writes nothing when any part of the statement fails", async () => {
      const log = sqlLog(exec);
      await log.record(record("accepted", "ef".repeat(32)));
      // Same digest, another signature: the unique index fails the whole statement, sources included.
      const forged = record("accepted", "ef".repeat(32));
      forged.signed = { ...forged.signed!, signatureHex: "22".repeat(64) };
      await expect(log.record(forged)).rejects.toThrow(LogError);
      expect(await rows("select count(*)::int as n from attestations")).toEqual([{ n: 1 }]);
      expect(await rows("select count(*)::int as n from attestation_sources")).toEqual([{ n: 2 }]);
    });

    it("B11: logging the identical signed record twice succeeds once, with the same id", async () => {
      const log = sqlLog(exec);
      const first = await log.record(record("accepted", "fa".repeat(32)));
      expect(await log.record(record("accepted", "fa".repeat(32)))).toBe(first);
      expect(await rows("select count(*)::int as n from attestations")).toEqual([{ n: 1 }]);
    });

    it("ping fails before the migration has run", async () => {
      await backend.reset();
      await expect(sqlLog(exec).ping()).rejects.toThrow(LogError);
      await backend.migrate();
      await expect(sqlLog(exec).ping()).resolves.toBeUndefined();
    });
  });

  s9Suite(backend);

  readContract(backend.name, async () => {
    await backend.reset();
    await backend.migrate();
    return sqlLog(exec);
  });
}

/** The same read contract on both backends. */
function readContract(name: string, make: () => Promise<AttestationLog>) {
  describe(`reading back (${name})`, () => {
    it("finds an accepted attestation by digest, with its report and source hashes", async () => {
      const log = await make();
      await log.record(record("accepted", "ab".repeat(32)));
      const found = await log.findByDigest("ab".repeat(32));
      expect(found).toMatchObject({
        deal: "4s1vQVQCKGhax3u6KiHaJ5nevr9uxoj35KWPVTBsXC6Q",
        mode: "fixture",
        issuedAt: "1797090970",
        expiresAt: "1797091150",
        digestHex: "ab".repeat(32),
        signatureHex: "11".repeat(64),
        attester: "BuVx1NcZQpMZs6yWYJY99d7wF3eZGZZC1WN8vwqmTvwj",
      });
      expect(found!.report.priceUsdE18).toBe("1897047900778");
      expect(found!.report.pools[0]!.address).toBe("poolA");
      expect(found!.sourceHashes).toEqual(
        SOURCES.map((s) => ({ kind: s.kind, pool: s.pool, url: s.url, sha256: s.sha256, fetchedAtMs: s.fetchedAtMs })),
      );
      expect(JSON.stringify(found)).not.toContain('{"data":1}');
      expect(found!.loggedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    });

    it("returns the raw bodies in fetch order", async () => {
      const log = await make();
      await log.record(record("accepted", "ab".repeat(32)));
      expect(await log.sources("ab".repeat(32))).toEqual(SOURCES);
    });

    it("answers null for an unknown digest, and never serves a rejection", async () => {
      const log = await make();
      await log.record(record("rejected"));
      expect(await log.findByDigest("ab".repeat(32))).toBeNull();
      expect(await log.sources("ab".repeat(32))).toBeNull();
    });

    it("rejects a malformed digest before touching storage", async () => {
      const log = await make();
      await expect(log.findByDigest("AB".repeat(32))).rejects.toThrow(LogError);
      await expect(log.sources("x' or 1=1 --")).rejects.toThrow(LogError);
    });
  });
}

readContract("memory", async () => memoryLog());

/** Sources whose hashes are real, so their bodies are shared. */
function realSources(tag: string): SourceRecord[] {
  return SOURCES.map((s, i) => {
    const text = `{"data":${i},"tag":"${tag}","pad":"${"x".repeat(2000)}"}`;
    return { ...s, text, sha256: sha256Hex(text) };
  });
}

function s9Suite(backend: PgBackend) {
  const exec = backend.exec;
  const one = async (text: string) => Array.from(await exec(text, []))[0]!;
  const count = async (table: string) => Number((await one(`select count(*)::int as n from ${table}`)).n);

  describe(`S9: bounded log storage on ${backend.name}`, () => {
    beforeEach(async () => {
      await backend.reset();
      await backend.migrate();
    });

    it("stores each raw body once and reads back the identical bytes", async () => {
      const log = sqlLog(exec, { random: () => 1 });
      const sources = realSources("a");
      for (let i = 0; i < 3; i++) {
        await log.record({ ...record("accepted", (10 + i).toString(16).repeat(64)), sources });
        await log.record({ ...record("rejected"), sources });
      }
      expect(await count("source_bodies")).toBe(2);
      expect(await count("attestation_sources")).toBe(12);
      expect(Number((await one("select count(*)::int as n from attestation_sources where body is not null")).n)).toBe(0);
      for (let i = 0; i < 3; i++) {
        const back = await log.sources((10 + i).toString(16).repeat(64));
        expect(back).toEqual(sources);
        expect(back!.map((s) => sha256Hex(s.text))).toEqual(sources.map((s) => s.sha256));
      }
    });

    it("keeps a body inline when its hash is not its own", async () => {
      await sqlLog(exec).record(record("accepted", "ab".repeat(32)));
      expect(await count("source_bodies")).toBe(0);
      expect(Number((await one("select count(*)::int as n from attestation_sources where body is not null")).n)).toBe(2);
    });

    it("reads rows written before migration 0003 unchanged", async () => {
      await backend.reset();
      await backend.run(V1);
      const sources = realSources("old");
      // Write with the 0001 statement shape: inline bodies.
      const params = insertParams({ ...record("accepted", "0d".repeat(32)), sources });
      await exec(
        `with a as (insert into attestations (deal, mint, mode, decision, reason, code, price_usd_e18, liquidity_usd_cents, pool_count,
           pools_json, pools_hash, flags, evaluated_at, issued_at, expires_at, message_hex, message_digest, signature_hex, attester,
           guard_report_json, source_hashes_json) values ($1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, $9::smallint,
           $10::text::jsonb, $11, $12::smallint, $13::bigint, $14::bigint, $15::bigint, $16, $17, $18, $19, $20::text::jsonb, $21::text::jsonb)
           returning id)
         insert into attestation_sources (attestation_id, ordinal, kind, pool, url, sha256, fetched_at_ms, body)
         select a.id, r.ordinal, r.kind, r.pool, r.url, r.sha256, r.fetched_at_ms, r.body from a,
           jsonb_to_recordset($22::text::jsonb) as r(ordinal smallint, kind text, pool text, url text, sha256 text, fetched_at_ms bigint, body text)`,
        params.slice(0, 22),
      );
      await backend.run(migration("0003_source_bodies.sql"));
      const log = sqlLog(exec);
      expect(await log.sources("0d".repeat(32))).toEqual(sources);
      // A new record reusing the same bodies shares them; both still read back.
      await log.record({ ...record("accepted", "0e".repeat(32)), sources });
      expect(await log.sources("0e".repeat(32))).toEqual(sources);
      expect(await log.sources("0d".repeat(32))).toEqual(sources);
    });

    it("refuses to serve a body that no longer matches its hash", async () => {
      const log = sqlLog(exec);
      await log.record({ ...record("accepted", "ab".repeat(32)), sources: realSources("t") });
      await exec("update source_bodies set body = body || ' '", []);
      await expect(log.sources("ab".repeat(32))).rejects.toThrow(LogError);
    });

    it("stores a refusal without bodies when its budget is spent", async () => {
      const log = sqlLog(exec);
      await log.record({ ...record("rejected"), sources: realSources("r"), omitBodies: true });
      expect(await count("attestation_sources")).toBe(0);
      expect(await count("source_bodies")).toBe(0);
      const row = await one("select sources_pruned, jsonb_array_length(source_hashes_json) as n from attestations");
      expect(row).toEqual({ sources_pruned: true, n: 2 });
      expect(() => insertParams({ ...record("accepted"), omitBodies: true })).toThrow(LogError);
    });

    it("prunes old refusals in bounded steps and never touches accepted attestations", async () => {
      const log = sqlLog(exec, { random: () => 1 });
      const shared = realSources("shared");
      const refusalOnly = realSources("refusal-only");
      await log.record({ ...record("accepted", "a1".repeat(32)), sources: shared });
      for (let i = 0; i < 3; i++) await log.record({ ...record("rejected"), sources: shared });
      for (let i = 0; i < 3; i++) await log.record({ ...record("rejected"), sources: refusalOnly });
      await log.record({ ...record("rejected"), sources: realSources("fresh") });
      // Everything but the last refusal is 10 days old; bodies were last used then too.
      await exec("update attestations set created_at = now() - interval '10 days' where id < (select max(id) from attestations)", []);
      await exec("update source_bodies set last_used_at = now() - interval '10 days' where sha256 <> all($1::text[])", [
        realSources("fresh").map((s) => s.sha256),
      ]);

      const opts = { bodyDays: 7, rowDays: 90, batch: 4 };
      expect(await pruneRefusals(exec, opts)).toEqual({ bodies: 4, rows: 0, orphans: 0 });
      expect(await pruneRefusals(exec, opts)).toEqual({ bodies: 2, rows: 0, orphans: 2 });
      expect(await pruneRefusals(exec, opts)).toEqual({ bodies: 0, rows: 0, orphans: 0 });

      // Refusal rows remain; only the fresh one keeps sources. The accepted one keeps everything.
      expect(await count("attestations")).toBe(8);
      expect(await count("attestation_sources")).toBe(4);
      expect(await log.sources("a1".repeat(32))).toEqual(shared);
      expect(await count("source_bodies")).toBe(4); // shared (2) + fresh (2)

      // After rowDays the old refusals go; the old accepted attestation stays.
      expect(await pruneRefusals(exec, { ...opts, batch: 100 }, Date.now() + 100 * 86_400_000)).toMatchObject({ rows: 7 });
      expect(await count("attestations")).toBe(1);
      expect(await log.sources("a1".repeat(32))).toEqual(shared);
    });

    it("runs a prune step in the background about once per hundred writes", async () => {
      const log = sqlLog(exec, { random: () => 0, prune: { bodyDays: 0, rowDays: 90, batch: 10 } });
      await log.record({ ...record("rejected"), sources: realSources("bg") });
      await log.record({ ...record("rejected"), sources: realSources("bg") });
      await expect.poll(async () => count("attestation_sources"), { timeout: 5000 }).toBe(0);
    });

    it("the migrations apply twice without error", async () => {
      await backend.migrate();
    });

    it("S19: leaves no unused deal or mint index on attestations (0004)", async () => {
      await backend.migrate();
      const rows = await exec("select indexname from pg_indexes where tablename = 'attestations' order by indexname", []);
      const names = rows.map((r) => (r as { indexname: string }).indexname);
      expect(names).not.toContain("attestations_deal_idx");
      expect(names).not.toContain("attestations_mint_idx");
      expect(names).toContain("attestations_digest_idx");
    });
  });
}
