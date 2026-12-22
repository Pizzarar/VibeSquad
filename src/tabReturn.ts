// Refresh helpers for the Timeline feeds: reload when the tab becomes visible or the window regains focus, never twice at once.

/** Calls fn when the window gains focus or the tab becomes visible. Returns the cleanup. */
export function listenTabReturn(fn: () => void): () => void {
  const onVisible = () => { if (document.visibilityState === "visible") fn(); };
  window.addEventListener("focus", fn);
  document.addEventListener("visibilitychange", onVisible);
  return () => { window.removeEventListener("focus", fn); document.removeEventListener("visibilitychange", onVisible); };
}

/**
 * Wraps a loader so tab-return events (focus and visibilitychange usually fire together) start one request, not two.
 * A call is skipped while an earlier one is still running (up to `stuckMs`, after which a new request may supersede it) and for `gapMs` after any start.
 */
export function dedupedLoader(run: () => Promise<void>, gapMs = 1000, stuckMs = 10_000): () => void {
  let started = 0;
  let inflight = false;
  return () => {
    const at = Date.now();
    if (at - started < gapMs || (inflight && at - started < stuckMs)) return;
    started = at;
    inflight = true;
    void run().finally(() => { inflight = false; });
  };
}
