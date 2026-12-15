import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { beforeEach, describe, expect, it } from "vitest";

import { base58Encode } from "@midpoint/core/base58";
import { ASSOCIATED_TOKEN_PROGRAM_ID, associatedTokenAddress } from "@midpoint/core/pda";
import { type AccountData, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { EnvError, faucetSettings, parseServerEnv } from "@/server/env-schema";
import { faucetNote } from "@/server/faucet-context";
import { memoryKv, memoryRateLimiter } from "@/server/limits";
import type { SignatureStatus } from "@/server/rpc";
import { type FaucetConfig, type FaucetDeps, faucetClaim, faucetInfo, resetFaucetCache } from "@/server/services/faucet";

import { bodyOf } from "./support/json";

const MINT = base58Encode(new Uint8Array(32).fill(41));
const WALLET = base58Encode(new Uint8Array(32).fill(42));
const WALLET2 = base58Encode(new Uint8Array(32).fill(43));
const SEED = new Uint8Array(32).fill(44);
const PAYER = Keypair.fromSeed(SEED);
const BLOCKHASH = base58Encode(new Uint8Array(32).fill(45));

function mintAccount(decimals: number): AccountData {
  const data = new Uint8Array(82);
  data[44] = decimals;
  data[45] = 1;
  return { owner: SPL_TOKEN_PROGRAM_ID, lamports: 1n, executable: false, data };
}

function tokenAccount(amount: bigint): AccountData {
  const data = new Uint8Array(165);
  Buffer.from(data.buffer).writeBigUInt64LE(amount, 64);
  return { owner: SPL_TOKEN_PROGRAM_ID, lamports: 2_039_280n, executable: false, data };
}

function harness(opts: { lamports?: bigint; tokens?: bigint; status?: SignatureStatus | null; config?: FaucetConfig | null } = {}) {
  const sent: Transaction[] = [];
  const source = associatedTokenAddress(PAYER.publicKey.toBase58(), MINT, SPL_TOKEN_PROGRAM_ID);
  const accounts = new Map<string, AccountData>([
    [MINT, mintAccount(6)],
    [PAYER.publicKey.toBase58(), { owner: SystemProgram.programId.toBase58(), lamports: opts.lamports ?? 5_000_000_000n, executable: false, data: new Uint8Array() }],
    [source, tokenAccount(opts.tokens ?? 1_000_000_000_000n)],
  ]);
  const status = opts.status === undefined ? { err: null, confirmationStatus: "confirmed" as const } : opts.status;
  const deps: FaucetDeps = {
    config:
      opts.config === undefined ? { payer: PAYER, mint: MINT, tokenAmount: 1_000_000_000n, lamports: 50_000_000n } : opts.config,
    rpc: {
      getMultipleAccounts: async (a) => a.map((x) => accounts.get(x) ?? null),
      getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100 }),
      sendTransaction: async (b64) => {
        const tx = Transaction.from(Buffer.from(b64, "base64"));
        sent.push(tx);
        return base58Encode(tx.signature!);
      },
      getSignatureStatuses: async () => [status],
      getBlockHeight: async () => 101,
    },
    kv: memoryKv(),
    limiter: memoryRateLimiter(100, 60_000),
    globalLimiter: memoryRateLimiter(100, 60_000),
    readLimiter: memoryRateLimiter(100, 60_000),
    sleep: async () => {},
    confirmTimeoutMs: 0,
    logError: () => {},
  };
  return { deps, sent };
}

const claim = (deps: FaucetDeps, wallet: string, ip = "198.51.100.1") => faucetClaim(deps, { body: { wallet }, ip });

beforeEach(() => resetFaucetCache());

describe("D: GET /api/faucet", () => {
  it("describes the faucet with display amounts", async () => {
    const { deps } = harness();
    const res = await faucetInfo(deps, { ip: "1" });
    expect(res.status).toBe(200);
    expect(bodyOf(res)).toEqual({ enabled: true, mint: MINT, tokenAmount: "1,000", sol: "0.05", cooldownHours: 24 });
  });

  it("says enabled: false when it is not configured, and POST is a 503 FaucetUnavailable", async () => {
    const { deps } = harness({ config: null });
    expect(bodyOf(await faucetInfo(deps, { ip: "1" }))).toEqual({ enabled: false, mint: null, tokenAmount: null, sol: null, cooldownHours: 24 });
    const res = await claim(deps, WALLET);
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("FaucetUnavailable");
  });
});

describe("D: POST /api/faucet", () => {
  it("sends SOL, creates the token account idempotently and transfers the token, signed by the faucet", async () => {
    const { deps, sent } = harness();
    const res = await claim(deps, WALLET);
    expect(res.status).toBe(200);
    expect(typeof bodyOf(res).signature).toBe("string");
    expect(sent).toHaveLength(1);
    const tx = sent[0]!;
    expect(tx.feePayer?.toBase58()).toBe(PAYER.publicKey.toBase58());
    expect(tx.verifySignatures()).toBe(true);
    const [sol, ata, transfer] = tx.instructions;
    expect(sol!.programId.toBase58()).toBe(SystemProgram.programId.toBase58());
    expect(sol!.keys[1]!.pubkey.toBase58()).toBe(WALLET);
    expect(sol!.data.readBigUInt64LE(4)).toBe(50_000_000n);
    expect(ata!.programId.toBase58()).toBe(ASSOCIATED_TOKEN_PROGRAM_ID);
    expect([...ata!.data]).toEqual([1]); // CreateIdempotent
    const destination = associatedTokenAddress(WALLET, MINT, SPL_TOKEN_PROGRAM_ID);
    expect(transfer!.programId.toBase58()).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(transfer!.data[0]).toBe(12); // TransferChecked
    expect(transfer!.data.readBigUInt64LE(1)).toBe(1_000_000_000n);
    expect(transfer!.data[9]).toBe(6);
    expect(transfer!.keys[2]!.pubkey.toBase58()).toBe(destination);
  });

  it("allows one claim per wallet and one per IP per 24 hours", async () => {
    const { deps } = harness();
    expect((await claim(deps, WALLET, "198.51.100.1")).status).toBe(200);
    const sameWallet = await claim(deps, WALLET, "198.51.100.2");
    expect(sameWallet.status).toBe(429);
    expect(bodyOf(sameWallet).error.code).toBe("FaucetCooldown");
    expect(Number(sameWallet.headers?.["retry-after"])).toBeGreaterThan(23 * 3600);
    const sameIp = await claim(deps, WALLET2, "198.51.100.1");
    expect(sameIp.status).toBe(429);
    // The refused wallet claim did not hold the second IP: another wallet from it still works.
    expect((await claim(deps, WALLET2, "198.51.100.2")).status).toBe(200);
  });

  it("refuses when the faucet is low, and releases the claims", async () => {
    for (const low of [{ lamports: 50_000_000n }, { tokens: 1n }]) {
      const { deps, sent } = harness(low);
      const res = await claim(deps, WALLET);
      expect(res.status).toBe(503);
      expect(bodyOf(res).error.code).toBe("FaucetEmpty");
      expect(sent).toHaveLength(0);
      expect(await deps.kv.get(`faucet:claim:wallet:${WALLET}`)).toBeNull();
    }
  });

  it("releases the claims when the transaction fails on chain or expires, so the user can retry", async () => {
    for (const status of [{ err: { InstructionError: [2, "Custom"] }, confirmationStatus: "confirmed" as const }, null]) {
      const { deps } = harness({ status });
      const res = await claim(deps, WALLET);
      expect(res.status).toBe(502);
      expect(bodyOf(res).error.code).toBe("FaucetFailed");
      expect(await deps.kv.get(`faucet:claim:wallet:${WALLET}`)).toBeNull();
      expect(await deps.kv.get("faucet:claim:ip:198.51.100.1")).toBeNull();
    }
  });

  it("answers 202 with the signature when it is still in flight, keeping the claim", async () => {
    const { deps } = harness({ status: { err: null, confirmationStatus: "processed" } });
    deps.rpc.getBlockHeight = async () => 50;
    const res = await claim(deps, WALLET);
    expect(res.status).toBe(202);
    expect(bodyOf(res).pending).toBe(true);
    expect(await deps.kv.get(`faucet:claim:wallet:${WALLET}`)).not.toBeNull();
  });

  it("validates the body and refuses the faucet's own wallet", async () => {
    const { deps } = harness();
    for (const body of [null, [], {}, { wallet: "nope" }, { wallet: WALLET, extra: 1 }]) {
      expect((await faucetClaim(deps, { body, ip: "1" })).status).toBe(400);
    }
    expect((await claim(deps, PAYER.publicKey.toBase58())).status).toBe(400);
  });

  it("rate limits attempts per IP and caps claims globally", async () => {
    const perIp = harness();
    perIp.deps.limiter = memoryRateLimiter(1, 60_000);
    expect((await claim(perIp.deps, WALLET, "1")).status).toBe(200);
    expect(bodyOf(await claim(perIp.deps, WALLET2, "1")).error.code).toBe("RateLimited");
    const global = harness();
    global.deps.globalLimiter = memoryRateLimiter(1, 60_000);
    expect((await claim(global.deps, WALLET, "1")).status).toBe(200);
    const busy = await claim(global.deps, WALLET2, "2");
    expect(bodyOf(busy).error.code).toBe("FaucetBusy");
    expect(await global.deps.kv.get(`faucet:claim:wallet:${WALLET2}`)).toBeNull();
  });
});

describe("D: faucet configuration", () => {
  const SEED_B64 = Buffer.from(SEED).toString("base64");
  const BASE = {
    SOLANA_CLUSTER: "devnet",
    NEXT_PUBLIC_SOLANA_CLUSTER: "devnet",
    RPC_URL: "https://devnet.example-rpc.com/?api-key=server-only",
    NEXT_PUBLIC_RPC_URL: "https://api.devnet.solana.com",
    NEXT_PUBLIC_PROGRAM_ID: "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC",
    NEXT_PUBLIC_APP_URL: "http://localhost:3000",
    ATTESTER_SEED: Buffer.from(new Uint8Array(32).fill(1)).toString("base64"),
    ATTESTER_MODE: "fixture",
  };
  const issues = (env: Record<string, string>) => {
    try {
      parseServerEnv(env);
      return [];
    } catch (e) {
      if (e instanceof EnvError) return [...e.issues];
      throw e;
    }
  };

  it("is on only with the seed, mint and amount, and off on mainnet", () => {
    const full = { ...BASE, FAUCET_SECRET_SEED: SEED_B64, FAUCET_TOKEN_MINT: MINT, FAUCET_TOKEN_AMOUNT: "1000000000" };
    const env = parseServerEnv(full);
    expect(faucetSettings(env)).toEqual({ seedBase64: SEED_B64, mint: MINT, tokenAmount: 1_000_000_000n, lamports: 50_000_000n });
    expect(faucetSettings(parseServerEnv({ ...BASE, FAUCET_SECRET_SEED: SEED_B64 }))).toBeNull();
    expect(faucetSettings({ ...env, SOLANA_CLUSTER: "mainnet-beta" })).toBeNull();
  });

  it("refuses any FAUCET_ variable on mainnet, a mint without an amount, and the attester's own seed", () => {
    const mainnet = { ...BASE, SOLANA_CLUSTER: "mainnet-beta", NEXT_PUBLIC_SOLANA_CLUSTER: "mainnet-beta", ATTESTER_MODE: "live", COINGECKO_API_KEY: "k" };
    expect(issues({ ...mainnet, FAUCET_SECRET_SEED: SEED_B64 })).toEqual([
      "FAUCET_SECRET_SEED: the test faucet is devnet only; unset every FAUCET_ variable when SOLANA_CLUSTER=mainnet-beta",
    ]);
    expect(issues({ ...BASE, FAUCET_TOKEN_MINT: MINT })).toEqual(["FAUCET_TOKEN_AMOUNT: FAUCET_TOKEN_MINT and FAUCET_TOKEN_AMOUNT must be set together"]);
    expect(issues({ ...BASE, FAUCET_SECRET_SEED: BASE.ATTESTER_SEED })).toEqual(["FAUCET_SECRET_SEED: must not be the attester's seed"]);
    expect(issues({ ...BASE, FAUCET_SECRET_SEED: "short" })).toEqual(["FAUCET_SECRET_SEED: must be a base64 32-byte Ed25519 seed"]);
    expect(issues({ ...BASE, FAUCET_TOKEN_MINT: MINT, FAUCET_TOKEN_AMOUNT: "0" })).toEqual([
      "FAUCET_TOKEN_AMOUNT: must be a positive integer in base units",
    ]);
  });

  it("logs the faucet wallet's public key at startup, so the operator can fund it", () => {
    const env = parseServerEnv({ ...BASE, FAUCET_SECRET_SEED: SEED_B64, FAUCET_TOKEN_MINT: MINT, FAUCET_TOKEN_AMOUNT: "1" });
    const note = faucetNote(env);
    expect(note).toContain(PAYER.publicKey.toBase58());
    expect(note).not.toContain(SEED_B64);
    expect(faucetNote(parseServerEnv(BASE))).toBe("faucet off");
  });
});
