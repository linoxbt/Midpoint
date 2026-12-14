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

import type { Sql } from "postgres";

import { StoreError, toJson } from "./http";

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

/** The production executor: postgres.js, unprepared (transaction poolers). */
export function postgresJsExecutor(sql: Sql): SqlExecutor {
  return (text, params) => sql.unsafe(text, params as never[]);
}

/**
 * One statement: the data-modifying CTE always runs, so the attestation and
 * every source row are written together or not at all.
 */
export const INSERT_SQL = `
with a as (
  insert into attestations (
    deal, mint, mode, decision, reason, code, price_usd_e18, liquidity_usd_cents, pool_count,
    pools_json, pools_hash, flags, evaluated_at, issued_at, expires_at, message_hex, message_digest,
    signature_hex, attester, guard_report_json, source_hashes_json
  ) values (
    $1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, $9::smallint,
    $10::text::jsonb, $11, $12::smallint, $13::bigint, $14::bigint, $15::bigint, $16, $17,
    $18, $19, $20::text::jsonb, $21::text::jsonb
  )
  returning id
), s as (
  insert into attestation_sources (attestation_id, ordinal, kind, pool, url, sha256, fetched_at_ms, body)
  select a.id, src.ordinal, src.kind, src.pool, src.url, src.sha256, src.fetched_at_ms, src.body
  from a, jsonb_to_recordset($22::text::jsonb) as src(
    ordinal smallint, kind text, pool text, url text, sha256 text, fetched_at_ms bigint, body text
  )
  returning 1
)
select id::text as id, (select count(*) from s)::int as sources from a`;

export function insertParams(e: AttestationRecord): unknown[] {
  const r = e.report;
  const accepted = r.decision === "accepted";
  if (accepted !== (e.signed !== null)) throw new LogError("an accepted decision must be signed, and only then");
  const sourceHashes = e.sources.map((s) => ({ kind: s.kind, pool: s.pool, url: s.url, sha256: s.sha256, fetchedAtMs: s.fetchedAtMs }));
  const sources = e.sources.map((s, ordinal) => ({
    ordinal,
    kind: s.kind,
    pool: s.pool,
    url: s.url,
    sha256: s.sha256,
    fetched_at_ms: s.fetchedAtMs,
    body: s.text,
  }));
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
  ];
}

export const FIND_SQL = `
select deal, mint, mode, guard_report_json, issued_at::text as issued_at, expires_at::text as expires_at,
       message_hex, message_digest, signature_hex, attester, source_hashes_json, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as logged_at
from attestations where message_digest = $1 and decision = 'accepted'`;

export const SOURCES_SQL = `
select s.kind, s.pool, s.url, s.sha256, s.fetched_at_ms::text as fetched_at_ms, s.body
from attestations a join attestation_sources s on s.attestation_id = a.id
where a.message_digest = $1 and a.decision = 'accepted'
order by s.ordinal`;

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
  const rows = await exec(
    "select id::text as id, signature_hex from attestations where message_digest = $1 and decision = 'accepted'",
    [digestHex],
  );
  const row = rows[0];
  return row ? { id: String(row.id), signatureHex: String(row.signature_hex) } : null;
}

export function sqlLog(exec: SqlExecutor): AttestationLog {
  return {
    async findByDigest(digestHex) {
      const row = (await read(exec, FIND_SQL, digestHex))[0];
      return row ? rowToLogged(row) : null;
    },
    async sources(digestHex) {
      const rows = await read(exec, SOURCES_SQL, digestHex);
      if (rows.length === 0) return (await this.findByDigest(digestHex)) ? [] : null;
      return rows.map((r) => ({
        kind: r.kind === "token" ? "token" : "candles",
        pool: typeof r.pool === "string" ? r.pool : null,
        url: String(r.url),
        sha256: String(r.sha256),
        fetchedAtMs: Number(r.fetched_at_ms),
        text: String(r.body),
      }));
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
      if (!row || typeof row.id !== "string" || row.sources !== entry.sources.length) {
        throw new LogError("attestation log write was incomplete");
      }
      return row.id;
    },
    async ping() {
      try {
        await exec("select 1 from attestations limit 1", []);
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
