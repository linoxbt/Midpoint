import Link from "next/link";

import { SettlementSlip } from "@/components/settlement-slip";

const STEPS = [
  {
    title: "The seller escrows the tokens",
    body: "Tokens move into a vault only the program controls, with the discount and the least USDC the seller will accept. The seller can cancel and take them back at any time before a buyer settles.",
  },
  {
    title: "A reference price is signed",
    body: "When a buyer takes the deal, Midpoint builds a price from the last thirty minutes of CoinGecko pool candles and signs it only if the market checks pass.",
  },
  {
    title: "The trade settles in one transaction",
    body: "The program verifies the signature on-chain, computes the payment, and swaps USDC for tokens only if the seller's minimum and the buyer's maximum both hold. Otherwise nothing moves.",
  },
] as const;

const CHECKS = [
  [
    "Enough liquidity",
    "Pools under $10,000 in reserves or younger than thirty minutes are not used, and the pools that remain must hold at least $50,000 together.",
  ],
  [
    "No single pool spiking",
    "A pool whose current price is more than 8% from its own recent average is set aside, and the deal is refused if that covers half the liquidity.",
  ],
  ["Pools agree", "With two or more pools, their averages must sit within 15% of each other."],
  ["A token the program accepts", "No mint or freeze authority, at most 12 decimals, and no Token-2022 extension beyond metadata."],
] as const;

export default function Home() {
  return (
    <div className="space-y-20">
      <section className="space-y-12">
        <div>
          <h1 className="max-w-3xl text-4xl leading-[1.08] font-semibold tracking-tight text-balance sm:text-[3.5rem]">
            Trade a block of a thin token at a price both sides can check.
          </h1>
          <p className="mt-5 max-w-2xl text-lg leading-relaxed text-slate">
            Selling a large position into a thin DEX pool moves the price against you. Midpoint settles the whole block at a signed,
            manipulation-checked reference price instead, in one Solana transaction.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-5">
            <Link href="/new" className="rounded-md bg-ink px-5 py-2.5 text-sm font-medium text-paper hover:opacity-90">
              Create a deal
            </Link>
            <a href="#checks" className="text-sm text-slate underline-offset-4 hover:text-ink hover:underline">
              What the price check refuses
            </a>
          </div>
        </div>
        <div className="max-w-4xl">
          <SettlementSlip
            seller={{
              heading: "Seller gives",
              primary: "25,000,000 TOKEN",
              rows: [
                { label: "Discount", value: "3%" },
                { label: "Accepts at least", value: "$38,000" },
              ],
            }}
            midpoint={{
              label: "Reference price",
              value: "$0.001652",
              detail: "Signed for 3 minutes",
            }}
            buyer={{
              heading: "Buyer pays",
              primary: "$40,061.00",
              rows: [
                { label: "Pays at most", value: "$40,460" },
                { label: "Settles", value: "Atomically" },
              ],
            }}
            caption="An example deal. The numbers are illustrative, not market data."
          />
        </div>
      </section>

      <section aria-labelledby="how" className="max-w-4xl">
        <h2 id="how" className="text-2xl font-semibold tracking-tight">
          How a deal settles
        </h2>
        <ol className="mt-6 divide-y divide-rule border-y border-rule">
          {STEPS.map((step, i) => (
            <li key={step.title} className="grid gap-2 py-5 sm:grid-cols-[3rem_14rem_1fr] sm:gap-6">
              <span className="text-sm text-slate">Step {i + 1}</span>
              <h3 className="font-medium">{step.title}</h3>
              <p className="max-w-prose text-slate">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section id="checks" aria-labelledby="checks-h" className="max-w-4xl scroll-mt-24">
        <h2 id="checks-h" className="text-2xl font-semibold tracking-tight">
          What the price check refuses
        </h2>
        <p className="mt-3 max-w-prose text-slate">
          Every deal is priced from the same checks, and the full report is shown before anyone signs.{" "}
          <Link href="/replay" className="text-ink underline underline-offset-4">
            See them refuse a real price spike
          </Link>
          .
        </p>
        <dl className="mt-6 grid gap-x-10 gap-y-6 sm:grid-cols-2">
          {CHECKS.map(([title, body]) => (
            <div key={title} className="border-l-2 border-pass pl-4">
              <dt className="font-medium">{title}</dt>
              <dd className="mt-1 text-sm leading-relaxed text-slate">{body}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
