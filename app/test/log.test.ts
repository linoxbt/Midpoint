import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";

import type { SourceRecord } from "@midpoint/core/evaluate";
import type { GuardReport } from "@midpoint/core/guards";

import { type AttestationLog, type AttestationRecord, insertParams, LogError, memoryLog, type SqlExecutor, sqlLog } from "@/server/log";

const MIGRATION = readFileSync(new URL("../db/migrations/0001_attestations.sql", import.meta.url), "utf8");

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

describe("attestation log on Postgres (PGlite)", () => {
  let db: PGlite;
  let exec: SqlExecutor;

  beforeEach(async () => {
    db = new PGlite();
    await db.exec(MIGRATION);
    exec = async (text, params) => (await db.query<Record<string, unknown>>(text, [...params])).rows;
  });

  it("the migration is idempotent", async () => {
    await db.exec(MIGRATION);
  });

  it("stores an accepted decision with every source, in one statement", async () => {
    const log = sqlLog(exec);
    const id = await log.record(record("accepted"));
    const rows = (await db.query<Record<string, unknown>>("select * from attestations")).rows;
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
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

    const sources = (await db.query<Record<string, unknown>>("select * from attestation_sources order by ordinal")).rows;
    expect(sources.map((s) => [s.kind, s.pool, s.body])).toEqual([
      ["token", null, '{"data":1}'],
      ["candles", "poolA", '{"data":2}'],
    ]);
  });

  it("stores a rejection without signature fields", async () => {
    await sqlLog(exec).record(record("rejected"));
    const row = (await db.query<Record<string, unknown>>("select * from attestations")).rows[0]!;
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
    await expect(exec((await import("@/server/log")).INSERT_SQL, params)).rejects.toThrow(/accepted_is_signed/);
  });

  it("writes nothing when any part of the statement fails", async () => {
    const log = sqlLog(exec);
    await log.record(record("accepted", "ef".repeat(32)));
    // Same digest again: the unique index fails the whole statement, sources included.
    await expect(log.record(record("accepted", "ef".repeat(32)))).rejects.toThrow(LogError);
    expect((await db.query("select count(*)::int as n from attestations")).rows).toEqual([{ n: 1 }]);
    expect((await db.query("select count(*)::int as n from attestation_sources")).rows).toEqual([{ n: 2 }]);
  });

  it("ping fails before the migration has run", async () => {
    const empty = new PGlite();
    const log = sqlLog(async (text, params) => (await empty.query<Record<string, unknown>>(text, [...params])).rows);
    await expect(log.ping()).rejects.toThrow(LogError);
    await expect(sqlLog(exec).ping()).resolves.toBeUndefined();
  });
});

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

readContract("Postgres via PGlite", async () => {
  const db = new PGlite();
  await db.exec(MIGRATION);
  return sqlLog(async (text, params) => (await db.query<Record<string, unknown>>(text, [...params])).rows);
});
readContract("memory", async () => memoryLog());
