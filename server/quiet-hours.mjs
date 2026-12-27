// idea-2153: overnight quiet-hours spawn gate (owner 12-11 7:25 AM ET, "pace + slot"). During a daily UTC window a new
// spawn_worker spawn (any role or profile, Review included) from a non-exempt Squad is refused. In-flight runs, sends and
// resumes are untouched: they are not spawns. Exempt by caller (server/mcp/tools.mjs refuseOnQuietHours): the owner's shell,
// a lead spawn for a leaderless lane, and the Squad's hub Overlord / hub Buddy. Lead handoff successors (handoff_lead /
// vs lead handoff) and Buddy restarts (restart_buddy / vs buddy restart) never pass spawn_worker, so the gate never sees them.
//
// Config, not code: ~/.vibesquad/settings.json `runner.quietHours` (next to the runner's other owner settings; saveRunnerSettings
// keeps unknown runner keys). Every key is optional; a missing file, `runner` or `quietHours` block runs the defaults below.
//   { "enabled": true, "start": "04:00", "end": "12:00", "exemptSquads": ["efi"], "until": "2026-12-17T13:00:00Z" }
// start/end are UTC "HH:MM"; start > end wraps past midnight; start == end is an empty window. Past `until` the gate is off
// (null = no expiry): the owner extends it by moving `until`, lifts it with enabled=false.
// VS_QUIET_HOURS=off in the process env is the emergency switch (and what test/setup/hermetic.mjs sets, so the suite never
// depends on the clock); it is read from process.env, never from an agent's spawn args.
// Fail open: this is a pacing steer, not security. An unreadable settings.json or a malformed quietHours block turns the gate
// off with a logged warning instead of refusing every spawn.
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFileWithBom, writeSettingsAtomic } from "./user-settings.mjs";

export const QUIET_HOURS_DEFAULTS = Object.freeze({
  enabled: true,
  start: "04:00",
  end: "12:00",
  exemptSquads: Object.freeze(["efi"]),
  until: "2026-12-17T13:00:00Z",
});

/** Where the owner edits it (named in the refusal and the warning). */
export const QUIET_HOURS_KEY = "settings.json runner.quietHours";

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** "HH:MM" -> minutes past 00:00 UTC, or null. */
export function parseHHMM(v) {
  const m = HHMM_RE.exec(String(v ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * Normalise a raw quietHours block over the defaults. Returns { config } or { error } (a malformed key: the caller fails open).
 * config: { enabled, start, end, startMin, endMin, exemptSquads (lowercased), untilMs (null = no expiry), until }.
 */
export function normalizeQuietHours(raw) {
  if (raw !== undefined && raw !== null && !isObj(raw)) return { error: "quietHours must be an object" };
  const r = raw ?? {};
  const has = (k) => Object.prototype.hasOwnProperty.call(r, k) && r[k] !== undefined;
  if (has("enabled") && typeof r.enabled !== "boolean") return { error: "quietHours.enabled must be true or false" };
  const start = has("start") ? String(r.start).trim() : QUIET_HOURS_DEFAULTS.start;
  const end = has("end") ? String(r.end).trim() : QUIET_HOURS_DEFAULTS.end;
  const startMin = parseHHMM(start);
  const endMin = parseHHMM(end);
  if (startMin === null) return { error: `quietHours.start "${start}" is not UTC HH:MM` };
  if (endMin === null) return { error: `quietHours.end "${end}" is not UTC HH:MM` };
  let exempt = QUIET_HOURS_DEFAULTS.exemptSquads;
  if (has("exemptSquads")) {
    if (!Array.isArray(r.exemptSquads) || r.exemptSquads.some((s) => typeof s !== "string")) return { error: "quietHours.exemptSquads must be an array of Squad ids" };
    exempt = r.exemptSquads;
  }
  let until = QUIET_HOURS_DEFAULTS.until;
  if (has("until")) until = r.until === null ? null : String(r.until).trim();
  const untilMs = until === null ? null : Date.parse(until);
  if (until !== null && !Number.isFinite(untilMs)) return { error: `quietHours.until "${until}" is not an ISO date (or null)` };
  return {
    config: {
      enabled: has("enabled") ? r.enabled : QUIET_HOURS_DEFAULTS.enabled,
      start, end, startMin, endMin,
      exemptSquads: [...new Set(exempt.map((s) => s.trim().toLowerCase()).filter(Boolean))],
      until, untilMs,
    },
  };
}

const settingsFile = (env = process.env) => join(String(env?.VIBESQUAD_HOME ?? "").trim() || join(homedir(), ".vibesquad"), "settings.json");

/**
 * Read the gate config from settings.json. { config } on success (defaults when nothing is set), { config: null, warning }
 * when the file or the block is unreadable (gate off, fail open).
 */
export function readQuietHoursConfig({ env = process.env, file = settingsFile(env) } = {}) {
  const res = readJsonFileWithBom(file, { label: "~/.vibesquad/settings.json", fallback: null, recordWarning: false, rewriteBom: false });
  if (!res.exists) return normalizeQuietHours(undefined);
  const why = !res.ok ? res.error : !isObj(res.data) ? "settings.json is not a JSON object" : res.data.runner !== undefined && !isObj(res.data.runner) ? "settings.json runner is not an object" : "";
  if (why) return { config: null, warning: `quiet hours gate OFF (fail open): ${why}` };
  const out = normalizeQuietHours(res.data.runner?.quietHours);
  return out.error ? { config: null, warning: `quiet hours gate OFF (fail open): ${out.error} (${QUIET_HOURS_KEY})` } : out;
}

/** True when `nowMs` falls in [start, end) UTC; start > end wraps past midnight; start == end is empty. */
export function inQuietWindow(nowMs, startMin, endMin) {
  if (startMin === endMin) return false;
  const d = new Date(nowMs);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return startMin < endMin ? m >= startMin && m < endMin : m >= startMin || m < endMin;
}

/** Whether the gate refuses spawns now: { active, reason } with reason disabled | expired | outside-window | in-window. */
export function quietHoursActive(config, nowMs = Date.now()) {
  if (!config) return { active: false, reason: "unreadable" };
  if (!config.enabled) return { active: false, reason: "disabled" };
  if (config.untilMs !== null && nowMs >= config.untilMs) return { active: false, reason: "expired" };
  if (!inQuietWindow(nowMs, config.startMin, config.endMin)) return { active: false, reason: "outside-window" };
  return { active: true, reason: "in-window" };
}

const ET = "America/New_York";
/** A UTC "HH:MM" on `refMs`'s UTC date as an ET clock ("11 PM", "11:30 PM"): EST/EDT follows the date. */
function etClockOf(hhmm, refMs) {
  const d = new Date(refMs);
  const [h, m] = hhmm.split(":").map(Number);
  const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: ET, hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(at);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
  const min = get("minute");
  return `${get("hour")}${min && min !== "00" ? `:${min}` : ""} ${get("dayPeriod").toUpperCase()}`;
}
function etDateClock(ms) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: ET, month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(ms);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
  const min = get("minute");
  return `${get("month")}-${get("day")} ${get("hour")}${min && min !== "00" ? `:${min}` : ""} ${get("dayPeriod").toUpperCase()} ET`;
}

/** The refusal text: the window in ET and UTC, the expiry, the Squad, and how the owner lifts it. */
export function quietHoursText(config, { squad = "", nowMs = Date.now() } = {}) {
  const win = `${etClockOf(config.start, nowMs)}-${etClockOf(config.end, nowMs)} ET (${config.start}Z-${config.end}Z)`;
  const until = config.untilMs === null ? "" : ` until ${etDateClock(config.untilMs)} (${new Date(config.untilMs).toISOString().slice(0, 16)}Z)`;
  return `quiet hours ${win}${until}: no new spawns for Squad ${squad || "(none)"}; in-flight runs continue. Owner lifts it: ${QUIET_HOURS_KEY}.enabled=false (idea-2153).`;
}

/** VS_QUIET_HOURS=off|0|false: the process-wide off switch. */
export function quietHoursSwitchedOff(processEnv = process.env) {
  return ["off", "0", "false"].includes(String(processEnv?.VS_QUIET_HOURS ?? "").trim().toLowerCase());
}

const WARNED_PER_FILE_MAX = 16;
const warned = new Map(); // config file -> the distinct warnings already logged for it (idea-4046: A,B,A,B warns twice, not four times; capped per file)
/**
 * The refusal text for a spawn from `squad` now, or "" when allowed. `exempt` is the caller check (owner, hub, lead
 * spawn) done by the caller. An unreadable config warns once per distinct message and allows (fail open).
 */
export function quietHoursRefusal({ squad = "", exempt = false, nowMs = Date.now(), env = process.env, file, warn = (m) => console.warn(m), processEnv = process.env } = {}) {
  if (exempt || quietHoursSwitchedOff(processEnv)) return "";
  const key = file ?? settingsFile(env);
  const { config, warning } = readQuietHoursConfig({ env, ...(file ? { file } : {}) });
  if (!config) {
    const seen = warned.get(key) ?? warned.set(key, new Set()).get(key);
    if (warning && !seen.has(warning)) {
      if (seen.size >= WARNED_PER_FILE_MAX) seen.delete(seen.values().next().value);
      seen.add(warning);
      try { warn(warning); } catch { /* a warning never blocks a spawn */ }
    }
    return "";
  }
  warned.delete(key); // a good read of this file ends its problem: the same breakage later is reported again (idea-2247)
  if (!quietHoursActive(config, nowMs).active) return "";
  if (config.exemptSquads.includes(String(squad ?? "").trim().toLowerCase())) return "";
  return quietHoursText(config, { squad, nowMs });
}

/** Tests: forget which warnings were already logged. */
export function resetQuietHoursWarnings() {
  warned.clear();
}

// Synchronous read-modify-rename under the toggle's registry lock. Preserve even
// the spelling and ordering of unrelated entries in the owner's raw settings.
export function prepareQuietHoursExemption(teamId, enabled, { file = settingsFile() } = {}) {
  if (typeof teamId !== "string" || !/^[a-z0-9_-]+$/i.test(teamId) || typeof enabled !== "boolean") {
    throw new Error("Invalid exemption");
  }
  const { ok, data } = readJsonFileWithBom(file, { fallback: {}, rewriteBom: false });
  if (!ok || !isObj(data) || (data.runner !== undefined && !isObj(data.runner))) throw new Error("Invalid settings");
  const raw = data.runner?.quietHours;
  const { config, error } = normalizeQuietHours(raw);
  if (error) throw new Error(error);
  const id = teamId.toLowerCase();
  if (config.exemptSquads.includes(id) === enabled) return null;
  const existing = raw?.exemptSquads ?? QUIET_HOURS_DEFAULTS.exemptSquads;
  const exemptSquads = enabled ? [...existing, id] : existing.filter(s => s.trim().toLowerCase() !== id);
  return () => writeSettingsAtomic(file, { ...data, runner: { ...data.runner, quietHours: { ...raw, exemptSquads } } });
}
