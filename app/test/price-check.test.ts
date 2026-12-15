import { describe, expect, it } from "vitest";

import type { ApiResult, PreviewBody } from "@/lib/api";
import { checkOutcome, exampleBlock, LIVE_UNAVAILABLE, MAINNET_EXAMPLES, NOT_ON_DEVNET, tokenRefusal } from "@/lib/price-check";
import { previewUrl, quoteUrl } from "@/lib/api";

const body = (simulated: boolean) => ({ simulated }) as unknown as PreviewBody;

describe("price check", () => {
  it("asks for a live mainnet evaluation only in mainnet mode", () => {
    expect(previewUrl("Mint111", "mainnet")).toBe("/api/preview?mint=Mint111&network=mainnet");
    expect(previewUrl("Mint111")).toBe("/api/preview?mint=Mint111");
    expect(quoteUrl("Mint111", 5n, 7n, "mainnet")).toBe("/api/quote?mint=Mint111&amount=5&payment=7&network=mainnet");
    expect(quoteUrl("Mint111", 5n, null)).toBe("/api/quote?mint=Mint111&amount=5");
  });

  it("treats LiveUnavailable, and a server that answered with simulated data, as no live checks", () => {
    const unavailable: ApiResult<PreviewBody> = { ok: false, status: 503, error: { code: "LiveUnavailable", message: "x" } };
    expect(checkOutcome(unavailable, "mainnet")).toEqual({ state: "unavailable", message: LIVE_UNAVAILABLE });
    expect(checkOutcome({ ok: true, status: 200, body: body(true) }, "mainnet")).toEqual({ state: "unavailable", message: LIVE_UNAVAILABLE });
    expect(checkOutcome({ ok: true, status: 200, body: body(false) }, "mainnet").state).toBe("ok");
    // Devnet: simulated data is the expected answer, and errors are errors.
    expect(checkOutcome({ ok: true, status: 200, body: body(true) }, "devnet").state).toBe("ok");
    expect(checkOutcome({ ok: false, status: 400, error: { code: "InvalidMint", message: "bad" } }, "devnet")).toEqual({
      state: "error",
      message: "bad",
    });
  });

  it("says a mainnet mint is not on devnet instead of blaming its token program", () => {
    const refused = (rulesCode: string) => ({ rulesOk: false, rulesCode, rulesMessage: "not owned by SPL Token or Token-2022" });
    expect(tokenRefusal(refused("UnsupportedTokenProgram"), "devnet")).toBe(NOT_ON_DEVNET);
    expect(tokenRefusal(refused("MintNotFound"), "devnet")).toBe(NOT_ON_DEVNET);
    expect(tokenRefusal(refused("UnsupportedTokenProgram"), "mainnet")).toBe("not owned by SPL Token or Token-2022 (UnsupportedTokenProgram)");
    expect(tokenRefusal(refused("MintAuthorityActive"), "devnet")).toMatch(/MintAuthorityActive/);
    expect(tokenRefusal({ rulesOk: true, rulesCode: null, rulesMessage: null }, "devnet")).toBeNull();
  });

  it("offers three real mainnet tokens", () => {
    expect(MAINNET_EXAMPLES.map((t) => t.symbol)).toEqual(["BONK", "WIF", "JUP"]);
    for (const t of MAINNET_EXAMPLES) expect(t.mint).toMatch(/^[1-9A-HJ-NP-Za-km-z]{43,44}$/);
  });

  it("suggests a round block worth about $25,000", () => {
    // BONK at $0.0000189 with 5 decimals: 1,322,751,322 tokens -> 1,300,000,000.
    expect(exampleBlock(18_900_000_000_000n, 5)).toBe(1_300_000_000n * 10n ** 5n);
    // $0.50 with 6 decimals: 50,000 tokens.
    expect(exampleBlock(500_000_000_000_000_000n, 6)).toBe(50_000n * 10n ** 6n);
    expect(exampleBlock(0n, 6)).toBeNull();
  });
});
