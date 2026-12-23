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
// - null: fewer than MIN_ESTIMATE_SAMPLES (5) finished samples of the same kind, no kind, or projectedEndMs >= next Monday 00:00 ET.
// - Planned features with no startedAt use the full median, anchored at max(now, latest known dependency projectedEndMs/endedAt).
//
// DST note: Spring-forward (2nd Sunday in March, 23h day) and fall-back (1st Sunday in November, 25h day) are handled via
// Intl.DateTimeFormat("en-US", { timeZone: "America/New_York" }) with two-step UTC offset refinement in etWallTimeToUtcMs().

import { BORING_STALL_SECONDS } from "./boringHeaderStrip.ts";
import { buildFeatureTimeline, type FeatureTimeline, type FeatureTimelineInput } from "./featureTimelineLogic.ts";
import type { SchedulerPromise, SchedulerWork } from "./shellV2Logic.ts";
import type { TeamView } from "./teams.ts";

export const ET_TIME_ZONE = "America/New_York";
export const HOUR_MS = 3_600_000;
export const MIN_ESTIMATE_SAMPLES = 5;
export const STALL_THRESHOLD_MS = BORING_STALL_SECONDS * 1_000;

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
  /** Milliseconds since lastSignAt when the row is errored or stalled past STALL_THRESHOLD_MS; otherwise null. */
  frozenMs: number | null;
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
  /** Midnight ET boundary (epoch ms) used for finishedToday. */
  todayStartEtMs: number;
};

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: string): string => v.toLowerCase();
const sameStr = (a?: string | null, b?: string | null) =>
  typeof a === "string" && typeof b === "string" && low(a) === low(b);
const norm = (s: string) => low(s).replace(/[^a-z0-9]+/g, " ").trim();

function parseMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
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

function workKind(w: SchedulerWork | undefined): string | null {
  const k = clean(w?.kind).toLowerCase();
  return k || null;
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

function hasActiveRetry(w: SchedulerWork | undefined): boolean {
  const attempts = w?.dispatch?.attempts;
  if (!Array.isArray(attempts) || !attempts.length) return false;
  return attempts.some(a => {
    const outcome = clean(a?.outcome).toLowerCase();
    return outcome === "" || outcome === "pending" || outcome === "running";
  });
}

function collectAgentTimestamps(views: readonly TeamView[], projectId: string): Map<string, number> {
  const map = new Map<string, number>();
  const view = views.find(v => sameStr(v.team.id, projectId));
  if (!view) return map;
  for (const lane of view.lanes ?? []) {
    for (const m of lane.members ?? []) {
      const a = m.agent as { id?: string; updatedAt?: string; lastActivityAt?: string | null; lastUserMessageAt?: string; openToolSince?: number | null };
      if (!a?.id) continue;
      const candidates = [parseMs(a.lastActivityAt), parseMs(a.updatedAt), parseMs(a.lastUserMessageAt), parseMs(a.openToolSince)]
        .filter((x): x is number => x !== null);
      if (candidates.length) map.set(a.id, Math.max(...candidates));
    }
  }
  return map;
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
  const agentLastSign = collectAgentTimestamps(views, projectId);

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

  // 1. Historical samples from finished work rows with recorded startedAt AND endedAt.
  const durationsByKind = new Map<string, number[]>();
  const doneWorkIds = new Set<string>();
  const finishedKeys: { key: string; endedAt: number | null; startedAt: number | null; lastSignAt: number | null; kind: string | null }[] = [];

  for (const w of projectWork) {
    if (!isFinishedWork(w)) continue;
    if (w.state === "done") doneWorkIds.add(w.workId);
    const startedAt = workStartedAt(w);
    const endedAt = workEndedAt(w);
    const lastSignAt = workLastSignAt(w);
    const kind = workKind(w);
    if (kind && startedAt !== null && endedAt !== null && endedAt >= startedAt) {
      const list = durationsByKind.get(kind) ?? [];
      list.push(endedAt - startedAt);
      durationsByKind.set(kind, list);
    }
    finishedKeys.push({ key: `work:${w.workId}`, endedAt, startedAt, lastSignAt, kind });
  }

  for (const p of projectPromises) {
    if (p.state !== "landed") continue;
    if ((p.workIds ?? []).some(id => doneWorkIds.has(id))) continue;
    const endedAt = parseMs(p.landedAt);
    const kind = clean(p.kind).toLowerCase() || null;
    finishedKeys.push({ key: `promise:${p.proposalId}`, endedAt, startedAt: null, lastSignAt: endedAt, kind });
  }

  const samplesByKind: Record<string, { count: number; medianMs: number | null }> = {};
  for (const [k, list] of durationsByKind.entries()) {
    samplesByKind[k] = {
      count: list.length,
      medianMs: list.length >= MIN_ESTIMATE_SAMPLES ? median(list) : null,
    };
  }

  const finishedTodayKeys = finishedKeys
    .filter(item => item.endedAt !== null && item.endedAt >= todayStartEtMs)
    .map(item => item.key);

  // 2. Collect all rows (shown, quiet, coming, approved, finished) and build alias map for dependency resolution.
  type RawRow = {
    key: string;
    name: string;
    state: "running" | "needs-owner" | "errored" | "idle" | "unknown" | "done" | "planned";
    kind: string | null;
    startedAt: number | null;
    endedAt: number | null;
    lastSignAt: number | null;
    rawDeps: string[];
    work?: SchedulerWork;
  };

  const rawRows: RawRow[] = [];
  const aliases = new Map<string, string>();
  const registerAlias = (id: string | null | undefined, key: string) => {
    const t = clean(id);
    if (t && !aliases.has(low(t))) aliases.set(low(t), key);
  };

  const allFeatureRows = [...timeline.shown, ...timeline.quiet];
  for (const row of allFeatureRows) {
    const workId = row.key.startsWith("work:") ? row.key.slice(5) : null;
    const w = workId ? workById.get(workId) : undefined;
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
    const lastSignAt = candidates.length ? Math.max(...candidates) : null;
    const rawDeps = w ? depList(w.dependencies)
      : row.key.startsWith("unit:") ? (unitDeps.get(low(row.key.slice(5))) ?? []) : [];

    rawRows.push({
      key: row.key,
      name: row.name,
      state: row.state,
      kind: workKind(w),
      startedAt,
      endedAt,
      lastSignAt,
      rawDeps,
      work: w,
    });
    registerAlias(row.key, row.key);
    if (w) {
      registerAlias(w.workId, row.key);
      if (w.promiseRef) {
        registerAlias(w.promiseRef, row.key);
        registerAlias(w.promiseRef.replace(/^proposal:/i, ""), row.key);
      }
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
      kind = clean(p?.kind).toLowerCase() || null;
      rawDeps = p ? promiseDeps(p) : [];
      registerAlias(`promise:${id}`, c.key);
      registerAlias(`proposal:${id}`, c.key);
      registerAlias(id, c.key);
    } else if (c.source === "proposal") {
      const propId = c.key.split(":").slice(2).join(":");
      const pendingRow = pendingById.get(low(propId));
      const prop = pendingRow?.proposal;
      kind = clean(prop?.promise?.kind).toLowerCase() || null;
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
      rawDeps,
      work: w,
    });
  }

  for (const f of finishedKeys) {
    if (rawRows.some(r => r.key === f.key)) continue;
    const w = f.key.startsWith("work:") ? workById.get(f.key.slice(5)) : undefined;
    const p = f.key.startsWith("promise:") ? promiseById.get(low(f.key.slice(8))) : undefined;
    const rawDeps = w ? depList(w.dependencies) : p ? promiseDeps(p) : [];
    rawRows.push({
      key: f.key,
      name: clean(w?.nextAction) || clean(p?.title) || f.key,
      state: "done",
      kind: f.kind,
      startedAt: f.startedAt,
      endedAt: f.endedAt,
      lastSignAt: f.lastSignAt,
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

  // 4. Compute estimates with symmetric cycle-safe dependency chaining for planned rows.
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
  const estimateMemo = new Map<string, FeatureEstimate>();
  const visiting = new Set<string>();

  const computeEstimate = (key: string): FeatureEstimate => {
    const cached = estimateMemo.get(key);
    if (cached) return cached;
    const r = rowMap.get(key)!;
    const sampleInfo = r.kind ? samplesByKind[r.kind] : undefined;
    const samples = r.kind ? (durationsByKind.get(r.kind)?.length ?? 0) : 0;
    const medianMs = sampleInfo?.medianMs ?? null;

    if (r.state === "done" || medianMs === null) {
      const res: FeatureEstimate = { bucket: null, samples, medianMs, projectedEndMs: r.endedAt, placedAfterMs: null };
      estimateMemo.set(key, res);
      return res;
    }

    if (r.startedAt !== null) {
      const elapsedMs = Math.max(0, now - r.startedAt);
      const remainingMs = medianMs - elapsedMs;
      const { bucket, projectedEndMs } = classifyEstimateBucket({ now, remainingMs, samples, anchorMs: now });
      const res: FeatureEstimate = { bucket, samples, medianMs, projectedEndMs, placedAfterMs: null };
      estimateMemo.set(key, res);
      return res;
    }

    // Planned / unstarted row: use full median, placed after any non-cyclic resolved dependencies.
    let anchorMs = now;
    let placedAfterMs: number | null = null;
    if (!visiting.has(key)) {
      visiting.add(key);
      for (const depKey of dependsOnMap.get(key) ?? []) {
        if (visiting.has(depKey) || canReach(depKey, key)) continue; // symmetric cycle guard
        const depRow = rowMap.get(depKey);
        if (!depRow) continue;
        const depEnd = depRow.state === "done" ? depRow.endedAt : computeEstimate(depKey).projectedEndMs;
        if (depEnd !== null && depEnd > anchorMs) {
          anchorMs = depEnd;
          placedAfterMs = depEnd;
        }
      }
      visiting.delete(key);
    }

    const { bucket, projectedEndMs } = classifyEstimateBucket({ now, remainingMs: medianMs, samples, anchorMs });
    const res: FeatureEstimate = { bucket, samples, medianMs, projectedEndMs, placedAfterMs };
    estimateMemo.set(key, res);
    return res;
  };

  const rows: Record<string, FeatureRowTiming> = {};
  for (const r of rawRows) {
    const isErrored = r.state === "errored";
    const isStalled = r.state === "running" && r.lastSignAt !== null && now - r.lastSignAt >= STALL_THRESHOLD_MS;
    const frozenMs = (isErrored || isStalled) && r.lastSignAt !== null ? Math.max(0, now - r.lastSignAt) : null;
    rows[r.key] = {
      key: r.key,
      kind: r.kind,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      lastSignAt: r.lastSignAt,
      frozenMs,
      estimate: computeEstimate(r.key),
      dependsOn: dependsOnMap.get(r.key) ?? [],
      holdsUp: holdsUpMap.get(r.key) ?? [],
    };
  }

  // 5. Real "what looks missing" gaps (plan row 12 only).
  const gaps: TimelineGap[] = [];
  const activeRows = rawRows.filter(r => r.state !== "done");
  const activeKeys = new Set(activeRows.map(r => r.key));
  const activeWorkIds = new Set(activeRows.map(r => r.work?.workId).filter((id): id is string => !!id).map(low));
  const activeTitles = activeRows.map(r => norm(r.name)).filter(t => t.length >= 4);

  for (const hit of input.hits ?? []) {
    if (!hit?.id) continue;
    const linkedByKey = hit.featureKey && activeKeys.has(hit.featureKey);
    const linkedByWork = hit.workId && activeWorkIds.has(low(hit.workId));
    const haystack = norm(`${hit.title} ${hit.buildTag ?? ""}`);
    const linkedByTitle = activeTitles.some(t => haystack.includes(t))
      || [...activeWorkIds].some(id => haystack.includes(norm(id)));
    if (!linkedByKey && !linkedByWork && !linkedByTitle) {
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
    if (hasActiveRetry(w)) continue;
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

  return {
    timeline,
    rows,
    finishedToday: finishedTodayKeys.length,
    finishedTodayKeys,
    samplesByKind,
    gaps,
    todayStartEtMs,
  };
}
