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
 * error fails before anything is broadcast. Once the wallet has sent it, every
 * error carries the signature ({@link signatureOf}).
 */
export async function sendInstructions(
  connection: Connection,
  feePayer: PublicKey,
  send: WalletSend,
  all: readonly Instruction[],
  options: ConfirmOptions = {},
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
  const err = await confirmSignature(connection, signature, latest, options);
  if (err !== null) {
    const detail = await connection
      .getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      })
      .catch(() => null);
    throw new TransactionFailed(signature, JSON.stringify(err), detail?.meta?.logMessages ?? null);
  }
  return { signature };
}

export interface ConfirmOptions {
  /** Between status polls; 1.5 s by default. */
  pollMs?: number;
  /** Gives up (status unknown) after this long without an answer; 120 s by default. */
  timeoutMs?: number;
}

type ConfirmConnection = Pick<Connection, "confirmTransaction" | "getSignatureStatuses" | "getBlockHeight">;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Waits until `signature` is confirmed and returns its error (null for
 * success). The websocket subscription is only a fast path: the answer comes
 * from polling getSignatureStatuses with the transaction history searched, so
 * a dropped socket never turns a landed transaction into "expired". Throws
 * {@link TransactionExpired} only once the blockhash is past its last valid
 * height and the status still shows nothing, and
 * {@link TransactionUnconfirmed} when the node gave no answer at all.
 */
export async function confirmSignature(
  connection: ConfirmConnection,
  signature: string,
  blockhash: { blockhash: string; lastValidBlockHeight: number },
  { pollMs = 1_500, timeoutMs = 120_000 }: ConfirmOptions = {},
): Promise<unknown> {
  let settled = false;
  let socket: { err: unknown } | null = null;
  // The websocket answers within a second when it works; a failure here only means "keep polling".
  connection
    .confirmTransaction({ signature, ...blockhash }, "confirmed")
    .then((r) => {
      if (!settled) socket = { err: r.value.err };
    })
    .catch(() => {});

  const status = async (): Promise<{ err: unknown } | null> => {
    const res = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const s = res.value[0];
    if (!s) return null;
    if (s.err) return { err: s.err };
    return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? { err: null } : null;
  };

  const started = Date.now();
  try {
    for (;;) {
      if (socket) return (socket as { err: unknown }).err;
      try {
        const s = await status();
        if (s) return s.err;
        const height = await connection.getBlockHeight("confirmed");
        if (height > blockhash.lastValidBlockHeight) {
          // One last look: a transaction can land in the final valid block.
          const last = await status();
          if (last) return last.err;
          throw new TransactionExpired(signature);
        }
      } catch (e) {
        if (e instanceof TransactionExpired) throw e;
        // An RPC hiccup: try again until the deadline.
      }
      if (Date.now() - started > timeoutMs) {
        throw new TransactionUnconfirmed(signature);
      }
      await sleep(pollMs);
    }
  } finally {
    settled = true;
  }
}

/** The transaction landed and the program refused it. */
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

/** The blockhash expired and the network has no record of the transaction: nothing happened. */
export class TransactionExpired extends Error {
  constructor(readonly signature: string) {
    super("The transaction expired before it landed. Nothing changed; you can try again.");
    this.name = "TransactionExpired";
  }
}

/** The node never said whether the transaction landed. */
export class TransactionUnconfirmed extends Error {
  constructor(readonly signature: string) {
    super("The network did not confirm the transaction in time. Check it on the explorer before trying again.");
    this.name = "TransactionUnconfirmed";
  }
}

/** The signature of a transaction that was sent, when an error carries one. */
export function signatureOf(error: unknown): string | null {
  if (error instanceof TransactionFailed || error instanceof TransactionExpired || error instanceof TransactionUnconfirmed) {
    return error.signature;
  }
  const sig = (error as { signature?: unknown } | null)?.signature;
  return typeof sig === "string" && sig.length > 0 ? sig : null;
}

/** Simulation logs carried by a web3.js SendTransactionError, when present. */
export function logsOf(error: unknown): readonly string[] | null {
  if (error instanceof TransactionFailed) return error.logs;
  const e = error as { logs?: unknown; transactionLogs?: unknown };
  const logs = e?.logs ?? e?.transactionLogs;
  return Array.isArray(logs) && logs.every((l) => typeof l === "string") ? logs : null;
}
