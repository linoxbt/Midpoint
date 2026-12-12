/**
 * The guard pipeline: pure functions from upstream data to a decision.
 *
 * Nothing here performs I/O, reads a clock or signs. The evaluator
 * (evaluate.ts) fetches the inputs; attest.ts signs an accepted result. Every
 * step follows the spec's "Guard pipeline" section, in its order:
 *
 *  1. Guard 4, token rules (mint account, checked by solana.ts).
 *  2. Candidates: the mint is base or quote, reserve >= $10k, age >= 30 min;
 *     at most the 5 largest by reserve.
 *  3. Per-pool estimate from 1-minute candles in [now - 1800, now); at least
 *     5 candles with volume above zero.
 *  4. R = sum(typical x volume) / sum(volume), typical = (high + low + close) / 3.
 *  5. Guard 2: exclude a pool whose live price is more than 8% from R; reject
 *     when excluded pools held more than 50% of the step-3 reserves.
 *  6. Guard 1: remaining reserves must total at least $50k.
 *  7. Guard 3: with 2+ pools, (max R - min R) / min R must not exceed 15%.
 *  8. P = sum(R x reserve) / sum(reserve); flags bit 0 with one pool.
 *
 * P is a volume-weighted candle-price estimate. It is not a trade-level VWAP:
 * CoinGecko supplies 1-minute OHLCV candles, not individual trades.
 *
 * All arithmetic is exact (decimal.ts). Thresholds compare strictly: a pool
 * exactly 8% away stays, a spread of exactly 15% passes.
 */
import type { Candle, PoolSnapshot, TokenSnapshot } from "./coingecko";
import { ATTESTATION, GUARDS } from "./config";
import {
  abs,
  add,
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
  | "missing_reserve"
  | "reserve_below_min"
  | "reserve_out_of_range"
  | "missing_created_at"
  | "too_young"
  | "beyond_pool_cap"
  | "too_few_candles"
  | "zero_estimate"
  | "no_live_price"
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
  /** |C - R| / R, when both exist. */
  deviation: string | null;
  status: PoolStatus;
  reason: PoolReason | null;
}

export type RejectReason = "guard4_token_rules" | "guard2_excluded_share" | "guard1_liquidity" | "guard3_spread" | "price_out_of_range";

export type GuardStatus = "pass" | "fail" | "skipped";

export interface GuardResult {
  status: GuardStatus;
  detail: string;
}

export interface GuardReport {
  mint: string;
  mode: "live" | "replay";
  /** The `now` of the evaluation: wall clock when live, asOf in replay. */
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
  };
  pools: PoolReport[];
  /** The volume-weighted candle-price estimate P, accepted results only. */
  priceUsd: string | null;
  priceUsdE18: string | null;
  liquidityUsdCents: string | null;
  poolCount: number;
  flags: number;
  poolsHashHex: string | null;
  /** "Cross-pool verification unavailable: one qualifying pool." when flags bit 0 is set. */
  notes: string[];
  thresholds: typeof GUARDS;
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

function eligibility(pool: PoolSnapshot, side: WorkingPool["side"], now: number): PoolReason | null {
  if (side === null) return "token_not_in_pool";
  if (pool.reserveUsd === null) return "missing_reserve";
  if (lt(pool.reserveUsd, T.minReserve)) return "reserve_below_min";
  if (gt(pool.reserveUsd, T.maxReserve)) return "reserve_out_of_range";
  if (pool.createdAt === null) return "missing_created_at";
  if (now - pool.createdAt < GUARDS.MIN_POOL_AGE_SECS) return "too_young";
  return null;
}

export interface CandidateSelection {
  /** Pools to fetch candles for: eligible, largest reserve first, at most MAX_POOLS. */
  candidates: PoolSnapshot[];
  /** Every pool CoinGecko returned, with its reason when not a candidate. */
  all: { pool: PoolSnapshot; reason: PoolReason | null }[];
}

/**
 * Step 2. Ties in reserve keep CoinGecko's order (stable sort), so the same
 * snapshot always yields the same candidates. Duplicate pool entries are
 * dropped after the first.
 */
export function selectCandidates(token: TokenSnapshot, mint: string, now: number): CandidateSelection {
  const seen = new Set<string>();
  const all: CandidateSelection["all"] = [];
  for (const pool of token.pools) {
    if (seen.has(pool.address)) continue;
    seen.add(pool.address);
    all.push({ pool, reason: eligibility(pool, sideOf(pool, mint), now) });
  }
  const eligible = all.filter((e) => e.reason === null).sort((x, y) => -cmpReserve(x.pool, y.pool));
  eligible.slice(GUARDS.MAX_POOLS).forEach((e) => (e.reason = "beyond_pool_cap"));
  return { candidates: eligible.slice(0, GUARDS.MAX_POOLS).map((e) => e.pool), all };
}

function cmpReserve(a: PoolSnapshot, b: PoolSnapshot): number {
  const x = a.reserveUsd ?? ZERO;
  const y = b.reserveUsd ?? ZERO;
  return lt(x, y) ? -1 : gt(x, y) ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Steps 3 and 4: per-pool estimate
// ---------------------------------------------------------------------------

export interface PoolEstimate {
  /** R, or null when fewer than MIN_CANDLES traded candles fall in the window. */
  estimate: Ratio | null;
  /** Traded candles (volume > 0, positive prices) inside the window. */
  candleCount: number;
}

/** The candles used for the estimate: in [now - WINDOW_SECS, now), traded, one per minute. */
export function windowCandles(candles: readonly Candle[], now: number): Candle[] {
  const start = now - GUARDS.WINDOW_SECS;
  const byMinute = new Map<number, Candle>();
  for (const c of candles) {
    if (c.timestamp < start || c.timestamp >= now) continue;
    if (!isPositive(c.volume) || !isPositive(c.high) || !isPositive(c.low) || !isPositive(c.close)) continue;
    if (!byMinute.has(c.timestamp)) byMinute.set(c.timestamp, c);
  }
  return [...byMinute.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** Steps 3 and 4: R = sum(typical x volume) / sum(volume) over the window. */
export function estimatePool(candles: readonly Candle[], now: number): PoolEstimate {
  const used = windowCandles(candles, now);
  if (used.length < GUARDS.MIN_CANDLES) return { estimate: null, candleCount: used.length };
  let weighted = ZERO;
  let volume = ZERO;
  for (const c of used) {
    const typical = div(add(add(c.high, c.low), c.close), T.three);
    weighted = add(weighted, mul(typical, c.volume));
    volume = add(volume, c.volume);
  }
  return { estimate: div(weighted, volume), candleCount: used.length };
}

/**
 * Replay: the live price C is the close of the candle containing asOf, or of
 * the latest earlier candle when no trade happened in that minute. Candles
 * older than the window do not count.
 */
export function replayLivePrice(candles: readonly Candle[], asOf: number): Ratio | null {
  let best: Candle | null = null;
  for (const c of candles) {
    if (c.timestamp > asOf || c.timestamp < asOf - GUARDS.WINDOW_SECS) continue;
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
  mode: "live" | "replay";
  /** Unix seconds: wall clock when live, asOf in replay. */
  now: number;
  /** Guard 4 result from checkMintRules. */
  mintCheck: MintCheck;
  /** Absent when guard 4 failed (the evaluator stops before CoinGecko). */
  token: TokenSnapshot | null;
  /** Candles per candidate pool address. A candidate with no entry has no candles. */
  candles: ReadonlyMap<string, readonly Candle[]>;
  /** Replay only: C per pool, replacing the snapshot's live prices. */
  livePrices?: ReadonlyMap<string, Ratio | null>;
}

const fmt = (r: Ratio | null, digits = 18): string | null => (r === null ? null : toDecimalString(r, digits));
const pct = (r: Ratio): string => `${toDecimalString(mul(r, fromInt(100)), 4)}%`;
const usd = (r: Ratio): string => `$${toDecimalString(r, 2)}`;

/** Runs steps 1 to 8 over already-fetched data. Deterministic for a given input. */
export function runGuards(input: GuardInput): Evaluation {
  const { mint, now } = input;
  const skipped: GuardResult = { status: "skipped", detail: "not reached" };
  const guards: GuardReport["guards"] = {
    guard1Liquidity: skipped,
    guard2Deviation: skipped,
    guard3Agreement: skipped,
    guard4TokenRules: skipped,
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
      windowStart: now - GUARDS.WINDOW_SECS,
      windowEnd: now,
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
  guards.guard4TokenRules = { status: "pass", detail: "mint and freeze authorities revoked, program and extensions allowed" };

  const token = input.token;
  if (token === null) throw new RangeError("token snapshot is required once guard 4 passes");
  if (token.mint !== mint) throw new RangeError(`token snapshot is for ${token.mint}, not ${mint}`);

  // Step 2: candidates.
  const selection = selectCandidates(token, mint, now);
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
  for (const w of pools) {
    if (w.reason !== null) continue;
    const { estimate, candleCount } = estimatePool(input.candles.get(w.snapshot.address) ?? [], now);
    w.candleCount = candleCount;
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

  // Step 5: guard 2.
  for (const w of passedStep3) {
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
  const excluded = passedStep3.filter((w) => w.status === "excluded");
  const reserveOf = (ws: WorkingPool[]) => sum(ws.map((w) => w.snapshot.reserveUsd!));

  if (passedStep3.length === 0) {
    guards.guard2Deviation = { status: "skipped", detail: "no pool has a candle estimate" };
  } else {
    const share = div(reserveOf(excluded), reserveOf(passedStep3));
    const detail = `${excluded.length} of ${passedStep3.length} pools excluded, holding ${pct(share)} of reserves (limit ${pct(T.maxExcludedShare)})`;
    if (gt(share, T.maxExcludedShare)) {
      guards.guard2Deviation = { status: "fail", detail };
      return finish("rejected", "guard2_excluded_share", "Pools disagreeing with their own recent trading hold most of the liquidity.");
    }
    guards.guard2Deviation = { status: "pass", detail };
  }

  // Step 6: guard 1.
  const liquidity = reserveOf(used);
  const liquidityDetail = `${usd(liquidity)} across ${used.length} pools (minimum ${usd(T.minLiquidity)})`;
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

  // Step 8: reference price.
  const price = div(sum(used.map((w) => mul(w.estimate!, w.snapshot.reserveUsd!))), liquidity);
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
