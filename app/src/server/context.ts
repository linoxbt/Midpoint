import "server-only";

/**
 * Server wiring: builds the real dependencies from the validated environment,
 * once per server instance. The only module that reads the attester key (ATTESTER_SECRET_KEY or ATTESTER_SEED).
 */
import { keypairSigner, type AttestationSigner } from "@midpoint/core/attest";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { CoinGeckoClient } from "@midpoint/core/coingecko";
import { CACHE, RATE_LIMITS } from "@midpoint/core/config";
import { type EvaluateDeps, mintChecker } from "@midpoint/core/evaluate";
import { fixtureCoinGecko } from "@midpoint/core/fixture-market";
import { TtlCache } from "@midpoint/core/http";
import { JupiterClient } from "@midpoint/core/jupiter";

import { coingeckoBudget, DEFAULT_COINGECKO_CALLS_PER_MINUTE, previewCallsPerMinute } from "./coingecko-budget";
import { getServerEnv, type ServerEnv } from "./env";
import { attesterSecretKey, mainnetReadRpcUrl } from "./env-schema";
import type { KvStore, RateLimiter } from "./limits";
import { type AttestationLog, memoryLog, sqlLog } from "./log";
import { ServerRpc } from "./rpc";
import { type ActionDeps, BLINK_PER_IP_PER_MINUTE } from "./services/actions";
import { type AttestDeps, REFUSAL_BODIES_PER_MINT_PER_MINUTE } from "./services/attest";
import type { BidsDeps } from "./services/bids";
import type { DealsDeps } from "./services/deals";
import { MINE_PER_IP_PER_MINUTE } from "./services/order-index";
import { type AttestationReadDeps, type PriceDeps, READ_PER_IP_PER_MINUTE } from "./services/attestation";
import { LIVE_PREVIEW_PER_IP_PER_MINUTE, PREVIEW_PER_IP_PER_MINUTE, type PreviewDeps } from "./services/preview";
import { QUOTE_PER_IP_PER_MINUTE, type QuoteDeps } from "./services/quote";
import { getSharedStore } from "./store";

export interface ServerContext {
  env: ServerEnv;
  rpc: ServerRpc;
  signer: AttestationSigner;
  /** Market data and guard 4 for attestations: the whole CoinGecko budget. */
  evaluator: EvaluateDeps;
  /** The same for previews, held to their share of the CoinGecko budget. */
  previewEvaluator: EvaluateDeps;
  /**
   * Live previews of MAINNET tokens (network=mainnet), whatever cluster this
   * deployment signs for: real CoinGecko on the preview budget, token rules
   * over a mainnet read RPC. Null without a CoinGecko key.
   */
  liveMainnetEvaluator: EvaluateDeps | null;
  jupiter: JupiterClient;
  log: AttestationLog;
  kv: KvStore;
  limiters: {
    attest: RateLimiter;
    preview: RateLimiter;
    quote: RateLimiter;
    read: RateLimiter;
    blink: RateLimiter;
    refusalBodies: RateLimiter;
    /** network=mainnet live previews (LIVE_PREVIEW_PER_IP_PER_MINUTE). */
    livePreview: RateLimiter;
    /** scope=mine list reads on a cache miss (S8). */
    mine: RateLimiter;
  };
  /** Which backends are in use, for the startup report. Never secrets. */
  backends: { log: "postgres" | "memory"; limits: "upstash" | "postgres" | "memory" };
}

let cached: ServerContext | undefined;

export function getServerContext(): ServerContext {
  cached ??= buildContext(getServerEnv());
  return cached;
}

function buildContext(env: ServerEnv): ServerContext {
  const cluster = CLUSTER_INFO[env.SOLANA_CLUSTER];
  const rpc = new ServerRpc(env.RPC_URL);
  const signer = keypairSigner(attesterSecretKey(env));
  const store = getSharedStore();

  const token2022Enabled = env.TOKEN2022_ENABLED === "true";
  const checkMint = mintChecker(rpc, { usdcMint: cluster.usdcMint, token2022Enabled });
  let evaluator: EvaluateDeps;
  let previewEvaluator: EvaluateDeps;
  let liveMainnetEvaluator: EvaluateDeps | null = null;
  // Real CoinGecko clients whenever a key is set: for signing in live mode,
  // and for live mainnet previews in either mode. They share one response
  // cache (what one fetched, the others reuse for free) and one budget.
  const apiKey = env.COINGECKO_API_KEY;
  const real = apiKey
    ? (() => {
        const total = env.COINGECKO_CALLS_PER_MINUTE ?? DEFAULT_COINGECKO_CALLS_PER_MINUTE;
        const budget = coingeckoBudget({
          all: store.limiter("coingecko", total),
          preview: store.limiter("coingecko-preview", previewCallsPerMinute(total)),
        });
        const cache = new TtlCache(CACHE.UPSTREAM_TTL_SECS * 1000);
        return {
          attest: new CoinGeckoClient({ apiKey, cache, beforeFetch: budget.attest }),
          preview: new CoinGeckoClient({ apiKey, cache, beforeFetch: budget.preview }),
          // Live mainnet previews (B): their own client, so their own in-flight scope in the shared
          // cache; they draw on the preview share of the CoinGecko budget.
          live: new CoinGeckoClient({ apiKey, cache, beforeFetch: budget.preview }),
        };
      })()
    : null;
  if (env.ATTESTER_MODE === "fixture" || !real) {
    evaluator = previewEvaluator = { coingecko: fixtureCoinGecko(), checkMint };
  } else {
    evaluator = { coingecko: real.attest, checkMint };
    previewEvaluator = { coingecko: real.preview, checkMint };
  }
  if (real) {
    const mainnetRpc = env.SOLANA_CLUSTER === "mainnet-beta" && !env.MAINNET_READ_RPC_URL ? rpc : new ServerRpc(mainnetReadRpcUrl(env));
    liveMainnetEvaluator = {
      coingecko: real.live,
      checkMint: mintChecker(mainnetRpc, { usdcMint: CLUSTER_INFO["mainnet-beta"].usdcMint, token2022Enabled }),
    };
  }
  const jupiter = new JupiterClient({ apiKey: env.JUPITER_API_KEY });

  let log: AttestationLog;
  if (store.logSql) {
    log = sqlLog(store.logSql);
  } else {
    warnDev("DATABASE_URL is unset: attestations are kept in memory and lost on restart");
    log = memoryLog();
  }
  if (store.backend === "memory") {
    warnDev("neither Upstash nor DATABASE_URL is set: rate limits and the per-deal cache are per process");
  }

  return {
    env,
    rpc,
    signer,
    evaluator,
    previewEvaluator,
    liveMainnetEvaluator,
    jupiter,
    log,
    kv: store.kv,
    limiters: {
      attest: store.limiter("attest", RATE_LIMITS.ATTEST_PER_IP_PER_MINUTE),
      preview: store.limiter("preview", PREVIEW_PER_IP_PER_MINUTE),
      quote: store.limiter("quote", QUOTE_PER_IP_PER_MINUTE),
      read: store.limiter("read", READ_PER_IP_PER_MINUTE),
      blink: store.limiter("blink", BLINK_PER_IP_PER_MINUTE),
      refusalBodies: store.limiter("refusal-bodies", REFUSAL_BODIES_PER_MINT_PER_MINUTE),
      livePreview: store.limiter("preview-live", LIVE_PREVIEW_PER_IP_PER_MINUTE),
      mine: store.limiter("mine", MINE_PER_IP_PER_MINUTE),
    },
    backends: { log: store.logSql ? "postgres" : "memory", limits: store.backend },
  };
}

function warnDev(message: string): void {
  console.warn(`[midpoint] ${message}`);
}

const nowSecs = () => Math.floor(Date.now() / 1000);

export function attestDeps(ctx: ServerContext): AttestDeps {
  return {
    cluster: ctx.env.SOLANA_CLUSTER,
    programId: ctx.env.NEXT_PUBLIC_PROGRAM_ID,
    mode: ctx.env.ATTESTER_MODE,
    rpc: ctx.rpc,
    evaluator: ctx.evaluator,
    signer: ctx.signer,
    log: ctx.log,
    ipLimiter: ctx.limiters.attest,
    refusalLimiter: ctx.limiters.refusalBodies,
    kv: ctx.kv,
    nowSecs,
  };
}

export function previewDeps(ctx: ServerContext): PreviewDeps {
  return {
    mode: ctx.env.ATTESTER_MODE,
    evaluator: ctx.previewEvaluator,
    limiter: ctx.limiters.preview,
    nowSecs,
    live: ctx.liveMainnetEvaluator ? { evaluator: ctx.liveMainnetEvaluator, limiter: ctx.limiters.livePreview } : null,
  };
}

export function quoteDeps(ctx: ServerContext): QuoteDeps {
  return { cluster: ctx.env.SOLANA_CLUSTER, jupiter: ctx.jupiter, limiter: ctx.limiters.quote, nowMs: Date.now };
}

export function attestationReadDeps(ctx: ServerContext): AttestationReadDeps {
  return { log: ctx.log, limiter: ctx.limiters.read };
}

export function priceDeps(ctx: ServerContext): PriceDeps {
  return { cluster: ctx.env.SOLANA_CLUSTER, jupiter: ctx.jupiter, limiter: ctx.limiters.read, nowMs: Date.now };
}

export function actionDeps(ctx: ServerContext): ActionDeps {
  return {
    cluster: ctx.env.SOLANA_CLUSTER,
    programId: ctx.env.NEXT_PUBLIC_PROGRAM_ID,
    appUrl: ctx.env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, ""),
    attest: attestDeps(ctx),
    rpc: ctx.rpc,
    limiter: ctx.limiters.blink,
  };
}

export function bidsDeps(ctx: ServerContext): BidsDeps {
  return { programId: ctx.env.NEXT_PUBLIC_PROGRAM_ID, rpc: ctx.rpc, limiter: ctx.limiters.read, mineLimiter: ctx.limiters.mine, nowSecs };
}

export function dealsDeps(ctx: ServerContext): DealsDeps {
  return { programId: ctx.env.NEXT_PUBLIC_PROGRAM_ID, rpc: ctx.rpc, limiter: ctx.limiters.read, mineLimiter: ctx.limiters.mine, nowSecs };
}
