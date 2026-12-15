"use client";

import { useEffect, useState } from "react";

import { type ApiResult, fetchQuote, type PreviewNetwork, type QuoteBody } from "@/lib/api";
import { formatUnits, formatUsdc } from "@/lib/amounts";
import { savingsFromQuote } from "@/lib/savings";

import { usePublicConfig } from "./providers";

/**
 * Two indicative Jupiter quotes against the Midpoint settlement: what selling
 * the same tokens on the market would return, and what the same USDC would
 * buy. Jupiter only routes mainnet tokens, so on devnet this says so plainly,
 * unless the token being shown is a mainnet token (`network="mainnet"`, the
 * live price check), which Jupiter quotes on any deployment.
 */
export function SavingsMeter({
  mint,
  tokenAmount,
  tokenDecimals,
  payment,
  symbol,
  network,
}: {
  mint: string;
  tokenAmount: bigint;
  tokenDecimals: number;
  payment: bigint | null;
  symbol: string;
  network?: PreviewNetwork;
}) {
  const cfg = usePublicConfig();
  const quotable = network === "mainnet" || cfg?.cluster === "mainnet-beta";
  const [result, setResult] = useState<ApiResult<QuoteBody> | null>(null);

  useEffect(() => {
    if (!quotable || tokenAmount <= 0n) return;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      setResult(null);
      void fetchQuote(mint, tokenAmount, payment, ctrl.signal, network).then((r) => {
        if (!ctrl.signal.aborted) setResult(r);
      });
    }, 400);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [quotable, mint, tokenAmount, payment, network]);

  return (
    <section aria-label="Savings against the market" className="rounded-lg border border-rule bg-surface px-5 py-4">
      <h2 className="font-semibold">Against the open market</h2>
      <MeterBody
        result={
          quotable
            ? result
            : {
                ok: false,
                status: 409,
                error: { code: "QuotesUnavailable", message: "" },
              }
        }
        tokenAmount={tokenAmount}
        tokenDecimals={tokenDecimals}
        payment={payment}
        symbol={symbol}
      />
    </section>
  );
}

function MeterBody({
  result,
  tokenAmount,
  tokenDecimals,
  payment,
  symbol,
}: {
  result: ApiResult<QuoteBody> | null;
  tokenAmount: bigint;
  tokenDecimals: number;
  payment: bigint | null;
  symbol: string;
}) {
  if (tokenAmount <= 0n) return <p className="mt-2 text-sm text-slate">Enter an amount to compare.</p>;
  if (result === null) return <p className="mt-2 text-sm text-slate">Fetching Jupiter quotes…</p>;
  if (!result.ok) {
    const text =
      result.error.code === "QuotesUnavailable"
        ? "Jupiter routes mainnet tokens only, so there is no market quote to compare on devnet."
        : `No market quote right now: ${result.error.message}.`;
    return <p className="mt-2 text-sm text-slate">{text}</p>;
  }
  const q = result.body;
  const s = savingsFromQuote(q, tokenAmount, payment);
  const time = q.asOf.slice(11, 19);
  return (
    <>
      <dl className="mt-3 grid gap-4 sm:grid-cols-2">
        <div>
          <dt className="text-sm text-slate">Seller, selling on Jupiter</dt>
          {q.sell.ok ? (
            <>
              <dd className="mt-0.5 text-lg font-semibold tabular-nums">{formatUsdc(BigInt(q.sell.outAmount))}</dd>
              {s.seller !== null ? (
                <dd className={`text-sm ${s.seller >= 0n ? "text-pass" : "text-fail"}`}>
                  {s.seller >= 0n
                    ? `${formatUsdc(s.seller)} less than this deal pays`
                    : `${formatUsdc(-s.seller)} more than this deal pays`}
                </dd>
              ) : null}
            </>
          ) : (
            <dd className="mt-0.5 text-sm text-slate">No route: {q.sell.error}</dd>
          )}
        </div>
        <div>
          <dt className="text-sm text-slate">Buyer, spending the same USDC on Jupiter</dt>
          {q.buy === null ? (
            <dd className="mt-0.5 text-sm text-slate">Needs a reference price first.</dd>
          ) : q.buy.ok ? (
            <>
              <dd className="mt-0.5 text-lg font-semibold tabular-nums">
                {formatUnits(BigInt(q.buy.outAmount), tokenDecimals, 2)} {symbol}
              </dd>
              {s.buyer !== null ? (
                <dd className={`text-sm ${s.buyer >= 0n ? "text-pass" : "text-fail"}`}>
                  {s.buyer >= 0n
                    ? `Fewer tokens, worth ${formatUsdc(s.buyer)} at the deal price`
                    : `More tokens, worth ${formatUsdc(-s.buyer)} at the deal price`}
                </dd>
              ) : null}
            </>
          ) : (
            <dd className="mt-0.5 text-sm text-slate">No route: {q.buy.error}</dd>
          )}
        </div>
      </dl>
      <p className="mt-3 text-xs text-slate">
        Indicative Jupiter quotes as of {time} UTC. Market quotes change every second. Midpoint settlement does not use Jupiter. Savings are
        Midpoint&apos;s calculation.
      </p>
    </>
  );
}
