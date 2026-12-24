// Where the Feature page was opened from, so Back returns there, and which Timeline row to pick again on the way back.

export type FeatureOrigin = { label: string };

/** Plain name of the screen a URL shows. "Back" when it is not one the owner knows by name. */
export function screenLabel(search: string): string {
  const params = new URLSearchParams(search);
  const view = params.get("view");
  if (view === "decisions") return "Decide";
  if (view === "home") return "Home";
  return params.get("agent") === "station:timeline" ? "Timeline" : "Back";
}

/**
 * The page's own URL is written just after it first draws, so on that first draw the URL still names the screen before it.
 * Null when the page was loaded directly (reload or link): there is nothing of ours to go back to.
 */
export function originFor(search: string, featureKey: string): FeatureOrigin | null {
  if (new URLSearchParams(search).get("agent") === `feature:${featureKey}`) return null;
  return { label: screenLabel(search) };
}

const origins = new Map<string, FeatureOrigin>();

/** Call on the first draw for a feature. Coming back to one with Back or Forward keeps the origin it already had. */
export function noteOrigin(featureKey: string): FeatureOrigin | null {
  if (typeof location === "undefined") return null;
  const origin = originFor(location.search, featureKey);
  // Before the first press the app replaces its history entry instead of adding one, so there is no step to go back over.
  if (origin && navigator.userActivation?.hasBeenActive !== false) origins.set(featureKey, origin);
  return origins.get(featureKey) ?? null;
}

let stopPick: (() => void) | null = null;

/** Picks the feature's Timeline row again once the Timeline shows. Gives up after five seconds or as soon as the owner does something. */
export function pickOnTimeline(featureKey: string): void {
  stopPick?.();
  const started = Date.now();
  let openedFold = false;
  const tick = () => {
    const gantt = document.querySelector('[data-testid="feature-gantt"]');
    const row = [...(gantt?.querySelectorAll<HTMLElement>("[data-feature]") ?? [])].find(el => el.dataset.feature === featureKey);
    if (row) {
      stop();
      if (row.getAttribute("aria-pressed") !== "true") row.click();
      if (!document.activeElement || document.activeElement === document.body) row.focus();
      return;
    }
    // Finished features sit in a fold that may be closed.
    const fold = gantt?.querySelector<HTMLElement>('[data-testid="fg-finished-fold"][aria-expanded="false"]');
    if (fold && !openedFold) { openedFold = true; fold.click(); }
    if (Date.now() - started > 5_000) stop();
  };
  const timer = window.setInterval(tick, 60);
  const stop = () => {
    window.clearInterval(timer);
    window.removeEventListener("pointerdown", stop, true);
    window.removeEventListener("keydown", stop, true);
    if (stopPick === stop) stopPick = null;
  };
  window.addEventListener("pointerdown", stop, true);
  window.addEventListener("keydown", stop, true);
  stopPick = stop;
}

export function cancelPick(): void {
  stopPick?.();
}
