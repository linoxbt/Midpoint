import type { Metadata } from "next";

import { MyDeals } from "./my-deals";

export const metadata: Metadata = { title: "My deals" };

export default function MyDealsPage() {
  return <MyDeals />;
}
