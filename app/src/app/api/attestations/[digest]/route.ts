import { connection, type NextRequest } from "next/server";

import { attestationReadDeps, getServerContext } from "@/server/context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { attestationRecord } from "@/server/services/attestation";

export async function GET(request: NextRequest, ctx: RouteContext<"/api/attestations/[digest]">): Promise<Response> {
  await connection();
  return handleRoute(async () => {
    const { digest } = await ctx.params;
    return attestationRecord(attestationReadDeps(getServerContext()), { digest, ip: clientIp(request.headers) });
  });
}
