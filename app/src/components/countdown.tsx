"use client";

import { remaining, utc } from "@/lib/order-format";
import { useNow } from "@/lib/use-now";

/** "4h 5m left", ticking on its own so the page around it does not re-render every second. */
export function Countdown({ to }: { to: bigint | number }) {
  const now = useNow();
  return <span suppressHydrationWarning>{now === 0 ? utc(to) : remaining(Number(to) - now)}</span>;
}
