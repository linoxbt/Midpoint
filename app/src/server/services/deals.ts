import "server-only";

/**
 * GET /api/deals: the program's deal accounts, read from the chain.
 *
 *   ?scope=open          deals anyone can take now: open, unexpired, no named buyer
 *   ?scope=mine&wallet=  deals the wallet sells, is named as buyer on, or bought
 *
 * The RPC filters the accounts (see order-index.ts): one read for the open
 * list, four small ones for a wallet. Each is cached briefly and shared by
 * concurrent requests. At most 200 rows are returned, newest first;
 * `truncated` says when more matched.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { DEAL_DISCRIMINATOR, type DealAccount, decodeDeal, type SolanaRpc } from "@midpoint/core/solana";

import { ApiError, errorResult, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";
import { limited, READ_PER_IP_PER_MINUTE } from "./attestation";
import { limitMineRead, ListReadGate, listReadGate, mineFilters, openFilters, ReadCache, readFiltered } from "./order-index";

export interface DealsDeps {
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

export type DealRole = "seller" | "buyer";

/** One deal as the lists show it. Amounts are base-unit strings. */
export interface DealSummary {
  address: string;
  status: DealAccount["status"] | "Expired";
  seller: string;
  allowedBuyer: string | null;
  buyer: string | null;
  tokenMint: string;
  tokenDecimals: number;
  tokenAmount: bigint;
  minProceedsUsdc: bigint;
  discountBps: number;
  createdAt: bigint;
  expiresAt: bigint;
  paymentUsdc: bigint | null;
  settledAt: bigint | null;
  /** For scope=mine: how the wallet relates to the deal. */
  role?: DealRole;
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const MAX_ROWS = 200;

type Row = { address: string; deal: DealAccount };
const cache = new ReadCache<Row[]>();

/** For tests: forget cached chain reads. */
export function resetDealsCache(): void {
  cache.clear();
}

/**
 * Open deals, or the deals one wallet is party to, filtered by the RPC
 * (memcmp on the account layout) and cached briefly per scope, with one
 * shared read per key.
 */
function readDeals(deps: DealsDeps, wallet: string | null): Promise<Row[]> {
  const filters = wallet === null ? openFilters(DEAL_DISCRIMINATOR) : mineFilters(DEAL_DISCRIMINATOR, wallet);
  const gate = deps.gate ?? listReadGate;
  return cache.get(cacheKey(deps, wallet), deps.cacheMs ?? 10_000, async () =>
    (await gate.run(() => readFiltered(deps.rpc, deps.programId, filters, decodeDeal))).map((r) => ({ address: r.address, deal: r.account })),
  );
}

const cacheKey = (deps: DealsDeps, wallet: string | null) => `${deps.programId}:${wallet ?? "open"}`;

export function summarize(address: string, d: DealAccount, nowSecs: number, role?: DealRole): DealSummary {
  const settled = d.status === "Settled";
  const expired = d.status === "Open" && BigInt(nowSecs) >= d.expiresAt;
  return {
    address,
    status: expired ? "Expired" : d.status,
    seller: d.seller,
    allowedBuyer: d.allowedBuyer,
    buyer: settled && d.buyer !== SYSTEM_PROGRAM ? d.buyer : null,
    tokenMint: d.tokenMint,
    tokenDecimals: d.tokenDecimals,
    tokenAmount: d.tokenAmount,
    minProceedsUsdc: d.minProceedsUsdc,
    discountBps: d.discountBps,
    createdAt: d.createdAt,
    expiresAt: d.expiresAt,
    paymentUsdc: settled ? d.paymentUsdc : null,
    settledAt: settled ? d.settledAt : null,
    ...(role ? { role } : {}),
  };
}

function roleOf(wallet: string, d: DealAccount): DealRole | null {
  if (d.seller === wallet) return "seller";
  if (d.allowedBuyer === wallet) return "buyer";
  if (d.status === "Settled" && d.buyer === wallet) return "buyer";
  return null;
}

export async function listDeals(deps: DealsDeps, req: { scope: string | null; wallet: string | null; ip: string }): Promise<ServiceResult> {
  try {
    const scope = req.scope ?? "open";
    if (scope !== "open" && scope !== "mine") throw new ApiError(400, "InvalidRequest", "scope must be open or mine");
    const wallet = req.wallet?.trim() ?? "";
    if (scope === "mine" && !isBase58Pubkey(wallet)) throw new ApiError(400, "InvalidRequest", "wallet must be a base58 account address");
    const blocked = await limited(deps.limiter, `deals:${req.ip}`, READ_PER_IP_PER_MINUTE);
    if (blocked) return blocked;
    if (scope === "mine" && !cache.fresh(cacheKey(deps, wallet), deps.cacheMs ?? 10_000)) {
      const mineBlocked = await limitMineRead(deps.mineLimiter, "deals", req.ip);
      if (mineBlocked) return mineBlocked;
    }

    const now = deps.nowSecs();
    const all = await readDeals(deps, scope === "open" ? null : wallet);
    let deals: DealSummary[];
    if (scope === "open") {
      deals = all
        .filter(({ deal }) => deal.status === "Open" && deal.allowedBuyer === null && BigInt(now) < deal.expiresAt)
        .map(({ address, deal }) => summarize(address, deal, now));
    } else {
      deals = [];
      for (const { address, deal } of all) {
        const role = roleOf(wallet, deal);
        if (role) deals.push(summarize(address, deal, now, role));
      }
    }
    deals.sort((a, b) => (b.createdAt > a.createdAt ? 1 : b.createdAt < a.createdAt ? -1 : 0));
    return {
      status: 200,
      body: {
        scope,
        deals: deals.slice(0, MAX_ROWS),
        // More rows matched than one answer carries (newest first are kept).
        truncated: deals.length > MAX_ROWS,
        asOf: new Date(now * 1000).toISOString(),
      },
    };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}
