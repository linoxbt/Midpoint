/**
 * The price check page's two markets and the small decisions it makes about
 * what they return.
 */
import type { ApiResult, PreviewBody, PreviewToken } from "./api";

export type CheckMode = "devnet" | "mainnet";

/** Liquid long-tail Solana tokens to try the live check on: one click each. */
export const MAINNET_EXAMPLES = [
  { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { symbol: "WIF", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { symbol: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
] as const;

/** Said instead of the rule's own message when a mint that is not on devnet is checked as a devnet token. */
export const NOT_ON_DEVNET = "This token does not exist on devnet — try Mainnet token · live.";

/**
 * Why the token was refused, as the page says it. A mainnet mint checked as a
 * devnet test token has no devnet mint account, which the rules report as
 * "not found" or "not owned by SPL Token" — true, but it reads as if the
 * token itself were broken.
 */
export function tokenRefusal(token: Pick<PreviewToken, "rulesOk" | "rulesCode" | "rulesMessage">, mode: CheckMode): string | null {
  if (token.rulesOk) return null;
  if (mode === "devnet" && (token.rulesCode === "MintNotFound" || token.rulesCode === "UnsupportedTokenProgram")) return NOT_ON_DEVNET;
  if (!token.rulesMessage) return null;
  return `${token.rulesMessage}${token.rulesCode ? ` (${token.rulesCode})` : ""}`;
}

export type CheckOutcome =
  | { state: "ok"; body: PreviewBody }
  | { state: "unavailable"; message: string }
  | { state: "error"; message: string };

export const LIVE_UNAVAILABLE =
  "Live mainnet checks are not switched on for this deployment right now. The devnet test token check still works.";

/**
 * Reads a preview answer for the chosen market. A live check must come back
 * live: a server that ignored `network=mainnet` and answered with simulated
 * data is treated as having no live checks, never shown as mainnet data.
 */
export function checkOutcome(result: ApiResult<PreviewBody>, mode: CheckMode): CheckOutcome {
  if (!result.ok) {
    if (mode === "mainnet" && (result.error.code === "LiveUnavailable" || result.status === 503)) {
      return { state: "unavailable", message: LIVE_UNAVAILABLE };
    }
    return { state: "error", message: result.error.message };
  }
  if (mode === "mainnet" && result.body.simulated) return { state: "unavailable", message: LIVE_UNAVAILABLE };
  return { state: "ok", body: result.body };
}

/**
 * A block to compare against the market: about `usd` dollars of the token at
 * `priceUsdE18`, rounded down to two significant figures so it reads as a
 * number someone would pick. Null when the price is unusable.
 */
export function exampleBlock(priceUsdE18: bigint, decimals: number, usd = 25_000): bigint | null {
  if (priceUsdE18 <= 0n) return null;
  const raw = (BigInt(usd) * 10n ** 18n * 10n ** BigInt(decimals)) / priceUsdE18;
  if (raw <= 0n) return null;
  const digits = raw.toString().length;
  if (digits <= 2) return raw;
  const unit = 10n ** BigInt(digits - 2);
  return (raw / unit) * unit;
}
