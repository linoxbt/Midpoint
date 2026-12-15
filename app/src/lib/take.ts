/**
 * Turns a signed attestation from /api/attest into the `take` transaction,
 * after checking in the browser that the Ed25519 signature is valid and made
 * by the attester the program's config accepts now, that the arguments sent
 * alongside match the signed message, that the message covers this exact
 * deal, and that the signed price fits the buyer's maximum and the seller's
 * minimum. The program enforces all of this again; checking here means a
 * mismatch is explained before the wallet is ever asked to sign.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { base58Decode } from "@midpoint/core/base58";
import type { ClusterInfo } from "@midpoint/core/clusters";
import { type Instruction, takeTransactionInstructions } from "@midpoint/core/instructions";
import { type AttestationMessage, decodeMessage } from "@midpoint/core/message";
import { MAX_ATTESTATION_AGE_SECS } from "@midpoint/core/onchain";
import { configPda } from "@midpoint/core/pda";
import { activeAttester, type DealAccount, decodeConfig } from "@midpoint/core/solana";

import type { AttestOkBody } from "./api";
import { expectedPayment } from "./deal-math";

export class TakeCheckError extends Error {
  constructor(
    readonly code:
      | "MessageInvalid"
      | "SignatureInvalid"
      | "WrongAttester"
      | "AttesterUnknown"
      | "ArgsMismatch"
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

/** The local clock in milliseconds, for timing a price request in an event handler. */
export function localMs(): number {
  return Date.now();
}

/**
 * "Now" on the signer's clock, for a price requested at `requestedAtMs` by the
 * local clock: the signing time, plus how old the server says the price was
 * when it answered (`ageSecs`: /api/attest may hand back a price it signed
 * up to ~15 s earlier for the same deal), plus however long has passed
 * locally since the request. Only elapsed local time is used, so a wrong
 * device clock cancels out. Counting from the request rather than the answer
 * adds the request's latency, which errs on the side of calling a price old;
 * the program's own check with the chain clock is the one that counts.
 */
export function attestationClock(messageB64: string, requestedAtMs: number, nowMs: number = Date.now(), ageSecs: number = 0): number {
  let issuedAt: bigint;
  try {
    issuedAt = decodeMessage(fromBase64(messageB64)).issuedAt;
  } catch {
    throw new TakeCheckError("MessageInvalid", "The signed message could not be read.");
  }
  const age = Number.isFinite(ageSecs) && ageSecs > 0 ? Math.floor(ageSecs) : 0;
  const elapsed = Math.max(0, Math.floor((nowMs - requestedAtMs) / 1000));
  return Number(issuedAt) + age + elapsed;
}

/** The last second (signer's clock) the program would still accept this price: its expiry or its 60-second age limit. */
export function usableUntil(decoded: { issuedAt: bigint; expiresAt: bigint }): bigint {
  const aged = decoded.issuedAt + BigInt(MAX_ATTESTATION_AGE_SECS);
  return decoded.expiresAt - 1n < aged ? decoded.expiresAt - 1n : aged;
}

/** A signed attestation as /api/attest sends it. */
export type SignedAttestation = Pick<AttestOkBody, "messageB64" | "signatureB64" | "attesterPubkey" | "args" | "expiresAt">;

/**
 * Checks what the server sent before anything is built from it: the
 * signature over the message bytes, the signer against the attester the
 * program accepts now (`attester`, from the on-chain config), and the
 * arguments and expiry sent alongside against the signed message.
 * `attester` is optional only for the server's own Blink path, which signed
 * the price itself; the browser always passes the config's attester.
 */
export function verifyAttestation(
  att: SignedAttestation,
  message: Uint8Array,
  decoded: AttestationMessage,
  attester: string | undefined,
): void {
  let valid = false;
  try {
    const signature = fromBase64(att.signatureB64);
    valid = signature.length === 64 && ed25519.verify(signature, message, base58Decode(att.attesterPubkey));
  } catch {
    valid = false;
  }
  if (!valid) throw new TakeCheckError("SignatureInvalid", "The price's signature does not check out, so it was not used.");
  if (attester !== undefined && att.attesterPubkey !== attester)
    throw new TakeCheckError("WrongAttester", "The price was signed by a key the program does not accept, so it was not used.");
  const a = att.args;
  const same =
    a !== undefined &&
    a.priceUsdE18 === decoded.priceUsdE18.toString() &&
    a.liquidityUsdCents === decoded.liquidityUsdCents.toString() &&
    a.poolCount === decoded.poolCount &&
    a.poolsHashHex.toLowerCase() === bytesToHex(decoded.poolsHash) &&
    a.method === decoded.method &&
    a.flags === decoded.flags &&
    a.windowSecs === decoded.windowSecs &&
    a.issuedAt === decoded.issuedAt.toString() &&
    a.expiresAt === decoded.expiresAt.toString() &&
    att.expiresAt === Number(decoded.expiresAt);
  if (!same) throw new TakeCheckError("ArgsMismatch", "The price details sent do not match what was signed, so the price was not used.");
}

/**
 * The attester the program accepts at `nowSecs`, read from its config
 * account; null when the config cannot be read.
 */
export async function readActiveAttester(
  getAccount: (address: string) => Promise<{ owner: string; data: Uint8Array } | null>,
  programId: string,
  nowSecs: number,
): Promise<string | null> {
  try {
    const info = await getAccount(configPda(programId)[0]);
    if (!info || info.owner !== programId) return null;
    return activeAttester(decodeConfig(info.data), nowSecs);
  } catch {
    return null;
  }
}

export function attesterUnknown(): TakeCheckError {
  return new TakeCheckError("AttesterUnknown", "Could not read Midpoint's on-chain settings to check who signed the price. Try again.");
}

export interface TakePlan {
  instructions: Instruction[];
  payment: bigint;
  priceUsdE18: bigint;
  expiresAt: bigint;
  /** See {@link usableUntil}. */
  usableUntil: bigint;
}

export function planTake(p: {
  attestation: SignedAttestation;
  /** The attester the program's config accepts now (the browser always passes it). */
  attester?: string;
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
  verifyAttestation(p.attestation, message, decoded, p.attester);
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
    usableUntil: usableUntil(decoded),
  };
}
