import { describe, expect, it } from "vitest";

import { fromInt } from "@midpoint/core/decimal";
import { FIXTURE_RECORDING, fixtureNotice } from "@midpoint/core/fixture-market";
import type { JupiterClient } from "@midpoint/core/jupiter";

import { memoryRateLimiter } from "@/server/limits";
import type { AttestationLog, LoggedAttestation } from "@/server/log";
import { attestationRecord, attestationSources, secondSourcePrice } from "@/server/services/attestation";

const DIGEST = "ab".repeat(32);
const MINT_X = "F8G1FDm158ebgi8q1L7j7SYfajmuYk39ZE42Z47qRjuL";
const RECORD = { digestHex: DIGEST, deal: "d", mint: MINT_X, mode: "fixture" } as LoggedAttestation;

function log(): Pick<AttestationLog, "findByDigest" | "sources"> {
  return {
    findByDigest: async (d) => (d === DIGEST ? RECORD : null),
    sources: async (d) =>
      d === DIGEST ? [{ kind: "token", pool: null, url: "https://x", sha256: "cc".repeat(32), fetchedAtMs: 1, text: '{"a":1}' }] : null,
  };
}
const deps = (limit = 100) => ({ log: log(), limiter: memoryRateLimiter(limit, 60_000), logError: () => {} });
const body = (r: { body: unknown }) => r.body as Record<string, unknown> & { error?: { code: string } };

describe("GET /api/attestations/{digest}", () => {
  it("serves the record, cacheable, and accepts upper-case hex", async () => {
    const r = await attestationRecord(deps(), { digest: DIGEST.toUpperCase(), ip: "1" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ...RECORD, simulated: true });
    expect((r.body as { notice: string }).notice).toMatch(/SIMULATED/);
    expect(r.headers?.["cache-control"]).toMatch(/immutable/);
  });

  it("404s an unknown digest and 400s a malformed one", async () => {
    expect((await attestationRecord(deps(), { digest: "cd".repeat(32), ip: "1" })).status).toBe(404);
    const bad = await attestationRecord(deps(), { digest: "zz", ip: "1" });
    expect(bad.status).toBe(400);
    expect(body(bad).error?.code).toBe("InvalidRequest");
  });

  it("rate limits per IP", async () => {
    const d = deps(1);
    expect((await attestationRecord(d, { digest: DIGEST, ip: "1" })).status).toBe(200);
    const limited = await attestationRecord(d, { digest: DIGEST, ip: "1" });
    expect(limited.status).toBe(429);
    expect(limited.headers?.["retry-after"]).toBeDefined();
    expect((await attestationRecord(d, { digest: DIGEST, ip: "2" })).status).toBe(200);
  });
});

describe("GET /api/attestations/{digest}/sources", () => {
  it("serves the raw bodies as a download", async () => {
    const r = await attestationSources(deps(), { digest: DIGEST, ip: "1" });
    expect(r.status).toBe(200);
    expect(r.headers?.["content-disposition"]).toBe(`attachment; filename="midpoint-sources-${DIGEST.slice(0, 16)}.json"`);
    expect(body(r).sources).toEqual([
      { kind: "token", pool: null, url: "https://x", sha256: "cc".repeat(32), fetchedAtMs: 1, body: '{"a":1}' },
    ]);
  });

  it("404s an unknown digest", async () => {
    expect((await attestationSources(deps(), { digest: "cd".repeat(32), ip: "1" })).status).toBe(404);
  });
});

describe("E: records and source downloads say whether they are simulated, and where fixture bodies come from", () => {
  it("labels a fixture-mode attestation's record and sources with the provenance notice", async () => {
    for (const r of [await attestationRecord(deps(), { digest: DIGEST, ip: "1" }), await attestationSources(deps(), { digest: DIGEST, ip: "1" })]) {
      expect(body(r).simulated).toBe(true);
      expect(body(r).notice).toBe(fixtureNotice(MINT_X));
      expect(String(body(r).notice)).toMatch(/recorded mainnet BONK .*token address rewritten .*replaced by F8G1FDm/);
      expect(body(r).recordingSha256).toBe(FIXTURE_RECORDING.sha256);
    }
  });

  it("says simulated: false, without a notice, for a live attestation", async () => {
    const live = { ...RECORD, mode: "live" } as LoggedAttestation;
    const d = { ...deps(), log: { ...log(), findByDigest: async (x: string) => (x === DIGEST ? live : null) } };
    for (const r of [await attestationRecord(d, { digest: DIGEST, ip: "1" }), await attestationSources(d, { digest: DIGEST, ip: "1" })]) {
      expect(body(r).simulated).toBe(false);
      expect(body(r).notice).toBeUndefined();
      expect(body(r).recordingSha256).toBeUndefined();
    }
  });
});

describe("GET /api/price", () => {
  const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const jupiter = (known: boolean): Pick<JupiterClient, "prices"> => ({
    prices: async () => ({
      data: new Map(known ? [[MINT, { mint: MINT, usdPrice: fromInt(2), decimals: 5 }]] : []),
      source: {} as never,
    }),
  });
  const priceDeps = (cluster: "mainnet-beta" | "devnet", known = true) => ({
    cluster,
    jupiter: jupiter(known),
    limiter: memoryRateLimiter(100, 60_000),
    nowMs: () => 1_797_090_960_000,
    logError: () => {},
  });

  it("labels the price as a second source", async () => {
    const r = await secondSourcePrice(priceDeps("mainnet-beta"), { mint: MINT, ip: "1" });
    expect(r.status).toBe(200);
    expect(body(r)).toMatchObject({ mint: MINT, usdPrice: "2" });
    expect(String(body(r).label)).toMatch(/Second source/);
  });

  it("C: network=mainnet prices a mainnet token on a devnet deployment; other networks are refused", async () => {
    const r = await secondSourcePrice(priceDeps("devnet"), { mint: MINT, ip: "1", network: "mainnet" });
    expect(r.status).toBe(200);
    expect(body(r)).toMatchObject({ mint: MINT, usdPrice: "2" });
    expect((await secondSourcePrice(priceDeps("devnet"), { mint: MINT, ip: "1", network: "devnet" })).status).toBe(400);
    // Rate limited like every other price request.
    const limited = { ...priceDeps("devnet"), limiter: memoryRateLimiter(1, 60_000) };
    expect((await secondSourcePrice(limited, { mint: MINT, ip: "1", network: "mainnet" })).status).toBe(200);
    expect((await secondSourcePrice(limited, { mint: MINT, ip: "1", network: "mainnet" })).status).toBe(429);
  });

  it("refuses off mainnet, and 404s a token Jupiter does not price", async () => {
    expect((await secondSourcePrice(priceDeps("devnet"), { mint: MINT, ip: "1" })).status).toBe(409);
    expect((await secondSourcePrice(priceDeps("mainnet-beta", false), { mint: MINT, ip: "1" })).status).toBe(404);
    expect((await secondSourcePrice(priceDeps("mainnet-beta"), { mint: "nope", ip: "1" })).status).toBe(400);
  });
});

describe("B4: store failures on the read routes", () => {
  it("answers 503 with Retry-After when the log or the limiter is down", async () => {
    const { LogError } = await import("@/server/log");
    const { guardLimiter } = await import("@/server/limits");
    const D = "ab".repeat(32);
    const logDown = {
      log: { findByDigest: async () => { throw new LogError("could not read the attestation log"); }, sources: async () => null },
      limiter: memoryRateLimiter(100, 60_000),
      logError: () => {},
    };
    const res = await attestationRecord(logDown, { digest: D, ip: "1" });
    expect(res.status).toBe(503);
    expect(res.headers?.["retry-after"]).toBeDefined();

    const limiterDown = {
      ...deps(),
      limiter: guardLimiter({ limit: async () => { throw new Error("connection terminated"); } }),
    };
    const limited = await attestationRecord(limiterDown, { digest: D, ip: "1" });
    expect(limited.status).toBe(503);
    expect((limited.body as { error: { code: string } }).error.code).toBe("StoreUnavailable");
  });
});
