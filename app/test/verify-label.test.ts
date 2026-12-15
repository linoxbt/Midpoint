import { describe, expect, it } from "vitest";

import { SIMULATED_SOURCES_NOTICE, simulatedSourcesNotice, verdictSummary } from "@/lib/verify";

describe("simulatedSourcesNotice", () => {
  it("labels fixture-mode responses as simulated, from the server's flag or else the record's mode", () => {
    expect(simulatedSourcesNotice({ simulated: true }, { mode: "live" })).toBe(SIMULATED_SOURCES_NOTICE);
    expect(simulatedSourcesNotice({}, { mode: "fixture" })).toBe(SIMULATED_SOURCES_NOTICE);
    expect(simulatedSourcesNotice(null, { mode: "fixture" })).toBe(SIMULATED_SOURCES_NOTICE);
    expect(SIMULATED_SOURCES_NOTICE).toMatch(/^SIMULATED: recorded mainnet BONK responses .*with the token address rewritten$/);
  });

  it("says nothing for live responses", () => {
    expect(simulatedSourcesNotice({ simulated: false }, { mode: "fixture" })).toBeNull();
    expect(simulatedSourcesNotice(null, { mode: "live" })).toBeNull();
    expect(simulatedSourcesNotice(null, null)).toBeNull();
  });

  it("keeps the server's notice, without repeating the label", () => {
    expect(simulatedSourcesNotice({ simulated: true, notice: "Devnet only." }, null)).toBe(`${SIMULATED_SOURCES_NOTICE}. Devnet only`);
    expect(simulatedSourcesNotice({ simulated: true, notice: `${SIMULATED_SOURCES_NOTICE}.` }, null)).toBe(SIMULATED_SOURCES_NOTICE);
    const named = `${SIMULATED_SOURCES_NOTICE} (DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 replaced by 3ThRppHRsH6w3KJpPZQqUtwhaffPHhN23zP3AsYWwGXe)`;
    expect(simulatedSourcesNotice({ simulated: true, notice: named }, null)).toBe(named);
  });
});

describe("verdictSummary", () => {
  const step = (status: "pass" | "fail" | "skipped") => ({ id: "x", label: "x", status, detail: "" }) as never;

  it("names the passed checks by number even when a skipped one sits in the middle", () => {
    const steps = [step("pass"), step("pass"), step("pass"), step("pass"), step("pass"), step("pass"), step("skipped"), step("pass")];
    expect(verdictSummary({ verdict: "partial", steps }).text).toBe(
      "Partially verified: checks 1, 2, 3, 4, 5, 6 and 8 passed; check 7 could not run, so the price evidence is not fully verified.",
    );
  });

  it("counts all eight checks when everything passed", () => {
    expect(verdictSummary({ verdict: "verified", steps: Array.from({ length: 8 }, () => step("pass")) }).text).toBe("All eight checks passed.");
  });
});
