import type { Redis } from "@upstash/redis";
import { describe, expect, it } from "vitest";

import { errorResult, StoreError } from "@/server/http";
import {
  DEL_IF_EQUALS_LUA,
  guardKv,
  guardLimiter,
  memoryKv,
  type RateLimiter,
  StoreTimeoutError,
  upstashKv,
  upstashRateLimiter,
  type UpstashLimit,
} from "@/server/limits";
import { postgresJsExecutor } from "@/server/log";
import { buildSharedStore, type Connect, type PgOptions } from "@/server/store";

const hang = <T>() => new Promise<T>(() => {});
const fakeRedis = {} as Redis;

describe("S10: a slow Upstash never lets requests through", () => {
  it("turns @upstash/ratelimit's fail-open timeout off", () => {
    const configs: { timeout?: number }[] = [];
    upstashRateLimiter(fakeRedis, "attest", 6, 60, (config) => {
      configs.push(config);
      return { limit: async () => ({ success: true, reset: 0 }) };
    });
    expect(configs).toHaveLength(1);
    expect(configs[0]!.timeout).toBe(0);
  });

  it("refuses a 'timeout' answer as a store failure (503), never as allowed", async () => {
    const timedOut: UpstashLimit = { limit: async () => ({ success: true, reset: 0, reason: "timeout" }) };
    const rl = guardLimiter(upstashRateLimiter(fakeRedis, "attest", 6, 60, () => timedOut));
    const err = await rl.limit("1.2.3.4").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    const res = errorResult(err, () => {});
    expect(res.status).toBe(503);
    expect(res.headers?.["retry-after"]).toBeDefined();
  });

  it("passes ordinary answers through", async () => {
    const rl = upstashRateLimiter(fakeRedis, "attest", 6, 60, () => ({ limit: async () => ({ success: false, reset: Date.now() + 2_000 }) }));
    const r = await rl.limit("k");
    expect(r.ok).toBe(false);
    expect(r.retryAfterSecs).toBeGreaterThan(0);
  });

  it("releases a lock with an atomic Lua compare-and-delete", async () => {
    const calls: unknown[][] = [];
    const redis = { eval: async (...a: unknown[]) => (calls.push(a), 1) } as unknown as Redis;
    expect(await upstashKv(redis, "p:").delIfEquals("attest:lock:x", "token-a")).toBe(true);
    expect(calls).toEqual([[DEL_IF_EQUALS_LUA, ["p:attest:lock:x"], ["token-a"]]]);
  });
});

describe("S11: every store call has a client-side deadline", () => {
  it("a hanging limiter fails with a 503 StoreError instead of hanging the request", async () => {
    const stuck: RateLimiter = { limit: () => hang() };
    const started = Date.now();
    const err = await guardLimiter(stuck, 30)
      .limit("k")
      .catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).cause).toBeInstanceOf(StoreTimeoutError);
    expect(errorResult(err, () => {}).status).toBe(503);
  });

  it("a hanging KV call fails the same way", async () => {
    const kv = guardKv({ ...memoryKv(), get: () => hang() }, 30);
    await expect(kv.get("x")).rejects.toBeInstanceOf(StoreError);
  });

  it("cancels a database call that outlives its deadline, queued or running", async () => {
    let cancelled = 0;
    const sql = {
      unsafe: () => Object.assign(hang<never>(), { cancel: () => void cancelled++ }),
    } as unknown as Parameters<typeof postgresJsExecutor>[0];
    const exec = postgresJsExecutor(sql, { timeoutMs: 30 });
    await expect(exec("select 1", [])).rejects.toBeInstanceOf(StoreTimeoutError);
    expect(cancelled).toBe(1);
  });

  it("gives the attestation log a pool of its own, so a stuck limiter pool cannot starve it", async () => {
    const pools: { options: PgOptions; stuck: boolean }[] = [];
    const connect: Connect = (_url, options) => {
      const pool = { options, stuck: pools.length === 0 };
      pools.push(pool);
      return {
        unsafe: () =>
          Object.assign(pool.stuck ? hang<never>() : Promise.resolve([{ ok: 1 }] as never), { cancel: () => {} }),
      } as unknown as ReturnType<Connect>;
    };
    const store = buildSharedStore(
      { DATABASE_URL: "postgres://u:p@localhost:5432/db", DATABASE_QUERY_TIMEOUT_MS: "40", DATABASE_LOG_POOL_MAX: "3" },
      connect,
    );
    expect(pools).toHaveLength(2);
    expect(pools[0]!.options.max).toBe(5);
    expect(pools[1]!.options.max).toBe(3);
    expect(store.logSql).not.toBe(store.sql);
    // The limiter's pool is exhausted: its calls fail fast; the log's still answer.
    await expect(store.limiter("attest", 6).limit("ip")).rejects.toBeInstanceOf(StoreError);
    await expect(store.logSql!("select 1", [])).resolves.toEqual([{ ok: 1 }]);
  });

  it("defaults: 6 s per call, a log pool of 2", () => {
    const seen: PgOptions[] = [];
    buildSharedStore({ DATABASE_URL: "postgres://u:p@localhost:5432/db" }, (_u, options) => {
      seen.push(options);
      return { unsafe: () => Promise.resolve([]) } as unknown as ReturnType<Connect>;
    });
    expect(seen.map((o) => o.max)).toEqual([5, 2]);
  });
});
