import { connection, type NextRequest } from "next/server";

import { attestationReadDeps, getServerContext } from "@/server/context";
import { clientIp, jsonResponse } from "@/server/http";
import { attestationRecord } from "@/server/services/attestation";

export async function GET(request: NextRequest, ctx: RouteContext<"/api/attestations/[digest]">): Promise<Response> {
  await connection();
  const { digest } = await ctx.params;
  return jsonResponse(await attestationRecord(attestationReadDeps(getServerContext()), { digest, ip: clientIp(request.headers) }));
}
