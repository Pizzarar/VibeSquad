// Pure data model for the Floor Timeline view.
// Zero React/DOM dependencies so node tests can import directly.
// Reuses groupFeatures, buildFeatureTimelineTiming, and existing Timeline types
// so Floor and Timeline never disagree on a status or count.
//
// Truth rules:
// - Emit only what real records support; missing fields are null/undefined/empty.
// - Never include per-feature spend or token dollar figures.
// - Unlinked work (no recorded feature or promise) merges into one "Unmapped" tile.
// - Map tiles are ordered by stable key ("unmapped" always last), never by status.
// - A landed promise with no open work never reappears as waiting to start.
// - Disconnected freezes activity cues and suppresses new stall markings.

// @ts-expect-error The shared JS module has no declarations.
import { familyLabel, lineageOfModel } from "../server/provider-registry.mjs";
import { isTargetStamp, isTargetVerdictRecord, reviewVerdict, verifyReviewerChainScopeSync } from "../server/verdict.mjs";
// @ts-expect-error Zero-dep shared redactor has no declarations.
import { boundHeadText, redactSecrets } from "../runner/redact-secrets.mjs";
import {
  groupCategory,
  groupFeatures,
  pieceStateLabel,
  type FeatureGroup,
  type FeatureGroupsExtra,
  type FeaturePiece,
} from "./featureGroups.ts";
import {
  featureName,
  ownerText,
  parseRevision,
  promiseGroupKey,
  type ActionableItem,
  type ComingRow,
  type FeatureRow,
  type LandedRow,
} from "./featureTimelineLogic.ts";
import {
  etParts,
  formatDurationShort,
  formatEtTime,
  formatProviderName,
  joinProviderNames,
  plainOwnerReason,
  type FeatureFinishedRow,
  type FeatureRowTiming,
  type FeatureTimelineTiming,
} from "./featureTimelineTiming.ts";
import { isClosedWork, reviewVerdictDoneAt, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";
import { isBlockedUnitHold } from "./timelineBoardLogic.ts";
import type { Member, TeamView } from "./teams.ts";
import type { TimelinePromise } from "./timelinePromiseLogic.ts";

export type FloorTileTone = "live" | "building" | "checking" | "rework" | "blocked" | "needs" | "approved" | "built" | "planned";

export type FloorTileState =
  | "live"
  | "moving"
  | "blocked"
  | "needs"
  | "ready"
  | "landed"
  | "waiting-restart"
  | "needs-review"
  | "next";

export type FloorChunkState = "done" | "now" | "rework" | "stalled" | "pending";

export type FloorChunk = {
  key: string;
  label: string;
  state: FloorChunkState;
  reworkCount?: number;
  /** Optional relative flex weight for proportional fill bars when a row has > 12 pieces. */
  weight?: number;
};

export type FloorMapTile = {
  key: string;
  title: string;
  tone: FloorTileTone;
  /** Workflow state used by Map header counts (independent of visual tile tone). */
  tileState: FloorTileState;
  isLive: boolean;
  isUnmapped: boolean;
  /** Short bottom status line derived from real piece states. */
  statusText: string;
  /** Optional middle line (current step / active worker summary / finish time), omitted when unknown. */
  stepText: string | null;
  /** Recorded finish time label (e.g. "11:11 AM ET") for live tiles when known. */
  finishTimeLabel: string | null;
  /** Progress ratio 0..1 when backed by real piece counts; null when single/unknown. */
  progress: number | null;
  /** Labelled step ratio like "Step 2/4" when >= 2 real pieces exist; otherwise null. */
  stepRatio: string | null;
  reworkCount: number | null;
  pieceCount: number;
  builtCount: number;
  rowKey: string | null;
  workIds: string[];
  agentIds: string[];
  actionableItems: ActionableItem[];
  pieces: FeaturePiece[];
};

export type FloorUnblockKind = "needs-you" | "waiting" | "paused" | "stalled" | "failed";

export type FloorDismissEntry = { id: string; signature: string };

export type FloorUnblockItem = {
  key: string;
  kind: FloorUnblockKind;
  tag: "NEEDS YOU" | "WAITING FOR YOU" | "PAUSED" | "STOPPED" | "STALLED" | "FAILED";
  title: string;
  reason: string | null;
  ageText: string | null;
  /** Timestamp for live age ticking without rebuilding the model (null for stalled items whose age comes from frozenMs). */
  ageSinceAt: number | null;
  rowKey: string | null;
  workId: string | null;
  workIds?: string[];
  agentId: string | null;
  featureKey: string | null;
  actionKind: "decide" | "inspect";
  actionLabel: "Decide" | "Inspect";
  actionableItem: ActionableItem | null;
  actionableItems?: ActionableItem[];
  /** Present only for dismissible failed/stopped/paused/stalled rows (never real owner asks). */
  dismissId?: string | null;
  dismissSignature?: string | null;
  dismissEntries?: FloorDismissEntry[] | null;
};

export type FloorMovingCard = {
  key: string;
  title: string;
  /** Parent feature name when different from the job title. */
  featureTitle?: string | null;
  state: "building" | "checking" | "rework" | "stalled";
  pillLabel: string;
  /** Shared stall reason shown on stalled cards with no piece list. */
  reason?: string | null;
  workerLabel: string | null;
  agentId: string | null;
  stepText: string | null;
  /** Feature-wide progress ratio like "0 done · 176 left" when >= 2 real pieces exist. */
  stepRatio?: string | null;
  /** Hover summary matching the row count (e.g. "73 done · 103 left"). */
  chunksTitle?: string | null;
  /** Current turn or run start for the displayed worker, when recorded. */
  turnStartedAt: number | null;
  /** Current turn elapsed label (e.g. "8 min"). */
  turnElapsedText: string | null;
  /** Most recent recorded activity timestamp (epoch ms) for plain "active now" / "last active X ago" display. */
  lastActiveAt: number | null;
  /** Plain last-activity wording (e.g. "active now", "last active 4 min ago"). */
  lastActiveText: string | null;
  /** Total row/job start timestamp (epoch ms) from timing.startedAt. */
  startedAt: number | null;
  /** Total row/job elapsed label. */
  elapsedText: string | null;
  /** Separate human-readable start label (e.g. "Started yesterday", "Started 8:30 PM ET"). */
  startedLabel: string | null;
  doing: string | null;
  lastLine: string | null;
  chunks: FloorChunk[];
  /** Real own-job step entries shown when >= 2 steps belong to this job (empty otherwise). */
  pieces: { key: string; title: string; state: FloorChunkState }[];
  waitsOn: string[];
  unblocks: string[];
  reworkCount: number | null;
  /** Check/review loop count when >= 2 review rounds or >= 1 failed review. */
  checkRound: number | null;
  failedChecks: number | null;
  checkLoopLabel: string | null;
  stalled: boolean;
  frozenMs: number | null;
  rowKey: string;
  workIds: string[];
  featureKey: string | null;
};

export type FloorWaitKind = "you" | "lead" | "slot" | "after";

export type FloorApprovedCard = {
  key: string;
  title: string;
  detail: string | null;
  scopeChips: string[];
  unlocksText: string | null;
  waitsOnText: string | null;
  laneLabel: string | null;
  waitTag: "needs a lead";
  nextBucket?: FloorNextBucket;
  laneId: string;
  rowKey: string;
};

export type FloorNextBucket = "ready" | "held" | "waiting" | "owner" | "unknown";

export const FLOOR_NEXT_BUCKET_LABELS: Record<FloorNextBucket, string> = {
  ready: "Ready",
  held: "Held",
  waiting: "Waiting",
  owner: "Yours",
  unknown: "Unknown",
};

export type FloorNextCounts = {
  total: number;
  ready: number;
  held: number;
  waiting: number;
  owner: number;
  unknown: number;
};

export type FloorNextSplit = {
  counts: FloorNextCounts;
  /** Confirmed ready independent work only (no unresolved deps, no hold, not awaiting owner, known state). */
  ready: FloorNextItem[];
  held: FloorNextItem[];
  waiting: FloorNextItem[];
  owner: FloorNextItem[];
  unknown: FloorNextItem[];
  /** Single deduped list backing both counts and drilldowns (equals ready + held + waiting + owner + unknown). */
  all: FloorNextItem[];
};

export type FloorNextClassifyInput = {
  rawState?: string | null;
  awaitingOwnerOk?: boolean;
  hasOwnerAsk?: boolean;
  hold?: boolean;
  unresolvedDeps?: readonly string[];
  stateUnknown?: boolean;
  isApproved?: boolean;
};

export type FloorNextItem = {
  key: string;
  /** Canonical dedupe key shared by header counts and drilldown lists (unit/promise/feature key). */
  dedupeKey: string;
  nextBucket: FloorNextBucket;
  title: string;
  detail: string | null;
  scopeChips: string[];
  waitKind: FloorWaitKind | null;
  waitLabel: string | null;
  unlocksText: string | null;
  waitsOnText: string | null;
  laneLabel: string | null;
  isApproved: boolean;
  laneId: string;
  source: ComingRow["source"];
  rowKey: string;
  awaitingOwnerOk: boolean;
  /** True when the underlying task is explicitly marked blocked (even when projected into waiting due to unresolved deps). */
  isBlocked?: boolean;
  /** Unresolved dependency ids/names that keep this item out of Ready. */
  unresolvedDeps?: string[];
};

export type FloorFinishedItem = {
  key: string;
  title: string;
  isLive: boolean;
  timeLabel: string | null;
  endedAt: number | null;
  subLabel: string;
  detailText: string | null;
  reworkCount: number | null;
  providerText: string | null;
  partCount: number;
  rowKey: string | null;
  completionWorkId?: string;
};

export type FloorStripChip = {
  key: string;
  title: string;
  kind: "checking" | "ready";
  targetKey: string;
};

export type FloorFeedEntry = {
  key: string;
  at: number | null;
  timeLabel: string | null;
  tone: "live" | "building" | "checking" | "blocked" | "needs" | "planned" | "system";
  title: string;
  detail: string | null;
  targetKey: string | null;
};

export type FloorInspectorPiece = FeaturePiece & {
  displayTitle: string;
  displayState: string;
  displayTone: FloorTileTone;
  displayGoal?: string | null;
  urgency: number;
};

export type FloorInspectorTarget = {
  key: string;
  title: string;
  badge: string;
  tone: FloorTileTone;
  workerLabel: string | null;
  stepText: string | null;
  stepRatio?: string | null;
  chunksTitle?: string | null;
  turnStartedAt?: number | null;
  turnElapsedText?: string | null;
  lastActiveAt?: number | null;
  lastActiveText?: string | null;
  startedAt: number | null;
  elapsedText: string | null;
  startedLabel?: string | null;
  checkLoopLabel?: string | null;
  doing?: string | null;
  lastLine: string | null;
  reason: string | null;
  detail: string | null;
  chunks: FloorChunk[];
  pieces: FloorInspectorPiece[];
  waitsOn: string[];
  unblocks: string[];
  featureKey: string | null;
  agentId: string | null;
  workId: string | null;
  actionableItem: ActionableItem | null;
  actionableItems?: ActionableItem[];
  rowKey: string | null;
  canDecide: boolean;
  decideKind: "proposal" | "actionable" | null;
  /** Present only for dismissible failed/stopped/paused/stalled rows (never real owner asks). */
  dismissId?: string | null;
  dismissSignature?: string | null;
  dismissEntries?: FloorDismissEntry[] | null;
};

export type FloorCounts = {
  total: number;
  live: number;
  /** Deduped work items currently moving (matches `model.moving.length`). */
  moving: number;
  blocked: number;
  needs: number;
  builtNotLive: number;
  /** Confirmed ready independent work only (matches `model.nextSplit.ready.length`). */
  next: number;
  /** Full split of deduped Next rows (each count matches its corresponding `model.nextSplit` list length). */
  nextSplit: FloorNextCounts;
  unmapped: number;
};

export type FloorModel = {
  mapTiles: FloorMapTile[];
  counts: FloorCounts;
  unblock: FloorUnblockItem[];
  /** Active non-ask unblock rows currently hidden via local dismiss (powers "N dismissed · Show"). */
  dismissedUnblock: FloorUnblockItem[];
  moving: FloorMovingCard[];
  approved: FloorApprovedCard[];
  nextUp: FloorNextItem[];
  nextSplit: FloorNextSplit;
  finished: FloorFinishedItem[];
  finishedTodayCount: number;
  checkingStrip: FloorStripChip[];
  readyStrip: FloorStripChip[];
  tickerText: string;
  tickerTimeLabel: string | null;
  tickerTone: FloorFeedEntry["tone"];
  feed: FloorFeedEntry[];
  disconnected: boolean;
  cuesFrozen: boolean;
  lastSyncedMs: number | null;
  lastSyncedLabel: string;
  isQuiet: boolean;
  isEmpty: boolean;
  /** Key -> state signature used for brief highlight on real transitions (never on first load). */
  stateSignatures: Record<string, string>;
  /** Lookup map of every inspectable item by key. */
  inspectors: Record<string, FloorInspectorTarget>;
  /** Promise IDs with open work (shared with floorHistorySplit so completion checks stay aligned). */
  openWorkPromiseIds?: string[];
  /** Promise IDs with open/unfinished revisions in scheduler/tiles (keeps queued follow-on revisions visible in Coming). */
  multipleRevPromiseIds?: string[];
};

export type FloorModelInput = {
  timing: FeatureTimelineTiming;
  groupsExtra?: FeatureGroupsExtra;
  status: SchedulerStatus | null;
  projectId: string;
  views: readonly TeamView[];
  promises?: readonly TimelinePromise[];
  now: number;
  disconnected: boolean;
  lastSyncedMs: number | null;
  /** Optional local-dismiss predicate (defaults to none so pure tests stay isolated from localStorage). */
  isHidden?: (id: string, signature: string) => boolean;
};

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: unknown): string => clean(v).toLowerCase();
const normPromiseKey = (v: unknown): string =>
  low(v).replace(/^(?:proposal|promise):/, "").replace(/@(?:\d+|\?)$/, "");

export type FloorComingTileIndex = {
  tilesByRowKey: Map<string, FloorMapTile[]>;
  tilesByPromiseExact: Map<string, FloorMapTile[]>;
  tilesByPromiseBare: Map<string, FloorMapTile[]>;
  tilePromiseRevs: Map<string, Set<string>>;
};

export function isTileConfirmedFinished(t: FloorMapTile): boolean {
  if (t.isUnmapped) return false;
  const isLiveOrLanded = (t.tileState === "live" && t.isLive === true) || t.tileState === "landed";
  if (!isLiveOrLanded) return false;
  if (t.pieces.length === 0) return t.pieceCount > 0 && t.builtCount >= t.pieceCount;
  return t.pieces.every(p => !p.hold && (p.state === "live" || p.state === "built"));
}

export function indexFloorTilesForStaleCheck(mapTiles: readonly FloorMapTile[]): FloorComingTileIndex {
  const tilesByRowKey = new Map<string, FloorMapTile[]>();
  const tilesByPromiseExact = new Map<string, FloorMapTile[]>();
  const tilesByPromiseBare = new Map<string, FloorMapTile[]>();
  const tilePromiseRevs = new Map<string, Set<string>>();
  const pushUniqueTile = (map: Map<string, FloorMapTile[]>, k: string, tile: FloorMapTile) => {
    if (!k) return;
    const list = map.get(k);
    if (list) {
      if (!list.includes(tile)) list.push(tile);
    } else {
      map.set(k, [tile]);
    }
  };
  for (const t of mapTiles) {
    if (clean(t.rowKey)) pushUniqueTile(tilesByRowKey, clean(t.rowKey), t);
    for (const p of t.pieces) {
      if (clean(p.rowKey)) pushUniqueTile(tilesByRowKey, clean(p.rowKey), t);
    }
    const pmTile = /^promise:(.+)$/i.exec(clean(t.key));
    if (pmTile) {
      const rawProm = low(pmTile[1]);
      const bare = normPromiseKey(rawProm);
      pushUniqueTile(tilesByPromiseExact, rawProm, t);
      pushUniqueTile(tilesByPromiseBare, bare, t);
      const rev = /@(\d+|\?)$/.exec(rawProm)?.[1] ?? "";
      let revs = tilePromiseRevs.get(bare);
      if (!revs) { revs = new Set(); tilePromiseRevs.set(bare, revs); }
      revs.add(rev);
    }
  }
  return { tilesByRowKey, tilesByPromiseExact, tilesByPromiseBare, tilePromiseRevs };
}

const tileMatchesComingRev = (t: FloorMapTile, pid: string, explicitRev: string): boolean => {
  if (!pid) return true;
  const pmTile = /^promise:(.+)$/i.exec(clean(t.key));
  if (pmTile) {
    const rawTileProm = low(pmTile[1]);
    // A tile belonging to a different promise can never match this promise row, regardless of revision.
    if (normPromiseKey(rawTileProm) !== pid) return false;
    if (!explicitRev) return true;
    const tileRev = /@(\d+|\?)$/.exec(rawTileProm)?.[1] ?? "";
    if (tileRev) return tileRev === explicitRev;
    // An unversioned tile key (single-rev collapse) cannot prove a newer revision (> 1) finished.
    return Number(explicitRev) <= 1;
  }
  if (!explicitRev) return true;
  // A non-promise tile (e.g. feature:<name>) has no revision evidence and cannot prove a newer revision (> 1) finished.
  return Number(explicitRev) <= 1;
};

/**
 * Shared revision-aware check for whether a coming/approved row sits solely on confirmed-finished
 * tile(s) with no open work or multiple revisions keeping it alive.
 */
export function isComingRowStaleOnFinishedTiles(opts: {
  rowKey: string;
  index: FloorComingTileIndex;
  promisesWithOpenWork?: ReadonlySet<string>;
  multipleRevPromiseIds?: ReadonlySet<string>;
}): boolean {
  const ck = clean(opts.rowKey);
  if (!ck) return false;
  const propMatch = /^proposal:[^:]+:[^:]+:(.+)$/i.exec(ck);
  const pm = propMatch ?? /^(?:work:)?(?:promise|proposal):(.+)$/i.exec(ck);
  const rawProm = pm ? low(pm[1]) : "";
  const pid = rawProm ? normPromiseKey(rawProm) : "";
  const explicitRev = rawProm ? (/@(\d+|\?)$/.exec(rawProm)?.[1] ?? "") : "";
  const hasExplicitRev = Boolean(explicitRev);
  const hasKnownNumericRev = /^\d+$/.test(explicitRev);
  // Guard promise-level rows before rowKey lookup so open work or queued revisions always stay visible.
  if (pid) {
    if (opts.promisesWithOpenWork?.has(pid)) return false;
    if (!hasKnownNumericRev) {
      if (opts.multipleRevPromiseIds?.has(pid)) return false;
      if ((opts.index.tilePromiseRevs.get(pid)?.size ?? 0) > 1) {
        const bareTiles = opts.index.tilesByPromiseBare.get(pid);
        if (!bareTiles?.length || !bareTiles.every(isTileConfirmedFinished)) return false;
      }
    }
  }
  const rowTiles = opts.index.tilesByRowKey.get(ck);
  if (rowTiles?.length) {
    const relevantTiles = pid ? rowTiles.filter(t => tileMatchesComingRev(t, pid, explicitRev)) : rowTiles;
    return relevantTiles.length > 0 && relevantTiles.every(isTileConfirmedFinished);
  }
  if (!pid) return false;
  if (hasExplicitRev) {
    const exactTiles = opts.index.tilesByPromiseExact.get(rawProm);
    return Boolean(exactTiles?.length && exactTiles.every(isTileConfirmedFinished));
  }
  const bareTiles = opts.index.tilesByPromiseBare.get(pid);
  return Boolean(bareTiles?.length && bareTiles.every(isTileConfirmedFinished));
}

export function formatSyncAge(lastSyncedMs: number | null, now: number, disconnected: boolean): string {
  if (lastSyncedMs === null || !Number.isFinite(lastSyncedMs)) {
    return disconnected ? "Not synced yet" : "Syncing…";
  }
  const ageMs = Math.max(0, now - lastSyncedMs);
  const label = ageMs < 5_000 ? "just now" : `${formatDurationShort(ageMs)} ago`;
  return disconnected ? `Last synced ${label}` : `Synced ${label}`;
}

function pluralizePermissionRequests(text: string): string {
  return text.replace(/\b(\d+)\s+permission request\(s\)/gi, (_m, n) =>
    `${n} permission request${Number(n) === 1 ? "" : "s"}`,
  );
}

const FLOOR_PLAIN_CODE_REASON: Record<string, string> = {
  PROMISE_UNAUTHORIZED: "Never started: its plan was not approved",
  DISPATCH_STALE: "The work changed before this run could start",
  CONTROLLER_STALE: "The wave run was replaced before this step finished",
  CONTROLLER_CHANGED: "The wave lane changed mode",
  LANE_NOT_OPEN: "The wave lane was not opened yet",
  SPEND_CAP: "Paused because the spending limit was reached",
  AUTHORITY_REQUIRED: "Waiting for your OK before it can start",
  OWNER_OK_STALE: "The plan changed after your OK and needs a fresh OK",
  INTEGRATION_BRANCH_CHECKED_OUT: "The shared branch is open in another folder",
  INTEGRATION_REF_UNREADABLE: "Could not read the shared branch",
  MERGE_AUTHORITY_MOVED: "The shared branch moved during merge",
  MERGE_GUARD_COLLISION: "Merge check collided with another run",
  MERGE_TXN_ABORTED: "The merge was aborted before finishing",
  MERGE_TIMEOUT: "Git timed out while merging",
  MERGE_GIT_ERROR: "Git failed while merging",
  MERGE_IN_PROGRESS: "A merge is still in progress",
  STALE_VERDICT: "The review verdict was for an older commit",
  VERDICT_CHANGED: "The review verdict changed before merging",
  INVALID_BRANCH: "Its branch name could not be used",
  INVALID_WORKER: "The assigned worker record was invalid",
  UNKNOWN_FAMILY: "Could not tell which model family wrote this",
  NO_UNIT_COMMIT: "No commit was found on the branch",
  OUTSIDE_REPO: "Its folder is outside the repository",
  WORKTREE_ROOT_REQUIRED: "Needs a managed worktree folder",
  WAVE_EPOCH_MISSING: "Missing wave binding metadata",
  WAVE_EPOCH_STALE: "Its wave binding is out of date",
  WAVE_WORK_SUPERSEDED: "Replaced by a newer run",
  WAVE_SPAWN_UNSETTLED: "Waiting for an earlier agent launch to settle",
  WAVE_MIGRATION_FAILED: "Wave state upgrade failed",
  WAVE_STORE_CONFLICT: "Wave state files disagree",
  WAVE_MIGRATION_REQUIRED: "Needs a server restart to upgrade wave state",
  WORKTREE_CREATE_FAILED: "Could not create its worktree folder",
  CREATE_WORK_FAILED: "Could not create the work record",
  RELEASE_PENDING: "Waiting for a pending release",
  DISPATCH_BUSY: "Another step is already running on this unit",
  BOOT_ID_REQUIRED: "Missing server boot identity",
};

const CODE_PREFIX_RE = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?::\s*|\s*·\s*|\s|$)/;

function floorOwnerReason(
  reason: unknown,
  reasonCode: unknown,
  opts?: { askOpen?: boolean },
): string {
  const code = clean(reasonCode).toUpperCase() || CODE_PREFIX_RE.exec(clean(reason))?.[1] || "";
  if (code === "PROMISE_UNAUTHORIZED" && !opts?.askOpen) {
    return FLOOR_PLAIN_CODE_REASON.PROMISE_UNAUTHORIZED;
  }
  if (code && code !== "PROMISE_UNAUTHORIZED" && FLOOR_PLAIN_CODE_REASON[code]) {
    return FLOOR_PLAIN_CODE_REASON[code];
  }
  return pluralizePermissionRequests(plainOwnerReason(reason as string | null | undefined, reasonCode as string | null | undefined, opts));
}

const RAW_MACHINE_LINE_RE = /^wave\s+unit\s+needs-owner\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;

function isRawMachineLine(text: string): boolean {
  if (/^(?:notStarted|neverStarted|doneNoCode)$/i.test(text)) return true;
  if (/^wave\s+unit\s+needs-owner\b/i.test(text)) return true;
  // Reject short/log-style checkpoint lines carrying bare ALL_CAPS_CODE identifiers.
  if (RAW_MACHINE_LINE_RE.test(text) && !/[.!?]$/.test(text)) return true;
  return false;
}

function isHumanText(raw: unknown): string | null {
  const safe = cleanFailureText(raw);
  if (!safe) return null;
  const cleaned = ownerText(safe);
  if (!cleaned) return null;
  const flat = pluralizePermissionRequests(cleaned.replace(/\s+/g, " ").trim());
  if (!flat) return null;
  // Reject bare machine-like tokens or raw status words.
  if (/^(?:ok|done|hold|park|idle|running|error|attention|finished|permission|failed|todo|queued|notstarted|neverstarted|donenocode)$/i.test(flat)) {
    return null;
  }
  if (isRawMachineLine(flat)) return null;
  return flat.length > 180 ? `${flat.slice(0, 179).trimEnd()}…` : flat;
}

function memberRoleWord(m: Member): string {
  if (m.kind === "lead") return "Lead";
  if (m.kind === "brainstorm") return "Buddy";
  if (m.agentType === "review") return "Reviewer";
  return "Builder";
}

function workerLabelForAgent(m: Member | undefined, fallbackProviders: readonly string[]): string | null {
  if (!m) {
    return fallbackProviders.length ? joinProviderNames(fallbackProviders) : null;
  }
  const role = memberRoleWord(m);
  const rawModel = clean(m.agent.model) || clean(m.agent.runtimeInfo?.model);
  const provider = formatProviderName(m.agent.provider) || (fallbackProviders[0] ?? "");
  const modelWord = rawModel ? formatShortModel(rawModel) : "";
  const who = modelWord || provider;
  return who ? `${role} · ${who}` : role;
}

function formatShortModel(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (/opus/i.test(s)) return "Opus";
  if (/sonnet/i.test(s)) return "Sonnet";
  if (/haiku/i.test(s)) return "Haiku";
  const family = lineageOfModel(s) || lineageOfModel(s.slice(s.lastIndexOf("/") + 1));
  if (family) return familyLabel(family);
  return s.length > 18 ? s.slice(0, 18) : s;
}

export function formatLastActiveLabel(lastActiveAt: number | null, now: number, stalled = false): string | null {
  if (lastActiveAt === null || !Number.isFinite(lastActiveAt)) return null;
  const ageMs = Math.max(0, now - lastActiveAt);
  if (!stalled && ageMs < 60_000) return "active now";
  return `last active ${formatDurationShort(ageMs)} ago`;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function formatStartedLabel(startedAt: number | null, now: number): string | null {
  if (startedAt === null || !Number.isFinite(startedAt)) return null;
  const s = etParts(startedAt);
  const n = etParts(now);
  const dayStartUtc = Date.UTC(s.year, s.month - 1, s.day);
  const nowDayUtc = Date.UTC(n.year, n.month - 1, n.day);
  const diffDays = Math.round((nowDayUtc - dayStartUtc) / 86_400_000);
  if (diffDays <= 0) return `Started ${formatEtTime(startedAt)} ET`;
  if (diffDays === 1) return "Started yesterday";
  const month = SHORT_MONTHS[s.month - 1] ?? String(s.month);
  return `Started ${month} ${s.day}`;
}

function parseMsOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function currentTurnStartedAt(
  agent: Member["agent"] | undefined,
  workIds: readonly string[],
  worksById: ReadonlyMap<string, SchedulerWork>,
  now: number,
): number | null {
  if (agent?.status !== "running") return null;
  const turnStart = parseMsOrNull(agent.activeTurn?.startedAt);
  if (turnStart !== null && turnStart <= now) return turnStart;
  const userMessage = parseMsOrNull(agent.lastUserMessageAt);
  let start = userMessage !== null && userMessage <= now ? userMessage : null;
  for (const id of workIds) {
    for (const attempt of worksById.get(id)?.dispatch?.attempts ?? []) {
      if (attempt?.agentId !== agent.id || attempt.outcome) continue;
      const dispatchedAt = parseMsOrNull(attempt.ts);
      if (dispatchedAt !== null && dispatchedAt <= now && (start === null || dispatchedAt > start)) start = dispatchedAt;
    }
  }
  return start;
}

const isUxReviewProfile = (raw: unknown): boolean => {
  const p = low(typeof raw === "string" ? raw : "");
  return Boolean(p) && (p === "ux review" || p === "ux reviewer" || /^ux[\s_-]*review/i.test(p));
};

function isReviewerMember(m: Member | undefined): boolean {
  if (!m) return false;
  const labels = (m.agent.labels ?? {}) as Record<string, string>;
  if (isUxReviewProfile(labels.profile) || isUxReviewProfile(labels.role)) return false;
  if (m.agentType === "review") return true;
  return low(labels.profile) === "review" || Boolean(clean(labels["vs.review-tip"]));
}

const MAX_FAILURE_INPUT_CHARS = 65_536;
const MAX_FAILURE_REASON_CHARS = 240;

/**
 * Redact secrets and cap length once where failure text enters Floor.
 * Reuses runner/redact-secrets.mjs so Unblock, Map tile, Inspect, and feed share cleaned text.
 */
export function cleanFailureText(raw: unknown): string {
  const s = typeof raw === "string" ? raw : "";
  if (!s.trim()) return "";
  const bounded = boundHeadText(s, MAX_FAILURE_INPUT_CHARS, { margin: 2048, mask: "[REDACTED]" });
  const redacted = bounded.early !== null
    ? bounded.early
    : redactSecrets(bounded.text, { mask: "[REDACTED]" });
  const flat = redacted.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  if (flat.length <= MAX_FAILURE_REASON_CHARS) return flat;
  const head = flat.slice(0, MAX_FAILURE_REASON_CHARS - 1);
  const cut = head.lastIndexOf(" ");
  return `${(cut > MAX_FAILURE_REASON_CHARS * 0.5 ? head.slice(0, cut) : head).trimEnd()}…`;
}

function firstSentence(text: string): string {
  const s = text.trim();
  if (!s) return "";
  const m = /^(.+?[.!?])(?:\s|$)/.exec(s);
  return (m ? m[1] : s).trim();
}

function compareNumeric(a: string, b: string): number {
  if (a === b) return 0;
  let i = 0;
  let j = 0;
  const la = a.length;
  const lb = b.length;
  while (i < la && j < lb) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(j);
    const da = ca >= 48 && ca <= 57;
    const db = cb >= 48 && cb <= 57;
    if (da && db) {
      let ia = i;
      while (ia < la && a.charCodeAt(ia) === 48) ia++;
      let ib = j;
      while (ib < lb && b.charCodeAt(ib) === 48) ib++;
      let ea = ia;
      while (ea < la && a.charCodeAt(ea) >= 48 && a.charCodeAt(ea) <= 57) ea++;
      let eb = ib;
      while (eb < lb && b.charCodeAt(eb) >= 48 && b.charCodeAt(eb) <= 57) eb++;
      const nla = ea - ia;
      const nlb = eb - ib;
      if (nla !== nlb) return nla - nlb;
      for (let k = 0; k < nla; k++) {
        const diff = a.charCodeAt(ia + k) - b.charCodeAt(ib + k);
        if (diff !== 0) return diff;
      }
      if (ea - i !== eb - j) return (ea - i) - (eb - j);
      i = ea;
      j = eb;
      continue;
    }
    const laChar = ca >= 65 && ca <= 90 ? ca + 32 : ca;
    const lbChar = cb >= 65 && cb <= 90 ? cb + 32 : cb;
    if (laChar !== lbChar) return laChar - lbChar;
    i++;
    j++;
  }
  return la - lb;
}

/** Label bare durations on Unblock rows so each timestamp explains itself. */
export function formatUnblockAgeLabel(kind: FloorUnblockKind, ageText: string | null): string | null {
  if (!ageText) return null;
  if (kind === "failed") return `stopped ${ageText} ago`;
  if (kind === "stalled") return `stalled ${ageText}`;
  if (kind === "paused") return `paused ${ageText}`;
  return `waiting ${ageText}`;
}

const NON_BUILDER_ROLE_RE = /^(?:(?:former|old)-)?(?:lead|brainstorm|buddy|overlord|digest|ux-review(?:er)?)$/i;

function isBuilderMember(m: Member | undefined): boolean {
  if (!m || isReviewerMember(m)) return false;
  const labels = (m.agent.labels ?? {}) as Record<string, string>;
  const role = low(labels.role);
  const profile = low(labels.profile);
  if (NON_BUILDER_ROLE_RE.test(role) || NON_BUILDER_ROLE_RE.test(profile)) return false;
  if (profile === "ux review" || profile === "ux reviewer" || /^ux[\s_-]+review/i.test(profile)) return false;
  return true;
}

function memberBranchOf(m: Member): string {
  const labels = (m.agent.labels ?? {}) as Record<string, string>;
  return low(labels["vs.review-branch"]) || low(labels.branch) || low(labels["vs.branch"]);
}

export type ReviewEvidenceEntry = {
  key: string;
  verdict: "pass" | "fail" | "unknown";
  branch: string;
  unit?: string;
  tip: string;
  assignedTip?: string;
  startedAt?: number;
  at: number;
  note?: string;
};

export type ReviewEvidenceIndex = {
  byBranch: Map<string, ReviewEvidenceEntry[]>;
  byUnitNoBranch: Map<string, ReviewEvidenceEntry[]>;
};

const attemptNote = (out: string, trunc: boolean): string | undefined =>
  trunc ? "Latest review was too long to read — still in review"
    : out === "unparseable" ? "Latest review verdict could not be read — still in review"
      : out === "passed" || out === "failed" ? undefined
        : "Latest review verdict is unknown — still in review";

/** Three independent review sources (each speaks only for itself): scheduler attempt, recorded verdict, listed reviewer. */
export function indexReviewEvidence(input: { matchedWorks: readonly SchedulerWork[]; allMembers: readonly Member[]; reviewVerdicts?: SchedulerStatus["reviewVerdicts"] }): ReviewEvidenceIndex {
  const byBranch = new Map<string, ReviewEvidenceEntry[]>();
  const byUnitNoBranch = new Map<string, ReviewEvidenceEntry[]>();
  const push = (map: Map<string, ReviewEvidenceEntry[]>, key: string, entry: ReviewEvidenceEntry) => {
    const list = map.get(key);
    if (list) list.push(entry); else map.set(key, [entry]);
  };
  const attemptById = new Map<string, { entry: ReviewEvidenceEntry; hasRecAt: boolean }>();
  const attemptAgents = new Set<string>();
  for (const w of input.matchedWorks) {
    const wId = low(w.workId), wBr = low((w.dispatch as { branch?: string } | undefined)?.branch);
    for (const [i, raw] of (w.dispatch?.attempts ?? []).entries()) {
      const att = raw as WorkDispatchAttempt & { id?: string; unit?: string; branch?: string; tip?: string; truncated?: boolean };
      if (!att || low(att.profile) !== "review") continue;
      const attId = clean(att.id), aid = clean(att.agentId);
      if (aid) attemptAgents.add(aid);
      const out = low(att.outcome), trunc = att.truncated === true || out === "truncated";
      const verdict: "pass" | "fail" | "unknown" = trunc ? "unknown" : out === "passed" ? "pass" : out === "failed" ? "fail" : "unknown";
      const note = attemptNote(out, trunc), unit = low(att.unit) || wId, attTs = parseMsOrNull(att.ts);
      const entry: ReviewEvidenceEntry = {
        key: attId || `attempt:${wId}:${i}`, verdict, branch: low(att.branch) || wBr,
        ...(unit ? { unit } : {}), tip: low(att.tip), at: attTs !== null && attTs > 0 ? attTs : 0, ...(note ? { note } : {}),
      };
      if (attId) attemptById.set(attId, { entry, hasRecAt: false });
      if (entry.branch) push(byBranch, entry.branch, entry); else if (entry.unit) push(byUnitNoBranch, entry.unit, entry);
    }
  }
  const membersById = new Map<string, Member["agent"]>();
  for (const m of input.allMembers) if (m?.agent?.id) membersById.set(m.agent.id, m.agent);
  const scopeOf = (agent: Member["agent"]) =>
    verifyReviewerChainScopeSync({ id: agent.id, agent, knownAgents: membersById, requireProvenance: false });
  const recordHasVerifiedOrdinaryScope = (rec: unknown): boolean => {
    const raw = (rec as { chainScope?: unknown } | null)?.chainScope;
    if (typeof raw === "string") return raw.trim().toLowerCase() === "ordinary";
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as { ok?: unknown; reason?: unknown; scope?: unknown };
      return obj.ok === true && (obj.reason === "ordinary" || obj.scope === "ordinary");
    }
    return false;
  };
  const seenRecords = new Set<string>();
  for (const [id, rec] of Object.entries(input.reviewVerdicts ?? {})) {
    if (!rec || typeof rec.line !== "string" || !rec.line.trim() || isUxReviewProfile(rec.profile) || isTargetVerdictRecord(rec)) continue;
    const memberAgent = membersById.get(id);
    const scope = memberAgent ? scopeOf(memberAgent) : null;
    if (scope?.reason === "target-scoped") continue;
    const rv = reviewVerdict(rec.line);
    if (!rv || rv.kind !== "code" || !low(rv.sha)) continue;
    if (rv.verdict === "PASS" && (scope ? !scope.ok : !recordHasVerifiedOrdinaryScope(rec))) continue;
    seenRecords.add(id);
    const recAttempt = clean(rec.attempt), doneAt = reviewVerdictDoneAt(rec);
    const validAt = typeof doneAt === "number" && Number.isFinite(doneAt) && doneAt >= 0 ? doneAt : undefined;
    if (recAttempt) {
      const target = attemptById.get(recAttempt);
      if (target) {
        if (validAt !== undefined && (!target.hasRecAt || validAt >= target.entry.at)) { target.entry.at = validAt; target.hasRecAt = true; }
        continue;
      }
    } else if (attemptAgents.has(id)) continue;
    const branch = low(rec.branch);
    if (!branch) continue;
    const unit = low(rec.unit), assignedTip = low(rec.assignedTip);
    const startedAt = typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) && rec.startedAt >= 0 ? rec.startedAt : undefined;
    push(byBranch, branch, {
      key: recAttempt || id, verdict: rv.verdict === "PASS" ? "pass" : "fail", branch,
      ...(unit ? { unit } : {}), tip: low(rv.sha), ...(assignedTip ? { assignedTip } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}), at: validAt ?? 0,
    });
  }
  for (const m of input.allMembers) {
    const id = m.agent.id;
    if (seenRecords.has(id) || attemptAgents.has(id) || !isReviewerMember(m) || scopeOf(m.agent).reason === "target-scoped") continue;
    const l = (m.agent.labels ?? {}) as Record<string, string>, schedAtt = clean(l["vs.scheduler-attempt"]);
    if (schedAtt && attemptById.has(schedAtt)) continue;
    const branch = low(l["vs.review-branch"]) || low(l.branch);
    if (!branch) continue;
    const unit = low(l.unit), assignedTip = low(l["vs.review-tip"]), startedAt = parseMsOrNull(m.agent.createdAt), isErr = m.agent.status === "error";
    push(byBranch, branch, {
      key: schedAtt || id, verdict: isErr ? "fail" : "unknown", branch,
      ...(unit ? { unit } : {}), tip: assignedTip, ...(assignedTip ? { assignedTip } : {}),
      ...(startedAt !== null && startedAt >= 0 ? { startedAt } : {}), at: reviewAttemptStartedAt(m),
      ...(isErr ? {} : { note: "Latest review verdict is unknown — still in review" }),
    });
  }
  return { byBranch, byUnitNoBranch };
}

function memberFailedReview(
  m: Member,
  reviewVerdicts?: SchedulerStatus["reviewVerdicts"],
  membersById?: Map<string, Member["agent"]>,
): boolean {
  const known = membersById ?? new Map([[m.agent.id, m.agent]]);
  if (verifyReviewerChainScopeSync({ id: m.agent.id, agent: m.agent, knownAgents: known, requireProvenance: false }).reason === "target-scoped") return false;
  if (m.agent.status === "error") return true;
  if (m.agent.status === "running") return false;
  const rec = reviewVerdicts?.[m.agent.id];
  if (!rec || typeof rec.line !== "string" || !rec.line.trim() || isTargetVerdictRecord(rec)) return false;
  return reviewVerdict(rec.line)?.verdict === "FAIL";
}

function hasBuildAttemptAfterReview(
  unitBranch: string,
  reviewStartAt: number,
  allMembers: readonly Member[],
  matchedWorks: readonly SchedulerWork[],
  matchingHistory: readonly NonNullable<NonNullable<FeatureGroupsExtra["history"]>["units"]>[number][],
  buildersByBranch?: ReadonlyMap<string, Member[]>,
): boolean {
  for (const h of matchingHistory) {
    if (typeof h.builtAt === "number" && Number.isFinite(h.builtAt) && h.builtAt > reviewStartAt) return true;
  }
  for (const w of matchedWorks) {
    const wb = low((w.dispatch as { branch?: string } | undefined)?.branch);
    if (wb && wb !== unitBranch) continue;
    for (const att of w.dispatch?.attempts ?? []) {
      const prof = low(att?.profile);
      if (prof !== "implement" && prof !== "write") continue;
      const attTs = parseMsOrNull(att.ts);
      if (attTs === null || attTs > reviewStartAt) return true;
    }
  }
  const builderList = buildersByBranch ? (buildersByBranch.get(unitBranch) ?? []) : allMembers;
  for (const m of builderList) {
    if (!buildersByBranch) {
      if (!isBuilderMember(m)) continue;
      const labels = (m.agent.labels ?? {}) as Record<string, string>;
      const mb = low(labels.branch) || low(labels["vs.branch"]);
      if (!mb || mb !== unitBranch) continue;
    }
    const started = parseMsOrNull(m.agent.createdAt);
    const finished = parseMsOrNull(m.agent.updatedAt) ?? parseMsOrNull((m.agent as { lastActivityAt?: unknown }).lastActivityAt);
    if (started === null || started > reviewStartAt) return true;
    if (finished !== null && finished > reviewStartAt) return true;
  }
  return false;
}

function tipsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const sa = low(a);
  const sb = low(b);
  if (!sa || !sb) return false;
  return sa.startsWith(sb) || sb.startsWith(sa);
}

const BOOKKEEPING_STEP_RE = /^(?:landed on origin\/|owner answered\b|merged\b|pushed\b|superseded\b|closed\b|retired\b)/i;

function isOwnJobPiece(
  p: FeaturePiece,
  row: FeatureRow,
  rowWorkIds: ReadonlySet<string>,
  rowAgentIds: ReadonlySet<string>,
): boolean {
  const title = clean(p.title);
  if (!title || BOOKKEEPING_STEP_RE.test(title)) return false;
  if (p.key === row.key || p.key.startsWith(`${row.key}#`)) return true;
  if (p.agentIds.some(id => rowAgentIds.has(id))) return true;
  return rowWorkIds.has(extractUnitKey(p.key));
}

function reviewAttemptStartedAt(m: Member): number {
  const a = m.agent as typeof m.agent & { lastPromptAt?: unknown };
  return parseMsOrNull(a.activeTurn?.startedAt)
    ?? parseMsOrNull(a.lastPromptAt)
    ?? parseMsOrNull(a.lastUserMessageAt)
    ?? parseMsOrNull(a.createdAt)
    ?? 0;
}

function plainStepTitle(raw: string): string {
  const cleaned = ownerText(raw) || clean(raw);
  return cleaned.replace(/\s+/g, " ").trim();
}

const WAITING_REASON_CODES = new Set([
  "PROMISE_UNAUTHORIZED",
  "PROMISE_STALE",
  "AUTHORITY_REQUIRED",
  "OWNER_OK_STALE",
  "WAITING_OK",
]);
const PAUSED_REASON_CODES = new Set([
  "ORPHANED",
  "INTEGRATION_BRANCH_CHECKED_OUT",
  "LANE_NOT_OPEN",
  "SPEND_CAP",
  "CONTROLLER_CHANGED",
  "RELEASE_PENDING",
  "WAVE_SPAWN_UNSETTLED",
  "MERGE_IN_PROGRESS",
  "DISPATCH_BUSY",
]);
const REAL_FAILURE_CODES = new Set([
  "RETRY_CAP",
  "SPAWN_UNCONFIRMED",
  "DISPATCH_STALE",
  "CONTROLLER_STALE",
  "INTEGRATION_FOREIGN",
  "INTEGRATION_REF_UNREADABLE",
  "MERGE_AUTHORITY_MOVED",
  "MERGE_GUARD_COLLISION",
  "MERGE_TXN_ABORTED",
  "MERGE_TIMEOUT",
  "MERGE_GIT_ERROR",
  "DIRTY_CHECKOUT",
  "NON_FF",
  "RECEIPT_MISMATCH",
  "STALE_BRANCH",
  "STALE_VERDICT",
  "VERDICT_CHANGED",
  "OPEN_FINDINGS",
  "REVIEW_NOT_INDEPENDENT",
  "INVALID_BRANCH",
  "INVALID_WORKER",
  "UNKNOWN_FAMILY",
  "NO_UNIT_COMMIT",
  "OUTSIDE_REPO",
  "WORKTREE_ROOT_REQUIRED",
  "WAVE_EPOCH_MISSING",
  "WAVE_EPOCH_STALE",
  "WAVE_WORK_SUPERSEDED",
  "WAVE_MIGRATION_FAILED",
  "WAVE_STORE_CONFLICT",
  "WAVE_MIGRATION_REQUIRED",
  "WORKTREE_CREATE_FAILED",
  "CREATE_WORK_FAILED",
  "BOOT_ID_REQUIRED",
]);
const UNKNOWN_FAILURE_CODE_RE = /(?:_FAILED|_ERROR|_TIMEOUT|_MISMATCH|_ABORTED|_COLLISION|_FOREIGN|_INVALID|_UNCONFIRMED|_STALE)$/;
const NON_READY_WORK_STATE_SET = new Set([
  "failed",
  "error",
  "errored",
  "blocked",
  "parked",
  "held",
  "cancelled",
  "canceled",
  "retired",
]);
/** Terminal-dead TASKS.json / unit statuses that must never appear in Coming. */
export const TERMINAL_DEAD_TASK_STATES = new Set([
  "superseded",
  "cancelled",
  "canceled",
  "dropped",
  "obsolete",
  "archived",
  "done",
  "completed",
]);
export function isTerminalDeadTaskState(state: unknown): boolean {
  const st = low(state);
  return Boolean(st && TERMINAL_DEAD_TASK_STATES.has(st));
}
// Terminal/active/failure states that never belong in Next at all.
// Held, parked, paused, owner-waiting, dependency-blocked, and unknown states DO stay in the Next split
// (outside Ready) so nothing is silently dropped or miscounted as Ready.
const EXCLUDED_FROM_NEXT_SPLIT_STATE_SET = new Set([
  ...TERMINAL_DEAD_TASK_STATES,
  "live",
  "landed",
  "merged",
  "published",
  "running",
  "active",
  "review",
  "in-review",
  "in-progress",
  "started",
  "evidence-ready",
  "built",
  "retired",
  "closed",
  "failed",
  "error",
  "errored",
]);
const RESOLVED_DEP_STATE_SET = new Set([
  "done",
  "live",
  "landed",
  "merged",
  "published",
]);
const KNOWN_READY_NEXT_STATE_SET = new Set([
  "todo",
  "queued",
  "planned",
  "approved",
  "awaiting-start",
  "ready",
  "notstarted",
  "idle",
]);
const HELD_NEXT_STATE_SET = new Set([
  "held",
  "parked",
  "paused",
]);
const OWNER_NEXT_STATE_SET = new Set([
  "needs-owner",
  "waiting-owner",
  "awaiting-owner",
]);

/** Single shared classifier for Next split buckets (idea-4809).
 * Precedence: owner > held > waiting (unresolved deps) > unknown > ready.
 * "ready" requires a known pending/approved state, no hold, no owner ask, and zero unresolved deps. */
export function classifyFloorNextItem(input: FloorNextClassifyInput): FloorNextBucket {
  const st = low(input.rawState);
  if (input.awaitingOwnerOk || input.hasOwnerAsk || OWNER_NEXT_STATE_SET.has(st)) {
    return "owner";
  }
  if (input.hold || HELD_NEXT_STATE_SET.has(st)) {
    return "held";
  }
  if ((input.unresolvedDeps?.length ?? 0) > 0) {
    return "waiting";
  }
  if (input.stateUnknown) {
    return "unknown";
  }
  if (st && KNOWN_READY_NEXT_STATE_SET.has(st)) {
    return "ready";
  }
  if (!st && input.isApproved) {
    return "ready";
  }
  return "unknown";
}
const NO_PICKUP_REASON_RE = /^nobody has picked it up again\.?$/i;
const NO_REASON_RECORDED_TEXT = "Stopped with an error";

function isPlaceholderReason(raw: string): boolean {
  const s = clean(raw);
  if (!s) return true;
  if (/^(?:error|failed|no reason recorded|no reason was recorded|stopped with an error)$/i.test(s)) return true;
  if (NO_PICKUP_REASON_RE.test(s)) return true;
  return false;
}

function classifyPlainFailureText(raw: string): string | null {
  const s = cleanFailureText(raw);
  if (isPlaceholderReason(s)) return null;
  const code = CODE_PREFIX_RE.exec(s)?.[1] || (/^[A-Z][A-Z0-9_]{2,}$/.test(s) ? s : "");
  if (code && FLOOR_PLAIN_CODE_REASON[code]) return FLOOR_PLAIN_CODE_REASON[code];
  const mapped = floorOwnerReason(s, code || undefined);
  if (!isPlaceholderReason(mapped)) {
    const cleanedMapped = cleanFailureText(firstSentence(mapped));
    const humanMapped = isHumanText(cleanedMapped);
    if (humanMapped) return humanMapped.charAt(0).toUpperCase() + humanMapped.slice(1);
  }
  const sentence = firstSentence(s);
  const human = isHumanText(sentence);
  if (human) return human.charAt(0).toUpperCase() + human.slice(1);
  if (sentence && !isPlaceholderReason(sentence) && !/^[A-Z][A-Z0-9_]{2,}$/.test(sentence)) {
    return sentence.charAt(0).toUpperCase() + sentence.slice(1);
  }
  return null;
}

type WorkDispatchAttempt = NonNullable<NonNullable<SchedulerWork["dispatch"]>["attempts"]>[number];

/** Return the work's latest non-review attempt only if its recorded outcome is a failure. */
function latestFailedWorkAttempt(work: SchedulerWork | undefined): WorkDispatchAttempt | null {
  const attempts = work?.dispatch?.attempts;
  if (!Array.isArray(attempts) || attempts.length === 0) return null;
  let latest: WorkDispatchAttempt | null = null;
  let latestTs = -1;
  for (const att of attempts) {
    if (!att || low(att.profile) === "review") continue;
    const ts = parseMsOrNull(att.ts) ?? 0;
    if (ts >= latestTs) {
      latestTs = ts;
      latest = att;
    }
  }
  const out = low(latest?.outcome);
  return out === "failed" || out === "error" ? latest : null;
}

function rowHasRecordedFailure(
  row: FeatureRow,
  agentsById: ReadonlyMap<string, Member>,
  worksById: ReadonlyMap<string, SchedulerWork>,
): boolean {
  if (row.state === "errored" || row.stopped) return true;
  if ((row.errors?.length ?? 0) > 0) return true;
  for (const id of row.agentIds ?? []) {
    if (agentsById.get(id)?.agent.status === "error") return true;
  }
  for (const wid of row.workIds ?? []) {
    if (latestFailedWorkAttempt(worksById.get(low(wid)))) return true;
  }
  return false;
}

type DismissedFilter = { activeAgentIds: ReadonlySet<string>; activeWorkIds: ReadonlySet<string> };

function resolveFloorRowReason(
  row: FeatureRow,
  kind: FloorUnblockKind,
  agentsById: ReadonlyMap<string, Member>,
  worksById: ReadonlyMap<string, SchedulerWork>,
  opts?: { includeAsk?: boolean; dismissedFilter?: DismissedFilter },
): string | null {
  const includeAsk = opts?.includeAsk !== false;
  const df = opts?.dismissedFilter;
  const hasOpenAsk = Boolean(row.ask) || (row.actionableItems?.length ?? 0) > 0;
  // 1. Recorded code first (explicit failure codes win over generic worker text).
  const codes = extractReasonCodesForRow(row, worksById, df);
  if (kind === "failed") {
    for (const c of codes) {
      if ((REAL_FAILURE_CODES.has(c) || UNKNOWN_FAILURE_CODE_RE.test(c)) && FLOOR_PLAIN_CODE_REASON[c]) {
        return FLOOR_PLAIN_CODE_REASON[c];
      }
    }
  }
  for (const c of codes) {
    if (c === "PROMISE_UNAUTHORIZED" && hasOpenAsk && includeAsk) continue;
    if (FLOOR_PLAIN_CODE_REASON[c]) return FLOOR_PLAIN_CODE_REASON[c];
  }
  // 2. Then a real recorded ask (when included).
  if (includeAsk) {
    const askText = isHumanText(row.actionableItems?.[0]?.text) ?? isHumanText(row.ask?.text);
    if (askText) return askText;
  }
  // 3. Then the cleaned first sentence.
  if (kind === "failed") {
    const candidates: string[] = [];
    for (const e of row.errors ?? []) {
      if (df && (!clean(e?.id) || !df.activeAgentIds.has(clean(e.id)))) continue;
      if (clean(e?.reason)) candidates.push(cleanFailureText(e.reason));
    }
    if ((!df || (clean(row.dismissAgent?.id) && df.activeAgentIds.has(clean(row.dismissAgent!.id)))) && clean(row.dismissAgent?.reason)) {
      candidates.push(cleanFailureText(row.dismissAgent!.reason));
    }
    for (const id of row.agentIds ?? []) {
      if (df && !df.activeAgentIds.has(id)) continue;
      const a = agentsById.get(id)?.agent;
      if (a?.status === "error" && clean(a.lastError)) candidates.push(cleanFailureText(a.lastError));
    }
    for (const wid of row.workIds ?? []) {
      if (df && !df.activeWorkIds.has(low(wid))) continue;
      const w = worksById.get(low(wid));
      if (!w) continue;
      for (const v of [w.retired?.reasonCode, w.retired?.reason, w.blockReason, w.dispatch?.reason]) {
        if (clean(v)) candidates.push(cleanFailureText(v));
      }
    }
    if (!df && clean(row.reason)) candidates.push(cleanFailureText(row.reason));
    for (const id of row.agentIds ?? []) {
      if (df && !df.activeAgentIds.has(id)) continue;
      const msg = clean(agentsById.get(id)?.agent.lastError);
      if (msg) candidates.push(cleanFailureText(msg));
    }
    for (const c of candidates) {
      const plain = classifyPlainFailureText(c);
      if (plain) return plain;
    }
    return NO_REASON_RECORDED_TEXT;
  }
  const cleaned = cleanFailureText(firstSentence(floorOwnerReason(row.reason, row.reasonCode, { askOpen: hasOpenAsk && includeAsk })));
  return cleaned || null;
}

function extractReasonCodesForRow(
  row: FeatureRow,
  worksById: ReadonlyMap<string, SchedulerWork>,
  dismissedFilter?: DismissedFilter,
): string[] {
  const out: string[] = [];
  const pushCode = (raw: unknown) => {
    const s = clean(raw);
    if (!s) return;
    if (s.toLowerCase() === "waiting-ok") {
      out.push("WAITING_OK");
      return;
    }
    const m = CODE_PREFIX_RE.exec(s);
    if (m) out.push(m[1]);
    else if (/^[A-Z][A-Z0-9_]{2,}$/.test(s)) out.push(s);
  };
  if (!dismissedFilter) {
    pushCode(row.reasonCode);
    pushCode(row.reason);
  }
  for (const id of row.workIds ?? []) {
    if (dismissedFilter && !dismissedFilter.activeWorkIds.has(low(id))) continue;
    const w = worksById.get(low(id));
    if (!w) continue;
    pushCode(w.retired?.reasonCode);
    pushCode(w.retired?.reason);
    pushCode(w.dispatch?.reason);
    pushCode(w.blockReason);
  }
  return [...new Set(out)];
}

function classifyStoppedRow(
  row: FeatureRow,
  worksById: ReadonlyMap<string, SchedulerWork>,
  hasAgentError = false,
): { kind: "waiting" | "paused" | "failed"; tag: "WAITING FOR YOU" | "PAUSED" | "STOPPED" | "FAILED"; badge: "Waiting for you" | "Paused" | "Stopped" | "Failed" } {
  const codes = extractReasonCodesForRow(row, worksById);
  const hasRealAsk = Boolean(row.ask) || (row.actionableItems?.length ?? 0) > 0;
  if (codes.includes("PROMISE_UNAUTHORIZED") && !hasRealAsk) {
    return { kind: "paused", tag: "STOPPED", badge: "Stopped" };
  }
  if (codes.some(c => REAL_FAILURE_CODES.has(c) || UNKNOWN_FAILURE_CODE_RE.test(c))) {
    return { kind: "failed", tag: "FAILED", badge: "Failed" };
  }
  if (codes.some(c => WAITING_REASON_CODES.has(c))) {
    return { kind: "waiting", tag: "WAITING FOR YOU", badge: "Waiting for you" };
  }
  const reasonText = floorOwnerReason(row.reason, row.reasonCode);
  if (codes.some(c => PAUSED_REASON_CODES.has(c)) || row.hold || /^hold\s*:/i.test(clean(row.reason))) {
    return { kind: "paused", tag: "PAUSED", badge: "Paused" };
  }
  const isParkedWork = (row.workIds ?? []).some(id => {
    const w = worksById.get(low(id));
    return low(w?.state) === "parked" || low(w?.retired?.outcome) === "parked";
  });
  if (!isParkedWork && (row.errors.length > 0 || row.dismissAgent || (!row.stopped && hasAgentError))) {
    return { kind: "failed", tag: "FAILED", badge: "Failed" };
  }
  // Stopped / no-pickup rows (including parked work with stale errored agents) fail ONLY with an explicit failure reason code.
  // "Nobody has picked it up again" with no such code is always PAUSED, regardless of roster state.
  if (row.stopped || (clean(row.reason) !== "" && NO_PICKUP_REASON_RE.test(reasonText))) {
    return { kind: "paused", tag: "PAUSED", badge: "Paused" };
  }
  if (row.errors.length > 0 || row.dismissAgent || hasAgentError || (clean(row.reason) !== "" && reasonText)) {
    return { kind: "failed", tag: "FAILED", badge: "Failed" };
  }
  return { kind: "paused", tag: "PAUSED", badge: "Paused" };
}

export type HistoryUnitRecord = NonNullable<NonNullable<FeatureGroupsExtra["history"]>["units"]>[number];
export type HistoryUnitIndex = {
  byUnit: Map<string, HistoryUnitRecord[]>;
  byWorkId: Map<string, HistoryUnitRecord[]>;
  bySha: Map<string, HistoryUnitRecord[]>;
  shortSha: HistoryUnitRecord[];
};

export function indexHistoryUnits(historyUnits: readonly HistoryUnitRecord[]): HistoryUnitIndex {
  const byUnit = new Map<string, HistoryUnitRecord[]>();
  const byWorkId = new Map<string, HistoryUnitRecord[]>();
  const bySha = new Map<string, HistoryUnitRecord[]>();
  const shortSha: HistoryUnitRecord[] = [];
  const push = (map: Map<string, HistoryUnitRecord[]>, key: string, rec: HistoryUnitRecord) => {
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    arr.push(rec);
  };
  for (const u of historyUnits) {
    const unit = low(u.unit);
    if (unit) push(byUnit, unit, u);
    const workId = low(u.workId);
    if (workId) push(byWorkId, workId, u);
    const sha = low(u.landedSha);
    if (sha.length >= 7) push(bySha, sha.slice(0, 7), u);
    else if (sha) shortSha.push(u);
  }
  return { byUnit, byWorkId, bySha, shortSha };
}

function lookupHistoryUnits(
  index: HistoryUnitIndex | undefined,
  historyUnits: readonly HistoryUnitRecord[],
  exactIds: ReadonlySet<string>,
  shaLow: string,
): HistoryUnitRecord[] {
  if (!index) {
    return historyUnits.filter(u =>
      (low(u.unit) !== "" && exactIds.has(low(u.unit)))
      || (low(u.workId) !== "" && exactIds.has(low(u.workId)))
      || (shaLow !== "" && low(u.landedSha) !== "" && tipsMatch(u.landedSha, shaLow)),
    );
  }
  const seen = new Set<HistoryUnitRecord>();
  const out: HistoryUnitRecord[] = [];
  const addAll = (list: readonly HistoryUnitRecord[] | undefined) => {
    if (!list) return;
    for (const rec of list) {
      if (seen.has(rec)) continue;
      seen.add(rec);
      out.push(rec);
    }
  };
  for (const id of exactIds) {
    addAll(index.byUnit.get(id));
    addAll(index.byWorkId.get(id));
  }
  if (shaLow) {
    if (shaLow.length >= 7) {
      for (const rec of index.bySha.get(shaLow.slice(0, 7)) ?? []) {
        if (!seen.has(rec) && tipsMatch(rec.landedSha, shaLow)) { seen.add(rec); out.push(rec); }
      }
    } else {
      for (const [prefix, list] of index.bySha) {
        if (!prefix.startsWith(shaLow)) continue;
        for (const rec of list) {
          if (!seen.has(rec) && tipsMatch(rec.landedSha, shaLow)) { seen.add(rec); out.push(rec); }
        }
      }
    }
    for (const rec of index.shortSha) {
      if (!seen.has(rec) && tipsMatch(rec.landedSha, shaLow)) { seen.add(rec); out.push(rec); }
    }
  }
  return out;
}

export type UnitTruthState = "live" | "landed" | "waiting-restart" | "ready" | "review-failed" | "needs-review" | "blocked";
export type UnitTruth = {
  unitKey: string; branch: string; writerTip: string;
  isLanded: boolean; isLive: boolean; inRunningUnknown: boolean; isWaitingRestart: boolean;
  isClosedOrBlocked: boolean; verdict: "pass" | "fail" | "none"; isReady: boolean; state: UnitTruthState;
  reviewNote?: string;
};
export type UnitTruthInput = {
  pieceKey: string;
  pieceState?: FeaturePiece["state"];
  row?: FeatureRow;
  planUnit?: { id: string; status: string; branch: string; inRunningVersion?: boolean | "unknown" };
  matchedWorks: readonly SchedulerWork[];
  historyUnits: readonly HistoryUnitRecord[];
  historyIndex?: HistoryUnitIndex;
  runningVersionState?: "checked" | "unknown" | "not-applicable";
  workRunning?: Readonly<Record<string, boolean | "unknown">>;
  workRunningByKey?: ReadonlyMap<string, boolean | "unknown">;
  allMembers: readonly Member[];
  buildersByBranch?: ReadonlyMap<string, Member[]>;
  worksById?: ReadonlyMap<string, SchedulerWork>;
  branchUnitCount?: number;
  pieceAgentIds?: readonly string[];
  reviewVerdicts?: SchedulerStatus["reviewVerdicts"];
  reviewVerdictsStale?: boolean;
  evidenceIndex: ReviewEvidenceIndex;
};

export function extractUnitKey(pieceKey: string): string {
  return low(/(?:#|unit:|work:|next:[^:]*:|wt:[^/]+\/)([^#/]+)$/i.exec(pieceKey)?.[1] ?? pieceKey);
}

/** Single strict summary for Map tiles, Live counts, Ready, What finished, and inspectors. */
export function summarizeUnitTruths(truths: readonly UnitTruth[]): {
  allLive: boolean;
  allLanded: boolean;
  hasWaitingRestart: boolean;
  hasUnknown: boolean;
  hasFailedReview: boolean;
  hasBlocked: boolean;
  isLive: boolean;
  label: "Live" | "Waiting for restart" | "Landed" | "Review failed" | "Blocked" | "Built, not live";
  tone: FloorTileTone;
} {
  const allLive = truths.length > 0 && truths.every(u => u.state === "live");
  const allLanded = truths.length > 0 && truths.every(u => u.isLanded);
  const hasWaitingRestart = truths.some(u => u.isWaitingRestart);
  const hasUnknown = truths.some(u => u.inRunningUnknown);
  const hasFailedReview = truths.some(u => u.state === "review-failed");
  const hasBlocked = truths.some(u => u.state === "blocked");
  if (allLive) return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: true, label: "Live", tone: "live" };
  if (hasWaitingRestart && allLanded) return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: false, label: "Waiting for restart", tone: "planned" };
  if (allLanded) return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: false, label: "Landed", tone: "planned" };
  if (hasFailedReview) return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: false, label: "Review failed", tone: "blocked" };
  if (hasBlocked) return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: false, label: "Blocked", tone: "blocked" };
  if (hasWaitingRestart) return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: false, label: "Waiting for restart", tone: "planned" };
  if (hasUnknown) return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: false, label: "Landed", tone: "planned" };
  return { allLive, allLanded, hasWaitingRestart, hasUnknown, hasFailedReview, hasBlocked, isLive: false, label: "Built, not live", tone: "built" };
}

/** Single strict source of truth for Ready, Project Map tiles/counts, Unblock, What finished, and inspectors. */
export function evaluateUnitTruth(input: UnitTruthInput): UnitTruth {
  const { pieceKey, pieceState, row, planUnit, matchedWorks, historyUnits, historyIndex, runningVersionState, workRunning, workRunningByKey, allMembers, buildersByBranch, worksById, branchUnitCount, pieceAgentIds, reviewVerdicts, reviewVerdictsStale, evidenceIndex } = input;
  const unitKey = extractUnitKey(pieceKey);
  const exactIds = new Set([unitKey, ...matchedWorks.map(w => low(w.workId))].filter(Boolean));
  let unitBranch = low(planUnit?.branch) || low(matchedWorks.map(w => clean((w.dispatch as { branch?: string } | undefined)?.branch)).find(Boolean));
  const shaKey = /^sha:([0-9a-f]{7,40})$/i.exec(pieceKey)?.[1];
  const shaLow = shaKey ? low(shaKey) : "";
  const matchingHistory = lookupHistoryUnits(historyIndex, historyUnits, exactIds, shaLow);
  const maxLandedAt = Math.max(0, ...matchingHistory.map(u => u.landedAt ?? 0));
  const maxBuiltAt = Math.max(0, ...matchingHistory.map(u => u.builtAt ?? 0));
  const hasUnmergedCommit = maxBuiltAt > maxLandedAt;
  const landingRecs = maxLandedAt > 0 ? matchingHistory.filter(u => (u.landedAt ?? 0) === maxLandedAt) : [];
  const workMerged = matchedWorks.length > 0 && matchedWorks.every(w => w.publish?.state === "published" || w.retired?.outcome === "merged");
  const isLanded = !hasUnmergedCommit && (maxLandedAt > 0 || workMerged || pieceState === "live");
  const workRunValues: (boolean | "unknown")[] = [];
  if (workRunningByKey) {
    for (const id of exactIds) {
      const v = workRunningByKey.get(id);
      if (v === true || v === false || v === "unknown") workRunValues.push(v);
    }
  } else if (workRunning) {
    for (const [k, v] of Object.entries(workRunning)) {
      if (exactIds.has(low(k)) && (v === true || v === false || v === "unknown")) workRunValues.push(v);
    }
  }
  const knownRunBools: boolean[] = [];
  if (typeof planUnit?.inRunningVersion === "boolean") knownRunBools.push(planUnit.inRunningVersion);
  for (const v of workRunValues) if (typeof v === "boolean") knownRunBools.push(v);
  for (const u of landingRecs) if (typeof u.inRunningVersion === "boolean") knownRunBools.push(u.inRunningVersion);
  const hasExplicitUnknown = planUnit?.inRunningVersion === "unknown"
    || workRunValues.includes("unknown")
    || landingRecs.some(u => u.inRunningVersion === "unknown");
  const runningState: true | false | "unknown" = knownRunBools.includes(false)
    ? false
    : knownRunBools.includes(true)
      ? true
      : runningVersionState === "not-applicable" && !hasExplicitUnknown
        ? true
        : "unknown";
  const isLive = isLanded && runningState === true;
  const isWaitingRestart = isLanded && runningState === false;
  const inRunningUnknown = isLanded && runningState === "unknown";
  const stoppedKind = row && (row.state === "errored" || row.stopped) ? classifyStoppedRow(row, worksById ?? new Map()).kind : null;
  const isClosedOrBlocked =
    (!!row && (row.state === "needs-owner" || row.hold || stoppedKind === "failed" || stoppedKind === "waiting" || (!row.stopped && row.errors.length > 0)))
    || matchedWorks.some(w => (w as SchedulerWork & { superseded?: boolean }).superseded === true || isClosedWork(w) || NON_READY_WORK_STATE_SET.has(low(w.state)) || low(w.dispatch?.status) === "needs-owner");

  // Build tip strictly from writer/build provenance — never from a review attempt's own tip.
  let writerTip = "", lastWriterTip = "", lastWriterAttAt = -1, latestWriterAt = hasUnmergedCommit ? maxBuiltAt : 0;
  for (const w of matchedWorks) {
    const provSha = [...(w.writerProvenance ?? [])].reverse().map(v => low(v?.sha)).find(Boolean);
    if (provSha) writerTip = provSha;
    for (const att of w.dispatch?.attempts ?? []) {
      const prof = low(att?.profile);
      if (prof !== "implement" && prof !== "write") continue;
      const attTs = parseMsOrNull(att.ts) ?? 0;
      if (attTs > latestWriterAt) latestWriterAt = attTs;
      const attTip = low((att as { tip?: string }).tip);
      if (attTip && attTs >= lastWriterAttAt) { lastWriterAttAt = attTs; lastWriterTip = attTip; }
    }
  }
  if (!writerTip) writerTip = lastWriterTip;

  if (!writerTip && !unitBranch && unitKey) {
    const linkedIds = new Set([...(pieceAgentIds ?? []), ...(row?.agentIds ?? [])]);
    const branchCands = new Set<string>();
    for (const id of linkedIds) {
      const m = allMembers.find(x => x.agent.id === id);
      const mb = m ? memberBranchOf(m) : "";
      if (mb) branchCands.add(mb);
    }
    if (branchCands.size === 1) unitBranch = [...branchCands][0];
  }

  const verdicts: { verdict: "pass" | "fail" | "unknown"; at: number; note?: string }[] = [];
  let hasSharedBranchFail = false;
  if (unitKey && unitBranch) {
    const noBr = evidenceIndex.byUnitNoBranch.get(unitKey);
    const branchEntries = noBr
      ? [...(evidenceIndex.byBranch.get(unitBranch) ?? []), ...noBr]
      : (evidenceIndex.byBranch.get(unitBranch) ?? []);
    for (const entry of branchEntries) {
      const entryBranch = entry.branch || (noBr?.includes(entry) ? unitBranch : "");
      if (!entryBranch || entryBranch !== unitBranch) continue;
      if (entry.unit && entry.unit !== unitKey) continue;
      if (!entry.tip || (entry.assignedTip && !tipsMatch(entry.assignedTip, entry.tip))) continue;
      if (writerTip && !tipsMatch(entry.tip, writerTip)) continue;
      if (!entry.unit && branchUnitCount !== 1) {
        if (entry.verdict === "fail" && (writerTip || !hasBuildAttemptAfterReview(unitBranch, entry.at, allMembers, matchedWorks, matchingHistory, buildersByBranch))) {
          hasSharedBranchFail = true;
        }
        continue;
      }
      if (!writerTip) {
        if (entry.verdict === "pass") {
          if (entry.startedAt === undefined || hasBuildAttemptAfterReview(unitBranch, entry.startedAt, allMembers, matchedWorks, matchingHistory, buildersByBranch)) continue;
          verdicts.push({ verdict: "pass", at: entry.at });
        } else if (entry.verdict === "fail") {
          if (hasBuildAttemptAfterReview(unitBranch, entry.at, allMembers, matchedWorks, matchingHistory, buildersByBranch)) continue;
          verdicts.push({ verdict: "unknown", at: entry.at, note: "Latest recorded verdict failed — still in review" });
        } else {
          if (hasBuildAttemptAfterReview(unitBranch, entry.startedAt ?? entry.at, allMembers, matchedWorks, matchingHistory, buildersByBranch)) continue;
          verdicts.push({ verdict: "unknown", at: entry.at, note: entry.note });
        }
      } else {
        verdicts.push({ verdict: entry.verdict, at: entry.at, ...(entry.note ? { note: entry.note } : {}) });
      }
    }
  }
  const verdictRank = (v: "pass" | "fail" | "unknown"): number => (v === "fail" ? 0 : v === "unknown" ? 1 : 2);
  verdicts.sort((a, b) => (b.at !== a.at ? b.at - a.at : verdictRank(a.verdict) - verdictRank(b.verdict)));
  let latest = verdicts[0];
  if (hasSharedBranchFail && (!latest || latest.verdict === "pass")) {
    latest = { verdict: "unknown", at: 0, note: "Latest recorded verdict on this shared branch failed — still in review" };
  }
  let reviewNote = latest?.verdict === "unknown" ? (latest.note ?? "Latest review verdict is unknown — still in review") : undefined;
  let verdict: "pass" | "fail" | "none" = !latest
    ? "none"
    : latest.verdict === "fail"
      ? "fail"
      : latest.verdict === "unknown"
        ? "none"
        : latest.at > 0 && latestWriterAt > latest.at
          ? "none"
          : "pass";
  if ((reviewVerdicts === undefined || reviewVerdictsStale) && !isLanded && !isClosedOrBlocked && verdict !== "fail") {
    verdict = "none";
    const nonReviewState = pieceState === "notStarted" || pieceState === "neverStarted" || pieceState === "frozen" || pieceState === "waiting" || pieceState === "doneNoCode";
    if (!reviewNote && !nonReviewState) reviewNote = "Review results unavailable right now";
  }
  const isReady = !isLanded && !isClosedOrBlocked && verdict === "pass";
  const state: UnitTruthState = isLive ? "live" : isWaitingRestart ? "waiting-restart" : inRunningUnknown ? "landed" : isClosedOrBlocked ? "blocked" : verdict === "fail" ? "review-failed" : isReady ? "ready" : "needs-review";
  return { unitKey, branch: unitBranch, writerTip, isLanded, isLive, inRunningUnknown, isWaitingRestart, isClosedOrBlocked, verdict, isReady, state, ...(reviewNote ? { reviewNote } : {}) };
}

function reviewLoopForRow(
  row: FeatureRow,
  workIds: readonly string[],
  worksById: ReadonlyMap<string, SchedulerWork>,
  allMembers: readonly Member[],
  reviewVerdicts?: SchedulerStatus["reviewVerdicts"],
): { checkRound: number | null; failedChecks: number | null; checkLoopLabel: string | null } {
  let reviewAttempts = 0;
  let failedReviews = 0;
  const attemptIds = new Set<string>();
  const attemptAgents = new Set<string>();
  const unitKeys = new Set(workIds);
  const branches = new Set<string>();
  for (const wid of workIds) {
    const w = worksById.get(wid);
    const branch = low((w?.dispatch as { branch?: string } | undefined)?.branch);
    if (branch) branches.add(branch);
    const reviews = (w?.dispatch?.attempts ?? []).filter(a => low(a?.profile) === "review");
    for (const attempt of reviews) {
      const id = clean((attempt as WorkDispatchAttempt & { id?: string }).id);
      if (id) attemptIds.add(id);
      if (attempt.agentId) attemptAgents.add(attempt.agentId);
    }
    if (reviews.length > reviewAttempts) {
      reviewAttempts = reviews.length;
      failedReviews = reviews.filter(a => low(a.outcome) === "failed" || low(a.outcome) === "unparseable").length;
    }
  }

  const rowAgents = new Set(row.agentIds);
  for (const m of allMembers) {
    if (!rowAgents.has(m.agent.id)) continue;
    const branch = memberBranchOf(m);
    if (branch) branches.add(branch);
  }
  const membersById = new Map<string, Member["agent"]>();
  for (const m of allMembers) if (m?.agent?.id) membersById.set(m.agent.id, m.agent);
  for (const m of allMembers) {
    if (!isReviewerMember(m) || attemptAgents.has(m.agent.id) || verifyReviewerChainScopeSync({ id: m.agent.id, agent: m.agent, knownAgents: membersById, requireProvenance: false }).reason === "target-scoped") continue;
    const labels = m.agent.labels ?? {};
    if (attemptIds.has(clean(labels["vs.scheduler-attempt"]))) continue;
    const unit = low(labels.unit);
    const matches = unit
      ? unitKeys.has(unit)
      : rowAgents.has(m.agent.id) || branches.has(memberBranchOf(m));
    if (!matches) continue;
    reviewAttempts++;
    if (memberFailedReview(m, reviewVerdicts, membersById)) failedReviews++;
  }

  if (reviewAttempts < 2 && failedReviews < 1) {
    return { checkRound: null, failedChecks: null, checkLoopLabel: null };
  }
  const failWord = failedReviews === 1 ? "time" : "times";
  const label = failedReviews >= 1 ? `Check ${reviewAttempts} · failed ${failedReviews} ${failWord}` : `Check ${reviewAttempts}`;
  return { checkRound: reviewAttempts, failedChecks: failedReviews, checkLoopLabel: label };
}

function reworkCountForWorks(workIds: readonly string[], worksById: ReadonlyMap<string, SchedulerWork>): number | null {
  let max = 0;
  for (const id of workIds) {
    const w = worksById.get(low(id));
    const attempts = Array.isArray(w?.dispatch?.attempts) ? w!.dispatch!.attempts!.filter(Boolean).length : 0;
    if (attempts > max) max = attempts;
  }
  return max >= 2 ? max : null;
}

function lastMeaningfulLineForRow(
  row: FeatureRow,
  agentsById: ReadonlyMap<string, Member>,
  worksById: ReadonlyMap<string, SchedulerWork>,
): string | null {
  const avoidTitles = [row.name];
  const workers = row.agentIds
    .map(id => agentsById.get(id))
    .filter((m): m is Member => !!m);
  const newestRunning = workers
    .filter(m => m.agent.status === "running")
    .map((m, idx) => ({ m, idx, ts: workerRecencyMs(m) }))
    .sort((a, b) => (b.ts - a.ts) || (b.idx - a.idx))[0]?.m;
  if (newestRunning) {
    return cleanDoingText(newestRunning.agent.lastMessage, avoidTitles);
  }
  let bestAt = -Infinity;
  let hasBest = false;
  let bestSummary: unknown = null;
  for (const wid of row.workIds ?? []) {
    const w = worksById.get(low(wid));
    for (const cp of w?.checkpoints ?? []) {
      const at = parseMsOrNull(cp?.ts);
      if (at !== null && at >= bestAt) {
        bestAt = at;
        hasBest = true;
        bestSummary = cp?.summary;
      } else if (at === null && !hasBest) {
        hasBest = true;
        bestSummary = cp?.summary;
      }
    }
  }
  if (hasBest) {
    const cleaned = cleanDoingText(bestSummary, avoidTitles);
    if (cleaned) return cleaned;
  }
  return cleanDoingText(row.next, avoidTitles);
}

const DOING_MAX_CHARS = 240;
const VERDICT_LINE_RE = /^(?:verdict\s*[:=-]?\s*)?(?:pass|fail|blocked|lgtm|approved|rejected)\b(?:\s+\d+\/\d+(?:\/\d+)?|\s*[:—–-]|$)/i;
const SHORT_VERDICT_LINE_RE = /^(?:verdict\s*[:=-]?\s*)?(?:pass|fail|blocked|lgtm|approved|rejected)(?:\s+(?:[chml]|\d+\/\d+(?:\/\d+)?|[0-9a-f]{7,40}))+[.!?]*$/i;
const BARE_STATUS_WORD_RE = /^(?:ok|done|hold|park|idle|running|error|attention|finished|permission|failed|todo|queued|notstarted|neverstarted|donenocode)$/i;
const DOING_HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g;
const DOING_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const DOING_RECORD_ID_RE = /\b(?:prop|idea|work|rn|pv)[-_][0-9a-z]*\d[0-9a-z]*(?:\s+rev\s?\d+)?\b/gi;
const DOING_HEX_HASH_RE = /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi;
const DOING_WIN_PATH_RE = /\b[A-Za-z]:\\[A-Za-z0-9._\\-]+/g;
const DOING_ABS_PATH_RE = /(?:^|[\s(`"'])\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._-]+/g;
const DOING_HOME_REL_PATH_RE = /(?:~|\.\.?)[\\/][A-Za-z0-9._\-\\/]+(?::\d+(?:-\d+)?)?/g;
const DOING_REPO_PATH_RE = /\b(?:(?:src|server|test|tests|docs|cli|scripts|runner|dist|app|web|lib|pkg|packages)[\\/][A-Za-z0-9._\-\\/]+(?::\d+(?:-\d+)?)?|(?:[A-Za-z0-9._-]+[\\/])+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?|(?:[A-Za-z0-9._-]+[\\/]){2,}[A-Za-z0-9._-]+(?::\d+(?:-\d+)?)?)\b/g;

function normalizeTitleCompare(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function stripDoingEmphasis(s: string): string {
  return s
    .replace(/(\*\*|__|~~)([\s\S]+?)\1/g, "$2")
    .replace(/\*([^*]+)\*/g, "$1");
}

function cleanDoingText(raw: unknown, avoidTitles: readonly string[] = []): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const keptLines: string[] = [];
  let inCodeFence = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmed) continue;
    const unprefixed = trimmed
      .replace(/^(?:#+\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
      .trim();
    const plain = stripDoingEmphasis(unprefixed).trim();
    if (!plain || /^[-=_*]{3,}$/.test(plain)) continue;
    if (VERDICT_LINE_RE.test(plain) || SHORT_VERDICT_LINE_RE.test(plain)) continue;
    keptLines.push(unprefixed);
  }
  if (!keptLines.length) return null;
  const safe = cleanFailureText(keptLines.join(" "));
  if (!safe) return null;
  let text = stripDoingEmphasis(
    safe
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(DOING_HTML_TAG_RE, ""),
  );
  text = text.replace(/\b(?:PASS|FAIL)\s+\d+\/\d+(?:\/\d+)?\b/gi, " ");
  const beforeStrip = text;
  text = text
    .replace(DOING_WIN_PATH_RE, " ")
    .replace(DOING_HOME_REL_PATH_RE, " ")
    .replace(DOING_REPO_PATH_RE, " ")
    .replace(DOING_ABS_PATH_RE, (m) => (/^\s|^[(`"']/.test(m) ? m[0] : " "))
    .replace(DOING_UUID_RE, " ")
    .replace(DOING_RECORD_ID_RE, " ")
    .replace(DOING_HEX_HASH_RE, " ");
  const strippedAny = text !== beforeStrip;
  text = text
    .replace(/\(\s*[,;:\s·\-–—]*\)/g, " ")
    .replace(/\[\s*[,;:\s·\-–—]*\]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,\-–—·/]+|[\s:;,\-–—·/]+$/g, "")
    .trim();
  if (!text) return null;
  if (VERDICT_LINE_RE.test(text) || SHORT_VERDICT_LINE_RE.test(text)) return null;
  if (BARE_STATUS_WORD_RE.test(text)) return null;
  if (isRawMachineLine(text)) return null;
  if (isRawIdText(text)) return null;
  const words = text.match(/[A-Za-z]{2,}/g) ?? [];
  if (!/[A-Za-z]{3}/.test(text)) return null;
  if (strippedAny && words.length < 2) return null;
  const normText = normalizeTitleCompare(text);
  if (!normText) return null;
  for (const t of avoidTitles) {
    const nt = normalizeTitleCompare(t);
    if (nt && normText === nt) return null;
  }
  if (text.length <= DOING_MAX_CHARS) return text;
  const head = text.slice(0, DOING_MAX_CHARS - 1);
  const cut = head.lastIndexOf(" ");
  return `${(cut > DOING_MAX_CHARS * 0.5 ? head.slice(0, cut) : head).trimEnd()}…`;
}

function workerRecencyMs(m: Member): number {
  const a = m.agent as typeof m.agent & { lastActivityAt?: unknown; lastPromptAt?: unknown };
  return parseMsOrNull(a.createdAt)
    ?? parseMsOrNull(a.activeTurn?.startedAt)
    ?? parseMsOrNull(a.lastPromptAt)
    ?? parseMsOrNull(a.lastUserMessageAt)
    ?? parseMsOrNull(a.updatedAt)
    ?? parseMsOrNull(a.lastActivityAt)
    ?? 0;
}

function doingForMovingRow(
  rowAgents: readonly Member[],
  lastLine: string | null,
  avoidTitles: readonly string[],
): string | null {
  const newestRunning = rowAgents
    .filter(m => m.agent.status === "running")
    .map((m, idx) => ({ m, idx, ts: workerRecencyMs(m) }))
    .sort((a, b) => (b.ts - a.ts) || (b.idx - a.idx))[0]?.m;
  if (newestRunning) {
    const labels = (newestRunning.agent.labels ?? {}) as Record<string, unknown>;
    const ownDoing = cleanDoingText(labels.doing, avoidTitles);
    if (ownDoing) return ownDoing;
    const ownLast = cleanDoingText(newestRunning.agent.lastMessage, avoidTitles);
    if (ownLast) return ownLast;
  }
  return cleanDoingText(lastLine, avoidTitles);
}

const STEP_LIST_MAX_PIECES = 12;

/** Single shared definition of a "done" piece across Map, Moving, and Inspect (matches featureGroups.builtCount). */
function isDonePiece(p: Pick<FeaturePiece, "state">): boolean {
  return p.state === "built" || p.state === "live";
}

function countDonePieces(pieces: readonly Pick<FeaturePiece, "state">[]): number {
  let done = 0;
  for (const p of pieces) {
    if (isDonePiece(p)) done += 1;
  }
  return done;
}

const RAW_TOOL_PREFIX_RE = /^(?:execute|bash|shell|sh|zsh|cmd|powershell|run_command|read_file|write_file|edit_file|replace_file|grep|glob|ls|cat|curl|fetch|search|web_search|tool|mcp|invoke_subagent|send_message|manage_task|update_steps|find_by_name|grep_search|view_file|view_file_outline|view_code_item|command_status|send_command_input|write_to_file|replace_file_content|multi_replace_file_content|run_terminal|exec_command|terminal|patch|apply_patch)(?:\s*:|\s*\(|\s|$)/i;

/**
 * Keep plain-language activity wording (e.g. "Running tests") and omit raw tool
 * identifiers and tool-call titles (e.g. "execute", "execute: npm run typecheck", "read_file", "Bash").
 */
function plainStepActivity(raw: string | null | undefined): string | null {
  const s = cleanFailureText(raw);
  if (!s) return null;
  if (/^[a-z0-9_.:/-]+$/i.test(s) && !/\s/.test(s)) return null;
  if (/^[a-z][a-z0-9_-]*:\s+/i.test(s) && RAW_TOOL_PREFIX_RE.test(s)) return null;
  if (/^[a-z][a-z0-9_]*\s*\(/i.test(s)) return null;
  return s;
}

/**
 * Format piece progress as "<done> done · <left> left" at every size (never "Step N/M").
 */
function formatProgressRatio(done: number, total: number): string | null {
  if (total < 2) return null;
  const safeDone = Math.max(0, Math.min(total, done));
  const left = Math.max(0, total - safeDone);
  return `${safeDone} done · ${left} left`;
}

function stepTextForRow(
  row: FeatureRow,
  counts: { done: number; total: number },
): string | null {
  const activity = plainStepActivity(row.tool?.name);
  const ratio = formatProgressRatio(counts.done, counts.total);
  if (ratio && activity) return `${ratio} · ${activity}`;
  if (ratio) return ratio;
  if (activity) return activity;
  return null;
}

function chunksForPieces(
  pieces: readonly FeaturePiece[] | undefined,
  rowState: "building" | "checking" | "rework" | "stalled",
  reworkCount: number | null,
): FloorChunk[] {
  if (!pieces || pieces.length === 0) {
    return [
      {
        key: "active",
        label: rowState === "checking" ? "Checking" : "Active",
        state: rowState === "stalled" ? "stalled" : reworkCount ? "rework" : "now",
        ...(reworkCount ? { reworkCount } : {}),
      },
    ];
  }
  const done: FloorChunk[] = [];
  const active: FloorChunk[] = [];
  const pending: FloorChunk[] = [];
  const sorted = [...pieces].sort((a, b) => compareNumeric(a.key, b.key));
  for (const p of sorted) {
    const label = plainStepTitle(p.title);
    if (isDonePiece(p)) {
      done.push({ key: p.key, label, state: "done" });
    } else if (p.state === "frozen" && rowState === "stalled") {
      active.push({ key: p.key, label, state: "stalled" });
    } else if (p.state === "building" || p.state === "checking") {
      active.push({
        key: p.key,
        label,
        state: rowState === "stalled" ? "stalled" : reworkCount ? "rework" : "now",
        ...(reworkCount ? { reworkCount } : {}),
      });
    } else {
      pending.push({ key: p.key, label, state: "pending" });
    }
  }
  // For large backlogs (> 12 pieces), render a single proportional bar (at most 3 weighted segments)
  // instead of dozens or hundreds of tiny slivers.
  if (pieces.length > STEP_LIST_MAX_PIECES) {
    const leftCount = pieces.length - done.length;
    const summary: FloorChunk[] = [];
    if (done.length > 0) {
      summary.push({ key: "done", label: `${done.length} done · ${leftCount} left`, state: "done", weight: done.length });
    }
    if (active.length > 0) {
      summary.push({
        key: "active",
        label: `${active.length} active · ${done.length} done · ${leftCount} left`,
        state: rowState === "stalled" ? "stalled" : reworkCount ? "rework" : "now",
        weight: active.length,
        ...(reworkCount ? { reworkCount } : {}),
      });
    }
    if (pending.length > 0) {
      summary.push({ key: "pending", label: `${done.length} done · ${leftCount} left`, state: "pending", weight: pending.length });
    }
    return summary;
  }
  // Order filled bars first, then active, then pending.
  return [...done, ...active, ...pending];
}

const PIECE_NUMBER_RE = /\b(?:piece|step|part|phase|item|unit)\s+#?(\d+)\b|^\s*#?(\d+)(?:\b|[.:)])|\b(\d+)\s*$/i;

function pieceNumberKey(title: string): number | null {
  const m = PIECE_NUMBER_RE.exec(title);
  if (!m) return null;
  const digits = m[1] ?? m[2] ?? m[3];
  return digits ? Number(digits) : null;
}

function slugWords(v: string): string {
  return clean(v)
    .replace(/^(?:unit:|work:|next:[^:]*:|wt:[^/]+\/)/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isRawIdText(v: string): boolean {
  const s = clean(v);
  return Boolean(s) && !/\s/.test(s) && /[-_]/.test(s);
}

function worktreeUnitFromCwd(cwd: unknown): string {
  const s = clean(cwd);
  const m = /[\\/]worktrees[\\/][^\\/]+[\\/]([^\\/]+)$/i.exec(s);
  return m ? m[1] : "";
}

/** Real piece entries ordered identically to the bar (never proportional summary segments like "7 left").
 *  For features with > 4 pieces, lists the current piece first, then the next ones by number,
 *  leaving finished pieces out while others remain. */
function orderedOwnPiecesForList(
  pieces: readonly FeaturePiece[],
  rowState: "building" | "checking" | "rework" | "stalled",
  nameOpts?: { featureTitle?: string | null; idSlugs?: ReadonlySet<string> },
): { key: string; title: string; state: FloorChunkState }[] {
  const done: { key: string; title: string; state: FloorChunkState; num: number | null }[] = [];
  const active: { key: string; title: string; state: FloorChunkState; num: number | null }[] = [];
  const pending: { key: string; title: string; state: FloorChunkState; num: number | null }[] = [];
  const sorted = [...pieces].sort((a, b) => compareNumeric(a.key, b.key));
  for (const p of sorted) {
    let title = plainStepTitle(p.title);
    const unitKey = extractUnitKey(p.key);
    if (unitKey && !/^sha:/i.test(unitKey)) {
      const tSlug = slugWords(title);
      const uSlug = slugWords(unitKey);
      const hSlug = slugWords(humanizeUnitId(unitKey));
      const isIdTitle = Boolean(tSlug) && (
        tSlug === uSlug
        || tSlug === hSlug
        || (nameOpts?.idSlugs?.has(tSlug) ?? false)
      );
      if (isIdTitle) {
        const cleanFeat = clean(nameOpts?.featureTitle);
        title = (cleanFeat && !isRawIdText(cleanFeat))
          ? cleanFeat
          : humanizeUnitId(unitKey);
      }
    }
    const num = pieceNumberKey(title) ?? pieceNumberKey(p.key);
    if (isDonePiece(p)) done.push({ key: p.key, title, state: "done", num });
    else if (p.state === "frozen" && rowState === "stalled") active.push({ key: p.key, title, state: "stalled", num });
    else if (p.state === "building" || p.state === "checking") active.push({ key: p.key, title, state: rowState === "stalled" ? "stalled" : "now", num });
    else pending.push({ key: p.key, title, state: "pending", num });
  }
  if (pieces.length > 4 && (active.length > 0 || pending.length > 0)) {
    const byNum = (a: { title: string; num: number | null }, b: { title: string; num: number | null }) => {
      if (a.num !== null && b.num !== null) return a.num !== b.num ? a.num - b.num : compareNumeric(a.title, b.title);
      if (a.num !== null) return -1;
      if (b.num !== null) return 1;
      return compareNumeric(a.title, b.title);
    };
    active.sort(byNum);
    pending.sort(byNum);
    const pivot = active[0]?.num ?? null;
    const after = pivot !== null ? pending.filter(p => p.num !== null && p.num >= pivot) : pending;
    const before = pivot !== null ? pending.filter(p => p.num === null || p.num < pivot) : [];
    return [...active, ...after, ...before].map(({ key, title, state }) => ({ key, title, state }));
  }
  return [...done, ...active, ...pending].map(({ key, title, state }) => ({ key, title, state }));
}

function tileToneOf(
  group: Pick<FeatureGroup, "pieces" | "live">,
  reworkCount: number | null,
  hasApproved: boolean,
): FloorTileTone {
  if (group.live) return "live";
  const cat = groupCategory(group);
  if (cat === "waiting") return "needs";
  if (cat === "frozen") return "blocked";
  if (cat === "moving") {
    if (group.pieces.some(p => p.state === "checking")) return "checking";
    if (reworkCount) return "rework";
    return "building";
  }
  if (cat === "builtNotLive") return "built";
  if (hasApproved) return "approved";
  return "planned";
}

function tileStatusText(
  tone: FloorTileTone,
  group: Pick<FeatureGroup, "pieces" | "live">,
  reworkCount: number | null,
  flags: { hasErrored?: boolean; hasStalled?: boolean; stoppedLabel?: string | null } = {},
): string {
  const total = group.pieces.length;
  const built = countDonePieces(group.pieces);
  if (tone === "live") return reworkCount ? `r${reworkCount} pass` : "";
  if (tone === "needs") return "Needs you";
  if (tone === "blocked") {
    if (flags.stoppedLabel) return flags.stoppedLabel;
    if (flags.hasErrored) return "Failed";
    if (flags.hasStalled) return "Stalled";
    return "Blocked";
  }
  if (tone === "checking") return total >= 2 ? `Checking · ${formatProgressRatio(built, total)}` : "Checking";
  if (tone === "rework") return reworkCount ? `Rework r${reworkCount}` : "Rework";
  if (tone === "building") return total >= 2 ? (formatProgressRatio(built, total) ?? "Building") : "Building";
  if (tone === "built") return total >= 2 ? (formatProgressRatio(built, total) ?? "Built, not live") : "Built, not live";
  if (tone === "approved") return "Approved";
  const holdOnly = group.pieces.length > 0 && group.pieces.every(p => p.hold);
  if (holdOnly) return "On hold";
  return total >= 2 ? (formatProgressRatio(built, total) ?? "Not started") : "Not started";
}

const REPORT_LINE_TITLE_RE = /^(?:landed on\b|merged\b|pushed\b|ready\s+[0-9a-f]{7}|hold\b|held\b|pass\s+\d+\/\d+|fail\s+\d+\/\d+|(?:solid|bug|hub|rif|dra|sb|perf|art|des|ops|doc)\d+[\s:·-]|read-only census\b|after\s+[a-z0-9-]+.*\blands\b|plan ready\b|batch\s+\d+\s+candidate\b|idea-\d+\s+[a-z]:)/i;
const REPORT_NOISE_RE = /\brn-[0-9a-f]{8,}\b|\borigin\/(?:master|main)\b|\b[0-9a-f]{9,40}\b|\b(?:pass|fail)\s+\d+\/\d+|\blive;|\bopus\s+(?:pass|fail)\b/i;

function sentenceCase(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function humanizeUnitId(unitKey: string): string {
  const raw = clean(unitKey)
    .replace(/^(?:unit:|work:|next:[^:]*:|wt:[^/]+\/)/i, "")
    .replace(/^(?:bug|solid|hub|rif|dra|sb|perf|vs)-/i, "")
    .replace(/^w\d+-/i, "");
  const words = raw.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return words ? sentenceCase(words) : unitKey;
}

function inspectorPieceTitle(p: FeaturePiece, work: SchedulerWork | undefined): string {
  const workTitle = clean((work as { title?: string } | undefined)?.title);
  if (
    workTitle
    && cleanFailureText(workTitle) === workTitle
    && !REPORT_LINE_TITLE_RE.test(workTitle)
    && !REPORT_NOISE_RE.test(workTitle)
  ) {
    return workTitle;
  }
  const raw = clean(p.title);
  const unitKey = extractUnitKey(p.key);
  if (!raw || REPORT_LINE_TITLE_RE.test(raw) || REPORT_NOISE_RE.test(raw) || raw.length > 72) {
    if (unitKey && !/^sha:/i.test(unitKey)) return humanizeUnitId(unitKey);
  }
  return raw || humanizeUnitId(unitKey);
}

function firstGoalClause(raw: string | undefined | null, displayTitle: string, cleanFn: (v: unknown) => string = cleanFailureText): string | null {
  const s = cleanFn(raw);
  if (!s) return null;
  const cut = s.split(/(?:;|\.\s+|\s+[—–]\s+|\s+\|\s+)/)[0]?.trim().replace(/[.,;:—–\s]+$/, "") ?? "";
  if (!cut) return null;
  const clipped = cut.length <= 96 ? cut : `${cut.slice(0, 95).replace(/\s+\S*$/, "").trim() || cut.slice(0, 95).trim()}…`;
  if (low(clipped) === low(displayTitle)) return null;
  return clipped;
}

function describeInspectorPiece(
  p: FeaturePiece,
  truth: UnitTruth,
  row: FeatureRow | undefined,
  worksById: ReadonlyMap<string, SchedulerWork>,
  goalLookup?: (unitKey: string, lane?: string) => string,
  cleanFn: (v: unknown) => string = cleanFailureText,
): FloorInspectorPiece {
  const unitKey = extractUnitKey(p.key);
  const displayTitle = inspectorPieceTitle(p, worksById.get(unitKey));
  const pieceLane = (() => {
    for (const wid of row?.workIds ?? []) {
      const w = worksById.get(low(wid));
      if (w?.lane) return low(w.lane);
    }
    if (row?.laneIds?.length === 1) return low(row.laneIds[0]);
    const nextMatch = /^next:([^:]*):.+$/i.exec(row?.key ?? "");
    return nextMatch ? low(nextMatch[1]) : "";
  })();
  const stoppedRow = row && (row.state === "errored" || row.stopped) ? classifyStoppedRow(row, worksById) : null;
  const stoppedKind = stoppedRow?.kind ?? null;
  let displayState: string;
  let displayTone: FloorTileTone;
  let urgency: number;
  if (truth.state === "review-failed") {
    displayState = "Review failed"; displayTone = "blocked"; urgency = 0;
  } else if (truth.state === "blocked") {
    if (stoppedRow?.badge === "Stopped") {
      displayState = "Stopped"; displayTone = "planned"; urgency = 3;
    } else if (stoppedKind === "waiting" || p.state === "waiting") {
      displayState = "Waiting for you"; displayTone = "needs"; urgency = 2;
    } else if (stoppedKind === "paused" || p.hold) {
      displayState = "Paused"; displayTone = "blocked"; urgency = 3;
    } else {
      displayState = stoppedKind === "failed" || (row?.errors?.length ?? 0) > 0 ? "Failed" : "Blocked";
      displayTone = "blocked"; urgency = 1;
    }
  } else if (p.state === "waiting") {
    displayState = sentenceCase(pieceStateLabel(p.state)); displayTone = "needs"; urgency = 2;
  } else if (p.state === "frozen") {
    displayState = stoppedKind === "paused" || p.hold ? "Paused" : sentenceCase(pieceStateLabel(p.state));
    displayTone = "blocked"; urgency = 3;
  } else if (p.state === "checking") {
    displayState = sentenceCase(pieceStateLabel(p.state)); displayTone = "checking"; urgency = 4;
  } else if (p.state === "building") {
    displayState = sentenceCase(pieceStateLabel(p.state)); displayTone = "building"; urgency = 5;
  } else if (truth.state === "ready") {
    displayState = "Built"; displayTone = "built"; urgency = 6;
  } else if (truth.reviewNote) {
    displayState = "In review"; displayTone = "checking"; urgency = 6;
  } else if (truth.state === "waiting-restart") {
    displayState = "Waiting for restart"; displayTone = "planned"; urgency = 7;
  } else if (p.state === "idle") {
    displayState = sentenceCase(pieceStateLabel(p.state, p.hold)); displayTone = "planned"; urgency = 8;
  } else if (p.state === "neverStarted") {
    displayState = sentenceCase(pieceStateLabel(p.state)); displayTone = "planned"; urgency = 9;
  } else if (p.state === "notStarted") {
    displayState = sentenceCase(pieceStateLabel(p.state)); displayTone = "planned"; urgency = 10;
  } else if (p.state === "doneNoCode") {
    displayState = sentenceCase(pieceStateLabel(p.state)); displayTone = "planned"; urgency = 11;
  } else if (truth.state === "landed") {
    displayState = "Landed"; displayTone = "planned"; urgency = 12;
  } else if (truth.state === "live") {
    displayState = "Live"; displayTone = "live"; urgency = 13;
  } else {
    displayState = sentenceCase(pieceStateLabel(p.state, p.hold)); displayTone = "planned"; urgency = 12;
  }
  const displayGoal = (displayState === "Blocked" || displayState === "Paused")
    ? firstGoalClause(goalLookup?.(unitKey, pieceLane) || p.title, displayTitle, cleanFn)
    : (truth.reviewNote ? cleanFn(truth.reviewNote) : null);
  return { ...p, displayTitle, displayState, displayTone, displayGoal, urgency };
}

function buildInspectorPieces(
  pieces: readonly FeaturePiece[],
  truths: readonly UnitTruth[],
  rowByKey: ReadonlyMap<string, FeatureRow>,
  worksById: ReadonlyMap<string, SchedulerWork>,
  goalLookup?: (unitKey: string, lane?: string) => string,
  cleanFn: (v: unknown) => string = cleanFailureText,
): FloorInspectorPiece[] {
  return pieces
    .map((p, i) => describeInspectorPiece(p, truths[i], p.rowKey ? rowByKey.get(p.rowKey) : undefined, worksById, goalLookup, cleanFn))
    .sort((a, b) => {
      const aNum = pieceNumberKey(a.displayTitle) ?? pieceNumberKey(a.key);
      const bNum = pieceNumberKey(b.displayTitle) ?? pieceNumberKey(b.key);
      if (aNum !== null && bNum !== null) {
        return aNum !== bNum ? aNum - bNum : compareNumeric(a.displayTitle, b.displayTitle);
      }
      if (aNum !== null) return -1;
      if (bNum !== null) return 1;
      return a.urgency - b.urgency || compareNumeric(a.displayTitle, b.displayTitle);
    });
}

function isUnmappedGroup(g: FeatureGroup): boolean {
  return g.groupedBy === "single" || g.groupedBy === "plan";
}

function mergeUnmappedGroup(groups: readonly FeatureGroup[], liveGroups: readonly FeatureGroup[]): FeatureGroup | null {
  const all = [...groups, ...liveGroups];
  if (!all.length) return null;
  const pieces: FeaturePiece[] = [];
  const seenKeys = new Set<string>();
  for (const g of all) {
    for (const p of g.pieces) {
      if (seenKeys.has(p.key)) continue;
      seenKeys.add(p.key);
      pieces.push(p);
    }
  }
  if (!pieces.length) return null;
  pieces.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const builtCount = pieces.filter(p => p.state === "built" || p.state === "live").length;
  const allLive = pieces.every(p => p.state === "live");
  return {
    key: "unmapped",
    title: "Unmapped",
    pieces,
    builtCount,
    statusLine: allLive ? "Live" : `${builtCount}/${pieces.length} built`,
    live: allLive,
    groupedBy: "single",
  };
}

function rowBelongsToPromise(key: string, row: FeatureRow | undefined, landedPromiseIds: ReadonlySet<string>): boolean {
  if (!landedPromiseIds.size) return false;
  const keyMatch = /^(?:work:)?promise:(.+)$/i.exec(key);
  if (keyMatch && landedPromiseIds.has(normPromiseKey(keyMatch[1]))) return true;
  if (row?.promiseIds?.some(id => landedPromiseIds.has(normPromiseKey(id)))) return true;
  return false;
}

function pickFeatureKeyForGroup(g: FeatureGroup): string | null {
  if (g.key === "unmapped") return null;
  if (g.key.startsWith("promise:") || g.key.startsWith("feature:")) return g.key;
  return g.pieces.find(p => p.rowKey)?.rowKey ?? null;
}

/** Choose a balanced column count for map tiles that avoids leaving a lone tile on the last row. */
export function mapColsCount(count: number): number {
  if (count <= 1) return 1;
  if (count <= 6) return count;
  const candidates = count > 24 ? [8, 7, 6] : count > 18 ? [7, 6, 5, 4] : [6, 5, 4];
  let best = candidates[0];
  let bestScore = -Infinity;
  for (const cols of candidates) {
    const rem = count % cols;
    if (rem === 1) continue; // never leave a lone orphan tile on the last row
    const lastFill = rem === 0 ? 1 : rem / cols;
    const rows = Math.ceil(count / cols);
    // Prefer full/balanced last row, then fewer rows (keeps map compact), then slightly fewer cols for readability.
    const score = (rem === 0 ? 2 : lastFill) * 10 - rows * 1.4 - (cols >= 7 ? 0.5 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = cols;
    }
  }
  return best;
}

export function buildFloorModel(input: FloorModelInput): FloorModel {
  const { timing, status, projectId, views, now, disconnected, lastSyncedMs } = input;
  // Freeze elapsed/age cues at the last known sync time while disconnected; lastSyncedLabel still uses real `now`.
  const activityNow = disconnected && lastSyncedMs !== null && Number.isFinite(lastSyncedMs)
    ? lastSyncedMs
    : now;
  const promises = input.promises ?? [];
  const projectLow = low(projectId);
  const view = views.find(v => low(v.team.id) === projectLow);

  // Build quick lookups from live roster & scheduler status.
  const agentsById = new Map<string, Member>();
  const laneNameById = new Map<string, string>();
  for (const lane of view?.lanes ?? []) {
    laneNameById.set(low(lane.lane.id), clean(lane.lane.name) || clean(lane.lane.id));
    for (const m of lane.members) agentsById.set(m.agent.id, m);
  }
  const allMembers = [...agentsById.values()];
  const buildersByBranch = new Map<string, Member[]>();
  const pushMember = (map: Map<string, Member[]>, key: string, m: Member) => {
    if (!key) return;
    let list = map.get(key);
    if (!list) { list = []; map.set(key, list); }
    list.push(m);
  };
  for (const m of allMembers) {
    if (!isBuilderMember(m)) continue;
    const labels = (m.agent.labels ?? {}) as Record<string, string>;
    const br = low(labels.branch) || low(labels["vs.branch"]);
    if (br) pushMember(buildersByBranch, br, m);
  }
  const worksById = new Map<string, SchedulerWork>();
  for (const w of status?.work ?? []) {
    if (!projectLow || low(w.project) === projectLow) worksById.set(low(w.workId), w);
  }
  const evidenceIndex = indexReviewEvidence({ matchedWorks: [...worksById.values()], allMembers, reviewVerdicts: status?.reviewVerdicts });
  type PlanUnitEntry = {
    id: string;
    rawId: string;
    project: string;
    lane: string;
    status: string;
    branch: string;
    inRunningVersion?: boolean | "unknown";
    dependsOn: string[];
    feature: string;
    hold: boolean;
  };
  const scopedUnitKey = (project: string, lane: string, unitId: string): string =>
    `${low(project)}/${low(lane)}::${low(unitId)}`;
  const exactUnitKey = (project: string, lane: string, rawUnitId: string): string =>
    `${low(project)}/${low(lane)}::${rawUnitId}`;
  const planUnitsById = new Map<string, PlanUnitEntry>();
  const planUnitsByBareId = new Map<string, PlanUnitEntry[]>();
  const laneUnitsExact = new Map<string, PlanUnitEntry>();
  const goalByUnitId = new Map<string, string>();
  const goalByBareId = new Map<string, Set<string>>();
  const unitIdLaneCount = new Map<string, Set<string>>();
  const recordUnitLane = (uid: string, laneId: string) => {
    if (!uid || !laneId) return;
    let set = unitIdLaneCount.get(uid);
    if (!set) { set = new Set(); unitIdLaneCount.set(uid, set); }
    set.add(low(laneId));
  };
  const depStrings = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
    }
    return out;
  };
  for (const src of [status?.laneNext, status?.laneFeatureUnits]) {
    for (const [k, list] of Object.entries(src ?? {})) {
      if (projectLow && !low(k).startsWith(`${projectLow}/`)) continue;
      const slash = k.indexOf("/");
      const scopeProj = slash >= 0 ? low(k.slice(0, slash)) : projectLow;
      const scopeLane = slash >= 0 ? low(k.slice(slash + 1)) : low(k);
      for (const u of list ?? []) {
        const rawId = typeof u?.id === "string" ? u.id : "";
        const uid = low(rawId);
        if (!uid) continue;
        recordUnitLane(uid, scopeLane);
        const sKey = scopedUnitKey(scopeProj, scopeLane, uid);
        const goal = clean(u?.goal);
        if (goal) {
          if (!goalByUnitId.has(sKey)) goalByUnitId.set(sKey, goal);
          let goals = goalByBareId.get(uid);
          if (!goals) { goals = new Set(); goalByBareId.set(uid, goals); }
          goals.add(goal);
        }
        if (!planUnitsById.has(sKey)) {
          const rawUnit = u as { dependsOn?: unknown; feature?: unknown; hold?: unknown };
          const entry: PlanUnitEntry = {
            id: uid,
            rawId,
            project: scopeProj,
            lane: scopeLane,
            status: low(u.status),
            branch: low(u.branch),
            ...(u.inRunningVersion !== undefined ? { inRunningVersion: u.inRunningVersion } : {}),
            dependsOn: depStrings(rawUnit.dependsOn),
            feature: clean(rawUnit.feature),
            hold: rawUnit.hold === true,
          };
          planUnitsById.set(sKey, entry);
          let listForBare = planUnitsByBareId.get(uid);
          if (!listForBare) { listForBare = []; planUnitsByBareId.set(uid, listForBare); }
          listForBare.push(entry);
          const eKey = exactUnitKey(scopeProj, scopeLane, rawId);
          if (!laneUnitsExact.has(eKey)) laneUnitsExact.set(eKey, entry);
        }
      }
    }
  }
  type BlockedUnitEntry = { id: string; project: string; laneId: string; goal: string; reason: string; feature: string; needsOwner: boolean; isHold: boolean };
  const blockedUnitsById = new Map<string, BlockedUnitEntry>();
  const blockedUnitsByBareId = new Map<string, BlockedUnitEntry[]>();
  for (const [k, list] of Object.entries(status?.laneBlocked ?? {})) {
    if (projectLow && !low(k).startsWith(`${projectLow}/`)) continue;
    const slash = k.indexOf("/");
    const scopeProj = slash >= 0 ? low(k.slice(0, slash)) : projectLow;
    const laneId = slash >= 0 ? k.slice(slash + 1) : k;
    const scopeLane = low(laneId);
    for (const u of list ?? []) {
      const uid = low(u?.id);
      if (!uid) continue;
      recordUnitLane(uid, scopeLane);
      const sKey = scopedUnitKey(scopeProj, scopeLane, uid);
      const goal = clean(u?.goal);
      if (goal) {
        if (!goalByUnitId.has(sKey)) goalByUnitId.set(sKey, goal);
        let goals = goalByBareId.get(uid);
        if (!goals) { goals = new Set(); goalByBareId.set(uid, goals); }
        goals.add(goal);
      }
      if (!blockedUnitsById.has(sKey)) {
        const entry: BlockedUnitEntry = {
          id: uid,
          project: scopeProj,
          laneId,
          goal,
          reason: clean(u?.reason),
          feature: clean(u?.feature),
          needsOwner: u?.needsOwner === true,
          isHold: isBlockedUnitHold(u),
        };
        blockedUnitsById.set(sKey, entry);
        let listForBare = blockedUnitsByBareId.get(uid);
        if (!listForBare) { listForBare = []; blockedUnitsByBareId.set(uid, listForBare); }
        listForBare.push(entry);
      }
    }
  }
  const laneOfKey = (key: string): string => {
    const nextMatch = /^next:([^:]*):.+$/i.exec(key);
    if (nextMatch) return low(nextMatch[1]);
    const propMatch = /^proposal:[^:]+:([^:]+):.+$/i.exec(key);
    if (propMatch) return low(propMatch[1]);
    return "";
  };
  const laneOfRow = (row: FeatureRow | undefined): string => {
    if (!row) return "";
    for (const wid of row.workIds ?? []) {
      const w = worksById.get(low(wid));
      if (w?.lane) return low(w.lane);
    }
    const fromKey = laneOfKey(row.key);
    if (fromKey) return fromKey;
    return row.laneIds?.length === 1 ? low(row.laneIds[0]) : "";
  };
  const resolvePlanUnit = (unitId: string, lane?: string, project?: string): PlanUnitEntry | undefined => {
    const uid = low(unitId);
    if (!uid) return undefined;
    const laneLow = low(lane);
    const projLow = low(project ?? projectLow);
    if (laneLow) {
      if (projLow) return planUnitsById.get(scopedUnitKey(projLow, laneLow, uid));
      const inLane = (planUnitsByBareId.get(uid) ?? []).filter(e => e.lane === laneLow);
      return inLane.length === 1 ? inLane[0] : undefined;
    }
    const matches = planUnitsByBareId.get(uid) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  };
  const resolveBlockedUnit = (unitId: string, lane?: string, project?: string): BlockedUnitEntry | undefined => {
    const uid = low(unitId);
    if (!uid) return undefined;
    const laneLow = low(lane);
    const projLow = low(project ?? projectLow);
    if (laneLow) {
      if (projLow) return blockedUnitsById.get(scopedUnitKey(projLow, laneLow, uid));
      const inLane = (blockedUnitsByBareId.get(uid) ?? []).filter(e => low(e.laneId) === laneLow);
      return inLane.length === 1 ? inLane[0] : undefined;
    }
    const matches = blockedUnitsByBareId.get(uid) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  };
  const resolveGoal = (unitId: string, lane?: string, project?: string): string => {
    const uid = low(unitId);
    if (!uid) return "";
    const laneLow = low(lane);
    const projLow = low(project ?? projectLow);
    if (laneLow && projLow) {
      const exact = goalByUnitId.get(scopedUnitKey(projLow, laneLow, uid));
      if (exact) return exact;
      return "";
    }
    if (laneLow) {
      const puMatch = (planUnitsByBareId.get(uid) ?? []).filter(e => e.lane === laneLow);
      if (puMatch.length === 1) return goalByUnitId.get(scopedUnitKey(puMatch[0].project, puMatch[0].lane, uid)) ?? "";
      const buMatch = (blockedUnitsByBareId.get(uid) ?? []).filter(e => low(e.laneId) === laneLow);
      if (buMatch.length === 1) return buMatch[0].goal;
      return "";
    }
    const goals = goalByBareId.get(uid);
    return goals && goals.size === 1 ? [...goals][0] : "";
  };
  const promisesByKey = new Map<string, TimelinePromise>();
  for (const p of promises) promisesByKey.set(low(p.id), p);
  const finishedEndedAtByKey = new Map<string, number>();
  for (const f of [...timing.finishedRows, ...timing.landedTodayRows]) {
    if (typeof f.endedAt === "number" && Number.isFinite(f.endedAt)) {
      const prev = finishedEndedAtByKey.get(f.key);
      if (prev === undefined || f.endedAt > prev) finishedEndedAtByKey.set(f.key, f.endedAt);
    }
  }

  const landedPromiseIds = new Set<string>();
  const openPromiseIds = new Set<string>();
  const promiseWorkIds = new Map<string, readonly string[]>();
  for (const p of status?.promises ?? []) {
    if (projectLow && low(p.project) !== projectLow) continue;
    const pid = normPromiseKey(p.proposalId);
    if (!pid) continue;
    promiseWorkIds.set(promiseGroupKey(pid, parseRevision(p.revision)), p.workIds ?? []);
    if (p.state === "landed") landedPromiseIds.add(pid);
    else openPromiseIds.add(pid);
  }
  // Open work items linked to a promise keep it from being treated as finished with no open work.
  const promisesWithOpenWork = new Set<string>();
  for (const w of worksById.values()) {
    const st = low(w.state);
    if (TERMINAL_DEAD_TASK_STATES.has(st) || st === "retired") continue;
    if (w.publish?.state === "published" || w.retired?.outcome === "merged") continue;
    const pid = normPromiseKey(w.promiseRef);
    if (pid) promisesWithOpenWork.add(pid);
  }
  const isFinishedPromiseNoOpenWork = (key: string, row?: FeatureRow): boolean => {
    if (!rowBelongsToPromise(key, row, landedPromiseIds)) return false;
    const keyMatch = /^(?:work:)?promise:(.+)$/i.exec(key);
    const pid = keyMatch ? normPromiseKey(keyMatch[1]) : "";
    if (pid && (openPromiseIds.has(pid) || promisesWithOpenWork.has(pid))) return false;
    if (row?.promiseIds?.some(id => {
      const k = normPromiseKey(id);
      return openPromiseIds.has(k) || promisesWithOpenWork.has(k);
    })) return false;
    return true;
  };

  // Reuse groupFeatures so Floor and Timeline agree on every status & count.
  const groupsExtra: FeatureGroupsExtra = input.groupsExtra ?? {
    status,
    projectId,
    views,
    history: status?.history ?? null,
  };
  const grouped = groupFeatures(timing, groupsExtra);

  // Separate linked features vs unmapped work (no recorded feature or promise).
  const linkedOpen = grouped.groups.filter(g => !isUnmappedGroup(g));
  const linkedLive = grouped.live.filter(g => !isUnmappedGroup(g));
  const unmappedOpen = grouped.groups.filter(isUnmappedGroup);
  const unmappedLive = grouped.live.filter(isUnmappedGroup);
  const unmappedGroup = mergeUnmappedGroup(unmappedOpen, unmappedLive);

  // Lookup helpers for rows by key and by title.
  const allRows = [...timing.timeline.shown, ...timing.timeline.quiet];
  const rowByKey = new Map<string, FeatureRow>();
  for (const r of allRows) rowByKey.set(r.key, r);
  const comingByKey = new Map<string, ComingRow>();
  for (const c of [...timing.timeline.approved, ...timing.timeline.coming]) comingByKey.set(c.key, c);

  const cleanMemo = new Map<string, string>();
  const cleanText = (raw: unknown): string => {
    if (typeof raw !== "string") return "";
    const hit = cleanMemo.get(raw);
    if (hit !== undefined) return hit;
    const out = cleanFailureText(raw);
    cleanMemo.set(raw, out);
    return out;
  };
  const cleanActionItem = (item: ActionableItem): ActionableItem => {
    const text = cleanText(item.text);
    return text === item.text ? item : { ...item, text };
  };
  const nameForKey = (k: string): string | null => {
    const r = rowByKey.get(k);
    if (r) return r.name;
    const c = comingByKey.get(k);
    if (c) return c.name;
    return null;
  };

  const approvedKeys = new Set(
    timing.timeline.approved
      .filter(c => !isFinishedPromiseNoOpenWork(c.key))
      .map(c => c.key),
  );
  const approvedRowKeys = new Set<string>(approvedKeys);
  const approvedPromiseIds = new Set(
    timing.timeline.approved
      .filter(c => !isFinishedPromiseNoOpenWork(c.key))
      .map(c => /^(?:work:)?promise:(.+)$/i.exec(c.key)?.[1])
      .filter((x): x is string => !!x)
      .map(normPromiseKey),
  );

  // Drop stale non-live groups belonging solely to a finished promise with no open work (never leave a waiting tile).
  const isStaleFinishedPromiseGroup = (g: FeatureGroup): boolean => {
    if (g.live) return false;
    const cat = groupCategory(g);
    if (cat === "moving" || cat === "frozen") return false;
    if (isFinishedPromiseNoOpenWork(g.key)) return true;
    if (g.pieces.length > 0 && g.pieces.every(p => {
      if (!p.rowKey) return false;
      return isFinishedPromiseNoOpenWork(p.rowKey, rowByKey.get(p.rowKey));
    })) return true;
    return false;
  };

  // Build map tiles ordered by STABLE key (never by status), with "unmapped" always last.
  const allGroupsForMap: FeatureGroup[] = [
    ...linkedOpen.filter(g => !isStaleFinishedPromiseGroup(g)),
    ...linkedLive,
    ...(unmappedGroup ? [unmappedGroup] : []),
  ];
  const orderedGroups = [...allGroupsForMap].sort((a, b) => {
    if (a.key === "unmapped" && b.key !== "unmapped") return 1;
    if (b.key === "unmapped" && a.key !== "unmapped") return -1;
    return a.key.localeCompare(b.key, "en");
  });

  const groupByRowKey = new Map<string, FeatureGroup>();
  for (const g of allGroupsForMap) {
    for (const p of g.pieces) {
      if (p.rowKey && !groupByRowKey.has(p.rowKey)) groupByRowKey.set(p.rowKey, g);
    }
  }

  const inspectors: Record<string, FloorInspectorTarget> = {};
  const stateSignatures: Record<string, string> = {};

  const historyUnits = Array.isArray(groupsExtra.history?.units) ? groupsExtra.history!.units : [];
  const historyIndex = indexHistoryUnits(historyUnits);
  const runningVersionState = groupsExtra.history?.runningVersionState;
  const workRunning = groupsExtra.history?.workRunning;
  const workRunningByKey = new Map<string, boolean | "unknown">();
  if (workRunning) {
    for (const [k, v] of Object.entries(workRunning)) {
      const lk = low(k);
      if (lk && (v === true || v === false || v === "unknown")) workRunningByKey.set(lk, v);
    }
  }

  const pieceBranchOf = (p: FeaturePiece): string => {
    const unitKey = extractUnitKey(p.key);
    const row = p.rowKey ? rowByKey.get(p.rowKey) : undefined;
    const pu = resolvePlanUnit(unitKey, laneOfRow(row) || laneOfKey(p.key));
    if (low(pu?.branch)) return low(pu!.branch);
    const w = worksById.get(unitKey);
    const wb = low((w?.dispatch as { branch?: string } | undefined)?.branch);
    if (wb) return wb;
    if (row && (row.workIds?.length ?? 0) === 1) {
      const rw = worksById.get(low(row.workIds![0]));
      const rwb = low((rw?.dispatch as { branch?: string } | undefined)?.branch);
      if (rwb) return rwb;
    }
    const linkedIds = new Set([...p.agentIds, ...(row?.agentIds ?? [])]);
    const branches = new Set<string>();
    for (const id of linkedIds) {
      const m = agentsById.get(id);
      if (!m) continue;
      const mb = memberBranchOf(m);
      if (mb) branches.add(mb);
    }
    return branches.size === 1 ? [...branches][0] : "";
  };

  const unitsByBranch = new Map<string, Set<string>>();
  const recordBranchUnit = (branch: string | undefined, unitId: string | undefined) => {
    const br = low(branch);
    const uid = low(unitId);
    if (!br || !uid) return;
    let set = unitsByBranch.get(br);
    if (!set) { set = new Set(); unitsByBranch.set(br, set); }
    set.add(uid);
  };
  for (const pu of planUnitsById.values()) recordBranchUnit(pu.branch, pu.id);
  for (const w of worksById.values()) recordBranchUnit((w.dispatch as { branch?: string } | undefined)?.branch, w.workId);
  for (const g of allGroupsForMap) {
    for (const p of g.pieces) recordBranchUnit(pieceBranchOf(p), extractUnitKey(p.key));
  }
  const branchUnitCounts = new Map<string, number>();
  for (const [br, set] of unitsByBranch) branchUnitCounts.set(br, set.size);

  const truthForPiece = (p: FeaturePiece): UnitTruth => {
    const unitKey = extractUnitKey(p.key);
    const row = p.rowKey ? rowByKey.get(p.rowKey) : undefined;
    const planUnit = resolvePlanUnit(unitKey, laneOfRow(row) || laneOfKey(p.key));
    const matchedWorks: SchedulerWork[] = [];
    const ownWork = worksById.get(unitKey);
    if (ownWork) matchedWorks.push(ownWork);
    if (row && (row.workIds?.length ?? 0) === 1) {
      const rw = worksById.get(low(row.workIds![0]));
      if (rw && !matchedWorks.includes(rw)) matchedWorks.push(rw);
    }
    const branch = pieceBranchOf(p);
    return evaluateUnitTruth({
      pieceKey: p.key,
      pieceState: p.state,
      row,
      planUnit,
      matchedWorks,
      historyUnits,
      historyIndex,
      runningVersionState,
      workRunning,
      workRunningByKey,
      allMembers,
      buildersByBranch,
      worksById,
      branchUnitCount: branch ? branchUnitCounts.get(branch) : undefined,
      pieceAgentIds: p.agentIds,
      reviewVerdicts: status?.reviewVerdicts,
      reviewVerdictsStale: status?.reviewVerdictsStale,
      evidenceIndex,
    });
  };

  const unitTruthsByGroup = new Map<string, UnitTruth[]>();
  for (const g of orderedGroups) {
    unitTruthsByGroup.set(g.key, g.pieces.map(truthForPiece));
  }

  // Precompute per-event dismiss tokens & which rows are currently locally dismissed so map tiles stay honest too.
  // H1 / M1 / M2: one dismissal entry per failure event (hashed project id + token), with no readable
  // project id, title, row key, worker id, work id, or failure text reaching localStorage.
  const isHidden = input.isHidden ?? (() => false);
  const shortHashToken = (raw: string): string => {
    let h = 0xcbf29ce484222325n;
    for (let i = 0; i < raw.length; i++) {
      h ^= BigInt(raw.charCodeAt(i));
      h = BigInt.asUintN(64, h * 0x100000001b3n);
    }
    return `h:${h.toString(16).padStart(16, "0")}`;
  };
  const projectHashKey = low(projectId) || "default";
  const dismissMetaCache = new Map<string, {
    dismissEntries: FloorDismissEntry[];
    dismissId: string | null;
    dismissSignature: string | null;
    activeAgentIds: Set<string>;
    activeWorkIds: Set<string>;
    hasDismissed: boolean;
  }>();
  const rowReasonCache = new Map<string, string | null>();
  const cachedRowReason = (row: FeatureRow, kind: FloorUnblockKind, includeAsk = true): string | null => {
    const ck = `${row.key}\0${kind}\0${includeAsk ? 1 : 0}`;
    if (rowReasonCache.has(ck)) return rowReasonCache.get(ck) ?? null;
    const meta = kind === "failed" ? dismissMetaForRow(row, false) : null;
    const val = resolveFloorRowReason(row, kind, agentsById, worksById, {
      includeAsk,
      ...(meta?.hasDismissed
        ? { dismissedFilter: { activeAgentIds: meta.activeAgentIds, activeWorkIds: meta.activeWorkIds } }
        : {}),
    });
    rowReasonCache.set(ck, val);
    return val;
  };
  const dismissMetaForRow = (row: FeatureRow, isStalled: boolean) => {
    const ck = `${row.key}\0${isStalled ? 1 : 0}`;
    const hit = dismissMetaCache.get(ck);
    if (hit) return hit;
    const eventTokens = new Set<string>();
    const activeAgentIds = new Set<string>();
    const activeWorkIds = new Set<string>();
    let hasDismissed = false;
    const entryForToken = (tok: string): FloorDismissEntry => ({
      id: `floor:ub:${shortHashToken(`${projectHashKey}\0${tok}`)}`,
      signature: shortHashToken(tok),
    });
    const rt = timing.rows[row.key];
    if (isStalled) {
      const stalledAt = Math.trunc(rt?.lastSignAt ?? rt?.startedAt ?? 0);
      const stalledWorkIds = [...new Set((row.workIds ?? []).map(low).filter(Boolean))].sort();
      const stalledAgentIds = [...new Set((row.agentIds ?? []).map(clean).filter(Boolean))].sort();
      if (stalledWorkIds.length > 0) {
        for (const wid of stalledWorkIds) eventTokens.add(`st:w:${shortHashToken(wid)}:${stalledAt}`);
      } else if (stalledAgentIds.length > 0) {
        for (const aid of stalledAgentIds) eventTokens.add(`st:a:${shortHashToken(aid)}:${stalledAt}`);
      } else {
        eventTokens.add(`st:r:${shortHashToken(row.key)}:${stalledAt}`);
      }
    } else {
      const errorAgentIds = new Set<string>();
      for (const e of row.errors ?? []) if (clean(e?.id)) errorAgentIds.add(clean(e.id));
      if (clean(row.dismissAgent?.id)) errorAgentIds.add(clean(row.dismissAgent!.id));
      for (const id of row.agentIds ?? []) {
        if (agentsById.get(id)?.agent.status === "error") errorAgentIds.add(id);
      }
      for (const aid of errorAgentIds) {
        const a = agentsById.get(aid)?.agent as (Member["agent"] & { lastPromptAt?: unknown }) | undefined;
        const turnId = clean(a?.errorTurnId);
        const tok = turnId
          ? `a:${shortHashToken(aid)}:t:${shortHashToken(turnId)}`
          : `a:${shortHashToken(aid)}:at:${Math.trunc(
              parseMsOrNull(a?.attentionTimestamp)
                ?? parseMsOrNull(a?.activeTurn?.startedAt)
                ?? parseMsOrNull(a?.lastPromptAt)
                ?? parseMsOrNull(a?.lastUserMessageAt)
                ?? 0,
            )}`;
        eventTokens.add(tok);
        const entry = entryForToken(tok);
        if (isHidden(entry.id, entry.signature)) hasDismissed = true;
        else activeAgentIds.add(aid);
      }
      // Include only the latest non-review attempt when it actually failed (unparseable reviews never enter).
      for (const wid of row.workIds ?? []) {
        const w = worksById.get(low(wid));
        if (!w) continue;
        const latestFailed = latestFailedWorkAttempt(w);
        let tok: string | null = null;
        if (latestFailed) {
          const pm = latestFailed as { id?: unknown; attemptId?: unknown; runId?: unknown; ts?: unknown };
          const eid = clean(pm.id) || clean(pm.attemptId) || clean(pm.runId);
          tok = eid
            ? `w:${shortHashToken(low(wid))}:e:${shortHashToken(eid)}`
            : `w:${shortHashToken(low(wid))}:at:${Math.trunc(parseMsOrNull(pm.ts) ?? 0)}`;
        } else if (errorAgentIds.size === 0) {
          const ts = parseMsOrNull(w.retired?.ts)
            ?? parseMsOrNull(w.heldAt)
            ?? parseMsOrNull(w.parkedAt)
            ?? 0;
          if (ts > 0) tok = `w:${shortHashToken(low(wid))}:at:${Math.trunc(ts)}`;
        }
        if (tok) {
          eventTokens.add(tok);
          const entry = entryForToken(tok);
          if (isHidden(entry.id, entry.signature)) hasDismissed = true;
          else activeWorkIds.add(low(wid));
        } else if (errorAgentIds.size === 0) {
          activeWorkIds.add(low(wid));
        }
      }
    }
    const dismissEntries: FloorDismissEntry[] = [...eventTokens]
      .sort()
      .map(entryForToken);
    const meta = {
      dismissEntries,
      dismissId: dismissEntries[0]?.id ?? null,
      dismissSignature: dismissEntries[0]?.signature ?? null,
      activeAgentIds,
      activeWorkIds,
      hasDismissed,
    };
    dismissMetaCache.set(ck, meta);
    return meta;
  };
  const isDismissMetaHidden = (meta: { dismissEntries: readonly FloorDismissEntry[] }): boolean =>
    meta.dismissEntries.length > 0 && meta.dismissEntries.every(e => isHidden(e.id, e.signature));
  // M2: Single shared helper so Unblock, Map tile, and Inspect all pick failure reasons
  // from non-dismissed rows only.
  const failureKindRank: Record<FloorUnblockKind, number> = {
    failed: 0,
    "needs-you": 1,
    waiting: 2,
    stalled: 3,
    paused: 4,
  };
  const rowHasAgentError = (r: FeatureRow): boolean =>
    (r.agentIds ?? []).some(id => agentsById.get(id)?.agent.status === "error");
  const activeFailureForRows = (
    rows: readonly FeatureRow[],
  ): { row: FeatureRow; kind: FloorUnblockKind; reason: string | null } | null => {
    const active = rows.filter(r => !dismissedRowKeys.has(r.key));
    if (!active.length) return null;
    const ranked = active
      .map(r => {
        const hasFail = rowHasRecordedFailure(r, agentsById, worksById);
        const rt = timing.rows[r.key];
        const isStall = !disconnected && typeof rt?.frozenMs === "number" && !hasFail;
        const kind: FloorUnblockKind = isStall ? "stalled" : classifyStoppedRow(r, worksById, rowHasAgentError(r)).kind;
        return { row: r, kind, rank: failureKindRank[kind] };
      })
      .sort((a, b) => a.rank - b.rank);
    const best = ranked[0];
    return { row: best.row, kind: best.kind, reason: cachedRowReason(best.row, best.kind) };
  };
  const dismissedRowKeys = new Set<string>();
  for (const row of allRows) {
    if (isFinishedPromiseNoOpenWork(row.key, row)) continue;
    const hasOpenAsk = row.state === "needs-owner" || (row.actionableItems?.length ?? 0) > 0 || !!row.ask;
    const rt: FeatureRowTiming | undefined = timing.rows[row.key];
    const hasFailure = rowHasRecordedFailure(row, agentsById, worksById);
    const isStalled = !hasOpenAsk && !disconnected && typeof rt?.frozenMs === "number" && !hasFailure;
    if (!isStalled && !hasFailure) continue;
    const meta = dismissMetaForRow(row, isStalled);
    if (isDismissMetaHidden(meta)) dismissedRowKeys.add(row.key);
  }

  const mapTiles: FloorMapTile[] = orderedGroups.map((g): FloorMapTile => {
    const isUnmapped = g.key === "unmapped";
    const rowKeys = [...new Set(g.pieces.map(p => p.rowKey).filter((k): k is string => !!k))];
    const workIds = [...new Set(rowKeys.flatMap(rk => rowByKey.get(rk)?.workIds ?? []))];
    const agentIds = [...new Set(g.pieces.flatMap(p => p.agentIds))];
    const actionableItems = g.pieces.flatMap(p => p.actionableItems).map(cleanActionItem);
    const cleanedTitle = g.title;
    const cleanedPieces = g.pieces.map(p => {
      const acts = p.actionableItems.map(cleanActionItem);
      return acts.every((a, i) => a === p.actionableItems[i]) ? p : { ...p, actionableItems: acts };
    });
    const reworkCount = reworkCountForWorks(workIds, worksById);
    const hasApproved = rowKeys.some(rk => approvedRowKeys.has(rk))
      || (g.groupedBy === "promise" && approvedPromiseIds.has(normPromiseKey(g.key)));
    const allErroredRows = rowKeys.map(rk => rowByKey.get(rk)).filter((r): r is FeatureRow => !!r && rowHasRecordedFailure(r, agentsById, worksById));
    const erroredRows = allErroredRows.filter(r => !dismissedRowKeys.has(r.key));
    const hasErrored = erroredRows.length > 0;
    const allStoppedDismissed = allErroredRows.length > 0 && erroredRows.length === 0;
    const stoppedClassifications = erroredRows.map(r => classifyStoppedRow(r, worksById, rowHasAgentError(r)));
    const stoppedLabel = stoppedClassifications.some(c => c.kind === "failed")
      ? "Failed"
      : stoppedClassifications.some(c => c.kind === "waiting")
        ? "Waiting for you"
        : stoppedClassifications.some(c => c.badge === "Stopped")
          ? "Stopped"
          : stoppedClassifications.length > 0
            ? "Paused"
            : null;
    const allStalledKeys = !disconnected ? rowKeys.filter(rk => typeof timing.rows[rk]?.frozenMs === "number") : [];
    const activeStalledKeys = allStalledKeys.filter(rk => !dismissedRowKeys.has(rk));
    const hasStalled = activeStalledKeys.length > 0;
    const allStalledDismissed = allStalledKeys.length > 0 && activeStalledKeys.length === 0;
    const unitTruths = unitTruthsByGroup.get(g.key) ?? [];
    const baseTone = tileToneOf(g, reworkCount, hasApproved);
    let tone = baseTone;
    let isTileLive = g.live;
    let tileState: FloorTileState =
      baseTone === "live"
        ? "live"
        : baseTone === "building" || baseTone === "checking" || baseTone === "rework"
          ? "moving"
          : baseTone === "blocked"
            ? "blocked"
            : baseTone === "needs"
              ? "needs"
              : baseTone === "built"
                ? "needs-review"
                : "next";
    let statusText = tileStatusText(tone, g, reworkCount, { hasErrored, hasStalled, stoppedLabel });
    const total = g.pieces.length;
    let builtCount = countDonePieces(g.pieces);
    let tilePieces = cleanedPieces;

    // Derive honest state strictly from evaluateUnitTruth.
    // A failed review on ANY unit must show on the tile (even when a planned sibling is present).
    const failedUnits = unitTruths.filter(u => u.state === "review-failed");
    const readyUnits = unitTruths.filter(u => u.state === "ready");
    const summary = summarizeUnitTruths(unitTruths);
    if (failedUnits.length > 0 && baseTone !== "needs") {
      tone = "blocked";
      tileState = "blocked";
      isTileLive = false;
      statusText = readyUnits.length > 0
        ? `${readyUnits.length} built, ${failedUnits.length} failed`
        : "Review failed";
    } else if (failedUnits.length > 0 && baseTone === "needs") {
      tileState = "needs";
      statusText = statusText ? `${statusText} · Review failed` : "Review failed";
    } else if (unitTruths.length > 0 && summary.allLive && baseTone !== "needs") {
      tone = "live";
      tileState = "live";
      isTileLive = true;
      statusText = reworkCount ? `r${reworkCount} pass` : "";
      // Project verified live unitTruths onto tile pieces so evidence-only consumers (e.g. FloorView live split)
      // never see a verified live unit still labeled "notStarted".
      if (unitTruths.length === cleanedPieces.length && cleanedPieces.every(p => !p.hold)) {
        tilePieces = cleanedPieces.map((p, i) => (unitTruths[i]?.isLive && p.state !== "live" ? { ...p, state: "live" } : p));
        builtCount = total;
      }
    } else if ((baseTone === "built" || baseTone === "live") && unitTruths.length > 0) {
      const nonLive = unitTruths.filter(u => u.state !== "live");
      const blockedUnits = unitTruths.filter(u => u.state === "blocked");
      isTileLive = false;
      if (summary.allLanded) {
        tone = "planned";
        tileState = summary.hasWaitingRestart ? "waiting-restart" : "landed";
        statusText = summary.label;
      } else if (blockedUnits.length > 0) {
        if (allStoppedDismissed) {
          tone = "planned";
          tileState = "needs-review";
          statusText = "Needs review";
        } else {
          tone = "blocked";
          tileState = "blocked";
          statusText = stoppedLabel || "Blocked";
        }
      } else if (isUnmapped) {
        tone = "planned";
        tileState = "needs-review";
        statusText = `${total} unmapped`;
      } else if (readyUnits.length === nonLive.length && nonLive.length > 0) {
        tone = "built";
        tileState = "ready";
        statusText = total >= 2 ? `${builtCount}/${total} built` : "Built, not live";
      } else if (readyUnits.length > 0) {
        tone = "planned";
        tileState = "needs-review";
        statusText = `${readyUnits.length}/${nonLive.length} built`;
      } else {
        tone = "planned";
        const waitingRestart = nonLive.some(u => u.isWaitingRestart);
        const unknownRunning = nonLive.some(u => u.inRunningUnknown);
        const hasUnknownReview = nonLive.some(u => !!u.reviewNote);
        tileState = waitingRestart ? "waiting-restart" : unknownRunning ? "landed" : "needs-review";
        statusText = waitingRestart
          ? "Waiting for restart"
          : unknownRunning
            ? "Landed"
            : hasUnknownReview
              ? "In review"
              : "Needs review";
      }
    } else if (!hasErrored && !hasStalled && (allStoppedDismissed || allStalledDismissed) && tileState === "blocked" && failedUnits.length === 0) {
      // Dismissed failure/stop/stall stays visible on the map only when NO sibling failure/stop/stall remains active.
      tone = "planned";
      isTileLive = false;
      tileState = builtCount >= total && total > 0 ? "needs-review" : "next";
      statusText = builtCount >= total && total > 0
        ? "Needs review"
        : (formatProgressRatio(builtCount, total) ?? "Not started");
    }

    const stepRatio = total >= 2 && !isTileLive ? formatProgressRatio(builtCount, total) : null;
    const progress = total >= 2 ? Math.max(0, Math.min(1, builtCount / total)) : isTileLive ? 1 : null;

    // Optional step line only when backed by real tool/active piece name or recorded finish time.
    let finishTimeLabel: string | null = null;
    if (isTileLive) {
      let latestEnded = -Infinity;
      for (const rk of rowKeys) {
        const end = finishedEndedAtByKey.get(rk);
        if (typeof end === "number" && end > latestEnded) latestEnded = end;
      }
      if (!Number.isFinite(latestEnded)) {
        for (const wid of workIds) {
          const w = worksById.get(low(wid));
          const pub = Date.parse(clean(w?.publish?.finishedAt));
          if (Number.isFinite(pub) && pub > latestEnded) latestEnded = pub;
        }
      }
      if (Number.isFinite(latestEnded)) finishTimeLabel = formatEtTime(latestEnded);
    }

    let stepText: string | null = null;
    let blockedReason: string | null = null;
    const firstReviewNote = unitTruths.find(u => u.reviewNote)?.reviewNote ?? null;
    if (tone === "live") {
      stepText = finishTimeLabel ?? (total >= 2 ? formatProgressRatio(builtCount, total) : null);
    } else if (tone === "building" || tone === "checking" || tone === "rework") {
      const activePiece = g.pieces.find(p => p.state === "checking" || p.state === "building");
      const activeRow = activePiece?.rowKey ? rowByKey.get(activePiece.rowKey) : undefined;
      const activity = plainStepActivity(activeRow?.tool?.name);
      stepText = activity || (activePiece && activePiece.title !== g.title ? activePiece.title : null);
    } else if (tone === "needs") {
      stepText = isHumanText(actionableItems[0]?.text) ?? null;
    } else if (tone === "blocked") {
      const picked = activeFailureForRows(erroredRows);
      blockedReason = picked?.reason ?? null;
      stepText = blockedReason;
    } else if (firstReviewNote && tileState === "needs-review") {
      stepText = firstReviewNote;
    } else if (isUnmapped) {
      stepText = `${total} ${total === 1 ? "item" : "items"} with no recorded feature`;
    }

    const firstRowKey = rowKeys[0] ?? null;
    const firstRow = firstRowKey ? rowByKey.get(firstRowKey) : undefined;
    const firstTiming = firstRowKey ? timing.rows[firstRowKey] : undefined;
    const featureKey = pickFeatureKeyForGroup(g);
    const primaryAgent = agentIds.map(id => agentsById.get(id)).find(Boolean);
    const workerLabel = primaryAgent ? workerLabelForAgent(primaryAgent, firstTiming?.providers ?? []) : null;
    const lastLine = firstRow ? lastMeaningfulLineForRow(firstRow, agentsById, worksById) : null;
    const startedAt = typeof firstTiming?.startedAt === "number" && Number.isFinite(firstTiming.startedAt)
      && (tone === "building" || tone === "checking" || tone === "rework")
      ? firstTiming.startedAt
      : null;
    const elapsedText = startedAt !== null
      ? formatDurationShort(Math.max(0, activityNow - startedAt))
      : null;

    const waitsOn = (firstTiming?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x);
    const unblocks = (firstTiming?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x);

    const tile: FloorMapTile = {
      key: g.key,
      title: cleanedTitle,
      tone,
      tileState,
      isLive: isTileLive,
      isUnmapped,
      statusText,
      stepText,
      finishTimeLabel,
      progress,
      stepRatio,
      reworkCount,
      pieceCount: total,
      builtCount,
      rowKey: firstRowKey,
      workIds,
      agentIds,
      actionableItems,
      pieces: tilePieces,
    };

    const chunks = g.pieces.length >= 2
      ? chunksForPieces(
          cleanedPieces,
          tone === "checking" ? "checking" : tone === "rework" ? "rework" : tone === "blocked" ? "stalled" : "building",
          reworkCount,
        )
      : [];

    const chunksTitle = total >= 2 ? formatProgressRatio(builtCount, total) : null;
    stateSignatures[`tile:${g.key}`] = `${tone}:${statusText}`;
    const inspActiveFailure = activeFailureForRows(erroredRows);
    const inspReason = blockedReason
      ?? inspActiveFailure?.reason
      ?? (firstRow && !dismissedRowKeys.has(firstRow.key)
        ? (rowHasRecordedFailure(firstRow, agentsById, worksById)
            ? cachedRowReason(firstRow, classifyStoppedRow(firstRow, worksById, rowHasAgentError(firstRow)).kind)
            : cachedRowReason(firstRow, "paused"))
        : (firstReviewNote && tileState === "needs-review" ? cleanText(firstReviewNote) : null));
    inspectors[g.key] = {
      key: g.key,
      title: cleanedTitle,
      badge: tone === "live" ? (statusText ? `Live · ${statusText}` : "Live") : statusText,
      tone,
      workerLabel,
      stepText,
      stepRatio,
      chunksTitle,
      startedAt,
      elapsedText,
      lastLine,
      reason: inspReason,
      detail: firstRow?.next ? isHumanText(firstRow.next) : null,
      chunks,
      pieces: buildInspectorPieces(cleanedPieces, unitTruths, rowByKey, worksById, resolveGoal, cleanText),
      waitsOn,
      unblocks,
      featureKey,
      agentId: primaryAgent?.agent.id ?? null,
      workId: workIds[0] ?? null,
      actionableItem: actionableItems[0] ?? null,
      actionableItems,
      rowKey: firstRowKey,
      canDecide: actionableItems.length > 0 || !!firstRow?.ask,
      decideKind: actionableItems.length > 0 || firstRow?.ask ? "actionable" : null,
    };

    return tile;
  });

  // Unblock first: owner asks, failures, and (ONLY when connected!) stalled workers.
  const unblock: FloorUnblockItem[] = [];
  const dismissedUnblock: FloorUnblockItem[] = [];
  const seenUnblockKeys = new Set<string>();
  for (const row of allRows) {
    if (isFinishedPromiseNoOpenWork(row.key, row)) continue;
    const rt: FeatureRowTiming | undefined = timing.rows[row.key];
    const items = (row.actionableItems ?? []).map(cleanActionItem);
    const cleanedRowName = row.name;
    const isNeedsYouRow = row.state === "needs-owner" || items.length > 0 || !!row.ask;
    if (isNeedsYouRow) {
      const firstAction = items[0] ?? null;
      const reason = cachedRowReason(row, "needs-you", true);
      const ageSinceAt = rt?.lastSignAt ?? null;
      const ageMs = ageSinceAt !== null ? Math.max(0, activityNow - ageSinceAt) : null;
      const key = `ub:${row.key}`;
      if (!seenUnblockKeys.has(key)) {
        seenUnblockKeys.add(key);
        const item: FloorUnblockItem = {
          key,
          kind: "needs-you",
          tag: "NEEDS YOU",
          title: cleanedRowName,
          reason,
          ageText: ageMs !== null ? formatUnblockAgeLabel("needs-you", formatDurationShort(ageMs)) : null,
          ageSinceAt,
          rowKey: row.key,
          workId: row.workIds?.[0] ?? null,
          workIds: [...(row.workIds ?? [])],
          agentId: row.agentIds[0] ?? null,
          featureKey: groupByRowKey.get(row.key) ? pickFeatureKeyForGroup(groupByRowKey.get(row.key)!) : null,
          actionKind: "decide",
          actionLabel: "Decide",
          actionableItem: firstAction,
          actionableItems: items,
        };
        unblock.push(item);
        stateSignatures[key] = "needs-you";
        inspectors[key] = inspectors[row.key] ?? {
          key,
          title: cleanedRowName,
          badge: "Needs you",
          tone: "needs",
          workerLabel: null,
          stepText: null,
          startedAt: null,
          elapsedText: null,
          lastLine: null,
          reason,
          detail: null,
          chunks: [],
          pieces: [],
          waitsOn: (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x),
          unblocks: (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x),
          featureKey: item.featureKey,
          agentId: item.agentId,
          workId: item.workId,
          actionableItem: firstAction,
          actionableItems: items,
          rowKey: row.key,
          canDecide: true,
          decideKind: "actionable",
        };
      }
    }

    const hasFailure = rowHasRecordedFailure(row, agentsById, worksById);
    // M3: a held row with an owner ask AND a recorded failure emits a separately keyed failure entry with its own Dismiss.
    const isStalled = !isNeedsYouRow && !disconnected && typeof rt?.frozenMs === "number" && !hasFailure;
    if (isStalled || hasFailure) {
      const stoppedCls = isStalled
        ? null
        : (isNeedsYouRow
            ? { kind: "failed" as const, tag: "FAILED" as const, badge: "Failed" as const }
            : classifyStoppedRow(row, worksById, rowHasAgentError(row)));
      const kind: FloorUnblockKind = isStalled ? "stalled" : stoppedCls!.kind;
      const tag = isStalled ? "STALLED" : stoppedCls!.tag;
      const badge = isStalled ? "Stalled" : stoppedCls!.badge;
      const tone: FloorTileTone = kind === "waiting" ? "needs" : kind === "paused" ? "planned" : "blocked";
      const reason = cachedRowReason(row, kind, !isNeedsYouRow);
      const ageSinceAt = isStalled ? null : (rt?.lastSignAt ?? null);
      const ageMs = isStalled
        ? rt!.frozenMs!
        : ageSinceAt !== null
          ? Math.max(0, activityNow - ageSinceAt)
          : null;
      const meta = dismissMetaForRow(row, isStalled);
      const isDismissed = isDismissMetaHidden(meta);
      const key = isNeedsYouRow ? `ub:${row.key}:fail` : `ub:${row.key}`;
      if (!seenUnblockKeys.has(key)) {
        seenUnblockKeys.add(key);
        const item: FloorUnblockItem = {
          key,
          kind,
          tag,
          title: cleanedRowName,
          reason,
          ageText: ageMs !== null ? formatUnblockAgeLabel(kind, formatDurationShort(ageMs)) : null,
          ageSinceAt,
          rowKey: row.key,
          workId: row.workIds?.[0] ?? null,
          workIds: [...(row.workIds ?? [])],
          agentId: row.agentIds[0] ?? null,
          featureKey: groupByRowKey.get(row.key) ? pickFeatureKeyForGroup(groupByRowKey.get(row.key)!) : null,
          actionKind: kind === "waiting" ? "decide" : "inspect",
          actionLabel: kind === "waiting" ? "Decide" : "Inspect",
          actionableItem: null,
          ...(meta.dismissEntries.length > 0
            ? {
                dismissId: meta.dismissId,
                dismissSignature: meta.dismissSignature,
                dismissEntries: meta.dismissEntries,
              }
            : {}),
        };
        if (isDismissed) dismissedUnblock.push(item);
        else unblock.push(item);
        if (!isDismissed) stateSignatures[key] = kind;
        inspectors[key] = {
          key,
          title: cleanedRowName,
          badge,
          tone,
          workerLabel: workerLabelForAgent(agentsById.get(row.agentIds[0] ?? ""), rt?.providers ?? []),
          stepText: plainStepActivity(row.tool?.name),
          startedAt: typeof rt?.startedAt === "number" && Number.isFinite(rt.startedAt) ? rt.startedAt : null,
          elapsedText: rt?.startedAt ? formatDurationShort(Math.max(0, activityNow - rt.startedAt)) : null,
          lastLine: lastMeaningfulLineForRow(row, agentsById, worksById),
          reason,
          detail: null,
          chunks: [],
          pieces: (() => {
            const g = groupByRowKey.get(row.key);
            if (!g) return [];
            const ownPieces = g.pieces.filter(p => p.rowKey === row.key);
            return buildInspectorPieces(ownPieces, ownPieces.map(truthForPiece), rowByKey, worksById, resolveGoal, cleanText);
          })(),
          waitsOn: (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x),
          unblocks: (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x),
          featureKey: item.featureKey,
          agentId: item.agentId,
          workId: item.workId,
          actionableItem: null,
          rowKey: row.key,
          canDecide: kind === "waiting",
          decideKind: kind === "waiting" ? "actionable" : null,
          ...(meta.dismissEntries.length > 0
            ? {
                dismissId: meta.dismissId,
                dismissSignature: meta.dismissSignature,
                dismissEntries: meta.dismissEntries,
              }
            : {}),
        };
      }
    }
  }

  // Proposals awaiting owner OK also belong in Unblock first.
  for (const c of timing.timeline.coming) {
    if (!c.awaitingOwnerOk) continue;
    if (isFinishedPromiseNoOpenWork(c.key)) continue;
    const key = `ub:${c.key}`;
    if (seenUnblockKeys.has(key)) continue;
    seenUnblockKeys.add(key);
    const rt = timing.rows[c.key];
    const cleanedComingName = c.name;
    const item: FloorUnblockItem = {
      key,
      kind: "needs-you",
      tag: "NEEDS YOU",
      title: cleanedComingName,
      reason: "Needs your OK to start",
      ageText: null,
      ageSinceAt: null,
      rowKey: c.key,
      workId: null,
      agentId: null,
      featureKey: null,
      actionKind: "decide",
      actionLabel: "Decide",
      actionableItem: null,
    };
    unblock.push(item);
    stateSignatures[key] = "proposal";
    inspectors[key] = {
      key,
      title: cleanedComingName,
      badge: "Needs your OK",
      tone: "needs",
      workerLabel: null,
      stepText: null,
      startedAt: null,
      elapsedText: null,
      lastLine: null,
      reason: "Needs your OK to start",
      detail: null,
      chunks: [],
      pieces: [],
      waitsOn: (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x),
      unblocks: (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x),
      featureKey: null,
      agentId: null,
      workId: null,
      actionableItem: null,
      rowKey: c.key,
      canDecide: true,
      decideKind: "proposal",
    };
  }

  // Moving now cards: active building / checking work items, deduped by canonical unit/row key.
  const moving: FloorMovingCard[] = [];
  const movingUnitIdByKey = new Map<string, string>();
  const seenMovingDedupeKeys = new Set<string>();
  const movingWorkKeys = new Set<string>();
  for (const row of timing.timeline.shown) {
    if (isFinishedPromiseNoOpenWork(row.key, row)) continue;
    const rt: FeatureRowTiming | undefined = timing.rows[row.key];
    const isActive = row.state === "running" || rt?.isChecking === true;
    if (!isActive) continue;
    const workIds = row.workIds ?? [];
    const mvDedupeKey = workIds.length === 1 && low(workIds[0])
      ? `unit:${low(workIds[0])}`
      : /^unit:(.+)$/i.test(row.key)
        ? `unit:${low(row.key.slice(5))}`
        : `row:${low(row.key)}`;
    if (seenMovingDedupeKeys.has(mvDedupeKey)) continue;
    seenMovingDedupeKeys.add(mvDedupeKey);
    movingWorkKeys.add(low(row.key));
    for (const wid of workIds) {
      if (low(wid)) movingWorkKeys.add(`unit:${low(wid)}`);
    }
    const reworkCount = reworkCountForWorks(workIds, worksById);
    // Disconnected freezes activity cues; workers are NOT newly marked stalled while offline.
    const stalled = !disconnected && typeof rt?.frozenMs === "number";
    const state: FloorMovingCard["state"] = stalled
      ? "stalled"
      : rt?.isChecking
        ? "checking"
        : reworkCount
          ? "rework"
          : "building";
    const pillLabel = state === "stalled"
      ? "STALLED"
      : state === "checking"
        ? "CHECKING"
        : state === "rework"
          ? `REWORK r${reworkCount}`
          : "BUILDING";
    const group = groupByRowKey.get(row.key);
    const rowAgents = row.agentIds
      .map(id => agentsById.get(id))
      .filter((m): m is Member => !!m);
    const runningAgents = rowAgents.filter(m => m.agent.status === "running");
    const primaryAgent = (rt?.isChecking ? runningAgents.find(isReviewerMember) : undefined)
      ?? runningAgents[0] ?? rowAgents[0];
    const jobIds = new Set(workIds.map(low).filter(Boolean));
    for (const m of rowAgents) {
      const unit = low(m.agent.labels?.unit);
      if (unit) jobIds.add(unit);
    }
    const linkedWorkIds = [...jobIds];
    // A promise can explicitly record steps that no longer have an open work row.
    const stepIds = new Set(jobIds);
    for (const key of row.promiseGroups ?? []) {
      for (const wid of promiseWorkIds.get(key) ?? []) stepIds.add(low(wid));
    }
    const rowAgentIds = new Set(row.agentIds);
    const ownPieces = (group?.pieces ?? []).filter(p => isOwnJobPiece(p, row, stepIds, rowAgentIds));
    const hasStepList = ownPieces.length >= 2;
    const chunks = chunksForPieces(hasStepList ? ownPieces : undefined, state, reworkCount);
    const workerLabel = workerLabelForAgent(primaryAgent, rt?.providers ?? []);
    const turnStartedAt = currentTurnStartedAt(primaryAgent?.agent, linkedWorkIds, worksById, activityNow);
    const turnElapsedText = turnStartedAt !== null ? formatDurationShort(activityNow - turnStartedAt) : null;
    // M5: "Last active" is the newest of every activity time recorded (owner message, turn start, agent update, open tool, lastPromptAt, timing.lastSignAt).
    const activityCandidates: number[] = [];
    for (const id of row.agentIds) {
      const m = agentsById.get(id);
      if (!m) continue;
      const a = m.agent as typeof m.agent & { lastActivityAt?: unknown; lastPromptAt?: unknown };
      for (const raw of [a.lastActivityAt, a.updatedAt, a.openToolSince, a.lastUserMessageAt, a.activeTurn?.startedAt, a.lastPromptAt]) {
        const ms = parseMsOrNull(raw);
        if (ms !== null && ms <= activityNow) activityCandidates.push(ms);
      }
    }
    if (typeof rt?.lastSignAt === "number" && Number.isFinite(rt.lastSignAt) && rt.lastSignAt <= activityNow) {
      activityCandidates.push(rt.lastSignAt);
    }
    const lastActiveAt = activityCandidates.length ? Math.max(...activityCandidates) : null;
    const lastActiveText = formatLastActiveLabel(lastActiveAt, activityNow, stalled);
    // Total start time: timing.startedAt, else earliest dispatch/createdAt of linked work items.
    let startedAt = typeof rt?.startedAt === "number" && Number.isFinite(rt.startedAt) ? rt.startedAt : null;
    for (const wid of linkedWorkIds) {
      const w = worksById.get(wid);
      if (!w) continue;
      for (const att of w.dispatch?.attempts ?? []) {
        const ts = parseMsOrNull(att?.ts);
        if (ts !== null && (startedAt === null || ts < startedAt)) startedAt = ts;
      }
      const cts = parseMsOrNull(w.createdAt);
      if (cts !== null && (startedAt === null || cts < startedAt)) startedAt = cts;
    }
    const elapsedText = startedAt !== null ? formatDurationShort(Math.max(0, activityNow - startedAt)) : null;
    const startedLabel = formatStartedLabel(startedAt, activityNow);
    const checkLoop = reviewLoopForRow(row, linkedWorkIds, worksById, allMembers, status?.reviewVerdicts);
    const doneCount = countDonePieces(ownPieces);
    const stepRatio = formatProgressRatio(doneCount, ownPieces.length);
    const stepText = stepTextForRow(row, { done: doneCount, total: ownPieces.length });
    const chunksTitle = stepRatio;
    const lastLine = lastMeaningfulLineForRow(row, agentsById, worksById);
    const key = `mv:${row.key}`;
    const featureKey = group ? pickFeatureKeyForGroup(group) : null;
    const waitsOn = (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x);
    const unblocks = (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x);
    const featureLabelByLow = new Map<string, string>();
    const rawIdCandidates: string[] = [];
    for (const wid of workIds) {
      const c = clean(wid);
      if (c) rawIdCandidates.push(c);
    }
    for (const m of rowAgents) {
      const labels = (m.agent.labels ?? {}) as Record<string, string>;
      const feat = clean(labels.feature);
      if (feat && !featureLabelByLow.has(low(feat))) featureLabelByLow.set(low(feat), feat);
      const u = clean(labels.unit);
      if (u) rawIdCandidates.push(u);
      const br = clean(labels.branch);
      if (br) rawIdCandidates.push(br);
      const wt = worktreeUnitFromCwd(m.agent.cwd);
      if (wt) rawIdCandidates.push(wt);
    }
    const rowIdSlugs = new Set<string>();
    const slugToRawId = new Map<string, string>();
    for (const rawId of rawIdCandidates) {
      const stripped = rawId.replace(/^(?:unit:|work:|next:[^:]*:|wt:[^/]+\/)/i, "");
      const variants = [stripped, stripped.replace(/-r\d+$/i, ""), humanizeUnitId(stripped)];
      for (const v of variants) {
        const sw = slugWords(v);
        if (!sw) continue;
        rowIdSlugs.add(sw);
        if (!slugToRawId.has(sw)) slugToRawId.set(sw, stripped);
      }
    }
    const primaryUnitId = rawIdCandidates.find(id => /[-_]/.test(id)) ?? rawIdCandidates[0] ?? "";
    const sharedFeatureLabel = featureLabelByLow.size === 1 ? [...featureLabelByLow.values()][0] : null;
    const cleanedFeatureTitle = group ? group.title : null;
    const rowNameSlug = slugWords(row.name);
    const nameMatchedRawId = rowNameSlug ? slugToRawId.get(rowNameSlug) ?? null : null;
    const nameIsFromId = Boolean(nameMatchedRawId) && (
      row.nameSource === "unit"
      || row.nameSource === "work"
      || row.nameSource === "job"
      || /[-_]/.test(nameMatchedRawId!)
    );
    const titleFallback = sharedFeatureLabel
      || (group && group.key !== "unmapped" && cleanedFeatureTitle && !isRawIdText(cleanedFeatureTitle)
        ? cleanedFeatureTitle
        : null);
    const cleanedMovingTitle = nameIsFromId
      ? (titleFallback && !isRawIdText(titleFallback)
        ? titleFallback
        : humanizeUnitId(nameMatchedRawId!))
      : row.name;
    const pieceFeatureTitle = titleFallback && !isRawIdText(titleFallback) ? titleFallback : null;
    const orderedPieces = hasStepList
      ? orderedOwnPiecesForList(ownPieces, state, { featureTitle: pieceFeatureTitle, idSlugs: rowIdSlugs })
      : [];
    const stalledReason = stalled ? (cachedRowReason(row, "stalled") ?? "Worker has been quiet") : null;
    const cleanedRowActions = (row.actionableItems ?? []).map(cleanActionItem);
    const doing = doingForMovingRow(rowAgents, lastLine, [cleanedMovingTitle, row.name]);
    movingUnitIdByKey.set(key, primaryUnitId);

    moving.push({
      key,
      title: cleanedMovingTitle,
      featureTitle: cleanedFeatureTitle,
      state,
      pillLabel,
      reason: stalledReason,
      workerLabel,
      agentId: primaryAgent?.agent.id ?? row.agentIds[0] ?? null,
      stepText,
      stepRatio,
      chunksTitle,
      turnStartedAt,
      turnElapsedText,
      lastActiveAt,
      lastActiveText,
      startedAt,
      elapsedText,
      startedLabel,
      doing,
      lastLine,
      chunks,
      pieces: orderedPieces,
      waitsOn,
      unblocks,
      reworkCount,
      checkRound: checkLoop.checkRound,
      failedChecks: checkLoop.failedChecks,
      checkLoopLabel: checkLoop.checkLoopLabel,
      stalled,
      frozenMs: stalled ? rt?.frozenMs ?? null : null,
      rowKey: row.key,
      workIds,
      featureKey,
    });
    stateSignatures[key] = state;
    inspectors[key] = {
      key,
      title: cleanedMovingTitle,
      badge: checkLoop.checkLoopLabel ? `${pillLabel} · ${checkLoop.checkLoopLabel}` : pillLabel,
      tone: state === "stalled" ? "blocked" : state === "checking" ? "checking" : state === "rework" ? "rework" : "building",
      workerLabel,
      stepText,
      stepRatio,
      chunksTitle,
      turnStartedAt,
      turnElapsedText,
      lastActiveAt,
      lastActiveText,
      startedAt,
      elapsedText,
      startedLabel,
      checkLoopLabel: checkLoop.checkLoopLabel,
      doing,
      lastLine,
      reason: stalledReason,
      detail: null,
      chunks: hasStepList ? chunks : [],
      pieces: hasStepList ? buildInspectorPieces(ownPieces, ownPieces.map(truthForPiece), rowByKey, worksById, resolveGoal, cleanText) : [],
      waitsOn,
      unblocks,
      featureKey,
      agentId: primaryAgent?.agent.id ?? row.agentIds[0] ?? null,
      workId: workIds[0] ?? null,
      actionableItem: cleanedRowActions[0] ?? null,
      actionableItems: cleanedRowActions,
      rowKey: row.key,
      canDecide: cleanedRowActions.length > 0 || !!row.ask,
      decideKind: cleanedRowActions.length > 0 || row.ask ? "actionable" : null,
    };
  }

  // Never let two different moving cards end up with the same name: add unit words after " · ".
  {
    const titleBuckets = new Map<string, FloorMovingCard[]>();
    for (const m of moving) {
      const k = low(m.title);
      if (!k) continue;
      const bucket = titleBuckets.get(k);
      if (bucket) bucket.push(m);
      else titleBuckets.set(k, [m]);
    }
    for (const bucket of titleBuckets.values()) {
      if (bucket.length < 2) continue;
      for (const m of bucket) {
        const rawUnit = movingUnitIdByKey.get(m.key) ?? "";
        const unitWords = rawUnit ? humanizeUnitId(rawUnit) : "";
        if (unitWords && low(unitWords) !== low(m.title)) {
          m.title = `${m.title} · ${unitWords}`;
          const insp = inspectors[m.key];
          if (insp) insp.title = m.title;
        }
      }
    }
    // Second pass: if two distinct cards still collide (e.g. solid-w41-* vs solid-w42-*),
    // append only the differing raw unit tokens (week/unit number, etc.) to those cards.
    const stillBuckets = new Map<string, FloorMovingCard[]>();
    for (const m of moving) {
      const k = low(m.title);
      if (!k) continue;
      const bucket = stillBuckets.get(k);
      if (bucket) bucket.push(m);
      else stillBuckets.set(k, [m]);
    }
    for (const bucket of stillBuckets.values()) {
      if (bucket.length < 2) continue;
      const tokenLists = bucket.map(m => {
        const stripped = clean(movingUnitIdByKey.get(m.key) ?? "").replace(/^(?:unit:|work:|next:[^:]*:|wt:[^/]+\/)/i, "");
        return stripped.split(/[-_]+/).filter(Boolean);
      });
      const common = new Map<string, number>();
      tokenLists[0].forEach(t => {
        const k = low(t);
        common.set(k, (common.get(k) ?? 0) + 1);
      });
      for (let i = 1; i < tokenLists.length; i++) {
        const counts = new Map<string, number>();
        for (const t of tokenLists[i]) {
          const k = low(t);
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        for (const [k, c] of [...common.entries()]) {
          const other = counts.get(k) ?? 0;
          if (other === 0) common.delete(k);
          else if (other < c) common.set(k, other);
        }
      }
      const nextSeen = new Map<string, FloorMovingCard[]>();
      for (let i = 0; i < bucket.length; i++) {
        const m = bucket[i];
        const rem = new Map(common);
        const diff: string[] = [];
        for (const t of tokenLists[i]) {
          const k = low(t);
          const c = rem.get(k) ?? 0;
          if (c > 0) {
            if (c === 1) rem.delete(k);
            else rem.set(k, c - 1);
          } else {
            diff.push(/^[wr]\d+$/i.test(t) ? t.toUpperCase() : t);
          }
        }
        if (diff.length > 0) {
          m.title = `${m.title} · ${sentenceCase(diff.join(" "))}`;
          const insp = inspectors[m.key];
          if (insp) insp.title = m.title;
        }
        const nk = low(m.title);
        const nb = nextSeen.get(nk);
        if (nb) nb.push(m);
        else nextSeen.set(nk, [m]);
      }
      for (const nb of nextSeen.values()) {
        if (nb.length < 2) continue;
        nb.forEach((m, idx) => {
          m.title = `${m.title} · #${idx + 1}`;
          const insp = inspectors[m.key];
          if (insp) insp.title = m.title;
        });
      }
    }
  }

  // Prioritize owner asks in Unblock first, and highest-attention workers in Moving now.
  // m7: failed and stalled rows sort ahead of the sixth question so Dismiss is never hidden behind "+N more".
  const unblockRank: Record<FloorUnblockKind, number> = { "needs-you": 0, waiting: 1, stalled: 2, failed: 3, paused: 4 };
  unblock.sort((a, b) => unblockRank[a.kind] - unblockRank[b.kind]);
  const questions = unblock.filter(u => u.kind === "needs-you" || u.kind === "waiting");
  const urgent = unblock.filter(u => u.kind === "stalled" || u.kind === "failed");
  const paused = unblock.filter(u => u.kind === "paused");
  if (questions.length + urgent.length > 5 && urgent.length > 0) {
    const leadQ = Math.max(0, 5 - urgent.length);
    unblock.splice(0, unblock.length, ...questions.slice(0, leadQ), ...urgent, ...questions.slice(leadQ), ...paused);
  }
  const movingRank: Record<FloorMovingCard["state"], number> = { stalled: 0, rework: 1, checking: 2, building: 3 };
  moving.sort((a, b) => movingRank[a.state] - movingRank[b.state]);

  // Helper to resolve real promise metadata for Approved / Next up cards.
  const promiseMetaFor = (coming: ComingRow): { detail: string | null; scopeChips: string[] } => {
    const keyMatch = /^(?:work:)?promise:(.+)$/i.exec(coming.key);
    const pid = keyMatch ? normPromiseKey(keyMatch[1]) : "";
    const p = pid ? promisesByKey.get(pid) : undefined;
    if (!p) return { detail: null, scopeChips: [] };
    const detail = isHumanText(p.detail);
    const scopeChips = p.parts
      .filter(part => !part.ready)
      .slice(0, 3)
      .map(part => part.title)
      .filter(Boolean);
    return { detail, scopeChips };
  };

  // Helper to resolve whether a dependency id/key is already resolved (done/live/landed/merged/published).
  type StatusPromise = NonNullable<SchedulerStatus["promises"]>[number];
  const statusPromiseByScopeKey = new Map<string, StatusPromise>();
  const statusPromiseByBareKey = new Map<string, StatusPromise[]>();
  const promiseUnitClaimCounts = new Map<string, number>();
  for (const p of status?.promises ?? []) {
    if (projectLow && low(p.project) !== projectLow) continue;
    const pid = normPromiseKey(p.proposalId);
    if (!pid) continue;
    const pScopeKey = `${low(p.project)}/${low(p.lane)}::${pid}`;
    if (!statusPromiseByScopeKey.has(pScopeKey)) statusPromiseByScopeKey.set(pScopeKey, p);
    let bareList = statusPromiseByBareKey.get(pid);
    if (!bareList) { bareList = []; statusPromiseByBareKey.set(pid, bareList); }
    bareList.push(p);
    if (Array.isArray(p.unitIds)) {
      const seenClaimed = new Set<string>();
      for (const rawUid of p.unitIds) {
        if (typeof rawUid !== "string" || !rawUid) continue;
        const cKey = exactUnitKey(p.project, p.lane, rawUid);
        if (seenClaimed.has(cKey)) continue;
        seenClaimed.add(cKey);
        promiseUnitClaimCounts.set(cKey, (promiseUnitClaimCounts.get(cKey) ?? 0) + 1);
      }
    }
  }
  const isPromiseComingRow = (c: ComingRow): boolean =>
    c.source === "promise" || /^(?:work:)?promise:/i.test(c.key);
  const resolveStatusPromise = (key: string, laneId?: string): StatusPromise | undefined => {
    const pm = /^(?:work:)?(?:promise|proposal):(.+)$/i.exec(key);
    if (!pm) return undefined;
    const pid = normPromiseKey(pm[1]);
    if (!pid) return undefined;
    const laneLow = low(laneId);
    if (laneLow && projectLow) return statusPromiseByScopeKey.get(`${projectLow}/${laneLow}::${pid}`);
    if (laneLow) {
      const matches = (statusPromiseByBareKey.get(pid) ?? []).filter(p => low(p.lane) === laneLow);
      return matches.length === 1 ? matches[0] : undefined;
    }
    const matches = statusPromiseByBareKey.get(pid) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  };
  const resolveWorkPromise = (c: ComingRow): StatusPromise | undefined => {
    if (c.source !== "work") return undefined;
    const wId = extractNextUnitId(c.key);
    const w = wId ? worksById.get(wId) : undefined;
    if (!w?.promiseRef) return undefined;
    const pid = normPromiseKey(w.promiseRef);
    if (!pid) return undefined;
    const wProj = low(w.project) || projectLow;
    const wLane = low(w.lane) || low(c.laneId);
    let sp: StatusPromise | undefined;
    if (wProj && wLane) sp = statusPromiseByScopeKey.get(`${wProj}/${wLane}::${pid}`);
    else if (wLane) {
      const matches = (statusPromiseByBareKey.get(pid) ?? []).filter(p => low(p.lane) === wLane);
      sp = matches.length === 1 ? matches[0] : undefined;
    } else {
      const matches = statusPromiseByBareKey.get(pid) ?? [];
      sp = matches.length === 1 ? matches[0] : undefined;
    }
    if (!sp) return undefined;
    const wRev = parseRevision((w as SchedulerWork & { authRevision?: unknown }).authRevision);
    const pRev = parseRevision(sp.revision);
    if (wRev !== null && pRev !== null && wRev !== pRev) return undefined;
    return sp;
  };
  type PromiseUnitLink =
    | { linked: true; promise: StatusPromise; unitId: string; lane: string; pu: PlanUnitEntry }
    | { linked: false; promise: StatusPromise | undefined };
  const evaluatePromiseLink = (sp: StatusPromise | undefined, laneHint: string): PromiseUnitLink => {
    if (!sp) return { linked: false, promise: undefined };
    if (!Array.isArray(sp.unitIds) || sp.unitIds.length !== 1) return { linked: false, promise: sp };
    const rawUnitId = sp.unitIds[0];
    if (typeof rawUnitId !== "string" || !rawUnitId.trim()) return { linked: false, promise: sp };
    if (projectLow && low(sp.project) !== projectLow) return { linked: false, promise: sp };
    if (laneHint && low(sp.lane) !== low(laneHint)) return { linked: false, promise: sp };
    const cKey = exactUnitKey(sp.project, sp.lane, rawUnitId);
    if (promiseUnitClaimCounts.get(cKey) !== 1) return { linked: false, promise: sp };
    const pu = laneUnitsExact.get(cKey);
    if (!pu) return { linked: false, promise: sp };
    return { linked: true, promise: sp, unitId: pu.id, lane: pu.lane, pu };
  };
  const resolvePromiseUnitLink = (c: ComingRow): PromiseUnitLink | null => {
    if (isPromiseComingRow(c)) return evaluatePromiseLink(resolveStatusPromise(c.key, c.laneId), c.laneId);
    const wp = resolveWorkPromise(c);
    if (wp) return evaluatePromiseLink(wp, c.laneId || wp.lane);
    return null;
  };
  const extractNextUnitId = (key: string): string => {
    const nextMatch = /^next:[^:]*:(.+)$/i.exec(key);
    if (nextMatch) return low(nextMatch[1]);
    const workMatch = /^work:(.+)$/i.exec(key);
    if (workMatch && !/^promise:/i.test(workMatch[1])) return low(workMatch[1]);
    const unitMatch = /^unit:(.+)$/i.exec(key);
    if (unitMatch) return low(unitMatch[1]);
    return "";
  };
  const isDepResolved = (rawDep: string, lane?: string): boolean => {
    const dLow = low(rawDep);
    if (!dLow) return true;
    const row = rowByKey.get(rawDep);
    if (row && (row.state === "done" || !!row.built)) return true;
    const dUnit = extractNextUnitId(rawDep) || dLow;
    const pu = resolvePlanUnit(dUnit, laneOfKey(rawDep) || lane);
    if (pu && RESOLVED_DEP_STATE_SET.has(pu.status)) return true;
    const w = worksById.get(dUnit);
    if (w) {
      const wst = low(w.state);
      if (RESOLVED_DEP_STATE_SET.has(wst) || w.publish?.state === "published" || w.retired?.outcome === "merged") return true;
    }
    if ((historyIndex.byUnit.get(dUnit) ?? []).some(u => (u.landedAt ?? 0) > 0)
      || (historyIndex.byWorkId.get(dUnit) ?? []).some(u => (u.landedAt ?? 0) > 0)) {
      return true;
    }
    const pMatch = /^(?:work:)?(?:promise|proposal):(.+)$/i.exec(rawDep);
    const pKey = pMatch ? normPromiseKey(pMatch[1]) : normPromiseKey(rawDep);
    if (pKey && landedPromiseIds.has(pKey)) return true;
    return false;
  };
  const depDisplayName = (rawDep: string, lane?: string): string => {
    const fromRow = nameForKey(rawDep);
    if (fromRow) return fromRow;
    const dUnit = extractNextUnitId(rawDep) || low(rawDep);
    const puGoal = resolveGoal(dUnit, laneOfKey(rawDep) || lane);
    if (puGoal) return puGoal;
    return humanizeUnitId(rawDep);
  };
  const collectUnresolvedDeps = (
    key: string,
    unitId: string,
    rt: FeatureRowTiming | undefined,
    lane?: string,
  ): { keys: string[]; names: string[] } => {
    const effLane = low(lane) || laneOfKey(key);
    const rawCandidates: string[] = [...(rt?.dependsOn ?? [])];
    if (unitId) {
      const pu = resolvePlanUnit(unitId, effLane);
      if (pu) rawCandidates.push(...pu.dependsOn);
      const w = worksById.get(unitId) as (SchedulerWork & { dependsOn?: unknown; dependencies?: unknown }) | undefined;
      if (w) {
        rawCandidates.push(...depStrings(w.dependsOn), ...depStrings(w.dependencies));
      }
    }
    const pm = /^(?:work:)?(?:promise|proposal):(.+)$/i.exec(key);
    if (pm) {
      const sp = resolveStatusPromise(key, effLane) as ({ dependsOn?: unknown; dependencies?: unknown }) | undefined;
      if (sp) rawCandidates.push(...depStrings(sp.dependsOn), ...depStrings(sp.dependencies));
    }
    const selfKeys = new Set<string>([low(key), unitId].filter(Boolean));
    const seen = new Set<string>();
    const outKeys: string[] = [];
    const outNames: string[] = [];
    for (const raw of rawCandidates) {
      const rLow = low(raw);
      const rUnit = extractNextUnitId(raw) || rLow;
      if (!rLow || selfKeys.has(rLow) || (rUnit && selfKeys.has(rUnit))) continue;
      if (isDepResolved(raw, effLane)) continue;
      const dedupeDep = rUnit || rLow;
      if (seen.has(dedupeDep)) continue;
      seen.add(dedupeDep);
      outKeys.push(raw);
      outNames.push(depDisplayName(raw, effLane));
    }
    return { keys: outKeys, names: outNames };
  };
  const canonicalNextDedupeKey = (key: string, unitId: string, lane?: string): string => {
    if (unitId) {
      const laneLow = low(lane) || laneOfKey(key);
      if (laneLow && (unitIdLaneCount.get(unitId)?.size ?? 0) > 1) return `unit:${laneLow}:${unitId}`;
      return `unit:${unitId}`;
    }
    const propMatch = /^proposal:[^:]+:[^:]+:(.+)$/i.exec(key);
    if (propMatch) return `promise:${normPromiseKey(propMatch[1])}`;
    const pm = /^(?:work:)?(?:promise|proposal):(.+)$/i.exec(key);
    if (pm) return `promise:${normPromiseKey(pm[1])}`;
    const g = groupByRowKey.get(key);
    if (g && g.key !== "unmapped" && g.pieces.length <= 1) return g.key;
    return low(key);
  };
  const isFinishedOrMovingNext = (key: string, unitId: string, rawState: string, opts: { allowFailureBlocked?: boolean; lane?: string } = {}): boolean => {
    if (isFinishedPromiseNoOpenWork(key)) return true;
    if (BOOKKEEPING_STEP_RE.test(clean(comingByKey.get(key)?.name ?? rowByKey.get(key)?.name ?? ""))) return true;
    if (movingWorkKeys.has(low(key)) || (unitId && movingWorkKeys.has(`unit:${unitId}`))) return true;
    const st = low(rawState);
    if (st && EXCLUDED_FROM_NEXT_SPLIT_STATE_SET.has(st)) return true;
    if (!opts.allowFailureBlocked && st === "blocked") {
      // A blocked row with a real failure/error belongs in Blocked (unblock), not Next.
      if (seenUnblockKeys.has(`ub:${key}`)) return true;
    }
    if (unitId) {
      const effLane = low(opts.lane) || laneOfKey(key);
      const pu = resolvePlanUnit(unitId, effLane);
      if (pu) {
        if (pu.status && EXCLUDED_FROM_NEXT_SPLIT_STATE_SET.has(pu.status)) return true;
        if (pu.inRunningVersion === true) return true;
      }
      const w = worksById.get(unitId);
      if (w) {
        const wm = w as SchedulerWork & { superseded?: boolean };
        if (wm.superseded === true || isClosedWork(w)) return true;
        if (w.publish?.state === "published" || w.retired?.outcome === "merged") return true;
        const wst = low(w.state);
        if (wst && EXCLUDED_FROM_NEXT_SPLIT_STATE_SET.has(wst)) return true;
      }
      const histHit = (historyIndex.byUnit.get(unitId) ?? []).some(u => (u.landedAt ?? 0) > 0 || (u.builtAt ?? 0) > 0)
        || (historyIndex.byWorkId.get(unitId) ?? []).some(u => (u.landedAt ?? 0) > 0 || (u.builtAt ?? 0) > 0);
      if (histHit) return true;
    }
    return false;
  };

  const UNSTARTED_OR_OPEN_PROMISE_STATES = new Set([
    "queued",
    "proposed",
    "draft",
    "awaiting-start",
    "needs-owner",
    "needs-review",
    "held",
    "parked",
    "paused",
    "blocked",
  ]);
  const isWorkFinishedForRev = (rawId: string, pRev: number | null): boolean => {
    const wid = low(rawId);
    if (!wid) return false;
    const w = worksById.get(wid);
    if (w) {
      const wRev = parseRevision((w as SchedulerWork & { authRevision?: unknown }).authRevision);
      // An explicit mismatching authRevision means this finished work belongs to a different revision.
      if (pRev !== null && wRev !== null && wRev !== pRev) return false;
      const wm = w as SchedulerWork & { superseded?: boolean };
      if (wm.superseded === true || w.publish?.state === "published" || w.retired?.outcome === "merged") return true;
      const wst = low(w.state);
      if (TERMINAL_DEAD_TASK_STATES.has(wst) || wst === "retired" || wst === "landed") return true;
      return false;
    }
    const hits = [...(historyIndex.byWorkId.get(wid) ?? []), ...(historyIndex.byUnit.get(wid) ?? [])];
    return hits.some(u => {
      if ((u.landedAt ?? 0) <= 0 && (u.builtAt ?? 0) <= 0) return false;
      const uRev = parseRevision(u.revision);
      if (pRev !== null && uRev !== null && uRev !== pRev) return false;
      return true;
    });
  };
  const promiseEntriesByPid = new Map<string, StatusPromise[]>();
  for (const p of status?.promises ?? []) {
    if (projectLow && low(p.project) !== projectLow) continue;
    const pid = normPromiseKey(p.proposalId);
    if (!pid) continue;
    let list = promiseEntriesByPid.get(pid);
    if (!list) { list = []; promiseEntriesByPid.set(pid, list); }
    list.push(p);
  }
  const finishedWorksByPid = new Map<string, SchedulerWork[]>();
  for (const w of worksById.values()) {
    const pid = normPromiseKey(w.promiseRef);
    if (!pid || !isWorkFinishedForRev(w.workId, null)) continue;
    let list = finishedWorksByPid.get(pid);
    if (!list) { list = []; finishedWorksByPid.set(pid, list); }
    list.push(w);
  }
  const finishedHistoryByPid = new Map<string, HistoryUnitRecord[]>();
  for (const u of historyUnits) {
    if ((u.landedAt ?? 0) <= 0 && (u.builtAt ?? 0) <= 0) continue;
    const pid = normPromiseKey(u.promiseId);
    if (!pid) continue;
    let list = finishedHistoryByPid.get(pid);
    if (!list) { list = []; finishedHistoryByPid.set(pid, list); }
    list.push(u);
  }
  const hasExplicitMismatchingFinishedRev = (pid: string, pRev: number): boolean => {
    const fw = finishedWorksByPid.get(pid) ?? [];
    const fh = finishedHistoryByPid.get(pid) ?? [];
    const hasMatchingRev = fw.some(w => parseRevision((w as SchedulerWork & { authRevision?: unknown }).authRevision) === pRev)
      || fh.some(u => parseRevision(u.revision) === pRev);
    if (hasMatchingRev) return false;
    return fw.some(w => {
      const r = parseRevision((w as SchedulerWork & { authRevision?: unknown }).authRevision);
      return r !== null && r !== pRev;
    }) || fh.some(u => {
      const r = parseRevision(u.revision);
      return r !== null && r !== pRev;
    });
  };
  const hasRevConfirmedFinishedWork = (pid: string, p: StatusPromise): boolean => {
    const pState = low(p.state);
    if (pState === "landed") return true;
    if (UNSTARTED_OR_OPEN_PROMISE_STATES.has(pState)) return false;
    const pRev = parseRevision(p.revision);
    const pWorkIds = (p.workIds ?? []).map(low).filter(Boolean);
    if (pWorkIds.length > 0) return pWorkIds.every(wid => isWorkFinishedForRev(wid, pRev));
    if (pRev === null) return false;
    const revWorks = [...worksById.values()].filter(w => {
      if (normPromiseKey(w.promiseRef) !== pid) return false;
      return parseRevision((w as SchedulerWork & { authRevision?: unknown }).authRevision) === pRev;
    });
    if (revWorks.length > 0) return revWorks.every(w => isWorkFinishedForRev(w.workId, pRev));
    return (finishedHistoryByPid.get(pid) ?? []).some(u => parseRevision(u.revision) === pRev);
  };
  const multipleRevPromiseIds = new Set<string>();
  for (const [pid, entries] of promiseEntriesByPid) {
    const distinctRevs = new Set(entries.map(p => {
      const rev = parseRevision(p.revision);
      return rev === null ? "?" : String(rev);
    }));
    if (distinctRevs.size <= 1) {
      // The scheduler emits only the current authorized revision per proposal.
      // Guard that single entry when it is unfinished for revision R > 1 (or conflicts
      // with finished work/history tagged with a different revision) so older finished
      // evidence never suppresses the newer revision as stale.
      const hasUnfinishedNewerOrMismatchedRev = entries.some(p => {
        if (hasRevConfirmedFinishedWork(pid, p)) return false;
        const pRev = parseRevision(p.revision);
        if (pRev === null) return false;
        if (hasExplicitMismatchingFinishedRev(pid, pRev)) return true;
        const pState = low(p.state);
        const pWorkIds = (p.workIds ?? []).map(low).filter(Boolean);
        if (pWorkIds.length > 0) return true;
        if (pRev > 1) {
          if (UNSTARTED_OR_OPEN_PROMISE_STATES.has(pState)) return true;
          if (!(pState === "part-landed" && low((p as StatusPromise & { landing?: unknown }).landing) === "part-landed")) return true;
        }
        return false;
      });
      if (hasUnfinishedNewerOrMismatchedRev) multipleRevPromiseIds.add(pid);
      continue;
    }
    let maxNumericRev: number | null = null;
    let maxLandedRev: number | null = null;
    for (const p of entries) {
      const rev = parseRevision(p.revision);
      if (rev === null) continue;
      if (maxNumericRev === null || rev > maxNumericRev) maxNumericRev = rev;
      if (low(p.state) === "landed" && (maxLandedRev === null || rev > maxLandedRev)) maxLandedRev = rev;
    }
    // Only keep the promise guarded when at least one relevant revision is unfinished
    // (older landed revisions or older entries superseded by a newer landed revision never block cleanup).
    const hasUnfinishedRelevantRev = entries.some(p => {
      if (hasRevConfirmedFinishedWork(pid, p)) return false;
      const rev = parseRevision(p.revision);
      if (rev !== null && maxLandedRev !== null && maxLandedRev === maxNumericRev && rev < maxLandedRev) return false;
      return true;
    });
    if (hasUnfinishedRelevantRev) multipleRevPromiseIds.add(pid);
  }
  const comingTileIndex = indexFloorTilesForStaleCheck(mapTiles);
  const isComingOnConfirmedFinishedTile = (key: string): boolean =>
    isComingRowStaleOnFinishedTiles({
      rowKey: key,
      index: comingTileIndex,
      promisesWithOpenWork,
      multipleRevPromiseIds,
    });

  // Next up: ONLY unstarted actionable work that can still happen (never finished/done/landed/running/cancelled items or notes).
  // Kept for approvedRaw filtering; the Next split below also classifies held, waiting (deps), owner, and unknown rows.
  const isActionableNextItem = (c: ComingRow): boolean => {
    const unitId = extractNextUnitId(c.key);
    if (seenUnblockKeys.has(`ub:${c.key}`)) return false;
    const st = low(c.state);
    if (st === "held" || st === "parked" || st === "paused" || st === "blocked") return false;
    const promiseLink = resolvePromiseUnitLink(c);
    const effUnitId = promiseLink ? (promiseLink.linked ? promiseLink.unitId : "") : unitId;
    const effLane = promiseLink?.linked ? promiseLink.lane : (c.laneId || laneOfKey(c.key));
    const pu = promiseLink ? (promiseLink.linked ? promiseLink.pu : undefined) : (effUnitId ? resolvePlanUnit(effUnitId, effLane) : undefined);
    const hold = pu?.hold === true || HELD_NEXT_STATE_SET.has(low(pu?.status));
    const hasOwnerAsk = c.awaitingOwnerOk || OWNER_NEXT_STATE_SET.has(st) || OWNER_NEXT_STATE_SET.has(low(pu?.status));
    if (!hasOwnerAsk && !hold && isComingOnConfirmedFinishedTile(c.key)) return false;
    return !isFinishedOrMovingNext(c.key, unitId, c.state);
  };

  // Approved awaiting lead band (shown prominently on quiet day when 0 moving & 0 unblock).
  const isQuietDay = moving.length === 0 && unblock.length === 0;
  const approvedRaw = timing.timeline.approved.filter(isActionableNextItem);
  const approved: FloorApprovedCard[] = isQuietDay
    ? approvedRaw.map((c): FloorApprovedCard => {
        const meta = promiseMetaFor(c);
        const rt = timing.rows[c.key];
        const promiseLink = resolvePromiseUnitLink(c);
        const unitId = promiseLink ? (promiseLink.linked ? promiseLink.unitId : "") : extractNextUnitId(c.key);
        const effLane = promiseLink?.linked ? promiseLink.lane : (c.laneId || laneOfKey(c.key));
        const pu = promiseLink ? (promiseLink.linked ? promiseLink.pu : undefined) : (unitId ? resolvePlanUnit(unitId, effLane) : undefined);
        const unresolved = collectUnresolvedDeps(c.key, unitId, rt, effLane);
        const nextBucket = classifyFloorNextItem({
          rawState: promiseLink
            ? (promiseLink.linked ? (pu?.status || c.state) : c.state)
            : (c.state || pu?.status || "approved"),
          awaitingOwnerOk: c.awaitingOwnerOk,
          hasOwnerAsk: false,
          hold: pu?.hold === true,
          unresolvedDeps: unresolved.keys,
          stateUnknown: promiseLink
            ? (!promiseLink.linked || pu?.inRunningVersion === "unknown" || low(pu?.status) === "unknown")
            : pu?.inRunningVersion === "unknown",
          isApproved: true,
        });
        const holdsUpNames = (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x);
        const depNames = (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x);
        const unlocksText = holdsUpNames.length ? `Unlocks ${holdsUpNames.join(", ")}` : null;
        const waitsOnText = depNames.length ? `Waits on ${depNames.join(", ")}` : null;
        const laneLabel = laneNameById.get(low(c.laneId)) ?? (clean(c.laneId) || null);
        const key = `ap:${c.key}`;
        const cleanedName = c.name;
        stateSignatures[key] = "approved";
        inspectors[key] = {
          key,
          title: cleanedName,
          badge: "Approved",
          tone: "approved",
          workerLabel: null,
          stepText: null,
          startedAt: null,
          elapsedText: null,
          lastLine: null,
          reason: "Approved · waiting for a lead to pick up",
          detail: meta.detail,
          chunks: [],
          pieces: [],
          waitsOn: depNames,
          unblocks: holdsUpNames,
          featureKey: null,
          agentId: null,
          workId: null,
          actionableItem: null,
          rowKey: c.key,
          canDecide: false,
          decideKind: null,
        };
        return {
          key,
          title: cleanedName,
          detail: meta.detail,
          scopeChips: meta.scopeChips,
          unlocksText,
          waitsOnText,
          laneLabel,
          waitTag: "needs a lead",
          nextBucket,
          laneId: c.laneId,
          rowKey: c.key,
        };
      })
    : [];

  // Unified deduped Next split (idea-4809):
  // Every count in `counts.nextSplit` (and `counts.next === nextSplit.counts.ready`) AND every item
  // in `model.nextUp` / `model.nextSplit` come from this single deduped row set and `classifyFloorNextItem`.
  const nextBucketLists: Record<FloorNextBucket, FloorNextItem[]> = {
    ready: [],
    held: [],
    waiting: [],
    owner: [],
    unknown: [],
  };
  const seenNextDedupeKeys = new Set<string>();
  const registerNextItem = (candidate: {
    coming: ComingRow;
    unitId: string;
    rawState: string;
    hold: boolean;
    hasOwnerAsk: boolean;
    stateUnknown: boolean;
    isApproved: boolean;
    detailOverride?: string | null;
  }) => {
    const { coming: c, unitId, rawState, hold, hasOwnerAsk, stateUnknown, isApproved, detailOverride } = candidate;
    const effLane = low(c.laneId) || laneOfKey(c.key);
    const dedupeKey = canonicalNextDedupeKey(c.key, unitId, effLane);
    if (seenNextDedupeKeys.has(dedupeKey)) return;
    const rt = timing.rows[c.key];
    const unresolved = collectUnresolvedDeps(c.key, unitId, rt, effLane);
    const nextBucket = classifyFloorNextItem({
      rawState,
      awaitingOwnerOk: c.awaitingOwnerOk,
      hasOwnerAsk,
      hold,
      unresolvedDeps: unresolved.keys,
      stateUnknown,
      isApproved,
    });
    // A blocked row with NO hold, NO owner ask, and NO unresolved deps that is already in Unblock stays in Blocked.
    if (low(rawState) === "blocked" && nextBucket === "unknown" && seenUnblockKeys.has(`ub:${c.key}`)) return;
    seenNextDedupeKeys.add(dedupeKey);

    const meta = promiseMetaFor(c);
    const holdsUpNames = (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x);
    const unlocksText = holdsUpNames.length ? `Unlocks ${holdsUpNames.join(", ")}` : null;
    const waitsOnText = unresolved.names.length ? `Starts after ${unresolved.names.join(", ")}` : null;
    const laneLabel = laneNameById.get(low(c.laneId)) ?? (clean(c.laneId) || null);

    let waitKind: FloorWaitKind | null = null;
    let waitLabel: string | null = null;
    if (nextBucket === "owner") {
      waitKind = "you";
      waitLabel = "needs you";
    } else if (nextBucket === "held") {
      waitKind = "you";
      waitLabel = "on hold";
    } else if (nextBucket === "waiting") {
      waitKind = "after";
      waitLabel = unresolved.names.length > 0 ? `after ${unresolved.names[0]}` : "waiting";
    } else if (nextBucket === "unknown") {
      waitKind = "slot";
      waitLabel = "unknown";
    } else if (isApproved) {
      waitKind = "lead";
      waitLabel = "needs a lead";
    } else if (low(rawState) === "queued") {
      waitKind = "slot";
      waitLabel = "queued";
    }

    const cleanedName = c.name;
    const key = `nx:${c.key}`;
    const inspTone: FloorTileTone = nextBucket === "owner" ? "needs" : isApproved ? "approved" : "planned";
    stateSignatures[key] = nextBucket === "ready" ? (waitKind ?? "ready") : nextBucket;
    inspectors[key] = {
      key,
      title: cleanedName,
      badge: waitLabel ?? "Ready",
      tone: inspTone,
      workerLabel: null,
      stepText: null,
      startedAt: null,
      elapsedText: null,
      lastLine: null,
      reason: nextBucket === "held"
        ? "On hold"
        : nextBucket === "waiting"
          ? (waitsOnText ?? "Waiting on other work")
          : nextBucket === "owner"
            ? "Needs your OK to start"
            : nextBucket === "unknown"
              ? "State could not be determined"
              : (waitLabel ? `Waiting: ${waitLabel}` : "Ready to start"),
      detail: detailOverride ?? meta.detail,
      chunks: [],
      pieces: [],
      waitsOn: unresolved.names,
      unblocks: holdsUpNames,
      featureKey: null,
      agentId: null,
      workId: null,
      actionableItem: null,
      rowKey: c.key,
      canDecide: nextBucket === "owner",
      decideKind: nextBucket === "owner" ? "proposal" : null,
    };

    const isExplicitlyBlocked = low(rawState) === "blocked" && !hold && !hasOwnerAsk && !c.awaitingOwnerOk;
    nextBucketLists[nextBucket].push({
      key,
      dedupeKey,
      nextBucket,
      title: cleanedName,
      detail: detailOverride ?? meta.detail,
      scopeChips: meta.scopeChips,
      waitKind,
      waitLabel,
      unlocksText,
      waitsOnText,
      laneLabel,
      isApproved,
      laneId: c.laneId,
      source: c.source,
      rowKey: c.key,
      awaitingOwnerOk: c.awaitingOwnerOk || nextBucket === "owner",
      ...(isExplicitlyBlocked ? { isBlocked: true } : {}),
      ...(unresolved.names.length > 0 ? { unresolvedDeps: unresolved.names } : {}),
    });
  };

  // 1) Approved items (kept in the quiet-day Approved band on quiet days, otherwise in Next split).
  if (!isQuietDay) {
    for (const c of approvedRaw) {
      const promiseLink = resolvePromiseUnitLink(c);
      const unitId = promiseLink ? (promiseLink.linked ? promiseLink.unitId : "") : extractNextUnitId(c.key);
      const effLane = promiseLink?.linked ? promiseLink.lane : (c.laneId || laneOfKey(c.key));
      const pu = promiseLink ? (promiseLink.linked ? promiseLink.pu : undefined) : (unitId ? resolvePlanUnit(unitId, effLane) : undefined);
      const effectiveRawState = promiseLink
        ? (promiseLink.linked ? (pu?.status || clean(c.state)) : clean(c.state))
        : (c.state || pu?.status || "approved");
      if (promiseLink?.linked && isFinishedOrMovingNext(c.key, unitId, effectiveRawState, { lane: effLane })) continue;
      const hold = pu?.hold === true || (promiseLink?.linked ? HELD_NEXT_STATE_SET.has(low(pu?.status)) : false);
      const hasOwnerAsk = promiseLink?.linked ? OWNER_NEXT_STATE_SET.has(low(pu?.status)) : false;
      if (!c.awaitingOwnerOk && !hasOwnerAsk && !hold && isComingOnConfirmedFinishedTile(c.key)) continue;
      registerNextItem({
        coming: effLane && !c.laneId ? { ...c, laneId: effLane } : c,
        unitId,
        rawState: effectiveRawState,
        hold,
        hasOwnerAsk,
        stateUnknown: promiseLink
          ? (!promiseLink.linked || pu?.inRunningVersion === "unknown" || low(pu?.status) === "unknown")
          : pu?.inRunningVersion === "unknown",
        isApproved: true,
      });
    }
  }

  // 2) Coming rows (includes ready, held, parked, paused, dependency-waiting, awaitingOwnerOk, and unknown).
  for (const c of timing.timeline.coming) {
    const promiseLink = resolvePromiseUnitLink(c);
    const unitId = promiseLink ? (promiseLink.linked ? promiseLink.unitId : "") : extractNextUnitId(c.key);
    const effLane = promiseLink?.linked ? promiseLink.lane : (c.laneId || laneOfKey(c.key));
    const pu = promiseLink ? (promiseLink.linked ? promiseLink.pu : undefined) : (unitId ? resolvePlanUnit(unitId, effLane) : undefined);
    const bu = unitId && !promiseLink ? resolveBlockedUnit(unitId, effLane) : undefined;
    const effectiveRawState = promiseLink
      ? (promiseLink.linked ? (pu?.status || clean(c.state)) : clean(c.state))
      : (clean(c.state) || pu?.status || "");
    const isBlockedWithFailure = low(effectiveRawState) === "blocked" && !bu?.isHold && !bu?.needsOwner && !c.awaitingOwnerOk;
    if (isFinishedOrMovingNext(c.key, unitId, effectiveRawState, { allowFailureBlocked: true, lane: effLane })) continue;
    const unresolvedCheck = collectUnresolvedDeps(c.key, unitId, timing.rows[c.key], effLane);
    // Skip failure-blocked rows that have no unresolved deps and no hold/owner ask — they belong in Blocked, not Next.
    if (isBlockedWithFailure && unresolvedCheck.keys.length === 0) continue;
    const w = unitId && !promiseLink ? worksById.get(unitId) : undefined;
    const row = rowByKey.get(c.key);
    const hasOwnerAsk = c.awaitingOwnerOk
      || bu?.needsOwner === true
      || row?.state === "needs-owner"
      || OWNER_NEXT_STATE_SET.has(low(c.state))
      || OWNER_NEXT_STATE_SET.has(low(pu?.status));
    const hold = pu?.hold === true
      || bu?.isHold === true
      || row?.hold === true
      || HELD_NEXT_STATE_SET.has(low(c.state))
      || HELD_NEXT_STATE_SET.has(low(pu?.status));
    if (!c.awaitingOwnerOk && !hasOwnerAsk && !hold && isComingOnConfirmedFinishedTile(c.key)) continue;
    const stateUnknown = promiseLink
      ? (!promiseLink.linked || pu?.inRunningVersion === "unknown" || low(pu?.status) === "unknown")
      : (pu?.inRunningVersion === "unknown"
        || low(c.state) === "unknown"
        || low(pu?.status) === "unknown"
        || low(effectiveRawState) === "needs-review"
        || (low(c.state) === "" && !pu && !w && !approvedKeys.has(c.key)));
    registerNextItem({
      coming: effLane && !c.laneId ? { ...c, laneId: effLane } : c,
      unitId,
      rawState: effectiveRawState,
      hold,
      hasOwnerAsk,
      stateUnknown,
      isApproved: approvedKeys.has(c.key),
    });
  }

  // 3) Held rows that live in timeline.quiet (e.g. laneBlocked holds) or laneBlocked without a coming entry.
  for (const row of allRows) {
    if (!row.hold) continue;
    const unitId = extractNextUnitId(row.key);
    const effLane = laneOfRow(row) || clean(row.workIds?.[0] ? worksById.get(low(row.workIds[0]))?.lane : "") || "";
    if (isFinishedOrMovingNext(row.key, unitId, row.state === "running" ? "running" : "idle", { lane: effLane })) continue;
    const hasOwnerAsk = row.state === "needs-owner" || (row.actionableItems?.length ?? 0) > 0 || !!row.ask;
    registerNextItem({
      coming: {
        key: row.key,
        name: row.name,
        source: "laneNext",
        state: "held",
        awaitingOwnerOk: hasOwnerAsk,
        laneId: effLane,
      },
      unitId,
      rawState: "held",
      hold: true,
      hasOwnerAsk,
      stateUnknown: false,
      isApproved: false,
      detailOverride: isHumanText(row.reason),
    });
  }
  for (const bu of blockedUnitsById.values()) {
    if (!bu.isHold && !bu.needsOwner) continue;
    const key = `next:${bu.laneId}:${bu.id}`;
    if (isFinishedOrMovingNext(key, bu.id, bu.isHold ? "held" : "needs-owner", { lane: bu.laneId })) continue;
    registerNextItem({
      coming: {
        key,
        name: bu.feature || bu.goal || humanizeUnitId(bu.id),
        source: "laneNext",
        state: bu.isHold ? "held" : "needs-owner",
        awaitingOwnerOk: bu.needsOwner,
        laneId: bu.laneId,
      },
      unitId: bu.id,
      rawState: bu.isHold ? "held" : "needs-owner",
      hold: bu.isHold,
      hasOwnerAsk: bu.needsOwner,
      stateUnknown: false,
      isApproved: false,
      detailOverride: isHumanText(bu.goal || bu.reason),
    });
  }

  const nextUp: FloorNextItem[] = [
    ...nextBucketLists.ready,
    ...nextBucketLists.held,
    ...nextBucketLists.waiting,
    ...nextBucketLists.owner,
    ...nextBucketLists.unknown,
  ];
  const nextSplitCounts: FloorNextCounts = {
    total: nextUp.length,
    ready: nextBucketLists.ready.length,
    held: nextBucketLists.held.length,
    waiting: nextBucketLists.waiting.length,
    owner: nextBucketLists.owner.length,
    unknown: nextBucketLists.unknown.length,
  };
  const nextSplit: FloorNextSplit = {
    counts: nextSplitCounts,
    ready: nextBucketLists.ready,
    held: nextBucketLists.held,
    waiting: nextBucketLists.waiting,
    owner: nextBucketLists.owner,
    unknown: nextBucketLists.unknown,
    all: nextUp,
  };

  // What finished: single deduplicated list from timing.finishedRows + timing.landedTodayRows.
  const finishedSeen = new Set<string>();
  const finishedRaw: FeatureFinishedRow[] = [];
  for (const f of [...timing.finishedRows, ...timing.landedTodayRows]) {
    if (finishedSeen.has(f.key)) continue;
    finishedSeen.add(f.key);
    finishedRaw.push(f);
  }
  finishedRaw.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));

  const truthsForFinishedRow = (f: FeatureFinishedRow): UnitTruth[] => {
    const group = groupByRowKey.get(f.key);
    if (group) {
      const gTruths = unitTruthsByGroup.get(group.key) ?? [];
      const pairs = group.pieces.map((piece, i) => ({ piece, truth: gTruths[i] })).filter(x => x.truth);
      const byRow = pairs.filter(x => x.piece.rowKey === f.key).map(x => x.truth);
      if (byRow.length > 0) return byRow;
      const partIds = new Set((f.parts ?? []).map(p => low(p.workId)).filter(Boolean));
      if (partIds.size > 0) {
        const byPart = pairs.filter(x => partIds.has(x.truth.unitKey) || partIds.has(extractUnitKey(x.piece.key))).map(x => x.truth);
        if (byPart.length > 0) return byPart;
      }
      if (gTruths.length > 0) return gTruths;
    }
    const row = rowByKey.get(f.key);
    const wIds = [...new Set((row?.workIds ?? f.parts?.map(p => p.workId) ?? []).map(low).filter(Boolean))];
    const keys = wIds.length > 1 ? wIds : [f.key];
    return keys.map(k => {
      const uk = extractUnitKey(k);
      const planUnit = resolvePlanUnit(uk, laneOfRow(row) || laneOfKey(k));
      const matchedWorks: SchedulerWork[] = [];
      const ownWork = worksById.get(uk);
      if (ownWork) matchedWorks.push(ownWork);
      for (const wid of (wIds.length > 1 ? [k] : wIds)) {
        const rw = worksById.get(wid);
        if (rw && !matchedWorks.includes(rw)) matchedWorks.push(rw);
      }
      const branch = low(planUnit?.branch) || low(matchedWorks.map(w => clean((w.dispatch as { branch?: string } | undefined)?.branch)).find(Boolean));
      return evaluateUnitTruth({
        pieceKey: k,
        pieceState: f.liveWord === "Live since" ? "live" : "built",
        row,
        planUnit,
        matchedWorks,
        historyUnits,
        historyIndex,
        runningVersionState,
        workRunning,
        workRunningByKey,
        allMembers,
        buildersByBranch,
        worksById,
        branchUnitCount: branch ? branchUnitCounts.get(branch) : undefined,
        reviewVerdicts: status?.reviewVerdicts,
        reviewVerdictsStale: status?.reviewVerdictsStale,
        evidenceIndex,
      });
    });
  };

  const workShasOf = (w: SchedulerWork): string[] => {
    const extra = w as { landedSha?: string; landing?: { sha?: string } };
    return [w.publish?.sha, extra.landedSha, extra.landing?.sha]
      .map(v => low(clean(v)))
      .filter(Boolean);
  };
  const worksBySha7 = new Map<string, Array<{ id: string; sha: string }>>();
  const shortShaWorks: Array<{ id: string; sha: string }> = [];
  for (const [id, w] of worksById) {
    for (const sha of workShasOf(w)) {
      if (sha.length >= 7) {
        const key = sha.slice(0, 7);
        let list = worksBySha7.get(key);
        if (!list) { list = []; worksBySha7.set(key, list); }
        list.push({ id, sha });
      } else {
        shortShaWorks.push({ id, sha });
      }
    }
  }
  const hasOtherWorkWithSha = (workIdLow: string, shaLow: string): boolean => {
    if (shaLow.length >= 7) {
      for (const rec of worksBySha7.get(shaLow.slice(0, 7)) ?? []) {
        if (rec.id !== workIdLow && tipsMatch(rec.sha, shaLow)) return true;
      }
    } else {
      for (const [prefix, list] of worksBySha7) {
        if (!prefix.startsWith(shaLow)) continue;
        for (const rec of list) {
          if (rec.id !== workIdLow && tipsMatch(rec.sha, shaLow)) return true;
        }
      }
    }
    for (const rec of shortShaWorks) {
      if (rec.id !== workIdLow && tipsMatch(rec.sha, shaLow)) return true;
    }
    return false;
  };
  const sharedPromiseWorkIds = new Set<string>();
  for (const p of status?.promises ?? []) {
    if (projectLow && low(p.project) !== projectLow) continue;
    const pIds = [...new Set((p.workIds ?? []).map(low).filter(Boolean))];
    if (pIds.length > 1) {
      for (const id of pIds) sharedPromiseWorkIds.add(id);
    }
  }
  const landedRows = timing.timeline.landed ?? [];
  const landedRowsByKey = new Map<string, LandedRow[]>();
  const landedRowsByUnit = new Map<string, LandedRow[]>();
  for (const l of landedRows) {
    const kList = landedRowsByKey.get(l.row.key);
    if (kList) kList.push(l);
    else landedRowsByKey.set(l.row.key, [l]);
    for (const u of l.units) {
      const uLow = low(u);
      if (!uLow) continue;
      const uList = landedRowsByUnit.get(uLow);
      if (uList) uList.push(l);
      else landedRowsByUnit.set(uLow, [l]);
    }
  }
  const finishedRowKeys = new Set(timing.finishedRows.map(r => r.key));
  const resolveCompletionWorkId = (f: FeatureFinishedRow): string | undefined => {
    if (!finishedRowKeys.has(f.key)) return undefined;
    const matchedLanded = landedRowsByKey.get(f.key) ?? [];
    const idSet = new Set<string>();
    const addId = (raw: string | null | undefined) => {
      const k = low(clean(raw));
      if (k && !k.startsWith("promise:")) idSet.add(k);
    };
    if (f.key.startsWith("work:")) addId(f.key.slice(5));
    for (const id of rowByKey.get(f.key)?.workIds ?? []) addId(id);
    for (const p of f.parts ?? []) addId(p.workId);
    for (const l of matchedLanded) {
      for (const id of l.row.workIds ?? []) addId(id);
      for (const id of l.units) addId(id);
    }
    if (idSet.size !== 1) return undefined;
    const [onlyId] = idSet;
    const work = worksById.get(onlyId);
    if (!work?.workId) return undefined;
    const workIdLow = low(work.workId);
    if (sharedPromiseWorkIds.has(workIdLow)) return undefined;
    for (const l of [...matchedLanded, ...(landedRowsByUnit.get(workIdLow) ?? [])]) {
      if (l.units.some(u => low(u) !== workIdLow)) return undefined;
      if ((l.row.workIds ?? []).some(id => low(id) !== workIdLow)) return undefined;
    }
    const shas = [...new Set([
      ...workShasOf(work),
      ...matchedLanded.flatMap(l => l.shas.map(s => low(clean(s))).filter(Boolean)),
    ])];
    const emptyIds = new Set<string>();
    for (const sha of shas) {
      if (hasOtherWorkWithSha(workIdLow, sha)) return undefined;
      for (const h of lookupHistoryUnits(historyIndex, historyUnits, emptyIds, sha)) {
        const hUnit = low(h.unit);
        const hWork = low(h.workId);
        if ((hUnit && hUnit !== workIdLow) || (hWork && hWork !== workIdLow)) return undefined;
      }
    }
    return work.workId;
  };

  const finished: FloorFinishedItem[] = finishedRaw.map((f): FloorFinishedItem => {
    const completionWorkId = resolveCompletionWorkId(f);
    const summary = summarizeUnitTruths(truthsForFinishedRow(f));
    const isLive = summary.isLive;
    const rt = timing.rows[f.key];
    const providerText = rt?.providers?.length ? joinProviderNames(rt.providers) : null;
    const wIds = rowByKey.get(f.key)?.workIds ?? f.parts?.map(p => p.workId) ?? [];
    const reworkCount = reworkCountForWorks(wIds, worksById);
    const subParts: string[] = [];
    if (isLive && reworkCount) subParts.push(`r${reworkCount} pass`);
    else subParts.push(summary.label);
    if (reworkCount && !isLive) subParts.push(`r${reworkCount}`);
    if (providerText) subParts.push(providerText);
    const timeLabel = typeof f.endedAt === "number" && Number.isFinite(f.endedAt)
      ? formatEtTime(f.endedAt)
      : null;
    const cleanedFinName = f.name;
    const key = `fn:${f.key}`;
    inspectors[key] = {
      key,
      title: cleanedFinName,
      badge: summary.label,
      tone: summary.tone,
      workerLabel: providerText,
      stepText: null,
      startedAt: null,
      elapsedText: null,
      lastLine: null,
      reason: null,
      detail: timeLabel
        ? `${isLive ? "Live since" : summary.label === "Landed" ? "Landed" : "Finished"} ${timeLabel}`
        : null,
      chunks: [],
      pieces: [],
      waitsOn: [],
      unblocks: [],
      featureKey: groupByRowKey.get(f.key) ? pickFeatureKeyForGroup(groupByRowKey.get(f.key)!) : null,
      agentId: null,
      workId: wIds[0] ?? null,
      actionableItem: null,
      rowKey: f.key,
      canDecide: false,
      decideKind: null,
    };
    return {
      key,
      title: cleanedFinName,
      isLive,
      timeLabel,
      endedAt: f.endedAt,
      subLabel: subParts[0],
      detailText: subParts.length > 1 ? subParts.slice(1).join(" · ") : null,
      reworkCount,
      providerText,
      partCount: f.parts?.length ?? 0,
      rowKey: f.key,
      ...(completionWorkId ? { completionWorkId } : {}),
    };
  });

  // Slim finish strip: Checking -> Ready (Live lives in What finished & map tiles).
  // Ready means genuinely ready now: per-unit matching PASS verdict tied to exact unit & build (branch/tip).
  // No matching PASS verdict means not Ready.
  const checkingStrip: FloorStripChip[] = moving
    .filter(m => m.state === "checking")
    .map(m => ({ key: `chk:${m.key}`, title: m.title, kind: "checking" as const, targetKey: m.key }));
  const readyStrip: FloorStripChip[] = [];
  for (const g of orderedGroups) {
    if (g.key === "unmapped" || g.live) continue;
    const truths = unitTruthsByGroup.get(g.key) ?? [];
    const pairs = g.pieces.map((piece, i) => ({ piece, truth: truths[i] })).filter(x => x.truth);
    const readyBuilt = pairs.filter(x => x.piece.state === "built" && x.truth.state === "ready");
    if (!readyBuilt.length) continue;
    if (readyBuilt.length === pairs.length) {
      readyStrip.push({ key: `rdy:${g.key}`, title: g.title, kind: "ready", targetKey: g.key });
    } else {
      for (const x of readyBuilt) {
        readyStrip.push({ key: `rdy:${g.key}:${x.piece.key}`, title: x.piece.title, kind: "ready", targetKey: g.key });
      }
    }
  }

  // Build feed entries from real timestamped data (no invented events).
  const feed: FloorFeedEntry[] = [];
  for (const ub of unblock) {
    feed.push({
      key: `fd:${ub.key}`,
      at: null,
      timeLabel: null,
      tone: ub.kind === "needs-you" ? "needs" : "blocked",
      title: `${ub.title} · ${ub.tag}`,
      detail: ub.reason,
      targetKey: ub.key,
    });
  }
  for (const m of moving) {
    const rt = timing.rows[m.rowKey];
    const at = rt?.lastSignAt ?? m.startedAt;
    feed.push({
      key: `fd:${m.key}`,
      at: at ?? null,
      timeLabel: at ? formatEtTime(at) : null,
      tone: m.stalled ? "blocked" : m.state === "checking" ? "checking" : "building",
      title: `${m.title} · ${m.pillLabel}`,
      detail: m.lastLine ?? m.stepText,
      targetKey: m.key,
    });
  }
  for (const fn of finished.slice(0, 20)) {
    feed.push({
      key: `fd:${fn.key}`,
      at: fn.endedAt,
      timeLabel: fn.timeLabel,
      tone: fn.isLive ? "live" : "checking",
      title: `${fn.title} · ${fn.subLabel}`,
      detail: fn.detailText,
      targetKey: fn.key,
    });
  }
  feed.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

  const lastSyncedLabel = formatSyncAge(lastSyncedMs, now, disconnected);
  let tickerText: string;
  let tickerTimeLabel: string | null = null;
  let tickerTone: FloorFeedEntry["tone"] = "system";

  // Disconnected is stated once in the banner + sync pill; the ticker keeps the last known activity headline.
  if (unblock.length > 0) {
    const first = unblock[0];
    tickerText = `${first.title} · ${first.tag.toLowerCase()}${first.reason ? ` · ${first.reason}` : ""}`;
    tickerTone = first.kind === "needs-you" ? "needs" : "blocked";
  } else if (moving.length > 0) {
    const first = moving[0];
    tickerText = `${first.title} · ${first.lastLine ?? first.stepText ?? first.pillLabel.toLowerCase()}`;
    tickerTone = first.state === "checking" ? "checking" : "building";
    tickerTimeLabel = timing.rows[first.rowKey]?.lastSignAt ? formatEtTime(timing.rows[first.rowKey]!.lastSignAt!) : null;
  } else if (approved.length > 0) {
    tickerText = `Quiet · 0 active workers · ${approved.length} approved ${approved.length === 1 ? "item" : "items"} waiting for a lead`;
    tickerTone = "planned";
  } else if (finished.length > 0) {
    const first = finished[0];
    tickerText = `${first.title} · ${first.subLabel.toLowerCase()}`;
    tickerTimeLabel = first.timeLabel;
    tickerTone = first.isLive ? "live" : "checking";
  } else {
    tickerText = disconnected
      ? "Last known state · no cached activity loaded yet"
      : "No active work recorded for this project yet";
    tickerTone = "system";
  }

  // Moving and Next counts are derived from the SAME deduped work-item lists as the drilldowns (idea-4809),
  // so every header count equals its list length by construction.
  // Live, Blocked, Needs, and Ready (built-not-live) retain their existing tile meanings (idea-4291, idea-4312).
  const counts: FloorCounts = {
    total: mapTiles.length,
    live: mapTiles.filter(t => t.tileState === "live").length,
    moving: moving.length,
    blocked: mapTiles.filter(t => t.tileState === "blocked").length,
    needs: mapTiles.filter(t => t.tileState === "needs").length,
    builtNotLive: mapTiles.filter(t => t.tileState === "ready").length,
    next: nextSplitCounts.ready,
    nextSplit: nextSplitCounts,
    unmapped: unmappedGroup ? unmappedGroup.pieces.length : 0,
  };

  // Header count always matches the deduplicated `finished` list shown directly underneath it.
  const finishedTodayCount = finished.filter(
    f => f.endedAt !== null && Number.isFinite(f.endedAt) && f.endedAt >= timing.todayStartEtMs && f.endedAt <= now,
  ).length;

  return {
    mapTiles,
    counts,
    unblock,
    dismissedUnblock,
    moving,
    approved,
    nextUp,
    nextSplit,
    finished,
    finishedTodayCount,
    checkingStrip,
    readyStrip,
    tickerText,
    tickerTimeLabel,
    tickerTone,
    feed,
    disconnected,
    cuesFrozen: disconnected,
    lastSyncedMs,
    lastSyncedLabel,
    isQuiet: isQuietDay && mapTiles.length > 0,
    isEmpty: mapTiles.length === 0 && unblock.length === 0 && moving.length === 0 && approved.length === 0 && nextUp.length === 0 && finished.length === 0,
    stateSignatures,
    inspectors,
    ...(promisesWithOpenWork.size > 0 ? { openWorkPromiseIds: [...promisesWithOpenWork] } : {}),
    ...(multipleRevPromiseIds.size > 0 ? { multipleRevPromiseIds: [...multipleRevPromiseIds] } : {}),
  };
}

/** Convenience helper for callers that just want the list of changed keys between two snapshots. */
export function diffStateSignatures(
  prev: Readonly<Record<string, string>> | null,
  next: Readonly<Record<string, string>>,
): string[] {
  if (!prev) return [];
  const changed: string[] = [];
  for (const [k, v] of Object.entries(next)) {
    if (k in prev && prev[k] !== v) changed.push(k);
  }
  return changed;
}

/** Pure human-readable fuel summary for the account-wide header readout. */
export function formatAccountFuelLine(
  rows: readonly { label: string; leftPct: number; tone: "pink" | "amber" | "mint" }[],
): { label: string; summary: string } | null {
  if (!rows.length) return null;
  const parts = rows.slice(0, 3).map(r => `${r.label} ${r.leftPct}%`);
  return { label: "Account-wide fuel", summary: parts.join(" · ") };
}

// Re-export featureName so Floor tests/UI can check consistency without extra imports.
export { featureName };
