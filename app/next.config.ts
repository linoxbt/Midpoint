import type { NextConfig } from "next";

// On Render, default the browser's app URL to the service's own URL, which
// Render provides to the build. An explicit NEXT_PUBLIC_APP_URL wins.
const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL;

const isDev = process.env.NODE_ENV === "development";

/**
 * Content Security Policy. Scripts allow 'unsafe-inline' because the app is
 * prerendered (cacheComponents): nonces would force every page to render per
 * request. Everything else is narrow: no framing (clickjacking on a page that
 * asks a wallet to sign), no plugins, no foreign forms or base URLs. Wallet
 * icons are data: URIs; RPC and its websockets may be any https/wss endpoint
 * (NEXT_PUBLIC_RPC_URL is configurable). Dev mode adds 'unsafe-eval' for
 * React's debugging tools and ws: for hot reload.
 */
/** The browser RPC's origin and its websocket twin, so a local validator over http works too. */
function rpcOrigins(): string {
  try {
    const url = new URL(process.env.NEXT_PUBLIC_RPC_URL ?? "");
    if (url.protocol !== "http:") return "";
    return ` ${url.origin} ${url.origin.replace(/^http:/, "ws:").replace(/:(\d+)$/, (_m, port: string) => `:${Number(port) + 1}`)}`;
  } catch {
    return "";
  }
}

const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  // ws://localhost:* is the Solana Mobile Wallet Adapter: on Android the page talks
  // to the wallet app over a local WebSocket, so production needs it too.
  `connect-src 'self' https: wss: ws://localhost:*${rpcOrigins()}${isDev ? " ws: http://localhost:* http://127.0.0.1:*" : ""}`,
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/** On every response, pages and API routes alike. Route handlers add their own CORS headers (Blinks). */
const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Browsers ignore HSTS over plain http, so local `next start` is unaffected.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
];

const nextConfig: NextConfig = {
  env: appUrl ? { NEXT_PUBLIC_APP_URL: appUrl } : {},
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // The seller page moved into the app; keep old links working.
  async redirects() {
    return [{ source: "/new", destination: "/app/sell", permanent: true }];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
