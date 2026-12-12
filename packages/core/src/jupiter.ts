/**
 * Jupiter client: indicative swap quotes for the savings meter and a
 * second-source price for the verification page. Comparison only: nothing
 * from Jupiter ever enters an attestation.
 *
 * The free tier allows about one request per second, so quotes are cached
 * for 10 seconds and only ever fetched server-side.
 */
import { CACHE } from "./config";
import { decimalFrom, NumberText, parseJsonExact, type Ratio } from "./decimal";
import { type FetchLike, type Fetched, getText, HttpError, type RawResponse, TtlCache } from "./http";

export const JUPITER_BASE = "https://api.jup.ag";
export const JUPITER_KEY_HEADER = "x-api-key";
/** Slippage sent with indicative quotes. Only the quoted outAmount is used. */
export const QUOTE_SLIPPAGE_BPS = 50;

export interface Quote {
  inputMint: string;
  outputMint: string;
  inAmount: bigint;
  outAmount: bigint;
  /** Fraction, e.g. 0.0016 = 0.16%. */
  priceImpact: Ratio;
  /** Venues in the route, for display. */
  venues: string[];
}

export interface JupiterPrice {
  mint: string;
  usdPrice: Ratio;
  decimals: number | null;
}

export class JupiterResponseError extends HttpError {
  constructor(what: string, detail: string) {
    super("InvalidResponse", `Jupiter ${what}: ${detail}`);
  }
}

function bigintField(value: unknown, what: string): bigint {
  const text = value instanceof NumberText ? value.text : value;
  if (typeof text !== "string" || !/^\d+$/.test(text)) throw new JupiterResponseError("quote", `${what} is not an integer`);
  return BigInt(text);
}

/** Parses GET /swap/v1/quote. */
export function parseQuote(text: string): Quote {
  const q = parseJsonExact(text) as Record<string, unknown>;
  if (!q || typeof q !== "object") throw new JupiterResponseError("quote", "expected an object");
  if (typeof q.inputMint !== "string" || typeof q.outputMint !== "string") {
    throw new JupiterResponseError("quote", "missing mints");
  }
  const venues = Array.isArray(q.routePlan)
    ? [...new Set(q.routePlan.map((r) => String((r as { swapInfo?: { label?: unknown } }).swapInfo?.label ?? "")).filter(Boolean))]
    : [];
  return {
    inputMint: q.inputMint,
    outputMint: q.outputMint,
    inAmount: bigintField(q.inAmount, "inAmount"),
    outAmount: bigintField(q.outAmount, "outAmount"),
    priceImpact: decimalFrom(q.priceImpactPct, "priceImpactPct"),
    venues,
  };
}

/** Parses GET /price/v3?ids=...; mints Jupiter has no price for are absent. */
export function parsePrices(text: string): Map<string, JupiterPrice> {
  const doc = parseJsonExact(text) as Record<string, unknown>;
  if (!doc || typeof doc !== "object") throw new JupiterResponseError("price", "expected an object");
  const out = new Map<string, JupiterPrice>();
  for (const [mint, entry] of Object.entries(doc)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (e.usdPrice === undefined || e.usdPrice === null) continue;
    const decimals = e.decimals instanceof NumberText ? Number(e.decimals.text) : null;
    out.set(mint, { mint, usdPrice: decimalFrom(e.usdPrice, "usdPrice"), decimals });
  }
  return out;
}

export interface JupiterClientOptions {
  /** portal.jup.ag key; optional (keyless requests get lower limits). */
  apiKey?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  nowMs?: () => number;
  cache?: TtlCache;
  timeoutMs?: number;
}

export class JupiterClient {
  private readonly base: string;
  private readonly cache: TtlCache;

  constructor(private readonly opts: JupiterClientOptions = {}) {
    this.base = (opts.baseUrl ?? JUPITER_BASE).replace(/\/+$/, "");
    this.cache = opts.cache ?? new TtlCache(CACHE.JUPITER_QUOTE_TTL_SECS * 1000, opts.nowMs);
  }

  quoteUrl(inputMint: string, outputMint: string, amount: bigint): string {
    if (amount <= 0n) throw new RangeError("quote amount must be positive");
    const q = new URLSearchParams({
      inputMint,
      outputMint,
      amount: amount.toString(),
      slippageBps: String(QUOTE_SLIPPAGE_BPS),
    });
    return `${this.base}/swap/v1/quote?${q}`;
  }

  priceUrl(mints: readonly string[]): string {
    if (mints.length === 0) throw new RangeError("at least one mint is required");
    return `${this.base}/price/v3?ids=${[...mints].sort().map(encodeURIComponent).join(",")}`;
  }

  /** Indicative quote selling `amount` base units of `inputMint` for `outputMint`. */
  async quote(inputMint: string, outputMint: string, amount: bigint): Promise<Fetched<Quote>> {
    const source = await this.get(this.quoteUrl(inputMint, outputMint, amount));
    return { data: parseQuote(source.text), source };
  }

  async prices(mints: readonly string[]): Promise<Fetched<Map<string, JupiterPrice>>> {
    const source = await this.get(this.priceUrl(mints));
    return { data: parsePrices(source.text), source };
  }

  private get(url: string): Promise<RawResponse> {
    const headers: Record<string, string> = this.opts.apiKey ? { [JUPITER_KEY_HEADER]: this.opts.apiKey } : {};
    return this.cache.get(url, () =>
      getText(url, { headers, fetch: this.opts.fetch, nowMs: this.opts.nowMs, timeoutMs: this.opts.timeoutMs }),
    );
  }
}
