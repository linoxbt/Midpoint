import "server-only";

/**
 * The shared storage backends, built once per process from DATABASE_URL and
 * the Upstash pair only: one Postgres pool, one Upstash client, and the
 * limiter and KV store on whichever is configured. Both the signing context
 * (context.ts) and the replay route use it; it reads nothing else from the
 * environment, so the replay path still has no way to the signing key.
 */
import postgres from "postgres";

import {
  guardKv,
  guardLimiter,
  type KvStore,
  memoryKv,
  memoryRateLimiter,
  postgresKv,
  postgresRateLimiter,
  type RateLimiter,
  STORE_CALL_TIMEOUT_MS,
  upstashKv,
  upstashRateLimiter,
  upstashRedis,
} from "./limits";
import { postgresJsExecutor, type SqlExecutor } from "./log";
import { intOr, type PgOptions, postgresOptions } from "./pg-options";

export { isPrivateHost, needsTls, type PgOptions, postgresOptions } from "./pg-options";

export interface SharedStore {
  backend: "upstash" | "postgres" | "memory";
  /** The Postgres executor for rate limits and the KV store, when DATABASE_URL is set. */
  sql: SqlExecutor | null;
  /**
   * The attestation log's executor, on a pool of its own (S11): a flood of
   * limiter and cache queries can exhaust theirs, never the log's, so a
   * signature that passed every limit can still be logged.
   */
  logSql: SqlExecutor | null;
  kv: KvStore;
  /** A per-minute limiter under `prefix`, on the shared backend; failures become StoreError. */
  limiter(prefix: string, perMinute: number): RateLimiter;
}

type Env = Readonly<Record<string, string | undefined>>;

let cached: SharedStore | undefined;

export function getSharedStore(): SharedStore {
  cached ??= buildSharedStore(process.env);
  return cached;
}

const nonEmpty = (v: string | undefined) => (v && v.trim() !== "" ? v.trim() : undefined);

/** Opens a postgres.js pool (tests pass a fake). */
export type Connect = (url: string, options: PgOptions) => Pick<postgres.Sql, "unsafe">;
const connectPostgres: Connect = (url, options) => postgres(url, options);

export function buildSharedStore(env: Env, connect: Connect = connectPostgres): SharedStore {
  const url = nonEmpty(env.DATABASE_URL);
  const timeoutMs = queryTimeoutMs(env);
  const sql = url ? postgresJsExecutor(connect(url, postgresOptions(url, env)), { timeoutMs }) : null;
  const logSql = url ? postgresJsExecutor(connect(url, postgresOptions(url, env, "log")), { timeoutMs }) : null;
  const upstashUrl = nonEmpty(env.UPSTASH_REDIS_REST_URL);
  const upstashToken = nonEmpty(env.UPSTASH_REDIS_REST_TOKEN);

  if (upstashUrl && upstashToken) {
    // The rate limiter needs Upstash's default response parsing; the store reads raw strings.
    const forLimits = upstashRedis(upstashUrl, upstashToken, true);
    return {
      backend: "upstash",
      sql,
      logSql,
      kv: guardKv(upstashKv(upstashRedis(upstashUrl, upstashToken))),
      limiter: (prefix, perMinute) => guardLimiter(upstashRateLimiter(forLimits, prefix, perMinute, 60)),
    };
  }
  if (sql) {
    return {
      backend: "postgres",
      sql,
      logSql,
      kv: guardKv(postgresKv(sql)),
      limiter: (prefix, perMinute) => guardLimiter(postgresRateLimiter(sql, prefix, perMinute, 60_000)),
    };
  }
  return {
    backend: "memory",
    sql: null,
    logSql: null,
    kv: memoryKv(),
    limiter: (_prefix, perMinute) => memoryRateLimiter(perMinute, 60_000),
  };
}

/** The client-side deadline for one database call (S11). */
export function queryTimeoutMs(env: Env): number {
  return intOr(env.DATABASE_QUERY_TIMEOUT_MS, STORE_CALL_TIMEOUT_MS);
}
