/**
 * The evaluator: fetches what the guard pipeline needs and runs it.
 *
 * Three modes share one code path:
 *  - live: now is the wall clock; C is CoinGecko's current base or quote price.
 *  - fixture: live, but on the recorded stand-in market fixture-market.ts
 *    serves on devnet. Detected from the client's base URL, so the report
 *    says "fixture" whoever builds the client.
 *  - replay: a past minute, evaluated exactly as the live signer would have
 *    evaluated it at that minute's close (see evaluateReplay). Pool reserves,
 *    pool age inputs and the mint account are current-only: no historical
 *    source exists for them, and the replay page says so.
 *
 * This module never signs and must not import attest.ts or any signing
 * library: the replay route is built on it and holds no key (spec S13,
 * enforced by test/guards.test.ts).
 */
import type { Candle, CoinGeckoClient, TokenSnapshot } from "./coingecko";
import { type Ratio } from "./decimal";
import { ATTESTATION } from "./config";
import {
  type EvaluationMode,
  type Evaluation,
  CANDLE_SECS,
  GUARD_ENGINE,
  replayLivePrice,
  runGuards,
  selectCandidates,
  toHex,
} from "./guards";
import { HttpError, type RawResponse } from "./http";
import { poolsHashV2 } from "./pools";
import { checkMintRules, type MintCheck, type MintRuleOptions, type SolanaRpc } from "./solana";

/** Host of the fixture client's base URL (a reserved name that never resolves). */
const FIXTURE_HOST = "fixture.invalid";
export const FIXTURE_BASE_URL = `https://${FIXTURE_HOST}/api/v3`;

/** True for a URL served by the recorded fixture market rather than CoinGecko. */
function isFixtureUrl(url: string): boolean {
  try {
    return new URL(url).hostname === FIXTURE_HOST;
  } catch {
    return false;
  }
}

/** A raw upstream response kept for the attestation log (source_hashes_json). */
export interface SourceRecord {
  kind: "token" | "candles";
  /** Pool address for candle responses. */
  pool: string | null;
  url: string;
  sha256: string;
  fetchedAtMs: number;
  text: string;
}

export interface EvaluateDeps {
  coingecko: Pick<CoinGeckoClient, "token" | "candles"> & Partial<Pick<CoinGeckoClient, "tokenUrl">>;
  /** Guard 4 for a mint. Use `mintChecker` to build one from an RPC client. */
  checkMint: (mint: string) => Promise<MintCheck>;
}

export interface EvaluationResult extends Evaluation {
  sources: SourceRecord[];
  /** Guard 4 detail: the parsed mint (program, decimals, extensions) or the failure. */
  mintCheck: MintCheck;
  /** Name and symbol from CoinGecko; null when guard 4 stopped the evaluation first. */
  tokenMeta: { name: string | null; symbol: string | null } | null;
}

/** Guard 4 over RPC: reads the mint account and applies the program's token rules. */
export function mintChecker(rpc: Pick<SolanaRpc, "getAccountInfo">, opts: MintRuleOptions): EvaluateDeps["checkMint"] {
  return async (mint) => checkMintRules(mint, await rpc.getAccountInfo(mint), opts);
}

function source(kind: SourceRecord["kind"], pool: string | null, raw: RawResponse): SourceRecord {
  return { kind, pool, url: raw.url, sha256: raw.sha256, fetchedAtMs: raw.fetchedAtMs, text: raw.text };
}

/**
 * Turns an accepted method-1 evaluation into method 2 (ATTESTATION.METHOD_CANDLE_VWAP_BOUND):
 * args.poolsHash becomes poolsHashV2 over the pool-list hash, `sources` in the
 * order given (the log's order), `evaluatedAt` and GUARD_ENGINE. The report's
 * poolsHashHex becomes the signed value and poolListHashHex keeps the pool-list
 * hash. Anything not accepted is returned unchanged.
 */
export function bindProvenance<E extends Evaluation>(
  evaluation: E,
  sources: readonly Pick<SourceRecord, "kind" | "pool" | "sha256" | "fetchedAtMs">[],
  evaluatedAt: number,
): E {
  const args = evaluation.args;
  if (args === null || evaluation.report.decision !== "accepted") return evaluation;
  const bound = poolsHashV2({
    poolListHash: args.poolsHash,
    sources: sources.map(({ kind, pool, sha256, fetchedAtMs }) => ({ kind, pool, sha256, fetchedAtMs })),
    evaluatedAt,
    engine: GUARD_ENGINE,
  });
  return {
    ...evaluation,
    args: { ...args, method: ATTESTATION.METHOD_CANDLE_VWAP_BOUND, poolsHash: bound },
    report: {
      ...evaluation.report,
      poolsHashHex: toHex(bound),
      poolListHashHex: evaluation.report.poolsHashHex,
      method: ATTESTATION.METHOD_CANDLE_VWAP_BOUND,
    },
  };
}

function assertTime(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be positive unix seconds`);
}

function clientIsFixture(deps: EvaluateDeps, mint: string): boolean {
  return typeof deps.coingecko.tokenUrl === "function" && isFixtureUrl(deps.coingecko.tokenUrl(mint));
}

async function run(deps: EvaluateDeps, mint: string, now: number, replay: boolean): Promise<EvaluationResult> {
  let mode: EvaluationMode = replay ? "replay" : clientIsFixture(deps, mint) ? "fixture" : "live";

  // Step 1 first: a token that fails the program's rules costs no CoinGecko calls.
  const mintCheck = await deps.checkMint(mint);
  if (!mintCheck.ok) {
    return {
      ...runGuards({ mint, mode, now, mintCheck, token: null, candles: new Map() }),
      sources: [],
      mintCheck,
      tokenMeta: null,
    };
  }

  const sources: SourceRecord[] = [];
  const tokenRes = await deps.coingecko.token(mint);
  sources.push(source("token", null, tokenRes.source));
  const token: TokenSnapshot = tokenRes.data;
  if (!replay && isFixtureUrl(tokenRes.source.url)) mode = "fixture";

  // Candles only for candidates (at most MAX_POOLS calls), in parallel. In
  // replay, only candles that had completed by `now` are requested.
  const { candidates } = selectCandidates(token, mint, now);
  const before = replay ? now : undefined;
  const fetched = await Promise.all(
    candidates.map(async (pool) => {
      try {
        return { pool: pool.address, res: await deps.coingecko.candles(pool.address, mint, before), error: null };
      } catch (e) {
        // One malformed candle response excludes its pool; transport failures still fail the evaluation.
        if (e instanceof HttpError && e.code === "InvalidResponse") return { pool: pool.address, res: null, error: e };
        throw e;
      }
    }),
  );
  if (fetched.length > 0 && fetched.every((f) => f.error !== null)) throw fetched[0]!.error!;
  const candles = new Map<string, readonly Candle[]>();
  const candleFetchedAt = new Map<string, number>();
  const unavailable = new Set<string>();
  for (const { pool, res } of fetched) {
    if (res === null) {
      unavailable.add(pool);
      continue;
    }
    candles.set(pool, res.data);
    // When the response was received upstream (not when read from the cache): it bounds the pool's window.
    candleFetchedAt.set(pool, res.source.fetchedAtMs / 1000);
    sources.push(source("candles", pool, res.source));
  }

  let livePrices: Map<string, Ratio | null> | undefined;
  if (replay) {
    livePrices = new Map(token.pools.map((p) => [p.address, replayLivePrice(candles.get(p.address) ?? [], now)]));
  }
  const snapshotFetchedAt = mode === "live" ? Math.floor(tokenRes.source.fetchedAtMs / 1000) : undefined;

  // The signer signs method 2 only: pools_hash also commits to these exact responses, now and the engine.
  const evaluation = runGuards({ mint, mode, now, mintCheck, token, candles, unavailable, livePrices, snapshotFetchedAt, candleFetchedAt });
  return {
    ...bindProvenance(evaluation, sources, now),
    sources,
    mintCheck,
    tokenMeta: { name: token.name, symbol: token.symbol },
  };
}

/** Live evaluation at `now` (unix seconds). Fixture data is reported as mode "fixture". */
export async function evaluateLive(deps: EvaluateDeps, mint: string, now: number): Promise<EvaluationResult> {
  assertTime("now", now);
  return run(deps, mint, now, false);
}

/**
 * The moment a replay of `asOf` evaluates: the close of the minute containing
 * asOf. At that moment the minute's candle is complete, so its close is the
 * last trade a live signer could have seen, and the live window rule (the 30
 * completed minutes before it) applies unchanged. Nothing after it is read.
 */
export function replayMoment(asOf: number): number {
  return Math.floor(asOf / CANDLE_SECS) * CANDLE_SECS + CANDLE_SECS;
}

/**
 * Replays the minute containing `asOf` (unix seconds) as the live signer would
 * have seen it when that minute closed (replayMoment). The report's
 * evaluatedAt is that moment. Produces a report, never an attestation.
 */
export async function evaluateReplay(deps: EvaluateDeps, mint: string, asOf: number): Promise<EvaluationResult> {
  assertTime("asOf", asOf);
  return run(deps, mint, replayMoment(asOf), true);
}
