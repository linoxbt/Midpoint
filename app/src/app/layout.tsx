import type { Metadata } from "next";
import { Martian_Mono, Mona_Sans } from "next/font/google";
import Link from "next/link";

import { ClusterTag } from "@/components/cluster-tag";
import { Mark } from "@/components/mark";
import { Providers } from "@/components/providers";
import { WalletButton } from "@/components/wallet-button";

import "./globals.css";

const mona = Mona_Sans({
  variable: "--font-mona",
  subsets: ["latin"],
  axes: ["wdth"],
});
const martian = Martian_Mono({
  variable: "--font-martian",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    default: "Midpoint: OTC settlement at a verified price",
    template: "%s · Midpoint",
  },
  description:
    "Settle a large OTC trade in a thin Solana token at a signed, manipulation-checked reference price, in one atomic transaction.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${mona.variable} ${martian.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col overflow-x-clip">
        <Providers>
          <header className="sticky top-0 z-30 border-b border-rule bg-paper/75 backdrop-blur-md">
            <nav className="mx-auto flex max-w-6xl items-center gap-4 px-5 py-3 sm:gap-7 sm:px-8">
              <Link href="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
                <Mark />
                Midpoint
              </Link>
              <Link href="/new" className="hidden text-sm whitespace-nowrap text-slate hover:text-ink sm:inline">
                New deal
              </Link>
              <Link href="/replay" className="hidden text-sm whitespace-nowrap text-slate hover:text-ink sm:inline">
                Pump Test
              </Link>
              <Link href="/#checks" className="hidden text-sm whitespace-nowrap text-slate hover:text-ink md:inline">
                Price checks
              </Link>
              <div className="ml-auto flex items-center gap-3 sm:gap-4">
                <ClusterTag />
                <WalletButton />
              </div>
            </nav>
          </header>
          <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-10 sm:px-8 sm:py-14">{children}</main>
          <footer className="relative overflow-hidden border-t border-rule">
            <div className="mx-auto grid max-w-6xl gap-8 px-5 pt-10 pb-6 sm:grid-cols-[1fr_auto] sm:px-8">
              <div className="max-w-md space-y-3">
                <p className="flex items-center gap-2 font-semibold">
                  <Mark />
                  Midpoint
                </p>
                <p className="text-sm leading-relaxed text-slate">
                  Block trades in thin Solana tokens, settled at a signed, manipulation-checked reference price in one transaction.
                </p>
              </div>
              <ul className="grid grid-cols-2 gap-x-10 gap-y-2 text-sm text-slate">
                <li>
                  <Link href="/new" className="hover:text-ink">
                    New deal
                  </Link>
                </li>
                <li>
                  <Link href="/replay" className="hover:text-ink">
                    Pump Test
                  </Link>
                </li>
                <li>
                  <Link href="/#how" className="hover:text-ink">
                    How it settles
                  </Link>
                </li>
                <li>
                  <Link href="/#checks" className="hover:text-ink">
                    Price checks
                  </Link>
                </li>
              </ul>
            </div>
            <p
              aria-hidden
              className="pointer-events-none mx-auto max-w-6xl px-5 text-[clamp(4rem,16vw,12rem)] leading-[0.8] font-bold tracking-tighter text-ink/[0.04] select-none sm:px-8"
            >
              Midpoint
            </p>
            <div className="mx-auto max-w-6xl px-5 py-5 text-xs leading-relaxed text-dim sm:px-8">
              Reference prices, guard results and savings shown here are Midpoint&apos;s own calculations. Midpoint is not a broker and
              gives no investment advice.
            </div>
          </footer>
        </Providers>
      </body>
    </html>
  );
}
