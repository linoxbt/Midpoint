import { describe, expect, it } from "vitest";
import { ATTESTATION, GUARDS, UI_DEFAULTS } from "../src/config";
import { MAX_ATTESTATION_TTL_SECS, MAX_DISCOUNT_BPS, METHOD_CANDLE_ESTIMATE, WINDOW_SECS } from "../src/onchain";

const DECIMAL = /^\d+(\.\d+)?$/;

describe("config invariants", () => {
  it("never signs an attestation the program would reject as too long-lived", () => {
    expect(ATTESTATION.TTL_SECS).toBeGreaterThan(0);
    expect(ATTESTATION.TTL_SECS).toBeLessThanOrEqual(MAX_ATTESTATION_TTL_SECS);
  });

  it("uses the window and method the program requires", () => {
    expect(GUARDS.WINDOW_SECS).toBe(WINDOW_SECS);
    expect(ATTESTATION.METHOD_CANDLE_ESTIMATE).toBe(METHOD_CANDLE_ESTIMATE);
  });

  it("keeps pool eligibility consistent with the estimate window", () => {
    expect(GUARDS.MIN_POOL_AGE_SECS).toBeGreaterThanOrEqual(GUARDS.WINDOW_SECS);
    expect(GUARDS.MIN_CANDLES).toBeGreaterThan(0);
    expect(GUARDS.MIN_CANDLES).toBeLessThanOrEqual(GUARDS.WINDOW_SECS / 60);
    expect(GUARDS.MIN_TOTAL_LIQUIDITY_USD).toBeGreaterThanOrEqual(GUARDS.MIN_POOL_RESERVE_USD);
    expect(GUARDS.MAX_POOLS).toBeGreaterThan(0);
  });

  it("stores every fraction as an exact decimal string strictly between 0 and 1", () => {
    for (const value of [
      GUARDS.MAX_POOL_DEVIATION,
      GUARDS.MAX_EXCLUDED_RESERVE_SHARE,
      GUARDS.MAX_CROSS_POOL_SPREAD,
    ]) {
      expect(value).toMatch(DECIMAL);
      expect(Number(value)).toBeGreaterThan(0);
      expect(Number(value)).toBeLessThan(1);
    }
  });

  it("keeps UI defaults inside on-chain limits", () => {
    expect(UI_DEFAULTS.DISCOUNT_BPS).toBeLessThanOrEqual(MAX_DISCOUNT_BPS);
    expect(UI_DEFAULTS.MIN_PROCEEDS_FACTOR).toMatch(DECIMAL);
    expect(UI_DEFAULTS.MAX_PAYMENT_FACTOR).toMatch(DECIMAL);
    expect(Number(UI_DEFAULTS.MIN_PROCEEDS_FACTOR)).toBeLessThan(1);
    expect(Number(UI_DEFAULTS.MAX_PAYMENT_FACTOR)).toBeGreaterThan(1);
  });
});
