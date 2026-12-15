/**
 * Regression tests for the audit's pool-trust and data-shape findings (S1, S7,
 * B10, B11, B12, B5), built from the earlier auditor's reproductions. Every
 * market here is SIMULATED TEST DATA.
 */
import { describe, expect, it } from "vitest";

import { CoinGeckoClient, parseCandles, parseTokenSnapshot } from "../src/coingecko";
import { TRUSTED_QUOTE_MINTS } from "../src/config";
import { evaluateLive } from "../src/evaluate";
import { CANDLE_FETCH_LAG_SECS, estimatePool, MAX_POOL_WEIGHT_MEDIANS, poolWindowEnd, runGuards } from "../src/guards";
import { fakeFetch } from "./fake-fetch";
import {
  addr,
  type CandleRow,
  flatCandles,
  marketDeps,
  type Market,
  MINT,
  mintCheckFor,
  NOW,
  ohlcvDoc,
  SOL,
  tokenDoc,
  USDC,
} from "./builders";

/** A token the attacker created and prices themselves. */
const ATTACKER_QUOTE = addr(66);

async function live(market: Market, now = NOW) {
  const m = marketDeps(market);
  const result = await evaluateLive(m.deps, m.mint, now);
  return { ...m, result, report: result.report, pool: (n: number) => result.report.pools.find((p) => p.address === addr(n))! };
}

describe("S1: reserves count only against trusted quote assets (SIMULATED TEST DATA)", () => {
  it("lists wrapped SOL, USDC and USDT", () => {
    expect(TRUSTED_QUOTE_MINTS).toEqual([SOL, USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
  });

  it("SIMULATED TEST DATA: repro A: an inflated-reserve pool 14.9% off no longer sets the price", async () => {
    const { report, pool } = await live({
      pools: [
        { address: addr(100), reserve: "200000", live: "1.00", volume24h: "900000" },
        { address: addr(101), reserve: "999999999999", live: "1.149", volume24h: "10", other: ATTACKER_QUOTE },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.149", { count: 5, volume: "1" }) },
    });
    expect(pool(101)).toMatchObject({ status: "ineligible", reason: "untrusted_quote" });
    expect(report.decision).toBe("accepted");
    expect(report.priceUsd).toBe("1");
    expect(report.poolCount).toBe(1);
    expect(report.liquidityUsdCents).toBe("20000000");
  });

  it("SIMULATED TEST DATA: repro B: a lone fake pool can no longer set any price", async () => {
    const { report, pool, fetch } = await live({
      pools: [
        { address: addr(100), reserve: "9000", live: "1.00", volume24h: "900000" },
        { address: addr(101), reserve: "999999999999", live: "10", volume24h: "10", other: ATTACKER_QUOTE },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("10", { count: 5, volume: "1" }) },
    });
    expect(pool(101)).toMatchObject({ status: "ineligible", reason: "untrusted_quote" });
    expect(report).toMatchObject({ decision: "rejected", reason: "guard1_liquidity" });
    // An untrusted pool is not even a candidate: no candle call is spent on it.
    expect(fetch.calls.some((c) => c.url.includes(`/pools/${addr(101)}/`))).toBe(false);
  });

  it("SIMULATED TEST DATA: the other token decides, on either side of the pool", async () => {
    const { report, pool } = await live({
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00", side: "quote" },
        { address: addr(101), reserve: "100000", live: "1.00", side: "quote", other: ATTACKER_QUOTE },
        { address: addr(102), reserve: "100000", live: "1.00", side: "base", other: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00"), [addr(102)]: flatCandles("1.00") },
    });
    expect(pool(100)).toMatchObject({ side: "quote", status: "used" });
    expect(pool(101)).toMatchObject({ side: "quote", status: "ineligible", reason: "untrusted_quote" });
    expect(pool(102)).toMatchObject({ side: "base", status: "used" });
    expect(report.poolCount).toBe(2);
  });

  it("SIMULATED TEST DATA: untrusted pools do not take candidate slots from real ones", async () => {
    const fakes = [110, 111, 112, 113, 114].map((n) => ({
      address: addr(n),
      reserve: "999999999",
      live: "5",
      volume24h: "999999999",
      other: ATTACKER_QUOTE,
    }));
    const { report, pool } = await live({
      pools: [...fakes, { address: addr(100), reserve: "100000", live: "1.00", volume24h: "1000" }],
      candles: { [addr(100)]: flatCandles("1.00"), ...Object.fromEntries(fakes.map((f) => [f.address, flatCandles("5")])) },
    });
    expect(pool(100).status).toBe("used");
    expect(report.decision).toBe("accepted");
    expect(report.priceUsd).toBe("1");
  });

  it("engine 2 (recomputing an old log) still counts every pool", () => {
    const token = parseTokenSnapshot(
      tokenDoc(MINT, [{ address: addr(101), reserve: "999999999999", live: "10", other: ATTACKER_QUOTE }]),
    );
    const candles = new Map([[addr(101), parseCandles(ohlcvDoc(flatCandles("10", { count: 5, volume: "1" })))]]);
    const old = runGuards({ mint: MINT, mode: "live", now: NOW, mintCheck: mintCheckFor("classic-revoked"), token, candles, engine: 2 });
    expect(old.report).toMatchObject({ decision: "accepted", priceUsd: "10" });
    const now = runGuards({ mint: MINT, mode: "live", now: NOW, mintCheck: mintCheckFor("classic-revoked"), token, candles });
    expect(now.report).toMatchObject({ decision: "rejected", reason: "guard1_liquidity" });
  });
});

describe("S1 defence in depth: pool weight cap in P (SIMULATED TEST DATA)", () => {
  it(`SIMULATED TEST DATA: with 3+ pools one pool weighs at most ${MAX_POOL_WEIGHT_MEDIANS} x the others' median reserve`, async () => {
    const { report, result } = await live({
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "100000", live: "1.00" },
        { address: addr(102), reserve: "10000000", live: "1.10" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00"), [addr(102)]: flatCandles("1.10") },
    });
    expect(report.decision).toBe("accepted");
    // Uncapped P would be 11,200,000 / 10,200,000 = 1.098...; capped: (100k + 100k + 1.1 x 1M) / 1.2M = 13/12.
    expect(report.priceUsd).toBe("1.083333333333333333");
    // Guard 1 and the signed liquidity still use the reported reserves.
    expect(result.args?.liquidityUsdCents).toBe(1_020_000_000n);
  });

  it("SIMULATED TEST DATA: two pools are never capped", async () => {
    const { report } = await live({
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(102), reserve: "10000000", live: "1.10" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(102)]: flatCandles("1.10") },
    });
    // (100k + 11M) / 10.1M
    expect(report.priceUsd).toBe("1.099009900990099009");
  });
});

describe("S7: one fake pool can no longer block signing (SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: a real $5M pool and a fake $6M pool 10% off its own candles: signed from the real pool", async () => {
    const { report, pool } = await live({
      pools: [
        { address: addr(100), reserve: "5000000", live: "1.00", volume24h: "900000" },
        { address: addr(101), reserve: "6000000", live: "1.10", volume24h: "10", other: ATTACKER_QUOTE },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00", { count: 5, volume: "1" }) },
    });
    expect(pool(101)).toMatchObject({ status: "ineligible", reason: "untrusted_quote" });
    expect(report.decision).toBe("accepted");
    expect(report.priceUsd).toBe("1");
    expect(report.guards.guard2Deviation.detail).toBe("0 of 1 pool excluded, holding 0% of reserves (limit 50%)");
  });
});

describe("B10: freshness per pool (SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: a pool that last traded 25 minutes ago is excluded, not priced from", async () => {
    const { report, pool } = await live({
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "100000", live: "1.07" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.14", { count: 5, end: NOW - 1500 }) },
    });
    expect(pool(101)).toMatchObject({ status: "excluded", reason: "stale_candles", candleCount: 5 });
    expect(report.decision).toBe("accepted");
    expect(report.priceUsd).toBe("1");
    expect(report.guards.dataFreshness?.detail).toContain("1 pool with older data excluded");
    // Its reserve counts as excluded in guard 2: 50% exactly passes.
    expect(report.guards.guard2Deviation.detail).toContain("1 of 2 pools excluded, holding 50% of reserves");
  });

  it("SIMULATED TEST DATA: a stale pool holding most reserves makes guard 2 refuse (skipping a pool never makes signing easier)", async () => {
    const { report } = await live({
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "300000", live: "1.00" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00", { count: 10, end: NOW - 600 }) },
    });
    expect(report).toMatchObject({ decision: "rejected", reason: "guard2_excluded_share" });
  });
});

describe("B11: malformed upstream data refuses instead of throwing (SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: repro E: a pool address that is not a Solana address makes the pool ineligible", () => {
    const doc = JSON.parse(tokenDoc(MINT, [{ address: addr(100), reserve: "100000", live: "1" }]));
    doc.included[0].attributes.address = "not-a-pool-0OIl";
    const token = parseTokenSnapshot(JSON.stringify(doc));
    const candles = new Map([["not-a-pool-0OIl", parseCandles(ohlcvDoc(flatCandles("1")))]]);
    const r = runGuards({ mint: MINT, mode: "live", now: NOW, mintCheck: mintCheckFor("classic-revoked"), token, candles });
    expect(r.report.pools[0]).toMatchObject({ status: "ineligible", reason: "invalid_address" });
    expect(r.report).toMatchObject({ decision: "rejected", reason: "guard1_liquidity" });
  });
});

describe("B12: candles must start on a minute boundary (SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: repro G: 30 misaligned rows no longer inflate candleCount or the estimate", () => {
    const rows: CandleRow[] = [...flatCandles("1.00", { count: 29, end: NOW - 60 })];
    for (let i = 0; i < 30; i++) rows.push({ t: NOW - 60 - i, h: "2", l: "2", c: "2", v: "100" });
    const est = estimatePool(parseCandles(ohlcvDoc(rows)), NOW);
    // 29 minutes at 1.00 and the one aligned row (NOW - 60) at 2.00, all volume 100.
    expect(est.candleCount).toBe(30);
    expect(est.estimate).toEqual({ n: 31n, d: 30n });
    // Engine 2 counted every row as its own minute.
    expect(estimatePool(parseCandles(ohlcvDoc(rows)), NOW, 2).candleCount).toBe(59);
  });
});

describe("B5: a candle is complete only if it was complete when fetched (SIMULATED TEST DATA)", () => {
  // Thirty calm minutes up to NOW - 60, then the minute [NOW - 60, NOW) as a response fetched at NOW - 2 saw it:
  // still trading, pumped, partial volume.
  const rows: CandleRow[] = [...flatCandles("1.00", { end: NOW - 60 }), { t: NOW - 60, h: "1.5", l: "1.5", c: "1.5", v: "100" }];

  it("bounds each pool's window by its fetch time minus the lag margin", () => {
    expect(CANDLE_FETCH_LAG_SECS).toBe(5);
    expect(poolWindowEnd(NOW + 10, NOW - 2)).toBe(NOW - 60);
    expect(poolWindowEnd(NOW + 10, NOW + 5)).toBe(NOW);
    expect(poolWindowEnd(NOW + 10, NOW + 4)).toBe(NOW - 60);
    expect(poolWindowEnd(NOW + 10, NOW + 3600)).toBe(NOW);
    expect(poolWindowEnd(NOW + 10, undefined)).toBe(NOW);
    expect(poolWindowEnd(NOW + 10, NOW - 2, 2)).toBe(NOW);
  });

  it("SIMULATED TEST DATA: a cached response fetched 2 s before the minute closed does not pass that minute off as complete", async () => {
    const est = estimatePool(parseCandles(ohlcvDoc(rows)), NOW + 10, 3, NOW - 2);
    expect(est).toMatchObject({ candleCount: 30, windowEnd: NOW - 60, estimate: { n: 1n, d: 1n } });
    // Through the evaluator: the response was fetched (or cached) at NOW - 2 and the evaluation runs at NOW + 10.
    const token = tokenDoc(MINT, [{ address: addr(100), reserve: "100000", live: "1.00" }]);
    const fetch = fakeFetch({ [`/tokens/${MINT}?include=top_pools`]: token, [`/pools/${addr(100)}/ohlcv/minute`]: ohlcvDoc(rows) });
    const coingecko = new CoinGeckoClient({ apiKey: "k", fetch, nowMs: () => (NOW - 2) * 1000 });
    const { report } = await evaluateLive({ coingecko, checkMint: async (m) => mintCheckFor("classic-revoked", m) }, MINT, NOW + 10);
    expect(report.pools[0]).toMatchObject({ windowEnd: NOW - 60, estimateUsd: "1", candleCount: 30, status: "used" });
    expect(report.priceUsd).toBe("1");
    // Engine 2 took the partial minute as complete: (29 x 1 + 1.5) / 30.
    const old = estimatePool(parseCandles(ohlcvDoc(rows)), NOW + 10, 2);
    expect(old).toMatchObject({ candleCount: 30, estimate: { n: 61n, d: 60n } });
  });
});
