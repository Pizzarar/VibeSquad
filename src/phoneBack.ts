// Shared Android/browser Back stack for phone overlays (idea-3747).
// Each open overlay pushes one history entry tagged with its unique token in history.state.__vsPhoneLayers,
// preserving every other state key (phoneWorkerPushed, phoneTryViewer, __vsPvPartSheet, usage, sb, etc.).
import { useEffect, useRef } from "react";
import { isAndroidUserAgent, isPhoneShell } from "./phoneShell";

export const PHONE_LAYERS_KEY = "__vsPhoneLayers";

type LayerEntry = {
  id: string;
  onBack: () => boolean | void;
};

type PendingPush = {
  entry: LayerEntry;
  cancelled: boolean;
};

let seq = 0;
let initialized = false;
let backInFlight = false;
let inFlightCount = 0;
let queuedBacks = 0;
let replaceUntil = 0;
let backTimer: ReturnType<typeof setTimeout> | null = null;
let pendingNav: { fn: (replace: boolean) => void; replace: boolean } | null = null;
const entries: LayerEntry[] = [];
const pendingPushes: PendingPush[] = [];
const handledPopEvents = new WeakSet<Event>();

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** True when a popstate event was consumed by the phone Back overlay stack or landed on an overlay entry. */
export function isPhoneBackPop(e: Event): boolean {
  return handledPopEvents.has(e) || readPhoneLayers(history.state).length > 0;
}

export function readPhoneLayers(state: unknown): string[] {
  if (!isObj(state)) return [];
  const raw = state[PHONE_LAYERS_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string" && x.length > 0);
}

/** Shallow copy of history state without the phone overlay stack key. */
export function withoutPhoneLayers(state: unknown): Record<string, unknown> | null {
  if (!isObj(state)) return null;
  const copy = { ...state };
  delete copy[PHONE_LAYERS_KEY];
  return Object.keys(copy).length > 0 ? copy : null;
}

export function isPhoneBackHost(): boolean {
  if (typeof window === "undefined") return false;
  return isPhoneShell(isAndroidUserAgent(), window.innerWidth);
}

function clearBackInFlight(): void {
  backInFlight = false;
  inFlightCount = 0;
  if (backTimer !== null) {
    clearTimeout(backTimer);
    backTimer = null;
  }
}

function armBackInFlight(steps: number): void {
  backInFlight = true;
  inFlightCount = steps;
  if (backTimer !== null) clearTimeout(backTimer);
  // Safety valve for stubbed history implementations that do not dispatch popstate.
  backTimer = setTimeout(() => {
    backTimer = null;
    if (!backInFlight) return;
    backInFlight = false;
    inFlightCount = 0;
    queuedBacks = 0;
    const nav = pendingNav;
    pendingNav = null;
    if (nav) { nav.fn(nav.replace); return; }
    flushPendingPushes();
  }, 250);
}

function pushHistoryFor(ids: string[], baseOverride?: unknown): void {
  const base = isObj(baseOverride !== undefined ? baseOverride : history.state)
    ? (baseOverride !== undefined ? baseOverride : history.state) as Record<string, unknown>
    : {};
  history.pushState({ ...base, [PHONE_LAYERS_KEY]: ids }, "", location.href);
}

function commitPush(entry: LayerEntry): void {
  if (entries.some((e) => e.id === entry.id)) return;
  const stateIds = readPhoneLayers(history.state);
  const nextIds = [...stateIds, entry.id];
  entries.push(entry);
  pushHistoryFor(nextIds);
}

function flushPendingPushes(): void {
  if (backInFlight || pendingPushes.length === 0) return;
  const batch = pendingPushes.splice(0, pendingPushes.length);
  for (const item of batch) {
    if (!item.cancelled) commitPush(item.entry);
  }
}

function contiguousTailCount(): number {
  const rawIds = readPhoneLayers(history.state);
  const stateIds = backInFlight && inFlightCount > 0 ? rawIds.slice(0, Math.max(0, rawIds.length - inFlightCount)) : rawIds;
  let count = 0;
  let si = stateIds.length - 1;
  let ei = entries.length - 1;
  while (si >= 0 && ei >= 0 && stateIds[si] === entries[ei].id) {
    count += 1;
    si -= 1;
    ei -= 1;
  }
  return count;
}

function onPopState(e: PopStateEvent): void {
  if (!e.isTrusted) return;
  if (backInFlight) {
    handledPopEvents.add(e);
    clearBackInFlight();
    if (queuedBacks > 0) {
      const steps = queuedBacks;
      queuedBacks = 0;
      armBackInFlight(steps);
      if (steps === 1) history.back();
      else history.go(-steps);
      return;
    }
    const nav = pendingNav;
    pendingNav = null;
    if (nav) {
      nav.fn(nav.replace);
      return;
    }
    flushPendingPushes();
    return;
  }
  if (entries.length === 0) return;
  const stateIds = new Set(readPhoneLayers(history.state));
  // Pop missing entries from topmost down; stop when we reach a layer still present on the current entry.
  const keepBack: LayerEntry[] = [];
  let handled = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (stateIds.has(entry.id)) continue;
    handled = true;
    const res = entry.onBack();
    if (res === false) {
      keepBack.push(entry);
    } else {
      entries.splice(i, 1);
    }
  }
  if (handled) handledPopEvents.add(e);
  if (keepBack.length > 0) {
    // Restore entries that refused to close (e.g. busy request or dirty confirm dialog), preserving stack order.
    const baseIds = readPhoneLayers(history.state);
    for (const entry of keepBack.reverse()) {
      if (!entries.includes(entry)) continue;
      baseIds.push(entry.id);
      pushHistoryFor([...baseIds]);
    }
  }
}

export function initPhoneBack(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  // A reload with a stale overlay entry left in history must never reopen or trap anything.
  if (readPhoneLayers(history.state).length > 0) {
    try {
      history.replaceState(withoutPhoneLayers(history.state), "", location.href);
    } catch { /* ignore history restrictions */ }
  }
  window.addEventListener("popstate", onPopState);
}

/** Register an open overlay on the phone Back stack; returns a handle whose close() unwinds its history entry. */
export function openPhoneLayer(onBack: () => boolean | void): { close: () => void } {
  initPhoneBack();
  const id = `pl-${Date.now().toString(36)}-${++seq}`;
  const entry: LayerEntry = { id, onBack };
  let closed = false;
  let pending: PendingPush | null = null;
  if (backInFlight) {
    pending = { entry, cancelled: false };
    pendingPushes.push(pending);
  } else {
    commitPush(entry);
  }
  return {
    close() {
      if (closed) return;
      closed = true;
      if (pending) {
        pending.cancelled = true;
        const pIdx = pendingPushes.indexOf(pending);
        if (pIdx >= 0) pendingPushes.splice(pIdx, 1);
        pending = null;
      }
      const idx = entries.indexOf(entry);
      if (idx < 0) return;
      const tail = contiguousTailCount();
      const above = entries.length - idx;
      if (tail >= above) {
        entries.splice(idx, above);
        if (backInFlight) {
          queuedBacks += above;
        } else {
          armBackInFlight(above);
          if (above === 1) history.back();
          else history.go(-above);
        }
      } else {
        // Another history entry sits on top (e.g. phoneTryViewer / __vsPvPartSheet); do not pop the wrong entry.
        entries.splice(idx, 1);
      }
    },
  };
}

/** Request that the next App URL-sync write replaces the current (just-consumed overlay) history entry instead of pushing. */
export function armPhoneLayerReplace(): void {
  replaceUntil = Date.now() + 1000;
}

export function takePhoneLayerReplace(): boolean {
  const r = Date.now() < replaceUntil;
  replaceUntil = 0;
  return r;
}

/** Run a navigation action from inside an open phone overlay without racing menu pop against destination push.
 * `fn(replace)` receives `true` when the overlay's own history entry should be replaced in place.
 * Pass `closeLayers: true` when the caller has not already closed open overlays itself. */
export function navigateFromPhoneLayers(fn: (replace: boolean) => void, opts?: { closeLayers?: boolean }): void {
  initPhoneBack();
  const tail = contiguousTailCount();
  const dropped = tail === 0 ? entries.splice(0, entries.length) : entries.splice(entries.length - tail, tail);
  if (opts?.closeLayers) {
    for (let i = dropped.length - 1; i >= 0; i--) {
      try { dropped[i].onBack(); } catch { /* best-effort close before navigation */ }
    }
  }
  if (tail === 0) {
    if (backInFlight) {
      pendingNav = { fn, replace: false };
      return;
    }
    fn(false);
    return;
  }
  if (tail === 1) {
    fn(true);
    return;
  }
  pendingNav = { fn, replace: true };
  armBackInFlight(tail - 1);
  history.go(-(tail - 1));
}

/** Close any open phone layers, push/replace the destination URL, and notify non-overlay popstate listeners. */
export function navigateFromPhoneLayersToUrl(url: string, opts?: { replace?: boolean }): void {
  navigateFromPhoneLayers((layerReplace) => {
    if (opts?.replace) {
      history.replaceState(withoutPhoneLayers(history.state), "", url);
    } else if (layerReplace) {
      history.replaceState(null, "", url);
    } else {
      history.pushState(null, "", url);
    }
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, { closeLayers: true });
}

/** Bind an open phone overlay (menu, drawer, sheet, modal) to Android/browser Back. */
export function usePhoneBackLayer(
  open: boolean,
  onBack: () => boolean | void,
  opts?: { enabled?: boolean },
): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const enabled = opts?.enabled;
  useEffect(() => {
    if (!open) return;
    if (!(enabled ?? isPhoneBackHost())) return;
    const layer = openPhoneLayer(() => onBackRef.current());
    return () => layer.close();
  }, [open, enabled]);
}

// Install reload cleanup and popstate listener as soon as the module loads in a browser.
initPhoneBack();
