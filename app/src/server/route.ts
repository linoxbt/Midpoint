import "server-only";

/**
 * The wrapper every API route handler runs in: whatever is thrown (a bad
 * body, a missing environment variable, a store that is down) becomes a JSON
 * error from errorResult, and headers the route must always carry (the CORS
 * headers of the Blink routes) are added to every response, errors included.
 */
import { errorResult, jsonResponse, type ServiceResult } from "./http";

export async function handleRoute(
  run: () => Promise<ServiceResult>,
  opts: { headers?: () => Record<string, string>; mapError?: (result: ServiceResult) => ServiceResult } = {},
): Promise<Response> {
  let result: ServiceResult;
  try {
    result = await run();
  } catch (error) {
    result = errorResult(error);
    if (opts.mapError) result = opts.mapError(result);
  }
  let always: Record<string, string> = {};
  try {
    always = opts.headers?.() ?? {};
  } catch {
    // Headers must never turn an answer into a crash.
  }
  return jsonResponse({ ...result, headers: { ...always, ...result.headers } });
}
