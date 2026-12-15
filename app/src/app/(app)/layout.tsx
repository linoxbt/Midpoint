import Link from "next/link";
import { Suspense } from "react";

import { AppMenu, AppSidebar, AppSidebarShell, MenuButtonShell } from "@/components/app-nav";
import { ClusterTag } from "@/components/cluster-tag";
import { Mark } from "@/components/mark";
import { Providers } from "@/components/providers";
import { WalletButton } from "@/components/wallet-button";

/**
 * The app: a sidebar of the pages people use, and a top bar with the wallet.
 * The wallet and RPC providers live here, not in the root layout, so the
 * landing page and the Pump Test do not load the wallet stack.
 */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <Providers>
      <div className="flex min-h-dvh">
        <Suspense fallback={<AppSidebarShell />}>
          <AppSidebar />
        </Suspense>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 border-b border-rule/60 bg-paper/80 backdrop-blur-xl backdrop-saturate-150">
            <div className="flex items-center gap-3 px-5 py-3 sm:px-8">
              <Suspense fallback={<MenuButtonShell />}>
                <AppMenu />
              </Suspense>
              <Link
                href="/"
                aria-label="Midpoint home"
                className="flex shrink-0 items-center gap-2 text-[15px] font-medium tracking-[-0.03em] lg:hidden"
              >
                <Mark />
                {/* Phones keep the mark and the network tag; the wordmark would crush the menu button. */}
                <span className="hidden sm:inline">Midpoint</span>
              </Link>
              <div className="ml-auto flex min-w-0 items-center gap-2.5 sm:gap-3">
                <span className="shrink-0 lg:hidden">
                  <ClusterTag />
                </span>
                <WalletButton />
              </div>
            </div>
          </header>
          <main className="mx-auto w-full max-w-5xl flex-1 px-5 py-8 sm:px-8 sm:py-12">{children}</main>
          <footer className="px-5 pb-6 text-xs text-dim sm:px-8">
            Midpoint&apos;s prices and checks are its own calculations. Midpoint is not a broker and gives no investment advice.
          </footer>
        </div>
      </div>
    </Providers>
  );
}
