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
import { featureName, managedWorktree, OPEN_ROW_MS, workerWrites, type ActionableItem, type ComingRow, type FeatureRow, type FeatureTimelineInput } from "./featureTimelineLogic.ts";
import type { FeatureRowTiming, FeatureTimelineTiming } from "./featureTimelineTiming.ts";
import type { SchedulerWork } from "./shellV2Logic.ts";
import { isHiddenLane, type Member } from "./teams.ts";

export type PieceState = "built" | "checking" | "building" | "idle" | "notStarted" | "neverStarted" | "frozen" | "waiting" | "doneNoCode" | "live";
/** `actionableItems`: what this piece itself needs from the owner. Its row's list can also name its sisters'. */
export type FeaturePiece = { key: string; title: string; state: PieceState; rowKey: string | null; agentIds: string[]; actionableItems: ActionableItem[] };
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
export const uniqItems = (items: readonly ActionableItem[]): ActionableItem[] =>
  items.filter((a, i) => items.findIndex(b => b.kind === a.kind && b.id === a.id) === i);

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

const WORDS: [PieceState, string][] = [
  ["waiting", "waiting on you"], ["frozen", "frozen"], ["checking", "checking"], ["building", "building"], ["idle", "idle"],
  ["neverStarted", "never started"], ["notStarted", "not started"], ["built", "built"], ["doneNoCode", "marked done, no code recorded"], ["live", "live"],
];
export function groupStatusLine(pieces: readonly FeaturePiece[]): string {
  if (pieces.length && pieces.every(p => p.state === "live")) return "Live";
  if (pieces.length && pieces.every(p => p.state === "built" || p.state === "live")) return "All built, not live yet";
  return WORDS.map(([s, word]) => [pieces.filter(p => p.state === s).length, word] as const)
    .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(", ");
}

/** A feature's one state, the most urgent first. Idle or partly built work with nothing moving has no header word of its own: planned. */
export function groupCategory(group: Pick<FeatureGroup, "pieces">): FeatureGroupCategory {
  const has = (...s: PieceState[]) => group.pieces.some(p => s.includes(p.state));
  if (has("waiting")) return "waiting";
  if (has("frozen", "neverStarted")) return "frozen";
  if (has("building", "checking")) return "moving";
  return group.pieces.length > 0 && group.pieces.every(p => p.state === "built" || p.state === "live") ? "builtNotLive" : "planned";
}

/** Two records of one piece: the more urgent state is the piece's state. */
const URGENCY: PieceState[] = ["waiting", "frozen", "neverStarted", "checking", "building", "built", "idle", "notStarted", "doneNoCode", "live"];
const moreUrgent = (a: PieceState, b: PieceState) => (URGENCY.indexOf(b) < URGENCY.indexOf(a) ? b : a);

/** `summary`: the row only stands for a whole feature or promise, with no agent, unit, ask or stop of its own, so its recorded units replace it. */
type Draft = FeaturePiece & { unit: string; promise: string; feature: string; featureTitle: string; summary: boolean };

export function groupFeatures(timing: FeatureTimelineTiming, extra: FeatureGroupsExtra = {}): FeatureGroups {
  const { timeline, rows } = timing;
  const project = low(extra.projectId);
  const status = extra.status ?? null;
  const history = extra.history === undefined ? status?.history : extra.history;
  const historyUnits = (Array.isArray(history?.units) ? history.units : []).filter(u => low(u.unit) && u.nothingToLand !== true);
  const runningState = history?.runningVersionState;
  const runningChecked = runningState === "checked";
  const runningUnknown = runningState === "unknown";
  const workRunning = history?.workRunning ?? {};

  // --- What is recorded -------------------------------------------------------------------------------------------------------------
  const view = extra.views?.find(v => low(v.team.id) === project);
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
  for (const src of [status?.laneNext, status?.laneFeatureUnits]) {
    for (const [k, units] of Object.entries(src ?? {})) {
      const lane = low(k).slice(project.length + 1);
      if (!lane || !low(k).startsWith(`${project}/`)) continue;
      for (const u of units ?? []) {
        const id = low(u?.id), branch = low(u?.branch);
        if (!id) continue;
        planIds.add(id);
        if (branch) unitsOfBranch.set(branch, (unitsOfBranch.get(branch) ?? new Set()).add(id));
        plan.push({
          key: `next:${lane}:${u.id}`, id, status: low(u.status), goal: featureName(u.goal), feature: featureKey(u.feature),
          featureTitle: featureName(u.feature), hidden: hiddenLanes.has(lane), branch,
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
  /** The feature the plan records for a piece. An id that two lanes give to different features names neither. */
  const planFeature = (d: { key: string; unit: string }): Planned | undefined => {
    const own = planByKey.get(d.key);
    if (own) return own.feature ? own : undefined;
    const hits = d.unit ? plan.filter(p => p.id === d.unit) : [];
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
    const t = featureKey(p.title);
    if (t) promisesByTitle.set(t, (promisesByTitle.get(t) ?? new Set()).add(id));
    if (p.state !== "landed") openPromises.add(id);
    for (const w of p.workIds ?? []) if (!promiseOfWork.has(low(w))) promiseOfWork.set(low(w), id);
  }
  const works = new Map((status?.work ?? []).filter(w => low(w.project) === project).map(w => [low(w.workId), w]));
  for (const [id, w] of works) if (!promiseOfWork.has(id) && promiseKey(w.promiseRef)) promiseOfWork.set(id, promiseKey(w.promiseRef));
  const planned = new Map<string, string>();
  for (const src of [status?.laneBlocked, status?.laneNext, status?.laneFeatureUnits]) {
    for (const [lane, units] of Object.entries(src ?? {})) {
      if (low(lane).startsWith(`${project}/`)) for (const u of units ?? []) if (low(u?.id) && !planned.has(low(u.id))) planned.set(low(u.id), featureName(u.goal));
    }
  }

  // History lookup is prepared before rows so recordedState and finishedRows can verify running-version containment.
  const byUnit = new Map<string, typeof historyUnits>();
  for (const u of historyUnits) { const k = canonical(low(u.unit)); byUnit.set(k, [...(byUnit.get(k) ?? []), u]); }
  /** A finished unit is live only when history has its landing, nothing newer waits to land, and (on a checked repo) the running server contains it. */
  const landedUnit = (id: string, planFallback?: Planned) => {
    const recs = byUnit.get(id) ?? [];
    const landedAt = Math.max(0, ...recs.map(u => u.landedAt ?? 0));
    const builtAt = Math.max(0, ...recs.map(u => u.builtAt ?? 0));
    if (builtAt > landedAt) return false;
    if (landedAt > 0) {
      const landingRecs = recs.filter(u => (u.landedAt ?? 0) === landedAt);
      if (runningChecked) {
        if (landingRecs.some(u => u.inRunningVersion === true)) return true;
        return landingRecs.every(u => u.inRunningVersion === "unknown" || u.inRunningVersion === undefined) && planFallback?.inRunningVersion === true;
      }
      if (runningUnknown) return false;
      return !landingRecs.some(u => u.inRunningVersion === false || u.inRunningVersion === "unknown");
    }
    if (planFallback?.inRunningVersion === true && !runningUnknown) return true;
    return false;
  };
  const workHasRecordedCode = (w: SchedulerWork | undefined): boolean => {
    if (!w) return false;
    if (w.publish?.state === "published" || w.retired?.outcome === "merged") return true;
    if (clean(w.publish?.sha) || clean((w as { landedSha?: string }).landedSha)) return true;
    if ((w.checkpoints ?? []).some(cp => clean((cp as { verificationSha?: string })?.verificationSha))) return true;
    if ((w.dispatch?.attempts ?? []).some(a => a?.outcome === "passed" && clean((a as { tip?: string })?.tip))) return true;
    return false;
  };
  const unitHasRecordedCode = (unitId: string, branch: string): boolean => {
    const recs = [...(byUnit.get(unitId) ?? []), ...(branch ? (byUnit.get(canonical(branch)) ?? []) : [])];
    if (recs.some(u => (u.landedAt ?? 0) > 0 || (u.builtAt ?? 0) > 0 || !!clean(u.landedSha))) return true;
    return workHasRecordedCode(works.get(unitId));
  };
  const liveAllowedForWork = (workId: string): boolean => {
    const wid = low(workId);
    if (runningUnknown) return false;
    const flagged = workRunning[wid];
    if (flagged === false || flagged === "unknown") return false;
    if (flagged === true) return true;
    if (!runningChecked) return true;
    // Checked repo with no direct workRunning verdict: require a matching history unit verified in the running version.
    const w = works.get(wid);
    const pubSha = low(clean(w?.publish?.sha));
    const hits = historyUnits.filter(u =>
      low(u.workId) === wid || canonical(low(u.unit)) === canonical(wid)
      || (!!pubSha && !!clean(u.landedSha) && (low(u.landedSha).startsWith(pubSha) || pubSha.startsWith(low(u.landedSha)))),
    );
    const landedAt = Math.max(0, ...hits.map(u => u.landedAt ?? 0));
    const builtAt = Math.max(0, ...hits.map(u => u.builtAt ?? 0));
    if (landedAt > 0 && landedAt >= builtAt) {
      return hits.some(u => (u.landedAt ?? 0) === landedAt && u.inRunningVersion === true);
    }
    return false;
  };
  const liveAllowedForRow = (key: string, row: FeatureRow | undefined): boolean => {
    if (runningUnknown) return false;
    if (!runningChecked) return true;
    if (row?.workIds?.length) return row.workIds.every(liveAllowedForWork);
    const keyUnit = canonical(low(/^(?:unit:|wt:[^/]+\/|work:|next:[^:]*:)(.+)$/.exec(key)?.[1]));
    if (keyUnit && !keyUnit.startsWith("promise:")) return landedUnit(keyUnit) || liveAllowedForWork(keyUnit);
    return false;
  };

  // --- Pieces -----------------------------------------------------------------------------------------------------------------------
  const drafts: Draft[] = [];
  const clash = (a: Draft, b: Draft) => (a.promise && b.promise ? a.promise !== b.promise : !!a.feature && !!b.feature && a.feature !== b.feature);
  const isPlanKey = (key: string) => key.startsWith("next:");
  const put = (d: Draft): void => {
    const planOf = planFeature(d);
    if (planOf) { d.feature = planOf.feature; d.featureTitle = planOf.featureTitle; d.title = planOf.goal || d.title; }
    // Two lanes can give two units the same id: two plan entries are never one piece.
    const same = drafts.find(x => x.key === d.key)
      ?? (d.unit ? drafts.find(x => x.unit === d.unit && !clash(x, d) && !(isPlanKey(x.key) && isPlanKey(d.key))) : undefined);
    if (!same) { drafts.push(d); return; }
    same.state = moreUrgent(same.state, d.state);
    same.agentIds = uniq([...same.agentIds, ...d.agentIds]);
    same.actionableItems = uniqItems([...same.actionableItems, ...d.actionableItems]);
    same.rowKey ??= d.rowKey;
    same.promise ||= d.promise;
    if (!same.feature) { same.feature = d.feature; same.featureTitle = d.featureTitle; }
  };
  /** The links the agents themselves carry; a writer's label comes before a reviewer's. */
  const linksOf = (ids: readonly string[]) => {
    const ms = ids.map(id => workers.get(id)).filter((m): m is Member => !!m).sort((a, b) => Number(writes(b)) - Number(writes(a)));
    const promise = ms.map(m => promiseKey(labels(m)["vs.promise-ref"])).find(Boolean) ?? "";
    const label = ms.map(m => clean(labels(m).feature)).find(Boolean) ?? "";
    return { promise, feature: featureKey(label), featureTitle: featureName(label) };
  };
  const titleOf = (unit: string, ids: readonly string[]): string => {
    const m = ids.map(id => workers.get(id)).filter((x): x is Member => !!x).sort((a, b) => Number(writes(b)) - Number(writes(a)))[0];
    return planned.get(unit) || featureName(m ? labels(m).job : "") || featureName(works.get(unit)?.nextAction) || featureName(unit);
  };

  const addRow = (key: string, name: string, state: PieceState, row?: FeatureRow) => {
    const agentIds = row?.agentIds ?? [], items = row?.actionableItems ?? [];
    const own = key.startsWith("feat:") ? key.slice(5) : "";
    const keyUnit = canonical(low(/^(?:unit:|wt:[^/]+\/|work:|next:[^:]*:)(.+)$/.exec(key)?.[1]));
    const keyPromise = /^(?:work:)?promise:(.+)$/.exec(key)?.[1];
    const rowPromise = promiseKey(row?.promiseIds?.[0] ?? row?.promiseGroups?.[0] ?? keyPromise) || (promiseOfWork.get(keyUnit) ?? "");
    const draft = (k: string, title: string, st: PieceState, unit: string, ids: string[], mine: ActionableItem[]): Draft => {
      const l = linksOf(ids);
      const ownUnit = !!unit && unit !== `promise:${keyPromise}`; // The card of a whole promise is not one of its units.
      return {
        key: k, title, state: st, rowKey: key, agentIds: ids, actionableItems: mine, unit, promise: (promiseOfWork.get(unit) ?? "") || rowPromise || l.promise,
        feature: l.feature || featureKey(own), featureTitle: l.feature ? l.featureTitle : featureName(own),
        summary: !ids.length && !ownUnit && !mine.length && st !== "waiting" && st !== "frozen" && (!!own || !!keyPromise),
      };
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
      put(draft(key, name, state, [...units.keys()][0] ?? (keyPromise ? "" : keyUnit), [...agentIds], items));
      return;
    }
    const badges = new Map((rows[key]?.agentBadges ?? []).map(b => [b.id, b]));
    const stateOfAgent = (id: string): PieceState => {
      if (items.some(a => a.kind === "ask-agent" && a.id === id)) return "waiting";
      const st = workers.get(id)?.agent.status;
      if (st === "error" || badges.get(id)?.frozen || row!.errors.some(e => e.id === id)) return "frozen";
      return st === "running" || st === "initializing" ? "building" : "idle";
    };
    // With no agent to go by, the work item's own record speaks. A landing only history knows is added below.
    const recordedState = (w: SchedulerWork | undefined): PieceState => {
      if (w?.publish?.state === "published" || w?.retired?.outcome === "merged") {
        return liveAllowedForWork(w.workId) ? "live" : "built";
      }
      const st = low(w?.state);
      if (st === "done") return "built";
      if (st === "queued") return "notStarted";
      if (isCheckingWorkState(st)) return "checking";
      return "idle";
    };
    const split = [...units].map(([unit, ids]) => {
      const w = works.get(unit);
      const mine = items.filter(a => (a.kind === "ask-agent" ? ids.includes(a.id) : low(a.id) === unit));
      const states = ids.map(stateOfAgent);
      if (mine.some(a => a.kind !== "ask-agent")) states.push("waiting");
      else if (w && ["blocked", "parked", "held"].includes(low(w.state))) states.push("frozen");
      return draft(`${key}#${unit}`, titleOf(unit, ids) || name, states.length ? states.reduce(moreUrgent) : recordedState(w), unit, ids, mine);
    });
    // A check that names no unit here, a lead's question or a stop that belongs to no single unit still shows, under the row's own name.
    const left = [...loose, ...agentIds.filter(id => !workers.has(id))];
    const looseState = loose.length ? loose.map(stateOfAgent).reduce(moreUrgent) : null;
    const lost = (state === "waiting" || state === "frozen") && !split.some(d => d.state === state) ? state : null;
    const unclaimed = items.filter(a => !split.some(d => d.actionableItems.includes(a)));
    const leftState = unclaimed.length ? "waiting" : lost ?? looseState;
    split.forEach(put);
    if (leftState) put(draft(key, name, leftState, "", left, unclaimed));
  };
  for (const r of [...timeline.shown, ...timeline.quiet]) addRow(r.key, r.name, pieceStateOf(r, rows[r.key]), r);
  for (const c of [...timeline.approved, ...timeline.coming]) addRow(c.key, c.name, COMING_STATE_META[comingStateOf(c)].pieceState);
  const landed = new Map((timeline.landed ?? []).map(l => [l.row.key, l.row]));
  for (const f of [...timing.finishedRows, ...timing.landedTodayRows]) {
    const r = landed.get(f.key);
    // Its agents have stopped; only the links count here, so the row is one piece until history names its units.
    // A row of several work items is one piece per item, each in its own state: one shipped item does not make the others live.
    if (f.parts) {
      const promise = f.parts.map(p => promiseOfWork.get(low(p.workId))).find(Boolean) ?? promiseKey(/^(?:work:)?promise:(.+)$/.exec(f.key)?.[1]);
      for (const p of f.parts) {
        const unit = canonical(low(p.workId));
        put({ key: `${f.key}#${unit}`, title: titleOf(unit, []) || f.name, state: p.live && liveAllowedForWork(p.workId) ? "live" : "built", rowKey: f.key, agentIds: [], actionableItems: [],
          unit, promise: promiseOfWork.get(low(p.workId)) ?? promise, feature: "", featureTitle: "", summary: false });
      }
    } else addRow(f.key, f.name, f.liveWord === "Live since" && liveAllowedForRow(f.key, r) ? "live" : "built");
    for (const d of r ? drafts.filter(x => x.rowKey === f.key) : []) {
      const l = linksOf(r!.agentIds);
      d.promise ||= promiseKey(r!.promiseIds?.[0] ?? r!.promiseGroups?.[0]) || l.promise;
      if (!d.feature) { d.feature = l.feature; d.featureTitle = l.featureTitle; }
    }
  }

  // History names more units of the promises and features already on the page. It never adds a feature.
  const linkOfUnit = (recs: typeof historyUnits) => {
    const label = clean(recs.find(u => clean(u.feature))?.feature);
    return { promise: recs.map(u => promiseKey(u.promiseId) || (promiseOfWork.get(low(u.workId)) ?? "")).find(Boolean) ?? "", feature: featureKey(label), featureTitle: featureName(label) };
  };
  for (const d of drafts) {
    if (d.state === "built" && landedUnit(d.unit)) d.state = "live"; // The landing may be recorded only under the unit's branch.
    const l = linkOfUnit(byUnit.get(d.unit) ?? []);
    d.promise ||= l.promise;
    if (!d.feature) { d.feature = l.feature; d.featureTitle = l.featureTitle; }
  }
  const putPlanned = (p: Planned) => {
    const isLive = landedUnit(p.id, p) || (p.branch ? landedUnit(canonical(p.branch), p) : false);
    const noCode = !isLive && p.codeState === "missing" && !unitHasRecordedCode(p.id, p.branch);
    const done: PieceState = isLive ? "live" : noCode ? "doneNoCode" : "built";
    const state: PieceState = p.status === "done" ? done : p.status === "blocked" ? "frozen" : p.status === "running" ? "idle" : "notStarted";
    const l = linkOfUnit(byUnit.get(p.id) ?? []);
    const worked = p.status === "done" ? drafts.find(d => d.unit === p.id && !isPlanKey(d.key)) : undefined;
    if (worked) { // The record says finished: a parked worker does not undo that (unless no code is recorded), a working or stuck one does.
      if (done !== "doneNoCode" && (worked.state === "idle" || worked.state === "notStarted")) worked.state = done;
      return;
    }
    put({ key: p.key, title: p.goal || featureName(p.id) || p.id, state, rowKey: null, agentIds: [], actionableItems: [], unit: p.id, summary: false,
      promise: (promiseOfWork.get(p.id) ?? "") || l.promise, feature: p.feature, featureTitle: p.featureTitle });
  };
  const featured = plan.filter(p => p.feature);
  const opens = (p: Planned) => p.status !== "done" && !p.hidden;
  featured.filter(opens).forEach(putPlanned);
  const onPage = new Set(drafts.flatMap(d => [d.feature, featureKey(promiseTitle.get(d.promise))]).filter(Boolean));
  featured.filter(p => !opens(p) && (onPage.has(p.feature) || drafts.some(d => d.unit === p.id))).forEach(putPlanned);
  // A row that history names by its own feature label, while every unit behind it is planned under another feature, is those units' row.
  for (const d of drafts.filter(x => x.summary && !x.promise && x.feature)) {
    const units = [...byUnit].filter(([, recs]) => recs.some(u => featureKey(u.feature) === d.feature)).map(([unit]) => unit);
    const own = units.map(unit => drafts.find(x => x !== d && x.unit === unit && x.feature !== d.feature && planFeature(x)));
    if (!own.length || own.some(x => !x)) continue;
    for (const x of own) x!.rowKey ??= d.rowKey;
    drafts.splice(drafts.indexOf(d), 1);
  }
  const openSince = timing.todayStartEtMs - OPEN_ROW_MS;
  const seenPromises = new Set(drafts.map(d => d.promise).filter(Boolean)), seenFeatures = new Set(drafts.map(d => d.feature).filter(Boolean));
  for (const [unit, recs] of byUnit) {
    const l = linkOfUnit(recs);
    if (!(l.promise ? seenPromises.has(l.promise) : seenFeatures.has(l.feature)) || drafts.some(d => d.unit === unit)) continue;
    const landedAt = Math.max(0, ...recs.map(u => u.landedAt ?? 0)), builtAt = Math.max(0, ...recs.map(u => u.builtAt ?? 0));
    const lastAt = Math.max(0, ...recs.map(u => u.lastEventAt ?? 0));
    if (!landedAt && !builtAt && lastAt < openSince) continue; // Tried and left: nothing was built.
    put({ key: `unit:${unit}`, title: planned.get(unit) || featureName(unit) || unit, state: builtAt > landedAt ? "built" : landedAt ? (landedUnit(unit) ? "live" : "built") : "idle",
      rowKey: null, agentIds: [], actionableItems: [], unit, summary: false, ...l });
  }

  // Idle writers that carry a unit or feature label. Without a time limit every worker ever parked would come back.
  const shownAgents = new Set(drafts.flatMap(d => d.agentIds));
  for (const id of visible) {
    const m = workers.get(id)!;
    const l = linksOf([id]);
    if (shownAgents.has(id) || m.agent.status !== "idle" || !writes(m) || !(low(labels(m).unit) || l.feature)) continue;
    const unit = unitOf(m);
    const byPlan = !!planFeature({ key: "", unit });
    const mine = unit ? drafts.find(d => d.unit === unit && (byPlan || !clash(d, { ...d, ...l }))) : undefined;
    if (mine) {
      mine.agentIds.push(id);
      if (mine.state === "notStarted") mine.state = "idle";
      continue;
    }
    const at = Date.parse(clean((m.agent as { lastActivityAt?: string | null }).lastActivityAt) || clean(m.agent.updatedAt));
    if (!(at >= openSince)) continue;
    put({ key: unit ? `unit:${unit}` : `agent:${id}`, title: titleOf(unit, [id]) || l.featureTitle || "Unnamed work", state: "idle", rowKey: null, agentIds: [id], actionableItems: [], unit, summary: false, ...l });
  }

  // --- Features ---------------------------------------------------------------------------------------------------------------------
  const promisesOfFeature = new Map<string, Set<string>>();
  for (const d of drafts) if (d.promise && d.feature) promisesOfFeature.set(d.feature, (promisesOfFeature.get(d.feature) ?? new Set()).add(d.promise));
  const only = (set: Set<string> | undefined) => (set?.size === 1 ? [...set][0] : "");
  const buckets = new Map<string, { by: FeatureGroup["groupedBy"]; title: string; pieces: Draft[] }>();
  for (const d of drafts) {
    const promise = d.promise || (d.feature ? only(promisesByTitle.get(d.feature)) || only(promisesOfFeature.get(d.feature)) : "");
    const [key, by, title]: [string, FeatureGroup["groupedBy"], string] = promise ? [`promise:${promise}`, "promise", promiseTitle.get(promise) ?? ""]
      : d.feature ? [`feature:${d.feature}`, "feature", d.featureTitle]
      : d.unit && planned.has(d.unit) ? [`plan:${d.unit}`, "plan", planned.get(d.unit)!]
      : [`single:${d.key}`, "single", ""];
    const b = buckets.get(key) ?? { by, title: title || d.title, pieces: [] };
    b.pieces.push(d);
    buckets.set(key, b);
  }
  const all = [...buckets].map(([key, b]): FeatureGroup => {
    const parts = b.pieces.filter(p => !p.summary);
    // An open promise whose recorded parts are all live is not live itself: its own row stays.
    const keepSummary = !parts.length || (parts.every(p => p.state === "live") && b.pieces.some(p => p.summary && p.state !== "live")
      && (b.by !== "promise" || openPromises.has(key.slice(8))));
    const summary = b.pieces.find(p => p.summary);
    const pieces = (keepSummary ? b.pieces : parts)
      .map(({ key: k, title, state, rowKey, agentIds, actionableItems }): FeaturePiece => ({ key: k, title, state, rowKey: rowKey ?? summary?.rowKey ?? null, agentIds, actionableItems }))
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
