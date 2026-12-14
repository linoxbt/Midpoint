/**
 * Parsing the terms both order forms share (amount, discount, hours, a
 * counterparty) and the expiry they send, within the program's limits.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { UI_DEFAULTS } from "@midpoint/core/config";
import { MAX_DEAL_DURATION_SECS, MAX_DISCOUNT_BPS } from "@midpoint/core/onchain";

import { AmountError, formatBps, parseUnits } from "./amounts";

export const DEFAULT_HOURS = UI_DEFAULTS.DEAL_EXPIRY_SECS / 3600;
const MAX_HOURS = MAX_DEAL_DURATION_SECS / 3600;
/** Shortest order the forms accept: a buyer needs time to open the link and take it. */
const MIN_MINUTES = 10;
/** Keeps a full-length order inside the program's limit when the wall clock runs ahead of the chain. */
const EXPIRY_MARGIN_SECS = 120;

export type Field<T> = { ok: true; value: T } | { ok: false; error: string | null };

export function field<T>(text: string, parse: (t: string) => T): Field<T> {
  if (text.trim() === "") return { ok: false, error: null };
  try {
    return { ok: true, value: parse(text) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "invalid" };
  }
}

export function parseDiscount(text: string): number {
  const t = text.trim();
  if (/^0*(\.0*)?$/.test(t)) return 0;
  const bps = Number(parseUnits(t, 2));
  if (bps > MAX_DISCOUNT_BPS) throw new AmountError(`at most ${formatBps(MAX_DISCOUNT_BPS)}`);
  return bps;
}

/** Hours as a plain decimal ("24", "1.5", ".5"): no hex, exponents or signs. At least 10 minutes, at most 7 days. */
export function parseHours(text: string): number {
  const t = text.trim();
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(t)) throw new AmountError("enter a number of hours");
  const n = Number(t);
  if (n * 60 < MIN_MINUTES) throw new AmountError(`at least ${MIN_MINUTES} minutes (0.17 hours)`);
  if (n > MAX_HOURS) throw new AmountError(`at most ${MAX_HOURS} hours (7 days)`);
  return n;
}

/** The all-zero key: nobody can sign as it, so naming it would lock the order. */
const ZERO_ADDRESS = "11111111111111111111111111111111";

export function parseWallet(text: string): string {
  const t = text.trim();
  if (!isBase58Pubkey(t)) throw new AmountError("not a Solana address");
  if (t === ZERO_ADDRESS) throw new AmountError("that address can never sign");
  return t;
}

/** Unix expiry for an order open this many hours, kept inside the program's 7-day limit. */
export function expiryFromNow(hours: number): bigint {
  const secs = Math.min(Math.round(hours * 3600), MAX_DEAL_DURATION_SECS - EXPIRY_MARGIN_SECS);
  return BigInt(Math.floor(Date.now() / 1000) + secs);
}
