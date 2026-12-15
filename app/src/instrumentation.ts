import type { Instrumentation } from "next";

import { describeError, logEvent } from "./server/observe";

/**
 * Runs once when a server instance starts. The checks live in a Node-only
 * module so nothing Node-specific reaches the Edge bundle.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Pages-only host (Netlify): the API, its keys and its database live on the
  // API host (NEXT_PUBLIC_API_URL), which runs these checks itself.
  if (process.env.MIDPOINT_ROLE === "frontend") return;
  const { enforceStartupChecks } = await import("./server/startup");
  await enforceStartupChecks();
}

/**
 * Every error Next catches (route handlers, server components, actions,
 * middleware) as one JSON line, next to the app's own structured logs. The
 * path is logged without its query string, and no headers or bodies.
 *
 * An error tracker (Sentry and the like) can be attached here: call its
 * capture function from this hook, behind its own DSN variable, so the app
 * runs unchanged without it.
 */
export const onRequestError: Instrumentation.onRequestError = (error, request, context) => {
  const digest = (error as { digest?: unknown } | null)?.digest;
  logEvent("error", "request_error", {
    method: request.method,
    path: request.path.split("?")[0],
    routePath: context.routePath,
    routeType: context.routeType,
    routerKind: context.routerKind,
    ...(typeof digest === "string" ? { digest } : {}),
    ...describeError(error),
  });
};
