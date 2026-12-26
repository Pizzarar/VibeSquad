import { partitionViews } from "./boringFolders.ts";
import { mainView, orderViews } from "./projectOrder.ts";
import { SLEEP_FOLDER_NAME, type FolderDef, type TeamView } from "./teams.ts";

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
  asleepDecisionCounts?: ReadonlyMap<string, number>,
): number {
  const id = view.team.id.toLowerCase();
  const fromCounts = counts?.get(id);
  if (typeof fromCounts === "number") return fromCounts;
  const fromDecisions = asleepDecisionCounts?.get(id) ?? 0;
  return Math.max(fromDecisions, view.needsYou > 0 ? view.needsYou : 0);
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

/** Build a map of lowercase project id -> count of open logged decisions (used for asleep folders omitted from attention.counts). */
export function decisionCountsByProject(
  decisions: readonly { squad: string }[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const d of decisions) {
    if (!d?.squad) continue;
    const key = d.squad.toLowerCase();
    map.set(key, (map.get(key) ?? 0) + 1);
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
  asleepDecisionCounts?: ReadonlyMap<string, number>,
): T[] {
  const base = orderViews([...views]);
  if (mode === "order") return base;
  if (mode === "needs") {
    const withNeeds: T[] = [];
    const withoutNeeds: T[] = [];
    for (const v of base) {
      if (phoneProjectNeedsCount(v, counts, asleepDecisionCounts) > 0) withNeeds.push(v);
      else withoutNeeds.push(v);
    }
    return [...withNeeds, ...withoutNeeds];
  }
  return base
    .map((v, idx) => ({ v, idx, ts: projectActivityMs(v, decisionLatestTs) }))
    .sort((a, b) => (b.ts - a.ts) || (a.idx - b.idx))
    .map((entry) => entry.v);
}

/** Folder name used when sleeping a project from the phone menu: prefers the permanent Sleep folder, else the first asleep folder. */
export function phoneSleepTargetFolder(folders: readonly FolderDef[]): string | null {
  const sleep = folders.find((f) => f.asleep && f.name === SLEEP_FOLDER_NAME);
  if (sleep) return sleep.name;
  return folders.find((f) => f.asleep)?.name ?? null;
}

/**
 * Group phone project menu views using the exact same PC rule as BoringHome:
 * - Main lifted out first, then unfoldered/unknown-folder projects via `partitionViews`
 * - Folders follow folder order; empty Sleep folder hidden
 * - Each group is sorted independently by `mode`
 * - Closed folders still expose summed `needsYou` count (including open decisions for asleep folders)
 */
export function groupPhoneViews(
  views: TeamView[],
  folders: FolderDef[],
  mode: PhoneProjectSort,
  counts?: ReadonlyMap<string, number>,
  decisionLatestTs?: ReadonlyMap<string, number>,
  decisionCounts?: ReadonlyMap<string, number>,
) {
  const asleepNames = new Set(folders.filter((f) => f.asleep).map((f) => f.name));
  const needsFor = (v: TeamView) =>
    phoneProjectNeedsCount(v, counts, v.team.folder && asleepNames.has(v.team.folder) ? decisionCounts : undefined);
  const main = mainView(views);
  const { activeViews, folderGroups } = partitionViews(
    views.filter((v) => v !== main),
    folders,
    (v) => ({ needsYou: needsFor(v), err: false }),
  );
  const activeInput = main ? [main, ...activeViews] : activeViews;
  const sortedActive = sortPhoneViews(
    activeInput,
    mode,
    counts,
    decisionLatestTs,
    main?.team.folder && asleepNames.has(main.team.folder) ? decisionCounts : undefined,
  );
  const visibleFolders = folderGroups
    .filter(({ folder, views: fv }) => !(folder.name === SLEEP_FOLDER_NAME && folder.asleep && fv.length === 0))
    .map((group) => ({
      ...group,
      views: sortPhoneViews(
        group.views,
        mode,
        counts,
        decisionLatestTs,
        group.folder.asleep ? decisionCounts : undefined,
      ),
    }));
  return { activeViews: sortedActive, folderGroups: visibleFolders };
}
