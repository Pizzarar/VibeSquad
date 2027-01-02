import { readEarnedTrust } from "./earned-trust.mjs";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pidAlive } from "../runner/lock.mjs";
import { withFileLock } from "./file-lock.mjs";
import { prepareShadow } from "./shadow-review.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { vibesquadHome, writeSettingsAtomic } from "./user-settings.mjs";
import { isTargetStamp, isTargetVerdictRecord } from "./verdict.mjs";

const file = home => join(home, "shadow-trials.json");
const dimensions = ["repo", "area", "stakes", "writerLine"];
const sameGroup = (a, b) => dimensions.every(k => a[k] === b[k]);
const id = value => typeof value === "string" && value.trim() !== "";
const strings = value => Array.isArray(value) && value.every(id);
const count = n => Number.isSafeInteger(n) && n >= 0;
const time = value => typeof value === "number" ? value : id(value) ? Date.parse(value) : NaN;
const validTime = value => Number.isFinite(time(value)) && time(value) >= 0;
const hash = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const bool = value => typeof value === "boolean";
const persistentBlocks = new Set(["review-evidence", "diff-unavailable"]);
const BLOCK_SCAN_LIMIT = 3;

// A owns the streak calculation. Validate its identity and ordering evidence
// before acting. Ineligible units can legitimately lack a review or a tip.
function indexSnapshot(data) {
  if (data?.version !== 1 || data.threshold !== 10 || !validTime(data.asOf) ||
      !Array.isArray(data.groups) || !Array.isArray(data.records)) return;
  const groups = new Map();
  for (const g of data.groups) {
    if (!id(g?.groupId) || groups.has(g.groupId) || !bool(g.eligible) || !bool(g.qualified) ||
        !count(g.streak) || !strings(g.blockedReasons) || g.qualified !== (g.eligible && g.streak >= 10)) return;
    if (g.qualified ? (!dimensions.every(k => id(g[k])) || g.stakes !== "normal" || !id(g.triggerUnitId) || !validTime(g.qualifiedAt) ||
        g.blockedReasons.length || time(g.qualifiedAt) > time(data.asOf)) : (g.triggerUnitId !== null || g.qualifiedAt !== null)) return;
    groups.set(g.groupId, { group: g, rows: [], units: new Set() });
  }
  for (const r of data.records) {
    if (!id(r?.unitId) || !bool(r.eligible) || !bool(r.clean) || !strings(r.bugIds) ||
        !strings(r.excludedReasons) || ![null, "PASS", "FAIL"].includes(r.verdict) ||
        !(count(r.high) || (!r.eligible && r.high === null))) return;
    if (isTargetVerdictRecord(r) || isTargetStamp(r)) {
      if (r.eligible) return;
      continue;
    }
    const entry = groups.get(r.groupId);
    if (!entry && !r.eligible && !r.groupId) continue;
    if (!entry || !sameGroup(entry.group, r) || entry.units.has(r.unitId)) return;
    if (r.eligible && (!id(r.branch) || !hash(r.tip) || !validTime(r.firstAt) || time(r.firstAt) > time(data.asOf) ||
        !id(r.reviewerId) || r.reviewerId.startsWith("shadow-") || !id(r.reviewerFamily) ||
        !strings(r.writerFamilies) || !r.writerFamilies.length || !r.verdict || r.excludedReasons.length)) return;
    entry.units.add(r.unitId);
    entry.rows.push(r);
  }
  for (const entry of groups.values()) {
    const { group, rows } = entry;
    if (!group.qualified) continue;
    const eligible = rows.filter(r => r.eligible).sort((a, b) => time(a.firstAt) - time(b.firstAt));
    const index = eligible.findIndex(r => r.unitId === group.triggerUnitId);
    if (index < 9 || eligible.length < group.streak ||
        eligible.some((r, i) => i && i >= index && time(r.firstAt) === time(eligible[i - 1].firstAt))) return;
    entry.triggerAt = eligible[index].firstAt;
    // A owns qualification. A historical bug annotation alone cannot invalidate
    // an otherwise qualified window or make an existing trial ambiguous.
    entry.canStart = eligible.slice(index - 9, index + 1).every(r => !r.high && (r.clean || r.bugIds.length));
    entry.next = eligible.slice(index + 1, index + 11).map(r => ({
      groupId: r.groupId, repo: r.repo, unitId: r.unitId, tip: r.tip, reviewerId: r.reviewerId, reviewerFamily: r.reviewerFamily,
      writerFamilies: [...r.writerFamilies].sort(), stakes: r.stakes, verdict: r.verdict, high: r.high,
    }));
  }
  return groups;
}

export function readShadowTrials(home = vibesquadHome()) {
  if (isForbiddenRealHome(home)) throw new Error("Refusing real trial state in tests");
  let data;
  try { data = JSON.parse(readFileSync(file(home), "utf8")); }
  catch (err) {
    if (err.code === "ENOENT") return { version: 1, trials: {}, events: [] };
    throw err;
  }
  if (data?.version !== 1 || !data.trials || typeof data.trials !== "object" || Array.isArray(data.trials) ||
      !Array.isArray(data.events) || data.events.some((ev, i) => ev?.seq !== i + 1 ||
        !id(ev.trialId) || data.trials[ev.groupId]?.trialId !== ev.trialId)) throw new Error("Invalid shadow trial state");
  // An incomplete index must never turn an existing pair back into work.
  const starts = new Set();
  const pairs = new Map();
  for (const event of data.events) {
    if (event.type === "trial-started") starts.add(event.trialId);
    if (event.type === "pair-recorded") {
      if (!pairs.has(event.trialId)) pairs.set(event.trialId, []);
      pairs.get(event.trialId).push(event.seq);
    }
  }
  for (const [key, trial] of Object.entries(data.trials)) {
    if (key !== trial?.groupId || !starts.has(trial.trialId) ||
        !["open", "stopped", "complete"].includes(trial.status) ||
        !Array.isArray(trial.originals) || trial.originals.length > 10 ||
        JSON.stringify(trial.paired) !== JSON.stringify(pairs.get(trial.trialId) ?? []))
      throw new Error("Invalid shadow trial index");
  }
  return data;
}

// Short transactions only. A durable reservation precedes each guest call.
// A simultaneous refresh can still commit a stop while a model is running.
function transact(home, change) {
  return withFileLock(file(home), lock => {
    const state = readShadowTrials(home);
    const start = state.events.length;
    const emit = (trial, type, fields) => {
      const { trialId, groupId, triggerUnitId } = trial;
      state.events.push({ seq: state.events.length + 1, at: new Date().toISOString(),
        type, trialId, groupId, triggerUnitId, ...fields });
    };
    const result = change(state, emit);
    if (result !== undefined || state.events.length !== start) {
      lock.assertOwned();
      writeSettingsAtomic(file(home), state);
    }
    return result;
  });
}

function stop(trial, emit, reason, unitId = null) {
  trial.status = "stopped";
  trial.reason = reason;
  delete trial.pending;
  delete trial.blocked;
  emit(trial, "trial-stopped", { reason, unitId });
}

function reconcile(state, emit, groups, asOf) {
  if (asOf < state.asOf) return;
  state.asOf = asOf;
  for (const { group: g, canStart, rows, triggerAt } of groups.values()) {
    if (!canStart || Object.hasOwn(state.trials, g.groupId)) continue;
    const { groupId, repo, area, stakes, writerLine, triggerUnitId, qualifiedAt } = g;
    const trial = { trialId: randomUUID(), groupId, repo, area, stakes, writerLine, triggerUnitId, qualifiedAt,
      status: "open", triggerAt, paired: [], originals: [],
      priorHigh: rows.filter(r => r.high && time(r.firstAt) < time(qualifiedAt)).map(r => r.unitId) };
    Object.defineProperty(state.trials, groupId, { value: trial, enumerable: true });
    emit(trial, "trial-started", { qualifiedAt });
  }
  const ready = [];
  for (const trial of Object.values(state.trials)) {
    if (trial.status !== "open") continue;
    const { group, rows = [], next, canStart } = groups.get(trial.groupId) ?? {};
    // Scope bug links to units after the tenth original, even for a late
    // annotation or a catch-up scan. Unknown chronology fails closed.
    const boundary = time(trial.triggerAt ?? rows.find(r => r.unitId === trial.triggerUnitId)?.firstAt ?? trial.qualifiedAt);
    const links = rows.filter(r => r.bugIds.length);
    const bug = links.find(r => r.unitId !== trial.triggerUnitId &&
      (!validTime(r.firstAt) || time(r.firstAt) > boundary));
    const high = rows.find(r => r.high > 0 && !trial.priorHigh.includes(r.unitId));
    if (bug || (!links.length && group?.blockedReasons.some(reason => /bug/i.test(reason)))) {
      stop(trial, emit, "bug-link", bug?.unitId);
    } else if (high || group?.blockedReasons.some(reason => /high|critical/i.test(reason))) {
      stop(trial, emit, "high", high?.unitId);
    } else if (!group?.qualified || !sameGroup(group, trial) || group.triggerUnitId !== trial.triggerUnitId ||
        time(group.qualifiedAt) !== time(trial.qualifiedAt)) {
      stop(trial, emit, "qualification-lost");
    } else if (!canStart ||
        trial.originals.some((r, i) => !sameOriginal(r, next[i]))) {
      stop(trial, emit, "ambiguous-original");
    } else {
      // Pin the first ten in order even when admission is blocked. A refresh
      // during a call can extend the queue, but cannot replace a prior unit.
      trial.originals = next;
      if (trial.pending) {
        if (!pidAlive(trial.pending.pid) || Date.now() - trial.pending.since > 600_000)
          stop(trial, emit, "shadow-interrupted", trial.pending.unitId);
      } else if (trial.blocked && trial.blocked.scans < BLOCK_SCAN_LIMIT - 1) {
        // Reuse the pinned failure across restarts. Recheck once on the final
        // scan in case the runner log or Git objects have since arrived.
        trial.blocked.scans++;
      } else if (next.length > trial.paired.length) ready.push(next[trial.paired.length]);
    }
  }
  return ready;
}

// Both sides are the same ordered projection in indexSnapshot.
const sameOriginal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function pair(home, original, prepare, log) {
  const { groupId, unitId, tip, reviewerId } = original;
  const job = await prepare(home, original);
  const token = randomUUID();
  function unavailable(trial, emit, reason) {
    if (persistentBlocks.has(reason)) {
      if (trial.blocked?.scans >= BLOCK_SCAN_LIMIT - 1) return stop(trial, emit, reason, unitId);
      trial.blocked ??= { unitId, reason, scans: 1 };
    } else {
      delete trial.blocked;
    }
    // One capacity notice per trial, even when a later unit is blocked.
    if (trial.unavailable) return false;
    trial.unavailable = { unitId, tip, reviewerId, reason };
    emit(trial, "candidate-unavailable", trial.unavailable);
    return "blocked";
  }
  const reservation = await transact(home, (state, emit) => {
    const trial = state.trials[groupId];
    if (trial?.status !== "open" || trial.pending ||
        !sameOriginal(original, trial.originals[trial.paired.length])) return;
    if (!job?.run) return unavailable(trial, emit, job?.reason ?? "no-candidate");
    trial.pending = { token, pid: process.pid, since: Date.now(), unitId, tip, reviewerId };
    return "reserved";
  });
  if (reservation === "blocked") log("candidate-unavailable", groupId, unitId);
  if (reservation !== "reserved") return false;
  let result;
  const stillOpen = () => readShadowTrials(home).trials[groupId]?.pending?.token === token;
  try { result = await job.run(stillOpen); } catch { /* unknown dispatch outcome, never repeat */ }
  const outcome = await transact(home, (state, emit) => {
    const trial = state.trials[groupId];
    if (trial.pending?.token !== token) return;
    if (!result || result.stopReason) return stop(trial, emit, result?.stopReason ?? "shadow-interrupted", unitId);
    delete trial.pending;
    if (result.unavailable) return unavailable(trial, emit, result.unavailable);
    delete trial.blocked;
    const authoritative = job.authoritative;
    const shadow = { ...result, reviewerId: "shadow-" + token, labels: { "vs.shadow-trial": groupId } };
    const costDelta = authoritative.cost == null || shadow.cost == null ? null : authoritative.cost - shadow.cost;
    const status = authoritative.verdict === shadow.verdict ? "agree" : "disagree";
    trial.paired.push(state.events.length + 1);
    emit(trial, "pair-recorded", { unitId, tip, authoritative, shadow, costDelta, status });
    if (trial.paired.length === 10) {
      trial.status = "complete";
      emit(trial, "trial-complete", { unitId });
    }
    return trial.originals[trial.paired.length];
  });
  if (outcome === "blocked") log("candidate-unavailable", groupId, unitId);
  return outcome === "blocked" ? null : outcome;
}

export async function scanShadowTrials(home, { read = readEarnedTrust, prepare = prepareShadow, log = console.warn } = {}) {
  if (isForbiddenRealHome(home)) return;
  let data;
  try { data = await read(home); } catch { return; }
  const groups = indexSnapshot(data);
  if (!groups) return;
  const asOf = time(data.asOf);
  const ready = await transact(home, (state, emit) => reconcile(state, emit, groups, asOf));
  for (const first of ready ?? []) {
    // Each successful commit returns the next pinned original, at most ten.
    for (let row = first; row; ) row = await pair(home, row, prepare, log);
  }
}

// Only the live server installs this observer. Export clients never launch
// trials directly, and a filtered export cannot supply the trial population.
export function startShadowTrials({ home = vibesquadHome(), subscribe, ...options }) {
  const refresh = target => {
    if (resolve(target) !== resolve(home)) return;
    return scanShadowTrials(home, options).catch(() => (options.log ?? console.warn)("shadow scan failed"));
  };
  const stop = subscribe(refresh);
  return { stop, ready: refresh(home) };
}
