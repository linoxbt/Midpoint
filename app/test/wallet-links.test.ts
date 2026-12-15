import { describe, expect, it } from "vitest";

import { isMobileBrowser, walletDeepLinks } from "@/lib/wallet-links";

describe("wallet deep links", () => {
  it("opens the current page in Phantom's and Solflare's in-app browsers", () => {
    const links = walletDeepLinks("https://midpoint.example/d/Abc?x=1", "https://midpoint.example");
    expect(links).toEqual([
      {
        name: "Phantom",
        href: "https://phantom.app/ul/browse/https%3A%2F%2Fmidpoint.example%2Fd%2FAbc%3Fx%3D1?ref=https%3A%2F%2Fmidpoint.example",
      },
      {
        name: "Solflare",
        href: "https://solflare.com/ul/v1/browse/https%3A%2F%2Fmidpoint.example%2Fd%2FAbc%3Fx%3D1?ref=https%3A%2F%2Fmidpoint.example",
      },
    ]);
  });

  it("recognises phones and tablets", () => {
    expect(isMobileBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148")).toBe(true);
    expect(isMobileBrowser("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36")).toBe(true);
    expect(isMobileBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", 5)).toBe(true);
    expect(isMobileBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", 0)).toBe(false);
    expect(isMobileBrowser("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0")).toBe(false);
  });
});
