"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import Link from "next/link";
import { type ReactNode, useEffect, useState } from "react";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { cancelTransactionInstructions } from "@midpoint/core/instructions";
import { associatedTokenAddress } from "@midpoint/core/pda";
import { BID_DISCRIMINATOR, type BidAccount, type DealAccount, decodeBid, decodeDeal, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { Address } from "@/components/address";
import { provenanceOf } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { usePublicConfig } from "@/components/providers";
import { SavingsMeter } from "@/components/savings-meter";
import { SettlementSlip, Stamp, type StampTone } from "@/components/settlement-slip";
import { WalletButton } from "@/components/wallet-button";
import { formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import { type AttestRejectedBody, fetchPreview, isRejected, type PreviewBody, requestAttestation } from "@/lib/api";
import { defaultMaxPayment, expectedPayment } from "@/lib/deal-math";
import { describeFailure } from "@/lib/program-errors";
import type { PublicConfig } from "@/lib/public-config";
import { planTake, TakeCheckError } from "@/lib/take";
import { logsOf, sendInstructions } from "@/lib/tx";
import { useNow } from "@/lib/use-now";

import { BidView } from "./bid-view";
import { Verification } from "./verification";

type Loaded =
  | { key: string; state: "missing" }
  | { key: string; state: "error"; message: string }
  | { key: string; state: "ok"; deal: DealAccount }
  | { key: string; state: "bid"; bid: BidAccount };

export function DealView({ address }: { address: string }) {
  const cfg = usePublicConfig();
  if (!cfg) {
    return <p className="text-sm text-fail">This deployment is missing its public configuration, so deals cannot be shown.</p>;
  }
  if (!isBase58Pubkey(address)) {
    return <NotFound text="That link does not contain a deal address." />;
  }
  return <DealLoader address={address} cfg={cfg} />;
}

function NotFound({ text }: { text: string }) {
  return (
    <div className="max-w-xl space-y-3">
      <h1 className="text-2xl font-semibold tracking-tight">Deal not found</h1>
      <p className="text-slate">{text}</p>
      <Link href="/app/market" className="text-sm underline underline-offset-4">
        Browse open deals
      </Link>
    </div>
  );
}

function DealLoader({ address, cfg }: { address: string; cfg: PublicConfig }) {
  const { connection } = useConnection();
  const [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const key = `${address}:${version}`;

  useEffect(() => {
    let live = true;
    const done = (l: Loaded) => {
      if (live) setLoaded(l);
    };
    connection
      .getAccountInfo(new PublicKey(address), "confirmed")
      .then((info) => {
        if (!info || !info.owner.equals(new PublicKey(cfg.programId))) return done({ key, state: "missing" });
        try {
          // The same page shows buy requests: the account's discriminator decides.
          if (BID_DISCRIMINATOR.every((b, i) => info.data[i] === b)) done({ key, state: "bid", bid: decodeBid(info.data) });
          else done({ key, state: "ok", deal: decodeDeal(info.data) });
        } catch {
          done({ key, state: "missing" });
        }
      })
      .catch((e: unknown) =>
        done({
          key,
          state: "error",
          message: e instanceof Error ? e.message : String(e),
        }),
      );
    return () => {
      live = false;
    };
  }, [connection, address, cfg.programId, key]);

  // Keep showing the previous state while a reload is in flight.
  const current = loaded?.key.startsWith(`${address}:`) ? loaded : null;
  if (!current) return <p className="text-slate">Loading the deal…</p>;
  if (current.state === "missing") return <NotFound text={`No Midpoint deal or buy request exists at ${address} on ${cfg.cluster}.`} />;
  if (current.state === "error") return <p className="text-sm text-fail">Could not read the deal from the network: {current.message}</p>;
  if (current.state === "bid") return <BidView address={address} bid={current.bid} cfg={cfg} reload={() => setVersion((v) => v + 1)} />;
  return <Deal address={address} deal={current.deal} cfg={cfg} reload={() => setVersion((v) => v + 1)} />;
}

function utc(secs: bigint | number): string {
  return new Date(Number(secs) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function remaining(secs: number): string {
  if (secs <= 0) return "expired";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h left` : h > 0 ? `${h}h ${m}m left` : `${m}m ${secs % 60}s left`;
}

function Deal({ address, deal, cfg, reload }: { address: string; deal: DealAccount; cfg: PublicConfig; reload: () => void }) {
  const now = useNow();
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;

  const [preview, setPreview] = useState<{
    mint: string;
    body: PreviewBody | null;
    error: string | null;
  } | null>(null);
  const [usdc, setUsdc] = useState<{ owner: string; value: bigint } | null>(null);
  const [maxText, setMaxText] = useState<string | null>(null);
  const [busy, setBusy] = useState<"take" | "cancel" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<AttestRejectedBody | null>(null);
  const [lastTx, setLastTx] = useState<string | null>(null);

  const open = deal.status === "Open";
  const expired = now > 0 && BigInt(now) >= deal.expiresAt;
  const isSeller = wallet === deal.seller;
  const allowed = deal.allowedBuyer === null || wallet === deal.allowedBuyer;

  useEffect(() => {
    if (!open) return;
    let live = true;
    void fetchPreview(deal.tokenMint).then((r) => {
      if (live)
        setPreview({
          mint: deal.tokenMint,
          body: r.ok ? r.body : null,
          error: r.ok ? null : r.error.message,
        });
    });
    return () => {
      live = false;
    };
  }, [open, deal.tokenMint]);

  useEffect(() => {
    if (!wallet || !open) return;
    let live = true;
    const ata = new PublicKey(associatedTokenAddress(wallet, cfg.info.usdcMint, SPL_TOKEN_PROGRAM_ID));
    const done = (value: bigint) => {
      if (live) setUsdc({ owner: wallet, value });
    };
    connection
      .getTokenAccountBalance(ata, "confirmed")
      .then((r) => done(BigInt(r.value.amount)))
      .catch(() => done(0n));
    return () => {
      live = false;
    };
  }, [connection, wallet, open, cfg.info.usdcMint, lastTx]);

  const body = preview?.mint === deal.tokenMint ? preview.body : null;
  const symbol = body?.token.symbol ?? "tokens";
  const priceE18 = body?.guardReport.decision === "accepted" && body.guardReport.priceUsdE18 ? BigInt(body.guardReport.priceUsdE18) : null;
  const payment =
    priceE18 === null
      ? null
      : expectedPayment({
          tokenAmount: deal.tokenAmount,
          tokenDecimals: deal.tokenDecimals,
          priceUsdE18: priceE18,
          discountBps: deal.discountBps,
        });
  const suggestedMax = payment === null ? null : defaultMaxPayment(payment);
  const maxInput = maxText ?? (suggestedMax === null ? "" : formatUnits(suggestedMax, 6).replaceAll(",", ""));
  let maxPayment: bigint | null = null;
  let maxError: string | null = null;
  if (maxInput.trim() !== "") {
    try {
      maxPayment = parseUnits(maxInput, 6);
    } catch (e) {
      maxError = e instanceof Error ? e.message : "invalid";
    }
  }
  const balance = usdc && usdc.owner === wallet ? usdc.value : null;

  async function take() {
    if (!publicKey || maxPayment === null) return;
    setBusy("take");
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
      const plan = planTake({
        attestation: res.body,
        deal,
        dealAddress: address,
        buyer: publicKey.toBase58(),
        programId: cfg.programId,
        cluster: cfg.info,
        maxPaymentUsdc: maxPayment,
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

  async function cancelDeal() {
    if (!publicKey) return;
    setBusy("cancel");
    setFailure(null);
    try {
      // Recreates the seller's token account first if they closed it after escrowing everything.
      const instructions = cancelTransactionInstructions({
        programId: cfg.programId,
        seller: publicKey.toBase58(),
        deal: address,
        tokenMint: deal.tokenMint,
        tokenProgram: deal.tokenProgram,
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

  const statusLabel = deal.status !== "Open" ? deal.status : expired ? "Expired" : "Open";
  const statusTone: StampTone =
    statusLabel === "Open" ? "pass" : statusLabel === "Settled" ? "pass" : statusLabel === "Expired" ? "warn" : "slate";
  const ticketId = `${address.slice(0, 4)}…${address.slice(-4)}`;

  return (
    <div className="space-y-8">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="font-mono text-3xl font-medium tracking-tight">
            {formatUnits(deal.tokenAmount, deal.tokenDecimals)} {symbol}
          </h1>
          <Stamp label={statusLabel} tone={statusTone} />
        </div>
        <p className="text-sm text-slate">
          Deal <Address value={address} /> by seller <Address value={deal.seller} />
        </p>
      </header>

      {deal.status === "Settled" ? (
        <>
          <SettledSummary deal={deal} ticketId={ticketId} />
          <Verification address={address} deal={deal} cfg={cfg} />
        </>
      ) : deal.status === "Cancelled" ? (
        <div className="max-w-2xl space-y-2">
          <p>The seller cancelled this deal and the tokens went back to them. Nothing was traded.</p>
          {lastTx ? (
            <p className="text-sm text-slate">
              Transaction <Address value={lastTx} kind="tx" />
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <SettlementSlip
            ticketId={ticketId}
            seller={{
              heading: "Seller gives",
              primary: `${formatUnits(deal.tokenAmount, deal.tokenDecimals)} ${symbol}`,
              rows: [
                { label: "Discount", value: formatBps(deal.discountBps) },
                {
                  label: "Accepts at least",
                  value: formatUsdc(deal.minProceedsUsdc),
                },
              ],
            }}
            midpoint={{
              label: "Reference price now",
              value: body ? formatPrice(body.guardReport.priceUsd) : "…",
              detail: "Signed afresh when you take the deal",
            }}
            buyer={{
              heading: "You would pay today",
              primary: payment === null ? "—" : formatUsdc(payment),
              rows: [
                {
                  label: "Your maximum",
                  value: maxPayment === null ? "—" : formatUsdc(maxPayment),
                },
                {
                  label: "Closes",
                  value: now === 0 ? utc(deal.expiresAt) : remaining(Number(deal.expiresAt) - now),
                },
              ],
            }}
            caption="Midpoint's calculation from the current reference price. The final payment uses the price signed at settlement."
          />

          <dl className="grid max-w-3xl gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2">
            <Term label="Token mint" value={<Address value={deal.tokenMint} />} />
            <Term label="Token program" value={deal.tokenProgram === SPL_TOKEN_PROGRAM_ID ? "SPL Token" : "Token-2022"} />
            <Term label="Opened" value={utc(deal.createdAt)} />
            <Term label="Closes" value={utc(deal.expiresAt)} />
            <Term label="Who can take it" value={deal.allowedBuyer ? <Address value={deal.allowedBuyer} /> : "Anyone with the link"} />
            <Term label="Seller minimum" value={formatUsdc(deal.minProceedsUsdc)} />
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

          <SavingsMeter
            mint={deal.tokenMint}
            tokenAmount={deal.tokenAmount}
            tokenDecimals={deal.tokenDecimals}
            payment={payment}
            symbol={symbol}
          />

          <section aria-label="Actions" className="max-w-2xl space-y-4 border-t border-rule pt-6">
            {!wallet ? (
              <div className="flex items-center gap-3 text-sm text-slate">
                <WalletButton /> to take or manage this deal.
              </div>
            ) : isSeller ? (
              <div className="space-y-3">
                <p className="text-sm text-slate">
                  This is your deal. Cancelling returns every token in escrow to your wallet. It works even after expiry or while Midpoint
                  is paused.
                </p>
                <button
                  type="button"
                  onClick={() => void cancelDeal()}
                  disabled={busy !== null}
                  className="rounded-md border border-fail px-5 py-2.5 text-sm font-medium text-fail hover:bg-fail/5 disabled:opacity-50"
                >
                  {busy === "cancel" ? "Waiting for your wallet…" : "Cancel deal and return tokens"}
                </button>
              </div>
            ) : expired ? (
              <p className="text-sm text-slate">This deal has expired. Only the seller can act on it now, by cancelling.</p>
            ) : !allowed ? (
              <p className="text-sm text-slate">
                The seller named another buyer, <Address value={deal.allowedBuyer!} />. Only that wallet can take this deal.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="max-w-sm">
                  <label htmlFor="max" className="block text-sm font-medium">
                    Most USDC you will pay
                  </label>
                  <input
                    id="max"
                    value={maxInput}
                    onChange={(e) => setMaxText(e.target.value)}
                    inputMode="decimal"
                    autoComplete="off"
                    aria-invalid={maxError ? true : undefined}
                    className={`mt-1.5 w-full rounded-md border bg-surface px-3 py-2 text-sm tabular-nums ${maxError ? "border-fail" : "border-rule"}`}
                  />
                  <p className={`mt-1 text-xs ${maxError ? "text-fail" : "text-slate"}`}>
                    {maxError
                      ? `${maxError[0]!.toUpperCase()}${maxError.slice(1)}.`
                      : `Defaults to 1% over today's payment. If the signed price would cost more, the trade does not happen.${
                          balance !== null ? ` You hold ${formatUsdc(balance)}.` : ""
                        }`}
                  </p>
                </div>
                {balance !== null && maxPayment !== null && payment !== null && balance < payment ? (
                  <p className="text-sm text-warn">Your wallet holds less USDC than today&apos;s payment.</p>
                ) : null}
                <button
                  type="button"
                  onClick={() => void take()}
                  disabled={busy !== null || maxPayment === null || priceE18 === null}
                  className="btn-primary px-5 py-2.5 text-sm"
                >
                  {busy === "take" ? "Signing price and settling…" : "Take deal"}
                </button>
                <p className="text-xs text-slate">
                  Taking asks Midpoint to sign a fresh reference price, then sends one transaction that pays the seller and delivers the
                  tokens together, or does nothing.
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

function SettledSummary({ deal, ticketId }: { deal: DealAccount; ticketId: string }) {
  return (
    <div className="space-y-4">
      <SettlementSlip
        ticketId={ticketId}
        stamp={{ label: "Settled", tone: "pass" }}
        seller={{
          heading: "Seller gave",
          primary: `${formatUnits(deal.tokenAmount, deal.tokenDecimals)} tokens`,
          rows: [
            { label: "Discount", value: formatBps(deal.discountBps) },
            { label: "Minimum", value: formatUsdc(deal.minProceedsUsdc) },
          ],
        }}
        midpoint={{
          label: "Signed reference price",
          value: formatPrice(decimalE18(deal.priceUsdE18)),
          detail: `Settled ${utc(deal.settledAt)}`,
        }}
        buyer={{
          heading: "Buyer paid",
          primary: formatUsdc(deal.paymentUsdc),
          rows: [{ label: "Buyer", value: <Address value={deal.buyer} /> }],
        }}
      />
    </div>
  );
}

/** A u128 price scaled by 1e18 as a plain decimal string. */
function decimalE18(v: bigint): string {
  const s = v.toString().padStart(19, "0");
  return `${s.slice(0, -18)}.${s.slice(-18)}`;
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}
