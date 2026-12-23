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
import { buildFeatureTimeline, featureName, workerWrites, type FeatureTimeline, type FeatureTimelineInput } from "./featureTimelineLogic.ts";
import { PROVIDER_NAME, providerName } from "./roleSpawn.ts";
import type { SchedulerPromise, SchedulerWork } from "./shellV2Logic.ts";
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
  INTEGRATION_FOREIGN: "The shared branch moved outside this run",
  STALE_BRANCH: "This branch fell behind and needs updating",
  RETRY_CAP: "It failed too many times and was paused",
  ORPHANED: "An older record was left behind and cleared out",
  DIRTY_CHECKOUT: "There are unsaved changes in its folder",
  NON_FF: "This branch needs to be brought up to date before merging",
  RECEIPT_MISMATCH: "The build check does not match the latest code",
  REVIEW_NOT_INDEPENDENT: "No separate reviewer was available",
  OPEN_FINDINGS: "Review left items that still need fixing",
  SPAWN_UNCONFIRMED: "The worker may not have started cleanly",
};

const RAW_REASON_CODE = /^([A-Z][A-Z0-9_]{2,})(?:\s*·\s*(.*))?$/;

/** Plain owner-facing wording for a scheduler reason string/code (used by FeatureGantt only). */
export function plainOwnerReason(raw: string | null | undefined, code?: string | null): string {
  const c = clean(code);
  if (c && PLAIN_CODE_REASON[c]) return PLAIN_CODE_REASON[c];
  const text = clean(raw);
  const m = RAW_REASON_CODE.exec(text);
  if (m && (PLAIN_CODE_REASON[m[1]] || m[1].includes("_") || m[2] !== undefined)) {
    if (PLAIN_CODE_REASON[m[1]]) return PLAIN_CODE_REASON[m[1]];
    const tail = clean(m[2]);
    return tail ? tail.charAt(0).toUpperCase() + tail.slice(1) : "Stopped without a plain explanation yet";
  }
  return text || "No active retry recorded.";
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
};

export type TimelineHistory = {
  generatedAt: number;
  units: TimelineHistoryUnit[];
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
  /** Midnight ET boundary (epoch ms) used for finishedToday. */
  todayStartEtMs: number;
};

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: string): string => v.toLowerCase();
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

/** Format an epoch ms timestamp as 12-hour ET wall-clock time (e.g. "8:36 PM"). */
export function formatEtTime(ms: number): string {
  const p = etParts(ms);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const ampm = p.hour >= 12 ? "PM" : "AM";
  return `${h12}:${String(p.minute).padStart(2, "0")} ${ampm}`;
}

/** Format an epoch ms timestamp as a short ET hour label (e.g. "5 PM", "12 AM"). */
export function formatEtHour(ms: number): string {
  const p = etParts(ms);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12} ${p.hour >= 12 ? "PM" : "AM"}`;
}

/** Format a duration in ms concisely ("1h 34m", "52 min", "< 1 min"). */
export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "< 1 min";
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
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
const WORKTREE_UNIT_RE = /\/worktrees\/[^/]+\/([^/]+)$/;

function normalizeKind(raw: unknown): string | null {
  const k = clean(raw).toLowerCase();
  if (!k || ROUTING_STAKES.has(k)) return null;
  return k;
}

function workKind(w: SchedulerWork | undefined): string | null {
  return normalizeKind(w?.kind);
}

function isFinishedWork(w: SchedulerWork): boolean {
  return w.state === "done" || w.retired?.outcome === "merged" || w.publish?.state === "published";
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
  for (const lane of view.lanes ?? []) {
    for (const m of lane.members ?? []) {
      const a = m.agent as PaseoAgent & { lastActivityAt?: string | null };
      if (!a?.id) continue;
      rosterById.set(a.id, a);
      memberById.set(a.id, m);
      const candidates = [parseMs(a.lastActivityAt), parseMs(a.updatedAt), parseMs(a.lastUserMessageAt), parseMs(a.openToolSince)]
        .filter((x): x is number => x !== null);
      if (candidates.length) agentLastSign.set(a.id, Math.max(...candidates));
    }
  }
  return { rosterById, memberById, agentLastSign };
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

function exactUnitIdsForRow(
  key: string,
  work?: SchedulerWork,
  agentIds?: readonly string[],
  rosterById?: Map<string, PaseoAgent>,
): Set<string> {
  const ids = new Set<string>();
  const add = (raw: string | undefined | null) => {
    const t = clean(raw);
    if (t) ids.add(low(t));
  };
  add(key);
  if (key.startsWith("work:")) add(key.slice(5));
  else if (key.startsWith("unit:")) add(key.slice(5));
  else if (key.startsWith("promise:")) add(key.slice(8));
  else if (key.startsWith("next:")) add(key.split(":").slice(2).join(":"));
  else if (key.startsWith("wt:")) {
    const parts = key.slice(3).split("/");
    if (parts.length >= 2) add(parts.slice(1).join("/"));
  } else if (key.startsWith("proposal:")) {
    const parts = key.split(":");
    add(parts.length >= 4 ? parts.slice(3).join(":") : parts.slice(2).join(":"));
  }
  add(work?.workId);
  if (agentIds && rosterById) {
    for (const id of agentIds) {
      const a = rosterById.get(id);
      if (!a) continue;
      const labels = a.labels as Record<string, string> | undefined;
      add(labels?.unit);
      if (typeof a.cwd === "string" && a.cwd) {
        const norm = a.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
        const m = WORKTREE_UNIT_RE.exec(norm);
        if (m) add(m[1]);
      }
    }
  }
  return ids;
}

function promiseDeps(p: SchedulerPromise): string[] {
  return depList(p.dependencies ?? p.dependsOn);
}

/** Build the pure timing, estimate, dependency, finished-today, and gap view for a Timeline. */
export function buildFeatureTimelineTiming(input: FeatureTimelineTimingInput): FeatureTimelineTiming {
  const { status, projectId, pending, views, now } = input;
  const timeline = buildFeatureTimeline({ status, projectId, pending, views, now });
  const todayStartEtMs = startOfTodayEtMs(now);

  const projectWork = (status?.work ?? []).filter(w => sameStr(w.project, projectId));
  const workById = new Map<string, SchedulerWork>(projectWork.map(w => [w.workId, w]));
  const projectPromises = (status?.promises ?? []).filter(p => sameStr(p.project, projectId));
  const promiseById = new Map<string, SchedulerPromise>(projectPromises.map(p => [low(p.proposalId), p]));
  const pendingById = new Map(pending.filter(r => sameStr(r.teamId, projectId)).map(r => [low(r.proposal.id), r]));
  const { rosterById, memberById, agentLastSign } = collectRoster(views, projectId);
  const historyUnits = Array.isArray(input.history?.units) ? input.history.units : [];
  const sampleWindowStartMs = now - HISTORY_SAMPLE_WINDOW_MS;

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

  // 1. Combine confirmed completions from scheduler and history, deduplicating by recorded identity (never by title).
  const durationsByKind = new Map<string, number[]>();
  const doneWorkIds = new Set<string>();
  const finishedKeys: {
    key: string;
    endedAt: number | null;
    startedAt: number | null;
    lastSignAt: number | null;
    kind: string | null;
    unitIds: string[];
    shas: string[];
  }[] = [];

  for (const w of projectWork) {
    if (!isFinishedWork(w)) continue;
    if (w.state === "done") doneWorkIds.add(w.workId);
    const startedAt = workStartedAt(w);
    const endedAt = workEndedAt(w);
    const lastSignAt = workLastSignAt(w);
    const kind = workKind(w);
    const pubSha = clean(w.publish?.sha);
    finishedKeys.push({
      key: `work:${w.workId}`,
      endedAt,
      startedAt,
      lastSignAt,
      kind,
      unitIds: [low(w.workId)],
      shas: pubSha ? [low(pubSha)] : [],
    });
  }

  for (const p of projectPromises) {
    if (p.state !== "landed") continue;
    if ((p.workIds ?? []).some(id => doneWorkIds.has(id))) continue;
    const endedAt = parseMs(p.landedAt);
    const kind = normalizeKind(p.kind);
    const sha = clean(p.landedSha);
    finishedKeys.push({
      key: `promise:${p.proposalId}`,
      endedAt,
      startedAt: null,
      lastSignAt: endedAt,
      kind,
      unitIds: [low(p.proposalId), ...(p.workIds ?? []).map(id => low(clean(id))).filter(Boolean)],
      shas: sha ? [low(sha)] : [],
    });
  }

  const seenSampleIds = new Set<string>();
  const seenSampleShas = new Set<string>();
  const seenTodayIds = new Set<string>();
  const seenTodayShas = new Set<string>();
  const seenHistoryTodayFeatures = new Set<string>();
  const finishedTodayKeys: string[] = [];

  for (const f of finishedKeys) {
    if (f.kind && f.startedAt !== null && f.endedAt !== null && f.endedAt >= f.startedAt && f.endedAt <= now && f.endedAt >= sampleWindowStartMs) {
      const list = durationsByKind.get(f.kind) ?? [];
      list.push(f.endedAt - f.startedAt);
      durationsByKind.set(f.kind, list);
      for (const id of f.unitIds) seenSampleIds.add(id);
      for (const sha of f.shas) seenSampleShas.add(sha);
    }
    if (f.endedAt !== null && f.endedAt >= todayStartEtMs && f.endedAt <= now) {
      finishedTodayKeys.push(f.key);
      for (const id of f.unitIds) seenTodayIds.add(id);
      for (const sha of f.shas) seenTodayShas.add(sha);
    }
  }

  // History samples & completions: only fill entries not already counted by recorded unit id or merge SHA.
  for (const u of historyUnits) {
    const unitId = low(clean(u?.unit));
    const sha = low(clean(u?.landedSha));
    const kind = normalizeKind(u?.kind);
    const start = validEpochMs(u?.writerStartAt);
    const end = validEpochMs(u?.landedAt);

    if (kind && start !== null && end !== null && end > start && end <= now && end >= sampleWindowStartMs) {
      const dup = (sha && seenSampleShas.has(sha)) || (unitId && seenSampleIds.has(unitId));
      if (!dup) {
        const list = durationsByKind.get(kind) ?? [];
        list.push(end - start);
        durationsByKind.set(kind, list);
        if (sha) seenSampleShas.add(sha);
        if (unitId) seenSampleIds.add(unitId);
      }
    }

    if (end !== null && end >= todayStartEtMs && end <= now) {
      const dup = (sha && seenTodayShas.has(sha)) || (unitId && seenTodayIds.has(unitId));
      if (!dup) {
        const feature = clean(u?.feature);
        if (feature) {
          const fk = low(feature);
          if (!seenHistoryTodayFeatures.has(fk)) {
            seenHistoryTodayFeatures.add(fk);
            finishedTodayKeys.push(`feature:${fk}`);
          }
          if (sha) seenTodayShas.add(sha);
          if (unitId) seenTodayIds.add(unitId);
        } else if (unitId) {
          finishedTodayKeys.push(`unit:${unitId}`);
          if (sha) seenTodayShas.add(sha);
          seenTodayIds.add(unitId);
        }
      }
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
    kind: string | null;
    startedAt: number | null;
    endedAt: number | null;
    lastSignAt: number | null;
    allCurrentWorkersStalled: boolean;
    rawDeps: string[];
    work?: SchedulerWork;
  };

  const rawRows: (RawRow & { agentIds?: string[] })[] = [];
  const aliases = new Map<string, string>();
  const registerAlias = (id: string | null | undefined, key: string) => {
    const t = clean(id);
    if (t && !aliases.has(low(t))) aliases.set(low(t), key);
  };

  const allFeatureRows = [...timeline.shown, ...timeline.quiet];
  for (const row of allFeatureRows) {
    const workId = row.key.startsWith("work:") ? row.key.slice(5) : null;
    const w = workId ? workById.get(workId) : undefined;
    const promiseId = row.key.startsWith("promise:") ? row.key.slice(8) : null;
    const p = promiseId ? promiseById.get(low(promiseId)) : undefined;
    const startedAt = workStartedAt(w);
    const endedAt = workEndedAt(w);
    const candidates: number[] = [];
    const wLast = workLastSignAt(w);
    if (wLast !== null) candidates.push(wLast);
    if (row.tool?.since != null && Number.isFinite(row.tool.since)) candidates.push(row.tool.since);
    for (const id of row.agentIds) {
      const ts = agentLastSign.get(id);
      if (ts !== undefined) candidates.push(ts);
    }
    const currentWorkers = row.agentIds
      .filter(id => {
        const role = badgeRoleOf(memberById.get(id));
        return role === "worker" || role === "reviewer";
      })
      .map(id => rosterById.get(id))
      .filter((a): a is PaseoAgent => isAgentLive(a));
    const allCurrentWorkersStalled = currentWorkers.length > 0 && currentWorkers.every(a => stalledReason(a, now) !== null);
    const lastSignAt = candidates.length ? Math.max(...candidates) : null;
    const rawDeps = w ? depList(w.dependencies)
      : p ? promiseDeps(p)
      : row.key.startsWith("unit:") ? (unitDeps.get(low(row.key.slice(5))) ?? []) : [];

    rawRows.push({
      key: row.key,
      name: row.name,
      state: row.state,
      kind: w ? workKind(w) : p ? normalizeKind(p.kind) : null,
      startedAt,
      endedAt,
      lastSignAt,
      allCurrentWorkersStalled,
      rawDeps,
      work: w,
      agentIds: row.agentIds,
    });
    registerAlias(row.key, row.key);
    if (w) {
      registerAlias(w.workId, row.key);
      if (w.promiseRef) {
        registerAlias(w.promiseRef, row.key);
        registerAlias(w.promiseRef.replace(/^proposal:/i, ""), row.key);
      }
    } else if (promiseId) {
      registerAlias(`promise:${promiseId}`, row.key);
      registerAlias(`proposal:${promiseId}`, row.key);
      registerAlias(promiseId, row.key);
    } else if (row.key.startsWith("unit:")) {
      registerAlias(row.key.slice(5), row.key);
    }
  }

  for (const c of [...timeline.coming, ...timeline.approved]) {
    let w: SchedulerWork | undefined;
    let kind: string | null = null;
    let rawDeps: string[] = [];
    if (c.source === "work") {
      const id = c.key.startsWith("work:") ? c.key.slice(5) : c.key;
      w = workById.get(id);
      kind = workKind(w);
      rawDeps = depList(w?.dependencies);
      registerAlias(id, c.key);
      if (w?.promiseRef) {
        registerAlias(w.promiseRef, c.key);
        registerAlias(w.promiseRef.replace(/^proposal:/i, ""), c.key);
      }
    } else if (c.source === "promise") {
      const id = c.key.replace(/^work:/, "").replace(/^promise:/, "");
      const p = promiseById.get(low(id));
      kind = normalizeKind(p?.kind);
      rawDeps = p ? promiseDeps(p) : [];
      registerAlias(`promise:${id}`, c.key);
      registerAlias(`proposal:${id}`, c.key);
      registerAlias(id, c.key);
    } else if (c.source === "proposal") {
      const parts = c.key.split(":");
      const propId = parts.length >= 4 ? parts.slice(3).join(":") : parts.slice(2).join(":");
      const pendingRow = pendingById.get(low(propId));
      const prop = pendingRow?.proposal;
      kind = normalizeKind(prop?.promise?.kind);
      rawDeps = depList(prop?.promise?.dependencies ?? prop?.promise?.dependsOn ?? prop?.dependsOn);
      registerAlias(`proposal:${propId}`, c.key);
      registerAlias(propId, c.key);
    } else if (c.source === "laneNext") {
      const unitId = c.key.split(":").slice(2).join(":");
      rawDeps = unitDeps.get(low(unitId)) ?? [];
      registerAlias(unitId, c.key);
    }
    registerAlias(c.key, c.key);
    rawRows.push({
      key: c.key,
      name: c.name,
      state: "planned",
      kind,
      startedAt: workStartedAt(w),
      endedAt: null,
      lastSignAt: workLastSignAt(w),
      allCurrentWorkersStalled: false,
      rawDeps,
      work: w,
    });
  }

  const finishedRows: FeatureFinishedRow[] = [];
  for (const f of finishedKeys) {
    if (rawRows.some(r => r.key === f.key)) continue;
    const w = f.key.startsWith("work:") ? workById.get(f.key.slice(5)) : undefined;
    const p = f.key.startsWith("promise:") ? promiseById.get(low(f.key.slice(8))) : undefined;
    const rawDeps = w ? depList(w.dependencies) : p ? promiseDeps(p) : [];
    const readableName = featureName(w?.nextAction) || featureName(p?.title) || "";
    const liveWord: FeatureFinishedRow["liveWord"] =
      w?.publish?.state === "published" || w?.retired?.outcome === "merged" || p?.state === "landed" ? "Live since" : "Finished";
    if (readableName) {
      finishedRows.push({ key: f.key, name: readableName, endedAt: f.endedAt, liveWord });
    }
    rawRows.push({
      key: f.key,
      name: readableName || f.key,
      state: "done",
      kind: f.kind,
      startedAt: f.startedAt,
      endedAt: f.endedAt,
      lastSignAt: f.lastSignAt,
      allCurrentWorkersStalled: false,
      rawDeps,
      work: w,
    });
    registerAlias(f.key, f.key);
    if (w) {
      registerAlias(w.workId, f.key);
      if (w.promiseRef) {
        registerAlias(w.promiseRef, f.key);
        registerAlias(w.promiseRef.replace(/^proposal:/i, ""), f.key);
      }
    }
    if (p) {
      registerAlias(`proposal:${p.proposalId}`, f.key);
      registerAlias(p.proposalId, f.key);
    }
  }

  // 2b. Apply history unit matches by exact recorded id only (never by title) and only to fill missing timestamps.
  if (historyUnits.length > 0) {
    const byUnit = new Map<string, TimelineHistoryUnit[]>();
    for (const u of historyUnits) {
      const unitId = clean(u?.unit);
      if (unitId) {
        const key = low(unitId);
        const list = byUnit.get(key) ?? [];
        list.push(u);
        byUnit.set(key, list);
      }
    }

    for (const r of rawRows) {
      const matchedSet = new Set<TimelineHistoryUnit>();
      for (const uid of exactUnitIdsForRow(r.key, r.work, r.agentIds, rosterById)) {
        for (const u of byUnit.get(uid) ?? []) matchedSet.add(u);
      }
      if (!matchedSet.size) continue;
      // Ignore history landings recorded strictly before this row's own start time.
      const matched = [...matchedSet].filter(u => {
        const landed = validEpochMs(u.landedAt);
        return r.startedAt === null || landed === null || landed >= r.startedAt;
      });
      if (!matched.length) continue;

      if (r.startedAt === null) {
        const histStarts = matched.map(u => validEpochMs(u.writerStartAt)).filter((x): x is number => x !== null);
        if (histStarts.length) r.startedAt = Math.min(...histStarts);
      }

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

    if (medianMs === null || inCycle.has(key)) {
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
    const isFrozen = r.state === "errored" || r.allCurrentWorkersStalled;
    const frozenMs = isFrozen && r.lastSignAt !== null ? Math.max(0, now - r.lastSignAt) : null;
    const agentIds = r.agentIds ?? [];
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
    };
  }

  // 5. Real "what looks missing" gaps (plan row 12 only). Report no gaps while status is unknown.
  const gaps: TimelineGap[] = [];
  if (timeline.known) {
    const activeRows = rawRows.filter(r => r.state !== "done");
    const activeKeys = new Set(activeRows.map(r => r.key));
    const activeWorkIds = new Set(activeRows.map(r => r.work?.workId).filter((id): id is string => !!id).map(low));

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
      const w = r.key.startsWith("work:") ? workById.get(r.key.slice(5)) : undefined;
      if (hasActiveRetry(w, rosterById)) continue;
      gaps.push({
        key: `gap:errored:${r.key}`,
        kind: "errored-no-retry",
        title: `${r.name} stopped`,
        description: r.reason || "No active retry recorded.",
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
    todayStartEtMs,
  };
}
