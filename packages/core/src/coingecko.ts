/**
 * CoinGecko onchain API client (Analyst plan): the token snapshot with its
 * top pools, 1-minute pool candles, and token info.
 *
 * Responses are JSON:API documents. Every number is parsed exactly: prices
 * and reserves arrive as decimal strings, candle values as JSON numbers whose
 * source text is kept (see `parseJsonExact`). Nothing here decides anything;
 * the guard engine (guards.ts) does.
 */
import { CACHE } from "./config";
import { decimalFrom, NumberText, parseJsonExact, type Ratio } from "./decimal";
import { type FetchLike, type Fetched, getText, HttpError, type RawResponse, TtlCache } from "./http";

export const COINGECKO_PRO_BASE = "https://pro-api.coingecko.com/api/v3";
export const COINGECKO_KEY_HEADER = "x-cg-pro-api-key";
/** Candles requested per pool: the 30-minute window plus slack for the open minute and gaps. */
export const CANDLE_LIMIT = 40;
const NETWORK = "solana";
const ID_PREFIX = `${NETWORK}_`;

export interface PoolSnapshot {
  address: string;
  name: string | null;
  /** DEX id, e.g. "orca", "raydium". */
  dex: string | null;
  baseMint: string;
  quoteMint: string;
  reserveUsd: Ratio | null;
  baseTokenPriceUsd: Ratio | null;
  quoteTokenPriceUsd: Ratio | null;
  /** Unix seconds, from pool_created_at. */
  createdAt: number | null;
  /** volume_usd.m5 / m30 etc., when present. */
  volumeUsd: Partial<Record<string, Ratio>>;
}

export interface TokenSnapshot {
  mint: string;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  priceUsd: Ratio | null;
  totalReserveUsd: Ratio | null;
  /** The pools CoinGecko includes with include=top_pools, in its order. */
  pools: PoolSnapshot[];
}

export interface Candle {
  /** Unix seconds at the start of the minute. */
  timestamp: number;
  open: Ratio;
  high: Ratio;
  low: Ratio;
  close: Ratio;
  volume: Ratio;
}

export interface TokenInfo {
  mint: string;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  gtScore: Ratio | null;
  holders: number | null;
  isHoneypot: boolean | null;
}

export class CoinGeckoResponseError extends HttpError {
  constructor(what: string, detail: string) {
    super("InvalidResponse", `CoinGecko ${what}: ${detail}`);
  }
}

// ---------------------------------------------------------------------------
// Parsing (exported for fixtures and the verification page)
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function obj(value: unknown, what: string): Json {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CoinGeckoResponseError(what, "expected an object");
  }
  return value as Json;
}

function optDecimal(value: unknown, what: string): Ratio | null {
  if (value === null || value === undefined || value === "") return null;
  return decimalFrom(value, what);
}

function optString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optInt(value: unknown): number | null {
  const text = value instanceof NumberText ? value.text : typeof value === "string" ? value : null;
  if (text === null || !/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** The `data.id` of a JSON:API relationship; null when the relationship is empty. */
function relId(rel: unknown, what: string): string | null {
  const data = (rel as { data?: { id?: unknown } | null } | undefined)?.data;
  if (data === null || data === undefined) return null;
  if (typeof data.id === "string") return data.id;
  throw new CoinGeckoResponseError(what, "relationship has no id");
}

function stripNetwork(id: string, what: string): string {
  if (!id.startsWith(ID_PREFIX)) throw new CoinGeckoResponseError(what, `id ${id} is not on ${NETWORK}`);
  return id.slice(ID_PREFIX.length);
}

function parseTimestamp(value: unknown): number | null {
  const text = optString(value);
  if (text === null) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function parsePool(raw: unknown): PoolSnapshot {
  const p = obj(raw, "pool");
  const a = obj(p.attributes, "pool attributes");
  const rel = obj(p.relationships, "pool relationships");
  const baseId = relId(rel.base_token, "pool base_token");
  const quoteId = relId(rel.quote_token, "pool quote_token");
  if (baseId === null || quoteId === null) throw new CoinGeckoResponseError("pool", "missing base or quote token");
  const volume: Partial<Record<string, Ratio>> = {};
  if (a.volume_usd && typeof a.volume_usd === "object") {
    for (const [k, v] of Object.entries(a.volume_usd as Json)) {
      const d = optDecimal(v, `volume_usd.${k}`);
      if (d) volume[k] = d;
    }
  }
  const address = optString(a.address) ?? stripNetwork(String(p.id), "pool id");
  return {
    address,
    name: optString(a.name),
    dex: relId(rel.dex, "pool dex"),
    baseMint: stripNetwork(baseId, "pool base_token"),
    quoteMint: stripNetwork(quoteId, "pool quote_token"),
    reserveUsd: optDecimal(a.reserve_in_usd, "reserve_in_usd"),
    baseTokenPriceUsd: optDecimal(a.base_token_price_usd, "base_token_price_usd"),
    quoteTokenPriceUsd: optDecimal(a.quote_token_price_usd, "quote_token_price_usd"),
    createdAt: parseTimestamp(a.pool_created_at),
    volumeUsd: volume,
  };
}

/** Parses GET /onchain/networks/solana/tokens/{mint}?include=top_pools. */
export function parseTokenSnapshot(text: string): TokenSnapshot {
  const doc = obj(parseJsonExact(text), "token response");
  const data = obj(doc.data, "token data");
  const a = obj(data.attributes, "token attributes");
  const mint = optString(a.address) ?? stripNetwork(String(data.id), "token id");

  // Pools listed in relationships.top_pools, resolved from `included`, in that order.
  const included = Array.isArray(doc.included) ? doc.included : [];
  const byId = new Map<string, unknown>();
  for (const item of included) {
    const it = item as { type?: unknown; id?: unknown };
    if (it.type === "pool" && typeof it.id === "string") byId.set(it.id, item);
  }
  const rel = (data.relationships as Json | undefined)?.top_pools as { data?: unknown } | undefined;
  const order = Array.isArray(rel?.data) ? (rel.data as { id?: unknown }[]).map((r) => String(r.id)) : [...byId.keys()];
  const pools: PoolSnapshot[] = [];
  for (const id of order) {
    const p = byId.get(id);
    if (p !== undefined) pools.push(parsePool(p));
  }

  return {
    mint,
    name: optString(a.name),
    symbol: optString(a.symbol),
    decimals: optInt(a.decimals),
    priceUsd: optDecimal(a.price_usd, "price_usd"),
    totalReserveUsd: optDecimal(a.total_reserve_in_usd, "total_reserve_in_usd"),
    pools,
  };
}

/**
 * Parses GET /onchain/networks/solana/pools/{pool}/ohlcv/minute. Returns
 * candles oldest first (CoinGecko sends newest first).
 */
export function parseCandles(text: string): Candle[] {
  const doc = obj(parseJsonExact(text), "ohlcv response");
  const a = obj(obj(doc.data, "ohlcv data").attributes, "ohlcv attributes");
  if (!Array.isArray(a.ohlcv_list)) throw new CoinGeckoResponseError("ohlcv", "ohlcv_list is not an array");
  const candles = a.ohlcv_list.map((row: unknown, i: number): Candle => {
    if (!Array.isArray(row) || row.length < 6) throw new CoinGeckoResponseError("ohlcv", `row ${i} is not [t,o,h,l,c,v]`);
    const timestamp = optInt(row[0]);
    if (timestamp === null) throw new CoinGeckoResponseError("ohlcv", `row ${i} has no timestamp`);
    const [, o, h, l, c, v] = row;
    return {
      timestamp,
      open: decimalFrom(o, "open"),
      high: decimalFrom(h, "high"),
      low: decimalFrom(l, "low"),
      close: decimalFrom(c, "close"),
      volume: decimalFrom(v, "volume"),
    };
  });
  return candles.sort((x, y) => x.timestamp - y.timestamp);
}

/** Parses GET /onchain/networks/solana/tokens/{mint}/info. */
export function parseTokenInfo(text: string): TokenInfo {
  const doc = obj(parseJsonExact(text), "token info response");
  const data = obj(doc.data, "token info data");
  const a = obj(data.attributes, "token info attributes");
  return {
    mint: optString(a.address) ?? stripNetwork(String(data.id), "token info id"),
    mintAuthority: optString(a.mint_authority),
    freezeAuthority: optString(a.freeze_authority),
    gtScore: optDecimal(a.gt_score, "gt_score"),
    holders: optInt((a.holders as Json | undefined)?.count),
    isHoneypot: typeof a.is_honeypot === "boolean" ? a.is_honeypot : null,
  };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface CoinGeckoClientOptions {
  /** Analyst key. Sent as a header, never in the URL. */
  apiKey: string;
  baseUrl?: string;
  fetch?: FetchLike;
  nowMs?: () => number;
  /** Shared cache; defaults to a private 15-second one. */
  cache?: TtlCache;
  timeoutMs?: number;
}

export class CoinGeckoClient {
  private readonly base: string;
  private readonly cache: TtlCache;

  constructor(private readonly opts: CoinGeckoClientOptions) {
    if (!opts.apiKey) throw new RangeError("CoinGecko API key is required");
    this.base = (opts.baseUrl ?? COINGECKO_PRO_BASE).replace(/\/+$/, "");
    this.cache = opts.cache ?? new TtlCache(CACHE.UPSTREAM_TTL_SECS * 1000, opts.nowMs);
  }

  tokenUrl(mint: string): string {
    return `${this.base}/onchain/networks/${NETWORK}/tokens/${encodeURIComponent(mint)}?include=top_pools`;
  }

  candlesUrl(pool: string, mint: string, beforeTimestamp?: number): string {
    const q = new URLSearchParams({ aggregate: "1", limit: String(CANDLE_LIMIT), currency: "usd", token: mint });
    if (beforeTimestamp !== undefined) q.set("before_timestamp", String(beforeTimestamp));
    return `${this.base}/onchain/networks/${NETWORK}/pools/${encodeURIComponent(pool)}/ohlcv/minute?${q}`;
  }

  infoUrl(mint: string): string {
    return `${this.base}/onchain/networks/${NETWORK}/tokens/${encodeURIComponent(mint)}/info`;
  }

  async token(mint: string): Promise<Fetched<TokenSnapshot>> {
    const source = await this.get(this.tokenUrl(mint));
    return { data: parseTokenSnapshot(source.text), source };
  }

  async candles(pool: string, mint: string, beforeTimestamp?: number): Promise<Fetched<Candle[]>> {
    const source = await this.get(this.candlesUrl(pool, mint, beforeTimestamp));
    return { data: parseCandles(source.text), source };
  }

  async info(mint: string): Promise<Fetched<TokenInfo>> {
    const source = await this.get(this.infoUrl(mint));
    return { data: parseTokenInfo(source.text), source };
  }

  private get(url: string): Promise<RawResponse> {
    return this.cache.get(url, () =>
      getText(url, {
        headers: { [COINGECKO_KEY_HEADER]: this.opts.apiKey },
        fetch: this.opts.fetch,
        nowMs: this.opts.nowMs,
        timeoutMs: this.opts.timeoutMs,
      }),
    );
  }
}
