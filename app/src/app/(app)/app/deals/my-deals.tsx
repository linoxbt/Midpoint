"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import Link from "next/link";
import { type KeyboardEvent, useRef, useState } from "react";

import { ConnectPrompt } from "@/components/connect-prompt";
import { DealList, DealListState, RefreshButton } from "@/components/deal-list";
import { PageHeader } from "@/components/page-header";
import { BOTH_KINDS, useOrders } from "@/lib/deals";

type Tab = "seller" | "buyer";
const TABS = [
  ["seller", "Selling"],
  ["buyer", "Buying"],
] as const;

export function MyDeals() {
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  const state = useOrders(wallet ? { scope: "mine", wallet } : null, BOTH_KINDS);
  const [tab, setTab] = useState<Tab>("seller");
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({ seller: null, buyer: null });

  // Arrow keys, Home and End move between the tabs (the WAI-ARIA tabs pattern).
  function onTabKey(e: KeyboardEvent) {
    const i = TABS.findIndex(([t]) => t === tab);
    const next =
      e.key === "ArrowRight"
        ? (i + 1) % TABS.length
        : e.key === "ArrowLeft"
          ? (i - 1 + TABS.length) % TABS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? TABS.length - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    const t = TABS[next]![0];
    setTab(t);
    tabRefs.current[t]?.focus();
  }

  const all = state.result?.ok ? state.result.body.rows : [];
  const count = (t: Tab) => all.filter((d) => d.role === t).length;

  return (
    <>
      <PageHeader title="My deals" actions={wallet ? <RefreshButton state={state} /> : null}>
        Deals and buy requests on your wallet.
      </PageHeader>
      {!wallet ? (
        <ConnectPrompt title="Connect a wallet to see your deals" />
      ) : (
        <>
          <div
            role="tablist"
            aria-label="Deal side"
            onKeyDown={onTabKey}
            className="mb-5 inline-flex rounded-full border border-rule bg-surface p-1"
          >
            {TABS.map(([t, label]) => (
              <button
                key={t}
                ref={(el) => {
                  tabRefs.current[t] = el;
                }}
                id={`tab-${t}`}
                type="button"
                role="tab"
                aria-selected={tab === t}
                aria-controls="deals-panel"
                tabIndex={tab === t ? 0 : -1}
                onClick={() => setTab(t)}
                className={`rounded-full px-4 py-1.5 text-sm font-medium transition-colors duration-200 ${
                  tab === t ? "bg-ink text-paper" : "text-slate hover:text-ink"
                }`}
              >
                {label}
                {state.result?.ok ? (
                  <span className={`ml-1.5 tabular-nums ${tab === t ? "text-paper/60" : "text-dim"}`}>{count(t)}</span>
                ) : null}
              </button>
            ))}
          </div>
          <div id="deals-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
            <DealListState
              state={state}
              noun="deals and buy requests"
              render={(deals) => (
                <DealList
                  deals={deals.filter((d) => d.role === tab)}
                  empty={
                    tab === "seller" ? (
                      <>
                        <p className="font-medium">No sales yet</p>

                        <div className="mt-5 flex flex-wrap justify-center gap-2">
                          <Link href="/app/sell" className="btn-primary h-10 px-5 text-sm">
                            Sell tokens
                          </Link>
                          <Link href="/app/requests" className="btn-ghost h-10 px-5 text-sm">
                            Browse buy requests
                          </Link>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="font-medium">Nothing to buy yet</p>

                        <div className="mt-5 flex flex-wrap justify-center gap-2">
                          <Link href="/app/buy" className="btn-primary h-10 px-5 text-sm">
                            Buy tokens
                          </Link>
                          <Link href="/app/market" className="btn-ghost h-10 px-5 text-sm">
                            Browse open deals
                          </Link>
                        </div>
                      </>
                    )
                  }
                />
              )}
            />
          </div>
        </>
      )}
    </>
  );
}
