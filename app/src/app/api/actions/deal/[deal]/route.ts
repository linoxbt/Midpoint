import { connection, type NextRequest } from "next/server";

import { actionDeps, getServerContext } from "@/server/context";
import { clientIp, jsonResponse } from "@/server/http";
import { actionGet, actionOptions, actionPost } from "@/server/services/actions";

type Ctx = RouteContext<"/api/actions/deal/[deal]">;

export async function GET(_request: NextRequest, ctx: Ctx): Promise<Response> {
  await connection();
  const { deal } = await ctx.params;
  return jsonResponse(await actionGet(actionDeps(getServerContext()), { deal }));
}

export async function POST(request: NextRequest, ctx: Ctx): Promise<Response> {
  await connection();
  const { deal } = await ctx.params;
  const body: unknown = await request.json().catch(() => null);
  // Blink clients fill the {maxPayment} template in the href; accept it in `data` too.
  const fromData = (body as { data?: { maxPayment?: unknown } } | null)?.data?.maxPayment;
  const maxPayment = request.nextUrl.searchParams.get("maxPayment") ?? (typeof fromData === "string" ? fromData : null);
  return jsonResponse(await actionPost(actionDeps(getServerContext()), { deal, body, maxPayment, ip: clientIp(request.headers) }));
}

export async function OPTIONS(): Promise<Response> {
  await connection();
  const result = actionOptions(getServerContext().env.SOLANA_CLUSTER);
  return new Response(null, { status: result.status, headers: result.headers });
}
