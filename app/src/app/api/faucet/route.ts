import { connection, type NextRequest } from "next/server";

import { readJsonBody, requireJsonContentType } from "@/server/body";
import { faucetDeps } from "@/server/faucet-context";
import { clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { faucetClaim, faucetInfo } from "@/server/services/faucet";

/** { wallet } is under 100 bytes; anything over this is refused unread (413). */
const MAX_BODY_BYTES = 512;

/** Devnet faucet settings: { enabled, mint, tokenAmount, sol, cooldownHours }. */
export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  return handleRoute(() => faucetInfo(faucetDeps(), { ip: clientIp(request.headers) }));
}

/** { wallet } -> { signature }: devnet SOL and the test token, once per wallet and IP per 24 hours. */
export async function POST(request: NextRequest): Promise<Response> {
  await connection();
  return handleRoute(async () => {
    requireJsonContentType(request);
    const body = await readJsonBody(request, MAX_BODY_BYTES);
    return faucetClaim(faucetDeps(), { body, ip: clientIp(request.headers) });
  });
}
