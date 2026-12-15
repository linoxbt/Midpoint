import { describe, expect, it } from "vitest";

import { SIMULATED_SOURCES_NOTICE, simulatedSourcesNotice } from "@/lib/verify";

describe("simulatedSourcesNotice", () => {
  it("labels fixture-mode responses as simulated, from the server's flag or else the record's mode", () => {
    expect(simulatedSourcesNotice({ simulated: true }, { mode: "live" })).toBe(SIMULATED_SOURCES_NOTICE);
    expect(simulatedSourcesNotice({}, { mode: "fixture" })).toBe(SIMULATED_SOURCES_NOTICE);
    expect(simulatedSourcesNotice(null, { mode: "fixture" })).toBe(SIMULATED_SOURCES_NOTICE);
    expect(SIMULATED_SOURCES_NOTICE).toBe("SIMULATED: recorded mainnet BONK responses with the token address rewritten");
  });

  it("says nothing for live responses", () => {
    expect(simulatedSourcesNotice({ simulated: false }, { mode: "fixture" })).toBeNull();
    expect(simulatedSourcesNotice(null, { mode: "live" })).toBeNull();
    expect(simulatedSourcesNotice(null, null)).toBeNull();
  });

  it("keeps the server's notice, without repeating the label", () => {
    expect(simulatedSourcesNotice({ simulated: true, notice: "Devnet only." }, null)).toBe(`${SIMULATED_SOURCES_NOTICE}. Devnet only`);
    expect(simulatedSourcesNotice({ simulated: true, notice: `${SIMULATED_SOURCES_NOTICE}.` }, null)).toBe(SIMULATED_SOURCES_NOTICE);
  });
});
