// idea-347: server-side restart coordination. The Overlord used to hold the drain-ask -> wait-for-drained -> fire-restart
// timer in its own turn; a dead session missed the window (11-18 03:30Z, 18:42Z). `vs restart request <tip>` now records a
// durable request in <VIBESQUAD_HOME>/restart-request.json and this module's server loop drives it:
//
//   requested --(live leads listed, drain asks sent)--> draining
//   draining  --(every asked lead drained or gone, runner holds none of their work)--> ready
//   draining  --(deadline passed: laggards logged)--> ready (aborted if a full suite still holds the slot)
//   ready     --(firedAt persisted BEFORE the launch: one fire per request, also across a server restart)--> firing
//   firing    --(restart-<ts>.json ok)--> done (restart-done logged + sent) | (refused / deferred / failed / no result)--> aborted
//
// A drain is a team-log `vs log restart-feedback 'drained restart <tip>'` (a bare 'drained restart' logged after the request
// counts too; another tip does not). The fire runs the existing `vs restart` path as the owner's shell (the same path and
// identity scripts/restart-runtime.mjs uses for its done broadcast); this module never restarts anything itself.
// idea-369: each ask and `vs restart status` carry the runner's held background work (/health heldAgents + heldWork) per lead.
// idea-398: a request with `--needs build` (the Live-Needs token) runs the selected tip's sync-runtime (it rebuilds a stale
// dist, then copies the runtime) right before the `vs restart` launch, once the leads have drained. A sync that does not
// happen is never silent: the request logs `sync-skipped reason=...` (restart-feedback) and fires on the runtime as last synced.
// idea-402: auto-drain. A lead whose lane the runner holds no background work for (restart-coord laneHolders: the very check
// that gates a lead's own 'drained restart' log) is recorded as drained by the loop (asked[id].auto, source auto) and gets no
// drain prompt; re-checked every tick, so a prompted lead whose work finishes is drained without a turn. Fail safe:
// no fresh held list or agent list -> no auto-drain, the lead is asked as before.
// idea-1407: after a restart finishes (done or failed/refused), every lead drained for the request — logged drained,
// auto-drained leads that are alive after the restart, and deadline laggards — gets a wake (idempotent, never double-waking).
// Dead/archived leads (gone before the restart and still archived, or archived after) are not resurrected; they are reported
// in restart-done's woken/skipped counts with reasons.
// idea-2525 / idea-2546: requests drain immediately after a quiet period, or queue until 15 min after the last success.
//   --urgent bypasses the cooldown, retaining the normal drain and suite guard.
//   idle/terminal + --window -> queued, no asks, hold or running deadline until windowAt (idea-674)
//   queued window + --window -> fold, keep the window and longest duration. Abort sends no lead message.
//   queued + eligible immediate request or scheduled time arrives -> requested with a fresh deadline
//   requested/draining + immediate -> fold in place, keep acknowledgments and never extend the deadline
//   ready/firing + immediate -> create or fold current.next (chained, no drain or deadline yet)
//   done -> atomically archive and hand off to next, applying the cooldown. Aborted -> cancel next too.
//   --window during an active drain/fire -> conflict. Never restart deferred work early or delay an active drain.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { withFileLock, withFileLockSync } from "./file-lock.mjs";
import { liveFullSuite, suiteDescription } from "../cli/suite-slot.mjs";
import { pidAlive, readLock } from "../runner/lock.mjs";
import { runtimeDir as runtimeDirOf } from "./runtime-dir.mjs";
import { checkStampAgainstTip, readBuildStamp } from "./stale-runtime.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import { execOffLoop } from "./git-spawn.mjs";
import { linesFromEndSync } from "./log-tail.mjs";
import { hasStudioSlotPressure } from "./studio-allocator.mjs";
import { isWorkWakeBlocked, projectPause, wakeState } from "./studio-scheduler.mjs";
import { loadRegistry } from "./registry-resolve.mjs";
export { reconcileRestartWithWork, reconcileRestartWithCommitments, planUnattendedLeadReconstruction, WARM_SESSION_MIN_IDLE_MS } from "./restart-coord.mjs";
import { admitRunnerDrain, buildHolderIndex, conferenceDescription, coversFull, coversServer, detectRunnerState, DRAIN_ADMIT_INTERVAL_MS, DRAIN_GATE_MAX_REDISCOVERY_ATTEMPTS, DRAIN_GATE_REDISCOVERY_MAX_MS, handleDrainAdmission, matchesProgressForRequest, matchesWorkScope, matchRestartResult, ownerGone, planUnattendedLeadReconstruction, readRestartResults, reconcileRestartWithCommitments, reconcileRestartWithWork, REQUEST_ID_RE, RESTART_GATE_DEFAULT_TTL_MS, RESTART_GATE_MAX_TTL_MS, DONE_TEXT, DRAINED_TEXT, DRAIN_LOG_SLACK_MS, doneText, heldCmdRedacted, heldShells, holderLeads, laneHolders, liveConferenceRounds } from "./restart-coord.mjs";
import { runnerRestartNeeded } from "./runner-closure.mjs";
import { commitmentLedgerPath } from "./commitments.mjs";
import { readPreview } from "./branch-preview.mjs";
import { redactHostPathTokens } from "./redact-host-paths.mjs";
import { asleepTeamIds, isLiveAgent, loadTeamsRegistry, normalizeRoleLabel, readTeamsConfig, resolveAgentIdentity, resolveLeadWinner, whoCandidate } from "./identity.mjs";
import { toAgent } from "./backend/runner-backend.mjs";
import { listWatches } from "./watch-sets.mjs";

export const REQUEST_FILE = "restart-request.json";
export const STATES = Object.freeze(["chained", "queued", "requested", "draining", "ready", "firing", "done", "aborted"]);
export const TERMINAL = new Set(["done", "aborted"]);
export const DEFAULT_DEADLINE_MIN = 30;
export const MAX_DEADLINE_MIN = 240;
export const TICK_MS = 15_000;
/**
 * idea-1846: cap how many new drain asks go out in a single wave per restart request,
 * staggering the rest across subsequent waves so a 60+ lead restart never triggers a simultaneous wake storm.
 * Quiet auto-drains send zero prompts and hold nothing, so they complete immediately without capping.
 */
export const DEFAULT_AUTO_DRAIN_CAP = 10;
export const DEFAULT_AUTO_DRAIN_STAGGER_MS = TICK_MS;
const MAX_AUTO_DRAIN_CAP = 500;
const MAX_AUTO_DRAIN_STAGGER_MS = 600_000;
const RESTART_COOLDOWN_MS = 15 * 60_000;

export function parseAutoDrainCap(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_AUTO_DRAIN_CAP ? n : DEFAULT_AUTO_DRAIN_CAP;
}
export function autoDrainCapOf(env = process.env) {
  return parseAutoDrainCap(env?.VS_RESTART_AUTO_DRAIN_CAP);
}
export function parseAutoDrainStaggerMs(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_AUTO_DRAIN_STAGGER_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= MAX_AUTO_DRAIN_STAGGER_MS ? n : DEFAULT_AUTO_DRAIN_STAGGER_MS;
}
export function autoDrainStaggerMsOf(env = process.env) {
  return parseAutoDrainStaggerMs(env?.VS_RESTART_AUTO_DRAIN_STAGGER_MS);
}
/**
 * idea-476 (1): while a request is open the loop holds the runner's request drain (runner POST /drain/request), so NEW
 * background shells are refused from the drain ask on, not only once vs restart runs. Refreshed every tick with this TTL:
 * a server that dies stops refreshing and the drain lapses within it, never blocking background work for the whole deadline.
 */
export const REQUEST_DRAIN_TTL_MS = 5 * 60_000;

/** idea-674: the fixed daily UTC restart windows a --window request waits for (override: VS_RESTART_WINDOWS="HH:MM,HH:MM"). */
export const DEFAULT_WINDOWS_UTC = Object.freeze(["13:00", "21:00"]);
const WINDOW_RE = /^(\d{1,2}):(\d{2})$/;
const DAY_MS = 86_400_000;

/**
 * Comma-separated `HH:MM` UTC times -> sorted, de-duplicated ["HH:MM", ...], or null when empty or any entry is not a valid
 * time (the caller then falls back to DEFAULT_WINDOWS_UTC: a typo never disables or scrambles the windows).
 */
export function parseRestartWindows(raw) {
  const parts = (Array.isArray(raw) ? raw : String(raw ?? "").split(",")).map((x) => String(x ?? "").trim()).filter(Boolean);
  if (!parts.length || parts.length > 24) return null;
  const out = new Set();
  for (const p of parts) {
    const m = WINDOW_RE.exec(p);
    if (!m) return null;
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59) return null;
    out.add(`${String(h).padStart(2, "0")}:${m[2]}`);
  }
  return [...out].sort();
}

/** The windows in force: VS_RESTART_WINDOWS when it parses, else DEFAULT_WINDOWS_UTC. */
export function restartWindows(env = process.env) {
  return parseRestartWindows(env?.VS_RESTART_WINDOWS) ?? [...DEFAULT_WINDOWS_UTC];
}

/** The next window strictly after `now` (ms since epoch, UTC). An invalid `windows` list falls back to DEFAULT_WINDOWS_UTC. */
export function nextRestartWindow(now = Date.now(), windows = DEFAULT_WINDOWS_UTC) {
  const list = parseRestartWindows(windows) ?? [...DEFAULT_WINDOWS_UTC];
  const d = new Date(now);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (const off of [0, 1]) {
    for (const w of list) {
      const [h, m] = w.split(":").map(Number);
      const t = day + off * DAY_MS + h * 3600_000 + m * 60_000;
      if (t > now) return t;
    }
  }
  /* c8 ignore next */ throw new Error("nextRestartWindow: no window"); // unreachable: tomorrow's first window is > now
}

/** Live-Needs token lists merged, de-duplicated (first spelling kept); `a` returned unchanged when `b` adds nothing. */
export function mergeNeeds(a, b) {
  const toks = (x) => String(x ?? "").split(/[\s,]+/).map((t) => t.trim()).filter(Boolean);
  const have = toks(a);
  const seen = new Set(have.map((t) => t.toLowerCase()));
  const add = toks(b).filter((t) => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  return add.length ? [...have, ...add].join(",") : String(a ?? "");
}
/** A fired request whose vs restart launch was never recorded (a server crash between firedAt and the launch) holds the drain this long at most. */
export const FIRING_DRAIN_MAX_MS = 15 * 60_000;

/**
 * idea-476 (1): whether the runner's request drain should be held for `req` now. Queued (idea-674): no. Open (requested, draining, ready): yes.
 * Firing: only until the vs restart launch is recorded (vs restart then holds its own drain, POST /drain, from its first
 * seconds), and never past FIRING_DRAIN_MAX_MS after the fire, so a fire that never launched cannot hold background work
 * for FIRING_TIMEOUT_MS. Done, aborted, no request: no.
 */
export function requestHoldsDrain(req, now = Date.now()) {
  if (!req || TERMINAL.has(req.state)) return false;
  if (req.state === "queued" || req.state === "chained") return false; // idea-674: nothing is held (no drain, no asks) before the window opens
  if (req.mode === "server-only") return false; // Calm Restarts U3: zero-drain server-only fast path never holds runner drain
  if (req.state !== "firing") return true;
  if (req.launch && !req.launch.pending) return false;
  const fired = Date.parse(req.firedAt ?? "");
  return Number.isFinite(fired) && now - fired < FIRING_DRAIN_MAX_MS;
}
/** A fired request with no restart-<ts>.json after this long is aborted (restart-runtime's own drain wait tops out at 2h). */
export const FIRING_TIMEOUT_MS = 3 * 3600_000;
/** A restart result counts for a request when it started no earlier than this before the fire (clock skew between processes). */
const RESULT_SLACK_MS = 60_000;
const EVENTS_MAX = 40;
const HISTORY_MAX = 10;
export const TIP_RE = /^[A-Za-z0-9][\w./-]{0,63}$/;
const DRAINED_RE = /^restart-feedback:\s*drained restart\b\s*([^\s,;'"]*)/i;

const vsHomeOf = (home) => path.resolve(home || process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"));
const runnerHomeOf = (home) => path.join(vsHomeOf(home), "runner");
export const requestPath = (home) => path.join(vsHomeOf(home), REQUEST_FILE);
const iso = (ms) => new Date(ms).toISOString();
const clean = (t, cap = 80) => String(t ?? "").replace(/[^\w .,:;=/@%+~#()[\]{}<>|&*?!$-]+/g, " ").replace(/\s+/g, " ").trim().slice(-cap);
/** clean() keeping the HEAD (a message whose important part comes first), cut with '...'. */
const cleanHead = (t, cap) => fitLog(clean(t, Infinity), cap);
/** clean() keeping the TAIL with a cut-into first word dropped (no half word or path fragment at the head). */
const cleanTail = (t, cap) => { const c = clean(t, Infinity); return c.length > cap ? c.slice(-cap).replace(/^\S*\s*/, "") : c; };
/** Cap for an abort reason: whole in vs restart status and the leads' send; the log line is cut again by fitLog. */
const ABORT_REASON_MAX = 900;

/**
 * idea-475: why a fired restart deferred. 11-21: the abort reason kept the deferral message's last 300 chars, which dropped
 * every lead and holder and cut the agent id mid-way ("deferred on background work: 95d4c3966a --background ..."), so four
 * restarts read as blocked by unowned shells. The record's `blocking` lines (owner first, then pid, age, command) lead now.
 */
export function deferredAbortReason(r) {
  const d = r?.deferred;
  if (d?.suite) return cleanHead(`the restart deferred on ${suiteDescription(d.suite)}`, ABORT_REASON_MAX);
  if (Array.isArray(d?.conferences) && d.conferences.length) return cleanHead(`the restart deferred on ${conferenceDescription(d.conferences)}`, ABORT_REASON_MAX);
  if (d?.reason === "restart-gate" || d?.gateClosed) {
    const detail = clean(d.error ?? r?.errors?.[0] ?? "restart gate is closed", 240);
    return cleanHead(redactHostPathTokens(`the restart deferred because the runner restart gate is closed (${detail}); nothing was stopped`), ABORT_REASON_MAX);
  }
  const lines = Array.isArray(d?.blocking) && d.blocking.length ? d.blocking
    : (d?.heldAgents ?? []).map((id) => {
      const lead = (d.leads ?? []).find((l) => (l.heldAgents ?? []).includes(id));
      const un = (d.unresolved ?? []).find((u) => u.agentId === id);
      return `${id}${lead ? ` (${lead.team}/${lead.lane}, lead ${lead.leadId}${lead.leadTitle ? ` ${lead.leadTitle}` : ""})` : un ? ` NO OWNER (${un.reason})` : ""}`;
    });
  const head = lines.length ? `blocking: ${lines.join(" | ")}` : (r?.errors?.[0] ?? "no error recorded");
  return cleanHead(redactHostPathTokens(`the restart deferred on background work: ${head}`), ABORT_REASON_MAX); // R2: abort reasons go to the team log and leads' sends
}

// ---- the file -------------------------------------------------------------------------------------------------------

function readDoc(file) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return { version: 1, current: null, history: [] };
    throw e;
  }
  const doc = JSON.parse(raw.replace(/^﻿/, ""));
  if (!doc || typeof doc !== "object") throw new Error(`${file}: not a restart request file`);
  const current = doc.current ?? null;
  const history = Array.isArray(doc.history) ? doc.history : [];
  // Older request files already record the finish time in the current request or history.
  const lastSuccessfulFinishedAt = doc.lastSuccessfulFinishedAt ?? [current, ...history].find((req) =>
    req?.state === "done" && req.result?.ok === true && Number.isFinite(Date.parse(req.result.finishedAt)))?.result.finishedAt;
  return { version: 1, current, history, lastSuccessfulFinishedAt };
}

const mutation = (file, fn) => (lock) => {
  const doc = readDoc(file);
  const before = JSON.stringify(doc);
  const out = fn(doc);
  if (JSON.stringify(doc) !== before) {
    lock?.assertOwned?.();
    writeFileAtomic(file, JSON.stringify(doc, null, 2) + "\n");
  }
  return out;
};
function mutateSync(home, fn) {
  const file = requestPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLockSync(file, mutation(file, fn));
}
function mutateAsync(home, fn) {
  const file = requestPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLock(file, mutation(file, fn));
}

/** The current (open or last finished) request, or null. */
export function readRestartRequest(home) {
  return readDoc(requestPath(home)).current;
}

// Suite-only gate. Sync must still run during a request. The runtime takes
// its lock before detection and holds it through stop, even without /health.
// Bound stale files by the existing firing timeout, including extended waits.
export function suiteStartBlocker(home, now = Date.now()) {
  const lock = readLock(path.join(vsHomeOf(home), "restart-runtime.lock"));
  if (lock && now - lock.at < FIRING_TIMEOUT_MS && pidAlive(lock.pid)) return `restart pid ${lock.pid}`;
  let req;
  try { req = readRestartRequest(home); } catch { return null; }
  if (!requestHoldsDrain(req, now)) return null;
  if (req.state !== "firing" && !(now < Date.parse(req.deadline))) return null;
  return `restart request ${req.id}`;
}

/**
 * Record a request (the CLI's `vs restart request`; the caller gate is the CLI's). `requestedBy` is the Overlord's agent id
 * or "owner"; team/lane are where restart-feedback lines are logged.
 * Returns the affected request, including a chained successor when the current tip is frozen.
 */
export function createRestartRequest(home, { tip, requestedBy, team = "", lane = "", needs = "", deadlineMin = DEFAULT_DEADLINE_MIN, scope = "all", window = false, urgent = false, forceFull = false, reason = "", windows, now = Date.now(), env = process.env, stamp = undefined } = {}) {
  if (scope !== "all" && scope !== "team") throw new Error("vs restart request: scope must be all or team");
  const t = String(tip ?? "").trim();
  if (!TIP_RE.test(t)) throw new Error(`vs restart request: <tip> must be a commit or branch name (letters, digits, . _ / -), got ${JSON.stringify(String(tip ?? ""))}`);
  const min = Number(deadlineMin);
  if (!Number.isInteger(min) || min < 1 || min > MAX_DEADLINE_MIN) throw new Error(`vs restart request: --deadline must be whole minutes, 1-${MAX_DEADLINE_MIN}`);
  const need = String(needs ?? "").trim();
  if (need && !/^[\w,.\s-]{1,120}$/.test(need)) throw new Error("vs restart request: --needs takes Live-Needs tokens (e.g. server-restart,runner-restart)");
  const wantForceFull = Boolean(forceFull);
  // idea-1370 / idea-1406 / Calm Restarts S3 (RC1): if the runtime build-stamp commit differs from the requested tip,
  // mark `req.autoBuild = true` (never mutating `req.needs`) so the restart never fires on a stale runtime while keeping
  // caller-declared `req.needs` distinguishable from auto-triggered builds.
  let autoBuild = false;
  let autoBuildNote = "";
  const curStamp = stamp !== undefined ? stamp : readBuildStamp(runtimeDirOf(env));
  const stampCheck = checkStampAgainstTip(curStamp, t);
  if (stampCheck.checked && !stampCheck.match && !needsBuild(need)) {
    autoBuild = true;
    autoBuildNote = `marked autoBuild (runtime build-stamp ${stampCheck.stampCommit.slice(0, 7)} != tip ${t})`;
  }
  const why = clean(reason, 200);
  const by = String(requestedBy || "owner");
  return mutateSync(home, (doc) => {
    const at = iso(now);
    const current = doc.current;
    const active = current && !TERMINAL.has(current.state);
    const chain = active && (current.state === "ready" || current.state === "firing");
    if (active && window && (current.state !== "queued" || current.cooldownUntil)) {
      throw Object.assign(new Error(`vs restart request: cannot schedule --window while ${current.id} is ${current.state}. Retry after it closes.`), { status: 409 });
    }
    // idea-2631: a second request for the same target commit already being restarted to (ready/firing)
    // joins the in-flight request instead of chaining a second full drain, unless it needs more (build,
    // runner-restart, wider scope, or --force-full over an in-flight server-only) or targets a different commit.
    const buildCovered = !autoBuild || needsBuild(current?.needs) || Boolean(current?.autoBuild);
    const modeCovered = !wantForceFull || current?.mode !== "server-only";
    if (chain && sameTargetCommit(t, current.tip) && needsCoveredBy(current.needs, need) && buildCovered && modeCovered && scopeCoveredBy(current, { scope, team: String(team ?? "") })) {
      recordExtraRequester(current, by);
      event(current, at, `joined by ${by} (same tip ${t}, already ${current.state})`);
      if (why) event(current, at, `reason from ${by} for ${t}: ${why}`);
      return current;
    }
    const cooldown = window || urgent ? null : cooldownEnd(doc.lastSuccessfulFinishedAt, now);
    let req = chain ? current.next : active ? current : null;
    if (req) {
      foldInto(req, { tip: t, by, team: String(team ?? ""), needs: need, autoBuild, forceFull: wantForceFull, scope, at });
      const holdingCooldown = !urgent && (cooldown !== null || now < Date.parse(req.cooldownUntil));
      if (req.state === "queued" && !window && !holdingCooldown) {
        req.promotedAt = at;
        req.deadlineMin = min;
        startDrain(req, now);
        event(req, at, `promoted from queued (${queueLabel(req)} ${queuedUntil(req)}), draining now (deadline ${min} min)`);
      } else if (req.state === "queued") {
        req.deadlineMin = Math.max(Number(req.deadlineMin) || DEFAULT_DEADLINE_MIN, min);
        if (!window && cooldown && !req.cooldownUntil) queueDrain(req, cooldown, "cooldownUntil", now);
        else req.deadline = iso(Date.parse(queuedUntil(req)) + req.deadlineMin * 60_000);
      } else if (req.state === "chained") {
        req.deadlineMin = Math.min(req.deadlineMin, min);
      } else if (req.state === "requested" || req.state === "draining") {
        req.deadline = iso(Math.min(Date.parse(req.deadline), now + min * 60_000));
      } else {
        throw new Error(`vs restart request: unexpected request state ${req.state}`);
      }
    } else {
      req = {
        id: `rr-${at.replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(2).toString("hex")}`,
        tip: t, tips: [t], requestedBy: by, team: String(team ?? ""), lane: String(lane ?? ""),
        needs: need, ...(autoBuild ? { autoBuild: true } : {}), ...(wantForceFull ? { forceFull: true } : {}), scope, createdAt: at, deadlineMin: min,
        asked: {}, drained: {}, gone: {}, held: null,
        urgent: !window, // legacy JSON field for immediate requests
      };
      if (chain) {
        req.state = "chained";
        req.afterId = current.id;
        current.next = req;
        event(req, at, `chained by ${by} after ${current.id}`);
      } else {
        if (current) archive(doc);
        doc.current = req;
        if (window) {
          queueDrain(req, nextRestartWindow(now, windows ?? restartWindows(env)), "windowAt", now);
        } else if (cooldown) {
          queueDrain(req, cooldown, "cooldownUntil", now);
        } else {
          startDrain(req, now);
          event(req, at, `requested by ${by} (deadline ${min} min)`);
        }
      }
    }
    if (req.state === "chained" && urgent) req.bypassCooldown = true;
    if (why) {
      req.reason = why;
      if (!window) req.urgentReason = why;
      event(req, at, `reason from ${by} for ${t}: ${why}`);
    }
    if (autoBuildNote) event(req, at, autoBuildNote);
    return req;
  });
}

function archive(doc) {
  doc.history = [doc.current, ...doc.history].slice(0, HISTORY_MAX);
}

const queuedUntil = (req) => req.cooldownUntil ?? req.windowAt;
const queueLabel = (req) => req.cooldownUntil ? "cooldown until" : "window";
const queueDue = (req, now) => req.state !== "queued" || !(now < Date.parse(queuedUntil(req) ?? ""));

function cooldownEnd(finishedAt, now) {
  const end = Date.parse(finishedAt ?? "") + RESTART_COOLDOWN_MS;
  return now < end ? end : null;
}

function queueDrain(req, until, field, now) {
  req.state = "queued";
  req.urgent = false;
  req[field] = iso(until);
  if (field === "cooldownUntil") delete req.windowAt;
  req.deadline = iso(until + req.deadlineMin * 60_000);
  event(req, iso(now), `queued for restart ${queueLabel(req)} ${queuedUntil(req)} (drain deadline ${req.deadlineMin} min after it)`);
}

function startDrain(req, now) {
  req.state = "requested";
  req.urgent = true;
  req.requestedAt = iso(now);
  req.deadline = iso(now + req.deadlineMin * 60_000);
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/;

function sameTargetCommit(a, b) {
  const x = String(a ?? "").trim().toLowerCase();
  const y = String(b ?? "").trim().toLowerCase();
  if (!HEX_SHA_RE.test(x) || !HEX_SHA_RE.test(y)) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

function needsCoveredBy(have, want) {
  return mergeNeeds(have, want) === String(have ?? "");
}

function scopeCoveredBy(cur, { scope, team }) {
  if (cur.scope === "all") return true;
  if (scope === "all") return false;
  return !team || team === cur.team;
}

function recordExtraRequester(req, by) {
  if (!by || by === "owner" || by === req.requestedBy) return;
  req.requesters = Array.isArray(req.requesters) ? req.requesters : [];
  if (!req.requesters.includes(by)) req.requesters.push(by);
}

function foldInto(cur, { tip, by, team, needs, autoBuild = false, forceFull = false, scope, at }) {
  const before = cur.tip;
  cur.tips = Array.isArray(cur.tips) && cur.tips.length ? cur.tips : [cur.tip];
  if (!cur.tips.includes(tip)) cur.tips.push(tip);
  cur.tip = tip;
  recordExtraRequester(cur, by);
  const merged = mergeNeeds(cur.needs, needs);
  if (autoBuild && !needsBuild(merged)) cur.autoBuild = true;
  if (forceFull) cur.forceFull = true;
  const widen = cur.scope === "team" && (scope === "all" || (team && team !== cur.team));
  if (widen) cur.scope = "all";
  event(cur, at, `tip ${tip} folded in by ${by}${tip === before ? " (same tip)" : ` (was ${before})`}${merged !== cur.needs ? `, needs now ${merged}` : ""}${forceFull ? ", force-full" : ""}${widen ? ", scope widened to all Squads" : ""}`);
  cur.needs = merged;
}

/** `vs restart abort`: an open request that has not fired yet ends as aborted; the server loop tells the asked leads. */
export function abortRestartRequest(home, { by = "owner", reason = "", id = null, now = Date.now() } = {}) {
  return mutateSync(home, (doc) => {
    const cur = doc.current;
    if (!cur || TERMINAL.has(cur.state)) throw Object.assign(new Error("vs restart abort: no open restart request."), { code: "NONE", status: 409 });
    if (id && cur.id !== id) throw Object.assign(new Error("vs restart abort: that restart already ended."), { code: "MISMATCH", status: 409, req: cur });
    // idea-673: the CLI then aborts the fired script if it is still in its idle wait (controlWaitingScript).
    if (cur.state === "firing") throw Object.assign(new Error(`vs restart abort: ${cur.id} already fired vs restart at ${cur.firedAt}; it cannot be called back.`), { code: "FIRING", status: 409, req: cur });
    finishRequest(doc, cur, { state: "aborted", reason: `aborted by ${by}${reason ? `: ${clean(reason, 200)}` : ""}` }, { now, notify: false });
    return cur;
  });
}

/**
 * idea-673: `vs restart extend <min>` on an open request that has not fired: requested/draining push `deadline` out (from
 * the later of it and now), capped at MAX_DEADLINE_MIN after the drain started (requestedAt; older files: createdAt), so
 * repeated extends never hold the machine-wide drain open without bound; queued lengthens the drain that starts at its window.
 * Ready/firing/none: throws with `code` 'FIRING' / 'READY' / 'NONE' (the CLI then extends the waiting script, if any).
 */
export function extendRestartRequest(home, { by = "owner", minutes, now = Date.now() } = {}) {
  const min = Number(minutes);
  if (!Number.isInteger(min) || min < 1 || min > MAX_DEADLINE_MIN) throw new Error(`vs restart extend: <min> must be whole minutes, 1-${MAX_DEADLINE_MIN}`);
  return mutateSync(home, (doc) => {
    const cur = doc.current;
    const at = iso(now);
    if (!cur || TERMINAL.has(cur.state)) throw Object.assign(new Error("vs restart extend: no open restart request."), { code: "NONE", status: 409 });
    if (cur.state === "firing") throw Object.assign(new Error(`vs restart extend: ${cur.id} already fired vs restart at ${cur.firedAt}.`), { code: "FIRING", status: 409 });
    if (cur.state === "ready") throw Object.assign(new Error(`vs restart extend: ${cur.id} is ready and fires on the next tick; nothing to extend.`), { code: "READY", status: 409 });
    if (cur.state === "queued") {
      const before = Number(cur.deadlineMin) || DEFAULT_DEADLINE_MIN;
      cur.deadlineMin = Math.min(MAX_DEADLINE_MIN, before + min);
      cur.deadline = iso(Date.parse(queuedUntil(cur)) + cur.deadlineMin * 60_000);
      event(cur, at, `drain deadline extended by ${by}: ${before} -> ${cur.deadlineMin} min after the ${cur.cooldownUntil ? "cooldown" : "window"}`);
      return cur;
    }
    const before = cur.deadline;
    const start = Date.parse(cur.requestedAt ?? cur.createdAt ?? "");
    const cap = (Number.isFinite(start) ? start : now) + MAX_DEADLINE_MIN * 60_000;
    const to = Math.min(Math.max(Date.parse(before) || now, now) + min * 60_000, cap);
    if (!(to > (Date.parse(before) || 0)) || !(to > now)) throw new Error(`vs restart extend: ${cur.id}'s deadline ${before} is already at the ${MAX_DEADLINE_MIN} min cap (from its drain start ${iso(cap - MAX_DEADLINE_MIN * 60_000)}).`);
    cur.deadline = iso(to);
    event(cur, at, `deadline extended by ${by}: ${before} -> ${cur.deadline}`);
    return cur;
  });
}

/** idea-673: the running vs restart script's progress, any run (a request's fire or a direct vs restart), or null. */
export function readScriptProgress(home, { alive = pidAlive } = {}) {
  let p;
  try { p = JSON.parse(fs.readFileSync(path.join(vsHomeOf(home), PROGRESS_FILE), "utf8")); } catch { return null; }
  if (!p || typeof p !== "object" || !Number.isInteger(p.pid) || p.pid <= 0) return null;
  let up = false;
  try { up = Boolean(alive(p.pid)); } catch { up = true; } // unknown: never read as dead
  return { ...p, alive: up };
}

/** scripts/restart-runtime.mjs CONTROL_FILE: read on each poll of its idle wait, for its own pid only. */
export const CONTROL_FILE = "vs-restart-control.json";
/** scripts/restart-runtime.mjs CONTROL_ACK_FILE: positive ack written when the helper consumes a control before the point of no return. */
export const CONTROL_ACK_FILE = "vs-restart-control-ack.json";
/**
 * scripts/restart-runtime.mjs EXTEND_MAX_MS: how far after the script's start its wait may be pushed. Anchored to the start
 * (not now), so repeated extends stay well under FIRING_TIMEOUT_MS from the fire and the request never times out on a script
 * that is still waiting.
 */
export const SCRIPT_EXTEND_MAX_MS = 2 * 3600_000;

/**
 * idea-673: extend or abort a vs restart script still in its idle wait (`kind` 'extend' with `minutes`, or 'abort' with
 * `reason`). Refused unless its progress says waiting and its pid is alive: past the wait it is stopping and relaunching,
 * which is never cut halfway. With `req` (a firing request) the script must be that fire's. -> { pid, nonce, extendUntil? }.
 */
export function controlWaitingScript(home, { kind, by = "owner", minutes, reason = "", req = null, now = Date.now(), alive = pidAlive } = {}) {
  const p = req ? readRestartProgress(home, req, { alive }) : readScriptProgress(home, { alive });
  const verb = kind === "abort" ? "abort" : "extend";
  if (!p) throw new Error(`vs restart ${verb}: no running vs restart${req ? ` for ${req.id}` : ""} reports its progress; nothing to ${verb}.`);
  if (!p.alive) throw new Error(`vs restart ${verb}: the vs restart script (pid ${p.pid}) has exited (last phase ${p.phase ?? "?"}).`);
  if (p.phase !== "waiting") throw new Error(`vs restart ${verb}: the vs restart script (pid ${p.pid}) is past its idle wait (${p.phase ?? "?"}); a stop or relaunch is never cut halfway.`);
  const nonce = randomBytes(6).toString("hex");
  const rec = { pid: p.pid, nonce, by, at: iso(now) };
  if (kind === "abort") rec.abort = { reason: clean(reason, 200) };
  else {
    const min = Number(minutes);
    if (!Number.isInteger(min) || min < 1 || min > SCRIPT_EXTEND_MAX_MS / 60_000) throw new Error(`vs restart extend: while vs restart waits, <min> must be whole minutes, 1-${SCRIPT_EXTEND_MAX_MS / 60_000}`);
    const from = Math.max(Date.parse(p.waitDeadline ?? "") || now, now);
    const start = Date.parse(p.startedAt ?? "");
    const cap = (Number.isFinite(start) ? start : now) + SCRIPT_EXTEND_MAX_MS;
    rec.extendUntil = Math.min(from + min * 60_000, cap);
    if (!(rec.extendUntil > from)) throw new Error(`vs restart extend: the vs restart script (pid ${p.pid}) already waits to ${p.waitDeadline ?? "?"}, the ${SCRIPT_EXTEND_MAX_MS / 60_000} min cap from its start ${iso(cap - SCRIPT_EXTEND_MAX_MS)}.`);
  }
  writeFileAtomic(path.join(vsHomeOf(home), CONTROL_FILE), JSON.stringify(rec));
  return { pid: p.pid, nonce, kind, ...(rec.extendUntil ? { extendUntil: rec.extendUntil } : {}) };
}

/** Read the helper's positive control acknowledgment marker (written when it reads a control before leaving idle wait). */
export function readControlAck(home) {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(vsHomeOf(home), CONTROL_ACK_FILE), "utf8"));
    return a && typeof a === "object" && Number.isInteger(a.pid) && typeof a.nonce === "string" ? a : null;
  } catch { return null; }
}

/**
 * idea-673: whether the script acknowledged a control (`confirmed: true` only when the helper wrote the matching nonce
 * in CONTROL_ACK_FILE or progress.control), or moved past the wait / exited (`acked: true, confirmed: false`).
 */
export function controlAcked(home, ctl, { alive = pidAlive } = {}) {
  const p = readScriptProgress(home, { alive });
  const ackRec = readControlAck(home);
  const kindOk = (k) => !ctl.kind || !k || k === ctl.kind;
  const ackMatches = Boolean(ackRec && ackRec.pid === ctl.pid && ackRec.nonce === ctl.nonce && kindOk(ackRec.kind));
  const progMatches = Boolean(p && p.pid === ctl.pid && p.control?.nonce === ctl.nonce && kindOk(p.control?.kind));
  if (ackMatches || progMatches) return { acked: true, confirmed: true, progress: p, ack: ackRec };
  if (!p || p.pid !== ctl.pid) return { acked: true, confirmed: false, progress: p, ack: ackRec };
  return { acked: !p.alive || p.phase !== "waiting", confirmed: false, progress: p, ack: ackRec };
}

// ---- inputs ---------------------------------------------------------------------------------------------------------

/**
 * Every live lead, one per lane the `vs who lead` way (whoCandidate + resolveLeadWinner; a CONFLICT lane lists each
 * contender). Accepts the runner's raw /agents records or toAgent() rows. [{ leadId, team, lane, title }].
 */
const isAgentRunningTurn = (a, raw = a) =>
  RUNNING.has(String(a?.status ?? "").toLowerCase()) ||
  Boolean(a?.queued) ||
  Number(raw?.inflight) > 0;

const isAgentInflight = (a, raw = a) =>
  isAgentRunningTurn(a, raw) || Boolean(a?.bgHeld);

/**
 * Merge actively running agents (in-flight turns, queued turns, bgHeld, or raw inflight > 0) into the runner's
 * background-shell held list `{ ids, work }`. Includes still-running `role=former-lead` agents (relabeled, not
 * archived/exited, so `ownerGone(a)` is null). Excludes archived/exited (`ownerGone`) and internal agents.
 * Preserves existing shell entries from `held.work` (and unprobed `[]` entries for idle `bgHeld`-only holds);
 * adds a synthetic active-turn entry for running turns so `heldShells` never mistakes an active turn for an unprobed hold.
 */
export function withRunningHolders(held, agents) {
  if (!held || !Array.isArray(held.ids) || !Array.isArray(agents)) return held;
  const ids = held.ids.map(String);
  const seen = new Set(ids);
  const hasWork = held.work && typeof held.work === "object" && !Array.isArray(held.work);
  const work = hasWork ? { ...held.work } : null;
  let changed = false;
  for (const raw of agents) {
    const a = raw && typeof raw === "object" && raw.meta && !raw.labels ? toAgent(raw) : raw;
    if (!a?.id || a.internal || ownerGone(a)) continue;
    const runningTurn = isAgentRunningTurn(a, raw);
    if (!runningTurn && !a.bgHeld) continue;
    const id = String(a.id);
    const alreadyHeld = seen.has(id);
    if (!alreadyHeld) {
      seen.add(id);
      ids.push(id);
      changed = true;
    }
    if (work && (!Array.isArray(work[id]) || !work[id].length)) {
      if (!runningTurn && alreadyHeld) continue; // keep unprobed [] for idle bgHeld-only holders (idea-604)
      const role = normalizeRoleLabel(a);
      const status = String(a.status ?? "").toLowerCase();
      const label = RUNNING.has(status) ? status : a.queued ? "queued" : runningTurn ? "running" : "bgHeld";
      const desc = runningTurn
        ? (role === "former-lead" ? `active turn (former-lead, ${label})` : `active turn (${label})`)
        : (role === "former-lead" ? "background work held (former-lead)" : "background work held");
      work[id] = [{ pid: null, cmd: desc }];
      changed = true;
    }
  }
  return changed ? { ids, work } : held;
}

export function liveLeads(agents, teams = loadTeamsRegistry()) {
  const rawList = Array.isArray(agents) ? agents : [];
  const busyLanes = new Set();
  const byLane = new Map();
  for (const raw of rawList) {
    const a = raw && typeof raw === "object" && raw.meta && !raw.labels ? toAgent(raw) : raw;
    if (!a || a.internal || ownerGone(a)) continue;
    const who = resolveAgentIdentity(a, { teams, cwd: a.cwd });
    if (who.isOrphan || !who.teamId || !who.laneId) continue;
    const key = `${who.teamId}/${who.laneId}`;
    if (isAgentInflight(a, raw)) busyLanes.add(key.toLowerCase());
    if (!isLiveAgent(a)) continue;
    if (whoCandidate(a, { teams, wantTeamId: who.teamId, wantLane: who.laneId })?.role !== "lead") continue;
    if (!byLane.has(key)) byLane.set(key, { team: who.teamId, lane: who.laneId, cands: [] });
    byLane.get(key).cands.push(a);
  }
  const out = [];
  for (const { team, lane, cands } of byLane.values()) {
    const r = resolveLeadWinner(cands);
    const picked = r.winner ? [r.winner] : r.conflict ? cands.filter((a) => (r.contenders ?? []).includes(a.id)) : [];
    const laneActive = busyLanes.has(`${team}/${lane}`.toLowerCase());
    for (const a of picked) {
      out.push({
        leadId: a.id,
        team,
        lane,
        title: String(a.title ?? a.name ?? "").split(" · ")[0].trim() || null,
        ...(laneActive ? { active: true } : {}),
      });
    }
  }
  return out;
}

/**
 * idea-604: a lead whose only lane holders have no shell listed yet (held until the runner's first after-turn probe, which
 * lands within the park grace) is not prompted at once: its ask waits this long for that probe, which usually comes back
 * clean (auto-drain). Still unprobed, or real shells, after it: asked. The lead counts as not drained meanwhile.
 */
export const UNPROBED_ASK_GRACE_MS = 60_000;

/**
 * The runner's /health body as the loop's held list { ids, work }, or null (unknown: nobody auto-drained). idea-604: an
 * unreported heldWork stays null (not {}), so heldShells reads it as "shells unknown", never as unprobed. Bug36 L2: a
 * held count the ids do not match is inconsistent and unknown (same rule as restart-runtime healthHeldTruth).
 */
export function heldListFromHealth(h) {
  if (!h || typeof h !== "object" || !Array.isArray(h.heldAgents)) return null;
  if (h.held !== undefined && h.held !== h.heldAgents.length) return null;
  return { ids: h.heldAgents, work: h.heldWork && typeof h.heldWork === "object" && !Array.isArray(h.heldWork) ? h.heldWork : null };
}

/**
 * idea-402: per live lead, may the server record its drain now? { ok: true } | { ok: false, ids, unprobedOnly } where
 * unprobedOnly = every holder has no shell listed yet (restart-coord heldShells, the same reading `vs restart` defers on;
 * no work map or no entry for a holder reads as shells). null = no verdicts (held list or agent list unknown): nobody is
 * auto-drained. `held` is the runner's raw { ids, work } (work null when the runner did not report heldWork).
 */
export function autoDrainVerdicts(leads, held, agents, teams = loadTeamsRegistry()) {
  if (!Array.isArray(leads) || !held || !Array.isArray(held.ids) || !Array.isArray(agents)) return null;
  const effectiveHeld = withRunningHolders(held, agents);
  // Bug36 M1: a held id with no record in `agents` (spawned since the list, or the archived list failed) is a shell of
  // unknown lane: laneHolders would read it as nobody's and auto-drain its own lead. Fail closed: no verdicts at all.
  const index = buildHolderIndex(agents, teams);
  const known = new Set(index.list.map((a) => String(a?.id ?? "")));
  if (effectiveHeld.ids.some((id) => !known.has(String(id)))) return null;
  const hl = effectiveHeld.ids.length ? holderLeads(effectiveHeld.ids, index.list, teams, index) : { leads: [], unresolved: [], gone: [], owners: {} };
  const out = {};
  for (const l of leads) {
    const b = laneHolders(l.leadId, { held: effectiveHeld, agents: index.list, teams, callerTeam: l.team, callerLane: l.lane, _index: index, _holderLeads: hl });
    if (b.refusal) continue; // unknown for this lead: asked
    out[l.leadId] = b.ids.length ? { ok: false, ids: b.ids, unprobedOnly: heldShells(effectiveHeld, b.ids).unprobedOnly } : { ok: true };
  }
  return out;
}

import { RUNNING } from "./running-states.mjs";
export { RUNNING };
/**
 * B11a: `leads` minus the leads of asleep Squads whose lane has nothing running (no running agent, no runner-held work), so
 * a sleeping Squad gets no drain ask (it counts as drained / gone) and is not woken to lift a hold. An asleep lane that still
 * runs something keeps its lead: sleep never kills, so that work must still drain before the restart.
 */
export function dropAsleepLeads(leads, agents, teams, asleep, held = null) {
  if (!Array.isArray(leads) || !asleep?.size) return leads;
  const rawList = Array.isArray(agents) ? agents : [];
  const busy = new Set();
  for (const raw of rawList) {
    const a = raw && typeof raw === "object" && raw.meta && !raw.labels ? toAgent(raw) : raw;
    if (!a || a.internal || ownerGone(a) || !isAgentInflight(a, raw)) continue;
    const who = resolveAgentIdentity(a, { teams, cwd: a.cwd });
    if (who.teamId && who.laneId) busy.add(`${who.teamId}/${who.laneId}`.toLowerCase());
  }
  return leads.filter((l) => {
    if (!asleep.has(String(l.team ?? "").toLowerCase())) return true;
    return busy.has(`${l.team}/${l.lane}`.toLowerCase()) || (held?.byLead?.[l.leadId]?.length ?? 0) > 0;
  });
}

/** The runner's held list ({ ids, work }) grouped by the holders' live leads (restart-coord holderLeads). */
export function heldByLead(held, agents, teams = loadTeamsRegistry()) {
  if (!held || !Array.isArray(held.ids)) return null;
  const effectiveHeld = withRunningHolders(held, agents);
  const { leads, unresolved, gone = [] } = holderLeads(effectiveHeld.ids, agents, teams);
  const work = effectiveHeld.work && typeof effectiveHeld.work === "object" ? effectiveHeld.work : {};
  const entry = (id) => ({ agentId: id, work: (work[id] ?? []).map((w) => ({ ...(w.pid != null ? { pid: w.pid } : {}), cmd: cleanTail(heldCmdRedacted(w.cmd || w.name), 80) })) }); // idea-475 R2: host paths redacted before the filter and cut
  return {
    byLead: Object.fromEntries(leads.map((l) => [l.leadId, l.heldAgents.map(entry)])),
    unresolved: unresolved.map((u) => ({ ...entry(u.agentId), reason: u.reason })),
    gone: gone.map((g) => ({ ...entry(g.agentId), reason: g.reason })), // idea-475: owner archived/exited, blocks no lead
  };
}

/**
 * idea-2945: the agent ids the runner holds live background work for, from a heldByLead() result: every holder grouped
 * under a live lead plus every unresolved one (no owner record, no lane: unknown counts as held), minus the requester's own
 * (vs restart never waits on it, idea-695) and minus shells whose owner is archived/exited (`gone`, idea-475). null when
 * the held list is unknown.
 */
export function liveHolderIds(held, requester = null) {
  if (!held || typeof held !== "object" || !held.byLead || typeof held.byLead !== "object") return null;
  const ids = [...Object.values(held.byLead).flat(), ...(Array.isArray(held.unresolved) ? held.unresolved : [])].map((h) => String(h?.agentId ?? h ?? ""));
  return [...new Set(ids)].filter((id) => id && id !== String(requester ?? ""));
}

/** Tip `token` from a drained line matches the request's tip: equal, or one a >= 7-char prefix of the other (short/long hash). */
export function tipMatches(token, tip) {
  const a = String(token ?? "").toLowerCase();
  const b = String(tip ?? "").toLowerCase();
  if (!a) return true; // a bare 'drained restart' logged after the request
  if (a === b) return true;
  return Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a));
}

/**
 * agent id -> first ts of a 'drained restart [<tip>]' restart-feedback line at or after sinceMs, from every team log. Each
 * log is read from its end and stops at a line stamped before stopMs (append-only; DRAIN_LOG_SLACK_MS covers writers that
 * land out of order), so a loop tick reads only what is new since its last scan.
 */
export function drainedSince(home, { sinceMs, stopMs = sinceMs, tip, tips }) {
  const out = new Map();
  const root = path.join(vsHomeOf(home), "teams");
  let teams = [];
  try { teams = fs.readdirSync(root); } catch { return out; }
  const accepted = Array.isArray(tips) && tips.length ? tips : [tip];
  const stop = Math.min(stopMs, sinceMs) - DRAIN_LOG_SLACK_MS;
  for (const team of teams) {
    try {
      for (const line of linesFromEndSync(path.join(root, team, "log.jsonl"))) {
        let e;
        try { e = JSON.parse(line.replace(/^﻿/, "")); } catch { continue; }
        const ts = Date.parse(e?.ts ?? "");
        if (ts < stop) break;
        if (e?.type !== "metric" || !(ts >= sinceMs)) continue;
        const m = DRAINED_RE.exec(String(e.text ?? ""));
        if (!m || !accepted.some((t) => tipMatches(m[1], t))) continue;
        const id = String(e.agent ?? "").trim();
        if (id && (!out.has(id) || out.get(id) > e.ts)) out.set(id, e.ts);
      }
    } catch { continue; }
  }
  return out;
}

function matchingResult(results, req, now) {
  return matchRestartResult(results, req, { now, slackMs: RESULT_SLACK_MS });
}

/** restart-<ts>.json records in `home`, newest first (the newest `max`). Delegates to server/restart-coord.mjs. */
export function restartResults(home, max = 8) {
  return readRestartResults(vsHomeOf(home), max);
}

/**
 * idea-653: the running vs restart script's own progress (scripts/restart-runtime.mjs PROGRESS_FILE, mirrored: the script
 * imports built-ins only) for the firing request `req`: { pid, startedAt, phase, at, waitDeadline?, running?, held?,
 * heldAgents?, alive }. null when there is no progress file, it is unreadable, or it belongs to an earlier run (started
 * before this fire). `alive` is read here, before the caller reads the results: a script that has exited wrote its result
 * file first, so a dead pid with no result is a script that died without one.
 */
export const PROGRESS_FILE = "vs-restart-progress.json";
export function readRestartProgress(home, req, { alive = pidAlive } = {}) {
  if (!req?.firedAt) return null;
  const p = readScriptProgress(home, { alive });
  if (!p) return null;
  return matchesProgressForRequest(p, req, { slackMs: RESULT_SLACK_MS }) ? p : null;
}

/** idea-653: one status line for a firing request's script progress. */
export function progressLine(p, now = Date.now()) {
  if (!p) return null;
  const head = `  vs restart pid ${p.pid}${p.alive ? "" : " (EXITED)"}: ${p.phase ?? "?"}`;
  if (p.phase === "waiting") {
    const left = Math.round((Date.parse(p.waitDeadline ?? "") - now) / 60_000);
    if (p.runnerUnhealthy) {
      const conf = Array.isArray(p.conferences) && p.conferences.length ? conferenceDescription(p.conferences) : "conference rounds";
      const dlConf = Number.isFinite(left) ? `, wait deadline ${p.waitDeadline} (${left >= 0 ? `in ${left} min` : `${-left} min ago`}; then defers)` : "";
      return `${head} for ${conf} (runner not healthy)${dlConf}; updated ${p.at ?? "?"}`;
    }
    const who = Array.isArray(p.heldAgents) && p.heldAgents.length ? `: ${p.heldAgents.slice(0, 6).join(", ")}` : "";
    const dl = Number.isFinite(left) ? `, wait deadline ${p.waitDeadline} (${left >= 0 ? `in ${left} min` : `${-left} min ago`}; then held work defers, running turns are cut)` : "";
    const conf = Array.isArray(p.conferences) && p.conferences.length ? `, waiting for ${conferenceDescription(p.conferences)}` : "";
    return `${head} for runner idle (${p.running ?? "?"} running, ${p.held ?? "?"} held${who}${p.suite ? `, waiting for ${suiteDescription(p.suite)}` : ""}${conf})${dl}; updated ${p.at ?? "?"}`;
  }
  if (p.phase === "finished") return `${head}${p.ok === false ? " (not ok)" : ""}${p.resultFile ? `, result ${path.basename(p.resultFile)}` : ""}; updated ${p.at ?? "?"}`;
  return `${head}; updated ${p.at ?? "?"}`;
}

// ---- the state machine ----------------------------------------------------------------------------------------------

function event(req, at, text) {
  req.events = [...(req.events ?? []), { at, text }].slice(-EVENTS_MAX);
}
// Only a single, already associated live session can skip checkpoint reconstruction.
function planLeadWake(active, agent, verifiedTip, now, policy) {
  const single = active.length === 1 ? active[0] : null;
  const liveSession = single && agent?.labels?.["vs.work-id"] === single.workId ? {
    live: !agent.lost && ["idle", "running"].includes(agent.status),
    verificationSha: agent.labels["vs.verification-sha"],
    lastActiveAt: agent.lastProgressAt ?? agent.lastActivityAt,
  } : null;
  const plans = active.map(w => planUnattendedLeadReconstruction(w, { now, liveSession, verifiedTip, ...policy }));
  const labels = { ...plans[0].labels, "vs.work-id": single?.workId ?? "" };
  // Runner patches merge labels. Clear any old measurement on fallback or unknown idle.
  if (agent?.labels?.["vs.idle-min"] && !labels["vs.idle-min"]) labels["vs.idle-min"] = "";
  let context = "";
  for (const [index, plan] of plans.entries()) {
    if (plan.mode !== "checkpoint") continue;
    const { nextAction, lastPlayableRef, directionRef } = active[index];
    const position = plan.checkpoint ?? { nextAction, lastPlayableRef, directionRef };
    context += "\nResume " + plan.workId + " from " + JSON.stringify(position);
  }
  return { labels, context };
}

/**
 * Calm Restarts S5 (RC2): single terminal transition for every `state = "done"` and `state = "aborted"` in this module.
 * - For `"done"`: requires a successful result record (never persists `done` before its result exists), runs stamp
 *   verification + `reconcileRestartWithWork`, respects `reconcileFailed` (commitment reconciliation guard), updates
 *   `doc.lastSuccessfulFinishedAt`, atomically promotes `req.next`, and calls `notifyClosed`.
 * - For `"aborted"`: records optional `outcome.result`, cancels any chained `req.next` recursively via `finishRequest`,
 *   sets `abortedAt`/`abortReason`, and calls `notifyClosed` (unless `notify: false`, e.g. CLI abort before loop tick).
 */
export function finishRequest(doc, req, outcome, ctx = {}) {
  const {
    now = Date.now(),
    actions = [],
    asleep = null,
    leads = null,
    requesterWatched = false,
    requester = true,
    notify = true,
    stamp = null,
    workRecords = [],
    reconcileFailed = false,
  } = ctx;
  const at = iso(now);
  const targetState = outcome?.state;

  if (targetState === "done") {
    if (reconcileFailed) {
      return { actions, successor: null, blocked: "reconcile-failed" };
    }
    const r = outcome?.result;
    if (!r || typeof r !== "object" || r.ok !== true) {
      return finishRequest(doc, req, {
        state: "aborted",
        reason: "cannot complete restart without a successful result record",
      }, ctx);
    }
    // idea-1406 / L3: compare the runtime build-stamp commit against the sha resolved at sync time
    // (`req.sync.commit`) when sync ran, so branch-name tips (`master`, `origin/master`) are pinned
    // to the synced sha instead of re-resolving local refs at done time.
    const workCheck = reconcileRestartWithWork(req, workRecords, { stamp });
    if (workCheck.stampMismatch) {
      const got = workCheck.stampCommit.slice(0, 7);
      const want = workCheck.expectedTip.slice(0, 7);
      return finishRequest(doc, req, {
        state: "aborted",
        result: {
          file: r.file ?? null,
          ok: false,
          degraded: true,
          stampCommit: workCheck.stampCommit,
          expectedTip: workCheck.expectedTip,
          finishedAt: r.finishedAt ?? null,
        },
        reason: `${DONE_TEXT} FAILED (build-stamp mismatch; runtime ${got} != tip ${want})`,
      }, ctx);
    }
    if (!workCheck.ok) {
      const details = cleanHead(workCheck.mismatches.map(w => w.workId + "=" + (w.verificationSha || "missing")).join(", "), 600);
      return finishRequest(doc, req, {
        state: "aborted",
        result: { ...workCheck, file: r.file ?? null, degraded: true, finishedAt: r.finishedAt ?? null },
        reason: `${DONE_TEXT} FAILED (work verificationSha mismatch: ${details}; tip ${workCheck.expectedTip}, stamp ${workCheck.stampCommit ?? "missing"})`,
      }, ctx);
    }
    // Never persist `done` before its result record is populated on `req`.
    req.result = {
      file: r.file ?? null,
      ok: true,
      finishedAt: r.finishedAt ?? null,
      ...(typeof r.mode === "string" ? { mode: r.mode } : {}),
      ...(typeof r.serverRestarted === "boolean" ? { serverRestarted: r.serverRestarted } : {}),
      ...(typeof r.runnerRestarted === "boolean" ? { runnerRestarted: r.runnerRestarted } : {}),
    };
    // idea-1856: leads the script's D3 done broadcast reached (scripts/restart-runtime.mjs doneBroadcast) are not told twice.
    const told = (Array.isArray(r.doneBroadcast?.sent) ? r.doneBroadcast.sent : []).filter((x) => x?.ok && x.leadId).map((x) => String(x.leadId));
    if (told.length) req.result.doneBroadcastLeads = told;
    req.state = "done";
    req.doneAt = at;
    event(req, at, `restart done (${r.file ? path.basename(r.file) : "result"})`);
    if (doc && Number.isFinite(Date.parse(req.result?.finishedAt))) {
      doc.lastSuccessfulFinishedAt = req.result.finishedAt;
    }
    // Commit both sides of the handoff under the same lock. A crash leaves either the firing
    // parent with its successor or the successor as current, ready to start after any cooldown.
    let successor = null;
    if (doc && req.next) {
      successor = req.next;
      delete req.next;
      archive(doc);
      doc.current = successor;
      // The predecessor may have started AFTER this tip arrived. Bound result matching to activation.
      successor.previousResult = req.result?.file ?? null;
      successor.chainedAt = successor.createdAt;
      successor.createdAt = at;
      const cooldown = successor.bypassCooldown ? null : cooldownEnd(req.result?.finishedAt, now);
      if (cooldown) queueDrain(successor, cooldown, "cooldownUntil", now);
      else {
        startDrain(successor, now);
        event(successor, at, `draining after ${req.id} completed`);
      }
    }
    if (notify !== false) notifyClosed(req, at, actions, asleep, leads, { requesterWatched, requester });
    return { actions, successor };
  }

  if (targetState === "aborted") {
    const reason = String(outcome?.reason ?? "aborted");
    if (outcome?.result !== undefined) req.result = outcome.result;
    if (req.next) {
      finishRequest(null, req.next, { state: "aborted", reason: `cancelled because ${req.id} aborted` }, { now, notify: false });
      event(req, at, `cancelled chained restart ${req.next.id} (tip ${req.next.tip})`);
    }
    req.state = "aborted";
    req.abortedAt = at;
    req.abortReason = reason;
    event(req, at, reason);
    if (notify !== false) notifyClosed(req, at, actions, asleep, leads, { requesterWatched, requester });
    return { actions, successor: null };
  }

  throw new Error(`finishRequest: unsupported terminal state ${JSON.stringify(targetState)}`);
}
const leadName = (l) => `${l.lane} lead ${l.leadId}${l.title ? ` (${l.title})` : ""}`;
const heldLine = (list) => (list ?? []).map((h) => (h.work?.length ? `${h.agentId} (${h.work.map((w) => (w.pid != null ? `pid ${w.pid}: ${w.cmd}` : w.cmd)).join(", ")})` : h.agentId)).join(", ");

/** The drain ask (no double quotes or backticks: it may be pasted into a shell). idea-369: names the lane's held work. */
export function requestAskText(req, lead, held, now = Date.now()) {
  // idea-371 L2: minutes LEFT at ask time (a lead asked later in the drain window is not told the full initial duration).
  const left = Math.max(0, Math.round((Date.parse(req.deadline) - now) / 60000));
  return `Restart request ${req.id} (tip ${req.tip}${req.needs ? `, needs ${req.needs}` : ""}) from ${req.requestedBy}${req.team ? ` (Squad ${req.team}${req.scope === "team" ? " only" : ", all Squads are asked: the restart is machine-wide"})` : ""}: the server restarts the runtime once every live lead has drained, or at ${req.deadline} (~${left} min) unless a full suite is still running. ` +
    `Please drain: let running suites finish or stop what is not needed (vs stop <agent> --background, idle agents only), hold new background suites (the runner already refuses new background shells until the restart is done), then run: vs log restart-feedback '${DRAINED_TEXT} ${req.tip}'. ` +
    (held?.length ? `The runner holds background work in your lane right now: ${heldLine(held)}; it must finish or be stopped before your drain counts. ` : "") +
    `You get '${DONE_TEXT}' after the restart; lift the hold then. Progress: vs restart status.`;
}

/** Asked leads that still block the fire: not drained (and not gone), or drained while the runner still holds their work. */
export function pendingLeads(req) {
  const out = [];
  for (const [leadId, a] of Object.entries(req.asked ?? {})) {
    if (req.gone?.[leadId]) continue; // a lead that died or retired counts as drained
    const held = req.held?.byLead?.[leadId] ?? [];
    const why = a.holdoff
      ? "not drained, not asked yet (its lane's holders have no shell listed: waiting for their first probe)"
      : a.askDeferred
        ? "not drained (drain ask deferred: queued for next wave)"
        : "not drained";
    if (!req.drained?.[leadId]) out.push({ leadId, ...a, reason: held.length ? `${why}; runner holds ${heldLine(held)}` : why });
    else if (held.length) out.push({ leadId, ...a, reason: `logged '${DRAINED_TEXT}' but the runner still holds ${heldLine(held)}` });
  }
  return out;
}

/**
 * One step for the open request `req` (mutated in place). Inputs: `leads` (liveLeads(), null = runner unreachable),
 * `drained` (drainedSince() map), `held` (heldByLead(); undefined = not read, null = unknown), `results` (restartResults(),
 * read while firing), `verdicts` (autoDrainVerdicts(); null = none, every new lead is asked), `progress` (readRestartProgress(),
 * read while firing BEFORE the results; idea-653: a dead script pid with no result aborts). Returns the side effects for the driver, which persists `req` BEFORE running any of them:
 * { kind: "ask", leadId, text } | { kind: "log", text } | { kind: "fire" } | { kind: "send", leadId, text }.
 */
export function stepRequest(req, { now = Date.now(), leads = null, drained = null, held = undefined, suite = null, conferences = null, results = [], asleep = null, verdicts = null, progress = null, stamp = null, workRecords = [], requesterWatched = false, autoDrainCap = DEFAULT_AUTO_DRAIN_CAP, autoDrainStaggerMs = DEFAULT_AUTO_DRAIN_STAGGER_MS, deferFire = false, doc = null, onSuccessor = null, reconcileFailed = false } = {}) {
  const actions = [];
  const at = iso(now);
  req.asked ??= {};
  req.drained ??= {};
  req.gone ??= {};
  const finishCtx = () => ({ now, actions, asleep, leads, requesterWatched, stamp, workRecords, reconcileFailed });
  const finish = (outcome) => {
    const res = finishRequest(doc, req, outcome, finishCtx());
    if (res.successor && typeof onSuccessor === "function") onSuccessor(res.successor);
    return actions;
  };
  const close = () => notifyClosed(req, at, actions, asleep, leads, { requesterWatched });
  if (TERMINAL.has(req.state)) return close();
  if (req.state === "queued") {
    // Nothing happens before the scheduled time: no asks, held list or running deadline.
    const win = Date.parse(queuedUntil(req) ?? "");
    if (!Number.isFinite(win)) {
      return finish({ state: "aborted", reason: `queued request has no valid ${req.cooldownUntil ? "cooldownUntil" : "windowAt"}: nothing was asked, nothing fired; request again` });
    }
    if (now < win) return actions;
    const min = Number.isInteger(req.deadlineMin) && req.deadlineMin >= 1 ? req.deadlineMin : DEFAULT_DEADLINE_MIN;
    req.state = "requested";
    if (req.cooldownUntil) req.urgent = true;
    req.requestedAt = at;
    req.deadline = iso(now + min * 60_000);
    const tips = Array.isArray(req.tips) && req.tips.length > 1 ? ` (batched tips ${req.tips.join(", ")})` : "";
    const ready = req.cooldownUntil ? `cooldown ended at ${req.cooldownUntil}` : `window ${req.windowAt} open`;
    event(req, at, `restart ${ready}: drain starts for tip ${req.tip}${tips}, deadline ${min} min`);
    actions.push({ kind: "log", text: `restart-request ${req.id} ${ready}: draining for ${req.tip}${tips}, deadline ${req.deadline}` });
  }
  if (held !== undefined) req.held = held ? { at, ...held } : null;
  // idea-402: verdicts count only with this tick's held list and lead list (fail safe: stale or missing data auto-drains nobody).
  const v = leads && held ? (verdicts ?? null) : null;

  // A foreground holder need not appear in runner health or belong to an asked
  // lane. Keep collecting lead drains, but gate both paths to fire independently.
  const liveConfs = Array.isArray(conferences) && conferences.length ? conferences : null;
  if (["requested", "draining", "ready"].includes(req.state)) {
    if (suite) {
      if (req.suite?.pid !== suite.pid || req.suite?.startedAt !== suite.startedAt) {
        const text = `waiting for ${suiteDescription(suite)}`;
        event(req, at, text);
        actions.push({ kind: "log", text: `restart-request ${req.id} ${text}` });
      }
      req.suite = suite;
      if (now >= Date.parse(req.deadline)) {
        return finish({ state: "aborted", reason: `deadline passed with ${suiteDescription(suite)} still running, nothing fired` });
      }
      if (req.state === "ready") return actions;
    } else delete req.suite;
    if (liveConfs) {
      const prevIds = (Array.isArray(req.conferences) ? req.conferences : []).map((c) => c.roundId).join(",");
      const nextIds = liveConfs.map((c) => c.roundId).join(",");
      if (prevIds !== nextIds) {
        const text = `waiting for ${conferenceDescription(liveConfs)}`;
        event(req, at, text);
        actions.push({ kind: "log", text: `restart-request ${req.id} ${text}` });
      }
      req.conferences = liveConfs;
      if (now >= Date.parse(req.deadline)) {
        return finish({ state: "aborted", reason: `deadline passed with ${conferenceDescription(liveConfs)} still running, nothing fired` });
      }
      if (req.state === "ready") return actions;
    } else delete req.conferences;
  }
  if (req.state === "requested" || req.state === "draining") {
    const cap = parseAutoDrainCap(autoDrainCap);
    const staggerMs = parseAutoDrainStaggerMs(autoDrainStaggerMs);
    if (leads) {
      const auto = [];
      const lastWaveAt = Date.parse(req.autoDrainWaveAt ?? "");
      const waveOpen = !Number.isFinite(lastWaveAt) || staggerMs <= 0 || now - lastWaveAt >= staggerMs;
      let waveAsks = 0;
      const ask = (l, a) => {
        delete a.quiet;
        delete a.holdoff;
        delete a.holdoffSince;
        delete a.askDeferred;
        a.promptedAt = at;
        actions.push({ kind: "ask", leadId: l.leadId, text: requestAskText(req, l, req.held?.byLead?.[l.leadId], now) });
      };
      const askOrDefer = (l, a) => {
        if (waveOpen && waveAsks < cap) {
          ask(l, a);
          waveAsks++;
        } else {
          if (a.holdoff) a.holdoffSince ??= a.holdoff;
          delete a.holdoff;
          a.quiet = true;
          a.askDeferred = at;
        }
      };
      const autoDrain = (l, a) => {
        delete a.holdoff;
        delete a.holdoffSince;
        delete a.askDeferred;
        a.auto = at;
        req.drained[l.leadId] = at;
        auto.push(l);
      };
      for (const l of leads) {
        if (l.leadId === req.requestedBy) continue;
        if (req.scope === "team" && req.team && l.team !== req.team) continue;
        const verdict = v?.[l.leadId];
        let a = req.asked[l.leadId];
        if (!a) {
          a = req.asked[l.leadId] = { team: l.team, lane: l.lane, title: l.title ?? null, askedAt: at };
          if (l.active) a.wasActive = true;
          if (verdict?.ok) {
            a.quiet = true;
            autoDrain(l, a);
          } else if (verdict?.unprobedOnly) {
            a.quiet = true;
            a.holdoff = at;
          } else {
            askOrDefer(l, a);
          }
          continue;
        }
        if (req.gone[l.leadId]) continue;
        if (l.active) a.wasActive = true;
        if (req.drained[l.leadId]) {
          // An auto-drained lead that was never prompted and whose lane now shows real shells: the drain is withdrawn and the
          // lead asked (it would otherwise block silently until the deadline). Unprobed-only holders just block until probed.
          if (a.auto && a.quiet && verdict && !verdict.ok && !verdict.unprobedOnly) {
            delete req.drained[l.leadId];
            delete a.auto;
            event(req, at, `${leadName({ leadId: l.leadId, ...a })}: auto-drain withdrawn, the runner holds ${verdict.ids.join(", ")}`);
            askOrDefer(l, a);
          }
          continue;
        }
        if (a.askDeferred) {
          if (verdict?.ok) {
            delete a.askDeferred;
            autoDrain(l, a);
          } else if (verdict?.unprobedOnly) {
            const since = a.holdoffSince ?? a.askDeferred;
            if (now - Date.parse(since) < UNPROBED_ASK_GRACE_MS) {
              delete a.askDeferred;
              a.holdoff = since;
            } else if (waveOpen && waveAsks < cap) {
              ask(l, a);
              waveAsks++;
            }
          } else if (waveOpen && waveAsks < cap) {
            ask(l, a);
            waveAsks++;
          }
          continue;
        }
        if (verdict?.ok) { autoDrain(l, a); continue; } // a prompted lead whose work finished is drained without a turn
        if (a.holdoff) {
          if (verdict?.unprobedOnly && now - Date.parse(a.holdoff) < UNPROBED_ASK_GRACE_MS) continue;
          askOrDefer(l, a);
        }
      }
      if (waveOpen && waveAsks > 0) req.autoDrainWaveAt = at;
      const live = new Set(leads.map((l) => l.leadId));
      for (const id of Object.keys(req.asked)) {
        if (!live.has(id) && !req.gone[id]) { req.gone[id] = at; event(req, at, `${leadName({ leadId: id, ...req.asked[id] })} is gone: counts as drained`); }
      }
      const asks = actions.filter((x) => x.kind === "ask").length;
      const deferred = Object.entries(req.asked).filter(([id, a]) => a.askDeferred && !req.drained[id] && !req.gone[id]).length;
      const staggerNote = deferred ? `; ${deferred} deferred (cap ${cap}/wave, stagger ${Math.round(staggerMs / 1000)}s)` : "";
      if (req.state === "requested") {
        req.state = "draining";
        req.drainingAt = at;
        const holding = Object.values(req.asked).filter((a) => a.holdoff).length;
        event(req, at, `drain asks to ${asks} live lead(s); ${auto.length} auto-drained (runner holds no work in their lanes, not prompted)${holding ? `; ${holding} ask(s) held until the holders' first probe` : ""}${staggerNote}`);
      } else {
        if (asks) event(req, at, `drain asks to ${asks} lead(s)${staggerNote}`);
      }
      if (auto.length) {
        if (req.state === "draining" && req.drainingAt !== at) event(req, at, `auto-drained ${auto.length} lead(s): ${auto.map((l) => `${l.team}/${l.lane}`).join(", ")}${staggerNote}`);
        actions.push({ kind: "log", text: `restart-request ${req.id} auto-drained ${auto.length} lead(s), the runner holds no work in their lanes (no prompt): ${auto.map((l) => `${l.lane} ${l.leadId}`).join(", ")}${staggerNote}` });
      }
    }
    for (const [id, ts] of drained ?? []) {
      if (!req.asked[id]) continue; // non-asked agents change nothing
      // A lead that logged its own drain took a turn on it: it gets the close notice to lift its hold, like an asked lead.
      delete req.asked[id].quiet;
      delete req.asked[id].holdoff;
      delete req.asked[id].holdoffSince;
      delete req.asked[id].askDeferred;
      if (req.drained[id]) continue; // duplicates (or already auto-drained) change nothing else
      req.drained[id] = ts;
      event(req, at, `${leadName({ leadId: id, ...req.asked[id] })} drained`);
    }
    if (suite) return actions;
    if (liveConfs) return actions;
    const past = now >= Date.parse(req.deadline);
    if (req.state === "requested") {
      if (!past) return actions;
      return finish({ state: "aborted", reason: "deadline passed before the runner listed any lead: no drain asks went out, nothing fired" });
    }
    const pend = pendingLeads(req);
    const deferredRemaining = Object.entries(req.asked).some(([id, a]) => a.askDeferred && !req.drained[id] && !req.gone[id]);
    // idea-402: a server-recorded (auto) drain only stands on THIS tick's held list: with it unknown now, the request waits
    // (the deadline still fires as before). Self-reported drains keep their existing behavior.
    // Bug36 L1: per lead, not just "some verdicts": an auto drain whose lead has no ok verdict on this tick (unknown, or a
    // holder laneHolders counts but heldByLead does not, e.g. a vs.parent child) does not let the request fire.
    const autoStale = Object.entries(req.asked).some(([id, a]) => a.auto && req.drained[id] && !req.gone[id] && !v?.[id]?.ok);
    // idea-2945: readiness follows the actual holders, not the leads' bookkeeping. With THIS tick's held list and lead list,
    // a runner that holds no live background work (outside the requester's own) is ready now, whether or not every asked
    // lead logged 'drained'. Running turns are the fire's own gate (vs restart waits for runner idle and goes the moment
    // they end); a live full suite returned above. Unknown held list: the lead rule and the deadline stand (fail closed).
    // r2 M1 (rn-f73e1d98d4db): a KNOWN live holder (this tick's held list) blocks both readiness paths before the deadline,
    // the lead rule too: an unresolved/unowned holder has no lead to drain, so "every asked lead drained" says nothing about it.
    const known = held ? liveHolderIds(req.held, req.requestedBy) : null;
    const holders = leads ? known : null;
    if (holders && !holders.length && !deferredRemaining) {
      // r2 L1: checked first, so a tick whose leads all auto-drained on an empty held list reads holders-drained too.
      req.state = "ready";
      req.readyAt = at;
      req.readyReason = "holders-drained";
      const idle = pend.map((l) => leadName(l)).join("; ");
      const rest = pend.length ? `not waiting on ${pend.length} idle lead(s)${idle ? `: ${idle}` : ""}` : "every asked lead drained or gone";
      event(req, at, `ready: the runner holds no live background work; ${rest}`);
      actions.push({ kind: "log", text: `restart-request ${req.id} ready: the runner holds no live background work (${pend.length} lead(s) not drained hold nothing); firing vs restart for ${req.tip}` });
    } else if (!pend.length && !autoStale && !known?.length) {
      req.state = "ready";
      req.readyAt = at;
      req.readyReason = "all-drained";
      const n = Object.keys(req.asked).length;
      event(req, at, `ready: all ${n} asked lead(s) drained or gone`);
      actions.push({ kind: "log", text: `restart-request ${req.id} ready: all ${n} asked lead(s) drained or gone; firing vs restart for ${req.tip}` });
    } else if (past) {
      req.state = "ready";
      req.readyAt = at;
      req.readyReason = "deadline";
      req.laggards = pend.map(({ leadId, team, lane, title, reason }) => ({ leadId, team, lane, title, reason }));
      const who = req.laggards.map((l) => `${leadName(l)} [${l.reason}]`).join("; ") || (known?.length ? `none; live holder(s): ${known.join(", ")}` : "none (auto-drains unconfirmed)");
      event(req, at, `deadline passed; not drained: ${who}`);
      actions.push({ kind: "log", text: `restart-request ${req.id} deadline passed; firing vs restart for ${req.tip} anyway (restart-runtime still waits for idle and defers rather than kill); not drained: ${who}` });
    }
  }

  if (req.state === "ready") {
    if (deferFire) return actions;
    req.state = "firing";
    req.firedAt = at;
    event(req, at, "firing vs restart");
    actions.push({ kind: "fire" });
    return actions;
  }

  if (req.state === "firing") {
    const r = matchingResult(results, req, now);
    // idea-3893: a refused launch (e.g. coord-load-failed) left its full message in the saved result; the CLI tail is cut to 300 chars.
    // Only this request's own result (requestId) may stand in for the launch error, never an unrelated manual run.
    if (req.launch && req.launch.ok === false && !(r && r.requestId === req.id && !r.ok && r.errors?.length)) {
      // Solid971 M2: a guard refusal keeps its full message (launch.refusal) even when its result file was never saved.
      return finish({ state: "aborted", reason: req.launch.refusal ? cleanHead(`the restart failed: ${req.launch.refusal}`, ABORT_REASON_MAX) : `vs restart did not launch: ${req.launch.error}` });
    }
    const fired = Date.parse(req.firedAt ?? "") || now;
    if (r?.ok) {
      if (!resultCoversRequest(r, req)) {
        const want = effectiveRequestMode(req);
        const got = typeof r.mode === "string" ? r.mode : "unknown";
        return finish({
          state: "aborted",
          result: {
            file: r.file ?? null,
            ok: false,
            mode: got,
            ...(typeof r.serverRestarted === "boolean" ? { serverRestarted: r.serverRestarted } : {}),
            ...(typeof r.runnerRestarted === "boolean" ? { runnerRestarted: r.runnerRestarted } : {}),
            finishedAt: r.finishedAt ?? null,
          },
          reason: `restart result ${r.file ? path.basename(r.file) : "(inline)"} (mode ${got}) does not cover ${want} restart`,
        });
      }
      return finish({ state: "done", result: r });
    }
    if (r) {
      return finish({
        state: "aborted",
        result: { file: r.file ?? null, ok: false, ...(r.controlAbort ? { controlAbort: true } : {}), finishedAt: r.finishedAt ?? null },
        reason: r.controlAbort ? `vs restart abort by ${clean(r.controlAbort.by, 64)} while the restart waited for runner idle${r.controlAbort.reason ? `: ${clean(r.controlAbort.reason, 200)}` : ""}; nothing was stopped`
          : r.deferred ? deferredAbortReason(r) : `the restart failed: ${cleanHead(redactHostPathTokens(r.errors?.[0] ?? "no error recorded"), req.launch?.ok === true ? 300 : ABORT_REASON_MAX - 40)}`,
      });
    }
    if (progress && progress.alive === false) {
      // idea-653: the script that ran this fire has exited and left no result (a crash, a kill): nothing will finish it.
      return finish({ state: "aborted", reason: `the vs restart script (pid ${progress.pid}) exited without a result (last phase: ${progress.phase ?? "?"} at ${progress.at ?? "?"}); nothing was restarted after that point. See its log in ~/.vibesquad/logs, then request again` });
    }
    if (now - fired > FIRING_TIMEOUT_MS) {
      return finish({ state: "aborted", reason: `no restart result within ${FIRING_TIMEOUT_MS / 3600_000}h of the fire` });
    }
  }
  return actions;
}

/** H1b: `requesterWatched` is a boolean, or a predicate read once on the closing request (its final state and result). */
function watchedNow(requesterWatched, req) {
  if (typeof requesterWatched !== "function") return Boolean(requesterWatched);
  try {
    return Boolean(requesterWatched(req));
  } catch {
    return false;
  }
}

/** Summarize skipped wake entries by reason in deterministic order, e.g. "1 gone, 2 archived". */
function formatSkippedReasons(skipped) {
  if (!Array.isArray(skipped) || !skipped.length) return "";
  const counts = new Map();
  for (const s of skipped) {
    const r = String(s?.reason ?? "skipped");
    counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  return [...counts.entries()].map(([r, n]) => `${n} ${r}`).join(", ");
}

/** Whether an abort reason represents a manual `vs restart abort` (vs a failed/refused/timed-out restart). */
function isManualAbortReason(reason) {
  return /^(?:aborted by |vs restart abort by )/i.test(String(reason ?? "").trim());
}

/**
 * Once per finished request: log the outcome and wake the leads that were asked to hold: every lead the request prompted
 * (drain ask sent, including deadline laggards that were asked and prompted leads later auto-drained) or that logged its own
 * '${DRAINED_TEXT}' (idea-1407 for those). idea-1856: a lead auto-drained or held off without ever being prompted (`quiet`)
 * held nothing and gets no prompt, only the team-log line (it is counted "not asked" in the woken/skipped summary); the
 * 12-06 restarts woke 64 such leads each to "lift" a hold they never had. Dead/archived leads (req.gone and still not live,
 * or not in post-restart `live` with no live lane successor) are never resurrected — only reported. Asleep Squads (B11a)
 * are skipped and reported. A lead the restart script's own done broadcast already told (req.result.doneBroadcastLeads,
 * scripts/restart-runtime.mjs D3) is not told twice. Idempotent via `req.notifiedAt` and deduplicated by target lead id.
 * The requester (an agent, not "owner") gets its own outcome line with no "lift your hold" in it, unless `requesterWatched`
 * (a boolean, or a predicate read once on the closing request, H1b: it owns a `vs watch --restart` that reports THIS request,
 * requesterHasRestartWatch) or `requester: false` (the sync-refusal path sends it needs-you instead).
 */
function notifyClosed(req, at, actions, asleep = null, live = null, { requesterWatched = false, requester = true } = {}) {
  if (req.notifiedAt) return actions;
  req.notifiedAt = at;
  const done = req.state === "done";
  // idea-398 fix round: a restart after a skipped sync ran the old runtime; never let its done line read as a clean one.
  const stale = req.sync && req.sync.ok === false ? `; ${req.sync.note ?? notUpdatedNote({ tip: req.tip, reason: req.sync.reason })}` : "";
  const isFailureDone = !done && String(req.abortReason ?? "").startsWith(`${DONE_TEXT} FAILED`);
  const isFailedAbort = !done && !isFailureDone && !isManualAbortReason(req.abortReason);

  const askedEntries = Object.entries(req.asked ?? {});
  const hasLive = Array.isArray(live);
  const liveById = hasLive ? new Map(live.map((l) => [l.leadId, l])) : null;
  const woken = [];
  const wokenIds = new Set();
  const skipped = [];
  const pendingFallback = [];

  // idea-1856: leads the restart script's done broadcast already sent restart-done to (it ran inside this request's fire).
  if (done) for (const id of req.result?.doneBroadcastLeads ?? []) wokenIds.add(String(id));

  // Pass 1: directly live (or liveness-unknown) non-gone, non-asleep leads that were asked to hold,
  // or active leads that this request auto-drained (idea-2632).
  for (const [id, a] of askedEntries) {
    const wakeAutoDrained = Boolean(a?.auto && a?.wasActive && (done || req.firedAt));
    if (a?.quiet && !wakeAutoDrained) {
      skipped.push({ leadId: id, reason: "not asked" }); // idea-1856: never prompted and already idle before the restart
      continue;
    }
    if (wokenIds.has(id)) {
      skipped.push({ leadId: id, reason: "told by vs restart" });
      continue;
    }
    if (req.gone?.[id]) {
      if (hasLive && liveById.has(id) && !asleep?.has?.(String(a?.team ?? "").toLowerCase())) {
        // Marked gone during draining, but confirmed alive after restart.
        if (!wokenIds.has(id)) { wokenIds.add(id); woken.push({ leadId: id, resolved: true }); }
      } else {
        skipped.push({ leadId: id, reason: "gone" });
      }
      continue;
    }
    if (asleep?.has?.(String(a?.team ?? "").toLowerCase())) {
      skipped.push({ leadId: id, reason: "asleep" }); // B11a: an asleep Squad is not woken
      continue;
    }
    if (!hasLive) {
      if (!wokenIds.has(id)) { wokenIds.add(id); woken.push({ leadId: id, resolved: false }); }
      continue;
    }
    if (liveById.has(id)) {
      if (!wokenIds.has(id)) { wokenIds.add(id); woken.push({ leadId: id, resolved: true }); }
    } else {
      pendingFallback.push([id, a]);
    }
  }

  // Pass 2: leads not in post-restart live list — route to a live lane successor if not already woken, else skip as archived.
  for (const [id, a] of pendingFallback) {
    const team = String(a?.team ?? "").toLowerCase();
    const lane = String(a?.lane ?? "").toLowerCase();
    const same = live.filter((l) => String(l.team).toLowerCase() === team && String(l.lane).toLowerCase() === lane);
    if (same.length === 1) {
      const successor = same[0].leadId;
      if (wokenIds.has(successor)) {
        skipped.push({ leadId: id, reason: "superseded" });
      } else {
        wokenIds.add(successor);
        woken.push({ leadId: successor, resolved: true });
      }
    } else {
      skipped.push({ leadId: id, reason: "archived" });
    }
  }

  const reasons = formatSkippedReasons(skipped);
  const wakeTag = done || askedEntries.length
    ? ` [woken ${woken.length}, skipped ${skipped.length}${reasons ? `: ${reasons}` : ""}]`
    : "";
  req.wake = { at, woken: woken.map((w) => w.leadId), skipped };

  // The note goes before the stale tail on a done line (it must not be cut by fitLog), after the reason on an abort line.
  const logLine = done
    ? `${DONE_TEXT} ${req.tip} (restart-request ${req.id})${wakeTag}${stale}`
    : isFailureDone
      ? `${req.abortReason} (${req.id})${wakeTag}`
      : `restart-request ${req.id} aborted: ${req.abortReason}${stale}${wakeTag}`;
  actions.push({ kind: "log", text: logLine });

  const text = done
    ? `${doneText(at)} (restart-request ${req.id}, tip ${req.tip})${stale}`
    : isFailureDone
      ? `${req.abortReason} (restart-request ${req.id}, tip ${req.tip}). No restart is pending from it; lift your background-suite hold.`
      : isFailedAbort
        ? `Restart request ${req.id} (tip ${req.tip}) FAILED (was aborted: ${req.abortReason}${stale}). No restart is pending from it; lift your background-suite hold.`
        : `Restart request ${req.id} (tip ${req.tip}) was aborted: ${req.abortReason}${stale}. No restart is pending from it; lift your background-suite hold.`;
  for (const w of woken) {
    actions.push({ kind: "send", leadId: w.leadId, text, ...(w.resolved ? { resolved: true } : {}) });
  }
  // idea-1856 / idea-2631 / idea-2270 L2: the requester (and any joined/folded extra requesters) are told the outcome once,
  // in their own words (they held nothing, so nothing to lift). If the requester handed off mid-restart, route to its unique
  // live lane successor rather than sending to the retired/dead id.
  const resolveRequesterTarget = (who) => {
    if (!hasLive || liveById.has(who)) return { target: who, from: null };
    const meta = req.asked?.[who] ?? (who === String(req.requestedBy ?? "") ? { team: req.team, lane: req.lane } : null);
    const team = String(meta?.team ?? "").toLowerCase();
    const lane = String(meta?.lane ?? "").toLowerCase();
    if (!team || !lane) return { target: who, from: null }; // no lane metadata recorded (e.g. folded extra requester)
    const same = live.filter((l) => String(l.team).toLowerCase() === team && String(l.lane).toLowerCase() === lane);
    if (same.length === 1) {
      if (asleep?.has?.(team)) return { target: null, from: who };
      return { target: same[0].leadId, from: who };
    }
    return { target: null, from: who };
  };
  const by = String(req.requestedBy ?? "");
  const why = String(req.abortReason ?? "");
  const isSelfAbort = (who) => !done && Boolean(who) && [`aborted by ${who}`, `vs restart abort by ${who}`].some((p) => why === p || why.startsWith(`${p}:`) || why.startsWith(`${p} `));
  const reqText = done
    ? `${DONE_TEXT}: the VS restart finished (${at}) (restart-request ${req.id}, tip ${req.tip})${stale}. You requested it; there is no hold to lift.`
    : isFailureDone || isFailedAbort
      ? `Restart request ${req.id} (tip ${req.tip}), which you requested, FAILED: ${req.abortReason}${stale}. No restart is pending from it.`
      : `Restart request ${req.id} (tip ${req.tip}), which you requested, was aborted: ${req.abortReason}${stale}. No restart is pending from it.`;
  if (requester && !isSelfAbort(by) && by && by !== "owner") {
    const resolvedReq = resolveRequesterTarget(by);
    const target = resolvedReq.target;
    const isWatched = Boolean(target) && watchedNow(requesterWatched, target === by ? req : { ...req, requestedBy: target });
    if (target && !wokenIds.has(target) && !wokenIds.has(by) && !isWatched) {
      wokenIds.add(target);
      req.wake.requester = target;
      if (resolvedReq.from) req.wake.requesterFrom = resolvedReq.from;
      // The heads stay the ones classifyTurnTrigger anchors on (restart-done / restart-request), so usage keeps counting them.
      actions.push({ kind: "send", leadId: target, text: reqText, resolved: true });
    }
  }
  const extraNotified = [];
  for (const extraRaw of Array.isArray(req.requesters) ? req.requesters : []) {
    const extraBy = String(extraRaw ?? "");
    if (!requester || !extraBy || extraBy === "owner" || isSelfAbort(extraBy)) continue;
    const resolvedExtra = resolveRequesterTarget(extraBy);
    const target = resolvedExtra.target;
    if (!target || wokenIds.has(target) || wokenIds.has(extraBy)) continue;
    if (watchedNow(requesterWatched, { ...req, requestedBy: target })) continue;
    wokenIds.add(target);
    extraNotified.push(target);
    actions.push({ kind: "send", leadId: target, text: reqText, resolved: true });
  }
  if (extraNotified.length) req.wake.requesters = extraNotified;
  return actions;
}

// ---- status ---------------------------------------------------------------------------------------------------------

/** "in 3h 05m" | "in 12 min" | "due now (next server tick)" for a window time. */
export function windowCountdown(at, now = Date.now()) {
  const ms = Date.parse(at ?? "") - now;
  if (!Number.isFinite(ms)) return "unknown";
  if (ms <= 0) return "due now (next server tick)";
  const m = Math.ceil(ms / 60_000);
  return m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function formatRequestStatus(req, now = Date.now(), { progress = null } = {}) {
  if (!req) return "no restart request (vs restart request <tip> [--deadline <min>] [--window] [--reason <why>] [--urgent])";
  const mins = (t) => Math.round((Date.parse(t) - now) / 60000);
  const queued = req.state === "queued";
  const when = req.state === "chained" ? `drains after ${req.afterId} succeeds${req.bypassCooldown ? "" : " and its cooldown ends"}, deadline ${req.deadlineMin} min from drain start` : queued
    ? `${queueLabel(req)} ${queuedUntil(req)} (${windowCountdown(queuedUntil(req), now)}), drain deadline ${req.deadlineMin} min after the ${req.cooldownUntil ? "cooldown ends" : "window opens"}`
    : `deadline ${req.deadline}${TERMINAL.has(req.state) ? "" : ` (${mins(req.deadline) >= 0 ? `in ${mins(req.deadline)} min` : `${-mins(req.deadline)} min ago`})`}`;
  const modeTag = req.mode ? `, mode ${req.mode}` : req.forceFull ? ", force-full" : "";
  const lines = [`restart request ${req.id}: ${req.state} (tip ${req.tip}${req.needs ? `, needs ${req.needs}` : ""}${modeTag}, by ${req.requestedBy}${req.scope === "team" ? `, ${req.team} Squad only` : ", all Squads"}, created ${req.createdAt}, ${when})`];
  if (req.state === "chained") lines.push(`  chained: abort or failure of ${req.afterId} cancels this request`);
  if (queued) lines.push(`  queued: no lead is asked and the runner holds nothing until the ${req.cooldownUntil ? "cooldown ends" : "window opens"} (vs restart abort cancels it; request again with --urgent to drain now)`);
  if (Array.isArray(req.tips) && req.tips.length > 1) lines.push(`  batched tips: ${req.tips.join(", ")} (restarting to ${req.tip})`);
  if (req.reason || req.urgentReason) lines.push(`  reason: ${req.reason || req.urgentReason}`);
  if (req.mode === "server-only") lines.push("  mode: server-only (zero-drain fast path; runner stays live, no lead drain asks)");
  else if (req.mode === "full" && req.modeReason) lines.push(`  mode: full (${req.modeReason})`);
  else if (!req.mode && req.forceFull) lines.push("  mode: full (--force-full)");
  if (req.next) lines.push(`  next: ${req.next.id} (${req.next.state}, tip ${req.next.tip}, needs ${req.next.needs || "none"})`);
  if (req.promotedAt) lines.push(`  promoted from ${req.cooldownUntil ? `cooldown until ${req.cooldownUntil}` : `the ${req.windowAt} window`} at ${req.promotedAt}`);
  else if (req.cooldownUntil && req.requestedAt) lines.push(`  cooldown ended at ${req.cooldownUntil}; drain started ${req.requestedAt}`);
  else if (req.windowAt && !queued) lines.push(`  window ${req.windowAt}; drain started ${req.requestedAt ?? "?"}`);
  if (req.suite && !TERMINAL.has(req.state)) lines.push(`  waiting for ${suiteDescription(req.suite)}`);
  if (Array.isArray(req.conferences) && req.conferences.length && !TERMINAL.has(req.state)) lines.push(`  waiting for ${conferenceDescription(req.conferences)}`);
  const asked = Object.entries(req.asked ?? {});
  const settled = asked.filter(([id]) => req.drained?.[id] || req.gone?.[id]).length;
  if (asked.length) lines.push(`  leads: ${settled}/${asked.length} drained or gone`);
  for (const [id, a] of asked) {
    const held = req.held?.byLead?.[id] ?? [];
    const st = req.gone?.[id] ? `gone ${req.gone[id]} (counts as drained)`
      : req.drained?.[id] ? `drained ${req.drained[id]}${a.auto ? ` (auto: runner holds no work in its lane${a.quiet ? ", not prompted" : ""})` : ""}`
      : a.holdoff ? `NOT drained (ask held since ${a.holdoff}: its holders have no shell listed yet, waiting for their first probe)`
      : a.askDeferred ? `NOT drained (drain ask deferred since ${a.askDeferred}: queued for next wave)`
      : "NOT drained";
    lines.push(`  - ${leadName({ leadId: id, ...a })}: ${st}${a.error ? `; ask failed: ${a.error}` : ""}${held.length ? `; runner holds ${heldLine(held)}` : ""}`);
  }
  if (req.held?.gone?.length) lines.push(`  held by a gone owner (counted drainable): ${req.held.gone.map((u) => `${heldLine([u])} (${u.reason})`).join("; ")}`);
  if (req.held?.unresolved?.length) lines.push(`  held with no lead resolved: ${req.held.unresolved.map((u) => `${heldLine([u])} (${u.reason})`).join("; ")}`);
  // idea-674 review L1: a queued request reads no held list by design (held stays null until the window opens).
  // Calm Restarts U3: a server-only request skips runner drain and lead asks by design (held stays null).
  if (req.held === null && !TERMINAL.has(req.state) && req.state !== "queued" && req.state !== "chained" && req.mode !== "server-only") lines.push("  runner held list: unknown (runner unreachable or older)");
  if (req.laggards?.length) lines.push(`  fired at the deadline without: ${req.laggards.map((l) => `${leadName(l)} [${l.reason}]`).join("; ")}`);
  if (req.sync) lines.push(req.sync.ok ? `  synced ${req.sync.at}: runtime at ${String(req.sync.commit ?? "?").slice(0, 7)}${req.sync.built ? " (dist rebuilt)" : ""}` : `  sync-skipped reason=${req.sync.reason} (${req.sync.at})${req.sync.note ? `; ${req.sync.note}` : ""}`);
  else if ((needsBuild(req.needs) || req.autoBuild) && !TERMINAL.has(req.state)) lines.push("  needs build: sync-runtime (build if stale) runs before drain/classification");
  const helperAbortedInWait = req.state === "aborted" && Boolean(req.result?.controlAbort || (req.result && /^vs restart abort by .+ while the restart waited for runner idle/.test(String(req.abortReason ?? ""))));
  const launchNote = !req.launch ? ""
    : req.launch.pending
      ? (req.state === "done" ? " (launch confirmed by helper result)" : helperAbortedInWait ? "" : TERMINAL.has(req.state) ? " (launch did not confirm before abort)" : " (launch pending: waiting for helper result)")
      : req.launch.ok ? " (vs restart launched)"
      : ` (launch failed: ${req.launch.error})`;
  if (req.firedAt) lines.push(`  fired ${req.firedAt}${launchNote}`);
  if (req.state === "firing") lines.push(progressLine(progress, now) ?? (req.launch?.ok ? "  vs restart progress: none yet (the script writes vs-restart-progress.json once it holds the restart lock)" : req.launch?.pending ? "  vs restart progress: launch pending (pre-stop guard outcome not logged yet)" : "  vs restart progress: not launched yet"));
  if (req.result?.file) lines.push(`  result: ${req.result.file}${req.result.mode ? ` (mode ${req.result.mode})` : ""}`);
  if (req.wake) {
    const reasons = formatSkippedReasons(req.wake.skipped);
    lines.push(`  wake: ${(req.wake.woken ?? []).length} woken, ${(req.wake.skipped ?? []).length} skipped${reasons ? ` (${reasons})` : ""}`);
  }
  if (req.abortReason) lines.push(`  aborted: ${req.abortReason}`);
  if (req.state === "aborted" && !req.notifiedAt) {
    lines.push(Object.keys(req.asked ?? {}).length ? "  abort notice: the server tells the asked leads to lift their hold" : "  abort notice: no lead had been asked yet, so none is messaged");
  }
  for (const e of (req.events ?? []).slice(-6)) lines.push(`  ${e.at}  ${e.text}`);
  return lines.join("\n");
}

// ---- the driver -----------------------------------------------------------------------------------------------------

/** idea-398: does the request's --needs list carry the Live-Needs `build` token? */
export function needsBuild(needs) {
  return String(needs ?? "").toLowerCase().split(/[\s,]+/).includes("build");
}

/** Calm Restarts U3: does the request's --needs list explicitly request `runner-restart`? */
export function needsRunnerRestart(needs) {
  return String(needs ?? "").toLowerCase().split(/[\s,]+/).includes("runner-restart");
}

/** Calm Restarts U3: effective restart mode for a request (pre-upgrade requests without `mode` default to `"full"`). */
export function effectiveRequestMode(req) {
  return req?.mode === "server-only" ? "server-only" : "full";
}

/** Calm Restarts U3: does a successful restart record cover the request's mode? */
export function resultCoversRequest(r, req) {
  if (!r || r.ok !== true || r.dryRun) return false;
  return effectiveRequestMode(req) === "server-only" ? coversServer(r) : coversFull(r);
}

/** Solid465 U1 L3: detect transient `sync.lock` contention so a chained successor defers/retries instead of aborting. */
export const MAX_SYNC_LOCK_DEFERS = 8;
/** idea-4004: bounded retries when a live/present runner's /health times out during server-only mode classification. */
export const MAX_HEALTH_TIMEOUT_DEFERS = 4;
export function isSyncLockContention(reason) {
  const s = String(reason ?? "");
  if (/another sync holds the runtime lock/i.test(s)) return true;
  if (/sync\.lock/i.test(s) && /(?:timed?\s*out|waiting for lock|held by|busy|ELOCKTIMEOUT)/i.test(s)) return true;
  return false;
}

/**
 * Calm Restarts U3: fail-closed check for whether a restart request qualifies for the zero-drain `--server-only` fast path.
 * Returns `{ eligible: true, targetSha, bootCommit, closureSize }` or `{ eligible: false, reason }`.
 */
export function evaluateServerOnlyEligibility({
  req,
  syncResult = null,
  runnerHealth = null,
  stamp = null,
  runtimeDir = null,
  platform = process.platform,
  runnerCheck = runnerRestartNeeded,
  repoRoot = null,
} = {}) {
  if (req?.forceFull === true) return { eligible: false, reason: "force-full requested" };
  if (platform === "win32") return { eligible: false, reason: "win32 platform requires full restart" };
  if (needsRunnerRestart(req?.needs)) return { eligible: false, reason: "request explicitly needs runner-restart" };
  const bootCommit = typeof runnerHealth?.bootCommit === "string" ? runnerHealth.bootCommit.trim() : "";
  if (!bootCommit || !HEX_SHA_RE.test(bootCommit)) {
    return { eligible: false, reason: "runner /health missing valid bootCommit" };
  }
  const targetSha = String(syncResult?.targetSha ?? syncResult?.commit ?? stamp?.commit ?? "").trim();
  if (!targetSha || !HEX_SHA_RE.test(targetSha)) {
    return { eligible: false, reason: "missing valid targetSha" };
  }
  const rawTip = String(req?.tip ?? "").trim();
  if (HEX_SHA_RE.test(rawTip) && !tipMatches(rawTip, targetSha)) {
    return { eligible: false, reason: `targetSha ${targetSha.slice(0, 7)} does not match requested tip ${rawTip}` };
  }
  if (syncResult && syncResult.pending !== undefined) {
    if (!syncResult.pending || typeof syncResult.pending !== "object" || Array.isArray(syncResult.pending)) {
      return { eligible: false, reason: "sync pending is malformed" };
    }
    const pendingRunner = syncResult.pending["runner-restart"];
    if (pendingRunner !== undefined && (!Array.isArray(pendingRunner) || pendingRunner.length > 0)) {
      return { eligible: false, reason: `pending["runner-restart"] is non-empty (${Array.isArray(pendingRunner) ? pendingRunner.length : "invalid"})` };
    }
  } else {
    if (runtimeDir) {
      const liveNeedsFile = path.join(runtimeDir, "live-needs.json");
      if (fs.existsSync(liveNeedsFile)) {
        let liveNeeds = null;
        try { liveNeeds = JSON.parse(fs.readFileSync(liveNeedsFile, "utf8")); } catch { liveNeeds = "corrupt"; }
        if (!liveNeeds || typeof liveNeeds !== "object" || liveNeeds === "corrupt") {
          return { eligible: false, reason: "live-needs.json is unreadable or malformed" };
        }
        const pendingRunner = liveNeeds.pending?.["runner-restart"];
        if (pendingRunner !== undefined && (!Array.isArray(pendingRunner) || pendingRunner.length > 0)) {
          return { eligible: false, reason: `pending["runner-restart"] is non-empty (${Array.isArray(pendingRunner) ? pendingRunner.length : "invalid"})` };
        }
      }
    }
    const liveRunner = syncResult?.live?.needs?.["runner-restart"];
    if (Array.isArray(liveRunner) && liveRunner.length > 0) {
      return { eligible: false, reason: `live["runner-restart"] is non-empty (${liveRunner.length})` };
    }
  }
  const effectiveRepo = repoRoot ?? (typeof stamp?.repo === "string" && stamp.repo.trim() ? stamp.repo.trim() : null);
  let closure;
  try {
    closure = runnerCheck(bootCommit, targetSha, effectiveRepo ? { repoRoot: effectiveRepo } : {});
  } catch (e) {
    return { eligible: false, reason: `runnerRestartNeeded threw: ${clean(e?.message ?? e, 160)}` };
  }
  if (!closure || closure.needed !== false) {
    return { eligible: false, reason: `runner restart needed: ${clean(closure?.reason ?? "unknown", 160)}` };
  }
  return {
    eligible: true,
    targetSha: targetSha.toLowerCase(),
    bootCommit: bootCommit.toLowerCase(),
    closureSize: closure.closureSize ?? null,
  };
}

/**
 * The source checkout the live runtime was synced from: the runtime's build-stamp.json records its git common dir
 * (`<repo>/.git`). null when there is no stamp or it names no main checkout.
 */
export function syncRepoRoot(env = process.env) {
  const runtime = runtimeDirOf(env);
  try {
    const repo = JSON.parse(fs.readFileSync(path.join(runtime, "build-stamp.json"), "utf8"))?.repo;
    if (typeof repo !== "string" || path.basename(repo).toLowerCase() !== ".git") return null;
    return path.dirname(path.resolve(repo));
  } catch { return null; }
}

const SYNC_TIMEOUT_MS = 20 * 60_000; // sync-runtime's own lock staleMs: it outlasts a vite build
/** Earlier folded tips that must be ancestors of `req.tip` before building/restarting (Hub4 #3). */
export function foldedAncestors(req) {
  if (!Array.isArray(req?.tips) || req.tips.length < 2) return [];
  const tip = String(req.tip ?? "").trim();
  return req.tips.map((t) => String(t ?? "").trim()).filter((t) => t && t !== tip);
}

function resolveRefCommitAsync(repoRoot, ref) {
  return new Promise((resolve) => {
    execFile("git", ["-C", repoRoot, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { windowsHide: true, timeout: 15_000 }, (err, out) => {
      const sha = String(out ?? "").trim();
      resolve(!err && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null);
    });
  });
}

async function resolvePinnedTargetAsync(repoRoot, ref) {
  if (/^[0-9a-f]{7,40}$/i.test(ref)) {
    const branchSha = await resolveRefCommitAsync(repoRoot, `refs/heads/${ref}`);
    if (branchSha) return branchSha;
    const tagSha = await resolveRefCommitAsync(repoRoot, `refs/tags/${ref}`);
    if (tagSha) return tagSha;
    return ref;
  }
  return resolveRefCommitAsync(repoRoot, ref);
}

/**
 * Run the tip sync via the live runtime (its git guard, drain guard, build-if-stale and copy) async, so the loop never
 * blocks. Never --force and never the owner's drain override: a guard that says no is reported, not bypassed.
 * Returns { ok: true, commit, built, warnings? } | { ok: false, reason }.
 */
export async function runSyncAsync({ env = process.env, repoRoot = syncRepoRoot(env), timeoutMs = SYNC_TIMEOUT_MS, tip = null, ancestors = [], expectedBase = null } = {}) {
  if (!repoRoot) return { ok: false, reason: "the live runtime has no build-stamp.json naming its source checkout" };
  // The stamp names the object store and shared dependencies. Its checkout can be hundreds of commits behind.
  const script = path.join(import.meta.dirname, "restart-sync.mjs");
  // idea-2622 L3: fail cleanly with a direct reason if the restart-sync helper is missing.
  if (!fs.existsSync(script)) return { ok: false, reason: `restart-sync helper not found: ${script}` };
  const resultFile = path.join(os.tmpdir(), `vs-sync-result-${process.pid}-${randomBytes(4).toString("hex")}.json`);
  const e = { ...env, VIBESQUAD_SYNC_RESULT: resultFile, VIBESQUAD_SYNC_FORCE: "", VIBESQUAD_IGNORE_DRAIN: "" };
  for (const k of AGENT_ENV_KEYS) delete e[k];
  const wantTip = typeof tip === "string" && tip.trim() ? tip.trim() : null;
  const wantExpectedBase = typeof expectedBase === "string" && expectedBase.trim() ? expectedBase.trim() : null;
  const reqAncestors = Array.isArray(ancestors) ? ancestors.map((a) => String(a ?? "").trim()).filter(Boolean) : [];
  const allRequested = [wantTip, ...reqAncestors].filter(Boolean);
  let pinnedTip = wantTip;
  if (wantTip) {
    const sha = await resolvePinnedTargetAsync(repoRoot, wantTip);
    if (!sha) return { ok: false, reason: `refused: requested tip ${wantTip} is not a known commit` };
    pinnedTip = sha;
  }
  const pinnedAncestors = [];
  for (const a of reqAncestors) {
    const sha = await resolvePinnedTargetAsync(repoRoot, a);
    if (!sha) return { ok: false, reason: `refused: earlier folded tip ${a} is not a known commit` };
    pinnedAncestors.push(sha);
  }
  const pinnedTargets = [pinnedTip, ...pinnedAncestors].filter(Boolean);
  const args = [
    script,
    ...(pinnedTip ? ["--tip", pinnedTip] : []),
    ...pinnedAncestors.flatMap((a) => ["--require-ancestor", a]),
    ...(wantExpectedBase ? ["--expected-base", wantExpectedBase] : []),
  ];
  return new Promise((resolve) => {
    let out = "";
    let child;
    const done = (r) => { try { fs.rmSync(resultFile, { force: true }); } catch {} resolve(r); };
    try {
      child = spawn(process.execPath, args, { env: e, cwd: repoRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) { done({ ok: false, reason: `sync-runtime did not start: ${clean(err?.message ?? err, 200)}` }); return; }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (b) => { out = (out + b).slice(-4000); });
    child.stderr.on("data", (b) => { out = (out + b).slice(-4000); });
    child.on("error", (err) => { clearTimeout(timer); done({ ok: false, reason: `sync-runtime did not start: ${clean(err?.message ?? err, 200)}` }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      let res = null;
      try { res = JSON.parse(fs.readFileSync(resultFile, "utf8")); } catch {}
      if (res?.synced) {
        const syncedCommit = res.targetSha ?? res.commit ?? null;
        if (pinnedTargets.length > 0) {
          const matched = Boolean(syncedCommit) && pinnedTargets.some((t) => tipMatches(t, syncedCommit));
          if (!matched) {
            return done({ ok: false, reason: `synced commit ${String(syncedCommit ?? "?").slice(0, 7)} does not match requested tip(s) ${allRequested.join(", ")}` });
          }
        }
        const warnings = Array.isArray(res.warnings) ? res.warnings.map((w) => String(w ?? "").trim()).filter(Boolean) : [];
        return done({
          ok: true,
          commit: syncedCommit,
          baseSha: res.baseSha ?? null,
          targetSha: syncedCommit,
          built: Boolean(res.built),
          ...(res.live !== undefined ? { live: res.live } : {}),
          ...(res.pending !== undefined ? { pending: res.pending } : {}),
          ...(warnings.length ? { warnings } : {}),
        });
      }
      const tail = out.trim().split(/\r?\n/).pop() ?? "";
      const why = timedOut ? `sync-runtime timed out after ${Math.round(timeoutMs / 60_000)} min`
        : res?.skipped ? `skipped: ${res.skipped}`
        : res?.refused ? `refused: ${res.refused}`
        : res?.error ? `failed: ${clean(res.error, 200)}`
        : res ? "sync-runtime reported no sync"
        : `sync-runtime exited ${code} without a result${tail ? ` (${tail})` : ""}`;
      done({ ok: false, reason: why });
    });
  });
}

/**
 * Where the live runtime stands against the request's tip when its sync did not run: the runtime build-stamp commit and
 * `git rev-list --count <that>..<tip>` in the source checkout (async: the loop never blocks). Unknown parts are null.
 */
export function runtimeLagAsync(req, { env = process.env, repoRoot = syncRepoRoot(env) } = {}) {
  const runtime = runtimeDirOf(env);
  let sha = null;
  try { sha = JSON.parse(fs.readFileSync(path.join(runtime, "build-stamp.json"), "utf8"))?.commit ?? null; } catch {}
  if (typeof sha !== "string" || !/^[0-9a-f]{7,40}$/i.test(sha)) sha = null;
  if (!sha || !repoRoot || !TIP_RE.test(String(req?.tip ?? ""))) return Promise.resolve({ sha, behind: null });
  return new Promise((resolve) => {
    execFile("git", ["-C", repoRoot, "rev-list", "--count", `${sha}..${req.tip}`], { windowsHide: true, timeout: 15_000 }, (err, out) => {
      const n = Number.parseInt(String(out ?? "").trim(), 10);
      resolve({ sha, behind: !err && Number.isFinite(n) ? n : null });
    });
  });
}

/** The 11-20 02:54 regression guard: the one phrase every restart-done line and watch ping carries after a skipped sync. */
export function notUpdatedNote({ sha = null, behind = null, tip = "?", reason = "unknown" } = {}) {
  return `runtime NOT updated: still ${sha ? String(sha).slice(0, 7) : "?"}, ${Number.isInteger(behind) ? behind : "?"} behind ${tip}, reason ${fitLogWord(clean(reason, 1000), NOTE_REASON_MAX)}`;
}

/** vs log rejects text over 240 chars (cli/vs.mjs MAX_TEXT, vibesquad-api POST /log): an over-long line is lost, not cut. */
export const LOG_MAX = 240;
const FEEDBACK_MAX = LOG_MAX - "restart-feedback: ".length; // the CLI prefixes metric subtypes
const NOTE_REASON_MAX = 80; // keeps 'restart-done <tip> (restart-request <id>); <note>' inside FEEDBACK_MAX
/** Head-preserving cut to `max` chars (the important part of every line here comes first). */
export function fitLog(text, max = LOG_MAX) {
  const t = String(text ?? "");
  return t.length <= max ? t : `${t.slice(0, max - 3).trimEnd()}...`;
}

/** Word-boundary head-preserving cut to `max` chars (falls back to hard slice only for a single overlong token). */
function fitLogWord(text, max = LOG_MAX) {
  const t = String(text ?? "").trim();
  if (max <= 0) return "";
  if (t.length <= max) return t;
  if (max <= 3) return t.slice(0, max);
  const limit = max - 3;
  let cut = t.slice(0, limit);
  if (!/\s/.test(t[limit] ?? "")) {
    const sp = cut.lastIndexOf(" ");
    if (sp > Math.floor(limit / 2)) cut = cut.slice(0, sp);
  }
  cut = cut.replace(/[\s,;:.]+$/, "");
  if (!cut) cut = t.slice(0, limit).trimEnd();
  return `${cut}...`;
}

/** The restart-feedback line for a pre-fire sync outcome (idea-398). */
export function syncFeedbackText(req, r) {
  if (r?.ok) {
    const sha = String(r.commit ?? "").slice(0, 7) || "?";
    const off = r.commit && /^[0-9a-f]{7,40}$/i.test(req.tip) && !tipMatches(req.tip, r.commit) ? `; HEAD ${sha} is not the requested tip ${req.tip}` : "";
    return `restart-request ${req.id} synced the runtime to ${sha}${r.built ? " (dist rebuilt)" : ""} before vs restart (needs build)${off}`;
  }
  // With the note (the loop always adds it) the reason lives in the note: one line, inside the log limit.
  if (r?.note) return `sync-refused (restart-request ${req.id}, needs build), restart aborted: ${r.note}`;
  return `sync-refused reason=${clean(r?.reason ?? "unknown", 300)} (restart-request ${req.id}, tip ${req.tip}, needs build): restart aborted, old runtime kept`;
}

/** The needs-you line for the Overlord's lane when the restart is refused before stopping/swapping (Hub4 #4). */
export function notUpdatedNeedsYouText(req, note) {
  const prefix = `restart-request ${req?.id ?? "?"} refused before restart (old runtime kept): `;
  const action = "Fix the reason, request again.";
  const rawNote = String(note ?? "").replace(/\s+/g, " ").trim();
  const sep = /[.!?]$/.test(rawNote) ? " " : ". ";
  const full = rawNote ? `${prefix}${rawNote}${sep}${action}` : `${prefix}${action}`;
  if (full.length <= LOG_MAX) return full;
  // idea-3055: budget the variable note first so the request id, core status, and trailing action are never chopped mid-word.
  const maxTruncated = LOG_MAX - prefix.length - 1 - action.length;
  if (maxTruncated <= 3) return fitLog(`${prefix}${action}`, LOG_MAX);
  const fitted = fitLogWord(rawNote, Math.min(maxTruncated, rawNote.length - 1));
  const joiner = /[.!?]$/.test(fitted) ? " " : ". ";
  return `${prefix}${fitted}${joiner}${action}`;
}

const VS_CLI = path.resolve(import.meta.dirname, "..", "cli", "vs.mjs");
const AGENT_ENV_KEYS = ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_ORD", "VS_PROFILE"];
/** Distinct exit code from `vs restart` when the helper started but pre-stop guard outcome is still pending (idea-4011 M1). */
export const RESTART_PENDING_EXIT_CODE = 75;
const RESTART_PENDING_RE = /^vs restart: still pending:/m;

/**
 * One `vs` call as the owner's shell (agent identity stripped, as restart-runtime's runVs), async: the server loop never blocks.
 * idea-572: the `node vs.mjs` child is created in the off-loop worker (server/git-spawn.mjs execOffLoop). A plain spawn() here
 * still paid the synchronous CreateProcess on the server loop: loop-lag 11-22 08:23-09:38Z, 34 stalls / 52s (max 4.8s) during
 * one restart drain's asks and logs. Same contract: { ok, out } on exit 0, else { ok:false, error } (last 300 chars of
 * stdout+stderr, or the exit/failure reason); killed at timeoutMs; never rejects. `exec` is a test seam.
 */
/** idea-3893 (Solid971 M2): the first `vs restart: refused: ...` line of a `vs restart` run's output, whole (null when none). */
export function restartRefusalLine(text) {
  const m = /(?:^|\n)[^\n]*?(vs restart: refused:[^\n]*)/.exec(String(text ?? ""));
  return m ? m[1].trim() : null;
}

export function runVsAsync(args, { env = process.env, timeoutMs = 60_000, exec = execOffLoop } = {}) {
  const e = { ...env };
  for (const k of AGENT_ENV_KEYS) delete e[k];
  return Promise.resolve()
    .then(() => exec(process.execPath, [VS_CLI, ...args], { cwd: path.dirname(path.dirname(VS_CLI)), env: e, timeoutMs, maxBuffer: 8 * 1024 * 1024 }))
    .then((r) => {
      const text = `${r?.out ?? ""}${r?.err ?? ""}`.trim().slice(-300);
      if (r?.code === RESTART_PENDING_EXIT_CODE) return { ok: false, pending: true, code: RESTART_PENDING_EXIT_CODE, out: text, error: text || "restart still pending" };
      if (r?.ok) return { ok: true, out: text };
      // idea-3893 (Solid971 M2): the 300-char tail can drop the head of a guard refusal (the coordinator error and the file to
      // repair), and the result file may not have been saved. Keep the full `vs restart: refused:` line on its own.
      const refusal = restartRefusalLine(`${r?.out ?? ""}\n${r?.err ?? ""}`);
      return { ok: false, error: text || (typeof r?.code === "number" ? `exit ${r.code}` : String(r?.msg || "failed").slice(0, 300)), ...(refusal ? { refusal } : {}) };
    })
    .catch((err) => ({ ok: false, error: String(err?.message ?? err).slice(0, 300) }));
}

/**
 * idea-1856: true when `req.requestedBy` (an agent) owns a watch that reports THIS request's outcome: the watch pings it,
 * so the request's close notice would be a second prompt for the same news (Bug13, 12-11 21:10Z). `req` is the request as
 * it closes (state, result). false for the owner, no requester, or an unreadable registry (the notice goes out).
 * H1b / H1c (idea-2268, Gemini rn-c5c368a94b2a, rn-4a097b6c4d27): a non-cancelled set with a restart item that reports this
 * request (server/watch-sets.mjs classifyItem, idea-2430 binding):
 * - which items: bound to this request (item.request === req.id), every outcome; unbound (no ref, no request) only when the
 *   request has a restart record whose verdict is the request's (not a no-record abort, which the unbound item never sees;
 *   not a build-stamp abort, result.degraded) that finished after the set was armed; bound to another request or a ref: never.
 * - a fired set is frozen: it reported this request only if it fired at/after the request fired and its restart record
 *   finished (createdAt when it never fired) and the item's verdict there is this outcome: done for a done request, a
 *   request-aborted / restart-failed stall for an aborted one.
 * - an armed set still pings: not an item already done when the request aborted (it will say done), not an unbound item
 *   that finished on an earlier restart. A stalled item whose stall ping is spent counts: stepSet re-pings it when its
 *   stall reason or report changes (H1c).
 */
const ABORT_REPORT_REASONS = new Set(["request-aborted", "restart-failed"]);
export function requesterHasRestartWatch(req, { home } = {}) {
  const by = String(req?.requestedBy ?? "");
  if (!by || by === "owner") return false;
  const res = req?.result && typeof req.result === "object" ? req.result : null;
  const recFin = Date.parse(res?.finishedAt ?? "") || 0;
  const since = Math.max(Date.parse(req?.firedAt ?? "") || Date.parse(req?.createdAt ?? "") || 0, recFin);
  const aborted = req?.state === "aborted";
  const unboundReports = typeof res?.file === "string" && res.file !== "" && res.degraded !== true;
  const reports = (w, i) => {
    if (i?.kind !== "restart" || i.ref) return false;
    if (i.request ? !(typeof req?.id === "string" && i.request === req.id) : !(unboundReports && recFin >= (Date.parse(w.createdAt ?? "") || 0))) return false;
    if (w.firedAt) {
      if ((Date.parse(w.firedAt) || 0) < since) return false;
      return aborted ? i.state === "stalled" && ABORT_REPORT_REASONS.has(i.reason) : i.state === "done";
    }
    if (i.state === "done") return !aborted && Boolean(i.request);
    return true;
  };
  try {
    return listWatches({ owner: by, all: true }, { home }).some((w) => !w.cancelledAt && (w.items ?? []).some((i) => reports(w, i)));
  } catch {
    return false;
  }
}

/** idea-695 / Calm Restarts S2, S3 & U3: `vs restart` args for a request's fire: optional `--server-only`, `--requester <id>`, `--request-id <req.id>`, and `--expected-commit <targetSha>`. */
export function fireArgs(req) {
  const args = [];
  if (req?.mode === "server-only") args.push("--server-only");
  const by = String(req?.requestedBy ?? "");
  if (by && by !== "owner" && /^[A-Za-z0-9][\w.-]{0,63}$/.test(by)) args.push("--requester", by);
  const id = String(req?.id ?? "");
  if (id && REQUEST_ID_RE.test(id)) args.push("--request-id", id);
  const expectedCommit = String(req?.sync?.targetSha ?? req?.sync?.commit ?? req?.targetSha ?? "").trim();
  if (expectedCommit && /^[0-9a-f]{7,40}$/i.test(expectedCommit)) args.push("--expected-commit", expectedCommit.toLowerCase());
  return args;
}

/**
 * The server loop. Deps (all injectable for tests): listAgents() -> runner agents, heldList() -> { ids, work } | null,
 * listAgentsWithArchived() -> the same list plus archived records (read only when a held id is not in listAgents(), so an
 * archived holder resolves as a gone owner, not "not in the runner's agent list"; idea-475 R2),
 * runVs(args) -> { ok, error? } (logs, sends), fire() -> { ok, error? } (the existing `vs restart` path), teams() -> registry.
 * tick() reads the inputs outside the lock, steps under it, persists, then runs the effects; it never overlaps itself.
 */
export function createRestartRequestLoop({
  home, rootDir = path.resolve(import.meta.dirname, ".."),
  env = process.env,
  listAgents,
  listAgentsWithArchived = null,
  getAgentsByIds = null,
  updateLeadLabels = null,
  slotPressure, warmSessionMinIdleMs,
  heldList = async () => null,
  runnerHealth = async () => null,
  runnerState = async () => {
    const { procInfo } = await import("../scripts/restart-runtime.mjs");
    return detectRunnerState(runnerHomeOf(home), {
      alive: pidAlive,
      procInfo: (pid) => procInfo(pid, { attempts: 1 }),
      now: now(),
    });
  },
  runnerCheck = runnerRestartNeeded,
  platform = process.platform,
  runVs = (args) => runVsAsync(args),
  // idea-695: the fire names the request's requester, so its own held work does not hold or defer the restart it asked for.
  fire = (req) => runVsAsync(["restart", ...fireArgs(req)], { timeoutMs: 120_000 }),
  sync = (req) => runSyncAsync({ env, tip: req?.tip ?? null, ancestors: foldedAncestors(req) }),
  runtimeLag = (req) => runtimeLagAsync(req, { env }),
  stampOf = () => readBuildStamp(runtimeDirOf(env)),
  teams = () => loadTeamsRegistry(),
  // B11a: lowercased ids of asleep Squads, read each tick (mtime-cached).
  asleepTeams = () => asleepTeamIds(readTeamsConfig()),
  // W2-2 I6: the registry projectPause reads (direction hold/park, asleep folder) for scheduler projects.
  pauseRegistry = () => loadRegistry(readTeamsConfig()),
  now = () => Date.now(),
  tickMs = TICK_MS,
  log = () => {},
  // idea-476: { set(req), clear(id), rediscover?() } over the runner's /drain/request; the default holds nothing (tests, no runner).
  drain = null,
  drainAdmitTimeoutMs = 3000,
  drainAdmitIntervalMs = DRAIN_ADMIT_INTERVAL_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  // idea-653: the firing request's script progress (readRestartProgress); a test seam for the pid check.
  progressOf = (req) => readRestartProgress(home, req),
  // idea-3830: live running conference rounds from <vsHome>/conference-rooms.json; a test seam.
  conferencesOf = (ms) => liveConferenceRounds(vsHomeOf(home), { now: ms }),
  // idea-1856: does the request's requester have its own `vs watch --restart` (armed, or fired since the request)? Then the
  // watch pings it and the close notice skips it. Fail open to "not watched" (it gets the notice) on an unreadable registry.
  requesterWatch = (req) => requesterHasRestartWatch(req, { home }),
  autoDrainCap = autoDrainCapOf(env),
  autoDrainStaggerMs = autoDrainStaggerMsOf(env),
  reconcileCommitments = reconcileRestartWithCommitments,
} = {}) {
  let busy = null;
  // The request id this process last set the runner drain for; null once released. `undefined` at start: an earlier server
  // process (a server restart mid-request) may have set one, so the first release clears whatever request drain the runner
  // holds instead of leaving it to its TTL.
  let drainHeld;
  // S1 (RC3): bounded gate-closed deferral state for the current request:
  // { id, firstAt, until, maxUntil, rediscoveryFailures, exhausted } | null.
  // Bounded by the 409's `until` (<= RESTART_GATE_MAX_TTL_MS = 120s), the rediscovery window, and a failure cap so
  // one 409 followed by repeated 503/500/403/401/transport errors (or stuck 409s) can never hold a request forever.
  let drainGatePending = null;

  function activeGatePending(id, tNow = now()) {
    const p = drainGatePending;
    if (!p || p.id !== id || p.exhausted) return null;
    if (tNow >= p.maxUntil || tNow >= p.until || tNow - p.firstAt >= DRAIN_GATE_REDISCOVERY_MAX_MS || p.rediscoveryFailures >= DRAIN_GATE_MAX_REDISCOVERY_ATTEMPTS) {
      return null;
    }
    return p;
  }

  function expireGatePending(id, reason) {
    if (!drainGatePending || drainGatePending.id !== id) return;
    if (!drainGatePending.exhausted) {
      drainGatePending = { ...drainGatePending, exhausted: true };
      log(`restart-request ${id}: runner restart gate deferral expired (${reason}); falling back to normal step`);
    }
  }

  function readLiveCurrent() {
    try { return readRestartRequest(home); } catch { return null; }
  }
  function isCurrentOpen(id) {
    const live = readLiveCurrent();
    return Boolean(live && live.id === id && !TERMINAL.has(live.state));
  }
  function isDrainWanted(id) {
    const live = readLiveCurrent();
    return Boolean(live && live.id === id && requestHoldsDrain(live, now()));
  }
  function isNoticeValid(id, actionReq) {
    const live = readLiveCurrent();
    if (!live) return false;
    if (live.id === id) return true;
    // Terminal close/lift notices belong to their already-notified request (`id`) and are harmless to any replacement.
    if (TERMINAL.has(actionReq?.state)) return true;
    return false;
  }

  async function holdDrain(req, { timeoutMs = drainAdmitTimeoutMs } = {}) {
    if (!drain) return { status: "accepted", attempts: 0, gateClosed: false };
    if (!isDrainWanted(req.id)) {
      if (drainGatePending?.id === req.id) drainGatePending = null;
      return { status: "cancelled", reason: "stale", attempts: 0, gateClosed: false };
    }
    const tStart = now();
    const pending = activeGatePending(req.id, tStart);
    const adm = await admitRunnerDrain({
      attempt: () => drain.set(req),
      shouldContinue: () => isDrainWanted(req.id),
      rediscover: drain.rediscover ?? null,
      sleep,
      now,
      timeoutMs,
      intervalMs: drainAdmitIntervalMs,
      rediscoveryWindowMs: DRAIN_GATE_REDISCOVERY_MAX_MS,
      gateClosed: Boolean(pending),
      gateUntil: pending?.until ?? null,
      gateMaxUntil: pending?.maxUntil ?? null,
      gateStartedAt: pending?.firstAt ?? null,
    });
    if (adm.status === "cancelled") {
      if (drainGatePending?.id === req.id) drainGatePending = null;
      return adm;
    }
    if (!isDrainWanted(req.id)) {
      if (drainGatePending?.id === req.id) drainGatePending = null;
      if (adm.status === "accepted") {
        try { await drain.clear(req.id); } catch (e) { log(`restart-request ${req.id}: stale runner drain not cleared (${e?.message ?? e}); it lapses within ${REQUEST_DRAIN_TTL_MS / 60_000} min`); }
        if (drainHeld === req.id) drainHeld = null;
      }
      return { ...adm, status: "cancelled", reason: "stale" };
    }
    handleDrainAdmission(adm, {
      onAccepted: () => {
        drainHeld = req.id;
        if (drainGatePending?.id === req.id) drainGatePending = null;
      },
      onDeferred: () => {
        const firstAt = pending?.firstAt ?? adm.gateStartedAt ?? tStart;
        const maxUntil = pending?.maxUntil ?? adm.gateMaxUntil ?? (firstAt + RESTART_GATE_MAX_TTL_MS);
        const until = Math.min(adm.gateUntil ?? (firstAt + RESTART_GATE_DEFAULT_TTL_MS), maxUntil);
        const isRediscovery = adm.lastStatus !== 409;
        const rediscoveryFailures = isRediscovery ? (pending?.rediscoveryFailures ?? 0) + 1 : (pending?.rediscoveryFailures ?? 0);
        drainGatePending = { id: req.id, firstAt, until, maxUntil, rediscoveryFailures, exhausted: false };
        if (isRediscovery && rediscoveryFailures >= DRAIN_GATE_MAX_REDISCOVERY_ATTEMPTS) {
          expireGatePending(req.id, `max rediscovery attempts (${rediscoveryFailures})`);
          return;
        }
        log(`restart-request ${req.id}: runner drain deferred (restart gate closed: ${adm.error}); waiting for runner swap before firing`);
      },
      onGateExpired: () => {
        if (drainGatePending?.id === req.id) expireGatePending(req.id, adm.error || adm.reason);
        else {
          drainGatePending = { id: req.id, firstAt: tStart, until: tStart, maxUntil: tStart, rediscoveryFailures: DRAIN_GATE_MAX_REDISCOVERY_ATTEMPTS, exhausted: true };
          log(`restart-request ${req.id}: runner restart gate deferral expired (${adm.error || adm.reason}); falling back to normal step`);
        }
      },
      onFailed: () => {
        if (pending) expireGatePending(req.id, `non-rediscovery error: ${adm.error}`);
        log(`restart-request ${req.id}: runner drain not set (${adm.error}); new background work is not refused`);
      },
    });
    if (adm.status === "deferred" && drainGatePending?.id === req.id && drainGatePending.exhausted) {
      return { ...adm, status: "gate-expired", reason: "restart-gate-expired" };
    }
    return adm;
  }
  async function releaseDrain(onlyId = null) {
    const live = readLiveCurrent();
    // If this process holds a drain for a different request than the live one, or the live request is terminal,
    // clear the HELD drain by its own id (DELETE /drain/request is id-scoped, so clearing A never clears B).
    const staleHeld = Boolean(drainHeld && (!live || live.id !== drainHeld || TERMINAL.has(live.state)));
    if (onlyId && !staleHeld) {
      if (drainHeld !== undefined && drainHeld !== onlyId) return;
      if (live && live.id !== onlyId && !TERMINAL.has(live.state)) return;
      if (live && live.id === onlyId && drainHeld === undefined && requestHoldsDrain(live, now())) return;
    }
    if (!drain || drainHeld === null) {
      if (!onlyId || drainGatePending?.id === onlyId) drainGatePending = null;
      return;
    }
    const openLive = live && !TERMINAL.has(live.state) && requestHoldsDrain(live, now()) ? live : null;
    let id = drainHeld ?? null;
    let probed = false;
    if (drainHeld === undefined) {
      let h = tickHealth;
      if (h === undefined) {
        try { h = await runnerHealth(); } catch (e) {
          if (!live || !TERMINAL.has(live.state)) { log(`restart-request: runner drain owner unreadable (${e?.message ?? e}); will retry`); return; }
          h = null;
        }
      }
      if (h && Object.hasOwn(h, "drain")) {
        probed = true;
        const holder = h.drain?.request;
        if (!holder) { drainHeld = null; if (!onlyId || drainGatePending?.id === onlyId) drainGatePending = null; return; }
        const owner = typeof holder.id === "string" && holder.id.trim() ? holder.id.trim() : null;
        if (owner ? openLive?.id === owner : Boolean(openLive)) return;
        id = owner;
      } else {
        id = onlyId || (live && !TERMINAL.has(live.state) ? undefined : (live?.id ?? null));
        if (id === undefined) return;
      }
    }
    if (id === null || !drainGatePending || drainGatePending.id === id) drainGatePending = null;
    try {
      const res = await drain.clear(id);
      const hasDrain = Boolean(res && typeof res === "object" && Object.hasOwn(res, "drain") && (res.drain === null || typeof res.drain === "object"));
      const resHolder = hasDrain ? res.drain?.request : undefined;
      const targetId = typeof id === "string" && id.trim() ? id.trim() : null;
      const resHolderId = typeof resHolder?.id === "string" && resHolder.id.trim() ? resHolder.id.trim() : null;
      const drainGone = hasDrain && res.ok !== false && (!resHolder || resHolderId !== targetId);
      if (probed ? (res?.cleared === true || (drainGone && !resHolder)) : ((res?.cleared !== false && res?.ok !== false) || drainGone)) {
        drainHeld = null;
        if (!probed && drainGone && resHolder) {
          log(`restart-request ${id ?? "(earlier process)"}: runner drain held by ${clean(resHolderId) || "(unknown id)"}; stopping clear retries`);
        }
      } else log(`restart-request ${id ?? "(earlier process)"}: runner drain clear not confirmed (cleared=${String(res?.cleared)}); will retry`);
    } catch (e) { log(`restart-request ${id ?? "(earlier process)"}: runner drain not cleared (${e?.message ?? e}); it lapses within ${REQUEST_DRAIN_TTL_MS / 60_000} min`); }
  }
  let scanned = null; // { id, at }: the last drained-log scan for this request (in memory: a restarted server rescans once)
  let timer = null;

  const logArgs = (req, text) => ["log", "restart-feedback", fitLog(text, FEEDBACK_MAX), ...(req.team && req.lane ? ["--team", req.team, "--lane", req.lane] : [])];

  /** Abort a request after a non-transient sync refusal, emitting sync-refused, blocker (idea-4630), and lead/requester notices. */
  async function abortOnSyncRefusal(req, s, preStamp, asleep, leads) {
    try {
      const pre = readRestartRequest(home);
      if (!pre || pre.id !== req.id || TERMINAL.has(pre.state)) return false;
    } catch {}
    let lag = null;
    try { lag = await runtimeLag(req); } catch {}
    const failed = { ...s, ok: false, note: notUpdatedNote({ sha: lag?.sha ?? preStamp?.commit ?? null, behind: lag?.behind ?? null, tip: req.tip, reason: s?.reason ?? "unknown" }) };
    const text = syncFeedbackText(req, failed);
    const gotSha = (lag?.sha ?? preStamp?.commit ?? null);
    const gotShort = gotSha ? String(gotSha).slice(0, 7) : "?";
    const wantShort = /^[0-9a-f]{13,40}$/i.test(String(req.tip ?? "")) ? String(req.tip).slice(0, 7) : String(req.tip ?? "?");
    let abortedHere = false;
    let closeActions = [];
    let syncRequesters = [];
    await mutateAsync(home, (doc) => {
      if (!doc.current || doc.current.id !== req.id || TERMINAL.has(doc.current.state)) return;
      abortedHere = true;
      const nowMs = now();
      const at = iso(nowMs);
      const failReason = `${DONE_TEXT} FAILED (sync refused; runtime ${gotShort} != tip ${wantShort}): ${clean(failed.reason ?? "unknown", 240)}`;
      doc.current.sync = { ok: false, at, reason: clean(failed.reason ?? "unknown", 300), note: failed.note };
      syncRequesters = [doc.current.requestedBy, ...(Array.isArray(doc.current.requesters) ? doc.current.requesters : [])];
      const fin = finishRequest(doc, doc.current, {
        state: "aborted",
        reason: failReason,
        result: { file: null, ok: false, refused: true, stampCommit: gotSha, expectedTip: req.tip, finishedAt: at },
      }, { now: nowMs, actions: [], asleep, leads, requester: false }); // requesters get the needs-you below
      closeActions = fin.actions;
    });
    if (!abortedHere) return false;
    log(text);
    if (!isNoticeValid(req.id, { state: "aborted" })) return false;
    const lr = await runVs(logArgs(req, text)).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    if (!lr?.ok) log(`restart-request ${req.id}: sync log failed: ${lr?.error}`);
    if (!isNoticeValid(req.id, { state: "aborted" })) return false;
    const ny = notUpdatedNeedsYouText(req, failed.note);
    const nr = await runVs(["log", "blocker", ny, ...(req.team && req.lane ? ["--team", req.team, "--lane", req.lane] : [])]).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    if (!nr?.ok) log(`restart-request ${req.id}: blocker log failed: ${nr?.error}`);
    const closeSent = new Set();
    for (const whoRaw of syncRequesters) {
      const who = String(whoRaw ?? "");
      if (!who || who === "owner" || closeSent.has(who)) continue;
      if (!isNoticeValid(req.id, { state: "aborted" })) return false;
      closeSent.add(who);
      const sr = await runVs(["send", who, ny, "--server-ping"]).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
      if (!sr?.ok) log(`restart-request ${req.id}: send to ${who} failed: ${sr?.error}`);
    }
    for (const ca of closeActions) {
      if (ca.kind === "send") {
        if (!ca.resolved) {
          const to = await currentLeadFor(ca.leadId, req.asked?.[ca.leadId]);
          if (to !== ca.leadId) log(`restart-request ${req.id}: notice for ${ca.leadId} routed to current lead ${to}`);
          ca.leadId = to;
        }
        if (closeSent.has(ca.leadId)) continue;
        closeSent.add(ca.leadId);
      }
      if (!isNoticeValid(req.id, { state: "aborted" })) return false;
      const cr = await runVs(ca.kind === "log" ? logArgs(req, ca.text) : ["send", ca.leadId, ca.text, "--server-ping"]).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
      if (!cr?.ok) log(`restart-request ${req.id}: ${ca.kind}${ca.leadId ? ` ${ca.leadId}` : ""} failed: ${cr?.error}`);
    }
    await releaseDrain(req.id);
    return true;
  }

  /** idea-871: the id a notice for asked lead `id` goes to: itself while it is a current lead; else its lane's current lead; else itself (no lead at all: today's behaviour). */
  async function currentLeadFor(id, asked) {
    try {
      const live = liveLeads(await listAgents(), teams());
      if (live.some((l) => l.leadId === id)) return id;
      const team = String(asked?.team ?? "").toLowerCase();
      const lane = String(asked?.lane ?? "").toLowerCase();
      const same = live.filter((l) => String(l.team).toLowerCase() === team && String(l.lane).toLowerCase() === lane);
      return same.length === 1 ? same[0].leadId : id;
    } catch {
      return id;
    }
  }

  let tickHealth;
  async function run() {
    tickHealth = undefined;
    let cur;
    try { cur = readRestartRequest(home); } catch (e) {
      // Fail closed both ways (idea-476): an unreadable request file is no open request. Background starts are NOT refused
      // (a drain held on a file nobody can read would block every lane's suites until it lapses), and nothing is stepped,
      // so no lead is marked drained and nothing fires. Logged every tick until the file is readable again.
      log(`restart-request: ${REQUEST_FILE} unreadable (${e?.message ?? e}): runner drain released, background starts allowed, no lead marked drained, nothing fired`);
      await releaseDrain();
      return { state: null, actions: [], unreadable: true };
    }
    if (!cur || TERMINAL.has(cur.state) || (drainHeld && drainHeld !== cur.id)) await releaseDrain(cur?.id ?? null);
    if (!cur || (TERMINAL.has(cur.state) && cur.notifiedAt)) return { state: cur?.state ?? null, actions: [] };
    if (drainGatePending && drainGatePending.id !== cur.id) drainGatePending = null;
    if (drainGatePending && drainGatePending.id === cur.id && !drainGatePending.exhausted && !activeGatePending(cur.id, now())) {
      expireGatePending(cur.id, "gate TTL or rediscovery window elapsed");
    }
    let open = !TERMINAL.has(cur.state) && cur.state !== "firing";
    // Before the scheduled time the queue needs no agent list, held list or log scan.
    const due = queueDue(cur, now());
    // L5: share one drain-admission wait budget across the entire tick (never stall 2x drainAdmitTimeoutMs).
    const tickDrainDeadline = now() + Math.max(0, Number(drainAdmitTimeoutMs) || 0);
    const remainingDrainTimeout = () => Math.max(0, tickDrainDeadline - now());
    // S1 (RC3): if a previous tick saw HTTP 409 (restart gate closed) for this request and the bounded deferral is
    // still active, admit the drain BEFORE stepping or persisting `firing` so 503/transport errors or concurrent folds
    // never drop the deferral and launch.
    let preAttempted = null;
    if (drain && activeGatePending(cur.id, now()) && requestHoldsDrain(cur, now())) {
      const adm = await holdDrain(cur, { timeoutMs: remainingDrainTimeout() });
      if (adm.status === "cancelled") return { state: null, actions: [], dropped: true };
      if (adm.status === "deferred") return { state: cur.state, actions: [], deferred: "restart-gate" };
      preAttempted = { id: cur.id, state: cur.state, exhausted: Boolean(drainGatePending?.id === cur.id && drainGatePending.exhausted) };
    }
    let leads = null;
    let held;
    let drained = null;
    let results = [];
    let asleep = null;
    let verdicts = null;
    try { asleep = new Set(asleepTeams()); } catch { asleep = new Set(); }
    let pauseReg = null;
    try { pauseReg = pauseRegistry(); } catch { pauseReg = null; } // unreadable registry: the scheduler's own facts still count
    const wake = wakeState({ homeDir: vsHomeOf(home) });
    const ids = [...Object.keys(wake.projects), ...(pauseReg?.teams ?? []).map(t => t?.id).filter(id => typeof id === "string")];
    for (const id of new Set(ids.map(id => id.toLowerCase()))) {
      if (projectPause(wake, pauseReg, id).paused) asleep.add(id);
    }
    const scanAt = now();
    // Calm Restarts U3 (Phase 2): mode-aware zero-drain `--server-only` fast path.
    // Before asking leads or calling POST /drain/request, check if a newly due `requested` (or due `queued`) request
    // qualifies for `--server-only`: not `--force-full`, POSIX (not win32), no explicit `runner-restart` in `req.needs`,
    // runner /health reachable with valid `bootCommit`, locked sync (when needed) returns empty `pending["runner-restart"]`,
    // and `runnerRestartNeeded(bootCommit, targetSha)` returns `needed === false`. Fail closed to `full` on any error.
    if (open && due && (cur.state === "requested" || cur.state === "queued") && !cur.mode) {
      const queuedValid = cur.state !== "queued" || Number.isFinite(Date.parse(queuedUntil(cur) ?? ""));
      if (queuedValid) {
        let preDisqualify = null;
        if (cur.forceFull === true) preDisqualify = "force-full requested";
        else if (platform === "win32") preDisqualify = "win32 platform requires full restart";
        else if (needsRunnerRestart(cur.needs)) preDisqualify = "request explicitly needs runner-restart";
        let health = null;
        if (!preDisqualify) {
          try { health = await runnerHealth(); tickHealth = health; } catch { health = null; }
          if (!health || (typeof health === "object" && !Object.keys(health).length)) {
            let rs = null;
            try { rs = await runnerState(); } catch { rs = null; }
            if (rs && !rs.present && rs.state === "absent") {
              preDisqualify = "runner is not running (absent)";
            } else {
              const state = rs?.state ?? "unknown";
              const pid = (state === "booting" || state === "wedged"
                ? [rs?.lockPid, rs?.pid]
                : [rs?.pid, rs?.lockPid]).find((p) => Number.isInteger(p) && p > 0) ?? null;
              let outcome = null;
              await mutateAsync(home, (doc) => {
                const dcur = doc.current;
                if (!dcur || dcur.id !== cur.id || TERMINAL.has(dcur.state) || dcur.mode
                  || dcur.forceFull === true || needsRunnerRestart(dcur.needs)) {
                  outcome = { kind: "skip", state: dcur?.state ?? null };
                  return;
                }
                const nowMs = now();
                const defers = Number(dcur.healthTimeoutDefers) || 0;
                const deadlineMs = Date.parse(dcur.deadline ?? "");
                if (defers < MAX_HEALTH_TIMEOUT_DEFERS && (!Number.isFinite(deadlineMs) || nowMs < deadlineMs)) {
                  const nextDefers = defers + 1;
                  dcur.healthTimeoutDefers = nextDefers;
                  event(dcur, iso(nowMs), `mode check deferred: live runner (pid ${pid ?? "?"}, state ${state}) /health timed out (${nextDefers}/${MAX_HEALTH_TIMEOUT_DEFERS})`);
                  outcome = { kind: "defer", id: dcur.id, state: dcur.state, defers: nextDefers };
                  return;
                }
                const abortReason = `server-only mode check refused: live runner (pid ${pid ?? "?"}, state ${state}) did not answer /health after ${defers} retries; runner left running (not promoted to full)`;
                const ny = fitLog(`restart-request ${dcur.id} refused (runner /health timeout): live runner (pid ${pid ?? "?"}, state ${state}) did not answer /health after ${defers} retries; runner left running (not promoted to full)`, LOG_MAX);
                const fin = finishRequest(doc, dcur, {
                  state: "aborted",
                  reason: abortReason,
                  result: { file: null, ok: false, refused: true, finishedAt: iso(nowMs) },
                }, { now: nowMs, actions: [], asleep, leads: null, requesterWatched: (final) => requesterWatch(final) });
                outcome = {
                  kind: "abort",
                  req: { id: dcur.id, team: dcur.team, lane: dcur.lane, asked: dcur.asked },
                  abortReason,
                  ny,
                  closeActions: fin.actions,
                };
              });
              if (outcome?.kind === "defer") {
                log(`restart-request ${outcome.id}: mode check deferred: live runner (pid ${pid ?? "?"}, state ${state}) /health timed out (${outcome.defers}/${MAX_HEALTH_TIMEOUT_DEFERS})`);
                return { state: outcome.state, actions: [], deferred: "runner-health-timeout" };
              }
              if (outcome?.kind === "abort") {
                const { req: abortedReq, abortReason, ny, closeActions } = outcome;
                log(`restart-request ${abortedReq.id}: ${abortReason}`);
                if (isNoticeValid(abortedReq.id, { state: "aborted" })) {
                  const nr = await runVs(["log", "blocker", ny, ...(abortedReq.team && abortedReq.lane ? ["--team", abortedReq.team, "--lane", abortedReq.lane] : [])]).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
                  if (!nr?.ok) log(`restart-request ${abortedReq.id}: blocker log failed: ${nr?.error}`);
                }
                const closeSent = new Set();
                for (const ca of closeActions) {
                  if (ca.kind === "send") {
                    if (!ca.resolved) {
                      const to = await currentLeadFor(ca.leadId, abortedReq.asked?.[ca.leadId]);
                      if (to !== ca.leadId) log(`restart-request ${abortedReq.id}: notice for ${ca.leadId} routed to current lead ${to}`);
                      ca.leadId = to;
                    }
                    if (closeSent.has(ca.leadId)) continue;
                    closeSent.add(ca.leadId);
                  }
                  if (!isNoticeValid(abortedReq.id, { state: "aborted" })) break;
                  const cr = await runVs(ca.kind === "log" ? logArgs(abortedReq, ca.text) : ["send", ca.leadId, ca.text, "--server-ping"]).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
                  if (!cr?.ok) log(`restart-request ${abortedReq.id}: ${ca.kind}${ca.leadId ? ` ${ca.leadId}` : ""} failed: ${cr?.error}`);
                }
                await releaseDrain(abortedReq.id);
                return { state: "aborted", actions: [] };
              }
              return { state: outcome?.state ?? null, actions: [] };
            }
          } else {
            const bc = typeof health?.bootCommit === "string" ? health.bootCommit.trim() : "";
            if (!bc || !HEX_SHA_RE.test(bc)) preDisqualify = "runner /health missing valid bootCommit";
          }
        }
        let modeReplaced = false;
        const canApplyModeCheck = (dcur) => {
          if (!dcur || dcur.id !== cur.id) { modeReplaced = true; cur = dcur; return false; }
          if (TERMINAL.has(dcur.state) || dcur.mode || (dcur.state !== "requested" && dcur.state !== "queued")) { cur = dcur; return false; }
          return true;
        };
        if (preDisqualify) {
          await mutateAsync(home, (doc) => {
            if (!canApplyModeCheck(doc.current)) return;
            doc.current.mode = "full";
            doc.current.modeReason = preDisqualify;
            event(doc.current, iso(now()), `mode: full (${preDisqualify})`);
            cur = doc.current;
          });
        } else {
          // Re-read request state before sync/eligibility work so a cancel during runnerHealth() wins immediately.
          try { canApplyModeCheck(readRestartRequest(home)); } catch {}
          let preStamp = null;
          if (!modeReplaced && cur && !TERMINAL.has(cur.state) && !cur.mode && (cur.state === "requested" || cur.state === "queued")) {
            try { preStamp = stampOf(); } catch { preStamp = null; }
            let autoBuild = Boolean(cur.autoBuild);
            if (!needsBuild(cur.needs) && !autoBuild) {
              const tipsToCheck = Array.isArray(cur.tips) && cur.tips.length ? cur.tips : [cur.tip];
              const mismatch = tipsToCheck
                .map((t) => ({ tip: t, check: checkStampAgainstTip(preStamp, t) }))
                .find((x) => x.check.checked && !x.check.match);
              if (mismatch) {
                autoBuild = true;
                await mutateAsync(home, (doc) => {
                  if (!canApplyModeCheck(doc.current)) return;
                  doc.current.autoBuild = true;
                  event(doc.current, iso(now()), `marked autoBuild before mode check (runtime build-stamp ${mismatch.check.stampCommit.slice(0, 7)} != tip ${mismatch.tip})`);
                  cur = doc.current;
                });
              }
            }
            let syncRes = null;
            if (!modeReplaced && cur && !TERMINAL.has(cur.state) && !cur.mode && (cur.state === "requested" || cur.state === "queued") && (needsBuild(cur.needs) || autoBuild)) {
              try { syncRes = await sync(cur); } catch (e) { syncRes = { ok: false, reason: String(e?.message ?? e) }; }
              if (!syncRes?.ok) {
                const defers = Number(cur.syncLockDefers) || 0;
                const deadlineMs = Date.parse(cur.deadline ?? "");
                const canDefer = isSyncLockContention(syncRes?.reason)
                  && defers < MAX_SYNC_LOCK_DEFERS
                  && (!Number.isFinite(deadlineMs) || now() < deadlineMs);
                if (canDefer) {
                  const nextDefers = defers + 1;
                  let deferredApplied = false;
                  await mutateAsync(home, (doc) => {
                    if (!canApplyModeCheck(doc.current)) return;
                    doc.current.syncLockDefers = nextDefers;
                    event(doc.current, iso(now()), `sync deferred: sync.lock busy (${nextDefers}/${MAX_SYNC_LOCK_DEFERS})`);
                    deferredApplied = true;
                    cur = doc.current;
                  });
                  if (deferredApplied) {
                    log(`restart-request ${cur.id}: sync deferred on sync.lock (${nextDefers}/${MAX_SYNC_LOCK_DEFERS})`);
                    return { state: cur.state, actions: [], deferred: "sync-lock" };
                  }
                } else {
                  let refusedSkipped = false;
                  try {
                    const latest = readRestartRequest(home);
                    if (!canApplyModeCheck(latest)) refusedSkipped = true;
                  } catch {}
                  if (!refusedSkipped) {
                    const didAbort = await abortOnSyncRefusal(cur, syncRes, preStamp, asleep, null);
                    if (didAbort) return { state: "aborted", actions: [] };
                    const latestAfter = (() => { try { return readRestartRequest(home); } catch { return null; } })();
                    return { state: latestAfter?.state ?? null, actions: [] };
                  }
                }
              } else {
                const syncText = syncFeedbackText(cur, syncRes);
                let syncApplied = false;
                await mutateAsync(home, (doc) => {
                  if (!canApplyModeCheck(doc.current)) return;
                  const at = iso(now());
                  const warnings = Array.isArray(syncRes.warnings) ? syncRes.warnings.map((w) => clean(w, 240)).filter(Boolean) : [];
                  const targetSha = syncRes.targetSha ?? syncRes.commit ?? null;
                  const baseSha = syncRes.baseSha ?? null;
                  doc.current.sync = {
                    ok: true,
                    at,
                    commit: targetSha,
                    ...(baseSha ? { baseSha } : {}),
                    ...(targetSha ? { targetSha } : {}),
                    forTip: doc.current.tip,
                    forTips: Array.isArray(doc.current.tips) && doc.current.tips.length ? [...doc.current.tips] : [doc.current.tip],
                    built: Boolean(syncRes.built),
                    ...(warnings.length ? { warnings } : {}),
                  };
                  delete doc.current.syncLockDefers;
                  event(doc.current, at, `synced the runtime to ${String(targetSha ?? "?").slice(0, 7)}`);
                  for (const w of warnings) event(doc.current, at, `sync warning: ${w}`);
                  cur = doc.current;
                  syncApplied = true;
                });
                if (syncApplied) {
                  log(syncText);
                  if (isCurrentOpen(cur.id)) {
                    const lr = await runVs(logArgs(cur, syncText)).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
                    if (!lr?.ok) log(`restart-request ${cur.id}: sync log failed: ${lr?.error}`);
                  }
                }
              }
            }
            if (!modeReplaced && cur && !TERMINAL.has(cur.state) && !cur.mode && (cur.state === "requested" || cur.state === "queued")) {
              const elig = evaluateServerOnlyEligibility({
                req: cur,
                syncResult: syncRes,
                runnerHealth: health,
                stamp: preStamp,
                runtimeDir: runtimeDirOf(env),
                platform,
                runnerCheck,
                repoRoot: syncRepoRoot(env) ?? rootDir,
              });
              await mutateAsync(home, (doc) => {
                if (!canApplyModeCheck(doc.current)) return;
                // If a concurrent fold added a new tip while sync ran, leave mode unset so the next tick re-syncs & re-evaluates.
                const curTips = Array.isArray(cur.tips) && cur.tips.length ? cur.tips : [cur.tip];
                const docTips = Array.isArray(doc.current.tips) && doc.current.tips.length ? doc.current.tips : [doc.current.tip];
                if (doc.current.tip !== cur.tip || docTips.length !== curTips.length || docTips.some((t) => !curTips.includes(t))) {
                  cur = doc.current;
                  return;
                }
                const ms = now();
                const at = iso(ms);
                // Re-check forceFull and needs under lock in case a concurrent fold changed them while sync ran.
                if (elig.eligible && doc.current.forceFull !== true && !needsRunnerRestart(doc.current.needs)) {
                  if (doc.current.state === "queued") {
                    const min = Number.isInteger(doc.current.deadlineMin) && doc.current.deadlineMin >= 1 ? doc.current.deadlineMin : DEFAULT_DEADLINE_MIN;
                    doc.current.state = "requested";
                    if (doc.current.cooldownUntil) doc.current.urgent = true;
                    doc.current.requestedAt = at;
                    doc.current.deadline = iso(ms + min * 60_000);
                  }
                  doc.current.mode = "server-only";
                  doc.current.targetSha = elig.targetSha;
                  doc.current.modeReason = "runner unchanged";
                  doc.current.state = "ready";
                  doc.current.readyAt = at;
                  doc.current.readyReason = "server-only";
                  event(doc.current, at, `server-only fast path: skipping lead drain and runner drain (${elig.bootCommit.slice(0, 7)} -> ${elig.targetSha.slice(0, 7)})`);
                } else {
                  const reason = doc.current.forceFull === true ? "force-full requested"
                    : needsRunnerRestart(doc.current.needs) ? "request explicitly needs runner-restart"
                    : elig.reason;
                  doc.current.mode = "full";
                  doc.current.modeReason = reason;
                  event(doc.current, at, `mode: full (${reason})`);
                }
                cur = doc.current;
              });
            }
          }
        }
        if (modeReplaced) return { state: cur?.state ?? null, actions: [] };
        if (!cur || TERMINAL.has(cur.state) || cur.state === "firing") open = false;
      }
    }
    const skipDrainInputs = cur.mode === "server-only" && cur.state === "ready";
    if (open && due && !skipDrainInputs) {
      let agents = null;
      try { agents = await listAgents(); } catch (e) { log(`restart-request: agent list failed: ${e?.message ?? e}`); }
      if (Array.isArray(agents)) {
        const reg = teams();
        leads = liveLeads(agents, reg);
        let h = null;
        try { h = await heldList(); } catch { h = null; }
        let holders = agents;
        if (h && Array.isArray(h.ids) && h.ids.length) {
          const haveIds = new Set(agents.map((a) => a?.id));
          const missingIds = h.ids.filter((id) => !haveIds.has(id));
          if (missingIds.length) {
            if (getAgentsByIds) {
              try {
                const extra = await getAgentsByIds(missingIds);
                if (Array.isArray(extra)) holders = [...agents, ...extra.filter(Boolean)];
              } catch (e) { log(`restart-request: missing held agent lookup failed: ${e?.message ?? e}`); }
            } else if (listAgentsWithArchived) {
              try { const all = await listAgentsWithArchived(); if (Array.isArray(all)) holders = all; } catch (e) { log(`restart-request: archived agent list failed: ${e?.message ?? e}`); }
            }
          }
        }
        held = h ? heldByLead(h, holders, reg) : null;
        leads = dropAsleepLeads(leads, agents, reg, asleep, held);
        // idea-402: the same lane check a lead's own drained log must pass, per lead (null without a held list: fail safe).
        try { verdicts = h ? autoDrainVerdicts(leads, h, holders, reg) : null; } catch (e) { verdicts = null; log(`restart-request: auto-drain check failed (${e?.message ?? e}); every lead is asked`); }
      }
      // idea-674: drains count from when the drain started (requestedAt; a queued request about to open: this scan), never
      // from a queued request's creation, when no lead had been asked. Older files carry no requestedAt: createdAt.
      const sinceMs = cur.state === "queued" ? scanAt : Date.parse(cur.requestedAt ?? cur.createdAt);
      drained = drainedSince(home, { sinceMs, stopMs: scanned?.id === cur.id ? scanned.at : sinceMs, tip: cur.tip, tips: cur.tips });
    }
    let progress = null;
    let stamp = null;
    let liveAgents = [];
    let willClose = TERMINAL.has(cur.state);
    // H1b: read at close, on the request as stepRequest closes it (state, result), not on this pre-step snapshot.
    const requesterWatched = (final) => requesterWatch(final);
    if (!open) {
      if (cur.state === "firing") {
        try { progress = progressOf(cur); } catch { progress = null; } // idea-653: read before the results (see readRestartProgress)
        results = restartResults(home);
        try { stamp = stampOf(); } catch { stamp = null; }
        const fired = Date.parse(cur.firedAt ?? "") || now();
        const hasResult = matchingResult(results, cur, now());
        willClose = Boolean((cur.launch && cur.launch.ok === false) || hasResult || (progress && progress.alive === false) || (now() - fired > FIRING_TIMEOUT_MS));
      }
      if (willClose) {
        // idea-1407: read post-restart live leads once before closing so auto-drained/laggard leads alive after the
        // restart are woken, while dead/archived leads are skipped (not resurrected) and reported.
        let agents = null;
        try { agents = await listAgents(); } catch (e) { log(`restart-request: post-restart agent list failed: ${e?.message ?? e}`); }
        if (Array.isArray(agents)) {
          liveAgents = agents;
          const reg = teams();
          if (agents.length > 0 || (Array.isArray(reg) && reg.length > 0)) {
            leads = liveLeads(agents, reg);
          }
        }
      }
    }
    const schedulerOpts = { homeDir: vsHomeOf(home), rootDir };
    const scheduler = cur.state === "firing" ? wakeState(schedulerOpts) : null;
    const workRecords = scheduler ? Object.values(scheduler.work) : [];
    // K3 (H1): reconcile lane commitment ledgers against the verified post-restart build stamp
    // BEFORE mutateAsync persists notifiedAt (and before reporting restart-done or waking leads),
    // so a crash in that window does not skip recovery on the next tick.
    let reconcileFailed = false;
    if (cur.state === "firing" && willClose) {
      const scopes = new Map();
      const addScope = (team, lane) => {
        const t = String(team ?? "").trim().toLowerCase();
        const l = String(lane ?? "").trim().toLowerCase();
        if (t && l) scopes.set(`${t}:${l}`, { team: t, lane: l });
      };
      addScope(cur.team, cur.lane);
      for (const a of Object.values(cur.asked ?? {})) addScope(a?.team, a?.lane);
      for (const l of leads ?? []) addScope(l?.team, l?.lane);
      const vsHome = vsHomeOf(home);
      for (const { team, lane } of scopes.values()) {
        let hasLedger = false;
        try { hasLedger = fs.existsSync(commitmentLedgerPath({ teamId: team, laneId: lane }, { rootDir: vsHome })); } catch {}
        if (!hasLedger) continue;
        try {
          const rec = await reconcileCommitments(
            { ...cur, team, lane },
            {
              homeDir: vsHome,
              stamp,
              nowMs: now(),
              getPreviewStampCommit: (record) => {
                if (!record?.previewRef) return null;
                try {
                  return readPreview(team, record.previewRef, { home: vsHome, forCommitmentSha: record.sha })?.pinnedSha ?? null;
                } catch {
                  return null;
                }
              },
            },
          );
          if (rec?.demoted?.length) {
            log(`restart-request ${cur.id}: demoted ${rec.demoted.length} stale commitment(s) in ${team}/${lane}`);
          }
        } catch (e) {
          reconcileFailed = true;
          log(`restart-request ${cur.id}: commitment reconcile failed for ${team}/${lane}: ${e?.message ?? e}`);
        }
      }
    }
    if (reconcileFailed) {
      return { state: cur.state, actions: [], reconcileFailed: true };
    }
    const startReqId = cur.id;
    const { req: steppedReq, actions: steppedActions, successor, idChanged } = await mutateAsync(home, (doc) => {
      if (!doc.current || doc.current.id !== startReqId) return { req: null, actions: [], idChanged: true };
      const req = doc.current;
      const ms = now();
      const suite = open && queueDue(req, ms) ? liveFullSuite({ env, now: ms }) : null;
      const conferences = open && queueDue(req, ms) ? conferencesOf(ms) : null;
      let promotedSuccessor = null;
      // S1 (RC3): when a runner drain is wired, pause at `ready` until drain admission succeeds so `firing` is never
      // persisted on disk before a 409 gate-closed check.
      // S5 (RC2): terminal transitions, doc.lastSuccessfulFinishedAt, and req.next promotion all happen inside finishRequest().
      const actions = stepRequest(req, {
        suite, conferences, workRecords, now: ms, leads, drained, held, results, asleep, verdicts, progress, stamp,
        requesterWatched, autoDrainCap, autoDrainStaggerMs, deferFire: Boolean(drain) && req.mode !== "server-only",
        doc, reconcileFailed, onSuccessor: (s) => { promotedSuccessor = s; },
      });
      return promotedSuccessor ? { req, actions, successor: promotedSuccessor } : { req, actions };
    });
    if (idChanged) return { state: null, actions: [], dropped: true };
    let req = steppedReq;
    const actions = [...steppedActions];
    if (open && due) scanned = { id: startReqId, at: scanAt };
    // The drain follows the stepped state (requestHoldsDrain): held while the request is open and until its vs restart
    // launch is recorded, released once it launched, finished or was aborted. Always refresh when state changed (e.g.
    // requested -> draining) even after a pre-step admission so the runner holds the current state.
    const drainTarget = successor ?? req;
    let drainDeferred = false;
    let drainCancelled = false;
    if (requestHoldsDrain(drainTarget, now())) {
      const skipPostHold = preAttempted && (preAttempted.exhausted || (drainTarget?.id === preAttempted.id && drainTarget?.state === preAttempted.state));
      if (!skipPostHold) {
        const adm = await holdDrain(drainTarget, { timeoutMs: remainingDrainTimeout() });
        if (adm.status === "deferred") drainDeferred = true;
        else if (adm.status === "cancelled") drainCancelled = true;
      }
    } else await releaseDrain(drainTarget?.id ?? null);
    if (drainCancelled && drainTarget?.id === startReqId) {
      return { state: null, actions: [], dropped: true };
    }
    if (drain && !drainDeferred && req?.state === "ready" && !activeGatePending(req.id, now())) {
      const fired = await mutateAsync(home, (doc) => {
        if (!doc.current || doc.current.id !== startReqId || doc.current.state !== "ready") return { req: null, actions: [], idChanged: true };
        const ms = now();
        const suite = liveFullSuite({ env, now: ms });
        const conferences = conferencesOf(ms);
        const fireActions = stepRequest(doc.current, { suite, conferences, workRecords, now: ms, leads, drained, held, results, asleep, verdicts, progress, stamp, requesterWatched, autoDrainCap, autoDrainStaggerMs, deferFire: false });
        return { req: doc.current, actions: fireActions };
      });
      if (fired.idChanged) return { state: null, actions: [], dropped: true };
      if (fired.req) req = fired.req;
      actions.push(...fired.actions);
    }
    const deferredAtReady = drainDeferred && req?.state === "ready";
    // L2: on a deferred tick at `ready`, never drop non-fire actions (e.g. `log`) emitted by the first step.
    const effectiveActions = deferredAtReady ? actions.filter((a) => a.kind !== "fire") : actions;
    // Effects, after the state that caused them is on disk (an ask is never re-sent, a fire never repeated).
    const outcomes = {};
    const sentTo = new Set();
    for (const a of effectiveActions) {
      if (a.kind === "fire") {
        if (!isCurrentOpen(req.id)) continue;
        // idea-1370 / idea-1406 / Calm Restarts S3 (RC1): if the runtime build-stamp commit differs from the requested tip,
        // mark `req.autoBuild = true` before firing without mutating `req.needs`.
        let preStamp = null;
        try { preStamp = stampOf(); } catch { preStamp = null; }
        let autoBuild = Boolean(req.autoBuild);
        if (!needsBuild(req.needs) && !autoBuild) {
          const tipsToCheck = Array.isArray(req.tips) && req.tips.length ? req.tips : [req.tip];
          const mismatch = tipsToCheck
            .map((t) => ({ tip: t, check: checkStampAgainstTip(preStamp, t) }))
            .find((x) => x.check.checked && !x.check.match);
          if (mismatch) {
            autoBuild = true;
            req.autoBuild = true;
            await mutateAsync(home, (doc) => {
              if (doc.current?.id !== req.id) return;
              doc.current.autoBuild = true;
              event(doc.current, iso(now()), `marked autoBuild before fire (runtime build-stamp ${mismatch.check.stampCommit.slice(0, 7)} != tip ${mismatch.tip})`);
            });
          }
        }
        // idea-398 / idea-1406 (Hub4 #4): --needs build (or req.autoBuild) syncs (and rebuilds in a clean ~/.cache worktree) first.
        // If sync already succeeded for the exact current tip(s) during U3 pre-drain classification and the stamp still matches,
        // skip the redundant re-sync. On transient sync.lock contention (Solid465 U1 L3), defer cleanly back to `ready` instead of aborting.
        const reqTips = Array.isArray(req.tips) && req.tips.length ? req.tips : [req.tip];
        const stampMatchesSynced = !preStamp?.commit || !req.sync?.targetSha || tipMatches(preStamp.commit, req.sync.targetSha);
        const alreadySyncedForTip = Boolean(
          req.sync?.ok
          && req.sync.forTip === req.tip
          && Array.isArray(req.sync.forTips)
          && req.sync.forTips.length === reqTips.length
          && reqTips.every((t) => req.sync.forTips.includes(t))
          && stampMatchesSynced,
        );
        if ((needsBuild(req.needs) || autoBuild) && !alreadySyncedForTip) {
          if (!isCurrentOpen(req.id)) continue;
          let s;
          try { s = await sync(req); } catch (e) { s = { ok: false, reason: String(e?.message ?? e) }; }
          if (!s?.ok) {
            const defers = Number(req.syncLockDefers) || 0;
            const deadlineMs = Date.parse(req.deadline ?? "");
            const canDefer = isSyncLockContention(s?.reason)
              && defers < MAX_SYNC_LOCK_DEFERS
              && (!Number.isFinite(deadlineMs) || now() < deadlineMs);
            if (canDefer) {
              const nextDefers = defers + 1;
              await mutateAsync(home, (doc) => {
                if (doc.current?.id !== req.id || doc.current.launch) return;
                doc.current.state = "ready";
                delete doc.current.firedAt;
                doc.current.syncLockDefers = nextDefers;
                event(doc.current, iso(now()), `sync deferred before fire: sync.lock busy (${nextDefers}/${MAX_SYNC_LOCK_DEFERS})`);
              });
              log(`restart-request ${req.id}: sync deferred on sync.lock before fire (${nextDefers}/${MAX_SYNC_LOCK_DEFERS})`);
              return { state: "ready", actions: [], deferred: "sync-lock" };
            }
            await abortOnSyncRefusal(req, s, preStamp, asleep, leads);
            continue; // Hub4 #4: never fire vs restart after a sync refusal (no half restart; old runtime keeps serving)
          }
          const text = syncFeedbackText(req, s);
          await mutateAsync(home, (doc) => {
            if (doc.current?.id !== req.id) return;
            const at = iso(now());
            const warnings = Array.isArray(s.warnings) ? s.warnings.map((w) => clean(w, 240)).filter(Boolean) : [];
            const targetSha = s.targetSha ?? s.commit ?? null;
            const baseSha = s.baseSha ?? null;
            doc.current.sync = {
              ok: true,
              at,
              commit: targetSha,
              ...(baseSha ? { baseSha } : {}),
              ...(targetSha ? { targetSha } : {}),
              forTip: doc.current.tip,
              forTips: Array.isArray(doc.current.tips) && doc.current.tips.length ? [...doc.current.tips] : [doc.current.tip],
              built: Boolean(s.built),
              ...(warnings.length ? { warnings } : {}),
            };
            delete doc.current.syncLockDefers;
            req.sync = doc.current.sync;
            event(doc.current, at, `synced the runtime to ${String(targetSha ?? "?").slice(0, 7)}`);
            for (const w of warnings) event(doc.current, at, `sync warning: ${w}`);
          });
          log(text);
          if (isCurrentOpen(req.id)) {
            const lr = await runVs(logArgs(req, text)).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
            if (!lr?.ok) log(`restart-request ${req.id}: sync log failed: ${lr?.error}`);
          }
        }
        if (!isCurrentOpen(req.id)) continue;
        let r;
        try { r = await fire(req); } catch (e) { r = { ok: false, error: String(e?.message ?? e) }; }
        const isPending = Boolean(r?.pending || r?.code === RESTART_PENDING_EXIT_CODE || RESTART_PENDING_RE.test(String(r?.out ?? "")));
        await mutateAsync(home, (doc) => {
          if (!doc.current || doc.current.id !== req.id || TERMINAL.has(doc.current.state)) return;
          if (isPending) {
            doc.current.launch = { pending: true, at: iso(now()), out: clean(r?.out ?? r?.error ?? "", 300) };
          } else {
            doc.current.launch = { ok: Boolean(r?.ok), at: iso(now()), ...(r?.ok ? { out: clean(r.out, 300) } : { error: clean(r?.error ?? "unknown", 300), ...(r?.refusal ? { refusal: cleanHead(redactHostPathTokens(r.refusal), ABORT_REASON_MAX - 40) } : {}) }) };
          }
        });
        log(`restart-request ${req.id}: vs restart ${isPending ? "launch pending (waiting for helper result)" : r?.ok ? "launched" : `failed: ${r?.error}`}`);
        continue;
      }
      // idea-871: a done/aborted notice goes to the lane's CURRENT lead; an asked lead that handed off since gets nothing.
      if (a.kind === "send") {
        if (!(TERMINAL.has(req.state) ? isNoticeValid(req.id, req) : isCurrentOpen(req.id))) continue;
        if (!a.resolved) {
          const to = await currentLeadFor(a.leadId, req.asked?.[a.leadId]);
          if (to !== a.leadId) log(`restart-request ${req.id}: notice for ${a.leadId} routed to current lead ${to}`);
          a.leadId = to;
        }
        if (sentTo.has(a.leadId)) continue;
        sentTo.add(a.leadId);
        const lead = leads?.find(l => l.leadId === a.leadId);
        if (lead && isWorkWakeBlocked({ project: lead.team, lane: lead.lane, role: "lead" }, schedulerOpts)) continue;
        if (lead && req.state === "done") {
          const active = workRecords.filter(w => matchesWorkScope(w, lead.team, lead.lane) && w.state === "active");
          if (active.length) {
            const agent = liveAgents.find(x => x.id === lead.leadId);
            let pressure = false;
            if (active.length === 1 && agent?.status === "idle") {
              try { pressure = slotPressure ?? hasStudioSlotPressure(scheduler, active[0], schedulerOpts); }
              catch (e) { log(`restart-request: cannot determine slot pressure for ${lead.leadId}: ${e.message}`); }
            }
            const plan = planLeadWake(active, agent, stamp?.commit, now(), { slotPressure: pressure, warmSessionMinIdleMs });
            // A completion notice can outlive its request. Wake labels belong to the current request.
            if (readLiveCurrent()?.id === req.id) {
              try { await updateLeadLabels?.(lead.leadId, plan.labels); }
              catch (e) { log(`restart-request: could not label ${lead.leadId}: ${e.message}`); }
            }
            a.text += plan.context;
          }
        }
      }
      // Re-check immediately before every send/ask/log so a cancelled or replaced request never emits from a stale snapshot.
      const canEmit = a.kind === "ask"
        ? isCurrentOpen(req.id)
        : ((a.kind === "send" || a.kind === "log") && TERMINAL.has(req.state))
          ? isNoticeValid(req.id, req)
          : isCurrentOpen(req.id);
      if (!canEmit) continue;
      const r = await runVs(a.kind === "log" ? logArgs(req, a.text) : ["send", a.leadId, a.text, "--server-ping"]).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
      if (a.kind === "ask") outcomes[a.leadId] = r;
      if (!r?.ok) log(`restart-request ${req.id}: ${a.kind}${a.leadId ? ` ${a.leadId}` : ""} failed: ${r?.error}`);
    }
    if (Object.keys(outcomes).length) {
      await mutateAsync(home, (doc) => {
        if (!doc.current || doc.current.id !== req.id || TERMINAL.has(doc.current.state)) return;
        for (const [id, r] of Object.entries(outcomes)) {
          const a = doc.current.asked?.[id];
          if (!a) continue;
          if (r?.ok) a.sentAt = iso(now());
          else a.error = clean(r?.error ?? "unknown", 200);
        }
      });
    }
    return {
      state: successor?.state ?? req?.state ?? null,
      actions: effectiveActions,
      ...(deferredAtReady ? { deferred: "restart-gate" } : {}),
    };
  }

  const loop = {
    /** One step; concurrent calls share the running one. */
    tick() {
      if (!busy) busy = run().finally(() => { busy = null; });
      return busy;
    },
    start() {
      if (timer) return;
      timer = setInterval(() => void loop.tick().catch((e) => log(`restart-request tick failed: ${e?.message ?? e}`)), tickMs);
      timer.unref?.();
      void loop.tick().catch(() => {});
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
  return loop;
}

/** The runner POST /drain/request body for an open request (its id scopes the later DELETE). Caps TTL to remaining FIRING_DRAIN_MAX_MS while firing so runner refusals end with the hook cap. */
export function requestDrainBody(req, ttlMs = REQUEST_DRAIN_TTL_MS, now = Date.now()) {
  let ttl = ttlMs;
  if (req?.state === "firing") {
    const fired = Date.parse(req.firedAt ?? "");
    if (!Number.isFinite(fired)) return null;
    const remaining = Math.floor(fired + FIRING_DRAIN_MAX_MS - now);
    if (remaining < 1000) return null; // runner enforces ttlMs >= 1000
    ttl = Math.min(ttl, remaining);
  }
  return { id: req.id, tip: req.tip, ttlMs: ttl, reason: `restart request ${req.id} for ${req.tip} (${req.state})` };
}

/** The production loop on the real home: the shared runner backend's agent list and /health held list. */
export async function startRestartRequestLoop({
  home, log = (l) => console.warn(l), backend, runVs, teams, stampOf, now,
} = {}) {
  backend ??= (await import("./backend/index.mjs")).sharedRunnerBackend();
  const nowFn = now ?? Date.now;
  const loop = createRestartRequestLoop({
    home, log, runVs, teams, stampOf, now,
    listAgents: () => backend.listAgents(),
    updateLeadLabels: (id, labels) => backend.updateAgent(id, { labels }),
    listAgentsWithArchived: () => backend.listAgents({ filter: { includeArchived: true } }),
    getAgentsByIds: (ids) => Promise.all(ids.map((id) => backend.fetchAgent(id).then((r) => r?.agent ?? null, () => null))),
    heldList: async () => heldListFromHealth(await backend.rc.request("GET", "/health", undefined, { restartWait: false })),
    runnerHealth: () => backend.rc.request("GET", "/health", undefined, { restartWait: false }),
    drain: {
      set: (req) => {
        const body = requestDrainBody(req, REQUEST_DRAIN_TTL_MS, nowFn());
        if (!body) return Promise.resolve({ ok: true, skipped: true });
        return backend.rc.request("POST", "/drain/request", body, { restartWait: false });
      },
      clear: (id) => backend.rc.request("DELETE", "/drain/request", { id }, { restartWait: false }),
      rediscover: async () => { await backend.rc._awaitRestart?.(); backend.rc.conn = null; },
    },
  });
  loop.start();
  return loop;
}
