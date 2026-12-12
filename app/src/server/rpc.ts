import "server-only";

/**
 * Minimal JSON-RPC client for the server's own startup checks. Transaction
 * building and account decoding arrive with the core Solana module (phase 3).
 */

const RPC_TIMEOUT_MS = 10_000;

interface RpcSuccess<T> {
  jsonrpc: "2.0";
  id: number;
  result: T;
}

interface RpcFailure {
  jsonrpc: "2.0";
  id: number;
  error: { code: number; message: string };
}

export class RpcError extends Error {
  constructor(
    readonly method: string,
    message: string,
  ) {
    super(`RPC ${method} failed: ${message}`);
    this.name = "RpcError";
  }
}

export async function rpcCall<T>(rpcUrl: string, method: string, params: unknown[] = []): Promise<T> {
  let response: Response;
  try {
    response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (error) {
    // Never echo the URL: it may embed a paid API key.
    throw new RpcError(method, error instanceof Error ? error.message : "network error");
  }
  if (!response.ok) throw new RpcError(method, `HTTP ${response.status}`);
  const body = (await response.json()) as RpcSuccess<T> | RpcFailure;
  if ("error" in body) throw new RpcError(method, `${body.error.code} ${body.error.message}`);
  return body.result;
}

export interface AccountSummary {
  owner: string;
  executable: boolean;
  lamports: number;
  /** Base64-encoded account data. */
  data: [string, "base64"];
}

export async function getAccountInfo(rpcUrl: string, address: string): Promise<AccountSummary | null> {
  const result = await rpcCall<{ value: AccountSummary | null }>(rpcUrl, "getAccountInfo", [
    address,
    { encoding: "base64", commitment: "confirmed" },
  ]);
  return result.value;
}

export function getGenesisHash(rpcUrl: string): Promise<string> {
  return rpcCall<string>(rpcUrl, "getGenesisHash");
}
