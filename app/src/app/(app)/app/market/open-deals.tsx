"use client";

import Link from "next/link";

import { DealList, DealListState, RefreshButton } from "@/components/deal-list";
import { PageHeader } from "@/components/page-header";
import { DEALS_ONLY, useOrders } from "@/lib/deals";

export function OpenDeals() {
  const state = useOrders({ scope: "open" }, DEALS_ONLY);
  return (
    <>
      <PageHeader title="Open deals" actions={<RefreshButton state={state} />}>
        Deals anyone can take now.
      </PageHeader>
      <DealListState
        state={state}
        noun="deals"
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
