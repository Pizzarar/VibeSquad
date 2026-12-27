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
import {
  groupCategory,
  groupFeatures,
  type FeatureGroup,
  type FeatureGroupsExtra,
  type FeaturePiece,
} from "./featureGroups.ts";
import {
  featureName,
  ownerText,
  type ActionableItem,
  type ComingRow,
  type FeatureRow,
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
import { isClosedWork, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";
import type { Member, TeamView } from "./teams.ts";
import type { TimelinePromise } from "./timelinePromiseLogic.ts";

export type FloorTileTone = "live" | "building" | "checking" | "rework" | "blocked" | "needs" | "approved" | "built" | "planned";

export type FloorChunkState = "done" | "now" | "rework" | "stalled" | "pending";

export type FloorChunk = {
  key: string;
  label: string;
  state: FloorChunkState;
  reworkCount?: number;
};

export type FloorMapTile = {
  key: string;
  title: string;
  tone: FloorTileTone;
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

export type FloorUnblockItem = {
  key: string;
  kind: FloorUnblockKind;
  tag: "NEEDS YOU" | "WAITING FOR YOU" | "PAUSED" | "STALLED" | "FAILED";
  title: string;
  reason: string | null;
  ageText: string | null;
  /** Timestamp for live age ticking without rebuilding the model (null for stalled items whose age comes from frozenMs). */
  ageSinceAt: number | null;
  rowKey: string | null;
  workId: string | null;
  agentId: string | null;
  featureKey: string | null;
  actionKind: "decide" | "inspect";
  actionLabel: "Decide" | "Inspect";
  actionableItem: ActionableItem | null;
};

export type FloorMovingCard = {
  key: string;
  title: string;
  state: "building" | "checking" | "rework" | "stalled";
  pillLabel: string;
  workerLabel: string | null;
  agentId: string | null;
  stepText: string | null;
  /** Current turn start timestamp (epoch ms) when known from activeTurn / running lastUserMessageAt. Never falls back to total row age. */
  turnStartedAt: number | null;
  /** Current turn elapsed label (e.g. "8 min"). */
  turnElapsedText: string | null;
  /** Total row/job start timestamp (epoch ms) from timing.startedAt. */
  startedAt: number | null;
  /** Total row/job elapsed label. */
  elapsedText: string | null;
  /** Separate human-readable start label (e.g. "Started yesterday", "Started 8:30 PM ET"). */
  startedLabel: string | null;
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
  laneId: string;
  rowKey: string;
};

export type FloorNextItem = {
  key: string;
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

export type FloorInspectorTarget = {
  key: string;
  title: string;
  badge: string;
  tone: FloorTileTone;
  workerLabel: string | null;
  stepText: string | null;
  turnStartedAt?: number | null;
  turnElapsedText?: string | null;
  startedAt: number | null;
  elapsedText: string | null;
  startedLabel?: string | null;
  checkLoopLabel?: string | null;
  lastLine: string | null;
  reason: string | null;
  detail: string | null;
  chunks: FloorChunk[];
  pieces: FeaturePiece[];
  waitsOn: string[];
  unblocks: string[];
  featureKey: string | null;
  agentId: string | null;
  workId: string | null;
  actionableItem: ActionableItem | null;
  rowKey: string | null;
  canDecide: boolean;
  decideKind: "proposal" | "actionable" | null;
};

export type FloorCounts = {
  total: number;
  live: number;
  moving: number;
  blocked: number;
  needs: number;
  builtNotLive: number;
  next: number;
  unmapped: number;
};

export type FloorModel = {
  mapTiles: FloorMapTile[];
  counts: FloorCounts;
  unblock: FloorUnblockItem[];
  moving: FloorMovingCard[];
  approved: FloorApprovedCard[];
  nextUp: FloorNextItem[];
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
};

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: unknown): string => clean(v).toLowerCase();
const normPromiseKey = (v: unknown): string =>
  low(v).replace(/^(?:proposal|promise):/, "").replace(/@(?:\d+|\?)$/, "");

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

function floorOwnerReason(
  reason: unknown,
  reasonCode: unknown,
  opts?: { askOpen?: boolean },
): string {
  return pluralizePermissionRequests(plainOwnerReason(reason as string | null | undefined, reasonCode as string | null | undefined, opts));
}

function isHumanText(raw: unknown): string | null {
  const cleaned = ownerText(raw);
  if (!cleaned) return null;
  const flat = pluralizePermissionRequests(cleaned.replace(/\s+/g, " ").trim());
  if (!flat) return null;
  // Reject bare machine-like tokens or raw status words.
  if (/^(?:ok|done|hold|park|idle|running|error|attention|finished|permission|failed|todo|queued)$/i.test(flat)) {
    return null;
  }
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

function isReviewerMember(m: Member | undefined): boolean {
  if (!m) return false;
  if (m.agentType === "review") return true;
  const labels = (m.agent.labels ?? {}) as Record<string, string>;
  return low(labels.profile) === "review" || Boolean(clean(labels["vs.review-tip"]));
}

function verdictFromMessage(raw: unknown): "pass" | "fail" | null {
  const s = clean(raw);
  if (!s) return null;
  if (/^(?:verdict:\s*)?FAIL\b/i.test(s)) return "fail";
  if (/^(?:verdict:\s*)?PASS\b/i.test(s)) return "pass";
  return null;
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
  if (p.rowKey === row.key) return true;
  if (p.agentIds.some(id => rowAgentIds.has(id))) return true;
  const pk = low(p.key);
  for (const wid of rowWorkIds) {
    if (!wid) continue;
    if (pk === wid || pk.endsWith(`#${wid}`) || pk.endsWith(`:${wid}`) || pk.endsWith(`/${wid}`)) return true;
  }
  return false;
}

function plainStepTitle(raw: string): string {
  const cleaned = ownerText(raw) || clean(raw);
  return cleaned.replace(/\s+/g, " ").trim();
}

const WAITING_REASON_CODES = new Set(["PROMISE_UNAUTHORIZED", "PROMISE_STALE"]);
const REAL_FAILURE_CODES = new Set([
  "RETRY_CAP",
  "SPAWN_UNCONFIRMED",
  "INTEGRATION_FOREIGN",
  "DIRTY_CHECKOUT",
  "NON_FF",
  "RECEIPT_MISMATCH",
  "STALE_BRANCH",
  "OPEN_FINDINGS",
  "REVIEW_NOT_INDEPENDENT",
]);
const FAILED_WORK_STATE_SET = new Set(["failed", "error", "errored"]);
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
const NO_PICKUP_REASON_RE = /^nobody has picked it up again\.?$/i;

function classifyStoppedRow(
  row: FeatureRow,
  worksById: ReadonlyMap<string, SchedulerWork>,
  agentsById: ReadonlyMap<string, Member>,
): { kind: "waiting" | "paused" | "failed"; tag: "WAITING FOR YOU" | "PAUSED" | "FAILED"; badge: "Waiting for you" | "Paused" | "Failed" } {
  const code = clean(row.reasonCode).toUpperCase();
  if (WAITING_REASON_CODES.has(code)) {
    return { kind: "waiting", tag: "WAITING FOR YOU", badge: "Waiting for you" };
  }
  const reasonText = floorOwnerReason(row.reason, row.reasonCode);
  if (/^waiting for your ok\b/i.test(reasonText) || /needs a fresh ok\b/i.test(reasonText)) {
    return { kind: "waiting", tag: "WAITING FOR YOU", badge: "Waiting for you" };
  }
  if (code === "ORPHANED" || row.hold) {
    return { kind: "paused", tag: "PAUSED", badge: "Paused" };
  }

  const hasAgentError =
    row.errors.length > 0
    || !!row.dismissAgent
    || row.agentIds.some(id => agentsById.get(id)?.agent.status === "error");
  const hasWorkError = (row.workIds ?? []).some(id => {
    const w = worksById.get(low(id));
    if (!w) return false;
    if (FAILED_WORK_STATE_SET.has(low(w.state))) return true;
    const lastAttempt = w.dispatch?.attempts?.filter(Boolean).at(-1);
    return low(lastAttempt?.outcome) === "failed" || low(lastAttempt?.outcome) === "unparseable";
  });
  const hasFailureCode = REAL_FAILURE_CODES.has(code);
  const rawLow = low(reasonText);
  const isNoPickup = !reasonText || NO_PICKUP_REASON_RE.test(reasonText) || /^(?:paused|parked|stopped without a plain explanation yet)\.?$/i.test(rawLow);

  if (hasAgentError || hasWorkError || hasFailureCode || (!row.stopped && !isNoPickup)) {
    return { kind: "failed", tag: "FAILED", badge: "Failed" };
  }
  return { kind: "paused", tag: "PAUSED", badge: "Paused" };
}

function reviewLoopForRow(
  row: FeatureRow,
  workIds: readonly string[],
  worksById: ReadonlyMap<string, SchedulerWork>,
  allMembers: readonly Member[],
  isChecking: boolean,
): { checkRound: number | null; failedChecks: number | null; checkLoopLabel: string | null } {
  let reviewAttempts = 0;
  let failedReviews = 0;
  for (const wid of workIds) {
    const w = worksById.get(low(wid));
    const attempts = Array.isArray(w?.dispatch?.attempts) ? w!.dispatch!.attempts!.filter(Boolean) : [];
    const revs = attempts.filter(a => low(a.profile) === "review");
    if (revs.length > reviewAttempts) {
      reviewAttempts = revs.length;
      failedReviews = revs.filter(a => low(a.outcome) === "failed" || low(a.outcome) === "unparseable").length;
    }
  }

  if (reviewAttempts === 0) {
    const widSet = new Set(workIds.map(low).filter(Boolean));
    const rowAgents = new Set(row.agentIds);
    const matchedReviewers = allMembers.filter(m => {
      if (!isReviewerMember(m)) return false;
      if (rowAgents.has(m.agent.id)) return true;
      const labels = (m.agent.labels ?? {}) as Record<string, string>;
      return widSet.has(low(labels.unit)) || widSet.has(low(labels.branch));
    });
    if (matchedReviewers.length > 0) {
      reviewAttempts = matchedReviewers.length;
      failedReviews = matchedReviewers.filter(m => verdictFromMessage(m.agent.lastMessage) === "fail").length;
    }
  }

  if (reviewAttempts < 2 && failedReviews < 1) {
    return { checkRound: null, failedChecks: null, checkLoopLabel: null };
  }
  const failWord = failedReviews === 1 ? "time" : "times";
  const label = isChecking
    ? (failedReviews >= 1 ? `Check ${reviewAttempts} · failed ${failedReviews} ${failWord}` : `Check ${reviewAttempts}`)
    : (failedReviews >= 1 ? `Failed ${failedReviews} ${failedReviews === 1 ? "check" : "checks"}` : `Check ${reviewAttempts}`);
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
  // 1. Prefer the active worker's latest assistant message when available.
  const workers = row.agentIds
    .map(id => agentsById.get(id))
    .filter((m): m is Member => !!m)
    .sort((a, b) => Number(b.agent.status === "running") - Number(a.agent.status === "running"));
  for (const m of workers) {
    const msg = isHumanText(m.agent.lastMessage);
    if (msg && low(msg) !== low(row.name)) return msg;
  }
  // 2. Otherwise latest recorded checkpoint summary on the work item.
  let bestAt = -Infinity;
  let bestSummary: string | null = null;
  for (const wid of row.workIds ?? []) {
    const w = worksById.get(low(wid));
    for (const cp of w?.checkpoints ?? []) {
      const text = isHumanText(cp?.summary);
      if (!text || low(text) === low(row.name)) continue;
      const at = Date.parse(clean(cp?.ts));
      if (Number.isFinite(at) && at >= bestAt) {
        bestAt = at;
        bestSummary = text;
      } else if (!Number.isFinite(at) && bestSummary === null) {
        bestSummary = text;
      }
    }
  }
  if (bestSummary) return bestSummary;
  // 3. Otherwise the row's recorded `next` sentence if meaningful.
  const next = isHumanText(row.next);
  if (next && low(next) !== low(row.name)) return next;
  return null;
}

function stepTextForRow(
  row: FeatureRow,
  chunks: readonly FloorChunk[],
): string | null {
  const toolName = clean(row.tool?.name);
  const doneCount = chunks.filter(c => c.state === "done").length;
  const ratio = chunks.length >= 2
    ? (doneCount >= chunks.length
        ? `${doneCount}/${chunks.length} done`
        : `Step ${doneCount + 1}/${chunks.length}`)
    : null;
  if (ratio && toolName) return `${ratio} · ${toolName}`;
  if (ratio) return ratio;
  if (toolName) return toolName;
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
  const sorted = [...pieces].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const p of sorted) {
    const label = plainStepTitle(p.title);
    if (p.state === "built" || p.state === "live" || p.state === "doneNoCode") {
      done.push({ key: p.key, label, state: "done" });
    } else if (p.state === "frozen" && rowState === "stalled" && active.length === 0) {
      active.push({ key: p.key, label, state: "stalled" });
    } else if ((p.state === "building" || p.state === "checking") && active.length === 0) {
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
  // Order filled bars first, then active, then pending so bars always agree with "Step (done+1)/total".
  return [...done, ...active, ...pending];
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
  const built = group.pieces.filter(p => p.state === "built" || p.state === "live").length;
  if (tone === "live") return reworkCount ? `r${reworkCount} pass` : "";
  if (tone === "needs") return "Needs you";
  if (tone === "blocked") {
    if (flags.stoppedLabel) return flags.stoppedLabel;
    if (flags.hasErrored) return "Failed";
    if (flags.hasStalled) return "Stalled";
    return "Blocked";
  }
  if (tone === "checking") return total >= 2 ? `Checking · ${built}/${total}` : "Checking";
  if (tone === "rework") return reworkCount ? `Rework r${reworkCount}` : "Rework";
  if (tone === "building") return total >= 2 ? `Step ${Math.min(total, built + 1)}/${total}` : "Building";
  if (tone === "built") return total >= 2 ? `${built}/${total} built` : "Built, not live";
  if (tone === "approved") return "Approved";
  const holdOnly = group.pieces.length > 0 && group.pieces.every(p => p.hold);
  if (holdOnly) return "On hold";
  return total >= 2 ? `${built}/${total} built` : "Not started";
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
  const worksById = new Map<string, SchedulerWork>();
  for (const w of status?.work ?? []) {
    if (!projectLow || low(w.project) === projectLow) worksById.set(low(w.workId), w);
  }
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
  for (const p of status?.promises ?? []) {
    if (projectLow && low(p.project) !== projectLow) continue;
    const pid = normPromiseKey(p.proposalId);
    if (!pid) continue;
    if (p.state === "landed") landedPromiseIds.add(pid);
    else openPromiseIds.add(pid);
  }
  // Open work items linked to a promise keep it from being treated as finished with no open work.
  const promisesWithOpenWork = new Set<string>();
  for (const w of worksById.values()) {
    const st = low(w.state);
    if (st === "done" || st === "cancelled" || st === "canceled" || st === "retired") continue;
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

  const mapTiles: FloorMapTile[] = orderedGroups.map((g): FloorMapTile => {
    const isUnmapped = g.key === "unmapped";
    const rowKeys = [...new Set(g.pieces.map(p => p.rowKey).filter((k): k is string => !!k))];
    const workIds = [...new Set(rowKeys.flatMap(rk => rowByKey.get(rk)?.workIds ?? []))];
    const agentIds = [...new Set(g.pieces.flatMap(p => p.agentIds))];
    const actionableItems = g.pieces.flatMap(p => p.actionableItems);
    const reworkCount = reworkCountForWorks(workIds, worksById);
    const hasApproved = rowKeys.some(rk => approvedRowKeys.has(rk))
      || (g.groupedBy === "promise" && approvedPromiseIds.has(normPromiseKey(g.key)));
    const erroredRows = rowKeys.map(rk => rowByKey.get(rk)).filter((r): r is FeatureRow => !!r && (r.state === "errored" || r.stopped));
    const hasErrored = erroredRows.length > 0;
    const stoppedClassifications = erroredRows.map(r => classifyStoppedRow(r, worksById, agentsById));
    const stoppedLabel = stoppedClassifications.some(c => c.kind === "failed")
      ? "Failed"
      : stoppedClassifications.some(c => c.kind === "waiting")
        ? "Waiting for you"
        : stoppedClassifications.length > 0
          ? "Paused"
          : null;
    const hasStalled = !disconnected && rowKeys.some(rk => typeof timing.rows[rk]?.frozenMs === "number");
    const tone = tileToneOf(g, reworkCount, hasApproved);
    const statusText = tileStatusText(tone, g, reworkCount, { hasErrored, hasStalled, stoppedLabel });
    const total = g.pieces.length;
    const builtCount = g.builtCount;
    const stepRatio = total >= 2 && !g.live ? `Step ${Math.min(total, builtCount + 1)}/${total}` : null;
    const progress = total >= 2 ? Math.max(0, Math.min(1, builtCount / total)) : g.live ? 1 : null;

    // Optional step line only when backed by real tool/active piece name or recorded finish time.
    let finishTimeLabel: string | null = null;
    if (g.live) {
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
    if (tone === "live") {
      stepText = finishTimeLabel ?? (total >= 2 ? `${builtCount}/${total} done` : null);
    } else if (tone === "building" || tone === "checking" || tone === "rework") {
      const activePiece = g.pieces.find(p => p.state === "checking" || p.state === "building");
      const activeRow = activePiece?.rowKey ? rowByKey.get(activePiece.rowKey) : undefined;
      const toolName = clean(activeRow?.tool?.name);
      stepText = toolName || (activePiece && activePiece.title !== g.title ? activePiece.title : null);
    } else if (tone === "needs") {
      stepText = isHumanText(actionableItems[0]?.text) ?? null;
    } else if (tone === "blocked") {
      const bRow = rowKeys.map(rk => rowByKey.get(rk)).find(r => r && (r.state === "errored" || r.stopped));
      stepText = bRow ? floorOwnerReason(bRow.reason, bRow.reasonCode) || null : null;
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
      title: g.title,
      tone,
      isLive: g.live,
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
      pieces: g.pieces,
    };

    const chunks = g.pieces.length >= 2
      ? chunksForPieces(
          g.pieces,
          tone === "checking" ? "checking" : tone === "rework" ? "rework" : tone === "blocked" ? "stalled" : "building",
          reworkCount,
        )
      : [];

    stateSignatures[`tile:${g.key}`] = `${tone}:${statusText}`;
    inspectors[g.key] = {
      key: g.key,
      title: g.title,
      badge: tone === "live" ? (statusText ? `Live · ${statusText}` : "Live") : statusText,
      tone,
      workerLabel,
      stepText,
      startedAt,
      elapsedText,
      lastLine,
      reason: firstRow ? (floorOwnerReason(firstRow.reason, firstRow.reasonCode, { askOpen: !!firstRow.ask }) || null) : null,
      detail: firstRow?.next ? isHumanText(firstRow.next) : null,
      chunks,
      pieces: g.pieces,
      waitsOn,
      unblocks,
      featureKey,
      agentId: primaryAgent?.agent.id ?? null,
      workId: workIds[0] ?? null,
      actionableItem: actionableItems[0] ?? null,
      rowKey: firstRowKey,
      canDecide: actionableItems.length > 0 || !!firstRow?.ask,
      decideKind: actionableItems.length > 0 || firstRow?.ask ? "actionable" : null,
    };

    return tile;
  });

  // Unblock first: owner asks, failures, and (ONLY when connected!) stalled workers.
  const unblock: FloorUnblockItem[] = [];
  const seenUnblockKeys = new Set<string>();
  for (const row of allRows) {
    if (isFinishedPromiseNoOpenWork(row.key, row)) continue;
    const rt: FeatureRowTiming | undefined = timing.rows[row.key];
    const items = row.actionableItems ?? [];
    if (row.state === "needs-owner" || items.length > 0 || row.ask) {
      const firstAction = items[0] ?? null;
      const reason = isHumanText(firstAction?.text)
        ?? isHumanText(row.ask?.text)
        ?? (floorOwnerReason(row.reason, row.reasonCode, { askOpen: true }) || null);
      const ageSinceAt = rt?.lastSignAt ?? null;
      const ageMs = ageSinceAt !== null ? Math.max(0, activityNow - ageSinceAt) : null;
      const key = `ub:${row.key}`;
      if (!seenUnblockKeys.has(key)) {
        seenUnblockKeys.add(key);
        const item: FloorUnblockItem = {
          key,
          kind: "needs-you",
          tag: "NEEDS YOU",
          title: row.name,
          reason,
          ageText: ageMs !== null ? formatDurationShort(ageMs) : null,
          ageSinceAt,
          rowKey: row.key,
          workId: row.workIds?.[0] ?? null,
          agentId: row.agentIds[0] ?? null,
          featureKey: groupByRowKey.get(row.key) ? pickFeatureKeyForGroup(groupByRowKey.get(row.key)!) : null,
          actionKind: "decide",
          actionLabel: "Decide",
          actionableItem: firstAction,
        };
        unblock.push(item);
        stateSignatures[key] = "needs-you";
        inspectors[key] = inspectors[row.key] ?? {
          key,
          title: row.name,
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
          rowKey: row.key,
          canDecide: true,
          decideKind: "actionable",
        };
      }
      continue;
    }

    const isStalled = !disconnected && typeof rt?.frozenMs === "number" && row.state !== "errored" && !row.stopped;
    const isStoppedOrErrored = row.state === "errored" || row.stopped;
    if (isStalled || isStoppedOrErrored) {
      const stoppedCls = isStalled ? null : classifyStoppedRow(row, worksById, agentsById);
      const kind: FloorUnblockKind = isStalled ? "stalled" : stoppedCls!.kind;
      const tag = isStalled ? "STALLED" : stoppedCls!.tag;
      const badge = isStalled ? "Stalled" : stoppedCls!.badge;
      const tone: FloorTileTone = kind === "waiting" ? "needs" : kind === "paused" ? "planned" : "blocked";
      const reason = floorOwnerReason(row.reason, row.reasonCode) || null;
      const ageSinceAt = isStalled ? null : (rt?.lastSignAt ?? null);
      const ageMs = isStalled
        ? rt!.frozenMs!
        : ageSinceAt !== null
          ? Math.max(0, activityNow - ageSinceAt)
          : null;
      const key = `ub:${row.key}`;
      if (!seenUnblockKeys.has(key)) {
        seenUnblockKeys.add(key);
        const item: FloorUnblockItem = {
          key,
          kind,
          tag,
          title: row.name,
          reason,
          ageText: ageMs !== null ? formatDurationShort(ageMs) : null,
          ageSinceAt,
          rowKey: row.key,
          workId: row.workIds?.[0] ?? null,
          agentId: row.agentIds[0] ?? null,
          featureKey: groupByRowKey.get(row.key) ? pickFeatureKeyForGroup(groupByRowKey.get(row.key)!) : null,
          actionKind: kind === "waiting" ? "decide" : "inspect",
          actionLabel: kind === "waiting" ? "Decide" : "Inspect",
          actionableItem: null,
        };
        unblock.push(item);
        stateSignatures[key] = kind;
        inspectors[key] = {
          key,
          title: row.name,
          badge,
          tone,
          workerLabel: workerLabelForAgent(agentsById.get(row.agentIds[0] ?? ""), rt?.providers ?? []),
          stepText: clean(row.tool?.name) || null,
          startedAt: typeof rt?.startedAt === "number" && Number.isFinite(rt.startedAt) ? rt.startedAt : null,
          elapsedText: rt?.startedAt ? formatDurationShort(Math.max(0, activityNow - rt.startedAt)) : null,
          lastLine: lastMeaningfulLineForRow(row, agentsById, worksById),
          reason,
          detail: null,
          chunks: [],
          pieces: groupByRowKey.get(row.key)?.pieces ?? [],
          waitsOn: (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x),
          unblocks: (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x),
          featureKey: item.featureKey,
          agentId: item.agentId,
          workId: item.workId,
          actionableItem: null,
          rowKey: row.key,
          canDecide: kind === "waiting",
          decideKind: kind === "waiting" ? "actionable" : null,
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
    const item: FloorUnblockItem = {
      key,
      kind: "needs-you",
      tag: "NEEDS YOU",
      title: c.name,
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
      title: c.name,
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

  // Moving now cards: active building / checking rows.
  const moving: FloorMovingCard[] = [];
  for (const row of timing.timeline.shown) {
    if (isFinishedPromiseNoOpenWork(row.key, row)) continue;
    const rt: FeatureRowTiming | undefined = timing.rows[row.key];
    const isActive = row.state === "running" || rt?.isChecking === true;
    if (!isActive) continue;
    const workIds = row.workIds ?? [];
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
    const primaryAgent = row.agentIds
      .map(id => agentsById.get(id))
      .filter((m): m is Member => !!m)
      .sort((a, b) => Number(b.agent.status === "running") - Number(a.agent.status === "running"))[0];
    // Include agent unit labels so review loops & total age still link even when a feature row lacks workIds.
    const linkedWorkIdSet = new Set(workIds.map(low).filter(Boolean));
    for (const id of row.agentIds) {
      const m = agentsById.get(id);
      if (!m) continue;
      const labels = (m.agent.labels ?? {}) as Record<string, string>;
      if (clean(labels.unit)) linkedWorkIdSet.add(low(labels.unit));
      if (clean(labels.branch)) linkedWorkIdSet.add(low(labels.branch));
    }
    const linkedWorkIds = [...linkedWorkIdSet];
    const rowAgentIdSet = new Set(row.agentIds);
    const isSamePromiseGroup =
      group?.groupedBy === "promise"
      && (row.promiseIds ?? []).some(pid => normPromiseKey(pid) === normPromiseKey(group.key));
    const ownPiecesRaw = (group?.pieces ?? []).filter(p =>
      isOwnJobPiece(p, row, linkedWorkIdSet, rowAgentIdSet)
      || (isSamePromiseGroup && !BOOKKEEPING_STEP_RE.test(clean(p.title))),
    );
    const hasStepList = ownPiecesRaw.length >= 2;
    const chunks = hasStepList
      ? chunksForPieces(ownPiecesRaw, state, reworkCount)
      : chunksForPieces(undefined, state, reworkCount);
    const workerLabel = workerLabelForAgent(primaryAgent, rt?.providers ?? []);
    // Current turn clock comes ONLY from the live agent's activeTurn (or running lastUserMessageAt) — never from total row age.
    const rawTurnStart = primaryAgent
      ? (parseMsOrNull(primaryAgent.agent.activeTurn?.startedAt)
          ?? (primaryAgent.agent.status === "running" ? parseMsOrNull(primaryAgent.agent.lastUserMessageAt) : null))
      : null;
    const turnStartedAt = rawTurnStart !== null && rawTurnStart <= activityNow ? rawTurnStart : null;
    const turnElapsedText = turnStartedAt !== null ? formatDurationShort(Math.max(0, activityNow - turnStartedAt)) : null;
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
    const checkLoop = reviewLoopForRow(row, linkedWorkIds, worksById, allMembers, state === "checking");
    const stepText = stepTextForRow(row, chunks);
    const lastLine = lastMeaningfulLineForRow(row, agentsById, worksById);
    const key = `mv:${row.key}`;
    const featureKey = group ? pickFeatureKeyForGroup(group) : null;
    const waitsOn = (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x);
    const unblocks = (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x);
    const orderedOwnPieces = hasStepList
      ? chunks.map(ch => ({ key: ch.key, title: ch.label, state: ch.state }))
      : [];

    moving.push({
      key,
      title: row.name,
      state,
      pillLabel,
      workerLabel,
      agentId: primaryAgent?.agent.id ?? row.agentIds[0] ?? null,
      stepText,
      turnStartedAt,
      turnElapsedText,
      startedAt,
      elapsedText,
      startedLabel,
      lastLine,
      chunks,
      pieces: orderedOwnPieces,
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
      title: row.name,
      badge: checkLoop.checkLoopLabel ? `${pillLabel} · ${checkLoop.checkLoopLabel}` : pillLabel,
      tone: state === "stalled" ? "blocked" : state === "checking" ? "checking" : state === "rework" ? "rework" : "building",
      workerLabel,
      stepText,
      turnStartedAt,
      turnElapsedText,
      startedAt,
      elapsedText,
      startedLabel,
      checkLoopLabel: checkLoop.checkLoopLabel,
      lastLine,
      reason: stalled ? (floorOwnerReason(row.reason, row.reasonCode) || "Worker has been quiet") : null,
      detail: null,
      chunks: hasStepList ? chunks : [],
      pieces: hasStepList ? ownPiecesRaw : [],
      waitsOn,
      unblocks,
      featureKey,
      agentId: primaryAgent?.agent.id ?? row.agentIds[0] ?? null,
      workId: workIds[0] ?? null,
      actionableItem: row.actionableItems?.[0] ?? null,
      rowKey: row.key,
      canDecide: (row.actionableItems?.length ?? 0) > 0 || !!row.ask,
      decideKind: (row.actionableItems?.length ?? 0) > 0 || row.ask ? "actionable" : null,
    };
  }

  // Prioritize owner asks in Unblock first, and highest-attention workers in Moving now.
  const unblockRank: Record<FloorUnblockKind, number> = { "needs-you": 0, waiting: 1, stalled: 2, failed: 3, paused: 4 };
  unblock.sort((a, b) => unblockRank[a.kind] - unblockRank[b.kind]);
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
      .map(part => clean(part.title))
      .filter(Boolean);
    return { detail, scopeChips };
  };

  // Approved awaiting lead band (shown prominently on quiet day when 0 moving & 0 unblock).
  const isQuietDay = moving.length === 0 && unblock.length === 0;
  const approvedRaw = timing.timeline.approved.filter(c => !isFinishedPromiseNoOpenWork(c.key));
  const approved: FloorApprovedCard[] = isQuietDay
    ? approvedRaw.map((c): FloorApprovedCard => {
        const meta = promiseMetaFor(c);
        const rt = timing.rows[c.key];
        const holdsUpNames = (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x);
        const depNames = (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x);
        const unlocksText = holdsUpNames.length ? `Unlocks ${holdsUpNames.join(", ")}` : null;
        const waitsOnText = depNames.length ? `Waits on ${depNames.join(", ")}` : null;
        const laneLabel = laneNameById.get(low(c.laneId)) ?? (clean(c.laneId) || null);
        const key = `ap:${c.key}`;
        stateSignatures[key] = "approved";
        inspectors[key] = {
          key,
          title: c.name,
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
          title: c.name,
          detail: meta.detail,
          scopeChips: meta.scopeChips,
          unlocksText,
          waitsOnText,
          laneLabel,
          waitTag: "needs a lead",
          laneId: c.laneId,
          rowKey: c.key,
        };
      })
    : [];

  // Next up: queued / planned / approved items (proposals awaiting OK live in Unblock first so they are not duplicated).
  const nextCandidates: ComingRow[] = [
    ...(isQuietDay ? [] : approvedRaw),
    ...timing.timeline.coming.filter(c => !c.awaitingOwnerOk && !isFinishedPromiseNoOpenWork(c.key)),
  ];
  const seenNextKeys = new Set<string>();
  const nextUp: FloorNextItem[] = [];
  for (const c of nextCandidates) {
    if (seenNextKeys.has(c.key)) continue;
    seenNextKeys.add(c.key);
    const rt = timing.rows[c.key];
    const meta = promiseMetaFor(c);
    const isApproved = approvedKeys.has(c.key);
    const depNames = (rt?.dependsOn ?? []).map(nameForKey).filter((x): x is string => !!x);
    const holdsUpNames = (rt?.holdsUp ?? []).map(nameForKey).filter((x): x is string => !!x);
    const unlocksText = holdsUpNames.length ? `Unlocks ${holdsUpNames.join(", ")}` : null;
    const waitsOnText = depNames.length ? `Starts after ${depNames.join(", ")}` : null;
    const laneLabel = laneNameById.get(low(c.laneId)) ?? (clean(c.laneId) || null);

    let waitKind: FloorWaitKind | null = null;
    let waitLabel: string | null = null;
    const rawState = low(c.state);
    if (c.awaitingOwnerOk || rawState === "held") {
      waitKind = "you";
      waitLabel = "needs you";
    } else if (isApproved) {
      waitKind = "lead";
      waitLabel = "needs a lead";
    } else if (depNames.length > 0) {
      waitKind = "after";
      waitLabel = `after ${depNames[0]}`;
    } else if (rawState === "queued") {
      waitKind = "slot";
      waitLabel = "queued";
    }

    const key = `nx:${c.key}`;
    stateSignatures[key] = waitKind ?? "planned";
    inspectors[key] = {
      key,
      title: c.name,
      badge: waitLabel ?? "Planned",
      tone: c.awaitingOwnerOk ? "needs" : isApproved ? "approved" : "planned",
      workerLabel: null,
      stepText: null,
      startedAt: null,
      elapsedText: null,
      lastLine: null,
      reason: waitLabel ? `Waiting: ${waitLabel}` : null,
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
      canDecide: c.awaitingOwnerOk,
      decideKind: c.awaitingOwnerOk ? "proposal" : null,
    };

    nextUp.push({
      key,
      title: c.name,
      detail: meta.detail,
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
      awaitingOwnerOk: c.awaitingOwnerOk,
    });
  }

  // What finished: single deduplicated list from timing.finishedRows + timing.landedTodayRows.
  const finishedSeen = new Set<string>();
  const finishedRaw: FeatureFinishedRow[] = [];
  for (const f of [...timing.finishedRows, ...timing.landedTodayRows]) {
    if (finishedSeen.has(f.key)) continue;
    finishedSeen.add(f.key);
    finishedRaw.push(f);
  }
  finishedRaw.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));

  const finished: FloorFinishedItem[] = finishedRaw.map((f): FloorFinishedItem => {
    const isLive = f.liveWord === "Live since";
    const rt = timing.rows[f.key];
    const providerText = rt?.providers?.length ? joinProviderNames(rt.providers) : null;
    const wIds = rowByKey.get(f.key)?.workIds ?? f.parts?.map(p => p.workId) ?? [];
    const reworkCount = reworkCountForWorks(wIds, worksById);
    const subParts: string[] = [];
    if (reworkCount) subParts.push(`r${reworkCount} pass`);
    else subParts.push(isLive ? "Live" : "Built, not live");
    if (providerText) subParts.push(providerText);
    const timeLabel = typeof f.endedAt === "number" && Number.isFinite(f.endedAt)
      ? formatEtTime(f.endedAt)
      : null;
    const key = `fn:${f.key}`;
    inspectors[key] = {
      key,
      title: f.name,
      badge: isLive ? "Live" : "Built, not live",
      tone: isLive ? "live" : "built",
      workerLabel: providerText,
      stepText: null,
      startedAt: null,
      elapsedText: null,
      lastLine: null,
      reason: null,
      detail: timeLabel ? `${isLive ? "Live since" : "Finished"} ${timeLabel}` : null,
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
      title: f.name,
      isLive,
      timeLabel,
      endedAt: f.endedAt,
      subLabel: subParts[0],
      detailText: subParts.length > 1 ? subParts.slice(1).join(" · ") : null,
      reworkCount,
      providerText,
      partCount: f.parts?.length ?? 0,
      rowKey: f.key,
    };
  });

  // Slim finish strip: Checking -> Ready (Live lives in What finished & map tiles).
  // Ready means genuinely ready now: never finished/live, failed review, errored, stopped, or superseded work.
  const historyUnits = Array.isArray(groupsExtra.history?.units) ? groupsExtra.history!.units : [];
  const finishedLiveTitles = new Set(
    finished.filter(f => f.isLive).map(f => low(f.title)).filter(Boolean),
  );
  const groupIsReadyNow = (g: FeatureGroup): boolean => {
    if (g.live || g.key === "unmapped" || groupCategory(g) !== "builtNotLive") return false;
    const rowKeys = [...new Set(g.pieces.map(p => p.rowKey).filter((k): k is string => !!k))];
    const workIds = [...new Set(rowKeys.flatMap(rk => rowByKey.get(rk)?.workIds ?? []))];
    const unitKeys = new Set<string>();
    for (const wid of workIds) unitKeys.add(low(wid));
    for (const p of g.pieces) {
      const m = /(?:#|unit:|work:|next:[^:]*:)([^#/]+)$/i.exec(p.key);
      if (m) unitKeys.add(low(m[1]));
    }
    const pieceAgentIds = new Set(g.pieces.flatMap(p => p.agentIds));
    const groupTitleLow = low(g.title);

    // Exclude errored, stopped, held, or needs-owner rows.
    for (const rk of rowKeys) {
      const r = rowByKey.get(rk);
      if (!r) continue;
      if (r.state === "errored" || r.state === "needs-owner" || r.stopped || r.hold || r.errors.length > 0) return false;
    }

    // Exclude closed, superseded, failed, paused, blocked, or failed-review work items.
    const matchedWorks: SchedulerWork[] = [];
    for (const id of new Set([...unitKeys, ...workIds.map(low)])) {
      const w = worksById.get(id);
      if (w) matchedWorks.push(w);
    }
    for (const w of matchedWorks) {
      const wm = w as SchedulerWork & { superseded?: boolean };
      if (wm.superseded === true || isClosedWork(w) || NON_READY_WORK_STATE_SET.has(low(w.state))) return false;
      if (low(w.dispatch?.status) === "needs-owner") return false;
      const attempts = Array.isArray(w.dispatch?.attempts) ? w.dispatch!.attempts!.filter(Boolean) : [];
      const lastReview = [...attempts].reverse().find(a => low(a.profile) === "review");
      if (lastReview && (low(lastReview.outcome) === "failed" || low(lastReview.outcome) === "unparseable")) return false;
      const lastOutcomeAttempt = [...attempts].reverse().find(a => clean(a.outcome));
      if (lastOutcomeAttempt && (low(lastOutcomeAttempt.outcome) === "failed" || low(lastOutcomeAttempt.outcome) === "unparseable")) return false;
    }

    // Exclude any group whose linked/matching reviewer's latest verdict is FAIL (e.g. archived/unworked branch).
    const linkedReviewers = allMembers.filter(m => {
      if (!isReviewerMember(m)) return false;
      if (pieceAgentIds.has(m.agent.id)) return true;
      const labels = (m.agent.labels ?? {}) as Record<string, string>;
      if (unitKeys.has(low(labels.unit)) || unitKeys.has(low(labels.branch))) return true;
      if (groupTitleLow && low(labels.feature) === groupTitleLow) return true;
      return false;
    });
    if (linkedReviewers.some(m => m.agent.status === "error")) return false;
    const verdictedReviewers = linkedReviewers
      .map(m => ({
        verdict: verdictFromMessage(m.agent.lastMessage),
        at: parseMsOrNull(m.agent.updatedAt) ?? parseMsOrNull(m.agent.createdAt) ?? 0,
      }))
      .filter(v => v.verdict !== null)
      .sort((a, b) => b.at - a.at);
    if (verdictedReviewers.length > 0 && verdictedReviewers[0].verdict === "fail") return false;

    // Exclude already landed/finished work unless explicitly verified NOT in running version (inRunningVersion === false) or newer unmerged commits exist.
    const matchingHistory = historyUnits.filter(u => {
      const uUnit = low(u.unit);
      const uWork = low(u.workId);
      const uFeat = low(u.feature);
      return (uUnit && unitKeys.has(uUnit))
        || (uWork && unitKeys.has(uWork))
        || (groupTitleLow && uFeat === groupTitleLow);
    });
    const hasUnmergedCommit = matchingHistory.some(u => (u.builtAt ?? 0) > (u.landedAt ?? 0));
    const explicitlyWaitingRestart = matchingHistory.some(u => u.inRunningVersion === false && (u.landedAt ?? 0) > 0);
    if (!hasUnmergedCommit && !explicitlyWaitingRestart) {
      if (finishedLiveTitles.has(groupTitleLow)) return false;
      if (matchingHistory.length > 0 && matchingHistory.every(u => (u.landedAt ?? 0) > 0 && u.inRunningVersion !== false)) return false;
      if (matchedWorks.length > 0 && matchedWorks.every(w => w.publish?.state === "published" || w.retired?.outcome === "merged")) return false;
    }

    return true;
  };

  const checkingStrip: FloorStripChip[] = moving
    .filter(m => m.state === "checking")
    .map(m => ({ key: `chk:${m.key}`, title: m.title, kind: "checking" as const, targetKey: m.key }));
  const readyStrip: FloorStripChip[] = orderedGroups
    .filter(groupIsReadyNow)
    .map(g => ({ key: `rdy:${g.key}`, title: g.title, kind: "ready" as const, targetKey: g.key }));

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

  // Counts always match the visible map tiles (so live+moving+blocked+needs+builtNotLive+next === total).
  const counts: FloorCounts = {
    total: mapTiles.length,
    live: mapTiles.filter(t => t.tone === "live").length,
    moving: mapTiles.filter(t => t.tone === "building" || t.tone === "checking" || t.tone === "rework").length,
    blocked: mapTiles.filter(t => t.tone === "blocked").length,
    needs: mapTiles.filter(t => t.tone === "needs").length,
    builtNotLive: mapTiles.filter(t => t.tone === "built").length,
    next: mapTiles.filter(t => t.tone === "planned" || t.tone === "approved").length,
    unmapped: unmappedGroup ? unmappedGroup.pieces.length : 0,
  };

  return {
    mapTiles,
    counts,
    unblock,
    moving,
    approved,
    nextUp,
    finished,
    finishedTodayCount: timing.finishedToday,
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
