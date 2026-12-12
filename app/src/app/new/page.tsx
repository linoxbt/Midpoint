import type { Metadata } from "next";

import { NewDealForm } from "./new-deal-form";

export const metadata: Metadata = { title: "New deal" };

export default function NewDealPage() {
  return (
    <div className="space-y-8">
      <header className="max-w-2xl">
        <h1 className="text-3xl font-semibold tracking-tight">Create a deal</h1>
        <p className="mt-3 text-slate">
          Paste the token you want to sell. Midpoint checks the token and its market, then you set the discount and the least USDC you will
          accept. Your tokens stay in escrow until a buyer settles or you cancel.
        </p>
      </header>
      <NewDealForm />
    </div>
  );
}
