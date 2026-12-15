import "server-only";

/**
 * Response helpers shared by the route handlers and services. Framework-free,
 * so services can be unit tested without Next.js.
 */
import { CodedError } from "@midpoint/core/errors";
import { HttpError } from "@midpoint/core/http";
import { RpcError } from "@midpoint/core/solana";

import { logServerError } from "./observe";

/** What a service returns; the route handler turns it into a Response. */
export interface ServiceResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** A failure with an HTTP status and a stable code. Messages are shown to users. */
export class ApiError extends CodedError {
  constructor(
    readonly status: number,
    code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(code, message);
    this.name = "ApiError";
  }
}

/**
 * A storage backend failed: the attestation log, the rate limiter or the
 * short-lived store (Postgres or Upstash). Always answered 503 with a
 * Retry-After, never 500: the request was fine and may be retried.
 */
export class StoreError extends Error {
  constructor(
    readonly store: "log" | "limits" | "kv",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "StoreError";
  }
}

/** Seconds a client should wait after a 503 from a store failure. */
export const STORE_RETRY_SECS = 5;

/** JSON with bigints as decimal strings and byte arrays as hex. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
    return v;
  });
}

export function jsonResponse(result: ServiceResult): Response {
  return new Response(toJson(result.body), {
    status: result.status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...result.headers },
  });
}

export function errorBody(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

/**
 * Maps a thrown error to a response. Store failures are 503 with
 * Retry-After, upstream failures 502; anything unexpected is a 500 whose
 * message never includes internal detail (an RPC URL can hold a paid key).
 */
export function errorResult(error: unknown, log: (e: unknown) => void = logServerError): ServiceResult {
  if (error instanceof ApiError) {
    return { status: error.status, body: errorBody(error.code, messageOf(error)), headers: error.headers };
  }
  if (error instanceof StoreError) {
    log(error);
    return error.store === "log"
      ? {
          status: 503,
          body: errorBody("LogUnavailable", "the attestation log is unavailable; nothing was signed; try again shortly"),
          headers: retryAfter(STORE_RETRY_SECS),
        }
      : {
          status: 503,
          body: errorBody("StoreUnavailable", "the rate-limit store is unavailable; try again shortly"),
          headers: retryAfter(STORE_RETRY_SECS),
        };
  }
  if (error instanceof HttpError && error.code === "UpstreamRateLimited") {
    log(error);
    return {
      status: 503,
      body: errorBody("UpstreamRateLimited", "market data is rate limited right now; try again shortly"),
      headers: retryAfter(Math.min(error.retryAfterSecs ?? 30, 300)),
    };
  }
  if (error instanceof HttpError) {
    log(error);
    return { status: 502, body: errorBody("UpstreamUnavailable", "market data is unavailable right now; try again shortly") };
  }
  if (error instanceof RpcError) {
    log(error);
    return { status: 502, body: errorBody("RpcUnavailable", "the Solana RPC is unavailable right now; try again shortly") };
  }
  log(error);
  return { status: 500, body: errorBody("Internal", "unexpected server error") };
}

/** The message without the "Code: " prefix CodedError adds. */
function messageOf(error: CodedError): string {
  const prefix = `${error.code}: `;
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
}

/**
 * Which proxy in front of the app sets the client address, and so which
 * header may be trusted for rate limiting (TRUSTED_PROXY):
 *
 * - render: True-Client-IP. Render's edge (Cloudflare) overwrites any
 *   True-Client-IP the client sends with the connecting address: probed on
 *   the live service, seven requests from one address with seven different
 *   spoofed True-Client-IP and X-Forwarded-For values all landed in one
 *   bucket. Should it ever be missing, the rightmost X-Forwarded-For entry
 *   (the one Render's own proxy appended) is used; earlier entries are
 *   client-supplied.
 * - railway: X-Real-IP, which Railway's edge sets to the connecting address;
 *   else the rightmost X-Forwarded-For entry (the one Railway appended).
 * - vercel: x-real-ip, which Vercel sets (and overwrites) to the client;
 *   else the first X-Forwarded-For entry, which Vercel also overwrites.
 * - cloudflare: CF-Connecting-IP, set by Cloudflare; only safe when the
 *   origin accepts connections from Cloudflare alone.
 * - none: no header is trusted; every request shares one bucket. For local
 *   development and tests only.
 */
export type TrustedProxy = "render" | "railway" | "vercel" | "cloudflare" | "none";
export const TRUSTED_PROXIES: readonly TrustedProxy[] = ["render", "railway", "vercel", "cloudflare", "none"];

/** TRUSTED_PROXY if set, else the platform the process runs on. */
export function trustedProxy(env: Readonly<Record<string, string | undefined>> = process.env): TrustedProxy {
  const set = env.TRUSTED_PROXY?.trim();
  if (set && (TRUSTED_PROXIES as readonly string[]).includes(set)) return set as TrustedProxy;
  if (env.RENDER === "true") return "render";
  if (env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_PUBLIC_DOMAIN) return "railway";
  if (env.VERCEL === "1") return "vercel";
  return "none";
}

/** The bucket for requests whose address is missing or not an IP. */
export const UNKNOWN_CLIENT = "unknown";

/**
 * The caller's rate-limit key: a validated IPv4 address, or an IPv6 address
 * reduced to its /64 (one subscriber usually holds a whole /64). Anything
 * that is not an IP becomes UNKNOWN_CLIENT, so the key is always short.
 *
 * Known limits (audit F-15, accepted): grouping by /64 means a client given a
 * larger block (a /56 or /48, common for home and cloud IPv6) can rotate
 * through 256 or 65536 buckets; and clients behind one carrier-grade NAT or
 * one /64 share a bucket. The global caps (signing, CoinGecko budget, list
 * concurrency, faucet) bound what any rotation can cost.
 */
export function clientIp(headers: Headers, proxy: TrustedProxy = trustedProxy()): string {
  const first = (v: string | null) => v?.split(",")[0]?.trim() ?? "";
  const last = (v: string | null) => v?.split(",").at(-1)?.trim() ?? "";
  let raw = "";
  switch (proxy) {
    case "render":
      raw = headers.get("true-client-ip")?.trim() || last(headers.get("x-forwarded-for"));
      break;
    case "railway":
      raw = headers.get("x-real-ip")?.trim() || last(headers.get("x-forwarded-for"));
      break;
    case "vercel":
      raw = headers.get("x-real-ip")?.trim() || first(headers.get("x-forwarded-for"));
      break;
    case "cloudflare":
      raw = headers.get("cf-connecting-ip")?.trim() ?? "";
      break;
    case "none":
      raw = "";
  }
  return rateLimitKeyForIp(raw);
}

/** Canonical rate-limit key for one address; UNKNOWN_CLIENT when it is not an IP. */
export function rateLimitKeyForIp(raw: string): string {
  if (raw.length === 0 || raw.length > 64) return UNKNOWN_CLIENT;
  let ip = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  const v4 = parseIpv4(ip);
  if (v4) return v4;
  const groups = parseIpv6(ip);
  if (!groups) return UNKNOWN_CLIENT;
  // IPv4-mapped (::ffff:a.b.c.d) is the IPv4 client.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

function parseIpv4(s: string): string | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith("0"))) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out.join(".");
}

/** Eight 16-bit groups, or null. Accepts :: compression and a trailing dotted IPv4. */
function parseIpv6(s: string): number[] | null {
  if (!/^[0-9a-fA-F:.]+$/.test(s) || !s.includes(":")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    const items = part.split(":");
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (i === items.length - 1 && item.includes(".")) {
        const v4 = parseIpv4(item);
        if (!v4) return null;
        const b = v4.split(".").map(Number);
        out.push((b[0]! << 8) | b[1]!, (b[2]! << 8) | b[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(item)) return null;
        out.push(parseInt(item, 16));
      }
    }
    return out;
  };
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

export function retryAfter(seconds: number): Record<string, string> {
  return { "retry-after": String(Math.max(1, Math.ceil(seconds))) };
}
