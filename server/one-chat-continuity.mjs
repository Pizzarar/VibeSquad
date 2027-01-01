// One Chat continuation scheduler & wake coordinator.
// Keeps One Chat lanes moving across parallel jobs, queued independent/follow-on work,
// lead handoffs, and server/runner restarts without waiting for the owner — while strictly
// preserving holds, studio caps, spend caps, dependencies, promise auth, restart drains, and hard gates.
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import {
  asleepTeamIds,
  effectiveAgentRole,
  isDigestAgent,
  isHubLane,
  isLiveAgent,
  readTeamsConfig,
  resolveAgentIdentity,
} from "./identity.mjs";
import { BUSY, openLaneNeedsYou, readRestartDrainState } from "./idle-lane-kick.mjs";
import {
  CAPPED_HANDOFF_LABEL,
  findOpenWorkersForLead,
  laneChipsContext,
  resumePilotLead,
  safeSegment,
} from "./lead-handoff.mjs";
import { liveReplyLead } from "./owner-replies.mjs";
import { quietHoursRefusal } from "./quiet-hours.mjs";
import { ownerGone } from "./restart-records.mjs";
import { allocateSlots, studioConfigWithEnv } from "./studio-allocator.mjs";
import {
  isWorkWakeBlocked,
  projectPause,
  readSchedulerState,
  same,
} from "./studio-scheduler.mjs";
import { laneControllerOf, projectControllerOf } from "./teams-file.mjs";
import { mayWake } from "./wake-origin.mjs";

export const ONE_CHAT_CONTINUITY_TICK_MS = 15_000;
export const ONE_CHAT_CONTINUITY_BOOT_DELAY_MS = 2_000;
export const ONE_CHAT_REARM_BASE_MS = 5 * 60_000;
export const ONE_CHAT_REARM_MAX_MS = 30 * 60_000;
export const ONE_CHAT_MAX_WAKE_ATTEMPTS = 3;
export const ONE_CHAT_WORKER_IDLE_GRACE_MS = 2 * 60_000;

const ALLOCATE_PROMISE_RECHECK_MS = 60_000;
const BG_HELD_MAX_MS = 60 * 60_000;
const MAX_UNROUTED_TRACKED = 256;

const ACTIVE_COVERING_STATUSES = new Set([
  ...BUSY,
  "waiting",
  "compacting",
]);

const GRACE_ELIGIBLE_STATUSES = new Set([
  "idle",
  "blocked",
  "paused",
]);

const WORK_ID_RE = /\bwrk_[A-Za-z0-9_-]+\b/gi;
const PROPOSAL_RE = /\bproposal:[\w.-]+\b/gi;
const IDEA_RE = /\bidea-\d+\b/gi;

const keyOf = (teamId, laneId) => `${String(teamId).toLowerCase()}/${String(laneId).toLowerCase()}`;
const homeOf = (baseHome) => baseHome || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");

function isWakeableLead(agent) {
  if (!agent) return false;
  const st = String(agent.status ?? "").trim().toLowerCase();
  return st === "idle" || (st === "closed" && agent.resumable === true);
}

function depsSatisfied(work, state) {
  const deps = Array.isArray(work?.dependencies) ? work.dependencies : [];
  return !deps.some((id) => state?.work?.[id]?.state !== "done");
}

function normalizeStatus(worker) {
  const raw = String(worker?.status ?? "").trim().toLowerCase();
  return raw || "running";
}

function isLiveOpenWorker(worker) {
  if (!worker || !worker.id) return false;
  if (worker.archivedAt || worker.internal || ownerGone(worker)) return false;
  if (normalizeStatus(worker) === "closed") return false;
  return true;
}

function parseWorkerIdleSince(worker, nowMs) {
  for (const field of [worker?.idleSince, worker?.finishedAt, worker?.lastProgressAt]) {
    const ts = typeof field === "number" ? field : Date.parse(field ?? "");
    if (Number.isFinite(ts) && ts > 0 && ts <= nowMs) return ts;
  }
  return null;
}

function workerHasFinishedAttempt(worker, work) {
  const attempts = Array.isArray(work?.dispatch?.attempts) ? work.dispatch.attempts : [];
  if (!attempts.length) return false;
  const mine = attempts.filter((a) => a && a.agentId === worker.id);
  return mine.length > 0 && mine.every((a) => Boolean(a.outcome));
}

function isWorkerCoveringTagged(worker, boundWork, { nowMs, workerIdleSince, workerIdleGraceMs = ONE_CHAT_WORKER_IDLE_GRACE_MS } = {}) {
  if (!isLiveOpenWorker(worker)) return false;
  const st = normalizeStatus(worker);
  if (ACTIVE_COVERING_STATUSES.has(st)) return true;
  if (!GRACE_ELIGIBLE_STATUSES.has(st)) return false;
  if (workerHasFinishedAttempt(worker, boundWork)) return false;
  if (!Number.isFinite(nowMs)) return false;
  const graceMs = st === "idle" && worker.bgHeld === true ? BG_HELD_MAX_MS : workerIdleGraceMs;
  if (!(graceMs > 0)) return false;
  const since = workerIdleSince?.get(worker.id) ?? parseWorkerIdleSince(worker, nowMs);
  if (!Number.isFinite(since)) return false;
  return nowMs - since < graceMs;
}

function isWorkerCoveringUntagged(worker) {
  if (!isLiveOpenWorker(worker)) return false;
  return ACTIVE_COVERING_STATUSES.has(normalizeStatus(worker));
}

function workerExplicitWorkId(worker, activeItems) {
  const tagged = worker?.labels?.["vs.work-id"];
  if (typeof tagged === "string" && tagged.trim()) return tagged.trim();
  // Untagged worker: check open (un-finished) dispatch attempts only — never historical writerProvenance.
  for (const w of activeItems) {
    if (Array.isArray(w?.dispatch?.attempts) && w.dispatch.attempts.some((a) => !a.outcome && a.agentId === worker.id)) {
      return w.workId;
    }
  }
  return null;
}

/**
 * Pure helper: identify active runnable work items that have no live worker covering them.
 * - Tagged workers (`vs.work-id` or open dispatch attempt) cover ONLY their own work item while actively
 *   working (running, working, queued, initializing, starting, waiting, compacting) or during a bounded
 *   grace window after going idle (unless their dispatch attempt already recorded a finished outcome).
 *   They never hide a job forever once finished/idle, and never cover another work item via historical writerProvenance.
 * - Untagged workers in active statuses (running/working/waiting/compacting) conservatively cover at most
 *   one unmatched active item in the same lane (or any lane when lane is unset).
 */
export function findUnattendedActiveWork(activeItems, workers, opts = {}) {
  const list = Array.isArray(workers) ? workers : [];
  const activeById = new Map(activeItems.map((w) => [w.workId, w]));
  const coveredWorkIds = new Set();
  const matchedWorkerIds = new Set();

  for (const worker of list) {
    const boundId = workerExplicitWorkId(worker, activeItems);
    if (!boundId) continue;
    matchedWorkerIds.add(worker.id);
    if (isWorkerCoveringTagged(worker, activeById.get(boundId), opts)) {
      coveredWorkIds.add(boundId);
    }
  }

  const unmatchedActive = activeItems.filter((w) => !coveredWorkIds.has(w.workId));
  if (!unmatchedActive.length) return [];

  const untaggedCovering = list.filter(
    (worker) => !matchedWorkerIds.has(worker.id) && !worker?.labels?.["vs.work-id"] && isWorkerCoveringUntagged(worker),
  );
  if (!untaggedCovering.length) return unmatchedActive;

  // Match each untagged active worker to at most one unmatched active work item in its lane (or unscoped).
  const remaining = [...unmatchedActive];
  for (const worker of untaggedCovering) {
    if (!remaining.length) break;
    const wLane = String(worker?.labels?.lane || worker?.labels?.lead || "").trim().toLowerCase();
    const idx = remaining.findIndex((item) => {
      const iLane = String(item?.lane ?? "").trim().toLowerCase();
      return !wLane || !iLane || wLane === iLane;
    });
    if (idx >= 0) remaining.splice(idx, 1);
  }
  return remaining;
}

/**
 * Select the single live lead for a lane, skipping a capped lead whose live successor is already present
 * and preferring a live handoff successor / higher ord / newer createdAt when multiple leads exist.
 */
export function selectLiveLead(laneLeadAgents, allAgents) {
  const liveLeads = laneLeadAgents.filter((a) => a && isLiveAgent(a) && effectiveAgentRole(a) === "lead");
  if (!liveLeads.length) return null;
  const hasLiveSuccessor = (lead) =>
    allAgents.some(
      (a) =>
        a &&
        a.id !== lead.id &&
        !a.archivedAt &&
        a.labels?.["vs.handoff-from"] === lead.id &&
        effectiveAgentRole(a) === "lead",
    );
  const eligible = liveLeads.filter(
    (lead) => !(lead.labels?.[CAPPED_HANDOFF_LABEL] === "1" && hasLiveSuccessor(lead)),
  );
  if (!eligible.length) return null;
  if (eligible.length === 1) return eligible[0];
  const ids = new Set(liveLeads.map((a) => a.id));
  return [...eligible].sort((a, b) => {
    const aSucc = ids.has(a.labels?.["vs.handoff-from"]) ? 1 : 0;
    const bSucc = ids.has(b.labels?.["vs.handoff-from"]) ? 1 : 0;
    if (aSucc !== bSucc) return bSucc - aSucc;
    const aOrd = Number(a.labels?.ord) || 0;
    const bOrd = Number(b.labels?.ord) || 0;
    if (aOrd !== bOrd) return bOrd - aOrd;
    const aTs = Date.parse(a.createdAt ?? "") || 0;
    const bTs = Date.parse(b.createdAt ?? "") || 0;
    if (aTs !== bTs) return bTs - aTs;
    return String(a.id).localeCompare(String(b.id));
  })[0];
}

function continuationFingerprint(unattendedActive, queuedItems) {
  const activePart = [...unattendedActive]
    .sort((a, b) => String(a.workId).localeCompare(String(b.workId)))
    .map((w) => `${w.lane ?? ""}:${w.workId}:${w.checkpoints?.at(-1)?.id ?? "-"}:${w.updatedAt ?? "-"}`)
    .join(",");
  const queuedPart = [...queuedItems]
    .map((w) => `${w.lane ?? ""}:${String(w.workId)}`)
    .sort()
    .join(",");
  return `${activePart}|q:${queuedPart}`;
}

function formatContinuationPrompt(unattendedActive, queuedItems, chips, { leadLaneId, attempt = 1, maxAttempts = ONE_CHAT_MAX_WAKE_ATTEMPTS } = {}) {
  const activeSummary = unattendedActive
    .slice(0, 6)
    .map((w) => {
      const laneTag = w.lane && leadLaneId && !same(w.lane, leadLaneId) ? `[lane=${w.lane}] ` : "";
      const next = w.nextAction ? ` (${String(w.nextAction).replace(/\s+/g, " ").trim().slice(0, 100)})` : "";
      return `${laneTag}${w.workId}${next}`;
    })
    .join("; ");
  const queuedNote = queuedItems.length ? ` ${queuedItems.length} queued job(s) remain.` : "";
  const retryNote = attempt > 1 ? ` (re-arm ${attempt}/${maxAttempts} after idle with no progress)` : "";
  const header = `One Chat continuation${retryNote}: ${unattendedActive.length} runnable active work item(s) ready to advance without waiting for the owner: ${activeSummary}.${queuedNote} Dispatch or continue independent/follow-on work now; do not duplicate running workers; preserve holds, studio caps, and hard gates.`;
  return chips ? `${header}\n\n${chips}` : header;
}

function extractGateRefs(text) {
  const s = String(text ?? "");
  const workIds = [...s.matchAll(WORK_ID_RE)].map((m) => m[0].toLowerCase());
  const proposals = [...s.matchAll(PROPOSAL_RE)].map((m) => m[0].toLowerCase());
  const ideas = [...s.matchAll(IDEA_RE)].map((m) => m[0].toLowerCase());
  return { workIds, proposals, ideas, hasAny: workIds.length > 0 || proposals.length > 0 || ideas.length > 0 };
}

function workSearchText(w) {
  const ckpts = Array.isArray(w?.checkpoints)
    ? w.checkpoints.map((c) => `${c?.summary ?? ""} ${c?.nextAction ?? ""}`).join(" ")
    : "";
  return `${w?.workId ?? ""} ${w?.promiseRef ?? ""} ${w?.nextAction ?? ""} ${w?.directionRef ?? ""} ${w?.waveRef ?? ""} ${ckpts}`;
}

function workMatchesGateRefs(w, refs) {
  if (!refs || !refs.hasAny) return false;
  const wid = String(w?.workId ?? "").toLowerCase();
  if (wid && refs.workIds.includes(wid)) return true;
  const pref = String(w?.promiseRef ?? "").toLowerCase();
  if (pref && refs.proposals.includes(pref)) return true;
  if (refs.ideas.length) {
    const hay = workSearchText(w).toLowerCase();
    for (const idea of refs.ideas) {
      const re = new RegExp(`(?<![a-z0-9-])${idea.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9-])`, "i");
      if (re.test(hay)) return true;
    }
  }
  return false;
}

function isOneChatWorkEligible(w, team, reg) {
  if (!w || !team) return false;
  const laneDef = (team.lanes ?? []).find((l) => same(l.id, w.lane));
  if (laneDef) {
    return laneControllerOf(team.id, laneDef.id, { teams: reg }) === "one-chat";
  }
  // Ephemeral/unregistered work scope (no persistent lane conversion): eligible only under team-level One Chat.
  return projectControllerOf(team.id, { teams: reg }) === "one-chat";
}

function openWorkersForTarget(allAgents, lead, teamId, leadLaneId, workLanes, featureLeadLaneKeys) {
  const byId = new Map();
  for (const w of findOpenWorkersForLead(allAgents, lead, teamId, leadLaneId)) {
    byId.set(w.id, w);
  }
  const safeTeam = safeSegment(teamId).toLowerCase();
  const extraLanes = new Set([...workLanes].map((l) => safeSegment(l).toLowerCase()));
  extraLanes.delete(safeSegment(leadLaneId).toLowerCase());
  if (extraLanes.size) {
    for (const a of allAgents) {
      if (!a || a.id === lead.id || byId.has(a.id)) continue;
      if (a.archivedAt || a.internal || a.status === "closed") continue;
      if (isDigestAgent(a) || effectiveAgentRole(a) !== "worker") continue;
      const l = a.labels ?? {};
      const aTeam = safeSegment(l.team || "").toLowerCase();
      const aLane = safeSegment(l.lane || l.lead || "").toLowerCase();
      if (aTeam !== safeTeam || !extraLanes.has(aLane)) continue;
      if (featureLeadLaneKeys.has(keyOf(teamId, aLane))) continue;
      byId.set(a.id, a);
    }
  }
  return [...byId.values()];
}

function canAnyQueuedFit(queuedItems, state, env) {
  if (!queuedItems.length) return false;
  let config;
  try {
    config = studioConfigWithEnv(state.config, env);
  } catch {
    return true;
  }
  const active = Object.values(state.work ?? {}).filter((a) => a && a.state === "active");
  return queuedItems.some((w) => {
    if (w.state !== "queued" || w.superseded === true || !depsSatisfied(w, state)) return false;
    const peers = active.filter((a) => a.kind === w.kind);
    const poolLimit = config[`${w.kind}Slots`];
    if (Number.isFinite(poolLimit) && peers.length >= poolLimit) return false;
    if (w.kind === "deliver") {
      const projPeers = peers.filter((a) => same(a.project, w.project));
      if (Number.isFinite(config.maxDeliverPerProject) && projPeers.length >= config.maxDeliverPerProject) return false;
    }
    return true;
  });
}

function allocateStateSig(state, teamId, queuedItems) {
  const qPart = queuedItems
    .map((w) => `${w.workId}:${w.updatedAt ?? ""}:${w.promiseRef ?? ""}:${w.authRevision ?? ""}`)
    .sort()
    .join(",");
  const evCount = Array.isArray(state.events) ? state.events.length : 0;
  const proj = state.projects?.[String(teamId ?? "").toLowerCase()] ?? null;
  return `${evCount}|${state.updatedAt ?? ""}|${JSON.stringify(state.config ?? null)}|${JSON.stringify(state.spend ?? null)}|${JSON.stringify(proj)}|${qPart}`;
}

function workRecordsForChips(targetWork) {
  return targetWork
    .filter((w) => w && (w.state === "active" || w.state === "queued") && w.superseded !== true)
    .map(({ workId, lane, state, dependencies, promiseRef, authRevision, verificationSha, checkpoints, nextAction, lastPlayableRef, directionRef }) => ({
      workId,
      lane,
      state,
      ...(Array.isArray(dependencies) && dependencies.length ? { dependencies } : {}),
      promiseRef,
      authRevision,
      verificationSha,
      checkpointId: checkpoints?.at(-1)?.id ?? null,
      nextAction,
      lastPlayableRef,
      directionRef,
    }));
}

function buildTargets(allAgents, reg, state) {
  const byLane = new Map();
  for (const a of allAgents) {
    const id = resolveAgentIdentity(a, { teams: reg, cwd: a.cwd });
    if (id.isOrphan || !id.teamId || !id.laneId) continue;
    const k = keyOf(id.teamId, id.laneId);
    if (!byLane.has(k)) byLane.set(k, { teamId: id.teamId, laneId: id.laneId, agents: [] });
    byLane.get(k).agents.push({ a, role: effectiveAgentRole(a) });
  }

  // 1) Identify live One Chat feature leads per lane.
  const targets = new Map(); // laneKey -> { teamId, laneId, lead, laneAgents, work: [], workLanes: Set }
  for (const [k, lane] of byLane) {
    if (laneControllerOf(lane.teamId, lane.laneId, { teams: reg }) !== "one-chat") continue;
    const lead = selectLiveLead(lane.agents.map((x) => x.a), allAgents);
    if (!lead) continue;
    targets.set(k, {
      key: k,
      teamId: lane.teamId,
      laneId: lane.laneId,
      lead,
      laneAgents: lane.agents.map((x) => x.a),
      work: [],
      workLanes: new Set([lane.laneId]),
    });
  }

  // 2) Identify single project lead per team-level One Chat project (hub lead preferred, else sole One Chat lead).
  const projectLeadByTeam = new Map();
  for (const team of reg) {
    if (!team?.id || projectControllerOf(team.id, { teams: reg }) !== "one-chat") continue;
    const hubDef = (team.lanes ?? []).find((l) => isHubLane(team, l));
    if (hubDef) {
      const hubTarget = targets.get(keyOf(team.id, hubDef.id));
      if (hubTarget) {
        projectLeadByTeam.set(team.id.toLowerCase(), hubTarget);
        continue;
      }
    }
    const teamTargets = [...targets.values()].filter((t) => same(t.teamId, team.id));
    if (teamTargets.length === 1) {
      projectLeadByTeam.set(team.id.toLowerCase(), teamTargets[0]);
    }
  }

  // 3) Route eligible active/queued work to its feature lead, or to the single project lead preserving work.lane.
  const teamById = new Map(reg.filter((t) => t?.id).map((t) => [t.id.toLowerCase(), t]));
  const unrouted = new Map(); // laneKey -> { teamId, laneId, work: [] }
  const activeOneChatTeams = new Set();
  for (const w of Object.values(state?.work ?? {})) {
    if (!w || w.superseded === true || (w.state !== "active" && w.state !== "queued")) continue;
    const team = teamById.get(String(w.project ?? "").toLowerCase());
    if (!team || !isOneChatWorkEligible(w, team, reg)) continue;
    const directKey = keyOf(team.id, w.lane);
    activeOneChatTeams.add(team.id.toLowerCase());
    const owner = targets.get(directKey) ?? projectLeadByTeam.get(team.id.toLowerCase());
    if (!owner) {
      if (!unrouted.has(directKey)) unrouted.set(directKey, { teamId: team.id, laneId: w.lane, work: [] });
      unrouted.get(directKey).work.push(w);
      continue;
    }
    owner.work.push(w);
    owner.workLanes.add(w.lane);
  }

  return { targets, byLane, unrouted, activeOneChatTeams };
}

export function createOneChatContinuity({
  rootDir = process.cwd(),
  baseHome,
  now = () => Date.now(),
  env = process.env,
  listAgents,
  freshAgent = async () => null,
  send,
  readConfig = () => readTeamsConfig(rootDir) ?? { teams: [], folders: [] },
  asleepTeams,
  openNeedsYou,
  isDrained,
  allocate = (input, opts) => allocateSlots(input, opts),
  readState = (opts) => readSchedulerState(opts),
  log = ({ teamId, laneId, type = "metric", text }) =>
    appendVsLogEntry({ teamId, laneId, agent: "vibesquad-server", type, text }, { homeDir: homeOf(baseHome) }),
  onEscalate,
  rearmBaseMs = ONE_CHAT_REARM_BASE_MS,
  rearmMaxMs = ONE_CHAT_REARM_MAX_MS,
  maxWakeAttempts = ONE_CHAT_MAX_WAKE_ATTEMPTS,
  workerIdleGraceMs = ONE_CHAT_WORKER_IDLE_GRACE_MS,
  stateFile,
} = {}) {
  const resolvedStateFile = stateFile === undefined ? join(homeOf(baseHome), "runner", "one-chat-continuity.json") : stateFile;
  const notified = new Map(); // targetKey -> { leadId, fingerprint, firstAt, lastAt, attempts, escalatedAt }
  const workerIdleSince = new Map(); // workerId -> ms first seen non-active (or real activity ts)
  const unroutedLogged = new Map(); // laneKey -> { fingerprint, at }
  const restartRecordCache = new Map();
  const lastNoopAllocate = new Map(); // teamKey -> { sig, at }
  let savedJson = "";
  const startedAt = now();

  function serializeState() {
    return JSON.stringify({
      notified: Object.fromEntries(notified),
      workerIdleSince: Object.fromEntries(workerIdleSince),
    });
  }

  function restoreState() {
    if (!resolvedStateFile) return;
    try {
      const doc = JSON.parse(readFileSync(resolvedStateFile, "utf8"));
      const past = (x) => Number.isFinite(x) && x > 0;
      const clamp = (x) => Math.min(x, startedAt);
      for (const [k, rec] of Object.entries(doc?.notified ?? {})) {
        if (!rec || typeof rec.leadId !== "string" || typeof rec.fingerprint !== "string") continue;
        if (!past(rec.lastAt) || !Number.isInteger(rec.attempts) || rec.attempts < 1) continue;
        notified.set(k, {
          leadId: rec.leadId,
          fingerprint: rec.fingerprint,
          firstAt: past(rec.firstAt) ? clamp(rec.firstAt) : clamp(rec.lastAt),
          lastAt: clamp(rec.lastAt),
          attempts: rec.attempts,
          escalatedAt: past(rec.escalatedAt) ? clamp(rec.escalatedAt) : null,
        });
      }
      for (const [wid, ts] of Object.entries(doc?.workerIdleSince ?? {})) {
        if (typeof wid === "string" && wid && past(ts)) {
          workerIdleSince.set(wid, clamp(ts));
        }
      }
      savedJson = serializeState();
    } catch {}
  }

  function saveState() {
    if (!resolvedStateFile) return;
    const text = serializeState();
    if (text === savedJson) return;
    try {
      mkdirSync(dirname(resolvedStateFile), { recursive: true });
      writeFileAtomic(resolvedStateFile, text);
      savedJson = text;
    } catch {}
  }

  function syncWorkerIdleTracking(allAgents, nowMs) {
    if (!allAgents.length) return;
    const liveIds = new Set();
    for (const a of allAgents) {
      if (!a?.id) continue;
      liveIds.add(a.id);
      if (effectiveAgentRole(a) !== "worker") continue;
      const st = normalizeStatus(a);
      if (ACTIVE_COVERING_STATUSES.has(st)) {
        workerIdleSince.delete(a.id);
      } else if (GRACE_ELIGIBLE_STATUSES.has(st)) {
        if (!workerIdleSince.has(a.id)) {
          const parsed = parseWorkerIdleSince(a, nowMs);
          workerIdleSince.set(a.id, parsed ?? nowMs);
        }
      } else {
        workerIdleSince.delete(a.id);
      }
    }
    for (const wid of [...workerIdleSince.keys()]) {
      if (!liveIds.has(wid)) workerIdleSince.delete(wid);
    }
  }

  restoreState();

  const readDrain = (homeDir, nowMs) => {
    try {
      return readRestartDrainState(homeDir, nowMs, restartRecordCache);
    } catch {
      return null;
    }
  };

  const checkDrained = (leadId, teamId, homeDir, nowMs, cachedDrain) => {
    if (isDrained) return Boolean(isDrained(leadId, teamId));
    const drain = cachedDrain !== undefined ? cachedDrain : readDrain(homeDir, nowMs);
    return Boolean(drain?.isDrained(leadId, teamId));
  };

  async function evaluateHardGates({ teamId, leadLaneId, lead, laneAgents, openWorkers, targetWork, workLanes, byLane, nowMs }) {
    // 1) Lead or non-worker lane agent permission/attention gates are always target-wide.
    if ((lead.pendingPermissions?.length ?? 0) > 0 || lead.requiresAttention === true) {
      return { laneBlocked: true, blockedLanes: new Set(), blockedWorkIds: new Set(), scopedGatesByLane: new Map() };
    }
    for (const a of laneAgents) {
      if (a.id === lead.id || effectiveAgentRole(a) === "worker") continue;
      if ((a.pendingPermissions?.length ?? 0) > 0 || a.requiresAttention === true) {
        return { laneBlocked: true, blockedLanes: new Set(), blockedWorkIds: new Set(), scopedGatesByLane: new Map() };
      }
    }

    const trustedWorkIds = new Set(
      (Array.isArray(targetWork) ? targetWork : [])
        .map((w) => String(w?.workId ?? "").trim().toLowerCase())
        .filter(Boolean),
    );
    const blockedWorkIds = new Set();
    const blockedLanes = new Set();
    const scopedGatesByLane = new Map(); // lowercased laneId -> Array<GateRefs>
    const pushScoped = (lane, refs) => {
      const lk = String(lane).toLowerCase();
      if (!scopedGatesByLane.has(lk)) scopedGatesByLane.set(lk, []);
      scopedGatesByLane.get(lk).push(refs);
    };

    // 2) Worker permission/attention gates: trusted worker-specific work tag gates its own workId;
    //    untagged or stale-tagged worker blocks its lane (or target).
    for (const w of openWorkers) {
      if ((w.pendingPermissions?.length ?? 0) === 0 && w.requiresAttention !== true) continue;
      const wid = typeof w.labels?.["vs.work-id"] === "string" ? w.labels["vs.work-id"].trim().toLowerCase() : "";
      if (wid && trustedWorkIds.has(wid)) {
        blockedWorkIds.add(wid);
      } else {
        const wLane = String(w.labels?.lane || w.labels?.lead || "").trim().toLowerCase();
        if (!wLane || wLane === leadLaneId.toLowerCase()) {
          return { laneBlocked: true, blockedLanes, blockedWorkIds, scopedGatesByLane };
        }
        blockedLanes.add(wLane);
      }
    }

    // 3) Needs-you gates: custom override (if injected) or real scoped lane-log + agent-label inspection.
    if (openNeedsYou) {
      const res = await openNeedsYou(teamId, leadLaneId, laneAgents);
      if (res) return { laneBlocked: true, blockedLanes, blockedWorkIds, scopedGatesByLane };
      return { laneBlocked: false, blockedLanes, blockedWorkIds, scopedGatesByLane };
    }

    const lanesToCheck = new Set([leadLaneId, ...workLanes]);
    for (const checkLane of lanesToCheck) {
      const lk = String(checkLane).toLowerCase();
      const agentsForLane = byLane.get(keyOf(teamId, checkLane))?.agents?.map((x) => x.a) ?? (same(checkLane, leadLaneId) ? laneAgents : []);
      const { logEntries, labelEntries } = await openLaneNeedsYou({
        teamId,
        laneId: checkLane,
        baseHome,
        agents: agentsForLane,
        nowMs,
      });

      for (const entry of logEntries) {
        const refs = extractGateRefs(entry.text);
        if (!refs.hasAny) {
          if (same(checkLane, leadLaneId)) {
            return { laneBlocked: true, blockedLanes, blockedWorkIds, scopedGatesByLane };
          }
          blockedLanes.add(lk);
        } else {
          pushScoped(checkLane, refs);
        }
      }

      for (const label of labelEntries) {
        const refs = extractGateRefs(label.reason);
        const isWorker = String(label.role ?? "").trim().toLowerCase() === "worker";
        const labelWorkId = typeof label.workId === "string" ? label.workId.trim().toLowerCase() : "";
        // Stale lead/non-worker vs.work-id must never narrow a lane-wide owner question.
        const hasTrustedWorkerWorkTag = isWorker && Boolean(labelWorkId) && trustedWorkIds.has(labelWorkId);

        if (refs.hasAny) {
          pushScoped(checkLane, refs);
          if (hasTrustedWorkerWorkTag) {
            blockedWorkIds.add(labelWorkId);
          }
          continue;
        }
        if (hasTrustedWorkerWorkTag) {
          blockedWorkIds.add(labelWorkId);
          continue;
        }
        if (same(checkLane, leadLaneId)) {
          return { laneBlocked: true, blockedLanes, blockedWorkIds, scopedGatesByLane };
        }
        blockedLanes.add(lk);
      }
    }

    return { laneBlocked: false, blockedLanes, blockedWorkIds, scopedGatesByLane };
  }

  function filterUngatedWork(items, leadLaneId, gates) {
    if (gates.laneBlocked) return [];
    const leadKey = String(leadLaneId).toLowerCase();
    return items.filter((w) => {
      const wLaneKey = String(w.lane ?? "").toLowerCase();
      if (gates.blockedLanes.has(wLaneKey)) return false;
      if (gates.blockedWorkIds.has(String(w.workId ?? "").toLowerCase())) return false;
      const laneRefs = gates.scopedGatesByLane.get(wLaneKey) ?? [];
      const leadRefs = wLaneKey === leadKey ? [] : (gates.scopedGatesByLane.get(leadKey) ?? []);
      for (const refs of [...laneRefs, ...leadRefs]) {
        if (workMatchesGateRefs(w, refs)) return false;
      }
      return true;
    });
  }

  async function tick() {
    if (!mayWake()) return [];
    try {
      return await runTick();
    } finally {
      saveState();
    }
  }

  async function runTick() {
    const results = [];
    const t0 = now();
    const homeDir = homeOf(baseHome);
    const allAgents = ((await listAgents()) ?? []).filter((a) => a && isLiveAgent(a) && !isDigestAgent(a));
    const fullConfig = readConfig() ?? { teams: [], folders: [] };
    const reg = Array.isArray(fullConfig) ? fullConfig : (fullConfig.teams ?? []);
    const teamsCfg = Array.isArray(fullConfig) ? { teams: fullConfig, folders: [] } : fullConfig;
    const asleep = new Set(asleepTeams ? asleepTeams() : asleepTeamIds(teamsCfg));
    const storage = { homeDir, rootDir, teamsConfig: teamsCfg };

    let state;
    try {
      state = readState(storage) ?? { projects: {}, work: {} };
    } catch {
      return [];
    }

    const drain = isDrained ? undefined : readDrain(homeDir, t0);
    const { targets, byLane, unrouted, activeOneChatTeams } = buildTargets(allAgents, reg, state);

    syncWorkerIdleTracking(allAgents, t0);

    // Prune notified entries only when the roster is populated and the lane is no longer active in One Chat.
    // An empty boot roster (or transient missing lead while eligible One Chat work remains) must never wipe durable retry history.
    if (allAgents.length > 0) {
      for (const k of [...notified.keys()]) {
        if (targets.has(k)) continue;
        const [tKey, lKey] = k.split("/");
        const team = reg.find((t) => t?.id && t.id.toLowerCase() === tKey);
        const stillOneChat = Boolean(team && laneControllerOf(team.id, lKey, { teams: reg }) === "one-chat");
        if (!stillOneChat || !activeOneChatTeams.has(tKey)) notified.delete(k);
      }
    }

    // Bounded unrouted metric: emit at most once per unchanged unrouted state (rate-limited on churn).
    for (const uk of [...unroutedLogged.keys()]) {
      if (!unrouted.has(uk)) unroutedLogged.delete(uk);
    }
    for (const [uk, entry] of unrouted) {
      if (asleep.has(entry.teamId.toLowerCase())) continue;
      if (quietHoursRefusal({ squad: entry.teamId, nowMs: t0, env, processEnv: env, file: baseHome ? join(baseHome, "settings.json") : undefined })) {
        continue;
      }
      if (projectPause(state, teamsCfg, entry.teamId).paused) continue;
      const unblocked = entry.work.filter((w) => !isWorkWakeBlocked(w, { ...storage, state }));
      if (!unblocked.length) {
        unroutedLogged.delete(uk);
        continue;
      }
      const fp = [...unblocked]
        .map((w) => `${w.workId}:${w.state}`)
        .sort()
        .join(",");
      const prevUnrouted = unroutedLogged.get(uk);
      if (prevUnrouted && (prevUnrouted.fingerprint === fp || t0 - prevUnrouted.at < rearmBaseMs)) continue;
      if (unroutedLogged.size >= MAX_UNROUTED_TRACKED && !unroutedLogged.has(uk)) {
        const oldestKey = unroutedLogged.keys().next().value;
        if (oldestKey !== undefined) unroutedLogged.delete(oldestKey);
      }
      unroutedLogged.set(uk, { fingerprint: fp, at: t0 });
      const activeIds = unblocked.filter((w) => w.state === "active").map((w) => w.workId).sort();
      const queuedCount = unblocked.filter((w) => w.state === "queued").length;
      const shownActive = activeIds.slice(0, 6).join(",");
      const moreActive = activeIds.length > 6 ? `(+${activeIds.length - 6})` : "";
      try {
        await log({
          teamId: entry.teamId,
          laneId: entry.laneId,
          type: "metric",
          text: `one-chat-unrouted lane=${entry.laneId} active=${shownActive || "-"}${moreActive} queued=${queuedCount} (no live One Chat lead)`,
        });
      } catch {}
    }

    for (const [k, target] of targets) {
      const { teamId, laneId, lead, laneAgents } = target;
      if (!isWakeableLead(lead)) continue;
      if (asleep.has(teamId.toLowerCase())) {
        notified.delete(k);
        continue;
      }
      if (quietHoursRefusal({ squad: teamId, nowMs: t0, env, processEnv: env, file: baseHome ? join(baseHome, "settings.json") : undefined })) {
        continue;
      }
      // M1: Real restart-drain exclusion before boot recovery and before wake.
      if (checkDrained(lead.id, teamId, homeDir, t0, drain)) continue;

      if (projectPause(state, teamsCfg, teamId).paused || isWorkWakeBlocked({ project: teamId, lane: laneId }, { ...storage, state })) {
        notified.delete(k);
        continue;
      }

      // 1) Restart pending owner-reply recovery (lead-handoff.resumePilotLead).
      const initialOpenWorkers = openWorkersForTarget(allAgents, lead, teamId, laneId, target.workLanes, targets);
      const initialGates = await evaluateHardGates({
        teamId,
        leadLaneId: laneId,
        lead,
        laneAgents,
        openWorkers: initialOpenWorkers,
        targetWork: target.work,
        workLanes: target.workLanes,
        byLane,
        nowMs: t0,
      });
      if (initialGates.laneBlocked) continue;

      try {
        const resumed = await resumePilotLead(
          lead,
          allAgents,
          async (id) => {
            if (checkDrained(id, teamId, homeDir, now())) return null;
            return (await freshAgent(id)) ?? lead;
          },
          (msg, sendOpts) => send(lead.id, msg, { ...sendOpts, serverPing: true }),
          { rootDir, baseHome },
        );
        if (resumed?.ok) {
          results.push({ teamId, laneId, leadId: lead.id, action: "restart-reply" });
          continue;
        }
      } catch (err) {
        console.warn(`[vibesquad] one-chat-continuity: resumePilotLead failed for ${teamId}/${laneId}: ${err?.message ?? err}`);
      }

      // 2) Promote eligible queued work through studio-allocator ONLY when a queued item can actually fit
      //    (avoiding 15s disk rewrite churn when queued work stays capped or denied).
      const queuedCandidates = target.work.filter((w) => w.state === "queued" && w.superseded !== true && depsSatisfied(w, state));
      if (canAnyQueuedFit(queuedCandidates, state, env)) {
        const teamKey = teamId.toLowerCase();
        const sigBefore = allocateStateSig(state, teamId, queuedCandidates);
        const prevNoop = lastNoopAllocate.get(teamKey);
        const hasPromiseRef = queuedCandidates.some((w) => Boolean(w.promiseRef));
        const skipNoop = prevNoop && prevNoop.sig === sigBefore && (!hasPromiseRef || t0 - prevNoop.at < ALLOCATE_PROMISE_RECHECK_MS);
        if (!skipNoop) {
          try {
            await allocate({}, storage);
            state = readState(storage) ?? state;
            const refreshedTargets = buildTargets(allAgents, reg, state);
            const updatedTarget = refreshedTargets.targets.get(k);
            if (updatedTarget) {
              target.work = updatedTarget.work;
              target.workLanes = updatedTarget.workLanes;
            }
            const nextQueued = target.work.filter((w) => w.state === "queued" && w.superseded !== true && depsSatisfied(w, state));
            const sigAfter = allocateStateSig(state, teamId, nextQueued);
            if (sigAfter === sigBefore) {
              lastNoopAllocate.set(teamKey, { sig: sigBefore, at: t0 });
            } else {
              lastNoopAllocate.delete(teamKey);
            }
          } catch (err) {
            console.warn(`[vibesquad] one-chat-continuity: allocateSlots failed for ${teamId}/${laneId}: ${err?.message ?? err}`);
          }
        }
      }

      const activeItems = target.work.filter(
        (w) =>
          w.state === "active" &&
          w.superseded !== true &&
          depsSatisfied(w, state) &&
          !isWorkWakeBlocked(w, { ...storage, state }),
      );
      const queuedItems = target.work.filter((w) => w.state === "queued" && w.superseded !== true);

      if (!activeItems.length) {
        notified.delete(k);
        continue;
      }

      const openWorkers = openWorkersForTarget(allAgents, lead, teamId, laneId, target.workLanes, targets);
      const gates = await evaluateHardGates({
        teamId,
        leadLaneId: laneId,
        lead,
        laneAgents,
        openWorkers,
        targetWork: target.work,
        workLanes: target.workLanes,
        byLane,
        nowMs: t0,
      });
      if (gates.laneBlocked) continue;

      const runnableActive = filterUngatedWork(activeItems, laneId, gates);
      const unattendedActive = findUnattendedActiveWork(runnableActive, openWorkers, {
        nowMs: t0,
        workerIdleSince,
        workerIdleGraceMs,
      });

      if (!unattendedActive.length) {
        notified.delete(k);
        continue;
      }

      const fingerprint = continuationFingerprint(unattendedActive, queuedItems);
      const prev = notified.get(k);
      let nextAttempt = 1;
      let shouldEscalate = false;
      if (prev && prev.leadId === lead.id && prev.fingerprint === fingerprint) {
        if (t0 < prev.lastAt) prev.lastAt = t0;
        if (prev.escalatedAt != null) continue;
        const delayMs = Math.min(rearmBaseMs * (2 ** Math.max(0, prev.attempts - 1)), rearmMaxMs);
        if (t0 - prev.lastAt < delayMs) continue;
        if (prev.attempts >= maxWakeAttempts) {
          shouldEscalate = true;
        } else {
          nextAttempt = prev.attempts + 1;
        }
      }

      // 3) Final race re-check right before sending/escalating: re-read roster, lead, config, state, drain, and hard gates.
      const tNow = now();
      let freshRoster;
      try {
        freshRoster = ((await listAgents()) ?? []).filter((a) => a && isLiveAgent(a) && !isDigestAgent(a));
      } catch (err) {
        console.warn(`[vibesquad] one-chat-continuity: listAgents re-check failed for ${teamId}/${laneId}: ${err?.message ?? err}`);
        continue;
      }
      const freshFromRoster = freshRoster.find((a) => a.id === lead.id) ?? null;
      let freshFetched = null;
      try {
        freshFetched = await freshAgent(lead.id);
      } catch (err) {
        console.warn(`[vibesquad] one-chat-continuity: freshAgent failed for ${teamId}/${laneId} (${lead.id}): ${err?.message ?? err}`);
      }
      const fresh = freshFetched ?? freshFromRoster ?? lead;
      const freshAllAgents = freshRoster.map((a) => (a.id === fresh.id ? fresh : a));
      syncWorkerIdleTracking(freshAllAgents, tNow);
      const freshFullConfig = readConfig() ?? { teams: [], folders: [] };
      const freshReg = Array.isArray(freshFullConfig) ? freshFullConfig : (freshFullConfig.teams ?? []);
      const freshTeamsCfg = Array.isArray(freshFullConfig) ? { teams: freshFullConfig, folders: [] } : freshFullConfig;

      if (
        laneControllerOf(teamId, laneId, { teams: freshReg }) !== "one-chat" ||
        !liveReplyLead(fresh, { teamId, laneId }, freshReg) ||
        !isWakeableLead(fresh) ||
        (fresh.pendingPermissions?.length ?? 0) > 0 ||
        fresh.requiresAttention === true ||
        checkDrained(fresh.id, teamId, homeDir, tNow)
      ) {
        continue;
      }

      let freshState;
      try {
        freshState = readState({ ...storage, teamsConfig: freshTeamsCfg }) ?? state;
      } catch {
        continue;
      }
      if (
        projectPause(freshState, freshTeamsCfg, teamId).paused ||
        isWorkWakeBlocked({ project: teamId, lane: laneId }, { ...storage, teamsConfig: freshTeamsCfg, state: freshState })
      ) {
        notified.delete(k);
        continue;
      }

      const freshBuilt = buildTargets(freshAllAgents, freshReg, freshState);
      const freshTarget = freshBuilt.targets.get(k);
      if (!freshTarget || freshTarget.lead.id !== fresh.id) continue;

      const freshActive = freshTarget.work.filter(
        (w) =>
          w.state === "active" &&
          w.superseded !== true &&
          depsSatisfied(w, freshState) &&
          !isWorkWakeBlocked(w, { ...storage, teamsConfig: freshTeamsCfg, state: freshState }),
      );
      const freshQueued = freshTarget.work.filter((w) => w.state === "queued" && w.superseded !== true);
      const freshOpenWorkers = openWorkersForTarget(freshAllAgents, fresh, teamId, laneId, freshTarget.workLanes, freshBuilt.targets);
      const freshGates = await evaluateHardGates({
        teamId,
        leadLaneId: laneId,
        lead: fresh,
        laneAgents: freshTarget.laneAgents,
        openWorkers: freshOpenWorkers,
        targetWork: freshTarget.work,
        workLanes: freshTarget.workLanes,
        byLane: freshBuilt.byLane,
        nowMs: tNow,
      });
      if (freshGates.laneBlocked) continue;

      const freshRunnableActive = filterUngatedWork(freshActive, laneId, freshGates);
      const freshUnattended = findUnattendedActiveWork(freshRunnableActive, freshOpenWorkers, {
        nowMs: tNow,
        workerIdleSince,
        workerIdleGraceMs,
      });
      if (!freshUnattended.length) {
        notified.delete(k);
        continue;
      }

      const freshFingerprint = continuationFingerprint(freshUnattended, freshQueued);
      if (shouldEscalate && freshFingerprint === fingerprint) {
        const workList = freshUnattended.map((w) => (same(w.lane, laneId) ? w.workId : `${w.lane}:${w.workId}`)).join(",");
        const escText = `one-chat-stalled lead=${fresh.id} attempts=${prev.attempts} work=${workList} (no progress after bounded re-arms; manual check needed)`;
        notified.set(k, {
          leadId: fresh.id,
          fingerprint: freshFingerprint,
          firstAt: prev.firstAt,
          lastAt: tNow,
          attempts: prev.attempts,
          escalatedAt: tNow,
        });
        try {
          await log({ teamId, laneId, type: "blocker", text: escText });
        } catch {}
        try {
          await onEscalate?.({ teamId, laneId, leadId: fresh.id, attempts: prev.attempts, workIds: freshUnattended.map((w) => w.workId), text: escText });
        } catch {}
        results.push({
          teamId,
          laneId,
          leadId: fresh.id,
          action: "escalate",
          attempts: prev.attempts,
          workIds: freshUnattended.map((w) => w.workId),
          queuedIds: freshQueued.map((w) => w.workId),
        });
        continue;
      }

      const chips = laneChipsContext({
        teamId,
        laneId,
        lead: fresh,
        baseHome,
        work: workRecordsForChips(freshTarget.work),
        openWorkers: freshOpenWorkers,
      });
      const message = formatContinuationPrompt(freshUnattended, freshQueued, chips, {
        leadLaneId: laneId,
        attempt: nextAttempt,
        maxAttempts: maxWakeAttempts,
      });
      let delivery;
      try {
        delivery = await send(fresh.id, message, { serverPing: true });
      } catch (err) {
        console.warn(`[vibesquad] one-chat-continuity: send failed for ${teamId}/${laneId} (${fresh.id}): ${err?.message ?? err}`);
        continue;
      }
      if (delivery?.delivered === false) continue;

      const isRearm = nextAttempt > 1 && prev && prev.leadId === fresh.id && prev.fingerprint === freshFingerprint;
      notified.set(k, {
        leadId: fresh.id,
        fingerprint: freshFingerprint,
        firstAt: isRearm ? prev.firstAt : tNow,
        lastAt: tNow,
        attempts: isRearm ? nextAttempt : 1,
        escalatedAt: null,
      });
      try {
        await log({
          teamId,
          laneId,
          type: "metric",
          text: `one-chat-${isRearm ? "rearm" : "continue"} lead=${fresh.id} attempt=${isRearm ? nextAttempt : 1} active=${freshUnattended.map((w) => w.workId).join(",")} queued=${freshQueued.length}`,
        });
      } catch {}
      results.push({
        teamId,
        laneId,
        leadId: fresh.id,
        action: isRearm ? "rearm" : "continue",
        attempt: isRearm ? nextAttempt : 1,
        workIds: freshUnattended.map((w) => w.workId),
        queuedIds: freshQueued.map((w) => w.workId),
      });
    }

    return results;
  }

  return { tick };
}

/** Server wiring: boot recovery + periodic tick against the runner's roster. Returns { stop, tick }. */
export function startOneChatContinuity({
  runner,
  rootDir,
  baseHome,
  tickMs = ONE_CHAT_CONTINUITY_TICK_MS,
  bootDelayMs = ONE_CHAT_CONTINUITY_BOOT_DELAY_MS,
  ...rest
} = {}) {
  const loop = createOneChatContinuity({
    rootDir,
    baseHome,
    listAgents: () => runner.listAgents(),
    freshAgent: async (id) => (await runner.fetchAgent(id).catch(() => null))?.agent ?? null,
    send: (id, text, opts) => runner.sendAgentPrompt(id, text, opts),
    ...rest,
  });
  let running = false;
  let stopped = false;
  const runOnce = () => {
    if (stopped || running) return;
    running = true;
    loop
      .tick()
      .catch((e) => console.warn(`[vibesquad] one-chat-continuity: ${e?.message ?? e}`))
      .finally(() => {
        running = false;
      });
  };
  const bootTimer = setTimeout(runOnce, bootDelayMs);
  bootTimer.unref?.();
  const interval = setInterval(runOnce, tickMs);
  interval.unref?.();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(bootTimer);
      clearInterval(interval);
    },
    tick: loop.tick,
  };
}
