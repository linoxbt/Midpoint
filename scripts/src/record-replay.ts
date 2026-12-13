/**
 * Records a historical market for the /replay page: the token snapshot, the
 * minute candles each replay time needs, and the mint account, then runs the
 * replay on the recording and prints each outcome.
 *
 *   pnpm record-replay --mint <mint> --pool <pool> --spike <unix> --out <file> [--token2022] [--source coingecko]
 *   pnpm record-replay --mint <mint> --explore <from>,<to> [--token2022] [--source coingecko]
 *
 * --source coingecko (default geckoterminal) fetches from CoinGecko's Pro API
 * with COINGECKO_API_KEY. GeckoTerminal's public API serves the same data and
 * JSON:API format without a key. Either way responses are stored under the
 * CoinGecko URL the app would request, so the replay route serves them
 * through the unchanged CoinGecko client. The mint account comes from mainnet
 * public RPC. With --explore, every minute in the range is evaluated (live
 * calls, nothing written) to find the moment a guard refuses.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { CoinGeckoClient, COINGECKO_KEY_HEADER, COINGECKO_PRO_BASE } from "@midpoint/core/coingecko";
import { evaluateReplay } from "@midpoint/core/evaluate";
import type { FetchLike } from "@midpoint/core/http";
import { CANDLE_LIMIT, parseTokenSnapshot } from "@midpoint/core/coingecko";
import {
  CALM_OFFSET_SECS,
  CHART_AFTER_SECS,
  CHART_BEFORE_SECS,
  REPLAY_RECORDING_VERSION,
  type ReplayRecording,
  recordedMintCheck,
} from "@midpoint/core/replay";

import { parseArgs } from "./lib";

const GECKOTERMINAL = "https://api.geckoterminal.com/api/v2/";
const MAINNET_RPC = "https://api.mainnet-beta.solana.com";
type Source = "geckoterminal" | "coingecko";
/** GeckoTerminal's public limit is 30 calls a minute; the Analyst plan's is 500. */
const SPACING_MS: Record<Source, number> = { geckoterminal: 3_000, coingecko: 200 };

interface Captured {
  url: string;
  fetchedUrl: string;
  fetchedAtMs: number;
  text: string;
}

function recordingFetch(captured: Map<string, Captured>, source: Source): FetchLike {
  let last = 0;
  const headers: Record<string, string> = { accept: "application/json" };
  if (source === "coingecko") {
    const key = process.env.COINGECKO_API_KEY;
    if (!key) throw new Error("--source coingecko needs COINGECKO_API_KEY");
    headers[COINGECKO_KEY_HEADER] = key;
  }
  return async (url) => {
    const prefix = `${COINGECKO_PRO_BASE}/onchain/`;
    if (!url.startsWith(prefix)) throw new Error(`unexpected URL ${url}`);
    // No API key goes to GeckoTerminal: it is a public API.
    const fetchedUrl = source === "coingecko" ? url : GECKOTERMINAL + url.slice(prefix.length);
    const wait = last + SPACING_MS[source] - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    // Rate limits are per minute: a 429 waits and retries.
    let res = await fetch(fetchedUrl, { headers });
    for (let attempt = 0; res.status === 429 && attempt < 8; attempt++) {
      await new Promise((r) => setTimeout(r, 20_000));
      res = await fetch(fetchedUrl, { headers });
    }
    last = Date.now();
    const text = await res.text();
    if (res.ok) captured.set(url, { url, fetchedUrl, fetchedAtMs: Date.now(), text });
    return { status: res.status, text: async () => text };
  };
}

async function mintAccount(mint: string): Promise<{ text: string; fetchedAtMs: number }> {
  const res = await fetch(MAINNET_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [mint, { encoding: "base64", commitment: "finalized" }],
    }),
  });
  if (!res.ok) throw new Error(`mainnet RPC ${res.status}`);
  return { text: await res.text(), fetchedAtMs: Date.now() };
}

function utc(t: number): string {
  return new Date(t * 1000).toISOString().replace(".000Z", "Z");
}

async function main(): Promise<void> {
  const args = parseArgs();
  const mint = args.get("mint");
  if (!mint) throw new Error("--mint is required");
  const source = (args.get("source") ?? "geckoterminal") as Source;
  if (source !== "geckoterminal" && source !== "coingecko") throw new Error("--source is geckoterminal or coingecko");

  const account = await mintAccount(mint);
  // --token2022: apply the token2022 build's rules (Token-2022 mints with metadata only).
  const token2022Build = args.get("token2022") === "true";
  const checkMint = async () => recordedMintCheck({ mint, mintAccount: account, token2022Build });

  const captured = new Map<string, Captured>();
  const coingecko = new CoinGeckoClient({ apiKey: "recording", fetch: recordingFetch(captured, source) });
  const deps = { coingecko, checkMint };

  const explore = args.get("explore");
  if (explore) {
    const [from, to] = explore.split(",").map(Number);
    if (!from || !to || to < from) throw new Error("--explore takes <from>,<to> unix seconds");
    for (let t = from; t <= to; t += 60) {
      const { report } = await evaluateReplay(deps, mint, t);
      const pools = report.pools
        .filter((p) => p.status === "used" || p.status === "excluded")
        .map((p) => `${p.address.slice(0, 6)} ${p.status} dev=${p.deviation ?? "-"}`)
        .join("; ");
      console.log(`${utc(t)} ${report.decision === "accepted" ? "WOULD SIGN" : `REFUSED ${report.reason}`} ${pools}`);
    }
    return;
  }

  const pool = args.get("pool");
  const spikeAt = Number(args.get("spike"));
  const out = args.get("out");
  if (!pool || !out || !Number.isSafeInteger(spikeAt) || spikeAt % 60 !== 0) {
    throw new Error("--pool, --out and a minute-aligned --spike are required");
  }
  const calmAt = spikeAt - CALM_OFFSET_SECS;
  for (const t of [calmAt, spikeAt]) {
    const { report } = await evaluateReplay(deps, mint, t);
    const row = report.pools.find((p) => p.address === pool);
    console.log(
      `${utc(t)}: ${report.decision} (${report.reason ?? "all guards passed"}) spike pool ${row?.status ?? "absent"} dev=${row?.deviation ?? "-"}`,
    );
  }

  const snapshotRes = [...captured.values()].find((c) => c.url === coingecko.tokenUrl(mint));
  if (!snapshotRes) throw new Error("token snapshot was not captured");
  const snapshot = parseTokenSnapshot(snapshotRes.text);
  const poolSnap = snapshot.pools.find((p) => p.address === pool);
  if (!poolSnap) throw new Error(`pool ${pool} is not among the token's top pools`);

  // The chart is the hour around the spike; it is not part of any evaluation.
  const chartUrl = coingecko
    .candlesUrl(pool, mint, spikeAt + CHART_AFTER_SECS)
    .replace(`limit=${CANDLE_LIMIT}`, `limit=${(CHART_BEFORE_SECS + CHART_AFTER_SECS) / 60}`);
  const chartCaptured = new Map<string, Captured>();
  const res = await recordingFetch(chartCaptured, source)(chartUrl, { headers: {}, signal: AbortSignal.timeout(30_000) });
  if (res.status !== 200) throw new Error(`chart candles: HTTP ${res.status}`);
  const chart = chartCaptured.get(chartUrl)!;

  const recording: ReplayRecording = {
    version: REPLAY_RECORDING_VERSION,
    source:
      source === "coingecko"
        ? "CoinGecko Pro API (/onchain endpoints); mint account from mainnet public RPC"
        : "GeckoTerminal public API (CoinGecko's onchain data, same JSON:API format as CoinGecko /onchain); mint account from mainnet public RPC",
    mint,
    token2022Build,
    event: {
      symbol: snapshot.symbol,
      name: snapshot.name,
      pool,
      poolName: poolSnap.name,
      dex: poolSnap.dex,
      spikeAt,
      calmAt,
      chartLink: `https://www.geckoterminal.com/solana/pools/${pool}`,
    },
    mintAccount: account,
    responses: [...captured.values()].sort((a, b) => a.fetchedAtMs - b.fetchedAtMs),
    chart,
  };
  const file = resolve(out);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(recording, null, 1)}\n`);
  console.log(`wrote ${captured.size} responses and the chart to ${file}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
