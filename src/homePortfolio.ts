import type { DecisionItem } from "./BoringDecisionDesk";
import type { ReturnDigest, ReturnPlayable } from "./returnDigest";
import type { SchedulerStatus } from "./shellV2Logic";
import type { BoxBar, BoxStatus } from "./usageHelpers";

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

export type PromisedProgress = { pct: number | null; done: number; total: number };

const DONE_STATES = new Set(["done", "landed", "merged"]);

/** Computes % of authorized promises built from SchedulerStatus. Returns pct=null when no promises are tracked. */
export function computePromisedProgress(scheduler: SchedulerStatus | null): PromisedProgress {
  const promises = scheduler?.promises;
  if (!scheduler || !Array.isArray(promises) || promises.length === 0) {
    return { pct: null, done: 0, total: 0 };
  }
  const workState = new Map<string, string>();
  for (const w of scheduler.work) workState.set(w.workId, w.state.toLowerCase());
  let done = 0;
  for (const p of promises) {
    const landing = typeof p.landing === "string" ? p.landing.toLowerCase() : "";
    const state = typeof p.state === "string" ? p.state.toLowerCase() : "";
    const linkedDone = Array.isArray(p.workIds) && p.workIds.length > 0
      && p.workIds.every(id => DONE_STATES.has(workState.get(id) ?? ""));
    if (landing === "landed" || DONE_STATES.has(state) || linkedDone) done += 1;
  }
  return { pct: Math.round((done / promises.length) * 100), done, total: promises.length };
}

/** Sums recorded USD spend across scheduler work rows (falling back to project agentSpend). Returns null if none recorded. */
export function computePortfolioSpend(scheduler: SchedulerStatus | null): number | null {
  if (!scheduler) return null;
  let workTotal = 0;
  let seenWork = false;
  for (const w of scheduler.work) {
    const usd = w.spend?.usd;
    if (typeof usd === "number" && Number.isFinite(usd) && usd >= 0) {
      workTotal += usd;
      seenWork = true;
    }
  }
  if (seenWork) return workTotal;
  let agentTotal = 0;
  let seenAgent = false;
  for (const proj of Object.values(scheduler.projects)) {
    for (const row of proj.agentSpend ?? []) {
      if (typeof row.usd === "number" && Number.isFinite(row.usd) && row.usd >= 0) {
        agentTotal += row.usd;
        seenAgent = true;
      }
    }
  }
  return seenAgent ? agentTotal : null;
}

export type HomeAwayRow = {
  key: string;
  projectId: string;
  projectName: string;
  kind: "pass" | "merge";
  at: string;
  text: string;
};

/** Flattens and sorts real "While you were away" change entries from ReturnDigest (newest first). */
export function recentAwayEntries(digest: ReturnDigest | null, limit = 5): HomeAwayRow[] {
  if (!digest?.projects?.length) return [];
  const rows: (HomeAwayRow & { ts: number })[] = [];
  for (const project of digest.projects) {
    for (const change of project.changes ?? []) {
      for (const entry of change.entries ?? []) {
        if (!entry.text) continue;
        const parsed = Date.parse(entry.at);
        const ts = Number.isFinite(parsed) ? parsed : 0;
        rows.push({
          key: `${project.projectId}:${entry.kind}:${entry.at}:${entry.text}`,
          projectId: project.projectId,
          projectName: project.name,
          kind: entry.kind,
          at: entry.at,
          text: entry.text,
          ts,
        });
      }
    }
  }
  rows.sort((a, b) => b.ts - a.ts);
  return rows.slice(0, limit).map(({ ts: _ts, ...row }) => row);
}

/** Human-readable elapsed wait duration from a real timestamp, or null when timestamp is missing/invalid. */
export function formatWaitingDuration(sinceMs: number | null | undefined, nowMs: number): string | null {
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs) || sinceMs <= 0 || sinceMs > nowMs) return null;
  const mins = Math.floor((nowMs - sinceMs) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export type HomeLimitBoxInput = {
  id: string;
  label: string;
  status: BoxStatus;
  bars: readonly Pick<BoxBar, "kind" | "window" | "leftPct" | "leftText" | "resetText" | "stale">[];
};

export type HomeLimitRow = {
  id: string;
  label: string;
  window: string;
  leftPct: number;
  leftText: string;
  resetText: string;
  stale: boolean;
  tone: "pink" | "amber" | "mint";
};

/** Selects the tightest real limit bar per active provider box for Home's compact Limits panel. */
export function homeLimitsRows(boxes: readonly HomeLimitBoxInput[], limit = 4): HomeLimitRow[] {
  const rows: HomeLimitRow[] = [];
  for (const box of boxes) {
    if (box.status === "off" || box.status === "not installed") continue;
    const limitBars = box.bars.filter(b => b.kind === "limit");
    if (!limitBars.length) continue;
    const tightest = limitBars.reduce((min, b) => (b.leftPct < min.leftPct ? b : min), limitBars[0]);
    const leftPct = Math.round(Math.max(0, Math.min(100, tightest.leftPct)));
    const tone: HomeLimitRow["tone"] = leftPct < 20 ? "pink" : leftPct < 50 ? "amber" : "mint";
    rows.push({
      id: box.id,
      label: box.label,
      window: tightest.window,
      leftPct,
      leftText: tightest.leftText,
      resetText: tightest.resetText,
      stale: Boolean(tightest.stale),
      tone,
    });
    if (rows.length >= limit) break;
  }
  return rows;
}
