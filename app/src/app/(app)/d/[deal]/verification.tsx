"use client";

import { bytesToHex } from "@noble/hashes/utils.js";
import { useEffect, useMemo, useState } from "react";

import type { BidAccount, DealAccount } from "@midpoint/core/solana";
import { settledBid, settledDeal, type SettledOrder, type StepStatus, type VerifyResult } from "@midpoint/core/settlement";

import { Address } from "@/components/address";
import { CoinGeckoAttribution } from "@/components/coingecko-attribution";
import { DataBadge } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { formatBps, formatPrice, formatUnits, formatUsdc } from "@/lib/amounts";
import { fetchSecondPrice, type SecondPriceBody, sourcesUrl } from "@/lib/api";
import type { PublicConfig } from "@/lib/public-config";
import { decimalE18 } from "@/lib/order-format";
import { METHODOLOGY, runVerification, type VerificationOutcome } from "@/lib/verify";

type Run = { key: string; outcome: VerificationOutcome } | { key: string; error: string };

const MARK: Record<StepStatus, { glyph: string; className: string; label: string }> = {
  pass: { glyph: "✓", className: "text-pass", label: "Passed" },
  fail: { glyph: "✕", className: "text-fail", label: "Failed" },
  skipped: { glyph: "–", className: "text-slate", label: "Not checked" },
};

function utc(secs: bigint | number | string): string {
  return new Date(Number(secs) * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven"];

/** The one-line verdict: verified only when every check ran and passed. */
function summary(result: VerifyResult): { text: string; className: string } {
  const steps = result.steps;
  if (result.verdict === "verified") return { text: `All ${NUMBER_WORDS[steps.length] ?? steps.length} checks passed.`, className: "text-pass" };
  if (result.verdict === "partial") {
    const passed = steps.filter((s) => s.status === "pass").length;
    const skipped = steps.map((s, i) => (s.status === "skipped" ? i + 1 : null)).filter((n) => n !== null);
    return {
      text:
        `Partially verified: checks 1 to ${passed} passed; ${skipped.length === 1 ? "check" : "checks"} ${skipped.join(" and ")} ` +
        `could not run, so the price evidence is not verified.`,
      className: "text-warn",
    };
  }
  return {
    text: `Check ${steps.findIndex((s) => s.status === "fail") + 1} failed. Do not rely on this settlement.`,
    className: "text-fail",
  };
}

type OrderProps = { address: string; deal: DealAccount; bid?: undefined } | { address: string; bid: BidAccount; deal?: undefined };

/**
 * The verification page for a settled deal or filled buy request: "Verify it
 * yourself", which re-runs every check in this browser against the RPC node
 * and the logged responses, the settlement record, and the price check as
 * signed. `knownSignature` is the settlement this browser just sent, if any.
 */
export function Verification(props: OrderProps & { cfg: PublicConfig; knownSignature?: string | null }) {
  const { address, deal, bid, cfg } = props;
  const knownSignature = props.knownSignature ?? null;
  const order = useMemo(() => (deal ? settledDeal(address, deal) : settledBid(address, bid!)), [address, deal, bid]);
  const [attempt, setAttempt] = useState(0);
  const [run, setRun] = useState<Run | null>(null);
  const key = `${order.kind}:${address}:${knownSignature ?? ""}:${attempt}`;

  useEffect(() => {
    let live = true;
    runVerification(cfg, order, knownSignature)
      .then((outcome) => live && setRun({ key, outcome }))
      .catch((e: unknown) => live && setRun({ key, error: e instanceof Error ? e.message : String(e) }));
    return () => {
      live = false;
    };
  }, [cfg, order, knownSignature, key]);

  const current = run?.key === key ? run : null;
  const outcome = current && "outcome" in current ? current.outcome : null;
  const done = outcome?.state === "done" ? outcome : null;
  const record = done?.record ?? null;
  const verdict = done ? summary(done.result) : null;
  const instruction = order.kind === "deal" ? "take" : "fill_bid";
  const noun = order.kind === "deal" ? "deal" : "buy request";

  return (
    <div className="space-y-8">
      <section aria-labelledby="verify-heading" className="rounded-lg border border-rule bg-surface">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-rule px-5 py-4">
          <h2 id="verify-heading" className="font-semibold">
            Verify it yourself
          </h2>
          <p className="text-sm text-slate">Checked in your browser against the Solana network and the logged CoinGecko responses.</p>
          <button
            type="button"
            onClick={() => setAttempt((a) => a + 1)}
            disabled={!current}
            className="ml-auto rounded-md border border-rule px-2.5 py-1 text-sm hover:border-rule-strong disabled:opacity-50"
          >
            {current ? "Run again" : "Checking…"}
          </button>
        </header>
        <div className="px-5 py-4">
          {!current ? (
            <p className="text-sm text-slate">Reading the settlement transaction and checking it…</p>
          ) : "error" in current ? (
            <p className="text-sm text-fail">The checks could not run: {current.error}. The network may be busy; run them again.</p>
          ) : outcome?.state === "no-transaction" ? (
            <p className="text-sm text-fail">
              No successful {instruction} transaction for this {noun} was found on {cfg.cluster}, so nothing could be checked. If it settled
              moments ago, the network may not have indexed it yet: run the checks again shortly.
            </p>
          ) : done && verdict ? (
            <>
              <p role="status" className={`mb-4 font-medium ${verdict.className}`}>
                {verdict.text}
              </p>
              <ol className="space-y-3">
                {done.result.steps.map((step, i) => {
                  const mark = MARK[step.status];
                  return (
                    <li key={step.id} className="grid grid-cols-[1.5rem_1fr] gap-x-2">
                      <span aria-label={mark.label} className={`font-semibold ${mark.className}`}>
                        {mark.glyph}
                      </span>
                      <div className="min-w-0">
                        <p className={step.status === "fail" ? "text-fail" : step.status === "skipped" ? "text-slate" : ""}>
                          {i + 1}. {step.label}
                          {step.status === "skipped" ? " (not verified)" : ""}
                        </p>
                        <p className="text-sm text-slate [overflow-wrap:anywhere]">{step.detail}</p>
                        {step.id === "sources" && done.simulatedNotice ? (
                          <p className="mt-1 text-sm font-medium text-simulated">{done.simulatedNotice}.</p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
              {done.recordProblem ? <p className="mt-4 text-sm text-warn">Attestation log: {done.recordProblem}.</p> : null}
            </>
          ) : null}
        </div>
      </section>

      <SettlementRecord order={order} done={done} />

      {record ? (
        <>
          <GuardReportView
            report={record.report}
            provenance={record.mode === "fixture" ? "simulated" : "live"}
            notice={
              record.mode === "fixture"
                ? "SIMULATED TEST DATA: devnet prices come from a recorded mainnet BONK market (2026-12-12), not from this token."
                : undefined
            }
            title="Price check at signing"
          />
          <section aria-labelledby="method-heading" className="max-w-3xl space-y-2">
            <h2 id="method-heading" className="font-semibold">
              Methodology
            </h2>
            <p className="text-sm text-slate">{METHODOLOGY}</p>
          </section>
          <RawSources digestHex={record.digestHex} record={record} simulatedNotice={done?.simulatedNotice ?? null} />
        </>
      ) : done ? (
        <p className="max-w-3xl text-sm text-slate">
          The attestation log has no record of this signature, so the pool-by-pool price check is not available and the price evidence is not
          verified. The checks above use chain data only.
        </p>
      ) : null}

      <SecondSource cfg={cfg} mint={order.tokenMint} settledPrice={order.priceUsdE18} />
    </div>
  );
}

function SettlementRecord({ order, done }: { order: SettledOrder; done: Extract<VerificationOutcome, { state: "done" }> | null }) {
  const record = done?.record ?? null;
  const result = done?.result ?? null;
  const account = order.kind === "deal" ? "Deal account" : "Buy request account";
  const fromTx = (v: bigint | null | undefined) => (v != null ? formatUsdc(v) : "…");
  const today =
    result?.attesterIsCurrent === true
      ? "Same key"
      : result?.attesterIsCurrent === false
        ? "Rotated since (not a failure: the program accepted this key at settlement)"
        : result
          ? "Could not be read"
          : "…";
  const rows: { label: string; value: React.ReactNode; source: string }[] = [
    { label: "Token mint", value: <Address value={order.tokenMint} />, source: account },
    { label: "Amount", value: formatUnits(order.tokenAmount, order.tokenDecimals), source: account },
    { label: "Discount", value: formatBps(order.discountBps), source: account },
    order.kind === "deal"
      ? { label: "Seller minimum", value: formatUsdc(order.minProceedsUsdc!), source: account }
      : { label: "Seller minimum", value: fromTx(result?.minProceedsUsdc), source: "Settlement transaction" },
    order.kind === "deal"
      ? { label: "Buyer maximum", value: fromTx(result?.maxPaymentUsdc), source: "Settlement transaction" }
      : { label: "Buyer maximum (escrowed)", value: formatUsdc(order.maxPaymentUsdc!), source: account },
    { label: "Payment", value: formatUsdc(order.paymentUsdc), source: account },
  ];
  if (order.kind === "bid") {
    rows.push({ label: "Refund to buyer", value: formatUsdc(order.maxPaymentUsdc! - order.paymentUsdc), source: account });
  }
  rows.push(
    {
      label: "Tokens received by buyer",
      value: result?.tokensReceived != null ? formatUnits(result.tokensReceived, order.tokenDecimals) : "…",
      source: "Settlement transaction",
    },
    { label: "Reference price", value: formatPrice(decimalE18(order.priceUsdE18)), source: account },
    { label: "Seller", value: <Address value={order.seller} />, source: account },
    { label: "Buyer", value: <Address value={order.buyer} />, source: account },
    { label: "Settled", value: utc(order.settledAt), source: account },
    {
      label: "Attestation digest",
      value: <span className="font-mono text-[0.92em] break-all">{bytesToHex(order.attestationDigest)}</span>,
      source: account,
    },
    {
      label: "Signer",
      value: result?.attester ? <Address value={result.attester} /> : "…",
      source: "Settlement transaction: the attester the program accepted",
    },
    { label: "Attester today", value: today, source: "Program config, for information" },
    {
      label: "Signed / expires",
      value: result?.message ? `${utc(result.message.issuedAt)} / ${utc(result.message.expiresAt)}` : "…",
      source: "Signed message",
    },
    {
      label: "Settlement transaction",
      value: done ? <Address value={done.tx.signature} kind="tx" /> : "…",
      source: "Solana",
    },
  );
  if (record) rows.push({ label: "Logged", value: record.loggedAt.replace("T", " ").slice(0, 19) + " UTC", source: "Attestation log" });

  return (
    <section aria-labelledby="record-heading" className="rounded-lg border border-rule bg-surface">
      <header className="border-b border-rule px-5 py-4">
        <h2 id="record-heading" className="font-semibold">
          Settlement record
        </h2>
        <p className="text-sm text-slate">
          {order.kind === "deal" ? "Deal" : "Buy request"} <Address value={order.address} />. Each value names where it comes from.
        </p>
      </header>
      <dl className="divide-y divide-rule">
        {rows.map((r) => (
          <div key={r.label} className="grid gap-x-4 px-5 py-2.5 sm:grid-cols-[11rem_1fr_auto]">
            <dt className="text-sm text-slate">{r.label}</dt>
            <dd className="tabular-nums">{r.value}</dd>
            <dd className="text-xs text-slate sm:text-right">{r.source}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function RawSources({
  digestHex,
  record,
  simulatedNotice,
}: {
  digestHex: string;
  record: NonNullable<Extract<VerificationOutcome, { state: "done" }>["record"]>;
  simulatedNotice: string | null;
}) {
  return (
    <section aria-labelledby="raw-heading" className="max-w-3xl space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <h2 id="raw-heading" className="font-semibold">
          Raw CoinGecko responses
        </h2>
        <DataBadge provenance={simulatedNotice ? "simulated" : "live"} />
      </div>
      {simulatedNotice ? <p className="rounded-md bg-simulated/10 px-3 py-2 text-sm text-simulated">{simulatedNotice}.</p> : null}
      <p className="text-sm text-slate">
        The {record.sourceHashes.length} responses the signer evaluated, unmodified, with the SHA-256 of each recorded at fetch time. Check 7
        above re-hashes them and re-runs the guards on them in this browser.
      </p>
      <ul className="space-y-1 text-sm">
        {record.sourceHashes.map((s) => (
          <li key={s.url} className="grid gap-x-3 sm:grid-cols-[6rem_1fr]">
            <span className="text-slate">{s.kind === "token" ? "Token, pools" : "Candles"}</span>
            <span className="font-mono text-xs break-all">{s.sha256}</span>
          </li>
        ))}
      </ul>
      <a href={sourcesUrl(digestHex)} className="inline-block rounded-md border border-rule px-2.5 py-1 text-sm hover:border-rule-strong" download>
        {simulatedNotice ? "Download responses (simulated)" : "Download responses"}
      </a>
      <CoinGeckoAttribution />
    </section>
  );
}

function SecondSource({ cfg, mint, settledPrice }: { cfg: PublicConfig; mint: string; settledPrice: bigint }) {
  const mainnet = cfg.cluster === "mainnet-beta";
  const [price, setPrice] = useState<{ mint: string; body: SecondPriceBody | null; error: string | null } | null>(null);

  useEffect(() => {
    if (!mainnet) return;
    let live = true;
    void fetchSecondPrice(mint).then((r) => {
      if (live) setPrice({ mint, body: r.ok ? r.body : null, error: r.ok ? null : r.error.message });
    });
    return () => {
      live = false;
    };
  }, [mainnet, mint]);

  const current = price?.mint === mint ? price : null;
  return (
    <section aria-labelledby="second-heading" className="max-w-3xl space-y-1">
      <h2 id="second-heading" className="font-semibold">
        Second source
      </h2>
      {!mainnet ? (
        <p className="text-sm text-slate">Jupiter prices exist for mainnet tokens only, so there is no second source on {cfg.cluster}.</p>
      ) : !current ? (
        <p className="text-sm text-slate">Asking Jupiter…</p>
      ) : current.body ? (
        <>
          <p>
            Jupiter Price API v3 now: <span className="tabular-nums">{formatPrice(current.body.usdPrice)}</span>
            <span className="text-slate"> (signed at settlement: {formatPrice(decimalE18(settledPrice))})</span>
          </p>
          <p className="text-sm text-slate">{current.body.label}</p>
        </>
      ) : (
        <p className="text-sm text-slate">Jupiter has no price right now: {current.error}.</p>
      )}
    </section>
  );
}
