import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { CoinGeckoClient } from "@midpoint/core/coingecko";
import { mintChecker } from "@midpoint/core/evaluate";
import { fixtureCoinGecko } from "@midpoint/core/fixture-market";
import { type FetchLike, HttpError, TtlCache } from "@midpoint/core/http";

import { coingeckoBudget, previewCallsPerMinute } from "@/server/coingecko-budget";
import { errorResult } from "@/server/http";
import { memoryRateLimiter } from "@/server/limits";
import { preview, PreviewCache, type PreviewDeps } from "@/server/services/preview";
import { migrationOptions } from "@/server/pg-options";
import { isPrivateHost, needsTls, postgresOptions } from "@/server/store";

import { FakeChain, fixtureMint } from "./support/chain";
import { bodyOf } from "./support/json";

const IP = "203.0.113.9";
const recorded = (name: string) =>
  readFileSync(join(__dirname, "../../packages/core/test/fixtures/recorded", name), "utf8");

function chainWithMints() {
  const chain = new FakeChain();
  const m = fixtureMint("classic-revoked");
  chain.accounts.set(m.address, m.account);
  return { chain, mint: m.address };
}

function checkMint(chain: FakeChain) {
  return mintChecker(chain, { usdcMint: CLUSTER_INFO.devnet.usdcMint, token2022Enabled: false });
}

describe("S8: the CoinGecko call budget", () => {
  it("reserves part of the budget for attestations", async () => {
    const budget = coingeckoBudget({ all: memoryRateLimiter(10, 60_000), preview: memoryRateLimiter(previewCallsPerMinute(10), 60_000) });
    for (let i = 0; i < 6; i++) await budget.preview("u");
    const refused = (await budget.preview("u").catch((e: unknown) => e)) as { status: number; code: string; headers: Record<string, string> };
    expect(refused.status).toBe(503);
    expect(refused.code).toBe("UpstreamBudget");
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    // Previews are refused, but attestations still have their four calls.
    for (let i = 0; i < 4; i++) await budget.attest("u");
    await expect(budget.attest("u")).rejects.toMatchObject({ code: "UpstreamBudget" });
  });

  it("counts only calls that go upstream, and answers 503 when the budget is spent", async () => {
    let fetches = 0;
    const fetch = (async () => {
      fetches++;
      return { status: 200, text: async () => recorded("token-bonk.json") };
    }) as unknown as FetchLike;
    const budget = coingeckoBudget({ all: memoryRateLimiter(1, 60_000), preview: memoryRateLimiter(1, 60_000) });
    const client = new CoinGeckoClient({ apiKey: "k", fetch, cache: new TtlCache(15_000), beforeFetch: budget.preview });
    await client.token("A");
    await client.token("A"); // cache hit: free
    expect(fetches).toBe(1);
    const err = await client.token("B").catch((e: unknown) => e);
    expect(fetches).toBe(1);
    const res = errorResult(err, () => {});
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("UpstreamBudget");
    expect(res.headers?.["retry-after"]).toBeDefined();
  });

  it("answers CoinGecko's own 429 as a 503 with its Retry-After", () => {
    const res = errorResult(new HttpError("UpstreamRateLimited", "HTTP 429", 429, 42), () => {});
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("UpstreamRateLimited");
    expect(res.headers?.["retry-after"]).toBe("42");
    const unknown = errorResult(new HttpError("UpstreamRateLimited", "HTTP 429", 429), () => {});
    expect(unknown.headers?.["retry-after"]).toBe("30");
  });
});

describe("S8: previews are cached per mint", () => {
  function counting() {
    const inner = fixtureCoinGecko();
    let calls = 0;
    const coingecko = new Proxy(inner, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          calls++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return { coingecko, calls: () => calls };
  }

  function harness(cache: PreviewCache) {
    const { chain, mint } = chainWithMints();
    const cg = counting();
    const deps: PreviewDeps = {
      mode: "fixture",
      evaluator: { coingecko: cg.coingecko, checkMint: checkMint(chain) },
      limiter: memoryRateLimiter(100, 60_000),
      nowSecs: () => 1_797_000_000,
      logError: () => {},
      cache,
    };
    return { deps, mint, calls: cg.calls };
  }

  it("serves repeat and concurrent previews of one mint from one evaluation", async () => {
    let now = 0;
    const { deps, mint, calls } = harness(new PreviewCache(20_000, 500, () => now));
    const first = await preview(deps, { mint, ip: IP });
    expect(first.status).toBe(200);
    const perEvaluation = calls();
    expect(perEvaluation).toBeGreaterThan(0);
    const again = await Promise.all([1, 2, 3].map(() => preview(deps, { mint, ip: IP })));
    expect(again.every((r) => r.status === 200)).toBe(true);
    expect(bodyOf(again[0]!)).toEqual(bodyOf(first));
    expect(calls()).toBe(perEvaluation);
    now = 20_001;
    await preview(deps, { mint, ip: IP });
    expect(calls()).toBe(2 * perEvaluation);
  });

  it("still applies the per-IP limit to cached answers", async () => {
    const { deps, mint } = harness(new PreviewCache());
    deps.limiter = memoryRateLimiter(1, 60_000);
    expect((await preview(deps, { mint, ip: IP })).status).toBe(200);
    expect((await preview(deps, { mint, ip: IP })).status).toBe(429);
  });

  it("does not cache failures", async () => {
    const cache = new PreviewCache();
    let fail = true;
    const load = () => (fail ? Promise.reject(new Error("upstream")) : Promise.resolve({ ok: true }));
    await expect(cache.get("m", load)).rejects.toThrow("upstream");
    fail = false;
    await expect(cache.get("m", load)).resolves.toEqual({ ok: true });
  });

  it("stays bounded", async () => {
    const cache = new PreviewCache(20_000, 3, () => 0);
    for (const m of ["a", "b", "c", "d", "e"]) await cache.get(m, async () => ({ m }));
    let loads = 0;
    await cache.get("a", async () => ({ m: "a", loads: ++loads }));
    expect(loads).toBe(1); // "a" was evicted as the oldest
    await cache.get("e", async () => ({ loads: ++loads }));
    expect(loads).toBe(1);
  });
});

describe("S14: Postgres connection options", () => {
  it("requires TLS for public hosts only, unless the URL chooses", () => {
    expect(needsTls("postgres://u:p@db.example.com:5432/x")).toBe(true);
    expect(needsTls("postgres://u:p@db.example.com:5432/x?sslmode=disable")).toBe(false);
    expect(needsTls("postgres://u:p@db.example.com/x?sslmode=require")).toBe(false);
    expect(needsTls("postgres://u:p@dpg-abc123-a/midpoint")).toBe(false); // Render internal
    expect(needsTls("postgres://u:p@localhost/x")).toBe(false);
    expect(needsTls("postgres://u:p@127.0.0.1:55432/x")).toBe(false);
    expect(needsTls("postgres://u:p@10.1.2.3/x")).toBe(false);
    expect(needsTls("not a url")).toBe(true);
  });

  it("recognises private hosts without mistaking public names for them", () => {
    for (const h of ["localhost", "dpg-x-a", "172.16.0.1", "192.168.1.1", "169.254.1.1", "db.internal", "[fd00::1]", "fe80::1", "::1"]) {
      expect(isPrivateHost(h), h).toBe(true);
    }
    for (const h of ["fcdb.example.com", "fd.example.com", "172.32.0.1", "8.8.8.8", "dpg-x-a.oregon-postgres.render.com", "2001:db8::1"]) {
      expect(isPrivateHost(h), h).toBe(false);
    }
  });

  it("bounds statements and sizes the pool", () => {
    const opts = postgresOptions("postgres://u@db.example.com/x", {});
    expect(opts.ssl).toBe("require");
    expect(opts.max).toBe(5);
    expect(opts.connection).toEqual({ statement_timeout: 5000 });
    const tuned = postgresOptions("postgres://u@dpg-x-a/x", { DATABASE_POOL_MAX: "500", DATABASE_STATEMENT_TIMEOUT_MS: "0" });
    expect(tuned.ssl).toBeUndefined();
    expect(tuned.max).toBe(50);
    expect(tuned.connection).toBeUndefined();
  });

  it("S19: the migration script connects with the app's TLS rule, on one connection", () => {
    expect(migrationOptions("postgres://u@db.example.com/x")).toMatchObject({ ssl: "require", max: 1, prepare: false });
    expect(migrationOptions("postgres://u@dpg-x-a/x").ssl).toBeUndefined();
    expect(migrationOptions("postgres://u@db.example.com/x?sslmode=disable").ssl).toBeUndefined();
    // No statement_timeout: an index build may outlast a request's limit.
    expect(migrationOptions("postgres://u@db.example.com/x").connection).toBeUndefined();
    const script = readFileSync(join(__dirname, "../../scripts/src/migrate.ts"), "utf8");
    expect(script).toMatch(/postgres\(url, migrationOptions\(url\)\)/);
  });
});
