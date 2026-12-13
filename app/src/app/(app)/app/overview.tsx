"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";

import { ConnectPrompt } from "@/components/connect-prompt";
import { DealList, DealListState } from "@/components/deal-list";
import { PageHeader } from "@/components/page-header";
import { formatUsdc } from "@/lib/amounts";
import { dealAddressFrom } from "@/lib/deal-link";
import { type DealRow, useDeals } from "@/lib/deals";

export function Overview() {
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  const state = useDeals(wallet ? { scope: "mine", wallet } : null);

  return (
    <>
      <PageHeader title="Overview">Sell a position at a checked price, or settle a deal someone shared with you.</PageHeader>

      <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <OpenDealBox />
        <div className="card flex flex-col justify-between gap-5 p-6">
          <div>
            <h2 className="font-semibold tracking-tight">Selling a large position?</h2>
            <p className="mt-1 text-sm text-slate">
              Escrow the tokens, set your discount and the least USDC you will take. A buyer settles at the checked price in one
              transaction.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/app/sell" className="btn-primary h-10 px-5 text-sm">
              Sell tokens
            </Link>
            <Link href="/app/market" className="btn-ghost h-10 px-5 text-sm">
              Browse open deals
            </Link>
          </div>
        </div>
      </div>

      <section aria-labelledby="yours" className="mt-12">
        <div className="mb-4 flex items-baseline justify-between gap-4">
          <h2 id="yours" className="text-lg font-semibold tracking-tight">
            Your deals
          </h2>
          {wallet ? (
            <Link href="/app/deals" className="text-sm text-slate underline-offset-4 hover:text-ink hover:underline">
              See all
            </Link>
          ) : null}
        </div>
        {!wallet ? (
          <ConnectPrompt title="Connect a wallet to see your deals">
            Deals you are selling and deals where you are the buyer appear here.
          </ConnectPrompt>
        ) : (
          <DealListState
            state={state}
            render={(deals) => (
              <>
                <Totals deals={deals} />
                <DealList
                  deals={deals.slice(0, 5)}
                  showRole
                  empty={
                    <>
                      <p className="font-medium">Nothing here yet</p>
                      <p className="mt-1 text-sm text-slate">Deals you create, and deals made for this wallet, will show here.</p>
                    </>
                  }
                />
              </>
            )}
          />
        )}
      </section>
    </>
  );
}

function OpenDealBox() {
  const router = useRouter();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  function open(e: FormEvent) {
    e.preventDefault();
    const deal = dealAddressFrom(text);
    if (!deal) {
      setError("Paste the deal link or deal address the seller sent you.");
      return;
    }
    router.push(`/d/${deal}`);
  }

  return (
    <form onSubmit={open} className="card p-6">
      <label htmlFor="deal-link" className="font-semibold tracking-tight">
        Open a deal
      </label>
      <p className="mt-1 text-sm text-slate">Got a link from a seller? Paste it to see the terms and settle.</p>
      <div className="mt-4 flex gap-2">
        <input
          id="deal-link"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          spellCheck={false}
          autoComplete="off"
          placeholder="Deal link or address"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "deal-link-error" : undefined}
          className="min-w-0 flex-1 rounded-full border border-rule bg-paper px-4 py-2.5 font-mono text-sm"
        />
        <button type="submit" className="btn-primary h-11 px-5 text-sm">
          Open
        </button>
      </div>
      {error ? (
        <p id="deal-link-error" className="mt-2 text-sm text-fail">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Three plain counts above the list: what is live, what waits on this wallet, what was received. */
function Totals({ deals }: { deals: DealRow[] }) {
  const selling = deals.filter((d) => d.role === "seller" && d.status === "Open").length;
  const waiting = deals.filter((d) => d.role === "buyer" && d.status === "Open").length;
  const received = deals
    .filter((d) => d.role === "seller" && d.status === "Settled" && d.paymentUsdc)
    .reduce((sum, d) => sum + BigInt(d.paymentUsdc!), 0n);
  const items: [string, string][] = [
    ["Selling now", String(selling)],
    ["Waiting for you to buy", String(waiting)],
    ["Received from sales", formatUsdc(received)],
  ];
  return (
    <dl className="mb-4 grid grid-cols-3 gap-px overflow-hidden rounded-2xl border border-rule bg-rule">
      {items.map(([k, v]) => (
        <div key={k} className="bg-surface px-4 py-3.5 sm:px-5">
          <dt className="text-xs text-slate">{k}</dt>
          <dd className="mt-1 font-mono text-lg tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
