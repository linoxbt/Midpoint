"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { formatBps, formatUnits, formatUsdc, formatUsdcExact } from "@/lib/amounts";
import type { OrderRow, OrderStatus, OrdersState } from "@/lib/deals";
import { useNow } from "@/lib/use-now";

import { shorten } from "./address";

const STATUS_STYLE: Record<OrderStatus, string> = {
  Open: "border-ink/20 bg-ink/[0.04] text-ink",
  Settled: "border-pass/25 bg-pass/10 text-pass",
  Cancelled: "border-rule-strong bg-raised text-slate",
  Expired: "border-warn/25 bg-warn/10 text-warn",
};

function StatusPill({ status, kind = "deal" }: { status: OrderStatus; kind?: OrderRow["kind"] }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${STATUS_STYLE[status]}`}>
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {status === "Settled" && kind === "bid" ? "Filled" : status}
    </span>
  );
}

/** "in 5 h", "3 min ago": coarse on purpose; the deal page has the exact time. */
function relative(target: number, now: number): string {
  const d = target - now;
  const a = Math.abs(d);
  const unit =
    a < 3600 ? `${Math.max(1, Math.round(a / 60))} min` : a < 86_400 ? `${Math.round(a / 3600)} h` : `${Math.round(a / 86_400)} d`;
  return d >= 0 ? `in ${unit}` : `${unit} ago`;
}

function whenText(d: OrderRow, now: number): string {
  if (!now) return "";
  if (d.status === "Open") return `Closes ${relative(d.expiresAt, now)}`;
  if (d.status === "Settled" && d.settledAt) return `${d.kind === "bid" ? "Filled" : "Settled"} ${relative(d.settledAt, now)}`;
  if (d.status === "Expired") return `Expired ${relative(d.expiresAt, now)}`;
  return `Created ${relative(d.createdAt, now)}`;
}

function subline(d: OrderRow, showRole: boolean): string {
  if (showRole && d.role) {
    const side = d.role === "seller" ? "You sell" : "You buy";
    return d.kind === "bid" ? `${side} · buy request` : side;
  }
  const who = d.kind === "deal" ? `Seller ${shorten(d.maker)}` : `Buyer ${shorten(d.maker)}`;
  return d.named ? `${who} · ${d.kind === "deal" ? "named buyer" : "named seller"}` : who;
}

/** A list of deals and buy requests; each row opens its page. */
export function DealList({ deals, showRole = false, empty }: { deals: OrderRow[]; showRole?: boolean; empty: ReactNode }) {
  // The times shown are coarse ("in 5 h"), so the list re-renders once a minute.
  const now = useNow(60);
  if (deals.length === 0) return <div className="card px-6 py-12 text-center">{empty}</div>;
  return (
    <ul className="card divide-y divide-rule overflow-hidden">
      {deals.map((d) => (
        <li key={d.address}>
          <Link
            href={d.href}
            className="group grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 px-5 py-4 transition-colors duration-200 hover:bg-paper sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.8fr)_9.5rem_1rem] sm:px-6"
          >
            <div className="min-w-0">
              <p className="truncate font-mono text-[15px] font-medium tabular-nums">
                {formatUnits(d.tokenAmount, d.tokenDecimals, 2)}{" "}
                <span className="font-sans text-sm font-normal text-slate">of {shorten(d.tokenMint)}</span>
              </p>
              <p className="mt-0.5 text-xs text-dim">{subline(d, showRole)}</p>
              <p className="mt-1 font-mono text-xs text-slate tabular-nums sm:hidden">
                {d.usdcLabel} <span title={formatUsdcExact(d.usdc)}>{formatUsdc(d.usdc)}</span> · {formatBps(d.discountBps)} off
              </p>
            </div>
            <div className="hidden min-w-0 sm:block">
              <p className="font-mono text-sm tabular-nums" title={formatUsdcExact(d.usdc)}>
                {formatUsdc(d.usdc)}
              </p>
              <p className="mt-0.5 text-xs text-dim">{d.usdcLabel}</p>
            </div>
            <div className="hidden min-w-0 sm:block">
              <p className="font-mono text-sm tabular-nums">{formatBps(d.discountBps)}</p>
              <p className="mt-0.5 text-xs text-dim">Discount</p>
            </div>
            <div className="col-start-2 row-span-2 row-start-1 flex flex-col items-end gap-1 sm:col-start-auto sm:row-span-1 sm:row-start-auto">
              <StatusPill status={d.status} kind={d.kind} />
              <span className="text-xs whitespace-nowrap text-dim" suppressHydrationWarning>
                {whenText(d, now)}
              </span>
            </div>
            <svg
              aria-hidden
              viewBox="0 0 16 16"
              className="hidden size-4 text-dim transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-ink sm:block"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M6 3.5L10.5 8 6 12.5" />
            </svg>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** The loading and error states every list shares, then the list itself. `noun` names what is listed. */
export function DealListState({
  state,
  noun,
  render,
}: {
  state: OrdersState;
  noun: "deals" | "buy requests" | "deals and buy requests";
  render: (deals: OrderRow[]) => ReactNode;
}) {
  if (!state.result) {
    return (
      <div className="card divide-y divide-rule overflow-hidden" aria-busy="true" aria-label={`Loading ${noun}`}>
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex items-center gap-4 px-6 py-5">
            <div className="h-4 w-40 animate-pulse rounded-full bg-raised" />
            <div className="ml-auto h-4 w-16 animate-pulse rounded-full bg-raised" />
          </div>
        ))}
      </div>
    );
  }
  if (!state.result.ok) {
    return (
      <div className="card flex flex-wrap items-center justify-between gap-3 px-6 py-5 text-sm">
        <p role="alert" className="text-fail">
          Could not load {noun}: {state.result.error.message}
        </p>
        <button type="button" onClick={state.refresh} className="btn-ghost h-9 px-4 text-sm">
          Try again
        </button>
      </div>
    );
  }
  return (
    <>
      {state.result.body.truncated ? (
        <p className="mb-3 text-sm text-warn">Only part of the list came back from the server, so some {noun} are not shown.</p>
      ) : null}
      {render(state.result.body.rows)}
    </>
  );
}

export function RefreshButton({ state }: { state: OrdersState }) {
  return (
    <button type="button" onClick={state.refresh} disabled={state.refreshing} className="btn-ghost h-9 gap-2 px-4 text-sm">
      <svg
        aria-hidden
        viewBox="0 0 16 16"
        className={`size-3.5 ${state.refreshing ? "animate-spin" : ""}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      >
        <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v2.75h-2.75" />
      </svg>
      {state.refreshing ? "Refreshing" : "Refresh"}
    </button>
  );
}
