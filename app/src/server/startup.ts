import "server-only";

import { CLUSTER_INFO, assertClusterMatches } from "@midpoint/core/clusters";
import { USDC_DECIMALS } from "@midpoint/core/onchain";
import { getServerEnv } from "./env";
import { getAccountInfo, getGenesisHash } from "./rpc";

/** SPL Token program: owner of the USDC mint on every cluster. */
const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
/** Byte offset of `decimals` in an SPL Token mint account. */
const MINT_DECIMALS_OFFSET = 44;

/**
 * Refuses to serve against the wrong cluster. Checks that:
 * 1. every environment variable is present and valid (ATTESTER_MODE=fixture is refused on mainnet);
 * 2. RPC_URL serves the genesis hash of SOLANA_CLUSTER;
 * 3. the cluster's USDC mint exists there, owned by SPL Token, with 6 decimals;
 * 4. NEXT_PUBLIC_PROGRAM_ID is a deployed, executable program there.
 */
export async function runStartupChecks(): Promise<void> {
  const env = getServerEnv();
  const cluster = CLUSTER_INFO[env.SOLANA_CLUSTER];

  assertClusterMatches(env.SOLANA_CLUSTER, { genesisHash: await getGenesisHash(env.RPC_URL) });

  const usdc = await getAccountInfo(env.RPC_URL, cluster.usdcMint);
  if (!usdc || usdc.owner !== SPL_TOKEN_PROGRAM_ID) {
    throw new Error(`USDC mint ${cluster.usdcMint} is missing or not an SPL Token mint on ${cluster.cluster}`);
  }
  const decimals = Buffer.from(usdc.data[0], "base64")[MINT_DECIMALS_OFFSET];
  if (decimals !== USDC_DECIMALS) {
    throw new Error(`USDC mint ${cluster.usdcMint} has ${decimals} decimals, expected ${USDC_DECIMALS}`);
  }

  const program = await getAccountInfo(env.RPC_URL, env.NEXT_PUBLIC_PROGRAM_ID);
  if (!program?.executable) {
    throw new Error(`Program ${env.NEXT_PUBLIC_PROGRAM_ID} is not deployed on ${cluster.cluster}`);
  }
}

/**
 * Production fails closed: the process exits rather than serve attestations
 * against the wrong cluster. Development only warns, so the UI can be worked
 * on before every key exists.
 */
export async function enforceStartupChecks(): Promise<void> {
  try {
    await runStartupChecks();
    console.info("[midpoint] startup checks passed");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.env.NODE_ENV === "production") {
      console.error(`[midpoint] refusing to start: ${message}`);
      process.exit(1);
    }
    console.warn(`[midpoint] startup checks failed (development, continuing): ${message}`);
  }
}
