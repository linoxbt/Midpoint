/** Base58 (Bitcoin alphabet) encoding and decoding, for addresses and keys, without a dependency. */
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(input: string): Uint8Array {
  let value = 0n;
  for (const char of input) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error(`invalid base58 character ${JSON.stringify(char)}`);
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  let leadingZeros = 0;
  while (input[leadingZeros] === "1") leadingZeros++;
  return Uint8Array.from([...new Array<number>(leadingZeros).fill(0), ...bytes]);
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

/** True when `input` is base58 and decodes to exactly `length` bytes. */
export function isBase58OfLength(input: string, length: number): boolean {
  try {
    return base58Decode(input).length === length;
  } catch {
    return false;
  }
}

/** True for a base58 Solana address (32 bytes). */
export function isBase58Pubkey(input: string): boolean {
  return isBase58OfLength(input, 32);
}
