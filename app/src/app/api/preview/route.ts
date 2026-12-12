import { connection, type NextRequest } from "next/server";

import { getServerContext, previewDeps } from "@/server/context";
import { clientIp, jsonResponse } from "@/server/http";
import { preview } from "@/server/services/preview";

export async function GET(request: NextRequest): Promise<Response> {
  // Always per request: never prerendered at build time, where no secrets exist.
  await connection();
  const result = await preview(previewDeps(getServerContext()), {
    mint: request.nextUrl.searchParams.get("mint"),
    ip: clientIp(request.headers),
  });
  return jsonResponse(result);
}
