/**
 * The evaluator: fetches what the guard pipeline needs and runs it.
 *
 * Two modes share one code path:
 *  - live: now is the wall clock; C is CoinGecko's current base or quote price.
 *  - replay: now is a past asOf; candles come from before_timestamp, and C is
 *    the close of the candle containing asOf (see replayLivePrice). Pool
 *    reserves, pool age inputs and the mint account are current-only: no
 *    historical source exists for them, and the replay page says so.
 *
 * This module never signs and must not import attest.ts or any signing
 * library: the replay route is built on it and holds no key (spec S13,
 * enforced by test/evaluate.test.ts).
 */
import type { Candle, CoinGeckoClient, TokenSnapshot } from "./coingecko";
import { type Ratio } from "./decimal";
import { type Evaluation, CANDLE_SECS, replayLivePrice, runGuards, selectCandidates } from "./guards";
import type { RawResponse } from "./http";
import { checkMintRules, type MintCheck, type MintRuleOptions, type SolanaRpc } from "./solana";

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
  coingecko: Pick<CoinGeckoClient, "token" | "candles">;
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

function assertTime(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be positive unix seconds`);
}

async function run(
  deps: EvaluateDeps,
  mint: string,
  now: number,
  mode: "live" | "replay",
): Promise<EvaluationResult> {
  assertTime(mode === "live" ? "now" : "asOf", now);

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

  // Candles only for candidates (at most MAX_POOLS calls), in parallel.
  const { candidates } = selectCandidates(token, mint, now);
  // In replay, ask for candles before the end of asOf's minute so its candle is included.
  const before = mode === "replay" ? Math.floor(now / CANDLE_SECS) * CANDLE_SECS + CANDLE_SECS : undefined;
  const fetched = await Promise.all(
    candidates.map(async (pool) => ({ pool: pool.address, res: await deps.coingecko.candles(pool.address, mint, before) })),
  );
  const candles = new Map<string, readonly Candle[]>();
  for (const { pool, res } of fetched) {
    candles.set(pool, res.data);
    sources.push(source("candles", pool, res.source));
  }

  let livePrices: Map<string, Ratio | null> | undefined;
  if (mode === "replay") {
    livePrices = new Map(token.pools.map((p) => [p.address, replayLivePrice(candles.get(p.address) ?? [], now)]));
  }

  return {
    ...runGuards({ mint, mode, now, mintCheck, token, candles, livePrices }),
    sources,
    mintCheck,
    tokenMeta: { name: token.name, symbol: token.symbol },
  };
}

/** Live evaluation at `now` (unix seconds). */
export function evaluateLive(deps: EvaluateDeps, mint: string, now: number): Promise<EvaluationResult> {
  return run(deps, mint, now, "live");
}

/** Replay at a past `asOf` (unix seconds). Produces a report, never an attestation. */
export function evaluateReplay(deps: EvaluateDeps, mint: string, asOf: number): Promise<EvaluationResult> {
  return run(deps, mint, asOf, "replay");
}
