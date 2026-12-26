// Feature waves F1 (docs/PLAN_FEATURE_WAVES_1222.md): the server-side wave loop. One ordered wave per project, run one
// unit at a time: create the unit's work record and clean worktree at the integration tip, dispatchUnit it, and on a
// passed receipt fast-forward `integration/<wave>` to the unit tip. The loop has no push, release, delete, rebase or
// master verb. Units without an owner ok wait (`waiting-ok`), units whose named branch is not merged yet wait
// (`waiting-merge`); a unit that fails twice is parked, one that needs a decision goes to needs-owner, and the loop moves
// on. Authority is the project's controller-run id (F2): a missing or replaced id stops the tick (CONTROLLER_STALE).
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "./brief-write.mjs";
import { FILE_LOCK_STALE_MS, isFileLockError, LOCK_TIMEOUT, processStart, withFileLock } from "./file-lock.mjs";
import { localTokenPath, readLocalToken } from "./local-token.mjs";
import { recordWorkSpend, requiresSeparateAuthority } from "./studio-allocator.mjs";
import {
  assertRunId, assertWaveStoreReady, assertWaveWorkNotRunning, assertWaveWorkPromise, checkWaveStoreReady, createWork, dispatchUnit,
  getWaveMigrationStatus, getWork, listWork, mutateWave, mutateWaveUnitOk, ownerOkValid, privateTeamsFile, projectPause,
  readSchedulerState, registryNames, resetWaveUnitEpoch, retireWaveWorkInState, retireWork, retryPendingSpawnCancel, setControllerRun,
  signWaveOwnerOk, storedRunId, teams, WAVE_OWNER_OK_REFUSAL,
} from "./studio-scheduler.mjs";
import { draftWavePromise } from "./proposals.mjs";
import { laneControllerOf, patchTeamsRegistryAsync, planTeamsPatch, vibesquadHome } from "./teams-file.mjs";
import { briefRefOk, laneWorkingDir } from "./brief-path.mjs";
import { repoRoot } from "./push-guard.mjs";
import { resolveTeam } from "./registry-resolve.mjs";
import { createManagedWorktreeAsync, linkNodeModulesAsync } from "./team-worktrees.mjs";

export const WAVE_LANE = "feature-wave";
/** A unit whose dispatch fails this many times in a row is parked; the loop moves on. */
export const WAVE_MAX_FAILURES = 2;
const MAX_UNITS = 50;
const MAX_EVENTS = 200;
const QUOTE_MAX = 2000;
const SHA_RE = /^[0-9a-f]{40}$/;
/**
 * Per-call git timeout for the integration merge, which runs under the scheduler state lock (three git calls). Lock
 * staleness is judged by the waiter with its own staleMs (every other state writer uses FILE_LOCK_STALE_MS), so the
 * whole merge must finish well inside that: 3 x this < FILE_LOCK_STALE_MS. The holder re-checks ownership after the
 * merge anyway (MERGE_LOCK_LOST).
 */
export const MERGE_GIT_TIMEOUT_MS = Math.floor(FILE_LOCK_STALE_MS / 4);
const TERMINAL = new Set(["merged", "parked", "needs-owner"]);
const NAME_RE = /^[A-Za-z0-9][\w.-]{0,63}$/;
const BRANCH_RE = /^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/;
// dispatchUnit refusals that need an owner decision, never another automatic try.
const NEEDS_OWNER = new Set(["STALE_BRANCH", "AUTHORITY_REQUIRED", "OUTSIDE_REPO", "WORKTREE_ROOT_REQUIRED",
  "DIRTY_CHECKOUT", "INVALID_BRANCH", "PROMISE_STALE", "DISPATCH_STALE", "UNKNOWN_FAMILY", "REVIEW_NOT_INDEPENDENT",
  "INVALID_WORKER", "NO_UNIT_COMMIT", "SPAWN_UNCONFIRMED", "STALE_VERDICT", "OPEN_FINDINGS", "VERDICT_CHANGED",
  "RELEASE_PENDING", "DISPATCH_BUSY", "WAVE_EPOCH_MISSING"]);
// Refusals that mean this tick has no authority (or no room) left: stop the tick, leave the unit as it is.
// LANE_NOT_OPEN (idea-3418): the wave never opened its lane (created before idea-3408, or its open failed); only
// `vs scheduler wave start` opens it, never a tick.
const STOP_TICK = new Set(["CONTROLLER_STALE", "CONTROLLER_CHANGED", "LANE_NOT_OPEN", "SPEND_CAP",
  "WAVE_WORK_SUPERSEDED", "WAVE_EPOCH_STALE", "WAVE_SPAWN_UNSETTLED",
  "WAVE_MIGRATION_FAILED", "WAVE_STORE_CONFLICT", "WAVE_MIGRATION_REQUIRED",
  "INTEGRATION_BRANCH_CHECKED_OUT", "MERGE_GUARD_COLLISION", "MERGE_IN_PROGRESS",
  "INTEGRATION_FOREIGN", "INTEGRATION_REF_UNREADABLE", "MERGE_AUTHORITY_MOVED", "MERGE_TXN_ABORTED",
  "MERGE_TIMEOUT", "MERGE_GIT_ERROR",
  "BOOT_ID_REQUIRED", "waiting-ok"]);
/** Owner-facing hint per tick stop reason (status / CLI rendering). */
export const STOP_HINTS = Object.freeze({
  LANE_NOT_OPEN: "the wave lane was never opened; run vs scheduler wave start <project>",
  CONTROLLER_CHANGED: "the wave lane left one-chat (set-lane / revert-all); run vs scheduler wave start <project> to reopen",
  CONTROLLER_STALE: "the bound controller-run id is gone or replaced; run vs scheduler wave start <project>",
  WAVE_MIGRATION_FAILED: "wave state migration failed at boot; inspect the legacy waves/<project>.json file and restart the server",
  WAVE_STORE_CONFLICT: "legacy waves/<project>.json disagrees with state.waves; resolve the conflict before resuming",
  WAVE_MIGRATION_REQUIRED: "legacy waves/<project>.json has not been migrated yet; boot the server to migrate it first",
  WAVE_SPAWN_UNSETTLED: "a late or unsettled wave agent is still pending cancel; retry tick once the agent is cancelled or gone",
  INTEGRATION_BRANCH_CHECKED_OUT: "the integration branch is checked out in a worktree; switch or remove that worktree before merging",
  MERGE_GUARD_COLLISION: "merge guard commit collided with a previous or active guard; retry merge",
  MERGE_IN_PROGRESS: "a mergeIntent is still open for this unit; reconcile or inspect before retrying",
  INTEGRATION_FOREIGN: "integration branch moved to an unexpected commit outside this wave; inspect before resuming",
  INTEGRATION_REF_UNREADABLE: "integration branch ref could not be read; inspect repository state before resuming",
  MERGE_AUTHORITY_MOVED: "integration ref moved to unit tip while authority moved; inspect and reset or re-ok",
  MERGE_TIMEOUT: "git timed out during the integration merge; inspect repo health and retry tick",
  MERGE_GIT_ERROR: "git failed during the integration merge; inspect repo health and retry tick",
  BOOT_ID_REQUIRED: "merge requires a valid server.lock bootId; run wave ticks through the locked server",
  "waiting-ok": "unit owner ok is missing or stale; run vs scheduler wave ok <project> <unit>",
});

export const WAVE_GUARD_REF_PREFIX = "refs/vibesquad/wave-guard/";
export const waveGuardRef = project => WAVE_GUARD_REF_PREFIX + keyOf(project);

const home = opts => resolve(opts.homeDir || vibesquadHome());
const wavesDir = opts => join(home(opts), "studio-scheduler", "waves");
const stateFile = opts => join(home(opts), "studio-scheduler", "state.json");
const keyOf = project => {
  if (typeof project !== "string" || !/^[\w-]+$/.test(project) || project.toLowerCase() === "__proto__") waveFail("invalid project");
  return project.toLowerCase();
};
export const wavePath = (project, opts = {}) => join(wavesDir(opts), keyOf(project) + ".json");
const tickLockPath = (project, opts) => join(wavesDir(opts), keyOf(project) + ".tick");
const now = opts => new Date(typeof opts.now === "function" ? opts.now() : opts.now ?? Date.now()).toISOString();

const waveMutexQueues = new Map();

/**
 * In-process per-project FIFO mutex (M1, L2). Non-reentrant: callers release before awaiting spawnWorker,
 * and before("agent.create") uses mutate() state lock only and never enters withWaveMutex.
 */
export function withWaveMutex(projectKey, fn) {
  const key = String(projectKey).toLowerCase();
  const prev = waveMutexQueues.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => gate);
  waveMutexQueues.set(key, tail);
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (waveMutexQueues.get(key) === tail) waveMutexQueues.delete(key);
    }
  });
}

function updateWaveState(project, op, opts, fn) {
  const key = keyOf(project);
  return mutateWave(op, project, opts, (state, _cfg, ts) => {
    const cur = Object.hasOwn(state.waves, key) ? state.waves[key] : null;
    const next = fn(cur, state, ts);
    if (next === null) delete state.waves[key];
    else state.waves[key] = next;
    return next;
  });
}

function waveFail(message, code = "INVALID_WAVE", status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

/** `integration/<wave>` only, never a protected or mainline name (anything ending /main or /master, HEAD, refs/). */
export function assertIntegrationBranch(branch) {
  if (typeof branch !== "string" || !branch.startsWith("integration/") || !BRANCH_RE.test(branch) ||
      /(?:^|\/)(?:main|master|HEAD)$/i.test(branch) || requiresSeparateAuthority({ action: "merge", targetBranch: branch }))
    waveFail(`refused integration branch ${JSON.stringify(branch)}`, "AUTHORITY_REQUIRED", 409);
  return branch;
}

/** A unit branch: plain name, not the integration branch, never a protected or mainline name. */
function unitBranchOk(branch, integrationBranch) {
  return typeof branch === "string" && BRANCH_RE.test(branch) && !/^refs\//i.test(branch) && branch !== integrationBranch &&
    !requiresSeparateAuthority({ action: "merge", targetBranch: branch });
}

const depsOf = u => u.dependsOnMerge == null ? [] : Array.isArray(u.dependsOnMerge) ? u.dependsOnMerge : [u.dependsOnMerge];

function normalizeUnit(u, { integrationBranch, defaultPromiseRef = null, ids, branches }) {
  if (!u || typeof u !== "object") waveFail("invalid unit");
  if (typeof u.id !== "string" || !NAME_RE.test(u.id) || ids.has(u.id)) waveFail("invalid or duplicate unit id");
  ids.add(u.id);
  if (typeof u.goal !== "string" || !u.goal.trim() || u.goal.length > 4000) waveFail(`unit ${u.id}: invalid goal`);
  if (!unitBranchOk(u.branch, integrationBranch) || branches.has(u.branch)) waveFail(`unit ${u.id}: invalid branch`);
  branches.add(u.branch);
  const files = u.files ?? [];
  if (!Array.isArray(files) || files.some(f => typeof f !== "string")) waveFail(`unit ${u.id}: invalid files`);
  if (u.doneCheck != null && typeof u.doneCheck !== "string") waveFail(`unit ${u.id}: invalid doneCheck`);
  if (u.brief != null && !briefRefOk(u.brief)) waveFail(`unit ${u.id}: invalid brief`);
  // The owner's ok is never part of a wave write: only setUnitOwnerOk (owner proof) sets it.
  if (u.ownerOk != null) waveFail(`unit ${u.id}: ownerOk is set only by the owner (vs scheduler wave ok)`, "OWNER_ONLY", 403);
  const deps = depsOf(u);
  if (deps.some(d => typeof d !== "string" || !BRANCH_RE.test(d))) waveFail(`unit ${u.id}: invalid dependsOnMerge`);
  if (u.promiseRef != null && (typeof u.promiseRef !== "string" || !/^proposal:[\w.-]+$/.test(u.promiseRef)))
    waveFail(`unit ${u.id}: invalid promiseRef`);
  if (u.status != null && u.status !== "pending") waveFail(`unit ${u.id}: a new wave starts every unit pending`);
  return {
    id: u.id, goal: u.goal, branch: u.branch, files, doneCheck: u.doneCheck ?? "",
    ...(u.brief != null ? { brief: u.brief.trim() } : {}),
    ownerOk: null,
    dependsOnMerge: u.dependsOnMerge ?? null, promiseRef: u.promiseRef ?? defaultPromiseRef ?? null,
    status: "pending", bindEpoch: 0, spawnClaim: null,
  };
}

function normalizeWave(input) {
  if (!input || typeof input !== "object") waveFail("wave must be an object");
  const { wave, project, base, units } = input;
  if (typeof wave !== "string" || !NAME_RE.test(wave)) waveFail("invalid wave name");
  keyOf(project);
  if ((input.lane ?? WAVE_LANE) !== WAVE_LANE) waveFail(`wave lane must be ${WAVE_LANE}`);
  if (typeof base !== "string" || !SHA_RE.test(base)) waveFail("base must be a full commit sha");
  const integrationBranch = input.integrationBranch ?? `integration/${wave}`;
  if (integrationBranch !== `integration/${wave}`) waveFail("integrationBranch must be integration/<wave>");
  assertIntegrationBranch(integrationBranch);
  if (!Array.isArray(units) || !units.length || units.length > MAX_UNITS) waveFail("units must be a non-empty list");
  const ids = new Set(), branches = new Set();
  const out = units.map(u => normalizeUnit(u, { integrationBranch, defaultPromiseRef: input.promiseRef ?? null, ids, branches }));
  return { wave, project, lane: WAVE_LANE, base, integrationBranch, promiseRef: input.promiseRef ?? null,
    stakes: input.stakes ?? "normal", stakesReason: input.stakesReason ?? null, retryCap: input.retryCap ?? 1,
    runId: null, units: out, events: [] };
}

/**
 * Appends a new pending unit to an existing wave (optional brief ref validated by briefRefOk; ownerOk always refused).
 */
export async function addWaveUnit(project, input, opts = {}) {
  const key = keyOf(project);
  return withWaveMutex(key, () => updateWaveState(project, "wave-unit-add", opts, w => {
    if (!w) waveFail("no wave for project", "NO_WAVE", 404);
    if ((w.units?.length ?? 0) >= MAX_UNITS) waveFail("wave unit limit reached");
    const ids = new Set(w.units.map(x => x.id));
    const branches = new Set(w.units.flatMap(x => [x.branch, ...(x.priorBranches ?? [])]));
    const unit = normalizeUnit(input, {
      integrationBranch: w.integrationBranch,
      defaultPromiseRef: w.promiseRef ?? null,
      ids,
      branches,
    });
    w.units.push(unit);
    pushEvent(w, { ts: now(opts), event: "unit-added", unit: unit.id, ...(unit.brief ? { brief: unit.brief } : {}) });
    return w;
  }));
}

/**
 * Edits a wave unit's optional brief ref (unbound by owner ok, validated with briefRefOk; null/"" clears it)
 * or its goal (frozen once the unit has an owner ok or is no longer pending).
 */
export async function editWaveUnit(project, unitId, patch, opts = {}) {
  if (!patch || typeof patch !== "object") waveFail("unit edit must be an object");
  if (patch.ownerOk !== undefined) waveFail("ownerOk is set only by the owner (vs scheduler wave ok)", "OWNER_ONLY", 403);
  if (patch.brief === undefined && patch.goal === undefined) waveFail("edit requires brief or goal");
  const key = keyOf(project);
  return withWaveMutex(key, () => updateWaveState(project, "wave-unit-edit", opts, w => {
    if (!w) waveFail("no wave for project", "NO_WAVE", 404);
    const u = w.units.find(x => x.id === unitId);
    if (!u) waveFail(`unknown unit ${unitId}`, "NO_UNIT", 404);
    if (patch.goal !== undefined) {
      if (u.ownerOk != null || u.status !== "pending") {
        waveFail(`unit ${u.id}: goal is frozen after owner ok`, "UNIT_GOAL_FROZEN", 409);
      }
      if (typeof patch.goal !== "string" || !patch.goal.trim() || patch.goal.length > 4000) {
        waveFail(`unit ${u.id}: invalid goal`);
      }
      u.goal = patch.goal;
    }
    if (patch.brief !== undefined) {
      if (patch.brief === null || patch.brief === "") {
        delete u.brief;
      } else {
        if (!briefRefOk(patch.brief)) waveFail(`unit ${u.id}: invalid brief`);
        u.brief = patch.brief.trim();
      }
    }
    u.updatedAt = now(opts);
    pushEvent(w, { ts: u.updatedAt, event: "unit-edited", unit: u.id, ...(patch.brief !== undefined ? { brief: u.brief ?? null } : {}) });
    return w;
  }));
}

export function readWave(project, opts = {}) {
  const state = readSchedulerState(opts);
  const key = keyOf(project);
  return Object.hasOwn(state.waves ?? {}, key) ? state.waves[key] : null;
}

/**
 * Writes a new wave into scheduler state (`state.waves[project]`). Refuses an existing one (the owner removes a wave
 * with removeWave) and any ownerOk in the input. The one exception (r1 M1): a create of the same wave whose lane open
 * failed (laneOpenPending, never started) is a half-created wave; a retry replaces it and finishes the open.
 */
export async function createWave(input, opts = {}) {
  const wave = normalizeWave(input);
  // idea-3410 M1: under the tick lock, so a removeWave (or tick) never interleaves with the open + record.
  return withTickLock(wave.project, opts, () => createWaveLocked(wave, opts));
}

async function createWaveLocked(wave, opts) {
  wave.createdAt = now(opts);
  wave.laneOpenPending = true;
  await withWaveMutex(wave.project, () => updateWaveState(wave.project, "wave-create", opts, prior => {
    const halfCreated = prior?.laneOpenPending === true && !prior.startedAt && !prior.laneOpen && prior.wave === wave.wave;
    if (prior && prior.wave && !halfCreated) waveFail(`project ${wave.project} already has wave ${prior.wave}`, "WAVE_EXISTS", 409);
    // idea-3410 M2: a retry keeps the first attempt's pre-flip token (its open may have flipped the lane already).
    if (halfCreated && prior.laneOpenPre) wave.laneOpenPre = prior.laneOpenPre;
    return wave;
  }));
  // idea-3408: opened only after the wave is ours, so a refused create (WAVE_EXISTS) never flips or mints. A
  // failure here leaves laneOpenPending set, so the retry above (or a startWave) finishes the open.
  const { lane: token } = await openWaveLane(wave.project, opts);
  await opts.waveHooks?.afterCreateLaneOpen?.(); // test seam: the window between the flip and the record
  let recorded;
  try {
    recorded = await withWaveMutex(wave.project, () => updateWaveState(wave.project, "wave-create-open", opts, w => {
      // idea-3410 M1: never recreate a wave removed meanwhile.
      if (!w || w.wave !== wave.wave || w.createdAt !== wave.createdAt || !w.laneOpenPending)
        waveFail("the wave changed or was removed while its lane opened", "WAVE_CHANGED", 409);
      delete w.laneOpenPending;
      return token ? recordLaneOpen(w, token, opts) : w;
    }));
  } catch (e) {
    // Stu16 L2: the flip landed but the wave is gone or another: undo our own flip (never an adopted lane) and refuse.
    if (e?.code === "WAVE_CHANGED" && token && !token.adopted && !opts.teamsConfig) {
      try { await closeLaneToken(wave.project, token, false, opts); }
      catch (err) { console.warn("wave-loop: closing the lane after WAVE_CHANGED failed", err?.message); }
    }
    throw e;
  }
  // idea-3408 (promise): one wave-level deliver Promise, drafted here and authorized once by the owner. A failure here
  // leaves promiseRef null; startWave attaches it.
  try { return await ensureWavePromise(wave.project, opts); }
  catch (e) { console.warn("wave-loop: wave promise attach failed", e?.message); return recorded; }
}

// --- wave promise (idea-3408) ---------------------------------------------------------------------------------------
// One owner authorization per wave: create/start drafts one open deliver Promise in the wave lane's proposal store,
// bound to the integration tip, and records it as wave.promiseRef. The loop never authorizes it; the owner does, once, on
// the Desk. Every unit's work record then carries that Promise's authRevision; later units bind through the wave's own
// recorded ff merges (waveChain below, and the scheduler's waveChainTo at dispatch).
export const wavePromiseId = wave => {
  const slug = wave.wave.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40);
  const h = createHash("sha256").update(`${wave.project.toLowerCase()}\0${wave.wave}\0${wave.createdAt ?? ""}`).digest("hex").slice(0, 8);
  return `wave-${slug}-${h}`;
};

async function ensureWavePromise(project, opts, targetSha) {
  const w = readWave(project, opts);
  if (!w) waveFail("no wave for project", "NO_WAVE", 404);
  if (w.promiseRef) return w;
  let tip = targetSha;
  if (!tip) {
    const git = gitIn(projectRepo(project, opts));
    tip = refSha(git, w.integrationBranch) ?? w.base;
  }
  const id = wavePromiseId(w);
  const { team, lane } = registryNames(teams(opts), { project, lane: WAVE_LANE });
  const ids = w.units.map(u => u.id).join(", ");
  const { proposal } = draftWavePromise(team, lane, {
    id, title: `Feature wave ${w.wave}`.slice(0, 200), targetSha: tip,
    summary: `One authorization for every unit of wave ${w.wave} (${ids}) on ${w.integrationBranch}. Each unit still needs its own owner ok.`.slice(0, 4000),
    refs: [`wave:${w.wave}`],
    promise: {
      direction: `Run wave ${w.wave} units ${ids} one at a time, ff-only into ${w.integrationBranch}; never master`.slice(0, 2000),
      accountableLead: "feature-wave-loop",
      acceptanceScene: `Every owner-ok'd unit merged into ${w.integrationBranch} after a reviewed PASS`.slice(0, 2000),
      completionCondition: `All units of ${w.wave} merged or parked/needs-owner`.slice(0, 2000),
      spendingLimit: w.spendingLimit ?? { maxUnits: w.units.length },
    },
  }, { kind: "agent", id: "wave-loop", role: "lead" }, opts.rootDir, opts.baseDir);
  return withWaveMutex(project, () => updateWaveState(project, "wave-promise", opts, x => {
    if (!x || x.wave !== w.wave || x.createdAt !== w.createdAt) waveFail("the wave changed while its Promise was drafted", "WAVE_CHANGED", 409);
    if (x.promiseRef) return x;
    x.promiseRef = `proposal:${proposal.id}`;
    pushEvent(x, { ts: now(opts), event: "promise-attached", promiseRef: x.promiseRef, targetSha: proposal.targetSha ?? tip });
    return x;
  }));
}

/**
 * The wave side of the binding: the integration tip equals the authorized target, or descends from it only through this
 * wave's recorded ff merges (merged units, base -> tip, each a reviewed PASS). Returns the merged tips walked, or null.
 */
export function waveChain(wave, targetSha, intTip, git) {
  if (typeof targetSha !== "string" || !/^[0-9a-f]{7,40}$/i.test(targetSha) || !SHA_RE.test(intTip ?? "")) return null;
  const merged = (wave.units ?? []).filter(u => u.status === "merged" && SHA_RE.test(u.base ?? "") && SHA_RE.test(u.tip ?? ""));
  const chain = [];
  let cur = targetSha.toLowerCase();
  for (let i = 0; i <= merged.length; i++) {
    if (intTip.startsWith(cur)) return chain;
    const next = merged.find(u => (i === 0 ? u.base.startsWith(cur) : u.base === cur));
    if (!next || (git && !isAncestor(git, next.base, next.tip))) return null;
    chain.push(next.tip);
    cur = next.tip;
  }
  return null;
}

/** Owner-facing next step for a unit that stopped on its Promise binding (stored as the unit reason). */
function promiseHint(wave, u, code, work) {
  const ref = work?.promiseRef ?? u.promiseRef ?? wave.promiseRef;
  const reset = `vs scheduler wave reset ${wave.project} ${u.id} --branch <new-branch>, then vs scheduler wave tick ${wave.project}`;
  if (!ref) return `${code}: the wave has no Promise; run vs scheduler wave start ${wave.project}, authorize it on the Desk, then ${reset}`;
  if (code === "INTEGRATION_FOREIGN")
    return `${code}: ${wave.integrationBranch} has commits the wave did not merge past Promise ${ref}'s target; inspect the branch (no reset fixes it)`;
  return `${code}: authorize Promise ${ref} on the Desk (Proposals waiting), then ${reset}`;
}

// --- wave lane (idea-3408) ------------------------------------------------------------------------------------------
// Lanes are back-end plumbing: the wave opens its own `feature-wave` lane as lane-scoped one-chat at create/start and
// closes it when the wave is done, through the one teams.json writer (setLaneController open/close, teams-file.mjs). The
// team default is never touched. The flip goes through the F2 controllerRun hook, so a lane that becomes one-chat mints
// the project's run id and a close that leaves no one-chat lane clears it, exactly like an owner `set-lane`. tick never
// opens the lane: a later re-flip or revert-all still stops it (CONTROLLER_CHANGED / CONTROLLER_STALE).
async function patchWaveLane(project, op, opts) {
  const r = await patchTeamsRegistryAsync({ op: "setLaneController", teamId: project, laneId: WAVE_LANE, ...op },
    opts.rootDir, privateTeamsFile(opts),
    { controllerRun: (action, teamId) => setControllerRun(teamId, action, { ...opts, reason: "wave-lane" }) });
  if (r.status !== 200) waveFail(`wave lane ${op.open ? "open" : "close"} failed: ${r.body?.error ?? r.status}`, "WAVE_LANE_FAILED", r.status === 404 ? 404 : 409);
  return r.body;
}

/**
 * Opens the wave lane one-chat. Returns what a close must undo ({ created, reopened, prev, adopted }): adopted = the lane
 * was already effectively one-chat (no write), and the wave still retires it at its end (r1 M2). null only for an
 * in-memory registry.
 */
async function openWaveLane(project, opts) {
  if (opts.teamsConfig) {
    // An in-memory registry (tests, dry runs) has no file to write: it must already carry the one-chat wave lane.
    if (laneControllerOf(project, WAVE_LANE, opts.teamsConfig) !== "one-chat") waveFail("wave lane is not one-chat", "WAVE_LANE_FAILED", 409);
    return { lane: null, retry: false };
  }
  const earlier = await persistOpenToken(project, opts);
  await opts.waveHooks?.beforeLaneFlip?.(); // test seam: the window between the pre token and the locked flip
  const lane = (await patchWaveLane(project, { open: true, controller: "one-chat" }, opts)).lane ?? null;
  return { lane: lane && closeTokenOf(lane, earlier) };
}

/**
 * Stu16 M1: the close token comes from the locked open (patchTeamsRegistryAsync). An adopted (noop) open uses the
 * unlocked pre token only when this call is the retry of this wave's own earlier flip (pre persisted by an earlier
 * attempt); a fresh pre token next to an adopted open means someone else made the lane one-chat meanwhile.
 */
function closeTokenOf(lane, retryPre) {
  if (lane?.adopted && retryPre && !retryPre.adopted) return retryPre;
  return lane;
}

/**
 * idea-3410 M2: before the flip, the wave file records what the open would undo (laneOpenPre, the same token the
 * planner returns), unless an open token is already live or pending. If the flip lands but the record write fails, a
 * retry/start sees the lane already one-chat (adopted) and recordLaneOpen uses this token instead, and removeWave can
 * still close the lane. A registry that cannot be read leaves no token (the flip then fails too).
 */
async function persistOpenToken(project, opts) {
  let pre = null;
  try {
    const plan = planTeamsPatch({ op: "setLaneController", teamId: project, laneId: WAVE_LANE, controller: "one-chat", open: true }, teams(opts));
    pre = plan.noop?.lane ?? plan.extra?.lane ?? null;
  } catch { pre = null; }
  let earlier = null;
  await withWaveMutex(project, () => updateWaveState(project, "wave-lane-pre", opts, w => {
    if (!w?.wave) waveFail("no wave for project", "NO_WAVE", 404);
    // Stu16 M1: a pre token left by an earlier attempt marks this open as its retry.
    if (w.laneOpenPre) { earlier = w.laneOpenPre; return w; }
    if (!pre || (w.laneOpen && !w.laneOpen.closedAt)) return w;
    w.laneOpenPre = { created: Boolean(pre.created), reopened: Boolean(pre.reopened), prev: pre.prev ?? null, adopted: Boolean(pre.adopted) };
    return w;
  }));
  return earlier;
}

function recordLaneOpen(w, lane, opts) {
  const old = w.laneOpen && !w.laneOpen.closedAt ? w.laneOpen : null;
  // idea-3410 M2 / Stu16 M1: the caller already chose the token (closeTokenOf: the locked open, or the retry's own pre).
  delete w.laneOpenPre;
  w.laneOpen = { created: Boolean(old?.created || lane.created), reopened: Boolean(old?.reopened || lane.reopened),
    adopted: old ? Boolean(old.adopted) : Boolean(lane.adopted),
    prev: old ? old.prev : lane.prev ?? null, openedAt: old?.openedAt ?? now(opts), closedAt: null };
  delete w.laneOpenPending;
  pushEvent(w, { ts: now(opts), event: "lane-opened", lane: WAVE_LANE, created: w.laneOpen.created });
  return w;
}

/**
 * Closes a lane this wave opened, once (laneOpen.closedAt). Restores the prior override; a row the wave added, reopened
 * or adopted (already one-chat at open) is retired: pinned classic, marked removed. Callers hold the tick lock (tick,
 * removeWave), and so does startWave (r1 M3), so no reopen lands between the read and the closedAt write; the write
 * re-checks the token anyway.
 */
async function closeWaveLane(project, reason, opts) {
  const w = readWave(project, opts);
  // idea-3410 M2: a pending open (flip may have landed, record did not) closes from its pre-flip token. An adopted
  // pre token changed nothing, so it is left as it was.
  const pending = !w?.laneOpen && w?.laneOpenPre && !w.laneOpenPre.adopted ? w.laneOpenPre : null;
  const rec = w?.laneOpen ?? pending;
  if (!rec || rec.closedAt) return false;
  if (!opts.teamsConfig) await closeLaneToken(project, rec, reason === "controller-changed", opts);
  await opts.waveHooks?.afterLaneClose?.(); // test seam: the window between the registry close and the wave record
  let marked = false;
  await withWaveMutex(project, () => updateWaveState(project, "wave-lane-close", opts, x => {
    // Stu16 L1: never write a stub for a wave that vanished, nor mark another wave's token.
    if (!x || x.wave !== w.wave || x.createdAt !== w.createdAt) waveFail("the wave changed or was removed while its lane closed", "WAVE_CHANGED", 409);
    if (pending) {
      if (x.laneOpen || !x.laneOpenPre) return x;
      x.laneOpen = { ...x.laneOpenPre, openedAt: null, closedAt: now(opts) };
      delete x.laneOpenPre;
      delete x.laneOpenPending;
      pushEvent(x, { ts: now(opts), event: "lane-closed", lane: WAVE_LANE, reason, pending: true });
      marked = true;
      return x;
    }
    // r1 M3: mark closed only the token we closed; a token reopened meanwhile (new openedAt) stays open.
    if (!x.laneOpen || x.laneOpen.closedAt || x.laneOpen.openedAt !== rec.openedAt) return x;
    x.laneOpen.closedAt = now(opts);
    pushEvent(x, { ts: now(opts), event: "lane-closed", lane: WAVE_LANE, reason });
    marked = true;
    return x;
  }));
  return marked;
}

/**
 * The registry half of a close: restores the prior override, or retires a row the wave added, reopened or adopted.
 * After an external change the controller is someone else's call: never restore (an inherit could read one-chat under a
 * one-chat team default); a row the wave added or reopened is still retired, pinned classic.
 */
async function closeLaneToken(project, rec, external, opts) {
  const removed = Boolean(rec.created || rec.reopened || rec.adopted);
  if (external && !removed) return;
  await patchWaveLane(project, { close: true, controller: removed ? "classic" : rec.prev ?? null, removed, at: now(opts) }, opts);
}

/** Tick-lock wrapper for owner writes that open or close the wave lane (startWave, removeWave): refuses while a tick runs. */
async function withTickLock(project, opts, fn) {
  try {
    return await withFileLock(tickLockPath(project, opts), fn,
      { timeoutMs: 0, staleMs: Number.POSITIVE_INFINITY, checkProcessStart: true });
  } catch (e) {
    if (e?.code === LOCK_TIMEOUT) waveFail("a wave tick is running; retry when it ends", "TICK_BUSY", 409);
    throw e;
  }
}

/**
 * Owner-only: removes the project's wave (finished or not). Closes the lane the wave opened first (restore/retire, as
 * at wave end), retires live work rows of the wave, then moves the wave file aside to `<project>.removed-<ts>.json`
 * (kept, never deleted). Branches are left as they are.
 */
export async function removeWave(project, opts = {}) {
  assertOwner("removing a wave", opts);
  return withTickLock(project, opts, async () => {
    assertWaveStoreReady(project, readSchedulerState(opts), opts);
    const wave = readWave(project, opts);
    if (!wave) waveFail("no wave for project", "NO_WAVE", 404);
    let agents = null;
    if (opts.backend && typeof opts.backend.listAgents === "function") {
      try { agents = await opts.backend.listAgents({ filter: { includeArchived: true, includeBackground: true } }); }
      catch (e) { waveFail(`cannot verify running agents before removing wave: ${e?.message ?? e}`, "WORK_RUNNING_CHECK_FAILED", 503); }
    }
    assertWaveWorkNotRunning(readSchedulerState(opts), wave, agents);
    const closed = await closeWaveLane(project, "wave-removed", opts);
    const latest = readWave(project, opts) ?? wave;
    const kept = wavePath(project, opts).replace(/\.json$/, `.removed-${now(opts).replace(/[:.]/g, "-")}.json`);
    let retiredWorkIds = [];
    await withWaveMutex(project, () => updateWaveState(project, "wave-remove", opts, (cur, state, ts) => {
      const snapshot = cur ?? latest;
      retiredWorkIds = retireWaveWorkInState(state, snapshot, ts, { reason: "wave-removed", agents });
      mkdirSync(dirname(kept), { recursive: true });
      writeFileAtomic(kept, JSON.stringify(snapshot, null, 2) + "\n");
      return null;
    }));
    return { ok: true, project, wave: wave.wave, laneClosed: closed, kept, retiredWorkIds };
  });
}

// --- owner ok -------------------------------------------------------------------------------------------------------
// The ok is bound to the unit's terms, bindEpoch, and the wave's base and integration branch with an HMAC under the
// per-install local token (brief is intentionally left unbound per idea-3412). A hand-edited ownerOk, an ok copied from
// another unit or wave, or a goal/branch/files/epoch edit after the ok no longer verifies, so the unit waits again.
// Shared ownerOkValid lives in studio-scheduler.mjs so tick, grant, hook, and merge all run the exact same check.
const okKey = opts => readLocalToken(localTokenPath(home(opts)));
export { ownerOkValid };

const AGENT_ENV = ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN"];
/** Owner proof for the ok setter: not an agent shell, and the per-install local token is readable for this home. */
function assertOwner(what, opts) {
  const env = opts.env ?? process.env;
  const agent = AGENT_ENV.find(k => String(env[k] ?? "").trim());
  if (agent) waveFail(`${what} is owner-only; it never runs from an agent (${agent} is set)`, "OWNER_ONLY", 403);
  if (!okKey(opts)) waveFail(`${what} needs owner proof; open VibeSquad from its launcher or run \`vs open\`. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token.`, "OWNER_ONLY", 403);
}

/**
 * Owner-only: sets (or with `ok: null` clears) one unit's owner ok, `{ by, quote, at? }`. Goes through single-store
 * `mutateWaveUnitOk` under `withWaveMutex`: bumps `bindEpoch++`, marks any prior `workId` superseded, and clears any
 * open `spawnClaim` in the same `mutate()`.
 */
export async function setUnitOwnerOk(project, unitId, ok, opts = {}) {
  assertOwner("setting a wave owner ok", opts);
  let value = null;
  if (ok !== null) {
    if (!ok || typeof ok.by !== "string" || !ok.by.trim() || typeof ok.quote !== "string" || !ok.quote.trim() ||
        ok.quote.length > QUOTE_MAX) waveFail("owner ok needs by and a quote");
    value = { by: ok.by.trim(), at: typeof ok.at === "string" && ok.at ? ok.at : now(opts), quote: ok.quote };
  }
  const key = okKey(opts);
  const { wave } = await withWaveMutex(keyOf(project), () => mutateWaveUnitOk(project, unitId, value, {
    ...opts,
    signOk: (w, u, v) => ({ ...v, sig: signWaveOwnerOk(key, w, u, v) }),
    onEvent: (w, u, ts) => pushEvent(w, { ts, unit: u.id, event: value ? "owner-ok" : "owner-ok-cleared", by: value?.by ?? null, bindEpoch: u.bindEpoch }),
  }));
  return wave;
}

/**
 * Owner-only: returns a parked / needs-owner unit to pending on a NEW branch name, with a fresh work record and worktree
 * on the next tick. Goes through single-store `resetWaveUnitEpoch` under `withWaveMutex`: validates branch inside the
 * scheduler state lock, bumps `bindEpoch++`, marks any prior `workId` superseded, clears `spawnClaim`, and re-signs a
 * valid owner ok for the new branch and new epoch.
 */
export async function resetWaveUnit(project, unitId, opts = {}) {
  assertOwner("resetting a wave unit", opts);
  const newBranch = opts.branch;
  const key = okKey(opts);
  const git = gitIn(projectRepo(project, opts));
  const { wave } = await withWaveMutex(keyOf(project), () => resetWaveUnitEpoch(project, unitId, { branch: newBranch }, {
    ...opts,
    validate: (w, u) => {
      if (!["parked", "needs-owner"].includes(u.status)) waveFail(`unit is ${u.status}, not parked or needs-owner`, "UNIT_BUSY", 409);
      if (!unitBranchOk(newBranch, w.integrationBranch) || newBranch === u.branch ||
          w.units.some(x => x.branch === newBranch || (x.priorBranches ?? []).includes(newBranch)))
        waveFail("reset needs a new, unused unit branch name (--branch <name>)", "INVALID_WAVE", 400);
      // Checked inside the scheduler state lock (r1 L2), so a branch created between a pre-check and the write still refuses.
      if (refSha(git, newBranch))
        waveFail(`branch ${newBranch} already exists; reset needs a fresh branch name`, "BRANCH_EXISTS", 409);
    },
    beforeBump: (w, u) => ({ okWasValid: ownerOkValid(w, u, opts) }),
    resignOk: (w, u, ctx) => (ctx?.okWasValid ? { ...u.ownerOk, sig: signWaveOwnerOk(key, w, u, u.ownerOk) } : u.ownerOk),
    onEvent: (w, u, ts, { oldBranch }) => pushEvent(w, { ts, unit: u.id, event: "reset", from: oldBranch, branch: newBranch, bindEpoch: u.bindEpoch }),
  }));
  return wave;
}

/**
 * Owner-only wave start: creates `integration/<wave>` at the wave base if missing (never moves an existing one) and binds
 * the wave to the project's controller-run id, minting one when none is stored. A later re-flip or revert-all makes the
 * bound id stale and stops the loop until the owner starts the wave again.
 */
export async function startWave(project, opts = {}) {
  assertOwner("starting a wave", opts);
  // r1 M3: under the tick lock, so a tick's closeWaveLane never interleaves with this reopen.
  return withTickLock(project, opts, () => startWaveLocked(project, opts));
}

async function startWaveLocked(project, opts) {
  assertWaveStoreReady(project, readSchedulerState(opts), opts);
  const wave = readWave(project, opts);
  if (!wave) waveFail("no wave for project", "NO_WAVE", 404);
  assertIntegrationBranch(wave.integrationBranch);
  const repo = projectRepo(project, opts);
  const git = gitIn(repo);
  if (!refSha(git, wave.integrationBranch)) git("branch", "--no-track", wave.integrationBranch, wave.base);
  // idea-3408 (promise): a wave created without one (before this fix, or its attach failed) gets its Promise now.
  if (!wave.promiseRef) await ensureWavePromise(project, opts, refSha(git, wave.integrationBranch));
  // idea-3408: (re)open the wave lane first; a flip it makes mints the run id bound below, so no second mint.
  const { lane } = await openWaveLane(project, opts);
  const runId = storedRunId(readSchedulerState(opts), project) ?? await setControllerRun(project, "mint", { ...opts, reason: "wave-start" });
  return withWaveMutex(project, () => updateWaveState(project, "wave-start", opts, w => {
    if (!w || w.wave !== wave.wave) waveFail("the wave changed or was removed while it started", "WAVE_CHANGED", 409);
    if (lane) recordLaneOpen(w, lane, opts);
    w.runId = runId;
    w.startedAt = now(opts);
    pushEvent(w, { ts: w.startedAt, event: "start", runId });
    return w;
  }));
}

// --- git ------------------------------------------------------------------------------------------------------------
const gitIn = (cwd, timeout = 30000) => (...args) => execFileSync("git", args, {
  cwd, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] }).trim();
function refSha(git, branch) {
  const line = git("for-each-ref", "--format=%(objectname) %(symref)", "refs/heads/" + branch);
  const [sha, alias] = line.split(" ");
  if (!line || line.includes("\n")) return null;
  if (alias || !SHA_RE.test(sha)) waveFail(`branch ${branch} is not a plain branch`, "INVALID_BRANCH", 409);
  return sha;
}
function isAncestor(git, a, b) {
  try { git("merge-base", "--is-ancestor", a, b); return true; }
  catch (e) { if (e.status === 1) return false; throw e; }
}
function worktreeOf(git, branch) {
  const blocks = git("worktree", "list", "--porcelain").split(/\n\n+/);
  const hit = blocks.find(b => b.split("\n").includes("branch refs/heads/" + branch));
  return hit ? hit.split("\n")[0].slice("worktree ".length) : null;
}

function fullRefSha(git, fullRef) {
  const line = git("for-each-ref", "--format=%(objectname)", fullRef);
  if (!line || line.includes("\n")) return null;
  return SHA_RE.test(line) ? line : null;
}
function deleteGuardRef(git, guardRef) {
  try { git("update-ref", "-d", guardRef); return true; }
  catch { return false; }
}
function deleteGuardRefIfOurs(git, guardRef, expectedSha) {
  if (!expectedSha || fullRefSha(git, guardRef) !== expectedSha) return false;
  try { git("update-ref", "-d", guardRef, expectedSha); return true; }
  catch { return false; }
}
/**
 * H1: create a unique empty-tree guard commit whose message embeds mergeIntent.id and bootId.
 * Fails closed (BOOT_ID_REQUIRED) if bootId is missing.
 */
export function createGuardCommit(cwd, { project, mergeIntentId, bootId }) {
  if (typeof bootId !== "string" || !bootId.trim()) {
    waveFail("merge requires server bootId", "BOOT_ID_REQUIRED", 409);
  }
  const emptyTree = execFileSync("git", ["mktree"], {
    cwd, input: "", encoding: "utf8", timeout: MERGE_GIT_TIMEOUT_MS, stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  const msg = `wave-guard ${keyOf(project)} ${mergeIntentId} ${bootId.trim()}`;
  return execFileSync("git", [
    "-c", "user.name=VibeSquad",
    "-c", "user.email=wave-loop@vibesquad.local",
    "-c", "commit.gpgsign=false",
    "commit-tree", emptyTree, "-m", msg,
  ], { cwd, encoding: "utf8", timeout: MERGE_GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] }).trim();
}
/**
 * H3: build the single atomic `git update-ref --stdin` transaction:
 * start / update integration with expected-old / delete guard with expected-old (verifies guardSha atomically) / prepare / commit.
 * Note: git update-ref --stdin forbids both `verify` and `delete` on the same ref in one transaction;
 * `delete <guardRef> <guardSha>` atomically verifies `guardRef === guardSha` and deletes it at `prepare`/`commit`.
 */
export function buildMergeUpdateRefTxn({ guardRef, guardSha, integrationBranch, fromSha, toSha }) {
  assertIntegrationBranch(integrationBranch);
  if (!SHA_RE.test(guardSha ?? "") || !SHA_RE.test(fromSha ?? "") || !SHA_RE.test(toSha ?? "")) {
    waveFail("invalid sha in merge update-ref transaction", "INVALID_WAVE", 400);
  }
  return [
    "start",
    `update refs/heads/${integrationBranch} ${toSha} ${fromSha}`,
    `delete ${guardRef} ${guardSha}`,
    "prepare",
    "commit",
    "",
  ].join("\n");
}
export function execMergeUpdateRefTxn(cwd, txn, timeout = MERGE_GIT_TIMEOUT_MS) {
  execFileSync("git", ["update-ref", "--stdin"], {
    cwd, input: txn, encoding: "utf8", timeout, stdio: ["pipe", "pipe", "pipe"],
  });
}
export function readRunnerInstance(opts = {}) {
  if (typeof opts.readRunnerInfo === "function") return opts.readRunnerInfo();
  try {
    const raw = readFileSync(join(home(opts), "runner.json"), "utf8");
    const j = JSON.parse(raw);
    if (!j || typeof j.pid !== "number") return null;
    const pStart = (opts.getProcessStart ?? processStart)(j.pid);
    return {
      pid: j.pid,
      startedAt: j.startedAt ?? null,
      lockStartedAt: j.lockStartedAt ?? null,
      ...(pStart ? { processStart: pStart } : {}),
    };
  } catch {
    return null;
  }
}

function projectRepo(project, opts) {
  const hit = resolveTeam(teams(opts), project);
  const team = hit.kind === "found" ? hit.team : null;
  const dir = team && laneWorkingDir(team.id, WAVE_LANE, opts.rootDir, [team]);
  if (!dir) waveFail("project has no checkout", "OUTSIDE_REPO", 409);
  return realpathSync.native(repoRoot({ cwd: dir }));
}

/** A clean checkout rooted at `path` with `branch` checked out at `sha`, else the refusal code. */
function checkoutFault(path, branch, sha) {
  if (typeof path !== "string" || !existsSync(path)) return "WORKTREE_ROOT_REQUIRED";
  const real = realpathSync.native(path);
  const git = gitIn(real);
  if (realpathSync.native(git("rev-parse", "--show-toplevel")) !== real) return "WORKTREE_ROOT_REQUIRED";
  if (git("branch", "--show-current") !== branch) return "STALE_BRANCH";
  if (git("status", "--porcelain", "--untracked-files=normal")) return "DIRTY_CHECKOUT";
  if (git("rev-parse", "HEAD") !== sha) return "STALE_BRANCH";
  return null;
}

// --- default backend (real) -----------------------------------------------------------------------------------------
export const defaultWaveBackend = {
  /** `vs worktree create <branch> --base <sha>`: same managed sanctuary path and checks, non-blocking lock wait. */
  createWorktree: ({ repoRoot: repo, branch, base }) => createManagedWorktreeAsync(repo, branch, { baseRef: base }),
  createWork: (input, opts) => createWork(input, opts),
  getWork: (workId, opts) => getWork(workId, opts),
  listWork: (filter, opts) => listWork({ ...opts, ...filter }),
  retireWork: (workId, input, opts) => retireWork(workId, input, opts),
  dispatch: (workId, input, opts) => dispatchUnit(workId, input, { ...opts, withWaveMutex: opts.withWaveMutex ?? withWaveMutex }),
};

// --- tick -----------------------------------------------------------------------------------------------------------
function pushEvent(wave, e) {
  wave.events = [...(wave.events ?? []), e].slice(-MAX_EVENTS);
}

/**
 * One tick for one project. Serialised per project by a tick lock with no age cutoff (holder pid + process start):
 * a tick that finds another running, in this process or another, returns `{ skipped: "busy" }` and does nothing.
 * opts: homeDir/rootDir like the scheduler, `backend` (dispatchUnit's runner backend), `spawnWorker`, `waveBackend`
 * (fake for tests, see defaultWaveBackend), `maxUnits` (default: every runnable unit), `appendLog`.
 */
export async function tick(project, opts = {}) {
  try {
    return await withFileLock(tickLockPath(project, opts), () => runTick(project, opts),
      { timeoutMs: 0, staleMs: Number.POSITIVE_INFINITY, checkProcessStart: true });
  } catch (e) {
    if (e?.code === LOCK_TIMEOUT) return { ok: true, project, skipped: "busy", events: [] };
    throw e;
  }
}

async function runTick(project, opts) {
  const wb = { ...defaultWaveBackend, ...opts.waveBackend };
  const events = [];
  const log = async (e, persist = true) => {
    const entry = { ts: now(opts), ...e };
    events.push(entry);
    if (persist) await updateWaveState(project, "wave-event", opts, w => { if (!w) return null; pushEvent(w, entry); return w; });
    const text = `event=wave-${entry.event} project=${project}${entry.unit ? " unit=" + entry.unit : ""}` +
      `${entry.code ? " code=" + entry.code : ""}${entry.workId ? " work=" + entry.workId : ""}`;
    try { await (opts.appendLog ?? (await import("./brainstorm.mjs")).appendVsLogEntry)(
      { type: "metric", teamId: project, laneId: WAVE_LANE, agent: "wave-loop", text }, { homeDir: home(opts) }); }
    catch (err) { console.warn("wave-loop log failed", err?.message); }
  };
  const saveUnit = (unitId, patch) => updateWaveState(project, "wave-unit", opts, w => {
    if (!w) return null;
    const u = w.units.find(x => x.id === unitId);
    if (!u) return w;
    // Loop-owned fields only: never ownerOk, goal, branch, dependencies, bindEpoch, spawnClaim or brief.
    for (const k of ["ownerOk", "goal", "branch", "files", "doneCheck", "dependsOnMerge", "id", "bindEpoch", "spawnClaim", "brief"]) delete patch[k];
    Object.assign(u, patch, { updatedAt: now(opts) });
    return w;
  });
  /**
   * Retires a terminal unit's work record so it stops holding the project's Deliver slot. A failure is recorded on the
   * unit (retirePending) and returns false: the caller stops the tick, and the next tick retries it first (r1 M1).
   */
  const retire = async u => {
    const input = u.status === "merged" ? { outcome: "merged", verificationSha: u.tip ?? null }
      : { outcome: u.status, reason: u.reason ?? null };
    try { await wb.retireWork(u.workId, input, opts); }
    catch (e) {
      console.warn(`wave-loop: retire ${u.workId} failed: ${e?.message}`);
      await saveUnit(u.id, { retirePending: true });
      await log({ event: "retire-failed", unit: u.id, code: e?.code ?? "RETIRE_FAILED", workId: u.workId });
      return false;
    }
    await saveUnit(u.id, { retiredAt: now(opts), retirePending: null });
    return true;
  };
  const stop = async (code, extra = {}) => {
    await log({ event: "stop", code, ...extra });
    return { ok: false, project, code, ...(STOP_HINTS[code] && { hint: STOP_HINTS[code].replace("<project>", project) }), events };
  };
  const max = opts.maxUnits ?? Number.POSITIVE_INFINITY;

  for (let ran = 0; ran < max;) {
    // Re-read everything each unit: a revert-all, re-flip, hold or owner ok between units counts in this tick.
    const storeCheck = checkWaveStoreReady(project, null, opts);
    if (!storeCheck.ok) {
      return {
        ok: false,
        project,
        code: storeCheck.code,
        error: storeCheck.message,
        ...(STOP_HINTS[storeCheck.code] && { hint: STOP_HINTS[storeCheck.code].replace("<project>", project) }),
        events,
      };
    }
    const wave = readWave(project, opts);
    if (!wave) return { ok: true, project, idle: "no-wave", events };
    assertIntegrationBranch(wave.integrationBranch);

    // idea-3389 / r1 M1: a terminal unit whose work record is still live (an earlier retire failed, or a crash before it ran)
    // holds the project's single Deliver slot. Retire it even on early-exit ticks (pause, revert-all, missing integration),
    // without starting new work; a failure stops the tick.
    for (const u of wave.units) {
      if (!TERMINAL.has(u.status) || !u.workId || u.retiredAt) continue;
      let row;
      try { row = await wb.getWork(u.workId, opts); }
      catch (e) { if (e?.status !== 404) throw e; row = null; }
      if (!row || row.state === "done" || row.retired) { await saveUnit(u.id, { retiredAt: now(opts), retirePending: null }); continue; }
      if (!(await retire(u))) return stop("RETIRE_FAILED", { unit: u.id, at: "retire" });
      await log({ event: "retired", unit: u.id, workId: u.workId });
    }

    if (wave.laneOpen?.closedAt && allMerged(wave)) return { ok: true, project, idle: "wave-done", events };
    const ctl = controllerFault(project, wave, opts);
    if (ctl) {
      // idea-3408: an external set-lane/revert-all already reverted the controller, so the lane the wave opened is
      // closed: mark it so (and drop a row the wave added). The tick still stops; only a new start reopens it.
      if (ctl === "CONTROLLER_CHANGED" && await closeWaveLane(project, "controller-changed", opts)) await log({ event: "lane-closed", code: ctl }, false);
      return stop(ctl);
    }
    const repo = projectRepo(project, opts);
    const git = gitIn(repo);
    const intTip = refSha(git, wave.integrationBranch);
    if (!intTip) return stop("INTEGRATION_MISSING");

    // M1: retry any cancel-pending spawnClaim before granting new work; clear only when cancel succeeds or agent is gone.
    for (const u of wave.units) {
      if (!u.spawnClaim?.cancelPending) continue;
      const res = await retryPendingSpawnCancel(project, u.id, {
        ...opts,
        backend: opts.backend,
        withWaveMutex: opts.withWaveMutex ?? withWaveMutex,
      });
      if (res.cleared) {
        u.spawnClaim = null;
        await log({ event: "late-agent-cancelled", unit: u.id, agentId: res.lateAgentId, reason: res.reason });
      } else {
        await log({ event: "late-agent-cancel-failed", unit: u.id, agentId: res.lateAgentId, error: res.error });
      }
    }

    let next = null;
    for (const u of wave.units) {
      if (!["pending", "running"].includes(u.status)) continue;
      const waiting = !ownerOkValid(wave, u, opts) ? WAVE_OWNER_OK_REFUSAL
        : depsOf(u).some(d => { const sha = refSha(git, d); return !sha || !isAncestor(git, sha, intTip); }) ? "waiting-merge"
          : null;
      if (waiting) {
        if (u.waiting !== waiting) {
          await saveUnit(u.id, { waiting });
          await log({ event: waiting, unit: u.id });
        } else events.push({ ts: now(opts), event: waiting, unit: u.id });
        continue;
      }
      next = u;
      break;
    }
    if (!next) {
      // idea-3408: every unit merged and retired (the loop above) = the wave is done: close its lane once.
      if (allMerged(wave) && await closeWaveLane(project, "wave-done", opts)) {
        await log({ event: "lane-closed" }, false);
        return { ok: true, project, idle: "wave-done", events };
      }
      return { ok: true, project, idle: "no-runnable-unit", events };
    }
    if (next.waiting) await saveUnit(next.id, { waiting: null });
    if (next.spawnClaim?.cancelPending) return stop("WAVE_SPAWN_UNSETTLED", { unit: next.id, at: "dispatch" });
    if (next.spawnClaim?.reconcileError) return stop(next.spawnClaim.reconcileError, { unit: next.id, at: "dispatch" });
    if (next.mergeIntent) return stop(next.mergeIntent.reconcileError ?? "MERGE_IN_PROGRESS", { unit: next.id, at: "merge" });
    ran++;
    const out = await runUnit(wave, next, intTip, { repo, git, wb, opts, log, saveUnit, retire });
    if (out?.stop) return stop(out.stop, { unit: next.id, at: out.at });
  }
  return { ok: true, project, events };
}

/** Controller re-read: the wave lane must be one-chat, the project not paused, and the bound run id still stored. */
/**
 * The wave's bound run id against a state snapshot. Refuses a null bound id too: checkRunId alone treats a null id as
 * valid while no id is stored, which must never let an unstarted (or cleared) wave dispatch or merge.
 */
const allMerged = wave => Array.isArray(wave.units) && wave.units.length > 0 && wave.units.every(u => u.status === "merged");

function requireRun(project, wave, state) {
  if (!wave.runId) waveFail("wave has no bound run id", "CONTROLLER_STALE", 409);
  assertRunId(project, wave.runId, { state });
}

function controllerFault(project, wave, opts) {
  const cfg = teams(opts);
  // idea-3418: a wave whose lane was never opened (no laneOpen token) is not an external flip.
  if (laneControllerOf(project, WAVE_LANE, cfg) !== "one-chat") return wave.laneOpen ? "CONTROLLER_CHANGED" : "LANE_NOT_OPEN";
  const state = readSchedulerState(opts);
  if (!wave.runId || storedRunId(state, project) !== wave.runId) return "CONTROLLER_STALE";
  if (projectPause(state, cfg, project).paused) return "PROJECT_PAUSED";
  return null;
}

async function runUnit(wave, u, intTip, { repo, git, wb, opts, log, saveUnit, retire }) {
  const { project, integrationBranch: target } = wave;
  const toOwner = async (status, code, hint) => {
    const reason = hint ?? code;
    await saveUnit(u.id, { status, reason });
    Object.assign(u, { status, reason });
    await log({ event: status, unit: u.id, code, workId: u.workId ?? null });
    if (u.workId && !(await retire(u))) return { stop: "RETIRE_FAILED", at: "retire" };
  };

  if (!u.workId) {
    // A fresh unit starts exactly at the integration tip. A branch that already moved is never rebased.
    if (refSha(git, u.branch) && refSha(git, u.branch) !== intTip) return toOwner("needs-owner", "STALE_BRANCH");
    // A tick that died after creating the worktree (branch still at the integration tip) left it in place: reuse it
    // (checkoutFault still requires it clean, on the branch, at the tip) instead of failing on an existing branch.
    let path = refSha(git, u.branch) ? worktreeOf(git, u.branch) : null;
    if (!path) {
      try { ({ path } = await wb.createWorktree({ repoRoot: repo, branch: u.branch, base: intTip })); }
      catch (e) { return toOwner("needs-owner", e?.code ?? "WORKTREE_CREATE_FAILED"); }
    } else if (!existsSync(join(path, "node_modules"))) {
      try { await linkNodeModulesAsync(repo, path); }
      catch (err) { console.warn(`wave-loop: linkNodeModulesAsync for unit ${u.id} failed: ${err?.message ?? err}`); }
    }
    const fault = checkoutFault(path, u.branch, intTip);
    if (fault) return toOwner("needs-owner", fault);
    // r1 M2: createWork and the unit save are two writes. A row for this unit that the unit never recorded (a crash or
    // failed save in between) would hold the Deliver slot forever: retire it before creating the fresh one.
    const directionRef = `wave:${wave.wave}/${u.id}`;
    const orphans = (await wb.listWork({ project, lane: WAVE_LANE }, opts))
      .filter(w => w.directionRef === directionRef && w.state !== "done" && !w.retired);
    for (const o of orphans) {
      try { await wb.retireWork(o.workId, { outcome: "needs-owner", reason: "ORPHANED" }, opts); }
      catch (e) {
        await log({ event: "retire-failed", unit: u.id, code: e?.code ?? "RETIRE_FAILED", workId: o.workId });
        return { stop: "RETIRE_FAILED", at: "create" };
      }
      await log({ event: "orphan-retired", unit: u.id, workId: o.workId });
    }
    let work;
    try {
      work = await withWaveMutex(keyOf(project), () => wb.createWork({
        project, lane: WAVE_LANE, kind: "deliver", state: "active",
        promiseRef: u.promiseRef ?? wave.promiseRef, nextAction: u.goal,
        directionRef, waveRef: directionRef, bindEpoch: u.bindEpoch,
      }, opts));
    } catch (e) {
      // No slot, a spend cap or a pause: not the unit's fault. Stop and try again next tick.
      if (e?.status === 409 || e?.code === "SPEND_CAP") return { stop: e.code ?? "NO_CAPACITY", at: "create" };
      return toOwner("needs-owner", e?.code ?? "CREATE_WORK_FAILED");
    }
    Object.assign(u, { workId: work.workId, worktree: realpathSync.native(path), base: intTip, failures: 0 });
    await saveUnit(u.id, { status: "running", workId: u.workId, worktree: u.worktree, base: intTip, failures: 0, reason: null });
    // idea-3408: the authorized revision, and the integration tip at the authorized target or past it only through the
    // wave's own reviewed ff merges (waveChain). Anything else refuses, with the owner's next step as the reason.
    if (!work.authRevision || !work.targetSha)
      return toOwner("needs-owner", "PROMISE_UNAUTHORIZED", promiseHint(wave, u, "PROMISE_UNAUTHORIZED", work));
    if (!waveChain(wave, work.targetSha, intTip, git))
      return toOwner("needs-owner", "INTEGRATION_FOREIGN", promiseHint(wave, u, "INTEGRATION_FOREIGN", work));
    await log({ event: "start-unit", unit: u.id, workId: u.workId });
  } else if (u.base !== intTip) {
    // The integration branch moved under a running unit: its base is stale. Never rebase it here.
    return toOwner("needs-owner", "STALE_BRANCH");
  }

  for (;;) {
    const at = u.failures ? "retry" : "dispatch";
    // Dispatch and retry: the bound run id is re-read right before every call (dispatchGrant checks it again).
    try { requireRun(project, wave, readSchedulerState(opts)); }
    catch (e) { return { stop: e.code ?? "CONTROLLER_STALE", at }; }
    let receipt = null, error = null;
    try {
      const runnerInstance = opts.runnerInstance ?? readRunnerInstance(opts);
      receipt = await wb.dispatch(u.workId, { cwd: u.worktree, targetBranch: target, retryCap: wave.retryCap ?? 1,
        stakes: wave.stakes ?? "normal", stakesReason: wave.stakesReason ?? undefined, runId: wave.runId,
        bootId: opts.bootId ?? null, runnerInstance,
        ...(u.brief ? { brief: u.brief } : {}) },
      { ...opts, backend: opts.backend, spawnWorker: opts.spawnWorker, withWaveMutex: opts.withWaveMutex ?? withWaveMutex });
    } catch (e) { error = e; }
    if (error && STOP_TICK.has(error.code)) return { stop: error.code, at };
    if (error?.code === "RETRY_CAP") return toOwner("parked", "RETRY_CAP");
    if (error && NEEDS_OWNER.has(error.code)) return toOwner("needs-owner", error.code);
    if (!error && receipt?.ok) return mergeUnit(wave, u, receipt, { git, wb, opts, log, saveUnit, toOwner, retire });
    u.failures = (u.failures ?? 0) + 1;
    const reason = error?.code ?? (error ? "DISPATCH_FAILED" : "NO_RECEIPT");
    await saveUnit(u.id, { failures: u.failures, reason });
    await log({ event: "unit-failed", unit: u.id, code: reason, workId: u.workId });
    if (u.failures >= WAVE_MAX_FAILURES) return toOwner("parked", reason);
  }
}

const isGitTimeout = e => Boolean(e && (e.code === "ETIMEDOUT" || e.killed === true || e.signal === "SIGTERM"));
const classifyMergeGitError = e => (isGitTimeout(e) ? "MERGE_TIMEOUT" : "MERGE_GIT_ERROR");
const runMergeGit = fn => {
  try { return { ok: true, value: fn() }; }
  catch (e) {
    if (e?.code === "INVALID_BRANCH") throw e;
    return { ok: false, stop: classifyMergeGitError(e) };
  }
};

export async function mergeUnit(wave, u, receipt, ctx = {}) {
  const opts = ctx.opts ?? {};
  const repo = projectRepo(wave.project, opts);
  const git = ctx.git ?? gitIn(repo);
  const wb = ctx.wb ?? { ...defaultWaveBackend, ...opts.waveBackend };
  const log = ctx.log ?? (async () => {});
  const saveUnit = ctx.saveUnit ?? (async () => {});
  const toOwner = ctx.toOwner ?? (async (status, code) => ({ status, code }));
  const retire = ctx.retire ?? (async () => true);
  const { project, integrationBranch: target } = wave;
  assertIntegrationBranch(target);
  const tipRead = runMergeGit(() => refSha(git, u.branch));
  if (!tipRead.ok) return { stop: tipRead.stop, at: "merge" };
  const tip = tipRead.value;
  if (receipt.branch !== u.branch || receipt.targetBranch !== target || receipt.base !== u.base || receipt.tip !== tip ||
      receipt.workId !== u.workId) return toOwner("needs-owner", "RECEIPT_MISMATCH");
  const baseRead = runMergeGit(() => refSha(git, target));
  if (!baseRead.ok) return { stop: baseRead.stop, at: "merge" };
  if (baseRead.value !== u.base) return toOwner("needs-owner", "STALE_BRANCH");
  try {
    if (!isAncestor(git, u.base, tip)) return toOwner("needs-owner", "NON_FF");
  } catch (e) {
    return { stop: classifyMergeGitError(e), at: "merge" };
  }

  const projectKey = keyOf(project);
  const guardRef = waveGuardRef(project);
  const bootId = typeof opts.bootId === "string" && opts.bootId.trim() ? opts.bootId.trim() : null;
  const mutex = opts.withWaveMutex ?? withWaveMutex;

  return mutex(projectKey, async () => {
    // 1. Pre-check authority, promise binding, owner ok, bootId, ancestry, and worktree checkout (H2).
    const preState = readSchedulerState(opts);
    try {
      requireRun(project, wave, preState);
      assertWaveWorkPromise(preState, preState.work?.[u.workId], undefined, { stage: "merge", targetBranch: target, homeDir: opts.homeDir, requireOwnerOk: true });
    } catch (e) {
      if (["WAVE_WORK_SUPERSEDED", "WAVE_EPOCH_STALE", "WAVE_EPOCH_MISSING", "WAVE_SPAWN_UNSETTLED", "WAVE_WORK_MISSING", WAVE_OWNER_OK_REFUSAL].includes(e?.code)) {
        return { stop: e.code, at: "merge" };
      }
      if (e?.code === "PROMISE_STALE") return toOwner("needs-owner", "PROMISE_STALE");
      if (e?.code === "CONTROLLER_STALE") return { stop: "CONTROLLER_STALE", at: "merge" };
      throw e;
    }
    const curWave = preState.waves?.[projectKey];
    const curUnit = curWave?.units?.find(x => x.id === u.id);
    if (!curWave || !curUnit) {
      return { stop: WAVE_OWNER_OK_REFUSAL, at: "merge" };
    }
    if (!bootId) return { stop: "BOOT_ID_REQUIRED", at: "merge" };
    if (curUnit?.mergeIntent) return { stop: "MERGE_IN_PROGRESS", at: "merge" };
    const preTargetRead = runMergeGit(() => refSha(git, target));
    if (!preTargetRead.ok) return { stop: preTargetRead.stop, at: "merge" };
    if (preTargetRead.value !== u.base) return toOwner("needs-owner", "STALE_BRANCH");
    try {
      if (!isAncestor(git, u.base, tip)) return toOwner("needs-owner", "NON_FF");
    } catch (e) {
      return { stop: classifyMergeGitError(e), at: "merge" };
    }
    const preWtRead = runMergeGit(() => worktreeOf(git, target));
    if (!preWtRead.ok) return { stop: preWtRead.stop, at: "merge" };
    if (preWtRead.value) {
      return { stop: "INTEGRATION_BRANCH_CHECKED_OUT", at: "merge" };
    }

    // 2. H1: Create unique guard commit carrying mergeIntent.id and bootId; refuse any reused/colliding guardSha.
    const mergeIntentId = opts.mergeIntentId ?? randomUUID();
    const createGuard = opts.waveHooks?.createGuardCommit ?? createGuardCommit;
    let guardSha;
    try {
      guardSha = await createGuard(repo, { project, mergeIntentId, bootId });
    } catch (e) {
      if (e?.code === "BOOT_ID_REQUIRED") return { stop: "BOOT_ID_REQUIRED", at: "merge" };
      return { stop: classifyMergeGitError(e), at: "merge" };
    }
    const existingGuardSha = fullRefSha(git, guardRef);
    if (!SHA_RE.test(guardSha ?? "") || guardSha === curUnit?.lastGuardSha || (existingGuardSha && existingGuardSha === guardSha)) {
      return { stop: "MERGE_GUARD_COLLISION", at: "merge" };
    }
    try {
      git("update-ref", guardRef, guardSha);
    } catch (e) {
      return { stop: classifyMergeGitError(e), at: "merge" };
    }
    await opts.waveHooks?.afterGuardWritten?.({ guardRef, guardSha, mergeIntentId, bootId });

    // 3. Persist mergeIntent inside mutateWave (re-verifying authority + CAS + ownerOk under the state lock).
    let mergeIntent = null;
    try {
      await updateWaveState(project, "wave-merge-open", opts, (w, state) => {
        if (!w) waveFail("no wave for project", "NO_WAVE", 404);
        requireRun(project, w, state);
        const { unit } = assertWaveWorkPromise(state, state.work?.[u.workId], undefined, { stage: "merge", targetBranch: target, homeDir: opts.homeDir, requireOwnerOk: true });
        if (unit.mergeIntent) waveFail("merge already in progress", "MERGE_IN_PROGRESS", 409);
        mergeIntent = {
          id: mergeIntentId,
          workId: u.workId,
          epoch: unit.bindEpoch,
          bootId,
          runId: w.runId,
          fromSha: u.base,
          toSha: tip,
          guardSha,
          branch: target,
          openedAt: now(opts),
        };
        unit.mergeIntent = mergeIntent;
        unit.lastGuardSha = guardSha;
        return w;
      });
    } catch (e) {
      deleteGuardRefIfOurs(git, guardRef, guardSha);
      if (["WAVE_WORK_SUPERSEDED", "WAVE_EPOCH_STALE", "WAVE_EPOCH_MISSING", "WAVE_SPAWN_UNSETTLED", "WAVE_WORK_MISSING", "MERGE_IN_PROGRESS", "waiting-ok"].includes(e?.code)) {
        return { stop: e.code, at: "merge" };
      }
      if (e?.code === "PROMISE_STALE") return toOwner("needs-owner", "PROMISE_STALE");
      if (e?.code === "CONTROLLER_STALE") return { stop: "CONTROLLER_STALE", at: "merge" };
      if (isFileLockError(e)) return { stop: "STATE_BUSY", at: "merge" };
      throw e;
    }
    await opts.waveHooks?.afterMergeIntentPersisted?.({ mergeIntent, guardRef, guardSha });

    // 4. H3: Single atomic `git update-ref --stdin` transaction.
    const txn = buildMergeUpdateRefTxn({ guardRef, guardSha, integrationBranch: target, fromSha: u.base, toSha: tip });
    await opts.waveHooks?.beforeUpdateRefTxn?.({ txn, guardRef, guardSha, mergeIntent });
    const runTxn = opts.waveHooks?.execUpdateRefTxn ?? execMergeUpdateRefTxn;
    try {
      await runTxn(repo, txn, MERGE_GIT_TIMEOUT_MS);
    } catch (e) {
      try { deleteGuardRefIfOurs(git, guardRef, guardSha); } catch {}
      let afterSha;
      try { afterSha = refSha(git, target); }
      catch (readErr) {
        return { stop: isGitTimeout(e) || isGitTimeout(readErr) ? "MERGE_TIMEOUT" : "MERGE_GIT_ERROR", at: "merge" };
      }
      if (afterSha === u.base) {
        await updateWaveState(project, "wave-merge-abort", opts, w => {
          const unit = w?.units?.find(x => x.id === u.id);
          if (unit?.mergeIntent?.id === mergeIntentId) unit.mergeIntent = null;
          return w;
        });
        if (isGitTimeout(e)) return { stop: "MERGE_TIMEOUT", at: "merge" };
        if (typeof e?.status === "number") return { stop: "MERGE_TXN_ABORTED", at: "merge" };
        return { stop: "MERGE_GIT_ERROR", at: "merge" };
      }
      if (afterSha !== tip) {
        await updateWaveState(project, "wave-merge-stale-abort", opts, w => {
          const unit = w?.units?.find(x => x.id === u.id);
          if (unit?.mergeIntent?.id === mergeIntentId) unit.mergeIntent = null;
          return w;
        });
        return toOwner("needs-owner", "STALE_BRANCH");
      }
    }
    await opts.waveHooks?.afterUpdateRefTxn?.({ mergeIntent, guardRef, guardSha });

    const postTargetRead = runMergeGit(() => refSha(git, target));
    if (!postTargetRead.ok) return { stop: postTargetRead.stop, at: "merge" };
    if (postTargetRead.value !== tip) {
      deleteGuardRefIfOurs(git, guardRef, guardSha);
      await updateWaveState(project, "wave-merge-non-ff-abort", opts, w => {
        const unit = w?.units?.find(x => x.id === u.id);
        if (unit?.mergeIntent?.id === mergeIntentId) unit.mergeIntent = null;
        return w;
      });
      return toOwner("needs-owner", "NON_FF");
    }

    // 5. H2 Post-check: re-check `git worktree list --porcelain` after the move.
    // If the branch was checked out in between: keep the new tip, clear mergeIntent, set visible needs-owner
    // INTEGRATION_BRANCH_CHECKED_OUT, retire work parked, do NOT report clean success, and NEVER reset that tree.
    const postWtRead = runMergeGit(() => worktreeOf(git, target));
    if (!postWtRead.ok) return { stop: postWtRead.stop, at: "merge" };
    const racedWorktree = postWtRead.value;
    if (racedWorktree) {
      await updateWaveState(project, "wave-merge-checked-out", opts, w => {
        const unit = w?.units?.find(x => x.id === u.id);
        if (unit) {
          unit.mergeIntent = null;
          unit.tip = tip;
          unit.status = "needs-owner";
          unit.reason = "INTEGRATION_BRANCH_CHECKED_OUT";
          unit.needsOwner = true;
          unit.updatedAt = now(opts);
        }
        return w;
      });
      Object.assign(u, { status: "needs-owner", tip, reason: "INTEGRATION_BRANCH_CHECKED_OUT", needsOwner: true, mergeIntent: null });
      await log({ event: "needs-owner", unit: u.id, code: "INTEGRATION_BRANCH_CHECKED_OUT", workId: u.workId, worktree: racedWorktree });
      try { await wb.retireWork(u.workId, { outcome: "parked", reason: "INTEGRATION_BRANCH_CHECKED_OUT" }, opts); }
      catch (err) { console.warn(`wave-loop: retire ${u.workId} failed after raced checkout: ${err?.message}`); }
      return { stop: "INTEGRATION_BRANCH_CHECKED_OUT", at: "merge" };
    }

    // 6. Clean completion.
    await updateWaveState(project, "wave-merge-complete", opts, w => {
      const unit = w?.units?.find(x => x.id === u.id);
      if (unit) {
        unit.mergeIntent = null;
        unit.status = "merged";
        unit.tip = tip;
        unit.mergedAt = now(opts);
        unit.reason = null;
        unit.needsOwner = false;
        unit.updatedAt = now(opts);
      }
      return w;
    });
    Object.assign(u, { status: "merged", tip, reason: null, mergeIntent: null });
    await log({ event: "merged", unit: u.id, workId: u.workId });
    if (!(await retire(u))) return { stop: "RETIRE_FAILED", at: "retire" };
  });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; }
}

function isRunnerProvenDead(oldRunner, curRunner, opts = {}) {
  if (!oldRunner || typeof oldRunner.pid !== "number") return false;
  const aliveFn = opts.isPidAlive ?? pidAlive;
  const pStartFn = opts.getProcessStart ?? processStart;
  const pidDead = !aliveFn(oldRunner.pid);
  let startMismatch = false;
  if (!pidDead && oldRunner.processStart) {
    const curStart = pStartFn(oldRunner.pid);
    if (curStart && curStart !== oldRunner.processStart) startMismatch = true;
  }
  if (!pidDead && !startMismatch) return false;
  if (curRunner && curRunner.pid === oldRunner.pid &&
      (!oldRunner.lockStartedAt || curRunner.lockStartedAt === oldRunner.lockStartedAt)) {
    return false;
  }
  return true;
}

/**
 * Boot reconcile (C1-C13, H-2, H-3, H-4): runs once at server boot after server.lock is acquired and wave migration
 * completes. Leaves current-boot (bootId === currentBootId) claims/intents untouched (C1), settles older-boot
 * spawnClaims against live runner roster + runner liveness (C2-C4), deletes orphan guard refs (C5), and aborts or
 * completes older-boot mergeIntents (C6-C13).
 */
export async function reconcileWavesOnBoot(opts = {}) {
  const currentBootId = opts.bootId ?? null;
  const state = readSchedulerState(opts);
  const waves = state.waves ?? {};
  const report = { ok: true, bootId: currentBootId, actions: [], errors: [] };

  let rosterFetched = false;
  let roster = null;
  let rosterError = null;
  const getRoster = async () => {
    if (rosterFetched) return { roster, error: rosterError };
    rosterFetched = true;
    if (!opts.backend || typeof opts.backend.listAgents !== "function") {
      rosterError = new Error("runner backend unavailable");
      return { roster: null, error: rosterError };
    }
    try {
      const list = await opts.backend.listAgents();
      roster = Array.isArray(list) ? list : [];
    } catch (e) {
      rosterError = e;
    }
    return { roster, error: rosterError };
  };

  for (const [projectKey, wave] of Object.entries(waves)) {
    if (!wave || !Array.isArray(wave.units)) continue;
    const project = wave.project ?? projectKey;
    await (opts.withWaveMutex ?? withWaveMutex)(projectKey, async () => {
      let repo = null;
      let git = null;
      try {
        repo = projectRepo(project, opts);
        git = gitIn(repo);
      } catch {
        repo = null;
        git = null;
      }

      // C5: delete orphan refs/vibesquad/wave-guard/* when no matching open mergeIntent exists.
      if (git) {
        const hasOpenMergeIntent = wave.units.some(u => Boolean(u.mergeIntent));
        const guardRef = waveGuardRef(project);
        if (!hasOpenMergeIntent && fullRefSha(git, guardRef)) {
          deleteGuardRef(git, guardRef);
          report.actions.push({ project, code: "C5_ORPHAN_GUARD_DELETED", guardRef });
        }
        // Also sweep any other orphan wave-guard refs in the same repo that have no open mergeIntent in state.waves.
        try {
          const allGuards = git("for-each-ref", "--format=%(refname)", WAVE_GUARD_REF_PREFIX).split("\n").filter(Boolean);
          for (const ref of allGuards) {
            const pKey = ref.slice(WAVE_GUARD_REF_PREFIX.length).toLowerCase();
            const pWave = state.waves?.[pKey];
            const pHasIntent = Boolean(pWave?.units?.some(u => Boolean(u.mergeIntent)));
            if (!pHasIntent) {
              deleteGuardRef(git, ref);
              if (ref !== guardRef) report.actions.push({ project: pKey, code: "C5_ORPHAN_GUARD_DELETED", guardRef: ref });
            }
          }
        } catch {}
      }

      for (const unitSnap of wave.units) {
        // --- Reconcile spawnClaim (C1, C2, C3, C4) ---
        if (unitSnap.spawnClaim && !unitSnap.spawnClaim.cancelPending) {
          const claim = unitSnap.spawnClaim;
          if (currentBootId && claim.bootId === currentBootId) {
            // C1: current-boot claim is owned by an active task; leave untouched.
            report.actions.push({ project, unit: unitSnap.id, code: "C1_CURRENT_BOOT_SPAWN_KEPT", claimId: claim.id });
          } else {
            const { roster: agents, error: rErr } = await getRoster();
            const match = !rErr && Array.isArray(agents)
              ? agents.find(a => a?.labels?.["vs.scheduler-attempt"] === claim.id)
              : null;
            if (match?.id) {
              // C2: roster has matching agent -> bind step.agentId only if ownerOk + epoch + work binding are still valid;
              // otherwise refuse to bind, mark cancelPending, and cancel the late agent (fail closed).
              let bindRefusal = null;
              await updateWaveState(project, "wave-reconcile-spawn-bind", opts, (w, st) => {
                const u = w?.units?.find(x => x.id === unitSnap.id);
                if (!u || u.spawnClaim?.id !== claim.id) return w;
                const row = st.work?.[claim.workId];
                const step = row?.dispatch?.attempts?.find(a => a.id === claim.id);
                const ts = now(opts);
                try {
                  assertWaveWorkPromise(st, row, u, { targetBranch: w.integrationBranch, homeDir: opts.homeDir, requireOwnerOk: true });
                  if (u.bindEpoch !== claim.epoch) {
                    const err = new Error("wave unit bindEpoch moved since spawnClaim");
                    err.code = "WAVE_EPOCH_STALE";
                    throw err;
                  }
                } catch (err) {
                  bindRefusal = err?.code || "WAVE_EPOCH_STALE";
                  u.spawnClaim = {
                    ...claim,
                    status: "cancel-pending",
                    cancelPending: true,
                    lateAgentId: match.id,
                    refusalCode: bindRefusal,
                    cancelRequestedAt: ts,
                    cancelAttempts: 0,
                    lastCancelError: null,
                  };
                  if (step) {
                    step.settleRefused = { code: bindRefusal, agentId: match.id, at: ts };
                  }
                  return w;
                }
                if (step && !step.agentId) step.agentId = match.id;
                u.lastClearedSpawnClaim = { ...claim, clearedAt: ts, reason: "boot-reconcile-bound", agentId: match.id };
                u.spawnClaim = null;
                return w;
              });
              if (bindRefusal) {
                await retryPendingSpawnCancel(project, unitSnap.id, {
                  ...opts,
                  backend: opts.backend,
                  withWaveMutex: (_k, fn) => fn(),
                });
                report.ok = false;
                report.errors.push({ project, unit: unitSnap.id, code: bindRefusal, status: 409, claimId: claim.id, agentId: match.id });
              } else {
                report.actions.push({ project, unit: unitSnap.id, code: "C2_SPAWN_BOUND", claimId: claim.id, agentId: match.id });
              }
            } else if (!rErr && isRunnerProvenDead(claim.runnerInstance, readRunnerInstance(opts), opts)) {
              // C3: empty roster + creator runner proven dead -> pop unsettled step and clear spawnClaim.
              await updateWaveState(project, "wave-reconcile-spawn-pop", opts, (w, st) => {
                const u = w?.units?.find(x => x.id === unitSnap.id);
                if (!u || u.spawnClaim?.id !== claim.id) return w;
                const row = st.work?.[claim.workId];
                if (row?.dispatch?.attempts?.length) {
                  const last = row.dispatch.attempts.at(-1);
                  if (last?.id === claim.id && !last.agentId) {
                    row.dispatch.attempts.pop();
                    if (!row.dispatch.attempts.length) delete row.dispatch;
                  }
                }
                u.lastClearedSpawnClaim = { ...claim, clearedAt: now(opts), reason: "boot-reconcile-dead-runner" };
                u.spawnClaim = null;
                return w;
              });
              report.actions.push({ project, unit: unitSnap.id, code: "C3_SPAWN_POPPED", claimId: claim.id });
            } else {
              // C4: same runner still alive or roster unreachable -> refuse visibly WAVE_SPAWN_UNSETTLED; keep spawnClaim.
              await updateWaveState(project, "wave-reconcile-spawn-unsettled", opts, w => {
                const u = w?.units?.find(x => x.id === unitSnap.id);
                if (u?.spawnClaim?.id === claim.id) {
                  u.spawnClaim.reconcileError = "WAVE_SPAWN_UNSETTLED";
                  u.spawnClaim.reconcileCheckedAt = now(opts);
                }
                return w;
              });
              report.ok = false;
              report.errors.push({ project, unit: unitSnap.id, code: "WAVE_SPAWN_UNSETTLED", status: 409, claimId: claim.id });
            }
          }
        }

        // --- Reconcile mergeIntent (C1, C6-C13) ---
        if (unitSnap.mergeIntent) {
          const intent = unitSnap.mergeIntent;
          if (currentBootId && intent.bootId === currentBootId) {
            // C1: current-boot mergeIntent is owned by an active task; leave untouched.
            report.actions.push({ project, unit: unitSnap.id, code: "C1_CURRENT_BOOT_MERGE_KEPT", mergeIntentId: intent.id });
            continue;
          }
          const guardRef = waveGuardRef(project);
          // H-2 boot abort: delete guard ref FIRST before reading refs/heads/<integrationBranch>.
          if (git) deleteGuardRef(git, guardRef);

          let curSha = null;
          let readFailed = false;
          if (!git) {
            readFailed = true;
          } else {
            try {
              const readRef = opts.waveHooks?.readIntegrationRef ?? ((g, b) => refSha(g, b));
              curSha = readRef(git, intent.branch);
              if (!SHA_RE.test(curSha ?? "")) readFailed = true;
            } catch {
              readFailed = true;
            }
          }

          if (readFailed) {
            // C12 (unreadable): refuse INTEGRATION_REF_UNREADABLE (409) and keep mergeIntent.
            await updateWaveState(project, "wave-reconcile-merge-unreadable", opts, w => {
              const u = w?.units?.find(x => x.id === unitSnap.id);
              if (u?.mergeIntent?.id === intent.id) {
                u.mergeIntent.reconcileError = "INTEGRATION_REF_UNREADABLE";
                u.mergeIntent.reconcileCheckedAt = now(opts);
              }
              return w;
            });
            report.ok = false;
            report.errors.push({ project, unit: unitSnap.id, code: "INTEGRATION_REF_UNREADABLE", status: 409, mergeIntentId: intent.id });
            continue;
          }

          if (curSha === intent.fromSha) {
            // C6 / C7 / C8: guard deleted and ref is still at fromSha -> clear mergeIntent, keep unit running.
            await updateWaveState(project, "wave-reconcile-merge-aborted", opts, w => {
              const u = w?.units?.find(x => x.id === unitSnap.id);
              if (u?.mergeIntent?.id === intent.id) {
                u.mergeIntent = null;
                if (u.status !== "merged") u.status = "running";
                u.updatedAt = now(opts);
              }
              return w;
            });
            report.actions.push({ project, unit: unitSnap.id, code: "C6_C7_MERGE_ABORTED", mergeIntentId: intent.id });
            continue;
          }

          if (curSha === intent.toSha) {
            // C13: post-move worktree check.
            const checkedOut = worktreeOf(git, intent.branch);
            if (checkedOut) {
              await updateWaveState(project, "wave-reconcile-merge-checked-out", opts, w => {
                const u = w?.units?.find(x => x.id === unitSnap.id);
                if (u?.mergeIntent?.id === intent.id) {
                  u.mergeIntent = null;
                  u.tip = intent.toSha;
                  u.status = "needs-owner";
                  u.reason = "INTEGRATION_BRANCH_CHECKED_OUT";
                  u.needsOwner = true;
                  u.updatedAt = now(opts);
                }
                return w;
              });
              if (intent.workId) {
                try { await retireWork(intent.workId, { outcome: "parked", reason: "INTEGRATION_BRANCH_CHECKED_OUT" }, opts); } catch {}
              }
              report.ok = false;
              report.errors.push({ project, unit: unitSnap.id, code: "INTEGRATION_BRANCH_CHECKED_OUT", status: 409, mergeIntentId: intent.id, worktree: checkedOut });
              continue;
            }

            // C10 vs C11: check runId + ownerOkValid + epoch.
            const freshState = readSchedulerState(opts);
            const freshWave = freshState.waves?.[projectKey];
            const freshUnit = freshWave?.units?.find(x => x.id === unitSnap.id);
            const workRow = intent.workId ? freshState.work?.[intent.workId] : null;
            const authorityIntact = Boolean(
              freshWave &&
              freshUnit &&
              intent.runId &&
              storedRunId(freshState, project) === intent.runId &&
              freshWave.runId === intent.runId &&
              freshUnit.bindEpoch === intent.epoch &&
              !workRow?.superseded &&
              ownerOkValid(freshWave, freshUnit, opts),
            );

            if (!authorityIntact) {
              // C11: authority moved after update-ref landed -> keep tip, needs-owner MERGE_AUTHORITY_MOVED, retire parked.
              await updateWaveState(project, "wave-reconcile-merge-authority-moved", opts, w => {
                const u = w?.units?.find(x => x.id === unitSnap.id);
                if (u?.mergeIntent?.id === intent.id) {
                  u.mergeIntent = null;
                  u.tip = intent.toSha;
                  u.status = "needs-owner";
                  u.reason = "MERGE_AUTHORITY_MOVED";
                  u.needsOwner = true;
                  u.updatedAt = now(opts);
                }
                return w;
              });
              if (intent.workId) {
                try { await retireWork(intent.workId, { outcome: "parked", reason: "MERGE_AUTHORITY_MOVED" }, opts); } catch {}
              }
              report.ok = false;
              report.errors.push({ project, unit: unitSnap.id, code: "MERGE_AUTHORITY_MOVED", status: 409, mergeIntentId: intent.id });
              continue;
            }

            // C10: ref == toSha, authority intact, branch not checked out -> complete merged, retire done, units: 1.
            await updateWaveState(project, "wave-reconcile-merge-complete", opts, w => {
              const u = w?.units?.find(x => x.id === unitSnap.id);
              if (u?.mergeIntent?.id === intent.id) {
                u.mergeIntent = null;
                u.status = "merged";
                u.tip = intent.toSha;
                u.mergedAt = now(opts);
                u.reason = null;
                u.needsOwner = false;
                u.updatedAt = now(opts);
              }
              return w;
            });
            if (intent.workId) {
              try {
                if (!(workRow?.spend?.units >= 1)) await recordWorkSpend(intent.workId, { units: 1 }, opts);
              } catch {}
              try { await retireWork(intent.workId, { outcome: "merged", verificationSha: intent.toSha }, opts); } catch {}
            }
            report.actions.push({ project, unit: unitSnap.id, code: "C10_MERGE_COMPLETED", mergeIntentId: intent.id, tip: intent.toSha });
            continue;
          }

          // C12 (foreign): curSha !== fromSha && curSha !== toSha -> refuse INTEGRATION_FOREIGN (409) and keep mergeIntent.
          await updateWaveState(project, "wave-reconcile-merge-foreign", opts, w => {
            const u = w?.units?.find(x => x.id === unitSnap.id);
            if (u?.mergeIntent?.id === intent.id) {
              u.mergeIntent.reconcileError = "INTEGRATION_FOREIGN";
              u.mergeIntent.reconcileCheckedAt = now(opts);
              u.mergeIntent.observedSha = curSha;
            }
            return w;
          });
          report.ok = false;
          report.errors.push({ project, unit: unitSnap.id, code: "INTEGRATION_FOREIGN", status: 409, mergeIntentId: intent.id, observedSha: curSha });
        }
      }
    });
  }

  return report;
}

/** Read-only summary for status readers (CLI, Timeline): units with status/waiting and the integration tip. */
export function waveStatus(project, opts = {}) {
  const key = keyOf(project);
  const mig = getWaveMigrationStatus(opts);
  const conflict = mig.conflicts?.[key] ?? null;
  const wave = readWave(project, opts);
  if (!wave) {
    if (!mig.ok) {
      return {
        project,
        wave: null,
        needsOwner: true,
        status: "needs-owner",
        reason: mig.code ?? "WAVE_MIGRATION_FAILED",
        migrationError: { code: mig.code ?? "WAVE_MIGRATION_FAILED", error: mig.error },
      };
    }
    return null;
  }
  // idea-3418: the latest tick stop since the last start, with its owner hint.
  const evs = Array.isArray(wave.events) ? wave.events : [];
  const startAt = evs.findLastIndex(e => e.event === "start");
  const last = evs.findLastIndex(e => e.event === "stop");
  const stopEv = last > startAt ? evs[last] : null;
  const lastStop = stopEv && { code: stopEv.code, ts: stopEv.ts,
    hint: STOP_HINTS[stopEv.code]?.replace("<project>", wave.project) ?? null };
  const pendingCancels = wave.units
    .filter(u => u?.spawnClaim?.cancelPending)
    .map(u => ({
      unitId: u.id,
      claimId: u.spawnClaim.id,
      lateAgentId: u.spawnClaim.lateAgentId ?? null,
      status: "cancel-pending",
      lastCancelError: u.spawnClaim.lastCancelError ?? null,
      cancelAttempts: u.spawnClaim.cancelAttempts ?? 0,
    }));
  return {
    ...wave,
    lastStop,
    ...(!mig.ok && { needsOwner: true, migrationError: { code: mig.code ?? "WAVE_MIGRATION_FAILED", error: mig.error } }),
    ...(conflict && { needsOwner: true, conflict }),
    ...(pendingCancels.length > 0 && { pendingCancels }),
    units: wave.units.map(u => ({ ...u, ownerOk: u.ownerOk && { by: u.ownerOk.by, at: u.ownerOk.at,
      quote: u.ownerOk.quote, valid: ownerOkValid(wave, u, opts) } })),
  };
}
