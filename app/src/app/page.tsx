import Link from "next/link";
import type { ReactNode } from "react";

import { PUMP_REPLAY } from "@midpoint/core/pump-replay";

import { CoinGeckoAttribution } from "@/components/coingecko-attribution";
import { formatPrice } from "@/lib/amounts";

import { direction, pct, replayRuns, spikeRow } from "./replay/runs";

const STEPS = [
  {
    title: "The seller escrows the tokens",
    body: "Tokens move into a vault only the program controls, with the discount and the least USDC the seller will accept.",
    fact: "Cancel any time before settlement",
  },
  {
    title: "A reference price is signed",
    body: "When a buyer takes the deal, Midpoint builds a price from the last thirty minutes of CoinGecko pool candles and signs it only if every check passes.",
    fact: "Signed for 3 minutes, for this deal only",
  },
  {
    title: "The trade settles in one transaction",
    body: "The program verifies the signature on-chain and swaps USDC for tokens only if the seller's minimum and the buyer's maximum both hold.",
    fact: "Both legs move, or nothing does",
  },
] as const;

const CHECKS: { title: string; body: string; limit: string; icon: ReactNode }[] = [
  {
    title: "Enough liquidity",
    body: "Pools under $10,000 or younger than thirty minutes are dropped, and the rest must hold $50,000 together.",
    limit: "Min $50,000 pooled",
    icon: <IconLayers />,
  },
  {
    title: "No single pool spiking",
    body: "A pool more than 8% from its own recent average is set aside; if that is half the liquidity, the deal is refused.",
    limit: "8% from estimate",
    icon: <IconPulse />,
  },
  {
    title: "Pools agree",
    body: "With two or more pools, their averages must sit within 15% of each other.",
    limit: "15% spread",
    icon: <IconAlign />,
  },
  {
    title: "A token the program accepts",
    body: "No mint or freeze authority, at most 12 decimals, and no Token-2022 extension beyond metadata.",
    limit: "Checked on-chain too",
    icon: <IconShield />,
  },
];

function minute(t: number): string {
  return new Date(t * 1000).toISOString().slice(11, 16);
}

export default async function Home() {
  const { event } = PUMP_REPLAY;
  const [calm, spike] = await replayRuns();
  const row = spikeRow(spike);
  const pool = event.poolName ?? "the pool";
  const symbol = spike.token.symbol ?? "the token";

  return (
    <div className="space-y-28">
      {/* Hero */}
      <section className="relative">
        <div
          aria-hidden
          className="bg-grid pointer-events-none absolute -inset-x-5 -top-14 bottom-[-4rem] sm:-inset-x-8 [mask-image:radial-gradient(ellipse_60%_60%_at_70%_40%,black,transparent)] opacity-60"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute top-0 right-0 size-[34rem] rounded-full bg-accent/25 blur-[120px] lg:right-10"
        />
        <div className="relative grid items-center gap-14 lg:grid-cols-[1.1fr_0.9fr]">
          <div>
            <Link
              href="/replay"
              className="inline-flex items-center gap-2 rounded-full border border-rule bg-surface/70 py-1 pr-3 pl-1 text-xs text-slate hover:text-ink"
            >
              <span className="rounded-full bg-warn px-2 py-0.5 font-mono text-[10px] font-medium text-paper">Pump Test</span>
              Watch the checks refuse a real price spike
              <Arrow />
            </Link>
            <h1 className="mt-7 text-[2.75rem] leading-[0.98] font-semibold tracking-[-0.035em] text-balance [font-stretch:110%] sm:text-[4.25rem]">
              Sell the whole block at a price both sides can check.
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-relaxed text-slate">
              Dumping a large position into a thin pool moves the price against you. Midpoint settles the block in one Solana transaction,
              at a reference price that is signed only after it passes four manipulation checks.
            </p>
            <div className="mt-9 flex flex-wrap items-center gap-3">
              <Link href="/new" className="btn-primary py-1.5 pr-1.5 pl-4 text-sm">
                Create a deal
                <span className="grid size-7 place-items-center rounded bg-white/15">
                  <Arrow />
                </span>
              </Link>
              <a href="#checks" className="btn-ghost px-4 py-2.5 text-sm">
                What the price check refuses
              </a>
            </div>
            <dl className="mt-12 grid max-w-lg grid-cols-3 gap-6 border-t border-rule pt-6">
              <Stat label="Settles in" value="1 tx" />
              <Stat label="Price checks" value="4" />
              <Stat label="Signed price lasts" value="3 min" />
            </dl>
          </div>
          <HeroTicket />
        </div>
      </section>

      {/* Pump Test band: the two real runs. */}
      <section aria-label="Pump Test results" className="-mx-5 border-y border-rule bg-surface/60 sm:-mx-8">
        <div className="flex flex-wrap items-center gap-x-8 gap-y-3 px-5 py-3.5 font-mono text-xs sm:px-8">
          <span className="flex items-center gap-2 text-warn">
            <span aria-hidden className="size-1.5 rounded-full bg-warn" />
            Historical replay
          </span>
          <span className="text-slate">
            {pool}, {minute(event.calmAt)} UTC <span className="text-ink">would sign {formatPrice(calm.guardReport.priceUsd)}</span>{" "}
            <Pill tone="pass">Sign</Pill>
          </span>
          <span className="text-slate">
            {minute(event.spikeAt)} UTC{" "}
            <span className="text-ink">
              {pct(row?.deviation ?? null)} {direction(row)} estimate
            </span>{" "}
            <Pill tone="fail">Refused</Pill>
          </span>
          <Link href="/replay" className="ml-auto text-accent-soft hover:text-ink">
            Replay it
          </Link>
        </div>
      </section>

      {/* How it settles */}
      <section id="how" aria-labelledby="how-h" className="scroll-mt-24">
        <SectionHead
          id="how-h"
          kicker="Settlement"
          title="One deal, three moves."
          aside="No order book, no slippage, no partial fills. The seller sets the terms, the buyer accepts the checked price, and the program does the rest."
        />
        <ol className="mt-10 grid gap-4 md:grid-cols-3">
          {STEPS.map((step, i) => (
            <li key={step.title} className="relative flex flex-col rounded-xl border border-rule bg-surface p-6">
              <span className="grid size-8 place-items-center rounded-md border border-accent/40 bg-accent/10 font-mono text-sm text-accent-soft">
                {i + 1}
              </span>
              <h3 className="mt-5 text-lg font-medium tracking-tight">{step.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate">{step.body}</p>
              <p className="mt-auto flex items-center gap-2 border-t border-dashed border-rule pt-4 font-mono text-[11px] text-pass">
                <Check /> {step.fact}
              </p>
            </li>
          ))}
        </ol>
      </section>

      {/* Price checkpoint */}
      <section id="checks" aria-labelledby="checks-h" className="scroll-mt-24">
        <SectionHead
          id="checks-h"
          kicker="Price checkpoint"
          title="Checked before it is signed. Checked again on-chain."
          aside="Every deal is priced from the same four checks, and the full report is shown to both sides before anyone signs."
        />
        <div className="mt-10 overflow-hidden rounded-xl border border-rule bg-surface">
          <div className="flex items-center justify-between border-b border-rule px-5 py-3 font-mono text-[11px] text-slate">
            <span className="flex items-center gap-2">
              <IconShield className="size-3.5 text-accent-soft" />
              Runs before every signature
            </span>
            <span className="hidden text-dim sm:inline">Data: CoinGecko on-chain pools</span>
          </div>
          <dl className="grid divide-y divide-rule sm:grid-cols-2 sm:divide-x lg:grid-cols-4 lg:divide-y-0">
            {CHECKS.map((c) => (
              <div key={c.title} className="flex flex-col p-6">
                <span className="text-accent-soft">{c.icon}</span>
                <dt className="mt-5 font-medium">{c.title}</dt>
                <dd className="mt-2 text-sm leading-relaxed text-slate">{c.body}</dd>
                <dd className="mt-auto pt-5 font-mono text-[11px] text-warn">{c.limit}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* Pump Test board */}
      <section aria-labelledby="board-h" className="grid items-start gap-10 lg:grid-cols-[0.8fr_1.2fr]">
        <div>
          <Kicker>Pump Test</Kicker>
          <h2 id="board-h" className="mt-4 text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-4xl">
            A real spike. The same code. A refusal.
          </h2>
          <p className="mt-4 leading-relaxed text-slate">
            On {new Date(event.spikeAt * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}, {symbol}{" "}
            ran far above its average in the {pool} pool. Replayed minute by minute from recorded CoinGecko data, the price signer would
            have signed before the spike and refused during it.
          </p>
          <Link href="/replay" className="btn-ghost mt-7 px-4 py-2.5 text-sm">
            Open the Pump Test <Arrow />
          </Link>
        </div>
        <div className="overflow-hidden rounded-xl border border-rule bg-[#060b20]">
          <div className="flex items-center justify-between border-b border-rule px-5 py-3 font-mono text-[11px]">
            <span className="text-warn">Price signer log · {pool}</span>
            <span className="text-dim">Replay, UTC</span>
          </div>
          <table className="w-full font-mono text-xs sm:text-[13px]">
            <thead className="text-[10px] text-dim">
              <tr>
                <th className="py-2.5 pr-2 pl-4 text-left font-normal sm:px-5">Time</th>
                <th className="px-2 py-2.5 text-right font-normal sm:px-3">Live</th>
                <th className="px-2 py-2.5 text-right font-normal sm:px-3">Vs estimate</th>
                <th className="py-2.5 pr-4 pl-2 text-right font-normal sm:px-5">Decision</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              <BoardRow
                time={minute(event.calmAt)}
                live={formatPrice(spikeRow(calm)?.liveUsd ?? calm.guardReport.priceUsd)}
                gap={pct(spikeRow(calm)?.deviation ?? null)}
                decision={<Pill tone="pass">Sign</Pill>}
              />
              <BoardRow
                time={minute(event.spikeAt)}
                live={formatPrice(row?.liveUsd ?? null)}
                gap={pct(row?.deviation ?? null)}
                decision={<Pill tone="fail">Refused</Pill>}
                alert
              />
            </tbody>
          </table>
          <div className="border-t border-rule px-5 py-3">
            <CoinGeckoAttribution />
          </div>
        </div>
      </section>

      {/* Closing call to action */}
      <section className="relative overflow-hidden rounded-2xl border border-rule-strong bg-gradient-to-br from-raised via-surface to-paper px-6 py-14 sm:px-12">
        <div
          aria-hidden
          className="pointer-events-none absolute -right-24 -bottom-32 size-[26rem] rounded-full bg-accent/30 blur-[100px]"
        />
        <div className="relative max-w-xl">
          <h2 className="text-3xl leading-tight font-semibold tracking-tight sm:text-4xl">Put a block up for sale.</h2>
          <p className="mt-4 leading-relaxed text-slate">
            Choose the token, the amount and your discount. You get a link to send to your buyer, and your tokens stay yours until the trade
            settles or you cancel.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/new" className="btn-primary py-1.5 pr-1.5 pl-4 text-sm">
              Create a deal
              <span className="grid size-7 place-items-center rounded bg-white/15">
                <Arrow />
              </span>
            </Link>
          </div>
        </div>
      </section>
    </div>
  );
}

/** The hero's illustrative deal, drawn as a boarding-pass style ticket. */
function HeroTicket() {
  return (
    <figure className="relative mx-auto w-full max-w-sm lg:rotate-[2.5deg]">
      <div className="overflow-hidden rounded-2xl border border-rule-strong bg-gradient-to-b from-raised to-surface shadow-[0_40px_100px_-30px_rgb(76_125_255/0.6)]">
        <div className="flex items-center justify-between border-b border-rule px-5 py-3 font-mono text-[11px] text-dim">
          <span>Midpoint deal · MP-7Q2F</span>
          <span className="rounded-sm border border-pass/40 bg-pass/10 px-1.5 py-px text-[10px] tracking-wider text-pass uppercase">
            Settled
          </span>
        </div>
        <div className="px-5 pt-5 pb-6">
          <p className="text-xs text-slate">Seller gives</p>
          <p className="mt-1 font-mono text-2xl font-medium tracking-tight">25,000,000</p>
          <p className="font-mono text-xs text-dim">TOKEN · escrowed</p>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
            <MiniStat label="Discount" value="3%" />
            <MiniStat label="Accepts at least" value="$38,000" />
          </dl>
        </div>
        <div className="relative border-y border-dashed border-rule-strong bg-accent/[0.07] px-5 py-4 text-center">
          <span
            aria-hidden
            className="absolute top-1/2 -left-2.5 size-5 -translate-y-1/2 rounded-full border border-rule-strong bg-paper"
          />
          <span
            aria-hidden
            className="absolute top-1/2 -right-2.5 size-5 -translate-y-1/2 rounded-full border border-rule-strong bg-paper"
          />
          <p className="font-mono text-[11px] text-accent-soft">Reference price</p>
          <p className="mt-1 font-mono text-xl">$0.001652</p>
          <p className="mt-1 text-[11px] text-slate">Signed after four checks passed</p>
        </div>
        <div className="px-5 pt-5 pb-4">
          <p className="text-xs text-slate">Buyer pays</p>
          <p className="mt-1 font-mono text-2xl font-medium tracking-tight">$40,061.00</p>
          <p className="font-mono text-xs text-dim">USDC · in the same transaction</p>
          <ul className="mt-4 flex flex-wrap gap-1.5">
            {["Liquidity", "No spike", "Pools agree", "Token rules"].map((c) => (
              <li key={c} className="flex items-center gap-1 rounded-sm bg-pass/10 px-1.5 py-0.5 font-mono text-[10px] text-pass">
                <Check /> {c}
              </li>
            ))}
          </ul>
        </div>
        <div
          aria-hidden
          className="mx-5 mb-5 h-9 rounded-sm opacity-50 [background:repeating-linear-gradient(90deg,var(--ink)_0_2px,transparent_2px_4px,var(--ink)_4px_5px,transparent_5px_9px)]"
        />
      </div>
      <figcaption className="mt-4 text-center text-xs text-dim">An example deal. The numbers are illustrative, not market data.</figcaption>
    </figure>
  );
}

function SectionHead({ id, kicker, title, aside }: { id: string; kicker: string; title: string; aside: string }) {
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_0.8fr] lg:items-end">
      <div>
        <Kicker>{kicker}</Kicker>
        <h2 id={id} className="mt-4 text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-[2.6rem]">
          {title}
        </h2>
      </div>
      <p className="leading-relaxed text-slate lg:pb-1.5">{aside}</p>
    </div>
  );
}

function Kicker({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 font-mono text-xs text-accent-soft">
      <span aria-hidden className="size-2 rounded-[2px] bg-accent" />
      {children}
    </p>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="font-mono text-[11px] text-dim">{label}</dt>
      <dd className="mt-1 text-2xl font-medium tracking-tight">{value}</dd>
    </div>
  );
}

function MiniStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-rule px-2.5 py-2">
      <dt className="text-[11px] text-dim">{label}</dt>
      <dd className="mt-0.5 font-mono text-sm">{value}</dd>
    </div>
  );
}

function BoardRow({ time, live, gap, decision, alert }: { time: string; live: string; gap: string; decision: ReactNode; alert?: boolean }) {
  return (
    <tr>
      <td className="py-4 pr-2 pl-4 sm:px-5">
        <span className="rounded-sm bg-raised px-1.5 py-1 sm:tracking-widest">{time}</span>
      </td>
      <td className="px-2 py-4 text-right tabular-nums sm:px-3">{live}</td>
      <td className={`px-2 py-4 text-right tabular-nums sm:px-3 ${alert ? "text-fail" : "text-slate"}`}>{gap}</td>
      <td className="py-4 pr-4 pl-2 text-right sm:px-5">{decision}</td>
    </tr>
  );
}

function Pill({ tone, children }: { tone: "pass" | "fail"; children: ReactNode }) {
  const style = tone === "pass" ? "border-pass/40 bg-pass/10 text-pass" : "border-fail/40 bg-fail/10 text-fail";
  return (
    <span className={`inline-block rounded-sm border px-1.5 py-px font-mono text-[10px] tracking-wider uppercase ${style}`}>
      {children}
    </span>
  );
}

function Arrow() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M3 8h10M9 4l4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Check() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-3" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M3.5 8.5l3 3 6-7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconLayers() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-6" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M12 3l9 5-9 5-9-5 9-5z" strokeLinejoin="round" />
      <path d="M3 13l9 5 9-5" strokeLinejoin="round" />
    </svg>
  );
}

function IconPulse() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-6" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M3 12h4l2-6 4 12 2-6h6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconAlign() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-6" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M4 7h16M4 12h16M4 17h16" strokeLinecap="round" />
      <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

function IconShield({ className = "size-6" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className} fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M12 3l7 3v6c0 4.2-3 7.6-7 9-4-1.4-7-4.8-7-9V6l7-3z" strokeLinejoin="round" />
      <path d="M9 12l2 2 4-4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
