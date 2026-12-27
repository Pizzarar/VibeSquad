// Worker context metric watcher (hub-worker-no-wrap):
// VS never messages a worker about its context size (no WIP/wrap-up/CONTINUE/handoff nudge on any provider),
// never pings the worker's lead about size/wrapping/respawn, and never compacts at the end of a turn.
// This module records once-per-life size marks in <VIBESQUAD_HOME>/worker-context-guard.json (temp+rename)
// and emits metric lines to the team log only.
//
// `hasWorkerContextMark`, `isWorkerAutoResumeEnabled`, and `parseContinueSignal` remain exported for the
// legacy CONTINUE: handler in server/hooks/agent-duties.ts (workers already nudged by the prior live version)
// and so old worker-context-guard.json rows continue to load.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { effectiveAgentRole } from "./identity.mjs";
import { LEAD_AUTO_HANDOFF_DEFAULT, leadUsedTokens, loadTeamsConfig, resolveTeamAndLane } from "./lead-handoff.mjs";
import { ctxMetricSuffix, ctxThresholds } from "./exp14-ctx.mjs";
import { parseContinueSignal } from "./verdict.mjs";
export { parseContinueSignal };

const REPO_ROOT = resolve(process.env.VIBESQUAD_ROOT || (typeof import.meta.dirname === "string" ? join(import.meta.dirname, "..") : join(homedir(), "projects", "VibeSquad")));

export const WORKER_WIP_DEFAULT = 120_000;
export const WORKER_SOFT_DEFAULT = 150_000;
export const WORKER_HARD_DEFAULT = LEAD_AUTO_HANDOFF_DEFAULT;
export const WORKER_GUARD_FILE = "worker-context-guard.json";
const MAX_MARKS = 2000;

/** The worker roles this watcher observes. Leads, Buddies and retired agents keep their own paths. */
export function isGuardedWorker(agent) {
  const role = effectiveAgentRole(agent);
  return role === "worker" || role === "digest";
}

/** Team overrides top level overrides defaults (teams.json workerWipTokens / workerSoftTokens / workerHardTokens). */
export function loadWorkerThresholds(agent, rootDir = REPO_ROOT) {
  const cfg = loadTeamsConfig(rootDir);
  const team = resolveTeamAndLane(agent, rootDir).teamDef;
  return {
    wipTokens: Number(team?.workerWipTokens) || Number(cfg.workerWipTokens) || WORKER_WIP_DEFAULT,
    softTokens: Number(team?.workerSoftTokens) || Number(cfg.workerSoftTokens) || WORKER_SOFT_DEFAULT,
    hardTokens: Number(team?.workerHardTokens) || Number(cfg.workerHardTokens) || WORKER_HARD_DEFAULT,
  };
}

function parseAutoResumeFlag(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "false") return false;
    if (s === "true") return true;
  }
  return undefined;
}

/** Team overrides top level overrides default (true). Kept for legacy CONTINUE: handler on already-nudged workers. */
export function isWorkerAutoResumeEnabled(agent, rootDir = REPO_ROOT) {
  const cfg = loadTeamsConfig(rootDir);
  const team = resolveTeamAndLane(agent, rootDir).teamDef;
  const teamFlag = parseAutoResumeFlag(team?.workerAutoResume);
  if (teamFlag !== undefined) return teamFlag;
  const cfgFlag = parseAutoResumeFlag(cfg.workerAutoResume);
  if (cfgFlag !== undefined) return cfgFlag;
  return true;
}

export function workerGuardMarksPath(baseHome) {
  return join(resolve(baseHome || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad")), WORKER_GUARD_FILE);
}

/** True when worker-context-guard.json recorded a soft or hard mark for `agentId` (keeps old rows loading). */
export function hasWorkerContextMark(agentId, baseHome) {
  const id = String(agentId ?? "").trim();
  if (!id) return false;
  const mark = readMarks(workerGuardMarksPath(baseHome))[id];
  return Boolean(mark?.soft || mark?.hard);
}

function readMarks(file) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writeMarks(file, marks) {
  const keys = Object.keys(marks);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_MARKS))) delete marks[k]; // oldest first (insertion order)
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(marks), "utf8");
  renameSync(tmp, file);
}

const kTokens = (n) => `${Math.round(n / 1000)}k`;

/**
 * Metric-only worker context observer.
 * deps: rootDir, baseHome, log({teamId, laneId, agent, text}), getThresholds(agent).
 * Returns { observeWorker, evaluateWorker, endEpisode, marks }.
 * Never sends any message to the worker or its lead, on any provider, at any threshold.
 */
export function createWorkerContextGuard(deps = {}) {
  const rootDir = deps.rootDir ?? REPO_ROOT;
  const file = workerGuardMarksPath(deps.baseHome);
  const getThresholds = deps.getThresholds ?? ((a) => loadWorkerThresholds(a, rootDir));
  const log = deps.log ?? (({ teamId, laneId, agent, text }) => appendVsLogEntry({ teamId, laneId, agent, type: "metric", text }));
  const marks = readMarks(file); // id -> { wip?: iso, soft?: iso, hard?: iso, seen?: { at, tokens } }
  const lastSeen = new Map(); // id -> last token count read (roster or upsert)

  function setMark(id, stage, value) {
    const cur = { ...(marks[id] ?? {}) };
    if (value) cur[stage] = value;
    else delete cur[stage];
    delete marks[id]; // re-insert last so trimming drops the oldest worker
    if (Object.keys(cur).length) marks[id] = cur;
    writeMarks(file, marks);
  }

  function metric(worker, text) {
    try {
      const { teamId, laneId } = resolveTeamAndLane(worker, rootDir);
      log({ teamId, laneId, agent: worker.id, text });
    } catch {}
  }

  const isOut = (w) => !w?.id || w.archivedAt || w.archived || w.status === "closed" || !isGuardedWorker(w);
  const readUsed = (w, override) => {
    const used = leadUsedTokens(w, override);
    return Number.isFinite(used) && used > 0 ? used : 0;
  };

  /** Roster seed / reconnect replay: record the baseline count, never send or log. */
  function observeWorker(worker, options = {}) {
    if (isOut(worker)) return { stage: "skip" };
    const used = readUsed(worker, options.usedTokens);
    if (!used) return { stage: "none", usedTokens: 0 };
    lastSeen.set(worker.id, used);
    const thresholds = ctxThresholds(options.thresholds ?? getThresholds(worker), worker);
    const wipTokens = thresholds.wipTokens ?? WORKER_WIP_DEFAULT;
    const { softTokens } = thresholds;
    const minThreshold = Math.min(wipTokens, softTokens);
    if (worker.status !== "running" && used >= minThreshold && !marks[worker.id]?.soft && marks[worker.id]?.seen?.tokens !== used) {
      setMark(worker.id, "seen", { at: new Date().toISOString(), tokens: used });
      return { stage: "seen", usedTokens: used };
    }
    return { stage: "observed", usedTokens: used };
  }

  /** No-op: retained for token-watch lifecycle compatibility. */
  function endEpisode() {}

  async function evaluateWorker(worker, options = {}) {
    if (isOut(worker)) return { stage: "skip" };
    const used = readUsed(worker, options.usedTokens);
    if (!used) return { stage: "none", usedTokens: 0 };
    const prev = lastSeen.has(worker.id) ? lastSeen.get(worker.id) : marks[worker.id]?.seen?.tokens;
    lastSeen.set(worker.id, used);
    if (worker.status !== "running") return { stage: "not-running", usedTokens: used };
    if (prev !== undefined && prev === used) return { stage: "stale", usedTokens: used };

    const thresholds = ctxThresholds(options.thresholds ?? getThresholds(worker), worker);
    const wipTokens = thresholds.wipTokens ?? WORKER_WIP_DEFAULT;
    const { softTokens, hardTokens } = thresholds;
    const fired = [];

    if (used >= wipTokens && used < softTokens && !marks[worker.id]?.wip && !marks[worker.id]?.soft) {
      setMark(worker.id, "wip", new Date().toISOString());
      metric(worker, `worker-context wip ${worker.id} ${kTokens(used)} (wip ${kTokens(wipTokens)})${ctxMetricSuffix(worker, thresholds.ctx, "wip")}`);
      fired.push("wip");
    }
    if (used >= softTokens && !marks[worker.id]?.soft) {
      if (!marks[worker.id]?.wip && used >= wipTokens) {
        setMark(worker.id, "wip", new Date().toISOString());
        metric(worker, `worker-context wip ${worker.id} ${kTokens(used)} (wip ${kTokens(wipTokens)})${ctxMetricSuffix(worker, thresholds.ctx, "wip")}`);
        fired.push("wip");
      }
      setMark(worker.id, "soft", new Date().toISOString());
      metric(worker, `worker-context soft ${worker.id} ${kTokens(used)} (soft ${kTokens(softTokens)})${ctxMetricSuffix(worker, thresholds.ctx, "handoff")}`);
      fired.push("soft");
    }
    if (used >= hardTokens && !marks[worker.id]?.hard) {
      setMark(worker.id, "hard", new Date().toISOString());
      metric(worker, `worker-context hard ${worker.id} ${kTokens(used)} (hard ${kTokens(hardTokens)}) running${ctxMetricSuffix(worker, thresholds.ctx, "fail")}`);
      fired.push("hard");
    }

    const stage = fired.at(-1) ?? (marks[worker.id]?.hard ? "hard" : marks[worker.id]?.soft ? "soft" : marks[worker.id]?.wip ? "wip" : "none");
    return { stage, triggered: fired.length > 0, fired, usedTokens: used, leadId: null };
  }

  return { observeWorker, evaluateWorker, endEpisode, marks };
}
