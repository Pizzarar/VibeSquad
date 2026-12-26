import { useCallback, useSyncExternalStore } from "react";

// Unsent text survives agent/team switches and reloads. The in-memory map is the source of truth
// (updated on every keystroke); localStorage writes are debounced. Subscribers are per key, so typing
// only re-renders the component that called useDraft(key).
const PREFIX = "vs.draft:";
const DEBOUNCE_MS = 300;

const mem = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();
const pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;

function persist(key: string) {
  try {
    const v = mem.get(key);
    if (v) localStorage.setItem(PREFIX + key, v);
    else localStorage.removeItem(PREFIX + key);
  } catch {
    /* storage unavailable or full: memory copy still works */
  }
}

function flush() {
  clearTimeout(timer);
  timer = undefined;
  for (const k of pending) persist(k);
  pending.clear();
}

// Settings "confirm before closing while agents run": App registers a guard; true = ask before unload.
let closeGuard: (() => boolean) | null = null;
export function setCloseGuard(fn: (() => boolean) | null): void {
  closeGuard = fn;
}

export function onBeforeUnload(e: { preventDefault: () => void; returnValue?: unknown }): boolean {
  flush();
  if (!closeGuard?.()) return false;
  e.preventDefault();
  e.returnValue = ""; // legacy browsers need returnValue set to show the prompt
  return true;
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pagehide", flush);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => document.hidden && flush());
  }
}

export function getDraft(key: string): string {
  let v = mem.get(key);
  if (v === undefined) {
    try {
      v = localStorage.getItem(PREFIX + key) ?? "";
    } catch {
      v = "";
    }
    mem.set(key, v);
  }
  return v;
}

// Durable "the owner has edited this draft" marker: a stored "" is removed from localStorage, so an
// intentionally emptied draft would otherwise look like one that was never drafted.
const TOUCHED = "vs.draft-touched:";
const touchedMem = new Set<string>();
const touchedGen = new Map<string, number>();
/** Per-key edit generation: every markDraftTouched bumps it, so a send can tell whether the owner edited since submit. */
export function draftEditGen(key: string): number { return touchedGen.get(key) ?? 0; }
export function markDraftTouched(key: string): void {
  touchedGen.set(key, draftEditGen(key) + 1);
  if (touchedMem.has(key)) return;
  touchedMem.add(key);
  try { localStorage.setItem(TOUCHED + key, "1"); } catch { /* memory copy still works */ }
}
/** Forget the "owner edited this" marker (after a successful send; pass the generation captured at submit to skip it when edits landed meanwhile) so a later server draft can seed the room again. */
export function clearDraftTouched(key: string, ifGen?: number): void {
  if (ifGen !== undefined && draftEditGen(key) !== ifGen) return; // edited since submit (even to blank): the marker stays
  touchedMem.delete(key);
  try { localStorage.removeItem(TOUCHED + key); } catch { /* memory copy already cleared */ }
}
export function isDraftTouched(key: string): boolean {
  if (touchedMem.has(key)) return true;
  try { return localStorage.getItem(TOUCHED + key) === "1"; } catch { return false; }
}

export function setDraft(key: string, value: string): void {
  if (getDraft(key) === value) return;
  mem.set(key, value);
  pending.add(key);
  clearTimeout(timer);
  timer = setTimeout(flush, DEBOUNCE_MS);
  listeners.get(key)?.forEach((l) => l());
}

export function clearDraft(key: string): void {
  setDraft(key, "");
  // Clearing is a deliberate action: persist right away so a reload cannot resurrect sent text.
  pending.delete(key);
  persist(key);
}

function subscribe(key: string, cb: () => void) {
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (!set!.size) listeners.delete(key);
  };
}

export function useDraft(key: string, fallback = ""): [string, (next: string) => void, () => void] {
  const sub = useCallback((cb: () => void) => subscribe(key, cb), [key]);
  const stored = useSyncExternalStore(sub, () => getDraft(key));
  const set = useCallback((next: string) => setDraft(key, next), [key]);
  const clear = useCallback(() => clearDraft(key), [key]);
  return [stored || fallback, set, clear];
}
