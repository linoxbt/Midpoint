import "server-only";

/**
 * The server's RPC client: core's SolanaRpc plus getMultipleAccounts, so the
 * attest path reads config, deal and the Clock sysvar in one round trip, and
 * startup reads its accounts in one more.
 */
import { type AccountData, base64ToBytes, RpcError, SolanaRpc } from "@midpoint/core/solana";

import { ApiError } from "./http";

export const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111";
const SYSVAR_OWNER = "Sysvar1111111111111111111111111111111111111";
/** getMultipleAccounts accepts at most 100 addresses. */
const MAX_ACCOUNTS = 100;

type RawAccount = { owner: string; lamports: number; executable: boolean; data: [string, string] } | null;

export interface MultiAccountReader {
  getMultipleAccounts(addresses: readonly string[]): Promise<(AccountData | null)[]>;
}

/**
 * The largest getProgramAccounts answer a list read accepts (S8). A deal or
 * bid is about 250 bytes, about 450 as base64 inside JSON, so this is some
 * 18,000 accounts: far more than any list shows, and the read stops (and the
 * request fails with 502) instead of buffering an unbounded body. A
 * dataSlice cannot shrink it: every row is decoded in full.
 */
export const MAX_LIST_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface SignatureStatus {
  err: unknown;
  confirmationStatus?: "processed" | "confirmed" | "finalized" | null;
}

/** The fetch a bounded read streams through (tests pass a fake). */
export type StreamFetch = (url: string, init: RequestInit) => Promise<Response>;

export class ServerRpc extends SolanaRpc implements MultiAccountReader {
  constructor(
    private readonly endpoint: string,
    private readonly bounded: { fetch?: StreamFetch; maxBytes?: number; timeoutMs?: number } = {},
  ) {
    super(endpoint);
  }

  /**
   * Like SolanaRpc's, but the response body is read as a stream and the
   * read is abandoned once it passes MAX_LIST_RESPONSE_BYTES.
   */
  override async getProgramAccounts(programId: string, filters: unknown[]): Promise<{ pubkey: string; account: AccountData }[]> {
    const method = "getProgramAccounts";
    const text = await this.boundedCall(method, [programId, { encoding: "base64", commitment: "confirmed", filters }]);
    let body: { result?: unknown; error?: { code: number; message: string } };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new RpcError(method, "response is not JSON");
    }
    if (body.error) throw new RpcError(method, `${body.error.code} ${body.error.message}`);
    const rows = body.result as { pubkey: string; account: { owner: string; lamports: number; executable: boolean; data: [string, string] } }[];
    if (!Array.isArray(rows)) throw new RpcError(method, "expected an array");
    return rows.map((r) => {
      if (r.account.data[1] !== "base64") throw new RpcError(method, "unexpected encoding");
      return {
        pubkey: r.pubkey,
        account: {
          owner: r.account.owner,
          lamports: BigInt(r.account.lamports),
          executable: r.account.executable,
          data: base64ToBytes(r.account.data[0]),
        },
      };
    });
  }

  /** Submits a signed transaction (base64); returns its signature. Preflight runs at "confirmed". */
  async sendTransaction(base64: string): Promise<string> {
    const sig = await this.call<string>("sendTransaction", [base64, { encoding: "base64", preflightCommitment: "confirmed" }]);
    if (typeof sig !== "string") throw new RpcError("sendTransaction", "no signature");
    return sig;
  }

  /** Each signature's status, or null when the cluster does not know it (yet). */
  async getSignatureStatuses(signatures: readonly string[]): Promise<(SignatureStatus | null)[]> {
    const r = await this.call<{ value: (SignatureStatus | null)[] }>("getSignatureStatuses", [signatures]);
    if (!Array.isArray(r?.value)) throw new RpcError("getSignatureStatuses", "expected an array");
    return r.value;
  }

  /** The current block height at "confirmed", to tell whether a blockhash has expired. */
  async getBlockHeight(): Promise<number> {
    const h = await this.call<number>("getBlockHeight", [{ commitment: "confirmed" }]);
    if (typeof h !== "number") throw new RpcError("getBlockHeight", "not a number");
    return h;
  }

  private async boundedCall(method: string, params: unknown[]): Promise<string> {
    const maxBytes = this.bounded.maxBytes ?? MAX_LIST_RESPONSE_BYTES;
    const fetchFn = this.bounded.fetch ?? (globalThis.fetch as StreamFetch);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.bounded.timeoutMs ?? 10_000);
    try {
      const res = await fetchFn(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: controller.signal,
      });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        throw new RpcError(method, `HTTP ${res.status}`);
      }
      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new RpcError(method, "response too large");
      }
      if (!res.body) return "";
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new RpcError(method, "response too large");
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks).toString("utf8");
    } catch (e) {
      if (e instanceof RpcError) throw e;
      // Never the URL: it may hold a paid key.
      throw new RpcError(method, controller.signal.aborted ? "timed out" : "request failed");
    } finally {
      clearTimeout(timer);
    }
  }

  async getMultipleAccounts(addresses: readonly string[]): Promise<(AccountData | null)[]> {
    if (addresses.length === 0) return [];
    if (addresses.length > MAX_ACCOUNTS) throw new RangeError(`at most ${MAX_ACCOUNTS} accounts per call`);
    const r = await this.call<{ value: RawAccount[] }>("getMultipleAccounts", [
      addresses,
      { encoding: "base64", commitment: "confirmed" },
    ]);
    if (!Array.isArray(r?.value) || r.value.length !== addresses.length) {
      throw new RpcError("getMultipleAccounts", "unexpected result length");
    }
    return r.value.map((v) => {
      if (!v) return null;
      if (v.data[1] !== "base64") throw new RpcError("getMultipleAccounts", "unexpected encoding");
      return { owner: v.owner, lamports: BigInt(v.lamports), executable: v.executable, data: base64ToBytes(v.data[0]) };
    });
  }
}

/**
 * The cluster's unix_timestamp from the Clock sysvar account (slot,
 * epoch_start_timestamp, epoch, leader_schedule_epoch, unix_timestamp: five
 * 8-byte little-endian fields). This is the time the program checks
 * issued_at and expires_at against.
 */
export function clockUnixTimestamp(account: AccountData | null): number {
  if (!account || account.owner !== SYSVAR_OWNER || account.data.length < 40) {
    throw new ApiError(502, "ClockUnavailable", "the Solana RPC did not return the cluster clock; try again shortly");
  }
  const view = new DataView(account.data.buffer, account.data.byteOffset, account.data.byteLength);
  const t = Number(view.getBigInt64(32, true));
  if (!Number.isSafeInteger(t) || t <= 0) {
    throw new ApiError(502, "ClockUnavailable", "the cluster clock is not a valid unix time");
  }
  return t;
}

/** A Clock sysvar account at `unixTimestamp`, for tests and fakes. */
export function clockAccount(unixTimestamp: number, slot = 1n): AccountData {
  const data = new Uint8Array(40);
  const view = new DataView(data.buffer);
  view.setBigUint64(0, slot, true);
  view.setBigInt64(32, BigInt(unixTimestamp), true);
  return { owner: SYSVAR_OWNER, lamports: 1_169_280n, executable: false, data };
}
