import "server-only";

import { parseServerEnv, type ServerEnv } from "./env-schema";

let cached: ServerEnv | undefined;

/**
 * Validated server environment, parsed once per server instance.
 * Throws EnvError (naming variables, never values) when anything is invalid.
 */
export function getServerEnv(): ServerEnv {
  cached ??= parseServerEnv(process.env);
  return cached;
}

export type { ServerEnv } from "./env-schema";
