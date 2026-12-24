// Calm Timeline display switch (vs.timeline.calm). Same pattern as src/skin.ts + src/useSkin.ts:
// default ON in the new look; only an explicit "off" brings back the previous Timeline view.
import { useSyncExternalStore } from "react";

export const CALM_TIMELINE_KEY = "vs.timeline.calm";
export const CALM_TIMELINE_ON = "on";
export const CALM_TIMELINE_OFF = "off";
export const CALM_TIMELINE_EVENT = "vs:timeline-calm-changed";

let unsaved: boolean | null = null;

export function readCalmTimeline(): boolean {
  if (unsaved !== null) return unsaved;
  let saved: string | null = null;
  try { saved = localStorage.getItem(CALM_TIMELINE_KEY); } catch { /* unreadable counts as unset */ }
  if (saved === CALM_TIMELINE_ON) return true;
  if (saved === CALM_TIMELINE_OFF) return false;
  return true;
}

export function writeCalmTimeline(on: boolean): void {
  try {
    localStorage.setItem(CALM_TIMELINE_KEY, on ? CALM_TIMELINE_ON : CALM_TIMELINE_OFF);
    unsaved = null;
  } catch {
    unsaved = on;
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(CALM_TIMELINE_EVENT));
  }
}

function subscribeCalmTimeline(notify: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === CALM_TIMELINE_KEY || event.key === null) {
      unsaved = null;
      notify();
    }
  };
  window.addEventListener(CALM_TIMELINE_EVENT, notify);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CALM_TIMELINE_EVENT, notify);
    window.removeEventListener("storage", onStorage);
  };
}

export const useCalmTimeline = (): boolean => useSyncExternalStore(subscribeCalmTimeline, readCalmTimeline, () => true);
