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

export class ServerRpc extends SolanaRpc implements MultiAccountReader {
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
