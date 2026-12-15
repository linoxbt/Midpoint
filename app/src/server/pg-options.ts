/**
 * The postgres.js connection options, shared by the app (store.ts) and the
 * migration script (scripts/src/migrate.ts), so both connect the same way:
 * TLS for any public host unless the URL chooses an sslmode. No server-only
 * import: the script runs outside Next.js.
 */
import type postgres from "postgres";

export type PgOptions = postgres.Options<Record<string, postgres.PostgresType>>;

/** The variables these options read. */
export type PgEnv = Readonly<{
  DATABASE_STATEMENT_TIMEOUT_MS?: string;
  DATABASE_POOL_MAX?: string;
  DATABASE_LOG_POOL_MAX?: string;
}>;

const nonEmpty = (v: string | undefined) => (v && v.trim() !== "" ? v.trim() : undefined);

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
export function postgresOptions(url: string, env: PgEnv, pool: "shared" | "log" = "shared"): PgOptions {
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

/**
 * The migration script's options (S19): one connection, TLS chosen exactly as
 * for the app, and no statement_timeout, since an index build may take longer
 * than a request is allowed to.
 */
export function migrationOptions(url: string): PgOptions {
  const opts: PgOptions = { max: 1, prepare: false, connect_timeout: 10, onnotice: () => {} };
  if (needsTls(url)) opts.ssl = "require";
  return opts;
}

export function intOr(value: string | undefined, fallback: number): number {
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
