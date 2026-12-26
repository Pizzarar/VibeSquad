// usa-131 (idea-2881): 14-day per-day lifecycle counts (UTC days) + last-7 vs prior-7 ratio and >=2x shift flags.
// Motivation: the 12-13 compaction-off change took lead handoffs 6 -> 27/day and nobody saw it for 6 days.
// Pure: no I/O, no clock (nowMs is passed in). Input = already-parsed vs-log records ({ t, type, text, role, verdict }), deduped by the caller.
//
// metric            source                                                                                   
// leadHandoffs      type "handoff" with role "lead" or text starting "lead " (lead -> successor, not "buddy -> lead plan handoff")
// compactOk/Failed/Timeout  type "metric" text "compact-step <kind> ... outcome=ok|failed|timeout" (buildCompaction's source)
// buddyRestarts     type "metric" text starting "brainstorm-restart " or "brainstorm-restart(" (never skipped/deduped/drain/lead entries)
// reviewRounds      type "done" carrying a server-attested verdict object, or a reviewer verdict line `PASS|FAIL c/m/n <hash>` (worker `PASS: ...` finals are not review rounds; NO-VERDICT / UNVERIFIED are not rounds)
// A metric is null (not 0) when `sources` says its log was not readable at all.

export const LIFECYCLE_DAYS = 14;
export const LIFECYCLE_METRICS = ["leadHandoffs", "compactOk", "compactFailed", "compactTimeout", "buddyRestarts", "reviewRounds"];
export const LIFECYCLE_SHIFT_RATIO = 2;
export const LIFECYCLE_MIN_COUNT = 3; // a flag needs at least this many events in the larger window (1 -> 2 is noise)
const DAY_MS = 86_400_000;
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Extract structured cause/role fields from a brainstorm-restart metric line, ignoring free-text reason content. */
function parseBuddyRestartMeta(text) {
  const body = text.slice("brainstorm-restart".length);
  const arrowIdx = body.indexOf(" -> spawning fresh ");
  const header = arrowIdx >= 0 ? body.slice(0, arrowIdx) : body;
  const isNewFormat = /^\s+cause=/i.test(header);
  let structured;
  if (isNewFormat) {
    structured = header.split(/\s*\(/, 1)[0];
  } else if (/^\s*\(/.test(header)) {
    const trimmed = header.replace(/^\s*\(.*\)(?=\s+(?:cause|role)=)/i, "");
    structured = trimmed !== header ? trimmed : header.replace(/^\s*\(.*\)/, "");
  } else {
    structured = header;
  }
  structured = structured.replace(/\breason=\S+/gi, "");
  const roleMatches = [...structured.matchAll(/\brole=([a-z0-9_-]+)/gi)];
  const causeMatches = [...structured.matchAll(/\bcause=([a-z0-9_-]+)/gi)];
  const role = (isNewFormat ? roleMatches[0] : roleMatches.at(-1))?.[1]?.toLowerCase() ?? null;
  const cause = (isNewFormat ? causeMatches[0] : causeMatches.at(-1))?.[1]?.toLowerCase() ?? null;
  return { cause, role };
}

/** Which per-day metric (if any) one log record counts toward. */
export function lifecycleMetricOf(e) {
  if (!e) return null;
  const text = typeof e.text === "string" ? e.text : "";
  if (e.type === "handoff") return e.role === "lead" || /^lead\b/i.test(text) ? "leadHandoffs" : null;
  if (e.type === "metric") {
    if (text.startsWith("brainstorm-restart ") || text.startsWith("brainstorm-restart(")) {
      // idea-3018: never count drained leads, restart-request drains, or non-buddy entries as buddy restarts.
      const { cause, role } = parseBuddyRestartMeta(text);
      if (role === "lead" || role === "worker" || role === "digest") return null;
      if (cause === "restart_drain") return null;
      // Legacy lines without a cause= code: match only exact restart-request/drain reason tokens, not free-text mentions.
      if (!cause && /^\s*\((?:restart-request|drain)(?:[-_][^\s):]*)?\)/i.test(text.slice("brainstorm-restart".length))) return null;
      return "buddyRestarts";
    }
    if (text.startsWith("compact-step ")) {
      const o = /outcome=(\S+)/.exec(text)?.[1];
      return o === "ok" ? "compactOk" : o === "failed" ? "compactFailed" : o === "timeout" ? "compactTimeout" : null;
    }
    return null;
  }
  if (e.type === "done") return (e.verdict && typeof e.verdict === "object") || /^(PASS|FAIL)\s+\d+\/\d+\/\d+\b/.test(text) ? "reviewRounds" : null;
  return null;
}

/**
 * @param {Array} records parsed log records ({ t, type, text, role, verdict })
 * @param {{ nowMs:number, sources?:{ [metric:string]: boolean } }} o sources[m] === false -> that metric is null for every day
 * @returns {{ days:string[], rows:Array, shifts:Array, window:{ last7:string, prior7:string }, partialDay:string }}
 */
export function buildLifecyclePerDay(records, { nowMs, sources = {} } = {}) {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const days = Array.from({ length: LIFECYCLE_DAYS }, (_, i) => dayKey(today - (LIFECYCLE_DAYS - 1 - i) * DAY_MS));
  const idx = new Map(days.map((d, i) => [d, i]));
  const counts = Object.fromEntries(LIFECYCLE_METRICS.map((m) => [m, new Array(LIFECYCLE_DAYS).fill(0)]));
  for (const e of records ?? []) {
    if (!e || !Number.isFinite(e.t)) continue;
    const i = idx.get(dayKey(e.t));
    if (i === undefined) continue;
    const m = lifecycleMetricOf(e);
    if (m) counts[m][i] += 1;
  }
  const rows = days.map((day, i) => ({ day, ...Object.fromEntries(LIFECYCLE_METRICS.map((m) => [m, sources[m] === false ? null : counts[m][i]])) }));
  const sum = (m, lo, hi) => (sources[m] === false ? null : counts[m].slice(lo, hi).reduce((a, b) => a + b, 0));
  const shifts = LIFECYCLE_METRICS.map((metric) => {
    const prior = sum(metric, 0, 7), last = sum(metric, 7, 14);
    if (prior === null || last === null) return { metric, prior, last, priorPerDay: null, lastPerDay: null, ratio: null, flag: null };
    const ratio = prior > 0 ? Math.round((last / prior) * 100) / 100 : null; // prior 0 -> no ratio (never Infinity)
    const big = Math.max(last, prior) >= LIFECYCLE_MIN_COUNT;
    const flag = !big ? null : prior === 0 ? "up-from-zero" : last === 0 ? "down-to-zero" : ratio >= LIFECYCLE_SHIFT_RATIO ? "up" : ratio <= 1 / LIFECYCLE_SHIFT_RATIO ? "down" : null;
    return { metric, prior, last, priorPerDay: Math.round((prior / 7) * 10) / 10, lastPerDay: Math.round((last / 7) * 10) / 10, ratio, flag };
  });
  return { days, rows, shifts, window: { prior7: `${days[0]}..${days[6]}`, last7: `${days[7]}..${days[13]}` }, partialDay: days[13] };
}

/**
 * idea-3231: detect whether buddyRestarts in the last 7 days exceeds `ratio` (default 2x) times baseline
 * (prior 7 days, or explicit `baselinePerDay` if given), and return a cause breakdown parsed from `cause=<code>`.
 */
export function checkBuddyRestartSpike(records, { nowMs, minCount = LIFECYCLE_MIN_COUNT, ratio = LIFECYCLE_SHIFT_RATIO, baselinePerDay = null } = {}) {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const lastStart = today - 6 * DAY_MS;
  const priorStart = today - 13 * DAY_MS;
  let prior = 0;
  let last = 0;
  const causes = {};
  for (const e of records ?? []) {
    if (!e || !Number.isFinite(e.t) || lifecycleMetricOf(e) !== "buddyRestarts") continue;
    if (e.t >= lastStart && e.t < today + DAY_MS) {
      last += 1;
      const cause = parseBuddyRestartMeta(String(e.text ?? "")).cause ?? "unspecified";
      causes[cause] = (causes[cause] ?? 0) + 1;
    } else if (e.t >= priorStart && e.t < lastStart) {
      prior += 1;
    }
  }
  const basePerDay = baselinePerDay !== null && Number.isFinite(baselinePerDay) && baselinePerDay >= 0
    ? baselinePerDay
    : prior / 7;
  const lastPerDay = last / 7;
  const computedRatio = basePerDay > 0 ? Math.round((lastPerDay / basePerDay) * 100) / 100 : null;
  const spiked = last >= minCount && (basePerDay === 0 ? true : lastPerDay >= basePerDay * ratio);
  return {
    spiked,
    prior,
    last,
    priorPerDay: Math.round(basePerDay * 10) / 10,
    lastPerDay: Math.round(lastPerDay * 10) / 10,
    ratio: computedRatio,
    causes,
  };
}

/** Prompt lines: the table (oldest first) + the shift summary with explicit >=2x flags. Reuses the existing "Lifecycle drift check" prompt wording. */
export function lifecyclePromptLines(lc) {
  if (!lc || !lc.rows?.length) return ["Lifecycle counts missing: no per-day lifecycle table in the input."];
  const cell = (v) => (v === null || v === undefined ? "-" : String(v));
  const out = [`Lifecycle per day (UTC; last 7 = ${lc.window.last7}, prior 7 = ${lc.window.prior7}; ${lc.partialDay} is a partial day) (day | leadHandoffs | compactOk | compactFailed | compactTimeout | buddyRestarts | reviewRounds):`];
  for (const r of lc.rows) out.push(`- ${r.day} | ${LIFECYCLE_METRICS.map((m) => cell(r[m])).join(" | ")}`);
  out.push(`Lifecycle last-7 vs prior-7 (per metric: last/day vs prior/day, ratio; ${LIFECYCLE_SHIFT_RATIO}x flag needs >=${LIFECYCLE_MIN_COUNT} events; "-" = no source):`);
  for (const s of lc.shifts) {
    const flag = s.flag ? ` <- SHIFT ${s.flag} (>= ${LIFECYCLE_SHIFT_RATIO}x): ${s.priorPerDay}/day -> ${s.lastPerDay}/day` : "";
    out.push(`- ${s.metric}: ${cell(s.lastPerDay)}/day vs ${cell(s.priorPerDay)}/day, ratio ${cell(s.ratio)}${flag}`);
  }
  const flagged = lc.shifts.filter((s) => s.flag);
  out.push(flagged.length ? `Lifecycle shifts flagged: ${flagged.map((s) => `${s.metric} ${s.priorPerDay}->${s.lastPerDay}/day`).join(", ")}.` : "Lifecycle shifts flagged: none.");
  return out;
}
