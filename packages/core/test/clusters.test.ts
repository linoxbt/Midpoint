import { describe, expect, it } from "vitest";
import {
  CLUSTER_INFO,
  CLUSTERS,
  LOCALNET_GENESIS_HASH_ASCII,
  assertClusterMatches,
  parseCluster,
} from "../src/clusters";
import { base58Decode } from "../src/base58";

describe("cluster table", () => {
  it("holds 32-byte genesis hashes and mint addresses for every cluster", () => {
    for (const cluster of CLUSTERS) {
      const info = CLUSTER_INFO[cluster];
      expect(info.cluster).toBe(cluster);
      expect(base58Decode(info.genesisHash)).toHaveLength(32);
      expect(base58Decode(info.usdcMint)).toHaveLength(32);
    }
  });

  it("encodes the localnet genesis hash from its fixed ASCII value", () => {
    const bytes = base58Decode(CLUSTER_INFO.localnet.genesisHash);
    expect(new TextDecoder().decode(bytes)).toBe(LOCALNET_GENESIS_HASH_ASCII);
  });

  it("uses the Circle USDC mints", () => {
    expect(CLUSTER_INFO["mainnet-beta"].usdcMint).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    expect(CLUSTER_INFO.devnet.usdcMint).toBe("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPgJZJDncDU");
  });
});

describe("parseCluster", () => {
  it("accepts known clusters", () => {
    expect(parseCluster("devnet")).toBe("devnet");
    expect(parseCluster("mainnet-beta")).toBe("mainnet-beta");
  });

  it("rejects anything else", () => {
    expect(() => parseCluster(undefined)).toThrow(/Unknown SOLANA_CLUSTER/);
    expect(() => parseCluster("mainnet")).toThrow(/Unknown SOLANA_CLUSTER/);
  });
});

describe("assertClusterMatches", () => {
  it("passes when the RPC serves the configured cluster", () => {
    expect(() =>
      assertClusterMatches("devnet", { genesisHash: CLUSTER_INFO.devnet.genesisHash }),
    ).not.toThrow();
  });

  it("refuses a devnet RPC configured as mainnet", () => {
    expect(() =>
      assertClusterMatches("mainnet-beta", { genesisHash: CLUSTER_INFO.devnet.genesisHash }),
    ).toThrow(/does not match SOLANA_CLUSTER=mainnet-beta/);
  });
});
