import { afterEach, describe, expect, it, vi } from "vitest";

import { apiUrl } from "@/lib/api-url";

describe("apiUrl", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps /api paths on the same origin when no API host is set", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    expect(apiUrl("/api/deals?scope=open")).toBe("/api/deals?scope=open");
  });

  it("sends /api paths to the API host, and nothing else", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com/");
    expect(apiUrl("/api/attest")).toBe("https://api.example.com/api/attest");
    expect(apiUrl("/d/abc")).toBe("/d/abc");
  });
});
