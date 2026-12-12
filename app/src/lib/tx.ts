/**
 * Sending core's dependency-free instructions through a connected wallet.
 */
import {
  type Connection,
  PublicKey,
  type SendOptions,
  Transaction,
  TransactionInstruction,
  type TransactionSignature,
} from "@solana/web3.js";

import type { Instruction } from "@midpoint/core/instructions";

export function toWeb3(ix: Instruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({
      pubkey: new PublicKey(k.pubkey),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    data: Buffer.from(ix.data),
  });
}

export type WalletSend = (tx: Transaction, connection: Connection, options?: SendOptions) => Promise<TransactionSignature>;

export interface Sent {
  signature: string;
}

/**
 * Builds a legacy transaction (fee payer = the wallet), lets the wallet sign
 * and send it, and waits for confirmation. Preflight stays on, so a program
 * error fails before anything is broadcast.
 */
export async function sendInstructions(
  connection: Connection,
  feePayer: PublicKey,
  send: WalletSend,
  instructions: readonly Instruction[],
): Promise<Sent> {
  const latest = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  });
  for (const ix of instructions) tx.add(toWeb3(ix));
  const signature = await send(tx, connection, {
    preflightCommitment: "confirmed",
    maxRetries: 3,
  });
  const result = await connection.confirmTransaction({ signature, ...latest }, "confirmed");
  if (result.value.err) {
    const detail = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    throw new TransactionFailed(signature, JSON.stringify(result.value.err), detail?.meta?.logMessages ?? null);
  }
  return { signature };
}

export class TransactionFailed extends Error {
  constructor(
    readonly signature: string,
    readonly detail: string,
    readonly logs: readonly string[] | null,
  ) {
    super(`transaction ${signature} failed: ${detail}`);
    this.name = "TransactionFailed";
  }
}

/** Simulation logs carried by a web3.js SendTransactionError, when present. */
export function logsOf(error: unknown): readonly string[] | null {
  if (error instanceof TransactionFailed) return error.logs;
  const e = error as { logs?: unknown; transactionLogs?: unknown };
  const logs = e?.logs ?? e?.transactionLogs;
  return Array.isArray(logs) && logs.every((l) => typeof l === "string") ? logs : null;
}
