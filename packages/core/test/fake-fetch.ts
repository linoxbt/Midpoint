import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { FetchLike } from "../src/http";

export function recorded(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/recorded/${name}`, import.meta.url)), "utf8");
}

export interface FakeCall {
  url: string;
  headers: Record<string, string>;
}

/**
 * A fetch that answers from a route table: the first route whose key is a
 * substring of the URL wins. Unknown URLs get a 404. Records every call.
 */
export function fakeFetch(routes: Record<string, string | { status: number; body: string }>): FetchLike & {
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  const fn = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    const key = Object.keys(routes).find((k) => url.includes(k));
    const route = key === undefined ? { status: 404, body: "{}" } : routes[key];
    const res = typeof route === "string" ? { status: 200, body: route } : route!;
    return { status: res.status, text: async () => res.body };
  }) as unknown as FetchLike & { calls: FakeCall[] };
  fn.calls = calls;
  return fn;
}
