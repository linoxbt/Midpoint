"use client";

import { WalletButton } from "./wallet-button";

/** Shown in place of wallet-specific content until a wallet is connected. */
export function ConnectPrompt({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="card flex flex-col items-center px-6 py-14 text-center">
      <span aria-hidden className="grid size-11 place-items-center rounded-full bg-raised text-slate">
        <svg
          viewBox="0 0 20 20"
          className="size-5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="2.5" y="5" width="15" height="11" rx="2" />
          <path d="M2.5 8.5h15M13 12.25h1.5" />
        </svg>
      </span>
      <p className="mt-4 font-medium">{title}</p>
      {children ? <p className="mt-1 max-w-sm text-sm text-slate">{children}</p> : null}
      <div className="mt-5">
        <WalletButton />
      </div>
    </div>
  );
}
