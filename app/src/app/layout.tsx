import type { Metadata } from "next";
import { IBM_Plex_Mono, Instrument_Sans } from "next/font/google";
import Link from "next/link";

import { ClusterTag } from "@/components/cluster-tag";
import { Mark } from "@/components/mark";
import { Providers } from "@/components/providers";
import { WalletButton } from "@/components/wallet-button";

import "./globals.css";

const instrument = Instrument_Sans({
  variable: "--font-instrument",
  subsets: ["latin"],
});
const plexMono = IBM_Plex_Mono({
  variable: "--font-plex-mono",
  subsets: ["latin"],
  weight: ["400", "500"],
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
    <html lang="en" className={`${instrument.variable} ${plexMono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">
        <Providers>
          <header className="border-b border-rule bg-surface">
            <nav className="mx-auto flex max-w-6xl items-center gap-4 px-5 py-3 sm:gap-6 sm:px-8">
              <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
                <Mark />
                Midpoint
              </Link>
              <Link href="/new" className="hidden text-sm whitespace-nowrap text-slate hover:text-ink sm:inline">
                New deal
              </Link>
              <Link href="/replay" className="hidden text-sm whitespace-nowrap text-slate hover:text-ink sm:inline">
                Pump Test
              </Link>
              <div className="ml-auto flex items-center gap-3 sm:gap-4">
                <ClusterTag />
                <WalletButton />
              </div>
            </nav>
          </header>
          <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-10 sm:px-8 sm:py-14">{children}</main>
          <footer className="border-t border-rule">
            <div className="mx-auto max-w-6xl px-5 py-5 text-xs leading-relaxed text-slate sm:px-8">
              Reference prices, guard results and savings shown here are Midpoint&apos;s own calculations. Midpoint is not a broker and
              gives no investment advice.
            </div>
          </footer>
        </Providers>
      </body>
    </html>
  );
}
