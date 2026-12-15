import { describe, expect, it, vi } from "vitest";

// The route handlers, with the framework call and the server context stubbed:
// building the context fails, as it does with a missing environment variable.
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/server/context", () => {
  const fail = () => {
    throw new Error("Invalid environment: RPC_URL is required");
  };
  return {
    getServerContext: fail,
    dealsDeps: fail,
    bidsDeps: fail,
    previewDeps: fail,
    quoteDeps: fail,
    priceDeps: fail,
    attestationReadDeps: fail,
    attestDeps: fail,
  };
});
vi.mock("@/server/replay-context", () => ({
  replayDeps: () => {
    throw new Error("replay deps must not be built for a refused body");
  },
}));
vi.mock("@/server/faucet-context", () => ({
  faucetDeps: () => {
    throw new Error("faucet deps must not be built for a refused body");
  },
}));

const request = (query = "") =>
  ({ nextUrl: new URL(`https://midpoint.example/api/x?${query}`), headers: new Headers() }) as unknown as import("next/server").NextRequest;
const params = { params: Promise.resolve({ digest: "ab".repeat(32) }) } as never;

describe("F-14: a server context that cannot be built is a JSON error on every read route", () => {
  it("answers the JSON error shape, not a framework crash", async () => {
    const routes: [string, () => Promise<Response>][] = [
      ["deals", async () => (await import("@/app/api/deals/route")).GET(request("scope=open"))],
      ["bids", async () => (await import("@/app/api/bids/route")).GET(request("scope=open"))],
      ["preview", async () => (await import("@/app/api/preview/route")).GET(request("mint=x"))],
      ["quote", async () => (await import("@/app/api/quote/route")).GET(request("mint=x&amount=1"))],
      ["price", async () => (await import("@/app/api/price/route")).GET(request("mint=x"))],
      ["record", async () => (await import("@/app/api/attestations/[digest]/route")).GET(request(), params)],
      ["sources", async () => (await import("@/app/api/attestations/[digest]/sources/route")).GET(request(), params)],
    ];
    const { setLogSink } = await import("@/server/observe");
    setLogSink(() => {});
    try {
      for (const [name, call] of routes) {
        const res = await call();
        expect(res.status, name).toBe(500);
        expect(res.headers.get("content-type"), name).toMatch(/application\/json/);
        const body = (await res.json()) as { error: { code: string; message: string } };
        expect(body.error.code, name).toBe("Internal");
        expect(JSON.stringify(body), name).not.toContain("RPC_URL");
      }
    } finally {
      setLogSink();
    }
  });
});

describe("S14: the JSON POST routes accept only application/json", () => {
  const post = (contentType: string | null) => {
    const headers = new Headers();
    if (contentType) headers.set("content-type", contentType);
    return new Request("https://midpoint.example/api/x", {
      method: "POST",
      body: '{"deal":"x"}',
      headers,
    }) as unknown as import("next/server").NextRequest;
  };

  it("refuses a form, text/plain or a missing type with 415 before reading the body", async () => {
    const routes = {
      attest: (await import("@/app/api/attest/route")).POST,
      replay: (await import("@/app/api/replay/route")).POST,
      faucet: (await import("@/app/api/faucet/route")).POST,
    };
    for (const [name, POST] of Object.entries(routes)) {
      for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", null]) {
        // A Request without an explicit type gets text/plain from the runtime; strip it.
        const req = post(type);
        if (!type) req.headers.delete("content-type");
        const res = await POST(req);
        expect(res.status, `${name} ${type}`).toBe(415);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("UnsupportedMediaType");
      }
    }
  });

  it("lets application/json (with parameters, any case) through to the handler", async () => {
    const { setLogSink } = await import("@/server/observe");
    setLogSink(() => {});
    try {
      const { POST } = await import("@/app/api/attest/route");
      // Past the type check the stubbed context fails: a 500, not a 415.
      for (const type of ["application/json", "Application/JSON; charset=utf-8"]) {
        expect((await POST(post(type))).status, type).toBe(500);
      }
    } finally {
      setLogSink();
    }
  });
});
