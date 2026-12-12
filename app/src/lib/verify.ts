/**
 * Browser side of "Verify it yourself": gathers the public inputs and runs
 * @midpoint/core/settlement. Every chain read goes straight to the RPC node;
 * the Midpoint server supplies only the logged pool list, which step 6 checks
 * against the signed pools_hash, so the server cannot make a check pass.
 */
import { bytesToHex } from "@noble/hashes/utils.js";

import { sha256Hex } from "@midpoint/core/http";
import { poolEntriesFromReport } from "@midpoint/core/guards";
import { configPda } from "@midpoint/core/pda";
import type { PoolEntry } from "@midpoint/core/pools";
import { findSettlementTransaction, type ParsedTransaction, verifySettlement, type VerifyResult } from "@midpoint/core/settlement";
import { type DealAccount, decodeConfig, SolanaRpc } from "@midpoint/core/solana";

import { fetchAttestation, type LoggedAttestationBody, type SourcesBody } from "./api";
import type { PublicConfig } from "./public-config";

export const METHODOLOGY =
  "Volume-weighted candle-price estimate over thirty 1-minute candles, reserve-weighted across pools. " +
  "Each pool's estimate is the volume-weighted average of (high + low + close) / 3; the reference price " +
  "weights those estimates by pool reserves. It is not a trade-level VWAP: CoinGecko supplies candles, not trades.";

/** True for an RPC on this machine: a local validator running the devnet build (scripts/rehearse-local.sh). */
export function isLoopbackRpc(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

export type VerificationOutcome =
  | { state: "no-transaction" }
  | {
      state: "done";
      tx: ParsedTransaction;
      result: VerifyResult;
      record: LoggedAttestationBody | null;
      /** Why the log record was not used, when it exists but cannot be. */
      recordProblem: string | null;
    };

export async function runVerification(cfg: PublicConfig, dealAddress: string, deal: DealAccount): Promise<VerificationOutcome> {
  const rpc = new SolanaRpc(cfg.rpcUrl, { timeoutMs: 15_000 });
  const local = isLoopbackRpc(cfg.rpcUrl);
  const digestHex = bytesToHex(deal.attestationDigest);

  const [tx, configInfo, chainGenesis, recordRes] = await Promise.all([
    findSettlementTransaction(rpc, cfg.programId, dealAddress),
    rpc.getAccountInfo(configPda(cfg.programId)[0]),
    local ? Promise.resolve(null) : rpc.getGenesisHash(),
    fetchAttestation(digestHex),
  ]);
  if (!tx) return { state: "no-transaction" };
  if (!configInfo || configInfo.owner !== cfg.programId) throw new Error("the program config account is missing");
  const config = decodeConfig(configInfo.data);

  let record: LoggedAttestationBody | null = null;
  let recordProblem: string | null = null;
  let loggedPools: PoolEntry[] | null = null;
  if (recordRes.ok) {
    record = recordRes.body;
    try {
      loggedPools = poolEntriesFromReport(record.report.pools);
    } catch (e) {
      // An unreadable list must fail step 6, not skip it: hash an empty list.
      recordProblem = e instanceof Error ? e.message : "the logged pool list is malformed";
      loggedPools = [];
    }
  } else if (recordRes.status !== 404) {
    recordProblem = recordRes.error.message;
  }

  const result = verifySettlement({
    tx,
    programId: cfg.programId,
    dealAddress,
    deal,
    config,
    expectedGenesisHash: cfg.info.genesisHash,
    chainGenesisHash: chainGenesis,
    loggedPools,
  });
  if (record && result.messageHex !== null && record.messageHex !== result.messageHex) {
    recordProblem = "the logged message differs from the one in the transaction";
  }
  return { state: "done", tx, result, record, recordProblem };
}

/** Re-hashes every downloaded body and compares it with the hash logged when it was fetched. */
export function checkSourceHashes(
  record: LoggedAttestationBody,
  sources: SourcesBody,
): { matched: number; total: number; mismatched: string[] } {
  const mismatched: string[] = [];
  let matched = 0;
  const total = record.sourceHashes.length;
  record.sourceHashes.forEach((expected, i) => {
    const got = sources.sources[i];
    if (got && got.url === expected.url && sha256Hex(got.body) === expected.sha256 && got.sha256 === expected.sha256) matched++;
    else mismatched.push(expected.url);
  });
  if (sources.sources.length !== total) mismatched.push(`expected ${total} responses, received ${sources.sources.length}`);
  return { matched, total, mismatched };
}
