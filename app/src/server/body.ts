import "server-only";

/**
 * Bounded request bodies. Every POST route takes a few hundred bytes of JSON,
 * so a body is refused (413) as soon as it is known to be larger than the
 * route's cap: from Content-Length when the client sends one, else while
 * streaming, without buffering the rest. The cap counts bytes, not UTF-16
 * code units.
 */
import { ApiError } from "./http";

/** The cap for every POST body this app accepts (a deal address, a Blink account, a replay request). */
export const MAX_JSON_BODY_BYTES = 2048;

/** Reads at most `maxBytes` of the body as UTF-8 text; throws ApiError 413 beyond that, 400 for invalid UTF-8. */
export async function readBoundedText(request: Request, maxBytes: number = MAX_JSON_BODY_BYTES): Promise<string> {
  const tooLarge = () => new ApiError(413, "PayloadTooLarge", `request body must be at most ${maxBytes} bytes`);
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > maxBytes) {
    await request.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ApiError(400, "InvalidRequest", "request body must be UTF-8");
  }
}

/** A bounded body parsed as JSON. Throws ApiError 413 (too large) or 400 (not JSON). */
export async function readJsonBody(request: Request, maxBytes: number = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const text = await readBoundedText(request, maxBytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "InvalidRequest", "request body must be JSON");
  }
}

/**
 * S14: the JSON POST routes (attest, replay, faucet) accept only
 * application/json (any parameters, such as charset). A form or text/plain
 * body is a 415 before it is read: a cross-site form cannot post to them
 * without a CORS preflight. The Blink POST does not use this: Actions
 * clients are lenient about the header, and that route stays compatible.
 */
export function requireJsonContentType(request: Request): void {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    void request.body?.cancel().catch(() => {});
    throw new ApiError(415, "UnsupportedMediaType", "send the body as JSON with Content-Type: application/json");
  }
}
