import { describe, expect, it } from "vitest";
import { base58Decode, base58Encode, isBase58OfLength, isBase58Pubkey } from "../src/base58";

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
});
