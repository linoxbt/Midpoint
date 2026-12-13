"use client";

import { usePublicConfig } from "./providers";

/** Says which network the app is on; devnet is made obvious. */
export function ClusterTag() {
  const config = usePublicConfig();
  if (!config) return <span className="text-xs text-fail">Not configured</span>;
  const devnet = config.cluster !== "mainnet-beta";
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] ${
        devnet ? "border-warn/30 bg-warn/10 text-warn" : "border-pass/30 bg-pass/10 text-pass"
      }`}
    >
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {devnet ? "Devnet" : "Mainnet"}
    </span>
  );
}
