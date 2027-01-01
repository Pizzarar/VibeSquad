// One Chat continuation scheduler & wake coordinator.
// Keeps One Chat lanes moving across parallel jobs, queued independent/follow-on work,
// lead handoffs, and server/runner restarts without waiting for the owner — while strictly
// preserving holds, studio caps, spend caps, dependencies, promise auth, restart drains, and hard gates.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { broadcastWebPush, readPushSubscriptions } from "./push.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import {
  asleepTeamIds,
  effectiveAgentRole,
  isDigestAgent,
  isHubLane,
  isLiveAgent,
  isRemovedLane,
  readTeamsConfig,
  resolveAgentIdentity,
} from "./identity.mjs";
import { BUSY, openLaneNeedsYou, readRestartDrainState } from "./idle-lane-kick.mjs";
import {
  CAPPED_HANDOFF_LABEL,
  findOpenWorkersForLead,
  hasCappedRetryIntent,
  laneChipsContext,
  leadProviderCapped,
  resumePilotLead,
  safeSegment,
} from "./lead-handoff.mjs";
import { liveQuotaUsage } from "./limits-read.mjs";
import { liveReplyLead, readReplyReceipt, withReplyLane } from "./owner-replies.mjs";
import { resolveCappedProvidersPath, spawnFamily } from "./provider-failover.mjs";
import { quietHoursRefusal } from "./quiet-hours.mjs";
import { ownerGone } from "./restart-records.mjs";
import { allocateSlots, studioConfigWithEnv } from "./studio-allocator.mjs";
import {
  isOneChatWorkScope,
  isWorkWakeBlocked,
  projectPause,
  readSchedulerState,
  same,
} from "./studio-scheduler.mjs";
import { laneControllerOf, projectControllerOf } from "./teams-file.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { mayWake } from "./wake-origin.mjs";

export const ONE_CHAT_CONTINUITY_TICK_MS = 15_000;
export const ONE_CHAT_CONTINUITY_BOOT_DELAY_MS = 2_000;
export const ONE_CHAT_REARM_BASE_MS = 5 * 60_000;
export const ONE_CHAT_REARM_MAX_MS = 30 * 60_000;
export const ONE_CHAT_MAX_WAKE_ATTEMPTS = 3;
export const ONE_CHAT_MAX_SEND_FAILURES = 5;
export const ONE_CHAT_WORKER_IDLE_GRACE_MS = 2 * 60_000;
export const ONE_CHAT_SEND_FAIL_BASE_MS = 60_000;
export const ONE_CHAT_SEND_FAIL_MAX_MS = 30 * 60_000;

const ALLOCATE_PROMISE_RECHECK_MS = 60_000;
const BG_HELD_MAX_MS = 60 * 60_000;
const MAX_UNROUTED_TRACKED = 256;
const OVERLORD_TEAM = "vibesquad";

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
const workKeyOf = (teamId, workId) => `${String(teamId).toLowerCase()}::${String(workId)}`;
const homeOf = (baseHome) => baseHome || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");

export { OWNER_STOPPED_LABEL };

function agentLabel(agent, key) {
  return String(agent?.labels?.[key] ?? agent?.config?.labels?.[key] ?? "").trim();
}

export function isOwnerStopped(agent) {
  return Boolean(agentLabel(agent, OWNER_STOPPED_LABEL));
}

function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function isCappedLead(agent, { capOpts, profilesPath, capLookup = leadProviderCapped } = {}) {
  if (!agent) return false;
  if (hasCappedRetryIntent(agent.labels) || hasCappedRetryIntent(agent.config?.labels)) {
    return true;
  }
  const provider = trimmedString(agent.provider) || trimmedString(agent.config?.provider);
  const model = trimmedString(agent.model) || trimmedString(agent.config?.model);
  if (!provider || !model) return true;
  try {
    if (!spawnFamily(provider, model)) return true;
    const res = capLookup({ provider, model }, capOpts, profilesPath);
    if (!res || typeof res.capped !== "boolean") return true;
    return res.capped;
  } catch {
    return true;
  }
}

function isWakeableLead(agent, { isCapped } = {}) {
  if (!agent) return false;
  if (isOwnerStopped(agent)) return false;
  if (hasCappedRetryIntent(agent.labels) || hasCappedRetryIntent(agent.config?.labels)) return false;
  if (isCapped?.(agent)) return false;
  const st = String(agent.status ?? "").trim().toLowerCase();
  return st === "idle" || (st === "closed" && agent.resumable === true);
}

function isDeliverableRecipient(agent) {
  if (!agent || !agent.id) return false;
  if (!isLiveAgent(agent) || ownerGone(agent) || isOwnerStopped(agent)) return false;
  const st = String(agent.status ?? "").trim().toLowerCase();
  if (st === "closed" && agent.resumable !== true) return false;
  return true;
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

function inspectLiveLeads(laneLeadAgents, allAgents = laneLeadAgents) {
  const seen = new Set();
  const liveLeads = [];
  for (const a of Array.isArray(laneLeadAgents) ? laneLeadAgents : []) {
    if (!a || !a.id || seen.has(a.id)) continue;
    if (!isLiveAgent(a) || effectiveAgentRole(a) !== "lead") continue;
    seen.add(a.id);
    liveLeads.push(a);
  }
  if (!liveLeads.length) return { lead: null, ambiguous: false, liveLeadIds: [] };
  const pool = Array.isArray(allAgents) ? allAgents : liveLeads;
  const hasLiveSuccessor = (lead) =>
    pool.some(
      (a) =>
        a &&
        a.id !== lead.id &&
        isLiveAgent(a) &&
        agentLabel(a, "vs.handoff-from") === lead.id &&
        effectiveAgentRole(a) === "lead",
    );
  const eligible = liveLeads.filter(
    (lead) => !(agentLabel(lead, CAPPED_HANDOFF_LABEL) === "1" && hasLiveSuccessor(lead)),
  );
  if (eligible.length !== 1) {
    return {
      lead: null,
      ambiguous: eligible.length > 1,
      liveLeadIds: eligible.map((a) => a.id),
    };
  }
  return { lead: eligible[0], ambiguous: false, liveLeadIds: [eligible[0].id] };
}

/**
 * Select the single unambiguous live lead for a lane, skipping a capped lead whose live successor is
 * already present. Fails closed (returns null) when zero or multiple eligible live leads remain.
 */
export function selectLiveLead(laneLeadAgents, allAgents = laneLeadAgents) {
  return inspectLiveLeads(laneLeadAgents, allAgents).lead;
}

function normProgressField(val) {
  if (val == null || val === "") return "";
  return String(val).replace(/\s+/g, " ").trim();
}

function restartReplyFingerprint(lead, receipt, target) {
  if (!lead?.id || !target?.block) return null;
  const blockHash = createHash("sha256").update(target.block).digest("hex").slice(0, 16);
  const status = String(lead.status ?? "").trim().toLowerCase();
  return JSON.stringify([
    lead.id,
    status,
    receipt?.gen ?? "",
    blockHash,
    receipt?.reply?.seq ?? null,
    target.adopted ?? "",
    target.ack ?? null,
  ]);
}

// Durable substantive progress fingerprint for per-work wake budgeting.
// Intentionally excludes free-text prose (`nextAction`, checkpoint `summary`) and
// timestamp/count metadata so a stalled lead rewording notes every tick cannot reset its wake budget.
function workProgressFingerprint(w) {
  const lastAttempt = Array.isArray(w?.dispatch?.attempts) && w.dispatch.attempts.length
    ? w.dispatch.attempts.at(-1)
    : null;
  const writerShas = Array.isArray(w?.writerProvenance)
    ? w.writerProvenance.map((p) => normProgressField(p?.sha)).filter(Boolean)
    : [];
  return JSON.stringify([
    normProgressField(w?.lane),
    normProgressField(w?.state),
    normProgressField(w?.verificationSha),
    normProgressField(w?.lastPlayableRef),
    normProgressField(w?.directionRef),
    normProgressField(w?.promiseRef),
    normProgressField(w?.authRevision),
    normProgressField(w?.bindEpoch),
    normProgressField(w?.targetSha),
    normProgressField(w?.publish?.state),
    normProgressField(w?.publish?.sha),
    normProgressField(w?.publish?.finishedAt),
    normProgressField(lastAttempt?.id),
    normProgressField(lastAttempt?.outcome),
    normProgressField(lastAttempt?.tip),
    normProgressField(w?.dispatchReset?.attempt),
    writerShas.at(-1) ?? "",
    normProgressField(w?.resumedAt),
  ]);
}

function isProjectOnlyOneChatScope(teamId, laneId, reg) {
  return (
    laneControllerOf(teamId, laneId, { teams: reg }) !== "one-chat" &&
    isOneChatWorkScope(teamId, laneId, { teams: reg })
  );
}

function isEligibleOneChatTargetScope(teamId, laneId, reg) {
  if (!isOneChatWorkScope(teamId, laneId, { teams: reg })) return false;
  if (projectControllerOf(teamId, { teams: reg }) !== "one-chat") return true;
  const team = reg.find((t) => t?.id && same(t.id, teamId));
  if (!team) return false;
  const lanes = Array.isArray(team.lanes) ? team.lanes : [];
  if (lanes.length === 0) return same(laneId, team.id);
  const laneDef = lanes.find((l) => l?.id && same(l.id, laneId));
  if (!laneDef || isRemovedLane(laneDef)) return false;
  return isHubLane(team, laneDef);
}

function isLiveContinuityLead(agent, { teamId, laneId }, reg) {
  if (!isEligibleOneChatTargetScope(teamId, laneId, reg)) return false;
  if (laneControllerOf(teamId, laneId, { teams: reg }) === "one-chat") {
    return liveReplyLead(agent, { teamId, laneId }, reg);
  }
  if (!agent || !isLiveAgent(agent) || effectiveAgentRole(agent) !== "lead") return false;
  const id = resolveAgentIdentity(agent, { teams: reg, cwd: agent.cwd });
  return !id.isOrphan && !id.teamMismatch && same(id.teamId, teamId) && same(id.laneId, laneId);
}

async function resumeProjectOnlyLead({
  lead,
  teamId,
  laneId,
  targetWork,
  openWorkers,
  refresh,
  sendPrompt,
  readFreshReg,
  baseHome,
}) {
  if (effectiveAgentRole(lead) !== "lead") return;
  const scope = { teamId, laneId, baseHome };
  return withReplyLane(scope, async (lane) => {
    const fresh = await refresh(lead.id);
    const freshReg = readFreshReg();
    if (fresh?.id !== lead.id || !isLiveContinuityLead(fresh, { teamId, laneId }, freshReg)) return;
    if (isOwnerStopped(fresh)) return;
    if (!lane.targetFor(lead.id).block) return;
    const chips = laneChipsContext({
      teamId,
      laneId,
      lead: fresh,
      baseHome,
      work: workRecordsForChips(targetWork),
      openWorkers,
    });
    if (!chips) return;
    return lane.deliver({
      kind: "restart",
      agent: fresh,
      chips,
      send: sendPrompt,
      text: "Runtime restarted. Review the restored context without duplicating running work.\n",
    });
  });
}

function findHubLead(allAgents, teamId, reg) {
  const team = reg.find((t) => t?.id && same(t.id, teamId));
  if (!team) return { hubLaneId: null, hubLead: null, ambiguous: false, liveLeadIds: [] };
  const hubDef = (team.lanes ?? []).find((l) => !isRemovedLane(l) && isHubLane(team, l));
  const hubLaneId = hubDef?.id ?? (isProjectOnlyOneChatScope(team.id, team.id, reg) ? team.id : null);
  if (!hubLaneId) return { hubLaneId: null, hubLead: null, ambiguous: false, liveLeadIds: [] };
  const hubLaneLeads = [];
  for (const a of allAgents) {
    if (!a || effectiveAgentRole(a) !== "lead") continue;
    const id = resolveAgentIdentity(a, { teams: reg, cwd: a.cwd });
    if (id.isOrphan || !same(id.teamId, team.id) || !same(id.laneId, hubLaneId)) continue;
    hubLaneLeads.push(a);
  }
  const { lead: hubLead, ambiguous, liveLeadIds } = inspectLiveLeads(hubLaneLeads, allAgents);
  return { hubLaneId, hubLead, ambiguous, liveLeadIds };
}

function formatEscalationPrompt({ teamId, laneId, leadId, attempts, failedAttempts = 0, stalledWork, queuedItems }) {
  const workDetails = stalledWork
    .slice(0, 6)
    .map((w) => {
      const parts = [same(w.lane, laneId) ? w.workId : `[lane=${w.lane}] ${w.workId}`];
      if (w.nextAction) parts.push(`next="${String(w.nextAction).replace(/\s+/g, " ").trim().slice(0, 100)}"`);
      if (w.promiseRef) parts.push(`promise=${w.promiseRef}`);
      if (w.directionRef) parts.push(`dir=${w.directionRef}`);
      if (w.verificationSha) parts.push(`sha=${String(w.verificationSha).slice(0, 12)}`);
      return parts.join(" ");
    })
    .join("; ");
  const more = stalledWork.length > 6 ? ` (+${stalledWork.length - 6} more)` : "";
  const queuedNote = queuedItems.length ? ` ${queuedItems.length} queued job(s) remain.` : "";
  const failNote = failedAttempts > 0 ? ` (${failedAttempts} failed delivery attempt(s))` : "";
  return `One Chat stall escalation (${teamId}/${laneId}): lead ${leadId} made no progress after ${attempts} bounded wake(s)${failNote} on ${stalledWork.length} active work item(s): ${workDetails}${more}.${queuedNote} Normal wakes are paused until meaningful work progress; inspect, unblock, re-route, or hold/close.`;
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

  // 1) Identify live One Chat leads per eligible scope (hub/project-only under project One Chat;
  //    explicit One Chat lanes under Classic projects). Fail closed when multiple eligible leads exist.
  const targets = new Map(); // laneKey -> { teamId, laneId, lead, laneAgents, work: [], workLanes: Set }
  const conflictedLanes = new Map(); // laneKey -> string[] (eligible live lead IDs)
  for (const [k, lane] of byLane) {
    if (!isEligibleOneChatTargetScope(lane.teamId, lane.laneId, reg)) continue;
    const laneAgents = lane.agents.map((x) => x.a);
    const { lead, ambiguous, liveLeadIds } = inspectLiveLeads(laneAgents, allAgents);
    if (!lead) {
      if (ambiguous) conflictedLanes.set(k, liveLeadIds);
      continue;
    }
    targets.set(k, {
      key: k,
      teamId: lane.teamId,
      laneId: lane.laneId,
      lead,
      laneAgents,
      work: [],
      workLanes: new Set([lane.laneId]),
    });
  }

  // 2) Identify single project hub lead per team-level One Chat project (never fall back to a non-hub lead).
  const projectLeadByTeam = new Map();
  for (const team of reg) {
    if (!team?.id || projectControllerOf(team.id, { teams: reg }) !== "one-chat") continue;
    const lanes = Array.isArray(team.lanes) ? team.lanes : [];
    if (lanes.length === 0) {
      const projTarget = targets.get(keyOf(team.id, team.id));
      if (projTarget) projectLeadByTeam.set(team.id.toLowerCase(), projTarget);
      continue;
    }
    const hubDef = lanes.find((l) => !isRemovedLane(l) && isHubLane(team, l));
    if (hubDef) {
      const hubTarget = targets.get(keyOf(team.id, hubDef.id));
      if (hubTarget) {
        projectLeadByTeam.set(team.id.toLowerCase(), hubTarget);
      }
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

  return { targets, byLane, unrouted, activeOneChatTeams, conflictedLanes };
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
  isLeadCapped,
  capLookup = leadProviderCapped,
  allocate = (input, opts) => allocateSlots(input, opts),
  readState = (opts) => readSchedulerState(opts),
  log = ({ teamId, laneId, type = "metric", text, refs = [] }) =>
    appendVsLogEntry({ teamId, laneId, agent: "vibesquad-server", type, text, refs }, { homeDir: homeOf(baseHome) }),
  notifyOwner = null,
  rearmBaseMs = ONE_CHAT_REARM_BASE_MS,
  rearmMaxMs = ONE_CHAT_REARM_MAX_MS,
  maxWakeAttempts = ONE_CHAT_MAX_WAKE_ATTEMPTS,
  maxSendFailures = ONE_CHAT_MAX_SEND_FAILURES,
  workerIdleGraceMs = ONE_CHAT_WORKER_IDLE_GRACE_MS,
  sendFailBaseMs = ONE_CHAT_SEND_FAIL_BASE_MS,
  sendFailMaxMs = ONE_CHAT_SEND_FAIL_MAX_MS,
  stateFile,
} = {}) {
  const resolvedStateFile = stateFile === undefined ? join(homeOf(baseHome), "runner", "one-chat-continuity.json") : stateFile;
  const workNotified = new Map(); // workKey (teamId::workId) -> { targetKey, workId, leadId, fingerprint, firstAt, lastAt, attempts, failedAttempts, lastFailedAt, escalatedAt, escalationStatus, escalationRecipientId, escalationLoggedAt }
  const workerIdleSince = new Map(); // workerId -> ms first seen non-active (or real activity ts)
  const sendFailures = new Map(); // failKey -> { count, firstAt, lastAt, nextRetryAt, lastError }
  const unroutedLogged = new Map(); // laneKey -> { fingerprint, at }
  const restartRecordCache = new Map();
  const lastNoopAllocate = new Map(); // teamKey -> { sig, at }
  let savedJson = "";
  const startedAt = now();

  function serializeState() {
    return JSON.stringify({
      version: 2,
      workNotified: Object.fromEntries(workNotified),
      workerIdleSince: Object.fromEntries(workerIdleSince),
      sendFailures: Object.fromEntries(sendFailures),
    });
  }

  function restoreState() {
    if (!resolvedStateFile) return;
    try {
      const doc = JSON.parse(readFileSync(resolvedStateFile, "utf8"));
      const past = (x) => Number.isFinite(x) && x > 0;
      const clamp = (x) => Math.min(x, startedAt);
      for (const [wk, rec] of Object.entries(doc?.workNotified ?? {})) {
        if (!rec || typeof rec.leadId !== "string" || typeof rec.fingerprint !== "string" || typeof rec.workId !== "string") continue;
        const attempts = Number.isInteger(rec.attempts) && rec.attempts >= 0 ? rec.attempts : -1;
        const failedAttempts = Number.isInteger(rec.failedAttempts) && rec.failedAttempts >= 0 ? rec.failedAttempts : 0;
        if (attempts < 0 || (attempts < 1 && failedAttempts < 1)) continue;
        const lastAt = past(rec.lastAt) ? clamp(rec.lastAt) : 0;
        const lastFailedAt = past(rec.lastFailedAt) ? clamp(rec.lastFailedAt) : null;
        if (attempts >= 1 && !lastAt) continue;
        if (attempts === 0 && !lastFailedAt && !past(rec.firstAt)) continue;
        const fallbackFirst = lastAt || lastFailedAt || startedAt;
        workNotified.set(wk, {
          targetKey: typeof rec.targetKey === "string" ? rec.targetKey : "",
          workId: rec.workId,
          leadId: rec.leadId,
          fingerprint: rec.fingerprint,
          firstAt: past(rec.firstAt) ? clamp(rec.firstAt) : fallbackFirst,
          lastAt,
          attempts,
          failedAttempts,
          lastFailedAt,
          escalatedAt: past(rec.escalatedAt) ? clamp(rec.escalatedAt) : null,
          escalationStatus: typeof rec.escalationStatus === "string" ? rec.escalationStatus : null,
          escalationRecipientId: typeof rec.escalationRecipientId === "string" ? rec.escalationRecipientId : null,
          escalationLoggedAt: past(rec.escalationLoggedAt) ? clamp(rec.escalationLoggedAt) : null,
        });
      }
      for (const [wid, ts] of Object.entries(doc?.workerIdleSince ?? {})) {
        if (typeof wid === "string" && wid && past(ts)) {
          workerIdleSince.set(wid, clamp(ts));
        }
      }
      for (const [fk, rec] of Object.entries(doc?.sendFailures ?? {})) {
        if (!rec || !Number.isInteger(rec.count) || rec.count < 1 || !past(rec.lastAt) || !past(rec.nextRetryAt)) continue;
        sendFailures.set(fk, {
          count: rec.count,
          firstAt: past(rec.firstAt) ? clamp(rec.firstAt) : clamp(rec.lastAt),
          lastAt: clamp(rec.lastAt),
          nextRetryAt: Math.min(rec.nextRetryAt, startedAt + sendFailMaxMs),
          lastError: typeof rec.lastError === "string" ? rec.lastError : "",
          ...(typeof rec.fingerprint === "string" ? { fingerprint: rec.fingerprint } : {}),
        });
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

  function isSendBackedOff(failKey, nowMs) {
    const rec = sendFailures.get(failKey);
    if (!rec) return false;
    if (nowMs < rec.lastAt) {
      const span = Math.max(0, rec.nextRetryAt - rec.lastAt);
      rec.lastAt = nowMs;
      rec.nextRetryAt = nowMs + span;
    }
    return nowMs < rec.nextRetryAt;
  }

  function recordSendFailure(failKey, nowMs, errText, { fingerprint } = {}) {
    const prev = sendFailures.get(failKey);
    const count = (prev?.count ?? 0) + 1;
    const delayMs = Math.min(sendFailBaseMs * (2 ** Math.max(0, count - 1)), sendFailMaxMs);
    const next = {
      count,
      firstAt: prev?.firstAt ?? nowMs,
      lastAt: nowMs,
      nextRetryAt: nowMs + delayMs,
      lastError: String(errText ?? "").slice(0, 200),
      ...(typeof fingerprint === "string" ? { fingerprint } : {}),
    };
    sendFailures.set(failKey, next);
    return { ...next, delayMs };
  }

  function classifyUnattendedWork(items, teamId, leadId, nowMs) {
    const readyToWake = [];
    const readyToEscalate = [];
    for (const w of items) {
      const wk = workKeyOf(teamId, w.workId);
      const fp = workProgressFingerprint(w);
      const rec = workNotified.get(wk);
      if (rec && rec.leadId === leadId && rec.fingerprint === fp) {
        if (rec.lastAt > 0 && nowMs < rec.lastAt) rec.lastAt = nowMs;
        if (rec.lastFailedAt != null && nowMs < rec.lastFailedAt) rec.lastFailedAt = nowMs;
        if (rec.escalatedAt != null) continue;
        const failedAttempts = rec.failedAttempts ?? 0;
        if (failedAttempts >= maxSendFailures) {
          readyToEscalate.push({ work: w, wk, fp, rec });
          continue;
        }
        if (rec.attempts > 0) {
          const delayMs = Math.min(rearmBaseMs * (2 ** Math.max(0, rec.attempts - 1)), rearmMaxMs);
          if (nowMs - rec.lastAt < delayMs) continue;
          if (rec.attempts >= maxWakeAttempts) {
            readyToEscalate.push({ work: w, wk, fp, rec });
          } else {
            readyToWake.push({ work: w, wk, fp, rec, nextAttempt: rec.attempts + 1 });
          }
        } else {
          // Only failed delivery attempts so far (attempts === 0, failedAttempts < maxSendFailures):
          // retry cadence is governed by sendFailures backoff.
          readyToWake.push({ work: w, wk, fp, rec, nextAttempt: 1 });
        }
      } else {
        readyToWake.push({ work: w, wk, fp, rec: null, nextAttempt: 1 });
      }
    }
    return { readyToWake, readyToEscalate };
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

  const buildCapOptions = (nowMs) => {
    try {
      const homeDir = homeOf(baseHome);
      const envCapsPath = env?.VIBESQUAD_CAPPED_PROVIDERS_PATH;
      const capsPath = envCapsPath || (baseHome ? join(homeDir, "capped-providers.json") : resolveCappedProvidersPath({}));
      const realCapFile = isForbiddenRealHome(capsPath);
      let usageProviders = null;
      const liveQuota = liveQuotaUsage({ home: homeDir, now: nowMs });
      if (Array.isArray(liveQuota)) usageProviders = liveQuota;
      return {
        now: nowMs,
        ...(capsPath && !realCapFile ? { cappedProvidersPath: capsPath } : {}),
        ...(realCapFile ? { ignoreDiskCaps: true } : {}),
        ...(usageProviders ? { usageProviders } : {}),
      };
    } catch {
      return null;
    }
  };

  const checkLeadCapped = (agent, nowMs, cachedCapOpts) => {
    if (!agent) return false;
    if (isLeadCapped) {
      try {
        return Boolean(isLeadCapped(agent, nowMs));
      } catch {
        return true;
      }
    }
    try {
      const homeDir = homeOf(baseHome);
      const profilesPath = !isForbiddenRealHome(homeDir) ? join(homeDir, "profiles.json") : undefined;
      const capOpts = cachedCapOpts !== undefined ? cachedCapOpts : buildCapOptions(nowMs);
      if (!capOpts) return true;
      return isCappedLead(agent, { capOpts, profilesPath, capLookup });
    } catch {
      return true;
    }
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
    const tickCapOpts = isLeadCapped ? undefined : buildCapOptions(t0);
    const { targets, byLane, unrouted, activeOneChatTeams, conflictedLanes } = buildTargets(allAgents, reg, state);

    syncWorkerIdleTracking(allAgents, t0);

    // Prune per-work retry history ONLY when the work item is no longer active/queued in scheduler state,
    // or (when roster is populated) no longer eligible for One Chat.
    // Temporary worker coverage, holds/drains, brief runs/idle, unrelated work churn, or an empty boot roster
    // must NEVER wipe durable per-work retry/escalation history.
    const teamById = new Map(reg.filter((t) => t?.id).map((t) => [t.id.toLowerCase(), t]));
    for (const [wk, rec] of [...workNotified.entries()]) {
      const w = state?.work?.[rec.workId];
      if (!w || w.superseded === true || (w.state !== "active" && w.state !== "queued")) {
        workNotified.delete(wk);
        continue;
      }
      if (allAgents.length > 0) {
        const team = teamById.get(String(w.project ?? "").toLowerCase());
        if (!team || !isOneChatWorkEligible(w, team, reg)) {
          workNotified.delete(wk);
        }
      }
    }
    if (allAgents.length > 0) {
      for (const fk of [...sendFailures.keys()]) {
        const targetKey = fk.replace(/^(?:wake|escalate|restart-reply):/, "");
        if (targets.has(targetKey)) continue;
        const [tKey, lKey] = targetKey.split("/");
        const team = teamById.get(tKey);
        const stillOneChat = Boolean(team && isEligibleOneChatTargetScope(team.id, lKey, reg));
        if (!stillOneChat || !activeOneChatTeams.has(tKey)) sendFailures.delete(fk);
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
      const directConflict = conflictedLanes.get(uk);
      const teamObj = teamById.get(entry.teamId.toLowerCase());
      const hubDef = (teamObj?.lanes ?? []).find((l) => !isRemovedLane(l) && isHubLane(teamObj, l));
      const hubKey = hubDef
        ? keyOf(entry.teamId, hubDef.id)
        : (isProjectOnlyOneChatScope(entry.teamId, entry.teamId, reg) ? keyOf(entry.teamId, entry.teamId) : null);
      const conflictIds = directConflict ?? (hubKey ? conflictedLanes.get(hubKey) : null);
      const reasonNote = conflictIds?.length
        ? `(ambiguous live One Chat leads: ${conflictIds.join(",")})`
        : "(no live One Chat lead)";
      const fp = `${reasonNote}|${[...unblocked]
        .map((w) => `${w.workId}:${w.state}`)
        .sort()
        .join(",")}`;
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
          text: `one-chat-unrouted lane=${entry.laneId} active=${shownActive || "-"}${moreActive} queued=${queuedCount} ${reasonNote}`,
        });
      } catch {}
    }

    for (const [k, target] of targets) {
      const { teamId, laneId, lead, laneAgents } = target;
      if (!isWakeableLead(lead, { isCapped: (a) => checkLeadCapped(a, t0, tickCapOpts) })) continue;
      if (asleep.has(teamId.toLowerCase())) {
        continue;
      }
      if (quietHoursRefusal({ squad: teamId, nowMs: t0, env, processEnv: env, file: baseHome ? join(baseHome, "settings.json") : undefined })) {
        continue;
      }
      // M1: Real restart-drain exclusion before boot recovery and before wake.
      if (checkDrained(lead.id, teamId, homeDir, t0, drain)) continue;

      if (projectPause(state, teamsCfg, teamId).paused || isWorkWakeBlocked({ project: teamId, lane: laneId }, { ...storage, state })) {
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

      const restartFailKey = `restart-reply:${k}`;
      const restartReceipt = readReplyReceipt({ teamId, laneId, baseHome });
      const restartTarget = restartReceipt?.targets?.find((t) => t?.id === lead.id) ?? null;
      const restartHasPending = Boolean(restartTarget?.block || restartReceipt?.pending);
      const restartFp = restartReplyFingerprint(lead, restartReceipt, restartTarget);
      const prevRestartFail = sendFailures.get(restartFailKey);
      if (prevRestartFail) {
        if (!restartHasPending || (prevRestartFail.fingerprint && prevRestartFail.fingerprint !== restartFp)) {
          sendFailures.delete(restartFailKey);
        }
      }

      if (!isSendBackedOff(restartFailKey, t0)) {
        let restartSendCalled = false;
        let restartSendResult = null;
        try {
          const isProjectOnly = isProjectOnlyOneChatScope(teamId, laneId, reg);
          const readFreshReg = () => {
            const cfg = readConfig() ?? { teams: [], folders: [] };
            return Array.isArray(cfg) ? cfg : (cfg.teams ?? []);
          };
          const refreshLead = async (id) => {
            if (checkDrained(id, teamId, homeDir, now())) return null;
            let f = null;
            try {
              f = await freshAgent(id);
            } catch (err) {
              console.warn(`[vibesquad] one-chat-continuity: freshAgent failed for ${teamId}/${laneId} (${id}): ${err?.message ?? err}`);
              return null;
            }
            if (!f || f.id !== id) return null;
            if (isOwnerStopped(f) || checkLeadCapped(f, now())) return null;
            const freshReg = readFreshReg();
            if (!isEligibleOneChatTargetScope(teamId, laneId, freshReg)) return null;
            if (!isLiveContinuityLead(f, { teamId, laneId }, freshReg)) return null;
            let freshRoster;
            try {
              freshRoster = ((await listAgents()) ?? []).filter((a) => a && isLiveAgent(a) && !isDigestAgent(a));
            } catch {
              return null;
            }
            const mergedRoster = freshRoster.some((a) => a.id === f.id)
              ? freshRoster.map((a) => (a.id === f.id ? f : a))
              : [...freshRoster, f];
            const freshLaneLeads = [];
            for (const a of mergedRoster) {
              if (effectiveAgentRole(a) !== "lead") continue;
              const aid = resolveAgentIdentity(a, { teams: freshReg, cwd: a.cwd });
              if (aid.isOrphan || !same(aid.teamId, teamId) || !same(aid.laneId, laneId)) continue;
              freshLaneLeads.push(a);
            }
            if (selectLiveLead(freshLaneLeads, mergedRoster)?.id !== f.id) return null;
            return f;
          };
          const sendRestart = async (msg, sendOpts) => {
            restartSendCalled = true;
            restartSendResult = await send(lead.id, msg, { ...sendOpts, serverPing: true });
            return restartSendResult;
          };
          const resumed = isProjectOnly
            ? (restartHasPending
                ? await resumeProjectOnlyLead({
                    lead,
                    teamId,
                    laneId,
                    targetWork: target.work,
                    openWorkers: initialOpenWorkers,
                    refresh: refreshLead,
                    sendPrompt: sendRestart,
                    readFreshReg,
                    baseHome,
                  })
                : undefined)
            : await resumePilotLead(
                lead,
                allAgents,
                refreshLead,
                sendRestart,
                { rootDir, baseHome },
              );
          if (resumed?.ok) {
            sendFailures.delete(restartFailKey);
            results.push({ teamId, laneId, leadId: lead.id, action: "restart-reply" });
            continue;
          }
          if (resumed && resumed.ok === false) {
            const redirectedTo = restartSendResult?.redirectedTo;
            const reason = redirectedTo ? "redirected" : "not-delivered";
            const errDetail = redirectedTo
              ? `redirectedTo:${redirectedTo}`
              : (restartSendResult?.delivered === false ? "delivered:false" : "not-accepted");
            const failInfo = recordSendFailure(restartFailKey, now(), errDetail, { fingerprint: restartFp });
            console.warn(
              `[vibesquad] one-chat-continuity: resumePilotLead ${reason} for ${teamId}/${laneId} (${lead.id}, attempt ${failInfo.count}, retry in ${Math.round(failInfo.delayMs / 1000)}s): ${errDetail}`,
            );
            try {
              await log({
                teamId,
                laneId,
                type: "metric",
                text: `one-chat-restart-reply-failed lead=${lead.id} reason=${reason} failCount=${failInfo.count} retryIn=${Math.round(failInfo.delayMs / 1000)}s`,
              });
            } catch {}
          }
        } catch (err) {
          const reason = restartSendCalled ? "send-error" : "resume-error";
          const errDetail = err?.message ?? String(err);
          const failInfo = recordSendFailure(restartFailKey, now(), errDetail, { fingerprint: restartFp });
          console.warn(
            `[vibesquad] one-chat-continuity: resumePilotLead failed for ${teamId}/${laneId} (${lead.id}, attempt ${failInfo.count}, retry in ${Math.round(failInfo.delayMs / 1000)}s): ${errDetail}`,
          );
          try {
            await log({
              teamId,
              laneId,
              type: "metric",
              text: `one-chat-restart-reply-failed lead=${lead.id} reason=${reason} failCount=${failInfo.count} retryIn=${Math.round(failInfo.delayMs / 1000)}s`,
            });
          } catch {}
        }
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
        continue;
      }

      const wakeFailKey = `wake:${k}`;
      const escFailKey = `escalate:${k}`;
      const initialPlan = classifyUnattendedWork(unattendedActive, teamId, lead.id, t0);
      const canAttemptWake = initialPlan.readyToWake.length > 0 && !isSendBackedOff(wakeFailKey, t0);
      const canAttemptEscalate = initialPlan.readyToEscalate.length > 0 && !isSendBackedOff(escFailKey, t0);
      if (!canAttemptWake && !canAttemptEscalate) continue;

      // 3) Final race re-check right before sending/escalating: re-read roster, lead, config, state, drain, and hard gates.
      const tNow = now();
      let freshRoster;
      try {
        freshRoster = ((await listAgents()) ?? []).filter((a) => a && isLiveAgent(a) && !isDigestAgent(a));
      } catch (err) {
        console.warn(`[vibesquad] one-chat-continuity: listAgents re-check failed for ${teamId}/${laneId}: ${err?.message ?? err}`);
        continue;
      }
      let freshFetched = null;
      try {
        freshFetched = await freshAgent(lead.id);
      } catch (err) {
        console.warn(`[vibesquad] one-chat-continuity: freshAgent failed for ${teamId}/${laneId} (${lead.id}): ${err?.message ?? err}`);
        continue;
      }
      if (!freshFetched || freshFetched.id !== lead.id) continue;
      const fresh = freshFetched;
      const freshAllAgents = freshRoster.map((a) => (a.id === fresh.id ? fresh : a));
      syncWorkerIdleTracking(freshAllAgents, tNow);
      const freshFullConfig = readConfig() ?? { teams: [], folders: [] };
      const freshReg = Array.isArray(freshFullConfig) ? freshFullConfig : (freshFullConfig.teams ?? []);
      const freshTeamsCfg = Array.isArray(freshFullConfig) ? { teams: freshFullConfig, folders: [] } : freshFullConfig;

      const freshCapOpts = isLeadCapped ? undefined : buildCapOptions(tNow);
      if (
        !isEligibleOneChatTargetScope(teamId, laneId, freshReg) ||
        !isLiveContinuityLead(fresh, { teamId, laneId }, freshReg) ||
        !isWakeableLead(fresh, { isCapped: (a) => checkLeadCapped(a, tNow, freshCapOpts) }) ||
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
        continue;
      }

      const freshPlan = classifyUnattendedWork(freshUnattended, teamId, fresh.id, tNow);
      const queuedIds = freshQueued.map((w) => w.workId);

      // 4) Escalate stalled work items that exhausted bounded normal wakes to the Squad Hub / Overlord.
      if (freshPlan.readyToEscalate.length > 0 && !isSendBackedOff(escFailKey, tNow)) {
        const stalledItems = freshPlan.readyToEscalate;
        const stalledWork = stalledItems.map((x) => x.work);
        const escWorkIds = stalledWork.map((w) => w.workId);
        const maxAttemptsUsed = Math.max(...stalledItems.map((x) => (x.rec.attempts || 0) + (x.rec.failedAttempts || 0)));
        const maxFailedAttempts = Math.max(...stalledItems.map((x) => x.rec.failedAttempts || 0));
        const workList = stalledWork.map((w) => (same(w.lane, laneId) ? w.workId : `${w.lane}:${w.workId}`)).join(",");
        const hubInfo = findHubLead(freshAllAgents, teamId, freshReg);
        const { hubLaneId, hubLead } = hubInfo;
        const hubIsTarget = Boolean((hubLaneId && same(laneId, hubLaneId)) || (hubLead && hubLead.id === fresh.id));

        let recipientTeamId = teamId;
        let recipientCandidate = hubLead;
        let recipientAmbiguous = hubInfo.ambiguous;
        if (hubIsTarget) {
          recipientCandidate = null;
          recipientAmbiguous = false;
          if (!same(teamId, OVERLORD_TEAM)) {
            const global = findHubLead(freshAllAgents, OVERLORD_TEAM, freshReg);
            if (global.ambiguous) {
              recipientTeamId = OVERLORD_TEAM;
              recipientAmbiguous = true;
            } else if (global.hubLead && global.hubLead.id !== fresh.id) {
              recipientTeamId = OVERLORD_TEAM;
              recipientCandidate = global.hubLead;
            }
          }
        }

        let freshHubLead = null;
        if (recipientCandidate && recipientCandidate.id !== fresh.id) {
          try {
            freshHubLead = await freshAgent(recipientCandidate.id);
          } catch {
            freshHubLead = null;
          }
          if (freshHubLead && freshHubLead.id !== recipientCandidate.id) {
            freshHubLead = null;
          }
        }
        const hubDrained = Boolean(freshHubLead && checkDrained(freshHubLead.id, recipientTeamId, homeDir, tNow));
        const hubCapped = Boolean(freshHubLead && checkLeadCapped(freshHubLead, tNow, freshCapOpts));
        const hubDeliverable = Boolean(
          freshHubLead &&
            freshHubLead.id !== fresh.id &&
            effectiveAgentRole(freshHubLead) === "lead" &&
            isDeliverableRecipient(freshHubLead) &&
            !hubDrained &&
            !hubCapped,
        );

        if (hubIsTarget && !hubDeliverable) {
          // Never self-send to the stalled hub lead (avoids self-retrigger loops).
          // When no distinct global Overlord is deliverable, surface the stall via the existing
          // owner-visible Web Push path (no new card type, no needs-you).
          let ownerRes = null;
          let ownerErr = null;
          if (notifyOwner) {
            try {
              ownerRes = await notifyOwner({
                title: "VibeSquad · One Chat Stall",
                body: `${teamId}/${laneId} lead ${fresh.id} stalled after ${maxAttemptsUsed} wake(s) on ${stalledWork.length} item(s): ${workList}`,
                url: `/?agent=${encodeURIComponent(fresh.id)}`,
                tag: `vs-one-chat-stall-${safeSegment(teamId)}-${safeSegment(laneId)}`,
                agentId: fresh.id,
                kind: "stall",
              });
            } catch (err) {
              ownerErr = err;
            }
          }
          const ownerDelivered = Boolean(!ownerErr && (ownerRes?.delivered === true || Number(ownerRes?.sent) > 0));
          const ownerFailed = Boolean(ownerErr || Number(ownerRes?.failed) > 0);
          if (ownerDelivered) {
            sendFailures.delete(escFailKey);
            if (freshPlan.readyToWake.length === 0) sendFailures.delete(wakeFailKey);
            for (const item of stalledItems) {
              workNotified.set(item.wk, {
                targetKey: k,
                workId: item.work.workId,
                leadId: fresh.id,
                fingerprint: item.fp,
                firstAt: item.rec.firstAt,
                lastAt: tNow,
                attempts: item.rec.attempts,
                failedAttempts: item.rec.failedAttempts ?? 0,
                lastFailedAt: item.rec.lastFailedAt ?? null,
                escalatedAt: tNow,
                escalationStatus: "owner-notice",
                escalationRecipientId: "owner-push",
                escalationLoggedAt: tNow,
              });
            }
            const escText = `one-chat-stalled lead=${fresh.id} attempts=${maxAttemptsUsed} work=${workList} recipient=owner-push delivery=notified(owner-notice)`;
            try {
              await log({ teamId, laneId, type: "blocker", text: escText, refs: escWorkIds });
            } catch {}
            results.push({
              teamId,
              laneId,
              leadId: fresh.id,
              action: "escalate",
              delivered: true,
              reason: "owner-notice",
              recipientId: "owner-push",
              attempts: maxAttemptsUsed,
              workIds: escWorkIds,
              queuedIds,
            });
          } else if (ownerFailed) {
            const errDetail = ownerErr ? (ownerErr?.message ?? String(ownerErr)) : `failed:${ownerRes?.failed ?? 1}`;
            const failInfo = recordSendFailure(escFailKey, tNow, errDetail);
            console.warn(
              `[vibesquad] one-chat-continuity: owner stall notice failed for ${teamId}/${laneId} (attempt ${failInfo.count}, retry in ${Math.round(failInfo.delayMs / 1000)}s): ${errDetail}`,
            );
            const needsInitialLog = stalledItems.some((item) => item.rec.escalationLoggedAt == null);
            if (needsInitialLog) {
              for (const item of stalledItems) {
                workNotified.set(item.wk, {
                  ...item.rec,
                  targetKey: k,
                  escalationStatus: "owner-notice-failed",
                  escalationRecipientId: "owner-push",
                  escalationLoggedAt: tNow,
                });
              }
              try {
                await log({
                  teamId,
                  laneId,
                  type: "blocker",
                  text: `one-chat-stalled lead=${fresh.id} attempts=${maxAttemptsUsed} work=${workList} recipient=owner-push delivery=failed(owner-notice-failed) failCount=${failInfo.count} retryIn=${Math.round(failInfo.delayMs / 1000)}s`,
                  refs: escWorkIds,
                });
              } catch {}
            }
            results.push({
              teamId,
              laneId,
              leadId: fresh.id,
              action: "escalate-failed",
              delivered: false,
              reason: "owner-notice-failed",
              recipientId: "owner-push",
              attempts: maxAttemptsUsed,
              workIds: escWorkIds,
              queuedIds,
            });
          } else if (freshHubLead || recipientCandidate || recipientAmbiguous) {
            // A distinct global Overlord exists but is temporarily unavailable/drained/ambiguous -> defer and retry when back.
            const reason = recipientAmbiguous ? "recipient-ambiguous" : (hubDrained ? "recipient-drained" : (hubCapped ? "recipient-capped" : "recipient-unavailable"));
            const deferredRecipientId = freshHubLead?.id ?? recipientCandidate?.id ?? null;
            const failInfo = recordSendFailure(escFailKey, tNow, reason);
            const needsInitialLog = stalledItems.some((item) => item.rec.escalationLoggedAt == null);
            if (needsInitialLog) {
              for (const item of stalledItems) {
                workNotified.set(item.wk, {
                  ...item.rec,
                  targetKey: k,
                  escalationStatus: reason,
                  escalationRecipientId: deferredRecipientId,
                  escalationLoggedAt: tNow,
                });
              }
              const escText = `one-chat-stalled lead=${fresh.id} attempts=${maxAttemptsUsed} work=${workList} delivery=deferred(${reason}) retryIn=${Math.round(failInfo.delayMs / 1000)}s`;
              try {
                await log({ teamId, laneId, type: "blocker", text: escText, refs: escWorkIds });
              } catch {}
            }
            results.push({
              teamId,
              laneId,
              leadId: fresh.id,
              action: "escalate-deferred",
              delivered: false,
              reason,
              recipientId: deferredRecipientId,
              attempts: maxAttemptsUsed,
              workIds: escWorkIds,
              queuedIds,
            });
          } else {
            for (const item of stalledItems) {
              workNotified.set(item.wk, {
                targetKey: k,
                workId: item.work.workId,
                leadId: fresh.id,
                fingerprint: item.fp,
                firstAt: item.rec.firstAt,
                lastAt: tNow,
                attempts: item.rec.attempts,
                failedAttempts: item.rec.failedAttempts ?? 0,
                lastFailedAt: item.rec.lastFailedAt ?? null,
                escalatedAt: tNow,
                escalationStatus: "hub-is-target",
                escalationRecipientId: null,
                escalationLoggedAt: tNow,
              });
            }
            sendFailures.delete(escFailKey);
            if (freshPlan.readyToWake.length === 0) sendFailures.delete(wakeFailKey);
            const escText = `one-chat-stalled lead=${fresh.id} attempts=${maxAttemptsUsed} work=${workList} delivery=skipped(hub-is-target) (no progress after bounded re-arms; manual check needed)`;
            try {
              await log({ teamId, laneId, type: "blocker", text: escText, refs: escWorkIds });
            } catch {}
            results.push({
              teamId,
              laneId,
              leadId: fresh.id,
              action: "escalate",
              delivered: false,
              reason: "hub-is-target",
              recipientId: null,
              attempts: maxAttemptsUsed,
              workIds: escWorkIds,
              queuedIds,
            });
          }
        } else {
          if (!hubDeliverable) {
            const reason = recipientAmbiguous ? "recipient-ambiguous" : (hubDrained ? "recipient-drained" : (hubCapped ? "recipient-capped" : "recipient-unavailable"));
            const deferredRecipientId = freshHubLead?.id ?? recipientCandidate?.id ?? null;
            const failInfo = recordSendFailure(escFailKey, tNow, reason);
            const needsInitialLog = stalledItems.some((item) => item.rec.escalationLoggedAt == null);
            if (needsInitialLog) {
              for (const item of stalledItems) {
                workNotified.set(item.wk, {
                  ...item.rec,
                  targetKey: k,
                  escalationStatus: reason,
                  escalationRecipientId: deferredRecipientId,
                  escalationLoggedAt: tNow,
                });
              }
              const escText = `one-chat-stalled lead=${fresh.id} attempts=${maxAttemptsUsed} work=${workList} delivery=deferred(${reason}) retryIn=${Math.round(failInfo.delayMs / 1000)}s`;
              try {
                await log({ teamId, laneId, type: "blocker", text: escText, refs: escWorkIds });
              } catch {}
            }
            results.push({
              teamId,
              laneId,
              leadId: fresh.id,
              action: "escalate-deferred",
              delivered: false,
              reason,
              recipientId: deferredRecipientId,
              attempts: maxAttemptsUsed,
              workIds: escWorkIds,
              queuedIds,
            });
          } else {
            const escMessage = formatEscalationPrompt({
              teamId,
              laneId,
              leadId: fresh.id,
              attempts: maxAttemptsUsed,
              failedAttempts: maxFailedAttempts,
              stalledWork,
              queuedItems: freshQueued,
            });
            let escDelivery = null;
            let escErr = null;
            try {
              escDelivery = await send(freshHubLead.id, escMessage, { serverPing: true });
            } catch (err) {
              escErr = err;
            }
            if (escErr || escDelivery?.delivered === false) {
              const reason = escErr ? "send-error" : "not-delivered";
              const errDetail = escErr ? (escErr?.message ?? String(escErr)) : "delivered:false";
              const failInfo = recordSendFailure(escFailKey, tNow, errDetail);
              console.warn(
                `[vibesquad] one-chat-continuity: escalation send failed for ${teamId}/${laneId} -> ${freshHubLead.id} (attempt ${failInfo.count}, retry in ${Math.round(failInfo.delayMs / 1000)}s): ${errDetail}`,
              );
              const needsInitialLog = stalledItems.some((item) => item.rec.escalationLoggedAt == null);
              if (needsInitialLog) {
                for (const item of stalledItems) {
                  workNotified.set(item.wk, {
                    ...item.rec,
                    targetKey: k,
                    escalationStatus: reason,
                    escalationRecipientId: freshHubLead.id,
                    escalationLoggedAt: tNow,
                  });
                }
                try {
                  await log({
                    teamId,
                    laneId,
                    type: "blocker",
                    text: `one-chat-stalled lead=${fresh.id} attempts=${maxAttemptsUsed} work=${workList} recipient=${freshHubLead.id} delivery=failed(${reason}) failCount=${failInfo.count} retryIn=${Math.round(failInfo.delayMs / 1000)}s`,
                    refs: escWorkIds,
                  });
                } catch {}
              }
              results.push({
                teamId,
                laneId,
                leadId: fresh.id,
                action: "escalate-failed",
                delivered: false,
                reason,
                recipientId: freshHubLead.id,
                attempts: maxAttemptsUsed,
                workIds: escWorkIds,
                queuedIds,
              });
            } else {
              sendFailures.delete(escFailKey);
              if (freshPlan.readyToWake.length === 0) sendFailures.delete(wakeFailKey);
              for (const item of stalledItems) {
                workNotified.set(item.wk, {
                  targetKey: k,
                  workId: item.work.workId,
                  leadId: fresh.id,
                  fingerprint: item.fp,
                  firstAt: item.rec.firstAt,
                  lastAt: tNow,
                  attempts: item.rec.attempts,
                  failedAttempts: item.rec.failedAttempts ?? 0,
                  lastFailedAt: item.rec.lastFailedAt ?? null,
                  escalatedAt: tNow,
                  escalationStatus: "delivered",
                  escalationRecipientId: freshHubLead.id,
                  escalationLoggedAt: tNow,
                });
              }
              const escText = `one-chat-stalled lead=${fresh.id} attempts=${maxAttemptsUsed} work=${workList} recipient=${freshHubLead.id} delivery=delivered`;
              try {
                await log({ teamId, laneId, type: "blocker", text: escText, refs: escWorkIds });
              } catch {}
              results.push({
                teamId,
                laneId,
                leadId: fresh.id,
                action: "escalate",
                delivered: true,
                recipientId: freshHubLead.id,
                attempts: maxAttemptsUsed,
                workIds: escWorkIds,
                queuedIds,
              });
            }
          }
        }
      }

      // 5) Wake the target lead for unattended active work items that still have retry budget.
      if (freshPlan.readyToWake.length > 0 && !isSendBackedOff(wakeFailKey, tNow)) {
        const wakeItems = freshPlan.readyToWake;
        const wakeWork = wakeItems.map((x) => x.work);
        const wakeWorkIds = wakeWork.map((w) => w.workId);
        const maxAttempt = Math.max(...wakeItems.map((x) => x.nextAttempt));
        const isRearm = maxAttempt > 1;
        const chips = laneChipsContext({
          teamId,
          laneId,
          lead: fresh,
          baseHome,
          work: workRecordsForChips(freshTarget.work),
          openWorkers: freshOpenWorkers,
        });
        const message = formatContinuationPrompt(wakeWork, freshQueued, chips, {
          leadLaneId: laneId,
          attempt: maxAttempt,
          maxAttempts: maxWakeAttempts,
        });
        let delivery = null;
        let sendErr = null;
        try {
          delivery = await send(fresh.id, message, { serverPing: true });
        } catch (err) {
          sendErr = err;
        }
        if (sendErr || delivery?.delivered === false) {
          const reason = sendErr ? "send-error" : "not-delivered";
          const errDetail = sendErr ? (sendErr?.message ?? String(sendErr)) : "delivered:false";
          const failInfo = recordSendFailure(wakeFailKey, tNow, errDetail);
          for (const item of wakeItems) {
            const sameStreak = Boolean(item.rec && item.rec.leadId === fresh.id && item.rec.fingerprint === item.fp);
            const prevFailed = sameStreak ? (item.rec.failedAttempts ?? 0) : 0;
            workNotified.set(item.wk, {
              targetKey: k,
              workId: item.work.workId,
              leadId: fresh.id,
              fingerprint: item.fp,
              firstAt: sameStreak ? item.rec.firstAt : tNow,
              lastAt: sameStreak ? item.rec.lastAt : 0,
              attempts: sameStreak ? item.rec.attempts : 0,
              failedAttempts: prevFailed + 1,
              lastFailedAt: tNow,
              escalatedAt: null,
              escalationStatus: null,
              escalationRecipientId: null,
              escalationLoggedAt: null,
            });
          }
          console.warn(
            `[vibesquad] one-chat-continuity: send failed for ${teamId}/${laneId} (${fresh.id}, attempt ${failInfo.count}, retry in ${Math.round(failInfo.delayMs / 1000)}s): ${errDetail}`,
          );
          try {
            await log({
              teamId,
              laneId,
              type: "metric",
              text: `one-chat-send-failed lead=${fresh.id} reason=${reason} failCount=${failInfo.count} retryIn=${Math.round(failInfo.delayMs / 1000)}s active=${wakeWorkIds.join(",")}`,
              refs: wakeWorkIds,
            });
          } catch {}
          continue;
        }

        sendFailures.delete(wakeFailKey);
        for (const item of wakeItems) {
          const sameStreak = Boolean(item.rec && item.rec.leadId === fresh.id && item.rec.fingerprint === item.fp);
          workNotified.set(item.wk, {
            targetKey: k,
            workId: item.work.workId,
            leadId: fresh.id,
            fingerprint: item.fp,
            firstAt: sameStreak ? item.rec.firstAt : tNow,
            lastAt: tNow,
            attempts: item.nextAttempt,
            failedAttempts: sameStreak ? (item.rec.failedAttempts ?? 0) : 0,
            lastFailedAt: sameStreak ? (item.rec.lastFailedAt ?? null) : null,
            escalatedAt: null,
            escalationStatus: null,
            escalationRecipientId: null,
            escalationLoggedAt: null,
          });
        }
        try {
          await log({
            teamId,
            laneId,
            type: "metric",
            text: `one-chat-${isRearm ? "rearm" : "continue"} lead=${fresh.id} attempt=${maxAttempt} active=${wakeWorkIds.join(",")} queued=${freshQueued.length}`,
            refs: wakeWorkIds,
          });
        } catch {}
        results.push({
          teamId,
          laneId,
          leadId: fresh.id,
          action: isRearm ? "rearm" : "continue",
          attempt: maxAttempt,
          workIds: wakeWorkIds,
          queuedIds,
        });
      }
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
  notifyOwner,
  ...rest
} = {}) {
  const defaultNotifyOwner = async (payload) => {
    const envHome = resolve(process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"));
    if (baseHome && resolve(baseHome) !== envHome) return { ok: true, sent: 0, subCount: 0 };
    const subs = readPushSubscriptions();
    if (!subs.some((s) => s.keys?.p256dh && s.keys?.auth)) return { ok: true, sent: 0, subCount: subs.length };
    return broadcastWebPush(payload);
  };
  const loop = createOneChatContinuity({
    rootDir,
    baseHome,
    listAgents: () => runner.listAgents(),
    freshAgent: async (id) => (await runner.fetchAgent(id).catch(() => null))?.agent ?? null,
    send: (id, text, opts) => runner.sendAgentPrompt(id, text, opts),
    notifyOwner: notifyOwner === undefined ? defaultNotifyOwner : notifyOwner,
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
