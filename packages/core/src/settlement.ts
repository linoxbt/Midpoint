/**
 * "Verify it yourself": re-checks a settled deal from public data only.
 *
 * Runs in the browser with no trust in the Midpoint server. The inputs are
 * the settlement transaction and the deal and config accounts, all read
 * straight from an RPC node, plus (for step 6 only) the pool list from the
 * attestation log. A wrong pool list cannot pass step 6: its hash must equal
 * the pools_hash inside the signed message.
 *
 * The steps follow the spec's verification page section:
 *  1. Find `take` and the Ed25519 instruction before it; extract the message,
 *     signature and public key, applying the same rules as the program.
 *  2. Verify the signature.
 *  3. The public key equals config.attester, read from chain.
 *  4. Decode the 232 bytes; check genesis hash, program, deal, mint and
 *     created_at against chain data, and the digest stored on the deal.
 *  5. Recompute the payment with the shared formula; compare it to the deal's
 *     settlement record and to the USDC that moved in the transaction.
 *  6. Recompute pools_hash from the logged pool list.
 *
 * The module needs no Solana SDK: transactions come from the JSON-RPC
 * `getTransaction` response with `encoding: "json"`.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { base58Decode, base58Encode } from "./base58";
import { CodedError } from "./errors";
import { ED25519_PROGRAM_ID, discriminator, encodeAttestationArgs } from "./instructions";
import { type AttestationMessage, MessageError, decodeMessage, messageDigest } from "./message";
import { MESSAGE_LEN, USDC_DECIMALS } from "./onchain";
import { configPda } from "./pda";
import { type PoolEntry, PoolsHashError, poolsHash } from "./pools";
import { PaymentError, paymentUsdc } from "./math";
import type { ConfigAccount, DealAccount, SolanaRpc } from "./solana";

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
// The take instruction
// ---------------------------------------------------------------------------

const TAKE_DISCRIMINATOR = discriminator("take");
/** Account positions in `take` (instructions.ts and the IDL). */
const TAKE_ACCOUNT = { buyer: 0, config: 1, deal: 2, seller: 3, tokenMint: 4, usdcMint: 7 } as const;
/** discriminator, max_payment_usdc (u64), then AttestationArgs: u128 u64 u8 [32] u8 u8 u32 i64 i64. */
const ATTESTATION_ARGS_LEN = 16 + 8 + 1 + 32 + 1 + 1 + 4 + 8 + 8;
const TAKE_ARGS_LEN = 8 + 8 + ATTESTATION_ARGS_LEN;

export function isTakeInstruction(ix: TxInstruction, programId: string): boolean {
  return ix.programId === programId && ix.data.length >= 8 && TAKE_DISCRIMINATOR.every((b, i) => ix.data[i] === b);
}

/** Index of the top-level `take` for `deal`, or -1. */
export function findTake(tx: ParsedTransaction, programId: string, deal: string): number {
  return tx.instructions.findIndex((ix) => isTakeInstruction(ix, programId) && ix.accounts[TAKE_ACCOUNT.deal] === deal);
}

export interface DecodedTake {
  buyer: string;
  config: string;
  deal: string;
  seller: string;
  tokenMint: string;
  usdcMint: string;
  maxPaymentUsdc: bigint;
  /** The AttestationArgs bytes exactly as passed (79 bytes). */
  argsBytes: Uint8Array;
}

export function decodeTake(ix: TxInstruction): DecodedTake {
  if (ix.data.length !== TAKE_ARGS_LEN) throw new TransactionShapeError(`take data is ${ix.data.length} bytes, expected ${TAKE_ARGS_LEN}`);
  if (ix.accounts.length < 13) throw new TransactionShapeError("take has too few accounts");
  const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  const at = (i: number) => ix.accounts[i]!;
  return {
    buyer: at(TAKE_ACCOUNT.buyer),
    config: at(TAKE_ACCOUNT.config),
    deal: at(TAKE_ACCOUNT.deal),
    seller: at(TAKE_ACCOUNT.seller),
    tokenMint: at(TAKE_ACCOUNT.tokenMint),
    usdcMint: at(TAKE_ACCOUNT.usdcMint),
    maxPaymentUsdc: view.getBigUint64(8, true),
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
 * this instruction, a 232-byte message. Returns null with a reason otherwise.
 */
export function extractEd25519(ix: TxInstruction): Ed25519Parts | string {
  if (ix.programId !== ED25519_PROGRAM_ID) return "the instruction before take is not an Ed25519 verify instruction";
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
// Verification
// ---------------------------------------------------------------------------

export type StepId = "extract" | "signature" | "attester" | "message" | "payment" | "pools";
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
  dealAddress: string;
  deal: DealAccount;
  config: ConfigAccount;
  /** Genesis hash the program is built for (the cluster's). */
  expectedGenesisHash: string;
  /**
   * The genesis hash the RPC node reports, or null when deliberately not
   * compared (a local validator running the devnet build).
   */
  chainGenesisHash: string | null;
  /** Pool list from the attestation log; null when the log has no record. */
  loggedPools: readonly PoolEntry[] | null;
}

export interface VerifyResult {
  ok: boolean;
  steps: VerifyStep[];
  /** Decoded parts, present once step 1 passed. */
  message: AttestationMessage | null;
  messageHex: string | null;
  signatureHex: string | null;
  attester: string | null;
  maxPaymentUsdc: bigint | null;
  usdcPaid: bigint | null;
  usdcReceived: bigint | null;
}

const LABELS: Record<StepId, string> = {
  extract: "Signed message found in the settlement transaction",
  signature: "Ed25519 signature is valid",
  attester: "Signer is the attester set in the program config",
  message: "Message is bound to this deal, program and cluster",
  payment: "Payment matches the shared formula and the USDC transfer",
  pools: "Pool list hashes to the signed pools_hash",
};

const ORDER: StepId[] = ["extract", "signature", "attester", "message", "payment", "pools"];

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Runs every step; later steps are skipped once one fails, so the first failure is the answer. */
export function verifySettlement(input: VerifyInput): VerifyResult {
  const { tx, deal, config, dealAddress, programId } = input;
  const steps: VerifyStep[] = [];
  const result: VerifyResult = {
    ok: false,
    steps,
    message: null,
    messageHex: null,
    signatureHex: null,
    attester: null,
    maxPaymentUsdc: null,
    usdcPaid: null,
    usdcReceived: null,
  };
  const pass = (id: StepId, detail: string) => steps.push({ id, label: LABELS[id], status: "pass", detail });
  const fail = (id: StepId, detail: string): VerifyResult => {
    steps.push({ id, label: LABELS[id], status: "fail", detail });
    for (const rest of ORDER.slice(ORDER.indexOf(id) + 1)) {
      steps.push({ id: rest, label: LABELS[rest], status: "skipped", detail: "Not checked: an earlier step failed." });
    }
    return result;
  };

  // 1. Extract.
  if (deal.status !== "Settled") return fail("extract", `The deal is ${deal.status}, not Settled.`);
  if (tx.failed) return fail("extract", "The transaction failed on-chain.");
  const takeAt = findTake(tx, programId, dealAddress);
  if (takeAt < 0) return fail("extract", "The transaction has no top-level take instruction for this deal.");
  if (takeAt === 0) return fail("extract", "No instruction precedes take.");
  let take: DecodedTake;
  try {
    take = decodeTake(tx.instructions[takeAt]!);
  } catch (e) {
    return fail("extract", (e as Error).message);
  }
  const parts = extractEd25519(tx.instructions[takeAt - 1]!);
  if (typeof parts === "string") return fail("extract", `${parts}.`);
  result.messageHex = bytesToHex(parts.message);
  result.signatureHex = bytesToHex(parts.signature);
  result.attester = base58Encode(parts.publicKey);
  result.maxPaymentUsdc = take.maxPaymentUsdc;
  pass("extract", `Instruction ${takeAt} is take; instruction ${takeAt - 1} verifies one signature over ${MESSAGE_LEN} bytes.`);

  // 2. Signature.
  let valid = false;
  try {
    valid = ed25519.verify(parts.signature, parts.message, parts.publicKey);
  } catch {
    valid = false;
  }
  if (!valid) return fail("signature", "The signature does not verify against the public key and message.");
  pass("signature", `Verified in this browser with @noble/curves for key ${result.attester}.`);

  // 3. Attester.
  const expectedConfig = configPda(programId)[0];
  if (take.config !== expectedConfig) return fail("attester", `take used config ${take.config}, not the program's ${expectedConfig}.`);
  if (result.attester !== config.attester) {
    return fail("attester", `Signed by ${result.attester}; the config's attester is ${config.attester}.`);
  }
  pass("attester", `Matches config.attester ${config.attester}, read from chain.`);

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
  if (m.deal !== dealAddress) mismatches.push(`deal ${m.deal} is not ${dealAddress}`);
  if (m.tokenMint !== deal.tokenMint) mismatches.push(`mint ${m.tokenMint} is not the deal's ${deal.tokenMint}`);
  if (m.createdAt !== deal.createdAt) mismatches.push(`created_at ${m.createdAt} is not the deal's ${deal.createdAt}`);
  if (!same(messageDigest(parts.message), deal.attestationDigest)) mismatches.push("its SHA-256 is not the digest stored on the deal");
  if (m.priceUsdE18 !== deal.priceUsdE18) mismatches.push(`price ${m.priceUsdE18} is not the deal's settled price ${deal.priceUsdE18}`);
  if (!same(encodeAttestationArgs(m), take.argsBytes)) mismatches.push("its fields differ from the arguments passed to take");
  if (deal.settledAt >= m.expiresAt) mismatches.push(`settled at ${deal.settledAt}, not before the attestation expired at ${m.expiresAt}`);
  if (deal.settledAt >= deal.expiresAt) mismatches.push(`settled at ${deal.settledAt}, not before the deal expired at ${deal.expiresAt}`);
  if (mismatches.length > 0) return fail("message", `The ${mismatches.join("; ")}.`);
  const genesisNote = input.chainGenesisHash === null ? " (local validator: compared with the build's cluster, not the node)" : "";
  pass("message", `Genesis hash${genesisNote}, program, deal, mint, created_at and digest all match chain data.`);

  // 5. Payment.
  let expected: bigint;
  try {
    expected = paymentUsdc({
      tokenAmount: deal.tokenAmount,
      tokenDecimals: deal.tokenDecimals,
      priceUsdE18: m.priceUsdE18,
      discountBps: deal.discountBps,
      usdcDecimals: USDC_DECIMALS,
    });
  } catch (e) {
    return fail("payment", e instanceof PaymentError || e instanceof RangeError ? e.message : "The payment cannot be computed.");
  }
  const usdc = config.usdcMint;
  const received = ownerDelta(tx, deal.seller, usdc);
  const paid = -ownerDelta(tx, deal.buyer, usdc);
  result.usdcReceived = received;
  result.usdcPaid = paid;
  const problems: string[] = [];
  if (take.usdcMint !== usdc) problems.push(`take used USDC mint ${take.usdcMint}, not the config's ${usdc}`);
  if (take.buyer !== deal.buyer) problems.push(`take was signed by ${take.buyer}, the deal records buyer ${deal.buyer}`);
  if (deal.paymentUsdc !== expected) problems.push(`the deal records ${deal.paymentUsdc} base units, the formula gives ${expected}`);
  if (deal.buyer !== deal.seller) {
    if (received !== expected) problems.push(`the seller's USDC changed by ${received}, expected +${expected}`);
    if (paid !== expected) problems.push(`the buyer's USDC changed by ${-paid}, expected -${expected}`);
  }
  if (expected > take.maxPaymentUsdc) problems.push(`payment ${expected} exceeds the buyer's maximum ${take.maxPaymentUsdc}`);
  if (expected < deal.minProceedsUsdc) problems.push(`payment ${expected} is below the seller's minimum ${deal.minProceedsUsdc}`);
  if (problems.length > 0) return fail("payment", `${problems.join("; ")}.`);
  pass("payment", `${expected} USDC base units: recomputed, recorded on the deal, and moved from buyer to seller.`);

  // 6. Pools.
  if (input.loggedPools === null) {
    steps.push({
      id: "pools",
      label: LABELS.pools,
      status: "skipped",
      detail:
        "The attestation log has no record for this digest, so the pool list cannot be checked. Steps 1 to 5 stand on chain data alone.",
    });
    result.ok = true;
    return result;
  }
  let hash: Uint8Array;
  try {
    hash = poolsHash(input.loggedPools);
  } catch (e) {
    return fail("pools", e instanceof PoolsHashError ? e.message : "The logged pool list is malformed.");
  }
  if (input.loggedPools.length !== m.poolCount) {
    return fail("pools", `The log lists ${input.loggedPools.length} pools; the message says ${m.poolCount}.`);
  }
  if (!same(hash, m.poolsHash)) {
    return fail("pools", `The logged pools hash to ${bytesToHex(hash)}; the message signs ${bytesToHex(m.poolsHash)}.`);
  }
  pass("pools", `${m.poolCount} logged pool${m.poolCount === 1 ? "" : "s"} hash to ${bytesToHex(hash)}, the signed value.`);
  result.ok = true;
  return result;
}

// ---------------------------------------------------------------------------
// Finding the settlement transaction
// ---------------------------------------------------------------------------

/**
 * The successful transaction that ran `take` on `deal`, or null. The deal PDA
 * appears in few transactions (create, then take or cancel), so a short scan
 * of its signatures suffices.
 */
export async function findSettlementTransaction(
  rpc: Pick<SolanaRpc, "getSignaturesForAddress" | "getTransactionJson">,
  programId: string,
  deal: string,
): Promise<ParsedTransaction | null> {
  const signatures = await rpc.getSignaturesForAddress(deal, 25);
  for (const { signature, failed } of signatures) {
    if (failed) continue;
    const raw = await rpc.getTransactionJson(signature);
    if (raw === null) continue;
    const tx = parseTransactionResponse(raw, signature);
    if (!tx.failed && findTake(tx, programId, deal) >= 0) return tx;
  }
  return null;
}
