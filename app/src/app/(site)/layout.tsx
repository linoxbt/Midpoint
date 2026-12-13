import Link from "next/link";

import { Mark } from "@/components/mark";

/** The public site: the landing page and the Pump Test. The app lives under /app. */
export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <header className="sticky top-0 z-30 border-b border-rule/60 bg-paper/80 backdrop-blur-xl backdrop-saturate-150">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-5 py-3 sm:px-8">
          <Link href="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
            <Mark />
            Midpoint
          </Link>
          <nav aria-label="Site" className="ml-auto flex items-center gap-1 sm:gap-2">
            <Link href="/replay" className="rounded-full px-3 py-2 text-sm text-slate transition-colors hover:text-ink">
              Pump Test
            </Link>
            <Link href="/app" className="btn-primary h-9 px-4 text-sm">
              Launch app
            </Link>
          </nav>
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-10 sm:px-8 sm:py-14">{children}</main>
      <footer className="border-t border-rule">
        <div className="mx-auto flex max-w-6xl flex-col gap-3 px-5 py-8 text-xs leading-relaxed text-dim sm:flex-row sm:items-center sm:justify-between sm:px-8">
          <p className="flex items-center gap-2 text-slate">
            <Mark />
            Midpoint
          </p>
          <p className="max-w-xl sm:text-right">
            Reference prices, guard results and savings shown here are Midpoint&apos;s own calculations. Midpoint is not a broker and gives
            no investment advice.
          </p>
        </div>
      </footer>
    </>
  );
}
