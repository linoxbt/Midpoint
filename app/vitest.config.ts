import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // `server-only` throws unless bundled by Next for the server; tests import server modules directly.
      "server-only": fileURLToPath(new URL("./test/support/server-only.ts", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // PGlite boots a whole Postgres in WebAssembly per suite; on a loaded machine that alone can take over 10 s.
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
