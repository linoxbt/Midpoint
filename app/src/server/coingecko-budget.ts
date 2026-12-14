import "server-only";

/**
 * A global per-minute budget for CoinGecko calls, kept in the shared store
 * (Upstash or Postgres) so every instance draws on the same allowance.
 * Previews may use only part of it; the rest is reserved for /api/attest,
 * so a crowd of previews can never stop prices from being signed. Only
 * calls that go upstream count: the 15-second response cache is free.
 */
import { ApiError, retryAfter } from "./http";
import type { RateLimiter } from "./limits";

/** Default calls per minute across all instances (CoinGecko's Analyst plan allows 500). */
export const DEFAULT_COINGECKO_CALLS_PER_MINUTE = 400;
/** The share of the budget previews may use; the rest is reserved for attestations. */
export const PREVIEW_SHARE = 0.6;

export function previewCallsPerMinute(total: number): number {
  return Math.max(1, Math.floor(total * PREVIEW_SHARE));
}

export interface CoinGeckoBudget {
  /** beforeFetch for the attestation client: draws on the whole budget. */
  attest: (url: string) => Promise<void>;
  /** beforeFetch for the preview client: its own share first, then the whole budget. */
  preview: (url: string) => Promise<void>;
}

/**
 * `all` counts every call against the total; `preview` counts preview calls
 * against their share. Both are per-minute limiters keyed by a constant.
 */
export function coingeckoBudget(limiters: { all: RateLimiter; preview: RateLimiter }): CoinGeckoBudget {
  const refuse = (secs: number) =>
    new ApiError(503, "UpstreamBudget", "the market data allowance for this minute is used up; try again shortly", retryAfter(secs));
  const take = async (limiter: RateLimiter) => {
    const r = await limiter.limit("coingecko");
    if (!r.ok) throw refuse(r.retryAfterSecs);
  };
  return {
    attest: () => take(limiters.all),
    preview: async () => {
      await take(limiters.preview);
      await take(limiters.all);
    },
  };
}
