import { useSyncExternalStore } from "react";

// Coordinates async history.back() when closing Project overview so a quick reopen or station click
// cannot race with the pending popstate event (idea-3560).
let backPending = false;
let backUntil = 0;
let backTimer: ReturnType<typeof setTimeout> | null = null;
let afterBack: "close" | "reopen" = "close";
let tick = 0;
const subs = new Set<() => void>();

function notify() {
  tick += 1;
  for (const f of subs) f();
}

function resetBack() {
  if (backTimer !== null) {
    clearTimeout(backTimer);
    backTimer = null;
  }
  backPending = false;
  backUntil = 0;
}

function applyDeferredReopen() {
  if (typeof history !== "undefined" && typeof location !== "undefined" && !history.state?.vsOverview) {
    history.pushState({ vsOverview: true }, "", location.href);
  }
}

export function overviewBackInFlight(): boolean {
  if (!backPending) return false;
  if (Date.now() >= backUntil) {
    const reopen = afterBack === "reopen";
    resetBack();
    afterBack = "close";
    if (reopen) applyDeferredReopen();
    notify();
    return false;
  }
  return true;
}

export function useOverviewBackTick(): number {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => void subs.delete(f);
    },
    () => tick,
    () => 0,
  );
}

/** Begin popping the overview's own pushed history entry. Returns true when history.back() was initiated. */
export function beginOverviewBack(): boolean {
  if (typeof history === "undefined") return false;
  if (overviewBackInFlight()) {
    afterBack = "close";
    return false;
  }
  if (!history.state?.vsOverview) return false;
  backPending = true;
  backUntil = Date.now() + 1000;
  afterBack = "close";
  backTimer = setTimeout(() => {
    overviewBackInFlight();
  }, 1050);
  history.back();
  return true;
}

/** Queue a reopen to push its entry once the in-flight close pop completes. */
export function deferOverviewReopen(): void {
  afterBack = "reopen";
}

/** Cancel any queued reopen while a close pop is still in flight. */
export function cancelOverviewReopen(): void {
  afterBack = "close";
}

/** Clear only the vsOverview flag on the current history entry without popping. */
export function clearOverviewHistoryFlag(): void {
  if (typeof history === "undefined" || typeof location === "undefined" || !history.state?.vsOverview) return;
  const nextState = { ...history.state };
  delete nextState.vsOverview;
  history.replaceState(Object.keys(nextState).length ? nextState : null, "", location.href);
}

/**
 * Called at the start of App's popstate handler.
 * Returns true if this popstate belonged to beginOverviewBack() and was handled.
 */
export function consumeOverviewBackPop(): boolean {
  if (!overviewBackInFlight()) return false;
  const reopen = afterBack === "reopen";
  resetBack();
  afterBack = "close";
  if (reopen) applyDeferredReopen();
  notify();
  return true;
}
