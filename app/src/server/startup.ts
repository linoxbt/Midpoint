import "server-only";

import { CLUSTER_INFO, assertClusterMatches } from "@midpoint/core/clusters";
import { USDC_DECIMALS } from "@midpoint/core/onchain";
import { configPda } from "@midpoint/core/pda";
import { activeAttester, checkMintRules, decodeConfig, parseMint, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { getServerContext } from "./context";

/**
 * Refuses to serve against the wrong cluster or with the wrong key. Checks that:
 * 1. every environment variable is present and valid (ATTESTER_MODE=fixture is refused on mainnet);
 * 2. RPC_URL serves the genesis hash of SOLANA_CLUSTER;
 * 3. the cluster's USDC mint exists there, owned by SPL Token, with 6 decimals;
 * 4. NEXT_PUBLIC_PROGRAM_ID is a deployed, executable program there;
 * 5. the program config exists, names this server's key as the active (or scheduled) attester and the cluster's USDC;
 * 6. the attestation log is reachable and migrated (when DATABASE_URL is set);
 * 7. the rate-limit store answers (its tables exist, when it is Postgres).
 * Returns notes for the startup report.
 */
export async function runStartupChecks(): Promise<string[]> {
  const ctx = getServerContext();
  const { env, rpc } = ctx;
  const cluster = CLUSTER_INFO[env.SOLANA_CLUSTER];

  assertClusterMatches(env.SOLANA_CLUSTER, { genesisHash: await rpc.getGenesisHash() });

  const usdc = await rpc.getAccountInfo(cluster.usdcMint);
  if (!usdc || usdc.owner !== SPL_TOKEN_PROGRAM_ID) {
    throw new Error(`USDC mint ${cluster.usdcMint} is missing or not an SPL Token mint on ${cluster.cluster}`);
  }
  const decimals = parseMint(usdc.owner, usdc.data).decimals;
  if (decimals !== USDC_DECIMALS) {
    throw new Error(`USDC mint ${cluster.usdcMint} has ${decimals} decimals, expected ${USDC_DECIMALS}`);
  }
  // Selling USDC is refused by the token rules; a cheap self-test that they are wired to this cluster.
  if (checkMintRules(cluster.usdcMint, usdc, { usdcMint: cluster.usdcMint, token2022Enabled: false }).ok) {
    throw new Error("token rules accepted the USDC mint as a sellable token");
  }

  const program = await rpc.getAccountInfo(env.NEXT_PUBLIC_PROGRAM_ID);
  if (!program?.executable) {
    throw new Error(`Program ${env.NEXT_PUBLIC_PROGRAM_ID} is not deployed on ${cluster.cluster}`);
  }

  const [configAddress] = configPda(env.NEXT_PUBLIC_PROGRAM_ID);
  const configAccount = await rpc.getAccountInfo(configAddress);
  if (!configAccount || configAccount.owner !== env.NEXT_PUBLIC_PROGRAM_ID) {
    throw new Error(`program config ${configAddress} is not initialized (run scripts/init-config.ts)`);
  }
  const config = decodeConfig(configAccount.data);
  const nowSecs = Math.floor(Date.now() / 1000);
  const active = activeAttester(config, nowSecs);
  const rotation =
    config.pendingAttester !== null && active !== config.pendingAttester
      ? `attester rotation to ${config.pendingAttester} activates at ${new Date(Number(config.attesterActivatesAt) * 1000).toISOString()}`
      : null;
  if (active !== ctx.signer.publicKey && config.pendingAttester !== ctx.signer.publicKey) {
    throw new Error(
      `this server's attester key is ${ctx.signer.publicKey}, but the program config's active attester is ${active} (run set-config --attester)`,
    );
  }
  if (rotation) {
    const effect = active === ctx.signer.publicKey ? "this server's key stops being accepted then" : "until then /api/attest refuses";
    console.warn(`[midpoint] ${rotation}; ${effect}`);
  }
  if (config.usdcMint !== cluster.usdcMint) {
    throw new Error(`program config USDC mint ${config.usdcMint} is not ${cluster.cluster} USDC`);
  }

  await ctx.log.ping();
  try {
    await ctx.kv.get("startup-probe");
  } catch (cause) {
    throw new Error(`rate-limit store (${ctx.backends.limits}) is unreachable or not migrated`, { cause });
  }

  const notes = [
    `cluster ${cluster.cluster}`,
    `attester ${ctx.signer.publicKey}`,
    `mode ${env.ATTESTER_MODE}`,
    `log ${ctx.backends.log}`,
    `limits ${ctx.backends.limits}`,
  ];
  if (config.paused) notes.push("program is PAUSED: /api/attest will refuse");
  return notes;
}

/**
 * Production fails closed: the process exits rather than serve attestations
 * against the wrong cluster. Development only warns, so the UI can be worked
 * on before every key exists.
 */
export async function enforceStartupChecks(): Promise<void> {
  try {
    const notes = await runStartupChecks();
    console.info(`[midpoint] startup checks passed (${notes.join("; ")})`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.env.NODE_ENV === "production") {
      console.error(`[midpoint] refusing to start: ${message}`);
      process.exit(1);
    }
    console.warn(`[midpoint] startup checks failed (development, continuing): ${message}`);
  }
}
