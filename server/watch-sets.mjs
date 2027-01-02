import { mergeWakeFields } from "../runner/wake-record.mjs";
import { snapshotWake, resolveWakeSources, runnerWakeRefs, mayWake, wakeFields, withWakeOrigins, withoutWakeOrigins } from "./wake-origin.mjs";
// Watch sets (docs/PLAN_COMPLETION_DIGEST_RELAY.md, block W1): a lead registers what it waits on (agents, its suite run, a
// restart) and ends its turn. This deterministic watcher (0 tokens) pings the owner ONCE when the whole set is finished, plus
// once per item that stalls (the set stays armed for the rest). A lead stops polling with `vs wait` loops and heartbeats.
//
// Registry: <home>/watches.json `{version, sets:[{id, owner, team, lane, createdAt, stallMin, items:[{kind, ref, state, since,
// report?, request?, requestAt?}], firedAt?, cancelledAt?, pings:[]}]}` (request/requestAt: a no-ref restart item's arm-time
// restart request, idea-2430). Every write is a locked read-modify-write (the `vs watch` verb writes from
// another process) and atomic; the server reloads it on start and on every change.
// Inputs: runner events (onRunnerEvent, from RunnerBackend.subscribeEvents), team-log `done` / `blocker` entries (onLogEntry,
// from the plugin's scanLogs), the suite result + lock files in testLockDir() (cli/fifo-queue.mjs; during the idea-1644 cutover also
// the pre-1644 legacyTestLockDir(), newer record wins), `restart-<ts>.json` records, and the stall clock (tick).
// Output: pings handed to `deliver`; the plugin routes them through its wake path (pendingWake -> flushWake -> send).
//
// Ping lifecycle, persisted per ping: fired (`at`, written BEFORE any send, so a set never fires twice, also across a restart) ->
// attemptedAt (written right before the send; never re-sent after that) -> deliveredAt | error. A ping fired but never attempted
// (server restarted while it waited for a busy owner) is redelivered after the reload: the same ping, not a second fire.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { pidAlive } from "../runner/lock.mjs";
import { checkTestLockDir, legacyTestLockDir, readQueue, testLockDir } from "../cli/fifo-queue.mjs";
import { withFileLock, withFileLockSync } from "./file-lock.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import { isDigestAgent, isRetiredRole } from "./identity.mjs";
import { legacyProfileRole } from "./legacy-profile-roles.mjs";
// rn-f1a71bf4c7cd L1: reportsFailure is the shared failure rule (with agent-duties' archive sweep): a FAIL / NO-VERDICT report,
// including a lowercase compact `verdict fail crit=1 ...`, is never a covered PASS.
import { VERDICT_PREFIX_SRC, entryVerdict, isReviewerAgent, isTargetStamp, reportsFailure, reviewEnvStopReason, reviewVerdict, stripUnverifiedPrefix, untypedFailLine, verifyReviewerChainScope, verifyReviewerChainScopeSync } from "./verdict.mjs";
// idea-3893: from the leaf restart-records.mjs, like lead-handoff.mjs, so a broken restart-coord.mjs cannot crash `vs` at startup.
import { listRestartRecords } from "./restart-records.mjs";

export const WATCH_KINDS = Object.freeze(["agent", "suite", "restart"]);
export const DEFAULT_STALL_MIN = 15;
/** idea-160: minutes between an idle-no-report stall ping and the owner re-ping, and again to the Overlord (set.escalateMin overrides). */
export const DEFAULT_ESCALATE_MIN = 25;
/** idea-160: the one auto-nudge a worker gets at the first escalation. */
export const IDLE_NUDGE_TEXT = "You went idle without a report. WIP-commit your work on your task branch (never push: leads push), run your tests in the FOREGROUND, then report.";
export const SUITE_RESULT_FILE = "vibesquad-npm-test-last.json";
export const SUITE_LOCK_FILE = "vibesquad-npm-test.lock";
export const SUITE_QUEUE_FILE = "vibesquad-npm-test.queue";
/**
 * Fired / cancelled sets whose pings are all attempted are dropped from the file after this long (idea-575: was 24h, which kept
 * ~400 sets / 3MB that every locked mutation re-parsed). Readers of closed sets: onLogEntry's late-digest coverage reads firedAt
 * for COVER_AFTER_FIRE_MS (10 min; fireCovers), holdingSets reads firedAt/cancelledAt of the entry's sets, and `vs watch list --all` is history only.
 * 2h is far past the coverage window.
 */
export const PRUNE_AFTER_MS = 2 * 60 * 60_000;
/** A fired ping whose text is over this many chars is merged by a Pre-check - Flash worker instead of sent raw (block W4). */
export const DIGEST_MERGE_MAX = 1500;
const REPORT_CAP = 400; // per item in a ping; W4 merges long texts
/** idea-352: a watched worker's final message rides the completion ping (once), outside the W4 merge text: per item / per ping caps. */
export const FINAL_CAP = 1200;
export const FINAL_TOTAL_CAP = 4000;
const REPORTS_PER_AGENT = 20;
const SNAP_REFRESH_MS = 60_000; // re-read a watched agent this often, so a missed runner event cannot hang the set
const SNAP_RETRY_MS = 5_000; // idea-3467: after a mid-read event discards a snapshot, retry soon without a tight loop
const LOSS_CONFIRM_MS = 10_000; // allow an in-place resume to get past the runner's transient lost state
const BACKFILL_TAIL_BYTES = 4 * 1024 * 1024;
/** A suite item with one of these refs (or none) matches any run; any other ref must equal the run's agentId. */
const ANY_SUITE = new Set(["", "*", "any", "suite", "npm-test"]);
/** Same shape as agent-duties' VERDICT_RE: "PASS: …", "FAIL: …", "UNVERIFIED (digest failed): FAIL …", plus a `VERDICT:` prefix or bold. */
const VERDICT_RE = new RegExp(`^\\s*(?:UNVERIFIED\\b.*?:\\s*)?${VERDICT_PREFIX_SRC}(?:PASS|FAIL)\\b`);
/**
 * idea-351/idea-366: a set that completed this recently still covers a late digest PASS/done for its agents (the digest race).
 * Coverage is tied to the reported work, not just time (fireCovers): only an item that ended `done` in the fired set, and only while
 * its agent has not started a new turn since the fire. So a fix round or a stalled item's real report is never swallowed; the
 * 10 min applies only when the agent's turn start is known; with no turn signal (restart) coverage falls back to COVER_UNKNOWN_TURN_MS.
 */
export const COVER_AFTER_FIRE_MS = 600_000;
/** idea-366: the cover window when the agent's turn start is unknown (agents map is in-memory: empty after a server restart). idea-351's value. */
export const COVER_UNKNOWN_TURN_MS = 120_000;
const MANAGER_ROLES = new Set(["lead", "brainstorm", "buddy", "overlord"]);

/** idea-3037: worker-only idle-no-report nudge never targets coordinators (lead/brainstorm/buddy/overlord) or retired/digest agents. */
function isNonWorkerNudgeTarget(agent) {
  if (!agent || typeof agent !== "object") return false;
  const labels = agent.labels && typeof agent.labels === "object" ? agent.labels : {};
  const role = String(labels.role ?? agent.role ?? "").trim().toLowerCase();
  return MANAGER_ROLES.has(role) || isRetiredRole(role) || isDigestAgent(labels);
}

const vsHome = (home) => path.resolve(home || process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"));
export const watchesPath = ({ home } = {}) => path.join(vsHome(home), "watches.json");

const agentRefsOf = (sets) =>
  new Set(sets.flatMap((s) => (Array.isArray(s?.items) ? s.items : []).filter((i) => i.kind === "agent" && i.ref).map((i) => String(i.ref))));

function watchScopeOf(sets) {
  const refs = new Set();
  const owners = new Set();
  const lanes = new Set();
  for (const s of sets) {
    if (s?.owner) owners.add(String(s.owner));
    const t = String(s?.team ?? "").trim().toLowerCase();
    const l = String(s?.lane ?? "").trim().toLowerCase();
    if (t && l) lanes.add(`${t}\0${l}`);
    for (const i of Array.isArray(s?.items) ? s.items : []) {
      if (i?.kind === "agent" && i.ref) refs.add(String(i.ref));
    }
  }
  return { refs, owners, lanes };
}

/** Open (armed) watch sets' agent item refs, read once from watches.json. Returns null if the file is unreadable/corrupt. */
export function openWatchedAgentRefs({ home } = {}) {
  try {
    const doc = readDoc(watchesPath({ home }));
    return agentRefsOf(doc.sets.filter(isOpen));
  } catch {
    return null;
  }
}

/** Open (armed) watch sets summary for the sweep: watched agent refs, owners, and team+lane pairs. Returns null if unreadable/corrupt. */
export function openWatchScope({ home } = {}) {
  try {
    const doc = readDoc(watchesPath({ home }));
    return watchScopeOf(doc.sets.filter(isOpen));
  } catch {
    return null;
  }
}

/**
 * idea-3141: agent refs whose report was already delivered by a watch ping (`deliveredAt` set), mapped to the
 * deliveries ({ at: doneAt or deliveredAt ms, final?: trimmed final text }). Returns null if watches.json is unreadable/corrupt.
 * Only full-final deliveries (`ping.finalRefs` includes the ref) and FAIL completion pings count; overflowed finals never do.
 */
export function deliveredWatchFinals({ home } = {}) {
  try {
    const doc = readDoc(watchesPath({ home }));
    const out = new Map();
    const record = (ref, entry) => {
      const k = String(ref ?? "").trim();
      if (!k) return;
      let list = out.get(k);
      if (!list) out.set(k, (list = []));
      list.push(entry);
    };
    for (const s of doc.sets) {
      if (!Array.isArray(s?.pings) || !Array.isArray(s?.items)) continue;
      const itemsByRef = new Map();
      for (const it of s.items) {
        if (it?.kind === "agent" && it.ref) itemsByRef.set(String(it.ref), it);
      }
      for (const p of s.pings) {
        const deliveredMs = timeOf(p?.deliveredAt);
        if (!Number.isFinite(deliveredMs)) continue;
        const refSet = new Set(Array.isArray(p.finalRefs) ? p.finalRefs.map(String) : []);
        for (const ref of refSet) {
          const it = itemsByRef.get(ref);
          const doneMs = timeOf(it?.doneAt);
          const finalText = typeof it?.final === "string" && it.final.trim() ? it.final.trim() : undefined;
          record(ref, { at: Number.isFinite(doneMs) ? doneMs : deliveredMs, ...(finalText ? { final: finalText } : {}) });
        }
        if (p.key === "done") {
          for (const [ref, it] of itemsByRef) {
            if (it.state !== "fail" || refSet.has(ref)) continue;
            const doneMs = timeOf(it.doneAt);
            if (!Number.isFinite(doneMs)) continue;
            record(ref, { at: doneMs });
          }
        }
      }
    }
    return out;
  } catch {
    return null;
  }
}

const iso = (ms) => new Date(ms).toISOString();
const timeOf = (v) => (typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN);

/** idea-1644 cutover: per field, the record with the later startedAt (the primary dir on a tie or when neither has a time). */
export function newerSuite(primary, legacy) {
  const pick = (a, b) => {
    if (!b) return a ?? null;
    if (!a) return b;
    const ta = timeOf(a.startedAt);
    const tb = timeOf(b.startedAt);
    return Number.isFinite(tb) && !(ta >= tb) ? b : a;
  };
  return {
    result: pick(primary.result, legacy.result),
    lock: pick(primary.lock, legacy.lock),
    ...(primary.queue !== undefined ? { queue: primary.queue } : {}),
  };
}
const oneLine = (s, cap = REPORT_CAP) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > cap ? `${t.slice(0, cap - 1)}…` : t;
};
const isOpen = (set) => !set.firedAt && !set.cancelledAt;
const pingKeyOf = (set, ping) => `${set.id}#${ping.key}`;
const refsOf = (entry) =>
  [...new Set([entry?.agent, ...(Array.isArray(entry?.refs) ? entry.refs : [])].map((x) => String(x ?? "").trim()).filter(Boolean))];

function emptyDoc() {
  return { version: 1, sets: [] };
}

/** Missing file = empty registry. A corrupt one throws, so it is never overwritten. */
function readDoc(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return emptyDoc();
    throw e;
  }
  const doc = JSON.parse(raw.replace(/^﻿/, ""));
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.sets)) throw new Error(`${file}: not a watch registry`);
  return doc;
}

/** The locked body shared by mutateDoc / mutateDocAsync: read, fn, and an atomic write only when fn changed the doc. */
const docMutation = (file, fn, now = Date.now(), log = null) => (lock) => {
  const doc = readDoc(file);
  const before = JSON.stringify(doc);
  const out = fn(doc);
  const pruned = prune(doc, now); // idea-575: opportunistic, inside the lock we already hold
  if (JSON.stringify(doc) !== before) {
    lock.assertOwned(); // a reaped (stale) holder must not commit over a newer writer's file (idea-114 L4)
    writeFileAtomic(file, JSON.stringify(doc, null, 2) + "\n");
    // idea-596: the metric line is per-call (no module-level logger shared across engines) and only after the write succeeded.
    if (pruned) { try { log?.(`watch registry pruned ${pruned} closed set(s), ${doc.sets.length} kept`); } catch {} }
  }
  return out;
};

/** Locked read-modify-write, sync (blocks while waiting): CLI / tests. Returns fn's value. */
function mutateDoc(file, fn, now, log) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLockSync(file, docMutation(file, fn, now, log));
}

/** mutateDoc for the server process: waits for the lock without blocking the event loop (idea-227). Resolves to fn's value. */
function mutateDocAsync(file, fn, now, log) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withFileLock(file, docMutation(file, fn, now, log));
}

/** Open sets are never prunable (no firedAt / cancelledAt); a fired set with an unattempted ping is kept until delivered. */
const keepSet = (s, now) => {
  const closedAt = timeOf(s.firedAt ?? s.cancelledAt);
  if (!Number.isFinite(closedAt) || now - closedAt < PRUNE_AFTER_MS) return true;
  return (s.pings ?? []).some((p) => !p.attemptedAt) && !s.cancelledAt;
};

/** Drop closed sets past retention. Returns the pruned count (docMutation logs it once the write lands). */
function prune(doc, now) {
  const kept = doc.sets.filter((s) => keepSet(s, now));
  const n = doc.sets.length - kept.length;
  if (n) doc.sets = kept;
  return n;
}

function normalizeItem(raw) {
  const kind = String(raw?.kind ?? "").trim().toLowerCase();
  if (!WATCH_KINDS.includes(kind)) throw new Error(`addWatch: item kind must be one of ${WATCH_KINDS.join("|")} (got ${JSON.stringify(raw?.kind)})`);
  const ref = String(raw?.ref ?? "").trim();
  if (kind === "agent" && !ref) throw new Error("addWatch: an agent item needs a ref (the agent id)");
  return { kind, ref };
}

// ---------------------------------------------------------------------------
// Registry API (W2's `vs watch` verb and MCP `watch` call these; auth is W2's job, W1 trusts its caller)
// ---------------------------------------------------------------------------

const OPEN_REQUEST_STATES = new Set(["queued", "requested", "draining", "ready", "firing"]);
const needsRestartBinding = (items) => Array.isArray(items) && items.some((r) => String(r?.kind ?? "").trim().toLowerCase() === "restart" && !String(r?.ref ?? "").trim());

/**
 * idea-2430 / idea-2437: the open restart request (restart-request.json `current`, not done/aborted) at arm time, as
 * `{id, at}` (`at` = when it was first requested: createdAt). A no-ref restart item binds to it, so only that request's
 * restart (or one started after it was requested) can finish the item. null when none is open or the file is unreadable.
 */
function openRestartRequest(raw) {
  let doc = null;
  try {
    doc = JSON.parse(String(raw).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  let target = doc && typeof doc === "object" ? doc.current : null;
  if (!target || typeof target !== "object" || typeof target.id !== "string" || !OPEN_REQUEST_STATES.has(target.state)) return null;
  // idea-2529: when a restart request is chained on current.next, bind to the latest open/chained successor.
  // "chained" is accepted on the next hop only (doc.current must still be in OPEN_REQUEST_STATES).
  const seen = new Set([target]);
  while (
    target.next &&
    typeof target.next === "object" &&
    !seen.has(target.next) &&
    typeof target.next.id === "string" &&
    (target.next.state === "chained" || OPEN_REQUEST_STATES.has(target.next.state))
  ) {
    seen.add(target.next);
    target = target.next;
  }
  const at = timeOf(target.createdAt) || timeOf(target.requestedAt) || timeOf(target.windowAt);
  return { id: target.id, at: Number.isFinite(at) && at ? iso(at) : null };
}
const restartRequestPath = (home) => path.join(vsHome(home), "restart-request.json");
function readOpenRestartRequest(home) {
  try {
    return openRestartRequest(fs.readFileSync(restartRequestPath(home), "utf8"));
  } catch {
    return null;
  }
}
async function readOpenRestartRequestAsync(home) {
  try {
    return openRestartRequest(await fs.promises.readFile(restartRequestPath(home), "utf8"));
  } catch {
    return null;
  }
}

/** Validate and build a new set (shared by addWatch / addWatchAsync). `openRequest` (idea-2430): the restart request a no-ref restart item binds to. */
function newWatchSet({ owner, team, lane, items, stallMin = DEFAULT_STALL_MIN, escalateMin } = {}, now, openRequest = null) {
  const who = String(owner ?? "").trim();
  if (!who) throw new Error("addWatch: owner is required");
  if (!Array.isArray(items) || !items.length) throw new Error("addWatch: at least one item is required");
  const sm = Number(stallMin ?? DEFAULT_STALL_MIN);
  if (!Number.isFinite(sm) || sm <= 0) throw new Error(`addWatch: stallMin must be a positive number of minutes (got ${JSON.stringify(stallMin)})`);
  const em = escalateMin == null ? undefined : Number(escalateMin);
  if (em !== undefined && (!Number.isFinite(em) || em <= 0)) throw new Error(`addWatch: escalateMin must be a positive number of minutes (got ${JSON.stringify(escalateMin)})`);
  const seen = new Set();
  const at = iso(now);
  const norm = [];
  for (const raw of items) {
    const it = normalizeItem(raw);
    const k = `${it.kind}:${it.ref}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const bind = it.kind === "restart" && !it.ref && openRequest ? { request: openRequest.id, ...(openRequest.at ? { requestAt: openRequest.at } : {}) } : {};
    norm.push({ ...it, ...bind, state: "waiting", phase: "pending", since: at, phaseSince: at });
  }
  return { ...wakeFields(), id: `w-${randomBytes(4).toString("hex")}`, owner: who, team: String(team ?? "").trim(), lane: String(lane ?? "").trim(), createdAt: at, stallMin: sm, ...(em !== undefined ? { escalateMin: em } : {}), items: norm, pings: [] };
}

const pushSet = (set) => (doc) => {
  doc.sets.push(set);
};

/** Register a watch set (sync; CLI / tests). `opts.home` / `opts.now` are for tests. Returns `{id}`. */
export function addWatch(spec, { home, now = Date.now() } = {}) {
  const set = newWatchSet(spec, now, needsRestartBinding(spec?.items) ? readOpenRestartRequest(home) : null);
  mutateDoc(watchesPath({ home }), pushSet(set), now);
  return { id: set.id };
}

/** addWatch for the server process (MCP `watch`): never blocks the event loop on the lock. Resolves to `{id}`. */
export async function addWatchAsync(spec, { home, now = Date.now() } = {}) {
  const set = newWatchSet(spec, now, needsRestartBinding(spec?.items) ? await readOpenRestartRequestAsync(home) : null);
  await mutateDocAsync(watchesPath({ home }), pushSet(set), now);
  return { id: set.id };
}

/** Every registered set (newest last), optionally filtered by owner and/or team. Armed sets only unless `all` (cancelled and fired ones are hidden). Each carries `status`: armed | fired | cancelled. */
export function listWatches({ owner, team, all } = {}, { home } = {}) {
  const doc = readDoc(watchesPath({ home }));
  return doc.sets
    .filter((s) => (!owner || s.owner === owner) && (!team || s.team === team) && (all || isOpen(s)))
    .map((s) => ({ ...structuredClone(s), status: s.cancelledAt ? "cancelled" : s.firedAt ? "fired" : "armed" }));
}

/**
 * Disarm a set. A fired set cannot be cancelled (it already pinged). Returns `{ok, id, error?}`.
 * `opts.allow(set)` is the caller's ownership rule (X1 F6: the MCP/CLI verb passes "owner or same-Squad Overlord"); when it
 * returns false the set is left untouched and `{ok:false, refused:true}` comes back. No predicate = the caller already authorized.
 */
export function cancelWatch(id, callerId, { home, now = Date.now(), allow } = {}) {
  return mutateDoc(watchesPath({ home }), cancelSet(id, callerId, now, allow), now);
}

/** cancelWatch for the server process (MCP `watch`): never blocks the event loop on the lock. */
export function cancelWatchAsync(id, callerId, { home, now = Date.now(), allow } = {}) {
  return mutateDocAsync(watchesPath({ home }), cancelSet(id, callerId, now, allow), now);
}

function cancelSet(id, callerId, now, allow) {
  return (doc) => {
    const set = doc.sets.find((s) => s.id === id);
    if (!set) return { ok: false, id, error: `no watch ${id}` };
    if (typeof allow === "function" && !allow(set)) {
      return { ok: false, id, refused: true, error: `watch ${id} is owned by ${set.owner}: only its owner or the same-Squad Overlord may cancel it` };
    }
    if (set.cancelledAt) return { ok: true, id, already: true };
    // idea-219: a fired set whose ping was not sent yet (queued behind the owner's running turn) can still be disarmed: the
    // ping is dropped. Only a ping already attempted (sent) makes the cancel too late.
    if (set.firedAt && !(set.pings ?? []).some((p) => !p.attemptedAt)) return { ok: false, id, error: `watch ${id} already fired at ${set.firedAt}` };
    set.cancelledAt = iso(now);
    set.cancelledBy = String(callerId ?? "").trim() || "unknown";
    return { ok: true, id };
  };
}

/**
 * idea-418: which sets follow their owner to a successor: armed ones, plus fired ones whose ping is still unsent (queued behind
 * the owner's turn; idea-219 lets the owner still cancel those). Cancelled and fully sent sets are history and stay put.
 */
const reownable = (set) => !set.cancelledAt && (isOpen(set) || (set.pings ?? []).some((p) => !p.attemptedAt));

function reownSets({ from, to, ids, reason } = {}, now) {
  const src = String(from ?? "").trim();
  const dst = String(to ?? "").trim();
  if (!src || !dst) throw new Error("reownWatches: from and to are required");
  const want = Array.isArray(ids) ? new Set(ids.map(String)) : null;
  return (doc) => {
    const reowned = [];
    if (src === dst) return { reowned };
    for (const set of doc.sets) {
      if (set.owner !== src || (want && !want.has(set.id)) || !reownable(set)) continue;
      set.owner = dst;
      // Audit trail: who held it before, when it moved and why (handoff | delivery fallback).
      set.reowned = [...(Array.isArray(set.reowned) ? set.reowned : []), { from: src, at: iso(now), ...(reason ? { reason: oneLine(reason, 80) } : {}) }];
      reowned.push(set.id);
    }
    return { reowned };
  };
}

/**
 * idea-418: move `from`'s live sets (armed, or fired with an unsent ping) to `to` in one locked read-modify-write, so the
 * successor owns (and may cancel) what its retired predecessor armed. `ids` limits it to those sets. Returns `{reowned: ids}`.
 */
export function reownWatches(spec, { home, now = Date.now() } = {}) {
  return mutateDoc(watchesPath({ home }), reownSets(spec, now), now);
}

/** reownWatches for the server process (lead handoff, the delivery fallback): never blocks the event loop on the lock. */
export function reownWatchesAsync(spec, { home, now = Date.now() } = {}) {
  return mutateDocAsync(watchesPath({ home }), reownSets(spec, now), now);
}

/**
 * idea-1101: re-point open watch sets' agent item from a cut/respawned worker (`from`) to its successor (`to`), so
 * watches and their code-read verdicts follow the new agent id automatically. Completed (`done`), fired and cancelled
 * sets are left untouched.
 */
function retargetSets({ from, to, reason } = {}, now) {
  const src = String(from ?? "").trim();
  const dst = String(to ?? "").trim();
  if (!src || !dst) throw new Error("retargetWatches: from and to are required");
  return (doc) => {
    const retargeted = [];
    if (src === dst) return { retargeted };
    for (const set of doc.sets) {
      if (!isOpen(set)) continue;
      let changed = false;
      const hasDst = (set.items ?? []).some((i) => i.kind === "agent" && i.ref === dst);
      for (const item of set.items ?? []) {
        if (item.kind !== "agent" || item.ref !== src || item.state === "done") continue;
        if (hasDst) continue;
        item.ref = dst;
        item.state = "waiting";
        item.phase = "running";
        item.phaseSince = iso(now);
        delete item.reason;
        delete item.report;
        delete item.final;
        delete item.verdictLine;
        delete item.doneAt;
        delete item.stallFiredAt;
        delete item.esc1At;
        delete item.esc2At;
        delete item.nudgeDueAt;
        delete item.nudgeSentAt;
        delete item.finalText;
        delete item.finalChecked;
        delete item.agentRole;
        delete item.chainScope;
        item.retargeted = [...(Array.isArray(item.retargeted) ? item.retargeted : []), { from: src, to: dst, at: iso(now), ...(reason ? { reason: oneLine(reason, 80) } : {}) }];
        changed = true;
      }
      if (changed) retargeted.push(set.id);
    }
    return { retargeted };
  };
}

/** idea-1101: retarget open watch sets watching agent `from` to `to` (sync; CLI/tests). Returns `{retargeted: ids}`. */
export function retargetWatches(spec, { home, now = Date.now() } = {}) {
  return mutateDoc(watchesPath({ home }), retargetSets(spec, now), now);
}

/** retargetWatches for the server process (respawn / mid-run quota resume): never blocks the event loop on the lock. */
export function retargetWatchesAsync(spec, { home, now = Date.now() } = {}) {
  return mutateDocAsync(watchesPath({ home }), retargetSets(spec, now), now);
}

// ---------------------------------------------------------------------------
// State machine (pure given its inputs; exported for tests)
// ---------------------------------------------------------------------------

/**
 * idea-942: the final message of a COMPLETED turn, from timeline entries ({item, turnEnd}). An archived worker may have been
 * cancelled or killed mid-turn (an intermediate assistant message, a trailing tool call) or have crashed (error entry), so
 * for those only text that a turn_done marker closed counts: the last assistant message must be followed by a turnEnd and
 * by no tool call, error or user message.
 */
export function completedTurnText(entries) {
  let text = "";
  let ended = false;
  for (const e of entries ?? []) {
    const t = e?.item?.type;
    if (t === "assistant_message" && String(e.item.text ?? "").trim()) { text = String(e.item.text).trim(); ended = Boolean(e.turnEnd); }
    else if (t === "tool_call" || t === "error" || t === "user_message") { text = ""; ended = false; }
    else if (e?.turnEnd && text) ended = true;
  }
  return ended ? text : "";
}

function isLostAgent(o) {
  return o?.status === "closed" && !o.archived && (o.lost || o.resumable);
}

/**
 * Classify one non-done item. ctx: { now, startedAt, agents: Map<id, obs>, reports: Map<id, [{type, ts, text}]> (counted
 * entries only), suite: {result, lock}, restarts: [{name, rec}], alive(pid) }.
 * Returns { phase, phaseSince?, state: waiting | done | fail | stalled, reason?, report? }.
 */
export function classifyItem(item, set, ctx) {
  const t = ctx.now;
  const created = timeOf(set.createdAt);
  const stallMs = Number(set.stallMin) * 60_000;
  const since = (phase, fallback = t) => (phase === item.phase && Number.isFinite(timeOf(item.phaseSince)) ? timeOf(item.phaseSince) : fallback);

  if (item.kind === "agent") {
    const o = ctx.agents.get(item.ref);
    // Reports count after registration and, when the runner told us, after the agent's latest turn started (a fix round
    // after an older report is not done yet).
    // idea-2860: an archived agent never starts another turn, and its finalText is the reply of its last COMPLETED turn
    // (completedTurnText). That reply, not a digest older than the watch, is the report: a digest cannot be bound to a turn
    // when turnStartedAt is unknown, so one filed before the watch could belong to an earlier turn. Only digests after
    // registration (floor) count; the archived final-message branch below needs no activity timestamp.
    // idea-3453: a prompt the agent has not answered yet (a lead's follow-up to an idle or auto-archived worker, sent just
    // before `vs watch add`) means its cached final message and any digest of it belong to the turn BEFORE that prompt. Only a
    // turn that ended after the last prompt (and after registration, as before) completes the item. No known prompt: as before.
    const promptAt = Number.isFinite(o?.promptAtMs) ? o.promptAtMs : -Infinity;
    const progressAt = Math.max(o?.activeAt ?? -Infinity, o?.progressAtMs ?? -Infinity);
    const pendingInput = promptAt > progressAt;
    const turnFloor = Math.max(o?.turnStartedAt ?? -Infinity, promptAt);
    const floor = Math.max(created, turnFloor);
    const reports = ctx.reports.get(item.ref) ?? [];
    const reps = reports.filter((r) => timeOf(r.ts) >= floor);
    const done = reps.filter((r) => r.type === "done").at(-1);
    const doneAt = done ? timeOf(done.ts) : -Infinity;
    const blocker = reps.filter((r) => r.type === "blocker" && timeOf(r.ts) > doneAt).at(-1);
    if (!o) {
      const ps = since("pending", created);
      return t - ps > stallMs ? { phase: "pending", state: "stalled", reason: "no-events", ...(done ? { report: done.text } : {}) } : { phase: "pending", state: "waiting" };
    }
    // idea-1083: an archived worker is never mid-turn (archiving ends the session), but its last-seen status can be stale
    // "running" (the remove event sets archived without a snapshot, and the runner no longer lists it): that read as busy,
    // skipped the final-message branch and stalled a worker that had already reported. completedTurnText guards a mid-turn archive.
    const busy = !o.archived && (o.status === "running" || o.status === "initializing");
    // idea-352: the worker's final message is forwarded with the completion ping unless the worker filed its own report (no double delivery).
    const selfReported = reps.some((r) => r.type === "done" && r.agent === item.ref);
    const fin = !selfReported && o.finalText ? { final: String(o.finalText) } : {};
    // idea-4252: a fast plan review can finish before the lead arms the watch. Only relax the registration
    // floor when runner evidence identifies the latest turn. Its prompt/start still bounds the report.
    if (o.status === "idle" && !o.archived && !o.bgHeld && !pendingInput && !o.endedEarly) {
      const planFloor = Number.isFinite(turnFloor) && progressAt >= turnFloor ? turnFloor : floor;
      const logged = reports.filter((r) => timeOf(r.ts) >= planFloor)
        .map((r) => ({ report: r, verdict: logPlanVerdict(r, item.ref) }))
        .filter((r) => r.verdict);
      const loggedFail = logged.findLast((r) => r.verdict.verdict === "FAIL");
      const latestPlan = loggedFail ?? logged.at(-1);
      const finalPlan = progressAt >= planFloor ? watchReviewVerdict(o.finalText) : null;
      if (finalPlan?.kind === "plan" && (finalPlan.verdict === "FAIL" || !loggedFail)) {
        return { phase: "idle", state: "done", report: latestPlan?.report.text ?? o.finalText,
          ...(selfReported || latestPlan?.report.agent === item.ref ? { verdictLine: finalPlan.line } : { final: o.finalText }) };
      }
      if (latestPlan && (!finalPlan || finalPlan.kind === "plan") &&
          (latestPlan.verdict.verdict === "FAIL" || !untypedFailLine(o.finalText))) {
        return { phase: "idle", state: "done", report: latestPlan.report.text, verdictLine: latestPlan.verdict.line };
      }
    }
    if (done && !busy && !pendingInput) {
      const attested = done.verdict?.reviewer === item.ref ? done.verdict.line : undefined;
      // A self-report suppresses duplicate delivery, not the final's verdict.
      // Empty means a final was available but had no verdict or FAIL line to display.
      // idea-3381: an untyped FAIL line stays so itemVerdict still reads FAIL.
      const verdictLine = selfReported && o.finalText ? (watchReviewVerdict(o.finalText)?.line ?? untypedFailLine(o.finalText) ?? "") : attested;
      return { phase: o.archived ? "archived" : o.status || "idle", state: "done", report: done.text, ...fin,
        ...(verdictLine !== undefined && { verdictLine }) };
    }
    // idea-631: idle but the runner holds its park on the worker's own background shell (a suite/monitor it ended its turn on):
    // that final text is not a verdict. waiting-bg until the shell ends and the runner wakes it (bg-wake), bounded by the stall clock.
    if (!busy && o.bgHeld && !o.archived && o.status !== "closed" && o.status !== "error") {
      const ps = since("waiting-bg");
      return t - ps > stallMs ? { phase: "waiting-bg", phaseSince: iso(ps), state: "stalled", reason: "bg-held" } : { phase: "waiting-bg", phaseSince: iso(ps), state: "waiting" };
    }
    // Bug A (11-13): a turn that ended with a non-empty final assistant message is a report, in any round (also after a
    // re-prompt). `finalText` is read from the timeline for an idle agent and cleared when a new turn starts.
    if (!busy && !pendingInput && (o.archived || o.status !== "closed") && o.status !== "error" && o.finalText && (o.archived || Math.max(o.activeAt ?? -Infinity, o.progressAtMs ?? -Infinity) >= floor)) return { phase: o.archived ? "archived" : o.status || "idle", state: "done", report: o.finalText, ...fin };
    // idea-3380: the turn ended cancelled or failed with no report (Grok ends a Review turn `cancelled` after a refused tool,
    // rn-ddcbc84a47dc / rn-bab3a43b3985): an early exit with no review output, not a reviewer that forgot its verdict line.
    if (o.endedEarly && !pendingInput) return { phase: o.archived ? "archived" : o.status || "idle", state: "stalled", reason: `ended-early (${o.endedEarly})` };
    // idea-3453: an archived agent with a newer prompt is being revived (the follow-up unarchives it first): wait for that turn,
    // bounded by the stall clock, instead of stalling on (or completing with) the archive's last reply.
    if (o.archived && pendingInput) {
      const ps = since("prompted");
      return t - ps > stallMs ? { phase: "prompted", phaseSince: iso(ps), state: "stalled", reason: "prompt-unanswered" } : { phase: "prompted", phaseSince: iso(ps), state: "waiting" };
    }
    if (o.archived) return { phase: "archived", state: "stalled", reason: "archived" };
    if (o.lossPendingAt !== undefined) {
      const ps = since("recovering", o.lossPendingAt);
      return t - ps > stallMs ? { phase: "closed", state: "stalled", reason: "lost" } : { phase: "recovering", phaseSince: iso(ps), state: "waiting" };
    }
    if (o.status === "closed") return { phase: "closed", state: "stalled", reason: isLostAgent(o) ? "lost" : "exited" };
    if (o.status === "error") return { phase: "error", state: "stalled", reason: "error" };
    if (o.attention) return { phase: o.status || "running", state: "stalled", reason: "blocked (permission)" };
    if (blocker) return { phase: o.status || "running", state: "stalled", reason: "blocked", report: blocker.text };
    if (!busy) {
      const ps = since("idle");
      return t - ps > stallMs ? { phase: "idle", state: "stalled", reason: "idle-no-report" } : { phase: "idle", state: "waiting" };
    }
    const quietSince = Math.max(o.lastEventAt ?? 0, ctx.startedAt ?? 0, since("running"));
    return t - quietSince > stallMs ? { phase: "running", state: "stalled", reason: "silent" } : { phase: "running", state: "waiting" };
  }

  if (item.kind === "suite") {
    // Only a FULL run (no file args; W3's `full: true`, a missing field is not full) that finished or died after registration
    // counts, whenever it started (idea-1402: armed just after the run began). The one record newerSuite picks, whatever its outcome, is
    // judged (idea-3088: last.json's `lastFull` keeps the last full result readable behind a partial record).
    // A partial run is ignored: never done, never green.
    const anyRun = ANY_SUITE.has(item.ref.toLowerCase());
    const mine = (x) => Boolean(x) && (anyRun || String(x.agentId ?? "") === item.ref) && x.full === true;
    const sameRun = (a, b) => a.pid === b.pid && a.startedAt === b.startedAt;
    // The one record newerSuite picked, if it is full, else the full run it carries as `lastFull` (idea-3088). A finished one counts
    // if it finished after arming; a died one if its run started after arming or is the run this item already tracks.
    const last = ctx.suite?.result;
    const full = last?.full === true ? last : last?.lastFull;
    const cand = mine(full) ? full : null;
    // The run this item tracks (item.tracked, stored when a live full lock of ours was seen; survives a queued phase and a restart).
    const isTracked = (x) => Boolean(item.tracked) && sameRun(item.tracked, x);
    const counts = cand && (cand.died === true ? timeOf(cand.startedAt) >= created || isTracked(cand) : timeOf(cand.finishedAt) >= created);
    // A saved verdict is replaced only by a run that started strictly later, except a legacy-sourced died verdict (or a
    // pre-upgrade died verdict missing run.source) may be superseded by a finished primary record of the same run
    // (idea-4055 / idea-4519: mixed primary/legacy snapshot during mirror reap; pre-upgrade items lack run.source).
    const isPass = cand?.died !== true && cand?.fail === 0;
    const supersedesLegacyDied =
      Boolean(item.run) &&
      item.state === "stalled" &&
      item.reason === "died" &&
      Boolean(cand) &&
      cand.died !== true &&
      sameRun(item.run, cand) &&
      (item.run.source === "legacy"
        ? ctx.suite?.resultSource !== "legacy"
        : item.run.source === undefined && ctx.suite?.resultSource === "primary" && isPass);
    const replaces = !item.run || timeOf(cand?.startedAt) > timeOf(item.run.startedAt) || supersedesLegacyDied;
    const rec = counts && replaces ? cand : null;
    // A live lock of ours counts if it started after registration or its holder is still alive (armed mid-run), unless that run
    // already published its record.
    const lock = ctx.suite?.lock;
    const liveLock = mine(lock) && !(cand && sameRun(cand, lock)) && (timeOf(lock.startedAt) >= created || isTracked(lock) || ctx.alive(Number(lock.pid))) ? lock : null;
    if (rec) {
      const source = rec.died && (ctx.suite?.resultSource === "legacy" || ctx.suite?.resultSource === "primary")
        ? ctx.suite.resultSource
        : undefined;
      const run = { agentId: rec.agentId ?? null, pid: rec.pid ?? null, startedAt: rec.startedAt, ...(source ? { source } : {}) };
      if (rec.died) return { phase: "died", state: "stalled", reason: "died", run, report: `suite holder pid ${rec.pid ?? "?"} died with no result` };
      const fail = Number(rec.fail) || 0;
      const files = Array.isArray(rec.failingFiles) && rec.failingFiles.length ? `; failing: ${rec.failingFiles.join(", ")}` : "";
      const summary = `${rec.pass ?? "?"}/${rec.tests ?? "?"} pass, ${fail} fail${files}`;
      return fail > 0 ? { phase: "finished", state: "fail", run, report: `FAIL ${summary}` } : { phase: "finished", state: "done", run, report: `PASS ${summary}` };
    }
    // A full run's verdict already seen stays put when a later partial run overwrites the record (only a new full run replaces it).
    if (item.run) return { phase: item.phase, state: item.state, ...(item.reason ? { reason: item.reason } : {}), report: item.report };
    if (liveLock) {
      const lock = liveLock;
      const tracked = { pid: lock.pid, startedAt: lock.startedAt };
      if (!ctx.alive(Number(lock.pid))) return { phase: "running", tracked, state: "stalled", reason: "holder-dead", report: `suite holder pid ${lock.pid} is gone and wrote no result` };
      const lockAt = timeOf(lock.startedAt);
      return { phase: "running", phaseSince: Number.isFinite(lockAt) ? iso(lockAt) : undefined, tracked, state: "waiting" };
    }
    // idea-4325: a live FIFO ticket waiting behind an active suite holder is distinct from a missing dispatch,
    // bounded by stallMs at the current position and 2 * stallMs from enqueue time so a live-but-stuck queue still pings.
    // Only explicit `full: true` tickets count (pre-change tickets omit `full` for both full and targeted runs).
    const activeHolder = Boolean(lock && Number.isInteger(Number(lock.pid)) && Number(lock.pid) > 0 && ctx.alive(Number(lock.pid)));
    if (activeHolder) {
      const liveQueue = (Array.isArray(ctx.suite?.queue) ? ctx.suite.queue : []).filter(
        (e) => e && Number.isInteger(Number(e.pid)) && Number(e.pid) > 0 && ctx.alive(Number(e.pid)),
      );
      const qIdx = liveQueue.findIndex((e) => (anyRun || String(e.agentId ?? "") === item.ref) && e.full === true);
      if (qIdx >= 0) {
        const phase = `queued (position ${qIdx + 1})`;
        const ps = since(phase);
        const enqAt = timeOf(liveQueue[qIdx].at);
        const enq = Number.isFinite(enqAt) && enqAt <= t ? enqAt : ps;
        return t - ps > stallMs || t - enq > 2 * stallMs
          ? { phase, phaseSince: iso(ps), state: "stalled", reason: "queue-stalled" }
          : { phase, phaseSince: iso(ps), state: "waiting" };
      }
    }
    const ps = since("queued");
    return t - ps > stallMs ? { phase: "queued", state: "stalled", reason: "not-started" } : { phase: "queued", state: "waiting" };
  }

  // restart
  const ref = item.ref;
  const bound = !ref && typeof item.request === "string" && item.request ? item.request : "";
  const cands = bound
    ? boundRestartCands(item, created, ctx)
    : (ctx.restarts ?? []).filter(({ name, rec }) =>
        ref ? name === ref || name === `restart-${ref}.json` || name.includes(ref) : !rec.dryRun && timeOf(rec.finishedAt ?? rec.startedAt) >= created,
      );
  const boundReq = bound ? (ctx.restartRequests ?? []).find((r) => r?.id === bound) : null;
  const lastCand = cands.at(-1);
  const last = lastCand?.rec;
  if (last) {
    const stale = notUpdatedFor(last, ctx.restartRequests);
    // H1c: the restart request that owns this record (restart-request.mjs records it as result.file, or it is firing and
    // this record is the one its matcher takes). No-ref items only: a ref names its record and reads it as recorded.
    const owner = ref ? null : recordOwner(lastCand, ctx.restartRequests);
    // H1 L2: after the bound request aborted, a later record is a replacement restart: named by the request that owns it
    // (if any) and never by the aborted one alone.
    const replaced = boundReq?.state === "aborted" && owner?.id !== bound;
    // idea-2430: a bound item names its request and when the restart finished, so a ping delivered late (the owner was
    // busy) or from an older set can be told apart from the restart just requested.
    const fin = timeOf(last.finishedAt ?? last.startedAt);
    const tag = replaced ? `${owner ? `${owner.id}, ` : ""}after ${bound} aborted` : bound;
    const which = bound ? ` (${tag}${Number.isFinite(fin) ? `, finished ${iso(fin).slice(11, 19)}Z` : ""})` : "";
    if (last.ok === true && owner?.state === "firing") {
      // H1c H1(b): an ok:true record is not a landed restart until its request checked the runtime build-stamp against the tip
      // (restart-request.mjs marks it done, or aborts it on a mismatch, on its next tick). Wait for that verdict; a request
      // loop that never confirms stalls on the usual clock.
      const ps = since("verifying");
      return t - ps > stallMs
        ? { phase: "verifying", phaseSince: iso(ps), state: "stalled", reason: "unconfirmed", report: `restart finished; request ${owner.id} has not confirmed it (build-stamp check)${which}${stale}` }
        : { phase: "verifying", phaseSince: iso(ps), state: "waiting" };
    }
    // H1 M1 / H1c M1: a record read through the request that owns it (the bound one or a replacement): restart-request.mjs
    // aborts a request whose restart recorded ok:true when the runtime build-stamp is not the tip (result.ok false). That
    // restart did not land the tip: never `restart ok`. The item stays open (stalled): a later restart still finishes it.
    if (last.ok === true && owner?.state === "aborted") {
      const why = typeof owner.abortReason === "string" && owner.abortReason ? `: ${oneLine(owner.abortReason).slice(0, 200)}` : "";
      return { phase: "aborted", state: "stalled", reason: "request-aborted", report: `restart request ${owner.id} aborted${why}${which}${stale}` };
    }
    if (last.ok === true) {
      const cut = Array.isArray(last.cutAgents) ? last.cutAgents.length : 0;
      const resumed = Array.isArray(last.resumedAgents) ? last.resumedAgents.length : 0;
      // idea-3752: last.newHash is runner/server.mjs hashRunnerFiles() (SHA-256 of the runner's static import closure), NOT a git commit.
      // Label it explicitly as "runner hash" and show the verified live build commit when known.
      const commitRaw = (typeof owner?.sync?.commit === "string" && owner.sync.commit)
        || (owner?.state === "done" && /^[0-9a-f]{7,40}$/i.test(String(owner?.tip ?? "")) ? String(owner.tip) : "")
        || "";
      const commitPart = commitRaw ? `, commit ${commitRaw.slice(0, 9)}` : "";
      const hashPart = last.newHash ? `, runner hash ${String(last.newHash).slice(0, 12)}` : "";
      return { phase: "finished", state: "done", report: `restart ok: cut ${cut}, resumed ${resumed}${commitPart}${hashPart}${which}${stale}` };
    }
    const errs = (Array.isArray(last.errors) ? last.errors : []).map((e) => (typeof e === "string" ? e : e?.message ?? e?.step ?? JSON.stringify(e)));
    return { phase: "finished", state: "stalled", reason: "restart-failed", report: `restart failed${errs.length ? `: ${errs.join("; ")}` : ""}${which}${stale}` };
  }
  // idea-2430: the bound request was aborted before it restarted anything: say so now instead of waiting out the stall
  // clock. The item stays open: a later restart (a new request, started after the bound one was requested) still finishes it.
  if (boundReq?.state === "aborted") {
    const why = typeof boundReq.abortReason === "string" && boundReq.abortReason ? `: ${oneLine(boundReq.abortReason).slice(0, 200)}` : "";
    return { phase: "aborted", state: "stalled", reason: "request-aborted", report: `restart request ${bound} aborted${why}` };
  }
  // idea-996: a restart request queued for a future window cannot have restarted yet: the stall clock starts at the
  // window (and, once the window opened and the drain runs, at its deadline), not when the watch was armed.
  // A bound item (idea-2430) follows its own request.
  const ps = Math.max(since("waiting", created), restartClockStart(ref || bound, ctx.restartRequests));
  return t - ps > stallMs ? { phase: "waiting", state: "stalled", reason: "no-result" } : { phase: "waiting", state: "waiting" };
}

/** Same slack restart-request.mjs uses to match a fired request's restart record (RESULT_SLACK_MS). */
const REQUEST_RESULT_SLACK_MS = 60_000;

/** Basename of the restart record a restart request recorded as its result (restart-request.mjs `req.result.file`), or "". */
function resultFileOf(req) {
  const file = req?.result?.file;
  return typeof file === "string" && file ? path.basename(file) : "";
}

/**
 * H1c: the restart request that owns restart record `cand` ({name, rec}): the one that recorded it as its result file, else
 * a firing request (no result yet) whose matcher would take it: started no earlier than max(createdAt, firedAt - slack),
 * the floor restart-request.mjs stepRequest uses. null for a restart no request fired (a direct `vs restart`).
 */
function recordOwner(cand, requests) {
  if (!cand || !Array.isArray(requests)) return null;
  const reqId = typeof cand.rec?.requestId === "string" && cand.rec.requestId ? cand.rec.requestId : "";
  if (reqId) return requests.find((r) => r?.id === reqId) ?? null;
  const byFile = requests.find((r) => r && resultFileOf(r) === cand.name);
  if (byFile) return byFile;
  const started = timeOf(cand.rec?.startedAt);
  if (!Number.isFinite(started)) return null;
  return requests.find((r) => {
    if (r?.state !== "firing" || resultFileOf(r)) return false;
    const fired = timeOf(r.firedAt);
    return Number.isFinite(fired) && started >= Math.max(timeOf(r.createdAt) || 0, fired - REQUEST_RESULT_SLACK_MS);
  }) ?? null;
}

/**
 * idea-2430 / idea-2437: restart records that can finish a no-ref restart item bound at arm time to request `item.request`.
 * restart-request.mjs never re-queues an aborted request (abort() is terminal, TERMINAL = done|aborted): a replacement
 * restart comes from a new request or a direct `vs restart`.
 * - The request is done and recorded its result file: exactly that record.
 * - Aborted after firing with a result file (deferred, failed, build-stamp mismatch): its record or any later restart,
 *   the latest wins. classifyItem reads a record through the request that owns it (recordOwner: this one or a
 *   replacement): a failed record is restart-failed, an ok:true record of an aborted request (build-stamp mismatch, H1)
 *   is request-aborted, an ok:true record of a still-firing request waits (verifying) for its build-stamp check (H1c),
 *   never `restart ok` early. A stall stays open: a later good restart (the replacement) ends the watch.
 * - The request fired, no result file yet: records started no earlier than its firedAt minus restart-request.mjs's slack,
 *   and never before the request existed (H1 M2: a direct restart that started just before the request was created is
 *   not its restart). The arm-time floor does not apply: a restart that finished between arming and the server marking
 *   the request done is still ours.
 * - Not fired yet (also aborted before firing), or the request is gone from the file (history pruned, mid-write): records
 *   started after it was requested AND finished after the watch was armed (the old rule plus the request floor). A record
 *   of the previous request (started before this one was requested) never matches.
 */
function boundRestartCands(item, created, ctx) {
  const recs = (ctx.restarts ?? []).filter(({ rec }) => rec && !rec.dryRun);
  const req = (ctx.restartRequests ?? []).find((r) => r?.id === item.request) ?? null;
  const reqAt = Math.max(timeOf(item.requestAt) || 0, timeOf(req?.createdAt) || 0);
  const fired = timeOf(req?.firedAt);
  const hasReqId = (rec) => typeof rec?.requestId === "string" && rec.requestId !== "";
  const matchesReqId = (rec) => hasReqId(rec) && rec.requestId === item.request;
  if (Number.isFinite(fired)) {
    const file = resultFileOf(req);
    const own = recs.find(({ name, rec }) => matchesReqId(rec) || (file && name === file)) ?? null;
    if (own && req.state === "done") return [own];
    const floor = own ? timeOf(own.rec.startedAt) : Math.max(reqAt, fired - REQUEST_RESULT_SLACK_MS);
    const allowOtherReq = req?.state === "aborted";
    const after = recs.filter(({ rec }) => {
      if (matchesReqId(rec)) return true;
      if (hasReqId(rec) && !allowOtherReq) return false;
      return timeOf(rec.startedAt) >= floor;
    });
    return own && !after.includes(own) ? [own, ...after] : after;
  }
  const allowOtherReq = req?.state === "aborted" || !req;
  return recs.filter(({ rec }) => {
    if (matchesReqId(rec)) return true;
    if (hasReqId(rec) && !allowOtherReq) return false;
    return timeOf(rec.startedAt) >= reqAt && timeOf(rec.finishedAt ?? rec.startedAt) >= created;
  });
}

/** idea-996: earliest moment an open restart request (the ref's id, else any open one) could have produced a restart record; 0 when none. */
function restartClockStart(ref, requests) {
  if (!Array.isArray(requests)) return 0;
  let start = 0;
  for (const r of requests) {
    if (!r || typeof r !== "object" || r.state === "done" || r.state === "aborted") continue;
    if (ref && !(r.id === ref || r.id === `rr-${ref}`)) continue;
    // queued: the window; opened (requested/draining/ready/firing, also an --urgent promotion that left a future windowAt): the deadline.
    const at = r.state === "queued" ? timeOf(r.windowAt) || 0 : timeOf(r.deadline) || timeOf(r.windowAt) || 0;
    start = Math.max(start, at);
  }
  return start;
}

/**
 * idea-398 fix round (11-20 02:54): the restart request (restart-request.json, current + history) that fired this
 * restart: the latest one fired no later than a minute after the restart started and at most 3h before it (the
 * request's own firing timeout). Its sync was skipped -> "; <runtime NOT updated note>"; else (synced, no sync, none) "".
 */
const NOT_UPDATED_WINDOW_MS = 3 * 3600_000;
function notUpdatedFor(rec, requests) {
  const started = timeOf(rec?.startedAt);
  if (!started || !Array.isArray(requests)) return "";
  const last = requests
    .filter((r) => timeOf(r?.firedAt) && started >= timeOf(r.firedAt) - 60_000 && started - timeOf(r.firedAt) <= NOT_UPDATED_WINDOW_MS)
    .sort((a, b) => timeOf(b.firedAt) - timeOf(a.firedAt))[0];
  return last?.sync?.ok === false && typeof last.sync.note === "string" && last.sync.note ? `; ${last.sync.note}` : "";
}

function itemLabel(item) {
  if (item.kind === "agent") return `agent ${item.ref}`;
  if (item.kind === "suite") {
    const bound = ANY_SUITE.has(item.ref.toLowerCase()) ? "" : item.ref;
    if (!item.run) return bound ? `suite (${bound})` : "suite";
    const agent = oneLine(item.run.agentId) || bound || "unknown agent";
    return `suite (${agent}, pid ${oneLine(item.run.pid) || "?"})`;
  }
  return item.ref ? `restart ${item.ref}` : "restart";
}

// Restore a closing ** / __ when stampReviewer placed ` reviewer=<profile>` inside it
// (e.g. `**PASS 0/2/0 abc1234 reviewer=Review** — ok` -> `**PASS 0/2/0 abc1234**`).
const STAMP_IN_BOLD_RE = /^([ \t]*(?:(?:[-*+]|\d{1,3}[.)]|#{1,6})[ \t]+)?(?:[Vv][Ee][Rr][Dd][Ii][Cc][Tt][ \t]*:[ \t]*)?(\*\*|__)(?:(?!\2)[^\r\n])+)[ \t]+reviewer=(?:(?!\2)[^\r\n\u2014:])+\2(?=[ \t]*(?:[\u2014:]|$))/;

const TARGET_SCOPED_PREFIX_RE = /^(\s*)TARGET-SCOPED\b[^:\n]*:\s*/gm;

function stripDigestStamp(report) {
  return stripUnverifiedPrefix(report)
    .replace(TARGET_SCOPED_PREFIX_RE, "$1")
    .split(/\r?\n/)
    .map((line) => {
      const m = STAMP_IN_BOLD_RE.exec(line);
      if (m) return `${m[1]}${m[2]}`;
      return line.replace(/[ \t]+reviewer=.*/, "");
    })
    .join("\n");
}

function watchReviewVerdict(text) {
  const verdict = reviewVerdict(text);
  if (verdict) return verdict;

  // idea-3853: with a typed PASS at the top or bottom, skip plain FAIL prose in the body for the watch display.
  // The shared parser still checks verdict-shaped FAIL lines, conflicting verdicts, and unfinished turns.
  const lines = String(text ?? "").trim().split(/\r?\n/);
  const last = lines.length - 1;
  if (last < 2 || ![lines[0], lines[last]].some((line) => reviewVerdict(line)?.verdict === "PASS")) return null;
  const verdictLines = lines.filter((line, index) => {
    if (index === 0 || index === last || !/^[ \t]*FAIL[ \t]+[A-Za-z]/i.test(line)) return true;
    // With a colonless VERDICT prefix, the parser recognizes only verdict-shaped FAIL tails.
    return untypedFailLine(`VERDICT ${line.trimStart()}`) !== null;
  });
  return reviewVerdict(verdictLines.join("\n"));
}

function logPlanVerdict(entry, ref) {
  if (entry.type !== "done") return null;
  const attested = entryVerdict(entry);
  const source = attested ? (attested.reviewer === ref ? attested.line : "") : stripDigestStamp(entry.text);
  const verdict = watchReviewVerdict(source);
  return verdict?.kind === "plan" ? verdict : null;
}

const UNVERIFIED_CHAIN_REPORT_RE = /^\s*UNVERIFIED\s*\(\s*(?:unverified reviewer chain\b|worker report unreadable\b)[^:\n]*\)\s*:/i;
const TARGET_SCOPED_REPORT_RE = /^\s*TARGET-SCOPED\b[^:\n]*:/i;

/**
 * The agent's own final is authoritative, even when unparseable. An attested
 * verdict takes priority over the digest's summary if the timeline is missing.
 */
export function itemVerdict(item) {
  if (item?.kind !== "agent") return null;
  const reportText = String(item.report ?? "");
  const targetScoped = TARGET_SCOPED_REPORT_RE.test(reportText) || item.chainScope === "target-scoped";
  const unverifiedChain = UNVERIFIED_CHAIN_REPORT_RE.test(reportText) || item.chainScope === "incomplete" || item.chainScope === "ambiguous";
  // An orphan-sweep report ("UNVERIFIED (digest failed): FAIL 1/0/3 <sha>") still carries the final's verdict line.
  const source = item.final ?? item.verdictLine ?? stripDigestStamp(item.report);
  const v = watchReviewVerdict(source);
  if (!v) {
    // idea-3381: a FAIL the gate cannot type (rn-b7f53029fa4f `VERDICT: FAIL 4/3/0`, no target) is still a FAIL, never NO VERDICT
    // and never a PASS. It shows the reviewer's own line; the merge gate (vs verdict) still refuses it as untyped.
    // Known implementers keep `done (impl)`: their FAIL words are reports, not review verdicts.
    if (isImplItem(item)) return null;
    // The agent's own final (or extracted verdictLine, even when empty) is authoritative: never fall back to a
    // digest-synthesized `FAIL:` in item.report when we already read the final and found no FAIL line.
    const fail = untypedFailLine(source) ?? (item.final == null && item.verdictLine == null ? untypedFailLine(item.report) : null);
    return fail ? `FAIL (untyped) ${oneLine(fail, 120)}` : null;
  }
  if (v.verdict === "PASS" && (unverifiedChain || targetScoped)) return null;
  const prefix = v.kind === "plan" ? "plan:" : v.base ? v.base + ".." : "";
  return `${v.verdict} ${v.high}/${v.medium}/${v.low} ${prefix}${v.sha}`;
}

/** The verdict tag a finished agent item shows: its verdict line, `done (impl)` for known non-reviewers, BLOCKED (NO VERDICT) for offline/STEP-0 stops, or NO VERDICT (fail safe). */
const NO_VERDICT = "NO VERDICT";
const BLOCKED_NO_VERDICT = "BLOCKED (NO VERDICT)";
const IMPL_DONE = "done (impl)";
const REVIEW_ROLE_KEYS = new Set(["review", "reviewer", "ux-review", "pre-check", "precheck", "digest"]);
const IMPL_ROLE_KEYS = new Set(["implement", "implementer", "planner", "work-order", "art-director", "art-painter", "lead", "brainstorm", "buddy", "overlord"]);
const REVIEW_PROFILE_RE = /^(?:review|reviewer|ux-review|ux-reviewer|pre-check|precheck|check|audit|scout)(?:-|$)/;
const IMPL_PROFILE_RE = /^(?:implement|implementer|planner|spec|work-order|mechanical|senior-reasoning|art-director|art-painter|art|lead|brainstorm|buddy|worker|coder)(?:-|$)/;

/**
 * idea-1126: classify an agent's verdict expectation from its labels/profile/title.
 * - "review": Reviewer or Pre-check (expects a verdict line; missing verdict stays NO VERDICT).
 * - "impl": known non-reviewer role (implement, planner, work-order, art, etc.; shows `done (impl)` instead of NO VERDICT).
 * - null: role unknown (fail safe: stays NO VERDICT).
 */
export function agentVerdictRole(agent) {
  if (!agent || typeof agent !== "object") return null;
  const labels = agent.labels && typeof agent.labels === "object" ? agent.labels : {};
  const role = String(labels.role ?? agent.role ?? "").trim().toLowerCase();
  const profile = String(labels.profile ?? agent.profile ?? "").trim();
  const title = String(agent.title ?? "").trim();
  // Any review signal wins over an impl signal (fail safe: a reviewer under an Implement profile keeps NO VERDICT).
  if (REVIEW_ROLE_KEYS.has(role)) return "review";
  let profileRole = null;
  if (profile) {
    const legacy = legacyProfileRole(profile);
    if (legacy) profileRole = REVIEW_ROLE_KEYS.has(legacy.role) ? "review" : IMPL_ROLE_KEYS.has(legacy.role) ? "impl" : null;
    else {
      const norm = profile.toLowerCase().replace(/[\s_]+/g, "-");
      profileRole = REVIEW_PROFILE_RE.test(norm) ? "review" : IMPL_PROFILE_RE.test(norm) ? "impl" : null;
    }
  }
  if (profileRole === "review") return "review";
  if (title && (isReviewerAgent({ labels, profile, title }) || /^pre-check\b/i.test(title) || /\b(?:re-?review|pre-check|audit)\b/i.test(title) || /\breview\b/i.test(title) && !/\breview\s+fix/i.test(title))) return "review";
  if (IMPL_ROLE_KEYS.has(role) || profileRole === "impl") return "impl";
  return null;
}

const isImplItem = (item) => item?.kind === "agent" && (item.agentRole ? item.agentRole === "impl" : agentVerdictRole(item) === "impl");
const isBlockedEnvItem = (item) => {
  if (item?.kind !== "agent" || isImplItem(item)) return false;
  const source = item.final ?? item.verdictLine ?? stripDigestStamp(item.report);
  return Boolean(reviewEnvStopReason(source) ?? (item.final == null && item.verdictLine == null ? reviewEnvStopReason(item.report) : null));
};
const verdictTag = (item) => itemVerdict(item) ?? (isImplItem(item) ? IMPL_DONE : isBlockedEnvItem(item) ? BLOCKED_NO_VERDICT : NO_VERDICT);
const finishedAgent = (i) => i.kind === "agent" && (i.state === "done" || i.state === "fail");

/** idea-883 / idea-1126: "2 FAIL, 1 PASS, 3 NO VERDICT" over finished verdict-bearing agent items (FAIL first), "" when none. */
function verdictTally(set) {
  const n = { FAIL: 0, PASS: 0, BLOCKED: 0, [NO_VERDICT]: 0 };
  for (const i of set.items) {
    if (!finishedAgent(i)) continue;
    const v = itemVerdict(i);
    if (v) n[v.split(" ")[0]]++;
    else if (!isImplItem(i)) n[isBlockedEnvItem(i) ? "BLOCKED" : NO_VERDICT]++;
  }
  return Object.entries(n).filter(([, c]) => c).map(([k, c]) => `${c} ${k}`).join(", ");
}

/**
 * idea-883: the code-built verdict block for a set's finished agent items. A W4 merge digest and the truncated fallback lead
 * with it, so a verdict never depends on an LLM summary or on where truncation cut a report. "" when no agent item finished.
 */
export function verdictBlock(set) {
  const items = (set?.items ?? []).filter(finishedAgent);
  if (!items.length) return "";
  return [
    "Verdicts (read in code from each agent's own `PASS|FAIL H/M/L <hash>` line; a FAIL anywhere wins; merge gate: vs verdict):",
    ...items.map((i) => `- agent ${i.ref}: ${verdictTag(i)}`),
  ].join("\n");
}

/**
 * idea-883: an LLM merge digest may not state verdicts; any verdict word it wrote is masked (the code block above is the source).
 * All-caps and Title-case (`PASS`, `Pass`, `Passed`, `FAILS`, `Failed`, `No verdict`) are masked; all-lowercase is kept, since
 * that is how test counts read (`3/3 pass`, `65 passed, 0 failed`).
 */
export function maskVerdictWords(text) {
  return String(text ?? "").replace(
    /\b(?:PASS(?:ED|ES)?|FAIL(?:ED|S|URE)?|NO[- ]VERDICT|Pass(?:ed|es)?|Fail(?:ed|s|ure)?|No[- ][Vv]erdict)\b/g,
    "[verdict↑]",
  );
}

function itemLine(item) {
  // idea-883 / idea-1126: a finished agent item leads with its code-read verdict (or NO VERDICT for reviewers/unknowns), so the
  // 400-char cap can never cut a trailing FAIL off; known non-reviewer roles without a verdict show `done (impl)` instead of NO VERDICT.
  const v = finishedAgent(item) ? itemVerdict(item) : null;
  let body = item.report ? oneLine(item.report) : "";
  // idea-3585: when the watch falls back to a raw multi-message review turn (before a digest entry lands), start the snippet
  // at the verdict line instead of quoting mid-turn narration before it.
  if (v && item.final && item.report === item.final) {
    const line = watchReviewVerdict(item.final)?.line;
    const at = line ? item.report.indexOf(line) : -1;
    if (at > 0) body = oneLine(item.report.slice(at));
  }
  const impl = finishedAgent(item) && !v && isImplItem(item);
  const blockedEnv = finishedAgent(item) && !v && !impl && isBlockedEnvItem(item);
  const tag = finishedAgent(item) ? (v ?? (impl ? "" : blockedEnv ? BLOCKED_NO_VERDICT : NO_VERDICT)) : "";
  const lead = tag && !body.startsWith(tag) ? `${tag}${body ? " — " : ""}` : "";
  const rep = lead || body ? ` — ${lead}${body}` : "";
  if (item.state === "done") return `- ${itemLabel(item)}: ${impl ? IMPL_DONE : "done"}${rep}`;
  if (item.state === "fail") return `- ${itemLabel(item)}: FAIL${rep}`;
  if (item.state === "stalled") return `- ${itemLabel(item)}: STALLED (${item.reason})${rep}`;
  return `- ${itemLabel(item)}: ${item.phase || "waiting"}`;
}

/**
 * idea-352: the watched workers' final messages (those not already carried whole as the item's report), capped.
 * idea-450: returns BOTH the detail text and the refs whose FULL final is actually delivered, so the plugin can mark
 * exactly those forwarded (short finals ride the item line, overflow workers past FINAL_TOTAL_CAP are dropped, so neither
 * is a "full final in the detail" — only the refs here are). `skipRefs` drops a worker whose final was already delivered
 * to this recipient (two-way coordination).
 */
function finalsDetail(set, skipRefs) {
  const skip = new Set((skipRefs ?? []).map(String));
  let left = FINAL_TOTAL_CAP;
  const out = [];
  const refs = [];
  for (const i of set.items) {
    if (i.kind !== "agent" || i.state !== "done" || !i.final) continue;
    const t = String(i.final).trim();
    if (!t) continue;
    // Short final: the item line already carries the whole text, so it is delivered there (no detail block), but still counts as forwarded.
    if (t === String(i.report ?? "").trim() && oneLine(t, Infinity).length <= REPORT_CAP) {
      refs.push(i.ref);
      continue;
    }
    if (left <= 0 || skip.has(String(i.ref))) continue; // overflow (or already delivered): the full final is not in the detail
    const cap = Math.min(FINAL_CAP, left);
    const body = t.length > cap ? `${t.slice(0, cap - 1)}… (truncated; \`vs status ${i.ref}\` for the rest)` : t;
    left -= body.length;
    out.push(`Final message of ${i.ref} (auto-forwarded report):\n${body}`);
    refs.push(i.ref);
  }
  return { text: out.join("\n\n"), refs };
}

/** idea-352/idea-450: the finals detail + the refs whose full final is delivered (for the plugin's delivery mark). */
export function finalsBlock(set) {
  return finalsDetail(set, []);
}

/** idea-450: the finals detail with `skipRefs` omitted (already delivered to this recipient). */
export function finalsTextFor(set, skipRefs) {
  return finalsDetail(set, skipRefs).text;
}

function completionText(set) {
  const n = (st) => set.items.filter((i) => i.state === st).length;
  const [d, f, s] = [n("done"), n("fail"), n("stalled")];
  const head =
    f || s
      ? `Watch ${set.id} finished: ${d} done${f ? `, ${f} FAIL` : ""}${s ? `, ${s} still stalled` : ""} (of ${set.items.length}).`
      : `Watch ${set.id} complete: all ${set.items.length} item${set.items.length === 1 ? "" : "s"} done.`;
  const tally = verdictTally(set);
  return [tally ? `${head} Verdicts: ${tally}.` : head, ...set.items.map(itemLine), "Run 'vs log --since-me' for the full reports."].join("\n");
}

function stallText(set, fresh) {
  const what = fresh.map((i) => `${itemLabel(i)} ${i.state === "fail" ? "FAIL" : `stalled (${i.reason})`}`).join(", ");
  return [
    `Watch ${set.id} stall: ${what}. The set stays armed for the rest ('vs watch cancel ${set.id}' to stop).`,
    ...set.items.map(itemLine),
  ].join("\n");
}

/**
 * Advance one open set in place. Returns the ping it fired (already appended to set.pings), or null.
 * Fire rule: when every item is settled (done, FAIL, or stalled and already pinged) and some item finished since the last ping,
 * the completion ping fires (set.firedAt; the set is closed for good). Otherwise every item that newly stalled or FAILed gets a
 * stall ping (all of them in ONE message), once per item; the set stays armed.
 */
export function stepSet(set, ctx) {
  if (!isOpen(set)) return null;
  const at = iso(ctx.now);
  for (const item of set.items) {
    if (item.kind === "agent") {
      const rec = ctx.agents.get(item.ref);
      const role = agentVerdictRole(rec);
      if (!rec) {
        /* no record this tick (removed/unobserved): keep the last known role */
      } else if (role) {
        if (role !== item.agentRole) item.agentRole = role;
      } else delete item.agentRole; // re-resolve each observation: a null result clears a stale role
      if (rec) {
        let scope = rec.chainScope;
        if (!scope && (role === "review" || (rec.agent && (isTargetStamp(rec.agent) || Object.hasOwn(rec.agent, "chainProvenance"))))) {
          const known = new Map();
          for (const [aid, obs] of ctx.agents.entries()) {
            if (obs?.agent) known.set(aid, obs.agent);
          }
          const res = verifyReviewerChainScopeSync({ agent: rec.agent ?? rec, id: item.ref, knownAgents: known });
          scope = res.ok ? "ok" : res.reason;
        }
        if (scope) {
          if (scope !== item.chainScope) item.chainScope = scope;
        } else delete item.chainScope;
      }
    }
    if (item.state === "done") continue; // sticky
    // Restart resume: until the runner snapshot of a stalled-idle worker loads, classifyItem would read it as never-seen
    // ("no-events", phase pending) and lose the idle episode. Hold its state for one stall window after startup.
    if (item.kind === "agent" && item.reason === "idle-no-report" && item.stallFiredAt && !ctx.agents.get(item.ref) && ctx.now - (ctx.startedAt ?? 0) < Number(set.stallMin) * 60_000) continue;
    noteNudgeTurn(item, ctx.agents.get(item.ref));
    const c = classifyItem(item, set, ctx);
    if (item.kind === "agent" && c.state !== "waiting") {
      const reports = (ctx.reports.get(item.ref) ?? []).filter(r => timeOf(r.ts) >= timeOf(set.createdAt));
      Object.assign(item, mergeWakeFields(item, ctx.agents.get(item.ref), ...reports));
      const refs = new Set([...(item.refs ?? []), ...reports.flatMap(r => r.refs ?? [])]);
      if (refs.size) item.refs = [...refs];
    }
    if (c.phase !== item.phase) {
      item.phase = c.phase;
      item.phaseSince = c.phaseSince ?? at;
    } else if (c.phaseSince && c.phaseSince !== item.phaseSince) item.phaseSince = c.phaseSince;
    // H1c H1(a): a restart item whose stalled verdict changes (no-result -> request-aborted / restart-failed, or a replacement
    // request's abort) is news: its spent stall ping is re-armed, so the abort is pinged, not written over silently.
    if (item.kind === "restart" && item.stallFiredAt && c.state === "stalled" && ((c.reason ?? null) !== (item.reason ?? null) || (c.report !== undefined && c.report !== item.report))) delete item.stallFiredAt;
    if (c.state !== item.state || (c.reason ?? null) !== (item.reason ?? null)) {
      item.state = c.state;
      item.since = at;
      if (c.reason) item.reason = c.reason;
      else delete item.reason;
      if (c.state === "done" || c.state === "fail") item.doneAt = at;
    }
    if (c.report !== undefined && c.report !== item.report) item.report = c.report;
    if (c.verdictLine !== undefined) item.verdictLine = c.verdictLine;
    if (c.final && c.final !== item.final) item.final = c.final;
    if (c.tracked) item.tracked = c.tracked;
    if (c.run && JSON.stringify(c.run) !== JSON.stringify(item.run)) item.run = c.run;
  }
  set.pings ??= [];
  const lastPing = timeOf(set.lastPingAt);
  const escPending = (i) => idleEpisode(i, ctx.agents.get(i.ref)) && !i.esc2At; // an idle worker still owes escalation steps
  const settled = (i) => i.state === "done" || i.state === "fail" || (i.state === "stalled" && Boolean(i.stallFiredAt));
  const progressed = set.items.some((i) => (i.state === "done" || i.state === "fail") && !(timeOf(i.doneAt) <= lastPing));
  // An escalated item (esc1At/esc2At) counts as progress: once its steps are exhausted (or its episode ended) the set closes with
  // its one ping, also when every item is stalled or the siblings finished before the stall ping.
  const escalated = set.items.some((i) => i.esc1At || i.esc2At);
  if (set.items.every(settled) && !set.items.some(escPending) && (progressed || escalated)) {
    const finals = finalsBlock(set);
    const ping = { key: "done", at, text: completionText(set), ...(finals.text ? { detail: finals.text } : {}), ...(finals.refs.length ? { finalRefs: finals.refs } : {}) };
    set.pings.push(ping);
    set.firedAt = at;
    set.lastPingAt = at;
    return ping;
  }
  const fresh = set.items.filter((i) => (i.state === "stalled" || i.state === "fail") && !i.stallFiredAt);
  if (fresh.length) {
    for (const i of fresh) i.stallFiredAt = at;
    const ping = { key: `stall-${set.pings.filter((p) => p.key !== "done").length + 1}`, at, text: stallText(set, fresh) };
    set.pings.push(ping);
    set.lastPingAt = at;
    return ping;
  }
  return escalateIdle(set, ctx, at);
}

/** A turn that starts within this window after our own nudge is the nudge's turn, not the worker "starting a turn" by itself. */
const NUDGE_TURN_MS = 3 * 60_000;

/** Record (once) that the worker's latest turn is the one our nudge started. */
function noteNudgeTurn(item, o) {
  // A later turn that is not the nudge's ends the episode for good: clear the (persisted) marker so a restart, which loses the
  // in-memory turn time, cannot bring the ended episode back.
  if (item.nudgeTurnAt && Number.isFinite(o?.turnStartedAt) && o.turnStartedAt !== timeOf(item.nudgeTurnAt)) {
    delete item.nudgeTurnAt;
    return;
  }
  if (!item.nudgeSentAt || item.nudgeTurnAt || !Number.isFinite(o?.turnStartedAt)) return;
  const d = o.turnStartedAt - timeOf(item.nudgeSentAt);
  if (d >= 0 && d <= NUDGE_TURN_MS) item.nudgeTurnAt = iso(o.turnStartedAt);
}

/**
 * Still the same idle-no-report episode the stall ping was for. A newer phaseSince means the worker ran a turn and went idle
 * again: that only keeps the episode if the turn was our own nudge's (and no later turn happened); any other turn ends it.
 */
function idleEpisode(i, o) {
  if (!(i.kind === "agent" && i.state === "stalled" && i.reason === "idle-no-report" && i.phase === "idle" && i.stallFiredAt)) return false;
  if (!(timeOf(i.phaseSince) > timeOf(i.stallFiredAt))) return true;
  return Boolean(i.nudgeTurnAt) && (o?.turnStartedAt === undefined || o.turnStartedAt === timeOf(i.nudgeTurnAt));
}

/**
 * idea-160: a worker still idle-no-report escalateMin after its stall ping re-pings the owner (once per item); escalateMin after
 * that, the Squad Overlord (once). The first step also marks one auto-nudge (item.nudgeDueAt; the engine sends it). Only the SAME
 * idle episode counts: an item that left idle (a new turn, a report, closed) is no longer stalled/idle-no-report, and one that
 * went idle again after the stall ping has a newer phaseSince (unless it was our nudge's turn), so neither is escalated.
 */
function escalateIdle(set, ctx, at) {
  const t = ctx.now;
  const escMs = (Number(set.escalateMin) > 0 ? Number(set.escalateMin) : DEFAULT_ESCALATE_MIN) * 60_000;
  const idle = (i) => ctx.agents.has(i.ref) && idleEpisode(i, ctx.agents.get(i.ref)); // no step before the first snapshot
  const step1 = set.items.filter((i) => idle(i) && !i.esc1At && t - timeOf(i.stallFiredAt) >= escMs);
  const step2 = set.items.filter((i) => idle(i) && i.esc1At && !i.esc2At && t - timeOf(i.esc1At) >= escMs);
  let last = null;
  const push = (items, step, target, head) => {
    if (!items.length) return;
    const n = set.pings.filter((p) => p.key !== "done").length + 1;
    const what = items.map((i) => itemLabel(i)).join(", ");
    const since = step === 1 ? "its stall ping" : "the last escalation";
    last = {
      key: `esc${step}-${n}`,
      at,
      target,
      text: [`Watch ${set.id} ${head}: ${what} still idle with no report (${Math.round(escMs / 60_000)} min since ${since}).`, ...set.items.map(itemLine)].join("\n"),
    };
    set.pings.push(last); // lastPingAt stays: escalation is not "progress" for the completion rule
  };
  for (const i of step1) {
    i.esc1At = at;
    if (set.nudge !== false && !isNonWorkerNudgeTarget(ctx.agents.get(i.ref))) i.nudgeDueAt = at;
  }
  for (const i of step2) i.esc2At = at;
  push(step1, 1, "owner", "escalation 1/2");
  push(step2, 2, "overlord", "escalation 2/2 (Overlord)");
  return last;
}

// ---------------------------------------------------------------------------
// Engine (one per machine: the VS server's watcher-enabled hook host)
// ---------------------------------------------------------------------------

/**
 * opts: home, tmpdir (suite files), now(), alive(pid), getAgent(id) -> snapshot | null (confirmed missing) | undefined
 * (unavailable), deliver(ping) (the plugin's wake path),
 * spawnDigest(ping) (W4: spawn the merge worker for a too-long ping; truthy = spawned, the worker sends the merged digest),
 * log(msg), retryMs (re-offer of an undelivered ping). All injectable for tests.
 * deliver receives { key, setId, pingKey, text, owner, team, lane, set }; it must not throw synchronously.
 */
export function createWatchEngine({
  home,
  tmpdir, // the suite lock dir, default testLockDir() (not os.tmpdir(): the server and the suite may differ in TMPDIR)
  // idea-1644 cutover: a suite on pre-1644 code (a worktree branched before the move) still writes its result and lock to
  // the old /tmp dir; read both, newer wins. Only with the default dir: an explicit tmpdir (tests) reads just that dir.
  legacyTmpdir = tmpdir === undefined ? legacyTestLockDir() : null,
  now = () => Date.now(),
  alive = pidAlive,
  getAgent,
  lastMessage,
  deliver,
  spawnDigest,
  nudge,
  log = () => {},
  retryMs = 10_000,
  // B11a: (team) -> true when that Squad is in an asleep folder. Its pings and nudges wait (NOT marked attempted) until a wake.
  asleep = () => false,
} = {}) {
  const file = watchesPath({ home });
  const isAsleep = (team, lane, role) => {
    try {
      return Boolean(team) && Boolean(asleep(team, lane, role));
    } catch {
      return false;
    }
  };
  const startedAt = now();
  const mutate = (fn) => mutateDocAsync(file, fn, now(), log);
  let cache = emptyDoc();
  let cacheStamp = "";
  let cacheReadable = true;
  const agents = new Map(); // id -> { status, statusSince, lost, resumable, archived, attention, lastEventAt, turnStartedAt, labels }
  const reports = new Map(); // agent id -> raw done/blocker entries that name it (newest last, capped)
  const reportKeys = new Set();
  const counted = new WeakMap(); // entry -> Map<ref, Promise<boolean>>
  const authorKinds = new Map(); // author id -> "digest" | "manager" | "other"
  const lastSnap = new Map(); // agent id -> ms of the last getAgent
  const lastOffer = new Map(); // ping key -> ms of the last deliver call
  const RAW_FALLBACK_MAX = 4096;
  const rawFallback = new Set(); // ping key -> already offered via raw fallback (retries stay raw, never spawn a digest)
  function rememberRawFallback(key) {
    if (rawFallback.has(key)) rawFallback.delete(key);
    rawFallback.add(key);
    while (rawFallback.size > RAW_FALLBACK_MAX) {
      const oldest = rawFallback.values().next().value;
      if (oldest === undefined) break;
      rawFallback.delete(oldest);
    }
  }
  const restartCache = new Map(); // file name -> { mtimeMs, rec }
  let ticking = false;
  let lastIdleLogScan = -Infinity;

  function reload() {
    let stamp = "";
    try {
      const st = fs.statSync(file);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`; // ino: every atomic write (tmp + rename) is a new file, so a rewrite always moves the stamp
    } catch (e) {
      if (e?.code !== "ENOENT") {
        cacheReadable = false;
        log(`watch registry unreadable (${file}): ${e?.message ?? e}`);
        return cache;
      }
      stamp = "missing";
    }
    if (stamp === cacheStamp && cacheReadable) return cache;
    try {
      cache = readDoc(file);
      cacheStamp = stamp;
      cacheReadable = true;
    } catch (e) {
      cacheReadable = false;
      log(`watch registry unreadable (${file}): ${e?.message ?? e}`);
    }
    return cache;
  }

  const openSets = () => reload().sets.filter(isOpen);
  const watchedRefs = () => {
    const doc = reload();
    return cacheReadable ? agentRefsOf(doc.sets.filter(isOpen)) : null;
  };
  const watchedScope = () => {
    const doc = reload();
    return cacheReadable ? watchScopeOf(doc.sets.filter(isOpen)) : null;
  };

  function obsFor(id) {
    let o = agents.get(id);
    if (!o) agents.set(id, (o = {}));
    return o;
  }

  /** idea-3453: record a prompt at `at` (ms) if it is newer than the last one known; the cached final text predates it. */
  function noteInput(o, at) {
    if (!Number.isFinite(at) || at <= (o.promptAtMs ?? -Infinity)) return false;
    o.promptAtMs = at;
    o.finalText = "";
    o.finalChecked = 0;
    return true;
  }

  function observe(a, t, activity = true, expectedId = a?.id) {
    if (!expectedId) return;
    const o = obsFor(String(expectedId));
    Object.assign(o, mergeWakeFields(o, snapshotWake(expectedId, a)));
    const wasLost = isLostAgent(o);
    const st = String(a.status ?? "");
    const wasBusy = o.status === "running" || o.status === "initializing";
    const isBusy = st === "running" || st === "initializing";
    if (o.status !== st) {
      o.status = st;
      o.statusSince = t;
      if (isBusy) o.finalText = "";
    }
    // A turn is (or just was) running: only text from a turn active at/after the set's creation / latest turn start may count
    // as the report. Covers a turn that began BEFORE `vs watch add` (status already running, no status change to catch).
    if (isBusy || wasBusy) o.activeAt = t;
    // idea-897: lastProgressAt is the runner's record of the last TURN event (meta/label writes, stderr, cancel do not move it,
    // unlike updatedAt). A missed turn_started/turn_ended (restart, stream hiccup) leaves activeAt stale, so an idle worker whose
    // report is visible read as idle-no-report. When it advances, a cached finalText belongs to an earlier round: drop it so the
    // next tick re-reads the timeline.
    // idea-3453: the runner's last prompt (input/created event). A newer one makes the cached final message an earlier turn's.
    noteInput(o, Date.parse(String(a.lastPromptAt ?? "")));
    const prog = Date.parse(String(a.lastProgressAt ?? ""));
    if (Number.isFinite(prog) && prog > (o.progressAtMs ?? -Infinity)) {
      o.finalText = "";
      o.finalChecked = 0;
      o.progressAtMs = prog;
    }
    o.bgHeld = a.bgHeld === true; // idea-631
    o.lost = a.lost === true;
    o.resumable = a.resumable === true;
    o.archived = Boolean(a.archivedAt || a.archived);
    if (!isLostAgent(o)) delete o.lossPendingAt;
    else if (getAgent && !wasLost) o.lossPendingAt = t;
    // Only a real pending permission reads "blocked (permission)" (idea-110). `requiresAttention` is a generic
    // finished/unread flag and must not count on its own.
    o.attention = (a.pendingPermissions?.length ?? 0) > 0;
    if (a.labels) o.labels = a.labels;
    if (a.profile) o.profile = String(a.profile);
    if (a.role) o.role = String(a.role);
    if (a.title) o.title = String(a.title);
    const snap = { ...(o.agent ?? {}), id: String(a.id) };
    if (a.labels) snap.labels = a.labels;
    if (a.profile) snap.profile = String(a.profile);
    if (a.role) snap.role = String(a.role);
    if (a.title) snap.title = String(a.title);
    if (a.team) snap.team = String(a.team);
    if (a.lane) snap.lane = String(a.lane);
    if (Object.hasOwn(a, "chainProvenance") && a.chainProvenance !== undefined) snap.chainProvenance = a.chainProvenance;
    for (const k of [
      "targetOnly",
      "target_only",
      "reviewTarget",
      "review_target",
      "vs.review-target",
      "reviewGitCommonDir",
      "review_git_common_dir",
      "vs.review-git-common-dir",
      "reviewEvidence",
      "review_evidence",
      "vs.review-evidence",
    ]) {
      if (Object.hasOwn(a, k) && a[k] !== undefined) snap[k] = a[k];
    }
    o.agent = snap;
    delete o.chainScope;
    if (activity || o.lastEventAt === undefined) o.lastEventAt = t;
  }

  /** RunnerBackend.subscribeEvents listener. Never throws. */
  function onRunnerEvent(ev) {
    try {
      const t = now();
      if (!ev || typeof ev !== "object") return;
      if (ev.kind === "roster") {
        for (const a of ev.agents ?? []) observe(a, t, false); // a (re)connect seed is not activity
        return;
      }
      if (ev.kind === "remove") {
        const o = obsFor(String(ev.agentId));
        Object.assign(o, mergeWakeFields(o, ev));
        o.archived = true;
        o.finalChecked = 0; // an earlier idle tick's SNAP_REFRESH_MS throttle must not hide the final report now
        o.lastEventAt = t;
        return;
      }
      if (ev.agent) observe(ev.agent, t, true, ev.agentId ?? ev.agent.id);
      else if (ev.agentId) obsFor(String(ev.agentId)).lastEventAt = t;
      // idea-3453: a prompt landed in the agent's log (a follow-up). Its cached status/final may be an earlier turn's, also when
      // no roster event follows (an older backend that swallowed a revived worker's events): re-read it on the next tick.
      if (ev.kind === "timeline" && ev.type === "input" && ev.agentId && noteInput(obsFor(String(ev.agentId)), Number.isFinite(ev.ts) ? ev.ts : t)) lastSnap.delete(String(ev.agentId));
      // Bug B (idea-171): a permission event only raises attention while the snapshot it rides with (if any) still lists a
      // pending permission; a new or finished turn clears it (the answered request never sent its own "resolved" event).
      if (ev.kind === "permission" && ev.agentId && (!ev.agent || (ev.agent.pendingPermissions?.length ?? 0) > 0)) obsFor(String(ev.agentId)).attention = true;
      if (ev.kind === "turn_started" && ev.agentId) {
        const o = obsFor(String(ev.agentId));
        delete o.wakeOrigins;
        Object.assign(o, mergeWakeFields(snapshotWake(ev.agentId, ev.agent), ev));
        o.turnStartedAt = t;
        o.activeAt = t;
        o.attention = false;
        o.finalText = "";
        o.finalChecked = 0;
        delete o.endedEarly;
      }
      if (ev.kind === "turn_ended" && ev.agentId) {
        const o = obsFor(String(ev.agentId));
        o.attention = false;
        o.activeAt = t;
        o.finalChecked = 0; // re-read the final message on the next tick
        Object.assign(o, mergeWakeFields(o, ev));
        // idea-3380: remember a cancelled / failed end so a report-less item stalls as an early exit, not NO VERDICT.
        const kind = ev.outcome?.kind;
        if (kind === "cancelled" || kind === "failed") {
          const why = String(ev.outcome?.reason ?? ev.outcome?.error?.message ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
          o.endedEarly = why ? `${kind}: ${why}` : kind;
        } else if (kind) delete o.endedEarly;
      }
    } catch (e) {
      log(`watch runner event failed: ${e?.message ?? e}`);
    }
  }

  function recordReport(entry) {
    if (!withoutWakeOrigins(() => mayWake(entry))) return;
    const k = `${entry.ts}|${entry.agent}|${entry.type}|${entry.text}`;
    if (reportKeys.has(k)) return;
    const watched = agentRefsOf(openSets());
    const ids = refsOf(entry).filter((id) => watched.has(id));
    if (!ids.length) return;
    reportKeys.add(k);
    for (const id of ids) {
      const list = reports.get(id) ?? [];
      list.push(entry);
      list.sort((a, b) => timeOf(a.ts) - timeOf(b.ts));
      if (list.length > REPORTS_PER_AGENT) list.splice(0, list.length - REPORTS_PER_AGENT);
      reports.set(id, list);
    }
  }

  /** idea-366: a fired set's ping already delivered `item`'s report: it ended `done` and its agent started no new turn since the fire. */
  function fireCovers(set, item) {
    if (item.state !== "done") return false; // a stalled/failed item's real report has not been delivered yet
    const started = agents.get(item.ref)?.turnStartedAt;
    const age = now() - timeOf(set.firedAt);
    // Turn signal known: no new turn since the fire proves the entry is the delivered report (outer window applies).
    if (Number.isFinite(started)) return started <= timeOf(set.firedAt) && age <= COVER_AFTER_FIRE_MS;
    // Unknown (e.g. after a restart): a new post-restart turn is invisible, so cover only the short digest-race window.
    return age <= COVER_UNKNOWN_TURN_MS;
  }

  function coveredPlanFailure(entry, set, item) {
    if (agents.get(item.ref)?.promptAtMs > timeOf(set.firedAt)) return false;
    const verdict = logPlanVerdict(entry, item.ref);
    return verdict?.verdict === "FAIL" &&
      itemVerdict(item) === `FAIL ${verdict.high}/${verdict.medium}/${verdict.low} plan:${verdict.sha}`;
  }

  /**
   * A team-log entry (scanLogs). Records `done` / `blocker` entries that name a watched agent and returns the ids of the open
   * sets that take it over: the plugin holds it back from the normal per-event wake to the set's owner (one ping, not N).
   * A blocker on an item that already had its stall ping is not taken (the owner hears it the normal way).
   */
  function onLogEntry(_team, entry) {
    try {
      if (!withoutWakeOrigins(() => mayWake(entry)) || !entry || (entry.type !== "done" && entry.type !== "blocker")) return [];
      const ts = timeOf(entry.ts);
      const ids = refsOf(entry);
      const taken = [];
      const nowMs = now();
      const recentlyFired = (set) => set.firedAt && !set.cancelledAt && nowMs - timeOf(set.firedAt) <= COVER_AFTER_FIRE_MS;
      // A fired set only takes an entry that fireCovers() says is the already-delivered report of a done item.
      const coverable = entry.type === "done" && (entryVerdict(entry)?.verdict === "PASS" || !reportsFailure(entry.text));
      const hitsOf = (set) => set.items.filter((i) => i.kind === "agent" && ids.includes(i.ref) &&
        (!set.firedAt || (fireCovers(set, i) && (coverable || coveredPlanFailure(entry, set, i)))));
      for (const set of reload().sets.filter((x) => isOpen(x) || (entry.type === "done" && recentlyFired(x)))) {
        if (Number.isFinite(ts) && ts < timeOf(set.createdAt)) continue;
        if (entry.agent === set.owner) continue; // the owner's own entries never wake it anyway
        const hit = hitsOf(set);
        if (!hit.length) continue;
        if (entry.type === "blocker" && hit.every((i) => i.stallFiredAt)) continue;
        taken.push(set.id);
      }
      recordReport(entry);
      return taken;
    } catch (e) {
      log(`watch log entry failed: ${e?.message ?? e}`);
      return [];
    }
  }

  async function authorKind(id) {
    const known = authorKinds.get(id);
    if (known) return known;
    let snapAgent = null;
    try {
      snapAgent = agents.get(id)?.labels ? { labels: agents.get(id).labels } : await getAgent?.(id);
    } catch {
      snapAgent = null;
    }
    if (!snapAgent) return "other"; // unknown: not memoized, a later lookup may know it
    const labels = snapAgent.labels ?? {};
    const role = String(labels.role ?? "").trim().toLowerCase();
    const kind = isDigestAgent(labels) ? "digest" : MANAGER_ROLES.has(role) || isRetiredRole(role) ? "manager" : "other";
    authorKinds.set(id, kind);
    return kind;
  }

  /** Does `entry` count as `ref`'s own report? Its own entry, its digest's, or a non-manager's PASS/FAIL verdict naming it. */
  function reportCounts(entry, ref) {
    let byRef = counted.get(entry);
    if (!byRef) counted.set(entry, (byRef = new Map()));
    let p = byRef.get(ref);
    if (!p) {
      p = (async () => {
        if (entry.agent === ref) return true;
        const kind = await authorKind(String(entry.agent ?? ""));
        if (kind === "digest") return true;
        if (kind === "manager") return false;
        return VERDICT_RE.test(String(entry.text ?? "")) || logPlanVerdict(entry, ref) !== null;
      })().catch(() => false);
      byRef.set(ref, p);
    }
    return p;
  }

  /** The sets (by id) that `entry` was taken by and still holds: not cancelled, and the entry is a counted report of an item. */
  async function holdingSets(entry, setIds) {
    reload();
    const out = [];
    for (const id of setIds ?? []) {
      const set = cache.sets.find((s) => s.id === id);
      if (!set || (set.cancelledAt && !set.firedAt)) continue;
      const coverable = entry.type === "done" && (entryVerdict(entry)?.verdict === "PASS" || !reportsFailure(entry.text));
      const ids = refsOf(entry);
      for (const item of set.items) {
        if (item.kind !== "agent" || !ids.includes(item.ref)) continue;
        if (set.firedAt && !fireCovers(set, item)) continue;
        // idea-351: a non-manager's done naming a watched agent (a digest whose label is unknown, a late PASS) is covered by the set's
        // ping even when it is not that item's counted report; a manager's entry and any FAIL still wake the owner.
        if ((await reportCounts(entry, item.ref)) || (coverable && (await authorKind(String(entry.agent ?? ""))) !== "manager")) {
          out.push(structuredClone(set));
          break;
        }
      }
    }
    return out;
  }

  function readJson(p) {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8").replace(/^﻿/, ""));
    } catch {
      return null;
    }
  }

  /** The suite result + lock (+ primary FIFO queue) in `dir`; an unsafe dir (checkTestLockDir) reads as none. */
  function readSuite(dir, includeQueue = true) {
    if (checkTestLockDir(dir)) return {};
    // Lock first, then the record: a finish or a death writes the record before it removes the lock, so a lock seen gone comes with its record.
    // The FIFO queue is read between them so a live waiter behind an active holder reports its position without breaking lock-before-result.
    const lock = readJson(path.join(dir, SUITE_LOCK_FILE));
    const queue = includeQueue ? readQueue({ queue: path.join(dir, SUITE_QUEUE_FILE) }, { alive, now: now() }).live : undefined;
    return { result: readJson(path.join(dir, SUITE_RESULT_FILE)), lock, ...(queue !== undefined ? { queue } : {}) };
  }

  /**
   * Read legacy before primary (idea-4055 / idea-4519): a runner publishes primary/last before releasing primary/lock,
   * and a successor takes primary/lock before reaping a leftover legacy mirror (writing legacy/last died).
   * Reading primary after legacy pairs a reaped-mirror died record with the already-published primary result.
   * Marks `resultSource: "legacy" | "primary"` (keeping newerSuite's return shape unchanged) when a result is present.
   */
  function readSuitePair(primaryDir, legacyDir) {
    const legacy = legacyDir ? readSuite(legacyDir, false) : {};
    const primary = readSuite(primaryDir);
    const suite = newerSuite(primary, legacy);
    if (!suite.result) return suite;
    return suite.result === legacy.result && suite.result !== primary.result
      ? { ...suite, resultSource: "legacy" }
      : { ...suite, resultSource: "primary" };
  }

  function readRestarts() {
    return listRestartRecords(vsHome(home), { cache: restartCache })
      .map(({ name, rec }) => ({ name, rec }))
      .sort((a, b) => timeOf(a.rec.finishedAt ?? a.rec.startedAt) - timeOf(b.rec.finishedAt ?? b.rec.startedAt));
  }

  /** restart-request.json (current + chained next + history) as a flat list; [] when absent or mid-write. */
  function readRestartRequests() {
    const doc = readJson(path.join(vsHome(home), "restart-request.json"));
    if (!doc || typeof doc !== "object") return [];
    const out = [];
    const seen = new Set();
    for (let r = doc.current; r && typeof r === "object" && !seen.has(r); r = r.next) {
      seen.add(r);
      out.push(r);
    }
    if (Array.isArray(doc.history)) {
      for (const r of doc.history) if (r && typeof r === "object") out.push(r);
    }
    return out;
  }

  /** Async inputs for one evaluation: re-read stale watched agents, resolve report authors. */
  async function gather(sets) {
    const t = now();
    const refs = new Set(sets.flatMap((s) => s.items.filter((i) => i.kind === "agent" && i.state !== "done").map((i) => i.ref)));
    if (getAgent) {
      for (const ref of refs) {
        const previous = agents.get(ref);
        const pendingAt = previous?.lossPendingAt;
        const refreshMs = pendingAt === undefined ? SNAP_REFRESH_MS : LOSS_CONFIRM_MS;
        const attemptAt = now();
        if (attemptAt - (lastSnap.get(ref) ?? -Infinity) < refreshMs) continue;
        lastSnap.set(ref, attemptAt);
        try {
          const lastEventAt = previous?.lastEventAt;
          const a = await getAgent(ref);
          const readAt = now();
          const current = agents.get(ref);
          if (current?.lastEventAt !== lastEventAt) {
            // idea-3467: a runner event arrived during the read, discarding this snapshot. Pull the refresh timer back so we
            // reread soon instead of waiting SNAP_REFRESH_MS, without tight-looping; leave an entry cleared by an input event deleted.
            if (lastSnap.has(ref) && refreshMs > SNAP_RETRY_MS) {
              const retryStamp = readAt - refreshMs + SNAP_RETRY_MS;
              if (retryStamp < (lastSnap.get(ref) ?? Infinity)) lastSnap.set(ref, retryStamp);
            }
            continue;
          }
          // Only an authoritative not-found counts as missing. Preserve archive events so completed archived turns
          // still get their final-message read even if the runner has removed the record.
          const snapshot = a === null && !current?.archived ? { id: ref, status: "closed", lost: true } : a;
          if (!snapshot) continue;
          observe(snapshot, readAt, false, ref);
          const o = agents.get(ref);
          // Roster seeds can see a lost process before a restart's resume starts. Require a successful direct read
          // after the grace period before spending the watch item's one stall ping.
          if (o?.lossPendingAt !== undefined && readAt - o.lossPendingAt >= LOSS_CONFIRM_MS) delete o.lossPendingAt;
        } catch {
          /* runner hiccup: the stall clock still runs */
        }
      }
    }
    if (lastMessage) {
      for (const ref of refs) {
        const o = agents.get(ref);
        if (!o || !(o.status === "idle" || (o.archived && o.status !== "error")) || o.finalText || t - (o.finalChecked ?? 0) < SNAP_REFRESH_MS) continue;
        o.finalChecked = t;
        try {
          const opts = o.archived ? { completedOnly: true } : {};
          if (isReviewerAgent(o)) opts.reviewer = true;
          const final = await lastMessage(ref, opts);
          // A prompt or turn can arrive while the timeline read is in flight.
          if (o.finalChecked === t && (o.status === "idle" || (o.archived && o.status !== "error"))) {
            o.finalText = String(final ?? "").trim();
          }
        } catch {
          /* no timeline: stays not-done */
        }
      }
    }
    // idea-2860: an archived agent with no recorded done (filed before the watch was armed, or while the server was down)
    // is looked up in the team logs before it is flagged stalled; throttled per agent like the snapshot refresh.
    let rescanned = false;
    for (const ref of refs) {
      const o = agents.get(ref);
      if (!o?.archived || t - (o.reportLookupAt ?? -Infinity) < SNAP_REFRESH_MS) continue;
      if ((reports.get(ref) ?? []).some((e) => e.type === "done")) continue;
      o.reportLookupAt = t;
      if (!rescanned) {
        rescanned = true;
        scanLogTails(0);
      }
    }
    // A live log event can also be missed. Check the bounded tails before declaring an idle review stalled.
    if (t - lastIdleLogScan >= SNAP_REFRESH_MS && sets.some((set) => set.items.some((item) =>
      item.kind === "agent" && item.state !== "done" && item.phase === "idle" &&
      t - timeOf(item.phaseSince) > set.stallMin * 60_000 && isReviewerAgent(agents.get(item.ref)),
    ))) {
      lastIdleLogScan = t;
      if (!rescanned) scanLogTails(0, true);
    }
    // Hub1395 L1: verify reviewer chain scope (including respawnOf ancestors via getAgent) before stepSet, so raw
    // item.final PASS from an unverified or target-scoped reviewer is suppressed even before a digest entry lands.
    const knownAgents = new Map();
    for (const [aid, obs] of agents.entries()) {
      if (obs?.agent) knownAgents.set(aid, obs.agent);
    }
    for (const ref of refs) {
      const o = agents.get(ref);
      if (!o) continue;
      const role = agentVerdictRole(o);
      if (role !== "review" && !(o.agent && (isTargetStamp(o.agent) || Object.hasOwn(o.agent, "chainProvenance")))) {
        delete o.chainScope;
        continue;
      }
      const scope = await verifyReviewerChainScope({
        agent: o.agent ?? o,
        id: ref,
        loadAgent: getAgent ? (id) => getAgent(id) : undefined,
        knownAgents,
      });
      o.chainScope = scope.ok ? "ok" : scope.reason;
    }
    const valid = new Map();
    for (const ref of refs) {
      const list = [];
      for (const e of reports.get(ref) ?? []) if (await reportCounts(e, ref)) {
        // Both live and backfilled rows are untrusted until this read.
        const origin = await resolveWakeSources(e, getAgent);
        if (!origin) continue;
        list.push({ ...origin, refs: runnerWakeRefs(e), type: e.type, ts: e.ts, agent: String(e.agent ?? ""), text: String(e.text ?? ""), verdict: e.verdict });
      }
      valid.set(ref, list);
    }
    const kinds = new Set(sets.flatMap((s) => s.items.map((i) => i.kind)));
    const td = tmpdir ?? testLockDir();
    return {
      now: now(),
      startedAt,
      agents,
      reports: valid,
      alive,
      // An unsafe lock dir (symlink, another user's, group/other-writable: checkTestLockDir) reads as no result and no lock,
      // so a forged last-run record never satisfies a suite item. Each dir (new, idea-1644 legacy) is checked on its own.
      suite: kinds.has("suite") ? readSuitePair(td, legacyTmpdir) : {},
      restarts: kinds.has("restart") ? readRestarts() : [],
      restartRequests: kinds.has("restart") ? readRestartRequests() : [],
    };
  }

  /** Evaluate every open set, persist changes (fired pings BEFORE anything is sent), then offer undelivered pings. */
  function tick() {
    return withoutWakeOrigins(evaluatePending);
  }

  async function evaluatePending() {
    if (ticking) return;
    ticking = true;
    try {
      const open = openSets();
      if (open.length) {
        const ctx = await gather(open);
        // Dry run on a copy of the cache first: only take the lock when something changes.
        const dry = structuredClone(open);
        const before = JSON.stringify(dry);
        for (const s of dry) stepSet(s, ctx);
        if (JSON.stringify(dry) !== before) {
          try {
            await mutate((doc) => {
              for (const s of doc.sets) stepSet(s, ctx);
            });
          } catch (e) {
            log(`watch registry write failed: ${e?.message ?? e}`);
          }
          cacheStamp = "";
          reload();
        }
      }
    } finally {
      // Release the evaluation lock before offering: a slow deliver (or a W4 Flash merge) must not block other sets' ticks.
      ticking = false;
    }
    await sendNudges();
    await offerPending();
  }

  /**
   * idea-160: the one auto-nudge per worker. Claimed (nudgeSentAt, atomic) BEFORE the send so it never repeats, also across a
   * restart. Only for an open set and only while the item is still stalled idle-no-report (the worker is idle, not running,
   * closed or archived); the plugin's `nudge` re-checks the live agent.
   */
  async function sendNudges() {
    if (!nudge) return;
    const due = openSets().flatMap((s) => s.items.filter((i) => i.nudgeDueAt && !i.nudgeSentAt).map((i) => ({ set: s, item: i })));
    for (const { set, item } of due) {
      const origin = await resolveWakeSources({ set, ...mergeWakeFields(set, ...set.items) }, getAgent);
      if (!origin) continue;
      if (isAsleep(set.team, set.lane)) continue; // B11a: unclaimed, so the nudge still goes after a wake
      let obs = agents.get(item.ref);
      if (!obs?.labels && getAgent) {
        try {
          const snap = await getAgent(item.ref);
          if (snap) {
            observe(snap, now(), false, item.ref);
            obs = agents.get(item.ref);
          }
        } catch {
          /* runner hiccup: fall through to the caller's live check */
        }
      }
      if (isNonWorkerNudgeTarget(obs)) {
        try {
          await mutate((doc) => {
            const s = doc.sets.find((x) => x.id === set.id);
            const it = s?.items.find((x) => x.kind === item.kind && x.ref === item.ref);
            if (s && it && isOpen(s) && !it.nudgeSentAt) delete it.nudgeDueAt;
          });
        } catch (e) {
          log(`watch nudge clear failed: ${e?.message ?? e}`);
        }
        cacheStamp = "";
        reload();
        continue;
      }
      let claimed = false;
      try {
        await mutate((doc) => {
          const s = doc.sets.find((x) => x.id === set.id);
          const it = s?.items.find((x) => x.kind === item.kind && x.ref === item.ref);
          if (!s || !it || !isOpen(s) || it.nudgeSentAt) return;
          it.nudgeSentAt = iso(now());
          claimed = it.state === "stalled" && it.reason === "idle-no-report";
        });
      } catch (e) {
        log(`watch nudge claim failed: ${e?.message ?? e}`);
        continue;
      }
      cacheStamp = "";
      reload();
      if (!claimed) continue;
      try {
        await withWakeOrigins(origin, () => nudge(item.ref, IDLE_NUDGE_TEXT));
      } catch (e) {
        log(`watch ${set.id} nudge to ${item.ref} failed: ${e?.message ?? e}`);
      }
    }
  }

  async function offerPending() {
    if (!deliver) return;
    const t = now();
    for (const set of cache.sets) {
      if (set.cancelledAt) continue; // the owner disarmed it: drop what was not sent yet
      // idea-572: nothing unsent = nothing to offer. Checked BEFORE isAsleep: that reads the teams registry (stat + path
      // resolution) and ran for every open set every tick (567 sets on 11-22: 31 stalls / 0.5-1.9s of CPU each).
      if (!(set.pings ?? []).some((p) => !p.attemptedAt)) continue;
      if (isAsleep(set.team, set.lane)) continue; // B11a: held, not attempted; delivered on the first tick after a wake
      for (const ping of set.pings ?? []) {
        if (ping.attemptedAt) continue;
        const key = pingKeyOf(set, ping);
        if (t - (lastOffer.get(key) ?? -Infinity) < retryMs) continue; // not offered this tick: no cancel re-check needed
        const liveSet = reload().sets.find((x) => x.id === set.id);
        if (!liveSet || liveSet.cancelledAt) break; // cancelled while an earlier offer awaited: the cache is stale
        const livePing = (liveSet.pings ?? []).find((p) => p.key === ping.key);
        if (!livePing || livePing.attemptedAt || livePing.deliveredAt) continue; // claimed/delivered while an earlier offer awaited
        // M2: recheck the source lane per-ping (a lane hold applied while an earlier offer awaited must hold this ping too,
        // rather than letting a paused digest role look like a one-chat fallback or letting an Overlord escalation slip through).
        if (isAsleep(liveSet.team, liveSet.lane)) break;
        const merge = spawnDigest && livePing.text.length > DIGEST_MERGE_MAX;
        lastOffer.set(key, t);
        const origin = await resolveWakeSources({ set: liveSet, ...mergeWakeFields(liveSet, livePing, ...liveSet.items) }, getAgent);
        if (!origin) continue;
        const checked = reload().sets.find(x => x.id === liveSet.id);
        if (!checked || checked.cancelledAt || isAsleep(checked.team, checked.lane) ||
            !checked.pings.some(p => p.key === livePing.key && !p.attemptedAt && !p.deliveredAt)) continue;
        const d = { ...origin, key, setId: liveSet.id, pingKey: livePing.key, text: livePing.text, ...(livePing.detail ? { detail: livePing.detail } : {}), ...(livePing.finalRefs ? { finalRefs: livePing.finalRefs } : {}), owner: liveSet.owner, team: liveSet.team, lane: liveSet.lane, ...(livePing.target ? { target: livePing.target } : {}), set: structuredClone(liveSet) };
        if (merge) {
          // W4: a too-long ping is merged by one Pre-check - Flash worker, which sends the digest to the owner. The one-ping
          // guarantee holds: attemptedAt is persisted BEFORE the spawn, so the ping is never offered (spawned) twice. At most
          // one Flash worker per set: any later over-long ping on the same set falls straight to the truncated raw fallback.
          // idea-3047: when only the digest role is paused (e.g. a one-chat lane whose lead is awake), skip spawning the Flash
          // merge worker and deliver the truncated raw fallback directly (with verdictBlock first, idea-883) so the watch wakes
          // its owner instead of stalling forever. Once a ping commits to raw fallback (rawFallback), retries keep the raw path
          // even if the lane switches back to classic before the lead finishes its turn, preventing a raw + digest double-wake.
          let claimed = false;
          if (!liveSet.digestSpawnedAt && !rawFallback.has(key) && !isAsleep(liveSet.team, liveSet.lane, "digest")) {
            const claim = await claimDigestSpawn(liveSet.id, key, d.owner);
            if (claim.alreadyHandled) continue;
            claimed = claim.claimed;
            if (claimed) {
              let merged = false;
              try {
                merged = Boolean(await withWakeOrigins(d, () => spawnDigest(d)));
              } catch (e) {
                log(`watch ${liveSet.id} digest merge spawn failed: ${e?.message ?? e}`);
              }
              if (merged) continue; // the Flash worker delivered the merged digest to the owner
            }
          }
          // Re-check live state & source lane right before raw fallback (a hold, cancel, or delivery may have landed during await).
          const currentSet = reload().sets.find((x) => x.id === liveSet.id);
          if (!currentSet || currentSet.cancelledAt || isAsleep(currentSet.team, currentSet.lane)) break;
          const currentPing = (currentSet.pings ?? []).find((p) => p.key === livePing.key);
          if (!currentPing || currentPing.deliveredAt || (!claimed && currentPing.attemptedAt)) continue;
          // Fallback: a failed spawn, paused digest role (one-chat), or a later over-long ping gets the raw text truncated, so the owner always gets something.
          rememberRawFallback(key);
          try {
            // idea-883: the code-built verdict block leads, so truncation never drops a verdict.
            const vb = verdictBlock(currentSet);
            await deliver({ ...d, text: (vb ? `${vb}\n` : "") + currentPing.text.slice(0, DIGEST_MERGE_MAX) + `(+${currentPing.text.length - DIGEST_MERGE_MAX} chars, see vs log)` });
          } catch (e) {
            log(`watch ${currentSet.id} fallback delivery failed: ${e?.message ?? e}`);
          }
        } else {
          try {
            await deliver(d);
          } catch (e) {
            log(`watch ${liveSet.id} delivery failed: ${e?.message ?? e}`);
          }
        }
      }
    }
  }

  /** Resolves once the marks are on disk (or the write failed and was logged); never rejects. */
  async function markPings(keys, fn) {
    const want = new Set(keys ?? []);
    if (!want.size) return;
    try {
      await mutate((doc) => {
        for (const set of doc.sets) for (const ping of set.pings ?? []) if (want.has(pingKeyOf(set, ping))) fn(ping);
      });
    } catch (e) {
      log(`watch ping mark failed: ${e?.message ?? e}`);
    }
    cacheStamp = "";
    reload();
  }

  /** W4 + M1: atomically claim a set's one Flash digest merge before spawning, checking live ping/set state so an already-claimed, delivered, cancelled, or raw-fallback ping can never spawn Flash. */
  async function claimDigestSpawn(setId, key, owner) {
    let claimed = false;
    let alreadyHandled = false;
    try {
      await mutate((doc) => {
        const s = doc.sets.find((x) => x.id === setId);
        const p = s?.pings?.find((x) => pingKeyOf(s, x) === key);
        if (!s || s.cancelledAt || !p || p.attemptedAt || p.deliveredAt) {
          alreadyHandled = true;
          return;
        }
        if (s.digestSpawnedAt || rawFallback.has(key)) return;
        const ts = iso(now());
        s.digestSpawnedAt = ts;
        p.attemptedAt = ts;
        p.to = owner;
        claimed = true;
      });
    } catch (e) {
      log(`watch ${setId} digest-spawn claim failed: ${e?.message ?? e}`);
    }
    cacheStamp = "";
    reload();
    return { claimed, alreadyHandled };
  }

  /**
   * idea-418: the delivery fallback adopts a retired owner's set for the lead it was delivered to, so watches orphaned before
   * the handoff re-owned them heal on their first ping. Conditional on the owner still being `from`. Never rejects.
   */
  async function reown(setId, from, to, reason = "delivery fallback") {
    let out = { reowned: [] };
    try {
      out = await mutate(reownSets({ from, to, ids: [setId], reason }, now()));
    } catch (e) {
      log(`watch ${setId} re-own ${from} -> ${to} failed: ${e?.message ?? e}`);
    }
    cacheStamp = "";
    reload();
    return out;
  }

  /**
   * idea-1101: retarget open watch sets from a cut worker (`from`) to its respawned/resumed successor (`to`).
   * Never rejects unless `throwOnError` is true (rejects when the watch registry cannot be read or written).
   */
  async function retarget(from, to, reason = "quota resume", { throwOnError = false } = {}) {
    let out = { retargeted: [] };
    try {
      out = await mutate(retargetSets({ from, to, reason }, now()));
    } catch (e) {
      log(`watch retarget ${from} -> ${to} failed: ${e?.message ?? e}`);
      if (throwOnError) throw e;
    }
    cacheStamp = "";
    reload();
    return out;
  }

  /**
   * idea-219: true when the ping's set was cancelled (fresh from disk). The plugin checks it right before the send.
   * idea-572: fresh = reload()'s stat check (mtime + size + inode), not a forced re-parse of the whole registry (5 MB on 11-22,
   * 0.5-1s per parse under load, once per pending ping per tick). A cancel is a writeFileAtomic rename (new inode, new size),
   * so it always moves the stamp; an unchanged stamp means the cached doc IS the file.
   */
  function isCancelled(key) {
    const id = String(key).split("#")[0];
    return Boolean(reload().sets.find((x) => x.id === id)?.cancelledAt);
  }

  /** Right before the send: from here on the ping is never sent again (at most once), even across a restart. */
  const markAttempted = (keys, to) =>
    markPings(keys, (p) => {
      p.attemptedAt ??= iso(now());
      p.to = to;
    });
  const markDelivered = (keys, to) =>
    markPings(keys, (p) => {
      p.deliveredAt ??= iso(now());
      p.to = to;
    });
  const markFailed = (keys, error) =>
    markPings(keys, (p) => {
      p.error = oneLine(error, 200);
    });

  /** Startup: load the registry and recover the reports filed while the server was down (scanLogs skips history). */
  function start() {
    // idea-575: prune on load. Only take the lock when the cached file has something past retention.
    const t0 = now();
    if (reload().sets.some((s) => !keepSet(s, t0))) {
      mutate(() => {}).catch((e) => log(`watch registry prune failed: ${e?.message ?? e}`)); // docMutation prunes + writes
    }
    const open = openSets();
    if (!open.length) return;
    scanLogTails(Math.min(...open.map((s) => timeOf(s.createdAt)).filter(Number.isFinite)));
  }

  /** Record the done/blocker entries (ts >= since) in every team log's tail that name a watched agent. */
  function scanLogTails(since, plansOnly = false) {
    const root = path.join(vsHome(home), "teams");
    const watched = plansOnly ? agentRefsOf(openSets()) : null;
    let dirs = [];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      return;
    }
    for (const team of dirs) {
      const f = path.join(root, team, "log.jsonl");
      let text = "";
      try {
        const size = fs.statSync(f).size;
        const fd = fs.openSync(f, "r");
        try {
          const len = Math.min(size, BACKFILL_TAIL_BYTES);
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, size - len);
          text = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        continue;
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.includes('"done"') && !line.includes('"blocker"')) continue;
        try {
          const e = JSON.parse(line);
          if ((e.type === "done" || e.type === "blocker") && timeOf(e.ts) >= since &&
            (!watched || refsOf(e).some((ref) => watched.has(ref) && logPlanVerdict(e, ref)))) recordReport(e);
        } catch {
          /* partial first line of the tail, or malformed */
        }
      }
    }
  }

  return {
    file,
    reload,
    start,
    tick,
    onRunnerEvent,
    onLogEntry,
    holdingSets,
    watchedRefs,
    watchedScope,
    markAttempted,
    isCancelled,
    markDelivered,
    markFailed,
    reown,
    retarget,
    get: (id) => {
      const s = reload().sets.find((x) => x.id === id);
      return s ? structuredClone(s) : null;
    },
    list: () => structuredClone(reload().sets),
  };
}
