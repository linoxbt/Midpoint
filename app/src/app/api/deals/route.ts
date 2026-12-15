import { connection, type NextRequest } from "next/server";

import { dealsDeps, getServerContext } from "@/server/context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { listDeals } from "@/server/services/deals";

export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  const params = request.nextUrl.searchParams;
  // Inside handleRoute: a context that cannot be built is a JSON error too (F-14).
  return handleRoute(() =>
    listDeals(dealsDeps(getServerContext()), {
      scope: params.get("scope"),
      wallet: params.get("wallet"),
      ip: clientIp(request.headers),
    }),
  );
}
