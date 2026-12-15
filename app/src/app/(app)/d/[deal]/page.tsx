import type { Metadata } from "next";
import { Suspense } from "react";

import { DealView } from "./deal-view";

// The address decides what is shown (a deal or a buy request); the view sets the title once it knows.
export const metadata: Metadata = { title: "Deal or buy request" };

export default function DealPage({ params }: PageProps<"/d/[deal]">) {
  return (
    <Suspense fallback={<p className="text-slate">Loading the deal…</p>}>
      <DealFromParams params={params} />
    </Suspense>
  );
}

async function DealFromParams({ params }: { params: PageProps<"/d/[deal]">["params"] }) {
  const { deal } = await params;
  return <DealView address={deal} />;
}
