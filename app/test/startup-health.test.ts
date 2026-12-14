import { afterEach, describe, expect, it } from "vitest";

import { configPda } from "@midpoint/core/pda";
import { RpcError } from "@midpoint/core/solana";

import { onRequestError } from "@/instrumentation";
import { memoryKv } from "@/server/limits";
import { LogError } from "@/server/log";
import { setLogSink } from "@/server/observe";
import { readiness, resetReadinessCache } from "@/server/services/health";
import { StartupMisconfigured, STARTUP_RETRY_DELAYS_MS, withStartupRetries } from "@/server/startup";

import { bodyOf } from "./support/json";
import { PROGRAM_ID } from "./support/chain";

describe("B15: startup retries transient failures, not misconfiguration", () => {
  it("retries an RPC or database that is not answering yet, then passes", async () => {
    const waits: number[] = [];
    let calls = 0;
    const result = await withStartupRetries(
      async () => {
        calls++;
        if (calls === 1) throw new RpcError("getGenesisHash", "fetch failed");
        if (calls === 2) throw new LogError("attestation log is unreachable");
        return "ok";
      },
      { sleep: async (ms) => void waits.push(ms) },
    );
    expect(result).toBe("ok");
    expect(waits).toEqual([1_000, 3_000]);
  });

  it("gives up after five attempts over about 30 s", async () => {
    const waits: number[] = [];
    let calls = 0;
    const err = await withStartupRetries(
      async () => {
        calls++;
        throw new RpcError("getGenesisHash", "fetch failed");
      },
      { sleep: async (ms) => void waits.push(ms) },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect(calls).toBe(5);
    expect(waits).toEqual([...STARTUP_RETRY_DELAYS_MS]);
    const total = waits.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(25_000);
    expect(total).toBeLessThanOrEqual(35_000);
  });

  it("fails at once on a wrong cluster, program or key", async () => {
    let calls = 0;
    const err = await withStartupRetries(
      async () => {
        calls++;
        throw new StartupMisconfigured("RPC genesis hash does not match SOLANA_CLUSTER=devnet");
      },
      { sleep: async () => {} },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupMisconfigured);
    expect(calls).toBe(1);
  });
});

describe("B15: /api/health?ready=1", () => {
  afterEach(() => resetReadinessCache());
  const [configAddress] = configPda(PROGRAM_ID);
  const config = { owner: PROGRAM_ID, lamports: 1n, executable: false, data: new Uint8Array(8) };

  function deps(over: { log?: () => Promise<void>; kv?: () => Promise<string | null>; rpc?: () => Promise<unknown> } = {}) {
    const reads: string[][] = [];
    return {
      reads,
      deps: {
        programId: PROGRAM_ID,
        log: { ping: over.log ?? (async () => {}) },
        kv: { get: over.kv ?? memoryKv().get },
        rpc: {
          getMultipleAccounts: async (a: readonly string[]) => {
            reads.push([...a]);
            if (over.rpc) await over.rpc();
            return [config];
          },
        },
        timeoutMs: 200,
      },
    };
  }

  it("is ready when the log, the store and the RPC answer", async () => {
    const { deps: d, reads } = deps();
    const res = await readiness(d);
    expect(res.status).toBe(200);
    expect(bodyOf(res)).toEqual({ status: "ready", checks: { log: "ok", store: "ok", rpc: "ok" } });
    expect(reads).toEqual([[configAddress]]);
  });

  it("names the failing check without the error, and answers 503", async () => {
    const { deps: d } = deps({ log: async () => Promise.reject(new LogError("password=hunter2")) });
    setLogSink(() => {});
    try {
      const res = await readiness(d);
      expect(res.status).toBe(503);
      expect(res.headers?.["retry-after"]).toBe("5");
      expect(bodyOf(res)).toEqual({ status: "not_ready", checks: { log: "fail", store: "ok", rpc: "ok" } });
      expect(JSON.stringify(bodyOf(res))).not.toContain("hunter2");
    } finally {
      setLogSink();
    }
  });

  it("times out a hanging check", async () => {
    const { deps: d } = deps({ rpc: () => new Promise(() => {}) });
    setLogSink(() => {});
    try {
      const res = await readiness(d);
      expect(bodyOf(res).checks.rpc).toBe("fail");
    } finally {
      setLogSink();
    }
  });

  it("caches the answer briefly so polling cannot drain the RPC", async () => {
    let now = 0;
    const { deps: d, reads } = deps();
    const withClock = { ...d, nowMs: () => now };
    await Promise.all([readiness(withClock), readiness(withClock), readiness(withClock)]);
    expect(reads).toHaveLength(1);
    now = 5_001;
    await readiness(withClock);
    expect(reads).toHaveLength(2);
  });
});

describe("M5: unhandled request errors are logged as JSON", () => {
  it("logs the route, method and error, without the query string or headers", async () => {
    const lines: string[] = [];
    setLogSink((_level, line) => lines.push(line));
    try {
      const error = Object.assign(new Error("boom"), { digest: "123" });
      await onRequestError(error, { path: "/api/deals?scope=mine&wallet=secret", method: "GET", headers: { authorization: "Bearer x" } }, {
        routerKind: "App Router",
        routePath: "/api/deals",
        routeType: "route",
        renderSource: undefined,
        revalidateReason: undefined,
      } as never);
      const line = JSON.parse(lines[0]!);
      expect(line).toMatchObject({
        level: "error",
        event: "request_error",
        method: "GET",
        path: "/api/deals",
        routePath: "/api/deals",
        digest: "123",
        message: "boom",
      });
      expect(lines[0]).not.toContain("secret");
      expect(lines[0]).not.toContain("Bearer");
    } finally {
      setLogSink();
    }
  });
});
