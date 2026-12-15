import { connection, type NextRequest } from "next/server";

import { getServerContext, quoteDeps } from "@/server/context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { quote } from "@/server/services/quote";

export async function GET(request: NextRequest): Promise<Response> {
  // Always per request: never prerendered at build time, where no secrets exist.
  await connection();
  const params = request.nextUrl.searchParams;
  return handleRoute(() =>
    quote(quoteDeps(getServerContext()), {
      mint: params.get("mint"),
      amount: params.get("amount"),
      payment: params.get("payment"),
      network: params.get("network"),
      ip: clientIp(request.headers),
    }),
  );
}
