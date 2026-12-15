import "server-only";

/**
 * Wiring for the devnet faucet: its wallet from FAUCET_SECRET_SEED (never the
 * attester's key), and the shared RPC, store and limits. Built once per
 * process; null config when the faucet is not configured.
 */
import { Keypair } from "@solana/web3.js";

import { getServerContext } from "./context";
import { faucetSettings, secretKeyFromSeed } from "./env-schema";
import { type FaucetConfig, type FaucetDeps, FAUCET_GLOBAL_PER_MINUTE, FAUCET_PER_IP_PER_MINUTE } from "./services/faucet";
import { getSharedStore } from "./store";
import type { ServerEnv } from "./env";

let cached: FaucetDeps | undefined;

/** The faucet's wallet and amounts, or null when it is off. */
export function faucetConfig(env: ServerEnv): FaucetConfig | null {
  const s = faucetSettings(env);
  if (!s) return null;
  return { payer: Keypair.fromSecretKey(secretKeyFromSeed(s.seedBase64)), mint: s.mint, tokenAmount: s.tokenAmount, lamports: s.lamports };
}

export function faucetDeps(): FaucetDeps {
  if (cached) return cached;
  const ctx = getServerContext();
  const store = getSharedStore();
  cached = {
    config: faucetConfig(ctx.env),
    rpc: ctx.rpc,
    kv: ctx.kv,
    limiter: store.limiter("faucet", FAUCET_PER_IP_PER_MINUTE),
    globalLimiter: store.limiter("faucet-global", FAUCET_GLOBAL_PER_MINUTE),
    readLimiter: ctx.limiters.read,
  };
  return cached;
}

/** For the startup report: the faucet's public key (so the operator can fund it), or why it is off. */
export function faucetNote(env: ServerEnv): string {
  const config = faucetConfig(env);
  if (config) {
    return `faucet wallet ${config.payer.publicKey.toBase58()} (fund it with devnet SOL and ${config.mint})`;
  }
  if (env.FAUCET_SECRET_SEED) return "faucet off: FAUCET_TOKEN_MINT and FAUCET_TOKEN_AMOUNT are not set";
  return "faucet off";
}
