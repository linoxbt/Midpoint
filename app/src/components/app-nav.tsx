"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { ClusterTag } from "./cluster-tag";
import { Mark } from "./mark";

const noop = () => () => {};

interface NavItem {
  href: string;
  label: string;
  icon: ReactNode;
}

const ICON = "size-[18px] shrink-0";
const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" } as const;

const APP_PAGES: NavItem[] = [
  {
    href: "/app",
    label: "Overview",
    icon: (
      <svg aria-hidden viewBox="0 0 20 20" className={ICON} {...stroke}>
        <rect x="3" y="3" width="6" height="6" rx="1.5" />
        <rect x="11" y="3" width="6" height="6" rx="1.5" />
        <rect x="3" y="11" width="6" height="6" rx="1.5" />
        <rect x="11" y="11" width="6" height="6" rx="1.5" />
      </svg>
    ),
  },
  {
    href: "/app/sell",
    label: "Sell tokens",
    icon: (
      <svg aria-hidden viewBox="0 0 20 20" className={ICON} {...stroke}>
        <path d="M10 13V3M6 7l4-4 4 4" />
        <path d="M3 12v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" />
      </svg>
    ),
  },
  {
    href: "/app/buy",
    label: "Buy tokens",
    icon: (
      <svg aria-hidden viewBox="0 0 20 20" className={ICON} {...stroke}>
        <path d="M10 3v10M6 9l4 4 4-4" />
        <path d="M3 12v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" />
      </svg>
    ),
  },
  {
    href: "/app/market",
    label: "Open deals",
    icon: (
      <svg aria-hidden viewBox="0 0 20 20" className={ICON} {...stroke}>
        <path d="M3 6.5a1.5 1.5 0 0 1 1.5-1.5h11A1.5 1.5 0 0 1 17 6.5V8a2 2 0 0 0 0 4v1.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 13.5V12a2 2 0 0 0 0-4z" />
        <path d="M12 5v10" strokeDasharray="1.5 2" />
      </svg>
    ),
  },
  {
    href: "/app/requests",
    label: "Buy requests",
    icon: (
      <svg aria-hidden viewBox="0 0 20 20" className={ICON} {...stroke}>
        <rect x="3" y="5" width="14" height="10" rx="2" />
        <circle cx="10" cy="10" r="2" />
        <path d="M6 5V4M14 5V4" />
      </svg>
    ),
  },
  {
    href: "/app/deals",
    label: "My deals",
    icon: (
      <svg aria-hidden viewBox="0 0 20 20" className={ICON} {...stroke}>
        <path d="M8 5h9M8 10h9M8 15h9" />
        <circle cx="4" cy="5" r="1" />
        <circle cx="4" cy="10" r="1" />
        <circle cx="4" cy="15" r="1" />
      </svg>
    ),
  },
  {
    href: "/app/price-check",
    label: "Price check",
    icon: (
      <svg aria-hidden viewBox="0 0 20 20" className={ICON} {...stroke}>
        <path d="M10 2.5l6 2.25v4.5c0 3.9-2.6 6.9-6 8.25-3.4-1.35-6-4.35-6-8.25v-4.5z" />
        <path d="M7.25 10l2 2 3.5-3.75" />
      </svg>
    ),
  },
];

function isCurrent(href: string, pathname: string): boolean {
  return href === "/app" ? pathname === "/app" : pathname === href || pathname.startsWith(`${href}/`);
}

function NavList({
  pathname,
  onNavigate,
  stagger = false,
  open = true,
  prefetch,
}: {
  pathname: string;
  onNavigate?: () => void;
  stagger?: boolean;
  open?: boolean;
  /** False for the drawer's copies of the sidebar links, so a page load does not prefetch every route twice. */
  prefetch?: false;
}) {
  return (
    <ul className="space-y-1">
      {APP_PAGES.map((p, i) => {
        const current = isCurrent(p.href, pathname);
        return (
          <li
            key={p.href}
            style={stagger ? { transitionDelay: open ? `${60 + i * 35}ms` : "0ms" } : undefined}
            className={
              stagger
                ? `transition-[opacity,transform] duration-500 ease-[var(--ease)] ${open ? "translate-x-0 opacity-100" : "-translate-x-3 opacity-0"}`
                : undefined
            }
          >
            <Link
              href={p.href}
              prefetch={prefetch}
              onClick={onNavigate}
              aria-current={current ? "page" : undefined}
              className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-[15px] font-medium tracking-tight transition-[background-color,color,box-shadow] duration-200 ${
                current ? "bg-surface text-ink shadow-[var(--shadow-soft)]" : "text-slate hover:bg-surface/70 hover:text-ink"
              }`}
            >
              <span className={current ? "text-ink" : "text-dim"}>{p.icon}</span>
              {p.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function Logo() {
  return (
    <Link href="/" className="flex items-center gap-2 text-[15px] font-medium tracking-[-0.03em]">
      <Mark />
      Midpoint
    </Link>
  );
}

/** The sidebar that stays on screen on wide displays. */
export function AppSidebar() {
  const pathname = usePathname();
  return (
    <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-rule bg-paper lg:flex">
      <div className="px-6 pt-5 pb-6">
        <Logo />
      </div>
      <nav aria-label="App" className="flex-1 overflow-y-auto px-3">
        <NavList pathname={pathname} />
      </nav>
      <div className="px-6 py-5">
        <ClusterTag />
      </div>
    </aside>
  );
}

/** The same sidebar shown before the route is known (no current page marked). */
export function AppSidebarShell() {
  return (
    <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-rule bg-paper lg:flex">
      <div className="px-6 pt-5 pb-6">
        <Logo />
      </div>
      <nav aria-label="App" className="flex-1 px-3">
        <NavList pathname="" />
      </nav>
    </aside>
  );
}

/**
 * Narrow screens: the hamburger button and the drawer it opens, with the same
 * pages as the sidebar. Closes on Escape, a click outside it, or choosing a page.
 */
export function AppMenu() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The drawer renders into <body>: the top bar's backdrop blur would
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

  // Back, forward or any other navigation closes the drawer.
  const [shownPath, setShownPath] = useState(pathname);
  if (pathname !== shownPath) {
    setShownPath(pathname);
    setOpen(false);
  }

  // Widening past the breakpoint hides the drawer (lg:hidden); close it so the page scrolls again.
  useEffect(() => {
    const wide = window.matchMedia("(min-width: 1024px)");
    const onChange = () => {
      if (wide.matches) setOpen(false);
    };
    wide.addEventListener("change", onChange);
    return () => wide.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key !== "Tab" || !panel.current) return;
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

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={open ? "Close menu" : "Open menu"}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="group grid size-10 shrink-0 place-items-center rounded-full border border-rule bg-surface transition-colors duration-200 hover:border-rule-strong lg:hidden"
      >
        <MenuLines />
      </button>

      {mounted
        ? createPortal(
            <>
              <div
                aria-hidden
                onClick={close}
                className={`fixed inset-0 z-40 bg-ink/20 backdrop-blur-[2px] transition-opacity duration-300 ease-[var(--ease)] lg:hidden ${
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
                className={`fixed inset-y-0 left-0 z-50 flex w-[min(18rem,84vw)] flex-col border-r border-rule bg-paper transition-[transform,box-shadow] duration-500 ease-[var(--ease)] lg:hidden ${
                  open ? "translate-x-0 shadow-[24px_0_60px_-30px_rgb(24_24_26/0.35)]" : "-translate-x-full shadow-none"
                }`}
              >
                <div className="flex items-center justify-between px-5 py-4">
                  <Logo />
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
                <nav aria-label="App" className="flex-1 overflow-y-auto px-3 pt-2">
                  <NavList pathname={pathname} onNavigate={() => setOpen(false)} stagger open={open} prefetch={false} />
                </nav>
                <div className="px-5 py-5">
                  <ClusterTag />
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}

function MenuLines() {
  return (
    <span aria-hidden className="relative block h-2.5 w-4">
      <span className="absolute inset-x-0 top-0 h-[1.5px] rounded-full bg-ink transition-transform duration-300 ease-[var(--ease)] group-hover:translate-x-0.5" />
      <span className="absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-ink transition-transform duration-300 ease-[var(--ease)] group-hover:-translate-x-0.5" />
    </span>
  );
}

/** The closed menu button, shown while the route streams in. */
export function MenuButtonShell() {
  return (
    <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full border border-rule bg-surface lg:hidden">
      <MenuLines />
    </span>
  );
}
