import type { Metadata } from "next";
import { Geist_Mono, Mona_Sans } from "next/font/google";
import Link from "next/link";
import { Suspense } from "react";

import { ClusterTag } from "@/components/cluster-tag";
import { Mark } from "@/components/mark";
import { Providers } from "@/components/providers";
import { MenuButtonShell, SiteNav } from "@/components/site-nav";
import { WalletButton } from "@/components/wallet-button";

import "./globals.css";

const mona = Mona_Sans({
  variable: "--font-mona",
  subsets: ["latin"],
  axes: ["wdth"],
});
const mono = Geist_Mono({
  variable: "--font-mono-face",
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
    <html lang="en" className={`${mona.variable} ${mono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col overflow-x-clip">
        <Providers>
          <header className="sticky top-0 z-30 border-b border-rule/60 bg-paper/80 backdrop-blur-xl backdrop-saturate-150">
            <div className="mx-auto flex max-w-6xl items-center gap-3 px-5 py-3 sm:px-8">
              <Suspense fallback={<MenuButtonShell />}>
                <SiteNav />
              </Suspense>
              <Link href="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
                <Mark />
                Midpoint
              </Link>
              <div className="ml-auto flex items-center gap-2.5 sm:gap-3">
                <ClusterTag />
                <WalletButton />
              </div>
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
                Reference prices, guard results and savings shown here are Midpoint&apos;s own calculations. Midpoint is not a broker and
                gives no investment advice.
              </p>
            </div>
          </footer>
        </Providers>
      </body>
    </html>
  );
}
