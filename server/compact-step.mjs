// K2 (PLAN_COMPACT_IN_PLACE_1108): the compact-before-handoff step shared by the Buddy watcher (token-watch.mjs) and the lead ladder
// (lead-handoff.mjs). Providers with a working in-place compaction (COMPACT_PROVIDERS): the runner keeps one long-lived child, so a
// `/compact` user turn shrinks the context in place (same id, labels, worktree). Claude takes a focus (`/compact <focus>`); agy (K2b,
// docs/lanes/perfection/K2B.md) gets a bare `/compact` and its ACP adapter synthesizes the `compacted` boundary on that turn's end.
// Anything else -- other providers, busy, already tried, failed, timed out, still over the cap -- returns a non-"ok" outcome and the
// caller runs its existing handoff ladder unchanged. Reuses runner.sendAgentPrompt; no new route.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { LEAD_COMPACT_FOCUS, leadUsedTokens } from "./lead-handoff.mjs";
import { isRetiredRole } from "./identity.mjs";
import { COMPACT_ATTEMPT_AT_LABEL, COMPACT_COUNT_LABEL, compactPending, hasTurnError, isDeadForCompact, parseCompactAttempt } from "./compact-crossing.mjs";
import { PROVIDERS } from "./provider-registry.mjs";
import { vibesquadHome } from "./user-settings.mjs";

export const COMPACTED_AT_LABEL = "vs.compacted-at";
export const COMPACT_ATTEMPT_ID_LABEL = "vs.compact-attempt-id";

function canonicalRole(v) {
  const r = String(v ?? "").trim().toLowerCase();
  return r === "buddy" ? "brainstorm" : r;
}

/** H1: positively proven local pre-dispatch error (request never left the client; generic 4xx/5xx are ambiguous). */
function isLocalPreDispatchError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.code === "RUNNER_DOWN" || err.code === "ECONNREFUSED") return true;
  if (err.status === 0 && !err.transport) return true;
  return false;
}

/** M1: managed inputSeq must be a positive integer strictly after preDispatchSeq when known. */
function isValidManagedInputSeq(seq, preDispatchSeq) {
  return Number.isSafeInteger(seq) && seq > 0 && (!Number.isSafeInteger(preDispatchSeq) || seq > preDispatchSeq);
}
// K2a (docs/lanes/perfection/K2A.md): the /compact turn's budget from the moment the /compact turn STARTS (queue time excluded). 120s
// timed out 4 compactions that all finished (claude compact durationMs 126-136s); ok compactions ran up to 110s.
export const COMPACT_TIMEOUT_MS = 240_000;
// Longest a /compact may wait in the runner's family queue (turn cap full) before its turn starts.
export const COMPACT_QUEUE_TIMEOUT_MS = 600_000;
export const COMPACT_SETTLE_MS = 1_500;

export const BUDDY_COMPACT_FOCUS = "keep Decided / Open / In flight (the brief), the current lane plan, and worker ids";

// An input that carries a /compact line anywhere: also one coalesced behind a queued wake (C3: "<wake>\n\n/compact ...").
const COMPACT_LINE_RE = /(^|\n)\s*\/compact\b/i;
/** Per-turn cost from session-cumulative `turn_done.costUsd`: delta vs the previous turn_done (a drop means the session restarted: take it whole). */
export const costDelta = (cost, base) => Math.round((cost >= base ? cost - base : cost) * 1e6) / 1e6;
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/**
 * Cost + tokens of the `/compact` turn from the agent's raw runner-log events (the live timeline events carry only seq + type, and the
 * agent snapshot's usage is a per-call overwrite with no cost, so the log is the one place `turn_done.costUsd` (session-cumulative)
 * and `usage` live). Anchors on the last `compacted` event and the last `/compact` input before it; a turn_done between the two
 * (the /compact arrived mid-turn, so that turn ended first) resets the tokens and moves the cost baseline. Real claude /compact emits
 * no usage before `compacted`: the turn's only usage is the adapter's post_tokens one right after it (counted). Returns { costUsd?, tokens,
 * unmeasured? } (unmeasured: the boundary carried no measure, idea-2912) or null without a /compact anchor.
 */
export function compactSpendFromLog(events) {
  let c = -1;
  for (let i = events.length - 1; i >= 0; i--) if (events[i]?.type === "compacted") { c = i; break; }
  if (c < 0) return null;
  let j = -1;
  for (let i = c - 1; i >= 0; i--) if (events[i]?.type === "input" && COMPACT_LINE_RE.test(String(events[i].text ?? ""))) { j = i; break; }
  if (j < 0) return null;
  // idea-2912: the ACP adapter's synthesized boundary with no measure at all (no usage, no summarizing call in the transcript).
  const unmeasured = events[c].unmeasured === true ? { unmeasured: true } : {};
  let base = 0;
  for (let i = j - 1; i >= 0; i--) if (events[i]?.type === "turn_done" && Number.isFinite(Number(events[i].costUsd))) { base = Number(events[i].costUsd); break; }
  let tokens = 0;
  for (let i = j + 1; i < events.length; i++) {
    const e = events[i];
    if (e?.type === "usage" && e.windowOnly !== true) tokens += num(e.inputTokens) + num(e.outputTokens);
    else if (e?.type === "turn_done") {
      const cost = Number(e.costUsd);
      if (i < c) { tokens = 0; if (Number.isFinite(cost)) base = cost; continue; } // mid-turn /compact: the prior turn ended first
      if (!Number.isFinite(cost)) return { tokens, ...unmeasured };
      return { costUsd: costDelta(cost, base), tokens, ...unmeasured };
    }
  }
  return { tokens, ...unmeasured }; // turn_done not logged yet
}

/**
 * Authoritative log slice for one dispatched `/compact` attempt (H2/H3):
 * Anchors on the exact `input` event (`inputSeq` when known, else last `/compact` input after `minSeq`).
 * Ordinary `input` events queued during compaction are NOT turn-start boundaries (H3).
 * Uses durable `compactInputSeq` when present (surviving backend reordering) and stops at replacement `session`,
 * a second `compacted` event, or the `turn_done` / `status: "idle"` closing this attempt's turn.
 * Returns { boundary, postUsage, turnDone, sessionChanged } strictly within this attempt's turn and session.
 */
function attemptOutcomeFromLog(events, { inputSeq = null, minSeq = null, sessionId = null, boundarySeq = null, runtimeCap = false, strictManaged = false } = {}) {
  if (!Array.isArray(events) || !events.length) return null;
  // H2: managed runtime attempts require a valid integer inputSeq; never fall through to untagged/legacy scan.
  if (runtimeCap && !Number.isSafeInteger(inputSeq)) return null;
  let inputIdx = -1;
  if (Number.isSafeInteger(inputSeq)) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === "input" && events[i].seq === inputSeq) { inputIdx = i; break; }
    }
  } else {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e?.type !== "input" || !COMPACT_LINE_RE.test(String(e.text ?? ""))) continue;
      if (Number.isSafeInteger(minSeq) && Number.isSafeInteger(e.seq) && e.seq <= minSeq) continue;
      inputIdx = i;
      break;
    }
  }
  if (inputIdx < 0) return null;

  let boundary = null;
  let boundaryIdx = -1;
  let postUsage = null;
  let turnDone = false;
  let sessionChanged = false;
  let droppedPreDelivery = false;
  let dropReason = null;
  let compactFailed = false;
  let bSid = sessionId;
  let baseCost = 0;
  for (let i = inputIdx - 1; i >= 0; i--) {
    if (events[i]?.type === "turn_done" && Number.isFinite(Number(events[i].costUsd))) {
      baseCost = Number(events[i].costUsd);
      break;
    }
  }
  let tokens = 0;
  let costUsd;
  let explicitSummary = null;
  const summaryChunks = [];
  // H2+M2: for managed runtime attempts, ALWAYS require explicit exact compactInputSeq on all
  // boundary/usage/spend/summary/terminal evidence; untagged events never settle or satisfy the attempt.
  const requireTag = Boolean(runtimeCap || (strictManaged && Number.isSafeInteger(inputSeq)));
  const hasTaggedTurn = requireTag || (Number.isSafeInteger(inputSeq) && events.slice(inputIdx + 1).some((e) => e?.compactInputSeq === inputSeq));

  for (let i = inputIdx + 1; i < events.length; i++) {
    const e = events[i];
    if (!e) continue;
    if (e.type === "session" && typeof e.sessionId === "string" && e.sessionId) {
      // H3: do NOT break on replacement session — an exact tagged pre-delivery drop for our queued attempt may be appended after it.
      if (bSid && e.sessionId !== bSid) { sessionChanged = true; continue; }
      if (!bSid) bSid = e.sessionId;
    }
    // If another managed compaction attempt's events appear, never borrow them.
    if (Number.isSafeInteger(inputSeq) && Number.isSafeInteger(e.compactInputSeq) && e.compactInputSeq !== inputSeq) continue;
    const isThisAttemptEvent = requireTag
      ? e.compactInputSeq === inputSeq
      : (!hasTaggedTurn || e.compactInputSeq === inputSeq);
    if (e.type === "compacting" && e.active === false && (e.result === "failed" || e.result === "cancelled") && isThisAttemptEvent) {
      if (e.trigger === "auto") continue;
      if (runtimeCap && e.trigger !== "manual") continue;
      if (e.preDelivery === true && !boundary && !turnDone) {
        droppedPreDelivery = true;
        dropReason = typeof e.reason === "string" && e.reason ? e.reason : null;
        break;
      }
      if (!sessionChanged) compactFailed = true;
      continue;
    }
    // H3: exact tagged process exit terminates this managed attempt without borrowing another turn.
    if (e.type === "exit") {
      if (!isThisAttemptEvent) continue;
      compactFailed = true;
      break;
    }
    if (sessionChanged) continue;
    if (e.type === "compacted") {
      if (boundary) break; // later compaction: never borrow its usage/spend/summary
      if (!isThisAttemptEvent) continue;
      if (e.trigger === "auto") continue;
      if (runtimeCap && e.trigger !== "manual") continue;
      if (bSid && typeof e.sessionId === "string" && e.sessionId && e.sessionId !== bSid) continue;
      if (Number.isSafeInteger(boundarySeq) && Number.isSafeInteger(e.seq) && e.seq !== boundarySeq) continue;
      boundary = e;
      boundaryIdx = i;
      if (typeof e.sessionId === "string" && e.sessionId) bSid = e.sessionId;
      if (typeof e.summary === "string" && e.summary.trim()) explicitSummary = e.summary.trim();
      continue;
    }
    if (e.type === "output" && isThisAttemptEvent && typeof e.text === "string" && e.text.trim()) {
      if (bSid && typeof e.sessionId === "string" && e.sessionId && e.sessionId !== bSid) continue;
      summaryChunks.push(e.text.trim());
      continue;
    }
    if (e.type === "usage") {
      if (!isThisAttemptEvent) continue;
      if (e.windowOnly !== true) tokens += num(e.inputTokens) + num(e.outputTokens);
      if (boundaryIdx >= 0) {
        if (e.compacted === true || e.estimated === true) continue;
        if (bSid && typeof e.sessionId === "string" && e.sessionId && e.sessionId !== bSid) continue;
        const ctx = num(e.contextTokens);
        if (ctx > 0) postUsage = ctx;
      }
      continue;
    }
    if (e.type === "turn_done" || (hasTaggedTurn && e.type === "status" && e.status === "idle" && e.compactInputSeq === inputSeq)) {
      if (!isThisAttemptEvent) continue;
      if (e.type === "turn_done") {
        if (bSid && typeof e.sessionId === "string" && e.sessionId && e.sessionId !== bSid) continue;
        // M3: capture real PromptResponse.usage input/output counts stored separately on turn_done.
        if (e.promptUsage && typeof e.promptUsage === "object") {
          tokens += num(e.promptUsage.inputTokens) + num(e.promptUsage.outputTokens);
        }
        if (Number.isFinite(Number(e.costUsd))) {
          costUsd = costDelta(Number(e.costUsd), baseCost);
        }
      }
      if (boundaryIdx >= 0 || runtimeCap) {
        turnDone = true;
        break;
      }
    }
  }
  const summary = explicitSummary || summaryChunks.join("\n").trim() || null;
  return { boundary, postUsage, turnDone, sessionChanged, droppedPreDelivery, dropReason, compactFailed, tokens, ...(costUsd !== undefined ? { costUsd } : {}), ...(summary ? { summary } : {}) };
}

/**
 * One Chat N3: extract the compacted summary text from the agent's runner-log events for the latest `/compact` turn.
 * Prefers an explicit `compacted.summary` field when present, else joins assistant `output` text emitted during that
 * `/compact` turn (after any prior turn_done). Returns null when the provider did not emit summary text.
 */
export function compactSummaryFromLog(events) {
  if (!Array.isArray(events) || !events.length) return null;
  let c = -1;
  for (let i = events.length - 1; i >= 0; i--) if (events[i]?.type === "compacted") { c = i; break; }
  if (c < 0) return null;
  if (typeof events[c].summary === "string" && events[c].summary.trim()) return events[c].summary.trim();
  let j = -1;
  for (let i = c - 1; i >= 0; i--) if (events[i]?.type === "input" && COMPACT_LINE_RE.test(String(events[i].text ?? ""))) { j = i; break; }
  if (j < 0) return null;
  let chunks = [];
  for (let i = j + 1; i < events.length; i++) {
    const e = events[i];
    if (e?.type === "output" && typeof e.text === "string" && e.text.trim()) {
      chunks.push(e.text.trim());
    } else if (e?.type === "turn_done") {
      if (i < c) { chunks = []; continue; } // mid-turn /compact: the prior turn ended first
      break;
    }
  }
  const text = chunks.join("\n").trim();
  return text || null;
}

function parseJsonlLines(text, dropFirst = false) {
  const lines = text.split("\n");
  if (dropFirst) lines.shift(); // torn first line
  return lines.flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
}

/** Default log reader: the tail (last maxBytes, default 512KB) of <VIBESQUAD_HOME>/runner/agents/<id>.jsonl as parsed events, oldest first; [] when unreadable. Also brainstorm.mjs's G1 carry scan. */
export function readAgentLogTail(id, maxBytes = 512 * 1024) {
  try {
    const file = join(vibesquadHome(), "runner", "agents", `${id}.jsonl`);
    const size = statSync(file).size;
    const from = Math.max(0, size - maxBytes);
    const fd = openSync(file, "r");
    let text;
    try { const buf = Buffer.alloc(size - from); readSync(fd, buf, 0, buf.length, from); text = buf.toString("utf8"); } finally { closeSync(fd); }
    return parseJsonlLines(text, from > 0);
  } catch { return []; }
}

// A capability is present only when the adapter emits the in-place compaction boundary.
export const COMPACT_PROVIDERS = Object.freeze(Object.fromEntries(
  Object.entries(PROVIDERS).filter(([, provider]) => provider.compact)
    .map(([id, { compact }]) => [id, { focus: compact.focus }]),
));

function compactProvider(agent, registry = PROVIDERS) {
  const id = String(agent?.provider ?? "").toLowerCase();
  return (Object.hasOwn(registry, id) ? registry[id].compact : undefined)
    ?? Object.values(registry).find(p => p.compact?.aliases?.includes(id))?.compact;
}

/** True when the agent's provider has a working /compact (the callers' crossing trackers only arm for these). */
export function canCompact(agent, registry = PROVIDERS) {
  const cfg = compactProvider(agent, registry);
  if (!cfg) return false;
  if (agent?.compactSupported === false) return false;
  if (cfg.runtime === true) return agent?.compactSupported === true;
  return true;
}

/** The /compact line for this agent: with the focus where the provider takes one. */
export function compactCommand(agent, focus, registry = PROVIDERS) {
  return compactProvider(agent, registry)?.focus ? `/compact ${focus ?? ""}`.trim() : "/compact";
}

/** Idle = not mid-turn. A `/compact` while running would steer into the live turn, so the caller defers or skips. */
export function isIdleForCompact(agent) {
  const s = String(agent?.status ?? "").toLowerCase();
  return s === "idle" || s === "ready" || s === "";
}

/** A live lead can accept /compact after a turn error. In-flight and queued turns still defer it. */
const busyForCompact = (agent, retryTurnError) => {
  const canRetry = retryTurnError && hasTurnError(agent) && !isDeadForCompact(agent, { retryTurnError });
  return !!agent?.queued || (!isIdleForCompact(agent) && !canRetry);
};

/**
 * deps: runner (sendAgentPrompt, updateAgent, fetchAgent, subscribeEvents), log({agent, text, teamId, laneId}) (lane-aware),
 * timeoutMs (from turn start), queueTimeoutMs (while the /compact waits in the runner queue), settleMs, idlePollMs (hard-cap meter
 * poll while the turn runs), readEvents(id) (parsed runner-log events for the spend figure; default reads the agent log under
 * VIBESQUAD_HOME), pending (Set of agent ids with a run in flight; default the shared compactPending, read by lead-handoff
 * evaluateLead), nowMs (monotonic clock in ms; default () => performance.now()). run() never throws; its outcome is one of ok | still-over | failed | timeout | skipped (skipped carries a reason and
 * sends nothing). Non-ok outcomes carry a reason, also on the metric line (reason=, attempts=; K2a / usa-77).
 *
 * One send per run (K2a cleanup, @per unit-per-k2a-drop-guards): the C2 / C3 / C4 retry guards were dropped once Bug idea-868/869
 * (bd1c7c24) fixed their root causes (census rn-8bd5601d96c7: 82 runs since 2026-12-02, all attempts=1, no retries, c2Ignored=0).
 * Anything that is not this /compact's own boundary now FAILS CLOSED to the caller's handoff, like the queue timeouts already did:
 *  - C1 steer guard (kept): a stale "idle" snapshot (or a wake that won the race) would put /compact INTO a live turn. The runner's
 *    status NOW decides (busy or queued -> skipped, the next idle re-evaluates).
 *  - C2 (converted): a turn end before a queued /compact's own turn started (a park read as a turn end) -> failed
 *    reason=ended-before-start, not waited through.
 *  - C3/C4 (converted): /compact merged into another input or a pending steer ends its turn without a boundary -> wait up to the
 *    turn deadline for a late-finishing prior steer's boundary (rn-84a14479329b; hard-cap still polls), then fail closed with
 *    reason=no-boundary, no re-send.
 *  - C5 slow (kept): compactions of 126-136s: timeout 240s from turn start (queue time has its own budget).
 */
export function createCompactor({
  runner,
  log = () => {},
  timeoutMs = COMPACT_TIMEOUT_MS,
  queueTimeoutMs = COMPACT_QUEUE_TIMEOUT_MS,
  settleMs = COMPACT_SETTLE_MS,
  idlePollMs = 1_000,
  readEvents = readAgentLogTail,
  pending = compactPending,
  nowMs = () => performance.now(),
} = {}) {
  const tried = new Set(); // agent ids: one compaction per agent, even before the label write lands or across a replay
  const overCap = (agent, hardCap) => Number.isFinite(hardCap) && !!agent && leadUsedTokens(agent) >= hardCap;

  /** The runner's view now (a usage upsert can lag a turn that already started); null when unreadable. */
  async function freshAgent(id) {
    if (typeof runner.fetchAgent !== "function") return null;
    return (await runner.fetchAgent(id).catch(() => null))?.agent ?? null;
  }

  /** The agent's turn signals for this run. next(ms) -> signal | "tick". */
  function watchAgent(id, { startSessionId = null, runtimeCap = false, dispatch = { seq: null, inputSeq: null } } = {}) {
    const signals = [];
    let wake = null;
    const off = runner.subscribeEvents((ev) => {
      if (ev?.agentId !== id) return;
      const evSeq = Number.isSafeInteger(ev.seq) ? ev.seq : null;
      const evCompactSeq = Number.isSafeInteger(ev.compactInputSeq) ? ev.compactInputSeq : null;
      let s = null;
      if (ev.kind === "timeline" && ev.type === "compacted") {
        // H2: never score concurrent auto-compaction, foreign sessions, or events predating our dispatch.
        if (ev.trigger === "auto") return;
        if (runtimeCap && ev.trigger !== "manual") return;
        if (startSessionId && typeof ev.sessionId === "string" && ev.sessionId && ev.sessionId !== startSessionId) return;
        if (Number.isSafeInteger(dispatch.seq) && evSeq !== null && evSeq <= dispatch.seq) return;
        if (Number.isSafeInteger(dispatch.inputSeq) && evCompactSeq !== null && evCompactSeq !== dispatch.inputSeq) return;
        s = { type: "compacted", seq: evSeq, compactInputSeq: evCompactSeq, sessionId: typeof ev.sessionId === "string" && ev.sessionId ? ev.sessionId : null };
      } else if (ev.kind === "timeline" && ev.type === "compacting" && ev.active === false && (ev.result === "failed" || ev.result === "cancelled")) {
        if (ev.trigger === "auto") return;
        if (runtimeCap && ev.trigger !== "manual") return;
        if (startSessionId && typeof ev.sessionId === "string" && ev.sessionId && ev.sessionId !== startSessionId) return;
        if (Number.isSafeInteger(dispatch.seq) && evSeq !== null && evSeq <= dispatch.seq) return;
        if (Number.isSafeInteger(dispatch.inputSeq) && evCompactSeq !== null && evCompactSeq !== dispatch.inputSeq) return;
        s = {
          type: "compact-failed",
          seq: evSeq,
          compactInputSeq: evCompactSeq,
          preDelivery: ev.preDelivery === true,
          reason: typeof ev.reason === "string" && ev.reason ? ev.reason : null,
        };
      }
      else if (ev.kind === "timeline" && ev.type === "exit" && Number.isSafeInteger(evCompactSeq)) {
        if (Number.isSafeInteger(dispatch.seq) && evSeq !== null && evSeq <= dispatch.seq) return;
        if (Number.isSafeInteger(dispatch.inputSeq) && evCompactSeq !== dispatch.inputSeq) return;
        s = { type: "failed", seq: evSeq, compactInputSeq: evCompactSeq };
      }
      else if (ev.kind === "turn_started") s = { type: "started", seq: evSeq, compactInputSeq: evCompactSeq };
      else if (ev.kind === "turn_ended") s = { type: ev.outcome?.kind === "failed" || ev.outcome?.kind === "cancelled" ? "failed" : "ended", seq: evSeq, compactInputSeq: evCompactSeq };
      if (!s) return;
      signals.push(s);
      wake?.();
    });
    let cancelled = false;
    const next = (ms) => {
      if (signals.length) return Promise.resolve(signals.shift());
      if (cancelled) return Promise.resolve("cancelled");
      return new Promise((resolve) => {
        const t = setTimeout(() => { wake = null; resolve("tick"); }, Math.max(0, ms));
        // not unref'd: a pending compaction (bounded by its deadlines) keeps the process alive like the sends it waits on
        wake = () => { clearTimeout(t); wake = null; resolve(signals.length ? signals.shift() : "cancelled"); };
      });
    };
    return { next, off: () => { cancelled = true; wake?.(); off(); } };
  }

  /** H3: consult authoritative exact durable log outcome for a managed attempt. */
  async function reconcileDurableOutcome(id, { inputSeq, minSeq, sessionId }) {
    if (!Number.isSafeInteger(inputSeq)) return null;
    try {
      const settled = attemptOutcomeFromLog(await readEvents(id), { inputSeq, minSeq, sessionId, runtimeCap: true, strictManaged: true });
      if (!settled) return null;
      if (settled.droppedPreDelivery) return { status: "dropped-pre-delivery", reason: settled.dropReason };
      if (settled.boundary) {
        return {
          status: "compacted",
          seq: Number.isSafeInteger(settled.boundary.seq) ? settled.boundary.seq : null,
          sessionId: typeof settled.boundary.sessionId === "string" && settled.boundary.sessionId ? settled.boundary.sessionId : sessionId,
        };
      }
      if (settled.compactFailed) return "compact-failed";
      if (settled.turnDone) return "no-boundary";
    } catch { /* unreadable log */ }
    return null;
  }

  /**
   * Waits for the /compact's outcome: { status: "compacted", seq, sessionId } | no-boundary | ended-before-start |
   * compact-failed | turn-failed | turn-timeout | queue-timeout, or { stop: "hard-cap", raw } once the turn has started
   * and the fresh raw meter reaches hardCap (polled every idlePollMs; a running turn can grow it; K2c: the reading that
   * tripped it is reported, so the caller's forced handoff is not held behind the compaction).
   */
  async function awaitCompact(w, queued, id, hardCap, { runtimeCap = false, inputSeq = null, minSeq = null, startSessionId = null } = {}) {
    // H2: managed runtime attempts always enforce strict compactInputSeq correlation; never fall back to untagged events.
    if (runtimeCap && !Number.isSafeInteger(inputSeq)) return "missing-identity";
    const strictManaged = Boolean(runtimeCap);
    let started = !queued; // a direct delivery opened a turn at send time
    let sawStarted = false; // avoids treating a direct delivery's own turn_started as a foreign turn
    let deadline = nowMs() + (started ? timeoutMs : queueTimeoutMs);
    let sawNoBoundary = false;
    let foreignTurn = false;
    const poll = Number.isFinite(hardCap);
    // M2: reuse the existing timer tick (bounded by idlePollMs) to periodically check exact durable terminal/drop evidence
    // for managed attempts even when hardCap is absent or SSE stream misses a post-read exit/drop.
    const durablePollMs = Math.max(50, Math.min(idlePollMs, 2_000));
    const finishManagedOr = async (fallback) => {
      if (!runtimeCap) return fallback;
      const durable = await reconcileDurableOutcome(id, { inputSeq, minSeq, sessionId: startSessionId });
      return durable ?? fallback;
    };
    for (;;) {
      const left = deadline - nowMs();
      if (left <= 0) return await finishManagedOr(sawNoBoundary ? "no-boundary" : started ? "turn-timeout" : "queue-timeout");
      const waitMs = (runtimeCap || (started && poll)) ? Math.min(left, (started && poll) ? idlePollMs : durablePollMs) : left;
      const s = await w.next(waitMs);
      if (s === "cancelled") return await finishManagedOr("turn-failed");
      if (s === "tick") {
        if (runtimeCap) {
          const durable = await reconcileDurableOutcome(id, { inputSeq, minSeq, sessionId: startSessionId });
          if (durable) return durable;
        }
        if (started && poll) {
          const now = await freshAgent(id);
          if (overCap(now, hardCap)) return { stop: "hard-cap", raw: leadUsedTokens(now) };
        }
        continue;
      }
      // H2+M2: filter out delayed lifecycle/boundary events predating our admitted attempt or tagged for another attempt.
      if (Number.isSafeInteger(minSeq) && Number.isSafeInteger(s.seq) && s.seq <= minSeq) continue;
      if (Number.isSafeInteger(inputSeq) && Number.isSafeInteger(s.compactInputSeq) && s.compactInputSeq !== inputSeq) continue;
      // For managed runtime attempts with returned inputSeq, require explicit exact compactInputSeq on ALL lifecycle
      // and boundary events: untagged background failures/turns cannot settle or abort our managed attempt.
      if (strictManaged && s.compactInputSeq !== inputSeq) continue;
      const matchesOwnAttempt = Number.isSafeInteger(inputSeq) && s.compactInputSeq === inputSeq;
      if (s.type === "compacted") {
        if (!started) {
          if (matchesOwnAttempt) {
            return { status: "compacted", seq: s.seq, sessionId: s.sessionId };
          }
          continue;
        }
        if (runtimeCap && foreignTurn && !matchesOwnAttempt) continue;
        return { status: "compacted", seq: s.seq, sessionId: s.sessionId };
      }
      if (s.type === "compact-failed") {
        if (runtimeCap && s.preDelivery === true && !started && matchesOwnAttempt) {
          return { status: "dropped-pre-delivery", reason: s.reason };
        }
        if (!started) {
          if (matchesOwnAttempt) return "compact-failed";
          continue;
        }
        if (matchesOwnAttempt || (!sawNoBoundary && !foreignTurn)) return "compact-failed";
        continue;
      }
      if (s.type === "started") {
        if (!started) { started = true; sawStarted = true; deadline = nowMs() + timeoutMs; }
        else if (matchesOwnAttempt) { sawStarted = true; }
        else if (sawStarted || sawNoBoundary) foreignTurn = true;
        else sawStarted = true;
        continue;
      }
      // C2-shaped (was waited through): a turn end before the queued /compact's own turn started fails closed.
      // Delayed earlier turn ends with seq <= minSeq (and untagged events under strictManaged) were already filtered above.
      if (!started) return await finishManagedOr("ended-before-start");
      if (s.type === "failed" && (matchesOwnAttempt || (!sawNoBoundary && !foreignTurn))) return await finishManagedOr("turn-failed");
      // H2+H3: for runtimeCap, consult authoritative runner log order before waiting out timeout on a no-boundary turn_ended.
      if (runtimeCap && (matchesOwnAttempt || !foreignTurn)) {
        const durable = await reconcileDurableOutcome(id, { inputSeq, minSeq, sessionId: startSessionId });
        if (durable) return durable;
      }
      // A completed turn end without a boundary can belong to an earlier leftover steer that finished after
      // /compact was sent (rn-84a14479329b: 1.2s reply, then real compaction 40s later). Because Claude's
      // stream-json result has no input correlation id, wait up to the turn deadline (hard-cap still polls)
      // before failing closed as no-boundary with one send only. Once a turn ended without a boundary or a
      // foreign turn started, a later failed/cancelled turn_ended may belong to that foreign turn (M1), so keep
      // waiting within the same bound.
      sawNoBoundary = true;
    }
  }

  async function usedNow(id, before, { startSessionId = null, runtimeCap = false, boundarySeq = null } = {}) {
    const t0 = nowMs();
    let used = before;
    let freshSample = false;
    let sessionChanged = false;
    for (;;) {
      const fresh = (await runner.fetchAgent(id).catch(() => null))?.agent;
      if (fresh) {
        if (startSessionId && typeof fresh.sessionId === "string" && fresh.sessionId && fresh.sessionId !== startSessionId) {
          sessionChanged = true;
        } else {
          const u = leadUsedTokens(fresh);
          const seqFresh = !Number.isSafeInteger(boundarySeq) || !Number.isSafeInteger(fresh.lastSeq) || fresh.lastSeq > boundarySeq;
          if (!runtimeCap) {
            used = u;
            if (used < before) return { after: used, freshSample: true, sessionChanged: false };
          } else if (u > 0 && seqFresh) {
            used = u;
            freshSample = true;
            if (used < before) return { after: used, freshSample: true, sessionChanged: false };
          }
        }
      }
      if (Math.max(0, nowMs() - t0) >= settleMs) return { after: freshSample || !runtimeCap ? used : null, freshSample, sessionChanged };
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** The /compact turn's spend + summary off the log; waits up to settleMs for its turn_done to land (compacted fires just before it). */
  async function spendOf(id, { startSessionId = null, inputSeq = null, minSeq = null, boundarySeq = null, runtimeCap = false, strictManaged = false } = {}) {
    const t0 = nowMs();
    for (;;) {
      let r = null;
      let summary = null;
      let attempt = null;
      try {
        const events = await readEvents(id);
        if (runtimeCap) {
          // M2: bind spend, summary, and usage strictly to this exact managed attempt; never fall back to latest-log.
          attempt = attemptOutcomeFromLog(events, { inputSeq, minSeq, sessionId: startSessionId, boundarySeq, runtimeCap: true, strictManaged });
        } else {
          r = compactSpendFromLog(events);
          summary = compactSummaryFromLog(events);
        }
      } catch { /* unreadable log: no spend figure */ }
      const ready = runtimeCap
        ? Boolean(attempt?.turnDone || (attempt?.boundary && attempt?.postUsage !== null && attempt?.costUsd !== undefined))
        : (r?.costUsd !== undefined);
      if (ready || Math.max(0, nowMs() - t0) >= settleMs) {
        if (runtimeCap) {
          return {
            attempt,
            ...(attempt?.costUsd !== undefined ? { costUsd: attempt.costUsd } : {}),
            ...(attempt?.boundary ? { tokens: attempt.tokens } : {}),
            ...(attempt?.summary ? { summary: attempt.summary } : {}),
          };
        }
        return r ? { ...r, ...(summary ? { summary } : {}) } : (summary ? { summary } : null);
      }
      await new Promise((res) => setTimeout(res, 50));
    }
  }

  /**
   * opts: focus, cap (soft: still-over at or above it), kind, teamId, laneId, plus (K2c) armed: the caller's crossing tracker is
   * the loop guard, so the once-per-life guards (vs.compacted-at label, `tried`) are not checked; labels: the label PATCH written
   * with vs.compacted-at (default: only vs.compacted-at, never first-class keys); hardCap: the raw meter at which a running /compact turn stops
   * (reason=hard-cap) so the caller's forced handoff is not held behind the compaction. retryTurnError allows a lead's
   * handoff evaluation to start a compaction turn after an error.
   */
  async function run(agent, opts = {}) {
    const id = agent?.id;
    const runtimeCap = compactProvider(agent)?.runtime === true;
    const none = runtimeCap ? { labelOwnership: "none" } : {};
    if (!id || !canCompact(agent)) return { outcome: "skipped", reason: "no-compact", ...none };
    if (pending.has(id)) return { outcome: "skipped", reason: "busy", ...none }; // a run for this agent is already in flight
    pending.add(id);
    try {
      return await runOnce(agent, opts);
    } finally {
      pending.delete(id);
    }
  }

  async function runOnce(agent, { focus, cap, kind = "agent", teamId, laneId, armed = false, labels: patch, hardCap, retryTurnError = false } = {}) {
    const id = agent.id;
    const labels = agent.labels ?? {};
    const runtimeCap = compactProvider(agent)?.runtime === true;
    const none = runtimeCap ? { labelOwnership: "none" } : {};
    if (!armed && (labels[COMPACTED_AT_LABEL] || tried.has(id))) return { outcome: "skipped", reason: "already-compacted", ...none };
    if (busyForCompact(agent, retryTurnError)) return { outcome: "skipped", reason: "busy", ...none };
    // C1: the snapshot that triggered this can be stale (the turn a wake started is already running): the runner decides.
    const now = await freshAgent(id);
    if (now?.compactSupported === false) return { outcome: "skipped", reason: "no-compact", ...none };
    if (runtimeCap) {
      // H1: require positive capability on the fresh session snapshot (fails closed on changed session or unknown legacy).
      const freshOk = now
        ? (now.compactSupported === true && (!now.provider || canCompact(now)))
        : (typeof runner.fetchAgent !== "function" && agent.compactSupported === true);
      if (!freshOk) return { outcome: "skipped", reason: "no-compact", labelOwnership: "none" };
    }
    if (now && busyForCompact(now, retryTurnError)) return { outcome: "skipped", reason: "busy", ...none };

    // M2 + M1: both snapshots must identify the same live session, authority must be live/consistent, and fresh usable
    // context must still warrant the planned crossing (e.g. never send a 220k plan at 41k or onto a replaced/missing session).
    // All checks are non-mutating before tried/labels.
    if (runtimeCap) {
      const plannedSid = typeof agent.sessionId === "string" ? agent.sessionId.trim() : "";
      const freshSid = typeof now?.sessionId === "string" ? now.sessionId.trim() : "";
      if (!plannedSid || !freshSid || freshSid !== plannedSid) {
        return { outcome: "skipped", reason: "stale-plan", labelOwnership: "none" };
      }
      if (isRetiredRole(labels.role) || (now?.labels && isRetiredRole(now.labels.role))) {
        return { outcome: "skipped", reason: "role-changed", labelOwnership: "none" };
      }
      if (now && Boolean(now.archivedAt) !== Boolean(agent.archivedAt)) {
        return { outcome: "skipped", reason: "role-changed", labelOwnership: "none" };
      }
      if (now?.labels && typeof now.labels === "object") {
        if (
          canonicalRole(now.labels.role) !== canonicalRole(labels.role) ||
          String(now.labels.team || now.labels.squad || "").trim() !== String(labels.team || labels.squad || "").trim() ||
          String(now.labels.lane || "").trim() !== String(labels.lane || "").trim()
        ) {
          return { outcome: "skipped", reason: "role-changed", labelOwnership: "none" };
        }
      }
      const plannedStage = Number(patch?.["vs.compact-stage"]);
      const requiredFloor = Number.isFinite(plannedStage) && plannedStage > 0 ? plannedStage : (Number.isFinite(cap) && cap > 0 ? cap : 0);
      if (now && requiredFloor > 0 && leadUsedTokens(now) < requiredFloor) {
        return { outcome: "skipped", reason: "stale-plan", labelOwnership: "none" };
      }
    }

    const startSessionId = (typeof now?.sessionId === "string" && now.sessionId)
      || (typeof agent.sessionId === "string" && agent.sessionId)
      || null;
    const preDispatchSeq = Number.isSafeInteger(now?.lastSeq)
      ? now.lastSeq
      : (Number.isSafeInteger(agent?.lastSeq) ? agent.lastSeq : null);
    const freshBefore = now ? leadUsedTokens(now) : 0;
    const before = freshBefore > 0 ? freshBefore : leadUsedTokens(agent);
    const attemptRaw = patch?.[COMPACT_ATTEMPT_AT_LABEL];
    const attemptMs = attemptRaw ? parseCompactAttempt(attemptRaw).ms : 0;
    const compactedAt = new Date(attemptMs > 0 ? attemptMs : Date.now()).toISOString();
    const attemptId = runtimeCap ? randomUUID() : null;
    const writtenLabels = {
      ...(patch ?? {}),
      [COMPACTED_AT_LABEL]: compactedAt,
      ...(attemptId ? { [COMPACT_ATTEMPT_ID_LABEL]: attemptId } : {}),
    };
    // M1: fail closed before mutating tried/labels if the fresh snapshot's stage/count/cooldown/ownership labels already
    // diverged from the caller's plan-basis labels (never stamp a stale plan merely by matching fresh values).
    if (runtimeCap && now?.labels && typeof now.labels === "object") {
      const checkKeys = new Set([...Object.keys(writtenLabels), COMPACTED_AT_LABEL, COMPACT_COUNT_LABEL, COMPACT_ATTEMPT_AT_LABEL, COMPACT_ATTEMPT_ID_LABEL, "vs.compact-stage"]);
      for (const k of checkKeys) {
        if (String(now.labels[k] ?? "").trim() !== String(labels[k] ?? "").trim()) {
          return { outcome: "skipped", reason: "stale-plan", labelOwnership: "none" };
        }
      }
    }
    // M3: pin all raw projected inputs needed for canonical role/team/squad/lane equivalence (absent -> [""]) and archive state.
    const authorityIfLabels = {
      role: [String(labels.role ?? "").trim()],
      team: [String(labels.team ?? "").trim()],
      squad: [String(labels.squad ?? "").trim()],
      lane: [String(labels.lane ?? "").trim()],
    };
    const attemptPin = runtimeCap
      ? {
          ifLabels: {
            ...authorityIfLabels,
            ...Object.fromEntries(Object.entries(writtenLabels).map(([k, v]) => [k, [String(v)]])),
          },
          ifArchived: Boolean(agent.archivedAt),
        }
      : null;
    tried.add(id);
    const startedAt = nowMs();
    let attempts = 0;
    const finish = (outcome, extra = {}) => {
      const { costUsd, tokens, labelOwnership, ...rest } = extra;
      const ownership = runtimeCap ? (labelOwnership ?? "owned") : undefined;
      const res = {
        outcome,
        before,
        attempts,
        ...rest,
        ...(costUsd != null ? { costUsd } : {}),
        ...(tokens != null ? { tokens } : {}),
        ...(ownership ? { labelOwnership: ownership } : {}),
        ...(ownership === "owned" && attemptPin ? { attemptPin } : {}),
      };
      try {
        const elapsed = Math.max(0, Math.round(nowMs() - startedAt));
        // Field order is parsed by providers-catalog readCompactStepEvents: new fields (reason, attempts) go after tokens. Lines
        // written before the K2a cleanup may also end in retries= / c2Ignored=; the parser ignores both.
        log({
          agent: id,
          teamId,
          laneId,
          text: `compact-step ${kind} agent=${id} outcome=${outcome} before=${before} after=${extra.after ?? "?"} cap=${cap ?? "?"} ms=${elapsed}${extra.costUsd != null ? ` costUsd=${extra.costUsd}` : ""}${extra.tokens != null ? ` tokens=${extra.tokens}` : ""}${extra.reason ? ` reason=${extra.reason}` : ""} attempts=${attempts}${outcome === "ok" ? "" : " -> falling through to handoff"}`,
        });
      } catch { /* logging never blocks the ladder */ }
      return res;
    };
    // idea-2845: pin compaction label writes (and rollbacks) to the snapshot's authority and archived state via labels-if,
    // so a lead retired while compaction is starting never gets compacted or overwritten.
    // Managed runtime attempts fail closed when atomic CAS (updateLabelsIf) is unavailable — never fall back to unguarded writes.
    const writeLabels = async (labelPatch, extraIfLabels = null) => {
      if (typeof runner.updateLabelsIf !== "function") {
        if (runtimeCap) return { applied: false, unsupported: true };
        await runner.updateAgent(id, { labels: labelPatch });
        return { applied: true };
      }
      let r;
      try {
        r = await runner.updateLabelsIf(id, {
          labels: labelPatch,
          ifLabels: { ...(runtimeCap ? authorityIfLabels : { role: [String(labels.role ?? "").trim()] }), ...(extraIfLabels ?? {}) },
          ifArchived: Boolean(agent.archivedAt),
        });
      } catch (e) {
        // H1: for managed runtime attempts, never blindly treat a generic HTTP 404 as unapplied/unsupported;
        // rethrow into durable stamp reconciliation so lost/generic 404s resolve against the durable log or fail closed.
        if (runtimeCap || e?.status !== 404) throw e;
        r = { applied: false, unsupported: true };
      }
      if (r?.unsupported === true) {
        if (runtimeCap) return { applied: false, unsupported: true };
        await runner.updateAgent(id, { labels: labelPatch });
        return { applied: true };
      }
      return { applied: r?.applied === true };
    };
    // L1: preserve exact raw original rollback values separately from trimmed CAS comparison values.
    const rawReplacedValues = {};
    const initialIf = {};
    for (const k of Object.keys(writtenLabels)) {
      const rawPrev = labels[k] === undefined || labels[k] === null ? "" : String(labels[k]);
      rawReplacedValues[k] = rawPrev;
      initialIf[k] = [rawPrev.trim()];
    }
    const casRollback = async (rollback) => {
      if (!writtenLabels) return false;
      const expected = {};
      for (const [k, v] of Object.entries(writtenLabels)) expected[k] = [String(v)];
      try {
        if (typeof runner.updateLabelsIf === "function") {
          return (await writeLabels(rollback, expected)).applied;
        }
        if (runtimeCap) return false;
        const cur = await freshAgent(id);
        const curLabels = cur?.labels;
        const unchanged = !curLabels || Object.entries(writtenLabels).every(([k, v]) => curLabels[k] === undefined || String(curLabels[k]) === String(v));
        if (!unchanged) return false;
        return (await writeLabels(rollback)).applied;
      } catch {
        return false;
      }
    };
    // Full atomic rollback of every key stamped in writtenLabels (preserving exact raw prior values; absent keys -> "").
    const fullRollback = (source = rawReplacedValues) => {
      const rb = {};
      for (const k of Object.keys(writtenLabels)) rb[k] = source[k] ?? "";
      return rb;
    };
    // H1: look up our exact durable meta stamp event and its atomically persisted compactReplaced map.
    const findDurableStampRecord = async () => {
      try {
        const events = await readEvents(id);
        if (!Array.isArray(events)) return { found: false, complete: false, replaced: null, logHasMeta: false };
        let logHasMeta = false;
        for (let i = events.length - 1; i >= 0; i--) {
          const e = events[i];
          if (e?.type === "meta") logHasMeta = true;
          if (e?.type === "meta" && e.patch?.labels?.[COMPACT_ATTEMPT_ID_LABEL] === attemptId) {
            const cr = e.compactReplaced;
            const complete = Boolean(
              cr && typeof cr === "object" && !Array.isArray(cr) &&
              Object.keys(writtenLabels).every((k) => Object.hasOwn(cr, k) && typeof cr[k] === "string")
            );
            return { found: true, complete, replaced: complete ? cr : null, logHasMeta: true };
          }
        }
        return { found: false, complete: false, replaced: null, logHasMeta };
      } catch {
        return { found: false, complete: false, replaced: null, logHasMeta: false };
      }
    };
    // H1: managed rollback exclusively from exact matching durable compactReplaced record even with acknowledged stamp;
    // no empty/no-meta snapshot fallback — missing or truncated record fails closed as lost without writing.
    const rollbackOwnStamp = async () => {
      if (!runtimeCap) {
        const rb = fullRollback(rawReplacedValues);
        return { rolledBack: await casRollback(rb), rollback: rb };
      }
      const rec = await findDurableStampRecord();
      if (!rec.found || !rec.complete) {
        return { rolledBack: false, rollback: null };
      }
      const rb = fullRollback(rec.replaced);
      return { rolledBack: await casRollback(rb), rollback: rb };
    };
    try {
      const wrote = await writeLabels(writtenLabels, runtimeCap ? initialIf : null);
      if (wrote.unsupported) {
        return finish("failed", { reason: "label-write", ...none });
      }
      if (!wrote.applied) {
        tried.delete(id);
        return { outcome: "skipped", reason: runtimeCap ? "busy" : "role-changed", ...none };
      }
    } catch (stampErr) {
      if (!runtimeCap) return finish("failed", { reason: "label-write" });
      // H1 + H2: on lost stamp ack or generic 404, NEVER send input; reconcile exact durable stamp record
      // and roll back only own live stamp using exact persisted compactReplaced values (never guessed values).
      if (isLocalPreDispatchError(stampErr)) {
        tried.delete(id);
        return finish("failed", { reason: "label-write", labelOwnership: "none" });
      }
      const stampRec = await findDurableStampRecord();
      const curSnap = await freshAgent(id);
      const stillOwn = Boolean(curSnap?.labels && curSnap.labels[COMPACT_ATTEMPT_ID_LABEL] === attemptId);
      if (stillOwn) {
        if (!stampRec.found || !stampRec.complete) {
          // Truncated history or missing exact durable compactReplaced -> fail closed without restoring guessed values.
          return finish("failed", { reason: "label-write", labelOwnership: "lost" });
        }
        const rolledBack = await casRollback(fullRollback(stampRec.replaced));
        return finish("failed", { reason: "label-write", labelOwnership: rolledBack ? "rolled-back" : "lost" });
      }
      if (stampRec.found) {
        // Our stamp landed earlier and a newer writer already replaced it -> never erase newer state.
        return finish("failed", { reason: "label-write", labelOwnership: "lost" });
      }
      const provenUnapplied = Boolean(
        curSnap &&
        Number.isSafeInteger(preDispatchSeq) &&
        Number.isSafeInteger(curSnap.lastSeq) &&
        curSnap.lastSeq === preDispatchSeq
      );
      if (provenUnapplied) {
        tried.delete(id);
        return finish("failed", { reason: "label-write", labelOwnership: "none" });
      }
      return finish("failed", { reason: "label-write", labelOwnership: "lost" });
    }
    // M1 + H1: confirm durable input clientMsgId + compactSessionId + compactManaged + seq > preDispatchSeq
    // for BOTH accepted acks and lost-ack recovery; a wrong-but-newer seq can never bind.
    const matchesManagedInput = (e) => (
      e?.type === "input" &&
      e.compactManaged === true &&
      e.clientMsgId === attemptId &&
      (!startSessionId || e.compactSessionId === startSessionId) &&
      isValidManagedInputSeq(e.seq, preDispatchSeq)
    );
    const confirmOrReconcileManagedInputSeq = async (ackSeq = null) => {
      if (!attemptId) return null;
      const deadline = Date.now() + Math.min(settleMs, 300);
      for (;;) {
        try {
          const events = await readEvents(id);
          if (Array.isArray(events)) {
            if (isValidManagedInputSeq(ackSeq, preDispatchSeq)) {
              const exact = events.find((e) => e?.seq === ackSeq);
              if (exact && matchesManagedInput(exact)) return ackSeq;
            }
            for (let i = events.length - 1; i >= 0; i--) {
              if (matchesManagedInput(events[i])) return events[i].seq;
            }
          }
        } catch { /* unreadable log */ }
        if (Date.now() >= deadline) return null;
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    // idea-2912: for legacy non-managed providers, an armed attempt that never compacted rolls back compacted-at + count.
    // For managed runtime providers (runtimeCap), genuine completed/in-flight failures (compact-failed, turn-failed,
    // no-boundary, unmeasured, timeout, hard-cap, missing-identity) stay counted with labelOwnership: "owned" + attemptPin
    // so coordinators drive retry/cooldown via CAS without partial rollback leaving stage/attempt-at stuck. Only positively
    // proven pre-execution failures (proven pre-dispatch send error, runner rejection, pre-delivery drop) perform a full
    // atomic rollback of every stamped key -> "rolled-back" | "lost".
    const failNotCounted = async (reason, extra = {}) => {
      if (!armed) return finish("failed", { reason, ...extra });
      if (runtimeCap) {
        return finish("failed", { reason, ...extra, labelOwnership: "owned" });
      }
      const n = Number(patch?.[COMPACT_COUNT_LABEL]);
      const rollback = {
        [COMPACTED_AT_LABEL]: rawReplacedValues[COMPACTED_AT_LABEL] ?? String(labels[COMPACTED_AT_LABEL] ?? ""),
        ...(Number.isFinite(n) && n > 0
          ? { [COMPACT_COUNT_LABEL]: Object.hasOwn(rawReplacedValues, COMPACT_COUNT_LABEL) ? rawReplacedValues[COMPACT_COUNT_LABEL] : (n > 1 ? String(n - 1) : "") }
          : {}),
      };
      let rolledBack = true;
      try { rolledBack = (await writeLabels(rollback)).applied; } catch { rolledBack = false; }
      // A rollback that did not land leaves the attempt counted (fails safe: one life-cap slot, never a retry loop).
      return finish("failed", { reason, ...extra, ...(rolledBack ? { uncounted: true, rollback } : {}) });
    };

    const dispatch = { seq: preDispatchSeq, inputSeq: null };
    const w = watchAgent(id, { startSessionId, runtimeCap, dispatch });
    let got;
    let inputSeq = null;
    let minSeq = preDispatchSeq;
    try {
      attempts = 1;
      let sent = null;
      let sendErr = null;
      try {
        const guardRole = canonicalRole(labels.role);
        const guardTeam = String(labels.team || labels.squad || "").trim();
        const guardLane = String(labels.lane || "").trim();
        // H2 + M2 + M3: always represent canonical expected role/team/lane explicitly (null for absence).
        const compactGuard = runtimeCap || startSessionId
          ? {
              requireIdle: true,
              ...(runtimeCap ? { requireCompactSupported: true } : {}),
              ...(startSessionId ? { expectedSessionId: startSessionId } : {}),
              expectedRole: guardRole || null,
              expectedTeam: guardTeam || null,
              expectedLane: guardLane || null,
              expectedArchived: Boolean(agent.archivedAt),
            }
          : undefined;
        sent = await runner.sendAgentPrompt(id, compactCommand(agent, focus), {
          serverPing: true,
          ...(attemptId ? { clientMsgId: attemptId } : {}),
          ...(compactGuard ? { compactGuard } : {}),
        });
      } catch (err) {
        sendErr = err;
      }
      if (sendErr) {
        if (!runtimeCap) return await failNotCounted("send");
        // H1: only positively proven local pre-dispatch errors may roll back; generic 4xx/5xx and transport errors are
        // ambiguous and must reconcile exact durable input by clientMsgId.
        if (isLocalPreDispatchError(sendErr)) {
          if (!armed) return finish("failed", { reason: "send", labelOwnership: "owned" });
          const { rolledBack, rollback } = await rollbackOwnStamp();
          return finish("failed", {
            reason: "send",
            ...(rolledBack ? { uncounted: true, rollback } : {}),
            labelOwnership: rolledBack ? "rolled-back" : "lost",
          });
        }
        const recoveredSeq = await confirmOrReconcileManagedInputSeq(null);
        if (!isValidManagedInputSeq(recoveredSeq, preDispatchSeq)) {
          return finish("failed", { reason: "send", labelOwnership: "owned" });
        }
        inputSeq = recoveredSeq;
        minSeq = recoveredSeq;
        dispatch.seq = recoveredSeq;
        dispatch.inputSeq = recoveredSeq;
        // H3: consult authoritative exact durable terminal/drop evidence before awaiting live stream.
        got = await reconcileDurableOutcome(id, { inputSeq, minSeq, sessionId: startSessionId });
        if (!got) {
          got = await awaitCompact(w, true, id, hardCap, { runtimeCap: true, inputSeq, minSeq, startSessionId });
        }
      } else {
        if (sent?.rejected === true) {
          // H1 + M1: explicit authenticated runner-side admission precondition rejection.
          // Restore every stamped key atomically under exact CAS if still the attempt owner.
          tried.delete(id);
          const { rolledBack } = await rollbackOwnStamp();
          const skipReason = sent.reason === "busy" ? "busy" : sent.reason === "role-changed" ? "role-changed" : "no-compact";
          return { outcome: "skipped", reason: skipReason, ...(runtimeCap ? { labelOwnership: rolledBack ? "rolled-back" : "lost" } : {}) };
        }
        if (runtimeCap) {
          // M1: ALWAYS confirm durable input clientMsgId + session + managed + seq > preDispatchSeq;
          // wrong-but-newer ack seq can never bind.
          inputSeq = await confirmOrReconcileManagedInputSeq(sent?.inputSeq);
          if (!isValidManagedInputSeq(inputSeq, preDispatchSeq)) {
            // H2: fail closed without falling through to legacy untagged paths when managed input identity is missing/invalid.
            return finish("failed", { reason: "missing-identity", labelOwnership: "owned" });
          }
          minSeq = inputSeq;
          dispatch.seq = inputSeq;
          dispatch.inputSeq = inputSeq;
          // H3: consult authoritative exact durable terminal/drop evidence on valid-ack path too before awaiting live stream.
          got = await reconcileDurableOutcome(id, { inputSeq, minSeq, sessionId: startSessionId });
        } else if (Number.isSafeInteger(sent?.inputSeq)) {
          inputSeq = sent.inputSeq;
          minSeq = inputSeq;
          dispatch.seq = inputSeq;
          dispatch.inputSeq = inputSeq;
        }
        if (!got) {
          got = await awaitCompact(w, sent?.queued === true, id, hardCap, { runtimeCap, inputSeq, minSeq, startSessionId });
        }
      }
    } finally {
      w.off();
    }
    if (got?.status === "dropped-pre-delivery") {
      // M1: proven not-executed pre-delivery drop -> full atomic CAS rollback -> rolled-back | lost (no pin).
      tried.delete(id);
      const { rolledBack } = await rollbackOwnStamp();
      const skipReason = got.reason === "busy"
        ? "busy"
        : got.reason === "role-changed"
          ? "role-changed"
          : (got.reason === "no-compact" || got.reason === "session-changed")
            ? "no-compact"
            : "dropped-pre-delivery";
      return { outcome: "skipped", reason: skipReason, labelOwnership: rolledBack ? "rolled-back" : "lost" };
    }
    // hard-cap and the timeouts leave the attempt counted: the /compact turn may still be running (and compact) after this returns.
    if (got?.stop === "hard-cap") return finish("failed", { reason: "hard-cap", rawUsed: got.raw });
    if (got === "turn-timeout") return finish("timeout", { reason: "turn" });
    if (got === "queue-timeout") return finish("timeout", { reason: "queue" });
    if (got?.status !== "compacted") return await failNotCounted(got);
    const boundarySeq = got.seq ?? null;
    const boundarySessionId = got.sessionId ?? startSessionId;
    const strictManaged = Boolean(runtimeCap);
    if (runtimeCap) {
      // H3 + M2: measure strictly within this dispatched attempt's boundary, turn, and session from the authoritative log.
      // No later turn, later auto-compaction, or untagged event can satisfy it; fail closed on missing exact data.
      const spend = await spendOf(id, { startSessionId: boundarySessionId, inputSeq, minSeq, boundarySeq, runtimeCap: true, strictManaged });
      const costUsd = spend?.costUsd, tokens = spend ? spend.tokens : undefined;
      const attempt = spend?.attempt ?? null;
      const attemptAfter = Number.isFinite(attempt?.postUsage) && attempt.postUsage > 0 ? attempt.postUsage : null;
      const freshAfter = await freshAgent(id);
      const freshSessionChanged = Boolean(boundarySessionId && typeof freshAfter?.sessionId === "string" && freshAfter.sessionId && freshAfter.sessionId !== boundarySessionId);
      if (!attempt?.boundary || attempt.sessionChanged || freshSessionChanged || !(before > 0) || attemptAfter === null || attemptAfter >= before) {
        return await failNotCounted("unmeasured", { after: attemptAfter ?? before, costUsd, tokens });
      }
      if (Number.isFinite(cap) && attemptAfter >= cap) return finish("still-over", { after: attemptAfter, costUsd, tokens });
      return finish("ok", { after: attemptAfter, costUsd, tokens, ...(spend?.summary ? { summary: spend.summary } : {}) });
    }
    const meter = await usedNow(id, before, { startSessionId: boundarySessionId, runtimeCap: false, boundarySeq });
    const after = meter.after;
    const spend = await spendOf(id, { startSessionId: boundarySessionId, inputSeq, minSeq, boundarySeq, runtimeCap: false });
    const costUsd = spend?.costUsd, tokens = spend ? spend.tokens : undefined;
    // idea-2912: a boundary with no measure whose meter did not drop is not a compaction (rn-e294498aae33: "Individual quota
    // reached" ended the /compact turn, the adapter synthesized `compacted` unmeasured, the meter stayed at 185,610).
    if (spend?.unmeasured === true && after >= before) return await failNotCounted("unmeasured", { after, costUsd, tokens });
    if (Number.isFinite(cap) && after >= cap) return finish("still-over", { after, costUsd, tokens });
    return finish("ok", { after, costUsd, tokens, ...(spend?.summary ? { summary: spend.summary } : {}) });
  }

  return { run, tried };
}

export { LEAD_COMPACT_FOCUS };
