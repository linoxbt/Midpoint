import { connection, type NextRequest } from "next/server";

import { getServerContext, previewDeps } from "@/server/context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { preview } from "@/server/services/preview";

/** ?mint= previews on this deployment's cluster; add network=mainnet for a live mainnet preview. */
export async function GET(request: NextRequest): Promise<Response> {
  // Always per request: never prerendered at build time, where no secrets exist.
  await connection();
  const params = request.nextUrl.searchParams;
  return handleRoute(() =>
    preview(previewDeps(getServerContext()), {
      mint: params.get("mint"),
      network: params.get("network"),
      ip: clientIp(request.headers),
    }),
  );
}
