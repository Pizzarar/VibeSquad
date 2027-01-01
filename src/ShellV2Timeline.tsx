import { UnknownNote, WorkingSignal, useRunnerLink } from "./WorkingSignal";
import { agentsCopy, liveRunning, liveClaim, liveness, lastKnownText, type RunnerLink } from "./workingSignalLogic";
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type DragEvent, type RefObject,
  type ReactNode,
} from "react";
import { buildTimelineBoard, type BoardItem } from "./timelineBoardLogic";
import { TimelineBoardView, type BoardSelection } from "./TimelineBoardView";
import { FeatureTimelineView } from "./FeatureTimelineView";
import { FeatureGantt, type PickedPart, type TimelineDecideTarget } from "./FeatureGantt";
import { FloorView } from "./FloorView";
import { isDemoFloorSupervision } from "./demoFlag";
import { DEMO_FLOOR_SUPERVISION_PROJECT, demoFloorSupervisionData } from "./floorSupervisionDemo";
import { PromiseViewSwitch, TimelinePromisePlaceholder, TimelinePromiseView } from "./TimelinePromiseViews";
import {
  parseTimelinePromisesResponse,
  PROMISE_REFRESH_MS,
  readPromiseViewMode,
  readTimelineViewSelection,
  TIMELINE_PROMISES_PATH,
  writePromiseViewMode,
  writeTimelineViewSelection,
  type TimelineOtherViewMode,
  type TimelinePromise,
  type PromiseGitStatus,
  type TimelinePromiseViewMode,
  type TimelineViewSelection,
} from "./timelinePromiseLogic";
import { buildFeatureTimeline, type ComingRow, type FeatureRow } from "./featureTimelineLogic";
import { workWaitsOnOwner } from "./timelineBoardLogic";
import { buildFeatureTimelineTiming, ideaInProject } from "./featureTimelineTiming";
import { useInboxCards } from "./IdeaInbox";
import { openDecideAt } from "./decideLink";
import { useOpenDecisions, type DecisionItem } from "./BoringDecisionDesk";
import { attentionItems, isCountedAttention } from "./attentionItems";
import { dedupedLoader, listenTabReturn } from "./tabReturn";
import { FIRST_LOAD_MS, asOfLabel, itemContext, readQuietOpen, readViewMode, writeQuietOpen, writeViewMode, type BoardFilter, type TimelineViewMode } from "./timelineBoardLayout";
import { bustUrl } from "./boringBusts";
import { focusOneChat, prefillOverlordChat } from "./prefillOverlordChat";
import { featureTabId, openAgent } from "./panes";
import { formatIncompleteProposalsNote, formatProposalsErrorNote, resolveSkippedLaneLabels } from "./proposalsWaiting";
import { ApprovalDialog, usePendingPromises } from "./ShellV2PromiseTrack";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "./shellV2BugsHits";
import { stampFor } from "./shellV2Stamp";
import { StampRow } from "./ShellV2Weird";
import {
  applyReviewVerdictsResponse, cockpitTrack, emptyReviewVerdictCache, formatTokens, formatUsd, parseSchedulerStatus, publishShellCard, ReviewVerdictCache, SCHEDULER_CHANGED_EVENT, SCHEDULER_STATUS_PATH, timelineSchedulerQuery,
  type CockpitSlot, type ProposedSlot, type SchedulerReviewVerdict, type SchedulerStatus, type SchedulerWork,
} from "./shellV2Logic";
import { useSkin } from "./useSkin";
import { skyZonesFor } from "./skyZonesLogic";
import { useStationProject } from "./stations/project";
import { countsAsNeedsYou, isHiddenLane, type TeamView } from "./teams";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import "./shellV2Timeline.css";

export const TIMELINE_UNDO_MS = 8000;
export const TIMELINE_WAVES = ["now", "next", "later"] as const;
export const TIMELINE_COLUMNS = ["shipped", ...TIMELINE_WAVES] as const;
export const TIMELINE_LENSES = ["all", "shipped", "building", "issues", "blocked", "needs", "planned"] as const;

export type TimelineWave = (typeof TIMELINE_WAVES)[number];
export type TimelineColumn = (typeof TIMELINE_COLUMNS)[number];
export type TimelineLens = (typeof TIMELINE_LENSES)[number];
export type TimelineOverrides = Readonly<Record<string, TimelineWave>>;
export type TimelineSelection = { kind: "project" } | { kind: "space"; id: string } | { kind: "card"; id: string };
export type TimelineHit = BugsHits["hits"][number];
export type TimelineStatus = "shipped" | "building" | "review" | "queued" | "planned" | "proposed" | "blocked" | "held" | "ready" | "unknown";
export type TimelineSegment = { label: string; tone: "done" | "review" | "run" | "wait" | "blocked" };

type TimelineWork = SchedulerWork & { dependencies?: unknown; deadlineAt?: string; blockReason?: string | null };

export type TimelineCard = {
  id: string;
  title: string;
  spaceId: string;
  spaceName: string;
  wave: TimelineColumn;
  status: TimelineStatus;
  statusLabel: string;
  progress: number | null;
  segments: TimelineSegment[];
  agents: string[];
  needsYou: string[];
  hits: TimelineHit[];
  dependencies: string[];
  blocked: boolean;
  cost: number | null;
  tokens: number | null;
  commits: number | null;
  slot: CockpitSlot;
};

export type TimelineSpace = {
  id: string;
  name: string;
  cards: TimelineCard[];
  needsYou: string[];
  needsCount: number;
  /** Distinct ids of agents doing building or review work here (from the board model). */
  buildingAgents?: string[];
  /** Distinct ids of running leads and Buddies here. They are working, not building. */
  workingAgents?: string[];
  lead: string | null;
};

export type TimelineModel = {
  spaces: TimelineSpace[];
  cards: TimelineCard[];
  unassignedHits: TimelineHit[];
  waveNumber: number | null;
  /** Project-wide distinct agents by id, so one agent is never counted twice. */
  pulse: { building: number; working: number };
};

export type TimelineSpaceActivity = {
  state: "building" | "working" | "idle" | "blocked" | "needs";
  label: string;
  building: number;
};

/** Building counts come from one source only: the roster-confirmed agents the board model assigns to each lane. */
export function timelineSpaceActivity(space: Pick<TimelineSpace, "cards" | "needsYou" | "needsCount"> & Partial<Pick<TimelineSpace, "buildingAgents" | "workingAgents">>, runner: RunnerLink = "up"): TimelineSpaceActivity {
  // The cached roster makes no live claim when the runner link is not up.
  const building = runner === "up" ? space.buildingAgents?.length ?? 0 : 0;
  const working = runner === "up" ? space.workingAgents?.length ?? 0 : 0;
  if (space.needsCount > 0 || space.needsYou.length > 0 || space.cards.some(card => card.wave !== "shipped" && card.needsYou.length > 0)) {
    return { state: "needs", label: "Needs you", building };
  }
  if (space.cards.some(card => card.blocked)) return { state: "blocked", label: "Blocked", building };
  if (building > 0) return { state: "building", label: `${building} building`, building };
  // Only a running lead or Buddy: busy, but nothing is being built.
  if (working > 0) return { state: "working", label: "Working", building };
  if (runner !== "up" && ((space.buildingAgents?.length ?? 0) + (space.workingAgents?.length ?? 0)) > 0) return { state: "idle", label: "Runner offline", building };
  return { state: "idle", label: "Idle", building };
}

/** Project-wide distinct agents actually building or reviewing. Leads and Buddies are not counted here. */
export function timelineLiveAgents(model: Pick<TimelineModel, "pulse">) {
  return model.pulse.building;
}

const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const waveRank: Record<TimelineColumn, number> = { shipped: 0, now: 1, next: 2, later: 3 };
const statusOrder: Record<TimelineStatus, number> = {
  blocked: 0, building: 1, review: 2, ready: 3, queued: 4, proposed: 5, planned: 6, held: 7, unknown: 8, shipped: 9,
};

export function timelineWaveStorageKey(projectId: string) {
  return `vs.timeline.waves.v1:${projectId.toLowerCase()}`;
}

export function readTimelineWaveOverrides(storage: Pick<Storage, "getItem"> | null, projectId: string): TimelineOverrides {
  if (!storage || !projectId) return {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(timelineWaveStorageKey(projectId)) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).flatMap(([id, wave]) =>
      typeof wave === "string" && (TIMELINE_WAVES as readonly string[]).includes(wave) ? [[id, wave as TimelineWave]] : []));
  } catch {
    return {};
  }
}

function writeTimelineWaveOverrides(storage: Pick<Storage, "setItem"> | null, projectId: string, overrides: TimelineOverrides) {
  if (!storage || !projectId) return false;
  try {
    storage.setItem(timelineWaveStorageKey(projectId), JSON.stringify(overrides));
    return true;
  } catch {
    return false;
  }
}

function localStorageOrNull() {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

function scheduledWave(slot: Exclude<CockpitSlot, ProposedSlot>, currentWave: number | null): TimelineColumn {
  if (slot.state === "landed") return "shipped";
  if (["active", "blocked", "held", "ready"].includes(slot.state)) return "now";
  const target = finite(slot.work.waveNumber) && Number.isSafeInteger(slot.work.waveNumber) ? slot.work.waveNumber : null;
  if (slot.state === "later") {
    if (target !== null && currentWave !== null) return target <= currentWave + 1 ? "next" : "later";
    return "next";
  }
  if (target !== null && currentWave !== null && target > currentWave) return target === currentWave + 1 ? "next" : "later";
  return "now";
}

function cardStatus(slot: CockpitSlot): { status: TimelineStatus; label: string } {
  if (slot.state === "proposed") return { status: "proposed", label: "Proposed" };
  const status: TimelineStatus = slot.state === "landed" ? "shipped"
    : slot.state === "active" ? slot.label === "In review" ? "review" : slot.label === "Queued for build" ? "queued" : "building"
    : slot.state === "later" ? "planned"
    : slot.state === "queued" ? "queued"
    : slot.state === "blocked" ? "blocked"
    : slot.state === "held" ? "held"
    : slot.state === "ready" ? "ready"
    : "unknown";
  return { status, label: status === "shipped" ? "Shipped" : slot.label };
}

function cardProgress(slot: CockpitSlot): number | null {
  if (slot.state === "proposed") return null;
  if (slot.state === "landed") return 100;
  if (slot.state !== "active" || !slot.segments.length) return null;
  const weights = { done: 1, review: 0.85, run: 0.45, wait: 0, blocked: 0.2 };
  return Math.round(slot.segments.reduce((sum, segment) => sum + weights[segment.tone], 0) / slot.segments.length * 100);
}

function dependencyIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && !!id.trim()).map(id => id.trim()))];
}

function proposalDependencies(slot: ProposedSlot): string[] {
  const promise = slot.row.proposal.promise;
  return dependencyIds(promise?.dependencies ?? promise?.dependsOn ?? slot.row.proposal.dependsOn);
}

function normalized(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Derive the whole page from the scheduler, the roster and pending proposals. No demo cards live here. */
export function buildTimelineModel({ status, projectId, pending, views, hits = [], overrides = {} }: {
  status: SchedulerStatus | null;
  projectId: string;
  pending: readonly Parameters<typeof cockpitTrack>[2][number][];
  views: readonly TeamView[];
  hits?: readonly TimelineHit[];
  overrides?: TimelineOverrides;
}): TimelineModel {
  const track = cockpitTrack(status, projectId, pending);
  const view = views.find(item => same(item.team.id, projectId));
  const laneRows = (view?.lanes ?? []).filter(({ lane }) => lane.id !== "_other" && lane.state !== "removed" && !isHiddenLane(view!.team, lane));
  const spaces = new Map<string, TimelineSpace>();
  for (const { lane, members, lead } of laneRows) {
    const live = members.filter(member => member.kind !== "old-lead" && !member.agent.archivedAt && !member.agent.archived && member.agent.status !== "closed");
    const needs = live.filter(member => countsAsNeedsYou(member, members));
    spaces.set(lane.id.toLowerCase(), {
      id: lane.id,
      name: lane.name || lane.id,
      cards: [],
      needsYou: [...new Set(needs.flatMap(member => text(member.attention?.reason) || ["Needs you"]))],
      needsCount: needs.length,
      lead: lead && live.includes(lead) ? lead.agent.title ?? null : null,
    });
  }
  const cards: TimelineCard[] = [];
  for (const slot of track.slots) {
    const proposed = slot.state === "proposed";
    const work = proposed ? null : slot.work as TimelineWork;
    const spaceId = proposed ? slot.row.laneId : slot.work.lane;
    const key = spaceId.toLowerCase();
    if (!spaces.has(key)) spaces.set(key, { id: spaceId, name: spaceId, cards: [], needsYou: [], needsCount: 0, lead: null });
    const space = spaces.get(key)!;
    const baseWave = proposed ? "next" : scheduledWave(slot, track.wave);
    const state = cardStatus(slot);
    const wave = baseWave !== "shipped" && (proposed || slot.state !== "active") && overrides[slot.key] ? overrides[slot.key] : baseWave;
    const rawDependencies = proposed ? proposalDependencies(slot) : dependencyIds(work?.dependencies);
    const cost = proposed ? slot.cost : finite(work?.spend?.usd) ? work!.spend!.usd! : null;
    const tokens = !proposed && finite(work?.spend?.tokens) ? work!.spend!.tokens! : null;
    const card: TimelineCard = {
      id: slot.key,
      title: slot.title,
      spaceId: space.id,
      spaceName: space.name,
      wave,
      status: state.status,
      statusLabel: state.label,
      progress: cardProgress(slot),
      segments: proposed ? [] : slot.segments,
      agents: proposed ? [] : slot.now.map(row => row.agent),
      needsYou: [...space.needsYou, ...(proposed ? ["Needs your OK"] : [])],
      hits: [],
      dependencies: rawDependencies,
      blocked: state.status === "blocked",
      cost,
      tokens,
      commits: proposed ? null : slot.commits,
      slot,
    };
    space.cards.push(card);
    cards.push(card);
  }

  const aliases = new Map<string, string>();
  for (const card of cards) {
    aliases.set(card.id.toLowerCase(), card.id);
    if (card.slot.state === "proposed") {
      aliases.set(card.slot.row.proposal.id.toLowerCase(), card.id);
      aliases.set(`proposal:${card.slot.row.proposal.id}`.toLowerCase(), card.id);
    } else {
      aliases.set(card.slot.work.workId.toLowerCase(), card.id);
      if (card.slot.work.promiseRef) aliases.set(card.slot.work.promiseRef.toLowerCase(), card.id);
    }
  }
  const byId = new Map(cards.map(card => [card.id, card]));
  for (const card of cards) {
    card.dependencies = card.dependencies.map(id => aliases.get(id.toLowerCase()) ?? id).filter(id => id !== card.id);
    card.blocked ||= card.dependencies.some(id => {
      const dependency = byId.get(id);
      return !!dependency && dependency.wave !== "shipped" && (card.wave === "now" || waveRank[dependency.wave] > waveRank[card.wave]);
    });
  }

  const usedHits = new Set<string>();
  for (const card of cards) {
    const title = normalized(card.title);
    const workId = card.slot.state === "proposed" ? card.slot.row.proposal.id : card.slot.work.workId;
    card.hits = hits.filter(hit => {
      if (usedHits.has(hit.id)) return false;
      const haystack = normalized(`${hit.title} ${hit.buildTag}`);
      const match = (!!title && title.length >= 4 && haystack.includes(title)) || (!!workId && haystack.includes(normalized(workId)));
      if (match) usedHits.add(hit.id);
      return match;
    });
  }

  for (const space of spaces.values()) {
    space.cards.sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || waveRank[a.wave] - waveRank[b.wave] || a.title.localeCompare(b.title));
  }
  // The pulse comes from the board model, which already assigns each agent one role: building/review vs lead/Buddy.
  const board = buildTimelineBoard({ status, projectId, pending, views });
  // Per-lane chips use the rows each lane shows; the totals come from the board's distinct roster ids, one role each.
  for (const boardLane of board.lanes) {
    const space = spaces.get(boardLane.laneId.toLowerCase());
    if (!space) continue;
    const mine = { building: new Set<string>(), working: new Set<string>() };
    for (const item of boardLane.active) {
      if (!item.agentId) continue;
      if (item.role === "building" || item.role === "review") mine.building.add(item.agentId);
      else if (item.role === "lead" || item.role === "buddy") mine.working.add(item.agentId);
    }
    space.buildingAgents = [...mine.building]; space.workingAgents = [...mine.working];
  }
  return {
    spaces: [...spaces.values()],
    cards,
    unassignedHits: hits.filter(hit => !usedHits.has(hit.id)),
    waveNumber: track.wave,
    pulse: { building: board.agents.building + board.agents.review, working: board.agents.working },
  };
}

export function timelineDependencies(card: TimelineCard, cards: readonly TimelineCard[]) {
  const byId = new Map(cards.map(item => [item.id, item]));
  return card.dependencies.map(id => byId.get(id)).filter((item): item is TimelineCard => !!item);
}

export function timelineUnblocks(card: TimelineCard, cards: readonly TimelineCard[]) {
  return cards.filter(item => item.dependencies.includes(card.id));
}

export function timelineLensMatch(lens: TimelineLens, card: TimelineCard): boolean {
  if (lens === "all") return true;
  if (lens === "shipped") return card.wave === "shipped";
  if (lens === "building") return card.status === "building" || card.status === "review";
  if (lens === "issues") return card.hits.length > 0;
  if (lens === "blocked") return card.blocked;
  if (lens === "needs") return card.wave !== "shipped" && card.needsYou.length > 0;
  return !card.blocked && ["queued", "planned"].includes(card.status);
}

function useTimelineScheduler(projectId: string, includeProjectParam: boolean, includeVerdicts = false) {
  const demoFloor = isDemoFloorSupervision() && same(projectId, DEMO_FLOOR_SUPERVISION_PROJECT);
  const [state, setState] = useState<{ status: SchedulerStatus | null; error: boolean; loadedAt: number | null; loading: boolean }>(() => {
    if (demoFloor) {
      const now = Date.now();
      return { status: demoFloorSupervisionData(projectId, now).status, error: false, loadedAt: now, loading: false };
    }
    return { status: null, error: false, loadedAt: null, loading: true };
  });
  const [attempt, setAttempt] = useState(0);
  // Per-project verdict map cached by content hash via ?verdictsRev=<hash> (Floor only).
  const verdictsRef = useRef<ReviewVerdictCache>(emptyReviewVerdictCache());
  // When this load cycle began: a first load that never answers is judged from this age, so it reaches Retry instead of loading forever.
  const [startedAt, setStartedAt] = useState(() => Date.now());
  useEffect(() => {
    if (demoFloor) {
      const now = Date.now();
      setStartedAt(now);
      setState({ status: demoFloorSupervisionData(projectId, now).status, error: false, loadedAt: now, loading: false });
      return;
    }
    setStartedAt(Date.now());
    if (verdictsRef.current.projectId !== projectId) {
      verdictsRef.current = emptyReviewVerdictCache(projectId);
    }
    let current = true;
    let revision = 0;
    const reqProjectId = projectId;
    const load = async () => {
      const at = ++revision;
      try {
        const currentRev = verdictsRef.current.projectId === reqProjectId ? verdictsRef.current.rev : "";
        const { url, sendVerdicts } = timelineSchedulerQuery({
          projectId: reqProjectId,
          includeProjectParam,
          includeVerdicts,
          verdictsRev: currentRev,
        });
        const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(25_000) });
        const status = response.ok ? parseSchedulerStatus(await response.json()) : null;
        if (!status) throw new Error("Could not load scheduler status");
        if (current && at === revision && verdictsRef.current.projectId === reqProjectId) {
          let nextStatus = status;
          if (sendVerdicts) {
            const { cache, statusPatch } = applyReviewVerdictsResponse(verdictsRef.current, reqProjectId, status);
            verdictsRef.current = cache;
            nextStatus = { ...status, ...statusPatch };
          }
          setState({ status: nextStatus, error: false, loadedAt: Date.now(), loading: false });
        }
      } catch {
        if (current && at === revision && verdictsRef.current.projectId === reqProjectId) {
          setState(previous => ({
            ...previous,
            status: previous.status && includeVerdicts
              ? { ...previous.status, reviewVerdictsStale: true }
              : previous.status,
            error: true,
            loading: false,
          }));
        }
      }
    };
    const onReturn = dedupedLoader(load);
    onReturn();
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    // A hold or lift from the shell settles: refetch now, not on the 30s poll (the removed track read the shell feed and showed it at once).
    const onChanged = () => void load();
    window.addEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    return () => { current = false; window.clearInterval(timer); stopListening(); window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged); };
  }, [demoFloor, projectId, includeProjectParam, includeVerdicts, attempt]);
  return { ...state, startedAt, refresh: () => setAttempt(value => value + 1) };
}

export function useTimelinePromises(projectId: string) {
  const demoFloor = isDemoFloorSupervision() && same(projectId, DEMO_FLOOR_SUPERVISION_PROJECT);
  type State =
    | { kind: "loading"; slow: boolean }
    | { kind: "absent" }
    | {
        kind: "ok";
        promises: TimelinePromise[];
        workingUnavailable: boolean;
        gitStatus: PromiseGitStatus | null;
        lastUpdatedAt: number;
        refreshError: string | null;
      }
    | { kind: "error"; message: string };
  const [entry, setEntry] = useState<{ projectId: string; state: State }>(() => {
    if (demoFloor) {
      const now = Date.now();
      return {
        projectId,
        state: {
          kind: "ok",
          promises: demoFloorSupervisionData(projectId, now).promises,
          workingUnavailable: false,
          gitStatus: null,
          lastUpdatedAt: now,
          refreshError: null,
        },
      };
    }
    return {
      projectId,
      state: projectId ? { kind: "loading", slow: false } : { kind: "absent" },
    };
  });
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (demoFloor) {
      const apply = () => {
        const now = Date.now();
        setEntry({
          projectId,
          state: {
            kind: "ok",
            promises: demoFloorSupervisionData(projectId, now).promises,
            workingUnavailable: false,
            gitStatus: null,
            lastUpdatedAt: now,
            refreshError: null,
          },
        });
      };
      refreshRef.current = apply;
      apply();
      return () => { refreshRef.current = () => {}; };
    }
    if (!projectId) {
      refreshRef.current = () => {};
      setEntry({ projectId, state: { kind: "absent" } });
      return;
    }
    setEntry(prev =>
      prev.projectId === projectId && prev.state.kind === "ok" && prev.state.promises.length > 0
        ? prev
        : { projectId, state: { kind: "loading", slow: false } },
    );
    let current = true;
    let inflight = false;
    let activeController: AbortController | null = null;
    let activeTimeout: number | undefined;
    const abortActive = () => {
      if (activeTimeout !== undefined) {
        window.clearTimeout(activeTimeout);
        activeTimeout = undefined;
      }
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
    };
    const slowTimer = window.setTimeout(() => {
      if (current) {
        setEntry(prev =>
          prev.projectId === projectId && prev.state.kind === "loading"
            ? { projectId, state: { kind: "loading", slow: true } }
            : prev,
        );
      }
    }, 180);

    const load = async () => {
      if (!current || inflight) return;
      inflight = true;
      const controller = new AbortController();
      activeController = controller;
      let timedOut = false;
      activeTimeout = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, FIRST_LOAD_MS);
      try {
        const url = `${TIMELINE_PROMISES_PATH}?team=${encodeURIComponent(projectId)}`;
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        const bodyText = await response.text();
        const parsed = parseTimelinePromisesResponse(
          response.status,
          response.headers.get("content-type") ?? "",
          bodyText,
        );
        if (!current) return;
        window.clearTimeout(slowTimer);
        if (parsed.kind === "ok") {
          const nextWorkingUnavailable = Boolean(parsed.workingUnavailable);
          const nextGitStatus = parsed.gitStatus ?? null;
          const nextSnapshot = JSON.stringify({
            promises: parsed.promises,
            workingUnavailable: nextWorkingUnavailable,
            gitStatus: nextGitStatus,
          });
          const nowMs = Date.now();
          setEntry(prev => {
            if (prev.projectId === projectId && prev.state.kind === "ok") {
              const prevSnapshot = JSON.stringify({
                promises: prev.state.promises,
                workingUnavailable: prev.state.workingUnavailable,
                gitStatus: prev.state.gitStatus,
              });
              if (prevSnapshot === nextSnapshot) {
                return {
                  projectId,
                  state: {
                    ...prev.state,
                    lastUpdatedAt: nowMs,
                    refreshError: null,
                  },
                };
              }
            }
            return {
              projectId,
              state: {
                kind: "ok",
                promises: parsed.promises,
                workingUnavailable: nextWorkingUnavailable,
                gitStatus: nextGitStatus,
                lastUpdatedAt: nowMs,
                refreshError: null,
              },
            };
          });
        } else if (parsed.kind === "absent") {
          setEntry(prev =>
            prev.projectId === projectId && prev.state.kind === "ok" && prev.state.promises.length > 0
              ? prev.state.refreshError === "Could not load promises."
                ? prev
                : { projectId, state: { ...prev.state, refreshError: "Could not load promises." } }
              : { projectId, state: { kind: "absent" } },
          );
        } else {
          setEntry(prev =>
            prev.projectId === projectId && prev.state.kind === "ok" && prev.state.promises.length > 0
              ? { projectId, state: { ...prev.state, refreshError: parsed.message } }
              : { projectId, state: { kind: "error", message: parsed.message } },
          );
        }
      } catch {
        if (!current) return;
        if (controller.signal.aborted && !timedOut) return;
        window.clearTimeout(slowTimer);
        const message = timedOut ? "Could not load promises (timed out)." : "Could not load promises.";
        setEntry(prev =>
          prev.projectId === projectId && prev.state.kind === "ok" && prev.state.promises.length > 0
            ? { projectId, state: { ...prev.state, refreshError: message } }
            : { projectId, state: { kind: "error", message } },
        );
      } finally {
        if (activeController === controller) {
          if (activeTimeout !== undefined) {
            window.clearTimeout(activeTimeout);
            activeTimeout = undefined;
          }
          activeController = null;
        }
        inflight = false;
      }
    };

    refreshRef.current = () => { void load(); };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, PROMISE_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    const onChanged = () => { void load(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    return () => {
      current = false;
      refreshRef.current = () => {};
      abortActive();
      window.clearTimeout(slowTimer);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    };
  }, [demoFloor, projectId]);

  // Never leak a previous project's promises during the render frame of a project switch.
  const state: State = entry.projectId === projectId
    ? entry.state
    : projectId ? { kind: "loading", slow: false } : { kind: "absent" };

  return { state, refresh: () => refreshRef.current() };
}

function useTimelineHits(projectId: string) {
  const [state, setState] = useState<{ hits: TimelineHit[]; more: number; error: boolean }>({ hits: [], more: 0, error: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let controller: AbortController | undefined;
    const load = () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      void fetchBugsHits(projectId, current.signal).then(result => {
        if (!current.signal.aborted) setState({ hits: result.hits, more: result.more, error: false });
      }).catch(() => {
        if (!current.signal.aborted) setState(previous => ({ ...previous, error: true }));
      });
    };
    const unsubscribe = subscribeBugsHits(projectId, load);
    load();
    return () => { unsubscribe(); controller?.abort(); };
  }, [projectId, attempt]);
  return { ...state, refresh: () => setAttempt(value => value + 1) };
}

function AvatarStack({ agents, lead = false }: { agents: readonly string[]; lead?: boolean }) {
  const [, setLookTick] = useState(0);
  useEffect(() => {
    const onChange = () => setLookTick((n) => n + 1);
    window.addEventListener("vs:role-looks-changed", onChange);
    return () => window.removeEventListener("vs:role-looks-changed", onChange);
  }, []);
  if (!agents.length) return null;
  return <span className="tl-avatars">
    {agents.slice(0, 3).map(agent => <span className="tl-avatar" key={agent} title={agent}>
      <img src={bustUrl(lead ? "lead" : "worker")} alt="" width={16} height={16} />
      <i aria-hidden="true" />
    </span>)}
    {agents.length > 3 && <span className="tl-more">+{agents.length - 3}</span>}
  </span>;
}

function Segments({ segments, large = false }: { segments: readonly TimelineSegment[]; large?: boolean }) {
  if (!segments.length) return null;
  return <span className={large ? "tl-segments tl-segments-large" : "tl-segments"} role="img"
    aria-label={segments.map(segment => segment.label).join(", ")}>
    {segments.map((segment, index) => <i key={`${segment.label}:${index}`} data-tone={segment.tone} title={segment.label} />)}
  </span>;
}

/** Scheduler labels are cached states: without a confirmed link they read "last known" (never a bare "Building"). */
function shownLabel(card: Pick<TimelineCard, "status" | "statusLabel">, known: boolean) {
  if (known || card.status === "shipped" || card.status === "proposed") return card.statusLabel;
  return card.status === "building" ? "Status unknown" : `last known: ${card.statusLabel.toLowerCase()}`;
}

function dependencyReason(card: TimelineCard, cards: readonly TimelineCard[], known = true) {
  if (card.slot.state !== "proposed" && card.status === "blocked") {
    const reason = text((card.slot.work as TimelineWork).blockReason);
    if (reason) return reason;
  }
  const waiting = timelineDependencies(card, cards).filter(item => item.wave !== "shipped");
  if (waiting.length) return `Waits on ${waiting[0].title}${waiting.length > 1 ? ` +${waiting.length - 1}` : ""}`;
  if (card.needsYou.length) return card.needsYou[0];
  if (card.hits.length) return card.hits[0].title;
  return shownLabel(card, known);
}

function TimelineCardButton({ card, cards, density, selected, match, known = true, onSelect, onDragStart }: {
  card: TimelineCard;
  cards: readonly TimelineCard[];
  density: "tick" | "chip" | "block";
  selected: boolean;
  match: boolean;
  known?: boolean;
  onSelect: () => void;
  onDragStart: (event: DragEvent<HTMLButtonElement>) => void;
}) {
  const label = `${card.title}, ${card.blocked ? known ? "Blocked" : "Blocked · last known" : shownLabel(card, known)}${card.progress === null ? "" : `, ${card.progress}%`}`;
  const reason = dependencyReason(card, cards, known);
  const draggable = card.wave !== "shipped" && !["building", "review"].includes(card.status);
  return <button type="button" className="tl-card" data-timeline-card={card.id} data-density={density}
    data-status={card.status} data-blocked={card.blocked || undefined} data-selected={selected || undefined}
    data-lens-match={match} aria-pressed={selected} aria-label={label} title={`${card.spaceName} · ${label}`}
    draggable={draggable} onDragStart={onDragStart} onClick={onSelect}>
    {density === "tick" ? <span className="tl-tick-label">{card.title}</span> : <>
      <span className="tl-card-line tl-card-title"><span>{card.title}</span>
        {card.hits.length > 0 && <b className="tl-hit-count" aria-label={`${card.hits.length} open hits`}>{card.hits.length}</b>}
        {card.wave === "shipped" && <small>W{card.slot.state !== "proposed" && finite(card.slot.work.waveNumber) ? card.slot.work.waveNumber : "—"}</small>}
        {card.status === "proposed" && card.cost !== null && <small>{formatUsd(card.cost)}</small>}
        {card.progress !== null && card.wave !== "shipped" && <small>{card.progress}%</small>}
      </span>
      {density === "block" && <span className="tl-card-line tl-card-meta">
        <Segments segments={card.segments} />
        <AvatarStack agents={card.agents} />
        <span className={card.blocked ? "tl-block-reason" : ""}>{card.blocked ? "▧ " : ""}{reason}</span>
      </span>}
    </>}
  </button>;
}

type LinkPath = { key: string; d: string; tone: "wait" | "unblocks" | "met" | "dim" };

function DependencyOverlay({ bodyRef, cards, selection, mode, revision }: {
  bodyRef: RefObject<HTMLDivElement | null>;
  cards: readonly TimelineCard[];
  selection: TimelineSelection;
  mode: "selected" | "all";
  revision: string;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [drawing, setDrawing] = useState<{ width: number; height: number; paths: LinkPath[] }>({ width: 0, height: 0, paths: [] });
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let frame = 0;
    let timer = 0;
    const draw = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = body.getBoundingClientRect();
        const positions = new Map<string, { left: number; right: number; cx: number; top: number; bottom: number; y: number }>();
        body.querySelectorAll<HTMLElement>("[data-timeline-card]").forEach(node => {
          const id = node.dataset.timelineCard;
          if (!id || positions.has(id)) return;
          const box = node.getBoundingClientRect();
          const left = box.left - rect.left + body.scrollLeft;
          const top = box.top - rect.top + body.scrollTop;
          positions.set(id, { left, right: left + box.width, cx: left + box.width / 2, top, bottom: top + box.height, y: top + box.height / 2 });
        });
        const hot = new Set<string>();
        if (selection.kind === "card") hot.add(selection.id);
        if (selection.kind === "space") cards.filter(card => same(card.spaceId, selection.id)).forEach(card => hot.add(card.id));
        const paths: LinkPath[] = [];
        for (const card of cards) for (const dependency of timelineDependencies(card, cards)) {
          const on = hot.has(card.id) || hot.has(dependency.id);
          if (mode === "selected" && !on) continue;
          const a = positions.get(dependency.id);
          const b = positions.get(card.id);
          if (!a || !b) continue;
          let d: string;
          if (Math.abs(a.y - b.y) < 8) d = b.left >= a.right
            ? `M${a.right} ${a.y}L${b.left - 1} ${b.y}`
            : `M${a.left} ${a.y}L${b.right + 1} ${b.y}`;
          else if (Math.abs(b.left - a.right) > 30 || Math.abs(a.left - b.right) > 30) {
            const forward = b.left > a.right;
            const x1 = forward ? a.right : a.left;
            const x2 = forward ? b.left - 1 : b.right + 1;
            const bend = (x2 - x1) / 2;
            d = `M${x1} ${a.y}C${x1 + bend} ${a.y},${x2 - bend} ${b.y},${x2} ${b.y}`;
          } else {
            const down = b.y > a.y;
            const y1 = down ? a.bottom : a.top;
            const y2 = down ? b.top - 1 : b.bottom + 1;
            const bend = (y2 - y1) / 2;
            d = `M${a.cx} ${y1}C${a.cx} ${y1 + bend},${b.cx} ${y2 - bend},${b.cx} ${y2}`;
          }
          paths.push({ key: `${dependency.id}->${card.id}`, d, tone: !on ? "dim" : dependency.wave === "shipped" ? "met" : hot.has(card.id) ? "wait" : "unblocks" });
        }
        const next = { width: body.scrollWidth, height: body.scrollHeight, paths };
        setDrawing(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
      });
    };
    draw();
    timer = window.setTimeout(draw, 280);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(draw);
    observer?.observe(body);
    body.querySelectorAll("[data-timeline-card]").forEach(node => observer?.observe(node));
    window.addEventListener("resize", draw);
    body.addEventListener("scroll", draw);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      observer?.disconnect();
      window.removeEventListener("resize", draw);
      body.removeEventListener("scroll", draw);
    };
  }, [bodyRef, cards, selection, mode, revision]);
  return <svg ref={svgRef} className="tl-links" width={drawing.width} height={drawing.height} aria-hidden="true">
    <defs>
      {(["wait", "unblocks", "met", "dim"] as const).map(tone => <marker key={tone} id={`tl-arrow-${tone}`} viewBox="0 0 8 8"
        refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L8 4L0 8z" className={`tl-arrow-${tone}`} /></marker>)}
    </defs>
    {drawing.paths.map(path => <path key={path.key} className={`tl-link-${path.tone}`} d={path.d} markerEnd={`url(#tl-arrow-${path.tone})`} />)}
  </svg>;
}

function FactTiles({ facts }: { facts: readonly [string, string | number][] }) {
  return <div className="tl-facts">{facts.slice(0, 4).map(([label, value]) => <div className="tl-fact" key={label}><span>{label}</span><b>{value}</b></div>)}</div>;
}

function RelatedCards({ title, cards, onSelect, empty, known = true }: {
  known?: boolean;
  title: string;
  cards: readonly TimelineCard[];
  onSelect: (id: string) => void;
  empty: ReactNode;
}) {
  return <section className="tl-related"><h3>{title} · {known ? cards.length : "—"}</h3>
    {cards.length ? cards.map(card => <button type="button" key={card.id} onClick={() => onSelect(card.id)}>
      <i data-status={card.status} /><span>{card.title}</span><small>{shownLabel(card, known)}</small>
    </button>) : <p>{empty}</p>}
  </section>;
}

const columnTemplates: Record<TimelineColumn, string> = {
  now: "172px 138px minmax(0,1.9fr) minmax(0,1fr) minmax(0,.8fr)",
  shipped: "172px minmax(0,1.7fr) minmax(0,1.1fr) minmax(0,.75fr) minmax(0,.65fr)",
  next: "172px 138px minmax(0,1.1fr) minmax(0,1.7fr) minmax(0,.8fr)",
  later: "172px 138px minmax(0,1.1fr) minmax(0,.9fr) minmax(0,1.6fr)",
};


/** Resolve the exact work ID that Hold / Lift targets for a selected feature row.
 *  When a row needs the owner, targets only the unambiguous held work item (never an active sibling or one of multiple items). */
export function resolveFeatureWorkId(row: FeatureRow | null | undefined): string | null {
  if (!row) return null;
  if (row.state === "needs-owner") {
    const items = row.actionableItems ?? [];
    if (items.length > 1) return null;
    if (items.length === 1) return items[0].kind === "held-work" ? items[0].id : null;
    if (row.actionableWorkId !== undefined) return row.actionableWorkId;
    return row.key.startsWith("work:") ? row.key.slice(5) : null;
  }
  const wids = row.workIds ?? (row.key.startsWith("work:") ? [row.key.slice(5)] : []);
  if (wids.length > 1) return null;
  return wids[0] ?? (row.key.startsWith("work:") ? row.key.slice(5) : null);
}

/** Resolve a Timeline row's Decide target to the exact data-ask-id used by One Decide (or undefined to open Decide at its heading). */
export function resolveTimelineDecideTarget(
  target: TimelineDecideTarget | undefined,
  ctx: {
    project: string;
    openDecisions: readonly Pick<DecisionItem, "id" | "squad" | "asker" | "askerId">[];
    pending: readonly { teamId: string; laneId: string; proposal: { id: string } }[];
    work: readonly Pick<SchedulerWork, "workId" | "project" | "state">[];
    view: TeamView | undefined;
    now: number;
  },
): string | undefined {
  if (!target || target.ambiguous) return undefined;
  const key = (target.key ?? "").trim();
  const exact = (target.askId ?? "").trim();
  const matchProposal = (id: string) =>
    id.startsWith("proposal:") && ctx.pending.some(r => `proposal:${r.teamId.toLowerCase()}:${r.laneId}:${r.proposal.id}` === id)
      ? id : undefined;
  const matchWork = (workId: string) => {
    const wid = workId.trim();
    if (!wid) return undefined;
    const matchedWork = ctx.work.find(w => w.workId === wid && same(w.project, ctx.project));
    if (matchedWork?.state === "blocked") return `blocked:${wid}`;
    if (matchedWork && workWaitsOnOwner(matchedWork)) return `held:${wid}`;
    return undefined;
  };
  const matchAttention = (agentId: string) => {
    const aid = agentId.trim();
    if (!aid || !ctx.view) return undefined;
    const attn = attentionItems(ctx.view.members, ctx.now).find(item => isCountedAttention(item) && item.kind !== "error" && item.id === aid);
    return attn ? `attention:${attn.id}` : undefined;
  };

  if (target.kind === "proposal") return matchProposal(exact || key);
  if (target.kind === "held-work" || target.kind === "blocked-work") {
    const wid = (target.workId ?? (exact.startsWith("held:") ? exact.slice(5) : exact.startsWith("blocked:") ? exact.slice(8) : "")).trim();
    return matchWork(wid);
  }
  if (target.kind === "attention") {
    return matchAttention(exact.startsWith("attention:") ? exact.slice(10) : exact);
  }
  if (target.kind === "decision") {
    return ctx.openDecisions.find(d => same(d.squad, ctx.project) && d.id === exact)?.id;
  }

  if (exact) {
    // Opaque exact decision ID match first (before inspecting any prefix).
    const byId = ctx.openDecisions.find(d => same(d.squad, ctx.project) && d.id === exact);
    if (byId) return byId.id;
    if (exact.startsWith("proposal:")) return matchProposal(exact);
    if (exact.startsWith("held:")) return matchWork(exact.slice(5));
    if (exact.startsWith("blocked:")) return matchWork(exact.slice(8));
    if (exact.startsWith("attention:")) return matchAttention(exact.slice(10));
    // Exact asker ID match (never searches other agents on the row). Ambiguous multi-ask for one asker opens heading.
    const byAsker = ctx.openDecisions.filter(d => same(d.squad, ctx.project) && (d.asker?.id === exact || d.askerId === exact));
    if (byAsker.length === 1) return byAsker[0].id;
    if (byAsker.length > 1) return undefined;
    // Exact attention item match. If closed, return undefined (open Decide heading).
    return matchAttention(exact);
  }

  if (key.startsWith("proposal:")) return matchProposal(key);
  if (target.workId) return matchWork(target.workId);
  if (key.startsWith("work:")) return matchWork(key.slice(5));
  return undefined;
}

/** Phone tab Timeline wrapper: defaults to Floor on first open (ignoring legacy v1), keeps Map/Donut reachable via Other views, and persists to v2. */
export function PhoneTimeline({
  project,
  projectName = "",
  onOpenAgent,
  onOpenFeature,
  onAskOverlord,
}: {
  project: string | undefined;
  projectName?: string;
  onOpenAgent?: (agentId: string) => void;
  onOpenFeature?: (featureKey: string) => void;
  onAskOverlord?: () => void;
}) {
  const projectId = project ?? "";
  const feed = useTimelinePromises(projectId);
  const view = useStationProject(projectId);
  const runnerLink = useRunnerLink();
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canEdit = role === "owner" && !readOnly;
  const [savedMode, setSavedMode] = useState<TimelinePromiseViewMode>(() =>
    readPromiseViewMode(localStorageOrNull()),
  );
  const effectiveMode: "floor" | "map" | "donut" =
    savedMode === "map" || savedMode === "donut" ? savedMode : "floor";
  const floorActive = effectiveMode === "floor";
  const scheduler = useTimelineScheduler(projectId, floorActive, floorActive);
  const pending = usePendingPromises(projectId ? [projectId] : []);
  const openDecisions = useOpenDecisions();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!floorActive) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 30_000);
    const stopListening = listenTabReturn(tick);
    return () => { window.clearInterval(timer); stopListening(); };
  }, [floorActive]);

  const handleModeChange = (next: TimelinePromiseViewMode) => {
    const phoneNext: "floor" | "map" | "donut" =
      next === "map" || next === "donut" ? next : "floor";
    setSavedMode(phoneNext);
    writePromiseViewMode(localStorageOrNull(), phoneNext);
  };

  const promises = feed.state.kind === "ok" ? feed.state.promises : [];
  const loading = feed.state.kind === "loading";
  const error = feed.state.kind === "error"
    ? feed.state.message
    : feed.state.kind === "ok"
      ? feed.state.refreshError
      : null;
  const workingUnavailable = feed.state.kind === "ok" ? feed.state.workingUnavailable : false;
  const gitStatus = feed.state.kind === "ok" ? feed.state.gitStatus : null;
  const updatedAtMs = feed.state.kind === "ok" ? feed.state.lastUpdatedAt : null;

  const timing = useMemo(() => floorActive && projectId ? buildFeatureTimelineTiming({
    status: scheduler.status,
    projectId,
    pending: pending.rows,
    views: view ? [view] : [],
    now,
    history: scheduler.status?.history ?? null,
  }) : null, [floorActive, scheduler.status, projectId, pending.rows, view, now]);
  const groupsExtra = useMemo(() => ({
    status: scheduler.status,
    projectId,
    views: view ? [view] : [],
    history: scheduler.status?.history ?? null,
  }), [scheduler.status, projectId, view]);

  if (!projectId) {
    return (
      <section className="pv-win pv-phone" data-testid="promise-view" data-phone="true" aria-label="Timeline promises">
        <div className="pv-state-box" role="status" data-testid="pv-empty">
          <p>Pick a project to see its Timeline.</p>
        </div>
      </section>
    );
  }

  const phoneSwitchModes: readonly TimelinePromiseViewMode[] = ["map", "donut", "floor"];
  const phoneSwitchNode = (
    <PromiseViewSwitch
      mode={effectiveMode}
      onChange={handleModeChange}
      modes={phoneSwitchModes}
      activeSelection={effectiveMode}
    />
  );

  if (floorActive && timing) {
    const gate = liveness(runnerLink, !!scheduler.status && !scheduler.error);
    const openDecide = (target?: TimelineDecideTarget) => {
      const id = resolveTimelineDecideTarget(target, {
        project: projectId,
        openDecisions,
        pending: pending.rows,
        work: scheduler.status?.work ?? [],
        view,
        now,
      });
      if (id) openDecideAt(id);
      else openDecideAt();
    };
    return (
      <section className="pv-win pv-phone" data-testid="phone-floor-shell" data-phone="true" aria-label="Timeline">
        <FloorView
          timing={timing}
          groupsExtra={groupsExtra}
          status={scheduler.status}
          projectId={projectId}
          projectName={projectName || view?.team.name || ""}
          views={view ? [view] : []}
          promises={promises}
          disconnected={!gate.known || scheduler.error}
          lastSyncedMs={scheduler.loadedAt}
          canEdit={canEdit}
          promiseSwitch={phoneSwitchNode}
          proposalsIncomplete={pending.error || !pending.complete
            ? { skippedLanes: pending.skippedLanes, lastCompleteAt: pending.lastCompleteAt, error: pending.error, knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows }
            : null}
          onRetry={() => { scheduler.refresh(); pending.refresh(); feed.refresh(); }}
          onOpenFeature={onOpenFeature}
          onOpenAgent={onOpenAgent}
          onOpenDecide={openDecide}
          onAskOverlord={onAskOverlord ? () => onAskOverlord() : undefined}
          suiteEnabled={role === "owner"}
        />
      </section>
    );
  }

  const phoneProposalNotice = pending.error
    ? formatProposalsErrorNote(pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })
    : !pending.complete
      ? formatIncompleteProposalsNote(resolveSkippedLaneLabels(pending.skippedLanes, view ? [view] : []), pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })
      : null;

  return (
    <TimelinePromiseView
      key={projectId}
      phone
      promises={promises}
      mode={effectiveMode === "donut" ? "donut" : "map"}
      onModeChange={handleModeChange}
      promiseSwitch={phoneSwitchNode}
      projectName={projectName}
      onAskOverlord={onAskOverlord}
      loading={loading}
      error={error}
      workingUnavailable={workingUnavailable}
      gitStatus={gitStatus}
      updatedAtMs={updatedAtMs}
      proposalNotice={phoneProposalNotice}
      proposalLastCompleteAt={pending.lastCompleteAt}
      onRetryProposals={pending.refresh}
      onRetry={feed.refresh}
    />
  );
}

export function ShellV2Timeline({ project }: { project: string }) {
  const finalMock = useSkin();
  const inboxCards = useInboxCards();
  const view = useStationProject(project);
  const [viewSelection, setViewSelection] = useState<TimelineViewSelection>(() => readTimelineViewSelection(localStorageOrNull()));
  const promiseViewMode: TimelinePromiseViewMode =
    viewSelection === "features" || viewSelection === "board" || viewSelection === "waves"
      ? "timeline"
      : viewSelection;
  const explicitOtherView: TimelineOtherViewMode | null =
    viewSelection === "features" || viewSelection === "board" || viewSelection === "waves"
      ? viewSelection
      : null;
  const floorActive = promiseViewMode === "floor";
  const scheduler = useTimelineScheduler(project, finalMock || floorActive, floorActive);
  const promisesFeed = useTimelinePromises(project);
  const pending = usePendingPromises(project ? [project] : []);
  const openDecisions = useOpenDecisions();
  const previewHits = useTimelineHits(project);
  const [overrides, setOverrides] = useState<TimelineOverrides>(() => readTimelineWaveOverrides(localStorageOrNull(), project));
  const overridesRef = useRef(overrides);
  const [lens, setLens] = useState<TimelineLens>("all");
  const [focus, setFocus] = useState<TimelineColumn>("now");
  const [links, setLinks] = useState<"selected" | "all">("selected");
  const [selection, setSelection] = useState<TimelineSelection>({ kind: "project" });
  const [showComplete, setShowComplete] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; previous: TimelineOverrides } | null>(null);
  const [approval, setApproval] = useState<ProposedSlot | null>(null);
  const [askNote, setAskNote] = useState<{ text: string; error?: boolean } | null>(null);
  const [viewMode, setViewMode] = useState<TimelineViewMode>(() => readViewMode(localStorageOrNull()));
  const [boardFilter, setBoardFilter] = useState<BoardFilter>(null);
  // Only the selected card's key is kept; the board resolves it against what it shows now.
  const [boardPick, setBoardPick] = useState<string | null>(null);
  const [featurePick, setFeaturePick] = useState<string | null>(null);
  /** Set when the picked piece is only a part of its row: Hold may act on that part's own work item, never on a sister's. */
  const [featurePart, setFeaturePart] = useState<PickedPart | null>(null);
  const [quietOpen, setQuietOpen] = useState(() => readQuietOpen(localStorageOrNull()));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 30_000);
    // Background tabs throttle the interval: the clock catches up the moment the tab is back.
    const stopListening = listenTabReturn(tick);
    return () => { window.clearInterval(timer); stopListening(); };
  }, []);
  // A first load still unanswered at FIRST_LOAD_MS must show its stall then, not at the next 30 s tick: one-shot timer at the cold deadline.
  const coldStart = scheduler.status ? null : scheduler.startedAt;
  const proposalsColdStart = pending.loadedAt ? null : pending.startedAt;
  useEffect(() => {
    const starts = [coldStart, proposalsColdStart].filter((value): value is number => typeof value === "number");
    const timers = starts.map(start => window.setTimeout(() => setNow(Date.now()), Math.max(0, start + FIRST_LOAD_MS - Date.now()) + 50));
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [coldStart, proposalsColdStart]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const model = useMemo(() => buildTimelineModel({
    status: scheduler.status, projectId: project, pending: pending.rows, views: view ? [view] : [], hits: previewHits.hits, overrides,
  }), [scheduler.status, project, pending.rows, view, previewHits.hits, overrides]);
  const board = useMemo(() => buildTimelineBoard({ status: scheduler.status, projectId: project, pending: pending.rows, views: view ? [view] : [] }),
    [scheduler.status, project, pending.rows, view]);
  const unplacedIdeas = useMemo(() => inboxCards.filter(c => c.status === "parked" && !c.parkedAt && ideaInProject(c, project)).length, [inboxCards, project]);
  const timing = useMemo(() => (finalMock || floorActive) ? buildFeatureTimelineTiming({
    status: scheduler.status,
    projectId: project,
    pending: pending.rows,
    views: view ? [view] : [],
    now,
    hits: previewHits.hits,
    unplacedIdeas,
    history: scheduler.status?.history ?? null,
  }) : null, [finalMock, floorActive, scheduler.status, project, pending.rows, view, now, previewHits.hits, unplacedIdeas]);
  const features = useMemo(
    () => timing ? timing.timeline : buildFeatureTimeline({ status: scheduler.status, projectId: project, pending: pending.rows, views: view ? [view] : [], now }),
    [timing, scheduler.status, project, pending.rows, view, now],
  );
  const groupsExtra = useMemo(() => ({ status: scheduler.status, projectId: project, views: view ? [view] : [], history: scheduler.status?.history ?? null }),
    [scheduler.status, project, view]);
  const projectRosterAgents = useMemo(() => {
    const byId = new Map<string, TeamView["members"][number]["agent"]>();
    for (const m of view?.members ?? []) if (m?.agent?.id) byId.set(m.agent.id, m.agent);
    for (const l of view?.lanes ?? []) for (const m of l.members ?? []) if (m?.agent?.id) byId.set(m.agent.id, m.agent);
    return [...byId.values()];
  }, [view]);
  const overlord = skyZonesFor(view).overlord.member?.agent;
  // A "no Overlord" note is out of date as soon as one appears or the project changes.
  useEffect(() => setAskNote(note => note?.error ? null : note), [overlord?.id]);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canEdit = role === "owner" && !readOnly;

  useEffect(() => {
    overridesRef.current = overrides;
    writeTimelineWaveOverrides(localStorageOrNull(), project, overrides);
  }, [project, overrides]);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), TIMELINE_UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const selectedCard = selection.kind === "card" ? model.cards.find(card => card.id === selection.id) : undefined;
  // The picked scheduled card becomes the shell's selected card (Hold card / Lift target), the route the removed track column was.
  // Resolve strictly from the view currently on screen (final-mock Gantt overrides any saved viewMode; Timeline with finalMock off shows features).
  const ganttActive = finalMock && !!timing && !explicitOtherView;
  const effectiveClassicViewMode: TimelineViewMode = explicitOtherView ?? "features";
  const pickedFeatureRow = useMemo(
    () => (ganttActive || effectiveClassicViewMode === "features") && featurePick
      ? [...features.shown, ...features.quiet].find(r => r.key === featurePick) ?? null
      : null,
    [ganttActive, effectiveClassicViewMode, featurePick, features.shown, features.quiet],
  );
  const pickedPart = ganttActive && featurePick ? featurePart : null;
  const featureWorkId = pickedPart
    ? pickedFeatureRow?.workIds?.find(id => same(id, pickedPart.unit)) ?? null
    : resolveFeatureWorkId(pickedFeatureRow);
  const boardPickWorkId = !ganttActive && effectiveClassicViewMode === "board" && boardPick
    ? board.lanes.flatMap(l => [...l.active, ...l.blocked, ...l.coming]).find(item => item.key === boardPick)?.workId ?? null
    : null;
  const wavesWorkId = !ganttActive && effectiveClassicViewMode === "waves" && selectedCard && selectedCard.slot.state !== "proposed"
    ? selectedCard.slot.work.workId
    : null;
  const candidateWorkId = featureWorkId ?? boardPickWorkId ?? wavesWorkId;
  const selectedWorkId = candidateWorkId && scheduler.status?.work.some(w => w.workId === candidateWorkId && (!project || same(w.project, project)))
    ? candidateWorkId : null;
  const hasActivePick = (ganttActive || effectiveClassicViewMode === "features") ? featurePick !== null
    : effectiveClassicViewMode === "board" ? boardPick !== null
    : selection.kind !== "project";
  const pickedFeatureName = pickedPart?.title ?? pickedFeatureRow?.name;
  const lastPublishedWorkId = useRef<string | null | undefined>(undefined);
  const lastPublishedTitle = useRef<string | undefined>(undefined);
  const lastProjectRef = useRef(project);
  useEffect(() => {
    if (lastProjectRef.current !== project) {
      lastProjectRef.current = project;
      lastPublishedWorkId.current = undefined;
      lastPublishedTitle.current = undefined;
      setFeaturePick(null);
      setBoardPick(null);
      setSelection({ kind: "project" });
      return;
    }
    if (selectedWorkId) {
      if (lastPublishedWorkId.current !== selectedWorkId || lastPublishedTitle.current !== pickedFeatureName) {
        lastPublishedWorkId.current = selectedWorkId;
        lastPublishedTitle.current = pickedFeatureName;
        publishShellCard(selectedWorkId, pickedFeatureName);
      }
      return;
    }
    if (lastPublishedWorkId.current !== null && (lastPublishedWorkId.current !== undefined || hasActivePick)) {
      lastPublishedWorkId.current = null;
      lastPublishedTitle.current = undefined;
      publishShellCard("");
    }
  }, [project, selectedWorkId, pickedFeatureName, hasActivePick]);
  const selectedSpace = selection.kind === "space" ? model.spaces.find(space => same(space.id, selection.id))
    : selectedCard ? model.spaces.find(space => same(space.id, selectedCard.spaceId)) : undefined;
  const effectiveSelection: TimelineSelection = selection.kind === "card" && !selectedCard || selection.kind === "space" && !selectedSpace
    ? { kind: "project" } : selection;
  const complete = model.spaces.filter(space => space.cards.length > 0 && space.cards.every(card => card.wave === "shipped"));
  const open = model.spaces.filter(space => !complete.includes(space));
  const done = model.cards.filter(card => card.wave === "shipped").length;
  const runnerLink = useRunnerLink();
  const gate = liveness(runnerLink, !!scheduler.status && !scheduler.error);
  const selectedStamp = gate.known && selectedCard && selectedCard.slot.state !== "proposed" ? stampFor(selectedCard.slot.work, scheduler.status?.promises) : null;
  const building = liveRunning(timelineLiveAgents(model), runnerLink);
  const working = liveRunning(model.pulse.working, runnerLink);
  const blocked = model.cards.filter(card => card.blocked).length;
  const issueCount = model.cards.reduce((sum, card) => sum + card.hits.length, 0) + model.unassignedHits.length + previewHits.more;
  const built = model.cards.length ? Math.round(model.cards.reduce((sum, card) => sum + (card.progress ?? (card.wave === "shipped" ? 100 : 0)), 0) / model.cards.length) : 0;

  const applyOverrides = (next: TimelineOverrides) => {
    overridesRef.current = next;
    setOverrides(next);
  };
  const replan = (card: TimelineCard, wave: TimelineWave) => {
    if (card.wave === "shipped" || card.wave === wave || ["building", "review"].includes(card.status)) return;
    const previous = overridesRef.current;
    applyOverrides({ ...previous, [card.id]: wave });
    setSelection({ kind: "card", id: card.id });
    setToast({ text: `${card.title} moved to ${wave === "now" ? "Now" : wave === "next" ? "Next" : "Later"}. Local plan only.`, previous });
  };
  const move = (card: TimelineCard, direction: -1 | 1) => {
    const index = TIMELINE_WAVES.indexOf(card.wave as TimelineWave);
    const target = TIMELINE_WAVES[index + direction];
    if (target) replan(card, target);
  };
  const selectSpace = (id: string) => setSelection(current => current.kind === "space" && same(current.id, id) ? { kind: "project" } : { kind: "space", id });
  const contextName = selectedCard?.title ?? selectedSpace?.name ?? view?.team.name ?? project;
  const contextPrompt = (question: string) => `${question}\n\nTimeline context: ${contextName} (${view?.team.name ?? project}).`;
  const askAbout = (context: string) => {
    if (!overlord) return;
    prefillOverlordChat(overlord.id, context);
    setAskNote({ text: "Added to the Overlord chat draft. Nothing was sent." });
  };
  const askAboutBoard = (pick: NonNullable<BoardSelection>) => askAbout(itemContext(pick.item, pick.laneName, view?.team.name ?? project, Date.now(), gate.known));
  const laneName = (laneId: string) => view?.team.lanes?.find(lane => same(lane.id, laneId))?.name ?? laneId;
  const askAboutFeature = (row: FeatureRow) => askAbout([
    `Timeline feature: ${row.name} (${view?.team.name ?? project})`,
    `State: ${gate.known && features.known ? row.state : `last known ${row.state}`}`,
    row.next ? `Next: ${row.next}` : "", row.reasonCode ? `Reason code: ${row.reasonCode}` : row.reason ? `Reason: ${row.reason}` : "",
    row.ask ? `Asks the owner: ${row.ask.text}` : "", row.laneIds.length ? `Lanes: ${row.laneIds.map(id => `@${id}`).join(", ")}` : "",
  ].filter(Boolean).join("\n"));
  // Coming rows carry what the removed Promise track column offered: Approve on a pending proposal (same dialog), Open on the lane.
  const proposedByKey = useMemo(() => new Map(cockpitTrack(scheduler.status, project, pending.rows).slots
    .filter((slot): slot is ProposedSlot => slot.state === "proposed").map(slot => [slot.key, slot])), [scheduler.status, project, pending.rows]);
  const comingActions = (row: ComingRow) => {
    const slot = canEdit && row.source === "proposal" ? proposedByKey.get(row.key) : undefined;
    const laneView = row.laneId ? view?.lanes.find(({ lane }) => same(lane.id, row.laneId)) : undefined;
    const liveAgentId = (a: { id: string; archived?: boolean; archivedAt?: string | null; status?: string } | undefined) =>
      a && !a.archived && !a.archivedAt && a.status !== "closed" ? a.id : null;
    // Open the lane's live lead, else its Buddy, else any live lane member (idea-3560).
    const openId = laneView
      ? liveAgentId(laneView.lead?.agent)
        ?? laneView.members.map(m => m.kind === "brainstorm" ? liveAgentId(m.agent) : null).find(Boolean)
        ?? laneView.members.map(m => m.kind !== "old-lead" ? liveAgentId(m.agent) : null).find(Boolean)
        ?? null
      : null;
    return { approve: slot ? () => setApproval(slot) : undefined, open: openId ? () => openAgent(openId) : undefined };
  };
  const askAboutSelection = () => askAbout(`${contextPrompt("")}\n`);
  const chooseView = (mode: TimelineViewMode) => {
    setViewMode(mode);
    writeViewMode(localStorageOrNull(), mode);
    setViewSelection(mode);
    writeTimelineViewSelection(localStorageOrNull(), mode);
  };
  const incompleteProposalsNote = pending.error
    ? formatProposalsErrorNote(pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })
    : !pending.complete
      ? formatIncompleteProposalsNote(resolveSkippedLaneLabels(pending.skippedLanes, view ? [view] : []), pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })
      : null;
  const boardFeed = {
    scheduler: { loadedAt: scheduler.status ? scheduler.loadedAt : null, failed: scheduler.error, loading: scheduler.loading, startedAt: scheduler.startedAt },
    proposals: { loadedAt: pending.loadedAt ?? null, failed: pending.error || !pending.complete, startedAt: pending.startedAt },
  };
  const retryAll = () => { scheduler.refresh(); pending.refresh(); previewHits.refresh(); promisesFeed.refresh(); };
  const choosePromiseView = (mode: TimelinePromiseViewMode) => {
    setViewSelection(mode);
    writeTimelineViewSelection(localStorageOrNull(), mode);
    if (mode === "timeline" && !finalMock) {
      setViewMode("features");
      writeViewMode(localStorageOrNull(), "features");
    }
  };
  const promiseList = promisesFeed.state.kind === "ok" ? promisesFeed.state.promises : [];
  const hasPromises = promiseList.length > 0;
  const promiseWorkingUnavailable = promisesFeed.state.kind === "ok" ? promisesFeed.state.workingUnavailable : false;
  const promiseGitStatus = promisesFeed.state.kind === "ok" ? promisesFeed.state.gitStatus : null;
  const promiseUpdatedAtMs = promisesFeed.state.kind === "ok" ? promisesFeed.state.lastUpdatedAt : null;
  const promiseError = promisesFeed.state.kind === "error"
    ? promisesFeed.state.message
    : promisesFeed.state.kind === "ok"
      ? promisesFeed.state.refreshError
      : null;
  const hasPromiseViews = hasPromises || promisesFeed.state.kind === "error";
  const promiseSwitchModes: readonly TimelinePromiseViewMode[] = hasPromiseViews
    ? ["map", "donut", "timeline", "floor"]
    : ["timeline", "floor"];
  const activeSwitchMode: TimelinePromiseViewMode = !hasPromiseViews && promiseViewMode !== "floor"
    ? "timeline"
    : promiseViewMode;
  const activeSelection: TimelineViewSelection = explicitOtherView
    ? explicitOtherView
    : !hasPromiseViews && promiseViewMode !== "floor"
      ? "timeline"
      : promiseViewMode;
  const promiseSwitchNode = (
    <PromiseViewSwitch
      mode={activeSwitchMode}
      onChange={choosePromiseView}
      modes={promiseSwitchModes}
      activeSelection={activeSelection}
      onSelectOther={chooseView}
    />
  );
  const viewToggle = <div className="tb-viewtoggle" role="group" aria-label="Timeline view">
    {promiseSwitchNode}
  </div>;

  const renderRow = (space: TimelineSpace, compact = false) => {
    const base = timelineSpaceActivity(space, runnerLink);
    // Scheduler-derived words (Idle, Blocked, N building) are last known or unknown without a confirmed link.
    const activity = gate.known || base.state === "needs" ? base
      : base.state === "blocked" ? { ...base, label: "Blocked · last known" }
      : { ...base, label: gate.note };
    return <div className="tl-row" data-selected={effectiveSelection.kind === "space" && same(effectiveSelection.id, space.id) || undefined}
      data-complete={compact || undefined} data-space-row={space.id} key={space.id}>
    <button type="button" className="tl-space" aria-pressed={effectiveSelection.kind === "space" && same(effectiveSelection.id, space.id)}
      onClick={() => selectSpace(space.id)} title={`${space.name} · ${activity.label} · ${gate.known ? `${space.cards.filter(card => card.wave === "shipped").length}/${space.cards.length} shipped` : "status unknown"}`}>
      <span className="tl-space-title"><AvatarStack agents={space.lead ? [space.lead] : []} lead /><b>{space.name}</b>
        {space.needsCount > 0 && <span className="tl-needs-count" title={space.needsYou.join("; ")}>{space.needsCount}</span>}</span>
      <span className="tl-space-meta">
        <span className="tl-space-activity" data-activity={activity.state}><i aria-hidden="true" />{activity.label}</span>
        <WorkingSignal running={(space.buildingAgents?.length ?? 0) + (space.workingAgents?.length ?? 0)} announce={false} testId="row-working-signal" />
        {!compact && <><span className="tl-health">{space.cards.map(card => <i key={card.id} data-status={card.blocked ? "blocked" : card.status} />)}</span>
          <small>{gate.known ? `${space.cards.filter(card => card.wave === "shipped").length}/${space.cards.length}` : "—"}</small></>}
      </span>
    </button>
    {compact ? <div className="tl-cell tl-complete-cards">{space.cards.map(card => <TimelineCardButton key={card.id} card={card} cards={model.cards}
      density="chip" known={gate.known} selected={effectiveSelection.kind === "card" && effectiveSelection.id === card.id} match={timelineLensMatch(lens, card)}
      onSelect={() => setSelection({ kind: "card", id: card.id })} onDragStart={() => {}} />)}</div>
      : TIMELINE_COLUMNS.map(column => <div className="tl-cell" data-column={column} data-space={space.id} key={column}
        onDragOver={event => { if (column !== "shipped" && dragId) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; } }}
        onDrop={(event: DragEvent<HTMLDivElement>) => {
          event.preventDefault();
          const card = model.cards.find(item => item.id === dragId);
          if (card && same(card.spaceId, space.id) && column !== "shipped") replan(card, column);
          setDragId(null);
        }}>
        {space.cards.filter(card => card.wave === column).map(card => {
          const density = column === "shipped" ? focus === "shipped" ? "chip" : "tick" : focus === column ? "block" : "chip";
          return <TimelineCardButton key={card.id} card={card} cards={model.cards} density={density} known={gate.known}
            selected={effectiveSelection.kind === "card" && effectiveSelection.id === card.id} match={timelineLensMatch(lens, card)}
            onSelect={() => setSelection({ kind: "card", id: card.id })}
            onDragStart={event => { event.dataTransfer.setData("text/plain", card.id); event.dataTransfer.effectAllowed = "move"; setDragId(card.id); }} />;
        })}
        {column === "shipped" && !space.cards.some(card => card.wave === "shipped") && <span className="tl-none">{gate.known ? "nothing yet" : "Status unknown"}</span>}
      </div>)}
  </div>;
  };

  const projectFacts: [string, string | number][] = [["Cards", gate.known ? model.cards.length : "—"], ["Shipped", gate.known ? done : "—"], ["Agents building", !gate.known ? "—" : building === 0 && working > 0 ? `0 · ${working} working` : building], ["Built", gate.known ? `${built}%` : "—"]];
  const spaceCards = selectedSpace?.cards ?? [];
  const cardWaits = selectedCard ? timelineDependencies(selectedCard, model.cards) : [];
  const cardOuts = selectedCard ? timelineUnblocks(selectedCard, model.cards) : [];
  const spaceWaits = selectedSpace ? model.cards.filter(card => spaceCards.some(own => own.dependencies.includes(card.id)) && !spaceCards.includes(card)) : [];
  const spaceOuts = selectedSpace ? model.cards.filter(card => card.dependencies.some(id => spaceCards.some(own => own.id === id)) && !spaceCards.includes(card)) : [];
  const blockers = model.cards.filter(card => card.blocked).sort((a, b) => timelineUnblocks(b, model.cards).length - timelineUnblocks(a, model.cards).length);
  const projectActivities = model.spaces.map(space => timelineSpaceActivity(space, runnerLink));
  const idleSpaces = projectActivities.filter(activity => activity.state === "idle").length;
  const attentionSpaces = projectActivities.filter(activity => activity.state === "blocked" || activity.state === "needs").length;
  // Board totals are cached work records, not proof anything runs: "live work" needs a confirmed runner and a running agent.
  const boardLive = board.totals.active + board.totals.blocked + board.totals.coming;
  const liveNow = runnerLink === "up" && building + working > 0;
  const boardSummary = `${lastKnownText(runnerLink, `${board.totals.active} active`)} · ${board.totals.blocked} blocked · ${board.totals.coming} coming`;
  // With no Promise cards the card pulse is all zeros. When the Board has live work, say that instead of "0 building".
  const projectPulse = !gate.known ? `${gate.note}`
    : !model.cards.length && boardLive > 0 ? boardSummary
    : `${agentsCopy(building, working)} · ${idleSpaces} idle ${idleSpaces === 1 ? "space" : "spaces"} · ${attentionSpaces} blocked/needs-you`;
  const projectDetails = model.cards.length
    ? `${view?.team.name ?? project}: ${gate.known ? "" : "last known, "}${done} of ${model.cards.length} shipped, ${issueCount} open ${issueCount === 1 ? "hit" : "hits"}, ${blocked} blocked.${blockers[0] ? ` Biggest knot: ${blockers[0].title}.` : ""}`
    : !gate.known ? "Status unknown: cannot tell what is active, blocked or coming. Promise cards appear here once work is scheduled or proposed."
    : boardLive > 0
      ? `No Promise cards yet, so the waves below are empty. The project has Board items (${boardSummary})${liveNow ? ", with agents running" : ""}; switch to Board to see it.`
      : "Nothing is active, blocked or coming in this project right now. Promise cards appear here once work is scheduled or proposed.";
  const summary = selectedCard
    ? `${selectedCard.title} is ${selectedCard.blocked ? gate.known ? "blocked" : "last known: blocked" : shownLabel(selectedCard, gate.known).toLowerCase()} in ${selectedCard.wave === "shipped" ? "Shipped" : selectedCard.wave === "now" ? "Now" : selectedCard.wave === "next" ? "Next" : "Later"}${selectedCard.progress === null ? "" : ` at ${selectedCard.progress}%`}. ${cardWaits.some(card => card.wave !== "shipped") ? `Waits on ${cardWaits.filter(card => card.wave !== "shipped").map(card => card.title).join(", ")}.` : !gate.known ? "Status unknown: prerequisites not confirmed." : cardWaits.length ? "All card prerequisites have shipped." : "No card prerequisites."}`
    : selectedSpace
      ? `${selectedSpace.name}: ${gate.known ? "" : "last known, "}${spaceCards.filter(card => card.wave === "shipped").length} of ${spaceCards.length} shipped, ${spaceCards.filter(card => ["building", "review"].includes(card.status)).length} in flight, ${spaceCards.filter(card => card.blocked).length} blocked.${selectedSpace.needsYou.length ? ` Needs you: ${selectedSpace.needsYou.join("; ")}.` : ""}`
      : "";

  const askOverlordDirect = (text?: string) => {
    if (!overlord) {
      setAskNote({ text: "No Overlord chat is open", error: true });
      return;
    }
    if (text && text.trim()) {
      prefillOverlordChat(overlord.id, text);
      setAskNote({ text: "Added to the Overlord chat draft. Nothing was sent." });
    } else {
      setAskNote(null);
      focusOneChat(); // also brings the chat forward where a narrow window shows only the page
    }
  };
  const openDecide = (target?: TimelineDecideTarget) => {
    const id = resolveTimelineDecideTarget(target, {
      project,
      openDecisions,
      pending: pending.rows,
      work: scheduler.status?.work ?? [],
      view,
      now,
    });
    if (id) openDecideAt(id);
    else openDecideAt();
  };

  if (floorActive && timing) {
    return <section className="shell-v2-timeline" data-testid="shell-v2-timeline" aria-label="Timeline station" data-skin-view={finalMock ? "final-mock" : undefined} data-floor-active="true">
      <FloorView
        timing={timing}
        groupsExtra={groupsExtra}
        status={scheduler.status}
        projectId={project}
        projectName={view?.team.name ?? ""}
        views={view ? [view] : []}
        promises={promiseList}
        disconnected={!gate.known || scheduler.error}
        lastSyncedMs={scheduler.loadedAt}
        canEdit={canEdit}
        promiseSwitch={promiseSwitchNode}
        proposalsIncomplete={pending.error || !pending.complete
          ? { skippedLanes: pending.skippedLanes, lastCompleteAt: pending.lastCompleteAt, error: pending.error, knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows }
          : null}
        onRetry={retryAll}
        onOpenFeature={key => openAgent(featureTabId(key))}
        onOpenAgent={id => openAgent(id)}
        onOpenDecide={openDecide}
        onAskOverlord={overlord ? askOverlordDirect : undefined}
        suiteEnabled={role === "owner"}
      />
      {approval && canEdit && <ApprovalDialog slot={approval} close={() => setApproval(null)} refresh={() => { pending.refresh(); scheduler.refresh(); }} />}
    </section>;
  }

  // L2: During the initial load, show a quiet placeholder (no Timeline flash and no Map flash) while keeping the view switch reachable (H1).
  if (promiseViewMode !== "timeline" && promiseViewMode !== "floor" && promisesFeed.state.kind === "loading") {
    return <section className="shell-v2-timeline" data-testid="shell-v2-timeline" aria-label="Timeline station" data-skin-view={finalMock ? "final-mock" : undefined}>
      <TimelinePromisePlaceholder
        projectName={view?.team.name ?? ""}
        slow={promisesFeed.state.slow}
        mode={promiseViewMode === "donut" ? "donut" : "map"}
        onModeChange={choosePromiseView}
        promiseSwitch={promiseSwitchNode}
      />
      {approval && canEdit && <ApprovalDialog slot={approval} close={() => setApproval(null)} refresh={() => { pending.refresh(); scheduler.refresh(); }} />}
    </section>;
  }

  const showPromiseCanvas =
    promiseViewMode !== "timeline" &&
    promiseViewMode !== "floor" &&
    (hasPromises || promisesFeed.state.kind === "error");

  if (showPromiseCanvas) {
    return <section className="shell-v2-timeline" data-testid="shell-v2-timeline" aria-label="Timeline station" data-skin-view={finalMock ? "final-mock" : undefined}>
      <TimelinePromiseView
        key={project}
        promises={promiseList}
        mode={promiseViewMode === "donut" ? "donut" : "map"}
        onModeChange={choosePromiseView}
        promiseSwitch={promiseSwitchNode}
        projectName={view?.team.name ?? ""}
        onAskOverlord={() => askOverlordDirect()}
        loading={false}
        error={promisesFeed.state.kind === "error" ? promisesFeed.state.message : promiseError}
        workingUnavailable={promiseWorkingUnavailable}
        gitStatus={promiseGitStatus}
        updatedAtMs={promiseUpdatedAtMs}
        proposalNotice={incompleteProposalsNote}
        proposalLastCompleteAt={pending.lastCompleteAt}
        onRetryProposals={pending.refresh}
        onRetry={promisesFeed.refresh}
      />
      {approval && canEdit && <ApprovalDialog slot={approval} close={() => setApproval(null)} refresh={() => { pending.refresh(); scheduler.refresh(); }} />}
    </section>;
  }

  if (finalMock && timing && !explicitOtherView) {
    return <section className="shell-v2-timeline" data-testid="shell-v2-timeline" aria-label="Timeline station" data-skin-view="final-mock">
      <FeatureGantt
        timing={timing}
        groupsExtra={groupsExtra}
        projectName={view?.team.name ?? ""}
        projectId={project}
        live={gate.known}
        loading={scheduler.loading && !scheduler.status}
        now={now}
        asOfMs={scheduler.status ? scheduler.loadedAt : null}
        selectedKey={featurePick}
        onSelect={(key, part) => { setFeaturePick(key); setFeaturePart(part ?? null); }}
        onAskOverlord={askOverlordDirect}
        onOpenDecide={openDecide}
        onOpenTry={() => openAgent("station:try")}
        onOpenAgent={id => openAgent(id)}
        onOpenFeature={key => openAgent(featureTabId(key))}
        problems={[scheduler.error && "Work status could not refresh.", incompleteProposalsNote, promiseError].filter((x): x is string => !!x)}
        onRetry={retryAll}
        askNote={askNote}
        promiseSwitch={promiseSwitchNode}
        suiteEnabled={role === "owner"}
      />
      {approval && canEdit && <ApprovalDialog slot={approval} close={() => setApproval(null)} refresh={() => { pending.refresh(); scheduler.refresh(); }} />}
    </section>;
  }

  return <section className="shell-v2-timeline" data-testid="shell-v2-timeline" aria-label="Timeline station"
    onDragEnd={() => setDragId(null)}
    style={{ "--cols": columnTemplates[focus], "--tl-undo-duration": `${TIMELINE_UNDO_MS}ms` } as CSSProperties}>
    {effectiveClassicViewMode === "features" && <>
      <FeatureTimelineView timeline={features} projectId={project} live={gate.known} comingActions={comingActions} gateNote={gate.note} selectedKey={featurePick} onSelect={setFeaturePick}
        onAsk={askAboutFeature} onOpenAgent={id => openAgent(id)} onOpenTry={() => openAgent("station:try")} onOpenDecide={() => openDecide()} laneName={laneName}
        asOf={asOfLabel(scheduler.loadedAt).replace(/^ · /, "")} viewToggle={viewToggle} loading={scheduler.loading && !scheduler.status}
        problems={[scheduler.error && "Work status could not refresh.", incompleteProposalsNote, promiseError].filter((x): x is string => !!x)}
        onRetry={retryAll}
        suiteEnabled={role === "owner"}
        suiteWork={scheduler.status?.work ?? []}
        suiteAgents={projectRosterAgents}
        timingRows={timing?.rows}
        now={now} />
      {askNote && <p className="tb-note" role={askNote.error ? "alert" : "status"}>{askNote.text}</p>}
    </>}
    {effectiveClassicViewMode === "board" && <>
      <TimelineBoardView board={board} projectName={view?.team.name ?? project} projectId={project} now={now} filter={boardFilter} onFilter={setBoardFilter}
        selectedKey={boardPick} onSelect={(item: BoardItem) => setBoardPick(current => current === item.key ? null : item.key)}
        quietOpen={quietOpen} onQuietToggle={() => setQuietOpen(open => { writeQuietOpen(localStorageOrNull(), !open); return !open; })}
        feed={boardFeed} onRetry={retryAll} onAsk={askAboutBoard} onOpenAgent={id => openAgent(id)} onOpenTry={() => openAgent("station:try")} onClose={() => setBoardPick(null)}
        proposalNote={incompleteProposalsNote}
        proposalLastCompleteAt={pending.lastCompleteAt}
        extraProblems={promiseError ? [promiseError] : undefined}
        retryLabel={incompleteProposalsNote && !scheduler.error && !promiseError ? "Retry proposals" : "Retry"}
        asOf={asOfLabel(scheduler.loadedAt).replace(/^ · /, "")} viewToggle={viewToggle} statusUnknown={!scheduler.status || !!scheduler.error} />
      {askNote && <p className="tb-note" role={askNote.error ? "alert" : "status"}>{askNote.text}</p>}
    </>}
    {effectiveClassicViewMode === "waves" && <>
    <header className="tl-top">
      <strong>Timeline</strong>
      <span className="tl-build-pulse" data-active={gate.known && (building > 0 || working > 0)} data-link={!gate.known || undefined} role="status" aria-live="polite"
        aria-label={!gate.known ? gate.note : building > 0 ? `${building} ${building === 1 ? "agent" : "agents"} building or reviewing`
          : working > 0 ? `${working} ${working === 1 ? "lead or Buddy" : "leads and Buddies"} working, nothing building` : "Nothing building · lanes idle"}
        title={!gate.known ? gate.note : building > 0 ? "Agents building or reviewing" : working > 0 ? "Leads and Buddies are working; nothing is building" : "Nothing building · lanes idle"}>
        <i aria-hidden="true" /><strong>{!gate.known ? gate.note : agentsCopy(building, working)}</strong>
      </span>
      <div className="tl-lenses" role="group" aria-label="Timeline filters">
        {TIMELINE_LENSES.map(item => {
          const label = item === "needs" ? "Cards needing you" : item === "building" ? "Building cards" : item[0].toUpperCase() + item.slice(1);
          const rawCount = item === "all" ? model.cards.length : item === "issues" ? issueCount : model.cards.filter(card => timelineLensMatch(item, card)).length;
          const count = gate.known ? rawCount : "—";
          return <button type="button" key={item} className="tl-lens" data-lens={item} data-unknown={!gate.known || undefined} aria-pressed={lens === item}
            title={item === "needs" ? "Cards that need you. The rail's Needs you counts open decisions, so the two can differ." : undefined}
            onClick={() => setLens(current => current === item ? "all" : item)}><span>{label}</span><b>{count}</b></button>;
        })}
      </div>
      <span className="tl-links-label">Links</span>
      {viewToggle}
      <div className="tl-link-toggle" role="group" aria-label="Dependency links">
        {(["selected", "all"] as const).map(mode => <button type="button" key={mode} aria-pressed={links === mode}
          onClick={() => setLinks(mode)}>{mode === "selected" ? "Selected" : "All"}</button>)}
      </div>
    </header>

    {(scheduler.error || incompleteProposalsNote || previewHits.error || promiseError) && <div className="tl-notice" role="alert">
      {scheduler.error && <span>Promise progress could not refresh.</span>}{incompleteProposalsNote && <span>{incompleteProposalsNote}</span>}{previewHits.error && <span>Preview hits could not refresh.</span>}{promiseError && <span>{promiseError}</span>}
      <button type="button" onClick={retryAll}>{incompleteProposalsNote && !scheduler.error && !previewHits.error && !promiseError ? "Retry proposals" : "Retry"}</button>
    </div>}

    <div className="tl-work">
      <section className="tl-map" aria-label="Spaces and waves">
        <div className="tl-map-body" ref={bodyRef}>
          <DependencyOverlay bodyRef={bodyRef} cards={model.cards} selection={effectiveSelection} mode={links}
            revision={`${focus}:${lens}:${showComplete}:${overridesRef.current ? Object.keys(overrides).join(",") : ""}`} />
          <div className="tl-map-head">
            <div><span className="tl-grip" aria-hidden="true" /><b>Spaces</b><small>{gate.known ? model.spaces.length : "—"}</small></div>
            {TIMELINE_COLUMNS.map(column => <button type="button" key={column} className="tl-column-head" aria-pressed={focus === column}
              title="Stretch this column" onClick={() => setFocus(current => current === column ? "now" : column)}>
              <b>{column === "shipped" ? "Shipped" : column === "now" ? `Now${gate.known && model.waveNumber ? ` · Wave ${model.waveNumber}` : ""}` : column === "next" ? "Next" : "Later"}</b>
              <small>{gate.known ? model.cards.filter(card => card.wave === column).length : "—"}</small><span>{focus === column ? "◂▸" : "▸◂"}</span>
            </button>)}
          </div>
          <div className="tl-rows">
            {!model.cards.length && <p className="tl-empty">{!gate.known ? <UnknownNote text="Status unknown: cannot tell what is active, blocked or coming." /> : boardLive > 0 ? "No Promise cards yet. Active, blocked and coming work is on the Board view." : "No Promise cards in this project, and nothing is active, blocked or coming."}</p>}
            {open.map(space => renderRow(space))}
            {complete.length > 0 && <div className="tl-complete-band"><button type="button" aria-expanded={showComplete}
              onClick={() => setShowComplete(value => !value)}>{showComplete ? "▾" : "▸"} Complete · {complete.length} {complete.length === 1 ? "space" : "spaces"}</button><span /></div>}
            {showComplete && complete.map(space => renderRow(space, true))}
          </div>
        </div>
        <footer className="tl-map-foot"><span><i data-status="shipped" />Shipped</span><span><i data-status="review" />In review</span><span><i data-status="building" />Building</span><span><i data-status="blocked" />Blocked</span>
          <span className="tl-foot-hint">Drag a card to replan locally · click a wave to stretch it</span></footer>
      </section>

      <aside className="tl-inspector" aria-label="Timeline inspector">
        <header className="tl-inspector-head"><strong>{selectedCard ? selectedCard.title : selectedSpace ? selectedSpace.name : "Whole project"}</strong>
          <span>{selectedCard ? selectedCard.blocked ? gate.known ? "Blocked" : "Blocked · last known" : shownLabel(selectedCard, gate.known) : selectedSpace ? gate.known ? `${spaceCards.filter(card => card.wave === "shipped").length}/${spaceCards.length} shipped` : "Status unknown" : "Project"}</span>
          {effectiveSelection.kind !== "project" && <button type="button" aria-label="Clear Timeline selection" onClick={() => setSelection({ kind: "project" })}>×</button>}
        </header>
        <div className="tl-inspector-body">
          {selectedCard || selectedSpace ? <p className="tl-summary">{summary}</p> : <p className="tl-summary tl-project-summary" data-active={gate.known && building > 0}>
            <strong>{projectPulse}</strong><span>{projectDetails}</span>
          </p>}
          {selectedCard ? <>
            {/* The stamp the removed Promise track's open card carried (1c172cc86): only from a fresh, known feed. */}
            {selectedStamp && <StampRow stamp={selectedStamp} />}
            <div className="tl-card-location"><button type="button" onClick={() => selectSpace(selectedCard.spaceId)}>{selectedCard.spaceName}</button><span>{selectedCard.wave}</span><AvatarStack agents={selectedCard.agents} /></div>
            <Segments segments={selectedCard.segments} large />
            <FactTiles facts={[["Wave", selectedCard.wave], ["Progress", selectedCard.progress === null ? "—" : `${selectedCard.progress}%`],
              ["Spend", selectedCard.cost === null ? "—" : formatUsd(selectedCard.cost)], ["Tokens", selectedCard.tokens === null ? "—" : formatTokens(selectedCard.tokens)]]} />
            {selectedCard.hits.length > 0 && <section className="tl-related"><h3>Issues · {selectedCard.hits.length}</h3>{selectedCard.hits.map(hit => <p className="tl-issue" key={hit.id}>{hit.title}</p>)}</section>}
            <RelatedCards title="Waits on" cards={cardWaits} onSelect={id => setSelection({ kind: "card", id })} known={gate.known} empty={gate.known ? "Nothing. It can be built on its own." : <UnknownNote text="Status unknown: cannot tell what this involves" />} />
            <RelatedCards title="Unblocks" cards={cardOuts} onSelect={id => setSelection({ kind: "card", id })} known={gate.known} empty={gate.known ? "Nothing is waiting on this." : <UnknownNote text="Status unknown: cannot tell what this involves" />} />
          </> : selectedSpace ? <>
            <FactTiles facts={[["Cards", gate.known ? spaceCards.length : "—"], ["Shipped", gate.known ? spaceCards.filter(card => card.wave === "shipped").length : "—"],
              ["In flight", gate.known ? spaceCards.filter(card => ["building", "review"].includes(card.status)).length : "—"], ["Agents needing you", gate.known ? selectedSpace.needsCount : "—"]]} />
            <RelatedCards title="Waits on other spaces" cards={spaceWaits} onSelect={id => setSelection({ kind: "card", id })} known={gate.known} empty={gate.known ? "No cross-space prerequisites." : <UnknownNote text="Status unknown: cannot tell what this involves" />} />
            <RelatedCards title="Unblocks other spaces" cards={spaceOuts} onSelect={id => setSelection({ kind: "card", id })} known={gate.known} empty={gate.known ? "No other space is waiting on this one." : <UnknownNote text="Status unknown: cannot tell what this involves" />} />
          </> : <>
            <FactTiles facts={projectFacts} />
            <RelatedCards title="Holding up the most" cards={blockers.slice(0, 5)} onSelect={id => setSelection({ kind: "card", id })} known={gate.known} empty={gate.known ? "Nothing is blocked." : <UnknownNote text="Status unknown: cannot tell what is blocked" />} />
            {model.unassignedHits.length > 0 && <section className="tl-related"><h3>Project issues · {model.unassignedHits.length}</h3>{model.unassignedHits.map(hit => <p className="tl-issue" key={hit.id}>{hit.title}</p>)}</section>}
          </>}
        </div>
        {selectedCard && <div className="tl-inspector-actions">
          {selectedCard.slot.state === "proposed" && <button type="button" className="tl-primary" disabled={!canEdit}
            onClick={() => setApproval(selectedCard.slot as ProposedSlot)}>Approve Promise</button>}
          <button type="button" disabled={selectedCard.wave === "shipped" || selectedCard.wave === "now" || ["building", "review"].includes(selectedCard.status)}
            onClick={() => move(selectedCard, -1)}>◂ Pull earlier</button>
          <button type="button" disabled={selectedCard.wave === "shipped" || selectedCard.wave === "later" || ["building", "review"].includes(selectedCard.status)}
            onClick={() => move(selectedCard, 1)}>Push later ▸</button>
          <button type="button" onClick={() => openAgent("station:try")}>Open in Try</button>
        </div>}
        <section className="tl-ask" aria-label="Ask Overlord about Timeline">
          <div className="tl-quick"><img src={bustUrl("overlord")} alt="" width={20} height={20} />
            <button type="button" className="tl-primary" disabled={!overlord} title={overlord ? "Add this item to the Overlord chat draft" : "Overlord chat is not available"}
              onClick={askAboutSelection}>Ask about this</button></div>
          {askNote && <p role={askNote.error ? "alert" : "status"}>{askNote.text}</p>}
        </section>
      </aside>
    </div>

    </>}
    {toast && <div className="tl-toast" role="status" aria-live="polite"><div><span>{toast.text}</span><button type="button" onClick={() => {
      applyOverrides(toast.previous);
      setToast(null);
    }}>Undo</button></div><i /></div>}
    {approval && canEdit && <ApprovalDialog slot={approval} close={() => setApproval(null)} refresh={() => { pending.refresh(); scheduler.refresh(); }} />}
  </section>;
}
