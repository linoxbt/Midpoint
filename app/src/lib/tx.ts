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

import {
  createdAssociatedAccount,
  type Instruction,
  legacyTransactionSize,
  MAX_TRANSACTION_BYTES,
  withoutExistingAccountCreations,
} from "@midpoint/core/instructions";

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
 * Leaves out idempotent account creations for accounts that already exist, so
 * the transaction is as small as it can be (the fill transaction is close to
 * the size limit with all three). If the lookup fails, every creation stays.
 */
export async function pruneAccountCreations(connection: Connection, instructions: readonly Instruction[]): Promise<Instruction[]> {
  const created = [...new Set(instructions.map(createdAssociatedAccount).filter((a): a is string => a !== null))];
  if (created.length === 0) return [...instructions];
  try {
    const infos = await connection.getMultipleAccountsInfo(
      created.map((a) => new PublicKey(a)),
      "confirmed",
    );
    const existing = new Set(created.filter((_, i) => infos[i] !== null));
    return withoutExistingAccountCreations(instructions, (a) => existing.has(a));
  } catch {
    return [...instructions];
  }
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
  all: readonly Instruction[],
): Promise<Sent> {
  const instructions = await pruneAccountCreations(connection, all);
  const size = legacyTransactionSize(instructions, feePayer.toBase58());
  if (size > MAX_TRANSACTION_BYTES) {
    throw new Error(`The transaction would be ${size} bytes, over Solana's ${MAX_TRANSACTION_BYTES}-byte limit.`);
  }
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

class TransactionFailed extends Error {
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
