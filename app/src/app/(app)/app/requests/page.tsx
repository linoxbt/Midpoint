import type { Metadata } from "next";

import { OpenBids } from "./open-bids";

export const metadata: Metadata = { title: "Buy requests" };

export default function RequestsPage() {
  return <OpenBids />;
}
