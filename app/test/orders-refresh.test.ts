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
