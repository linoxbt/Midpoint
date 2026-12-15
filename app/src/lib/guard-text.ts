/**
 * The words the guard report uses, with every limit read from @midpoint/core
 * so the text never drifts from what the guards enforce.
 */
import { GUARDS } from "@midpoint/core/config";
import { MAX_CANDLE_AGE_SECS, type PoolReason } from "@midpoint/core/guards";
import { MAX_TOKEN_DECIMALS } from "@midpoint/core/onchain";

const usd0 = (n: number) => `$${n.toLocaleString("en-US")}`;
const pct = (fraction: string) => `${Number(fraction) * 100}%`;

/** Why a pool was left out, with the limits read from @midpoint/core so the words never drift from the guards. */
export const POOL_REASONS: Record<PoolReason, string> = {
  invalid_address: "Pool address in the CoinGecko data is invalid",
  untrusted_quote: "Quote token is not SOL, USDC or USDT",
  token_not_in_pool: "Token not in pool",
  missing_reserve: "No reserve reported",
  reserve_below_min: `Reserve under ${usd0(GUARDS.MIN_POOL_RESERVE_USD)}`,
  reserve_out_of_range: "Reserve figure not credible",
  missing_created_at: "No creation time",
  too_young: `Younger than ${GUARDS.MIN_POOL_AGE_SECS / 60} minutes`,
  beyond_pool_cap: `Not among the ${GUARDS.MAX_POOLS} pools checked`,
  too_few_candles: `Fewer than ${GUARDS.MIN_CANDLES} trading minutes`,
  zero_estimate: "No usable estimate",
  candles_unavailable: "Candle data unreadable",
  no_live_price: "No live price",
  stale_candles: `No completed candle in the last ${MAX_CANDLE_AGE_SECS / 60} minutes`,
  deviation: `Live price strayed over ${pct(GUARDS.MAX_POOL_DEVIATION)}`,
};

/** "2026-12-12 15:56:00 UTC": reports are read days later, so the date is part of the time. */
export function utcTime(unix: number): string {
  return new Date(unix * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}


/** The headline limits as the landing page states them, from the same constants the guards and the program use. */
export const GUARD_LIMITS = {
  minLiquidity: usd0(GUARDS.MIN_TOTAL_LIQUIDITY_USD),
  minPoolReserve: usd0(GUARDS.MIN_POOL_RESERVE_USD),
  minPoolAgeMinutes: GUARDS.MIN_POOL_AGE_SECS / 60,
  windowMinutes: GUARDS.WINDOW_SECS / 60,
  maxDeviation: pct(GUARDS.MAX_POOL_DEVIATION),
  maxExcludedShare: pct(GUARDS.MAX_EXCLUDED_RESERVE_SHARE),
  maxSpread: pct(GUARDS.MAX_CROSS_POOL_SPREAD),
  maxCandleAgeMinutes: MAX_CANDLE_AGE_SECS / 60,
  maxDecimals: MAX_TOKEN_DECIMALS,
} as const;
