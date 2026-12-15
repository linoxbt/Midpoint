"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";

import { ConnectPrompt } from "@/components/connect-prompt";
import { DealList, DealListState } from "@/components/deal-list";
import { FaucetCard } from "@/components/faucet-card";
import { PageHeader } from "@/components/page-header";
import { formatUsdc } from "@/lib/amounts";
import { orderLinkFrom } from "@/lib/deal-link";
import { BOTH_KINDS, type OrderRow, useOrders } from "@/lib/deals";

export function Overview() {
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  const state = useOrders(wallet ? { scope: "mine", wallet } : null, BOTH_KINDS);

  return (
    <>
      <PageHeader title="Overview">Sell, buy, or settle a deal.</PageHeader>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[1.4fr_1fr]">
        <OpenDealBox />
        <div className="card flex flex-col justify-between gap-5 p-6">
          <div>
            <h2 className="font-medium tracking-[-0.03em]">Trade a large block</h2>
            <p className="mt-1 text-sm text-slate">Sell into a buyer, or post USDC for sellers to fill.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/app/sell" className="btn-primary h-10 px-5 text-sm">
              Sell tokens
            </Link>
            <Link href="/app/buy" className="btn-ghost h-10 px-5 text-sm">
              Buy tokens
            </Link>
          </div>
        </div>
      </div>

      <FaucetCard className="mt-4" />

      <section aria-labelledby="yours" className="mt-12">
        <div className="mb-4 flex items-baseline justify-between gap-4">
          <h2 id="yours" className="text-lg font-medium tracking-[-0.03em]">
            Your deals
          </h2>
          {wallet ? (
            <Link href="/app/deals" className="text-sm text-slate underline-offset-4 hover:text-ink hover:underline">
              See all
            </Link>
          ) : null}
        </div>
        {!wallet ? (
          <ConnectPrompt title="Connect a wallet to see your deals" />
        ) : (
          <DealListState
            state={state}
            noun="deals and buy requests"
            render={(deals) => (
              <>
                <Totals deals={deals} />
                <DealList
                  deals={deals.slice(0, 5)}
                  showRole
                  empty={
                    <>
                      <p className="font-medium">Nothing here yet</p>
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
    const link = orderLinkFrom(text);
    if (!link) {
      setError("Paste a deal or buy request link, or its address.");
      return;
    }
    router.push(link.href);
  }

  return (
    <form onSubmit={open} className="card p-6">
      <label htmlFor="deal-link" className="font-medium tracking-[-0.03em]">
        Open a deal or buy request
      </label>
      <p className="mt-1 text-sm text-slate">Paste a deal or buy request link.</p>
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
          placeholder="Link or address"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "deal-link-error" : undefined}
          className="min-w-0 flex-1 rounded-full border border-rule bg-paper px-4 py-2.5 font-mono text-sm"
        />
        <button type="submit" disabled={!text.trim()} className="btn-primary h-11 px-5 text-sm">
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

/** Three plain counts above the list: deals and buy requests this wallet made, those waiting on it, what it received. */
function Totals({ deals }: { deals: OrderRow[] }) {
  const made = (d: OrderRow) => (d.kind === "deal" ? d.role === "seller" : d.role === "buyer");
  const open = deals.filter((d) => d.status === "Open");
  const yours = open.filter(made).length;
  const waiting = open.filter((d) => !made(d)).length;
  const received = deals
    .filter((d) => d.role === "seller" && d.status === "Settled" && d.usdcLabel === "Paid")
    .reduce((sum, d) => sum + d.usdc, 0n);
  const items: [string, string][] = [
    ["Your open deals and requests", String(yours)],
    ["Waiting on you", String(waiting)],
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
