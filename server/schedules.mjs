// VS native schedules & heartbeats (runner pilot Block 8), backed by <VIBESQUAD_HOME>/schedules.json.
// Same shape as the Paseo schedules the UI already speaks (src/paseoSchedules.ts): cadence { type: "cron" | "every" },
// target { type: "new-agent" | "agent" | "self" }. A heartbeat is a schedule whose target is { type: "self", agentId }.
// One timer loop for all schedules; next runs are recomputed from the file on load, so a restart never
// fires missed runs in a burst. Implemented VS native schedules & heartbeats — Thanks to Paseo by getpaseo.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWorkWakeBlocked } from "./studio-scheduler.mjs";
import { findOpenSpecialistTeamForAgent } from "./specialist-teams.mjs";
import {
  extractManagedWorktreeRepoName,
  findAuditLane,
  findLaneInRegistry,
  isDigestAgent,
  isHubLane,
  isLiveAgent,
  isRetiredAgent,
  isRetiredRole,
  pathHasSegments,
  readTeamsConfig,
  resolveAgentIdentity,
  resolveWorktreeRootPath,
} from "./identity.mjs";
import { loadRegistry, resolveLane, resolveTeam } from "./registry-resolve.mjs";
import { effectiveLaneController, projectControllerOf } from "./teams-file.mjs";
import { resolveProjectPath } from "./brief-path.mjs";
import { ALLOW_MAIN_CHECKOUT_ENV, ALLOW_MAIN_CHECKOUT_LABEL, ROLE_TABLE } from "./role-route.mjs";
import crypto from "node:crypto";
import { roleRungs } from "./headroom-spill.mjs";
import { DEFAULT_TIER_LADDER, PROVIDERS, ROLE_PROVIDER_CHAINS } from "./provider-registry.mjs";
import { readRoutingModes, isProfileDisabled } from "./provider-failover.mjs";
import { runnerProviderOf } from "./spawn-route.mjs";
import { readJsonFileStrict } from "./user-settings.mjs";

export const vsHome = (env = process.env) => env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad");

const MIN_EVERY_MS = 10_000;
const MAX_LOG_LINES = 200;
const MAX_SUCCESSOR_HOPS = 8;
// Auto-pause applies to ALL agent and self schedules with a confirmed dead target,
// not only former-lead handoff targets (new-agent schedules are excluded).
const MAX_DEAD_TARGET_FAILURES = 3;
// Local literal keeps schedules.mjs light (avoids importing runner/runner.mjs at module load).
const OWNER_STOPPED_LABEL = "vs.owner-stopped";
const COALESCED_SKIPS = new Set(["legacy-one-chat", "owner-stopped", "target-lookup-unavailable"]);
const ID_RE = /^sch-[A-Za-z0-9_-]{1,64}$/;
const FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

const isFormerLeadRole = (role) => {
  const r = String(role ?? "").trim().toLowerCase();
  return r === "former-lead" || r === "old-lead";
};
const isOwnerStoppedAgent = (agent) =>
  Boolean(agent && typeof agent === "object" && String(extractAgentLabels(agent)[OWNER_STOPPED_LABEL] ?? "").trim());
const DEAD_TARGET_ERROR_CODES = new Set([
  "RETIRED_NO_SUCCESSOR",
  "LEAD_ALREADY_LIVE",
  "LEAD_REVIVE_LOSER",
  "BUDDY_ALREADY_LIVE",
  "BUDDY_REVIVE_LOSER",
  "WORKER_SUPERSEDED",
]);
const isNotFoundError = (err) => err?.status === 404 || err?.code === "AGENT_NOT_FOUND";
const isTransientError = (err, depth = 0) => {
  if (!err || typeof err !== "object" || depth > 2) return false;
  if (err.status === 0 || (Number.isFinite(err.status) && err.status >= 500)) return true;
  if (err.timedOut === true) return true;
  const code = String(err.code ?? "");
  if (
    code === "RUNNER_DOWN" ||
    code === "VS_SERVER_DOWN" ||
    code === "WORKTREE_CLEANUP_BUSY" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "EHOSTUNREACH" ||
    code === "ENOTFOUND" ||
    code.startsWith("UND_ERR_")
  ) {
    return true;
  }
  return isTransientError(err.cause, depth + 1);
};
const isDeadTargetState = (agent) => {
  if (!agent || typeof agent !== "object") return false;
  if (isOwnerStoppedAgent(agent)) return false;
  const labels = extractAgentLabels(agent);
  const role = String(labels.role ?? "").trim().toLowerCase();
  const respawnedAs = String(labels.respawnedAs ?? "").trim();
  const selfId = String(agent.id ?? "").trim();
  const hasAutoArchive =
    Boolean(agent.archivedAt || agent.archived) &&
    labels["vs.auto-archived"] === "1" &&
    (role === "lead" ||
      role === "brainstorm" ||
      role === "buddy" ||
      (role === "worker" && !(respawnedAs && respawnedAs !== selfId)));
  if (hasAutoArchive) return false; // runner-backend can unarchive & revive in place (never retired roles)
  if (agent.archived === true) return true;
  if (agent.status === "exited" && agent.resumable !== true) return true;
  return isRetiredAgent(agent.labels ? agent : { ...agent, labels });
};

function parseField(src, [min, max]) {
  const set = new Set();
  for (const part of String(src).split(",")) {
    const [range, step, extra] = part.split("/");
    if (extra !== undefined || (step !== undefined && !/^[1-9]\d*$/.test(step))) throw new Error(`bad cron field "${src}"`);
    let lo;
    let hi;
    if (range === "*") [lo, hi] = [min, max];
    else {
      const m = /^(\d+)(?:-(\d+))?$/.exec(range);
      if (!m) throw new Error(`bad cron field "${src}"`);
      lo = Number(m[1]);
      hi = m[2] === undefined ? lo : Number(m[2]);
      if (step !== undefined && m[2] === undefined) throw new Error(`bad cron field "${src}"`);
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron field "${src}" outside ${min}-${max}`);
    for (let v = lo; v <= hi; v += step ? Number(step) : 1) set.add(v);
  }
  return set;
}

export function parseCron(expr) {
  const f = String(expr ?? "").trim().split(/\s+/).filter(Boolean);
  if (f.length !== 5) throw new Error("cron needs 5 fields: minute hour day-of-month month day-of-week");
  const [minute, hour, dom, month, dow] = f.map((s, i) => parseField(s, FIELDS[i]));
  return { minute, hour, dom, month, dow, domAny: f[2] === "*", dowAny: f[4] === "*" };
}

const fmtCache = new Map();
function localParts(ms, tz) {
  if (!tz || tz === "UTC") {
    const d = new Date(ms);
    return { minute: d.getUTCMinutes(), hour: d.getUTCHours(), dom: d.getUTCDate(), month: d.getUTCMonth() + 1, dow: d.getUTCDay() };
  }
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
    fmtCache.set(tz, fmt);
  }
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(ms))) p[type] = value;
  return { minute: Number(p.minute), hour: Number(p.hour) % 24, dom: Number(p.day), month: Number(p.month), dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}

/** Start of the next local calendar day after `t` (ms). A DST day is 23h/25h, so a fixed 24h step can land an hour past/short of midnight. */
function nextLocalMidnight(t, p, tz) {
  const n = t + (24 * 60 - p.hour * 60 - p.minute) * 60_000;
  const q = localParts(n, tz);
  const sinceMidnight = q.hour * 60 + q.minute;
  // Overshot (23h day: landed at ~01:00 of the day after): step back to local 00:00. Undershot (25h day) lands at 23:xx
  // of the same day, so the caller's next pass skips the remaining minutes. Never move to or before `t`.
  return sinceMidnight > 0 && sinceMidnight < 12 * 60 ? Math.max(n - sinceMidnight * 60_000, t + 60_000) : n;
}

/** Next fire time (ms) strictly after `from` for a cron expression in `tz` (default UTC); null if none within ~2 years. */
export function nextCronRun(expr, from, tz) {
  const c = parseCron(expr);
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  const limit = from + 2 * 366 * 86_400_000;
  while (t <= limit) {
    const p = localParts(t, tz);
    const dayOk = c.domAny || c.dowAny ? c.dom.has(p.dom) && c.dow.has(p.dow) : c.dom.has(p.dom) || c.dow.has(p.dow);
    if (!c.month.has(p.month) || !dayOk) {
      t = nextLocalMidnight(t, p, tz);
      continue;
    }
    if (!c.hour.has(p.hour)) {
      t += (60 - p.minute) * 60_000; // skip to the next local hour
      continue;
    }
    if (c.minute.has(p.minute)) return t;
    t += 60_000;
  }
  return null;
}

export function nextRunFor(cadence, from) {
  if (cadence?.type === "every") return from + Number(cadence.everyMs);
  return nextCronRun(cadence?.expression, from, cadence?.timezone);
}

function validateCadence(c, from = Date.now()) {
  if (c?.type === "every") {
    const ms = Number(c.everyMs);
    if (!Number.isSafeInteger(ms) || ms < MIN_EVERY_MS) throw new Error("interval must be at least 10 seconds");
    return { type: "every", everyMs: ms };
  }
  if (c?.type === "cron") {
    parseCron(c.expression);
    if (c.timezone) {
      try { new Intl.DateTimeFormat("en-US", { timeZone: c.timezone }); } catch { throw new Error(`unknown timezone "${c.timezone}"`); }
    }
    if (nextCronRun(c.expression, from, c.timezone) === null) throw new Error("cron expression never fires");
    return { type: "cron", expression: String(c.expression).trim().replace(/\s+/g, " "), ...(c.timezone ? { timezone: String(c.timezone) } : {}) };
  }
  throw new Error("cadence must be { type: 'cron' | 'every' }");
}

function validateTarget(t) {
  if (t?.type === "new-agent") {
    if (!t.config?.provider || !t.config?.cwd) throw new Error("new-agent target needs config.provider and config.cwd");
    return { type: "new-agent", config: { ...t.config } };
  }
  if ((t?.type === "agent" || t?.type === "self") && t.agentId) return { type: t.type, agentId: String(t.agentId) };
  throw new Error("target must be new-agent {config} or agent/self {agentId}");
}

/** undefined/null = no limit; otherwise a positive integer. */
function validateMaxRuns(v) {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("maxRuns must be a positive integer");
  return n;
}

function validateExpiresAt(v) {
  if (v === undefined || v === null || v === "") return undefined;
  const ms = new Date(v).getTime();
  if (Number.isNaN(ms)) throw new Error("expiresAt is not a valid date");
  return new Date(ms).toISOString();
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const fail = (status, message) => Object.assign(new Error(message), { status });
const isValidSchedulesDoc = (data) =>
  Boolean(data) &&
  typeof data === "object" &&
  !Array.isArray(data) &&
  Array.isArray(data.schedules) &&
  (data.deletedSeeds === undefined || Array.isArray(data.deletedSeeds));

const isLegacyPersistentRole = (role) =>
  role === "lead" || role === "brainstorm" || role === "buddy" || isRetiredRole(role);

function findHubLane(team) {
  const lanes = Array.isArray(team?.lanes) ? team.lanes : [];
  return lanes.find((l) => l?.hub === true) ?? lanes.find((l) => isHubLane(team, l)) ?? null;
}

function extractAgentLabels(agent) {
  return agent?.labels ?? agent?.config?.labels ?? agent?.meta?.labels ?? {};
}

function unwrapAgent(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const a = "agent" in r ? r.agent : r;
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  if (!a.id && !a.status && !a.labels && !a.meta?.labels && !a.config?.labels) return null;
  return a;
}

function matchTeamByCwd(cwd, teams) {
  if (!cwd || !Array.isArray(teams) || !teams.length) return null;
  const candidates = [cwd];
  const wtRoot = resolveWorktreeRootPath(cwd);
  if (wtRoot) candidates.push(wtRoot);
  const repoName = extractManagedWorktreeRepoName(cwd);
  if (repoName) candidates.push(repoName);

  for (const raw of candidates) {
    const norm = String(raw ?? "").replace(/\\/g, "/").toLowerCase();
    if (!norm) continue;
    const matched = new Set();
    for (const team of teams) {
      if (!team?.id) continue;
      let hit = false;
      for (const lane of team.lanes ?? []) {
        for (const pat of Array.isArray(lane?.paths) ? lane.paths : []) {
          const p = String(pat ?? "").replace(/\\/g, "/").toLowerCase();
          if (p && pathHasSegments(norm, p)) {
            hit = true;
            break;
          }
        }
        if (hit) break;
      }
      if (!hit) {
        for (const pat of Array.isArray(team.paths) ? team.paths : []) {
          const p = String(pat ?? "").replace(/\\/g, "/").toLowerCase();
          if (p && pathHasSegments(norm, p)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) matched.add(team);
    }
    if (matched.size === 1) return [...matched][0];
    if (matched.size > 1) return null;
  }
  return null;
}

function resolveScheduleAgentIdentity(resolved, cur, reg) {
  const agent = resolved?.agent ?? null;
  const labels = resolved?.labels ?? extractAgentLabels(agent);
  const rawTeam = String(labels.team ?? "").trim();
  const rawLane = String(labels.lane ?? labels.lead ?? "").trim();
  const rawRole = String(labels.role ?? "").trim().toLowerCase();

  if (reg.faulted) {
    return {
      team: rawTeam || (cur?.team ? String(cur.team).trim() : "") || null,
      lane: rawLane || (cur?.lane ? String(cur.lane).trim() : "") || null,
      role: rawRole || null,
    };
  }

  if (!agent) {
    return {
      team: (cur?.team ? String(cur.team).trim() : "") || null,
      lane: (cur?.lane ? String(cur.lane).trim() : "") || null,
      role: rawRole || null,
    };
  }

  const cwd = String(agent.cwd ?? agent.config?.cwd ?? "").trim();
  const cwdTeam = !rawTeam ? matchTeamByCwd(cwd, reg.teams) : null;
  const curTeam = String(cur?.team ?? "").trim();
  let inferredTeam = cwdTeam?.id || curTeam || "";

  if (!rawTeam && !inferredTeam && rawLane) {
    const laneTeams = reg.teams.filter((t) => Boolean(findLaneInRegistry(rawLane, [t], t.id)));
    if (laneTeams.length > 1) {
      return {
        team: null,
        lane: rawLane,
        role: rawRole || null,
      };
    }
    if (laneTeams.length === 1) inferredTeam = laneTeams[0].id;
  }

  const normalizedAgent = agent.labels ? agent : { ...agent, labels };
  const idn = resolveAgentIdentity(normalizedAgent, {
    teams: reg.teams,
    ...(rawTeam ? {} : inferredTeam ? { team: inferredTeam } : {}),
    ...(resolved?.parentsById?.size ? { agentsById: resolved.parentsById } : {}),
  });

  if (idn && !idn.isOrphan && !idn.teamMismatch) {
    return {
      team: idn.teamId || null,
      lane: idn.laneId || null,
      role: rawRole || (idn.role ? String(idn.role).trim().toLowerCase() : null) || null,
    };
  }

  const fallbackTeam = rawTeam || inferredTeam || "";
  const canonicalTeam = fallbackTeam ? resolveTeam(reg, fallbackTeam) : null;
  const team = (canonicalTeam?.kind === "found" ? canonicalTeam.team.id : fallbackTeam) || null;
  const lane = rawLane || (!rawTeam && !cwdTeam && cur?.lane ? String(cur.lane).trim() : "") || null;
  const role = rawRole || (idn?.role ? String(idn.role).trim().toLowerCase() : null) || null;
  return { team, lane, role };
}

function isDemonstrablyLiveTemporarySpecialist(target, team, laneId, homeDir) {
  if (!homeDir || !team?.id) return false;
  const agent = target?.agent ?? null;
  if (!agent) return false;
  const labels = target.labels ?? extractAgentLabels(agent);
  const normalizedAgent = agent.labels ? agent : { ...agent, labels };
  if (isRetiredAgent(normalizedAgent)) return false;
  if (agent.status === "closed" || agent.archivedAt || agent.archived || agent.lost) return false;

  const agentId = String(target.agentId ?? agent.id ?? "").trim();
  if (!agentId) return false;

  const labeledTeamId = String(labels.specialistTeam ?? "").trim();
  const hubLane = findHubLane(team);
  const candidateLaneIds = [];
  const addLane = (id) => {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return;
    if (!candidateLaneIds.some((x) => x.toLowerCase() === cleanId.toLowerCase())) candidateLaneIds.push(cleanId);
  };
  if (laneId) addLane(laneId);
  if (hubLane?.id) addLane(hubLane.id);
  addLane(team.id);

  for (const candLaneId of candidateLaneIds) {
    let openTeam = null;
    try {
      openTeam = findOpenSpecialistTeamForAgent({ teamId: team.id, laneId: candLaneId }, agentId, { homeDir });
    } catch {
      continue;
    }
    if (!openTeam || openTeam.state !== "open") continue;
    if (String(openTeam.teamId ?? "").toLowerCase() !== team.id.toLowerCase()) continue;
    if (labeledTeamId && openTeam.id !== labeledTeamId) continue;
    const member = Array.isArray(openTeam.members) ? openTeam.members.find((m) => m?.agentId === agentId) : null;
    if (member && member.status === "running" && !member.archivedAt) return true;
  }
  return false;
}

function resolveClassicScope(target, teamsCfg) {
  if (!target || target.type !== "agent") return null;
  if (!target.agent) return null;
  const labels = target.labels ?? extractAgentLabels(target.agent);

  const reg = loadRegistry(teamsCfg);
  if (reg.faulted) return null;

  const teamId = String(target.team ?? "").trim();
  const laneId = String(target.lane ?? "").trim();
  if (!teamId) return null;

  const teamHit = resolveTeam(reg, teamId);
  if (teamHit.kind !== "found") return null;
  const team = teamHit.team;

  const rawTeam = String(labels.team ?? "").trim();
  if (rawTeam) {
    const rawTeamHit = resolveTeam(reg, rawTeam);
    if (rawTeamHit.kind !== "found" || rawTeamHit.team.id !== team.id) return null;
  }

  if (laneId) {
    const laneHit = resolveLane(reg, team.id, laneId);
    if (laneHit.kind !== "found") return null;
    if (effectiveLaneController(laneHit.team, laneHit.lane) !== "classic") return null;
    return { reg, teamId: laneHit.team.id, laneId: laneHit.lane.id };
  }

  // Project-only Classic scope (zero manual lanes): allow only when the team has no lanes so an
  // unlabelled agent in a multi-lane team can never risk an empty-lane redirect across lanes.
  if (projectControllerOf(team.id, reg) !== "classic") return null;
  const lanes = Array.isArray(team.lanes) ? team.lanes : [];
  if (lanes.length !== 0) return null;
  return { reg, teamId: team.id, laneId: null };
}

/**
 * Determine whether an `agent`-type schedule target belongs to an unambiguous Classic scope where
 * same-scope successor routing (RunnerBackend revive-redirect) should be preserved.
 *
 * Fails closed (`false` -> `skipRedirect: true`) for `self` heartbeats, One Chat scopes, faulted
 * registries, unknown/mismatched teams or lanes, and unlabelled agents in multi-lane projects.
 */
export function canRouteClassicSuccessor(target, teamsCfg) {
  if (!target || target.type !== "agent") return false;
  if (!target.agent) return false;
  const labels = target.labels ?? extractAgentLabels(target.agent);
  const role = String(target.role || labels.role || "").trim().toLowerCase();
  if (isRetiredRole(role)) return false;
  return Boolean(resolveClassicScope(target, teamsCfg));
}

/**
 * Follow a short `handoff-successor` chain from a Classic `former-lead` target to the single
 * unambiguous live non-specialist `role=lead` in the exact same canonical team+lane scope.
 * Returns the successor agentId, or `null` when out of scope, missing/ambiguous labels,
 * multiple live leads exist, roster cannot be checked, dead, non-lead, cyclic, or past hop cap.
 */
function resolveFormerLeadSuccessor(target, teamsCfg, agentsById, allAgents) {
  if (!target || target.type !== "agent" || !target.agent) return null;
  if (!agentsById || typeof agentsById.get !== "function") return null;
  if (!Array.isArray(allAgents)) return null;

  const scope = resolveClassicScope(target, teamsCfg);
  if (!scope || !scope.laneId) return null;
  const { reg, teamId: expectedTeamId, laneId: expectedLaneId } = scope;

  const strictIdentity = (agent) => {
    const labels = extractAgentLabels(agent);
    const rawTeam = String(labels.team ?? "").trim();
    const rawLaneOnly = String(labels.lane ?? "").trim();
    const rawLeadOnly = String(labels.lead ?? "").trim();
    const rawLane = rawLaneOnly || rawLeadOnly;
    const rawRole = String(labels.role ?? "").trim().toLowerCase();
    if (!rawTeam || !rawLane || !rawRole) return null;
    const tHit = resolveTeam(reg, rawTeam);
    if (tHit.kind !== "found") return null;
    const lHit = resolveLane(reg, tHit.team.id, rawLane);
    if (lHit.kind !== "found") return null;
    if (rawLaneOnly && rawLeadOnly && rawLaneOnly !== rawLeadOnly) {
      const leadHit = resolveLane(reg, tHit.team.id, rawLeadOnly);
      if (leadHit.kind !== "found" || leadHit.lane.id !== lHit.lane.id) return null;
    }
    return { teamId: tHit.team.id, laneId: lHit.lane.id, role: rawRole, labels };
  };

  const startIdn = strictIdentity(target.agent);
  if (
    !startIdn ||
    !isFormerLeadRole(startIdn.role) ||
    startIdn.teamId !== expectedTeamId ||
    startIdn.laneId !== expectedLaneId
  ) {
    return null;
  }

  // Verify uniqueness: there must be exactly one live non-specialist lead in this canonical team+lane.
  // Any matching agent (strict label OR resolved identity) counts, so partially labelled contenders fail closed.
  const liveLeadIds = new Set();
  for (const cand of allAgents) {
    if (!cand || typeof cand !== "object") continue;
    const candId = String(cand.id ?? "").trim();
    if (!candId) continue;
    const candLabels = extractAgentLabels(cand);
    const candRole = String(candLabels.role ?? "").trim().toLowerCase();
    if (candRole !== "lead") continue;
    const hasSpecialist = Boolean(
      String(candLabels.specialistTeam ?? "").trim() || String(candLabels.specialistRole ?? "").trim(),
    );
    if (hasSpecialist) continue;
    if (/^\s*\(old\)/i.test(String(cand.title ?? ""))) continue;
    const normCand = cand.labels ? cand : { ...cand, labels: candLabels };
    if (!isLiveAgent(normCand)) continue;

    const strictCand = strictIdentity(cand);
    if (strictCand) {
      if (strictCand.teamId === expectedTeamId && strictCand.laneId === expectedLaneId) {
        liveLeadIds.add(candId);
      }
      continue;
    }
    const resolvedCand = resolveScheduleAgentIdentity({ agent: cand, labels: candLabels }, null, reg);
    const ctHit = resolvedCand.team ? resolveTeam(reg, resolvedCand.team) : null;
    const clHit = ctHit?.kind === "found" && resolvedCand.lane ? resolveLane(reg, ctHit.team.id, resolvedCand.lane) : null;
    if (ctHit?.kind === "found" && ctHit.team.id === expectedTeamId && clHit?.kind === "found" && clHit.lane.id === expectedLaneId) {
      liveLeadIds.add(candId);
    }
  }
  if (liveLeadIds.size !== 1) return null;

  const visited = new Set([String(target.agentId ?? target.agent.id ?? "").trim()].filter(Boolean));
  let curAgent = target.agent;
  for (let hop = 0; hop < MAX_SUCCESSOR_HOPS; hop += 1) {
    const curLabels = extractAgentLabels(curAgent);
    const nextId = String(curLabels["handoff-successor"] ?? "").trim();
    if (!nextId || visited.has(nextId)) return null;
    visited.add(nextId);

    const nextAgent = agentsById.get(nextId);
    if (!nextAgent) return null;
    const nextIdn = strictIdentity(nextAgent);
    if (!nextIdn || nextIdn.teamId !== expectedTeamId || nextIdn.laneId !== expectedLaneId) return null;

    const hasSpecialistLabel = Boolean(
      String(nextIdn.labels.specialistTeam ?? "").trim() || String(nextIdn.labels.specialistRole ?? "").trim(),
    );
    const normalizedNext = nextAgent.labels ? nextAgent : { ...nextAgent, labels: nextIdn.labels };
    if (
      nextIdn.role === "lead" &&
      !hasSpecialistLabel &&
      isLiveAgent(normalizedNext) &&
      !/^\s*\(old\)/i.test(String(nextAgent.title ?? ""))
    ) {
      return liveLeadIds.has(nextId) ? nextId : null;
    }
    if (isFormerLeadRole(nextIdn.role)) {
      curAgent = nextAgent;
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Determine whether an automatic (`trigger === "schedule"`) wake for an existing `agent` or `self`
 * target points at a legacy persistent seat or former role under One Chat.
 *
 * Returns `null` when allowed, or `{ reason, team, lane, role, message }` when suppressed.
 * Preserves actual live project leads (hub lane or project-only One Chat scope), live lane leads in
 * explicit lane-only One Chat overrides within a Classic project, demonstrably live temporary
 * specialists in open specialist teams, digest agents, workers, explicit Classic overrides, and
 * Classic/faulted registries. Under project-wide One Chat, non-hub persistent seats stay retired.
 */
export function classifyLegacyOneChatScheduleWake(target, teamsCfg, opts = {}) {
  if (!target || (target.type !== "agent" && target.type !== "self")) return null;
  const labels = target.labels ?? extractAgentLabels(target.agent);
  if (isDigestAgent(labels)) return null;
  const role = String(target.role || labels.role || "").trim().toLowerCase();
  if (!isLegacyPersistentRole(role)) return null;

  const reg = loadRegistry(teamsCfg);
  if (reg.faulted) return null;

  const teamId = String(target.team ?? "").trim();
  const laneId = String(target.lane ?? "").trim();
  if (!teamId) return null;

  const teamHit = resolveTeam(reg, teamId);
  if (teamHit.kind !== "found") return null;
  const team = teamHit.team;
  const projectController = projectControllerOf(team.id, reg);
  const normalizedAgent = target.agent && !target.agent.labels ? { ...target.agent, labels } : target.agent;
  const hasSpecialistLabel = Boolean(String(labels.specialistTeam ?? "").trim() || String(labels.specialistRole ?? "").trim());
  const isLiveLead = role === "lead" && !hasSpecialistLabel && isLiveAgent(normalizedAgent);
  const homeDir = opts?.homeDir ?? null;

  if (laneId) {
    const laneHit = resolveLane(reg, team.id, laneId);
    if (laneHit.kind === "found") {
      if (effectiveLaneController(laneHit.team, laneHit.lane) !== "one-chat") return null;
      if (isDemonstrablyLiveTemporarySpecialist(target, laneHit.team, laneHit.lane.id, homeDir)) return null;
      if (isHubLane(laneHit.team, laneHit.lane)) {
        if (isLiveLead) return null;
        return {
          reason: "legacy-one-chat-hub-seat",
          team: laneHit.team.id,
          lane: laneHit.lane.id,
          role,
          message: `suppressed stale legacy ${role} wake in hub ${laneHit.team.id}/${laneHit.lane.id} (one-chat active)`,
        };
      }
      // Explicit lane-only One Chat in a Classic project preserves that lane's live One Chat feature
      // lead (matching one-chat-continuity.mjs). Under project-wide One Chat, non-hub persistent
      // seats are retired and never resurrected (only demonstrably live temporary specialists above fire).
      if (projectController !== "one-chat" && isLiveLead) return null;
      return {
        reason: "legacy-one-chat-non-hub-seat",
        team: laneHit.team.id,
        lane: laneHit.lane.id,
        role,
        message: `suppressed stale legacy ${role} wake in ${laneHit.team.id}/${laneHit.lane.id} (one-chat active)`,
      };
    }
    // Unregistered / removed legacy lane under project-level One Chat: preserve only the live project lead
    // or a demonstrably live temporary specialist in an open specialist team.
    if (projectController !== "one-chat") return null;
    if (isDemonstrablyLiveTemporarySpecialist(target, team, laneId, homeDir)) return null;
    const hasExplicitHub = (team.lanes ?? []).some((l) => l?.hub === true);
    const isProjectHubScope = !hasExplicitHub && laneId.toLowerCase() === team.id.toLowerCase();
    if (isProjectHubScope) {
      if (isLiveLead) return null;
      return {
        reason: "legacy-one-chat-hub-seat",
        team: team.id,
        lane: laneId,
        role,
        message: `suppressed stale legacy ${role} wake in hub ${team.id}/${laneId} (one-chat active)`,
      };
    }
    return {
      reason: "legacy-one-chat-non-hub-seat",
      team: team.id,
      lane: laneId,
      role,
      message: `suppressed stale legacy ${role} wake in ${team.id}/${laneId} (one-chat active)`,
    };
  }

  // Project-only / no-lane seat under project-level One Chat: preserve only the live project lead
  // or a demonstrably live temporary specialist, unless an explicit hub lane has a Classic override.
  if (projectController !== "one-chat") return null;
  const hubLane = findHubLane(team);
  if (hubLane && effectiveLaneController(team, hubLane) !== "one-chat") return null;
  if (isLiveLead) return null;
  if (isDemonstrablyLiveTemporarySpecialist(target, team, null, homeDir)) return null;
  return {
    reason: "legacy-one-chat-hub-seat",
    team: team.id,
    lane: null,
    role,
    message: `suppressed stale legacy ${role} wake in project ${team.id} (one-chat active)`,
  };
}

export const AUDIT_PROMPT = "Read docs/lanes/perfection/AUDIT_BRIEF.md and follow it.";
/** Audits make judgment calls and report their findings. Keep them on the mid-tier Implement chain. */
export function auditSpawnConfig(providerOptions) {
  const routingModes = readRoutingModes(providerOptions);
  for (const pool of ROLE_PROVIDER_CHAINS.implement) {
    const [rung] = roleRungs(pool, "mid", "implement", DEFAULT_TIER_LADDER[pool]?.mid, { routingModes });
    if (!rung) continue;
    const provider = runnerProviderOf(pool);
    const mode = ROLE_TABLE.implement.modes[provider];
    return {
      provider,
      model: rung.model,
      modeId: mode?.modeId,
      thinkingOptionId: rung.effort ?? mode?.effort,
      featureValues: PROVIDERS[provider]?.featureValues,
    };
  }
  return null;
}
export const AUDIT_CADENCE = { type: "cron", expression: "17 4 * * *" };

export function createSchedulesStore({ home = vsHome(), backend = null, now = () => Date.now(), tickMs = 15_000, resolveIdentity = null, pruneEveryMs = 60_000, teamsConfig = () => readTeamsConfig(), providerOptions = {} } = {}) {
  const file = path.join(home, "schedules.json");
  const logDir = path.join(home, "schedule-logs");
  let timer = null;
  const running = new Set();
  const pendingCadence = new Set(); // due ticks that hit an in-flight run: that run counts as the due one
  let lastPrune = 0;

  const loadState = () => {
    const res = readJsonFileStrict(file, {
      label: "schedules.json",
      validate: isValidSchedulesDoc,
      code: "ESCHEDULES_UNREADABLE",
      backup: true,
    });
    if (!res.exists) return { schedules: [], deletedSeeds: [] };
    return {
      schedules: res.data.schedules,
      deletedSeeds: Array.isArray(res.data.deletedSeeds) ? res.data.deletedSeeds : [],
    };
  };
  const load = () => loadState().schedules;
  /** Seed keys of seeded schedules the user deleted: kept in schedules.json so a restart does not re-seed them. */
  const loadDeletedSeeds = () => loadState().deletedSeeds;
  const save = (schedules, deletedSeeds) => {
    const existing = loadState(); // refuses to overwrite an unreadable/corrupt file even on direct save()
    const seeds = deletedSeeds ?? existing.deletedSeeds;
    fs.mkdirSync(home, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, schedules, ...(seeds.length ? { deletedSeeds: seeds } : {}) }, null, 2), "utf8");
    fs.renameSync(tmp, file);
  };
  const getRaw = (list, id) => {
    const s = list.find((x) => x.id === id);
    if (!s) throw fail(404, `schedule ${id} not found`);
    return s;
  };
  const view = (s) => ({ ...s, nextRunAt: iso(s.nextRunAt), lastRunAt: iso(s.lastRunAt), backend: "vs" });

  const log = (id, entry) => {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const f = path.join(logDir, `${id}.jsonl`);
      const ts = new Date(now()).toISOString();
      // Coalesce consecutive identical skip entries in place so repeated cadences stay
      // bounded and never evict pre-switch run history when the log is trimmed.
      if (COALESCED_SKIPS.has(entry?.skipped) && fs.existsSync(f)) {
        const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
        if (lines.length > 0) {
          try {
            const last = JSON.parse(lines[lines.length - 1]);
            if (
              last?.skipped === entry.skipped &&
              last?.reason === entry.reason &&
              last?.agentId === entry.agentId &&
              last?.redirectedTo === entry.redirectedTo &&
              last?.team === entry.team &&
              last?.lane === entry.lane &&
              last?.role === entry.role
            ) {
              lines[lines.length - 1] = JSON.stringify({
                ...last,
                lastSkippedAt: ts,
                skipCount: (Number(last.skipCount) || 1) + 1,
              });
              fs.writeFileSync(f, `${lines.join("\n")}\n`, "utf8");
              return;
            }
          } catch {}
        }
      }
      fs.appendFileSync(f, `${JSON.stringify({ ts, ...entry })}\n`, "utf8");
      const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
      if (lines.length > MAX_LOG_LINES * 2) fs.writeFileSync(f, `${lines.slice(-MAX_LOG_LINES).join("\n")}\n`, "utf8");
    } catch {}
  };

  const finishIfDone = (s, t, { lastFailed = false } = {}) => {
    if (s.status !== "active") return;
    const expired = s.expiresAt && Date.parse(s.expiresAt) <= t;
    const reachedMax = Boolean(s.maxRuns && s.runCount >= s.maxRuns);
    if (reachedMax && lastFailed) {
      s.status = "failed";
      s.nextRunAt = null;
    } else if (expired || reachedMax) {
      s.status = "completed";
      s.nextRunAt = null;
    }
  };

  async function execute(s, trigger, { allowClassicRedirect = false, redirectedTargetId = null } = {}) {
    if (!backend) throw new Error("no agent backend configured");
    const tg = s.target;
    if (tg.type === "new-agent") {
      // Same identity the Paseo agent.created hook derives: team/lane from the cwd, role worker.
      let where = null;
      try { where = (await resolveIdentity?.(tg.config.cwd)) ?? null; } catch {}
      const isSeededAudit = String(s.seed ?? "").startsWith("audit:");
      const auditConfig = isSeededAudit ? auditSpawnConfig(providerOptions) : null;
      if (isSeededAudit && !auditConfig) throw new Error("No enabled mid-tier Implement provider for audit");
      const config = { ...tg.config, ...auditConfig };
      if (isProfileDisabled(config, providerOptions)) throw new Error("Scheduled provider or model is disabled for automatic routing");
      const agent = await backend.createAgent({
        config,
        initialPrompt: s.prompt,
        ...(isSeededAudit ? { env: { [ALLOW_MAIN_CHECKOUT_ENV]: "1" } } : {}),
        labels: {
          schedule: s.id,
          ...(s.name ? { scheduleName: s.name } : {}),
          role: "worker",
          ...(isSeededAudit ? { profile: "Implement" } : s.profile ? { profile: s.profile } : {}),
          ...(isSeededAudit ? { [ALLOW_MAIN_CHECKOUT_LABEL]: "1" } : {}),
          ...((s.team ?? where?.team) ? { team: s.team ?? where.team } : {}),
          ...((s.lane ?? where?.lane) ? { lane: s.lane ?? where.lane } : {}),
        },
      });
      return { agentId: agent?.id ?? null, message: `${trigger}: started agent ${agent?.id ?? "?"}` };
    }
    // Existing-agent schedules deliver server-initiated scheduled prompts. The seeded system audit creates a new agent above.
    // Preserve same-scope Classic successor routing when validated; block redirects for self heartbeats,
    // One Chat scopes, and any unvalidated/ambiguous/faulted scope.
    if (redirectedTargetId && redirectedTargetId !== tg.agentId) {
      await backend.sendAgentPrompt(redirectedTargetId, s.prompt, {
        serverPing: true,
        skipRedirect: true,
      });
      return {
        agentId: redirectedTargetId,
        redirectedFrom: tg.agentId,
        message: `${trigger}: sent prompt to ${redirectedTargetId} (redirected from ${tg.agentId})`,
      };
    }
    const delivered = await backend.sendAgentPrompt(tg.agentId, s.prompt, {
      serverPing: true,
      ...(allowClassicRedirect ? {} : { skipRedirect: true }),
    });
    const redirectedTo = allowClassicRedirect && delivered && typeof delivered === "object" ? delivered.redirectedTo : null;
    if (redirectedTo && redirectedTo !== tg.agentId) {
      return {
        agentId: redirectedTo,
        redirectedFrom: tg.agentId,
        message: `${trigger}: sent prompt to ${redirectedTo} (redirected from ${tg.agentId})`,
      };
    }
    return { agentId: tg.agentId, message: `${trigger}: sent prompt to ${tg.agentId}` };
  }

  /** Resolve target agent metadata (for `agent`/`self`) or cwd identity (for `new-agent`) once per automatic wake. */
  async function resolveTarget(s) {
    const tg = s.target ?? {};
    if (tg.type === "new-agent") {
      let where = null;
      try { where = (await resolveIdentity?.(tg.config?.cwd)) ?? null; } catch {}
      return {
        type: "new-agent",
        agent: null,
        labels: {},
        team: s.team ? String(s.team) : (where?.team ? String(where.team) : null),
        lane: s.lane ? String(s.lane) : (where?.lane ? String(where.lane) : null),
        role: "worker",
      };
    }
    const fetchOneDetailed = async (agentId) => {
      if (!agentId) return { agent: null, status: "unknown" };
      let sawSuccess = false;
      let sawNotFound = false;
      let sawTransientError = false;
      const attempt = async (fn) => {
        try {
          const r = await fn();
          sawSuccess = true;
          return r;
        } catch (err) {
          if (isNotFoundError(err)) sawNotFound = true;
          else sawTransientError = true;
          return undefined;
        }
      };
      let found = null;
      if (typeof backend?.fetchAgent === "function") {
        const r = await attempt(() => backend.fetchAgent(agentId));
        if (r !== undefined) found = unwrapAgent(r);
      }
      if (!found && typeof backend?.getAgent === "function") {
        const r = await attempt(() => backend.getAgent(agentId));
        if (r !== undefined) found = unwrapAgent(r);
      }
      if (!found && typeof backend?.listAgents === "function") {
        const list = await attempt(() => backend.listAgents({ filter: { includeArchived: true } }));
        if (Array.isArray(list)) found = list.find((a) => a?.id === agentId) ?? null;
      }
      if (found) return { agent: found, status: "found" };
      if (!sawTransientError && (sawSuccess || sawNotFound)) return { agent: null, status: "not-found" };
      return { agent: null, status: "unknown" };
    };
    const fetchOne = async (agentId) => (await fetchOneDetailed(agentId)).agent;
    const targetRes = await fetchOneDetailed(tg.agentId);
    const agent = targetRes.agent;
    const agentLookupStatus = targetRes.status;
    const labels = extractAgentLabels(agent);
    const parentsById = new Map();
    if (agent && !labels.team && !labels.lane && !labels.lead) {
      let curAgent = agent;
      for (let depth = 0; depth < 4; depth += 1) {
        const curLabels = extractAgentLabels(curAgent);
        const parentId = String(curLabels["vs.parent"] ?? curAgent?.parentAgentId ?? "").trim();
        if (!parentId || parentId === tg.agentId || parentsById.has(parentId)) break;
        const parent = await fetchOne(parentId);
        if (!parent) break;
        parentsById.set(parentId, parent);
        const pLabels = extractAgentLabels(parent);
        if (pLabels.team || pLabels.lane || pLabels.lead) break;
        curAgent = parent;
      }
    }
    const successorAgentsById = new Map();
    let allAgents = null;
    let rosterFailed = false;
    if (tg.type === "agent" && agent && isFormerLeadRole(labels.role)) {
      const visited = new Set([String(tg.agentId ?? agent.id ?? "").trim()].filter(Boolean));
      let curAgent = agent;
      for (let hop = 0; hop < MAX_SUCCESSOR_HOPS; hop += 1) {
        const nextId = String(extractAgentLabels(curAgent)["handoff-successor"] ?? "").trim();
        if (!nextId || visited.has(nextId)) break;
        visited.add(nextId);
        const nextRes = await fetchOneDetailed(nextId);
        if (!nextRes.agent) {
          if (nextRes.status === "unknown") rosterFailed = true;
          break;
        }
        successorAgentsById.set(nextId, nextRes.agent);
        const nextLabels = extractAgentLabels(nextRes.agent);
        if (!isFormerLeadRole(nextLabels.role)) break;
        curAgent = nextRes.agent;
      }
      if (successorAgentsById.size > 0 && typeof backend?.listAgents === "function") {
        try {
          const list = await backend.listAgents({ filter: { includeArchived: true } });
          if (Array.isArray(list)) allAgents = list;
          else rosterFailed = true;
        } catch {
          rosterFailed = true;
        }
      }
    }
    return {
      type: tg.type,
      agentId: tg.agentId,
      agent,
      agentLookupStatus,
      labels,
      parentsById,
      successorAgentsById,
      allAgents,
      rosterFailed,
    };
  }

  /** Fire a schedule. cadence=true advances runCount/nextRunAt; run-once leaves them alone. */
  async function fire(id, { trigger, cadence }) {
    if (running.has(id)) {
      if (cadence) pendingCadence.add(id);
      return { skipped: true };
    }
    running.add(id);
    try {
      let s = getRaw(load(), id);
      let resolved = null;
      let allowClassicRedirect = false;
      let redirectedTargetId = null;
      let skipRetiredTarget = null;
      // B11a & One Chat retirement: automatic timer fires check live holds/asleep state and stale
      // legacy persistent-seat suppression after resolving the target, re-reading both the schedule
      // and registry so races while resolving (delete, pause, expire, controller switch) never slip
      // through. Manual run-once and run-on-create are the owner's own actions and still go through.
      if (trigger === "schedule") {
        resolved = await resolveTarget(s);
        const t = now();
        const fresh = load();
        const cur = fresh.find((x) => x.id === id);
        if (!cur) return { skipped: "deleted" };
        if (cur.status !== "active") return { skipped: cur.status };
        if (cur.expiresAt && Date.parse(cur.expiresAt) <= t) {
          finishIfDone(cur, t);
          save(fresh);
          return { skipped: "expired" };
        }

        const cfg = teamsConfig();
        const reg = loadRegistry(cfg);
        let team = resolved.team ?? (cur.team ? String(cur.team) : null);
        let lane = resolved.lane ?? (cur.lane ? String(cur.lane) : null);
        let role = resolved.role ?? null;
        if (resolved.type === "agent" || resolved.type === "self") {
          const idInfo = resolveScheduleAgentIdentity(resolved, cur, reg);
          team = idInfo.team;
          lane = idInfo.lane;
          role = idInfo.role;
        }

        if (team && isWorkWakeBlocked({ project: team, lane: lane ?? undefined }, { homeDir: home, teamsConfig: cfg })) {
          log(id, { ok: true, trigger, skipped: "asleep", message: `${trigger}: skipped: Squad ${team} asleep` });
          if (cur.status === "active") cur.nextRunAt = nextRunFor(cur.cadence, t);
          finishIfDone(cur, t); // past expiresAt while asleep: finish, don't stay active skipping forever
          save(fresh);
          return { skipped: "asleep" };
        }

        if ((resolved.type === "agent" || resolved.type === "self") && !resolved.agent) {
          log(id, {
            ok: true,
            trigger,
            skipped: "target-lookup-unavailable",
            reason: "target-lookup-unavailable",
            agentId: cur.target?.agentId,
            team,
            lane,
            role,
            message: `${trigger}: skipped: target-lookup-unavailable (${cur.target?.agentId})`,
          });
          if (cur.status === "active") cur.nextRunAt = nextRunFor(cur.cadence, t);
          finishIfDone(cur, t);
          save(fresh);
          return { skipped: "target-lookup-unavailable", reason: "target-lookup-unavailable" };
        }

        if ((resolved.type === "agent" || resolved.type === "self") && isOwnerStoppedAgent(resolved.agent)) {
          log(id, {
            ok: true,
            trigger,
            skipped: "owner-stopped",
            reason: "owner-stopped-target",
            agentId: cur.target?.agentId,
            team,
            lane,
            role,
            message: `${trigger}: skipped: target ${cur.target?.agentId} is owner-stopped`,
          });
          if (cur.status === "active") cur.nextRunAt = nextRunFor(cur.cadence, t);
          finishIfDone(cur, t);
          save(fresh);
          return { skipped: "owner-stopped", reason: "owner-stopped-target" };
        }

        const targetInfo = {
          type: cur.target?.type,
          agentId: cur.target?.agentId,
          agent: resolved.agent,
          labels: resolved.labels,
          team,
          lane,
          role,
        };
        const legacySkip = classifyLegacyOneChatScheduleWake(targetInfo, cfg, { homeDir: home });
        if (legacySkip) {
          log(id, {
            ok: true,
            trigger,
            skipped: "legacy-one-chat",
            reason: legacySkip.reason,
            agentId: cur.target?.agentId,
            team: legacySkip.team,
            lane: legacySkip.lane,
            role: legacySkip.role,
            message: `${trigger}: skipped: ${legacySkip.message}`,
          });
          if (cur.status === "active") cur.nextRunAt = nextRunFor(cur.cadence, t);
          finishIfDone(cur, t);
          save(fresh);
          return { skipped: "legacy-one-chat", reason: legacySkip.reason };
        }

        allowClassicRedirect = canRouteClassicSuccessor(targetInfo, cfg);
        if (!allowClassicRedirect) {
          redirectedTargetId = resolveFormerLeadSuccessor(targetInfo, cfg, resolved.successorAgentsById, resolved.allAgents);
          // M3 (rn-0c18ecf08b07) / L1: never fall back to sending/reviving any retired role (former-lead,
          // old-lead, former-buddy, former-*, retired, old) on agent or self schedules when no unambiguous
          // successor was resolved (runner-backend's hasAutoArchiveMarker accepts any retired role with
          // vs.auto-archived=1 and would otherwise unarchive and wake it in place).
          const effectiveRole = String(resolved.labels?.role ?? "").trim().toLowerCase() || String(role ?? "").trim().toLowerCase();
          if (
            !redirectedTargetId &&
            (cur.target?.type === "agent" || cur.target?.type === "self") &&
            resolved.agent &&
            isRetiredRole(effectiveRole)
          ) {
            if (cur.target?.type === "agent" && isFormerLeadRole(effectiveRole)) {
              skipRetiredTarget = resolved.rosterFailed
                ? { skipped: "former-lead-roster-unavailable", msg: `${trigger}: skipped: former-lead ${cur.target.agentId} successor lookup failed (roster unavailable)`, deadTarget: false }
                : { skipped: "former-lead-no-successor", msg: `${trigger}: skipped: former-lead ${cur.target.agentId} has no unambiguous live successor`, deadTarget: isDeadTargetState(resolved.agent) };
            } else {
              skipRetiredTarget = {
                skipped: "retired-target",
                msg: `${trigger}: skipped: retired ${effectiveRole} ${cur.target.agentId} cannot be woken`,
                deadTarget: isDeadTargetState(resolved.agent),
              };
            }
          }
        }
        if (redirectedTargetId) {
          const succAgent = resolved.successorAgentsById?.get(redirectedTargetId);
          if (succAgent && isOwnerStoppedAgent(succAgent)) {
            log(id, {
              ok: true,
              trigger,
              skipped: "owner-stopped",
              reason: "owner-stopped-successor",
              agentId: cur.target?.agentId,
              redirectedTo: redirectedTargetId,
              team,
              lane,
              role,
              message: `${trigger}: skipped: redirected successor ${redirectedTargetId} is owner-stopped`,
            });
            if (cur.status === "active") cur.nextRunAt = nextRunFor(cur.cadence, t);
            finishIfDone(cur, t);
            save(fresh);
            return { skipped: "owner-stopped", reason: "owner-stopped-successor", redirectedTo: redirectedTargetId };
          }
        }
        s = cur;
      } else if (s.target?.type === "agent") {
        resolved = await resolveTarget(s);
        const cfg = teamsConfig();
        const reg = loadRegistry(cfg);
        const idInfo = resolveScheduleAgentIdentity(resolved, s, reg);
        const targetInfo = {
          type: s.target.type,
          agentId: s.target.agentId,
          agent: resolved.agent,
          labels: resolved.labels,
          team: idInfo.team,
          lane: idInfo.lane,
          role: idInfo.role,
        };
        allowClassicRedirect = canRouteClassicSuccessor(targetInfo, cfg);
        if (!allowClassicRedirect) {
          redirectedTargetId = resolveFormerLeadSuccessor(targetInfo, cfg, resolved.successorAgentsById, resolved.allAgents);
        }
      }
      let result;
      let entry;
      let deadTarget = false;
      if (skipRetiredTarget) {
        result = { skipped: skipRetiredTarget.skipped, error: skipRetiredTarget.msg };
        entry = {
          ok: false,
          trigger,
          skipped: skipRetiredTarget.skipped,
          agentId: s.target?.agentId,
          message: skipRetiredTarget.msg,
          error: skipRetiredTarget.msg,
        };
        deadTarget = skipRetiredTarget.deadTarget;
      } else {
        try {
          result = await execute(s, trigger, { allowClassicRedirect, redirectedTargetId });
          entry = { ok: true, trigger, ...result };
        } catch (e) {
          if (trigger === "schedule" && e?.code === "OWNER_STOPPED") {
            const skipRes = {
              skipped: "owner-stopped",
              reason: "owner-stopped-successor",
              ...(e.redirectedTo ? { redirectedTo: e.redirectedTo } : {}),
            };
            const fresh = load();
            const cur = fresh.find((x) => x.id === id);
            if (cur) {
              const t = now();
              log(id, {
                ok: true,
                trigger,
                ...skipRes,
                agentId: cur.target?.agentId,
                message: `${trigger}: skipped: redirected successor ${e.redirectedTo ?? "?"} is owner-stopped`,
              });
              if (cur.status === "active") cur.nextRunAt = nextRunFor(cur.cadence, t);
              finishIfDone(cur, t);
              save(fresh);
            }
            return skipRes;
          }
          if (trigger === "schedule" && e?.code === "TARGET_LOOKUP_UNAVAILABLE") {
            const skipRes = {
              skipped: "target-lookup-unavailable",
              reason: "target-lookup-unavailable",
              ...(e.redirectedTo ? { redirectedTo: e.redirectedTo } : {}),
            };
            const fresh = load();
            const cur = fresh.find((x) => x.id === id);
            if (cur) {
              const t = now();
              log(id, {
                ok: true,
                trigger,
                ...skipRes,
                agentId: cur.target?.agentId,
                message: `${trigger}: skipped: target-lookup-unavailable (${e.redirectedTo ?? cur.target?.agentId ?? "?"})`,
              });
              if (cur.status === "active") cur.nextRunAt = nextRunFor(cur.cadence, t);
              finishIfDone(cur, t);
              save(fresh);
            }
            return skipRes;
          }
          result = { error: String(e?.message ?? e) };
          entry = { ok: false, trigger, message: `${trigger}: failed: ${result.error}`, error: result.error };
          if (isTransientError(e) || isOwnerStoppedAgent(resolved?.agent)) {
            deadTarget = false;
          } else if (DEAD_TARGET_ERROR_CODES.has(e?.code)) {
            deadTarget = true;
          } else if (redirectedTargetId && redirectedTargetId !== s.target?.agentId) {
            deadTarget = isDeadTargetState(resolved?.successorAgentsById?.get(redirectedTargetId));
          } else if (resolved?.agent) {
            // Unknown targets or lookups that failed / returned nothing never count toward dead-target pause.
            deadTarget = isDeadTargetState(resolved.agent);
          }
        }
      }
      const advance = cadence || pendingCadence.has(id);
      const fresh = load();
      const cur = fresh.find((x) => x.id === id);
      if (cur) { // deleted while running: no log file, no write
        log(id, entry);
        const t = now();
        cur.lastRunAt = t;
        if (entry.ok) {
          delete cur.lastError;
          delete cur.consecutiveDeadTargetFailures;
        } else {
          cur.lastError = entry.error;
        }
        if (advance) {
          cur.runCount = (cur.runCount ?? 0) + 1;
          cur.nextRunAt = cur.status === "active" ? nextRunFor(cur.cadence, t) : cur.nextRunAt;
          finishIfDone(cur, t, { lastFailed: !entry.ok });
          // Applies to all agent and self schedules with a confirmed dead target (not only former-lead handoff targets).
          if (!entry.ok && cur.target?.type !== "new-agent") {
            if (deadTarget) {
              const count = (Number(cur.consecutiveDeadTargetFailures) || 0) + 1;
              cur.consecutiveDeadTargetFailures = count;
              if (cur.status === "active" && count >= MAX_DEAD_TARGET_FAILURES) {
                cur.status = "paused";
                cur.nextRunAt = null;
                cur.pausedReason = `paused after ${count} consecutive dead-target failures: ${entry.error}`;
                log(id, {
                  ok: false,
                  trigger,
                  paused: true,
                  reason: "dead-target",
                  consecutiveFailures: count,
                  message: cur.pausedReason,
                });
              }
            } else {
              delete cur.consecutiveDeadTargetFailures;
            }
          }
        }
        save(fresh);
      }
      return result;
    } finally {
      running.delete(id);
      pendingCadence.delete(id);
    }
  }

  const store = {
    file,

    list: () => load().map(view),
    get: (id) => view(getRaw(load(), id)),

    create(req = {}) {
      const prompt = String(req.prompt ?? "").trim();
      if (!prompt) throw fail(400, "prompt is required");
      let cadence;
      let target;
      let maxRuns;
      let expiresAt;
      try {
        cadence = validateCadence(req.cadence);
        target = validateTarget(req.target);
        maxRuns = validateMaxRuns(req.maxRuns);
        expiresAt = validateExpiresAt(req.expiresAt);
      } catch (e) {
        throw fail(400, e.message);
      }
      const t = now();
      const list = load();
      const s = {
        id: `sch-${crypto.randomBytes(6).toString("hex")}`,
        ...(req.name ? { name: String(req.name) } : {}),
        prompt,
        cadence,
        target,
        status: "active",
        createdAt: new Date(t).toISOString(),
        nextRunAt: nextRunFor(cadence, t),
        lastRunAt: null,
        runCount: 0,
        ...(maxRuns ? { maxRuns } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };
      list.push(s);
      save(list);
      // The immediate run is the first counted run, so maxRuns: 1 means exactly one.
      if (req.runOnCreate) void fire(s.id, { trigger: "run-on-create", cadence: true }).catch(() => {});
      return view(s);
    },

    /** Idempotent: one daily new-agent entry (created paused) per Squad's audit lane, keyed by `seed`. Squads without an audit lane or an existing repo folder are skipped; user-deleted seeds stay deleted. Returns the created ids. */
    seedAuditSchedules(teams = [], rootDir = process.cwd()) {
      const created = [];
      const cfg = auditSpawnConfig(providerOptions);
      if (!cfg) return created;
      for (const team of Array.isArray(teams) ? teams : []) {
        const lane = findAuditLane(team);
        if (!lane) continue;
        const cwd = (team.paths ?? []).map((p) => resolveProjectPath(p, rootDir)).find(Boolean);
        if (!cwd) continue; // registry paths are folder names: skip until one resolves to a real folder
        const seed = `audit:${team.id}:${lane.id}`;
        if (load().some((s) => s.seed === seed) || loadDeletedSeeds().includes(seed)) continue;
        const v = store.create({ name: `Daily audit: ${team.name ?? team.id}`, prompt: AUDIT_PROMPT, cadence: AUDIT_CADENCE, target: { type: "new-agent", config: { ...cfg, cwd } } });
        const list = load();
        const raw = list.find((x) => x.id === v.id);
        // Audits are off by default (paid, daily): a new seed starts paused. The seed key makes this once-only, so a schedule the user resumes is never re-paused.
        Object.assign(raw, { seed, team: team.id, lane: lane.id, profile: "Implement", status: "paused", nextRunAt: null });
        save(list);
        created.push(v.id);
      }
      return created;
    },

    update(req = {}) {
      const list = load();
      const s = getRaw(list, req.id);
      try {
        if (req.name !== undefined) req.name ? (s.name = String(req.name)) : delete s.name;
        if (req.prompt !== undefined) {
          if (!String(req.prompt).trim()) throw new Error("prompt is required");
          s.prompt = String(req.prompt).trim();
        }
        if (req.cadence) {
          s.cadence = validateCadence(req.cadence);
          if (s.status === "active") s.nextRunAt = nextRunFor(s.cadence, now());
        }
        if (req.maxRuns !== undefined) {
          const n = validateMaxRuns(req.maxRuns);
          n === undefined ? delete s.maxRuns : (s.maxRuns = n);
        }
        if (req.expiresAt !== undefined) {
          const e = validateExpiresAt(req.expiresAt);
          e === undefined ? delete s.expiresAt : (s.expiresAt = e);
        }
      } catch (e) {
        throw fail(400, e.message);
      }
      if (req.maxRuns !== undefined || req.expiresAt !== undefined) {
        const t = now();
        if (s.status === "completed" || s.status === "failed") {
          const done = (s.expiresAt && Date.parse(s.expiresAt) <= t) || (s.maxRuns && s.runCount >= s.maxRuns);
          if (!done) { // limits were extended or cleared: back to work
            s.status = "active";
            s.nextRunAt = nextRunFor(s.cadence, t);
          }
        } else finishIfDone(s, t);
      }
      save(list);
      return view(s);
    },

    pause(id) {
      const list = load();
      const s = getRaw(list, id);
      if (s.status === "active") {
        s.status = "paused";
        s.nextRunAt = null;
        save(list);
      }
      return view(s);
    },

    resume(id) {
      const list = load();
      const s = getRaw(list, id);
      if (s.status === "paused") {
        s.status = "active";
        delete s.pausedReason;
        delete s.consecutiveDeadTargetFailures;
        s.nextRunAt = nextRunFor(s.cadence, now());
        save(list);
      }
      return view(s);
    },

    async runOnce(id) {
      getRaw(load(), id);
      const r = await fire(id, { trigger: "manual", cadence: false });
      return { schedule: view(getRaw(load(), id)), result: r };
    },

    delete(id) {
      const list = load();
      const gone = getRaw(list, id);
      const tomb = loadDeletedSeeds();
      if (gone.seed && !tomb.includes(gone.seed)) tomb.push(gone.seed);
      save(list.filter((s) => s.id !== id), tomb);
      try { fs.rmSync(path.join(logDir, `${id}.jsonl`), { force: true }); } catch {}
      return { ok: true };
    },

    logs(id, limit = 50) {
      getRaw(load(), id);
      try {
        const lines = fs.readFileSync(path.join(logDir, `${id}.jsonl`), "utf8").split("\n").filter(Boolean);
        return lines.slice(-Math.max(1, limit)).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },

    /** Heartbeat cleanup: drop every heartbeat (self target) aimed at `agentId`. Returns the ids removed. */
    deleteHeartbeat(agentId) {
      const list = load();
      const gone = list.filter((s) => s.target?.type === "self" && s.target.agentId === agentId);
      if (!gone.length) return [];
      save(list.filter((s) => !gone.includes(s)));
      for (const s of gone) try { fs.rmSync(path.join(logDir, `${s.id}.jsonl`), { force: true }); } catch {}
      return gone.map((s) => s.id);
    },

    /** Drop heartbeats whose agent is not in `liveIds` (sweep for agents that went away without cleanup). */
    pruneHeartbeats(liveIds) {
      const live = new Set(liveIds);
      const ids = [];
      for (const s of load()) if (s.target?.type === "self" && !live.has(s.target.agentId)) ids.push(...store.deleteHeartbeat(s.target.agentId));
      return ids;
    },

    /** Periodic sweep: drop heartbeats aimed at runner agents that are gone, archived or exited. Skipped when the live list can't be read. */
    async pruneDead(t = now()) {
      if (typeof backend?.listAgents !== "function" || t - lastPrune < pruneEveryMs) return [];
      if (!load().some((s) => s.target?.type === "self" && String(s.target.agentId).startsWith("rn-"))) return [];
      lastPrune = t;
      const agents = await backend.listAgents();
      if (!Array.isArray(agents)) return [];
      const live = new Set(agents.filter((a) => a.status !== "closed" && !a.archivedAt).map((a) => a.id));
      const gone = new Set();
      for (const s of load()) {
        const id = s.target?.type === "self" ? String(s.target.agentId) : "";
        if (id.startsWith("rn-") && !live.has(id)) gone.add(id);
      }
      return [...gone].flatMap((id) => store.deleteHeartbeat(id));
    },

    /** Restart recovery: recompute every active schedule's next run from now; missed runs are dropped, not replayed. */
    recover() {
      const list = load();
      const t = now();
      for (const s of list) {
        if (s.status !== "active") continue;
        s.nextRunAt = nextRunFor(s.cadence, t);
        finishIfDone(s, t);
      }
      if (list.length) save(list);
    },

    /** One pass of the single timer loop: fire what is due, at most once each. */
    async tick() {
      const t = now();
      const list = load();
      let dirty = false;
      const due = [];
      for (const s of list) {
        if (s.status !== "active") continue;
        if (s.expiresAt && Date.parse(s.expiresAt) <= t) {
          s.status = "completed";
          s.nextRunAt = null;
          dirty = true;
        } else if (s.nextRunAt != null && s.nextRunAt <= t) due.push(s.id);
      }
      if (dirty) save(list);
      await store.pruneDead(t).catch(() => {});
      await Promise.all(due.map((id) => fire(id, { trigger: "schedule", cadence: true }).catch(() => {})));
      return due;
    },

    start() {
      if (timer) return;
      try { store.recover(); } catch {}
      timer = setInterval(() => void store.tick().catch(() => {}), tickMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
  return store;
}

let shared;
/** Process-wide store on the real VS home, using the shared runner backend (lazy import keeps this module light). */
export async function sharedSchedules() {
  if (!shared) {
    const { sharedRunnerBackend } = await import("./backend/index.mjs");
    shared = createSchedulesStore({
      backend: sharedRunnerBackend(),
      resolveIdentity: async (cwd) => (await import("../server/hooks/agent-duties.ts")).resolveByCwd(cwd),
    });
  }
  return shared;
}

const PREFIX = "/__vibesquad/schedules";

/** /__vibesquad/schedules[/<id>[/<action>]] — owner gating for writes happens in vibesquad-api.mjs. */
export async function handleSchedulesApi(req, res, { readBody, sendJson, store }) {
  try {
    store ??= await sharedSchedules();
    const url = new URL(req.url, "http://x");
    const parts = url.pathname.slice(PREFIX.length).split("/").filter(Boolean);
    const id = parts[0];
    const action = parts[1];
    if (id && !ID_RE.test(id)) return sendJson(res, 400, { error: "bad schedule id" });
    if (!id && req.method === "GET") return sendJson(res, 200, { schedules: store.list() });
    if (!id && req.method === "POST") return sendJson(res, 201, { schedule: store.create(await readBody(req)) });
    if (id && !action && req.method === "GET") return sendJson(res, 200, { schedule: store.get(id) });
    if (id && !action && req.method === "DELETE") return sendJson(res, 200, store.delete(id));
    if (id && req.method === "POST") {
      if (action === "update") return sendJson(res, 200, { schedule: store.update({ ...(await readBody(req)), id }) });
      if (action === "pause") return sendJson(res, 200, { schedule: store.pause(id) });
      if (action === "resume") return sendJson(res, 200, { schedule: store.resume(id) });
      if (action === "run-once") return sendJson(res, 200, await store.runOnce(id));
    }
    if (id && action === "logs" && req.method === "GET") {
      return sendJson(res, 200, { logs: store.logs(id, Number(url.searchParams.get("limit")) || 50) });
    }
    return sendJson(res, 404, { error: "not found" });
  } catch (err) {
    return sendJson(res, err?.status >= 400 ? err.status : 500, { error: String(err?.message ?? err) });
  }
}
