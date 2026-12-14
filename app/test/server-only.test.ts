import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../src/server");
/** Imported by instrumentation.ts in both runtimes; holds nothing secret. */
const EXEMPT = new Set(["observe.ts"]);

function modules(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return modules(path);
    return name.endsWith(".ts") ? [path] : [];
  });
}

describe("S16: server modules cannot reach a client bundle", () => {
  it("every module under src/server imports server-only first", () => {
    const missing = modules(ROOT)
      .filter((path) => !EXEMPT.has(relative(ROOT, path)))
      .filter((path) => !readFileSync(path, "utf8").startsWith('import "server-only";'))
      .map((path) => relative(ROOT, path));
    expect(missing).toEqual([]);
  });
});
