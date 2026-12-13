import type { ReactNode } from "react";

import type { PreviewBody } from "@/lib/api";

import { Address } from "./address";

/** What the program's token rules say about a mint: accepted or refused, and why. */
export function TokenCheck({ body }: { body: PreviewBody }) {
  const t = body.token;
  const rows: [string, ReactNode][] = [
    ["Name", t.name ? `${t.name}${t.symbol ? ` (${t.symbol})` : ""}` : "Not shown on devnet"],
    ["Program", t.program === "token-2022" ? "Token-2022" : t.program === "spl-token" ? "SPL Token" : "Unknown"],
    ["Decimals", t.decimals ?? "—"],
    ["Mint authority", t.mintAuthority ? <Address key="m" value={t.mintAuthority} /> : "None"],
    ["Freeze authority", t.freezeAuthority ? <Address key="f" value={t.freezeAuthority} /> : "None"],
    ["Extensions", t.extensions.length ? t.extensions.join(", ") : "None"],
  ];
  return (
    <section aria-label="Token check" className="card px-6 py-5">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h3 className="font-semibold">Token check</h3>
        <span className={`text-sm font-medium ${t.rulesOk ? "text-pass" : "text-fail"}`}>{t.rulesOk ? "Accepted" : "Refused"}</span>
        <span className="ml-auto text-xs text-slate">
          <Address value={t.mint} />
        </span>
      </div>
      {!t.rulesOk && t.rulesMessage ? (
        <p className="mt-2 text-sm text-fail">
          {t.rulesMessage}
          {t.rulesCode ? ` (${t.rulesCode})` : ""}
        </p>
      ) : null}
      <dl className="mt-3 grid gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4">
            <dt className="text-slate">{k}</dt>
            <dd className="text-right">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
