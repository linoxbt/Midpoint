import type { Metadata } from "next";

import { OpenDeals } from "./open-deals";

export const metadata: Metadata = { title: "Open deals" };

export default function MarketPage() {
  return <OpenDeals />;
}
