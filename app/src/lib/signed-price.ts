/**
 * Asking Midpoint for a signed price for an order, with what the browser
 * needs to check it: the attester the program's config accepts (read from
 * the chain in parallel with the request) and the signer's clock.
 */
import { PublicKey } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";

import { configPda } from "@midpoint/core/pda";

import { type AttestOkBody, type AttestRejectedBody, isRejected, requestAttestation } from "./api";
import { attestationClock, attesterUnknown, readActiveAttester } from "./take";

export type SignedPrice =
  | { state: "error"; message: string }
  | { state: "rejected"; body: AttestRejectedBody }
  | {
      state: "signed";
      body: AttestOkBody;
      /** The attester the program accepts now. */
      attester: string;
      /** "Now" on the signer's clock (see attestationClock), counting the server's cache age. */
      now: () => number;
      /** The local wall-clock moment (ms) the price stops being usable, given its last usable second on the signer's clock. */
      deadlineMs: (usableUntilSecs: bigint) => number;
    };

export async function requestSignedPrice(
  connection: Pick<Connection, "getAccountInfo">,
  programId: string,
  order: string,
  request: typeof requestAttestation = requestAttestation,
): Promise<SignedPrice> {
  const requestedAt = Date.now();
  const config = connection
    .getAccountInfo(new PublicKey(configPda(programId)[0]), "confirmed")
    .then((i) => (i ? { owner: i.owner.toBase58(), data: new Uint8Array(i.data) } : null))
    .catch(() => null);
  const res = await request(order);
  if (!res.ok) return { state: "error", message: `Midpoint could not sign a price: ${res.error.message}.` };
  if (isRejected(res.body)) return { state: "rejected", body: res.body };
  const body = res.body;
  const now = () => attestationClock(body.messageB64, requestedAt, Date.now(), body.ageSecs ?? 0);
  const attester = await readActiveAttester(() => config, programId, now());
  if (attester === null) throw attesterUnknown();
  const deadlineMs = (until: bigint) => Date.now() + (Number(until) - now() + 1) * 1000;
  return { state: "signed", body, attester, now, deadlineMs };
}
