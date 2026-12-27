// Groups the Timeline's rows into features, each cut into pieces of work. Pure: it only reads the feed the timing was built from.
//
// Grouping rule, recorded links only. A worker belongs to a planned unit when its unit label, its branch label or its managed worktree is that
// unit's id or recorded branch (a branch two units share names neither). The first link a piece has wins when two disagree:
//   1. promise: its work item's or row's promise, a worker's vs.promise-ref, or a history unit's promiseId (revisions are one feature);
//   2. feature: the planned unit's own `feature` (TASKS.json), else labels.feature, trimmed and case-insensitive, never by similar wording. A
//      title that exactly equals one promise's title, or that other pieces recorded under exactly one promise carry, is that promise's feature;
//   3. plan: a unit listed in a lane's plan joins its workers and history. A lane is plumbing: units of one lane are not a feature;
//   4. anything else is a feature of one piece.
// A piece is one recorded unit: labels.unit, else the managed worktree, else the work item. A worker and its work item, or a writer, a
// reviewer and a replacement on one unit, are one piece. Two feature labels on one unit are two pieces, unless the plan names its feature.
// Every planned unit with a feature is a piece, worker or not: todo is not started, running with nobody on it is idle, blocked is frozen, done is
// built, or live when history has its landing. Finished units, and units of a hidden lane, join a feature on the page and never add one.
import { featureName, managedWorktree, OPEN_ROW_MS, workerWrites, type ActionableItem, type ComingRow, type FeatureRow, type FeatureTimelineInput, type LandedRow } from "./featureTimelineLogic.ts";
import type { FeatureRowTiming, FeatureTimelineTiming } from "./featureTimelineTiming.ts";
import { isLandedWork, type SchedulerLaneBlockedUnit, type SchedulerWork } from "./shellV2Logic.ts";
import { isHiddenLane, type Member } from "./teams.ts";
import { isBlockedUnitHold, LANE_BLOCKED_CAP, workWaitsOnOwner } from "./timelineBoardLogic.ts";
import { normalizeFeatureText, resolveCanonicalFeature } from "../server/feature-aliases.mjs";

export type PieceState = "built" | "checking" | "building" | "idle" | "notStarted" | "neverStarted" | "frozen" | "waiting" | "doneNoCode" | "live";
/** `actionableItems`: what this piece itself needs from the owner. Its row's list can also name its sisters'. */
export type FeaturePiece = { key: string; title: string; state: PieceState; rowKey: string | null; agentIds: string[]; actionableItems: ActionableItem[]; /** Planned hold (blocked unit with no error reason and not needsOwner). */ hold?: true };
export type ComingState = "blocked" | "needsOwnerOk" | "needsYou" | "checking" | "building" | "notStarted";
export type FeatureHomeState = "blocked" | "needs your ok" | "needs you" | "checking" | "building" | "ready to start";
export type FeatureGroup = {
  key: string; title: string; pieces: FeaturePiece[]; builtCount: number; statusLine: string; live: boolean;
  groupedBy: "promise" | "feature" | "plan" | "single";
};
export type FeatureGroups = {
  groups: FeatureGroup[]; live: FeatureGroup[];
  counts: { moving: number; frozen: number; waiting: number; builtNotLive: number; planned: number };
  pieceTotal: number;
};
/** The same feed the timing was built from. Without it only the links the rows themselves carry can group. */
export type FeatureGroupsExtra = Partial<Pick<FeatureTimelineInput, "status" | "projectId" | "views" | "history">>;
export type FeatureGroupCategory = "waiting" | "frozen" | "moving" | "builtNotLive" | "planned";

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: unknown): string => clean(v).toLowerCase();
const featureKey = (v: unknown): string => low(v).replace(/\s+/g, " ");
const promiseKey = (v: unknown): string => low(v).replace(/^(?:proposal|promise):/, "").replace(/@(?:\d+|\?)$/, "");
const uniq = (ids: readonly string[]): string[] => [...new Set(ids)];
export const uniqItems = (items: readonly ActionableItem[]): ActionableItem[] => {
  if (items.length <= 1) return items.length === 1 ? [items[0]] : [];
  const seen = new Set<string>();
  const out: ActionableItem[] = [];
  for (const a of items) {
    const k = `${a.kind}\0${a.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  return out;
};

export const isCheckingWorkState = (raw: string | null | undefined): boolean => {
  const s = low(raw);
  return s === "review" || s === "in-review" || s === "evidence-ready";
};

/** One rule for a coming row's state across Timeline, Home and the Feature page. */
export function comingStateOf(item: Pick<ComingRow, "state" | "awaitingOwnerOk">): ComingState {
  const raw = low(item.state);
  if (raw === "blocked") return "blocked";
  if (item.awaitingOwnerOk) return "needsOwnerOk";
  if (raw === "held") return "needsYou";
  if (isCheckingWorkState(raw)) return "checking";
  if (raw === "in-progress" || raw === "started") return "building";
  return "notStarted";
}

/** Shared state mapping and owner-facing words for Timeline, Home and the Feature page. */
export const COMING_STATE_META: Record<ComingState, {
  pieceState: PieceState;
  homeState: FeatureHomeState;
  stageId: "plan" | "building" | "checking";
  stageTone: "ok" | "warn" | "bad" | "planned";
  featureSubtitle: string;
}> = {
  blocked: { pieceState: "frozen", homeState: "blocked", stageId: "plan", stageTone: "bad", featureSubtitle: "Stopped or stalled." },
  needsOwnerOk: { pieceState: "waiting", homeState: "needs your ok", stageId: "plan", stageTone: "warn", featureSubtitle: "Planned. Needs your OK to start." },
  needsYou: { pieceState: "waiting", homeState: "needs you", stageId: "plan", stageTone: "warn", featureSubtitle: "Waiting on your answer." },
  checking: { pieceState: "checking", homeState: "checking", stageId: "checking", stageTone: "ok", featureSubtitle: "Being checked. Nothing needed from you." },
  building: { pieceState: "building", homeState: "building", stageId: "building", stageTone: "ok", featureSubtitle: "Being built. Nothing needed from you." },
  notStarted: { pieceState: "notStarted", homeState: "ready to start", stageId: "plan", stageTone: "planned", featureSubtitle: "Planned. Not started yet." },
};

export const pieceStateOf = (row: FeatureRow, t: FeatureRowTiming | undefined): PieceState => {
  if (row.state === "done") return "built";
  if (row.state === "needs-owner") return "waiting";
  if (t?.neverStarted) return "neverStarted";
  if (row.state === "errored" || row.stopped || typeof t?.frozenMs === "number") return "frozen";
  if (row.built) return "built";
  if (t?.isChecking) return "checking";
  if (row.state === "running") return "building";
  return "idle";
};

export const PIECE_STATE_LABELS: Record<PieceState, string> = {
  waiting: "waiting on you",
  frozen: "frozen",
  checking: "checking",
  building: "building",
  idle: "idle",
  neverStarted: "never started",
  notStarted: "not started",
  built: "built",
  doneNoCode: "marked done, no code recorded",
  live: "live",
};
export const pieceStateLabel = (state: PieceState, hold?: boolean): string =>
  state === "idle" && hold ? "on hold" : PIECE_STATE_LABELS[state];
const WORDS: [PieceState, string][] = (
  ["waiting", "frozen", "checking", "building", "idle", "neverStarted", "notStarted", "built", "doneNoCode", "live"] as PieceState[]
).map(s => [s, PIECE_STATE_LABELS[s]]);
export function groupStatusLine(pieces: readonly FeaturePiece[]): string {
  if (pieces.length && pieces.every(p => p.state === "live")) return "Live";
  if (pieces.length && pieces.every(p => p.state === "built" || p.state === "live")) return "All built, not live yet";
  const parts: string[] = [];
  for (const [s, word] of WORDS) {
    if (s === "idle") {
      const holds = pieces.filter(p => p.state === "idle" && p.hold).length;
      const idle = pieces.filter(p => p.state === "idle" && !p.hold).length;
      if (idle > 0) parts.push(`${idle} idle`);
      if (holds > 0) parts.push(`${holds} on hold`);
    } else {
      const n = pieces.filter(p => p.state === s).length;
      if (n > 0) parts.push(`${n} ${word}`);
    }
  }
  return parts.join(", ");
}

/** A feature's one state, the most urgent first. Idle or partly built work with nothing moving has no header word of its own: planned. */
export function groupCategory(group: Pick<FeatureGroup, "pieces">): FeatureGroupCategory {
  const has = (...s: PieceState[]) => group.pieces.some(p => s.includes(p.state));
  if (has("waiting")) return "waiting";
  if (has("frozen", "neverStarted")) return "frozen";
  if (has("building", "checking")) return "moving";
  return group.pieces.length > 0 && group.pieces.every(p => p.state === "built" || p.state === "live") ? "builtNotLive" : "planned";
}

const STOPPED_WORK = ["blocked", "parked", "held"];
/** Two records of one piece: the more urgent state is the piece's state. */
const URGENCY: PieceState[] = ["waiting", "frozen", "neverStarted", "checking", "building", "built", "idle", "notStarted", "doneNoCode", "live"];
const moreUrgent = (a: PieceState, b: PieceState) => (URGENCY.indexOf(b) < URGENCY.indexOf(a) ? b : a);

/** `summary`: the row only stands for a whole feature or promise, with no agent, unit, ask or stop of its own, so its recorded units replace it. */
type Draft = FeaturePiece & { unit: string; promise: string; feature: string; featureTitle: string; summary: boolean; openPromise?: boolean };

export function groupFeatures(timing: FeatureTimelineTiming, extra: FeatureGroupsExtra = {}): FeatureGroups {
  const { timeline, rows } = timing;
  const project = low(extra.projectId);
  const canonCache = new Map<string, string>();
  const featKeyCache = new Map<string, string>();
  const featTitleCache = new Map<string, string>();
  const canonOf = (v: unknown): string => {
    const s = clean(v);
    if (!s) return "";
    let hit = canonCache.get(s);
    if (hit === undefined) { hit = resolveCanonicalFeature(project, s) ?? ""; canonCache.set(s, hit); }
    return hit;
  };
  const featKey = (v: unknown): string => {
    const s = clean(v);
    if (!s) return "";
    let hit = featKeyCache.get(s);
    if (hit === undefined) {
      const canon = canonOf(s);
      hit = canon ? normalizeFeatureText(canon) : featureKey(s);
      featKeyCache.set(s, hit);
    }
    return hit;
  };
  const featTitle = (v: unknown): string => {
    const s = clean(v);
    if (!s) return "";
    let hit = featTitleCache.get(s);
    if (hit === undefined) { hit = canonOf(s) || featureName(s); featTitleCache.set(s, hit); }
    return hit;
  };
  const status = extra.status ?? null;
  const history = extra.history === undefined ? status?.history : extra.history;
  const historyUnits = (Array.isArray(history?.units) ? history.units : []).filter(u => low(u.unit) && u.nothingToLand !== true);
  const labelOnly = new Map((Array.isArray(history?.labelOnly) ? history.labelOnly : []).map(l => [l.agentId, l]));
  const runningState = history?.runningVersionState;
  const runningChecked = runningState === "checked";
  const runningUnknown = runningState === "unknown";
  const workRunning = history?.workRunning ?? {};

  // --- What is recorded -------------------------------------------------------------------------------------------------------------
  const view = extra.views?.find(v => low(v.team.id) === project);
  const laneNameById = new Map<string, string>();
  for (const def of view?.team.lanes ?? []) laneNameById.set(low(def.id), clean(def.name) || def.id);
  const laneLabel = (id: string) => laneNameById.get(low(id)) || id;
  const workers = new Map<string, Member>();
  const visible = new Set<string>();
  const hiddenLanes = new Set<string>();
  for (const lane of view?.lanes ?? []) {
    const def = view!.team.lanes.find(d => low(d.id) === low(lane.lane.id)) ?? lane.lane;
    const hidden = lane.lane.id !== "_other" && (def.state === "removed" || isHiddenLane(view!.team, def));
    if (hidden) hiddenLanes.add(low(lane.lane.id));
    for (const m of lane.members) {
      if (m.kind !== "worker") continue;
      workers.set(m.agent.id, m);
      if (!hidden && !m.agent.archivedAt && !m.agent.archived && m.agent.status !== "closed") visible.add(m.agent.id);
    }
  }
  const labels = (m: Member) => (m.agent.labels ?? {}) as Record<string, string>;
  const writes = (m: Member) => workerWrites(clean(labels(m).profile), m.agentType);
  const worktreeOf = (m: Member) => { const wt = managedWorktree(m.agent.cwd); return wt && wt.project === project ? wt.unit : ""; };
  const effectiveAgentAt = (m: Member): number => {
    const a = m.agent as { id: string; lastActivityAt?: string | null; updatedAt?: string | null };
    const t = Date.parse(clean(a.lastActivityAt) || clean(a.updatedAt));
    if (!Number.isFinite(t)) return NaN;
    const l = labelOnly.get(a.id);
    return l && t <= l.seenAt ? Math.min(t, l.workAt) : t;
  };
  // A worktree whose workers name exactly one unit is that unit.
  const unitsOfWorktree = new Map<string, Set<string>>();
  for (const m of workers.values()) {
    const wt = worktreeOf(m), unit = low(labels(m).unit);
    if (wt && unit) unitsOfWorktree.set(wt, (unitsOfWorktree.get(wt) ?? new Set()).add(unit));
  }
  type Planned = {
    key: string; id: string; status: string; goal: string; feature: string; featureTitle: string; hidden: boolean;
    branch: string; codeState?: "found" | "missing" | "unknown"; inRunningVersion?: boolean | "unknown";
  };
  const plan: Planned[] = [];
  const planIds = new Set<string>();
  const unitsOfBranch = new Map<string, Set<string>>();
  const branchesOfUnit = new Map<string, Set<string>>();
  for (const src of [status?.laneNext, status?.laneFeatureUnits]) {
    for (const [k, units] of Object.entries(src ?? {})) {
      const lane = low(k).slice(project.length + 1);
      if (!lane || !low(k).startsWith(`${project}/`)) continue;
      for (const u of units ?? []) {
        const id = low(u?.id), branch = low(u?.branch);
        if (!id) continue;
        planIds.add(id);
        if (branch) {
          unitsOfBranch.set(branch, (unitsOfBranch.get(branch) ?? new Set()).add(id));
          branchesOfUnit.set(id, (branchesOfUnit.get(id) ?? new Set()).add(branch));
        }
        plan.push({
          key: `next:${lane}:${u.id}`, id, status: low(u.status), goal: featureName(u.goal), feature: featKey(u.feature),
          featureTitle: featTitle(u.feature), hidden: hiddenLanes.has(lane), branch,
          ...(u.codeState ? { codeState: u.codeState } : {}),
          ...(u.inRunningVersion !== undefined ? { inRunningVersion: u.inRunningVersion } : {}),
        });
      }
    }
  }
  /** The planned unit a recorded unit or branch name stands for, or "". */
  const planUnit = (name: string): string => (planIds.has(name) ? name : unitsOfBranch.get(name)?.size === 1 ? [...unitsOfBranch.get(name)!][0] : "");
  const canonical = (unit: string) => {
    const named = unitsOfWorktree.get(unit), one = named?.size === 1 ? [...named][0] : unit;
    return planUnit(unit) || planUnit(one) || one;
  };
  const unitOf = (m: Member) => {
    const unit = low(labels(m).unit), branch = low(labels(m).branch), wt = worktreeOf(m);
    return planUnit(unit) || planUnit(branch) || planUnit(wt) || unit || canonical(wt);
  };
  const planByKey = new Map(plan.map(p => [p.key, p]));
  const planById = new Map<string, Planned[]>();
  for (const p of plan) {
    if (!p.id) continue;
    let list = planById.get(p.id);
    if (!list) { list = []; planById.set(p.id, list); }
    list.push(p);
  }
  /** The feature the plan records for a piece. An id that two lanes give to different features names neither. */
  const planFeature = (d: { key: string; unit: string }): Planned | undefined => {
    const own = planByKey.get(d.key);
    if (own) return own.feature ? own : undefined;
    const hits = d.unit ? (planById.get(d.unit) ?? []) : [];
    return hits.length && hits.every(p => p.feature && p.feature === hits[0].feature) ? hits[0] : undefined;
  };

  const promises = (status?.promises ?? []).filter(p => low(p.project) === project && promiseKey(p.proposalId));
  const promiseTitle = new Map<string, string>();
  const promisesByTitle = new Map<string, Set<string>>();
  const promiseOfWork = new Map<string, string>();
  const openPromises = new Set<string>();
  for (const p of promises) {
    const id = promiseKey(p.proposalId);
    if (featureName(p.title)) promiseTitle.set(id, featureName(p.title));
    const t = featKey(p.title);
    if (t) promisesByTitle.set(t, (promisesByTitle.get(t) ?? new Set()).add(id));
    if (p.state !== "landed") openPromises.add(id);
    for (const w of p.workIds ?? []) if (!promiseOfWork.has(low(w))) promiseOfWork.set(low(w), id);
  }
  const works = new Map((status?.work ?? []).filter(w => low(w.project) === project).map(w => [low(w.workId), w]));
  for (const [id, w] of works) if (!promiseOfWork.has(id) && promiseKey(w.promiseRef)) promiseOfWork.set(id, promiseKey(w.promiseRef));
  const blockedHoldIds = new Map<string, { lane: string; feature: string; goal: string }>();
  const overflowIsHoldLanes = new Set<string>();
  const blockedByLaneUnit = new Map<string, SchedulerLaneBlockedUnit>();
  for (const [k, units] of Object.entries(status?.laneBlocked ?? {})) {
    const lane = low(k).slice(project.length + 1);
    if (!lane || !low(k).startsWith(`${project}/`)) continue;
    const list = units ?? [];
    for (const u of list) {
      if (!u?.id) continue;
      blockedByLaneUnit.set(`${lane}/${low(u.id)}`, u);
      if (isBlockedUnitHold(u)) {
        blockedHoldIds.set(low(u.id), { lane, feature: featTitle(u.feature), goal: clean(u.goal) });
      }
    }
    // Server orders real blocked units ahead of planned holds before capping at 10; unlisted units in a capped slice with holds are holds.
    if (list.length >= LANE_BLOCKED_CAP && list.some(u => !!u?.id && isBlockedUnitHold(u))) overflowIsHoldLanes.add(lane);
  }
  const planned = new Map<string, string>();
  for (const src of [status?.laneBlocked, status?.laneNext, status?.laneFeatureUnits]) {
    for (const [laneKey, units] of Object.entries(src ?? {})) {
      if (!low(laneKey).startsWith(`${project}/`)) continue;
      const laneId = low(laneKey).slice(project.length + 1);
      for (const u of units ?? []) {
        const uid = low(u?.id);
        if (!uid || planned.has(uid)) continue;
        if (src === status?.laneBlocked && isBlockedUnitHold(u as SchedulerLaneBlockedUnit)) {
          planned.set(uid, featTitle((u as SchedulerLaneBlockedUnit).feature) || `${laneLabel(laneId)} on hold`);
        } else {
          planned.set(uid, featureName(u.goal));
        }
      }
    }
  }

  // History lookup is prepared before rows so recordedState and finishedRows can verify running-version containment.
  // One index by unit, raw unit, workId, runId, attemptId and landedSha (7-char prefix + short SHAs) avoids per-item scans.
  const byUnit = new Map<string, typeof historyUnits>();
  const byRawUnit = new Map<string, typeof historyUnits>();
  const byWorkId = new Map<string, typeof historyUnits>();
  const byRunId = new Map<string, typeof historyUnits>();
  const byAttemptId = new Map<string, typeof historyUnits>();
  const byShaPrefix = new Map<string, typeof historyUnits>();
  const shortShaUnits: typeof historyUnits = [];
  const addIndexed = (map: Map<string, typeof historyUnits>, key: string, u: (typeof historyUnits)[number]) => {
    if (!key) return;
    const list = map.get(key) ?? [];
    if (!list.includes(u)) list.push(u);
    map.set(key, list);
  };
  for (const u of historyUnits) {
    const rawUnit = low(clean(u.unit));
    const k = canonical(rawUnit);
    addIndexed(byUnit, k, u);
    addIndexed(byRawUnit, rawUnit, u);
    const rawWork = low(clean(u.workId));
    addIndexed(byWorkId, rawWork, u);
    const wk = canonical(rawWork);
    if (wk && wk !== k) addIndexed(byUnit, wk, u);
    addIndexed(byRunId, low(clean(u.runId)), u);
    addIndexed(byAttemptId, low(clean(u.attemptId)), u);
    const uSha = low(clean(u.landedSha));
    if (uSha) {
      if (uSha.length >= 7) addIndexed(byShaPrefix, uSha.slice(0, 7), u);
      else shortShaUnits.push(u);
    }
  }
  /** A finished unit is live only when history has its landing, nothing newer waits to land, and (on a checked repo) the running server contains it. */
  const landedInRecs = (recs: typeof historyUnits, planFallback?: Planned) => {
    const landedAt = Math.max(0, ...recs.map(u => u.landedAt ?? 0));
    const builtAt = Math.max(0, ...recs.map(u => u.builtAt ?? 0));
    if (builtAt > landedAt) return false;
    // The unit's own running-version verdict wins over branch-keyed history.
    if (planFallback?.inRunningVersion === false || planFallback?.inRunningVersion === "unknown") return false;
    if (runningUnknown) return false;
    if (planFallback?.inRunningVersion === true) return true;
    if (landedAt > 0) {
      const landingRecs = recs.filter(u => (u.landedAt ?? 0) === landedAt);
      if (runningChecked) {
        return landingRecs.some(u => u.inRunningVersion === true);
      }
      return !landingRecs.some(u => u.inRunningVersion === false || u.inRunningVersion === "unknown");
    }
    return false;
  };
  const planForUnit = (id: string): Planned | undefined => {
    if (!id) return undefined;
    const matches = planById.get(id);
    return matches && matches.length === 1 ? matches[0] : undefined;
  };
  const workShasOf = (w: SchedulerWork | undefined): string[] => {
    if (!w) return [];
    const extraW = w as { landedSha?: string; landing?: { sha?: string } };
    return [w.publish?.sha, extraW.landedSha, extraW.landing?.sha].map(v => low(clean(v))).filter(Boolean);
  };
  const shaMatch = (a: string, b: string) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
  const workRunIds = (w: SchedulerWork): Set<string> => {
    const out = new Set<string>();
    const wMeta = w as SchedulerWork & { runId?: unknown; attemptId?: unknown };
    for (const v of [wMeta.runId, wMeta.attemptId]) if (low(v)) out.add(low(v));
    for (const att of w.dispatch?.attempts ?? []) {
      const aMeta = att as { runId?: unknown; attemptId?: unknown; id?: unknown };
      for (const v of [aMeta.runId, aMeta.attemptId, aMeta.id]) if (low(v)) out.add(low(v));
    }
    return out;
  };
  const historyRecsBySha = (sha: string): typeof historyUnits => {
    if (!sha) return [];
    const candidates = sha.length >= 7
      ? [...(byShaPrefix.get(sha.slice(0, 7)) ?? []), ...shortShaUnits]
      : historyUnits;
    return candidates.filter(u => shaMatch(low(clean(u.landedSha)), sha));
  };
  const historyRecsOfWork = (w: SchedulerWork, id: string) => {
    const shas = workShasOf(w);
    const runs = workRunIds(w);
    const canonId = canonical(id);
    const hits = new Set<(typeof historyUnits)[number]>();
    for (const u of byWorkId.get(id) ?? []) hits.add(u);
    const addUnassigned = (list: typeof historyUnits | undefined) => {
      if (!list) return;
      for (const u of list) if (!low(clean(u.workId))) hits.add(u);
    };
    addUnassigned(byRawUnit.get(id));
    addUnassigned(byUnit.get(canonId));
    for (const r of runs) {
      addUnassigned(byRunId.get(r));
      addUnassigned(byAttemptId.get(r));
    }
    for (const s of shas) addUnassigned(historyRecsBySha(s));
    return [...hits];
  };
  const hasLandingInRecs = (recs: typeof historyUnits) => {
    const landedAt = Math.max(0, ...recs.map(u => u.landedAt ?? 0));
    const builtAt = Math.max(0, ...recs.map(u => u.builtAt ?? 0));
    return landedAt > 0 && landedAt >= builtAt;
  };
  const recsForUnit = (recs: typeof historyUnits, unitId: string) => {
    if (!unitId) return recs;
    const w = works.get(unitId);
    const shas = workShasOf(w);
    return recs.filter(u => {
      const uWork = low(clean(u.workId));
      const uSha = low(clean(u.landedSha));
      if (uWork && uWork !== unitId && canonical(uWork) !== unitId) return false;
      if (shas.length > 0 && uSha && !shas.some(s => shaMatch(uSha, s))) return false;
      return true;
    });
  };
  const landedUnit = (id: string, planFallback?: Planned) =>
    landedInRecs(recsForUnit(byUnit.get(id) ?? [], id), planFallback ?? planForUnit(id));
  const workHasRecordedCode = (w: SchedulerWork | undefined): boolean => {
    if (!w) return false;
    if (w.publish?.state === "published" || w.retired?.outcome === "merged") return true;
    if (workShasOf(w).length > 0) return true;
    if ((w.checkpoints ?? []).some(cp => clean((cp as { verificationSha?: string })?.verificationSha))) return true;
    if ((w.dispatch?.attempts ?? []).some(a => a?.outcome === "passed" && clean((a as { tip?: string })?.tip))) return true;
    return false;
  };
  const unitHasRecordedCode = (unitId: string, branch: string): boolean => {
    const recs = [...(byUnit.get(unitId) ?? []), ...(branch ? (byUnit.get(canonical(branch)) ?? []) : [])];
    if (recs.some(u => (u.landedAt ?? 0) > 0 || (u.builtAt ?? 0) > 0 || !!clean(u.landedSha))) return true;
    return workHasRecordedCode(works.get(unitId));
  };
  const hasDirectLanding = (w: SchedulerWork | undefined): boolean => {
    if (!w) return false;
    if (w.publish?.state === "published" || w.retired?.outcome === "merged") return true;
    const shas = workShasOf(w);
    if (shas.length === 0) return false;
    for (const s of shas) {
      for (const u of historyRecsBySha(s)) {
        if ((u.landedAt ?? 0) > 0 && (u.builtAt ?? 0) <= (u.landedAt ?? 0) && !!clean(u.landedSha)) return true;
      }
    }
    return false;
  };
  const liveAllowedForWork = (workId: string): boolean => {
    const wid = low(workId);
    if (runningUnknown) return false;
    const flagged = workRunning[wid];
    if (flagged === false || flagged === "unknown") return false;
    const planFallback = planForUnit(canonical(wid));
    if (planFallback?.inRunningVersion === false || planFallback?.inRunningVersion === "unknown") return false;
    if (flagged === true) return true;
    if (planFallback?.inRunningVersion === true) return true;
    if (!runningChecked) return true;
    // Checked repo with no direct workRunning verdict: require a matching history unit verified in the running version.
    const w = works.get(wid);
    const shas = workShasOf(w);
    const canonWid = canonical(wid);
    const candSet = new Set<(typeof historyUnits)[number]>();
    for (const u of byWorkId.get(wid) ?? []) candSet.add(u);
    for (const u of byRawUnit.get(wid) ?? []) candSet.add(u);
    for (const u of byUnit.get(canonWid) ?? []) candSet.add(u);
    for (const s of shas) for (const u of historyRecsBySha(s)) candSet.add(u);
    const hits: typeof historyUnits = [];
    for (const u of candSet) {
      const uWork = low(clean(u.workId));
      const uSha = low(clean(u.landedSha));
      // Never attribute another work item's or commit's landing (e.g. from a reused branch name).
      if (uWork && uWork !== wid) continue;
      if (shas.length > 0 && uSha && !shas.some(s => shaMatch(uSha, s))) continue;
      if (uWork === wid
        || (shas.length > 0 && !!uSha && shas.some(s => shaMatch(uSha, s)))
        || canonical(low(u.unit)) === canonWid) {
        hits.push(u);
      }
    }
    const landedAt = Math.max(0, ...hits.map(u => u.landedAt ?? 0));
    const builtAt = Math.max(0, ...hits.map(u => u.builtAt ?? 0));
    if (landedAt > 0 && landedAt >= builtAt) {
      return hits.some(u => (u.landedAt ?? 0) === landedAt && u.inRunningVersion === true);
    }
    return false;
  };
  const liveAllowedForRow = (key: string, row: FeatureRow | undefined, landedRow?: LandedRow): boolean => {
    if (runningUnknown) return false;
    if (!runningChecked) return true;
    if (row?.workIds?.length) return row.workIds.every(liveAllowedForWork);
    if (landedRow?.shas?.length && !landedRow.shasPartial) {
      return landedRow.shas.every(sha => {
        const s = low(clean(sha));
        return !!s && historyRecsBySha(s).some(u => u.inRunningVersion === true);
      });
    }
    if (landedRow?.units?.length) {
      return landedRow.units.every(u => landedUnit(canonical(low(u))) || liveAllowedForWork(u));
    }
    const shaKey = /^sha:([0-9a-f]{7,40})$/i.exec(key)?.[1];
    if (shaKey) {
      const s = low(shaKey);
      return historyRecsBySha(s).some(u => u.inRunningVersion === true);
    }
    const keyUnit = canonical(low(/^(?:unit:|wt:[^/]+\/|work:|next:[^:]*:)(.+)$/.exec(key)?.[1]));
    if (keyUnit && !keyUnit.startsWith("promise:")) return landedUnit(keyUnit) || liveAllowedForWork(keyUnit);
    return false;
  };

  // --- Pieces -----------------------------------------------------------------------------------------------------------------------
  const drafts: Draft[] = [];
  const draftIndex = new Map<Draft, number>();
  let nextDraftSeq = 0;
  const draftsByKey = new Map<string, Draft>();
  const draftsByUnit = new Map<string, Draft[]>();
  const draftsByRowKey = new Map<string, Draft[]>();
  const earliestMatchingDraft = (keys: Iterable<string>, pred: (d: Draft) => boolean): Draft | undefined => {
    let best: Draft | undefined;
    let bestIdx = Infinity;
    for (const key of keys) {
      const list = draftsByUnit.get(key);
      if (!list) continue;
      for (const d of list) {
        const idx = draftIndex.get(d) ?? Infinity;
        if (idx >= bestIdx) break;
        if (pred(d)) {
          best = d;
          bestIdx = idx;
          break;
        }
      }
    }
    return best;
  };
  const addDraftIndex = (d: Draft) => {
    draftsByKey.set(d.key, d);
    if (d.unit) {
      let uList = draftsByUnit.get(d.unit);
      if (!uList) { uList = []; draftsByUnit.set(d.unit, uList); }
      uList.push(d);
    }
    if (d.rowKey) {
      let rList = draftsByRowKey.get(d.rowKey);
      if (!rList) { rList = []; draftsByRowKey.set(d.rowKey, rList); }
      rList.push(d);
    }
  };
  const removeDraft = (d: Draft) => {
    const idx = drafts.indexOf(d);
    if (idx >= 0) drafts.splice(idx, 1);
    if (draftsByKey.get(d.key) === d) draftsByKey.delete(d.key);
    if (d.unit) {
      const uList = draftsByUnit.get(d.unit);
      if (uList) {
        const ui = uList.indexOf(d);
        if (ui >= 0) uList.splice(ui, 1);
      }
    }
    if (d.rowKey) {
      const rList = draftsByRowKey.get(d.rowKey);
      if (rList) {
        const ri = rList.indexOf(d);
        if (ri >= 0) rList.splice(ri, 1);
      }
    }
  };
  const clash = (a: Draft, b: Draft) => (a.promise && b.promise ? a.promise !== b.promise : !!a.feature && !!b.feature && a.feature !== b.feature);
  const isPlanKey = (key: string) => key.startsWith("next:");
  const put = (d: Draft): void => {
    const planOf = planFeature(d);
    if (planOf) { d.feature = planOf.feature; d.featureTitle = planOf.featureTitle; d.title = planOf.goal || d.title; }
    // Two lanes can give two units the same id: two plan entries are never one piece.
    const same = draftsByKey.get(d.key)
      ?? (d.unit ? (draftsByUnit.get(d.unit) ?? []).find(x => !clash(x, d) && !(isPlanKey(x.key) && isPlanKey(d.key))) : undefined);
    if (!same) {
      draftIndex.set(d, nextDraftSeq++);
      drafts.push(d);
      addDraftIndex(d);
      return;
    }
    same.state = moreUrgent(same.state, d.state);
    same.agentIds = uniq([...same.agentIds, ...d.agentIds]);
    same.actionableItems = uniqItems([...same.actionableItems, ...d.actionableItems]);
    if (!same.rowKey && d.rowKey) {
      same.rowKey = d.rowKey;
      let rList = draftsByRowKey.get(d.rowKey);
      if (!rList) { rList = []; draftsByRowKey.set(d.rowKey, rList); }
      if (!rList.includes(same)) rList.push(same);
    }
    same.promise ||= d.promise;
    same.openPromise ||= d.openPromise;
    if (!same.feature) { same.feature = d.feature; same.featureTitle = d.featureTitle; }
  };
  /** The links the agents themselves carry; a writer's label comes before a reviewer's. */
  const linksOf = (ids: readonly string[]) => {
    const ms = ids.map(id => workers.get(id)).filter((m): m is Member => !!m).sort((a, b) => Number(writes(b)) - Number(writes(a)));
    const promise = ms.map(m => promiseKey(labels(m)["vs.promise-ref"])).find(Boolean) ?? "";
    const label = ms.map(m => clean(labels(m).feature)).find(Boolean) ?? "";
    return { promise, feature: featKey(label), featureTitle: featTitle(label) };
  };
  const titleOf = (unit: string, ids: readonly string[]): string => {
    const m = ids.map(id => workers.get(id)).filter((x): x is Member => !!x).sort((a, b) => Number(writes(b)) - Number(writes(a)))[0];
    return planned.get(unit) || featureName(m ? labels(m).job : "") || featureName(works.get(unit)?.nextAction) || featureName(unit);
  };

  // Scheduler writes: queued, active, blocked, held, parked, evidence-ready, done (server/studio-scheduler.mjs:1388).
  // Also accept running/review/in-review as open/checking, treat cancelled/canceled/retired as ended, and map failed/errored
  // to "frozen" and unknown states to "idle" — matching pieceStateOf for existing Timeline rows so neither claims "All built".
  const ENDED_WORK_STATES = new Set(["cancelled", "canceled", "retired"]);
  const FAILED_WORK_STATES = new Set(["failed", "error", "errored"]);
  const OPEN_WORK_STATES = new Set(["queued", "active", "running", "blocked", "parked", "held", "evidence-ready", "review", "in-review"]);
  // With no agent to go by, the work item's own record speaks. A landing only history knows is added below.
  const recordedState = (w: SchedulerWork | undefined): PieceState => {
    if (w?.publish?.state === "published" || w?.retired?.outcome === "merged") {
      return liveAllowedForWork(w.workId) ? "live" : "built";
    }
    const st = low(w?.state);
    if (st === "done") return "built";
    if (st === "queued") return "notStarted";
    if (isCheckingWorkState(st)) return "checking";
    if (STOPPED_WORK.includes(st) || FAILED_WORK_STATES.has(st)) return "frozen";
    return "idle";
  };

  const addRow = (key: string, name: string, state: PieceState, row?: FeatureRow) => {
    const agentIds = row?.agentIds ?? [], items = row?.actionableItems ?? [];
    const own = key.startsWith("feat:") ? key.slice(5) : "";
    const keyUnit = canonical(low(/^(?:unit:|wt:[^/]+\/|work:|next:[^:]*:)(.+)$/.exec(key)?.[1]));
    const keyPromise = low(/^(?:work:)?promise:(.+)$/.exec(key)?.[1]);
    const rowPromise = promiseKey(row?.promiseIds?.[0] ?? row?.promiseGroups?.[0] ?? keyPromise) || (promiseOfWork.get(keyUnit) ?? "");
    const draft = (k: string, title: string, st: PieceState, unit: string, ids: string[], mine: ActionableItem[]): Draft => {
      const l = linksOf(ids);
      const ownUnit = !!unit && unit !== `promise:${keyPromise}`; // The card of a whole promise is not one of its units.
      const prom = (promiseOfWork.get(unit) ?? "") || rowPromise || l.promise;
      const feat = l.feature || featKey(own);
      const fTitle = l.feature ? l.featureTitle : featTitle(own);
      return {
        key: k, title, state: st, rowKey: key, agentIds: ids, actionableItems: mine, unit, promise: prom,
        feature: feat, featureTitle: fTitle,
        openPromise: !!prom && openPromises.has(prom),
        ...(row?.hold && st === "idle" ? { hold: true as const } : {}),
        summary: !ids.length && !ownUnit && !mine.length && st !== "waiting" && st !== "frozen" && (!!own || !!keyPromise),
      };
    };
    const isFinishedNonWriter = (id: string): boolean => {
      const m = workers.get(id);
      if (!m || writes(m)) return false;
      const st = m.agent.status;
      return st !== "running" && st !== "initializing" && st !== "error";
    };
    // The row's recorded units: its work items with the workers dispatched on them, then its other workers by unit.
    const units = new Map<string, string[]>();
    const loose: string[] = [];
    for (const id of row?.workIds ?? []) units.set(low(id), (works.get(low(id))?.dispatch?.attempts ?? []).map(a => clean(a?.agentId)).filter(id2 => agentIds.includes(id2)));
    const claimed = new Set([...units.values()].flat());
    const rest = agentIds.map(id => workers.get(id)).filter((m): m is Member => !!m && !claimed.has(m.agent.id));
    for (const m of [...rest.filter(writes), ...rest.filter(m => !writes(m))]) {
      const unit = unitOf(m);
      if (units.has(unit)) units.get(unit)!.push(m.agent.id);
      else if (unit && (writes(m) || planIds.has(unit))) units.set(unit, [m.agent.id]);
      else loose.push(m.agent.id); // A check of an unplanned unit with no writer beside it, or a worker with no unit: no separate piece is recorded.
    }
    if (units.size < 2) {
      const soleUnit = [...units.keys()][0] ?? (keyPromise ? "" : keyUnit);
      // A finished reviewer/checker/helper that wrote nothing is not a piece on its own.
      if (state === "idle" && !keyPromise && !items.length && !row?.workIds?.length && !planIds.has(soleUnit)
        && agentIds.length > 0 && agentIds.every(isFinishedNonWriter)) {
        return;
      }
      put(draft(key, name, state, soleUnit, [...agentIds], items));
      return;
    }
    const badges = new Map((rows[key]?.agentBadges ?? []).map(b => [b.id, b]));
    const stateOfAgent = (id: string): PieceState => {
      if (items.some(a => a.kind === "ask-agent" && a.id === id)) return "waiting";
      const st = workers.get(id)?.agent.status;
      if (st === "error" || badges.get(id)?.frozen || row!.errors.some(e => e.id === id)) return "frozen";
      return st === "running" || st === "initializing" ? "building" : "idle";
    };
    const isFinishedWork = (w: SchedulerWork | undefined): boolean =>
      isLandedWork(w);
    const split = [...units].map(([unit, ids]) => {
      const w = works.get(unit);
      const mine = items.filter(a => (a.kind === "ask-agent" ? ids.includes(a.id) : low(a.id) === unit));
      const states = ids.map(stateOfAgent);
      if (mine.some(a => a.kind !== "ask-agent")) states.push("waiting");
      else if (w && STOPPED_WORK.includes(low(w.state))) states.push("frozen");
      const st = states.length
        ? (isFinishedWork(w) && states.every(s => s === "idle") ? recordedState(w) : states.reduce(moreUrgent))
        : recordedState(w);
      return draft(`${key}#${unit}`, titleOf(unit, ids) || name, st, unit, ids, mine);
    });
    // A check that names no unit here, a lead's question or a stop that belongs to no single unit still shows, under the row's own name.
    // Finished non-writers that wrote nothing are not pieces.
    const activeLoose = loose.filter(id => !isFinishedNonWriter(id) || stateOfAgent(id) !== "idle");
    const left = [...activeLoose, ...agentIds.filter(id => !workers.has(id))];
    const looseState = activeLoose.length ? activeLoose.map(stateOfAgent).reduce(moreUrgent) : null;
    const lost = (state === "waiting" || state === "frozen") && !split.some(d => d.state === state) ? state : null;
    const unclaimed = items.filter(a => !split.some(d => d.actionableItems.includes(a)));
    const leftState = unclaimed.length ? "waiting" : lost ?? looseState;
    split.forEach(put);
    if (leftState) put(draft(key, name, leftState, "", left, unclaimed));
  };
  for (const r of [...timeline.shown, ...timeline.quiet]) addRow(r.key, r.name, pieceStateOf(r, rows[r.key]), r);
  for (const c of [...timeline.approved, ...timeline.coming]) addRow(c.key, c.name, COMING_STATE_META[comingStateOf(c)].pieceState);
  const landedMap = new Map((timeline.landed ?? []).map(l => [l.row.key, l]));
  for (const f of [...timing.finishedRows, ...timing.landedTodayRows]) {
    const lEntry = landedMap.get(f.key);
    const r = lEntry?.row;
    // Its agents have stopped; only the links count here, so the row is one piece until history names its units.
    // A row of several work items is one piece per item, each in its own state: one shipped item does not make the others live.
    if (f.parts) {
      const promise = f.parts.map(p => promiseOfWork.get(low(p.workId))).find(Boolean) ?? promiseKey(/^(?:work:)?promise:(.+)$/.exec(f.key)?.[1]);
      for (const p of f.parts) {
        const unit = canonical(low(p.workId));
        const pProm = promiseOfWork.get(low(p.workId)) ?? promise;
        put({ key: `${f.key}#${unit}`, title: titleOf(unit, []) || f.name, state: p.live && liveAllowedForWork(p.workId) ? "live" : "built", rowKey: f.key, agentIds: [], actionableItems: [],
          unit, promise: pProm, openPromise: !!pProm && openPromises.has(pProm), feature: "", featureTitle: "", summary: false });
      }
    } else addRow(f.key, f.name, f.liveWord === "Live since" && liveAllowedForRow(f.key, r, lEntry) ? "live" : "built");
    for (const d of r ? (draftsByRowKey.get(f.key) ?? []) : []) {
      const l = linksOf(r!.agentIds);
      d.promise ||= promiseKey(r!.promiseIds?.[0] ?? r!.promiseGroups?.[0]) || l.promise;
      d.openPromise ||= !!d.promise && openPromises.has(d.promise);
      if (!d.feature) { d.feature = l.feature; d.featureTitle = l.featureTitle; }
    }
  }

  // History names more units of the promises and features already on the page. It never adds a feature.
  const linkOfUnit = (recs: typeof historyUnits) => {
    const label = clean(recs.find(u => clean(u.feature))?.feature);
    return { promise: recs.map(u => promiseKey(u.promiseId) || (promiseOfWork.get(low(u.workId)) ?? "")).find(Boolean) ?? "", feature: featKey(label), featureTitle: featTitle(label) };
  };
  for (const d of drafts) {
    const planFallback = planByKey.get(d.key) ?? planForUnit(d.unit);
    if (d.state === "built" && landedUnit(d.unit, planFallback)) d.state = "live"; // The landing may be recorded only under the unit's branch.
    const l = linkOfUnit(byUnit.get(d.unit) ?? []);
    d.promise ||= l.promise;
    d.openPromise ||= !!d.promise && openPromises.has(d.promise);
    if (!d.feature) { d.feature = l.feature; d.featureTitle = l.featureTitle; }
  }
  const isPlannedHold = (p: Planned): boolean => {
    const lane = low(p.key.split(":")[1]);
    const entry = blockedByLaneUnit.get(`${lane}/${p.id}`);
    if (entry) return isBlockedUnitHold(entry);
    return overflowIsHoldLanes.has(lane);
  };
  const putPlanned = (p: Planned) => {
    const isLive = p.inRunningVersion !== undefined
      ? (p.inRunningVersion === true && landedUnit(p.id, p))
      : (landedUnit(p.id, p) || (p.branch ? landedUnit(canonical(p.branch), p) : false));
    const noCode = !isLive && p.codeState === "missing" && !unitHasRecordedCode(p.id, p.branch);
    const done: PieceState = isLive ? "live" : noCode ? "doneNoCode" : "built";
    const hold = p.status === "blocked" && isPlannedHold(p);
    const blockedState: PieceState = hold ? "idle" : "frozen";
    const state: PieceState = p.status === "done" ? done : p.status === "blocked" ? blockedState : p.status === "running" ? "idle" : "notStarted";
    const l = linkOfUnit(byUnit.get(p.id) ?? []);
    const worked = p.status === "done" ? (draftsByUnit.get(p.id) ?? []).find(d => !isPlanKey(d.key)) : undefined;
    if (worked) { // The record says finished: a parked worker does not undo that (unless no code is recorded), a working or stuck one does.
      if (done !== "doneNoCode" && (worked.state === "idle" || worked.state === "notStarted")) worked.state = done;
      return;
    }
    const prom = (promiseOfWork.get(p.id) ?? "") || l.promise;
    const laneId = low(p.key.split(":")[1]);
    const pieceTitle = hold ? (p.featureTitle || `${laneLabel(laneId)} on hold`) : (p.goal || featureName(p.id) || p.id);
    put({ key: p.key, title: pieceTitle, state, rowKey: null, agentIds: [], actionableItems: [], unit: p.id, summary: false,
      ...(hold ? { hold: true as const } : {}),
      promise: prom, openPromise: !!prom && openPromises.has(prom), feature: p.feature, featureTitle: p.featureTitle });
  };
  const featured = plan.filter(p => p.feature);
  const opens = (p: Planned) => p.status !== "done" && !p.hidden;
  featured.filter(opens).forEach(putPlanned);
  const onPage = new Set(drafts.flatMap(d => [d.feature, featKey(promiseTitle.get(d.promise))]).filter(Boolean));
  featured.filter(p => !opens(p) && (onPage.has(p.feature) || (draftsByUnit.get(p.id)?.length ?? 0) > 0)).forEach(putPlanned);
  // A row that history names by its own feature label, while every unit behind it is planned under another feature, is those units' row.
  const unitsByHistoryFeature = new Map<string, string[]>();
  for (const [unit, recs] of byUnit) {
    for (const u of recs) {
      const fk = featKey(u.feature);
      if (!fk) continue;
      let list = unitsByHistoryFeature.get(fk);
      if (!list) { list = []; unitsByHistoryFeature.set(fk, list); }
      if (!list.includes(unit)) list.push(unit);
    }
  }
  for (const d of drafts.filter(x => x.summary && !x.promise && x.feature)) {
    const units = unitsByHistoryFeature.get(d.feature) ?? [];
    const own = units.map(unit => (draftsByUnit.get(unit) ?? []).find(x => x !== d && x.feature !== d.feature && planFeature(x)));
    if (!own.length || own.some(x => !x)) continue;
    for (const x of own) {
      if (!x!.rowKey && d.rowKey) {
        x!.rowKey = d.rowKey;
        let rList = draftsByRowKey.get(d.rowKey);
        if (!rList) { rList = []; draftsByRowKey.set(d.rowKey, rList); }
        if (!rList.includes(x!)) rList.push(x!);
      }
    }
    removeDraft(d);
  }
  const openSince = timing.todayStartEtMs - OPEN_ROW_MS;
  const seenPromises = new Set(drafts.map(d => d.promise).filter(Boolean)), seenFeatures = new Set(drafts.map(d => d.feature).filter(Boolean));
  for (const [unit, recs] of byUnit) {
    // Skip alias keys populated only via another unit's workId; that workId's own entry emits the piece (with accurate live state).
    if (recs.every(u => !!low(u.workId) && canonical(low(u.workId)) !== unit)) continue;
    const l = linkOfUnit(recs);
    if (!(l.promise ? seenPromises.has(l.promise) : seenFeatures.has(l.feature)) || (draftsByUnit.get(unit)?.length ?? 0) > 0) continue;
    const landedAt = Math.max(0, ...recs.map(u => u.landedAt ?? 0)), builtAt = Math.max(0, ...recs.map(u => u.builtAt ?? 0));
    const lastAt = Math.max(0, ...recs.map(u => u.lastEventAt ?? 0));
    if (!landedAt && !builtAt && lastAt < openSince) continue; // Tried and left: nothing was built.
    put({ key: `unit:${unit}`, title: planned.get(unit) || featureName(unit) || unit, state: builtAt > landedAt ? "built" : landedAt ? (landedUnit(unit) ? "live" : "built") : "idle",
      rowKey: null, agentIds: [], actionableItems: [], unit, summary: false, openPromise: !!l.promise && openPromises.has(l.promise), ...l });
  }

  // An open work item with nobody on it can have no row of its own (e.g. a hidden lane). It joins its feature on the page, so the feature
  // never reads as all built. It never adds a feature, never crosses a clashing promise/feature, never downgrades a live piece, skips
  // superseded/replaced/ended items and stale parked/blocked/queued items with no agent (held stays visible as waiting on owner), and
  // matches history landings via the index built above.
  type WorkExtra = SchedulerWork & {
    superseded?: boolean;
    supersededBy?: string | null;
    supersedes?: string | null;
    waveRef?: string | null;
    directionRef?: string | null;
    bindEpoch?: number | null;
    unit?: string | null;
  };
  const workLastAt = (w: SchedulerWork): number => {
    const times = [
      w.parkedAt, w.updatedAt, w.retired?.ts, w.resumedAt, w.heldAt, w.createdAt,
      ...(w.checkpoints ?? []).map(c => c?.ts),
      ...(w.dispatch?.attempts ?? []).map(a => a?.ts),
    ].map(v => (typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN)).filter(Number.isFinite);
    return times.length ? Math.max(...times) : NaN;
  };
  const workUnitKeys = (w: WorkExtra): string[] => {
    const keys: string[] = [];
    const wr = low(clean(w.waveRef));
    if (wr) keys.push(`wref:${wr}`);
    const dr = low(clean(w.directionRef));
    if (dr.startsWith("wave:")) keys.push(`wref:${dr}`);
    const u = canonical(low(clean(w.unit)));
    if (u) keys.push(`unit:${u}`);
    return uniq(keys);
  };
  const AGE_OUT_WORK_STATES = new Set(["parked", "blocked", "queued"]);
  const hasVisibleAgent = (w: SchedulerWork): boolean => (w.dispatch?.attempts ?? []).some(a => {
    const aid = clean(a?.agentId);
    return !!aid && visible.has(aid);
  });
  // Only `held` waits on the owner to resume (workWaitsOnOwner); stale parked/blocked/queued records with no visible agent age out.
  const isStaleWork = (w: SchedulerWork): boolean => {
    const rawSt = low(w.state);
    if (!AGE_OUT_WORK_STATES.has(rawSt) || workWaitsOnOwner({ state: rawSt })) return false;
    if (hasVisibleAgent(w)) return false;
    const at = workLastAt(w);
    return Number.isFinite(at) && at < openSince;
  };
  const explicitlySuperseded = new Set<string>();
  const worksByUnitKey = new Map<string, [string, WorkExtra][]>();
  for (const [wid, rawW] of works) {
    const wm = rawW as WorkExtra;
    if (wm.superseded === true || ENDED_WORK_STATES.has(low(wm.state)) || isStaleWork(wm)) continue;
    const sup = low(clean(wm.supersedes));
    if (sup) explicitlySuperseded.add(sup);
    for (const uk of workUnitKeys(wm)) {
      const list = worksByUnitKey.get(uk) ?? [];
      list.push([wid, wm]);
      worksByUnitKey.set(uk, list);
    }
  }
  const isNewerWork = (other: WorkExtra, w: WorkExtra): boolean => {
    if (Number.isSafeInteger(other.bindEpoch) && Number.isSafeInteger(w.bindEpoch) && other.bindEpoch !== w.bindEpoch) {
      return (other.bindEpoch as number) > (w.bindEpoch as number);
    }
    const oCreated = Date.parse(clean(other.createdAt));
    const wCreated = Date.parse(clean(w.createdAt));
    if (Number.isFinite(oCreated) && Number.isFinite(wCreated) && oCreated !== wCreated) return oCreated > wCreated;
    const oLast = workLastAt(other);
    const wLast = workLastAt(w);
    return Number.isFinite(oLast) && Number.isFinite(wLast) && oLast > wLast;
  };
  const isSupersededWork = (id: string, w: WorkExtra, ownPromise: string): boolean => {
    if (w.superseded === true) return true;
    const supBy = low(clean(w.supersededBy));
    const supTarget = supBy ? works.get(supBy) as WorkExtra | undefined : undefined;
    if (supTarget && supTarget.superseded !== true && !ENDED_WORK_STATES.has(low(supTarget.state)) && !isStaleWork(supTarget)) return true;
    if (explicitlySuperseded.has(id)) return true;
    for (const uk of workUnitKeys(w)) {
      for (const [otherId, other] of worksByUnitKey.get(uk) ?? []) {
        if (otherId === id) continue;
        const otherPromise = promiseOfWork.get(otherId) ?? "";
        if (ownPromise && otherPromise && ownPromise !== otherPromise) continue;
        if (isNewerWork(other, w)) return true;
      }
    }
    return false;
  };
  const landedPromises = new Set(promises.filter(p => p.state === "landed").map(p => promiseKey(p.proposalId)));
  for (const [id, w] of works) {
    const rawSt = low(w.state);
    const st = recordedState(w);
    if (id.startsWith("promise:") || st === "built" || st === "live" || ENDED_WORK_STATES.has(rawSt)) continue;
    const ownPromise = promiseOfWork.get(id) ?? "";
    if (isSupersededWork(id, w as WorkExtra, ownPromise)) continue;
    if (isStaleWork(w)) continue;
    // Known-open states attach in their recorded state; failed maps to frozen and unknown maps to idle (same as pieceStateOf).
    const itemState: PieceState = OPEN_WORK_STATES.has(rawSt) ? st : FAILED_WORK_STATES.has(rawSt) ? "frozen" : "idle";
    const recs = historyRecsOfWork(w, id);
    const compatible = (u: (typeof historyUnits)[number]) => !ownPromise || !promiseKey(u.promiseId) || promiseKey(u.promiseId) === ownPromise;
    const compatRecs = recs.filter(compatible);
    const compatUnitRecs = (byUnit.get(canonical(id)) ?? []).filter(compatible);
    const l = linkOfUnit([...compatUnitRecs, ...compatRecs]);
    const promise = ownPromise || l.promise;
    if (landedPromises.has(promise) && !openPromises.has(promise)) continue;
    if (hasLandingInRecs(compatRecs)) continue;
    const names = new Set([canonical(id), ...compatRecs.map(u => canonical(low(u.unit)))].filter(Boolean));
    const candidate = { promise, feature: l.feature };
    const known = earliestMatchingDraft(names, d => !clash(d, { ...d, ...candidate }));
    if (!known && !(promise ? seenPromises.has(promise) : seenFeatures.has(l.feature))) continue;
    if (known && known.state !== "built") continue; // Already open, or already live (never downgrade).
    const baseKey = `work:${id}`;
    const existingBase = draftsByKey.get(baseKey);
    const itemKey = known
      ? known.key
      : existingBase && clash(existingBase, { ...existingBase, ...candidate })
        ? `${baseKey}#${promise || l.feature || "open"}`
        : baseKey;
    put({
      key: itemKey,
      title: titleOf(id, []) || id,
      state: itemState,
      rowKey: null,
      agentIds: [],
      actionableItems: [],
      unit: known?.unit ?? canonical(id),
      summary: false,
      openPromise: !!promise && openPromises.has(promise),
      ...l,
      promise,
    });
  }

  // Idle writers that carry a unit or feature label. Without a time limit every worker ever parked would come back.
  const shownAgents = new Set(drafts.flatMap(d => d.agentIds));
  for (const id of visible) {
    const m = workers.get(id)!;
    const l = linksOf([id]);
    if (shownAgents.has(id) || m.agent.status !== "idle" || !writes(m) || !(low(labels(m).unit) || l.feature)) continue;
    const unit = unitOf(m);
    const directUnits = uniq([unit, low(labels(m).unit), low(labels(m).branch), worktreeOf(m)].filter(Boolean).flatMap(k => [k, canonical(k)]));
    const byPlan = !!planFeature({ key: "", unit });
    const mine = directUnits.length
      ? earliestMatchingDraft(new Set(directUnits), d => byPlan || !clash(d, { ...d, ...l }))
      : undefined;
    if (mine) {
      mine.agentIds.push(id);
      if (mine.state === "notStarted") {
        mine.state = "idle";
      } else if ((mine.state === "live" || mine.state === "built") && !isPlanKey(mine.key)
        && !(planById.get(mine.unit) ?? []).some(p => p.status === "done")) {
        const recs = byUnit.get(mine.unit) ?? [];
        const landedAt = Math.max(0, ...recs.map(u => u.landedAt ?? 0));
        const at = effectiveAgentAt(m);
        if (landedAt > 0 && Number.isFinite(at) && at > landedAt) mine.state = "idle";
      }
      continue;
    }
    const at = effectiveAgentAt(m);
    if (!(at >= openSince)) continue;
    put({ key: unit ? `unit:${unit}` : `agent:${id}`, title: titleOf(unit, [id]) || l.featureTitle || "Unnamed work", state: "idle", rowKey: null, agentIds: [id], actionableItems: [], unit, summary: false, openPromise: !!l.promise && openPromises.has(l.promise), ...l });
  }

  // Reconcile idle/built pieces against direct landing evidence (unit, branch, worktree, workId).
  // Really abandoned work (no landing, or writer activity after the landing) stays idle.
  for (const d of drafts) {
    if (d.state !== "idle" && d.state !== "built") continue;
    const directKeys = uniq([
      d.unit,
      ...d.agentIds.flatMap(id => {
        const m = workers.get(id);
        return m ? [low(labels(m).unit), low(labels(m).branch), worktreeOf(m)] : [];
      }),
      ...(d.unit ? [...(branchesOfUnit.get(d.unit) ?? [])] : []),
    ].filter(Boolean).flatMap(k => [k, canonical(k)]));
    if (!directKeys.length) continue;
    const rawRecs = [...new Set(directKeys.flatMap(k => byUnit.get(k) ?? []))];
    const matchedWork = directKeys.map(k => works.get(k)).find(Boolean);
    const workShas = workShasOf(matchedWork);
    const recs = rawRecs.filter(u => {
      const uWork = low(clean(u.workId));
      const uSha = low(clean(u.landedSha));
      const uProm = promiseKey(u.promiseId);
      if (d.promise && uProm && uProm !== d.promise) return false;
      if (matchedWork && uWork && uWork !== low(matchedWork.workId)) return false;
      if (!matchedWork && d.unit && uWork && canonical(uWork) !== d.unit) return false;
      if (workShas.length > 0 && uSha && !workShas.some(s => shaMatch(uSha, s))) return false;
      return true;
    });
    const landedAt = Math.max(0, ...recs.map(u => u.landedAt ?? 0));
    const builtAt = Math.max(0, ...recs.map(u => u.builtAt ?? 0));
    const planFallback = planByKey.get(d.key) ?? planForUnit(d.unit);
    if (d.state === "idle") {
      const writerWorkedAfter = (cutoff: number) => d.agentIds.some(id => {
        const m = workers.get(id);
        if (!m || !writes(m)) return false;
        const at = effectiveAgentAt(m);
        return Number.isFinite(at) && at > cutoff;
      });
      if (landedAt > 0 && builtAt <= landedAt) {
        if (!writerWorkedAfter(landedAt)) {
          const isLive = landedInRecs(recs, planFallback);
          d.state = isLive ? "live" : "built";
        }
      } else if (landedAt === 0 && (matchedWork?.publish?.state === "published" || matchedWork?.retired?.outcome === "merged")) {
        const pubAt = Date.parse(clean(matchedWork.publish?.finishedAt) || clean(matchedWork.retired?.ts) || clean(matchedWork.updatedAt));
        if (!Number.isFinite(pubAt) || !writerWorkedAfter(pubAt)) {
          d.state = liveAllowedForWork(matchedWork.workId) ? "live" : "built";
        }
      } else if (low(matchedWork?.state) === "done") {
        d.state = "built";
      }
    } else if (d.state === "built") {
      const unitRecs = (d.unit ? (byUnit.get(d.unit) ?? []) : []).filter(u => recs.includes(u));
      if (landedInRecs(unitRecs, planFallback) || (hasDirectLanding(matchedWork) && liveAllowedForWork(matchedWork!.workId))) {
        d.state = "live";
      }
    }
    const l = linkOfUnit(recs);
    d.promise ||= l.promise;
    d.openPromise ||= !!d.promise && openPromises.has(d.promise);
    if (!d.feature) { d.feature = l.feature; d.featureTitle = l.featureTitle; }
  }

  // --- Features ---------------------------------------------------------------------------------------------------------------------
  const promisesOfFeature = new Map<string, Set<string>>();
  for (const d of drafts) {
    if (d.promise) {
      const pFeat = d.feature || (promiseTitle.get(d.promise) ? featKey(promiseTitle.get(d.promise)) : "");
      if (pFeat) promisesOfFeature.set(pFeat, (promisesOfFeature.get(pFeat) ?? new Set()).add(d.promise));
    }
  }
  const only = (set: Set<string> | undefined) => (set?.size === 1 ? [...set][0] : "");
  const buckets = new Map<string, { by: FeatureGroup["groupedBy"]; title: string; pieces: Draft[] }>();
  for (const d of drafts) {
    const pTitle = d.promise ? promiseTitle.get(d.promise) ?? "" : "";
    const pCanon = pTitle ? canonOf(pTitle) : "";
    const dCanon = d.feature ? canonOf(d.featureTitle || d.feature) : (!d.promise && d.title ? canonOf(d.title) : "");
    // An explicit promise beats a disagreeing feature label unless both resolve to a known feature via its promise title.
    const ownCanon = d.promise ? pCanon : dCanon;
    const ownCanonKey = ownCanon ? normalizeFeatureText(ownCanon) : "";
    const promise = d.promise || (d.feature ? only(promisesByTitle.get(d.feature)) || only(promisesOfFeature.get(d.feature)) : "");
    const canonPromises = ownCanonKey ? new Set([...(promisesByTitle.get(ownCanonKey) ?? []), ...(promisesOfFeature.get(ownCanonKey) ?? [])]) : undefined;
    const [key, by, title]: [string, FeatureGroup["groupedBy"], string] = ownCanonKey && canonPromises && canonPromises.size > 1
      ? [`feature:${ownCanonKey}`, "feature", ownCanon]
      : ownCanonKey && !promise
        ? [`feature:${ownCanonKey}`, "feature", ownCanon]
        : promise
          ? [`promise:${promise}`, "promise", (() => {
              const rawTitle = promiseTitle.get(promise) ?? "";
              const c = rawTitle ? canonOf(rawTitle) : "";
              if (c && normalizeFeatureText(rawTitle) !== normalizeFeatureText(c)) return c;
              return rawTitle;
            })()]
          : d.feature ? [`feature:${d.feature}`, "feature", d.featureTitle]
          : d.unit && blockedHoldIds.has(d.unit) && !blockedHoldIds.get(d.unit)!.feature
            ? [`hold-lane:${blockedHoldIds.get(d.unit)!.lane}`, "single", `${laneLabel(blockedHoldIds.get(d.unit)!.lane)} on hold`]
          : d.unit && planned.has(d.unit) ? [`plan:${d.unit}`, "plan", planned.get(d.unit)!]
          : [`single:${d.key}`, "single", ""];
    const b = buckets.get(key) ?? { by, title: title || d.title, pieces: [] };
    b.pieces.push(d);
    buckets.set(key, b);
  }
  const all = [...buckets].map(([key, b]): FeatureGroup => {
    const parts = b.pieces.filter(p => !p.summary);
    // An open promise whose recorded parts are all live is not live itself: its own row stays.
    // An empty `feat:` summary row (no agents, no unit, no ask, no open promise) never sits beside its own live pieces.
    const openSummary = b.pieces.some(p => p.summary && p.state !== "live" && (p.openPromise || (b.by === "promise" && openPromises.has(key.slice(8)))));
    const keepSummary = !parts.length || (parts.every(p => p.state === "live") && openSummary);
    const summary = b.pieces.find(p => p.summary);
    const pieces = (keepSummary ? b.pieces : parts)
      .map(({ key: k, title, state, rowKey, agentIds, actionableItems, hold }): FeaturePiece => ({ key: k, title, state, rowKey: rowKey ?? summary?.rowKey ?? null, agentIds, actionableItems, ...(hold ? { hold: true as const } : {}) }))
      .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
    return {
      key, title: b.title, pieces, builtCount: pieces.filter(p => p.state === "built" || p.state === "live").length,
      statusLine: groupStatusLine(pieces), live: pieces.length > 0 && pieces.every(p => p.state === "live"), groupedBy: b.by,
    };
  });

  // Moving, then frozen or waiting, then begun, then built, then not started. Names order the first four so a refresh moves nothing;
  // work not started keeps the plan's own order, and live features keep the newest-first order of the finished rows.
  const tier = (g: FeatureGroup): number => {
    if (g.pieces.some(p => p.state === "building" || p.state === "checking")) return 0;
    const c = groupCategory(g);
    if (c === "waiting" || c === "frozen") return 1;
    if (c === "builtNotLive") return 3;
    return g.pieces.every(p => p.state === "notStarted") ? 4 : 2;
  };
  const groups = all.filter(g => !g.live).map((g, i) => ({ g, i, t: tier(g) }))
    .sort((a, b) => a.t - b.t || (a.t === 4 ? a.i - b.i : a.g.title.localeCompare(b.g.title, "en") || (a.g.key < b.g.key ? -1 : 1))).map(x => x.g);
  const n = (c: FeatureGroupCategory) => groups.filter(g => groupCategory(g) === c).length;
  return {
    groups, live: all.filter(g => g.live), pieceTotal: all.reduce((sum, g) => sum + g.pieces.length, 0),
    counts: { moving: n("moving"), frozen: n("frozen"), waiting: n("waiting"), builtNotLive: n("builtNotLive"), planned: n("planned") },
  };
}
