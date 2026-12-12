/**
 * The savings meter's arithmetic, in USDC base units. Positive means the
 * Midpoint deal is better for that side than the indicative market quote.
 */
import type { QuoteBody } from "./api";

export interface Savings {
  /** Deal payment minus what a Jupiter sell of the same tokens returns. */
  seller: bigint | null;
  /**
   * Tokens the deal gives minus tokens the same USDC buys on Jupiter, valued
   * at the deal's own price (payment / tokenAmount), rounded toward zero.
   */
  buyer: bigint | null;
}

export function savingsFromQuote(q: QuoteBody, tokenAmount: bigint, payment: bigint | null): Savings {
  if (payment === null || tokenAmount <= 0n) return { seller: null, buyer: null };
  const seller = q.sell.ok ? payment - BigInt(q.sell.outAmount) : null;
  const buyer = q.buy?.ok ? ((tokenAmount - BigInt(q.buy.outAmount)) * payment) / tokenAmount : null;
  return { seller, buyer };
}
