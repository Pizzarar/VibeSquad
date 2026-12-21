// Timeline board layout rules (idea-3147 T2b): pure helpers between the data model (timelineBoardLogic) and the screen.
// No React. A three-column view could reuse all of this and only swap the rendering.
import type { BoardItem, BoardLane, BoardBucket, TimelineBoard } from "./timelineBoardLogic.ts";

export type BoardFilter = BoardBucket | null;
export type TimelineViewMode = "board" | "waves";
export const VIEW_KEY = "vs.timeline.view.v1";
export const QUIET_KEY = "vs.timeline.quiet.v1";

type Store = Pick<Storage, "getItem" | "setItem"> | null;
export function readViewMode(store: Store): TimelineViewMode {
  try { return store?.getItem(VIEW_KEY) === "waves" ? "waves" : "board"; } catch { return "board"; }
}
export function writeViewMode(store: Store, mode: TimelineViewMode) { try { store?.setItem(VIEW_KEY, mode); } catch { /* storage may be unavailable */ } }
export function readQuietOpen(store: Store): boolean {
  try { return store?.getItem(QUIET_KEY) === "1"; } catch { return false; }
}
export function writeQuietOpen(store: Store, open: boolean) { try { store?.setItem(QUIET_KEY, open ? "1" : "0"); } catch { /* ignore */ } }

/** "6m ago". Null for a missing or unreadable time: show nothing rather than guess. */
export function agoText(ts: string | undefined | null, now: number): string | null {
  if (!ts) return null;
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return null;
  const sec = Math.max(0, Math.round((now - t) / 1000));
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60 ? `${min % 60}m ` : ""}ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/** Lower sorts first: every lane that waits on the owner (running ones first), then running lanes, then blocked-only, then coming-only, then quiet. */
export function laneUrgency(l: BoardLane): number {
  const needsOwner = l.blocked.some(i => i.waitsOn === "owner");
  if (needsOwner) return l.active.length ? 0 : 1;
  if (l.active.length) return 2;
  if (l.blocked.length || l.blockedMore) return 3;
  if (l.coming.length) return 4;
  return 5;
}

/** A side of a lane shows at most this many rows before it folds. */
export const FOLD_LIMIT = 3;
/** Items that need the owner: never folded away. */
export const needsOwner = (i: BoardItem) => i.waitsOn === "owner" || i.awaitingOwnerOk === true;
/**
 * Split one side of a lane into what stays on screen and how many fold behind "+N more". Items that need the owner always stay,
 * in their original order. Up to FOLD_LIMIT items show; more than that folds the rest (owner items excepted).
 */
export function foldSide(items: BoardItem[], expanded: boolean): { shown: BoardItem[]; hidden: number; hiddenNoAgent: number } {
  if (expanded || items.length <= FOLD_LIMIT) return { shown: items, hidden: 0, hiddenNoAgent: 0 };
  let room = FOLD_LIMIT - items.filter(needsOwner).length;
  const shown = items.filter(i => needsOwner(i) || room-- > 0);
  const folded = items.filter(i => !shown.includes(i));
  return { shown, hidden: folded.length, hiddenNoAgent: folded.filter(i => i.noConfirmedAgent).length };
}
/** What a fold button says it hides: never "building" for jobs with no agent running. */
export function foldLabel(hidden: number, hiddenNoAgent: number, noun: string): string {
  const real = hidden - hiddenNoAgent;
  if (hiddenNoAgent === 0) return `+${hidden} more ${noun}`;
  if (real === 0) return `+${hidden} more, no agent running`;
  return `+${hidden} more: ${real} ${noun}, ${hiddenNoAgent} no agent running`;
}
/** Ties sort by name so refreshes never reshuffle. */
export const laneOrder = (a: BoardLane, b: BoardLane) =>
  laneUrgency(a) - laneUrgency(b) || a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.laneId.localeCompare(b.laneId);

export type BoardLayout = { lanes: BoardLane[]; quiet: BoardLane[]; hiddenByFilter: number };

/** Apply the count filter and split off the quiet lanes. With a filter on, quiet lanes fold away and lanes with no match are dropped. */
export function layoutBoard(board: TimelineBoard, filter: BoardFilter): BoardLayout {
  const sorted = [...board.lanes].sort(laneOrder);
  if (!filter) return { lanes: sorted.filter(l => !l.quiet), quiet: sorted.filter(l => l.quiet), hiddenByFilter: 0 };
  const lanes = sorted.filter(l => l[filter].length > 0 || (filter === "blocked" && l.blockedMore > 0));
  return { lanes, quiet: [], hiddenByFilter: sorted.length - lanes.length };
}

export const BUCKET_LABEL: Record<BoardBucket, string> = { active: "Active", blocked: "Blocked", coming: "Coming" };

/** Facts under each count, from what the data really says. */
export function countNotes(board: TimelineBoard) {
  let building = 0, review = 0, working = 0, noAgent = 0, needYou = 0, awaitingOk = 0, more = 0;
  for (const l of board.lanes) {
    more += l.blockedMore;
    for (const i of l.active) {
      if (i.noConfirmedAgent) noAgent++;
      else if (i.role === "review") review++;
      else if (i.role === "building") building++;
      else working++;
    }
    needYou += l.blocked.filter(i => i.waitsOn === "owner").length;
    awaitingOk += l.coming.filter(i => i.awaitingOwnerOk).length;
  }
  return { building, review, working, noAgent, needYou, awaitingOk, moreBlocked: more };
}

/** Plain-language context for the "Ask about this" prefill. */
export function itemContext(item: BoardItem, laneName: string, project: string, now: number): string {
  const kind = item.bucket === "active" ? (item.noConfirmedAgent ? "Active, no agent confirmed running" : "Active") : item.bucket === "blocked" ? "Blocked" : "Coming";
  const parts = [`${item.title} (lane ${laneName}, project ${project})`, kind];
  if (item.bucket === "blocked" && item.reason) parts.push(`reason: ${item.reason}`);
  if (item.waitsOn === "owner") parts.push("waits on the owner");
  const ago = agoText(item.dispatchedAt, now);
  if (ago) parts.push(`dispatched ${ago}`);
  return `About this Timeline item: ${parts.join(" · ")}.\n\n`;
}
