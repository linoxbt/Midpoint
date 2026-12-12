/**
 * Checks the hard-coded cluster constants against the live clusters: each
 * genesis hash, and that each USDC mint exists, is owned by SPL Token and has
 * 6 decimals. The Rust/TypeScript mirror test only proves the two copies agree;
 * this proves they are right (a mistyped devnet USDC mint once passed the mirror).
 *
 *   pnpm --filter @midpoint/scripts check-clusters
 */
import { Connection, PublicKey } from "@solana/web3.js";

import { CLUSTER_INFO, type DeployCluster } from "@midpoint/core/clusters";
import { USDC_DECIMALS } from "@midpoint/core/onchain";
import { parseMint, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { main, PUBLIC_RPC } from "./lib";

async function withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw new Error(`${what}: ${last instanceof Error ? last.message : String(last)}`);
}

main(async () => {
  const failures: string[] = [];
  for (const cluster of ["devnet", "mainnet-beta"] as DeployCluster[]) {
    const info = CLUSTER_INFO[cluster];
    const connection = new Connection(PUBLIC_RPC[cluster], "confirmed");
    const genesis = await withRetry(`${cluster} genesis`, () => connection.getGenesisHash());
    if (genesis !== info.genesisHash) failures.push(`${cluster}: genesis hash is ${genesis}, constant says ${info.genesisHash}`);

    const usdc = await withRetry(`${cluster} USDC`, () => connection.getAccountInfo(new PublicKey(info.usdcMint)));
    if (!usdc) failures.push(`${cluster}: no account at USDC mint ${info.usdcMint}`);
    else if (usdc.owner.toBase58() !== SPL_TOKEN_PROGRAM_ID) failures.push(`${cluster}: USDC mint is not owned by SPL Token`);
    else {
      const decimals = parseMint(SPL_TOKEN_PROGRAM_ID, usdc.data).decimals;
      if (decimals !== USDC_DECIMALS) failures.push(`${cluster}: USDC mint has ${decimals} decimals`);
    }
    console.log(`${cluster}: checked genesis ${info.genesisHash} and USDC ${info.usdcMint}`);
  }
  if (failures.length > 0) throw new Error(`cluster constants are wrong:\n  ${failures.join("\n  ")}`);
  console.log("cluster constants match the live clusters");
});
