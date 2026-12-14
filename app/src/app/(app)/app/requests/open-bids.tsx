"use client";

import Link from "next/link";

import { DealList, DealListState, RefreshButton } from "@/components/deal-list";
import { PageHeader } from "@/components/page-header";
import { BIDS_ONLY, useOrders } from "@/lib/deals";

export function OpenBids() {
  const state = useOrders({ scope: "open" }, BIDS_ONLY);
  return (
    <>
      <PageHeader title="Buy requests" actions={<RefreshButton state={state} />}>
        USDC waiting for sellers. Fill one to sell into it.
      </PageHeader>
      <DealListState
        state={state}
        noun="buy requests"
        render={(deals) => (
          <DealList
            deals={deals}
            empty={
              <>
                <p className="font-medium">No buy requests right now</p>

                <Link href="/app/buy" className="btn-primary mt-5 h-10 px-5 text-sm">
                  Buy tokens
                </Link>
              </>
            }
          />
        )}
      />
    </>
  );
}
