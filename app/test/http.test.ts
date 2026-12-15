import { describe, expect, it } from "vitest";

import { HttpError } from "@midpoint/core/http";
import { RpcError } from "@midpoint/core/solana";

import {
  ApiError,
  clientIp,
  errorResult,
  jsonResponse,
  rateLimitKeyForIp,
  retryAfter,
  toJson,
  trustedProxy,
  UNKNOWN_CLIENT,
} from "@/server/http";
import { memoryKv, memoryRateLimiter } from "@/server/limits";

describe("http helpers", () => {
  it("serialises bigints as strings and bytes as hex", () => {
    expect(toJson({ a: 2n ** 70n, b: new Uint8Array([0, 255]) })).toBe('{"a":"1180591620717411303424","b":"00ff"}');
  });

  it("builds uncached JSON responses", async () => {
    const res = jsonResponse({ status: 422, body: { x: 1n }, headers: { "retry-after": "3" } });
    expect(res.status).toBe(422);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("retry-after")).toBe("3");
    expect(await res.json()).toEqual({ x: "1" });
  });

  it("maps errors to statuses without leaking internals", () => {
    const quiet = () => {};
    expect(errorResult(new ApiError(404, "DealNotFound", "no deal"), quiet)).toEqual({
      status: 404,
      body: { error: { code: "DealNotFound", message: "no deal" } },
      headers: {},
    });
    expect(errorResult(new HttpError("UpstreamStatus", "CoinGecko 500", 500), quiet).status).toBe(502);
    const rpc = errorResult(new RpcError("getAccountInfo", "https://rpc.example/?api-key=SECRET"), quiet);
    expect(rpc.status).toBe(502);
    expect(JSON.stringify(rpc.body)).not.toContain("SECRET");
    const internal = errorResult(new Error("database password is hunter2"), quiet);
    expect(internal.status).toBe(500);
    expect(JSON.stringify(internal.body)).not.toContain("hunter2");
  });

  it("S6: trusts only the header its proxy sets", () => {
    const spoof = {
      "x-forwarded-for": "203.0.113.1, 10.0.0.1",
      "true-client-ip": "198.51.100.9",
      "x-real-ip": "198.51.100.2",
      "cf-connecting-ip": "192.0.2.4",
    };
    expect(clientIp(new Headers(spoof), "render")).toBe("198.51.100.9");
    expect(clientIp(new Headers(spoof), "vercel")).toBe("198.51.100.2");
    expect(clientIp(new Headers(spoof), "railway")).toBe("198.51.100.2");
    expect(clientIp(new Headers(spoof), "cloudflare")).toBe("192.0.2.4");
    expect(clientIp(new Headers(spoof), "none")).toBe(UNKNOWN_CLIENT);
    // Render without True-Client-IP: the entry Render appended (rightmost), never the client's first.
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.1, 198.51.100.7" }), "render")).toBe("198.51.100.7");
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.1" }), "vercel")).toBe("203.0.113.1");
    // Railway without X-Real-IP: the entry Railway appended (rightmost).
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.1, 198.51.100.7" }), "railway")).toBe("198.51.100.7");
    expect(clientIp(new Headers(), "vercel")).toBe(UNKNOWN_CLIENT);
    expect(retryAfter(0.2)).toEqual({ "retry-after": "1" });
  });

  it("S6: picks the proxy from TRUSTED_PROXY, else the platform", () => {
    expect(trustedProxy({ TRUSTED_PROXY: "cloudflare", RENDER: "true" })).toBe("cloudflare");
    expect(trustedProxy({ RENDER: "true" })).toBe("render");
    expect(trustedProxy({ VERCEL: "1" })).toBe("vercel");
    expect(trustedProxy({ RAILWAY_ENVIRONMENT_NAME: "production" })).toBe("railway");
    expect(trustedProxy({})).toBe("none");
    expect(trustedProxy({ TRUSTED_PROXY: "bogus" })).toBe("none");
  });

  it("S6: keys are validated IPs, IPv6 grouped by /64, and always short", () => {
    expect(rateLimitKeyForIp("203.0.113.1")).toBe("203.0.113.1");
    expect(rateLimitKeyForIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKeyForIp("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKeyForIp("2001:DB8:1:2:ffff::9")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKeyForIp("[2001:db8::1]")).toBe("2001:db8:0:0::/64");
    expect(rateLimitKeyForIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(rateLimitKeyForIp("::ffff:198.51.100.3")).toBe("198.51.100.3");
    for (const bad of ["", "unknown", "1.2.3", "1.2.3.256", "01.2.3.4", "1:2:3:4:5:6:7:8:9", "1::2::3", "x".repeat(10_000), "<script>"]) {
      expect(rateLimitKeyForIp(bad)).toBe(UNKNOWN_CLIENT);
    }
    // A megabyte of header is one short key, fast.
    expect(clientIp(new Headers({ "true-client-ip": "1".repeat(1 << 20) }), "render")).toBe(UNKNOWN_CLIENT);
  });
});

describe("memory limits", () => {
  it("slides the window", async () => {
    let now = 0;
    const rl = memoryRateLimiter(2, 1000, () => now);
    expect((await rl.limit("k")).ok).toBe(true);
    now = 500;
    expect((await rl.limit("k")).ok).toBe(true);
    const blocked = await rl.limit("k");
    expect(blocked).toEqual({ ok: false, retryAfterSecs: 0.5 });
    now = 1000;
    expect((await rl.limit("k")).ok).toBe(true);
    expect((await rl.limit("other")).ok).toBe(true);
  });

  it("expires keys and sets only when absent", async () => {
    let now = 0;
    const kv = memoryKv(() => now);
    expect(await kv.setIfAbsent("a", "1", 100)).toBe(true);
    expect(await kv.setIfAbsent("a", "2", 100)).toBe(false);
    expect(await kv.get("a")).toBe("1");
    now = 100;
    expect(await kv.get("a")).toBeNull();
    expect(await kv.setIfAbsent("a", "3", 100)).toBe(true);
    await kv.del("a");
    expect(await kv.get("a")).toBeNull();
  });

  it("P8: the KV store sweeps expired entries instead of keeping every key forever", async () => {
    let now = 0;
    const kv = memoryKv(() => now);
    for (let i = 0; i < 10_000; i++) await kv.set(`old${i}`, "x", 10);
    now = 100;
    for (let i = 0; i < 10; i++) await kv.set(`new${i}`, "y", 1_000);
    expect(kv.size).toBeLessThan(100);
    expect(await kv.get("new3")).toBe("y");
  });

  it("P8: many live clients cost amortised O(1) each", async () => {
    const rl = memoryRateLimiter(5, 60_000, () => 0);
    const started = performance.now();
    for (let i = 0; i < 30_000; i++) await rl.limit(`ip${i}`);
    // A scan of every key on every call past 10k live keys takes many seconds here.
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
