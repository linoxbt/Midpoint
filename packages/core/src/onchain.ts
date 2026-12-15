/**
 * TypeScript mirror of programs/midpoint/src/constants.rs.
 *
 * Every value here is checked against the Rust source by
 * test/onchain-mirror.test.ts, so the two can never drift apart silently.
 */

/** Maximum lifetime of an attestation (expires_at - issued_at). */
export const MAX_ATTESTATION_TTL_SECS = 60;
/** How far issued_at may sit in the future of the on-chain clock. */
export const MAX_FUTURE_SKEW_SECS = 30;
/** How far issued_at may sit in the past of the on-chain clock. */
export const MAX_ATTESTATION_AGE_SECS = 60;
/** Minimum attested total liquidity, in USD cents ($50,000). */
export const MIN_LIQUIDITY_USD_CENTS = 5_000_000;
/**
 * Delay before a newly scheduled attester key becomes the active one: 7 days
 * and 1 hour, longer than any deal or bid can live, so a rotation never
 * applies to an order that was open when it was scheduled.
 */
export const ATTESTER_ROTATION_DELAY_SECS = 608_400;
/** Maximum seller discount to the reference price, in basis points. */
export const MAX_DISCOUNT_BPS = 5_000;
/** Maximum lifetime of a deal (7 days). */
export const MAX_DEAL_DURATION_SECS = 7 * 24 * 60 * 60;
/** Maximum decimals of the token being sold. */
export const MAX_TOKEN_DECIMALS = 12;
/** USDC decimals on every cluster. */
export const USDC_DECIMALS = 6;
/** Estimate window written into, and required by, the attestation. */
export const WINDOW_SECS = 1_800;
/** Attestation method: volume-weighted candle estimate, 30 x 1-minute. */
export const METHOD_CANDLE_ESTIMATE = 1;
/**
 * Attestation method 2: the same estimate, with pools_hash committing to the
 * logged upstream responses too (pools.ts, poolsHashV2). The program accepts
 * method 1 or 2 with no other layout change.
 */
export const METHOD_CANDLE_VWAP_BOUND = 2;
/** Attestation message version. */
export const MESSAGE_VERSION = 1;
/** Length of the signed attestation message, in bytes. */
export const MESSAGE_LEN = 232;
/** Upper bound for price_usd_e18 (USD per whole token x 10^18). */
export const MAX_PRICE_E18 = 10n ** 30n;
/** Basis-point denominator. */
export const BPS_DENOMINATOR = 10_000;

/** 16-byte domain tag: "MIDPOINT_ATTEST" followed by one zero byte. */
export const DOMAIN_TAG: Uint8Array = (() => {
  const tag = new Uint8Array(16);
  tag.set(new TextEncoder().encode("MIDPOINT_ATTEST"));
  return tag;
})();

/** PDA seeds. */
export const SEEDS = {
  CONFIG: "config",
  DEAL: "deal",
  VAULT: "vault",
} as const;
