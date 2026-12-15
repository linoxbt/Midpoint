import { describe, expect, it } from "vitest";

import * as core from "@midpoint/core/fixture-market";

import { FIXTURE_LABEL, FIXTURE_NOTICE } from "@/lib/fixture-text";

describe("fixture labels in the browser bundle", () => {
  it("say exactly what @midpoint/core says", () => {
    expect(FIXTURE_LABEL).toBe(core.FIXTURE_LABEL);
    expect(FIXTURE_NOTICE).toBe(core.FIXTURE_NOTICE);
  });
});
