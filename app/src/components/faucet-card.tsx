"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { type ApiResult, claimFaucet, type FaucetInfo, faucetOffered, fetchFaucet } from "@/lib/api";

import { Address } from "./address";
import { usePublicConfig } from "./providers";

const CIRCLE_FAUCET = "https://faucet.circle.com";

function amount(v: string | number): string {
  const s = String(v);
  return /^\d+$/.test(s) ? s.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : s;
}

/** The server's messages are lower-case fragments: "this wallet already claimed…" becomes a sentence. */
function sentence(message: string): string {
  const t = message.trim().replace(/\.+$/, "");
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
}

/**
 * Devnet only: one click for test tokens to sell and a little SOL for fees,
 * so anyone can try a deal end to end. Hidden on mainnet, without a wallet,
 * or when the deployment runs no faucet.
 */
export function FaucetCard({ className = "" }: { className?: string }) {
  const cfg = usePublicConfig();
  const { publicKey } = useWallet();
  const wallet = publicKey?.toBase58() ?? null;
  const devnet = cfg?.cluster === "devnet";
  const [info, setInfo] = useState<ApiResult<FaucetInfo> | null>(null);
  const [claim, setClaim] = useState<
    | { wallet: string; state: "sending" }
    | { wallet: string; state: "done"; signature: string; pending: boolean }
    | { wallet: string; state: "error"; message: string }
    | null
  >(null);

  useEffect(() => {
    if (!devnet) return;
    const ctrl = new AbortController();
    void fetchFaucet(ctrl.signal).then((r) => {
      if (!ctrl.signal.aborted) setInfo(r);
    });
    return () => ctrl.abort();
  }, [devnet]);

  if (!wallet || !faucetOffered(cfg?.cluster, info)) return null;
  const f = info.body;
  const mine = claim?.wallet === wallet ? claim : null;

  async function get() {
    if (!wallet) return;
    setClaim({ wallet, state: "sending" });
    const r = await claimFaucet(wallet);
    if (r.ok) setClaim({ wallet, state: "done", signature: r.body.signature, pending: r.body.pending === true });
    else
      setClaim({
        wallet,
        state: "error",
        message: sentence(
          r.error.message ||
            (r.status === 429 ? `This wallet already claimed. Try again in ${f.cooldownHours} hours` : "The faucet is not available right now"),
        ),
      });
  }

  return (
    <section
      aria-labelledby="faucet-h"
      className={`card flex flex-col gap-4 p-6 sm:flex-row sm:items-center sm:justify-between ${className}`}
    >
      <div className="min-w-0">
        <h2 id="faucet-h" className="font-medium tracking-[-0.03em]">
          Get test tokens
        </h2>
        <p className="mt-1 text-sm text-slate">
          {amount(f.tokenAmount)} devnet test tokens to sell and {amount(f.sol)} devnet SOL for fees, once every {f.cooldownHours} hours.
          For devnet USDC to buy with, use{" "}
          <a href={CIRCLE_FAUCET} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-ink">
            Circle&apos;s faucet
          </a>
          .
        </p>
        <div aria-live="polite" className="text-sm">
          {mine?.state === "done" ? (
            <p className="mt-2 text-pass">
              {mine.pending ? "Sent, still confirming on devnet" : "Sent"}. Transaction <Address value={mine.signature} kind="tx" />.{" "}
              <Link href={`/app/sell?mint=${encodeURIComponent(f.mint)}`} className="text-ink underline underline-offset-2">
                Sell them
              </Link>
            </p>
          ) : mine?.state === "error" ? (
            <p role="alert" className="mt-2 text-fail">
              {mine.message}
            </p>
          ) : null}
        </div>
      </div>
      <button
        type="button"
        onClick={() => void get()}
        disabled={mine?.state === "sending" || mine?.state === "done"}
        className="btn-primary h-10 shrink-0 self-start px-5 text-sm sm:self-center"
      >
        {mine?.state === "sending" ? "Sending…" : mine?.state === "done" ? "Sent" : "Get test tokens"}
      </button>
    </section>
  );
}
