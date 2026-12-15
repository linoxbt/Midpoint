import { describe, expect, it } from "vitest";

import type { ApiResult, PreviewBody } from "@/lib/api";
import { refreshedPreview } from "@/lib/use-preview";

const A = "3ThRppHRsH6w3KJpPZQqUtwhaffPHhN23zP3AsYWwGXe";
const B = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const ok = (mint: string, price: string): ApiResult<PreviewBody> =>
  ({ ok: true, status: 200, body: { token: { mint }, guardReport: { priceUsdE18: price } } }) as unknown as ApiResult<PreviewBody>;
const failed: ApiResult<PreviewBody> = { ok: false, status: 502, error: { code: "Upstream", message: "down" } };

describe("refreshedPreview", () => {
  it("takes the fresh check for the mint on screen", () => {
    const fresh = ok(A, "2");
    expect(refreshedPreview(ok(A, "1"), fresh, A)).toBe(fresh);
  });

  it("keeps the last good check when the refresh fails", () => {
    const current = ok(A, "1");
    expect(refreshedPreview(current, failed, A)).toBe(current);
  });

  it("never overwrites a check the person replaced meanwhile", () => {
    const other = ok(B, "9");
    expect(refreshedPreview(other, ok(A, "2"), A)).toBe(other);
    expect(refreshedPreview(null, ok(A, "2"), A)).toBeNull();
  });
});
