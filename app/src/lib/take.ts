/**
 * Turns a signed attestation from /api/attest into the `take` transaction,
 * after checking in the browser that the signature covers this exact deal
 * and that the signed price fits the buyer's maximum and the seller's
 * minimum. The program enforces all of this again; checking here means a
 * mismatch is explained before the wallet is ever asked to sign.
 */
import { base58Decode } from "@midpoint/core/base58";
import type { ClusterInfo } from "@midpoint/core/clusters";
import { type Instruction, takeTransactionInstructions } from "@midpoint/core/instructions";
import { decodeMessage } from "@midpoint/core/message";
import { MAX_ATTESTATION_AGE_SECS } from "@midpoint/core/onchain";
import type { DealAccount } from "@midpoint/core/solana";

import type { AttestOkBody } from "./api";
import { expectedPayment } from "./deal-math";

export class TakeCheckError extends Error {
  constructor(
    readonly code:
      | "MessageInvalid"
      | "WrongCluster"
      | "WrongProgram"
      | "WrongDeal"
      | "WrongToken"
      | "WrongCreatedAt"
      | "AttestationExpired"
      | "AttestationTooOld"
      | "PaymentInvalid"
      | "MaxPaymentExceeded"
      | "MinProceedsNotMet",
    message: string,
  ) {
    super(message);
    this.name = "TakeCheckError";
  }
}

export function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * The program refuses a price that has expired or was signed more than
 * MAX_ATTESTATION_AGE_SECS ago (AttestationTooOld), so a signed price cannot
 * be held as a free option. Checked here before the wallet is asked to sign;
 * the program checks again with the chain clock.
 *
 * `nowSecs` is a clock in the same frame as the signed `issuedAt`. In the
 * browser use {@link attestationClock}: a device clock that is off by a minute
 * would otherwise refuse every fresh price (fast clock) or wave through a stale
 * one (slow clock).
 */
export function checkFreshness(decoded: { issuedAt: bigint; expiresAt: bigint }, nowSecs: number, retry: string): void {
  const now = BigInt(nowSecs);
  if (decoded.expiresAt <= now) throw new TakeCheckError("AttestationExpired", `The signed price has expired. ${retry}`);
  if (decoded.issuedAt < now - BigInt(MAX_ATTESTATION_AGE_SECS))
    throw new TakeCheckError("AttestationTooOld", `The signed price is more than ${MAX_ATTESTATION_AGE_SECS} seconds old. ${retry}`);
}

/**
 * "Now" on the signer's clock, for a price requested at `requestedAtMs` by the
 * local clock: the signing time plus however long has passed locally since the
 * request. Only elapsed local time is used, so a wrong device clock cancels out.
 * It understates the age by the request's latency, a few seconds at most; the
 * program's own check with the chain clock is the one that counts.
 */
/** The local clock in milliseconds, for timing a price request in an event handler. */
export function localMs(): number {
  return Date.now();
}

export function attestationClock(messageB64: string, requestedAtMs: number, nowMs: number = Date.now()): number {
  let issuedAt: bigint;
  try {
    issuedAt = decodeMessage(fromBase64(messageB64)).issuedAt;
  } catch {
    throw new TakeCheckError("MessageInvalid", "The signed message could not be read.");
  }
  const elapsed = Math.max(0, Math.floor((nowMs - requestedAtMs) / 1000));
  return Number(issuedAt) + elapsed;
}

export interface TakePlan {
  instructions: Instruction[];
  payment: bigint;
  priceUsdE18: bigint;
  expiresAt: bigint;
}

export function planTake(p: {
  attestation: Pick<AttestOkBody, "messageB64" | "signatureB64" | "attesterPubkey">;
  deal: DealAccount;
  dealAddress: string;
  buyer: string;
  programId: string;
  cluster: ClusterInfo;
  maxPaymentUsdc: bigint;
  nowSecs: number;
}): TakePlan {
  let message: Uint8Array;
  let decoded: ReturnType<typeof decodeMessage>;
  try {
    message = fromBase64(p.attestation.messageB64);
    decoded = decodeMessage(message);
  } catch {
    throw new TakeCheckError("MessageInvalid", "The signed message could not be read.");
  }
  if (decoded.genesisHash !== p.cluster.genesisHash) throw new TakeCheckError("WrongCluster", "The price was signed for another cluster.");
  if (decoded.programId !== p.programId) throw new TakeCheckError("WrongProgram", "The price was signed for another program.");
  if (decoded.deal !== p.dealAddress) throw new TakeCheckError("WrongDeal", "The price was signed for another deal.");
  if (decoded.tokenMint !== p.deal.tokenMint) throw new TakeCheckError("WrongToken", "The price was signed for another token.");
  if (decoded.createdAt !== p.deal.createdAt)
    throw new TakeCheckError("WrongCreatedAt", "The price was signed for an earlier deal at this address.");
  checkFreshness(decoded, p.nowSecs, "Take the deal again for a fresh one.");

  const payment = expectedPayment({
    tokenAmount: p.deal.tokenAmount,
    tokenDecimals: p.deal.tokenDecimals,
    priceUsdE18: decoded.priceUsdE18,
    discountBps: p.deal.discountBps,
  });
  if (payment === null) throw new TakeCheckError("PaymentInvalid", "The signed price does not give a valid payment for this deal.");
  if (payment > p.maxPaymentUsdc) throw new TakeCheckError("MaxPaymentExceeded", "At the signed price the payment is above your maximum.");
  if (payment < p.deal.minProceedsUsdc)
    throw new TakeCheckError("MinProceedsNotMet", "At the signed price the payment is below the seller's minimum.");

  const instructions = takeTransactionInstructions({
    programId: p.programId,
    buyer: p.buyer,
    deal: p.dealAddress,
    seller: p.deal.seller,
    tokenMint: p.deal.tokenMint,
    tokenProgram: p.deal.tokenProgram,
    usdcMint: p.cluster.usdcMint,
    maxPaymentUsdc: p.maxPaymentUsdc,
    args: {
      priceUsdE18: decoded.priceUsdE18,
      liquidityUsdCents: decoded.liquidityUsdCents,
      poolCount: decoded.poolCount,
      poolsHash: decoded.poolsHash,
      method: decoded.method,
      flags: decoded.flags,
      windowSecs: decoded.windowSecs,
      issuedAt: decoded.issuedAt,
      expiresAt: decoded.expiresAt,
    },
    attesterPubkey: base58Decode(p.attestation.attesterPubkey),
    signature: fromBase64(p.attestation.signatureB64),
    message,
  });
  return {
    instructions,
    payment,
    priceUsdE18: decoded.priceUsdE18,
    expiresAt: decoded.expiresAt,
  };
}
