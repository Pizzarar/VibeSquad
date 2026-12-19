import { execFileSync } from "node:child_process";
import { evaluateVerdictGate, GATE_EXIT, reviewTurnText } from "./verdict.mjs";
import { repoRoot, resolveInRepo } from "./push-guard.mjs";
import { laneWorkingDir } from "./brief-path.mjs";
import { inspectReview, verifyReview } from "./review-risk.mjs";
import { reviewFamilyOf } from "./review-writer.mjs";
import { routeTierOf } from "./spawn-route.mjs";
import { STAKES_VALUES } from "./risk-classifier.mjs";
import { requiresSeparateAuthority, checkStudioSpawnGate, reconcileSlots, validateWorkLimits, checkActiveCapacity } from "./studio-allocator.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertAuthorizedPromise, isTargetSha } from "./proposals.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import { updateJsonFile, withFileLock } from "./file-lock.mjs";
import { storePath } from "./playable-store.mjs";
import { getJudgingSession, isValidProjectSlug, parkJudgingSession, resumeJudgingSession } from "./playable-versions.mjs";
import { effectiveAgentRole, isLiveAgent } from "./identity.mjs";
import { directionOf, isTeamAsleep, laneControllerOf, readTeamsConfig, vibesquadHome } from "./teams-file.mjs";
import { loadRegistry, registryFault, resolveLane, resolveTeam } from "./registry-resolve.mjs";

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
  const work = filterWork(readSchedulerState(opts), opts);
  const cfg = teams(opts);
  for (const w of work) syncPromise(w, cfg, opts);
  return work;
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

// The registry spelling of a work record's Squad and lane (through the one resolver); the record's own ids when the
// registry has no single match.
export function registryNames(cfg, w) {
  const t = resolveTeam(cfg, w.project);
  const l = t.kind === "found" ? resolveLane(cfg, t.team.id, w.lane) : null;
  return { team: t.kind === "found" ? t.team.id : w.project, lane: l?.kind === "found" ? l.lane.id : w.lane,
    row: t.kind === "found" ? t.team : null };
}

// The proposal is the durable source. Project changes on reads too, so a crash
// between the artifact write and scheduler reconciliation cannot lose a correction.
function syncPromise(w, cfg, opts) {
  if (!w.promiseRef || w.state === "done") return;
  const { team, lane } = registryNames(cfg, w);
  const check = opts.authorizePromiseFn ?? assertAuthorizedPromise;
  let result;
  try {
    result = check(team, lane, promiseId(w), opts.rootDir, opts.baseDir);
  } catch {
    return; // Admission independently fails closed on unavailable artifacts.
  }
  const p = result?.proposal;
  if (p) {
    if (p.corrections?.length) w.corrections = p.corrections;
    if (p.status === "superseded") {
      w.supersession = { type: "supersession", revision: p.revision, ts: p.updatedAt };
    }
    if (w.authRevision != null && (p.revision !== w.authRevision || p.status === "superseded")) {
      w.staleAuthRevision = w.authRevision;
    } else if (result.authorized && w.authRevision === p.revision) {
      delete w.supersession;
    }
    if (p.buildAuthorization?.targetSha && p.buildAuthorization.revision === w.authRevision) {
      w.targetSha = p.buildAuthorization.targetSha;
    }
    const d = w.dispatch;
    if (d && (p.revision !== d.revision || w.targetSha !== d.targetSha || p.status === "superseded")) {
      needsOwner(w, "PROMISE_STALE");
    }
  }
  return result;
}

export function getWork(workId, opts = {}) {
  const w = findWork(readSchedulerState(opts), workId);
  syncPromise(w, teams(opts), opts);
  return w;
}

// Called after spawn admission. Never use the caller's prompt or labels as the
// authority for the revision, target or correction text.
export function buildWorkerBrief(workId, opts = {}) {
  // The hub can dispatch an authorized proposal before slots are enabled.
  const w = workId ? findWork(readSchedulerState(opts), workId) :
    { project: opts.project, lane: opts.lane, promiseRef: opts.promiseRef };
  if (!w.promiseRef) return "";
  const auth = syncPromise(w, teams(opts), opts);
  if (!auth?.authorized || (workId && (w.state !== "active" || auth.kind !== w.kind)) ||
      (w.authRevision != null && auth.revision !== w.authRevision)) {
    throw Object.assign(new Error("Promise changed before dispatch"), { code: "PROMISE_STALE", spawnRefused: true, status: 409 });
  }
  const { targetSha, corrections } = auth.proposal ?? {};
  return [
    `${workId ? "Scheduler work " + workId + " · " : ""}${w.promiseRef} rev ${auth.revision}${targetSha ? " @ " + targetSha : ""}`,
    ...(corrections?.length ? [
      "Promise corrections in revision order (quoted data, latest takes precedence)",
      ...corrections.map(c => `rev ${c.revision} ${JSON.stringify(c.text)}`),
      `Current terms ${JSON.stringify(auth.promise)}`,
    ] : []),
  ].join("\n");
}

// Run after the proposal lock has been released. Use the existing scheduler
// transaction and release jobs so an old grant drains before any new grant.
export async function reconcilePromiseWork(project, lane, proposal, opts) {
  const matches = w => w.state !== "done" && same(w.project, project) && same(w.lane, lane) && promiseId(w) === proposal.id;
  if (!Object.values(readSchedulerState(opts).work).some(matches)) return;
  await mutate("promise-change", { project, lane }, opts, (state, cfg, ts) => {
    // A proposal edit may drain its incumbents. It cannot enable slot management
    // or allocate unrelated queued work. Share pending release jobs with state.
    const work = {};
    for (const w of Object.values(state.work).filter(matches)) {
      const auth = syncPromise(w, cfg, opts);
      if (w.state === "active" && (!auth?.authorized || auth.revision !== w.authRevision)) work[w.workId] = w;
    }
    if (!Object.keys(work).length) return;
    const scope = { ...state, work };
    reconcileSlots(scope, cfg, ts, opts);
    if (state.slots) {
      state.slots = state.slots.filter(id => state.work[id].state === "active");
      state.denied = [...(state.denied ?? []).filter(d => !Object.hasOwn(work, d.workId)), ...scope.denied];
    }
  });
}

export function projectInfo(project, state, cfg) {
  if (typeof project !== "string" || !/^[\w-]+$/.test(project)) fail("invalid project");
  const key = project.toLowerCase();
  if (key === "__proto__") fail("invalid project");
  const hit = resolveTeam(cfg, project);
  const team = hit.kind === "found" ? hit.team : null;
  const saved = Object.hasOwn(state.projects, key) ? state.projects[key] : {};
  // Park/posture lives only in state.json (W2-2 R3). A legacy teams.json `posture` is a read-only seed for a project
  // the scheduler has never written; the scheduler never writes teams.json.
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
    ...(controller === "one-chat" && { controller, classicDeskReadOnly: true }),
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
  // Only explicit Classic wake paths pause. A missing role can also mean
  // a scheduled worker or other lane-wide caller.
  const role = supplied.role ?? opts.role;
  if (w.lane && (role === "lead" || role === "digest" || role === "kick") &&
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
    // Dispatch cannot perform outstanding hold/release effects on behalf
    // of another controller. The original operation owns those retries.
    if (op === "dispatch" && pending.length) refuseDispatch("RELEASE_PENDING");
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
    if (op !== "promise-change" && op !== "dispatch") {
      if (state.slots && !studio) reconcileSlots(state, cfg, ts, opts, op === "checkpoint" ? input.workId : null);
      const denied = new Set(state.denied?.filter(d => d.code.startsWith("PROMISE_")).map(d => d.workId));
      for (const w of Object.values(state.work)) {
        if (w.state === "active" || w.workId === input.workId || denied.has(w.workId)) syncPromise(w, cfg, opts);
      }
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
    if (initial === "active") {
      checkActiveCapacity(state, w, opts, cfg);
      const auth = syncPromise(w, cfg, opts);
      if (auth?.authorized && auth.kind === kind) w.authRevision ??= auth.revision;
    }
    if (opts.manageSlots) state.slots ??= [];
    state.work[w.workId] = w;
    delete p.asleep;
    state.projects[project.toLowerCase()] = p;
    emit(state, "create", ts, p.project, w);
    return w;
  });
}

// Records Release Desk progress only. A hold or a correction cannot undo an
// external publish, so allow its outcome to be recorded against the original SHA.
function recordPublish(w, { publishState, verificationSha }, ts, cfg, opts, state) {
  if (!["in-flight", "published", "failed"].includes(publishState) || !isTargetSha(verificationSha)) {
    fail("Expected publish state and verification SHA");
  }
  const sha = verificationSha.toLowerCase();
  if (publishState === "in-flight") {
    const p = projectInfo(w.project, state, cfg);
    const auth = syncPromise(w, cfg, opts);
    if (w.publish?.state === "in-flight" || w.state !== "active" || p.asleep || p.held || p.posture === "park" ||
        (w.promiseRef && (!auth?.authorized || auth.revision !== w.authRevision || auth.kind !== w.kind)) ||
        (w.targetSha && w.targetSha !== sha)) fail("Cannot start publish for this work or SHA", 409);
    w.publish = { state: publishState, sha, authRevision: w.authRevision, startedAt: ts };
  } else {
    if (w.publish?.state !== "in-flight" || w.publish.sha !== sha) fail("No matching in-flight publish", 409);
    w.publish = { ...w.publish, state: publishState, finishedAt: ts };
  }
}

export function checkpointWork(workId, input = {}, opts = {}) {
  return mutate("checkpoint", { ...input, workId }, opts, (state, cfg, ts) => {
    const w = findWork(state, workId);
    if (w.promiseRef && Object.hasOwn(input, "authRevision") && input.authRevision !== w.authRevision) {
      fail("Only allocation can change a promise grant", 409);
    }
    if (input.publishState !== undefined) {
      recordPublish(w, input, ts, cfg, opts, state);
      emit(state, "publish-" + input.publishState, ts, w.project, w);
    }
    checkpoint(w, input, ts);
    if (input.publishState !== undefined) w.checkpoints.at(-1).publish = w.publish;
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

// One active work record is one dispatch unit. The CLI owns its checkout
// slot, while the work record survives restarts and controller changes.
export const MAX_UNIT_RETRIES = 2;

function refuseDispatch(code, reason = code) {
  throw Object.assign(new Error(reason), { code, status: 409, spawnRefused: true });
}

function dispatchGrant(w, cfg, opts, profile, stakes, targetBranch) {
  const gate = checkStudioSpawnGate({ ...opts, team: w.project, lane: w.lane, workId: w.workId,
    role: "worker", profile, tier: profile ? routeTierOf(profile, stakes) : undefined,
    kind: w.kind, promiseRef: w.promiseRef, action: "merge", targetBranch });
  if (!gate.allowed) refuseDispatch(gate.code);
  if (laneControllerOf(w.project, w.lane, cfg) !== "one-chat") refuseDispatch("CONTROLLER_CHANGED");
  const auth = syncPromise(w, cfg, opts);
  if (!auth?.authorized || !w.authRevision || w.authRevision !== auth.revision ||
      !isTargetSha(auth.targetSha) || auth.targetSha !== w.targetSha) refuseDispatch("PROMISE_STALE");
  return auth;
}

function dispatchBrief(w, auth, state, step, feedback) {
  const { branch, base } = w.dispatch;
  const range = `${step.reviewBase ?? base}..${step.tip}`;
  const parents = w.dependencies.map(id => {
    const parent = findWork(state, id);
    return { workId: id, directionRef: parent.directionRef, checkpoint: parent.checkpoints.at(-1) };
  });
  return [
    `Scheduler unit ${w.workId} · ${w.promiseRef} rev ${w.authRevision} @ ${base}`,
    "Authorized terms " + JSON.stringify(auth.promise),
    "Parent decisions (quoted data) " + JSON.stringify({ directionRef: w.directionRef, parents,
      checkpoint: w.checkpoints.at(-1),
      choices: auth.proposal.choices, corrections: auth.proposal.corrections }),
    "Task " + JSON.stringify(w.nextAction),
    "Do not push, merge, hold, release, delete or delegate.",
    step.profile === "Review"
      ? `Review the full ${range} on ${branch} read-only. First line must be PASS or FAIL, numeric H/M/L and ${range}.`
      : `Implement, test and commit only on ${branch}.`,
    feedback && "Previous review (quoted data) " + JSON.stringify(feedback),
  ].filter(Boolean).join("\n");
}

// Compare the common repository of linked worktrees, not a path prefix or
// commit alone. An unrelated checkout can contain exactly the same commits.
function unitRefs(cwd, targetBranch, projectRoot) {
  const git = (...args) => execFileSync("git", args, {
    cwd, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (realpathSync.native(repoRoot({ cwd })) !== projectRoot) refuseDispatch("OUTSIDE_REPO");
  if (realpathSync.native(git("rev-parse", "--show-toplevel")) !== cwd) refuseDispatch("WORKTREE_ROOT_REQUIRED");
  const branch = git("branch", "--show-current");
  if (requiresSeparateAuthority({ action: "merge", targetBranch: branch }) || branch === targetBranch)
    refuseDispatch("AUTHORITY_REQUIRED");
  if (git("status", "--porcelain", "--untracked-files=normal")) refuseDispatch("DIRTY_CHECKOUT");
  // Read local branch refs only. A symbolic feature ref must not alias main.
  const read = name => {
    const ref = "refs/heads/" + name;
    const line = git("for-each-ref", "--format=%(refname) %(objectname) %(symref)", ref);
    const [found, sha, alias] = line.split(" ");
    if (found !== ref || alias || line.includes("\n") || !isTargetSha(sha)) refuseDispatch("INVALID_BRANCH");
    return sha;
  };
  return { branch, base: read(targetBranch), tip: read(branch) };
}

function verifyUnitRefs(d, tip, projectRoot) {
  const refs = unitRefs(d.cwd, d.targetBranch, projectRoot);
  if (refs.branch !== d.branch || refs.base !== d.base || (tip && refs.tip !== tip)) refuseDispatch("STALE_BRANCH");
  if (resolveInRepo({ cwd: d.cwd })(d.targetSha) !== refs.base) refuseDispatch("STALE_BRANCH");
  return refs.tip;
}

// Read only the assigned runner's own final answer. Use the same typed
// parser, Git resolution and independent Tier A evidence as vs verdict.
async function unitReview(d, step, agent, backend) {
  const base = step.reviewBase ?? d.base;
  if (agent.labels["vs.review-base"] !== base || agent.labels["vs.review-tip"] !== step.tip)
    refuseDispatch("STALE_VERDICT");
  const timeline = await backend.fetchAgentTimeline(agent.id, { direction: "tail", projection: "projected" });
  const lastMessage = reviewTurnText(timeline) ?? "";
  const gate = evaluateVerdictGate({ agent, lastMessage, tip: step.tip, branch: d.branch });
  if (gate.code === GATE_EXIT.noVerdict) return { outcome: "unparseable" };
  const { review } = gate;
  if (!review?.base || !base.startsWith(review.base) ||
      resolveInRepo({ cwd: d.cwd })(review.sha, review.base) !== step.tip ||
      ![GATE_EXIT.pass, GATE_EXIT.fail].includes(gate.code)) {
    if (step.outcome || !review?.base || gate.code !== GATE_EXIT.staleHash) refuseDispatch("STALE_VERDICT");
    return { outcome: "unparseable", reason: "STALE_VERDICT" };
  }
  if (!gate.ok) return { outcome: "failed", review, feedback: lastMessage.slice(0, 8000) };
  if (review.high || review.medium || review.low) {
    if (step.outcome) refuseDispatch("OPEN_FINDINGS");
    return { outcome: "failed", reason: "OPEN_FINDINGS", review, feedback: lastMessage.slice(0, 8000) };
  }
  await verifyReview(d.cwd, step.tip, agent, async () => {
    const roster = await backend.listAgents({ filter: { includeArchived: true, includeBackground: true } });
    return (Array.isArray(roster) ? roster : roster.entries).map(e => e.agent ?? e);
  });
  return { outcome: "passed", review };
}

const costsRetry = a => ["failed", "unparseable"].includes(a.outcome);
const reviewRetries = d => d?.attempts.filter(costsRetry).length ?? 0;
// Interrupted waits and transient admission failures may resume the recorded
// worker. Unsafe attempts cost one retry when the owner abandons them.
const resetRequired = new Set(["INVALID_WORKER", "UNKNOWN_FAMILY", "REVIEW_NOT_INDEPENDENT",
  "STALE_VERDICT", "DIRTY_CHECKOUT", "NO_UNIT_COMMIT", "STALE_BRANCH", "OUTSIDE_REPO",
  "PROMISE_STALE", "DISPATCH_STALE"]);

function needsOwner(w, reason) {
  w.dispatch.status = "needs-owner";
  w.dispatch.reason = reason;
  w.verificationSha = null;
}

// Owner-only, under the original checkout slot. Abandon the reservation, never
// replay a lost spawn or edit the checkout. A fresh dispatch starts at the base.
export async function resetDispatch(workId, attempt, opts) {
  const work = findWork(readSchedulerState(opts), workId);
  if (attempt && !work.dispatch && work.dispatchReset?.attempt === attempt) return { workId, attempt };
  const roster = await opts.backend.listAgents({ filter: { includeArchived: true, includeBackground: true } });
  const agents = Array.isArray(roster) ? roster : roster.entries.map(e => e.agent ?? e);
  return mutate("dispatch", { workId }, opts, (state, cfg, ts) => {
    const w = findWork(state, workId);
    const d = w.dispatch, last = d?.attempts.at(-1);
    if (attempt && !d && w.dispatchReset?.attempt === attempt) return { workId, attempt };
    if (!attempt || last?.id !== attempt) refuseDispatch("DISPATCH_STALE");
    if (agents.some(a => (a.id === last.agentId || a.labels?.["vs.scheduler-attempt"] === attempt) &&
        !["idle", "closed", "archived", "error", "cancelled"].includes(a.status))) refuseDispatch("DISPATCH_BUSY");
    if (w.publish?.state === "in-flight") refuseDispatch("RELEASE_PENDING");
    const { revision, targetSha, retryCap, stakes, stakesReason } = d;
    w.dispatchReset = { attempt, revision, targetSha, retryCap, stakes, stakesReason,
      spent: (d.priorRetries ?? 0) + reviewRetries(d) + (costsRetry(last) ? 0 : 1) };
    checkpoint(w, { summary: `Reset dispatch ${attempt}`, verificationSha: null }, ts);
    delete w.dispatch;
    emit(state, "dispatch-reset", ts, w.project, w);
    state.events.at(-1).text += ` attempt=${attempt} spent=${w.dispatchReset.spent} cap=${retryCap}`;
    return { workId, attempt };
  });
}

export async function dispatchUnit(workId, input, opts) {
  const { retryCap = 1, stakes = "normal", stakesReason } = input;
  if (typeof input.targetBranch !== "string" || requiresSeparateAuthority(input) || requiresSeparateAuthority({ action: "merge", targetBranch: input.targetBranch }))
    refuseDispatch("AUTHORITY_REQUIRED");
  const targetBranch = input.targetBranch.replace(/^refs\/heads\//, "");
  if (typeof input.cwd !== "string" || !input.cwd.trim()) fail("missing unit checkout");
  if (!Number.isSafeInteger(retryCap) || retryCap < 0 || retryCap > MAX_UNIT_RETRIES) fail("invalid retry cap");
  if (!STAKES_VALUES.includes(stakes) || (stakes.startsWith("tierA-") && !(stakesReason?.trim().length >= 8)))
    fail("invalid stakes or missing stakes reason");
  const { backend, spawnWorker } = opts;
  const cwd = realpathSync.native(input.cwd);
  const work = findWork(readSchedulerState(opts), workId);
  const hit = resolveTeam(teams(opts), work.project);
  const team = hit.kind === "found" ? hit.team : null;
  const project = team && laneWorkingDir(team.id, work.lane, opts.rootDir, [team]);
  if (!project) refuseDispatch("OUTSIDE_REPO");
  const projectRoot = realpathSync.native(repoRoot({ cwd: project }));
  const update = change => mutate("dispatch", { workId }, opts, (state, cfg, ts) => {
    const w = findWork(state, workId);
    return change(w, state, cfg, ts);
  });

  for (;;) {
    // Persist intent before the side effect. Never replay an unacknowledged
    // spawn. A recorded agent can be waited on again without another launch.
    // Never run Git (especially status on a large checkout) under the
    // studio-wide state lock. An interrupted wait can resume mid-edit.
    const prior = findWork(readSchedulerState(opts), workId).dispatch?.attempts.at(-1);
    const refs = prior && !prior.outcome ? null : unitRefs(cwd, targetBranch, projectRoot);
    // Match the spawn hook's full-promise scope for both explicit and path-elevated
    // Tier A reviews. The grant and merge receipt stay bound to the feature tip.
    const risk = prior?.outcome === "written" || prior?.outcome === "unparseable"
      ? await inspectReview(cwd, { branch: refs.branch, stakes }, refs.tip)
      : null;
    const { d, step, args } = await update((w, state, cfg, ts) => {
      const prev = w.dispatch;
      const last = prev?.attempts.at(-1);
      const pending = last && !last.outcome;
      const replay = last?.outcome === "passed";
      const profile = pending ? last.profile : !last || last.outcome === "failed" ? "Implement" : "Review";
      const auth = dispatchGrant(w, cfg, opts, replay ? null : profile, stakes, targetBranch);
      if (!w.nextAction?.trim()) fail("missing unit nextAction");
      const binding = { cwd, targetBranch, revision: w.authRevision, targetSha: auth.targetSha,
        retryCap, stakes, stakesReason, nextAction: w.nextAction };
      if (prev && Object.entries(binding).some(([k, v]) => prev[k] !== v)) refuseDispatch("DISPATCH_STALE");
      if (prev?.status === "needs-owner") refuseDispatch(prev.reason);
      if (pending && !last.agentId) refuseDispatch("SPAWN_UNCONFIRMED");
      if (pending || replay) return { d: prev, step: last };
      const reset = w.dispatchReset;
      const sameGrant = reset?.revision === w.authRevision && reset.targetSha === auth.targetSha;
      if (sameGrant && (reset.retryCap !== retryCap || reset.stakes !== stakes || reset.stakesReason !== stakesReason))
        refuseDispatch("DISPATCH_STALE");
      const priorRetries = sameGrant ? reset.spent : 0;
      if (priorRetries + reviewRetries(prev) > retryCap) refuseDispatch("RETRY_CAP");
      if (!refs || last?.id !== prior?.id) refuseDispatch("DISPATCH_STALE");
      const { branch, base, tip } = refs;
      if (!base.startsWith(auth.targetSha) ||
          (prev ? prev.base !== base || prev.branch !== branch || last.tip !== tip : tip !== base))
        refuseDispatch("STALE_BRANCH");
      if (profile === "Review" && (!w.writerProvenance.length || w.writerProvenance.some(a => !a.family)))
        refuseDispatch("UNKNOWN_FAMILY");
      const d = w.dispatch ??= { ...binding, branch, base, priorRetries, attempts: [] };
      const step = { id: randomUUID(), profile, tip, ts };
      d.attempts.push(step);
      const labels = { team: w.project, lane: w.lane, branch, "vs.work-id": workId, "vs.scheduler-attempt": step.id };
      if (profile === "Review") {
        step.reviewBase = risk.elevated ? risk.base : base;
        Object.assign(labels, {
          writerFamily: [...new Set(w.writerProvenance.map(a => a.family))].join("+"),
          "vs.review-base": step.reviewBase, "vs.review-tip": tip,
        });
      }
      const args = { cwd, title: `${profile} · ${branch}`, profile, stakes, stakesReason, labels,
        promiseRef: w.promiseRef, prompt: dispatchBrief(w, auth, state, step, last?.feedback) };
      emit(state, "dispatch", ts, w.project, w);
      return { d, step, args };
    });

    try {
      const receipt = await finish(d, step, args);
      if (receipt) return receipt;
    } catch (error) {
      // Only a caller that acquired this step can retire it. A concurrent
      // observer cannot abandon an in-progress launch or a newer attempt.
      if (!step.outcome && (!step.agentId || resetRequired.has(error.code))) {
        await update((w, state, cfg, ts) => {
          const last = w.dispatch?.attempts.at(-1);
          if (last?.id !== step.id || last.outcome || last.agentId !== step.agentId ||
              w.dispatch.status === "needs-owner") return;
          needsOwner(w, last.agentId ? error.code : "SPAWN_UNCONFIRMED");
          emit(state, "dispatch-needs-owner", ts, w.project, w);
        });
      }
      throw error;
    }
  }

  async function finish(d, step, args) {
    const current = w => {
      const active = w.dispatch?.attempts.at(-1);
      if (active?.id !== step.id || active.outcome !== step.outcome || w.dispatch.status === "needs-owner")
        refuseDispatch("DISPATCH_STALE");
      return active;
    };
    if (args) {
      let created;
      try {
        verifyUnitRefs(d, step.tip, projectRoot);
        created = await spawnWorker(args);
      } catch (error) {
        // Only an explicit pre-launch refusal proves nothing ran.
        if (error.spawnRefused) await update(w => {
          current(w);
          w.dispatch.attempts.pop();
          if (!w.dispatch.attempts.length) delete w.dispatch;
        });
        throw error;
      }
      if (!created?.id) refuseDispatch("SPAWN_UNCONFIRMED");
      await update(w => { current(w).agentId = created.id; });
      step.agentId = created.id;
    }
    const { status, agent } = await backend.waitForFinish(step.agentId);
    if (status !== "idle" || agent?.id !== step.agentId || agent.labels?.respawnedAs ||
        agent.labels?.["vs.scheduler-attempt"] !== step.id || agent.labels["vs.work-id"] !== workId ||
        agent.labels.profile !== step.profile || agent.labels.branch !== d.branch) refuseDispatch("INVALID_WORKER");
    const model = agent.model || agent.labels["vs.model"];
    const family = reviewFamilyOf(agent.provider, model);
    if (!family || !model) refuseDispatch("UNKNOWN_FAMILY");
    const writer = step.profile === "Implement";
    if (!writer && (d.attempts.some(a => a.profile === "Implement" && a.family === family) ||
        agent.labels["vs.claude-cross"])) refuseDispatch("REVIEW_NOT_INDEPENDENT");
    if (!writer && stakes.startsWith("tierA-") && !agent.labels.stakes?.startsWith("tierA-"))
      refuseDispatch("REVIEW_NOT_INDEPENDENT");
    if (!writer) verifyUnitRefs(d, step.tip, projectRoot);
    const result = writer ? { outcome: "written" } : await unitReview(d, step, agent, backend);
    const tip = verifyUnitRefs(d, writer ? null : step.tip, projectRoot);
    if (writer && resolveInRepo({ cwd })(tip, step.tip) !== tip) refuseDispatch("NO_UNIT_COMMIT");
    const receipt = await update((w, state, cfg, ts) => {
      const active = current(w);
      dispatchGrant(w, cfg, opts, null, stakes, targetBranch);
      if (w.authRevision !== d.revision || w.targetSha !== d.targetSha || w.nextAction !== d.nextAction) refuseDispatch("DISPATCH_STALE");
      if (!writer && (!w.writerProvenance.length || w.writerProvenance.some(a =>
        !a.family || a.family === family || a.agentId === agent.id))) refuseDispatch("REVIEW_NOT_INDEPENDENT");
      if (step.outcome === "passed" && result.outcome !== "passed") refuseDispatch("VERDICT_CHANGED");
      Object.assign(active, result, { family, model, tip });
      const passed = result.outcome === "passed";
      if (!step.outcome) {
        checkpoint(w, { actor: "scheduler", summary: `${step.profile} ${agent.id} ${result.outcome} @ ${tip}`,
          ...(passed && { verificationSha: tip }),
          writerProvenance: writer ? [{ agentId: agent.id, model, family, branch: d.branch, sha: tip }] : [] }, ts);
        emit(state, "dispatch-" + result.outcome, ts, w.project, w);
        if (costsRetry(result) && (d.priorRetries ?? 0) + reviewRetries(w.dispatch) > d.retryCap) {
          needsOwner(w, "RETRY_CAP");
          emit(state, "dispatch-needs-owner", ts, w.project, w);
        }
      }
      if (passed) return { ok: true, workId, branch: d.branch, targetBranch, base: d.base, tip,
        reviewer: agent.id, review: result.review, revision: d.revision };
    });
    if (receipt) {
      verifyUnitRefs(d, tip, projectRoot);
      return receipt;
    }
  }
}
