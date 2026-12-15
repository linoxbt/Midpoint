import "server-only";

/**
 * Environment schema; tests import it directly (vitest stubs server-only).
 * Import `getServerEnv` from ./env in application code.
 *
 * Error messages name variables, never their values: several are secrets.
 */
import { base58Decode, isBase58OfLength, isBase58Pubkey } from "@midpoint/core/base58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { z } from "zod";

const DEPLOY_CLUSTERS = ["devnet", "mainnet-beta"] as const;

const nonEmpty = z.string().trim().min(1, "is required");

/**
 * Values copied from .env.example or a template and never filled in:
 * REPLACE_ME, CHANGE_ME, your-key-here, <key>, xxxx, TODO, placeholder.
 */
const PLACEHOLDER = /replace[_-]?(me|with)|change[_-]?me|your[_-]?(api[_-]?)?(key|token|secret)|<[^>]*>|^x{3,}$|^todo$|placeholder/i;
export function isPlaceholder(value: string): boolean {
  return PLACEHOLDER.test(value);
}
const filled = nonEmpty.refine((v) => !isPlaceholder(v), { message: "is still a placeholder; set the real value" });

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/;
function isLocalUrl(value: string): boolean {
  try {
    return LOCAL_HOST.test(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * Whether a URL bundled into the browser carries a credential: user info,
 * a query parameter named like a key or token (Helius ?api-key=), or a
 * path segment shaped like one (Alchemy /v2/<key>, QuickNode /<token>/,
 * Triton /<uuid>).
 */
export function urlEmbedsKey(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return true;
  for (const name of url.searchParams.keys()) {
    if (/key|token|secret|auth|pass|sig|cred/i.test(name)) return true;
  }
  return url.pathname
    .split("/")
    .some(
      (seg) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ||
        (seg.length >= 20 && /^[A-Za-z0-9_-]+$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)),
    );
}
const httpsOrLocalUrl = z
  .url({ protocol: /^https?$/ })
  .refine((value) => value.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(value), {
    message: "must be https (plain http is allowed only for localhost)",
  });

export const serverEnvSchema = z
  .object({
    SOLANA_CLUSTER: z.enum(DEPLOY_CLUSTERS),
    RPC_URL: httpsOrLocalUrl,
    /** The browser's copy of SOLANA_CLUSTER (inlined at build); must match it. */
    NEXT_PUBLIC_SOLANA_CLUSTER: z.enum(DEPLOY_CLUSTERS),
    NEXT_PUBLIC_RPC_URL: httpsOrLocalUrl,
    NEXT_PUBLIC_PROGRAM_ID: nonEmpty.refine(isBase58Pubkey, { message: "must be a base58 address" }),
    NEXT_PUBLIC_APP_URL: httpsOrLocalUrl,
    /** Required in live mode; fixture mode never calls CoinGecko. */
    COINGECKO_API_KEY: filled.optional(),
    /** CoinGecko calls per minute across all instances; previews may use 60% of it. */
    COINGECKO_CALLS_PER_MINUTE: z.coerce.number().int().min(10).max(100_000).optional(),
    /**
     * A mainnet RPC for reading mainnet token mints in live previews
     * (network=mainnet), whatever SOLANA_CLUSTER is. Defaults to RPC_URL on
     * mainnet, else the public mainnet endpoint (rate limited; set your own).
     */
    MAINNET_READ_RPC_URL: httpsOrLocalUrl.optional(),
    /** Optional: keyless Jupiter requests work at a lower rate limit. */
    JUPITER_API_KEY: filled.optional(),
    /** The attester's Ed25519 key: either the base58 64-byte secret key... */
    ATTESTER_SECRET_KEY: nonEmpty
      .refine((value) => isBase58OfLength(value, 64), { message: "must be a base58 64-byte Ed25519 secret key" })
      .optional(),
    /**
     * ...or its 32-byte seed in base64, the form a host can generate itself
     * (Render's generateValue), so the secret never leaves the host.
     */
    ATTESTER_SEED: nonEmpty.refine(isBase64Seed, { message: "must be a base64 32-byte Ed25519 seed" }).optional(),
    ATTESTER_MODE: z.enum(["live", "fixture"]),
    /** Whether the deployed program was built with the token2022 feature. */
    TOKEN2022_ENABLED: z.enum(["true", "false"]).default("false"),
    // Storage and rate limiting. DATABASE_URL is required in production; rate
    // limits use Upstash when its pair is set, else the same Postgres. In
    // development both may be omitted, and in-memory versions are used.
    DATABASE_URL: nonEmpty
      .refine((value) => /^postgres(ql)?:\/\//.test(value), { message: "must be a postgres:// connection string" })
      .refine((value) => !isPlaceholder(value) && !/:\/\/user:password@host[:/]/.test(value), {
        message: "is still the .env.example placeholder; set the real connection string",
      })
      .optional(),
    /** Postgres pool size (default 5) and statement timeout in ms (default 5000; 0 turns it off). */
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).optional(),
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).optional(),
    /** The attestation log's own pool (default 2), apart from the limiter's. */
    DATABASE_LOG_POOL_MAX: z.coerce.number().int().min(1).max(50).optional(),
    /** Client-side deadline per database call in ms, pool wait included (default 6000; 0 turns it off). */
    DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).optional(),
    UPSTASH_REDIS_REST_URL: httpsOrLocalUrl.optional(),
    UPSTASH_REDIS_REST_TOKEN: filled.optional(),
    /** Which proxy sets the client address for rate limits; defaults to the platform (see http.ts). */
    TRUSTED_PROXY: z.enum(["render", "vercel", "cloudflare", "none"]).optional(),
    /**
     * "1" lets a production server run with TRUSTED_PROXY=none, where every
     * client shares one rate-limit bucket (a single-user or local build).
     */
    ALLOW_SHARED_RATE_LIMIT: z.enum(["0", "1"]).optional(),
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    /** Set by the hosts themselves; any value means a deployed server. */
    RENDER: z.string().optional(),
    VERCEL: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.ATTESTER_MODE === "live" && !env.COINGECKO_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["COINGECKO_API_KEY"], message: "is required when ATTESTER_MODE=live" });
    }
    for (const name of ["RPC_URL", "NEXT_PUBLIC_RPC_URL", "NEXT_PUBLIC_APP_URL"] as const) {
      if (isPlaceholder(env[name])) {
        ctx.addIssue({ code: "custom", path: [name], message: "is still a placeholder; set the real value" });
      }
    }
    // Production rules apply on a host even if NODE_ENV was not set to production there.
    const onHost = Boolean(env.RENDER || env.VERCEL);
    if (env.NODE_ENV === "production" || onHost) {
      if (!env.DATABASE_URL) ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "is required in production" });
      // A local public URL in production would put localhost in every Blink and share link.
      // A fully local production build (local RPC too, as in end-to-end tests) is allowed off a host.
      if (isLocalUrl(env.NEXT_PUBLIC_APP_URL) && (onHost || !isLocalUrl(env.RPC_URL))) {
        ctx.addIssue({ code: "custom", path: ["NEXT_PUBLIC_APP_URL"], message: "must be the public URL in production, not localhost" });
      }
      // S9: without a trusted client-address header every client shares one
      // rate-limit bucket, so one visitor can lock out everyone. Render and
      // Vercel are detected (http.ts trustedProxy); any other host must say.
      const platformProxy = env.RENDER === "true" || env.VERCEL === "1";
      if (!env.TRUSTED_PROXY && !platformProxy) {
        ctx.addIssue({
          code: "custom",
          path: ["TRUSTED_PROXY"],
          message: "is required in production off Render and Vercel: render, vercel, cloudflare, or none with ALLOW_SHARED_RATE_LIMIT=1",
        });
      } else if (env.TRUSTED_PROXY === "none" && env.ALLOW_SHARED_RATE_LIMIT !== "1") {
        ctx.addIssue({
          code: "custom",
          path: ["TRUSTED_PROXY"],
          message: "none makes every client share one rate-limit bucket; in production also set ALLOW_SHARED_RATE_LIMIT=1 to accept that",
        });
      }
    }
    if (onHost) {
      for (const name of ["RPC_URL", "NEXT_PUBLIC_RPC_URL", "UPSTASH_REDIS_REST_URL"] as const) {
        const value = env[name];
        if (value && isLocalUrl(value)) {
          ctx.addIssue({ code: "custom", path: [name], message: "must not be localhost on a deployed host" });
        }
      }
    }
    if (!env.UPSTASH_REDIS_REST_URL !== !env.UPSTASH_REDIS_REST_TOKEN) {
      ctx.addIssue({
        code: "custom",
        path: ["UPSTASH_REDIS_REST_TOKEN"],
        message: "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together",
      });
    }
    if (env.ATTESTER_MODE === "fixture" && env.SOLANA_CLUSTER === "mainnet-beta") {
      ctx.addIssue({
        code: "custom",
        path: ["ATTESTER_MODE"],
        message: "fixture mode is refused when SOLANA_CLUSTER=mainnet-beta",
      });
    }
    if (env.NEXT_PUBLIC_SOLANA_CLUSTER !== env.SOLANA_CLUSTER) {
      ctx.addIssue({
        code: "custom",
        path: ["NEXT_PUBLIC_SOLANA_CLUSTER"],
        message: "must equal SOLANA_CLUSTER: the browser and the signer must use the same cluster",
      });
    }
    if (env.NEXT_PUBLIC_RPC_URL === env.RPC_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["NEXT_PUBLIC_RPC_URL"],
        message: "must not equal RPC_URL: the paid RPC endpoint never reaches the browser",
      });
    }
    if (urlEmbedsKey(env.NEXT_PUBLIC_RPC_URL)) {
      ctx.addIssue({
        code: "custom",
        path: ["NEXT_PUBLIC_RPC_URL"],
        message: "must not carry an API key: it is bundled into the browser",
      });
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/** Standard base64 (with padding) of exactly 32 bytes: 44 characters ending in one "=". */
function isBase64Seed(value: string): boolean {
  return /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, "base64").length === 32;
}

/** The attester's 64-byte secret key (seed then public key), from whichever variable is set. */
export function attesterSecretKey(env: Pick<ServerEnv, "ATTESTER_SECRET_KEY" | "ATTESTER_SEED">): Uint8Array {
  if (env.ATTESTER_SECRET_KEY) return base58Decode(env.ATTESTER_SECRET_KEY);
  if (!env.ATTESTER_SEED) throw new Error("no attester key configured");
  const seed = new Uint8Array(Buffer.from(env.ATTESTER_SEED, "base64"));
  const secretKey = new Uint8Array(64);
  secretKey.set(seed, 0);
  secretKey.set(ed25519.getPublicKey(seed), 32);
  return secretKey;
}

/** The public mainnet RPC, the fallback for MAINNET_READ_RPC_URL off mainnet. */
export const PUBLIC_MAINNET_RPC_URL = "https://api.mainnet-beta.solana.com";

/** The RPC that live mainnet previews read mints from. */
export function mainnetReadRpcUrl(env: Pick<ServerEnv, "MAINNET_READ_RPC_URL" | "SOLANA_CLUSTER" | "RPC_URL">): string {
  if (env.MAINNET_READ_RPC_URL) return env.MAINNET_READ_RPC_URL;
  return env.SOLANA_CLUSTER === "mainnet-beta" ? env.RPC_URL : PUBLIC_MAINNET_RPC_URL;
}

export class EnvError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid environment:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "EnvError";
  }
}

/** Validates raw environment variables. Throws EnvError listing every problem. */
export function parseServerEnv(input: Readonly<Record<string, string | undefined>>): ServerEnv {
  // An empty value (NAME= in a .env file, or a blank field in a host's settings) means unset.
  const raw: Record<string, string> = Object.fromEntries(
    Object.entries(input).filter((e): e is [string, string] => e[1] !== undefined && e[1].trim() !== ""),
  );
  // Default the public URL to the host's own: Render's service URL, or Vercel's production domain.
  if (!raw.NEXT_PUBLIC_APP_URL && raw.RENDER_EXTERNAL_URL) {
    raw.NEXT_PUBLIC_APP_URL = raw.RENDER_EXTERNAL_URL;
  } else if (!raw.NEXT_PUBLIC_APP_URL && raw.VERCEL_PROJECT_PRODUCTION_URL) {
    raw.NEXT_PUBLIC_APP_URL = `https://${raw.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  // Exactly one form of the attester key. Checked here rather than in the
  // schema so it is reported alongside every other problem.
  const keyIssues =
    !raw.ATTESTER_SECRET_KEY === !raw.ATTESTER_SEED
      ? [
          `ATTESTER_SECRET_KEY: ${raw.ATTESTER_SEED ? "set ATTESTER_SECRET_KEY or ATTESTER_SEED, not both" : "is required (or ATTESTER_SEED)"}`,
        ]
      : [];
  const result = serverEnvSchema.safeParse(raw);
  if (result.success && keyIssues.length === 0) return result.data;
  const schemaIssues = (result.error?.issues ?? []).map((issue) => {
    const name = issue.path.join(".") || "(env)";
    // Zod words a missing key differently per type (string, enum, url); report it uniformly.
    const missing = issue.code !== "custom" && issue.path.length === 1 && raw[name] === undefined;
    return `${name}: ${missing ? "is required" : issue.message}`;
  });
  throw new EnvError([...keyIssues, ...schemaIssues]);
}
