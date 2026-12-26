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
const CARD_DRAFT_PREFIX = "conference:card:";
const CARD_TOUCHED_PREFIX = `${TOUCHED}${CARD_DRAFT_PREFIX}`;
const CARD_TOUCHED_ORDER_KEY = "vs.draft-touched-order:conference:card";
const DEFAULT_CARD_TOUCHED_MAX = 200;
let cardTouchedMax = DEFAULT_CARD_TOUCHED_MAX;
const touchedMem = new Set<string>();
const touchedGen = new Map<string, number>();
const touchedRetained = new Map<string, number>();
let cardTouchedOrderLoaded = false;
let cardTouchedOrder: string[] = [];

function loadCardTouchedOrder(): string[] {
  if (cardTouchedOrderLoaded) return cardTouchedOrder;
  cardTouchedOrderLoaded = true;
  const seen = new Set<string>();
  const discovered: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i);
      if (!storageKey || !storageKey.startsWith(CARD_TOUCHED_PREFIX)) continue;
      const key = storageKey.slice(TOUCHED.length);
      if (!seen.has(key)) {
        seen.add(key);
        discovered.push(key);
      }
    }
    const raw = localStorage.getItem(CARD_TOUCHED_ORDER_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const ordered: string[] = [];
        const orderedSet = new Set<string>();
        for (const item of parsed) {
          if (typeof item === "string" && item.startsWith(CARD_DRAFT_PREFIX) && !orderedSet.has(item) && (seen.has(item) || touchedMem.has(item))) {
            orderedSet.add(item);
            ordered.push(item);
          }
        }
        for (const key of discovered) {
          if (!orderedSet.has(key)) {
            orderedSet.add(key);
            ordered.unshift(key);
          }
        }
        cardTouchedOrder = ordered;
        return cardTouchedOrder;
      }
    }
  } catch { /* storage unavailable or malformed order index */ }
  for (const key of touchedMem) {
    if (key.startsWith(CARD_DRAFT_PREFIX) && !seen.has(key)) {
      seen.add(key);
      discovered.push(key);
    }
  }
  cardTouchedOrder = discovered;
  return cardTouchedOrder;
}

function saveCardTouchedOrder(): void {
  try {
    if (cardTouchedOrder.length) localStorage.setItem(CARD_TOUCHED_ORDER_KEY, JSON.stringify(cardTouchedOrder));
    else localStorage.removeItem(CARD_TOUCHED_ORDER_KEY);
  } catch { /* memory only */ }
}

function pruneCardTouched(keepKey?: string): void {
  const list = loadCardTouchedOrder();
  while (list.length > cardTouchedMax) {
    const victimIndex = list.findIndex(k => k !== keepKey && (touchedRetained.get(k) ?? 0) === 0);
    if (victimIndex === -1) break;
    const [victim] = list.splice(victimIndex, 1);
    touchedMem.delete(victim);
    try { localStorage.removeItem(TOUCHED + victim); } catch { /* memory only */ }
  }
  saveCardTouchedOrder();
}

/** Protect a draft's touched marker while its card is mounted on screen. */
export function retainDraftTouched(key: string): () => void {
  touchedRetained.set(key, (touchedRetained.get(key) ?? 0) + 1);
  return () => {
    const next = (touchedRetained.get(key) ?? 1) - 1;
    if (next <= 0) touchedRetained.delete(key);
    else touchedRetained.set(key, next);
  };
}

/** Test helper: adjust the max retained conference-card touched markers (restored by calling with undefined). */
export function setCardDraftTouchedLimitForTest(limit?: number): void {
  cardTouchedMax = limit ?? DEFAULT_CARD_TOUCHED_MAX;
  cardTouchedOrderLoaded = false;
  cardTouchedOrder = [];
}

/** Per-key edit generation: every markDraftTouched bumps it, so a send can tell whether the owner edited since submit. */
export function draftEditGen(key: string): number { return touchedGen.get(key) ?? 0; }
export function markDraftTouched(key: string): void {
  touchedGen.set(key, draftEditGen(key) + 1);
  const isCardKey = key.startsWith(CARD_DRAFT_PREFIX);
  if (!touchedMem.has(key)) {
    touchedMem.add(key);
    try { localStorage.setItem(TOUCHED + key, "1"); } catch { /* memory copy still works */ }
  }
  if (isCardKey) {
    const list = loadCardTouchedOrder();
    const idx = list.indexOf(key);
    if (idx !== -1) list.splice(idx, 1);
    list.push(key);
    pruneCardTouched(key);
  }
}
/** Forget the "owner edited this" marker (after a successful send; pass the generation captured at submit to skip it when edits landed meanwhile) so a later server draft can seed the room again. */
export function clearDraftTouched(key: string, ifGen?: number): void {
  if (ifGen !== undefined && draftEditGen(key) !== ifGen) return; // edited since submit (even to blank): the marker stays
  touchedMem.delete(key);
  try { localStorage.removeItem(TOUCHED + key); } catch { /* memory copy already cleared */ }
  if (key.startsWith(CARD_DRAFT_PREFIX)) {
    const list = loadCardTouchedOrder();
    const idx = list.indexOf(key);
    if (idx !== -1) list.splice(idx, 1);
    saveCardTouchedOrder();
  }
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
