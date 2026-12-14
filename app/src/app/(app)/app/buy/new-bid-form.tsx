"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import Link from "next/link";
import { type FormEvent, useEffect, useState } from "react";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { UI_DEFAULTS } from "@midpoint/core/config";
import { createBidTransactionInstructions } from "@midpoint/core/instructions";
import { associatedTokenAddress, bidPda } from "@midpoint/core/pda";
import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@midpoint/core/solana";

import { Address, CopyButton } from "@/components/address";
import { provenanceOf } from "@/components/data-badge";
import { Input } from "@/components/field-input";
import { GuardReportView } from "@/components/guard-report";
import { usePublicConfig } from "@/components/providers";
import { SettlementSlip } from "@/components/settlement-slip";
import { TokenCheck } from "@/components/token-check";
import { WalletButton } from "@/components/wallet-button";
import { formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import { type ApiResult, fetchPreview, type PreviewBody } from "@/lib/api";
import { expectedPayment, randomDealId, suggestedBidMaximum } from "@/lib/deal-math";
import { describeFailure } from "@/lib/program-errors";
import { DEFAULT_HOURS, expiryFromNow, type Field, field, parseDiscount, parseHours, parseWallet } from "@/lib/terms";
import { logsOf, sendInstructions } from "@/lib/tx";

interface Created {
  bid: string;
  signature: string;
}

export function NewBidForm({ initialMint = "" }: { initialMint?: string }) {
  const cfg = usePublicConfig();
  if (!cfg) {
    return (
      <p className="rounded-md border border-fail/40 bg-fail/5 px-4 py-3 text-sm text-fail">
        This deployment is missing its public configuration (cluster, RPC and program ID), so buy requests cannot be placed.
      </p>
    );
  }
  return <Form programId={cfg.programId} appUrl={cfg.appUrl} usdcMint={cfg.info.usdcMint} initialMint={initialMint} />;
}

function Form({ programId, appUrl, usdcMint, initialMint }: { programId: string; appUrl: string; usdcMint: string; initialMint: string }) {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();

  const [mintText, setMintText] = useState(initialMint);
  const [checking, setChecking] = useState(() => isBase58Pubkey(initialMint.trim()));
  const [preview, setPreview] = useState<ApiResult<PreviewBody> | null>(null);

  const [amountText, setAmountText] = useState("");
  const [discountText, setDiscountText] = useState(String(UI_DEFAULTS.DISCOUNT_BPS / 100));
  const [hoursText, setHoursText] = useState(String(DEFAULT_HOURS));
  const [sellerText, setSellerText] = useState("");
  const [maxText, setMaxText] = useState<string | null>(null);

  const [usdcState, setUsdcState] = useState<{ key: string; value: bigint } | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  const body = preview?.ok ? preview.body : null;
  const token = body?.token ?? null;
  const decimals = token?.decimals ?? null;
  const tokenProgram =
    token?.program === "token-2022" ? TOKEN_2022_PROGRAM_ID : token?.program === "spl-token" ? SPL_TOKEN_PROGRAM_ID : null;
  const symbol = token?.symbol ?? "tokens";
  const priceE18 = body?.guardReport.decision === "accepted" && body.guardReport.priceUsdE18 ? BigInt(body.guardReport.priceUsdE18) : null;

  const amount = decimals === null ? ({ ok: false, error: null } as Field<bigint>) : field(amountText, (t) => parseUnits(t, decimals));
  const discount = field(discountText, parseDiscount);
  const hours = field(hoursText, parseHours);
  const seller = sellerText.trim() === "" ? ({ ok: true, value: null } as Field<string | null>) : field(sellerText, parseWallet);

  const payment =
    amount.ok && discount.ok && priceE18 !== null && decimals !== null
      ? expectedPayment({ tokenAmount: amount.value, tokenDecimals: decimals, priceUsdE18: priceE18, discountBps: discount.value })
      : null;
  const suggestedMax = payment === null ? null : suggestedBidMaximum(payment);
  const effectiveMaxText = maxText ?? (suggestedMax === null ? "" : formatUnits(suggestedMax, 6).replaceAll(",", ""));
  const maxPayment = field(effectiveMaxText, (t) => parseUnits(t, 6));

  // The buyer's USDC, so the form can say when the escrow would be short.
  const usdcKey = publicKey ? `${publicKey.toBase58()}:${usdcMint}` : null;
  const usdc = usdcState && usdcState.key === usdcKey ? usdcState.value : null;
  useEffect(() => {
    if (!usdcKey) return;
    const [owner, mint] = usdcKey.split(":") as [string, string];
    let live = true;
    const ata = new PublicKey(associatedTokenAddress(owner, mint, SPL_TOKEN_PROGRAM_ID));
    const done = (value: bigint) => {
      if (live) setUsdcState({ key: usdcKey, value });
    };
    connection
      .getTokenAccountBalance(ata, "confirmed")
      .then((r) => done(BigInt(r.value.amount)))
      .catch(() => done(0n));
    return () => {
      live = false;
    };
  }, [connection, usdcKey, created]);

  useEffect(() => {
    const mint = initialMint.trim();
    if (!isBase58Pubkey(mint)) return;
    let live = true;
    void fetchPreview(mint).then((r) => {
      if (!live) return;
      setPreview(r);
      setChecking(false);
    });
    return () => {
      live = false;
    };
  }, [initialMint]);

  async function check(e: FormEvent) {
    e.preventDefault();
    const mint = mintText.trim();
    setCreated(null);
    setSendError(null);
    setMaxText(null);
    if (!isBase58Pubkey(mint)) {
      setPreview({ ok: false, status: 400, error: { code: "InvalidMint", message: "That is not a Solana mint address." } });
      return;
    }
    setChecking(true);
    setPreview(await fetchPreview(mint));
    setChecking(false);
  }

  const blockers: string[] = [];
  if (body && !body.token.rulesOk) blockers.push("The program does not accept this token.");
  else if (body && priceE18 === null)
    blockers.push("Midpoint will not sign a price for this token right now, so no seller could fill the request.");
  if (body && body.token.mint === usdcMint) blockers.push("Pick the token you want to buy, not USDC.");
  if (payment === null && amount.ok && discount.ok && priceE18 !== null) blockers.push("This amount is too small to price.");
  if (maxPayment.ok && usdc !== null && usdc < maxPayment.value) blockers.push(`Your wallet holds ${formatUsdc(usdc)}.`);
  if (maxPayment.ok && payment !== null && maxPayment.value < payment)
    blockers.push("Your maximum is below today's price, so a seller could only fill it if the price falls.");

  const ready =
    body !== null &&
    tokenProgram !== null &&
    priceE18 !== null &&
    body.token.rulesOk &&
    body.token.mint !== usdcMint &&
    amount.ok &&
    discount.ok &&
    hours.ok &&
    seller.ok &&
    maxPayment.ok &&
    maxPayment.value > 0n &&
    payment !== null &&
    (usdc === null || usdc >= maxPayment.value);

  async function place() {
    if (!ready || !publicKey || !token) return;
    setSending(true);
    setSendError(null);
    const bidId = randomDealId();
    const buyer = publicKey.toBase58();
    try {
      const instructions = createBidTransactionInstructions({
        programId,
        buyer,
        bidId,
        tokenMint: token.mint,
        usdcMint,
        tokenAmount: amount.value,
        maxPaymentUsdc: maxPayment.value,
        discountBps: discount.value,
        expiresAt: expiryFromNow(hours.value),
        allowedSeller: seller.value,
        tokenProgram: tokenProgram!,
      });
      const { signature } = await sendInstructions(connection, publicKey, sendTransaction, instructions);
      setCreated({ bid: bidPda(programId, buyer, bidId)[0], signature });
    } catch (e) {
      setSendError(describeFailure(e, logsOf(e)));
    } finally {
      setSending(false);
    }
  }

  if (created) return <SharePanel created={created} appUrl={appUrl} />;

  return (
    <div className="space-y-8">
      <form onSubmit={check} className="max-w-2xl">
        <label htmlFor="mint" className="block text-sm font-medium">
          Token you want to buy
        </label>
        <div className="mt-1.5 flex gap-2">
          <input
            id="mint"
            value={mintText}
            onChange={(e) => setMintText(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            placeholder="Mint address"
            className="min-w-0 flex-1 rounded-full border border-rule bg-surface px-4 py-2.5 font-mono text-sm"
          />
          <button type="submit" disabled={checking || !mintText.trim()} className="btn-primary h-11 px-5 text-sm whitespace-nowrap">
            {checking ? "Checking…" : "Check token"}
          </button>
        </div>
        {preview && !preview.ok ? <p className="mt-2 text-sm text-fail">{preview.error.message}</p> : null}
      </form>

      {body ? (
        <>
          <TokenCheck body={body} />
          <GuardReportView report={body.guardReport} provenance={provenanceOf(body)} notice={body.notice} title="Price check preview" />

          <section aria-labelledby="terms" className="space-y-5">
            <h2 id="terms" className="text-xl font-semibold tracking-tight">
              Your terms
            </h2>
            <div className="grid gap-5 sm:grid-cols-2">
              <Input
                id="amount"
                label={`Amount to buy (${symbol})`}
                value={amountText}
                onChange={setAmountText}
                error={amount.ok ? null : amount.error}
                hint={null}
                inputMode="decimal"
              />
              <Input
                id="discount"
                label="Discount you ask for (%)"
                value={discountText}
                onChange={setDiscountText}
                error={discount.ok ? null : discount.error}
                hint={discount.ok ? "Below the price signed when a seller fills." : null}
                inputMode="decimal"
              />
              <Input
                id="hours"
                label="Open for (hours)"
                value={hoursText}
                onChange={setHoursText}
                error={hours.ok ? null : hours.error}
                hint="Up to 7 days. Cancel any time for a full refund."
                inputMode="decimal"
              />
              <Input
                id="seller"
                label="Seller's wallet (optional)"
                value={sellerText}
                onChange={setSellerText}
                error={seller.ok ? null : seller.error}
                hint="Only this wallet can fill. Empty means any holder."
                mono
              />
              <Input
                id="max"
                label="Most USDC you will pay"
                value={effectiveMaxText}
                onChange={(v) => setMaxText(v)}
                error={maxPayment.ok ? null : maxPayment.error}
                hint={
                  suggestedMax !== null
                    ? `Escrowed now. Suggested ${formatUsdc(suggestedMax)}, 5% over today. Unused USDC comes back at fill.`
                    : "Set once the token has a reference price."
                }
                inputMode="decimal"
              />
            </div>
            {usdc !== null ? <p className="text-sm text-slate">You hold {formatUsdc(usdc)}.</p> : null}
          </section>

          {amount.ok && decimals !== null ? (
            <SettlementSlip
              kind="bid"
              seller={{
                heading: "Seller delivers",
                primary: `${formatUnits(amount.value, decimals)} ${symbol}`,
                rows: [{ label: "Who can fill", value: seller.ok && seller.value ? <Address value={seller.value} /> : "Any holder" }],
              }}
              midpoint={{
                label: "Reference price now",
                value: formatPrice(body.guardReport.priceUsd),
                detail: "Re-signed when a seller fills",
              }}
              buyer={{
                heading: "You would pay today",
                primary: payment === null ? "—" : formatUsdc(payment),
                rows: [
                  { label: "Discount", value: discount.ok ? formatBps(discount.value) : "—" },
                  { label: "You escrow", value: maxPayment.ok ? formatUsdc(maxPayment.value) : "—" },
                ],
              }}
              caption="The final payment uses the price signed at fill, not this preview."
            />
          ) : null}

          <div className="space-y-3 border-t border-rule pt-6">
            {blockers.length > 0 ? (
              <ul className="space-y-1 text-sm text-warn">
                {blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            ) : null}
            {sendError ? <p className="text-sm text-fail">{sendError}</p> : null}
            {publicKey ? (
              <button type="button" onClick={() => void place()} disabled={!ready || sending} className="btn-primary px-5 py-2.5 text-sm">
                {sending ? "Waiting for your wallet…" : "Escrow USDC and place request"}
              </button>
            ) : (
              <div className="flex items-center gap-3 text-sm text-slate">
                <WalletButton /> to place the request.
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

function SharePanel({ created, appUrl }: { created: Created; appUrl: string }) {
  const link = `${appUrl}/b/${created.bid}`;
  return (
    <section aria-labelledby="created" className="max-w-2xl space-y-5">
      <h2 id="created" className="text-2xl font-semibold tracking-tight">
        Request placed
      </h2>
      <p className="text-slate">Your USDC is in escrow. Send this link to a seller, or wait for one to find it under Buy requests.</p>
      <div className="flex items-center gap-2 rounded-md border border-rule bg-surface px-3 py-2">
        <span className="min-w-0 flex-1 truncate font-mono text-sm" data-testid="bid-link">
          {link}
        </span>
        <CopyButton value={link} label="Copy link" />
      </div>
      <dl className="space-y-1.5 text-sm">
        <div className="flex gap-3">
          <dt className="w-28 text-slate">Request account</dt>
          <dd>
            <Address value={created.bid} />
          </dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-28 text-slate">Transaction</dt>
          <dd>
            <Address value={created.signature} kind="tx" />
          </dd>
        </div>
      </dl>
      <Link href={`/b/${created.bid}`} className="btn-primary px-5 py-2.5 text-sm">
        Open the request page
      </Link>
    </section>
  );
}
