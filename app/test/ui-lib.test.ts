import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { formatUsdc, formatUsdcExact } from "@/lib/amounts";
import { orderLinkFrom } from "@/lib/deal-link";
import { dealSlipBuyerWording, decimalE18, remaining, utc } from "@/lib/order-format";
import { impostorWarning } from "@/lib/symbol-check";
import { field, parseHours } from "@/lib/terms";
import { readTokenBalance } from "@/lib/use-balance";

describe("formatUsdc", () => {
  it("keeps cents from a dollar up and shows small amounts in full", () => {
    expect(formatUsdc(9_201n)).toBe("$0.009201");
    expect(formatUsdc(460_000n)).toBe("$0.46");
    expect(formatUsdc(1n)).toBe("$0.000001");
    expect(formatUsdc(0n)).toBe("$0.00");
    expect(formatUsdc(999_999n)).toBe("$0.999999");
    expect(formatUsdc(1_000_000n)).toBe("$1.00");
    expect(formatUsdc(1_840_123n)).toBe("$1.84");
    expect(formatUsdc(40_061_000_000n)).toBe("$40,061.00");
    expect(formatUsdc(-9_201n)).toBe("−$0.009201");
  });

  it("gives every digit for a tooltip", () => {
    expect(formatUsdcExact(1_840_123n)).toBe("$1.840123");
    expect(formatUsdcExact(1_500_000n)).toBe("$1.50");
    expect(formatUsdcExact(1_234_000_000n)).toBe("$1,234.00");
    expect(formatUsdcExact(0n)).toBe("$0.00");
  });
});

describe("parseHours", () => {
  it("accepts plain decimals from 10 minutes to 7 days", () => {
    expect(parseHours("24")).toBe(24);
    expect(parseHours(" 1.5 ")).toBe(1.5);
    expect(parseHours(".5")).toBe(0.5);
    expect(parseHours("0.17")).toBe(0.17);
    expect(parseHours("168")).toBe(168);
  });

  it("refuses hex, exponents, signs and anything under 10 minutes", () => {
    for (const t of ["0x10", "1e2", "-1", "+2", "Infinity", "1,5", "1 h", ""])
      expect(() => parseHours(t)).toThrow("enter a number of hours");
    expect(() => parseHours("0.001")).toThrow("at least 10 minutes");
    expect(() => parseHours("0.16")).toThrow("at least 10 minutes");
    expect(() => parseHours("0")).toThrow("at least 10 minutes");
    expect(() => parseHours("168.01")).toThrow(/7 days/);
    expect(field("0x10", parseHours)).toMatchObject({ ok: false, error: "enter a number of hours" });
  });
});

describe("order formatting", () => {
  it("formats times, countdowns and signed prices", () => {
    expect(utc(1_797_090_960)).toBe("2026-12-12 15:56 UTC");
    expect(remaining(0)).toBe("expired");
    expect(remaining(65)).toBe("1m 5s left");
    expect(remaining(3_700)).toBe("1h 1m left");
    expect(remaining(90_000)).toBe("1d 1h left");
    expect(decimalE18(1_500_000_000_000_000_000n)).toBe("1.500000000000000000");
    expect(decimalE18(5n)).toBe("0.000000000000000005");
  });
});

describe("impostorWarning", () => {
  const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
  const FAKE = "GkxCNwe4QKfeBKrnUDaUiwjPinUY8WV7uCXanUd7LtcC";
  it("warns when a well-known symbol sits on another mint", () => {
    for (const s of ["USDC", "usdc", "$USDC", " USDT ", "SOL", "wSOL"])
      expect(impostorWarning(s, FAKE, DEVNET_USDC)).toMatch(/not the real/);
  });
  it("stays quiet for the real mints and other symbols", () => {
    expect(impostorWarning("USDC", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", DEVNET_USDC)).toBeNull();
    expect(impostorWarning("USDC", DEVNET_USDC, DEVNET_USDC)).toBeNull();
    expect(impostorWarning("USDT", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", DEVNET_USDC)).toBeNull();
    expect(impostorWarning("SOL", "So11111111111111111111111111111111111111112", DEVNET_USDC)).toBeNull();
    expect(impostorWarning("BONK", FAKE, DEVNET_USDC)).toBeNull();
    expect(impostorWarning(null, FAKE, DEVNET_USDC)).toBeNull();
  });
});

describe("readTokenBalance", () => {
  const account = new PublicKey("GkxCNwe4QKfeBKrnUDaUiwjPinUY8WV7uCXanUd7LtcC");
  const rpc = (balance: () => Promise<unknown>, info: () => Promise<unknown>) =>
    ({ getTokenAccountBalance: balance, getAccountInfo: info }) as unknown as Parameters<typeof readTokenBalance>[0];
  const fail = (m: string) => async () => {
    throw new Error(m);
  };

  it("reads the amount", async () => {
    expect(
      await readTokenBalance(
        rpc(async () => ({ value: { amount: "42" } }), fail("unused")),
        account,
      ),
    ).toBe(42n);
  });
  it("is zero only when the account does not exist", async () => {
    expect(
      await readTokenBalance(
        rpc(fail("could not find account"), async () => null),
        account,
      ),
    ).toBe(0n);
  });
  it("throws (unknown) on a rate limit or a timeout, never zero", async () => {
    await expect(readTokenBalance(rpc(fail("429 Too Many Requests"), fail("429 Too Many Requests")), account)).rejects.toThrow("429");
    await expect(
      readTokenBalance(
        rpc(fail("timeout"), async () => ({ data: new Uint8Array(165) })),
        account,
      ),
    ).rejects.toThrow("timeout");
  });
});

describe("orderLinkFrom", () => {
  const address = "4t5iiTaXuqECrKZDNtde8A8vgELipf24AYocfnQVrTrg";

  it("keeps a buy-request link on /b/", () => {
    expect(orderLinkFrom(`https://example.com/b/${address}`)).toEqual({ address, href: `/b/${address}` });
  });

  it("sends deal links, Actions URLs and bare addresses to /d/", () => {
    expect(orderLinkFrom(`https://example.com/d/${address}`)?.href).toBe(`/d/${address}`);
    expect(orderLinkFrom(`https://example.com/api/actions/deal/${address}`)?.href).toBe(`/d/${address}`);
    expect(orderLinkFrom(address)?.href).toBe(`/d/${address}`);
  });

  it("returns null for text without an address", () => {
    expect(orderLinkFrom("hello")).toBeNull();
  });
});

describe("dealSlipBuyerWording", () => {
  const seller = "S";
  it("addresses only a wallet that may take the deal, and shows it a maximum", () => {
    expect(dealSlipBuyerWording({ wallet: "B", seller, allowedBuyer: null })).toMatchObject({ heading: "You would pay today", showMaximum: true });
  });
  it("is neutral for a visitor with no wallet, the seller, or a wallet the deal is not reserved for", () => {
    for (const wallet of [null, seller, "C"]) {
      expect(dealSlipBuyerWording({ wallet, seller, allowedBuyer: wallet === "C" ? "B" : null })).toEqual({
        heading: "A buyer would pay today",
        showMaximum: false,
        priceDetail: "Signed afresh when a buyer takes the deal",
      });
    }
  });
});
