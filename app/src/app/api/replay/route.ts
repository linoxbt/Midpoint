import { connection, type NextRequest } from "next/server";

import { readJsonBody, requireJsonContentType } from "@/server/body";
import { clientIp } from "@/server/http";
import { replayDeps } from "@/server/replay-context";
import { handleRoute } from "@/server/route";
import { replay } from "@/server/services/replay";

/** { mint, pool, asOf } is under 200 bytes; anything over this is refused unread (413). */
const MAX_BODY_BYTES = 1024;

/** The guard engine at a past moment on a recorded market. Never signs (spec S13). */
export async function POST(request: NextRequest): Promise<Response> {
  await connection();
  return handleRoute(async () => {
    requireJsonContentType(request);
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    return replay(replayDeps(), { body, ip: clientIp(request.headers) });
  });
}
