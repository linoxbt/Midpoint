import type { Metadata } from "next";
import { Geist_Mono, Mona_Sans } from "next/font/google";

import { Providers } from "@/components/providers";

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
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
