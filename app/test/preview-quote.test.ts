import { describe, expect, it } from "vitest";

import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { mintChecker } from "@midpoint/core/evaluate";
import { FIXTURE_MARKET, FIXTURE_RECORDING, fixtureCoinGecko, fixtureNotice } from "@midpoint/core/fixture-market";
import type { JupiterClient } from "@midpoint/core/jupiter";

import { memoryRateLimiter } from "@/server/limits";
import { type LivePreviewDeps, preview, PreviewCache, type PreviewDeps } from "@/server/services/preview";
import { quote, type QuoteDeps } from "@/server/services/quote";

import { bodyOf } from "./support/json";
import { FakeChain, fixtureMint } from "./support/chain";

const IP = "203.0.113.9";

function previewHarness(over: Partial<PreviewDeps> = {}) {
  const chain = new FakeChain();
  for (const name of ["classic-revoked", "classic-freeze-authority"]) {
    const m = fixtureMint(name);
    chain.accounts.set(m.address, m.account);
  }
  const deps: PreviewDeps = {
    mode: "fixture",
    evaluator: {
      coingecko: fixtureCoinGecko(),
      checkMint: mintChecker(chain, { usdcMint: CLUSTER_INFO.devnet.usdcMint, token2022Enabled: false }),
    },
    limiter: memoryRateLimiter(30, 60_000),
    nowSecs: () => 1_797_000_000,
    logError: () => {},
    cache: new PreviewCache(),
    ...over,
  };
  return deps;
}

describe("GET /api/preview", () => {
  it("runs the guards and describes the token, labelled as simulated in fixture mode", async () => {
    const mint = fixtureMint("classic-revoked").address;
    const res = await preview(previewHarness(), { mint, ip: IP });
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.guardReport.decision).toBe("accepted");
    expect(body.guardReport.mint).toBe(mint);
    expect(body.token).toMatchObject({ mint, program: "spl-token", mintAuthority: null, freezeAuthority: null, rulesOk: true });
    expect(body.simulated).toBe(true);
    expect(body.notice).toBe(fixtureNotice(mint));
    expect(body.recordingSha256).toBe(FIXTURE_RECORDING.sha256);
    // The recorded market's name must not be presented as this token's.
    expect(body.token.name).toBeNull();
    expect(body.token.symbol).toBeNull();
  });

  it("returns a failed token check as a 200 with the reason", async () => {
    const mint = fixtureMint("classic-freeze-authority").address;
    const body = bodyOf(await preview(previewHarness(), { mint, ip: IP }));
    expect(body.guardReport.decision).toBe("rejected");
    expect(body.token).toMatchObject({ rulesOk: false, rulesCode: "FreezeAuthorityActive" });
    expect(body.token.freezeAuthority).not.toBeNull();
  });

  it("validates the mint and rate-limits by IP", async () => {
    const deps = previewHarness({ limiter: memoryRateLimiter(1, 60_000) });
    expect((await preview(deps, { mint: null, ip: IP })).status).toBe(400);
    expect((await preview(deps, { mint: "abc", ip: IP })).status).toBe(400);
    const mint = fixtureMint("classic-revoked").address;
    expect((await preview(deps, { mint, ip: IP })).status).toBe(200);
    expect((await preview(deps, { mint, ip: IP })).status).toBe(429);
  });
});

describe("B: GET /api/preview?network=mainnet is a live mainnet evaluation", () => {
  function live(over: Partial<LivePreviewDeps> = {}) {
    const mainnet = new FakeChain();
    const m = fixtureMint("classic-revoked");
    mainnet.accounts.set(m.address, m.account);
    const reads: string[] = [];
    const evaluator = {
      // Stands in for the real CoinGecko client: the recorded market, served at its recorded time.
      coingecko: fixtureCoinGecko(),
      checkMint: async (mint: string) => {
        reads.push(mint);
        return mintChecker(mainnet, { usdcMint: CLUSTER_INFO["mainnet-beta"].usdcMint, token2022Enabled: false })(mint);
      },
    };
    return { reads, deps: { evaluator, limiter: memoryRateLimiter(10, 60_000), cache: new PreviewCache(), ...over } };
  }

  it("evaluates with the live deps (mainnet RPC), says mode live, and is never simulated", async () => {
    const { deps: liveDeps, reads } = live();
    const deps = previewHarness({ live: liveDeps, nowSecs: () => FIXTURE_MARKET.now });
    const mint = fixtureMint("classic-revoked").address;
    const res = await preview(deps, { mint, ip: IP, network: "mainnet" });
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.mode).toBe("live");
    expect(body.network).toBe("mainnet");
    expect(body.simulated).toBe(false);
    expect(body.notice).toBeUndefined();
    expect(body.messageB64).toBeUndefined();
    expect(reads).toEqual([mint]);
    // Without network=mainnet the deployment's own (fixture) path answers, unchanged.
    const plain = bodyOf(await preview(deps, { mint, ip: IP }));
    expect(plain.simulated).toBe(true);
    expect(plain.mode).toBe("fixture");
    expect(plain.network).toBeUndefined();
    expect(reads).toEqual([mint]);
  });

  it("is a 503 LiveUnavailable when the live path is not configured", async () => {
    const res = await preview(previewHarness({ live: null }), { mint: fixtureMint("classic-revoked").address, ip: IP, network: "mainnet" });
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("LiveUnavailable");
  });

  it("has its own per-IP limit, and refuses other networks", async () => {
    const { deps: liveDeps } = live({ limiter: memoryRateLimiter(1, 60_000) });
    const deps = previewHarness({ live: liveDeps });
    const mint = fixtureMint("classic-revoked").address;
    expect((await preview(deps, { mint, ip: IP, network: "mainnet" })).status).toBe(200);
    const limited = await preview(deps, { mint, ip: IP, network: "mainnet" });
    expect(limited.status).toBe(429);
    expect(limited.headers?.["retry-after"]).toBeDefined();
    // The ordinary preview has its own budget.
    expect((await preview(deps, { mint, ip: IP })).status).toBe(200);
    expect((await preview(deps, { mint, ip: IP, network: "testnet" })).status).toBe(400);
  });

  it("the live client draws on the preview share of the CoinGecko budget", async () => {
    const { coingeckoBudget } = await import("@/server/coingecko-budget");
    const { CoinGeckoClient } = await import("@midpoint/core/coingecko");
    let previewCalls = 0;
    const budget = coingeckoBudget({
      all: memoryRateLimiter(100, 60_000),
      preview: { limit: async () => (previewCalls++, { ok: false, retryAfterSecs: 7 }) },
    });
    const client = new CoinGeckoClient({ apiKey: "k", beforeFetch: budget.preview, fetch: async () => ({ status: 200, text: async () => "{}" }) as never });
    const { deps: liveDeps } = live();
    const deps = previewHarness({ live: { ...liveDeps, evaluator: { ...liveDeps.evaluator, coingecko: client } } });
    const res = await preview(deps, { mint: fixtureMint("classic-revoked").address, ip: IP, network: "mainnet" });
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("UpstreamBudget");
    expect(previewCalls).toBe(1);
  });
});

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDC = CLUSTER_INFO["mainnet-beta"].usdcMint;

function quoteHarness(over: Partial<QuoteDeps> = {}, failBuy = false) {
  const calls: string[] = [];
  const jupiter: Pick<JupiterClient, "quote"> = {
    async quote(input, output, amount) {
      calls.push(`${input}->${output}:${amount}`);
      if (failBuy && input === USDC) throw new Error("no route");
      const out = input === USDC ? amount * 500_000n : amount / 600_000n;
      return {
        data: { inputMint: input, outputMint: output, inAmount: amount, outAmount: out, priceImpact: { n: 16n, d: 10_000n }, venues: ["Orca"] },
        source: { url: "x", text: "", sha256: "", fetchedAtMs: 0 },
      };
    },
  };
  const deps: QuoteDeps = {
    cluster: "mainnet-beta",
    jupiter,
    limiter: memoryRateLimiter(30, 60_000),
    nowMs: () => Date.UTC(2026, 11, 12, 10, 30, 0),
    logError: () => {},
    ...over,
  };
  return { deps, calls };
}

describe("GET /api/quote", () => {
  it("quotes the sell and buy sides", async () => {
    const { deps, calls } = quoteHarness();
    const res = await quote(deps, { mint: MINT, amount: "6000000000000", payment: "10000000", ip: IP });
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(calls).toEqual([`${MINT}->${USDC}:6000000000000`, `${USDC}->${MINT}:10000000`]);
    expect(body.sell).toEqual({ ok: true, inAmount: "6000000000000", outAmount: "10000000", priceImpact: "0.0016", venues: ["Orca"] });
    expect(body.buy.outAmount).toBe("5000000000000");
    expect(body.asOf).toBe("2026-12-12T10:30:00.000Z");
    expect(body.label).toMatch(/does not use Jupiter/);
  });

  it("reports a failed side in place and skips the buy side without a payment", async () => {
    const { deps } = quoteHarness({}, true);
    const body = bodyOf(await quote(deps, { mint: MINT, amount: "1000", payment: "5", ip: IP }));
    expect(body.sell.ok).toBe(true);
    expect(body.buy).toEqual({ ok: false, error: "no Jupiter route or quote unavailable" });
    const noPayment = bodyOf(await quote(quoteHarness().deps, { mint: MINT, amount: "1000", payment: null, ip: IP }));
    expect(noPayment.buy).toBeNull();
  });

  it("validates input and answers 409 off mainnet", async () => {
    const { deps } = quoteHarness();
    for (const amount of [null, "", "0", "-1", "1.5", "01", "1e9", "18446744073709551616"]) {
      expect((await quote(deps, { mint: MINT, amount, payment: null, ip: IP })).status).toBe(400);
    }
    expect((await quote(deps, { mint: MINT, amount: "18446744073709551615", payment: null, ip: IP })).status).toBe(200);
    const devnet = await quote(quoteHarness({ cluster: "devnet" }).deps, { mint: MINT, amount: "1", payment: null, ip: IP });
    expect(devnet.status).toBe(409);
  });

  it("C: network=mainnet quotes a mainnet mint against mainnet USDC on a devnet deployment, rate limited", async () => {
    const { deps, calls } = quoteHarness({ cluster: "devnet", limiter: memoryRateLimiter(1, 60_000) });
    const res = await quote(deps, { mint: MINT, amount: "1000", payment: null, ip: IP, network: "mainnet" });
    expect(res.status).toBe(200);
    expect(calls).toEqual([`${MINT}->${USDC}:1000`]);
    expect((await quote(deps, { mint: MINT, amount: "1000", payment: null, ip: IP, network: "mainnet" })).status).toBe(429);
    expect((await quote(deps, { mint: MINT, amount: "1000", payment: null, ip: IP, network: "devnet" })).status).toBe(400);
  });
});
