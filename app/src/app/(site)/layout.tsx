import Link from "next/link";

import { Mark } from "@/components/mark";
import { Arrow } from "@/components/site/arrow";
import { INTRO_SCRIPT, Preloader } from "@/components/site/preloader";

/** The public site: the landing page and the Pump Test. The app lives under /app. */
export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {/* Before first paint: marks the page as scripted (reveals start hidden) and decides whether the curtain plays. */}
      <script dangerouslySetInnerHTML={{ __html: INTRO_SCRIPT }} />
      <Preloader />
      <header className="fixed inset-x-0 top-0 z-40 before:pointer-events-none before:absolute before:inset-0 before:-bottom-6 before:bg-linear-to-b before:from-paper/85 before:via-paper/40 before:to-transparent">
        <div className="relative mx-auto flex max-w-[1440px] justify-between sm:grid sm:grid-cols-[1fr_auto_1fr] items-center gap-3 px-5 py-4 sm:px-8">
          <Link href="/" className="flex items-center gap-2 justify-self-start text-[15px] font-medium tracking-tight">
            <Mark />
            Midpoint
          </Link>
          <nav
            aria-label="Site"
            className="flex items-center gap-1 rounded-full bg-ink/45 px-2 py-1.5 text-[13px] text-surface backdrop-blur-xl backdrop-saturate-150 max-sm:hidden"
          >
            <Link href="/#how" className="rounded-full px-3.5 py-1.5 transition-colors hover:bg-surface/15">
              How it settles
            </Link>
            <Link href="/#checks" className="rounded-full px-3.5 py-1.5 transition-colors hover:bg-surface/15">
              The checks
            </Link>
            <Link href="/replay" className="rounded-full px-3.5 py-1.5 transition-colors hover:bg-surface/15">
              Pump Test
            </Link>
          </nav>
          <Link href="/app" className="btn-arrow h-10 justify-self-end text-[13px]">
            Launch app
            <span className="disc size-7">
              <Arrow className="size-3" />
            </span>
          </Link>
        </div>
      </header>
      <main className="relative z-10 flex-1">{children}</main>
      <footer className="relative z-10 overflow-hidden bg-ink text-surface">
        <div className="mx-auto max-w-[1440px] px-5 pt-20 pb-8 sm:px-8">
          <div className="grid gap-12 sm:grid-cols-12">
            <div className="sm:col-span-5">
              <p className="label text-surface/55">Midpoint</p>
              <p className="mt-5 max-w-sm text-2xl leading-snug font-medium tracking-[-0.03em]">
                Large OTC trades in thin Solana tokens, settled at one checked price.
              </p>
            </div>
            <nav aria-label="Footer" className="grid grid-cols-2 gap-8 text-sm sm:col-span-4 sm:col-start-7">
              <div className="space-y-3">
                <p className="label text-surface/55">Product</p>
                <Link href="/app" className="block text-surface/80 hover:text-surface">
                  Launch app
                </Link>
                <Link href="/replay" className="block text-surface/80 hover:text-surface">
                  Pump Test
                </Link>
                <Link href="/#checks" className="block text-surface/80 hover:text-surface">
                  The checks
                </Link>
              </div>
              <div className="space-y-3">
                <p className="label text-surface/55">Source</p>
                <a href="https://github.com/linoxbt/midpoint" className="block text-surface/80 hover:text-surface">
                  GitHub
                </a>
                <a href="https://www.coingecko.com/en/api" className="block text-surface/80 hover:text-surface">
                  Powered by Coingecko API
                </a>
              </div>
            </nav>
          </div>
          <p
            aria-hidden
            className="mt-24 text-[clamp(4.5rem,19vw,17rem)] leading-[0.8] font-medium tracking-[-0.06em] text-surface/[0.07] select-none"
          >
            Midpoint
          </p>
          <div className="mt-8 flex flex-col gap-3 border-t border-surface/10 pt-6 text-xs leading-relaxed text-surface/55 sm:flex-row sm:justify-between">
            <p>Live on Solana devnet.</p>
            <p className="max-w-xl sm:text-right">
              Reference prices, guard results and savings shown here are Midpoint&apos;s own calculations. Midpoint is not a broker and
              gives no investment advice.
            </p>
          </div>
        </div>
      </footer>
    </>
  );
}
