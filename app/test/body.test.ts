import { describe, expect, it } from "vitest";

import { readBoundedText, readJsonBody } from "@/server/body";
import { ApiError } from "@/server/http";
import { handleRoute } from "@/server/route";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("https://midpoint.example/api/attest", { method: "POST", body, headers, duplex: "half" } as RequestInit);

/** A body that never ends, counting how many chunks were pulled from it. */
function endless(chunkBytes = 1024) {
  const pulled = { chunks: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled.chunks++;
      controller.enqueue(new Uint8Array(chunkBytes).fill(0x31));
    },
  });
  return { stream, pulled };
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof ApiError) return e.status;
    throw e;
  }
}

describe("S1: bounded request bodies", () => {
  it("parses a small JSON body", async () => {
    expect(await readJsonBody(post('{"deal":"x"}'), 1024)).toEqual({ deal: "x" });
  });

  it("refuses from Content-Length before reading", async () => {
    const { stream, pulled } = endless();
    expect(await status(readJsonBody(post(stream, { "content-length": "5000" }), 1024))).toBe(413);
    expect(pulled.chunks).toBeLessThanOrEqual(1);
  });

  it("stops reading an endless body at the cap, without Content-Length", async () => {
    const { stream, pulled } = endless();
    const started = performance.now();
    expect(await status(readBoundedText(post(stream), 4096))).toBe(413);
    expect(pulled.chunks).toBeLessThanOrEqual(8);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("counts bytes, not UTF-16 code units", async () => {
    // 400 three-byte characters: 400 code units, 1200 bytes.
    const text = JSON.stringify({ deal: "€".repeat(400) });
    expect(text.length).toBeLessThan(1024);
    expect(await status(readJsonBody(post(text), 1024))).toBe(413);
  });

  it("refuses a megabyte body fast", async () => {
    const big = JSON.stringify({ deal: "2".repeat(1 << 20) });
    const started = performance.now();
    expect(await status(readJsonBody(post(big), 1024))).toBe(413);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("answers 400 for invalid JSON or UTF-8, and an empty body", async () => {
    expect(await status(readJsonBody(post("{not json"), 1024))).toBe(400);
    expect(await status(readJsonBody(post(new Uint8Array([0x7b, 0xff, 0x7d])), 1024))).toBe(400);
    expect(await status(readJsonBody(post(null), 1024))).toBe(400);
  });
});

describe("handleRoute", () => {
  it("turns anything thrown into a JSON error and keeps the always-on headers", async () => {
    const res = await handleRoute(
      async () => {
        throw new ApiError(413, "PayloadTooLarge", "too big");
      },
      { headers: () => ({ "access-control-allow-origin": "*" }) },
    );
    expect(res.status).toBe(413);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ error: { code: "PayloadTooLarge", message: "too big" } });

    const crash = await handleRoute(
      async () => {
        throw new Error("Invalid environment: RPC_URL secret");
      },
      { headers: () => ({ "access-control-allow-origin": "*" }), mapError: (r) => ({ ...r, body: { message: "x" } }) },
    );
    expect(crash.status).toBe(500);
    expect(crash.headers.get("access-control-allow-origin")).toBe("*");
    expect(await crash.text()).not.toContain("secret");
  });
});
