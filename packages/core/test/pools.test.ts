import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import { base58Decode } from "../src/base58";
import { type PoolEntry, PoolsHashError, poolsHash } from "../src/pools";
import { messageVectors, type VectorPool } from "./vectors";

const entry = (p: VectorPool): PoolEntry => ({
  address: p.address,
  reserveUsdCents: BigInt(p.reserve_usd_cents),
  estimateUsdE18: BigInt(p.estimate_usd_e18),
});

describe("poolsHash", () => {
  it.each(messageVectors.pools_hash.map((c) => [c.name, c] as const))("golden vector: %s", (_, c) => {
    const pools = c.pools.map(entry);
    if ("error" in c.expected) {
      expect(() => poolsHash(pools)).toThrow(expect.objectContaining({ code: c.expected.error }));
    } else {
      expect(bytesToHex(poolsHash(pools))).toBe(c.expected.pools_hash);
    }
  });

  it("does not depend on input order and does not reorder the caller's array", () => {
    const c = messageVectors.pools_hash.find((v) => v.name === "five pools at the API cap")!;
    const pools = c.pools.map(entry);
    const before = pools.map((p) => p.address);
    const reversed = [...pools].reverse();
    expect(bytesToHex(poolsHash(reversed))).toBe(bytesToHex(poolsHash(pools)));
    expect(pools.map((p) => p.address)).toEqual(before);
  });

  it("sorts by bytes, which gives a different hash from sorting the base58 strings", () => {
    const c = messageVectors.pools_hash.find((v) => v.name === "byte order differs from base58 order")!;
    if (!("pools_hash" in c.expected)) throw new Error("vector must succeed");
    const pools = c.pools.map(entry);
    const [x, y] = pools.map((p) => base58Decode(p.address));
    // The two orders disagree for this pair.
    expect(x![0]! < y![0]!).not.toBe(pools[0]!.address < pools[1]!.address);

    // A string sort produces a different hash from the required byte sort.
    const encode = (list: PoolEntry[]) => {
      const buf = new Uint8Array(list.length * 56);
      const view = new DataView(buf.buffer);
      list.forEach((p, i) => {
        buf.set(base58Decode(p.address), i * 56);
        view.setBigUint64(i * 56 + 32, p.reserveUsdCents, true);
        view.setBigUint64(i * 56 + 40, p.estimateUsdE18 & ((1n << 64n) - 1n), true);
        view.setBigUint64(i * 56 + 48, p.estimateUsdE18 >> 64n, true);
      });
      return bytesToHex(sha256(buf));
    };
    const byString = [...pools].sort((a, b) => (a.address < b.address ? -1 : 1));
    expect(encode(byString)).not.toBe(c.expected.pools_hash);
    expect(bytesToHex(poolsHash(pools))).toBe(c.expected.pools_hash);
  });

  it("rejects malformed pools", () => {
    const good = entry(messageVectors.pools_hash[0]!.pools[0]!);
    const bad = (p: Partial<PoolEntry>) => () => poolsHash([{ ...good, ...p }]);
    expect(bad({ address: "not-base58!" })).toThrow(PoolsHashError);
    expect(bad({ address: "1111" })).toThrow(expect.objectContaining({ code: "InvalidPool" }));
    expect(bad({ reserveUsdCents: -1n })).toThrow(expect.objectContaining({ code: "InvalidPool" }));
    expect(bad({ estimateUsdE18: 1n << 128n })).toThrow(expect.objectContaining({ code: "InvalidPool" }));
  });
});
