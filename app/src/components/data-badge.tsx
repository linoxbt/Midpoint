/**
 * Every view of market data carries exactly one provenance badge, so test
 * data is never presented as market data (spec: "Never unlabelled").
 */
export type DataProvenance = "live" | "historical-replay" | "simulated";

const BADGES: Record<DataProvenance, { label: string; className: string; title: string }> = {
  live: {
    label: "LIVE",
    className: "border-live text-live",
    title: "Current CoinGecko on-chain data",
  },
  "historical-replay": {
    label: "HISTORICAL REPLAY",
    className: "border-replay text-replay",
    title: "Real CoinGecko data from a past time",
  },
  simulated: {
    label: "SIMULATED TEST DATA",
    className: "border-simulated text-simulated",
    title: "Devnet: prices come from a recorded mainnet market, not from this token",
  },
};

export function DataBadge({ provenance }: { provenance: DataProvenance }) {
  const badge = BADGES[provenance];
  return (
    <span
      title={badge.title}
      className={`inline-flex items-center gap-1.5 rounded-sm border px-1.5 py-px text-[11px] font-semibold tracking-wide ${badge.className}`}
    >
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {badge.label}
    </span>
  );
}

export function provenanceOf(body: { simulated: boolean }): DataProvenance {
  return body.simulated ? "simulated" : "live";
}
