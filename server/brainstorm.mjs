import { requireWake, wakeFields } from "./wake-origin.mjs";
import { briefOriginPath } from "./brief-origin.mjs";
import { inheritedCoordinatorProfile } from "./coordinator-profiles.mjs";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import os from "node:os";
import { effectiveAgentRole, findLaneInRegistry, findTeamInRegistry, formatDisplayTitle, isHiddenLane, isHubLane, isLiveAgent, isRetiredAgent, laneCodeFor, loadTeamsRegistry, resolveWorktreeRootPath, topicOf } from "./identity.mjs";
import { PLAN_HANDOFF_DEDUPE_MS, planLogFields } from "./plan-log.mjs";
import { classifyNeedsYouGate, formatChatFyiText, isNeedsYouType, isOrdinaryNewNeedsYou, NEEDS_YOU_CHAT_FYI_MAX_TEXT, validateNeedsYouFields, validateNeedsYouSlot } from "./needs-you-fields.mjs";
import { linesFromEnd, linesFromEndSync } from "./log-tail.mjs";
import { assertBuddyRestartAllowed } from "./buddy-restart-auth.mjs";
import { DEFAULT_PACK_PROFILES, findProfileOrFallback, loadProfiles, readCappedProviders, resolveProfileWithFailover, toPaseoSpawnConfig } from "./profiles.mjs";
import { FAILOVER_FROM_LABEL, isModelHardDisabled, isProfileDisabled, defaultCoordinatorProfile, customCoordinatorProfiles } from "./provider-failover.mjs";
import { liveRoles, roleNameHit, roleSpawnConfig } from "./spawn-route.mjs";
import { readJsonFileWithBom } from "./user-settings.mjs";
import { briefRootFor, laneWorkingDir } from "./brief-path.mjs";
import { defangPromptFences } from "./write-guards.mjs";
import { detachLiveChildrenViaClient, listDaemonAgents } from "./detach-children.mjs";
import { getBackend, isRunnerId, readRunnerAgentSync, sharedRunnerBackend } from "./backend/index.mjs";
import { SPAWN_TIMING, isWorktreeCleanupBusy } from "./backend/runner-backend.mjs";
import { BRIEF_HISTORY_KEEP, BRIEF_SHRINK_FROM, BRIEF_SHRINK_TO, backupBrief, writeBriefFile, writeFileAtomic } from "./brief-write.mjs";
import { liveInFlightBlock } from "./in-flight.mjs";
import { BOOT_CONTEXT_BUDGET, MORE_WORKERS_HINT, bootRoster, fitRows } from "./boot-roster.mjs";
import { refreshWhosHere } from "./whos-here.mjs";
import { readAgentLogTail } from "./compact-step.mjs";
import { assertTeamCanStart, resolveTeamsFilePath as resolveSharedTeamsFilePath } from "./teams-file.mjs";
import { effectiveCrunch } from "./crunch-pure.mjs";
import { buildFirstBuddyScan, shouldFirstBuddyScan } from "./first-buddy-scan.mjs";
import { fitReviewOverrideAuthText, parseReviewOverrideAuth } from "./route-override.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { checkBuddyRestartSpike } from "./usage-lifecycle.mjs";
import { isOwnerInputRow } from "./input-provenance.mjs";
import { safeSegment } from "./brainstorm-paths.mjs";

// import.meta.dirname is undefined when bundled into the Paseo plugin; fall back like server/hooks/agent-duties.ts.
const REPO_ROOT = resolve(process.env.VIBESQUAD_ROOT || (typeof import.meta.dirname === "string" ? join(import.meta.dirname, "..") : join(homedir(), "projects", "VibeSquad")));
const MAX_SUMMARY_CHARS = 20_000;
const MAX_LOG_TEXT = 240;

/**
 * Archive a retired Buddy without taking its lead and workers along (Paseo cascades archives to
 * children, docs/PLAN_BUGS_BATCH1.md block 0). Live children are detached first; if any detach fails,
 * the Buddy stays retired but unarchived rather than risk the cascade.
 */
export async function archiveBuddyKeepingChildren(client, agentId) {
  const backend = getBackend(client);
  if (typeof backend?.archiveAgent !== "function") return { archived: false, detached: [], failed: [] };
  const { detached, failed } = await detachLiveChildrenViaClient(client, agentId);
  if (detached.length) console.log(`[vibesquad] detached ${detached.length} child(ren) of ${agentId} before archive: ${detached.join(", ")}`);
  if (failed.length) {
    console.warn(`[vibesquad] kept ${agentId} unarchived: could not detach ${failed.map((f) => f.id).join(", ")}`);
    return { archived: false, detached, failed };
  }
  await backend.archiveAgent(agentId).catch(() => {});
  return { archived: true, detached, failed };
}

/** The agent backend a server-side caller works through: the runner. */
export function createAgentClient(_rootDir = REPO_ROOT) {
  return sharedRunnerBackend();
}

function resolveTeamsFilePath(rootDir = REPO_ROOT) {
  return resolveSharedTeamsFilePath(rootDir);
}

function loadTeamsConfig(rootDir = REPO_ROOT) {
  const file = resolveTeamsFilePath(rootDir);
  const res = readJsonFileWithBom(file, { label: "teams.json", fallback: { teams: [] }, recordWarning: true });
  return res.data ?? { teams: [] };
}

/** Lane-name Buddy title: `<lane name>[ · topic]` (docs/NAMING.md; formatDisplayTitle). */
export function buddyTitle(laneId, laneName, topic, rootDir = REPO_ROOT) {
  const teams = loadTeamsConfig(rootDir).teams;
  const list = Array.isArray(teams) ? teams : [];
  const code = laneCodeFor(laneId, list);
  const found = findLaneInRegistry(laneId, list);
  const needle = String(laneId ?? "").toLowerCase();
  const isHub = found
    ? isHubLane(found.team, found.lane)
    : list.some((t) => String(t.id).toLowerCase() === needle && isHubLane(t, { id: t.id }));
  return formatDisplayTitle({ role: "brainstorm", laneId, laneName, code, topic, hub: isHub });
}

function laneDisplayName(laneId, rootDir = REPO_ROOT) {
  const cfg = loadTeamsConfig(rootDir);
  const needle = String(laneId ?? "").toLowerCase();
  for (const t of cfg.teams ?? []) {
    for (const l of t.lanes ?? []) {
      if (String(l.id).toLowerCase() === needle || (l.aliases ?? []).some((a) => String(a).toLowerCase() === needle)) {
        return { teamId: t.id, laneId: l.id, laneName: l.name || l.id };
      }
    }
  }
  for (const t of cfg.teams ?? []) {
    if (String(t.id).toLowerCase() === needle && isHubLane(t, { id: t.id })) {
      return { teamId: t.id, laneId: t.id, laneName: "RiffBot" };
    }
  }
  return { teamId: "", laneId: safeSegment(laneId), laneName: String(laneId || "vibesquad").replace(/-/g, " ") };
}

export { briefRootFor, laneWorkingDir };

export const NO_BRIEF_LINE = "(no brief yet)";

export function readBrainstormSummary(laneRaw, rootDir = REPO_ROOT, { teamId: teamHint = "" } = {}) {
  const resolved = laneDisplayName(laneRaw, rootDir);
  const laneId = resolved.laneId;
  const teamId = resolved.teamId || String(teamHint || "");
  const safeLane = safeSegment(laneId || laneRaw || "vibesquad");
  const relPath = `docs/brainstorm/${safeLane}.md`;
  // Only the lane's project dir counts; a stale copy under rootDir is ignored once the project dir resolves.
  const fullPath = join(briefRootFor(teamId, laneId, rootDir), "docs", "brainstorm", `${safeLane}.md`);
  const content = existsSync(fullPath) ? readFileSync(fullPath, "utf8") : NO_BRIEF_LINE;
  return { laneId: safeLane, path: relPath, fullPath, content };
}

export { BRIEF_HISTORY_KEEP, BRIEF_SHRINK_FROM, BRIEF_SHRINK_TO, backupBrief };

// The installed app's rootDir is its own runtime folder (no .git); a brief landing there is invisible to the lane.
export function isInstalledRuntime(rootDir) {
  return /[\\/]runtime$/i.test(resolve(rootDir)) && !existsSync(join(rootDir, ".git"));
}

/** `teamId` is the Squad id for a lane not yet in teams.json (createPin writes the brief before adding the lane). */
export function writeBrainstormSummary(laneRaw, content, rootDir = REPO_ROOT, { teamId: teamHint = "" } = {}) {
  const text = String(content ?? "");
  if (text.length > MAX_SUMMARY_CHARS) {
    throw new Error(`Summary is ${text.length} chars; must be <= ${MAX_SUMMARY_CHARS} chars (~5k tokens)`);
  }
  const resolved = laneDisplayName(laneRaw, rootDir);
  const laneId = resolved.laneId;
  const teamId = resolved.teamId || String(teamHint || "");
  const safeLane = safeSegment(laneId || laneRaw || "vibesquad");
  const relPath = `docs/brainstorm/${safeLane}.md`;
  const root = briefRootFor(teamId, laneId, rootDir);
  const dir = join(root, "docs", "brainstorm");
  mkdirSync(dir, { recursive: true });
  const fullPath = join(dir, `${safeLane}.md`);
  requireWake();
  const origin = wakeFields();
  if (origin.wakeOrigins) {
    const stamp = briefOriginPath(fullPath, text);
    mkdirSync(dirname(stamp), { recursive: true });
    writeFileAtomic(stamp, JSON.stringify(origin));
  }
  writeBriefFile(fullPath, safeLane, text);
  const fallback = resolve(root) === resolve(rootDir) && isInstalledRuntime(rootDir);
  if (fallback) {
    try {
      appendVsLogEntry({ teamId: teamId || "vibesquad", laneId: safeLane, agent: "server", type: "metric", text: `brief-fallback lane=${safeLane} path=${fullPath}` });
    } catch {}
  }
  return { laneId: safeLane, path: relPath, fullPath, content: text, ...(fallback ? { fallback: true } : {}) };
}

export function findNewestPlanFile(cwd, rootDir = REPO_ROOT) {
  const dirs = [cwd ? join(cwd, "docs") : null, join(rootDir, "docs")].filter(Boolean);
  for (const d of dirs) {
    try {
      if (!existsSync(d)) continue;
      const plans = readdirSync(d)
        .filter((f) => /^PLAN_.*\.md$/i.test(f))
        .map((f) => {
          const full = join(d, f);
          return { name: f, rel: `docs/${f}`, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (plans.length > 0) return plans[0].rel;
    } catch {}
  }
  return "docs/PLAN_BRAINSTORM_FLOW.md";
}

/**
 * The newest plan file this lane names: a `docs/PLAN_*.md` mentioned in its brief or in
 * `docs/lanes/<lane>/TASKS.json` (read from the lane's cwd, then the repo root), newest mtime first.
 * A fresh lane names none and gets "(none yet)", never another lane's plan from a shared docs/ folder.
 */
export function findLanePlanFile(cwd, rootDir = REPO_ROOT, laneId = "", briefText = "") {
  const texts = [String(briefText ?? "")];
  const safeLane = laneId ? safeSegment(laneId) : "";
  if (safeLane) {
    for (const base of [cwd, rootDir]) {
      if (!base) continue;
      try {
        const f = join(base, "docs", "lanes", safeLane, "TASKS.json");
        if (existsSync(f)) texts.push(readFileSync(f, "utf8"));
      } catch {}
    }
  }
  const named = new Set();
  for (const t of texts) for (const m of t.matchAll(/docs\/(PLAN_[\w.-]*\.md)/gi)) named.add(m[1]);
  let best = null;
  for (const name of named) {
    for (const base of [cwd, rootDir]) {
      if (!base) continue;
      try {
        const full = join(base, "docs", name);
        if (!existsSync(full)) continue;
        const mtime = statSync(full).mtimeMs;
        if (!best || mtime > best.mtime) best = { rel: `docs/${name}`, mtime };
        break;
      } catch {}
    }
  }
  return best ? best.rel : "(none yet)";
}

/** The newest same-agent handoff entry for the same plan inside the dedupe window of this lane log, or null. */
function recentPlanHandoff(laneLogPath, entry) {
  try {
    if (!existsSync(laneLogPath)) return null;
    const floor = Date.parse(entry.ts) - PLAN_HANDOFF_DEDUPE_MS;
    let n = 0;
    for (const line of linesFromEndSync(laneLogPath)) {
      if (++n > 300) break;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const t = Date.parse(e?.ts);
      if (Number.isFinite(t) && t < floor) break;
      if (e?.type === "handoff" && e.agent === entry.agent && e.lane === entry.lane && String(e.plan ?? "").toLowerCase() === entry.plan.toLowerCase()) return e;
    }
  } catch { /* an unreadable log never blocks a write */ }
  return null;
}

function serializeAttestedVerdict(verdict) {
  const cleanStr = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const chainScope = cleanStr(verdict.chain_scope)?.toLowerCase() === "ordinary" ? "ordinary" : null;
  const unit = cleanStr(verdict.unit);
  const assignedTip = cleanStr(verdict.assigned_tip);
  const attempt = cleanStr(verdict.attempt);
  const rawStarted = verdict.started_at;
  const startedMs = typeof rawStarted === "number" && Number.isFinite(rawStarted) && rawStarted >= 0
    ? rawStarted
    : (typeof rawStarted === "string" ? Date.parse(rawStarted) : NaN);
  const startedAt = Number.isFinite(startedMs) && startedMs >= 0 ? new Date(startedMs).toISOString() : null;
  const reviewBase = cleanStr(verdict.review_base);
  const pairMeta = verdict.mode === "pair"
    ? {
        mode: "pair",
        reviewer_family: cleanStr(verdict.reviewer_family),
        review_base: reviewBase,
        review_tip: cleanStr(verdict.review_tip),
        review_writers: cleanStr(verdict.review_writers),
      }
    : {};
  return {
    reviewer: String(verdict.reviewer),
    profile: verdict.profile ? String(verdict.profile) : null,
    line: String(verdict.line),
    branch: verdict.branch ?? null,
    writer_family: verdict.writer_family ?? null,
    ...(chainScope ? { chain_scope: chainScope } : {}),
    ...(unit ? { unit } : {}),
    ...(assignedTip ? { assigned_tip: assignedTip } : {}),
    ...(attempt ? { attempt } : {}),
    ...(startedAt ? { started_at: startedAt } : {}),
    ...(reviewBase ? { review_base: reviewBase } : {}),
    ...pairMeta,
    findings: Array.isArray(verdict.findings) ? verdict.findings : [],
  };
}

// idea-883: `verdict` is the server-attested reviewer verdict from digestLogRecord (vibesquad-api);
// only a `done` entry keeps it, and no endpoint passes a request body's value here.
// G2: `closes` (decision ids) is likewise only what /vs-log's resolveLogClose (server/decisions.mjs) allowed for the verified
// caller; only a `decision` entry keeps it.
export function appendVsLogEntry({ teamId, laneId, agent = "you", type = "metric", text, refs = [], plan = "", pass = false, silent = false, verdict = null, summary, decides, do: leanDo, alt, kind, gate, action, cardType, slot, replaces, askNonce, closes, duplicateOf, supersededBy, closeReason, chatFyi = false, actionAudit, actionRefusal, reviewOverrideAuthority }, { homeDir } = {}) {
  const baseHome = homeDir || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
  const safeTeam = safeSegment(teamId || "vibesquad");
  const safeLane = safeSegment(laneId || safeTeam || "vibesquad");
  const logType = String(type || "metric");
  const fullText = String(text ?? "").trim();
  const fittedAuth = logType === "decision" ? fitReviewOverrideAuthText(fullText, MAX_LOG_TEXT) : null;
  const maxTextLen = logType === "decision" && chatFyi === true ? NEEDS_YOU_CHAT_FYI_MAX_TEXT : MAX_LOG_TEXT;
  const rawText = fittedAuth ?? fullText.slice(0, maxTextLen);
  if (!rawText) throw new Error("log text cannot be empty");
  const pf = planLogFields(logType, rawText, plan, pass === true);
  const ny = validateNeedsYouFields(logType, rawText, { summary, decides, do: leanDo, alt, kind, gate: isNeedsYouType(logType) && gate === undefined ? "none" : gate, action });
  const ordinaryChatFyi = isOrdinaryNewNeedsYou({
    type: logType,
    gate,
    gateAmbiguous: ny?.gateAmbiguous,
    kind,
    action,
    cardType,
    refs,
    slot,
    replaces,
    askNonce,
    agent,
    text: rawText,
    summary: ny?.summary ?? summary,
    decides: ny?.decides ?? decides,
    do: ny?.do ?? leanDo,
    alt: ny?.alt ?? alt,
  });
  const gateAmbiguous = !ordinaryChatFyi && isNeedsYouType(logType) && (ny?.gateAmbiguous === true || classifyNeedsYouGate(gate) === "invalid");
  const slotKey = !ordinaryChatFyi && logType === "needs-you" ? validateNeedsYouSlot(slot) : undefined;
  const safeCloseReason = typeof closeReason === "string" ? closeReason.trim() : "";

  const entry = ordinaryChatFyi
    ? {
        ts: new Date().toISOString(),
        ...wakeFields(),
        agent: String(agent || "you"),
        lane: safeLane,
        team: safeTeam,
        type: "decision",
        chatFyi: true,
        text: formatChatFyiText(ny?.summary || rawText, ny?.do || ""),
        refs: Array.isArray(refs) ? refs.map(String) : [],
        ...(ny?.decides ? { decides: ny.decides } : {}),
        ...(ny?.do ? { do: ny.do } : {}),
        ...(ny?.alt ? { alt: ny.alt } : {}),
        ...(ny?.kind ? { kind: ny.kind } : {}),
        gate: "none",
      }
    : {
        ts: new Date().toISOString(),
        ...wakeFields(),
        agent: String(agent || "you"),
        lane: safeLane,
        team: safeTeam, // idea-2743: owning Squad on the row; logs/<team>--<lane>.jsonl is ambiguous when a team id contains `--`
        type: logType,
        text: pf.text,
        refs: Array.isArray(refs) ? refs.map(String) : [],
        ...(pf.plan ? { plan: pf.plan } : {}),
        ...(pf.plan && pf.pass ? { pass: true } : {}),
        ...(logType === "done" && silent === true ? { silent: true } : {}),
        ...(ny ?? {}),
        ...(gateAmbiguous ? { gateAmbiguous: true } : {}),
        ...(slotKey ? { slot: slotKey } : {}),
        ...(logType === "needs-you" && askNonce ? { askNonce } : {}),
        ...(logType === "decision" && chatFyi === true ? { chatFyi: true } : {}),
        ...(actionAudit ? { actionAudit } : {}), // Internal owner-action runner only.
        ...(actionRefusal ? { actionRefusal } : {}),
        ...(logType === "done" && verdict?.reviewer && verdict?.line
          ? { verdict: serializeAttestedVerdict(verdict) }
          : {}),
        ...(logType === "decision" && Array.isArray(closes) && closes.length
          ? {
              closes: closes.map(String),
              withdrawn: true,
              ...(typeof duplicateOf === "string" && /^n[yl]-[0-9a-f]{20}$/.test(duplicateOf) ? { duplicateOf } : {}),
              ...(typeof supersededBy === "string" && /^ny-[0-9a-f]{20}$/.test(supersededBy) ? { supersededBy } : {}),
              ...(safeCloseReason ? { closeReason: safeCloseReason } : {}),
            }
          : {}),
        // M1 (idea-2992): server-verified issuer authority at write time ("owner" | "overlord"), stamped only on auth grant rows.
        ...(logType === "decision" && (reviewOverrideAuthority === "owner" || reviewOverrideAuthority === "overlord") && parseReviewOverrideAuth(pf.text)
          ? { reviewOverrideAuthority }
          : {}),
      };
  const line = JSON.stringify(entry) + "\n";

  const logsDir = join(baseHome, "logs");
  const laneLogPath = join(logsDir, `${safeTeam}--${safeLane}.jsonl`);
  const tDir = join(baseHome, "teams", safeTeam);
  const teamLogPath = join(tDir, "log.jsonl");
  // Under a test runner without VS_ALLOW_REAL_HOME=1, never write into the developer's real ~/.vibesquad logs.
  if (isForbiddenRealHome(baseHome)) {
    return { entry, path: laneLogPath, teamLogPath, skipped: true };
  }
  if (actionAudit || entry.supersededBy) {
    // The team log controls replay. Persist it before attempting the lane copy.
    mkdirSync(tDir, { recursive: true });
    appendFileSync(teamLogPath, line, { encoding: "utf8", flush: true });
    try {
      mkdirSync(logsDir, { recursive: true });
      appendFileSync(laneLogPath, line, "utf8");
    } catch (error) {
      console.warn("[vibesquad] decision audit lane copy failed:", error);
    }
    return { entry, path: laneLogPath, teamLogPath };
  }

  mkdirSync(logsDir, { recursive: true });
  // idea-454: one handoff per (lane, agent, plan) per window, checked against the log itself so a CLI spawn, an MCP send and an
  // explicit `vs log handoff --plan` (separate processes) cannot double-log one Buddy -> lead handoff.
  if (entry.type === "handoff" && entry.plan) {
    const dup = recentPlanHandoff(laneLogPath, entry);
    if (dup) return { entry: dup, path: laneLogPath, teamLogPath, deduped: true };
  }
  appendFileSync(laneLogPath, line, "utf8");

  mkdirSync(tDir, { recursive: true });
  appendFileSync(teamLogPath, line, "utf8");

  return { entry, path: laneLogPath, teamLogPath };
}

/** Boot-prompt line for a successor Buddy in a Vibe mode Squad: the old Buddy's check-in heartbeat does not follow it. */
export const VIBE_HEARTBEAT_LINE =
  "- Vibe mode is ON: your predecessor's check-in heartbeat targets the old Buddy. Recreate it for yourself (`create_heartbeat`, same prompt, your agent id as target), then delete the old one.";

/** Boot-prompt rules for the Squad's hub Buddy (RiffBot). Appended only for the hub lane; a Team Buddy's prompt is unchanged. */
export const HUB_BOOT_RULES = [
  `- You are this Squad's hub (RiffBot). Keep \`## Teams\` (one line per Team: state + current block) and \`## Unsplit threads\` in the brief; add them if missing. Boot from them and the live Teams below.`,
  `- First message: <=6 lines (asks, decisions, visible changes to check; no agent status narration), plus the top split you'd propose now (a \`vs:spin-off\` block, still confirmed by the user).`,
  `- Never mark the hub done; never spawn a feature-lane Lead (exception: you may message or spawn the Overlord, the hub lane's Lead, for cross-lane ops). Team Buddies design; you sort and split.`,
];

const TEAM_STATES = new Set(["pinned", "done"]);

const sameLane = (a, laneId) => String(a?.labels?.lane || a?.labels?.lead || "").trim().toLowerCase() === String(laneId).toLowerCase();

/**
 * Live Teams block for a hub boot prompt: one line per non-hub, non-removed lane with its state and its
 * live lead's `job`. `agents` null means the daemon list could not be read. Pure.
 */
export function hubTeamsBlock({ team, agents, budget = BOOT_CONTEXT_BUDGET }) {
  const head = "Teams in this Squad (live, generated at boot):";
  const lanes = (team?.lanes ?? []).filter((l) => l.id !== "_other" && !isHubLane(team, l) && (l.state ?? "pinned") !== "removed" && !isHiddenLane(team, l));
  if (!lanes.length) return [head, "- (no Teams besides the hub yet)"].join("\n");
  const rows = lanes.map((l) => {
    const state = TEAM_STATES.has(l.state) ? l.state : "pinned";
    const lead = agents == null ? null : bootRoster(agents, l.id).lead;
    const job = String(lead?.labels?.job ?? "").trim();
    const who = agents == null ? "lead unknown" : lead ? `lead working${job ? `: ${job}` : ""}` : "no lead running";
    return `- ${l.name || l.id} (\`${l.id}\`) · ${state} · ${who}`;
  });
  const { kept, dropped } = fitRows(rows, budget - head.length - 1 - 40);
  return [head, ...kept, ...(dropped ? [`- +${dropped} more Teams ${MORE_WORKERS_HINT}`] : [])].join("\n");
}

// G1: how much of the old Buddy's log the carry scan reads (a 150k-token turn's tool output can push the owner's input past 512 KB).
const CARRY_LOG_BYTES = 4 * 1024 * 1024;
const CARRY_MAX_CHARS = 8_000;

/**
 * G1 (unit-buddy-midturn-restart): the owner's messages the agent never finished answering, from the raw runner-log events (oldest
 * first). Owner input = `owner: true` (set by the runner for the owner's composer only; agent sends, steers, nudges and /compact never
 * carry it). A turn answers the owner messages pending so far only if it COMPLETED and itself took an owner input: a VS-only turn
 * (the brief nudge) answers nothing. Not completed: an `error` in the turn (the Claude adapter logs `error` then a normal-looking
 * turn_done for a failed turn; ACP logs only the error), a cancel / error stopReason, or no turn_done at all (killed mid-turn).
 * `afterSeq` keeps only owner inputs newer than an earlier scan. Returns { text ("" = nothing unanswered), lastSeq }.
 */
export function unansweredOwnerMessages(events, { afterSeq = -1 } = {}) {
  const list = Array.isArray(events) ? events : [];
  let lastSeq = afterSeq;
  let pending = []; // { seq, text } owner inputs not yet answered
  const queued = []; // seqs logged with ownTurn:true while a turn was open; delivered only by inputs-consumed
  let turnOpen = false;
  let activeOwnerSeqs = new Set(); // owner input seqs delivered in the currently open turn
  let turnErrored = false;
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const seq = Number(e.seq);
    if (Number.isFinite(seq)) lastSeq = Math.max(lastSeq, seq);
    if (e.type === "status" && e.status === "running") {
      turnOpen = true;
      turnErrored = false; // a new turn starts: an error before it (e.g. a failed spawn) is not this turn's
    } else if (e.type === "input") {
      if (isOwnerInputRow(e) && typeof e.text === "string" && e.text.trim()) {
        pending.push({ seq, text: e.text.trim() });
        if (e.ownTurn === true && turnOpen) {
          queued.push(seq);
        } else {
          turnOpen = true;
          activeOwnerSeqs.add(seq);
        }
      } else if (e.ownTurn !== true) {
        turnOpen = true;
      }
    } else if (e.type === "inputs-consumed") {
      const done = queued.filter((qSeq) => !Number.isSafeInteger(e.upTo) || qSeq <= e.upTo);
      for (const qSeq of done) {
        queued.splice(queued.indexOf(qSeq), 1);
        if (e.how !== "dropped" && e.how !== "failed") activeOwnerSeqs.add(qSeq);
      }
    } else if (e.type === "error") {
      turnErrored = true;
    } else if (e.type === "turn_done") {
      const completed = !turnErrored && !/cancel|error/i.test(String(e.stopReason ?? ""));
      if (completed && activeOwnerSeqs.size > 0) {
        let upTo = -Infinity;
        for (const s of activeOwnerSeqs) if (Number.isFinite(s) && s > upTo) upTo = s;
        pending = pending.filter((p) => !activeOwnerSeqs.has(p.seq) && (queued.includes(p.seq) || !(p.seq <= upTo)));
      }
      activeOwnerSeqs = new Set();
      turnOpen = false;
      turnErrored = false;
    }
  }
  const texts = pending.filter((p) => !(p.seq <= afterSeq)).map((p) => p.text);
  let text = texts.join("\n\n");
  if (text.length > CARRY_MAX_CHARS) text = `[...]\n${text.slice(-CARRY_MAX_CHARS)}`; // the newest words matter most
  return { text, lastSeq };
}

const FIRST_BUDDY_TAIL = (laneId) =>
  `Summary loaded from docs/brainstorm/${laneId}.md. This is a fresh lane and you are its first Buddy: do not just confirm you are ready. Using the brief and the lane scan above, open with 3 proposed units. For each give: goal · likely files (from the scan) · done-check · stakes (normal | tierA-security | tierA-invariant | mechanical). Mark your lean, then ask one question: which unit to start. Keep it short.`;

export function buildBrainstormInitialPrompt({ laneId, laneUpper, buddyName, summaryContent, latestPlan, pendingPrompt, inFlight, vibeMode = false, hubTeams = "", autoRetire = false, standing = false, firstScan = "" }) {
  const tail =
    pendingPrompt && String(pendingPrompt).trim()
      ? `Pending message from the user to answer now:\n${defangPromptFences(String(pendingPrompt).trim())}`
      : autoRetire
        ? `Summary loaded from docs/brainstorm/${laneId}.md. Keep this first turn small: read the brief above, then wait for the user.`
        : firstScan
          ? FIRST_BUDDY_TAIL(laneId)
          : `Summary loaded from docs/brainstorm/${laneId}.md. Work the top Open item now: reply with your take or the next question on it, in a few short sentences. Ask the user only if you are blocked. Do not just confirm you are ready.`;

  return [
    `You are ${buddyName || `BRAINSTORM · ${laneUpper}`} (fresh start for lane \`${laneId}\`). Read the brief below before anything else.`,
    "",
    "Rules (BF-P1):",
    `- Update \`docs/brainstorm/${laneId}.md\` after every decision as a short diff (< ~5k tokens; sections: Who's here / Done when / Decided / Open / In flight). Keep \`## Done when\`. Never edit \`## Who's here\`; VibeSquad writes it. The brief is the handoff; do not write dated docs/BRAINSTORM_HANDOFF_*.md files.`,
    ...(hubTeams
      ? []
      : [
          standing
            ? `- Never complete the team yourself. When the lead reported PASS on the last plan block and nothing is Open, post "<Team> looks done. ✓ Goal shipped · Not yet" with the line \`vs:looks-done\` in a code fence (offers \`✓ Goal shipped\` on standing teams and \`✓ Mark complete\` on disposable teams).`
            : `- Never complete the team yourself. When the lead reported PASS on the last plan block and nothing is Open, post "<Team> looks done. ✓ Mark complete · Not yet" with the line \`vs:looks-done\` in a code fence.`,
        ]),
    `- To find your current lead for handoff: run \`vs who lead\`.`,
    `- Before handing off a plan that adds a command, rule or feature, check for an existing primitive (\`vs --help\`, the VS MCP tool list, skills). Name what you checked in the plan's Decided section.`,
    `- VibeSquad compacts you in place as your context grows. Keep the brief current; at the hard limit VibeSquad restarts you from the brief.`,
    ...(vibeMode ? [VIBE_HEARTBEAT_LINE] : []),
    ...(hubTeams ? HUB_BOOT_RULES : []),
    `- Latest plan file: \`${latestPlan}\``,
    "",
    `--- BEGIN docs/brainstorm/${laneId}.md ---`,
    defangPromptFences(summaryContent.trim()),
    `--- END docs/brainstorm/${laneId}.md ---`,
    "",
    ...(inFlight ? [inFlight, ""] : []),
    ...(firstScan ? [firstScan, ""] : []),
    ...(hubTeams ? [hubTeams, ""] : []),
    tail,
  ].join("\n");
}

const SPAWN_LAG_TICK_MS = 50;

// Per-step spawn timing (docs/PLAN_SPAWN_SPEED.md): marks are ms since start, flushed as one log line + one `spawn-timing` metric.
export function createSpawnTimer(kind) {
  const t0 = Date.now();
  const marks = [];
  let last = t0;
  // Event-loop lag (docs/PLAN_VS_SHIM_AND_SPAWN_HANG.md B2): worst timer drift of this process while the spawn ran. Rides on
  // the same `spawn-timing` metric; a large value means our own loop was blocked, not just Paseo.
  let lagMax = 0;
  let lagLast = Date.now();
  const lagTimer = setInterval(() => {
    const now = Date.now();
    lagMax = Math.max(lagMax, now - lagLast - SPAWN_LAG_TICK_MS);
    lagLast = now;
    if (now - t0 > 600_000) clearInterval(lagTimer);
  }, SPAWN_LAG_TICK_MS);
  lagTimer.unref?.();
  let lagStopped = false;
  const stopLag = () => {
    if (lagStopped) return;
    lagStopped = true;
    clearInterval(lagTimer);
    lagMax = Math.max(lagMax, Date.now() - lagLast - SPAWN_LAG_TICK_MS);
  };
  return {
    /** Stop the lag sampler without reporting (early returns and throws of the spawn path). Idempotent. */
    stop: stopLag,
    add(step, ms) {
      marks.push([step, ms]);
    },
    mark(step, sub) {
      const now = Date.now();
      marks.push(sub ? [step, now - last, sub] : [step, now - last]);
      last = now;
    },
    summary() {
      stopLag();
      return `${kind}: ${marks.map(([k, v, sub]) => `${k}=${v}ms${sub ? `(${sub})` : ""}`).join(" ")} total=${Date.now() - t0}ms loopLagMax=${Math.max(0, lagMax)}ms`;
    },
    flush({ teamId, laneId, agent }) {
      const text = `spawn-timing ${this.summary()}`;
      console.log(`[vibesquad] ${text}`);
      try {
        appendVsLogEntry({ teamId, laneId, agent, type: "metric", text });
      } catch {}
    },
  };
}

/** The createAgent sub-parts object (SPAWN_TIMING) rendered as `k=v,k=v`, or undefined when absent. */
function formatSpawnSubParts(parts) {
  return parts ? Object.entries(parts).map(([k, v]) => `${k}=${v}`).join(",") : undefined;
}

const restartedAgents = new Map();
const lastAutoRestartByLane = new Map();
const buddySpikeAlertedDay = new Set();
const buddySpikeCheckInFlight = new Set();
let buddySpikeGeneration = 0;

/** idea-3557: default cooldown window for deduping repeat automated Buddy restarts in the same lane/cause (5 min). */
export const BUDDY_RESTART_DEDUPE_COOLDOWN_MS = 5 * 60_000;
const DEDUPE_FILE = "buddy-restart-dedupe.json";
const DEDUPE_KEEP_MS = 24 * 60 * 60_000;

/** idea-3231 + idea-3557: map a free-form restart reason to a structured cause code. */
export function classifyBuddyRestartCause(reason, { isStart = false } = {}) {
  const r = String(reason ?? "").trim().toLowerCase();
  if (isStart || r === "start-brainstorm") return "first_start";
  if (/^auto.*(?:token|limit|cap|\d+k)/.test(r)) return "token_limit";
  if (/^auto.*(?:crash|error|exit|dead)/.test(r)) return "crash_recovery";
  if (/^auto/.test(r)) return "auto_other";
  if (r === "handoff") return "handoff";
  if (/^buddy-restart-verb\b/.test(r)) return "cli_restart";
  if (r === "manual" || !r) return "manual";
  if (/^(?:restart-request|drain)(?:$|[\s:_-])/.test(r)) return "restart_drain";
  return "other";
}

function dedupeFileOf(baseHome) {
  const dir = baseHome || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
  if (!dir || isForbiddenRealHome(dir)) return null;
  return join(dir, DEDUPE_FILE);
}

function isValidDedupeEntry(v, now) {
  const maxSkewMs = 60_000;
  return Boolean(v && typeof v === "object" && typeof v.ts === "number" && Number.isFinite(v.ts) && v.ts <= now + maxSkewMs && now - v.ts < DEDUPE_KEEP_MS);
}

function loadDedupeMap(baseHome, now = Date.now()) {
  const file = dedupeFileOf(baseHome);
  if (!file) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const valid = {};
    for (const [k, v] of Object.entries(raw)) {
      if (isValidDedupeEntry(v, now)) valid[k] = v;
    }
    return valid;
  } catch {
    return {};
  }
}

function saveDedupeMap(baseHome, map, now = Date.now()) {
  const file = dedupeFileOf(baseHome);
  if (!file) return;
  try {
    const pruned = {};
    for (const [k, v] of Object.entries(map)) {
      if (isValidDedupeEntry(v, now)) pruned[k] = v;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(pruned, null, 2));
  } catch { /* best-effort persistence */ }
}

const LOG_TS_RE = /"ts"\s*:\s*"([^"]+)"/;
const SPIKE_YIELD_EVERY = 2000;

export function maybeWarnBuddyRestartSpike({ teamId, laneId, agentId, baseHome, nowMs = Date.now() }) {
  try {
    const home = baseHome || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
    if (!home || isForbiddenRealHome(home)) return false;
    const day = new Date(nowMs).toISOString().slice(0, 10);
    const key = `${teamId}:${day}`;
    if (buddySpikeAlertedDay.has(key) || buddySpikeCheckInFlight.has(key)) return false;
    const logFile = join(home, "teams", safeSegment(teamId || "vibesquad"), "log.jsonl");
    const gen = buddySpikeGeneration;
    buddySpikeCheckInFlight.add(key);
    setImmediate(() => {
      void (async () => {
        if (gen !== buddySpikeGeneration || buddySpikeAlertedDay.has(key)) return;
        const recs = [];
        let scanned = 0;
        for await (const line of linesFromEnd(logFile)) {
          scanned += 1;
          if (scanned % SPIKE_YIELD_EVERY === 0) {
            await new Promise((r) => setImmediate(r));
            if (gen !== buddySpikeGeneration || buddySpikeAlertedDay.has(key)) return;
          }
          const tsMatch = LOG_TS_RE.exec(line);
          if (tsMatch) {
            const t = Date.parse(tsMatch[1]);
            if (Number.isFinite(t) && nowMs - t > 14 * 86_400_000) break;
          }
          if (!line.includes("brainstorm-restart")) continue;
          try {
            const e = JSON.parse(line);
            const t = Date.parse(e?.ts ?? "");
            if (!Number.isFinite(t)) continue;
            if (nowMs - t > 14 * 86_400_000) break;
            recs.push({ t, type: e.type, text: e.text });
          } catch { /* skip bad line */ }
        }
        if (gen !== buddySpikeGeneration || buddySpikeAlertedDay.has(key)) return;
        const spike = checkBuddyRestartSpike(recs, { nowMs });
        if (!spike.spiked) return;
        buddySpikeAlertedDay.add(key);
        const causeList = Object.entries(spike.causes).map(([k, n]) => `${k}=${n}`).join(",");
        const text = `buddy-restart-spike: ${spike.lastPerDay}/day vs ${spike.priorPerDay}/day (ratio=${spike.ratio ?? "new"}) causes=${causeList || "none"}`;
        console.warn(`[vibesquad] ${text}`);
        appendVsLogEntry({ teamId, laneId, agent: agentId, type: "metric", text }, { homeDir: home });
      })()
        .catch(() => { /* alerting never blocks a restart */ })
        .finally(() => {
          if (gen === buddySpikeGeneration) buddySpikeCheckInFlight.delete(key);
        });
    });
    return true;
  } catch { /* alerting never blocks a restart */ return false; }
}

export function resetBrainstormRestartState() {
  restartedAgents.clear();
  lastAutoRestartByLane.clear();
  buddySpikeAlertedDay.clear();
  buddySpikeCheckInFlight.clear();
  buddySpikeGeneration += 1;
}

function parseBrainstormTopic(agent) {
  return topicOf(agent).toLowerCase();
}

/** topic === ANY_TOPIC matches a Buddy of any topic (main or topic Buddy): "does this lane have a Buddy at all". */
export const ANY_TOPIC = Symbol("any-topic");

export function findExistingLaneBrainstorm(agents, laneId, topic = "") {
  if (!agents || !laneId) return null;
  const list = Array.isArray(agents)
    ? agents
    : agents instanceof Map
      ? [...agents.values()]
      : typeof agents[Symbol.iterator] === "function"
        ? [...agents]
        : [];
  const wantLane = String(laneId).trim().toLowerCase();
  const wantTopic = topic === ANY_TOPIC ? ANY_TOPIC : String(topic ?? "").trim().toLowerCase();
  const matches = list
    .map((item) => item?.agent ?? item)
    .filter(Boolean)
    .filter((a) => {
      // Closed is not retired: every agent is `closed` after a daemon restart, and a closed Buddy is
      // reopened from its session, never replaced (docs/PLAN_BUGS_BATCH1.md block 0c). Archived or a
      // retired role (former-brainstorm) still never counts.
      if (a.archivedAt || isRetiredAgent({ labels: a.labels ?? {} })) return false;
      // A restarted Buddy keeps role=brainstorm on the daemon until its backgrounded retire lands.
      if (restartedAgents.has(a.id)) return false;
      if (effectiveAgentRole({ ...a, status: undefined }) !== "brainstorm") return false;
      const labels = a.labels ?? {};
      const aLane = String(labels.lane || labels.lead || "").trim().toLowerCase();
      if (aLane !== wantLane) return false;
      return wantTopic === ANY_TOPIC || parseBrainstormTopic(a) === wantTopic;
    });
  // A running/idle Buddy beats a closed one; then newest first.
  const closed = (a) => (a.status === "closed" ? 1 : 0);
  matches.sort((a, b) => closed(a) - closed(b) || String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  return matches[0] ?? null;
}

const retiredTitleOf = (title) => {
  const t = String(title || "").trim() || "Buddy";
  return t.toLowerCase().startsWith("(old)") ? t : `(old) ${t}`;
};

/**
 * Backstop for one main Buddy per (team, lane, topic) (docs/PLAN_BUGS_BATCH2.md block 0): after a real
 * spawn of `newId`, retire every other unarchived role=brainstorm in the lane, live or closed. Closed
 * ones matter most: the plugin's agent.created retire skips them, so a closed old Buddy kept
 * role=brainstorm and came back when messaged. Retire = cancel (if live), "(old)" title,
 * former-brainstorm + vs.restarted-into, then archive with its children detached. Never throws.
 */
export async function retireOtherLaneBuddies(client, { newId, teamId, laneId, topic = "", exceptIds = [] }) {
  const retired = [];
  if (!client || !newId || !laneId) return retired;
  const backend = getBackend(client);
  const agents = await listDaemonAgents(client);
  const wantLane = String(laneId).toLowerCase();
  const wantTeam = String(teamId || "").toLowerCase();
  const wantTopic = String(topic || "").trim().toLowerCase();
  const skip = new Set([newId, ...exceptIds]);
  for (const a of agents) {
    if (!a?.id || skip.has(a.id) || a.archivedAt || restartedAgents.has(a.id)) continue;
    const labels = a.labels ?? {};
    if (effectiveAgentRole({ labels }) !== "brainstorm") continue;
    if (String(labels.lane || labels.lead || "").trim().toLowerCase() !== wantLane) continue;
    if (wantTeam && labels.team && String(labels.team).toLowerCase() !== wantTeam) continue;
    if (parseBrainstormTopic(a) !== wantTopic) continue;
    restartedAgents.set(a.id, { newAgentId: newId, ts: Date.now(), tokens: 0 });
    if (a.status !== "closed") await backend.cancelAgent?.(a.id)?.catch?.(() => {});
    const retiredLabels = { ...labels, role: "former-brainstorm", "vs.restarted-into": newId };
    await backend.updateAgent?.(a.id, { name: retiredTitleOf(a.title), labels: retiredLabels })?.catch?.(() => {});
    await archiveBuddyKeepingChildren(client, a.id);
    console.log(`[vibesquad] retired duplicate Buddy ${a.id} in ${teamId}/${laneId} (into ${newId})`);
    retired.push(a.id);
  }
  return retired;
}

// Pinned-team quick start (docs/PLAN_PINNED_FEATURES.md §3): concurrent "start-brainstorm" calls for the
// same lane share one spawn, so a double-click or two open tabs can't create two Brainstorms.
const startInFlight = new Map();

/**
 * O5: the route calls this BEFORE it spends an archive/spawn budget slot, so a denied callerId costs nothing. Throws a 403-tagged Error;
 * no callerId (owner) passes. A start-brainstorm with a callerId (restart_buddy on a lane with no Buddy, idea-95) is checked here against
 * the exact team/lane the start will spawn into. performBrainstormRestartOnce re-checks a restart's rule against its own records.
 */
export async function authorizeBuddyRestartRequest(body, rootDir = REPO_ROOT, { agentsForTest } = {}) {
  if (body?.callerId == null || body.callerId === "") return; // owner path
  const forbid = (why) => Object.assign(new Error(`buddy restart: forbidden: ${why}`), { status: 403 });
  const callerId = String(body.callerId);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(callerId)) throw forbid("bad callerId");
  let client = null;
  let backend = null;
  const load = async (id) => {
    // X1c: the caller and target records come from the runner (or the DI-only `agentsForTest`), never from a body roster.
    const listed = Array.isArray(agentsForTest) ? agentsForTest.map((a) => a?.agent ?? a).find((a) => a?.id === id) : null;
    if (listed) return listed;
    if (isRunnerId(id)) {
      const rec = readRunnerAgentSync(id);
      if (rec || !body.agentClient) return rec;
    }
    if (!client) {
      client = body.agentClient || createAgentClient(rootDir);
      backend = getBackend(client);
      if (!body.agentClient && typeof backend.connect === "function") await backend.connect().catch(() => {});
    }
    return (await backend.fetchAgent?.(id)?.catch(() => null))?.agent ?? null;
  };
  try {
    // The caller is validated first, before any target/start-brainstorm shortcut, so nothing a non-live caller sends gets past here.
    const caller = await load(callerId);
    if (!caller) throw forbid("caller not found");
    if (!isLiveAgent(caller)) throw forbid("only a live lead (or the owner) may restart a Buddy");
    const targetId = String(body.agentId || "").trim();
    const reason = String(body.reason || "").trim();
    const same = (x, y) => String(x ?? "").toLowerCase() === String(y ?? "").toLowerCase();
    // idea-1592: a first start names no real Buddy. A real agentId with reason "start-brainstorm" is NOT a first start (it would reach
    // the restart path with start semantics); with a callerId it is refused outright below.
    const isFirstStart = (!targetId || targetId === "start-brainstorm") && (targetId === "start-brainstorm" || reason === "start-brainstorm");
    if (isFirstStart) {
      // idea-95: a lane's first Buddy, same grants as a restart, plus the Squad's hub Buddy (idea-1592, isFirstStart grant). Check the
      // team/lane performBrainstormRestartOnce resolves (laneDisplayName), and only a canonical lane id of that team, so an alias, code or
      // unknown lane can't spawn a Buddy outside the grant.
      if (body.forceNew) throw forbid("forceNew is not allowed with a callerId");
      const rawLane = String(body.laneId || body.lane || "").trim();
      if (!rawLane) throw forbid("laneId is required");
      const laneId = safeSegment(rawLane);
      const resolved = laneDisplayName(rawLane, rootDir);
      const teams = loadTeamsRegistry(rootDir);
      const hit = resolved.teamId ? findLaneInRegistry(laneId, teams, resolved.teamId) : null;
      if (!hit || !same(hit.lane.id, laneId) || !same(hit.team.id, resolved.teamId) || !same(resolved.laneId, laneId)) throw forbid(`lane "${rawLane}" is not a lane id in the team registry`);
      const grant = assertBuddyRestartAllowed(caller, { labels: { team: hit.team.id, lane: hit.lane.id } }, teams, { isFirstStart: true });
      // rn-dd268d1961e2: the hub Buddy starts only a lane's main Buddy and writes nothing else. The Buddy-less bound itself is decided on
      // the lane's live roster in performBrainstormRestartOnce (any topic); this just keeps the request to what restart_buddy sends.
      if (grant === "hub-buddy-start" && (String(body.topic ?? "").trim() || body.summaryUpdate != null)) {
        throw forbid("a hub Buddy's first start takes no topic or summaryUpdate (it starts only a Buddy-less lane's main Buddy)");
      }
      return grant;
    }
    // Restarting an existing Buddy: strictly lead-only (lane lead or Overlord); a hub Buddy never restarts or archives one.
    if (effectiveAgentRole(caller) !== "lead") throw forbid("only a live lead (or the owner) may restart a Buddy");
    if (reason === "start-brainstorm") throw forbid("start-brainstorm names no agentId (a real Buddy restarts with another reason)");
    if (!targetId) throw forbid("agentId is required");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(targetId)) throw forbid("bad agentId");
    const target = await load(targetId);
    if (!target) throw forbid("target Buddy not found");
    if (!["brainstorm", "former-brainstorm"].includes(String(target.labels?.role ?? ""))) throw forbid("target is not a Buddy");
    const teams = loadTeamsRegistry(rootDir);
    const grant = assertBuddyRestartAllowed(caller, target, teams);
    // The fresh Buddy spawns into body.laneId when one is given (performBrainstormRestartOnce), so it must be the target's own lane:
    // otherwise a lead could restart its own Buddy into a lane outside its grant.
    const rawLane = String(body.laneId || body.lane || "").trim();
    if (rawLane) {
      const targetTeam = findTeamInRegistry(String(target.labels?.team ?? "").trim(), teams);
      const targetLane = findLaneInRegistry(String(target.labels?.lane || target.labels?.lead || "").trim(), teams, targetTeam?.id);
      const resolved = laneDisplayName(rawLane, rootDir);
      if (!targetLane || !same(safeSegment(rawLane), targetLane.lane.id) || !same(resolved.teamId, targetLane.team.id)) throw forbid(`lane "${rawLane}" is not the target Buddy's lane`);
    }
    return grant;
  } finally {
    if (client && !body.agentClient && typeof backend.close === "function") await backend.close().catch(() => {});
  }
}

/** opts.agentsForTest: DI-only roster for the caller re-check (never read from an HTTP body; X1c). */
export function performBrainstormRestart(body, rootDir = REPO_ROOT, opts = {}) {
  // O5: a named caller is authorized before the request can join (or start) an in-flight restart.
  // The grant rides along (server-side only, never from the body) so a hub Buddy's first start can't replace an existing Buddy.
  if (body?.callerId != null && body.callerId !== "") return authorizeBuddyRestartRequest(body, rootDir, opts).then((authGrant) => performBrainstormRestartDispatch(body, rootDir, { ...opts, authGrant }));
  return performBrainstormRestartDispatch(body, rootDir, opts);
}

function performBrainstormRestartDispatch(body, rootDir, opts = {}) {
  const isStart = String(body?.reason || "").trim() === "start-brainstorm" || String(body?.agentId || "") === "start-brainstorm";
  if (body?.forceNew) return performBrainstormRestartOnce(body, rootDir, opts);
  if (!isStart) {
    // A restart click while the first one is still spawning (createAgent took ~110 s at 04:24Z) shares that
    // spawn: two clicks made two Buddies, the second retired the first (docs/PLAN_BUGS_BATCH1.md block 0c).
    const oldId = String(body?.agentId || "").trim();
    if (!oldId) return performBrainstormRestartOnce(body, rootDir, opts);
    const rkey = `restart:${oldId}`;
    const busy = startInFlight.get(rkey);
    if (busy) return busy.then((r) => (r?.ok ? { ...r, reused: true, reason: "already-restarting" } : r));
    const once = performBrainstormRestartOnce(body, rootDir, opts).finally(() => startInFlight.delete(rkey));
    startInFlight.set(rkey, once);
    return once;
  }
  // Keyed on the team/lane/topic performBrainstormRestartOnce resolves (not the raw body), so a start naming teamId and one that omits
  // it share the spawn (rn-dd268d1961e2 Low).
  const { teamId: keyTeam, laneId: keyLane, topic: keyTopic } = resolveStartTarget(body, rootDir);
  const key = [keyTeam, keyLane, keyTopic].map((s) => String(s).trim().toLowerCase()).join(":");
  const pending = startInFlight.get(key);
  if (pending) return pending.then((r) => (r?.ok && r.newAgentId ? { ...r, reused: true, existingAgentId: r.newAgentId } : r));
  const run = performBrainstormRestartOnce(body, rootDir, opts).finally(() => startInFlight.delete(key));
  startInFlight.set(key, run);
  return run;
}

/** The team/lane/topic a request spawns into (oldLabels: the restarted Buddy's labels; none for a first start). */
function resolveStartTarget(body, rootDir, oldLabels = {}) {
  const laneHint = body.laneId || body.lane || oldLabels.lane || oldLabels.lead || "vibesquad";
  const resolved = laneDisplayName(laneHint, rootDir);
  const laneId = safeSegment(body.laneId || body.lane || resolved.laneId || "vibesquad");
  const teamId = safeSegment(resolved.teamId || body.teamId || body.team || oldLabels.team || "vibesquad");
  const topic = String(body.topic ?? oldLabels.topic ?? "").trim();
  return { resolved, laneId, teamId, topic };
}

async function performBrainstormRestartOnce(body, rootDir = REPO_ROOT, { agentsForTest, authGrant } = {}) {
  const reason = String(body.reason || "manual").trim();
  const agentId = String(body.agentId || (reason === "start-brainstorm" ? "start-brainstorm" : "")).trim();
  if (!agentId) throw new Error("agentId is required");

  const pendingPrompt = typeof body.pendingPrompt === "string" ? body.pendingPrompt : "";
  const timer = createSpawnTimer(agentId === "start-brainstorm" ? "new-buddy" : "buddy-restart");

  const injectedClient = body.agentClient || null;
  const client = injectedClient || (body.skipBackend ? null : (body.clientFactory || createAgentClient)(rootDir));
  const backend = getBackend(client);
  let oldAgent = body.oldAgent || null;
  let connected = Boolean(injectedClient);
  // Retiring the predecessor (cancel -> update -> archive, ~4-6 s) runs after the reply is sent; the client closes once it settles.
  let retireDone = null;
  try {
    if (client) {
      try {
        if (!injectedClient && typeof backend.connect === "function") {
          await backend.connect();
          connected = true;
          timer.mark("connect");
        }
        if (!oldAgent && agentId !== "start-brainstorm" && connected && typeof backend.fetchAgent === "function") {
          const fetched = await backend.fetchAgent(agentId).catch(() => null);
          oldAgent = fetched?.agent ?? null;
          timer.mark("fetchAgent");
        }
      } catch {
        if (!oldAgent) oldAgent = null;
      }
    }

    const oldLabels = { ...(oldAgent?.labels ?? {}) };
    // Only known Buddies restart: a lead, worker, unlabelled or unknown id would be retired and archived
    // (S4 mass-archive guard), so anything else fails closed.
    if (agentId !== "start-brainstorm" && !(oldAgent && ["brainstorm", "former-brainstorm"].includes(oldLabels.role))) {
      throw new Error(`not a brainstorm agent: ${agentId}`);
    }
    // O5: a request that names a callerId (`vs buddy restart` / restart_buddy) is re-checked here from the caller's own runner
    // record, so a direct HTTP call can't skip the tool layer. No callerId = the owner (local token / UI), unchanged.
    if (body.callerId != null && body.callerId !== "" && agentId !== "start-brainstorm") {
      const callerId = String(body.callerId);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(callerId)) throw Object.assign(new Error("buddy restart: forbidden: bad callerId"), { status: 403 });
      // X1c: the caller's record comes from the runner (or the DI-only agentsForTest), never from a body roster.
      let caller = Array.isArray(agentsForTest) ? agentsForTest.map((a) => a?.agent ?? a).find((a) => a?.id === callerId) ?? null : null;
      if (!caller && isRunnerId(callerId)) caller = readRunnerAgentSync(callerId);
      if (!caller && connected && client && typeof backend.fetchAgent === "function") {
        caller = (await backend.fetchAgent(callerId).catch(() => null))?.agent ?? null;
      }
      assertBuddyRestartAllowed(caller, oldAgent, loadTeamsRegistry(rootDir));
    }
    const { resolved, laneId, teamId, topic } = resolveStartTarget(body, rootDir, oldLabels);
    // Agent-driven starts can reopen a closed Buddy without running agent.create.
    // An explicit owner request may still reopen an existing conversation.
    if (body.callerId || reason.startsWith("auto")) assertTeamCanStart(teamId, rootDir);
    const laneUpper = (resolved.laneName || laneId).toUpperCase();

    if (agentId !== "start-brainstorm" && reason !== "start-brainstorm") {
      if (
        restartedAgents.has(agentId) ||
        oldLabels.role === "former-brainstorm" ||
        Boolean(oldLabels["vs.restarted-into"]) ||
        Boolean(oldAgent?.archivedAt)
      ) {
        return {
          ok: true,
          skipped: true,
          reason: "already-restarted",
          oldAgentId: agentId,
          newAgentId: oldLabels["vs.restarted-into"] || restartedAgents.get(agentId)?.newAgentId || null,
          laneId,
          teamId,
        };
      }
    }

    const cause = classifyBuddyRestartCause(reason, { isStart: agentId === "start-brainstorm" || reason === "start-brainstorm" });
    const safeReasonToken = reason.replace(/\s+/g, "_").slice(0, 64) || "manual";
    let liveForBoot; // live agent list for the boot prompt's In-flight block (undefined = not read yet)
    const laneCooldownKey = `${teamId}:${laneId}:${topic.toLowerCase()}`;
    if (reason.startsWith("auto")) {
      const now = Date.now();
      const cooldownMs = typeof body.cooldownMs === "number" ? body.cooldownMs : BUDDY_RESTART_DEDUPE_COOLDOWN_MS;
      const disk = loadDedupeMap(body.baseHome, now);
      const rawMem = lastAutoRestartByLane.get(laneCooldownKey);
      const memEntry = isValidDedupeEntry(rawMem, now) ? rawMem : null;
      const diskEntry = disk[laneCooldownKey] ?? null;
      const lastEntry = !memEntry ? diskEntry : !diskEntry ? memEntry : (diskEntry.ts > memEntry.ts ? diskEntry : memEntry);
      if (lastEntry && now - lastEntry.ts < cooldownMs) {
        const ageMs = now - lastEntry.ts;
        try {
          appendVsLogEntry({
            teamId,
            laneId,
            agent: agentId,
            type: "metric",
            text: `buddy-restart-deduped (${reason}) cause=${cause} prev=${lastEntry.newAgentId ?? "?"} ageMs=${ageMs}`,
          });
        } catch { /* best-effort metric */ }
        return {
          ok: true,
          skipped: true,
          reason: "cooldown-active",
          cause,
          retryAfterMs: Math.max(0, cooldownMs - ageMs),
          oldAgentId: agentId,
          newAgentId: lastEntry.newAgentId,
          laneId,
          teamId,
        };
      }
    }

    if ((reason === "start-brainstorm" || agentId === "start-brainstorm") && !body.forceNew) {
      // Fail closed: if the live-agent list can't be read (daemon restarting), spawning could create a
      // second Buddy for the lane. An empty list gets one retry before it is believed.
      const asList = (res) => (Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.agents) ? res.agents : null);
      const readLive = async () => {
        if (body.agents) return body.agents instanceof Map ? [...body.agents.values()] : Array.isArray(body.agents) ? body.agents : [];
        // A client was expected but never connected (runner restarting): unknown, not empty.
        if (client && !connected) return null;
        if (connected && client && typeof backend.fetchAgents === "function") {
          // Runner down (the supervisor is restarting it): unreadable list, not "no agents". fetchAgents below then fails closed.
          await backend.requireRunning?.().catch(() => {});
          const res = await backend.fetchAgents().catch(() => null);
          return asList(res);
        }
        if (connected && client && typeof backend.listAgents === "function") return asList(await backend.listAgents().catch(() => null));
        return [];
      };
      let liveAgents = await readLive();
      if (liveAgents && liveAgents.length === 0 && connected && client && !body.agents) {
        await new Promise((r) => setTimeout(r, typeof body.emptyRetryMs === "number" ? body.emptyRetryMs : 250));
        liveAgents = await readLive();
      }
      if (!liveAgents) {
        return { ok: false, spawned: false, reason: "agent-list-unavailable", error: "Could not read the live agent list; not starting a Buddy so the lane can't get a duplicate. Try again in a moment.", laneId, teamId };
      }
      timer.mark("fetchAgents");
      liveForBoot = liveAgents;
      const existing = findExistingLaneBrainstorm(liveAgents, laneId, topic);
      // idea-1592 / rn-dd268d1961e2: a hub Buddy's grant is "start a Buddy-less lane's first Buddy", decided here on the lane's live
      // roster (server-read; `agents` is never taken from an HTTP body) across every topic, so no body field (topic, team) can steer a
      // spawn past a Buddy the lane already has. Reusing the same-topic Buddy below spawns nothing and stays allowed.
      if (authGrant === "hub-buddy-start" && !existing) {
        const other = findExistingLaneBrainstorm(liveAgents, laneId, ANY_TOPIC);
        if (other) throw Object.assign(new Error(`buddy restart: forbidden: lane "${laneId}" already has a Buddy (${other.id}); a hub Buddy may only start a lane's first Buddy`), { status: 403 });
      }
      if (existing) {
        if (existing.labels && existing.labels.team !== teamId) {
          existing.labels = { ...existing.labels, team: teamId };
          await backend?.updateAgent?.(existing.id, { labels: existing.labels })?.catch?.(() => {});
        }
        // Reopen a closed Buddy (daemon restart unloads every session) from its saved session.
        const reopened = existing.status === "closed" && connected && typeof backend?.refreshAgent === "function";
        let reopenedAgent = null;
        let reopenFailed = existing.status === "closed" && !reopened; // nothing here can reopen it
        if (reopened) {
          if (body.callerId || reason.startsWith("auto")) assertTeamCanStart(teamId, rootDir);
          let refreshFailure = null;
          const refreshed = await backend.refreshAgent(existing.id).catch((e) => {
            // 409 (not resumable): replace. Any other runner failure (agent cap, runner down, IPC) leaves a resumable Buddy
            // alone: report the error rather than spawn a second one. (X1c dropped the Paseo-id "any throw → replace" branch.)
            // idea-3525 (Bug176 M1): a 409 WORKTREE_CLEANUP_BUSY (a backend that passes the busy lock through) is retryable.
            if (e?.status === 409 && !isWorktreeCleanupBusy(e)) {
              reopenFailed = true;
              console.warn(`[vibesquad] reopen ${existing.id} not resumable: ${e?.message ?? e}; spawning a replacement`);
            } else refreshFailure = e;
            return null;
          });
          if (refreshFailure) {
            console.warn(`[vibesquad] reopen ${existing.id} failed: ${refreshFailure?.message ?? refreshFailure}; not replacing`);
            // idea-249: a runner/daemon answer (it has a status, e.g. 503 AGENT_CAP) or a plain Error's text is shown; a system
            // error (fs/IPC, it has a `code`) names host paths, so it stays in the server log.
            const shown = Number.isInteger(refreshFailure?.status) || (refreshFailure?.constructor === Error && refreshFailure.code === undefined);
            const msg = shown ? String(refreshFailure.message) : "the runner call failed (see the server log)";
            return { ok: false, spawned: false, reason: "reopen-failed", error: `Could not reopen ${existing.title || existing.id}: ${msg}. Try again in a moment.`, existingAgentId: existing.id, laneId, teamId };
          }
          // A backend may hand back the agent still closed without throwing.
          const fresh = refreshed?.agent ?? refreshed;
          if (!reopenFailed && fresh?.status === "closed") reopenFailed = true;
          // A backend that returns nothing gives no status; the reload succeeded, so show it as idle.
          reopenedAgent = fresh?.id ? fresh : { ...existing, status: "idle", archivedAt: null };
        }
        // A Buddy that won't reopen is replaced (the post-spawn backstop retires it), never silently "reused".
        // idea-1592: a hub Buddy's grant only STARTS a Buddy-less lane's first Buddy; replacing (retiring) an existing one needs a lead or the owner.
        if (reopenFailed && authGrant === "hub-buddy-start") {
          throw Object.assign(new Error(`buddy restart: forbidden: lane "${laneId}" already has a Buddy (${existing.id}); a hub Buddy may only start a lane's first Buddy`), { status: 403 });
        }
        if (!reopenFailed) return {
          ok: true,
          reused: true,
          ...(reopened ? { reopened: true } : {}),
          existingAgentId: existing.id,
          newAgentId: existing.id,
          title: existing.title || buddyTitle(laneId, resolved.laneName, topic, rootDir),
          laneId,
          teamId,
          message: `Open existing brainstorm (${existing.title || existing.id})`,
          agent: reopenedAgent ?? existing,
        };
      }
    }

    const tokens =
      Number(body.usedTokens) ||
      Number(oldLabels["vs.mock-tokens"]) ||
      Number(oldAgent?.contextUsage?.usedTokens) ||
      Number(oldAgent?.lastUsage?.contextWindowUsedTokens) ||
      Number(oldAgent?.lastUsage?.inputTokens) ||
      0;

    if (typeof body.summaryUpdate === "string" && body.summaryUpdate.trim()) {
      writeBrainstormSummary(laneId, body.summaryUpdate, rootDir);
    }
    const summary = readBrainstormSummary(laneId, rootDir);
    // A never-spawned Team (e.g. an EFI pin) starts in its own repo, not wherever VibeSquad runs.
    const cwd = oldAgent?.cwd || laneWorkingDir(teamId, laneId, rootDir) || rootDir;
    const latestPlan = findLanePlanFile(cwd, rootDir, laneId, summary.content);

    const newTitle = buddyTitle(laneId, resolved.laneName, topic, rootDir);

    const profileOpts = { profilesPath: body.profilesPath, lane: laneId };
    const fallback = defaultCoordinatorProfile("brainstorm", body.provider || oldAgent?.provider, profileOpts);
    const fallbackProfileName = (fallback?.custom ? fallback.id : fallback?.name) ?? "brainstorm";
    // Remote callers can't send `profile` (REMOTE_FORBIDDEN_BODY_KEYS): the lane's lastProfile in teams.json decides.
    const bootTeams = loadTeamsConfig(rootDir).teams ?? [];
    const sameId = (x, y) => String(x ?? "").toLowerCase() === String(y ?? "").toLowerCase();
    const bootTeam = bootTeams.find((t) => sameId(t.id, teamId));
    const bootLane = bootTeam?.lanes?.find((l) => sameId(l.id, laneId));
    const laneLastProfile = typeof bootLane?.lastProfile === "string" ? bootLane.lastProfile.trim() : "";
    const { profiles: storedProfiles } = loadProfiles(body.profilesPath, { autoSeed: false });
    const profiles = [...storedProfiles, ...customCoordinatorProfiles("brainstorm", profileOpts)];
    const rawProfileName = typeof body.profileName === "string" ? body.profileName.trim() : "";
    const namedProfile = [...profiles, ...DEFAULT_PACK_PROFILES].find(p =>
      p?.role === "brainstorm" && (p.id === rawProfileName || String(p.name).toLowerCase() === rawProfileName.toLowerCase()),
    );
    const validProfileName = namedProfile ? rawProfileName
      : roleNameHit(rawProfileName, liveRoles(profiles, body.profilesPath))?.key === "brainstorm" ? "brainstorm" : undefined;
    const requestedProfile =
      typeof body.profile === "string" && body.profile.trim()
        ? body.profile.trim()
        : validProfileName;
    const inherited = String(oldLabels[FAILOVER_FROM_LABEL] || oldLabels.profile || laneLastProfile || fallbackProfileName).trim();
    const desiredProfileKey = requestedProfile || inheritedCoordinatorProfile("brainstorm", laneId, inherited);
    // P5c (idea-77): a role-name label ("brainstorm", from a role-name spawn) with no stored profile of that name respawns
    // from the role route (provider list skipping caps, tier rung model + effort), as the spawn hook routes it.
    // Only the brainstorm role: a worker/lead role name here ("Implement") falls back like any unknown profile.
    const roleHit = profiles.some((p) => String(p?.name ?? "").toLowerCase() === desiredProfileKey.toLowerCase())
      ? null
      : roleSpawnConfig(desiredProfileKey, {
          profiles,
          profilesPath: body.profilesPath,
          lane: laneId,
          usageList: body.forceProvider
            ? []
            : [
                ...(Array.isArray(body.usageProviders) ? body.usageProviders : []),
                ...Object.keys(
                  readCappedProviders({
                    useDiskCaps: true,
                    ...(body.cappedProviders !== undefined ? { cappedProviders: body.cappedProviders } : {}),
                    ...(body.cappedProvidersPath ? { cappedProvidersPath: body.cappedProvidersPath } : {}),
                  }),
                ).map((id) => ({ id, status: "exhausted", usedPct: 100 })),
              ],
        });
    const roleCfg = roleHit?.profile?.role === "brainstorm" ? roleHit : null;
    let profile = roleCfg ? roleCfg.profile : findProfileOrFallback(desiredProfileKey, fallbackProfileName, profiles, undefined, laneId);
    let failoverFrom;
    if (profile && !roleCfg && !body.forceProvider) {
      const cappedMap = readCappedProviders({
        useDiskCaps: true,
        ...(body.cappedProviders !== undefined ? { cappedProviders: body.cappedProviders } : {}),
        ...(body.cappedProvidersPath ? { cappedProvidersPath: body.cappedProvidersPath } : {}),
      });
      const usageList = [
        ...(Array.isArray(body.usageProviders) ? body.usageProviders : []),
        ...Object.keys(cappedMap).map((id) => ({ id, status: "exhausted", usedPct: 100 })),
      ];
      if (usageList.length > 0 || isProfileDisabled(profile, profileOpts)) {
        const fo = resolveProfileWithFailover(profile, profiles, usageList, {
          useDiskCaps: true,
          profilesPath: body.profilesPath,
          lane: laneId,
          ...(body.cappedProviders !== undefined ? { cappedProviders: body.cappedProviders } : {}),
        });
        if (fo.refusal) throw fo.refusal;
        if (fo.failedOver && fo.profile) {
          failoverFrom = fo.fromProfile;
          profile = fo.profile;
        }
      }
    }

    if (!profile || (body.forceProvider
      ? isModelHardDisabled(profile.provider, profile.model, profileOpts)
      : isProfileDisabled(profile, profileOpts))) throw new Error("no enabled Brainstorm provider is available");
    const spawnCfg = roleCfg?.spawnCfg ?? toPaseoSpawnConfig(profile);

    const provider = spawnCfg.provider;
    // A staged provider switch can override the profile's default model / mode / thinking with the values the
    // user picked in the top bar. Empty strings fall back to the profile's defaults so a bare profileName still works.
    const model = (typeof body.model === "string" && body.model.trim()) ? body.model.trim() : spawnCfg.model;
    if (isModelHardDisabled(provider, model, profileOpts)) throw new Error("Brainstorm model is disabled");
    const modeId = (typeof body.modeId === "string" && body.modeId.trim()) ? body.modeId.trim() : spawnCfg.modeId;
    const thinkingOptionId = (typeof body.thinkingOptionId === "string" && body.thinkingOptionId.trim()) ? body.thinkingOptionId.trim() : spawnCfg.thinkingOptionId;
    // When the caller staged an explicit model/mode/thinking override, the plugin's before("agent.create") and
    // enforceProfileAfterSpawn must keep those values instead of rewriting them back to the matched profile's defaults.
    const hasCallerOverride =
      (typeof body.model === "string" && body.model.trim()) ||
      (typeof body.modeId === "string" && body.modeId.trim()) ||
      (typeof body.thinkingOptionId === "string" && body.thinkingOptionId.trim());
    const featureValues = spawnCfg.featureValues ? { ...spawnCfg.featureValues } : undefined;

    const newLabels = {
      team: teamId,
      lane: laneId,
      lead: laneId,
      role: "brainstorm",
      ...(topic ? { topic } : {}),
      ...(oldLabels["vs.inbox-card-id"] ? { "vs.inbox-card-id": oldLabels["vs.inbox-card-id"] } : {}),
      profile: profile?.name || oldLabels.profile || fallbackProfileName,
      ...(failoverFrom ? { [FAILOVER_FROM_LABEL]: failoverFrom } : {}),
      ...(hasCallerOverride ? { "profile-override": "1" } : {}),
      "vs.restarted-from": agentId,
      "vs.restart-tokens": String(tokens),
      "vs.restart-reason": reason,
      "vs.restart-cause": cause,
      // Pinned-team quick start: the drawer shows "── Fresh session · from brief ⋯ ──" for this label.
      ...(body.mode === "quick-start" ? { "vs.fresh-session": "brief" } : {}),
    };
    timer.mark("prep");
    if (liveForBoot === undefined) {
      const src = body.agents
        ? (body.agents instanceof Map ? [...body.agents.values()] : body.agents)
        : connected && client && typeof backend.fetchAgents === "function"
          ? await Promise.race([
              backend.fetchAgents().then((r) => (Array.isArray(r) ? r : Array.isArray(r?.entries) ? r.entries : Array.isArray(r?.agents) ? r.agents : null)),
              new Promise((r) => setTimeout(() => r(null), 1500)),
            ]).catch(() => null)
          : null;
      liveForBoot = Array.isArray(src) ? src : null;
    }
    timer.mark("inFlight");
    const isBootHub = Boolean(bootTeam && !topic && (bootLane ? isHubLane(bootTeam, bootLane) : isHubLane(bootTeam, { id: laneId })));
    const hubTeams = isBootHub ? hubTeamsBlock({ team: bootTeam, agents: liveForBoot, budget: Math.floor(BOOT_CONTEXT_BUDGET / 2) }) : "";
    // G1: an auto restart (token cap) carries the owner's unanswered message to the successor's first input. A caller-supplied
    // pendingPrompt (the drawer's draft) wins. token-watch restarts only between turns, so this is usually empty: it catches a turn
    // that errored or was cancelled, or an owner message queued behind the turn that never started.
    const carryFromLog = reason.startsWith("auto") && agentId !== "start-brainstorm" && !pendingPrompt.trim();
    const readOldLog = () => {
      try {
        return typeof body.readAgentEvents === "function" ? body.readAgentEvents(agentId) : readAgentLogTail(agentId, CARRY_LOG_BYTES);
      } catch {
        return [];
      }
    };
    const carry = carryFromLog ? unansweredOwnerMessages(readOldLog()) : { text: "", lastSeq: -1 };
    if (carry.text) {
      try {
        appendVsLogEntry({ teamId, laneId, agent: agentId, type: "metric", text: `buddy-carry: owner message carried to the successor chars=${carry.text.length}` });
      } catch {}
    }
    const effectivePendingPrompt = pendingPrompt.trim() ? pendingPrompt : carry.text;
    // idea-1591: the first Buddy of a fresh pin lane gets a bounded lane scan + a 3-unit opening. Hub lanes, restarts and
    // briefs with any recorded decision keep the plain boot.
    const firstScan = shouldFirstBuddyScan({ reason, agentId, liveForBoot, teamId, laneId, isHub: isBootHub, summaryContent: summary.content })
      ? buildFirstBuddyScan({ summaryContent: summary.content, laneId, teamId, cwd, rootDir, baseHome: body.vsHome })
      : "";
    const initialPrompt = buildBrainstormInitialPrompt({
      firstScan,
      hubTeams,
      inFlight: liveInFlightBlock({ agents: liveForBoot, laneId, teamId, budget: BOOT_CONTEXT_BUDGET - hubTeams.length }),
      laneId,
      laneUpper,
      buddyName: newTitle,
      summaryContent: summary.content,
      latestPlan,
      pendingPrompt: effectivePendingPrompt,
      vibeMode: effectiveCrunch(bootTeam, bootLane?.id || resolved.laneId || laneId),
      autoRetire: reason.startsWith("auto"),
    });

    // The spawn env sets VS_BRIEF_INLINE, so the plugin won't log brief-injected; this is the live check for the lane.
    // idea-327: split the first prompt (the brainstorm initial prompt) like the plugin hook does, so brainstorm rows
    // carry the same firstPacket/firstArtifact/firstBrief/firstPlan attribution. The dynamic import + measure are
    // isolated from the metric write (an import failure falls back to firstPlan=initialPrompt.length, others 0) so the
    // boot-size metric is still emitted. The dynamic import avoids the brainstorm <-> agent-duties <-> lead-handoff cycle.
    let fp = { firstPacket: 0, firstArtifact: 0, firstBrief: 0, firstPlan: initialPrompt.length };
    try {
      const { measureFirstPromptParts } = await import("./hooks/agent-duties.ts");
      fp = measureFirstPromptParts(initialPrompt);
    } catch {}
    try {
      appendVsLogEntry({ teamId, laneId, agent: agentId, type: "metric", text: `boot-size role=brainstorm chars=${initialPrompt.length} brief=${summary.content.length} firstPacket=${fp.firstPacket} firstArtifact=${fp.firstArtifact} firstBrief=${fp.firstBrief} firstPlan=${fp.firstPlan}` });
    } catch {}
    try {
      appendVsLogEntry({ teamId, laneId, agent: agentId, type: "metric", text: `brief-inlined: lane=${laneId} chars=${summary.content.length}` });
    } catch {}
    let created = null;
    let spawnErrParts = null;
    if (connected && client && typeof backend.createAgent === "function") {
      const spawnStartMs = Date.now();
      try {
        created = await backend.createAgent({
          config: {
            provider,
            model,
            cwd,
            title: newTitle,
            modeId,
            thinkingOptionId,
            ...(featureValues && Object.keys(featureValues).length ? { featureValues } : {}),
            ...(spawnCfg.systemPrompt ? { systemPrompt: spawnCfg.systemPrompt } : {}),
          },
          ...(oldAgent?.workspaceId ? { workspaceId: oldAgent.workspaceId } : {}),
          initialPrompt,
          ...(effectivePendingPrompt.trim() ? {} : { serverPing: true }),
          labels: newLabels,
          // Labels never reach the plugin's before(agent.create); env does, so the profile is forced at spawn.
          env: { VS_ROLE: "brainstorm", ...(newLabels.profile ? { VS_PROFILE: newLabels.profile } : {}), ...(hasCallerOverride ? { VS_PROFILE_OVERRIDE: "1" } : {}), VS_LANE: laneId, VS_TEAM: teamId, VS_BRIEF_INLINE: "1" },
        });
      } catch (err) {
        spawnErrParts = err?.[SPAWN_TIMING] ?? null;
        if (!created) try {
          const raw =
            typeof backend.fetchAgents === "function"
              ? await backend.fetchAgents()
              : typeof backend.listAgents === "function"
                ? await backend.listAgents()
                : null;
          const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : Array.isArray(raw?.agents) ? raw.agents : [];
          for (const item of list) {
            const a = item?.agent ?? item;
            if (!a?.id || a.archivedAt || a.id === oldAgent?.id || a.id === agentId) continue;
            const labels = a.labels ?? {};
            const isLaneBs =
              effectiveAgentRole({ labels }) === "brainstorm" &&
              sameLane(a, laneId) &&
              (!teamId || !labels.team || sameId(labels.team, teamId)) &&
              parseBrainstormTopic(a) === topic.toLowerCase();
            if (!isLaneBs && a.title !== newTitle) continue;
            const ts = Date.parse(a.createdAt || a.updatedAt || "");
            const isRecent = Number.isFinite(ts) && ts >= spawnStartMs - 5000;
            if (a.status === "initializing" || a.status === "error" || isRecent) {
              await backend.archiveAgent?.(a.id)?.catch?.(() => {});
            }
          }
        } catch {}
        if (!created) {
          // The 252s stall lives on the timeout/throw path: report the partial per-await timing before failing.
          timer.mark("createAgent", formatSpawnSubParts(spawnErrParts));
          timer.flush({ teamId, laneId, agent: agentId });
          throw err;
        }
      }
    }

    const createParts = created?.[SPAWN_TIMING] ?? spawnErrParts;
    timer.mark("createAgent", formatSpawnSubParts(createParts));
    const spawned = Boolean(created?.id);
    if (!created) {
      created = {
        id: `bs-${laneId}-${Date.now().toString(36)}`,
        title: newTitle,
        provider,
        model,
        modeId,
        thinkingOptionId,
        ...(featureValues ? { featureValues } : {}),
        cwd,
        status: "idle",
        labels: { ...newLabels },
        updatedAt: new Date().toISOString(),
        pendingPermissions: [],
        requiresAttention: false,
      };
    } else {
      const mergedLabels = { ...(created.labels ?? {}), ...newLabels };
      delete mergedLabels["vs.mock-tokens"];
      created = {
        ...created,
        title: created.title || newTitle,
        modeId: created.modeId ?? modeId,
        thinkingOptionId: created.thinkingOptionId ?? thinkingOptionId,
        ...(featureValues && !created.featureValues ? { featureValues } : {}),
        labels: mergedLabels,
      };
    }

    if (agentId !== "start-brainstorm") {
      const retiredLabels = {
        ...oldLabels,
        role: "former-brainstorm",
        "vs.restarted-into": created.id,
      };
      delete retiredLabels["vs.mock-tokens"];
      restartedAgents.set(agentId, { newAgentId: created.id, ts: Date.now(), tokens });
      if (oldAgent && typeof oldAgent === "object") {
        oldAgent.labels = retiredLabels;
        oldAgent.archivedAt = oldAgent.archivedAt || new Date().toISOString();
      }
      if (connected && client) {
        const rawOldTitle = String(oldAgent?.title || newTitle).trim();
        const retiredTitle = rawOldTitle.toLowerCase().startsWith("(old)") ? rawOldTitle : `(old) ${rawOldTitle}`;
        const retireT0 = Date.now();
        retireDone = (async () => {
          await backend.cancelAgent?.(agentId)?.catch?.(() => {});
          await backend.updateAgent?.(agentId, { name: retiredTitle, labels: retiredLabels })?.catch?.(() => {});
          await archiveBuddyKeepingChildren(client, agentId);
          console.log(`[vibesquad] spawn-timing retire-background=${Date.now() - retireT0}ms`);
        })().catch(() => {});
        if (reason.startsWith("auto")) {
          await retireDone;
          retireDone = null;
          // G1: an owner message that reached the old Buddy while its successor spawned (createAgent can take minutes) went into a
          // turn the retire just cancelled: hand it to the successor as the owner's own send.
          if (carryFromLog && spawned && typeof backend.sendAgentPrompt === "function") {
            const late = unansweredOwnerMessages(readOldLog(), { afterSeq: carry.lastSeq });
            if (late.text) {
              await backend.sendAgentPrompt(created.id, late.text, { owner: true }).catch((e) => console.warn(`[vibesquad] buddy-carry late ${agentId} -> ${created.id}: ${e?.message ?? e}`));
              try {
                appendVsLogEntry({ teamId, laneId, agent: agentId, type: "metric", text: `buddy-carry: late owner message forwarded to ${created.id} chars=${late.text.length}` });
              } catch {}
            }
          }
        }
      }
    }
    if (reason.startsWith("auto")) {
      appendVsLogEntry({
        teamId,
        laneId,
        agent: agentId,
        type: "metric",
        text: `brainstorm-retired (${reason}): ${tokens} tok, successor=${created.id}`,
        refs: [summary.path, created.id],
      });
      try {
        const live = body.agents
          ? body.agents instanceof Map ? [...body.agents.values()] : body.agents
          : connected && client
            ? await listDaemonAgents(client)
            : null;
        if (Array.isArray(live) && live.length) {
          const withoutOld = live.filter((a) => (a?.agent ?? a)?.id !== agentId);
          if (spawned && !withoutOld.some((a) => (a?.agent ?? a)?.id === created.id)) {
            withoutOld.push(created);
          }
          refreshWhosHere({ laneId, agents: withoutOld, rootDir });
        }
      } catch {}
    }
    if (spawned) {
      // Backstop (PLAN_BUGS_BATCH2 block 0): the start-brainstorm path above never retires anyone, and the
      // plugin's agent.created retire skips closed Buddies. Wait a moment so the plugin retires the live ones
      // first (with its brief snapshot); this then catches whatever is still role=brainstorm in the lane.
      // It uses its own client so the spawn's client still closes as soon as the restart retire settles.
      const delayMs = typeof body.backstopDelayMs === "number" ? body.backstopDelayMs : 5000;
      const newId = created.id;
      void (async () => {
        await new Promise((r) => setTimeout(r, delayMs).unref?.()); // the HTTP server keeps the process up
        const c = getBackend(injectedClient || (body.clientFactory || createAgentClient)(rootDir));
        try {
          if (!injectedClient) await c.connect?.();
          await retireOtherLaneBuddies(c, { newId, teamId, laneId, topic, exceptIds: [agentId] });
        } finally {
          if (!injectedClient) await c.close?.()?.catch?.(() => {});
        }
      })().catch((e) => console.warn(`[vibesquad] duplicate-Buddy backstop failed: ${e?.message ?? e}`));
    }
    timer.flush({ teamId, laneId, agent: created.id });

    // idea-3018 / idea-3231: record buddy restart metric only after the successor spawn succeeds, with structured cause/reason codes.
    if (reason === "handoff") {
      appendVsLogEntry({
        teamId,
        laneId,
        agent: agentId,
        type: "metric",
        text: `tokens-per-plan-handoff: ${tokens} tok (${latestPlan})`,
        refs: [latestPlan, summary.path],
      });
    }
    appendVsLogEntry({
      teamId,
      laneId,
      agent: agentId,
      type: "metric",
      text: `brainstorm-restart cause=${cause} reason=${safeReasonToken} (${reason}): ${tokens} tok -> spawning fresh ${buddyTitle(laneId, resolved.laneName, "", rootDir)}`,
      refs: [summary.path, latestPlan],
    });
    maybeWarnBuddyRestartSpike({ teamId, laneId, agentId: created.id, baseHome: body.baseHome });

    if (reason.startsWith("auto")) {
      const entry = {
        newAgentId: created.id,
        ts: Date.now(),
        oldAgentId: agentId,
        cause,
        reason: safeReasonToken,
      };
      lastAutoRestartByLane.set(laneCooldownKey, entry);
      const disk = loadDedupeMap(body.baseHome);
      disk[laneCooldownKey] = entry;
      saveDedupeMap(body.baseHome, disk);
    }

    return {
      ok: true,
      ...(reason.startsWith("auto") ? { retired: true } : {}),
      oldAgentId: agentId,
      newAgentId: created.id,
      title: created.title || newTitle,
      laneId,
      teamId,
      cause,
      usedTokens: tokens,
      summaryPath: summary.path,
      latestPlan,
      spawnConfig: spawnCfg,
      profile: newLabels.profile,
      agent: created,
      ...(pendingPrompt ? { pendingPrompt } : {}),
    };
  } finally {
    timer.stop(); // every return/throw path: the 50ms lag sampler must not outlive the spawn
    if (!injectedClient && client && typeof backend.close === "function") {
      if (retireDone) retireDone.finally(() => backend.close().catch(() => {}));
      else await backend.close().catch(() => {});
    }
  }
}
