import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";

import { base58Decode } from "../src/base58";
import { type AttestationSigner, keypairSigner, signAttestation, SignerError } from "../src/attest";
import { evaluateLive, evaluateReplay } from "../src/evaluate";
import { estimatePool, replayLivePrice, SINGLE_POOL_NOTE, toHex } from "../src/guards";
import { decodeMessage, FLAG_SINGLE_POOL, type MessageContext, messageDigest } from "../src/message";
import { MAX_ATTESTATION_TTL_SECS, WINDOW_SECS } from "../src/onchain";
import { poolsHash } from "../src/pools";
import { parseCandles } from "../src/coingecko";
import { addr, type CandleRow, flatCandles, marketDeps, MINT, NOW, ohlcvDoc, simplePools, type Market } from "./builders";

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
    expect(report.guards.guard1Liquidity.detail).toContain("$49999.99");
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
    const { report } = await live({ ...market, pools: market.pools.map((p) => ({ ...p, reserve: "60000" })), mintFixture: "token2022-metadata" });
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

  it("SIMULATED TEST DATA: at most the 5 largest pools by reserve are fetched", async () => {
    const specs = Array.from({ length: 7 }, (_, i) => ({ reserve: String(100_000 + i * 10_000), price: "1.00" }));
    const { pool, fetch, report } = await live(simplePools(specs));
    expect(candleCalls(fetch)).toHaveLength(5);
    expect(pool(100).reason).toBe("beyond_pool_cap");
    expect(pool(101).reason).toBe("beyond_pool_cap");
    expect(report.poolCount).toBe(5);
    expect(report.pools.map((p) => p.address)).toEqual(specs.map((_, i) => addr(100 + i)));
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
    expect(report.poolsHashHex).toBe(toHex(poolsHash(result.poolEntries)));
    expect(toHex(result.args!.poolsHash)).toBe(report.poolsHashHex);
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
  /** Candles at 1.00 up to asOf, then a pump to 2.00; the snapshot's live price is the pumped 2.00. */
  const pumped = (): Market => ({
    pools: [{ address: addr(100), reserve: "100000", live: "2.00" }],
    candles: {
      [addr(100)]: flatCandles("1.00", { count: 45 }).map((r) => (r.t > asOf ? { ...r, h: "2.00", l: "2.00", c: "2.00" } : r)),
    },
  });

  it("S13 SIMULATED TEST DATA: the replay path cannot reach the signer", () => {
    // Structural guarantee: the evaluator and guard modules import no signing code.
    for (const file of ["../src/evaluate.ts", "../src/guards.ts"]) {
      const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
      const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      expect(imports).not.toContain("./attest");
      expect(imports.some((i) => i!.includes("@noble/curves"))).toBe(false);
    }
  });

  it("S13 SIMULATED TEST DATA: replay evaluates at asOf from before_timestamp candles and is never signed", async () => {
    const m = marketDeps(pumped());
    const replay = await evaluateReplay(m.deps, m.mint, asOf);
    expect(replay.report.mode).toBe("replay");
    expect(replay.report.evaluatedAt).toBe(asOf);
    expect(replay.report.windowEnd).toBe(asOf);
    // Candles after asOf (the pump) are outside the window; C is the close of asOf's own candle.
    expect(replay.report.pools[0]).toMatchObject({ liveUsd: "1", estimateUsd: "1", status: "used" });
    expect(replay.report.decision).toBe("accepted");
    expect(candleCalls(m.fetch)[0]).toContain(`before_timestamp=${asOf + 60}`);
    expect(replay).not.toHaveProperty("signature");
    await expect(signAttestation(replay, context(), keypairSigner(SECRET), NOW)).rejects.toThrow(/replay/);

    // The same market evaluated live sees the pump against the old candles.
    const now = await live(pumped());
    expect(now.report.pools[0]).toMatchObject({ status: "excluded", reason: "deviation" });
    expect(now.report.reason).toBe("guard2_excluded_share");
  });

  it("SIMULATED TEST DATA: replay live price falls back to the latest earlier traded candle", () => {
    const rows = parseCandles(ohlcvDoc([{ t: asOf - 180, h: "1", l: "1", c: "1.5", v: "1" }, { t: asOf + 60, h: "9", l: "9", c: "9", v: "1" }]));
    expect(replayLivePrice(rows, asOf)).toEqual({ n: 3n, d: 2n });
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
    await expect(evaluateLive(wrong, MINT, NOW)).rejects.toThrow(/not/);
  });
});
