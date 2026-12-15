import "server-only";

/**
 * GET /api/health?ready=1: readiness, as opposed to plain liveness. Checks
 * that the attestation log, the rate-limit store and the RPC answer now
 * (the RPC by reading the program config and the Clock sysvar), and that
 * the config read lets this server sign (F-11): the program is not paused,
 * this server's key is the active attester at the cluster's time, and the
 * config names this cluster's USDC. The answer is cached for a few seconds
 * and shared by concurrent callers, so polling it cannot drain the RPC or
 * the database. Failures name the check, never the error.
 */
import { configPda } from "@midpoint/core/pda";
import { activeAttester, type ConfigAccount, decodeConfig } from "@midpoint/core/solana";

import type { ServiceResult } from "../http";
import type { KvStore } from "../limits";
import type { AttestationLog } from "../log";
import { describeError, logEvent } from "../observe";
import { CLOCK_SYSVAR, clockUnixTimestamp, type MultiAccountReader } from "../rpc";

export interface ReadinessDeps {
  programId: string;
  /** This server's attester public key. */
  signerPublicKey: string;
  /** The deployment cluster's USDC mint. */
  usdcMint: string;
  log: Pick<AttestationLog, "ping">;
  kv: Pick<KvStore, "get">;
  rpc: MultiAccountReader;
  nowMs?: () => number;
  timeoutMs?: number;
}

export const READINESS_CACHE_MS = 5_000;
const READINESS_TIMEOUT_MS = 8_000;

type CheckName = "log" | "store" | "rpc" | "notPaused" | "signer" | "usdcMint";
type Checks = Record<CheckName, "ok" | "fail">;

let cached: { at: number; result: Promise<ServiceResult> } | undefined;

export function resetReadinessCache(): void {
  cached = undefined;
}

export function readiness(deps: ReadinessDeps): Promise<ServiceResult> {
  const now = (deps.nowMs ?? Date.now)();
  if (cached && now - cached.at < READINESS_CACHE_MS) return cached.result;
  const result = check(deps);
  cached = { at: now, result };
  return result;
}

async function check(deps: ReadinessDeps): Promise<ServiceResult> {
  const timeoutMs = deps.timeoutMs ?? READINESS_TIMEOUT_MS;
  const [configAddress] = configPda(deps.programId);
  const run = async (name: CheckName, f: () => Promise<unknown>): Promise<[CheckName, "ok" | "fail"]> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        f(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${name} check timed out`)), timeoutMs);
        }),
      ]);
      return [name, "ok"];
    } catch (e) {
      logEvent("warn", "readiness_check_failed", { check: name, error: describeError(e) });
      return [name, "fail"];
    } finally {
      clearTimeout(timer);
    }
  };
  let chain: { config: ConfigAccount; clusterNow: number } | null = null;
  const results = await Promise.all([
    run("log", () => deps.log.ping()),
    run("store", () => deps.kv.get("readiness-probe")),
    run("rpc", async () => {
      const [account, clock] = await deps.rpc.getMultipleAccounts([configAddress, CLOCK_SYSVAR]);
      if (!account || account.owner !== deps.programId) throw new Error("program config is missing");
      chain = { config: decodeConfig(account.data), clusterNow: clockUnixTimestamp(clock ?? null) };
    }),
  ]);
  // What signing needs from the config; each fails too when the config could not be read.
  const read = chain as { config: ConfigAccount; clusterNow: number } | null;
  const verdict = (name: CheckName, ok: (r: NonNullable<typeof read>) => boolean): [CheckName, "ok" | "fail"] => [
    name,
    read && ok(read) ? "ok" : "fail",
  ];
  results.push(
    verdict("notPaused", (r) => !r.config.paused),
    verdict("signer", (r) => activeAttester(r.config, r.clusterNow) === deps.signerPublicKey),
    verdict("usdcMint", (r) => r.config.usdcMint === deps.usdcMint),
  );
  const checks = Object.fromEntries(results) as Checks;
  const ready = results.every(([, r]) => r === "ok");
  return {
    status: ready ? 200 : 503,
    body: { status: ready ? "ready" : "not_ready", checks },
    headers: { "cache-control": "no-store", ...(ready ? {} : { "retry-after": "5" }) },
  };
}
