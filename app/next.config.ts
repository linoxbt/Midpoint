import type { NextConfig } from "next";

// On Render, default the browser's app URL to the service's own URL, which
// Render provides to the build. An explicit NEXT_PUBLIC_APP_URL wins.
const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL;

const nextConfig: NextConfig = {
  env: appUrl ? { NEXT_PUBLIC_APP_URL: appUrl } : {},
  cacheComponents: true,
  partialPrefetching: true,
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
