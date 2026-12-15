/**
 * Creating a deal or buy request at most once. The order's address comes from
 * a random id, so a retry with a new id after a transaction that did land
 * (but looked lost) would escrow a second time. The id is kept until the
 * order is known to exist, and the account is looked up before any resend:
 * if it is already there, the first attempt landed and nothing is sent again.
 */
import { signatureOf } from "./tx";

/** Holds the id of the order being created, across retries, until it is known to exist. */
export interface PendingOrder {
  id: bigint | null;
}

export interface CreatedOrder {
  address: string;
  /** The creating transaction, when this browser knows it. */
  signature: string | null;
  /** True when the account was found already there: an earlier attempt landed. */
  existed: boolean;
}

export async function createOnce(p: {
  pending: PendingOrder;
  newId: () => bigint;
  address: (id: bigint) => string;
  /** Whether an account exists at the address; null when the node could not say. */
  exists: (address: string) => Promise<boolean | null>;
  /** Builds, signs and confirms the create transaction for this id; resolves to its signature. */
  send: (id: bigint) => Promise<string>;
  /** The signature of an earlier attempt with this id, if one was sent. */
  lastSignature?: string | null;
}): Promise<CreatedOrder> {
  const id = (p.pending.id ??= p.newId());
  const address = p.address(id);
  const check = () => p.exists(address).catch(() => null);
  if ((await check()) === true) {
    p.pending.id = null;
    return { address, signature: p.lastSignature ?? null, existed: true };
  }
  try {
    const signature = await p.send(id);
    p.pending.id = null;
    return { address, signature, existed: false };
  } catch (e) {
    // The transaction may have landed even though confirming it failed.
    if ((await check()) === true) {
      p.pending.id = null;
      return { address, signature: signatureOf(e) ?? p.lastSignature ?? null, existed: true };
    }
    throw e;
  }
}
