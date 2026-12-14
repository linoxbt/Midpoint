/**
 * Token metadata is set by whoever created the mint, so a token can call
 * itself "USDC". The pages show the mint next to the symbol and warn when a
 * well-known symbol sits on a mint that is not the real one.
 */
const KNOWN: Record<string, string[]> = {
  // Mainnet USDC, plus the cluster's own USDC mint (devnet) passed in below.
  USDC: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
  USDT: ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"],
  SOL: ["So11111111111111111111111111111111111111112"],
  WSOL: ["So11111111111111111111111111111111111111112"],
};

/** A warning when `symbol` claims a well-known token that `mint` is not; null otherwise. */
export function impostorWarning(symbol: string | null, mint: string, usdcMint: string): string | null {
  if (!symbol) return null;
  const s = symbol.trim().replace(/^\$/, "").toUpperCase();
  const real = KNOWN[s];
  if (!real) return null;
  const allowed = s === "USDC" ? [...real, usdcMint] : real;
  if (allowed.includes(mint)) return null;
  return `This token calls itself ${s}, but it is not the real ${s}: its mint is ${mint}. Anyone can give a token any name.`;
}
