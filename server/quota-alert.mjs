// Quota alert: once per window crossing, when a provider window is nearly exhausted, push a usage-alert and log a blocker to the hub lane
// (paid overage/credit spend windows keep needs-you with gate=money).
// Reads runner/limits.jsonl through readLimits (injected); never runs in the runner process. State: <home>/quota-alerts.json.
import fs from "node:fs";
import path from "node:path";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { vibesquadHome } from "./user-settings.mjs";
import { PROVIDERS, ROUTE_POOLS, poolOfKey } from "./provider-registry.mjs";
import { registryLabel } from "./coordinator-profiles.mjs";
import {
  burnRateExceeds, limitBurnRate, MIN_BURN_SPAN_MS, providerBurnRate, QUOTA_WINDOW_MS, ratioToNumber, RECENT_BURN_MINUTES,
} from "./limits-read.mjs";

export const QUOTA_ALERT_LEFT_PCT = 2;
export const QUOTA_ALERT_LANE = "vibesquad";
const USAGE_ALERT_PUSH_KIND = "usage-alert";
// No current limit source emits paid/overage flags or matching window names; kept for future paid-overage rows (prepaid credits use server/credit-guard.mjs).
const PAID_OVERAGE_WINDOW_RE = /(?:^|[^a-z])(?:overage|extra[-_ ]?usage|paid|credits?|spend|metered|billing)(?:$|[^a-z])/i;
/** True when a quota limit row represents paid overage or credit spend (owner money hard gate). */
export const isPaidQuotaAlert = (l) => Boolean(l?.paid || l?.overage || PAID_OVERAGE_WINDOW_RE.test(String(l?.window ?? "")));
/** provider -> window names ("*" = all windows). */
export const QUOTA_ALERT_WINDOWS = Object.fromEntries(
  Object.values(PROVIDERS).filter(p => p.quotaAlertWindows).map(p => [p.id, p.quotaAlertWindows]),
);
const STATE_FILE = "quota-alerts.json";
const STATE_KEEP_MS = 14 * 86400_000;

export const alertKey = (a) => `${a.provider}|${a.window}|${a.resetsAt}`;
const stateFile = (home) => path.join(home || vibesquadHome(), STATE_FILE);

export function readQuotaState(home) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return { fired: {} };
  try {
    const j = JSON.parse(fs.readFileSync(stateFile(dir), "utf8"));
    return { fired: j && typeof j.fired === "object" && j.fired ? j.fired : {} };
  } catch { return { fired: {} }; }
}

function writeQuotaState(home, state) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return;
  const file = stateFile(dir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

export function windowWatched(provider, window, windows = QUOTA_ALERT_WINDOWS) {
  const w = windows[provider];
  return !!w && (w.includes("*") || w.includes(window));
}

/** Limit rows at/over the threshold, with a known future resetsAt, on watched windows. */
export function crossings(limits, { now = Date.now(), leftPct = QUOTA_ALERT_LEFT_PCT, windows = QUOTA_ALERT_WINDOWS } = {}) {
  return (limits ?? []).filter((l) => {
    const reset = Date.parse(l?.resetsAt ?? "");
    return windowWatched(l.provider, l.window, windows) && Number(l.usedPct) >= 100 - leftPct && Number.isFinite(reset) && reset > now;
  });
}

/** Payload for GET /__vibesquad/providers/usage: fired alerts whose window is still >= threshold and before resetsAt. */
export function activeQuotaAlerts(limits, home, { now = Date.now(), ...opts } = {}) {
  const { fired } = readQuotaState(home);
  return crossings(limits, { now, ...opts })
    .map((l) => ({ provider: l.provider, window: l.window, usedPct: l.usedPct, resetsAt: l.resetsAt, firedAt: fired[alertKey(l)]?.firedAt ?? null }))
    .filter((a) => a.firedAt);
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const providerName = (id) => ROUTE_POOLS[poolOfKey(id)]?.label ?? PROVIDERS[id]?.routeLabel ?? registryLabel(id) ?? cap(id);
export function relTime(resetsAt, now) {
  const mins = Math.max(0, Math.round((Date.parse(resetsAt) - now) / 60000));
  if (mins < 60) return `in ${mins}m`;
  if (mins < 2880) return `in ${Math.round(mins / 60)}h`;
  return `in ${Math.round(mins / 1440)}d`;
}

/** Drop long-dead dedupe keys. Keys with a parseable resetsAt age out by that; only keys without one fall back to firedAt. */
export function pruneFired(state, t) {
  let changed = false;
  for (const [k, v] of Object.entries(state.fired)) {
    const reset = Date.parse(k.split("|")[2] ?? "");
    const dead = Number.isFinite(reset) ? reset < t - STATE_KEEP_MS : (!v?.firedAt || Date.parse(v.firedAt) < t - STATE_KEEP_MS);
    if (dead) { delete state.fired[k]; changed = true; }
  }
  return changed;
}

/**
 * One check. Deps: readLimits(home), push(payload), runVs(args), now(). Persists the dedupe key BEFORE sending (at most once per crossing).
 * Returns the alerts fired this call.
 */
export async function checkQuotaAlerts({ home, readLimits, push, pushEnabled = () => true, runVs, now = Date.now, windows = QUOTA_ALERT_WINDOWS, leftPct = QUOTA_ALERT_LEFT_PCT, log = () => {} } = {}) {
  const t = now();
  const hits = crossings(readLimits(home), { now: t, leftPct, windows });
  const state = readQuotaState(home);
  const fresh = hits.filter((l) => !state.fired[alertKey(l)]);
  const firedNow = [];
  if (!fresh.length) return firedNow;
  const firedAt = new Date(t).toISOString();
  for (const l of fresh) state.fired[alertKey(l)] = { firedAt, usedPct: l.usedPct };
  pruneFired(state, t);
  writeQuotaState(home, state);
  for (const l of fresh) {
    const pName = providerName(l.provider);
    const label = `${pName} ${l.window}`;
    const left = Math.max(0, Math.round(100 - l.usedPct));
    const paid = isPaidQuotaAlert(l);
    const pushKind = paid ? "needs-you" : USAGE_ALERT_PUSH_KIND;
    const pushBody = paid
      ? `resets ${relTime(l.resetsAt, t)}; paid overage or credit spend?`
      : `resets ${relTime(l.resetsAt, t)}`;
    if (pushEnabled(pushKind)) {
      try {
        await push({ title: `${label}: ${left}% left`, body: pushBody, url: "/?focus=usage", tag: `quota-${l.provider}-${l.window}`, kind: pushKind });
      } catch (e) { log(`quota-alert push failed: ${e?.message ?? e}`); }
    }
    const logType = paid ? "needs-you" : "blocker";
    const logArgs = paid
      ? [
          "log", "needs-you", `${label} ${left}% left, resets ${l.resetsAt}`,
          "--team", "vibesquad", "--lane", "usage", "--gate", "money",
          "--decides", `Whether to keep ${pName} paid overage off or raise its spend cap`,
          "--lean", `Keep ${pName} paid overage off until it resets`,
          "--alt", `Raise ${pName} paid overage cap to keep running`,
          "--kind", "yesno",
        ]
      : ["log", "blocker", `${label} ${left}% left, resets ${l.resetsAt}`, "--team", "vibesquad", "--lane", QUOTA_ALERT_LANE];
    const r = await Promise.resolve(runVs(logArgs)).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    if (!r?.ok) log(`quota-alert ${logType} log failed: ${r?.error}`);
    firedNow.push({ provider: l.provider, window: l.window, usedPct: l.usedPct, resetsAt: l.resetsAt, firedAt });
  }
  return firedNow;
}

// ---- usa-98 tripwires: `burn` (weekly window burning fast) and `wow` (tokens/runs per merged unit up week over week).
// Zero-token: reads limits rows + usage-ledger.jsonl only. Same dedupe state file as the quota alert (keys carry a kind suffix/prefix).
/** `burn` fires when a weekly window burns above this many %/hr... */
export const BURN_ALERT_PCT_PER_HOUR = 5;
/** ...or when more than this % is used within the first BURN_ALERT_EARLY_HOURS after resetsAt rolled over. */
export const BURN_ALERT_EARLY_PCT = 15;
export const BURN_ALERT_EARLY_HOURS = 6;
const BURN_COOLING_PCT_PER_HOUR = 0.01;
export const WEEKLY_WINDOW_MS = 7 * 86400_000;
/** `wow` fires when the rolling-7d metric is more than this fraction above the prior 7d. */
export const WOW_ALERT_INCREASE = 0.35;
/** Both 7d windows need at least this many merged units, else no wow alert. */
export const WOW_MIN_UNITS = 5;
/** wow cadence: re-evaluated at most once an hour (it reads only usage-ledger.jsonl, whose day rows change once a day). */
export const WOW_CHECK_INTERVAL_MS = 3600_000;
export const WOW_METRICS = ["tokensPerUnit", "runsPerUnit"];
export const burnKey = (l) => `${l.provider}|${l.window}|${l.resetsAt}|burn`;
export const wowKey = (week, metric) => `wow|${week}|${metric}`;

/** ISO week label (YYYY-Www) of a ms timestamp, UTC. */
export function isoWeek(ms) {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7; // Mon=0
  const thu = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
  const jan4 = new Date(Date.UTC(thu.getUTCFullYear(), 0, 4));
  const wk = 1 + Math.round(((thu - jan4) / 86400_000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${thu.getUTCFullYear()}-W${String(wk).padStart(2, "0")}`;
}

const isCooling = (l) => Number.isFinite(l?.recentBurnPctPerHour)
  && !burnRateExceeds(limitBurnRate(l, "recent"), l.recentBurnPctPerHour, BURN_COOLING_PCT_PER_HOUR);

/** Weekly-window rows (every pool) that burn too fast or used too much right after a rollover. */
export function burnCrossings(limits, { now = Date.now(), windowMs = QUOTA_WINDOW_MS, perHour = BURN_ALERT_PCT_PER_HOUR, earlyPct = BURN_ALERT_EARLY_PCT, earlyHours = BURN_ALERT_EARLY_HOURS } = {}) {
  const out = [];
  for (const l of limits ?? []) {
    if (!l || !/^weekly/.test(String(l.window ?? ""))) continue;
    const reset = Date.parse(l.resetsAt ?? "");
    if (!Number.isFinite(reset) || reset <= now) continue;
    const used = Number(l.usedPct);
    if (l.usedPct == null || !Number.isFinite(used)) continue;
    const winMs = windowMs[String(l.window)] ?? WEEKLY_WINDOW_MS;
    const sinceRoll = now - (reset - winMs);
    // Confirmed flat usage suppresses both triggers. Sparse samples fall back to the
    // cumulative average since the weekly reset, through the last observation.
    if (isCooling(l)) continue;
    const observedAt = Date.parse(l.checkedAt ?? l.at ?? "");
    const observedSpanMs = Number.isFinite(observedAt) ? Math.min(now, observedAt) - (reset - winMs) : null;
    let weeklyAverage = Number(l.burnPctPerHour);
    let averageRate = limitBurnRate(l, "overall");
    if (observedSpanMs !== null && observedSpanMs > 0) {
      // Match the recent-rate guard: positive cumulative extrapolation needs ten measured minutes.
      // Missing timestamps never manufacture an average; the existing overall-burn fallback remains.
      const averageMeasured = used <= 0 || observedSpanMs >= MIN_BURN_SPAN_MS;
      averageRate = averageMeasured ? providerBurnRate(used, 0, observedSpanMs) : null;
      weeklyAverage = averageRate ? ratioToNumber(averageRate) : NaN;
    }
    const rate = l.recentBurnPctPerHour == null
      ? burnRateExceeds(averageRate, weeklyAverage, perHour)
      : burnRateExceeds(limitBurnRate(l, "recent"), l.recentBurnPctPerHour, perHour);
    const early = sinceRoll >= 0 && sinceRoll <= earlyHours * 3600_000 && used > earlyPct;
    if (rate || early) out.push({ ...l, weeklyAverage, reason: rate ? "rate" : "early", sinceRollHours: Math.round(Math.max(0, sinceRoll) / 360_000) / 10 });
  }
  return out;
}

/** Rolling 7d vs prior 7d (complete UTC days before today) from ledger rows -> { cur, prior } or null parts. */
export function wowWindows(ledger, now = Date.now()) {
  const today = Math.floor(now / 86400_000);
  const dayIdx = (s) => { const t = Date.parse(`${String(s).slice(0, 10)}T00:00:00Z`); return Number.isFinite(t) ? Math.floor(t / 86400_000) : null; };
  const mk = () => ({ units: 0, tokens: 0, runs: 0 });
  const cur = mk(), prior = mk();
  let poolless = false; // a day row in either window without byPool (pre-rollout)
  const bucket = (i) => (i === null ? null : i >= today - 7 && i <= today - 1 ? cur : i >= today - 14 && i <= today - 8 ? prior : null);
  for (const r of ledger ?? []) {
    if (r?.kind === "unit" && !r.excluded) { const b = bucket(dayIdx(r.ts)); if (b) b.units += 1; }
    else if (r?.kind === "day") {
      const b = bucket(dayIdx(r.day));
      if (!b) continue;
      b.tokens += Number(r.totalTokens) || 0;
      if (!r.byPool) poolless = true;
      for (const p of Object.values(r.byPool ?? {})) b.runs += Number(p?.runs) || 0;
    }
  }
  return { cur, prior, poolless };
}

/** Metrics whose rolling-7d per-unit value is > increase above the prior 7d; none when either window has < minUnits. */
export function wowCrossings(ledger, { now = Date.now(), increase = WOW_ALERT_INCREASE, minUnits = WOW_MIN_UNITS } = {}) {
  const { cur, prior, poolless } = wowWindows(ledger, now);
  if (cur.units < minUnits || prior.units < minUnits) return [];
  const out = [];
  for (const [metric, field] of [["tokensPerUnit", "tokens"], ["runsPerUnit", "runs"]]) {
    if (field === "runs" && poolless) continue; // pre-byPool day rows carry no run counts: the ratio would be skewed
    const c = cur[field] / cur.units, p = prior[field] / prior.units;
    if (p > 0 && c > p * (1 + increase)) out.push({ metric, current: Math.round(c * 10) / 10, prior: Math.round(p * 10) / 10, pct: Math.round(((c - p) / p) * 100), curUnits: cur.units, priorUnits: prior.units });
  }
  return out;
}

const fmtNum = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const formatBurnRate = (rate) => Number.isFinite(rate) ? `${Math.round(rate * 100) / 100}%/hr` : "unavailable";
const burnText = (l, now) => {
  const recent = l.recentBurnPctPerHour;
  const recentMinutes = Number.isFinite(l.recentBurnSpanMinutes) && l.recentBurnSpanMinutes > 0
    ? Math.round(l.recentBurnSpanMinutes)
    : RECENT_BURN_MINUTES;
  const average = Number.isFinite(l.weeklyAverage) ? `${l.weeklyAverage.toFixed(1)}%/hr avg` : "avg unavailable";
  const rates = !Number.isFinite(recent)
    ? `${average} (fallback: insufficient recent samples)`
    : `${formatBurnRate(recent)} (last ${recentMinutes} min) vs ${average}`;
  const early = l.reason === "early" ? ` (${l.sinceRollHours}h after reset)` : "";
  const capAt = now + (recent > 0 ? (100 - l.usedPct) / recent : Infinity) * 3600_000;
  const eta = capAt > now && capAt < Date.parse(l.resetsAt)
    ? ` · cap ${relTime(new Date(capAt).toISOString(), now).replace("in ", "in ~")}`
    : "";
  return `${providerName(l.provider)} ${l.window} burning fast: ${rates} · ${Math.round(l.usedPct)}% used${early}${eta}`;
};
const wowText = (w) => `Week over week: ${w.metric === "tokensPerUnit" ? "tokens" : "runs"} per merged unit +${w.pct}% (${fmtNum(w.current)} vs ${fmtNum(w.prior)}, ${w.curUnits}/${w.priorUnits} units)`;

/** Resolve the hub Overlord (`vs who lead --lane vibesquad`) at fire time: first rn-id in the output, or null (never wakes ASLEEP). */
export async function resolveOverlord(runVs) {
  const r = await Promise.resolve(runVs(["who", "lead", "--lane", "vibesquad", "--team", "vibesquad"])).catch(() => null);
  if (!r?.ok) return null;
  const out = String(r.out ?? "");
  if (/^\s*(?:ASLEEP|NONE|CONFLICT)[ \t]*(?:\r?\n|$)/i.test(out)) return null;
  return /\brn-[0-9a-f]+\b/.exec(out)?.[0] ?? null;
}

async function deliverTripwire({ text, tag, url, extra, push, pushEnabled, runVs, log }) {
  if (pushEnabled(USAGE_ALERT_PUSH_KIND)) {
    try { await push({ title: text, body: extra, url: url ?? "/?focus=usage", tag, kind: USAGE_ALERT_PUSH_KIND }); } catch (e) { log(`tripwire push failed: ${e?.message ?? e}`); }
  }
  const id = await resolveOverlord(runVs);
  if (id) {
    const r = await Promise.resolve(runVs(["send", id, `${text}. ${extra}`, "--server-ping"])).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    if (!r?.ok) log(`tripwire send failed: ${r?.error}`);
  } else log("tripwire: no live hub Overlord to notify");
  const r = await Promise.resolve(runVs(["log", "metric", `usage-tripwire ${text}`, "--team", "vibesquad", "--lane", "usage"])).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
  if (!r?.ok) log(`tripwire metric log failed: ${r?.error}`);
}

/** Burn check over the limits rows. Persists dedupe keys before sending. Returns alerts fired. */
export async function checkBurnAlerts({ home, readLimits, push, pushEnabled = () => true, runVs, now = Date.now, log = () => {}, ...opts } = {}) {
  const t = now();
  const state = readQuotaState(home);
  const pruned = pruneFired(state, t);
  const fresh = burnCrossings(readLimits(home, { now: t }), { now: t, ...opts }).filter((l) => !state.fired[burnKey(l)]);
  if (!fresh.length) { if (pruned) writeQuotaState(home, state); return []; }
  const firedAt = new Date(t).toISOString();
  for (const l of fresh) state.fired[burnKey(l)] = { firedAt, usedPct: l.usedPct, kind: "burn", text: burnText(l, t), provider: l.provider, window: l.window, resetsAt: l.resetsAt };
  writeQuotaState(home, state);
  const out = [];
  for (const l of fresh) {
    const text = state.fired[burnKey(l)].text;
    await deliverTripwire({ text, tag: `burn-${l.provider}-${l.window}`, extra: `Resets ${relTime(l.resetsAt, t)}.`, push, pushEnabled, runVs, log });
    out.push({ kind: "burn", provider: l.provider, window: l.window, usedPct: l.usedPct, resetsAt: l.resetsAt, reason: l.reason, firedAt, text });
  }
  return out;
}

/** Mark stored wow alerts invalidated when replay against the current ledger proves no crossing at fire time.
 * Never deletes records and never invalidates when the window lacks minUnits or (for runsPerUnit) byPool coverage. */
export function revalidateStoredWowAlerts(state, ledger, nowMs, { increase = WOW_ALERT_INCREASE, minUnits = WOW_MIN_UNITS } = {}) {
  let changed = false;
  for (const [key, v] of Object.entries(state.fired ?? {})) {
    if (v?.kind !== "wow" || v.invalidatedAt || !v.firedAt) continue;
    const firedMs = Date.parse(v.firedAt);
    if (!Number.isFinite(firedMs) || firedMs > nowMs) continue;
    const metric = v.metric ?? key.split("|")[2];
    if (metric !== "tokensPerUnit" && metric !== "runsPerUnit") continue;
    const w = wowWindows(ledger, firedMs);
    if (w.cur.units < minUnits || w.prior.units < minUnits) continue;
    if (metric === "runsPerUnit" && w.poolless) continue;
    const field = metric === "tokensPerUnit" ? "tokens" : "runs";
    const c = w.cur[field] / w.cur.units;
    const p = w.prior[field] / w.prior.units;
    if (p > 0 && c <= p * (1 + increase)) {
      v.invalidatedAt = new Date(nowMs).toISOString();
      v.invalidatedReason = "ledger-revalidated";
      changed = true;
    }
  }
  return changed;
}

/** WoW check over usage-ledger rows (readLedger injected). Dedupe once per ISO week per metric. */
export async function checkWowAlerts({ home, readLedger, push, pushEnabled = () => true, runVs, now = Date.now, log = () => {}, ...opts } = {}) {
  const t = now();
  const week = isoWeek(t);
  const state = readQuotaState(home);
  const pruned = pruneFired(state, t);
  const ledger = readLedger(home);
  const revalidated = revalidateStoredWowAlerts(state, ledger, t, opts);
  const fresh = wowCrossings(ledger, { now: t, ...opts }).filter((w) => {
    const prev = state.fired[wowKey(week, w.metric)];
    return !prev || Boolean(prev.invalidatedAt);
  });
  if (!fresh.length) { if (pruned || revalidated) writeQuotaState(home, state); return []; }
  const firedAt = new Date(t).toISOString();
  for (const w of fresh) {
    const key = wowKey(week, w.metric);
    const prev = state.fired[key];
    const previousInvalidated = prev?.invalidatedAt
      ? [...(Array.isArray(prev.previousInvalidated) ? prev.previousInvalidated : []), (({ previousInvalidated: _, ...entry }) => entry)(prev)]
      : undefined;
    state.fired[key] = { firedAt, kind: "wow", text: wowText(w), metric: w.metric, ...(previousInvalidated ? { previousInvalidated } : {}) };
  }
  writeQuotaState(home, state);
  const out = [];
  for (const w of fresh) {
    const text = wowText(w);
    await deliverTripwire({ text, tag: `wow-${w.metric}`, extra: `Rolling 7d vs prior 7d, ${week}.`, push, pushEnabled, runVs, log });
    out.push({ kind: "wow", ...w, week, firedAt, text });
  }
  return out;
}

/** Fired burn/wow alerts still relevant for the banner: burn until its reset or confirmed cooling, wow for 7d after firing. */
export function activeTripwireAlerts(home, { now = Date.now(), limits = [] } = {}) {
  const cooling = new Set(limits.filter(isCooling).map(burnKey));
  const out = [];
  for (const [key, v] of Object.entries(readQuotaState(home).fired)) {
    if (cooling.has(key) || v?.invalidatedAt || !v?.firedAt || !v.text || (v.kind !== "burn" && v.kind !== "wow")) continue;
    const until = v.kind === "burn" ? Date.parse(v.resetsAt ?? "") : Date.parse(v.firedAt) + WEEKLY_WINDOW_MS;
    if (!Number.isFinite(until) || until <= now) continue;
    let { text } = v;
    if (v.kind === "burn" && v.provider) {
      const legacyPrefix = `${cap(v.provider)} ${v.window} burn:`;
      if (text.startsWith(legacyPrefix)) text = `${providerName(v.provider)} ${v.window} burn:${text.slice(legacyPrefix.length)}`;
    }
    out.push({ key, kind: v.kind, text, firedAt: v.firedAt });
  }
  return out;
}

/**
 * Cheap interval watcher: reads limits.jsonl only when the JSONL or checked-sidecar mtime/size changes (quota + burn checks); one check in flight at a time.
 * usa-98: the wow check (deps.readLedger) runs at most once per wowIntervalMs, independent of the limits file.
 */
export function startQuotaAlertWatcher({ home, intervalMs = 30_000, wowIntervalMs = WOW_CHECK_INTERVAL_MS, stat = (f) => fs.statSync(f), setIntervalFn = setInterval, clearIntervalFn = clearInterval, ...deps } = {}) {
  const dir = home || vibesquadHome();
  const file = path.join(dir, "runner", "limits.jsonl");
  const checkedFile = path.join(dir, "runner", "limits-checked.json");
  const clock = deps.now ?? Date.now;
  let sig = null, busy = false, timer = null, lastWow = -Infinity;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (deps.readLedger && clock() - lastWow >= wowIntervalMs) {
        lastWow = clock();
        try { await checkWowAlerts({ home: dir, ...deps }); } catch (e) { deps.log?.(`wow check failed: ${e?.message ?? e}`); }
      }
      let s = null;
      try { const st = stat(file); s = `${st.mtimeMs}:${st.size}`; } catch { s = null; }
      if (s === null) return;
      try { const st = stat(checkedFile); s += `|${st.mtimeMs}:${st.size}`; } catch { s += "|-"; }
      if (s === sig) return;
      let rows = null; // one limits read per tick, shared by the quota and burn checks
      const readLimits = (h) => rows ?? (rows = deps.readLimits(h, { now: clock() }));
      await checkQuotaAlerts({ home: dir, ...deps, readLimits });
      await checkBurnAlerts({ home: dir, ...deps, readLimits });
      sig = s;
    } catch (e) { deps.log?.(`quota-alert check failed: ${e?.message ?? e}`); }
    finally { busy = false; }
  };
  timer = setIntervalFn(() => void tick(), intervalMs);
  timer.unref?.();
  void tick();
  return { tick, stop() { clearIntervalFn(timer); } };
}
