import "server-only";

/**
 * GET /api/preview?mint=: runs every guard for a mint without signing. Feeds
 * the seller form (token check and reference price) and the buyer's live
 * preview. A rejected evaluation is still a 200: the report is the answer.
 *
 * GET /api/preview?mint=&network=mainnet: the same for a MAINNET token, live:
 * real CoinGecko data (counted against the preview share of the CoinGecko
 * budget) and the token rules read over a mainnet RPC, whatever cluster this
 * deployment signs for. Never signed and never written to the attestation
 * log; its own lower per-IP limit; 503 LiveUnavailable when no CoinGecko
 * key is configured. Any other `network` is a 400.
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
  /** Per-process cache of answers per mint; defaults to the shared one. */
  cache?: PreviewCache;
  /** The live mainnet path (network=mainnet); null when it is not configured. */
  live?: LivePreviewDeps | null;
}

export interface LivePreviewDeps {
  /** Real CoinGecko (preview budget) and token rules over a mainnet RPC. */
  evaluator: EvaluateDeps;
  /** Per IP: LIVE_PREVIEW_PER_IP_PER_MINUTE. */
  limiter: RateLimiter;
  cache?: PreviewCache;
}

/** Per IP per minute for network=mainnet live previews. */
export const LIVE_PREVIEW_PER_IP_PER_MINUTE = 10;

/** How long one mint's preview is served from cache. */
export const PREVIEW_CACHE_MS = 20_000;
const PREVIEW_CACHE_MAX = 500;

interface CachedPreview {
  at: number;
  body: Promise<Record<string, unknown>>;
}

/**
 * One evaluation per mint per PREVIEW_CACHE_MS on this instance, shared by
 * concurrent callers (spec S8): a page of buyers watching one deal costs the
 * CoinGecko budget once, not once per viewer. Failures are not cached.
 */
export class PreviewCache {
  private readonly entries = new Map<string, CachedPreview>();
  constructor(
    private readonly ttlMs = PREVIEW_CACHE_MS,
    private readonly max = PREVIEW_CACHE_MAX,
    private readonly nowMs: () => number = Date.now,
  ) {}

  get(mint: string, load: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const now = this.nowMs();
    const hit = this.entries.get(mint);
    if (hit && now - hit.at < this.ttlMs) return hit.body;
    if (hit) this.entries.delete(mint);
    if (this.entries.size >= this.max) this.evict(now);
    const body = load();
    const entry = { at: now, body };
    this.entries.set(mint, entry);
    body.catch(() => {
      if (this.entries.get(mint) === entry) this.entries.delete(mint);
    });
    return body;
  }

  clear(): void {
    this.entries.clear();
  }

  private evict(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.at >= this.ttlMs) this.entries.delete(key);
    }
    // Still full of fresh entries: drop the oldest (Map keeps insertion order).
    while (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }
}

const sharedCache = new PreviewCache();
const sharedLiveCache = new PreviewCache();

/** The `network` query parameter: absent (this deployment's cluster) or "mainnet". */
export function parseNetwork(raw: string | null | undefined): "mainnet" | null {
  const v = raw?.trim() ?? "";
  if (v === "") return null;
  if (v === "mainnet") return "mainnet";
  throw new ApiError(400, "InvalidRequest", 'network must be "mainnet" or absent');
}

/** Per IP per minute. Each preview can cost 1 + MAX_POOLS CoinGecko calls (cached 15 s per URL). */
export const PREVIEW_PER_IP_PER_MINUTE = 30;

export async function preview(
  deps: PreviewDeps,
  req: { mint: string | null; ip: string; network?: string | null },
): Promise<ServiceResult> {
  try {
    const mint = req.mint?.trim() ?? "";
    if (!isBase58Pubkey(mint)) throw new ApiError(400, "InvalidRequest", "mint must be a base58 account address");
    if (parseNetwork(req.network) === "mainnet") return await livePreview(deps, mint, req.ip);

    const limit = await deps.limiter.limit(req.ip);
    if (!limit.ok) {
      return {
        status: 429,
        body: errorBody("RateLimited", `at most ${PREVIEW_PER_IP_PER_MINUTE} previews per minute`),
        headers: retryAfter(limit.retryAfterSecs),
      };
    }

    const body = await (deps.cache ?? sharedCache).get(mint, () => evaluatePreview(deps, mint));
    return { status: 200, body };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}

async function livePreview(deps: PreviewDeps, mint: string, ip: string): Promise<ServiceResult> {
  const live = deps.live;
  if (!live) {
    throw new ApiError(503, "LiveUnavailable", "live mainnet previews are not configured on this server (no market data key)");
  }
  const limit = await live.limiter.limit(`live:${ip}`);
  if (!limit.ok) {
    return {
      status: 429,
      body: errorBody("RateLimited", `at most ${LIVE_PREVIEW_PER_IP_PER_MINUTE} live mainnet previews per minute`),
      headers: retryAfter(limit.retryAfterSecs),
    };
  }
  const body = await (live.cache ?? sharedLiveCache).get(mint, async () => ({
    ...(await evaluatePreview({ mode: "live", evaluator: live.evaluator, nowSecs: deps.nowSecs }, mint)),
    network: "mainnet",
  }));
  return { status: 200, body };
}

async function evaluatePreview(
  deps: Pick<PreviewDeps, "mode" | "evaluator" | "nowSecs">,
  mint: string,
): Promise<Record<string, unknown>> {
  const now = deps.mode === "fixture" ? FIXTURE_MARKET.now : deps.nowSecs();
  const evaluation = await evaluateLive(deps.evaluator, mint, now);
  const check = evaluation.mintCheck;
  const info = check.mint;
  // In fixture mode CoinGecko's name is the recorded market's (BONK), not this token's.
  const meta = deps.mode === "fixture" ? null : evaluation.tokenMeta;
  return {
    mode: deps.mode,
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
  };
}
