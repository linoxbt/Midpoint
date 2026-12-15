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
  };
});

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
