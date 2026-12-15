"use client";

import { describeFailure } from "@/lib/program-errors";
import { logsOf, signatureOf } from "@/lib/tx";

import { Address } from "./address";

/** A failed action as the page shows it: one sentence, and the transaction when one was sent. */
export interface Failure {
  message: string;
  signature: string | null;
}

export function failureOf(error: unknown): Failure {
  return { message: describeFailure(error, logsOf(error)), signature: signatureOf(error) };
}

export function messageOnly(message: string): Failure {
  return { message, signature: null };
}

/** The failure next to the button that caused it, linking the transaction so its outcome can be checked. */
export function FailureNote({ failure }: { failure: Failure }) {
  return (
    <p role="alert" className="text-sm text-fail">
      {failure.message}
      {failure.signature ? (
        <span className="text-slate">
          {" "}
          Transaction <Address value={failure.signature} kind="tx" />.
        </span>
      ) : null}
    </p>
  );
}
