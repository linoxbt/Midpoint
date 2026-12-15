/**
 * Turns a signed attestation from /api/attest into the `fill_bid`
 * transaction, after checking in the browser that the signature is valid and
 * made by the attester the program accepts (verifyAttestation), that it covers this
 * exact bid and that the signed price fits the bid's escrowed maximum and the
 * seller's minimum. The program enforces all of this again; checking here
 * means a mismatch is explained before the wallet is asked to sign.
 */
import { base58Decode } from "@midpoint/core/base58";
import type { ClusterInfo } from "@midpoint/core/clusters";
import { fillBidTransactionInstructions, type Instruction } from "@midpoint/core/instructions";
import { decodeMessage } from "@midpoint/core/message";
import type { BidAccount } from "@midpoint/core/solana";

import { expectedPayment } from "./deal-math";
import { checkFreshness, fromBase64, type SignedAttestation, TakeCheckError, usableUntil, verifyAttestation } from "./take";

export interface FillPlan {
  instructions: Instruction[];
  payment: bigint;
  /** USDC the buyer gets back from escrow: the bid's maximum minus the payment. */
  refund: bigint;
  priceUsdE18: bigint;
  expiresAt: bigint;
  /** The last second (signer's clock) the program would still accept this price. */
  usableUntil: bigint;
}

export function planFill(p: {
  attestation: SignedAttestation;
  /** The attester the program's config accepts now. */
  attester: string;
  bid: BidAccount;
  bidAddress: string;
  seller: string;
  programId: string;
  cluster: ClusterInfo;
  minProceedsUsdc: bigint;
  nowSecs: number;
}): FillPlan {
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
  if (decoded.deal !== p.bidAddress) throw new TakeCheckError("WrongDeal", "The price was signed for another request.");
  if (decoded.tokenMint !== p.bid.tokenMint) throw new TakeCheckError("WrongToken", "The price was signed for another token.");
  if (decoded.createdAt !== p.bid.createdAt)
    throw new TakeCheckError("WrongCreatedAt", "The price was signed for an earlier request at this address.");
  checkFreshness(decoded, p.nowSecs, "Fill the request again for a fresh one.");

  const payment = expectedPayment({
    tokenAmount: p.bid.tokenAmount,
    tokenDecimals: p.bid.tokenDecimals,
    priceUsdE18: decoded.priceUsdE18,
    discountBps: p.bid.discountBps,
  });
  if (payment === null) throw new TakeCheckError("PaymentInvalid", "The signed price does not give a valid payment for this request.");
  if (payment > p.bid.maxPaymentUsdc)
    throw new TakeCheckError("MaxPaymentExceeded", "At the signed price the payment is above what the buyer escrowed.");
  if (payment < p.minProceedsUsdc) throw new TakeCheckError("MinProceedsNotMet", "At the signed price the payment is below your minimum.");

  const instructions = fillBidTransactionInstructions({
    programId: p.programId,
    seller: p.seller,
    bid: p.bidAddress,
    buyer: p.bid.buyer,
    tokenMint: p.bid.tokenMint,
    tokenProgram: p.bid.tokenProgram,
    usdcMint: p.cluster.usdcMint,
    minProceedsUsdc: p.minProceedsUsdc,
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
    refund: p.bid.maxPaymentUsdc - payment,
    priceUsdE18: decoded.priceUsdE18,
    expiresAt: decoded.expiresAt,
    usableUntil: usableUntil(decoded),
  };
}
