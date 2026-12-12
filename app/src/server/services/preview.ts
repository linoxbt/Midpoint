/**
 * GET /api/preview?mint=: runs every guard for a mint without signing. Feeds
 * the seller form (token check and reference price) and the buyer's live
 * preview. A rejected evaluation is still a 200: the report is the answer.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { type EvaluateDeps, evaluateLive } from "@midpoint/core/evaluate";
import { FIXTURE_LABEL, FIXTURE_MARKET } from "@midpoint/core/fixture-market";

import { ApiError, errorBody, errorResult, retryAfter, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";

export interface PreviewDeps {
  mode: "live" | "fixture";
  evaluator: EvaluateDeps;
  limiter: RateLimiter;
  nowSecs: () => number;
  logError?: (e: unknown) => void;
}

/** Per IP per minute. Each preview can cost 1 + MAX_POOLS CoinGecko calls (cached 15 s per URL). */
export const PREVIEW_PER_IP_PER_MINUTE = 30;

export async function preview(deps: PreviewDeps, req: { mint: string | null; ip: string }): Promise<ServiceResult> {
  try {
    const mint = req.mint?.trim() ?? "";
    if (!isBase58Pubkey(mint)) throw new ApiError(400, "InvalidRequest", "mint must be a base58 account address");

    const limit = await deps.limiter.limit(`preview:${req.ip}`);
    if (!limit.ok) {
      return {
        status: 429,
        body: errorBody("RateLimited", `at most ${PREVIEW_PER_IP_PER_MINUTE} previews per minute`),
        headers: retryAfter(limit.retryAfterSecs),
      };
    }

    const now = deps.mode === "fixture" ? FIXTURE_MARKET.now : deps.nowSecs();
    const evaluation = await evaluateLive(deps.evaluator, mint, now);
    const check = evaluation.mintCheck;
    const info = check.mint;
    // In fixture mode CoinGecko's name is the recorded market's (BONK), not this token's.
    const meta = deps.mode === "fixture" ? null : evaluation.tokenMeta;
    return {
      status: 200,
      body: {
        guardReport: evaluation.report,
        token: {
          mint,
          name: meta?.name ?? null,
          symbol: meta?.symbol ?? null,
          program: info?.program ?? null,
          decimals: info?.decimals ?? null,
          supply: info?.supply ?? null,
          mintAuthority: info?.mintAuthority ?? null,
          freezeAuthority: info?.freezeAuthority ?? null,
          extensions: info?.extensions ?? [],
          rulesOk: check.ok,
          rulesCode: check.ok ? null : check.code,
          rulesMessage: check.ok ? null : check.message,
        },
        ...(deps.mode === "fixture" ? { simulated: true, notice: FIXTURE_LABEL } : { simulated: false }),
      },
    };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}
