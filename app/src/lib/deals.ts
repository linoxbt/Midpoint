"use client";

import { useCallback, useEffect, useState } from "react";

import type { ApiResult } from "./api";

/** One deal as /api/deals sends it: amounts and times are decimal strings. */
export interface DealRow {
  address: string;
  status: "Open" | "Settled" | "Cancelled" | "Expired";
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

export interface DealsBody {
  scope: "open" | "mine";
  deals: DealRow[];
  asOf: string;
}

export type DealsQuery = { scope: "open" } | { scope: "mine"; wallet: string };

function url(q: DealsQuery): string {
  const p = new URLSearchParams({ scope: q.scope });
  if (q.scope === "mine") p.set("wallet", q.wallet);
  return `/api/deals?${p}`;
}

async function fetchDeals(q: DealsQuery): Promise<ApiResult<DealsBody>> {
  try {
    const res = await fetch(url(q), { cache: "no-store" });
    const body = (await res.json().catch(() => null)) as (DealsBody & { error?: { code: string; message: string } }) | null;
    if (!body) return { ok: false, status: res.status, error: { code: "InvalidResponse", message: `server answered ${res.status}` } };
    if (body.error) return { ok: false, status: res.status, error: body.error };
    return { ok: true, status: res.status, body };
  } catch {
    return { ok: false, status: 0, error: { code: "Network", message: "could not reach the Midpoint server" } };
  }
}

export interface DealsState {
  /** Null while the first answer for this query is on its way. */
  result: ApiResult<DealsBody> | null;
  refreshing: boolean;
  refresh: () => void;
}

/** Loads a deal list and reloads it on demand. Pass null to load nothing (e.g. no wallet yet). */
export function useDeals(query: DealsQuery | null): DealsState {
  const key = query ? url(query) : null;
  const [state, setState] = useState<{ key: string; result: ApiResult<DealsBody> } | null>(null);
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!query || !key) return;
    let live = true;
    void fetchDeals(query).then((result) => {
      if (!live) return;
      setState({ key, result });
      setRefreshing(false);
    });
    return () => {
      live = false;
    };
    // The key captures the query; tick forces a reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);

  const refresh = useCallback(() => {
    setRefreshing(true);
    setTick((t) => t + 1);
  }, []);

  return { result: state && state.key === key ? state.result : null, refreshing, refresh };
}
