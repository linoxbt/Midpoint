"use client";

import { apiUrl } from "./api-url";
import { useCallback, useEffect, useState } from "react";

import type { ApiResult } from "./api";

/** One deal as /api/deals sends it: amounts and times are decimal strings. */
export interface DealRow {
  address: string;
  status: OrderStatus;
  seller: string;
  allowedBuyer: string | null;
  buyer: string | null;
  tokenMint: string;
  tokenDecimals: number;
  tokenAmount: string;
  minProceedsUsdc: string;
  discountBps: number;
  createdAt: string;
  expiresAt: string;
  paymentUsdc: string | null;
  settledAt: string | null;
  role?: "seller" | "buyer";
}

/** One buy request as /api/bids sends it. */
export interface BidRow {
  address: string;
  status: OrderStatus;
  buyer: string;
  allowedSeller: string | null;
  seller: string | null;
  tokenMint: string;
  tokenDecimals: number;
  tokenAmount: string;
  maxPaymentUsdc: string;
  discountBps: number;
  createdAt: string;
  expiresAt: string;
  paymentUsdc: string | null;
  settledAt: string | null;
  role?: "seller" | "buyer";
}

export type OrderStatus = "Open" | "Settled" | "Cancelled" | "Expired";
export type OrderKind = "deal" | "bid";

/**
 * A deal or a buy request, in the shape the lists show. `role` is the side of
 * the trade the wallet is on: a deal's seller and a bid's filler both sell.
 */
export interface OrderRow {
  kind: OrderKind;
  address: string;
  href: string;
  status: OrderStatus;
  role?: "seller" | "buyer";
  /** Whoever created it: the deal's seller or the bid's buyer. */
  maker: string;
  /** Only this wallet can take or fill it. */
  named: string | null;
  tokenMint: string;
  tokenDecimals: number;
  tokenAmount: bigint;
  /** What was paid once settled; otherwise the deal's minimum or the bid's maximum. */
  usdc: bigint;
  usdcLabel: "Paid" | "Minimum" | "Up to";
  discountBps: number;
  createdAt: number;
  expiresAt: number;
  settledAt: number | null;
}

export function dealToOrder(d: DealRow): OrderRow {
  return {
    kind: "deal",
    address: d.address,
    href: `/d/${d.address}`,
    status: d.status,
    role: d.role,
    maker: d.seller,
    named: d.allowedBuyer,
    tokenMint: d.tokenMint,
    tokenDecimals: d.tokenDecimals,
    tokenAmount: BigInt(d.tokenAmount),
    usdc: BigInt(d.paymentUsdc ?? d.minProceedsUsdc),
    usdcLabel: d.paymentUsdc ? "Paid" : "Minimum",
    discountBps: d.discountBps,
    createdAt: Number(d.createdAt),
    expiresAt: Number(d.expiresAt),
    settledAt: d.settledAt ? Number(d.settledAt) : null,
  };
}

export function bidToOrder(b: BidRow): OrderRow {
  return {
    kind: "bid",
    address: b.address,
    href: `/b/${b.address}`,
    status: b.status,
    role: b.role,
    maker: b.buyer,
    named: b.allowedSeller,
    tokenMint: b.tokenMint,
    tokenDecimals: b.tokenDecimals,
    tokenAmount: BigInt(b.tokenAmount),
    usdc: BigInt(b.paymentUsdc ?? b.maxPaymentUsdc),
    usdcLabel: b.paymentUsdc ? "Paid" : "Up to",
    discountBps: b.discountBps,
    createdAt: Number(b.createdAt),
    expiresAt: Number(b.expiresAt),
    settledAt: b.settledAt ? Number(b.settledAt) : null,
  };
}

/** Newest first, with open orders ahead of finished ones. */
export function sortOrders(rows: OrderRow[]): OrderRow[] {
  return [...rows].sort((a, b) => Number(b.status === "Open") - Number(a.status === "Open") || b.createdAt - a.createdAt);
}

export type OrdersQuery = { scope: "open" } | { scope: "mine"; wallet: string };

function url(kind: OrderKind, q: OrdersQuery): string {
  const p = new URLSearchParams({ scope: q.scope });
  if (q.scope === "mine") p.set("wallet", q.wallet);
  return `/api/${kind === "deal" ? "deals" : "bids"}?${p}`;
}

/** One list as the lists show it; `truncated` when the server returned only part of it. */
export interface OrderList {
  rows: OrderRow[];
  truncated: boolean;
}

async function fetchList(kind: OrderKind, q: OrdersQuery): Promise<ApiResult<OrderList>> {
  try {
    const res = await fetch(apiUrl(url(kind, q)), { cache: "no-store" });
    const body = (await res.json().catch(() => null)) as {
      deals?: DealRow[];
      bids?: BidRow[];
      truncated?: boolean;
      error?: { code: string; message: string };
    } | null;
    if (!body) return { ok: false, status: res.status, error: { code: "InvalidResponse", message: `server answered ${res.status}` } };
    if (body.error) return { ok: false, status: res.status, error: body.error };
    const rows = kind === "deal" ? (body.deals ?? []).map(dealToOrder) : (body.bids ?? []).map(bidToOrder);
    return { ok: true, status: res.status, body: { rows, truncated: body.truncated === true } };
  } catch {
    return { ok: false, status: 0, error: { code: "Network", message: "could not reach the Midpoint server" } };
  }
}

/** Loads each kind's list and merges them; the first failure is the answer. */
async function fetchOrders(kinds: readonly OrderKind[], q: OrdersQuery): Promise<ApiResult<OrderList>> {
  const results = await Promise.all(kinds.map((k) => fetchList(k, q)));
  const failed = results.find((r) => !r.ok);
  if (failed) return failed;
  const lists = results.flatMap((r) => (r.ok ? [r.body] : []));
  return {
    ok: true,
    status: 200,
    body: { rows: sortOrders(lists.flatMap((l) => l.rows)), truncated: lists.some((l) => l.truncated) },
  };
}

/**
 * fetchOrders, asked again (up to twice, 2 s apart) while the server answers 503 ListBusy: the index is being
 * rebuilt and has an answer moments later. Any other answer, or the last busy one, is returned as it is, so
 * the list shows its error with a retry rather than an empty list.
 */
export async function fetchOrdersPatiently(
  kinds: readonly OrderKind[],
  q: OrdersQuery,
  stillWanted: () => boolean = () => true,
  fetcher: (kinds: readonly OrderKind[], q: OrdersQuery) => Promise<ApiResult<OrderList>> = fetchOrders,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<ApiResult<OrderList>> {
  let result = await fetcher(kinds, q);
  for (let retry = 0; retry < 2 && !result.ok && result.status === 503 && result.error.code === "ListBusy" && stillWanted(); retry++) {
    await wait(2_000);
    result = await fetcher(kinds, q);
  }
  return result;
}

export interface OrdersState {
  /** Null while the first answer for this query is on its way. */
  result: ApiResult<OrderList> | null;
  refreshing: boolean;
  refresh: () => void;
}

/** Loads deals, buy requests or both, and reloads on demand. Pass null to load nothing (e.g. no wallet yet). */
export function useOrders(query: OrdersQuery | null, kinds: readonly OrderKind[]): OrdersState {
  const key = query ? kinds.map((k) => url(k, query)).join(" ") : null;
  const [state, setState] = useState<{ key: string; result: ApiResult<OrderList> } | null>(null);
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!query || !key) return;
    let live = true;
    void fetchOrdersPatiently(kinds, query, () => live).then((result) => {
      if (!live) return;
      setState({ key, result });
      setRefreshing(false);
    });
    return () => {
      live = false;
    };
    // The key captures the query and kinds; tick forces a reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);

  // With nothing to load (no query yet) there is no request to wait for, so nothing is marked refreshing.
  const refresh = useCallback(() => {
    if (!key) return;
    setRefreshing(true);
    setTick((t) => t + 1);
  }, [key]);

  return { result: state && state.key === key ? state.result : null, refreshing, refresh };
}

export const DEALS_ONLY = ["deal"] as const;
export const BIDS_ONLY = ["bid"] as const;
export const BOTH_KINDS = ["deal", "bid"] as const;
