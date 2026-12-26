// idea-162 (unit-worker-context-guard): the worker rung of the context ladder. Leads run lead-handoff.mjs evaluateLead and Buddies
// token-watch.mjs evaluateBuddy; a worker (incl. digest workers and reviewers) had nothing, so one could run to 219k with no handoff.
// Uses the leadUsedTokens meter and is driven by the same token-watch
// event loop. Soft: the worker is told to wrap up with a handoff note and its lead is pinged once. Hard, still running: the lead is
// pinged once more with the worker's last message. VS never cancels a running worker; for soft/hard-marked workers that end their
// turn with a trailing `CONTINUE:` line, VS starts one successor automatically (server/hooks/agent-duties.ts) unless disabled.
// Fired marks live in <VIBESQUAD_HOME>/worker-context-guard.json (temp+rename) so a server restart or event replay never repeats one.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { parentOf } from "./detach-children.mjs";
import { effectiveAgentRole, isRetiredAgent, loadTeamsRegistry, resolveAgentIdentity, resolveLeadWinner, whoCandidate } from "./identity.mjs";
import { workerBranchState } from "./worker-branch.mjs";
import { LEAD_AUTO_HANDOFF_DEFAULT, hasRecentWorkerTurn, leadUsedTokens, loadTeamsConfig, resolveTeamAndLane } from "./lead-handoff.mjs";
import { defangPromptFences } from "./write-guards.mjs";
import { ctxMetricSuffix, ctxThresholds } from "./exp14-ctx.mjs";
import { isReviewerAgent } from "./verdict.mjs";

const REPO_ROOT = resolve(process.env.VIBESQUAD_ROOT || (typeof import.meta.dirname === "string" ? join(import.meta.dirname, "..") : join(homedir(), "projects", "VibeSquad")));

export const WORKER_WIP_DEFAULT = 120_000;
export const WORKER_SOFT_DEFAULT = 150_000;
export const WORKER_HARD_DEFAULT = LEAD_AUTO_HANDOFF_DEFAULT;
export const WORKER_GUARD_FILE = "worker-context-guard.json";
const MAX_MARKS = 2000;
const LAST_MESSAGE_MAX = 2000;

export const WORKER_WIP_NUDGE =
  "Context check: you are past the worker WIP checkpoint. Commit WIP now (subject WIP, even if tests fail) and keep a short progress note; " +
  "at the hard limit write a handoff final message (root cause file:line, done, left, test status).";

export const WORKER_REVIEWER_WIP_NUDGE =
  "Context check: you are past the worker WIP checkpoint. Read-only role: do NOT commit or edit files; keep your notes concise and prepare to finish your report at the soft limit.";

export const WORKER_WRAP_NUDGE_NO_RESUME =
  "Context check: you are past the worker soft limit. Wrap up now: start no new work, commit your WIP on your branch, then end your turn. " +
  "Your final message is the handoff note for a fresh worker (Done / Left / Branch + commit hash / Next step).";

export const WORKER_REVIEWER_WRAP_NUDGE =
  "Context check: you are past the worker soft limit. Wrap up now: start no new work, make NO commits (read-only role), " +
  "finish your report with your findings and verdict (or what remains unchecked), then end your turn.";

export const WORKER_WRAP_NUDGE =
  `${WORKER_WRAP_NUDGE_NO_RESUME} ` +
  "If work is left, end your final message with one line of its own: CONTINUE: <next step> (otherwise end with your normal PASS/FAIL result).";

/** idea-3282: read-only review/audit workers (code Review, UX Review, Pre-check, Audit) must never be told to commit WIP. */
export function isReadOnlyReviewWorker(worker) {
  if (isReviewerAgent(worker)) return true;
  const labels = worker?.labels ?? {};
  const profiles = [labels.profile, worker?.profile].map((p) => String(p ?? "").trim()).filter(Boolean);
  if (profiles.some((p) => /\bux[\s_-]*review|\bpre-check\b|\baudit\b/i.test(p))) return true;
  const routeRole = /\brole=([^\s,;]+)/i.exec(String(labels["vs.route"] ?? ""))?.[1] ?? "";
  const roles = [labels.role, worker?.role, routeRole].map((r) => String(r ?? "").trim().toLowerCase()).filter(Boolean);
  if (roles.some((r) => /^ux[\s_-]*review|^pre-check$|^audit$/.test(r))) return true;
  if (!profiles.length && /\bux\s+review/i.test(String(worker?.title ?? "")) && !/\breview\s+fix/i.test(String(worker?.title ?? ""))) return true;
  return false;
}

/** Exact line-start `CONTINUE: <next step>` on the last non-empty line of the final assistant message, or null. */
export function parseContinueSignal(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (!line.startsWith("CONTINUE:")) return null;
    const nextStep = line.slice("CONTINUE:".length).trim();
    return nextStep ? nextStep : null;
  }
  return null;
}

/** The worker roles this guard owns. Leads, Buddies and retired agents keep their own paths (token-watch evaluate dispatches by role). */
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

/** Team overrides top level overrides default (true). Set teams.json workerAutoResume: false to turn off. */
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

/** True when the guard recorded a soft or hard context mark for `agentId` in worker-context-guard.json. */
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
const nameOf = (a) => String(a?.title || a?.name || a?.id || "worker").trim();

/** The newest non-empty assistant message in a runner timeline (same scan as agent-duties.ts lastAssistantText). */
export async function lastAssistantMessage(runner, id) {
  try {
    const { entries = [] } = (await runner.fetchAgentTimeline(id, { limit: 40 })) ?? {};
    for (let i = entries.length - 1; i >= 0; i--) {
      const it = entries[i]?.item;
      if (it?.type === "assistant_message" && typeof it.text === "string" && it.text.trim()) return it.text.trim();
    }
  } catch {}
  return "";
}

/**
 * deps: rootDir, baseHome, sendMessage(id, text, opts?) (opts.steerOnly: resolves { delivered: false } when dropped), listAgents() (live snapshots), getAgent(id), lastMessage(id),
 * currentWorker(id) (live status and turn clocks) or currentStatus(id), log({teamId, laneId, agent, text}), getThresholds(agent).
 * Returns { observeWorker, evaluateWorker, endEpisode, findLead, marks }.
 *
 * Fresh usage only (idea-162 P0 fix round). A roster pass (startup / reconnect seed) and a catch-up replay carry OLD usage: the first
 * shipped guard nudged every idle worker in the roster at restart, and the input itself resumed them (parked -> queued -> starting).
 * Now: a roster pass only observes (baseline count, `seen` mark for an idle worker already over the line, no input, no ping); an
 * agent upsert is evaluated only while it reads running, its count moved since the last reading (or the `seen` baseline), and the
 * runner still reports the worker running right before any send. Hard needs the soft rung to have fired in this same running episode.
 */
export function createWorkerContextGuard(deps = {}) {
  const rootDir = deps.rootDir ?? REPO_ROOT;
  const file = workerGuardMarksPath(deps.baseHome);
  const sendMessage = deps.sendMessage;
  const listAgents = deps.listAgents ?? (async () => []);
  const getAgent = deps.getAgent ?? (async () => null);
  const lastMessage = deps.lastMessage ?? (async () => "");
  const currentWorker = deps.currentWorker ?? (async id => ({ status: await deps.currentStatus?.(id) }));
  const getThresholds = deps.getThresholds ?? ((a) => loadWorkerThresholds(a, rootDir));
  const log = deps.log ?? (({ teamId, laneId, agent, text }) => appendVsLogEntry({ teamId, laneId, agent, type: "metric", text }));
  const marks = readMarks(file); // id -> { wip?: iso, soft?: iso, hard?: iso, seen?: { at, tokens } }; loaded once, the file is the restart-safe copy
  const lastSeen = new Map(); // id -> last token count read (roster or upsert): an unchanged count is stale data, never a trigger
  const episodes = new Map(); // id -> { softFired } for the running episode in progress (cleared when the worker stops running)
  const pendingWip = new Set(); // id -> crossed wipTokens while idle/dropped; delivered as a steer on the next running turn (never wakes an idle worker)

  function setMark(id, stage, value) {
    const cur = { ...(marks[id] ?? {}) };
    if (value) cur[stage] = value;
    else delete cur[stage];
    delete marks[id]; // re-insert last so trimming drops the oldest worker
    if (Object.keys(cur).length) marks[id] = cur;
    writeMarks(file, marks);
  }

  /** The worker's lead: its parent when that is a live lead (handoffs re-parent workers), else the lane's `vs who lead` winner. */
  async function findLead(worker) {
    const pid = parentOf(worker);
    if (pid) {
      const p = await getAgent(pid).catch(() => null);
      if (p && effectiveAgentRole(p) === "lead" && !isRetiredAgent(p)) return p;
    }
    const teams = loadTeamsRegistry(rootDir);
    const me = resolveAgentIdentity(worker, { teams });
    if (me.isOrphan || !me.teamId || !me.laneId) return null;
    const agents = (await listAgents().catch(() => [])).map((a) => a?.agent ?? a);
    const leads = agents.filter((a) => a && a.id !== worker.id && whoCandidate(a, { teams, wantTeamId: me.teamId, wantLane: me.laneId })?.role === "lead");
    return resolveLeadWinner(leads).winner ?? null;
  }

  async function notifyLead(leadAgent, text) {
    if (!leadAgent) return false;
    try {
      await sendMessage(leadAgent.id, text);
      return true;
    } catch (e) {
      console.warn(`[vibesquad] worker context guard: lead ${leadAgent.id} ping failed: ${e?.message ?? e}`);
      return false;
    }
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
    return Number.isFinite(used) && used > 0 ? used : 0; // unknown/absent count: 0, never a trigger
  };
  const runningNow = async (id) => (await currentWorker(id).catch(() => null))?.status === "running";

  /** A roster (startup / reconnect) or replayed snapshot: record the baseline, never send. An idle worker already over the line is marked seen. */
  function observeWorker(worker, options = {}) {
    if (isOut(worker)) {
      if (worker?.id) pendingWip.delete(worker.id);
      return { stage: "skip" };
    }
    const used = readUsed(worker, options.usedTokens);
    if (!used) return { stage: "none", usedTokens: 0 };
    lastSeen.set(worker.id, used);
    if (worker.status !== "running") episodes.delete(worker.id);
    // EXP14 (@per idea-1518): an Opus/Sonnet worker's vs.ctx arm shifts its ladder (exp14-ctx.mjs); unarmed = unchanged.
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

  /** The worker's running episode ended (turn_ended / not running): the hard rung needs a fresh soft in the next one. */
  function endEpisode(id) {
    episodes.delete(id);
  }

  async function evaluateWorker(worker, options = {}) {
    if (isOut(worker)) {
      if (worker?.id) {
        episodes.delete(worker.id);
        pendingWip.delete(worker.id);
      }
      return { stage: "skip" };
    }
    const used = readUsed(worker, options.usedTokens);
    if (!used) return { stage: "none", usedTokens: 0 };
    const prev = lastSeen.has(worker.id) ? lastSeen.get(worker.id) : marks[worker.id]?.seen?.tokens;
    lastSeen.set(worker.id, used);
    // EXP14 (@per idea-1518): an Opus/Sonnet worker's vs.ctx arm shifts its ladder (exp14-ctx.mjs); unarmed = unchanged.
    const thresholds = ctxThresholds(options.thresholds ?? getThresholds(worker), worker);
    const wipTokens = thresholds.wipTokens ?? WORKER_WIP_DEFAULT;
    const { softTokens, hardTokens } = thresholds;
    if (worker.status !== "running") {
      episodes.delete(worker.id); // idle / queued / starting / error: never an input (it would START a turn), never a lead ping
      // idea-1069: if fresh usage crossed the WIP checkpoint as the turn ended, hold the note for the worker's next turn (no wake).
      if (prev !== used && used >= wipTokens && used < softTokens && !marks[worker.id]?.wip && !marks[worker.id]?.soft) {
        pendingWip.add(worker.id);
      }
      return { stage: "not-running", usedTokens: used };
    }
    if (!episodes.has(worker.id)) episodes.set(worker.id, { softFired: false });
    const episode = episodes.get(worker.id);
    const hasPendingWip = pendingWip.has(worker.id) && !marks[worker.id]?.wip && !marks[worker.id]?.soft;
    if (prev !== undefined && prev === used && !hasPendingWip) return { stage: "stale", usedTokens: used }; // same count re-sent (label/meta upsert, replay)
    const fired = [];
    let lead;

    // WIP (idea-1069): worker-only commit-WIP checkpoint before soft. Steer-only so it never wakes an idle worker; if the turn just
    // ended (not running now or steer dropped), hold it in pendingWip for the worker's next turn. Superseded by soft if already >= softTokens.
    if (used >= wipTokens && used < softTokens && !marks[worker.id]?.wip && !marks[worker.id]?.soft) {
      if (!(await runningNow(worker.id))) {
        pendingWip.add(worker.id);
        return { stage: "not-running", usedTokens: used };
      }
      setMark(worker.id, "wip", new Date().toISOString());
      const wipText = isReadOnlyReviewWorker(worker) ? WORKER_REVIEWER_WIP_NUDGE : WORKER_WIP_NUDGE;
      let sent;
      try {
        sent = await sendMessage(worker.id, wipText, { steerOnly: true });
      } catch (e) {
        setMark(worker.id, "wip", null); // not delivered: the next fresh usage event retries
        throw e;
      }
      if (sent?.delivered === false) {
        setMark(worker.id, "wip", null);
        pendingWip.add(worker.id);
        return { stage: "not-running", usedTokens: used };
      }
      pendingWip.delete(worker.id);
      metric(worker, `worker-context wip ${worker.id} ${kTokens(used)} (wip ${kTokens(wipTokens)})${ctxMetricSuffix(worker, thresholds.ctx, "wip")}`);
      fired.push("wip");
    }

    // Soft: also covers a worker that jumped straight past hard (it still needs the wrap-up instruction).
    if (used >= softTokens && !marks[worker.id]?.soft) {
      pendingWip.delete(worker.id);
      const live = await currentWorker(worker.id).catch(() => null);
      if (live?.status !== "running") return { stage: "not-running", usedTokens: used };
      const turn = { ...worker, ...live };
      // Unreadable logs omit both turn clocks. Creation alone cannot prove inactivity.
      const clocks = deps.currentWorker ? live : worker;
      if ((clocks.lastPromptAt ?? clocks.lastProgressAt) != null && !hasRecentWorkerTurn(turn)) {
        const branch = await workerBranchState(worker, { cache: episode.mergeCache ??= {}, requireCleanUnit: true });
        if (branch === "merged") return { stage: "merged", usedTokens: used };
        if (branch === "unknown") return { stage: "unknown-branch", usedTokens: used };
        // The turn may have ended while Git was checking the unit.
        if (!(await runningNow(worker.id))) return { stage: "not-running", usedTokens: used };
      }
      setMark(worker.id, "soft", new Date().toISOString());
      const readOnlyReview = isReadOnlyReviewWorker(worker);
      const canAutoResume = effectiveAgentRole(worker) === "worker" && !readOnlyReview && !worker?.labels?.["vs.scheduler-attempt"] && isWorkerAutoResumeEnabled(worker, rootDir);
      const wrapText = readOnlyReview ? WORKER_REVIEWER_WRAP_NUDGE : canAutoResume ? WORKER_WRAP_NUDGE : WORKER_WRAP_NUDGE_NO_RESUME;
      let sent;
      try {
        // steerOnly (idea-169): the runner joins the worker's open turn or drops the nudge; it can never start or resume one.
        sent = await sendMessage(worker.id, wrapText, { steerOnly: true });
      } catch (e) {
        setMark(worker.id, "soft", null); // not delivered: the next fresh usage event retries
        throw e;
      }
      // A dropped nudge (no open turn to join, e.g. its turn just ended) still counts as the soft rung: the mark stays and the
      // lead is pinged (that ping goes to the lead, it never wakes the worker), so the hard rung can follow in this episode.
      const dropped = sent?.delivered === false ? String(sent.reason ?? "dropped") : null;
      episode.softFired = true;
      lead = await findLead(worker);
      const autoResume = !dropped && canAutoResume;
      const pinged = await notifyLead(
        lead,
        dropped
          ? `${nameOf(worker)} (${worker.id}) at ${kTokens(used)}: wrap-up nudge not delivered (${dropped}); spawn a fresh worker from its final note.`
          : autoResume
            ? `${nameOf(worker)} (${worker.id}) at ${kTokens(used)}: wrapping; VS will continue the work itself if it ends with CONTINUE:.`
            : `${nameOf(worker)} (${worker.id}) at ${kTokens(used)}: wrapping; spawn a fresh worker from its final note.`,
      );
      metric(worker, `worker-context soft ${worker.id} ${kTokens(used)} (soft ${kTokens(softTokens)}) lead=${lead?.id ?? "none"}${dropped ? ` (nudge dropped: ${dropped})` : ""}${lead && !pinged ? " (ping failed)" : ""}${ctxMetricSuffix(worker, thresholds.ctx, "handoff")}`);
      fired.push("soft");
    }

    // Hard: still running, in the same episode the soft rung fired in. One "respawn fresh now" to the lead; no cancel, no respawn.
    if (used >= hardTokens && episode.softFired && !marks[worker.id]?.hard && (fired.length || (await runningNow(worker.id)))) {
      lead = lead === undefined ? await findLead(worker) : lead;
      setMark(worker.id, "hard", new Date().toISOString());
      if (lead) {
        const last = defangPromptFences(String((await lastMessage(worker.id).catch(() => "")) || "").slice(-LAST_MESSAGE_MAX)).trim();
        const text =
          `${nameOf(worker)} (${worker.id}) at ${kTokens(used)} and still running: respawn fresh now. VS will not cancel it; you decide.` +
          `\n\nIts last message:\n${last || "(none yet)"}`;
        try {
          await sendMessage(lead.id, text);
        } catch (e) {
          setMark(worker.id, "hard", null);
          throw e;
        }
      }
      metric(worker, `worker-context hard ${worker.id} ${kTokens(used)} (hard ${kTokens(hardTokens)}) running lead=${lead?.id ?? "none"}${ctxMetricSuffix(worker, thresholds.ctx, "fail")}`);
      fired.push("hard");
    }

    const stage = fired.at(-1) ?? (marks[worker.id]?.hard ? "hard" : marks[worker.id]?.soft ? "soft" : marks[worker.id]?.wip ? "wip" : "none");
    return { stage, triggered: fired.length > 0, fired, usedTokens: used, leadId: lead?.id ?? null };
  }

  return { observeWorker, evaluateWorker, endEpisode, findLead, marks };
}
