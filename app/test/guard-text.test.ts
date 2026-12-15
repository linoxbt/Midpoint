import { describe, expect, it } from "vitest";

import { GUARDS } from "@midpoint/core/config";

import { GUARD_LIMITS, POOL_REASONS, utcTime } from "@/lib/guard-text";

describe("guard report words", () => {
  it("reads every limit from the guard constants", () => {
    expect(POOL_REASONS.reserve_below_min).toBe(`Reserve under $${GUARDS.MIN_POOL_RESERVE_USD.toLocaleString("en-US")}`);
    expect(POOL_REASONS.too_young).toBe(`Younger than ${GUARDS.MIN_POOL_AGE_SECS / 60} minutes`);
    expect(POOL_REASONS.beyond_pool_cap).toBe(`Not among the ${GUARDS.MAX_POOLS} pools checked`);
    expect(POOL_REASONS.deviation).toBe(`Live price strayed over ${Number(GUARDS.MAX_POOL_DEVIATION) * 100}%`);
    expect(GUARD_LIMITS).toMatchObject({ minLiquidity: "$50,000", maxDeviation: "8%", maxSpread: "15%", maxDecimals: 12, maxExcludedShare: "50%" });
  });

  it("names the newer pool reasons", () => {
    expect(POOL_REASONS.untrusted_quote).toBe("Quote token is not SOL, USDC or USDT");
    expect(POOL_REASONS.invalid_address).toBe("Pool address in the CoinGecko data is invalid");
    expect(POOL_REASONS.stale_candles).toBe("No completed candle in the last 3 minutes");
  });

  it("dates every time it shows", () => {
    expect(utcTime(1_797_090_960)).toBe("2026-12-12 15:56:00 UTC");
  });
});
