/**
 * Runs once when a server instance starts. The checks live in a Node-only
 * module so nothing Node-specific reaches the Edge bundle.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { enforceStartupChecks } = await import("./server/startup");
  await enforceStartupChecks();
}
