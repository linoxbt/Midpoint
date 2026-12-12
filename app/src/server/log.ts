/**
 * The attestation log (spec: "Attestation log"). Every decision the signer
 * makes is written here, with the raw upstream responses, before a
 * signature leaves the server. If the write fails, no signature is returned.
 *
 * Storage is behind a tiny SQL executor so the same statements run on
 * Postgres (postgres.js in production) and PGlite (tests).
 */
import type { SourceRecord } from "@midpoint/core/evaluate";
import type { GuardReport } from "@midpoint/core/guards";

import { toJson } from "./http";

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

export interface AttestationLog {
  /** Stores one decision and its sources atomically; returns the row id. */
  record(entry: AttestationRecord): Promise<string>;
  /** Throws when storage is unreachable. */
  ping(): Promise<void>;
}

export class LogError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LogError";
  }
}

/** Runs one parameterised statement and returns its rows. */
export type SqlExecutor = (text: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>;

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
    $10::jsonb, $11, $12::smallint, $13::bigint, $14::bigint, $15::bigint, $16, $17,
    $18, $19, $20::jsonb, $21::jsonb
  )
  returning id
), s as (
  insert into attestation_sources (attestation_id, ordinal, kind, pool, url, sha256, fetched_at_ms, body)
  select a.id, src.ordinal, src.kind, src.pool, src.url, src.sha256, src.fetched_at_ms, src.body
  from a, jsonb_to_recordset($22::jsonb) as src(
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

export function sqlLog(exec: SqlExecutor): AttestationLog {
  return {
    async record(entry) {
      const params = insertParams(entry);
      let rows: readonly Record<string, unknown>[];
      try {
        rows = await exec(INSERT_SQL, params);
      } catch (cause) {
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
  const entries: AttestationRecord[] = [];
  return {
    entries,
    async record(entry) {
      insertParams(entry); // same validation as the SQL log
      entries.push(entry);
      return String(entries.length);
    },
    async ping() {},
  };
}
