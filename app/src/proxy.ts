import { type NextRequest, NextResponse } from "next/server";

import { isBase58Pubkey } from "@midpoint/core/base58";

/**
 * Deal and buy-request links whose last segment cannot be an account address
 * get a real 404. The pages stream, so a check inside them could only answer
 * 200 with a "not found" message.
 */
export function proxy(request: NextRequest) {
  const segment = request.nextUrl.pathname.split("/")[2] ?? "";
  // The length test first keeps base58 decoding off long inputs.
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(segment) && isBase58Pubkey(segment)) return NextResponse.next();
  return NextResponse.rewrite(new URL("/not-found", request.url));
}

export const config = {
  matcher: ["/d/:deal", "/b/:bid"],
};
