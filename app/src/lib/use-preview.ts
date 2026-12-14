"use client";

import { useCallback, useEffect, useState } from "react";

import { fetchPreview, type PreviewBody } from "./api";

/** How often an open deal or buy-request page re-runs the price check while it is on screen. */
export const PREVIEW_REFRESH_MS = 30_000;

export interface LivePreview {
  /** The latest successful check for this mint; kept while a refresh is in flight or fails. */
  body: PreviewBody | null;
  /** Set when there is no successful check to show. */
  error: string | null;
  /** Re-runs the check now (e.g. right before asking for a signed price). */
  refresh: () => void;
}

/**
 * The price check preview for `mint`. With `live`, it is refreshed every 30
 * seconds while the page is visible and again when it becomes visible;
 * otherwise it is fetched once (a finished order still shows the symbol).
 */
export function useLivePreview(mint: string | null, live = true): LivePreview {
  const [state, setState] = useState<{ mint: string; body: PreviewBody | null; error: string | null } | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!mint) return;
    const ctrl = new AbortController();
    void fetchPreview(mint, ctrl.signal).then((r) => {
      if (ctrl.signal.aborted) return;
      setState((prev) => {
        const kept = prev?.mint === mint ? prev.body : null;
        return r.ok ? { mint, body: r.body, error: null } : { mint, body: kept, error: kept ? null : r.error.message };
      });
    });
    return () => ctrl.abort();
  }, [mint, tick]);

  useEffect(() => {
    if (!mint || !live) return;
    let last = Date.now();
    const id = setInterval(() => {
      if (document.visibilityState === "visible" && Date.now() - last >= PREVIEW_REFRESH_MS) {
        last = Date.now();
        refresh();
      }
    }, 5_000);
    const onVisible = () => {
      if (document.visibilityState === "visible" && Date.now() - last >= PREVIEW_REFRESH_MS) {
        last = Date.now();
        refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [mint, live, refresh]);

  const current = state && state.mint === mint ? state : null;
  return { body: current?.body ?? null, error: current?.error ?? null, refresh };
}
