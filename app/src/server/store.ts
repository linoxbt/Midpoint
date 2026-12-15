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

/**
 * postgres.js options:
 * - TLS is required for any host that is not private (a dotless name such as
 *   Render's internal hostnames, localhost, RFC 1918 and link-local
 *   addresses, *.internal and *.local), unless the URL sets sslmode itself.
 * - statement_timeout (DATABASE_STATEMENT_TIMEOUT_MS, default 5 s; 0 turns it
 *   off, for poolers that refuse startup parameters) bounds every query, so
 *   a stuck database fails a request instead of hanging it.
 * - A pool of DATABASE_POOL_MAX (default 5) connections for rate limits
 *   and the KV store: a page of visitors makes many short queries. The
 *   attestation log has its own pool of DATABASE_LOG_POOL_MAX (default 2).
 * - prepare:false suits transaction poolers (Supabase, Neon).
 * Every call also has a client-side deadline, DATABASE_QUERY_TIMEOUT_MS
 * (default 6 s; 0 turns it off), covering the wait for a pooled connection.
 */
export function postgresOptions(url: string, env: Env, pool: "shared" | "log" = "shared"): PgOptions {
  const statementTimeout = intOr(env.DATABASE_STATEMENT_TIMEOUT_MS, 5_000);
  const max = pool === "log" ? intOr(env.DATABASE_LOG_POOL_MAX, 2) : intOr(env.DATABASE_POOL_MAX, 5);
  const opts: PgOptions = {
    max: Math.max(1, Math.min(max, 50)),
    prepare: false,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  };
  if (statementTimeout > 0) opts.connection = { statement_timeout: statementTimeout };
  if (needsTls(url)) opts.ssl = "require";
  return opts;
}

export type PgOptions = postgres.Options<Record<string, postgres.PostgresType>>;

/** The client-side deadline for one database call (S11). */
export function queryTimeoutMs(env: Env): number {
  return intOr(env.DATABASE_QUERY_TIMEOUT_MS, STORE_CALL_TIMEOUT_MS);
}

function intOr(value: string | undefined, fallback: number): number {
  const v = nonEmpty(value);
  return v && /^\d{1,7}$/.test(v) ? Number(v) : fallback;
}

/** True when the URL names a public host and does not choose an sslmode itself. */
export function needsTls(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.searchParams.has("sslmode") || parsed.searchParams.has("ssl")) return false;
  return !isPrivateHost(parsed.hostname);
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "" || host === "localhost" || host === "::1") return true;
  if (!host.includes(".") && !host.includes(":")) return true; // Render's internal hostnames (dpg-...-a)
  if (host.endsWith(".internal") || host.endsWith(".local") || host.endsWith(".localhost")) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (!host.includes(":")) return false;
  return /^f[cd][0-9a-f]{0,2}:/.test(host) || host.startsWith("fe80:");
}
