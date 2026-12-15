"use client";

import Link from "next/link";
import { type FormEvent, useRef, useState } from "react";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { UI_DEFAULTS } from "@midpoint/core/config";

import { PriceProvenance, provenanceOf } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { PageHeader } from "@/components/page-header";
import { usePublicConfig } from "@/components/providers";
import { SavingsMeter } from "@/components/savings-meter";
import { TokenCheck } from "@/components/token-check";
import { formatPrice, formatUnits, parseUnits } from "@/lib/amounts";
import { fetchPreview } from "@/lib/api";
import { expectedPayment } from "@/lib/deal-math";
import { type CheckMode, type CheckOutcome, checkOutcome, exampleBlock, MAINNET_EXAMPLES, tokenRefusal } from "@/lib/price-check";
import { field } from "@/lib/terms";

const MODES: { id: CheckMode; label: string; hint: string }[] = [
  {
    id: "devnet",
    label: "Devnet test token",
    hint: "A devnet mint, as a deal would use it. Its prices are simulated test data: a recorded mainnet BONK market, re-addressed to this token.",
  },
  {
    id: "mainnet",
    label: "Mainnet token · live",
    hint: "Any Solana mainnet token, checked now against real CoinGecko data and compared with Jupiter. Nothing is signed.",
  },
];

/** Runs the token rules and the five price checks on any mint, without creating a deal. */
export function PriceCheck() {
  const cfg = usePublicConfig();
  // A mainnet deployment checks mainnet tokens live already: there is nothing to choose.
  const choosable = cfg?.cluster !== "mainnet-beta";
  const [mode, setMode] = useState<CheckMode>("devnet");
  const [mintText, setMintText] = useState("");
  const [checking, setChecking] = useState(false);
  const [outcome, setOutcome] = useState<{ mode: CheckMode; result: CheckOutcome } | null>(null);
  const run = useRef(0);

  async function checkMint(mint: string, m: CheckMode) {
    const id = ++run.current;
    if (!isBase58Pubkey(mint)) {
      setOutcome({ mode: m, result: { state: "error", message: "That is not a Solana mint address." } });
      return;
    }
    setChecking(true);
    const network = choosable && m === "mainnet" ? "mainnet" : undefined;
    const res = await fetchPreview(mint, undefined, network);
    if (id !== run.current) return;
    setOutcome({ mode: m, result: checkOutcome(res, network ? "mainnet" : "devnet") });
    setChecking(false);
  }

  function check(e: FormEvent) {
    e.preventDefault();
    void checkMint(mintText.trim(), mode);
  }

  function choose(m: CheckMode) {
    if (m === mode) return;
    run.current++;
    setMode(m);
    setOutcome(null);
    setChecking(false);
  }

  const shown = outcome?.mode === mode ? outcome.result : null;
  const body = shown?.state === "ok" ? shown.body : null;
  const live = choosable && mode === "mainnet";
  const accepted = body?.token.rulesOk && body.guardReport.decision === "accepted";
  const refusal = body ? tokenRefusal(body.token, live || !choosable ? "mainnet" : "devnet") : null;
  const hint = MODES.find((m) => m.id === mode)!.hint;

  return (
    <>
      <PageHeader title="Price check">Would Midpoint sign a price for this token?</PageHeader>

      <form onSubmit={check} className="card p-6">
        {choosable ? (
          <div className="mb-5">
            <div role="radiogroup" aria-label="Which token" className="grid w-full grid-cols-2 gap-1 rounded-full bg-raised p-1 sm:inline-grid sm:w-auto">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={mode === m.id}
                  onClick={() => choose(m.id)}
                  className={`rounded-full px-2 py-2 text-center text-[13px] font-medium whitespace-nowrap sm:px-4 sm:text-sm transition-[background-color,color,box-shadow] duration-200 ${
                    mode === m.id ? "bg-surface text-ink shadow-[var(--shadow-soft)]" : "text-slate hover:text-ink"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <p className="mt-3 max-w-2xl text-sm text-slate">{hint}</p>
          </div>
        ) : null}
        <label htmlFor="mint" className="font-medium tracking-[-0.03em]">
          {live ? "Mainnet token mint address" : "Token mint address"}
        </label>
        <div className="mt-3 flex gap-2">
          <input
            id="mint"
            value={mintText}
            onChange={(e) => setMintText(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            placeholder="Mint address"
            aria-invalid={shown && shown.state === "error" ? true : undefined}
            aria-describedby={shown && shown.state !== "ok" ? "mint-error" : undefined}
            className="min-w-0 flex-1 rounded-full border border-rule bg-paper px-4 py-2.5 font-mono text-sm"
          />
          <button type="submit" disabled={checking || !mintText.trim()} className="btn-primary h-11 px-5 text-sm whitespace-nowrap">
            {checking ? "Checking…" : "Run checks"}
          </button>
        </div>
        {live ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate">Try</span>
            {MAINNET_EXAMPLES.map((t) => (
              <button
                key={t.mint}
                type="button"
                disabled={checking}
                onClick={() => {
                  setMintText(t.mint);
                  void checkMint(t.mint, "mainnet");
                }}
                className="rounded-full border border-rule bg-surface px-3 py-1 font-mono text-[13px] transition-colors hover:border-rule-strong disabled:opacity-50"
                title={t.mint}
              >
                {t.symbol}
              </button>
            ))}
          </div>
        ) : null}
        {shown && shown.state !== "ok" ? (
          <p
            id="mint-error"
            role={shown.state === "error" ? "alert" : "status"}
            className={`mt-3 text-sm ${shown.state === "error" ? "text-fail" : "text-warn"}`}
          >
            {shown.message}
          </p>
        ) : null}
      </form>

      {body ? (
        <div className="mt-8 space-y-6">
          <div className="card flex flex-wrap items-center justify-between gap-4 px-6 py-5">
            <div className="space-y-1.5">
              <p className={`text-sm font-medium ${accepted ? "text-pass" : "text-fail"}`}>
                {accepted ? "Midpoint would sign a price" : "Midpoint would not sign a price right now"}
              </p>
              <p className="font-mono text-2xl tabular-nums">{accepted ? formatPrice(body.guardReport.priceUsd) : "—"}</p>
              <PriceProvenance provenance={provenanceOf(body)} />
            </div>
            {accepted && !live ? (
              <Link href={`/app/sell?mint=${encodeURIComponent(body.token.mint)}`} className="btn-primary h-10 px-5 text-sm">
                Sell this token
              </Link>
            ) : null}
          </div>
          <TokenCheck body={body} refusal={refusal} />
          <GuardReportView report={body.guardReport} provenance={provenanceOf(body)} notice={body.notice} title="Price checks" />
          {live && accepted ? <MarketComparison key={body.token.mint} body={body} /> : null}
        </div>
      ) : null}
    </>
  );
}

/**
 * For a live mainnet token: what a block of it would settle for through
 * Midpoint against selling or buying the same block on Jupiter now.
 */
function MarketComparison({ body }: { body: NonNullable<Extract<CheckOutcome, { state: "ok" }>["body"]> }) {
  const decimals = body.token.decimals ?? 0;
  const priceE18 = body.guardReport.priceUsdE18 ? BigInt(body.guardReport.priceUsdE18) : 0n;
  const suggested = exampleBlock(priceE18, decimals);
  const [text, setText] = useState<string | null>(null);
  const symbol = body.token.symbol ?? "tokens";
  const amountText = text ?? (suggested === null ? "" : formatUnits(suggested, decimals).replaceAll(",", ""));
  const amount = field(amountText, (t) => parseUnits(t, decimals));
  const payment = amount.ok
    ? expectedPayment({ tokenAmount: amount.value, tokenDecimals: decimals, priceUsdE18: priceE18, discountBps: UI_DEFAULTS.DISCOUNT_BPS })
    : null;

  return (
    <section aria-labelledby="compare-h" className="space-y-4">
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h2 id="compare-h" className="font-semibold">
            A block through Midpoint, against Jupiter
          </h2>
          <p className="mt-1 max-w-xl text-sm text-slate">
            At the reference price above with a {UI_DEFAULTS.DISCOUNT_BPS / 100}% discount, the usual default. Change the block size to see
            how the market quote moves.
          </p>
        </div>
        <div className="w-full max-w-56">
          <label htmlFor="block" className="block text-sm font-medium">
            Block size ({symbol})
          </label>
          <input
            id="block"
            value={amountText}
            onChange={(e) => setText(e.target.value)}
            inputMode="decimal"
            autoComplete="off"
            aria-invalid={!amount.ok && amount.error ? true : undefined}
            className="mt-1.5 w-full rounded-md border border-rule bg-surface px-3 py-2 text-sm tabular-nums"
          />
          {!amount.ok && amount.error ? (
            <p className="mt-1 text-xs text-fail">{amount.error[0]!.toUpperCase() + amount.error.slice(1)}.</p>
          ) : null}
        </div>
      </div>
      {amount.ok ? (
        <SavingsMeter
          mint={body.token.mint}
          tokenAmount={amount.value}
          tokenDecimals={decimals}
          payment={payment}
          symbol={symbol}
          network="mainnet"
        />
      ) : null}
    </section>
  );
}
