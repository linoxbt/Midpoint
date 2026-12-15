import { connection, type NextRequest } from "next/server";

import { getServerContext, priceDeps } from "@/server/context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { secondSourcePrice } from "@/server/services/attestation";

export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  const params = request.nextUrl.searchParams;
  return handleRoute(() =>
    secondSourcePrice(priceDeps(getServerContext()), {
      mint: params.get("mint"),
      network: params.get("network"),
      ip: clientIp(request.headers),
    }),
  );
}
