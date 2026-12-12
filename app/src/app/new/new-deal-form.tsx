"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import Link from "next/link";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";

import { isBase58Pubkey } from "@midpoint/core/base58";
import type { DeployCluster } from "@midpoint/core/clusters";
import { UI_DEFAULTS } from "@midpoint/core/config";
import { createDeal } from "@midpoint/core/instructions";
import { MAX_DEAL_DURATION_SECS, MAX_DISCOUNT_BPS } from "@midpoint/core/onchain";
import { associatedTokenAddress, dealPda } from "@midpoint/core/pda";
import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@midpoint/core/solana";

import { Address, CopyButton } from "@/components/address";
import { provenanceOf } from "@/components/data-badge";
import { GuardReportView } from "@/components/guard-report";
import { usePublicConfig } from "@/components/providers";
import { SavingsMeter } from "@/components/savings-meter";
import { SettlementSlip } from "@/components/settlement-slip";
import { WalletButton } from "@/components/wallet-button";
import { AmountError, formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import { type ApiResult, fetchPreview, type PreviewBody } from "@/lib/api";
import { blinkUrl } from "@/lib/blink";
import { expectedPayment, randomDealId, suggestedMinProceeds } from "@/lib/deal-math";
import { describeFailure } from "@/lib/program-errors";
import { logsOf, sendInstructions } from "@/lib/tx";

const DEFAULT_HOURS = UI_DEFAULTS.DEAL_EXPIRY_SECS / 3600;
const MAX_HOURS = MAX_DEAL_DURATION_SECS / 3600;
/** Keeps a full-length deal inside the program's limit when the wall clock runs ahead of the chain. */
const EXPIRY_MARGIN_SECS = 120;

type Field<T> = { ok: true; value: T } | { ok: false; error: string | null };

function field<T>(text: string, parse: (t: string) => T): Field<T> {
  if (text.trim() === "") return { ok: false, error: null };
  try {
    return { ok: true, value: parse(text) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "invalid" };
  }
}

function parseDiscount(text: string): number {
  const t = text.trim();
  if (/^0*(\.0*)?$/.test(t)) return 0;
  const bps = Number(parseUnits(t, 2));
  if (bps > MAX_DISCOUNT_BPS) throw new AmountError(`at most ${formatBps(MAX_DISCOUNT_BPS)}`);
  return bps;
}

function parseHours(text: string): number {
  const n = Number(text.trim());
  if (!Number.isFinite(n) || n <= 0) throw new AmountError("enter a number of hours");
  if (n > MAX_HOURS) throw new AmountError(`at most ${MAX_HOURS} hours (7 days)`);
  return n;
}

function parseBuyer(text: string): string {
  const t = text.trim();
  if (!isBase58Pubkey(t)) throw new AmountError("not a Solana address");
  return t;
}

/** Unix expiry for a deal open this many hours, kept inside the program's 7-day limit. */
function expiryFromNow(hours: number): bigint {
  const secs = Math.min(Math.round(hours * 3600), MAX_DEAL_DURATION_SECS - EXPIRY_MARGIN_SECS);
  return BigInt(Math.floor(Date.now() / 1000) + secs);
}

interface Created {
  deal: string;
  signature: string;
}

export function NewDealForm() {
  const cfg = usePublicConfig();
  if (!cfg) {
    return (
      <p className="rounded-md border border-fail/40 bg-fail/5 px-4 py-3 text-sm text-fail">
        This deployment is missing its public configuration (cluster, RPC and program ID), so deals cannot be created.
      </p>
    );
  }
  return <Form programId={cfg.programId} appUrl={cfg.appUrl} cluster={cfg.cluster} />;
}

function Form({ programId, appUrl, cluster }: { programId: string; appUrl: string; cluster: DeployCluster }) {
  const { connection } = useConnection();
  const { publicKey, sendTransaction } = useWallet();

  const [mintText, setMintText] = useState("");
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<ApiResult<PreviewBody> | null>(null);

  const [amountText, setAmountText] = useState("");
  const [discountText, setDiscountText] = useState(String(UI_DEFAULTS.DISCOUNT_BPS / 100));
  const [hoursText, setHoursText] = useState(String(DEFAULT_HOURS));
  const [buyerText, setBuyerText] = useState("");
  const [minText, setMinText] = useState<string | null>(null);

  const [balanceState, setBalanceState] = useState<{
    key: string;
    value: bigint;
  } | null>(null);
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
  const buyer = buyerText.trim() === "" ? ({ ok: true, value: null } as Field<string | null>) : field(buyerText, parseBuyer);

  const payment =
    amount.ok && discount.ok && priceE18 !== null && decimals !== null
      ? expectedPayment({
          tokenAmount: amount.value,
          tokenDecimals: decimals,
          priceUsdE18: priceE18,
          discountBps: discount.value,
        })
      : null;
  const suggestedMin = payment === null ? null : suggestedMinProceeds(payment);
  const effectiveMinText = minText ?? (suggestedMin === null ? "" : formatUnits(suggestedMin, 6).replaceAll(",", ""));
  const minProceeds = field(effectiveMinText, (t) => parseUnits(t, 6));

  // The seller's balance of this token, so the form can say when it is short.
  // Keyed by wallet and mint so a stale answer is never shown for another token.
  const balanceKey = publicKey && token?.mint && tokenProgram ? `${publicKey.toBase58()}:${token.mint}:${tokenProgram}` : null;
  const balance = balanceState && balanceState.key === balanceKey ? balanceState.value : null;
  useEffect(() => {
    if (!balanceKey) return;
    const [owner, mint, program] = balanceKey.split(":") as [string, string, string];
    let live = true;
    const ata = new PublicKey(associatedTokenAddress(owner, mint, program));
    const done = (value: bigint) => {
      if (live) setBalanceState({ key: balanceKey, value });
    };
    connection
      .getTokenAccountBalance(ata, "confirmed")
      .then((r) => done(BigInt(r.value.amount)))
      .catch(() => done(0n));
    return () => {
      live = false;
    };
  }, [connection, balanceKey, created]);

  async function check(e: FormEvent) {
    e.preventDefault();
    const mint = mintText.trim();
    setCreated(null);
    setSendError(null);
    setMinText(null);
    if (!isBase58Pubkey(mint)) {
      setPreview({
        ok: false,
        status: 400,
        error: {
          code: "InvalidMint",
          message: "That is not a Solana mint address.",
        },
      });
      return;
    }
    setChecking(true);
    setPreview(await fetchPreview(mint));
    setChecking(false);
  }

  const blockers: string[] = [];
  if (body && !body.token.rulesOk) blockers.push("The program does not accept this token.");
  else if (body && priceE18 === null)
    blockers.push("Midpoint will not sign a price for this token right now, so no buyer could take the deal.");
  if (amount.ok && balance !== null && balance < amount.value)
    blockers.push(`Your wallet holds ${formatUnits(balance, decimals ?? 0)} ${symbol}.`);
  if (payment === null && amount.ok && discount.ok && priceE18 !== null) blockers.push("This amount is too small to price.");
  if (minProceeds.ok && payment !== null && minProceeds.value > payment)
    blockers.push("Your minimum is above today's expected payment, so the deal would fail unless the price rises.");

  const ready =
    body !== null &&
    tokenProgram !== null &&
    priceE18 !== null &&
    body.token.rulesOk &&
    amount.ok &&
    discount.ok &&
    hours.ok &&
    buyer.ok &&
    minProceeds.ok &&
    payment !== null &&
    (balance === null || balance >= amount.value);
  // A minimum above the expected payment is allowed (the seller may expect a rise) but warned about.

  async function create() {
    if (!ready || !publicKey || !token) return;
    setSending(true);
    setSendError(null);
    const dealId = randomDealId();
    const seller = publicKey.toBase58();
    const expiresAt = expiryFromNow(hours.value);
    try {
      const ix = createDeal({
        programId,
        seller,
        dealId,
        tokenMint: token.mint,
        tokenProgram: tokenProgram!,
        tokenAmount: amount.value,
        minProceedsUsdc: minProceeds.value,
        discountBps: discount.value,
        expiresAt,
        allowedBuyer: buyer.value,
      });
      const { signature } = await sendInstructions(connection, publicKey, sendTransaction, [ix]);
      setCreated({ deal: dealPda(programId, seller, dealId)[0], signature });
    } catch (e) {
      setSendError(describeFailure(e, logsOf(e)));
    } finally {
      setSending(false);
    }
  }

  if (created) return <SharePanel created={created} appUrl={appUrl} cluster={cluster} />;

  return (
    <div className="space-y-8">
      <form onSubmit={check} className="max-w-2xl">
        <label htmlFor="mint" className="block text-sm font-medium">
          Token mint address
        </label>
        <div className="mt-1.5 flex gap-2">
          <input
            id="mint"
            value={mintText}
            onChange={(e) => setMintText(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            placeholder="e.g. DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
            className="min-w-0 flex-1 rounded-md border border-rule bg-surface px-3 py-2 font-mono text-sm"
          />
          <button
            type="submit"
            disabled={checking}
            className="rounded-md bg-ink px-4 py-2 text-sm font-medium whitespace-nowrap text-paper hover:opacity-90 disabled:opacity-60"
          >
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
                label={`Amount to sell (${symbol})`}
                value={amountText}
                onChange={setAmountText}
                error={amount.ok ? null : amount.error}
                hint={
                  balance !== null
                    ? `You hold ${formatUnits(balance, decimals ?? 0)}.`
                    : publicKey
                      ? null
                      : "Connect a wallet to see your balance."
                }
                inputMode="decimal"
              />
              <Input
                id="discount"
                label="Discount to the reference price (%)"
                value={discountText}
                onChange={setDiscountText}
                error={discount.ok ? null : discount.error}
                hint={discount.ok ? `${discount.value} basis points. The buyer pays this much below the signed price.` : null}
                inputMode="decimal"
              />
              <Input
                id="hours"
                label="Open for (hours)"
                value={hoursText}
                onChange={setHoursText}
                error={hours.ok ? null : hours.error}
                hint="Up to 7 days. You can cancel at any time before it settles."
                inputMode="decimal"
              />
              <Input
                id="buyer"
                label="Buyer's wallet (recommended)"
                value={buyerText}
                onChange={setBuyerText}
                error={buyer.ok ? null : buyer.error}
                hint="Only this wallet can take the deal. Left empty, anyone with the link can take it at the signed price."
                mono
              />
              <Input
                id="min"
                label="Least USDC you will accept"
                value={effectiveMinText}
                onChange={(v) => setMinText(v)}
                error={minProceeds.ok ? null : minProceeds.error}
                hint={
                  suggestedMin !== null
                    ? `Suggested ${formatUsdc(suggestedMin)}, 2% under today's expected payment. If the price falls further before a buyer takes the deal, the trade fails and your tokens stay in escrow.`
                    : "Set once the token has a reference price."
                }
                inputMode="decimal"
              />
            </div>
          </section>

          {amount.ok && decimals !== null ? (
            <>
              <SettlementSlip
                seller={{
                  heading: "You escrow",
                  primary: `${formatUnits(amount.value, decimals)} ${symbol}`,
                  rows: [
                    {
                      label: "Discount",
                      value: discount.ok ? formatBps(discount.value) : "—",
                    },
                    {
                      label: "Accepts at least",
                      value: minProceeds.ok ? formatUsdc(minProceeds.value) : "—",
                    },
                  ],
                }}
                midpoint={{
                  label: "Reference price now",
                  value: formatPrice(body.guardReport.priceUsd),
                  detail: "Re-signed when the buyer takes the deal",
                }}
                buyer={{
                  heading: "Buyer would pay today",
                  primary: payment === null ? "—" : formatUsdc(payment),
                  rows: [
                    {
                      label: "Who can take it",
                      value: buyer.ok && buyer.value ? <Address value={buyer.value} /> : "Anyone with the link",
                    },
                  ],
                }}
                caption="The final payment uses the price signed at settlement, not this preview. Midpoint's calculation."
              />
              <SavingsMeter mint={body.token.mint} tokenAmount={amount.value} tokenDecimals={decimals} payment={payment} symbol={symbol} />
            </>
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
              <button
                type="button"
                onClick={() => void create()}
                disabled={!ready || sending}
                className="rounded-md bg-ink px-5 py-2.5 text-sm font-medium text-paper hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sending ? "Waiting for your wallet…" : "Escrow tokens and create deal"}
              </button>
            ) : (
              <div className="flex items-center gap-3 text-sm text-slate">
                <WalletButton /> to create the deal.
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

function TokenCheck({ body }: { body: PreviewBody }) {
  const t = body.token;
  const rows: [string, ReactNode][] = [
    ["Name", t.name ? `${t.name}${t.symbol ? ` (${t.symbol})` : ""}` : "Not shown on devnet"],
    ["Program", t.program === "token-2022" ? "Token-2022" : t.program === "spl-token" ? "SPL Token" : "Unknown"],
    ["Decimals", t.decimals ?? "—"],
    ["Mint authority", t.mintAuthority ? <Address key="m" value={t.mintAuthority} /> : "None"],
    ["Freeze authority", t.freezeAuthority ? <Address key="f" value={t.freezeAuthority} /> : "None"],
    ["Extensions", t.extensions.length ? t.extensions.join(", ") : "None"],
  ];
  return (
    <section aria-label="Token check" className="rounded-lg border border-rule bg-surface px-5 py-4">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h3 className="font-semibold">Token check</h3>
        <span className={`text-sm font-medium ${t.rulesOk ? "text-pass" : "text-fail"}`}>{t.rulesOk ? "Accepted" : "Refused"}</span>
        <span className="ml-auto text-xs text-slate">
          <Address value={t.mint} />
        </span>
      </div>
      {!t.rulesOk && t.rulesMessage ? (
        <p className="mt-2 text-sm text-fail">
          {t.rulesMessage}
          {t.rulesCode ? ` (${t.rulesCode})` : ""}
        </p>
      ) : null}
      <dl className="mt-3 grid gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4">
            <dt className="text-slate">{k}</dt>
            <dd className="text-right">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Input({
  id,
  label,
  value,
  onChange,
  error,
  hint,
  mono = false,
  inputMode,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  error: string | null;
  hint?: string | null;
  mono?: boolean;
  inputMode?: "decimal";
}) {
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode={inputMode}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={`mt-1.5 w-full rounded-md border bg-surface px-3 py-2 text-sm tabular-nums ${mono ? "font-mono" : ""} ${error ? "border-fail" : "border-rule"}`}
      />
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-xs text-fail">
          {error[0]!.toUpperCase() + error.slice(1)}.
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="mt-1 text-xs leading-relaxed text-slate">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function SharePanel({ created, appUrl, cluster }: { created: Created; appUrl: string; cluster: DeployCluster }) {
  const link = `${appUrl}/d/${created.deal}`;
  const blink = blinkUrl(appUrl, created.deal, cluster);
  return (
    <section aria-labelledby="created" className="max-w-2xl space-y-5">
      <h2 id="created" className="text-2xl font-semibold tracking-tight">
        Deal created
      </h2>
      <p className="text-slate">
        Your tokens are in escrow. Send this link to your buyer. You can cancel from the deal page at any time before it settles.
      </p>
      <div className="flex items-center gap-2 rounded-md border border-rule bg-surface px-3 py-2">
        <span className="min-w-0 flex-1 truncate font-mono text-sm">{link}</span>
        <CopyButton value={link} label="Copy link" />
      </div>
      <div className="space-y-1.5">
        <p className="text-sm text-slate">
          Or share it as a Blink, which wallets and X can show as a &ldquo;Take deal&rdquo; button. The buyer still sets their own maximum.
        </p>
        <div className="flex items-center gap-2 rounded-md border border-rule bg-surface px-3 py-2">
          <span className="min-w-0 flex-1 truncate font-mono text-sm" data-testid="blink-link">
            {blink}
          </span>
          <CopyButton value={blink} label="Copy Blink" />
        </div>
      </div>
      <dl className="space-y-1.5 text-sm">
        <div className="flex gap-3">
          <dt className="w-28 text-slate">Deal account</dt>
          <dd>
            <Address value={created.deal} />
          </dd>
        </div>
        <div className="flex gap-3">
          <dt className="w-28 text-slate">Transaction</dt>
          <dd>
            <Address value={created.signature} kind="tx" />
          </dd>
        </div>
      </dl>
      <Link
        href={`/d/${created.deal}`}
        className="inline-block rounded-md bg-ink px-5 py-2.5 text-sm font-medium text-paper hover:opacity-90"
      >
        Open the deal page
      </Link>
    </section>
  );
}
