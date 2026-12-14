import "server-only";

/**
 * GET /api/health?ready=1: readiness, as opposed to plain liveness. Checks
 * that the attestation log, the rate-limit store and the RPC answer now
 * (the RPC by reading the program config). The answer is cached for a few
 * seconds and shared by concurrent callers, so polling it cannot drain the
 * RPC or the database. Failures name the check, never the error.
 */
import { configPda } from "@midpoint/core/pda";

import type { ServiceResult } from "../http";
import type { KvStore } from "../limits";
import type { AttestationLog } from "../log";
import { describeError, logEvent } from "../observe";
import type { MultiAccountReader } from "../rpc";

export interface ReadinessDeps {
  programId: string;
  log: Pick<AttestationLog, "ping">;
  kv: Pick<KvStore, "get">;
  rpc: MultiAccountReader;
  nowMs?: () => number;
  timeoutMs?: number;
}

export const READINESS_CACHE_MS = 5_000;
const READINESS_TIMEOUT_MS = 8_000;

type CheckName = "log" | "store" | "rpc";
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
  const results = await Promise.all([
    run("log", () => deps.log.ping()),
    run("store", () => deps.kv.get("readiness-probe")),
    run("rpc", async () => {
      const [config] = await deps.rpc.getMultipleAccounts([configAddress]);
      if (!config || config.owner !== deps.programId) throw new Error("program config is missing");
    }),
  ]);
  const checks = Object.fromEntries(results) as Checks;
  const ready = results.every(([, r]) => r === "ok");
  return {
    status: ready ? 200 : 503,
    body: { status: ready ? "ready" : "not_ready", checks },
    headers: { "cache-control": "no-store", ...(ready ? {} : { "retry-after": "5" }) },
  };
}
