import "server-only";

/**
 * The attestation log (spec: "Attestation log"). Every decision the signer
 * makes is written here, with the raw upstream responses, before a
 * signature leaves the server. If the write fails, no signature is returned.
 *
 * Storage is behind a tiny SQL executor so the same statements run on
 * Postgres (postgres.js in production) and PGlite (tests).
 *
 * JSON goes in as text and is cast in SQL (`$n::text::jsonb`). A bare
 * `$n::jsonb` makes Postgres type the parameter as jsonb, and postgres.js then
 * JSON-encodes the already-encoded string a second time: the column holds a
 * JSON string instead of an object (PGlite does not reproduce this).
 */
import type { SourceRecord } from "@midpoint/core/evaluate";
import type { GuardReport } from "@midpoint/core/guards";
import { sha256Hex } from "@midpoint/core/http";

import type { Sql } from "postgres";

import { StoreError, toJson } from "./http";
import { withDeadline } from "./limits";
import { describeError, logEvent } from "./observe";

export interface AttestationRecord {
  deal: string;
  mint: string;
  mode: "live" | "fixture";
  report: GuardReport;
  /** Accepted decisions only. */
  signed: {
    issuedAt: bigint;
    expiresAt: bigint;
    messageHex: string;
    digestHex: string;
    signatureHex: string;
  } | null;
  attester: string;
  sources: readonly SourceRecord[];
  /**
   * Refusals only: store the row and its source hashes but not the raw
   * bodies (the per-mint refusal write budget is spent).
   */
  omitBodies?: boolean;
}

/** A signed attestation as the verification page reads it back. */
export interface LoggedAttestation {
  deal: string;
  mint: string;
  mode: "live" | "fixture";
  report: GuardReport;
  issuedAt: string;
  expiresAt: string;
  messageHex: string;
  digestHex: string;
  signatureHex: string;
  attester: string;
  /** Hashes and URLs of the raw responses; bodies via `sources`. */
  sourceHashes: { kind: SourceRecord["kind"]; pool: string | null; url: string; sha256: string; fetchedAtMs: number }[];
  /** ISO 8601 UTC, when the record was written. */
  loggedAt: string;
}

export interface AttestationLog {
  /** Stores one decision and its sources atomically; returns the row id. */
  record(entry: AttestationRecord): Promise<string>;
  /** The accepted attestation with this message digest (lowercase hex), or null. */
  findByDigest(digestHex: string): Promise<LoggedAttestation | null>;
  /** The raw response bodies of that attestation, in fetch order; null when unknown. */
  sources(digestHex: string): Promise<SourceRecord[] | null>;
  /** Throws when storage is unreachable. */
  ping(): Promise<void>;
}

/** 64 lowercase hex characters. */
export const DIGEST_HEX = /^[0-9a-f]{64}$/;

/** The log could not be read or written: a StoreError, answered 503. */
export class LogError extends StoreError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("log", message, options);
    this.name = "LogError";
  }
}

/** Runs one parameterised statement and returns its rows. */
export type SqlExecutor = (text: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>;

/**
 * The production executor: postgres.js, unprepared (transaction poolers).
 * With `timeoutMs`, a call that has not finished by then, whether still
 * waiting for a pooled connection or running, is cancelled and rejects with
 * StoreTimeoutError (S11): callers fail fast with a 503 instead of queueing
 * without bound behind an exhausted pool.
 */
export function postgresJsExecutor(sql: Pick<Sql, "unsafe">, opts: { timeoutMs?: number } = {}): SqlExecutor {
  return (text, params) => {
    const query = sql.unsafe(text, params as never[]);
    if (!opts.timeoutMs) return query;
    return withDeadline(Promise.resolve(query), opts.timeoutMs, () => {
      // The rejection after a cancel is already answered by the deadline.
      void Promise.resolve(query.cancel()).catch(() => {});
    });
  };
}

/**
 * One statement: the data-modifying CTEs always run, so the attestation,
 * every source row and the shared bodies are written together or not at all.
 * A body whose hash checks out is stored once in source_bodies (touching
 * last_used_at when it is already there); the source row then leaves `body`
 * null. Anything else keeps its body inline.
 */
export const INSERT_SQL = `
with a as (
  insert into attestations (
    deal, mint, mode, decision, reason, code, price_usd_e18, liquidity_usd_cents, pool_count,
    pools_json, pools_hash, flags, evaluated_at, issued_at, expires_at, message_hex, message_digest,
    signature_hex, attester, guard_report_json, source_hashes_json, sources_pruned
  ) values (
    $1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, $9::smallint,
    $10::text::jsonb, $11, $12::smallint, $13::bigint, $14::bigint, $15::bigint, $16, $17,
    $18, $19, $20::text::jsonb, $21::text::jsonb, $23::boolean
  )
  returning id
), src as (
  select * from jsonb_to_recordset($22::text::jsonb) as r(
    ordinal smallint, kind text, pool text, url text, sha256 text, fetched_at_ms bigint, body text, shared boolean
  )
), b as (
  insert into source_bodies (sha256, body)
  select distinct on (src.sha256) src.sha256, src.body from src where src.shared order by src.sha256
  on conflict (sha256) do update set last_used_at = now()
  returning 1
), s as (
  insert into attestation_sources (attestation_id, ordinal, kind, pool, url, sha256, fetched_at_ms, body)
  select a.id, src.ordinal, src.kind, src.pool, src.url, src.sha256, src.fetched_at_ms,
         case when src.shared then null else src.body end
  from a, src
  returning 1
)
select id::text as id, (select count(*) from s)::int as sources from a`;

export function insertParams(e: AttestationRecord): unknown[] {
  const r = e.report;
  const accepted = r.decision === "accepted";
  if (accepted !== (e.signed !== null)) throw new LogError("an accepted decision must be signed, and only then");
  const sourceHashes = e.sources.map((s) => ({ kind: s.kind, pool: s.pool, url: s.url, sha256: s.sha256, fetchedAtMs: s.fetchedAtMs }));
  if (e.omitBodies && accepted) throw new LogError("an accepted decision keeps its sources");
  const sources = e.omitBodies ? [] : storedSources(e.sources);
  return [
    e.deal,
    e.mint,
    e.mode,
    r.decision,
    r.reason,
    r.code,
    r.priceUsdE18,
    r.liquidityUsdCents,
    accepted ? r.poolCount : null,
    toJson(r.pools),
    r.poolsHashHex,
    accepted ? r.flags : null,
    r.evaluatedAt,
    e.signed?.issuedAt.toString() ?? null,
    e.signed?.expiresAt.toString() ?? null,
    e.signed?.messageHex ?? null,
    e.signed?.digestHex ?? null,
    e.signed?.signatureHex ?? null,
    e.attester,
    toJson(r),
    toJson(sourceHashes),
    toJson(sources),
    Boolean(e.omitBodies),
  ];
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Source rows for INSERT_SQL; a body is shared only when its hash is its own. */
function storedSources(sources: readonly SourceRecord[]) {
  return sources.map((s, ordinal) => ({
    ordinal,
    kind: s.kind,
    pool: s.pool,
    url: s.url,
    sha256: s.sha256,
    fetched_at_ms: s.fetchedAtMs,
    body: s.text,
    shared: SHA256_HEX.test(s.sha256) && sha256Hex(s.text) === s.sha256,
  }));
}

/** Source rows INSERT_SQL writes for this record. */
export function storedSourceCount(e: AttestationRecord): number {
  return e.omitBodies ? 0 : e.sources.length;
}

export const FIND_SQL = `
select deal, mint, mode, guard_report_json, issued_at::text as issued_at, expires_at::text as expires_at,
       message_hex, message_digest, signature_hex, attester, source_hashes_json, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as logged_at
from attestations where message_digest = $1 and decision = 'accepted'`;

/** Inline bodies (rows written before 0003) win; otherwise the shared body by hash. */
export const SOURCES_SQL = `
select s.kind, s.pool, s.url, s.sha256, s.fetched_at_ms::text as fetched_at_ms, coalesce(s.body, b.body) as body,
       s.body is null as shared
from attestations a
join attestation_sources s on s.attestation_id = a.id
left join source_bodies b on s.body is null and b.sha256 = s.sha256
where a.message_digest = $1 and a.decision = 'accepted'
order by s.ordinal`;

// ---------------------------------------------------------------------------
// Pruning refusals (spec S9)
// ---------------------------------------------------------------------------

export interface PruneOptions {
  /** Refusals older than this lose their raw bodies. */
  bodyDays: number;
  /** Refusals older than this are deleted. */
  rowDays: number;
  /** At most this many rows per step. */
  batch: number;
}

export const DEFAULT_PRUNE: PruneOptions = { bodyDays: 7, rowDays: 90, batch: 500 };
/** About one write in this many also runs a prune step, in the background. */
export const PRUNE_ONE_IN = 100;

const PRUNE_BODIES_SQL = `
with batch as (
  select id from attestations
  where decision = 'rejected' and not sources_pruned and created_at < $1::timestamptz
  order by created_at limit $2
  for update skip locked
), gone as (
  delete from attestation_sources s using batch where s.attestation_id = batch.id returning 1
), marked as (
  update attestations a set sources_pruned = true from batch where a.id = batch.id returning 1
)
select (select count(*) from marked)::int as n`;

const PRUNE_ROWS_SQL = `
with batch as (
  select id from attestations
  where decision = 'rejected' and created_at < $1::timestamptz
  order by created_at limit $2
  for update skip locked
), gone as (
  delete from attestations a using batch where a.id = batch.id returning 1
)
select (select count(*) from gone)::int as n`;

// A body is removed only when nothing references it and no write has used it
// since the cutoff. A write that reuses it touches last_used_at under a row
// lock, so the sweep either skips the row (locked) or rechecks the newer
// last_used_at and leaves it.
const PRUNE_ORPHANS_SQL = `
with batch as (
  select b.sha256 from source_bodies b
  where b.last_used_at < $1::timestamptz
    and not exists (select 1 from attestation_sources s where s.sha256 = b.sha256)
  order by b.last_used_at limit $2
  for update skip locked
), gone as (
  delete from source_bodies b using batch where b.sha256 = batch.sha256 and b.last_used_at < $1::timestamptz returning 1
)
select (select count(*) from gone)::int as n`;

/**
 * One bounded prune step. Never touches accepted attestations or the bodies
 * they reference. Returns how many rows each step affected.
 */
export async function pruneRefusals(
  exec: SqlExecutor,
  opts: PruneOptions = DEFAULT_PRUNE,
  nowMs: number = Date.now(),
): Promise<{ bodies: number; rows: number; orphans: number }> {
  const day = 86_400_000;
  const bodyCutoff = new Date(nowMs - opts.bodyDays * day).toISOString();
  const rowCutoff = new Date(nowMs - opts.rowDays * day).toISOString();
  const n = (r: readonly Record<string, unknown>[]) => Number(r[0]?.n ?? 0);
  const bodies = n(await exec(PRUNE_BODIES_SQL, [bodyCutoff, opts.batch]));
  const rows = n(await exec(PRUNE_ROWS_SQL, [rowCutoff, opts.batch]));
  const orphans = n(await exec(PRUNE_ORPHANS_SQL, [bodyCutoff, opts.batch]));
  return { bodies, rows, orphans };
}

function json<T>(v: unknown): T {
  return (typeof v === "string" ? JSON.parse(v) : v) as T;
}

function rowToLogged(row: Record<string, unknown>): LoggedAttestation {
  return {
    deal: String(row.deal),
    mint: String(row.mint),
    mode: row.mode === "live" ? "live" : "fixture",
    report: json<GuardReport>(row.guard_report_json),
    issuedAt: String(row.issued_at),
    expiresAt: String(row.expires_at),
    messageHex: String(row.message_hex),
    digestHex: String(row.message_digest),
    signatureHex: String(row.signature_hex),
    attester: String(row.attester),
    sourceHashes: json<LoggedAttestation["sourceHashes"]>(row.source_hashes_json),
    loggedAt: String(row.logged_at),
  };
}

function assertDigest(digestHex: string): void {
  if (!DIGEST_HEX.test(digestHex)) throw new LogError("digest must be 64 lowercase hex characters");
}

async function read(exec: SqlExecutor, text: string, digestHex: string) {
  assertDigest(digestHex);
  try {
    return await exec(text, [digestHex]);
  } catch (cause) {
    throw new LogError("could not read the attestation log", { cause });
  }
}

async function existingSigned(exec: SqlExecutor, digestHex: string): Promise<{ id: string; signatureHex: string } | null> {
  const rows = await exec("select id::text as id, signature_hex from attestations where message_digest = $1 and decision = 'accepted'", [
    digestHex,
  ]);
  const row = rows[0];
  return row ? { id: String(row.id), signatureHex: String(row.signature_hex) } : null;
}

export interface SqlLogOptions {
  random?: () => number;
  prune?: PruneOptions;
}

export function sqlLog(exec: SqlExecutor, opts: SqlLogOptions = {}): AttestationLog {
  const random = opts.random ?? Math.random;
  const maybePrune = () => {
    if (random() * PRUNE_ONE_IN >= 1) return;
    // In the background: a slow prune never delays a signature.
    void pruneRefusals(exec, opts.prune).then(
      (counts) => logEvent("info", "log_pruned", counts),
      (e: unknown) => logEvent("warn", "log_prune_failed", { error: describeError(e) }),
    );
  };
  return {
    async findByDigest(digestHex) {
      const row = (await read(exec, FIND_SQL, digestHex))[0];
      return row ? rowToLogged(row) : null;
    },
    async sources(digestHex) {
      const rows = await read(exec, SOURCES_SQL, digestHex);
      if (rows.length === 0) return (await this.findByDigest(digestHex)) ? [] : null;
      return rows.map((r) => {
        const sha256 = String(r.sha256);
        // A shared body is found by its hash, so it must still hash to it; a
        // missing or altered one is a storage fault, never served.
        if (typeof r.body !== "string" || (r.shared === true && sha256Hex(r.body) !== sha256)) {
          throw new LogError(`stored source body does not match its hash ${sha256}`);
        }
        return {
          kind: r.kind === "token" ? "token" : "candles",
          pool: typeof r.pool === "string" ? r.pool : null,
          url: String(r.url),
          sha256,
          fetchedAtMs: Number(r.fetched_at_ms),
          text: r.body,
        };
      });
    },
    async record(entry) {
      const params = insertParams(entry);
      let rows: readonly Record<string, unknown>[];
      try {
        rows = await exec(INSERT_SQL, params);
      } catch (cause) {
        // Two evaluations of one deal in the same second sign the same message
        // (Ed25519 is deterministic) and the unique digest index refuses the
        // second row. An identical signed record already logged is a success.
        const existing = entry.signed ? await existingSigned(exec, entry.signed.digestHex).catch(() => null) : null;
        if (existing && existing.signatureHex === entry.signed!.signatureHex) return existing.id;
        throw new LogError("could not write the attestation log", { cause });
      }
      const row = rows[0];
      if (!row || typeof row.id !== "string" || row.sources !== storedSourceCount(entry)) {
        throw new LogError("attestation log write was incomplete");
      }
      maybePrune();
      return row.id;
    },
    async ping() {
      try {
        // Both tables: a database without migration 0003 is not ready.
        await exec("select (select 1 from attestations limit 1) as a, (select 1 from source_bodies limit 1) as b", []);
      } catch (cause) {
        throw new LogError("attestation log is unreachable or not migrated", { cause });
      }
    },
  };
}

/** Development fallback when DATABASE_URL is unset. Never used in production (env schema). */
export function memoryLog(): AttestationLog & { readonly entries: readonly AttestationRecord[] } {
  const entries: { entry: AttestationRecord; loggedAt: string }[] = [];
  const find = (digestHex: string) => {
    assertDigest(digestHex);
    return entries.find((e) => e.entry.signed?.digestHex === digestHex);
  };
  return {
    get entries() {
      return entries.map((e) => e.entry);
    },
    async findByDigest(digestHex) {
      const found = find(digestHex);
      if (!found?.entry.signed) return null;
      const { entry, loggedAt } = found;
      const signed = entry.signed!;
      return {
        deal: entry.deal,
        mint: entry.mint,
        mode: entry.mode,
        report: JSON.parse(toJson(entry.report)) as GuardReport,
        issuedAt: signed.issuedAt.toString(),
        expiresAt: signed.expiresAt.toString(),
        messageHex: signed.messageHex,
        digestHex: signed.digestHex,
        signatureHex: signed.signatureHex,
        attester: entry.attester,
        sourceHashes: entry.sources.map((s) => ({ kind: s.kind, pool: s.pool, url: s.url, sha256: s.sha256, fetchedAtMs: s.fetchedAtMs })),
        loggedAt,
      };
    },
    async sources(digestHex) {
      const found = find(digestHex);
      return found?.entry.signed ? found.entry.sources.map((s) => ({ ...s })) : null;
    },
    async record(entry) {
      insertParams(entry); // same validation as the SQL log
      const same = entry.signed ? entries.findIndex((e) => e.entry.signed?.digestHex === entry.signed!.digestHex) : -1;
      if (same >= 0) {
        // Ed25519 is deterministic: one message, one signature. The same signed
        // message logged twice is the same record, not a conflict.
        if (entries[same]!.entry.signed!.signatureHex === entry.signed!.signatureHex) return String(same + 1);
        throw new LogError("attestation log write failed: duplicate digest");
      }
      entries.push({ entry, loggedAt: new Date().toISOString() });
      return String(entries.length);
    },
    async ping() {},
  };
}
