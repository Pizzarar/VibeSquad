// Pure data model for the Floor history split Explore (idea-4760).
// Zero React/DOM dependencies so node tests can import it directly.
//
// Core rules (Hub round 2):
// - Evidence-based Live split (never visual tone/color).
// - Distinct current outcomes counted separately from All.
// - Genuine blockers attach beside affected work once (no contradictory moving/stalled cards).
// - Owner asks are distinguished from lead-handled failures; held is distinct from failed.
// - Searchable History holds ONLY confirmed finished outcomes with zero open/held/mixed/unknown parts.
// - Built awaiting verification, mixed/held/unknown groups, unlabeled tasks, and unplaced promises stay findable.
// - History restore is local-only (zero archive writes).
// - Plain outcome names from reliable metadata, neutral fallback if unknown, technical IDs kept in detail.

import {
  formatLastActiveLabel,
  indexFloorTilesForStaleCheck,
  isComingRowStaleOnFinishedTiles,
  isTerminalDeadTaskState,
  type FloorMapTile,
  type FloorModel,
  type FloorMovingCard,
  type FloorNextBucket,
  type FloorNextItem,
  type FloorUnblockItem,
} from "./floorLogic.ts";
import { formatDurationShort, startOfTodayEtMs } from "./featureTimelineTiming.ts";
import type { AgentPermissionRequest, PaseoAgent } from "./agentTypes.ts";
import type { FeaturePiece } from "./featureGroups.ts";
import type { ActionableItem } from "./featureTimelineLogic.ts";
import { isHiddenLane, type TeamView } from "./teams.ts";
import type { TimelinePromise } from "./timelinePromiseLogic.ts";

/** Idle/stopped threshold after which non-moving Now items with no running worker fold into Stale / stopped. */
export const FLOOR_NOW_STALE_MS = 2 * 60 * 60 * 1000;
/** Freshness window for Recent outcomes shown upfront before folding into Older outcomes. */
export const FLOOR_RECENT_FRESH_MS = 24 * 60 * 60 * 1000;
/** Default visible cap for fresh Recent outcomes before folding overflow into Older outcomes. */
export const FLOOR_RECENT_VISIBLE_CAP = 8;
/** Default visible cap for active Coming items before folding overflow backlog into Paused / blocked backlog. */
export const FLOOR_COMING_ACTIVE_CAP = 12;

export type FloorSplitTab = "split" | "history" | "all" | "classic" | "map" | "supervision";

export type FloorOutcomeBucket = "now" | "coming" | "recent" | "history";

export type FloorOutcomeNowKind =
  | "owner-ask"
  | "held"
  | "blocked"
  | "superseded"
  | "waiting"
  | "failed"
  | "stalled"
  | "rework"
  | "checking"
  | "building"
  | "built-unverified"
  | "coming"
  | "done";

export type FloorOutcomeMotion = "moving" | "still" | "stale";

export type FloorOutcomeBlocker = {
  kind: "owner-ask" | "held" | "blocked" | "superseded" | "waiting" | "failed" | "stalled" | "restart";
  tag: string;
  summary: string;
  /** True only when the owner must act; false for lead-handled failures, holds, and stalls. */
  ownerActionRequired: boolean;
};

export type FloorOutcomeScope = {
  project: string;
  team: string;
  lane: string;
};

export type FloorOutcomePart = {
  key: string;
  title: string;
  stateLabel: string;
  state: FeaturePiece["state"] | "unknown";
  confirmedDone: boolean;
  isOpen: boolean;
  isHeld: boolean;
  isUnknown: boolean;
  evidence: string;
};

export type FloorOutcomeEvidence = {
  label: string;
  confirmedDone: boolean;
  confirmedLive: boolean;
  hasOpen: boolean;
  hasHeld: boolean;
  hasMixed: boolean;
  hasUnknown: boolean;
  awaitingVerification: boolean;
  detail: string | null;
};

export type FloorOutcomePromiseLink = {
  promiseId: string;
  title: string;
  order: number | null;
  partId: string | null;
  partTitle: string | null;
  isUnplaced: boolean;
};

export type FloorOutcomeRawIds = {
  rowKey: string | null;
  tileKey: string | null;
  workIds: string[];
  agentIds: string[];
  featureKey: string | null;
  promiseId: string | null;
  partId: string | null;
  askIds?: string[];
};

export type FloorOutcomeProgress = {
  done: number;
  total: number;
  ratio: number;
  label: string;
};

export type FloorOutcomeItem = {
  id: string;
  title: string;
  unlabeledFallback: boolean;
  bucket: FloorOutcomeBucket;
  nowKind: FloorOutcomeNowKind;
  badge: string;
  motion: FloorOutcomeMotion;
  who: string | null;
  step: string | null;
  /** Requested action for permission/owner asks when distinct from card title. */
  askAction?: string | null;
  /** Why the ask/permission is needed, distinct from askAction. */
  askReason?: string | null;
  /** Latest distinct event from the agent/work feed (never repeating ask/reason/evidence). */
  latestEvent?: string | null;
  latestChange: string | null;
  sinceLastUpdate: string | null;
  ageText: string | null;
  ageSinceAt: number | null;
  progress: FloorOutcomeProgress | null;
  blocker: FloorOutcomeBlocker | null;
  /** Plain explanation when an item stays on Floor without a specific next action. */
  reason?: string | null;
  nextStep: string | null;
  promiseLink: FloorOutcomePromiseLink | null;
  parts: FloorOutcomePart[];
  evidence: FloorOutcomeEvidence;
  /** Distinct evidence lines collected across merged representations. */
  evidenceItems?: string[];
  /** Raw goal text preserved for the detail drawer when a plain title is displayed on the card. */
  rawGoal?: string | null;
  /** Scope used for safe rowKey deduplication (project/team/lane). */
  scope?: FloorOutcomeScope;
  historyEligible: boolean;
  restoredFromHistory: boolean;
  inspectKey: string | null;
  agentId: string | null;
  featureKey: string | null;
  actionableItem: ActionableItem | null;
  /** Distinct actionable items merged across duplicate representations. */
  actionableItems?: ActionableItem[];
  canDecide: boolean;
  canAsk: boolean;
  canTry: boolean;
  endedAt: number | null;
  timeLabel: string | null;
  comingOrder: number | null;
  rawIds: FloorOutcomeRawIds;
};

export type FloorHistorySplitCounts = {
  /** Distinct open outcomes (now + coming + recentToVerify + recentRestored), separate from allTotal. */
  currentTotal: number;
  now: number;
  /** Active/fresh Now items pinned above the Stale / stopped drawer. */
  nowActive: number;
  /** Stale/stopped/errored Now items (>2h idle, no running worker, no owner ask) folded by default. */
  nowStale: number;
  ownerAsks: number;
  /** Verified failures only (failed review/verdict, failed run, or failed restart/verify). */
  leadFailures: number;
  blocked: number;
  held: number;
  waiting: number;
  superseded: number;
  stalled: number;
  moving: number;
  builtAwaitingVerification: number;
  coming: number;
  /** Active upcoming Coming items shown upfront (non-held, active lanes, up to visible cap). */
  comingActive: number;
  /** Paused/held/blocked/dormant-lane/overflow Coming items folded by default. */
  comingBacklog: number;
  /** Queued Coming cards excluding unplaced promises (comingQueued + unplacedPromises === coming). */
  comingQueued: number;
  unplacedPromises: number;
  recentOutcomes: number;
  /** Fresh Recent outcomes shown upfront (restored or within 24h, up to visible cap). */
  recentFresh: number;
  /** Older/overflow Recent outcomes folded into Older outcomes (N). */
  recentOlder: number;
  /** Unverified items shown in Recent (disjoint from now and coming). */
  recentToVerify: number;
  /** Fresh unverified items shown upfront in Recent. */
  recentFreshToVerify: number;
  /** Restored items shown in Recent (disjoint from now, coming, and recentToVerify). */
  recentRestored: number;
  /** Disjoint Recent count not already counted in Now, Coming, or History (recentToVerify + recentRestored). */
  recentDisjoint: number;
  /** Active open count excluding folded stale/paused/older items (nowActive + comingActive + recentFreshToVerify + recentRestored). */
  activeOpenTotal: number;
  /** Confirmed today items echoed in Recent (already counted in historyConfirmed, never double-counted). */
  recentTodayConfirmed: number;
  historyConfirmed: number;
  /** Every distinct outcome across Now + Coming + Recent + History. */
  allTotal: number;
  unlabeledCount: number;
  keptOutOfHistory: number;
  /** True when proposals endpoint failed/was unavailable (e.g. HTTP 409). */
  proposalsUnavailable: boolean;
  /** Null when proposals are unavailable so callers never display 0 for unknown. */
  proposalsCount: number | null;
};

export type FloorHistorySplitModel = {
  now: FloorOutcomeItem[];
  /** Active/fresh Now items pinned upfront (owner asks, moving/checking/rework, fresh blockers, built-unverified). */
  nowActive: FloorOutcomeItem[];
  /** Stale/stopped/errored Now items (>2h idle, no running worker, no owner ask) folded behind Stale / stopped (N). */
  nowStale: FloorOutcomeItem[];
  ownerAsks: FloorOutcomeItem[];
  activeAndBlockers: FloorOutcomeItem[];
  /** Active & fresh blockers in Now (activeAndBlockers minus nowStale). */
  activeNowAndBlockers: FloorOutcomeItem[];
  builtUnverified: FloorOutcomeItem[];
  coming: FloorOutcomeItem[];
  /** Active upcoming Coming items shown upfront. */
  comingActive: FloorOutcomeItem[];
  /** Paused/held/blocked/dormant-lane/overflow Coming items folded behind Paused / blocked backlog (N). */
  comingBacklog: FloorOutcomeItem[];
  recent: FloorOutcomeItem[];
  /** Fresh Recent outcomes shown upfront (restored or within 24h, up to cap). */
  recentFresh: FloorOutcomeItem[];
  /** Older/overflow Recent outcomes folded behind Older outcomes (N). */
  recentOlder: FloorOutcomeItem[];
  history: FloorOutcomeItem[];
  all: FloorOutcomeItem[];
  byId: Record<string, FloorOutcomeItem>;
  counts: FloorHistorySplitCounts;
  disconnected: boolean;
  cuesFrozen: boolean;
  proposalsUnavailable: boolean;
  isQuiet: boolean;
  isEmpty: boolean;
  lastSyncedLabel: string;
};

export type FloorSplitWorkMeta = {
  workId: string;
  project?: string | null;
  lane?: string | null;
  superseded?: boolean | null;
  blockReason?: string | null;
  nextAction?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  dispatch?: {
    status?: string | null;
    reason?: string | null;
    attempts?: readonly {
      agentId?: string | null;
      outcome?: string | null;
      ts?: string | null;
      dispatchedAt?: string | null;
      startedAt?: string | null;
    }[] | null;
  } | null;
};

export type FloorSplitAgentMeta = Pick<
  PaseoAgent,
  "id" | "lastMessage" | "lastError" | "updatedAt"
> & {
  status?: string | null;
  lastActivityAt?: string | null;
  labels?: Readonly<Record<string, string | undefined>> | null;
  pendingPermissions?: readonly Partial<AgentPermissionRequest>[];
};

export type FloorHistorySplitInput = {
  model: FloorModel;
  promises?: readonly TimelinePromise[];
  now: number;
  /** Project ID used for scoping rowKey deduplication. */
  projectId?: string;
  /** True when proposals fetch returned unavailable (e.g. HTTP 409). */
  proposalsUnavailable?: boolean;
  /** Local-only set of outcome IDs restored back out of History (zero archive writes). */
  restoredHistoryKeys?: ReadonlySet<string>;
  /** Keys flagged as changed since the previous snapshot. */
  changedKeys?: ReadonlySet<string>;
  /** Optional live roster agents keyed by ID for permission action / latest distinct event enrichment. */
  agentsById?: ReadonlyMap<string, FloorSplitAgentMeta>;
  /** Optional scheduler work records for blockReason / created/updated age enrichment. */
  workItems?: readonly FloorSplitWorkMeta[];
  /** Optional team/lane views so hidden, HELD, or paused lanes fold into the Coming backlog drawer. */
  views?: readonly TeamView[];
};

const clean = (v: unknown): string => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");
const low = (v: unknown): string => clean(v).toLowerCase();

const RAW_ID_RE = /^(?:(?:work|unit|next|wt|feat|feature|promise|proposal|sha):[^\s]+|[0-9a-f]{7,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z]+-[a-z0-9]+(?:-[a-z0-9]+){2,})$/i;
const NEUTRAL_UNKNOWN_RE = /^(?:|unknown|untitled|unmapped|unlabeled|none|n\/a|null|undefined|\?|-+)$/i;

/**
 * Evidence-only check for splitting active vs live map tiles (FloorView.tsx:888-903).
 * Never inspects visual tone/color.
 */
export function isConfirmedLiveTile(
  tile: Pick<FloorMapTile, "tileState" | "isLive" | "pieces" | "pieceCount" | "builtCount">,
): boolean {
  if (tile.tileState !== "live" || tile.isLive !== true) return false;
  if (tile.pieces.length > 0) {
    return tile.pieces.every(p => (p.state === "live" || p.state === "built") && !p.hold);
  }
  return tile.pieceCount > 0 && tile.builtCount >= tile.pieceCount;
}

/** Strict check for whether a single piece counts as confirmed finished (no open/held/unknown). */
function isPieceConfirmedDone(piece: Pick<FeaturePiece, "state" | "hold">): boolean {
  if (piece.hold) return false;
  return piece.state === "live" || piece.state === "built";
}

function classifyPieceFlags(piece: Pick<FeaturePiece, "state" | "hold">): {
  confirmedDone: boolean;
  isOpen: boolean;
  isHeld: boolean;
  isUnknown: boolean;
  stateLabel: string;
  evidence: string;
} {
  if (piece.hold) {
    return {
      confirmedDone: false,
      isOpen: false,
      isHeld: true,
      isUnknown: false,
      stateLabel: "Held",
      evidence: "Marked on hold",
    };
  }
  switch (piece.state) {
    case "live":
      return { confirmedDone: true, isOpen: false, isHeld: false, isUnknown: false, stateLabel: "Live", evidence: "Confirmed live" };
    case "built":
      return { confirmedDone: true, isOpen: false, isHeld: false, isUnknown: false, stateLabel: "Built", evidence: "Recorded build/landing" };
    case "checking":
      return { confirmedDone: false, isOpen: true, isHeld: false, isUnknown: false, stateLabel: "Checking", evidence: "In review" };
    case "building":
      return { confirmedDone: false, isOpen: true, isHeld: false, isUnknown: false, stateLabel: "Building", evidence: "Work in progress" };
    case "waiting":
      return { confirmedDone: false, isOpen: true, isHeld: false, isUnknown: false, stateLabel: "Needs you", evidence: "Waiting for an owner answer" };
    case "frozen":
      return { confirmedDone: false, isOpen: true, isHeld: false, isUnknown: false, stateLabel: "Stopped", evidence: "Stopped or stalled" };
    case "idle":
      return { confirmedDone: false, isOpen: true, isHeld: false, isUnknown: false, stateLabel: "Idle", evidence: "Open without active worker" };
    case "notStarted":
    case "neverStarted":
      return { confirmedDone: false, isOpen: true, isHeld: false, isUnknown: false, stateLabel: "Not started", evidence: "Pending work" };
    case "doneNoCode":
      return { confirmedDone: false, isOpen: false, isHeld: false, isUnknown: true, stateLabel: "Unverified", evidence: "Marked done with no code recorded" };
    default:
      return { confirmedDone: false, isOpen: false, isHeld: false, isUnknown: true, stateLabel: "Unknown", evidence: "State unknown" };
  }
}

function summarizeGroupEvidence(
  tile: FloorMapTile,
): { parts: FloorOutcomePart[]; evidence: FloorOutcomeEvidence; historyEligible: boolean } {
  const parts: FloorOutcomePart[] = tile.pieces.map(p => {
    const flags = classifyPieceFlags(p);
    return {
      key: p.key,
      title: plainOutcomeName(p.title, { fallback: "Unlabeled task" }).title,
      stateLabel: flags.stateLabel,
      state: p.state,
      confirmedDone: flags.confirmedDone,
      isOpen: flags.isOpen,
      isHeld: flags.isHeld,
      isUnknown: flags.isUnknown,
      evidence: flags.evidence,
    };
  });

  const hasParts = parts.length > 0;
  const hasOpen = parts.some(p => p.isOpen);
  const hasHeld = parts.some(p => p.isHeld);
  const hasUnknown = parts.some(p => p.isUnknown) || (!hasParts && tile.tileState !== "live" && tile.tileState !== "landed");
  const doneCount = parts.filter(p => p.confirmedDone).length;
  const hasMixed = hasParts && doneCount > 0 && doneCount < parts.length;
  const confirmedLive = isConfirmedLiveTile(tile);
  const awaitingVerification =
    tile.tileState === "ready" || tile.tileState === "needs-review" || tile.tileState === "waiting-restart";
  const confirmedDone =
    (confirmedLive || tile.tileState === "landed")
    && !hasOpen
    && !hasHeld
    && !hasMixed
    && !hasUnknown
    && !awaitingVerification
    && (!hasParts || parts.every(p => p.confirmedDone));

  const label = confirmedLive
    ? "Live"
    : confirmedDone
      ? "Landed"
      : tile.tileState === "waiting-restart"
        ? "Waiting for restart"
        : awaitingVerification
          ? "Built, awaiting verification"
          : hasMixed
            ? `Mixed (${doneCount}/${parts.length} done)`
            : hasHeld
              ? "Held"
              : hasUnknown
                ? "Unknown status"
                : hasOpen
                  ? "Open work"
                  : tile.statusText || "Open";

  const detail = tile.isUnmapped
    ? "unlabeled item, so it stays on Floor"
    : confirmedDone
      ? `All ${parts.length || 1} ${(parts.length || 1) === 1 ? "part" : "parts"} confirmed finished.`
      : hasMixed
        ? (hasOpen
          ? "some parts still open, so it stays on Floor"
          : hasHeld
            ? "some parts still held, so it stays on Floor"
            : "some parts still have unknown status, so it stays on Floor")
        : awaitingVerification
          ? "built work awaiting verification, so it stays on Floor"
          : hasHeld
            ? "on hold, so it stays on Floor"
            : hasUnknown
              ? "status unknown, so it stays on Floor"
              : null;

  return {
    parts,
    evidence: {
      label,
      confirmedDone,
      confirmedLive,
      hasOpen,
      hasHeld,
      hasMixed,
      hasUnknown,
      awaitingVerification,
      detail,
    },
    historyEligible: confirmedDone && !tile.isUnmapped,
  };
}

function humanizeSlug(raw: string): string {
  const stripped = raw
    .replace(/^(?:work|unit|next:[^:]*|wt:[^/]+|feat|feature|promise|proposal):/i, "")
    .replace(/^(?:bug|solid|hub|rif|dra|sb|perf|vs)-/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped || NEUTRAL_UNKNOWN_RE.test(stripped)) return "";
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

/**
 * Plain outcome name from reliable metadata with neutral fallback when unknown or unlabeled.
 * Raw technical IDs stay in rawIds for the detail drawer.
 */
export function plainOutcomeName(
  raw: string | null | undefined,
  opts: { fallback?: string } = {},
): { title: string; unlabeledFallback: boolean } {
  const fallback = opts.fallback ?? "Unlabeled task";
  const text = clean(raw);
  if (NEUTRAL_UNKNOWN_RE.test(text)) {
    return { title: fallback, unlabeledFallback: true };
  }
  if (RAW_ID_RE.test(text)) {
    const words = humanizeSlug(text);
    if (!words || /^[0-9a-f ]+$/i.test(words)) {
      return { title: fallback, unlabeledFallback: true };
    }
    return { title: words, unlabeledFallback: false };
  }
  return { title: text, unlabeledFallback: false };
}

function normPromiseId(raw: string | null | undefined): string {
  return low(raw).replace(/^(?:proposal|promise):/, "").replace(/@(?:\d+|\?)$/, "");
}

function buildPromiseIndex(promises: readonly TimelinePromise[] | undefined) {
  const byId = new Map<string, TimelinePromise>();
  const byTitle = new Map<string, TimelinePromise | null>();
  const byPartId = new Map<string, { promise: TimelinePromise; partId: string; partTitle: string } | null>();
  const byFeature = new Map<string, { promise: TimelinePromise; partId: string; partTitle: string } | null>();
  const byAgent = new Map<string, { promise: TimelinePromise; partId: string; partTitle: string } | null>();

  const register = <T extends string, V>(
    map: Map<T, V | null>,
    key: T,
    val: V,
  ) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, val);
    else if (map.get(key) !== val) map.set(key, null);
  };

  for (const p of promises ?? []) {
    byId.set(normPromiseId(p.id), p);
    register(byTitle, low(p.title), p);
    for (const part of p.parts ?? []) {
      const ref = { promise: p, partId: part.id, partTitle: clean(part.title) || "Part" };
      register(byPartId, low(part.id), ref);
      for (const f of part.features ?? []) register(byFeature, low(f), ref);
      for (const w of part.working ?? []) register(byAgent, low(w.agentId), ref);
    }
  }

  return {
    byId,
    resolve(hint: { promiseKey?: string | null; partId?: string | null; title?: string | null; featureKey?: string | null; agentId?: string | null }): FloorOutcomePromiseLink | null {
      const partHit = hint.partId ? byPartId.get(low(hint.partId)) : undefined;
      if (partHit) {
        return {
          promiseId: partHit.promise.id,
          title: plainOutcomeName(partHit.promise.title, { fallback: "Untitled promise" }).title,
          order: typeof partHit.promise.order === "number" && Number.isFinite(partHit.promise.order) ? partHit.promise.order : null,
          partId: partHit.partId,
          partTitle: partHit.partTitle,
          isUnplaced: false,
        };
      }
      const pk = normPromiseId(hint.promiseKey);
      if (pk && byId.has(pk)) {
        const p = byId.get(pk)!;
        return {
          promiseId: p.id,
          title: plainOutcomeName(p.title, { fallback: "Untitled promise" }).title,
          order: typeof p.order === "number" && Number.isFinite(p.order) ? p.order : null,
          partId: null,
          partTitle: null,
          isUnplaced: false,
        };
      }
      if (hint.agentId) {
        const hit = byAgent.get(low(hint.agentId));
        if (hit) {
          return {
            promiseId: hit.promise.id,
            title: plainOutcomeName(hit.promise.title, { fallback: "Untitled promise" }).title,
            order: typeof hit.promise.order === "number" && Number.isFinite(hit.promise.order) ? hit.promise.order : null,
            partId: hit.partId,
            partTitle: hit.partTitle,
            isUnplaced: false,
          };
        }
      }
      const fk = low(hint.featureKey?.replace(/^(?:feat|feature):/i, ""));
      const tk = low(hint.title);
      const hit = (fk ? byFeature.get(fk) : undefined) ?? (tk ? byFeature.get(tk) : undefined);
      if (hit) {
        return {
          promiseId: hit.promise.id,
          title: plainOutcomeName(hit.promise.title, { fallback: "Untitled promise" }).title,
          order: typeof hit.promise.order === "number" && Number.isFinite(hit.promise.order) ? hit.promise.order : null,
          partId: hit.partId,
          partTitle: hit.partTitle,
          isUnplaced: false,
        };
      }
      const titlePromise = (fk ? byTitle.get(fk) : undefined) ?? (tk ? byTitle.get(tk) : undefined);
      if (titlePromise) {
        return {
          promiseId: titlePromise.id,
          title: plainOutcomeName(titlePromise.title, { fallback: "Untitled promise" }).title,
          order: typeof titlePromise.order === "number" && Number.isFinite(titlePromise.order) ? titlePromise.order : null,
          partId: null,
          partTitle: null,
          isUnplaced: false,
        };
      }
      return null;
    },
  };
}

const GENERIC_PERMISSION_RE = /^\d+\s+permission\s+requests?(?:\(s\))?$/i;

const DURATION_TOKEN_RE = /(\d+)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/gi;
const PAUSED_LANE_RE = /\b(?:held|paused|dormant|parked|archived)\b/i;
const PAUSED_TITLE_RE = /^\[?\s*(?:held|paused|dormant)\s*\]?(?:[:\s–—-]|$)/i;

function parseDurationMs(text: string | null | undefined): number | null {
  const s = clean(text);
  if (!s) return null;
  let total = 0;
  let matched = false;
  DURATION_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DURATION_TOKEN_RE.exec(s)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val)) continue;
    const unit = m[2].toLowerCase();
    matched = true;
    if (unit.startsWith("d")) total += val * 86_400_000;
    else if (unit.startsWith("h")) total += val * 3_600_000;
    else if (unit.startsWith("m")) total += val * 60_000;
    else total += val * 1_000;
  }
  return matched ? total : null;
}

function buildPausedOrHiddenLaneSet(views: readonly TeamView[] | undefined, projectId: string | undefined): Set<string> {
  const set = new Set<string>();
  const projLow = low(projectId);
  for (const v of views ?? []) {
    if (projLow && low(v.team?.id) !== projLow) continue;
    for (const l of v.lanes ?? []) {
      const lane = l?.lane;
      if (!lane) continue;
      const lid = low(lane.id);
      const lname = clean(lane.name);
      if (isHiddenLane(v.team, lane) || PAUSED_LANE_RE.test(lname)) {
        if (lid) set.add(lid);
        if (lname) set.add(low(lname));
      }
    }
  }
  return set;
}

function hasOpenOwnerAskItem(item: FloorOutcomeItem): boolean {
  return item.nowKind === "owner-ask" || item.canDecide || item.blocker?.ownerActionRequired === true;
}

function hasRunningWorkerItem(
  item: FloorOutcomeItem,
  agentsById: ReadonlyMap<string, FloorSplitAgentMeta> | undefined,
  workById?: ReadonlyMap<string, FloorSplitWorkMeta>,
): boolean {
  if (item.motion === "moving") return true;
  if (item.nowKind === "building" || item.nowKind === "checking" || item.nowKind === "rework") return true;
  if (!agentsById) return false;
  const ids = new Set<string>();
  if (item.agentId) ids.add(item.agentId);
  for (const aid of item.rawIds.agentIds) {
    if (aid) ids.add(aid);
  }
  if (workById) {
    const workIds = new Set<string>(item.rawIds.workIds.map(low).filter(Boolean));
    const rkLow = low(item.rawIds.rowKey);
    if (rkLow.startsWith("work:") && rkLow.length > 5) workIds.add(rkLow.slice(5));
    for (const wid of workIds) {
      const w = workById.get(wid);
      for (const att of w?.dispatch?.attempts ?? []) {
        if (att?.agentId) ids.add(att.agentId);
      }
    }
  }
  for (const aid of ids) {
    if (aid && low(agentsById.get(aid)?.status) === "running") return true;
  }
  return false;
}

function idleAgeMsForItem(
  item: FloorOutcomeItem,
  now: number,
  agentsById: ReadonlyMap<string, FloorSplitAgentMeta> | undefined,
  workById: ReadonlyMap<string, FloorSplitWorkMeta>,
): number | null {
  let latestTs: number | null = null;
  const consider = (ts: number | null | undefined) => {
    if (ts !== null && ts !== undefined && Number.isFinite(ts)) {
      if (latestTs === null || ts > latestTs) latestTs = ts;
    }
  };
  consider(item.ageSinceAt);
  consider(item.endedAt);

  const agentIds = new Set<string>();
  if (item.agentId) agentIds.add(item.agentId);
  for (const aid of item.rawIds.agentIds) {
    if (aid) agentIds.add(aid);
  }

  const workIds = new Set<string>(item.rawIds.workIds.map(low).filter(Boolean));
  const rkLow = low(item.rawIds.rowKey);
  if (rkLow.startsWith("work:") && rkLow.length > 5) workIds.add(rkLow.slice(5));
  for (const wid of workIds) {
    const w = workById.get(wid);
    if (!w) continue;
    consider(parseIsoMs(w.updatedAt));
    consider(parseIsoMs(w.createdAt));
    for (const att of w.dispatch?.attempts ?? []) {
      consider(parseIsoMs(att?.ts));
      consider(parseIsoMs(att?.dispatchedAt));
      consider(parseIsoMs(att?.startedAt));
      if (att?.agentId) agentIds.add(att.agentId);
    }
  }

  if (agentsById) {
    for (const aid of agentIds) {
      const a = agentsById.get(aid);
      if (!a) continue;
      consider(parseIsoMs(a.lastActivityAt));
      consider(parseIsoMs(a.updatedAt));
    }
  }

  if (latestTs !== null) return Math.max(0, now - latestTs);
  return parseDurationMs(item.ageText);
}

const FOLDABLE_NOW_STALE_KINDS = new Set<FloorOutcomeNowKind>([
  "failed",
  "stalled",
  "blocked",
  "held",
  "waiting",
  "superseded",
]);

function isNowItemStale(
  item: FloorOutcomeItem,
  now: number,
  agentsById: ReadonlyMap<string, FloorSplitAgentMeta> | undefined,
  workById: ReadonlyMap<string, FloorSplitWorkMeta>,
): boolean {
  if (hasOpenOwnerAskItem(item)) return false;
  if (hasRunningWorkerItem(item, agentsById, workById)) return false;
  if (!FOLDABLE_NOW_STALE_KINDS.has(item.nowKind)) return false;
  if (item.evidence.hasMixed) return false;
  const ageMs = idleAgeMsForItem(item, now, agentsById, workById);
  return ageMs !== null && ageMs > FLOOR_NOW_STALE_MS;
}

function isComingItemPinned(
  item: FloorOutcomeItem,
  agentsById: ReadonlyMap<string, FloorSplitAgentMeta> | undefined,
  workById?: ReadonlyMap<string, FloorSplitWorkMeta>,
): boolean {
  return hasOpenOwnerAskItem(item) || hasRunningWorkerItem(item, agentsById, workById);
}

function isComingItemPausedOrBlocked(
  item: FloorOutcomeItem,
  pausedOrHiddenLanes: ReadonlySet<string>,
  agentsById: ReadonlyMap<string, FloorSplitAgentMeta> | undefined,
  workById?: ReadonlyMap<string, FloorSplitWorkMeta>,
): boolean {
  if (isComingItemPinned(item, agentsById, workById)) return false;
  if (item.nowKind === "held" || item.nowKind === "blocked" || item.nowKind === "superseded") return true;
  if (item.evidence.hasHeld) return true;
  if (item.blocker?.kind === "held" || item.blocker?.kind === "blocked" || item.blocker?.kind === "superseded") return true;
  if (item.badge === "HELD" || item.badge === "BLOCKED") return true;
  const laneKey = low(item.scope?.lane);
  if (laneKey && pausedOrHiddenLanes.has(laneKey)) return true;
  const whoLow = low(item.who);
  if (whoLow && (pausedOrHiddenLanes.has(whoLow) || PAUSED_LANE_RE.test(whoLow))) return true;
  if (PAUSED_TITLE_RE.test(clean(item.title))) return true;
  return false;
}

function recentTimestampMsForItem(
  item: FloorOutcomeItem,
  workById: ReadonlyMap<string, FloorSplitWorkMeta>,
): number | null {
  if (item.endedAt !== null && Number.isFinite(item.endedAt)) return item.endedAt;
  if (item.ageSinceAt !== null && Number.isFinite(item.ageSinceAt)) return item.ageSinceAt;
  let latestTs: number | null = null;
  for (const wid of item.rawIds.workIds) {
    const w = workById.get(low(wid));
    const ts = parseIsoMs(w?.updatedAt ?? w?.createdAt ?? null);
    if (ts !== null && (latestTs === null || ts > latestTs)) latestTs = ts;
  }
  return latestTs;
}

function parseIsoMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function sameFact(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = low(a);
  const nb = low(b);
  return Boolean(na && nb && na === nb);
}

function firstDistinct(candidates: readonly (string | null | undefined)[], exclude: readonly (string | null | undefined)[]): string | null {
  for (const c of candidates) {
    const val = clean(c);
    if (!val) continue;
    if (exclude.some(ex => sameFact(val, ex))) continue;
    return val;
  }
  return null;
}

function formatPermissionAction(perm: Partial<AgentPermissionRequest> | undefined, itemTitle: string): string | null {
  if (!perm) return null;
  const name = clean(perm.name);
  const pTitle = clean(perm.title);
  const input = perm.input && typeof perm.input === "object" ? perm.input : null;
  const cmd = input ? clean((input as Record<string, unknown>).command ?? (input as Record<string, unknown>).path ?? (input as Record<string, unknown>).file_path ?? (input as Record<string, unknown>).summary) : "";
  if (cmd && name && !pTitle) return `${name}: ${cmd}`;
  if (cmd && name && sameFact(pTitle, itemTitle)) return `${name}: ${cmd}`;
  if (pTitle && name && !low(pTitle).startsWith(low(name)) && !sameFact(pTitle, itemTitle)) {
    return `${name}: ${pTitle}`;
  }
  if (pTitle && !sameFact(pTitle, itemTitle)) return pTitle;
  if (cmd) return name ? `${name}: ${cmd}` : cmd;
  if (name) return `Run ${name}`;
  return null;
}

function enrichAskAndEvent(args: {
  title: string;
  ub: FloorUnblockItem | null;
  agent: FloorSplitAgentMeta | null;
  work: FloorSplitWorkMeta | null;
  fallbackLines: readonly (string | null | undefined)[];
}): { askAction: string | null; askReason: string | null; latestEvent: string | null; blockerSummary: string | null } {
  const { title, ub, agent, work, fallbackLines } = args;
  const isAsk = ub?.kind === "needs-you" || ub?.kind === "waiting";
  const perm = agent?.pendingPermissions?.[0];
  const rawUbReason = clean(ub?.reason);
  const isGenericPerm = GENERIC_PERMISSION_RE.test(rawUbReason);

  const askAction = isAsk
    ? formatPermissionAction(perm, title) ?? (rawUbReason && !isGenericPerm ? rawUbReason : null)
    : null;
  const askReason = isAsk
    ? firstDistinct(
      [perm?.description, work?.blockReason, isGenericPerm ? null : rawUbReason],
      [title, askAction],
    )
    : null;
  const blockerSummary = isAsk
    ? askAction ?? askReason ?? rawUbReason ?? "Waiting for your answer"
    : null;
  const latestEvent = firstDistinct(
    [agent?.lastMessage, agent?.lastError, ...fallbackLines],
    [title, blockerSummary, askAction, askReason, isGenericPerm ? rawUbReason : null],
  );
  return { askAction, askReason, latestEvent, blockerSummary };
}

const REAL_FAILURE_TEXT_RE = /\b(?:review\s+fail(?:ed)?|verdict\s*[:=]\s*fail(?:ed)?|exit(?:ed\s+with)?\s+code\s+[1-9]\d*|sigkill|sigterm|eacces|enoent|crash(?:ed)?|exception|assertion(?:error)?|tests?\s+fail(?:ed)?|build\s+fail(?:ed)?|run\s+fail(?:ed)?|restart\s+fail(?:ed)?|verif(?:y|ication)\s+fail(?:ed)?|spawn\s+fail(?:ed)?|timed?\s*out|suite_fail|merge\s+conflict|auth(?:entication)?\s+fail(?:ed)?|quota\s+exceeded|rate[- ]limit(?:ed)?)\b/i;
const REAL_FAILURE_STATUS_RE = /\b(?:review\s+fail(?:ed)?|verdict\s*[:=]\s*fail(?:ed)?|\d+\s+failed)\b/i;
const SUPERSEDED_TEXT_RE = /\b(?:superseded|wave_work_superseded|replaced\s+by\s+a\s+newer\s+run)\b/i;
const HELD_TEXT_RE = /^(?:held|on\s+hold|paused|parked)\b|\b(?:on\s+hold|marked\s+on\s+hold)\b/i;
const WAITING_TEXT_RE = /^(?:wait(?:ing)?)\b|\bwaiting\s+(?:on|for)\b/i;
const NON_FAILURE_LABEL_RE = /^(?:failed|review\s+failed|failure|error(?:ed)?)$/i;
const GENERIC_PART_TITLE_RE = /^(?:|part|unlabeled\s+part|untitled\s+promise|unmapped|unlabeled\s+(?:task|group|work|blocker|outcome))$/i;

function nonFailureLabelForBlocker(blocker: FloorOutcomeBlocker | null): string | null {
  if (!blocker) return null;
  if (blocker.kind === "superseded") return "Superseded";
  if (blocker.kind === "held") return "On hold";
  if (blocker.kind === "waiting") return "Waiting";
  if (blocker.kind === "blocked") return "Blocked";
  return null;
}

function matchesRawGoal(
  candidate: string | null | undefined,
  rawGoals: readonly (string | null | undefined)[],
  plainTitle?: string | null,
): boolean {
  const c = low(candidate);
  if (!c) return false;
  const cTrim = c.replace(/…$/, "").trim();
  const cTrunc = clean(candidate).endsWith("…");
  for (const g of rawGoals) {
    const gc = low(g);
    if (!gc) continue;
    const gTrim = gc.replace(/…$/, "").trim();
    const gTrunc = clean(g).endsWith("…");
    if (c === gc) return true;
    if (gTrunc && gTrim.length >= 24 && c.startsWith(gTrim)) return true;
    if (cTrunc && cTrim.length >= 24 && gc.startsWith(cTrim)) return true;
  }
  if (plainTitle && !sameFact(c, plainTitle) && /^(?:held|superseded|parked)\s*:/i.test(c)) {
    return true;
  }
  return false;
}

function preferFullRawGoal(
  preferred: string | null,
  workNextAction: string | null | undefined,
  plainTitle: string,
): string | null {
  const full = clean(workNextAction);
  if (!full || sameFact(full, plainTitle)) return preferred;
  if (!preferred) return null;
  if (preferred.endsWith("…")) {
    const prefix = low(preferred.replace(/…$/, "").trim());
    if (prefix.length >= 20 && low(full).startsWith(prefix)) return full;
  }
  return preferred;
}

function hasVerifiedFailureEvidence(args: {
  texts?: readonly (string | null | undefined)[];
  agent?: FloorSplitAgentMeta | null;
  work?: FloorSplitWorkMeta | null;
  subLabel?: string | null;
  statusText?: string | null;
}): boolean {
  const { texts = [], agent, work, subLabel, statusText } = args;
  if (clean(subLabel) === "Review failed") return true;
  if (statusText && REAL_FAILURE_STATUS_RE.test(clean(statusText))) return true;
  if (low(agent?.status) === "error") return true;
  const lastErr = clean(agent?.lastError);
  if (lastErr && !HELD_TEXT_RE.test(lastErr) && !SUPERSEDED_TEXT_RE.test(lastErr)) return true;
  const dispStatus = low(work?.dispatch?.status);
  if (dispStatus === "failed" || dispStatus === "error") return true;
  const attempts = work?.dispatch?.attempts;
  if (attempts?.length) {
    const lastOutcome = low(attempts[attempts.length - 1]?.outcome);
    if (lastOutcome === "failed" || lastOutcome === "error") return true;
  }
  for (const t of texts) {
    const s = clean(t);
    if (!s) continue;
    if (HELD_TEXT_RE.test(s) || SUPERSEDED_TEXT_RE.test(s)) continue;
    if (REAL_FAILURE_TEXT_RE.test(s)) return true;
  }
  return false;
}

function resolvePreferredTitle(args: {
  promiseLink: FloorOutcomePromiseLink | null;
  tileTitle?: string | null;
  tileIsUnmapped?: boolean;
  rawTitle: string | null | undefined;
  fallback: string;
}): { title: string; unlabeledFallback: boolean; rawGoal: string | null } {
  const { promiseLink, tileTitle, tileIsUnmapped, rawTitle, fallback } = args;
  const rawClean = clean(rawTitle);
  const candidates: (string | null | undefined)[] = [
    promiseLink && !GENERIC_PART_TITLE_RE.test(clean(promiseLink.partTitle)) ? promiseLink.partTitle : null,
    promiseLink && !GENERIC_PART_TITLE_RE.test(clean(promiseLink.title)) ? promiseLink.title : null,
    !tileIsUnmapped && tileTitle ? tileTitle : null,
  ];
  for (const cand of candidates) {
    const c = clean(cand);
    if (!c || NEUTRAL_UNKNOWN_RE.test(c) || RAW_ID_RE.test(c)) continue;
    const rawGoal = rawClean && !sameFact(rawClean, c) ? rawClean : null;
    return { title: c, unlabeledFallback: false, rawGoal };
  }
  const plain = plainOutcomeName(rawTitle, { fallback });
  const rawGoal = rawClean && !sameFact(rawClean, plain.title) ? rawClean : null;
  return { title: plain.title, unlabeledFallback: plain.unlabeledFallback, rawGoal };
}

function parseLaneFromRowKey(rowKey: string | null | undefined): string {
  const s = clean(rowKey);
  if (!s) return "";
  const nextMatch = /^next:([^:]+):/i.exec(s);
  if (nextMatch) return low(nextMatch[1]);
  const slashMatch = /^([^/:\s]+)\/([^/:\s]+):/i.exec(s);
  if (slashMatch) return low(slashMatch[2]);
  return "";
}

function computeScope(args: {
  projectId?: string | null;
  work?: FloorSplitWorkMeta | null;
  agent?: FloorSplitAgentMeta | null;
  laneId?: string | null;
  rowKey?: string | null;
}): FloorOutcomeScope {
  const project = low(args.work?.project ?? args.projectId ?? "");
  const team = low(args.agent?.labels?.team ?? project);
  const lane = low(args.work?.lane ?? args.agent?.labels?.lane ?? args.laneId ?? parseLaneFromRowKey(args.rowKey));
  return { project, team, lane };
}

function scopeKeyOf(scope: FloorOutcomeScope | undefined): string {
  if (!scope) return "||";
  return `${low(scope.project)}|${low(scope.team)}|${low(scope.lane)}`;
}

function extractUnitFromKey(raw: string | null | undefined): string | null {
  const s = clean(raw);
  if (!s) return null;
  const m = /^(?:unit|work|next:[^:]*|wt:[^/]+)[:/](.+)$/i.exec(s);
  if (m && clean(m[1])) return low(m[1]);
  const scoped = /^[^/:\s]+\/[^/:\s]+:(?:unit|work):(.+)$/i.exec(s);
  if (scoped && clean(scoped[1])) return low(scoped[1]);
  return null;
}

function collectAskIds(args: {
  agent?: FloorSplitAgentMeta | null;
  agentId?: string | null;
  actionableItems?: readonly (ActionableItem | null | undefined)[];
  rowKey?: string | null;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    const k = low(val);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(k);
  };
  const aid = clean(args.agent?.id ?? args.agentId);
  const perms = args.agent?.pendingPermissions ?? [];
  if (aid && perms.length > 0) {
    for (const p of perms) {
      const pid = clean(p?.id);
      if (pid) push(`perm:${aid}:${pid}`);
    }
  }
  const rk = clean(args.rowKey);
  if (rk) {
    const m = /^(?:ub:|nx:|ap:|fn:)?(proposal|decision|need|needs-you):(.+)$/i.exec(rk);
    if (m && clean(m[2])) {
      const kind = low(m[1]) === "needs-you" ? "need" : low(m[1]);
      push(`${kind}:${clean(m[2])}`);
    }
  }
  for (const act of args.actionableItems ?? []) {
    if (!act) continue;
    const id = clean(act.id);
    if (!id) continue;
    const kind = low(act.kind);
    if (kind === "ask-agent" || kind === "held-work" || kind === "blocked-unit") {
      push(`${kind}:${id}`);
    }
  }
  return out;
}

function isSpecificAskId(id: string): boolean {
  return id.startsWith("perm:") || id.startsWith("proposal:") || id.startsWith("decision:") || id.startsWith("need:");
}

function askIdentityKeys(item: FloorOutcomeItem): Set<string> {
  const out = new Set<string>();
  for (const id of item.rawIds.askIds ?? []) {
    const k = low(id);
    if (k) out.add(k);
  }
  for (const act of [...(item.actionableItems ?? []), item.actionableItem]) {
    if (!act) continue;
    const id = clean(act.id);
    if (!id) continue;
    const kind = low(act.kind);
    if (kind === "ask-agent" || kind === "held-work" || kind === "blocked-unit") {
      out.add(`${kind}:${low(id)}`);
    }
  }
  return out;
}

function sameUnderlyingEntity(a: FloorOutcomeItem, b: FloorOutcomeItem): boolean {
  const aUnits = new Set(a.rawIds.workIds.map(low).filter(Boolean));
  const bUnits = new Set(b.rawIds.workIds.map(low).filter(Boolean));
  const aPart = low(a.rawIds.partId || a.promiseLink?.partId || "");
  const bPart = low(b.rawIds.partId || b.promiseLink?.partId || "");

  if (aUnits.size > 0 && bUnits.size > 0) {
    for (const u of aUnits) {
      if (bUnits.has(u)) return true;
    }
    return false;
  }
  if (aPart && bPart) {
    return aPart === bPart;
  }
  if (aPart !== bPart && (aUnits.size === 0 || bUnits.size === 0)) {
    return false;
  }
  if (aUnits.size > 0 && bUnits.size === 0) {
    const bKeyUnit = extractUnitFromKey(b.rawIds.rowKey) ?? extractUnitFromKey(b.rawIds.tileKey);
    return Boolean(bKeyUnit && aUnits.has(bKeyUnit));
  }
  if (bUnits.size > 0 && aUnits.size === 0) {
    const aKeyUnit = extractUnitFromKey(a.rawIds.rowKey) ?? extractUnitFromKey(a.rawIds.tileKey);
    return Boolean(aKeyUnit && bUnits.has(aKeyUnit));
  }
  const aAsks = askIdentityKeys(a);
  const bAsks = askIdentityKeys(b);
  if (aAsks.size > 0 && bAsks.size > 0) {
    const aSpecific = [...aAsks].filter(isSpecificAskId);
    const bSpecific = [...bAsks].filter(isSpecificAskId);
    if (aSpecific.length > 0 && bSpecific.length > 0) {
      return aSpecific.some(k => bSpecific.includes(k));
    }
    if (aSpecific.length !== bSpecific.length) return false;
    for (const k of aAsks) {
      if (bAsks.has(k)) return true;
    }
    return false;
  }
  const aKeyUnit = extractUnitFromKey(a.rawIds.rowKey);
  const bKeyUnit = extractUnitFromKey(b.rawIds.rowKey);
  return Boolean(aKeyUnit && bKeyUnit && aKeyUnit === bKeyUnit);
}

function canMergeDuplicates(a: FloorOutcomeItem, b: FloorOutcomeItem): boolean {
  const rkA = clean(a.rawIds.rowKey);
  const rkB = clean(b.rawIds.rowKey);
  if (!rkA || !rkB || rkA !== rkB) return false;
  if (scopeKeyOf(a.scope) !== scopeKeyOf(b.scope)) return false;
  return sameUnderlyingEntity(a, b);
}

function actionDedupeKey(act: ActionableItem): string {
  const rec = act as unknown as Record<string, unknown>;
  return low(String(rec.key ?? rec.id ?? `${String(rec.kind ?? "")}|${String(rec.text ?? rec.label ?? "")}`));
}

function mergeDistinctActions(
  a: FloorOutcomeItem,
  b: FloorOutcomeItem,
): { primary: ActionableItem | null; all: ActionableItem[] } {
  const out: ActionableItem[] = [];
  const seen = new Set<string>();
  const push = (act: ActionableItem | null | undefined) => {
    if (!act) return;
    const k = actionDedupeKey(act);
    if (k && seen.has(k)) return;
    if (k) seen.add(k);
    out.push(act);
  };
  for (const act of a.actionableItems ?? []) push(act);
  push(a.actionableItem);
  for (const act of b.actionableItems ?? []) push(act);
  push(b.actionableItem);
  return { primary: out[0] ?? null, all: out };
}

function mergeDistinctParts(a: readonly FloorOutcomePart[], b: readonly FloorOutcomePart[]): FloorOutcomePart[] {
  const out: FloorOutcomePart[] = [];
  const seen = new Set<string>();
  for (const p of [...a, ...b]) {
    const k = clean(p.key) ? low(p.key) : `t:${low(p.title)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

function mergeDistinctStrings(lists: readonly (readonly (string | null | undefined)[])[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const raw of list) {
      const s = clean(raw);
      if (!s) continue;
      const k = low(s);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(s);
    }
  }
  return out;
}

const BUCKET_PRIORITY: Record<FloorOutcomeBucket, number> = {
  now: 0,
  recent: 1,
  coming: 2,
  history: 3,
};

const NOW_KIND_PRIORITY: Record<FloorOutcomeNowKind, number> = {
  "owner-ask": 0,
  failed: 1,
  building: 2,
  checking: 3,
  rework: 4,
  stalled: 5,
  superseded: 6,
  held: 7,
  waiting: 8,
  blocked: 9,
  "built-unverified": 10,
  coming: 11,
  done: 12,
};

function mergeTwoItems(a: FloorOutcomeItem, b: FloorOutcomeItem): FloorOutcomeItem {
  // Choose primary item for headline state & title while preserving all children/actions/evidence from both.
  const aKindRank = NOW_KIND_PRIORITY[a.nowKind];
  const bKindRank = NOW_KIND_PRIORITY[b.nowKind];
  const primary = BUCKET_PRIORITY[a.bucket] !== BUCKET_PRIORITY[b.bucket]
    ? (BUCKET_PRIORITY[a.bucket] < BUCKET_PRIORITY[b.bucket] ? a : b)
    : aKindRank !== bKindRank
      ? (aKindRank < bKindRank ? a : b)
      : (!a.unlabeledFallback && b.unlabeledFallback ? a : !b.unlabeledFallback && a.unlabeledFallback ? b : a);
  const secondary = primary === a ? b : a;

  const titlePick = primary.unlabeledFallback && !secondary.unlabeledFallback
    ? { title: secondary.title, unlabeledFallback: false }
    : (primary.rawGoal && !secondary.rawGoal && !secondary.unlabeledFallback && !sameFact(secondary.title, primary.rawGoal)
      ? { title: secondary.title, unlabeledFallback: false }
      : { title: primary.title, unlabeledFallback: primary.unlabeledFallback });

  const rawGoal = [primary.rawGoal, secondary.rawGoal, primary.title, secondary.title]
    .map(clean)
    .find(v => v && !sameFact(v, titlePick.title) && !NEUTRAL_UNKNOWN_RE.test(v)) ?? null;

  const parts = mergeDistinctParts(primary.parts, secondary.parts);
  const actions = mergeDistinctActions(primary, secondary);
  const evidenceItems = mergeDistinctStrings([
    primary.evidenceItems ?? [],
    secondary.evidenceItems ?? [],
    [primary.evidence.detail, secondary.evidence.detail, primary.blocker?.summary, secondary.blocker?.summary],
  ]);

  const hasOpen = primary.evidence.hasOpen || secondary.evidence.hasOpen;
  const hasHeld = primary.evidence.hasHeld || secondary.evidence.hasHeld;
  const hasUnknown = primary.evidence.hasUnknown || secondary.evidence.hasUnknown;
  const awaitingVerification = primary.evidence.awaitingVerification || secondary.evidence.awaitingVerification;
  const hasDonePart = parts.some(p => p.confirmedDone);
  const hasNonDonePart = parts.some(p => !p.confirmedDone);
  const hasMixed = primary.evidence.hasMixed || secondary.evidence.hasMixed || (hasDonePart && hasNonDonePart);
  const confirmedDone = primary.evidence.confirmedDone && secondary.evidence.confirmedDone && !hasOpen && !hasHeld && !hasMixed && !hasUnknown && !awaitingVerification;
  const confirmedLive = primary.evidence.confirmedLive && secondary.evidence.confirmedLive && confirmedDone;
  const historyEligible = primary.historyEligible && secondary.historyEligible && confirmedDone;

  // Never promote a merged item into History if either copy stays out.
  const bucket: FloorOutcomeBucket = historyEligible
    ? primary.bucket
    : (primary.bucket === "history"
      ? (secondary.bucket !== "history" ? secondary.bucket : "recent")
      : primary.bucket);

  const mergedWorkIds = mergeDistinctStrings([primary.rawIds.workIds, secondary.rawIds.workIds]);
  const mergedAgentIds = mergeDistinctStrings([primary.rawIds.agentIds, secondary.rawIds.agentIds]);

  const motion: FloorOutcomeMotion = primary.motion === "stale" || secondary.motion === "stale"
    ? "stale"
    : (primary.blocker || secondary.blocker)
      ? "still"
      : (primary.motion === "moving" || secondary.motion === "moving" ? "moving" : "still");

  const progress = progressFromPieces(parts) ?? primary.progress ?? secondary.progress;

  return {
    ...primary,
    id: primary.rawIds.rowKey || secondary.rawIds.rowKey || primary.id,
    title: titlePick.title,
    unlabeledFallback: titlePick.unlabeledFallback,
    rawGoal,
    bucket,
    motion,
    who: primary.who ?? secondary.who,
    step: primary.step ?? secondary.step,
    askAction: primary.askAction ?? secondary.askAction,
    askReason: primary.askReason ?? secondary.askReason,
    latestEvent: primary.latestEvent ?? secondary.latestEvent,
    latestChange: primary.latestChange ?? secondary.latestChange,
    sinceLastUpdate: primary.sinceLastUpdate ?? secondary.sinceLastUpdate,
    ageText: primary.ageText ?? secondary.ageText,
    ageSinceAt:
      primary.ageSinceAt !== null && Number.isFinite(primary.ageSinceAt)
      && secondary.ageSinceAt !== null && Number.isFinite(secondary.ageSinceAt)
        ? Math.max(primary.ageSinceAt, secondary.ageSinceAt)
        : (primary.ageSinceAt ?? secondary.ageSinceAt),
    progress,
    blocker: primary.blocker ?? secondary.blocker,
    reason: primary.reason ?? secondary.reason,
    nextStep: primary.nextStep ?? secondary.nextStep,
    promiseLink: primary.promiseLink ?? secondary.promiseLink,
    parts,
    evidence: {
      label: primary.evidence.label || secondary.evidence.label,
      confirmedDone,
      confirmedLive,
      hasOpen,
      hasHeld,
      hasMixed,
      hasUnknown,
      awaitingVerification,
      detail: primary.evidence.detail ?? secondary.evidence.detail ?? evidenceItems[0] ?? null,
    },
    evidenceItems,
    historyEligible,
    restoredFromHistory: primary.restoredFromHistory || secondary.restoredFromHistory,
    inspectKey: primary.inspectKey ?? secondary.inspectKey,
    agentId: primary.agentId ?? secondary.agentId,
    featureKey: primary.featureKey ?? secondary.featureKey,
    actionableItem: actions.primary,
    actionableItems: actions.all,
    canDecide: primary.canDecide || secondary.canDecide,
    canAsk: primary.canAsk || secondary.canAsk,
    canTry: primary.canTry || secondary.canTry,
    endedAt: primary.endedAt ?? secondary.endedAt,
    timeLabel: primary.timeLabel ?? secondary.timeLabel,
    comingOrder: primary.comingOrder ?? secondary.comingOrder,
    rawIds: {
      rowKey: primary.rawIds.rowKey ?? secondary.rawIds.rowKey,
      tileKey: primary.rawIds.tileKey ?? secondary.rawIds.tileKey,
      workIds: mergedWorkIds,
      agentIds: mergedAgentIds,
      featureKey: primary.rawIds.featureKey ?? secondary.rawIds.featureKey,
      promiseId: primary.rawIds.promiseId ?? secondary.rawIds.promiseId,
      partId: primary.rawIds.partId ?? secondary.rawIds.partId,
      askIds: mergeDistinctStrings([primary.rawIds.askIds ?? [], secondary.rawIds.askIds ?? []]),
    },
  };
}

function dedupeOutcomeItems(items: readonly FloorOutcomeItem[]): FloorOutcomeItem[] {
  const result: FloorOutcomeItem[] = [];
  const buckets = new Map<string, number[]>();

  for (const item of items) {
    const rk = clean(item.rawIds.rowKey);
    if (!rk) {
      result.push(item);
      continue;
    }
    const groupKey = `${scopeKeyOf(item.scope)}::${rk}`;
    const existingIdxs = buckets.get(groupKey) ?? [];
    let merged = false;
    for (const idx of existingIdxs) {
      if (canMergeDuplicates(result[idx], item)) {
        result[idx] = mergeTwoItems(result[idx], item);
        merged = true;
        break;
      }
    }
    if (!merged) {
      const nextIdx = result.length;
      result.push(item);
      existingIdxs.push(nextIdx);
      buckets.set(groupKey, existingIdxs);
    }
  }

  // Ensure every remaining item has a unique id (e.g. rowKey collision across lanes or units).
  const usedIds = new Set<string>();
  return result.map(item => {
    let id = item.id;
    if (!usedIds.has(id)) {
      usedIds.add(id);
      return item;
    }
    const scopeSuffix = scopeKeyOf(item.scope).replace(/\|+/g, "/").replace(/^\/|\/$/g, "");
    const unitSuffix = item.rawIds.workIds[0] || item.rawIds.partId || item.rawIds.tileKey || "";
    let candidate = scopeSuffix && !usedIds.has(`${id}::${scopeSuffix}`)
      ? `${id}::${scopeSuffix}`
      : unitSuffix && !usedIds.has(`${id}::${unitSuffix}`)
        ? `${id}::${unitSuffix}`
        : "";
    if (!candidate) {
      let n = 2;
      while (usedIds.has(`${id}#${n}`)) n += 1;
      candidate = `${id}#${n}`;
    }
    usedIds.add(candidate);
    return { ...item, id: candidate };
  });
}

function classifyUnblockBlocker(
  ub: FloorUnblockItem,
  agent: FloorSplitAgentMeta | null,
  work: FloorSplitWorkMeta | null,
): { nowKind: FloorOutcomeNowKind; blocker: FloorOutcomeBlocker } {
  const r = clean(ub.reason);
  const blockReason = clean(work?.blockReason);
  switch (ub.kind) {
    case "needs-you":
      return { nowKind: "owner-ask", blocker: { kind: "owner-ask", tag: "NEEDS YOU", summary: r || "Waiting for your answer", ownerActionRequired: true } };
    case "waiting":
      return { nowKind: "owner-ask", blocker: { kind: "owner-ask", tag: "WAITING FOR YOU", summary: r || "Waiting for your answer", ownerActionRequired: true } };
    case "paused": {
      if (work?.superseded === true || SUPERSEDED_TEXT_RE.test(r) || SUPERSEDED_TEXT_RE.test(blockReason) || /^SUPERSEDED\b/i.test(clean(ub.title))) {
        return { nowKind: "superseded", blocker: { kind: "superseded", tag: "SUPERSEDED", summary: r || blockReason || "Replaced by a newer unit", ownerActionRequired: false } };
      }
      const summary = r && !/nobody has picked it up/i.test(r) ? r : "Paused on hold — waiting to be resumed";
      return { nowKind: "held", blocker: { kind: "held", tag: "HELD", summary, ownerActionRequired: false } };
    }
    case "stalled":
      return { nowKind: "stalled", blocker: { kind: "stalled", tag: "STALLED", summary: r || "Worker has been quiet", ownerActionRequired: false } };
    case "failed": {
      if (work?.superseded === true || SUPERSEDED_TEXT_RE.test(r) || SUPERSEDED_TEXT_RE.test(blockReason) || /^SUPERSEDED\b/i.test(clean(ub.title))) {
        return { nowKind: "superseded", blocker: { kind: "superseded", tag: "SUPERSEDED", summary: r || blockReason || "Replaced by a newer unit", ownerActionRequired: false } };
      }
      if (ub.tag === "PAUSED" || ub.tag === "STOPPED" || HELD_TEXT_RE.test(ub.title) || HELD_TEXT_RE.test(r) || HELD_TEXT_RE.test(blockReason)) {
        const summary = r && !/nobody has picked it up/i.test(r) ? r : "On hold — not failed";
        return { nowKind: "held", blocker: { kind: "held", tag: "HELD", summary, ownerActionRequired: false } };
      }
      if ((WAITING_TEXT_RE.test(ub.title) || WAITING_TEXT_RE.test(r) || WAITING_TEXT_RE.test(blockReason)) && !/waiting for you|waiting for restart/i.test(r)) {
        return { nowKind: "waiting", blocker: { kind: "waiting", tag: "WAITING", summary: r || blockReason || "Waiting on dependency", ownerActionRequired: false } };
      }
      if (hasVerifiedFailureEvidence({ texts: [r, blockReason, ub.title], agent, work })) {
        return { nowKind: "failed", blocker: { kind: "failed", tag: "FAILED · LEAD", summary: r || "Run failed — lead to handle", ownerActionRequired: false } };
      }
      return { nowKind: "blocked", blocker: { kind: "blocked", tag: "BLOCKED", summary: r || blockReason || "Blocked — not a verified failure", ownerActionRequired: false } };
    }
  }
}

function blockerFromUnblock(ub: FloorUnblockItem): FloorOutcomeBlocker {
  return classifyUnblockBlocker(ub, null, null).blocker;
}

function nowKindForUnblock(ub: FloorUnblockItem): FloorOutcomeNowKind {
  return classifyUnblockBlocker(ub, null, null).nowKind;
}

function progressFromCounts(done: number, total: number): FloorOutcomeProgress | null {
  if (!Number.isFinite(total) || total < 2) return null;
  const clamped = Math.max(0, Math.min(total, done));
  return {
    done: clamped,
    total,
    ratio: clamped / total,
    label: `${clamped}/${total} done`,
  };
}

function progressFromPieces(pieces: readonly { confirmedDone: boolean }[]): FloorOutcomeProgress | null {
  return progressFromCounts(pieces.filter(p => p.confirmedDone).length, pieces.length);
}

function partsFromMoving(card: FloorMovingCard): FloorOutcomePart[] {
  if (!card.pieces.length) return [];
  return card.pieces.map(p => {
    const confirmedDone = p.state === "done";
    const isOpen = p.state === "now" || p.state === "rework" || p.state === "stalled" || p.state === "pending";
    return {
      key: p.key,
      title: plainOutcomeName(p.title, { fallback: "Unlabeled step" }).title,
      stateLabel: p.state === "done" ? "Done" : p.state === "now" ? "In progress" : p.state === "rework" ? "Rework" : p.state === "stalled" ? "Stalled" : "Pending",
      state: p.state === "done" ? "built" : p.state === "now" ? "building" : p.state === "stalled" ? "frozen" : p.state === "rework" ? "checking" : "notStarted",
      confirmedDone,
      isOpen,
      isHeld: false,
      isUnknown: false,
      evidence: p.state === "done" ? "Completed step" : p.state === "stalled" ? "Stalled step" : p.state === "now" ? "Active step" : p.state === "rework" ? "Repair step" : "Queued step",
    };
  });
}

function formatAgeText(
  ub: FloorUnblockItem | null,
  mv: FloorMovingCard | null,
  now: number,
  disconnected: boolean,
): { ageText: string | null; ageSinceAt: number | null } {
  if (disconnected) {
    const refAt = mv?.lastActiveAt ?? ub?.ageSinceAt ?? mv?.startedAt ?? null;
    if (refAt !== null && Number.isFinite(refAt)) {
      return { ageText: `stale · ${formatDurationShort(Math.max(0, now - refAt))} ago`, ageSinceAt: null };
    }
    return { ageText: "stale", ageSinceAt: null };
  }
  if (mv?.stalled || ub?.kind === "stalled") {
    return { ageText: ub?.ageText ?? (mv?.frozenMs ? `stalled ${formatDurationShort(mv.frozenMs)}` : "stalled"), ageSinceAt: null };
  }
  if (ub?.ageSinceAt !== null && ub?.ageSinceAt !== undefined) {
    const dur = formatDurationShort(Math.max(0, now - ub.ageSinceAt));
    const prefix = ub.kind === "failed" ? "stopped" : ub.kind === "paused" ? "held" : "waiting";
    return { ageText: `${prefix} ${dur}${ub.kind === "failed" ? " ago" : ""}`, ageSinceAt: ub.ageSinceAt };
  }
  if (mv?.lastActiveAt !== null && mv?.lastActiveAt !== undefined) {
    return { ageText: formatLastActiveLabel(mv.lastActiveAt, now, false), ageSinceAt: mv.lastActiveAt };
  }
  if (ub?.ageText) return { ageText: ub.ageText, ageSinceAt: null };
  if (mv?.elapsedText) return { ageText: mv.elapsedText, ageSinceAt: mv.startedAt };
  return { ageText: null, ageSinceAt: null };
}

function isNextHeld(item: FloorNextItem): boolean {
  const lbl = low(item.waitLabel);
  return lbl === "held" || lbl === "on hold" || lbl === "paused";
}

function nextBucketWaitFallback(bucket: FloorNextBucket | undefined): string | null {
  switch (bucket) {
    case "held":
      return "on hold";
    case "owner":
      return "needs you";
    case "waiting":
      return "waiting on its dependency";
    case "unknown":
      return "state could not be determined";
    default:
      return null;
  }
}

function promiseIdFromRowKey(rowKey: string | null | undefined): string | null {
  if (!rowKey) return null;
  const m = /^(?:work:|ub:|nx:|ap:|fn:)?promise:([^@]+)/i.exec(rowKey);
  return m ? m[1] : null;
}

/**
 * Resolve which feature key the split drawer's "Try / Open" button opens.
 * Only single-work moving/unblock row inspectors override the group featureKey with rawIds.rowKey;
 * zero-work synthetic row keys and multi-work rows fall back to item.featureKey.
 */
export function resolveSplitOpenFeatureKey(
  item: Pick<FloorOutcomeItem, "inspectKey" | "featureKey" | "rawIds">,
): string | null {
  return item.inspectKey
    && (item.inspectKey.startsWith("mv:") || item.inspectKey.startsWith("ub:"))
    && item.rawIds.rowKey
    && item.rawIds.workIds.length === 1
    ? item.rawIds.rowKey
    : item.featureKey;
}

/**
 * Resolve the exact matched suite readout for a split-view item.
 * Requires exactly one work ID and never leaks a piece's suite readout onto multi-piece group tiles,
 * multi-work rows, or zero-work synthetic row keys.
 */
export function resolveSplitSuiteMatch<T>(
  item: Pick<FloorOutcomeItem, "inspectKey" | "parts" | "rawIds"> | null | undefined,
  matchByRowKey: ReadonlyMap<string, T>,
): T | null {
  if (!item?.rawIds.rowKey) return null;
  if (item.rawIds.workIds.length !== 1) return null;
  // Never show one piece's suite readout as if it describes a whole multi-piece group tile.
  const isRowInspector = Boolean(
    item.inspectKey && (item.inspectKey.startsWith("mv:") || item.inspectKey.startsWith("ub:")),
  );
  if (!isRowInspector && item.parts.length > 1) return null;
  return matchByRowKey.get(item.rawIds.rowKey) ?? null;
}

/**
 * Filter searchable History strictly to confirmed finished items matching the query.
 */
export function filterFloorHistory(items: readonly FloorOutcomeItem[], query: string): FloorOutcomeItem[] {
  const q = low(query);
  const eligible = items.filter(it => it.historyEligible && !it.restoredFromHistory);
  if (!q) return eligible;
  return eligible.filter(it => {
    const haystack = [
      it.title,
      it.badge,
      it.who ?? "",
      it.step ?? "",
      it.latestChange ?? "",
      it.evidence.label,
      it.evidence.detail ?? "",
      it.promiseLink?.title ?? "",
      it.promiseLink?.partTitle ?? "",
      it.rawIds.rowKey ?? "",
      it.rawIds.tileKey ?? "",
      it.rawIds.featureKey ?? "",
      it.rawIds.promiseId ?? "",
      ...it.rawIds.workIds,
      ...it.rawIds.agentIds,
      ...it.parts.map(p => p.title),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * Build the complete Floor history split model from an existing FloorModel.
 * Guarantees:
 * - Zero duplicate cards across Now / Coming / Recent / History.
 * - No contradictory moving + stalled state for the same row.
 * - Only confirmed finished outcomes enter History.
 * - Unplaced promises, built awaiting verification, mixed/held/unknown groups, and unlabeled tasks stay findable.
 */
export function buildFloorHistorySplit(input: FloorHistorySplitInput): FloorHistorySplitModel {
  const { model, promises, now } = input;
  const restored = input.restoredHistoryKeys ?? new Set<string>();
  const changed = input.changedKeys ?? new Set<string>();
  const disconnected = model.disconnected;
  const todayStart = startOfTodayEtMs(now);
  const promiseIdx = buildPromiseIndex(promises);
  const agentsById = input.agentsById;
  const workById = new Map<string, FloorSplitWorkMeta>();
  for (const w of input.workItems ?? []) {
    if (w?.workId) workById.set(low(w.workId), w);
  }
  const resolveWork = (workId: string | null | undefined, rowKey: string | null | undefined): FloorSplitWorkMeta | null => {
    if (workId) {
      const hit = workById.get(low(workId));
      if (hit) return hit;
    }
    if (rowKey && rowKey.startsWith("work:")) {
      return workById.get(low(rowKey.slice(5))) ?? null;
    }
    return null;
  };
  const resolveAgent = (agentId: string | null | undefined, work: FloorSplitWorkMeta | null): FloorSplitAgentMeta | null => {
    if (agentId && agentsById?.has(agentId)) return agentsById.get(agentId) ?? null;
    const attempts = work?.dispatch?.attempts;
    if (attempts?.length && agentsById) {
      for (let i = attempts.length - 1; i >= 0; i--) {
        const aid = attempts[i]?.agentId;
        if (aid && agentsById.has(aid)) return agentsById.get(aid) ?? null;
      }
    }
    return null;
  };

  const usedRowKeys = new Set<string>();
  const usedTileKeys = new Set<string>();
  const linkedPromiseIds = new Set<string>();
  const trackPromise = (link: FloorOutcomePromiseLink | null) => {
    if (link) linkedPromiseIds.add(normPromiseId(link.promiseId));
  };

  // Index tiles by rowKey (array so colliding keys across lanes/units never shadow each other).
  const tilesByRowKey = new Map<string, FloorMapTile[]>();
  const addTileRef = (key: string | null | undefined, tile: FloorMapTile) => {
    const k = clean(key);
    if (!k) return;
    const list = tilesByRowKey.get(k) ?? [];
    if (!list.includes(tile)) list.push(tile);
    tilesByRowKey.set(k, list);
  };
  for (const tile of model.mapTiles) {
    addTileRef(tile.rowKey, tile);
    for (const p of tile.pieces) addTileRef(p.rowKey, tile);
  }
  const tileByRowKey = {
    get: (rk: string): FloorMapTile | undefined => tilesByRowKey.get(rk)?.[0],
  };

  // Reuse the shared revision-aware tile index and stale-coming check from floorLogic.ts
  // so Coming, Unknown header/drilldown counts, and History always agree.
  const comingTileIndex = indexFloorTilesForStaleCheck(model.mapTiles);
  const openWorkPromiseIds = new Set((model.openWorkPromiseIds ?? []).map(normPromiseId).filter(Boolean));
  const multipleRevPromiseIds = new Set((model.multipleRevPromiseIds ?? []).map(normPromiseId).filter(Boolean));

  // Index unblock items by rowKey so genuine blockers merge beside affected moving work ONCE.
  const unblockByRowKey = new Map<string, FloorUnblockItem[]>();
  const unblockRank: Record<FloorUnblockItem["kind"], number> = {
    "needs-you": 0,
    waiting: 1,
    failed: 2,
    stalled: 3,
    paused: 4,
  };
  for (const ub of model.unblock) {
    if (!ub.rowKey) continue;
    const list = unblockByRowKey.get(ub.rowKey) ?? [];
    list.push(ub);
    list.sort((a, b) => unblockRank[a.kind] - unblockRank[b.kind]);
    unblockByRowKey.set(ub.rowKey, list);
  }

  const nowItems: FloorOutcomeItem[] = [];
  const comingItems: FloorOutcomeItem[] = [];
  const recentItems: FloorOutcomeItem[] = [];
  const historyItems: FloorOutcomeItem[] = [];
  const consumedUnblockKeys = new Set<string>();

  // Helper: only enrich an unblock/moving card from a tile when scope and unit match (never cross-lane or cross-unit).
  const findMatchingTile = (
    rk: string | null,
    itemScope: FloorOutcomeScope,
    unitId: string | null | undefined,
  ): FloorMapTile | undefined => {
    if (!rk) return undefined;
    const candidates = tilesByRowKey.get(rk);
    if (!candidates?.length) return undefined;
    for (const tile of candidates) {
      const tWork = resolveWork(tile.workIds[0] ?? null, clean(tile.rowKey) || null);
      const tAgent = resolveAgent(tile.agentIds[0] ?? null, tWork);
      const tScope = computeScope({ projectId: input.projectId, work: tWork, agent: tAgent, rowKey: clean(tile.rowKey) || null });
      if (scopeKeyOf(tScope) !== scopeKeyOf(itemScope)) continue;
      if (unitId && tile.workIds.length > 0 && !tile.workIds.map(low).includes(low(unitId))) continue;
      return tile;
    }
    return undefined;
  };

  // 1. Moving cards — merge any matching blocker beside the affected work ONCE (same scope & unit/part).
  for (const mv of model.moving) {
    const rk = clean(mv.rowKey) || null;
    const mvWorkMeta = resolveWork(mv.workIds[0] ?? null, rk);
    const mvAgentMeta = resolveAgent(mv.agentId, mvWorkMeta);
    const mvScope = computeScope({ projectId: input.projectId, work: mvWorkMeta, agent: mvAgentMeta, rowKey: rk });
    const mvScopeKey = scopeKeyOf(mvScope);
    if (rk) usedRowKeys.add(rk);
    const tile = findMatchingTile(rk, mvScope, mv.workIds[0] ?? null);
    if (tile && tile.pieces.length <= 1) usedTileKeys.add(tile.key);

    const matchingUbs = rk
      ? (unblockByRowKey.get(rk) ?? []).filter(u => {
          const uw = resolveWork(u.workId, u.rowKey);
          const ua = resolveAgent(u.agentId, uw);
          const uScope = computeScope({ projectId: input.projectId, work: uw, agent: ua, rowKey: u.rowKey });
          if (scopeKeyOf(uScope) !== mvScopeKey) return false;
          const mvUnits = new Set(mv.workIds.map(low).filter(Boolean));
          if (u.workId && mvUnits.size > 0 && !mvUnits.has(low(u.workId))) return false;
          return true;
        })
      : [];
    const primaryUb = matchingUbs[0] ?? null;
    for (const u of matchingUbs) consumedUnblockKeys.add(u.key);

    const workMeta = resolveWork(primaryUb?.workId ?? mv.workIds[0] ?? null, rk);
    const agentMeta = resolveAgent(primaryUb?.agentId ?? mv.agentId, workMeta);
    const promiseLink = promiseIdx.resolve({
      promiseKey: promiseIdFromRowKey(rk),
      title: mv.featureTitle ?? mv.title,
      featureKey: mv.featureKey,
      agentId: mv.agentId,
    });
    trackPromise(promiseLink);
    const name = resolvePreferredTitle({
      promiseLink,
      tileTitle: tile?.title ?? null,
      tileIsUnmapped: tile?.isUnmapped,
      rawTitle: mv.title,
      fallback: "Unlabeled work",
    });
    const enriched = enrichAskAndEvent({
      title: name.title,
      ub: primaryUb,
      agent: agentMeta,
      work: workMeta,
      fallbackLines: [mv.doing, mv.lastLine],
    });

    const ubCls = primaryUb ? classifyUnblockBlocker(primaryUb, agentMeta, workMeta) : null;
    const baseBlocker = ubCls
      ? ubCls.blocker
      : mv.stalled
        ? { kind: "stalled" as const, tag: "STALLED", summary: clean(mv.reason) || "Worker has been quiet", ownerActionRequired: false }
        : null;
    const blocker = baseBlocker && enriched.blockerSummary
      ? { ...baseBlocker, summary: enriched.blockerSummary }
      : baseBlocker;

    const motion: FloorOutcomeMotion = disconnected
      ? "stale"
      : blocker !== null || mv.stalled
        ? "still"
        : "moving";

    const nowKind: FloorOutcomeNowKind = ubCls
      ? ubCls.nowKind
      : mv.stalled
        ? "stalled"
        : mv.state === "rework"
          ? "rework"
          : mv.state === "checking"
            ? "checking"
            : "building";

    const parts = tile && tile.pieces.length >= 2
      ? summarizeGroupEvidence(tile).parts
      : partsFromMoving(mv);
    const progress = progressFromPieces(parts);

    const { ageText, ageSinceAt } = formatAgeText(primaryUb, mv, now, disconnected);
    const insp = model.inspectors[primaryUb?.key ?? mv.key] ?? model.inspectors[mv.key];
    const hasChange = changed.has(mv.key) || (primaryUb ? changed.has(primaryUb.key) : false);
    const mvNonFailureLabel = nonFailureLabelForBlocker(blocker);
    const mvRawGoal = preferFullRawGoal(name.rawGoal, workMeta?.nextAction, name.title);
    const mvRawGoalList = [name.rawGoal, mvRawGoal, workMeta?.nextAction, mv.title];
    const mvLastLine = clean(mv.lastLine);
    const safeMvLastLine = mvLastLine
      && !(mvNonFailureLabel && NON_FAILURE_LABEL_RE.test(mvLastLine))
      && !matchesRawGoal(mvLastLine, mvRawGoalList, name.title)
      ? mvLastLine
      : "";
    const safeMvLatestEvent = enriched.latestEvent
      && !(mvNonFailureLabel && NON_FAILURE_LABEL_RE.test(enriched.latestEvent))
      && !matchesRawGoal(enriched.latestEvent, mvRawGoalList, name.title)
      ? enriched.latestEvent
      : null;
    const rawLatestChange = clean(mv.doing) || safeMvLastLine || clean(primaryUb?.reason) || null;
    const latestChange = firstDistinct([rawLatestChange], [blocker?.summary, enriched.askAction, enriched.askReason]);
    const rawStep = clean(mv.stepText) || (mv.state === "checking" ? "In review" : mv.state === "rework" ? "Repair pass" : mv.stalled ? "Paused silently" : "Working");
    const step = mvNonFailureLabel && NON_FAILURE_LABEL_RE.test(rawStep) ? mvNonFailureLabel : rawStep;
    const nextStep = blocker
      ? null
      : mv.state === "checking"
        ? "Complete review and verify"
        : mv.state === "rework"
          ? "Finish repair and re-check"
          : null;
    const actionList = matchingUbs.map(u => u.actionableItem).filter((x): x is ActionableItem => Boolean(x));
    if (insp?.actionableItem) actionList.push(insp.actionableItem);
    const mvAskIds = collectAskIds({
      agent: agentMeta,
      agentId: primaryUb?.agentId ?? mv.agentId,
      actionableItems: actionList,
      rowKey: rk,
    });
    const evidenceItems = mergeDistinctStrings([[clean(mv.chunksTitle), safeMvLastLine, primaryUb?.reason]]);

    nowItems.push({
      id: rk ?? mv.key,
      title: name.title,
      unlabeledFallback: name.unlabeledFallback,
      rawGoal: mvRawGoal,
      scope: mvScope,
      bucket: "now",
      nowKind,
      badge: blocker ? blocker.tag : mv.pillLabel,
      motion,
      who: primaryUb && (primaryUb.kind === "needs-you" || primaryUb.kind === "waiting")
        ? "Owner"
        : mv.workerLabel ?? (blocker?.kind === "failed" ? "Lead" : null),
      step,
      askAction: enriched.askAction,
      askReason: enriched.askReason,
      latestEvent: safeMvLatestEvent,
      latestChange,
      sinceLastUpdate: hasChange ? "Updated since last refresh" : null,
      ageText,
      ageSinceAt,
      progress,
      blocker,
      nextStep,
      promiseLink,
      parts,
      evidence: {
        label: blocker ? blocker.tag : mv.pillLabel,
        confirmedDone: false,
        confirmedLive: false,
        hasOpen: true,
        hasHeld: blocker?.kind === "held",
        hasMixed: parts.some(p => p.confirmedDone) && parts.some(p => !p.confirmedDone),
        hasUnknown: false,
        awaitingVerification: false,
        detail: firstDistinct([clean(mv.chunksTitle), clean(mv.lastLine)], [blocker?.summary, enriched.askAction, enriched.askReason]),
      },
      evidenceItems,
      historyEligible: false,
      restoredFromHistory: false,
      inspectKey: insp?.key ?? mv.key,
      agentId: mv.agentId,
      featureKey: mv.featureKey,
      actionableItem: primaryUb?.actionableItem ?? insp?.actionableItem ?? null,
      actionableItems: actionList,
      canDecide: Boolean(primaryUb?.actionKind === "decide" || insp?.canDecide),
      canAsk: true,
      canTry: Boolean(mv.featureKey),
      endedAt: null,
      timeLabel: null,
      comingOrder: null,
      rawIds: {
        rowKey: rk,
        tileKey: tile?.key ?? null,
        workIds: [...mv.workIds],
        agentIds: mv.agentId ? [mv.agentId] : [],
        featureKey: mv.featureKey,
        promiseId: promiseLink?.promiseId ?? promiseIdFromRowKey(rk),
        partId: promiseLink?.partId ?? null,
        askIds: mvAskIds,
      },
    });
  }

  // 2. Remaining unblock items (owner asks, held, blocked, waiting, superseded, verified failures, stalled).
  // Never drop colliding rowKeys here — dedupeOutcomeItems merges only same-scope & same-unit/part copies.
  for (const ub of model.unblock) {
    if (consumedUnblockKeys.has(ub.key)) continue;
    const rk = clean(ub.rowKey) || null;
    const id = rk ?? ub.key;
    if (rk) usedRowKeys.add(rk);

    const workMeta = resolveWork(ub.workId, rk);
    const agentMeta = resolveAgent(ub.agentId, workMeta);
    const ubScope = computeScope({ projectId: input.projectId, work: workMeta, agent: agentMeta, rowKey: rk });
    const tile = findMatchingTile(rk, ubScope, ub.workId);
    const ubCls = classifyUnblockBlocker(ub, agentMeta, workMeta);
    const baseBlocker = ubCls.blocker;
    const nowKind = ubCls.nowKind;
    const promiseLink = promiseIdx.resolve({
      promiseKey: promiseIdFromRowKey(rk ?? ub.key),
      title: tile && !tile.isUnmapped ? tile.title : ub.title,
      featureKey: ub.featureKey,
      agentId: ub.agentId,
    });
    trackPromise(promiseLink);

    const name = resolvePreferredTitle({
      promiseLink,
      tileTitle: tile?.title ?? null,
      tileIsUnmapped: tile?.isUnmapped,
      rawTitle: ub.title,
      fallback: "Unlabeled blocker",
    });
    const insp = model.inspectors[ub.key];
    const enriched = enrichAskAndEvent({
      title: name.title,
      ub,
      agent: agentMeta,
      work: workMeta,
      fallbackLines: [insp?.lastLine],
    });
    const blocker = enriched.blockerSummary
      ? { ...baseBlocker, summary: enriched.blockerSummary }
      : baseBlocker;
    const { ageText, ageSinceAt } = formatAgeText(ub, null, now, disconnected);
    const parts = tile && tile.pieces.length >= 2 ? summarizeGroupEvidence(tile).parts : [];
    const who = nowKind === "owner-ask"
      ? "Owner"
      : nowKind === "failed"
        ? "Lead"
        : insp?.workerLabel ?? null;

    const ubNonFailureLabel = nonFailureLabelForBlocker(blocker);
    const ubRawGoal = preferFullRawGoal(name.rawGoal, workMeta?.nextAction, name.title);
    const ubRawGoalList = [name.rawGoal, ubRawGoal, workMeta?.nextAction, ub.title];
    const ubLastLine = clean(insp?.lastLine);
    const safeUbLastLine = ubLastLine
      && !(ubNonFailureLabel && NON_FAILURE_LABEL_RE.test(ubLastLine))
      && !matchesRawGoal(ubLastLine, ubRawGoalList, name.title)
      ? ubLastLine
      : "";
    const safeUbLatestEvent = enriched.latestEvent
      && !(ubNonFailureLabel && NON_FAILURE_LABEL_RE.test(enriched.latestEvent))
      && !matchesRawGoal(enriched.latestEvent, ubRawGoalList, name.title)
      ? enriched.latestEvent
      : null;
    const latestChange = ub.kind === "paused" || nowKind === "held"
      ? firstDistinct([safeUbLastLine], [blocker.summary])
      : firstDistinct([safeUbLatestEvent, safeUbLastLine, GENERIC_PERMISSION_RE.test(clean(ub.reason)) ? null : ub.reason], [blocker.summary, enriched.askAction, enriched.askReason]);
    const evidenceDetail = ub.kind === "paused" || nowKind === "held"
      ? null
      : firstDistinct([GENERIC_PERMISSION_RE.test(clean(ub.reason)) ? null : ub.reason], [blocker.summary, enriched.askAction, enriched.askReason]);
    const step = nowKind === "owner-ask"
      ? "Needs decision"
      : nowKind === "held"
        ? "On hold"
        : nowKind === "superseded"
          ? "Superseded"
          : nowKind === "waiting"
            ? "Waiting"
            : nowKind === "blocked"
              ? "Blocked"
              : nowKind === "failed"
                ? "Needs lead triage"
                : "Quiet";
    const actionList = [
      ...(ub.actionableItems ?? []),
      ...(ub.actionableItem ? [ub.actionableItem] : []),
    ];
    const ubAskIds = collectAskIds({
      agent: agentMeta,
      agentId: ub.agentId,
      actionableItems: actionList,
      rowKey: rk,
    });
    const evidenceItems = mergeDistinctStrings([[evidenceDetail, blocker.summary, safeUbLastLine]]);

    nowItems.push({
      id,
      title: name.title,
      unlabeledFallback: name.unlabeledFallback,
      rawGoal: ubRawGoal,
      scope: ubScope,
      bucket: "now",
      nowKind,
      badge: blocker.tag,
      motion: disconnected ? "stale" : "still",
      who,
      step,
      askAction: enriched.askAction,
      askReason: enriched.askReason,
      latestEvent: safeUbLatestEvent,
      latestChange,
      sinceLastUpdate: changed.has(ub.key) ? "Updated since last refresh" : null,
      ageText,
      ageSinceAt,
      progress: progressFromPieces(parts),
      blocker,
      nextStep: null,
      promiseLink,
      parts,
      evidence: {
        label: blocker.tag,
        confirmedDone: false,
        confirmedLive: false,
        hasOpen: nowKind !== "held" && nowKind !== "superseded",
        hasHeld: nowKind === "held",
        hasMixed: parts.some(p => p.confirmedDone) && parts.some(p => !p.confirmedDone),
        hasUnknown: false,
        awaitingVerification: false,
        detail: evidenceDetail,
      },
      evidenceItems,
      historyEligible: false,
      restoredFromHistory: false,
      inspectKey: insp?.key ?? ub.key,
      agentId: ub.agentId,
      featureKey: ub.featureKey,
      actionableItem: ub.actionableItem,
      actionableItems: actionList,
      canDecide: ub.actionKind === "decide" || Boolean(insp?.canDecide),
      canAsk: true,
      canTry: Boolean(ub.featureKey),
      endedAt: null,
      timeLabel: null,
      comingOrder: null,
      rawIds: {
        rowKey: rk,
        tileKey: tile?.key ?? null,
        workIds: mergeDistinctStrings([ub.workIds ?? [], ub.workId ? [ub.workId] : []]),
        agentIds: ub.agentId ? [ub.agentId] : [],
        featureKey: ub.featureKey,
        promiseId: promiseLink?.promiseId ?? promiseIdFromRowKey(rk ?? ub.key),
        partId: promiseLink?.partId ?? null,
        askIds: ubAskIds,
      },
    });
  }

  // 3. Approved & Next up -> Coming (or owner-ask in Now if awaitingOwnerOk / waitKind === "you").
  const comingSource: {
    key: string;
    rowKey: string;
    title: string;
    detail: string | null;
    waitLabel: string | null;
    waitsOnText: string | null;
    unlocksText: string | null;
    laneLabel: string | null;
    isApproved: boolean;
    awaitingOwnerOk: boolean;
    isHeld: boolean;
    isBlocked: boolean;
    nextBucket: FloorNextBucket | undefined;
    orderIdx: number;
  }[] = [];

  model.approved.forEach((ap, i) => {
    comingSource.push({
      key: ap.key,
      rowKey: ap.rowKey,
      title: ap.title,
      detail: ap.detail,
      waitLabel: ap.nextBucket && ap.nextBucket !== "ready" ? null : ap.waitTag,
      waitsOnText: ap.waitsOnText,
      unlocksText: ap.unlocksText,
      laneLabel: ap.laneLabel,
      isApproved: true,
      awaitingOwnerOk: false,
      isHeld: ap.nextBucket === "held",
      isBlocked: false,
      nextBucket: ap.nextBucket,
      orderIdx: i,
    });
  });

  model.nextUp.forEach((nx, i) => {
    comingSource.push({
      key: nx.key,
      rowKey: nx.rowKey,
      title: nx.title,
      detail: nx.detail,
      waitLabel: nx.waitLabel,
      waitsOnText: nx.waitsOnText,
      unlocksText: nx.unlocksText,
      laneLabel: nx.laneLabel,
      isApproved: nx.isApproved,
      awaitingOwnerOk: nx.awaitingOwnerOk,
      isHeld: isNextHeld(nx),
      isBlocked: Boolean(nx.isBlocked),
      nextBucket: nx.nextBucket,
      orderIdx: model.approved.length + i,
    });
  });

  for (const src of comingSource) {
    if (usedRowKeys.has(src.rowKey)) continue;
    if (!src.awaitingOwnerOk && isTerminalDeadTaskState(src.waitLabel)) continue;
    // Do NOT emit a stale Coming / UNKNOWN card for a tile that is already confirmed finished
    // with no open work or unfinished follow-on revisions keeping it alive.
    // Leave usedRowKeys / usedTileKeys untouched so it flows cleanly into History (LIVE / LANDED).
    if (
      !src.awaitingOwnerOk
      && !src.isHeld
      && isComingRowStaleOnFinishedTiles({
        rowKey: src.rowKey,
        index: comingTileIndex,
        promisesWithOpenWork: openWorkPromiseIds,
        multipleRevPromiseIds,
      })
    ) {
      continue;
    }
    usedRowKeys.add(src.rowKey);

    const tile = tileByRowKey.get(src.rowKey);
    const consumedSingleTile = Boolean(tile && tile.pieces.length <= 1);
    if (consumedSingleTile && tile) usedTileKeys.add(tile.key);

    const promiseLink = promiseIdx.resolve({
      promiseKey: promiseIdFromRowKey(src.rowKey),
      title: src.title,
      featureKey: tile?.key ?? null,
    });
    trackPromise(promiseLink);

    const name = resolvePreferredTitle({
      promiseLink,
      tileTitle: tile?.title ?? null,
      tileIsUnmapped: tile?.isUnmapped,
      rawTitle: src.title,
      fallback: "Unlabeled task",
    });
    const srcWorkMeta = resolveWork(null, src.rowKey);
    const srcScope = computeScope({ projectId: input.projectId, work: srcWorkMeta, laneId: src.laneLabel, rowKey: src.rowKey });
    const insp = model.inspectors[src.key];
    const tileInsp = consumedSingleTile && tile ? model.inspectors[tile.key] : undefined;
    const comingActionItems: ActionableItem[] = [];
    const seenComingActions = new Set<string>();
    const pushComingAction = (act: ActionableItem | null | undefined) => {
      if (!act) return;
      const k = actionDedupeKey(act);
      if (k && seenComingActions.has(k)) return;
      if (k) seenComingActions.add(k);
      comingActionItems.push(act);
    };
    for (const act of insp?.actionableItems ?? []) pushComingAction(act);
    pushComingAction(insp?.actionableItem);
    if (consumedSingleTile && tile) {
      for (const act of tile.actionableItems ?? []) pushComingAction(act);
      for (const act of tileInsp?.actionableItems ?? []) pushComingAction(act);
      pushComingAction(tileInsp?.actionableItem);
    }
    const tileHasDecide = consumedSingleTile && Boolean(tileInsp?.canDecide || (tile?.actionableItems?.length ?? 0) > 0 || tileInsp?.actionableItem);
    const comingCanDecide = Boolean(insp?.canDecide || tileHasDecide || comingActionItems.length > 0);
    const comingInspectKey = !insp?.canDecide && !insp?.actionableItem && tileHasDecide
      ? (tileInsp?.key ?? tile?.key ?? insp?.key ?? src.key)
      : (insp?.key ?? src.key);
    const parts = tile && tile.pieces.length >= 2 ? summarizeGroupEvidence(tile).parts : [];
    const waitNext = src.waitLabel && low(src.waitLabel) !== "queued" ? src.waitLabel : null;
    const nextStep = src.waitsOnText
      || src.unlocksText
      || (src.isApproved && src.nextBucket === "ready"
        ? "Ready for a lead to pick up"
        : waitNext || nextBucketWaitFallback(src.nextBucket));

    if (src.awaitingOwnerOk) {
      nowItems.push({
        id: src.rowKey,
        title: name.title,
        unlabeledFallback: name.unlabeledFallback,
        rawGoal: name.rawGoal,
        scope: srcScope,
        bucket: "now",
        nowKind: "owner-ask",
        badge: "NEEDS YOUR OK",
        motion: disconnected ? "stale" : "still",
        who: "Owner",
        step: "Plan awaiting OK",
        latestChange: clean(src.detail) || null,
        sinceLastUpdate: changed.has(src.key) ? "Updated since last refresh" : null,
        ageText: null,
        ageSinceAt: null,
        progress: progressFromPieces(parts),
        blocker: { kind: "owner-ask", tag: "NEEDS YOUR OK", summary: "Approve plan before work starts", ownerActionRequired: true },
        nextStep: null,
        promiseLink,
        parts,
        evidence: {
          label: "Needs owner OK",
          confirmedDone: false,
          confirmedLive: false,
          hasOpen: true,
          hasHeld: false,
          hasMixed: false,
          hasUnknown: false,
          awaitingVerification: false,
          detail: clean(src.detail) || null,
        },
        historyEligible: false,
        restoredFromHistory: false,
        inspectKey: insp?.key ?? src.key,
        agentId: null,
        featureKey: insp?.featureKey ?? null,
        actionableItem: null,
        canDecide: true,
        canAsk: true,
        canTry: false,
        endedAt: null,
        timeLabel: null,
        comingOrder: promiseLink?.order ?? src.orderIdx,
        rawIds: {
          rowKey: src.rowKey,
          tileKey: tile?.key ?? null,
          workIds: [],
          agentIds: [],
          featureKey: insp?.featureKey ?? null,
          promiseId: promiseLink?.promiseId ?? promiseIdFromRowKey(src.rowKey),
          partId: promiseLink?.partId ?? null,
        },
      });
      continue;
    }

    const badge = src.isHeld
      ? "HELD"
      : src.isBlocked
        ? "BLOCKED"
        : src.nextBucket === "unknown"
          ? "UNKNOWN"
          : src.isApproved
            ? "APPROVED"
            : src.waitLabel
              ? src.waitLabel.toUpperCase()
              : "NEXT";
    const workMeta = resolveWork(null, src.rowKey);
    const workAgentMeta = resolveAgent(null, workMeta);
    const comingWorkIds = mergeDistinctStrings([[workMeta?.workId], tile?.workIds ?? []]);
    const comingAgentIds = mergeDistinctStrings([
      [workAgentMeta?.id],
      workMeta?.dispatch?.attempts?.map(a => a.agentId) ?? [],
      tile?.agentIds ?? [],
    ]);
    const comingAskIds = collectAskIds({
      agent: workAgentMeta,
      agentId: workAgentMeta?.id ?? comingAgentIds[0] ?? null,
      actionableItems: comingActionItems,
      rowKey: src.rowKey,
    });
    const matchedPromise = promiseLink ? promiseIdx.byId.get(normPromiseId(promiseLink.promiseId)) ?? null : null;
    const ageSinceAt = parseIsoMs(workMeta?.updatedAt ?? workMeta?.createdAt ?? matchedPromise?.updatedAt ?? null);
    const ageText = ageSinceAt !== null
      ? disconnected
        ? `stale · ${formatDurationShort(Math.max(0, now - ageSinceAt))} ago`
        : `updated ${formatDurationShort(Math.max(0, now - ageSinceAt))} ago`
      : null;
    const waitingStep = src.isHeld
      ? "On hold"
      : src.isBlocked
        ? "Blocked"
        : src.nextBucket === "unknown"
          ? "State unknown"
          : src.isApproved
            ? "Waiting for a lead"
            : promiseLink?.order != null
              ? `Order #${promiseLink.order} · queued`
              : "Queued";
    comingItems.push({
      id: src.rowKey,
      title: name.title,
      unlabeledFallback: name.unlabeledFallback,
      rawGoal: name.rawGoal,
      scope: srcScope,
      bucket: "coming",
      nowKind: src.isHeld ? "held" : src.isBlocked ? "blocked" : "coming",
      badge,
      motion: disconnected ? "stale" : "still",
      who: src.laneLabel ?? (src.isApproved ? "Lead" : "Unassigned"),
      step: waitingStep,
      latestChange: firstDistinct([src.detail], [name.title, nextStep]),
      sinceLastUpdate: changed.has(src.key) ? "Updated since last refresh" : null,
      ageText,
      ageSinceAt,
      progress: progressFromPieces(parts),
      blocker: src.isHeld
        ? { kind: "held", tag: "HELD", summary: clean(src.detail) || "Held before starting — not failed", ownerActionRequired: false }
        : src.isBlocked
          ? { kind: "blocked", tag: "BLOCKED", summary: clean(src.detail) || src.waitsOnText || "Blocked before starting", ownerActionRequired: false }
          : null,
      nextStep,
      promiseLink,
      parts,
      evidence: {
        label: src.isHeld ? "Held" : src.isBlocked ? "Blocked" : src.isApproved ? "Approved, unstarted" : "Pending",
        confirmedDone: false,
        confirmedLive: false,
        hasOpen: !src.isHeld,
        hasHeld: src.isHeld,
        hasMixed: false,
        hasUnknown: false,
        awaitingVerification: false,
        detail: firstDistinct([src.detail], [name.title, nextStep]),
      },
      historyEligible: false,
      restoredFromHistory: false,
      inspectKey: comingInspectKey,
      agentId: workAgentMeta?.id ?? comingAgentIds[0] ?? null,
      featureKey: insp?.featureKey ?? null,
      actionableItem: comingActionItems[0] ?? null,
      ...(comingActionItems.length > 0 ? { actionableItems: comingActionItems } : {}),
      canDecide: comingCanDecide,
      canAsk: true,
      canTry: Boolean(insp?.featureKey),
      endedAt: null,
      timeLabel: null,
      comingOrder: promiseLink?.order ?? 1000 + src.orderIdx,
      rawIds: {
        rowKey: src.rowKey,
        tileKey: tile?.key ?? null,
        workIds: comingWorkIds,
        agentIds: comingAgentIds,
        featureKey: insp?.featureKey ?? null,
        promiseId: promiseLink?.promiseId ?? promiseIdFromRowKey(src.rowKey),
        partId: promiseLink?.partId ?? null,
        ...(comingAskIds.length > 0 ? { askIds: comingAskIds } : {}),
      },
    });
  }

  // 4. Finished items -> History (confirmed done ONLY) or Recent/Now (waiting restart, failed, built unverified, or restored).
  for (const fn of model.finished) {
    const id = fn.rowKey ?? fn.key;
    if (usedRowKeys.has(id)) continue;
    usedRowKeys.add(id);

    const tile = fn.rowKey ? tileByRowKey.get(fn.rowKey) : undefined;
    const isSinglePieceTile = Boolean(tile && tile.pieces.length <= 1);
    const tileEval = tile ? summarizeGroupEvidence(tile) : null;
    if (isSinglePieceTile && tile) usedTileKeys.add(tile.key);

    const insp = model.inspectors[fn.key];
    const promiseLink = promiseIdx.resolve({
      promiseKey: promiseIdFromRowKey(fn.rowKey),
      title: fn.title,
      featureKey: insp?.featureKey ?? null,
    });
    trackPromise(promiseLink);

    const name = resolvePreferredTitle({
      promiseLink,
      tileTitle: tile?.title ?? null,
      tileIsUnmapped: tile?.isUnmapped,
      rawTitle: fn.title,
      fallback: "Unlabeled outcome",
    });
    const fnWorkMeta = resolveWork(fn.completionWorkId ?? null, fn.rowKey);
    const fnScope = computeScope({ projectId: input.projectId, work: fnWorkMeta, rowKey: fn.rowKey });
    const isRestart = fn.subLabel === "Waiting for restart";
    const isSupersededFn = fnWorkMeta?.superseded === true || SUPERSEDED_TEXT_RE.test(clean(fn.detailText));
    const isHeldFn = HELD_TEXT_RE.test(clean(fn.detailText)) || HELD_TEXT_RE.test(clean(fn.subLabel));
    const isWaitingFn = !isRestart && WAITING_TEXT_RE.test(clean(fn.detailText));
    const isVerifiedFailed = fn.subLabel === "Review failed"
      || (fn.subLabel === "Blocked" && !isSupersededFn && !isHeldFn && !isWaitingFn && hasVerifiedFailureEvidence({
        texts: [fn.detailText, fnWorkMeta?.blockReason],
        work: fnWorkMeta,
        subLabel: fn.subLabel,
      }));
    const isBlockedFn = fn.subLabel === "Blocked" && !isVerifiedFailed;
    const isBuiltOnly = !fn.isLive && fn.subLabel === "Built, not live";
    const tileHasBlock = Boolean(tileEval && (tileEval.evidence.hasOpen || tileEval.evidence.hasHeld || tileEval.evidence.hasMixed || tileEval.evidence.hasUnknown));
    const confirmedDone = (fn.isLive || fn.subLabel === "Landed") && !isRestart && !isVerifiedFailed && !isBlockedFn && !isBuiltOnly && !tileHasBlock;
    const isRestored = confirmedDone && restored.has(id);

    const parts: FloorOutcomePart[] = tileEval?.parts.length
      ? tileEval.parts
      : [{
          key: id,
          title: name.title,
          stateLabel: fn.isLive ? "Live" : fn.subLabel,
          state: fn.isLive ? "live" : confirmedDone ? "built" : isVerifiedFailed || isBlockedFn ? "frozen" : "built",
          confirmedDone,
          isOpen: isVerifiedFailed || isBlockedFn || isRestart,
          isHeld: isHeldFn,
          isUnknown: false,
          evidence: fn.timeLabel ? `${fn.subLabel} · ${fn.timeLabel}` : fn.subLabel,
        }];

    if (isRestart || isVerifiedFailed || isBlockedFn) {
      const fnKind: FloorOutcomeNowKind = isRestart
        ? "built-unverified"
        : isVerifiedFailed
          ? "failed"
          : isSupersededFn
            ? "superseded"
            : isHeldFn
              ? "held"
              : isWaitingFn
                ? "waiting"
                : "blocked";
      const blocker: FloorOutcomeBlocker = isRestart
        ? { kind: "restart", tag: "WAITING RESTART", summary: "Landed but waiting for runtime restart to verify live", ownerActionRequired: false }
        : fnKind === "failed"
          ? { kind: "failed", tag: fn.subLabel.toUpperCase(), summary: clean(fn.detailText) || "Verification failed — lead to handle", ownerActionRequired: false }
          : fnKind === "superseded"
            ? { kind: "superseded", tag: "SUPERSEDED", summary: clean(fn.detailText) || "Replaced by a newer unit", ownerActionRequired: false }
            : fnKind === "held"
              ? { kind: "held", tag: "HELD", summary: clean(fn.detailText) || "On hold — not failed", ownerActionRequired: false }
              : fnKind === "waiting"
                ? { kind: "waiting", tag: "WAITING", summary: clean(fn.detailText) || "Waiting on dependency", ownerActionRequired: false }
                : { kind: "blocked", tag: "BLOCKED", summary: clean(fn.detailText) || "Blocked — not a verified failure", ownerActionRequired: false };
      nowItems.push({
        id,
        title: name.title,
        unlabeledFallback: name.unlabeledFallback,
        rawGoal: name.rawGoal,
        scope: fnScope,
        bucket: "now",
        nowKind: fnKind,
        badge: blocker.tag,
        motion: disconnected ? "stale" : "still",
        who: fn.providerText ?? "Lead",
        step: isRestart ? "Awaiting restart" : fnKind === "failed" ? "Needs lead check" : fnKind === "superseded" ? "Superseded" : fnKind === "held" ? "On hold" : fnKind === "waiting" ? "Waiting" : "Blocked",
        latestChange: clean(fn.detailText) || fn.subLabel,
        sinceLastUpdate: null,
        ageText: fn.timeLabel,
        ageSinceAt: null,
        progress: progressFromPieces(parts),
        blocker,
        nextStep: isRestart ? "Restart runtime and verify live" : null,
        promiseLink,
        parts,
        evidence: {
          label: fn.subLabel,
          confirmedDone: false,
          confirmedLive: false,
          hasOpen: fnKind !== "held" && fnKind !== "superseded",
          hasHeld: fnKind === "held",
          hasMixed: tileEval?.evidence.hasMixed ?? false,
          hasUnknown: tileEval?.evidence.hasUnknown ?? false,
          awaitingVerification: isRestart,
          detail: blocker.summary,
        },
        evidenceItems: mergeDistinctStrings([[blocker.summary, fn.detailText]]),
        historyEligible: false,
        restoredFromHistory: false,
        inspectKey: insp?.key ?? fn.key,
        agentId: null,
        featureKey: insp?.featureKey ?? null,
        actionableItem: null,
        canDecide: false,
        canAsk: true,
        canTry: Boolean(insp?.featureKey),
        endedAt: fn.endedAt,
        timeLabel: fn.timeLabel,
        comingOrder: null,
        rawIds: {
          rowKey: fn.rowKey,
          tileKey: tile?.key ?? null,
          workIds: fn.completionWorkId ? [fn.completionWorkId] : [],
          agentIds: [],
          featureKey: insp?.featureKey ?? null,
          promiseId: promiseLink?.promiseId ?? promiseIdFromRowKey(fn.rowKey),
          partId: promiseLink?.partId ?? null,
        },
      });
      continue;
    }

    const bucket: FloorOutcomeBucket = !confirmedDone || isRestored
      ? "recent"
      : "history";

    const item: FloorOutcomeItem = {
      id,
      title: name.title,
      unlabeledFallback: name.unlabeledFallback,
      bucket,
      nowKind: confirmedDone ? "done" : "built-unverified",
      badge: isRestored ? "RESTORED" : fn.isLive ? "LIVE" : confirmedDone ? "LANDED" : "VERIFY",
      motion: disconnected ? "stale" : "still",
      who: fn.providerText,
      step: fn.isLive ? "Live" : confirmedDone ? "Landed" : "Built, awaiting verification",
      latestChange: clean(fn.detailText) || (fn.partCount >= 2 ? `${fn.partCount} parts` : (fn.subLabel && fn.subLabel.toLowerCase() !== "live" ? fn.subLabel : "")),
      sinceLastUpdate: null,
      ageText: fn.timeLabel,
      ageSinceAt: null,
      progress: progressFromPieces(parts),
      blocker: null,
      nextStep: confirmedDone ? null : "Verify before marking finished",
      promiseLink,
      parts,
      evidence: {
        label: fn.isLive ? "Live" : confirmedDone ? "Landed" : "Built, awaiting verification",
        confirmedDone,
        confirmedLive: fn.isLive,
        hasOpen: tileEval?.evidence.hasOpen ?? false,
        hasHeld: tileEval?.evidence.hasHeld ?? false,
        hasMixed: tileEval?.evidence.hasMixed ?? false,
        hasUnknown: tileEval?.evidence.hasUnknown ?? false,
        awaitingVerification: isBuiltOnly,
        detail: isBuiltOnly
          ? "Kept outside History until verified landed or live."
          : tileEval?.evidence.detail ?? (fn.timeLabel ? `Finished ${fn.timeLabel}` : null),
      },
      historyEligible: confirmedDone,
      restoredFromHistory: isRestored,
      inspectKey: insp?.key ?? fn.key,
      agentId: null,
      featureKey: insp?.featureKey ?? null,
      actionableItem: null,
      canDecide: false,
      canAsk: true,
      canTry: Boolean(insp?.featureKey),
      endedAt: fn.endedAt,
      timeLabel: fn.timeLabel,
      comingOrder: null,
      rawIds: {
        rowKey: fn.rowKey,
        tileKey: tile?.key ?? null,
        workIds: fn.completionWorkId ? [fn.completionWorkId] : [],
        agentIds: [],
        featureKey: insp?.featureKey ?? null,
        promiseId: promiseLink?.promiseId ?? promiseIdFromRowKey(fn.rowKey),
        partId: promiseLink?.partId ?? null,
      },
    };

    if (bucket === "history") {
      historyItems.push(item);
      // Also surface confirmed outcomes within the rolling 24h window in the compact Recent strip (by reference, counted separately!).
      if (fn.endedAt !== null && Number.isFinite(fn.endedAt) && fn.endedAt <= now && now - fn.endedAt <= FLOOR_RECENT_FRESH_MS) {
        recentItems.push(item);
      }
    } else {
      recentItems.push(item);
    }
  }

  // 5. Remaining Map tiles (catches mixed/held/unknown groups, unmapped/unlabeled tasks, and done-only groups not in finishedRows).
  // Dedupe merges same-scope, same-unit/part copies cleanly while preserving distinct children, actions, and evidence.
  for (const tile of model.mapTiles) {
    if (usedTileKeys.has(tile.key)) continue;
    const tileRk = clean(tile.rowKey) || null;
    // Do NOT skip single-piece tiles solely by rowKey — dedupeOutcomeItems checks scope + unit/part identity.
    // Skip multi-piece tile only if every single piece row was already emitted AND none is mixed/unmapped.
    if (tile.pieces.length > 1 && tile.pieces.every(p => p.rowKey && usedRowKeys.has(p.rowKey)) && !tile.isUnmapped) {
      continue;
    }
    usedTileKeys.add(tile.key);

    const { parts, evidence, historyEligible } = summarizeGroupEvidence(tile);
    const id = `tile:${tile.key}`;
    const isRestored = historyEligible && restored.has(id);
    const insp = model.inspectors[tile.key];
    const tileWorkMeta = resolveWork(tile.workIds[0] ?? null, tileRk);
    const tileAgentMeta = resolveAgent(tile.agentIds[0] ?? null, tileWorkMeta);
    const tileScope = computeScope({ projectId: input.projectId, work: tileWorkMeta, agent: tileAgentMeta, rowKey: tileRk });
    const promiseLink = promiseIdx.resolve({
      promiseKey: promiseIdFromRowKey(tile.key),
      title: tile.title,
      featureKey: insp?.featureKey ?? tile.key,
    });
    trackPromise(promiseLink);

    const name = tile.isUnmapped
      ? { title: "Unlabeled tasks", unlabeledFallback: true, rawGoal: null as string | null }
      : resolvePreferredTitle({
          promiseLink,
          tileTitle: tile.title,
          tileIsUnmapped: tile.isUnmapped,
          rawTitle: tile.title,
          fallback: "Unlabeled group",
        });
    const progress = progressFromCounts(tile.builtCount, tile.pieceCount);

    const isHeldOnly = tile.pieces.length > 0 && tile.pieces.every(p => p.hold);
    const isActive = tile.tileState === "moving" || tile.tileState === "blocked" || tile.tileState === "needs" || tile.tileState === "waiting-restart";
    const bucket: FloorOutcomeBucket = historyEligible
      ? (isRestored ? "recent" : "history")
      : isActive || evidence.hasMixed || evidence.hasUnknown || evidence.awaitingVerification || tile.isUnmapped
        ? (evidence.awaitingVerification ? "recent" : "now")
        : "coming";

    const stClean = clean(tile.statusText);
    const stepClean = clean(tile.stepText);
    const tileBlockReason = clean(tileWorkMeta?.blockReason);
    const isTileSuperseded = tileWorkMeta?.superseded === true
      || SUPERSEDED_TEXT_RE.test(stClean)
      || SUPERSEDED_TEXT_RE.test(stepClean)
      || SUPERSEDED_TEXT_RE.test(tileBlockReason)
      || /^SUPERSEDED\b/i.test(clean(tile.title));
    const isTileHeld = isHeldOnly
      || /^(?:held|paused|stopped)$/i.test(stClean)
      || HELD_TEXT_RE.test(stClean)
      || HELD_TEXT_RE.test(stepClean)
      || HELD_TEXT_RE.test(tileBlockReason)
      || /^HELD\b/i.test(clean(tile.title));
    const isTileWaitingYou = /^waiting for you$/i.test(stClean);
    const isTileWaiting = !isTileWaitingYou
      && (WAITING_TEXT_RE.test(stClean) || WAITING_TEXT_RE.test(stepClean) || WAITING_TEXT_RE.test(tileBlockReason));
    const isTileVerifiedFail = hasVerifiedFailureEvidence({
      texts: [stepClean, tileBlockReason, tile.title],
      agent: tileAgentMeta,
      work: tileWorkMeta,
      statusText: stClean,
    });

    const isTileNonFailureKind = tile.tileState === "blocked" && !isTileWaitingYou && !isTileVerifiedFail;
    const nonFailureStepClean = isTileNonFailureKind && NON_FAILURE_LABEL_RE.test(stepClean) ? "" : stepClean;
    const blocker: FloorOutcomeBlocker | null = tile.tileState === "needs"
      ? { kind: "owner-ask", tag: "NEEDS YOU", summary: stepClean || "Waiting for your answer", ownerActionRequired: true }
      : tile.tileState === "waiting-restart"
        ? { kind: "restart", tag: "WAITING RESTART", summary: "Waiting for restart to verify live", ownerActionRequired: false }
        : tile.tileState === "blocked"
          ? isTileWaitingYou
            ? { kind: "owner-ask", tag: "WAITING FOR YOU", summary: stepClean || "Waiting for your answer", ownerActionRequired: true }
            : isTileSuperseded
              ? { kind: "superseded", tag: "SUPERSEDED", summary: nonFailureStepClean || tileBlockReason || "Replaced by a newer unit", ownerActionRequired: false }
              : isTileHeld
                ? { kind: "held", tag: "HELD", summary: nonFailureStepClean || tileBlockReason || "On hold — not failed", ownerActionRequired: false }
                : isTileWaiting
                  ? { kind: "waiting", tag: "WAITING", summary: nonFailureStepClean || tileBlockReason || "Waiting on dependency", ownerActionRequired: false }
                  : isTileVerifiedFail
                    ? { kind: "failed", tag: stClean.toUpperCase() || "FAILED", summary: stepClean || "Verification or run failed — lead to handle", ownerActionRequired: false }
                    : { kind: "blocked", tag: "BLOCKED", summary: nonFailureStepClean || tileBlockReason || "Blocked — not a verified failure", ownerActionRequired: false }
          : isHeldOnly
            ? { kind: "held", tag: "HELD", summary: "All parts on hold — not failed", ownerActionRequired: false }
            : null;

    const tileNonFailureLabel = nonFailureLabelForBlocker(blocker);
    const tileRawGoal = preferFullRawGoal(name.rawGoal, tileWorkMeta?.nextAction, name.title);
    const tileRawGoalList = [name.rawGoal, tileRawGoal, tileWorkMeta?.nextAction, tile.title];
    const safeTileStep = tileNonFailureLabel && NON_FAILURE_LABEL_RE.test(stepClean) ? "" : stepClean;
    const safeTileStatus = tileNonFailureLabel && NON_FAILURE_LABEL_RE.test(stClean) ? tileNonFailureLabel : stClean;
    const rawTileLastLine = clean(insp?.lastLine);
    const safeTileLastLine = rawTileLastLine
      && !(tileNonFailureLabel && NON_FAILURE_LABEL_RE.test(rawTileLastLine))
      && !matchesRawGoal(rawTileLastLine, tileRawGoalList, name.title)
      ? rawTileLastLine
      : "";
    const safeEvidenceLabel = tileNonFailureLabel && NON_FAILURE_LABEL_RE.test(evidence.label)
      ? tileNonFailureLabel
      : evidence.label;
    const tileStep = safeTileStep || tileNonFailureLabel || safeEvidenceLabel;
    const tileNextStep = historyEligible
      ? null
      : isHeldOnly
        ? "Resume when unheld"
        : evidence.awaitingVerification
          ? "Verify before marking finished"
          : null;
    const tileLatestChange = firstDistinct(
      [safeTileLastLine, safeTileStatus],
      [name.title, blocker?.summary, tileStep, blocker?.tag, tileNextStep],
    );
    const tileAskIds = collectAskIds({
      agent: tileAgentMeta,
      agentId: tile.agentIds[0] ?? null,
      actionableItems: tile.actionableItems,
      rowKey: tileRk,
    });
    const evidenceItems = mergeDistinctStrings([[evidence.detail, safeTileStep, safeTileStatus, safeTileLastLine]]);

    const item: FloorOutcomeItem = {
      id,
      title: name.title,
      unlabeledFallback: name.unlabeledFallback,
      rawGoal: tileRawGoal,
      scope: tileScope,
      bucket,
      nowKind: historyEligible
        ? "done"
        : blocker?.kind === "owner-ask"
          ? "owner-ask"
          : blocker?.kind === "held" || isHeldOnly
            ? "held"
            : blocker?.kind === "superseded"
              ? "superseded"
              : blocker?.kind === "waiting"
                ? "waiting"
                : blocker?.kind === "blocked"
                  ? "blocked"
                  : blocker?.kind === "failed"
                    ? "failed"
                    : evidence.awaitingVerification
                      ? "built-unverified"
                      : tile.tileState === "moving"
                        ? "building"
                        : "coming",
      badge: isRestored
        ? "RESTORED"
        : historyEligible
          ? (evidence.confirmedLive ? "LIVE" : "LANDED")
          : evidence.hasMixed
            ? "MIXED"
            : tile.isUnmapped
              ? "UNLABELED"
              : blocker
                ? blocker.tag
                : evidence.awaitingVerification
                  ? "BUILT · VERIFY"
                  : evidence.hasUnknown
                    ? "UNKNOWN"
                    : "PLANNED",
      motion: disconnected ? "stale" : (tile.tileState === "moving" && !blocker ? "moving" : "still"),
      who: insp?.workerLabel ?? null,
      step: tileStep,
      latestChange: tileLatestChange,
      sinceLastUpdate: changed.has(`tile:${tile.key}`) ? "Updated since last refresh" : null,
      ageText: tile.finishTimeLabel ?? insp?.elapsedText ?? null,
      ageSinceAt: insp?.startedAt ?? null,
      progress,
      blocker,
      reason: !historyEligible && !blocker && evidence.detail ? evidence.detail : null,
      nextStep: tileNextStep,
      promiseLink,
      parts,
      evidence: { ...evidence, label: safeEvidenceLabel },
      evidenceItems,
      historyEligible,
      restoredFromHistory: isRestored,
      inspectKey: insp?.key ?? tile.key,
      agentId: tile.agentIds[0] ?? null,
      featureKey: insp?.featureKey ?? tile.key,
      actionableItem: tile.actionableItems[0] ?? null,
      actionableItems: [...tile.actionableItems],
      canDecide: Boolean(insp?.canDecide || tile.actionableItems.length > 0),
      canAsk: true,
      canTry: Boolean(insp?.featureKey),
      endedAt: null,
      timeLabel: tile.finishTimeLabel,
      comingOrder: promiseLink?.order ?? (bucket === "coming" ? 2000 : null),
      rawIds: {
        rowKey: tile.isUnmapped && tile.pieces.length > 1 && tileRk && usedRowKeys.has(tileRk) ? null : tileRk,
        tileKey: tile.key,
        workIds: [...tile.workIds],
        agentIds: [...tile.agentIds],
        featureKey: insp?.featureKey ?? null,
        promiseId: promiseLink?.promiseId ?? promiseIdFromRowKey(tile.key),
        partId: promiseLink?.partId ?? null,
        askIds: tileAskIds,
      },
    };

    if (bucket === "history") historyItems.push(item);
    else if (bucket === "recent") recentItems.push(item);
    else if (bucket === "now") nowItems.push(item);
    else comingItems.push(item);
  }

  // 6. Unplaced promises — always stay findable in Coming and All.
  const orderedPromises = [...(promises ?? [])].sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999));
  let unplacedPromises = 0;
  for (const p of orderedPromises) {
    const pid = normPromiseId(p.id);
    if (!pid || linkedPromiseIds.has(pid)) continue;
    // Skip promises already represented by a completed/history item title match only when exact ID matched above.
    unplacedPromises += 1;
    const name = plainOutcomeName(p.title, { fallback: "Untitled promise" });
    const parts: FloorOutcomePart[] = (p.parts ?? []).map(part => {
      const donePieces = (part.pieces ?? []).length > 0 && part.pieces.every(pc => pc.done);
      const isReady = Boolean(part.ready) || donePieces;
      return {
        key: `${p.id}/${part.id}`,
        title: plainOutcomeName(part.title, { fallback: "Unlabeled part" }).title,
        stateLabel: isReady ? "Built" : (part.working?.length ? "Working" : "Unplaced"),
        state: isReady ? "built" : part.working?.length ? "building" : "notStarted",
        confirmedDone: isReady,
        isOpen: !isReady,
        isHeld: false,
        isUnknown: false,
        evidence: isReady ? "Part built" : "No placed work item on Floor yet",
      };
    });
    const hasOpen = parts.some(pt => pt.isOpen);
    const allReady = parts.length > 0 && parts.every(pt => pt.confirmedDone);
    const promiseUpdatedAt = parseIsoMs(p.updatedAt);
    const orderNum = typeof p.order === "number" && Number.isFinite(p.order) ? p.order : unplacedPromises;
    const rawDetail = clean(p.detail);
    const isRedundantDetail = /^unplaced promise(?:\s+awaiting lane assignment)?\.?$/i.test(rawDetail);
    const item: FloorOutcomeItem = {
      id: `promise-unplaced:${p.id}`,
      title: name.title,
      unlabeledFallback: name.unlabeledFallback,
      bucket: "coming",
      nowKind: "coming",
      badge: "UNPLACED",
      motion: disconnected ? "stale" : "still",
      who: "Unassigned",
      step: allReady ? `Order #${orderNum} · parts built` : `Order #${orderNum} · awaiting lane`,
      latestChange: rawDetail && !isRedundantDetail ? rawDetail : null,
      sinceLastUpdate: null,
      ageText: promiseUpdatedAt !== null
        ? disconnected
          ? `stale · ${formatDurationShort(Math.max(0, now - promiseUpdatedAt))} ago`
          : `updated ${formatDurationShort(Math.max(0, now - promiseUpdatedAt))} ago`
        : null,
      ageSinceAt: promiseUpdatedAt,
      progress: progressFromPieces(parts),
      blocker: null,
      nextStep: "Place into a lane or confirm status",
      promiseLink: {
        promiseId: p.id,
        title: name.title,
        order: typeof p.order === "number" && Number.isFinite(p.order) ? p.order : null,
        partId: null,
        partTitle: null,
        isUnplaced: true,
      },
      parts,
      evidence: {
        label: "Unplaced promise",
        confirmedDone: false,
        confirmedLive: false,
        hasOpen: hasOpen || parts.length === 0,
        hasHeld: false,
        hasMixed: parts.some(pt => pt.confirmedDone) && hasOpen,
        hasUnknown: parts.length === 0,
        awaitingVerification: allReady,
        detail: "Promise has no active Floor work link yet — kept findable in Coming and All.",
      },
      historyEligible: false,
      restoredFromHistory: false,
      inspectKey: null,
      agentId: null,
      featureKey: null,
      actionableItem: null,
      canDecide: false,
      canAsk: true,
      canTry: false,
      endedAt: null,
      timeLabel: null,
      comingOrder: typeof p.order === "number" && Number.isFinite(p.order) ? p.order : 9000 + unplacedPromises,
      rawIds: {
        rowKey: null,
        tileKey: null,
        workIds: [],
        agentIds: [],
        featureKey: null,
        promiseId: p.id,
        partId: null,
      },
    };
    comingItems.push(item);
  }

  // Deduplicate ONLY same-scope, nonempty rowKey copies that share an underlying unit/part ID.
  // Preserves distinct children, actions, and evidence; never collapses empty keys or title matches.
  const todayConfirmedHistoryIds = new Set(
    recentItems.filter(it => it.historyEligible && !it.restoredFromHistory).map(it => it.id),
  );
  const dedupedAll = dedupeOutcomeItems([...nowItems, ...comingItems, ...recentItems.filter(it => !todayConfirmedHistoryIds.has(it.id)), ...historyItems]);

  const dedupedNow = dedupedAll.filter(it => it.bucket === "now");
  const dedupedComing = dedupedAll.filter(it => it.bucket === "coming");
  const dedupedRecentOnly = dedupedAll.filter(it => it.bucket === "recent");
  const dedupedHistory = dedupedAll.filter(it => it.bucket === "history");
  const dedupedRecentEchoes = dedupedHistory.filter(it => todayConfirmedHistoryIds.has(it.id));
  const dedupedRecent = [...dedupedRecentOnly, ...dedupedRecentEchoes];

  // Stable sorting inside each bucket.
  // Keep true moving work visible above the fold alongside primary blockers.
  const nowRank: Record<FloorOutcomeNowKind, number> = {
    "owner-ask": 0,
    failed: 1,
    building: 2,
    checking: 3,
    rework: 4,
    stalled: 5,
    blocked: 6,
    waiting: 7,
    held: 8,
    superseded: 9,
    "built-unverified": 10,
    coming: 11,
    done: 12,
  };
  dedupedNow.sort((a, b) => nowRank[a.nowKind] - nowRank[b.nowKind] || a.title.localeCompare(b.title));
  dedupedComing.sort((a, b) => (a.comingOrder ?? 9999) - (b.comingOrder ?? 9999) || a.title.localeCompare(b.title));
  dedupedComing.forEach((it, idx) => {
    if (it.nowKind !== "held" && it.step && !/^Order #\d+/.test(it.step) && it.step === "Queued") {
      it.step = `Queue #${idx + 1}`;
    }
  });
  dedupedRecent.sort((a, b) => {
    if (a.restoredFromHistory !== b.restoredFromHistory) return a.restoredFromHistory ? -1 : 1;
    if (a.nowKind === "built-unverified" && b.nowKind !== "built-unverified") return -1;
    if (b.nowKind === "built-unverified" && a.nowKind !== "built-unverified") return 1;
    return (b.endedAt ?? 0) - (a.endedAt ?? 0) || a.title.localeCompare(b.title);
  });
  dedupedHistory.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0) || a.title.localeCompare(b.title));

  // Build deduplicated All inventory and lookup map (each distinct item appears exactly once).
  const all: FloorOutcomeItem[] = [];
  const byId: Record<string, FloorOutcomeItem> = {};
  const addUnique = (it: FloorOutcomeItem) => {
    if (byId[it.id]) return;
    byId[it.id] = it;
    all.push(it);
  };
  for (const it of dedupedNow) addUnique(it);
  for (const it of dedupedComing) addUnique(it);
  for (const it of dedupedRecentOnly) addUnique(it);
  for (const it of dedupedHistory) addUnique(it);

  const pausedOrHiddenLanes = buildPausedOrHiddenLaneSet(input.views, input.projectId);

  // Partition Now into active/fresh vs Stale / stopped (>2h idle/errored, no running worker, no owner ask).
  const nowStale: FloorOutcomeItem[] = [];
  const nowActive: FloorOutcomeItem[] = [];
  for (const it of dedupedNow) {
    if (isNowItemStale(it, now, agentsById, workById)) nowStale.push(it);
    else nowActive.push(it);
  }
  const nowStaleIds = new Set(nowStale.map(it => it.id));

  // Partition Coming into pinned active (running worker or open owner ask — never folded behind the cap),
  // ordinary active upcoming (capped at FLOOR_COMING_ACTIVE_CAP), and Paused / blocked backlog.
  const comingPinned: FloorOutcomeItem[] = [];
  const comingOrdinary: FloorOutcomeItem[] = [];
  const comingBacklog: FloorOutcomeItem[] = [];
  for (const it of dedupedComing) {
    if (isComingItemPinned(it, agentsById, workById)) comingPinned.push(it);
    else if (isComingItemPausedOrBlocked(it, pausedOrHiddenLanes, agentsById, workById)) comingBacklog.push(it);
    else comingOrdinary.push(it);
  }
  const comingActive = [...comingPinned, ...comingOrdinary.slice(0, FLOOR_COMING_ACTIVE_CAP)];
  if (comingOrdinary.length > FLOOR_COMING_ACTIVE_CAP) {
    comingBacklog.push(...comingOrdinary.slice(FLOOR_COMING_ACTIVE_CAP));
  }

  // Partition Recent into fresh (restored or within 24h, up to visible cap) vs Older outcomes (N).
  const recentFresh: FloorOutcomeItem[] = [];
  const recentOlder: FloorOutcomeItem[] = [];
  for (const it of dedupedRecent) {
    if (it.restoredFromHistory) {
      recentFresh.push(it);
      continue;
    }
    const ts = recentTimestampMsForItem(it, workById);
    const isOld = ts !== null && now - ts > FLOOR_RECENT_FRESH_MS;
    if (!isOld && recentFresh.length < FLOOR_RECENT_VISIBLE_CAP) {
      recentFresh.push(it);
    } else {
      recentOlder.push(it);
    }
  }

  const ownerAsks = dedupedNow.filter(it => it.nowKind === "owner-ask");
  const builtUnverified = [
    ...dedupedNow.filter(it => it.nowKind === "built-unverified"),
    ...dedupedRecentOnly.filter(it => !it.historyEligible && it.evidence.awaitingVerification),
  ];
  const activeAndBlockers = dedupedNow.filter(it => it.nowKind !== "owner-ask" && it.nowKind !== "built-unverified");
  const activeNowAndBlockers = activeAndBlockers.filter(it => !nowStaleIds.has(it.id));
  const recentToVerifyItems = dedupedRecentOnly.filter(it => !it.historyEligible);
  const recentFreshToVerify = recentFresh.filter(it => !it.historyEligible && !it.restoredFromHistory).length;
  const recentRestoredItems = dedupedRecentOnly.filter(it => it.historyEligible && it.restoredFromHistory);
  const recentDisjoint = recentToVerifyItems.length + recentRestoredItems.length;
  const currentTotal = dedupedNow.length + dedupedComing.length + recentDisjoint;
  const activeOpenTotal = nowActive.length + comingActive.length + recentFreshToVerify + recentRestoredItems.length;
  const proposalsUnavailable = Boolean(input.proposalsUnavailable);

  const counts: FloorHistorySplitCounts = {
    currentTotal,
    now: dedupedNow.length,
    nowActive: nowActive.length,
    nowStale: nowStale.length,
    ownerAsks: ownerAsks.length,
    leadFailures: all.filter(it => it.nowKind === "failed" || it.blocker?.kind === "failed").length,
    blocked: all.filter(it => it.nowKind === "blocked" || it.blocker?.kind === "blocked").length,
    held: all.filter(it => it.nowKind === "held" || it.blocker?.kind === "held").length,
    waiting: all.filter(it => it.nowKind === "waiting" || it.blocker?.kind === "waiting").length,
    superseded: all.filter(it => it.nowKind === "superseded" || it.blocker?.kind === "superseded").length,
    stalled: all.filter(it => it.nowKind === "stalled" || it.blocker?.kind === "stalled").length,
    moving: all.filter(it => it.motion === "moving").length,
    builtAwaitingVerification: builtUnverified.length,
    coming: dedupedComing.length,
    comingActive: comingActive.length,
    comingBacklog: comingBacklog.length,
    comingQueued: Math.max(0, dedupedComing.length - unplacedPromises),
    unplacedPromises,
    recentOutcomes: dedupedRecent.length,
    recentFresh: recentFresh.length,
    recentOlder: recentOlder.length,
    recentToVerify: recentToVerifyItems.length,
    recentFreshToVerify,
    recentRestored: recentRestoredItems.length,
    recentDisjoint,
    activeOpenTotal,
    recentTodayConfirmed: dedupedRecentEchoes.filter(
      it => it.endedAt !== null && Number.isFinite(it.endedAt) && it.endedAt >= todayStart && it.endedAt <= now,
    ).length,
    historyConfirmed: dedupedHistory.length,
    allTotal: all.length,
    unlabeledCount: all.filter(it => it.unlabeledFallback).length,
    keptOutOfHistory: all.filter(it => !it.historyEligible && (it.evidence.hasMixed || it.evidence.hasHeld || it.evidence.hasUnknown || it.evidence.awaitingVerification)).length,
    proposalsUnavailable,
    proposalsCount: proposalsUnavailable ? null : unplacedPromises,
  };

  return {
    now: dedupedNow,
    nowActive,
    nowStale,
    ownerAsks,
    activeAndBlockers,
    activeNowAndBlockers,
    builtUnverified,
    coming: dedupedComing,
    comingActive,
    comingBacklog,
    recent: dedupedRecent,
    recentFresh,
    recentOlder,
    history: dedupedHistory,
    all,
    byId,
    counts,
    disconnected,
    cuesFrozen: model.cuesFrozen,
    proposalsUnavailable,
    isQuiet: dedupedNow.length === 0 && !disconnected,
    isEmpty: all.length === 0,
    lastSyncedLabel: model.lastSyncedLabel,
  };
}
