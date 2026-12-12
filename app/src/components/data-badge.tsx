/**
 * Every view of market data carries exactly one provenance badge, so test
 * data is never presented as market data.
 */
export type DataProvenance = "live" | "historical-replay" | "simulated";

const BADGES: Record<DataProvenance, { label: string; className: string }> = {
  live: { label: "LIVE", className: "border-live/40 bg-live/10 text-live" },
  "historical-replay": {
    label: "HISTORICAL REPLAY",
    className: "border-replay/40 bg-replay/10 text-replay",
  },
  simulated: {
    label: "SIMULATED TEST DATA",
    className: "border-simulated/40 bg-simulated/10 text-simulated",
  },
};

export function DataBadge({ provenance }: { provenance: DataProvenance }) {
  const badge = BADGES[provenance];
  return (
    <span
      className={`inline-flex items-center rounded border px-2 py-0.5 font-mono text-[11px] font-semibold tracking-wide ${badge.className}`}
    >
      {badge.label}
    </span>
  );
}
