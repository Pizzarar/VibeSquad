// Shared suite progress feed, exact selection matcher, quiet-only presentation projection, and formatters (idea-4491).
// Read-only owner feed: GET /__vibesquad/runner/suite-progress.
// Never mutates global stalledReason, agent timestamps, open-tool clocks, watch outcomes, frozen counters, or attention state.

import { useEffect, useRef, useSyncExternalStore } from "react";
import type { PaseoAgent } from "./agentTypes.ts";
import { stalledReason } from "./attentionItems.ts";
import { boringNeedsYouStall } from "./boringHeaderStrip.ts";
import type { FeatureRowTiming } from "./featureTimelineTiming.ts";
import type { WorkState } from "./quietFold.ts";
import type { DispatchAttempt, SchedulerWork } from "./shellV2Logic.ts";
import { listenTabReturn } from "./tabReturn.ts";

export const SUITE_PROGRESS_PATH = "/__vibesquad/runner/suite-progress";
export const SUITE_PROGRESS_POLL_MS = 5_000;
/** Existing FIFO heartbeat freshness window (120s). */
export const SUITE_QUEUE_FRESH_MS = 120_000;
/** Existing card quiet window (10m) for recorded reporter test events. */
export const SUITE_EVENT_FRESH_MS = 600_000;
/** Small future clock-skew tolerance when checking event freshness. */
const CLOCK_SKEW_MS = 5_000;

export type SuiteProgressPhase = "waiting" | "acquired" | "running" | "finished" | "stale";

export type SuiteProgressStaleReason =
  | "waiter-dead"
  | "waiter-expired"
  | "holder-dead"
  | "holder-stale"
  | "holder-died"
  | "pid-reused";

export type SuiteProgressResult = {
  tests: number | null;
  pass: number | null;
  fail: number | null;
  failingFileCount: number;
  exitCode: number | null;
  signal: string | null;
  incomplete: boolean;
  orphaned: boolean;
  died: boolean;
};

export type SuiteProgressItem = {
  /** Opaque reader key (/^[wr]_[0-9a-f]{16}$/). */
  key: string;
  phase: SuiteProgressPhase;
  agentId: string;
  team: string | null;
  lane: string | null;
  workId: string | null;
  archived: boolean;
  full: boolean | null;
  joinedAt?: number | null;
  beatAt?: number | null;
  position?: number | null;
  total?: number | null;
  startedAt?: number | null;
  lastEventAt?: number | null;
  filesSeen?: number | null;
  filesSeenIncomplete?: boolean;
  finishedAt?: number | null;
  result?: SuiteProgressResult | null;
  reason?: SuiteProgressStaleReason | null;
};

export type SuiteProgressSnapshot = {
  available: boolean;
  observedAt: number;
  unavailableReason?: string;
  queueTotal: number;
  items: SuiteProgressItem[];
};

export type SuiteProgressState = {
  /** True only when the most recent poll succeeded with `available: true`. */
  live: boolean;
  /** True once at least one poll has settled (success or failure). */
  loaded: boolean;
  /** True when the most recent poll failed or returned unavailable. */
  error: boolean;
  unavailableReason: string | null;
  observedAt: number | null;
  queueTotal: number;
  items: readonly SuiteProgressItem[];
};

const EMPTY_STATE: SuiteProgressState = {
  live: false,
  loaded: false,
  error: false,
  unavailableReason: null,
  observedAt: null,
  queueTotal: 0,
  items: [],
};

const KEY_RE = /^[wr]_[0-9a-f]{16}$/;
const PHASES = new Set<SuiteProgressPhase>(["waiting", "acquired", "running", "finished", "stale"]);
const STALE_REASONS = new Set<SuiteProgressStaleReason>([
  "waiter-dead",
  "waiter-expired",
  "holder-dead",
  "holder-stale",
  "holder-died",
  "pid-reused",
]);
const CLOSED_ATTEMPT_OUTCOMES = new Set(["superseded", "cancelled", "canceled", "archived", "retired"]);

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const norm = (v: unknown): string => clean(v).toLowerCase();
const finiteNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

function parseEpochMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && v.trim()) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function parseResult(raw: unknown): SuiteProgressResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    tests: finiteNum(r.tests),
    pass: finiteNum(r.pass),
    fail: finiteNum(r.fail),
    failingFileCount: nonNegInt(r.failingFileCount) ?? 0,
    exitCode: finiteNum(r.exitCode),
    signal: typeof r.signal === "string" && r.signal.trim() ? r.signal.trim() : null,
    incomplete: r.incomplete === true,
    orphaned: r.orphaned === true,
    died: r.died === true,
  };
}

/** Validate and allowlist a server snapshot payload before storing it in client state. */
export function parseSuiteProgressSnapshot(raw: unknown): SuiteProgressSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.available !== "boolean") return null;
  const observedAt = finiteNum(obj.observedAt) ?? Date.now();
  if (!obj.available) {
    return {
      available: false,
      observedAt,
      unavailableReason: typeof obj.unavailableReason === "string" ? obj.unavailableReason : "source-unavailable",
      queueTotal: 0,
      items: [],
    };
  }
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items: SuiteProgressItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const it = entry as Record<string, unknown>;
    if (typeof it.key !== "string" || !KEY_RE.test(it.key)) continue;
    if (typeof it.phase !== "string" || !PHASES.has(it.phase as SuiteProgressPhase)) continue;
    const agentId = clean(it.agentId);
    if (!agentId) continue;
    const phase = it.phase as SuiteProgressPhase;
    const archived = it.archived === true;
    // Active jobs attributed solely to archived roster records are never shown.
    if (archived && (phase === "waiting" || phase === "acquired" || phase === "running")) continue;
    const base: SuiteProgressItem = {
      key: it.key,
      phase,
      agentId,
      team: norm(it.team) || null,
      lane: norm(it.lane) || null,
      workId: clean(it.workId) || null,
      archived,
      full: typeof it.full === "boolean" ? it.full : null,
    };
    if (phase === "waiting") {
      items.push({
        ...base,
        joinedAt: finiteNum(it.joinedAt),
        beatAt: finiteNum(it.beatAt),
        position: posInt(it.position),
        total: posInt(it.total),
      });
    } else if (phase === "acquired") {
      items.push({
        ...base,
        startedAt: finiteNum(it.startedAt),
      });
    } else if (phase === "running") {
      const filesSeenIncomplete = it.filesSeenIncomplete === true;
      items.push({
        ...base,
        startedAt: finiteNum(it.startedAt),
        lastEventAt: finiteNum(it.lastEventAt),
        filesSeen: filesSeenIncomplete ? null : nonNegInt(it.filesSeen),
        filesSeenIncomplete,
      });
    } else if (phase === "finished") {
      items.push({
        ...base,
        startedAt: finiteNum(it.startedAt),
        finishedAt: finiteNum(it.finishedAt),
        result: parseResult(it.result),
      });
    } else {
      const reason = typeof it.reason === "string" && STALE_REASONS.has(it.reason as SuiteProgressStaleReason)
        ? (it.reason as SuiteProgressStaleReason)
        : null;
      items.push({
        ...base,
        reason,
        joinedAt: finiteNum(it.joinedAt),
        beatAt: finiteNum(it.beatAt),
        startedAt: finiteNum(it.startedAt),
        lastEventAt: finiteNum(it.lastEventAt),
        finishedAt: finiteNum(it.finishedAt),
        result: parseResult(it.result),
      });
    }
  }
  return {
    available: true,
    observedAt,
    queueTotal: nonNegInt(obj.queueTotal) ?? 0,
    items,
  };
}

// ─── Shared owner-only polling store ──────────────────────────────────────────

let storeState: SuiteProgressState = EMPTY_STATE;
const listeners = new Set<() => void>();
let pollTimer: number | null = null;
let stopTabReturn: (() => void) | null = null;
let activeController: AbortController | null = null;
let requestSeq = 0;
let lastAcceptedSeq = 0;
let scopeToken = 0;

function emit() {
  for (const listener of [...listeners]) listener();
}

function setState(next: SuiteProgressState) {
  storeState = next;
  emit();
}

function abortInFlight() {
  if (activeController) {
    activeController.abort();
    activeController = null;
  }
}

export async function refreshSuiteProgress(): Promise<void> {
  if (typeof fetch !== "function") return;
  abortInFlight();
  const seq = ++requestSeq;
  const token = scopeToken;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  activeController = controller;
  const isCurrent = () =>
    seq === requestSeq &&
    seq >= lastAcceptedSeq &&
    token === scopeToken &&
    !controller?.signal.aborted;
  try {
    const res = await fetch(SUITE_PROGRESS_PATH, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!isCurrent()) return;
    if (!res.ok) {
      let reason: string | null = res.status === 403 ? "owner-only" : "source-unavailable";
      try {
        const body = (await res.json()) as { unavailableReason?: unknown };
        if (!isCurrent()) return;
        if (typeof body?.unavailableReason === "string" && body.unavailableReason.trim()) {
          reason = body.unavailableReason.trim();
        }
      } catch {
        // Ignore malformed or aborted error bodies; ownership is re-checked below before publishing.
      }
      if (!isCurrent()) return;
      lastAcceptedSeq = seq;
      setState({
        ...storeState,
        live: false,
        loaded: true,
        error: true,
        unavailableReason: reason,
      });
      return;
    }
    const parsed = parseSuiteProgressSnapshot(await res.json());
    if (!isCurrent()) return;
    if (!parsed) {
      lastAcceptedSeq = seq;
      setState({
        ...storeState,
        live: false,
        loaded: true,
        error: true,
        unavailableReason: "invalid-response",
      });
      return;
    }
    if (!parsed.available) {
      lastAcceptedSeq = seq;
      setState({
        ...storeState,
        live: false,
        loaded: true,
        error: true,
        unavailableReason: parsed.unavailableReason ?? "source-unavailable",
      });
      return;
    }
    // Reject out-of-order snapshots whose observation time regresses behind an already-accepted live snapshot.
    if (storeState.live && storeState.observedAt !== null && parsed.observedAt < storeState.observedAt) {
      return;
    }
    lastAcceptedSeq = seq;
    setState({
      live: true,
      loaded: true,
      error: false,
      unavailableReason: null,
      observedAt: parsed.observedAt,
      queueTotal: parsed.queueTotal,
      items: parsed.items,
    });
  } catch (err) {
    if (!isCurrent() || (err instanceof Error && err.name === "AbortError")) return;
    lastAcceptedSeq = seq;
    setState({
      ...storeState,
      live: false,
      loaded: true,
      error: true,
      unavailableReason: "network-error",
    });
  } finally {
    if (controller && activeController === controller) activeController = null;
  }
}

function startPolling() {
  if (typeof window === "undefined") return;
  if (pollTimer === null) {
    void refreshSuiteProgress();
    pollTimer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void refreshSuiteProgress();
    }, SUITE_PROGRESS_POLL_MS);
  }
  if (!stopTabReturn) {
    stopTabReturn = listenTabReturn(() => {
      if (listeners.size > 0) void refreshSuiteProgress();
    });
  }
}

function stopPolling() {
  scopeToken += 1;
  abortInFlight();
  if (pollTimer !== null && typeof window !== "undefined") {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  if (stopTabReturn) {
    stopTabReturn();
    stopTabReturn = null;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) startPolling();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopPolling();
  };
}

const getSnapshot = (): SuiteProgressState => storeState;
const getServerSnapshot = (): SuiteProgressState => EMPTY_STATE;

/**
 * Subscribe to the shared owner-only suite-progress feed.
 * Polls at most once per 5s across all visible consumers; aborts late replies on project switches and unmount.
 */
export function useSuiteProgress(options: { enabled?: boolean; projectId?: string | null } = {}): SuiteProgressState {
  const enabled = options.enabled !== false;
  const projectKey = norm(options.projectId);
  const prevProjectRef = useRef<string | null>(null);
  const state = useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getSnapshot : getServerSnapshot,
    getServerSnapshot,
  );
  useEffect(() => {
    if (!enabled) {
      prevProjectRef.current = null;
      return;
    }
    if (prevProjectRef.current !== null && projectKey && prevProjectRef.current !== projectKey) {
      scopeToken += 1;
      abortInFlight();
      void refreshSuiteProgress();
    }
    if (projectKey) prevProjectRef.current = projectKey;
  }, [enabled, projectKey]);
  return state;
}

const noopSubscribe = () => () => {};

/** Read helper for unit tests only. */
export function __getSuiteProgressStateForTest(): SuiteProgressState {
  return storeState;
}

/** Reset helper for unit tests only. */
export function __resetSuiteProgressStoreForTest() {
  stopPolling();
  storeState = EMPTY_STATE;
  requestSeq = 0;
  lastAcceptedSeq = 0;
  scopeToken = 0;
}

// ─── Selectors & Exact Card Matching ──────────────────────────────────────────

/** Verified suite items belonging strictly to the given canonical project (for Agent Traffic). */
export function selectProjectSuiteProgress(
  items: readonly SuiteProgressItem[],
  projectId: string | null | undefined,
): SuiteProgressItem[] {
  const key = norm(projectId);
  if (!key) return [];
  return items.filter(item => {
    if (norm(item.team) !== key) return false;
    if (item.archived && (item.phase === "waiting" || item.phase === "acquired" || item.phase === "running")) return false;
    return true;
  });
}

export type SuiteMatchInput = {
  items: readonly SuiteProgressItem[];
  projectId: string | null | undefined;
  rowKey: string | null;
  rowWorkIds: readonly string[];
  rowAgentIds: readonly string[];
  /** Picked piece's recorded unit id (used to narrow multi-piece selections). */
  pieceUnit?: string | null;
  /** True when the selected row holds multiple pieces or a piece was chosen from a multi-piece selection. */
  multiPiece?: boolean;
  work: readonly SchedulerWork[];
  agents: readonly PaseoAgent[];
};

export type MatchedSuiteProgress = {
  item: SuiteProgressItem;
  workId: string;
  agentId: string;
  rowKey: string;
};

function currentAttemptFor(attempts: readonly DispatchAttempt[] | undefined): DispatchAttempt | null {
  if (!Array.isArray(attempts) || attempts.length === 0) return null;
  let best: DispatchAttempt | null = null;
  let bestTs = -Infinity;
  for (const att of attempts) {
    if (!att || typeof att !== "object") continue;
    const ts = parseEpochMs(att.ts);
    if (ts !== null) {
      if (best === null || ts >= bestTs) {
        best = att;
        bestTs = ts;
      }
    } else if (best === null || bestTs === -Infinity) {
      best = att;
    }
  }
  return best;
}

function workMatchesPieceUnit(
  workItem: SchedulerWork,
  unitKey: string,
  rowAgentIds: ReadonlySet<string>,
  rosterById: ReadonlyMap<string, PaseoAgent>,
): boolean {
  if (!unitKey) return true;
  if (norm(workItem.workId) === unitKey) return true;
  const rawUnit = norm((workItem as SchedulerWork & { unit?: unknown }).unit);
  if (rawUnit && rawUnit === unitKey) return true;
  const rawWorktree = norm((workItem as SchedulerWork & { worktree?: unknown }).worktree);
  if (rawWorktree && rawWorktree === unitKey) return true;
  const attempts = workItem.dispatch?.attempts ?? [];
  const cur = currentAttemptFor(attempts);
  for (const id of rowAgentIds) {
    const a = rosterById.get(id);
    if (!a) continue;
    const lbl = a.labels ?? {};
    const agentUnit = norm(lbl.unit);
    const agentWorktree = norm(lbl.worktree);
    const agentBranch = norm(lbl.branch);
    const matchesUnit = agentUnit === unitKey || agentWorktree === unitKey || agentBranch === unitKey;
    if (!matchesUnit) continue;
    if (norm(lbl["vs.work-id"]) === norm(workItem.workId)) return true;
    if (cur && clean(cur.agentId) === id) return true;
  }
  return false;
}

function suitePredatesFloor(item: SuiteProgressItem, floorMs: number | null): boolean {
  if (floorMs === null) return false;
  const joined = finiteNum(item.joinedAt);
  const started = finiteNum(item.startedAt);
  if (joined !== null && joined < floorMs) return true;
  if (started !== null && started < floorMs) return true;
  return false;
}

/**
 * Match at most ONE verified suite item to the exact selected work item / current attempt.
 * Suppresses readout (returns null) on missing, conflicting, historical/superseded, cross-project,
 * or ambiguous evidence (including multiple eligible waits). Never matches by title or lane alone.
 */
export function matchSuiteProgressForSelection(input: SuiteMatchInput): MatchedSuiteProgress | null {
  const projectKey = norm(input.projectId);
  const rowKey = clean(input.rowKey);
  if (!projectKey || !rowKey) return null;

  const allowedWorkIds = new Set(input.rowWorkIds.map(norm).filter(Boolean));
  if (allowedWorkIds.size === 0) return null;

  const rowAgentIds = new Set(input.rowAgentIds.map(clean).filter(Boolean));
  const unitKey = norm(input.pieceUnit);
  if (input.multiPiece && rowAgentIds.size === 0 && !unitKey) return null;

  const rosterById = new Map<string, PaseoAgent>();
  for (const a of input.agents) {
    const id = clean(a?.id);
    if (id) rosterById.set(id, a);
  }

  let candidateWork = input.work.filter(
    w => norm(w.project) === projectKey && allowedWorkIds.has(norm(w.workId)),
  );
  if (input.multiPiece && unitKey) {
    candidateWork = candidateWork.filter(w => workMatchesPieceUnit(w, unitKey, rowAgentIds, rosterById));
  }
  if (candidateWork.length === 0) return null;

  const matchedItems = new Map<string, SuiteProgressItem>();
  const matchedWorkIds = new Set<string>();
  const matchedByItemKey = new Map<string, string>();

  for (const item of input.items) {
    if (norm(item.team) !== projectKey) continue;
    const isActive = item.phase === "waiting" || item.phase === "acquired" || item.phase === "running";
    if (item.archived && isActive) continue;
    if (rowAgentIds.size > 0 && !rowAgentIds.has(item.agentId)) continue;
    if (input.multiPiece && rowAgentIds.size === 0) continue;

    const rosterAgent = rosterById.get(item.agentId);
    if (rosterAgent) {
      const agentTeam = norm(rosterAgent.labels?.team);
      if (agentTeam && agentTeam !== projectKey) continue;
      if (input.multiPiece && unitKey) {
        const agentUnit = norm(rosterAgent.labels?.unit) || norm(rosterAgent.labels?.worktree) || norm(rosterAgent.labels?.branch);
        if (agentUnit && agentUnit !== unitKey) continue;
      }
      const agentArchived = Boolean((rosterAgent as PaseoAgent & { archived?: boolean; archivedAt?: string | null }).archived || (rosterAgent as PaseoAgent & { archivedAt?: string | null }).archivedAt);
      if (agentArchived && isActive) continue;
    }

    const apiWorkId = norm(item.workId);
    const rosterWorkId = rosterAgent ? norm(rosterAgent.labels?.["vs.work-id"]) : "";
    // Reject if the API's roster snapshot workId disagrees with the live roster work-id label.
    if (rosterAgent && apiWorkId && rosterWorkId && apiWorkId !== rosterWorkId) continue;
    const labelWorkId = rosterAgent ? rosterWorkId : apiWorkId;

    for (const workItem of candidateWork) {
      const wid = norm(workItem.workId);
      const attempts = workItem.dispatch?.attempts ?? [];
      const curAttempt = currentAttemptFor(attempts);
      const curAttemptAgent = clean(curAttempt?.agentId);
      const agentAttempts = attempts.filter(att => clean(att?.agentId) === item.agentId);

      const hasCurrentDispatch = !!curAttempt && curAttemptAgent === item.agentId;
      const hasOtherCurrentDispatch = !!curAttempt && !!curAttemptAgent && curAttemptAgent !== item.agentId;
      const hasHistoricalAttempt = !hasCurrentDispatch && agentAttempts.length > 0;
      const hasExactLabel = !!labelWorkId && labelWorkId === wid;
      const hasConflictingLabel = !!labelWorkId && labelWorkId !== wid;

      if (hasConflictingLabel) continue;
      if (hasOtherCurrentDispatch) continue;
      if (hasHistoricalAttempt) continue;
      if (!hasCurrentDispatch && !hasExactLabel) continue;
      if (isActive && curAttempt && hasCurrentDispatch && CLOSED_ATTEMPT_OUTCOMES.has(norm(curAttempt.outcome))) {
        continue;
      }

      const attemptTs = hasCurrentDispatch ? parseEpochMs(curAttempt?.ts) : null;
      const assignmentTs = rosterAgent
        ? (parseEpochMs(rosterAgent.labels?.["vs.assigned-at"]) ?? parseEpochMs(rosterAgent.createdAt))
        : null;
      if (suitePredatesFloor(item, attemptTs)) continue;
      if (suitePredatesFloor(item, assignmentTs)) continue;

      matchedItems.set(item.key, item);
      matchedWorkIds.add(workItem.workId);
      matchedByItemKey.set(item.key, workItem.workId);
    }
  }

  if (matchedItems.size !== 1 || matchedWorkIds.size !== 1) return null;
  const [item] = matchedItems.values();
  const workId = matchedByItemKey.get(item.key)!;
  return { item, workId, agentId: item.agentId, rowKey };
}

// ─── Quiet-only Presentation Projection ───────────────────────────────────────

/** True only for a live feed's fresh waiting beat (120s) or fresh running reporter event (10m). */
export function isFreshSuiteEvidence(
  item: SuiteProgressItem | null | undefined,
  now: number,
  feedLive: boolean,
): boolean {
  if (!item || !feedLive || item.archived) return false;
  if (item.phase === "waiting") {
    return (
      typeof item.beatAt === "number" &&
      Number.isFinite(item.beatAt) &&
      item.beatAt <= now + CLOCK_SKEW_MS &&
      now - item.beatAt <= SUITE_QUEUE_FRESH_MS
    );
  }
  if (item.phase === "running") {
    return (
      typeof item.lastEventAt === "number" &&
      Number.isFinite(item.lastEventAt) &&
      item.lastEventAt <= now + CLOCK_SKEW_MS &&
      now - item.lastEventAt <= SUITE_EVENT_FRESH_MS
    );
  }
  return false;
}

/** True only when an agent is flagged by the 10m no-update quiet branch (never tool-ceiling, error, or permission). */
export function isQuietOnlyStall(agent: PaseoAgent | undefined, now: number): boolean {
  if (!agent) return false;
  if (agent.status !== "running") return false;
  if (agent.pendingPermissions?.length) return false;
  const updated = Date.parse(agent.updatedAt ?? "");
  const idleSeconds = Number.isNaN(updated) ? 0 : Math.max(0, Math.floor((now - updated) / 1000));
  const openToolSince = (agent as PaseoAgent & { openToolSince?: number | null }).openToolSince;
  const openToolTimeoutMs = (agent as PaseoAgent & { openToolTimeoutMs?: number | null }).openToolTimeoutMs;
  const toolRunningSeconds =
    openToolSince != null && Number.isFinite(openToolSince)
      ? Math.max(0, Math.floor((now - openToolSince) / 1000))
      : null;
  const toolCeilingSeconds =
    openToolTimeoutMs != null && Number.isFinite(openToolTimeoutMs) && openToolTimeoutMs > 0
      ? openToolTimeoutMs / 1000
      : null;
  const stall = boringNeedsYouStall({
    status: agent.status,
    hasPendingPermission: false,
    idleSeconds,
    toolRunningSeconds,
    toolCeilingSeconds,
  });
  return stall?.kind === "quiet";
}

function isLiveRosterAgent(agent: PaseoAgent | undefined): boolean {
  if (!agent) return false;
  const rec = agent as PaseoAgent & { archived?: boolean; archivedAt?: string | null };
  if (rec.archived || rec.archivedAt) return false;
  return agent.status === "running" || agent.status === "initializing";
}

export type ProjectedTimingResult = {
  timing: FeatureRowTiming | undefined;
  /** True when the matched agent's quiet-only stall contribution was cleared for this presentation copy. */
  clearedQuietBadge: boolean;
  /** True when the row's own frozenMs cleared because no remaining real frozen cause exists. */
  clearedQuietFrozen: boolean;
};

const BLOCKED_WORK_STATES = new Set(["blocked", "parked", "held", "failed", "error", "errored"]);

function applyClearedQuietAgents(input: {
  timing: FeatureRowTiming;
  row: { state: WorkState; stopped?: boolean };
  clearedAgentIds: ReadonlySet<string>;
  agentsById: ReadonlyMap<string, PaseoAgent>;
  now: number;
  keepRowFrozen?: boolean;
}): ProjectedTimingResult {
  const { timing, row, clearedAgentIds, agentsById, now, keepRowFrozen = false } = input;
  if (clearedAgentIds.size === 0) {
    return { timing, clearedQuietBadge: false, clearedQuietFrozen: false };
  }

  let clearedQuietBadge = false;
  const projectedBadges = timing.agentBadges.map(badge => {
    if (clearedAgentIds.has(badge.id) && badge.frozen) {
      clearedQuietBadge = true;
      return { ...badge, frozen: false };
    }
    return badge;
  });

  const liveWorkers = projectedBadges.filter(b => {
    if (b.role !== "worker" && b.role !== "reviewer") return false;
    return isLiveRosterAgent(agentsById.get(b.id));
  });
  const remainingWorkers = liveWorkers.filter(b => !clearedAgentIds.has(b.id));
  const allRemainingStalled = remainingWorkers.length > 0 && remainingWorkers.every(b => {
    const a = agentsById.get(b.id);
    return a ? stalledReason(a, now) !== null : b.frozen;
  });

  const hasRealRowError = row.state === "errored" || row.stopped === true;
  const stillFrozen = !timing.neverStarted && !timing.askOpen && (hasRealRowError || keepRowFrozen || allRemainingStalled);
  const clearedQuietFrozen = timing.frozenMs !== null && !stillFrozen;

  if (!clearedQuietBadge && !clearedQuietFrozen) {
    return { timing, clearedQuietBadge: false, clearedQuietFrozen: false };
  }

  const plainReason =
    clearedQuietFrozen && timing.plainReason && /^Stalled:\s*no update/i.test(timing.plainReason)
      ? undefined
      : timing.plainReason;

  return {
    timing: {
      ...timing,
      frozenMs: stillFrozen ? timing.frozenMs : null,
      agentBadges: projectedBadges,
      ...(plainReason !== timing.plainReason ? { plainReason } : {}),
    },
    clearedQuietBadge,
    clearedQuietFrozen,
  };
}

/**
 * Derive a presentation-only copy of a single row's FeatureRowTiming that removes ONLY the matched agent's
 * quiet-only stall contribution while a live feed carries a fresh queue beat (120s) or reporter event (10m).
 * Leaves the original timing object, sibling badges, tool-ceiling stalls, real errors, holds, and asks intact.
 */
export function projectTimingForSuiteMatch(input: {
  timing: FeatureRowTiming | undefined;
  row: { state: WorkState; stopped?: boolean } | null;
  matched: MatchedSuiteProgress | null;
  agentsById: ReadonlyMap<string, PaseoAgent>;
  now: number;
  feedLive: boolean;
}): ProjectedTimingResult {
  const { timing, row, matched, agentsById, now, feedLive } = input;
  if (!timing || !row || !matched) {
    return { timing, clearedQuietBadge: false, clearedQuietFrozen: false };
  }
  if (!isFreshSuiteEvidence(matched.item, now, feedLive)) {
    return { timing, clearedQuietBadge: false, clearedQuietFrozen: false };
  }
  const matchedAgent = agentsById.get(matched.agentId);
  if (!isQuietOnlyStall(matchedAgent, now)) {
    return { timing, clearedQuietBadge: false, clearedQuietFrozen: false };
  }
  return applyClearedQuietAgents({
    timing,
    row,
    clearedAgentIds: new Set([matched.agentId]),
    agentsById,
    now,
  });
}

export type SuiteProjectionPiece = {
  key: string;
  rowKey: string | null;
  state: string;
  agentIds: readonly string[];
  unit?: string | null;
  hold?: boolean;
  hasActionableItems?: boolean;
};

export type SuiteProjectionRow = {
  key: string;
  workIds?: readonly string[];
  state: WorkState;
  stopped?: boolean;
  errors?: readonly { id: string }[];
};

export type SuiteRowsProjectionResult = {
  rows: Record<string, FeatureRowTiming>;
  clearedFrozenRowKeys: Set<string>;
  changed: boolean;
};

/**
 * Apply matching fresh suite evidence to every unambiguously linked frozen piece across timeline rows BEFORE grouping.
 * Never mutates input timing rows and never clears unrelated, ambiguous, stale, held, blocked, parked, auth/permission,
 * tool-ceiling, or hard-error pieces or sibling agents.
 */
export function projectRowsForSuiteProgress(input: {
  timingRows: Record<string, FeatureRowTiming>;
  featureRows: readonly SuiteProjectionRow[];
  piecesByRow: ReadonlyMap<string, readonly SuiteProjectionPiece[]>;
  suiteItems: readonly SuiteProgressItem[];
  projectId: string | null | undefined;
  work: readonly SchedulerWork[];
  agents: readonly PaseoAgent[];
  agentsById: ReadonlyMap<string, PaseoAgent>;
  now: number;
  feedLive: boolean;
}): SuiteRowsProjectionResult {
  const { timingRows, featureRows, piecesByRow, suiteItems, projectId, work, agents, agentsById, now, feedLive } = input;
  const clearedFrozenRowKeys = new Set<string>();
  if (!projectId || !feedLive || suiteItems.length === 0) {
    return { rows: timingRows, clearedFrozenRowKeys, changed: false };
  }

  const workById = new Map<string, SchedulerWork>();
  for (const w of work) {
    const wid = norm(w?.workId);
    if (wid) workById.set(wid, w);
  }

  let nextRows: Record<string, FeatureRowTiming> | null = null;

  for (const row of featureRows) {
    const rowTiming = timingRows[row.key];
    if (!rowTiming) continue;
    const rowPieces = piecesByRow.get(row.key);
    if (!rowPieces || rowPieces.length === 0) continue;

    const multiPiece = rowPieces.length > 1;
    const rowWorkIds = row.workIds ?? (row.key.startsWith("work:") ? [row.key.slice(5)] : []);
    const rowErrorAgentIds = new Set((row.errors ?? []).map(e => clean(e?.id)).filter(Boolean));
    const agentPieceCount = new Map<string, number>();
    if (multiPiece) {
      for (const piece of rowPieces) {
        for (const rawId of new Set(piece.agentIds.map(clean).filter(Boolean))) {
          agentPieceCount.set(rawId, (agentPieceCount.get(rawId) ?? 0) + 1);
        }
      }
    }

    const clearedAgentIds = new Set<string>();
    const clearedPieceKeys = new Set<string>();

    for (const piece of rowPieces) {
      if (piece.state !== "frozen" || piece.hold || piece.hasActionableItems) continue;
      const matched = matchSuiteProgressForSelection({
        items: suiteItems,
        projectId,
        rowKey: row.key,
        rowWorkIds,
        rowAgentIds: piece.agentIds,
        pieceUnit: piece.unit ?? null,
        multiPiece,
        work,
        agents,
      });
      if (!matched) continue;
      if (!isFreshSuiteEvidence(matched.item, now, feedLive)) continue;
      const matchedWork = workById.get(norm(matched.workId));
      if (matchedWork && BLOCKED_WORK_STATES.has(norm(matchedWork.state))) continue;
      if (rowErrorAgentIds.has(matched.agentId)) continue;
      if (multiPiece && (agentPieceCount.get(matched.agentId) ?? 0) > 1) continue;
      if (!isQuietOnlyStall(agentsById.get(matched.agentId), now)) continue;

      clearedAgentIds.add(matched.agentId);
      const otherStalledOnPiece = piece.agentIds.some(rawId => {
        const id = clean(rawId);
        if (!id || id === matched.agentId) return false;
        if (rowErrorAgentIds.has(id)) return true;
        const a = agentsById.get(id);
        return a ? stalledReason(a, now) !== null : false;
      });
      if (!otherStalledOnPiece) clearedPieceKeys.add(piece.key);
    }

    if (clearedAgentIds.size === 0) continue;

    const keepRowFrozen = multiPiece && rowPieces.some(p => p.state === "frozen" && !clearedPieceKeys.has(p.key));
    const projected = applyClearedQuietAgents({
      timing: rowTiming,
      row,
      clearedAgentIds,
      agentsById,
      now,
      keepRowFrozen,
    });
    if ((projected.clearedQuietBadge || projected.clearedQuietFrozen) && projected.timing) {
      if (!nextRows) nextRows = { ...timingRows };
      nextRows[row.key] = projected.timing;
      if (projected.clearedQuietFrozen) clearedFrozenRowKeys.add(row.key);
    }
  }

  return {
    rows: nextRows ?? timingRows,
    clearedFrozenRowKeys,
    changed: nextRows !== null,
  };
}

// ─── Formatting (Real Source Timestamps Only) ─────────────────────────────────

export function formatSuiteAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

function ageSince(ts: number | null | undefined, now: number): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  return formatSuiteAge(Math.max(0, (now - ts) / 1000));
}

function durationBetween(start: number | null | undefined, end: number | null | undefined): string | null {
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) return null;
  if (typeof end !== "number" || !Number.isFinite(end) || end < start) return null;
  return formatSuiteAge((end - start) / 1000);
}

export type SuiteProgressDisplay = {
  /** Announced on lifecycle changes only (put inside role="status"). Never includes ticking elapsed seconds. */
  headline: string;
  /** Live-ticking relative fields (kept outside role="status" so ticks are never announced). */
  meta: string[];
  tone: "ok" | "waiting" | "stale" | "error" | "done";
};

function staleHeadline(reason: SuiteProgressStaleReason | null | undefined): string {
  switch (reason) {
    case "holder-died":
      return "Suite holder exited before recording a result";
    case "holder-dead":
      return "Suite holder stopped before recording a result";
    case "holder-stale":
      return "Suite slot expired";
    case "pid-reused":
      return "Suite holder changed before recording a result";
    case "waiter-dead":
      return "Suite wait stopped";
    case "waiter-expired":
      return "Suite wait expired";
    default:
      return "Suite status stale";
  }
}

function finishedSummary(item: SuiteProgressItem): { headline: string; tone: SuiteProgressDisplay["tone"] } {
  const r = item.result;
  if (!r) return { headline: "Suite finished", tone: "done" };
  if (r.died) return { headline: "Suite holder exited before recording a result", tone: "stale" };
  if (r.orphaned) return { headline: "Suite run ended before recording a result", tone: "stale" };
  const failed = (r.fail !== null && r.fail > 0) || r.failingFileCount > 0 || (r.exitCode !== null && r.exitCode !== 0) || !!r.signal;
  if (r.incomplete) {
    return { headline: failed ? "Suite failed (incomplete)" : "Suite finished (incomplete)", tone: failed ? "error" : "stale" };
  }
  if (failed) {
    const detail = r.fail !== null && r.fail > 0 ? ` · ${r.fail} failed` : r.failingFileCount > 0 ? ` · ${r.failingFileCount} failing ${r.failingFileCount === 1 ? "file" : "files"}` : "";
    return { headline: `Suite failed${detail}`, tone: "error" };
  }
  const passDetail = r.pass !== null && r.pass > 0 ? ` · ${r.pass} passed` : "";
  return { headline: `Suite finished${passDetail}`, tone: "done" };
}

/** Build owner-facing copy from real source timestamps only; never fabricates counts, totals, or ETAs. */
export function formatSuiteProgress(
  item: SuiteProgressItem,
  now: number,
  options: { lastKnown?: boolean } = {},
): SuiteProgressDisplay {
  const prefix = options.lastKnown ? "Last known · " : "";
  if (item.phase === "waiting") {
    const pos =
      item.position !== null && item.position !== undefined && item.total !== null && item.total !== undefined
        ? ` · #${item.position} of ${item.total}`
        : "";
    const meta: string[] = [];
    const elapsed = ageSince(item.joinedAt, now);
    if (elapsed) meta.push(`${elapsed} elapsed`);
    const beat = ageSince(item.beatAt, now);
    meta.push(`Queue heartbeat ${beat ? `${beat} ago` : "unavailable"}`);
    return { headline: `${prefix}Waiting for suite slot${pos}`, meta, tone: "waiting" };
  }
  if (item.phase === "acquired") {
    const meta: string[] = [];
    const elapsed = ageSince(item.startedAt, now);
    if (elapsed) meta.push(`${elapsed} elapsed`);
    return { headline: `${prefix}Suite slot acquired`, meta, tone: "ok" };
  }
  if (item.phase === "running") {
    const filesPart =
      !item.filesSeenIncomplete && typeof item.filesSeen === "number" && Number.isInteger(item.filesSeen) && item.filesSeen >= 0
        ? ` · ${item.filesSeen} ${item.filesSeen === 1 ? "file" : "files"} seen`
        : "";
    const meta: string[] = [];
    const elapsed = ageSince(item.startedAt, now);
    if (elapsed) meta.push(`${elapsed} elapsed`);
    const eventAge = ageSince(item.lastEventAt, now);
    meta.push(`Last test event ${eventAge ? `${eventAge} ago` : "unavailable"}`);
    return { headline: `${prefix}Running suite${filesPart}`, meta, tone: "ok" };
  }
  if (item.phase === "finished") {
    const { headline, tone } = finishedSummary(item);
    const meta: string[] = [];
    const total = durationBetween(item.startedAt, item.finishedAt);
    if (total) meta.push(`${total} elapsed`);
    const ago = ageSince(item.finishedAt, now);
    if (ago) meta.push(`Finished ${ago} ago`);
    return { headline: `${prefix}${headline}`, meta, tone };
  }
  const meta: string[] = [];
  const total = durationBetween(item.startedAt, item.finishedAt);
  if (total) meta.push(`${total} elapsed`);
  const eventAge = ageSince(item.lastEventAt, now);
  if (eventAge) {
    meta.push(`Last test event ${eventAge} ago`);
  } else {
    const beatAge = ageSince(item.beatAt, now);
    if (beatAge) meta.push(`Queue heartbeat ${beatAge} ago`);
  }
  return { headline: `${prefix}${staleHeadline(item.reason)}`, meta, tone: "stale" };
}
