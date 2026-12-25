import { orderViews } from "./projectOrder.ts";
import type { TeamView } from "./teams.ts";

export type PhoneProjectSort = "order" | "needs" | "recent";

export const PHONE_PROJECT_SORT_KEY = "vs.phone.projectSort";

export const PHONE_PROJECT_SORT_OPTIONS: readonly { value: PhoneProjectSort; label: string }[] = [
  { value: "order", label: "My order" },
  { value: "needs", label: "Needs me first" },
  { value: "recent", label: "Recent" },
];

export function isPhoneProjectSort(value: unknown): value is PhoneProjectSort {
  return value === "order" || value === "needs" || value === "recent";
}

export function readPhoneProjectSort(): PhoneProjectSort {
  try {
    const raw = localStorage.getItem(PHONE_PROJECT_SORT_KEY);
    return isPhoneProjectSort(raw) ? raw : "order";
  } catch {
    return "order";
  }
}

export function writePhoneProjectSort(mode: PhoneProjectSort): void {
  try {
    localStorage.setItem(PHONE_PROJECT_SORT_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

/** Per-project open needs-you / decision count, matching ShellV2PhoneHome. */
export function phoneProjectNeedsCount(
  view: Pick<TeamView, "team" | "needsYou">,
  counts?: ReadonlyMap<string, number>,
): number {
  const fromCounts = counts?.get(view.team.id.toLowerCase());
  return typeof fromCounts === "number" ? fromCounts : (view.needsYou > 0 ? view.needsYou : 0);
}

/** Latest activity timestamp (epoch ms) for a project from member timestamps and open decisions. */
export function projectActivityMs(
  view: Pick<TeamView, "team" | "members">,
  decisionLatestTs?: ReadonlyMap<string, number>,
): number {
  let best = decisionLatestTs?.get(view.team.id.toLowerCase()) ?? 0;
  for (const m of view.members) {
    const a = m.agent;
    for (const raw of [a.updatedAt, a.lastUserMessageAt, a.attentionTimestamp, a.activeTurn?.startedAt, a.createdAt]) {
      if (!raw) continue;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms) && ms > best) best = ms;
    }
  }
  return best;
}

/** Build a map of lowercase project id -> latest open decision timestamp (epoch ms). */
export function latestDecisionTsByProject(
  decisions: readonly { squad: string; ts: number }[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const d of decisions) {
    if (!d?.squad || !Number.isFinite(d.ts)) continue;
    const key = d.squad.toLowerCase();
    const prev = map.get(key) ?? 0;
    if (d.ts > prev) map.set(key, d.ts);
  }
  return map;
}

/**
 * Sort project views for the phone project menu:
 * - "order": Main first, then teams.json order (`orderViews`)
 * - "needs": projects with open needs-you/decisions first, preserving My order within each group
 * - "recent": latest activity timestamp descending, ties preserving My order
 */
export function sortPhoneViews<T extends Pick<TeamView, "team" | "needsYou" | "members">>(
  views: readonly T[],
  mode: PhoneProjectSort,
  counts?: ReadonlyMap<string, number>,
  decisionLatestTs?: ReadonlyMap<string, number>,
): T[] {
  const base = orderViews([...views]);
  if (mode === "order") return base;
  if (mode === "needs") {
    const withNeeds: T[] = [];
    const withoutNeeds: T[] = [];
    for (const v of base) {
      if (phoneProjectNeedsCount(v, counts) > 0) withNeeds.push(v);
      else withoutNeeds.push(v);
    }
    return [...withNeeds, ...withoutNeeds];
  }
  return base
    .map((v, idx) => ({ v, idx, ts: projectActivityMs(v, decisionLatestTs) }))
    .sort((a, b) => (b.ts - a.ts) || (a.idx - b.idx))
    .map((entry) => entry.v);
}
