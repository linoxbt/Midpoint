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
        Deals any wallet can take right now. Open one to see today&apos;s checked price and what you would pay. Deals made for a named buyer
        are not listed; their seller shares the link directly.
      </PageHeader>
      <DealListState
        state={state}
        render={(deals) => (
          <DealList
            deals={deals}
            empty={
              <>
                <p className="font-medium">No open deals right now</p>
                <p className="mt-1 text-sm text-slate">Put your own tokens up for sale and share the link with a buyer.</p>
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
