/**
 * The guard pipeline: pure functions from upstream data to a decision.
 *
 * Nothing here performs I/O, reads a clock or signs. The evaluator
 * (evaluate.ts) fetches the inputs; attest.ts signs an accepted result. Every
 * step follows the spec's "Guard pipeline" section, in its order:
 *
 *  1. Guard 4, token rules (mint account, checked by solana.ts), and the
 *     mint's on-chain decimals must equal CoinGecko's (which must be given).
 *  2. Candidates: the mint is base or quote, the pool's other token is a
 *     trusted quote asset (config.ts TRUSTED_QUOTE_MINTS), the pool address
 *     is a valid Solana address, reserve >= $10k, age >= 30 min; at most 5,
 *     picked alternately by reserve and by 24-hour volume.
 *  3. Per-pool estimate from the completed, minute-aligned 1-minute candles
 *     in [end - 1800, end), end = min(now, candles fetched at - 5 s) rounded
 *     down to the minute; at least 5 candles with volume above zero. The data
 *     must be fresh: some candidate's newest completed candle ended under 3
 *     minutes before now, and a pool whose own newest candle is older counts
 *     as excluded in guard 2.
 *  4. R = sum(typical x w) / sum(w), typical = (high + low + close) / 3,
 *     w = min(volume, 3 x the window's median candle volume).
 *  5. Guard 2: exclude a pool whose live price is more than 8% from R; reject
 *     when excluded pools held more than 50% of the step-3 reserves.
 *  6. Guard 1: remaining reserves must total at least $50k.
 *  7. Guard 3: with 2+ pools, (max R - min R) / min R must not exceed 15%.
 *  8. P = sum(R x w) / sum(w), w = the pool's reserve, capped with 3+ pools at
 *     10 x the median reserve of the other used pools; flags bit 0 with one pool.
 *
 * P is a volume-weighted candle-price estimate. It is not a trade-level VWAP:
 * CoinGecko supplies 1-minute OHLCV candles, not individual trades.
 *
 * All arithmetic is exact (decimal.ts). Thresholds compare strictly: a pool
 * exactly 8% away stays, a spread of exactly 15% passes.
 */
import type { Candle, PoolSnapshot, TokenSnapshot } from "./coingecko";
import { isBase58Pubkey } from "./base58";
import { CoinGeckoResponseError } from "./coingecko";
import { ATTESTATION, GUARDS, TRUSTED_QUOTE_MINTS } from "./config";
import {
  abs,
  add,
  cmp,
  div,
  floorScaled,
  fromInt,
  gt,
  isPositive,
  lt,
  max,
  min,
  mul,
  parseDecimal,
  type Ratio,
  sub,
  sum,
  toDecimalString,
  ZERO,
} from "./decimal";
import { FLAG_SINGLE_POOL } from "./message";
import { MAX_PRICE_E18, WINDOW_SECS } from "./onchain";
import { type PoolEntry, poolsHash } from "./pools";
import type { MintCheck, MintRuleCode } from "./solana";

/** Seconds per candle (the pipeline uses 1-minute candles only). */
export const CANDLE_SECS = 60;
/**
 * Sanity bound on one pool's reserve. Larger values are bad upstream data (no
 * Solana pool holds a trillion dollars) and would overflow the u64 cent
 * fields of the message once summed.
 */
export const MAX_POOL_RESERVE_USD = 1_000_000_000_000;
/**
 * Step 4: a candle's weight in R is its USD volume, capped at this multiple
 * of the median volume of the window's traded candles.
 *
 * Why a cap, and why the median: R is volume-weighted, so a pumper's own
 * volume in the spike minute pulls R toward the pumped price and shrinks the
 * gap guard 2 measures (on the Pump Test pool, an uncapped R that includes
 * the spike minute cuts the gap from 210.6% to 53.4%). Capping at a share of
 * the window total would not help, because the attacker's volume raises the
 * total too; the median does not move unless the attacker trades in more than
 * half of the window's minutes, which is the sustained 30-minute
 * manipulation the README already lists as out of reach of any candle guard.
 * With the cap, one minute carries at most 3 medians of weight against the
 * other minutes' volume, so moving R by x% through one minute takes moving
 * its price by several times x%, which guard 2 then sees.
 *
 * The cost is responsiveness: a genuine repricing on heavy volume enters R
 * more slowly, so for a few minutes guard 2 is more likely to refuse. That
 * errs towards not signing, never towards a wrong price. 3 keeps every
 * recorded honest market unchanged in outcome (fixtures/bonk-market and the
 * Pump Test's calm run).
 */
export const MAX_CANDLE_WEIGHT_MEDIANS = 3;
/**
 * Freshness (step 3): refuse when the newest completed candle of every
 * candidate pool ended more than this long before the window end. Catches a
 * stalled upstream feed; a token nobody has traded for this long is refused
 * as well, which errs towards not signing.
 */
export const MAX_CANDLE_AGE_SECS = 180;
/** Freshness, live only: the token snapshot (pool reserves and live prices) must be under this old. */
export const MAX_SNAPSHOT_AGE_SECS = 60;
/** Freshness, live only: a snapshot may be timestamped at most this far after the evaluation (clock skew). */
export const MAX_SNAPSHOT_FUTURE_SKEW_SECS = 5;
/**
 * Step 3, engine 3: a candle response fetched at time f only proves candles
 * that had completed by f - CANDLE_FETCH_LAG_SECS. The window of each pool
 * ends at floor(min(now, f - lag) / 60) x 60, so a response served from the
 * 15-second cache, or fetched in the first seconds of a minute, never passes
 * off a minute that was still trading when it was fetched as complete. The
 * margin covers CoinGecko's own aggregation delay; 5 s costs at most one
 * minute of recency in the first 5 s of each minute.
 */
export const CANDLE_FETCH_LAG_SECS = 5;
/**
 * Step 8, engine 3, defence in depth behind TRUSTED_QUOTE_MINTS: with 3 or
 * more used pools, a pool's weight in P is capped at this multiple of the
 * median reserve of the other used pools, so one pool whose reported reserve
 * is out of line with the rest cannot set P alone. Guard 1 and the signed
 * liquidity still use the reported reserves.
 */
export const MAX_POOL_WEIGHT_MEDIANS = 10;

/**
 * Guard engine version, recorded in every report so a logged decision can be
 * recomputed with the rules it was made under. 1: the window ended at `now`,
 * candle weights were uncapped and candidates ranked by reserve only, without
 * the decimals and freshness checks. 2: completed minutes, capped weights,
 * two rankings, decimals and freshness checks. 3: the current rules: trusted
 * quote assets only, valid pool addresses, minute-aligned candles, the window
 * bounded by the candle fetch time, per-pool freshness measured from now,
 * strict snapshot age with a future-skew bound, CoinGecko decimals required,
 * and the pool weight cap in P. The verifier derives the engine from the
 * signed message (settlement.ts), never from the log.
 */
export const GUARD_ENGINE = 3;
export type GuardEngine = 1 | 2 | 3;

/** The end of the estimate window for an evaluation at `now`: the start of the current, unfinished minute. */
function windowEndFor(now: number, engine: GuardEngine = GUARD_ENGINE): number {
  return engine === 1 ? now : Math.floor(now / CANDLE_SECS) * CANDLE_SECS;
}

/**
 * The end of one pool's window. Engine 3 also bounds it by when that pool's
 * candle response was fetched (`fetchedAt`, unix seconds, possibly
 * fractional): end = floor(min(now, fetchedAt - CANDLE_FETCH_LAG_SECS) / 60) x 60.
 * Without a fetch time (or under older engines) it is windowEndFor(now).
 */
export function poolWindowEnd(now: number, fetchedAt: number | undefined, engine: GuardEngine = GUARD_ENGINE): number {
  if (engine < 3 || fetchedAt === undefined) return windowEndFor(now, engine);
  return Math.floor(Math.min(now, fetchedAt - CANDLE_FETCH_LAG_SECS) / CANDLE_SECS) * CANDLE_SECS;
}

const TRUSTED_QUOTES = new Set(TRUSTED_QUOTE_MINTS);

const T = {
  minReserve: fromInt(GUARDS.MIN_POOL_RESERVE_USD),
  maxReserve: fromInt(MAX_POOL_RESERVE_USD),
  minLiquidity: fromInt(GUARDS.MIN_TOTAL_LIQUIDITY_USD),
  maxDeviation: parseDecimal(GUARDS.MAX_POOL_DEVIATION),
  maxExcludedShare: parseDecimal(GUARDS.MAX_EXCLUDED_RESERVE_SHARE),
  maxSpread: parseDecimal(GUARDS.MAX_CROSS_POOL_SPREAD),
  three: fromInt(3),
};

// ---------------------------------------------------------------------------
// Report types (JSON-safe: big numbers are decimal strings)
// ---------------------------------------------------------------------------

/** Why a pool did not count. Ineligible reasons come first, then guard 2 exclusions. */
export type PoolReason =
  | "token_not_in_pool"
  /** Engine 3: the pool address is not a 32-byte base58 Solana address. */
  | "invalid_address"
  /** Engine 3: the pool's other token is not in TRUSTED_QUOTE_MINTS, so its reported reserve and volume prove nothing. */
  | "untrusted_quote"
  | "missing_reserve"
  | "reserve_below_min"
  | "reserve_out_of_range"
  | "missing_created_at"
  | "too_young"
  | "beyond_pool_cap"
  | "too_few_candles"
  | "zero_estimate"
  | "candles_unavailable"
  | "no_live_price"
  /** Engine 3: the pool's newest completed candle ended 3 minutes or more before now; counts as excluded in guard 2. */
  | "stale_candles"
  | "deviation";

export type PoolStatus = "used" | "ineligible" | "excluded";

export interface PoolReport {
  address: string;
  name: string | null;
  dex: string | null;
  /** Which side of the pool the token is on. */
  side: "base" | "quote" | null;
  reserveUsd: string | null;
  createdAt: number | null;
  /** Live price C for the token's side; in replay, the close of the candle containing asOf. */
  liveUsd: string | null;
  /** Volume-weighted candle-price estimate R. */
  estimateUsd: string | null;
  estimateUsdE18: string | null;
  /** Candles with volume above zero inside the window. */
  candleCount: number;
  /** Engine 3: the end of this pool's window (bounded by its candle fetch time); absent before. */
  windowEnd?: number;
  /** |C - R| / R, when both exist. */
  deviation: string | null;
  status: PoolStatus;
  reason: PoolReason | null;
}

export type RejectReason =
  | "guard4_token_rules"
  | "decimals_mismatch"
  | "stale_data"
  | "guard2_excluded_share"
  | "guard1_liquidity"
  | "guard3_spread"
  | "price_out_of_range";

/** live: CoinGecko now. fixture: the recorded devnet stand-in market. replay: a past minute, never signed. */
export type EvaluationMode = "live" | "fixture" | "replay";

export type GuardStatus = "pass" | "fail" | "skipped";

export interface GuardResult {
  status: GuardStatus;
  detail: string;
}

export interface GuardReport {
  mint: string;
  mode: EvaluationMode;
  /** The `now` of the evaluation: wall clock when live; in replay, the close of the replayed minute. */
  evaluatedAt: number;
  windowStart: number;
  windowEnd: number;
  decision: "accepted" | "rejected";
  reason: RejectReason | null;
  /** Guard 4 failures carry the program's error name. */
  code: MintRuleCode | null;
  message: string;
  guards: {
    guard1Liquidity: GuardResult;
    guard2Deviation: GuardResult;
    guard3Agreement: GuardResult;
    guard4TokenRules: GuardResult;
    /** Upstream data freshness. Absent in reports logged before it existed. */
    dataFreshness?: GuardResult;
  };
  pools: PoolReport[];
  /** The volume-weighted candle-price estimate P, accepted results only. */
  priceUsd: string | null;
  priceUsdE18: string | null;
  liquidityUsdCents: string | null;
  poolCount: number;
  flags: number;
  /**
   * The signed pools_hash. For method 2 (evaluate.ts) the provenance-bound
   * hash (pools.ts poolsHashV2), and poolListHashHex holds the pool-list hash
   * it is built on; for method 1 the pool-list hash itself.
   */
  poolsHashHex: string | null;
  /** Method 2 only: the method-1 hash over the pool list that poolsHashHex is built on. */
  poolListHashHex?: string | null;
  /** The attestation method of args, when accepted (absent in older reports). */
  method?: number;
  /** "Cross-pool verification unavailable: one qualifying pool." when flags bit 0 is set. */
  notes: string[];
  thresholds: typeof GUARDS;
  /** GUARD_ENGINE when the report was made; absent in reports from engine 1. */
  engine?: number;
}

/** Attestation fields fixed by the evaluation; issued_at and expires_at are added when signing. */
export type EvaluatedArgs = {
  priceUsdE18: bigint;
  liquidityUsdCents: bigint;
  poolCount: number;
  poolsHash: Uint8Array;
  method: number;
  flags: number;
  windowSecs: number;
};

export interface Evaluation {
  report: GuardReport;
  /** Present only when the decision is "accepted". */
  args: EvaluatedArgs | null;
  /** The pools bound into poolsHash, accepted results only. */
  poolEntries: PoolEntry[];
}

export const SINGLE_POOL_NOTE = "Cross-pool verification unavailable: one qualifying pool.";

// ---------------------------------------------------------------------------
// Step 2: candidates
// ---------------------------------------------------------------------------

interface WorkingPool {
  snapshot: PoolSnapshot;
  side: "base" | "quote" | null;
  live: Ratio | null;
  estimate: Ratio | null;
  estimateE18: bigint | null;
  candleCount: number;
  windowEnd?: number;
  deviation: Ratio | null;
  status: PoolStatus;
  reason: PoolReason | null;
}

function sideOf(pool: PoolSnapshot, mint: string): "base" | "quote" | null {
  if (pool.baseMint === mint) return "base";
  if (pool.quoteMint === mint) return "quote";
  return null;
}

function working(snapshot: PoolSnapshot, mint: string): WorkingPool {
  const side = sideOf(snapshot, mint);
  return {
    snapshot,
    side,
    live: side === "base" ? snapshot.baseTokenPriceUsd : side === "quote" ? snapshot.quoteTokenPriceUsd : null,
    estimate: null,
    estimateE18: null,
    candleCount: 0,
    deviation: null,
    status: "ineligible",
    reason: null,
  };
}

/** The pool's other token: the side that is not the traded mint. */
function otherMint(pool: PoolSnapshot, side: "base" | "quote"): string {
  return side === "base" ? pool.quoteMint : pool.baseMint;
}

function eligibility(pool: PoolSnapshot, side: WorkingPool["side"], now: number, engine: GuardEngine): PoolReason | null {
  if (side === null) return "token_not_in_pool";
  if (engine >= 3) {
    if (!isBase58Pubkey(pool.address)) return "invalid_address";
    if (!TRUSTED_QUOTES.has(otherMint(pool, side))) return "untrusted_quote";
  }
  if (pool.reserveUsd === null) return "missing_reserve";
  if (lt(pool.reserveUsd, T.minReserve)) return "reserve_below_min";
  if (gt(pool.reserveUsd, T.maxReserve)) return "reserve_out_of_range";
  if (pool.createdAt === null) return "missing_created_at";
  if (now - pool.createdAt < GUARDS.MIN_POOL_AGE_SECS) return "too_young";
  return null;
}

export interface CandidateSelection {
  /** Pools to fetch candles for: eligible, at most MAX_POOLS, picked alternately by reserve and by 24-hour volume. */
  candidates: PoolSnapshot[];
  /** Every pool CoinGecko returned, with its reason when not a candidate. */
  all: { pool: PoolSnapshot; reason: PoolReason | null }[];
}

/**
 * Step 2. The candidate cap exists for the API budget (one candle call per
 * pool). Ranking by reserve alone let anyone push the real pools out of the
 * top five with pools whose reserve_in_usd is inflated (a pool against a
 * token whose own price they control). Candidates are therefore taken
 * alternately from two rankings, reserve and CoinGecko's 24-hour USD volume
 * (volume_usd.h24): to keep a real pool out, an attacker must beat it on both
 * at once, and a real pool that makes the set is cross-checked against the
 * others by guard 3. Ties keep CoinGecko's order (stable sorts), so the same
 * snapshot always yields the same candidates. Duplicate pool entries are
 * dropped after the first.
 *
 * Engine 3 first drops pools paired against an untrusted quote token (see
 * TRUSTED_QUOTE_MINTS): with an attacker-priced quote token, both rankings
 * are the attacker's to set.
 */
export function selectCandidates(token: TokenSnapshot, mint: string, now: number, engine: GuardEngine = GUARD_ENGINE): CandidateSelection {
  const seen = new Set<string>();
  const all: CandidateSelection["all"] = [];
  for (const pool of token.pools) {
    if (seen.has(pool.address)) continue;
    seen.add(pool.address);
    all.push({ pool, reason: eligibility(pool, sideOf(pool, mint), now, engine) });
  }
  const eligible = all.filter((e) => e.reason === null);
  const byReserve = [...eligible].sort((x, y) => -cmp(x.pool.reserveUsd ?? ZERO, y.pool.reserveUsd ?? ZERO));
  const byVolume = engine === 1 ? byReserve : [...eligible].sort((x, y) => -cmp(volume24h(x.pool), volume24h(y.pool)));
  const picked = new Set<(typeof eligible)[number]>();
  for (let i = 0; i < eligible.length && picked.size < GUARDS.MAX_POOLS; i++) {
    for (const ranking of [byReserve, byVolume]) {
      const next = ranking.find((e) => !picked.has(e));
      if (next && picked.size < GUARDS.MAX_POOLS) picked.add(next);
    }
  }
  for (const e of eligible) if (!picked.has(e)) e.reason = "beyond_pool_cap";
  return { candidates: [...picked].map((e) => e.pool), all };
}

function volume24h(pool: PoolSnapshot): Ratio {
  return pool.volumeUsd.h24 ?? ZERO;
}

// ---------------------------------------------------------------------------
// Steps 3 and 4: per-pool estimate
// ---------------------------------------------------------------------------

export interface PoolEstimate {
  /** R, or null when fewer than MIN_CANDLES traded candles fall in the window. */
  estimate: Ratio | null;
  /** Traded candles (volume > 0, positive prices) inside the window. */
  candleCount: number;
  /** Candles whose weight was capped at MAX_CANDLE_WEIGHT_MEDIANS x the median volume. */
  cappedCount: number;
  /** End (timestamp + 60) of the newest candle in the window, or null when there is none. */
  lastCandleEnd: number | null;
  /** The end of the window used (poolWindowEnd). */
  windowEnd: number;
}

/**
 * The candles used for the estimate: completed minutes only, in
 * [end - WINDOW_SECS, end) with end = poolWindowEnd(...), traded, one per
 * minute. The minute still in progress never counts: its volume is partial
 * and, during a pump, mostly the pumper's own. Engine 3 also drops candles
 * whose timestamp is not on a minute boundary: a 1-minute candle starts on
 * one, and misaligned rows would otherwise each count as a minute.
 */
function windowCandles(candles: readonly Candle[], end: number, engine: GuardEngine = GUARD_ENGINE): Candle[] {
  const start = end - GUARDS.WINDOW_SECS;
  const byMinute = new Map<number, Candle>();
  for (const c of candles) {
    if (engine >= 3 && c.timestamp % CANDLE_SECS !== 0) continue;
    if (c.timestamp < start || (engine === 1 ? c.timestamp >= end : c.timestamp + CANDLE_SECS > end)) continue;
    if (!isPositive(c.volume) || !isPositive(c.high) || !isPositive(c.low) || !isPositive(c.close)) continue;
    if (!byMinute.has(c.timestamp)) byMinute.set(c.timestamp, c);
  }
  return [...byMinute.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** The median of non-empty values; the mean of the two middle values when the count is even. */
export function median(values: readonly Ratio[]): Ratio {
  if (values.length === 0) throw new RangeError("median of no values");
  const sorted = [...values].sort(cmp);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : div(add(sorted[mid - 1]!, sorted[mid]!), fromInt(2));
}

/**
 * Steps 3 and 4: R = sum(typical x w) / sum(w) over the window, w = min(volume, cap).
 * `fetchedAt` is when the candle response was fetched (unix seconds); engine 3 bounds the window by it.
 */
export function estimatePool(
  candles: readonly Candle[],
  now: number,
  engine: GuardEngine = GUARD_ENGINE,
  fetchedAt?: number,
): PoolEstimate {
  const windowEnd = poolWindowEnd(now, fetchedAt, engine);
  const used = windowCandles(candles, windowEnd, engine);
  const lastCandleEnd = used.length === 0 ? null : used[used.length - 1]!.timestamp + CANDLE_SECS;
  if (used.length < GUARDS.MIN_CANDLES) return { estimate: null, candleCount: used.length, cappedCount: 0, lastCandleEnd, windowEnd };
  const cap = mul(median(used.map((c) => c.volume)), fromInt(MAX_CANDLE_WEIGHT_MEDIANS));
  let weighted = ZERO;
  let total = ZERO;
  let cappedCount = 0;
  for (const c of used) {
    const typical = div(add(add(c.high, c.low), c.close), T.three);
    const weight = engine !== 1 && gt(c.volume, cap) ? cap : c.volume;
    if (weight !== c.volume) cappedCount++;
    weighted = add(weighted, mul(typical, weight));
    total = add(total, weight);
  }
  return { estimate: div(weighted, total), candleCount: used.length, cappedCount, lastCandleEnd, windowEnd };
}

/**
 * Replay: the moment a replay evaluates is the close of the replayed minute
 * (see evaluate.ts), and the live price C at that moment is the close of the
 * newest traded candle that had completed by then: the last trade a live
 * signer could have seen. Candles older than the window do not count.
 */
export function replayLivePrice(candles: readonly Candle[], at: number): Ratio | null {
  const end = windowEndFor(at);
  let best: Candle | null = null;
  for (const c of candles) {
    if (c.timestamp + CANDLE_SECS > end || c.timestamp < end - GUARDS.WINDOW_SECS) continue;
    if (!isPositive(c.close) || !isPositive(c.volume)) continue;
    if (best === null || c.timestamp > best.timestamp) best = c;
  }
  return best?.close ?? null;
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

export interface GuardInput {
  mint: string;
  mode: EvaluationMode;
  /** Unix seconds: wall clock when live, the close of the replayed minute in replay. */
  now: number;
  /** Guard 4 result from checkMintRules. */
  mintCheck: MintCheck;
  /** Absent when guard 4 failed (the evaluator stops before CoinGecko). */
  token: TokenSnapshot | null;
  /** Candles per candidate pool address. A candidate with no entry has no candles. */
  candles: ReadonlyMap<string, readonly Candle[]>;
  /**
   * Candidates whose candle response could not be fetched or parsed. They are
   * excluded, and their reserves count as excluded in guard 2.
   */
  unavailable?: ReadonlySet<string>;
  /** Replay only: C per pool, replacing the snapshot's live prices. */
  livePrices?: ReadonlyMap<string, Ratio | null>;
  /** Live only: when the token snapshot was fetched (unix seconds). */
  snapshotFetchedAt?: number;
  /**
   * When each candidate's candle response was fetched (unix seconds, may be
   * fractional), by pool address. Engine 3 ends that pool's window no later
   * than this minus CANDLE_FETCH_LAG_SECS. A pool without an entry uses `now`.
   */
  candleFetchedAt?: ReadonlyMap<string, number>;
  /** Rules to apply; GUARD_ENGINE unless recomputing a decision logged under older rules. */
  engine?: GuardEngine;
}

const fmt = (r: Ratio | null, digits = 18): string | null => (r === null ? null : toDecimalString(r, digits));
const pct = (r: Ratio): string => `${toDecimalString(mul(r, fromInt(100)), 4)}%`;

/** US dollars for report text: thousands separators, cents only when there are any ("$240,278.09", "$50,000"). */
function formatUsd(r: Ratio): string {
  const text = toDecimalString(r, 2);
  const negative = text.startsWith("-");
  const [whole = "0", frac] = (negative ? text.slice(1) : text).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cents = frac === undefined ? "" : `.${frac.padEnd(2, "0")}`;
  return `${negative ? "-" : ""}$${grouped}${cents}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Runs steps 1 to 8 over already-fetched data. Deterministic for a given input. */
export function runGuards(input: GuardInput): Evaluation {
  const { mint, now } = input;
  const engine: GuardEngine = input.engine ?? GUARD_ENGINE;
  const windowEnd = windowEndFor(now, engine);
  const skipped: GuardResult = { status: "skipped", detail: "not reached" };
  const guards: GuardReport["guards"] = {
    guard1Liquidity: skipped,
    guard2Deviation: skipped,
    guard3Agreement: skipped,
    guard4TokenRules: skipped,
    dataFreshness: skipped,
  };
  let pools: WorkingPool[] = [];

  const finish = (
    decision: GuardReport["decision"],
    reason: RejectReason | null,
    message: string,
    extra: Partial<GuardReport> = {},
    args: EvaluatedArgs | null = null,
    poolEntries: PoolEntry[] = [],
  ): Evaluation => ({
    report: {
      mint,
      mode: input.mode,
      evaluatedAt: now,
      windowStart: windowEnd - GUARDS.WINDOW_SECS,
      windowEnd,
      decision,
      reason,
      code: null,
      message,
      guards,
      pools: pools.map(toPoolReport),
      priceUsd: null,
      priceUsdE18: null,
      liquidityUsdCents: null,
      poolCount: 0,
      flags: 0,
      poolsHashHex: null,
      notes: [],
      thresholds: GUARDS,
      ...(engine === 1 ? {} : { engine }),
      ...extra,
    },
    args,
    poolEntries,
  });

  // Step 1: guard 4.
  if (!input.mintCheck.ok) {
    guards.guard4TokenRules = { status: "fail", detail: `${input.mintCheck.code}: ${input.mintCheck.message}` };
    return finish("rejected", "guard4_token_rules", input.mintCheck.message, { code: input.mintCheck.code });
  }
  const rulesDetail = "mint and freeze authorities revoked, program and extensions allowed";
  guards.guard4TokenRules = { status: "pass", detail: rulesDetail };

  const token = input.token;
  if (token === null) throw new RangeError("token snapshot is required once guard 4 passes");
  // A snapshot for another token is malformed upstream data: refused as an upstream failure, never priced.
  if (token.mint !== mint) throw new CoinGeckoResponseError("token response", `is for ${token.mint}, not ${mint}`);

  // Step 1, continued: CoinGecko must describe the token the chain does. A
  // fixture stands in for another token, so its decimals are not compared.
  const chainDecimals = input.mintCheck.mint.decimals;
  if (engine === 1) {
    guards.guard4TokenRules = { status: "pass", detail: rulesDetail };
  } else if (input.mode === "fixture") {
    guards.guard4TokenRules = { status: "pass", detail: `${rulesDetail}; decimals not compared (recorded stand-in market)` };
  } else if (token.decimals === null && engine >= 3) {
    // Engine 3: without CoinGecko's decimals nothing shows its data describes this mint.
    guards.guard4TokenRules = { status: "fail", detail: `CoinGecko reports no decimals; the mint account has ${chainDecimals}` };
    return finish("rejected", "decimals_mismatch", "CoinGecko does not report this token's decimals, so its data cannot be matched to the mint.");
  } else if (token.decimals === null) {
    guards.guard4TokenRules = { status: "pass", detail: `${rulesDetail}; CoinGecko reports no decimals to compare` };
  } else if (token.decimals !== chainDecimals) {
    guards.guard4TokenRules = {
      status: "fail",
      detail: `CoinGecko reports ${token.decimals} decimals, the mint account has ${chainDecimals}`,
    };
    return finish("rejected", "decimals_mismatch", "CoinGecko's data does not match this token's on-chain decimals.");
  } else {
    guards.guard4TokenRules = { status: "pass", detail: `${rulesDetail}; ${chainDecimals} decimals on chain and at CoinGecko` };
  }

  // Freshness of the snapshot (live only: a replay or a fixture has no wall clock to compare with).
  if (input.snapshotFetchedAt !== undefined && engine >= 3) {
    // Engine 3: strictly under 60 s old, and at most 5 s in the future (clock skew), never further.
    const age = now - input.snapshotFetchedAt;
    if (age < -MAX_SNAPSHOT_FUTURE_SKEW_SECS) {
      guards.dataFreshness = {
        status: "fail",
        detail: `pool data timestamped ${-age} s after the evaluation (limit ${MAX_SNAPSHOT_FUTURE_SKEW_SECS} s)`,
      };
      return finish("rejected", "stale_data", "The pool data's timestamp is in the future of the evaluation.");
    }
    if (age >= MAX_SNAPSHOT_AGE_SECS) {
      guards.dataFreshness = {
        status: "fail",
        detail: `pool data fetched ${age} s before the evaluation (limit: under ${MAX_SNAPSHOT_AGE_SECS} s)`,
      };
      return finish("rejected", "stale_data", "The pool data is too old to price from.");
    }
  } else if (input.snapshotFetchedAt !== undefined && engine !== 1) {
    const age = now - input.snapshotFetchedAt;
    if (Math.abs(age) > MAX_SNAPSHOT_AGE_SECS) {
      guards.dataFreshness = {
        status: "fail",
        detail: `pool data fetched ${age} s before the evaluation (limit ${MAX_SNAPSHOT_AGE_SECS} s)`,
      };
      return finish("rejected", "stale_data", "The pool data is too old to price from.");
    }
  }

  // Step 2: candidates.
  const selection = selectCandidates(token, mint, now, engine);
  pools = selection.all.map(({ pool, reason }) => {
    const w = working(pool, mint);
    w.reason = reason;
    return w;
  });
  if (input.livePrices) {
    for (const w of pools) w.live = input.livePrices.get(w.snapshot.address) ?? null;
  }

  // Steps 3 and 4: estimates for candidates.
  const passedStep3: WorkingPool[] = [];
  const unavailable: WorkingPool[] = [];
  const lastEnd = new Map<WorkingPool, number | null>();
  let newestCandleEnd: number | null = null;
  for (const w of pools) {
    if (w.reason !== null) continue;
    if (input.unavailable?.has(w.snapshot.address)) {
      w.status = "excluded";
      w.reason = "candles_unavailable";
      unavailable.push(w);
      continue;
    }
    const fetchedAt = input.candleFetchedAt?.get(w.snapshot.address);
    const est = estimatePool(input.candles.get(w.snapshot.address) ?? [], now, engine, fetchedAt);
    const { estimate, candleCount, lastCandleEnd } = est;
    w.candleCount = candleCount;
    if (engine >= 3) w.windowEnd = est.windowEnd;
    lastEnd.set(w, lastCandleEnd);
    if (lastCandleEnd !== null && (newestCandleEnd === null || lastCandleEnd > newestCandleEnd)) newestCandleEnd = lastCandleEnd;
    if (estimate === null) {
      w.reason = "too_few_candles";
      continue;
    }
    w.estimate = estimate;
    w.estimateE18 = floorScaled(estimate, 18);
    if (w.estimateE18 === 0n) {
      w.reason = "zero_estimate";
      continue;
    }
    passedStep3.push(w);
  }

  // Freshness of the candles: some candidate traded within MAX_CANDLE_AGE_SECS of the window end
  // (engine 3: strictly under MAX_CANDLE_AGE_SECS before now, and per pool, below).
  const stale: WorkingPool[] = [];
  if (engine === 1) {
    delete guards.dataFreshness;
  } else if (newestCandleEnd === null) {
    guards.dataFreshness = { status: "skipped", detail: "no candidate pool has a candle in the window" };
  } else if (engine >= 3) {
    const age = now - newestCandleEnd;
    const detail = `newest completed candle ended ${age} s before the evaluation (limit: under ${MAX_CANDLE_AGE_SECS} s)`;
    if (age >= MAX_CANDLE_AGE_SECS) {
      guards.dataFreshness = { status: "fail", detail };
      return finish("rejected", "stale_data", "The newest market data is too old to price from.");
    }
    // A pool whose own newest candle is stale is excluded, and its reserve counts as excluded in guard 2:
    // dropping a pool must never make a token easier to sign.
    for (const w of passedStep3) {
      const end = lastEnd.get(w) ?? null;
      if (end === null || now - end >= MAX_CANDLE_AGE_SECS) {
        w.status = "excluded";
        w.reason = "stale_candles";
        stale.push(w);
      }
    }
    guards.dataFreshness = { status: "pass", detail: stale.length === 0 ? detail : `${detail}; ${plural(stale.length, "pool")} with older data excluded` };
  } else {
    const age = windowEnd - newestCandleEnd;
    const detail = `newest completed candle ended ${age} s before the window end (limit ${MAX_CANDLE_AGE_SECS} s)`;
    if (age > MAX_CANDLE_AGE_SECS) {
      guards.dataFreshness = { status: "fail", detail };
      return finish("rejected", "stale_data", "The newest market data is too old to price from.");
    }
    guards.dataFreshness = { status: "pass", detail };
  }

  // Step 5: guard 2.
  for (const w of passedStep3) {
    if (w.status === "excluded") continue;
    if (w.live === null || !isPositive(w.live)) {
      w.status = "excluded";
      w.reason = "no_live_price";
      continue;
    }
    w.deviation = div(abs(sub(w.live, w.estimate!)), w.estimate!);
    if (gt(w.deviation, T.maxDeviation)) {
      w.status = "excluded";
      w.reason = "deviation";
      continue;
    }
    w.status = "used";
  }
  const used = passedStep3.filter((w) => w.status === "used");
  // Pools whose candles could not be read count as excluded: skipping them must never make a token easier to sign.
  const excluded = [...unavailable, ...passedStep3.filter((w) => w.status === "excluded")];
  const considered = [...unavailable, ...passedStep3];
  const reserveOf = (ws: WorkingPool[]) => sum(ws.map((w) => w.snapshot.reserveUsd!));

  if (considered.length === 0) {
    guards.guard2Deviation = { status: "skipped", detail: "no pool has a candle estimate" };
  } else {
    const share = div(reserveOf(excluded), reserveOf(considered));
    const detail = `${excluded.length} of ${plural(considered.length, "pool")} excluded, holding ${pct(share)} of reserves (limit ${pct(T.maxExcludedShare)})`;
    if (gt(share, T.maxExcludedShare)) {
      guards.guard2Deviation = { status: "fail", detail };
      return finish("rejected", "guard2_excluded_share", "Pools disagreeing with their own recent trading hold most of the liquidity.");
    }
    guards.guard2Deviation = { status: "pass", detail };
  }

  // Step 6: guard 1.
  const liquidity = reserveOf(used);
  const liquidityDetail = `${formatUsd(liquidity)} across ${plural(used.length, "pool")} (minimum ${formatUsd(T.minLiquidity)})`;
  if (lt(liquidity, T.minLiquidity)) {
    guards.guard1Liquidity = { status: "fail", detail: liquidityDetail };
    return finish("rejected", "guard1_liquidity", "Not enough qualifying liquidity to price this token safely.");
  }
  guards.guard1Liquidity = { status: "pass", detail: liquidityDetail };

  // Step 7: guard 3.
  const estimates = used.map((w) => w.estimate!);
  if (used.length < 2) {
    guards.guard3Agreement = { status: "skipped", detail: "one qualifying pool" };
  } else {
    const lo = min(estimates);
    const spread = div(sub(max(estimates), lo), lo);
    const detail = `spread ${pct(spread)} across ${used.length} pools (limit ${pct(T.maxSpread)})`;
    if (gt(spread, T.maxSpread)) {
      guards.guard3Agreement = { status: "fail", detail };
      return finish("rejected", "guard3_spread", "Qualifying pools disagree on the price.");
    }
    guards.guard3Agreement = { status: "pass", detail };
  }

  // Step 8: reference price. Engine 3 caps each weight with 3+ pools (MAX_POOL_WEIGHT_MEDIANS).
  const weights = used.map((w, i) => {
    const reserve = w.snapshot.reserveUsd!;
    if (engine < 3 || used.length < 3) return reserve;
    const others = used.filter((_, j) => j !== i).map((o) => o.snapshot.reserveUsd!);
    return min([reserve, mul(median(others), fromInt(MAX_POOL_WEIGHT_MEDIANS))]);
  });
  const price = div(sum(used.map((w, i) => mul(w.estimate!, weights[i]!))), sum(weights));
  const priceE18 = floorScaled(price, 18);
  if (priceE18 <= 0n || priceE18 > MAX_PRICE_E18) {
    return finish("rejected", "price_out_of_range", "The estimate is outside the range the program accepts.");
  }
  const poolEntries: PoolEntry[] = used.map((w) => ({
    address: w.snapshot.address,
    reserveUsdCents: floorScaled(w.snapshot.reserveUsd!, 2),
    estimateUsdE18: w.estimateE18!,
  }));
  const hash = poolsHash(poolEntries);
  const flags = used.length === 1 ? FLAG_SINGLE_POOL : 0;
  const args: EvaluatedArgs = {
    priceUsdE18: priceE18,
    liquidityUsdCents: floorScaled(liquidity, 2),
    poolCount: used.length,
    poolsHash: hash,
    method: ATTESTATION.METHOD_CANDLE_ESTIMATE,
    flags,
    windowSecs: WINDOW_SECS,
  };
  return finish(
    "accepted",
    null,
    "All guards passed.",
    {
      priceUsd: toDecimalString(price, 18),
      priceUsdE18: priceE18.toString(),
      liquidityUsdCents: args.liquidityUsdCents.toString(),
      poolCount: used.length,
      flags,
      poolsHashHex: toHex(hash),
      ...(engine >= 3 ? { method: ATTESTATION.METHOD_CANDLE_ESTIMATE } : {}),
      notes: flags & FLAG_SINGLE_POOL ? [SINGLE_POOL_NOTE] : [],
    },
    args,
    poolEntries,
  );
}

function toPoolReport(w: WorkingPool): PoolReport {
  const s = w.snapshot;
  return {
    address: s.address,
    name: s.name,
    dex: s.dex,
    side: w.side,
    reserveUsd: fmt(s.reserveUsd, 2),
    createdAt: s.createdAt,
    liveUsd: fmt(w.live),
    estimateUsd: fmt(w.estimate),
    estimateUsdE18: w.estimateE18?.toString() ?? null,
    candleCount: w.candleCount,
    ...(w.windowEnd === undefined ? {} : { windowEnd: w.windowEnd }),
    deviation: w.deviation === null ? null : toDecimalString(w.deviation, 6),
    status: w.status,
    reason: w.reason,
  };
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The pools a report's pools_hash was computed over, rebuilt from its JSON:
 * the "used" rows, reserve floored to cents, as step 8 does. The
 * verification page hashes these and compares with the signed pools_hash.
 */
export function poolEntriesFromReport(pools: readonly PoolReport[]): PoolEntry[] {
  return pools
    .filter((p) => p.status === "used")
    .map((p) => {
      if (p.reserveUsd === null || p.estimateUsdE18 === null) throw new RangeError(`used pool ${p.address} lacks a reserve or estimate`);
      return {
        address: p.address,
        reserveUsdCents: floorScaled(parseDecimal(p.reserveUsd), 2),
        estimateUsdE18: BigInt(p.estimateUsdE18),
      };
    });
}
