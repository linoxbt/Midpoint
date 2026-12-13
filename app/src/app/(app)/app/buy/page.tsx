import type { Metadata } from "next";
import { Suspense } from "react";

import { PageHeader } from "@/components/page-header";

import { NewBidForm } from "./new-bid-form";

export const metadata: Metadata = { title: "Buy tokens" };

export default function BuyPage({ searchParams }: PageProps<"/app/buy">) {
  return (
    <>
      <PageHeader title="Buy tokens">Escrow USDC and let holders fill at a checked price.</PageHeader>
      <Suspense fallback={<NewBidForm initialMint="" />}>
        <FormFromParams searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function FormFromParams({ searchParams }: { searchParams: PageProps<"/app/buy">["searchParams"] }) {
  const { mint } = await searchParams;
  return <NewBidForm initialMint={typeof mint === "string" ? mint : ""} />;
}
