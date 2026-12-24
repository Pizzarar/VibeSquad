import type { DecisionItem } from "./BoringDecisionDesk";
import type { FeatureRow } from "./featureTimelineLogic";
import { buildFeatureTimelineTiming, type FeatureRowTiming } from "./featureTimelineTiming.ts";
import type { ReturnDigest, ReturnPlayable } from "./returnDigest";
import type { SchedulerStatus } from "./shellV2Logic";
import type { WaitingRow } from "./proposalsWaiting";
import type { TeamView } from "./teams";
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
  /** Share already used: what the Home bar fills by. */
  usedPct: number;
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
      usedPct: 100 - leftPct,
      leftText: tightest.leftText,
      resetText: tightest.resetText,
      stale: Boolean(tightest.stale),
      tone,
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

export const HOME_FEATURES_VISIBLE = 6;

export type HomeFeatureState =
  | "frozen"
  | "blocked"
  | "needs you"
  | "needs your ok"
  | "try it"
  | "checking"
  | "building"
  | "built, not live yet"
  | "idle"
  | "ready to start";

export type HomeFeatureRow = {
  key: string;
  /** The key the Feature page opens by. Missing for results that only exist as a build to try. */
  featureKey?: string;
  name: string;
  state: HomeFeatureState;
  dotTone: "pink" | "amber" | "mint" | "hollow";
  rank: number;
  href?: string;
  tryRow?: HomeTryRow;
  /** The Decide entry this row waits on, when it is a proposal. */
  decideId?: string;
};

const FEATURE_RANK: Record<HomeFeatureState, number> = {
  frozen: 0,
  blocked: 0,
  "needs you": 1,
  "needs your ok": 2,
  "try it": 3,
  checking: 4,
  building: 5,
  "built, not live yet": 5.5,
  idle: 6,
  "ready to start": 7,
};

const FEATURE_DOT: Record<HomeFeatureState, HomeFeatureRow["dotTone"]> = {
  frozen: "pink",
  blocked: "pink",
  "needs you": "amber",
  "needs your ok": "amber",
  "try it": "amber",
  checking: "mint",
  building: "mint",
  "built, not live yet": "hollow",
  idle: "hollow",
  "ready to start": "hollow",
};

function normalizeFeatureName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * One Timeline row's state in Home's words, or null when it is finished. Follows categoryOfFeature in FeatureGantt.tsx,
 * so a feature is frozen or finished here exactly when it is there.
 */
function homeStateOf(row: FeatureRow, t: FeatureRowTiming | undefined): HomeFeatureState | null {
  if (row.state === "done") return null;
  if (row.state === "needs-owner") return /ready for you to try/i.test(row.ask?.text ?? row.reason ?? "") ? "try it" : "needs you";
  const stalled = t?.frozenMs !== null && t?.frozenMs !== undefined;
  if (stalled && !t?.neverStarted) return "frozen";
  if (stalled || row.state === "errored" || row.stopped) return "blocked";
  if (row.built) return "built, not live yet";
  if (t?.isChecking) return "checking";
  return row.state === "running" ? "building" : "idle";
}

/**
 * Derives a project card's feature rows directly from Timeline's pure builder
 * (buildFeatureTimelineTiming -> buildFeatureTimeline) plus unopened playable builds.
 * Never falls back to bare lane names and never issues any network request.
 * `scheduler` must be the project's own status (with its landing history), or landed work reads as stopped.
 */
export function buildProjectFeatureRows({
  projectId,
  scheduler,
  view,
  activeTryRows = [],
  pending = [],
  now,
}: {
  projectId: string;
  scheduler: SchedulerStatus | null;
  view?: TeamView | null;
  activeTryRows?: readonly HomeTryRow[];
  /** Plans waiting for the owner's OK in this project. */
  pending?: readonly WaitingRow[];
  now: number;
}): HomeFeatureRow[] {
  const pid = projectId.toLowerCase();
  const timing = buildFeatureTimelineTiming({
    status: scheduler,
    projectId,
    pending,
    views: view ? [view] : [],
    now,
    history: scheduler?.history ?? null,
  });
  const finishedKeys = new Set([...timing.finishedRows, ...timing.landedTodayRows].map(row => row.key));
  const rows: (HomeFeatureRow & { order: number })[] = [];
  const seenKeys = new Set<string>();
  const seenNames = new Set<string>();
  let order = 0;

  const push = (entry: Omit<HomeFeatureRow, "dotTone" | "rank">) => {
    if (seenKeys.has(entry.key)) return;
    const norm = normalizeFeatureName(entry.name);
    if (!norm) return;
    seenKeys.add(entry.key);
    seenNames.add(norm);
    rows.push({
      ...entry,
      dotTone: FEATURE_DOT[entry.state],
      rank: FEATURE_RANK[entry.state],
      order: order++,
    });
  };

  for (const row of [...timing.timeline.shown, ...timing.timeline.quiet]) {
    if (row.nameSource === "lane" || finishedKeys.has(row.key)) continue;
    const state = homeStateOf(row, timing.rows[row.key]);
    if (state) push({ key: row.key, featureKey: row.key, name: row.name, state });
  }

  for (const tryRow of activeTryRows) {
    if (tryRow.projectId.toLowerCase() !== pid) continue;
    const norm = normalizeFeatureName(tryRow.label);
    if (!norm || seenNames.has(norm)) continue;
    push({
      key: `try:${tryRow.id}`,
      name: tryRow.label,
      state: "try it",
      href: tryRow.href,
      tryRow,
    });
  }

  const workStateById = new Map<string, string>();
  for (const w of scheduler?.work ?? []) workStateById.set(w.workId.toLowerCase(), w.state.toLowerCase());
  const landedPromiseIds = new Set<string>();
  for (const p of scheduler?.promises ?? []) {
    if (p.project.toLowerCase() !== pid) continue;
    const landing = typeof p.landing === "string" ? p.landing.toLowerCase() : "";
    const pState = typeof p.state === "string" ? p.state.toLowerCase() : "";
    const linkedDone = Array.isArray(p.workIds) && p.workIds.length > 0
      && p.workIds.every(id => DONE_STATES.has(workStateById.get(id.toLowerCase()) ?? ""));
    if (landing === "landed" || DONE_STATES.has(pState) || linkedDone) {
      landedPromiseIds.add(p.proposalId.toLowerCase());
    }
  }

  for (const item of [...timing.timeline.approved, ...timing.timeline.coming]) {
    if (finishedKeys.has(item.key)) continue;
    if (item.source === "promise") {
      const pidMatch = item.key.match(/^work:promise:([^@]+)/i);
      if (pidMatch && landedPromiseIds.has(pidMatch[1].toLowerCase())) continue;
    }
    const rawState = (item.state ?? "").trim().toLowerCase();
    let state: HomeFeatureState = "ready to start";
    if (rawState === "blocked") state = "blocked";
    else if (item.awaitingOwnerOk) state = "needs your ok";
    else if (rawState === "held") state = "needs you";
    else if (rawState === "review" || rawState === "in-review" || rawState === "evidence-ready") state = "checking";
    else if (rawState === "in-progress" || rawState === "started") state = "building";
    push({ key: `coming:${item.key}`, featureKey: item.key, name: item.name, state, ...(state === "needs your ok" && { decideId: item.key }) });
  }

  rows.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return rows.map(({ order: _order, ...row }) => row);
}

export type ProjectStatusLine = {
  state: "error" | "held" | "running" | "idle" | "unknown";
  lead: string;
  needComma: boolean;
  needCount: number;
};

/**
 * Formats a project card's status line so it strictly agrees with the live running-agent
 * count and decision count ("N agents working" / "Building, N need you" only when true).
 */
export function resolveProjectStatusLine({
  projectErr,
  isHeld,
  runningAgents,
  hasBuildingWork,
  decideCount,
  asleep,
  runnerKnown = true,
}: {
  projectErr: boolean;
  isHeld: boolean;
  runningAgents: number;
  hasBuildingWork: boolean;
  decideCount: number;
  asleep?: boolean;
  runnerKnown?: boolean;
}): ProjectStatusLine {
  const safeNeed = Math.max(0, decideCount);
  if (projectErr) return { state: "error", lead: "Needs attention", needComma: false, needCount: safeNeed };
  if (isHeld) return { state: "held", lead: "On hold", needComma: false, needCount: safeNeed };
  if (!runnerKnown && !asleep) return { state: "unknown", lead: "Status unknown", needComma: false, needCount: safeNeed };
  if (runningAgents > 0) {
    if (hasBuildingWork && safeNeed > 0) {
      return { state: "running", lead: "Building", needComma: true, needCount: safeNeed };
    }
    return {
      state: "running",
      lead: `${runningAgents} ${runningAgents === 1 ? "agent" : "agents"} working`,
      needComma: false,
      needCount: safeNeed,
    };
  }
  return { state: "idle", lead: asleep ? "Asleep" : "Idle", needComma: false, needCount: safeNeed };
}
