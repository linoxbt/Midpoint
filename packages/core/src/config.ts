/**
 * Guard thresholds and app defaults: the single source of truth for every
 * off-chain limit Midpoint applies. On-chain limits live in
 * programs/midpoint/src/constants.rs and are mirrored in ./onchain.ts.
 *
 * Fractions are decimal strings, never JS numbers, so the guard engine can
 * load them into a decimal library without binary floating-point error.
 */

/** A base-10 decimal literal such as "0.08". Parse with a decimal library. */
export type DecimalString = `${number}`;

export const GUARDS = {
  /** Guard 1: minimum total USD reserves across the pools that remain. */
  MIN_TOTAL_LIQUIDITY_USD: 50_000,
  /** Pool eligibility: minimum USD reserve of a single pool. */
  MIN_POOL_RESERVE_USD: 10_000,
  /** Pool eligibility: minimum pool age, from CoinGecko pool_created_at. */
  MIN_POOL_AGE_SECS: 1_800,
  /** Estimate window. Also hardcoded on-chain (WINDOW_SECS). */
  WINDOW_SECS: 1_800,
  /** Pool eligibility: minimum completed 1-minute candles with volume > 0 in the window. */
  MIN_CANDLES: 5,
  /** API budget cap: at most this many candidate pools, picked alternately by reserve and 24-hour volume (guards.ts). */
  MAX_POOLS: 5,
  /** Guard 2: exclude a pool when |live - estimate| / estimate exceeds this. */
  MAX_POOL_DEVIATION: "0.08",
  /** Guard 2 escalation: reject the token when excluded pools held more than this share of reserves. */
  MAX_EXCLUDED_RESERVE_SHARE: "0.50",
  /** Guard 3: with 2+ pools, reject when (max R - min R) / min R exceeds this. */
  MAX_CROSS_POOL_SPREAD: "0.15",
} as const satisfies Record<string, number | DecimalString>;

export const ATTESTATION = {
  /**
   * Lifetime of a signed price. The program refuses one older than 60 s or
   * living longer than 60 s (MAX_ATTESTATION_TTL_SECS in ./onchain.ts), so a
   * signed price is not a long free option.
   */
  TTL_SECS: 60,
  /**
   * Method 1: volume-weighted candle estimate, 30 x 1-minute; pools_hash covers
   * the pool list only. Signed until the provenance binding; still verified.
   */
  METHOD_CANDLE_ESTIMATE: 1,
  /**
   * Method 2: the same estimate, with pools_hash also committing to the raw
   * upstream responses, the evaluation time and the guard engine (pools.ts,
   * poolsHashV2). The signer signs only method 2.
   */
  METHOD_CANDLE_VWAP_BOUND: 2,
} as const;

/**
 * Quote assets a pool must be paired against for its reserves to count
 * (guards.ts, eligibility): wrapped SOL, USDC and USDT on Solana mainnet.
 *
 * Why: CoinGecko prices a pool's reserve_in_usd, and its USD volume, through
 * the pool's quote token. Pair a token against a quote token you created and
 * whose price you control, and the pool reports any reserve and any volume
 * you like: five $1 candles then make it eligible, and its inflated reserve
 * would dominate guard 1 and the reserve-weighted price P. Only quote assets
 * whose price an attacker cannot move make reserves real capital, so a pool
 * with any other quote token is ineligible ("untrusted_quote") and counts
 * nowhere: not in guard 1, guard 2's share, guard 3 or P.
 *
 * "Quote" here means the pool's other token, the side that is not the traded
 * mint, whichever side CoinGecko lists it on.
 */
export const TRUSTED_QUOTE_MINTS: readonly string[] = [
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
];

export const CACHE = {
  /** Upstream response cache per URL, for CoinGecko responses. RPC reads are not cached. */
  UPSTREAM_TTL_SECS: 15,
  /** Jupiter quotes: the free tier allows 1 request per second. */
  JUPITER_QUOTE_TTL_SECS: 10,
} as const;

export const RATE_LIMITS = {
  /** /api/attest and /api/actions: requests per minute per IP. */
  ATTEST_PER_IP_PER_MINUTE: 6,
  /** /api/attest: at most one fresh attestation per deal in this window; repeats get the cached one. */
  ATTEST_PER_DEAL_WINDOW_SECS: 15,
} as const;

export const UI_DEFAULTS = {
  /** Seller form: default discount to the reference price, in basis points. */
  DISCOUNT_BPS: 300,
  /** Seller form: default deal lifetime. */
  DEAL_EXPIRY_SECS: 24 * 60 * 60,
  /** Seller form: suggested min_proceeds_usdc = preview payment x this. */
  MIN_PROCEEDS_FACTOR: "0.98",
  /** Buyer form: default max_payment_usdc = expected payment x this. */
  MAX_PAYMENT_FACTOR: "1.01",
} as const;

/** Number of upstream CoinGecko calls budgeted per attestation: 1 token call + N pool candle calls. */
export const COINGECKO_CALLS_PER_ATTESTATION = 1 + GUARDS.MAX_POOLS;
