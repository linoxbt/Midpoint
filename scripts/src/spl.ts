/**
 * The four SPL Token instructions the operator scripts need, encoded here so
 * the scripts do not depend on @solana/spl-token (whose bigint-buffer
 * dependency has an unpatched advisory). Layouts follow the SPL Token
 * program's instruction enum; spl.test.ts pins them against known bytes.
 */
import { PublicKey, TransactionInstruction } from "@solana/web3.js";

import { SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

export const TOKEN_PROGRAM_ID = new PublicKey(SPL_TOKEN_PROGRAM_ID);
/** Size of a classic SPL Token mint account. */
export const MINT_SIZE = 82;

const TAG_SET_AUTHORITY = 6;
const TAG_MINT_TO = 7;
const TAG_INITIALIZE_MINT2 = 20;
/** AuthorityType::MintTokens. */
export const AUTHORITY_MINT_TOKENS = 0;

function u64le(v: bigint): Buffer {
  if (v < 0n || v >= 1n << 64n) throw new RangeError("amount is outside u64");
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

function optionKey(k: PublicKey | null): Buffer {
  return k === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), k.toBuffer()]);
}

export function initializeMint2(
  mint: PublicKey,
  decimals: number,
  mintAuthority: PublicKey,
  freezeAuthority: PublicKey | null,
): TransactionInstruction {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new RangeError("decimals must be 0-255");
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data: Buffer.concat([Buffer.from([TAG_INITIALIZE_MINT2, decimals]), mintAuthority.toBuffer(), optionKey(freezeAuthority)]),
  });
}

export function mintTo(mint: PublicKey, destination: PublicKey, authority: PublicKey, amount: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([TAG_MINT_TO]), u64le(amount)]),
  });
}

/** SetAuthority on a mint; pass null to remove the authority for good. */
export function setMintAuthority(mint: PublicKey, currentAuthority: PublicKey, newAuthority: PublicKey | null): TransactionInstruction {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: currentAuthority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([TAG_SET_AUTHORITY, AUTHORITY_MINT_TOKENS]), optionKey(newAuthority)]),
  });
}
