import type { NextRequest } from "next/server";

import { attestDeps, getServerContext } from "@/server/context";
import { clientIp, errorBody, jsonResponse } from "@/server/http";
import { attest } from "@/server/services/attest";

/** Requests are a single deal address; anything larger is refused unread. */
const MAX_BODY_BYTES = 1024;

export async function POST(request: NextRequest): Promise<Response> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return jsonResponse({ status: 413, body: errorBody("InvalidRequest", "request body is too large") });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return jsonResponse({ status: 400, body: errorBody("InvalidRequest", "body must be JSON") });
  }
  const result = await attest(attestDeps(getServerContext()), { body, ip: clientIp(request.headers) });
  return jsonResponse(result);
}
