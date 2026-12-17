import { reconcileSlots, validateWorkLimits, checkActiveCapacity } from "./studio-allocator.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "./brief-write.mjs";
import { updateJsonFile, withFileLock } from "./file-lock.mjs";
import { storePath } from "./playable-store.mjs";
import { getJudgingSession, isValidProjectSlug, parkJudgingSession, resumeJudgingSession } from "./playable-versions.mjs";
import { effectiveAgentRole, isLiveAgent } from "./identity.mjs";
import { isTeamAsleep, laneControllerOf, patchTeamsRegistryAsync, readTeamsConfig, vibesquadHome } from "./teams-file.mjs";

const home = opts => resolve(opts.homeDir || vibesquadHome());
const stateFile = opts => join(home(opts), "studio-scheduler", "state.json");
const privateTeamsFile = opts => home(opts) !== vibesquadHome() ? join(home(opts), "teams.json") : undefined;
export const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const hex = () => randomBytes(3).toString("hex");
export const createWorkId = () => `wrk_${Date.now().toString(36)}_${hex()}`;
const promiseId = w => w.promiseRef?.slice("proposal:".length) ?? "-";
export const formatWorkLogTag = w => `promise=${promiseId(w)} kind=${w.kind} work=${w.workId}`;

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (e) {
    if (e.code === "ENOENT") return fallback;
    if (e instanceof SyntaxError) throw new Error("Unreadable scheduler or team registry", { cause: e });
    throw e;
  }
}

export function teams(opts) {
  const file = privateTeamsFile(opts);
  return opts.teamsConfig ?? (file ? readJson(file, {}) : readTeamsConfig(opts.rootDir));
}

export function readSchedulerState(opts = {}) {
  return readJson(stateFile(opts), { projects: {}, work: {}, events: [], opLog: {}, opOrder: [], pending: {} });
}

export function listWork(opts = {}) {
  return filterWork(readSchedulerState(opts), opts);
}

export function listWakeWork(opts = {}) {
  return filterWork(wakeState(opts), opts);
}

function filterWork(state, opts) {
  return Object.values(state.work).filter(w =>
    (!opts.project || same(w.project, opts.project)) && (!opts.lane || same(w.lane, opts.lane)));
}

export function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function findWork(state, workId) {
  if (typeof workId !== "string" || !Object.hasOwn(state.work, workId)) fail("unknown workId", 404);
  return state.work[workId];
}

export const getWork = (workId, opts = {}) => findWork(readSchedulerState(opts), workId);

export function projectInfo(project, state, cfg) {
  if (typeof project !== "string" || !/^[\w-]+$/.test(project)) fail("invalid project");
  const key = project.toLowerCase();
  if (key === "__proto__") fail("invalid project");
  const team = cfg.teams?.find(t => same(t.id, project));
  const saved = Object.hasOwn(state.projects, key) ? state.projects[key] : {};
  return {
    project: team?.id ?? project, posture: team?.posture ?? "maintain", held: false,
    parkedAt: null, resumedAt: null, heldAt: null, ...saved, asleep: isTeamAsleep(project, cfg),
  };
}

export function schedulerStatus(opts = {}) {
  const { projects, work, events, pending } = readSchedulerState(opts);
  const cfg = teams(opts);
  const ids = opts.project ? [opts.project] : [...Object.keys(projects), ...(cfg.teams ?? []).map(t => t.id)];
  const controller = opts.project && opts.lane && laneControllerOf(opts.project, opts.lane, cfg);
  return {
    ...(controller && { controller, classicDeskReadOnly: controller === "one-chat" }),
    projects: Object.fromEntries(ids.map(id => [id.toLowerCase(), projectInfo(id, { projects }, cfg)])),
    work: Object.values(work).filter(w => !opts.project || same(w.project, opts.project)),
    events: events.filter(e => !opts.project || same(e.project, opts.project)), pending,
  };
}

export function isProjectHeld(project, opts = {}) {
  return projectInfo(project, opts.state ?? readSchedulerState(opts), teams(opts)).held;
}

// Hot paths (usage events, idle kicks and watches) share a read-only snapshot.
// Atomic replacement changes the inode even for writes in the same millisecond.
let lastWakeState;
export function wakeState(opts = {}) {
  try {
    const file = stateFile(opts);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat) {
      const key = [file, stat.ino, stat.mtimeMs, stat.size].join(":");
      if (lastWakeState?.key === key) return lastWakeState.state;
      const state = readSchedulerState(opts);
      if (state?.projects && state.work && Object.values(state.projects).every(p => p && typeof p === "object") &&
          Object.values(state.work).every(w => w && typeof w.project === "string" &&
            (w.checkpoints == null || Array.isArray(w.checkpoints)))) {
        lastWakeState = { key, state };
        return state;
      }
    }
  } catch {
    // Wake paths are best effort. Mutations still read strictly and never overwrite corrupt data.
  }
  return { projects: {}, work: {} };
}

// Untagged lane wakes can still serve independent work. A held item alone must not wake the lane.
export function isWorkWakeBlocked(work, opts = {}) {
  const state = opts.state ?? wakeState(opts);
  const supplied = typeof work === "string" ? findWork(state, work) : work;
  const current = Object.hasOwn(state.work, supplied.workId) ? state.work[supplied.workId] : null;
  const w = current && (!supplied.project || same(supplied.project, current.project)) ? current : supplied;
  if (!w.project) return false;
  let p, cfg;
  try {
    cfg = teams(opts);
    p = projectInfo(w.project, state, cfg);
  } catch { return false; } // Legacy team labels may not be valid scheduler project ids.
  if (p.held || p.asleep || p.posture === "park") return true;
  // Lead and digest notifications wake a lane. A WF1 worker's own work and
  // checkpoints remain live, including during a controller switch.
  const role = supplied.role ?? opts.role;
  if (w.lane && (role === "lead" || role === "digest" || role === "kick" || (!role && !w.workId)) &&
      laneControllerOf(w.project, w.lane, cfg) === "one-chat") return true;
  if (w.workId) return ["held", "parked", "done", "blocked", "evidence-ready"].includes(w.state);
  const items = Object.values(state.work).filter(x => same(x.project, w.project) && (!w.lane || same(x.lane, w.lane)));
  return items.some(x => x.state === "held") && !items.some(x => ["active", "queued"].includes(x.state));
}

function updatePosition(w, input, ts) {
  for (const field of ["nextAction", "lastPlayableRef", "directionRef", "verificationSha"]) {
    if (input[field] != null && typeof input[field] !== "string") fail("invalid " + field);
    if (Object.hasOwn(input, field) || !Object.hasOwn(w, field)) w[field] = input[field] ?? null;
  }
  if (input.authRevision != null && !["number", "string"].includes(typeof input.authRevision)) fail("invalid authRevision");
  if (Object.hasOwn(input, "authRevision")) w.authRevision = input.authRevision ?? null;
  const writers = input.writerProvenance ?? [];
  if (!Array.isArray(writers)) fail("invalid writerProvenance");
  for (const writer of writers) {
    if (!writer || typeof writer.agentId !== "string" || !writer.agentId) fail("missing writer agentId");
    const { agentId, model = null, family = null, branch = null, sha = null } = writer;
    if ([model, family, branch, sha, writer.ts].some(v => v != null && typeof v !== "string")) fail("invalid writer fields");
    w.writerProvenance.push({ agentId, model, family, branch, sha, ts: writer.ts ?? ts });
  }
  w.updatedAt = ts;
}

export function checkpoint(w, input, ts) {
  updatePosition(w, input, ts);
  const { nextAction, lastPlayableRef, directionRef, verificationSha } = w;
  if (input.summary != null && typeof input.summary !== "string") fail("invalid summary");
  if (input.actor != null && typeof input.actor !== "string") fail("invalid actor");
  w.checkpoints.push({
    id: `cp_${Date.now().toString(36)}_${hex()}`, ts, summary: input.summary ?? "",
    nextAction, lastPlayableRef, directionRef, verificationSha, actor: input.actor ?? "owner",
  });
}

async function releaseWorkers({ project, workId, event }, backend, work) {
  for (const a of await backend.listAgents()) {
    const l = a.labels ?? {};
    if (!same(l.team, project) || !isLiveAgent(a) || effectiveAgentRole(a) !== "worker") continue;
    // A work-level hold cannot cancel a sibling's workers in the same lane.
    if (workId && l["vs.work-id"] !== workId) {
      if (l["vs.work-id"] || !same(l.lane, work.lane) || !work.writerProvenance.some(w => w.agentId === a.id)) continue;
    }
    await backend.cancelAgent(a.id);
    await backend.updateAgent(a.id, { labels: { "vs.scheduler-release": event } });
    await backend.archiveAgent(a.id);
  }
}

async function syncJudging({ project, event, judging }, opts) {
  // Scheduling a project without a playable build must not create a versions store.
  if (!isValidProjectSlug(project) || !statSync(storePath(project, "versions", opts), { throwIfNoEntry: false })) return;
  if (event === "resume") return resumeJudgingSession(project, opts);
  const { contextRefs } = getJudgingSession(project, opts);
  return parkJudgingSession(project, { ...judging, contextRefs: [...contextRefs, ...judging.contextRefs] }, opts);
}

// Serialize retries per project, never across projects. A concurrent caller may
// have already drained this job and committed another before we take the lock.
async function finishPending(file, projectKey, jobId, opts) {
  await withFileLock(file + "." + projectKey, async lock => {
    const state = readSchedulerState(opts);
    const job = state.pending[projectKey];
    if (!job || job.id !== jobId) return;
    const markCompleted = (effect, error = null) => updateJsonFile(file, current => {
      lock.assertOwned();
      const pending = current.pending[projectKey];
      if (!pending || pending.id !== jobId) return;
      if (error) {
        const entry = Object.values(current.opLog).find(op => op.jobs?.includes(jobId));
        if (entry) entry.error = { code: error.code, message: error.message, status: error.status };
      }
      delete pending[effect];
      if (!pending.mirror && !pending.release && !pending.judging) delete current.pending[projectKey];
    });
    if (job.mirror) {
      const result = await patchTeamsRegistryAsync({ op: "setTeamPosture", teamId: job.project, posture: job.posture },
        opts.rootDir, privateTeamsFile(opts));
      // A project may be scheduled before it has a team entry. Never invent a registry row.
      if (result.status !== 200 && result.status !== 404) fail(result.body.error, result.status);
      await markCompleted("mirror");
    }
    if (job.release) {
      for (const effect of job.effects ?? [job]) {
        if (opts.releaseWorkersFn) await opts.releaseWorkersFn(effect);
        else if (opts.backend) await releaseWorkers(effect, opts.backend, state.work[effect.workId]);
        else fail("worker release unavailable", 503);
        if (job.effects) await updateJsonFile(file, current => {
          lock.assertOwned();
          const pending = current.pending[projectKey];
          if (pending?.id === jobId) pending.effects.shift();
        });
      }
      await markCompleted("release");
    }
    if (job.judging) {
      try {
        await syncJudging(job, opts);
      } catch (err) {
        // A bad cursor or version cannot be fixed by replaying the same input.
        // Leave transient store failures pending, but allow a corrected park.
        if (["INVALID_REVIEW_POSITION", "INVALID_VERSION_ID", "VERSION_NOT_FOUND", "VERSION_NOT_READY"].includes(err.code)) {
          err.status = 400;
          await markCompleted("judging", err);
        }
        throw err;
      }
      await markCompleted("judging");
    }
  }, { staleMs: Infinity }); // Runner calls can exceed the stale timeout. Dead owners are still reaped.
}

function requestFingerprint(op, { idempotencyKey, ...args }) {
  const canonical = JSON.stringify([op, args], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

export async function mutate(op, input, opts, change, studio = false) {
  const key = input.idempotencyKey;
  if (key != null && (typeof key !== "string" || !key.trim() || key.length > 256)) fail("invalid idempotencyKey");
  const fingerprint = key && requestFingerprint(op, input);
  const appendLog = opts.appendLog ?? (await import("./brainstorm.mjs")).appendVsLogEntry;
  const file = stateFile(opts);
  function commit(lock) {
    const state = readSchedulerState(opts);
    const prior = key && Object.hasOwn(state.opLog, key) ? state.opLog[key] : null;
    if (prior && (prior.op !== op || prior.fingerprint !== fingerprint)) {
      throw Object.assign(new Error("idempotencyKey already used for a different request"),
        { status: 409, code: "IDEMPOTENCY_CONFLICT" });
    }
    const target = input.workId != null ? findWork(state, input.workId) : input;
    const project = target.project;
    if ((!studio || project != null) && typeof project !== "string") fail("invalid project");
    const projectKey = project?.toLowerCase();
    // A studio operation can affect several projects. Replays retry just their
    // own outstanding effects, even when the originating project differs.
    const pending = Object.entries(state.pending).filter(([k, job]) =>
      prior ? (prior.jobs?.includes(job.id) ?? k === projectKey) : k === projectKey || (studio && job.effects));
    if (pending.length) return { jobs: pending, retry: true };
    if (prior?.error) throw Object.assign(new Error(prior.error.message), prior.error);
    if (prior) return { result: prior.result };
    const start = state.events.length;
    const cfg = teams(opts);
    // The owner scheduler API manages slots. Only its lane-scoped Desk writes
    // are fenced here, never WF1's internal checkpoint or allocation path.
    if (opts.manageSlots && op !== "hold" && target.lane &&
        laneControllerOf(project, target.lane, cfg) === "one-chat") {
      fail("Classic Desk is read-only for this lane except for holds", 409);
    }
    const ts = new Date(typeof opts.now === "function" ? opts.now() : opts.now ?? Date.now()).toISOString();
    const result = change(state, cfg, ts);
    if (state.slots && !studio) {
      reconcileSlots(state, cfg, ts, opts, op === "checkpoint" ? input.workId : null);
    }
    const jobs = Object.entries(state.pending).filter(([, job]) => job.fresh);
    for (const [, job] of jobs) delete job.fresh;
    if (key) {
      const entry = { op, fingerprint, result, jobs: jobs.map(([, job]) => job.id) };
      Object.defineProperty(state.opLog, key, { value: entry, enumerable: true, configurable: true });
      state.opOrder.push(key);
      if (state.opOrder.length > 256) delete state.opLog[state.opOrder.shift()];
    }
    const events = state.events.slice(start);
    state.events = state.events.slice(-2000);
    const data = JSON.stringify(state) + "\n";
    lock.assertOwned();
    writeFileAtomic(file, data);
    return { result, events, jobs };
  }

  // Drain an earlier failed job before applying a new mutation to the same project.
  // Re-read under the state lock after every drain so unrelated writes are preserved.
  for (;;) {
    const { result, events, jobs, retry } = await withFileLock(file, commit);
    for (const e of events ?? []) {
      try {
        appendLog({ type: "metric", teamId: e.project, laneId: e.lane, agent: "scheduler", text: e.text }, { homeDir: home(opts) });
      } catch (err) { console.warn("scheduler metric failed", err.message); }
    }
    const completed = await Promise.allSettled((jobs ?? []).map(([k, job]) => finishPending(file, k, job.id, opts)));
    const failure = completed.find(r => r.status === "rejected");
    if (failure) throw failure.reason;
    if (!retry) return result;
  }
}

export function emit(state, event, ts, project, w) {
  const prefix = `event=${event} ts=${ts} project=${project}`;
  const lifecycle = ["park", "resume", "hold", "unhold"].includes(event);
  const text = !w ? prefix : lifecycle
    ? `${prefix} work=${w.workId} promise=${promiseId(w)} kind=${w.kind}`
    : `${prefix} ${formatWorkLogTag(w)}`;
  state.events.push({ event, ts, project, workId: w?.workId ?? null, lane: w?.lane ?? project, text });
}

export function createWork(input, opts = {}) {
  return mutate("create", input, opts, (state, cfg, ts) => {
    const { project, lane, kind, promiseRef = null, dependencies = [], state: initial = "queued" } = input;
    const p = projectInfo(project, state, cfg);
    if (typeof lane !== "string" || !/^[\w-]+$/.test(lane)) fail("invalid lane");
    if (!["deliver", "explore"].includes(kind)) fail("invalid kind");
    if (promiseRef !== null && (typeof promiseRef !== "string" || !/^proposal:[\w.-]+$/.test(promiseRef))) fail("invalid promiseRef");
    if (!Array.isArray(dependencies) || dependencies.some(d => typeof d !== "string")) fail("invalid dependencies");
    if (!["queued", "active", "blocked", "held", "parked", "evidence-ready", "done"].includes(initial)) fail("invalid state");
    if (initial === "active" && (p.asleep || p.held || p.posture === "park")) fail("project cannot wake", 409);
    if (input.workId != null) fail("workId is server assigned");
    let workId = createWorkId();
    while (Object.hasOwn(state.work, workId)) workId = createWorkId();
    const w = {
      workId, project: p.project, lane, kind, promiseRef, authRevision: null, dependencies,
      checkpoints: [], writerProvenance: [], state: initial, displacedBy: null, displacedAt: null,
      createdAt: ts, parkedAt: initial === "parked" ? ts : null, resumedAt: null, heldAt: initial === "held" ? ts : null,
    };
    validateWorkLimits(input);
    if (input.maintenance === true) w.maintenance = true;
    if (input.deadlineAt) w.deadlineAt = input.deadlineAt;
    if (input.spendingLimit) w.spendingLimit = input.spendingLimit;
    updatePosition(w, input, ts);
    if (initial === "active") checkActiveCapacity(state, w, opts, cfg);
    if (opts.manageSlots) state.slots ??= [];
    state.work[w.workId] = w;
    delete p.asleep;
    state.projects[project.toLowerCase()] = p;
    emit(state, "create", ts, p.project, w);
    return w;
  });
}

export function checkpointWork(workId, input = {}, opts = {}) {
  return mutate("checkpoint", { ...input, workId }, opts, (state, cfg, ts) => {
    const w = findWork(state, workId);
    checkpoint(w, input, ts);
    emit(state, "checkpoint", ts, w.project, w);
    return w;
  });
}

function transition(action, input, opts) {
  return mutate(action, input, opts, (state, cfg, ts) => {
    const target = input.workId != null ? findWork(state, input.workId) : null;
    if (target && (!["hold", "unhold"].includes(action) || (input.project != null && !same(target.project, input.project)))) {
      fail("invalid work target");
    }
    if (input.reason != null && typeof input.reason !== "string") fail("invalid reason");
    const p = projectInfo(target?.project ?? input.project, state, cfg);
    const project = p.project;
    const posture = action === "resume" ? (input.posture ?? "maintain") : input.posture;
    const mirror = action === "posture" || action === "resume";
    let event = action;
    if (mirror) {
      if (!["push", "maintain", "park"].includes(posture) || (action === "resume" && posture === "park")) fail("invalid posture");
      if (posture === "park") {
        event = "park";
        p.parkedAt = ts;
      } else if (p.posture === "park" || action === "resume") {
        event = "resume";
        p.resumedAt = ts;
        if (action === "resume") p.held = false;
      }
      p.posture = posture;
    } else if (!target) {
      p.held = action === "hold";
      if (p.held) p.heldAt = ts;
      else p.resumedAt = ts;
    }
    const release = event === "hold" || event === "park";
    const items = target ? [target] : Object.values(state.work).filter(w =>
      same(w.project, project) && (w.state === "active" || (event === "resume" && w.state === "parked")));
    for (const w of items) {
      if (release) {
        if (target && !["active", "queued", "blocked", "held"].includes(w.state)) fail("work cannot be held", 409);
        checkpoint(w, { summary: input.reason || event, actor: "scheduler" }, ts);
        if (event === "park") {
          w.state = "parked";
          w.parkedAt = ts;
        } else {
          w.heldAt = ts;
          if (target && w.state !== "held") {
            w.beforeHold = w.state;
            w.state = "held";
          }
        }
      } else if (event === "resume" || event === "unhold") {
        if (target && w.state !== "held") fail("work is not held", 409);
        if (target || w.state === "parked") {
          w.state = w.beforeHold === "blocked" ? "blocked" : "queued";
          delete w.beforeHold;
        }
        w.updatedAt = w.resumedAt = ts;
      }
      emit(state, event, ts, project, w);
    }
    if (!items.length) emit(state, event, ts, project);
    delete p.asleep;
    state.projects[project.toLowerCase()] = p;
    if (mirror || (release && (opts.backend || opts.releaseWorkersFn))) {
      const judging = event === "park" ? {
        contextRefs: Object.values(state.work)
          .filter(w => same(w.project, project) && w.state === "parked")
          .flatMap(w => [`work:${w.workId}`, w.promiseRef].filter(Boolean)),
        reviewPosition: input.reviewPosition, extraVersionIds: input.extraVersionIds,
      } : event === "resume" ? {} : undefined;
      state.pending[project.toLowerCase()] = { judging, fresh: true, id: randomUUID(), event, project, posture: p.posture, workId: target?.workId ?? null,
        mirror, release: release && Boolean(opts.backend || opts.releaseWorkersFn) };
    }
    return target ?? p;
  });
}

export const setProjectPosture = (input, opts = {}) => transition("posture", input, opts);
export const parkProject = (input, opts = {}) => setProjectPosture({ ...input, posture: "park" }, opts);
export const resumeProject = (input, opts = {}) => transition("resume", input, opts);
export const holdHere = (input, opts = {}) => transition("hold", input, opts);
export const unhold = (input, opts = {}) => transition("unhold", input, opts);

// The work lifecycle is also available through the scheduler entry point.
export { allocateSlots, studioSlots, setStudioCaps, markWorkBlocked, unblockWork, markExploreEvidenceReady,
  recordOwnerReaction, recordWorkSpend } from "./studio-allocator.mjs";
