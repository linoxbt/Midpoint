/**
 * The full pipeline on real recorded market data (BONK, 2026-12-12), checked
 * against scripts/guard_oracle.py, an independent Python implementation using
 * exact fractions. Not simulated: these are unmodified API responses.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CoinGeckoClient } from "../src/coingecko";
import { evaluateLive } from "../src/evaluate";
import type { FetchLike } from "../src/http";
import { FIXTURE_MARKET, fixtureCoinGecko } from "../src/fixture-market";
import { CANDLE_FETCH_LAG_SECS } from "../src/guards";
import type { MintCheck } from "../src/solana";
import { addr, mintCheckFor } from "./builders";

/** A clean classic mint with BONK's 5 decimals, so the decimals cross-check compares like with like. */
function bonkMintCheck(mint: string): MintCheck {
  const check = mintCheckFor("classic-revoked", mint);
  if (!check.ok) throw new Error("fixture mint must pass");
  return { ok: true, mint: { ...check.mint, decimals: 5 } };
}

const DIR = fileURLToPath(new URL("../fixtures/bonk-market/", import.meta.url));
const files = Object.fromEntries(
  readdirSync(DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => [f, readFileSync(DIR + f, "utf8")]),
);
const expected = JSON.parse(files["expected.json"]!) as {
  mint: string;
  now: number;
  decision: string;
  reason: string | null;
  pools: { address: string; status: string; reason: string | null; candleCount: number; estimateUsdE18: string | null }[];
  priceUsdE18: string;
  liquidityUsdCents: string;
  poolCount: number;
  flags: number;
  poolsHashHex: string;
};

/**
 * The oracle evaluates at `now` with every response counted as fetched CANDLE_FETCH_LAG_SECS later
 * (scripts/guard_oracle.py FETCHED_AT), so the minute ending at `now` is complete.
 */
const fetchedAtMs = () => (expected.now + CANDLE_FETCH_LAG_SECS) * 1000;

const recordedFetch: FetchLike = async (url) => {
  const pool = /\/pools\/([^/]+)\/ohlcv\//.exec(url)?.[1];
  const body = pool ? files[`ohlcv-${pool}.json`] : url.includes(`/tokens/${expected.mint}?`) ? files["token.json"] : undefined;
  return { status: body === undefined ? 404 : 200, text: async () => body ?? "{}" };
};

describe("recorded BONK market, checked against the Python oracle", () => {
  it("reproduces every value of scripts/guard_oracle.py", async () => {
    const coingecko = new CoinGeckoClient({ apiKey: "unused", fetch: recordedFetch, nowMs: fetchedAtMs });
    const result = await evaluateLive(
      { coingecko, checkMint: async (m) => bonkMintCheck(m) },
      expected.mint,
      expected.now,
    );
    const r = result.report;
    expect(r.decision).toBe(expected.decision);
    expect(r.reason).toBe(expected.reason);
    expect(r.priceUsdE18).toBe(expected.priceUsdE18);
    expect(r.liquidityUsdCents).toBe(expected.liquidityUsdCents);
    expect(r.poolCount).toBe(expected.poolCount);
    expect(r.flags).toBe(expected.flags);
    // The oracle computes the pool-list hash (method 1); the signed method-2 hash is built on it.
    expect(r.poolListHashHex).toBe(expected.poolsHashHex);
    expect(
      r.pools.map(({ address, status, reason, candleCount, estimateUsdE18 }) => ({
        address,
        status,
        reason,
        candleCount,
        estimateUsdE18,
      })),
    ).toEqual(expected.pools);

    // One token response plus one candle response per candidate, each hashed for the log.
    expect(result.sources.map((s) => s.kind)).toEqual(["token", "candles", "candles", "candles"]);
    for (const s of result.sources) expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fixture mode reproduces the oracle from the bundled market, for any mint", async () => {
    const devnetMint = addr(42);
    const result = await evaluateLive(
      { coingecko: fixtureCoinGecko(), checkMint: async (m) => mintCheckFor("classic-revoked", m) },
      devnetMint,
      FIXTURE_MARKET.now,
    );
    expect(FIXTURE_MARKET.now).toBe(expected.now);
    expect(result.report.mint).toBe(devnetMint);
    expect(result.report.decision).toBe(expected.decision);
    expect(result.report.priceUsdE18).toBe(expected.priceUsdE18);
    expect(result.report.poolListHashHex).toBe(expected.poolsHashHex);
    expect(result.sources.every((s) => s.url.startsWith("https://fixture.invalid/"))).toBe(true);
    // B20: fixture data is reported as such, and its decimals are not compared with the stand-in mint's.
    expect(result.report.mode).toBe("fixture");
    expect(result.report.guards.guard4TokenRules.detail).toContain("decimals not compared");
  });

  it("refuses when CoinGecko's decimals differ from the mint account's (L6)", async () => {
    const coingecko = new CoinGeckoClient({ apiKey: "unused", fetch: recordedFetch, nowMs: fetchedAtMs });
    const result = await evaluateLive(
      { coingecko, checkMint: async (m) => mintCheckFor("classic-revoked", m) },
      expected.mint,
      expected.now,
    );
    expect(result.report.mode).toBe("live");
    expect(result.report).toMatchObject({ decision: "rejected", reason: "decimals_mismatch" });
    expect(result.report.guards.guard4TokenRules).toEqual({
      status: "fail",
      detail: "CoinGecko reports 5 decimals, the mint account has 6",
    });
    expect(result.args).toBeNull();
  });
});
