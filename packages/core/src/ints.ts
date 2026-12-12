/** Fixed-width integer checks and little-endian codecs over bigint. */

export const U8_MAX = 0xff;
export const U16_MAX = 0xffff;
export const U32_MAX = 0xffff_ffff;
export const U64_MAX = (1n << 64n) - 1n;
export const U128_MAX = (1n << 128n) - 1n;
export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;

/** Throws RangeError unless `value` is an integer in [0, max]. Programming errors, not user input. */
export function assertUint(name: string, value: number, max: number): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${name} must be an integer in [0, ${max}], got ${value}`);
  }
}

export function assertBigUint(name: string, value: bigint, max: bigint): void {
  if (typeof value !== "bigint" || value < 0n || value > max) {
    throw new RangeError(`${name} must be a bigint in [0, ${max}], got ${String(value)}`);
  }
}

export function assertI64(name: string, value: bigint): void {
  if (typeof value !== "bigint" || value < I64_MIN || value > I64_MAX) {
    throw new RangeError(`${name} must be an i64 bigint, got ${String(value)}`);
  }
}

export function writeU128LE(view: DataView, offset: number, value: bigint): void {
  view.setBigUint64(offset, value & U64_MAX, true);
  view.setBigUint64(offset + 8, value >> 64n, true);
}

export function readU128LE(view: DataView, offset: number): bigint {
  return view.getBigUint64(offset, true) | (view.getBigUint64(offset + 8, true) << 64n);
}
