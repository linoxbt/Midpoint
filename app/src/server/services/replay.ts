import "server-only";

/**
 * POST /api/replay { mint, pool, asOf }: the guard engine at a past moment,
 * on a recorded market (the Pump Test). Produces a guard report, never an
 * attestation: this module and everything it imports hold no signing key and
 * no signing code (spec S13, enforced by test/replay.test.ts).
 *
 * Only recorded events can be replayed. Every response the engine needs was
 * recorded once (scripts/src/record-replay.ts), so a replay gives the same
 * answer every time and costs no CoinGecko calls. Pool reserves, pool age and
 * the mint account are current-only: no historical source exists for them.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { parseCandles } from "@midpoint/core/coingecko";
import { evaluateReplay } from "@midpoint/core/evaluate";
import { HttpError } from "@midpoint/core/http";
import { type ReplayRecording, recordedMintCheck, replayCoinGecko } from "@midpoint/core/replay";

import { ApiError, errorBody, errorResult, retryAfter, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";

export interface ReplayDeps {
  recordings: readonly ReplayRecording[];
  limiter: RateLimiter;
  logError?: (e: unknown) => void;
}

/** Per IP per minute. A replay reads only the recording. */
export const REPLAY_PER_IP_PER_MINUTE = 30;

export const CURRENT_ONLY_NOTE =
  "Pool reserves, pool age and the token's mint account are today's values: CoinGecko has no history for them. Candles and prices are historical.";

export function replayBadge(rec: ReplayRecording, asOf: number): string {
  return `HISTORICAL REPLAY: real CoinGecko data for ${rec.event.poolName ?? rec.event.pool}, ${utc(asOf)}. Not a live event.`;
}

function utc(t: number): string {
  return `${new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const REPLAY_FIELDS = new Set(["mint", "pool", "asOf"]);

/** The replay itself, shared by the route and the /replay page. */
export async function runReplay(rec: ReplayRecording, asOf: number) {
  const evaluation = await evaluateReplay(
    { coingecko: replayCoinGecko(rec), checkMint: async () => recordedMintCheck(rec) },
    rec.mint,
    asOf,
  );
  return {
    badge: replayBadge(rec, asOf),
    event: rec.event,
    guardReport: evaluation.report,
    token: {
      mint: rec.mint,
      name: evaluation.tokenMeta?.name ?? rec.event.name,
      symbol: evaluation.tokenMeta?.symbol ?? rec.event.symbol,
      rulesOk: evaluation.mintCheck.ok,
      rulesMessage: evaluation.mintCheck.ok ? null : evaluation.mintCheck.message,
    },
    sources: evaluation.sources.map((s) => ({ kind: s.kind, pool: s.pool, sha256: s.sha256 })),
    recordedFrom: rec.source,
    notes: [CURRENT_ONLY_NOTE],
  };
}

export type ReplayBody = Awaited<ReturnType<typeof runReplay>>;

/** The spike pool's recorded candles for the chart. */
export function chartCandles(rec: ReplayRecording) {
  return parseCandles(rec.chart.text);
}

/** `body` is the parsed JSON request: { mint, pool, asOf } and nothing else. */
export async function replay(deps: ReplayDeps, req: { body: unknown; ip: string }): Promise<ServiceResult> {
  try {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      throw new ApiError(400, "InvalidRequest", "the body must be a JSON object: { mint, pool, asOf }");
    }
    const b = req.body as Record<string, unknown>;
    const unknown = Object.keys(b).find((k) => !REPLAY_FIELDS.has(k));
    if (unknown !== undefined) throw new ApiError(400, "InvalidRequest", `unknown field ${JSON.stringify(unknown)}`);
    const mint = typeof b.mint === "string" ? b.mint.trim() : "";
    const pool = typeof b.pool === "string" ? b.pool.trim() : "";
    if (!isBase58Pubkey(mint)) throw new ApiError(400, "InvalidRequest", "mint must be a base58 account address");
    if (!isBase58Pubkey(pool)) throw new ApiError(400, "InvalidRequest", "pool must be a base58 account address");
    const asOf = b.asOf;
    if (typeof asOf !== "number" || !Number.isSafeInteger(asOf) || asOf <= 0) {
      throw new ApiError(400, "InvalidRequest", "asOf must be unix seconds");
    }

    const limit = await deps.limiter.limit(req.ip);
    if (!limit.ok) {
      return {
        status: 429,
        body: errorBody("RateLimited", `at most ${REPLAY_PER_IP_PER_MINUTE} replays per minute`),
        headers: retryAfter(limit.retryAfterSecs),
      };
    }

    const rec = deps.recordings.find((r) => r.mint === mint && r.event.pool === pool);
    if (!rec) throw new ApiError(404, "NoRecording", "no recorded market for this token and pool");
    try {
      return { status: 200, body: await runReplay(rec, asOf) };
    } catch (e) {
      // The recording answers only the URLs it holds: another asOf asks for candles it lacks.
      if (e instanceof HttpError && e.code === "UpstreamStatus") {
        const times = [rec.event.calmAt, rec.event.spikeAt].join(" and ");
        throw new ApiError(404, "NoRecording", `this market is recorded for asOf ${times} only`);
      }
      throw e;
    }
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}
