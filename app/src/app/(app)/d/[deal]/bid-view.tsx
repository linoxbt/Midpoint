"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { type ReactNode, useEffect, useState } from "react";

import { cancelBidTransactionInstructions } from "@midpoint/core/instructions";
import { associatedTokenAddress } from "@midpoint/core/pda";
import { type BidAccount, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { Address } from "@/components/address";
import { provenanceOf } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { SettlementSlip, Stamp, type StampTone } from "@/components/settlement-slip";
import { WalletButton } from "@/components/wallet-button";
import { formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import { type AttestRejectedBody, fetchPreview, isRejected, type PreviewBody, requestAttestation } from "@/lib/api";
import { defaultFillMinimum, expectedPayment } from "@/lib/deal-math";
import { planFill } from "@/lib/fill";
import { describeFailure } from "@/lib/program-errors";
import type { PublicConfig } from "@/lib/public-config";
import { TakeCheckError } from "@/lib/take";
import { logsOf, sendInstructions } from "@/lib/tx";
import { useNow } from "@/lib/use-now";

function utc(secs: bigint | number): string {
  return new Date(Number(secs) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function remaining(secs: number): string {
  if (secs <= 0) return "expired";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h left` : h > 0 ? `${h}h ${m}m left` : `${m}m ${secs % 60}s left`;
}

function decimalE18(v: bigint): string {
  const s = v.toString().padStart(19, "0");
  return `${s.slice(0, -18)}.${s.slice(-18)}`;
}

const unixNow = () => Math.floor(Date.now() / 1000);

/**
 * A buy request: the buyer escrowed USDC for an amount of a token. A seller
 * fills it at a freshly signed price; the buyer can cancel it at any time.
 */
export function BidView({ address, bid, cfg, reload }: { address: string; bid: BidAccount; cfg: PublicConfig; reload: () => void }) {
  const now = useNow();
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;

  const [preview, setPreview] = useState<{ mint: string; body: PreviewBody | null; error: string | null } | null>(null);
  const [held, setHeld] = useState<{ owner: string; value: bigint } | null>(null);
  const [minText, setMinText] = useState<string | null>(null);
  const [busy, setBusy] = useState<"fill" | "cancel" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<AttestRejectedBody | null>(null);
  const [lastTx, setLastTx] = useState<string | null>(null);

  const open = bid.status === "Open";
  const expired = now > 0 && BigInt(now) >= bid.expiresAt;
  const isBuyer = wallet === bid.buyer;
  const allowed = bid.allowedSeller === null || wallet === bid.allowedSeller;

  useEffect(() => {
    let live = true;
    void fetchPreview(bid.tokenMint).then((r) => {
      if (live) setPreview({ mint: bid.tokenMint, body: r.ok ? r.body : null, error: r.ok ? null : r.error.message });
    });
    return () => {
      live = false;
    };
  }, [bid.tokenMint]);

  // The seller's balance of the wanted token, so the page can say when it is short.
  useEffect(() => {
    if (!wallet || !open || isBuyer) return;
    let live = true;
    const ata = new PublicKey(associatedTokenAddress(wallet, bid.tokenMint, bid.tokenProgram));
    const done = (value: bigint) => {
      if (live) setHeld({ owner: wallet, value });
    };
    connection
      .getTokenAccountBalance(ata, "confirmed")
      .then((r) => done(BigInt(r.value.amount)))
      .catch(() => done(0n));
    return () => {
      live = false;
    };
  }, [connection, wallet, open, isBuyer, bid.tokenMint, bid.tokenProgram, lastTx]);

  const body = preview?.mint === bid.tokenMint ? preview.body : null;
  const symbol = body?.token.symbol ?? "tokens";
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
  const balance = held && held.owner === wallet ? held.value : null;
  const overMaximum = payment !== null && payment > bid.maxPaymentUsdc;

  async function fill() {
    if (!publicKey || minProceeds === null) return;
    setBusy("fill");
    setFailure(null);
    setRefusal(null);
    try {
      const res = await requestAttestation(address);
      if (!res.ok) {
        setFailure(`Midpoint could not sign a price: ${res.error.message}.`);
        return;
      }
      if (isRejected(res.body)) {
        setRefusal(res.body);
        return;
      }
      const plan = planFill({
        attestation: res.body,
        bid,
        bidAddress: address,
        seller: publicKey.toBase58(),
        programId: cfg.programId,
        cluster: cfg.info,
        minProceedsUsdc: minProceeds,
        nowSecs: unixNow(),
      });
      const { signature } = await sendInstructions(connection, publicKey, sendTransaction, plan.instructions);
      setLastTx(signature);
      reload();
    } catch (e) {
      setFailure(e instanceof TakeCheckError ? e.message : describeFailure(e, logsOf(e)));
    } finally {
      setBusy(null);
    }
  }

  async function cancel() {
    if (!publicKey) return;
    setBusy("cancel");
    setFailure(null);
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
      setFailure(describeFailure(e, logsOf(e)));
    } finally {
      setBusy(null);
    }
  }

  const statusLabel = bid.status === "Settled" ? "Filled" : bid.status !== "Open" ? bid.status : expired ? "Expired" : "Open";
  const statusTone: StampTone = statusLabel === "Open" || statusLabel === "Filled" ? "pass" : statusLabel === "Expired" ? "warn" : "slate";
  const ticketId = `${address.slice(0, 4)}…${address.slice(-4)}`;

  return (
    <div className="space-y-8">
      <header className="space-y-2">
        <p className="text-sm font-medium text-slate">Buy request</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="font-mono text-3xl font-medium tracking-tight">
            {formatUnits(bid.tokenAmount, bid.tokenDecimals)} {symbol}
          </h1>
          <Stamp label={statusLabel} tone={statusTone} />
        </div>
        <p className="text-sm text-slate">
          Request <Address value={address} /> by buyer <Address value={bid.buyer} />
        </p>
      </header>

      {bid.status === "Settled" ? (
        <FilledSummary bid={bid} ticketId={ticketId} symbol={symbol} />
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
            seller={{
              heading: isBuyer ? "A seller gives" : "You give",
              primary: `${formatUnits(bid.tokenAmount, bid.tokenDecimals)} ${symbol}`,
              rows: [
                { label: "Discount", value: formatBps(bid.discountBps) },
                { label: "Closes", value: now === 0 ? utc(bid.expiresAt) : remaining(Number(bid.expiresAt) - now) },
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
          ) : preview?.error ? (
            <p className="text-sm text-fail">The price check could not run: {preview.error}.</p>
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
                    onChange={(e) => setMinText(e.target.value)}
                    inputMode="decimal"
                    autoComplete="off"
                    aria-invalid={minError ? true : undefined}
                    className={`mt-1.5 w-full rounded-md border bg-surface px-3 py-2 text-sm tabular-nums ${minError ? "border-fail" : "border-rule"}`}
                  />
                  <p className={`mt-1 text-xs ${minError ? "text-fail" : "text-slate"}`}>
                    {minError
                      ? `${minError[0]!.toUpperCase()}${minError.slice(1)}.`
                      : `Defaults to 1% under today's payment. If the signed price pays less, nothing happens.${
                          balance !== null ? ` You hold ${formatUnits(balance, bid.tokenDecimals)} ${symbol}.` : ""
                        }`}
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
                <p className="text-xs text-slate">
                  Filling asks Midpoint to sign a fresh reference price, then sends one transaction that delivers your tokens and pays you
                  from escrow together, or does nothing.
                </p>
              </div>
            )}
            {failure ? <p className="text-sm text-fail">{failure}</p> : null}
          </section>
        </>
      )}
    </div>
  );
}

function Term({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b border-rule py-1.5">
      <dt className="text-slate">{label}</dt>
      <dd className="text-right">{value}</dd>
    </div>
  );
}

function FilledSummary({ bid, ticketId, symbol }: { bid: BidAccount; ticketId: string; symbol: string }) {
  const digest = Array.from(bid.attestationDigest, (b) => b.toString(16).padStart(2, "0")).join("");
  return (
    <div className="space-y-4">
      <SettlementSlip
        kind="bid"
        ticketId={ticketId}
        stamp={{ label: "Filled", tone: "pass" }}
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
            { label: "Returned", value: formatUsdc(bid.maxPaymentUsdc - bid.paymentUsdc) },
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
