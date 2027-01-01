import { mayWake, resolveWakeSources, wakeFields, withWakeOrigins } from "./wake-origin.mjs";
import { briefOriginPath } from "./brief-origin.mjs";
// K1 (PLAN_INBOX_TOP3_1121, idea-416): idle-lane kick. A lane whose live lead (or its Buddy, when the lane has no lead) has sat idle past
// idleMs with NO running workers, NO armed watch, NO lane-wide needs-you / permission prompt, but OPEN work, gets ONE steer naming the top item.
// A second idle episode on the same item within escalateMs goes to the Squad Overlord instead; at most 1 kick + 1 escalation per item. Reuses the watch-sets
// Recorded TASKS.json units are different (12-24): they are promised work, so an idle lead is nudged again after 10, 20, 40, then every
// 60 min until each unit is done or blocked, or the lead really works again. A lane with units but no live lead is told to the Overlord once
// per unit list and loss of a lead; its Buddy is never nudged about them. The Overlord also gets a throttled Squad capacity nudge.
// Two ignored unit nudges: other lanes escalate once, the hub puts a "Work stopped" note on Home.
// plumbing: listWatches (armed check), findOpenWorkersForLead's worker rule, readLaneLogEntries. All I/O is injected so tests use fake clocks.
import { open, readFile } from "node:fs/promises";
import { mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { isOpenUnit, openUnitsOf, GOAL_MAX } from "./lane-open-units.mjs";
import { checkStudioSpawnGate } from "./studio-allocator.mjs";
import { isOneChatWorkScope, isWorkWakeBlocked, listWakeWork, readSchedulerState, teams as schedulerTeams } from "./studio-scheduler.mjs";
import { onClassicRestored, resolveTeamsWritePath } from "./teams-file.mjs";
import { OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { liveReplyLead, withReplyLane } from "./owner-replies.mjs";
import { defangPromptFences } from "./write-guards.mjs";
import { asleepTeamIds, effectiveAgentRole, isLiveAgent, readTeamsConfig, resolveAgentIdentity, isDigestAgent } from "./identity.mjs";
import { isHubLane } from "./lane-pure.mjs";
import { ownerNeedsYouOf } from "./token-flag-text.mjs";
import { watchesPath } from "./watch-sets.mjs";
import { CAPPED_HANDOFF_LABEL, findOpenWorkersForLead, laneChipsContext, safeSegment } from "./lead-handoff.mjs";
import { briefRootFor } from "./brief-path.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import { capKin, effectiveProviderMode, normalizeProviderFamily, quotaWindowCaps, readCappedProviders, ROLE_PROVIDER_CHAINS } from "./provider-failover.mjs";
import { modelRows } from "./provider-registry.mjs";
import { liveQuotaUsage } from "./limits-read.mjs";
import { getInboxPath, parkUntilMs, UNASSIGNED_LANE } from "./inbox.mjs";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { clearWorkStopped, setWorkStopped } from "./work-stopped.mjs";
import { quietHoursRefusal } from "./quiet-hours.mjs";
import { DECISIONS_OLD_RUN, logItemId } from "./decisions.mjs";
import { linesFromEnd, linesFromEndSync } from "./log-tail.mjs";
import {
  coversFull,
  coversServer,
  deferralChain,
  DONE_CHAIN_MAX_MS,
  DRAIN_LOG_SLACK_MS,
  DRAIN_WINDOW_MS,
  isDrainedFeedback,
  listRestartRecords,
  matchRestartResult,
} from "./restart-coord.mjs";
import {
  DEFAULT_DEADLINE_MIN,
  FIRING_TIMEOUT_MS,
  MAX_DEADLINE_MIN,
  readRestartRequest,
  tipMatches,
} from "./restart-request.mjs";

// C2 (PLAN_CRUNCH_MODE): re-exported for read-only reuse by crunch-toggle.mjs (liveness / role / busy predicates).
export { effectiveAgentRole, isLiveAgent };

export const IDLE_KICK_MIN = 10;
export const IDLE_KICK_ESCALATE_MIN = 30;
export const IDLE_KICK_TICK_MS = 60_000;
export const IDLE_KICK_WORK_TTL_MS = 5 * 60_000;
export const IDLE_CAPACITY_NUDGE_MIN = 30;
export const UNIT_NUDGE_GAPS_MIN = [10, 20, 40, 60]; // before nudge 1, 2, 3, then every 60
export const UNIT_NUDGE_IGNORED = 2; // ignored nudges in a row before the owner note (hub) or the escalation (other lanes)
const NUDGE_REPLY_MS = 3 * 60_000; // a turn starting this soon after a nudge is the reply to it, not new work...
const WORK_TURN_MS = 5 * 60_000; // ...unless it runs this long
const BG_HELD_MAX_MS = 60 * 60_000; // a lead parked on its own background shell counts as working this long
const LOG_TAIL_BYTES = 256 * 1024;
const NEEDS_YOU_MAX_AGE_MS = 7 * 24 * 3_600_000;
const OPEN_DRAIN_STATES = new Set(["requested", "draining", "ready", "firing"]);
const DRAINED_TIP_RE = /^restart-feedback:\s*drained restart\b\s*([^\s,;'"]*)/i;
export const IDLE_KICK_BLOCKER_TTL_MS = 6 * 3_600_000; // idea-3400: how long a `blocker` entry holds the cards it names from kicks
export const IDLE_KICK_QUEUED_TTL_MS = 72 * 3_600_000; // idea-4484: how long an unreleased Hub `queued` entry holds cards/tokens
export const BUSY = new Set(["running", "queued", "initializing", "starting", "working"]);

export const kickText = (item) => `You are idle with open work: ${item}. Pick the next and go (R13); if blocked, log needs-you.`;
const awaitLandText = (item) => `Your queued tips are waiting on the Hub. Start the next independent reversible slice: ${item}.`;
export const escalateText = (lane, item, mins) => `Lane ${lane} went idle again on "${item}" within ${mins} min of an idle-kick and has not moved. Unblock it or re-route it.`;

const isOwnerStopped = (a) => Boolean(String(a?.labels?.[OWNER_STOPPED_LABEL] ?? a?.config?.labels?.[OWNER_STOPPED_LABEL] ?? "").trim());

/** A freshly fetched agent may be nudged: still live (not archived or retired), not owner-stopped, idle, and not waiting on the owner. */
const canTakeNudge = (a) => isLiveAgent(a) && !isOwnerStopped(a) && String(a.status ?? "").toLowerCase() === "idle" && !a.pendingPermissions?.length && a.requiresAttention !== true;

const oneLine = (x) => String(x ?? "").replace(/\s+/g, " ").trim();
const unitList = (texts, lane) => `${texts.slice(0, 3).map(oneLine).join("; ")}${texts.length > 3 ? ` (+${texts.length - 3} more: vs task list --lane ${lane})` : ""}`;
export const unitNudgeText = (texts, lane) => `You are idle with open recorded work: ${unitList(texts, lane)}. Act on your lean and keep going; do not stop to ask. An open owner question holds only the units it names. Mark a unit done or blocked when it is.`;
export const noLeadText = (lane, texts) => `Lane ${lane} has open recorded work but no live lead: ${unitList(texts, lane)}. Start a lead for it, or mark the units done or blocked.`;
export const unitEscalateText = (lane, item, n) => `Lane ${lane} ignored ${n} nudges in a row on "${item}" and has not moved. Unblock it or re-route it.`;

async function readJsonAsync(file, fallback) {
  try {
    return JSON.parse((await readFile(file, "utf8")).replace(/^﻿/, ""));
  } catch {
    return fallback;
  }
}

/** Open TASKS.json units (live states only) -> "unit-id: goal" strings. Async: never blocks the server loop. */
export async function openTaskUnits(tasksPath) {
  return (await openTaskItems(tasksPath)).map(item => item.text);
}

// Match handoff language, not incidental mentions of a merge or a push.
const AWAIT_LAND = /^(?:sent hub\d*|wait hub\d* push|await(?:ing)? land(?:ing)?)\b/i;
const AWAIT_LAND_VETO = /hold|held|fail|park|cancel|escalat|owner/i;

async function openTaskItems(tasksPath, { onBlockedUnit, onAwaitLand, onTaskUnits } = {}) {
  const j = await readJsonAsync(tasksPath, {});
  onTaskUnits?.(Array.isArray(j?.units) ? j.units.filter((u) => u && typeof u === "object") : []);
  if (onBlockedUnit && Array.isArray(j?.units) && j.units.some((u) => String(u?.status).toLowerCase() === "blocked")) {
    onBlockedUnit();
  }
  if (onAwaitLand && Array.isArray(j?.units)) {
    const unfinished = j.units.filter((u) => String(u?.status).toLowerCase() !== "done");
    if (unfinished.length && unfinished.every((u) => {
      return String(u?.status).toLowerCase() === "blocked" && u.id && !Object.hasOwn(u, "reason") &&
        typeof u.goal === "string" && AWAIT_LAND.test(u.goal) && !AWAIT_LAND_VETO.test(u.goal);
    })) onAwaitLand(JSON.stringify(unfinished.map((u) => u.id).sort()));
  }
  return openUnitsOf(j).map(u => ({
    text: `${u.id}${u.goal ? `: ${String(u.goal).slice(0, GOAL_MAX)}` : ""}`, unit: u,
  }));
}

const STATE_CLOSED = "landed|done|merged";
const STATE_OPEN = "todo|open|pending|not started|queued|running|in progress";
const STATE_HELD = "blocked|held|parked";
const BLOCK_STATE_RE = new RegExp(
  `(?<![\\w-])(?:not\\s+(?:yet\\s+)?(?:done|merged|landed|blocked|held|parked)|(${STATE_CLOSED})|(${STATE_OPEN})|(${STATE_HELD}))(?![\\w-])`,
  "gi"
);
const SPEC_BLOCK_HEADING_RE = /^#{2,3}[ \t]+(?:in[ \t]+flight|units|plan|(?:(?:plan|spec|open|active|current)[ \t]+)?blocks)\b/i;
const SPEC_CLOSED_UNIT = new Set(["blocked", "done", "superseded", "dropped"]);
const SPEC_SEP_RE = /^\s*(?:[:|—–]|-(?=\s))\s*/;
const SPEC_HEAD_STATE_RE = new RegExp(
  `^(?:\\*\\*|\\\`|_)?(?:(?:status|state)\\s*:\\s*)?(?:(${STATE_CLOSED})|(${STATE_OPEN})|(${STATE_HELD}))(?![\\w-])`,
  "i"
);
const SPEC_PURE_STATUS_RE = new RegExp(
  `^(?:(?:status|state)\\s*:\\s*)?(?:(${STATE_CLOSED})|(${STATE_OPEN})|(${STATE_HELD}))\\.?$`,
  "i"
);
const SPEC_LABELED_STATE_RE = new RegExp(
  `\\b(?:status|state)\\s*:\\s*(?:\\*\\*|\\\`|_)?(?:(${STATE_CLOSED})|(${STATE_OPEN})|(${STATE_HELD}))(?![\\w-])`,
  "gi"
);
const SPEC_MARKED_TOKEN_RE = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;
const SPEC_TRAILING_MARKED_RE = new RegExp(
  `^(?:(?:status|state)\\s*:\\s*)?(?:(${STATE_CLOSED})|(${STATE_OPEN})|(${STATE_HELD}))(?:\\s*\\([^)]*\\))?\\.?$`,
  "i"
);

const isProseVerb = (text, index, word) => {
  const w = String(word ?? "").toLowerCase();
  const tail = text.slice(index + w.length);
  return (w === "open" && /^\s+with\b/i.test(tail)) || (w === "queued" && /^\s+through\b/i.test(tail));
};
const stateKindOf = (m) => (m?.[1] ? "closed" : m?.[2] ? "open" : m?.[3] ? "held" : null);
const firstBlockState = (text) => [...text.matchAll(BLOCK_STATE_RE)].find((x) => x[1] || x[2] || x[3]);
const firstSpecBlockState = (text) => [...text.matchAll(BLOCK_STATE_RE)].find((x) => (x[1] || x[2] || x[3]) && !isProseVerb(text, x.index, x[2]));

function specFieldState(after, hasBold) {
  const hits = [];
  const push = (index, kind) => { if (kind) hits.push({ index, kind }); };

  // 1. State word directly after a separator (:, —, –, -, |), bold close, or directly after the ID.
  const sep = SPEC_SEP_RE.exec(after);
  if (sep || hasBold || /^\s+/.test(after)) {
    const start = sep ? sep[0].length : after.length - after.trimStart().length;
    const rest = after.slice(start);
    const m = SPEC_HEAD_STATE_RE.exec(rest);
    const word = m?.[1] || m?.[2] || m?.[3];
    if (m && word && !isProseVerb(rest, m.index + m[0].length - word.length, m[2])) {
      push(start, stateKindOf(m));
    }
  }

  // 2. Explicit labeled status field (e.g. "Status: todo", "State: open").
  for (const m of after.matchAll(SPEC_LABELED_STATE_RE)) {
    const word = m[2];
    if (word && isProseVerb(after, m.index + m[0].length - word.length, word)) continue;
    push(m.index, stateKindOf(m));
    break;
  }

  // 3. Bold or backticked status token (e.g. "**todo**", "`pending`", "**DONE (merged abc)**").
  for (const m of after.matchAll(SPEC_MARKED_TOKEN_RE)) {
    const inner = (m[1] ?? m[2] ?? "").trim();
    const sm = SPEC_TRAILING_MARKED_RE.exec(inner);
    if (sm) {
      push(m.index, stateKindOf(sm));
      break;
    }
  }

  // 4. Trailing sentence/clause that is only a status (e.g. ". Not started.", ". Status: todo.", "(pending)").
  const tailClause = /(?:^|[.!?;—–|]\s+)([^.!?;—–|]+\.?[*`_]*)\s*$/.exec(after);
  if (tailClause) {
    const unwrapped = tailClause[1].trim()
      .replace(/\.$/, "")
      .replace(/^\*\*([\s\S]*)\*\*$/, "$1")
      .replace(/^`([\s\S]*)`$/, "$1")
      .replace(/^_([\s\S]*)_$/, "$1")
      .trim();
    const sm = SPEC_PURE_STATUS_RE.exec(unwrapped);
    if (sm) push(after.length - tailClause[1].length, stateKindOf(sm));
  }
  const tailParen = /\(([^()]+)\)\.?\s*$/.exec(after);
  if (tailParen) {
    const sm = SPEC_PURE_STATUS_RE.exec(tailParen[1].trim());
    if (sm) push(tailParen.index, stateKindOf(sm));
  }

  if (!hits.length) return null;
  hits.sort((a, b) => a.index - b.index);
  return hits[0].kind;
}

function specBlockSuppressedByTasks(blockId, taskUnits) {
  if (!taskUnits?.length) return false;
  const re = new RegExp(`(?<![A-Za-z0-9])${blockId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "i");
  let closed = false;
  for (const u of taskUnits) {
    if (!re.test(String(u?.id ?? ""))) continue;
    if (isOpenUnit(u)) return false;
    if (SPEC_CLOSED_UNIT.has(String(u?.status ?? "").trim().toLowerCase())) closed = true;
  }
  return closed;
}

/** Plan blocks in the lane brief not PASS: list lines starting with a block id (K1, T2a ...) that say todo/open/pending/not started/running. */
export function openPlanBlocks(briefText, onHeldBlock) {
  const out = [];
  // idea-835: when the brief has an "## In flight" section, only block lines there count; a Decided line like
  // "- O2 review FAIL ... row stays PENDING" is a row state, not a plan block. No such heading: scan the whole brief.
  let text = String(briefText ?? "");
  const fl = /^##[ \t]+In flight\b.*$/im.exec(text);
  if (fl) text = text.slice(fl.index + fl[0].length).split(/^##[ \t]/m)[0];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*[-*]\s*\**([A-Z]{1,3}\d+[a-z]?)\b/.exec(line);
    if (!m || /\bPASS\b/.test(line)) continue;
    // idea-1233: the FIRST state word after the block id decides (whole words: "board-open"/"not-started" are not states;
    // "not done/merged/landed" is no state at all). LANDED/DONE/MERGED closes the block, the open words keep it.
    const first = firstBlockState(line.slice(m[0].length));
    if (first?.[3]) onHeldBlock?.();
    if (first?.[2]) out.push(`plan block ${m[1]}`);
  }
  return out;
}

/** Open block lines in a lane SPEC.md (idea-4525). Under block headings (## In flight, ## Units, ## Blocks, ## Plan), any
 * line with a state word counts. Outside them, a state counts only in an explicit state field: directly after a separator
 * (:, —, –, -, |), bold close or ID; a labeled Status:/State: field; a bold/backticked status token; or a trailing status
 * sentence/parenthetical. Ordinary prose verbs ("open with", "queues/queued through") never count. Blocks matched by a closed
 * TASKS.json unit (blocked/done/superseded/dropped) with no matching open unit are dropped. */
export function openSpecBlocks(specText, onHeldBlock, taskUnits = []) {
  const out = [];
  let inBlockSection = false;
  let blockLevel = 0;
  for (const line of String(specText ?? "").split(/\r?\n/)) {
    const h = /^(#{1,6})[ \t]+/.exec(line);
    if (h) {
      if (SPEC_BLOCK_HEADING_RE.test(line)) {
        inBlockSection = true;
        blockLevel = h[1].length;
      } else if (h[1].length <= blockLevel) {
        inBlockSection = false;
      }
      continue;
    }
    const m = /^\s*[-*]\s*(\**)([A-Z]{1,3}\d+[a-z]?)\b(\**)/.exec(line);
    if (!m || /\bPASS\b/.test(line)) continue;
    const after = line.slice(m[0].length);
    const hasBold = m[1].length > 0 && m[3].length > 0;
    const kind = inBlockSection ? stateKindOf(firstSpecBlockState(after)) : specFieldState(after, hasBold);
    if (kind === "held") onHeldBlock?.();
    if (kind === "open" && !specBlockSuppressedByTasks(m[2], taskUnits)) out.push(`spec block ${m[2]}`);
  }
  return out;
}

/** idea-2871: agents still turning that this lane's lead owns: spawned by the target (any worker role; digest agents are filtered out
 * earlier) or labelled with this lane's team and lane, whoever the parent is. Team and lane compare as findOpenWorkersForLead does
 * (safeSegment, lower case). A worker with no team label counts only through its parent: the same lane name can exist in another
 * squad. Status decides, so an errored or finished one never hides an idle lane. */
export function runningLaneWorkers(agents, target, teamId, laneId) {
  const norm = (x) => safeSegment(x).toLowerCase();
  return (agents ?? []).filter((a) => {
    if (!a || a.id === target?.id || a.archivedAt || isDigestAgent(a)) return false;
    if (effectiveAgentRole(a) !== "worker" || !BUSY.has(String(a.status ?? "").toLowerCase())) return false;
    const l = a.labels ?? {};
    if (target && (l["vs.parent"] || a.parentAgentId) === target.id) return true;
    const blank = (x) => !String(x ?? "").trim();
    const aLane = blank(l.lane) ? l.lead : l.lane;
    return !blank(aLane) && !blank(l.team) && norm(l.team) === norm(teamId) && norm(aLane) === norm(laneId);
  });
}

/** Tail of one file (last LOG_TAIL_BYTES), async. */
async function tailText(file) {
  let fh;
  try {
    fh = await open(file, "r");
    const { size } = await fh.stat();
    const buf = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES)); // only the tail: a lane log can be 16 MB and this runs every minute
    const { bytesRead } = await fh.read(buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8", 0, bytesRead);
  } catch {
    return "";
  } finally {
    await fh?.close().catch(() => {});
  }
}

const homeOf = (baseHome) => baseHome || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
const seg = (x) => String(x ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
const IDEA_REF = /\bidea-\d+\b/gi;
const questionText = (entry) => `${entry.text ?? ""} ${[].concat(entry.ref ?? [], entry.refs ?? []).join(" ")}`;

/** Open needs-you: a lane agent carries an owner needs-you label (ownerNeedsYouOf: never a lead token flag), or the lane log (tail, last 7d) has a needs-you still open (not superseded by a newer you / non-withdrawal decision, nor explicitly closed by a withdrawal decision). */
export async function laneHasOpenNeedsYou(options) {
  return Boolean(await laneNeedsYouScope(options));
}

/**
 * Open needs-you entries for a lane (tail of lane log, last 7d, plus live agent ownerNeedsYouOf labels).
 * Returns `{ logEntries: [{ id, ts, text }], labelEntries: [{ agentId, role, workId, reason, ts }] }`.
 */
export async function openLaneNeedsYou({ teamId, laneId, baseHome, agents = [], nowMs = Date.now() }) {
  const text = await tailText(join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(laneId)}.jsonl`));
  const { pending, ownerReply } = openLogQuestions(text, teamId, nowMs);
  const labelEntries = [];
  for (const a of agents) {
    const label = ownerNeedsYouOf(a, nowMs);
    if (!label) continue;
    const ts = Date.parse(label.at) || Infinity;
    if (ownerReply > ts) continue;
    labelEntries.push({
      agentId: a.id,
      role: effectiveAgentRole(a),
      workId: a.labels?.["vs.work-id"] ?? null,
      reason: String(label.reason ?? ""),
      ts,
    });
  }
  return { logEntries: pending, labelEntries };
}

async function laneNeedsYouScope({ teamId, laneId, baseHome, agents = [], nowMs = Date.now(), units = [] }) {
  if (agents.some((a) => ownerNeedsYouOf(a, nowMs))) return "lane";
  const text = await tailText(join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(laneId)}.jsonl`));
  return questionScope(openLogQuestions(text, teamId, nowMs).pending, units);
}

function openLogQuestions(text, teamId, nowMs) {
  const needs = [];
  const closedAt = new Map();
  let answer = 0;
  let ownerReply = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      const ts = Date.parse(e.ts) || 0;
      if (e.type === "needs-you" && nowMs - ts <= NEEDS_YOU_MAX_AGE_MS) {
        needs.push({ id: logItemId(teamId, e), ts, text: questionText(e) });
      } else if (e.type === "you") {
        ownerReply = Math.max(ownerReply, ts);
        answer = Math.max(answer, ts);
      } else if (e.type === "decision") {
        const closes = Array.isArray(e.closes) ? e.closes.map(String) : [];
        if (closes.length > 0 || e.withdrawn === true || e.duplicateOf) {
          for (const id of closes) closedAt.set(id, Math.max(closedAt.get(id) ?? -Infinity, ts));
        } else {
          answer = Math.max(answer, ts);
        }
      }
    } catch {}
  }
  const pending = needs.filter((n) => n.ts > answer && (closedAt.get(n.id) ?? -Infinity) < n.ts);
  return { pending, ownerReply };
}

function questionScope(pending, units) {
  if (!pending.length) return null;
  const names = unitQuestionNames(units);
  return pending.some(({ text }) =>
    text.search(IDEA_REF) < 0 && !names.some(({ res }) => res.some((re) => re.test(oneLine(text))))
  ) ? "lane" : "work";
}

function capacityQuestionHolds(text, teamId, nowMs, agents) {
  const { pending, ownerReply } = openLogQuestions(text, teamId, nowMs);
  const cardHolds = heldFromLogText(text, nowMs);
  for (const [id, ts] of cardHolds) {
    if (ownerReply > ts) cardHolds.delete(id);
  }
  for (const agent of agents) {
    const label = ownerNeedsYouOf(agent, nowMs);
    if (!label) continue;
    const ts = Date.parse(label.at) || Infinity;
    if (ownerReply > ts) continue;
    // Labels with no card reference retain their lane-wide scope.
    pending.push({ text: label.reason.search(IDEA_REF) < 0 ? "" : label.reason, ts });
    for (const [match] of label.reason.matchAll(IDEA_REF)) {
      const id = match.toLowerCase();
      cardHolds.set(id, Math.max(cardHolds.get(id) ?? 0, ts));
    }
  }
  return { pending, cardHolds };
}

/** Unreleased needs-you holds from a lane-log tail: Map(lowercased idea-N -> newest needs-you ts, ms). A card named by a needs-you
 * (text or refs, last 7d) is held until a decision/you entry naming it is the same age or newer (mirrors laneHasOpenNeedsYou). */
export function heldFromLogText(text, nowMs = Date.now()) {
  const need = new Map(), answer = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      const isNeed = e.type === "needs-you", isAnswer = e.type === "decision" || e.type === "you";
      if (!isNeed && !isAnswer) continue;
      const ts = Date.parse(e.ts) || 0;
      if (isNeed && nowMs - ts > NEEDS_YOU_MAX_AGE_MS) continue;
      for (const m of questionText(e).matchAll(IDEA_REF)) {
        const id = m[0].toLowerCase(), into = isNeed ? need : answer;
        into.set(id, Math.max(into.get(id) ?? 0, ts));
      }
    } catch {}
  }
  for (const [id, n] of need) if ((answer.get(id) ?? -1) >= n) need.delete(id);
  return need;
}

/** idea-3400: cards held by a fresh `blocker` lane-log entry naming them: Map(lowercased idea-N -> newest blocker ts, ms). Unlike a needs-you
 * hold this applies to accepted cards too. Released by a later decision/you/done/pass entry naming the card, or by TTL (blockerTtlMs). */
export function blockerHeldFromLogText(text, nowMs = Date.now(), blockerTtlMs = IDLE_KICK_BLOCKER_TTL_MS) {
  const block = new Map(), release = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      const isBlock = e.type === "blocker", isRelease = ["decision", "you", "done", "pass"].includes(e.type);
      if (!isBlock && !isRelease) continue;
      const ts = Date.parse(e.ts) || 0;
      if (isBlock && nowMs - ts > blockerTtlMs) continue;
      const hay = `${e.text ?? ""} ${[].concat(e.ref ?? [], e.refs ?? []).join(" ")}`;
      for (const m of hay.matchAll(/\bidea-\d+\b/gi)) {
        const id = m[0].toLowerCase(), into = isBlock ? block : release;
        into.set(id, Math.max(into.get(id) ?? 0, ts));
      }
    } catch {}
  }
  for (const [id, b] of block) if ((release.get(id) ?? -1) > b) block.delete(id);
  return block;
}

function unitQuestionNames(units) {
  return units.map((u) => ({
    id: String(u.id ?? "").toLowerCase(),
    res: [u.id, u.title].map((n) => oneLine(n)).filter((n) => n.length > 2)
      .map((n) => new RegExp(`(?<![\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i")),
  }));
}

/** Units an open owner question names, by id or title: ids (lowercased) held until a later `you` entry, or a decision naming the unit. */
export function unitsHeldByQuestion(text, units, nowMs = Date.now(), agents = []) {
  const held = new Set();
  const names = unitQuestionNames(units);
  const namedIn = (hay) => names.filter((n) => n.res.some((re) => re.test(hay))).map((n) => n.id);
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "you") held.clear();
      else if (e.type === "needs-you" || e.type === "decision") {
        const ids = namedIn(oneLine(questionText(e)));
        const open = e.type === "needs-you" && nowMs - (Date.parse(e.ts) || 0) <= NEEDS_YOU_MAX_AGE_MS;
        for (const id of ids) open ? held.add(id) : held.delete(id);
      }
    } catch {}
  }
  for (const a of agents) for (const id of namedIn(oneLine(ownerNeedsYouOf(a, nowMs)?.reason))) held.add(id);
  return held;
}

export async function needsYouCardIds({ teamId, laneId, baseHome, nowMs = Date.now(), text }) {
  const t = text ?? (await tailText(join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(laneId)}.jsonl`)));
  return heldFromLogText(t, nowMs);
}

/** True while a watch item can still finish on its own. A set stays open for good when a worker ended without a report (closed,
 * archived, idle: the engine marks it `stalled`), so an open set alone proves nothing. A stalled agent that is turning still counts. */
function stillWaiting(item, byId) {
  if (["done", "fail"].includes(item?.state)) return false;
  if (item?.kind === "agent" && byId) {
    const a = byId.get(item.ref);
    if (!a) return false; // archived or gone
    if (BUSY.has(String(a.status ?? "").toLowerCase())) return true;
  }
  return item?.state !== "stalled";
}

/** Still-waiting watch items keyed by owner: Map(ownerId -> item[]). One async read of watches.json; `agents` = live roster. */
export async function armedWatchItems(baseHome, agents) {
  const doc = await readJsonAsync(watchesPath({ home: baseHome }), { sets: [] });
  const byId = agents && new Map(agents.map((a) => [a.id, a]));
  const out = new Map();
  for (const s of doc.sets ?? []) {
    if (s?.firedAt || s?.cancelledAt || !s?.owner) continue;
    const live = (s.items ?? []).filter((i) => stillWaiting(i, byId));
    if (!live.length) continue;
    const list = out.get(s.owner) ?? [];
    list.push(...live);
    out.set(s.owner, list);
  }
  return out;
}

/** Owners with an armed watch: an open set with at least one item still under way. One async read of watches.json; `agents` = live roster. */
export async function armedWatchOwners(baseHome, agents) {
  return new Set((await armedWatchItems(baseHome, agents)).keys());
}

const normPath = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();

function filesOverlap(a, b) {
  const af = Array.isArray(a?.files) ? a.files.map(normPath).filter(Boolean) : [];
  const bf = Array.isArray(b?.files) ? b.files.map(normPath).filter(Boolean) : [];
  if (!af.length || !bf.length) return false;
  return bf.some((f) => af.some((g) => f === g || f.startsWith(`${g}/`) || g.startsWith(`${f}/`)));
}

function resolveActiveUnitScope({ agents, busyWorkers, watchItems, taskUnits }) {
  if (!busyWorkers.length && !watchItems.length) return { laneWide: false, unitIds: new Set(), allUnits: taskUnits ?? [] };
  const units = Array.isArray(taskUnits) ? taskUnits : [];
  if (!units.length) return { laneWide: true, unitIds: new Set(), allUnits: units };
  const byId = new Map((agents ?? []).map((a) => [a.id, a]));
  const matchUnitsForAgent = (agentId, agentObj) => {
    const id = String(agentId ?? "").trim().toLowerCase();
    const uLabel = String(agentObj?.labels?.unit ?? "").trim().toLowerCase();
    const bLabel = String(agentObj?.labels?.branch ?? "").trim().toLowerCase();
    return units.filter((u) => {
      const uid = String(u?.id ?? "").trim().toLowerCase();
      const uBranch = String(u?.branch ?? "").trim().toLowerCase();
      const uAgent = String(u?.agentId ?? "").trim().toLowerCase();
      if (id && uAgent && id === uAgent) return true;
      if (uLabel && ((uid && uLabel === uid) || (uBranch && uLabel === uBranch))) return true;
      if (bLabel && ((uBranch && bLabel === uBranch) || (uid && bLabel === uid))) return true;
      return false;
    });
  };
  const unitIds = new Set();
  for (const w of busyWorkers) {
    const matched = matchUnitsForAgent(w.id, w);
    if (!matched.length) return { laneWide: true, unitIds: new Set(), allUnits: units };
    for (const u of matched) unitIds.add(String(u.id).toLowerCase());
  }
  for (const item of watchItems) {
    if (item?.kind !== "agent" || !item?.ref) return { laneWide: true, unitIds: new Set(), allUnits: units };
    const matched = matchUnitsForAgent(item.ref, byId.get(item.ref));
    if (!matched.length) return { laneWide: true, unitIds: new Set(), allUnits: units };
    for (const u of matched) unitIds.add(String(u.id).toLowerCase());
  }
  return { laneWide: false, unitIds, allUnits: units };
}

function unitBlockedByActive(unit, allUnits, activeIds) {
  if (!activeIds?.size) return false;
  const byId = new Map((allUnits ?? []).map((u) => [String(u?.id ?? "").toLowerCase(), u]));
  const activeUnits = [...activeIds].map((id) => byId.get(id)).filter(Boolean);
  const id = String(unit?.id ?? "").toLowerCase();
  if (activeIds.has(id)) return true;
  const branch = String(unit?.branch ?? "").trim().toLowerCase();
  for (const active of activeUnits) {
    const aBranch = String(active?.branch ?? "").trim().toLowerCase();
    if (branch && aBranch && branch === aBranch) return true;
    if (filesOverlap(unit, active)) return true;
  }
  const stack = Array.isArray(unit?.dependsOn) ? [...unit.dependsOn] : [];
  const seen = new Set([id]);
  while (stack.length) {
    const depId = String(stack.pop() ?? "").trim().toLowerCase();
    if (!depId || seen.has(depId)) continue;
    seen.add(depId);
    if (activeIds.has(depId)) return true;
    const dep = byId.get(depId);
    if (dep && Array.isArray(dep.dependsOn)) {
      for (const next of dep.dependsOn) stack.push(next);
    }
  }
  return false;
}

/** idea-569: true when the plan the brief names is done: lane log has `done` + pass for it, or the plan file's status says COMPLETE. */
export async function planIsComplete({ teamId, laneId, brief, root, baseHome, logText }) {
  // The ACTIVE plan is the LAST docs/PLAN_*.md the brief names (newer plans are appended); an older done plan must not hide a new open one.
  const named = String(brief ?? "").match(/(?:^|[^\w./-])docs\/(?:PLAN_[\w.-]+?|plans\/[\w.-]+?)\.md(?![\w-]|\.\w)/gi) ?? [];
  const plan = named.length ? named[named.length - 1].replace(/^[^d]*/i, "") : "";
  if (!plan) return false;
  const text = logText ?? (await tailText(join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(laneId)}.jsonl`)));
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "done" && e.pass === true && String(e.plan ?? "").toLowerCase() === plan.toLowerCase()) return true;
    } catch {}
  }
  try {
    const head = (await readFile(join(root, plan), "utf8")).slice(0, 2000);
    return /^[ \t]*(?:[-*>#]+[ \t]*)?(?:\*\*|__)?[Ss]tatus(?:\*\*|__)?[ \t]*[:—–-]+[ \t]*(?:\*\*|__)?[ \t]*COMPLETE\b/m.test(head);
  } catch {
    return false;
  }
}

/** Live capped provider families (lowercase keys): manual/cli caps (disk) plus live quota-window caps (the `vs cap list` "quota cap" rows).
 * Each source is read in its own try so one failing source never drops the other; unreadable = not capped (fail open to the old behaviour).
 * Sources are injectable so tests never touch the real ~/.vibesquad. */
export function readCapFamilies({
  baseHome,
  readCaps = () => Object.keys(readCappedProviders({ useDiskCaps: true, ...(baseHome ? { cappedProvidersPath: join(homeOf(baseHome), "capped-providers.json") } : {}) })),
  readQuota = () => quotaWindowCaps(liveQuotaUsage(baseHome ? { home: homeOf(baseHome) } : {})).map((c) => c.family),
} = {}) {
  const out = new Set();
  for (const read of [readCaps, readQuota]) {
    try {
      for (const k of read() ?? []) {
        const f = String(normalizeProviderFamily(k) || k || "").toLowerCase();
        if (f) out.add(f);
      }
    } catch {}
  }
  return [...out];
}

async function readLaneInbox(baseHome) {
  const inbox = await readJsonAsync(getInboxPath(baseHome), []);
  return Array.isArray(inbox) ? inbox : Array.isArray(inbox?.cards) ? inbox.cards : [];
}

const parkUntilPassed = (c, nowMs = Date.now()) => {
  const untilMs = parkUntilMs(c?.parkUntil);
  return Number.isFinite(untilMs) && untilMs <= nowMs;
};
const parkedSkipped = (c, nowMs = Date.now()) => c?.status === "parked" && !parkUntilPassed(c, nowMs);
// idea-4484/4587: never treat a status="parked" card as open/untriaged unless parkUntil has passed.
const inboxCardOpen = (c, nowMs = Date.now()) => {
  if (!c) return false;
  if (c.status === "parked") return parkUntilPassed(c, nowMs);
  return !c.status || c.status === "accepted";
};

const LANDING_UNIT_PASS_RE = /\b(?:PASS|verdict\s+PASS|reviewed)\b/i;
const LANDING_UNIT_SHA_RE = /\b[0-9a-f]{7,40}\b/i;
const IDEA_CHAIN_RE = /\bidea-(\d+(?:[+/]\d+)*)\b/gi;
const ARCHIVE_ON_LAND_RE = /\barchive\s+(?:idea-)?(\d+(?:[+/]\d+)*)\s+on\s+land\b/gi;
const HUB_QUEUED_RE = /\bqueued\b/i;
const HUB_RELEASE_RE = /\b(?:landed|pushed|deferred|dropped|parked|failed|cancelled|canceled|reverted|superseded|do not land)\b/i;

function extractIdeaIds(text) {
  const out = new Set();
  const s = String(text ?? "");
  for (const re of [IDEA_CHAIN_RE, ARCHIVE_ON_LAND_RE]) {
    re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      for (const num of m[1].split(/[+/]/)) {
        if (num) out.add(`idea-${num}`.toLowerCase());
      }
    }
  }
  return out;
}

function unitHaystack(u) {
  const parts = [u?.id, u?.goal, u?.branch, u?.cardId, u?.ideaId];
  if (Array.isArray(u?.refs)) parts.push(...u.refs);
  return parts.filter(Boolean).join(" ");
}

function isLandingPendingUnit(u) {
  if (String(u?.status ?? "").toLowerCase() !== "blocked") return false;
  const goal = String(u?.goal ?? "");
  const reason = String(u?.reason ?? "");
  if (AWAIT_LAND_VETO.test(goal) || AWAIT_LAND_VETO.test(reason)) return false;
  if (AWAIT_LAND.test(goal) && !Object.hasOwn(u, "reason")) return true;
  const hasCommit = (typeof u?.commit === "string" && LANDING_UNIT_SHA_RE.test(u.commit)) || LANDING_UNIT_SHA_RE.test(goal);
  return hasCommit && LANDING_UNIT_PASS_RE.test(goal);
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/;

function extractTokens(text) {
  const out = new Set();
  for (const m of String(text ?? "").toLowerCase().matchAll(/[a-z0-9][a-z0-9._/-]*[a-z0-9]/g)) {
    for (const part of m[0].split(/\.{2,}/)) {
      if (part) out.add(part);
    }
  }
  return out;
}

function tokensMatchToken(tokens, token, isHex) {
  if (tokens.has(token)) return true;
  if (!isHex) return false;
  for (const tok of tokens) {
    if (HEX_SHA_RE.test(tok) && (tok.startsWith(token) || token.startsWith(tok))) return true;
  }
  return false;
}

function commitSetMatches(set, commit) {
  if (set.has(commit)) return true;
  if (!HEX_SHA_RE.test(commit)) return false;
  for (const s of set) {
    if (HEX_SHA_RE.test(s) && (s.startsWith(commit) || commit.startsWith(s))) return true;
  }
  return false;
}

/** Hub-logged queued tips: unreleased `queued` decision/done entries within ttlMs (not cancelled by a later release/defer/land entry, including an idea-id release for the same queued line). */
export function queuedTipsFromHubLogText(text, nowMs = Date.now(), ttlMs = IDLE_KICK_QUEUED_TTL_MS) {
  const queuedIdeas = new Map();
  const releasedIdeas = new Map();
  const queuedEntries = [];
  const releasedEntries = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!["decision", "done"].includes(e?.type)) continue;
    const ts = Date.parse(e.ts) || 0;
    const hay = questionText(e);
    const isRelease = HUB_RELEASE_RE.test(hay);
    const isQueue = !isRelease && HUB_QUEUED_RE.test(hay);
    if (!isQueue && !isRelease) continue;
    const ids = extractIdeaIds(hay);
    if (isQueue) {
      if (nowMs - ts > ttlMs) continue;
      queuedEntries.push({ ts, ids, tokens: extractTokens(hay) });
      for (const id of ids) queuedIdeas.set(id, Math.max(queuedIdeas.get(id) ?? -Infinity, ts));
    } else {
      releasedEntries.push({ ts, ids, tokens: extractTokens(hay) });
      for (const id of ids) releasedIdeas.set(id, Math.max(releasedIdeas.get(id) ?? -Infinity, ts));
    }
  }
  const activeIdeas = new Set();
  for (const [id, qTs] of queuedIdeas) {
    if ((releasedIdeas.get(id) ?? -Infinity) < qTs) activeIdeas.add(id);
  }
  const activeQueued = queuedEntries.filter((q) => {
    for (const id of q.ids) {
      if ((releasedIdeas.get(id) ?? -Infinity) >= q.ts) return false;
    }
    return true;
  });
  const tokenActive = (token) => {
    const t = String(token ?? "").trim().toLowerCase();
    if (!t) return false;
    const isHex = HEX_SHA_RE.test(t);
    for (const q of activeQueued) {
      if (!tokensMatchToken(q.tokens, t, isHex)) continue;
      const released = releasedEntries.some((r) => r.ts >= q.ts && tokensMatchToken(r.tokens, t, isHex));
      if (!released) return true;
    }
    return false;
  };
  return { activeIdeas, tokenActive, hasActiveEntries: activeQueued.length > 0 };
}

function landingPendingMatcher(taskUnits, hubLogText, nowMs = Date.now()) {
  const blockedIds = new Set();
  const blockedBranches = new Set();
  const blockedCommits = new Set();
  const linkedIdeas = new Set();
  const nonDoneIdeas = new Set();
  const linkedBranches = new Set();
  const nonDoneBranches = new Set();
  const linkedCommits = new Set();
  const nonDoneCommits = new Set();
  const hub = queuedTipsFromHubLogText(hubLogText, nowMs);
  const ideaIds = new Set();
  for (const u of taskUnits ?? []) {
    const isDone = String(u?.status ?? "").trim().toLowerCase() === "done";
    const uBranch = typeof u?.branch === "string" ? u.branch.trim().toLowerCase() : "";
    const uCommit = typeof u?.commit === "string" ? u.commit.trim().toLowerCase() : "";
    const uIdeas = extractIdeaIds(unitHaystack(u));
    for (const id of uIdeas) {
      linkedIdeas.add(id);
      if (!isDone) nonDoneIdeas.add(id);
    }
    if (uBranch) {
      linkedBranches.add(uBranch);
      if (!isDone) nonDoneBranches.add(uBranch);
    }
    if (uCommit) {
      linkedCommits.add(uCommit);
      if (!isDone) nonDoneCommits.add(uCommit);
    }
    if (isDone) continue;
    const unitQueuedAtHub = (uBranch.length >= 6 && hub.tokenActive(uBranch)) || (uCommit.length >= 7 && hub.tokenActive(uCommit));
    if (!isLandingPendingUnit(u) && !unitQueuedAtHub) continue;
    if (u?.id) blockedIds.add(String(u.id).trim().toLowerCase());
    if (uBranch) blockedBranches.add(uBranch);
    if (uCommit) blockedCommits.add(uCommit);
    for (const id of uIdeas) ideaIds.add(id);
  }
  for (const id of hub.activeIdeas) {
    if (!linkedIdeas.has(id) || nonDoneIdeas.has(id)) ideaIds.add(id);
  }
  const hasAny = blockedIds.size > 0 || blockedBranches.size > 0 || blockedCommits.size > 0 || ideaIds.size > 0 || hub.hasActiveEntries;
  return (card) => {
    if (!hasAny || !card) return false;
    const cid = String(card.id ?? "").trim().toLowerCase();
    if (cid && ideaIds.has(cid)) return true;
    const cUnit = String(card.unitId ?? card.unit ?? "").trim().toLowerCase();
    if (cUnit && blockedIds.has(cUnit)) return true;
    const cBranch = String(card.branch ?? "").trim().toLowerCase();
    if (cBranch && (blockedBranches.has(cBranch) || (cBranch.length >= 6 && (!linkedBranches.has(cBranch) || nonDoneBranches.has(cBranch)) && hub.tokenActive(cBranch)))) return true;
    const cCommit = String(card.commit ?? "").trim().toLowerCase();
    if (cCommit && (commitSetMatches(blockedCommits, cCommit) || (cCommit.length >= 7 && (!commitSetMatches(linkedCommits, cCommit) || commitSetMatches(nonDoneCommits, cCommit)) && hub.tokenActive(cCommit)))) return true;
    return false;
  };
}

async function resolveHubLogPath(teamId, hubLaneId, baseHome, rootDir) {
  let lane = hubLaneId;
  if (!lane) {
    try {
      const cfg = readTeamsConfig(rootDir);
      const team = (cfg?.teams ?? []).find((t) => String(t.id).toLowerCase() === String(teamId ?? "").toLowerCase());
      lane = team?.lanes?.find((l) => isHubLane(team, l))?.id;
    } catch {}
  }
  return join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(lane || teamId)}.jsonl`);
}

async function cardsWaitingForEvidence(file, cards, nowMs) {
  const waiting = new Map(cards.filter((c) => c.status === "accepted" && c.evidenceWaitAt)
    .map((c) => [`evidence:${c.id}`.toLowerCase(), Date.parse(c.evidenceWaitAt)])
    .filter(([, ts]) => Number.isFinite(ts)));
  if (!waiting.size) return waiting;
  const cutoff = [...waiting.values()].reduce((oldest, ts) => Math.min(oldest, ts), Infinity);
  try {
    // A wait can outlive the regular tail. Use the decision scan's tolerance for out-of-order lines.
    let oldRun = 0;
    for await (const line of linesFromEnd(file)) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const ts = Date.parse(entry?.ts);
      if (!Number.isFinite(ts)) continue;
      if (ts <= cutoff) {
        if (++oldRun >= DECISIONS_OLD_RUN) break;
        continue;
      }
      oldRun = 0;
      if (ts > nowMs || entry?.type !== "done" || !Array.isArray(entry.refs) || !/evidence:/i.test(line)) continue;
      for (const ref of entry.refs) {
        const key = String(ref).toLowerCase();
        if (ts > waiting.get(key)) waiting.delete(key);
      }
      if (!waiting.size) break;
    }
  } catch { /* Missing or unreadable evidence cannot release a wait. */ }
  return waiting;
}

export async function laneOpenWork(options) {
  const items = await laneOpenWorkItems(options);
  return items.filter(item => mayWake(item, item.unit)).map(({ text }) => text);
}

/** Open work in priority order: TASKS.json live units, then plan blocks not PASS in the brief.
 * Inbox cards are triage items, not lane work. Parked cards (status "parked") are skipped unless parkUntil
 * has passed (idea-4484/4587). Accepted and legacy untyped cards count unless held or landing-pending.
 * Archived/handed-off/rejected cards are skipped. */
async function laneOpenWorkItems({
  teamId, laneId, rootDir, baseHome, unitsOnly = false, nowMs = Date.now(), hubLaneId,
  cappedFamilies = () => readCapFamilies({ baseHome }), inbox = () => readLaneInbox(baseHome),
  onHeldCard = () => {}, onBlockedUnit, onAwaitLand, onTaskUnits, onHeldBlock,
  squadInboxOnly = false, unassignedOnly = false, includeSpec = false, capacityCardHolds, laneLogText,
}) {
  const root = briefRootFor(teamId, laneId, rootDir);
  let taskUnits = [];
  const taskItems = !squadInboxOnly || onTaskUnits ? await openTaskItems(join(root, "docs", "lanes", laneId, "TASKS.json"), {
    onBlockedUnit, onAwaitLand,
    onTaskUnits: (units) => { taskUnits = units; onTaskUnits?.(units); },
  }) : [];
  const items = squadInboxOnly ? [] : taskItems;
  if (unitsOnly) return items;
  const sameId = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
  const cards = (await inbox()).filter((c) => {
    if (!sameId(c.teamId, teamId)) return false;
    const unassigned = !c.laneId || c.laneId === UNASSIGNED_LANE;
    return unassignedOnly ? unassigned : sameId(c.laneId, laneId) || (squadInboxOnly && unassigned);
  });
  const logPath = join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(laneId)}.jsonl`);
  const waiting = await cardsWaitingForEvidence(logPath, cards, nowMs);
  // One lazy, shared read of the lane log tail (needs-you holds + planIsComplete); skipped when nothing needs it.
  let logP;
  const logText = () => laneLogText ?? (logP ??= tailText(logPath));
  let hubLogP;
  const hubLogPath = cards.length ? await resolveHubLogPath(teamId, hubLaneId, baseHome, rootDir) : "";
  const isLandingPending = cards.length
    ? landingPendingMatcher(taskUnits, hubLogPath ? await (hubLogP ??= hubLogPath === logPath ? logText() : tailText(hubLogPath)) : "", nowMs)
    : () => false;
  let held = null, blocked = null;
  let spotCheckCapped;
  for (const c of cards) {
    // idea-4484/4587: status "parked" is skipped unless parkUntil has passed; any non-accepted non-legacy status is skipped.
    if (!inboxCardOpen(c, nowMs)) {
      if (parkedSkipped(c, nowMs)) onHeldCard(c);
      continue;
    }
    if (isLandingPending(c)) {
      onHeldCard(c);
      continue;
    }
    if (waiting.has(`evidence:${c.id}`.toLowerCase())) {
      onHeldCard(c, { resetEpisode: true });
      continue;
    }
    // idea-2236: an auto-filed Gemini spot-check (source claude-cross) is not work while the gemini family is capped
    if (c.source === "claude-cross") {
      if (spotCheckCapped === undefined) {
        const pool = modelRows().find(row => row.key === "GEMINI_TOP_MODEL")?.pool;
        spotCheckCapped = Boolean(pool && cappedFamilies().includes(pool));
      }
      if (spotCheckCapped) {
        onHeldCard(c);
        continue;
      }
    }
    // Capacity suggestions keep accepted cards held until the question closes or the card is updated.
    held ??= capacityCardHolds ?? await needsYouCardIds({ nowMs, text: await logText() });
    const needTs = held.get(String(c.id ?? "").toLowerCase());
    if (needTs !== undefined && !(Date.parse(c.updatedAt) > needTs) && (capacityCardHolds || c.status !== "accepted")) {
      onHeldCard(c);
      continue;
    }
    // idea-3400: a fresh blocker entry naming the card holds it (accepted included) until the card is updated after the blocker
    blocked ??= blockerHeldFromLogText(await logText(), nowMs);
    const blockTs = blocked.get(String(c.id ?? "").toLowerCase());
    if (blockTs !== undefined && !(Date.parse(c.updatedAt) > blockTs)) {
      onHeldCard(c);
      continue;
    }
    items.push({
      text: `${c.id} ${String(c.title ?? c.text ?? "").slice(0, 80)}`.trim(),
      inboxCardId: c.id,
      ...wakeFields(c),
      evidenceWaitAt: c.evidenceWaitAt,
    });
  }
  if (squadInboxOnly) return items;
  try {
    const file = join(root, "docs", "brainstorm", `${laneId}.md`);
    const brief = await readFile(file, "utf8");
    // Local, owner and legacy briefs have no agent stamp.
    const origin = await readFile(briefOriginPath(file, brief, homeOf(baseHome)), "utf8")
      .then(JSON.parse, e => { if (e.code !== "ENOENT") throw e; return {}; });
    // idea-569: a plan that is finished (done plan=<path> PASS in the lane log, or the plan file says COMPLETE) has no open blocks,
    // so a stale non-PASS block line in the brief must not keep kicking/escalating a lane. A logged owner hold has no structured
    // form yet (decision entries are free text); the done-plan signal is the only one honoured.
    if (!(await planIsComplete({ teamId, laneId, brief, root, baseHome, logText: await logText() }))) {
      items.push(...openPlanBlocks(brief, onHeldBlock).map((text) => ({ text, ...wakeFields(origin) })));
    }
  } catch {}
  if (includeSpec) {
    try {
      const spec = await readFile(join(root, "docs", "lanes", laneId, "SPEC.md"), "utf8");
      items.push(...openSpecBlocks(spec, onHeldBlock, taskUnits).map((text) => ({ text })));
    } catch {}
  }
  return items;
}

// Like a cold lead handoff, supply only the current position for each eligible
// work item. Recheck the same authorization and slot gates as an ordinary kick.
function classicResumeContext(active, storage, readTickState) {
  const context = [];
  for (const w of active) {
    const { project: team, lane, workId, kind, promiseRef } = w;
    if (!checkStudioSpawnGate({ ...storage, team, lane, role: "kick", workId, kind, promiseRef, state: readTickState() }).allowed) continue;
    const checkpoint = w.checkpoints?.at(-1);
    const { nextAction, lastPlayableRef, directionRef, verificationSha } = checkpoint ?? w;
    context.push({ workId, promiseRef, checkpointId: checkpoint?.id, summary: defangPromptFences(checkpoint?.summary?.slice(0, 500)),
      nextAction, lastPlayableRef, directionRef, verificationSha, authRevision: w.authRevision });
  }
  return context;
}

function drainedIdsInTeamLog(home, teamId, sinceMs, nowMs, acceptedTips = []) {
  const out = new Set();
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) return out;
  const stopMs = sinceMs - DRAIN_LOG_SLACK_MS;
  const file = join(home, "teams", seg(teamId), "log.jsonl");
  try {
    for (const line of linesFromEndSync(file)) {
      let e;
      try { e = JSON.parse(line.replace(/^\uFEFF/, "")); } catch { continue; }
      const ts = Date.parse(e?.ts ?? "");
      if (ts < stopMs) break; // append-only within DRAIN_LOG_SLACK_MS
      if (e?.type !== "metric" || !(ts >= sinceMs) || ts > nowMs + DRAIN_LOG_SLACK_MS) continue;
      const text = String(e.text ?? "");
      if (!isDrainedFeedback(text)) continue;
      if (acceptedTips.length) {
        const m = DRAINED_TIP_RE.exec(text.trim());
        if (!m || !acceptedTips.some((t) => tipMatches(m[1], t))) continue;
      }
      const id = String(e.agent ?? "").trim();
      if (id) out.add(id);
    }
  } catch {}
  return out;
}

function requestEndedByResult(req, results, reqStartMs, nowMs) {
  if (!results.length) return false;
  if (req.state === "firing") {
    return Boolean(matchRestartResult(results, req, { now: nowMs }));
  }
  const prev = typeof req.previousResult === "string" && req.previousResult ? req.previousResult : "";
  const prevBase = prev ? basename(prev) : "";
  const covers = req.mode === "server-only" ? coversServer : coversFull;
  const reqId = typeof req.id === "string" && req.id ? req.id : "";
  return results.some((r) => {
    if (!r || r.dryRun) return false;
    if (prev && r.file && (r.file === prev || basename(r.file) === prevBase)) return false;
    if (reqId && typeof r.requestId === "string" && r.requestId === reqId) return true;
    if (typeof r.requestId === "string" && r.requestId) return false;
    if (!covers(r)) return false;
    const finishedMs = Date.parse(r.finishedAt ?? r.startedAt ?? "");
    return Number.isFinite(reqStartMs) && Number.isFinite(finishedMs) && finishedMs >= reqStartMs;
  });
}

export function readRestartDrainState(home, nowMs, recordCache) {
  const results = listRestartRecords(home, { max: 32, cache: recordCache }).map(({ file, rec }) => ({ ...rec, file }));
  let req = null;
  try { req = readRestartRequest(home); } catch { req = null; }

  const logCache = new Map();
  const drainedInLog = (teamId, sinceMs, acceptedTips = []) => {
    const key = `${seg(teamId)}|${sinceMs}|${acceptedTips.join(",")}`;
    let set = logCache.get(key);
    if (!set) {
      set = drainedIdsInTeamLog(home, teamId, sinceMs, nowMs, acceptedTips);
      logCache.set(key, set);
    }
    return set;
  };

  if (req && typeof req === "object" && OPEN_DRAIN_STATES.has(req.state)) {
    const reqStartMs = Date.parse(req.requestedAt ?? req.createdAt ?? "");
    const expired = (() => {
      if (req.state === "firing") {
        const firedMs = Date.parse(req.firedAt ?? req.requestedAt ?? req.createdAt ?? "");
        return !Number.isFinite(firedMs) || nowMs - firedMs >= FIRING_TIMEOUT_MS;
      }
      if (Number.isFinite(reqStartMs) && nowMs - reqStartMs >= DONE_CHAIN_MAX_MS) return true;
      const deadlineMs = Date.parse(req.deadline ?? "");
      if (Number.isFinite(deadlineMs)) return nowMs >= deadlineMs;
      const fallbackMin = Number.isInteger(req.deadlineMin) && req.deadlineMin > 0
        ? Math.min(req.deadlineMin, MAX_DEADLINE_MIN)
        : DEFAULT_DEADLINE_MIN;
      return !Number.isFinite(reqStartMs) || nowMs - reqStartMs >= fallbackMin * 60_000;
    })();
    if (!expired && !requestEndedByResult(req, results, reqStartMs, nowMs)) {
      const acceptedTips = Array.isArray(req.tips) && req.tips.length
        ? req.tips
        : req.tip ? [req.tip] : [];
      return {
        isDrained(leadId, teamId) {
          if (!leadId) return false;
          if (req.scope === "team" && req.team && String(req.team).toLowerCase() !== String(teamId ?? "").toLowerCase()) {
            return false;
          }
          const asked = req.asked?.[leadId];
          const quietlyAutoDrained = Boolean(asked?.auto && asked?.quiet);
          if (req.drained?.[leadId] && !quietlyAutoDrained) return true;
          return drainedInLog(teamId, reqStartMs, acceptedTips).has(String(leadId));
        },
      };
    }
  }

  // Fallback for direct `vs restart` deferrals (or a just-deferred request) within DRAIN_WINDOW_MS.
  const chain = deferralChain(home, { now: nowMs, maxAgeMs: DRAIN_WINDOW_MS });
  if (!chain) return null;
  const sinceMs = Date.parse(chain.latest.finishedAt ?? chain.latest.startedAt ?? "");
  const named = new Set((chain.latestLeads ?? []).map((l) => String(l?.leadId ?? "")).filter(Boolean));
  if (!named.size || !Number.isFinite(sinceMs)) return null;
  return {
    isDrained(leadId, teamId) {
      if (!leadId || !named.has(String(leadId))) return false;
      return drainedInLog(teamId, sinceMs).has(String(leadId));
    },
  };
}

export function createIdleLaneKick({
  rootDir,
  baseHome,
  env = process.env,
  listAgents,
  freshAgent = async () => null, // id -> latest agent (mid-turn guard right before sending)
  send,
  now = () => Date.now(),
  idleMs = IDLE_KICK_MIN * 60_000,
  escalateMs = IDLE_KICK_ESCALATE_MIN * 60_000,
  teams = () => schedulerTeams({ rootDir, homeDir: baseHome }).teams ?? readTeamsConfig(rootDir).teams,
  armedOwners,
  armedItems,
  openNeedsYou,
  heldUnits = async (teamId, laneId, agents, units) => unitsHeldByQuestion(
    await tailText(join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(laneId)}.jsonl`)), units, now(), agents),
  cappedFamilies = () => readCapFamilies({ baseHome }),
  openWork: readWork = (teamId, laneId, opts) => laneOpenWorkItems({ teamId, laneId, rootDir, baseHome, nowMs: now(), cappedFamilies, ...opts }),
  workTtlMs = IDLE_KICK_WORK_TTL_MS,
  capacityNudgeMs = IDLE_CAPACITY_NUDGE_MIN * 60_000,
  log = ({ teamId, laneId, text }) => appendVsLogEntry({ teamId, laneId, agent: "vibesquad-server", type: "metric", text }),
  // B11a: lowercased ids of asleep Squads, read EVERY tick (mtime-cached).
  asleepTeams = () => asleepTeamIds(readTeamsConfig(rootDir)),
  readState = (opts) => readSchedulerState(opts),
  stateFile = null, // nudge history kept across server restarts; null = memory only
} = {}) {
  const needsYouScope = async (teamId, laneId, agents, units) => openNeedsYou
    ? ((await openNeedsYou(teamId, laneId, agents)) ? "lane" : null)
    : laneNeedsYouScope({ teamId, laneId, baseHome, agents, nowMs: now(), units });
  const hasOpenNeedsYou = async (teamId, laneId, agents) => Boolean(await needsYouScope(teamId, laneId, agents));
  const idleSince = new Map(); // agent id -> ms first seen idle (or its lastProgressAt)
  const episode = new Map(); // lane key -> { acted, at } (one card action per idle episode, and when)
  const itemState = new Map(); // `${laneKey}|${item}` -> { at, escalated }: at most 1 kick + 1 escalation per item until the item changes
  const workCache = new Map(); // lane key -> { at, items } (TASKS/inbox/brief reads cached for workTtlMs)
  const unitRuns = new Map(); // lane key -> { since, count, lastAt, all, escalated, busyAt, reply, note }: one stretch of stopped work with open units
  const laneWorkAt = new Map(); // lane key -> last tick a worker or live watch was seen: the idle clock for units starts there
  const laneWorkers = new Map(); // lane key -> workers turning at the previous observation
  const rearmAt = new Map(); // lane key -> observed completion with follow-up work
  const capacityNudgedAt = new Map(); // Squad id -> last capacity nudge delivered
  const awaitLandNudged = new Map(); // lane key -> blocked unit IDs from the last await-land nudge
  let capacityIdleSince = new Map(); // standing lane key -> first tick continuously idle
  const noLeadTold = new Map(); // lane key -> the unit list (ids) the Overlord was told has no lead
  const noLeadSince = new Map(); // lane key -> first tick without a live lead (a handoff or restart gap is not a lane without a lead)
  const resumeClassic = new Set();
  const restartRecordCache = new Map();
  const storage = { rootDir, homeDir: baseHome };
  let startedAt = now(), lastTick = startedAt;
  let saved = "";
  restoreState();

  function restoreState() {
    if (!stateFile) return;
    try {
      const doc = JSON.parse(readFileSync(stateFile, "utf8"));
      const past = (x) => Number.isFinite(x) && x > 0;
      for (const [k, run] of Object.entries(doc.runs ?? {})) {
        if (!run || !past(run.since) || !past(run.lastAt) || !Number.isInteger(run.count) || run.count < 0 || typeof run.all !== "string") continue;
        // A stamp from the future (the clock was set back meanwhile) would hold the nudges until then.
        const at = (x) => Math.min(x, startedAt);
        unitRuns.set(k, { ...run, since: at(run.since), lastAt: at(run.lastAt), busyAt: past(run.busyAt) ? at(run.busyAt) : null });
        if (run.note) setWorkStopped(k, run.note);
      }
      for (const [k, list] of Object.entries(doc.noLeadTold ?? {})) if (typeof list === "string") noLeadTold.set(k, list);
      for (const [k, at] of Object.entries(doc.capacityNudgedAt ?? {})) {
        if (Number.isFinite(at)) capacityNudgedAt.set(k, Math.min(at, startedAt));
      }
      for (const [k, ids] of Object.entries(doc.awaitLandNudged ?? {})) {
        if (typeof ids === "string") awaitLandNudged.set(k, ids);
      }
    } catch {} // no file yet, or unreadable: start empty
  }

  function saveState() {
    if (!stateFile) return;
    const text = JSON.stringify({
      runs: Object.fromEntries(unitRuns), noLeadTold: Object.fromEntries(noLeadTold),
      capacityNudgedAt: Object.fromEntries(capacityNudgedAt),
      awaitLandNudged: Object.fromEntries(awaitLandNudged),
    });
    if (text === saved) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileAtomic(stateFile, text);
      saved = text;
    } catch (e) {
      console.warn(`[vibesquad] idle-lane-kick state not saved: ${e?.message ?? e}`);
    }
  }

  /** The clock was set back: move every stored stamp back with it, so elapsed times stay what they were. */
  function clockBack(by) {
    startedAt -= by;
    for (const m of [idleSince, laneWorkAt, noLeadSince, rearmAt, capacityNudgedAt, capacityIdleSince]) {
      for (const [key, at] of m) m.set(key, at - by);
    }
    for (const run of unitRuns.values()) {
      run.since -= by;
      run.lastAt -= by;
      if (run.busyAt !== null) run.busyAt -= by;
    }
    for (const st of [...itemState.values(), ...episode.values()]) st.at -= by;
    workCache.clear();
  }

  const keyOf = (t, l) => `${t}/${l}`.toLowerCase();
  const sameId = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

  function endRun(k) {
    unitRuns.delete(k);
    clearWorkStopped(k);
  }

  // The lead is turning. A short reply to a nudge is not work; any other turn, or a long one, ends the run and resets the gaps.
  function noteTurn(k, t) {
    const run = unitRuns.get(k);
    if (!run) return;
    if (run.busyAt === null) {
      run.busyAt = t;
      run.reply = t - run.lastAt <= NUDGE_REPLY_MS;
    }
    if (!run.reply || t - run.busyAt >= WORK_TURN_MS) endRun(k);
  }

  const idOf = (i) => String(i.unit.id ?? "").toLowerCase();

  /** The units nothing holds: not named by an open owner question, independent of active watches/workers, and allowed by the project's work gate. */
  async function freeUnits(lane, units, readTickState, asked, activeScope) {
    if (activeScope?.unitIds?.size) {
      units = units.filter((i) => !unitBlockedByActive(i.unit, activeScope.allUnits, activeScope.unitIds));
    }
    const mates = lane.agents.map((x) => x.a);
    if (asked ?? await hasOpenNeedsYou(lane.teamId, lane.laneId, mates)) {
      const held = await heldUnits(lane.teamId, lane.laneId, mates, units.map((i) => i.unit));
      units = units.filter((i) => !held.has(idOf(i)));
    }
    return units.filter((i) => checkStudioSpawnGate({ team: lane.teamId, lane: lane.laneId, role: "kick", kickItem: i.unit, ...storage, state: readTickState() }).allowed);
  }

  // Apply the same gate to cached and fresh work, including no-lead and unit escalations.
  const openWork = async (...args) => (await readWork(...args)).filter(item => mayWake(item, item?.unit));

  const unitOrigins = units => wakeFields(...units, ...units.map(item => item.unit));

  const cardWorkKey = (id, evidenceWaitAt) => `card:${id}:${evidenceWaitAt ?? ""}`;
  const workKey = (i) => i.unit ? `unit:${idOf(i)}` : i.inboxCardId ? cardWorkKey(i.inboxCardId, i.evidenceWaitAt) : i.text;

  function resetEpisode(k) {
    episode.delete(k);
    for (const key of itemState.keys()) if (key.startsWith(k + "|")) itemState.delete(key);
  }

  async function refreshWork(k, teamId, laneId, t0, opts, workerFinished = false) {
    const previous = workCache.get(k)?.items;
    const held = new Set();
    let awaitLand;
    let taskUnits;
    const items = await openWork(teamId, laneId, {
      ...opts,
      onAwaitLand: (ids) => { awaitLand = ids; },
      onTaskUnits: (units) => { taskUnits = units; },
      onHeldCard: (card, { resetEpisode } = {}) => {
        if (!resetEpisode && !parkedSkipped(card, t0)) held.add(cardWorkKey(card.id, card.evidenceWaitAt));
      },
    });
    const wc = { at: t0, items, awaitLand, taskUnits: taskUnits ?? items.filter((i) => i.unit).map((i) => i.unit) };
    if (awaitLandNudged.has(k) && awaitLandNudged.get(k) !== awaitLand) {
      awaitLandNudged.delete(k);
      resetEpisode(k);
    }
    workCache.set(k, wc);
    if (!opts.unitsOnly && (workerFinished || previous?.some((i) => !i.unit) || items.some((i) => !i.unit))) {
      const current = new Set([...items.map(workKey), ...held]);
      if (workerFinished || previous?.some((i) => workKey(i) && !current.has(workKey(i)))) {
        resetEpisode(k);
        if (items.some((i) => !i.unit)) {
          endRun(k);
          rearmAt.set(k, t0);
        } else rearmAt.delete(k);
      }
    }
    return wc;
  }

  /** The lane's open work, read again once the cached read is older than workTtlMs. */
  async function cachedWork(k, teamId, laneId, t0, opts) {
    const wc = workCache.get(k);
    return !wc || t0 - wc.at > workTtlMs ? refreshWork(k, teamId, laneId, t0, opts) : wc;
  }

  /** Forget a no-lead report once a lead is back, the units are finished or the lane is gone, so the next loss is reported again.
   * The wait in reportNoLead starts over each time, so a short gap between two leads is never reported. */
  async function forgetNoLead(byLane, reg, t0) {
    const hasLead = (k) => byLane.get(k)?.agents.some((x) => x.role === "lead");
    for (const k of [...noLeadTold.keys()]) {
      let lane = byLane.get(k);
      if (hasLead(k)) {
        noLeadTold.delete(k);
        continue;
      }
      if (!lane) {
        if (!reg?.length) continue; // registry unreadable: nothing is known to be gone
        for (const t of reg) for (const l of t.lanes ?? []) {
          if (keyOf(t.id, l.id) === k && !["done", "removed"].includes(l.state)) lane = { teamId: t.id, laneId: l.id };
        }
      }
      if (lane && (await cachedWork(k, lane.teamId, lane.laneId, t0, {})).items.some((i) => i.unit)) continue;
      noLeadTold.delete(k);
      if (noLeadSince.has(k)) noLeadSince.set(k, t0);
    }
    for (const k of [...noLeadSince.keys()]) if (hasLead(k) || (!byLane.has(k) && !noLeadTold.has(k))) noLeadSince.delete(k);
  }

  /** Open units in a lane with no live lead: nobody there can own them, so the Overlord hears it, once per unit list. */
  async function reportNoLead({ k, lane, team, reg, agents, items, t0, results, readTickState, busyWorkersList = [], watchItems = [] }) {
    const listOf = (list) => list.filter((i) => i.unit).map(idOf).sort().join("|");
    const cached = listOf(items);
    if (!cached || noLeadTold.get(k) === cached || t0 - noLeadSince.get(k) < idleMs) return;
    const ov = hubLeadOf(agents, team, lane.teamId, reg);
    if (!ov || ov === "one-chat" || isOwnerStopped(ov)) return; // nobody to tell yet: tried again next tick
    const hubLaneId = team?.lanes?.find((l) => isHubLane(team, l))?.id;
    const freshWc = await refreshWork(k, lane.teamId, lane.laneId, t0, { hubLaneId });
    const list = listOf(freshWc.items);
    if (!list || noLeadTold.get(k) === list) return;
    const activeScope = resolveActiveUnitScope({ agents, busyWorkers: busyWorkersList, watchItems, taskUnits: freshWc.taskUnits });
    if (activeScope.laneWide) return;
    const units = await freeUnits(lane, freshWc.items.filter((i) => i.unit), readTickState, undefined, activeScope);
    if (!units.length || paused(k, lane, teams()) || isWorkWakeBlocked({ project: lane.teamId, lane: lane.laneId, role: "kick" }, storage)) return;
    const freshOv = await freshAgent(ov.id);
    if ((freshOv && isOwnerStopped(freshOv)) || paused(k, lane, teams()) || isWorkWakeBlocked({ project: lane.teamId, lane: lane.laneId, role: "kick" }, storage)) return;
    const sent = await withWakeOrigins(unitOrigins(units), () => send(ov.id, noLeadText(lane.laneId, units.map((i) => i.text)), { serverPing: true }));
    if (sent?.delivered === false) return;
    noLeadTold.set(k, list);
    log({ teamId: lane.teamId, laneId: lane.laneId, text: `idle-no-lead lane=${lane.laneId} open=${units.length}` });
    results.push({ lane: lane.laneId, action: "no-lead", item: units[0].text });
  }

  /** Nudge an idle lead about its open units. True when the lane has nudgeable units (so its cards wait), whether or not one was sent now. */
  async function nudgeUnits({ k, lane, target, team, reg, hub, agents, items, t0, results, readTickState, busyWorkersList = [], watchItems = [] }) {
    const keyOfUnits = (list) => list.map((i) => `${idOf(i)}=${i.unit.status ?? ""}`).sort().join("|");
    // The list moved since the last nudge: that is progress, so the clock and the gaps start again.
    const moved = (run, list) => {
      if (!run || run.all === keyOfUnits(list)) return false;
      endRun(k);
      laneWorkAt.set(k, t0);
      return true;
    };
    let units = items.filter((i) => i.unit);
    if (!units.length) {
      endRun(k);
      return false;
    }
    const since = Math.max(idleSince.get(target.id), laneWorkAt.get(k) ?? 0);
    // A card kick or a reprime is a ping too: the first unit nudge keeps the same distance from it.
    if (t0 - Math.max(since, episode.get(k)?.at ?? 0) < idleMs) return true;
    let run = unitRuns.get(k);
    if (!run && t0 - startedAt < idleMs) return true; // nothing saved for this lane: a full interval after a start first
    if (moved(run, units)) return true;
    const due = !run || t0 - run.lastAt >= UNIT_NUDGE_GAPS_MIN[Math.min(run.count, UNIT_NUDGE_GAPS_MIN.length - 1)] * 60_000;
    const ignored = run && !run.escalated && run.count >= UNIT_NUDGE_IGNORED && t0 - run.lastAt >= idleMs;
    if (!due && !ignored) return true;
    // Decide on a fresh read, so units finished since the cached one are never nudged, escalated or called stopped.
    const hubLaneId = team?.lanes?.find((l) => isHubLane(team, l))?.id;
    const freshWc = await refreshWork(k, lane.teamId, lane.laneId, t0, { unitsOnly: hub, hubLaneId });
    if (rearmAt.get(k) === t0) return true;
    units = freshWc.items.filter((i) => i.unit);
    if (!units.length) {
      endRun(k);
      return false;
    }
    if (moved(run, units)) return true;
    const all = keyOfUnits(units);
    const activeScope = resolveActiveUnitScope({ agents, busyWorkers: busyWorkersList, watchItems, taskUnits: freshWc.taskUnits });
    if (activeScope.laneWide) {
      laneWorkAt.set(k, t0);
      endRun(k);
      return true;
    }
    units = await freeUnits(lane, units, readTickState, undefined, activeScope);
    if (!units.length) {
      if (!due) return true; // held for now: the run and its gaps stay
      endRun(k);
      return activeScope.unitIds.size > 0;
    }
    const blocked = () => paused(k, lane, teams()) || isWorkWakeBlocked({ project: lane.teamId, lane: lane.laneId, role: "kick" }, storage);
    if (blocked()) return true;
    const item = units[0].text;
    const left = units.map((i) => oneLine(i.unit.title || i.unit.goal || i.unit.id).slice(0, GOAL_MAX));
    let current;
    let currentLoaded = false;
    const loadCurrent = async () => {
      if (!currentLoaded) {
        currentLoaded = true;
        current = await freshAgent(target.id);
      }
      return current;
    };
    if (ignored) {
      const latest = await loadCurrent();
      if ((latest && !canTakeNudge(latest)) || blocked()) return true;
      if (hub) {
        run.escalated = true;
        run.note = { project: lane.teamId, lane: lane.laneId, since: new Date(run.since).toISOString(), left };
        setWorkStopped(k, run.note);
        log({ teamId: lane.teamId, laneId: lane.laneId, text: `work-stopped lane=${lane.laneId} open=${left.length}` });
        results.push({ lane: lane.laneId, action: "work-stopped" });
      } else {
        const ov = hubLeadOf(agents, team, lane.teamId, reg);
        if (ov !== "one-chat") {
          const freshOv = ov ? await freshAgent(ov.id) : null;
          if (ov && (isOwnerStopped(ov) || (freshOv && isOwnerStopped(freshOv)))) return true;
          run.escalated = true;
          if (ov) await withWakeOrigins(unitOrigins(units), () => send(ov.id, unitEscalateText(lane.laneId, item, run.count), { serverPing: true }));
          log({ teamId: lane.teamId, laneId: lane.laneId, text: `idle-escalate lane=${lane.laneId} item=${item}` });
          results.push({ lane: lane.laneId, action: "escalate", item });
        }
      }
    }
    if (!due) return true;
    // A nudge into a capped provider only hits its quota wall; the run waits for the cap to lift.
    const family = String(normalizeProviderFamily(target.provider) || target.provider || "").toLowerCase();
    const capped = family ? cappedFamilies() : [];
    if (capKin(family).some((f) => capped.includes(f))) return true;
    const latest = await loadCurrent();
    if (latest && !canTakeNudge(latest)) return true;
    if (blocked()) return true;
    if (!run) unitRuns.set(k, (run = { since, count: 0, escalated: false, busyAt: null, reply: false, all }));
    run.lastAt = t0;
    const sent = await withWakeOrigins(unitOrigins(units), () => send(target.id, unitNudgeText(units.map((i) => i.text), lane.laneId), { serverPing: true }));
    if (sent?.delivered === false) return true; // not counted; tried again after the shortest gap
    run.count += 1;
    log({ teamId: lane.teamId, laneId: lane.laneId, text: `idle-kick lane=${lane.laneId} item=${item} nudge=${run.count} open=${units.length}` });
    results.push({ lane: lane.laneId, action: "kick", item });
    return true;
  }

  /** The Squad Overlord: its agent, undefined when none is live, or "one-chat" when that seat takes no classic pings. */
  function hubLeadOf(agents, team, teamId, reg) {
    let hubId;
    const ov = agents.find((a) => {
      if (effectiveAgentRole(a) !== "lead") return false;
      const i = resolveAgentIdentity(a, { teams: reg, cwd: a.cwd });
      if (i.isOrphan || !sameId(i.teamId, teamId)) return false;
      const ld = (team?.lanes ?? []).find((l) => sameId(l.id, i.laneId));
      if (!ld || !isHubLane(team, ld)) return false;
      hubId = i;
      return true;
    });
    return ov && isOneChatWorkScope(hubId.teamId, hubId.laneId, { teams: teams() }) ? "one-chat" : ov;
  }

  async function nudgeIdleCapacity({ reg, agents, byLane, asleep, watchItemsByOwner, readTickState, restartDrain, t0, results }) {
    let caps, inboxRead;
    const inbox = () => (inboxRead ??= readLaneInbox(baseHome));
    const previousIdle = capacityIdleSince;
    capacityIdleSince = new Map();

    async function eligibleItem(teamId, laneId, items) {
      for (const item of items) {
        const card = item.inboxCardId && (await inbox()).find((c) => c.id === item.inboxCardId);
        const kickItem = card || item;
        const workId = item.workId ?? card?.workId;
        const scope = { project: teamId, lane: laneId, role: "kick", workId };
        // The gate validates the promise reference before it reads kickItem.
        if (!isWorkWakeBlocked(scope, storage) && checkStudioSpawnGate({ team: teamId, lane: laneId, role: "kick",
          workId, promiseRef: kickItem.promiseRef, kind: item.kind, kickItem,
          ...storage, state: readTickState() }).allowed) return item;
      }
    }

    async function capacityWork(teamId, laneId, mates, options) {
      const laneLogText = await tailText(join(homeOf(baseHome), "logs", `${seg(teamId)}--${seg(laneId)}.jsonl`));
      const { pending, cardHolds } = capacityQuestionHolds(laneLogText, teamId, t0, mates);
      let taskUnits;
      const items = await openWork(teamId, laneId, {
        ...options, inbox, laneLogText, capacityCardHolds: cardHolds,
        onTaskUnits: (units) => { taskUnits = units; },
      });
      const resolvedUnits = taskUnits ?? items.filter((i) => i.unit).map((i) => i.unit);
      const needsYou = questionScope(pending, resolvedUnits);
      const extraHold = !needsYou && await openNeedsYou?.(teamId, laneId, mates);
      return { items, needsYou: extraHold ? "lane" : needsYou, taskUnits: resolvedUnits };
    }

    for (const team of reg ?? []) {
      const teamKey = String(team.id).toLowerCase();
      if (asleep.has(teamKey)) continue;
      const standing = (team.lanes ?? []).filter((l) => l.standing && !isHubLane(team, l) && !["done", "removed"].includes(l.state));
      const settledLanes = [];
      for (const def of standing) {
        const k = keyOf(team.id, def.id);
        const lane = byLane.get(k) ?? { teamId: team.id, laneId: def.id, agents: [] };
        const target = lane.agents.find(({ role }) => role === "lead")?.a ??
          lane.agents.find(({ role }) => role === "brainstorm" || role === "buddy")?.a;
        if (lane.agents.some(({ a, role }) => role !== "worker" && BUSY.has(String(a.status ?? "").toLowerCase())) ||
            runningLaneWorkers(agents, target, team.id, def.id).length ||
            (target?.bgHeld && t0 - (idleSince.get(target.id) ?? t0) < BG_HELD_MAX_MS)) continue;
        const since = previousIdle.get(k);
        capacityIdleSince.set(k, since ?? t0);
        if (since !== undefined && t0 - since >= idleMs) settledLanes.push(lane);
      }
      if (settledLanes.length < 2 || t0 - (capacityNudgedAt.get(teamKey) ?? -Infinity) < capacityNudgeMs) continue;
      const ov = hubLeadOf(agents, team, team.id, reg);
      if (!ov || ov === "one-chat" || !canTakeNudge(ov)) continue;
      const hub = team.lanes.find((l) => isHubLane(team, l));
      const hubScope = { project: team.id, lane: hub.id, role: "kick" };
      if (isWorkWakeBlocked(hubScope, storage)) continue;
      if (quietHoursRefusal({ squad: team.id, nowMs: t0, env, processEnv: env,
        file: baseHome ? join(baseHome, "settings.json") : undefined })) continue;

      caps ??= cappedFamilies();
      const capped = (provider) => capKin(String(normalizeProviderFamily(provider) || provider || "").toLowerCase())
        .some((f) => caps.includes(f));
      if ((ov.provider && capped(ov.provider)) || !ROLE_PROVIDER_CHAINS.implement.some((provider) =>
        !capped(provider) && effectiveProviderMode(provider, baseHome ? { profilesPath: join(baseHome, "profiles.json") } : {}) === "active")) continue;

      watchItemsByOwner ??= (await loadWatches()).watchItemsByOwner;
      const idle = [];
      for (const lane of settledLanes) {
        const { laneId } = lane;
        const scope = { project: team.id, lane: laneId, role: "kick" };
        if (isOneChatWorkScope(team.id, laneId, { teams: reg }) || isWorkWakeBlocked(scope, storage) ||
            lane.agents.some(({ a, role }) => a.pendingPermissions?.length || a.requiresAttention === true || isOwnerStopped(a) || (role === "lead" && restartDrain?.isDrained(a.id, team.id)))) continue;
        const watchItems = lane.agents.flatMap(({ a }) => watchItemsByOwner.get(a.id) ?? []);
        let hasHeldWork = false;
        const markHeld = () => { hasHeldWork = true; };
        const { items, needsYou, taskUnits } = await capacityWork(team.id, laneId, lane.agents.map(({ a }) => a), {
          includeSpec: true, hubLaneId: hub.id,
          onHeldCard: markHeld, onBlockedUnit: markHeld, onHeldBlock: markHeld,
        });
        if (needsYou === "lane") continue;
        const activeScope = watchItems.length
          ? resolveActiveUnitScope({ agents, busyWorkers: [], watchItems, taskUnits })
          : null;
        if (activeScope?.laneWide) continue;
        const units = items.filter((i) => i.unit);
        const [unit] = units.length ? await freeUnits(lane, units, readTickState, needsYou === "work", activeScope) : [];
        const top = unit ?? (activeScope?.unitIds?.size ? undefined : await eligibleItem(team.id, laneId, items.filter((i) => !i.unit)));
        if (top || (!activeScope?.unitIds?.size && !items.length && !needsYou && !hasHeldWork)) idle.push({ lane: laneId, top });
      }
      if (idle.length < 2) continue;
      let squadItem;
      if (idle.some(({ top }) => !top)) {
        const mates = byLane.get(keyOf(team.id, hub.id))?.agents.map(({ a }) => a) ?? [ov];
        const { items, needsYou } = await capacityWork(team.id, hub.id, mates, { squadInboxOnly: true, hubLaneId: hub.id });
        if (needsYou !== "lane") squadItem = await eligibleItem(team.id, hub.id, items);
      }
      if (!squadItem && !idle.some(({ top }) => top)) continue;
      const current = await freshAgent(ov.id) ?? ov;
      const registry = teams();
      const latestTeam = registry?.find((t) => sameId(t.id, team.id));
      if (!canTakeNudge(current) || hubLeadOf(agents, latestTeam, team.id, registry)?.id !== ov.id ||
          isWorkWakeBlocked(hubScope, storage)) continue;
      const lines = idle.map(({ lane, top }) =>
        `- ${lane}: ${top ? oneLine(top.text ?? top) : "Available for a Squad item"}`);
      if (squadItem) lines.push(`Squad inbox: ${oneLine(squadItem.text ?? squadItem)}`);
      const sent = await send(ov.id, `Standing lanes are idle with Squad work open. Please fan out the next non-clashing slices.\n${lines.join("\n")}`, { serverPing: true });
      if (sent?.delivered === false) continue;
      capacityNudgedAt.set(teamKey, t0);
      log({ teamId: team.id, laneId: hub.id, text: `idle-capacity lanes=${idle.map(({ lane }) => lane).join(",")}` });
      results.push({ lane: hub.id, action: "capacity-nudge" });
    }
  }

  // Discard Classic's stale kick/escalation history, never the shared work.
  function restoreClassic(teamId, laneId) {
    const k = keyOf(teamId, laneId);
    resumeClassic.add(k);
    resetEpisode(k);
    endRun(k);
    workCache.delete(k);
    laneWorkers.delete(k);
    rearmAt.delete(k);
  }

  function paused(k, lane, reg) {
    if (!isOneChatWorkScope(lane.teamId, lane.laneId, { teams: reg })) return false;
    if (!resumeClassic.has(k)) restoreClassic(lane.teamId, lane.laneId);
    return true;
  }

  async function* awaitLandWork(lane, team, byLane, items) {
    yield* items.filter((i) => !i.unit);
    const { teamId, laneId } = lane;
    const hub = team?.lanes.find((l) => isHubLane(team, l));
    // The Squad inbox uses the hub's card holds and direction. Only unassigned cards may be taken here.
    if (hub && !isWorkWakeBlocked({ project: teamId, lane: hub.id, role: "kick" }, storage)) {
      const cards = await openWork(teamId, hub.id, { squadInboxOnly: true, unassignedOnly: true, hubLaneId: hub.id });
      for (const card of cards) yield { ...card, sourceLane: hub.id };
    }
    // Leave another live lane's todo queue with its own agents.
    for (const def of team?.lanes ?? []) {
      if (sameId(def.id, laneId) || isHubLane(team, def) || ["done", "removed", "hidden"].includes(def.state) ||
          byLane.has(keyOf(teamId, def.id)) || isWorkWakeBlocked({ project: teamId, lane: def.id, role: "kick" }, storage)) continue;
      const todos = (await openWork(teamId, def.id, { unitsOnly: true }))
        .filter(({ unit }) => String(unit?.status).toLowerCase() === "todo");
      if (!todos.length) continue;
      const held = await heldUnits(teamId, def.id, [], todos.map(({ unit }) => unit));
      for (const todo of todos) if (!held.has(idOf(todo))) yield { ...todo, sourceLane: def.id };
    }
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
    const t0 = now();
    if (t0 < lastTick) clockBack(lastTick - t0);
    lastTick = t0;
    const agents = ((await listAgents()) ?? []).filter((a) => a && isLiveAgent(a) && !isDigestAgent(a));
    // The registry is mtime-cached independently of the five-minute work cache.
    const reg = teams();
    let owners = null;
    let watchItemsByOwner = null;
    const loadWatches = async () => {
      if (owners !== null) return { owners, watchItemsByOwner };
      if (armedItems) {
        watchItemsByOwner = await armedItems(agents);
        owners = new Set(watchItemsByOwner.keys());
      } else if (!armedOwners) {
        watchItemsByOwner = await armedWatchItems(baseHome, agents);
        owners = new Set(watchItemsByOwner.keys());
      } else {
        owners = await armedOwners(agents);
        watchItemsByOwner = new Map([...owners].map((id) => [id, [{ kind: "opaque", ref: id }]]));
      }
      return { owners, watchItemsByOwner };
    };
    const byLane = new Map();
    for (const a of agents) {
      const id = resolveAgentIdentity(a, { teams: reg, cwd: a.cwd });
      if (id.isOrphan || !id.teamId || !id.laneId) continue;
      const k = keyOf(id.teamId, id.laneId);
      if (!byLane.has(k)) byLane.set(k, { teamId: id.teamId, laneId: id.laneId, agents: [] });
      byLane.get(k).agents.push({ a, role: effectiveAgentRole(a) });
    }
    const liveIds = new Set(agents.map((a) => a.id));
    for (const k of laneWorkers.keys()) if (!byLane.has(k)) laneWorkers.delete(k);
    for (const id of [...idleSince.keys()]) if (!liveIds.has(id)) idleSince.delete(id);
    for (const a of agents) {
      if (String(a.status ?? "").toLowerCase() === "idle") {
        if (!idleSince.has(a.id)) {
          const p = Date.parse(a.lastProgressAt ?? "");
          idleSince.set(a.id, Number.isFinite(p) && p <= t0 ? p : t0);
        }
      } else idleSince.delete(a.id);
    }
    // Just after a start the roster can still be filling: a restored run is not dropped for a missing lead until it has settled.
    const settled = t0 - startedAt >= idleMs;
    if (settled) for (const k of [...unitRuns.keys()]) if (!byLane.get(k)?.agents.some((x) => x.role === "lead")) endRun(k);
    await forgetNoLead(byLane, reg, t0);
    const results = [];
    const asleep = asleepTeams() ?? new Set();
    let restartDrain = null;
    try {
      restartDrain = readRestartDrainState(homeOf(baseHome), t0, restartRecordCache);
    } catch {
      restartDrain = null;
    }
    let tickState;
    const readTickState = () => {
      if (tickState === undefined) {
        try {
          tickState = readState(storage) ?? {};
        } catch {
          // Non-null invalid object avoids re-reading disk per item while still enforcing pause and STUDIO_STATE_INVALID.
          tickState = {};
        }
      }
      return tickState;
    };
    for (const [k, lane] of byLane) {
      // B11a: an asleep Squad gets no kick and no Overlord escalation. The episode resets so a wake can kick on the next tick.
      const scope = { project: lane.teamId, lane: lane.laneId, role: "kick" };
      if (paused(k, lane, reg) || asleep.has(String(lane.teamId).toLowerCase()) ||
          isWorkWakeBlocked(scope, storage)) {
        episode.delete(k);
        endRun(k);
        continue;
      }
      const team = (reg ?? []).find((t) => sameId(t.id, lane.teamId));
      const laneDef = (team?.lanes ?? []).find((l) => sameId(l.id, lane.laneId));
      const lead = lane.agents.find((x) => x.role === "lead");
      if (!lead && !noLeadSince.has(k)) noLeadSince.set(k, t0);
      const resume = lead && resumeClassic.has(k);
      const hub = team && laneDef && isHubLane(team, laneDef);
      if (hub && !lead) continue; // only the Overlord itself, never a hub Buddy
      const target = (lead ?? lane.agents.find((x) => x.role === "brainstorm" || x.role === "buddy"))?.a;
      if (!target) continue;
      // idea-2910: a capped lead already handed to its successor (handoff-capped) is waiting on that failover: a kick would only
      // hit its quota wall. The episode is left alone, so the successor (once it is the lane's lead) is kicked as usual.
      // r2 (H1): only while that successor is live (a live lead stamped vs.handoff-from=<it>). A stamp with no successor is a
      // stranded lead: it is kicked and escalated like any idle lead (its next evaluation clears the orphaned stamp and retries).
      if (lead && target === lead.a && target.labels?.[CAPPED_HANDOFF_LABEL] === "1" &&
          agents.some((a) => a.id !== target.id && !a.archivedAt && a.labels?.["vs.handoff-from"] === target.id && effectiveAgentRole(a) === "lead")) continue;
      const busyWorkersList = runningLaneWorkers(agents, target, lane.teamId, lane.laneId);
      const workers = new Set(busyWorkersList.map((a) => a.id));
      const busyWorkers = workers.size > 0;
      const hubLaneId = team?.lanes?.find((l) => isHubLane(team, l))?.id;
      if (!hub) {
        const previous = laneWorkers.get(k);
        if (busyWorkers) laneWorkers.set(k, workers);
        else laneWorkers.delete(k);
        if (previous && [...previous].some((id) => !workers.has(id))) {
          await refreshWork(k, lane.teamId, lane.laneId, t0, { hubLaneId }, true);
        }
      }
      // A lead or Buddy still turning means the lane is not idle: the episode is over.
      const turning = (a) => BUSY.has(String(a.status ?? "").toLowerCase());
      if (lane.agents.some(({ a, role }) => role !== "worker" && turning(a))) {
        episode.delete(k);
        // Units: only the lead's own turn counts. A Buddy's turn delays a nudge but never restarts the gaps.
        if (turning(target)) noteTurn(k, t0);
        else if (unitRuns.has(k)) unitRuns.get(k).busyAt = null;
        continue;
      }
      if (!idleSince.has(target.id)) {
        episode.delete(k);
        continue;
      }
      if (unitRuns.has(k)) unitRuns.get(k).busyAt = null; // that turn is over: the next one is judged on its own
      if (!resume && t0 - idleSince.get(target.id) < idleMs) continue;
      // idea-2587: wait until the Squad can spawn before spending a kick or escalation.
      if (quietHoursRefusal({ squad: lane.teamId, nowMs: t0, env, processEnv: env,
        file: baseHome ? join(baseHome, "settings.json") : undefined })) continue;
      // idea-4018: a lead drained for an open restart request (or active deferral window) is parked until
      // restart-done or expiry; skip nudges and escalations without counting toward the ignored-nudge streak.
      if (lead && target === lead.a && restartDrain?.isDrained(target.id, lane.teamId)) continue;
      // A Reject restores context only. It can coexist with running WF1 workers.
      const bgHeldActive = target.bgHeld === true && t0 - idleSince.get(target.id) < BG_HELD_MAX_MS;
      if (isOwnerStopped(target)) continue;
      if (lane.agents.some(({ a }) => (a.pendingPermissions?.length ?? 0) > 0 || a.requiresAttention === true)) continue;
      if (bgHeldActive) {
        laneWorkAt.set(k, t0);
        endRun(k);
      }
      const watches = await loadWatches();
      const watchItems = lane.agents.flatMap(({ a }) => watches.watchItemsByOwner.get(a.id) ?? []);
      let wc;
      let activeScope = { laneWide: false, unitIds: new Set(), allUnits: [] };
      if (busyWorkers || watchItems.length > 0) {
        const allAgentWatches = watchItems.every((i) => i?.kind === "agent" && i?.ref);
        if (!allAgentWatches) {
          activeScope = { laneWide: true, unitIds: new Set(), allUnits: [] };
        } else {
          wc = await cachedWork(k, lane.teamId, lane.laneId, t0, { unitsOnly: hub, hubLaneId });
          activeScope = resolveActiveUnitScope({ agents, busyWorkers: busyWorkersList, watchItems, taskUnits: wc.taskUnits });
        }
        const safeUnitExists = !activeScope.laneWide && wc.items.some((i) => i.unit && !unitBlockedByActive(i.unit, wc.taskUnits, activeScope.unitIds));
        if (activeScope.laneWide || !safeUnitExists) {
          laneWorkAt.set(k, t0);
          endRun(k);
          if (!resume) continue;
          if (watchItems.length > 0) continue;
        }
      }
      const mates = lane.agents.map((x) => x.a);
      if (resume) {
        if (await hasOpenNeedsYou(lane.teamId, lane.laneId, mates)) continue;
        if (paused(k, lane, teams()) || isWorkWakeBlocked(scope, storage)) continue;
        const active = listWakeWork({ ...storage, ...scope }).filter(w => w.state === "active" && mayWake(w, w.checkpoints?.at(-1)));
        const context = classicResumeContext(active, storage, readTickState);
        const replyScope = { teamId: lane.teamId, laneId: lane.laneId, baseHome };
        const sent = await withReplyLane(replyScope, async store => {
          const reply = store.savedFor(target, { restore: true });
          const needed = reply && mayWake(reply) && store.targetFor(target.id).rejected !== reply.seq;
          if (!context.length && !needed) return null;
          const current = await freshAgent(target.id) ?? target;
          const registry = teams();
          if (paused(k, lane, registry) || isWorkWakeBlocked(scope, storage) ||
              !canTakeNudge(current) || !liveReplyLead(current, replyScope, registry)) return false;
          const chips = laneChipsContext({
            ...replyScope, lead: current, work: context,
            openWorkers: findOpenWorkersForLead(agents, current, lane.teamId, lane.laneId),
          });
          const text = "Classic control restored. Review these checkpoints and existing workers. Do not duplicate running work.\n";
          if (!needed) return (await send(target.id, text + chips, { serverPing: true }))?.delivered !== false;
          const result = await store.deliver({ kind: "reject", agent: current, repliedSeq: reply.seq, chips, text,
            send: (message, opts) => send(target.id, message, { ...opts, serverPing: true }) });
          return result.ok;
        });
        if (sent === false) continue;
        if (sent) {
          resumeClassic.delete(k);
          episode.set(k, { acted: true, at: t0 });
          results.push({ lane: lane.laneId, action: "reprime" });
          continue;
        }
        // Retry gated checkpoints later, but let independently eligible work
        // pass the ordinary idle and spawn checks in the meantime.
        if (!active.length) resumeClassic.delete(k);
        if (busyWorkers || t0 - idleSince.get(target.id) < idleMs) continue;
      }
      wc ??= await cachedWork(k, lane.teamId, lane.laneId, t0, { unitsOnly: hub, hubLaneId });
      if (rearmAt.has(k) && t0 - rearmAt.get(k) < idleMs) continue;
      rearmAt.delete(k);
      if (!lead) await reportNoLead({ k, lane, team, reg, agents, items: wc.items, t0, results, readTickState, busyWorkersList, watchItems });
      else if (await nudgeUnits({ k, lane, target, team, reg, hub, agents, items: wc.items, t0, results, readTickState, busyWorkersList, watchItems })) continue;
      if (activeScope.unitIds.size > 0) continue; // Non-unit candidates have unknown independence from active units.
      if (hub || episode.get(k)?.acted || rearmAt.get(k) === t0) continue;
      wc = workCache.get(k) ?? wc;
      if (!wc.items.length && !(lead && wc.awaitLand)) continue;
      const needsYou = await needsYouScope(lane.teamId, lane.laneId, mates, wc.taskUnits);
      if (needsYou === "lane") continue;
      if (needsYou === "work") {
        // A scoped hold can arrive after work was cached. Re-read so the held card stays out of the kick.
        wc = await refreshWork(k, lane.teamId, lane.laneId, t0, { hubLaneId });
        if (rearmAt.get(k) === t0) continue;
      }
      const awaitLand = lead && wc.awaitLand;
      if (awaitLand && (busyWorkers || awaitLandNudged.has(k) || t0 - (laneWorkAt.get(k) ?? -Infinity) < idleMs)) continue;
      // A lead's units already passed through the unit-specific hold checks in nudgeUnits.
      const localWork = lead && !needsYou ? wc.items : wc.items.filter((i) => !i.unit);
      if (!awaitLand && !localWork.length) continue;
      const work = awaitLand ? awaitLandWork(lane, team, byLane, localWork) : localWork;
      // Skip work excluded by direction without starving a later allowed item.
      // Re-read the registry at dispatch, independently of the lane/work cache.
      let top, card, inbox;
      let landingPendingP;
      const isCardLandingPending = async (c) => {
        if (!c) return false;
        landingPendingP ??= (async () => {
          const [hubLog, doc] = await Promise.all([
            resolveHubLogPath(lane.teamId, hubLaneId, baseHome, rootDir).then((p) => tailText(p)),
            readJsonAsync(
              join(briefRootFor(lane.teamId, lane.laneId, rootDir), "docs", "lanes", lane.laneId, "TASKS.json"),
              { units: [] },
            ),
          ]);
          const units = Array.isArray(doc?.units) ? doc.units : wc.taskUnits;
          return landingPendingMatcher(units, hubLog, t0);
        })();
        return (await landingPendingP)(c);
      };
      for await (const candidate of work) {
        card = candidate.inboxCardId
          ? (inbox ??= await readLaneInbox(baseHome)).find(c => c.id === candidate.inboxCardId)
          : undefined;
        const cardInScope = !awaitLand || (card && sameId(card.teamId, lane.teamId) &&
          (candidate.sourceLane ? !card.laneId || card.laneId === UNASSIGNED_LANE : sameId(card.laneId, lane.laneId)));
        if (candidate.inboxCardId && (!card || !inboxCardOpen(card, t0) || !cardInScope ||
          (card.evidenceWaitAt && card.evidenceWaitAt !== candidate.evidenceWaitAt) || await isCardLandingPending(card))) {
          await refreshWork(k, lane.teamId, lane.laneId, t0, { hubLaneId });
          break;
        }
        if (!mayWake(candidate, card)) continue;
        if (card) {
          const origin = await resolveWakeSources(card, freshAgent);
          if (!origin) continue;
          Object.assign(card, origin);
        }
        const kickItem = card ?? candidate.unit ?? candidate;
        const workId = candidate.workId ?? (awaitLand ? kickItem.workId : undefined);
        const gateFor = (laneId) => checkStudioSpawnGate({ team: lane.teamId, lane: laneId, role: "kick",
          workId, promiseRef: candidate.promiseRef ?? (awaitLand ? kickItem.promiseRef : undefined),
          kind: candidate.kind ?? (awaitLand ? kickItem.kind : undefined), kickItem, ...storage, state: readTickState() });
        if (awaitLand && workId && isWorkWakeBlocked({ ...scope, lane: candidate.sourceLane ?? lane.laneId, workId }, storage)) continue;
        if (candidate.sourceLane && (isOneChatWorkScope(lane.teamId, candidate.sourceLane, { teams: reg }) ||
            !gateFor(candidate.sourceLane).allowed)) continue;
        const gate = gateFor(lane.laneId);
        if (gate.allowed) {
          top = candidate;
          break;
        }
        if (!["AUTONOMY_EXPLORE_ONLY", "AUTONOMY_HEALTH_ONLY"].includes(gate.code)) break;
      }
      if (!top) continue;
      const fresh = await freshAgent(target.id);
      if ((fresh && !canTakeNudge(fresh)) || paused(k, lane, teams()) || isWorkWakeBlocked(scope, storage)) continue;
      const item = typeof top === "string" ? top : top.text;
      if (awaitLand) {
        const current = await refreshWork(k, lane.teamId, lane.laneId, t0, { hubLaneId });
        if (current.awaitLand !== awaitLand ||
            (!top.sourceLane && !current.items.some((candidate) => workKey(candidate) === workKey(top)))) continue;
        if (top.sourceLane && isOneChatWorkScope(lane.teamId, top.sourceLane, { teams: teams() })) continue;
        const source = top.sourceLane ? `${item} (source lane: ${top.sourceLane})` : item;
        const sent = await withWakeOrigins(wakeFields(top, card), () => send(target.id, awaitLandText(source), { serverPing: true }));
        if (sent?.delivered === false) continue;
        awaitLandNudged.set(k, awaitLand);
        episode.set(k, { acted: true, at: t0 });
        log({ teamId: lane.teamId, laneId: lane.laneId, text: `idle-kick lane=${lane.laneId} item=${item} await-land` });
        results.push({ lane: lane.laneId, action: "kick", item });
        continue;
      }
      for (const key of [...itemState.keys()]) if (key.startsWith(`${k}|`) && key !== `${k}|${item}`) itemState.delete(key); // item changed: reset
      const st = itemState.get(`${k}|${item}`);
      if (st) {
        if (st.escalated || t0 - st.at > escalateMs) continue; // 1 kick + 1 escalation per item; no re-kick
        const ov = hubLeadOf(agents, team, lane.teamId, reg);
        if (ov === "one-chat" || (ov && isOwnerStopped(ov))) continue;
        if (ov) {
          const freshOv = await freshAgent(ov.id);
          if ((freshOv && isOwnerStopped(freshOv)) || paused(k, lane, teams()) || isWorkWakeBlocked(scope, storage)) continue;
        }
        episode.set(k, { acted: true, at: t0 });
        st.escalated = true;
        if (ov) await withWakeOrigins(wakeFields(top, card), () => send(ov.id, escalateText(lane.laneId, item, Math.round(escalateMs / 60_000)), { serverPing: true }));
        log({ teamId: lane.teamId, laneId: lane.laneId, text: `idle-escalate lane=${lane.laneId} item=${item}` });
        results.push({ lane: lane.laneId, action: "escalate", item });
        continue;
      }
      episode.set(k, { acted: true, at: t0 });
      itemState.set(`${k}|${item}`, { at: t0, escalated: false });
      await withWakeOrigins(wakeFields(top, card), () => send(target.id, kickText(item), { serverPing: true }));
      log({ teamId: lane.teamId, laneId: lane.laneId, text: `idle-kick lane=${lane.laneId} item=${item}` });
      results.push({ lane: lane.laneId, action: "kick", item });
    }
    await nudgeIdleCapacity({ reg, agents, byLane, asleep, watchItemsByOwner, readTickState, restartDrain, t0, results });
    return results;
  }
  return { tick, restoreClassic };
}

/** Server wiring: one tick a minute against the runner's roster. Returns { stop }. */
export function startIdleLaneKick({ runner, rootDir, baseHome, tickMs = IDLE_KICK_TICK_MS, ...rest } = {}) {
  const kick = createIdleLaneKick({
    rootDir,
    baseHome,
    stateFile: join(homeOf(baseHome), "runner", "idle-nudges.json"),
    listAgents: () => runner.listAgents(),
    freshAgent: async (id) => (await runner.fetchAgent(id).catch(() => null))?.agent ?? null,
    send: (id, text, opts) => runner.sendAgentPrompt(id, text, opts),
    ...rest,
  });
  const unsubscribe = onClassicRestored((file, teamId, laneId) => {
    if (file === (baseHome ? join(baseHome, "teams.json") : resolveTeamsWritePath(rootDir))) {
      kick.restoreClassic(teamId, laneId);
    }
  });
  let running = false;
  const t = setInterval(() => {
    if (running) return;
    running = true;
    kick.tick().catch((e) => console.warn(`[vibesquad] idle-lane-kick: ${e?.message ?? e}`)).finally(() => { running = false; });
  }, tickMs);
  t.unref?.();
  return { stop: () => { unsubscribe(); clearInterval(t); }, tick: kick.tick };
}
