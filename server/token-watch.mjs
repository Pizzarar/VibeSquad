// Server-side context watcher for runner agents (PLAN_PLUGIN_DUTIES_PORT T1). The same duty the Paseo plugin ran in
// server/hooks/agent-duties.ts (lead compact-first at the flag, then the wrap-up nudge and 250k/300k successor, Buddy warn / hard-limit retire), now driven by the runner's
// usage-bearing "agent" upserts. Idempotent through labels, so a server restart or an event replay never repeats a send.
import { isWorkWakeBlocked } from "./studio-scheduler.mjs";
import { effectiveAgentRole, isRetiredAgent } from "./identity.mjs";
import { sharedRunnerBackend } from "./backend/index.mjs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CAPPED_HANDOFF_LABEL,
  SOFT_FLAG_NUDGE,
  createLeadHandoffCoordinator,
  isAgentNotFoundError,
  isClosedUnretiredLead,
  leadUsedTokens,
  loadLeadThresholds,
  loadTeamsConfig,
  resolveTeamAndLane,
} from "./lead-handoff.mjs";
import { listWatches } from "./watch-sets.mjs";
import { BUDDY_RESTART_DEDUPE_COOLDOWN_MS, appendVsLogEntry, performBrainstormRestart } from "./brainstorm.mjs";
import { BUDDY_COMPACT_FOCUS, canCompact, createCompactor, isIdleForCompact, readAgentLogTail } from "./compact-step.mjs";
import { COMPACT_COUNT_LABEL, COMPACT_STAGE_LABEL, COMPACTED_AT, autoCompactPending, compactBusy, compactNotAttempted, compactPending, createCrossingTracker, isDeadForCompact, lifeCapMetric } from "./compact-crossing.mjs";
import { createWorkerContextGuard, lastAssistantMessage } from "./worker-context-guard.mjs";

const REPO_ROOT = resolve(process.env.VIBESQUAD_ROOT || (typeof import.meta.dirname === "string" ? join(import.meta.dirname, "..") : join(homedir(), "projects", "VibeSquad")));

export const BRAINSTORM_WARN_DEFAULT = 80_000;
export const BRAINSTORM_RESTART_DEFAULT = 150_000;
export const BRIEF_WAIT_MS = 300_000; // longest a Buddy's compaction/restart waits for its brief-update turn to end
export const WARN_LABEL = "vs.token-warned";
export const BRAINSTORM_WARN_NUDGE =
  "Context check: you are past the warn threshold. Update your brief now (docs/brainstorm/<lane>.md, short diff: Decided / Open / In flight). At the hard limit VS retires you and the next pin click starts a fresh Brainstorm from the brief.";

export function loadBrainstormThresholds(agent, rootDir = REPO_ROOT) {
  const cfg = loadTeamsConfig(rootDir);
  const team = resolveTeamAndLane(agent, rootDir).teamDef;
  return {
    warnTokens: Number(team?.brainstormWarnTokens) || Number(cfg.brainstormWarnTokens) || BRAINSTORM_WARN_DEFAULT,
    restartTokens: Number(team?.brainstormRestartTokens) || Number(cfg.brainstormRestartTokens) || BRAINSTORM_RESTART_DEFAULT,
  };
}

/**
 * Watches runner usage and acts by role (leads: coordinator stages; Buddies: warn then restart; workers and digest workers: the
 * worker context guard, soft wrap-up + lead ping, then a hard "respawn fresh now" lead ping; idea-162).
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
  briefWaitMs = BRIEF_WAIT_MS,
  cooldownRetryMs = BUDDY_RESTART_DEDUPE_COOLDOWN_MS,
  restartRetryMs = 5_000,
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
    const role = isClosedUnretiredLead(agent) ? "lead" : effectiveAgentRole(agent);
    // Work labels can outlive their item. Context limits follow the active lane.
    // idea-3040: omit role for leads so one-chat pilot leads (which run live) still get compaction, 250k auto-handoff, and 300k hard-cap enforcement.
    // Project pause/hold/sleep and lane work holds still apply via isWorkWakeBlocked.
    return isWorkWakeBlocked({ project: teamId, lane: laneId, ...(role === "lead" ? {} : { role }) },
      { rootDir, homeDir: baseHome });
  },
} = {}) {
  const live = new Map(); // id -> latest agent snapshot (for the coordinator's lane/worker lookups)
  const busy = new Set();
  const warned = new Set();
  const restarted = new Set();
  const restartRetried = new Set();
  // idea-353: the flag wrap-up nudge (sent only when compact-first did not run or did not help, idea-2880) needs no decision. A running lead takes it as a steer (no new turn); an idle lead with an armed watch is
  // woken by that watch anyway, so the notice is held and re-tried (it steers into that turn); an idle lead with nothing armed is woken once.
  const heldNotices = new Map(); // lead id -> notice text
  const noticeTimers = new Map();
  const armedWatch = (id) => {
    try {
      return listWatches({ owner: id }, { home: baseHome }).length > 0;
    } catch {
      return false;
    }
  };
  // Idle + nothing armed: wait one re-check for a wake we cannot see (a queued log wake starts a turn we can steer into); only if the lead
  // is STILL idle with nothing armed is it woken, once (otherwise it would never see the flag notice).
  const idleUnarmedSeen = new Set();
  async function sendLeadNotice(id, text) {
    heldNotices.delete(id);
    const r = await runner.sendAgentPrompt(id, text, { steerOnly: true, serverPing: true });
    if (r?.delivered !== false) {
      idleUnarmedSeen.delete(id);
      return r;
    }
    if (!armedWatch(id)) {
      if (idleUnarmedSeen.has(id)) {
        idleUnarmedSeen.delete(id);
        return runner.sendAgentPrompt(id, text, { serverPing: true });
      }
      idleUnarmedSeen.add(id);
    }
    heldNotices.set(id, text);
    if (!noticeTimers.has(id)) {
      const t = setTimeout(() => {
        noticeTimers.delete(id);
        const held = heldNotices.get(id);
        if (held) sendLeadNotice(id, held).catch((e) => console.warn(`[vibesquad] held wrap-up notice ${id}: ${e?.message ?? e}`));
      }, noticeRecheckMs);
      t.unref?.();
      noticeTimers.set(id, t);
    }
    return { delivered: false, held: true };
  }
  const briefPending = new Map(); // id -> ms the warn nudge (brief update) was sent; cleared by that agent's turn_ended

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
  const buddyCrossing = createCrossingTracker();

  const coord =
    coordinator ??
    createLeadHandoffCoordinator({
      rootDir,
      baseHome,
      profilesPath,
      sharedSlots: true,
      setLabels: (id, labels, name) => runner.updateAgent(id, { ...(name ? { name } : {}), labels }),
      // idea-2821 labels-if (token-flag clears + key-only lead stamp writes), only when this runner client has it (as runner-hooks).
      ...(typeof runner.updateLabelsIf === "function" ? { clearLabelsIf: (id, op) => runner.updateLabelsIf(id, op) } : {}),
      sendMessage: (id, text, opts) =>
        text === SOFT_FLAG_NUDGE && !opts ? sendLeadNotice(id, text) : runner.sendAgentPrompt(id, text, { ...opts, serverPing: true }),
      createAgent: (p) =>
        runner.createAgent({
          config: p.config,
          initialPrompt: p.initialPrompt || p.prompt,
          labels: p.labels,
          ...(p.env ? { env: p.env } : {}),
        }),
      compactStep: runCompact,
      compactCrossing,
      ...(hardCapCompactWaitMs !== undefined ? { hardCapCompactWaitMs } : {}),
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
      sendMessage: (id, text, opts) => runner.sendAgentPrompt(id, text, { ...opts, serverPing: true }),
      listAgents: async () => [...live.values()],
      getAgent: async (id) => live.get(id) ?? (await runner.fetchAgent(id).catch(() => null))?.agent ?? null,
      lastMessage: (id) => lastAssistantMessage(runner, id),
      // The runner's status now (tail of log), not the event's: a replayed usage event can read running for a turn long over.
      currentWorker: async (id) => (await runner.fetchAgent(id))?.agent,
    });

  // The brief-update turn must END before /compact: an "idle" upsert can still arrive between sending the nudge and its turn starting.
  async function sendBriefNudge(agent, labels) {
    warned.add(agent.id);
    briefPending.set(agent.id, Date.now());
    await runner.updateAgent(agent.id, { labels: { ...labels, [WARN_LABEL]: "1" } });
    await runner.sendAgentPrompt(agent.id, BRAINSTORM_WARN_NUDGE, { serverPing: true });
  }

  // G1: Buddies over the cap whose restart waits for the open turn to end (turn_ended re-evaluates them, even if the idle upsert
  // landed while an earlier evaluation of the same agent was still running and was skipped by `busy`).
  const restartWaiting = new Set();
  const isMidTurn = (a) => {
    const s = String(a?.status ?? "").toLowerCase();
    return s === "running" || s === "initializing";
  };
  const isLiveBuddy = (a) =>
    Boolean(a && !a.archivedAt && a.status !== "closed" && !a.labels?.["vs.restarted-into"] && effectiveAgentRole(a) === "brainstorm");

  async function hasOtherLiveBuddy(agent) {
    const { teamId, laneId } = resolveTeamAndLane(agent, rootDir);
    const topic = String(agent.labels?.topic ?? "").trim().toLowerCase();
    const candidates = new Map(live);
    if (typeof runner.listAgents === "function") {
      const roster = await runner.listAgents();
      for (const item of Array.isArray(roster) ? roster : []) {
        const a = item?.agent ?? item;
        if (a?.id) candidates.set(a.id, a);
      }
    }
    for (const other of candidates.values()) {
      if (!other?.id || other.id === agent.id || !isLiveBuddy(other)) continue;
      const o = resolveTeamAndLane(other, rootDir);
      const oTopic = String(other.labels?.topic ?? "").trim().toLowerCase();
      if (o.teamId === teamId && o.laneId === laneId && oTopic === topic) return true;
    }
    return false;
  }

  async function evaluateBuddy(agent) {
    let labels = agent.labels ?? {};
    if (labels["vs.restarted-into"] || restarted.has(agent.id) || cooldownTimers.has(agent.id) || retryTimers.has(agent.id)) return;
    const used = leadUsedTokens(agent);
    const { warnTokens, restartTokens } = getBuddyThresholds(agent);
    // K2c: one compaction attempt per crossing of the restart cap (re-armed under min(90%, 75%) = 75% of it, the one stage being
    // both the lowest and the tried one; at most COMPACT_LIFE_CAP per life).
    const plan = canCompact(agent) ? buddyCrossing.decide(agent, used, [restartTokens]) : { action: "none" };
    if (plan.action === "rearm") {
      // A new crossing: the brief update is asked for again before its compaction (warn state re-armed with the attempt).
      buddyCrossing.rearm(agent.id, plan.count);
      warned.delete(agent.id);
      briefPending.delete(agent.id);
      const patch = { ...plan.labels, [WARN_LABEL]: "" };
      labels = { ...labels, ...patch };
      await runner.updateAgent(agent.id, { labels: patch }).catch((e) => console.warn(`[vibesquad] compact re-arm ${agent.id}: ${e?.message ?? e}`));
    }
    if (used >= restartTokens) {
      if (plan.action === "life-cap") {
        buddyCrossing.record(agent.id, plan.cap, plan.count);
        labels = { ...labels, ...plan.labels };
        await runner.updateAgent(agent.id, { labels: plan.labels }).catch((e) => console.warn(`[vibesquad] compact life-cap ${agent.id}: ${e?.message ?? e}`));
        const { teamId, laneId } = resolveTeamAndLane(agent, rootDir);
        try {
          appendVsLogEntry({ teamId, laneId, agent: agent.id, type: "metric", text: lifeCapMetric({ kind: "buddy", id: agent.id, count: plan.count, cap: plan.cap, used }) });
        } catch { /* logging never blocks the restart */ }
      } else if (plan.action === "compact" && !isDeadForCompact(agent)) {
        // An errored / closed / lost Buddy has no turn to compact in: it skips to the restart below (G1: it still restarts, any
        // provider). A deny-list like the lead path's (lead-handoff evaluateLead): a queued / starting / parked Buddy enters here and
        // defers at the idle check below (an allow-list let it fall through to the restart and lose its queued turn).
        // The Buddy updates its brief first (the warn nudge); a Buddy that jumped past the warn gets it now and is compacted once idle.
        if (labels[WARN_LABEL] !== "1" && !warned.has(agent.id)) {
          await sendBriefNudge(agent, labels);
          return;
        }
        const sentAt = briefPending.get(agent.id);
        if (sentAt !== undefined && Date.now() - sentAt < briefWaitMs) return; // brief turn still open: its turn_ended re-evaluates
        briefPending.delete(agent.id);
        if (!isIdleForCompact(agent)) return; // never compact mid-turn: the idle snapshot re-evaluates
        const { teamId, laneId } = resolveTeamAndLane(agent, rootDir);
        const res = await runCompact(agent, { focus: BUDDY_COMPACT_FOCUS, cap: restartTokens, kind: "buddy", teamId, laneId, armed: true, labels: plan.labels }).catch(() => null);
        if (compactBusy(res)) {
          // K2a: the runner shows it running or queued (or a run is in flight). Defer, never restart: that turn's turn_ended (or an
          // upsert that landed while this evaluation held `busy`, via recheck) re-evaluates and compacts once idle.
          restartWaiting.add(agent.id);
          return;
        }
        if (!compactNotAttempted(res)) {
          // idea-2912: an attempt that never compacted (res.uncounted) keeps this crossing's loop guard but not the count / stamp.
          buddyCrossing.record(agent.id, plan.cap, res?.uncounted ? plan.count - 1 : plan.count);
          labels = { ...labels, ...plan.labels, ...(res?.uncounted ? res.rollback : { [COMPACTED_AT]: new Date().toISOString() }) };
        }
        if (res?.outcome === "ok") {
          restartWaiting.delete(agent.id);
          return; // same id, smaller context: no restart
        }
      }
      // G1 (unit-buddy-midturn-restart): never restart a Buddy mid-turn, any provider. The compaction branch above only compacts when
      // idle; a non-Claude Buddy (agy: 21k->158k in ONE turn) used to fall straight through to here and be killed mid-reply, the
      // owner's message lost. The turn's end (idle upsert / turn_ended) re-evaluates. The snapshot can lag, so the runner's
      // status now decides too; an unreadable status keeps the snapshot's answer.
      const now = isMidTurn(agent) || typeof runner.fetchAgent !== "function" ? null : (await runner.fetchAgent(agent.id).catch(() => null))?.agent;
      if (now && !isLiveBuddy(now)) {
        clearCooldownTimer(agent.id);
        clearRetryTimer(agent.id);
        restartWaiting.delete(agent.id);
        return;
      }
      if (isMidTurn(agent) || isMidTurn(now)) {
        restartWaiting.add(agent.id);
        return;
      }
      if (restartRetried.has(agent.id)) {
        if (typeof runner.fetchAgent === "function" && !now) {
          restartWaiting.delete(agent.id);
          return;
        }
        let otherLive = false;
        try {
          otherLive = await hasOtherLiveBuddy(now ?? agent);
        } catch (e) {
          restarted.add(agent.id);
          console.warn(`[vibesquad] buddy restart failed after retry ${agent.id}: ${e?.message ?? e}`);
          return;
        }
        if (otherLive) {
          restarted.add(agent.id);
          restartWaiting.delete(agent.id);
          return;
        }
      }
      // G1 R2: a Buddy that jumped past the warn in one turn (agy 21k->158k) updates its brief first, now that it is idle; the restart
      // follows that brief turn's end (turn_ended), or briefWaitMs if the turn never comes. The compaction branch above already nudged.
      if (labels[WARN_LABEL] !== "1" && !warned.has(agent.id)) {
        restartWaiting.add(agent.id);
        await sendBriefNudge(agent, labels);
        armBriefTimer(agent.id);
        return;
      }
      const briefAt = briefPending.get(agent.id);
      if (briefAt !== undefined && Date.now() - briefAt < briefWaitMs) {
        restartWaiting.add(agent.id);
        return;
      }
      briefPending.delete(agent.id);
      restartWaiting.delete(agent.id);
      restarted.add(agent.id);
      let res;
      let err = null;
      try {
        res = await restartBuddy({ agentId: agent.id, reason: "auto-token-limit", usedTokens: used, oldAgent: agent });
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
        !isLiveBuddy(agent) ||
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
      return;
    }
    if (used >= warnTokens && labels[WARN_LABEL] !== "1" && !warned.has(agent.id)) {
      await sendBriefNudge(agent, labels);
    }
  }

  const isHardCapClosedLead = (a) => {
    if (!isClosedUnretiredLead(a)) return false;
    const { teamDef, teamId } = resolveTeamAndLane(a, rootDir);
    const { hardCapTokens } = loadLeadThresholds(teamDef || teamId, rootDir);
    return leadUsedTokens(a) >= hardCapTokens;
  };

  // source "roster": a startup / reconnect seed. Leads and Buddies evaluate it as before; workers only observe it (old usage, idea-162 P0).
  async function evaluate(agent, { source = "agent" } = {}) {
    if (!agent?.id || agent.archivedAt) return { role: "skip" };
    const hardCapClosedLead = isHardCapClosedLead(agent);
    if (agent.status === "closed" && !hardCapClosedLead) return { role: "skip" };
    // B11a: an asleep Squad gets no automated nudge, handoff, compaction or Buddy restart (nothing is killed); the next usage
    // event after a wake evaluates it as usual.
    if (isAsleep(agent)) return { role: "skip", asleep: true };
    const role = hardCapClosedLead ? "lead" : effectiveAgentRole(agent);
    if (role === "lead") {
      const result = await coord.evaluateLead(agent);
      // idea-2910 r3 (H1): a capped stamp claimed elsewhere (another process, or this one before a restart) is kept while its spawn
      // may still create. A capped lead sends no upserts of its own, so it is re-checked once that claim window is up.
      if (result?.claimPending && Number.isFinite(result.recheckInMs)) armClaimTimer(agent.id, result.recheckInMs);
      // bug-3849b: Stage 4 (hard-300) deferred while a compaction is actively running; re-check when the wait bound expires.
      if (result?.hardCapWaiting && Number.isFinite(result.recheckInMs)) armHardCapTimer(agent.id, result.recheckInMs);
      else clearHardCapTimer(agent.id);
      return { role, result };
    }
    if (role === "brainstorm") return { role, result: await evaluateBuddy(agent) };
    if (role === "worker" || role === "digest") {
      return { role, result: source === "roster" ? workers.observeWorker(agent) : await workers.evaluateWorker(agent) };
    }
    return { role };
  }

  const recheck = new Set(); // waiting Buddies whose event landed while their evaluation was busy: re-run on the latest snapshot
  const leadRecheck = new Set(); // idea-2911 / 2910 r2: leads to re-run once their busy evaluation ends (dropped nudge, lost capped successor)
  function runEvaluate(agent, source) {
    busy.add(agent.id);
    evaluate(agent, { source })
      .catch((e) => console.warn(`[vibesquad] token watch ${agent.id}: ${e?.message ?? e}`))
      .finally(() => {
        busy.delete(agent.id);
        const retry = leadRecheck.delete(agent.id);
        const next = recheck.delete(agent.id) && (restartWaiting.has(agent.id) || retry) ? live.get(agent.id) : null;
        if (next) runEvaluate(next, "agent");
      });
  }

  // idea-2911: a steer-only flag nudge the runner accepted can still be dropped when the lead's turn ends before it rides along
  // (ACP: steer_dropped reason=turn-ended). The handoff-nudged stamp then claims a nudge the lead never saw, and evaluateLead's
  // repeat guard suppresses every later crossing (rn-e294498aae33: dropped 12-13, the 12-19 crossing stayed silent). A drop of
  // the nudge clears the stamp (compare-and-clear on "1") and re-evaluates, so the flag stage sends it again (idle: held / woken).
  // The log names the dropped input (steer_dropped.input = its seq); a drop of some other steer leaves the stamp. A log that
  // cannot tell counts as the nudge (a stamped lead's duplicate nudge is cheap; a silent stuck lead is not).
  // r2 (M2): every drop since the stamp counts, not only the latest (a later drop of another steer must not hide the nudge's). The
  // stamp's time is the latest nudge input in the log: only drops after it are read (when the log has no nudge input, all drops
  // are). Dropped = any of them names the nudge, names no input, or names an input the log does not hold. No drop to read, or a
  // log that cannot be read, cannot prove the nudge landed: dropped.
  // r3 (L3): the timeline event names the drop's own log seq. The runner writes the log line before it emits the event
  // (runner/log.mjs append: appendFileSync, then the listeners), so the line is normally there; a tail that does not hold it yet
  // (a lagging copy, a replay) is re-read once after dropLogWaitMs before "no drop to read" counts as dropped.
  async function droppedNudge(id, dropSeq) {
    let events;
    for (let tries = 0; ; tries++) {
      try { events = readEvents(id) ?? []; } catch { return true; }
      if (!Array.isArray(events)) return true;
      if (!Number.isInteger(dropSeq) || tries >= 1 || events.some((e) => e?.type === "steer_dropped" && e.seq === dropSeq)) break;
      await new Promise((r) => { const t = setTimeout(r, dropLogWaitMs); t.unref?.(); });
    }
    const at = events.findLastIndex((e) => e?.type === "input" && String(e.text ?? "") === SOFT_FLAG_NUDGE);
    const drops = events.slice(at + 1).filter((e) => e?.type === "steer_dropped");
    if (!drops.length) return true;
    return drops.some((drop) => {
      if (!Number.isInteger(drop.input)) return true;
      const input = events.findLast((e) => e?.type === "input" && e.seq === drop.input);
      return !input || String(input.text ?? "") === SOFT_FLAG_NUDGE;
    });
  }
  async function onSteerDropped(id, dropSeq) {
    const seen = live.get(id);
    if (!seen || effectiveAgentRole(seen) !== "lead") return;
    // The runner's labels now: the stamp is written after the snapshot that triggered the nudge.
    const fresh = typeof runner.fetchAgent === "function" ? (await runner.fetchAgent(id).catch(() => null))?.agent : null;
    const agent = fresh ?? seen;
    if (agent.labels?.["handoff-nudged"] !== "1") return;
    if (!(await droppedNudge(id, dropSeq))) return;
    const clear = { "handoff-nudged": "" };
    if (typeof runner.updateLabelsIf === "function") {
      const r = await runner.updateLabelsIf(id, { labels: clear, ifLabels: { "handoff-nudged": ["1"] } });
      if (r?.applied !== true) return; // re-stamped or cleared since: that write wins
    } else {
      await runner.updateAgent(id, { labels: clear });
    }
    coord.state?.flagged150?.delete(id);
    try {
      const { teamId, laneId } = resolveTeamAndLane(agent, rootDir);
      appendVsLogEntry({ teamId, laneId, agent: id, type: "metric", text: `lead-nudge-dropped agent=${id} -> handoff-nudged cleared, re-nudge` });
    } catch { /* logging never blocks the re-nudge */ }
    const next = { ...agent, labels: { ...(agent.labels ?? {}), ...clear } };
    live.set(id, next);
    if (busy.has(id)) { leadRecheck.add(id); recheck.add(id); return; }
    runEvaluate(next, "agent");
  }
  // idea-2910 r2 (H1): a capped lead (handoff-capped) waits on its successor and sends no upserts of its own (its turns fail on the
  // quota wall). When that successor is removed, archived or retired before it took over, the predecessor is evaluated now: its
  // stamp is orphaned and evaluateLead clears it and hands off again (instead of the lead idling stranded until some later upsert).
  function reviveCappedPredecessor(succ, removed) {
    const fromId = String(succ?.labels?.["vs.handoff-from"] ?? "").trim();
    if (!fromId || fromId === succ.id) return;
    if (!removed && !succ.archivedAt && !isRetiredAgent(succ) && effectiveAgentRole(succ) === "lead") return;
    const pred = live.get(fromId);
    if (!pred || pred.archivedAt || effectiveAgentRole(pred) !== "lead" || pred.labels?.[CAPPED_HANDOFF_LABEL] !== "1") return;
    if (busy.has(fromId)) { recheck.add(fromId); leadRecheck.add(fromId); return; }
    runEvaluate(pred, "agent");
  }
  // bug-3849b: bounded wait timer when Stage 4 (hard-300) defers for an active compaction.
  const hardCapTimers = new Map();
  function clearHardCapTimer(id) {
    const t = hardCapTimers.get(id);
    if (t) {
      clearTimeout(t);
      hardCapTimers.delete(id);
    }
  }
  function armHardCapTimer(id, ms) {
    if (hardCapTimers.has(id)) return;
    const t = setTimeout(() => {
      hardCapTimers.delete(id);
      const a = live.get(id);
      if (!a || a.archivedAt) return;
      if (busy.has(id)) { recheck.add(id); leadRecheck.add(id); } else runEvaluate(a, "agent");
    }, Math.max(10, ms));
    t.unref?.();
    hardCapTimers.set(id, t);
  }
  const recordedBuddyAutoCompactSeq = new Map();
  async function onAutoCompactEvent(id, ev, { failed = false } = {}) {
    const seen = live.get(id);
    const fresh = seen ?? (typeof runner.fetchAgent === "function" ? (await runner.fetchAgent(id).catch(() => null))?.agent : null);
    if (!fresh || fresh.archivedAt || fresh.status === "closed") return;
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
      const { restartTokens } = getBuddyThresholds(fresh);
      const beforeTokens = Number.isFinite(ev.before) ? ev.before : leadUsedTokens(fresh);
      const afterTokens = Number.isFinite(ev.after) ? ev.after : undefined;
      const outcome = afterTokens === undefined ? "unknown" : (afterTokens >= restartTokens ? "still-over" : "ok");
      const st = buddyCrossing.state(fresh, [restartTokens]);
      const nextCount = st.count + 1;
      buddyCrossing.record(id, restartTokens, nextCount);
      const patch = {
        [COMPACTED_AT]: new Date().toISOString(),
        [COMPACT_STAGE_LABEL]: String(restartTokens),
        [COMPACT_COUNT_LABEL]: String(nextCount),
        ...(outcome === "ok" ? { [WARN_LABEL]: "" } : {}),
      };
      if (outcome === "ok") {
        warned.delete(id);
        briefPending.delete(id);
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
          text: `compact-step buddy agent=${id} outcome=${outcome} before=${beforeTokens || "?"} after=${afterTokens ?? "?"} cap=${restartTokens} ms=${ms} reason=${trig} attempts=1${outcome === "ok" || outcome === "unknown" ? "" : " -> falling through to handoff"}`,
        }, baseHome);
      } catch { /* logging never blocks */ }
    }
  }
  // idea-2910 r3 (H1): re-evaluate a capped lead whose stamp was claimed elsewhere once the claim window is up.
  const claimTimers = new Map();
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
  // The brief turn may never come (nudge dropped, Buddy parked): re-check once briefWaitMs is up.
  const briefTimers = new Map();
  function armBriefTimer(id) {
    clearTimeout(briefTimers.get(id));
    const t = setTimeout(() => {
      briefTimers.delete(id);
      const a = live.get(id);
      if (!a || !restartWaiting.has(id)) return;
      if (busy.has(id)) recheck.add(id);
      else runEvaluate(a, "agent");
    }, briefWaitMs + 50);
    t.unref?.();
    briefTimers.set(id, t);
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
    const agents =
      ev.kind === "roster"
        ? ev.agents ?? []
        : ev.kind === "agent" && ev.agent
          ? [ev.agent]
          : ev.kind === "turn_ended" && ev.agent?.id && restartWaiting.has(ev.agent.id) // G1: the deferred restart's turn is over
            ? [ev.agent]
            : [];
    if (ev.kind === "remove") {
      const gone = live.get(ev.agentId);
      live.delete(ev.agentId);
      restartWaiting.delete(ev.agentId);
      autoCompactPending.delete(ev.agentId);
      recordedBuddyAutoCompactSeq.delete(ev.agentId);
      if (typeof coord.clearLeadAutoCompactState === "function") coord.clearLeadAutoCompactState(ev.agentId);
      clearHardCapTimer(ev.agentId);
      clearCooldownTimer(ev.agentId);
      clearRetryTimer(ev.agentId);
      if (gone) reviveCappedPredecessor(gone, true);
    }
    if (ev.kind === "timeline" && ev.type === "compacting" && ev.agentId) {
      if (ev.active === true) {
        autoCompactPending.set(ev.agentId, Date.now());
      } else {
        autoCompactPending.delete(ev.agentId);
        clearHardCapTimer(ev.agentId);
        if (ev.result === "failed" && !compactPending.has(ev.agentId)) {
          onAutoCompactEvent(ev.agentId, ev, { failed: true }).catch((e) => console.warn(`[vibesquad] auto-compact failed ${ev.agentId}: ${e?.message ?? e}`));
        }
      }
    }
    if (ev.kind === "timeline" && ev.type === "compacted" && ev.agentId) {
      autoCompactPending.delete(ev.agentId);
      clearHardCapTimer(ev.agentId);
      // L2 (bug-3849f): distinguish CLI auto-compaction (trigger="auto") from VS's own /compact (trigger="manual")
      // so a manual compacted event replayed after a reconnect + compact-step timeout is not counted twice.
      if (!compactPending.has(ev.agentId) && String(ev.trigger ?? "").trim().toLowerCase() === "auto") {
        onAutoCompactEvent(ev.agentId, ev).catch((e) => console.warn(`[vibesquad] auto-compact record ${ev.agentId}: ${e?.message ?? e}`));
      }
    }
    if (ev.kind === "timeline" && ev.type === "steer_dropped" && ev.agentId) {
      onSteerDropped(ev.agentId, ev.seq).catch((e) => console.warn(`[vibesquad] dropped nudge ${ev.agentId}: ${e?.message ?? e}`));
    }
    if (ev.kind === "turn_ended" && ev.agentId) {
      briefPending.delete(ev.agentId);
      autoCompactPending.delete(ev.agentId);
      workers.endEpisode(ev.agentId); // not gated by `busy`: a dropped idle upsert must not carry the soft rung into the next turn
    }
    const source = ev.kind === "roster" ? "roster" : "agent";
    // idea-2910 r2: a roster replay (server restart) lands whole before any evaluation reads `live`: a capped lead evaluated ahead
    // of its successor's row would read its stamp as orphaned and hand off a second time.
    if (source === "roster") for (const agent of agents) if (agent?.id) live.set(agent.id, agent);
    for (const agent of agents) {
      if (!agent?.id) continue;
      live.set(agent.id, agent);
      if (!isLiveBuddy(agent)) {
        clearCooldownTimer(agent.id);
        clearRetryTimer(agent.id);
      }
      reviveCappedPredecessor(agent, false);
      if (busy.has(agent.id)) {
        if (source === "roster") workers.observeWorker(agent); // still baseline a worker whose upsert is mid-evaluation (sync, never sends)
        // G1 R2: a turn's idle upsert and its turn_ended arrive back to back; a waiting restart must not lose the second one.
        if (restartWaiting.has(agent.id)) recheck.add(agent.id);
        continue; // one evaluation per agent at a time; the next usage event re-checks
      }
      runEvaluate(agent, source);
    }
  });
  const stopAll = () => {
    for (const t of claimTimers.values()) clearTimeout(t);
    claimTimers.clear();
    for (const t of hardCapTimers.values()) clearTimeout(t);
    hardCapTimers.clear();
    for (const t of noticeTimers.values()) clearTimeout(t);
    noticeTimers.clear();
    for (const t of briefTimers.values()) clearTimeout(t);
    briefTimers.clear();
    for (const t of cooldownTimers.values()) clearTimeout(t);
    cooldownTimers.clear();
    for (const t of retryTimers.values()) clearTimeout(t);
    retryTimers.clear();
    return stop();
  };
  return { stop: stopAll, evaluate, coordinator: coord, workerGuard: workers };
}

export { SOFT_FLAG_NUDGE };
