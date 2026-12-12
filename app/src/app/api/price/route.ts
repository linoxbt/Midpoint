import { connection, type NextRequest } from "next/server";

import { getServerContext, priceDeps } from "@/server/context";
import { clientIp, jsonResponse } from "@/server/http";
import { secondSourcePrice } from "@/server/services/attestation";

export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  return jsonResponse(
    await secondSourcePrice(priceDeps(getServerContext()), {
      mint: request.nextUrl.searchParams.get("mint"),
      ip: clientIp(request.headers),
    }),
  );
}
