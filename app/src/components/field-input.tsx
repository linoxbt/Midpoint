import type { ReactNode } from "react";

/** A labelled text input with its hint or error, as the order forms use it. */
export function Input({
  id,
  label,
  value,
  onChange,
  error,
  hint,
  mono = false,
  inputMode,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  error: string | null;
  hint?: ReactNode;
  mono?: boolean;
  inputMode?: "decimal";
}) {
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode={inputMode}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={`mt-1.5 w-full rounded-md border bg-surface px-3 py-2 text-sm tabular-nums ${mono ? "font-mono" : ""} ${error ? "border-fail" : "border-rule"}`}
      />
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-xs text-fail">
          {error[0]!.toUpperCase() + error.slice(1)}.
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="mt-1 text-xs leading-relaxed text-slate">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
