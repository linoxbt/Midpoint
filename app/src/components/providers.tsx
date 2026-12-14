"use client";

import type { WalletError } from "@solana/wallet-adapter-base";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";

import { ConfigError, type PublicConfig, publicConfig } from "@/lib/public-config";

const ConfigContext = createContext<PublicConfig | null>(null);

/** The public config, or null when the deployment is missing it (pages say so). */
export function usePublicConfig(): PublicConfig | null {
  return useContext(ConfigContext);
}

function readConfig(): PublicConfig | null {
  try {
    return publicConfig();
  } catch (e) {
    if (e instanceof ConfigError) return null;
    throw e;
  }
}

/**
 * Wallet Standard wallets (Phantom, Solflare, Backpack) register themselves,
 * so no adapters are listed. The browser uses the public RPC only.
 */
export function Providers({ children }: { children: ReactNode }) {
  const config = useMemo(() => readConfig(), []);
  const [walletError, setWalletError] = useState<string | null>(null);
  const dismiss = useCallback(() => setWalletError(null), []);
  // Connect errors (rejected, locked, not installed) are shown, not swallowed. Send and sign
  // errors are left to the page that asked, which explains them next to its button.
  const onError = useCallback((e: WalletError) => {
    if (/^Wallet(Send|Sign)/.test(e.name)) return;
    setWalletError(
      e.message ? `${e.message[0]!.toUpperCase()}${e.message.slice(1).replace(/\.$/, "")}.` : `${e.name.replace(/Error$/, "")}.`,
    );
  }, []);
  if (!config) return <ConfigContext.Provider value={null}>{children}</ConfigContext.Provider>;
  return (
    <ConfigContext.Provider value={config}>
      <ConnectionProvider endpoint={config.rpcUrl} config={{ commitment: "confirmed" }}>
        <WalletProvider wallets={[]} autoConnect onError={onError}>
          {children}
          {walletError ? <WalletErrorNotice message={walletError} onDismiss={dismiss} /> : null}
        </WalletProvider>
      </ConnectionProvider>
    </ConfigContext.Provider>
  );
}

function WalletErrorNotice({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDismiss, 10_000);
    return () => clearTimeout(t);
  }, [message, onDismiss]);
  return (
    <div
      role="alert"
      className="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-md items-start gap-3 rounded-2xl border border-fail/30 bg-surface px-4 py-3 text-sm shadow-[var(--shadow-soft)]"
    >
      <p className="flex-1">
        <span className="font-medium text-fail">Wallet: </span>
        {message}
      </p>
      <button type="button" onClick={onDismiss} className="text-slate underline underline-offset-2 hover:text-ink">
        Dismiss
      </button>
    </div>
  );
}
