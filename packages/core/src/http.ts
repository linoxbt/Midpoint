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

export type HttpErrorCode = "UpstreamStatus" | "UpstreamTimeout" | "UpstreamUnavailable" | "InvalidResponse";

/** An upstream failure. `status` is the HTTP status when there was one. */
export class HttpError extends CodedError<HttpErrorCode> {
  constructor(
    code: HttpErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(code, message);
  }
}

/** The fetch subset the clients use; tests pass a fake. */
export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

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
 */
export class TtlCache {
  private readonly entries = new Map<string, RawResponse>();
  private readonly inflight = new Map<string, Promise<RawResponse>>();

  constructor(
    private readonly ttlMs: number,
    private readonly nowMs: () => number = Date.now,
    private readonly maxEntries = 1_000,
  ) {}

  async get(key: string, load: () => Promise<RawResponse>): Promise<RawResponse> {
    const hit = this.entries.get(key);
    if (hit && this.nowMs() - hit.fetchedAtMs < this.ttlMs) return hit;

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const p = load()
      .then((res) => {
        this.store(key, res);
        return res;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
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
}

export const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * GET `url`; resolves only on HTTP 200. Header values (API keys) are never
 * included in error messages.
 */
export async function getText(url: string, opts: GetOptions = {}): Promise<RawResponse> {
  const fetchFn = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const now = opts.nowMs ?? Date.now;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await fetchFn(url, { headers: { accept: "application/json", ...opts.headers }, signal: controller.signal });
    status = res.status;
    text = await res.text();
  } catch (e) {
    if (controller.signal.aborted) throw new HttpError("UpstreamTimeout", `timed out: ${redact(url)}`);
    throw new HttpError("UpstreamUnavailable", `request failed: ${redact(url)}: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
  if (status !== 200) {
    throw new HttpError("UpstreamStatus", `HTTP ${status} from ${redact(url)}`, status);
  }
  return { url, text, sha256: sha256Hex(text), fetchedAtMs: now() };
}

/** Strips the query string from a URL for messages, in case a key ever lands there. */
function redact(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : `${url.slice(0, q)}?…`;
}
