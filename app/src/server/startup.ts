import "server-only";

import { CLUSTER_INFO, assertClusterMatches } from "@midpoint/core/clusters";
import { USDC_DECIMALS } from "@midpoint/core/onchain";
import { configPda } from "@midpoint/core/pda";
import { activeAttester, checkMintRules, decodeConfig, parseMint, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { getServerContext, type ServerContext } from "./context";
import { faucetNote } from "./faucet-context";
import { trustedProxy, type TrustedProxy } from "./http";
import { describeError, logEvent } from "./observe";
import { CLOCK_SYSVAR, clockUnixTimestamp } from "./rpc";

/** A check that will not pass by waiting: the process exits at once. */
export class StartupMisconfigured extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StartupMisconfigured";
  }
}

/**
 * Refuses to serve against the wrong cluster or with the wrong key. Checks that:
 * 1. every environment variable is present and valid (ATTESTER_MODE=fixture is refused on mainnet);
 * 2. RPC_URL serves the genesis hash of SOLANA_CLUSTER;
 * 3. the cluster's USDC mint exists there, owned by SPL Token, with 6 decimals;
 * 4. NEXT_PUBLIC_PROGRAM_ID is a deployed, executable program there;
 * 5. the program config exists, names this server's key as the active (or scheduled) attester and the cluster's USDC;
 * 6. the attestation log is reachable and migrated (when DATABASE_URL is set);
 * 7. the rate-limit store answers (its tables exist, when it is Postgres).
 * Two RPC round trips (the genesis hash, then USDC, program and config in
 * one getMultipleAccounts), with the store checks alongside.
 * A wrong value throws StartupMisconfigured; anything else (an RPC or
 * database that is not answering yet) is worth retrying.
 * Returns notes for the startup report.
 */
/** What the startup checks read; tests pass a fake. */
export type StartupContext = Pick<ServerContext, "env" | "signer" | "log" | "kv" | "backends"> & {
  rpc: Pick<ServerContext["rpc"], "getGenesisHash" | "getMultipleAccounts">;
};

export async function runStartupChecks(build: () => StartupContext = getServerContext): Promise<string[]> {
  let ctx: StartupContext;
  try {
    ctx = build();
  } catch (cause) {
    throw new StartupMisconfigured(cause instanceof Error ? cause.message : String(cause), { cause });
  }
  const { env, rpc } = ctx;
  const cluster = CLUSTER_INFO[env.SOLANA_CLUSTER];
  const [configAddress] = configPda(env.NEXT_PUBLIC_PROGRAM_ID);

  const stores = Promise.all([
    ctx.log.ping(),
    ctx.kv.get("startup-probe").catch((cause: unknown) => {
      throw new Error(`rate-limit store (${ctx.backends.limits}) is unreachable or not migrated`, { cause });
    }),
  ]);
  // Settle the store checks even when an RPC check throws first.
  stores.catch(() => {});

  const genesisHash = await rpc.getGenesisHash();
  misconfigured(() => assertClusterMatches(env.SOLANA_CLUSTER, { genesisHash }));
  const [usdc, program, configAccount, clock] = await rpc.getMultipleAccounts([
    cluster.usdcMint,
    env.NEXT_PUBLIC_PROGRAM_ID,
    configAddress,
    CLOCK_SYSVAR,
  ]);
  // Which attester is active is decided by the cluster clock, as the program decides it (B3).
  const clusterNow = clockUnixTimestamp(clock ?? null);

  const config = misconfigured(() => {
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

    if (!program?.executable) {
      throw new Error(`Program ${env.NEXT_PUBLIC_PROGRAM_ID} is not deployed on ${cluster.cluster}`);
    }

    if (!configAccount || configAccount.owner !== env.NEXT_PUBLIC_PROGRAM_ID) {
      throw new Error(`program config ${configAddress} is not initialized (run scripts/init-config.ts)`);
    }
    const config = decodeConfig(configAccount.data);
    const active = activeAttester(config, clusterNow);
    if (active !== ctx.signer.publicKey && config.pendingAttester !== ctx.signer.publicKey) {
      throw new Error(
        `this server's attester key is ${ctx.signer.publicKey}, but the program config's active attester is ${active} (run set-config --attester)`,
      );
    }
    if (config.usdcMint !== cluster.usdcMint) {
      throw new Error(`program config USDC mint ${config.usdcMint} is not ${cluster.cluster} USDC`);
    }
    return config;
  });

  await stores;

  const notes = [
    `cluster ${cluster.cluster}`,
    `attester ${ctx.signer.publicKey}`,
    `mode ${env.ATTESTER_MODE}`,
    `log ${ctx.backends.log}`,
    `limits ${ctx.backends.limits}`,
    // S9: which header the rate limits key clients by; "none" means one shared bucket.
    `client address from ${proxyNote(trustedProxy())}`,
    // The faucet's public key, so the operator knows what to fund.
    faucetNote(env),
  ];
  if (config.paused) notes.push("program is PAUSED: /api/attest will refuse");
  const active = activeAttester(config, clusterNow);
  if (config.pendingAttester !== null && active !== config.pendingAttester) {
    const when = new Date(Number(config.attesterActivatesAt) * 1000).toISOString();
    const effect = active === ctx.signer.publicKey ? "this server's key stops being accepted then" : "until then /api/attest refuses";
    notes.push(`attester rotation to ${config.pendingAttester} activates at ${when}; ${effect}`);
  }
  return notes;
}

function proxyNote(proxy: TrustedProxy): string {
  return proxy === "none" ? "nowhere (TRUSTED_PROXY=none: every client shares one rate-limit bucket)" : `the ${proxy} proxy`;
}

function misconfigured<T>(check: () => T): T {
  try {
    return check();
  } catch (cause) {
    throw new StartupMisconfigured(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Waits before each retry: about 30 s over five attempts. */
export const STARTUP_RETRY_DELAYS_MS = [1_000, 3_000, 8_000, 18_000] as const;

export interface RetryOptions {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, error: unknown, waitMs: number) => void;
}

/**
 * Runs `check` until it passes, retrying transient failures (an RPC or
 * database still starting, a blip) after each delay in turn. A
 * StartupMisconfigured failure is final at once.
 */
export async function withStartupRetries<T>(check: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const delays = opts.delaysMs ?? STARTUP_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await check();
    } catch (error) {
      if (error instanceof StartupMisconfigured || attempt >= delays.length) throw error;
      const wait = delays[attempt]!;
      opts.onRetry?.(attempt + 1, error, wait);
      await sleep(wait);
    }
  }
}

/**
 * Production fails closed: the process exits rather than serve attestations
 * against the wrong cluster. A wrong value exits at once; an RPC or database
 * that does not answer is retried for about 30 s first, so a blip at boot is
 * not a crash loop. Development only warns, so the UI can be worked on
 * before every key exists.
 */
export async function enforceStartupChecks(): Promise<void> {
  const production = process.env.NODE_ENV === "production";
  try {
    const notes = await withStartupRetries(() => runStartupChecks(), {
      delaysMs: production ? STARTUP_RETRY_DELAYS_MS : [],
      onRetry: (attempt, error, waitMs) => logEvent("warn", "startup_check_retry", { attempt, waitMs, error: describeError(error) }),
    });
    console.info(`[midpoint] startup checks passed (${notes.join("; ")})`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (production) {
      logEvent("error", "startup_refused", { error: describeError(error) });
      console.error(`[midpoint] refusing to start: ${message}`);
      process.exit(1);
    }
    console.warn(`[midpoint] startup checks failed (development, continuing): ${message}`);
  }
}
