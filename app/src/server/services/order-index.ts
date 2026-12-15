import "server-only";

/**
 * Server-side filters for listing Deal and Bid accounts (spec P2). Both
 * accounts share one Borsh layout (version 1):
 *
 *   0   discriminator   8
 *   8   version         1
 *   9   owner           32   seller of a Deal, buyer of a Bid
 *   41  id              8
 *   49  option tag      1    allowed counterparty: 0 = None, 1 = Some
 *   50  allowed key     32   only when the tag is 1
 *   ... mint 32, token program 32, decimals 1, amount 8, limit 8,
 *       discount 2, created_at 8, expires_at 8 (99 bytes)
 *   149 / 181 status    1    0 Open, 1 Settled, 2 Cancelled (tag 0 / tag 1)
 *   150 / 182 counterparty 32  buyer of a Deal, seller of a Bid, once settled
 *
 * The RPC applies these as memcmp filters, so a list reads only the
 * accounts it can show rather than every order ever made. Every row is
 * still decoded and checked, so a filter can only ever drop rows, never
 * admit a wrong one; test/order-index.test.ts checks the offsets against
 * encoded accounts.
 */
import { base58Encode } from "@midpoint/core/base58";
import type { SolanaRpc } from "@midpoint/core/solana";

import { ApiError, retryAfter, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";
import { limited } from "./attestation";

export const ORDER_LAYOUT = {
  version: 8,
  owner: 9,
  optionTag: 49,
  allowed: 50,
  /** Status and counterparty offsets when the allowed counterparty is None / Some. */
  status: [149, 181],
  counterparty: [150, 182],
} as const;

const VERSION = 1;
const OPEN = 0;
const SETTLED = 1;

type Memcmp = { memcmp: { offset: number; bytes: string } };
const byte = (offset: number, value: number): Memcmp => ({ memcmp: { offset, bytes: base58Encode(Uint8Array.of(value)) } });
const key = (offset: number, address: string): Memcmp => ({ memcmp: { offset, bytes: address } });

function base(discriminator: Uint8Array): Memcmp[] {
  return [{ memcmp: { offset: 0, bytes: base58Encode(discriminator) } }, byte(ORDER_LAYOUT.version, VERSION)];
}

/** Open orders anyone may take: no named counterparty, status Open. */
export function openFilters(discriminator: Uint8Array): Memcmp[][] {
  return [[...base(discriminator), byte(ORDER_LAYOUT.optionTag, 0), byte(ORDER_LAYOUT.status[0], OPEN)]];
}

/**
 * Orders a wallet is party to, as four reads: it made them, it is named on
 * them, or it settled them (with and without a named counterparty).
 */
export function mineFilters(discriminator: Uint8Array, wallet: string): Memcmp[][] {
  const b = base(discriminator);
  return [
    [...b, key(ORDER_LAYOUT.owner, wallet)],
    [...b, byte(ORDER_LAYOUT.optionTag, 1), key(ORDER_LAYOUT.allowed, wallet)],
    [...b, byte(ORDER_LAYOUT.optionTag, 0), byte(ORDER_LAYOUT.status[0], SETTLED), key(ORDER_LAYOUT.counterparty[0], wallet)],
    [...b, byte(ORDER_LAYOUT.optionTag, 1), byte(ORDER_LAYOUT.status[1], SETTLED), key(ORDER_LAYOUT.counterparty[1], wallet)],
  ];
}

/**
 * Runs each filter set (in parallel) and decodes the union, once per
 * address. Malformed or other-version accounts are skipped.
 */
export async function readFiltered<T>(
  rpc: Pick<SolanaRpc, "getProgramAccounts">,
  programId: string,
  filterSets: Memcmp[][],
  decode: (data: Uint8Array) => T,
): Promise<{ address: string; account: T }[]> {
  const results = await Promise.all(filterSets.map((f) => rpc.getProgramAccounts(programId, f)));
  const seen = new Set<string>();
  const out: { address: string; account: T }[] = [];
  for (const rows of results) {
    for (const r of rows) {
      if (seen.has(r.pubkey)) continue;
      seen.add(r.pubkey);
      try {
        out.push({ address: r.pubkey, account: decode(r.account.data) });
      } catch {
        // An account of another version or a malformed one is skipped, not fatal.
      }
    }
  }
  return out;
}

/**
 * A small per-process cache of chain reads: entries live `ttlMs`, at most
 * `max` keys, and concurrent callers of one key share one read (no stampede
 * when an entry expires). Failed reads are not kept.
 */
export class ReadCache<T> {
  private readonly entries = new Map<string, { at: number; value: Promise<T> }>();
  constructor(private readonly max = 1000) {}

  /** Whether `key` would be answered from the cache now, without a read. */
  fresh(key: string, ttlMs: number, nowMs = Date.now()): boolean {
    const hit = this.entries.get(key);
    return hit !== undefined && nowMs - hit.at < ttlMs;
  }

  get(key: string, ttlMs: number, load: () => Promise<T>, nowMs = Date.now()): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && nowMs - hit.at < ttlMs) return hit.value;
    this.entries.delete(key);
    if (this.entries.size >= this.max) {
      for (const [k, e] of this.entries) if (nowMs - e.at >= ttlMs) this.entries.delete(k);
      while (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value as string);
    }
    const value = load();
    const entry = { at: nowMs, value };
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * S8: getProgramAccounts calls share RPC_URL with signing, so list reads are
 * bounded on every instance: at most `maxInFlight` run at once, later ones
 * wait in a short queue, and a read that cannot start within `maxWaitMs` (or
 * finds the queue full) is refused with 503 and Retry-After instead of
 * piling onto the RPC.
 */
export class ListReadGate {
  private inFlight = 0;
  private readonly waiting: { start: () => void; timer: ReturnType<typeof setTimeout> }[] = [];

  constructor(
    readonly maxInFlight = LIST_READS_IN_FLIGHT,
    readonly maxWaitMs = LIST_READ_WAIT_MS,
    readonly maxQueue = LIST_READ_QUEUE,
  ) {}

  async run<T>(read: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.maxInFlight) await this.wait();
    else this.inFlight++;
    try {
      return await read();
    } finally {
      this.release();
    }
  }

  /** Reads running now (tests). */
  get running(): number {
    return this.inFlight;
  }

  private wait(): Promise<void> {
    if (this.waiting.length >= this.maxQueue) return Promise.reject(busy());
    return new Promise<void>((resolve, reject) => {
      const entry = {
        // The slot is handed over by release(), so inFlight stays counted.
        start: () => {
          clearTimeout(entry.timer);
          resolve();
        },
        timer: setTimeout(() => {
          const i = this.waiting.indexOf(entry);
          if (i !== -1) this.waiting.splice(i, 1);
          reject(busy());
        }, this.maxWaitMs),
      };
      this.waiting.push(entry);
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next.start();
    else this.inFlight--;
  }
}

/** Chain reads for the lists that may run at once per instance. */
export const LIST_READS_IN_FLIGHT = 2;
/** How long a list read may wait for a slot before it is refused. */
export const LIST_READ_WAIT_MS = 5_000;
/** How many list reads may wait at once; beyond that, refused at once. */
export const LIST_READ_QUEUE = 20;
/** Retry-After for a refused list read. */
const BUSY_RETRY_SECS = 2;

function busy(): ApiError {
  return new ApiError(503, "ListBusy", "order lists are busy right now; try again shortly", retryAfter(BUSY_RETRY_SECS));
}

/** The gate every deal and bid list read on this instance goes through. */
export const listReadGate = new ListReadGate();

/**
 * scope=mine costs four filtered reads per wallet, and any address can be
 * asked for, so on a cache miss it has a lower per-IP limit of its own on
 * top of the read limit (S8). A cached answer costs the RPC nothing and is
 * not charged.
 */
export const MINE_PER_IP_PER_MINUTE = 10;

export async function limitMineRead(
  limiter: RateLimiter | undefined,
  kind: "deals" | "bids",
  ip: string,
): Promise<ServiceResult | null> {
  if (!limiter) return null;
  const blocked = await limited(limiter, `${kind}-mine:${ip}`, MINE_PER_IP_PER_MINUTE);
  if (!blocked) return null;
  return {
    ...blocked,
    body: { error: { code: "RateLimited", message: `at most ${MINE_PER_IP_PER_MINUTE} uncached wallet lookups per minute` } },
  };
}
