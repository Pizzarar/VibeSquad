// Coordinated drain for `vs restart` (docs/PLAN_COORDINATED_DRAIN.md D1-D3). A restart that defers on background work
// names each holder's lane lead and a ready-to-send drain ask; a rerun within DRAIN_WINDOW_MS is refused until every
// named lead has logged `vs log restart-feedback "drained restart"`; a restart that then succeeds logs
// `restart-feedback: restart-done` and tells each asked lead, so they lift the hold. No new verb or log type: the
// handshake rides the existing restart-feedback metric subtype (stored as type "metric", text "restart-feedback: ...").
import { checkStampAgainstTip } from "./stale-runtime.mjs";
import { reconcileCommitments } from "./commitments.mjs";
import { readPreview } from "./preview-read.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { toAgent } from "./backend/runner-backend.mjs";
import { linesFromEndSync } from "./log-tail.mjs";
import { effectiveAgentRole, isLiveAgent, loadTeamsRegistry, resolveAgentIdentity, resolveLeadWinner, whoCandidate } from "./identity.mjs";
import { localTokenPath, readLocalToken } from "./local-token.mjs";
import { pidAlive, publishedBy, readLock, RUNNER_BOOT_MAX_MS } from "../runner/lock.mjs";
import { shellCmdTail } from "../runner/background.mjs";
import { maskCommandSecrets } from "../runner/mask-cmd.mjs";
import { redactHostPathTokens } from "./redact-host-paths.mjs";

export const DRAIN_WINDOW_MS = 30 * 60000; // D2: a rerun this soon after a deferral needs every named lead's drain
export const DONE_CHAIN_MAX_MS = 24 * 3600000; // D3: deferrals older than this are not a live hold any more
export const DRAINED_TEXT = "drained restart";
export const DONE_TEXT = "restart-done";
const DRAINED_RE = /^restart-feedback:\s*drained restart\b/i;

/**
 * idea-475: why a held agent's owner record no longer counts as live: "archived" (archivedAt), "exited" (an exit, or a
 * closed/lost record that cannot resume), else null. A missing record is not "gone" here (the list may be partial):
 * holderLeads reports it as having no owner record, and it keeps blocking.
 */
export function ownerGone(a) {
  if (!a || typeof a !== "object") return null;
  if (a.archivedAt || a.archived) return "archived";
  if (a.exit || a.status === "exited" || ((a.status === "closed" || a.status === "lost") && a.resumable !== true)) return "exited";
  return null;
}

const IN_FLIGHT = new Set(["running", "queued", "initializing", "starting", "working"]);

// A stale worker can still own a real shell that blocks restart. Keep this
// narrower handoff rule separate from ownerGone and the drain accounting.
export function isInFlightHandoffWorker(a) {
  if (!a?.id || ownerGone(a) || a.lost || a.held || a.parked || a.labels?.["vs.scheduler-release"]) return false;
  return IN_FLIGHT.has(String(a.status ?? "").toLowerCase());
}

/**
 * Group held agent ids by their lane's live lead, the `vs who lead` way: the holder's Squad/lane from its labels
 * (resolveAgentIdentity), the lane's lead candidates through whoCandidate, the winner through resolveLeadWinner.
 * Returns { leads: [{ team, lane, leadId, leadTitle, heldAgents }], unresolved: [{ agentId, reason }],
 * gone: [{ agentId, reason }], owners: { id: { agentId, title, team, lane, role, state } } }.
 * idea-475: `owners` is each holder's own record (state live | archived | exited | missing) so a deferral names the agent
 * behind every shell; a holder whose owner is archived or exited goes to `gone` (no lead is asked to drain it).
 */
/** Build a single-pass index of normalized agents, ids, and live leads per Squad/lane for holder lookups. */
export function buildHolderIndex(rawAgents, teams = loadTeamsRegistry()) {
  const src = Array.isArray(rawAgents) ? rawAgents : [];
  const list = src.map((a) => (a && typeof a === "object" && a.meta && !a.labels ? toAgent(a) : a));
  const byId = new Map();
  const leadsByLane = new Map();
  const identityById = new Map();
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a) continue;
    byId.set(a.id, a);
    if (!isLiveAgent(a) || effectiveAgentRole(a) !== "lead") continue;
    const who = resolveAgentIdentity(a, { teams, cwd: a.cwd });
    identityById.set(a.id, who);
    if (who.isOrphan || !who.teamId || !who.laneId) continue;
    const key = `${who.teamId.toLowerCase()}\0${who.laneId.toLowerCase()}`;
    let bucket = leadsByLane.get(key);
    if (!bucket) leadsByLane.set(key, (bucket = []));
    bucket.push(a);
  }
  return { list, byId, leadsByLane, identityById };
}

export function holderLeads(heldIds, rawAgents, teams = loadTeamsRegistry(), index = null) {
  // The restart script hands over the runner's raw GET /agents?full=1 records (identity under meta.labels, no top-level labels);
  // whoCandidate / resolveAgentIdentity read the toAgent() shape. Fed raw, every lead read as a label-less worker and the
  // holder fell back to its cwd's lane ("no live lead in vibesquad/vibesquad", idea-215). Normalise records that carry meta.
  const { byId, leadsByLane, identityById } = index ?? buildHolderIndex(rawAgents, teams);
  const leads = new Map();
  const unresolved = [];
  const gone = [];
  const owners = {};
  for (const id of heldIds ?? []) {
    const a = byId.get(id);
    if (!a) { owners[id] = { agentId: id, title: null, team: null, lane: null, role: null, state: "missing" }; unresolved.push({ agentId: id, reason: "not in the runner's agent list" }); continue; }
    let who = identityById.get(a.id);
    if (!who) {
      who = resolveAgentIdentity(a, { teams, cwd: a.cwd });
      identityById.set(a.id, who);
    }
    const dead = ownerGone(a);
    owners[id] = {
      agentId: id,
      title: String(a.title ?? a.name ?? "").trim().slice(0, 80) || null,
      team: (!who.isOrphan && who.teamId) || a.labels?.team || null,
      lane: (!who.isOrphan && who.laneId) || a.labels?.lane || null,
      role: a.labels?.role ?? null,
      state: dead ?? "live",
    };
    if (dead) { gone.push({ agentId: id, reason: `owner ${dead}` }); continue; }
    if (who.isOrphan || !who.teamId || !who.laneId) { unresolved.push({ agentId: id, reason: "no Squad/lane label" }); continue; }
    // The holder's spawner (vs.parent) first: a live lead of the holder's lane is its owner by construction. Then the Squad/lane lookup.
    const laneKey = `${who.teamId.toLowerCase()}\0${who.laneId.toLowerCase()}`;
    const candidates = leadsByLane.get(laneKey) ?? [];
    let winner = null;
    const parent = byId.get(String(a.labels?.["vs.parent"] ?? ""));
    if (parent && candidates.includes(parent)) winner = parent;
    if (!winner) {
      const r = resolveLeadWinner(candidates);
      if (r.conflict) { unresolved.push({ agentId: id, reason: `lead CONFLICT in ${who.teamId}/${who.laneId}` }); continue; }
      winner = r.winner;
    }
    if (!winner) { unresolved.push({ agentId: id, reason: `no live lead in ${who.teamId}/${who.laneId}` }); continue; }
    const key = winner.id;
    if (!leads.has(key)) leads.set(key, { team: who.teamId, lane: who.laneId, leadId: winner.id, leadTitle: String(winner.title ?? winner.name ?? "").split(" · ")[0].trim() || null, heldAgents: [] });
    leads.get(key).heldAgents.push(id);
  }
  return { leads: [...leads.values()], unresolved, gone, owners };
}

const ageText = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return "age unknown";
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s old`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m old` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m old`;
};

/**
 * idea-475 R2: a held shell's command fit for a message (deferral, abort reason, drain ask, team log, vs send to leads in
 * other Squads): Claude's Bash wrapper stripped, then every host-path token redacted (redactHostPathTokens) on the WHOLE
 * text, before any character filter (which drops backslashes and would hide a drive path) or cut (which could half-keep one).
 */
export function heldCmdRedacted(cmd) {
  return redactHostPathTokens(maskCommandSecrets(shellCmdTail(cmd, Infinity)));
}
/** The last `max` chars of `t` with a cut-into first word dropped, so no fragment of a word or path heads the text. */
const tailWords = (t, max) => (t.length > max ? t.slice(-max).replace(/^\S*\s*/, "") : t);

/** Display text for one held shell's command: host paths redacted, no quote, backtick or newline (it pastes into vs send "..."), tail kept. */
const cmdText = (w, max = 80) => {
  const t = heldCmdRedacted(w?.cmd || w?.name).replace(/\\/g, "/").replace(/[^\w .,:;=/@%+~#()[\]{}<>|&*?!$-]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `...${tailWords(t, max)}` : t;
};

/**
 * idea-475: one line per held agent naming its owner and every shell it holds, owner FIRST so any head-keeping cut still
 * says whose it is: `rn-x [title] team/lane role: pid 123 bash, 14m old: <cmd>; ...`. With no owner record or no
 * Squad/lane it says so (NO OWNER ...) and still gives each pid; an archived/exited owner is marked as counted drainable.
 */
export function blockingLines(heldAgents, { owners = {}, heldWork = {}, unresolved = [], now = Date.now() } = {}) {
  const why = new Map((unresolved ?? []).map((u) => [u.agentId, u.reason]));
  return (heldAgents ?? []).map((id) => {
    const o = owners?.[id];
    const shells = (heldWork?.[id] ?? []).map((w) => `pid ${w.pid} ${w.name ?? "shell"}, ${ageText(Number.isFinite(w.createdMs) ? now - w.createdMs : NaN)}: ${cmdText(w)}`);
    const work = shells.length ? shells.join("; ") : "no shell listed yet (held until its first probe)";
    let who;
    if (!o || o.state === "missing") who = `${id} NO OWNER (${why.get(id) ?? "not in the runner's agent list"})`;
    else {
      const title = o.title ? ` [${o.title.replace(/[^\w .,:;=/@%+~#()\-]+/g, " ").replace(/\s+/g, " ").trim()}]` : "";
      const place = o.team && o.lane ? ` ${o.team}/${o.lane}` : " NO OWNER LANE (no Squad/lane label)";
      const gone = o.state !== "live" ? `, owner ${o.state.toUpperCase()}: counted drainable` : "";
      who = `${id}${title}${place}${o.role ? ` ${o.role}` : ""}${gone}`;
    }
    return `${who}: ${work}`;
  });
}

/** A 'drained restart [<tip>]' self-report as the log stores it (the CLI prefixes the restart-feedback subtype). */
export const isDrainedFeedback = (text) => DRAINED_RE.test(String(text ?? "").trim());

/**
 * idea-476 (2): may `callerId` log 'drained restart' now? The runner's held list ({ ids, work }, its /health, checked
 * against live pids) is the truth, not the self-report: while any agent of the caller's lane holds background work the
 * drain is refused, naming each holder and its pids. "The caller's lane" is every held agent that holderLeads gives to
 * the caller (what the restart request's pendingLeads counts), the caller's own children (vs.parent), the caller itself,
 * and any holder whose Squad + lane resolve to the caller's (a retired predecessor lead and its workers included).
 * Fail closed: without a readable held list or agent list nothing is recorded as drained. Returns null (may log) or the
 * refusal reason.
 */
export function drainedLogRefusal(callerId, opts = {}) {
  const b = laneHolders(callerId, opts);
  if (b.refusal) return b.refusal;
  if (!b.ids.length) return null;
  const { ids } = b;
  return `not drained: the runner still holds background work in your lane: ${ids.map((h) => { const w = workLine(opts.held.work, h); return w ? `${h} (${w})` : h; }).join("; ")}. ` +
    `Let it finish, or stop it (${ids.map((h) => `vs stop ${h} --background`).join("; ")}; idle agents only), then log the drain again.`;
}

/**
 * idea-402: the held agents drainedLogRefusal counts against `callerId`'s lane, as data: { ids } (empty = the lane holds
 * nothing, a drain would be recorded) or { refusal } when the held list or agent list could not be read (fail closed:
 * never read as "holds nothing"). The restart request's auto-drain uses this, so a server-recorded drain is exactly the
 * one a lead's own `vs log restart-feedback 'drained restart'` would be allowed to record.
 */
export function laneHolders(callerId, { held, agents, teams = loadTeamsRegistry(), callerTeam = null, callerLane = null, _index = null, _holderLeads = null } = {}) {
  const id = String(callerId ?? "");
  if (!held || !Array.isArray(held.ids)) return { refusal: "not recorded as drained: the runner's held background work could not be read (runner down, booting or too old to report it). Retry once the runner answers; vs restart status shows what it holds." };
  if (!held.ids.length) return { ids: [] };
  if (!Array.isArray(agents)) return { refusal: "not recorded as drained: the runner holds background work and its agent list could not be read, so it is unknown whose. Retry in a moment." };
  const index = _index ?? buildHolderIndex(agents, teams);
  const { list, byId, identityById } = index;
  // A holder's Squad/lane through the registry (aliases resolve); an agent the registry cannot place falls back to its raw
  // team + lane labels, so an unregistered lane still blocks its own lead rather than reading as nobody's.
  const laneOf = (a) => {
    if (!a) return null;
    let w = identityById.get(a.id);
    if (!w) {
      w = resolveAgentIdentity(a, { teams, cwd: a.cwd });
      identityById.set(a.id, w);
    }
    if (w && !w.isOrphan && w.teamId && w.laneId) return `${w.teamId}/${w.laneId}`;
    const team = a.labels?.team ?? a.team;
    const lane = a.labels?.lane ?? a.lane;
    return team && lane ? `${team}/${lane}` : null;
  };
  // The caller's lane: the server-verified caller identity first (callerTeam/callerLane), else its roster record.
  const mine = callerTeam && callerLane
    ? (() => {
        const w = resolveAgentIdentity({ id, cwd: "", labels: { team: callerTeam, lane: callerLane, role: "lead" } }, { teams, cwd: "" });
        return w && !w.isOrphan && w.teamId && w.laneId ? `${w.teamId}/${w.laneId}` : `${callerTeam}/${callerLane}`;
      })()
    : laneOf(byId.get(id));
  const hl = _holderLeads ?? holderLeads(held.ids, list, teams, index);
  const blockers = new Set(hl.leads.filter((l) => l.leadId === id).flatMap((l) => l.heldAgents));
  for (const h of held.ids) {
    const a = byId.get(h);
    if (ownerGone(a)) continue; // idea-475: an archived/exited owner's shell is counted drainable, not held against the lane
    if (h === id || (a && String(a.labels?.["vs.parent"] ?? "") === id) || (mine && laneOf(a) === mine)) blockers.add(h);
  }
  return { ids: [...blockers] };
}

/**
 * idea-604: the one reading of what a runner held list ({ ids, work }: /health heldAgents + heldWork) holds, shared by the
 * restart request (autoDrainVerdicts) and the `vs restart` deferral (scripts/restart-runtime.mjs settle-and-repoll), so the
 * two never disagree on "held". Per holder (`of`, default every held id): `shells` = real held work (work[id] lists shells),
 * `unprobed` = listed only until its first after-turn probe (work[id] is an empty list; the probe lands within the park
 * grace + one snapshot, seconds). Fail safe: a holder with no work entry, or a list with no work map (a runner too old to
 * report heldWork), counts as shells: unknown is held, never "unprobed". null when the held list itself is unknown.
 * Returns { shells, unprobed, unprobedOnly } (unprobedOnly: at least one holder and every one unprobed).
 */
export function heldShells(held, of = null) {
  if (!held || !Array.isArray(held.ids)) return null;
  const work = held.work && typeof held.work === "object" && !Array.isArray(held.work) ? held.work : null;
  const shells = [];
  const unprobed = [];
  for (const id of (Array.isArray(of) ? of : held.ids).map(String)) (work && Array.isArray(work[id]) && !work[id].length ? unprobed : shells).push(id);
  return { shells, unprobed, unprobedOnly: unprobed.length > 0 && !shells.length };
}

/** The ask a restarter sends a holder lead (no double quotes or backticks: it pastes into `vs send <id> "..."` in any shell). */
export function drainAskText(lead, at) {
  const holders = lead.heldAgents.map((id) => { const w = workLine(lead.heldWork, id); return w ? `${id} (${w})` : id; }).join(", ");
  return `Restart pending (vs restart deferred ${at ?? "just now"}): ${holders} in your lane hold background work. ` +
    `Please drain: let running suites finish, or stop what is not needed with vs stop <agent> --background (e.g. ${lead.heldAgents.map((id) => `vs stop ${id} --background`).join("; ")}; idle agents only, kills each shell's whole tree), hold new background suites, then run: vs log restart-feedback '${DRAINED_TEXT}'. ` +
    `You will get '${DONE_TEXT}' after the restart; lift the hold then.`;
}

/** "pid 4242: bash tools/run_suite.sh ..." for one agent's held shells (the runner's /health heldWork), "" when unknown. */
function workLine(heldWork, id) {
  const clean = (t) => tailWords(String(t ?? "").replace(/[^\w .,:;=/@%+~#()[\]{}<>|&*?!$'-]+/g, " ").trim(), 80); // no quote, backtick or newline: it pastes into vs send "..."
  return (heldWork?.[id] ?? []).map((w) => `pid ${w.pid}: ${clean(heldCmdRedacted(w.cmd || w.name))}`).join(", "); // idea-475 R2: host paths redacted first
}

export function doneText(at) {
  return `${DONE_TEXT}: the VS restart finished${at ? ` (${at})` : ""}. Lift your background-suite hold.`;
}

/** The deferral's error line: who to ask, what to wait for, no timer retries, the owner gate. */
export function deferralMessage({ held, heldAgents, waitSec, leads, unresolved, heldWork, owners = null, gone = [], now = Date.now() }) {
  const hw = (l) => l.heldWork ?? heldWork;
  // idea-475: who owns each blocking shell comes right after the head (the request's abort line keeps the head).
  const blocking = owners ? blockingLines(heldAgents, { owners, heldWork, unresolved, now }) : [];
  const ask = leads.map((l) => `${l.lane} lead ${l.leadId}${l.leadTitle ? ` (${l.leadTitle})` : ""} holds ${l.heldAgents.map((id) => { const w = workLine(hw(l), id); return w ? `${id} (${w})` : id; }).join(", ")}`);
  const miss = unresolved.map((u) => `${u.agentId} (${u.reason})`);
  return `deferred: ${held} agent(s) still hold background work after ${waitSec}s (${heldAgents.join(", ") || "ids unknown"}). ` +
    (blocking.length ? `Blocking: ${blocking.join(" | ")}. ` : "") +
    (gone?.length ? `Owner gone (counted drainable, not waited on): ${gone.map((g) => `${g.agentId} (${g.reason})`).join("; ")}. ` : "") +
    (ask.length ? `Ask these leads to drain and hold background suites: ${ask.join("; ")}. ` : "") +
    (heldAgents.length ? `Idle holders can be stopped with ${heldAgents.map((id) => `vs stop ${id} --background`).join("; ")} (kills each shell's whole tree). ` : "") +
    (miss.length ? `No lead resolved for: ${miss.join("; ")}; find who owns it. ` : "") +
    `Wait for each lead's vs log restart-feedback '${DRAINED_TEXT}', then rerun vs restart (it refuses until they have); after it succeeds the leads get '${DONE_TEXT}' to lift the hold. ` +
    `No timer retries; --kill-background needs the owner's per-run OK.`;
}

/** Calm Restarts S2 (RC2): single `restart-*.json` reader, path-containment + regular-file validation, coverage predicates, and requestId matching. */
export const RESTART_RECORD_RE = /^restart-[^/\\]+\.json$/;
export const REQUEST_ID_RE = /^[A-Za-z0-9][\w.-]{0,127}$/;

/** Did a restart record successfully restart the server? (Additive schema + legacy fallback.) */
export function coversServer(r) {
  if (!r || r.ok !== true || r.dryRun) return false;
  if (typeof r.serverRestarted === "boolean") return r.serverRestarted;
  return r.mode !== "build-only" && r.mode !== "runner-only";
}

/** Did a restart record successfully restart the runner? (Additive schema + legacy fallback.) */
export function coversRunner(r) {
  if (!r || r.ok !== true || r.dryRun) return false;
  if (typeof r.runnerRestarted === "boolean") return r.runnerRestarted;
  return r.mode !== "build-only" && r.mode !== "server-only";
}

/** Did a restart record successfully restart both server and runner? */
export function coversFull(r) {
  return coversServer(r) && coversRunner(r);
}

/**
 * Validate that `fileOrName` is a regular, non-symlink `restart-*.json` file directly contained in `homeDir`.
 * Returns `{ file, name, stat }` or `null` on traversal, symlink, directory/non-regular file, or missing file.
 */
export function resolveContainedRestartFile(homeDir, fileOrName) {
  if (typeof homeDir !== "string" || !homeDir || typeof fileOrName !== "string" || !fileOrName) return null;
  const resolvedHome = path.resolve(homeDir);
  const candidate = path.isAbsolute(fileOrName) ? path.resolve(fileOrName) : path.resolve(resolvedHome, fileOrName);
  const name = path.basename(candidate);
  if (path.dirname(candidate) !== resolvedHome || !RESTART_RECORD_RE.test(name)) return null;
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null; // rejects symlinks, directories, FIFOs, sockets, devices
  try {
    const realHome = fs.realpathSync(resolvedHome);
    const realTarget = fs.realpathSync(candidate);
    if (path.dirname(realTarget) !== realHome || path.basename(realTarget) !== name) return null;
  } catch {
    return null;
  }
  return { file: candidate, name, stat };
}

/**
 * Read and parse a single contained `restart-*.json` record in `homeDir`.
 * Returns `{ file, name, mtimeMs, rec }` or `null` if invalid, uncontained, non-regular, or unreadable.
 */
export function readRestartRecord(homeDir, fileOrName, { cache = null } = {}) {
  const checked = resolveContainedRestartFile(homeDir, fileOrName);
  if (!checked) return null;
  const { file, name, stat } = checked;
  if (cache instanceof Map) {
    const hit = cache.get(name);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return { file, name, mtimeMs: stat.mtimeMs, rec: hit.rec };
    }
  }
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
  if (cache instanceof Map) cache.set(name, { mtimeMs: stat.mtimeMs, size: stat.size, rec });
  return { file, name, mtimeMs: stat.mtimeMs, rec };
}

/**
 * List validated `restart-*.json` records in `homeDir`, newest filename first.
 * Optional `max` caps returned records; optional `cache` (Map) caches parsed records by mtime+size.
 */
export function listRestartRecords(homeDir, { max = Infinity, cache = null } = {}) {
  if (typeof homeDir !== "string" || !homeDir) return [];
  let names;
  try { names = fs.readdirSync(homeDir); } catch { return []; }
  const sorted = names.filter((n) => RESTART_RECORD_RE.test(n)).sort().reverse();
  const out = [];
  for (const name of sorted) {
    if (out.length >= max) break;
    const item = readRestartRecord(homeDir, name, { cache });
    if (item) out.push(item);
  }
  return out;
}

/** `restart-*.json` results in `dir`, newest first (file names sort by their ISO start time). */
export function readRestartResults(dir, max = Infinity) {
  return listRestartRecords(dir, { max }).map(({ file, rec }) => ({ ...rec, file }));
}

/**
 * Match a restart record from `results` (newest first) to firing request `req`.
 * Strict `requestId` binding:
 *  - Exact `r.requestId === req.id` always wins.
 *  - A record with a different non-empty `r.requestId` NEVER matches `req`.
 *  - Legacy timestamp fallback applies ONLY when `r.requestId` is absent.
 */
export function matchRestartResult(results, req, { now = Date.now(), slackMs = 60_000 } = {}) {
  if (!Array.isArray(results) || !req) return null;
  const prev = typeof req.previousResult === "string" && req.previousResult ? req.previousResult : "";
  const prevBase = prev ? path.basename(prev) : "";
  const isPrevious = (r) => Boolean(prev && r.file && (r.file === prev || path.basename(r.file) === prevBase));
  const eligible = results.filter((r) => r && !r.dryRun && !isPrevious(r));
  const reqId = typeof req.id === "string" && req.id ? req.id : "";
  if (reqId) {
    const exact = eligible.find((r) => typeof r.requestId === "string" && r.requestId === reqId);
    if (exact) return exact;
  }
  // Pending (exit 75) launches resolve only on a result explicitly tagged with this request id (or abort/timeout).
  if (req.launch?.pending) return null;
  const fired = Date.parse(req.firedAt ?? "") || now;
  // Allow clock granularity around the fire, bounded by drain start. A parent can finish in the same millisecond its successor starts.
  const floor = Math.max(fired - slackMs, Date.parse(req.requestedAt ?? req.createdAt ?? "") || 0);
  const wantServerOnly = req.mode === "server-only";
  return eligible.find((r) => {
    if (typeof r.requestId === "string" && r.requestId) return false;
    if ((Date.parse(r.startedAt ?? "") || 0) < floor) return false;
    // Calm Restarts U3: an unbound server-only record never completes a full (or pre-upgrade) request.
    if (r.ok === true) return wantServerOnly ? coversServer(r) : coversFull(r);
    return true;
  }) ?? null;
}

/**
 * Does `vs-restart-progress.json` record `progress` belong to firing request `req`?
 * Strict `requestId` binding when `progress.requestId` is present; legacy timestamp fallback when absent.
 */
export function matchesProgressForRequest(progress, req, { slackMs = 60_000 } = {}) {
  if (!progress || typeof progress !== "object" || !req?.firedAt) return false;
  if (typeof progress.requestId === "string" && progress.requestId) {
    return typeof req.id === "string" && progress.requestId === req.id;
  }
  if (req.launch?.pending) return false;
  const fired = Date.parse(req.firedAt);
  const floor = req.afterId ? fired : fired - slackMs;
  return (Date.parse(progress.startedAt ?? "") || 0) >= floor;
}

/**
 * The deferred restarts since the last successful one (within maxAgeMs of `now`; dry runs and other failures skipped).
 * Returns null when there is none. `latest` is the newest deferral, `since` the chain's first
 * start (a drain logged after it counts), `leads` the union of every named lead (merged by leadId).
 */
export function deferralChain(dir, { now = Date.now(), maxAgeMs = DONE_CHAIN_MAX_MS } = {}) {
  const chain = [];
  for (const r of readRestartResults(dir)) {
    if (r.dryRun) continue;
    if (coversFull(r)) break; // a full restart went through: everything before it is settled
    if (now - (Date.parse(r.finishedAt ?? r.startedAt) || 0) > maxAgeMs) break;
    if (r.deferred) chain.push(r); // a failed non-deferred run (e.g. server not healthy) keeps the asked leads holding
  }
  if (!chain.length) return null;
  const leads = new Map();
  for (const r of chain) for (const l of r.deferred.leads ?? []) {
    const prev = leads.get(l.leadId);
    leads.set(l.leadId, prev ? { ...prev, heldAgents: [...new Set([...prev.heldAgents, ...l.heldAgents])] } : { ...l, heldAgents: [...l.heldAgents] });
  }
  const latest = chain[0];
  return { latest, since: chain[chain.length - 1].startedAt, leads: [...leads.values()], latestLeads: latest.deferred.leads ?? [] };
}

/** Team-log lines are appended with a ts taken just before the append, so writers can land a little out of order. */
export const DRAIN_LOG_SLACK_MS = 5 * 60000;

/**
 * Lead ids that logged `restart-feedback: drained restart` at or after `since`, from each team's log.jsonl under vsHome.
 * Reads each log from the end (idea-233): once a line is stamped more than DRAIN_LOG_SLACK_MS before `since`, every
 * older line is too (the log is append-only), so reading stops there instead of parsing the whole multi-MB log.
 */
export function drainedLeadIds(vsHome, teamIds, since) {
  const sinceMs = Date.parse(since ?? "") || 0;
  const stopMs = sinceMs - DRAIN_LOG_SLACK_MS;
  const out = new Set();
  for (const team of new Set(teamIds)) {
    try {
      for (const line of linesFromEndSync(path.join(vsHome, "teams", String(team), "log.jsonl"))) {
        let e;
        try { e = JSON.parse(line.replace(/^﻿/, "")); } catch { continue; }
        const ts = Date.parse(e?.ts ?? "");
        if (ts < stopMs) break; // NaN (no/garbled ts) never stops the scan
        if (e?.type === "metric" && ts >= sinceMs && DRAINED_RE.test(String(e.text ?? ""))) out.add(String(e.agent ?? ""));
      }
    } catch { continue; } // no log for this Squad
  }
  return out;
}

/**
 * The lane's live lead now, the `vs who lead` way (whoCandidate + resolveLeadWinner over the runner's agent list).
 * { ids: [lead ids whose drain counts], none: true when the lane has no live lead any more }.
 */
function currentLaneLeads(agents, teams, team, lane) {
  const candidates = agents.filter((x) => whoCandidate(x, { teams, wantTeamId: team, wantLane: lane })?.role === "lead");
  const { winner, conflict, contenders = [] } = resolveLeadWinner(candidates);
  if (winner) return { ids: [winner.id], none: false };
  if (conflict) return { ids: contenders, none: false };
  return { ids: [], none: true };
}

/**
 * D2 retry guard: when the newest restart deferred less than DRAIN_WINDOW_MS ago, every lead it named must have logged a
 * drain after that deferral ended (R2 M1: not the chain's first start, so a drain before a later deferral, or one logged
 * while the deferral was still waiting, never satisfies it). With `agents` (the runner's list, the `vs who lead` source),
 * a drain by the lane's CURRENT live lead counts too (R2 M2: the named lead handed off or retired), and a lane with no
 * live lead any more is skipped (returned in `skipped`). Without an agent list (or an empty one) only the named lead
 * counts and nothing is skipped (fail closed). `agents` may be a thunk, called only when a named lead is still undrained.
 *
 * Ideas 228 + 229: a lead's 'drained restart' is a self-report, not the truth. With `held` (the runner's /health held list,
 * checked against live pids: an id array, { ids, work } or a thunk returning either), the runner decides: a named lead
 * whose held agents the runner no longer holds is done whether or not it logged a drain (returned in `cleared`), and one
 * whose agents are still held stays pending even after logging 'drained' (`stillHeld`, `drainedButHeld`, `heldWork`).
 * Without a held list (runner down, older runner, a throwing thunk) the self-report rule above stands (fail closed).
 * Returns { pending: [lead...], skipped: [lead...], cleared: [lead...], deferral, since }.
 */
export function drainGuard(vsHome, { now = Date.now(), agents = null, teams = null, held = null } = {}) {
  const chain = deferralChain(vsHome, { now, maxAgeMs: DRAIN_WINDOW_MS });
  if (!chain) return { pending: [], skipped: [], cleared: [], deferral: null };
  const since = chain.latest.finishedAt ?? chain.latest.startedAt;
  const need = chain.latestLeads;
  const drained = drainedLeadIds(vsHome, need.map((l) => l.team), since);
  const truth = heldTruth(held);
  let list;
  let reg = null;
  const pending = [];
  const skipped = [];
  const cleared = [];
  for (const l of need) {
    let still = null; // with the runner's held list: what of this lead's still holds (a drained log never settles that)
    if (truth) {
      const stillHeld = (l.heldAgents ?? []).filter((id) => truth.ids.has(id));
      if (!stillHeld.length) { cleared.push(l); continue; } // the runner holds none of them: nothing left to drain
      still = { stillHeld, heldWork: Object.fromEntries(stillHeld.filter((id) => truth.work[id]?.length).map((id) => [id, truth.work[id]])) };
    }
    if (!still && drained.has(l.leadId)) continue;
    if (list === undefined) {
      let got = null;
      try { got = typeof agents === "function" ? agents() : agents; } catch { got = null; }
      list = Array.isArray(got) && got.length
        ? got.map((a) => (a && typeof a === "object" && a.meta && !a.labels ? toAgent(a) : a))
        : null;
      if (list) reg = teams ?? loadTeamsRegistry();
    }
    if (list) {
      const cur = currentLaneLeads(list, reg, l.team, l.lane);
      if (cur.none) { skipped.push(l); continue; }
      if (!still && cur.ids.some((id) => drained.has(id))) continue;
      pending.push({ ...l, currentLeadIds: cur.ids.filter((id) => id !== l.leadId), ...(still ? { ...still, drainedButHeld: drained.has(l.leadId) || cur.ids.some((id) => drained.has(id)) } : {}) });
      continue;
    }
    pending.push(still ? { ...l, ...still, drainedButHeld: drained.has(l.leadId) } : l);
  }
  return { pending, skipped, cleared, deferral: chain.latest, since };
}

/** The runner's held list in one shape ({ ids: Set, work: { id: [{ pid, cmd }] } }), or null when unknown. */
function heldTruth(held) {
  let got = held;
  try { if (typeof got === "function") got = got(); } catch { return null; }
  if (Array.isArray(got)) return { ids: new Set(got.map(String)), work: {} };
  if (got && typeof got === "object" && Array.isArray(got.ids)) return { ids: new Set(got.ids.map(String)), work: got.work && typeof got.work === "object" ? got.work : {} };
  return null;
}

/** One line for the lanes the guard skipped because they have no live lead any more ('' when none). */
export function drainSkippedNote(skipped) {
  if (!skipped?.length) return "";
  return `skipped (no live lead in the lane any more): ${skipped.map((l) => `${l.team}/${l.lane} (named lead ${l.leadId}, held ${l.heldAgents.join(", ")})`).join("; ")}.`;
}

export function drainGuardMessage({ pending, skipped = [], deferral }, now = Date.now()) {
  const ago = Math.max(0, Math.round((now - (Date.parse(deferral?.finishedAt ?? deferral?.startedAt ?? "") || now)) / 60000));
  const plain = pending.filter((l) => !l.stillHeld);
  const held = pending.filter((l) => l.stillHeld);
  const who = plain.map((l) => `${l.lane} lead ${l.leadId}${l.leadTitle ? ` (${l.leadTitle})` : ""}${l.currentLeadIds?.length ? ` (now ${l.currentLeadIds.join(", ")})` : ""} [holds ${l.heldAgents.join(", ")}]`).join("; ");
  const skip = drainSkippedNote(skipped);
  return `vs restart: refused: the last restart deferred ${ago} min ago on background work` +
    (plain.length ? `, and these leads have not logged vs log restart-feedback '${DRAINED_TEXT}' yet: ${who}. ` +
      `Ask each to drain and hold background suites (ready-to-send asks: ${deferral?.file ?? "the restart-<ts>.json"} deferred.leads[].ask), wait for every 'drained', then rerun vs restart. ` : ". ") +
    (held.length ? `The runner still holds background work for: ${held.map(stillHeldLine).join("; ")}. ` +
      `A 'drained' log is not enough while the runner holds it: wait for the work to finish, or have it stopped (runner POST /agents/<id>/stop-background kills each shell's whole tree), then rerun vs restart. ` : "") +
    (skip ? `${skip[0].toUpperCase()}${skip.slice(1)} ` : "") +
    `No timer retries; --kill-background needs the owner's per-run OK.`;
}

function stillHeldLine(l) {
  const work = (id) => (l.heldWork?.[id] ?? []).map((w) => `pid ${w.pid}: ${cmdText(w)}`).join(", ");
  const ids = l.stillHeld.map((id) => (work(id) ? `${id} (${work(id)})` : id)).join(", ");
  return `${l.lane} lead ${l.leadId}${l.leadTitle ? ` (${l.leadTitle})` : ""} ${l.drainedButHeld ? `logged '${DRAINED_TEXT}' but the runner still holds` : "has not drained; the runner still holds"} ${ids}`;
}

/**
 * idea-197 (docs/PLAN_PER_POST03.md P4): the D2 window seen from the suite-slot and runtime-sync side. While the newest
 * restart deferred less than DRAIN_WINDOW_MS ago and none has gone through since (the same deferralChain the D2 guard
 * reads), its named leads were asked to hold background suites until 'restart-done'. A new full suite or a runtime sync
 * started now is fresh work the restart has to wait out, so those entry points refuse. Read only: no log, no new verb.
 * Returns null when no drain is pending, else { deferral, leads, ageMin, leftMin }.
 */
export function restartDrainPending(vsHome, { now = Date.now() } = {}) {
  const chain = deferralChain(vsHome, { now, maxAgeMs: DRAIN_WINDOW_MS });
  if (!chain) return null;
  const at = Date.parse(chain.latest.finishedAt ?? chain.latest.startedAt ?? "") || now;
  return {
    deferral: chain.latest,
    leads: chain.latestLeads,
    ageMin: Math.max(0, Math.round((now - at) / 60000)),
    leftMin: Math.max(1, Math.ceil((at + DRAIN_WINDOW_MS - now) / 60000)),
  };
}

/** The refusal line for `action` ("npm test", "sync-runtime") while restartDrainPending() is non-null. */
export function drainPendingMessage(action, pending, hint = "") {
  if (pending.active) return `${action} refused: ${pending.active} is in progress. Hold full suites until it ends (vs restart status). ${hint} Owner override: ${DRAIN_OVERRIDE_FLAG} or ${DRAIN_OVERRIDE_ENV}=1.`;
  const who = (pending.leads ?? []).map((l) => `${l.lane} lead ${l.leadId}${l.leadTitle ? ` (${l.leadTitle})` : ""}`).join("; ");
  return `${action} refused: a VS restart is waiting on a coordinated drain (it deferred ${pending.ageMin} min ago, ` +
    `${pending.deferral?.file ?? "~/.vibesquad/restart-<ts>.json"}${who ? `; leads asked to drain: ${who}` : ""}). ` +
    `Full suites and runtime syncs hold until the restart goes through (the asked leads get '${DONE_TEXT}') ` +
    `or the ${DRAIN_WINDOW_MS / 60000}-min drain window ends (~${pending.leftMin} min left); rerun then, no timer retries.` +
    (hint ? ` ${hint}` : "") +
    ` Owner override (the owner's shell only, per-run OK, logged as restart-feedback): rerun with ${DRAIN_OVERRIDE_FLAG} or ${DRAIN_OVERRIDE_ENV}=1.`;
}

// The owner's override for the suite-slot and sync guards, in the style of `vs restart --kill-background`: owner's shell
// only (no agent identity, the local token readable), per run, and never silent: each use logs one restart-feedback line.
export const DRAIN_OVERRIDE_FLAG = "--ignore-drain";
export const DRAIN_OVERRIDE_ENV = "VIBESQUAD_IGNORE_DRAIN";

export function drainOverrideRequested(argv = [], env = process.env) {
  return argv.includes(DRAIN_OVERRIDE_FLAG) || String(env[DRAIN_OVERRIDE_ENV] ?? "").trim() === "1";
}

/** The owner's shell, the way cli/vs.mjs ownerProofFromEnv decides it (kept in step by hand: vs.mjs is the CLI entry). */
export function drainOverrideOwner(env = process.env) {
  if (["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN"].some((k) => String(env[k] ?? "").trim())) return false;
  const base = String(env.VIBESQUAD_HOME || "").trim() || (env.USERPROFILE || env.HOME ? path.join(String(env.USERPROFILE || env.HOME), ".vibesquad") : "");
  return Boolean(base && readLocalToken(localTokenPath(base)));
}

const VS_CLI = path.resolve(import.meta.dirname, "..", "cli", "vs.mjs");
/** One `vs` call from the owner's shell. Never throws: { ok } or { ok: false, error }. */
function runVsLog(args, env = process.env) {
  const r = spawnSync(process.execPath, [VS_CLI, ...args], { env, encoding: "utf8", timeout: 30000, windowsHide: true });
  if (r.status === 0) return { ok: true };
  const out = String(r.error?.message || r.stderr || r.stdout || `exit ${r.status}`).trim();
  return { ok: false, error: out.split(String.fromCharCode(10))[0].trim().slice(0, 200) };
}

/**
 * The idea-197 guard for one entry point (`action`: "npm test", "sync-runtime"). No pending drain: { ok: true }.
 * A pending drain without the override, or with it from a non-owner shell: { ok: false, message }. With the owner's
 * override: { ok: true, overridden: true, logged, note }, after one `vs log restart-feedback "drain-override <action> ..."`
 * line in the first asked lead's lane (so the leads holding their suites see who went ahead). A failed log does not undo
 * the owner's OK; the note says so and asks to tell the leads.
 */
export function checkDrainGuard(action, { vsHome, env = process.env, override = false, now = Date.now(), hint = "", active = null, logVs = runVsLog } = {}) {
  let pending = null;
  try { pending = restartDrainPending(vsHome, { now }); } catch { pending = null; } // an unreadable home leaves the entry as it was
  if (!pending && active) pending = { active };
  if (!pending) return { ok: true };
  if (!override) return { ok: false, pending, message: drainPendingMessage(action, pending, hint) };
  if (!drainOverrideOwner(env)) {
    return { ok: false, pending, message: `${action} ${DRAIN_OVERRIDE_FLAG}: needs the owner's per-run OK; only the owner's shell may pass it (an agent or Overlord may not). ` + drainPendingMessage(action, pending, hint) };
  }
  const lead = pending.leads?.[0];
  const file = pending.deferral?.file ? path.basename(pending.deferral.file) : "restart-<ts>.json";
  const reason = pending.active ?? `restart deferred ${pending.ageMin} min ago, ${file}`;
  const text = `drain-override ${action}: the owner went ahead during the coordinated drain (${reason})`;
  const logged = logVs(["log", "restart-feedback", text, ...(lead ? ["--team", lead.team, "--lane", lead.lane] : [])], env);
  const note = logged.ok
    ? `${action}: ${DRAIN_OVERRIDE_FLAG}: going ahead during the coordinated drain (owner's per-run OK; logged restart-feedback in ${lead ? `${lead.team}/${lead.lane}` : "the log"}).`
    : `${action}: ${DRAIN_OVERRIDE_FLAG}: going ahead during the coordinated drain (owner's per-run OK), but the restart-feedback log failed (${logged.error}); tell the asked leads.`;
  return { ok: true, overridden: true, pending, logged, text, note };
}

export const WARM_SESSION_MIN_IDLE_MS = 3_600_000;

export function matchesWorkScope(work, team, lane) {
  return typeof work.project === "string" && work.project.toLowerCase() === String(team || "vibesquad").toLowerCase() &&
    (!lane || (typeof work.lane === "string" && work.lane.toLowerCase() === String(lane).toLowerCase()));
}

function matchesSha(a, b) {
  return typeof a === "string" && typeof b === "string" &&
    /^[a-f\d]{7,64}$/i.test(a) && /^[a-f\d]{7,64}$/i.test(b) &&
    (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));
}

// A restart is machine-wide, but its tip belongs to the requesting project/lane.
// A named work item pins the request even if it was parked during the drain.
export function reconcileRestartWithWork(req, workRecords = [], { stamp } = {}) {
  const expectedTip = req.expectedTip || (req.sync?.ok && typeof req.sync.commit === "string" && req.sync.commit.trim()) || req.tip;
  const check = checkStampAgainstTip(stamp, expectedTip);
  const verifiedTip = check.checked && check.match ? check.stampCommit : null;
  const relevant = workRecords.filter(w => req.workId ? w.workId === req.workId :
    (!w.state || w.state === "active") && matchesWorkScope(w, req.team, req.lane));
  const mismatches = relevant.filter(w => !matchesSha(w.verificationSha, verifiedTip) ||
    !matchesSha(w.verificationSha, check.tipCommit)).map(({ workId, verificationSha }) => ({ workId, verificationSha }));
  if (req.workId && !relevant.length) mismatches.push({ workId: req.workId, verificationSha: null });
  const stampMismatch = check.checked && !check.match;
  return { ok: !stampMismatch && !mismatches.length, stampMismatch, expectedTip: check.tipCommit ?? expectedTip, stampCommit: check.stampCommit, mismatches };
}

export function planUnattendedLeadReconstruction(work, {
  now = Date.now(), slotPressure = false,
  warmSessionMinIdleMs = Number(process.env.VS_WARM_SESSION_MIN_IDLE_MS || WARM_SESSION_MIN_IDLE_MS),
  liveSession, verifiedTip,
} = {}) {
  const last = liveSession?.lastActiveAt ?? liveSession?.lastActivityAt;
  const age = Number(now) - (typeof last === "number" ? last : Date.parse(last));
  const minimum = Number.isFinite(warmSessionMinIdleMs) && warmSessionMinIdleMs >= 0
    ? warmSessionMinIdleMs : WARM_SESSION_MIN_IDLE_MS;
  const canResume = liveSession?.live === true &&
    matchesSha(work.verificationSha, verifiedTip) &&
    (!liveSession.workId || liveSession.workId === work.workId) &&
    matchesSha(liveSession.verificationSha, verifiedTip) && matchesSha(liveSession.verificationSha, work.verificationSha);
  // E17B compares only sessions that could have stayed warm. Unknown age
  // cannot qualify for release, and a forced rebuild is outside both arms.
  const knownIdle = Number.isFinite(age) && age >= 0;
  const releaseForPressure = canResume && slotPressure === true && knownIdle && age >= minimum;
  const warm = canResume && !releaseForPressure;
  const labels = { "vs.warm": warm ? "keep" : releaseForPressure ? "60" : "fallback" };
  if (canResume && knownIdle) labels["vs.idle-min"] = String(Math.floor(age / 60_000));
  return {
    mode: warm ? "warm" : "checkpoint", labels,
    workId: work.workId, checkpoint: work.checkpoints?.at(-1) ?? null,
  };
}

/**
 * K3: Reconcile a lane's commitment ledger against W1 owner-reply receipts and the runtime build
 * stamp after a restart or handoff. Demotes any ready_to_try commitment whose sha does not match
 * the verified runtime stamp, keeps held commitments held, dedupes accepted messages by sourceMsgId,
 * and leaves unsent drafts untouched.
 */
export async function reconcileRestartWithCommitments(req, {
  homeDir,
  stamp,
  receipt,
  acceptedMessages,
  draft,
  replayedItems,
  nowMs,
} = {}) {
  const teamId = String(req?.team ?? "").trim();
  const laneId = String(req?.lane ?? "").trim();
  if (!teamId || !laneId) {
    return { ok: true, skipped: true, reason: "no_scope" };
  }
  const expectedTip = req.expectedTip
    || (req.sync?.ok && typeof req.sync.commit === "string" && req.sync.commit.trim())
    || req.tip;
  const normalizedStamp = typeof stamp === "string"
    ? (stamp.trim() ? { commit: stamp.trim() } : null)
    : stamp;
  const check = checkStampAgainstTip(normalizedStamp, expectedTip);
  const stampMismatch = check.checked && !check.match;
  const verifiedStampCommit = stampMismatch
    ? null
    : (check.stampCommit ?? (typeof normalizedStamp?.commit === "string" && normalizedStamp.commit.trim() ? normalizedStamp.commit.trim() : null));
  const reconciled = await reconcileCommitments(
    { teamId, laneId },
    {
      rootDir: homeDir,
      currentStampCommit: verifiedStampCommit,
      ...(stampMismatch ? { runtimeStampMismatch: true } : {}),
      getPreviewStampCommit: (record) => {
        if (!record?.previewRef) return null;
        try {
          return readPreview(teamId, record.previewRef, { home: homeDir, forCommitmentSha: record.sha })?.pinnedSha ?? null;
        } catch {
          return null;
        }
      },
      ...(receipt !== undefined ? { receipt } : {}),
      ...(acceptedMessages !== undefined ? { acceptedMessages } : {}),
      ...(draft !== undefined ? { draft } : {}),
      ...(replayedItems !== undefined ? { replayedItems } : {}),
      ...(nowMs !== undefined ? { nowMs } : {}),
    },
  );
  return {
    ok: !stampMismatch && reconciled.demoted.length === 0,
    stampMismatch,
    expectedTip: check.tipCommit ?? expectedTip ?? null,
    stampCommit: check.stampCommit ?? verifiedStampCommit ?? null,
    ...reconciled,
  };
}

// ---- conference-room drain awareness (idea-3830) --------------------------------------------------------------------

export const CONFERENCE_ROOMS_FILE = "conference-rooms.json";
export const CONFERENCE_SEAT_TIMEOUT_MS = 10 * 60_000;
export const CONFERENCE_FINALIZER_TIMEOUT_MS = 20 * 60_000;
export const CONFERENCE_SEAT_GRACE_MS = 2 * 60_000;

/**
 * idea-3830: active running conference rounds from `<vsHome>/conference-rooms.json`.
 * Guards against stale/zombie `status: "running"` rounds left by a dead or restarted server:
 *   1. If `round.serverPid` is recorded and that PID is no longer alive, the round is orphaned and ignored.
 *   2. Every round is bounded by its current seat's timeout (10 min normal seat, 20 min finalizer seat) plus
 *      CONFERENCE_SEAT_GRACE_MS from `seatStartedAt` (falling back to `round.ts` / `room.updatedAt`).
 *   3. Missing, unreadable, or corrupt files/records fail safe (return `[]`), never crashing or deadlocking a restart.
 */
export function liveConferenceRounds(vsHome, { now = Date.now(), alive = pidAlive } = {}) {
  if (!vsHome) return [];
  let doc;
  try {
    const raw = fs.readFileSync(path.join(vsHome, CONFERENCE_ROOMS_FILE), "utf8");
    doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  const rooms = Array.isArray(doc?.rooms) ? doc.rooms : null;
  if (!rooms) return [];
  const out = [];
  for (const room of rooms) {
    if (!room || typeof room !== "object" || !Array.isArray(room.rounds) || !room.rounds.length) continue;
    const round = room.rounds.at(-1);
    if (!round || typeof round !== "object" || round.status !== "running") continue;
    if (Number.isInteger(round.serverPid) && round.serverPid > 0) {
      let up = true;
      try { up = Boolean(alive(round.serverPid)); } catch { up = true; }
      if (!up) continue;
    }
    const lineup = Array.isArray(room.lineup) ? room.lineup : [];
    const replies = Array.isArray(round.replies) ? round.replies : [];
    const finIdx = lineup.length
      ? (Number.isInteger(room.finalizer) && room.finalizer >= 0 && room.finalizer < lineup.length ? room.finalizer : lineup.length - 1)
      : -1;
    const hasFinalizerReply = finIdx >= 0 && replies.some((r) => r && r.seatIndex === finIdx);
    const isFinalizer = lineup.length === 0 || (!hasFinalizerReply && (replies.length >= finIdx || replies.length >= lineup.length - 1));
    const seatLimitMs = isFinalizer ? CONFERENCE_FINALIZER_TIMEOUT_MS : CONFERENCE_SEAT_TIMEOUT_MS;
    const startedIso = typeof round.seatStartedAt === "string" && round.seatStartedAt
      ? round.seatStartedAt
      : typeof round.ts === "string" && round.ts
        ? round.ts
        : typeof room.updatedAt === "string" && room.updatedAt
          ? room.updatedAt
          : null;
    const startedMs = Date.parse(startedIso ?? "");
    if (!Number.isFinite(startedMs)) continue;
    const staleAtMs = startedMs + seatLimitMs + CONFERENCE_SEAT_GRACE_MS;
    if (now >= staleAtMs) continue;
    const title = String(room.title ?? "Conference").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Conference";
    out.push({
      roomId: String(room.id ?? ""),
      title,
      squad: String(room.squad ?? ""),
      roundId: String(round.roundId ?? ""),
      seatStartedAt: startedIso,
      seatIndex: lineup.length ? Math.min(replies.length, lineup.length - 1) : 0,
      seatCount: lineup.length,
      isFinalizer,
      seatLimitMs,
      staleAt: new Date(staleAtMs).toISOString(),
      ...(Number.isInteger(round.serverPid) && round.serverPid > 0 ? { serverPid: round.serverPid } : {}),
    });
  }
  return out;
}

/** Concise human-readable description of live conference rounds for `vs restart status`, logs, and deferral messages. */
export function conferenceDescription(rounds) {
  const list = Array.isArray(rounds) ? rounds : [];
  if (!list.length) return "0 running conference rounds";
  const label = (r) => {
    const title = String(r?.title ?? "Conference").replace(/["`\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Conference";
    const seat = Number.isInteger(r?.seatCount) && r.seatCount > 0 ? `, seat ${Math.min((r.seatIndex ?? 0) + 1, r.seatCount)}/${r.seatCount}` : "";
    const id = r?.roomId ? `, room ${String(r.roomId).slice(0, 12)}` : "";
    return `${title}${seat}${id}`;
  };
  if (list.length === 1) return `1 running conference round (${label(list[0])})`;
  const shown = list.slice(0, 3).map(label).join("; ");
  const extra = list.length > 3 ? `; +${list.length - 3} more` : "";
  return `${list.length} running conference rounds (${shown}${extra})`;
}

/**
 * Calm Restarts S1 (RC3): single shared drain-admission handler for both `server/restart-request.mjs`
 * (POST /drain/request) and `scripts/restart-runtime.mjs` (POST /drain).
 *
 * When a runner answers HTTP 409 (restart gate closed because RR1 is about to swap it), this handler
 * waits and retries through subsequent 409s, HTTP 503s (RUNNER_DOWN), stale-token 401s, and transport
 * errors while `rediscover()` locates the replacement runner. The deferral is strictly bounded by the
 * 409's `until` (clamped to <= RESTART_GATE_MAX_TTL_MS = 120s) and a bounded rediscovery window
 * (`rediscoveryWindowMs`). Permanent non-gate errors (e.g. 403/500/400) return `status: "failed"`
 * immediately instead of sticking as rediscovery forever.
 *
 * Outcomes:
 * - `{ status: "accepted", ... }`: runner accepted the drain (2xx).
 * - `{ status: "deferred", reason: "restart-gate", gateClosed: true, gateUntil, gateMaxUntil, ... }`:
 *   gate is actively closed (409) or within the short rediscovery window after a 409.
 * - `{ status: "gate-expired", reason: "restart-gate-expired", gateClosed: true, gateUntil, gateMaxUntil, ... }`:
 *   the gate TTL or rediscovery window expired while the runner was down/errored (or repeated 409s
 *   exceeded RESTART_GATE_MAX_TTL_MS); callers should fall back to base behavior instead of hanging.
 * - `{ status: "unsupported", httpStatus: 404, ... }`: legacy runner without `/drain`.
 * - `{ status: "failed", httpStatus, ... }`: non-gate / non-rediscovery failure.
 */
export const DRAIN_ADMIT_TIMEOUT_MS = 15_000;
export const DRAIN_ADMIT_INTERVAL_MS = 250;
export const RESTART_GATE_DEFAULT_TTL_MS = 30_000;
export const RESTART_GATE_MAX_TTL_MS = 120_000;
export const DRAIN_GATE_REDISCOVERY_MAX_MS = 30_000;
export const DRAIN_GATE_MAX_REDISCOVERY_ATTEMPTS = 8;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRANSPORT_ERR_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ENOTFOUND",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "ABORT_ERR",
]);

export function isDrainTransportOr503(status, err) {
  if (status === 503 || status === 0) return true;
  if (!err) return false;
  if (err.status === 503 || err.status === 0 || err.code === "RUNNER_DOWN" || err.transport === true) return true;
  const code = err.code ?? err.cause?.code;
  if (code && TRANSPORT_ERR_CODES.has(String(code))) return true;
  if (err.status === undefined && (err.name === "TimeoutError" || /timeout|fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|EPIPE/i.test(String(err.message ?? "")))) {
    return true;
  }
  return false;
}

export function isDrainRediscoveryFailure(status, err) {
  return status === 401 || isDrainTransportOr503(status, err);
}

/** Clamp a 409 response's `until` timestamp into `[tNow, maxUntil]` (defaulting to +30s when absent). */
export function clampRestartGateUntil(rawUntil, tNow, maxUntil = tNow + RESTART_GATE_MAX_TTL_MS) {
  const n = Number(rawUntil);
  if (Number.isFinite(n) && n > 0) return Math.min(n, maxUntil);
  return Math.min(tNow + RESTART_GATE_DEFAULT_TTL_MS, maxUntil);
}

/**
 * Shared dispatch helper for `admitRunnerDrain()` results so call sites do not repeat
 * the 4/5-way status mapping (`accepted` / `deferred` / `gate-expired` / `unsupported` / `failed`).
 */
export function handleDrainAdmission(adm, { onAccepted, onDeferred, onGateExpired, onUnsupported, onFailed } = {}) {
  if (adm?.status === "accepted") return onAccepted?.(adm);
  if (adm?.status === "deferred") return onDeferred?.(adm);
  if (adm?.status === "gate-expired") return (onGateExpired ?? onFailed)?.(adm);
  if (adm?.status === "unsupported") return (onUnsupported ?? onFailed)?.(adm);
  return onFailed?.(adm);
}

export async function admitRunnerDrain({
  attempt,
  rediscover = null,
  shouldContinue = null,
  sleep = defaultSleep,
  now = () => Date.now(),
  timeoutMs = DRAIN_ADMIT_TIMEOUT_MS,
  intervalMs = DRAIN_ADMIT_INTERVAL_MS,
  rediscoveryWindowMs = DRAIN_ADMIT_TIMEOUT_MS,
  gateClosed: initialGateClosed = false,
  gateUntil: initialGateUntil = null,
  gateMaxUntil: initialGateMaxUntil = null,
  gateStartedAt: initialGateStartedAt = null,
} = {}) {
  let gateClosed = Boolean(initialGateClosed);
  let gateStartedAt = Number.isFinite(initialGateStartedAt) ? initialGateStartedAt : null;
  let gateMaxUntil = Number.isFinite(initialGateMaxUntil) ? initialGateMaxUntil : null;
  let gateUntil = Number.isFinite(initialGateUntil) ? initialGateUntil : null;
  const start = now();
  const deadline = start + Math.max(0, Number(timeoutMs) || 0);
  const stepMs = Math.max(1, Number(intervalMs) || DRAIN_ADMIT_INTERVAL_MS);
  const rediscovMax = Math.max(0, Number(rediscoveryWindowMs) || 0);
  let attempts = 0;
  let lastStatus = null;
  let lastError = "";

  for (;;) {
    if (shouldContinue && !shouldContinue()) {
      return { status: "cancelled", reason: "stale", attempts, gateClosed, gateUntil };
    }
    attempts += 1;
    let status = null;
    let body = null;
    let err = null;
    try {
      const res = await attempt();
      if (res && typeof res === "object" && typeof res.status === "number") {
        status = res.status;
        body = res.body ?? null;
      } else {
        status = 200;
        body = res ?? null;
      }
    } catch (e) {
      err = e;
      status = typeof e?.status === "number" ? e.status : null;
    }

    if (status !== null && status >= 200 && status < 300) {
      return { status: "accepted", httpStatus: status, body, attempts, gateClosed, gateUntil };
    }

    const tNow = now();
    const msg = String(body?.error ?? err?.message ?? (status ? `HTTP ${status}` : "drain failed"));
    if (status === 409) {
      // Anchor gateStartedAt to `start` (same origin as `deadline`) so attempt latency
      // cannot let `left <= 0` fire before `rediscoveryWindowMs` when both match.
      if (!gateClosed || gateStartedAt === null) gateStartedAt = start;
      if (gateMaxUntil === null) gateMaxUntil = gateStartedAt + RESTART_GATE_MAX_TTL_MS;
      gateClosed = true;
      gateUntil = clampRestartGateUntil(body?.until ?? err?.until, tNow, gateMaxUntil);
      lastStatus = 409;
      lastError = msg;
    } else if (gateClosed && isDrainRediscoveryFailure(status, err)) {
      // Once 409 was seen (RR1 swap in progress), 503 / transport errors / stale-token 401 are part of
      // runner rediscovery within the bounded gate TTL and rediscovery window.
      if (gateStartedAt === null) gateStartedAt = start;
      if (gateMaxUntil === null) gateMaxUntil = gateStartedAt + RESTART_GATE_MAX_TTL_MS;
      if (gateUntil === null) gateUntil = Math.min(gateStartedAt + RESTART_GATE_DEFAULT_TTL_MS, gateMaxUntil);
      lastStatus = status ?? 0;
      lastError = msg;
    } else if (status === 404) {
      return { status: "unsupported", httpStatus: 404, attempts, gateClosed: false, error: msg };
    } else {
      return { status: "failed", httpStatus: status, attempts, gateClosed, lastStatus: status, gateUntil, gateMaxUntil, error: msg };
    }

    const effectiveMax = gateMaxUntil ?? (tNow + RESTART_GATE_MAX_TTL_MS);
    const effectiveUntil = Math.min(gateUntil ?? effectiveMax, effectiveMax);
    const elapsedSinceGate = gateStartedAt !== null ? tNow - gateStartedAt : 0;
    const rediscoveryExpired = lastStatus !== 409 && elapsedSinceGate >= rediscovMax;
    if (tNow >= effectiveMax || (lastStatus !== 409 && tNow >= effectiveUntil) || rediscoveryExpired) {
      return {
        status: "gate-expired",
        reason: "restart-gate-expired",
        gateClosed: true,
        gateUntil: effectiveUntil,
        gateMaxUntil: effectiveMax,
        gateStartedAt,
        lastStatus,
        error: lastError,
        attempts,
      };
    }

    const left = Math.min(deadline, effectiveMax, lastStatus === 409 ? effectiveMax : Math.min(effectiveUntil, gateStartedAt + rediscovMax)) - tNow;
    if (left <= 0) {
      return {
        status: "deferred",
        reason: "restart-gate",
        gateClosed: true,
        gateUntil: effectiveUntil,
        gateMaxUntil: effectiveMax,
        gateStartedAt,
        lastStatus,
        error: lastError,
        attempts,
      };
    }
    if (shouldContinue && !shouldContinue()) {
      return { status: "cancelled", reason: "stale", attempts, gateClosed, gateUntil: effectiveUntil };
    }
    await sleep(Math.min(stepMs, left));
    if (shouldContinue && !shouldContinue()) {
      return { status: "cancelled", reason: "stale", attempts, gateClosed, gateUntil: effectiveUntil };
    }
    if (rediscover) {
      try { await rediscover(); } catch { /* rediscovery failure retries until deadline */ }
    }
  }
}

/**
 * Calm Restarts S4 (RC5): unified runner detection combining `runner.json` and `runner.lock` so a booting
 * runner (holding a live `runner.lock` before publishing `runner.json`, or while `runner.json` is stale)
 * is never treated as absent.
 */
export const isRunnerCmd = (cmd) => /runner[\\/]server\.mjs/.test(String(cmd ?? ""));

function readJsonFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/**
 * Inspect `<home>/runner.lock` and classify the lock holder.
 * Returns `null` when no valid lock exists, otherwise:
 * `{ pid, startedAt, alive, published, booting, wedged, recycled, stale, cmd, parent }`.
 */
export function readRunnerLockState(home, {
  alive = pidAlive,
  procInfo = null,
  now = Date.now(),
  bootMaxMs = RUNNER_BOOT_MAX_MS,
  published = null,
  existingPid = null,
  existingProcInfo = undefined,
} = {}) {
  const info = readLock(path.join(home, "runner.lock"));
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return null;
  const startedAt = Number.isFinite(info.startedAt) ? info.startedAt : null;
  if (!alive(info.pid)) {
    return { pid: info.pid, startedAt, alive: false, published: false, booting: false, wedged: false, recycled: false, stale: true, cmd: null, parent: null };
  }
  const hasExisting = existingPid === info.pid && existingProcInfo !== undefined;
  const pi = hasExisting ? existingProcInfo : (typeof procInfo === "function" ? procInfo(info.pid) : null);
  if (!hasExisting && typeof procInfo === "function" && !pi) {
    return { pid: info.pid, startedAt, alive: false, published: false, booting: false, wedged: false, recycled: false, stale: true, cmd: null, parent: null };
  }
  if (pi && pi.cmd && !isRunnerCmd(pi.cmd)) {
    return { pid: info.pid, startedAt, alive: true, published: false, booting: false, wedged: false, recycled: true, stale: true, cmd: pi.cmd, parent: pi.ppid ?? null };
  }
  const isPublished = typeof published === "boolean" ? published : publishedBy(home, info);
  const hasValidStart = startedAt !== null && startedAt > 0;
  const ageMs = hasValidStart ? Math.max(0, now - startedAt) : Infinity;
  const booting = !isPublished && hasValidStart && ageMs < bootMaxMs;
  const wedged = !isPublished && !booting;
  return { pid: info.pid, startedAt: hasValidStart ? startedAt : null, alive: true, published: isPublished, booting, wedged, recycled: false, stale: false, cmd: pi?.cmd ?? null, parent: pi?.ppid ?? null };
}

/**
 * Unified runner detection (`runner.json` + live `runner.lock` PID).
 * States:
 * - `"running"`: `runner.json` names a live confirmed runner (`alive: true, present: true`).
 * - `"unknown"`: `runner.json` names a live PID with unreadable cmdline and unconfirmed `/health` (`alive: false, present: true`).
 * - `"booting"`: no confirmed published runner, and a live `runner.lock` holder is within `bootMaxMs` (`alive: false, booting: true, present: true`).
 * - `"wedged"`: no confirmed published runner, and a live `runner.lock` holder has exceeded `bootMaxMs` (`alive: false, wedged: true, present: true`).
 * - `"absent"`: neither a live published runner nor a live non-recycled `runner.lock` holder (`alive: false, present: false`).
 */
export async function detectRunnerState(home, {
  alive = pidAlive,
  procInfo = null,
  probeHealth = null,
  now = Date.now(),
  bootMaxMs = RUNNER_BOOT_MAX_MS,
} = {}) {
  const disc = readJsonFile(path.join(home, "runner.json"));
  let token = null;
  try { token = fs.readFileSync(path.join(home, "token"), "utf8").trim(); } catch { /* no runner token */ }
  const runner = {
    home,
    port: disc?.port ?? null,
    pid: disc?.pid ?? null,
    token,
    alive: false,
    present: false,
    booting: false,
    wedged: false,
    state: "absent",
    health: null,
    parent: null,
    cmd: null,
    lock: null,
    lockPid: null,
    lockStartedAt: null,
  };

  // Detect PID reuse where runner.json belongs to a dead predecessor with the same PID as a booting lock holder.
  const rawLock = readLock(path.join(home, "runner.lock"));
  const samePidUnpublished = Boolean(
    disc && Number.isInteger(disc.pid)
    && rawLock && rawLock.pid === disc.pid
    && Number.isFinite(rawLock.startedAt)
    && Number.isFinite(disc.lockStartedAt)
    && disc.lockStartedAt !== rawLock.startedAt,
  );

  let discPi = undefined;
  if (runner.pid && !samePidUnpublished) {
    let id;
    if (typeof procInfo === "function") {
      const pi = procInfo(runner.pid);
      discPi = pi;
      if (!pi) {
        id = { state: "gone", pi: null };
      } else if (pi.cmd) {
        id = { state: isRunnerCmd(pi.cmd) ? "runner" : "recycled", pi };
      } else if (typeof probeHealth === "function") {
        const probe = await probeHealth(runner);
        if (probe?.body && probe.body.pid === runner.pid) id = { state: "runner", pi, health: probe.body, via: "health" };
        else if (!alive(runner.pid)) id = { state: "gone", pi: null };
        else id = { state: "unknown", pi, portClosed: Boolean(probe?.refused), healthOutcomes: probe?.outcomes ?? [] };
      } else {
        id = alive(runner.pid) ? { state: "unknown", pi, portClosed: false, healthOutcomes: [] } : { state: "gone", pi: null };
      }
    } else if (!alive(runner.pid)) {
      id = { state: "gone", pi: null };
    } else if (typeof probeHealth === "function") {
      const probe = await probeHealth(runner);
      if (probe?.body && probe.body.pid === runner.pid) id = { state: "runner", pi: null, health: probe.body, via: "health" };
      else if (!alive(runner.pid)) id = { state: "gone", pi: null };
      else id = { state: "unknown", pi: null, portClosed: Boolean(probe?.refused), healthOutcomes: probe?.outcomes ?? [] };
    } else {
      id = { state: "runner", pi: null };
    }
    runner.identity = id.state;
    runner.isRunner = id.state === "runner";
    runner.alive = runner.isRunner;
    runner.staleDiscovery = id.state === "recycled";
    runner.parent = id.pi?.ppid ?? null;
    runner.cmd = id.pi?.cmd ?? null;
    if (id.health) runner.health = id.health;
    if (id.state === "unknown") {
      runner.portClosed = !!id.portClosed;
      runner.healthOutcomes = id.healthOutcomes ?? [];
    }
  } else if (samePidUnpublished) {
    runner.identity = "gone";
    runner.isRunner = false;
    runner.staleDiscovery = true;
  }

  if (runner.alive && !runner.health && typeof probeHealth === "function") {
    const probe = await probeHealth(runner);
    runner.health = probe?.body ?? null;
    if (!runner.health) {
      runner.portClosed = Boolean(probe?.refused);
      runner.healthOutcomes = probe?.outcomes ?? [];
    }
  }

  const lock = readRunnerLockState(home, {
    alive,
    procInfo,
    now,
    bootMaxMs,
    existingPid: runner.pid,
    existingProcInfo: discPi,
  });
  runner.lock = lock;
  if (lock && lock.alive && !lock.recycled) {
    runner.lockPid = lock.pid;
    runner.lockStartedAt = lock.startedAt;
  }

  if (runner.alive) {
    runner.state = "running";
    runner.present = true;
  } else if (runner.identity === "unknown") {
    runner.state = "unknown";
    runner.present = true;
  } else if (lock && lock.alive && !lock.recycled && !lock.published) {
    runner.present = true;
    runner.booting = lock.booting;
    runner.wedged = lock.wedged;
    runner.state = lock.booting ? "booting" : "wedged";
  } else {
    runner.state = "absent";
    runner.present = false;
  }

  return runner;
}
