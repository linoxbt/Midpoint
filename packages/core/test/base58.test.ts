import { describe, expect, it } from "vitest";
import { BASE58_MAX_DECODE_CHARS, base58Decode, base58Encode, isBase58OfLength, isBase58Pubkey, maxBase58Chars } from "../src/base58";

describe("base58", () => {
  it("decodes leading ones as zero bytes", () => {
    expect(Array.from(base58Decode("11"))).toEqual([0, 0]);
    expect(Array.from(base58Decode("1112"))).toEqual([0, 0, 0, 1]);
  });

  it("decodes the system program id to 32 zero bytes", () => {
    expect(base58Decode("11111111111111111111111111111111")).toEqual(new Uint8Array(32));
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => base58Decode("0OIl")).toThrow(/invalid base58/);
    expect(isBase58Pubkey("not-a-key")).toBe(false);
  });

  it("validates lengths", () => {
    expect(isBase58Pubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")).toBe(true);
    expect(isBase58OfLength("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 64)).toBe(false);
  });

  it("encodes known values", () => {
    expect(base58Encode(new Uint8Array(32))).toBe("11111111111111111111111111111111");
    expect(base58Encode(Uint8Array.from([0, 0, 0, 1]))).toBe("1112");
    expect(base58Encode(new Uint8Array())).toBe("");
  });

  it("round-trips arbitrary bytes, including leading zeros", () => {
    for (let len = 0; len <= 64; len++) {
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + len) % 256);
      if (len > 2) bytes[0] = 0;
      expect(base58Decode(base58Encode(bytes))).toEqual(bytes);
    }
    const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    expect(base58Encode(base58Decode(usdc))).toBe(usdc);
  });

  it("caps each validator at the most characters its length can take", () => {
    expect(maxBase58Chars(32)).toBe(44);
    expect(maxBase58Chars(64)).toBe(88);
    // The largest 32-byte value is 44 characters; 0xff..ff is it.
    expect(base58Encode(new Uint8Array(32).fill(0xff))).toHaveLength(44);
    expect(isBase58Pubkey(base58Encode(new Uint8Array(32).fill(0xff)))).toBe(true);
    expect(base58Encode(new Uint8Array(64).fill(0xff))).toHaveLength(88);
    expect(isBase58OfLength(base58Encode(new Uint8Array(64).fill(0xff)), 64)).toBe(true);
    // Shorter than 32 characters or longer than 44 is never an address.
    expect(isBase58Pubkey("1".repeat(31))).toBe(false);
    expect(isBase58Pubkey("2".repeat(45))).toBe(false);
    expect(isBase58OfLength("2".repeat(89), 64)).toBe(false);
    expect(() => base58Decode("2".repeat(BASE58_MAX_DECODE_CHARS + 1))).toThrow(/longer than/);
    expect(() => base58Decode("2".repeat(45), 44)).toThrow(/longer than/);
  });

  it("decodes a whole transaction's worth of base58", () => {
    const bytes = Uint8Array.from({ length: 1232 }, (_, i) => (i * 131 + 7) % 256);
    expect(base58Decode(base58Encode(bytes))).toEqual(bytes);
  });

  it("refuses non-strings and non-ASCII without throwing", () => {
    expect(isBase58Pubkey(42 as unknown as string)).toBe(false);
    expect(isBase58OfLength(null as unknown as string, 32)).toBe(false);
    expect(isBase58Pubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1\u00e9")).toBe(false);
    expect(() => base58Decode("1\u{1F600}")).toThrow(/invalid base58/);
  });

  it("rejects a megabyte of base58 at once (S1: no quadratic work on request input)", () => {
    const huge = "2".repeat(1 << 20);
    const started = performance.now();
    expect(isBase58Pubkey(huge)).toBe(false);
    expect(isBase58OfLength(huge, 64)).toBe(false);
    expect(() => base58Decode(huge)).toThrow(/longer than/);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("decodes the longest valid inputs quickly", () => {
    const sig = base58Encode(new Uint8Array(64).fill(0xff));
    const started = performance.now();
    for (let i = 0; i < 1000; i++) isBase58OfLength(sig, 64);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
