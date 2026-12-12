import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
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
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">
        <header className="border-b border-border">
          <nav className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
            <Link href="/" className="font-semibold tracking-tight">
              Midpoint
            </Link>
            <span className="text-xs text-muted">Solana · USDC settlement</span>
          </nav>
        </header>
        <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-12">{children}</main>
        <footer className="border-t border-border">
          <div className="mx-auto max-w-5xl px-6 py-4 text-xs text-muted">
            Reference prices, guard results and savings are Midpoint&apos;s own calculations.
          </div>
        </footer>
      </body>
    </html>
  );
}
