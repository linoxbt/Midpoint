"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import Link from "next/link";
import { useState } from "react";

import { ConnectPrompt } from "@/components/connect-prompt";
import { DealList, DealListState, RefreshButton } from "@/components/deal-list";
import { PageHeader } from "@/components/page-header";
import { useDeals } from "@/lib/deals";

type Tab = "seller" | "buyer";

export function MyDeals() {
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  const state = useDeals(wallet ? { scope: "mine", wallet } : null);
  const [tab, setTab] = useState<Tab>("seller");

  const all = state.result?.ok ? state.result.body.deals : [];
  const count = (t: Tab) => all.filter((d) => d.role === t).length;

  return (
    <>
      <PageHeader title="My deals" actions={wallet ? <RefreshButton state={state} /> : null}>
        Deals you sell or buy.
      </PageHeader>
      {!wallet ? (
        <ConnectPrompt title="Connect a wallet to see your deals" />
      ) : (
        <>
          <div role="tablist" aria-label="Deal side" className="mb-5 inline-flex rounded-full border border-rule bg-surface p-1">
            {(
              [
                ["seller", "Selling"],
                ["buyer", "Buying"],
              ] as const
            ).map(([t, label]) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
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
          <DealListState
            state={state}
            render={(deals) => (
              <DealList
                deals={deals.filter((d) => d.role === tab)}
                empty={
                  tab === "seller" ? (
                    <>
                      <p className="font-medium">No sales yet</p>

                      <Link href="/app/sell" className="btn-primary mt-5 h-10 px-5 text-sm">
                        Sell tokens
                      </Link>
                    </>
                  ) : (
                    <>
                      <p className="font-medium">Nothing to buy yet</p>

                      <Link href="/app/market" className="btn-ghost mt-5 h-10 px-5 text-sm">
                        Browse open deals
                      </Link>
                    </>
                  )
                }
              />
            )}
          />
        </>
      )}
    </>
  );
}
