"use client";

import { useEffect, useRef, useState } from "react";

import { formatPrice } from "@/lib/amounts";

export interface ChartCandle {
  /** Unix seconds at the start of the minute. */
  t: number;
  /** Close in USD, as an exact decimal string and as a number for plotting. */
  close: string;
  closeN: number;
  volumeUsd: number;
}

export interface ChartRun {
  t: number;
  label: string;
  /** Which side of its line the label sits on, so neighbouring runs never collide. */
  side: "left" | "right";
}

const HEIGHT = 340;
const PAD = { top: 40, right: 132, bottom: 32, left: 76 };
/** Below this the minutes crowd; the chart scrolls sideways instead. */
const MIN_WIDTH = 680;

function hhmm(t: number): string {
  return new Date(t * 1000).toISOString().slice(11, 16);
}

function niceStep(span: number, count: number): number {
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
}

/** Shortest decimal that tells adjacent ticks apart. */
function tickLabel(v: number, step: number): string {
  const digits = Math.max(0, -Math.floor(Math.log10(step)));
  return `$${v.toFixed(digits)}`;
}

/**
 * One pool's closes through the hour around the spike. The shaded column is
 * the 30-minute estimate window of the refused run; the band is that run's
 * estimate plus or minus 8%, the line guard 2 holds the live price to.
 */
export function SpikeChart({
  candles,
  windowStart,
  windowEnd,
  estimate,
  estimateN,
  maxDeviation,
  runs,
  spike,
}: {
  candles: ChartCandle[];
  windowStart: number;
  windowEnd: number;
  estimate: string;
  estimateN: number;
  maxDeviation: number;
  runs: ChartRun[];
  spike: { t: number; closeN: number; label: string };
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(760);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(MIN_WIDTH, Math.floor(entry!.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const t0 = candles[0]!.t;
  const t1Last = candles[candles.length - 1]!.t;

  // On a narrow screen the chart scrolls sideways: open it at the spike, not at the left edge.
  useEffect(() => {
    const scroller = box.current?.parentElement;
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth) return;
    const plot = width - PAD.left - PAD.right;
    const spikeX = PAD.left + ((spike.t - t0) / Math.max(1, t1Last - t0)) * plot;
    scroller.scrollTo({ left: Math.max(0, spikeX - scroller.clientWidth * 0.6) });
  }, [width, spike.t, t0, t1Last]);

  const t1 = candles[candles.length - 1]!.t;
  const lo = Math.min(estimateN * (1 - maxDeviation), ...candles.map((c) => c.closeN));
  const hi = Math.max(estimateN * (1 + maxDeviation), ...candles.map((c) => c.closeN));
  const step = niceStep(hi - lo, 4);
  const yMin = Math.floor(lo / step) * step;
  const yMax = Math.ceil(hi / step) * step;

  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (t: number) => PAD.left + ((t - t0) / Math.max(1, t1 - t0)) * plotW;
  const y = (v: number) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;

  const yTicks: number[] = [];
  for (let v = yMin; v <= yMax + step / 2; v += step) yTicks.push(v);
  const xTicks = candles.filter((c) => c.t % 600 === 0).map((c) => c.t);

  const path = candles.map((c, i) => `${i === 0 ? "M" : "L"}${x(c.t).toFixed(1)},${y(c.closeN).toFixed(1)}`).join("");
  const bandTop = y(estimateN * (1 + maxDeviation));
  const bandBottom = y(estimateN * (1 - maxDeviation));
  const active = hover === null ? null : candles[hover]!;

  function onMove(e: React.PointerEvent<SVGRectElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const t = t0 + ((e.clientX - rect.left) / rect.width) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < candles.length; i++) if (Math.abs(candles[i]!.t - t) < Math.abs(candles[best]!.t - t)) best = i;
    setHover(best);
  }

  function onKey(e: React.KeyboardEvent<SVGSVGElement>) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const start = hover ?? candles.findIndex((c) => c.t === spike.t);
    setHover(Math.min(candles.length - 1, Math.max(0, start + (e.key === "ArrowRight" ? 1 : -1))));
  }

  return (
    <div ref={box} className="relative" style={{ minWidth: MIN_WIDTH }}>
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`Closing price by minute from ${hhmm(t0)} to ${hhmm(t1)} UTC. ${spike.label} at ${hhmm(spike.t)} UTC. Use the arrow keys to read each minute.`}
        tabIndex={0}
        onKeyDown={onKey}
        onBlur={() => setHover(null)}
        className="block overflow-visible text-[11px]"
      >
        {/* Estimate window of the refused run */}
        <rect x={x(windowStart)} y={PAD.top} width={x(windowEnd) - x(windowStart)} height={plotH} className="fill-replay/10" />
        <text x={x(windowStart) + 6} y={PAD.top - 8} className="fill-slate">
          30-minute estimate window
        </text>

        {/* Grid and y axis */}
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={PAD.left + plotW} y1={y(v)} y2={y(v)} className="stroke-rule" strokeWidth={1} />
            <text x={PAD.left - 8} y={y(v)} dy="0.32em" textAnchor="end" className="fill-slate tabular-nums">
              {tickLabel(v, step)}
            </text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={t} x={x(t)} y={HEIGHT - PAD.bottom + 18} textAnchor="middle" className="fill-slate tabular-nums">
            {hhmm(t)}
          </text>
        ))}

        {/* The 8% band and the estimate, across the window they apply to */}
        <rect
          x={x(windowStart)}
          y={bandTop}
          width={x(windowEnd) - x(windowStart)}
          height={bandBottom - bandTop}
          className="fill-slate/10"
        />
        <line
          x1={PAD.left}
          x2={PAD.left + plotW}
          y1={y(estimateN)}
          y2={y(estimateN)}
          className="stroke-slate"
          strokeWidth={1.5}
          strokeDasharray="6 4"
        />
        <text x={PAD.left + plotW + 8} y={y(estimateN)} dy="0.32em" className="fill-slate">
          <tspan x={PAD.left + plotW + 8}>Estimate {formatPrice(estimate)}</tspan>
          <tspan x={PAD.left + plotW + 8} dy="1.3em">
            band ±{Math.round(maxDeviation * 100)}%
          </tspan>
        </text>

        {/* Replay times */}
        {runs.map((r) => (
          <g key={r.t}>
            <line x1={x(r.t)} x2={x(r.t)} y1={PAD.top} y2={PAD.top + plotH} className="stroke-rule-strong" strokeWidth={1} />
            <text
              x={x(r.t) + (r.side === "left" ? -6 : 6)}
              y={PAD.top - 22}
              textAnchor={r.side === "left" ? "end" : "start"}
              className="fill-ink font-medium"
            >
              {r.label}
            </text>
          </g>
        ))}

        <path d={path} fill="none" className="stroke-accent-soft" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />

        {/* The spike */}
        <circle cx={x(spike.t)} cy={y(spike.closeN)} r={5} className="fill-fail stroke-surface" strokeWidth={2} />
        <text x={x(spike.t) - 10} y={y(spike.closeN)} dy="0.32em" textAnchor="end" className="fill-ink font-medium">
          {spike.label}
        </text>

        {/* Hover layer */}
        {active ? (
          <g pointerEvents="none">
            <line x1={x(active.t)} x2={x(active.t)} y1={PAD.top} y2={PAD.top + plotH} className="stroke-slate" strokeWidth={1} />
            <circle cx={x(active.t)} cy={y(active.closeN)} r={4} className="fill-ink stroke-surface" strokeWidth={2} />
          </g>
        ) : null}
        <rect
          x={PAD.left}
          y={PAD.top}
          width={plotW}
          height={plotH}
          fill="transparent"
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        />
      </svg>

      {active ? (
        <div
          role="status"
          className="pointer-events-none absolute top-12 rounded-md border border-rule bg-surface px-3 py-2 text-xs shadow-sm"
          style={{ left: Math.min(Math.max(x(active.t) - 80, 0), width - 168) }}
        >
          <div className="text-sm font-semibold tabular-nums">{formatPrice(active.close)}</div>
          <div className="text-slate tabular-nums">
            Close at {hhmm(active.t)} UTC,{" "}
            {active.volumeUsd.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })} traded
          </div>
        </div>
      ) : null}
    </div>
  );
}
