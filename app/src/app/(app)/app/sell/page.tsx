import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/page-header";

import { NewDealForm } from "./new-deal-form";

export const metadata: Metadata = { title: "Sell tokens" };

export default function SellPage({ searchParams }: PageProps<"/app/sell">) {
  return (
    <>
      <PageHeader title="Sell tokens">
        Paste the token you want to sell. Midpoint checks the token and its market, then you set the discount and the least USDC you will
        accept. Your tokens stay in escrow until a buyer settles or you cancel.
      </PageHeader>
      <Suspense fallback={<NewDealForm initialMint="" />}>
        <FormFromParams searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function FormFromParams({ searchParams }: { searchParams: PageProps<"/app/sell">["searchParams"] }) {
  const { mint } = await searchParams;
  return <NewDealForm initialMint={typeof mint === "string" ? mint : ""} />;
}
