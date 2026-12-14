/** Small formatting helpers the deal and buy-request pages share. */

/** Unix seconds as "2026-12-14 09:30 UTC". */
export function utc(secs: bigint | number): string {
  return new Date(Number(secs) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** Seconds left as "2d 3h left", "4h 5m left", "5m 9s left" or "expired". */
export function remaining(secs: number): string {
  if (secs <= 0) return "expired";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h left` : h > 0 ? `${h}h ${m}m left` : `${m}m ${secs % 60}s left`;
}

/** A u128 price scaled by 1e18 as a plain decimal string. */
export function decimalE18(v: bigint): string {
  const s = v.toString().padStart(19, "0");
  return `${s.slice(0, -18)}.${s.slice(-18)}`;
}

export function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}
