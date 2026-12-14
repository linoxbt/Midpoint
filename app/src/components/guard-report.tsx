import type { GuardReport, GuardResult, PoolReason, PoolReport } from "@midpoint/core/guards";

import { formatPrice } from "@/lib/amounts";

import { CoinGeckoAttribution } from "./coingecko-attribution";
import { type DataProvenance, DataBadge } from "./data-badge";
import { Stamp } from "./settlement-slip";

const GUARD_ROWS: { key: keyof GuardReport["guards"]; title: string }[] = [
  { key: "guard1Liquidity", title: "Enough liquidity" },
  { key: "guard2Deviation", title: "No single pool spiking" },
  { key: "guard3Agreement", title: "Pools agree" },
  { key: "guard4TokenRules", title: "Token rules" },
  // Absent from reports logged before the freshness check existed; those rows are not shown.
  { key: "dataFreshness", title: "Fresh market data" },
];

const POOL_REASONS: Record<PoolReason, string> = {
  token_not_in_pool: "Token not in pool",
  missing_reserve: "No reserve reported",
  reserve_below_min: "Reserve under $10,000",
  reserve_out_of_range: "Reserve figure not credible",
  missing_created_at: "No creation time",
  too_young: "Younger than 30 minutes",
  beyond_pool_cap: "Not among the 5 pools checked",
  too_few_candles: "Fewer than 5 trading minutes",
  zero_estimate: "No usable estimate",
  candles_unavailable: "Candle data unreadable",
  no_live_price: "No live price",
  deviation: "Live price strayed over 8%",
};

const STATUS_STYLE: Record<GuardResult["status"], { label: string; className: string; mark: string }> = {
  pass: { label: "Pass", className: "border-pass/40 bg-pass/10 text-pass", mark: "✓" },
  fail: { label: "Fail", className: "border-fail/40 bg-fail/10 text-fail", mark: "✕" },
  skipped: { label: "Not run", className: "border-rule-strong text-slate", mark: "–" },
};

function usd(value: string | null, digits = 0): string {
  if (value === null) return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  return n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });
}

function percent(value: string | null): string {
  if (value === null) return "—";
  return `${(Number(value) * 100).toFixed(2)}%`;
}

function utcTime(unix: number): string {
  return new Date(unix * 1000).toISOString().slice(11, 19) + " UTC";
}

/**
 * The guard pipeline's result as the person deciding sees it: the decision,
 * each of the four checks, and every pool considered. All of it is Midpoint's
 * own calculation from CoinGecko data, and says so.
 */
export function GuardReportView({
  report,
  provenance,
  notice,
  title = "Price check",
  headingLevel = 2,
}: {
  report: GuardReport;
  provenance: DataProvenance;
  notice?: string | undefined;
  title?: string;
  /** The report's heading level: 2 directly under a page's h1 (the default), deeper when nested under another heading. */
  headingLevel?: 2 | 3 | 4;
}) {
  const accepted = report.decision === "accepted";
  const Heading = `h${headingLevel}` as const;
  return (
    <section aria-label={title} className="overflow-hidden rounded-xl border border-rule-strong bg-surface">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-rule bg-raised/50 px-5 py-3.5">
        <Heading className="font-semibold">{title}</Heading>
        <Stamp label={accepted ? "Passed" : "Refused"} tone={accepted ? "pass" : "fail"} />
        <span className="ml-auto">
          <DataBadge provenance={provenance} />
        </span>
      </header>

      <div className="space-y-5 px-5 py-5">
        {notice ? <p className="rounded-md bg-simulated/10 px-3 py-2 text-sm text-simulated">{notice}</p> : null}

        {accepted ? (
          <dl className="grid gap-4 sm:grid-cols-3">
            <div>
              <dt className="text-xs text-slate">Midpoint reference price</dt>
              <dd className="mt-1 font-mono text-xl font-medium tracking-tight tabular-nums">{formatPrice(report.priceUsd)}</dd>
              <dd className="text-xs text-slate">Our calculation from CoinGecko data</dd>
            </div>
            <div>
              <dt className="text-xs text-slate">Liquidity counted</dt>
              <dd className="mt-1 font-mono text-xl font-medium tracking-tight tabular-nums">
                {report.liquidityUsdCents === null ? "—" : usd((Number(report.liquidityUsdCents) / 100).toString())}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate">Pools used</dt>
              <dd className="mt-1 font-mono text-xl font-medium tracking-tight tabular-nums">{report.poolCount}</dd>
            </div>
          </dl>
        ) : (
          <p className="text-sm">
            <span className="font-medium text-fail">Not priced. </span>
            {report.message}
          </p>
        )}

        {report.notes.length > 0 ? (
          <ul className="space-y-1 text-sm text-warn">
            {report.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}

        <ul className="divide-y divide-rule overflow-hidden rounded-lg border border-rule">
          {GUARD_ROWS.map(({ key, title: name }) => {
            const g = report.guards[key];
            if (!g) return null;
            const s = STATUS_STYLE[g.status];
            return (
              <li key={key} className="grid items-start gap-1.5 px-4 py-3 text-sm sm:grid-cols-[11rem_5.5rem_1fr] sm:gap-4">
                <span className="font-medium">{name}</span>
                <span
                  className={`inline-flex w-fit items-center gap-1 rounded-sm border px-1.5 py-px font-mono text-[11px] ${s.className}`}
                >
                  <span aria-hidden>{s.mark}</span>
                  {s.label}
                </span>
                <span className="text-slate">{g.detail}</span>
              </li>
            );
          })}
        </ul>

        {report.pools.length > 0 ? <PoolTable pools={report.pools} /> : null}

        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-slate">
          <span>
            Evaluated {utcTime(report.evaluatedAt)} over {utcTime(report.windowStart)} to {utcTime(report.windowEnd)}. Guard results are
            Midpoint&apos;s calculations, not CoinGecko fields.
          </span>
          <CoinGeckoAttribution />
        </div>
      </div>
    </section>
  );
}

function PoolTable({ pools }: { pools: PoolReport[] }) {
  return (
    <div className="-mx-5 overflow-x-auto px-5">
      <table className="w-full min-w-[40rem] text-left text-sm">
        <caption className="pb-2 text-left text-xs text-slate">Pools considered, largest reserves first</caption>
        <thead className="text-xs text-slate">
          <tr>
            <th className="py-1.5 pr-3 font-normal">Pool</th>
            <th className="py-1.5 pr-3 text-right font-normal">Reserve</th>
            <th className="py-1.5 pr-3 text-right font-normal">30-min estimate</th>
            <th className="py-1.5 pr-3 text-right font-normal">Live</th>
            <th className="py-1.5 pr-3 text-right font-normal">Gap</th>
            <th className="py-1.5 font-normal">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-rule font-mono text-[13px] tabular-nums">
          {pools.map((p) => (
            <tr key={p.address}>
              <td className="py-2 pr-3">
                <span className="block font-sans text-sm">{p.name ?? "Unnamed pool"}</span>
                <span className="block font-mono text-[11px] text-slate" title={p.address}>
                  {p.dex ? `${p.dex} ` : ""}
                  {p.address.slice(0, 4)}…{p.address.slice(-4)}
                </span>
              </td>
              <td className="py-2 pr-3 text-right">{usd(p.reserveUsd)}</td>
              <td className="py-2 pr-3 text-right">{formatPrice(p.estimateUsd)}</td>
              <td className="py-2 pr-3 text-right">{formatPrice(p.liveUsd)}</td>
              <td className="py-2 pr-3 text-right">{percent(p.deviation)}</td>
              <td className="py-2 font-sans text-sm">
                {p.status === "used" ? (
                  <span className="text-pass">Used</span>
                ) : (
                  <span className={p.status === "excluded" ? "text-fail" : "text-slate"}>
                    {p.reason ? POOL_REASONS[p.reason] : p.status === "excluded" ? "Excluded" : "Not eligible"}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
