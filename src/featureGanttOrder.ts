// What fits, what folds and what a segment means on the Timeline page. Pure, so it can be tested without a browser.
import type { FeatureGroup, FeaturePiece, PieceState } from "./featureGroups";

export type GroupCategory = "moving" | "frozen" | "waiting" | "builtNotLive" | "planned";

export const FINISHED_FOLD_KEY = "vs.timeline.finished.v1";
export const MORE_FOLD_KEY = "vs.timeline.more.v1";
type Store = Pick<Storage, "getItem" | "setItem">;
/** Reading `localStorage` itself can throw, so callers pass a getter. */
export function readFold(store: () => Store, key: string): boolean {
  try { return store().getItem(key) === "1"; } catch { return false; }
}
export function writeFold(store: () => Store, key: string, open: boolean) {
  try { store().setItem(key, open ? "1" : "0"); } catch { /* storage may be unavailable */ }
}

const isBuilt = (p: Pick<FeaturePiece, "state">) => p.state === "built" || p.state === "live";

/** The one header count a feature belongs to. What needs the owner or has stopped comes before what is moving. */
export function groupCategory(group: Pick<FeatureGroup, "pieces">): GroupCategory {
  const has = (...states: PieceState[]) => group.pieces.some(p => states.includes(p.state));
  if (has("waiting")) return "waiting";
  if (has("frozen", "neverStarted")) return "frozen";
  if (has("building")) return "moving";
  return group.pieces.length > 0 && group.pieces.every(isBuilt) ? "builtNotLive" : "planned";
}

/** Left to right in the bar: built, then moving, then what needs attention, then what has not begun. */
const BAR_ORDER: PieceState[] = ["live", "built", "building", "waiting", "frozen", "neverStarted", "idle", "notStarted"];
export function barPieces<T extends Pick<FeaturePiece, "state">>(pieces: readonly T[]): T[] {
  return [...pieces].sort((a, b) => BAR_ORDER.indexOf(a.state) - BAR_ORDER.indexOf(b.state));
}

const URGENCY: PieceState[] = ["waiting", "frozen", "neverStarted", "building", "idle", "built", "notStarted", "live"];
/** The piece that speaks for its feature: what needs the owner first, then what has stopped, then what is moving. */
export function leadPiece<T extends Pick<FeaturePiece, "state">>(pieces: readonly T[]): T | null {
  return [...pieces].sort((a, b) => URGENCY.indexOf(a.state) - URGENCY.indexOf(b.state))[0] ?? null;
}

/** An open feature lists at most `max` pieces until asked for all; built ones give way first, and a picked piece always shows. */
export function shownPieces<T extends Pick<FeaturePiece, "state" | "key">>(pieces: readonly T[], max: number, keep?: string | null): T[] {
  const ordered = barPieces(pieces);
  if (ordered.length <= max) return ordered;
  const rank = (p: T) => (p.key === keep ? 0 : isBuilt(p) ? 2 : 1);
  const chosen = new Set([...ordered].sort((a, b) => rank(a) - rank(b)).slice(0, max));
  return ordered.filter(p => chosen.has(p));
}

/** How many rows fit. When some must fold, the line that counts them takes room too. */
export function rowsThatFit(o: { total: number; room: number; rowHeight: number; lineHeight: number; min: number }): number {
  if (o.total * o.rowHeight <= o.room) return o.total;
  return Math.min(o.total, Math.max(o.min, Math.floor((o.room - o.lineHeight) / o.rowHeight)));
}

/** The first `limit` groups (they arrive most urgent first). The picked one always shows, in its own place. */
export function splitGroups<T extends { key: string }>(groups: readonly T[], limit: number, keep: string | null): { shown: T[]; folded: T[] } {
  const at = keep === null ? -1 : groups.findIndex(g => g.key === keep);
  const shown = at >= limit && limit > 0 ? [...groups.slice(0, limit - 1), groups[at]] : groups.slice(0, limit);
  const keys = new Set(shown.map(g => g.key));
  return { shown, folded: groups.filter(g => !keys.has(g.key)) };
}

const FOLD_WORDS: [GroupCategory, string][] = [
  ["waiting", "waiting on you"], ["frozen", "frozen"], ["moving", "moving"], ["builtNotLive", "built, not live"], ["planned", "planned"],
];
/** "9 more features: 2 frozen, 7 planned", so nothing disappears silently. */
export function foldedLabel(folded: readonly Pick<FeatureGroup, "pieces">[], categoryOf: (g: Pick<FeatureGroup, "pieces">) => GroupCategory = groupCategory): string {
  const parts = FOLD_WORDS.map(([cat, word]) => [folded.filter(g => categoryOf(g) === cat).length, word] as const)
    .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`);
  return `${folded.length} more ${folded.length === 1 ? "feature" : "features"}: ${parts.join(" · ")}`;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
