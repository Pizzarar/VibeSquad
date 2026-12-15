import type { DecisionItem } from "./BoringDecisionDesk";
import type { ReturnDigest, ReturnPlayable } from "./returnDigest";

export const DISCOVERY_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const LANDING_KEY = "vs.home.landing";

export function isHomeLandingEnabled(): boolean {
  try {
    return localStorage.getItem(LANDING_KEY) === "1";
  } catch {
    return false;
  }
}

export function setHomeLandingEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(LANDING_KEY, "1");
    else localStorage.removeItem(LANDING_KEY);
  } catch {
    // Storage may be unavailable in this browser.
  }
}

type Visit = { firstSeenAt?: number; restoredAt?: number; openedAt?: number };
export type TryHistory = Record<string, Visit>;

function historyKey(owner: string) {
  return `vs.home.try.${encodeURIComponent(owner)}`;
}

export function readTryHistory(owner: string): TryHistory {
  try {
    const saved = JSON.parse(localStorage.getItem(historyKey(owner)) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, Visit] => !!entry[1] && typeof entry[1] === "object"));
  } catch {
    return {};
  }
}

export function saveTryHistory(owner: string, history: TryHistory): void {
  try {
    const saved = readTryHistory(owner);
    for (const [id, visit] of Object.entries(history)) {
      const previous = saved[id];
      const firstSeenAt = Math.min(previous?.firstSeenAt ?? Infinity, visit.firstSeenAt ?? Infinity);
      const restoredAt = Math.max(previous?.restoredAt ?? -Infinity, visit.restoredAt ?? -Infinity);
      const openedAt = Math.max(previous?.openedAt ?? -Infinity, visit.openedAt ?? -Infinity);
      saved[id] = {
        ...(Number.isFinite(firstSeenAt) && { firstSeenAt }),
        ...(Number.isFinite(restoredAt) && { restoredAt }),
        ...(Number.isFinite(openedAt) && { openedAt }),
      };
    }
    localStorage.setItem(historyKey(owner), JSON.stringify(saved));
  } catch {
    // Keep the current session usable if persistence fails.
  }
}

export function recordTryVisit(history: TryHistory, id: string, action: keyof Visit, nowMs: number): TryHistory {
  return { ...history, [id]: { ...history[id], [action]: nowMs } };
}

export function homeTryId(projectId: string, item: ReturnPlayable): string {
  return JSON.stringify([projectId, item.kind, item.kind === "version" ? item.versionId : item.href]);
}

export function rememberUndatedResults(digest: ReturnDigest, history: TryHistory, nowMs: number): TryHistory {
  let next = history;
  for (const project of digest.projects) {
    for (const item of project.playable) {
      if (item.kind === "version") continue;
      const id = homeTryId(project.projectId, item);
      if (!Number.isFinite(next[id]?.firstSeenAt)) next = recordTryVisit(next, id, "firstSeenAt", nowMs);
    }
  }
  return next;
}

export type HomeTryRow = {
  id: string;
  projectId: string;
  projectName: string;
  label: string;
  href: string;
  noteCount: number;
};

export function buildHomePortfolio(
  digest: ReturnDigest | null,
  decisions: readonly DecisionItem[],
  history: TryHistory,
  nowMs: number,
  runningProjects: ReadonlySet<string> = new Set(),
) {
  const active: HomeTryRow[] = [];
  const discovery: HomeTryRow[] = [];
  const watch: { projectId: string; name: string; running: boolean; held: boolean }[] = [];
  for (const project of digest?.projects ?? []) {
    const { projectId, name, status } = project;
    const running = Boolean(status.running) || runningProjects.has(projectId);
    if (running || status.held) watch.push({ projectId, name, running, held: status.held });
    for (const item of project.playable) {
      if (!item.href) continue;
      const id = homeTryId(projectId, item);
      const visit = history[id];
      if (Number.isFinite(visit?.openedAt)) continue;
      const createdAt = item.kind === "version" ? Date.parse(item.createdAt) : NaN;
      const since = [visit?.restoredAt, createdAt, visit?.firstSeenAt].find(Number.isFinite) ?? nowMs;
      const row = { id, projectId, projectName: name, label: item.label, href: item.href, noteCount: item.noteCount ?? 0 };
      (nowMs - since > DISCOVERY_AGE_MS ? discovery : active).push(row);
    }
  }
  return { decide: decisions, active, discovery, watch };
}
