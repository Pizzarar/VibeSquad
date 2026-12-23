import { useSyncExternalStore } from "react";

export const OPEN_DECIDE_EVENT = "vs:open-decide";

export type DecideTarget = {
  askId: string | null;
  seq: number;
};

let currentTarget: DecideTarget = { askId: null, seq: 0 };
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function getDecideTarget(): DecideTarget {
  return currentTarget;
}

export function clearDecideTarget(): void {
  if (currentTarget.askId === null) return;
  currentTarget = { askId: null, seq: currentTarget.seq };
  notify();
}

export function useDecideTarget(): DecideTarget {
  return useSyncExternalStore(subscribe, getDecideTarget, getDecideTarget);
}

/**
 * Open the One Decide page from anywhere in the app.
 * When `askId` is provided, the Decide page scrolls to, marks, and focuses that ask
 * (or shows a notice if it was already answered or closed).
 */
export function openDecideAt(askId?: string): void {
  const normalized = askId?.trim() || null;
  currentTarget = { askId: normalized, seq: currentTarget.seq + 1 };
  notify();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OPEN_DECIDE_EVENT, { detail: { askId: normalized } }));
  }
}
