import "server-only";

/**
 * GET /api/bids: the program's bid accounts (buy orders), read from the chain.
 *
 *   ?scope=open          bids any seller can fill now: open, unexpired, no named seller
 *   ?scope=mine&wallet=  bids the wallet placed, is named as seller on, or filled
 *
 * The mirror of /api/deals: the RPC filters the accounts (see
 * order-index.ts), one read for the open list and four small ones for a
 * wallet, each cached briefly and shared. At most 200 rows, newest first;
 * `truncated` says when more matched.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { BID_DISCRIMINATOR, type BidAccount, decodeBid, type SolanaRpc } from "@midpoint/core/solana";

import { ApiError, errorResult, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";
import { limited, READ_PER_IP_PER_MINUTE } from "./attestation";
import { limitMineRead, ListReadGate, listReadGate, mineFilters, openFilters, ReadCache, readFiltered } from "./order-index";

export interface BidsDeps {
  programId: string;
  rpc: Pick<SolanaRpc, "getProgramAccounts">;
  limiter: RateLimiter;
  /** scope=mine on a cache miss, per IP: MINE_PER_IP_PER_MINUTE (S8). */
  mineLimiter?: RateLimiter;
  /** Bounds concurrent chain reads; defaults to the instance-wide gate. */
  gate?: ListReadGate;
  nowSecs: () => number;
  /** How long one chain read is reused, in milliseconds. */
  cacheMs?: number;
  logError?: (e: unknown) => void;
}

/** How the wallet relates to a bid: it placed it (buyer) or fills it (seller). */
export type BidRole = "buyer" | "seller";

/** One bid as the lists show it. Amounts are base-unit strings once serialised. */
export interface BidSummary {
  address: string;
  status: BidAccount["status"] | "Expired";
  buyer: string;
  allowedSeller: string | null;
  seller: string | null;
  tokenMint: string;
  tokenDecimals: number;
  tokenAmount: bigint;
  maxPaymentUsdc: bigint;
  discountBps: number;
  createdAt: bigint;
  expiresAt: bigint;
  paymentUsdc: bigint | null;
  settledAt: bigint | null;
  role?: BidRole;
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const MAX_ROWS = 200;

type Row = { address: string; bid: BidAccount };
const cache = new ReadCache<Row[]>();

/** For tests: forget cached chain reads. */
export function resetBidsCache(): void {
  cache.clear();
}

/**
 * Open bids, or the bids one wallet is party to, filtered by the RPC
 * (memcmp on the account layout) and cached briefly per scope, with one
 * shared read per key.
 */
function readBids(deps: BidsDeps, wallet: string | null): Promise<Row[]> {
  const filters = wallet === null ? openFilters(BID_DISCRIMINATOR) : mineFilters(BID_DISCRIMINATOR, wallet);
  const gate = deps.gate ?? listReadGate;
  return cache.get(cacheKey(deps, wallet), deps.cacheMs ?? 10_000, async () =>
    (await gate.run(() => readFiltered(deps.rpc, deps.programId, filters, decodeBid))).map((r) => ({ address: r.address, bid: r.account })),
  );
}

const cacheKey = (deps: BidsDeps, wallet: string | null) => `${deps.programId}:${wallet ?? "open"}`;

export function summarizeBid(address: string, b: BidAccount, nowSecs: number, role?: BidRole): BidSummary {
  const settled = b.status === "Settled";
  const expired = b.status === "Open" && BigInt(nowSecs) >= b.expiresAt;
  return {
    address,
    status: expired ? "Expired" : b.status,
    buyer: b.buyer,
    allowedSeller: b.allowedSeller,
    seller: settled && b.seller !== SYSTEM_PROGRAM ? b.seller : null,
    tokenMint: b.tokenMint,
    tokenDecimals: b.tokenDecimals,
    tokenAmount: b.tokenAmount,
    maxPaymentUsdc: b.maxPaymentUsdc,
    discountBps: b.discountBps,
    createdAt: b.createdAt,
    expiresAt: b.expiresAt,
    paymentUsdc: settled ? b.paymentUsdc : null,
    settledAt: settled ? b.settledAt : null,
    ...(role ? { role } : {}),
  };
}

function roleOf(wallet: string, b: BidAccount): BidRole | null {
  if (b.buyer === wallet) return "buyer";
  if (b.allowedSeller === wallet) return "seller";
  if (b.status === "Settled" && b.seller === wallet) return "seller";
  return null;
}

export async function listBids(deps: BidsDeps, req: { scope: string | null; wallet: string | null; ip: string }): Promise<ServiceResult> {
  try {
    const scope = req.scope ?? "open";
    if (scope !== "open" && scope !== "mine") throw new ApiError(400, "InvalidRequest", "scope must be open or mine");
    const wallet = req.wallet?.trim() ?? "";
    if (scope === "mine" && !isBase58Pubkey(wallet)) throw new ApiError(400, "InvalidRequest", "wallet must be a base58 account address");
    const blocked = await limited(deps.limiter, `bids:${req.ip}`, READ_PER_IP_PER_MINUTE);
    if (blocked) return blocked;
    if (scope === "mine" && !cache.fresh(cacheKey(deps, wallet), deps.cacheMs ?? 10_000)) {
      const mineBlocked = await limitMineRead(deps.mineLimiter, "bids", req.ip);
      if (mineBlocked) return mineBlocked;
    }

    const now = deps.nowSecs();
    const all = await readBids(deps, scope === "open" ? null : wallet);
    let bids: BidSummary[];
    if (scope === "open") {
      bids = all
        .filter(({ bid }) => bid.status === "Open" && bid.allowedSeller === null && BigInt(now) < bid.expiresAt)
        .map(({ address, bid }) => summarizeBid(address, bid, now));
    } else {
      bids = [];
      for (const { address, bid } of all) {
        const role = roleOf(wallet, bid);
        if (role) bids.push(summarizeBid(address, bid, now, role));
      }
    }
    bids.sort((a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : 0));
    return {
      status: 200,
      body: {
        scope,
        bids: bids.slice(0, MAX_ROWS),
        // More rows matched than one answer carries (newest first are kept).
        truncated: bids.length > MAX_ROWS,
        asOf: new Date(now * 1000).toISOString(),
      },
    };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}
