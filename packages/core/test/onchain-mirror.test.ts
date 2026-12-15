/**
 * Guards against drift between the program's constants.rs and the
 * TypeScript mirrors in src/onchain.ts and src/clusters.ts.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLUSTER_INFO, LOCALNET_GENESIS_HASH_ASCII } from "../src/clusters";
import { ATTESTATION, GUARDS } from "../src/config";
import * as onchain from "../src/onchain";

const CONSTANTS_RS = fileURLToPath(
  new URL("../../../programs/midpoint/src/constants.rs", import.meta.url),
);
const source = readFileSync(CONSTANTS_RS, "utf8");

/** Evaluates a Rust integer constant: digits, underscores and `*` products only. */
function rustInt(name: string): bigint {
  const match = new RegExp(`pub const ${name}: \\w+ = ([0-9_*\\s]+);`).exec(source);
  if (!match?.[1]) throw new Error(`integer constant ${name} not found in constants.rs`);
  return match[1]
    .split("*")
    .map((factor) => BigInt(factor.replaceAll("_", "").trim()))
    .reduce((product, factor) => product * factor, 1n);
}

function rustBytes(name: string): string {
  const match = new RegExp(`pub const ${name}: &\\[u8\\] = b"([^"]*)";`).exec(source);
  if (!match?.[1]) throw new Error(`byte-string constant ${name} not found in constants.rs`);
  return match[1];
}

describe("constants.rs mirror", () => {
  const integers = [
    "MAX_ATTESTATION_TTL_SECS",
    "MAX_FUTURE_SKEW_SECS",
    "MAX_ATTESTATION_AGE_SECS",
    "MIN_LIQUIDITY_USD_CENTS",
    "ATTESTER_ROTATION_DELAY_SECS",
    "MAX_DISCOUNT_BPS",
    "MAX_DEAL_DURATION_SECS",
    "MAX_TOKEN_DECIMALS",
    "USDC_DECIMALS",
    "WINDOW_SECS",
    "METHOD_CANDLE_ESTIMATE",
    "MESSAGE_VERSION",
    "MESSAGE_LEN",
    "MAX_PRICE_E18",
    "BPS_DENOMINATOR",
  ] as const;

  it.each(integers)("%s matches", (name) => {
    expect(BigInt(onchain[name])).toBe(rustInt(name));
  });

  it("METHOD_CANDLE_VWAP_BOUND matches constants.rs once the program declares it", () => {
    expect(onchain.METHOD_CANDLE_VWAP_BOUND).toBe(2);
    expect(ATTESTATION.METHOD_CANDLE_VWAP_BOUND).toBe(onchain.METHOD_CANDLE_VWAP_BOUND);
    if (source.includes("METHOD_CANDLE_VWAP_BOUND")) expect(rustInt("METHOD_CANDLE_VWAP_BOUND")).toBe(2n);
  });

  it("the on-chain liquidity floor is the signer's liquidity guard", () => {
    expect(onchain.MIN_LIQUIDITY_USD_CENTS).toBe(GUARDS.MIN_TOTAL_LIQUIDITY_USD * 100);
  });

  it("the signer's attestation lifetime fits the on-chain limits", () => {
    expect(ATTESTATION.TTL_SECS).toBeLessThanOrEqual(onchain.MAX_ATTESTATION_TTL_SECS);
    expect(ATTESTATION.TTL_SECS).toBeLessThanOrEqual(onchain.MAX_ATTESTATION_AGE_SECS);
  });

  it("domain tag matches", () => {
    expect(source).toContain('pub const DOMAIN_TAG: [u8; 16] = *b"MIDPOINT_ATTEST\\0";');
    expect(onchain.DOMAIN_TAG).toHaveLength(16);
    expect(new TextDecoder().decode(onchain.DOMAIN_TAG)).toBe("MIDPOINT_ATTEST\0");
  });

  it("PDA seeds match", () => {
    expect(rustBytes("CONFIG_SEED")).toBe(onchain.SEEDS.CONFIG);
    expect(rustBytes("DEAL_SEED")).toBe(onchain.SEEDS.DEAL);
    expect(rustBytes("VAULT_SEED")).toBe(onchain.SEEDS.VAULT);
  });

  it("cluster genesis hashes and USDC mints match", () => {
    for (const cluster of ["mainnet-beta", "devnet"] as const) {
      expect(source).toContain(`pubkey!("${CLUSTER_INFO[cluster].genesisHash}").to_bytes()`);
      expect(source).toContain(`pubkey!("${CLUSTER_INFO[cluster].usdcMint}")`);
    }
    expect(source).toContain(`*b"${LOCALNET_GENESIS_HASH_ASCII}"`);
    expect(source).toContain(CLUSTER_INFO.localnet.genesisHash);
    expect(source).toContain(`pubkey!("${CLUSTER_INFO.localnet.usdcMint}")`);
  });
});
