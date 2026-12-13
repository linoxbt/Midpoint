/**
 * Environment schema. Pure (no `server-only`) so it can be unit tested;
 * import `getServerEnv` from ./env in application code.
 *
 * Error messages name variables, never their values: several are secrets.
 */
import { isBase58OfLength, isBase58Pubkey } from "@midpoint/core/base58";
import { z } from "zod";

const DEPLOY_CLUSTERS = ["devnet", "mainnet-beta"] as const;

const nonEmpty = z.string().trim().min(1, "is required");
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
    COINGECKO_API_KEY: nonEmpty.optional(),
    /** Optional: keyless Jupiter requests work at a lower rate limit. */
    JUPITER_API_KEY: nonEmpty.optional(),
    ATTESTER_SECRET_KEY: nonEmpty.refine((value) => isBase58OfLength(value, 64), {
      message: "must be a base58 64-byte Ed25519 secret key",
    }),
    ATTESTER_MODE: z.enum(["live", "fixture"]),
    /** Whether the deployed program was built with the token2022 feature. */
    TOKEN2022_ENABLED: z.enum(["true", "false"]).default("false"),
    // Storage and rate limiting. DATABASE_URL is required in production; rate
    // limits use Upstash when its pair is set, else the same Postgres. In
    // development both may be omitted, and in-memory versions are used.
    DATABASE_URL: nonEmpty
      .refine((value) => /^postgres(ql)?:\/\//.test(value), { message: "must be a postgres:// connection string" })
      .optional(),
    UPSTASH_REDIS_REST_URL: httpsOrLocalUrl.optional(),
    UPSTASH_REDIS_REST_TOKEN: nonEmpty.optional(),
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  })
  .superRefine((env, ctx) => {
    if (env.ATTESTER_MODE === "live" && !env.COINGECKO_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["COINGECKO_API_KEY"], message: "is required when ATTESTER_MODE=live" });
    }
    if (env.NODE_ENV === "production") {
      if (!env.DATABASE_URL) ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "is required in production" });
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
    if (/api[-_]?key=/i.test(env.NEXT_PUBLIC_RPC_URL)) {
      ctx.addIssue({
        code: "custom",
        path: ["NEXT_PUBLIC_RPC_URL"],
        message: "must not carry an API key: it is bundled into the browser",
      });
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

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
  // On Vercel, default the public URL to the project's production domain.
  if (!raw.NEXT_PUBLIC_APP_URL && raw.VERCEL_PROJECT_PRODUCTION_URL) {
    raw.NEXT_PUBLIC_APP_URL = `https://${raw.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  const result = serverEnvSchema.safeParse(raw);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const name = issue.path.join(".") || "(env)";
    // Zod words a missing key differently per type (string, enum, url); report it uniformly.
    const missing = issue.code !== "custom" && issue.path.length === 1 && raw[name] === undefined;
    return `${name}: ${missing ? "is required" : issue.message}`;
  });
  throw new EnvError(issues);
}
