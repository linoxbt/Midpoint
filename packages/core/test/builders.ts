/**
 * SIMULATED TEST DATA builders: CoinGecko-shaped JSON:API documents with
 * made-up pools and candles, fed through the real parsers and client. Every
 * test that uses them carries "SIMULATED TEST DATA" in its name.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { base58Encode } from "../src/base58";
import { CoinGeckoClient } from "../src/coingecko";
import type { EvaluateDeps } from "../src/evaluate";
import { CANDLE_FETCH_LAG_SECS } from "../src/guards";
import { type AccountData, base64ToBytes, checkMintRules, type MintCheck } from "../src/solana";
import { fakeFetch } from "./fake-fetch";

/** Evaluation time, on a minute boundary. */
export const NOW = 1_797_090_000;
/** When marketDeps' fake upstream answers: CANDLE_FETCH_LAG_SECS after NOW. */
export const FETCHED_AT = NOW + CANDLE_FETCH_LAG_SECS;
export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** A deterministic 32-byte address: every byte is `n`. */
export function addr(n: number): string {
  return base58Encode(new Uint8Array(32).fill(n));
}

export const MINT = addr(7);

export interface PoolSpec {
  address: string;
  /** reserve_in_usd as CoinGecko sends it (a decimal string). */
  reserve: string | null;
  /** Live USD price of the token on its side of the pool. */
  live: string | null;
  /** Which side the token is on; "none" puts two other tokens in the pool. */
  side?: "base" | "quote" | "none";
  /** Seconds before NOW the pool was created; null omits pool_created_at. */
  ageSecs?: number | null;
  /** Price of the other token. */
  otherPrice?: string;
  dex?: string;
  /** volume_usd.h24; omitted when absent. */
  volume24h?: string;
  /**
   * The pool's other token (the side that is not the mint). Defaults to USDC
   * when the mint is base and SOL when it is quote, both trusted quote assets;
   * set it to an attacker's token to build an untrusted-quote pool.
   */
  other?: string;
}

/** GET /onchain/networks/solana/tokens/{mint}?include=top_pools. */
export function tokenDoc(mint: string, pools: PoolSpec[], now = NOW, decimals: number | null = 6): string {
  const included = pools.map((p) => {
    const side = p.side ?? "base";
    const other = p.other ?? (side === "quote" ? SOL : USDC);
    const base = side === "base" ? mint : side === "quote" ? other : addr(250);
    const quote = side === "quote" ? mint : side === "base" ? other : USDC;
    const otherPrice = p.otherPrice ?? (side === "quote" ? "150.25" : "1.0");
    const created = p.ageSecs === null ? null : new Date((now - (p.ageSecs ?? 86_400)) * 1000).toISOString();
    return {
      id: `solana_${p.address}`,
      type: "pool",
      attributes: {
        address: p.address,
        name: "SIM / SIM",
        base_token_price_usd: side === "base" ? p.live : otherPrice,
        quote_token_price_usd: side === "quote" ? p.live : otherPrice,
        reserve_in_usd: p.reserve,
        pool_created_at: created,
        volume_usd: { m5: "100.0", ...(p.volume24h === undefined ? {} : { h24: p.volume24h }) },
      },
      relationships: {
        base_token: { data: { id: `solana_${base}`, type: "token" } },
        quote_token: { data: { id: `solana_${quote}`, type: "token" } },
        dex: { data: { id: p.dex ?? "simdex", type: "dex" } },
      },
    };
  });
  return JSON.stringify({
    data: {
      id: `solana_${mint}`,
      type: "token",
      attributes: { address: mint, name: "Simulated", symbol: "SIM", decimals, price_usd: "1.0" },
      relationships: { top_pools: { data: pools.map((p) => ({ id: `solana_${p.address}`, type: "pool" })) } },
    },
    included,
  });
}

/** One candle row: values are literal JSON number text, as CoinGecko sends them. */
export interface CandleRow {
  t: number;
  o?: string;
  h: string;
  l: string;
  c: string;
  v: string;
}

/** `count` flat candles at `price` (h = l = c), one per minute ending just before `end`. */
export function flatCandles(price: string, opts: { count?: number; volume?: string; end?: number } = {}): CandleRow[] {
  const { count = 30, volume = "100", end = NOW } = opts;
  return Array.from({ length: count }, (_, i) => ({ t: end - 60 * (i + 1), h: price, l: price, c: price, v: volume }));
}

/** GET .../ohlcv/minute, newest first, numbers written as raw JSON literals. */
export function ohlcvDoc(rows: CandleRow[]): string {
  const sorted = [...rows].sort((a, b) => b.t - a.t);
  const list = sorted.map((r) => `[${r.t},${r.o ?? r.c},${r.h},${r.l},${r.c},${r.v}]`).join(",");
  return `{"data":{"id":"sim","type":"ohlcv_request_response","attributes":{"ohlcv_list":[${list}]}},"meta":{}}`;
}

// ---------------------------------------------------------------------------
// Mint accounts (written by programs/midpoint/tests/core_fixtures.rs)
// ---------------------------------------------------------------------------

interface MintFixture {
  name: string;
  owner: string;
  dataBase64: string;
}
const accounts = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/accounts.json", import.meta.url)), "utf8"),
) as { usdcMint: string; mints: MintFixture[] };

export function mintAccount(name: string): AccountData {
  const m = accounts.mints.find((x) => x.name === name);
  if (!m) throw new Error(`no mint fixture ${name}`);
  return { owner: m.owner, lamports: 1_461_600n, executable: false, data: base64ToBytes(m.dataBase64) };
}

export function mintCheckFor(name: string, mint = MINT): MintCheck {
  return checkMintRules(mint, mintAccount(name), { usdcMint: accounts.usdcMint, token2022Enabled: true });
}

// ---------------------------------------------------------------------------
// A complete simulated market
// ---------------------------------------------------------------------------

export interface Market {
  pools: PoolSpec[];
  candles: Record<string, CandleRow[]>;
  /** Mint fixture name for guard 4; defaults to a clean, revoked mint. */
  mintFixture?: string;
  mint?: string;
  /** CoinGecko's decimals for the token; defaults to 6, the classic mint fixtures'. */
  decimals?: number | null;
}

/** Deps wired to a fake upstream; `fetch.calls` records every request. */
export function marketDeps(market: Market) {
  const mint = market.mint ?? MINT;
  const routes: Record<string, string> = {
    [`/tokens/${mint}?include=top_pools`]: tokenDoc(mint, market.pools, NOW, market.decimals === undefined ? 6 : market.decimals),
  };
  for (const [pool, rows] of Object.entries(market.candles)) routes[`/pools/${pool}/ohlcv/minute`] = ohlcvDoc(rows);
  const fetch = fakeFetch(routes);
  // Responses "arrive" CANDLE_FETCH_LAG_SECS after NOW, so the minute ending at NOW counts as complete (guards.ts poolWindowEnd).
  const coingecko = new CoinGeckoClient({ apiKey: "test-key", fetch, nowMs: () => FETCHED_AT * 1000 });
  let mintChecks = 0;
  const deps: EvaluateDeps = {
    coingecko,
    checkMint: async (m) => {
      mintChecks++;
      return mintCheckFor(market.mintFixture ?? "classic-revoked", m);
    },
  };
  return { deps, fetch, mint, mintChecks: () => mintChecks };
}

/** Pools P1..Pn with flat candles at their live price (no deviation). */
export function simplePools(specs: { reserve: string; price: string; side?: "base" | "quote" }[]): Market {
  const pools = specs.map((s, i) => ({ address: addr(100 + i), reserve: s.reserve, live: s.price, side: s.side }));
  const candles = Object.fromEntries(specs.map((s, i) => [addr(100 + i), flatCandles(s.price)]));
  return { pools, candles };
}
