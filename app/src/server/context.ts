import "server-only";

/**
 * Server wiring: builds the real dependencies from the validated environment,
 * once per server instance. The only module that reads the attester key (ATTESTER_SECRET_KEY or ATTESTER_SEED).
 */
import postgres from "postgres";

import { keypairSigner, type AttestationSigner } from "@midpoint/core/attest";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { CoinGeckoClient } from "@midpoint/core/coingecko";
import { RATE_LIMITS } from "@midpoint/core/config";
import { type EvaluateDeps, mintChecker } from "@midpoint/core/evaluate";
import { fixtureCoinGecko } from "@midpoint/core/fixture-market";
import { JupiterClient } from "@midpoint/core/jupiter";

import { getServerEnv, type ServerEnv } from "./env";
import { attesterSecretKey } from "./env-schema";
import {
  guardKv,
  guardLimiter,
  type KvStore,
  memoryKv,
  memoryRateLimiter,
  postgresKv,
  postgresRateLimiter,
  type RateLimiter,
  upstashKv,
  upstashRateLimiter,
  upstashRedis,
} from "./limits";
import { type AttestationLog, memoryLog, postgresJsExecutor, type SqlExecutor, sqlLog } from "./log";
import { ServerRpc } from "./rpc";
import { type ActionDeps, BLINK_PER_IP_PER_MINUTE } from "./services/actions";
import type { AttestDeps } from "./services/attest";
import type { BidsDeps } from "./services/bids";
import type { DealsDeps } from "./services/deals";
import { type AttestationReadDeps, type PriceDeps, READ_PER_IP_PER_MINUTE } from "./services/attestation";
import { PREVIEW_PER_IP_PER_MINUTE, type PreviewDeps } from "./services/preview";
import { QUOTE_PER_IP_PER_MINUTE, type QuoteDeps } from "./services/quote";

export interface ServerContext {
  env: ServerEnv;
  rpc: ServerRpc;
  signer: AttestationSigner;
  evaluator: EvaluateDeps;
  jupiter: JupiterClient;
  log: AttestationLog;
  kv: KvStore;
  limiters: { attest: RateLimiter; preview: RateLimiter; quote: RateLimiter; read: RateLimiter; blink: RateLimiter };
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

  const coingecko = env.ATTESTER_MODE === "fixture" ? fixtureCoinGecko() : new CoinGeckoClient({ apiKey: env.COINGECKO_API_KEY! });
  const evaluator: EvaluateDeps = {
    coingecko,
    checkMint: mintChecker(rpc, { usdcMint: cluster.usdcMint, token2022Enabled: env.TOKEN2022_ENABLED === "true" }),
  };
  const jupiter = new JupiterClient({ apiKey: env.JUPITER_API_KEY });

  let log: AttestationLog;
  let sqlExec: SqlExecutor | null = null;
  if (env.DATABASE_URL) {
    // Small pool: serverless instances each hold their own. prepare:false suits
    // transaction poolers (Supabase/Neon), which do not support prepared statements.
    const sql = postgres(env.DATABASE_URL, { max: 3, prepare: false, idle_timeout: 20, connect_timeout: 10 });
    sqlExec = postgresJsExecutor(sql);
    log = sqlLog(sqlExec);
  } else {
    warnDev("DATABASE_URL is unset: attestations are kept in memory and lost on restart");
    log = memoryLog();
  }

  let kv: KvStore;
  let limiters: ServerContext["limiters"];
  let limitsBackend: ServerContext["backends"]["limits"];
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    limitsBackend = "upstash";
    // The rate limiter needs Upstash's default response parsing; the store reads raw strings.
    const redisForLimits = upstashRedis(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN, true);
    kv = upstashKv(upstashRedis(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN));
    limiters = {
      attest: upstashRateLimiter(redisForLimits, "attest", RATE_LIMITS.ATTEST_PER_IP_PER_MINUTE, 60),
      preview: upstashRateLimiter(redisForLimits, "preview", PREVIEW_PER_IP_PER_MINUTE, 60),
      quote: upstashRateLimiter(redisForLimits, "quote", QUOTE_PER_IP_PER_MINUTE, 60),
      read: upstashRateLimiter(redisForLimits, "read", READ_PER_IP_PER_MINUTE, 60),
      blink: upstashRateLimiter(redisForLimits, "blink", BLINK_PER_IP_PER_MINUTE, 60),
    };
  } else if (sqlExec) {
    // Without Upstash, the attestation log's database also holds the limits.
    limitsBackend = "postgres";
    const exec = sqlExec;
    kv = postgresKv(exec);
    limiters = {
      attest: postgresRateLimiter(exec, "attest", RATE_LIMITS.ATTEST_PER_IP_PER_MINUTE, 60_000),
      preview: postgresRateLimiter(exec, "preview", PREVIEW_PER_IP_PER_MINUTE, 60_000),
      quote: postgresRateLimiter(exec, "quote", QUOTE_PER_IP_PER_MINUTE, 60_000),
      read: postgresRateLimiter(exec, "read", READ_PER_IP_PER_MINUTE, 60_000),
      blink: postgresRateLimiter(exec, "blink", BLINK_PER_IP_PER_MINUTE, 60_000),
    };
  } else {
    limitsBackend = "memory";
    warnDev("neither Upstash nor DATABASE_URL is set: rate limits and the per-deal cache are per process");
    kv = memoryKv();
    limiters = {
      attest: memoryRateLimiter(RATE_LIMITS.ATTEST_PER_IP_PER_MINUTE, 60_000),
      preview: memoryRateLimiter(PREVIEW_PER_IP_PER_MINUTE, 60_000),
      quote: memoryRateLimiter(QUOTE_PER_IP_PER_MINUTE, 60_000),
      read: memoryRateLimiter(READ_PER_IP_PER_MINUTE, 60_000),
      blink: memoryRateLimiter(BLINK_PER_IP_PER_MINUTE, 60_000),
    };
  }

  // Store failures become StoreError: 503 with Retry-After, never a bare 500.
  kv = guardKv(kv);
  limiters = Object.fromEntries(Object.entries(limiters).map(([k, l]) => [k, guardLimiter(l)])) as ServerContext["limiters"];

  return {
    env,
    rpc,
    signer,
    evaluator,
    jupiter,
    log,
    kv,
    limiters,
    backends: { log: env.DATABASE_URL ? "postgres" : "memory", limits: limitsBackend },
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
    kv: ctx.kv,
    nowSecs,
  };
}

export function previewDeps(ctx: ServerContext): PreviewDeps {
  return { mode: ctx.env.ATTESTER_MODE, evaluator: ctx.evaluator, limiter: ctx.limiters.preview, nowSecs };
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
    nowSecs,
  };
}

export function bidsDeps(ctx: ServerContext): BidsDeps {
  return { programId: ctx.env.NEXT_PUBLIC_PROGRAM_ID, rpc: ctx.rpc, limiter: ctx.limiters.read, nowSecs };
}

export function dealsDeps(ctx: ServerContext): DealsDeps {
  return { programId: ctx.env.NEXT_PUBLIC_PROGRAM_ID, rpc: ctx.rpc, limiter: ctx.limiters.read, nowSecs };
}
