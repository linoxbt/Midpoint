/**
 * Per-cluster constants. The program compiles the same values in under its
 * mainnet / devnet / localnet features (programs/midpoint/src/constants.rs).
 */

export const CLUSTERS = ["mainnet-beta", "devnet", "localnet"] as const;
export type Cluster = (typeof CLUSTERS)[number];

/** A cluster the web app can be deployed against. */
export type DeployCluster = Exclude<Cluster, "localnet">;

export interface ClusterInfo {
  readonly cluster: Cluster;
  /** Genesis hash, base58. Bound into every attestation message. */
  readonly genesisHash: string;
  /** Circle USDC mint, base58. */
  readonly usdcMint: string;
  /** Value of the `cluster` query parameter on explorer links, if any. */
  readonly explorerCluster: string | null;
}

/**
 * Localnet / LiteSVM values. The genesis hash is the ASCII bytes of
 * "MIDPOINT_LOCALNET_GENESIS_HASH__", encoded in base58; the USDC mint is a
 * fixed address the test harness creates a 6-decimal mint at.
 */
export const LOCALNET_GENESIS_HASH_ASCII = "MIDPOINT_LOCALNET_GENESIS_HASH__";

export const CLUSTER_INFO: Readonly<Record<Cluster, ClusterInfo>> = {
  "mainnet-beta": {
    cluster: "mainnet-beta",
    genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    explorerCluster: null,
  },
  devnet: {
    cluster: "devnet",
    genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    usdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPgJZJDncDU",
    explorerCluster: "devnet",
  },
  localnet: {
    cluster: "localnet",
    genesisHash: "6ChC3B7mGARZhW7Rt8EkzX1vTGcRk4Hd99cr8hPZLBpS",
    usdcMint: "USDCLoca1netMint111111111111111111111111111",
    explorerCluster: "custom",
  },
};

export function isCluster(value: string): value is Cluster {
  return (CLUSTERS as readonly string[]).includes(value);
}

export function parseCluster(value: string | undefined): Cluster {
  if (value === undefined || !isCluster(value)) {
    throw new Error(
      `Unknown SOLANA_CLUSTER ${JSON.stringify(value)}; expected one of ${CLUSTERS.join(", ")}`,
    );
  }
  return value;
}

export interface ClusterObservation {
  /** Genesis hash reported by the RPC endpoint the app talks to. */
  readonly genesisHash: string;
}

/**
 * Throws unless the RPC endpoint really serves the configured cluster.
 * The app calls this at startup and refuses to start on a mismatch.
 */
export function assertClusterMatches(cluster: Cluster, observed: ClusterObservation): void {
  const expected = CLUSTER_INFO[cluster].genesisHash;
  if (observed.genesisHash !== expected) {
    throw new Error(
      `RPC genesis hash ${observed.genesisHash} does not match SOLANA_CLUSTER=${cluster} (expected ${expected})`,
    );
  }
}
