/**
 * Rate limits and the short-lived per-deal store, with Upstash Redis in
 * production and in-memory versions for development and tests.
 */
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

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
}

// ---------------------------------------------------------------------------
// In memory
// ---------------------------------------------------------------------------

/** Sliding-window log per key. Single process only. */
export function memoryRateLimiter(max: number, windowMs: number, nowMs: () => number = Date.now): RateLimiter {
  const hits = new Map<string, number[]>();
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
      if (hits.size > 10_000) {
        for (const [k, ts] of hits) if (ts.every((t) => now - t >= windowMs)) hits.delete(k);
      }
      return { ok: true, retryAfterSecs: 0 };
    },
  };
}

export function memoryKv(nowMs: () => number = Date.now): KvStore {
  const data = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const e = data.get(key);
    if (e && e.expiresAt > nowMs()) return e;
    data.delete(key);
    return undefined;
  };
  return {
    async get(key) {
      return live(key)?.value ?? null;
    },
    async set(key, value, ttlMs) {
      data.set(key, { value, expiresAt: nowMs() + ttlMs });
    },
    async setIfAbsent(key, value, ttlMs) {
      if (live(key)) return false;
      data.set(key, { value, expiresAt: nowMs() + ttlMs });
      return true;
    },
    async del(key) {
      data.delete(key);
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

export function upstashRateLimiter(redis: Redis, prefix: string, max: number, windowSecs: number): RateLimiter {
  const rl = new Ratelimit({
    redis,
    prefix: `midpoint:rl:${prefix}`,
    limiter: Ratelimit.slidingWindow(max, `${windowSecs} s`),
    analytics: false,
  });
  return {
    async limit(key) {
      const r = await rl.limit(key);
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
  };
}
