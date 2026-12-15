/**
 * Instruction builders for the Midpoint program and the few system programs a
 * deal transaction needs, as plain data (no web3.js), so the browser, scripts
 * and tests share one encoder. Convert with `toWeb3Instruction` in the app.
 *
 * Account order, discriminators and argument layouts follow the program's IDL
 * (packages/core/idl/midpoint.json, the committed `anchor build` output);
 * test/instructions.test.ts checks every builder against it.
 */
import { sha256 } from "@noble/hashes/sha2.js";

import { base58Decode } from "./base58";
import type { AttestationArgs } from "./message";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  bidPda,
  bidVaultPda,
  configPda,
  dealPda,
  findProgramAddress,
  vaultPda,
} from "./pda";
import { SPL_TOKEN_PROGRAM_ID } from "./solana";

export interface AccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface Instruction {
  programId: string;
  keys: AccountMeta[];
  data: Uint8Array;
}

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const ED25519_PROGRAM_ID = "Ed25519SigVerify111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const INSTRUCTIONS_SYSVAR_ID = "Sysvar1nstructions1111111111111111111111111";
export const BPF_UPGRADEABLE_LOADER_ID = "BPFLoaderUpgradeab1e11111111111111111111111";

const w = (pubkey: string): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: string): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const signer = (pubkey: string, isWritable = true): AccountMeta => ({ pubkey, isSigner: true, isWritable });

/** Anchor instruction discriminator: sha256("global:<name>")[0..8]. */
export function discriminator(name: string): Uint8Array {
  return sha256(new TextEncoder().encode(`global:${name}`)).slice(0, 8);
}

// ---------------------------------------------------------------------------
// Borsh writer
// ---------------------------------------------------------------------------

class Writer {
  private chunks: Uint8Array[] = [];
  bytes(b: Uint8Array): this {
    this.chunks.push(b);
    return this;
  }
  u8(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new RangeError("u8 out of range");
    return this.bytes(Uint8Array.of(v));
  }
  u16(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new RangeError("u16 out of range");
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    return this.bytes(b);
  }
  u32(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new RangeError("u32 out of range");
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    return this.bytes(b);
  }
  u64(v: bigint): this {
    if (v < 0n || v >= 1n << 64n) throw new RangeError("u64 out of range");
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    return this.bytes(b);
  }
  i64(v: bigint): this {
    if (v < -(1n << 63n) || v >= 1n << 63n) throw new RangeError("i64 out of range");
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, v, true);
    return this.bytes(b);
  }
  u128(v: bigint): this {
    if (v < 0n || v >= 1n << 128n) throw new RangeError("u128 out of range");
    return this.u64(v & ((1n << 64n) - 1n)).u64(v >> 64n);
  }
  bool(v: boolean): this {
    return this.u8(v ? 1 : 0);
  }
  pubkey(v: string): this {
    const b = base58Decode(v);
    if (b.length !== 32) throw new RangeError(`not a 32-byte address: ${v}`);
    return this.bytes(b);
  }
  option<T>(v: T | null | undefined, write: (v: T) => void): this {
    if (v === null || v === undefined) return this.u8(0);
    this.u8(1);
    write(v);
    return this;
  }
  done(): Uint8Array {
    const out = new Uint8Array(this.chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}

const ix = (name: string) => new Writer().bytes(discriminator(name));

// ---------------------------------------------------------------------------
// Midpoint
// ---------------------------------------------------------------------------

/** The ProgramData account of an upgradeable program. */
export function programDataAddress(programId: string): string {
  return findProgramAddress([base58Decode(programId)], BPF_UPGRADEABLE_LOADER_ID)[0];
}

export function initializeConfig(p: { programId: string; authority: string; attester: string; usdcMint: string }): Instruction {
  return {
    programId: p.programId,
    keys: [signer(p.authority), w(configPda(p.programId)[0]), r(p.programId), r(programDataAddress(p.programId)), r(SYSTEM_PROGRAM_ID)],
    data: ix("initialize_config").pubkey(p.attester).pubkey(p.usdcMint).done(),
  };
}

/** Upgrade authority only: replace a lost attester key at once (no rotation delay). */
export function recoverAttester(p: { programId: string; authority: string; attester: string }): Instruction {
  return {
    programId: p.programId,
    keys: [signer(p.authority, false), w(configPda(p.programId)[0]), r(p.programId), r(programDataAddress(p.programId))],
    data: ix("recover_attester").pubkey(p.attester).done(),
  };
}

export function setConfig(p: {
  programId: string;
  admin: string;
  attester?: string | null;
  paused?: boolean | null;
  newAdmin?: string | null;
}): Instruction {
  const d = ix("set_config");
  d.option(p.attester, (v) => d.pubkey(v));
  d.option(p.paused, (v) => d.bool(v));
  d.option(p.newAdmin, (v) => d.pubkey(v));
  return { programId: p.programId, keys: [signer(p.admin, false), w(configPda(p.programId)[0])], data: d.done() };
}

export interface CreateDealParams {
  programId: string;
  seller: string;
  dealId: bigint;
  tokenMint: string;
  tokenProgram: string;
  tokenAmount: bigint;
  minProceedsUsdc: bigint;
  discountBps: number;
  expiresAt: bigint;
  allowedBuyer: string | null;
  /** Defaults to the seller's associated token account. */
  sellerTokenAccount?: string;
}

export function createDeal(p: CreateDealParams): Instruction {
  const [deal] = dealPda(p.programId, p.seller, p.dealId);
  const d = ix("create_deal").u64(p.dealId).u64(p.tokenAmount).u64(p.minProceedsUsdc).u16(p.discountBps).i64(p.expiresAt);
  d.option(p.allowedBuyer, (v) => d.pubkey(v));
  return {
    programId: p.programId,
    keys: [
      signer(p.seller),
      r(configPda(p.programId)[0]),
      w(deal),
      r(p.tokenMint),
      w(vaultPda(p.programId, deal)[0]),
      w(p.sellerTokenAccount ?? associatedTokenAddress(p.seller, p.tokenMint, p.tokenProgram)),
      r(p.tokenProgram),
      r(SYSTEM_PROGRAM_ID),
    ],
    data: d.done(),
  };
}

/** Attestation arguments as `take` encodes them (field order of AttestationArgs in the IDL). */
export function encodeAttestationArgs(a: AttestationArgs): Uint8Array {
  if (a.poolsHash.length !== 32) throw new RangeError("poolsHash must be 32 bytes");
  return new Writer()
    .u128(a.priceUsdE18)
    .u64(a.liquidityUsdCents)
    .u8(a.poolCount)
    .bytes(a.poolsHash)
    .u8(a.method)
    .u8(a.flags)
    .u32(a.windowSecs)
    .i64(a.issuedAt)
    .i64(a.expiresAt)
    .done();
}

export interface TakeParams {
  programId: string;
  buyer: string;
  deal: string;
  seller: string;
  tokenMint: string;
  tokenProgram: string;
  usdcMint: string;
  maxPaymentUsdc: bigint;
  args: AttestationArgs;
}

export function take(p: TakeParams): Instruction {
  return {
    programId: p.programId,
    keys: [
      signer(p.buyer),
      r(configPda(p.programId)[0]),
      w(p.deal),
      w(p.seller),
      r(p.tokenMint),
      w(vaultPda(p.programId, p.deal)[0]),
      w(associatedTokenAddress(p.buyer, p.tokenMint, p.tokenProgram)),
      r(p.usdcMint),
      w(associatedTokenAddress(p.buyer, p.usdcMint, SPL_TOKEN_PROGRAM_ID)),
      w(associatedTokenAddress(p.seller, p.usdcMint, SPL_TOKEN_PROGRAM_ID)),
      r(p.tokenProgram),
      r(SPL_TOKEN_PROGRAM_ID),
      r(INSTRUCTIONS_SYSVAR_ID),
    ],
    data: ix("take").u64(p.maxPaymentUsdc).bytes(encodeAttestationArgs(p.args)).done(),
  };
}

export function cancel(p: { programId: string; seller: string; deal: string; tokenMint: string; tokenProgram: string }): Instruction {
  return {
    programId: p.programId,
    keys: [
      signer(p.seller),
      w(p.deal),
      r(p.tokenMint),
      w(vaultPda(p.programId, p.deal)[0]),
      w(associatedTokenAddress(p.seller, p.tokenMint, p.tokenProgram)),
      r(p.tokenProgram),
    ],
    data: ix("cancel").done(),
  };
}

// ---------------------------------------------------------------------------
// Bids: the buyer escrows USDC, a seller fills at the attested price
// ---------------------------------------------------------------------------

export interface CreateBidParams {
  programId: string;
  buyer: string;
  bidId: bigint;
  tokenMint: string;
  usdcMint: string;
  tokenAmount: bigint;
  maxPaymentUsdc: bigint;
  discountBps: number;
  expiresAt: bigint;
  allowedSeller: string | null;
}

export function createBid(p: CreateBidParams): Instruction {
  const [bid] = bidPda(p.programId, p.buyer, p.bidId);
  const d = ix("create_bid").u64(p.bidId).u64(p.tokenAmount).u64(p.maxPaymentUsdc).u16(p.discountBps).i64(p.expiresAt);
  d.option(p.allowedSeller, (v) => d.pubkey(v));
  return {
    programId: p.programId,
    keys: [
      signer(p.buyer),
      r(configPda(p.programId)[0]),
      w(bid),
      r(p.tokenMint),
      r(p.usdcMint),
      w(bidVaultPda(p.programId, bid)[0]),
      w(associatedTokenAddress(p.buyer, p.usdcMint, SPL_TOKEN_PROGRAM_ID)),
      r(SPL_TOKEN_PROGRAM_ID),
      r(SYSTEM_PROGRAM_ID),
    ],
    data: d.done(),
  };
}

export interface FillBidParams {
  programId: string;
  seller: string;
  bid: string;
  buyer: string;
  tokenMint: string;
  tokenProgram: string;
  usdcMint: string;
  minProceedsUsdc: bigint;
  args: AttestationArgs;
}

export function fillBid(p: FillBidParams): Instruction {
  return {
    programId: p.programId,
    keys: [
      signer(p.seller),
      r(configPda(p.programId)[0]),
      w(p.bid),
      w(p.buyer),
      r(p.tokenMint),
      w(bidVaultPda(p.programId, p.bid)[0]),
      w(associatedTokenAddress(p.seller, p.tokenMint, p.tokenProgram)),
      w(associatedTokenAddress(p.buyer, p.tokenMint, p.tokenProgram)),
      r(p.usdcMint),
      w(associatedTokenAddress(p.seller, p.usdcMint, SPL_TOKEN_PROGRAM_ID)),
      w(associatedTokenAddress(p.buyer, p.usdcMint, SPL_TOKEN_PROGRAM_ID)),
      r(p.tokenProgram),
      r(SPL_TOKEN_PROGRAM_ID),
      r(INSTRUCTIONS_SYSVAR_ID),
    ],
    data: ix("fill_bid").u64(p.minProceedsUsdc).bytes(encodeAttestationArgs(p.args)).done(),
  };
}

/** No Config account: a refund must work even if the Config cannot be read. */
export function cancelBid(p: { programId: string; buyer: string; bid: string; usdcMint: string }): Instruction {
  return {
    programId: p.programId,
    keys: [
      signer(p.buyer),
      w(p.bid),
      w(bidVaultPda(p.programId, p.bid)[0]),
      r(p.usdcMint),
      w(associatedTokenAddress(p.buyer, p.usdcMint, SPL_TOKEN_PROGRAM_ID)),
      r(SPL_TOKEN_PROGRAM_ID),
    ],
    data: ix("cancel_bid").done(),
  };
}

// ---------------------------------------------------------------------------
// Ed25519, associated token accounts, compute budget
// ---------------------------------------------------------------------------

const ED25519_HEADER = 16;
const CURRENT_INSTRUCTION = 0xffff;

/**
 * A one-signature Ed25519 verify instruction with every offset pointing into
 * itself (index u16::MAX), in the layout `take` checks (see ed25519.rs).
 */
export function ed25519Verify(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Instruction {
  if (publicKey.length !== 32) throw new RangeError("public key must be 32 bytes");
  if (signature.length !== 64) throw new RangeError("signature must be 64 bytes");
  const pkOffset = ED25519_HEADER;
  const sigOffset = pkOffset + 32;
  const msgOffset = sigOffset + 64;
  const data = new Writer()
    .u8(1)
    .u8(0)
    .u16(sigOffset)
    .u16(CURRENT_INSTRUCTION)
    .u16(pkOffset)
    .u16(CURRENT_INSTRUCTION)
    .u16(msgOffset)
    .u16(message.length)
    .u16(CURRENT_INSTRUCTION)
    .bytes(publicKey)
    .bytes(signature)
    .bytes(message)
    .done();
  return { programId: ED25519_PROGRAM_ID, keys: [], data };
}

/** CreateIdempotent: creates `owner`'s associated token account for `mint` if it does not exist. */
export function createAssociatedTokenAccountIdempotent(p: {
  payer: string;
  owner: string;
  mint: string;
  tokenProgram: string;
}): Instruction {
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      signer(p.payer),
      w(associatedTokenAddress(p.owner, p.mint, p.tokenProgram)),
      r(p.owner),
      r(p.mint),
      r(SYSTEM_PROGRAM_ID),
      r(p.tokenProgram),
    ],
    data: Uint8Array.of(1),
  };
}

export function setComputeUnitLimit(units: number): Instruction {
  return { programId: COMPUTE_BUDGET_PROGRAM_ID, keys: [], data: new Writer().u8(2).u32(units).done() };
}

export function setComputeUnitPrice(microLamports: bigint): Instruction {
  return { programId: COMPUTE_BUDGET_PROGRAM_ID, keys: [], data: new Writer().u8(3).u64(microLamports).done() };
}

/**
 * The full `take` transaction body, in the order the spec requires:
 * compute budget, idempotent ATA creation (buyer token, seller USDC),
 * Ed25519 verify, take. The verify instruction must sit immediately before take.
 */
export function takeTransactionInstructions(
  p: TakeParams & { attesterPubkey: Uint8Array; signature: Uint8Array; message: Uint8Array; computeUnits?: number },
): Instruction[] {
  return [
    setComputeUnitLimit(p.computeUnits ?? 120_000),
    createAssociatedTokenAccountIdempotent({ payer: p.buyer, owner: p.buyer, mint: p.tokenMint, tokenProgram: p.tokenProgram }),
    createAssociatedTokenAccountIdempotent({ payer: p.buyer, owner: p.seller, mint: p.usdcMint, tokenProgram: SPL_TOKEN_PROGRAM_ID }),
    ed25519Verify(p.attesterPubkey, p.signature, p.message),
    take(p),
  ];
}

/**
 * The full `fill_bid` transaction body: compute budget, idempotent ATA
 * creation (buyer's token account, seller's USDC account, both paid by the
 * seller), Ed25519 verify, fill_bid. The verify must sit immediately before.
 */
export function fillBidTransactionInstructions(
  p: FillBidParams & { attesterPubkey: Uint8Array; signature: Uint8Array; message: Uint8Array; computeUnits?: number },
): Instruction[] {
  return [
    // Up to three account creations on top of the fill itself.
    setComputeUnitLimit(p.computeUnits ?? 160_000),
    createAssociatedTokenAccountIdempotent({ payer: p.seller, owner: p.buyer, mint: p.tokenMint, tokenProgram: p.tokenProgram }),
    createAssociatedTokenAccountIdempotent({ payer: p.seller, owner: p.seller, mint: p.usdcMint, tokenProgram: SPL_TOKEN_PROGRAM_ID }),
    // The buyer may have closed their emptied USDC account after escrowing; the refund needs it.
    createAssociatedTokenAccountIdempotent({ payer: p.seller, owner: p.buyer, mint: p.usdcMint, tokenProgram: SPL_TOKEN_PROGRAM_ID }),
    ed25519Verify(p.attesterPubkey, p.signature, p.message),
    fillBid(p),
  ];
}

/**
 * The `cancel` transaction: recreate the seller's token account if they
 * closed it after escrowing their whole balance (wallets offer to close empty
 * accounts), then cancel. The program needs that account to return the tokens.
 */
export function cancelTransactionInstructions(p: Parameters<typeof cancel>[0]): Instruction[] {
  return [
    createAssociatedTokenAccountIdempotent({ payer: p.seller, owner: p.seller, mint: p.tokenMint, tokenProgram: p.tokenProgram }),
    cancel(p),
  ];
}

/** The `cancel_bid` transaction: recreate the buyer's USDC account if it was closed, then cancel. */
export function cancelBidTransactionInstructions(p: Parameters<typeof cancelBid>[0]): Instruction[] {
  return [
    createAssociatedTokenAccountIdempotent({ payer: p.buyer, owner: p.buyer, mint: p.usdcMint, tokenProgram: SPL_TOKEN_PROGRAM_ID }),
    cancelBid(p),
  ];
}

/**
 * The `create_deal` transaction. It also creates the seller's USDC account
 * (idempotent, paid by the seller, who needs it to be paid): the take
 * transaction then usually skips that creation and stays further from the
 * size limit.
 */
export function createDealTransactionInstructions(p: CreateDealParams & { usdcMint: string }): Instruction[] {
  return [
    createAssociatedTokenAccountIdempotent({ payer: p.seller, owner: p.seller, mint: p.usdcMint, tokenProgram: SPL_TOKEN_PROGRAM_ID }),
    createDeal(p),
  ];
}

/**
 * The `create_bid` transaction. It also creates the buyer's account for the
 * token they are buying (idempotent, paid by the buyer, who receives into it),
 * so the fill transaction, the largest Midpoint sends, usually skips it.
 */
export function createBidTransactionInstructions(p: CreateBidParams & { tokenProgram: string }): Instruction[] {
  return [
    createAssociatedTokenAccountIdempotent({ payer: p.buyer, owner: p.buyer, mint: p.tokenMint, tokenProgram: p.tokenProgram }),
    createBid(p),
  ];
}

/** The account an idempotent ATA creation would create, or null for any other instruction. */
export function createdAssociatedAccount(i: Instruction): string | null {
  return i.programId === ASSOCIATED_TOKEN_PROGRAM_ID && i.data.length === 1 && i.data[0] === 1 ? (i.keys[1]?.pubkey ?? null) : null;
}

/**
 * Drops idempotent ATA creations for accounts that already exist: they would
 * do nothing, and each costs transaction bytes (the fill transaction is near
 * the 1,232-byte limit). If an account is closed between the check and the
 * send, the transaction fails as a whole and a retry recreates it.
 */
export function withoutExistingAccountCreations(instructions: readonly Instruction[], exists: (address: string) => boolean): Instruction[] {
  return instructions.filter((i) => {
    const created = createdAssociatedAccount(i);
    return created === null || !exists(created);
  });
}

/** Most bytes a serialized transaction may take (the network's packet limit). */
export const MAX_TRANSACTION_BYTES = 1232;

const compactLength = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3);

/**
 * Bytes of a signed legacy transaction holding these instructions, with
 * `feePayer` paying: signatures, header, account keys, blockhash and the
 * compiled instructions, as web3.js `Transaction.serialize` lays them out.
 */
export function legacyTransactionSize(instructions: readonly Instruction[], feePayer: string): number {
  const keys = new Map<string, { signer: boolean }>([[feePayer, { signer: true }]]);
  for (const i of instructions) {
    for (const k of i.keys) {
      const seen = keys.get(k.pubkey);
      keys.set(k.pubkey, { signer: (seen?.signer ?? false) || k.isSigner });
    }
    if (!keys.has(i.programId)) keys.set(i.programId, { signer: false });
  }
  const signers = [...keys.values()].filter((k) => k.signer).length;
  let size =
    compactLength(signers) + 64 * signers + 3 + compactLength(keys.size) + 32 * keys.size + 32 + compactLength(instructions.length);
  for (const i of instructions) {
    size += 1 + compactLength(i.keys.length) + i.keys.length + compactLength(i.data.length) + i.data.length;
  }
  return size;
}
