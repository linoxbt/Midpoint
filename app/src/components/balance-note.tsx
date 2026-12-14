"use client";

/** Said when a balance could not be read: the form still works, the wallet or program refuses if funds are short. */
export function UnknownBalance({ retry }: { retry: () => void }) {
  return (
    <>
      Could not read your balance.{" "}
      <button type="button" onClick={retry} className="underline underline-offset-2 hover:text-ink">
        Try again
      </button>
    </>
  );
}
