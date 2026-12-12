const STEPS = [
  {
    title: "Seller escrows",
    body: "Tokens go into a program-owned vault with a minimum USDC proceeds the seller will accept.",
  },
  {
    title: "Price is verified",
    body: "A signer builds a reference price from CoinGecko pool candles and refuses when pools disagree, liquidity is thin or a pool spikes.",
  },
  {
    title: "Buyer settles atomically",
    body: "One transaction verifies the signed price on-chain and swaps USDC for tokens only if both sides' limits hold.",
  },
] as const;

export default function Home() {
  return (
    <div className="space-y-16">
      <section className="space-y-6">
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight sm:text-5xl">
          Settle large OTC trades in thin tokens at a price both sides can verify.
        </h1>
        <p className="max-w-2xl text-lg text-muted">
          Midpoint escrows the tokens, checks the reference price against manipulation, and settles in one
          atomic Solana transaction. No order book, no slippage, no trust in the counterparty.
        </p>
        <div className="flex flex-wrap gap-3">
          <span
            aria-disabled="true"
            className="cursor-not-allowed rounded-md bg-foreground/80 px-4 py-2 text-sm font-medium text-background"
            title="Deal creation opens in a later phase"
          >
            Create a deal (coming soon)
          </span>
          <span
            aria-disabled="true"
            className="cursor-not-allowed rounded-md border border-border px-4 py-2 text-sm font-medium text-muted"
            title="The Pump Test replay opens in a later phase"
          >
            Pump Test replay (coming soon)
          </span>
        </div>
      </section>

      <section aria-labelledby="how-it-works" className="space-y-6">
        <h2 id="how-it-works" className="text-sm font-semibold uppercase tracking-wider text-muted">
          How it works
        </h2>
        <ol className="grid gap-4 sm:grid-cols-3">
          {STEPS.map((step, index) => (
            <li key={step.title} className="rounded-lg border border-border p-5">
              <p className="font-mono text-xs text-muted">{String(index + 1).padStart(2, "0")}</p>
              <h3 className="mt-2 font-medium">{step.title}</h3>
              <p className="mt-2 text-sm text-muted">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
