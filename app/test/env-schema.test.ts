import { describe, expect, it } from "vitest";
import { base58Encode } from "@midpoint/core/base58";
import { keypairSigner } from "@midpoint/core/attest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { attesterSecretKey, EnvError, parseServerEnv } from "@/server/env-schema";

// A syntactically valid 64-byte secret (all 0x01), built at runtime so no
// secret-shaped literal is committed for the secret scanner to flag.
const FAKE_SECRET = base58Encode(new Uint8Array(64).fill(1));

const VALID = {
  SOLANA_CLUSTER: "devnet",
  NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
  RPC_URL: "https://devnet.example-rpc.com/?api-key=server-only",
  NEXT_PUBLIC_RPC_URL: "https://api.devnet.solana.com",
  NEXT_PUBLIC_PROGRAM_ID: "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC",
  NEXT_PUBLIC_APP_URL: "http://localhost:3000",
  COINGECKO_API_KEY: "test-coingecko",
  JUPITER_API_KEY: "test-jupiter",
  ATTESTER_SECRET_KEY: FAKE_SECRET,
  ATTESTER_MODE: "fixture",
  DATABASE_URL: "postgres://user:pass@localhost:5432/midpoint",
  UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "test-token",
} as const;

function issuesFor(env: Record<string, string | undefined>): string[] {
  try {
    parseServerEnv(env);
    return [];
  } catch (error) {
    if (error instanceof EnvError) return [...error.issues];
    throw error;
  }
}

describe("parseServerEnv", () => {
  it("accepts a complete devnet configuration", () => {
    expect(parseServerEnv(VALID).SOLANA_CLUSTER).toBe("devnet");
  });

  const ALWAYS_REQUIRED = [
    "SOLANA_CLUSTER",
    "NEXT_PUBLIC_SOLANA_CLUSTER",
    "RPC_URL",
    "NEXT_PUBLIC_RPC_URL",
    "NEXT_PUBLIC_PROGRAM_ID",
    "NEXT_PUBLIC_APP_URL",
    "ATTESTER_MODE",
  ];

  it("lists every missing variable by name", () => {
    const issues = issuesFor({});
    for (const name of ALWAYS_REQUIRED) expect(issues).toContain(`${name}: is required`);
    expect(issues).toContain("ATTESTER_SECRET_KEY: is required (or ATTESTER_SEED)");
  });

  it("accepts the attester key as a base64 seed, deriving the same key pair", () => {
    // Seed of all 0x01: the same key as FAKE_SECRET's first half.
    const seed = Buffer.from(new Uint8Array(32).fill(1)).toString("base64");
    const env = parseServerEnv({ ...VALID, ATTESTER_SECRET_KEY: undefined, ATTESTER_SEED: seed });
    const fromSeed = attesterSecretKey(env);
    expect(fromSeed.slice(0, 32)).toEqual(new Uint8Array(32).fill(1));
    expect(fromSeed.slice(32)).toEqual(ed25519.getPublicKey(new Uint8Array(32).fill(1)));
    // keypairSigner checks the halves agree, so this also proves the derivation.
    expect(() => keypairSigner(fromSeed)).not.toThrow();
  });

  it("refuses a malformed seed, and both forms at once", () => {
    const seed = Buffer.from(new Uint8Array(32).fill(1)).toString("base64");
    const without = { ...VALID, ATTESTER_SECRET_KEY: undefined };
    for (const bad of [seed.slice(0, -2), Buffer.from(new Uint8Array(31)).toString("base64"), seed.replace("A", "-")]) {
      expect(issuesFor({ ...without, ATTESTER_SEED: bad })).toEqual(["ATTESTER_SEED: must be a base64 32-byte Ed25519 seed"]);
    }
    expect(issuesFor({ ...VALID, ATTESTER_SEED: seed })).toEqual([
      "ATTESTER_SECRET_KEY: set ATTESTER_SECRET_KEY or ATTESTER_SEED, not both",
    ]);
  });

  it("defaults the app URL to Render's service URL", () => {
    const render = { ...VALID, NEXT_PUBLIC_APP_URL: undefined, RENDER_EXTERNAL_URL: "https://midpoint-x.onrender.com" };
    expect(parseServerEnv(render).NEXT_PUBLIC_APP_URL).toBe("https://midpoint-x.onrender.com");
  });

  it("keeps the browser on the signer's cluster", () => {
    expect(issuesFor({ ...VALID, NEXT_PUBLIC_SOLANA_CLUSTER: "mainnet-beta" })).toEqual([
      "NEXT_PUBLIC_SOLANA_CLUSTER: must equal SOLANA_CLUSTER: the browser and the signer must use the same cluster",
    ]);
  });

  it("defaults the app URL to Vercel's production domain, never over an explicit one", () => {
    const vercel = { ...VALID, NEXT_PUBLIC_APP_URL: undefined, VERCEL_PROJECT_PRODUCTION_URL: "midpoint-x.vercel.app" };
    expect(parseServerEnv(vercel).NEXT_PUBLIC_APP_URL).toBe("https://midpoint-x.vercel.app");
    expect(parseServerEnv({ ...vercel, NEXT_PUBLIC_APP_URL: "https://midpoint.example" }).NEXT_PUBLIC_APP_URL).toBe(
      "https://midpoint.example",
    );
    expect(issuesFor({ ...VALID, NEXT_PUBLIC_APP_URL: undefined })).toEqual(["NEXT_PUBLIC_APP_URL: is required"]);
  });

  it("treats empty values as unset", () => {
    expect(issuesFor({ ...VALID, UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: " " })).toEqual([]);
    expect(issuesFor({ ...VALID, ATTESTER_SECRET_KEY: "" })).toEqual(["ATTESTER_SECRET_KEY: is required (or ATTESTER_SEED)"]);
  });

  it("requires Postgres only in production, with Upstash optional", () => {
    const PUBLIC_URL = { NEXT_PUBLIC_APP_URL: "https://midpoint.example" };
    const dev = { ...VALID, ...PUBLIC_URL, DATABASE_URL: undefined, UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined };
    expect(issuesFor(dev)).toEqual([]);
    const PROD = { NODE_ENV: "production", TRUSTED_PROXY: "cloudflare" } as const;
    expect(issuesFor({ ...dev, ...PROD })).toEqual(["DATABASE_URL: is required in production"]);
    // Upstash alone does not hold the attestation log.
    expect(issuesFor({ ...VALID, ...PUBLIC_URL, DATABASE_URL: undefined, ...PROD })).toEqual([
      "DATABASE_URL: is required in production",
    ]);
    // Postgres alone also holds the rate limits.
    expect(issuesFor({ ...VALID, ...PUBLIC_URL, UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined, ...PROD })).toEqual([]);
    expect(issuesFor({ ...VALID, ...PUBLIC_URL, ...PROD })).toEqual([]);
    expect(issuesFor({ ...VALID, UPSTASH_REDIS_REST_TOKEN: undefined })).toEqual([
      "UPSTASH_REDIS_REST_TOKEN: UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together",
    ]);
  });

  it("needs the CoinGecko key only in live mode, and never the Jupiter key", () => {
    expect(issuesFor({ ...VALID, COINGECKO_API_KEY: undefined, JUPITER_API_KEY: undefined })).toEqual([]);
    expect(issuesFor({ ...VALID, COINGECKO_API_KEY: undefined, ATTESTER_MODE: "live" })).toEqual([
      "COINGECKO_API_KEY: is required when ATTESTER_MODE=live",
    ]);
  });

  it("refuses fixture mode on mainnet", () => {
    expect(issuesFor({ ...VALID, SOLANA_CLUSTER: "mainnet-beta", NEXT_PUBLIC_SOLANA_CLUSTER: "mainnet-beta" })).toEqual([
      "ATTESTER_MODE: fixture mode is refused when SOLANA_CLUSTER=mainnet-beta",
    ]);
    expect(
      issuesFor({ ...VALID, SOLANA_CLUSTER: "mainnet-beta", NEXT_PUBLIC_SOLANA_CLUSTER: "mainnet-beta", ATTESTER_MODE: "live" }),
    ).toEqual([]);
  });

  it("keeps the paid RPC endpoint out of the browser", () => {
    expect(issuesFor({ ...VALID, NEXT_PUBLIC_RPC_URL: VALID.RPC_URL })).toEqual(
      expect.arrayContaining([expect.stringMatching(/^NEXT_PUBLIC_RPC_URL: must not equal RPC_URL/)]),
    );
    expect(issuesFor({ ...VALID, NEXT_PUBLIC_RPC_URL: "https://rpc.example.com/?api_key=abc" })).toEqual([
      expect.stringMatching(/^NEXT_PUBLIC_RPC_URL: must not carry an API key/),
    ]);
  });

  it("S19: compares the browser and server RPC URLs as endpoints, not strings", () => {
    const server = "https://rpc.example.com/v1/server-only-token";
    for (const browser of [
      "https://RPC.Example.COM/v1/server-only-token",
      "https://rpc.example.com:443/v1/server-only-token",
      "https://rpc.example.com/v1/server-only-token/",
      "https://rpc.example.com/v1/server-only-token?x=1",
    ]) {
      expect(issuesFor({ ...VALID, RPC_URL: server, NEXT_PUBLIC_RPC_URL: browser }), browser).toEqual([
        "NEXT_PUBLIC_RPC_URL: must not equal RPC_URL: the paid RPC endpoint never reaches the browser",
      ]);
    }
    // A different path or host is a different endpoint.
    expect(issuesFor({ ...VALID, RPC_URL: server, NEXT_PUBLIC_RPC_URL: "https://rpc.example.com/public" })).toEqual([]);
    expect(issuesFor({ ...VALID, RPC_URL: server, NEXT_PUBLIC_RPC_URL: "https://api.devnet.solana.com/" })).toEqual([]);
  });

  it("S18: refuses .env.example placeholders", () => {
    for (const [name, value] of [
      ["COINGECKO_API_KEY", "REPLACE_ME"],
      ["JUPITER_API_KEY", "replace-me"],
      ["JUPITER_API_KEY", "<your key>"],
      ["UPSTASH_REDIS_REST_TOKEN", "your-token"],
      ["RPC_URL", "https://devnet.helius-rpc.com/?api-key=REPLACE_ME"],
      ["DATABASE_URL", "postgres://user:password@host:5432/midpoint"],
    ] as const) {
      expect(issuesFor({ ...VALID, [name]: value }), name).toEqual([expect.stringMatching(new RegExp(`^${name}: .*placeholder`))]);
    }
    // A key-shaped value, built at runtime so the secret scanner has nothing to flag.
    expect(issuesFor({ ...VALID, COINGECKO_API_KEY: ["CG", "a1".repeat(8)].join("-") })).toEqual([]);
  });

  it("S18: catches API keys in the browser's RPC URL wherever they sit", () => {
    for (const url of [
      "https://devnet.helius-rpc.com/?api-key=abc",
      "https://rpc.example.com/?token=abc",
      `https://solana-devnet.g.alchemy.com/v2/${"Ab3d".repeat(6)}`,
      `https://example.solana-devnet.quiknode.pro/${"0123abcd".repeat(4)}/`,
      "https://midpoint-devnet.rpcpool.com/3f2c9a1e-7b4d-4e8f-9a6b-1c2d3e4f5a6b",
      "https://user:secret@rpc.example.com/",
    ]) {
      expect(issuesFor({ ...VALID, NEXT_PUBLIC_RPC_URL: url }), url).toEqual([expect.stringMatching(/^NEXT_PUBLIC_RPC_URL: must not carry an API key/)]);
    }
    for (const url of ["https://api.devnet.solana.com", "https://midpoint.example/api/rpc", "https://rpc.example.com/solana/devnet"]) {
      expect(issuesFor({ ...VALID, NEXT_PUBLIC_RPC_URL: url }), url).toEqual([]);
    }
  });

  it("S18: applies production rules on Render or Vercel even without NODE_ENV", () => {
    const hosted = { ...VALID, NEXT_PUBLIC_APP_URL: "https://midpoint.example" };
    expect(issuesFor({ ...hosted, DATABASE_URL: undefined, RENDER: "true" })).toEqual(["DATABASE_URL: is required in production"]);
    expect(issuesFor({ ...hosted, DATABASE_URL: undefined, VERCEL: "1" })).toEqual(["DATABASE_URL: is required in production"]);
    expect(issuesFor({ ...hosted, RENDER: "true", RPC_URL: "http://127.0.0.1:8899" })).toEqual([
      "RPC_URL: must not be localhost on a deployed host",
    ]);
  });

  it("S18: refuses a localhost app URL in production", () => {
    expect(issuesFor({ ...VALID, NODE_ENV: "production", TRUSTED_PROXY: "cloudflare" })).toEqual([
      "NEXT_PUBLIC_APP_URL: must be the public URL in production, not localhost",
    ]);
    expect(issuesFor({ ...VALID, RENDER: "true" })).toEqual(["NEXT_PUBLIC_APP_URL: must be the public URL in production, not localhost"]);
    // A fully local production build (local validator, as in end-to-end tests) is allowed off a host,
    // with the shared rate-limit bucket accepted explicitly.
    const local = { ...VALID, NODE_ENV: "production", RPC_URL: "http://127.0.0.1:8899", TRUSTED_PROXY: "none", ALLOW_SHARED_RATE_LIMIT: "1" };
    expect(issuesFor(local)).toEqual([]);
  });

  it("S9: in production off Render and Vercel, TRUSTED_PROXY must be set, and none accepted explicitly", () => {
    const prod = { ...VALID, NEXT_PUBLIC_APP_URL: "https://midpoint.example", NODE_ENV: "production" };
    expect(issuesFor(prod)).toEqual([
      "TRUSTED_PROXY: is required in production off Render and Vercel: render, vercel, cloudflare, or none with ALLOW_SHARED_RATE_LIMIT=1",
    ]);
    expect(issuesFor({ ...prod, TRUSTED_PROXY: "none" })).toEqual([
      "TRUSTED_PROXY: none makes every client share one rate-limit bucket; in production also set ALLOW_SHARED_RATE_LIMIT=1 to accept that",
    ]);
    expect(issuesFor({ ...prod, TRUSTED_PROXY: "none", ALLOW_SHARED_RATE_LIMIT: "1" })).toEqual([]);
    for (const proxy of ["render", "vercel", "cloudflare"]) expect(issuesFor({ ...prod, TRUSTED_PROXY: proxy })).toEqual([]);
    // The platforms are detected.
    expect(issuesFor({ ...prod, RENDER: "true" })).toEqual([]);
    expect(issuesFor({ ...prod, VERCEL: "1" })).toEqual([]);
    // Render with an explicit none still needs the opt-in.
    expect(issuesFor({ ...prod, RENDER: "true", TRUSTED_PROXY: "none" })).toHaveLength(1);
    // Development is unchanged.
    expect(issuesFor({ ...VALID })).toEqual([]);
  });

  it("rejects malformed keys and addresses", () => {
    expect(issuesFor({ ...VALID, ATTESTER_SECRET_KEY: "too-short" })).toEqual([
      "ATTESTER_SECRET_KEY: must be a base58 64-byte Ed25519 secret key",
    ]);
    expect(issuesFor({ ...VALID, NEXT_PUBLIC_PROGRAM_ID: "0xdeadbeef" })).toEqual(["NEXT_PUBLIC_PROGRAM_ID: must be a base58 address"]);
  });

  it("rejects localnet and unknown clusters for the web app", () => {
    expect(issuesFor({ ...VALID, SOLANA_CLUSTER: "localnet" })).toHaveLength(1);
    expect(issuesFor({ ...VALID, SOLANA_CLUSTER: "mainnet" })).toHaveLength(1);
  });

  it("requires https except for localhost", () => {
    expect(issuesFor({ ...VALID, RPC_URL: "http://rpc.example.com" })).toEqual([
      "RPC_URL: must be https (plain http is allowed only for localhost)",
    ]);
  });

  it("never includes secret values in error messages", () => {
    const secret = "CG-supersecretvalue0123456789";
    const error = (() => {
      try {
        parseServerEnv({ ...VALID, COINGECKO_API_KEY: secret, SOLANA_CLUSTER: "nope" });
      } catch (caught) {
        return caught as Error;
      }
      throw new Error("expected EnvError");
    })();
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain(FAKE_SECRET);
  });
});
