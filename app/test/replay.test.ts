import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CoinGeckoClient, COINGECKO_PRO_BASE } from "@midpoint/core/coingecko";
import { FIXTURE_MARKET } from "@midpoint/core/fixture-market";
import { PUMP_REPLAY } from "@midpoint/core/pump-replay";
import { REPLAY_RECORDING_VERSION, type ReplayRecording } from "@midpoint/core/replay";

import { memoryRateLimiter } from "@/server/limits";
import { CURRENT_ONLY_NOTE, replay, type ReplayDeps } from "@/server/services/replay";

import { bodyOf } from "./support/json";
import { fixtureMint } from "./support/chain";

const IP = "203.0.113.9";
const ASOF = FIXTURE_MARKET.now; // minute-aligned
const POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9";

/**
 * A recording built from the recorded BONK market, stored under the URLs a
 * replay at ASOF requests. `bump` multiplies the close of the ASOF candle in
 * one pool, to stage a spike.
 */
function bonkRecording(bump?: { pool: string; factor: number }): ReplayRecording {
  const m = fixtureMint("classic-revoked");
  const client = new CoinGeckoClient({ apiKey: "x", baseUrl: COINGECKO_PRO_BASE });
  const before = ASOF + 60;
  const at = (url: string, text: string) => ({ url, fetchedUrl: url, fetchedAtMs: 0, text });
  // The mint fixture has 6 decimals; the recorded BONK snapshot says 5. Align them so the decimals cross-check passes.
  const token = FIXTURE_MARKET.token.replaceAll(FIXTURE_MARKET.recordedMint, m.address).replace('"decimals":5', '"decimals":6');
  const responses = [at(client.tokenUrl(m.address), token)];
  for (const [pool, text] of Object.entries(FIXTURE_MARKET.candles)) {
    const doc = JSON.parse(text) as { data: { attributes: { ohlcv_list: number[][] } } };
    if (bump?.pool === pool) {
      // Replay's live price is the close of the newest candle completed by the end of asOf's minute.
      const row = doc.data.attributes.ohlcv_list.filter((r) => r[0]! <= ASOF).sort((a, b) => b[0]! - a[0]!)[0]!;
      row[4] = row[4]! * bump.factor;
    }
    responses.push(at(client.candlesUrl(pool, m.address, before), JSON.stringify(doc)));
  }
  const rpc = {
    jsonrpc: "2.0",
    id: 1,
    result: {
      context: { slot: 1 },
      value: {
        owner: m.account.owner,
        lamports: 1_461_600,
        executable: false,
        data: [Buffer.from(m.account.data).toString("base64"), "base64"],
      },
    },
  };
  return {
    version: REPLAY_RECORDING_VERSION,
    source: "test",
    mint: m.address,
    token2022Build: false,
    event: {
      symbol: "Bonk",
      name: "Bonk",
      pool: POOL,
      poolName: "Bonk / SOL",
      dex: "raydium",
      spikeAt: ASOF,
      calmAt: ASOF - 600,
      chartLink: "https://example.invalid",
    },
    mintAccount: { text: JSON.stringify(rpc), fetchedAtMs: 0 },
    responses,
    chart: at("chart", JSON.stringify({ data: { attributes: { ohlcv_list: [] } } })),
  };
}

function deps(recordings: ReplayRecording[], over: Partial<ReplayDeps> = {}): ReplayDeps {
  return { recordings, limiter: memoryRateLimiter(30, 60_000), logError: () => {}, ...over };
}

describe("POST /api/replay", () => {
  it("replays the guards at asOf on the recording and labels the result", async () => {
    const rec = bonkRecording();
    const res = await replay(deps([rec]), { body: { mint: rec.mint, pool: POOL, asOf: ASOF }, ip: IP });
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    // A replay evaluates asOf's minute at its close, as the live signer would have.
    expect(body.guardReport).toMatchObject({ mode: "replay", evaluatedAt: ASOF + 60, windowEnd: ASOF + 60, decision: "accepted" });
    expect(body.badge).toBe("HISTORICAL REPLAY: real CoinGecko data for Bonk / SOL, 2026-12-12 15:56 UTC. Not a live event.");
    expect(body.notes).toEqual([CURRENT_ONLY_NOTE]);
    expect(body.sources.length).toBeGreaterThan(1);
    // A report, never an attestation.
    expect(JSON.stringify(body)).not.toMatch(/signature|messageHex/);
  });

  it("refuses when the spike pool's close at asOf is far above its estimate (guard 2)", async () => {
    const rec = bonkRecording({ pool: POOL, factor: 1.5 });
    const body = bodyOf(await replay(deps([rec]), { body: { mint: rec.mint, pool: POOL, asOf: ASOF }, ip: IP }));
    expect(body.guardReport.decision).toBe("rejected");
    expect(body.guardReport.reason).toBe("guard2_excluded_share");
    const row = body.guardReport.pools.find((p: { address: string }) => p.address === POOL);
    expect(row).toMatchObject({ status: "excluded", reason: "deviation" });
    expect(Number(row.deviation)).toBeGreaterThan(0.4);
  });

  it("serves recorded markets and times only", async () => {
    const rec = bonkRecording();
    const d = deps([rec]);
    const other = fixtureMint("classic-freeze-authority").address;
    expect((await replay(d, { body: { mint: other, pool: POOL, asOf: ASOF }, ip: IP })).status).toBe(404);
    expect((await replay(d, { body: { mint: rec.mint, pool: other, asOf: ASOF }, ip: IP })).status).toBe(404);
    const late = await replay(d, { body: { mint: rec.mint, pool: POOL, asOf: ASOF + 3600 }, ip: IP });
    expect(late.status).toBe(404);
    expect(bodyOf(late).error.message).toContain(`${ASOF - 600} and ${ASOF}`);
  });

  it("validates input and rate-limits by IP", async () => {
    const rec = bonkRecording();
    const d = deps([rec], { limiter: memoryRateLimiter(1, 60_000) });
    for (const bad of [
      { mint: "nope", pool: POOL, asOf: ASOF },
      { mint: rec.mint, pool: 7, asOf: ASOF },
      { mint: rec.mint, pool: POOL, asOf: "1797090960" },
      { mint: rec.mint, pool: POOL, asOf: 1.5 },
      { mint: rec.mint, pool: POOL, asOf: ASOF, extra: 1 },
      [rec.mint, POOL, ASOF],
      null,
    ]) {
      expect((await replay(d, { body: bad, ip: IP })).status).toBe(400);
    }
    expect((await replay(d, { body: { mint: rec.mint, pool: POOL, asOf: ASOF }, ip: IP })).status).toBe(200);
    expect((await replay(d, { body: { mint: rec.mint, pool: POOL, asOf: ASOF }, ip: IP })).status).toBe(429);
  });
});

describe("the Pump Test recording", () => {
  it("would sign 10 minutes before the spike and refuses at the spike minute (guard 2)", async () => {
    const d = deps([PUMP_REPLAY]);
    const { mint, event } = PUMP_REPLAY;
    expect(event.calmAt).toBe(event.spikeAt - 600);
    const calm = bodyOf(await replay(d, { body: { mint, pool: event.pool, asOf: event.calmAt }, ip: IP }));
    expect(calm.guardReport.decision).toBe("accepted");
    expect(calm.guardReport.priceUsd).not.toBeNull();
    const spike = bodyOf(await replay(d, { body: { mint, pool: event.pool, asOf: event.spikeAt }, ip: IP }));
    expect(spike.guardReport.decision).toBe("rejected");
    expect(spike.guardReport.reason).toBe("guard2_excluded_share");
    const row = spike.guardReport.pools.find((p: { address: string }) => p.address === event.pool);
    expect(row).toMatchObject({ status: "excluded", reason: "deviation" });
  });
});

// ---------------------------------------------------------------------------
// S13: the replay path never reaches the signer
// ---------------------------------------------------------------------------

const APP_SRC = fileURLToPath(new URL("../src/", import.meta.url));
const CORE = fileURLToPath(new URL("../../packages/core/", import.meta.url));
const coreExports = (JSON.parse(readFileSync(resolve(CORE, "package.json"), "utf8")) as { exports: Record<string, string> }).exports;

function resolveImport(spec: string, from: string): string | null {
  let base: string | null = null;
  if (spec.startsWith("@/")) base = resolve(APP_SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else if (spec.startsWith("@midpoint/core")) {
    const target = coreExports[`.${spec.slice("@midpoint/core".length)}`];
    if (!target) throw new Error(`unknown core export ${spec}`);
    base = resolve(CORE, target);
  }
  if (base === null || base.endsWith(".json")) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`cannot resolve ${spec} from ${from}`);
}

/** Every local module reachable from `entry`, and every package it names. */
function importGraph(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const [, spec] of source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const next = resolveImport(spec!, file);
      if (next) queue.push(next);
      else if (!spec!.startsWith(".") && !spec!.startsWith("@/")) packages.add(spec!);
    }
  }
  return { files, packages };
}

describe("S13 replay path", () => {
  it.each(["app/api/replay/route.ts", "app/(site)/replay/page.tsx"])(
    "never calls the signer: nothing that can sign is reachable from %s",
    (entry) => {
      const { files, packages } = importGraph(resolve(APP_SRC, entry));
      const rel = [...files].map((f) => f.replace(/^.*\/(app\/src|packages\/core)\//, "$1/"));
      expect(rel).toContain("app/src/server/services/replay.ts");
      expect(rel).toContain("packages/core/src/evaluate.ts");
      for (const forbidden of [
        "packages/core/src/attest.ts",
        "app/src/server/context.ts",
        "app/src/server/env.ts",
        "app/src/server/services/attest.ts",
      ]) {
        expect(rel).not.toContain(forbidden);
      }
      expect([...packages].some((p) => p.startsWith("@noble/curves"))).toBe(false);
      for (const f of files) expect(readFileSync(f, "utf8")).not.toContain("ATTESTER_SECRET_KEY");
    },
  );
});
