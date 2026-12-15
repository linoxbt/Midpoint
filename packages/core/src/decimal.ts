/**
 * Exact rational arithmetic over bigint, for the guard engine.
 *
 * Every price, reserve and volume the signer reads is a decimal, and every
 * guard is a ratio or a weighted average of them. Holding each value as a
 * reduced fraction n/d keeps the whole pipeline exact: no rounding happens
 * until the reference price is floored to price_usd_e18 at the very end, so
 * the server and the in-browser verification page always agree to the last
 * digit. No value ever passes through a JavaScript number.
 */
import { CodedError } from "./errors";

/** A reduced fraction: gcd(|n|, d) = 1 and d > 0. Build with the helpers below. */
export interface Ratio {
  readonly n: bigint;
  readonly d: bigint;
}

export class DecimalError extends CodedError<"InvalidDecimal"> {}

/** Longest decimal text accepted. CoinGecko sends reserves with 150+ digits. */
export const MAX_DECIMAL_INPUT_LEN = 512;
/** Largest |exponent| accepted in scientific notation. */
export const MAX_DECIMAL_EXPONENT = 400;

const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$|^(-?)\.(\d+)(?:[eE]([+-]?\d+))?$/;

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/** n/d reduced, with a positive denominator. */
export function ratio(n: bigint, d: bigint = 1n): Ratio {
  if (d === 0n) throw new RangeError("denominator is zero");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return g > 1n ? { n: n / g, d: d / g } : { n, d };
}

export const ZERO: Ratio = { n: 0n, d: 1n };

/**
 * Parses a base-10 decimal, plain or scientific ("0.00042", "4.2e-4",
 * "1.8942807554042744e-06", "-3", ".5"). Rejects whitespace, separators,
 * NaN, Infinity and hex.
 */
export function parseDecimal(text: string): Ratio {
  if (text.length === 0 || text.length > MAX_DECIMAL_INPUT_LEN) {
    throw new DecimalError("InvalidDecimal", `length must be 1 to ${MAX_DECIMAL_INPUT_LEN}`);
  }
  const m = DECIMAL_RE.exec(text);
  if (!m) throw new DecimalError("InvalidDecimal", `not a decimal number: ${text.slice(0, 40)}`);
  const sign = m[1] ?? m[5] ?? "";
  const whole = m[2] ?? "0";
  const frac = m[3] ?? m[6] ?? "";
  const expText = m[4] ?? m[7] ?? "0";
  const exp = Number(expText);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_DECIMAL_EXPONENT) {
    throw new DecimalError("InvalidDecimal", `exponent beyond ±${MAX_DECIMAL_EXPONENT}`);
  }
  const digits = BigInt(whole + frac) * (sign === "-" ? -1n : 1n);
  const shift = exp - frac.length;
  return shift >= 0 ? ratio(digits * 10n ** BigInt(shift)) : ratio(digits, 10n ** BigInt(-shift));
}

/** An integer, from a bigint or a safe JS integer. */
export function fromInt(value: bigint | number): Ratio {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError(`not a safe integer: ${value}`);
  }
  return { n: BigInt(value), d: 1n };
}

export function add(a: Ratio, b: Ratio): Ratio {
  return a.d === b.d ? ratio(a.n + b.n, a.d) : ratio(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function sub(a: Ratio, b: Ratio): Ratio {
  return add(a, { n: -b.n, d: b.d });
}

export function mul(a: Ratio, b: Ratio): Ratio {
  return ratio(a.n * b.n, a.d * b.d);
}

export function div(a: Ratio, b: Ratio): Ratio {
  if (b.n === 0n) throw new RangeError("division by zero");
  return ratio(a.n * b.d, a.d * b.n);
}

export function abs(a: Ratio): Ratio {
  return a.n < 0n ? { n: -a.n, d: a.d } : a;
}

/** -1, 0 or 1. */
export function cmp(a: Ratio, b: Ratio): -1 | 0 | 1 {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
}

export const lt = (a: Ratio, b: Ratio): boolean => cmp(a, b) < 0;
export const gt = (a: Ratio, b: Ratio): boolean => cmp(a, b) > 0;
export const isPositive = (a: Ratio): boolean => a.n > 0n;

export function sum(values: readonly Ratio[]): Ratio {
  return values.reduce(add, ZERO);
}

export function max(values: readonly Ratio[]): Ratio {
  if (values.length === 0) throw new RangeError("max of no values");
  return values.reduce((m, v) => (gt(v, m) ? v : m));
}

export function min(values: readonly Ratio[]): Ratio {
  if (values.length === 0) throw new RangeError("min of no values");
  return values.reduce((m, v) => (lt(v, m) ? v : m));
}

/** Largest integer <= a. */
export function floor(a: Ratio): bigint {
  const q = a.n / a.d; // truncates toward zero
  return a.n < 0n && q * a.d !== a.n ? q - 1n : q;
}

/** floor(a * 10^scale), e.g. scale 18 for price_usd_e18, 2 for cents. */
export function floorScaled(a: Ratio, scale: number): bigint {
  if (!Number.isInteger(scale) || scale < 0) throw new RangeError("scale must be a non-negative integer");
  return floor(mul(a, fromInt(10n ** BigInt(scale))));
}

/**
 * Decimal text of `a` truncated toward zero to `digits` places, without
 * trailing zeros ("0.0000018896"). For display and logs, never for math.
 */
export function toDecimalString(a: Ratio, digits = 18): string {
  const negative = a.n < 0n;
  const scaled = floorScaled(abs(a), digits);
  const unit = 10n ** BigInt(digits);
  const whole = scaled / unit;
  const frac = digits === 0 ? "" : (scaled % unit).toString().padStart(digits, "0").replace(/0+$/, "");
  const body = frac ? `${whole}.${frac}` : whole.toString();
  return negative && scaled !== 0n ? `-${body}` : body;
}

type Reviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;
type JsonParse = (text: string, reviver: (this: unknown, key: string, value: unknown) => unknown) => unknown;

/**
 * Whether `parse` (JSON.parse by default) passes the reviver the number's
 * source text (JSON.parse source text access: Node 21+, current browsers).
 * Without it, parseJsonExact can only see doubles, and a recomputation from
 * exact CoinGecko numbers may differ for reasons that are not the data's: the
 * verifier then reports the recomputation as partial instead of failing.
 */
export function detectJsonSourceSupport(parse: JsonParse = JSON.parse): boolean {
  let source: string | undefined;
  try {
    parse("[0.10000000000000000001]", function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
      if (typeof value === "number") source = context?.source;
      return value;
    } as Reviver as (this: unknown, key: string, value: unknown) => unknown);
  } catch {
    return false;
  }
  return source === "0.10000000000000000001";
}

let sourceSupport: boolean | null = null;

/** detectJsonSourceSupport() for this runtime, computed once. */
export function jsonSourceSupported(): boolean {
  sourceSupport ??= detectJsonSourceSupport();
  return sourceSupport;
}

/**
 * JSON.parse that keeps every number literal as its exact source text, so
 * values such as 1.8942807554042744e-06 in CoinGecko candles reach
 * `parseDecimal` unchanged. Uses the reviver's source access where the
 * runtime has it (Node 21+, current browsers; see jsonSourceSupported);
 * elsewhere it falls back to String(value), the shortest text that
 * round-trips the same double, which is not always the source.
 */
export function parseJsonExact(text: string): unknown {
  return JSON.parse(text, function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
    if (typeof value === "number") return new NumberText(context?.source ?? String(value));
    return value;
  } as (this: unknown, key: string, value: unknown) => unknown);
}

/** A JSON number held as its source text. */
export class NumberText {
  constructor(readonly text: string) {}
  toJSON(): string {
    return this.text;
  }
}

/** Reads a decimal from a JSON string or an exact JSON number. */
export function decimalFrom(value: unknown, what: string): Ratio {
  if (typeof value === "string") return parseDecimal(value);
  if (value instanceof NumberText) return parseDecimal(value.text);
  throw new DecimalError("InvalidDecimal", `${what} is not a decimal`);
}
