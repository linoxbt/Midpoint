"use client";

import type { ReactNode } from "react";

import { extensionName } from "@midpoint/core/solana";

import type { PreviewBody } from "@/lib/api";

import { Address } from "./address";
import { usePublicConfig } from "./providers";

/** "MetadataPointer" -> "Metadata pointer". */
function extensionLabel(type: number): string {
  const name = extensionName(type).replace(/([a-z])([A-Z0-9])/g, "$1 $2");
  return name[0] + name.slice(1).toLowerCase();
}

/** What the program's token rules say about a mint: accepted or refused, and why. */
export function TokenCheck({ body, refusal }: { body: PreviewBody; /** Replaces the rule's own message, e.g. for a mint not on this cluster. */ refusal?: string | null }) {
  const cfg = usePublicConfig();
  const t = body.token;
  // A mint that was never read (not found, wrong owner) has no program or decimals: say so instead of "None".
  const read = t.program !== null && t.decimals !== null;
  const notRead = "Not read";
  const rows: [string, ReactNode][] = [
    [
      "Name",
      t.name ? `${t.name}${t.symbol ? ` (${t.symbol})` : ""}` : cfg?.cluster === "devnet" ? "Not shown on devnet" : "No name on record",
    ],
    ["Program", t.program === "token-2022" ? "Token-2022" : t.program === "spl-token" ? "SPL Token" : notRead],
    ["Decimals", t.decimals ?? notRead],
    ["Mint authority", !read ? notRead : t.mintAuthority ? <Address key="m" value={t.mintAuthority} /> : "None"],
    ["Freeze authority", !read ? notRead : t.freezeAuthority ? <Address key="f" value={t.freezeAuthority} /> : "None"],
    ["Extensions", !read ? notRead : t.extensions.length ? t.extensions.map(extensionLabel).join(", ") : "None"],
  ];
  return (
    <section aria-labelledby="token-check-h" className="card px-6 py-5">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 id="token-check-h" className="font-semibold">
          Token check
        </h2>
        <span className={`text-sm font-medium ${t.rulesOk ? "text-pass" : "text-fail"}`}>{t.rulesOk ? "Accepted" : "Refused"}</span>
        <span className="ml-auto text-xs text-slate">
          <Address value={t.mint} />
        </span>
      </div>
      {!t.rulesOk && refusal ? (
        <p className="mt-2 text-sm text-fail">{refusal}</p>
      ) : !t.rulesOk && t.rulesMessage ? (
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
