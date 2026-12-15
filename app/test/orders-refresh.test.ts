import { describe, expect, it, vi } from "vitest";

// A one-render React: enough to call the hook as a function and see which state it sets.
const sets: { index: number; value: unknown }[] = [];
vi.mock("react", () => {
  let index = 0;
  return {
    useState: (init: unknown) => {
      const i = index++;
      return [init, (value: unknown) => sets.push({ index: i, value })];
    },
    useEffect: (fn: () => void) => fn(),
    useCallback: (fn: unknown) => fn,
  };
});

const { useOrders, DEALS_ONLY } = await import("@/lib/deals");

describe("useOrders", () => {
  it("does not mark a refresh in flight when there is nothing to load", () => {
    const state = useOrders(null, DEALS_ONLY);
    state.refresh();
    // useState order in the hook: result, tick, refreshing.
    expect(sets.filter((s) => s.index === 2 && s.value === true)).toEqual([]);
    expect(state.refreshing).toBe(false);
  });
});

describe("fetchOrdersPatiently", () => {
  const busy = { ok: false as const, status: 503, error: { code: "ListBusy", message: "busy" } };
  const list = { ok: true as const, status: 200, body: { rows: [], truncated: false } };

  it("asks again while the index is busy, then shows the answer", async () => {
    const { fetchOrdersPatiently } = await import("@/lib/deals");
    const answers = [busy, list];
    const fetcher = vi.fn(async () => answers.shift()!);
    const waits: number[] = [];
    const r = await fetchOrdersPatiently(DEALS_ONLY, {} as never, () => true, fetcher, async (ms) => void waits.push(ms));
    expect(r).toBe(list);
    expect(waits).toEqual([2000]);
  });

  it("gives the busy error back after two retries, for the list's retry button", async () => {
    const { fetchOrdersPatiently } = await import("@/lib/deals");
    const fetcher = vi.fn(async () => busy);
    const r = await fetchOrdersPatiently(DEALS_ONLY, {} as never, () => true, fetcher, async () => {});
    expect(r).toBe(busy);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
