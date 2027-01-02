import { UNASSIGNED_TEAM_ID } from "./identity.ts";
import { isAndroidUserAgent, isPhoneShell } from "./phoneShell.ts";
import { readSkin, readSkinChoice } from "./skin.ts";
import type { WaitingRow } from "./proposalsWaiting";
import { parseTaskCompletion, taskCommit, type TaskCompletion } from "../server/task-completion.mjs";

// Shell v2 (PLAN_DESK_SHELL_V2 U3): pure logic for the frame toggle, plain mode, the spend pill,
// the Promise track and one-tap Hold. The shell is a frame over the same data and routes: nothing
// here dispatches, schedules or authorizes. Only the hold helpers describe scheduler writes, and
// those are the existing /scheduler/hold and /scheduler/unhold routes.
import type { LaneProposalStage, StudioLaneStages } from "./laneStage";

export type ShellMode = "classic" | "v2";
export const SHELL_KEY = "vs.shell";
export const PLAIN_KEY = "vs.plain";
export const SHELL_EVENT = "vs:shell-changed";
/** A surface picked a scheduled card (detail.workId). The shell makes it the selected card, the one Hold card / Lift act on.
 *  The removed Promise track column used to set it; since 12-22 the Timeline board publishes it (idea-3140). */
export const SHELL_SELECT_CARD_EVENT = "vs:shell-select-card";
export function publishShellCard(workId: string, title?: string) {
  if (typeof window !== "undefined") {
    const cleanTitle = typeof title === "string" ? title.trim() : "";
    window.dispatchEvent(new CustomEvent(SHELL_SELECT_CARD_EVENT, { detail: { workId, ...(cleanTitle ? { title: cleanTitle } : {}) } }));
  }
}
export const PLAIN_EVENT = "vs:plain-changed";
export const SCHEDULER_STATUS_PATH = "/__vibesquad/scheduler/status";
/** idea-3140: a hold or lift settled. Every scheduler reader (the shell feed, the Timeline Board) refetches at once instead of on its 30s poll. */
export const SCHEDULER_CHANGED_EVENT = "vs:scheduler-changed";

/** Weird-layer slot contract for @art U7 (docs/PLAN_DESK_SHELL_V2.md). U3 reserves the boxes and leaves them empty. */
export const WEIRD_SLOTS = {
  mascot: { width: 40, height: 40, extra: 24 },
  chrome: { height: 6 },
  stamp: { width: 72, height: 20 },
  vignette: { width: 160, height: 120 },
  /** Mounted by @mod U5 in the Cast drawer; U3 only names it. */
  statbar: { height: 8 },
} as const;
export type WeirdSlot = keyof typeof WEIRD_SLOTS;

const store = () => {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
};
const announce = (name: string) => {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new Event(name));
};

let unsavedShell: ShellMode | null = null;
const isPhoneViewport = () => typeof window !== "undefined" && isPhoneShell(isAndroidUserAgent(), window.innerWidth);

/** Another tab saved a shell choice (or cleared storage, key null): that newer choice replaces one only this tab remembered. */
export function onShellStorage(event: Pick<StorageEvent, "key">) {
  if (event.key === SHELL_KEY || event.key === null) unsavedShell = null;
}

export function readShell(): ShellMode {
  if (unsavedShell !== null) return unsavedShell;
  try {
    const saved = store()?.getItem(SHELL_KEY);
    if (saved === "v2" || saved === "classic") return saved;
  } catch { /* unreadable counts as unset */ }
  return isPhoneViewport() && readSkinChoice() ? "v2" : "classic";
}

/** Frame toggle only: one localStorage write and a local event. Saves explicit "classic" so it survives reload on phones. Never a network call. */
export function writeShell(mode: ShellMode) {
  try {
    const s = store();
    if (!s) throw new Error("unavailable");
    s.setItem(SHELL_KEY, mode);
    unsavedShell = null;
  } catch {
    unsavedShell = mode;
  }
  announce(SHELL_EVENT);
}

export function readPlain(): boolean {
  try { return store()?.getItem(PLAIN_KEY) === "1"; } catch { return false; }
}

/** Mirrors vs.plain onto html[data-plain="1"]. Slots keep their size; only their contents hide. */
export function applyPlain(on = readPlain()) {
  if (typeof document === "undefined") return;
  if (on) document.documentElement.dataset.plain = "1";
  else delete document.documentElement.dataset.plain;
}

export function writePlain(on: boolean) {
  try {
    if (on) store()?.setItem(PLAIN_KEY, "1");
    else store()?.removeItem(PLAIN_KEY);
  } catch {}
  applyPlain(on);
  announce(PLAIN_EVENT);
}

type Amounts = { units?: number; tokens?: number; usd?: number; minutes?: number };
type Limit = { maxUsd?: number; maxTokens?: number } | null;
/** `ts` is written by the server on each dispatch attempt (server/studio-scheduler.mjs): when it was dispatched, not when work began. */
export type DispatchAttempt = { profile?: string; agentId?: string; outcome?: string; ts?: string; family?: string | null };
type AgentSpend = { agent: string; usd: number };

export type SchedulerWork = {
  workId: string; project: string; lane: string; state: string; kind?: string;
  waveNumber?: number; dispatch?: { attempts?: DispatchAttempt[]; status?: string; reason?: string | null };
  /** Written by retireWork (server/studio-scheduler.mjs): the wave loop's outcome and its reason code (idea-3420). */
  retired?: { outcome?: string; reason?: string | null; reasonCode?: string | null; ts?: string } | null;
  writerProvenance?: { sha?: string; family?: string | null }[];
  promiseRef?: string | null; nextAction?: string | null; spend?: Amounts; spendingLimit?: Limit;
  /** Recorded dependency ids (work ids or proposal refs). Already sent verbatim by /scheduler/status. */
  dependencies?: string[];
  /** Optional deadline timestamp recorded on the work item. */
  deadlineAt?: string | null;
  /** Free text, often empty. Set when work is blocked. */
  blockReason?: string | null; createdAt?: string; updatedAt?: string; resumedAt?: string | null;
  publish?: { state?: string; sha?: string; startedAt?: string; finishedAt?: string } | null;
  /** Scheduler history. A hold or park writes one with actor "scheduler", ts = heldAt/parkedAt and the reason as its summary. */
  checkpoints?: { id?: string; ts?: string; summary?: string; actor?: string }[]; heldAt?: string; parkedAt?: string;
};
export type SchedulerProject = {
  project?: string; held?: boolean; heldAt?: string | null; posture?: string; spendingLimit?: Limit;
  waveNumber?: number; kickoffCount?: number;
  today?: { landed?: number; hitsFixed?: number; decided?: number };
  agentSpend?: AgentSpend[];
};
/** Optional read model: an authorized Promise, with workIds filled once a lead has started work. No work row is implied. */
export type SchedulerPromise = {
  project: string; lane: string; proposalId: string; title?: string; revision?: number; authorizedAt?: string;
  kind?: string; spendingLimit?: Limit; deadlineAt?: string | null; state?: string; workIds?: string[];
  /** Verified wave.units ids matching this promise's workIds and project/lane (absent on older payloads -> undefined, distinct from []). */
  unitIds?: string[];
  /** Optional recorded dependency ids passed through read-only from the proposal/promise store. */
  dependencies?: string[]; dependsOn?: string[];
  /** idea-3479: a lead's landing stamp on this revision ("landed" | "part-landed"), with its merge commit. */
  landing?: string; landedSha?: string; landedAt?: string;
};
export type RunningVersionState = "checked" | "unknown" | "not-applicable";
export type LaneUnitCodeState = "found" | "missing" | "unknown";
/** Optional read model: next open units per lane, keyed "<project>/<lane>" (docs/lanes/<lane>/TASKS.json), capped server-side. */
export type SchedulerLaneNextUnit = {
  id: string; goal: string; status: string; dependsOn?: string[];
  commit?: string;
  completion?: TaskCompletion;
  /** The feature this unit is a piece of, and the branch it is built on, as recorded in TASKS.json. */
  feature?: string; branch?: string;
  /** Whether the unit is explicitly held in TASKS.json. */
  hold?: boolean;
  /** Server-verified code lookup for a `done` unit (never set when unverified). */
  codeState?: LaneUnitCodeState;
  /** Whether the unit's recorded merge commit is contained in the server's running version. */
  inRunningVersion?: boolean | "unknown";
};
/** Optional read model: blocked units per lane, keyed like laneNext, capped at LANE_BLOCKED_CAP; laneBlockedTotal holds the uncapped count per key. */
export const LANE_BLOCKED_CAP = 10;
export type SchedulerLaneBlockedUnit = { id: string; goal: string; reason: string; feature?: string; needsOwner?: boolean };
/** Optional read model: read-only timeline unit history from agent logs and git merges (server/timeline-history.mjs). */
export type TimelineHistoryUnit = {
  unit: string;
  feature: string | null;
  kind: string | null;
  writerStartAt: number | null;
  lastEventAt: number | null;
  landedAt: number | null;
  landedSha: string | null;
  /** Newest commit of the unit that master lacks. Absent when there is none. */
  builtAt?: number | null;
  /** A review or check copy: no builder ran in it and it has no commits of its own. */
  nothingToLand?: boolean;
  /** Whether `landedSha` is contained in the server's running version: true (live), false (not running yet), or "unknown". */
  inRunningVersion?: boolean | "unknown";
  /** Optional recorded attempt/revision links when emitted by a history producer. */
  workId?: string | null;
  runId?: string | null;
  attemptId?: string | null;
  agentId?: string | null;
  promiseId?: string | null;
  revision?: number | string | null;
};
/** An agent whose events after workAt, up to seenAt, are only label bookkeeping. Anything newer than seenAt is unknown and counts as work. */
export type TimelineLabelOnly = { agentId: string; workAt: number; seenAt: number };
export type TimelineHistory = {
  generatedAt: number;
  units: TimelineHistoryUnit[];
  labelOnly?: TimelineLabelOnly[];
  /** How the server checked landings against its boot running version. */
  runningVersionState?: RunningVersionState;
  /** Per-workId landing containment check for published/merged work items. */
  workRunning?: Record<string, boolean | "unknown">;
};
export type SchedulerReviewVerdict = {
  line: string;
  at: number;
  doneAt?: number;
  branch?: string;
  profile?: string;
  unit?: string;
  assignedTip?: string;
  attempt?: string;
  startedAt?: number;
  chainScope?: string | { ok: boolean; reason?: string; scope?: string };
};

export type ReviewVerdictCache = {
  projectId: string;
  rev: string;
  map: Record<string, SchedulerReviewVerdict> | undefined;
};

export function emptyReviewVerdictCache(projectId = ""): ReviewVerdictCache {
  return { projectId, rev: "", map: undefined };
}

export function reviewVerdictDoneAt(rec: Pick<SchedulerReviewVerdict, "at" | "doneAt">): number {
  return typeof rec.doneAt === "number" && Number.isFinite(rec.doneAt) && rec.doneAt >= 0 ? rec.doneAt : rec.at;
}
export type SchedulerStatus = {
  projects: Record<string, SchedulerProject>; work: SchedulerWork[]; promises?: SchedulerPromise[];
  laneNext?: Record<string, SchedulerLaneNextUnit[]>;
  /** Units that name a feature and are not in laneNext: next-up past its cap, blocked, finished. Keyed like laneNext; only a feature's pieces read them. */
  laneFeatureUnits?: Record<string, SchedulerLaneNextUnit[]>;
  laneBlocked?: Record<string, SchedulerLaneBlockedUnit[]>;
  laneBlockedTotal?: Record<string, number>;
  /** Optional read model: newest attested verdict line per reviewer agent id from the Squad log. */
  reviewVerdicts?: Record<string, SchedulerReviewVerdict>;
  /** Content hash of the project's merged reviewVerdicts map when verdictsRev was requested. */
  reviewVerdictsRev?: string;
  /** True on the client when the latest verdicts poll did not return a usable map or matching rev. */
  reviewVerdictsStale?: boolean;
  history?: TimelineHistory | null;
  /** The Overlord ignored two nudges with recorded work open: when work stopped (ISO) and what is left. */
  workStopped?: { since: string; left: string[] };
};
/** Client-only id prefix for an authorized Promise that has no scheduler row yet. Never sent to hold/unhold. */
export const AUTHORIZED_WORK_PREFIX = "promise:";

const same = (a: string | null | undefined, b: string | null | undefined) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0);

const str = (x: unknown) => (typeof x === "string" ? x : undefined);
/** Read the optional promises[] list one entry at a time: a wrong-typed optional field is dropped, never kept to crash a reader later. */
function parsePromises(raw: unknown): SchedulerPromise[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SchedulerPromise[] = [];
  for (const p of raw as Record<string, unknown>[]) {
    if (!p || typeof p !== "object" || typeof p.project !== "string" || typeof p.lane !== "string" || typeof p.proposalId !== "string") continue;
    const title = str(p.title)?.trim();
    const limit = p.spendingLimit && typeof p.spendingLimit === "object" && !Array.isArray(p.spendingLimit) ? p.spendingLimit as Limit : undefined;
    out.push({
      project: p.project, lane: p.lane, proposalId: p.proposalId,
      ...(title ? { title } : {}),
      ...(typeof p.revision === "number" && Number.isFinite(p.revision) ? { revision: p.revision } : {}),
      ...(str(p.authorizedAt) ? { authorizedAt: str(p.authorizedAt) } : {}),
      ...(str(p.kind) ? { kind: str(p.kind) } : {}),
      ...(limit ? { spendingLimit: limit } : {}),
      ...(p.deadlineAt === null || typeof p.deadlineAt === "string" ? { deadlineAt: p.deadlineAt as string | null } : {}),
      ...(str(p.state) ? { state: str(p.state) } : {}),
      ...(Array.isArray(p.workIds) ? { workIds: p.workIds.filter((id): id is string => typeof id === "string") } : {}),
      ...(Array.isArray(p.unitIds) && p.unitIds.every((id): id is string => typeof id === "string" && id.trim().length > 0) ? { unitIds: [...p.unitIds] } : {}),
      ...(Array.isArray(p.dependencies) ? { dependencies: p.dependencies.filter((id): id is string => typeof id === "string" && !!id.trim()).map(id => id.trim()) } : {}),
      ...(Array.isArray(p.dependsOn) ? { dependsOn: p.dependsOn.filter((id): id is string => typeof id === "string" && !!id.trim()).map(id => id.trim()) } : {}),
      ...(str(p.landing) ? { landing: str(p.landing) } : {}),
      ...(str(p.landedSha) ? { landedSha: str(p.landedSha) } : {}),
      ...(str(p.landedAt) ? { landedAt: str(p.landedAt) } : {}),
    });
  }
  return out;
}

/** Read a list of units per lane, dropping entries without an id or goal and wrong-typed optional fields. */
function parseRunningFlag(x: unknown): boolean | "unknown" | undefined {
  return typeof x === "boolean" || x === "unknown" ? x : undefined;
}
function parseLaneUnits(raw: unknown): Record<string, SchedulerLaneNextUnit[]> {
  const out: Record<string, SchedulerLaneNextUnit[]> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [lane, units] of Object.entries(raw)) {
    const kept = Array.isArray(units) ? units.filter((u): u is SchedulerLaneNextUnit => !!u && typeof u.id === "string"
      && typeof u.goal === "string").map(u => {
        const dependsOn = Array.isArray(u.dependsOn) ? u.dependsOn.filter((d): d is string => typeof d === "string" && !!d.trim()).map(d => d.trim()) : [];
        const feature = str(u.feature)?.trim(), branch = str(u.branch)?.trim();
        const codeState = u.codeState === "found" || u.codeState === "missing" || u.codeState === "unknown" ? u.codeState : undefined;
        const inRunningVersion = parseRunningFlag(u.inRunningVersion);
        const status = typeof u.status === "string" && u.status.trim() ? u.status.trim().toLowerCase() : "todo";
        const completion = status === "done" ? parseTaskCompletion(u.completion) : undefined;
        const commit = completion ? taskCommit(u.commit) : undefined;
        return {
          id: u.id, goal: u.goal, status,
          ...(dependsOn.length ? { dependsOn } : {}), ...(feature ? { feature } : {}), ...(branch ? { branch } : {}),
          ...(u.hold === true ? { hold: true } : {}),
          ...(commit ? { commit } : {}), ...(completion ? { completion } : {}),
          ...(codeState ? { codeState } : {}), ...(inRunningVersion !== undefined ? { inRunningVersion } : {}),
        };
      }) : [];
    if (kept.length) out[lane] = kept;
  }
  return out;
}

/** Apply a /scheduler/status verdict response to the per-project cache without losing state on older/partial responses. */
export function applyReviewVerdictsResponse(
  prev: ReviewVerdictCache,
  projectId: string,
  status: Pick<SchedulerStatus, "reviewVerdicts" | "reviewVerdictsRev">,
): { cache: ReviewVerdictCache; statusPatch: { reviewVerdicts?: Record<string, SchedulerReviewVerdict>; reviewVerdictsStale: boolean } } {
  const base = prev.projectId === projectId ? prev : emptyReviewVerdictCache(projectId);
  if (status.reviewVerdicts !== undefined) {
    const rev = typeof status.reviewVerdictsRev === "string" ? status.reviewVerdictsRev : "";
    const cache: ReviewVerdictCache = { projectId, rev, map: status.reviewVerdicts };
    return { cache, statusPatch: { reviewVerdicts: cache.map, reviewVerdictsStale: false } };
  }
  if (base.rev && status.reviewVerdictsRev === base.rev && base.map !== undefined) {
    return { cache: base, statusPatch: { reviewVerdicts: base.map, reviewVerdictsStale: false } };
  }
  // A different advertised revision invalidates the cached map. Ask for a full snapshot on the next poll.
  if (status.reviewVerdictsRev) {
    return {
      cache: emptyReviewVerdictCache(projectId),
      statusPatch: { reviewVerdicts: undefined, reviewVerdictsStale: true },
    };
  }
  // Older servers and failed reads omit both fields. Keep the last snapshot marked stale.
  const cache: ReviewVerdictCache = base.rev ? { projectId, rev: "", map: base.map } : base;
  return { cache, statusPatch: { reviewVerdicts: cache.map, reviewVerdictsStale: true } };
}

/** Build the /scheduler/status URL; never sends verdictsRev without a scoped project. */
export function timelineSchedulerQuery(opts: {
  projectId: string;
  includeProjectParam: boolean;
  includeVerdicts: boolean;
  verdictsRev?: string;
}): { query: string; url: string; sendVerdicts: boolean } {
  const sendProject = opts.includeProjectParam && Boolean(opts.projectId);
  const sendVerdicts = opts.includeVerdicts && sendProject;
  const qs = new URLSearchParams();
  if (sendProject) qs.set("project", opts.projectId);
  if (sendVerdicts) {
    const rev = typeof opts.verdictsRev === "string" ? opts.verdictsRev.trim() : "";
    qs.set("verdictsRev", rev);
  }
  const query = qs.toString();
  return { query, url: query ? `${SCHEDULER_STATUS_PATH}?${query}` : SCHEDULER_STATUS_PATH, sendVerdicts };
}

/** Tolerant read of a /scheduler/status body; null when it is not one. */
export function parseSchedulerStatus(body: unknown): SchedulerStatus | null {
  const b = body as { projects?: unknown; work?: unknown } | null;
  if (!b || typeof b !== "object" || !Array.isArray(b.work)) return null;
  const projects = b.projects && typeof b.projects === "object" ? b.projects as Record<string, SchedulerProject> : {};
  const work = (b.work as SchedulerWork[]).filter(w => w && typeof w.workId === "string" && typeof w.project === "string"
    && typeof w.lane === "string" && typeof w.state === "string");
  const promises = parsePromises((body as { promises?: unknown }).promises);
  const stopped = (body as { workStopped?: { since?: unknown; left?: unknown } | null }).workStopped;
  const laneNext = parseLaneUnits((body as { laneNext?: unknown }).laneNext);
  const laneFeatureUnits = parseLaneUnits((body as { laneFeatureUnits?: unknown }).laneFeatureUnits);
  const rawBlocked = (body as { laneBlocked?: unknown }).laneBlocked;
  const laneBlocked: Record<string, SchedulerLaneBlockedUnit[]> = {};
  if (rawBlocked && typeof rawBlocked === "object" && !Array.isArray(rawBlocked)) {
    for (const [lane, units] of Object.entries(rawBlocked)) {
      const kept = Array.isArray(units) ? units.filter((u): u is SchedulerLaneBlockedUnit => !!u && typeof u.id === "string" && !!u.id
        && typeof u.goal === "string").slice(0, LANE_BLOCKED_CAP).map(u => {
          const feature = typeof u.feature === "string" ? u.feature.trim() : "";
          return {
            id: u.id, goal: u.goal, reason: typeof u.reason === "string" ? u.reason : "",
            ...(feature ? { feature } : {}),
            ...(u.needsOwner === true ? { needsOwner: true } : {}),
          };
        }) : [];
      if (kept.length) laneBlocked[lane] = kept;
    }
  }
  const rawTotal = (body as { laneBlockedTotal?: unknown }).laneBlockedTotal;
  const laneBlockedTotal: Record<string, number> = {};
  if (rawTotal && typeof rawTotal === "object" && !Array.isArray(rawTotal)) {
    for (const [lane, n] of Object.entries(rawTotal)) if (typeof n === "number" && Number.isFinite(n) && n >= 0) laneBlockedTotal[lane] = Math.floor(n);
  }
  const rawReviewVerdicts = (body as { reviewVerdicts?: unknown }).reviewVerdicts;
  const hasReviewVerdicts = rawReviewVerdicts !== null && typeof rawReviewVerdicts === "object" && !Array.isArray(rawReviewVerdicts);
  const reviewVerdicts: Record<string, SchedulerReviewVerdict> = {};
  let droppedAllInvalidVerdicts = false;
  if (hasReviewVerdicts) {
    const rawEntries = Object.entries(rawReviewVerdicts);
    for (const [id, entry] of rawEntries) {
      if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const e = entry as { line?: unknown; at?: unknown; doneAt?: unknown; branch?: unknown; profile?: unknown; unit?: unknown; assignedTip?: unknown; attempt?: unknown; startedAt?: unknown; chainScope?: unknown };
      if (typeof e.line !== "string" || !e.line.trim() || /[\r\n]/.test(e.line)) continue;
      if (typeof e.at !== "number" || !Number.isFinite(e.at) || e.at < 0) continue;
      const doneAt = typeof e.doneAt === "number" && Number.isFinite(e.doneAt) && e.doneAt >= 0 && e.doneAt !== e.at ? e.doneAt : undefined;
      const branch = typeof e.branch === "string" && e.branch.trim() ? e.branch.trim() : undefined;
      const profile = typeof e.profile === "string" && e.profile.trim() ? e.profile.trim() : undefined;
      const unit = typeof e.unit === "string" && e.unit.trim() ? e.unit.trim() : undefined;
      const assignedTip = typeof e.assignedTip === "string" && e.assignedTip.trim() ? e.assignedTip.trim().toLowerCase() : undefined;
      const attempt = typeof e.attempt === "string" && e.attempt.trim() ? e.attempt.trim() : undefined;
      const startedAt = typeof e.startedAt === "number" && Number.isFinite(e.startedAt) && e.startedAt >= 0 ? e.startedAt : undefined;
      const chainScope = typeof e.chainScope === "string" && e.chainScope.trim().toLowerCase() === "ordinary" ? "ordinary" : undefined;
      reviewVerdicts[id] = {
        line: e.line,
        at: e.at,
        ...(doneAt !== undefined ? { doneAt } : {}),
        ...(branch ? { branch } : {}),
        ...(profile ? { profile } : {}),
        ...(unit ? { unit } : {}),
        ...(assignedTip ? { assignedTip } : {}),
        ...(attempt ? { attempt } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(chainScope ? { chainScope } : {}),
      };
    }
    if (rawEntries.length > 0 && Object.keys(reviewVerdicts).length === 0) droppedAllInvalidVerdicts = true;
  }
  const rawReviewVerdictsRev = (body as { reviewVerdictsRev?: unknown }).reviewVerdictsRev;
  const reviewVerdictsRev = typeof rawReviewVerdictsRev === "string" && rawReviewVerdictsRev.trim() ? rawReviewVerdictsRev.trim() : undefined;
  const rawHistory = (body as { history?: unknown }).history;
  const history = parseTimelineHistory(rawHistory);
  return {
    projects, work,
    ...(promises?.length ? { promises } : {}),
    ...(Object.keys(laneNext).length ? { laneNext } : {}),
    ...(Object.keys(laneFeatureUnits).length ? { laneFeatureUnits } : {}),
    ...(Object.keys(laneBlocked).length ? { laneBlocked } : {}),
    ...(Object.keys(laneBlockedTotal).length ? { laneBlockedTotal } : {}),
    ...(hasReviewVerdicts && !droppedAllInvalidVerdicts ? { reviewVerdicts } : {}),
    ...(reviewVerdictsRev ? { reviewVerdictsRev } : {}),
    ...(history !== undefined ? { history } : {}),
    ...(typeof stopped?.since === "string" && Array.isArray(stopped.left)
      ? { workStopped: { since: stopped.since, left: stopped.left.filter((x): x is string => typeof x === "string" && !!x) } } : {}),
  };
}

/** "Work stopped at 11:46 PM: Usage page (+2 more)", or null. With a project: "Work stopped in VibeSquad at ...". A stop more than 20 hours old names its day too. */
export function workStoppedText(note: SchedulerStatus["workStopped"], now: number, project?: string): string | null {
  const at = Date.parse(note?.since ?? "");
  if (!note?.left.length || !Number.isFinite(at)) return null;
  const when = new Date(at).toLocaleString("en-US", { ...(now - at > 20 * 3_600_000 ? { weekday: "short" } : {}), hour: "numeric", minute: "2-digit" });
  return `Work stopped${project ? ` in ${project}` : ""} at ${when}: ${note.left[0]}${note.left.length > 1 ? ` (+${note.left.length - 1} more)` : ""}`;
}

/** Home's lines, one per stopped project. They name their project only when more than one shows. */
export function workStoppedNotes(projects: { id: string; name: string; note?: SchedulerStatus["workStopped"] }[], now: number): { id: string; text: string }[] {
  const stopped = projects.filter((p) => workStoppedText(p.note, now));
  return stopped.map((p) => ({ id: p.id, text: workStoppedText(p.note, now, stopped.length > 1 ? p.name : undefined)! }));
}

const finiteOrNull = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const strOrNull = (x: unknown): string | null => (typeof x === "string" && x ? x : null);

function parseTimelineHistory(raw: unknown): TimelineHistory | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as { generatedAt?: unknown; units?: unknown; labelOnly?: unknown; runningVersionState?: unknown; workRunning?: unknown };
  if (typeof r.generatedAt !== "number" || !Number.isFinite(r.generatedAt) || !Array.isArray(r.units)) return undefined;
  const units: TimelineHistoryUnit[] = [];
  for (const u of r.units as Record<string, unknown>[]) {
    if (!u || typeof u !== "object" || typeof u.unit !== "string" || !u.unit) continue;
    const workId = strOrNull(u.workId);
    const runId = strOrNull(u.runId);
    const attemptId = strOrNull(u.attemptId);
    const agentId = strOrNull(u.agentId);
    const promiseId = strOrNull(u.promiseId);
    const builtAt = finiteOrNull(u.builtAt);
    const inRunningVersion = parseRunningFlag(u.inRunningVersion);
    const revision = finiteOrNull(u.revision) ?? strOrNull(typeof u.revision === "string" ? u.revision.trim() : u.revision);
    units.push({
      unit: u.unit,
      feature: strOrNull(u.feature),
      kind: strOrNull(u.kind),
      writerStartAt: finiteOrNull(u.writerStartAt),
      lastEventAt: finiteOrNull(u.lastEventAt),
      landedAt: finiteOrNull(u.landedAt),
      landedSha: strOrNull(u.landedSha),
      ...(builtAt !== null ? { builtAt } : {}),
      ...(u.nothingToLand === true ? { nothingToLand: true } : {}),
      ...(inRunningVersion !== undefined ? { inRunningVersion } : {}),
      ...(workId ? { workId } : {}),
      ...(runId ? { runId } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(promiseId ? { promiseId } : {}),
      ...(revision !== null ? { revision } : {}),
    });
  }
  const labelOnly = (Array.isArray(r.labelOnly) ? r.labelOnly as Record<string, unknown>[] : []).flatMap(l => {
    const agentId = strOrNull(l?.agentId), workAt = finiteOrNull(l?.workAt), seenAt = finiteOrNull(l?.seenAt);
    return agentId && workAt !== null && seenAt !== null ? [{ agentId, workAt, seenAt }] : [];
  });
  const runningVersionState = r.runningVersionState === "checked" || r.runningVersionState === "unknown" || r.runningVersionState === "not-applicable"
    ? r.runningVersionState : undefined;
  let workRunning: Record<string, boolean | "unknown"> | undefined;
  if (r.workRunning && typeof r.workRunning === "object" && !Array.isArray(r.workRunning)) {
    const parsed: Record<string, boolean | "unknown"> = {};
    for (const [k, v] of Object.entries(r.workRunning as Record<string, unknown>)) {
      const f = parseRunningFlag(v);
      if (k && f !== undefined) parsed[k] = f;
    }
    if (Object.keys(parsed).length) workRunning = parsed;
  }
  return {
    generatedAt: r.generatedAt,
    units,
    ...(labelOnly.length ? { labelOnly } : {}),
    ...(runningVersionState ? { runningVersionState } : {}),
    ...(workRunning ? { workRunning } : {}),
  };
}

const workOf = (status: SchedulerStatus | null, projectId: string | null) =>
  (status?.work ?? []).filter(w => !projectId || same(w.project, projectId));

export type SpendSummary = { usd: number; tokens: number; capUsd: number | null; capTokens: number | null };

/**
 * Display only. Spent is the scheduler's recorded work spend. The cap is the project's spending limit when one
 * is set, else the sum of the per-work caps that exist (null when none does).
 */
export function spendSummary(status: SchedulerStatus | null, projectId: string | null): SpendSummary | null {
  if (!status) return null;
  const work = workOf(status, projectId);
  const sum = (pick: (w: SchedulerWork) => unknown) => work.reduce((total, w) => total + num(pick(w)), 0);
  const projectLimit = projectId ? status.projects[projectId.toLowerCase()]?.spendingLimit : null;
  const cap = (key: "maxUsd" | "maxTokens") => {
    if (typeof projectLimit?.[key] === "number") return projectLimit[key] as number;
    const caps = work.map(w => w.spendingLimit?.[key]).filter((x): x is number => typeof x === "number");
    return caps.length ? caps.reduce((a, b) => a + b, 0) : null;
  };
  return { usd: sum(w => w.spend?.usd), tokens: sum(w => w.spend?.tokens), capUsd: cap("maxUsd"), capTokens: cap("maxTokens") };
}

/** True once the scheduler has actually recorded spend for this work. Nothing recorded is "no data", not "$0". */
export function hasRecordedSpend(status: SchedulerStatus | null, projectId: string | null): boolean {
  return workOf(status, projectId).some(w => {
    const spend = w.spend;
    return !!spend && ((typeof spend.usd === "number" && Number.isFinite(spend.usd) && spend.usd >= 0)
      || (typeof spend.tokens === "number" && Number.isFinite(spend.tokens) && spend.tokens >= 0));
  });
}

export function formatUsd(usd: number): string {
  return usd >= 100 || Number.isInteger(usd) ? `$${Math.round(usd).toLocaleString("en-US")}` : `$${usd.toFixed(2)}`;
}

export function formatTokens(tokens: number): string {
  const short = (value: number, unit: string) => `${value >= 10 ? Math.round(value) : Number(value.toFixed(1))}${unit}`;
  if (tokens >= 999_500) return short(tokens / 1_000_000, "M");
  if (tokens >= 1_000) return short(tokens / 1_000, "k");
  return String(Math.round(tokens));
}

export function spendPillText(s: SpendSummary): { usd: string; tokens: string; label: string } {
  const usd = s.capUsd == null ? formatUsd(s.usd) : `${formatUsd(s.usd)} / ${formatUsd(s.capUsd)}`;
  const tokens = `${s.capTokens == null ? formatTokens(s.tokens) : `${formatTokens(s.tokens)} / ${formatTokens(s.capTokens)}`} tok`;
  const part = (spent: string, cap: string | null, unit: string) => `${spent} ${unit} spent${cap ? ` of a ${cap} ${unit} cap` : ", no cap set"}`;
  return {
    usd, tokens,
    label: `Spend: ${part(formatUsd(s.usd), s.capUsd == null ? null : formatUsd(s.capUsd), "dollars")}; ${
      part(formatTokens(s.tokens), s.capTokens == null ? null : formatTokens(s.capTokens), "tokens")}. Open Usage.`,
  };
}

export type TrackTone = "run" | "blocked" | "held" | "done" | "wait";
export type TrackSegment = {
  key: string; workId: string | null; lane: string; state: string; tone: TrackTone; title: string; count: number;
};
export type PromiseTrack = {
  segments: TrackSegment[]; total: number; done: number; active: number; blocked: number; held: number;
  exploring: number; summary: string; jump: { workId: string; lane: string } | null;
  /** Same fact ChatPromiseStatus shows: false only when every lane reports no authorized promise. */
  noAuthorizedWork: boolean;
};

const toneOf = (state: string): TrackTone =>
  state === "active" ? "run" : state === "blocked" ? "blocked" : state === "held" ? "held" : state === "done" ? "done" : "wait";
export const TRACK_COLLAPSE_AT = 24;

/** One stationary segment per scheduler work item. Finished items fold into one segment once the row overflows. */
export function promiseTrack(status: SchedulerStatus | null, projectId: string | null, stages: StudioLaneStages | null): PromiseTrack {
  const work = workOf(status, projectId);
  const count = (state: string) => work.filter(w => w.state === state).length;
  const lanes = Object.entries(stages ?? {}).filter(([id]) => !projectId || same(id, projectId)).flatMap(([, value]) => Object.values(value));
  const exploring = lanes.filter(lane => lane.stage === "exploring").length;
  const noAuthorizedWork = lanes.length > 0 && lanes.every(lane => lane.hasAuthorizedPromise === false);
  const done = count("done"), blocked = count("blocked"), held = count("held"), active = count("active");
  const segment = (w: SchedulerWork): TrackSegment => ({
    key: w.workId, workId: w.workId, lane: w.lane, state: w.state, tone: toneOf(w.state), count: 1,
    title: [w.nextAction?.trim() || w.promiseRef || w.workId, w.lane, w.state].join(" · "),
  });
  const fold = work.length > TRACK_COLLAPSE_AT && done > 1;
  const segments = fold
    ? [{ key: "done", workId: null, lane: "", state: "done", tone: "done" as const, count: done, title: `${done} finished` },
      ...work.filter(w => w.state !== "done").map(segment)]
    : work.map(segment);
  const first = (state: string) => work.find(w => w.state === state);
  const target = first("blocked") ?? first("active") ?? first("held");
  const parts = [`${done}/${work.length} done`, blocked && `${blocked} blocked`, held && `${held} held`, exploring && `+${exploring} exploring`];
  return {
    segments, total: work.length, done, active, blocked, held, exploring, noAuthorizedWork,
    summary: parts.filter(Boolean).join(" · "), jump: target ? { workId: target.workId, lane: target.lane } : null,
  };
}

type LaneLocation = { projectId: string; laneId: string };
type LiveLane = LaneLocation & { state: "Needs you" | "Running" };
type ExploringLane = LaneLocation & { stage: LaneProposalStage | "unknown"; state: LiveLane["state"] | "Exploring" | "Idle" };

const EXPLORING_PREFIX = "exploring:";
export const EXPLORING_VISIBLE = 8;

export function exploringLaneKey(projectId: string, laneId: string): string {
  return EXPLORING_PREFIX + JSON.stringify([projectId.toLowerCase(), laneId.toLowerCase()]);
}

export function parseExploringLaneKey(selected: string | null | undefined): LaneLocation | null {
  if (!selected?.startsWith(EXPLORING_PREFIX)) return null;
  try {
    const pair: unknown = JSON.parse(selected.slice(EXPLORING_PREFIX.length));
    if (Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === "string")) {
      return { projectId: pair[0], laneId: pair[1] };
    }
  } catch {
    return null;
  }
  return null;
}

function isSyntheticLane(projectId: string, laneId: string): boolean {
  return same(projectId, UNASSIGNED_TEAM_ID) || same(laneId, "_other") || same(laneId, UNASSIGNED_TEAM_ID);
}

/** One lane card per exploration, plus live lanes whose activity has no scheduled card. */
export function exploringLanes(status: SchedulerStatus | null, projectId: string | null,
  stages: StudioLaneStages | null, live: readonly LiveLane[], keep: LaneLocation | null = null,
  gone: (lane: LaneLocation) => boolean = () => false): ExploringLane[] {
  const summaries = new Map<string, ExploringLane>();
  const cards = new Map<string, ExploringLane>();
  const scheduled = new Set(workOf(status, projectId).filter(work => work.state !== "done")
    .map(work => exploringLaneKey(work.project, work.lane)));
  for (const [team, lanes] of Object.entries(stages ?? {})) {
    if (projectId && !same(team, projectId)) continue;
    for (const [laneId, { stage }] of Object.entries(lanes)) {
      if (isSyntheticLane(team, laneId) || gone({ projectId: team, laneId })) continue;
      const key = exploringLaneKey(team, laneId);
      const lane = { projectId: team, laneId, stage, state: "Exploring" } as const;
      summaries.set(key, lane);
      if (stage === "exploring") cards.set(key, lane);
    }
  }
  for (const lane of live) {
    if (isSyntheticLane(lane.projectId, lane.laneId) || gone(lane)) continue;
    if (projectId && !same(lane.projectId, projectId)) continue;
    const key = exploringLaneKey(lane.projectId, lane.laneId);
    const summary = summaries.get(key);
    if (summary?.stage === "exploring" || !scheduled.has(key)) {
      cards.set(key, { ...lane, stage: summary?.stage ?? "unknown" });
    }
  }
  // A selected lane that still exists keeps its row (idle) even with no stage and no live activity, so row and card agree.
  if (keep && !isSyntheticLane(keep.projectId, keep.laneId) && (!projectId || same(keep.projectId, projectId))) {
    const key = exploringLaneKey(keep.projectId, keep.laneId);
    if (!cards.has(key)) cards.set(key, { ...keep, stage: summaries.get(key)?.stage ?? "unknown", state: "Idle" });
  }
  // Needs you first, then Running, then passive rows (stable inside each group), so the cut never hides a live lane behind an idle one.
  const rank = (lane: ExploringLane) => lane.state === "Needs you" ? 0 : lane.state === "Running" ? 1 : 2;
  return [...cards.values()].sort((a, b) => rank(a) - rank(b));
}

/** True when a scheduler work row was closed/retired without landing (e.g. closeWork / removeWave). */
export function isClosedWork(w: Pick<SchedulerWork, "retired"> | null | undefined): boolean {
  const outcome = (w?.retired?.outcome ?? "").trim().toLowerCase();
  return outcome === "retired" || outcome === "superseded" || outcome === "cancelled" || outcome === "abandoned";
}

/** True when a scheduler work row represents landed/merged/published work, never a closed/retired row. */
export function isLandedWork(w: Pick<SchedulerWork, "state" | "retired" | "publish"> | null | undefined): boolean {
  if (!w || isClosedWork(w)) return false;
  return w.state === "done" || w.retired?.outcome === "merged" || w.publish?.state === "published";
}

type SlotState = "landed" | "closed" | "active" | "queued" | "later" | "blocked" | "held" | "parked" | "ready" | "unknown";
type ScheduledSlot = {
  key: string; state: SlotState; label: string; title: string; work: SchedulerWork;
  segments: { label: string; tone: "done" | "review" | "run" | "wait" | "blocked" }[];
  now: { agent: string; text: string }[];
  commits: number | null;
};
export type ProposedSlot = { key: string; state: "proposed"; label: string; title: string; cost: number | null; row: WaitingRow };
export type CockpitSlot = ScheduledSlot | ProposedSlot;

const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const countOrNull = (value: unknown) => nonnegative(value) && Number.isSafeInteger(value) ? value : null;

function scheduledSlot(work: SchedulerWork, wave: number | null): ScheduledSlot {
  const target = countOrNull(work.waveNumber);
  const attempts = Array.isArray(work.dispatch?.attempts) ? work.dispatch.attempts.filter(Boolean) : [];
  const current = attempts.at(-1);
  const review = current?.profile === "Review" && !current.outcome;
  const delivery = work.state === "queued" || work.state === "parked";
  const later = delivery && target !== null && wave !== null && target > wave;
  const states: Record<string, [SlotState, string]> = {
    done: ["landed", "Landed"], active: ["active", review ? "In review" : current?.agentId && !current.outcome ? "Building" : "Queued for build"],
    queued: ["queued", "Queued"], blocked: ["blocked", "Blocked"], held: ["held", "Held"],
    parked: ["parked", "Parked"], "evidence-ready": ["ready", "Evidence ready"],
  };
  const liveState = isClosedWork(work)
    ? ["closed", "Closed"] as const
    : Object.hasOwn(states, work.state) ? states[work.state] : ["unknown", work.state] as const;
  const [state, label] = later ? ["later", `Wave ${target}`] as const : liveState;
  const now = state === "active" && current?.agentId && !current.outcome
    ? [{ agent: current.agentId, text: review ? "In review" : work.nextAction?.trim() || "Building" }] : [];
  const segments: ScheduledSlot["segments"] = [];
  if (state === "active" && attempts.some(attempt => attempt.outcome === "written")) {
    segments.push({ label: "Implementation recorded", tone: "done" });
  }
  if (state === "active" && current) {
    if (review) segments.push({ label: "In review", tone: "review" });
    else if (current.outcome === "passed") segments.push({ label: "Review passed", tone: "done" });
    else if (!current.outcome) segments.push({ label: "Building", tone: "run" });
  }
  if (segments.length === 0) {
    const tone = state === "landed" ? "done" : state === "active" ? "run" : state === "blocked" ? "blocked" : "wait";
    segments.push({ label, tone });
  }
  const commits = Array.isArray(work.writerProvenance)
    ? new Set(work.writerProvenance.flatMap(writer => writer?.sha ? [writer.sha] : [])).size : null;
  return { key: `work:${work.workId}`, state, label, title: work.nextAction?.trim() || work.promiseRef || work.workId,
    work, segments, now, commits };
}

/**
 * The card the Selected panel shows. An explicit selection resolves to its own scheduler row, or for an Authorized Promise
 * to that Promise's slot (never a different card). An explicit selection that cannot be resolved gives null.
 * The first active/blocked card is only a fallback when nothing has been selected (undefined).
 */
export function resolveSelectedWork(status: SchedulerStatus | null, projectId: string | null, selectedId: string | null | undefined, fallback: boolean): SchedulerWork | null {
  const rows = status?.work ?? [];
  const inProject = (w: { project: string }) => !projectId || same(w.project, projectId);
  if (typeof selectedId === "string") {
    const row = rows.find(w => w.workId === selectedId && inProject(w));
    if (row) return row;
    if (selectedId.startsWith(AUTHORIZED_WORK_PREFIX)) {
      const slot = cockpitTrack(status, projectId, []).slots.find(s => s.state !== "proposed" && s.work.workId === selectedId);
      return slot && slot.state !== "proposed" ? slot.work : null;
    }
    return null;
  }
  if (!fallback || selectedId === null || !projectId) return null;
  return rows.find(w => same(w.project, projectId) && (w.state === "blocked" || w.state === "active")) ?? null;
}

/** The scheduler has card states and recorded spend. Wave and day facts are optional. */
/** The ONE predicate for which rows the Promise track shows and which are selectable: Promise slots (scheduled or proposed) hide the Live rows; Exploring rows need scheduled work. */
export function trackMode(status: SchedulerStatus | null, projectId: string | null, proposals: readonly WaitingRow[]) {
  const { slots } = cockpitTrack(status, projectId, proposals);
  return { showSlots: slots.length > 0, hasScheduledWork: slots.some(slot => slot.state !== "proposed") };
}

/** The state label of one scheduled card as the track row prints it for this scope. The Selected card uses it too, so row and card never disagree. */
export function slotStateLabel(status: SchedulerStatus | null, scopeProjectId: string | null, workId: string): string | undefined {
  return cockpitTrack(status, scopeProjectId, []).slots.find(slot => slot.state !== "proposed" && slot.work.workId === workId)?.label;
}

export function cockpitTrack(status: SchedulerStatus | null, projectId: string | null, proposals: readonly WaitingRow[]) {
  const project = projectId ? status?.projects[projectId.toLowerCase()] : null;
  const wave = countOrNull(project?.waveNumber) || null;
  const scheduled = workOf(status, projectId).map(work => scheduledSlot(work, wave));
  const accepted = scheduled.filter(slot => slot.state !== "later");
  const slots: CockpitSlot[] = [...scheduled];
  // Only a live row replaces the Authorized slot. A finished row must not hide a newly authorized revision.
  const live = workOf(status, projectId).filter(w => w.state !== "done");
  const claimed = new Set(live.map(w => w.promiseRef?.toLowerCase()).filter(Boolean));
  for (const entry of status?.promises ?? []) {
    if (projectId && !same(entry.project, projectId)) continue;
    const ref = `proposal:${entry.proposalId}`;
    // idea-3479: a landed Promise is done, never next. A part-landed one stays, marked.
    if (entry.state === "landed") continue;
    if (Array.isArray(entry.workIds)) {
      // The server scopes workIds to this revision: an empty list means no work started on it, whatever older rows say.
      if (entry.workIds.some(id => live.some(w => w.workId === id))) continue;
    } else {
      // Older servers send no workIds: match a live row by reference.
      if (claimed.has(ref.toLowerCase()) || claimed.has(entry.proposalId.toLowerCase())) continue;
      if (slots.some(slot => slot.state === "queued" && slot.work.promiseRef === ref)) continue;
    }
    if (slots.some(slot => slot.state !== "proposed" && slot.work.workId === `${AUTHORIZED_WORK_PREFIX}${entry.proposalId}`)) continue;
    const work: SchedulerWork = {
      workId: `${AUTHORIZED_WORK_PREFIX}${entry.proposalId}`, project: entry.project, lane: entry.lane, state: "queued",
      kind: entry.kind, promiseRef: ref, nextAction: entry.title?.trim() || entry.proposalId,
      spendingLimit: entry.spendingLimit ?? null,
    };
    const label = entry.state === "part-landed" ? "Part landed" : "Authorized";
    slots.push({ key: `work:${work.workId}`, state: "queued", label, title: work.nextAction!, work,
      segments: [{ label, tone: "wait" }], now: [], commits: null });
  }
  for (const row of proposals) {
    if (projectId && !same(row.teamId, projectId)) continue;
    const { proposal } = row;
    if (!proposal?.promise || proposal.status !== "open" || row.authorizationState === "authorized") continue;
    const cost = proposal.promise.spendingLimit?.maxUsd;
    const key = `proposal:${row.teamId.toLowerCase()}:${row.laneId}:${proposal.id}`;
    if (slots.some(slot => slot.key === key)) continue;
    slots.push({ key, state: "proposed", label: "Proposed", title: proposal.title || proposal.id,
      cost: nonnegative(cost) ? cost : null, row });
  }
  const done = accepted.filter(slot => slot.state === "landed").length;
  const active = accepted.filter(slot => slot.state === "active").length;
  const kickoff = countOrNull(project?.kickoffCount);
  const growth = kickoff !== null && kickoff <= accepted.length ? accepted.length - kickoff : null;
  const spend = spendSummary(status, projectId);
  return {
    slots, wave, done, accepted: accepted.length, active, growth,
    kickoffAfter: growth && kickoff ? accepted[kickoff - 1]?.key : null,
    today: [countOrNull(project?.today?.landed), countOrNull(project?.today?.hitsFixed), countOrNull(project?.today?.decided)],
    usd: scheduled.some(slot => nonnegative(slot.work.spend?.usd)) ? spend?.usd ?? null : null,
    capUsd: spend?.capUsd ?? null,
    agentSpend: Array.isArray(project?.agentSpend) ? project.agentSpend
      .filter(row => row && typeof row.agent === "string" && nonnegative(row.usd)).sort((a, b) => b.usd - a.usd) : [],
  };
}

export type HoldScope = "card" | "lane" | "all";
export type HoldRequest = { path: "/__vibesquad/scheduler/hold" | "/__vibesquad/scheduler/unhold"; body: { workId?: string; project?: string; reason: string; holdId?: string } };
export type HoldTarget = {
  scope: HoldScope; label: string; held: boolean;
  /** Why the control is off; null when it can be used. */
  disabled: string | null;
  /** Latest human-readable hold reason for display if a hold changes under an open confirmation. */
  holdReason?: string;
  holdReasons?: Record<string, string>;
  place: HoldRequest[]; lift: HoldRequest[];
};

const HOLDABLE = ["active", "queued", "blocked"];
const hold = (body: HoldRequest["body"]): HoldRequest => ({ path: "/__vibesquad/scheduler/hold", body });
const unhold = (body: HoldRequest["body"]): HoldRequest => ({ path: "/__vibesquad/scheduler/unhold", body });

/** Matches server/studio-scheduler.mjs workHoldId: scheduler checkpoint id at heldAt, else heldAt. */
export function workHoldId(w: SchedulerWork | null | undefined): string | null {
  if (!w || w.state !== "held") return null;
  const at = typeof w.heldAt === "string" && w.heldAt ? w.heldAt : null;
  if (!at) return null;
  const cp = Array.isArray(w.checkpoints)
    ? w.checkpoints.filter(c => c && c.actor === "scheduler" && c.ts === at).at(-1)
    : null;
  return typeof cp?.id === "string" && cp.id ? cp.id : at;
}

function workHoldReason(w: SchedulerWork | null | undefined): string {
  const at = typeof w?.heldAt === "string" && w.heldAt ? w.heldAt : null;
  if (!w || !at || !Array.isArray(w.checkpoints)) return "";
  const cp = w.checkpoints.filter(c => c && c.actor === "scheduler" && c.ts === at).at(-1);
  const summary = typeof cp?.summary === "string" ? cp.summary.trim() : "";
  return summary === "hold" || summary === "park" ? "" : summary;
}

const projectHoldId = (p: SchedulerProject | undefined): string | null =>
  typeof p?.heldAt === "string" && p.heldAt ? p.heldAt : null;

/**
 * What each Hold control would do right now. Card = one work item, Lane = every holdable work item in the
 * lane (the scheduler has no lane-level hold, so work queued later is not covered: callers re-read right before
 * posting), All = the project hold. Placing is one request per target and
 * needs no confirmation; lifting is the caller's job to confirm.
 */
export function holdTargets(status: SchedulerStatus | null, o: {
  projectId: string | null; projectName?: string | null; laneId: string | null; laneName?: string | null; workId: string | null;
  finalMock?: boolean;
}): Record<HoldScope, HoldTarget> {
  const work = workOf(status, o.projectId);
  const card = o.workId ? work.find(w => w.workId === o.workId) : undefined;
  const laneId = o.laneId ?? card?.lane ?? null;
  // On Home (no project) a lane that comes from the selected card belongs to that card's project only.
  const laneProject = o.projectId ?? card?.project ?? null;
  const laneBase = (o.laneId && o.laneName) || laneId;
  const laneName = laneBase && !o.projectId && laneProject ? `${laneBase} in ${laneProject}` : laneBase;
  const laneWork = laneId ? work.filter(w => same(w.lane, laneId) && (!laneProject || same(w.project, laneProject))) : [];
  const laneOpen = laneWork.filter(w => HOLDABLE.includes(w.state));
  const laneHeld = laneWork.filter(w => w.state === "held");
  const project = o.projectId ? status?.projects[o.projectId.toLowerCase()] : undefined;
  const projectName = o.projectName || o.projectId;
  const loading = status ? null : "Scheduler status is not loaded";
  const finalMock = o.finalMock ?? readSkin();
  const pickCardHint = finalMock
    ? "Pick a row on the Timeline chart first"
    : "Pick a card first: open the project's Timeline and pick a Features row or a card in the Board view";
  const cardHoldId = card ? workHoldId(card) : null;
  const cardHoldReason = card?.state === "held" ? workHoldReason(card) : "";
  const laneHoldReasons: Record<string, string> = {};
  for (const w of laneHeld) {
    const reason = workHoldReason(w);
    if (reason) laneHoldReasons[`w:${w.workId}`] = reason;
  }
  const allHoldId = project?.held === true ? projectHoldId(project) : null;
  return {
    card: {
      scope: "card", label: card ? card.nextAction?.trim() || card.workId : "card", held: card?.state === "held",
      disabled: loading ?? (o.workId?.startsWith(AUTHORIZED_WORK_PREFIX) ? "No work started yet"
        : !card ? pickCardHint
        : card.state !== "held" && !HOLDABLE.includes(card.state) ? `A ${card.state} card cannot be held` : null),
      ...(cardHoldReason ? { holdReason: cardHoldReason, holdReasons: { [`w:${card!.workId}`]: cardHoldReason } } : {}),
      place: card ? [hold({ workId: card.workId, reason: "Hold card (Shell v2)" })] : [],
      lift: card ? [unhold({ workId: card.workId, reason: "Lift card hold (Shell v2)", ...(cardHoldId ? { holdId: cardHoldId } : {}) })] : [],
    },
    lane: {
      scope: "lane", label: laneName ?? "lane", held: laneOpen.length === 0 && laneHeld.length > 0,
      disabled: loading ?? (!laneId ? "Open a lane or select a card first"
        : laneOpen.length + laneHeld.length === 0 ? `No scheduled work in ${laneName} to hold` : null),
      ...(Object.keys(laneHoldReasons).length ? { holdReasons: laneHoldReasons } : {}),
      place: laneOpen.map(w => hold({ workId: w.workId, reason: "Hold lane (Shell v2)" })),
      lift: laneHeld.map(w => {
        const holdId = workHoldId(w);
        return unhold({ workId: w.workId, reason: "Lift lane hold (Shell v2)", ...(holdId ? { holdId } : {}) });
      }),
    },
    all: {
      scope: "all", label: projectName ?? "project", held: project?.held === true,
      disabled: loading ?? (!o.projectId ? "Open a project to hold all of its work" : null),
      place: o.projectId ? [hold({ project: o.projectId, reason: "Hold all (Shell v2)" })] : [],
      lift: o.projectId ? [unhold({ project: o.projectId, reason: "Lift hold on all (Shell v2)", ...(allHoldId ? { holdId: allHoldId } : {}) })] : [],
    },
  };
}

// One Chat W2-6: "Revert One Chat". The count mirrors the server's effective-controller rule (a lane's own
// `controller` wins, else the Squad default, else classic) and the control calls the W2-1 revert-all endpoint:
// PATCH /api/teams {op:"revertAllControllers", teamId, revision?} -> 200 {ok, teamId, reverted: string[], cleared: string[], revision}.
export type ControllerKind = "classic" | "one-chat";
export type ControllerTeam = { id: string; controller?: string; lanes?: ReadonlyArray<{ id: string; controller?: string } | null | undefined> };
const isController = (value: unknown): value is ControllerKind => value === "classic" || value === "one-chat";

/** Ids of the Squad's lanes that are effectively One Chat right now (case-colliding duplicate ids count once). */
export function oneChatLaneIds(team: ControllerTeam | null | undefined): string[] {
  if (!team || !Array.isArray(team.lanes)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const lane of team.lanes) {
    if (!lane || typeof lane.id !== "string") continue;
    const key = lane.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const effective = isController(lane.controller) ? lane.controller : team.controller === "one-chat" ? "one-chat" : "classic";
    if (effective === "one-chat") ids.push(lane.id);
  }
  return ids;
}

export const revertLabel = (count: number): string =>
  `Revert One Chat (${count})`;

/** What the revert control offers: enabled whenever the server has something to clear (a lane override or a one-chat default). */
export function revertState(team: ControllerTeam | null | undefined, name: string, plain = false): { count: number; enabled: boolean; title: string } {
  const count = oneChatLaneIds(team).length;
  const overrides = Array.isArray(team?.lanes) ? team.lanes.filter(l => l && l.controller !== undefined).length : 0;
  const enabled = count > 0 || overrides > 0 || team?.controller === "one-chat";
  const title = plain ? (enabled ? `Sends ${name} back to the older chat. Asks first.` : `${name} already uses the older chat`) : count > 0
    ? `Puts ${name} back on the classic controller: ${count} One Chat ${count === 1 ? "lane goes" : "lanes go"} classic. Asks first.`
    : enabled ? `${name} has no One Chat lanes, but its project default or lane overrides still name a controller. Reverting clears them. Asks first.`
      : `${name} is already on the classic controller`;
  return { count, enabled, title };
}

/** The confirmation text: count and effect, so the owner sees what one tap changes. */
export const revertConfirmText = (name: string, count: number, plain = false): string => plain
  ? `Send ${name} back to the older chat? ${count === 1 ? "1 area of work gets" : `${count} areas of work get`} a separate chat again.`
  :
  `Revert ${name} to the classic controller? ${count} One Chat ${count === 1 ? "lane goes" : "lanes go"} back to classic: the project default becomes classic and every lane override is cleared.`;

export type RevertResult = { ok: true; reverted: string[]; cleared: string[]; revision: string | null } | { ok: false; error: string };

/** Success copy from the server's answer: `reverted` lanes changed controller, `cleared` overrides were removed. */
export function revertNote(result: { reverted: string[]; cleared: string[] }, plain = false): string {
  if (plain) return result.reverted.length || result.cleared.length ? "This project uses the older chat now." : "This project already used the older chat.";
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  if (result.reverted.length) {
    const extra = result.cleared.length ? `; ${n(result.cleared.length, "lane override", "lane overrides")} cleared` : "";
    return `${n(result.reverted.length, "lane", "lanes")} back to classic${extra}`;
  }
  if (result.cleared.length) return `${n(result.cleared.length, "lane override", "lane overrides")} cleared; all lanes classic`;
  return "Already classic";
}

const isRevision = (revision: unknown): revision is string => typeof revision === "string" && /^(?:[0-9a-f]{40}|none)$/i.test(revision);

export type RevertDeps = {
  /** The registry revision this UI last saw. */
  revision: () => string | undefined;
  /** Re-read the registry (refreshTeams) so `revision()` is the server's. */
  refresh: () => Promise<unknown>;
  fetchImpl?: typeof fetch;
};

/**
 * One tap: every lane of `teamId` back to classic in one server write. The write always carries the revision guard:
 * an unusable revision (e.g. "unknown" before the first GET) refreshes first, and a still-unusable one sends nothing.
 * A stale revision is a 409.
 */
export async function revertProjectToClassic(teamId: string, deps: RevertDeps): Promise<RevertResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let revision = deps.revision();
  if (!isRevision(revision)) {
    try { await deps.refresh(); } catch { /* fall through to the check below */ }
    revision = deps.revision();
  }
  if (!isRevision(revision)) return { ok: false, error: "Couldn't read the current project settings, so nothing was changed. Try again in a moment." };
  try {
    const res = await fetchImpl("/api/teams", {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "revertAllControllers", teamId, revision }),
    });
    const body = await res.json().catch(() => null) as { error?: unknown; reverted?: unknown; cleared?: unknown; revision?: unknown } | null;
    if (res.status === 409) return { ok: false, error: "Project settings changed. Check the latest and try again." };
    if (!res.ok) return { ok: false, error: typeof body?.error === "string" ? body.error : `HTTP ${res.status}` };
    const ids = (v: unknown) => Array.isArray(v) ? v.filter((id): id is string => typeof id === "string") : [];
    return { ok: true, reverted: ids(body?.reverted), cleared: ids(body?.cleared), revision: isRevision(body?.revision) ? body.revision : null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
