"use client";

import { useNow } from "@/lib/use-now";

/** While the wallet is open: how long the signed price stays usable, so nobody approves a price the program will refuse. */
export function SigningCountdown({ deadlineMs }: { deadlineMs: number }) {
  const now = useNow();
  if (now === 0) return null;
  const left = Math.max(0, Math.ceil(deadlineMs / 1000 - now));
  return (
    <p role="status" className={`text-sm tabular-nums ${left > 10 ? "text-slate" : "text-warn"}`}>
      {left > 0
        ? `Approve in your wallet within ${left} s. After that the signed price expires and the program refuses it.`
        : "The signed price has expired. If the wallet sends it now the program refuses it and nothing moves; take it again for a fresh price."}
    </p>
  );
}
