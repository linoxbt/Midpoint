"use client";

import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { createContext, type ReactNode, useContext, useMemo } from "react";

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
  if (!config) return <ConfigContext.Provider value={null}>{children}</ConfigContext.Provider>;
  return (
    <ConfigContext.Provider value={config}>
      <ConnectionProvider endpoint={config.rpcUrl} config={{ commitment: "confirmed" }}>
        <WalletProvider wallets={[]} autoConnect>
          {children}
        </WalletProvider>
      </ConnectionProvider>
    </ConfigContext.Provider>
  );
}
