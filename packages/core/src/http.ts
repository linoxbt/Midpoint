/**
 * Upstream HTTP for the data clients: GET with a timeout, a short per-URL
 * cache, and the raw response kept beside the parsed value.
 *
 * The raw text and its SHA-256 go into the attestation log
 * (source_hashes_json), so anyone holding the stored response can check it is
 * exactly what the signer saw. The cache stores raw text, not parsed values,
 * so every reader of a cached entry gets the same bytes and the same hash.
 *
 * Runs in Node and the browser: fetch and @noble/hashes only.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import { CodedError } from "./errors";

export type HttpErrorCode =
  | "UpstreamStatus"
  | "UpstreamTimeout"
  | "UpstreamUnavailable"
  | "InvalidResponse"
  /** HTTP 429 that a bounded retry did not clear; `retryAfterSecs` says when to try again. */
  | "UpstreamRateLimited";

/** An upstream failure. `status` is the HTTP status when there was one. */
export class HttpError extends CodedError<HttpErrorCode> {
  constructor(
    code: HttpErrorCode,
    message: string,
    readonly status?: number,
    /** For UpstreamRateLimited: the upstream's Retry-After, in seconds, when it sent one. */
    readonly retryAfterSecs?: number,
  ) {
    super(code, message);
  }
}

/** The fetch subset the clients use; tests pass a fake. */
export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
}>;

/** The longest Retry-After a 429 may ask for and still be retried in place. */
export const MAX_RETRY_WAIT_MS = 5_000;

/** A response as received: body text, its hash, and when it arrived. */
export interface RawResponse {
  url: string;
  text: string;
  /** Lowercase hex SHA-256 of the UTF-8 body. */
  sha256: string;
  /** Unix milliseconds when the body was received (not when it was read from cache). */
  fetchedAtMs: number;
}

/** A parsed value with the response it came from. */
export interface Fetched<T> {
  data: T;
  source: RawResponse;
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

/**
 * Per-key cache with a fixed lifetime and in-flight de-duplication: callers
 * asking for the same URL while a request is outstanding share it, so a burst
 * of attestation requests costs one upstream call. Failures are not cached.
 *
 * In-flight loads are shared only within one `scope` (a client): clients that
 * share the cache but not a budget (the preview and attestation CoinGecko
 * clients) never join each other's load, so one client's budget refusal or
 * failure is never handed to the other. Completed responses are shared by key.
 */
export class TtlCache {
  private readonly entries = new Map<string, RawResponse>();
  private readonly inflight = new Map<string, Promise<RawResponse>>();

  constructor(
    private readonly ttlMs: number,
    private readonly nowMs: () => number = Date.now,
    private readonly maxEntries = 1_000,
  ) {}

  async get(key: string, load: () => Promise<RawResponse>, scope = ""): Promise<RawResponse> {
    const hit = this.entries.get(key);
    if (hit && this.nowMs() - hit.fetchedAtMs < this.ttlMs) return hit;

    // NUL cannot appear in a URL, so scopes never collide with keys.
    const flight = `${scope}\u0000${key}`;
    const pending = this.inflight.get(flight);
    if (pending) return pending;

    const p = load()
      .then((res) => {
        this.store(key, res);
        return res;
      })
      .finally(() => this.inflight.delete(flight));
    this.inflight.set(flight, p);
    return p;
  }

  clear(): void {
    this.entries.clear();
  }

  private store(key: string, res: RawResponse): void {
    this.entries.delete(key);
    this.entries.set(key, res);
    // Evict oldest first; Map iterates in insertion order.
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export interface GetOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetch?: FetchLike;
  nowMs?: () => number;
  /** Waits before the one retry after a 429; tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  /** The longest Retry-After to wait for in place (default MAX_RETRY_WAIT_MS); 0 never retries. */
  maxRetryWaitMs?: number;
  /**
   * Runs before the retry after a 429, as before any upstream call (the
   * caller's budget); throwing refuses the retry with that error.
   */
  beforeRetry?: () => Promise<void>;
}

/** Seconds from a Retry-After header (delta-seconds or an HTTP date); null when absent or unreadable. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d{1,6}$/.test(v)) return Number(v);
  const at = Date.parse(v);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * GET `url`; resolves only on HTTP 200. A 429 whose Retry-After is short
 * (at most maxRetryWaitMs) is retried once after that wait; any other 429 is
 * an UpstreamRateLimited error carrying the Retry-After. Header values (API
 * keys) are never included in error messages.
 */
export async function getText(url: string, opts: GetOptions = {}): Promise<RawResponse> {
  const now = opts.nowMs ?? Date.now;
  const first = await getOnce(url, opts);
  if (first.status === 429) {
    const wait = parseRetryAfter(first.retryAfter, now());
    const maxWait = opts.maxRetryWaitMs ?? MAX_RETRY_WAIT_MS;
    if (wait !== null && wait * 1000 <= maxWait) {
      await (opts.sleep ?? defaultSleep)(wait * 1000);
      await opts.beforeRetry?.();
      const second = await getOnce(url, opts);
      if (second.status === 429) throw rateLimited(url, parseRetryAfter(second.retryAfter, now()));
      return finish(url, second, now);
    }
    throw rateLimited(url, wait);
  }
  return finish(url, first, now);
}

function rateLimited(url: string, retryAfterSecs: number | null): HttpError {
  return new HttpError("UpstreamRateLimited", `HTTP 429 from ${redact(url)}`, 429, retryAfterSecs ?? undefined);
}

function finish(url: string, res: { status: number; text: string }, now: () => number): RawResponse {
  if (res.status !== 200) {
    throw new HttpError("UpstreamStatus", `HTTP ${res.status} from ${redact(url)}`, res.status);
  }
  return { url, text: res.text, sha256: sha256Hex(res.text), fetchedAtMs: now() };
}

async function getOnce(url: string, opts: GetOptions): Promise<{ status: number; text: string; retryAfter: string | null }> {
  const fetchFn = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { headers: { accept: "application/json", ...opts.headers }, signal: controller.signal });
    const text = await res.text();
    return { status: res.status, text, retryAfter: res.headers?.get("retry-after") ?? null };
  } catch (e) {
    if (controller.signal.aborted) throw new HttpError("UpstreamTimeout", `timed out: ${redact(url)}`);
    throw new HttpError("UpstreamUnavailable", `request failed: ${redact(url)}: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Strips the query string from a URL for messages, in case a key ever lands there. */
function redact(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : `${url.slice(0, q)}?…`;
}
