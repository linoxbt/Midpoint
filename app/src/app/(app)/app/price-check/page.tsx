import type { Metadata } from "next";

import { PriceCheck } from "./price-check";

export const metadata: Metadata = { title: "Price check" };

export default function PriceCheckPage() {
  return <PriceCheck />;
}
