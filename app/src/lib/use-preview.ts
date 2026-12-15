"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { type ApiResult, fetchPreview, type PreviewBody } from "./api";

/** How often an open deal or buy-request page, or a form showing a price, re-runs the price check while it is on screen. */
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
 * Calls `tick` every PREVIEW_REFRESH_MS while the page is visible, and when
 * it becomes visible again after at least that long.
 */
function useWhileVisible(tick: () => void, active: boolean) {
  const latest = useRef(tick);
  useEffect(() => {
    latest.current = tick;
  });
  useEffect(() => {
    if (!active) return;
    let last = Date.now();
    const due = () => {
      if (document.visibilityState === "visible" && Date.now() - last >= PREVIEW_REFRESH_MS) {
        last = Date.now();
        latest.current();
      }
    };
    const id = setInterval(due, 5_000);
    document.addEventListener("visibilitychange", due);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", due);
    };
  }, [active]);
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

  useWhileVisible(refresh, Boolean(mint && live));

  const current = state && state.mint === mint ? state : null;
  return { body: current?.body ?? null, error: current?.error ?? null, refresh };
}

/**
 * A form's checked preview after a background refresh for `mint`: the fresh
 * result only when it succeeded and the form still shows that mint's check.
 * A failed refresh keeps the last good check, and a check the person
 * replaced meanwhile (another mint, or one in progress) is never overwritten.
 */
export function refreshedPreview(
  current: ApiResult<PreviewBody> | null,
  fresh: ApiResult<PreviewBody>,
  mint: string,
): ApiResult<PreviewBody> | null {
  if (!current?.ok || current.body.token.mint !== mint) return current;
  if (!fresh.ok || fresh.body.token.mint !== mint) return current;
  return fresh;
}

/**
 * Keeps a sell or buy form's price check current: every 30 seconds while the
 * page is visible, re-runs the check for `mint` (the mint whose check is on
 * screen) and hands the result to `apply`. Only the preview changes, so
 * nothing the person typed is reset. Pass `active` false while sending or
 * once the order exists.
 */
export function useFormPreviewRefresh(mint: string | null, active: boolean, apply: (fresh: ApiResult<PreviewBody>, mint: string) => void) {
  const inFlight = useRef<AbortController | null>(null);
  const run = useCallback(() => {
    if (!mint || inFlight.current) return;
    const ctrl = new AbortController();
    inFlight.current = ctrl;
    void fetchPreview(mint, ctrl.signal).then((r) => {
      if (inFlight.current === ctrl) inFlight.current = null;
      if (!ctrl.signal.aborted) apply(r, mint);
    });
  }, [mint, apply]);
  useEffect(
    () => () => {
      inFlight.current?.abort();
      inFlight.current = null;
    },
    [mint],
  );
  useWhileVisible(run, Boolean(mint) && active);
}
