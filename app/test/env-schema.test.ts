import { describe, expect, it } from "vitest";
import { base58Encode } from "@midpoint/core/base58";
import { EnvError, parseServerEnv } from "@/server/env-schema";

// A syntactically valid 64-byte secret (all 0x01), built at runtime so no
// secret-shaped literal is committed for the secret scanner to flag.
const FAKE_SECRET = base58Encode(new Uint8Array(64).fill(1));

const VALID = {
  SOLANA_CLUSTER: "devnet",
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

  it("lists every missing variable by name", () => {
    const issues = issuesFor({});
    for (const name of Object.keys(VALID)) {
      expect(issues).toContain(`${name}: is required`);
    }
  });

  it("refuses fixture mode on mainnet", () => {
    expect(issuesFor({ ...VALID, SOLANA_CLUSTER: "mainnet-beta" })).toEqual([
      "ATTESTER_MODE: fixture mode is refused when SOLANA_CLUSTER=mainnet-beta",
    ]);
    expect(issuesFor({ ...VALID, SOLANA_CLUSTER: "mainnet-beta", ATTESTER_MODE: "live" })).toEqual([]);
  });

  it("keeps the paid RPC endpoint out of the browser", () => {
    expect(issuesFor({ ...VALID, NEXT_PUBLIC_RPC_URL: VALID.RPC_URL })).toEqual(
      expect.arrayContaining([expect.stringMatching(/^NEXT_PUBLIC_RPC_URL: must not equal RPC_URL/)]),
    );
    expect(
      issuesFor({ ...VALID, NEXT_PUBLIC_RPC_URL: "https://rpc.example.com/?api_key=abc" }),
    ).toEqual([expect.stringMatching(/^NEXT_PUBLIC_RPC_URL: must not carry an API key/)]);
  });

  it("rejects malformed keys and addresses", () => {
    expect(issuesFor({ ...VALID, ATTESTER_SECRET_KEY: "too-short" })).toEqual([
      "ATTESTER_SECRET_KEY: must be a base58 64-byte Ed25519 secret key",
    ]);
    expect(issuesFor({ ...VALID, NEXT_PUBLIC_PROGRAM_ID: "0xdeadbeef" })).toEqual([
      "NEXT_PUBLIC_PROGRAM_ID: must be a base58 address",
    ]);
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
