import "server-only";

/**
 * Devnet test faucet, so anyone trying Midpoint (judges included) can fund a
 * wallet in one click:
 *
 *   GET  /api/faucet   { enabled, mint, tokenAmount, sol, cooldownHours }
 *   POST /api/faucet   { "wallet": "<address>" } -> { signature }
 *
 * One transaction from the faucet wallet: a little devnet SOL, the recipient's
 * associated token account for the test token (created idempotently), and a
 * fixed amount of the test token. Limits, kept in the shared store so every
 * instance agrees: one claim per wallet and one per IP per 24 hours, a few
 * requests per minute per IP, and a global per-minute cap. A claim that
 * definitely moved nothing (refused, failed on chain, expired) is released.
 * Devnet only: the environment schema refuses any FAUCET_ variable on mainnet.
 */
import { randomBytes } from "node:crypto";

import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { createAssociatedTokenAccountIdempotent } from "@midpoint/core/instructions";
import { associatedTokenAddress } from "@midpoint/core/pda";
import { type AccountData, parseMint, RpcError, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@midpoint/core/solana";

import { formatUnits } from "@/lib/amounts";
import { toWeb3 } from "@/lib/tx";

import { ApiError, errorBody, errorResult, retryAfter, type ServiceResult } from "../http";
import type { KvStore, RateLimiter } from "../limits";
import { logEvent, logServerError } from "../observe";
import type { MultiAccountReader, SignatureStatus } from "../rpc";
import { limited, READ_PER_IP_PER_MINUTE } from "./attestation";

export const FAUCET_COOLDOWN_HOURS = 24;
const COOLDOWN_MS = FAUCET_COOLDOWN_HOURS * 3_600_000;
/** Claim attempts per IP per minute (each claim is then once per 24 h). */
export const FAUCET_PER_IP_PER_MINUTE = 5;
/** Claims per minute across every client and instance. */
export const FAUCET_GLOBAL_PER_MINUTE = 10;
/**
 * SOL the faucet keeps back beyond each claim: rent for the recipient's token
 * account (about 0.00204 SOL) and the fee, with margin. Below it, claims stop.
 */
export const FAUCET_SOL_RESERVE_LAMPORTS = 10_000_000n;
const CONFIRM_TIMEOUT_MS = 30_000;
const CONFIRM_POLL_MS = 1_000;

export interface FaucetConfig {
  /** The faucet wallet. */
  payer: Keypair;
  mint: string;
  /** Base units of the test token per claim. */
  tokenAmount: bigint;
  lamports: bigint;
}

export interface FaucetRpc extends MultiAccountReader {
  getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  sendTransaction(base64: string): Promise<string>;
  getSignatureStatuses(signatures: readonly string[]): Promise<(SignatureStatus | null)[]>;
  getBlockHeight(): Promise<number>;
}

export interface FaucetDeps {
  /** Null when the faucet is not configured (or on mainnet). */
  config: FaucetConfig | null;
  rpc: FaucetRpc;
  kv: KvStore;
  /** Per IP: FAUCET_PER_IP_PER_MINUTE. */
  limiter: RateLimiter;
  /** One key for everyone: FAUCET_GLOBAL_PER_MINUTE. */
  globalLimiter: RateLimiter;
  /** For GET: the read limit. */
  readLimiter: RateLimiter;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  confirmTimeoutMs?: number;
  pollMs?: number;
  logError?: (e: unknown) => void;
}

const unavailable = () => new ApiError(503, "FaucetUnavailable", "the test faucet is not available on this server");

/** The test token's program and decimals, read once per process per mint. */
const mintInfo = new Map<string, Promise<{ program: string; decimals: number }>>();

/** For tests: forget cached mint reads. */
export function resetFaucetCache(): void {
  mintInfo.clear();
}

function readMint(deps: FaucetDeps, mint: string): Promise<{ program: string; decimals: number }> {
  let info = mintInfo.get(mint);
  if (!info) {
    info = (async () => {
      const [account] = await deps.rpc.getMultipleAccounts([mint]);
      if (!account || (account.owner !== SPL_TOKEN_PROGRAM_ID && account.owner !== TOKEN_2022_PROGRAM_ID)) {
        throw new ApiError(503, "FaucetUnavailable", "the faucet's test token does not exist on this cluster");
      }
      return { program: account.owner, decimals: parseMint(account.owner, account.data).decimals };
    })();
    mintInfo.set(mint, info);
    info.catch(() => {
      if (mintInfo.get(mint) === info) mintInfo.delete(mint);
    });
  }
  return info;
}

export async function faucetInfo(deps: FaucetDeps, req: { ip: string }): Promise<ServiceResult> {
  try {
    const blocked = await limited(deps.readLimiter, `faucet-info:${req.ip}`, READ_PER_IP_PER_MINUTE);
    if (blocked) return blocked;
    const c = deps.config;
    if (!c) return { status: 200, body: { enabled: false, mint: null, tokenAmount: null, sol: null, cooldownHours: FAUCET_COOLDOWN_HOURS } };
    const { decimals } = await readMint(deps, c.mint);
    return {
      status: 200,
      body: {
        enabled: true,
        mint: c.mint,
        tokenAmount: formatUnits(c.tokenAmount, decimals),
        sol: formatUnits(c.lamports, 9),
        cooldownHours: FAUCET_COOLDOWN_HOURS,
      },
    };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}

/** `{"wallet": "<address>"}` and nothing else. */
export function parseFaucetBody(body: unknown): string {
  const shape = 'body must be a JSON object: {"wallet": "<wallet address>"}';
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "InvalidRequest", shape);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "wallet") throw new ApiError(400, "InvalidRequest", shape);
  const wallet = (body as { wallet: unknown }).wallet;
  if (typeof wallet !== "string" || !isBase58Pubkey(wallet)) throw new ApiError(400, "InvalidRequest", "wallet must be a base58 address");
  return wallet;
}

const claimKey = (kind: "wallet" | "ip", id: string) => `faucet:claim:${kind}:${id}`;

/** Holds the 24-hour claim for `key`, or says how long until it is free. */
async function takeClaim(deps: FaucetDeps, key: string, token: string, now: number): Promise<{ ok: true } | { ok: false; retrySecs: number }> {
  if (await deps.kv.setIfAbsent(key, `${token}:${now}`, COOLDOWN_MS)) return { ok: true };
  const held = await deps.kv.get(key);
  const at = Number(held?.split(":")[1]);
  const retrySecs = Number.isFinite(at) ? Math.max(1, Math.ceil((at + COOLDOWN_MS - now) / 1000)) : COOLDOWN_MS / 1000;
  return { ok: false, retrySecs };
}

function cooldown(what: "wallet" | "network address", retrySecs: number): ServiceResult {
  return {
    status: 429,
    body: errorBody("FaucetCooldown", `this ${what} already claimed test funds; one claim per ${FAUCET_COOLDOWN_HOURS} hours`),
    headers: retryAfter(retrySecs),
  };
}

/** SPL Token TransferChecked (instruction 12), for Token and Token-2022 alike. */
function transferChecked(p: {
  program: string;
  source: string;
  mint: string;
  destination: string;
  owner: string;
  amount: bigint;
  decimals: number;
}): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(12, 0);
  data.writeBigUInt64LE(p.amount, 1);
  data.writeUInt8(p.decimals, 9);
  return new TransactionInstruction({
    programId: new PublicKey(p.program),
    keys: [
      { pubkey: new PublicKey(p.source), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(p.mint), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(p.destination), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(p.owner), isSigner: true, isWritable: false },
    ],
    data,
  });
}

/** The u64 amount of an SPL token account (offset 64); 0 when there is none. */
function tokenBalance(account: AccountData | null): bigint {
  if (!account || account.data.length < 72) return 0n;
  return Buffer.from(account.data.buffer, account.data.byteOffset, account.data.byteLength).readBigUInt64LE(64);
}

export async function faucetClaim(deps: FaucetDeps, req: { body: unknown; ip: string }): Promise<ServiceResult> {
  const logError = deps.logError ?? logServerError;
  const nowMs = deps.nowMs ?? Date.now;
  const held: string[] = [];
  const token = randomBytes(16).toString("hex");
  const release = async () => {
    for (const key of held.splice(0)) {
      const value = await deps.kv.get(key).catch(() => null);
      if (value?.startsWith(`${token}:`)) await deps.kv.delIfEquals(key, value).catch(() => false);
    }
  };
  try {
    const c = deps.config;
    if (!c) throw unavailable();
    const wallet = parseFaucetBody(req.body);
    const payer = c.payer.publicKey.toBase58();
    if (wallet === payer) throw new ApiError(400, "InvalidRequest", "that is the faucet's own wallet");

    const blocked = await limited(deps.limiter, `faucet:${req.ip}`, FAUCET_PER_IP_PER_MINUTE);
    if (blocked) return blocked;

    const now = nowMs();
    const ipClaim = await takeClaim(deps, claimKey("ip", req.ip), token, now);
    if (!ipClaim.ok) return cooldown("network address", ipClaim.retrySecs);
    held.push(claimKey("ip", req.ip));
    const walletClaim = await takeClaim(deps, claimKey("wallet", wallet), token, now);
    if (!walletClaim.ok) {
      await release();
      return cooldown("wallet", walletClaim.retrySecs);
    }
    held.push(claimKey("wallet", wallet));

    const busy = await deps.globalLimiter.limit("faucet");
    if (!busy.ok) {
      await release();
      return {
        status: 429,
        body: errorBody("FaucetBusy", "the faucet is busy; try again in a minute"),
        headers: retryAfter(busy.retryAfterSecs),
      };
    }

    const { program, decimals } = await readMint(deps, c.mint);
    const source = associatedTokenAddress(payer, c.mint, program);
    const destination = associatedTokenAddress(wallet, c.mint, program);
    const [payerAccount, sourceAccount] = await deps.rpc.getMultipleAccounts([payer, source]);
    if ((payerAccount?.lamports ?? 0n) < c.lamports + FAUCET_SOL_RESERVE_LAMPORTS || tokenBalance(sourceAccount ?? null) < c.tokenAmount) {
      logEvent("warn", "faucet_low", {
        faucet: payer,
        lamports: payerAccount?.lamports ?? 0n,
        tokens: tokenBalance(sourceAccount ?? null),
      });
      throw new ApiError(503, "FaucetEmpty", "the test faucet is running low; the operator has been told", retryAfter(3600));
    }

    const { blockhash, lastValidBlockHeight } = await deps.rpc.getLatestBlockhash();
    const tx = new Transaction({ feePayer: c.payer.publicKey, blockhash, lastValidBlockHeight });
    if (c.lamports > 0n) {
      tx.add(SystemProgram.transfer({ fromPubkey: c.payer.publicKey, toPubkey: new PublicKey(wallet), lamports: c.lamports }));
    }
    tx.add(toWeb3(createAssociatedTokenAccountIdempotent({ payer, owner: wallet, mint: c.mint, tokenProgram: program })));
    tx.add(transferChecked({ program, source, mint: c.mint, destination, owner: payer, amount: c.tokenAmount, decimals }));
    tx.sign(c.payer);
    const signature = await deps.rpc.sendTransaction(tx.serialize().toString("base64"));

    const outcome = await confirm(deps, signature, lastValidBlockHeight);
    if (outcome === "failed" || outcome === "expired") {
      await release();
      throw new ApiError(502, "FaucetFailed", "the faucet transaction did not go through; try again", retryAfter(5));
    }
    logEvent("info", "faucet_claim", { wallet, signature, confirmed: outcome === "confirmed" });
    // Still in flight after the wait: the claim stands; the signature says where to look.
    return outcome === "confirmed" ? { status: 200, body: { signature } } : { status: 202, body: { signature, pending: true } };
  } catch (e) {
    // Nothing was sent (or the send was refused): free the claims for a retry.
    if (!(e instanceof ApiError && e.code === "FaucetFailed")) await release();
    if (e instanceof RpcError) {
      logError(e);
      return { status: 502, body: errorBody("FaucetFailed", "the faucet could not reach the cluster; try again shortly"), headers: retryAfter(5) };
    }
    return errorResult(e, logError);
  }
}

/**
 * Polls the signature's status until it is confirmed, fails, or its
 * blockhash expires (the block height passed lastValidBlockHeight while it
 * is still unknown), within the confirmation window.
 */
async function confirm(deps: FaucetDeps, signature: string, lastValidBlockHeight: number): Promise<"confirmed" | "failed" | "expired" | "pending"> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const nowMs = deps.nowMs ?? Date.now;
  const deadline = nowMs() + (deps.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS);
  for (;;) {
    try {
      const [status] = await deps.rpc.getSignatureStatuses([signature]);
      if (status) {
        if (status.err) return "failed";
        if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") return "confirmed";
      } else if ((await deps.rpc.getBlockHeight()) > lastValidBlockHeight) {
        return "expired";
      }
    } catch (e) {
      // A status read that fails is retried; the transaction may well land.
      (deps.logError ?? logServerError)(e);
    }
    if (nowMs() >= deadline) return "pending";
    await sleep(deps.pollMs ?? CONFIRM_POLL_MS);
  }
}
