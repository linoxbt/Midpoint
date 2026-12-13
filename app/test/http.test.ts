import { describe, expect, it } from "vitest";

import { HttpError } from "@midpoint/core/http";
import { RpcError } from "@midpoint/core/solana";

import { ApiError, clientIp, errorResult, jsonResponse, retryAfter, toJson } from "@/server/http";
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

  it("takes the client IP from the first forwarded entry", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.1, 10.0.0.1" }))).toBe("203.0.113.1");
    expect(clientIp(new Headers({ "x-real-ip": "198.51.100.2" }))).toBe("198.51.100.2");
    expect(clientIp(new Headers())).toBe("unknown");
    expect(retryAfter(0.2)).toEqual({ "retry-after": "1" });
  });

  it("trusts only True-Client-IP on Render, where X-Forwarded-For can be client-supplied", () => {
    const spoofed = { "x-forwarded-for": "203.0.113.1, 10.0.0.1", "true-client-ip": "198.51.100.9" };
    expect(clientIp(new Headers(spoofed), true)).toBe("198.51.100.9");
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.1" }), true)).toBe("unknown");
    expect(clientIp(new Headers(spoofed), false)).toBe("203.0.113.1");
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
});
