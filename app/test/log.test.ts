import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { SourceRecord } from "@midpoint/core/evaluate";
import type { GuardReport } from "@midpoint/core/guards";

import {
  type AttestationLog,
  type AttestationRecord,
  INSERT_SQL,
  insertParams,
  LogError,
  memoryLog,
  postgresJsExecutor,
  type SqlExecutor,
  sqlLog,
} from "@/server/log";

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

/**
 * A Postgres backend for the shared suites. PGlite always runs; a real server
 * runs too when TEST_DATABASE_URL is set (CI sets it), through the same
 * postgres.js executor production uses: PGlite alone missed a parameter-typing
 * bug that only real Postgres with postgres.js shows.
 */
interface PgBackend {
  name: string;
  /** Empty database: no tables. */
  reset(): Promise<void>;
  migrate(): Promise<void>;
  exec: SqlExecutor;
  close(): Promise<void>;
}

function pgliteBackend(): PgBackend {
  let db = new PGlite();
  return {
    name: "PGlite",
    async reset() {
      await db.close();
      db = new PGlite();
    },
    async migrate() {
      await db.exec(MIGRATION);
    },
    exec: async (text, params) => (await db.query<Record<string, unknown>>(text, [...params])).rows,
    close: () => db.close(),
  };
}

function postgresBackend(url: string): PgBackend {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  return {
    name: "Postgres server via postgres.js",
    async reset() {
      await sql.unsafe("drop table if exists attestation_sources, attestations cascade");
    },
    async migrate() {
      await sql.unsafe(MIGRATION);
    },
    exec: postgresJsExecutor(sql),
    close: () => sql.end({ timeout: 5 }),
  };
}

const BACKENDS: (() => PgBackend)[] = [pgliteBackend];
if (process.env.TEST_DATABASE_URL) {
  const url = process.env.TEST_DATABASE_URL;
  BACKENDS.push(() => postgresBackend(url));
}

for (const makeBackend of BACKENDS) {
  const backend = makeBackend();
  // Both suites below share the backend; close it once the file is done.
  afterAll(() => backend.close());
  const exec = backend.exec;
  const rows = async (text: string) => Array.from(await exec(text, []));

  describe(`attestation log on ${backend.name}`, () => {
    beforeEach(async () => {
      await backend.reset();
      await backend.migrate();
    });
    it("the migration is idempotent", async () => {
      await backend.migrate();
    });

    it("stores an accepted decision with every source, in one statement", async () => {
      const log = sqlLog(exec);
      const id = await log.record(record("accepted"));
      const stored = await rows("select * from attestations");
      expect(stored).toHaveLength(1);
      const row = stored[0]!;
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

      // JSON columns hold structured JSON, not a JSON-encoded string.
      expect(
        await rows(
          "select jsonb_typeof(pools_json) as pools, jsonb_typeof(guard_report_json) as report, jsonb_typeof(source_hashes_json) as hashes from attestations",
        ),
      ).toEqual([{ pools: "array", report: "object", hashes: "array" }]);

      const sources = await rows("select * from attestation_sources order by ordinal");
      expect(sources.map((s) => [s.kind, s.pool, s.body])).toEqual([
        ["token", null, '{"data":1}'],
        ["candles", "poolA", '{"data":2}'],
      ]);
    });

    it("stores a rejection without signature fields", async () => {
      await sqlLog(exec).record(record("rejected"));
      const row = (await rows("select * from attestations"))[0]!;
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
      await expect(exec(INSERT_SQL, params)).rejects.toThrow(/accepted_is_signed/);
    });

    it("writes nothing when any part of the statement fails", async () => {
      const log = sqlLog(exec);
      await log.record(record("accepted", "ef".repeat(32)));
      // Same digest, another signature: the unique index fails the whole statement, sources included.
      const forged = record("accepted", "ef".repeat(32));
      forged.signed = { ...forged.signed!, signatureHex: "22".repeat(64) };
      await expect(log.record(forged)).rejects.toThrow(LogError);
      expect(await rows("select count(*)::int as n from attestations")).toEqual([{ n: 1 }]);
      expect(await rows("select count(*)::int as n from attestation_sources")).toEqual([{ n: 2 }]);
    });

    it("B11: logging the identical signed record twice succeeds once, with the same id", async () => {
      const log = sqlLog(exec);
      const first = await log.record(record("accepted", "fa".repeat(32)));
      expect(await log.record(record("accepted", "fa".repeat(32)))).toBe(first);
      expect(await rows("select count(*)::int as n from attestations")).toEqual([{ n: 1 }]);
    });

    it("ping fails before the migration has run", async () => {
      await backend.reset();
      await expect(sqlLog(exec).ping()).rejects.toThrow(LogError);
      await backend.migrate();
      await expect(sqlLog(exec).ping()).resolves.toBeUndefined();
    });
  });

  readContract(backend.name, async () => {
    await backend.reset();
    await backend.migrate();
    return sqlLog(exec);
  });
}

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

readContract("memory", async () => memoryLog());
