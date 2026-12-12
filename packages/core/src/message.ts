/**
 * The 232-byte attestation message (version 1): TypeScript mirror of
 * programs/midpoint/src/attestation.rs. The attester encodes and signs it;
 * the verification page decodes it; `take` rebuilds it byte for byte.
 *
 * All integers are little-endian. Keys are base58 strings, so this module
 * needs no Solana SDK and runs in the browser and on the server alike.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { base58Decode, base58Encode } from "./base58";
import { CodedError } from "./errors";
import {
  U128_MAX,
  U32_MAX,
  U64_MAX,
  U8_MAX,
  assertBigUint,
  assertI64,
  assertUint,
  readU128LE,
  writeU128LE,
} from "./ints";
import { DOMAIN_TAG, MESSAGE_LEN, MESSAGE_VERSION } from "./onchain";

/** Byte offset of each field. Checked against the Rust layout via test-vectors/message.json. */
export const MESSAGE_OFFSETS = {
  domainTag: 0,
  version: 16,
  genesisHash: 17,
  programId: 49,
  deal: 81,
  tokenMint: 113,
  createdAt: 145,
  priceUsdE18: 153,
  liquidityUsdCents: 169,
  poolCount: 177,
  poolsHash: 178,
  method: 210,
  flags: 211,
  windowSecs: 212,
  issuedAt: 216,
  expiresAt: 224,
} as const;

/** Bit 0 of `flags`: only one pool qualified, so no cross-pool check was possible. */
export const FLAG_SINGLE_POOL = 1;

/** On-chain state bound into the message; the attester cannot choose these. */
export interface MessageContext {
  /** Cluster genesis hash, base58. */
  genesisHash: string;
  /** Midpoint program ID, base58. */
  programId: string;
  /** Deal PDA, base58. */
  deal: string;
  /** Token mint, read from the deal account, base58. */
  tokenMint: string;
  /** Deal created_at (unix seconds), read from the deal account. */
  createdAt: bigint;
}

/** What the attester vouches for: the `AttestationArgs` passed to `take`. */
export interface AttestationArgs {
  priceUsdE18: bigint;
  liquidityUsdCents: bigint;
  poolCount: number;
  /** 32 bytes; see pools.ts. */
  poolsHash: Uint8Array;
  method: number;
  flags: number;
  windowSecs: number;
  issuedAt: bigint;
  expiresAt: bigint;
}

export type AttestationMessage = MessageContext & AttestationArgs;

export type MessageErrorCode = "InvalidLength" | "InvalidDomainTag" | "UnsupportedVersion";

export class MessageError extends CodedError<MessageErrorCode> {}

function key(name: string, value: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = base58Decode(value);
  } catch {
    throw new RangeError(`${name} is not base58: ${value}`);
  }
  if (bytes.length !== 32) throw new RangeError(`${name} must decode to 32 bytes, got ${bytes.length}`);
  return bytes;
}

/** Encodes a version-1 message. Throws RangeError if any field does not fit its type. */
export function encodeMessage(m: AttestationMessage): Uint8Array {
  const genesisHash = key("genesisHash", m.genesisHash);
  const programId = key("programId", m.programId);
  const deal = key("deal", m.deal);
  const tokenMint = key("tokenMint", m.tokenMint);
  assertI64("createdAt", m.createdAt);
  assertBigUint("priceUsdE18", m.priceUsdE18, U128_MAX);
  assertBigUint("liquidityUsdCents", m.liquidityUsdCents, U64_MAX);
  assertUint("poolCount", m.poolCount, U8_MAX);
  if (!(m.poolsHash instanceof Uint8Array) || m.poolsHash.length !== 32) {
    throw new RangeError("poolsHash must be 32 bytes");
  }
  assertUint("method", m.method, U8_MAX);
  assertUint("flags", m.flags, U8_MAX);
  assertUint("windowSecs", m.windowSecs, U32_MAX);
  assertI64("issuedAt", m.issuedAt);
  assertI64("expiresAt", m.expiresAt);

  const o = MESSAGE_OFFSETS;
  const buf = new Uint8Array(MESSAGE_LEN);
  const view = new DataView(buf.buffer);
  buf.set(DOMAIN_TAG, o.domainTag);
  view.setUint8(o.version, MESSAGE_VERSION);
  buf.set(genesisHash, o.genesisHash);
  buf.set(programId, o.programId);
  buf.set(deal, o.deal);
  buf.set(tokenMint, o.tokenMint);
  view.setBigInt64(o.createdAt, m.createdAt, true);
  writeU128LE(view, o.priceUsdE18, m.priceUsdE18);
  view.setBigUint64(o.liquidityUsdCents, m.liquidityUsdCents, true);
  view.setUint8(o.poolCount, m.poolCount);
  buf.set(m.poolsHash, o.poolsHash);
  view.setUint8(o.method, m.method);
  view.setUint8(o.flags, m.flags);
  view.setUint32(o.windowSecs, m.windowSecs, true);
  view.setBigInt64(o.issuedAt, m.issuedAt, true);
  view.setBigInt64(o.expiresAt, m.expiresAt, true);
  return buf;
}

/**
 * Decodes a version-1 message. Checks only the framing (length, domain tag,
 * version); whether the values are acceptable is for the caller, as on-chain.
 */
export function decodeMessage(bytes: Uint8Array): AttestationMessage {
  if (bytes.length !== MESSAGE_LEN) {
    throw new MessageError("InvalidLength", `expected ${MESSAGE_LEN} bytes, got ${bytes.length}`);
  }
  const o = MESSAGE_OFFSETS;
  for (let i = 0; i < DOMAIN_TAG.length; i++) {
    if (bytes[o.domainTag + i] !== DOMAIN_TAG[i]) throw new MessageError("InvalidDomainTag", "not a Midpoint attestation");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(o.version);
  if (version !== MESSAGE_VERSION) throw new MessageError("UnsupportedVersion", `version ${version}`);

  const keyAt = (at: number) => base58Encode(bytes.slice(at, at + 32));
  return {
    genesisHash: keyAt(o.genesisHash),
    programId: keyAt(o.programId),
    deal: keyAt(o.deal),
    tokenMint: keyAt(o.tokenMint),
    createdAt: view.getBigInt64(o.createdAt, true),
    priceUsdE18: readU128LE(view, o.priceUsdE18),
    liquidityUsdCents: view.getBigUint64(o.liquidityUsdCents, true),
    poolCount: view.getUint8(o.poolCount),
    poolsHash: bytes.slice(o.poolsHash, o.poolsHash + 32),
    method: view.getUint8(o.method),
    flags: view.getUint8(o.flags),
    windowSecs: view.getUint32(o.windowSecs, true),
    issuedAt: view.getBigInt64(o.issuedAt, true),
    expiresAt: view.getBigInt64(o.expiresAt, true),
  };
}

/** SHA-256 of a message: the deal's on-chain `attestation_digest`. */
export function messageDigest(message: Uint8Array): Uint8Array {
  if (message.length !== MESSAGE_LEN) {
    throw new MessageError("InvalidLength", `expected ${MESSAGE_LEN} bytes, got ${message.length}`);
  }
  return sha256(message);
}
