/**
 * Response helpers shared by the route handlers and services. Framework-free,
 * so services can be unit tested without Next.js.
 */
import { CodedError } from "@midpoint/core/errors";
import { HttpError } from "@midpoint/core/http";
import { RpcError } from "@midpoint/core/solana";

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
 * Maps a thrown error to a response. Upstream failures are 502; anything
 * unexpected is a 500 whose message never includes internal detail (an RPC
 * URL can hold a paid key).
 */
export function errorResult(error: unknown, log: (e: unknown) => void = console.error): ServiceResult {
  if (error instanceof ApiError) {
    return { status: error.status, body: errorBody(error.code, messageOf(error)), headers: error.headers };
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
 * The caller's IP for rate limiting. On Render (RENDER=true), the edge sets
 * True-Client-IP and appends to any X-Forwarded-For the client sent, so only
 * True-Client-IP is trusted there. On Vercel, x-forwarded-for is set by the
 * platform and its first entry is the client; x-real-ip is the fallback.
 */
export function clientIp(headers: Headers, onRender = process.env.RENDER === "true"): string {
  if (onRender) return headers.get("true-client-ip")?.trim() || "unknown";
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return headers.get("x-real-ip")?.trim() || "unknown";
}

export function retryAfter(seconds: number): Record<string, string> {
  return { "retry-after": String(Math.max(1, Math.ceil(seconds))) };
}
