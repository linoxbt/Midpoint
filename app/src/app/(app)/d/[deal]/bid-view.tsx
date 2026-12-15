"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useRef, useState } from "react";

import { cancelBidTransactionInstructions } from "@midpoint/core/instructions";
import { type BidAccount, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { Address, shorten } from "@/components/address";
import { UnknownBalance } from "@/components/balance-note";
import { Countdown } from "@/components/countdown";
import { type DataProvenance, provenanceOf, signedProvenance } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { SettlementSlip, Stamp, type StampTone } from "@/components/settlement-slip";
import { SigningCountdown } from "@/components/signing-countdown";
import { Term } from "@/components/term";
import { type Failure, FailureNote, failureOf, messageOnly } from "@/components/tx-failure";
import { WalletButton } from "@/components/wallet-button";
import { formatBps, formatPrice, formatUnits, formatUsdc, formatUsdcExact, parseUnits } from "@/lib/amounts";
import type { AttestRejectedBody } from "@/lib/api";
import { defaultFillMinimum, expectedPayment } from "@/lib/deal-math";
import { planFill } from "@/lib/fill";
import { decimalE18, utc } from "@/lib/order-format";
import type { PublicConfig } from "@/lib/public-config";
import { impostorWarning } from "@/lib/symbol-check";
import { TakeCheckError } from "@/lib/take";
import { requestSignedPrice } from "@/lib/signed-price";
import { sendInstructions } from "@/lib/tx";
import { useTokenBalance } from "@/lib/use-balance";
import { usePassed } from "@/lib/use-now";
import { useLivePreview } from "@/lib/use-preview";
import { useDocumentTitle } from "@/lib/use-title";

import { Verification } from "./verification";

/** Per-wallet page state: switching wallets starts from a clean slate. */
interface WalletScoped<T> {
  wallet: string | null;
  value: T;
}

/**
 * A buy request: the buyer escrowed USDC for an amount of a token. A seller
 * fills it at a freshly signed price; the buyer can cancel it at any time.
 */
export function BidView({ address, bid, cfg, reload }: { address: string; bid: BidAccount; cfg: PublicConfig; reload: () => void }) {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  useDocumentTitle("Buy request");

  const [typedMin, setTypedMin] = useState<WalletScoped<string> | null>(null);
  const [busy, setBusy] = useState<"fill" | "cancel" | null>(null);
  const inFlight = useRef(false);
  const [failed, setFailed] = useState<WalletScoped<Failure> | null>(null);
  const [refused, setRefused] = useState<WalletScoped<AttestRejectedBody> | null>(null);
  const [lastTx, setLastTx] = useState<string | null>(null);
  // Local time (ms) until which the signed price being approved stays usable; set while the wallet is open.
  const [deadline, setDeadline] = useState<number | null>(null);

  const open = bid.status === "Open";
  const expired = usePassed(bid.expiresAt) === true;
  const isBuyer = wallet === bid.buyer;
  const allowed = bid.allowedSeller === null || wallet === bid.allowedSeller;
  const minText = typedMin?.wallet === wallet ? typedMin.value : null;
  const failure = failed?.wallet === wallet ? failed.value : null;
  const refusal = refused?.wallet === wallet ? refused.value : null;

  // Re-run every 30 s while the page is visible and the request is open.
  const preview = useLivePreview(bid.tokenMint, open);
  // The seller's balance of the wanted token, so the page can say when it is short.
  const held = useTokenBalance(open && !isBuyer ? wallet : null, bid.tokenMint, bid.tokenProgram, lastTx);

  const body = preview.body;
  const symbol = body?.token.symbol ?? "tokens";
  const impostor = impostorWarning(body?.token.symbol ?? null, bid.tokenMint, cfg.info.usdcMint);
  const priceE18 = body?.guardReport.decision === "accepted" && body.guardReport.priceUsdE18 ? BigInt(body.guardReport.priceUsdE18) : null;
  const payment =
    priceE18 === null
      ? null
      : expectedPayment({
          tokenAmount: bid.tokenAmount,
          tokenDecimals: bid.tokenDecimals,
          priceUsdE18: priceE18,
          discountBps: bid.discountBps,
        });
  const suggestedMin = payment === null ? null : defaultFillMinimum(payment);
  const minInput = minText ?? (suggestedMin === null ? "" : formatUnits(suggestedMin, 6).replaceAll(",", ""));
  let minProceeds: bigint | null = null;
  let minError: string | null = null;
  if (minInput.trim() !== "") {
    try {
      minProceeds = parseUnits(minInput, 6);
    } catch (e) {
      minError = e instanceof Error ? e.message : "invalid";
    }
  }
  const balance = held?.state === "known" ? held.value : null;
  const overMaximum = payment !== null && payment > bid.maxPaymentUsdc;

  async function fill() {
    if (!publicKey || minProceeds === null || inFlight.current) return;
    inFlight.current = true;
    const me = publicKey.toBase58();
    setBusy("fill");
    setFailed(null);
    setRefused(null);
    // The preview catches up with the price about to be signed.
    preview.refresh();
    try {
      const signed = await requestSignedPrice(connection, cfg.programId, address);
      if (signed.state === "error") {
        setFailed({ wallet: me, value: messageOnly(signed.message) });
        return;
      }
      if (signed.state === "rejected") {
        setRefused({ wallet: me, value: signed.body });
        return;
      }
      const plan = planFill({
        attestation: signed.body,
        attester: signed.attester,
        bid,
        bidAddress: address,
        seller: me,
        programId: cfg.programId,
        cluster: cfg.info,
        minProceedsUsdc: minProceeds,
        nowSecs: signed.now(),
      });
      // The wallet popup is open from here: show how long the price stays usable.
      setDeadline(signed.deadlineMs(plan.usableUntil));
      const { signature } = await sendInstructions(connection, publicKey, sendTransaction, plan.instructions);
      setLastTx(signature);
      reload();
    } catch (e) {
      if (e instanceof TakeCheckError) setFailed({ wallet: me, value: messageOnly(e.message) });
      else {
        setFailed({ wallet: me, value: failureOf(e) });
        // Whatever the wallet or the node said, show what the account holds now.
        reload();
      }
    } finally {
      inFlight.current = false;
      setBusy(null);
      setDeadline(null);
    }
  }

  async function cancel() {
    if (!publicKey || inFlight.current) return;
    inFlight.current = true;
    const me = publicKey.toBase58();
    setBusy("cancel");
    setFailed(null);
    try {
      // Recreates the buyer's USDC account first if they closed it after escrowing everything.
      const instructions = cancelBidTransactionInstructions({
        programId: cfg.programId,
        buyer: publicKey.toBase58(),
        bid: address,
        usdcMint: cfg.info.usdcMint,
      });
      const { signature } = await sendInstructions(connection, publicKey, sendTransaction, instructions);
      setLastTx(signature);
      reload();
    } catch (e) {
      setFailed({ wallet: me, value: failureOf(e) });
      reload();
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  const statusLabel = bid.status === "Settled" ? "Filled" : bid.status !== "Open" ? bid.status : expired ? "Expired" : "Open";
  const statusTone: StampTone =
    statusLabel === "Open" ? "open" : statusLabel === "Filled" ? "pass" : statusLabel === "Expired" ? "warn" : "slate";
  const ticketId = `${address.slice(0, 4)}…${address.slice(-4)}`;

  return (
    <div className="space-y-8">
      <header className="space-y-2">
        <p className="text-sm font-medium text-slate">Buy request</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="font-mono text-3xl font-medium tracking-tight">
            {formatUnits(bid.tokenAmount, bid.tokenDecimals)} {symbol}
          </h1>
          <span className="font-mono text-sm text-slate" title={bid.tokenMint}>
            mint {shorten(bid.tokenMint)}
          </span>
          <Stamp label={statusLabel} tone={statusTone} />
        </div>
        <p className="text-sm text-slate">
          Request <Address value={address} /> by buyer <Address value={bid.buyer} />
        </p>
        {impostor ? (
          <p role="alert" className="max-w-2xl text-sm text-fail">
            {impostor}
          </p>
        ) : null}
      </header>

      {bid.status === "Settled" ? (
        <>
          <FilledSummary bid={bid} ticketId={ticketId} symbol={symbol} provenance={signedProvenance(cfg.cluster)} />
          <Verification address={address} bid={bid} cfg={cfg} knownSignature={lastTx} />
        </>
      ) : bid.status === "Cancelled" ? (
        <div className="max-w-2xl space-y-2">
          <p>The buyer cancelled this request and the escrowed USDC went back to them. Nothing was traded.</p>
          {lastTx ? (
            <p className="text-sm text-slate">
              Transaction <Address value={lastTx} kind="tx" />
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <SettlementSlip
            kind="bid"
            ticketId={ticketId}
            provenance={body ? provenanceOf(body) : undefined}
            seller={{
              heading: isBuyer ? "A seller gives" : "You give",
              primary: `${formatUnits(bid.tokenAmount, bid.tokenDecimals)} ${symbol}`,
              rows: [
                { label: "Discount", value: formatBps(bid.discountBps) },
                { label: "Closes", value: <Countdown to={bid.expiresAt} /> },
              ],
            }}
            midpoint={{
              label: "Reference price now",
              value: body ? formatPrice(body.guardReport.priceUsd) : "…",
              detail: "Signed afresh when a seller fills",
            }}
            buyer={{
              heading: isBuyer ? "You would pay today" : "Buyer pays today",
              primary: payment === null ? "—" : formatUsdc(payment),
              rows: [
                { label: "Escrowed maximum", value: formatUsdc(bid.maxPaymentUsdc) },
                { label: "Back to the buyer", value: payment === null || overMaximum ? "—" : formatUsdc(bid.maxPaymentUsdc - payment) },
              ],
            }}
            caption="The USDC is already in escrow. The final payment uses the price signed at the fill; the rest goes back to the buyer."
          />

          <dl className="grid max-w-3xl gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2">
            <Term label="Token mint" value={<Address value={bid.tokenMint} />} />
            <Term label="Token program" value={bid.tokenProgram === SPL_TOKEN_PROGRAM_ID ? "SPL Token" : "Token-2022"} />
            <Term label="Opened" value={utc(bid.createdAt)} />
            <Term label="Closes" value={utc(bid.expiresAt)} />
            <Term label="Who can fill it" value={bid.allowedSeller ? <Address value={bid.allowedSeller} /> : "Any seller"} />
            <Term label="USDC in escrow" value={formatUsdc(bid.maxPaymentUsdc)} />
          </dl>

          {refusal ? (
            <GuardReportView
              report={refusal.guardReport}
              provenance={provenanceOf(refusal)}
              notice={refusal.notice}
              title="Midpoint refused to sign a price"
            />
          ) : body ? (
            <GuardReportView report={body.guardReport} provenance={provenanceOf(body)} notice={body.notice} title="Price check now" />
          ) : preview.error ? (
            <p role="alert" className="text-sm text-fail">
              The price check could not run: {preview.error}.
            </p>
          ) : (
            <p className="text-sm text-slate">Running the price check…</p>
          )}

          <section aria-label="Actions" className="max-w-2xl space-y-4 border-t border-rule pt-6">
            {!wallet ? (
              <div className="flex items-center gap-3 text-sm text-slate">
                <WalletButton /> to fill or manage this request.
              </div>
            ) : isBuyer ? (
              <div className="space-y-3">
                <p className="text-sm text-slate">
                  This is your request. Cancelling returns all the escrowed USDC to your wallet. It works even after expiry or while
                  Midpoint is paused.
                </p>
                <button
                  type="button"
                  onClick={() => void cancel()}
                  disabled={busy !== null}
                  className="rounded-md border border-fail px-5 py-2.5 text-sm font-medium text-fail hover:bg-fail/5 disabled:opacity-50"
                >
                  {busy === "cancel" ? "Waiting for your wallet…" : "Cancel request and return USDC"}
                </button>
              </div>
            ) : expired ? (
              <p className="text-sm text-slate">This request has expired. Only the buyer can act on it now, by cancelling.</p>
            ) : !allowed ? (
              <p className="text-sm text-slate">
                The buyer named another seller, <Address value={bid.allowedSeller!} />. Only that wallet can fill this request.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="max-w-sm">
                  <label htmlFor="min" className="block text-sm font-medium">
                    Least USDC you will accept
                  </label>
                  <input
                    id="min"
                    value={minInput}
                    onChange={(e) => setTypedMin({ wallet, value: e.target.value })}
                    inputMode="decimal"
                    autoComplete="off"
                    aria-invalid={minError ? true : undefined}
                    aria-describedby="min-hint"
                    className={`mt-1.5 w-full rounded-md border bg-surface px-3 py-2 text-sm tabular-nums ${minError ? "border-fail" : "border-rule"}`}
                  />
                  <p id="min-hint" className={`mt-1 text-xs ${minError ? "text-fail" : "text-slate"}`}>
                    {minError ? (
                      `${minError[0]!.toUpperCase()}${minError.slice(1)}.`
                    ) : (
                      <>
                        Defaults to 1% under today&apos;s payment, following the price until you type. If the signed price pays less,
                        nothing happens.
                        {balance !== null ? ` You hold ${formatUnits(balance, bid.tokenDecimals)} ${symbol}.` : null}
                        {held?.state === "unknown" ? (
                          <>
                            {" "}
                            <UnknownBalance retry={held.retry} />
                          </>
                        ) : null}
                      </>
                    )}
                  </p>
                </div>
                {balance !== null && balance < bid.tokenAmount ? (
                  <p className="text-sm text-warn">
                    Your wallet holds less than the {formatUnits(bid.tokenAmount, bid.tokenDecimals)} {symbol} this request wants.
                  </p>
                ) : null}
                {overMaximum ? (
                  <p className="text-sm text-warn">
                    At today&apos;s price the payment is above what the buyer escrowed, so the request cannot be filled unless the price
                    falls.
                  </p>
                ) : null}
                <button
                  type="button"
                  onClick={() => void fill()}
                  disabled={busy !== null || minProceeds === null || priceE18 === null || overMaximum}
                  className="btn-primary px-5 py-2.5 text-sm"
                >
                  {busy === "fill" ? "Signing price and settling…" : "Sell into this request"}
                </button>
                {busy === "fill" && deadline !== null ? <SigningCountdown deadlineMs={deadline} /> : null}
                <p className="text-xs text-slate">
                  Filling asks Midpoint to sign a fresh reference price, then sends one transaction that delivers your tokens and pays you
                  from escrow together, or does nothing.
                </p>
              </div>
            )}
            <div aria-live="polite" className="sr-only">
              {busy === "fill" ? "Signing price and settling." : busy === "cancel" ? "Waiting for your wallet." : ""}
            </div>
            {failure ? <FailureNote failure={failure} /> : null}
          </section>
        </>
      )}
    </div>
  );
}

function FilledSummary({
  bid,
  ticketId,
  symbol,
  provenance,
}: {
  bid: BidAccount;
  ticketId: string;
  symbol: string;
  provenance: DataProvenance;
}) {
  const digest = Array.from(bid.attestationDigest, (b) => b.toString(16).padStart(2, "0")).join("");
  return (
    <div className="space-y-4">
      <SettlementSlip
        kind="bid"
        ticketId={ticketId}
        stamp={{ label: "Filled", tone: "pass" }}
        provenance={provenance}
        seller={{
          heading: "Seller gave",
          primary: `${formatUnits(bid.tokenAmount, bid.tokenDecimals)} ${symbol}`,
          rows: [
            { label: "Seller", value: <Address value={bid.seller} /> },
            { label: "Discount", value: formatBps(bid.discountBps) },
          ],
        }}
        midpoint={{
          label: "Signed reference price",
          value: formatPrice(decimalE18(bid.priceUsdE18)),
          detail: `Filled ${utc(bid.settledAt)}`,
        }}
        buyer={{
          heading: "Buyer paid",
          primary: formatUsdc(bid.paymentUsdc),
          rows: [
            { label: "Escrowed", value: formatUsdc(bid.maxPaymentUsdc) },
            {
              label: "Returned",
              value: (
                <span title={formatUsdcExact(bid.maxPaymentUsdc - bid.paymentUsdc)}>
                  {formatUsdc(bid.maxPaymentUsdc - bid.paymentUsdc)}
                </span>
              ),
            },
          ],
        }}
      />
      <p className="text-sm text-slate">
        The signed price and the market data behind it are in the attestation log:{" "}
        <a href={`/api/attestations/${digest}`} className="underline underline-offset-4" target="_blank" rel="noreferrer">
          record {digest.slice(0, 12)}…
        </a>
      </p>
    </div>
  );
}
