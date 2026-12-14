"use client";

import { useSyncExternalStore } from "react";

/** Unix seconds from one shared one-second timer; 0 during server rendering. */
let current = 0;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function tick() {
  current = Math.floor(Date.now() / 1000);
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === null) {
    tick();
    timer = setInterval(tick, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * The current unix time rounded down to `step` seconds. A component only
 * re-renders when the rounded value changes, so a list that shows minutes
 * passes 60 and renders once a minute.
 */
export function useNow(step = 1): number {
  return useSyncExternalStore(
    subscribe,
    () => current - (current % step),
    () => 0,
  );
}

/** Whether `at` (unix seconds) has passed; re-renders only when that flips. Null during server rendering. */
export function usePassed(at: bigint | number): boolean | null {
  return useSyncExternalStore(
    subscribe,
    () => (current === 0 ? null : BigInt(current) >= BigInt(at)),
    () => null,
  );
}
