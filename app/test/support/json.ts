import type { ServiceResult } from "@/server/http";

/**
 * A response body for assertions. Tests read deep fields freely; the
 * services' exact shapes are asserted by value, so a loose type is enough here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Body = Record<string, any>;

export function bodyOf(res: ServiceResult): Body {
  return res.body as Body;
}
