"use client";

import { WalletReadyState } from "@solana/wallet-adapter-base";
import { useWallet } from "@solana/wallet-adapter-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { isMobileBrowser, walletDeepLinks } from "@/lib/wallet-links";

import { shorten } from "./address";
import { usePublicConfig } from "./providers";

export function WalletButton() {
  const config = usePublicConfig();
  if (!config) return null;
  return <WalletMenu />;
}

const noop = () => () => {};

/** Phantom and Solflare links for this page, on a phone; null elsewhere (and while rendering on the server). */
function useMobileWalletLinks(): { name: string; href: string }[] | null {
  const mobile = useSyncExternalStore(
    noop,
    () => isMobileBrowser(navigator.userAgent, navigator.maxTouchPoints),
    () => false,
  );
  if (!mobile) return null;
  return walletDeepLinks(window.location.href, window.location.origin);
}

function WalletMenu() {
  // With autoConnect on, select() is enough: the provider connects the selected wallet.
  const { wallets, wallet, select, disconnect, publicKey, connecting, connected } = useWallet();
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();

  // Opening moves focus into the menu; Escape closes it and returns focus to the button.
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onDown = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Up and down arrows move between the menu's items.
  function onMenuKey(e: KeyboardEvent) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(list.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  }

  const mobileLinks = useMobileWalletLinks();
  const available = wallets.filter((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable);

  if (connected && publicKey) {
    return (
      <div ref={menu} className="relative">
        <button
          ref={trigger}
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label={`Wallet ${publicKey.toBase58()}`}
          className="flex shrink-0 items-center gap-2 rounded-full border border-rule bg-surface px-3 py-1.5 text-sm whitespace-nowrap transition-colors duration-200 hover:border-rule-strong"
        >
          {wallet?.adapter.icon ? (
            // eslint-disable-next-line @next/next/no-img-element -- wallet icons are data: URIs supplied by the wallet
            <img src={wallet.adapter.icon} alt="" className="size-4" />
          ) : null}
          <span className="font-mono text-[13px]">{shorten(publicKey.toBase58())}</span>
        </button>
        {open ? (
          <div
            ref={list}
            id={menuId}
            role="menu"
            aria-label="Wallet"
            onKeyDown={onMenuKey}
            className="absolute right-0 z-20 mt-2 w-56 rounded-2xl border border-rule bg-surface p-1.5 shadow-[var(--shadow-soft)]"
          >
            <button
              type="button"
              role="menuitem"
              className="w-full rounded-xl px-3 py-2 text-left text-sm hover:bg-raised focus:bg-raised"
              onClick={() => {
                void navigator.clipboard.writeText(publicKey.toBase58());
                setOpen(false);
                trigger.current?.focus();
              }}
            >
              Copy address
            </button>
            <button
              type="button"
              role="menuitem"
              className="w-full rounded-xl px-3 py-2 text-left text-sm hover:bg-raised focus:bg-raised"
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
        ref={trigger}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={connecting}
        className="btn-primary px-4 py-1.5 text-sm whitespace-nowrap"
      >
        {connecting ? "Connecting…" : "Connect wallet"}
      </button>
      {open ? (
        <div
          ref={list}
          id={menuId}
          role="menu"
          aria-label="Choose a wallet"
          onKeyDown={onMenuKey}
          className="absolute right-0 z-20 mt-2 w-64 rounded-2xl border border-rule bg-surface p-1.5 shadow-[var(--shadow-soft)]"
        >
          {available.length === 0 && mobileLinks ? (
            <div role="none" className="space-y-1">
              <p role="none" className="px-3 pt-2 pb-1 text-sm text-slate">
                Wallets on a phone are apps. Open this page in your wallet&apos;s browser:
              </p>
              {mobileLinks.map((l) => (
                <a
                  key={l.name}
                  role="menuitem"
                  href={l.href}
                  className="flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-sm font-medium hover:bg-raised focus:bg-raised"
                >
                  Open in {l.name}
                  <span aria-hidden className="text-dim">
                    ↗
                  </span>
                </a>
              ))}
            </div>
          ) : available.length === 0 ? (
            <p role="none" className="px-3 py-2 text-sm text-slate">
              No Solana wallet found in this browser. Install{" "}
              <a role="menuitem" className="underline" href="https://phantom.com" target="_blank" rel="noopener noreferrer">
                Phantom
              </a>
              ,{" "}
              <a role="menuitem" className="underline" href="https://solflare.com" target="_blank" rel="noopener noreferrer">
                Solflare
              </a>{" "}
              or{" "}
              <a role="menuitem" className="underline" href="https://backpack.app" target="_blank" rel="noopener noreferrer">
                Backpack
              </a>
              , then reload.
            </p>
          ) : (
            available.map((w) => (
              <button
                key={w.adapter.name}
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm hover:bg-raised focus:bg-raised"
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
