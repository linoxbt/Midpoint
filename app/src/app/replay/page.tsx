import type { Metadata } from "next";

import { toDecimalString } from "@midpoint/core/decimal";
import type { PoolReport } from "@midpoint/core/guards";
import { PUMP_REPLAY } from "@midpoint/core/pump-replay";

import { CoinGeckoAttribution } from "@/components/coingecko-attribution";
import { DataBadge } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { formatPrice } from "@/lib/amounts";
import { chartCandles, type ReplayBody, runReplay } from "@/server/services/replay";

import { type ChartCandle, SpikeChart } from "./spike-chart";

export const metadata: Metadata = {
  title: "Pump Test: a real spike, replayed",
  description: "Midpoint's price checks replayed on a real, recorded price spike. Historical replay, not a live event.",
};

const FIXTURE_URL = "https://github.com/linoxbt/Midpoint/tree/HEAD/packages/core/fixtures/pump-replay";

function when(t: number): string {
  const d = new Date(t * 1000);
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `${day}, ${d.toISOString().slice(11, 16)} UTC`;
}

function pct(value: string | null): string {
  return value === null ? "—" : `${(Number(value) * 100).toFixed(1)}%`;
}

function spikeRow(body: ReplayBody): PoolReport | undefined {
  return body.guardReport.pools.find((p) => p.address === PUMP_REPLAY.event.pool);
}

/** Both runs. The recording never changes, so the result is computed once and cached. */
async function replayRuns(): Promise<[ReplayBody, ReplayBody]> {
  "use cache";
  const { event } = PUMP_REPLAY;
  return Promise.all([runReplay(PUMP_REPLAY, event.calmAt), runReplay(PUMP_REPLAY, event.spikeAt)]);
}

export default async function ReplayPage() {
  const { event } = PUMP_REPLAY;
  const [calm, spike] = await replayRuns();
  const row = spikeRow(spike);
  const symbol = spike.token.symbol ?? "the token";
  const pool = event.poolName ?? event.pool;
  const maxDeviation = Number(spike.guardReport.thresholds.MAX_POOL_DEVIATION);

  const candles: ChartCandle[] = chartCandles(PUMP_REPLAY).map((c) => {
    const close = toDecimalString(c.close, 12);
    return { t: c.timestamp, close, closeN: Number(close), volumeUsd: Number(toDecimalString(c.volume, 2)) };
  });
  const spikeClose = row?.liveUsd ?? null;
  const direction = row?.liveUsd && row.estimateUsd && Number(row.liveUsd) < Number(row.estimateUsd) ? "below" : "above";

  return (
    <div className="space-y-12">
      <header className="max-w-3xl space-y-5">
        <p className="flex flex-wrap items-center gap-3 text-sm text-replay">
          <DataBadge provenance="historical-replay" />
          <span>{spike.badge}</span>
        </p>
        <h1 className="text-4xl leading-[1.1] font-semibold tracking-tight text-balance">
          A real price spike, replayed through the same checks
        </h1>
        <p className="text-lg leading-relaxed text-slate">
          At {when(event.spikeAt)}, {symbol} closed {pct(row?.deviation ?? null)} {direction} its 30-minute average in the {pool} pool on{" "}
          {event.dex ?? "a DEX"}. Replayed through Midpoint&apos;s price signer, the guards refuse to sign at that minute. Ten minutes
          earlier, the same code would have signed at {formatPrice(calm.guardReport.priceUsd)}.
        </p>
      </header>

      <section aria-labelledby="chart-h" className="rounded-lg border border-rule bg-surface p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="chart-h" className="font-semibold">
            {symbol} closing price by minute, {pool}
          </h2>
          <a href={event.chartLink} className="text-sm text-slate underline underline-offset-4 hover:text-ink">
            Check this chart on GeckoTerminal
          </a>
        </div>
        <div className="mt-4 overflow-x-auto">
          <SpikeChart
            candles={candles}
            windowStart={spike.guardReport.windowStart}
            windowEnd={spike.guardReport.windowEnd}
            estimate={row?.estimateUsd ?? "0"}
            estimateN={Number(row?.estimateUsd ?? 0)}
            maxDeviation={maxDeviation}
            runs={[
              { t: event.calmAt, label: "Run 1: would sign", side: "left" },
              { t: event.spikeAt, label: "Run 2: refused", side: "right" },
            ]}
            spike={{ t: event.spikeAt, closeN: Number(spikeClose ?? 0), label: `${pct(row?.deviation ?? null)} ${direction} estimate` }}
          />
        </div>
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer text-slate hover:text-ink">Show the candles as a table</summary>
          <div className="mt-3 max-h-80 overflow-y-auto">
            <table className="w-full text-left tabular-nums">
              <thead className="sticky top-0 bg-surface text-xs text-slate">
                <tr>
                  <th className="py-1.5 pr-4 font-normal">Minute (UTC)</th>
                  <th className="py-1.5 pr-4 text-right font-normal">Close</th>
                  <th className="py-1.5 text-right font-normal">Traded</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {candles.map((c) => (
                  <tr key={c.t} className={c.t === event.spikeAt ? "font-semibold" : undefined}>
                    <td className="py-1.5 pr-4">{new Date(c.t * 1000).toISOString().slice(11, 16)}</td>
                    <td className="py-1.5 pr-4 text-right">{formatPrice(c.close)}</td>
                    <td className="py-1.5 text-right">
                      {c.volumeUsd.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </section>

      <section aria-labelledby="runs-h" className="space-y-5">
        <h2 id="runs-h" className="text-2xl font-semibold tracking-tight">
          Two runs of the price signer&apos;s checks
        </h2>
        <div className="grid gap-6 xl:grid-cols-2">
          <RunColumn
            heading={`Run 1: ${when(event.calmAt)}`}
            verdict={`Would sign at ${formatPrice(calm.guardReport.priceUsd)}`}
            body={calm}
            ok
          />
          <RunColumn
            heading={`Run 2: ${when(event.spikeAt)}`}
            verdict={`Refused: the ${pool} pool was ${pct(row?.deviation ?? null)} ${direction} its estimate`}
            body={spike}
            ok={false}
          />
        </div>
      </section>

      <section aria-labelledby="method-h" className="max-w-3xl space-y-4 text-slate">
        <h2 id="method-h" className="text-xl font-semibold tracking-tight text-ink">
          What was replayed, and what was not
        </h2>
        <p>
          Each run is the guard code the price signer uses, evaluated as if the clock read that minute: candles are fetched up to the end of
          that minute, the estimate is the volume-weighted average of the 30 minutes before it, and the live price is the close of the
          minute itself. The replay route has no signing key, so it can produce a report but never a signed price.
        </p>
        <p>{spike.notes[0]}</p>
        {PUMP_REPLAY.token2022Build ? (
          <p>
            {symbol} is a Token-2022 token whose only extensions are metadata, so the token rules applied are those of the program&apos;s
            Token-2022 build. The classic build accepts only classic SPL tokens and would refuse it at the token check, before any price is
            looked at.
          </p>
        ) : null}
        <p>
          The responses were recorded once and are served from the repository, so the replay gives the same answer every time. They come
          from {spike.recordedFrom}.{" "}
          <a href={FIXTURE_URL} className="text-ink underline underline-offset-4">
            Read the recorded responses
          </a>
          .
        </p>
        <pre className="overflow-x-auto rounded-md border border-rule bg-surface p-4 font-mono text-xs text-ink">
          {`curl -X POST /api/replay -H 'content-type: application/json' \\
  -d '{"mint":"${PUMP_REPLAY.mint}","pool":"${event.pool}","asOf":${event.spikeAt}}'`}
        </pre>
        <CoinGeckoAttribution />
      </section>
    </div>
  );
}

function RunColumn({ heading, verdict, body, ok }: { heading: string; verdict: string; body: ReplayBody; ok: boolean }) {
  return (
    <div className="min-w-0 space-y-3">
      <div className={`border-l-2 pl-4 ${ok ? "border-pass" : "border-fail"}`}>
        <h3 className="text-sm text-slate">{heading}</h3>
        <p className={`mt-1 text-lg font-semibold ${ok ? "text-pass" : "text-fail"}`}>{verdict}</p>
      </div>
      <GuardReportView report={body.guardReport} provenance="historical-replay" title="Price check at that minute" />
    </div>
  );
}
