import { normalizeFeatureText, resolveCanonicalFeature } from "../server/feature-aliases.mjs";
import type { FloorModel } from "./floorLogic.ts";
import { shasMatch } from "./featureTimelineLogic.ts";
import { startOfTodayEtMs } from "./featureTimelineTiming.ts";
import type { SchedulerLaneNextUnit, SchedulerStatus, SchedulerWork } from "./shellV2Logic.ts";
import type { TeamView } from "./teams.ts";
import type { TimelinePromise } from "./timelinePromiseLogic.ts";

export type FloorSupervisionState = "moving" | "frozen" | "coming";
export type FloorSupervisionScope = "Milestone" | "Feature" | "Project";
export type FloorSupervisionPart = { promiseId: string; partId: string; title: string };

/** Recorded context joined to the exact timeline row by the caller. */
export type FloorSupervisionEvidence = {
  scope?: FloorSupervisionScope;
  outcome?: string;
  /** The recorded promiseId/partId pair. */
  partRef?: string;
};

type FloorSupervisionItem =
  | { source: "unblock"; item: FloorModel["unblock"][number] }
  | { source: "moving"; item: FloorModel["moving"][number] }
  | { source: "approved"; item: FloorModel["approved"][number] }
  | { source: "next"; item: FloorModel["nextUp"][number] }
  | { source: "finished"; item: FloorModel["finished"][number] }
  | { source: "map"; item: FloorModel["mapTiles"][number] };

type CurrentState = { state: FloorSupervisionState; reason: string };
type CardContext = {
  /** Stable timeline row key (or source key when there is no row). */
  key: string;
  title: string;
  inspectKey: string | null;
  scope: FloorSupervisionScope | null;
  outcome: string | null;
  part: FloorSupervisionPart | null;
};
export type FloorSupervisionCard = CardContext & CurrentState;
export type FloorSupervisionLandedCard = CardContext & { endedAt: number | null };
export type FloorSupervisionModel = Record<FloorSupervisionState, FloorSupervisionCard[]> & {
  landed: { todayCount: number; items: FloorSupervisionLandedCard[] };
  /** Activity cues show the last known state while disconnected. */
  cuesFrozen: boolean;
};
type Options = {
  now: number;
  projectId?: string;
  promises?: readonly TimelinePromise[];
  views?: readonly TeamView[];
  status?: Pick<SchedulerStatus, "work" | "laneFeatureUnits"> | null;
  evidenceByRowKey?: ReadonlyMap<string, FloorSupervisionEvidence>;
};

const unblockReasons: Record<FloorModel["unblock"][number]["kind"], string> = {
  "needs-you": "Waiting for your answer",
  waiting: "Waiting for your answer",
  paused: "Waiting for work to resume",
  stalled: "Worker has been quiet",
  failed: "An attempt failed",
};
const clean = (text: string | null | undefined) => text?.replace(/\s+/g, " ").trim() || null;
const textFeature = (key: string | null | undefined) => /^(?:feat|feature):(.+)$/.exec(key ?? "")?.[1];

function current(state: FloorSupervisionState, reason: string): CurrentState {
  if (reason.length <= 60) return { state, reason };
  let end = 59;
  // Leave room for the ellipsis and keep a surrogate pair intact.
  const next = reason.charCodeAt(end);
  if (next >= 0xdc00 && next <= 0xdfff) end--;
  return { state, reason: `${reason.slice(0, end).trimEnd()}…` };
}

/** Classify first-screen work. Landed rows and Map-only context return null. */
export function floorSupervisionState(entry: FloorSupervisionItem): CurrentState | null {
  switch (entry.source) {
    case "unblock": {
      const { item } = entry;
      return current("frozen", clean(item.reason) ?? unblockReasons[item.kind]);
    }
    case "moving": {
      const { item } = entry;
      if (item.stalled || item.state === "stalled") {
        return current("frozen", clean(item.reason) ?? unblockReasons.stalled);
      }
      const failedChecks = item.failedChecks ?? 0;
      if (item.state === "rework" && failedChecks >= 2) {
        return current("frozen", `Rework after ${failedChecks} failed checks`);
      }
      if (item.state === "checking") return current("moving", "Being checked");
      return current("moving", item.state === "rework" ? "Repair in progress" : "Being built");
    }
    case "approved":
      return current("coming", clean(entry.item.waitsOnText) ?? "Waiting for a lead to pick up");
    case "next": {
      const { item } = entry;
      if (item.awaitingOwnerOk) return current("frozen", "Needs your OK to start");
      if (item.waitKind === "you") return current("frozen", "Waiting for you to resume work");
      return current("coming", clean(item.waitsOnText)
        ?? (item.isApproved || item.waitKind === "lead" ? "Waiting for a lead to pick up"
          : item.waitKind === "slot" ? "Waiting for a run slot"
            : clean(item.waitLabel) ?? "Waiting to be scheduled"));
    }
    case "finished":
      if (entry.item.isLive) return null;
      switch (entry.item.subLabel) {
        case "Waiting for restart": return current("frozen", "Waiting for restart");
        case "Review failed": return current("frozen", "Review failed");
        case "Blocked": return current("frozen", "Work is blocked");
        case "Built, not live": return current("coming", "Waiting to go live");
        default: return null;
      }
    case "map":
      if (entry.item.tileState === "waiting-restart") return current("frozen", "Waiting for restart");
      if (entry.item.tileState === "blocked") {
        return current("frozen", clean(entry.item.stepText) ?? clean(entry.item.statusText) ?? "Work is blocked");
      }
      if (entry.item.tileState === "needs") {
        return current("frozen", clean(entry.item.stepText) ?? unblockReasons["needs-you"]);
      }
      return null;
  }
}

function partLookup(options: Options) {
  const byRef = new Map<string, FloorSupervisionPart>();
  const byAgent = new Map<string, FloorSupervisionPart | null>();
  const byFeature = new Map<string, FloorSupervisionPart | null>();
  const agentRefs = new Map<string, string>();
  const featureKey = (name: string | undefined) => normalizeFeatureText(
    name && options.projectId ? resolveCanonicalFeature(options.projectId, name) ?? name : name,
  );
  const add = (index: Map<string, FloorSupervisionPart | null>, key: string, entry: FloorSupervisionPart) => {
    if (!key) return;
    if (!index.has(key)) index.set(key, entry);
    else if (index.get(key) !== entry) index.set(key, null);
  };
  for (const promise of options.promises ?? []) {
    for (const part of promise.parts) {
      const title = clean(part.title);
      if (!title) continue;
      const entry = { promiseId: promise.id, partId: part.id, title };
      byRef.set(`${promise.id}/${part.id}`, entry);
      for (const worker of part.working) add(byAgent, worker.agentId, entry);
      for (const name of part.features ?? []) add(byFeature, featureKey(name), entry);
    }
  }
  for (const view of options.views ?? []) {
    if (options.projectId && view.team.id !== options.projectId) continue;
    for (const lane of view.lanes) {
      for (const { agent } of lane.members) {
        const ref = clean(agent.labels?.part);
        if (ref) agentRefs.set(agent.id, ref);
      }
    }
  }
  return (ref: string | undefined, agents: readonly string[], feature: string | undefined) => {
    if (ref) return byRef.get(ref) ?? null;
    const refs = new Set(agents.flatMap(agent => {
      const exact = agentRefs.get(agent);
      return exact ? [exact] : [];
    }));
    if (refs.size) return refs.size === 1 ? byRef.get([...refs][0]) ?? null : null;
    const mapped = new Set(agents.filter(agent => byAgent.has(agent)).map(agent => byAgent.get(agent)));
    if (mapped.size) return mapped.size === 1 ? [...mapped][0] ?? null : null;
    return byFeature.get(featureKey(feature)) ?? null;
  };
}

const recordedScopes = { milestone: "Milestone", feature: "Feature", project: "Project" } as const;
const idKey = (id: string) => id.trim().toLowerCase();

function completionLookup({ projectId, status }: Options) {
  const works = new Map<string, SchedulerWork | null>();
  const tasks = new Map<string, SchedulerLaneNextUnit | null>();
  const project = idKey(projectId ?? "");
  if (project && status) {
    for (const work of status.work) {
      if (idKey(work.project) !== project) continue;
      const key = idKey(work.workId);
      works.set(key, works.has(key) ? null : work);
    }
    for (const [lane, units] of Object.entries(status.laneFeatureUnits ?? {})) {
      const key = idKey(lane);
      if (!key.startsWith(`${project}/`)) continue;
      for (const unit of units) {
        const unitKey = `${key}/${idKey(unit.id)}`;
        tasks.set(unitKey, tasks.has(unitKey) ? null : unit);
      }
    }
  }
  return (workId: string | undefined) => {
    const work = workId ? works.get(idKey(workId)) : null;
    const task = work ? tasks.get(`${project}/${idKey(work.lane)}/${idKey(work.workId)}`) : null;
    const publishedSha = work?.publish?.sha;
    const completion = task?.status === "done" && (!task.commit || !publishedSha || shasMatch(task.commit, publishedSha))
      ? task.completion : undefined;
    const attempts = work?.dispatch?.attempts;
    return {
      scope: completion?.scope ? recordedScopes[completion.scope] : null,
      outcome: completion?.outcomes[0]?.detail ?? null,
      agentIds: (Array.isArray(attempts) ? attempts : []).flatMap(attempt =>
        typeof attempt?.agentId === "string" && attempt.agentId
          && (typeof attempt.profile !== "string" || idKey(attempt.profile) !== "review") ? [attempt.agentId] : [],
      ),
    };
  };
}

/** Project the existing Floor feeds into one current card per row and a folded landing list. */
export function buildFloorSupervision(model: FloorModel, options: Options): FloorSupervisionModel {
  const columns: FloorSupervisionModel = {
    moving: [],
    frozen: [],
    coming: [],
    landed: { todayCount: 0, items: [] },
    cuesFrozen: model.cuesFrozen,
  };
  const seen = new Set<string>();
  const quiet: FloorSupervisionCard[] = [];
  const lookupPart = partLookup(options);
  const lookupCompletion = completionLookup(options);
  const todayStart = startOfTodayEtMs(options.now);
  const entries: FloorSupervisionItem[] = [
    ...model.unblock.map(item => ({ source: "unblock" as const, item })),
    ...model.moving.map(item => ({ source: "moving" as const, item })),
    ...model.finished.map(item => ({ source: "finished" as const, item })),
    ...model.mapTiles.map(item => ({ source: "map" as const, item })),
    ...model.approved.map(item => ({ source: "approved" as const, item })),
    ...model.nextUp.map(item => ({ source: "next" as const, item })),
  ];
  // Resolve duplicates by current evidence before applying the UI's column caps.
  const candidates = entries.flatMap(entry => {
    const state = floorSupervisionState(entry);
    const landed = entry.source === "finished" && !state
      && (entry.item.isLive || entry.item.subLabel === "Landed") ? entry.item : null;
    if (!state && !landed) return [];
    const priority = state?.state === "frozen" && entry.source !== "map" ? 0
      : state?.state === "moving" ? 1 : landed ? 2 : state?.state === "frozen" ? 3 : 4;
    return [{ entry, state, landed, priority }];
  }).sort((a, b) => a.priority - b.priority);
  const sourceRows = new Set(candidates.flatMap(({ entry }) =>
    entry.source !== "map" && entry.item.rowKey ? [entry.item.rowKey] : [],
  ));

  for (const { entry, state, landed } of candidates) {
    const { item } = entry;
    const inspector = Object.hasOwn(model.inspectors, item.key) ? model.inspectors[item.key] : null;
    // A Map tile's rowKey is the first member of the group. Only a single-row
    // tile can stand in for that row. Multi-row tiles are fallback groups.
    const mapRows = entry.source === "map"
      ? [...new Set(entry.item.pieces.flatMap(piece => piece.rowKey ? [piece.rowKey] : []))]
      : [];
    if (mapRows.length > 1 && mapRows.some(key => sourceRows.has(key))) continue;
    const rowKey = mapRows.length > 1 ? null : mapRows[0] ?? item.rowKey ?? inspector?.rowKey ?? null;
    const key = rowKey ?? item.key;
    if (seen.has(key)) continue;
    seen.add(key);

    const evidence = options.evidenceByRowKey?.get(key);
    const recorded = lookupCompletion(entry.source === "finished" ? entry.item.completionWorkId : undefined);
    const feature = textFeature(key) ?? textFeature(inspector?.featureKey);
    const waitingRestart = (entry.source === "finished" && entry.item.subLabel === "Waiting for restart")
      || (entry.source === "map" && entry.item.tileState === "waiting-restart");
    const context: CardContext = {
      key,
      title: item.title,
      inspectKey: inspector ? item.key : null,
      scope: evidence?.scope ?? recorded.scope ?? (textFeature(key) ? "Feature" : null),
      outcome: clean(evidence?.outcome) ?? recorded.outcome ?? (landed || waitingRestart ? "Added to the project" : null),
      part: lookupPart(evidence?.partRef,
        inspector?.agentId ? [inspector.agentId, ...recorded.agentIds] : recorded.agentIds, feature),
    };

    if (landed) {
      const { endedAt } = landed;
      columns.landed.items.push({ ...context, endedAt });
      if (endedAt !== null && endedAt >= todayStart && endedAt <= options.now) columns.landed.todayCount++;
    } else if (state) {
      const card = { ...context, ...state };
      const isQuiet = entry.source === "unblock" ? entry.item.kind === "stalled"
        : entry.source === "moving" && (entry.item.stalled || entry.item.state === "stalled");
      if (isQuiet) quiet.push(card);
      else columns[state.state].push(card);
    }
  }
  columns.frozen.push(...quiet);
  return columns;
}
