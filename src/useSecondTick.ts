import { useSyncExternalStore } from "react";

/** ONE shared 1s tick for live elapsed clocks (idea-3139 S1). The interval exists only while something subscribes. */
export const SECOND_TICK_MS = 1_000;

let current = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

export function subscribeSecond(cb: () => void): () => void {
  if (listeners.size === 0) {
    current = Date.now();
    timer = setInterval(() => {
      current = Date.now();
      for (const l of [...listeners]) l();
    }, SECOND_TICK_MS);
  }
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

export const secondTickValue = (): number => current;

export const useSecondTick = (): number => useSyncExternalStore(subscribeSecond, secondTickValue, secondTickValue);
