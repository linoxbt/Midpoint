/**
 * GET /api/deals: the program's deal accounts, read from the chain.
 *
 *   ?scope=open          deals anyone can take now: open, unexpired, no named buyer
 *   ?scope=mine&wallet=  deals the wallet sells, is named as buyer on, or bought
 *
 * One getProgramAccounts call (filtered to Deal accounts) serves both scopes,
 * cached briefly so a page of visitors costs the RPC one request.
 */
import { base58Encode, isBase58Pubkey } from "@midpoint/core/base58";
import { DEAL_DISCRIMINATOR, type DealAccount, decodeDeal, type SolanaRpc } from "@midpoint/core/solana";

import { ApiError, errorResult, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";
import { limited, READ_PER_IP_PER_MINUTE } from "./attestation";

export interface DealsDeps {
  programId: string;
  rpc: Pick<SolanaRpc, "getProgramAccounts">;
  limiter: RateLimiter;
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

interface Snapshot {
  at: number;
  deals: { address: string; deal: DealAccount }[];
}
const snapshots = new Map<string, Snapshot>();

/** For tests: forget cached chain reads. */
export function resetDealsCache(): void {
  snapshots.clear();
}

async function readDeals(deps: DealsDeps): Promise<Snapshot["deals"]> {
  const now = Date.now();
  const cached = snapshots.get(deps.programId);
  if (cached && now - cached.at < (deps.cacheMs ?? 10_000)) return cached.deals;
  const rows = await deps.rpc.getProgramAccounts(deps.programId, [{ memcmp: { offset: 0, bytes: base58Encode(DEAL_DISCRIMINATOR) } }]);
  const deals: Snapshot["deals"] = [];
  for (const r of rows) {
    try {
      deals.push({ address: r.pubkey, deal: decodeDeal(r.account.data) });
    } catch {
      // An account of another version or a malformed one is skipped, not fatal.
    }
  }
  snapshots.set(deps.programId, { at: now, deals });
  return deals;
}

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

    const now = deps.nowSecs();
    const all = await readDeals(deps);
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
      body: { scope, deals: deals.slice(0, MAX_ROWS), asOf: new Date(now * 1000).toISOString() },
    };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}
