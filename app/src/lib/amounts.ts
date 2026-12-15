/**
 * Exact conversions between what people type and on-chain integers. No
 * floating point touches an amount that is signed or sent.
 */
import { USDC_DECIMALS } from "@midpoint/core/onchain";

const MAX_U64 = (1n << 64n) - 1n;

export class AmountError extends Error {}

/** Commas only as thousands separators: "1,250.5" and "38,000" but never "1,5" or "38.000,00". */
const GROUPED = /^\d{1,3}(,\d{3})+(\.\d*)?$/;

/**
 * "1,250.5" with 6 decimals -> 1250500000n. Rejects more decimals than the
 * token has. A comma is accepted only as a thousands separator; "1,5" or
 * "38.000,00" are refused rather than read as 15 or 38, since the decimal
 * comma people use in much of the world would otherwise move the amount by
 * orders of magnitude.
 */
export function parseUnits(text: string, decimals: number): bigint {
  let t = text.trim().replaceAll("_", "");
  if (t.includes(",")) {
    if (!GROUPED.test(t)) throw new AmountError("use . for decimals");
    t = t.replaceAll(",", "");
  }
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(t)) throw new AmountError("enter a positive number");
  const [whole = "", frac = ""] = t.split(".");
  if (frac.length > decimals) throw new AmountError(`at most ${decimals} decimal places`);
  const value = BigInt((whole || "0") + frac.padEnd(decimals, "0"));
  if (value === 0n) throw new AmountError("must be greater than zero");
  if (value > MAX_U64) throw new AmountError("amount is too large");
  return value;
}

/** 1250500000n with 6 decimals -> "1,250.5" (trailing zeros trimmed, up to maxFraction digits, rounded down). */
export function formatUnits(value: bigint, decimals: number, maxFraction = decimals): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0").slice(0, Math.min(maxFraction, decimals));
  frac = frac.replace(/0+$/, "");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`;
}

/**
 * USDC base units as dollars: cents from $1 up (1840123n -> "$1.84", rounded
 * down), and up to all six decimals below $1 so small amounts are not shown as
 * $0.00 (9201n -> "$0.009201", 460000n -> "$0.46").
 */
export function formatUsdc(value: bigint): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(USDC_DECIMALS);
  const whole = (abs / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  let frac = (abs % base).toString().padStart(USDC_DECIMALS, "0");
  frac = abs >= base ? frac.slice(0, 2) : frac.replace(/0+$/, "").padEnd(2, "0");
  return `${neg ? "−" : ""}$${whole}.${frac}`;
}

/** Every digit of a USDC amount, for a tooltip where the shown value is rounded: "$1.840123". */
export function formatUsdcExact(value: bigint): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(USDC_DECIMALS);
  const whole = (abs / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (abs % base).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${neg ? "−" : ""}$${whole}.${frac}`;
}

/** A decimal price string like "0.000001897047900778" shown with 4 significant digits: "$0.000001897". */
export function formatPrice(decimal: string | null): string {
  if (decimal === null) return "—";
  const [whole = "0", frac = ""] = decimal.split(".");
  if (whole !== "0") {
    const cents = frac.padEnd(4, "0").slice(0, 4).replace(/0+$/, "");
    return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${cents ? `.${cents}` : ""}`;
  }
  const lead = frac.length - frac.replace(/^0+/, "").length;
  const sig = frac.slice(lead, lead + 4).replace(/0+$/, "");
  return sig ? `$0.${"0".repeat(lead)}${sig}` : "$0";
}

/** Basis points as a percent: 300 -> "3%", 250 -> "2.5%". */
export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}
