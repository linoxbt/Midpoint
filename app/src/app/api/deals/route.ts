import { connection, type NextRequest } from "next/server";

import { dealsDeps, getServerContext } from "@/server/context";
import { clientIp, jsonResponse } from "@/server/http";
import { listDeals } from "@/server/services/deals";

export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  const params = request.nextUrl.searchParams;
  return jsonResponse(
    await listDeals(dealsDeps(getServerContext()), {
      scope: params.get("scope"),
      wallet: params.get("wallet"),
      ip: clientIp(request.headers),
    }),
  );
}
