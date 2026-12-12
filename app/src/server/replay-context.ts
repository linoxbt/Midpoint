import "server-only";

/**
 * Wiring for the replay route, kept apart from context.ts on purpose: the
 * replay path must have no access to the signing key (spec S13). This module
 * reads only the Upstash variables, never the server environment as a whole,
 * and imports nothing that can sign. test/replay.test.ts walks its imports.
 */
import { PUMP_REPLAY } from "@midpoint/core/pump-replay";

import { memoryRateLimiter, type RateLimiter, upstashRateLimiter, upstashRedis } from "./limits";
import { REPLAY_PER_IP_PER_MINUTE, type ReplayDeps } from "./services/replay";

let limiter: RateLimiter | undefined;

function replayLimiter(): RateLimiter {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  limiter ??=
    url && token
      ? upstashRateLimiter(upstashRedis(url, token, true), "replay", REPLAY_PER_IP_PER_MINUTE, 60)
      : memoryRateLimiter(REPLAY_PER_IP_PER_MINUTE, 60_000);
  return limiter;
}

export function replayDeps(): ReplayDeps {
  return { recordings: [PUMP_REPLAY], limiter: replayLimiter() };
}
