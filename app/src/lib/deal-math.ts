/**
 * The numbers the forms suggest, computed with the program's own formula.
 */
import { UI_DEFAULTS } from "@midpoint/core/config";
import { floor, mul, parseDecimal, ratio } from "@midpoint/core/decimal";
import { paymentUsdc } from "@midpoint/core/math";

export interface PaymentQuote {
  tokenAmount: bigint;
  tokenDecimals: number;
  priceUsdE18: bigint;
  discountBps: number;
}

/** USDC base units the buyer would pay at this price, or null when the program would refuse. */
export function expectedPayment(q: PaymentQuote): bigint | null {
  try {
    return paymentUsdc(q);
  } catch {
    return null;
  }
}

/** Seller form: preview payment x 0.98, rounded down. */
export function suggestedMinProceeds(payment: bigint): bigint {
  return floor(mul(ratio(payment), parseDecimal(UI_DEFAULTS.MIN_PROCEEDS_FACTOR)));
}

/** Buyer form: expected payment x 1.01, rounded up so rounding never makes it fail. */
export function defaultMaxPayment(payment: bigint): bigint {
  const r = mul(ratio(payment), parseDecimal(UI_DEFAULTS.MAX_PAYMENT_FACTOR));
  const down = floor(r);
  return down * r.d === r.n ? down : down + 1n;
}

/** A random u64 deal id; collisions with the same seller are astronomically unlikely and fail safely. */
export function randomDealId(): bigint {
  const b = new BigUint64Array(1);
  crypto.getRandomValues(b);
  return b[0]! === 0n ? 1n : b[0]!;
}

/** Buy form: what to escrow, today's payment x 1.05 rounded up, so a bid open for days survives a small rise. */
export function suggestedBidMaximum(payment: bigint): bigint {
  return (payment * 105n + 99n) / 100n;
}

/** Seller filling a bid: today's payment x 0.99, rounded down. */
export function defaultFillMinimum(payment: bigint): bigint {
  return (payment * 99n) / 100n;
}
