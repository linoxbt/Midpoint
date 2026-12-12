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
    NEXT_PUBLIC_RPC_URL: httpsOrLocalUrl,
    NEXT_PUBLIC_PROGRAM_ID: nonEmpty.refine(isBase58Pubkey, { message: "must be a base58 address" }),
    NEXT_PUBLIC_APP_URL: httpsOrLocalUrl,
    COINGECKO_API_KEY: nonEmpty,
    JUPITER_API_KEY: nonEmpty,
    ATTESTER_SECRET_KEY: nonEmpty.refine((value) => isBase58OfLength(value, 64), {
      message: "must be a base58 64-byte Ed25519 secret key",
    }),
    ATTESTER_MODE: z.enum(["live", "fixture"]),
    DATABASE_URL: nonEmpty.refine((value) => /^postgres(ql)?:\/\//.test(value), {
      message: "must be a postgres:// connection string",
    }),
    UPSTASH_REDIS_REST_URL: httpsOrLocalUrl,
    UPSTASH_REDIS_REST_TOKEN: nonEmpty,
  })
  .superRefine((env, ctx) => {
    if (env.ATTESTER_MODE === "fixture" && env.SOLANA_CLUSTER === "mainnet-beta") {
      ctx.addIssue({
        code: "custom",
        path: ["ATTESTER_MODE"],
        message: "fixture mode is refused when SOLANA_CLUSTER=mainnet-beta",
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
export function parseServerEnv(raw: Readonly<Record<string, string | undefined>>): ServerEnv {
  const result = serverEnvSchema.safeParse(raw);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const name = issue.path.join(".") || "(env)";
    // Zod words a missing key differently per type (string, enum, url); report it uniformly.
    const missing = issue.path.length === 1 && raw[name] === undefined;
    return `${name}: ${missing ? "is required" : issue.message}`;
  });
  throw new EnvError(issues);
}
