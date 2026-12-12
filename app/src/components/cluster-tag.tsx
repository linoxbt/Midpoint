"use client";

import { usePublicConfig } from "./providers";

/** Says which network the app is on; devnet is made obvious. */
export function ClusterTag() {
  const config = usePublicConfig();
  if (!config) return <span className="text-xs text-fail">Not configured</span>;
  if (config.cluster === "mainnet-beta") return <span className="text-xs text-slate">Mainnet</span>;
  return <span className="rounded-sm bg-warn/15 px-1.5 py-0.5 text-xs font-medium text-warn">Devnet</span>;
}
