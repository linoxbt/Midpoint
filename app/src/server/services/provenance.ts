import "server-only";

import { FIXTURE_RECORDING, fixtureNotice } from "@midpoint/core/fixture-market";

/**
 * Where fixture-mode source bodies come from (S4): the notice from
 * @midpoint/core (recorded mainnet BONK responses with the token address
 * rewritten, naming the rewritten mint) and the SHA-256 of the original
 * recording, so anyone can check the bodies against it.
 */
export function provenance(
  mode: string,
  mint?: string,
): { simulated: true; notice: string; recordingSha256: string } | { simulated: false } {
  return mode === "fixture" ? { simulated: true, notice: fixtureNotice(mint), recordingSha256: FIXTURE_RECORDING.sha256 } : { simulated: false };
}
