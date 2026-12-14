/**
 * Structured logs: one JSON object per line on stdout/stderr, which Render and
 * Vercel keep and search. Never secrets and never raw upstream bodies: guard
 * decisions carry ids, the decision, the failed guards, latency and the
 * digest; errors carry their name, code and message (every error this app
 * builds keeps keys and URLs out of its message), plus a hash of an upstream
 * body when one was malformed.
 *
 * Framework-free and without `server-only`: instrumentation.ts imports it
 * for both the Node and the Edge runtime, outside the React server layer.
 * It holds nothing secret.
 */

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;
type Sink = (level: LogLevel, line: string) => void;

const defaultSink: Sink = (level, line) => {
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
};
let sink: Sink = defaultSink;

/** For tests: capture log lines; call with no argument to restore stdout. */
export function setLogSink(next?: Sink): void {
  sink = next ?? defaultSink;
}

function serialise(value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

/** Writes one JSON line: {"ts", "level", "event", ...fields}. */
export function logEvent(level: LogLevel, event: string, fields: LogFields = {}): void {
  let line: string;
  try {
    line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }, (_k, v: unknown) => serialise(v));
  } catch {
    line = JSON.stringify({ ts: new Date().toISOString(), level, event, note: "fields were not serialisable" });
  }
  sink(level, line);
}

/** The loggable shape of an error: name, code, message, and the same for its cause. */
export function describeError(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error: String(error).slice(0, 500) };
  const e = error as Error & { code?: unknown; status?: unknown; bodySha256?: unknown };
  const out: LogFields = { errorName: e.name, message: e.message.slice(0, 500) };
  if (typeof e.code === "string") out.code = e.code;
  if (typeof e.status === "number") out.status = e.status;
  if (typeof e.bodySha256 === "string") out.bodySha256 = e.bodySha256;
  if (e.cause instanceof Error) {
    const c = e.cause as Error & { code?: unknown };
    out.cause = { name: c.name, message: c.message.slice(0, 300), ...(typeof c.code === "string" ? { code: c.code } : {}) };
  }
  return out;
}

/** The default error logger of every service: one JSON line per failure. */
export function logServerError(error: unknown, fields: LogFields = {}): void {
  logEvent("error", "server_error", { ...fields, ...describeError(error) });
}
