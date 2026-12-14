"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Order forms show a share panel once something is created. With cached
 * routes the page is hidden, not unmounted, when you navigate away, so the
 * panel would still be there on return. This gives the form a key that
 * changes when a created form is left (or "Create another" is pressed), so it
 * starts fresh; a half-filled form is kept as it was.
 */
export function useFreshForm(initialMint: string) {
  const [state, setState] = useState({ gen: 0, mint: initialMint });
  const created = useRef(false);

  const reset = useCallback((mint = "") => {
    created.current = false;
    setState((s) => ({ gen: s.gen + 1, mint }));
  }, []);
  const markCreated = useCallback(() => {
    created.current = true;
  }, []);

  // Runs when the page is hidden (navigated away) or unmounted.
  useEffect(
    () => () => {
      if (created.current) reset();
    },
    [reset],
  );

  return { key: state.gen, initialMint: state.gen === 0 ? initialMint : state.mint, markCreated, reset };
}
