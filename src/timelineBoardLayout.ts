// Timeline board layout rules (idea-3147 T2b): pure helpers between the data model (timelineBoardLogic) and the screen.
// No React. A three-column view could reuse all of this and only swap the rendering.
import { etClock } from "./etTime.ts";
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
/** Header clock for the last scheduler load, in US Eastern with the zone ("6:40 PM ET"); empty before the first load. */
export function asOfLabel(loadedAt: number | null | undefined): string {
  const t = loadedAt ? etClock(loadedAt) : "";
  return t ? ` · as of ${t}` : "";
}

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
/** Owner waits lead the blocked list; the sort is stable so the feed's order holds inside each group. */
export const sortBlocked = (items: BoardItem[]) => [...items].sort((a, b) => Number(needsOwner(b)) - Number(needsOwner(a)));

/** Keys of every item a lane list really draws, given the filter and which folded sides the owner opened ("<laneId>|<side>"). */
export function visibleItemKeys(lanes: readonly BoardLane[], filter: BoardFilter, open: ReadonlySet<string>): Set<string> {
  const keys = new Set<string>();
  for (const l of lanes) {
    const sides: [BoardBucket, BoardItem[]][] = [["active", l.active], ["blocked", sortBlocked(l.blocked)], ["coming", l.coming]];
    for (const [side, items] of sides) {
      if (filter && filter !== side) continue;
      for (const i of foldSide(items, open.has(`${l.laneId}|${side}`)).shown) keys.add(i.key);
    }
  }
  return keys;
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

/** A feed that has not refreshed this long is treated as stale: a stalled request leaves no error to show. */
export const STALE_MS = 120_000;
export type BoardFeedState = {
  scheduler: { loadedAt: number | null; failed: boolean; loading: boolean };
  proposals: { loadedAt: number | null; failed: boolean };
};
export type FeedHealth = "loading" | "missing" | "stale" | "ok";
export type FeedStatus = {
  scheduler: FeedHealth; proposals: FeedHealth;
  /** Which counts the feeds that decide them can vouch for. Only a known bucket may say "nothing". */
  known: Record<BoardBucket, boolean>;
  /** Roster-only render: the first scheduler load failed, so work rows, promises and lane units are missing. */
  partial: boolean;
  /** Nothing can be drawn yet: the first scheduler load is still running. */
  waiting: boolean;
  /** Plain sentences naming what is missing or old. Empty when both feeds are fresh. */
  problems: string[];
};
function health(f: { loadedAt: number | null; failed: boolean; loading?: boolean }, now: number): FeedHealth {
  if (f.loadedAt === null) return f.failed ? "missing" : "loading";
  return f.failed || now - f.loadedAt > STALE_MS ? "stale" : "ok";
}
export function feedStatus(feed: BoardFeedState, now: number): FeedStatus {
  const scheduler = health(feed.scheduler, now), proposals = health(feed.proposals, now);
  const age = (at: number | null) => at === null ? "" : agoText(new Date(at).toISOString(), now) ?? "";
  const problems: string[] = [];
  if (scheduler === "missing") problems.push("Promise progress could not load. Only running agents and owner asks from the roster are shown; work rows, Promises and next-up units are missing, so the counts are partial.");
  else if (scheduler === "stale") problems.push(`Promise progress is out of date (last loaded ${age(feed.scheduler.loadedAt)}${feed.scheduler.failed ? ", the refresh failed" : ", the refresh is not completing"}). Showing the last good board.`);
  if (proposals === "missing") problems.push("Proposals could not load. Coming may be missing proposals that wait for your OK.");
  else if (proposals === "stale") problems.push(`Proposals are out of date (last loaded ${age(feed.proposals.loadedAt)}${feed.proposals.failed ? ", the refresh failed" : ", the refresh is not completing"}).`);
  const sched = scheduler === "ok";
  return {
    scheduler, proposals, problems,
    known: { active: sched, blocked: sched, coming: sched && proposals === "ok" },
    partial: scheduler === "missing",
    waiting: scheduler === "loading",
  };
}

export const BUCKET_LABEL: Record<BoardBucket, string> = { active: "Active", blocked: "Blocked", coming: "Coming" };

/** Facts under each count, from what the data really says. */
export function countNotes(board: TimelineBoard) {
  let building = 0, review = 0, working = 0, noAgent = 0, needYou = 0, awaitingOk = 0, more = 0;
  for (const l of board.lanes) {
    more += l.blockedMore;
    for (const i of l.active) {
      if (i.sameAgentRow) continue;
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
