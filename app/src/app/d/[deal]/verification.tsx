"use client";

import { bytesToHex } from "@noble/hashes/utils.js";
import { useEffect, useState } from "react";

import type { DealAccount } from "@midpoint/core/solana";
import type { StepStatus } from "@midpoint/core/settlement";

import { Address } from "@/components/address";
import { GuardReportView } from "@/components/guard-report";
import { formatBps, formatPrice, formatUnits, formatUsdc } from "@/lib/amounts";
import { fetchSecondPrice, fetchSources, type SecondPriceBody, sourcesUrl } from "@/lib/api";
import type { PublicConfig } from "@/lib/public-config";
import { checkSourceHashes, METHODOLOGY, runVerification, type VerificationOutcome } from "@/lib/verify";

type Run = { key: string; outcome: VerificationOutcome } | { key: string; error: string };

const MARK: Record<StepStatus, { glyph: string; className: string; label: string }> = {
  pass: { glyph: "✓", className: "text-pass", label: "Passed" },
  fail: { glyph: "✕", className: "text-fail", label: "Failed" },
  skipped: { glyph: "–", className: "text-slate", label: "Not checked" },
};

function utc(secs: bigint | number | string): string {
  return new Date(Number(secs) * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function decimalE18(v: bigint): string {
  const s = v.toString().padStart(19, "0");
  return `${s.slice(0, -18)}.${s.slice(-18)}`;
}

/**
 * The verification page for a settled deal: the settlement record, the
 * price check as signed, and "Verify it yourself", which re-runs every check
 * in this browser against the RPC node.
 */
export function Verification({ address, deal, cfg }: { address: string; deal: DealAccount; cfg: PublicConfig }) {
  const [attempt, setAttempt] = useState(0);
  const [run, setRun] = useState<Run | null>(null);
  const key = `${address}:${attempt}`;

  useEffect(() => {
    let live = true;
    runVerification(cfg, address, deal)
      .then((outcome) => live && setRun({ key, outcome }))
      .catch((e: unknown) => live && setRun({ key, error: e instanceof Error ? e.message : String(e) }));
    return () => {
      live = false;
    };
  }, [cfg, address, deal, key]);

  const current = run?.key === key ? run : null;
  const outcome = current && "outcome" in current ? current.outcome : null;
  const done = outcome?.state === "done" ? outcome : null;
  const record = done?.record ?? null;

  return (
    <div className="space-y-8">
      <section aria-labelledby="verify-heading" className="rounded-lg border border-rule bg-surface">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-rule px-5 py-4">
          <h2 id="verify-heading" className="font-semibold">
            Verify it yourself
          </h2>
          <p className="text-sm text-slate">Checked in your browser against the Solana network, not the Midpoint server.</p>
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
              No successful take transaction for this deal was found on {cfg.cluster}, so there is nothing to check yet.
            </p>
          ) : done ? (
            <>
              <p role="status" className={`mb-4 font-medium ${done.result.ok ? "text-pass" : "text-fail"}`}>
                {done.result.ok
                  ? done.result.steps.every((s) => s.status === "pass")
                    ? "All six checks passed."
                    : "Checks 1 to 5 passed. The pool list could not be checked."
                  : `Check ${done.result.steps.findIndex((s) => s.status === "fail") + 1} failed. Do not rely on this settlement.`}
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
                        <p className={step.status === "fail" ? "text-fail" : ""}>
                          {i + 1}. {step.label}
                        </p>
                        <p className="text-sm text-slate [overflow-wrap:anywhere]">{step.detail}</p>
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

      <SettlementRecord address={address} deal={deal} done={done} />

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
          <RawSources digestHex={record.digestHex} record={record} />
        </>
      ) : done ? (
        <p className="max-w-3xl text-sm text-slate">
          The attestation log has no record of this signature, so the pool-by-pool price check is not available. The checks above use chain
          data only.
        </p>
      ) : null}

      <SecondSource cfg={cfg} mint={deal.tokenMint} settledPrice={deal.priceUsdE18} />
    </div>
  );
}

function SettlementRecord({
  address,
  deal,
  done,
}: {
  address: string;
  deal: DealAccount;
  done: Extract<VerificationOutcome, { state: "done" }> | null;
}) {
  const record = done?.record ?? null;
  const rows: { label: string; value: React.ReactNode; source: string }[] = [
    { label: "Token mint", value: <Address value={deal.tokenMint} />, source: "Deal account" },
    { label: "Amount", value: formatUnits(deal.tokenAmount, deal.tokenDecimals), source: "Deal account" },
    { label: "Discount", value: formatBps(deal.discountBps), source: "Deal account" },
    { label: "Seller minimum", value: formatUsdc(deal.minProceedsUsdc), source: "Deal account" },
    {
      label: "Buyer maximum",
      value: done?.result.maxPaymentUsdc != null ? formatUsdc(done.result.maxPaymentUsdc) : "…",
      source: "Settlement transaction",
    },
    { label: "Payment", value: formatUsdc(deal.paymentUsdc), source: "Deal account" },
    { label: "Reference price", value: formatPrice(decimalE18(deal.priceUsdE18)), source: "Deal account" },
    { label: "Buyer", value: <Address value={deal.buyer} />, source: "Deal account" },
    { label: "Settled", value: utc(deal.settledAt), source: "Deal account" },
    {
      label: "Attestation digest",
      value: <span className="font-mono text-[0.92em] break-all">{bytesToHex(deal.attestationDigest)}</span>,
      source: "Deal account",
    },
    {
      label: "Signer",
      value: done?.result.attester ? <Address value={done.result.attester} /> : "…",
      source: "Settlement transaction, checked against config.attester",
    },
    {
      label: "Signed / expires",
      value: done?.result.message ? `${utc(done.result.message.issuedAt)} / ${utc(done.result.message.expiresAt)}` : "…",
      source: "Signed message",
    },
    {
      label: "Settlement transaction",
      value: done ? <Address value={done.tx.signature} kind="tx" /> : "…",
      source: "Solana",
    },
  ];
  if (record) rows.push({ label: "Logged", value: record.loggedAt.replace("T", " ").slice(0, 19) + " UTC", source: "Attestation log" });

  return (
    <section aria-labelledby="record-heading" className="rounded-lg border border-rule bg-surface">
      <header className="border-b border-rule px-5 py-4">
        <h2 id="record-heading" className="font-semibold">
          Settlement record
        </h2>
        <p className="text-sm text-slate">
          Deal <Address value={address} />. Each value names where it comes from.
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
}: {
  digestHex: string;
  record: NonNullable<Extract<VerificationOutcome, { state: "done" }>["record"]>;
}) {
  const [check, setCheck] = useState<{ state: "idle" | "running" } | { state: "done"; text: string; ok: boolean }>({ state: "idle" });

  async function verifyHashes() {
    setCheck({ state: "running" });
    const res = await fetchSources(digestHex);
    if (!res.ok) {
      setCheck({ state: "done", ok: false, text: `Could not download the responses: ${res.error.message}.` });
      return;
    }
    const { matched, total, mismatched } = checkSourceHashes(record, res.body);
    setCheck(
      mismatched.length === 0
        ? { state: "done", ok: true, text: `All ${total} responses hash to the values logged when they were fetched.` }
        : { state: "done", ok: false, text: `${matched} of ${total} match. Mismatched: ${mismatched.join(", ")}.` },
    );
  }

  return (
    <section aria-labelledby="raw-heading" className="max-w-3xl space-y-3">
      <h2 id="raw-heading" className="font-semibold">
        Raw CoinGecko responses
      </h2>
      <p className="text-sm text-slate">
        The {record.sourceHashes.length} responses the signer evaluated, unmodified, with the SHA-256 of each recorded at fetch time.
      </p>
      <ul className="space-y-1 text-sm">
        {record.sourceHashes.map((s) => (
          <li key={s.url} className="grid gap-x-3 sm:grid-cols-[6rem_1fr]">
            <span className="text-slate">{s.kind === "token" ? "Token, pools" : "Candles"}</span>
            <span className="font-mono text-xs break-all">{s.sha256}</span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-3">
        <a href={sourcesUrl(digestHex)} className="rounded-md border border-rule px-2.5 py-1 text-sm hover:border-rule-strong" download>
          Download responses
        </a>
        <button
          type="button"
          onClick={() => void verifyHashes()}
          disabled={check.state === "running"}
          className="rounded-md border border-rule px-2.5 py-1 text-sm hover:border-rule-strong disabled:opacity-50"
        >
          {check.state === "running" ? "Hashing…" : "Check the hashes here"}
        </button>
      </div>
      {check.state === "done" ? <p className={`text-sm ${check.ok ? "text-pass" : "text-fail"}`}>{check.text}</p> : null}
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
