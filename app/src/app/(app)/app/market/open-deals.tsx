"use client";

import Link from "next/link";

import { DealList, DealListState, RefreshButton } from "@/components/deal-list";
import { PageHeader } from "@/components/page-header";
import { useDeals } from "@/lib/deals";

export function OpenDeals() {
  const state = useDeals({ scope: "open" });
  return (
    <>
      <PageHeader title="Open deals" actions={<RefreshButton state={state} />}>
        Deals anyone can take now.
      </PageHeader>
      <DealListState
        state={state}
        render={(deals) => (
          <DealList
            deals={deals}
            empty={
              <>
                <p className="font-medium">No open deals right now</p>

                <Link href="/app/sell" className="btn-primary mt-5 h-10 px-5 text-sm">
                  Sell tokens
                </Link>
              </>
            }
          />
        )}
      />
    </>
  );
}
