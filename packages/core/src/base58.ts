/**
 * Base58 (Bitcoin alphabet) encoding and decoding, for addresses, keys and
 * signatures, without a dependency.
 *
 * Decoding is quadratic in the input length, and the validators run on
 * request input before any rate limit, so every entry point refuses input
 * longer than it could possibly need before doing any arithmetic.
 */
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const DIGITS = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DIGITS[ALPHABET.charCodeAt(i)] = i;

/** The largest Solana transaction, in bytes: nothing base58 on chain is longer. */
const MAX_TRANSACTION_BYTES = 1232;

/** A 32-byte Solana address: 32 to 44 characters of the alphabet. */
const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The most base58 characters `length` bytes can take: ceil(length * log(256) / log(58)). */
export function maxBase58Chars(length: number): number {
  return Math.ceil((length * Math.log(256)) / Math.log(58));
}

/**
 * The longest input base58Decode accepts by default: enough for anything
 * that fits in a transaction (instruction data included). The validators
 * below cap far lower, at what their byte length can take.
 */
export const BASE58_MAX_DECODE_CHARS = maxBase58Chars(MAX_TRANSACTION_BYTES);

export function base58Decode(input: string, maxChars = BASE58_MAX_DECODE_CHARS): Uint8Array {
  if (input.length > maxChars) throw new Error(`base58 input longer than ${maxChars} characters`);
  // Base-256 digits, least significant first, built with byte arithmetic:
  // O(n^2) in small integers, never in BigInt.
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const digit = code < 128 ? DIGITS[code]! : -1;
    if (digit < 0) throw new Error(`invalid base58 character ${JSON.stringify(input[i])}`);
    let carry = digit;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  while (input[leadingZeros] === "1") leadingZeros++;
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i]!;
  return out;
}

export function base58Encode(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let out = "";
  while (value > 0n) {
    out = ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  let leadingZeros = 0;
  while (bytes[leadingZeros] === 0) leadingZeros++;
  return "1".repeat(leadingZeros) + out;
}

/**
 * True when `input` is base58 and decodes to exactly `length` bytes. Input
 * longer than `length` bytes can encode to is refused unread.
 */
export function isBase58OfLength(input: string, length: number): boolean {
  if (typeof input !== "string" || input.length > maxBase58Chars(length)) return false;
  try {
    return base58Decode(input, maxBase58Chars(length)).length === length;
  } catch {
    return false;
  }
}

/** True for a base58 Solana address (32 bytes). Checks the shape before decoding. */
export function isBase58Pubkey(input: string): boolean {
  if (typeof input !== "string" || !PUBKEY_RE.test(input)) return false;
  return isBase58OfLength(input, 32);
}
