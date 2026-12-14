import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import {
  type AttestationMessage,
  MESSAGE_OFFSETS,
  MessageError,
  decodeMessage,
  encodeMessage,
  messageDigest,
} from "../src/message";
import { MESSAGE_LEN } from "../src/onchain";
import { bidPda } from "../src/pda";
import { poolsHash } from "../src/pools";
import { type MessageFields, messageVectors } from "./vectors";

const toMessage = (f: MessageFields): AttestationMessage => ({
  genesisHash: f.genesis_hash,
  programId: f.program_id,
  deal: f.deal,
  tokenMint: f.token_mint,
  createdAt: BigInt(f.created_at),
  priceUsdE18: BigInt(f.price_usd_e18),
  liquidityUsdCents: BigInt(f.liquidity_usd_cents),
  poolCount: f.pool_count,
  poolsHash: hexToBytes(f.pools_hash),
  method: f.method,
  flags: f.flags,
  windowSecs: f.window_secs,
  issuedAt: BigInt(f.issued_at),
  expiresAt: BigInt(f.expires_at),
});

const cases = messageVectors.messages.map((c) => [c.name, c] as const);

describe("attestation message", () => {
  it("has the published length and offsets", () => {
    expect(messageVectors.message_len).toBe(MESSAGE_LEN);
    const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    const ours = Object.fromEntries(Object.entries(MESSAGE_OFFSETS).map(([k, v]) => [snake(k), v]));
    expect(ours).toEqual(messageVectors.offsets);
  });

  it.each(cases)("encodes golden vector: %s", (_, c) => {
    const bytes = encodeMessage(toMessage(c.fields));
    expect(bytesToHex(bytes)).toBe(c.expected.message_hex);
    expect(bytesToHex(messageDigest(bytes))).toBe(c.expected.digest_hex);
  });

  it.each(cases)("decodes golden vector: %s", (_, c) => {
    expect(decodeMessage(hexToBytes(c.expected.message_hex))).toEqual(toMessage(c.fields));
  });

  it("decodes from a view into a larger buffer", () => {
    const hex = messageVectors.messages[0]!.expected.message_hex;
    const padded = new Uint8Array(MESSAGE_LEN + 112);
    padded.set(hexToBytes(hex), 112); // where the message sits inside an Ed25519 instruction
    const view = padded.subarray(112);
    expect(decodeMessage(view)).toEqual(decodeMessage(hexToBytes(hex)));
  });

  it("binds the pools hash computed from the pool list", () => {
    const three = messageVectors.pools_hash.find((v) => v.name === "three pools, unsorted input")!;
    const pools = three.pools.map((p) => ({
      address: p.address,
      reserveUsdCents: BigInt(p.reserve_usd_cents),
      estimateUsdE18: BigInt(p.estimate_usd_e18),
    }));
    const localnet = messageVectors.messages.find((m) => m.name.startsWith("localnet"))!;
    expect(bytesToHex(poolsHash(pools))).toBe(localnet.fields.pools_hash);
  });

  it.each(messageVectors.bid_messages.map((c) => [c.name, c] as const))("buy-request golden vector: %s", (_, c) => {
    // The bid PDA is derived exactly as the program derives it.
    expect(bidPda(c.fields.program_id, c.buyer, BigInt(c.bid_id))).toEqual([c.fields.deal, c.bump]);
    const bytes = encodeMessage(toMessage(c.fields));
    expect(bytesToHex(bytes)).toBe(c.expected.message_hex);
    expect(bytesToHex(messageDigest(bytes))).toBe(c.expected.digest_hex);
    expect(decodeMessage(bytes)).toEqual(toMessage(c.fields));
  });

  it("buy-request vectors cover a bump below 255 (an on-curve candidate skipped)", () => {
    expect(messageVectors.bid_messages.some((c) => c.bump < 255)).toBe(true);
  });

  it.each(messageVectors.decode_errors.map((c) => [c.name, c] as const))("rejects: %s", (_, c) => {
    expect(() => decodeMessage(hexToBytes(c.message_hex))).toThrow(MessageError);
    expect(() => decodeMessage(hexToBytes(c.message_hex))).toThrow(expect.objectContaining({ code: c.error }));
  });

  it("refuses fields that do not fit their types", () => {
    const base = toMessage(messageVectors.messages[0]!.fields);
    const bad = (m: Partial<AttestationMessage>) => () => encodeMessage({ ...base, ...m });
    expect(bad({ poolCount: 256 })).toThrow(RangeError);
    expect(bad({ windowSecs: -1 })).toThrow(RangeError);
    expect(bad({ createdAt: 1n << 63n })).toThrow(RangeError);
    expect(bad({ liquidityUsdCents: 1n << 64n })).toThrow(RangeError);
    expect(bad({ poolsHash: new Uint8Array(31) })).toThrow(RangeError);
    expect(bad({ deal: "1111" })).toThrow(RangeError);
    expect(bad({ tokenMint: "0OIl" })).toThrow(RangeError);
  });

  it("digests only full messages", () => {
    expect(() => messageDigest(new Uint8Array(10))).toThrow(MessageError);
  });
});
