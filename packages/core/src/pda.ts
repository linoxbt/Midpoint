/**
 * Program-derived addresses: Solana's find_program_address, and Midpoint's
 * PDAs (config, deal and its vault, bid and its USDC vault). Seeds mirror programs/midpoint/src/constants.rs
 * and the IDL; test/instructions.test.ts checks both.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { base58Decode, base58Encode } from "./base58";

const PDA_MARKER = new TextEncoder().encode("ProgramDerivedAddress");
const MAX_SEED_LEN = 32;
const MAX_SEEDS = 16;

export const CONFIG_SEED = new TextEncoder().encode("config");
export const DEAL_SEED = new TextEncoder().encode("deal");
export const VAULT_SEED = new TextEncoder().encode("vault");
export const BID_SEED = new TextEncoder().encode("bid");
export const BID_VAULT_SEED = new TextEncoder().encode("bid_vault");

function key(name: string, value: string): Uint8Array {
  const bytes = base58Decode(value);
  if (bytes.length !== 32) throw new RangeError(`${name} must be a 32-byte address`);
  return bytes;
}

/** True when the 32 bytes decode to a point on ed25519 (so cannot be a PDA). */
export function isOnCurve(bytes: Uint8Array): boolean {
  try {
    // zip215 decoding accepts non-canonical encodings, like curve25519-dalek's decompress.
    ed25519.Point.fromBytes(bytes, true);
    return true;
  } catch {
    return false;
  }
}

/** create_program_address: sha256(seeds || programId || "ProgramDerivedAddress"); null when on the curve. */
export function createProgramAddress(seeds: readonly Uint8Array[], programId: string): string | null {
  if (seeds.length > MAX_SEEDS) throw new RangeError(`at most ${MAX_SEEDS} seeds`);
  for (const s of seeds) if (s.length > MAX_SEED_LEN) throw new RangeError(`seed longer than ${MAX_SEED_LEN} bytes`);
  const h = sha256.create();
  for (const s of seeds) h.update(s);
  h.update(key("programId", programId));
  h.update(PDA_MARKER);
  const out = h.digest();
  return isOnCurve(out) ? null : base58Encode(out);
}

/** find_program_address: the highest bump (255 down) whose address is off the curve. */
export function findProgramAddress(seeds: readonly Uint8Array[], programId: string): [string, number] {
  for (let bump = 255; bump >= 0; bump--) {
    const address = createProgramAddress([...seeds, Uint8Array.of(bump)], programId);
    if (address !== null) return [address, bump];
  }
  throw new Error("no viable bump seed");
}

export function u64Le(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 64n) throw new RangeError("u64 out of range");
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

export function configPda(programId: string): [string, number] {
  return findProgramAddress([CONFIG_SEED], programId);
}

export function dealPda(programId: string, seller: string, dealId: bigint): [string, number] {
  return findProgramAddress([DEAL_SEED, key("seller", seller), u64Le(dealId)], programId);
}

export function vaultPda(programId: string, deal: string): [string, number] {
  return findProgramAddress([VAULT_SEED, key("deal", deal)], programId);
}

export function bidPda(programId: string, buyer: string, bidId: bigint): [string, number] {
  return findProgramAddress([BID_SEED, key("buyer", buyer), u64Le(bidId)], programId);
}

export function bidVaultPda(programId: string, bid: string): [string, number] {
  return findProgramAddress([BID_VAULT_SEED, key("bid", bid)], programId);
}

/** The associated token account of `owner` for `mint` under `tokenProgram`. */
export function associatedTokenAddress(owner: string, mint: string, tokenProgram: string): string {
  return findProgramAddress(
    [key("owner", owner), key("tokenProgram", tokenProgram), key("mint", mint)],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
