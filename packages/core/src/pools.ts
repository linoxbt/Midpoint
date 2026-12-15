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

// ---------------------------------------------------------------------------
// Method 2: pools_hash bound to the evidence (provenance)
// ---------------------------------------------------------------------------

/** Domain tag of the method-2 pools_hash: the 17 ASCII bytes "MIDPOINT_POOLS_V2", no terminator. */
export const POOLS_V2_DOMAIN: Uint8Array = new TextEncoder().encode("MIDPOINT_POOLS_V2");

/** One logged upstream response, as bound into a method-2 pools_hash. */
export interface SourceDigest {
  kind: "token" | "candles";
  /** Pool address (base58) for a candle response; null for the token response. */
  pool: string | null;
  /** Lowercase hex SHA-256 of the response body (64 characters). */
  sha256: string;
  /** Unix milliseconds when the response was received upstream. */
  fetchedAtMs: number;
}

/** Bytes per sources_digest entry: kind (1) + pool (32) + body sha256 (32) + fetched_at_ms (8). */
const SOURCE_ENTRY_LEN = 1 + 32 + 32 + 8;
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * sources_digest = SHA-256 over the responses in log order (the order of
 * EvaluationResult.sources and of the log's source_hashes_json: the token
 * response first, then one candle response per candidate pool whose response
 * was readable, in candidate-selection order), each encoded as
 *
 *   kind (u8: 0 token, 1 candles) || pool (32 bytes: the decoded pool address
 *   for candles, 32 zero bytes for the token) || sha256(body) (32 raw bytes) ||
 *   fetched_at_ms (u64 LE)
 *
 * An empty list hashes the empty string.
 */
export function sourcesDigest(sources: readonly SourceDigest[]): Uint8Array {
  const buf = new Uint8Array(sources.length * SOURCE_ENTRY_LEN);
  const view = new DataView(buf.buffer);
  sources.forEach((s, i) => {
    const at = i * SOURCE_ENTRY_LEN;
    if (s.kind !== "token" && s.kind !== "candles") throw new PoolsHashError("InvalidPool", `source ${i} has kind ${String(s.kind)}`);
    buf[at] = s.kind === "token" ? 0 : 1;
    if (s.kind === "candles") {
      let address: Uint8Array;
      try {
        address = base58Decode(s.pool ?? "");
      } catch {
        throw new PoolsHashError("InvalidPool", `source ${i}: pool ${String(s.pool)} is not base58`);
      }
      if (address.length !== 32) throw new PoolsHashError("InvalidPool", `source ${i}: pool ${String(s.pool)} is not 32 bytes`);
      buf.set(address, at + 1);
    } else if (s.pool !== null) {
      throw new PoolsHashError("InvalidPool", `source ${i}: a token response names pool ${s.pool}`);
    }
    if (typeof s.sha256 !== "string" || !HEX64.test(s.sha256)) throw new PoolsHashError("InvalidPool", `source ${i}: sha256 is not 64 lowercase hex digits`);
    for (let b = 0; b < 32; b++) buf[at + 33 + b] = parseInt(s.sha256.slice(2 * b, 2 * b + 2), 16);
    if (!Number.isSafeInteger(s.fetchedAtMs) || s.fetchedAtMs < 0) throw new PoolsHashError("InvalidPool", `source ${i}: fetchedAtMs is not a non-negative integer`);
    view.setBigUint64(at + 65, BigInt(s.fetchedAtMs), true);
  });
  return sha256(buf);
}

/**
 * The method-2 pools_hash, signed in place of the method-1 pool-list hash:
 *
 *   SHA-256( "MIDPOINT_POOLS_V2" (17 bytes) || pool_list_hash (32, poolsHash above)
 *            || sources_digest (32) || evaluated_at (i64 LE) || engine (u8) )
 *
 * It commits the signature to the exact upstream responses the price was
 * computed from (by hash and fetch time), the evaluation time and the guard
 * engine, so a log served after signing cannot swap any of them.
 */
export function poolsHashV2(p: {
  poolListHash: Uint8Array;
  sources: readonly SourceDigest[];
  evaluatedAt: number;
  engine: number;
}): Uint8Array {
  if (p.poolListHash.length !== 32) throw new PoolsHashError("InvalidPool", "pool list hash must be 32 bytes");
  if (!Number.isSafeInteger(p.evaluatedAt)) throw new PoolsHashError("InvalidPool", "evaluatedAt must be an integer");
  if (!Number.isInteger(p.engine) || p.engine < 0 || p.engine > 255) throw new PoolsHashError("InvalidPool", "engine must fit a u8");
  const d = POOLS_V2_DOMAIN.length;
  const buf = new Uint8Array(d + 32 + 32 + 8 + 1);
  const view = new DataView(buf.buffer);
  buf.set(POOLS_V2_DOMAIN, 0);
  buf.set(p.poolListHash, d);
  buf.set(sourcesDigest(p.sources), d + 32);
  view.setBigInt64(d + 64, BigInt(p.evaluatedAt), true);
  buf[d + 72] = p.engine;
  return sha256(buf);
}
