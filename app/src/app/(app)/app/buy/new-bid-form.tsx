"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import Link from "next/link";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { UI_DEFAULTS } from "@midpoint/core/config";
import { createBidTransactionInstructions } from "@midpoint/core/instructions";
import { bidPda } from "@midpoint/core/pda";
import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@midpoint/core/solana";

import { Address, CopyButton, shorten } from "@/components/address";
import { UnknownBalance } from "@/components/balance-note";
import { provenanceOf } from "@/components/data-badge";
import { Input } from "@/components/field-input";
import { GuardReportView } from "@/components/guard-report";
import { usePublicConfig } from "@/components/providers";
import { SettlementSlip } from "@/components/settlement-slip";
import { TokenCheck } from "@/components/token-check";
import { type Failure, FailureNote, failureOf } from "@/components/tx-failure";
import { WalletButton } from "@/components/wallet-button";
import { formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import { type ApiResult, fetchPreview, type PreviewBody } from "@/lib/api";
import { refreshedPreview, useFormPreviewRefresh } from "@/lib/use-preview";
import { expectedPayment, randomDealId, suggestedBidMaximum } from "@/lib/deal-math";
import { createOnce, type PendingOrder } from "@/lib/create-once";
import { DEFAULT_HOURS, expiryFromNow, type Field, field, parseDiscount, parseHours, parseWallet } from "@/lib/terms";
import { sendInstructions, signatureOf } from "@/lib/tx";
import { useTokenBalance } from "@/lib/use-balance";
import { useFreshForm } from "@/lib/use-fresh-form";

interface Created {
  bid: string;
  /** Null when an earlier attempt turned out to have landed and this browser did not see its signature. */
  signature: string | null;
  /** An earlier attempt that looked lost had in fact landed. */
  existed: boolean;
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
  return <FreshForm cfg={cfg} initialMint={initialMint} />;
}

function FreshForm({ cfg, initialMint }: { cfg: NonNullable<ReturnType<typeof usePublicConfig>>; initialMint: string }) {
  const fresh = useFreshForm(initialMint);
  return (
    <Form
      key={fresh.key}
      programId={cfg.programId}
      appUrl={cfg.appUrl}
      usdcMint={cfg.info.usdcMint}
      initialMint={fresh.initialMint}
      onCreated={fresh.markCreated}
      onAnother={fresh.reset}
    />
  );
}

function Form({
  programId,
  appUrl,
  usdcMint,
  initialMint,
  onCreated,
  onAnother,
}: {
  programId: string;
  appUrl: string;
  usdcMint: string;
  initialMint: string;
  onCreated: () => void;
  onAnother: (mint: string) => void;
}) {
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

  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  // Kept with the wallet that saw it, so switching wallets clears it.
  const [sendError, setSendError] = useState<{ wallet: string; failure: Failure } | null>(null);
  // The id being created, kept across retries until the order is known to exist, so a retry never escrows twice.
  const pending = useRef<PendingOrder>({ id: null });
  const lastSignature = useRef<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const wallet = publicKey?.toBase58() ?? null;

  const checked = preview?.ok ? preview.body : null;
  // Editing the mint after a check hides that token's terms: nothing is placed for a mint the field no longer shows.
  const stale = checked !== null && mintText.trim() !== checked.token.mint;
  const body = stale ? null : checked;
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
  // Unknown (an RPC error) never blocks: the program refuses if it is short.
  // The price on screen is re-checked every 30 seconds, like an open deal page; what was typed stays as typed.
  const applyRefresh = useCallback(
    (fresh: ApiResult<PreviewBody>, mint: string) => setPreview((current) => refreshedPreview(current, fresh, mint)),
    [],
  );
  useFormPreviewRefresh(body?.token.mint ?? null, !sending && created === null, applyRefresh);

  const held = useTokenBalance(wallet, usdcMint, SPL_TOKEN_PROGRAM_ID, created);
  const usdc = held?.state === "known" ? held.value : null;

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
    setPreview(null);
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
    if (!ready || !publicKey || !token || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setSendError(null);
    const buyer = publicKey.toBase58();
    const expiresAt = expiryFromNow(hours.value);
    try {
      const result = await createOnce({
        pending: pending.current,
        newId: randomDealId,
        address: (bidId) => bidPda(programId, buyer, bidId)[0],
        exists: async (address) => (await connection.getAccountInfo(new PublicKey(address), "confirmed")) !== null,
        lastSignature: lastSignature.current,
        send: async (bidId) => {
          const instructions = createBidTransactionInstructions({
            programId,
            buyer,
            bidId,
            tokenMint: token.mint,
            usdcMint,
            tokenAmount: amount.value,
            maxPaymentUsdc: maxPayment.value,
            discountBps: discount.value,
            expiresAt,
            allowedSeller: seller.value,
            tokenProgram: tokenProgram!,
          });
          try {
            return (await sendInstructions(connection, publicKey, sendTransaction, instructions)).signature;
          } catch (e) {
            lastSignature.current = signatureOf(e) ?? lastSignature.current;
            throw e;
          }
        },
      });
      lastSignature.current = null;
      setCreated({ bid: result.address, signature: result.signature, existed: result.existed });
      onCreated();
    } catch (e) {
      setSendError({ wallet: buyer, failure: failureOf(e) });
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  if (created) return <SharePanel created={created} appUrl={appUrl} onAnother={() => onAnother(token?.mint ?? "")} />;
  const error = sendError && sendError.wallet === wallet ? sendError.failure : null;
  const mintError = preview && !preview.ok ? preview.error.message : null;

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
            aria-invalid={mintError ? true : undefined}
            aria-describedby={mintError ? "mint-error" : stale ? "mint-stale" : undefined}
            className="min-w-0 flex-1 rounded-full border border-rule bg-surface px-4 py-2.5 font-mono text-sm"
          />
          <button type="submit" disabled={checking || !mintText.trim()} className="btn-primary h-11 px-5 text-sm whitespace-nowrap">
            {checking ? "Checking…" : "Check token"}
          </button>
        </div>
        {mintError ? (
          <p id="mint-error" role="alert" className="mt-2 text-sm text-fail">
            {mintError}
          </p>
        ) : stale ? (
          <p id="mint-stale" className="mt-2 text-sm text-warn">
            The mint changed. Check the token again to set terms for it.
          </p>
        ) : null}
      </form>

      {body ? (
        <>
          <TokenCheck body={body} />
          <GuardReportView report={body.guardReport} provenance={provenanceOf(body)} notice={body.notice} title="Price check preview" />

          <section aria-labelledby="terms" className="space-y-5">
            <h2 id="terms" className="text-xl font-medium tracking-[-0.03em]">
              Your terms for {token?.symbol ?? "the token"}{" "}
              <span className="font-mono text-base font-normal text-slate">{shorten(body.token.mint)}</span>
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
                hint="10 minutes to 7 days. Cancel any time for a full refund."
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
            {usdc !== null ? (
              <p className="text-sm text-slate">You hold {formatUsdc(usdc)}.</p>
            ) : held?.state === "unknown" ? (
              <p className="text-sm text-slate">
                <UnknownBalance retry={held.retry} />
              </p>
            ) : null}
          </section>

          {amount.ok && decimals !== null ? (
            <SettlementSlip
              provenance={provenanceOf(body)}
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

          <div className="space-y-3 border-t border-rule pt-6" aria-live="polite">
            {blockers.length > 0 ? (
              <ul className="space-y-1 text-sm text-warn">
                {blockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            ) : null}
            {error ? <FailureNote failure={error} /> : null}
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

function SharePanel({ created, appUrl, onAnother }: { created: Created; appUrl: string; onAnother: () => void }) {
  const link = `${appUrl}/b/${created.bid}`;
  return (
    <section aria-labelledby="created" className="max-w-2xl space-y-5">
      <h2 id="created" className="text-2xl font-medium tracking-[-0.03em]">
        Request placed
      </h2>
      {created.existed ? <EarlierAttempt /> : null}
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
        {created.signature ? (
          <div className="flex gap-3">
            <dt className="w-28 text-slate">Transaction</dt>
            <dd>
              <Address value={created.signature} kind="tx" />
            </dd>
          </div>
        ) : null}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Link href={`/b/${created.bid}`} className="btn-primary px-5 py-2.5 text-sm">
          Open the request page
        </Link>
        <button type="button" onClick={onAnother} className="btn-ghost px-5 py-2.5 text-sm">
          Place another request
        </button>
      </div>
    </section>
  );
}

/** Shown when a retry found the order already on chain: the attempt that looked lost had landed, and nothing was sent twice. */
function EarlierAttempt() {
  return (
    <p className="rounded-md border border-pass/30 bg-pass/5 px-3 py-2 text-sm text-pass">
      Your earlier attempt went through after all, so nothing was sent again. This is that order.
    </p>
  );
}
