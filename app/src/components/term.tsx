import type { ReactNode } from "react";

/** One row of a deal's or buy request's terms list. */
export function Term({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b border-rule py-1.5">
      <dt className="text-slate">{label}</dt>
      <dd className="text-right">{value}</dd>
    </div>
  );
}
