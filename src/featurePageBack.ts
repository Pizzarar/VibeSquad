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

/** The Timeline feature (and the piece picked in it, if any) each Feature page was opened from. One timeline row can sit in several features. */
const openedFrom = new Map<string, { group: string; piece: string | null }>();
export function noteOpenedFrom(featureKey: string, group: string, piece: string | null): void {
  openedFrom.set(featureKey, { group, piece });
}

/** Whether a Timeline element stands for the timeline row `key`: `data-rows` lists the rows a feature, or a fold of features, holds. */
export function holdsRow(dataRows: string | undefined, key: string): boolean {
  try {
    const rows: unknown = JSON.parse(dataRows ?? "[]");
    return Array.isArray(rows) && rows.includes(key);
  } catch { return false; }
}

let stopPick: (() => void) | null = null;

/** Picks the feature's Timeline row again once the Timeline shows. Gives up after five seconds or as soon as the owner does something. */
export function pickOnTimeline(featureKey: string): void {
  stopPick?.();
  const from = openedFrom.get(featureKey);
  const started = Date.now();
  let openedFold = false;
  let openedPieces = false;
  const tick = () => {
    if (Date.now() - started > 5_000) return stop();
    const gantt = document.querySelector('[data-testid="feature-gantt"]');
    if (!gantt) return;
    // A closed fold may hold the feature. A press by script opens it for now; only the owner's own press is remembered.
    const fold = [...gantt.querySelectorAll<HTMLElement>('[data-testid$="-fold"][aria-expanded="false"]')].find(el => holdsRow(el.dataset.rows, featureKey));
    const rows = [...gantt.querySelectorAll<HTMLElement>("[data-feature]")].filter(el => holdsRow(el.dataset.rows, featureKey));
    const row = rows.find(el => el.dataset.feature === from?.group) ?? (fold && !openedFold ? undefined : rows[0]);
    if (!row) {
      if (fold && !openedFold) { openedFold = true; fold.click(); }
      return;
    }
    // A feature of several pieces opens (aria-expanded); one of a single piece is picked (aria-pressed).
    if ((row.getAttribute("aria-expanded") ?? row.getAttribute("aria-pressed")) !== "true") { row.click(); return; }
    let focus: HTMLElement = row;
    if (from?.piece && row.hasAttribute("aria-expanded")) {
      const piece = [...gantt.querySelectorAll<HTMLElement>("[data-piece]")].find(el => el.dataset.piece === from.piece);
      const more = gantt.querySelector<HTMLElement>('.fg-all-pieces[aria-expanded="false"]');
      if (!piece && more && !openedPieces) { openedPieces = true; more.click(); return; }
      if (piece && piece.getAttribute("aria-pressed") !== "true") piece.click();
      if (piece) focus = piece;
    }
    stop();
    if (!document.activeElement || document.activeElement === document.body) focus.focus();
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
