import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, watch as fsWatch } from "node:fs";
import { OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { mergeWakeFields } from "../runner/wake-record.mjs";
import { restrictedSpawnMeta } from "./spawn-caller.mjs";
import { mayWake, withoutWakeOrigins, snapshotWake, withWakeOrigins, withExactWakeOrigins } from "./wake-origin.mjs";
// Server-side context watcher for runner agents (PLAN_PLUGIN_DUTIES_PORT T1). Drives lead compact-first at 150k/250k
// with 250k/300k successor handoff, and Buddy compact-first at 150k with automatic restart at 250k (no lead wrap-up nudge
// or Buddy 80k warning), from the runner's usage-bearing "agent" upserts. Idempotent through labels across restarts/replays.
import { isWorkWakeBlocked } from "./studio-scheduler.mjs";
import { effectiveAgentRole, isRetiredAgent, isRetiredRole } from "./identity.mjs";
import { sharedRunnerBackend } from "./backend/index.mjs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveCappedProvidersPath, spawnFamily } from "./provider-failover.mjs";
import { liveQuotaUsage } from "./limits-read.mjs";
import { resolveTeamsFilePath } from "./teams-file.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import {
  CAPPED_HANDOFF_LABEL,
  CAPPED_RETRY_AT_LABEL,
  CAPPED_RETRY_COUNT_LABEL,
  CAPPED_RETRY_MS,
  CAPPED_RETRY_NEXT_LABEL,
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  createLeadHandoffCoordinator,
  hasCappedRetryIntent,
  isAgentNotFoundError,
  isRunnerTransportError,
  leadProviderCapped,
  leadUsedTokens,
  loadLeadThresholds,
  loadTeamsConfig,
  parseCappedRetryState,
  resolveTeamAndLane,
} from "./lead-handoff.mjs";
import { listWatches } from "./watch-sets.mjs";
import { BUDDY_RESTART_DEDUPE_COOLDOWN_MS, appendVsLogEntry, performBrainstormRestart } from "./brainstorm.mjs";
import { BUDDY_COMPACT_FOCUS, canCompact, createCompactor, isIdleForCompact, readAgentLogTail } from "./compact-step.mjs";
import { COMPACT_ATTEMPT_AT_LABEL, COMPACT_COUNT_LABEL, COMPACT_OUTCOME_LABEL, COMPACT_RETRY_COOLDOWN_MS, COMPACT_STAGE_LABEL, COMPACTED_AT, autoCompactPending, compactBusy, compactNotAttempted, isManagedCompactResult, ownsCompactAttempt, writeWithAttemptPin, compactPending, createCrossingTracker, formatCompactAttempt, isDeadForCompact, latestCompactAttempt } from "./compact-crossing.mjs";
import { createWorkerContextGuard } from "./worker-context-guard.mjs";

const REPO_ROOT = resolve(process.env.VIBESQUAD_ROOT || (typeof import.meta.dirname === "string" ? join(import.meta.dirname, "..") : join(homedir(), "projects", "VibeSquad")));

const OLD_BRAINSTORM_RESTART_DEFAULT = 150_000;
export const BRAINSTORM_COMPACT_DEFAULT = LEAD_FLAG_DEFAULT;
export const BRAINSTORM_RESTART_DEFAULT = LEAD_AUTO_HANDOFF_DEFAULT;
export const BRIEF_WAIT_MS = 300_000;

function readBrainstormRestartTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n === OLD_BRAINSTORM_RESTART_DEFAULT ? BRAINSTORM_RESTART_DEFAULT : n;
}

export function loadBrainstormThresholds(agent, rootDir = REPO_ROOT) {
  const cfg = loadTeamsConfig(rootDir);
  const team = resolveTeamAndLane(agent, rootDir).teamDef;
  return {
    compactTokens: Number(team?.leadFlagTokens) || Number(cfg.leadFlagTokens) || BRAINSTORM_COMPACT_DEFAULT,
    restartTokens: readBrainstormRestartTokens(team?.brainstormRestartTokens) ?? readBrainstormRestartTokens(cfg.brainstormRestartTokens) ?? BRAINSTORM_RESTART_DEFAULT,
  };
}

/**
 * Watches runner usage and acts by role (leads: coordinator stages; Buddies: compact first at 150k, restart at the cap with no warning; workers and digest workers: metric-only size logging).
 * deps (all optional, for tests): restartExtra (merged into the default restart body: agentClient, profilesPath, ...), runner, rootDir, coordinator, restartBuddy, getBuddyThresholds, workerGuard, baseHome, profilesPath.
 * Returns { stop, evaluate }.
 */
export function startTokenWatcher({
  runner = sharedRunnerBackend(),
  rootDir = REPO_ROOT,
  coordinator,
  restartExtra = {},
  restartBuddy = (body) => performBrainstormRestart({ ...restartExtra, ...body }, rootDir),
  getBuddyThresholds = (agent) => loadBrainstormThresholds(agent, rootDir),
  compactor,
  compactCrossing,
  hardCapCompactWaitMs,
  cappedRetryMs,
  cappedRetryMaxAttempts,
  cappedRetrySlowMs,
  sleepWakeCheckMs,
  capSignalDebounceMs = 200,
  watchCapSignals = true,
  cooldownRetryMs = BUDDY_RESTART_DEDUPE_COOLDOWN_MS,
  restartRetryMs = 5_000,
  now = () => Date.now(),
  workerGuard,
  baseHome,
  profilesPath,
  // idea-2911: parsed runner-log events of an agent (oldest first), to tell which steer a steer_dropped event dropped.
  readEvents = readAgentLogTail,
  // idea-2911 r3 (L3): how long to wait before one re-read when the log does not hold the steer_dropped the timeline event names yet.
  dropLogWaitMs = 250,
  noticeRecheckMs = 15_000,
  // B11a: true when the agent's Squad is in an asleep folder. Cheap when nothing sleeps (mtime-cached config, empty set).
  isAsleep = (agent) => {
    const { teamId, laneId } = resolveTeamAndLane(agent, rootDir);
    const role = effectiveAgentRole(agent);
    // Work labels can outlive their item. Context limits follow the active lane.
    // idea-3040: omit role for leads so one-chat pilot leads (which run live) still get compaction, failure recovery, and 300k hard-cap enforcement.
    // Project pause/hold/sleep and lane work holds still apply via isWorkWakeBlocked.
    return isWorkWakeBlocked({ project: teamId, lane: laneId, ...(role === "lead" ? {} : { role }) },
      { rootDir, homeDir: baseHome });
  },
} = {}) {
  const live = new Map(); // id -> latest agent snapshot (for the coordinator's lane/worker lookups)
  const busy = new Set();
  const restarted = new Set();
  const restartRetried = new Set();
  let stopped = false;

  async function readFreshAgent(id) {
    if (typeof runner.fetchAgent !== "function") return null;
    try {
      const a = (await runner.fetchAgent(id))?.agent ?? null;
      return a && (a.id === id || (!a.id && !id.startsWith("rn-"))) ? a : null;
    } catch (err) {
      // Only a transient read failure permits the existing event fallback.
      // A missing or mismatched record must never authorize a restart.
      return isAgentNotFoundError(err) ? null : undefined;
    }
  }

  // Compaction logs to the agent's own lane. Buddies use it by default.
  const compact =
    compactor ??
    createCompactor({
      runner,
      log: ({ agent, text, teamId, laneId }) => appendVsLogEntry({ teamId, laneId, agent, type: "metric", text }),
    });
  // K2c: callers only run an ARMED crossing (server/compact-crossing.mjs; that state is the loop guard): they pass armed:true, so
  // compact-step skips its own once-per-life guards; its in-flight guard (pending) still holds.
  const runCompact = (agent, opts) => compact.run(agent, opts);
  const buddyCrossing = createCrossingTracker({ lifeCap: Infinity });

  const isOwnerStopped = (a) => Boolean(String(a?.labels?.[OWNER_STOPPED_LABEL] ?? "").trim());
  const isMidTurn = (a) => {
    const status = String(a?.status ?? "").trim().toLowerCase();
    return status === "running" || status === "starting" || status === "initializing" || status === "queued";
  };
  const hasPendingCappedRetry = (a) => Boolean(a && !isOwnerStopped(a) && (hasCappedRetryIntent(a.labels) || transportRetryLeads.has(a.id)));
  const isClosedQuotaLead = (a, quota = null) =>
    Boolean(a && !a.archivedAt && !isOwnerStopped(a) && a.status === "closed" && effectiveAgentRole({ labels: a.labels ?? {} }) === "lead" &&
      (Boolean(quota) || hasPendingCappedRetry(a)));

  // H1 running side: an owner-stopped lead whose cancellation failed or whose turn is still in-flight
  // must never run unmanaged past hard cap or quota. Cancel via the existing runner.cancelAgent path
  // with the lead's wake record (no owner authority), preserving vs.owner-stopped with no successor spawn or wake.
  async function readOwnerStoppedRunningLead(id, fallback) {
    const fetched = await readFreshAgent(id);
    if (fetched === undefined && id.startsWith("rn-")) return undefined;
    const fresh = fetched ?? (id.startsWith("rn-") ? null : fallback);
    const cached = live.get(id);
    if (stopped || !fresh || !canAutomate(id, fresh) || fresh.archivedAt || isRetiredRole(fresh.labels?.role) ||
        effectiveAgentRole(fresh) !== "lead" || !isOwnerStopped(fresh) || !isMidTurn(fresh) ||
        (cached && !canAutomate(id, cached))) return null;
    return fresh;
  }

  function isOwnerStoppedLeadOverQuota(fresh, quotaExhausted) {
    if (quotaExhausted) {
      if (typeof quotaExhausted === "object") {
        const qAgentId = String(quotaExhausted.agentId ?? "").trim();
        const leadPool = spawnFamily(fresh?.provider, fresh?.model);
        const qPool = String(quotaExhausted.pool ?? "").trim() || spawnFamily(quotaExhausted.provider, quotaExhausted.model);
        if ((!qAgentId || qAgentId === String(fresh.id).trim()) && (!leadPool || !qPool || qPool === leadPool)) {
          return true;
        }
      } else {
        return true;
      }
    }
    const resolvedHome = (typeof baseHome === "function" ? baseHome() : baseHome) || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
    const capsPath = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH || (baseHome ? join(resolvedHome, "capped-providers.json") : resolveCappedProvidersPath({}));
    const realCapFile = !baseHome && !process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH && isForbiddenRealHome(capsPath);
    let usageProviders = null;
    try {
      const liveQuota = liveQuotaUsage({ home: resolvedHome, now: now() });
      if (Array.isArray(liveQuota)) usageProviders = liveQuota;
    } catch { /* live quota optional */ }
    const capOpts = {
      now: now(),
      ...(capsPath && !isForbiddenRealHome(capsPath) ? { cappedProvidersPath: capsPath } : {}),
      ...(realCapFile ? { ignoreDiskCaps: true } : {}),
      ...(usageProviders ? { usageProviders } : {}),
    };
    return leadProviderCapped(fresh, capOpts, profilesPath)?.capped === true;
  }

  async function enforceOwnerStoppedRunningLead(agent, { quotaExhausted = null } = {}) {
    const fresh = await readOwnerStoppedRunningLead(agent.id, agent);
    if (fresh === undefined) return { stage: "stopped", triggered: false, transportError: true };
    if (!fresh) return null;
    if (isAsleep(fresh)) return { stage: "stopped", triggered: false, asleep: true };
    const { teamId, teamDef } = resolveTeamAndLane(fresh, rootDir);
    const { hardCapTokens } = loadLeadThresholds(teamDef || teamId, rootDir);
    const freshUsed = leadUsedTokens(fresh);
    const rawUsed = freshUsed > 0 ? freshUsed : leadUsedTokens(agent);
    const overHardCap = rawUsed >= hardCapTokens;
    const overQuota = isOwnerStoppedLeadOverQuota(fresh, quotaExhausted);
    if (!overHardCap && !overQuota) {
      return { stage: "stopped", triggered: false, usedTokens: rawUsed };
    }
    const reason = overHardCap ? "hard-cap" : "quota";
    if (typeof runner.cancelAgent !== "function") {
      return { stage: "stopped", triggered: false, reason, usedTokens: rawUsed };
    }
    const wake = mergeWakeFields(snapshotWake(fresh.id, fresh));
    try {
      await withWakeOrigins(snapshotWake(fresh.id, fresh), () => runner.cancelAgent(fresh.id, wake));
      return { stage: `stopped-${reason}-cancel`, triggered: true, cancelled: true, reason, usedTokens: rawUsed };
    } catch (err) {
      if (/is not running/i.test(String(err?.message ?? ""))) {
        return { stage: "stopped", triggered: false, reason, usedTokens: rawUsed };
      }
      console.warn(`[vibesquad] owner-stopped running lead cancel ${fresh.id} (${reason}): ${err?.message ?? err}`);
      return { stage: `stopped-${reason}-cancel`, triggered: false, cancelled: false, reason, usedTokens: rawUsed, error: err?.message ?? String(err) };
    }
  }

  // A handoff can message a successor or a worker. Recheck the initiating
  // Lead across coordinator awaits, independently of the destination.
  const leadSource = new AsyncLocalStorage();
  async function automationSnapshot(id, fallback, { allowClosed = false, quotaExit = false, distinguishTransient = false } = {}) {
    const fetched = await readFreshAgent(id);
    if (distinguishTransient && fetched === undefined && id.startsWith("rn-")) return undefined;
    const fresh = fetched ?? (id.startsWith("rn-") ? null : fallback);
    const cached = live.get(id);
    if (stopped || !canAutomate(id, fresh) || fresh.archivedAt || isOwnerStopped(fresh) || (!allowClosed && fresh.status === "closed") ||
        (allowClosed && (isRetiredRole(fresh.labels?.role) || (fresh.status === "closed" && !quotaExit && !hasPendingCappedRetry(fresh)))) ||
        (cached && (!canAutomate(id, cached) || isOwnerStopped(cached)))) return null;
    return fresh;
  }

  async function leadAction(run) {
    const store = leadSource.getStore();
    const source = store?.agent ?? store;
    const allowClosed = Boolean(store?.allowClosed);
    const quotaExit = Boolean(store?.quotaExit);
    const fresh = source && await automationSnapshot(source.id, source, { allowClosed, quotaExit, distinguishTransient: true });
    if (fresh === undefined) {
      throw Object.assign(new Error("runner unreachable while verifying lead automation source"), { code: "ECONNRESET" });
    }
    if (!fresh) throw new Error("Lead automation source no longer authorized");
    return withWakeOrigins(snapshotWake(source.id, fresh), run);
  }

  const coord =
    coordinator ??
    createLeadHandoffCoordinator({
      rootDir,
      baseHome,
      profilesPath,
      now,
      sharedSlots: true,
      setLabels: (id, labels, name) => runner.updateAgent(id, { ...(name ? { name } : {}), labels }),
      // idea-2821 labels-if (token-flag clears + key-only lead stamp writes), only when this runner client has it (as runner-hooks).
      ...(typeof runner.updateLabelsIf === "function" ? { clearLabelsIf: (id, op) => runner.updateLabelsIf(id, op) } : {}),
      sendMessage: (id, text, opts) => leadAction(() => runner.sendAgentPrompt(id, text, { ...opts, serverPing: true })),
      createAgent: (p) =>
        leadAction(() => runner.createAgent({
          config: p.config,
          initialPrompt: p.initialPrompt || p.prompt,
          labels: p.labels,
          ...(p.serverPing === true ? { serverPing: true } : {}),
          ...(p.env ? { env: p.env } : {}),
        })),
      compactStep: (agent, opts) => leadAction(() => runCompact(agent, opts)),
      compactCrossing,
      ...(hardCapCompactWaitMs !== undefined ? { hardCapCompactWaitMs } : {}),
      ...(cappedRetryMs !== undefined ? { cappedRetryMs } : {}),
      ...(cappedRetryMaxAttempts !== undefined ? { cappedRetryMaxAttempts } : {}),
      ...(cappedRetrySlowMs !== undefined ? { cappedRetrySlowMs } : {}),
      getWorkerTurn: async (id) => (await runner.fetchAgent(id))?.agent,
      listAgents: async () => [...live.values()],
      // idea-2910 r3 (M1): `live` is a cache of upserts; successor lookups (capped stamp, adoption) also read the runner's roster.
      ...(typeof runner.listAgents === "function" ? { listRosterAgents: () => runner.listAgents() } : {}),
      getAgent: async (id) => live.get(id) ?? (await runner.fetchAgent(id).catch((err) => { if (isAgentNotFoundError(err)) return null; throw err; }))?.agent ?? null,
      deleteHeartbeat: (id) => runner.deleteHeartbeat(id),
    });

  const workers =
    workerGuard ??
    createWorkerContextGuard({
      rootDir,
      baseHome,
    });

  // G1: Buddies over the cap whose restart waits for the open turn to end (turn_ended re-evaluates them, even if the idle upsert
  // landed while an earlier evaluation of the same agent was still running and was skipped by `busy`).
  const restartWaiting = new Set();
  const isBusyForRestart = (a) => Boolean(a && ((!isDeadForCompact(a) && !isIdleForCompact(a)) || a.queued));
  const isLiveBuddy = (a) =>
    Boolean(a && !a.archivedAt && a.status !== "closed" && !a.labels?.["vs.restarted-into"] && effectiveAgentRole(a) === "brainstorm");

  function otherLiveBuddyIn(roster, agent) {
    const { teamId, laneId } = resolveTeamAndLane(agent, rootDir);
    const topic = String(agent.labels?.topic ?? "").trim().toLowerCase();
    for (const other of roster) {
      if (!other?.id || other.id === agent.id || !isLiveBuddy(other)) continue;
      const o = resolveTeamAndLane(other, rootDir);
      const oTopic = String(other.labels?.topic ?? "").trim().toLowerCase();
      if (o.teamId === teamId && o.laneId === laneId && oTopic === topic) return true;
    }
    return false;
  }

  async function evaluateBuddy(agent, { recheck: isRecheck = false, afterCompactBelowCap = false } = {}) {
    let labels = agent.labels ?? {};
    if (labels["vs.restarted-into"] || restarted.has(agent.id) || cooldownTimers.has(agent.id) || retryTimers.has(agent.id)) return;
    const wasLive = live.has(agent.id);
    const goneOrStopped = () => stopped || (wasLive && !live.has(agent.id));
    const liveStop = () => { clearCooldownTimer(agent.id); clearRetryTimer(agent.id); restartWaiting.delete(agent.id); };
    const prefetched = isRecheck ? await readFreshAgent(agent.id) : null;
    if (isRecheck) {
      if (goneOrStopped()) return;
      if (prefetched && !isLiveBuddy(prefetched)) { liveStop(); return; }
      if (prefetched === null && agent.id.startsWith("rn-")) return;
      if (!prefetched && afterCompactBelowCap) return { compactedBelowCap: true };
      agent = prefetched ?? live.get(agent.id) ?? agent;
      if (!isLiveBuddy(agent) || !canAutomate(agent.id, agent)) return;
      if (isAsleep(agent)) { restartWaiting.delete(agent.id); return; }
      labels = agent.labels ?? {};
    }
    const used = leadUsedTokens(agent);
    const { compactTokens = BRAINSTORM_COMPACT_DEFAULT, restartTokens } = getBuddyThresholds(agent);
    // H3: Buddies follow the coordinator's rules: no 80k warning, compact in place at 150k, automatic restart only at 250k.
    // A failed compaction uses the same 10-minute retry and never falls through to a restart below restartTokens.
    if (used < restartTokens) {
      if (!canCompact(agent)) return;
      const plan = buddyCrossing.decide(agent, used, [compactTokens], { lifeCap: Infinity, nowMs: now() });
      if (plan.action === "rearm") {
        buddyCrossing.rearm(agent.id, plan.count);
        const patch = {
          ...plan.labels,
          ...(labels[COMPACT_ATTEMPT_AT_LABEL] ? { [COMPACT_ATTEMPT_AT_LABEL]: "" } : {}),
        };
        labels = { ...labels, ...patch };
        await runner.updateAgent(agent.id, { labels: patch }).catch((e) => console.warn(`[vibesquad] compact re-arm ${agent.id}: ${e?.message ?? e}`));
        return;
      }
      if (used < compactTokens || isDeadForCompact(agent) || plan.action !== "compact") return;
      if (compactPending.has(agent.id) || autoCompactPending.has(agent.id) || !isIdleForCompact(agent)) {
        restartWaiting.add(agent.id);
        return;
      }
      const attempt = latestCompactAttempt(labels, compactTokens);
      if (!(Number(labels[COMPACT_STAGE_LABEL]) > 0) && attempt.threshold === compactTokens && attempt.ms > 0 && now() - attempt.ms <= COMPACT_RETRY_COOLDOWN_MS) {
        return;
      }
      const attemptAt = formatCompactAttempt(new Date(now()).toISOString(), compactTokens);
      const { teamId, laneId } = resolveTeamAndLane(agent, rootDir);
      const fresh = await automationSnapshot(agent.id, agent);
      if (goneOrStopped() || !isLiveBuddy(fresh) || isAsleep(fresh)) return;
      if (!isIdleForCompact(fresh)) {
        restartWaiting.add(agent.id);
        return;
      }
      const res = await runCompact(fresh, {
        focus: BUDDY_COMPACT_FOCUS,
        cap: compactTokens,
        kind: "buddy",
        teamId,
        laneId,
        armed: true,
        labels: { ...plan.labels, [COMPACT_ATTEMPT_AT_LABEL]: attemptAt },
      }).catch(() => null);
      if (goneOrStopped()) return;
      if (compactBusy(res)) {
        restartWaiting.add(agent.id);
        return;
      }
      if (compactNotAttempted(res)) return { recheck: true };
      const managed = isManagedCompactResult(agent, res);
      if (res?.outcome === "ok") {
        if (managed && !ownsCompactAttempt(res)) return;
        buddyCrossing.record(agent.id, plan.cap, plan.count);
        restartWaiting.delete(agent.id);
        if (Number.isFinite(res.after) && res.after < restartTokens) return { compactedBelowCap: true };
        return;
      }
      const retryPatch = {
        [COMPACT_STAGE_LABEL]: "",
        [COMPACT_ATTEMPT_AT_LABEL]: attemptAt,
        ...(!managed && res?.uncounted && res?.rollback ? res.rollback : {}),
      };
      if (managed && !await writeWithAttemptPin(runner.updateLabelsIf?.bind(runner), agent.id, retryPatch, res)) return;
      buddyCrossing.rearm(agent.id, res?.uncounted ? Math.max(0, plan.count - 1) : plan.count);
      if (!managed) {
        await runner.updateAgent(agent.id, { labels: retryPatch }).catch((e) => console.warn(`[vibesquad] buddy compact retry clear ${agent.id}: ${e?.message ?? e}`));
      }
      return;
    }

    // >= restartTokens (default 250k): automatic restart (never while starting, mid-turn, or queued).
    if (isBusyForRestart(agent) || isBusyForRestart(live.get(agent.id))) { restartWaiting.add(agent.id); return; }
    const isRetry = restartRetried.has(agent.id);
    const nowSnap = await readFreshAgent(agent.id);
    if (goneOrStopped()) return;
    if (nowSnap === null && agent.id.startsWith("rn-")) return;
    const current = nowSnap ?? prefetched ?? live.get(agent.id) ?? agent;
    if (!canAutomate(agent.id, current)) return;
    if (!isLiveBuddy(current) || (live.has(agent.id) && !isLiveBuddy(live.get(agent.id)))) { liveStop(); return; }
    if (isAsleep(current)) { restartWaiting.delete(agent.id); return; }
    if (isBusyForRestart(current) || isBusyForRestart(live.get(agent.id))) { restartWaiting.add(agent.id); return; }
    const currentUsed = leadUsedTokens(current);
    const finalUsed = currentUsed > 0 ? currentUsed : used;
    const finalCap = getBuddyThresholds(current).restartTokens;
    if (finalUsed < finalCap) { restartWaiting.delete(agent.id); return; }
    if (isRetry) {
      if (typeof runner.fetchAgent === "function" && !nowSnap) { restartWaiting.delete(agent.id); return; }
      let roster = null;
      if (typeof runner.listAgents === "function") {
        try {
          const res = await runner.listAgents();
          if (Array.isArray(res)) roster = res;
        } catch {
          roster = null;
        }
        if (goneOrStopped()) return;
        const latest = live.get(agent.id);
        if (live.has(agent.id) && !isLiveBuddy(latest)) { liveStop(); return; }
        if (isBusyForRestart(latest)) { restartWaiting.add(agent.id); return; }
        if (!roster) { restartWaiting.delete(agent.id); return; }
      }
      if (otherLiveBuddyIn(roster ?? live.values(), current)) { restartWaiting.delete(agent.id); return; }
    }
    restartWaiting.delete(agent.id);
    restarted.add(agent.id);
    let res;
    let err = null;
    try {
      if (live.has(agent.id) && !canAutomate(agent.id, live.get(agent.id))) { restarted.delete(agent.id); return; }
      res = await withWakeOrigins(snapshotWake(agent.id, current), () =>
        restartBuddy({ agentId: agent.id, reason: "auto-token-limit", usedTokens: finalUsed, oldAgent: current }));
    } catch (e) {
      err = e;
    }
    if (!err && res?.skipped && res?.reason === "cooldown-active") {
      restarted.delete(agent.id);
      armCooldownTimer(agent.id, res.retryAfterMs);
      return;
    }
    const failed = Boolean(err) || res?.ok === false;
    if (!failed) return;
    const partial =
      Boolean(res?.newAgentId || res?.agent?.id || res?.spawned === true || res?.retired === true) ||
      Boolean(err?.newAgentId || err?.agent?.id || err?.spawned === true || err?.retired === true) ||
      !isLiveBuddy(current) ||
      (live.has(agent.id) && !isLiveBuddy(live.get(agent.id)));
    if (partial) {
      console.warn(`[vibesquad] buddy restart partial ${agent.id}: treating as done (${err ? (err?.message ?? err) : (res?.error ?? res?.reason ?? "ok:false")})`);
      return;
    }
    const detail = err ? (err?.message ?? String(err)) : (res?.error ?? res?.reason ?? "ok:false");
    if (!restartRetried.has(agent.id)) {
      restartRetried.add(agent.id);
      restarted.delete(agent.id);
      armRetryTimer(agent.id);
      return;
    }
    console.warn(`[vibesquad] buddy restart failed after retry ${agent.id}: ${detail}`);
  }

  // source "roster": a startup / reconnect seed. Leads and Buddies evaluate it as before; workers only observe it (old usage, idea-162 P0).
  function canAutomate(id, agent) {
    return agent && !restrictedSpawnMeta(agent) && mayWake(snapshotWake(id, agent));
  }

  async function evaluate(agent, opts = {}) {
    const { recheck: isRecheck = false, planRetry = false } = opts;
    if (planRetry && !isRecheck) {
      const id = agent.id;
      const prev = agent;
      const fresh = await readFreshAgent(id);
      if (stopped || !live.has(id)) return { role: "skip" };
      if (fresh === undefined && prev && hasPendingCappedRetry(prev) && !prev.archivedAt && !isRetiredRole(prev.labels?.role)) {
        // M2: transient runner read failure must not authorize a spawn on stale data,
        // nor drop bounded recheck while durable recovery intent is active.
        if (isAsleep(prev)) {
          asleepCappedRetry.add(id);
          syncWakeWatchers();
        } else if (canAutomate(id, prev)) {
          armCappedRetryTimer(id, cappedRetryFallbackMs);
        }
        return { role: "skip", transportError: true };
      }
      agent = fresh;
    }
    return withExactWakeOrigins(snapshotWake(agent?.id, agent), () => evaluateSnapshot(agent, opts));
  }

  async function evaluateSnapshot(agent, { source = "agent", recheck: isRecheck = false, afterCompactBelowCap = false, quotaExhausted = null, capSignal = false } = {}) {
    if (!agent?.id || agent.archivedAt) {
      if (agent?.id) {
        clearCappedRetryTimer(agent.id);
        clearAsleepCappedRetry(agent.id);
      }
      return { role: "skip" };
    }
    const allowClosedLeadQuota = isClosedQuotaLead(agent, quotaExhausted);
    if (agent.status === "closed" && !allowClosedLeadQuota) {
      clearCappedRetryTimer(agent.id);
      clearAsleepCappedRetry(agent.id);
      return { role: "skip" };
    }
    const role = allowClosedLeadQuota ? "lead" : effectiveAgentRole(agent);
    // B11a / L2: an asleep Squad gets no automated nudge, handoff, compaction or Buddy restart (nothing is killed).
    // A lead with durable capped-retry intent is tracked so waking the Squad re-arms recovery without waiting for restart.
    if (isAsleep(agent)) {
      clearCappedRetryTimer(agent.id);
      if (role === "lead" && hasPendingCappedRetry(agent) && !agent.archivedAt && !isRetiredRole(agent.labels?.role)) {
        asleepCappedRetry.add(agent.id);
        syncWakeWatchers();
      }
      return { role: "skip", asleep: true };
    }
    clearAsleepCappedRetry(agent.id);
    // The worker guard records metrics only, including for Review workers.
    if ((role === "lead" || role === "brainstorm") && !canAutomate(agent.id, agent)) {
      clearCappedRetryTimer(agent.id);
      return { role: "skip" };
    }
    if (role === "lead") {
      if (typeof runner.waitOwnerResumePending === "function") {
        await runner.waitOwnerResumePending(agent.id);
        if (stopped) return { role: "skip" };
      }
      if (isOwnerStopped(agent)) {
        transportRetryLeads.delete(agent.id);
        clearCappedRetryTimer(agent.id);
        clearCompactWaitTimer(agent.id);
        clearClaimTimer(agent.id);
        const stoppedResult = await enforceOwnerStoppedRunningLead(agent, { quotaExhausted });
        return stoppedResult ? { role, result: stoppedResult } : { role: "skip" };
      }
      // Includes hard-cap and claim timers, and orphaned predecessor retries.
      const fresh = await automationSnapshot(agent.id, agent, { allowClosed: allowClosedLeadQuota, quotaExit: Boolean(quotaExhausted) || transportRetryLeads.has(agent.id), distinguishTransient: true });
      if (fresh === undefined) {
        if ((hasPendingCappedRetry(agent) || quotaExhausted) && !agent.archivedAt && !isRetiredRole(agent.labels?.role) && canAutomate(agent.id, agent)) {
          armCappedRetryTimer(agent.id, cappedRetryFallbackMs);
        }
        return { role: "skip", transportError: true };
      }
      if (!fresh) {
        transportRetryLeads.delete(agent.id);
        clearCappedRetryTimer(agent.id);
        if (isMidTurn(agent)) {
          const stoppedResult = await enforceOwnerStoppedRunningLead(agent, { quotaExhausted });
          if (stoppedResult) return { role, result: stoppedResult };
        }
        return { role: "skip" };
      }
      if (fresh.status === "closed" && !quotaExhausted && !hasPendingCappedRetry(fresh)) {
        transportRetryLeads.delete(agent.id);
        clearCappedRetryTimer(agent.id);
        return { role: "skip" };
      }
      const retryingTransportQuota = !quotaExhausted && transportRetryLeads.has(agent.id);
      const wakeFromCapSignal = capSignal === true || (source === "roster" && hasCappedRetryIntent(fresh.labels));
      const evalOpts = (quotaExhausted || retryingTransportQuota || wakeFromCapSignal)
        ? {
            ...(quotaExhausted ? { quotaExit: true, quotaExhausted } : retryingTransportQuota ? { quotaExit: true } : {}),
            ...(wakeFromCapSignal ? { capSignal: true } : {}),
          }
        : undefined;
      const result = await leadSource.run({ agent: fresh, allowClosed: allowClosedLeadQuota, quotaExit: Boolean(quotaExhausted) || retryingTransportQuota }, () =>
        withWakeOrigins(snapshotWake(agent.id, fresh), () => coord.evaluateLead(agent, evalOpts)));
      if (result?.retryLabels) {
        const cur = live.get(agent.id);
        if (cur) live.set(agent.id, { ...cur, labels: { ...(cur.labels ?? {}), ...result.retryLabels } });
      }
      // idea-2910 r3 (H1): a capped stamp claimed elsewhere (another process, or this one before a restart) is kept while its spawn
      // may still create. A capped lead sends no upserts of its own, so it is re-checked once that claim window is up.
      if (result?.claimPending && Number.isFinite(result.recheckInMs)) armClaimTimer(agent.id, result.recheckInMs);
      const latest = live.get(agent.id) ?? fresh;
      const latestLabels = result?.retryLabels
        ? { ...(latest?.labels ?? {}), ...result.retryLabels }
        : latest?.labels;
      if (result?.cappedRetryPending && Number.isFinite(result.recheckInMs)) {
        if (result.transportError && !hasCappedRetryIntent(latestLabels)) transportRetryLeads.add(agent.id);
        else transportRetryLeads.delete(agent.id);
        armCappedRetryTimer(agent.id, result.recheckInMs);
      } else {
        transportRetryLeads.delete(agent.id);
        // rn-abc539a540a5 M1: never drop the retry timer while durable capped-retry intent still remains on an
        // automatable lead (e.g. a non-quota retry refusal or CAS race that left retry labels intact).
        const retryState = parseCappedRetryState(latestLabels);
        const preserveDurableRetry = Boolean(
          retryState &&
          latest &&
          !latest.archivedAt &&
          !isRetiredRole(latest.labels?.role) &&
          !isOwnerStopped(latest) &&
          !result?.triggered &&
          !result?.claimPending &&
          !result?.successorId &&
          !result?.supersededBy &&
          !result?.inFlight &&
          result?.stage !== "stopped" &&
          result?.stage !== "retired"
        );
        if (preserveDurableRetry && isAsleep(latest)) {
          clearCappedRetryTimer(agent.id);
          asleepCappedRetry.add(agent.id);
          syncWakeWatchers();
        } else if (preserveDurableRetry && canAutomate(agent.id, latest)) {
          const remainingMs = Number.isFinite(retryState.nextMs) && retryState.nextMs > now()
            ? retryState.nextMs - now()
            : cappedRetryFallbackMs;
          armCappedRetryTimer(agent.id, remainingMs);
        } else {
          clearCappedRetryTimer(agent.id);
        }
      }
      // Re-check after an active compaction wait or the grace period for a fresh usage reading.
      const waitKind = result?.hardCapWaiting ? "hard-cap" : result?.postCompactWaiting ? "post-compact" : null;
      if (waitKind && Number.isFinite(result.recheckInMs)) armCompactWaitTimer(agent.id, waitKind, result.recheckInMs);
      else clearCompactWaitTimer(agent.id);
      return { role, result };
    }
    if (role === "brainstorm") return { role, result: await evaluateBuddy(agent, { recheck: isRecheck, afterCompactBelowCap }) };
    if (role === "worker" || role === "digest") {
      return { role, result: source === "roster" ? workers.observeWorker(agent) : await workers.evaluateWorker(agent) };
    }
    return { role };
  }

  // r16: runner read inside evaluateBuddy decides; live is only for busy state and presence.
  const recheck = new Set();
  const leadRecheck = new Set(); // idea-2910 r2: leads to re-run once their busy evaluation ends (lost capped successor)
  const pendingLeadQuota = new Map(); // agentId -> quotaExhausted payload queued while an earlier evaluation is in flight
  const pendingLeadCapSignal = new Set(); // agentId queued for cap-signal recheck while an earlier evaluation is in flight
  function runEvaluate(agent, source, opts) {
    if (stopped) return;
    busy.add(agent.id);
    let compactedBelowCap = false;
    let planRetry = false;
    evaluate(agent, { source, ...opts })
      .then((out) => {
        compactedBelowCap = out?.result?.compactedBelowCap === true;
        // One fresh read per skipped plan, coalesced with any concurrent idle edge or token jump.
        if (!out?.result?.recheck || opts?.planRetry || stopped) return;
        recheck.add(agent.id);
        if (out.role === "lead") leadRecheck.add(agent.id);
        planRetry = true;
      })
      .catch((e) => {
        console.warn(`[vibesquad] token watch ${agent.id}: ${e?.message ?? e}`);
        if (!stopped && isRunnerTransportError(e)) {
          const cur = live.get(agent.id) ?? agent;
          if (cur && hasCappedRetryIntent(cur.labels) && !cur.archivedAt && !isRetiredRole(cur.labels?.role)) {
            if (isAsleep(cur)) {
              asleepCappedRetry.add(agent.id);
              syncWakeWatchers();
            } else if (canAutomate(agent.id, cur)) {
              armCappedRetryTimer(agent.id, cappedRetryFallbackMs);
            }
          }
        }
      })
      .finally(() => {
        busy.delete(agent.id);
        if (stopped) return;
        const retry = leadRecheck.delete(agent.id);
        const cur = recheck.delete(agent.id) ? live.get(agent.id) : null;
        if (!cur) { pendingLeadQuota.delete(agent.id); pendingLeadCapSignal.delete(agent.id); return; }
        if (retry) {
          const queuedQuota = pendingLeadQuota.get(agent.id);
          pendingLeadQuota.delete(agent.id);
          const queuedCapSignal = pendingLeadCapSignal.delete(agent.id);
          runEvaluate(cur, "agent", { planRetry, ...(queuedQuota ? { quotaExhausted: queuedQuota } : {}), ...(queuedCapSignal ? { capSignal: true } : {}) });
          return;
        }
        if (isLiveBuddy(cur) && !restarted.has(cur.id) && !cooldownTimers.has(cur.id) && !retryTimers.has(cur.id)) {
          // Only a newer Buddy upsert may stand in for a failed plan refresh.
          runEvaluate(cur, "agent", { planRetry, recheck: !planRetry || cur !== agent, afterCompactBelowCap: compactedBelowCap });
        }
      });
  }

  // idea-2910 r2 (H1): a capped lead (handoff-capped) waits on its successor and sends no upserts of its own (its turns fail on the
  // quota wall). When that successor is removed, archived or retired before it took over, the predecessor is evaluated now: its
  // stamp is orphaned and evaluateLead clears it and hands off again (instead of the lead idling stranded until some later upsert).
  function reviveCappedPredecessor(succ, removed) {
    const fromId = String(succ?.labels?.["vs.handoff-from"] ?? "").trim();
    if (!fromId || fromId === succ.id || !canAutomate(succ.id, succ)) return;
    if (!removed && !succ.archivedAt && !isRetiredAgent(succ) && effectiveAgentRole(succ) === "lead") return;
    const pred = live.get(fromId);
    if (!pred || pred.archivedAt || isOwnerStopped(pred) || (effectiveAgentRole(pred) !== "lead" && !isClosedQuotaLead(pred)) || pred.labels?.[CAPPED_HANDOFF_LABEL] !== "1") return;
    if (busy.has(fromId)) { recheck.add(fromId); leadRecheck.add(fromId); return; }
    runEvaluate(pred, "agent");
  }
  // Re-evaluate a lead after a bounded compaction wait, even if it sends no new upserts.
  const compactWaitTimers = new Map();
  function clearCompactWaitTimer(id, kind) {
    const pending = compactWaitTimers.get(id);
    if (pending && (!kind || pending.kind === kind)) {
      clearTimeout(pending.timer);
      compactWaitTimers.delete(id);
    }
  }
  function recheckHardCap(id) {
    const a = live.get(id);
    if (!a || a.archivedAt) return;
    if (busy.has(id)) { recheck.add(id); leadRecheck.add(id); } else runEvaluate(a, "agent");
  }
  function armCompactWaitTimer(id, kind, ms) {
    if (stopped) return;
    const delay = Math.max(10, ms);
    const dueAt = performance.now() + delay;
    const pending = compactWaitTimers.get(id);
    if (pending?.kind === kind && pending.dueAt <= dueAt) return;
    clearCompactWaitTimer(id);
    const timer = setTimeout(() => {
      compactWaitTimers.delete(id);
      recheckHardCap(id);
    }, delay);
    timer.unref?.();
    compactWaitTimers.set(id, { timer, kind, dueAt });
  }
  const recordedBuddyAutoCompactSeq = new Map();
  // A manual /compact can run outside compactPending or replay after its timeout.
  const isNativeAuto = ev => !compactPending.has(ev.agentId) && typeof ev.trigger === "string" && ev.trigger.trim().toLowerCase() === "auto";
  async function onAutoCompactEvent(id, ev, { failed = false } = {}) {
    const fresh = await withoutWakeOrigins(() => automationSnapshot(id, live.get(id)));
    if (!fresh) return;
    return withExactWakeOrigins(mergeWakeFields(snapshotWake(id, fresh), live.get(id), ev), () =>
      canAutomate(id, fresh) && recordCompact(id, ev, failed, fresh));
  }

  async function recordCompact(id, ev, failed, fresh) {
    const role = effectiveAgentRole(fresh);
    if (role === "lead" && typeof coord.recordAutoCompact === "function") {
      const rec = await coord.recordAutoCompact(fresh, {
        before: ev.before,
        after: ev.after,
        trigger: ev.trigger,
        durationMs: ev.durationMs,
        seq: ev.seq,
        failed,
        error: ev.error,
      });
      if (rec?.labels) {
        const cur = live.get(id) ?? fresh;
        live.set(id, { ...cur, labels: { ...(cur.labels ?? {}), ...rec.labels } });
      }
      if (failed || rec?.outcome === "still-over") {
        const next = live.get(id) ?? fresh;
        if (busy.has(id)) { leadRecheck.add(id); recheck.add(id); }
        else runEvaluate(next, "agent");
      }
      return;
    }
    if (role === "brainstorm" && !failed) {
      if (Number.isInteger(ev.seq)) {
        const prev = recordedBuddyAutoCompactSeq.get(id);
        if (prev !== undefined && ev.seq <= prev) return;
        recordedBuddyAutoCompactSeq.set(id, ev.seq);
      }
      const { compactTokens = BRAINSTORM_COMPACT_DEFAULT } = getBuddyThresholds(fresh);
      const beforeTokens = Number.isFinite(ev.before) ? ev.before : leadUsedTokens(fresh);
      const afterTokens = Number.isFinite(ev.after) ? ev.after : undefined;
      const outcome = afterTokens === undefined ? "unknown" : (afterTokens >= compactTokens ? "still-over" : "ok");
      const st = buddyCrossing.state(fresh, [compactTokens]);
      const nextCount = st.count + 1;
      buddyCrossing.record(id, compactTokens, nextCount);
      const attemptIso = new Date(now()).toISOString();
      const patch = {
        [COMPACTED_AT]: attemptIso,
        [COMPACT_ATTEMPT_AT_LABEL]: formatCompactAttempt(attemptIso, compactTokens),
        [COMPACT_STAGE_LABEL]: String(compactTokens),
        [COMPACT_COUNT_LABEL]: String(nextCount),
      };
      if (outcome === "ok") {
        restartWaiting.delete(id);
      }
      const cur = live.get(id) ?? fresh;
      live.set(id, { ...cur, labels: { ...(cur.labels ?? {}), ...patch } });
      await runner.updateAgent(id, { labels: patch }).catch((e) => console.warn(`[vibesquad] buddy auto-compact ${id}: ${e?.message ?? e}`));
      const { teamId, laneId } = resolveTeamAndLane(fresh, rootDir);
      const ms = Number.isFinite(ev.durationMs) && ev.durationMs >= 0 ? Math.round(ev.durationMs) : 0;
      const trig = String(ev.trigger || "auto").replace(/\s+/g, "_").slice(0, 32);
      try {
        appendVsLogEntry({
          teamId,
          laneId,
          agent: id,
          type: "metric",
          text: `compact-step buddy agent=${id} outcome=${outcome} before=${beforeTokens || "?"} after=${afterTokens ?? "?"} cap=${compactTokens} ms=${ms} reason=${trig} attempts=1`,
        }, baseHome);
      } catch { /* logging never blocks */ }
    }
  }
  // idea-2910 r3 (H1): re-evaluate a capped lead whose stamp was claimed elsewhere once the claim window is up.
  const claimTimers = new Map();
  function clearClaimTimer(id) {
    const t = claimTimers.get(id);
    if (t) {
      clearTimeout(t);
      claimTimers.delete(id);
    }
  }
  function armClaimTimer(id, ms) {
    if (claimTimers.has(id)) return;
    const t = setTimeout(() => {
      claimTimers.delete(id);
      const a = live.get(id);
      if (!a || a.archivedAt) return;
      if (busy.has(id)) { recheck.add(id); leadRecheck.add(id); } else runEvaluate(a, "agent");
    }, Math.max(1000, ms));
    t.unref?.();
    claimTimers.set(id, t);
  }
  // M1 / idea-4689: automatic re-evaluation after all-capped refusal, driven by existing cap reset signals
  // (nextResetAt timers + capped-providers.json / limits.jsonl changes) with bounded low-frequency fallback.
  const cappedRetryFallbackMs = Number.isFinite(cappedRetryMs) && cappedRetryMs > 0 ? cappedRetryMs : CAPPED_RETRY_MS;
  const wakeCheckIntervalMs = Number.isFinite(sleepWakeCheckMs) && sleepWakeCheckMs > 0 ? sleepWakeCheckMs : cappedRetryFallbackMs;
  const cappedRetryTimers = new Map(); // id -> { timer, dueAt }
  const transportRetryLeads = new Set(); // id of leads whose verified quota exit hit a transport error before retry labels could be written
  const capSignalWatchers = new Map(); // dir -> fs.FSWatcher
  let capSignalDebounceTimer = null;
  // L2: leads whose durable capped-retry recovery was paused by Squad sleep; re-armed when the Squad wakes.
  const asleepCappedRetry = new Set();
  const wakeWatchers = new Map(); // dir -> fs.FSWatcher
  let wakeDebounceTimer = null;
  let wakeCheckTimer = null;
  function closeWakeWatchers() {
    if (wakeDebounceTimer) {
      clearTimeout(wakeDebounceTimer);
      wakeDebounceTimer = null;
    }
    if (wakeCheckTimer) {
      clearTimeout(wakeCheckTimer);
      wakeCheckTimer = null;
    }
    for (const w of wakeWatchers.values()) {
      try { w.close(); } catch { /* best effort */ }
    }
    wakeWatchers.clear();
  }
  function clearAsleepCappedRetry(id) {
    if (asleepCappedRetry.delete(id) && asleepCappedRetry.size === 0) closeWakeWatchers();
  }
  function checkAsleepCappedRetries() {
    if (stopped || asleepCappedRetry.size === 0) {
      closeWakeWatchers();
      return;
    }
    for (const id of [...asleepCappedRetry]) {
      const a = live.get(id);
      if (!a || a.archivedAt || isRetiredRole(a.labels?.role) || !hasCappedRetryIntent(a.labels)) {
        asleepCappedRetry.delete(id);
        continue;
      }
      if (!isAsleep(a)) {
        asleepCappedRetry.delete(id);
        if (busy.has(id)) {
          recheck.add(id);
          leadRecheck.add(id);
          pendingLeadCapSignal.add(id);
        } else {
          runEvaluate(a, "agent", { planRetry: typeof runner.fetchAgent === "function", capSignal: true });
        }
      }
    }
    if (asleepCappedRetry.size === 0) closeWakeWatchers();
    else armWakeCheckTimer();
  }
  function scheduleWakeRecheck() {
    if (stopped || asleepCappedRetry.size === 0 || wakeDebounceTimer) return;
    const delay = Math.max(10, Number.isFinite(capSignalDebounceMs) ? capSignalDebounceMs : 200);
    wakeDebounceTimer = setTimeout(() => {
      wakeDebounceTimer = null;
      checkAsleepCappedRetries();
    }, delay);
    wakeDebounceTimer.unref?.();
  }
  function armWakeCheckTimer() {
    if (stopped || asleepCappedRetry.size === 0 || wakeCheckTimer) return;
    const delay = Math.max(10, Math.ceil(wakeCheckIntervalMs));
    wakeCheckTimer = setTimeout(() => {
      wakeCheckTimer = null;
      checkAsleepCappedRetries();
    }, delay);
    wakeCheckTimer.unref?.();
  }
  function syncWakeWatchers() {
    if (stopped || asleepCappedRetry.size === 0) {
      closeWakeWatchers();
      return;
    }
    armWakeCheckTimer();
    if (!watchCapSignals) return;
    const resolvedHome = (typeof baseHome === "function" ? baseHome() : baseHome) || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
    const targets = [];
    try {
      const teamsPath = resolveTeamsFilePath(rootDir);
      if (teamsPath && !isForbiddenRealHome(teamsPath)) {
        targets.push({ dir: dirname(teamsPath), files: new Set([basename(teamsPath)]) });
      }
    } catch { /* teams path optional */ }
    const schedDir = join(resolvedHome, "studio-scheduler");
    if (!isForbiddenRealHome(schedDir)) {
      targets.push({ dir: schedDir, files: new Set(["state.json"]) });
    }
    for (const { dir, files } of targets) {
      if (wakeWatchers.has(dir) || !existsSync(dir)) continue;
      try {
        const watcher = fsWatch(dir, (_ev, filename) => {
          if (stopped || asleepCappedRetry.size === 0) return;
          if (!filename || files.has(String(filename))) scheduleWakeRecheck();
        });
        watcher.on?.("error", () => {
          try { watcher.close(); } catch { /* best effort */ }
          wakeWatchers.delete(dir);
        });
        watcher.unref?.();
        wakeWatchers.set(dir, watcher);
      } catch { /* fs.watch unavailable; bounded timer remains active */ }
    }
  }
  // L1 / L4: explicit lead stop (cancel) or completed turn cancels durable capped-retry intent across restarts.
  async function cancelLeadCappedRetry(id, agent, what = "capped retry clear (cancelled)") {
    transportRetryLeads.delete(id);
    clearCappedRetryTimer(id);
    clearAsleepCappedRetry(id);
    pendingLeadQuota.delete(id);
    pendingLeadCapSignal.delete(id);
    if (typeof coord.clearCappedRetryState === "function") coord.clearCappedRetryState(id);
    const target = agent ?? live.get(id);
    const retryState = parseCappedRetryState(target?.labels);
    if (!retryState) return false;
    const clearPatch = {
      [CAPPED_RETRY_AT_LABEL]: "",
      [CAPPED_RETRY_COUNT_LABEL]: "",
      [CAPPED_RETRY_NEXT_LABEL]: "",
    };
    const cur = live.get(id);
    if (cur) live.set(id, { ...cur, labels: { ...(cur.labels ?? {}), ...clearPatch } });
    if (typeof runner.updateLabelsIf === "function") {
      const res = await runner.updateLabelsIf(id, {
        labels: clearPatch,
        ifLabels: {
          [CAPPED_RETRY_AT_LABEL]: [retryState.at],
          [CAPPED_RETRY_COUNT_LABEL]: [String(target.labels?.[CAPPED_RETRY_COUNT_LABEL] ?? "").trim()],
          [CAPPED_RETRY_NEXT_LABEL]: [String(target.labels?.[CAPPED_RETRY_NEXT_LABEL] ?? "").trim()],
        },
      }).catch((e) => {
        console.warn(`[vibesquad] ${what} ${id}: ${e?.message ?? e}`);
        return null;
      });
      return Boolean(res?.applied);
    }
    if (typeof runner.updateAgent === "function") {
      await runner.updateAgent(id, { labels: clearPatch }).catch((e) => {
        console.warn(`[vibesquad] ${what} ${id}: ${e?.message ?? e}`);
      });
      return true;
    }
    return false;
  }
  function closeCapSignalWatchers() {
    if (capSignalDebounceTimer) {
      clearTimeout(capSignalDebounceTimer);
      capSignalDebounceTimer = null;
    }
    for (const w of capSignalWatchers.values()) {
      try { w.close(); } catch { /* best effort */ }
    }
    capSignalWatchers.clear();
  }
  function scheduleCapSignalRecheck() {
    if (stopped || cappedRetryTimers.size === 0 || capSignalDebounceTimer) return;
    const delay = Math.max(10, Number.isFinite(capSignalDebounceMs) ? capSignalDebounceMs : 200);
    capSignalDebounceTimer = setTimeout(() => {
      capSignalDebounceTimer = null;
      if (stopped || cappedRetryTimers.size === 0) return;
      for (const id of [...cappedRetryTimers.keys()]) {
        const a = live.get(id);
        if (!a || a.archivedAt) { clearCappedRetryTimer(id); continue; }
        if (busy.has(id)) { recheck.add(id); leadRecheck.add(id); pendingLeadCapSignal.add(id); }
        else runEvaluate(a, "agent", { planRetry: typeof runner.fetchAgent === "function", capSignal: true });
      }
    }, delay);
    capSignalDebounceTimer.unref?.();
  }
  function syncCapSignalWatchers() {
    if (!watchCapSignals || stopped || cappedRetryTimers.size === 0) {
      closeCapSignalWatchers();
      return;
    }
    const resolvedHome = (typeof baseHome === "function" ? baseHome() : baseHome) || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
    const capsPath = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH || (baseHome ? join(resolvedHome, "capped-providers.json") : resolveCappedProvidersPath({}));
    const targetMap = new Map();
    const addTarget = (dir, file) => {
      if (!dir || isForbiddenRealHome(join(dir, file))) return;
      let files = targetMap.get(dir);
      if (!files) {
        files = new Set();
        targetMap.set(dir, files);
      }
      files.add(file);
    };
    if (capsPath && !isForbiddenRealHome(capsPath)) {
      addTarget(dirname(capsPath), basename(capsPath));
    }
    const slotsPath = join(resolvedHome, "dispatch-slots.json");
    addTarget(dirname(slotsPath), basename(slotsPath));
    const limitsDir = join(resolvedHome, "runner");
    if (!isForbiddenRealHome(limitsDir)) {
      addTarget(limitsDir, "limits.jsonl");
      addTarget(limitsDir, "limits-checked.json");
    }
    for (const [dir, files] of targetMap) {
      if (capSignalWatchers.has(dir) || !existsSync(dir)) continue;
      try {
        const watcher = fsWatch(dir, (_ev, filename) => {
          if (stopped || cappedRetryTimers.size === 0) return;
          if (!filename || files.has(String(filename))) scheduleCapSignalRecheck();
        });
        watcher.on?.("error", () => {
          try { watcher.close(); } catch { /* best effort */ }
          capSignalWatchers.delete(dir);
        });
        watcher.unref?.();
        capSignalWatchers.set(dir, watcher);
      } catch { /* fs.watch unavailable; timer fallback remains active */ }
    }
  }
  function clearCappedRetryTimer(id) {
    const pending = cappedRetryTimers.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      cappedRetryTimers.delete(id);
    }
    if (cappedRetryTimers.size === 0) closeCapSignalWatchers();
  }
  function armCappedRetryTimer(id, ms) {
    if (stopped) return;
    const delay = Math.max(10, Math.ceil(ms));
    const dueAt = now() + delay;
    const pending = cappedRetryTimers.get(id);
    if (pending && pending.dueAt <= dueAt) {
      syncCapSignalWatchers();
      return;
    }
    if (pending) {
      clearTimeout(pending.timer);
      cappedRetryTimers.delete(id);
    }
    const timer = setTimeout(() => {
      cappedRetryTimers.delete(id);
      if (stopped) { closeCapSignalWatchers(); return; }
      const a = live.get(id);
      if (!a || a.archivedAt) {
        if (cappedRetryTimers.size === 0) closeCapSignalWatchers();
        return;
      }
      if (busy.has(id)) { recheck.add(id); leadRecheck.add(id); }
      else runEvaluate(a, "agent", { planRetry: typeof runner.fetchAgent === "function" });
    }, delay);
    timer.unref?.();
    cappedRetryTimers.set(id, { timer, dueAt });
    syncCapSignalWatchers();
  }
  // Retry a Buddy whose auto-restart was skipped for lane cooldown once the remaining cooldown elapses.
  const cooldownTimers = new Map();
  function clearCooldownTimer(id) {
    const t = cooldownTimers.get(id);
    if (t) {
      clearTimeout(t);
      cooldownTimers.delete(id);
    }
  }
  function armCooldownTimer(id, ms) {
    clearCooldownTimer(id);
    const delay = Math.max(10, Number.isFinite(ms) ? ms : cooldownRetryMs) + 50;
    const t = setTimeout(() => {
      cooldownTimers.delete(id);
      const a = live.get(id);
      if (!isLiveBuddy(a)) return;
      if (busy.has(id)) { restartWaiting.add(id); recheck.add(id); } else runEvaluate(a, "agent");
    }, delay);
    t.unref?.();
    cooldownTimers.set(id, t);
  }
  // Retry once after backoff when a Buddy auto-restart throws or returns ok:false (non-cooldown).
  const retryTimers = new Map();
  function clearRetryTimer(id) {
    const t = retryTimers.get(id);
    if (t) {
      clearTimeout(t);
      retryTimers.delete(id);
    }
  }
  function armRetryTimer(id) {
    clearRetryTimer(id);
    const delay = Math.max(10, Number.isFinite(restartRetryMs) ? restartRetryMs : 5_000);
    const t = setTimeout(() => {
      retryTimers.delete(id);
      const a = live.get(id);
      if (!isLiveBuddy(a)) return;
      if (busy.has(id)) { restartWaiting.add(id); recheck.add(id); } else runEvaluate(a, "agent");
    }, delay);
    t.unref?.();
    retryTimers.set(id, t);
  }

  const stop = runner.subscribeEvents((ev) => {
    const leadQuotaExit =
      ev.kind === "turn_ended" && ev.outcome?.kind === "failed"
        ? (ev.outcome.error?.quotaExhausted || (ev.outcome.error?.quota === true ? true : null))
        : null;
    const isLeadEventAgent = (a) => effectiveAgentRole(a) === "lead" || isClosedQuotaLead(a, leadQuotaExit);
    const agents =
      ev.kind === "roster"
        ? ev.agents ?? []
        : ev.kind === "agent" && ev.agent
          ? [ev.agent]
          : ev.kind === "turn_ended" && ev.agent?.id && (restartWaiting.has(ev.agent.id) || isLeadEventAgent(ev.agent))
            ? [ev.agent]
            : ev.kind === "turn_ended" && ev.agentId && isLeadEventAgent(live.get(ev.agentId))
              ? [live.get(ev.agentId)]
            : [];
    if (ev.kind === "remove") {
      const gone = live.get(ev.agentId);
      live.delete(ev.agentId);
      restartWaiting.delete(ev.agentId);
      pendingLeadQuota.delete(ev.agentId);
      pendingLeadCapSignal.delete(ev.agentId);
      autoCompactPending.delete(ev.agentId);
      recordedBuddyAutoCompactSeq.delete(ev.agentId);
      if (typeof coord.clearLeadAutoCompactState === "function") coord.clearLeadAutoCompactState(ev.agentId);
      clearCompactWaitTimer(ev.agentId);
      clearClaimTimer(ev.agentId);
      transportRetryLeads.delete(ev.agentId);
      clearCappedRetryTimer(ev.agentId);
      clearAsleepCappedRetry(ev.agentId);
      clearCooldownTimer(ev.agentId);
      clearRetryTimer(ev.agentId);
      if (gone && mayWake(ev)) reviveCappedPredecessor(gone, true);
    }
    if ((ev.kind === "cancel" || (ev.kind === "timeline" && ev.type === "cancel")) && ev.agentId) {
      const row = live.get(ev.agentId) ?? ev.agent;
      if (row && (effectiveAgentRole(row) === "lead" || hasCappedRetryIntent(row.labels))) {
        cancelLeadCappedRetry(ev.agentId, row, "capped retry clear (cancelled)").catch((e) =>
          console.warn(`[vibesquad] cancel capped-retry ${ev.agentId}: ${e?.message ?? e}`),
        );
      }
    }
    if (ev.kind === "timeline" && ["input", "compacting", "compacted"].includes(ev.type)) {
      const row = live.get(ev.agentId);
      if (row) live.set(ev.agentId, { ...row, ...mergeWakeFields(row, ev) });
    }
    if (ev.kind === "timeline" && ev.type === "compacting" && ev.agentId) {
      if (ev.active === true) {
        autoCompactPending.set(ev.agentId, Date.now());
      } else {
        autoCompactPending.delete(ev.agentId);
        const waiting = compactWaitTimers.get(ev.agentId)?.kind === "hard-cap";
        clearCompactWaitTimer(ev.agentId, "hard-cap");
        if (ev.result === "failed" && isNativeAuto(ev)) {
          onAutoCompactEvent(ev.agentId, ev, { failed: true }).catch((e) => console.warn(`[vibesquad] auto-compact failed ${ev.agentId}: ${e?.message ?? e}`));
        } else if (ev.result === "failed" && waiting && !compactPending.has(ev.agentId)) {
          // Manual and legacy untagged failures release the hard-cap wait without spending an auto retry.
          const lead = live.get(ev.agentId);
          if (lead) {
            const { teamId, laneId } = resolveTeamAndLane(lead, rootDir);
            const beforeTokens = Number.isFinite(ev.before) ? ev.before : leadUsedTokens(lead);
            const source = ev.trigger === "manual" ? "manual" : "unknown";
            const reason = String(ev.error || "failed").replace(/\s+/g, "_").slice(0, 40);
            runner.updateAgent(lead.id, { labels: { [COMPACT_OUTCOME_LABEL]: "failed" } })
              .catch(e => console.warn(`[vibesquad] compact outcome ${lead.id}: ${e?.message ?? e}`));
            try {
              appendVsLogEntry({ teamId, laneId, agent: lead.id, type: "metric",
                text: `compact-step lead agent=${lead.id} outcome=failed before=${beforeTokens} after=? reason=${source}-${reason}` }, baseHome);
            } catch { /* logging never blocks */ }
          }
          recheckHardCap(ev.agentId);
        }
      }
    }
    if (ev.kind === "timeline" && ev.type === "compacted" && ev.agentId) {
      autoCompactPending.delete(ev.agentId);
      clearCompactWaitTimer(ev.agentId, "hard-cap");
      // L2 (bug-3849f): distinguish CLI auto-compaction (trigger="auto") from VS's own /compact (trigger="manual")
      // so a manual compacted event replayed after a reconnect + compact-step timeout is not counted twice.
      if (isNativeAuto(ev)) {
        onAutoCompactEvent(ev.agentId, ev).catch((e) => console.warn(`[vibesquad] auto-compact record ${ev.agentId}: ${e?.message ?? e}`));
      }
    }
    if (ev.kind === "turn_ended" && ev.agentId) {
      autoCompactPending.delete(ev.agentId);
    }
    const source = ev.kind === "roster" ? "roster" : "agent";
    // idea-2910 r2: a roster replay (server restart) lands whole before any evaluation reads `live`: a capped lead evaluated ahead
    // of its successor's row would read its stamp as orphaned and hand off a second time.
    const previousLive = source === "roster" ? new Map(live) : live;
    if (source === "roster") for (const agent of agents) if (agent?.id) live.set(agent.id, agent);
    for (const row of agents) {
      if (!row?.id) continue;
      // The fetch can already describe the next turn. Preserve the event
      // stamp as well, including when a timer later reads the cached row.
      const agent = ev.kind === "roster" ? row : {
        ...row, ...mergeWakeFields(snapshotWake(ev.agentId ?? row.id, row), ev),
      };
      const previous = previousLive.get(agent.id);
      live.set(agent.id, agent);
      if (!isLiveBuddy(agent)) {
        clearCooldownTimer(agent.id);
        clearRetryTimer(agent.id);
      }
      reviveCappedPredecessor(agent, false);
      if (isOwnerStopped(agent)) {
        clearCompactWaitTimer(agent.id);
        clearClaimTimer(agent.id);
        cancelLeadCappedRetry(agent.id, agent, "capped retry clear (owner-stopped)").catch((e) =>
          console.warn(`[vibesquad] owner-stopped capped-retry ${agent.id}: ${e?.message ?? e}`),
        );
        if (effectiveAgentRole(agent) !== "lead" || agent.archivedAt || isRetiredRole(agent.labels?.role) || !isMidTurn(agent)) {
          continue;
        }
        if (busy.has(agent.id)) {
          if (leadQuotaExit) {
            pendingLeadQuota.set(agent.id, leadQuotaExit);
            recheck.add(agent.id);
            leadRecheck.add(agent.id);
          } else if (!isOwnerStopped(previous) || leadUsedTokens(agent) > leadUsedTokens(previous)) {
            recheck.add(agent.id);
            leadRecheck.add(agent.id);
          }
          continue;
        }
        runEvaluate(live.get(agent.id) ?? agent, source, leadQuotaExit ? { quotaExhausted: leadQuotaExit } : undefined);
        continue;
      }
      const isLeadQuota = Boolean(leadQuotaExit && isLeadEventAgent(agent));
      let cancelledLeadRetry = false;
      if (ev.kind === "turn_ended" && !isLeadQuota) {
        pendingLeadQuota.delete(agent.id);
        if (ev.outcome?.kind === "cancelled") {
          cancelledLeadRetry = hasCappedRetryIntent(agent.labels);
          cancelLeadCappedRetry(agent.id, agent, "capped retry clear (cancelled)").catch((e) =>
            console.warn(`[vibesquad] cancel capped-retry ${agent.id}: ${e?.message ?? e}`),
          );
        } else if (ev.outcome?.kind === "completed") {
          cancelLeadCappedRetry(agent.id, agent, "capped retry clear (turn completed)").catch((e) =>
            console.warn(`[vibesquad] completed capped-retry ${agent.id}: ${e?.message ?? e}`),
          );
        }
      }
      if (cancelledLeadRetry) continue;
      if (agent.archivedAt || isRetiredRole(agent.labels?.role) ||
          (agent.status === "closed" && !isLeadQuota && !hasPendingCappedRetry(agent))) {
        transportRetryLeads.delete(agent.id);
        clearCappedRetryTimer(agent.id);
        clearAsleepCappedRetry(agent.id);
      }
      if (busy.has(agent.id)) {
        if (source === "roster") workers.observeWorker(agent); // still baseline a worker whose upsert is mid-evaluation (sync, never sends)
        // A quota-exhausted turn_ended often lands right behind its agent upsert while that evaluation is still in flight.
        if (isLeadQuota) {
          pendingLeadQuota.set(agent.id, leadQuotaExit);
          recheck.add(agent.id);
          leadRecheck.add(agent.id);
        }
        // An idle edge or token jump can arrive while the previous snapshot
        // is being evaluated. Replay the latest once, ignoring label-only echoes.
        if (effectiveAgentRole(agent) === "lead" && isIdleForCompact(agent) &&
            (!isIdleForCompact(previous) || leadUsedTokens(agent) > leadUsedTokens(previous))) {
          recheck.add(agent.id);
          leadRecheck.add(agent.id);
        }
        // G1 R2 / r13 M2: a turn's idle upsert and its turn_ended arrive back to back; a waiting restart or a Buddy
        // at/over restartTokens must not lose the newer event while an earlier evaluation (e.g. compaction) is busy.
        if (
          restartWaiting.has(agent.id) ||
          (isLiveBuddy(agent) && !restarted.has(agent.id) && leadUsedTokens(agent) >= getBuddyThresholds(agent).restartTokens)
        ) {
          recheck.add(agent.id);
        }
        continue; // one evaluation per agent at a time; the next usage event re-checks
      }
      const latestAgent = live.get(agent.id) ?? agent;
      runEvaluate(latestAgent, source, isLeadQuota ? { quotaExhausted: leadQuotaExit } : undefined);
    }
  });
  const stopAll = () => {
    stopped = true;
    recheck.clear();
    leadRecheck.clear();
    pendingLeadQuota.clear();
    pendingLeadCapSignal.clear();
    transportRetryLeads.clear();
    asleepCappedRetry.clear();
    closeCapSignalWatchers();
    closeWakeWatchers();
    for (const t of claimTimers.values()) clearTimeout(t);
    claimTimers.clear();
    for (const { timer } of cappedRetryTimers.values()) clearTimeout(timer);
    cappedRetryTimers.clear();
    for (const { timer } of compactWaitTimers.values()) clearTimeout(timer);
    compactWaitTimers.clear();
    for (const t of cooldownTimers.values()) clearTimeout(t);
    cooldownTimers.clear();
    for (const t of retryTimers.values()) clearTimeout(t);
    retryTimers.clear();
    return stop();
  };
  return { stop: stopAll, evaluate, coordinator: coord, workerGuard: workers };
}
