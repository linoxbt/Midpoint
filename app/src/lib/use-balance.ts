"use client";

import { useConnection } from "@solana/wallet-adapter-react";
import { type Connection, PublicKey } from "@solana/web3.js";
import { useCallback, useEffect, useState } from "react";

import { associatedTokenAddress } from "@midpoint/core/pda";

/**
 * A token balance: 0 only when the account does not exist. Any other failure
 * (a rate-limited or slow public RPC) is "unknown", never 0.
 */
export async function readTokenBalance(connection: Connection, account: PublicKey): Promise<bigint> {
  try {
    return BigInt((await connection.getTokenAccountBalance(account, "confirmed")).value.amount);
  } catch (e) {
    // The balance call fails the same way for a missing account and a bad
    // gateway; asking for the account itself tells them apart.
    const info = await connection.getAccountInfo(account, "confirmed");
    if (info === null) return 0n;
    throw e;
  }
}

export type Balance = { state: "loading" } | { state: "known"; value: bigint } | { state: "unknown"; retry: () => void };

/**
 * The connected wallet's balance of `mint`, re-read when `refresh` changes.
 * Null inputs mean there is nothing to read (no wallet, no token yet).
 */
export function useTokenBalance(owner: string | null, mint: string | null, tokenProgram: string | null, refresh?: unknown): Balance | null {
  const { connection } = useConnection();
  const key = owner && mint && tokenProgram ? `${owner}:${mint}:${tokenProgram}` : null;
  const [result, setResult] = useState<{ key: string; value: bigint | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    if (!key) return;
    const [o, m, p] = key.split(":") as [string, string, string];
    let live = true;
    readTokenBalance(connection, new PublicKey(associatedTokenAddress(o, m, p))).then(
      (value) => live && setResult({ key, value }),
      () => live && setResult({ key, value: null }),
    );
    return () => {
      live = false;
    };
  }, [connection, key, refresh, attempt]);

  if (!key) return null;
  if (!result || result.key !== key) return { state: "loading" };
  return result.value === null ? { state: "unknown", retry } : { state: "known", value: result.value };
}
