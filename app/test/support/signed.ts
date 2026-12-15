import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { base58Encode } from "@midpoint/core/base58";
import { type AttestationMessage, encodeMessage } from "@midpoint/core/message";

/** A fixed test attester key. */
export const TEST_SEED = new Uint8Array(32).fill(5);
export const TEST_ATTESTER = base58Encode(ed25519.getPublicKey(TEST_SEED));

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** What /api/attest sends for `m`, signed with the test attester (or `seed`). */
export function signedAttestation(m: AttestationMessage, seed: Uint8Array = TEST_SEED) {
  const message = encodeMessage(m);
  return {
    messageB64: b64(message),
    signatureB64: b64(ed25519.sign(message, seed)),
    attesterPubkey: base58Encode(ed25519.getPublicKey(seed)),
    expiresAt: Number(m.expiresAt),
    args: {
      priceUsdE18: m.priceUsdE18.toString(),
      liquidityUsdCents: m.liquidityUsdCents.toString(),
      poolCount: m.poolCount,
      poolsHashHex: bytesToHex(m.poolsHash),
      method: m.method,
      flags: m.flags,
      windowSecs: m.windowSecs,
      issuedAt: m.issuedAt.toString(),
      expiresAt: m.expiresAt.toString(),
    },
  };
}
