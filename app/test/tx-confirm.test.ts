import { describe, expect, it, vi } from "vitest";

import { createOnce, type PendingOrder } from "@/lib/create-once";
import { describeFailure } from "@/lib/program-errors";
import { confirmSignature, signatureOf, TransactionExpired, TransactionUnconfirmed } from "@/lib/tx";

const SIG = "5".repeat(88);
const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1_000 };

type Status = { err: unknown; confirmationStatus: "processed" | "confirmed" | "finalized" } | null;

/** A connection whose websocket confirmation never answers (or fails), with scripted statuses and heights. */
function connection(p: { statuses: Status[]; heights?: number[]; socket?: "never" | "expired" | { err: unknown } }) {
  let s = 0;
  let h = 0;
  const confirmTransaction = vi.fn(() => {
    if (p.socket === "expired") return Promise.reject(new Error("Signature 5555 has expired: block height exceeded."));
    if (p.socket && typeof p.socket === "object") return Promise.resolve({ context: { slot: 1 }, value: { err: p.socket.err } });
    return new Promise<never>(() => {});
  });
  const getSignatureStatuses = vi.fn(async (sigs: string[], opts?: { searchTransactionHistory?: boolean }) => {
    expect(sigs).toEqual([SIG]);
    expect(opts?.searchTransactionHistory).toBe(true);
    const v = p.statuses[Math.min(s++, p.statuses.length - 1)] ?? null;
    return { context: { slot: 1 }, value: [v] };
  });
  const getBlockHeight = vi.fn(async () => p.heights?.[Math.min(h++, (p.heights?.length ?? 1) - 1)] ?? 0);
  return { confirmTransaction, getSignatureStatuses, getBlockHeight } as unknown as Parameters<typeof confirmSignature>[0] & {
    getSignatureStatuses: typeof getSignatureStatuses;
  };
}

describe("confirmSignature", () => {
  it("reports a landed transaction as confirmed when the websocket never fires", async () => {
    const c = connection({
      socket: "never",
      statuses: [null, { err: null, confirmationStatus: "processed" }, { err: null, confirmationStatus: "confirmed" }],
      heights: [900],
    });
    await expect(confirmSignature(c, SIG, BLOCKHASH, { pollMs: 1 })).resolves.toBeNull();
    expect(c.getSignatureStatuses).toHaveBeenCalledTimes(3);
  });

  it("checks the status before believing a websocket expiry", async () => {
    // The socket says "expired" but the transaction is on chain.
    const c = connection({ socket: "expired", statuses: [null, { err: null, confirmationStatus: "finalized" }], heights: [999] });
    await expect(confirmSignature(c, SIG, BLOCKHASH, { pollMs: 1 })).resolves.toBeNull();
  });

  it("returns the program's error for a transaction that landed and failed", async () => {
    const err = { InstructionError: [4, { Custom: 6002 }] };
    const c = connection({ socket: "never", statuses: [{ err, confirmationStatus: "confirmed" }] });
    await expect(confirmSignature(c, SIG, BLOCKHASH, { pollMs: 1 })).resolves.toEqual(err);
  });

  it("reports a real expiry only once the blockhash is past its last valid height and there is still no status", async () => {
    const c = connection({ socket: "expired", statuses: [null], heights: [990, 1_000, 1_001] });
    const e = await confirmSignature(c, SIG, BLOCKHASH, { pollMs: 1 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransactionExpired);
    expect(signatureOf(e)).toBe(SIG);
    // Three polls while valid, plus the last look after expiry.
    expect(c.getSignatureStatuses).toHaveBeenCalledTimes(4);
    expect(describeFailure(e)).toMatch(/expired before it landed/);
  });

  it("says the status is unknown, with the signature, when the node never answers", async () => {
    const c = connection({ socket: "never", statuses: [null] });
    (c.getSignatureStatuses as unknown as { mockImplementation: (f: () => never) => void }).mockImplementation(() => {
      throw new Error("fetch failed");
    });
    const e = await confirmSignature(c, SIG, BLOCKHASH, { pollMs: 1, timeoutMs: 20 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransactionUnconfirmed);
    expect(signatureOf(e)).toBe(SIG);
    expect(describeFailure(e)).toMatch(/Check it on the explorer/);
  });
});

describe("createOnce", () => {
  const address = (id: bigint) => `order-${id}`;

  it("retries with the same id, and never resends once the first attempt landed", async () => {
    const pending: PendingOrder = { id: null };
    let ids = 0n;
    const newId = () => ++ids;
    const onChain = new Set<string>();
    const sent: bigint[] = [];

    // First attempt: the transaction lands, but confirming it fails.
    const landedButLost = async (id: bigint) => {
      sent.push(id);
      onChain.add(address(id));
      throw new TransactionUnconfirmed(SIG);
    };
    // The account check right after the failure is not answered either.
    let answer = false;
    const exists = async (a: string) => (answer ? onChain.has(a) : null);
    await expect(createOnce({ pending, newId, address, exists, send: landedButLost })).rejects.toBeInstanceOf(TransactionUnconfirmed);
    expect(pending.id).toBe(1n);

    // Retry: the same id, and the account is found, so nothing is sent again.
    answer = true;
    const send = vi.fn(async () => "never");
    const created = await createOnce({ pending, newId, address, exists, send, lastSignature: SIG });
    expect(created).toEqual({ address: "order-1", signature: SIG, existed: true });
    expect(send).not.toHaveBeenCalled();
    expect(sent).toEqual([1n]);
    expect(pending.id).toBeNull();
  });

  it("keeps the id after a failure that did not land and sends it again", async () => {
    const pending: PendingOrder = { id: null };
    let ids = 41n;
    const sent: bigint[] = [];
    const exists = async () => false;
    await expect(
      createOnce({
        pending,
        newId: () => ++ids,
        address,
        exists,
        send: async (id) => {
          sent.push(id);
          throw new TransactionExpired(SIG);
        },
      }),
    ).rejects.toBeInstanceOf(TransactionExpired);
    const created = await createOnce({
      pending,
      newId: () => ++ids,
      address,
      exists,
      send: async (id) => {
        sent.push(id);
        return "sig-2";
      },
    });
    expect(sent).toEqual([42n, 42n]);
    expect(created).toEqual({ address: "order-42", signature: "sig-2", existed: false });
    // The next order starts from a fresh id.
    expect(pending.id).toBeNull();
  });

  it("recovers the order when the account exists right after a failed confirmation", async () => {
    const pending: PendingOrder = { id: null };
    let landed = false;
    const created = await createOnce({
      pending,
      newId: () => 7n,
      address,
      exists: async () => landed,
      send: async () => {
        landed = true;
        throw new TransactionUnconfirmed(SIG);
      },
    });
    expect(created).toEqual({ address: "order-7", signature: SIG, existed: true });
  });
});
