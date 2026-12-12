import { connection, type NextRequest } from "next/server";

import { clientIp, errorBody, jsonResponse } from "@/server/http";
import { replayDeps } from "@/server/replay-context";
import { replay } from "@/server/services/replay";

/** The guard engine at a past moment on a recorded market. Never signs (spec S13). */
export async function POST(request: NextRequest): Promise<Response> {
  await connection();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ status: 400, body: errorBody("InvalidRequest", "the body must be JSON: { mint, pool, asOf }") });
  }
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  return jsonResponse(await replay(replayDeps(), { mint: b.mint, pool: b.pool, asOf: b.asOf, ip: clientIp(request.headers) }));
}
