import { describe, expect, it } from "vitest";
import { PaymentError, paymentUsdc } from "../src/math";
import { U64_MAX } from "../src/ints";
import { mathVectors } from "./vectors";

describe("paymentUsdc", () => {
  it.each(mathVectors.payment_usdc.map((c) => [c.name, c] as const))("golden vector: %s", (_, c) => {
    const run = () =>
      paymentUsdc({
        tokenAmount: BigInt(c.token_amount),
        tokenDecimals: c.token_decimals,
        priceUsdE18: BigInt(c.price_usd_e18),
        usdcDecimals: c.usdc_decimals,
        discountBps: c.discount_bps,
      });
    if ("error" in c.expected) {
      expect(run).toThrow(PaymentError);
      expect(() => run()).toThrow(expect.objectContaining({ code: c.expected.error }));
    } else {
      expect(run()).toBe(BigInt(c.expected.payment_usdc));
    }
  });

  it("covers the spec's six published cases", () => {
    expect(mathVectors.payment_usdc.filter((c) => c.name.startsWith("spec:"))).toHaveLength(6);
  });

  it("defaults USDC decimals to 6", () => {
    expect(paymentUsdc({ tokenAmount: 50_000_000_000_000n, tokenDecimals: 6, priceUsdE18: 10n ** 15n, discountBps: 300 })).toBe(
      48_500_000_000n,
    );
  });

  it("rejects inputs that do not fit their on-chain types", () => {
    const ok = { tokenAmount: 1n, tokenDecimals: 6, priceUsdE18: 10n ** 18n, discountBps: 0 };
    expect(() => paymentUsdc({ ...ok, tokenAmount: U64_MAX + 1n })).toThrow(RangeError);
    expect(() => paymentUsdc({ ...ok, tokenAmount: -1n })).toThrow(RangeError);
    expect(() => paymentUsdc({ ...ok, tokenDecimals: 6.5 })).toThrow(RangeError);
    expect(() => paymentUsdc({ ...ok, tokenDecimals: 256 })).toThrow(RangeError);
    expect(() => paymentUsdc({ ...ok, discountBps: 65_536 })).toThrow(RangeError);
    expect(() => paymentUsdc({ ...ok, priceUsdE18: 1n << 128n })).toThrow(RangeError);
  });
});
