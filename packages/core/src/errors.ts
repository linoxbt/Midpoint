/**
 * An error with a stable machine-readable code. Codes that mirror on-chain
 * failures use the program's error names (see programs/midpoint/src/errors.rs),
 * so the UI can explain a rejection the same way whichever side caught it.
 */
export class CodedError<C extends string = string> extends Error {
  readonly code: C;

  constructor(code: C, message: string) {
    super(`${code}: ${message}`);
    this.name = "CodedError";
    this.code = code;
  }
}
