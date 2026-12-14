import { describe, expect, it } from "vitest";
import { MAX_PRICE_E18 } from "../src/onchain";
import { PriceError, e18ToDecimalString, priceToE18 } from "./price-encoding";
import { mathVectors } from "./vectors";

describe("priceToE18", () => {
  it.each(mathVectors.price_usd_e18.map((c) => [c.name, c] as const))("golden vector: %s", (_, c) => {
    if ("error" in c.expected) {
      expect(() => priceToE18(c.input)).toThrow(PriceError);
      expect(() => priceToE18(c.input)).toThrow(expect.objectContaining({ code: c.expected.error }));
    } else {
      expect(priceToE18(c.input)).toBe(BigInt(c.expected.price_usd_e18));
    }
  });

  it("is exact where a float would not be", () => {
    // 0.1 + 0.2 style traps: as a JS number these lose digits.
    expect(priceToE18("0.30000000000000004")).toBe(300_000_000_000_000_040n);
    expect(priceToE18("999999999999.999999999999999999")).toBe(MAX_PRICE_E18 - 1n);
  });
});

describe("e18ToDecimalString", () => {
  it("formats without trailing zeros", () => {
    expect(e18ToDecimalString(10n ** 18n)).toBe("1");
    expect(e18ToDecimalString(2_500_000_000_000_000_000n)).toBe("2.5");
    expect(e18ToDecimalString(1n)).toBe("0.000000000000000001");
    expect(e18ToDecimalString(0n)).toBe("0");
  });

  it("round-trips every valid vector and a sweep of magnitudes", () => {
    const values = mathVectors.price_usd_e18.flatMap((c) => ("error" in c.expected ? [] : [BigInt(c.expected.price_usd_e18)]));
    for (let e = 0n; e <= 30n; e++) values.push(10n ** e, 10n ** e + 7n, (10n ** e * 3n) / 2n + 1n);
    for (const v of values.filter((x) => x > 0n && x <= MAX_PRICE_E18)) {
      expect(priceToE18(e18ToDecimalString(v))).toBe(v);
    }
  });
});
