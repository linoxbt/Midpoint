import { connection, type NextRequest } from "next/server";

import { readJsonBody } from "@/server/body";
import { actionDeps, getServerContext } from "@/server/context";
import { ApiError, clientIp } from "@/server/http";
import { handleRoute } from "@/server/route";
import { actionErrorFrom, actionGet, actionHeadersFromEnv, actionOptions, actionPost } from "@/server/services/actions";

type Ctx = RouteContext<"/api/actions/deal/[deal]">;

/** { account, data? } from a wallet is under 200 bytes. */
const MAX_BODY_BYTES = 2048;

/** CORS and Actions headers on every response, even when the server context cannot be built. */
const routeOpts = { headers: actionHeadersFromEnv, mapError: actionErrorFrom };

export async function GET(request: NextRequest, ctx: Ctx): Promise<Response> {
  await connection();
  return handleRoute(async () => {
    const { deal } = await ctx.params;
    return actionGet(actionDeps(getServerContext()), { deal, ip: clientIp(request.headers) });
  }, routeOpts);
}

export async function POST(request: NextRequest, ctx: Ctx): Promise<Response> {
  await connection();
  return handleRoute(async () => {
    const { deal } = await ctx.params;
    let body: unknown;
    try {
      body = await readJsonBody(request, MAX_BODY_BYTES);
    } catch (e) {
      // A body that is not JSON is reported like a missing account; an oversized one stays 413.
      if (e instanceof ApiError && e.status === 413) throw e;
      body = null;
    }
    // Blink clients fill the {maxPayment} template in the href; accept it in `data` too.
    const fromData = (body as { data?: { maxPayment?: unknown } } | null)?.data?.maxPayment;
    const maxPayment = request.nextUrl.searchParams.get("maxPayment") ?? (typeof fromData === "string" ? fromData : null);
    return actionPost(actionDeps(getServerContext()), { deal, body, maxPayment, ip: clientIp(request.headers) });
  }, routeOpts);
}

export async function OPTIONS(): Promise<Response> {
  await connection();
  const result = actionOptions(actionHeadersFromEnv());
  return new Response(null, { status: result.status, headers: result.headers });
}
