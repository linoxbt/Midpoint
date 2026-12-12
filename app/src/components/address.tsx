"use client";

import { useState } from "react";

import { explorerUrl } from "@/lib/public-config";

import { usePublicConfig } from "./providers";

export function shorten(value: string, chars = 4): string {
  return value.length <= chars * 2 + 1 ? value : `${value.slice(0, chars)}…${value.slice(-chars)}`;
}

/** A shortened address or signature, linked to the explorer, with the full value on hover. */
export function Address({ value, kind = "address", full = false }: { value: string; kind?: "address" | "tx"; full?: boolean }) {
  const cfg = usePublicConfig();
  const text = full ? value : shorten(value);
  if (!cfg) return <span className="font-mono text-[0.92em] break-all">{text}</span>;
  return (
    <a
      href={explorerUrl(cfg, kind, value)}
      target="_blank"
      rel="noopener noreferrer"
      title={value}
      className="font-mono text-[0.92em] break-all underline decoration-rule-strong underline-offset-2 hover:decoration-ink"
    >
      {text}
    </a>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="rounded-md border border-rule px-2.5 py-1 text-sm whitespace-nowrap hover:border-rule-strong"
    >
      {copied ? "Copied" : label}
    </button>
  );
}
