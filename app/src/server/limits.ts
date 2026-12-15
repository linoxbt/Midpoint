import "server-only";

/**
 * Rate limits and the short-lived per-deal store: Upstash Redis or Postgres
 * in production, in-memory versions for development and tests.
 */
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

import { StoreError } from "./http";

export interface LimitResult {
  ok: boolean;
  /** Seconds until a request would be allowed again; 0 when ok. */
  retryAfterSecs: number;
}

export interface RateLimiter {
  limit(key: string): Promise<LimitResult>;
}

/** A key-value store with expiry, holding JSON strings. */
export interface KvStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  /** Sets only when the key is absent; true when this call set it. */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /**
   * Deletes the key only while it still holds `value`, atomically; true when
   * this call deleted it. Releases a lock only for the holder that set it.
   */
  delIfEquals(key: string, value: string): Promise<boolean>;
}

/**
 * The longest any one store call may take, client side, before it fails
 * (S11): a database pool that is exhausted queues callers, and an Upstash
 * call that hangs never returns, so without a deadline requests pile up
 * unbounded. Longer than the 5 s statement timeout, so the database's own
 * limit normally fires first.
 */
export const STORE_CALL_TIMEOUT_MS = 6_000;

/** Raised when a store call outlives its deadline. */
export class StoreTimeoutError extends Error {
  constructor(ms: number) {
    super(`store call timed out after ${ms} ms`);
    this.name = "StoreTimeoutError";
  }
}

/** `promise`, or a StoreTimeoutError after `ms` (then `onTimeout` runs, e.g. to cancel the query). */
export function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  if (!(ms > 0)) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new StoreTimeoutError(ms));
      try {
        onTimeout?.();
      } catch {
        // Cancelling is best effort.
      }
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * Any failure of a limiter or store, a call past its deadline included,
 * becomes a StoreError, which every route answers 503 with Retry-After
 * instead of a bare 500 (or a request that never ends).
 */
export function guardLimiter(limiter: RateLimiter, timeoutMs: number = STORE_CALL_TIMEOUT_MS): RateLimiter {
  return {
    async limit(key) {
      try {
        return await withDeadline(limiter.limit(key), timeoutMs);
      } catch (cause) {
        throw new StoreError("limits", "rate limiter unavailable", { cause });
      }
    },
  };
}

export function guardKv(kv: KvStore, timeoutMs: number = STORE_CALL_TIMEOUT_MS): KvStore {
  const wrap =
    <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      try {
        return await withDeadline(f(...a), timeoutMs);
      } catch (cause) {
        throw new StoreError("kv", "short-lived store unavailable", { cause });
      }
    };
  return {
    get: wrap((k: string) => kv.get(k)),
    set: wrap((k: string, v: string, t: number) => kv.set(k, v, t)),
    setIfAbsent: wrap((k: string, v: string, t: number) => kv.setIfAbsent(k, v, t)),
    del: wrap((k: string) => kv.del(k)),
    delIfEquals: wrap((k: string, v: string) => kv.delIfEquals(k, v)),
  };
}

// ---------------------------------------------------------------------------
// In memory
// ---------------------------------------------------------------------------

/** Sweeps start past this many keys, and then only when the count doubles. */
const MEMORY_SWEEP_FLOOR = 10_000;

/**
 * Sliding-window log per key. Single process only. Idle keys are dropped in
 * one pass whenever the map has doubled since the last pass, so the cost is
 * amortised O(1) per call however many clients there are.
 */
export function memoryRateLimiter(max: number, windowMs: number, nowMs: () => number = Date.now): RateLimiter {
  const hits = new Map<string, number[]>();
  let sweepAt = MEMORY_SWEEP_FLOOR;
  return {
    async limit(key) {
      const now = nowMs();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (recent.length >= max) {
        hits.set(key, recent);
        return { ok: false, retryAfterSecs: (recent[0]! + windowMs - now) / 1000 };
      }
      recent.push(now);
      hits.set(key, recent);
      if (hits.size > sweepAt) {
        for (const [k, ts] of hits) if (ts.every((t) => now - t >= windowMs)) hits.delete(k);
        sweepAt = Math.max(MEMORY_SWEEP_FLOOR, hits.size * 2);
      }
      return { ok: true, retryAfterSecs: 0 };
    },
  };
}

/** In-process KV with expiry; expired entries are swept the same amortised way. */
export function memoryKv(nowMs: () => number = Date.now): KvStore & { readonly size: number } {
  const data = new Map<string, { value: string; expiresAt: number }>();
  let sweepAt = MEMORY_SWEEP_FLOOR;
  const live = (key: string) => {
    const e = data.get(key);
    if (e && e.expiresAt > nowMs()) return e;
    data.delete(key);
    return undefined;
  };
  const put = (key: string, value: string, ttlMs: number) => {
    const now = nowMs();
    data.set(key, { value, expiresAt: now + ttlMs });
    if (data.size > sweepAt) {
      for (const [k, e] of data) if (e.expiresAt <= now) data.delete(k);
      sweepAt = Math.max(MEMORY_SWEEP_FLOOR, data.size * 2);
    }
  };
  return {
    get size() {
      return data.size;
    },
    async get(key) {
      return live(key)?.value ?? null;
    },
    async set(key, value, ttlMs) {
      put(key, value, ttlMs);
    },
    async setIfAbsent(key, value, ttlMs) {
      if (live(key)) return false;
      put(key, value, ttlMs);
      return true;
    },
    async del(key) {
      data.delete(key);
    },
    async delIfEquals(key, value) {
      if (live(key)?.value !== value) return false;
      data.delete(key);
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Postgres (app/db/migrations/0002_limits_kv.sql)
// ---------------------------------------------------------------------------

/** Rows from a parameterized query; the same shape as the attestation log's executor. */
export type QueryExecutor = (text: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>;

/** About one call in this many also deletes rows that can no longer matter. */
const SWEEP_ONE_IN = 50;
/**
 * The sweep keeps every window newer than this, whatever the limiter: no
 * limiter in this app has a window longer than an hour, so one sweep is safe
 * for every prefix sharing the table.
 */
export const RATE_LIMIT_RETENTION_MS = 60 * 60_000;

/**
 * How long until a further request would be allowed, given the previous
 * window's hits, this window's hits `n` and how far into the window we are.
 * The next request counts itself, so it needs prev * weight + n + 1 <= max:
 * within this window once enough of the previous one has slid out, else
 * in the next window once enough of these `n` hits have.
 */
export function slidingRetryMs(previous: number, n: number, max: number, windowMs: number, elapsed: number): number {
  const rest = windowMs - elapsed;
  if (n + 1 <= max) {
    if (previous <= 0) return 0;
    const at = windowMs * (1 - (max - n - 1) / previous);
    if (at <= rest + elapsed) return Math.max(0, at - elapsed);
  }
  const into = n > max - 1 ? windowMs * (1 - (max - 1) / n) : 0;
  return rest + into;
}

/**
 * Sliding-window approximation over two fixed windows, as Upstash's
 * slidingWindow does: the previous window's hits count in proportion to how
 * much of it still overlaps the last `windowMs`. One statement increments and
 * reads, so concurrent instances cannot both pass the last free slot.
 * Refused requests count until the window holds max + 1 hits; after that a
 * client that keeps hammering stays refused without a write per request
 * (no row back from the conditional update means the window is full: a
 * fresh read could see an older snapshot under concurrency).
 */
export function postgresRateLimiter(
  exec: QueryExecutor,
  prefix: string,
  max: number,
  windowMs: number,
  opts: { nowMs?: () => number; random?: () => number } = {},
): RateLimiter {
  const nowMs = opts.nowMs ?? Date.now;
  const random = opts.random ?? Math.random;
  return {
    async limit(key) {
      const now = nowMs();
      const windowStart = now - (now % windowMs);
      const fullKey = `${prefix}:${key}`;
      const rows = await exec(
        `with cur as (
           insert into rate_limit_hits (key, window_start, hits) values ($1, $2, 1)
           on conflict (key, window_start) do update set hits = rate_limit_hits.hits + 1
           where rate_limit_hits.hits <= $4
           returning hits
         )
         select coalesce((select hits from cur), $4::int + 1) as current,
                coalesce((select hits from rate_limit_hits where key = $1 and window_start = $3), 0) as previous`,
        [fullKey, windowStart, windowStart - windowMs, max],
      );
      const current = Number(rows[0]?.current ?? 1);
      const previous = Number(rows[0]?.previous ?? 0);
      if (random() * SWEEP_ONE_IN < 1) {
        // In the background: a slow delete never delays the request it rode on.
        const horizon = windowStart - Math.max(windowMs, RATE_LIMIT_RETENTION_MS);
        void exec("delete from rate_limit_hits where window_start < $1", [horizon]).catch(() => {});
      }

      const elapsed = now - windowStart;
      const weight = (windowMs - elapsed) / windowMs;
      if (previous * weight + current <= max) return { ok: true, retryAfterSecs: 0 };
      const waitMs = slidingRetryMs(previous, current, max, windowMs, elapsed);
      return { ok: false, retryAfterSecs: Math.max(1, Math.ceil(waitMs / 1000)) };
    },
  };
}

export function postgresKv(exec: QueryExecutor, opts: { nowMs?: () => number; random?: () => number; prefix?: string } = {}): KvStore {
  const nowMs = opts.nowMs ?? Date.now;
  const random = opts.random ?? Math.random;
  const prefix = opts.prefix ?? "midpoint:kv:";
  // In the background, like the limiter's sweep.
  const sweep = (now: number) => {
    if (random() * SWEEP_ONE_IN < 1) void exec("delete from kv_entries where expires_at <= $1", [now]).catch(() => {});
  };
  return {
    async get(key) {
      const rows = await exec("select value from kv_entries where key = $1 and expires_at > $2", [prefix + key, nowMs()]);
      const v = rows[0]?.value;
      return typeof v === "string" ? v : null;
    },
    async set(key, value, ttlMs) {
      const now = nowMs();
      await exec(
        `insert into kv_entries (key, value, expires_at) values ($1, $2, $3)
         on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`,
        [prefix + key, value, now + ttlMs],
      );
      sweep(now);
    },
    async setIfAbsent(key, value, ttlMs) {
      const now = nowMs();
      // Takes the key when it is absent or its entry has expired; a live entry is left alone.
      const rows = await exec(
        `insert into kv_entries (key, value, expires_at) values ($1, $2, $3)
         on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at
         where kv_entries.expires_at <= $4
         returning key`,
        [prefix + key, value, now + ttlMs, now],
      );
      sweep(now);
      return rows.length === 1;
    },
    async del(key) {
      await exec("delete from kv_entries where key = $1", [prefix + key]);
    },
    async delIfEquals(key, value) {
      // One statement: compare and delete cannot interleave with another writer.
      const rows = await exec("delete from kv_entries where key = $1 and value = $2 returning key", [prefix + key, value]);
      return rows.length === 1;
    },
  };
}

// ---------------------------------------------------------------------------
// Upstash
// ---------------------------------------------------------------------------

/**
 * An Upstash client. The KV store reads back the JSON strings it wrote, so it
 * turns automatic deserialization off; the rate limiter keeps the default.
 */
export function upstashRedis(url: string, token: string, deserialize = false): Redis {
  return new Redis({ url, token, automaticDeserialization: deserialize });
}

/** The slice of @upstash/ratelimit's Ratelimit this app uses. */
export interface UpstashLimit {
  limit(key: string): Promise<{ success: boolean; reset: number; reason?: string }>;
}
type RatelimitConfig = ConstructorParameters<typeof Ratelimit>[0];

/**
 * An Upstash sliding-window limiter. @upstash/ratelimit lets a request
 * through (success: true, reason "timeout") when Redis takes longer than its
 * `timeout`, 5 s by default: a slow Upstash would switch every limit off
 * (S10). Its timeout is turned off (0) and any "timeout" answer is refused
 * as a store failure; the deadline is guardLimiter's, which fails closed.
 */
export function upstashRateLimiter(
  redis: Redis,
  prefix: string,
  max: number,
  windowSecs: number,
  make: (config: RatelimitConfig) => UpstashLimit = (config) => new Ratelimit(config),
): RateLimiter {
  const rl = make({
    redis,
    prefix: `midpoint:rl:${prefix}`,
    limiter: Ratelimit.slidingWindow(max, `${windowSecs} s`),
    analytics: false,
    timeout: 0,
  });
  return {
    async limit(key) {
      const r = await rl.limit(key);
      if (r.reason === "timeout") throw new StoreError("limits", "rate limiter timed out (refused, not let through)");
      return { ok: r.success, retryAfterSecs: r.success ? 0 : Math.max(0, (r.reset - Date.now()) / 1000) };
    },
  };
}

export function upstashKv(redis: Redis, prefix = "midpoint:kv:"): KvStore {
  return {
    async get(key) {
      const v = await redis.get<string>(prefix + key);
      return typeof v === "string" ? v : null;
    },
    async set(key, value, ttlMs) {
      await redis.set(prefix + key, value, { px: ttlMs });
    },
    async setIfAbsent(key, value, ttlMs) {
      const r = await redis.set(prefix + key, value, { px: ttlMs, nx: true });
      return r === "OK";
    },
    async del(key) {
      await redis.del(prefix + key);
    },
    async delIfEquals(key, value) {
      // A Lua script runs atomically on the Redis server.
      const r = await redis.eval(DEL_IF_EQUALS_LUA, [prefix + key], [value]);
      return Number(r) === 1;
    },
  };
}

/** Deletes KEYS[1] only while it holds ARGV[1]. */
export const DEL_IF_EQUALS_LUA = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
