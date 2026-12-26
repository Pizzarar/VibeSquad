// Timeline board layout rules (idea-3147 T2b): pure helpers between the data model (timelineBoardLogic) and the screen.
// No React. A three-column view could reuse all of this and only swap the rendering.
import { etClock } from "./etTime.ts";
import { waitingLabel, type BoardItem, type BoardLane, type BoardBucket, type TimelineBoard } from "./timelineBoardLogic.ts";

export type BoardFilter = BoardBucket | null;
export type TimelineViewMode = "features" | "board" | "waves";
/** v1 held "board" | "waves"; "board" was the old default, so it is not treated as a choice. */
export const VIEW_KEY = "vs.timeline.view.v1";
/** v2 is written only by an explicit pick in the view toggle (idea-3140: Features is the default). */
export const VIEW_KEY_V2 = "vs.timeline.view.v2";
export const QUIET_KEY = "vs.timeline.quiet.v1";

type Store = Pick<Storage, "getItem" | "setItem"> | null;
/** Features unless the owner picked Board or Waves on the v2 toggle; an old v1 "waves" pick is kept, an old v1 "board" (the old default) is not. */
export function readViewMode(store: Store): TimelineViewMode {
  try {
    const v2 = store?.getItem(VIEW_KEY_V2);
    if (v2 === "features" || v2 === "board" || v2 === "waves") return v2;
    return store?.getItem(VIEW_KEY) === "waves" ? "waves" : "features";
  } catch { return "features"; }
}
export function writeViewMode(store: Store, mode: TimelineViewMode) { try { store?.setItem(VIEW_KEY_V2, mode); } catch { /* storage may be unavailable */ } }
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

/** Grouped on-hold items for a lane: same feature title shares one entry with a count; unfeatured holds use "<Lane> on hold". */
export type WaitingGroup = { key: string; label: string; count: number; items: BoardItem[] };
export function waitingGroups(lane: Pick<BoardLane, "name" | "blocked" | "holdsMore" | "waitingCount">): { groups: WaitingGroup[]; more: number } {
  const byKey = new Map<string, WaitingGroup>();
  for (const item of lane.blocked) {
    if (!item.hold) continue;
    const feat = (item.feature ?? "").trim();
    const label = feat || waitingLabel(lane.name);
    const key = feat ? `feat:${feat.toLowerCase()}` : "lane";
    const cur = byKey.get(key);
    if (cur) { cur.count += 1; cur.items.push(item); }
    else byKey.set(key, { key, label, count: 1, items: [item] });
  }
  const groups = [...byKey.values()].sort((a, b) => (a.key === "lane" ? 1 : b.key === "lane" ? -1 : a.label.localeCompare(b.label, "en", { sensitivity: "base" })));
  return { groups, more: lane.holdsMore ?? 0 };
}

/** Lower sorts first: every lane that waits on the owner (running ones first), then running lanes, then blocked-only, then coming, then hold-only/quiet. */
export function laneUrgency(l: BoardLane): number {
  const needsOwner = l.blocked.some(i => i.waitsOn === "owner");
  if (needsOwner) return l.active.length ? 0 : 1;
  if (l.active.length) return 2;
  if (l.blocked.some(i => !i.hold) || l.blockedMore) return 3;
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
/** What a fold button says it hides: rows, never "building" for jobs with no agent running. The tile counts agents; a fold counts rows. */
export function foldLabel(hidden: number, hiddenNoAgent: number, noun: string): string {
  const rows = (n: number) => (n === 1 ? "row" : "rows");
  const real = hidden - hiddenNoAgent;
  if (hiddenNoAgent === 0) return `+${hidden} more ${noun} ${rows(hidden)}`;
  if (real === 0) return `+${hidden} more ${rows(hidden)}, no agent running`;
  return `+${hidden} more ${rows(hidden)}: ${real} ${noun}, ${hiddenNoAgent} no agent running`;
}
/** Owner waits lead the blocked list, then real blocked items, then planned holds; the sort is stable so the feed's order holds inside each group. */
export const sortBlocked = (items: BoardItem[]) =>
  [...items].sort((a, b) => Number(needsOwner(b)) - Number(needsOwner(a)) || Number(Boolean(a.hold)) - Number(Boolean(b.hold)));

/** Every item a lane list really draws, given the filter and which folded sides the owner opened ("<laneId>|<side>"). */
export function visibleItems(lanes: readonly BoardLane[], filter: BoardFilter, open: ReadonlySet<string>): Map<string, { item: BoardItem; laneName: string }> {
  const found = new Map<string, { item: BoardItem; laneName: string }>();
  for (const l of lanes) {
    const sides: [BoardBucket, BoardItem[]][] = [["active", l.active], ["blocked", sortBlocked(l.blocked)], ["coming", l.coming]];
    for (const [side, items] of sides) {
      if (filter && filter !== side) continue;
      for (const i of foldSide(items, open.has(`${l.laneId}|${side}`)).shown) found.set(i.key, { item: i, laneName: l.name });
    }
  }
  return found;
}
export const visibleItemKeys = (lanes: readonly BoardLane[], filter: BoardFilter, open: ReadonlySet<string>): Set<string> => new Set(visibleItems(lanes, filter, open).keys());
/** The selected item as it is on the current board, or null when it is gone, filtered out or folded away. Never a saved copy. */
export const resolveBoardSelection = (key: string | null, lanes: readonly BoardLane[], filter: BoardFilter, open: ReadonlySet<string>) =>
  key ? visibleItems(lanes, filter, open).get(key) ?? null : null;

/** Ties sort by name so refreshes never reshuffle. */
export const laneOrder = (a: BoardLane, b: BoardLane) =>
  laneUrgency(a) - laneUrgency(b) || a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.laneId.localeCompare(b.laneId);

export type BoardLayout = { lanes: BoardLane[]; quiet: BoardLane[]; hiddenByFilter: number };

/** Apply the count filter and split off the quiet lanes. With a filter on, quiet lanes fold away and lanes with no match are dropped. */
export function layoutBoard(board: TimelineBoard, filter: BoardFilter): BoardLayout {
  const sorted = [...board.lanes].sort(laneOrder);
  if (!filter) return { lanes: sorted.filter(l => !l.quiet), quiet: sorted.filter(l => l.quiet), hiddenByFilter: 0 };
  const lanes = sorted.filter(l => filter === "blocked" ? l.blocked.some(i => !i.hold) || l.blockedMore > 0 : l[filter].length > 0);
  return { lanes, quiet: [], hiddenByFilter: sorted.length - lanes.length };
}

/** A feed that has not refreshed this long is treated as stale: a stalled request leaves no error to show. */
export const STALE_MS = 120_000;
/** A first load with no answer after this long reaches the partial board with Retry. Known roster work should be on screen quickly. */
export const FIRST_LOAD_MS = 20_000;
export type BoardFeedState = {
  /** startedAt: when the first load attempt began. Without a success, a first attempt older than FIRST_LOAD_MS counts as missing, not loading. */
  scheduler: { loadedAt: number | null; failed: boolean; loading: boolean; startedAt?: number | null };
  proposals: { loadedAt: number | null; failed: boolean; startedAt?: number | null };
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
function health(f: { loadedAt: number | null; failed: boolean; loading?: boolean; startedAt?: number | null }, now: number): FeedHealth {
  if (f.loadedAt === null) return f.failed || (typeof f.startedAt === "number" && now - f.startedAt > FIRST_LOAD_MS) ? "missing" : "loading";
  return f.failed || now - f.loadedAt > STALE_MS ? "stale" : "ok";
}
export function feedStatus(feed: BoardFeedState, now: number): FeedStatus {
  const scheduler = health(feed.scheduler, now), proposals = health(feed.proposals, now);
  const problems: string[] = [];
  if (scheduler === "missing") problems.push("Some work couldn't load. Active and Blocked counts may be incomplete, and upcoming work may be missing.");
  else if (scheduler === "stale") problems.push("Couldn't refresh. Showing the last available work data.");
  if (proposals === "missing" && scheduler !== "missing") problems.push("Some proposals couldn't load. Upcoming work waiting for your OK may be missing.");
  else if (proposals === "stale" && scheduler !== "stale") problems.push("Couldn't refresh. Showing the last available work data.");
  const sched = scheduler === "ok";
  return {
    scheduler, proposals, problems,
    known: { active: sched, blocked: sched, coming: sched && proposals === "ok" },
    partial: scheduler === "missing",
    waiting: scheduler === "loading",
  };
}

export const BUCKET_LABEL: Record<BoardBucket, string> = { active: "Active", blocked: "Blocked", coming: "Coming" };

/** Facts under each count. Agent numbers come from the board's one distinct roster-id set, so the tile, the roles line and the folds agree. */
export function countNotes(board: TimelineBoard) {
  let noAgent = 0, needYou = 0, awaitingOk = 0, more = 0, waiting = 0;
  for (const l of board.lanes) {
    more += l.blockedMore;
    waiting += l.waitingCount ?? (l.blocked.filter(i => i.hold).length + (l.holdsMore ?? 0));
    noAgent += l.active.filter(i => i.noConfirmedAgent).length;
    needYou += l.blocked.filter(i => i.waitsOn === "owner").length;
    awaitingOk += l.coming.filter(i => i.awaitingOwnerOk).length;
  }
  const { building, review, working, total, visibleLanes, hiddenLanes } = board.agents;
  return { building, review, working, agents: total, visibleLanes, hiddenAgents: hiddenLanes, noAgent, needYou, awaitingOk, moreBlocked: more, waiting, hiddenBlocked: board.hiddenBlocked ?? 0 };
}

/** Plain-language context for the "Ask about this" prefill. */
export function itemContext(item: BoardItem, laneName: string, project: string, now: number, live = true): string {
  const kind = item.bucket === "active" ? (item.noConfirmedAgent && live ? "Active, no agent confirmed running" : live ? "Active" : "Active (last known)")
    : item.bucket === "blocked" ? (item.hold ? (live ? "On hold" : "On hold (last known)") : live ? "Blocked" : "Blocked (last known)")
    : live ? "Coming" : "Coming (last known)";
  const parts = [`${item.title} (lane ${laneName}, project ${project})`, kind];
  if (item.bucket === "blocked" && (item.fullGoal || item.reason)) parts.push(`reason: ${item.fullGoal || item.reason}`);
  if (item.waitsOn === "owner") parts.push("waits on the owner");
  const ago = agoText(item.dispatchedAt, now);
  if (ago) parts.push(`dispatched ${ago}`);
  return `About this Timeline item: ${parts.join(" · ")}.\n\n`;
}
