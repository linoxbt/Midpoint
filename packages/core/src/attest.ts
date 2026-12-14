/**
 * Signing an accepted evaluation: the only module that touches the attester
 * key. Server-side only (the Next.js route imports it behind "server-only").
 *
 * The signer is an interface so the key can live in a KMS later; the local
 * implementation wraps a 64-byte Solana keypair. Every signature is verified
 * against the configured public key before it is returned, so a mismatched
 * key fails here rather than on-chain.
 */
import { ed25519 } from "@noble/curves/ed25519.js";

import { base58Decode, base58Encode } from "./base58";
import { ATTESTATION } from "./config";
import type { Evaluation } from "./guards";
import { type AttestationArgs, encodeMessage, type MessageContext, messageDigest } from "./message";
import { MAX_ATTESTATION_TTL_SECS } from "./onchain";

export interface AttestationSigner {
  /** Base58 public key; must equal the program config's attester. */
  readonly publicKey: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export class SignerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignerError";
  }
}

/**
 * A signer from a Solana keypair: 64 bytes, secret seed then public key (the
 * layout of solana-keygen JSON files). The halves must match.
 */
export function keypairSigner(secretKey: Uint8Array): AttestationSigner {
  if (secretKey.length !== 64) throw new SignerError("attester key must be 64 bytes (seed + public key)");
  const seed = secretKey.slice(0, 32);
  const publicKey = ed25519.getPublicKey(seed);
  if (!publicKey.every((b, i) => b === secretKey[32 + i])) {
    throw new SignerError("attester key halves do not match: public key is not derived from the seed");
  }
  const pub = base58Encode(publicKey);
  return {
    publicKey: pub,
    sign: async (message) => ed25519.sign(message, seed),
  };
}

export interface SignedAttestation {
  message: Uint8Array;
  signature: Uint8Array;
  attesterPubkey: string;
  args: AttestationArgs;
  /** sha256 of the message, as stored on the settled deal. */
  digest: Uint8Array;
}

/**
 * Signs an accepted evaluation for one deal. `context` comes from the deal
 * account and cluster, never from the client; its mint must match the
 * evaluated mint. issued_at is `now`, expires_at is now + TTL_SECS.
 */
export async function signAttestation(
  evaluation: Evaluation,
  context: MessageContext,
  signer: AttestationSigner,
  now: number,
): Promise<SignedAttestation> {
  if (evaluation.report.decision !== "accepted" || evaluation.args === null) {
    throw new SignerError("only an accepted evaluation can be signed");
  }
  if (evaluation.report.mode === "replay") throw new SignerError("replay evaluations are never signed");
  if (context.tokenMint !== evaluation.report.mint) {
    throw new SignerError(`deal mint ${context.tokenMint} differs from evaluated mint ${evaluation.report.mint}`);
  }
  if (!Number.isSafeInteger(now) || now <= 0) throw new RangeError("now must be positive unix seconds");
  const ttl = ATTESTATION.TTL_SECS;
  if (ttl <= 0 || ttl > MAX_ATTESTATION_TTL_SECS) throw new SignerError("attestation TTL outside the on-chain limit");

  const args: AttestationArgs = {
    ...evaluation.args,
    issuedAt: BigInt(now),
    expiresAt: BigInt(now + ttl),
  };
  const message = encodeMessage({ ...context, ...args });
  const signature = await signer.sign(message);
  if (signature.length !== 64 || !ed25519.verify(signature, message, base58Decode(signer.publicKey))) {
    throw new SignerError("signature does not verify against the attester public key");
  }
  return { message, signature, attesterPubkey: signer.publicKey, args, digest: messageDigest(message) };
}
