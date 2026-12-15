import "server-only";

/**
 * GET /api/quote?mint=&amount=&payment=: the savings meter's two indicative
 * Jupiter quotes, fetched server-side and cached 10 s per URL.
 *   sell: `amount` base units of the token to USDC (what a market sell yields)
 *   buy:  `payment` USDC base units to the token (what a market buy gets)
 * Jupiter routes mainnet only, so other clusters answer 409, unless the
 * request says network=mainnet: then the mint is taken as a mainnet token and
 * quoted against mainnet USDC whatever cluster this deployment signs for
 * (rate limited the same way). Never used in settlement; every quote carries
 * the "indicative" label.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO, type DeployCluster } from "@midpoint/core/clusters";
import { toDecimalString } from "@midpoint/core/decimal";
import type { JupiterClient, Quote } from "@midpoint/core/jupiter";

import { ApiError, errorBody, errorResult, retryAfter, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";
import { parseNetwork } from "./preview";

export interface QuoteDeps {
  cluster: DeployCluster;
  jupiter: Pick<JupiterClient, "quote">;
  limiter: RateLimiter;
  nowMs: () => number;
  logError?: (e: unknown) => void;
}

export const QUOTE_PER_IP_PER_MINUTE = 30;
export const QUOTE_LABEL = "Indicative Jupiter quotes. Market quotes change every second. Midpoint settlement does not use Jupiter.";

const MAX_U64 = (1n << 64n) - 1n;

function amountParam(name: string, value: string | null, required: boolean): bigint | null {
  if (value === null || value === "") {
    if (required) throw new ApiError(400, "InvalidRequest", `${name} is required`);
    return null;
  }
  if (!/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > MAX_U64) {
    throw new ApiError(400, "InvalidRequest", `${name} must be a positive integer in base units`);
  }
  return BigInt(value);
}

type Side = { ok: true; inAmount: string; outAmount: string; priceImpact: string; venues: string[] } | { ok: false; error: string };

export async function quote(
  deps: QuoteDeps,
  req: { mint: string | null; amount: string | null; payment: string | null; ip: string; network?: string | null },
): Promise<ServiceResult> {
  try {
    const mint = req.mint?.trim() ?? "";
    if (!isBase58Pubkey(mint)) throw new ApiError(400, "InvalidRequest", "mint must be a base58 account address");
    const amount = amountParam("amount", req.amount, true)!;
    const payment = amountParam("payment", req.payment, false);
    const cluster: DeployCluster = parseNetwork(req.network) === "mainnet" ? "mainnet-beta" : deps.cluster;
    if (cluster !== "mainnet-beta") {
      throw new ApiError(409, "QuotesUnavailable", "Jupiter quotes exist for mainnet tokens only");
    }

    const limit = await deps.limiter.limit(req.ip);
    if (!limit.ok) {
      return {
        status: 429,
        body: errorBody("RateLimited", `at most ${QUOTE_PER_IP_PER_MINUTE} quote requests per minute`),
        headers: retryAfter(limit.retryAfterSecs),
      };
    }

    const usdc = CLUSTER_INFO[cluster].usdcMint;
    const [sell, buy] = await Promise.all([
      side(deps, mint, usdc, amount),
      payment === null ? Promise.resolve(null) : side(deps, usdc, mint, payment),
    ]);
    return { status: 200, body: { asOf: new Date(deps.nowMs()).toISOString(), label: QUOTE_LABEL, sell, buy } };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}

/** One side; a failure is reported in place so the other side still shows. */
async function side(deps: QuoteDeps, input: string, output: string, amount: bigint): Promise<Side> {
  let q: Quote;
  try {
    q = (await deps.jupiter.quote(input, output, amount)).data;
  } catch (e) {
    (deps.logError ?? console.error)(e);
    return { ok: false, error: "no Jupiter route or quote unavailable" };
  }
  return {
    ok: true,
    inAmount: q.inAmount.toString(),
    outAmount: q.outAmount.toString(),
    // A fraction: 0.0016 means 0.16%.
    priceImpact: toDecimalString(q.priceImpact, 6),
    venues: q.venues,
  };
}
