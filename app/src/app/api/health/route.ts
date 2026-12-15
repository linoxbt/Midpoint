import { connection, type NextRequest } from "next/server";

import { CLUSTER_INFO } from "@midpoint/core/clusters";

import { getServerContext } from "@/server/context";
import { jsonResponse } from "@/server/http";
import { readiness } from "@/server/services/health";

/**
 * Liveness for the host's health check: 200 while the process serves. A
 * production server only starts serving once its startup checks pass (it
 * exits otherwise), so a 200 means the cluster, program, config, attester
 * key and database were verified at boot.
 *
 * ?ready=1 is readiness: 200 only while the attestation log, the rate-limit
 * store and the RPC answer now and the program config lets this server sign
 * (not paused, this key active at the cluster's time, this cluster's USDC),
 * else 503 naming the failed checks.
 */
export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  if (request.nextUrl.searchParams.get("ready") === "1") {
    let ctx: ReturnType<typeof getServerContext>;
    try {
      ctx = getServerContext();
    } catch {
      return Response.json(
        { status: "not_ready", checks: { config: "fail" } },
        { status: 503, headers: { "cache-control": "no-store", "retry-after": "5" } },
      );
    }
    return jsonResponse(
      await readiness({
        programId: ctx.env.NEXT_PUBLIC_PROGRAM_ID,
        signerPublicKey: ctx.signer.publicKey,
        usdcMint: CLUSTER_INFO[ctx.env.SOLANA_CLUSTER].usdcMint,
        log: ctx.log,
        kv: ctx.kv,
        rpc: ctx.rpc,
      }),
    );
  }
  return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
