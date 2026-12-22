// idea-3140 Q1 (docs/PLAN_DESK_STUCK_VS_SLOW.md Part 2): pure "quiet fold" rule keyed on WORK STATE, not lanes.
// Lanes are plumbing (owner 12-22); the owner sees features and work state. No UI wiring here.
//
// Mapping from the existing lane-only rule (src/BoringDecisionDesk.tsx isQuietLane/splitQuietLanes), left untouched:
//   lane.leadState "needs-you" or openDecisions > 0 -> state "needs-owner" (shown, first)
//   lane.leadState "error"                         -> state "errored" (+ hasOneTapAction when Retry/Dismiss exists)
//   lane.leadState "idle"|"none" with an event inside QUIET_LANE_MS -> "running"-like recent activity (shown)
//   lane.leadState "idle"|"none" and stale/no lastTs -> state "idle" (quiet)
// A later change can express splitQuietLanes through foldQuiet by mapping each lane to a WorkItem.
//
// 'unknown' (status could not be determined): decided SHOWN, grouped with errored-with-action. The owner cannot tell
// whether an unknown item is fine, so hiding it would be silent failure. (No code in src/ handles an 'unknown' work
// state yet; the unknown-status gates land with desk-fx-r4.)

export type WorkState = "running" | "needs-owner" | "errored" | "idle" | "done" | "unknown";

export interface WorkItem {
  id: string;
  state: WorkState;
  /** Retry/Dismiss available: an errored item with one is worth showing. */
  hasOneTapAction?: boolean;
  /** Owner-dismissed / hidden: dropped from lists and count. */
  hidden?: boolean;
  /** The item's lead is alive (used by routesToOwner). */
  hasLiveLead?: boolean;
  /** The lead escalated the item to the owner. */
  escalated?: boolean;
  lastTs?: number;
}

export interface QuietFold<T extends WorkItem> {
  shown: T[];
  quiet: T[];
  quietCount: number;
}

/** 0 needs-owner, 1 errored-with-action (and unknown), 2 running; undefined = quiet. */
function shownRank(item: WorkItem): number | undefined {
  switch (item.state) {
    case "needs-owner":
      return 0;
    case "errored":
      return item.hasOneTapAction ? 1 : undefined;
    case "unknown":
      return 1;
    case "running":
      return 2;
    default:
      return undefined;
  }
}

export function foldQuiet<T extends WorkItem>(items: readonly T[]): QuietFold<T> {
  const groups: T[][] = [[], [], []];
  const quiet: T[] = [];
  for (const item of items) {
    if (item.hidden) continue;
    const r = shownRank(item);
    if (r === undefined) quiet.push(item);
    else groups[r].push(item);
  }
  return { shown: groups.flat(), quiet, quietCount: quiet.length };
}

/** A worker error reaches the owner's Needs-you only when nobody live is handling it, or the lead escalated. */
export function routesToOwner(item: Pick<WorkItem, "hasLiveLead" | "escalated">): boolean {
  return !item.hasLiveLead || Boolean(item.escalated);
}
