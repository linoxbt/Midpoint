/**
 * "Verify it yourself": re-checks a settled deal or a filled buy request
 * from public data and the attestation log.
 *
 * Runs in the browser with no trust in the Midpoint server. The settlement
 * transaction and the order account come straight from an RPC node; the
 * attestation log supplies the record and the raw CoinGecko responses, and
 * every part of them is recomputed here rather than believed.
 *
 *  1. Find take (deal) or fill_bid (bid) and the Ed25519 instruction before
 *     it; extract the message, signature and public key under the program's
 *     rules.
 *  2. Verify the signature.
 *  3. The signer is the key the program accepted in that successful
 *     transaction, so it was the config attester at settlement. Whether it is
 *     still today's attester is shown, never required: keys rotate.
 *  4. Decode the 232 bytes; check genesis hash, program, order address, mint
 *     and created_at against chain data, and the digest stored on the order.
 *  5. Recompute the payment; compare it with the order's record, both limits,
 *     the USDC that moved, the escrow and the tokens the buyer received.
 *  6. The logged record carries the same message and signer, and its pool
 *     list hashes to the signed pools_hash. For method 2 the signed hash also
 *     covers the logged responses' digests and fetch times, the evaluation
 *     time and the guard engine (pools.ts poolsHashV2).
 *  7. Each logged raw response hashes to the value logged at fetch time, and
 *     the guard pipeline re-run on them, under the engine the signed message
 *     implies (never the log's claim), accepts with exactly the signed price,
 *     liquidity, pool count, flags and pools_hash. Logged fixture data is
 *     refused unless the message is for devnet or localnet.
 *  8. Provenance: with method 2, steps 6 and 7 together prove the responses
 *     are the ones the signer committed to when signing. Method 1 signed
 *     nothing about them: the step is reported as partial.
 *
 * Steps 6 to 8 need the log; when it is unavailable they are "skipped" and
 * the verdict is "partial", never "verified".
 *
 * The module needs no Solana SDK: transactions come from the JSON-RPC
 * `getTransaction` response with `encoding: "json"`.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { base58Decode, base58Encode } from "./base58";
import { type Candle, parseCandles, parseTokenSnapshot, type TokenSnapshot } from "./coingecko";
import { CLUSTER_INFO } from "./clusters";
import { ATTESTATION } from "./config";
import { CodedError } from "./errors";
import {
  type Evaluation,
  type GuardEngine,
  type GuardReport,
  poolEntriesFromReport,
  runGuards,
  selectCandidates,
} from "./guards";
import { jsonSourceSupported } from "./decimal";
import { sha256Hex } from "./http";
import { ED25519_PROGRAM_ID, discriminator, encodeAttestationArgs } from "./instructions";
import { type AttestationMessage, MessageError, decodeMessage, messageDigest } from "./message";
import { MESSAGE_LEN, USDC_DECIMALS } from "./onchain";
import { configPda } from "./pda";
import { type PoolEntry, PoolsHashError, poolsHash, poolsHashV2, type SourceDigest } from "./pools";
import { PaymentError, paymentUsdc } from "./math";
import type { BidAccount, DealAccount, DealStatus, MintCheck, SolanaRpc } from "./solana";

// ---------------------------------------------------------------------------
// Transaction model
// ---------------------------------------------------------------------------

export interface TxInstruction {
  programId: string;
  accounts: string[];
  data: Uint8Array;
}

/** Change in one token account's balance across the transaction. */
export interface TokenBalanceChange {
  account: string;
  owner: string | null;
  mint: string;
  pre: bigint;
  post: bigint;
}

export interface ParsedTransaction {
  signature: string;
  slot: number;
  blockTime: number | null;
  /** True when the transaction failed (meta.err was set). */
  failed: boolean;
  feePayer: string;
  /** Top-level instructions only. */
  instructions: TxInstruction[];
  tokenBalances: TokenBalanceChange[];
}

export class TransactionShapeError extends CodedError<"InvalidTransaction"> {
  constructor(message: string) {
    super("InvalidTransaction", message);
  }
}

type Json = Record<string, unknown>;

function obj(v: unknown, what: string): Json {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new TransactionShapeError(`${what} is not an object`);
  return v as Json;
}
function arr(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) throw new TransactionShapeError(`${what} is not an array`);
  return v;
}
function str(v: unknown, what: string): string {
  if (typeof v !== "string") throw new TransactionShapeError(`${what} is not a string`);
  return v;
}
function int(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new TransactionShapeError(`${what} is not an index`);
  return v;
}

/**
 * Normalises a `getTransaction` result (encoding "json", any version).
 * Account keys are the static keys followed by loaded writable, then loaded
 * readonly addresses, as the runtime orders them.
 */
export function parseTransactionResponse(result: unknown, signature: string): ParsedTransaction {
  const r = obj(result, "transaction response");
  const tx = obj(r.transaction, "transaction");
  const message = obj(tx.message, "message");
  const meta = obj(r.meta, "meta");

  const keys = arr(message.accountKeys, "accountKeys").map((k, i) => str(k, `accountKeys[${i}]`));
  if (meta.loadedAddresses) {
    const loaded = obj(meta.loadedAddresses, "loadedAddresses");
    keys.push(...arr(loaded.writable ?? [], "loaded writable").map((k) => str(k, "loaded address")));
    keys.push(...arr(loaded.readonly ?? [], "loaded readonly").map((k) => str(k, "loaded address")));
  }
  const keyAt = (i: number, what: string) => {
    const k = keys[i];
    if (k === undefined) throw new TransactionShapeError(`${what} index ${i} is out of range`);
    return k;
  };
  if (keys.length === 0) throw new TransactionShapeError("transaction has no accounts");

  const instructions = arr(message.instructions, "instructions").map((raw, n) => {
    const ix = obj(raw, `instruction ${n}`);
    let data: Uint8Array;
    try {
      data = base58Decode(str(ix.data, `instruction ${n} data`));
    } catch (e) {
      if (e instanceof TransactionShapeError) throw e;
      throw new TransactionShapeError(`instruction ${n} data is not base58`);
    }
    return {
      programId: keyAt(int(ix.programIdIndex, "programIdIndex"), "program"),
      accounts: arr(ix.accounts, `instruction ${n} accounts`).map((a) => keyAt(int(a, "account index"), "account")),
      data,
    };
  });

  const balances = new Map<number, TokenBalanceChange>();
  const read = (list: unknown, field: "pre" | "post") => {
    for (const raw of arr(list ?? [], `${field}TokenBalances`)) {
      const b = obj(raw, "token balance");
      const index = int(b.accountIndex, "token balance accountIndex");
      const amount = str(obj(b.uiTokenAmount, "uiTokenAmount").amount, "token amount");
      if (!/^\d+$/.test(amount)) throw new TransactionShapeError("token amount is not an integer");
      const entry = balances.get(index) ?? {
        account: keyAt(index, "token account"),
        owner: typeof b.owner === "string" ? b.owner : null,
        mint: str(b.mint, "token mint"),
        pre: 0n,
        post: 0n,
      };
      entry[field] = BigInt(amount);
      balances.set(index, entry);
    }
  };
  read(meta.preTokenBalances, "pre");
  read(meta.postTokenBalances, "post");

  return {
    signature,
    slot: int(r.slot, "slot"),
    blockTime: typeof r.blockTime === "number" ? r.blockTime : null,
    failed: meta.err !== null && meta.err !== undefined,
    feePayer: keys[0]!,
    instructions,
    tokenBalances: [...balances.values()],
  };
}

/** Net change of `owner`'s balance of `mint` (positive when it received tokens). */
export function ownerDelta(tx: ParsedTransaction, owner: string, mint: string): bigint {
  let delta = 0n;
  for (const b of tx.tokenBalances) if (b.owner === owner && b.mint === mint) delta += b.post - b.pre;
  return delta;
}

// ---------------------------------------------------------------------------
// The settling instruction: take (deals) or fill_bid (buy requests)
// ---------------------------------------------------------------------------

/** A settled order, deal or buy request, as the checks need it. */
export type OrderKind = "deal" | "bid";

export interface SettledOrder {
  kind: OrderKind;
  /** The deal or bid PDA: the address bound into the signed message. */
  address: string;
  status: DealStatus;
  seller: string;
  buyer: string;
  tokenMint: string;
  tokenDecimals: number;
  tokenAmount: bigint;
  discountBps: number;
  createdAt: bigint;
  expiresAt: bigint;
  paymentUsdc: bigint;
  priceUsdE18: bigint;
  attestationDigest: Uint8Array;
  settledAt: bigint;
  /** Deal: the seller's minimum, stored on the deal. Bid: null (it is an argument of fill_bid). */
  minProceedsUsdc: bigint | null;
  /** Bid: the buyer's escrowed maximum, stored on the bid. Deal: null (it is an argument of take). */
  maxPaymentUsdc: bigint | null;
}

export function settledDeal(address: string, deal: DealAccount): SettledOrder {
  return { ...pickCommon(deal), kind: "deal", address, minProceedsUsdc: deal.minProceedsUsdc, maxPaymentUsdc: null };
}

export function settledBid(address: string, bid: BidAccount): SettledOrder {
  return { ...pickCommon(bid), kind: "bid", address, minProceedsUsdc: null, maxPaymentUsdc: bid.maxPaymentUsdc };
}

function pickCommon(a: DealAccount | BidAccount) {
  return {
    status: a.status,
    seller: a.seller,
    buyer: a.buyer,
    tokenMint: a.tokenMint,
    tokenDecimals: a.tokenDecimals,
    tokenAmount: a.tokenAmount,
    discountBps: a.discountBps,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    paymentUsdc: a.paymentUsdc,
    priceUsdE18: a.priceUsdE18,
    attestationDigest: a.attestationDigest,
    settledAt: a.settledAt,
  };
}

/**
 * Account positions of the two settling instructions (instructions.ts and the
 * IDL; test/settlement.test.ts checks them against the IDL). `signer` is the
 * buyer for take and the seller for fill_bid.
 */
export const SETTLE_LAYOUT = {
  deal: { name: "take", signer: 0, config: 1, order: 2, seller: 3, buyer: 0, tokenMint: 4, usdcMint: 7, minAccounts: 13 },
  bid: { name: "fill_bid", signer: 0, config: 1, order: 2, seller: 0, buyer: 3, tokenMint: 4, usdcMint: 8, minAccounts: 14 },
} as const;

const SETTLE_DISCRIMINATOR: Record<OrderKind, Uint8Array> = { deal: discriminator("take"), bid: discriminator("fill_bid") };
/** AttestationArgs: u128 u64 u8 [32] u8 u8 u32 i64 i64. */
const ATTESTATION_ARGS_LEN = 16 + 8 + 1 + 32 + 1 + 1 + 4 + 8 + 8;
/** discriminator, then max_payment_usdc (take) or min_proceeds_usdc (fill_bid), then AttestationArgs. */
const SETTLE_ARGS_LEN = 8 + 8 + ATTESTATION_ARGS_LEN;

export function isSettleInstruction(ix: TxInstruction, programId: string, kind: OrderKind): boolean {
  const d = SETTLE_DISCRIMINATOR[kind];
  return ix.programId === programId && ix.data.length >= 8 && d.every((b, i) => ix.data[i] === b);
}

/** Index of the top-level take (deal) or fill_bid (bid) for `order`, or -1. */
export function findSettleInstruction(tx: ParsedTransaction, programId: string, kind: OrderKind, order: string): number {
  const at = SETTLE_LAYOUT[kind].order;
  return tx.instructions.findIndex((ix) => isSettleInstruction(ix, programId, kind) && ix.accounts[at] === order);
}

export interface DecodedSettle {
  kind: OrderKind;
  signer: string;
  config: string;
  order: string;
  seller: string;
  buyer: string;
  tokenMint: string;
  usdcMint: string;
  /** take: the buyer's max_payment_usdc. fill_bid: the seller's min_proceeds_usdc. */
  limitUsdc: bigint;
  /** The AttestationArgs bytes exactly as passed (79 bytes). */
  argsBytes: Uint8Array;
}

export function decodeSettle(ix: TxInstruction, kind: OrderKind): DecodedSettle {
  const layout = SETTLE_LAYOUT[kind];
  if (ix.data.length !== SETTLE_ARGS_LEN) {
    throw new TransactionShapeError(`${layout.name} data is ${ix.data.length} bytes, expected ${SETTLE_ARGS_LEN}`);
  }
  if (ix.accounts.length < layout.minAccounts) throw new TransactionShapeError(`${layout.name} has too few accounts`);
  const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  const at = (i: number) => ix.accounts[i]!;
  return {
    kind,
    signer: at(layout.signer),
    config: at(layout.config),
    order: at(layout.order),
    seller: at(layout.seller),
    buyer: at(layout.buyer),
    tokenMint: at(layout.tokenMint),
    usdcMint: at(layout.usdcMint),
    limitUsdc: view.getBigUint64(8, true),
    argsBytes: ix.data.slice(16),
  };
}

// ---------------------------------------------------------------------------
// The Ed25519 instruction
// ---------------------------------------------------------------------------

const CURRENT_INSTRUCTION = 0xffff;
const HEADER_LEN = 16;

export interface Ed25519Parts {
  publicKey: Uint8Array;
  signature: Uint8Array;
  message: Uint8Array;
}

/**
 * Extracts the one signature from a verify instruction under the program's
 * rules (ed25519.rs): no accounts, exactly one signature, every offset inside
 * this instruction, a 232-byte message. Returns the reason otherwise.
 */
export function extractEd25519(ix: TxInstruction): Ed25519Parts | string {
  if (ix.programId !== ED25519_PROGRAM_ID) return "the instruction before it is not an Ed25519 verify instruction";
  if (ix.accounts.length !== 0) return "the verify instruction lists accounts";
  const d = ix.data;
  if (d.length < HEADER_LEN || d[0] !== 1) return "the verify instruction does not hold exactly one signature";
  const u = (i: number) => d[i]! | (d[i + 1]! << 8);
  const [sigOff, sigIx, pkOff, pkIx, msgOff, msgLen, msgIx] = [u(2), u(4), u(6), u(8), u(10), u(12), u(14)];
  if (sigIx !== CURRENT_INSTRUCTION || pkIx !== CURRENT_INSTRUCTION || msgIx !== CURRENT_INSTRUCTION) {
    return "an offset points outside the verify instruction";
  }
  if (msgLen !== MESSAGE_LEN) return `the signed message is ${msgLen} bytes, expected ${MESSAGE_LEN}`;
  const slice = (off: number, len: number) => (off + len <= d.length ? d.slice(off, off + len) : null);
  const signature = slice(sigOff, 64);
  const publicKey = slice(pkOff, 32);
  const message = slice(msgOff, MESSAGE_LEN);
  if (!signature || !publicKey || !message) return "an offset points past the end of the verify instruction";
  return { publicKey, signature, message };
}

// ---------------------------------------------------------------------------
// Re-checking the logged sources: hashes, then the guards themselves
// ---------------------------------------------------------------------------

/** One raw upstream response as the log serves it. */
export interface RawSource {
  kind: "token" | "candles";
  pool: string | null;
  url: string;
  sha256: string;
  fetchedAtMs: number;
  body: string;
}

/** What the attestation log recorded about a signed price. Nothing in it is trusted: every check below recomputes it. */
export interface LoggedEvidence {
  messageHex: string;
  attester: string;
  /** As logged; anything but "live" is refused unless the message is for devnet or localnet. */
  mode: "live" | "fixture" | "replay";
  report: GuardReport;
  /** In log order. fetchedAtMs is required for method 2 (it is bound into pools_hash). */
  sourceHashes: readonly { kind: "token" | "candles"; pool: string | null; url: string; sha256: string; fetchedAtMs?: number }[];
}

/** How far the logged evaluation time may sit from issued_at for a live price. */
export const MAX_EVALUATION_SKEW_SECS = 60;

/**
 * When guard engine 2 was introduced (2026-12-14T22:53:46Z). A method-1
 * price issued before it was evaluated under engine 1; one issued after it
 * under engine 2, or, within ENGINE_2_ROLLOUT_SECS of it, possibly still
 * engine 1 on a server not yet updated. Method 2 is engine 3.
 */
export const ENGINE_2_SINCE = 1_797_288_826;
export const ENGINE_2_ROLLOUT_SECS = 24 * 60 * 60;

/**
 * The guard engines that can have produced a signed message, from the signed
 * method and issued_at alone (never from the log's report.engine), in the
 * order to try them; empty for an unknown method.
 */
export function enginesForMessage(m: Pick<AttestationMessage, "method" | "issuedAt">): GuardEngine[] {
  if (m.method === ATTESTATION.METHOD_CANDLE_VWAP_BOUND) return [3];
  if (m.method !== ATTESTATION.METHOD_CANDLE_ESTIMATE) return [];
  const issued = Number(m.issuedAt);
  if (issued < ENGINE_2_SINCE) return [1];
  return issued < ENGINE_2_SINCE + ENGINE_2_ROLLOUT_SECS ? [2, 1] : [2];
}

/** Clusters whose messages may carry logged fixture data (the recorded stand-in market is devnet-only). */
const FIXTURE_GENESIS = new Set([CLUSTER_INFO.devnet.genesisHash, CLUSTER_INFO.localnet.genesisHash]);

/** The method-2 pools_hash from a pool-list hash and the logged evidence. */
function boundHash(poolListHash: Uint8Array, sources: readonly SourceDigest[], evaluatedAt: number): Uint8Array {
  return poolsHashV2({ poolListHash, sources, evaluatedAt, engine: 3 });
}

/** The logged source hashes as SourceDigests; a missing fetch time is an error for method 2. */
function loggedDigests(logged: Pick<LoggedEvidence, "sourceHashes">): SourceDigest[] {
  return logged.sourceHashes.map((h, i) => {
    if (typeof h.fetchedAtMs !== "number") throw new PoolsHashError("InvalidPool", `logged response ${i} has no fetch time`);
    return { kind: h.kind, pool: h.pool, sha256: h.sha256, fetchedAtMs: h.fetchedAtMs };
  });
}

export interface RecomputeResult {
  status: "pass" | "fail";
  detail: string;
  /** The recomputed report, when the guards ran. */
  report: GuardReport | null;
}

/**
 * Re-runs the guard pipeline on the logged raw responses, at the logged
 * evaluation time and under the logged engine version, and compares the
 * outcome with the signed message: it must be accepted with exactly the
 * signed price, liquidity, pool count, flags and pools_hash. The token rules
 * (guard 4) were enforced by the program when the order was created; the
 * mint's decimals come from the order account.
 */
export function recomputeFromSources(p: {
  sources: readonly RawSource[];
  logged: LoggedEvidence;
  message: AttestationMessage;
  tokenDecimals: number;
}): RecomputeResult {
  const { sources, logged, message: m } = p;
  const fail = (detail: string, report: GuardReport | null = null): RecomputeResult => ({ status: "fail", detail, report });
  const tokenSources = sources.filter((s) => s.kind === "token");
  if (tokenSources.length !== 1) return fail(`the log holds ${tokenSources.length} token responses, expected 1`);
  const tokenSource = tokenSources[0]!;
  const evaluatedAt = logged.report.evaluatedAt;
  if (!Number.isSafeInteger(evaluatedAt) || evaluatedAt <= 0) return fail("the logged evaluation time is not valid");
  // The log's mode is not signed: fixture data is accepted only for a devnet or localnet message, and a
  // replay is never signed at all.
  const loggedMode: string = logged.mode;
  if (loggedMode !== "live" && loggedMode !== "fixture") return fail(`the log says mode "${loggedMode}", which is never signed`);
  if (loggedMode === "fixture" && !FIXTURE_GENESIS.has(m.genesisHash)) {
    return fail("the log says the price came from the recorded fixture market, which is refused outside devnet and localnet");
  }
  const mode = loggedMode;
  if (mode === "live" && Math.abs(Number(m.issuedAt) - evaluatedAt) > MAX_EVALUATION_SKEW_SECS) {
    return fail(`the logged evaluation time ${evaluatedAt} is more than ${MAX_EVALUATION_SKEW_SECS} s from issued_at ${m.issuedAt}`);
  }
  // The engine follows from the signed method and issued_at; the log's report.engine is not trusted.
  const engines = enginesForMessage(m);
  if (engines.length === 0) return fail(`the message names method ${m.method}, which this page does not know`);

  let token: TokenSnapshot;
  const candles = new Map<string, readonly Candle[]>();
  try {
    token = parseTokenSnapshot(tokenSource.body);
    for (const s of sources) {
      if (s.kind !== "candles") continue;
      if (s.pool === null || candles.has(s.pool)) return fail("the logged candle responses do not name one pool each");
      candles.set(s.pool, parseCandles(s.body));
    }
  } catch (e) {
    return fail(`a logged response does not parse: ${(e as Error).message}`);
  }
  if (token.mint !== m.tokenMint) return fail(`the logged token response is for ${token.mint}, not the signed mint ${m.tokenMint}`);

  const candleFetchedAt = new Map(sources.filter((s) => s.kind === "candles").map((s) => [s.pool!, s.fetchedAtMs / 1000]));
  const mintCheck: MintCheck = {
    ok: true,
    mint: {
      program: "spl-token",
      mintAuthority: null,
      freezeAuthority: null,
      supply: 0n,
      decimals: p.tokenDecimals,
      isInitialized: true,
      extensions: [],
    },
  };
  let first: RecomputeResult | null = null;
  for (const engine of engines) {
    const attempt = recomputeWith(engine);
    if (attempt.status === "pass") return attempt;
    first ??= attempt;
  }
  return first!;

  function recomputeWith(engine: GuardEngine): RecomputeResult {
    // Candidates without a candle response were unreadable when evaluated (they count against guard 2).
    const { candidates } = selectCandidates(token, m.tokenMint, evaluatedAt, engine);
    const unavailable = new Set(candidates.map((c) => c.address).filter((a) => !candles.has(a)));
    let evaluation: Evaluation;
    try {
      evaluation = runGuards({
        mint: m.tokenMint,
        mode,
        now: evaluatedAt,
        mintCheck,
        token,
        candles,
        unavailable,
        snapshotFetchedAt: mode === "live" ? Math.floor(tokenSource.fetchedAtMs / 1000) : undefined,
        candleFetchedAt,
        engine,
      });
    } catch (e) {
      return fail(`the guards (engine ${engine}) cannot run on the logged responses: ${(e as Error).message}`);
    }
    const r = evaluation.report;
    const a = evaluation.args;
    if (r.decision !== "accepted" || a === null) {
      return fail(`on the logged responses the guards (engine ${engine}) refuse (${r.reason}): ${r.message}`, r);
    }
    let method = a.method;
    let hash = a.poolsHash;
    if (m.method === ATTESTATION.METHOD_CANDLE_VWAP_BOUND) {
      method = ATTESTATION.METHOD_CANDLE_VWAP_BOUND;
      try {
        hash = boundHash(a.poolsHash, sources, evaluatedAt);
      } catch (e) {
        return fail(`the logged responses cannot be bound into a pools_hash: ${(e as Error).message}`, r);
      }
    }
    const diffs: string[] = [];
    if (a.priceUsdE18 !== m.priceUsdE18) diffs.push(`price ${a.priceUsdE18} (signed ${m.priceUsdE18})`);
    if (a.liquidityUsdCents !== m.liquidityUsdCents) diffs.push(`liquidity ${a.liquidityUsdCents} cents (signed ${m.liquidityUsdCents})`);
    if (a.poolCount !== m.poolCount) diffs.push(`${a.poolCount} pools (signed ${m.poolCount})`);
    if (a.flags !== m.flags) diffs.push(`flags ${a.flags} (signed ${m.flags})`);
    if (method !== m.method) diffs.push(`method ${method} (signed ${m.method})`);
    if (a.windowSecs !== m.windowSecs) diffs.push(`window ${a.windowSecs} s (signed ${m.windowSecs})`);
    if (!same(hash, m.poolsHash)) diffs.push(`pools_hash ${bytesToHex(hash)} (signed ${bytesToHex(m.poolsHash)})`);
    if (diffs.length > 0) return fail(`Recomputed from the logged responses (engine ${engine}): ${diffs.join("; ")}.`, r);
    return {
      status: "pass",
      detail:
        `Re-ran the guards (engine ${engine}, from the signed method ${m.method}) on the ${sources.length} logged responses at ` +
        `${evaluatedAt}: accepted, with exactly the signed price, liquidity, pool count, flags and pools_hash.`,
      report: r,
    };
  }
}

/** Re-hashes every downloaded body and compares it with the hash the log recorded at fetch time. */
export function checkSourceHashes(
  logged: Pick<LoggedEvidence, "sourceHashes">,
  sources: readonly RawSource[],
): { matched: number; total: number; mismatched: string[] } {
  const mismatched: string[] = [];
  let matched = 0;
  const total = logged.sourceHashes.length;
  logged.sourceHashes.forEach((expected, i) => {
    const got = sources[i];
    const sameTime = expected.fetchedAtMs === undefined || got?.fetchedAtMs === expected.fetchedAtMs;
    if (
      got &&
      got.url === expected.url &&
      got.kind === expected.kind &&
      got.pool === expected.pool &&
      sameTime &&
      got.sha256 === expected.sha256 &&
      sha256Hex(got.body) === expected.sha256
    ) {
      matched++;
    } else {
      mismatched.push(expected.url);
    }
  });
  if (sources.length !== total) mismatched.push(`expected ${total} responses, received ${sources.length}`);
  return { matched, total, mismatched };
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export type StepId = "extract" | "signature" | "attester" | "message" | "payment" | "pools" | "sources" | "provenance";
export type StepStatus = "pass" | "fail" | "skipped";

export interface VerifyStep {
  id: StepId;
  label: string;
  status: StepStatus;
  /** What was compared, or exactly what failed. */
  detail: string;
}

export interface VerifyInput {
  tx: ParsedTransaction;
  /** Midpoint program ID the app is configured with. */
  programId: string;
  order: SettledOrder;
  /** The cluster's USDC mint (the program's config pins the same one). */
  usdcMint: string;
  /**
   * The attester in the program config today, or null when unknown. Shown for
   * information only: the settlement is checked against the key the program
   * accepted in the settlement transaction itself.
   */
  currentAttester: string | null;
  /** Genesis hash the program is built for (the cluster's). */
  expectedGenesisHash: string;
  /**
   * The genesis hash the RPC node reports, or null when deliberately not
   * compared (a local validator running the devnet build).
   */
  chainGenesisHash: string | null;
  /** The attestation log's record of this signature; null when the log has none. */
  logged: LoggedEvidence | null;
  /** The logged raw responses; null when they could not be downloaded. */
  sources: readonly RawSource[] | null;
  /**
   * Whether this runtime's JSON.parse exposes number source text (decimal.ts
   * jsonSourceSupported, the default). Without it the guards are not
   * recomputed: the step is reported as partial, never as a failure.
   */
  exactJson?: boolean;
}

/** verified: every step passed. partial: none failed but some could not be checked. failed: a step failed. */
export type Verdict = "verified" | "partial" | "failed";

export interface VerifyResult {
  verdict: Verdict;
  /** True only when every step passed (verdict "verified"). */
  ok: boolean;
  steps: VerifyStep[];
  /** Decoded parts, present once step 1 passed. */
  message: AttestationMessage | null;
  messageHex: string | null;
  signatureHex: string | null;
  /** The key that signed, taken from the settlement transaction. */
  attester: string | null;
  /** Whether that key is today's config attester; null when today's is unknown. */
  attesterIsCurrent: boolean | null;
  /** The buyer's maximum: take's argument for a deal, the escrow for a bid. */
  maxPaymentUsdc: bigint | null;
  /** The seller's minimum: stored on a deal, fill_bid's argument for a bid. */
  minProceedsUsdc: bigint | null;
  usdcPaid: bigint | null;
  usdcReceived: bigint | null;
  tokensReceived: bigint | null;
  /** The guard report recomputed from the logged responses, when step 7 ran. */
  recomputed: GuardReport | null;
}

const LABELS: Record<StepId, string> = {
  extract: "Signed message found in the settlement transaction",
  signature: "Ed25519 signature is valid",
  attester: "Signer is the attester the program accepted at settlement",
  message: "Message is bound to this order, program and cluster",
  payment: "Payment, tokens and limits match the transaction",
  pools: "Logged record matches: same message and signer, pool list hashes to the signed pools_hash",
  sources: "Logged CoinGecko responses: hashes match, and the guards recomputed on them give the signed price",
  provenance: "The signature commits to those exact responses, the evaluation time and the guard rules",
};

const ORDER: StepId[] = ["extract", "signature", "attester", "message", "payment", "pools", "sources", "provenance"];

/** The sources step's detail when the browser's JSON.parse cannot give exact number text. */
export const PARTIAL_NO_EXACT_JSON =
  "Partial: this browser cannot parse exact numbers (JSON.parse source text access), so the recomputation would not be exact.";

/** The provenance step's detail for a method-1 price: reported as partial, never verified. */
export const PROVENANCE_PARTIAL =
  "Partial: signed before provenance binding (method 1). The responses match the log and reproduce the signed price, " +
  "but nothing signed commits to them, so the log could have been assembled after signing.";

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Runs every step; later steps are skipped once one fails, so the first failure is the answer. */
export function verifySettlement(input: VerifyInput): VerifyResult {
  const { tx, order, programId } = input;
  const kind = order.kind;
  const layout = SETTLE_LAYOUT[kind];
  const noun = kind === "deal" ? "deal" : "buy request";
  const steps: VerifyStep[] = [];
  const result: VerifyResult = {
    verdict: "failed",
    ok: false,
    steps,
    message: null,
    messageHex: null,
    signatureHex: null,
    attester: null,
    attesterIsCurrent: null,
    maxPaymentUsdc: order.maxPaymentUsdc,
    minProceedsUsdc: order.minProceedsUsdc,
    usdcPaid: null,
    usdcReceived: null,
    tokensReceived: null,
    recomputed: null,
  };
  const pass = (id: StepId, detail: string) => steps.push({ id, label: LABELS[id], status: "pass", detail });
  const skip = (id: StepId, detail: string) => steps.push({ id, label: LABELS[id], status: "skipped", detail });
  const fail = (id: StepId, detail: string): VerifyResult => {
    steps.push({ id, label: LABELS[id], status: "fail", detail });
    for (const rest of ORDER.slice(ORDER.indexOf(id) + 1)) skip(rest, "Not checked: an earlier step failed.");
    return result;
  };

  // 1. Extract.
  if (order.status !== "Settled") return fail("extract", `The ${noun} is ${order.status}, not Settled.`);
  if (tx.failed) return fail("extract", "The transaction failed on-chain.");
  const settleAt = findSettleInstruction(tx, programId, kind, order.address);
  if (settleAt < 0) return fail("extract", `The transaction has no top-level ${layout.name} instruction for this ${noun}.`);
  if (settleAt === 0) return fail("extract", `No instruction precedes ${layout.name}.`);
  let settle: DecodedSettle;
  try {
    settle = decodeSettle(tx.instructions[settleAt]!, kind);
  } catch (e) {
    return fail("extract", (e as Error).message);
  }
  const parts = extractEd25519(tx.instructions[settleAt - 1]!);
  if (typeof parts === "string") return fail("extract", `${parts[0]!.toUpperCase()}${parts.slice(1)}.`);
  result.messageHex = bytesToHex(parts.message);
  result.signatureHex = bytesToHex(parts.signature);
  result.attester = base58Encode(parts.publicKey);
  if (kind === "deal") result.maxPaymentUsdc = settle.limitUsdc;
  else result.minProceedsUsdc = settle.limitUsdc;
  pass(
    "extract",
    `Instruction ${settleAt} is ${layout.name}; instruction ${settleAt - 1} verifies one signature over ${MESSAGE_LEN} bytes.`,
  );

  // 2. Signature.
  let valid = false;
  try {
    valid = ed25519.verify(parts.signature, parts.message, parts.publicKey);
  } catch {
    valid = false;
  }
  if (!valid) return fail("signature", "The signature does not verify against the public key and message.");
  pass("signature", `Verified in this browser with @noble/curves for key ${result.attester}.`);

  // 3. Attester. The program accepts this instruction pair only when the key
  // is the config's attester at that moment, and the transaction succeeded,
  // so the key in the transaction is the attester at settlement. Today's
  // config may name a newer key after a rotation: shown, never a failure.
  const expectedConfig = configPda(programId)[0];
  if (settle.config !== expectedConfig) {
    return fail("attester", `${layout.name} used config ${settle.config}, not the program's ${expectedConfig}.`);
  }
  result.attesterIsCurrent = input.currentAttester === null ? null : input.currentAttester === result.attester;
  const today =
    input.currentAttester === null
      ? "Today's config attester could not be read."
      : result.attesterIsCurrent
        ? "It is also today's config attester."
        : `Today's config attester is ${input.currentAttester}: the key has been rotated since.`;
  pass(
    "attester",
    `${result.attester} signed, and the program accepted it in this successful transaction against config ${expectedConfig}. ${today}`,
  );

  // 4. Message binding.
  let m: AttestationMessage;
  try {
    m = decodeMessage(parts.message);
  } catch (e) {
    return fail("message", e instanceof MessageError ? e.message : "The message does not decode.");
  }
  result.message = m;
  const mismatches: string[] = [];
  if (m.genesisHash !== input.expectedGenesisHash) mismatches.push(`genesis hash ${m.genesisHash} is not ${input.expectedGenesisHash}`);
  if (input.chainGenesisHash !== null && input.chainGenesisHash !== input.expectedGenesisHash) {
    mismatches.push(`the RPC node reports genesis hash ${input.chainGenesisHash}, not ${input.expectedGenesisHash}`);
  }
  if (m.programId !== programId) mismatches.push(`program ${m.programId} is not ${programId}`);
  if (m.deal !== order.address) mismatches.push(`order address ${m.deal} is not this ${noun}'s ${order.address}`);
  if (m.tokenMint !== order.tokenMint) mismatches.push(`mint ${m.tokenMint} is not the ${noun}'s ${order.tokenMint}`);
  if (m.createdAt !== order.createdAt) mismatches.push(`created_at ${m.createdAt} is not the ${noun}'s ${order.createdAt}`);
  if (!same(messageDigest(parts.message), order.attestationDigest)) mismatches.push(`its SHA-256 is not the digest stored on the ${noun}`);
  if (m.priceUsdE18 !== order.priceUsdE18) mismatches.push(`price ${m.priceUsdE18} is not the settled price ${order.priceUsdE18}`);
  if (!same(encodeAttestationArgs(m), settle.argsBytes)) mismatches.push(`its fields differ from the arguments passed to ${layout.name}`);
  if (order.settledAt >= m.expiresAt) mismatches.push(`settled at ${order.settledAt}, not before the attestation expired at ${m.expiresAt}`);
  if (order.settledAt >= order.expiresAt) {
    mismatches.push(`settled at ${order.settledAt}, not before the ${noun} expired at ${order.expiresAt}`);
  }
  if (mismatches.length > 0) return fail("message", `The ${mismatches.join("; ")}.`);
  const genesisNote = input.chainGenesisHash === null ? " (local validator: compared with the build's cluster, not the node)" : "";
  pass("message", `Genesis hash${genesisNote}, program, ${noun}, mint, created_at and digest all match chain data.`);

  // 5. Payment, token delivery and both limits.
  let expected: bigint;
  try {
    expected = paymentUsdc({
      tokenAmount: order.tokenAmount,
      tokenDecimals: order.tokenDecimals,
      priceUsdE18: m.priceUsdE18,
      discountBps: order.discountBps,
      usdcDecimals: USDC_DECIMALS,
    });
  } catch (e) {
    return fail("payment", e instanceof PaymentError || e instanceof RangeError ? e.message : "The payment cannot be computed.");
  }
  const usdc = input.usdcMint;
  const mint = order.tokenMint;
  const received = ownerDelta(tx, order.seller, usdc);
  const buyerUsdc = ownerDelta(tx, order.buyer, usdc);
  const tokensIn = ownerDelta(tx, order.buyer, mint);
  const tokensOut = -ownerDelta(tx, order.seller, mint);
  result.usdcReceived = received;
  result.tokensReceived = tokensIn;
  const problems: string[] = [];
  if (settle.usdcMint !== usdc) problems.push(`${layout.name} used USDC mint ${settle.usdcMint}, not ${usdc}`);
  if (settle.tokenMint !== mint) problems.push(`${layout.name} used token mint ${settle.tokenMint}, not ${mint}`);
  if (settle.buyer !== order.buyer) problems.push(`${layout.name} names buyer ${settle.buyer}, the ${noun} records ${order.buyer}`);
  if (settle.seller !== order.seller) problems.push(`${layout.name} names seller ${settle.seller}, the ${noun} records ${order.seller}`);
  if (order.paymentUsdc !== expected) problems.push(`the ${noun} records ${order.paymentUsdc} base units, the formula gives ${expected}`);
  const max = result.maxPaymentUsdc!;
  const minimum = result.minProceedsUsdc!;
  if (expected > max) problems.push(`payment ${expected} exceeds the buyer's maximum ${max}`);
  if (expected < minimum) problems.push(`payment ${expected} is below the seller's minimum ${minimum}`);
  if (kind === "deal") {
    // The tokens leave the deal's vault (owned by the deal PDA) for the buyer.
    const vaultOut = -ownerDelta(tx, order.address, mint);
    if (vaultOut !== order.tokenAmount) problems.push(`the deal's vault released ${vaultOut} token base units, expected ${order.tokenAmount}`);
    result.usdcPaid = -buyerUsdc;
    if (order.buyer !== order.seller) {
      if (received !== expected) problems.push(`the seller's USDC changed by ${received}, expected +${expected}`);
      if (-buyerUsdc !== expected) problems.push(`the buyer's USDC changed by ${buyerUsdc}, expected -${expected}`);
      if (tokensIn !== order.tokenAmount) problems.push(`the buyer received ${tokensIn} token base units, expected ${order.tokenAmount}`);
    }
  } else {
    // USDC leaves the bid's escrow (owned by the bid PDA): payment to the seller, the rest back to the buyer.
    const escrowOut = -ownerDelta(tx, order.address, usdc);
    result.usdcPaid = escrowOut - buyerUsdc;
    if (escrowOut !== max) problems.push(`the escrow released ${escrowOut} USDC base units, expected all ${max}`);
    if (order.buyer !== order.seller) {
      if (received !== expected) problems.push(`the seller's USDC changed by ${received}, expected +${expected}`);
      if (buyerUsdc !== max - expected) problems.push(`the buyer's refund was ${buyerUsdc}, expected ${max - expected}`);
      if (tokensIn !== order.tokenAmount) problems.push(`the buyer received ${tokensIn} token base units, expected ${order.tokenAmount}`);
      if (tokensOut !== order.tokenAmount) problems.push(`the seller delivered ${tokensOut} token base units, expected ${order.tokenAmount}`);
    }
  }
  if (problems.length > 0) return fail("payment", `${problems.map((p, i) => (i === 0 ? p[0]!.toUpperCase() + p.slice(1) : p)).join("; ")}.`);
  const delivered =
    order.buyer === order.seller
      ? "buyer and seller are the same wallet, so only the escrow movement is compared"
      : `the buyer received exactly ${order.tokenAmount} token base units`;
  pass(
    "payment",
    `${expected} USDC base units: recomputed, recorded, within the buyer's maximum ${max} and the seller's minimum ${minimum}, ` +
      `and moved to the seller; ${delivered}.`,
  );

  // 6. The logged record: the same message, signer and pool list.
  const logged = input.logged;
  if (logged === null) {
    skip("pools", "The attestation log has no record for this signature, so the pool list cannot be checked.");
    skip("sources", "Not checked: there is no logged record.");
    skip("provenance", "Not checked: there is no logged record.");
    result.verdict = "partial";
    return result;
  }
  const bound = m.method === ATTESTATION.METHOD_CANDLE_VWAP_BOUND;
  if (logged.messageHex.toLowerCase() !== result.messageHex) return fail("pools", "The logged message differs from the one in the transaction.");
  if (logged.attester !== result.attester) {
    return fail("pools", `The log names signer ${logged.attester}; the transaction was signed by ${result.attester}.`);
  }
  if (enginesForMessage(m).length === 0) return fail("pools", `The message names method ${m.method}, which this page does not know.`);
  let loggedPools: PoolEntry[];
  let hash: Uint8Array;
  try {
    loggedPools = poolEntriesFromReport(logged.report.pools);
    hash = poolsHash(loggedPools);
    if (bound) hash = boundHash(hash, loggedDigests(logged), logged.report.evaluatedAt);
  } catch (e) {
    return fail(
      "pools",
      e instanceof PoolsHashError || e instanceof RangeError ? `The logged pool list or evidence is malformed: ${e.message}` : "The logged pool list is malformed.",
    );
  }
  if (loggedPools.length !== m.poolCount) return fail("pools", `The log lists ${loggedPools.length} pools; the message says ${m.poolCount}.`);
  if (!same(hash, m.poolsHash)) {
    const what = bound ? "The logged pools, response digests, fetch times and evaluation time" : "The logged pools";
    return fail("pools", `${what} hash to ${bytesToHex(hash)}; the message signs ${bytesToHex(m.poolsHash)}.`);
  }
  const plural = m.poolCount === 1 ? "" : "s";
  pass(
    "pools",
    bound
      ? `Same message and signer; ${m.poolCount} logged pool${plural}, the ${logged.sourceHashes.length} logged response digests and fetch times, ` +
          `the evaluation time ${logged.report.evaluatedAt} and engine 3 hash to ${bytesToHex(hash)}, the signed value (method 2).`
      : `Same message and signer; ${m.poolCount} logged pool${plural} hash to ${bytesToHex(hash)}, the signed value.`,
  );

  // 7. The raw responses: hashes, then the guards recomputed on them.
  if (input.sources === null || (input.sources.length === 0 && logged.sourceHashes.length > 0)) {
    const why = input.sources === null ? "could not be downloaded" : "are not stored in the log for this record";
    skip("sources", `The logged responses ${why}, so their hashes were not checked and the guards were not recomputed.`);
    skip("provenance", "Not checked: the responses were not available.");
    result.verdict = "partial";
    return result;
  }
  const hashes = checkSourceHashes(logged, input.sources);
  if (hashes.mismatched.length > 0) {
    return fail("sources", `${hashes.matched} of ${hashes.total} responses match their logged hashes. Mismatched: ${hashes.mismatched.join(", ")}.`);
  }
  if (!(input.exactJson ?? jsonSourceSupported())) {
    skip(
      "sources",
      `${PARTIAL_NO_EXACT_JSON} All ${hashes.total} responses hash to the logged values, but the guards were not recomputed on them.`,
    );
    skip("provenance", "Not checked: the guards could not be recomputed in this browser.");
    result.verdict = "partial";
    return result;
  }
  const re = recomputeFromSources({ sources: input.sources, logged, message: m, tokenDecimals: order.tokenDecimals });
  result.recomputed = re.report;
  if (re.status === "fail") return fail("sources", `All ${hashes.total} responses match their logged hashes, but: ${re.detail}`);
  pass("sources", `All ${hashes.total} responses hash to the logged values. ${re.detail}`);

  // 8. Provenance.
  if (!bound) {
    skip("provenance", PROVENANCE_PARTIAL);
    result.verdict = "partial";
    return result;
  }
  pass(
    "provenance",
    `Method 2: the signed pools_hash commits to the ${hashes.total} responses checked above (by SHA-256 and fetch time), ` +
      `the evaluation time and the guard engine, so they are the evidence the signer priced from, not a log assembled later.`,
  );
  result.verdict = "verified";
  result.ok = true;
  return result;
}

// ---------------------------------------------------------------------------
// Finding the settlement transaction
// ---------------------------------------------------------------------------

/** Signatures read per getSignaturesForAddress page. */
export const SIGNATURE_PAGE = 100;
/** At most this many signatures are scanned before giving up. */
export const MAX_SIGNATURES_SCANNED = 10_000;
/**
 * With `settledAt` known, only transactions whose blockTime is within this
 * many seconds of it can be the settlement (the program records settled_at
 * from the clock of the settling slot; blockTime is that slot's time). Older
 * pages end the scan; newer rows are skipped without fetching them. 120 s is
 * twice the attestation lifetime: a settlement lands inside its validity window.
 */
export const SETTLEMENT_TIME_SLACK_SECS = 120;

export interface FindOptions {
  /** A signature already known to hold the settlement (the one this browser just sent); checked first. */
  knownSignature?: string | null;
  /** Upper bound on signatures scanned; default MAX_SIGNATURES_SCANNED. */
  maxSignatures?: number;
  /**
   * The order's settled_at (unix seconds, from the order account). When given,
   * rows newer than settledAt + SETTLEMENT_TIME_SLACK_SECS are skipped unread
   * and the scan stops at the first row older than settledAt - slack, so a
   * flood of transactions after the settlement cannot hide it.
   */
  settledAt?: bigint | number | null;
  /**
   * Retries when nothing is found yet: a transaction sent moments ago may not
   * be indexed by the RPC node. Delays in milliseconds; default none.
   */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

type SignatureRpc = Pick<SolanaRpc, "call" | "getTransactionJson">;

async function signaturePage(rpc: SignatureRpc, address: string, limit: number, before: string | null) {
  const rows = await rpc.call<{ signature: string; err: unknown; blockTime?: number | null }[]>("getSignaturesForAddress", [
    address,
    { limit, commitment: "confirmed", ...(before === null ? {} : { before }) },
  ]);
  if (!Array.isArray(rows)) throw new TransactionShapeError("getSignaturesForAddress did not return an array");
  return rows.map((r) => ({
    signature: r.signature,
    failed: r.err !== null && r.err !== undefined,
    blockTime: typeof r.blockTime === "number" ? r.blockTime : null,
  }));
}

async function settlementIn(rpc: SignatureRpc, signature: string, programId: string, kind: OrderKind, order: string) {
  const raw = await rpc.getTransactionJson(signature);
  if (raw === null || raw === undefined) return null;
  const tx = parseTransactionResponse(raw, signature);
  return !tx.failed && findSettleInstruction(tx, programId, kind, order) >= 0 ? tx : null;
}

/**
 * The successful transaction that settled `order` (take for a deal, fill_bid
 * for a bid), or null. Checks `knownSignature` first, then pages backwards
 * (`before`) through the order address's signatures, newest first, so a flood
 * of unrelated transactions touching the address cannot hide the settlement.
 * With `settledAt`, only rows within SETTLEMENT_TIME_SLACK_SECS of it are
 * read, and the scan ends once the pages are older than that. Stops at the
 * first successful settlement or after `maxSignatures` (default 10,000).
 */
export async function findSettlementTransaction(
  rpc: SignatureRpc,
  programId: string,
  kind: OrderKind,
  order: string,
  opts: FindOptions = {},
): Promise<ParsedTransaction | null> {
  const max = opts.maxSignatures ?? MAX_SIGNATURES_SCANNED;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delays = opts.retryDelaysMs ?? [];
  for (let attempt = 0; ; attempt++) {
    if (opts.knownSignature) {
      const tx = await settlementIn(rpc, opts.knownSignature, programId, kind, order);
      if (tx) return tx;
    }
    const settled = opts.settledAt === undefined || opts.settledAt === null ? null : Number(opts.settledAt);
    let before: string | null = null;
    let scanned = 0;
    let passedWindow = false;
    while (scanned < max && !passedWindow) {
      const want = Math.min(SIGNATURE_PAGE, max - scanned);
      const page = await signaturePage(rpc, order, want, before);
      for (const { signature, failed, blockTime } of page) {
        if (settled !== null && blockTime !== null) {
          if (blockTime < settled - SETTLEMENT_TIME_SLACK_SECS) {
            passedWindow = true;
            break;
          }
          if (blockTime > settled + SETTLEMENT_TIME_SLACK_SECS) continue;
        }
        if (failed || signature === opts.knownSignature) continue;
        const tx = await settlementIn(rpc, signature, programId, kind, order);
        if (tx) return tx;
      }
      scanned += page.length;
      if (page.length < want) break;
      before = page[page.length - 1]!.signature;
    }
    if (attempt >= delays.length) return null;
    await sleep(delays[attempt]!);
  }
}
