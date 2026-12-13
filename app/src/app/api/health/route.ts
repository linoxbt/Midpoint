import { connection } from "next/server";

/**
 * Liveness for the host's health check. A production server only answers once
 * its startup checks pass (it exits otherwise), so a 200 here means the
 * cluster, program, config, attester key and database were all verified.
 */
export async function GET(): Promise<Response> {
  await connection();
  return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
