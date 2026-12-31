// Timeline timing data (B2d): real timestamps, ET-aware finish estimates, dependency links, finished-today count,
// and real "what looks missing" gaps derived on read from the same status input as src/featureTimelineLogic.ts.
// Pure. No JSX, no CSS, no fetch, no writes.
//
// ET bucket edge definitions (America/New_York, DST-aware):
// - "under an hour": remaining time <= 60 minutes (projectedEndMs - now <= 3_600_000).
// - "tonight": projectedEndMs > now + 60 min AND projectedEndMs < next midnight ET (00:00:00 ET next calendar day).
//   Edge: at 11:30 PM ET, a 45m remaining task is "under an hour"; a 90m task landing at 1:00 AM ET is "this week" (not "tonight").
// - "this week": projectedEndMs >= next midnight ET AND projectedEndMs < Monday 00:00:00 ET following `now`'s ET date.
//   Edge: weeks run Monday 00:00 ET through Sunday 23:59:59.999 ET; on Sunday, "this week" ends at that night's midnight ET.
// - "longer than usual": row already started and (now - startedAt) > median start-to-landed time of its kind.
// - null: fewer than MIN_ESTIMATE_SAMPLES (5) finished samples of the same kind, no kind, row inside a dependency cycle,
//   planned row waiting on a dependency with no known end/estimate, or projectedEndMs >= next Monday 00:00 ET.
// - Planned features with no startedAt use the full median, anchored at max(now, latest known dependency projectedEndMs/endedAt).
//
// DST note: Spring-forward (2nd Sunday in March, 23h day) and fall-back (1st Sunday in November, 25h day) are handled via
// Intl.DateTimeFormat("en-US", { timeZone: "America/New_York" }) with two-step UTC offset refinement in etWallTimeToUtcMs().

import type { PaseoAgent } from "./agentTypes";
import { stalledReason } from "./attentionItems.ts";
import { BORING_NEEDS_YOU_STALL_SECONDS } from "./boringHeaderStrip.ts";
import {
  buildFeatureTimeline,
  featureName,
  isHexSha,
  parseRevision,
  promiseRevisionMapsConflict,
  promiseRevisionSetsConflict,
  sameRecordedIdentity,
  shaSetHas,
  shaSetsConflict,
  shaSetsOverlap,
  shasMatch,
  titleKey,
  workerWrites,
  type FeatureTimeline,
  type FeatureTimelineInput,
  type LandedRow,
  NO_REASON,
} from "./featureTimelineLogic.ts";
import { PROVIDER_NAME, providerName } from "./roleSpawn.ts";
import { isLandedWork, type SchedulerPromise, type SchedulerWork } from "./shellV2Logic.ts";
import type { Member, TeamView } from "./teams.ts";

export const ET_TIME_ZONE = "America/New_York";
export const HOUR_MS = 3_600_000;
export const HISTORY_SAMPLE_WINDOW_MS = 14 * 24 * HOUR_MS;
export const MIN_ESTIMATE_SAMPLES = 5;
export const STALL_THRESHOLD_MS = BORING_NEEDS_YOU_STALL_SECONDS * 1_000;
export const NO_GUESS_LABEL = "no guess yet";

const PLAIN_CODE_REASON: Record<string, string> = {
  PROMISE_UNAUTHORIZED: "Waiting for your OK before it can start",
  PROMISE_STALE: "The plan changed after your OK and needs a fresh OK",
  INTEGRATION_FOREIGN: "The project changed while this was being added",
  STALE_BRANCH: "It was built on an older version and needs updating",
  RETRY_CAP: "It failed too many times and was paused",
  ORPHANED: "An older record was left behind and cleared out",
  DIRTY_CHECKOUT: "There are unsaved changes in its folder",
  NON_FF: "It needs the latest version before it can be added",
  RECEIPT_MISMATCH: "The build check was for an older version",
  REVIEW_NOT_INDEPENDENT: "No separate reviewer was available",
  OPEN_FINDINGS: "Review left items that still need fixing",
  SPAWN_UNCONFIRMED: "The agent may not have started properly",
};

/** The earlier wording of the codes reworded above, kept for the old look and phones. */
const OLD_LOOK_CODE_REASON: Record<string, string> = {
  INTEGRATION_FOREIGN: "The shared branch moved outside this run",
  STALE_BRANCH: "This branch fell behind and needs updating",
  NON_FF: "This branch needs to be brought up to date before merging",
  RECEIPT_MISMATCH: "The build check does not match the latest code",
  SPAWN_UNCONFIRMED: "The worker may not have started cleanly",
};

const PLAIN_REFUSAL_NO_ASK_REASON: Record<string, string> = {
  PROMISE_UNAUTHORIZED: "Its plan was not approved yet",
  PROMISE_STALE: "Its plan changed after you approved it",
};

const RAW_REASON_CODE = /^([A-Z][A-Z0-9_]{2,})(?:\s*·\s*(.*))?$/;

/** Plain owner-facing wording for a scheduler reason string/code (Timeline, Feature page, blocked-work needs). */
export function plainOwnerReason(raw: string | null | undefined, code?: string | null, opts?: { askOpen?: boolean; oldLook?: boolean }): string {
  const reasons = opts?.oldLook ? { ...PLAIN_CODE_REASON, ...OLD_LOOK_CODE_REASON } : PLAIN_CODE_REASON;
  const noOpenAsk = opts?.askOpen === false;
  const c = clean(code);
  if (c && noOpenAsk && PLAIN_REFUSAL_NO_ASK_REASON[c]) return PLAIN_REFUSAL_NO_ASK_REASON[c];
  if (c && reasons[c]) return reasons[c];
  const text = clean(raw);
  const m = RAW_REASON_CODE.exec(text);
  if (m && (reasons[m[1]] || m[1].includes("_") || m[2] !== undefined)) {
    if (noOpenAsk && PLAIN_REFUSAL_NO_ASK_REASON[m[1]]) return PLAIN_REFUSAL_NO_ASK_REASON[m[1]];
    if (reasons[m[1]]) return reasons[m[1]];
    const tail = clean(m[2]);
    return tail ? tail.charAt(0).toUpperCase() + tail.slice(1) : "Stopped without a plain explanation yet";
  }
  return text && text !== NO_REASON ? text : "Nobody has picked it up again.";
}

export type EstimateBucket = "under an hour" | "tonight" | "this week" | "longer than usual" | null;

export type FeatureEstimate = {
  bucket: EstimateBucket;
  samples: number;
  /** Median start-to-landed duration in ms for this row's kind, or null when samples < MIN_ESTIMATE_SAMPLES. */
  medianMs: number | null;
  /** Projected finish timestamp (epoch ms), or null when unknown / past median. */
  projectedEndMs: number | null;
  /** Planned rows placed after a dependency expose the anchor timestamp they start from. */
  placedAfterMs: number | null;
  /** Human-readable estimate label for the row, including "no guess yet" when unknown. */
  label: string;
};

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

export type TimelineHistory = {
  generatedAt: number;
  units: TimelineHistoryUnit[];
  /** Agents whose events after workAt, up to seenAt, are only label bookkeeping. */
  labelOnly?: { agentId: string; workAt: number; seenAt: number }[];
  /** How the server checked landings against its boot running version. */
  runningVersionState?: "checked" | "unknown" | "not-applicable";
  /** Per-workId landing containment check for published/merged work items. */
  workRunning?: Record<string, boolean | "unknown">;
};

export type FeatureAgentBadge = {
  id: string;
  role: "worker" | "reviewer" | "lead" | "buddy";
  frozen: boolean;
};

export type FeatureFinishedRow = {
  key: string;
  name: string;
  endedAt: number | null;
  liveWord: "Live since" | "Finished";
  /** The row's finished work items, each with whether that item itself is live. Set when one promise has several, or when `liveWord` is not
   *  true of them all: the row reads "Live since" as soon as one part shipped. */
  parts?: { workId: string; live: boolean }[];
  /** One exact scheduler work record covers this entire finished row. */
  completionWorkId?: string;
};

export type FeatureRowTiming = {
  key: string;
  kind: string | null;
  /** Recorded start timestamp (epoch ms) from dispatch, checkpoint, or publish times only. Never invented. */
  startedAt: number | null;
  /** Recorded finish timestamp (epoch ms) for finished rows only. Never invented. */
  endedAt: number | null;
  /** Latest recorded sign of life (epoch ms) from work, publish, retired, checkpoint, dispatch, agent activity, or tool start. */
  lastSignAt: number | null;
  /** Milliseconds since lastSignAt when the row is errored or an agent triggers stalledReason; otherwise null. */
  frozenMs: number | null;
  /** Recorded provider display names (e.g. ["Claude", "Grok"]). Empty when none recorded. */
  providers: string[];
  /** True when active work on this row is review/checking rather than writing/building. */
  isChecking: boolean;
  /** Active agents on this row mapped to display sprite roles. */
  agentBadges: FeatureAgentBadge[];
  estimate: FeatureEstimate;
  /** Direct resolved feature keys this row depends on (no self-links, no missing targets, deduped). */
  dependsOn: string[];
  /** Direct resolved feature keys that depend on this row (reverse of dependsOn). */
  holdsUp: string[];
  /** True when a stopped refusal never ran (no agent, dispatch attempt, writer provenance, or publish timestamp). */
  neverStarted?: boolean;
  /** True when an owner answer is open on this row. */
  askOpen?: boolean;
  /** Single plain-words reason shared across header/row/detail/"What looks missing". */
  plainReason?: string;
};

export type TimelineGapKind = "unassigned-hit" | "errored-no-retry" | "empty-planned-with-ideas";

export type TimelineGap = {
  key: string;
  kind: TimelineGapKind;
  title: string;
  description: string;
  actionLabel: "Plan it" | "Ask what happened" | "Suggest one";
  refId?: string;
};

/** Whether an inbox idea belongs to this project; an idea with no project recorded counts. */
export const ideaInProject = (card: { teamId?: string | null }, projectId?: string): boolean =>
  !projectId || !card.teamId || sameStr(card.teamId, projectId);

/** The gaps the page has room for: stopped features first, so unlinked preview reports never push them out. */
export function gapsToShow(gaps: readonly TimelineGap[], max = 3): TimelineGap[] {
  const stopped = (g: TimelineGap) => g.kind === "errored-no-retry";
  return [...gaps.filter(stopped), ...gaps.filter(g => !stopped(g))].slice(0, max);
}

export type TimelineHitLike = {
  id: string;
  title: string;
  buildTag?: string;
  featureKey?: string;
  workId?: string;
};

export type FeatureTimelineTimingInput = FeatureTimelineInput & {
  /** Optional open bug hits (from fetchBugsHits().hits) for row-12 gap detection. */
  hits?: readonly TimelineHitLike[];
  /** Optional count of unplaced/parked ideas (from IdeaInbox) for row-12 gap detection. */
  unplacedIdeas?: number;
  /** Optional unit-level history feed (epoch ms). Missing or empty behaves identically to omitting it. */
  history?: TimelineHistory | null;
};

export type FeatureTimelineTiming = {
  timeline: FeatureTimeline;
  /** Timing keyed by feature row key (shown, quiet, coming, approved, and finished rows). */
  rows: Record<string, FeatureRowTiming>;
  /** Count of finished work items / landed promises whose recorded endedAt >= midnight ET of `now`. */
  finishedToday: number;
  /** Keys of rows counted in finishedToday. */
  finishedTodayKeys: string[];
  /** Sample count and median start-to-landed ms by normalized kind. */
  samplesByKind: Record<string, { count: number; medianMs: number | null }>;
  /** Real "what looks missing" signals (plan row 12 only). */
  gaps: TimelineGap[];
  /** Owner-readable finished rows for timeline display (never raw ids or lane names). */
  finishedRows: FeatureFinishedRow[];
  /** Features landed today that only the history feed knows, one row per feature (never one already in finishedRows or still on the page). */
  landedTodayRows: FeatureFinishedRow[];
  /** Midnight ET boundary (epoch ms) used for finishedToday. */
  todayStartEtMs: number;
};

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: string): string => v.toLowerCase();
const normFeature = (v: unknown): string => low(clean(v).replace(/\s+/g, " "));
const sameStr = (a?: string | null, b?: string | null) =>
  typeof a === "string" && typeof b === "string" && low(a) === low(b);

function validEpochMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseMs(value: unknown): number | null {
  if (typeof value === "number") return validEpochMs(value);
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const etFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: ET_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export type EtWallParts = { year: number; month: number; day: number; weekday: number; hour: number; minute: number; second: number };

/** Calendar and wall-clock parts of `ms` in America/New_York (ET). */
export function etParts(ms: number): EtWallParts {
  const parts = etFormatter.formatToParts(new Date(ms));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    weekday: WEEKDAY_INDEX[get("weekday")] ?? 0,
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    second: Number(get("second")),
  };
}

/** UTC offset (ET - UTC) in ms at instant `ms` (EST = -5h, EDT = -4h). */
function etOffsetMs(ms: number): number {
  const p = etParts(ms);
  const wholeSecond = Math.floor(ms / 1000) * 1000;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wholeSecond;
}

/** Convert an America/New_York wall-clock date/time to UTC epoch ms, handling DST transitions. */
export function etWallTimeToUtcMs(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = guess - etOffsetMs(guess);
  return guess - etOffsetMs(first);
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Format an epoch ms timestamp as 12-hour ET wall-clock time (e.g. "8:36 PM"). */
export function formatEtTime(ms: number): string {
  const p = etParts(ms);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const ampm = p.hour >= 12 ? "PM" : "AM";
  return `${h12}:${String(p.minute).padStart(2, "0")} ${ampm}`;
}

/** Format an epoch ms timestamp as short ET time ("8:19 AM") when today in ET, or "Dec 17, 8:19 AM" when earlier. */
export function formatEtDateTimeShort(ms: number, todayStartEtMs?: number): string {
  if (todayStartEtMs !== undefined && ms >= todayStartEtMs) {
    return formatEtTime(ms);
  }
  const p = etParts(ms);
  const month = SHORT_MONTHS[p.month - 1] ?? String(p.month);
  return `${month} ${p.day}, ${formatEtTime(ms)}`;
}

/** Format an epoch ms timestamp as a short ET hour label (e.g. "5 PM", "12 AM"). */
export function formatEtHour(ms: number): string {
  const p = etParts(ms);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12} ${p.hour >= 12 ? "PM" : "AM"}`;
}

/** Format a duration in ms concisely ("1h 34m", "52 min", "< 1 min", "2 days"). */
export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "< 1 min";
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  if (h >= 48) return `${Math.floor(h / 24)} days`;
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** Format a relative timestamp ("just now", "1 min ago", "2h ago", "3d ago"). */
export function formatAgoShort(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

const PROVIDER_DISPLAY_VALUES = new Set(Object.values(PROVIDER_NAME));

/** Normalize a recorded provider/family name for display using roleSpawn's providerName, or "" when absent/blank. */
export function formatProviderName(raw: unknown): string {
  const t = clean(raw);
  if (!t) return "";
  const key = low(t);
  const mapped = providerName(key);
  if (mapped !== key) return mapped;
  if (PROVIDER_DISPLAY_VALUES.has(t)) return t;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Join provider names for status copy ("Claude", "Claude and Grok Build", "Claude, Gemini and Codex"). */
export function joinProviderNames(names: readonly string[]): string {
  const shown: string[] = [];
  for (const raw of names) {
    const label = formatProviderName(raw);
    if (label && !shown.includes(label)) shown.push(label);
  }
  if (!shown.length) return "";
  if (shown.length === 1) return shown[0];
  if (shown.length === 2) return `${shown[0]} and ${shown[1]}`;
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/** Midnight ET (00:00:00) of the ET calendar date containing `now`. */
export function startOfTodayEtMs(now: number): number {
  const p = etParts(now);
  return etWallTimeToUtcMs(p.year, p.month, p.day, 0, 0, 0);
}

/** End of "tonight" in ET: midnight ET (00:00:00) of the next ET calendar day. */
export function endOfTonightEtMs(now: number): number {
  const p = etParts(now);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return etWallTimeToUtcMs(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0);
}

/** End of "this week" in ET: Monday 00:00:00 ET following `now`'s ET calendar date. */
export function endOfThisWeekEtMs(now: number): number {
  const p = etParts(now);
  const daysUntilMonday = p.weekday === 0 ? 1 : 8 - p.weekday;
  const mon = new Date(Date.UTC(p.year, p.month - 1, p.day + daysUntilMonday));
  return etWallTimeToUtcMs(mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate(), 0, 0, 0);
}

/** Pure median of finite numbers; null for an empty list. */
export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Map a projected finish time and remaining ms to an ET-aware estimate bucket. */
export function classifyEstimateBucket(opts: {
  now: number;
  remainingMs: number;
  samples: number;
  anchorMs?: number;
}): { bucket: EstimateBucket; projectedEndMs: number | null } {
  const { now, remainingMs, samples } = opts;
  const anchorMs = opts.anchorMs ?? now;
  if (samples < MIN_ESTIMATE_SAMPLES) return { bucket: null, projectedEndMs: null };
  if (remainingMs < 0) return { bucket: "longer than usual", projectedEndMs: null };
  const projectedEndMs = anchorMs + remainingMs;
  const waitFromNow = projectedEndMs - now;
  if (waitFromNow <= HOUR_MS) return { bucket: "under an hour", projectedEndMs };
  if (projectedEndMs < endOfTonightEtMs(now)) return { bucket: "tonight", projectedEndMs };
  if (projectedEndMs < endOfThisWeekEtMs(now)) return { bucket: "this week", projectedEndMs };
  return { bucket: null, projectedEndMs };
}

const ROUTING_STAKES = new Set(["normal", "mechanical", "tiera-invariant", "tiera-security"]);

const parseRev = parseRevision;

function addPromiseRev(map: Map<string, Set<number | null>>, pid: string, rev: number | null): void {
  const k = low(clean(pid).replace(/^proposal:/i, ""));
  if (!k) return;
  let set = map.get(k);
  if (!set) { set = new Set<number | null>(); map.set(k, set); }
  set.add(rev);
}
function mergePromiseRevs(target: Map<string, Set<number | null>>, source: ReadonlyMap<string, ReadonlySet<number | null>>): void {
  for (const [pid, revs] of source.entries()) {
    for (const r of revs) addPromiseRev(target, pid, r);
  }
}
function parsePromiseKey(raw: string): { pid: string; rev: number | null } | null {
  if (!raw.startsWith("promise:")) return null;
  const body = raw.slice(8);
  const at = body.lastIndexOf("@");
  if (at > 0 && /^\d+$/.test(body.slice(at + 1))) {
    return { pid: low(body.slice(0, at)), rev: Number(body.slice(at + 1)) };
  }
  return { pid: low(body), rev: null };
}

function normalizeKind(raw: unknown): string | null {
  const k = clean(raw).toLowerCase();
  if (!k || ROUTING_STAKES.has(k)) return null;
  return k;
}

function workKind(w: SchedulerWork | undefined): string | null {
  return normalizeKind(w?.kind);
}

function isFinishedWork(w: SchedulerWork): boolean {
  return isLandedWork(w);
}

/** Earliest recorded dispatch, checkpoint, or publish start time. Never falls back to createdAt/updatedAt. */
function workStartedAt(w: SchedulerWork | undefined): number | null {
  if (!w) return null;
  const candidates: number[] = [];
  for (const att of w.dispatch?.attempts ?? []) {
    const ms = parseMs(att?.ts);
    if (ms !== null) candidates.push(ms);
  }
  for (const cp of w.checkpoints ?? []) {
    const ms = parseMs(cp?.ts);
    if (ms !== null) candidates.push(ms);
  }
  const pubStart = parseMs(w.publish?.startedAt);
  if (pubStart !== null) candidates.push(pubStart);
  return candidates.length ? Math.min(...candidates) : null;
}

/** Recorded finish time for finished work only. Never invents an end time for in-flight rows. */
function workEndedAt(w: SchedulerWork | undefined): number | null {
  if (!w || !isFinishedWork(w)) return null;
  const pubFinish = parseMs(w.publish?.finishedAt);
  if (pubFinish !== null) return pubFinish;
  if (w.retired?.outcome === "merged") {
    const retTs = parseMs(w.retired.ts);
    if (retTs !== null) return retTs;
  }
  if (w.state === "done") {
    const cps = (w.checkpoints ?? []).map(c => parseMs(c?.ts)).filter((x): x is number => x !== null);
    if (cps.length) return Math.max(...cps);
  }
  return null;
}

function workLastSignAt(w: SchedulerWork | undefined): number | null {
  if (!w) return null;
  const candidates: number[] = [];
  for (const v of [w.publish?.finishedAt, w.publish?.startedAt, w.retired?.ts, w.updatedAt, w.heldAt, w.parkedAt, w.resumedAt]) {
    const ms = parseMs(v);
    if (ms !== null) candidates.push(ms);
  }
  for (const cp of w.checkpoints ?? []) {
    const ms = parseMs(cp?.ts);
    if (ms !== null) candidates.push(ms);
  }
  for (const att of w.dispatch?.attempts ?? []) {
    const ms = parseMs(att?.ts);
    if (ms !== null) candidates.push(ms);
  }
  return candidates.length ? Math.max(...candidates) : null;
}

function depList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((d): d is string => typeof d === "string" && !!d.trim()).map(d => d.trim()))];
}

function isAgentLive(agent: PaseoAgent | undefined): boolean {
  if (!agent || agent.archived || agent.archivedAt) return false;
  return agent.status === "running" || agent.status === "initializing";
}

/**
 * In server/studio-scheduler.mjs, attempts have no "pending"/"running" outcome: an attempt starts with
 * no `outcome` and gains `agentId` after spawn, while `dispatch.status` can become "needs-owner" with
 * `outcome` still empty. An empty outcome alone is never proof of an active retry.
 */
function hasActiveRetry(w: SchedulerWork | undefined, rosterById: Map<string, PaseoAgent>): boolean {
  if (!w?.dispatch || w.dispatch.status === "needs-owner") return false;
  const attempts = w.dispatch.attempts;
  if (!Array.isArray(attempts) || !attempts.length) return false;
  const last = attempts.at(-1);
  if (!last || clean(last.outcome) !== "") return false;
  const agentId = clean(last.agentId);
  if (!agentId) return false;
  return isAgentLive(rosterById.get(agentId));
}

function collectRoster(views: readonly TeamView[], projectId: string): {
  rosterById: Map<string, PaseoAgent>;
  memberById: Map<string, Member>;
  agentLastSign: Map<string, number>;
} {
  const rosterById = new Map<string, PaseoAgent>();
  const memberById = new Map<string, Member>();
  const agentLastSign = new Map<string, number>();
  const view = views.find(v => sameStr(v.team.id, projectId));
  if (!view) return { rosterById, memberById, agentLastSign };
  const record = (m: Member) => {
    const a = m.agent as PaseoAgent & { lastActivityAt?: string | null };
    if (!a?.id || rosterById.has(a.id)) return;
    rosterById.set(a.id, a);
    memberById.set(a.id, m);
    const candidates = [parseMs(a.lastActivityAt), parseMs(a.updatedAt), parseMs(a.lastUserMessageAt), parseMs(a.openToolSince)]
      .filter((x): x is number => x !== null);
    if (candidates.length) agentLastSign.set(a.id, Math.max(...candidates));
  };
  for (const lane of view.lanes ?? []) {
    for (const m of lane.members ?? []) record(m);
  }
  for (const m of view.members ?? []) record(m);
  return { rosterById, memberById, agentLastSign };
}

function isWorkerMember(m: Member | undefined): boolean {
  return !!m && m.kind === "worker";
}

function hasWorkRunEvidence(works: readonly SchedulerWork[], agentIds: readonly string[]): boolean {
  if (agentIds.length > 0) return true;
  for (const w of works) {
    if ((w.dispatch?.attempts ?? []).some(att => !!clean(att?.agentId))) return true;
    if ((w.writerProvenance ?? []).length > 0) return true;
    if (parseMs(w.publish?.startedAt) !== null || parseMs(w.publish?.finishedAt) !== null) return true;
  }
  return false;
}

function agentLabels(a: PaseoAgent | undefined): Record<string, string> {
  return (a?.labels ?? {}) as Record<string, string>;
}

function recordedProviders(
  agentIds: readonly string[],
  rosterById: Map<string, PaseoAgent>,
  w: SchedulerWork | undefined,
): string[] {
  const out: string[] = [];
  const add = (raw: unknown) => {
    const label = formatProviderName(raw);
    if (label && !out.includes(label)) out.push(label);
  };
  for (const id of agentIds) {
    const a = rosterById.get(id);
    if (a?.provider) add(a.provider);
  }
  if (!out.length && w) {
    for (const att of w.dispatch?.attempts ?? []) {
      if (att?.family) add(att.family);
    }
  }
  if (!out.length && w) {
    for (const wp of w.writerProvenance ?? []) {
      if (wp?.family) add(wp.family);
    }
  }
  return out;
}

function badgeRoleOf(m: Member | undefined): FeatureAgentBadge["role"] {
  if (!m) return "worker";
  if (m.kind === "lead") return "lead";
  if (m.kind === "brainstorm") return "buddy";
  const profile = clean((m.agent.labels as Record<string, string> | undefined)?.profile);
  if (!workerWrites(profile, m.agentType)) return "reviewer";
  return "worker";
}

function promiseDeps(p: SchedulerPromise): string[] {
  return depList(p.dependencies ?? p.dependsOn);
}

function workAuthRevision(w: SchedulerWork | undefined): number | null {
  return parseRev((w as (SchedulerWork & { authRevision?: unknown }) | undefined)?.authRevision);
}

function workRunIds(w: SchedulerWork): string[] {
  const out: string[] = [];
  const wMeta = w as SchedulerWork & { runId?: unknown; attemptId?: unknown };
  for (const v of [wMeta.runId, wMeta.attemptId]) {
    const s = low(clean(v));
    if (s && !out.includes(s)) out.push(s);
  }
  for (const att of w.dispatch?.attempts ?? []) {
    const aMeta = att as { runId?: unknown; attemptId?: unknown; id?: unknown };
    for (const v of [aMeta.runId, aMeta.attemptId, aMeta.id]) {
      const s = low(clean(v));
      if (s && !out.includes(s)) out.push(s);
    }
  }
  return out;
}

/** Build the pure timing, estimate, dependency, finished-today, and gap view for a Timeline. */
export function buildFeatureTimelineTiming(input: FeatureTimelineTimingInput): FeatureTimelineTiming {
  const { status, projectId, pending, views, now } = input;
  const timeline = buildFeatureTimeline({ status, projectId, pending, views, now, history: input.history ?? undefined });
  const todayStartEtMs = startOfTodayEtMs(now);

  const projectWork = (status?.work ?? []).filter(w => sameStr(w.project, projectId));
  const workById = new Map<string, SchedulerWork>(projectWork.map(w => [w.workId, w]));
  const projectPromises = (status?.promises ?? []).filter(p => sameStr(p.project, projectId));
  const promiseById = new Map<string, SchedulerPromise>();
  const promiseByIdRev = new Map<string, SchedulerPromise>();
  const promiseRevisions = new Map<string, Set<number>>();
  const promisesByWorkId = new Map<string, SchedulerPromise[]>();
  for (const p of projectPromises) {
    const pid = low(clean(p.proposalId));
    if (!pid) continue;
    const rev = parseRev(p.revision);
    if (rev !== null) {
      if (!promiseByIdRev.has(`${pid}@${rev}`)) promiseByIdRev.set(`${pid}@${rev}`, p);
      const set = promiseRevisions.get(pid) ?? new Set<number>();
      set.add(rev);
      promiseRevisions.set(pid, set);
    }
    const prev = promiseById.get(pid);
    if (!prev) promiseById.set(pid, p);
    else {
      const prevRev = parseRev(prev.revision);
      if (rev !== null && (prevRev === null || rev > prevRev)) promiseById.set(pid, p);
    }
    for (const wid of p.workIds ?? []) {
      const k = low(clean(wid));
      if (!k) continue;
      const list = promisesByWorkId.get(k) ?? [];
      if (!list.includes(p)) list.push(p);
      promisesByWorkId.set(k, list);
    }
  }
  const hasMultiplePromiseRevs = (pid: string): boolean => (promiseRevisions.get(low(clean(pid)))?.size ?? 0) > 1;
  const isCurrentPromiseRev = (pid: string, rev: number | null): boolean => {
    const id = low(clean(pid));
    const curRev = parseRev(promiseById.get(id)?.revision);
    if (hasMultiplePromiseRevs(id)) return rev !== null && curRev !== null && rev === curRev;
    return rev === null || curRev === null || rev === curRev;
  };
  /** Revision-compatible promises linked to a set of work rows and/or explicit promise ids/groups. */
  const linkedPromisesFor = (works: readonly SchedulerWork[], explicitIds: readonly string[], explicitGroups: readonly string[] = []): SchedulerPromise[] => {
    const out: SchedulerPromise[] = [];
    const add = (p: SchedulerPromise | undefined) => {
      if (p && !out.includes(p)) out.push(p);
    };
    const seenGroupPids = new Set<string>();
    for (const gk of explicitGroups) {
      const at = gk.lastIndexOf("@");
      if (at <= 0) continue;
      const pid = low(gk.slice(0, at));
      const revRaw = gk.slice(at + 1);
      seenGroupPids.add(pid);
      if (/^\d+$/.test(revRaw)) add(promiseByIdRev.get(`${pid}@${revRaw}`));
      else if (!hasMultiplePromiseRevs(pid)) add(promiseById.get(pid));
    }
    for (const pidRaw of explicitIds) {
      const pid = low(clean(pidRaw));
      if (seenGroupPids.has(pid)) continue;
      if (!hasMultiplePromiseRevs(pid)) add(promiseById.get(pid));
    }
    for (const w of works) {
      const wRev = workAuthRevision(w);
      for (const p of promisesByWorkId.get(low(w.workId)) ?? []) {
        const pRev = parseRev(p.revision);
        if (wRev === null || pRev === null || wRev === pRev) add(p);
      }
      const ref = low(clean(w.promiseRef).replace(/^proposal:/i, ""));
      if (ref) {
        const revMatch = wRev !== null ? promiseByIdRev.get(`${ref}@${wRev}`) : undefined;
        if (revMatch) add(revMatch);
        else {
          const cur = promiseById.get(ref);
          const curRev = parseRev(cur?.revision);
          if (cur && (wRev === null || curRev === null || wRev === curRev)) add(cur);
        }
      }
    }
    return out;
  };
  const pendingById = new Map(pending.filter(r => sameStr(r.teamId, projectId)).map(r => [low(r.proposal.id), r]));
  const { rosterById, memberById, agentLastSign } = collectRoster(views, projectId);
  const historyUnits = Array.isArray(input.history?.units) ? input.history.units : [];
  const sampleWindowStartMs = now - HISTORY_SAMPLE_WINDOW_MS;
  const rosterByLowerId = new Map<string, PaseoAgent>();
  for (const [id, agent] of rosterById.entries()) {
    const key = low(id);
    if (!rosterByLowerId.has(key)) rosterByLowerId.set(key, agent);
  }

  type HistTimingMeta = {
    idx: number;
    u: TimelineHistoryUnit;
    sha: string;
    workId: string;
    unit: string;
    agentId: string;
    runId: string;
    attemptId: string;
    promiseId: string;
    rev: number | null;
    feat: string;
    landedAt: number | null;
    builtAt: number | null;
    writerStartAt: number | null;
    kind: string | null;
  };
  const pushIdx = (map: Map<string, HistTimingMeta[]>, key: string, val: HistTimingMeta) => {
    let arr = map.get(key);
    if (!arr) map.set(key, (arr = []));
    arr.push(val);
  };
  const histMeta: HistTimingMeta[] = [];
  const histByUnit = new Map<string, HistTimingMeta[]>();
  const histByWorkId = new Map<string, HistTimingMeta[]>();
  const histByRunId = new Map<string, HistTimingMeta[]>();
  const histByAttemptId = new Map<string, HistTimingMeta[]>();
  const histByAgentId = new Map<string, HistTimingMeta[]>();
  const histByPromiseId = new Map<string, HistTimingMeta[]>();
  const histByFeat = new Map<string, HistTimingMeta[]>();
  const histByShaExact = new Map<string, HistTimingMeta[]>();
  const histBySha7 = new Map<string, HistTimingMeta[]>();
  const histUnlanded: HistTimingMeta[] = [];
  for (let i = 0; i < historyUnits.length; i++) {
    const u = historyUnits[i];
    if (!u) continue;
    const sha = low(clean(u.landedSha));
    const workId = low(clean(u.workId));
    const unit = low(clean(u.unit));
    const agentId = low(clean(u.agentId));
    const runId = low(clean(u.runId));
    const attemptId = low(clean(u.attemptId));
    const promiseId = low(clean(u.promiseId));
    const rev = parseRev(u.revision);
    const feat = normFeature(u.feature);
    const landedAt = validEpochMs(u.landedAt);
    const builtAt = validEpochMs(u.builtAt);
    const writerStartAt = validEpochMs(u.writerStartAt);
    const kind = normalizeKind(u.kind);
    const m: HistTimingMeta = { idx: i, u, sha, workId, unit, agentId, runId, attemptId, promiseId, rev, feat, landedAt, builtAt, writerStartAt, kind };
    histMeta.push(m);
    if (unit) pushIdx(histByUnit, unit, m);
    if (workId) pushIdx(histByWorkId, workId, m);
    if (runId) pushIdx(histByRunId, runId, m);
    if (attemptId) pushIdx(histByAttemptId, attemptId, m);
    if (agentId) pushIdx(histByAgentId, agentId, m);
    if (promiseId) pushIdx(histByPromiseId, promiseId, m);
    if (feat) pushIdx(histByFeat, feat, m);
    if (sha) {
      pushIdx(histByShaExact, sha, m);
      if (isHexSha(sha)) pushIdx(histBySha7, sha.slice(0, 7), m);
    }
    if (landedAt === null) histUnlanded.push(m);
  }

  // Collect unit dependsOn from laneNext (keyed "<project>/<lane>").
  const unitDeps = new Map<string, string[]>();
  const prefix = `${low(projectId)}/`;
  for (const [k, list] of Object.entries(status?.laneNext ?? {})) {
    if (!low(k).startsWith(prefix)) continue;
    for (const u of list ?? []) {
      const ds = depList(u?.dependsOn);
      if (u?.id && ds.length) unitDeps.set(low(u.id), ds);
    }
  }

  // 1. Deduplicate confirmed completions across work, promise, and history using the shared identity rule
  //    (work id, run id, landing SHA, promise id WITH revision; conflicting SHAs or revisions never merge).
  type CompletionRec = {
    seq?: number;
    dead?: boolean;
    key: string;
    source: "work" | "promise" | "history";
    name: string;
    liveWord: FeatureFinishedRow["liveWord"];
    endedAt: number | null;
    endedAtFromHistory?: boolean;
    startedAt: number | null;
    lastSignAt: number | null;
    kind: string | null;
    works: SchedulerWork[];
    promises: SchedulerPromise[];
    unitIds: Set<string>;
    workIds: Set<string>;
    runIds: Set<string>;
    rawUnitIds: Set<string>;
    promiseRevs: Map<string, Set<number | null>>;
    shas: Set<string>;
  };

  const completions: CompletionRec[] = [];
  let nextCompSeq = 0;
  const compByUnitOrWork = new Map<string, Set<CompletionRec>>();
  const compByRun = new Map<string, Set<CompletionRec>>();
  const compByPromise = new Map<string, Set<CompletionRec>>();
  const compByShaExact = new Map<string, Set<CompletionRec>>();
  const compBySha7 = new Map<string, Set<CompletionRec>>();
  const addCompKey = (map: Map<string, Set<CompletionRec>>, key: string, rec: CompletionRec) => {
    if (!key) return;
    let set = map.get(key);
    if (!set) map.set(key, (set = new Set()));
    set.add(rec);
  };
  const indexCompletion = (rec: CompletionRec) => {
    for (const id of rec.workIds) addCompKey(compByUnitOrWork, id, rec);
    for (const id of rec.rawUnitIds) addCompKey(compByUnitOrWork, id, rec);
    for (const id of rec.runIds) addCompKey(compByRun, id, rec);
    for (const pid of rec.promiseRevs.keys()) addCompKey(compByPromise, pid, rec);
    for (const sha of rec.shas) {
      const ls = low(clean(sha));
      if (!ls) continue;
      addCompKey(compByShaExact, ls, rec);
      if (isHexSha(ls)) addCompKey(compBySha7, ls.slice(0, 7), rec);
    }
  };
  const findCandidateMatch = (rec: CompletionRec, skip?: CompletionRec): CompletionRec | undefined => {
    const cands = new Set<CompletionRec>();
    const gather = (set: Set<CompletionRec> | undefined) => {
      if (!set) return;
      for (const c of set) if (!c.dead && c !== skip) cands.add(c);
    };
    for (const id of rec.workIds) gather(compByUnitOrWork.get(id));
    for (const id of rec.rawUnitIds) gather(compByUnitOrWork.get(id));
    for (const id of rec.runIds) gather(compByRun.get(id));
    for (const pid of rec.promiseRevs.keys()) gather(compByPromise.get(pid));
    for (const sha of rec.shas) {
      const ls = low(clean(sha));
      if (!ls) continue;
      gather(compByShaExact.get(ls));
      if (isHexSha(ls)) gather(compBySha7.get(ls.slice(0, 7)));
    }
    if (!cands.size) return undefined;
    // Preserve exact first-match order from completions.find(...)
    let best: CompletionRec | undefined;
    for (const c of cands) {
      if (best && (c.seq ?? 0) >= (best.seq ?? 0)) continue;
      if (sameRecordedIdentity(c, rec)) best = c;
    }
    return best;
  };
  const mergeCompletion = (incoming: CompletionRec) => {
    const match = findCandidateMatch(incoming);
    if (!match) {
      const rec = incoming.source === "history" && incoming.endedAt !== null
        ? { ...incoming, endedAtFromHistory: true, seq: nextCompSeq++ }
        : { ...incoming, seq: nextCompSeq++ };
      completions.push(rec);
      indexCompletion(rec);
      return;
    }
    absorbCompletion(match, incoming);
    indexCompletion(match);
    // The new record can tie two earlier ones together (history knows both the work id and the landing SHA
    // of a promise). Keep folding until no recorded link is left, so one feature never shows twice.
    for (;;) {
      const linked = findCandidateMatch(match, match);
      if (!linked) return;
      linked.dead = true;
      const at = completions.indexOf(linked);
      if (at >= 0) completions.splice(at, 1);
      absorbCompletion(match, linked);
      indexCompletion(match);
    }
  };
  function absorbCompletion(match: CompletionRec, incoming: CompletionRec): void {
    if (match.startedAt === null && incoming.startedAt !== null) match.startedAt = incoming.startedAt;
    if (incoming.source === "history" && incoming.endedAt !== null) {
      if (!match.endedAtFromHistory || match.endedAt === null) {
        const wasLatePromiseStamp = match.source === "promise";
        match.endedAt = incoming.endedAt;
        match.endedAtFromHistory = true;
        if (wasLatePromiseStamp) match.lastSignAt = incoming.lastSignAt ?? incoming.endedAt;
      } else if (incoming.endedAt > match.endedAt) {
        match.endedAt = incoming.endedAt;
      }
    } else if (match.endedAt === null && incoming.endedAt !== null) {
      match.endedAt = incoming.endedAt;
    }
    if (incoming.lastSignAt !== null && (match.lastSignAt === null || incoming.lastSignAt > match.lastSignAt)) {
      match.lastSignAt = incoming.lastSignAt;
    }
    if (match.kind === null && incoming.kind !== null) match.kind = incoming.kind;
    if (!match.name && incoming.name) match.name = incoming.name;
    if (incoming.liveWord === "Live since") match.liveWord = "Live since";
    for (const w of incoming.works) if (!match.works.includes(w)) match.works.push(w);
    for (const p of incoming.promises) if (!match.promises.includes(p)) match.promises.push(p);
    for (const id of incoming.unitIds) match.unitIds.add(id);
    for (const id of incoming.workIds) match.workIds.add(id);
    for (const id of incoming.runIds) match.runIds.add(id);
    for (const id of incoming.rawUnitIds) match.rawUnitIds.add(id);
    mergePromiseRevs(match.promiseRevs, incoming.promiseRevs);
    for (const sha of incoming.shas) match.shas.add(sha);
  }

  for (const w of projectWork) {
    if (!isFinishedWork(w)) continue;
    const pubSha = low(clean(w.publish?.sha));
    const unitIds = new Set<string>();
    const workIds = new Set<string>();
    const runIds = new Set<string>(workRunIds(w));
    const wid = low(clean(w.workId));
    if (wid) { unitIds.add(wid); workIds.add(wid); }
    const shas = new Set<string>();
    if (pubSha) shas.add(pubSha);
    const linked = linkedPromisesFor([w], []);
    const promiseRevs = new Map<string, Set<number | null>>();
    const wRev = workAuthRevision(w);
    const wRef = low(clean(w.promiseRef).replace(/^proposal:/i, ""));
    if (wRef) addPromiseRev(promiseRevs, wRef, wRev);
    for (const p of linked) addPromiseRev(promiseRevs, p.proposalId, parseRev(p.revision));
    const kind = workKind(w) ?? linked.map(p => normalizeKind(p.kind)).find((k): k is string => k !== null) ?? null;
    const liveWord: FeatureFinishedRow["liveWord"] =
      w.publish?.state === "published" || w.retired?.outcome === "merged" ? "Live since" : "Finished";
    mergeCompletion({
      key: `work:${w.workId}`,
      source: "work",
      name: featureName(w.nextAction) || linked.map(p => featureName(p.title)).find(Boolean) || "",
      liveWord,
      endedAt: workEndedAt(w),
      startedAt: workStartedAt(w),
      lastSignAt: workLastSignAt(w),
      kind,
      works: [w],
      promises: linked,
      unitIds,
      workIds,
      runIds,
      rawUnitIds: new Set<string>(),
      promiseRevs,
      shas,
    });
  }

  for (const p of projectPromises) {
    if (p.state !== "landed") continue;
    const unitIds = new Set<string>();
    const workIds = new Set<string>();
    const promiseRevs = new Map<string, Set<number | null>>();
    const pid = low(clean(p.proposalId));
    const pRev = parseRev(p.revision);
    if (pid) {
      unitIds.add(pRev !== null && hasMultiplePromiseRevs(pid) ? `promise:${pid}@${pRev}` : `promise:${pid}`);
      addPromiseRev(promiseRevs, pid, pRev);
    }
    for (const id of p.workIds ?? []) {
      const k = low(clean(id));
      if (k) { unitIds.add(k); workIds.add(k); }
    }
    const shas = new Set<string>();
    const sha = low(clean(p.landedSha));
    if (sha) shas.add(sha);
    const endedAt = parseMs(p.landedAt);
    const pKey = pRev !== null && hasMultiplePromiseRevs(pid) ? `promise:${p.proposalId}@${pRev}` : `promise:${p.proposalId}`;
    mergeCompletion({
      key: pKey,
      source: "promise",
      name: featureName(p.title) || "",
      liveWord: "Live since",
      endedAt,
      startedAt: null,
      lastSignAt: endedAt,
      kind: normalizeKind(p.kind),
      works: [],
      promises: [p],
      unitIds,
      workIds,
      runIds: new Set<string>(),
      rawUnitIds: new Set<string>(),
      promiseRevs,
      shas,
    });
  }

  for (const u of historyUnits) {
    const end = validEpochMs(u?.landedAt);
    if (end === null) continue;
    const unitId = low(clean(u?.unit));
    const uWorkId = low(clean(u?.workId));
    const uRunId = low(clean(u?.runId));
    const uAttemptId = low(clean(u?.attemptId));
    const uPromiseId = low(clean(u?.promiseId));
    const uRev = parseRev(u?.revision);
    const sha = low(clean(u?.landedSha));
    const unitIds = new Set<string>();
    const workIds = new Set<string>();
    const runIds = new Set<string>();
    const rawUnitIds = new Set<string>();
    const promiseRevs = new Map<string, Set<number | null>>();
    if (uWorkId) { unitIds.add(uWorkId); workIds.add(uWorkId); }
    if (uRunId) runIds.add(uRunId);
    if (uAttemptId) runIds.add(uAttemptId);
    if (unitId) { unitIds.add(unitId); if (!uWorkId) rawUnitIds.add(unitId); }
    if (uPromiseId) {
      unitIds.add(uRev !== null && hasMultiplePromiseRevs(uPromiseId) ? `promise:${uPromiseId}@${uRev}` : `promise:${uPromiseId}`);
      addPromiseRev(promiseRevs, uPromiseId, uRev);
    }
    const shas = new Set<string>();
    if (sha) shas.add(sha);
    if (!unitIds.size && !shas.size && !runIds.size) continue;
    const key = uWorkId ? `work:${uWorkId}` : uRunId ? `run:${uRunId}` : unitId ? `unit:${unitId}` : `sha:${sha}`;
    mergeCompletion({
      key,
      source: "history",
      name: featureName(u?.feature) || "",
      liveWord: "Live since",
      endedAt: end,
      startedAt: validEpochMs(u?.writerStartAt),
      lastSignAt: validEpochMs(u?.lastEventAt) ?? end,
      kind: normalizeKind(u?.kind),
      works: [],
      promises: [],
      unitIds,
      workIds,
      runIds,
      rawUnitIds,
      promiseRevs,
      shas,
    });
  }

  const durationsByKind = new Map<string, number[]>();
  const finishedTodayKeys: string[] = [];

  for (const c of completions) {
    const validDuration = c.source === "history"
      ? c.startedAt !== null && c.endedAt !== null && c.endedAt > c.startedAt
      : c.startedAt !== null && c.endedAt !== null && c.endedAt >= c.startedAt;
    if (c.kind && validDuration && c.endedAt! <= now && c.endedAt! >= sampleWindowStartMs) {
      const list = durationsByKind.get(c.kind) ?? [];
      list.push(c.endedAt! - c.startedAt!);
      durationsByKind.set(c.kind, list);
    }
    if (c.endedAt !== null && c.endedAt >= todayStartEtMs && c.endedAt <= now) {
      finishedTodayKeys.push(c.key);
    }
  }

  const samplesByKind: Record<string, { count: number; medianMs: number | null }> = {};
  for (const [k, list] of durationsByKind.entries()) {
    samplesByKind[k] = {
      count: list.length,
      medianMs: list.length >= MIN_ESTIMATE_SAMPLES ? median(list) : null,
    };
  }

  // 2. Collect all rows (shown, quiet, coming, approved, finished) and build alias map for dependency resolution.
  type RawRow = {
    key: string;
    name: string;
    state: "running" | "needs-owner" | "errored" | "idle" | "unknown" | "done" | "planned";
    stopped: boolean;
    kind: string | null;
    startedAt: number | null;
    endedAt: number | null;
    lastSignAt: number | null;
    allCurrentWorkersStalled: boolean;
    rawDeps: string[];
    work?: SchedulerWork;
    works: SchedulerWork[];
    promises: SchedulerPromise[];
    shas: Set<string>;
    agentIds?: string[];
    linkedAgentIds?: string[];
    reason?: string | null;
    reasonCode?: string | null;
    askOpen?: boolean;
    neverStarted?: boolean;
    built?: boolean;
    workLastSignAt?: number | null;
    toolSince?: number | null;
    promiseRevs?: Map<string, Set<number | null>>;
    extraAliases?: string[];
  };

  const rawRows: RawRow[] = [];
  const aliases = new Map<string, string>();
  const registerAlias = (id: string | null | undefined, key: string) => {
    const t = clean(id);
    if (t && !aliases.has(low(t))) aliases.set(low(t), key);
  };
  const registerRowAliases = (r: RawRow) => {
    registerAlias(r.key, r.key);
    for (const extra of r.extraAliases ?? []) registerAlias(extra, r.key);
    for (const w of r.works) {
      registerAlias(w.workId, r.key);
      registerAlias(`work:${w.workId}`, r.key);
    }
    // Stopped rows never claim promise aliases (avoid stealing aliases from live/planned/finished rows).
    if (!r.stopped) {
      for (const p of r.promises) {
        const pid = low(clean(p.proposalId));
        const pRev = parseRev(p.revision);
        if (pRev !== null) {
          registerAlias(`promise:${pid}@${pRev}`, r.key);
          registerAlias(`proposal:${pid}@${pRev}`, r.key);
          registerAlias(`${pid}@${pRev}`, r.key);
        }
        if (isCurrentPromiseRev(pid, pRev)) {
          registerAlias(`promise:${p.proposalId}`, r.key);
          registerAlias(`proposal:${p.proposalId}`, r.key);
          registerAlias(p.proposalId, r.key);
        }
      }
      const parsed = parsePromiseKey(r.key);
      if (parsed) {
        if (parsed.rev !== null) {
          registerAlias(`promise:${parsed.pid}@${parsed.rev}`, r.key);
          registerAlias(`proposal:${parsed.pid}@${parsed.rev}`, r.key);
          registerAlias(`${parsed.pid}@${parsed.rev}`, r.key);
        }
        if (isCurrentPromiseRev(parsed.pid, parsed.rev)) {
          registerAlias(`promise:${parsed.pid}`, r.key);
          registerAlias(`proposal:${parsed.pid}`, r.key);
          registerAlias(parsed.pid, r.key);
        }
      }
    }
    if (r.key.startsWith("unit:")) registerAlias(r.key.slice(5), r.key);
  };

  const allFeatureRows = [...timeline.shown, ...timeline.quiet];
  for (const row of allFeatureRows) {
    const rowWorkIds = row.workIds ?? (row.key.startsWith("work:") ? [row.key.slice(5)] : []);
    const works = rowWorkIds.map(id => workById.get(id)).filter((x): x is SchedulerWork => !!x);
    const w = works[0];
    const parsedKeyPromise = parsePromiseKey(row.key);
    const explicitPromiseIds = [...(row.promiseIds ?? []), ...(parsedKeyPromise && parsedKeyPromise.rev === null ? [parsedKeyPromise.pid] : [])];
    const explicitPromiseGroups = [...(row.promiseGroups ?? []), ...(parsedKeyPromise && parsedKeyPromise.rev !== null ? [`${parsedKeyPromise.pid}@${parsedKeyPromise.rev}`] : [])];
    const promises = row.stopped ? [] : linkedPromisesFor(works, explicitPromiseIds, explicitPromiseGroups);
    const startTimes = works.map(workStartedAt).filter((x): x is number => x !== null);
    const startedAt = startTimes.length ? Math.min(...startTimes) : null;
    const endTimes = works.map(workEndedAt).filter((x): x is number => x !== null);
    const endedAt = endTimes.length ? Math.max(...endTimes) : null;
    const candidates: number[] = [];
    let workLastSign: number | null = null;
    for (const wk of works) {
      const wLast = workLastSignAt(wk);
      if (wLast !== null) {
        candidates.push(wLast);
        workLastSign = workLastSign === null ? wLast : Math.max(workLastSign, wLast);
      }
    }
    const toolSince = row.tool?.since != null && Number.isFinite(row.tool.since) ? row.tool.since : null;
    if (toolSince !== null) candidates.push(toolSince);
    for (const id of row.agentIds) {
      const ts = agentLastSign.get(id);
      if (ts !== undefined) candidates.push(ts);
    }
    const askOpen = row.state === "needs-owner" && row.ask !== null;
    const neverStarted = row.stopped && !askOpen && !hasWorkRunEvidence(works, row.agentIds);
    const currentWorkers = row.agentIds
      .filter(id => {
        const role = badgeRoleOf(memberById.get(id));
        return role === "worker" || role === "reviewer";
      })
      .map(id => rosterById.get(id))
      .filter((a): a is PaseoAgent => isAgentLive(a));
    const allCurrentWorkersStalled = currentWorkers.length > 0 && currentWorkers.every(a => stalledReason(a, now) !== null);
    const lastSignAt = candidates.length ? Math.max(...candidates) : null;
    const rawDeps = [...new Set([
      ...works.flatMap(wk => depList(wk.dependencies)),
      ...promises.flatMap(promiseDeps),
      ...(row.key.startsWith("unit:") ? (unitDeps.get(low(row.key.slice(5))) ?? []) : []),
      ...works.flatMap(wk => unitDeps.get(low(wk.workId)) ?? []),
    ])];
    const shas = new Set<string>();
    for (const wk of works) {
      const sha = low(clean(wk.publish?.sha));
      if (sha) shas.add(sha);
    }
    for (const p of promises) {
      const sha = low(clean(p.landedSha));
      if (sha) shas.add(sha);
    }
    const kind = works.map(workKind).find((k): k is string => k !== null)
      ?? promises.map(p => normalizeKind(p.kind)).find((k): k is string => k !== null)
      ?? null;

    rawRows.push({
      key: row.key,
      name: row.name,
      state: row.state,
      stopped: row.stopped,
      kind,
      startedAt: startedAt ?? row.built?.startedAt ?? null,
      endedAt,
      lastSignAt,
      allCurrentWorkersStalled,
      rawDeps,
      work: w,
      works,
      promises,
      shas,
      agentIds: row.agentIds,
      reason: row.reason,
      reasonCode: row.reasonCode,
      askOpen,
      neverStarted,
      workLastSignAt: row.built ? Math.max(workLastSign ?? 0, row.built.lastAt) : workLastSign,
      toolSince,
      built: !!row.built,
    });
  }

  for (const c of [...timeline.coming, ...timeline.approved]) {
    let w: SchedulerWork | undefined;
    let works: SchedulerWork[] = [];
    let promises: SchedulerPromise[] = [];
    let kind: string | null = null;
    let rawDeps: string[] = [];
    const extraAliases: string[] = [];
    if (c.source === "work") {
      const id = c.key.startsWith("work:") ? c.key.slice(5) : c.key;
      w = workById.get(id);
      if (w) {
        works = [w];
        promises = linkedPromisesFor([w], []);
      }
      kind = workKind(w) ?? promises.map(p => normalizeKind(p.kind)).find((k): k is string => k !== null) ?? null;
      rawDeps = [...new Set([
        ...depList(w?.dependencies),
        ...promises.flatMap(promiseDeps),
        ...(unitDeps.get(low(id)) ?? []),
      ])];
    } else if (c.source === "promise") {
      const id = c.key.replace(/^work:/, "").replace(/^promise:/, "");
      const p = promiseById.get(low(id));
      if (p) promises = [p];
      kind = normalizeKind(p?.kind);
      rawDeps = p ? promiseDeps(p) : [];
    } else if (c.source === "proposal") {
      const parts = c.key.split(":");
      const propId = parts.length >= 4 ? parts.slice(3).join(":") : parts.slice(2).join(":");
      const pendingRow = pendingById.get(low(propId));
      const prop = pendingRow?.proposal;
      kind = normalizeKind(prop?.promise?.kind);
      rawDeps = depList(prop?.promise?.dependencies ?? prop?.promise?.dependsOn ?? prop?.dependsOn);
      extraAliases.push(`proposal:${propId}`, propId);
    } else if (c.source === "laneNext") {
      const unitId = c.key.split(":").slice(2).join(":");
      rawDeps = unitDeps.get(low(unitId)) ?? [];
      extraAliases.push(unitId, `unit:${unitId}`);
    }
    rawRows.push({
      key: c.key,
      name: c.name,
      state: "planned",
      stopped: false,
      kind,
      startedAt: workStartedAt(w),
      endedAt: null,
      lastSignAt: workLastSignAt(w),
      allCurrentWorkersStalled: false,
      rawDeps,
      work: w,
      works,
      promises,
      shas: new Set(),
      extraAliases,
    });
  }

  /** Live by the item's own record, its landed promise, or a landing history ties to this very item with nothing built after it. */
  const isLiveWork = (w: SchedulerWork): boolean => {
    if (w.publish?.state === "published" || w.retired?.outcome === "merged") return true;
    if (linkedPromisesFor([w], []).some(p => p.state === "landed")) return true;
    const extraW = w as { landedSha?: string; landing?: { sha?: string } };
    const shas = [w.publish?.sha, extraW.landedSha, extraW.landing?.sha].map(v => low(clean(v))).filter(Boolean);
    const id = low(clean(w.workId)), runs = new Set(workRunIds(w));
    const cands = new Set<HistTimingMeta>();
    for (const m of histByWorkId.get(id) ?? []) cands.add(m);
    for (const m of histByUnit.get(id) ?? []) if (!m.workId) cands.add(m);
    for (const r of runs) {
      for (const m of histByRunId.get(r) ?? []) if (!m.workId) cands.add(m);
      for (const m of histByAttemptId.get(r) ?? []) if (!m.workId) cands.add(m);
    }
    for (const sha of shas) {
      for (const m of histByShaExact.get(sha) ?? []) if (!m.workId) cands.add(m);
      if (isHexSha(sha)) {
        for (const m of histBySha7.get(sha.slice(0, 7)) ?? []) {
          if (!m.workId && m.sha && shasMatch(sha, m.sha)) cands.add(m);
        }
      }
    }
    let landedAt = 0;
    let builtAt = 0;
    for (const m of cands) {
      if (m.landedAt !== null && m.landedAt > landedAt) landedAt = m.landedAt;
      if (m.builtAt !== null && m.builtAt > builtAt) builtAt = m.builtAt;
    }
    return landedAt > 0 && landedAt >= builtAt;
  };
  const partsOf = (works: readonly SchedulerWork[], promised: boolean, liveWord: FeatureFinishedRow["liveWord"], landedUnits: readonly string[]): Pick<FeatureFinishedRow, "parts"> => {
    const parts = works.map(w => ({ workId: w.workId, live: landedUnits.includes(low(w.workId)) || isLiveWork(w) }));
    return (promised && parts.length > 1) || parts.some(p => p.live !== (liveWord === "Live since")) ? { parts } : {};
  };
  const completionWorkOf = (works: readonly SchedulerWork[], unitIds: Iterable<string>): Pick<FeatureFinishedRow, "completionWorkId"> => {
    if (works.length !== 1 || !works[0].workId) return {};
    const workId = low(works[0].workId);
    for (const id of unitIds) {
      if (low(id) !== workId) return {};
    }
    return { completionWorkId: works[0].workId };
  };

  const finishedRows: FeatureFinishedRow[] = [];
  // One landing is one finished row. Rows are matched by landing SHA, or by unit when either side has no SHA; the row that covers more stays.
  const landedRows = (timeline.landed ?? []).filter((l, i, all) => !all.some((o, j) => j !== i
    && l.units.every(u => o.units.includes(u)) && (o.units.length > l.units.length || j < i)));
  const absorbedBy = new Map<LandedRow, CompletionRec[]>();
  const nameFromLanded = new Map<CompletionRec, LandedRow[]>();
  for (const c of completions) {
    if (c.source === "history") continue;
    const cUnits = [...new Set([...c.unitIds, ...c.rawUnitIds, ...c.workIds])].filter(id => !id.startsWith("promise:"));
    for (const l of landedRows) {
      const lShas = new Set(l.shas);
      const bySha = lShas.size > 0 && c.shas.size > 0;
      const cCovers = bySha && !l.shasPartial ? l.shas.every(sha => shaSetHas(c.shas, sha)) : l.units.every(u => cUnits.includes(u));
      const lCovers = c.key === l.row.key || (bySha && [...c.shas].every(sha => shaSetHas(lShas, sha))) || ((!bySha || l.shasPartial) && cUnits.length > 0 && cUnits.every(u => l.units.includes(u)));
      if (c.key !== l.row.key && cCovers) nameFromLanded.set(c, [...(nameFromLanded.get(c) ?? []), l]);
      else if (lCovers) absorbedBy.set(l, [...(absorbedBy.get(l) ?? []), c]);
    }
  }
  const coveredLanded = new Set([...nameFromLanded.values()].flat());
  const coveredCompletions = new Set([...absorbedBy].flatMap(([l, cs]) => (coveredLanded.has(l) ? [] : cs)));
  for (const l of landedRows) {
    if (coveredLanded.has(l)) continue;
    const { row, landedAt, shas } = l;
    const own = absorbedBy.get(l) ?? [];
    const works = [...new Set([...(row.workIds ?? []).map(id => workById.get(id)).filter((x): x is SchedulerWork => !!x), ...own.flatMap(c => c.works)])];
    finishedRows.push({
      key: row.key, name: row.name, endedAt: landedAt, liveWord: "Live since",
      ...partsOf(works, own.some(c => c.promises.length > 0), "Live since", l.units),
      ...completionWorkOf(works, [...l.units, ...own.flatMap(c => [...c.workIds, ...c.rawUnitIds])]),
    });
    rawRows.push({
      key: row.key, name: row.name, state: "done", stopped: false,
      kind: works.map(workKind).find((k): k is string => k !== null) ?? null,
      startedAt: null, endedAt: landedAt, lastSignAt: landedAt, allCurrentWorkersStalled: false,
      rawDeps: [...new Set(works.flatMap(wk => depList(wk.dependencies)))],
      work: works[0], works, promises: [...new Set(own.flatMap(c => c.promises))], shas: new Set([...shas, ...own.flatMap(c => [...c.shas])]),
      extraAliases: own.map(c => c.key),
    });
  }
  for (const c of completions) {
    if (c.source === "history") continue;
    if (coveredCompletions.has(c) || rawRows.some(r => r.key === c.key)) continue;
    const joined = nameFromLanded.get(c) ?? [];
    const name = c.name || joined[0]?.row.name || "";
    const rawDeps = [...new Set([
      ...c.works.flatMap(wk => depList(wk.dependencies)),
      ...c.promises.flatMap(promiseDeps),
    ])];
    if (name) {
      const units = joined.flatMap(l => l.units);
      finishedRows.push({
        key: c.key, name, endedAt: c.endedAt, liveWord: c.liveWord,
        ...partsOf(c.works, c.promises.length > 0, c.liveWord, units),
        ...completionWorkOf(c.works, [...units, ...c.workIds, ...c.rawUnitIds]),
      });
    }
    rawRows.push({
      key: c.key,
      name: name || c.key,
      state: "done",
      stopped: false,
      kind: c.kind,
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      lastSignAt: c.lastSignAt,
      allCurrentWorkersStalled: false,
      rawDeps,
      work: c.works[0],
      works: c.works,
      promises: c.promises,
      shas: c.shas,
      promiseRevs: c.promiseRevs,
      extraAliases: joined.map(l => l.row.key),
    });
  }

  // Today's landings known only from history: one row per feature, so the features behind "finished today" can be seen.
  // Landings of the same unit or the same feature name join (the newest name wins). A feature still on the page, or already in the
  // finished list, does not get a second row. A feature with a unit that has not landed is not finished: the plain feed keeps it open (partlyLanded).
  const team = input.views.find(v => sameStr(v.team.id, input.projectId))?.team;
  const taken = new Set([input.projectId, clean(team?.name), ...[...timeline.shown, ...timeline.quiet, ...finishedRows].map(x => x.name),
    ...[...timeline.shown, ...timeline.quiet].filter(x => x.key.startsWith("feat:")).map(x => x.key.slice(5))].map(titleKey));
  const landedToday = completions.filter(c => c.source === "history" && c.name && c.endedAt !== null && c.endedAt >= todayStartEtMs && c.endedAt <= now)
    .sort((a, b) => b.endedAt! - a.endedAt!);
  const landedTodayRows: FeatureFinishedRow[] = [];
  const landedFeatures: { names: Set<string>; units: Set<string>; recs: CompletionRec[] }[] = [];
  for (const c of landedToday) {
    const hits = landedFeatures.filter(g => g.names.has(titleKey(c.name)) || [...c.rawUnitIds, ...c.workIds].some(id => g.units.has(id)));
    const group = hits[0] ?? { names: new Set<string>(), units: new Set<string>(), recs: [] };
    if (!hits.length) landedFeatures.push(group);
    for (const other of hits.slice(1)) {
      other.names.forEach(n => group.names.add(n)); other.units.forEach(u => group.units.add(u)); group.recs.push(...other.recs);
      landedFeatures.splice(landedFeatures.indexOf(other), 1);
    }
    group.names.add(titleKey(c.name));
    for (const id of [...c.rawUnitIds, ...c.workIds]) group.units.add(id);
    group.recs.push(c);
  }
  const partlyLanded = new Set(timeline.partlyLanded ?? []);
  const landedUnits = new Set((timeline.landed ?? []).flatMap(l => l.units));
  for (const g of landedFeatures) {
    if ([...g.units].some(id => landedUnits.has(id))) continue;
    if ([...g.names].some(n => taken.has(n) || partlyLanded.has(n))) continue;
    const newest = g.recs.reduce((a, b) => (b.endedAt! > a.endedAt! ? b : a));
    const starts = g.recs.map(c => c.startedAt).filter((v): v is number => v !== null);
    const signs = g.recs.map(c => c.lastSignAt).filter((v): v is number => v !== null);
    const promiseRevs = new Map<string, Set<number | null>>();
    for (const c of g.recs) mergePromiseRevs(promiseRevs, c.promiseRevs);
    landedTodayRows.push({ key: newest.key, name: newest.name, endedAt: newest.endedAt, liveWord: newest.liveWord });
    rawRows.push({
      key: newest.key, name: newest.name, state: "done", stopped: false, kind: newest.kind,
      startedAt: starts.length ? Math.min(...starts) : null,
      endedAt: newest.endedAt,
      lastSignAt: signs.length ? Math.max(...signs) : null,
      allCurrentWorkersStalled: false, rawDeps: [], work: undefined, works: [], promises: [],
      shas: new Set(g.recs.flatMap(c => [...c.shas])), promiseRevs,
    });
  }

  // Register aliases in priority order: live non-stopped -> planned -> done -> stopped last.
  const aliasOrder = (r: RawRow) => {
    if (r.stopped) return 3;
    if (r.state === "done") return 2;
    if (r.state === "planned") return 1;
    return 0;
  };
  for (const r of [...rawRows].sort((a, b) => aliasOrder(a) - aliasOrder(b))) {
    registerRowAliases(r);
  }

  // 2b. Match history and worker createdAt only by recorded identity:
  //     - Done rows: matching SHA or exact work id (never conflicting SHA/revision).
  //     - Non-done, non-planned, non-stopped rows:
  //       * Recorded dispatch/checkpoint/publish startedAt always wins when already set.
  //       * Never inherit from a prior landing, another feature, or a reused worktree (H6).
  //       * When startedAt is still unknown, use the earliest recorded createdAt among workers
  //         (builders and reviewers alike, including idle/finished/archived; never leads/buddies)
  //         recorded on the row by same normalized feature label or run id, strictly after any
  //         earlier finished landing with that same feature label.
  const lastLandingAtByFeature = new Map<string, number>();
  const recordFeatureLanding = (rawFeat: unknown, landedAt: number | null) => {
    const feat = normFeature(rawFeat);
    if (!feat || landedAt === null || landedAt > now) return;
    const prev = lastLandingAtByFeature.get(feat);
    if (prev === undefined || landedAt > prev) lastLandingAtByFeature.set(feat, landedAt);
  };
  for (const u of historyUnits) {
    recordFeatureLanding(u?.feature, validEpochMs(u?.landedAt));
  }
  const rosterWorkers: { id: string; agent: PaseoAgent; createdAt: number | null; feat: string; workId: string; runId: string; attemptId: string }[] = [];
  for (const [id, agent] of rosterById.entries()) {
    if (!isWorkerMember(memberById.get(id))) continue;
    const lbl = agentLabels(agent);
    rosterWorkers.push({
      id,
      agent,
      createdAt: parseMs(agent.createdAt),
      feat: normFeature(lbl.feature),
      workId: low(clean(lbl["vs.work-id"])),
      runId: low(clean(lbl["vs.controller-run"])),
      attemptId: low(clean(lbl["vs.scheduler-attempt"])),
    });
  }
  for (const c of completions) {
    if (c.endedAt === null || c.endedAt > now) continue;
    const finishedWorkIds = new Set(c.works.map(wk => low(clean(wk.workId))).filter(Boolean));
    for (const wk of c.works) {
      for (const att of wk.dispatch?.attempts ?? []) {
        const aid = clean(att?.agentId);
        if (aid) recordFeatureLanding(agentLabels(rosterById.get(aid)).feature, c.endedAt);
      }
    }
    for (const rw of rosterWorkers) {
      if (rw.workId && finishedWorkIds.has(rw.workId)) recordFeatureLanding(rw.feat, c.endedAt);
    }
    for (const uid of c.unitIds) {
      for (const m of histByWorkId.get(uid) ?? []) recordFeatureLanding(m.u.feature, c.endedAt);
      for (const m of histByUnit.get(uid) ?? []) recordFeatureLanding(m.u.feature, c.endedAt);
    }
    for (const sha of c.shas) {
      const ls = low(clean(sha));
      if (!ls) continue;
      for (const m of histByShaExact.get(ls) ?? []) recordFeatureLanding(m.u.feature, c.endedAt);
      if (isHexSha(ls)) {
        for (const m of histBySha7.get(ls.slice(0, 7)) ?? []) {
          if (m.sha && shasMatch(ls, m.sha)) recordFeatureLanding(m.u.feature, c.endedAt);
        }
      }
    }
  }

  for (const r of rawRows) {
    const rowWorkIds = new Set(r.works.map(wk => low(clean(wk.workId))).filter(Boolean));
    const rowAgentIds = new Set((r.agentIds ?? []).map(low));
    const rowWorkerAgentIds = new Set((r.agentIds ?? []).filter(id => isWorkerMember(memberById.get(id))).map(low));
    const rowWorkRunIds = new Set(r.works.flatMap(workRunIds));
    const rowRunIds = new Set(rowWorkRunIds);
    const rowControllerRunIds = new Set<string>();
    for (const wk of r.works) {
      const rId = low(clean((wk as SchedulerWork & { runId?: unknown }).runId));
      if (rId) rowControllerRunIds.add(rId);
    }
    const rowFeatures = new Set<string>();
    if (r.key.startsWith("feat:")) {
      const f = normFeature(r.key.slice(5));
      if (f) rowFeatures.add(f);
    }
    for (const id of r.agentIds ?? []) {
      if (!isWorkerMember(memberById.get(id))) continue;
      const lbl = agentLabels(rosterById.get(id));
      const wRun = low(clean(lbl["vs.controller-run"]));
      if (wRun) {
        rowRunIds.add(wRun);
        rowControllerRunIds.add(wRun);
      }
      const wWork = low(clean(lbl["vs.work-id"]));
      const isWorkLinked = (wWork && rowWorkIds.has(wWork))
        || r.works.some(wk => (wk.dispatch?.attempts ?? []).some(att => sameStr(att?.agentId, id)));
      if (isWorkLinked) {
        const f = normFeature(lbl.feature);
        if (f) rowFeatures.add(f);
      }
    }
    const rowPromiseRevs = new Map<string, number | null>();
    const rowPromiseRevMap = new Map<string, Set<number | null>>();
    if (r.promiseRevs) mergePromiseRevs(rowPromiseRevMap, r.promiseRevs);
    for (const p of r.promises) {
      const pid = low(clean(p.proposalId));
      const pRev = parseRev(p.revision);
      rowPromiseRevs.set(pid, pRev);
      addPromiseRev(rowPromiseRevMap, pid, pRev);
    }
    for (const wk of r.works) {
      const wRef = low(clean(wk.promiseRef).replace(/^proposal:/i, ""));
      if (wRef) addPromiseRev(rowPromiseRevMap, wRef, workAuthRevision(wk));
    }
    // Recorded link filter for mascots/providers/activity:
    // workers and reviewers stay on their grouped row; leads and buddies only appear with an explicit
    // recorded link (dispatch attempt, vs.work-id, vs.controller-run, or matching normalized feature label).
    if (r.agentIds) {
      r.linkedAgentIds = r.agentIds.filter(id => {
        const m = memberById.get(id);
        if (isWorkerMember(m)) return true;
        if (!m) return false;
        const lbl = agentLabels(m.agent);
        if (r.works.some(wk => (wk.dispatch?.attempts ?? []).some(att => sameStr(att?.agentId, id)))) return true;
        const lWork = low(clean(lbl["vs.work-id"]));
        if (lWork && rowWorkIds.has(lWork)) return true;
        const lRun = low(clean(lbl["vs.controller-run"]));
        if (lRun && rowControllerRunIds.has(lRun)) return true;
        const lFeat = normFeature(lbl.feature);
        if (lFeat && rowFeatures.has(lFeat)) return true;
        return false;
      });
      const signCandidates: number[] = [];
      if (r.workLastSignAt !== null && r.workLastSignAt !== undefined) signCandidates.push(r.workLastSignAt);
      if (r.toolSince !== null && r.toolSince !== undefined) signCandidates.push(r.toolSince);
      for (const id of r.linkedAgentIds) {
        const ts = agentLastSign.get(id);
        if (ts !== undefined) signCandidates.push(ts);
      }
      r.lastSignAt = signCandidates.length ? Math.max(...signCandidates) : null;
    }
    const featureLandingFloor = (feat: string): number | null => {
      let floor: number | null = null;
      const consider = (f: string) => {
        const t = lastLandingAtByFeature.get(f);
        if (t !== undefined && (floor === null || t > floor)) floor = t;
      };
      if (feat) consider(feat);
      for (const rf of rowFeatures) consider(rf);
      return floor;
    };

    const matchedMeta: HistTimingMeta[] = [];
    if (histMeta.length > 0) {
      const cands = new Set<HistTimingMeta>();
      const addAll = (list: HistTimingMeta[] | undefined) => {
        if (!list) return;
        for (const m of list) cands.add(m);
      };
      if (r.state === "done") {
        for (const wid of rowWorkIds) {
          addAll(histByWorkId.get(wid));
          addAll(histByUnit.get(wid));
        }
        for (const sha of r.shas) {
          const ls = low(clean(sha));
          if (!ls) continue;
          addAll(histByShaExact.get(ls));
          if (isHexSha(ls)) addAll(histBySha7.get(ls.slice(0, 7)));
        }
      } else if (r.state !== "planned" && !r.stopped) {
        for (const aid of rowAgentIds) addAll(histByAgentId.get(aid));
        for (const rid of rowRunIds) addAll(histByRunId.get(rid));
        for (const att of rowWorkRunIds) addAll(histByAttemptId.get(att));
        for (const wid of rowWorkIds) addAll(histByWorkId.get(wid));
        for (const pid of rowPromiseRevs.keys()) addAll(histByPromiseId.get(pid));
        for (const feat of rowFeatures) addAll(histByFeat.get(feat));
      }
      for (const m of cands) {
        if (r.state === "done") {
          if (m.sha && r.shas.size > 0 && !shaSetHas(r.shas, m.sha)) continue;
          if (m.promiseId) {
            const pRevs = rowPromiseRevMap.get(m.promiseId);
            if (pRevs && m.rev !== null) {
              let hasConflict = false;
              let hasKnown = false;
              let hasMatch = false;
              for (const pr of pRevs) {
                if (pr === null) continue;
                hasKnown = true;
                if (pr === m.rev) { hasMatch = true; break; }
              }
              if (hasKnown && !hasMatch) hasConflict = true;
              if (hasConflict) continue;
            }
          }
          if (m.sha && shaSetHas(r.shas, m.sha)) { matchedMeta.push(m); continue; }
          const idMatch = (m.workId && rowWorkIds.has(m.workId)) || (!m.workId && m.unit && rowWorkIds.has(m.unit));
          if (!idMatch) continue;
          if (m.rev !== null) {
            const matchedWork = r.works.find(wk => low(wk.workId) === (m.workId || m.unit));
            const wRev = workAuthRevision(matchedWork);
            if (wRev !== null && wRev !== m.rev) continue;
          }
          matchedMeta.push(m);
          continue;
        }
        // Non-done row: never inherit from a prior landing.
        if (m.landedAt !== null) continue;
        // Reject conflicting recorded work/run/attempt/revision identities.
        if (m.workId && rowWorkIds.size > 0 && !rowWorkIds.has(m.workId)) continue;
        if (m.runId && rowControllerRunIds.size > 0 && !rowControllerRunIds.has(m.runId)) continue;
        if (m.attemptId && rowWorkRunIds.size > 0 && !rowWorkRunIds.has(m.attemptId)) continue;
        if (m.promiseId) {
          const pRevs = rowPromiseRevMap.get(m.promiseId);
          if (pRevs && m.rev !== null) {
            let hasKnown = false;
            let hasMatch = false;
            for (const pr of pRevs) {
              if (pr === null) continue;
              hasKnown = true;
              if (pr === m.rev) { hasMatch = true; break; }
            }
            if (hasKnown && !hasMatch) continue;
          }
        }
        // Require explicit attempt / run / agent / work / revision / feature link.
        if (m.agentId && rowAgentIds.has(m.agentId)) { matchedMeta.push(m); continue; }
        if ((m.runId && rowRunIds.has(m.runId)) || (m.attemptId && rowWorkRunIds.has(m.attemptId))) { matchedMeta.push(m); continue; }
        if (m.workId && rowWorkIds.has(m.workId)) {
          const matchedWork = r.works.find(wk => low(wk.workId) === m.workId);
          const wRev = workAuthRevision(matchedWork);
          if (m.rev === null || wRev === null || m.rev === wRev) { matchedMeta.push(m); continue; }
        }
        if (m.promiseId && m.rev !== null && rowPromiseRevs.has(m.promiseId)) {
          const pRev = rowPromiseRevs.get(m.promiseId);
          if (pRev !== null && pRev === m.rev) { matchedMeta.push(m); continue; }
        }
        if (m.feat && rowFeatures.has(m.feat)) { matchedMeta.push(m); continue; }
      }
      if (matchedMeta.length > 1) matchedMeta.sort((a, b) => a.idx - b.idx);
    }
    const matched = matchedMeta.map(m => m.u);

    if (r.startedAt === null) {
      const startCandidates: number[] = [];
      for (const m of matchedMeta) {
        const x = m.writerStartAt;
        if (x === null) continue;
        if (r.state === "done") {
          startCandidates.push(x);
          continue;
        }
        if (x > now) continue;
        const uAgentCreatedAt = m.agentId ? parseMs(rosterByLowerId.get(m.agentId)?.createdAt) : null;
        if (uAgentCreatedAt !== null && x < uAgentCreatedAt) continue;
        const landingFloor = featureLandingFloor(m.feat);
        if (landingFloor !== null && x <= landingFloor) continue;
        // Require a worker agent (not lead/buddy) when matched solely by uAgentId.
        const nonAgentMatch = !!(
          (m.runId && rowRunIds.has(m.runId))
          || (m.attemptId && rowWorkRunIds.has(m.attemptId))
          || (m.workId && rowWorkIds.has(m.workId))
          || (m.promiseId && m.rev !== null && rowPromiseRevs.has(m.promiseId))
          || (m.feat && rowFeatures.has(m.feat))
        );
        if (!nonAgentMatch && m.agentId && !rowWorkerAgentIds.has(m.agentId)) continue;
        startCandidates.push(x);
      }

      if (r.state !== "done" && r.state !== "planned" && !r.stopped) {
        for (const rw of rosterWorkers) {
          if (rw.createdAt === null || rw.createdAt > now) continue;
          const byFeature = !!rw.feat && rowFeatures.has(rw.feat);
          const byRun = !!rw.runId && rowRunIds.has(rw.runId);
          const byAttempt = !!rw.attemptId && rowWorkRunIds.has(rw.attemptId);
          if (!byFeature && !byRun && !byAttempt) continue;
          if (rw.workId && rowWorkIds.size > 0 && !rowWorkIds.has(rw.workId)) continue;
          if (rw.runId && rowControllerRunIds.size > 0 && !rowControllerRunIds.has(rw.runId)) continue;
          if (rw.attemptId && rowWorkRunIds.size > 0 && !rowWorkRunIds.has(rw.attemptId)) continue;
          const landingFloor = featureLandingFloor(rw.feat);
          if (landingFloor !== null && rw.createdAt <= landingFloor) continue;
          startCandidates.push(rw.createdAt);
        }
      }

      if (startCandidates.length) r.startedAt = Math.min(...startCandidates);
    }

    if (matched.length) {
      if (r.state === "done" && r.endedAt === null) {
        const landedTimes = matched.map(u => validEpochMs(u.landedAt));
        if (landedTimes.every((t): t is number => t !== null)) {
          r.endedAt = Math.max(...landedTimes);
        }
      }

      if (r.kind === null) {
        const kinds = [...new Set(matched.map(u => normalizeKind(u.kind)).filter((k): k is string => k !== null))];
        if (kinds.length === 1) r.kind = kinds[0];
      }
    }
  }

  // For unstarted planned laneNext units with no timestamps, allow metadata-only kind lookup by exact unit id (never timestamps).
  if (histMeta.length > 0) {
    for (const r of rawRows) {
      if (r.state !== "planned" || r.kind !== null || !r.key.startsWith("next:")) continue;
      const unitId = low(clean(r.key.split(":").slice(2).join(":")));
      if (!unitId) continue;
      const metaMatches = (histByUnit.get(unitId) ?? []).filter(m =>
        m.writerStartAt === null && m.landedAt === null,
      );
      if (!metaMatches.length) continue;
      const kinds = [...new Set(metaMatches.map(m => m.kind).filter((k): k is string => k !== null))];
      if (kinds.length === 1) r.kind = kinds[0];
    }
  }

  // 3. Resolve dependsOn & holdsUp (drop missing targets, self-links, duplicates).
  const rowMap = new Map<string, RawRow>(rawRows.map(r => [r.key, r]));
  const dependsOnMap = new Map<string, string[]>();
  const holdsUpMap = new Map<string, string[]>();
  for (const r of rawRows) {
    dependsOnMap.set(r.key, []);
    holdsUpMap.set(r.key, []);
  }
  for (const r of rawRows) {
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const rawId of r.rawDeps) {
      const target = aliases.get(low(rawId));
      if (!target || target === r.key || !rowMap.has(target) || seen.has(target)) continue;
      seen.add(target);
      resolved.push(target);
      holdsUpMap.get(target)!.push(r.key);
    }
    dependsOnMap.set(r.key, resolved);
  }

  // 4. Compute estimates: rows in a dependency cycle or waiting on an unestimated dependency get no guess.
  const canReach = (from: string, target: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === target) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const nxt of dependsOnMap.get(cur) ?? []) stack.push(nxt);
    }
    return false;
  };
  const inCycle = new Set<string>();
  for (const r of rawRows) {
    if ((dependsOnMap.get(r.key) ?? []).some(dep => canReach(dep, r.key))) {
      inCycle.add(r.key);
    }
  }
  const estimateMemo = new Map<string, FeatureEstimate>();
  const visiting = new Set<string>();

  const computeEstimate = (key: string): FeatureEstimate => {
    const cached = estimateMemo.get(key);
    if (cached) return cached;
    const r = rowMap.get(key)!;
    const sampleInfo = r.kind ? samplesByKind[r.kind] : undefined;
    const samples = r.kind ? (durationsByKind.get(r.kind)?.length ?? 0) : 0;
    const medianMs = sampleInfo?.medianMs ?? null;

    if (r.state === "done") {
      const res: FeatureEstimate = { bucket: null, samples, medianMs, projectedEndMs: r.endedAt, placedAfterMs: null, label: "" };
      estimateMemo.set(key, res);
      return res;
    }

    if (medianMs === null || inCycle.has(key) || r.built) {
      const res: FeatureEstimate = { bucket: null, samples, medianMs, projectedEndMs: null, placedAfterMs: null, label: NO_GUESS_LABEL };
      estimateMemo.set(key, res);
      return res;
    }

    if (r.startedAt !== null) {
      const elapsedMs = Math.max(0, now - r.startedAt);
      const remainingMs = medianMs - elapsedMs;
      const { bucket, projectedEndMs } = classifyEstimateBucket({ now, remainingMs, samples, anchorMs: now });
      const res: FeatureEstimate = { bucket, samples, medianMs, projectedEndMs, placedAfterMs: null, label: bucket ?? NO_GUESS_LABEL };
      estimateMemo.set(key, res);
      return res;
    }

    // Planned / unstarted row: use full median, placed after resolved dependencies.
    // If any dependency has no known end or estimate, this row gets no guess.
    let anchorMs = now;
    let placedAfterMs: number | null = null;
    let blockedWithoutEta = false;
    if (visiting.has(key)) {
      return { bucket: null, samples, medianMs, projectedEndMs: null, placedAfterMs: null, label: NO_GUESS_LABEL };
    }
    visiting.add(key);
    for (const depKey of dependsOnMap.get(key) ?? []) {
      const depRow = rowMap.get(depKey);
      if (!depRow) {
        blockedWithoutEta = true;
        break;
      }
      const depEnd = depRow.state === "done"
        ? depRow.endedAt
        : computeEstimate(depKey).projectedEndMs;
      if (depEnd === null) {
        blockedWithoutEta = true;
        break;
      }
      if (depEnd > anchorMs) {
        anchorMs = depEnd;
        placedAfterMs = depEnd;
      }
    }
    visiting.delete(key);

    if (blockedWithoutEta) {
      const res: FeatureEstimate = { bucket: null, samples, medianMs, projectedEndMs: null, placedAfterMs: null, label: NO_GUESS_LABEL };
      estimateMemo.set(key, res);
      return res;
    }

    const { bucket, projectedEndMs } = classifyEstimateBucket({ now, remainingMs: medianMs, samples, anchorMs });
    const res: FeatureEstimate = { bucket, samples, medianMs, projectedEndMs, placedAfterMs, label: bucket ?? NO_GUESS_LABEL };
    estimateMemo.set(key, res);
    return res;
  };

  const rows: Record<string, FeatureRowTiming> = {};
  for (const r of rawRows) {
    const neverStarted = r.neverStarted === true;
    const askOpen = r.askOpen === true;
    const isFrozen = !neverStarted && !askOpen && (r.state === "errored" || r.allCurrentWorkersStalled);
    const frozenMs = isFrozen && r.lastSignAt !== null ? Math.max(0, now - r.lastSignAt) : null;
    const agentIds = r.linkedAgentIds ?? r.agentIds ?? [];
    const agentBadges: FeatureAgentBadge[] = agentIds.map(id => {
      const m = memberById.get(id);
      const a = rosterById.get(id);
      const frozen = a ? (a.status === "error" || stalledReason(a, now) !== null) : r.state === "errored";
      return { id, role: badgeRoleOf(m), frozen };
    });
    const workerBadges = agentBadges.filter(b => b.role === "worker" || b.role === "reviewer");
    const workState = low(clean(r.work?.state));
    const isChecking =
      workState === "review" ||
      workState === "in-review" ||
      workState === "evidence-ready" ||
      (workerBadges.length > 0 && workerBadges.every(b => b.role === "reviewer"));
    const plainReason = (r.reason || r.reasonCode)
      ? plainOwnerReason(r.reason, r.reasonCode, { askOpen })
      : undefined;
    rows[r.key] = {
      key: r.key,
      kind: r.kind,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      lastSignAt: r.lastSignAt,
      frozenMs,
      providers: recordedProviders(agentIds, rosterById, r.work),
      isChecking,
      agentBadges,
      estimate: computeEstimate(r.key),
      dependsOn: dependsOnMap.get(r.key) ?? [],
      holdsUp: holdsUpMap.get(r.key) ?? [],
      ...(neverStarted ? { neverStarted: true } : {}),
      ...(askOpen ? { askOpen: true } : {}),
      ...(plainReason ? { plainReason } : {}),
    };
  }

  // 5. Real "what looks missing" gaps (plan row 12 only). Report no gaps while status is unknown.
  const gaps: TimelineGap[] = [];
  if (timeline.known) {
    const activeRows = rawRows.filter(r => r.state !== "done");
    const activeKeys = new Set(activeRows.map(r => r.key));
    const activeWorkIds = new Set(activeRows.flatMap(r => r.works.map(wk => low(wk.workId))));

    for (const hit of input.hits ?? []) {
      if (!hit?.id) continue;
      const linkedByKey = !!hit.featureKey && activeKeys.has(hit.featureKey);
      const linkedByWork = !!hit.workId && activeWorkIds.has(low(hit.workId));
      if (!linkedByKey && !linkedByWork) {
        gaps.push({
          key: `gap:hit:${hit.id}`,
          kind: "unassigned-hit",
          title: hit.title,
          description: "Open hit is not linked to any active or planned feature.",
          actionLabel: "Plan it",
          refId: hit.id,
        });
      }
    }

    for (const r of allFeatureRows) {
      if (r.state !== "errored") continue;
      const rWorks = (r.workIds ?? (r.key.startsWith("work:") ? [r.key.slice(5)] : []))
        .map(id => workById.get(id)).filter((x): x is SchedulerWork => !!x);
      if (rWorks.some(wk => hasActiveRetry(wk, rosterById))) continue;
      const rt = rows[r.key];
      const neverStarted = rt?.neverStarted === true;
      gaps.push({
        key: `gap:errored:${r.key}`,
        kind: "errored-no-retry",
        title: neverStarted ? `${r.name} not started` : `${r.name} stopped`,
        description: rt?.plainReason ?? (r.reason ? plainOwnerReason(r.reason, r.reasonCode, { askOpen: false }) : "Nobody has picked it up again."),
        actionLabel: "Ask what happened",
        refId: r.key,
      });
    }

    const unplacedIdeas = typeof input.unplacedIdeas === "number" && Number.isFinite(input.unplacedIdeas) && input.unplacedIdeas > 0
      ? Math.floor(input.unplacedIdeas) : 0;
    if (timeline.coming.length === 0 && timeline.approved.length === 0 && unplacedIdeas > 0) {
      gaps.push({
        key: "gap:empty-planned",
        kind: "empty-planned-with-ideas",
        title: "Nothing is planned next",
        description: `${unplacedIdeas} ${unplacedIdeas === 1 ? "idea is" : "ideas are"} waiting if you want one next.`,
        actionLabel: "Suggest one",
      });
    }
  }

  // Sync history-updated endedAt onto finishedRows before returning.
  const syncedFinishedRows = finishedRows.map(fr => {
    const r = rowMap.get(fr.key);
    return r ? { ...fr, endedAt: r.endedAt } : fr;
  });

  return {
    timeline,
    rows,
    finishedToday: finishedTodayKeys.length,
    finishedTodayKeys,
    samplesByKind,
    gaps,
    finishedRows: syncedFinishedRows,
    landedTodayRows,
    todayStartEtMs,
  };
}
