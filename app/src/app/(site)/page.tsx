import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";

import { toDecimalString } from "@midpoint/core/decimal";
import { PUMP_REPLAY } from "@midpoint/core/pump-replay";

import { CoinGeckoAttribution } from "@/components/coingecko-attribution";
import { Arrow } from "@/components/site/arrow";
import { SiteMotion, Words } from "@/components/site/motion";
import { Orbit } from "@/components/site/orbit";
import { formatPrice } from "@/lib/amounts";
import { GUARD_LIMITS } from "@/lib/guard-text";
import { chartCandles } from "@/server/services/replay";

import { direction, pct, replayRuns, spikeRow } from "./replay/runs";

function minute(t: number): string {
  return new Date(t * 1000).toISOString().slice(11, 16);
}

export default async function Home() {
  const { event } = PUMP_REPLAY;
  const [calm, spike] = await replayRuns();
  const row = spikeRow(spike);
  const pool = event.poolName ?? "the pool";
  const symbol = spike.token.symbol ?? "the token";
  const day = new Date(event.spikeAt * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

  return (
    <>
      <Orbit />

      {/* Hero, over the orbit */}
      <section className="mx-auto flex min-h-svh max-w-[1440px] flex-col justify-between px-5 pt-28 pb-10 sm:px-8 sm:pt-32">
        <div>
          <h1 className="text-[clamp(3rem,7.4vw,7rem)] leading-[0.94] font-medium tracking-[-0.05em]">
            <Line d={0}>Sell a large</Line>
            <Line d={1}>position in</Line>
            <Line d={2}>one trade.</Line>
          </h1>
          <div data-reveal className="mt-10 flex flex-wrap items-center gap-3" style={d(4)}>
            <Link href="/app" className="btn-arrow h-12 text-[15px]">
              Launch app
              <span className="disc size-9">
                <Arrow />
              </span>
            </Link>
            <Link href="/replay" className="rounded-full px-5 py-3 text-[15px] font-medium text-ink/70 transition-colors hover:text-ink">
              See a spike get refused
            </Link>
          </div>
        </div>
        <div className="mt-16 grid items-end gap-8 sm:grid-cols-12">
          <p data-reveal className="font-mono text-xs leading-relaxed text-slate sm:col-span-4" style={d(5)}>
            Solana devnet
            <br />
            Prices from CoinGecko onchain data
          </p>
          <p data-reveal className="max-w-sm text-[15px] leading-relaxed text-slate sm:col-span-4 sm:col-start-9" style={d(6)}>
            Selling a big block into a thin pool drags the price down as you go. Midpoint settles the whole block with one buyer, at one
            checked price.
          </p>
        </div>
      </section>

      {/* Statement */}
      <section aria-label="Why Midpoint" className="mx-auto max-w-[1440px] px-5 py-[18vh] sm:px-8">
        <p data-reveal className="label text-slate">
          Why Midpoint
        </p>
        <Words
          className="mt-8 max-w-[18ch] text-[clamp(2rem,4.2vw,4rem)] leading-[1.04] font-medium tracking-[-0.04em]"
          text="A thin pool cannot take a large sell. Midpoint matches the whole block with one buyer, prices it from CoinGecko pool data, and settles both sides in one Solana transaction."
        />
      </section>

      {/* The checks, as glass over the orbit */}
      <section id="checks" aria-labelledby="checks-h" className="mx-auto max-w-[1440px] scroll-mt-24 px-5 pb-[16vh] sm:px-8">
        <SectionHead
          label="The checks"
          id="checks-h"
          title="Five checks before any price is signed."
          lede="They run in order on every request, and the program checks the signature again on-chain. Try them on any mainnet token in the app."
        />
        <dl className="mt-12 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <Check n={0} title="Enough liquidity" limit={`At least ${GUARD_LIMITS.minLiquidity} pooled`}>
            Pools under {GUARD_LIMITS.minPoolReserve}, younger than {GUARD_LIMITS.minPoolAgeMinutes} minutes or paired against anything but
            SOL, USDC or USDT are dropped.
          </Check>
          <Check n={1} title="No pool spiking" limit={`Within ${GUARD_LIMITS.maxDeviation} of its own average`}>
            A pool that strays from its last {GUARD_LIMITS.windowMinutes} minutes is set aside. Past {GUARD_LIMITS.maxExcludedShare} of the
            liquidity, the price is refused.
          </Check>
          <Check n={2} title="Pools agree" limit={`Within ${GUARD_LIMITS.maxSpread} of each other`}>
            With two or more pools left, their averages must sit close together, so no single venue sets the price.
          </Check>
          <Check n={3} title="A token the program accepts" limit="Checked on-chain too">
            No mint or freeze authority, at most {GUARD_LIMITS.maxDecimals} decimals, and no Token-2022 extensions beyond metadata.
          </Check>
          <Check n={4} title="Fresh market data" limit={`Traded in the last ${GUARD_LIMITS.maxCandleAgeMinutes} minutes`}>
            A pool whose newest completed candle is old counts as set aside, so a price is never signed from a market that has gone quiet.
          </Check>
          <div data-reveal style={d(5)} className="flex min-h-56 flex-col justify-between rounded-xl bg-ink p-7 text-surface">
            <Sig />
            <div>
              <dt className="text-[22px] leading-tight font-medium tracking-[-0.03em]">Then one signature.</dt>
              <dd className="mt-3 text-sm leading-relaxed text-surface/70">
                It lasts 60 seconds, covers one deal on one program and network, and the program checks it again before anything moves.
              </dd>
            </div>
          </div>
        </dl>
      </section>

      {/* White sheet: how it settles, the Pump Test, the close */}
      <div className="relative bg-surface">
        <section id="how" aria-labelledby="how-h" className="mx-auto max-w-[1440px] scroll-mt-24 px-5 pt-28 pb-24 sm:px-8 sm:pt-36">
          <SectionHead
            label="How it settles"
            id="how-h"
            title="One deal. Three steps."
            lede="No order book and no partial fills. Both sides see the same terms."
            action={
              <Link href="/app/sell" className="btn-arrow h-11 bg-ink! text-[14px] text-surface!">
                Sell tokens
                <span className="disc size-8 bg-surface! text-ink!">
                  <Arrow className="size-3" />
                </span>
              </Link>
            }
          />
          <ol className="mt-12 grid gap-2 md:grid-cols-3">
            <Step n={1} dark icon={<Lock />} title="The seller escrows the tokens">
              Tokens go into a vault only the program controls, with the discount and the least USDC the seller will accept. They can cancel
              at any time before it settles.
            </Step>
            <Step n={2} icon={<Sig />} title="A reference price is signed">
              When a buyer takes the deal, Midpoint prices the token from CoinGecko pool data and signs that price only if every check
              passes.
            </Step>
            <Step n={3} icon={<Swap />} title="Both sides settle at once">
              The program checks the signature on-chain, then moves the USDC and the tokens in the same transaction. If either limit is
              broken, nothing moves.
            </Step>
          </ol>
        </section>

        <section aria-labelledby="proof-h" className="mx-auto max-w-[1440px] px-5 py-24 sm:px-8">
          <div className="grid items-center gap-12 lg:grid-cols-12">
            <div className="lg:col-span-5">
              <p data-reveal className="label text-slate">
                The Pump Test
              </p>
              <h2
                data-reveal
                id="proof-h"
                style={d(1)}
                className="mt-5 text-[clamp(2.2rem,3.6vw,3.4rem)] leading-[1.02] font-medium tracking-[-0.04em] text-balance"
              >
                A real spike. The same code. A refusal.
              </h2>
              <p data-reveal style={d(2)} className="mt-6 max-w-md leading-relaxed text-slate">
                On {day}, {symbol} jumped far above its recent average in the {pool} pool. Replayed minute by minute from recorded CoinGecko
                data, Midpoint would have signed a price before the jump and refused to sign during it.
              </p>
              <div data-reveal style={d(3)} className="mt-9">
                <Link href="/replay" className="btn-arrow h-11 bg-raised! text-[14px]">
                  Open the Pump Test
                  <span className="disc size-8">
                    <Arrow className="size-3" />
                  </span>
                </Link>
              </div>
            </div>
            <div data-reveal style={d(2)} className="lg:col-span-7">
              <Sparkline
                calmLabel={`${minute(event.calmAt)} UTC: would sign at ${formatPrice(calm.guardReport.priceUsd)}`}
                spikeLabel={`${minute(event.spikeAt)} UTC: refused, ${pct(row?.deviation ?? null)} ${direction(row)} estimate`}
              />
            </div>
          </div>
        </section>

        <section className="mx-auto max-w-[1440px] px-5 pt-16 pb-32 sm:px-8">
          <div className="flex flex-col items-start justify-between gap-10 border-t border-rule pt-16 lg:flex-row lg:items-end">
            <h2 data-reveal className="max-w-[14ch] text-[clamp(2.6rem,5.4vw,5rem)] leading-[0.98] font-medium tracking-[-0.045em]">
              Put a block up for sale.
            </h2>
            <div data-reveal style={d(1)} className="max-w-sm">
              <p className="leading-relaxed text-slate">
                Choose the token, the amount and your discount. You get a link for your buyer, and your tokens stay yours until it settles
                or you cancel.
              </p>
              <Link href="/app" className="btn-arrow mt-7 h-12 bg-ink! text-[15px] text-surface!">
                Launch app
                <span className="disc size-9 bg-surface! text-ink!">
                  <Arrow />
                </span>
              </Link>
            </div>
          </div>
        </section>
      </div>
      {/* Last in the page, so its effect runs once the page has hydrated. */}
      <SiteMotion />
    </>
  );
}

/** Reveal order within a group: each step is 90 ms. */
function d(n: number): CSSProperties {
  return { "--d": n } as CSSProperties;
}

/** One headline line that slides up from behind its own mask. */
function Line({ d: n, children }: { d: number; children: ReactNode }) {
  return (
    <span data-reveal="line" className="block overflow-hidden pb-[0.06em]" style={d(n)}>
      <span className="block">{children}</span>
    </span>
  );
}

function SectionHead({ label, id, title, lede, action }: { label: string; id: string; title: string; lede: string; action?: ReactNode }) {
  return (
    <div className="grid gap-6 lg:grid-cols-12 lg:items-end">
      <div className="lg:col-span-7">
        <p data-reveal className="label text-slate">
          {label}
        </p>
        <h2
          data-reveal
          id={id}
          style={d(1)}
          className="mt-5 max-w-[18ch] text-[clamp(2.2rem,3.8vw,3.5rem)] leading-[1.02] font-medium tracking-[-0.04em] text-balance"
        >
          {title}
        </h2>
        <p data-reveal style={d(2)} className="mt-4 max-w-lg leading-relaxed text-slate">
          {lede}
        </p>
      </div>
      {action ? (
        <div data-reveal style={d(3)} className="lg:col-span-5 lg:justify-self-end">
          {action}
        </div>
      ) : null}
    </div>
  );
}

function Step({ n, title, icon, dark, children }: { n: number; title: string; icon: ReactNode; dark?: boolean; children: ReactNode }) {
  return (
    <li
      data-reveal
      style={d(n)}
      className={`flex min-h-80 flex-col justify-between rounded-xl p-7 ${dark ? "bg-ink text-surface" : "bg-raised text-ink"}`}
    >
      <div className="flex items-start justify-between">
        {icon}
        <span className={`font-mono text-xs ${dark ? "text-surface/55" : "text-dim"}`}>0{n}</span>
      </div>
      <div>
        <h3 className="text-[22px] leading-tight font-medium tracking-[-0.03em]">{title}</h3>
        <p className={`mt-3 text-sm leading-relaxed ${dark ? "text-surface/70" : "text-slate"}`}>{children}</p>
      </div>
    </li>
  );
}

function Check({ n, title, limit, children }: { n: number; title: string; limit: string; children: ReactNode }) {
  return (
    <div
      data-reveal
      style={d(n)}
      className="glass flex min-h-56 backdrop-blur-2xl backdrop-saturate-150 flex-col justify-between rounded-xl p-7"
    >
      <span className="w-fit rounded-full bg-surface/70 px-2.5 py-1 font-mono text-[11px] text-slate">{limit}</span>
      <div>
        <dt className="text-[22px] leading-tight font-medium tracking-[-0.03em]">{title}</dt>
        <dd className="mt-3 text-sm leading-relaxed text-slate">{children}</dd>
      </div>
    </div>
  );
}

function Lock() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-6" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="5" y="10.5" width="14" height="9.5" rx="1.5" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </svg>
  );
}

function Sig() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-6" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M4 17c2.5 0 3.5-9 6-9s1.5 7 4 7 2.5-4 6-4" strokeLinecap="round" />
      <path d="M4 20.5h16" strokeLinecap="round" />
    </svg>
  );
}

function Swap() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-6" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M5 8h13l-3.5-3.5M19 16H6l3.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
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
    <figure className="rounded-xl bg-raised p-6 sm:p-8">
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
