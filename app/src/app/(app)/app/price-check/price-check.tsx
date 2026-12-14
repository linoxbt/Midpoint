"use client";

import Link from "next/link";
import { type FormEvent, useState } from "react";

import { isBase58Pubkey } from "@midpoint/core/base58";

import { provenanceOf } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { PageHeader } from "@/components/page-header";
import { TokenCheck } from "@/components/token-check";
import { type ApiResult, fetchPreview, type PreviewBody } from "@/lib/api";
import { formatPrice } from "@/lib/amounts";

/** Runs the token rules and the four price checks on any mint, without creating a deal. */
export function PriceCheck() {
  const [mintText, setMintText] = useState("");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ApiResult<PreviewBody> | null>(null);

  async function check(e: FormEvent) {
    e.preventDefault();
    const mint = mintText.trim();
    if (!isBase58Pubkey(mint)) {
      setResult({ ok: false, status: 400, error: { code: "InvalidMint", message: "That is not a Solana mint address." } });
      return;
    }
    setChecking(true);
    setResult(await fetchPreview(mint));
    setChecking(false);
  }

  const body = result?.ok ? result.body : null;
  const accepted = body?.token.rulesOk && body.guardReport.decision === "accepted";

  return (
    <>
      <PageHeader title="Price check">Would Midpoint sign a price for this token?</PageHeader>

      <form onSubmit={check} className="card p-6">
        <label htmlFor="mint" className="font-semibold tracking-tight">
          Token mint address
        </label>
        <div className="mt-3 flex gap-2">
          <input
            id="mint"
            value={mintText}
            onChange={(e) => setMintText(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            placeholder="Mint address"
            aria-invalid={result && !result.ok ? true : undefined}
            aria-describedby={result && !result.ok ? "mint-error" : undefined}
            className="min-w-0 flex-1 rounded-full border border-rule bg-paper px-4 py-2.5 font-mono text-sm"
          />
          <button type="submit" disabled={checking || !mintText.trim()} className="btn-primary h-11 px-5 text-sm whitespace-nowrap">
            {checking ? "Checking…" : "Run checks"}
          </button>
        </div>
        {result && !result.ok ? (
          <p id="mint-error" role="alert" className="mt-2 text-sm text-fail">
            {result.error.message}
          </p>
        ) : null}
      </form>

      {body ? (
        <div className="mt-8 space-y-6">
          <div className="card flex flex-wrap items-center justify-between gap-4 px-6 py-5">
            <div>
              <p className={`text-sm font-medium ${accepted ? "text-pass" : "text-fail"}`}>
                {accepted ? "Midpoint would sign a price" : "Midpoint would not sign a price right now"}
              </p>
              <p className="mt-1 font-mono text-2xl tabular-nums">{accepted ? formatPrice(body.guardReport.priceUsd) : "—"}</p>
            </div>
            {accepted ? (
              <Link href={`/app/sell?mint=${encodeURIComponent(body.token.mint)}`} className="btn-primary h-10 px-5 text-sm">
                Sell this token
              </Link>
            ) : null}
          </div>
          <TokenCheck body={body} />
          <GuardReportView report={body.guardReport} provenance={provenanceOf(body)} notice={body.notice} title="Price checks" />
        </div>
      ) : null}
    </>
  );
}
