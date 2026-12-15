import { afterEach, describe, expect, it, vi } from "vitest";

import { claimFaucet, type FaucetInfo, faucetOffered } from "@/lib/api";

const info: FaucetInfo = { enabled: true, mint: "Mint1111111111111111111111111111111111111111", tokenAmount: "1000000", sol: "0.05", cooldownHours: 24 };

describe("faucet", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is offered only on devnet, when the server has it on", () => {
    expect(faucetOffered("devnet", { ok: true, status: 200, body: info })).toBe(true);
    expect(faucetOffered("mainnet-beta", { ok: true, status: 200, body: info })).toBe(false);
    expect(faucetOffered("devnet", { ok: true, status: 200, body: { ...info, enabled: false } })).toBe(false);
    expect(faucetOffered("devnet", { ok: false, status: 404, error: { code: "InvalidResponse", message: "" } })).toBe(false);
    expect(faucetOffered("devnet", null)).toBe(false);
  });

  it("claims for the wallet and passes on a refusal", async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ wallet: "W" });
      return new Response(JSON.stringify({ error: { code: "AlreadyClaimed", message: "Claimed already." } }), { status: 429 });
    });
    vi.stubGlobal("fetch", fetch);
    const r = await claimFaucet("W");
    expect(fetch.mock.calls[0]![0]).toBe("/api/faucet");
    expect(fetch.mock.calls[0]![1]?.method).toBe("POST");
    expect(r).toEqual({ ok: false, status: 429, error: { code: "AlreadyClaimed", message: "Claimed already." } });
  });
});
