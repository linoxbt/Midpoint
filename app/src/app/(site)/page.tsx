import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";

import { toDecimalString } from "@midpoint/core/decimal";
import { PUMP_REPLAY } from "@midpoint/core/pump-replay";

import { CoinGeckoAttribution } from "@/components/coingecko-attribution";
import { formatPrice } from "@/lib/amounts";
import { GUARD_LIMITS } from "@/lib/guard-text";
import { chartCandles } from "@/server/services/replay";

import { direction, pct, replayRuns, spikeRow } from "./replay/runs";

function minute(t: number): string {
  return new Date(t * 1000).toISOString().slice(11, 16);
}

/** Staggers the hero's entrance; the one orchestrated motion on the page. */
function delay(ms: number): CSSProperties {
  return { animationDelay: `${ms}ms` };
}

export default async function Home() {
  const { event } = PUMP_REPLAY;
  const [calm, spike] = await replayRuns();
  const row = spikeRow(spike);
  const pool = event.poolName ?? "the pool";
  const symbol = spike.token.symbol ?? "the token";
  const day = new Date(event.spikeAt * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

  return (
    <div className="space-y-32 sm:space-y-40">
      {/* Hero */}
      <section className="grid items-center gap-16 pt-4 lg:grid-cols-[1.05fr_0.95fr] lg:gap-12 lg:pt-10">
        <div>
          <h1
            className="rise max-w-[13ch] text-[2.9rem] leading-[1.02] font-semibold tracking-[-0.04em] text-balance sm:text-[4.4rem]"
            style={delay(0)}
          >
            Sell a large position in one trade.
          </h1>
          <p className="rise mt-7 max-w-[34rem] text-lg leading-relaxed text-slate" style={delay(120)}>
            Selling a big block into a thin pool drags the price down as you go. Midpoint settles the whole block with one buyer, in one
            Solana transaction, at a reference price that is signed only after it passes five manipulation checks.
          </p>
          <div className="rise mt-10 flex flex-wrap items-center gap-3" style={delay(220)}>
            <Link href="/app" className="btn-primary h-12 px-6 text-[15px]">
              Launch app
            </Link>
            <Link href="/replay" className="btn-ghost h-12 px-6 text-[15px]">
              See a spike get refused
            </Link>
          </div>
        </div>
        <DealCard />
      </section>

      {/* How it settles */}
      <section id="how" aria-labelledby="how-h" className="scroll-mt-28">
        <SectionHead id="how-h" title="One deal. Three steps." lede="No order book and no partial fills. Both sides see the same terms." />
        <ol className="mt-14 grid gap-10 sm:grid-cols-3 sm:gap-8">
          <Step n={1} title="The seller escrows the tokens">
            Tokens go into a vault only the program controls, with the discount and the least USDC the seller will accept. They can cancel
            at any time before it settles.
          </Step>
          <Step n={2} title="A reference price is signed">
            When a buyer takes the deal, Midpoint prices the token from CoinGecko pool data and signs that price only if every check passes.
            The signature lasts 60 seconds and covers this deal only.
          </Step>
          <Step n={3} title="Both sides settle at once">
            The program checks the signature on-chain, then moves the USDC and the tokens in the same transaction. If either limit is
            broken, nothing moves.
          </Step>
        </ol>
      </section>

      {/* Pump Test */}
      <section aria-labelledby="proof-h" className="grid items-center gap-12 lg:grid-cols-[0.85fr_1.15fr]">
        <div>
          <h2 id="proof-h" className="text-3xl leading-tight font-semibold tracking-[-0.03em] text-balance sm:text-[2.6rem]">
            A real spike. The same code. A refusal.
          </h2>
          <p className="mt-5 max-w-md leading-relaxed text-slate">
            On {day}, {symbol} jumped far above its recent average in the {pool} pool. Replayed minute by minute from recorded CoinGecko
            data, Midpoint would have signed a price before the jump and refused to sign during it.
          </p>
          <Link
            href="/replay"
            className="mt-8 inline-flex items-center gap-2 text-[15px] font-medium underline decoration-rule-strong underline-offset-[6px] transition-colors hover:decoration-ink"
          >
            Open the Pump Test
          </Link>
        </div>
        <Sparkline
          calmLabel={`${minute(event.calmAt)} UTC: would sign at ${formatPrice(calm.guardReport.priceUsd)}`}
          spikeLabel={`${minute(event.spikeAt)} UTC: refused, ${pct(row?.deviation ?? null)} ${direction(row)} estimate`}
        />
      </section>

      {/* Price checks */}
      <section id="checks" aria-labelledby="checks-h" className="scroll-mt-28">
        <SectionHead
          id="checks-h"
          title="Five checks before any price is signed."
          lede="They run in order on every request, and the program checks the signature again on-chain. The full report is shown to both sides."
        />
        <dl className="mt-14 grid gap-px overflow-hidden rounded-2xl border border-rule bg-rule sm:grid-cols-2 sm:[&>*:last-child:nth-child(odd)]:col-span-2">
          <Check title="Enough liquidity" limit={`At least ${GUARD_LIMITS.minLiquidity} pooled`}>
            Pools under {GUARD_LIMITS.minPoolReserve}, younger than {GUARD_LIMITS.minPoolAgeMinutes} minutes or paired against anything but
            SOL, USDC or USDT are dropped. What remains must hold enough to price a block.
          </Check>
          <Check title="No pool spiking" limit={`Within ${GUARD_LIMITS.maxDeviation} of its own average`}>
            A pool whose live price strays from its last {GUARD_LIMITS.windowMinutes} minutes is set aside. If those pools hold more than{" "}
            {GUARD_LIMITS.maxExcludedShare} of the liquidity, the price is refused.
          </Check>
          <Check title="Pools agree" limit={`Within ${GUARD_LIMITS.maxSpread} of each other`}>
            With two or more pools left, their averages must sit close together, so no single venue sets the price.
          </Check>
          <Check title="A token the program accepts" limit="Checked on-chain too">
            No mint or freeze authority, at most {GUARD_LIMITS.maxDecimals} decimals, and no Token-2022 extensions beyond metadata.
          </Check>
          <Check title="Fresh market data" limit={`Traded in the last ${GUARD_LIMITS.maxCandleAgeMinutes} minutes`}>
            The newest completed candle must be recent, and a pool whose own data is older counts as set aside, so a price is never signed
            from a market that has gone quiet.
          </Check>
        </dl>
      </section>

      {/* Closing */}
      <section className="flex flex-col items-start justify-between gap-8 border-t border-rule pt-16 sm:flex-row sm:items-end">
        <div>
          <h2 className="text-3xl font-semibold tracking-[-0.03em] sm:text-[2.6rem]">Put a block up for sale.</h2>
          <p className="mt-4 max-w-md leading-relaxed text-slate">
            Choose the token, the amount and your discount. You get a link for your buyer, and your tokens stay yours until it settles or
            you cancel.
          </p>
        </div>
        <Link href="/app" className="btn-primary h-12 shrink-0 px-6 text-[15px]">
          Launch app
        </Link>
      </section>
    </div>
  );
}

/**
 * An example deal that assembles itself on load: terms, then each check, then
 * the signed price and the settlement. Illustrative numbers, labelled so.
 */
function DealCard() {
  const checks = ["Enough liquidity", "No pool spiking", "Pools agree", "Token accepted", "Fresh market data"];
  return (
    <figure className="rise relative mx-auto w-full max-w-md lg:mr-0" style={delay(300)}>
      <div className="card overflow-hidden">
        <div className="flex items-center justify-between px-6 pt-5">
          <span className="text-sm font-medium">Deal</span>
          <span
            className="rounded-full bg-pass/10 px-2.5 py-0.5 text-xs font-medium text-pass [animation:tick_0.5s_var(--ease)_both]"
            style={delay(2100)}
          >
            Settled
          </span>
        </div>

        <dl className="grid grid-cols-2 gap-x-6 gap-y-5 px-6 pt-6 pb-6">
          <Field label="Seller escrows" value="25,000,000 TOKEN" wide />
          <Field label="Discount" value="3%" />
          <Field label="Accepts at least" value="$38,000" />
        </dl>

        <ul className="space-y-2.5 border-t border-rule px-6 py-5">
          {checks.map((c, i) => (
            <li key={c} className="flex items-center justify-between text-sm">
              <span className="text-slate">{c}</span>
              <span
                role="img"
                aria-label="passed"
                className="grid size-5 place-items-center rounded-full bg-pass text-surface [animation:tick_0.45s_var(--ease)_both]"
                style={delay(800 + i * 220)}
              >
                <svg aria-hidden viewBox="0 0 12 12" className="size-3" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <path d="M2.5 6.2l2.3 2.3 4.7-5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
            </li>
          ))}
        </ul>

        <div className="rise grid grid-cols-2 gap-6 border-t border-rule bg-paper/60 px-6 py-5" style={delay(1750)}>
          <div>
            <p className="text-xs text-dim">Signed reference price</p>
            <p className="mt-1 font-mono text-lg tracking-tight tabular-nums">$0.001652</p>
          </div>
          <div className="text-right">
            <p className="text-xs text-dim">Buyer pays</p>
            <p className="mt-1 font-mono text-lg tracking-tight tabular-nums">$40,061.00</p>
          </div>
        </div>
      </div>
      <figcaption className="mt-3 text-center text-xs text-dim lg:text-right">Example deal. The numbers are illustrative.</figcaption>
    </figure>
  );
}

function Field({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? "col-span-2" : ""}>
      <dt className="text-xs text-dim">{label}</dt>
      <dd className={`mt-1 font-mono tracking-tight tabular-nums ${wide ? "text-2xl" : "text-base"}`}>{value}</dd>
    </div>
  );
}

function SectionHead({ id, title, lede }: { id: string; title: string; lede: string }) {
  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_0.8fr] lg:items-end">
      <h2 id={id} className="max-w-[18ch] text-3xl leading-tight font-semibold tracking-[-0.03em] text-balance sm:text-[2.6rem]">
        {title}
      </h2>
      <p className="max-w-md leading-relaxed text-slate">{lede}</p>
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="relative border-t border-ink pt-6">
      <span className="font-mono text-sm text-dim">0{n}</span>
      <h3 className="mt-3 text-lg font-semibold tracking-tight">{title}</h3>
      <p className="mt-2 text-[15px] leading-relaxed text-slate">{children}</p>
    </li>
  );
}

function Check({ title, limit, children }: { title: string; limit: string; children: ReactNode }) {
  return (
    <div className="bg-surface p-7">
      <dt className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-lg font-semibold tracking-tight">{title}</span>
        <span className="text-xs text-dim">{limit}</span>
      </dt>
      <dd className="mt-3 text-[15px] leading-relaxed text-slate">{children}</dd>
    </div>
  );
}

/**
 * The real closing prices around the Pump Test spike, with the two replayed
 * minutes marked. Drawn from the recorded CoinGecko candles.
 */
function Sparkline({ calmLabel, spikeLabel }: { calmLabel: string; spikeLabel: string }) {
  const { event } = PUMP_REPLAY;
  const pts = chartCandles(PUMP_REPLAY).map((c) => ({ t: c.timestamp, v: Number(toDecimalString(c.close, 12)) }));
  const W = 600;
  const H = 240;
  const pad = { x: 8, top: 24, bottom: 16 };
  const t0 = pts[0]?.t ?? 0;
  const t1 = pts[pts.length - 1]?.t ?? 1;
  const max = Math.max(...pts.map((p) => p.v));
  const x = (t: number) => pad.x + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * pad.x);
  const y = (v: number) => pad.top + (1 - v / max) * (H - pad.top - pad.bottom);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(t1).toFixed(1)},${H} L${x(t0).toFixed(1)},${H} Z`;
  const at = (t: number) => pts.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
  const calm = at(event.calmAt);
  const hot = at(event.spikeAt);

  return (
    <figure className="card p-6 sm:p-8">
      <div className="flex items-baseline justify-between gap-4">
        <p className="text-sm font-medium">{event.poolName ?? "Pool"}, closing price by minute</p>
        <p className="shrink-0 text-xs text-replay">Historical replay</p>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-6 h-auto w-full overflow-visible"
        role="img"
        aria-label="Closing price by minute: flat, then jumping to about three times its level"
      >
        <defs>
          <linearGradient id="spark-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="var(--ink)" stopOpacity="0.08" />
            <stop offset="1" stopColor="var(--ink)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill="url(#spark-fill)" />
        <path d={line} fill="none" stroke="var(--ink)" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" />
        <line x1={x(calm.t)} x2={x(calm.t)} y1={y(calm.v)} y2={H} stroke="var(--pass)" strokeDasharray="2 4" />
        <line x1={x(hot.t)} x2={x(hot.t)} y1={y(hot.v)} y2={H} stroke="var(--fail)" strokeDasharray="2 4" />
        <circle cx={x(calm.t)} cy={y(calm.v)} r="5" fill="var(--pass)" stroke="var(--surface)" strokeWidth="2.5" />
        <circle cx={x(hot.t)} cy={y(hot.v)} r="5" fill="var(--fail)" stroke="var(--surface)" strokeWidth="2.5" />
      </svg>
      <ul className="mt-6 space-y-2">
        <li className="flex items-center gap-2.5">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-pass" />
          <span className="font-mono text-[13px]">{calmLabel}</span>
        </li>
        <li className="flex items-center gap-2.5">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-fail" />
          <span className="font-mono text-[13px]">{spikeLabel}</span>
        </li>
      </ul>
      <CoinGeckoAttribution className="mt-5" />
    </figure>
  );
}
