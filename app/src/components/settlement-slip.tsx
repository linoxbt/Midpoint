import type { ReactNode } from "react";

import { type DataProvenance, PriceProvenance } from "./data-badge";

export interface SlipSide {
  heading: string;
  primary: ReactNode;
  rows: { label: string; value: ReactNode }[];
}

/**
 * A deal as a ticket in two halves: the seller's on one side, the buyer's on
 * the other, and the reference price printed on the perforation between them.
 * The visual centre of the app.
 */
export type StampTone = keyof typeof STAMP_TONES;

export function SettlementSlip({
  seller,
  buyer,
  midpoint,
  caption,
  ticketId,
  stamp,
  kind = "deal",
  provenance,
}: {
  seller: SlipSide;
  buyer: SlipSide;
  midpoint: { label: string; value: ReactNode; detail?: ReactNode };
  caption?: ReactNode;
  /** Printed in the ticket's header strip, e.g. a shortened deal address. */
  ticketId?: ReactNode;
  /** A state stamp in the header strip, e.g. "Settled". */
  stamp?: { label: string; tone: StampTone };
  /** Names the strip: a deal or a buy request. */
  kind?: "deal" | "bid";
  /** Where the reference price comes from; labelled next to it, with the CoinGecko credit. */
  provenance?: DataProvenance;
}) {
  return (
    <figure className="w-full">
      <div className="card relative overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-rule px-5 py-2.5 font-mono text-[11px] text-dim">
          <span className="flex items-center gap-2">
            <span aria-hidden className="size-1.5 rounded-full bg-ink" />
            {kind === "bid" ? "Midpoint buy request" : "Midpoint deal"}
            {ticketId ? <span className="text-slate">{ticketId}</span> : null}
          </span>
          {stamp ? <Stamp {...stamp} /> : null}
        </div>
        <div className="grid md:grid-cols-[1fr_auto_1fr]">
          <Side side={seller} />
          <div className="flex flex-col items-center justify-center border-y border-dashed border-rule-strong px-7 py-6 text-center md:border-x md:border-y-0">
            <span className="text-xs text-slate">{midpoint.label}</span>
            <span className="mt-1.5 font-mono text-2xl font-medium tracking-tight">{midpoint.value}</span>
            {midpoint.detail ? <span className="mt-1.5 max-w-48 text-xs text-slate">{midpoint.detail}</span> : null}
            {provenance ? <PriceProvenance provenance={provenance} className="mt-3 max-w-56 justify-center" /> : null}
          </div>
          <Side side={buyer} align="end" />
        </div>
      </div>
      {caption ? <figcaption className="mt-2.5 text-xs text-dim">{caption}</figcaption> : null}
    </figure>
  );
}

const STAMP_TONES = {
  /** Neutral: open is a state, not a result. */
  open: "border-ink/30 text-ink",
  pass: "border-pass/40 bg-pass/10 text-pass",
  fail: "border-fail/40 bg-fail/10 text-fail",
  warn: "border-warn/40 bg-warn/10 text-warn",
  slate: "border-rule-strong text-slate",
} as const;

export function Stamp({ label, tone }: { label: string; tone: keyof typeof STAMP_TONES }) {
  return (
    <span className={`rounded-sm border px-1.5 py-px font-mono text-[10px] tracking-wider uppercase ${STAMP_TONES[tone]}`}>{label}</span>
  );
}

function Side({ side, align = "start" }: { side: SlipSide; align?: "start" | "end" }) {
  return (
    <div className={`px-5 py-6 ${align === "end" ? "md:text-right" : ""}`}>
      <p className="text-sm text-slate">{side.heading}</p>
      <p className="mt-1.5 font-mono text-xl font-medium tracking-tight tabular-nums">{side.primary}</p>
      <dl className="mt-5 space-y-2 text-sm">
        {side.rows.map((r) => (
          <div key={r.label} className="flex justify-between gap-4">
            <dt className="text-slate">{r.label}</dt>
            <dd className="text-right font-mono text-[13px] tabular-nums">{r.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
