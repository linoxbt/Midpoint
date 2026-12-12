/**
 * Turns a failed transaction into the program's error name and message, from
 * the committed IDL. Wallets surface failures as messages or simulation logs
 * containing "custom program error: 0x...".
 */
import idl from "@midpoint/core/idl";

const ERRORS = new Map<number, { name: string; msg: string }>(
  (idl as { errors: { code: number; name: string; msg: string }[] }).errors.map((e) => [e.code, { name: e.name, msg: e.msg }]),
);

export interface ProgramFailure {
  code: number;
  name: string;
  message: string;
}

export function programErrorFromCode(code: number): ProgramFailure | null {
  const e = ERRORS.get(code);
  return e ? { code, name: e.name, message: e.msg } : null;
}

/** Finds the first Midpoint error in an error message or logs. */
export function findProgramError(...texts: readonly (string | readonly string[] | null | undefined)[]): ProgramFailure | null {
  for (const t of texts.flat()) {
    if (!t) continue;
    for (const m of t.matchAll(/custom program error: 0x([0-9a-f]+)/gi)) {
      const hit = programErrorFromCode(parseInt(m[1]!, 16));
      if (hit) return hit;
    }
    const anchor = /Error Code: (\w+)\. Error Number: (\d+)/.exec(t);
    if (anchor) {
      const hit = programErrorFromCode(Number(anchor[2]));
      if (hit) return hit;
    }
  }
  return null;
}

/** A short sentence for a failed send, never a raw stack. */
export function describeFailure(error: unknown, logs?: readonly string[] | null): string {
  const message = error instanceof Error ? error.message : String(error);
  const program = findProgramError(message, logs ?? null);
  if (program) return `${program.message} (${program.name}).`;
  if (/user rejected|rejected the request|declined/i.test(message)) return "You declined the transaction in your wallet.";
  if (/insufficient (funds|lamports)|0x1\b/i.test(message)) return "Not enough SOL for fees, or not enough tokens in the paying account.";
  if (/blockhash not found|expired/i.test(message)) return "The transaction expired before it landed. Try again.";
  return message.length > 200 ? `${message.slice(0, 200)}…` : message;
}
