/**
 * The fixture-mode labels from @midpoint/core/fixture-market, for client
 * components. That module carries the whole recorded market (and runs a
 * hash over it on load), so the browser bundle keeps only these sentences;
 * test/fixture-text.test.ts fails the moment they drift from core.
 */

/** core FIXTURE_LABEL: shown next to every simulated price check. */
export const FIXTURE_LABEL =
  "SIMULATED TEST DATA: devnet prices come from a recorded mainnet BONK market (2026-12-12), not from this token.";

/** core FIXTURE_NOTICE: what the raw responses are in fixture mode. */
export const FIXTURE_NOTICE = "SIMULATED: recorded mainnet BONK responses (12 Dec 2026) with the token address rewritten";
