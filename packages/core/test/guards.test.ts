import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";

import { base58Decode } from "../src/base58";
import { type AttestationSigner, keypairSigner, signAttestation, SignerError } from "../src/attest";
import { evaluateLive, evaluateReplay, replayMoment } from "../src/evaluate";
import { estimatePool, median, replayLivePrice, runGuards, SINGLE_POOL_NOTE, toHex } from "../src/guards";
import { decodeMessage, FLAG_SINGLE_POOL, type MessageContext, messageDigest } from "../src/message";
import { MAX_ATTESTATION_TTL_SECS, WINDOW_SECS } from "../src/onchain";
import { poolsHash } from "../src/pools";
import { CoinGeckoResponseError, parseCandles, parseTokenSnapshot } from "../src/coingecko";
import {
  addr,
  type CandleRow,
  FETCHED_AT,
  flatCandles,
  marketDeps,
  type Market,
  MINT,
  mintCheckFor,
  NOW,
  ohlcvDoc,
  simplePools,
  tokenDoc,
} from "./builders";

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SECRET = new Uint8Array([...SEED, ...ed25519.getPublicKey(SEED)]);
const context = (tokenMint = MINT): MessageContext => ({
  genesisHash: addr(1),
  programId: addr(2),
  deal: addr(9),
  tokenMint,
  createdAt: BigInt(NOW - 100),
});

async function live(market: Market) {
  const m = marketDeps(market);
  const result = await evaluateLive(m.deps, m.mint, NOW);
  return { ...m, result, report: result.report, pool: (n: number) => result.report.pools.find((p) => p.address === addr(n))! };
}

function candleCalls(fetch: { calls: { url: string }[] }): string[] {
  return fetch.calls.filter((c) => c.url.includes("/ohlcv/")).map((c) => c.url);
}

describe("guard 1, liquidity (SIMULATED TEST DATA)", () => {
  it("S1 SIMULATED TEST DATA: rejects when qualifying liquidity totals below $50,000", async () => {
    const { report, result } = await live(simplePools([{ reserve: "20000", price: "0.5" }, { reserve: "29999.99", price: "0.5" }]));
    expect(report.decision).toBe("rejected");
    expect(report.reason).toBe("guard1_liquidity");
    expect(report.guards.guard1Liquidity.status).toBe("fail");
    expect(report.guards.guard1Liquidity.detail).toBe("$49,999.99 across 2 pools (minimum $50,000)");
    expect(result.args).toBeNull();
    expect(report.priceUsdE18).toBeNull();
  });

  it("S1 boundary SIMULATED TEST DATA: exactly $50,000 passes", async () => {
    const { report } = await live(simplePools([{ reserve: "25000", price: "0.5" }, { reserve: "25000", price: "0.5" }]));
    expect(report.decision).toBe("accepted");
    expect(report.liquidityUsdCents).toBe("5000000");
  });
});

describe("guard 2, pool deviation (SIMULATED TEST DATA)", () => {
  const threePools = (cLive: string): Market => ({
    pools: [
      { address: addr(100), reserve: "100000", live: "1.00" },
      { address: addr(101), reserve: "100000", live: "1.00" },
      { address: addr(102), reserve: "50000", live: cLive },
    ],
    candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00"), [addr(102)]: flatCandles("1.00") },
  });

  it("S2 SIMULATED TEST DATA: excludes one pool more than 8% from its estimate; the token still passes", async () => {
    const { report, pool } = await live(threePools("1.0801"));
    expect(report.decision).toBe("accepted");
    expect(pool(102)).toMatchObject({ status: "excluded", reason: "deviation", deviation: "0.0801" });
    expect(report.poolCount).toBe(2);
    expect(report.liquidityUsdCents).toBe("20000000");
    expect(report.guards.guard2Deviation.detail).toContain("1 of 3 pools excluded, holding 20% of reserves");
  });

  it("S2 boundary SIMULATED TEST DATA: a pool exactly 8% away stays", async () => {
    const { report, pool } = await live(threePools("0.92"));
    expect(pool(102)).toMatchObject({ status: "used", reason: null, deviation: "0.08" });
    expect(report.poolCount).toBe(3);
  });

  it("S3 SIMULATED TEST DATA: rejects when excluded pools held more than 50% of reserves", async () => {
    const market: Market = {
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "60000", live: "1.50" },
        { address: addr(102), reserve: "50000", live: "0.50" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00"), [addr(102)]: flatCandles("1.00") },
    };
    const { report } = await live(market);
    expect(report.decision).toBe("rejected");
    expect(report.reason).toBe("guard2_excluded_share");
    expect(report.guards.guard2Deviation.status).toBe("fail");
    expect(report.guards.guard1Liquidity.status).toBe("skipped");
  });

  it("S3 SIMULATED TEST DATA: the share counts only pools that passed step 3, not ineligible ones", async () => {
    const market: Market = {
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "110000", live: "1.50" },
        // Large but without enough candles: must not dilute the excluded share.
        { address: addr(102), reserve: "500000", live: "1.00" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00"), [addr(102)]: flatCandles("1.00", { count: 4 }) },
    };
    const { report, pool } = await live(market);
    expect(pool(102).reason).toBe("too_few_candles");
    expect(report.reason).toBe("guard2_excluded_share");
    expect(report.guards.guard2Deviation.detail).toContain("1 of 2 pools excluded");
  });

  it("S3 boundary SIMULATED TEST DATA: exactly 50% excluded passes guard 2", async () => {
    const market: Market = {
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "100000", live: "2.00" },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00") },
    };
    const { report } = await live(market);
    expect(report.guards.guard2Deviation.status).toBe("pass");
    expect(report.decision).toBe("accepted");
    expect(report.poolCount).toBe(1);
  });

  it("SIMULATED TEST DATA: a pool with no live price for the token's side counts as excluded", async () => {
    const market: Market = {
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "40000", live: null },
      ],
      candles: { [addr(100)]: flatCandles("1.00"), [addr(101)]: flatCandles("1.00") },
    };
    const { report, pool } = await live(market);
    expect(pool(101)).toMatchObject({ status: "excluded", reason: "no_live_price" });
    expect(report.decision).toBe("accepted");
    expect(report.poolCount).toBe(1);
  });
});

describe("guard 3, cross-pool agreement (SIMULATED TEST DATA)", () => {
  it("S4 SIMULATED TEST DATA: rejects two pools more than 15% apart", async () => {
    const { report } = await live(simplePools([{ reserve: "100000", price: "1.00" }, { reserve: "100000", price: "1.1501" }]));
    expect(report.decision).toBe("rejected");
    expect(report.reason).toBe("guard3_spread");
    expect(report.guards.guard3Agreement.detail).toContain("spread 15.01%");
  });

  it("S4 boundary SIMULATED TEST DATA: exactly 15% passes, and P is reserve-weighted", async () => {
    const { report } = await live(simplePools([{ reserve: "100000", price: "1.00" }, { reserve: "100000", price: "1.15" }]));
    expect(report.decision).toBe("accepted");
    expect(report.priceUsd).toBe("1.075");
    expect(report.priceUsdE18).toBe("1075000000000000000");
    expect(report.flags).toBe(0);
    expect(report.notes).toEqual([]);
  });
});

describe("guard 4, token rules (SIMULATED TEST DATA)", () => {
  const market = simplePools([{ reserve: "100000", price: "1.00" }]);
  it.each([
    ["S5", "classic-mint-authority", "MintAuthorityActive"],
    ["S6", "classic-freeze-authority", "FreezeAuthorityActive"],
    ["", "classic-13-decimals", "UnsupportedDecimals"],
    ["", "token2022-transfer-fee", "UnsupportedTokenExtension"],
  ])("%s SIMULATED TEST DATA: %s is rejected as %s before any CoinGecko call", async (_s, fixture, code) => {
    const { report, fetch, mintChecks } = await live({ ...market, mintFixture: fixture });
    expect(report.decision).toBe("rejected");
    expect(report.reason).toBe("guard4_token_rules");
    expect(report.code).toBe(code);
    expect(report.guards.guard4TokenRules.status).toBe("fail");
    expect(report.pools).toEqual([]);
    expect(fetch.calls).toHaveLength(0);
    expect(mintChecks()).toBe(1);
  });

  it("SIMULATED TEST DATA: a Token-2022 mint with only metadata extensions passes", async () => {
    const { report } = await live({ ...market, pools: market.pools.map((p) => ({ ...p, reserve: "60000" })), mintFixture: "token2022-metadata", decimals: 9 });
    expect(report.guards.guard4TokenRules.status).toBe("pass");
    expect(report.decision).toBe("accepted");
  });
});

describe("pool eligibility (SIMULATED TEST DATA)", () => {
  it("S7 SIMULATED TEST DATA: a pool younger than 30 minutes is ineligible and its candles are not fetched", async () => {
    const market = simplePools([{ reserve: "100000", price: "1.00" }, { reserve: "100000", price: "1.00" }]);
    market.pools[0]!.ageSecs = 1_799;
    market.pools[1]!.ageSecs = 1_800;
    const { report, pool, fetch } = await live(market);
    expect(pool(100)).toMatchObject({ status: "ineligible", reason: "too_young" });
    expect(pool(101)).toMatchObject({ status: "used", reason: null });
    expect(candleCalls(fetch)).toHaveLength(1);
    expect(candleCalls(fetch)[0]).toContain(addr(101));
    expect(report.decision).toBe("accepted");
  });

  it("SIMULATED TEST DATA: a pool without pool_created_at is ineligible", async () => {
    const market = simplePools([{ reserve: "100000", price: "1.00" }, { reserve: "100000", price: "1.00" }]);
    market.pools[0]!.ageSecs = null;
    const { pool } = await live(market);
    expect(pool(100).reason).toBe("missing_created_at");
  });

  it("S8 SIMULATED TEST DATA: a pool below $10,000 reserve is ineligible; exactly $10,000 qualifies", async () => {
    const { pool, report } = await live(
      simplePools([
        { reserve: "9999.99", price: "1.00" },
        { reserve: "10000", price: "1.00" },
        { reserve: "60000", price: "1.00" },
      ]),
    );
    expect(pool(100)).toMatchObject({ status: "ineligible", reason: "reserve_below_min" });
    expect(pool(101)).toMatchObject({ status: "used" });
    expect(report.liquidityUsdCents).toBe("7000000");
  });

  it("SIMULATED TEST DATA: missing and absurd reserves are ineligible", async () => {
    const market = simplePools([
      { reserve: "100000", price: "1.00" },
      { reserve: "100000", price: "1.00" },
      { reserve: "100000", price: "1.00" },
    ]);
    market.pools[0]!.reserve = null;
    market.pools[1]!.reserve = "1000000000000.01";
    const { pool } = await live(market);
    expect(pool(100).reason).toBe("missing_reserve");
    expect(pool(101).reason).toBe("reserve_out_of_range");
    expect(pool(102).status).toBe("used");
  });

  it("S9 SIMULATED TEST DATA: fewer than 5 traded candles in the window makes a pool ineligible", async () => {
    const sparse: CandleRow[] = [
      ...flatCandles("1.00", { count: 4 }),
      // Zero-volume minutes do not count.
      ...Array.from({ length: 10 }, (_, i) => ({ t: NOW - 60 * (10 + i), h: "1", l: "1", c: "1", v: "0" })),
      // The open minute (t = now) and anything older than the window do not count.
      { t: NOW, h: "1", l: "1", c: "1", v: "50" },
      { t: NOW - WINDOW_SECS - 60, h: "1", l: "1", c: "1", v: "50" },
    ];
    const market: Market = {
      pools: [
        { address: addr(100), reserve: "100000", live: "1.00" },
        { address: addr(101), reserve: "100000", live: "1.00" },
      ],
      candles: { [addr(100)]: sparse, [addr(101)]: flatCandles("1.00", { count: 5 }) },
    };
    const { pool, report } = await live(market);
    expect(pool(100)).toMatchObject({ status: "ineligible", reason: "too_few_candles", candleCount: 4 });
    expect(pool(101)).toMatchObject({ status: "used", candleCount: 5 });
    expect(report.decision).toBe("accepted");
  });

  it("SIMULATED TEST DATA: a pool that holds neither side of the token is ignored", async () => {
    const market = simplePools([{ reserve: "100000", price: "1.00" }, { reserve: "100000", price: "1.00" }]);
    market.pools[0]!.side = "none";
    const { pool } = await live(market);
    expect(pool(100)).toMatchObject({ side: null, reason: "token_not_in_pool" });
  });

  it("SIMULATED TEST DATA: at most 5 pools are fetched, picked alternately by reserve and by 24-hour volume (M5)", async () => {
    // Reserves rise with the index; 24-hour volume falls with it.
    const market = simplePools(Array.from({ length: 7 }, (_, i) => ({ reserve: String(100_000 + i * 10_000), price: "1.00" })));
    market.pools.forEach((p, i) => (p.volume24h = String(1_000_000 - i * 100_000)));
    const { pool, fetch, report } = await live(market);
    expect(candleCalls(fetch)).toHaveLength(5);
    // Reserve picks 106, 105, 104; volume picks 100, 101. 102 and 103 lead neither ranking.
    expect(pool(102).reason).toBe("beyond_pool_cap");
    expect(pool(103).reason).toBe("beyond_pool_cap");
    expect([100, 101, 104, 105, 106].every((n) => pool(n).status === "used")).toBe(true);
    expect(report.poolCount).toBe(5);
    expect(report.pools.map((p) => p.address)).toEqual(market.pools.map((p) => p.address));
  });

  it("SIMULATED TEST DATA: inflated-reserve pools cannot push the real pool out of the candidates (M5)", async () => {
    // Five fake pools with large reported reserves and no real trading, quoting 2.00; one real pool at 1.00.
    const fakes = Array.from({ length: 5 }, (_, i) => ({ address: addr(110 + i), reserve: "5000000", live: "2.00", volume24h: "1000" }));
    const market: Market = {
      pools: [...fakes, { address: addr(100), reserve: "200000", live: "1.00", volume24h: "900000" }],
      candles: Object.fromEntries([...fakes.map((f) => [f.address, flatCandles("2.00")]), [addr(100), flatCandles("1.00")]]),
    };
    const { pool, report } = await live(market);
    expect(pool(100).status).toBe("used");
    // With the real pool in the set, guard 3 sees the disagreement and nothing is signed.
    expect(report.reason).toBe("guard3_spread");
  });

  it("SIMULATED TEST DATA: a pool whose candle response is malformed is excluded, not fatal (L7)", async () => {
    const market = simplePools([
      { reserve: "100000", price: "1.00" },
      { reserve: "60000", price: "1.00" },
    ]);
    const m = marketDeps(market);
    const candles = m.deps.coingecko.candles.bind(m.deps.coingecko);
    const deps = {
      ...m.deps,
      coingecko: {
        token: m.deps.coingecko.token.bind(m.deps.coingecko),
        candles: (pool: string, mint: string, before?: number) =>
          pool === addr(101) ? Promise.reject(new CoinGeckoResponseError("ohlcv", "row 0 is not [t,o,h,l,c,v]")) : candles(pool, mint, before),
      },
    };
    const { report } = await evaluateLive(deps, MINT, NOW);
    expect(report.pools[1]).toMatchObject({ status: "excluded", reason: "candles_unavailable" });
    expect(report.decision).toBe("accepted");
    expect(report.guards.guard2Deviation.detail).toContain("1 of 2 pools excluded, holding 37.5% of reserves");
    // A malformed pool holding most of the reserves counts against guard 2, like a spiking one.
    const big = simplePools([
      { reserve: "60000", price: "1.00" },
      { reserve: "100000", price: "1.00" },
    ]);
    const mb = marketDeps(big);
    const bad = {
      ...mb.deps,
      coingecko: {
        token: mb.deps.coingecko.token.bind(mb.deps.coingecko),
        candles: (pool: string, mint: string, before?: number) =>
          pool === addr(101) ? Promise.reject(new CoinGeckoResponseError("ohlcv", "bad")) : mb.deps.coingecko.candles(pool, mint, before),
      },
    };
    expect((await evaluateLive(bad, MINT, NOW)).report.reason).toBe("guard2_excluded_share");
    // Every candle response malformed: the evaluation fails as before.
    const none = { ...bad, coingecko: { ...bad.coingecko, candles: () => Promise.reject(new CoinGeckoResponseError("ohlcv", "bad")) } };
    await expect(evaluateLive(none, MINT, NOW)).rejects.toBeInstanceOf(CoinGeckoResponseError);
  });
});

describe("completed candles and bounded candle weight (S2, SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: the unfinished current minute never enters the window, whatever the time within it", async () => {
    // Thirty calm minutes at 1.00, then a pump in the minute still in progress at NOW + 30 s.
    const rows: CandleRow[] = [...flatCandles("1.00"), { t: NOW, h: "3.00", l: "3.00", c: "3.00", v: "1000000" }];
    const { estimate, candleCount } = estimatePool(parseCandles(ohlcvDoc(rows)), NOW + 30);
    expect(candleCount).toBe(30);
    expect(estimate).toEqual({ n: 1n, d: 1n });
    const m = marketDeps({ pools: [{ address: addr(100), reserve: "100000", live: "3.00" }], candles: { [addr(100)]: rows } });
    const { report } = await evaluateLive(m.deps, m.mint, NOW + 30);
    expect(report.windowEnd).toBe(NOW);
    expect(report.windowStart).toBe(NOW - WINDOW_SECS);
    expect(report.pools[0]).toMatchObject({ estimateUsd: "1", deviation: "2", status: "excluded" });
    expect(report.reason).toBe("guard2_excluded_share");
  });

  it("SIMULATED TEST DATA: one heavy minute carries at most 3 medians of weight", () => {
    // 29 minutes at 1.00 with volume 100, then one minute at 3.00 with volume 1,000,000.
    const rows: CandleRow[] = [...flatCandles("1.00", { count: 29, end: NOW - 60 }), { t: NOW - 60, h: "3.00", l: "3.00", c: "3.00", v: "1000000" }];
    const { estimate, candleCount, cappedCount } = estimatePool(parseCandles(ohlcvDoc(rows)), NOW);
    expect(candleCount).toBe(30);
    expect(cappedCount).toBe(1);
    // Median volume 100, cap 300: (29 x 100 x 1 + 300 x 3) / (2900 + 300) = 3800 / 3200.
    expect(estimate).toEqual({ n: 19n, d: 16n });
    expect(median([{ n: 1n, d: 1n }, { n: 4n, d: 1n }, { n: 2n, d: 1n }, { n: 10n, d: 1n }])).toEqual({ n: 3n, d: 1n });
  });

  it("SIMULATED TEST DATA: a pump trading inside the window cannot drag the estimate to its own price", async () => {
    const rows: CandleRow[] = [...flatCandles("1.00", { count: 29, end: NOW - 60 }), { t: NOW - 60, h: "3.00", l: "3.00", c: "3.00", v: "1000000" }];
    const { report, pool } = await live({ pools: [{ address: addr(100), reserve: "100000", live: "3.00" }], candles: { [addr(100)]: rows } });
    // Uncapped, R would be 2.9998 and the 3.00 live price would pass guard 2.
    expect(pool(100)).toMatchObject({ estimateUsd: "1.1875", status: "excluded", reason: "deviation" });
    expect(report.reason).toBe("guard2_excluded_share");
  });
});

describe("data freshness (L8, SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: refuses when no candidate's newest candle ended under 3 minutes before now (B13: measured from now, strict)", async () => {
    const stale = simplePools([{ reserve: "100000", price: "1.00" }]);
    stale.candles[addr(100)] = flatCandles("1.00", { count: 20, end: NOW - 180 });
    const a = await live(stale);
    expect(a.report).toMatchObject({ decision: "rejected", reason: "stale_data" });
    expect(a.report.guards.dataFreshness).toEqual({
      status: "fail",
      detail: "newest completed candle ended 180 s before the evaluation (limit: under 180 s)",
    });
    // 179 s before now passes: the newest candle ended at NOW - 120, evaluated at NOW + 59.
    const edge = simplePools([{ reserve: "100000", price: "1.00" }]);
    edge.candles[addr(100)] = flatCandles("1.00", { count: 20, end: NOW - 120 });
    const m = marketDeps(edge);
    const b = await evaluateLive(m.deps, m.mint, NOW + 59);
    expect(b.report.decision).toBe("accepted");
    expect(b.report.guards.dataFreshness).toEqual({
      status: "pass",
      detail: "newest completed candle ended 179 s before the evaluation (limit: under 180 s)",
    });
    // Engine 2 measured from the window end and allowed exactly 180 s: unchanged for recomputing old logs.
    const old = estimatePool(parseCandles(ohlcvDoc(flatCandles("1.00", { count: 20, end: NOW - 180 }))), NOW, 2);
    expect(old.lastCandleEnd).toBe(NOW - 180);
  });

  it("SIMULATED TEST DATA: refuses a live token snapshot 60 s old or more (B13: strictly under 60 s)", async () => {
    // marketDeps' upstream answers at FETCHED_AT = NOW + 5.
    const m = marketDeps(simplePools([{ reserve: "100000", price: "1.00" }]));
    const result = await evaluateLive(m.deps, m.mint, FETCHED_AT + 60);
    expect(result.report).toMatchObject({ decision: "rejected", reason: "stale_data" });
    expect(result.report.guards.dataFreshness?.detail).toBe("pool data fetched 60 s before the evaluation (limit: under 60 s)");
    expect((await evaluateLive(m.deps, m.mint, FETCHED_AT + 59)).report.decision).toBe("accepted");
  });

  it("SIMULATED TEST DATA: refuses a snapshot timestamped more than 5 s after the evaluation (B13)", async () => {
    const m = marketDeps(simplePools([{ reserve: "100000", price: "1.00" }]));
    // FETCHED_AT = NOW + 5: evaluating at NOW is exactly 5 s of skew and passes; NOW - 1 is 6 s and is refused.
    expect((await evaluateLive(m.deps, m.mint, NOW)).report.decision).toBe("accepted");
    const future = await evaluateLive(m.deps, m.mint, NOW - 1);
    expect(future.report).toMatchObject({ decision: "rejected", reason: "stale_data" });
    expect(future.report.guards.dataFreshness?.detail).toBe("pool data timestamped 6 s after the evaluation (limit 5 s)");
    // The audit's reproduction: a snapshot 60 s in the future used to pass.
    const token = parseTokenSnapshot(tokenDoc(MINT, [{ address: addr(100), reserve: "100000", live: "1" }]));
    const candles = new Map([[addr(100), parseCandles(ohlcvDoc(flatCandles("1")))]]);
    const r = runGuards({ mint: MINT, mode: "live", now: NOW, mintCheck: mintCheckFor("classic-revoked"), token, candles, snapshotFetchedAt: NOW + 60 });
    expect(r.report).toMatchObject({ decision: "rejected", reason: "stale_data" });
  });
});

describe("decimals cross-check (L6, SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: refuses when CoinGecko's decimals differ from the mint's, or when CoinGecko gives none (B13)", async () => {
    const market = simplePools([{ reserve: "100000", price: "1.00" }]);
    const bad = await live({ ...market, decimals: 9 });
    expect(bad.report).toMatchObject({ decision: "rejected", reason: "decimals_mismatch" });
    expect(bad.report.guards.guard4TokenRules.status).toBe("fail");
    const none = await live({ ...market, decimals: null });
    expect(none.report).toMatchObject({ decision: "rejected", reason: "decimals_mismatch" });
    expect(none.report.guards.guard4TokenRules).toEqual({ status: "fail", detail: "CoinGecko reports no decimals; the mint account has 6" });
    // Engine 2 passed it: unchanged for recomputing old logs.
    const token = parseTokenSnapshot(tokenDoc(MINT, market.pools, NOW, null));
    const candles = new Map(Object.entries(market.candles).map(([k, v]) => [k, parseCandles(ohlcvDoc(v))]));
    const old = runGuards({ mint: MINT, mode: "live", now: NOW, mintCheck: mintCheckFor("classic-revoked"), token, candles, engine: 2 });
    expect(old.report.decision).toBe("accepted");
  });
});

describe("estimate formula (SIMULATED TEST DATA)", () => {
  it("SIMULATED TEST DATA: R = sum(typical x volume) / sum(volume), exactly", () => {
    const rows: CandleRow[] = [
      { t: NOW - 60, h: "1.2", l: "0.9", c: "1.0", v: "10" },
      { t: NOW - 120, h: "1.1", l: "1.0", c: "1.05", v: "30" },
      ...[3, 4, 5].map((k) => ({ t: NOW - 60 * k, h: "1.0", l: "1.0", c: "1.0", v: "60" })),
    ];
    const { estimate, candleCount } = estimatePool(parseCandles(ohlcvDoc(rows)), NOW);
    // (31/3 + 63/2 + 180) / 220 = 1331/1320 = 121/120
    expect(candleCount).toBe(5);
    expect(estimate).toEqual({ n: 121n, d: 120n });
  });

  it("SIMULATED TEST DATA: P is the reserve-weighted mean of pool estimates, floored to 18 decimals", async () => {
    const { report, result } = await live(simplePools([{ reserve: "100000", price: "1.00" }, { reserve: "50000", price: "1.06" }]));
    expect(report.priceUsd).toBe("1.02");
    expect(result.args?.priceUsdE18).toBe(1_020_000_000_000_000_000n);
    const thirds = await live(simplePools([{ reserve: "60000", price: "0.000000001" }, { reserve: "30000", price: "0.000000001" }]));
    expect(thirds.result.args?.priceUsdE18).toBe(1_000_000_000n);
  });

  it("SIMULATED TEST DATA: a price above the program's limit is rejected", async () => {
    const { report } = await live(simplePools([{ reserve: "100000", price: "2000000000000" }]));
    expect(report.reason).toBe("price_out_of_range");
  });

  it("SIMULATED TEST DATA: pools_hash binds the used pools with their cents and estimates", async () => {
    const { report, result } = await live(simplePools([{ reserve: "100000.129", price: "1.00" }, { reserve: "60000", price: "1.01" }]));
    expect(result.poolEntries).toEqual([
      { address: addr(100), reserveUsdCents: 10_000_012n, estimateUsdE18: 1_000_000_000_000_000_000n },
      { address: addr(101), reserveUsdCents: 6_000_000n, estimateUsdE18: 1_010_000_000_000_000_000n },
    ]);
    expect(report.poolListHashHex).toBe(toHex(poolsHash(result.poolEntries)));
    // The signed value is the method-2 hash over that list and the evidence (pools.ts poolsHashV2).
    expect(toHex(result.args!.poolsHash)).toBe(report.poolsHashHex);
    expect(report.poolsHashHex).not.toBe(report.poolListHashHex);
    expect(result.args!.method).toBe(2);
    // The report is plain JSON: no bigint, no class instances.
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });
});

describe("single pool and signing (SIMULATED TEST DATA)", () => {
  it("S10 SIMULATED TEST DATA: one qualifying pool is signed with flags bit 0", async () => {
    const { result, report } = await live(simplePools([{ reserve: "80000", price: "0.0042" }]));
    expect(report.decision).toBe("accepted");
    expect(report.flags).toBe(FLAG_SINGLE_POOL);
    expect(report.notes).toEqual([SINGLE_POOL_NOTE]);
    expect(report.guards.guard3Agreement.status).toBe("skipped");

    const signer = keypairSigner(SECRET);
    const signed = await signAttestation(result, context(), signer, NOW + 5);
    const decoded = decodeMessage(signed.message);
    expect(decoded.flags & FLAG_SINGLE_POOL).toBe(FLAG_SINGLE_POOL);
    // The signer signs method 2 only: pools_hash is bound to the evidence (S3).
    expect(decoded.method).toBe(2);
    expect(toHex(decoded.poolsHash)).toBe(report.poolsHashHex);
    expect(decoded.poolCount).toBe(1);
    expect(decoded.priceUsdE18).toBe(4_200_000_000_000_000n);
    expect(decoded.liquidityUsdCents).toBe(8_000_000n);
    expect(decoded.windowSecs).toBe(WINDOW_SECS);
    expect(decoded.issuedAt).toBe(BigInt(NOW + 5));
    expect(decoded.expiresAt - decoded.issuedAt).toBe(BigInt(MAX_ATTESTATION_TTL_SECS));
    expect(decoded.tokenMint).toBe(MINT);
    expect(ed25519.verify(signed.signature, signed.message, base58Decode(signed.attesterPubkey))).toBe(true);
    expect(signed.digest).toEqual(messageDigest(signed.message));
  });

  it("SIMULATED TEST DATA: refuses to sign a rejected evaluation or a different mint", async () => {
    const signer = keypairSigner(SECRET);
    const rejected = await live(simplePools([{ reserve: "20000", price: "1" }]));
    await expect(signAttestation(rejected.result, context(), signer, NOW)).rejects.toThrow(SignerError);
    const accepted = await live(simplePools([{ reserve: "80000", price: "1" }]));
    await expect(signAttestation(accepted.result, context(addr(8)), signer, NOW)).rejects.toThrow(/differs/);
  });

  it("refuses a signer whose signatures do not verify, and a keypair whose halves do not match", async () => {
    const accepted = await live(simplePools([{ reserve: "80000", price: "1" }]));
    const liar: AttestationSigner = { publicKey: keypairSigner(SECRET).publicKey, sign: async () => new Uint8Array(64) };
    await expect(signAttestation(accepted.result, context(), liar, NOW)).rejects.toThrow(/does not verify/);
    const bad = SECRET.slice();
    bad[40]! ^= 1;
    expect(() => keypairSigner(bad)).toThrow(/halves do not match/);
    expect(() => keypairSigner(SEED)).toThrow(/64 bytes/);
  });
});

describe("replay (SIMULATED TEST DATA)", () => {
  const asOf = NOW - 600;
  /** Candles at 1.00 up to and including asOf's minute, then a pump to 2.00; the snapshot's live price is the pumped 2.00. */
  const pumped = (): Market => ({
    pools: [{ address: addr(100), reserve: "100000", live: "2.00" }],
    candles: {
      [addr(100)]: flatCandles("1.00", { count: 45 }).map((r) => (r.t > asOf ? { ...r, h: "2.00", l: "2.00", c: "2.00" } : r)),
    },
  });

  it("S13 SIMULATED TEST DATA: the replay path cannot reach the signer", () => {
    // Structural guarantee: nothing the evaluator or the guards import, directly or transitively, by a
    // static import, a side-effect import, an export-from, a dynamic import() or a require(), is signing code.
    const specifiers = (source: string): string[] =>
      [
        ...source.matchAll(/\bfrom\s*["']([^"']+)["']/g),
        ...source.matchAll(/\bimport\s*["']([^"']+)["']/g),
        ...source.matchAll(/\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g),
        ...source.matchAll(/\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g),
      ].map((m) => m[1]!);
    // A dynamic import or require of a computed name could not be followed: refuse it outright.
    const computed = /\bimport\s*\(\s*[^"'`\s)]|\brequire\s*\(\s*[^"'`\s)]/;
    const seen = new Set<string>();
    const external = new Set<string>();
    const queue = ["evaluate.ts", "guards.ts", "replay.ts"];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
      expect(computed.test(source), `${file} imports a computed module name`).toBe(false);
      for (const spec of specifiers(source)) {
        if (spec.startsWith("./")) queue.push(`${spec.slice(2).replace(/\.js$/, "")}.ts`);
        else external.add(spec);
      }
    }
    expect(seen.has("guards.ts") && seen.has("coingecko.ts")).toBe(true);
    expect([...seen].filter((f) => f === "attest.ts")).toEqual([]);
    expect([...external].filter((s) => s.includes("@noble/curves") || s.includes("ed25519"))).toEqual([]);
  });

  it("S13 SIMULATED TEST DATA: replay evaluates asOf's minute at its close, from data completed by then, and is never signed", async () => {
    const m = marketDeps(pumped());
    const replay = await evaluateReplay(m.deps, m.mint, asOf + 25);
    expect(replayMoment(asOf + 25)).toBe(asOf + 60);
    expect(replay.report.mode).toBe("replay");
    expect(replay.report.evaluatedAt).toBe(asOf + 60);
    expect(replay.report.windowEnd).toBe(asOf + 60);
    // Only candles that had closed by asOf + 60 are requested; the pump after it is never seen.
    expect(candleCalls(m.fetch)[0]).toContain(`before_timestamp=${asOf + 60}`);
    expect(replay.report.pools[0]).toMatchObject({ liveUsd: "1", estimateUsd: "1", status: "used" });
    expect(replay.report.decision).toBe("accepted");
    expect(replay).not.toHaveProperty("signature");
    await expect(signAttestation(replay, context(), keypairSigner(SECRET), NOW)).rejects.toThrow(/replay/);

    // The same market evaluated live sees the pump against the old candles.
    const now = await live(pumped());
    expect(now.report.pools[0]).toMatchObject({ status: "excluded", reason: "deviation" });
    expect(now.report.reason).toBe("guard2_excluded_share");
  });

  it("SIMULATED TEST DATA: replay live price is the close of the newest candle completed by then (M1: no look-ahead)", () => {
    const rows = parseCandles(
      ohlcvDoc([
        { t: asOf - 180, h: "1", l: "1", c: "1.5", v: "1" },
        // The minute in progress at asOf: its close lies in the future of asOf.
        { t: asOf, h: "9", l: "9", c: "9", v: "1" },
      ]),
    );
    expect(replayLivePrice(rows, asOf + 30)).toEqual({ n: 3n, d: 2n });
    expect(replayLivePrice(rows, asOf + 60)).toEqual({ n: 9n, d: 1n });
    expect(replayLivePrice(rows, asOf - WINDOW_SECS - 600)).toBeNull();
  });
});

describe("token side (SIMULATED TEST DATA)", () => {
  it("S14 SIMULATED TEST DATA: when the mint is the quote token, quote_token_price_usd is the live price", async () => {
    const market = simplePools([{ reserve: "100000", price: "0.002", side: "quote" }]);
    const { report, pool, fetch } = await live(market);
    expect(pool(100)).toMatchObject({ side: "quote", liveUsd: "0.002", status: "used" });
    expect(report.decision).toBe("accepted");
    expect(report.priceUsd).toBe("0.002");
    expect(candleCalls(fetch)[0]).toContain(`token=${MINT}`);
    expect(candleCalls(fetch)[0]).toContain("currency=usd");
  });

  it("S14 SIMULATED TEST DATA: base and quote pools combine on the token's side in each", async () => {
    const { report } = await live(
      simplePools([
        { reserve: "100000", price: "0.002", side: "quote" },
        { reserve: "100000", price: "0.0021", side: "base" },
      ]),
    );
    expect(report.decision).toBe("accepted");
    expect(report.priceUsd).toBe("0.00205");
  });
});

describe("inputs", () => {
  it("rejects a non-positive or fractional time", async () => {
    const { deps } = marketDeps(simplePools([{ reserve: "100000", price: "1" }]));
    await expect(evaluateLive(deps, MINT, 0)).rejects.toThrow(RangeError);
    await expect(evaluateReplay(deps, MINT, 1.5)).rejects.toThrow(RangeError);
  });

  it("SIMULATED TEST DATA: refuses a token snapshot for a different mint", async () => {
    const m = marketDeps({ ...simplePools([{ reserve: "100000", price: "1" }]), mint: addr(8) });
    await expect(evaluateLive(m.deps, addr(8), NOW)).resolves.toBeDefined();
    const wrong = { ...m.deps, coingecko: { ...m.deps.coingecko, token: (_: string) => m.deps.coingecko.token(addr(8)), candles: m.deps.coingecko.candles.bind(m.deps.coingecko) } };
    // B11: malformed upstream data is an upstream failure (CoinGeckoResponseError), not a RangeError.
    await expect(evaluateLive(wrong, MINT, NOW)).rejects.toBeInstanceOf(CoinGeckoResponseError);
    await expect(evaluateLive(wrong, MINT, NOW)).rejects.toThrow(/is for .*, not /);
  });
});
