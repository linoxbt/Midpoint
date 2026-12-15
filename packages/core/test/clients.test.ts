import { describe, expect, it } from "vitest";

import {
  CoinGeckoClient,
  COINGECKO_KEY_HEADER,
  CoinGeckoResponseError,
  parseCandles,
  parseTimestamp,
  parseTokenSnapshot,
} from "../src/coingecko";
import { cmp, parseDecimal, sum, toDecimalString } from "../src/decimal";
import { type FetchLike, HttpError, parseRetryAfter, sha256Hex, TtlCache } from "../src/http";
import { JupiterClient, parsePrices, parseQuote } from "../src/jupiter";
import { fakeFetch, recorded } from "./fake-fetch";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const ORCA_POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9";
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const KEY = "test-key-not-real";

describe("parseTokenSnapshot (recorded)", () => {
  const t = parseTokenSnapshot(recorded("token-bonk.json"));

  it("reads token fields exactly", () => {
    expect(t.mint).toBe(BONK);
    expect(t.decimals).toBe(5);
    expect(toDecimalString(t.priceUsd!, 30)).toBe("0.000001889667625");
    // 150-digit reserve string, kept whole.
    expect(toDecimalString(t.totalReserveUsd!, 8)).toBe("1260662.75432384");
  });

  it("resolves top pools from `included`, in relationship order", () => {
    expect(t.pools.length).toBe(3);
    const p = t.pools[0]!;
    expect(p.address).toBe(ORCA_POOL);
    expect(p.dex).toBe("orca");
    expect(p.baseMint).toBe(BONK);
    expect(p.quoteMint).toBe(WSOL);
    expect(toDecimalString(p.reserveUsd!)).toBe("182519.1254");
    expect(toDecimalString(p.baseTokenPriceUsd!, 30)).toBe("0.00000188966762540165445335");
    expect(toDecimalString(p.quoteTokenPriceUsd!)).toBe("57.815");
    expect(p.createdAt).toBe(Date.parse("2026-05-01T00:00:04Z") / 1000);
    expect(toDecimalString(p.volumeUsd.m5!)).toBe("115.3491691724");
  });
});

describe("parseTimestamp (F13)", () => {
  it("reads a timestamp without a zone as UTC, whatever the machine's time zone", () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      expect(new Date(2024, 0, 1).getTimezoneOffset()).toBe(300);
      expect(parseTimestamp("2024-01-01T00:00:00")).toBe(1_704_067_200);
      expect(parseTimestamp("2024-01-01T00:00:00.5")).toBe(1_704_067_200);
      expect(parseTimestamp("2024-01-01 00:00")).toBe(1_704_067_200);
      expect(parseTimestamp("2024-01-01T00:00:00Z")).toBe(1_704_067_200);
      expect(parseTimestamp("2024-01-01T02:00:00+02:00")).toBe(1_704_067_200);
      expect(parseTimestamp("not a date")).toBeNull();
      expect(parseTimestamp(null)).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

describe("parseCandles (recorded)", () => {
  const candles = parseCandles(recorded("ohlcv-bonk-orca.json"));

  it("returns 40 candles oldest first with exact values", () => {
    expect(candles.length).toBe(40);
    expect(candles[0]!.timestamp).toBe(1797087180);
    const last = candles.at(-1)!;
    expect(last.timestamp).toBe(1797089940);
    expect(cmp(last.high, parseDecimal("1.8942807554042744e-06"))).toBe(0);
    expect(cmp(last.volume, parseDecimal("0.03505121097499999"))).toBe(0);
    for (let i = 1; i < candles.length; i++) expect(candles[i]!.timestamp).toBeGreaterThan(candles[i - 1]!.timestamp);
  });

  it("candle volume is USD: the last 5 minutes sum to the pool's volume_usd.m5", () => {
    // Recorded at 1797090042; m5 covers minutes starting after 1797089742.
    const pool = parseTokenSnapshot(recorded("token-bonk.json")).pools[0]!;
    const recent = candles.filter((c) => c.timestamp > 1797090042 - 300);
    const total = sum(recent.map((c) => c.volume));
    expect(toDecimalString(total, 4)).toBe(toDecimalString(pool.volumeUsd.m5!, 4));
  });
});

describe("CoinGeckoClient", () => {
  function client(now = { ms: 1_000_000 }) {
    const f = fakeFetch({ "/tokens/": recorded("token-bonk.json"), "/ohlcv/": recorded("ohlcv-bonk-orca.json") });
    const c = new CoinGeckoClient({ apiKey: KEY, fetch: f, nowMs: () => now.ms });
    return { c, f, now };
  }

  it("builds the spec's URLs and sends the key as a header", async () => {
    const { c, f } = client();
    await c.token(BONK);
    await c.candles(ORCA_POOL, BONK);
    expect(f.calls[0]!.url).toBe(`https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/${BONK}?include=top_pools`);
    expect(f.calls[1]!.url).toBe(
      `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${ORCA_POOL}/ohlcv/minute?aggregate=1&limit=40&currency=usd&token=${BONK}`,
    );
    for (const call of f.calls) {
      expect(call.headers[COINGECKO_KEY_HEADER]).toBe(KEY);
      expect(call.url).not.toContain(KEY);
    }
  });

  it("adds before_timestamp for replay", () => {
    expect(client().c.candlesUrl(ORCA_POOL, BONK, 1797000000)).toContain("&before_timestamp=1797000000");
  });

  it("keeps the raw body and its SHA-256", async () => {
    const { c } = client();
    const res = await c.token(BONK);
    expect(res.source.text).toBe(recorded("token-bonk.json"));
    expect(res.source.sha256).toBe(sha256Hex(recorded("token-bonk.json")));
    expect(res.source.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("caches each URL for 15 seconds", async () => {
    const { c, f, now } = client();
    await c.token(BONK);
    now.ms += 14_999;
    await c.token(BONK);
    expect(f.calls.length).toBe(1);
    now.ms += 1;
    await c.token(BONK);
    expect(f.calls.length).toBe(2);
  });

  it("shares one request among concurrent callers", async () => {
    const { c, f } = client();
    await Promise.all([c.token(BONK), c.token(BONK), c.token(BONK)]);
    expect(f.calls.length).toBe(1);
  });

  it("does not cache failures and never leaks the key in errors", async () => {
    const f = fakeFetch({ "/tokens/": { status: 429, body: "rate limited" } });
    const c = new CoinGeckoClient({ apiKey: KEY, fetch: f });
    const err = await c.token(BONK).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(429);
    expect((err as Error).message).not.toContain(KEY);
    await c.token(BONK).catch(() => undefined);
    expect(f.calls.length).toBe(2);
  });

  it("requires a key", () => {
    expect(() => new CoinGeckoClient({ apiKey: "" })).toThrow(/key is required/);
  });

  it("rejects malformed bodies", async () => {
    const f = fakeFetch({ "/tokens/": '{"data":[]}', "/ohlcv/": '{"data":{"attributes":{"ohlcv_list":[[1,2]]}}}' });
    const c = new CoinGeckoClient({ apiKey: KEY, fetch: f });
    await expect(c.token(BONK)).rejects.toThrow(/InvalidResponse/);
    await expect(c.candles(ORCA_POOL, BONK)).rejects.toThrow(/InvalidResponse/);
  });
});

describe("S8: 429 handling and the call budget hook", () => {
  /** Answers each call from the list in turn. */
  function sequence(answers: { status: number; body: string; retryAfter?: string }[]) {
    const calls: string[] = [];
    const f = (async (url: string) => {
      calls.push(url);
      const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      return { status: a.status, text: async () => a.body, headers: { get: (n: string) => (n === "retry-after" ? (a.retryAfter ?? null) : null) } };
    }) as unknown as FetchLike;
    return { f, calls };
  }

  it("retries a 429 once after a short Retry-After", async () => {
    const { f, calls } = sequence([{ status: 429, body: "", retryAfter: "2" }, { status: 200, body: recorded("token-bonk.json") }]);
    const waits: number[] = [];
    const c = new CoinGeckoClient({ apiKey: KEY, fetch: f, sleep: async (ms) => void waits.push(ms) });
    const res = await c.token(BONK);
    expect(res.data.mint).toBe(BONK);
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it("gives up after one retry, and never waits for a long Retry-After", async () => {
    for (const [answers, expectCalls, retryAfter] of [
      [[{ status: 429, body: "", retryAfter: "1" }, { status: 429, body: "", retryAfter: "40" }], 2, 40],
      [[{ status: 429, body: "", retryAfter: "60" }], 1, 60],
      [[{ status: 429, body: "" }], 1, undefined],
    ] as const) {
      const { f, calls } = sequence([...answers]);
      const waits: number[] = [];
      const c = new CoinGeckoClient({ apiKey: KEY, fetch: f, sleep: async (ms) => void waits.push(ms) });
      const err = (await c.token(BONK).catch((e: unknown) => e)) as HttpError;
      expect(err.code).toBe("UpstreamRateLimited");
      expect(err.retryAfterSecs).toBe(retryAfter);
      expect(calls).toHaveLength(expectCalls);
      expect(waits.every((w) => w <= 5000)).toBe(true);
    }
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(parseRetryAfter("3", 0)).toBe(3);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 0)).toBe(10);
    expect(parseRetryAfter("soon", 0)).toBeNull();
    expect(parseRetryAfter(null, 0)).toBeNull();
  });

  it("asks the budget before each upstream call, not on cache hits", async () => {
    const f = fakeFetch({ "/tokens/": recorded("token-bonk.json") });
    const asked: string[] = [];
    const c = new CoinGeckoClient({ apiKey: KEY, fetch: f, beforeFetch: async (url) => void asked.push(url) });
    await c.token(BONK);
    await c.token(BONK);
    expect(asked).toHaveLength(1);
    const refusing = new CoinGeckoClient({
      apiKey: KEY,
      fetch: f,
      beforeFetch: async () => {
        throw new Error("budget");
      },
    });
    await expect(refusing.token(BONK)).rejects.toThrow("budget");
    expect(f.calls).toHaveLength(1);
  });

  it("F11: the retry after a 429 asks the budget again, and a refusal stops it", async () => {
    const ok = recorded("token-bonk.json");
    const a = sequence([{ status: 429, body: "", retryAfter: "1" }, { status: 200, body: ok }]);
    const asked: string[] = [];
    const c = new CoinGeckoClient({ apiKey: KEY, fetch: a.f, sleep: async () => {}, beforeFetch: async (url) => void asked.push(url) });
    await c.token(BONK);
    expect(asked).toHaveLength(2);
    expect(a.calls).toHaveLength(2);

    const b = sequence([{ status: 429, body: "", retryAfter: "1" }, { status: 200, body: ok }]);
    let allowed = 1;
    const budgeted = new CoinGeckoClient({
      apiKey: KEY,
      fetch: b.f,
      sleep: async () => {},
      beforeFetch: async () => {
        if (allowed-- <= 0) throw new Error("budget");
      },
    });
    await expect(budgeted.token(BONK)).rejects.toThrow("budget");
    expect(b.calls).toHaveLength(1);
  });

  it("B15: a preview's budget refusal is never handed to a signing request sharing the cache", async () => {
    const f = fakeFetch({ "/tokens/": recorded("token-bonk.json") });
    const cache = new TtlCache(15_000);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const preview = new CoinGeckoClient({
      apiKey: KEY,
      fetch: f,
      cache,
      beforeFetch: async () => {
        await gate;
        throw new Error("preview budget exhausted");
      },
    });
    const attest = new CoinGeckoClient({ apiKey: KEY, fetch: f, cache, beforeFetch: async () => {} });
    const p = preview.token(BONK);
    const s = attest.token(BONK);
    release();
    await expect(p).rejects.toThrow("preview budget exhausted");
    await expect(s).resolves.toMatchObject({ data: { mint: BONK } });
    // Within one client, concurrent callers still share a single upstream call.
    const solo = new CoinGeckoClient({ apiKey: KEY, fetch: f, cache: new TtlCache(15_000) });
    const before = f.calls.length;
    await Promise.all([solo.token(BONK), solo.token(BONK), solo.token(BONK)]);
    expect(f.calls.length - before).toBe(1);
  });

  it("reports a malformed body as InvalidResponse with the body's hash", async () => {
    for (const body of ["<html>gateway</html>", '{"data":[]}']) {
      const c = new CoinGeckoClient({ apiKey: KEY, fetch: fakeFetch({ "/tokens/": body }) });
      const err = (await c.token(BONK).catch((e: unknown) => e)) as CoinGeckoResponseError;
      expect(err).toBeInstanceOf(CoinGeckoResponseError);
      expect(err.code).toBe("InvalidResponse");
      expect(err.bodySha256).toBe(sha256Hex(body));
    }
  });
});

describe("TtlCache", () => {
  it("evicts the oldest entry past its size", async () => {
    const cache = new TtlCache(60_000, () => 0, 2);
    let loads = 0;
    const load = (k: string) => async () => ({ url: k, text: k, sha256: "", fetchedAtMs: (loads++, 0) });
    await cache.get("a", load("a"));
    await cache.get("b", load("b"));
    await cache.get("c", load("c"));
    await cache.get("b", load("b"));
    await cache.get("a", load("a"));
    expect(loads).toBe(4);
  });
});

describe("Jupiter (recorded)", () => {
  it("parses a quote", () => {
    const q = parseQuote(recorded("jup-quote-bonk.json"));
    expect(q.inputMint).toBe(BONK);
    expect(q.outputMint).toBe(USDC);
    expect(q.inAmount).toBe(100_000_000_000_000n);
    expect(q.outAmount).toBe(1_890_840_665n);
    expect(toDecimalString(q.priceImpact, 28)).toBe("0.0016009009672639272764704329");
    expect(q.venues.length).toBeGreaterThan(0);
  });

  it("parses prices, keeping the number text exact", () => {
    const p = parsePrices(recorded("jup-price-bonk.json")).get(BONK)!;
    expect(toDecimalString(p.usdPrice, 30)).toBe("0.000001893668584513554");
    expect(p.decimals).toBe(5);
  });

  it("client caches quotes for 10 seconds and sends the key when set", async () => {
    const now = { ms: 0 };
    const f = fakeFetch({ "/swap/v1/quote": recorded("jup-quote-bonk.json"), "/price/v3": recorded("jup-price-bonk.json") });
    const j = new JupiterClient({ apiKey: "jup-test", fetch: f, nowMs: () => now.ms });
    await j.quote(BONK, USDC, 100_000_000_000_000n);
    now.ms = 9_999;
    await j.quote(BONK, USDC, 100_000_000_000_000n);
    expect(f.calls.length).toBe(1);
    now.ms = 10_000;
    await j.quote(BONK, USDC, 100_000_000_000_000n);
    expect(f.calls.length).toBe(2);
    expect(f.calls[0]!.url).toBe(
      `https://api.jup.ag/swap/v1/quote?inputMint=${BONK}&outputMint=${USDC}&amount=100000000000000&slippageBps=50`,
    );
    expect(f.calls[0]!.headers["x-api-key"]).toBe("jup-test");
    const prices = await j.prices([BONK]);
    expect(prices.data.has(BONK)).toBe(true);
  });

  it("works without a key", async () => {
    const f = fakeFetch({ "/price/v3": recorded("jup-price-bonk.json") });
    await new JupiterClient({ fetch: f }).prices([BONK]);
    expect(f.calls[0]!.headers["x-api-key"]).toBeUndefined();
  });
});

