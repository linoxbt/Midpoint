/**
 * TEST HELPER, not used by the app or the signer (which produce prices as
 * exact ratios in guards.ts). Kept for the shared test vectors.
 *
 * Price encoding: a decimal string to price_usd_e18 (USD per whole token x
 * 10^18), truncated toward zero. Exact: the digits are parsed into a bigint and
 * shifted, so no value ever passes through a JavaScript number.
 *
 * Accepts plain decimals ("0.00042") and scientific notation ("4.2e-4"), the
 * forms CoinGecko and decimal libraries produce. Rejects signs, whitespace,
 * separators, NaN, Infinity and hex. Mirrored by scripts/gen_test_vectors.py.
 */
import { CodedError } from "../src/errors";
import { MAX_PRICE_E18 } from "../src/onchain";

export type PriceErrorCode = "InvalidPrice" | "ZeroPrice" | "PriceTooHigh";

export class PriceError extends CodedError<PriceErrorCode> {}

const PRICE_RE = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
/** Longest accepted input; bounds the work done on hostile strings. */
export const MAX_PRICE_INPUT_LEN = 128;
/** Largest accepted |exponent|; beyond it the value is out of range anyway. */
export const MAX_PRICE_EXPONENT = 1_000;

export function priceToE18(text: string): bigint {
  if (text.length > MAX_PRICE_INPUT_LEN) {
    throw new PriceError("InvalidPrice", `longer than ${MAX_PRICE_INPUT_LEN} characters`);
  }
  const match = PRICE_RE.exec(text);
  if (!match) throw new PriceError("InvalidPrice", "not an unsigned decimal number");
  const [, whole = "", frac = "", expText = "0"] = match;
  const exp = Number(expText); // at most ~127 digits; only compared, never used in arithmetic past the bound check
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_PRICE_EXPONENT) {
    throw new PriceError("InvalidPrice", `exponent beyond ±${MAX_PRICE_EXPONENT}`);
  }

  const digits = BigInt(whole + frac);
  const shift = 18 + exp - frac.length; // value_e18 = digits * 10^shift
  const value = shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);

  if (value === 0n) throw new PriceError("ZeroPrice", "price is zero at 18 decimals");
  if (value > MAX_PRICE_E18) throw new PriceError("PriceTooHigh", "price exceeds 10^12 USD per token");
  return value;
}

/** Exact decimal string of a price_usd_e18 value, without trailing zeros ("0.00042"). */
export function e18ToDecimalString(value: bigint): string {
  if (value < 0n) throw new RangeError("price must not be negative");
  const whole = value / 10n ** 18n;
  const frac = (value % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}
