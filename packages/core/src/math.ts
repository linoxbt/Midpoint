/**
 * Settlement math: bigint mirror of programs/midpoint/src/math.rs.
 *
 *   payment = floor( A * P * 10^d_u * (10000 - D) / (10^(d_t + 18) * 10000) )
 *
 * Same formula, same check order, same error names as the program; both are
 * tested against test-vectors/math.json. No floating point.
 */
import { CodedError } from "./errors";
import { U128_MAX, U16_MAX, U64_MAX, U8_MAX, assertBigUint, assertUint } from "./ints";
import { BPS_DENOMINATOR, MAX_DISCOUNT_BPS, MAX_PRICE_E18, MAX_TOKEN_DECIMALS, USDC_DECIMALS } from "./onchain";

export type PaymentErrorCode =
  | "UnsupportedDecimals"
  | "InvalidUsdcMint"
  | "DiscountTooHigh"
  | "InvalidAmount"
  | "PaymentOverflow"
  | "ZeroPayment";

export class PaymentError extends CodedError<PaymentErrorCode> {}

export interface PaymentInput {
  /** Token base units (A). */
  tokenAmount: bigint;
  /** Token decimals (d_t), 0 to 12. */
  tokenDecimals: number;
  /** USD per one whole token x 10^18 (P), 1 to 10^30. */
  priceUsdE18: bigint;
  /** Discount in basis points (D), 0 to 5000. */
  discountBps: number;
  /** USDC decimals (d_u); must be 6. Defaults to 6. */
  usdcDecimals?: number;
}

/**
 * USDC base units the buyer pays. Throws PaymentError with the program's error
 * name when `take` would fail the same way, and RangeError when an input does
 * not fit its on-chain integer type.
 */
export function paymentUsdc(input: PaymentInput): bigint {
  const { tokenAmount, tokenDecimals, priceUsdE18, discountBps } = input;
  const usdcDecimals = input.usdcDecimals ?? USDC_DECIMALS;
  assertBigUint("tokenAmount", tokenAmount, U64_MAX);
  assertUint("tokenDecimals", tokenDecimals, U8_MAX);
  assertBigUint("priceUsdE18", priceUsdE18, U128_MAX);
  assertUint("usdcDecimals", usdcDecimals, U8_MAX);
  assertUint("discountBps", discountBps, U16_MAX);

  if (tokenDecimals > MAX_TOKEN_DECIMALS) {
    throw new PaymentError("UnsupportedDecimals", `token decimals ${tokenDecimals} exceed ${MAX_TOKEN_DECIMALS}`);
  }
  if (usdcDecimals !== USDC_DECIMALS) {
    throw new PaymentError("InvalidUsdcMint", `USDC decimals must be ${USDC_DECIMALS}, got ${usdcDecimals}`);
  }
  if (discountBps > MAX_DISCOUNT_BPS) {
    throw new PaymentError("DiscountTooHigh", `discount ${discountBps} bps exceeds ${MAX_DISCOUNT_BPS}`);
  }
  if (priceUsdE18 <= 0n || priceUsdE18 > MAX_PRICE_E18) {
    throw new PaymentError("InvalidAmount", "price_usd_e18 must be in [1, 10^30]");
  }

  const bps = BigInt(BPS_DENOMINATOR);
  const numerator = tokenAmount * priceUsdE18 * 10n ** BigInt(usdcDecimals) * (bps - BigInt(discountBps));
  const denominator = 10n ** BigInt(tokenDecimals + 18) * bps;
  const payment = numerator / denominator; // bigint division truncates; both sides are positive, so this is floor

  if (payment > U64_MAX) throw new PaymentError("PaymentOverflow", "payment exceeds u64");
  if (payment === 0n) throw new PaymentError("ZeroPayment", "payment rounds to zero");
  return payment;
}
