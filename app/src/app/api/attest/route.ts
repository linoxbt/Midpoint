import type { NextRequest } from "next/server";

import { readJsonBody, requireJsonContentType } from "@/server/body";
import { attestDeps, getServerContext } from "@/server/context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { attest } from "@/server/services/attest";

/** Requests are a single deal address; anything larger is refused unread (413). */
const MAX_BODY_BYTES = 1024;

export async function POST(request: NextRequest): Promise<Response> {
  return handleRoute(async () => {
    requireJsonContentType(request);
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    return attest(attestDeps(getServerContext()), { body, ip: clientIp(request.headers) });
  });
}
