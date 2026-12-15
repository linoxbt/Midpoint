import type { NextConfig } from "next";

// Default the browser's app URL to the host's own public URL, which Render,
// Netlify (URL) and Railway provide to the build. An explicit
// NEXT_PUBLIC_APP_URL wins.
const appUrl =
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  (process.env.NETLIFY === "true" ? process.env.URL : undefined) ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : undefined);

/**
 * Split hosting: the pages on one host, the API on another.
 * - On the pages host, NEXT_PUBLIC_API_URL is the API's origin. The browser
 *   calls it directly (lib/api-url.ts); any /api request that still reaches
 *   the pages host is proxied there.
 * - On the API host, FRONTEND_ORIGIN is the pages' origin, allowed by CORS.
 *   The Blink routes keep their own wildcard CORS headers.
 */
const apiOrigin = (process.env.NEXT_PUBLIC_API_URL ?? "").trim().replace(/\/+$/, "");
const frontendOrigin = (process.env.FRONTEND_ORIGIN ?? "").trim().replace(/\/+$/, "");
const corsHeaders = [
  { key: "Access-Control-Allow-Origin", value: frontendOrigin },
  { key: "Access-Control-Allow-Methods", value: "GET, POST, OPTIONS" },
  { key: "Access-Control-Allow-Headers", value: "Content-Type" },
  { key: "Access-Control-Max-Age", value: "600" },
  { key: "Vary", value: "Origin" },
];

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
  // MIDPOINT_ROLE is inlined at build time: a pages-only host (Netlify) sets it
  // for the build alone, and its functions must still skip the API's checks.
  env: {
    ...(appUrl ? { NEXT_PUBLIC_APP_URL: appUrl } : {}),
    ...(process.env.MIDPOINT_ROLE ? { MIDPOINT_ROLE: process.env.MIDPOINT_ROLE } : {}),
  },
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      ...(frontendOrigin ? [{ source: "/api/:path((?!actions/).*)", headers: corsHeaders }] : []),
    ];
  },
  async rewrites() {
    return apiOrigin
      ? { beforeFiles: [{ source: "/api/:path*", destination: `${apiOrigin}/api/:path*` }], afterFiles: [], fallback: [] }
      : [];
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
