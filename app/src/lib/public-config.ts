/**
 * Browser-safe configuration. Each variable is read by its literal name so
 * Next.js inlines it at build time; the server's env schema checks the same
 * values (and that the cluster matches SOLANA_CLUSTER) at startup.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO, type ClusterInfo, type DeployCluster } from "@midpoint/core/clusters";

export interface PublicConfig {
  cluster: DeployCluster;
  info: ClusterInfo;
  rpcUrl: string;
  programId: string;
  appUrl: string;
}

export class ConfigError extends Error {}

export function parsePublicConfig(raw: {
  cluster: string | undefined;
  rpcUrl: string | undefined;
  programId: string | undefined;
  appUrl: string | undefined;
}): PublicConfig {
  const missing = Object.entries(raw)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) throw new ConfigError(`missing public configuration: ${missing.join(", ")}`);
  if (raw.cluster !== "devnet" && raw.cluster !== "mainnet-beta") throw new ConfigError("unknown cluster");
  if (!isBase58Pubkey(raw.programId!)) throw new ConfigError("program id is not a base58 address");
  return {
    cluster: raw.cluster,
    info: CLUSTER_INFO[raw.cluster],
    rpcUrl: raw.rpcUrl!,
    programId: raw.programId!,
    appUrl: raw.appUrl!.replace(/\/+$/, ""),
  };
}

let cached: PublicConfig | undefined;

export function publicConfig(): PublicConfig {
  cached ??= parsePublicConfig({
    cluster: process.env.NEXT_PUBLIC_SOLANA_CLUSTER,
    rpcUrl: process.env.NEXT_PUBLIC_RPC_URL,
    programId: process.env.NEXT_PUBLIC_PROGRAM_ID,
    // Unless an explicit URL is set: the host's own URL (next.config.ts copies
    // Render's into NEXT_PUBLIC_APP_URL at build), or Vercel's production domain.
    appUrl:
      process.env.NEXT_PUBLIC_APP_URL ||
      (process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL
        ? `https://${process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL}`
        : undefined),
  });
  return cached;
}

export function explorerUrl(cfg: PublicConfig, kind: "tx" | "address", value: string): string {
  const c = cfg.info.explorerCluster;
  return `https://explorer.solana.com/${kind}/${value}${c ? `?cluster=${c}` : ""}`;
}
