import { afterEach, describe, expect, it } from "vitest";

import { configPda } from "@midpoint/core/pda";
import { RpcError } from "@midpoint/core/solana";

import { onRequestError } from "@/instrumentation";
import { memoryKv } from "@/server/limits";
import { LogError } from "@/server/log";
import { setLogSink } from "@/server/observe";
import { readiness, resetReadinessCache } from "@/server/services/health";
import { runStartupChecks, type StartupContext, StartupMisconfigured, STARTUP_RETRY_DELAYS_MS, withStartupRetries } from "@/server/startup";
import { SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { base58Encode } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { CLOCK_SYSVAR, clockAccount } from "@/server/rpc";

import { bodyOf } from "./support/json";
import { encodeConfig, PROGRAM_ID } from "./support/chain";

const SIGNER = base58Encode(new Uint8Array(32).fill(21));
const OTHER = base58Encode(new Uint8Array(32).fill(22));
const USDC = CLUSTER_INFO.devnet.usdcMint;
const CLUSTER_NOW = 1_800_000_000;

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

describe("B3: startup decides the active attester on the cluster clock", () => {
  const [configAddress, bump] = configPda(PROGRAM_ID);
  const usdcData = new Uint8Array(82);
  usdcData[44] = 6; // decimals
  usdcData[45] = 1; // initialized

  function ctx(config: Partial<Parameters<typeof encodeConfig>[0]>, clusterNow: number): StartupContext {
    const accounts = new Map([
      [USDC, { owner: SPL_TOKEN_PROGRAM_ID, lamports: 1n, executable: false, data: usdcData }],
      [PROGRAM_ID, { owner: "BPFLoaderUpgradeab1e11111111111111111111111", lamports: 1n, executable: true, data: new Uint8Array(36) }],
      [
        configAddress,
        {
          owner: PROGRAM_ID,
          lamports: 1n,
          executable: false,
          data: encodeConfig({ admin: OTHER, attester: SIGNER, usdcMint: USDC, paused: false, bump, ...config }),
        },
      ],
      [CLOCK_SYSVAR, clockAccount(clusterNow)],
    ]);
    return {
      env: { SOLANA_CLUSTER: "devnet", NEXT_PUBLIC_PROGRAM_ID: PROGRAM_ID, ATTESTER_MODE: "fixture" } as StartupContext["env"],
      signer: { publicKey: SIGNER, sign: async () => new Uint8Array(64) },
      log: { ping: async () => {} } as unknown as StartupContext["log"],
      kv: memoryKv(),
      backends: { log: "memory", limits: "memory" },
      rpc: {
        getGenesisHash: async () => CLUSTER_INFO.devnet.genesisHash,
        getMultipleAccounts: async (a: readonly string[]) => a.map((x) => accounts.get(x) ?? null),
      },
    };
  }

  it("refuses a key that a rotation has replaced by the cluster's time, though the wall clock is earlier", async () => {
    const wallNow = Math.floor(Date.now() / 1000);
    const activatesAt = wallNow + 86_400; // tomorrow by this server's wall clock
    const rotated = ctx({ pendingAttester: OTHER, attesterActivatesAt: BigInt(activatesAt) }, activatesAt + 1);
    await expect(runStartupChecks(() => rotated)).rejects.toBeInstanceOf(StartupMisconfigured);
    // Before activation on the cluster clock, this key is still the active one.
    const before = ctx({ pendingAttester: OTHER, attesterActivatesAt: BigInt(activatesAt) }, activatesAt - 1);
    const notes = await runStartupChecks(() => before);
    expect(notes.join("; ")).toMatch(/this server.s key stops being accepted then/);
    // S9: the chosen proxy is in the startup report.
    expect(notes.join("; ")).toMatch(/client address from /);
  });
});

describe("B15: /api/health?ready=1", () => {
  afterEach(() => resetReadinessCache());
  const [configAddress, bump] = configPda(PROGRAM_ID);
  type ConfigFields = Parameters<typeof encodeConfig>[0];
  const configOf = (patch: Partial<ConfigFields> = {}) => ({
    owner: PROGRAM_ID,
    lamports: 1n,
    executable: false,
    data: encodeConfig({ admin: OTHER, attester: SIGNER, usdcMint: USDC, paused: false, bump, ...patch }),
  });
  const OK_CHECKS = { log: "ok", store: "ok", rpc: "ok", notPaused: "ok", signer: "ok", usdcMint: "ok" };

  function deps(
    over: { log?: () => Promise<void>; kv?: () => Promise<string | null>; rpc?: () => Promise<unknown>; config?: Partial<ConfigFields> } = {},
  ) {
    const reads: string[][] = [];
    return {
      reads,
      deps: {
        programId: PROGRAM_ID,
        signerPublicKey: SIGNER,
        usdcMint: USDC,
        log: { ping: over.log ?? (async () => {}) },
        kv: { get: over.kv ?? memoryKv().get },
        rpc: {
          getMultipleAccounts: async (a: readonly string[]) => {
            reads.push([...a]);
            if (over.rpc) await over.rpc();
            return [configOf(over.config), clockAccount(CLUSTER_NOW)];
          },
        },
        timeoutMs: 200,
      },
    };
  }

  it("is ready when the log, the store and the RPC answer and the config lets this key sign", async () => {
    const { deps: d, reads } = deps();
    const res = await readiness(d);
    expect(res.status).toBe(200);
    expect(bodyOf(res)).toEqual({ status: "ready", checks: OK_CHECKS });
    expect(reads).toEqual([[configAddress, CLOCK_SYSVAR]]);
  });

  it("F-11: is not ready when signing is impossible: paused, another attester, or other USDC", async () => {
    setLogSink(() => {});
    try {
      const cases: [Partial<ConfigFields>, string][] = [
        [{ paused: true }, "notPaused"],
        [{ attester: OTHER }, "signer"],
        // A rotation away from this key that has activated by the cluster's clock.
        [{ pendingAttester: OTHER, attesterActivatesAt: BigInt(CLUSTER_NOW) }, "signer"],
        [{ usdcMint: OTHER }, "usdcMint"],
      ];
      for (const [config, failed] of cases) {
        resetReadinessCache();
        const res = await readiness(deps({ config }).deps);
        expect(res.status).toBe(503);
        expect(bodyOf(res).checks).toEqual({ ...OK_CHECKS, [failed]: "fail" });
      }
      // A rotation to this key that has activated by the cluster's clock is ready.
      resetReadinessCache();
      const rotated = await readiness(deps({ config: { attester: OTHER, pendingAttester: SIGNER, attesterActivatesAt: BigInt(CLUSTER_NOW - 1) } }).deps);
      expect(rotated.status).toBe(200);
    } finally {
      setLogSink();
    }
  });

  it("names the failing check without the error, and answers 503", async () => {
    const { deps: d } = deps({ log: async () => Promise.reject(new LogError("password=hunter2")) });
    setLogSink(() => {});
    try {
      const res = await readiness(d);
      expect(res.status).toBe(503);
      expect(res.headers?.["retry-after"]).toBe("5");
      expect(bodyOf(res)).toEqual({ status: "not_ready", checks: { ...OK_CHECKS, log: "fail" } });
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
      expect(bodyOf(res).checks.signer).toBe("fail");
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
