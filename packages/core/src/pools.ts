/**
 * pools_hash: SHA-256 over the qualifying pools, sorted by raw address bytes
 * ascending, each encoded as
 *
 *   pool_address (32) || reserve_usd_cents (u64 LE) || estimate_usd_e18 (u128 LE)
 *
 * The sort is over the decoded 32 bytes, not the base58 strings: the two orders
 * differ (test-vectors/message.json has a case that proves it).
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { base58Decode } from "./base58";
import { CodedError } from "./errors";
import { U128_MAX, U64_MAX, assertBigUint, writeU128LE } from "./ints";

export type PoolsHashErrorCode = "NoPools" | "DuplicatePool" | "InvalidPool";

export class PoolsHashError extends CodedError<PoolsHashErrorCode> {}

export interface PoolEntry {
  /** Pool address, base58. */
  address: string;
  /** Pool reserves in US cents. */
  reserveUsdCents: bigint;
  /** The pool's volume-weighted candle-price estimate, USD x 10^18. */
  estimateUsdE18: bigint;
}

const ENTRY_LEN = 32 + 8 + 16;

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function poolsHash(pools: readonly PoolEntry[]): Uint8Array {
  if (pools.length === 0) throw new PoolsHashError("NoPools", "at least one pool is required");

  const rows = pools.map((pool) => {
    let address: Uint8Array;
    try {
      address = base58Decode(pool.address);
    } catch {
      throw new PoolsHashError("InvalidPool", `pool address ${pool.address} is not base58`);
    }
    if (address.length !== 32) throw new PoolsHashError("InvalidPool", `pool address ${pool.address} is not 32 bytes`);
    try {
      assertBigUint("reserveUsdCents", pool.reserveUsdCents, U64_MAX);
      assertBigUint("estimateUsdE18", pool.estimateUsdE18, U128_MAX);
    } catch (error) {
      throw new PoolsHashError("InvalidPool", `${pool.address}: ${(error as Error).message}`);
    }
    return { address, pool };
  });

  rows.sort((x, y) => compareBytes(x.address, y.address));
  for (let i = 1; i < rows.length; i++) {
    if (compareBytes(rows[i - 1]!.address, rows[i]!.address) === 0) {
      throw new PoolsHashError("DuplicatePool", `pool ${rows[i]!.pool.address} appears more than once`);
    }
  }

  const buf = new Uint8Array(rows.length * ENTRY_LEN);
  const view = new DataView(buf.buffer);
  rows.forEach(({ address, pool }, i) => {
    const at = i * ENTRY_LEN;
    buf.set(address, at);
    view.setBigUint64(at + 32, pool.reserveUsdCents, true);
    writeU128LE(view, at + 40, pool.estimateUsdE18);
  });
  return sha256(buf);
}
