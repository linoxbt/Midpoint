"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { Mark } from "./mark";
import { usePublicConfig } from "./providers";

const noop = () => () => {};

const REPO_URL = "https://github.com/linoxbt/Midpoint";

const PAGES: { href: string; label: string; hint: string }[] = [
  { href: "/", label: "Home", hint: "What Midpoint does" },
  { href: "/new", label: "New deal", hint: "Put tokens up for sale" },
  { href: "/replay", label: "Pump Test", hint: "A real spike, refused" },
  { href: "/#how", label: "How it settles", hint: "Three steps, one transaction" },
  { href: "/#checks", label: "Price checks", hint: "What gets a price refused" },
];

/**
 * The hamburger button and the sidebar it opens. The sidebar holds every page
 * and outside link; it slides in from the left, closes on Escape, on a click
 * outside it and on navigation, and gives focus back to the button.
 */
export function SiteNav() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const config = usePublicConfig();
  // The drawer renders into <body>: the header's backdrop blur would
  // otherwise become the containing block for its fixed position.
  const mounted = useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );

  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key !== "Tab" || !panel.current) return;
      // Keep Tab inside the open sidebar.
      const items = [...panel.current.querySelectorAll<HTMLElement>("a, button")];
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const explorer = config
    ? `https://explorer.solana.com/address/${config.programId}${config.info.explorerCluster ? `?cluster=${config.info.explorerCluster}` : ""}`
    : null;

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={open ? "Close menu" : "Open menu"}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="group grid size-9 place-items-center rounded-full border border-rule bg-surface transition-colors duration-200 hover:border-rule-strong"
      >
        <span aria-hidden className="relative block h-2.5 w-4">
          <span className="absolute inset-x-0 top-0 h-[1.5px] rounded-full bg-ink transition-transform duration-300 ease-[var(--ease)] group-hover:translate-x-0.5" />
          <span className="absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-ink transition-transform duration-300 ease-[var(--ease)] group-hover:-translate-x-0.5" />
        </span>
      </button>

      {mounted ? createPortal(drawer(), document.body) : null}
    </>
  );

  function drawer() {
    return (
      <>
        {/* Backdrop */}
        <div
          aria-hidden
          onClick={close}
          className={`fixed inset-0 z-40 bg-ink/20 backdrop-blur-[2px] transition-opacity duration-300 ease-[var(--ease)] ${
            open ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
        />

        <div
          ref={panel}
          id={panelId}
          role="dialog"
          aria-modal="true"
          aria-label="Menu"
          inert={!open}
          className={`fixed inset-y-0 left-0 z-50 flex w-[min(22rem,88vw)] flex-col border-r border-rule bg-paper transition-[transform,box-shadow] duration-500 ease-[var(--ease)] ${
            open ? "translate-x-0 shadow-[24px_0_60px_-30px_rgb(24_24_26/0.35)]" : "-translate-x-full shadow-none"
          }`}
        >
          <div className="flex items-center justify-between px-6 py-4">
            <Link href="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
              <Mark />
              Midpoint
            </Link>
            <button
              type="button"
              onClick={close}
              aria-label="Close menu"
              className="grid size-9 place-items-center rounded-full text-slate transition-colors hover:bg-raised hover:text-ink"
            >
              <svg
                aria-hidden
                viewBox="0 0 16 16"
                className="size-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              >
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>

          <nav aria-label="Pages" className="flex-1 overflow-y-auto px-3 pt-4">
            <ul className="space-y-0.5">
              {PAGES.map((p, i) => {
                const current = p.href === pathname;
                return (
                  <li
                    key={p.href}
                    style={{ transitionDelay: open ? `${80 + i * 40}ms` : "0ms" }}
                    className={`transition-[opacity,transform] duration-500 ease-[var(--ease)] ${
                      open ? "translate-x-0 opacity-100" : "-translate-x-3 opacity-0"
                    }`}
                  >
                    <Link
                      href={p.href}
                      onClick={() => setOpen(false)}
                      aria-current={current ? "page" : undefined}
                      className={`group flex items-baseline justify-between gap-4 rounded-xl px-3 py-3 transition-colors duration-200 ${
                        current ? "bg-surface shadow-[var(--shadow-soft)]" : "hover:bg-surface"
                      }`}
                    >
                      <span className="text-[17px] font-medium tracking-tight">{p.label}</span>
                      <span className="text-xs text-dim transition-colors group-hover:text-slate">{p.hint}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>

            <p className="mt-8 px-3 text-xs text-dim">Elsewhere</p>
            <ul className="mt-2 space-y-0.5 text-sm">
              <OutLink href={REPO_URL}>Source code</OutLink>
              {explorer ? <OutLink href={explorer}>Program on Solana Explorer</OutLink> : null}
              <OutLink href="https://www.coingecko.com/en/api">Price data: CoinGecko API</OutLink>
            </ul>
          </nav>

          <div className="space-y-2 border-t border-rule px-6 py-5 text-xs leading-relaxed text-dim">
            {config ? (
              <p className="flex items-center gap-2 text-slate">
                <span aria-hidden className={`size-1.5 rounded-full ${config.cluster === "mainnet-beta" ? "bg-pass" : "bg-warn"}`} />
                {config.cluster === "mainnet-beta" ? "Solana mainnet" : `Solana ${config.cluster}: test tokens, no real value`}
              </p>
            ) : null}
            <p>Midpoint is not a broker and gives no investment advice.</p>
          </div>
        </div>
      </>
    );
  }
}

function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <li>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center justify-between rounded-xl px-3 py-2.5 text-slate transition-colors duration-200 hover:bg-surface hover:text-ink"
      >
        {children}
        <svg aria-hidden viewBox="0 0 12 12" className="size-3" fill="none" stroke="currentColor" strokeWidth="1.3">
          <path d="M4 2h6v6M10 2L3 9" />
        </svg>
      </a>
    </li>
  );
}

/** The closed menu button, shown while the sidebar's route data streams in. */
export function MenuButtonShell() {
  return (
    <span aria-hidden className="grid size-9 place-items-center rounded-full border border-rule bg-surface">
      <span className="relative block h-2.5 w-4">
        <span className="absolute inset-x-0 top-0 h-[1.5px] rounded-full bg-ink" />
        <span className="absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-ink" />
      </span>
    </span>
  );
}
