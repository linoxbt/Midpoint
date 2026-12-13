"use client";

import { WalletReadyState } from "@solana/wallet-adapter-base";
import { useWallet } from "@solana/wallet-adapter-react";
import { useEffect, useRef, useState } from "react";

import { usePublicConfig } from "./providers";

export function shortAddress(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

export function WalletButton() {
  const config = usePublicConfig();
  if (!config) return null;
  return <WalletMenu />;
}

function WalletMenu() {
  // With autoConnect on, select() is enough: the provider connects the selected wallet.
  const { wallets, wallet, select, disconnect, publicKey, connecting, connected } = useWallet();
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !menu.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  const available = wallets.filter((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable);

  if (connected && publicKey) {
    return (
      <div ref={menu} className="relative">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex items-center gap-2 rounded-full border border-rule bg-surface px-3 py-1.5 text-sm transition-colors duration-200 hover:border-rule-strong"
        >
          {wallet?.adapter.icon ? (
            // eslint-disable-next-line @next/next/no-img-element -- wallet icons are data: URIs supplied by the wallet
            <img src={wallet.adapter.icon} alt="" className="size-4" />
          ) : null}
          <span className="font-mono text-[13px]">{shortAddress(publicKey.toBase58())}</span>
        </button>
        {open ? (
          <div className="absolute right-0 z-20 mt-2 w-56 rounded-2xl border border-rule bg-surface p-1.5 shadow-[var(--shadow-soft)]">
            <button
              type="button"
              className="w-full rounded-xl px-3 py-2 text-left text-sm hover:bg-raised"
              onClick={() => {
                void navigator.clipboard.writeText(publicKey.toBase58());
                setOpen(false);
              }}
            >
              Copy address
            </button>
            <button
              type="button"
              className="w-full rounded-xl px-3 py-2 text-left text-sm hover:bg-raised"
              onClick={() => {
                setOpen(false);
                void disconnect();
              }}
            >
              Disconnect
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div ref={menu} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        disabled={connecting}
        className="btn-primary px-4 py-1.5 text-sm whitespace-nowrap"
      >
        {connecting ? "Connecting…" : "Connect wallet"}
      </button>
      {open ? (
        <div className="absolute right-0 z-20 mt-2 w-64 rounded-2xl border border-rule bg-surface p-1.5 shadow-[var(--shadow-soft)]">
          {available.length === 0 ? (
            <p className="px-3 py-2 text-sm text-slate">
              No Solana wallet found in this browser. Install{" "}
              <a className="underline" href="https://phantom.com" target="_blank" rel="noopener noreferrer">
                Phantom
              </a>
              ,{" "}
              <a className="underline" href="https://solflare.com" target="_blank" rel="noopener noreferrer">
                Solflare
              </a>{" "}
              or{" "}
              <a className="underline" href="https://backpack.app" target="_blank" rel="noopener noreferrer">
                Backpack
              </a>
              , then reload.
            </p>
          ) : (
            available.map((w) => (
              <button
                key={w.adapter.name}
                type="button"
                className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm hover:bg-raised"
                onClick={() => {
                  setOpen(false);
                  select(w.adapter.name);
                }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- wallet icons are data: URIs supplied by the wallet */}
                <img src={w.adapter.icon} alt="" className="size-5" />
                {w.adapter.name}
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
