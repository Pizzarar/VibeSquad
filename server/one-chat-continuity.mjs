// One Chat continuation scheduler & wake coordinator.
// Keeps One Chat lanes moving across parallel jobs, queued independent/follow-on work,
// lead handoffs, and server/runner restarts without waiting for the owner — while strictly
// preserving holds, studio caps, spend caps, dependencies, promise auth, and hard gates.
import { homedir } from "node:os";
import { join } from "node:path";
import { appendVsLogEntry } from "./brainstorm.mjs";
import {
  asleepTeamIds,
  effectiveAgentRole,
  isDigestAgent,
  isLiveAgent,
  readTeamsConfig,
  resolveAgentIdentity,
} from "./identity.mjs";
import { BUSY, laneHasOpenNeedsYou } from "./idle-lane-kick.mjs";
import {
  CAPPED_HANDOFF_LABEL,
  findOpenWorkersForLead,
  laneChipsContext,
  pilotWork,
  resumePilotLead,
} from "./lead-handoff.mjs";
import { liveReplyLead } from "./owner-replies.mjs";
import { quietHoursRefusal } from "./quiet-hours.mjs";
import { allocateSlots } from "./studio-allocator.mjs";
import {
  isWorkWakeBlocked,
  projectPause,
  readSchedulerState,
  same,
} from "./studio-scheduler.mjs";
import { laneControllerOf } from "./teams-file.mjs";
import { mayWake } from "./wake-origin.mjs";

export const ONE_CHAT_CONTINUITY_TICK_MS = 15_000;
export const ONE_CHAT_CONTINUITY_BOOT_DELAY_MS = 2_000;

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

function workerMatchesWork(worker, work) {
  if (!worker || !work) return false;
  if (worker.labels?.["vs.work-id"] === work.workId) return true;
  if (Array.isArray(work.writerProvenance) && work.writerProvenance.some((p) => p?.agentId === worker.id)) return true;
  if (Array.isArray(work.dispatch?.attempts) && work.dispatch.attempts.some((a) => !a.outcome && a.agentId === worker.id)) return true;
  return false;
}

/**
 * Pure helper: identify active runnable work items that have no live running worker covering them.
 * Running workers matched to an active work item cover that item; remaining untagged running workers
 * conservatively cover at most one unmatched active item each so we never duplicate untagged work.
 */
export function findUnattendedActiveWork(activeItems, runningWorkers) {
  const matchedWorkers = new Set();
  const unmatchedActive = [];
  for (const w of activeItems) {
    const hit = runningWorkers.find((worker) => workerMatchesWork(worker, w));
    if (hit) {
      matchedWorkers.add(hit.id);
    } else {
      unmatchedActive.push(w);
    }
  }
  const untaggedRunning = runningWorkers.filter(
    (worker) => !matchedWorkers.has(worker.id) && !worker.labels?.["vs.work-id"],
  ).length;
  if (untaggedRunning >= unmatchedActive.length) return [];
  return untaggedRunning > 0 ? unmatchedActive.slice(untaggedRunning) : unmatchedActive;
}

function continuationFingerprint(unattendedActive, queuedItems) {
  const activePart = [...unattendedActive]
    .sort((a, b) => String(a.workId).localeCompare(String(b.workId)))
    .map((w) => `${w.workId}:${w.checkpoints?.at(-1)?.id ?? "-"}:${w.updatedAt ?? "-"}`)
    .join(",");
  const queuedPart = [...queuedItems]
    .map((w) => String(w.workId))
    .sort()
    .join(",");
  return `${activePart}|q:${queuedPart}`;
}

function formatContinuationPrompt(unattendedActive, queuedItems, chips) {
  const activeSummary = unattendedActive
    .slice(0, 6)
    .map((w) => `${w.workId}${w.nextAction ? ` (${String(w.nextAction).replace(/\s+/g, " ").trim().slice(0, 100)})` : ""}`)
    .join("; ");
  const queuedNote = queuedItems.length ? ` ${queuedItems.length} queued job(s) remain.` : "";
  const header = `One Chat continuation: ${unattendedActive.length} runnable active work item(s) ready to advance without waiting for the owner: ${activeSummary}.${queuedNote} Dispatch or continue independent/follow-on work now; do not duplicate running workers; preserve holds, studio caps, and hard gates.`;
  return chips ? `${header}\n\n${chips}` : header;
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
  isDrained = () => false,
  allocate = (input, opts) => allocateSlots(input, opts),
  readState = (opts) => readSchedulerState(opts),
  log = ({ teamId, laneId, text }) => appendVsLogEntry({ teamId, laneId, agent: "vibesquad-server", type: "metric", text }, { homeDir: homeOf(baseHome) }),
} = {}) {
  const notified = new Map(); // laneKey -> { leadId, fingerprint, at }

  const hasOpenNeedsYou = async (teamId, laneId, laneAgents) => {
    if (openNeedsYou) return Boolean(await openNeedsYou(teamId, laneId, laneAgents));
    return Boolean(await laneHasOpenNeedsYou({ teamId, laneId, baseHome, agents: laneAgents, nowMs: now() }));
  };

  async function tick() {
    if (!mayWake()) return [];
    const results = [];
    const t0 = now();
    const homeDir = homeOf(baseHome);
    const allAgents = ((await listAgents()) ?? []).filter((a) => a && isLiveAgent(a) && !isDigestAgent(a));
    const fullConfig = readConfig() ?? { teams: [], folders: [] };
    const reg = Array.isArray(fullConfig) ? fullConfig : (fullConfig.teams ?? []);
    const teamsCfg = Array.isArray(fullConfig) ? { teams: fullConfig, folders: [] } : fullConfig;
    const asleep = new Set(asleepTeams ? asleepTeams() : asleepTeamIds(teamsCfg));
    const byLane = new Map();

    for (const a of allAgents) {
      const id = resolveAgentIdentity(a, { teams: reg, cwd: a.cwd });
      if (id.isOrphan || !id.teamId || !id.laneId) continue;
      const k = keyOf(id.teamId, id.laneId);
      if (!byLane.has(k)) byLane.set(k, { teamId: id.teamId, laneId: id.laneId, agents: [] });
      byLane.get(k).agents.push({ a, role: effectiveAgentRole(a) });
    }

    for (const [k, lane] of byLane) {
      const { teamId, laneId } = lane;
      if (laneControllerOf(teamId, laneId, { teams: reg }) !== "one-chat") {
        notified.delete(k);
        continue;
      }
      const leadEntry = lane.agents.find((x) => x.role === "lead");
      const lead = leadEntry?.a;
      if (!lead) {
        notified.delete(k);
        continue;
      }
      // Do not wake a capped lead whose live successor is already taking over.
      if (
        lead.labels?.[CAPPED_HANDOFF_LABEL] === "1" &&
        allAgents.some((a) => a.id !== lead.id && !a.archivedAt && a.labels?.["vs.handoff-from"] === lead.id && effectiveAgentRole(a) === "lead")
      ) {
        continue;
      }
      if (!isWakeableLead(lead)) continue;

      const laneAgents = lane.agents.map((x) => x.a);
      if (asleep.has(teamId.toLowerCase())) {
        notified.delete(k);
        continue;
      }
      if (quietHoursRefusal({ squad: teamId, nowMs: t0, env, processEnv: env, file: baseHome ? join(baseHome, "settings.json") : undefined })) {
        continue;
      }
      if (isDrained(lead.id, teamId)) continue;
      if (laneAgents.some((a) => (a.pendingPermissions?.length ?? 0) > 0 || a.requiresAttention === true)) {
        continue;
      }
      if (await hasOpenNeedsYou(teamId, laneId, laneAgents)) continue;

      const storage = { homeDir, rootDir, teamsConfig: teamsCfg };
      let state;
      try {
        state = readState(storage) ?? { projects: {}, work: {} };
      } catch {
        continue;
      }
      if (projectPause(state, teamsCfg, teamId).paused || isWorkWakeBlocked({ project: teamId, lane: laneId }, { ...storage, state })) {
        notified.delete(k);
        continue;
      }

      // 1) Restart pending owner-reply recovery (lead-handoff.resumePilotLead).
      try {
        const resumed = await resumePilotLead(
          lead,
          allAgents,
          async (id) => (await freshAgent(id)) ?? lead,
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

      // 2) Promote eligible queued work through studio-allocator (enforces all caps, holds, spend caps, deps, promise auth).
      const laneWork = Object.values(state.work ?? {}).filter((w) => w && same(w.project, teamId) && same(w.lane, laneId));
      const hasRunnableQueued = laneWork.some((w) => w.state === "queued" && w.superseded !== true && depsSatisfied(w, state));
      if (hasRunnableQueued) {
        try {
          await allocate({}, storage);
          state = readState(storage) ?? state;
        } catch (err) {
          console.warn(`[vibesquad] one-chat-continuity: allocateSlots failed for ${teamId}/${laneId}: ${err?.message ?? err}`);
        }
      }

      const refreshedWork = Object.values(state.work ?? {}).filter((w) => w && same(w.project, teamId) && same(w.lane, laneId));
      const activeItems = refreshedWork.filter(
        (w) =>
          w.state === "active" &&
          w.superseded !== true &&
          depsSatisfied(w, state) &&
          !isWorkWakeBlocked(w, { ...storage, state }),
      );
      const queuedItems = refreshedWork.filter((w) => w.state === "queued" && w.superseded !== true);

      if (!activeItems.length) {
        notified.delete(k);
        continue;
      }

      const openWorkers = findOpenWorkersForLead(allAgents, lead, teamId, laneId);
      const runningWorkers = openWorkers.filter((w) => BUSY.has(String(w.status ?? "").toLowerCase()));
      const unattendedActive = findUnattendedActiveWork(activeItems, runningWorkers);

      if (!unattendedActive.length) {
        notified.delete(k);
        continue;
      }

      const fingerprint = continuationFingerprint(unattendedActive, queuedItems);
      const prev = notified.get(k);
      if (prev && prev.leadId === lead.id && prev.fingerprint === fingerprint) {
        continue;
      }

      // 3) Final race re-check right before sending.
      const fresh = (await freshAgent(lead.id)) ?? lead;
      const freshFullConfig = readConfig() ?? { teams: [], folders: [] };
      const freshReg = Array.isArray(freshFullConfig) ? freshFullConfig : (freshFullConfig.teams ?? []);
      const freshTeamsCfg = Array.isArray(freshFullConfig) ? { teams: freshFullConfig, folders: [] } : freshFullConfig;
      if (
        laneControllerOf(teamId, laneId, { teams: freshReg }) !== "one-chat" ||
        !liveReplyLead(fresh, { teamId, laneId }, freshReg) ||
        !isWakeableLead(fresh) ||
        (fresh.pendingPermissions?.length ?? 0) > 0 ||
        fresh.requiresAttention === true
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
      if (await hasOpenNeedsYou(teamId, laneId, laneAgents)) continue;

      const chips = laneChipsContext({
        teamId,
        laneId,
        lead: fresh,
        baseHome,
        work: pilotWork(teamId, laneId, baseHome),
        openWorkers,
      });
      const message = formatContinuationPrompt(unattendedActive, queuedItems, chips);
      const delivery = await send(fresh.id, message, { serverPing: true });
      if (delivery?.delivered === false) continue;

      notified.set(k, { leadId: fresh.id, fingerprint, at: t0 });
      try {
        await log({
          teamId,
          laneId,
          text: `one-chat-continue lead=${fresh.id} active=${unattendedActive.map((w) => w.workId).join(",")} queued=${queuedItems.length}`,
        });
      } catch {}
      results.push({
        teamId,
        laneId,
        leadId: fresh.id,
        action: "continue",
        workIds: unattendedActive.map((w) => w.workId),
        queuedIds: queuedItems.map((w) => w.workId),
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
