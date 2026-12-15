"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { cancelTransactionInstructions } from "@midpoint/core/instructions";
import { BID_DISCRIMINATOR, type BidAccount, type DealAccount, decodeBid, decodeDeal, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { Address, shorten } from "@/components/address";
import { UnknownBalance } from "@/components/balance-note";
import { Countdown } from "@/components/countdown";
import { type DataProvenance, provenanceOf, signedProvenance } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { usePublicConfig } from "@/components/providers";
import { SavingsMeter } from "@/components/savings-meter";
import { SettlementSlip, Stamp, type StampTone } from "@/components/settlement-slip";
import { SigningCountdown } from "@/components/signing-countdown";
import { Term } from "@/components/term";
import { type Failure, FailureNote, failureOf, messageOnly } from "@/components/tx-failure";
import { WalletButton } from "@/components/wallet-button";
import { formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import type { AttestRejectedBody } from "@/lib/api";
import { defaultMaxPayment, expectedPayment } from "@/lib/deal-math";
import { dealSlipBuyerWording, decimalE18, utc } from "@/lib/order-format";
import type { PublicConfig } from "@/lib/public-config";
import { impostorWarning } from "@/lib/symbol-check";
import { planTake, TakeCheckError } from "@/lib/take";
import { requestSignedPrice } from "@/lib/signed-price";
import { sendInstructions } from "@/lib/tx";
import { useTokenBalance } from "@/lib/use-balance";
import { usePassed } from "@/lib/use-now";
import { useLivePreview } from "@/lib/use-preview";
import { useDocumentTitle } from "@/lib/use-title";

import { BidView } from "./bid-view";
import { Verification } from "./verification";

type Loaded =
  | { key: string; state: "missing" }
  | { key: string; state: "error"; message: string }
  | { key: string; state: "ok"; deal: DealAccount }
  | { key: string; state: "bid"; bid: BidAccount };

/** Which link was followed: /d/ (a deal) or /b/ (a buy request). The account itself decides what is shown. */
export type LinkKind = "deal" | "bid";

export function DealView({ address, kind = "deal" }: { address: string; kind?: LinkKind }) {
  const cfg = usePublicConfig();
  if (!cfg) {
    return <p className="text-sm text-fail">This deployment is missing its public configuration, so deals cannot be shown.</p>;
  }
  if (!isBase58Pubkey(address)) {
    return <NotFound kind={kind} text={`That link does not contain a ${kind === "bid" ? "buy request" : "deal"} address.`} />;
  }
  return <DealLoader address={address} cfg={cfg} kind={kind} />;
}

function NotFound({ text, kind }: { text: ReactNode; kind: LinkKind }) {
  const title = kind === "bid" ? "Buy request not found" : "Deal not found";
  useDocumentTitle(title);
  return (
    <div className="max-w-xl min-w-0 space-y-3">
      <h1 className="text-2xl font-medium tracking-[-0.03em]">{title}</h1>
      <p className="text-slate [overflow-wrap:anywhere]">{text}</p>
      <Link href={kind === "bid" ? "/app/requests" : "/app/market"} className="text-sm underline underline-offset-4">
        {kind === "bid" ? "Browse buy requests" : "Browse open deals"}
      </Link>
    </div>
  );
}

function DealLoader({ address, cfg, kind }: { address: string; cfg: PublicConfig; kind: LinkKind }) {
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
  const noun = kind === "bid" ? "buy request" : "deal";
  if (!current) return <p className="text-slate">Loading the {noun}…</p>;
  if (current.state === "missing")
    return (
      <NotFound
        kind={kind}
        text={
          <>
            No Midpoint deal or buy request exists at <span className="font-mono text-[0.92em] break-all">{address}</span> on{" "}
            {cfg.cluster}.
          </>
        }
      />
    );
  if (current.state === "error")
    return (
      <p role="alert" className="text-sm text-fail">
        Could not read the {noun} from the network: {current.message}
      </p>
    );
  if (current.state === "bid") return <BidView address={address} bid={current.bid} cfg={cfg} reload={() => setVersion((v) => v + 1)} />;
  return <Deal address={address} deal={current.deal} cfg={cfg} reload={() => setVersion((v) => v + 1)} />;
}

/** Per-wallet page state: switching wallets starts from a clean slate. */
interface WalletScoped<T> {
  wallet: string | null;
  value: T;
}

function Deal({ address, deal, cfg, reload }: { address: string; deal: DealAccount; cfg: PublicConfig; reload: () => void }) {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  useDocumentTitle("Deal");

  const [typedMax, setTypedMax] = useState<WalletScoped<string> | null>(null);
  const [busy, setBusy] = useState<"take" | "cancel" | null>(null);
  const inFlight = useRef(false);
  const [failed, setFailed] = useState<WalletScoped<Failure> | null>(null);
  const [refused, setRefused] = useState<WalletScoped<AttestRejectedBody> | null>(null);
  const [lastTx, setLastTx] = useState<string | null>(null);
  // Local time (ms) until which the signed price being approved stays usable; set while the wallet is open.
  const [deadline, setDeadline] = useState<number | null>(null);

  const open = deal.status === "Open";
  const expired = usePassed(deal.expiresAt) === true;
  const isSeller = wallet === deal.seller;
  const slipWording = dealSlipBuyerWording({ wallet, seller: deal.seller, allowedBuyer: deal.allowedBuyer });
  const allowed = deal.allowedBuyer === null || wallet === deal.allowedBuyer;
  const maxText = typedMax?.wallet === wallet ? typedMax.value : null;
  const failure = failed?.wallet === wallet ? failed.value : null;
  const refusal = refused?.wallet === wallet ? refused.value : null;

  // Re-run every 30 s while the page is visible, so the expected payment follows the market.
  const preview = useLivePreview(deal.tokenMint, open);
  const usdcBalance = useTokenBalance(open ? wallet : null, cfg.info.usdcMint, SPL_TOKEN_PROGRAM_ID, lastTx);

  const body = preview.body;
  const symbol = body?.token.symbol ?? "tokens";
  const impostor = impostorWarning(body?.token.symbol ?? null, deal.tokenMint, cfg.info.usdcMint);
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
  const balance = usdcBalance?.state === "known" ? usdcBalance.value : null;

  async function take() {
    if (!publicKey || maxPayment === null || inFlight.current) return;
    inFlight.current = true;
    const me = publicKey.toBase58();
    setBusy("take");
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
      const plan = planTake({
        attestation: signed.body,
        attester: signed.attester,
        deal,
        dealAddress: address,
        buyer: me,
        programId: cfg.programId,
        cluster: cfg.info,
        maxPaymentUsdc: maxPayment,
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

  async function cancelDeal() {
    if (!publicKey || inFlight.current) return;
    inFlight.current = true;
    const me = publicKey.toBase58();
    setBusy("cancel");
    setFailed(null);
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
      setFailed({ wallet: me, value: failureOf(e) });
      reload();
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  const statusLabel = deal.status !== "Open" ? deal.status : expired ? "Expired" : "Open";
  const statusTone: StampTone =
    statusLabel === "Open" ? "open" : statusLabel === "Settled" ? "pass" : statusLabel === "Expired" ? "warn" : "slate";
  const ticketId = `${address.slice(0, 4)}…${address.slice(-4)}`;

  return (
    <div className="space-y-8">
      <header className="space-y-2">
        <p className="text-sm font-medium text-slate">Deal</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="font-mono text-3xl font-medium tracking-tight">
            {formatUnits(deal.tokenAmount, deal.tokenDecimals)} {symbol}
          </h1>
          <span className="font-mono text-sm text-slate" title={deal.tokenMint}>
            mint {shorten(deal.tokenMint)}
          </span>
          <Stamp label={statusLabel} tone={statusTone} />
        </div>
        <p className="text-sm text-slate">
          Deal <Address value={address} /> by seller <Address value={deal.seller} />
        </p>
        {impostor ? (
          <p role="alert" className="max-w-2xl text-sm text-fail">
            {impostor}
          </p>
        ) : null}
      </header>

      {deal.status === "Settled" ? (
        <>
          <SettledSummary deal={deal} ticketId={ticketId} symbol={symbol} provenance={signedProvenance(cfg.cluster)} />
          <Verification address={address} deal={deal} cfg={cfg} knownSignature={lastTx} />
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
            provenance={body ? provenanceOf(body) : undefined}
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
              detail: slipWording.priceDetail,
            }}
            buyer={{
              heading: slipWording.heading,
              primary: payment === null ? "—" : formatUsdc(payment),
              rows: [
                ...(slipWording.showMaximum
                  ? [
                      {
                        label: "Your maximum",
                        value: maxPayment === null ? "—" : formatUsdc(maxPayment),
                      },
                    ]
                  : []),
                {
                  label: "Closes",
                  value: <Countdown to={deal.expiresAt} />,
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
          ) : preview.error ? (
            <p role="alert" className="text-sm text-fail">
              The price check could not run: {preview.error}.
            </p>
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
                    onChange={(e) => setTypedMax({ wallet, value: e.target.value })}
                    inputMode="decimal"
                    autoComplete="off"
                    aria-invalid={maxError ? true : undefined}
                    aria-describedby="max-hint"
                    className={`mt-1.5 w-full rounded-md border bg-surface px-3 py-2 text-sm tabular-nums ${maxError ? "border-fail" : "border-rule"}`}
                  />
                  <p id="max-hint" className={`mt-1 text-xs ${maxError ? "text-fail" : "text-slate"}`}>
                    {maxError ? (
                      `${maxError[0]!.toUpperCase()}${maxError.slice(1)}.`
                    ) : (
                      <>
                        Defaults to 1% over today&apos;s payment, following the price until you type. If the signed price would cost more,
                        the trade does not happen.
                        {balance !== null ? ` You hold ${formatUsdc(balance)}.` : null}
                        {usdcBalance?.state === "unknown" ? (
                          <>
                            {" "}
                            <UnknownBalance retry={usdcBalance.retry} />
                          </>
                        ) : null}
                      </>
                    )}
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
                {busy === "take" && deadline !== null ? <SigningCountdown deadlineMs={deadline} /> : null}
                <p className="text-xs text-slate">
                  Taking asks Midpoint to sign a fresh reference price, then sends one transaction that pays the seller and delivers the
                  tokens together, or does nothing.
                </p>
              </div>
            )}
            <div aria-live="polite" className="sr-only">
              {busy === "take" ? "Signing price and settling." : busy === "cancel" ? "Waiting for your wallet." : ""}
            </div>
            {failure ? <FailureNote failure={failure} /> : null}
          </section>
        </>
      )}
    </div>
  );
}

function SettledSummary({
  deal,
  ticketId,
  symbol,
  provenance,
}: {
  deal: DealAccount;
  ticketId: string;
  symbol: string;
  provenance: DataProvenance;
}) {
  return (
    <div className="space-y-4">
      <SettlementSlip
        ticketId={ticketId}
        provenance={provenance}
        stamp={{ label: "Settled", tone: "pass" }}
        seller={{
          heading: "Seller gave",
          primary: `${formatUnits(deal.tokenAmount, deal.tokenDecimals)} ${symbol}`,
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
