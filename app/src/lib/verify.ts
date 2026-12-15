/**
 * Browser side of "Verify it yourself": gathers the public inputs and runs
 * @midpoint/core/settlement. Every chain read goes straight to the RPC node.
 * The Midpoint server supplies only the attestation log's record and the raw
 * CoinGecko responses; the checks re-hash those responses and re-run the
 * guards on them; the signed method-2 pools_hash commits to them (method 1: partial), and a check that
 * cannot run is reported as not verified.
 */
import { bytesToHex } from "@noble/hashes/utils.js";

import { configPda } from "@midpoint/core/pda";
import {
  findSettlementTransaction,
  type LoggedEvidence,
  type ParsedTransaction,
  type RawSource,
  type SettledOrder,
  verifySettlement,
  type VerifyResult,
} from "@midpoint/core/settlement";
import { activeAttester, decodeConfig, SolanaRpc } from "@midpoint/core/solana";

import { fetchAttestation, fetchSources, type LoggedAttestationBody, type SourcesBody } from "./api";
import { FIXTURE_NOTICE } from "./fixture-text";
import type { PublicConfig } from "./public-config";

export const METHODOLOGY =
  "Volume-weighted candle-price estimate over the last thirty completed 1-minute candles, reserve-weighted across pools. " +
  "Each pool's estimate is the volume-weighted average of (high + low + close) / 3, with no single minute weighing more than " +
  "three times the window's median volume; the reference price weights those estimates by pool reserves. It is not a trade-level " +
  "VWAP: CoinGecko supplies candles, not trades.";

/**
 * Waits before giving up on a settlement transaction the node has not indexed
 * yet (right after this browser sent it): about 10 seconds in all.
 */
export const INDEXING_RETRY_MS = [1_000, 2_000, 3_000, 4_000] as const;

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
      /** Why the log's record or responses could not be used, when they could not. */
      recordProblem: string | null;
      /** Set when the logged responses are simulated test data: the sentence that says so. */
      simulatedNotice: string | null;
    };

/** What the raw responses are, in fixture mode: the recorded market, with only the token address changed. */
export const SIMULATED_SOURCES_NOTICE = FIXTURE_NOTICE;

/**
 * The simulated-data sentence for the logged responses: the server's own
 * label when it sends one, otherwise the record's evaluation mode.
 */
export function simulatedSourcesNotice(
  sources: Pick<SourcesBody, "simulated" | "notice"> | null,
  record: Pick<LoggedAttestationBody, "mode"> | null,
): string | null {
  const simulated = typeof sources?.simulated === "boolean" ? sources.simulated : record?.mode === "fixture";
  if (!simulated) return null;
  const notice = sources?.notice?.trim().replace(/\.+$/, "");
  // The server's notice (core fixtureNotice) already starts with the label; keep it whole, it may name the rewritten mint.
  if (!notice || notice.startsWith("SIMULATED")) return notice || SIMULATED_SOURCES_NOTICE;
  return `${SIMULATED_SOURCES_NOTICE}. ${notice}`;
}

/**
 * The attester the program accepts right now (a scheduled rotation counts once
 * its delay has passed), or null when the config is missing or unreadable.
 */
async function currentAttester(rpc: SolanaRpc, programId: string): Promise<string | null> {
  try {
    const info = await rpc.getAccountInfo(configPda(programId)[0]);
    if (!info || info.owner !== programId) return null;
    return activeAttester(decodeConfig(info.data), Math.floor(Date.now() / 1000));
  } catch {
    return null;
  }
}

export function loggedEvidence(record: LoggedAttestationBody): LoggedEvidence {
  return {
    messageHex: record.messageHex,
    attester: record.attester,
    mode: record.mode,
    report: record.report,
    sourceHashes: record.sourceHashes,
  };
}

/**
 * Runs every check for a settled deal or filled buy request. `knownSignature`
 * is the settlement this browser just sent, if any: it is read first, and
 * the search retries briefly while the node catches up.
 */
export async function runVerification(
  cfg: PublicConfig,
  order: SettledOrder,
  knownSignature: string | null = null,
): Promise<VerificationOutcome> {
  const rpc = new SolanaRpc(cfg.rpcUrl, { timeoutMs: 15_000 });
  const local = isLoopbackRpc(cfg.rpcUrl);
  const digestHex = bytesToHex(order.attestationDigest);

  const [tx, attester, chainGenesis, recordRes, sourcesRes] = await Promise.all([
    findSettlementTransaction(rpc, cfg.programId, order.kind, order.address, {
      knownSignature,
      settledAt: order.settledAt,
      retryDelaysMs: INDEXING_RETRY_MS,
    }),
    currentAttester(rpc, cfg.programId),
    local ? Promise.resolve(null) : rpc.getGenesisHash(),
    fetchAttestation(digestHex),
    fetchSources(digestHex),
  ]);
  if (!tx) return { state: "no-transaction" };

  let record: LoggedAttestationBody | null = null;
  let recordProblem: string | null = null;
  if (recordRes.ok) record = recordRes.body;
  else if (recordRes.status !== 404) recordProblem = `the log could not be read: ${recordRes.error.message}`;

  let sources: RawSource[] | null = null;
  if (sourcesRes.ok) sources = sourcesRes.body.sources;
  else if (record) recordProblem = `the logged responses could not be downloaded: ${sourcesRes.error.message}`;

  const result = verifySettlement({
    tx,
    programId: cfg.programId,
    order,
    usdcMint: cfg.info.usdcMint,
    currentAttester: attester,
    expectedGenesisHash: cfg.info.genesisHash,
    chainGenesisHash: chainGenesis,
    logged: record ? loggedEvidence(record) : null,
    sources,
  });
  const simulatedNotice = simulatedSourcesNotice(sourcesRes.ok ? sourcesRes.body : null, record);
  return { state: "done", tx, result, record, recordProblem, simulatedNotice };
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** "1", "1 and 3", "1, 2, 4 and 5". */
function listNumbers(ns: number[]): string {
  return ns.length <= 1 ? ns.join("") : `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`;
}

/**
 * The one-line verdict: verified only when every check ran and passed. A
 * partial result names the checks that passed and those that could not run
 * by number, wherever they sit in the list.
 */
export function verdictSummary(result: Pick<VerifyResult, "verdict" | "steps">): { text: string; className: string } {
  const steps = result.steps;
  const numbered = (status: string) => steps.flatMap((s, i) => (s.status === status ? [i + 1] : []));
  if (result.verdict === "verified") return { text: `All ${NUMBER_WORDS[steps.length] ?? steps.length} checks passed.`, className: "text-pass" };
  if (result.verdict === "partial") {
    const passed = numbered("pass");
    const skipped = numbered("skipped");
    const passedText = passed.length === 0 ? "no check passed" : `${passed.length === 1 ? "check" : "checks"} ${listNumbers(passed)} passed`;
    return {
      text:
        `Partially verified: ${passedText}; ${skipped.length === 1 ? "check" : "checks"} ${listNumbers(skipped)} ` +
        `could not run, so the price evidence is not fully verified.`,
      className: "text-warn",
    };
  }
  return {
    text: `Check ${steps.findIndex((s) => s.status === "fail") + 1} failed. Do not rely on this settlement.`,
    className: "text-fail",
  };
}
