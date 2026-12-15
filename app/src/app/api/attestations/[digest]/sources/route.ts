import { connection, type NextRequest } from "next/server";

import { attestationReadDeps, getServerContext } from "@/server/context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { attestationSources } from "@/server/services/attestation";

export async function GET(request: NextRequest, ctx: RouteContext<"/api/attestations/[digest]/sources">): Promise<Response> {
  await connection();
  return handleRoute(async () => {
    const { digest } = await ctx.params;
    return attestationSources(attestationReadDeps(getServerContext()), { digest, ip: clientIp(request.headers) });
  });
}
