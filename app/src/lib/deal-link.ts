import { isBase58Pubkey } from "@midpoint/core/base58";

const CANDIDATE = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

/**
 * The deal or buy-request address in whatever someone was sent: the bare
 * address, a deal link (/d/{deal}), a request link (/b/{bid}), an Actions URL
 * (/api/actions/deal/{deal}) or a dial.to Blink link. Null when nothing in it
 * is an account address. The page at /d/ tells deals and requests apart.
 */
export function dealAddressFrom(input: string): string | null {
  let text = input.trim();
  if (!text) return null;
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not URI-encoded; read it as typed.
  }
  const marked = /\/(?:d|b|api\/actions\/deal)\/([1-9A-HJ-NP-Za-km-z]{32,44})(?![1-9A-HJ-NP-Za-km-z])/.exec(text);
  if (marked && isBase58Pubkey(marked[1]!)) return marked[1]!;
  const found = (text.match(CANDIDATE) ?? []).filter(isBase58Pubkey);
  return found.length === 1 ? found[0]! : null;
}
