import { connection, type NextRequest } from "next/server";

import { bidsDeps, getServerContext } from "@/server/context";
import { clientIp, jsonResponse } from "@/server/http";
import { listBids } from "@/server/services/bids";

export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  const params = request.nextUrl.searchParams;
  return jsonResponse(
    await listBids(bidsDeps(getServerContext()), {
      scope: params.get("scope"),
      wallet: params.get("wallet"),
      ip: clientIp(request.headers),
    }),
  );
}
