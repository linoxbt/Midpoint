import "server-only";

/**
 * Wiring for the replay route, kept apart from context.ts on purpose: the
 * replay path must have no access to the signing key (spec S13). This module
 * reads only the storage variables (through store.ts), never the server
 * environment as a whole, and imports nothing that can sign.
 * test/replay.test.ts walks its imports.
 */
import { PUMP_REPLAY } from "@midpoint/core/pump-replay";

import type { RateLimiter } from "./limits";
import { REPLAY_PER_IP_PER_MINUTE, type ReplayDeps } from "./services/replay";
import { getSharedStore } from "./store";

let limiter: RateLimiter | undefined;

/** On the same store as every other limit (Upstash, else Postgres, else memory). */
function replayLimiter(): RateLimiter {
  limiter ??= getSharedStore().limiter("replay", REPLAY_PER_IP_PER_MINUTE);
  return limiter;
}

export function replayDeps(): ReplayDeps {
  return { recordings: [PUMP_REPLAY], limiter: replayLimiter() };
}
