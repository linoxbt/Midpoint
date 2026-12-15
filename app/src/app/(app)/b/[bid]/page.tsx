import type { Metadata } from "next";
import { Suspense } from "react";

import { DealView } from "../../d/[deal]/deal-view";

// The address decides what is shown (a deal or a buy request); the view sets the title once it knows.
export const metadata: Metadata = { title: "Buy request or deal" };

/** Buy-request links. The deal page reads the account and shows a request for a Bid. */
export default function BidPage({ params }: PageProps<"/b/[bid]">) {
  return (
    <Suspense fallback={<p className="text-slate">Loading the request…</p>}>
      <BidFromParams params={params} />
    </Suspense>
  );
}

async function BidFromParams({ params }: { params: PageProps<"/b/[bid]">["params"] }) {
  const { bid } = await params;
  return <DealView address={bid} kind="bid" />;
}
