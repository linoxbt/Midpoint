import type { Metadata } from "next";
import { Suspense } from "react";

import { FaucetCard } from "@/components/faucet-card";
import { PageHeader } from "@/components/page-header";

import { NewDealForm } from "./new-deal-form";

export const metadata: Metadata = { title: "Sell tokens" };

export default function SellPage({ searchParams }: PageProps<"/app/sell">) {
  return (
    <>
      <PageHeader title="Sell tokens">Escrow tokens at a discount to a checked price.</PageHeader>
      <FaucetCard className="mb-8" />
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
