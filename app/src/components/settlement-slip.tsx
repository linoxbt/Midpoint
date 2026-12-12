import type { ReactNode } from "react";

export interface SlipSide {
  heading: string;
  primary: ReactNode;
  rows: { label: string; value: ReactNode }[];
}

/**
 * A deal as a two-part slip: seller on one side, buyer on the other, and the
 * reference price on the line between them. The visual centre of the app.
 */
export function SettlementSlip({
  seller,
  buyer,
  midpoint,
  footer,
  caption,
}: {
  seller: SlipSide;
  buyer: SlipSide;
  midpoint: { label: string; value: ReactNode; detail?: ReactNode };
  footer?: ReactNode;
  caption?: ReactNode;
}) {
  return (
    <figure className="w-full">
      <div className="relative grid overflow-hidden rounded-lg border border-rule bg-surface md:grid-cols-[1fr_auto_1fr]">
        <Side side={seller} />
        <div className="relative flex flex-col items-center justify-center border-y border-dashed border-rule-strong px-6 py-5 text-center md:border-x md:border-y-0">
          <span className="text-xs text-slate">{midpoint.label}</span>
          <span className="mt-1 text-2xl font-semibold tracking-tight">{midpoint.value}</span>
          {midpoint.detail ? <span className="mt-1 max-w-48 text-xs text-slate">{midpoint.detail}</span> : null}
        </div>
        <Side side={buyer} align="end" />
        {footer ? <div className="border-t border-rule px-5 py-3 text-sm md:col-span-3">{footer}</div> : null}
      </div>
      {caption ? <figcaption className="mt-2 text-xs text-slate">{caption}</figcaption> : null}
    </figure>
  );
}

function Side({ side, align = "start" }: { side: SlipSide; align?: "start" | "end" }) {
  return (
    <div className={`px-5 py-5 ${align === "end" ? "md:text-right" : ""}`}>
      <p className="text-sm text-slate">{side.heading}</p>
      <p className="mt-1 text-xl font-semibold tracking-tight tabular-nums">{side.primary}</p>
      <dl className="mt-4 space-y-1.5 text-sm">
        {side.rows.map((r) => (
          <div key={r.label} className="flex justify-between gap-4">
            <dt className="text-slate">{r.label}</dt>
            <dd className="text-right font-medium tabular-nums">{r.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
