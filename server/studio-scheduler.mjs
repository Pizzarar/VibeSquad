import { requireWake, wakeFields, withExactWakeOrigins } from "./wake-origin.mjs";
import { wakeRecord } from "../runner/wake-record.mjs";
import { execFileSync } from "node:child_process";
import { entryVerdict, evaluateVerdictGate, GATE_EXIT, isTargetVerdictRecord, reviewTurnText, verifyReviewerChainScope } from "./verdict.mjs";
import { repoRoot, resolveInRepo } from "./push-guard.mjs";
import { briefRefOk, laneWorkingDir, resolveProjectPath } from "./brief-path.mjs";
import { inspectReview, verifyReview } from "./review-risk.mjs";
import { reviewFamilyOf } from "./review-writer.mjs";
import { routeTierOf } from "./spawn-route.mjs";
import { STAKES_VALUES } from "./risk-classifier.mjs";
import { requiresSeparateAuthority, checkStudioSpawnGate, reconcileSlots, validateWorkLimits, checkActiveCapacity } from "./studio-allocator.mjs";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { localTokenPath, readLocalToken } from "./local-token.mjs";
import fs, { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertAuthorizedPromise, currentLanding, isTargetSha, readLaneProposals } from "./proposals.mjs";
import { readOpenUnitsSync, timelineUnitsOf, GOAL_MAX } from "./lane-open-units.mjs";
import { parseTaskCompletion, taskCommit } from "./task-completion.mjs";
import { getTimelineHistory } from "./timeline-history.mjs";
import { gitCommonDirOf } from "./stale-runtime.mjs";
import { applyCodeTruthToHistory, codeTruthUnitKey, getTimelineCodeTruth, resolveRunningScope } from "./timeline-code-truth.mjs";
import { workStoppedOf } from "./work-stopped.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import { updateJsonFile, withFileLock } from "./file-lock.mjs";
import { storePath } from "./playable-store.mjs";
import { getJudgingSession, isValidProjectSlug, parkJudgingSession, resumeJudgingSession } from "./playable-versions.mjs";
import { effectiveAgentRole, findLaneInRegistry, isLiveAgent, isRemovedLane } from "./identity.mjs";
import { directionOf, foldersOf, isTeamAsleep, laneControllerOf, projectControllerOf, readTeamsConfig, resolveTeamsFilePath, vibesquadHome } from "./teams-file.mjs";
import { readJsonFileWithBom } from "./user-settings.mjs";
import { loadRegistry, registryFault, resolveLane, resolveTeam } from "./registry-resolve.mjs";
import { addSpecialistMember, closeSpecialistTeam, dispatchSpecialistTeam, flushPendingSchedulerSyncFailures, getSpecialistTeam, listSpecialistTeams, recordSpecialistMemberOutcome, recordSpecialistSyncFailure } from "./specialist-teams.mjs";

const home = opts => resolve(opts.homeDir || vibesquadHome());
const stateFile = opts => join(home(opts), "studio-scheduler", "state.json");
export const privateTeamsFile = opts => home(opts) !== vibesquadHome() ? join(home(opts), "teams.json") : undefined;
export const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * True when (teamId, laneId) is controlled by One Chat — either via an explicit lane controller or
 * project-only One Chat scope (controller="one-chat" with no manual lanes configured, laneId===teamId).
 */
export function isOneChatWorkScope(teamId, laneId, cfg) {
  if (laneControllerOf(teamId, laneId, cfg) === "one-chat") return true;
  const reg = loadRegistry(cfg);
  if (reg.faulted) return false;
  const hit = resolveTeam(reg, teamId);
  if (hit.kind !== "found" || hit.team.controller !== "one-chat") return false;
  const lanes = Array.isArray(hit.team.lanes) ? hit.team.lanes : [];
  return lanes.length === 0 && same(laneId, hit.team.id);
}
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

// Status is read-only: same registry as teams(), but a BOM teams.json is read as-is, never scrubbed back to disk.
function readonlyTeams(opts) {
  if (opts.teamsConfig || privateTeamsFile(opts)) return teams(opts);
  const res = readJsonFileWithBom(resolveTeamsFilePath(opts.rootDir), { label: "teams.json", fallback: null, recordWarning: false, rewriteBom: false });
  const data = res.data && typeof res.data === "object" ? res.data : {};
  return { teams: Array.isArray(data.teams) ? data.teams : [], folders: foldersOf(data) };
}

export function readSchedulerState(opts = {}) {
  return readJson(stateFile(opts), { projects: {}, work: {}, events: [], opLog: {}, opOrder: [], pending: {}, waves: {} });
}

const WAVE_REF_RE = /^wave:([A-Za-z0-9][\w.-]{0,63})\/([A-Za-z0-9][\w.-]{0,63})$/;

export function parseWaveRef(ref) {
  if (typeof ref !== "string") return null;
  const m = WAVE_REF_RE.exec(ref);
  return m ? { wave: m[1], unitId: m[2] } : null;
}

export function resolveWaveUnit(state, w) {
  if (!state || !w) return { wave: null, unit: null };
  const key = typeof w.project === "string" ? w.project.toLowerCase() : "";
  const wave = key && Object.hasOwn(state.waves ?? {}, key) ? state.waves[key] : null;
  if (!wave || !Array.isArray(wave.units)) return { wave: null, unit: null };
  const parsed = parseWaveRef(w.waveRef);
  if (parsed) {
    if (wave.wave !== parsed.wave) return { wave, unit: null };
    return { wave, unit: wave.units.find(u => u.id === parsed.unitId) ?? null };
  }
  return { wave, unit: wave.units.find(u => u.workId === w.workId) ?? null };
}

export function isWaveWork(state, w, opts = {}) {
  if (!w) return false;
  if (w.waveRef != null || w.bindEpoch != null || w.superseded === true) return true;
  if (same(w.lane, "feature-wave")) return true;
  if (typeof opts.targetBranch === "string" && opts.targetBranch.startsWith("integration/")) return true;
  if (typeof w.dispatch?.targetBranch === "string" && w.dispatch.targetBranch.startsWith("integration/")) return true;
  const key = typeof w.project === "string" ? w.project.toLowerCase() : "";
  const wave = key && Object.hasOwn(state?.waves ?? {}, key) ? state.waves[key] : null;
  return Boolean(wave && Array.isArray(wave.units) && wave.units.some(u => u.workId === w.workId));
}

const waveDepsOf = u => u?.dependsOnMerge == null ? [] : Array.isArray(u.dependsOnMerge) ? u.dependsOnMerge : [u.dependsOnMerge];
export const waveOwnerOkPayload = (wave, u, ok) => JSON.stringify([wave.project.toLowerCase(), wave.wave, wave.base,
  wave.integrationBranch, u.id, u.bindEpoch ?? 0, u.goal, u.branch, u.files, u.doneCheck, waveDepsOf(u), ok.by, ok.at, ok.quote]);
const waveOwnerOkKey = opts => readLocalToken(localTokenPath(home(opts)));
export const signWaveOwnerOk = (key, wave, u, ok) => createHmac("sha256", key).update(waveOwnerOkPayload(wave, u, ok)).digest("hex");

export const WAVE_OWNER_OK_REFUSAL = "waiting-ok";

export function ownerOkValid(wave, u, opts = {}) {
  if (!wave || !u || u.ownerOkStale) return false;
  const ok = u.ownerOk;
  if (!ok || typeof ok !== "object" || typeof ok.sig !== "string" || !/^[0-9a-f]{64}$/.test(ok.sig)) return false;
  const key = waveOwnerOkKey(opts);
  if (!key) return false;
  const want = Buffer.from(signWaveOwnerOk(key, wave, u, ok), "hex");
  return timingSafeEqual(want, Buffer.from(ok.sig, "hex"));
}

export function assertWaveOwnerOk(wave, u, opts = {}) {
  if (!ownerOkValid(wave, u, opts)) refuseDispatch(WAVE_OWNER_OK_REFUSAL, "owner ok is missing or stale");
  return true;
}

/**
 * Single-store wave promise/epoch CAS check (H4, M1, L2).
 * Called at grant (dispatchGrant/dispatchUnit), hook (before("agent.create") / checkStudioSpawnGate), and merge.
 * Refuses superseded work rows (WAVE_WORK_SUPERSEDED), missing epoch (WAVE_EPOCH_MISSING), stale epoch
 * (WAVE_EPOCH_STALE), mismatched promiseRef (PROMISE_STALE), invalid/stale/missing ownerOk (waiting-ok when
 * requireOwnerOk is set), and (when attemptId is provided) mismatched spawnClaim.
 */
export function assertWaveWorkPromise(state, w, unit, opts = {}) {
  if (!w) refuseDispatch("WAVE_WORK_MISSING");
  if (opts.checkMigration !== false) assertWaveStoreReady(w.project, state, opts);
  if (w.superseded === true) refuseDispatch("WAVE_WORK_SUPERSEDED");
  if (!Number.isSafeInteger(w.bindEpoch) || w.bindEpoch < 0) refuseDispatch("WAVE_EPOCH_MISSING");
  if (w.waveRef != null && !parseWaveRef(w.waveRef)) refuseDispatch("WAVE_EPOCH_MISSING");
  const resolved = unit
    ? { wave: state?.waves?.[typeof w.project === "string" ? w.project.toLowerCase() : ""] ?? null, unit }
    : resolveWaveUnit(state, w);
  if (!resolved.unit) refuseDispatch("WAVE_EPOCH_STALE");
  const u = resolved.unit;
  if (!Number.isSafeInteger(u.bindEpoch) || u.bindEpoch < 0) refuseDispatch("WAVE_EPOCH_MISSING");
  if (w.bindEpoch !== u.bindEpoch) refuseDispatch("WAVE_EPOCH_STALE");
  if (u.workId && u.workId !== w.workId) refuseDispatch("WAVE_WORK_SUPERSEDED");
  const expectedPromise = u.promiseRef ?? resolved.wave?.promiseRef ?? null;
  if (expectedPromise && w.promiseRef !== expectedPromise) refuseDispatch("PROMISE_STALE");
  if (opts.requireOwnerOk) assertWaveOwnerOk(resolved.wave, u, opts);
  if (opts.attemptId != null || opts.checkSpawnClaim) {
    const claim = u.spawnClaim;
    if (!claim || claim.id !== opts.attemptId || claim.workId !== w.workId) refuseDispatch("DISPATCH_STALE");
    if (claim.epoch !== u.bindEpoch) refuseDispatch("WAVE_EPOCH_STALE");
  }
  if (opts.stage === "merge" && u.spawnClaim) refuseDispatch("WAVE_SPAWN_UNSETTLED");
  return { wave: resolved.wave, unit: u, bindEpoch: u.bindEpoch };
}

function bumpUnitEpoch(state, unit, ts, reason) {
  const nextEpoch = (Number.isSafeInteger(unit.bindEpoch) && unit.bindEpoch >= 0 ? unit.bindEpoch : 0) + 1;
  unit.bindEpoch = nextEpoch;
  if (unit.spawnClaim && !unit.spawnClaim.cancelPending) {
    unit.lastClearedSpawnClaim = { ...unit.spawnClaim, clearedAt: ts, reason: reason ?? "epoch-bump" };
    unit.spawnClaim = null;
  }
  let supersededWorkId = null;
  if (unit.workId && Object.hasOwn(state.work, unit.workId)) {
    const old = state.work[unit.workId];
    old.superseded = true;
    old.supersededAt = ts;
    old.supersededByEpoch = nextEpoch;
    if (reason) old.supersededReason = reason;
    // Release the project's Deliver slot so a fresh work row for the new epoch can be created immediately.
    if (old.state !== "done") {
      old.state = "parked";
      old.parkedAt = ts;
    }
    if (Array.isArray(state.slots)) {
      state.slots = state.slots.filter(id => id !== unit.workId);
    }
    supersededWorkId = unit.workId;
  }
  if (Object.hasOwn(unit, "workId")) unit.workId = null;
  return { bindEpoch: nextEpoch, supersededWorkId };
}

const waveMigrationStateByHome = new Map();

function normalizeLegacyWaveForImport(raw) {
  const cloned = JSON.parse(JSON.stringify(raw));
  for (const u of cloned.units) {
    if (!Number.isSafeInteger(u.bindEpoch) || u.bindEpoch < 0) {
      u.bindEpoch = 0;
      if (u.ownerOk) {
        u.ownerOkStale = true;
        if (!u.reason && ["pending", "running"].includes(u.status)) u.waiting = "OWNER_OK_STALE";
      }
    }
    if (u.spawnClaim === undefined) u.spawnClaim = null;
  }
  return JSON.parse(JSON.stringify(cloned));
}

function listLegacyWaveFiles(wDir) {
  try {
    return readdirSync(wDir)
      .filter(name => name.endsWith(".json") && !name.includes(".removed-") && !name.includes(".pre-epoch-"))
      .sort();
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
}

function inspectWaveMigrationOnDisk(opts = {}, state = null) {
  const wDir = join(home(opts), "studio-scheduler", "waves");
  const errors = [];
  const conflicts = {};
  const pending = {};
  let legacyFiles = [];
  try {
    legacyFiles = listLegacyWaveFiles(wDir);
  } catch (e) {
    return {
      ok: false,
      code: "WAVE_MIGRATION_FAILED",
      error: e?.message ?? String(e),
      errors: [{ file: wDir, code: "WAVE_MIGRATION_FAILED", error: e?.message ?? String(e) }],
      conflicts,
      pending,
    };
  }
  if (!legacyFiles.length) return { ok: true, code: null, error: null, errors, conflicts, pending };
  let resolvedState = state;
  if (!resolvedState) {
    try {
      resolvedState = readSchedulerState(opts);
    } catch (e) {
      return {
        ok: false,
        code: "WAVE_MIGRATION_FAILED",
        error: e?.message ?? String(e),
        errors: [{ file: stateFile(opts), code: "WAVE_MIGRATION_FAILED", error: e?.message ?? String(e) }],
        conflicts,
        pending,
      };
    }
  }
  for (const name of legacyFiles) {
    const fullPath = join(wDir, name);
    let raw;
    try {
      raw = readJson(fullPath, null);
    } catch (e) {
      errors.push({ file: fullPath, code: "WAVE_MIGRATION_FAILED", error: `Unreadable legacy wave file ${name}: ${e?.message ?? e}` });
      continue;
    }
    if (!raw || typeof raw !== "object" || typeof raw.wave !== "string" || !Array.isArray(raw.units)) {
      errors.push({ file: fullPath, code: "WAVE_MIGRATION_FAILED", error: `Invalid legacy wave file ${name}` });
      continue;
    }
    const key = (typeof raw.project === "string" ? raw.project : name.slice(0, -".json".length)).toLowerCase();
    const prepared = normalizeLegacyWaveForImport(raw);
    if (Object.hasOwn(resolvedState.waves ?? {}, key)) {
      if (isDeepStrictEqual(resolvedState.waves[key], prepared)) {
        pending[key] = { project: key, file: fullPath, wave: prepared.wave, imported: true };
      } else {
        conflicts[key] = {
          project: key,
          code: "WAVE_STORE_CONFLICT",
          status: "needs-owner",
          file: fullPath,
          legacyWave: prepared.wave,
          stateWave: resolvedState.waves[key]?.wave ?? null,
          message: `Legacy wave file ${name} disagrees with state.waves.${key}`,
        };
      }
    } else {
      pending[key] = { project: key, file: fullPath, wave: prepared.wave, imported: false };
    }
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: "WAVE_MIGRATION_FAILED",
      error: errors[0].error,
      errors,
      conflicts,
      pending,
    };
  }
  return { ok: true, code: null, error: null, errors, conflicts, pending };
}

export function getWaveMigrationStatus(opts = {}, state = null) {
  const h = home(opts);
  const mem = waveMigrationStateByHome.get(h) ?? null;
  const disk = inspectWaveMigrationOnDisk(opts, state);
  const conflicts = { ...(mem?.conflicts ?? {}), ...disk.conflicts };
  const errors = [...disk.errors];
  if (mem && !mem.ok && !errors.some(e => e.error === mem.error)) {
    errors.unshift({ file: mem.file ?? null, code: mem.code ?? "WAVE_MIGRATION_FAILED", error: mem.error });
  }
  const ok = (mem ? mem.ok : true) && disk.ok;
  return {
    ok,
    code: ok ? null : (mem?.code ?? disk.code ?? "WAVE_MIGRATION_FAILED"),
    error: ok ? null : (mem?.error ?? disk.error ?? "Wave state migration failed"),
    errors,
    conflicts,
    pending: disk.pending,
  };
}

export function checkWaveStoreReady(project, state = null, opts = {}) {
  const mig = getWaveMigrationStatus(opts, state);
  if (!mig.ok) {
    return { ok: false, code: mig.code ?? "WAVE_MIGRATION_FAILED", message: mig.error ?? "Wave state migration failed" };
  }
  const key = typeof project === "string" ? project.toLowerCase() : "";
  if (key && Object.hasOwn(mig.conflicts, key)) {
    return { ok: false, code: "WAVE_STORE_CONFLICT", message: mig.conflicts[key].message };
  }
  if (key && Object.hasOwn(mig.pending, key)) {
    return {
      ok: false,
      code: "WAVE_MIGRATION_REQUIRED",
      message: `Legacy wave file for ${project} has not been migrated/archived yet`,
    };
  }
  return { ok: true, code: null, message: null };
}

export function assertWaveStoreReady(project, state = null, opts = {}) {
  const check = checkWaveStoreReady(project, state, opts);
  if (!check.ok) fail(check.message, 409, check.code);
}

/**
 * Idempotent server-boot migration (H1, H2, M3):
 * 1. Imports any legacy `<home>/studio-scheduler/waves/<p>.json` into `state.waves[p]` (single writable store),
 *    marks legacy pre-epoch `ownerOk` units as `OWNER_OK_STALE`, reads back `state.json` and verifies deep equality
 *    before archiving the legacy file to `<p>.pre-epoch-<ts>.json`.
 * 2. If `waves/<p>.json` and `state.waves[p]` disagree, leaves both untouched and records `WAVE_STORE_CONFLICT`
 *    (`needs-owner`). Never archives a file unless its contents were imported AND read back equal.
 * 3. On any corrupt file or I/O error, records `WAVE_MIGRATION_FAILED` so the wave subsystem fails closed while
 *    leaving the source `waves/<p>.json` untouched.
 * 4. Ensures every unit in `state.waves` has a valid `bindEpoch` (>= 0) and backfills `waveRef` / `bindEpoch` /
 *    `superseded: false` on existing wave work rows.
 */
export async function migrateWaveState(opts = {}) {
  const h = home(opts);
  const file = stateFile(opts);
  const wDir = join(h, "studio-scheduler", "waves");
  const ts = new Date(typeof opts.now === "function" ? opts.now() : opts.now ?? Date.now()).toISOString();
  const stamp = ts.replace(/[:.]/g, "-");
  const hooks = opts._migrationHooks ?? {};
  try {
    return await withFileLock(file, lock => {
      const stateExists = statSync(file, { throwIfNoEntry: false }) != null;
      const legacyFiles = listLegacyWaveFiles(wDir);
      if (!stateExists && !legacyFiles.length) {
        waveMigrationStateByHome.set(h, { ok: true, code: null, error: null, conflicts: {}, migratedAt: ts });
        return { ok: true, changed: false, importedWaves: [], migratedWork: [], archivedFiles: [], conflicts: {} };
      }
      const state = readSchedulerState(opts);
      state.waves ??= {};
      let changed = false;
      const importedWaves = [];
      const migratedWork = [];
      const toArchive = [];
      const conflicts = {};

      for (const name of legacyFiles) {
        const fullPath = join(wDir, name);
        let raw;
        try {
          raw = readJson(fullPath, null);
        } catch (e) {
          fail(`Unreadable legacy wave file ${name}: ${e?.message ?? e}`, 500, "WAVE_MIGRATION_FAILED");
        }
        if (!raw || typeof raw !== "object" || typeof raw.wave !== "string" || !Array.isArray(raw.units)) {
          fail(`Invalid legacy wave file ${name}`, 500, "WAVE_MIGRATION_FAILED");
        }
        const key = (typeof raw.project === "string" ? raw.project : name.slice(0, -".json".length)).toLowerCase();
        const prepared = normalizeLegacyWaveForImport(raw);
        if (!Object.hasOwn(state.waves, key)) {
          state.waves[key] = prepared;
          importedWaves.push(key);
          changed = true;
          toArchive.push({ key, expected: prepared, from: fullPath, to: fullPath.replace(/\.json$/, `.pre-epoch-${stamp}.json`) });
        } else if (isDeepStrictEqual(state.waves[key], prepared)) {
          // Previously imported (e.g. crash between state write and archive): verify on read-back before archiving.
          toArchive.push({ key, expected: prepared, from: fullPath, to: fullPath.replace(/\.json$/, `.pre-epoch-${stamp}.json`) });
        } else {
          // Disagreement: leave both untouched, refuse grants/tick, flag needs-owner in status.
          conflicts[key] = {
            project: key,
            code: "WAVE_STORE_CONFLICT",
            status: "needs-owner",
            file: fullPath,
            legacyWave: prepared.wave,
            stateWave: state.waves[key]?.wave ?? null,
            detectedAt: ts,
            message: `Legacy wave file ${name} disagrees with state.waves.${key}`,
          };
        }
      }

      for (const [key, wave] of Object.entries(state.waves)) {
        if (Object.hasOwn(conflicts, key)) continue;
        if (!wave || !Array.isArray(wave.units)) continue;
        for (const u of wave.units) {
          if (!Number.isSafeInteger(u.bindEpoch) || u.bindEpoch < 0) {
            u.bindEpoch = 0;
            changed = true;
          }
        }
      }

      for (const w of Object.values(state.work ?? {})) {
        if (!w || typeof w !== "object") continue;
        const projKey = typeof w.project === "string" ? w.project.toLowerCase() : "";
        if (projKey && Object.hasOwn(conflicts, projKey)) continue;
        const dirWaveRef = parseWaveRef(w.directionRef) ? w.directionRef : null;
        if (!dirWaveRef && !isWaveWork(state, w)) continue;
        let rowChanged = false;
        if (w.waveRef == null && dirWaveRef) {
          w.waveRef = dirWaveRef;
          rowChanged = true;
        }
        if (w.superseded === undefined) {
          w.superseded = false;
          rowChanged = true;
        }
        if (!Number.isSafeInteger(w.bindEpoch) || w.bindEpoch < 0) {
          const { unit } = resolveWaveUnit(state, w);
          w.bindEpoch = unit && unit.workId === w.workId && Number.isSafeInteger(unit.bindEpoch) && unit.bindEpoch >= 0
            ? unit.bindEpoch
            : 0;
          rowChanged = true;
        }
        if (rowChanged) {
          migratedWork.push(w.workId);
          changed = true;
        }
      }

      if (changed) {
        if (typeof hooks.beforeStateWrite === "function") hooks.beforeStateWrite({ state, toArchive });
        lock.assertOwned();
        writeFileAtomic(file, JSON.stringify(state) + "\n");
      }

      const archivedFiles = [];
      if (toArchive.length > 0) {
        if (typeof hooks.afterStateWriteBeforeReadBack === "function") hooks.afterStateWriteBeforeReadBack({ toArchive });
        const readBack = readSchedulerState(opts);
        for (const item of toArchive) {
          const persisted = readBack?.waves && Object.hasOwn(readBack.waves, item.key) ? readBack.waves[item.key] : null;
          if (!persisted || !isDeepStrictEqual(persisted, item.expected)) {
            fail(`Read-back verification failed for migrated wave ${item.key}`, 500, "WAVE_MIGRATION_FAILED");
          }
        }
        if (typeof hooks.afterReadBackBeforeArchive === "function") hooks.afterReadBackBeforeArchive({ toArchive, readBack });
        for (const item of toArchive) {
          try {
            renameSync(item.from, item.to);
            archivedFiles.push(item.to);
          } catch (e) {
            if (e?.code !== "ENOENT") throw e;
          }
        }
      }

      waveMigrationStateByHome.set(h, { ok: true, code: null, error: null, conflicts, migratedAt: ts });
      return { ok: true, changed: changed || archivedFiles.length > 0, importedWaves, migratedWork, archivedFiles, conflicts };
    });
  } catch (err) {
    const wrapped = err?.code === "WAVE_MIGRATION_FAILED"
      ? err
      : Object.assign(new Error(`Wave state migration failed: ${err?.message ?? err}`, { cause: err }), { code: "WAVE_MIGRATION_FAILED", status: 500 });
    waveMigrationStateByHome.set(h, {
      ok: false,
      code: "WAVE_MIGRATION_FAILED",
      error: wrapped.message,
      conflicts: {},
      failedAt: ts,
    });
    throw wrapped;
  }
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

export function fail(message, status = 400, code) {
  throw Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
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

/**
 * The ONE pause rule (W2-2 R5, rebuild note §2). `{ paused, reasons[] }`, reasons in: "direction-hold" (owner direction
 * hold), "direction-park" (direction priority park), "held" (scheduler hold), "posture-park" (scheduler posture park;
 * a legacy teams.json `posture` is a read-only seed only while state.json has none for the project) and "asleep" (the
 * Squad's folder sleeps). Every reader (allocation, spawn gate, wake paths, restart queue, return digest, createWork,
 * publish start) asks this instead of re-deriving it. Pure: no I/O.
 */
export function projectPause(state, reg, project) {
  const hit = resolveTeam(reg ?? {}, project);
  const team = hit.kind === "found" ? hit.team : null;
  const key = typeof project === "string" ? project.toLowerCase() : "";
  const projects = state?.projects ?? {};
  const saved = key && Object.hasOwn(projects, key) && projects[key] && typeof projects[key] === "object" ? projects[key] : {};
  const { hold, priority } = directionOf(team);
  const reasons = [];
  if (hold != null) reasons.push("direction-hold");
  if (priority === "park") reasons.push("direction-park");
  if (saved.held === true) reasons.push("held");
  if ((saved.posture ?? team?.posture) === "park") reasons.push("posture-park");
  if (team && isTeamAsleep(team, reg ?? {})) reasons.push("asleep");
  return { paused: reasons.length > 0, reasons };
}

// ---- Timeline projections (desk-timeline-reader): read-only, no writes, no locks, never throw. ----
// ONE resolver for both: requested alias -> lane row (registry resolver) -> that row's checkout, carried forward with no
// second lookup by lane name. A lane with no usable checkout, or malformed registry rows/paths, is skipped.
const rows = v => (Array.isArray(v) ? v : []);
// A lane that names its own checkout uses only that one (missing/invalid -> no checkout, lane skipped); the team's
// paths serve only lanes that name none.
function checkoutOf(team, lane, opts) {
  if (opts.baseDir) return opts.baseDir;
  if ((lane.paths != null && !Array.isArray(lane.paths)) || (team.paths != null && !Array.isArray(team.paths))) return null;
  const own = [...rows(lane.paths), ...(lane.path != null ? [lane.path] : [])];
  for (const p of own.length ? own : rows(team.paths)) {
    try {
      const full = typeof p === "string" && opts.rootDir ? resolveProjectPath(p, opts.rootDir) : null;
      if (full) return full;
    } catch { /* unusable path: try the next */ }
  }
  return null;
}
// Exact lane id wins; otherwise the registry's own lookup (alias, name, code) inside this Squad.
function laneByFilter(cfg, team, query) {
  const exact = resolveLane(cfg, team.id, query);
  if (exact.kind === "found") return exact.lane;
  return exact.kind === "missing" ? findLaneInRegistry(query, [team], team.id)?.lane ?? null : null;
}
function resolveScoped(cfg, opts) {
  const out = [];
  const teamRows = opts.project ? [resolveTeam(cfg, opts.project)].filter(r => r.kind === "found").map(r => r.team) : rows(cfg?.teams);
  for (const t of teamRows) {
    try {
      const laneRows = opts.lane ? [laneByFilter(cfg, t, opts.lane)].filter(Boolean) : rows(t.lanes);
      for (const l of laneRows) {
        try {
          const base = l && typeof l === "object" && !isRemovedLane(l) && checkoutOf(t, l, opts);
          if (base) out.push({ team: t, lane: l, base });
        } catch { /* skip this lane */ }
      }
    } catch { /* skip this team */ }
  }
  return out;
}

function promiseState(workIds, landing) {
  const stamp = landing ? { landing: landing.kind, landedSha: landing.sha, landedAt: landing.landedAt } : {};
  if (landing?.kind === "landed") return { state: "landed", ...stamp };
  if (workIds.length) return { state: "in-progress", ...stamp };
  return { state: landing ? "part-landed" : "awaiting-start", ...stamp };
}

// Authorized Promises (assertAuthorizedPromise against the lane's real store; stale/revoked excluded). Creates no work rows.
function promiseUnitIds(cfg, team, laneId, workIds, waves) {
  if (!workIds.length || !waves || typeof waves !== "object") return [];
  const workIdSet = new Set(workIds);
  const unitIds = [];
  const seen = new Set();
  for (const [waveKey, wave] of Object.entries(waves)) {
    if (!wave || !Array.isArray(wave.units)) continue;
    const waveProject = typeof wave.project === "string" && wave.project.trim() ? wave.project : waveKey;
    for (const u of wave.units) {
      if (!u || typeof u !== "object") continue;
      if (typeof u.workId !== "string" || !workIdSet.has(u.workId)) continue;
      if (typeof u.id !== "string" || !u.id.trim()) continue;
      const unitProject = typeof u.project === "string" && u.project.trim() ? u.project : waveProject;
      const unitLane = typeof u.lane === "string" && u.lane.trim() ? u.lane : (typeof wave.lane === "string" ? wave.lane : "");
      if (!unitLane) continue;
      const names = registryNames(cfg, { project: unitProject, lane: unitLane });
      if (names.row !== team || !same(names.lane, laneId)) continue;
      if (!seen.has(u.id)) {
        seen.add(u.id);
        unitIds.push(u.id);
      }
    }
  }
  return unitIds;
}

function listPromises(cfg, work, opts, waves = {}) {
  const out = [];
  const read = opts.readProposalsFn ?? readLaneProposals;
  const check = opts.authorizePromiseFn ?? assertAuthorizedPromise;
  for (const { team: t, lane: l, base } of resolveScoped(cfg, opts)) {
    try {
      const doc = read(t.id, l.id, opts.rootDir, base);
      if (!doc || doc.unreadable) continue;
      for (const proposal of rows(doc.proposals)) {
        if (!proposal?.promise) continue;
        const r = check(t.id, l.id, proposal.id, opts.rootDir, base);
        if (!r?.authorized) continue;
        // One snapshot: every field comes from the read that was authorized, never from the earlier listing read.
        const p = r.proposal;
        if (!p || p.id !== proposal.id || !p.promise) continue;
        const revision = r.revision ?? p.revision;
        // Work counts only for the authorized revision; a row with no authRevision never claims progress.
        const workIds = work
          .filter(w => w.state !== "done" && w.promiseRef === `proposal:${p.id}` && w.authRevision != null && String(w.authRevision) === String(revision) && registryNames(cfg, w).row === t && same(registryNames(cfg, w).lane, l.id))
          .map(w => w.workId);
        // Verified wave.units bridge: exact workId equality + matching project/lane only (additive field).
        const unitIds = promiseUnitIds(cfg, t, l.id, workIds, waves);
        // Read-only pass-through of recorded dependency ids (never stored or synthesized here).
        const depsSrc = Array.isArray(p.promise?.dependencies) ? p.promise.dependencies
          : Array.isArray(p.promise?.dependsOn) ? p.promise.dependsOn
          : Array.isArray(p.dependsOn) ? p.dependsOn : [];
        const dependencies = depsSrc.filter(d => typeof d === "string" && d.trim()).map(d => d.trim());
        out.push({
          project: t.id, lane: l.id, proposalId: p.id, title: p.title ?? null,
          revision, authorizedAt: p.buildAuthorization?.authorizedAt ?? null,
          kind: r.kind ?? p.promise.kind ?? null, spendingLimit: r.spendingLimit ?? p.promise.spendingLimit ?? null,
          deadlineAt: r.deadlineAt ?? p.promise.deadlineAt ?? null,
          ...(dependencies.length ? { dependencies } : {}),
          // idea-3479: an explicit lead stamp on this authorized revision. "landed" wins over live rows (the lead said done);
          // live work under "part-landed" stays in-progress and carries the landing fields.
          ...promiseState(workIds, currentLanding(p)), workIds, unitIds,
        });
      }
    } catch { /* unreadable lane store: no entry */ }
  }
  return out;
}

// Units per lane from docs/lanes/<lane>/TASKS.json, keyed `<project>/<lane>`.
// laneNext: next-up units. Every reader shows it as a short "what is next" list, so it stops at 5, with or without a feature.
// laneFeatureUnits: the other units that name a feature (next-up past the 5, blocked, finished), at most 100 a lane. Only a feature's pieces
// read them: a missing one would make its Timeline bar wrong.
const LANE_NEXT_CAP = 5;
const LANE_FEATURE_CAP = 100;
export const LANE_BLOCKED_CAP = 10;
const LANE_BLOCKED_FULL_CAP = 500;
const BLOCKED_GOAL_MAX = 1000;
const LINK_MAX = 200;
const linkText = v => (typeof v === "string" ? v.trim().slice(0, LINK_MAX) : "");
function clipGoalAtWord(raw, max = BLOCKED_GOAL_MAX) {
  const text = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
}
function laneUnitRow(u, withDeps) {
  const dependsOn = withDeps && Array.isArray(u.dependsOn) ? u.dependsOn.filter(d => typeof d === "string" && d.trim()).map(d => d.trim()) : [];
  const feature = linkText(u.feature), branch = linkText(u.branch);
  const done = String(u.status ?? "").trim().toLowerCase() === "done";
  const completion = done ? parseTaskCompletion(u.completion) : undefined;
  const commit = completion ? taskCommit(u.commit) : undefined;
  return {
    id: String(u.id ?? ""), goal: String(u.goal ?? "").slice(0, GOAL_MAX), status: String(u.status ?? "todo"),
    ...(dependsOn.length ? { dependsOn } : {}), ...(feature ? { feature } : {}), ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}), ...(completion ? { completion } : {}),
  };
}
function blockedUnitReason(u) {
  for (const field of [u?.reason, u?.blockedReason, u?.blocker]) {
    if (typeof field === "string" && field.trim()) return field.trim().slice(0, LINK_MAX);
  }
  return null;
}
function blockedUnitRow(u) {
  const reason = blockedUnitReason(u);
  const feature = linkText(u.feature);
  return {
    id: String(u.id ?? ""),
    goal: clipGoalAtWord(u.goal),
    reason,
    ...(feature ? { feature } : {}),
    ...(u.needsOwner === true ? { needsOwner: true } : {}),
  };
}
function isMainCheckoutDir(dir) {
  try {
    return statSync(join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}
function projectMainCheckout(team, opts) {
  if (opts.baseDir) return opts.baseDir;
  if (team?.paths != null && !Array.isArray(team.paths)) return null;
  for (const p of rows(team?.paths)) {
    try {
      const full = typeof p === "string" && opts.rootDir ? resolveProjectPath(p, opts.rootDir) : null;
      if (full && existsSync(full)) return full;
    } catch { /* unusable path: try the next */ }
  }
  return null;
}
function mainCheckoutFromBase(base) {
  if (!base) return null;
  if (isMainCheckoutDir(base)) return base;
  const common = gitCommonDirOf(base);
  if (common && basename(common) === ".git") {
    const parent = dirname(common);
    if (existsSync(parent) && isMainCheckoutDir(parent)) return parent;
  }
  return null;
}
function laneFromKey(key) {
  const s = String(key ?? "").trim();
  const slash = s.indexOf("/");
  return (slash >= 0 ? s.slice(slash + 1) : s).trim().toLowerCase();
}
function collectBlockedUnits(all) {
  // idea-3156: status=blocked units only, deduplicated by id (real blocked kept over hold if repeated), real before holds so clients know overflow is holds.
  const blocked = all.filter(u => u && typeof u === "object" && String(u.id ?? "").trim() && String(u.status ?? "").trim().toLowerCase() === "blocked");
  if (!blocked.length) return [];
  const byId = new Map();
  for (const u of blocked) {
    const row = blockedUnitRow(u);
    const idLow = row.id.trim().toLowerCase();
    const prev = byId.get(idLow);
    const isReal = row.reason !== null || row.needsOwner === true;
    const prevReal = prev ? (prev.reason !== null || prev.needsOwner === true) : false;
    if (!prev || (isReal && !prevReal)) byId.set(idLow, row);
  }
  const rows = [...byId.values()];
  const real = rows.filter(u => u.reason !== null || u.needsOwner === true);
  const holds = rows.filter(u => u.reason === null && u.needsOwner !== true);
  return [...real, ...holds];
}
function listLaneUnits(cfg, opts) {
  const laneNext = {}, laneFeatureUnits = {}, laneBlocked = {}, laneBlockedTotal = {}, rawDoneUnits = [], repoByProject = {};
  for (const { team: t, lane: l, base } of resolveScoped(cfg, opts)) {
    try {
      const pk = String(t.id ?? "").trim().toLowerCase();
      if (pk && base && !repoByProject[pk]) {
        const teamMain = projectMainCheckout(t, opts);
        const resolved = (teamMain && isMainCheckoutDir(teamMain) ? teamMain : null)
          ?? mainCheckoutFromBase(base);
        if (resolved) repoByProject[pk] = resolved;
      }
      const dir = String(l.id || "vibesquad").trim().replace(/[^A-Za-z0-9_-]+/g, "-") || "vibesquad";
      const all = readOpenUnitsSync(join(base, "docs", "lanes", dir, "TASKS.json"), base, doc => (Array.isArray(doc?.units) ? doc.units : []));
      const { next, rest } = timelineUnitsOf(all, LANE_NEXT_CAP, LANE_FEATURE_CAP);
      for (const u of [...next, ...rest]) {
        if (String(u?.status ?? "").trim().toLowerCase() === "done") rawDoneUnits.push({ ...u, lane: l.id });
      }
      const key = `${t.id}/${l.id}`, nextRows = next.map(u => laneUnitRow(u, true)), restRows = rest.map(u => laneUnitRow(u, false));
      if (nextRows.length) laneNext[key] = nextRows;
      if (restRows.length) laneFeatureUnits[key] = restRows;
      const ordered = collectBlockedUnits(all);
      if (ordered.length) {
        laneBlockedTotal[key] = ordered.length;
        laneBlocked[key] = ordered.slice(0, LANE_BLOCKED_CAP);
      }
    } catch { /* bad lane path: omitted */ }
  }
  return {
    laneNext,
    ...(Object.keys(laneFeatureUnits).length ? { laneFeatureUnits } : {}),
    ...(Object.keys(laneBlocked).length ? { laneBlocked } : {}),
    ...(Object.keys(laneBlockedTotal).length ? { laneBlockedTotal } : {}),
    _rawDoneUnits: rawDoneUnits,
    _repoByProject: repoByProject,
  };
}
/** Returns the full (up to LANE_BLOCKED_FULL_CAP) list of blocked units for one scoped project/lane. */
export function listLaneBlocked(opts = {}) {
  const project = String(opts.project ?? "").trim();
  const lane = String(opts.lane ?? "").trim();
  if (!project || !lane) fail("project and lane are required", 400);
  const cfg = readonlyTeams(opts);
  const scoped = resolveScoped(cfg, { ...opts, project, lane });
  if (!scoped.length) return { project, lane, units: [], total: 0 };
  const { team: t, lane: l, base } = scoped[0];
  try {
    const dir = String(l.id || "vibesquad").trim().replace(/[^A-Za-z0-9_-]+/g, "-") || "vibesquad";
    const all = readOpenUnitsSync(join(base, "docs", "lanes", dir, "TASKS.json"), base, doc => (Array.isArray(doc?.units) ? doc.units : []));
    const ordered = collectBlockedUnits(all);
    return { project: t.id, lane: l.id, units: ordered.slice(0, LANE_BLOCKED_FULL_CAP), total: ordered.length };
  } catch {
    return { project: t.id, lane: l.id, units: [], total: 0 };
  }
}
function applyCodeTruthToLaneUnits(laneUnitsMap, truth) {
  if (!laneUnitsMap || !truth?.units) return laneUnitsMap;
  const out = {};
  for (const [key, rowsList] of Object.entries(laneUnitsMap)) {
    const lane = laneFromKey(key);
    out[key] = rowsList.map(u => {
      if (!u || String(u.status ?? "").toLowerCase() !== "done") return u;
      const info = truth.units[codeTruthUnitKey(lane, u.id)];
      if (!info) return u;
      return {
        ...u,
        codeState: info.codeState,
        ...(info.inRunningVersion !== undefined ? { inRunningVersion: info.inRunningVersion } : {}),
      };
    });
  }
  return out;
}
function markLaneUnitsUnknown(laneUnitsMap) {
  if (!laneUnitsMap) return laneUnitsMap;
  const out = {};
  for (const [key, rowsList] of Object.entries(laneUnitsMap)) {
    out[key] = rowsList.map(u => {
      if (!u || String(u.status ?? "").toLowerCase() !== "done") return u;
      return { ...u, codeState: "unknown", inRunningVersion: "unknown" };
    });
  }
  return out;
}
const safely = (fn, empty) => { try { return fn(); } catch { return empty; } };
const SHA_HEX_RE = /^[0-9a-f]{7,40}$/i;
const WORK_KINDS = new Set(["deliver", "explore"]);

function recordedShasOfWork(w) {
  const out = new Set();
  const add = v => {
    if (typeof v !== "string") return;
    const s = v.trim().toLowerCase();
    if (SHA_HEX_RE.test(s)) out.add(s);
  };
  add(w?.landedSha);
  add(w?.landing?.sha);
  for (const cp of Array.isArray(w?.checkpoints) ? w.checkpoints : []) add(cp?.verificationSha);
  for (const a of Array.isArray(w?.dispatch?.attempts) ? w.dispatch.attempts : []) {
    if (a?.outcome === "passed") add(a?.tip);
  }
  return out;
}

/**
 * Resolve missing history unit `kind` values from recorded scheduler work items by recorded id only:
 * 1) unit.workId === work.workId, 2) unambiguous recorded landing/verification SHA, 3) unit.unit === work.workId.
 * Never joins by worktree path, title, lane or time; conflicting or unmatched entries stay unknown (null).
 */
export function resolveHistoryWorkKinds(history, workRows, project = null) {
  if (!history || !Array.isArray(history.units) || !history.units.length) return history;
  const scoped = (Array.isArray(workRows) ? workRows : []).filter(w =>
    w && typeof w.workId === "string" && w.workId.trim() && WORK_KINDS.has(w.kind) && (!project || same(w.project, project)));
  if (!scoped.length) return history;

  const byWorkId = new Map();
  const shaEntries = [];
  const exactShaKinds = new Map();
  for (const w of scoped) {
    byWorkId.set(w.workId.trim().toLowerCase(), w.kind);
    for (const sha of recordedShasOfWork(w)) {
      shaEntries.push([sha, w.kind]);
      let kinds = exactShaKinds.get(sha);
      if (!kinds) { kinds = new Set(); exactShaKinds.set(sha, kinds); }
      kinds.add(w.kind);
    }
  }

  const kindFromSha = raw => {
    if (typeof raw !== "string") return null;
    const s = raw.trim().toLowerCase();
    if (!SHA_HEX_RE.test(s)) return null;
    const exact = exactShaKinds.get(s);
    if (exact) return exact.size === 1 ? [...exact][0] : null;
    const matched = new Set();
    for (const [sha, kind] of shaEntries) {
      if (sha.startsWith(s) || s.startsWith(sha)) matched.add(kind);
    }
    return matched.size === 1 ? [...matched][0] : null;
  };

  let changed = false;
  const units = history.units.map(u => {
    if (!u || typeof u !== "object" || u.kind) return u;
    const workId = typeof u.workId === "string" ? u.workId.trim().toLowerCase() : "";
    const unitId = typeof u.unit === "string" ? u.unit.trim().toLowerCase() : "";
    const resolved = (workId && byWorkId.get(workId))
      || kindFromSha(u.landedSha)
      || (unitId && byWorkId.get(unitId))
      || null;
    if (!resolved) return u;
    changed = true;
    return { ...u, kind: resolved };
  });
  return changed ? { ...history, units } : history;
}

const SAFE_SQUAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERDICT_READ_CHUNK = 64 * 1024;
const VERDICT_KEY_BYTES = Buffer.from('"verdict"');
const reviewVerdictLogCache = new Map();
const mergedVerdictCache = new Map();
const MERGED_VERDICT_CACHE_MAX = 64;
const EMPTY_VERDICTS = Object.freeze({});
const EMPTY_VERDICTS_REV = createHash("sha256").update("{}").digest("hex");

function parseVerdictsRev(raw) {
  return typeof raw === "string" ? raw.trim() : null;
}

const verdictDoneAt = rec => (typeof rec?.doneAt === "number" && Number.isFinite(rec.doneAt) && rec.doneAt >= 0 ? rec.doneAt : rec.at);

function hashReviewVerdicts(merged) {
  const keys = Object.keys(merged).sort();
  if (!keys.length) return EMPTY_VERDICTS_REV;
  const h = createHash("sha256");
  h.update("{");
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const r = merged[k];
    if (i > 0) h.update(",");
    h.update(JSON.stringify(k));
    h.update(":[");
    h.update(JSON.stringify(r.line));
    h.update(",");
    h.update(String(r.at));
    h.update(",");
    h.update(r.doneAt !== undefined ? String(r.doneAt) : "null");
    h.update(",");
    h.update(r.branch !== undefined ? JSON.stringify(r.branch) : "null");
    h.update(",");
    h.update(r.profile !== undefined ? JSON.stringify(r.profile) : "null");
    h.update(",");
    h.update(r.unit !== undefined ? JSON.stringify(r.unit) : "null");
    h.update(",");
    h.update(r.assignedTip !== undefined ? JSON.stringify(r.assignedTip) : "null");
    h.update(",");
    h.update(r.attempt !== undefined ? JSON.stringify(r.attempt) : "null");
    h.update(",");
    h.update(r.startedAt !== undefined ? String(r.startedAt) : "null");
    h.update("]");
  }
  h.update("}");
  return h.digest("hex");
}

function processVerdictLine(rawLine, verdicts) {
  let entry;
  try { entry = JSON.parse(rawLine); } catch { return; }
  const rv = entryVerdict(entry);
  if (!rv || isTargetVerdictRecord(rv) || isTargetVerdictRecord(entry.verdict)) return;
  const reviewer = rv.reviewer.trim();
  if (!reviewer) return;
  const v = rv.v;
  const target = v.base ? `${v.base}..${v.hash}` : v.hash;
  const counts = v.high !== null ? `${v.high}/${v.medium}/${v.low}` : v.severity;
  const line = `${v.verdict} ${counts} ${target}`;
  const ts = Date.parse(entry.ts ?? "");
  const at = Number.isFinite(ts) && ts >= 0 ? ts : 0;
  const completed = typeof entry.completedAt === "string" ? Date.parse(entry.completedAt) : NaN;
  const doneAt = Number.isFinite(completed) && completed >= 0 && completed !== at ? completed : undefined;
  const branch = typeof rv.branch === "string" && rv.branch.trim() ? rv.branch.trim() : undefined;
  const profile = typeof entry.verdict?.profile === "string" && entry.verdict.profile.trim() ? entry.verdict.profile.trim() : undefined;
  const unit = typeof rv.unit === "string" && rv.unit.trim() ? rv.unit.trim() : undefined;
  const assignedTip = typeof rv.assignedTip === "string" && rv.assignedTip.trim() ? rv.assignedTip.trim().toLowerCase() : undefined;
  const attempt = typeof rv.attempt === "string" && rv.attempt.trim() ? rv.attempt.trim() : undefined;
  const rawStarted = rv.startedAt !== undefined ? Date.parse(rv.startedAt) : NaN;
  const startedAt = Number.isFinite(rawStarted) && rawStarted >= 0 ? rawStarted : undefined;
  const chainScope = rv.chainScope === "ordinary" ? "ordinary" : undefined;
  const rec = {
    line,
    at,
    ...(doneAt !== undefined ? { doneAt } : {}),
    ...(branch ? { branch } : {}),
    ...(profile ? { profile } : {}),
    ...(unit ? { unit } : {}),
    ...(assignedTip ? { assignedTip } : {}),
    ...(attempt ? { attempt } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(chainScope ? { chainScope } : {}),
  };
  const prev = Object.hasOwn(verdicts, reviewer) ? verdicts[reviewer] : null;
  // Forward scan: >= keeps the later line in the file on equal completion times.
  if (!prev || verdictDoneAt(rec) >= verdictDoneAt(prev)) {
    verdicts[reviewer] = rec;
  }
}

function verdictLogIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function readSquadReviewVerdicts(file) {
  const hit = reviewVerdictLogCache.get(file);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const fstat = fs.fstatSync(fd, { bigint: true });
    if (!fstat.isFile()) {
      reviewVerdictLogCache.delete(file);
      return EMPTY_VERDICTS;
    }
    const identity = verdictLogIdentity(fstat);
    if (hit?.identity === identity) return hit.verdicts;
    // A growing file may have been rewritten in place, so rebuild from byte zero.
    const verdicts = {};
    const size = Number(fstat.size);
    let pos = 0;
    let carry = null;
    if (size > 0) {
      const buf = Buffer.allocUnsafe(Math.min(VERDICT_READ_CHUNK, size));
      while (pos < size) {
        const want = Math.min(buf.length, size - pos);
        const n = fs.readSync(fd, buf, 0, want, pos);
        if (n <= 0) return null;
        pos += n;
        const data = carry ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
        let from = 0;
        let nl;
        // Split strictly on 0x0a ("\n") so UTF-8 multibyte chars are never cut across chunks.
        while ((nl = data.indexOf(0x0a, from)) !== -1) {
          const lineEnd = nl > from && data[nl - 1] === 0x0d ? nl - 1 : nl;
          if (lineEnd > from && data.subarray(from, lineEnd).includes(VERDICT_KEY_BYTES)) {
            processVerdictLine(data.toString("utf8", from, lineEnd), verdicts);
          }
          from = nl + 1;
        }
        carry = from < data.length ? Buffer.from(data.subarray(from)) : null;
      }
    }
    // A concurrent write may leave this read with a mix of old and new content.
    if (verdictLogIdentity(fs.fstatSync(fd, { bigint: true })) !== identity) return null;
    reviewVerdictLogCache.set(file, { identity, verdicts });
    return verdicts;
  } catch (err) {
    if (err?.code === "ENOENT") {
      reviewVerdictLogCache.delete(file);
      return EMPTY_VERDICTS;
    }
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readReviewVerdicts(ids, cfg, opts) {
  const seen = new Set();
  const baseHome = home(opts);
  const cfgTeams = Array.isArray(cfg?.teams) ? cfg.teams : [];
  const entries = [];
  for (const rawId of ids) {
    if (typeof rawId !== "string") continue;
    const lowId = rawId.trim().toLowerCase();
    if (!lowId || seen.has(lowId)) continue;
    seen.add(lowId);
    const canonicalId = cfgTeams.find(t => same(t?.id, lowId))?.id ?? rawId.trim();
    if (!SAFE_SQUAD_ID_RE.test(canonicalId)) continue;
    const file = join(baseHome, "teams", canonicalId, "log.jsonl");
    const verdicts = readSquadReviewVerdicts(file);
    if (verdicts === null) return null;
    entries.push({ canonicalId, file, verdicts });
  }
  entries.sort((a, b) => (a.canonicalId < b.canonicalId ? -1 : a.canonicalId > b.canonicalId ? 1 : 0));
  if (!entries.length) return { verdicts: EMPTY_VERDICTS, rev: EMPTY_VERDICTS_REV };
  const cacheKey = entries.map(e => e.file).join("\0");
  const cached = mergedVerdictCache.get(cacheKey);
  if (cached && cached.refs.length === entries.length && cached.refs.every((ref, i) => ref === entries[i].verdicts)) {
    return { verdicts: cached.verdicts, rev: cached.rev };
  }
  const merged = entries.length === 1 ? entries[0].verdicts : {};
  if (entries.length > 1) {
    for (const entry of entries) {
      for (const [reviewer, rec] of Object.entries(entry.verdicts)) {
        const prev = Object.hasOwn(merged, reviewer) ? merged[reviewer] : null;
        if (!prev || verdictDoneAt(rec) > verdictDoneAt(prev)) merged[reviewer] = rec;
      }
    }
  }
  const rev = hashReviewVerdicts(merged);
  if (mergedVerdictCache.size >= MERGED_VERDICT_CACHE_MAX) mergedVerdictCache.clear();
  mergedVerdictCache.set(cacheKey, { refs: entries.map(e => e.verdicts), verdicts: merged, rev });
  return { verdicts: merged, rev };
}

export function schedulerStatus(opts = {}) {
  const state = readSchedulerState(opts);
  const { projects, work, events, pending, ownerChecks = [], waves = {} } = state;
  const cfg = readonlyTeams(opts);
  const ids = opts.project ? [opts.project] : [...Object.keys(projects), ...(cfg.teams ?? []).map(t => t.id)];
  const controller = opts.project && opts.lane && laneControllerOf(opts.project, opts.lane, cfg);
  const waveMigration = getWaveMigrationStatus(opts, state);
  const wavePendingCancels = [];
  for (const [key, wave] of Object.entries(waves ?? {})) {
    if (opts.project && !same(wave?.project ?? key, opts.project)) continue;
    if (!wave || !Array.isArray(wave.units)) continue;
    for (const u of wave.units) {
      if (!u?.spawnClaim?.cancelPending) continue;
      wavePendingCancels.push({
        project: wave.project ?? key,
        wave: wave.wave,
        unitId: u.id,
        claimId: u.spawnClaim.id,
        workId: u.spawnClaim.workId ?? null,
        lateAgentId: u.spawnClaim.lateAgentId ?? null,
        status: "cancel-pending",
        refusalCode: u.spawnClaim.refusalCode ?? null,
        lastCancelError: u.spawnClaim.lastCancelError ?? null,
        cancelAttempts: u.spawnClaim.cancelAttempts ?? 0,
      });
    }
  }
  const extraChecks = [];
  if (!waveMigration.ok) {
    extraChecks.push({
      kind: "wave-migration",
      code: waveMigration.code ?? "WAVE_MIGRATION_FAILED",
      status: "needs-owner",
      project: opts.project ?? null,
      reason: waveMigration.error ?? "Wave state migration failed",
    });
  }
  for (const [key, conflict] of Object.entries(waveMigration.conflicts ?? {})) {
    if (opts.project && !same(key, opts.project)) continue;
    extraChecks.push({
      kind: "wave-conflict",
      code: conflict.code ?? "WAVE_STORE_CONFLICT",
      status: "needs-owner",
      project: key,
      reason: conflict.message,
      file: conflict.file,
    });
  }
  for (const c of wavePendingCancels) {
    extraChecks.push({
      kind: "wave-cancel-pending",
      code: "WAVE_SPAWN_UNSETTLED",
      status: "cancel-pending",
      project: c.project,
      unitId: c.unitId,
      lateAgentId: c.lateAgentId,
      reason: c.lastCancelError ?? "Pending cancel of late wave agent",
    });
  }
  const scopedWork = Object.values(work).filter(w => !opts.project || same(w.project, opts.project));
  const laneData = safely(() => listLaneUnits(cfg, opts), { laneNext: {}, _rawDoneUnits: [], _repoByProject: {} });
  const rawHistory = safely(() => resolveHistoryWorkKinds(getTimelineHistory({ ...opts, teamsConfig: cfg }), Object.values(work), opts.project), null);
  const truthRepo = opts.repoDir || (opts.project ? laneData._repoByProject?.[String(opts.project).trim().toLowerCase()] : null) || null;
  const truthScope = opts.project && truthRepo
    ? safely(() => resolveRunningScope({ repoDir: truthRepo, projectKey: opts.project, runningStamp: opts.runningStamp, runningCommit: opts.runningCommit }), { applies: false, runningCommit: null })
    : { applies: false, runningCommit: null };
  const codeTruth = opts.project && truthRepo
    ? safely(() => getTimelineCodeTruth({
        repoDir: truthRepo,
        projectKey: opts.project,
        runningStamp: opts.runningStamp,
        runningCommit: opts.runningCommit,
        units: laneData._rawDoneUnits ?? [],
        historyUnits: rawHistory?.units ?? [],
        workItems: scopedWork,
        cache: opts.codeTruthCache,
        gitFn: opts.gitFn,
        nowFn: opts.nowFn,
        refreshIntervalMs: opts.codeTruthRefreshIntervalMs,
      }), null)
    : null;
  const laneNext = truthRepo
    ? applyCodeTruthToLaneUnits(laneData.laneNext, codeTruth)
    : (opts.project ? markLaneUnitsUnknown(laneData.laneNext) : laneData.laneNext);
  const laneFeatureUnits = laneData.laneFeatureUnits
    ? (truthRepo
        ? applyCodeTruthToLaneUnits(laneData.laneFeatureUnits, codeTruth)
        : (opts.project ? markLaneUnitsUnknown(laneData.laneFeatureUnits) : laneData.laneFeatureUnits))
    : undefined;
  const history = opts.project
    ? (truthRepo
        ? safely(() => applyCodeTruthToHistory(rawHistory, codeTruth, { appliesFallback: truthScope.applies }), rawHistory)
        : safely(() => applyCodeTruthToHistory(rawHistory, null, { appliesFallback: true }), rawHistory))
    : rawHistory;
  const scopedPending = opts.project
    ? Object.fromEntries(Object.entries(pending ?? {}).filter(([k]) => same(k, opts.project)))
    : pending;
  const scopedWaveMigration = opts.project && waveMigration
    ? {
        ...waveMigration,
        conflicts: Object.fromEntries(Object.entries(waveMigration.conflicts ?? {}).filter(([k]) => same(k, opts.project))),
        pending: Object.fromEntries(Object.entries(waveMigration.pending ?? {}).filter(([k]) => same(k, opts.project))),
      }
    : waveMigration;
  const requestedVerdictsRev = parseVerdictsRev(opts.verdictsRev);
  const reviewVerdictsState = requestedVerdictsRev !== null
    ? safely(() => readReviewVerdicts(ids, cfg, opts), null)
    : null;
  const reviewVerdictsMatch = Boolean(reviewVerdictsState && requestedVerdictsRev === reviewVerdictsState.rev);
  return {
    ...(controller === "one-chat" && { controller, classicDeskReadOnly: true }),
    projects: Object.fromEntries(ids.map(id => [id.toLowerCase(), projectInfo(id, { projects }, cfg)])),
    work: scopedWork,
    promises: safely(() => listPromises(cfg, Object.values(work), opts, waves), []),
    laneNext,
    ...(laneFeatureUnits ? { laneFeatureUnits } : {}),
    ...(laneData.laneBlocked ? { laneBlocked: laneData.laneBlocked } : {}),
    ...(laneData.laneBlockedTotal ? { laneBlockedTotal: laneData.laneBlockedTotal } : {}),
    ...(reviewVerdictsState ? { reviewVerdictsRev: reviewVerdictsState.rev } : {}),
    ...(reviewVerdictsState && !reviewVerdictsMatch ? { reviewVerdicts: reviewVerdictsState.verdicts } : {}),
    ...(opts.project && workStoppedOf(opts.project) && { workStopped: workStoppedOf(opts.project) }),
    history,
    events: events.filter(e => !opts.project || same(e.project, opts.project)), pending: scopedPending,
    // Effects that need the owner (e.g. a legacy release with no frozen scope, wave migration/conflicts/pending cancels): one card each on status/Desk.
    ownerChecks: [...ownerChecks.filter(c => !opts.project || same(c.project, opts.project)), ...extraChecks],
    waveMigration: scopedWaveMigration,
    wavePendingCancels,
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
  let paused, cfg;
  try {
    cfg = loadRegistry(teams(opts));
    paused = projectPause(state, cfg, w.project).paused;
  } catch { return false; } // An unreadable registry never blocks a wake here.
  if (paused) return true;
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

// W2-2 release scope (frozen at commit, docs/lanes/studio-scheduler/W2_2_REBUILD.md §2 + I3):
// - Project hold/park/resume/unhold (no workId) cover EVERY lane of the project, whatever each lane's controller. They
//   never name a lane (400): a lane-bearing project request would pass the Desk fence for that one lane while acting on
//   all of them. Lane-scoped writes go through a workId and stay fenced per lane (holds exempt).
// - The project release job carries `lanes` (the project's lanes) and `workIds` (the records the op checkpointed) and
//   cancels a worker only when its lane label is in `lanes` and it has work provenance there: its vs.work-id is one of
//   `workIds` in that lane, or (no vs.work-id) it is a recorded writer of one of them in that lane. Records that are done
//   by the time the effect runs are skipped. Lane-less, unlabelled and non-work workers keep running.
function releaseScope(project, job, works) {
  const scoped = (Array.isArray(job.workIds) ? job.workIds : [])
    .map(id => Object.hasOwn(works, id) ? works[id] : null)
    .filter(w => w && w.state !== "done" && same(w.project, project) && w.lane);
  const lanes = (Array.isArray(job.lanes) ? job.lanes : scoped.map(w => w.lane)).map(l => String(l).toLowerCase());
  return { lanes: new Set(lanes), scoped };
}

// A release job with no frozen scope (written before W2-2: no workId, workIds or effects) cannot be replayed safely.
const scopeUnknown = job => job.release && !job.workId && !Array.isArray(job.workIds) && !Array.isArray(job.effects);

async function releaseWorkers({ project, workId, event, ...job }, backend, works) {
  const work = workId && Object.hasOwn(works, workId) ? works[workId] : null;
  if (workId && (!work || work.state === "done")) return;
  const scope = workId ? null : releaseScope(project, job, works);
  if (scope && !scope.scoped.length) return;
  for (const a of await backend.listAgents()) {
    const l = a.labels ?? {};
    if (!same(l.team, project) || !isLiveAgent(a) || effectiveAgentRole(a) !== "worker") continue;
    if (scope) {
      if (!l.lane || !scope.lanes.has(String(l.lane).toLowerCase())) continue;
      const own = scope.scoped.filter(w => same(w.lane, l.lane));
      if (!(l["vs.work-id"] ? own.some(w => w.workId === l["vs.work-id"])
        : own.some(w => w.writerProvenance?.some(p => p.agentId === a.id)))) continue;
    } else {
      // Work-targeted: a matching vs.work-id alone never proves ownership. A lane-labelled worker must sit in the work's
      // own lane; a lane-less worker is released only when the work's writer provenance names it. A work-level hold
      // cannot cancel a sibling's workers in the same lane.
      const writer = Array.isArray(work.writerProvenance) && work.writerProvenance.some(w => w.agentId === a.id);
      if (l.lane ? !work.lane || !same(l.lane, work.lane) : !writer) continue;
      if (l["vs.work-id"] ? l["vs.work-id"] !== workId : !writer) continue;
    }
    const origin = wakeRecord(job);
    await backend.cancelAgent(a.id, origin);
    await backend.updateAgent(a.id, { labels: { "vs.scheduler-release": event } }, origin);
    await backend.archiveAgent(a.id, origin);
  }
}

async function syncJudging({ project, event, judging }, opts) {
  // Scheduling a project without a playable build must not create a versions store.
  if (!isValidProjectSlug(project) || !statSync(storePath(project, "versions", opts), { throwIfNoEntry: false })) return;
  if (event === "resume") return resumeJudgingSession(project, opts);
  const { contextRefs } = getJudgingSession(project, opts);
  return parkJudgingSession(project, { ...judging, contextRefs: [...contextRefs, ...judging.contextRefs] }, opts);
}

const BAD_JUDGING_INPUT = new Set(["INVALID_REVIEW_POSITION", "INVALID_VERSION_ID", "VERSION_NOT_FOUND", "VERSION_NOT_READY"]);
const errorInfo = err => ({ code: err?.code ?? null, message: String(err?.message ?? err), status: err?.status ?? null });

// Runs the effects of one committed job (W2-2 R4). Never throws: the op that wrote the job is already on disk, so an
// effect failure is an outcome, not the op failing. Returns `[{ project, effect, status: done|failed|dropped|owner-check,
// error? }]`. A failed effect stays pending and is retried (idempotently) by the project's next op.
// Serialize retries per project, never across projects. A concurrent caller may have already drained this job and
// committed another before we take the lock.
async function finishPending(file, projectKey, jobId, opts) {
  const outcomes = [];
  try {
    await withFileLock(file + "." + projectKey, async lock => {
      const state = readSchedulerState(opts);
      const job = state.pending[projectKey];
      if (!job || job.id !== jobId) return;
      const project = job.project;
      const settle = fn => updateJsonFile(file, current => {
        lock.assertOwned();
        const pending = current.pending?.[projectKey];
        if (!pending || pending.id !== jobId) return;
        fn(current, pending);
        if (!pending.release && !pending.judging) delete current.pending[projectKey];
      });
      if (job.release && scopeUnknown(job)) {
        // Fail closed: cancel nothing and surface an owner card; the project's later ops are not blocked by it.
        const ts = new Date(typeof opts.now === "function" ? opts.now() : opts.now ?? Date.now()).toISOString();
        await settle((current, pending) => {
          (current.ownerChecks ??= []).push({ id: job.id, project, event: job.event ?? null, ts, code: "RELEASE_SCOPE_UNKNOWN",
            message: `legacy ${job.event ?? "release"} job for ${project} has no frozen scope; no worker cancelled, check the project's workers by hand` });
          current.ownerChecks = current.ownerChecks.slice(-64);
          delete pending.release;
        });
        outcomes.push({ project, effect: "release", status: "owner-check" });
      } else if (job.release) {
        try {
          for (const effect of job.effects ?? [job]) {
            const origin = wakeRecord(job, effect);
            await withExactWakeOrigins(origin, async () => {
              requireWake(origin);
              if (opts.releaseWorkersFn) await opts.releaseWorkersFn(effect);
              else if (opts.backend) await releaseWorkers({ ...effect, ...origin }, opts.backend, state.work);
              else fail("worker release unavailable", 503);
            });
            if (job.effects) await settle((_, pending) => { pending.effects.shift(); });
          }
          await settle((_, pending) => { delete pending.release; delete pending.effects; });
          outcomes.push({ project, effect: "release", status: "done" });
        } catch (err) {
          outcomes.push({ project, effect: "release", status: "failed", error: errorInfo(err) });
        }
      }
      if (job.judging) {
        try {
          await syncJudging(job, opts);
          await settle((_, pending) => { delete pending.judging; });
          outcomes.push({ project, effect: "judging", status: "done" });
        } catch (err) {
          // A bad cursor or version cannot be fixed by replaying the same input: drop it and record why on the op.
          // Transient store failures stay pending.
          if (BAD_JUDGING_INPUT.has(err?.code)) {
            const error = { ...errorInfo(err), status: 400 };
            await settle((current, pending) => {
              const entry = Object.values(current.opLog ?? {}).find(op => op.jobs?.includes(jobId));
              if (entry) (entry.effectErrors ??= []).push({ effect: "judging", ...error });
              delete pending.judging;
            });
            outcomes.push({ project, effect: "judging", status: "dropped", error });
          } else outcomes.push({ project, effect: "judging", status: "failed", error: errorInfo(err) });
        }
      }
    }, { staleMs: Infinity }); // Runner calls can exceed the stale timeout. Dead owners are still reaped.
  } catch (err) {
    outcomes.push({ project: projectKey, effect: "pending", status: "failed", error: errorInfo(err) });
  }
  return outcomes;
}

function requestFingerprint(op, { idempotencyKey, ...args }) {
  const canonical = JSON.stringify([op, args], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

const LIFECYCLE_OPS = new Set(["posture", "resume", "hold", "unhold"]);
const MAX_DRAINS = 8;
const effectsPending = (project, outcomes) => Object.assign(
  new Error(`earlier effects for ${project ?? "the studio"} are still pending; retry later`),
  { status: 409, code: "EFFECTS_PENDING", pending: outcomes });

// One scheduler write (W2-2 R4, rebuild note §2 commit ordering):
// 1. Under the state lock, the registry fault check runs first (409 REGISTRY_AMBIGUOUS), before any other logic.
// 2. A replay returns its stored result (plus the outcome of any of its effects still pending); it never throws.
// 3. A job still pending on the project is drained first. The op's input is validated (a dry run of `change` on a copy)
//    before that drain, and if the drain leaves a failed effect the op is refused (409 EFFECTS_PENDING) uncommitted.
// 4. `change` builds the next state on the freshly read copy; one atomic write carries it plus its pending effects.
// 5. Effects run after the lock is released. Their failures are outcomes, never a throw: lifecycle ops return
//    `{ ...result, ok: true, pending: [non-done outcomes] }`; the failed effect stays pending for the next op.
export async function mutate(op, input, opts, change, studio = false) {
  const key = input.idempotencyKey;
  if (key != null && (typeof key !== "string" || !key.trim() || key.length > 256)) fail("invalid idempotencyKey");
  const fingerprint = key && requestFingerprint(op, input);
  const appendLog = opts.appendLog ?? (await import("./brainstorm.mjs")).appendVsLogEntry;
  const file = stateFile(opts);
  const lifecycle = LIFECYCLE_OPS.has(op);
  const now = () => new Date(typeof opts.now === "function" ? opts.now() : opts.now ?? Date.now()).toISOString();
  // Read-only state-locked check (M1): before("agent.create") re-checks wave epoch/claim under the scheduler state
  // lock without writing state.json, draining pending jobs, or entering withWaveMutex.
  if (op === "spawn-check") {
    return withFileLock(file, () => {
      let state = null;
      try { state = readSchedulerState(opts); } catch { /* checkStudioSpawnGate refuses STUDIO_STATE_INVALID */ }
      return change(state, null, now());
    });
  }
  function commit(lock, drained) {
    const waveOnly = op.startsWith("wave-") && op !== "wave-rebind";
    const cfg = waveOnly ? null : loadRegistry(teams(opts));
    const fault = cfg ? registryFault(cfg) : null;
    if (fault) throw Object.assign(new Error(fault.error), fault);
    const state = readSchedulerState(opts);
    const prior = key && Object.hasOwn(state.opLog, key) ? state.opLog[key] : null;
    if (prior && (prior.op !== op || prior.fingerprint !== fingerprint)) {
      throw Object.assign(new Error("idempotencyKey already used for a different request"),
        { status: 409, code: "IDEMPOTENCY_CONFLICT" });
    }
    if (prior) {
      // Retry only this op's own outstanding effects, even when the originating project differs.
      const own = Object.entries(state.pending).filter(([, job]) => prior.jobs?.includes(job.id));
      return { replay: prior, jobs: own };
    }
    const target = input.workId != null ? findWork(state, input.workId) : input;
    const project = target.project;
    if ((!studio || project != null) && typeof project !== "string") fail("invalid project");
    const projectKey = project?.toLowerCase();
    // A studio operation can affect several projects; it drains the batch jobs it may share.
    const pending = Object.entries(state.pending).filter(([k, job]) =>
      k === projectKey || (studio && Array.isArray(job.effects)));
    // Dispatch cannot perform outstanding hold/release effects on behalf
    // of another controller. The original operation owns those retries.
    if (op === "dispatch" && pending.length) refuseDispatch("RELEASE_PENDING");
    // The owner scheduler API manages slots. Only its lane-scoped Desk writes
    // are fenced here, never WF1's internal checkpoint or allocation path.
    if (opts.manageSlots && op !== "hold" && op !== "close" && target.lane &&
        laneControllerOf(project, target.lane, cfg) === "one-chat") {
      fail("Classic Desk is read-only for this lane except for holds", 409);
    }
    if (pending.length) {
      if (drained) throw effectsPending(project, drained);
      change(structuredClone(state), cfg, now()); // validate the input before any effect runs on its behalf
      return { drain: pending };
    }
    const start = state.events.length;
    const ts = now();
    // Slots held before the op ran: a scoped lifecycle op may hand another Squad only the slots it vacated.
    const activeAtStart = Object.values(state.work).filter(w => w.state === "active").map(w => w.workId);
    const result = change(state, cfg, ts);
    if (op !== "promise-change" && op !== "dispatch" && !op.startsWith("wave-")) {
      // A hold/park/resume/unhold reconciles only its own Squad's work; other Squads are untouched (I8), except another
      // Squad's queued work this op just granted, which is synced like any grant.
      const scope = lifecycle ? project : null;
      const activeBefore = new Set(Object.values(state.work).filter(w => w.state === "active").map(w => w.workId));
      if (state.slots && !studio) reconcileSlots(state, cfg, ts, opts, op === "checkpoint" ? input.workId : null, scope, activeAtStart);
      const denied = new Set(state.denied?.filter(d => d.code.startsWith("PROMISE_")).map(d => d.workId));
      for (const w of Object.values(state.work)) {
        if (scope != null && !same(w.project, scope) && (w.state !== "active" || activeBefore.has(w.workId))) continue;
        if (w.state === "active" || w.workId === input.workId || denied.has(w.workId)) syncPromise(w, cfg, opts);
      }
    }
    const jobs = Object.entries(state.pending).filter(([, job]) => job.fresh);
    for (const [, job] of jobs) {
      // Retries can run under a different HTTP caller or after a restart.
      if (job.release) Object.assign(job, wakeRecord(job, wakeFields()));
      delete job.fresh;
    }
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

  const run = async jobs => (await Promise.all((jobs ?? []).map(([k, job]) => finishPending(file, k, job.id, opts)))).flat();
  const unsettled = outcomes => outcomes.filter(o => o.status !== "done");
  let drained = null;
  for (let attempt = 0; ; attempt++) {
    const out = await withFileLock(file, lock => commit(lock, drained));
    if (out.drain) {
      // Drain the project's earlier job before applying this op. Re-read under the lock after every drain so
      // unrelated writes are preserved; a drain that still fails refuses the op before it commits.
      const outcomes = await run(out.drain);
      drained = outcomes.some(o => o.status === "failed") ? outcomes : null;
      if (attempt + 1 >= MAX_DRAINS) throw effectsPending(input.project, outcomes);
      continue;
    }
    if (out.replay) {
      const outcomes = await run(out.jobs);
      // A dropped effect (bad judging input) replays as the same outcome; `error` is the pre-W2-2 opLog shape.
      const dropped = [...(out.replay.error ? [{ effect: "judging", ...out.replay.error }] : []), ...(out.replay.effectErrors ?? [])]
        .map(({ effect, ...error }) => ({ project: input.project ?? null, effect, status: "dropped", error }));
      const legacy = dropped;
      const result = out.replay.result;
      return lifecycle ? { ...result, ok: true, pending: [...legacy, ...unsettled(outcomes)] } : result;
    }
    for (const e of out.events ?? []) {
      try {
        appendLog({ type: "metric", teamId: e.project, laneId: e.lane, agent: "scheduler", text: e.text }, { homeDir: home(opts) });
      } catch (err) { console.warn("scheduler metric failed", err.message); }
    }
    const outcomes = await run(out.jobs);
    for (const o of unsettled(outcomes)) {
      if (o.status === "failed") console.warn(`scheduler ${op}: ${o.effect} effect for ${o.project} pending: ${o.error?.message}`);
    }
    return lifecycle ? { ...out.result, ok: true, pending: unsettled(outcomes) } : out.result;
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

function createWorkInState(state, cfg, ts, input, opts) {
  const { project, kind, promiseRef = null, dependencies = [], state: initial = "queued" } = input;
  const p = projectInfo(project, state, cfg);
  let lane = input.lane;
  if ((lane == null || lane === "") && projectControllerOf(p.project, cfg) === "one-chat") {
    const hit = resolveTeam(cfg, p.project);
    const hub = hit.kind === "found" ? (hit.team.lanes ?? []).find(l => l?.hub && typeof l.id === "string") : null;
    lane = hub?.id ?? p.project;
  }
  if (typeof lane !== "string" || !/^[\w-]+$/.test(lane)) fail("invalid lane");
  if (!["deliver", "explore"].includes(kind)) fail("invalid kind");
  if (promiseRef !== null && (typeof promiseRef !== "string" || !/^proposal:[\w.-]+$/.test(promiseRef))) fail("invalid promiseRef");
  if (!Array.isArray(dependencies) || dependencies.some(d => typeof d !== "string")) fail("invalid dependencies");
  if (!["queued", "active", "blocked", "held", "parked", "evidence-ready", "done"].includes(initial)) fail("invalid state");
  if (initial === "active" && projectPause(state, cfg, project).paused) fail("project cannot wake", 409);
  if (input.workId != null) fail("workId is server assigned");
  if (input.waveRef != null && !parseWaveRef(input.waveRef)) fail("invalid waveRef");
  if (input.bindEpoch != null && (!Number.isSafeInteger(input.bindEpoch) || input.bindEpoch < 0)) fail("invalid bindEpoch");
  const waveRef = input.waveRef ?? (parseWaveRef(input.directionRef) ? input.directionRef : null);
  if (waveRef != null || same(lane, "feature-wave")) {
    assertWaveStoreReady(p.project, state, opts);
  }
  let bindEpoch = input.bindEpoch ?? null;
  if (waveRef != null && bindEpoch == null) {
    const { unit } = resolveWaveUnit(state, { project: p.project, waveRef });
    bindEpoch = Number.isSafeInteger(unit?.bindEpoch) && unit.bindEpoch >= 0 ? unit.bindEpoch : 0;
  }
  let workId = createWorkId();
  while (Object.hasOwn(state.work, workId)) workId = createWorkId();
  const w = {
    workId, project: p.project, lane, kind, promiseRef, authRevision: null, dependencies,
    checkpoints: [], writerProvenance: [], state: initial, displacedBy: null, displacedAt: null,
    createdAt: ts, parkedAt: initial === "parked" ? ts : null, resumedAt: null, heldAt: initial === "held" ? ts : null,
    ...(waveRef != null && { waveRef }),
    ...(bindEpoch != null && { bindEpoch }),
    ...((waveRef != null || bindEpoch != null) && { superseded: false }),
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
}

export function createWork(input, opts = {}) {
  return mutate("create", input, opts, (state, cfg, ts) => createWorkInState(state, cfg, ts, input, opts));
}

export function mutateWave(op, project, opts, fn) {
  return mutate(op.startsWith("wave-") ? op : `wave-${op}`, { project }, opts, (state, cfg, ts) => {
    state.waves ??= {};
    assertWaveStoreReady(project, state, opts);
    return fn(state, cfg, ts);
  });
}

function findWaveUnitInState(state, project, unitId) {
  const key = typeof project === "string" ? project.toLowerCase() : "";
  const wave = key && Object.hasOwn(state.waves ?? {}, key) ? state.waves[key] : null;
  if (!wave || !Array.isArray(wave.units)) fail("no wave for project", 404, "NO_WAVE");
  const unit = wave.units.find(u => u.id === unitId);
  if (!unit) fail("unknown unit", 404, "UNKNOWN_UNIT");
  return { wave, unit };
}

/**
 * H4: `ok` and `unok` bump unit.bindEpoch++ and mark any prior unit.workId superseded in the SAME mutate().
 */
export function mutateWaveUnitOk(project, unitId, ok, opts = {}) {
  return mutateWave(ok ? "wave-ok" : "wave-unok", project, opts, (state, cfg, ts) => {
    const { wave, unit } = findWaveUnitInState(state, project, unitId);
    const { bindEpoch, supersededWorkId } = bumpUnitEpoch(state, unit, ts, ok ? "ok" : "unok");
    unit.ownerOk = ok ? (typeof opts.signOk === "function" ? opts.signOk(wave, unit, ok) : ok) : null;
    if (ok) delete unit.ownerOkStale;
    if (typeof opts.onEvent === "function") opts.onEvent(wave, unit, ts, { bindEpoch, supersededWorkId });
    emit(state, ok ? "wave-ok" : "wave-unok", ts, wave.project ?? project, supersededWorkId ? state.work[supersededWorkId] : null);
    return { wave, unit, bindEpoch, supersededWorkId };
  });
}

/**
 * H4: `rebind` bumps unit.bindEpoch++, marks any prior unit.workId superseded, and optionally binds/creates
 * a fresh work record at the new epoch — all in the SAME mutate().
 */
export function rebindWaveUnit(project, unitId, input = {}, opts = {}) {
  return mutateWave("wave-rebind", project, opts, (state, cfg, ts) => {
    const { wave, unit } = findWaveUnitInState(state, project, unitId);
    const { bindEpoch, supersededWorkId } = bumpUnitEpoch(state, unit, ts, "rebind");
    if (input.promiseRef !== undefined) {
      if (input.promiseRef !== null && (typeof input.promiseRef !== "string" || !/^proposal:[\w.-]+$/.test(input.promiseRef))) {
        fail("invalid promiseRef");
      }
      unit.promiseRef = input.promiseRef;
    }
    let work = null;
    if (input.work) {
      work = createWorkInState(state, cfg, ts, {
        project: wave.project ?? project,
        lane: wave.lane ?? "feature-wave",
        kind: "deliver",
        promiseRef: unit.promiseRef ?? wave.promiseRef ?? null,
        ...input.work,
        waveRef: `wave:${wave.wave}/${unit.id}`,
        bindEpoch,
      }, opts);
      unit.workId = work.workId;
    } else if (input.workId != null) {
      work = findWork(state, input.workId);
      assertWaveWorkPromise(state, work, unit);
      unit.workId = work.workId;
    }
    emit(state, "wave-rebind", ts, wave.project ?? project, work);
    return { wave, unit, bindEpoch, supersededWorkId, work };
  });
}

/**
 * H4: `reset` bumps unit.bindEpoch++, marks any prior unit.workId superseded, and resets the unit to pending
 * (with optional new branch + re-signed ownerOk) in the SAME mutate().
 */
export function resetWaveUnitEpoch(project, unitId, input = {}, opts = {}) {
  return mutateWave("wave-reset", project, opts, (state, cfg, ts) => {
    const { wave, unit } = findWaveUnitInState(state, project, unitId);
    if (typeof opts.validate === "function") opts.validate(wave, unit);
    const beforeCtx = typeof opts.beforeBump === "function" ? opts.beforeBump(wave, unit) : undefined;
    const oldBranch = unit.branch;
    const { bindEpoch, supersededWorkId } = bumpUnitEpoch(state, unit, ts, "reset");
    if (input.branch != null) {
      if (typeof input.branch !== "string" || !input.branch.trim()) fail("invalid branch");
      unit.priorBranches = [...(unit.priorBranches ?? []), unit.branch];
      unit.branch = input.branch;
    }
    for (const k of ["worktree", "base", "reason", "failures", "waiting", "tip", "retiredAt", "retirePending", "ownerOkStale"]) delete unit[k];
    unit.status = "pending";
    if (unit.ownerOk && typeof opts.resignOk === "function") {
      unit.ownerOk = opts.resignOk(wave, unit, beforeCtx);
    }
    if (typeof opts.onEvent === "function") opts.onEvent(wave, unit, ts, { oldBranch, bindEpoch, supersededWorkId });
    emit(state, "wave-reset", ts, wave.project ?? project, supersededWorkId ? state.work[supersededWorkId] : null);
    return { wave, unit, bindEpoch, supersededWorkId };
  });
}

/**
 * Feature waves F1: the wave loop retires a unit's work record once the unit leaves the loop, so it stops holding a
 * Deliver slot: `merged` -> state done, `parked` / `needs-owner` -> state parked (the owner's reset makes a fresh record).
 * Server-only (no route); the dispatch record and checkpoints stay for audit.
 */
const RETIRE_REASON_CODE_RE = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?::\s|$)/;
export async function retireWork(workId, { outcome, verificationSha = null, reason = null } = {}, opts = {}) {
  if (!["merged", "parked", "needs-owner"].includes(outcome)) fail("invalid retire outcome");
  const spOutcome = outcome === "merged" ? "completed" : outcome === "needs-owner" ? "failed" : "cancelled";
  const spCloseInput = { outcome: spOutcome, reason: reason || `work-${outcome}` };
  const spArchiveWorkers = spOutcome === "completed";
  let closingTeam = null;
  const res = await mutate("retire", { workId }, opts, (state, cfg, ts) => {
    const w = findWork(state, workId);
    if (w.state === "done") return w;
    if (w.dispatch?.specialistTeamId || (w.dispatch && specialistDispatchKey(workId, w.dispatch))) {
      const dispatchKey = specialistDispatchKey(workId, w.dispatch);
      closingTeam = {
        scope: specialistScopeOf(w),
        id: w.dispatch.specialistTeamId ?? null,
        dispatchKey,
      };
      w.dispatch.specialistCloseSync = {
        status: "pending",
        dedupeKey: `scheduler-close:${dispatchKey || w.dispatch.specialistTeamId}`,
        workId,
        specialistTeamId: w.dispatch.specialistTeamId ?? null,
        dispatchKey,
        closeInput: spCloseInput,
        archiveWorkers: spArchiveWorkers,
        ts,
      };
    }
    checkpoint(w, { actor: "wave-loop", summary: `wave unit ${outcome}${reason ? " " + reason : ""}`,
      ...(outcome === "merged" && { verificationSha }) }, ts);
    w.state = outcome === "merged" ? "done" : "parked";
    if (w.state === "parked") w.parkedAt = ts;
    const reasonCode = typeof reason === "string" ? RETIRE_REASON_CODE_RE.exec(reason.trim())?.[1] ?? null : null;
    w.retired = { outcome, reason, ...(reasonCode ? { reasonCode } : {}), ts };
    emit(state, "retire", ts, w.project, w);
    return w;
  });
  if (closingTeam) {
    await closeSpecialistTeamSafe(
      closingTeam.scope,
      closingTeam.id,
      spCloseInput,
      opts,
      { archiveWorkers: spArchiveWorkers, dispatchKey: closingTeam.dispatchKey, workId },
    );
  }
  return res;
}

// Active statuses toAgent() actually returns (server/backend/runner-backend.mjs:48). An archived agent whose turn
// is still winding down reports "running" (runner/runner.mjs:3570-3579) until the turn ends.
const ACTIVE_AGENT_STATUSES = new Set(["running", "initializing"]);
// "closed" comes from toAgent(); "error" from RunnerBackend's overlay (runner-backend.mjs:1648,2565); "lost" and
// "exited" from raw runner status records. "archived"/"failed"/"stopped"/"cancelled" are never emitted as agent statuses.
const ENDED_ATTEMPT_STATUSES = new Set(["closed", "lost", "error", "exited"]);
const isActiveAgent = a => Boolean(a && ACTIVE_AGENT_STATUSES.has(a.status));
const isEndedAttemptAgent = a => {
  if (!a || isActiveAgent(a)) return false;
  if (a.archivedAt || a.archived) return true;
  return a.status === "closed" || a.status === "lost" ? a.resumable !== true : ENDED_ATTEMPT_STATUSES.has(a.status);
};

function workRunningReason(w, state, agents) {
  if (!w || w.state === "done") return null;
  const { unit } = resolveWaveUnit(state, w);
  if (unit?.spawnClaim?.workId === w.workId) {
    return "has an active spawn claim; wait for it to settle or cancel before closing";
  }
  const openAttempts = Array.isArray(w.dispatch?.attempts)
    ? w.dispatch.attempts.filter(a => a?.agentId && !a.outcome)
    : [];
  for (const att of openAttempts) {
    const found = Array.isArray(agents) ? agents.find(a => a?.id === att.agentId) : null;
    if (!found || !isEndedAttemptAgent(found)) {
      const who = att.id ? `attempt ${att.id} (agent ${att.agentId})` : `agent ${att.agentId}`;
      const resetHint = att.id ? `, or abandon a stalled attempt with vs scheduler work reset-dispatch ${w.workId} --attempt ${att.id}` : "";
      return `has an open ${who}; stop or wait for the agent${resetHint}`;
    }
  }
  if (Array.isArray(agents) && agents.some(a => isActiveAgent(a) && a.labels?.["vs.work-id"] === w.workId)) {
    return "has a running agent; stop or wait for it before closing";
  }
  return null;
}

function applyWorkClose(state, w, ts, { reason, actor = "owner" }) {
  if (w.state === "done") return false;
  checkpoint(w, { actor, summary: `work closed (${reason})` }, ts);
  w.state = "done";
  w.closedAt = ts;
  if (reason === "superseded") {
    w.superseded = true;
    w.supersededAt ??= ts;
    w.supersededReason ??= reason;
  }
  const reasonCode = RETIRE_REASON_CODE_RE.exec(reason)?.[1] ?? null;
  w.retired = { outcome: "retired", reason, ...(reasonCode ? { reasonCode } : {}), ts };
  if (w.dispatch?.status === "needs-owner") w.dispatch.status = "retired";
  if (Array.isArray(state.slots)) state.slots = state.slots.filter(id => id !== w.workId);
  emit(state, "close", ts, w.project, w);
  return true;
}

/**
 * Owner-only (via API/CLI): closes a superseded or finished-needing-cleanup work row so it stops
 * holding slots or showing up as needs-owner. Refuses rows with a running agent; closing twice is harmless.
 */
export async function closeWork(workId, { reason = "superseded", idempotencyKey } = {}, opts = {}) {
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (!cleanReason || cleanReason.length > 200) fail("invalid close reason");
  const pre = readSchedulerState(opts);
  if (Object.hasOwn(pre.work ?? {}, workId) && pre.work[workId]?.state === "done") return pre.work[workId];
  let agents = null;
  if (opts.backend && typeof opts.backend.listAgents === "function") {
    try {
      agents = await opts.backend.listAgents({ filter: { includeArchived: true, includeBackground: true } });
    } catch (e) {
      fail(`cannot verify running agents before closing work: ${e?.message ?? e}`, 503, "WORK_RUNNING_CHECK_FAILED");
    }
  }
  const spCloseInput = { outcome: "cancelled", reason: cleanReason };
  let closingTeam = null;
  const closed = await mutate("close", { workId, reason: cleanReason, ...(idempotencyKey != null ? { idempotencyKey } : {}) }, opts, (state, _cfg, ts) => {
    const w = findWork(state, workId);
    if (w.state === "done") return w;
    const running = workRunningReason(w, state, agents);
    if (running) fail(`work ${running}`, 409, "WORK_RUNNING");
    if (w.dispatch?.specialistTeamId || (w.dispatch && specialistDispatchKey(workId, w.dispatch))) {
      const dispatchKey = specialistDispatchKey(workId, w.dispatch);
      closingTeam = {
        scope: specialistScopeOf(w),
        id: w.dispatch.specialistTeamId ?? null,
        dispatchKey,
      };
      w.dispatch.specialistCloseSync = {
        status: "pending",
        dedupeKey: `scheduler-close:${dispatchKey || w.dispatch.specialistTeamId}`,
        workId,
        specialistTeamId: w.dispatch.specialistTeamId ?? null,
        dispatchKey,
        closeInput: spCloseInput,
        archiveWorkers: false,
        ts,
      };
    }
    applyWorkClose(state, w, ts, { reason: cleanReason, actor: "owner" });
    return w;
  });
  if (closingTeam) {
    await closeSpecialistTeamSafe(
      closingTeam.scope,
      closingTeam.id,
      spCloseInput,
      opts,
      { archiveWorkers: false, dispatchKey: closingTeam.dispatchKey, workId },
    );
  }
  return closed;
}

export function assertWaveWorkNotRunning(state, wave, agents = null) {
  if (!state || !wave) return;
  const unitWorkIds = new Set((wave.units ?? []).map(u => u?.workId).filter(Boolean));
  const prefix = `wave:${wave.wave}/`;
  for (const w of Object.values(state.work ?? {})) {
    if (!w || w.state === "done") continue;
    const belongs = unitWorkIds.has(w.workId) ||
      (same(w.project, wave.project) && typeof w.waveRef === "string" && w.waveRef.startsWith(prefix));
    const running = belongs ? workRunningReason(w, state, agents) : null;
    if (running) {
      fail(`wave work ${w.workId} ${running.replace(/before closing\b/, "before removing the wave")}`, 409, "WORK_RUNNING");
    }
  }
}

/**
 * Retires every live (non-done) work row belonging to `wave` inside an active scheduler state transaction.
 * Used by `removeWave` so removing a wave does not leave orphaned parked/needs-owner work rows behind.
 */
export function retireWaveWorkInState(state, wave, ts, { reason = "wave-removed", agents = null } = {}) {
  if (!state || !wave) return [];
  assertWaveWorkNotRunning(state, wave, agents);
  const unitWorkIds = new Set((wave.units ?? []).map(u => u?.workId).filter(Boolean));
  const prefix = `wave:${wave.wave}/`;
  const matching = Object.values(state.work ?? {}).filter(w => {
    if (!w || w.state === "done") return false;
    if (unitWorkIds.has(w.workId)) return true;
    return same(w.project, wave.project) && typeof w.waveRef === "string" && w.waveRef.startsWith(prefix);
  });
  const retiredIds = [];
  for (const w of matching) {
    if (applyWorkClose(state, w, ts, { reason, actor: "wave-loop" })) retiredIds.push(w.workId);
  }
  return retiredIds;
}

// Records Release Desk progress only. A hold or a correction cannot undo an
// external publish, so allow its outcome to be recorded against the original SHA.
function recordPublish(w, { publishState, verificationSha }, ts, cfg, opts, state) {
  if (!["in-flight", "published", "failed"].includes(publishState) || !isTargetSha(verificationSha)) {
    fail("Expected publish state and verification SHA");
  }
  const sha = verificationSha.toLowerCase();
  if (publishState === "in-flight") {
    const auth = syncPromise(w, cfg, opts);
    if (w.publish?.state === "in-flight" || w.state !== "active" || projectPause(state, cfg, w.project).paused ||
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
    if ((Object.hasOwn(input, "waveRef") && input.waveRef !== w.waveRef) ||
        (Object.hasOwn(input, "bindEpoch") && input.bindEpoch !== w.bindEpoch) ||
        (Object.hasOwn(input, "superseded") && input.superseded !== w.superseded)) {
      fail("waveRef, bindEpoch, and superseded are immutable", 409);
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

// Reuse the scheduler's existing hold markers: a held work item uses the id of the scheduler checkpoint
// written at `heldAt` (unique per hold even within the same ms), falling back to `heldAt` for legacy records.
// Project holds have no checkpoints, so they use `heldAt`.
export function workHoldId(w) {
  if (!w || w.state !== "held") return null;
  const at = typeof w.heldAt === "string" && w.heldAt ? w.heldAt : null;
  if (!at) return null;
  const cp = Array.isArray(w.checkpoints)
    ? w.checkpoints.filter(c => c && c.actor === "scheduler" && c.ts === at).at(-1)
    : null;
  return typeof cp?.id === "string" && cp.id ? cp.id : at;
}

function workHoldReason(w) {
  const at = typeof w?.heldAt === "string" && w.heldAt ? w.heldAt : null;
  if (!at || !Array.isArray(w.checkpoints)) return "";
  const cp = w.checkpoints.filter(c => c && c.actor === "scheduler" && c.ts === at).at(-1);
  const summary = typeof cp?.summary === "string" ? cp.summary.trim() : "";
  return summary === "hold" || summary === "park" ? "" : summary;
}

const projectHoldId = p => (typeof p?.heldAt === "string" && p.heldAt ? p.heldAt : null);

function transition(action, input, opts) {
  return mutate(action, input, opts, (state, cfg, ts) => {
    const target = input.workId != null ? findWork(state, input.workId) : null;
    if (target && (!["hold", "unhold"].includes(action) || (input.project != null && !same(target.project, input.project)))) {
      fail("invalid work target");
    }
    if (input.reason != null && typeof input.reason !== "string") fail("invalid reason");
    if (Object.hasOwn(input, "holdId") && input.holdId !== undefined && (typeof input.holdId !== "string" || !input.holdId.trim())) {
      fail("invalid holdId");
    }
    // A project action covers every lane; naming one would dodge that lane's Desk fence (see releaseScope).
    if (!target && input.lane != null) fail("project actions cover every lane; hold one lane's work by workId");
    const p = projectInfo(target?.project ?? input.project, state, cfg);
    const project = p.project;
    const posture = action === "resume" ? (input.posture ?? "maintain") : input.posture;
    const setsPosture = action === "posture" || action === "resume";
    let event = action;
    // Park/posture is written only here, in state.json (W2-2 R3): teams.json is never written by the scheduler.
    if (setsPosture) {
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
      if (action === "unhold" && input.holdId !== undefined) {
        const currentHoldId = projectHoldId(p);
        if (!p.held || currentHoldId !== input.holdId) {
          const msg = p.held
            ? "The hold changed before you confirmed. Review the new hold before resuming."
            : "The hold was already lifted.";
          throw Object.assign(new Error(msg), {
            status: 409,
            code: p.held ? "HOLD_CHANGED" : "NOT_HELD",
            hold: { project: p.project, held: p.held, holdId: currentHoldId, heldAt: p.heldAt ?? null },
          });
        }
      }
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
        if (target && w.state !== "held") fail("work is not held", 409, "NOT_HELD");
        if (target && event === "unhold" && input.holdId !== undefined) {
          const currentHoldId = workHoldId(w);
          if (currentHoldId !== input.holdId) {
            const reason = workHoldReason(w);
            const msg = reason
              ? `The hold changed before you confirmed. New reason: ${reason}`
              : "The hold changed before you confirmed. Review the new hold before resuming.";
            throw Object.assign(new Error(msg), {
              status: 409,
              code: "HOLD_CHANGED",
              hold: { workId: w.workId, holdId: currentHoldId, heldAt: w.heldAt ?? null, reason },
            });
          }
        }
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
    // Effects ride in the same write, scope frozen now. A job exists only when there is something to run.
    const releases = release && Boolean(opts.backend || opts.releaseWorkersFn);
    const judging = event === "park" ? {
      contextRefs: Object.values(state.work)
        .filter(w => same(w.project, project) && w.state === "parked")
        .flatMap(w => [`work:${w.workId}`, w.promiseRef].filter(Boolean)),
      reviewPosition: input.reviewPosition, extraVersionIds: input.extraVersionIds,
    } : event === "resume" ? {} : undefined;
    if (releases || judging) {
      state.pending[project.toLowerCase()] = { judging, fresh: true, id: randomUUID(), event, project,
        workId: target?.workId ?? null, release: releases,
        ...(!target && releases && { lanes: projectLanes(project, state, cfg), workIds: items.map(w => w.workId) }) };
    }
    return target ?? p;
  });
}

// Every lane of the project: the registry's lanes plus any lane a work record names (lower-cased, sorted).
function projectLanes(project, state, cfg) {
  const hit = resolveTeam(cfg, project);
  const lanes = [...(hit.kind === "found" && Array.isArray(hit.team.lanes) ? hit.team.lanes.map(l => l?.id) : []),
    ...Object.values(state.work).filter(w => same(w.project, project)).map(w => w.lane)];
  return [...new Set(lanes.filter(l => typeof l === "string" && l).map(l => l.toLowerCase()))].sort();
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

// Feature waves F2: one controller-run id per project (state.projects[key].controllerRun), minted only server-side
// (a lane flipping to one-chat via PATCH /api/teams, or a wave start) and cleared by revert-all. A caller holding an
// older id, or none while one is stored, is a stale controller: CONTROLLER_STALE. No stored id and none supplied keeps
// the pre-F2 behavior. Pure on `state`, so dispatchGrant runs it under the same state lock as the grant.
export const storedRunId = (state, project) => {
  const key = typeof project === "string" ? project.toLowerCase() : "";
  const p = key && Object.hasOwn(state?.projects ?? {}, key) ? state.projects[key] : null;
  return typeof p?.controllerRun?.runId === "string" ? p.controllerRun.runId : null;
};
function checkRunId(state, project, runId) {
  if (runId != null && typeof runId !== "string") fail("invalid runId");
  if ((runId ?? null) !== storedRunId(state, project)) refuseDispatch("CONTROLLER_STALE");
}

/**
 * F2: throws CONTROLLER_STALE unless `runId` is the project's stored controller-run id. Without `opts.state` this is an
 * UNLOCKED read of state.json, only advisory: a mint can land right after it returns. Any caller that acts on the
 * answer (the F1 merge step) must pass a `state` read under the scheduler state lock (mutate) and act in that same lock.
 */
export function assertRunId(project, runId, opts = {}) {
  checkRunId(opts.state ?? readSchedulerState(opts), project, runId);
  return true;
}

/**
 * F2: `action` "mint" stores a fresh crypto.randomUUID() run id for the project (any older id goes stale), "clear"
 * removes it. One write under the scheduler state lock. Server-only: no worker API reaches it. Returns the run id or null.
 */
export function setControllerRun(project, action, opts = {}) {
  if (typeof project !== "string" || !/^[\w-]+$/.test(project) || project.toLowerCase() === "__proto__") fail("invalid project");
  if (!["mint", "clear"].includes(action)) fail("invalid controller-run action");
  const file = stateFile(opts);
  return withFileLock(file, lock => {
    const state = readSchedulerState(opts);
    const key = project.toLowerCase();
    const saved = Object.hasOwn(state.projects, key) ? state.projects[key] : null;
    if (action === "clear" && !saved?.controllerRun) return null;
    const runId = action === "mint" ? randomUUID() : null;
    const at = new Date(typeof opts.now === "function" ? opts.now() : opts.now ?? Date.now()).toISOString();
    const { controllerRun: _old, ...rest } = saved ?? {};
    state.projects[key] = runId ? { ...rest, controllerRun: { runId, mintedAt: at, reason: opts.reason ?? "flip" } } : rest;
    lock.assertOwned();
    writeFileAtomic(file, JSON.stringify(state) + "\n");
    return runId;
  });
}

/**
 * idea-3408 (feature waves), opt-in and keyed to `integration/<wave>` targets only: one owner authorization per wave.
 * The wave's integration tip may sit past the authorized target only through this wave's own ff merges, each a unit work
 * record under the same Promise and authorized revision, dispatched to the same integration branch, with a passed
 * reviewed attempt whose tip the wave loop then retired as merged (verificationSha). Walks authorized target -> base;
 * returns the chain of tips, or null (a foreign commit, another promise or revision, or a mainline target).
 */
export function waveChainTo(state, w, targetSha, targetBranch, base) {
  const m = /^integration\/([A-Za-z0-9][\w.-]{0,63})$/.exec(targetBranch ?? "");
  if (!m || requiresSeparateAuthority({ action: "merge", targetBranch }) || !isTargetSha(targetSha) || !isTargetSha(base)) return null;
  const prefix = `wave:${m[1]}/`;
  // Key on immutable waveRef whenever set; fall back to directionRef only for pre-migration rows lacking waveRef.
  const refOf = r => r.waveRef != null ? r.waveRef : (parseWaveRef(r.directionRef) ? r.directionRef : null);
  const wRef = refOf(w);
  if (typeof wRef !== "string" || !wRef.startsWith(prefix) || !w.promiseRef || !w.authRevision) return null;
  const links = Object.values(state.work).filter(r => {
    const rRef = refOf(r);
    return r !== w && r.workId !== w.workId && same(r.project, w.project) &&
      same(r.lane, w.lane) && r.promiseRef === w.promiseRef && r.authRevision === w.authRevision &&
      typeof rRef === "string" && rRef.startsWith(prefix) && r.state === "done" && r.retired?.outcome === "merged" &&
      r.dispatch?.targetBranch === targetBranch && r.dispatch.status !== "needs-owner";
  }).flatMap(r => {
    const step = r.dispatch.attempts?.at(-1);
    const tip = step?.outcome === "passed" && step.profile === "Review" ? step.tip : null;
    const merged = r.checkpoints?.some(c => c.verificationSha === tip);
    return tip && merged && isTargetSha(r.dispatch.base) ? [{ base: r.dispatch.base, tip }] : [];
  });
  const chain = [];
  let cur = targetSha.toLowerCase();
  for (let i = 0; i <= links.length; i++) {
    if (base.startsWith(cur)) return chain;
    const next = links.find(l => (i === 0 ? l.base.startsWith(cur) : l.base === cur));
    if (!next) return null;
    chain.push(next.tip);
    cur = next.tip;
  }
  return null;
}

function dispatchGrant(w, cfg, opts, profile, stakes, targetBranch, state, runId) {
  checkRunId(state, w.project, runId);
  if (isWaveWork(state, w, { targetBranch })) assertWaveWorkPromise(state, w, undefined, { targetBranch, homeDir: opts.homeDir, requireOwnerOk: true });
  const gate = checkStudioSpawnGate({ ...opts, state, team: w.project, lane: w.lane, workId: w.workId,
    role: "worker", profile, tier: profile ? routeTierOf(profile, stakes) : undefined,
    kind: w.kind, promiseRef: w.promiseRef, action: "merge", targetBranch });
  if (!gate.allowed) refuseDispatch(gate.code);
  if (!isOneChatWorkScope(w.project, w.lane, cfg)) refuseDispatch("CONTROLLER_CHANGED");
  const auth = syncPromise(w, cfg, opts);
  if (!auth?.authorized || !w.authRevision || w.authRevision !== auth.revision ||
      !isTargetSha(auth.targetSha) || auth.targetSha !== w.targetSha) refuseDispatch("PROMISE_STALE");
  return auth;
}

function dispatchBrief(w, auth, state, step, feedback, brief = null) {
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
    brief && "Brief (read before coding) " + JSON.stringify(brief),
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
  const resolve = resolveInRepo({ cwd: d.cwd });
  // idea-3408: a wave-chained grant binds the authorized target as an ancestor of the base, and the chain's last tip.
  if (d.waveChain?.length ? d.waveChain.at(-1) !== refs.base || !resolve(refs.base, d.targetSha)
    : resolve(d.targetSha) !== refs.base) refuseDispatch("STALE_BRANCH");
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
  let cachedRoster = null;
  const loadRoster = async () => {
    if (!cachedRoster) {
      const roster = await backend.listAgents({ filter: { includeArchived: true, includeBackground: true } });
      cachedRoster = (Array.isArray(roster) ? roster : roster?.entries ?? []).map(e => e?.agent ?? e).filter(Boolean);
    }
    return cachedRoster;
  };
  const directLoad = typeof backend.fetchAgent === "function"
    ? (id) => backend.fetchAgent(id)
    : typeof backend.getAgent === "function"
      ? (id) => backend.getAgent(id)
      : null;
  const loadAgent = async (aid) => {
    if (directLoad) {
      const r = await directLoad(aid);
      return r?.agent ?? r ?? null;
    }
    const roster = await loadRoster();
    return roster.find(a => a?.id === aid) ?? null;
  };
  const chainScope = await verifyReviewerChainScope({ id: agent.id, agent, loadAgent });
  const gate = evaluateVerdictGate({ agent, lastMessage, tip: step.tip, branch: d.branch, chainScope });
  if (gate.code === GATE_EXIT.noVerdict) return { outcome: "unparseable" };
  const { review } = gate;
  if (!review?.base || !base.startsWith(review.base) ||
      resolveInRepo({ cwd: d.cwd })(review.sha, review.base) !== step.tip ||
      ![GATE_EXIT.pass, GATE_EXIT.fail].includes(gate.code)) {
    if (step.outcome || !review?.base || gate.code !== GATE_EXIT.staleHash || !chainScope.ok) refuseDispatch("STALE_VERDICT");
    return { outcome: "unparseable", reason: "STALE_VERDICT" };
  }
  if (!gate.ok) return { outcome: "failed", review, feedback: lastMessage.slice(0, 8000) };
  if (review.high || review.medium || review.low) {
    if (step.outcome) refuseDispatch("OPEN_FINDINGS");
    return { outcome: "failed", reason: "OPEN_FINDINGS", review, feedback: lastMessage.slice(0, 8000) };
  }
  if (!chainScope.ok || chainScope.reason !== "ordinary") refuseDispatch("STALE_VERDICT");
  await verifyReview(d.cwd, step.tip, agent, loadRoster, undefined, { loadAgent });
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

const specialistScopeOf = w => ({ teamId: w.project, laneId: w.lane });
const specialistDispatchKey = (workId, d) => `work:${workId}:${d?.attempts?.[0]?.id ?? "0"}`;

async function specialistLifecycleOpts(opts) {
  const rawAppendLog = opts.appendLog ?? (await import("./brainstorm.mjs")).appendVsLogEntry;
  const homeDir = home(opts);
  // Never fall back to raw backend.archiveAgent: worker archiving belongs exclusively to the guarded
  // archiveDeliveredWorker / closeFinishedWorker path (or an explicitly injected guarded archiver).
  const guardedArchive = typeof opts.guardedArchiveAgent === "function" ? opts.guardedArchiveAgent : undefined;
  return {
    homeDir,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(guardedArchive ? { archiveAgent: guardedArchive } : {}),
    appendLog: async (entry) => {
      try {
        const type = entry.type === "done" ? "done" : "metric";
        await rawAppendLog(
          {
            teamId: entry.team,
            laneId: entry.lane,
            agent: "scheduler",
            type,
            text: entry.text,
            refs: entry.refs ?? [],
            // Mark specialist-team close history [done] lines silent so noteEntry never emits
            // duplicate wakes / noteWorkerDone / closeFinishedWorker events on the team summary line.
            ...(type === "done" ? { silent: true } : {}),
          },
          { homeDir },
        );
      } catch (err) {
        await recordSpecialistSyncFailure(
          { teamId: entry.team, laneId: entry.lane },
          {
            op: "history-log",
            specialistTeamId: entry.specialistTeamId,
            error: err?.message ?? String(err),
            code: err?.code,
            payload: { specialistTeamId: entry.specialistTeamId, type: entry.type, text: entry.text },
          },
          { homeDir, ...(opts.now !== undefined ? { now: opts.now } : {}) },
        ).catch(() => {});
      }
    },
  };
}

function buildSpecialistSpawnSpec(work, workId, d, step, agentId, title, ts) {
  const dispatchKey = specialistDispatchKey(workId, d);
  const profile = step?.profile ?? "";
  const memberSpec = {
    memberId: step.id,
    role: String(profile).toLowerCase(),
    profile,
    title: title || (d?.branch ? `${profile} · ${d.branch}` : `${profile} (${agentId})`),
    agentId,
  };
  const teamSpec = {
    name: d?.branch ? `${work.project}/${d.branch}` : work.project,
    goal: d?.nextAction || work.nextAction || "",
    dispatchKey,
    commitmentIds: work.promiseRef ? [work.promiseRef] : [],
  };
  const intent = {
    status: "pending",
    dedupeKey: `scheduler-spawn:${dispatchKey}:${step?.id ?? agentId ?? "-"}`,
    workId,
    stepId: step?.id ?? null,
    agentId: agentId ?? null,
    specialistTeamId: d?.specialistTeamId ?? null,
    dispatchKey,
    name: teamSpec.name,
    goal: teamSpec.goal,
    commitmentIds: teamSpec.commitmentIds,
    member: memberSpec,
    ts: step?.ts ?? ts ?? null,
  };
  return { dispatchKey, memberSpec, teamSpec, intent };
}

function resolveSpecialistTeamId(scope, d, workId, spOpts) {
  if (d?.specialistTeamId) return d.specialistTeamId;
  const key = specialistDispatchKey(workId, d);
  const hit = listSpecialistTeams(scope, {}, spOpts).find(t => t.dispatchKey === key);
  return hit?.id ?? null;
}

async function closeSpecialistTeamSafe(scope, teamRecordId, closeInput, opts, extra = {}) {
  const { dispatchKey = null, workId = null, ...closeOpts } = extra;
  if (!teamRecordId && !dispatchKey) return null;
  let spOpts;
  let resolvedId = teamRecordId;
  const closeDedupeKey = `scheduler-close:${dispatchKey || teamRecordId}`;
  const recordPendingClose = async (err) => {
    await recordSpecialistSyncFailure(
      scope,
      {
        op: "close",
        dedupeKey: closeDedupeKey,
        specialistTeamId: resolvedId ?? null,
        error: err?.message ?? String(err),
        code: err?.code,
        payload: {
          workId,
          specialistTeamId: resolvedId ?? null,
          dispatchKey,
          closeInput,
          ...(closeOpts.archiveWorkers !== undefined ? { archiveWorkers: closeOpts.archiveWorkers } : {}),
        },
      },
      spOpts ?? { homeDir: home(opts), ...(opts.now !== undefined ? { now: opts.now } : {}) },
    ).catch(() => {});
  };
  try {
    spOpts = await specialistLifecycleOpts(opts);
    let flushRes = null;
    let flushErr = null;
    if (!resolvedId && dispatchKey) {
      try {
        flushRes = await flushPendingSchedulerSyncFailures(scope, { dispatchKey, workId }, spOpts);
      } catch (err) {
        flushErr = err;
      }
      const hit = listSpecialistTeams(scope, {}, spOpts).find(t => t.dispatchKey === dispatchKey);
      resolvedId = hit?.id ?? null;
    }
    if (!resolvedId) {
      if (dispatchKey) {
        const hasUnsettledFlush = Boolean(
          flushErr
          || (flushRes && (flushRes.stillPending?.length > 0 || flushRes.schedulerIntentError)),
        );
        if (hasUnsettledFlush) {
          await recordPendingClose(
            flushErr
              ?? new Error(
                flushRes?.schedulerIntentError?.error
                  || `specialist team not found yet for dispatchKey ${dispatchKey} (${flushRes?.stillPending?.length ?? 0} pending scheduler sync item(s))`,
              ),
          );
        }
      }
      return null;
    }
    return await closeSpecialistTeam(scope, resolvedId, closeInput, { ...spOpts, ...closeOpts });
  } catch (err) {
    if (resolvedId || dispatchKey) {
      await recordPendingClose(err);
    }
    return null;
  }
}

// Owner-only, under the original checkout slot. Abandon the reservation, never
// replay a lost spawn or edit the checkout. A fresh dispatch starts at the base.
export async function resetDispatch(workId, attempt, opts) {
  const work = findWork(readSchedulerState(opts), workId);
  if (attempt && !work.dispatch && work.dispatchReset?.attempt === attempt) return { workId, attempt };
  const roster = await opts.backend.listAgents({ filter: { includeArchived: true, includeBackground: true } });
  const agents = Array.isArray(roster) ? roster : roster.entries.map(e => e.agent ?? e);
  let closingTeam = null;
  const res = await mutate("dispatch", { workId }, opts, (state, cfg, ts) => {
    const w = findWork(state, workId);
    const d = w.dispatch, last = d?.attempts.at(-1);
    if (attempt && !d && w.dispatchReset?.attempt === attempt) return { workId, attempt };
    if (!attempt || last?.id !== attempt) refuseDispatch("DISPATCH_STALE");
    if (agents.some(a => (a.id === last.agentId || a.labels?.["vs.scheduler-attempt"] === attempt) &&
        !["idle", "closed", "archived", "error", "cancelled"].includes(a.status))) refuseDispatch("DISPATCH_BUSY");
    if (w.publish?.state === "in-flight") refuseDispatch("RELEASE_PENDING");
    const dispatchKey = specialistDispatchKey(workId, d);
    if (d.specialistTeamId || dispatchKey) {
      closingTeam = { scope: specialistScopeOf(w), id: d.specialistTeamId ?? null, dispatchKey };
    }
    const { revision, targetSha, retryCap, stakes, stakesReason } = d;
    w.dispatchReset = { attempt, revision, targetSha, retryCap, stakes, stakesReason,
      spent: (d.priorRetries ?? 0) + reviewRetries(d) + (costsRetry(last) ? 0 : 1) };
    if (!Array.isArray(w.dispatchHistory)) w.dispatchHistory = [];
    const spCloseInput = { outcome: "cancelled", reason: "dispatch-reset" };
    w.dispatchHistory.push({
      dispatchKey,
      specialistTeamId: d.specialistTeamId ?? null,
      branch: d.branch ?? null,
      nextAction: d.nextAction ?? w.nextAction ?? null,
      status: d.status ?? null,
      reason: d.reason ?? null,
      resetAt: ts,
      ...(d.specialistTeamId || dispatchKey
        ? {
            specialistCloseSync: {
              status: "pending",
              dedupeKey: `scheduler-close:${dispatchKey || d.specialistTeamId}`,
              workId,
              specialistTeamId: d.specialistTeamId ?? null,
              dispatchKey,
              closeInput: spCloseInput,
              archiveWorkers: false,
              ts,
            },
          }
        : {}),
      attempts: (d.attempts ?? []).map(a => ({
        id: a.id,
        agentId: a.agentId ?? null,
        profile: a.profile ?? null,
        ts: a.ts ?? null,
        tip: a.tip ?? null,
        outcome: a.outcome ?? null,
        ...(a.review?.line ? { review: { line: a.review.line } } : {}),
        ...(a.specialistSpawnSync ? { specialistSpawnSync: a.specialistSpawnSync } : {}),
        ...(a.specialistSync ? { specialistSync: a.specialistSync } : {}),
      })),
    });
    if (w.dispatchHistory.length > 50) {
      w.dispatchHistory.splice(0, w.dispatchHistory.length - 50);
    }
    checkpoint(w, { summary: `Reset dispatch ${attempt}`, verificationSha: null }, ts);
    delete w.dispatch;
    emit(state, "dispatch-reset", ts, w.project, w);
    state.events.at(-1).text += ` attempt=${attempt} spent=${w.dispatchReset.spent} cap=${retryCap}`;
    return { workId, attempt };
  });
  if (closingTeam) {
    await closeSpecialistTeamSafe(
      closingTeam.scope,
      closingTeam.id,
      { outcome: "cancelled", reason: "dispatch-reset" },
      opts,
      { archiveWorkers: false, dispatchKey: closingTeam.dispatchKey, workId },
    );
  }
  return res;
}

export async function dispatchUnit(workId, input, opts) {
  const { retryCap = 1, stakes = "normal", stakesReason } = input;
  if (typeof input.targetBranch !== "string" || requiresSeparateAuthority(input) || requiresSeparateAuthority({ action: "merge", targetBranch: input.targetBranch }))
    refuseDispatch("AUTHORITY_REQUIRED");
  const targetBranch = input.targetBranch.replace(/^refs\/heads\//, "");
  if (typeof input.cwd !== "string" || !input.cwd.trim()) fail("missing unit checkout");
  if (input.runId != null && typeof input.runId !== "string") fail("invalid runId");
  const brief = input.brief == null ? null : briefRefOk(input.brief)
    ? input.brief.trim() : fail("invalid brief");
  if (!Number.isSafeInteger(retryCap) || retryCap < 0 || retryCap > MAX_UNIT_RETRIES) fail("invalid retry cap");
  if (!STAKES_VALUES.includes(stakes) || (stakes.startsWith("tierA-") && !(stakesReason?.trim().length >= 8)))
    fail("invalid stakes or missing stakes reason");
  const { backend, spawnWorker } = opts;
  const withMutex = typeof opts.withWaveMutex === "function" ? opts.withWaveMutex : (_k, fn) => fn();
  const cwd = realpathSync.native(input.cwd);
  const work = findWork(readSchedulerState(opts), workId);
  const projectKey = work.project.toLowerCase();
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
    // M1: acquire withWaveMutex for grant + spawnClaim persist, then RELEASE before awaiting spawnWorker.
    const { d, step, args, claim } = await withMutex(projectKey, () => update((w, state, cfg, ts) => {
      const prev = w.dispatch;
      const last = prev?.attempts.at(-1);
      const pending = last && !last.outcome;
      const replay = last?.outcome === "passed";
      const profile = pending ? last.profile : !last || last.outcome === "failed" ? "Implement" : "Review";
      const auth = dispatchGrant(w, cfg, opts, replay ? null : profile, stakes, targetBranch, state, input.runId);
      if (!w.nextAction?.trim()) fail("missing unit nextAction");
      const binding = { cwd, targetBranch, revision: w.authRevision, targetSha: auth.targetSha,
        retryCap, stakes, stakesReason, nextAction: w.nextAction };
      if (prev && Object.entries(binding).some(([k, v]) => prev[k] !== v)) refuseDispatch("DISPATCH_STALE");
      if (prev?.status === "needs-owner") refuseDispatch(prev.reason);
      if (pending && !last.agentId) refuseDispatch("SPAWN_UNCONFIRMED");
      // F2 r1 (H1): resuming a pending or passed attempt needs the run it was granted under (pre-F2 steps: none).
      if ((pending || replay) && (last.runId ?? null) !== (input.runId ?? null)) refuseDispatch("CONTROLLER_STALE");
      if (pending || replay) return { d: prev, step: last, claim: null };
      const waveMode = isWaveWork(state, w, { targetBranch });
      const waveUnit = waveMode ? assertWaveWorkPromise(state, w, undefined, { targetBranch, homeDir: opts.homeDir, requireOwnerOk: true }).unit : null;
      if (waveUnit?.spawnClaim) refuseDispatch("WAVE_SPAWN_UNSETTLED");
      if (waveUnit?.mergeIntent) refuseDispatch("MERGE_IN_PROGRESS");
      const reset = w.dispatchReset;
      const sameGrant = reset?.revision === w.authRevision && reset.targetSha === auth.targetSha;
      if (sameGrant && (reset.retryCap !== retryCap || reset.stakes !== stakes || reset.stakesReason !== stakesReason))
        refuseDispatch("DISPATCH_STALE");
      const priorRetries = sameGrant ? reset.spent : 0;
      if (priorRetries + reviewRetries(prev) > retryCap) refuseDispatch("RETRY_CAP");
      if (!refs || last?.id !== prior?.id) refuseDispatch("DISPATCH_STALE");
      const { branch, base, tip } = refs;
      // idea-3408: an integration/<wave> base past the authorized target only via the wave's own reviewed merges.
      const chain = base.startsWith(auth.targetSha) ? null : waveChainTo(state, w, auth.targetSha, targetBranch, base);
      if ((!base.startsWith(auth.targetSha) && !chain?.length) ||
          (prev ? prev.base !== base || prev.branch !== branch || last.tip !== tip : tip !== base))
        refuseDispatch("STALE_BRANCH");
      if (profile === "Review" && (!w.writerProvenance.length || w.writerProvenance.some(a => !a.family)))
        refuseDispatch("UNKNOWN_FAMILY");
      const d = w.dispatch ??= { ...binding, branch, base, priorRetries, attempts: [], ...(chain?.length && { waveChain: chain }) };
      // F2 r1 (H1) & L2: step.id is both the attempt id (vs.scheduler-attempt) and wave spawnClaim.id.
      const step = { id: randomUUID(), profile, tip, ts, runId: input.runId ?? null };
      d.attempts.push(step);
      let claim = null;
      if (waveUnit) {
        claim = {
          id: step.id,
          workId,
          epoch: waveUnit.bindEpoch,
          bootId: input.bootId ?? opts.bootId ?? null,
          runnerInstance: input.runnerInstance ?? opts.runnerInstance ?? null,
          claimedAt: ts,
        };
        waveUnit.spawnClaim = claim;
      }
      const labels = { team: w.project, lane: w.lane, branch, "vs.work-id": workId, "vs.work-kind": w.kind, "vs.scheduler-attempt": step.id,
        ...(step.runId && { "vs.controller-run": step.runId }) };
      if (profile === "Review") {
        step.reviewBase = risk.elevated ? risk.base : base;
        Object.assign(labels, {
          writerFamily: [...new Set(w.writerProvenance.map(a => a.family))].join("+"),
          "vs.review-base": step.reviewBase, "vs.review-tip": tip,
        });
      }
      const args = { cwd, title: `${profile} · ${branch}`, profile, stakes, stakesReason, labels,
        promiseRef: w.promiseRef, prompt: dispatchBrief(w, auth, state, step, last?.feedback, brief) };
      emit(state, "dispatch", ts, w.project, w);
      return { d, step, args, claim };
    }));

    try {
      const receipt = await finish(d, step, args, claim);
      if (receipt) return receipt;
    } catch (error) {
      // Only a caller that acquired this step can retire it. A concurrent
      // observer cannot abandon an in-progress launch or a newer attempt.
      let markedNeedsOwner = false;
      let needsOwnerReason = null;
      if (!step.outcome && !["WAVE_WORK_SUPERSEDED", "WAVE_EPOCH_STALE", "WAVE_EPOCH_MISSING"].includes(error.code) &&
          (!step.agentId || resetRequired.has(error.code))) {
        await withMutex(projectKey, () => update((w, state, cfg, ts) => {
          if (w.superseded) return;
          const last = w.dispatch?.attempts.at(-1);
          if (last?.id !== step.id || last.outcome || last.agentId !== step.agentId ||
              w.dispatch.status === "needs-owner") return;
          needsOwnerReason = last.agentId ? error.code : "SPAWN_UNCONFIRMED";
          needsOwner(w, needsOwnerReason);
          emit(state, "dispatch-needs-owner", ts, w.project, w);
          markedNeedsOwner = true;
        }));
      }
      if (markedNeedsOwner) {
        const failCloseInput = { outcome: "failed", reason: needsOwnerReason || error.code || "dispatch-failed" };
        const failDispatchKey = specialistDispatchKey(workId, d);
        try {
          const spOpts = await specialistLifecycleOpts(opts);
          const scope = specialistScopeOf(work);
          const spTeamId = resolveSpecialistTeamId(scope, d, workId, spOpts);
          if (spTeamId) {
            if (step.agentId) {
              try {
                await recordSpecialistMemberOutcome(
                  scope,
                  spTeamId,
                  step.id,
                  { status: "failed", summary: `${step.profile} failed (${needsOwnerReason || error.code || "error"})` },
                  { ...spOpts, autoClose: false },
                );
              } catch {}
            }
            await closeSpecialistTeam(
              scope,
              spTeamId,
              failCloseInput,
              { ...spOpts, archiveWorkers: false },
            );
          } else if (failDispatchKey) {
            await closeSpecialistTeamSafe(
              scope,
              null,
              failCloseInput,
              opts,
              { archiveWorkers: false, dispatchKey: failDispatchKey, workId },
            );
          }
        } catch (spErr) {
          const scope = specialistScopeOf(work);
          const spOpts = await specialistLifecycleOpts(opts).catch(() => ({ homeDir: home(opts) }));
          await recordSpecialistSyncFailure(
            scope,
            {
              op: "close",
              dedupeKey: `scheduler-close:${failDispatchKey || d?.specialistTeamId || workId}`,
              specialistTeamId: d?.specialistTeamId ?? null,
              agentId: step?.agentId ?? null,
              error: spErr?.message ?? String(spErr),
              code: spErr?.code,
              payload: {
                workId,
                specialistTeamId: d?.specialistTeamId ?? null,
                dispatchKey: failDispatchKey,
                closeInput: failCloseInput,
                archiveWorkers: false,
              },
            },
            spOpts,
          ).catch(() => {});
        }
      }
      throw error;
    }
  }

  async function finish(d, step, args, claim) {
    const current = w => {
      const active = w.dispatch?.attempts.at(-1);
      if (active?.id !== step.id || active.outcome !== step.outcome || w.dispatch.status === "needs-owner")
        refuseDispatch("DISPATCH_STALE");
      return active;
    };
    const syncSchedulerSpawn = async (dispatchObj, stepObj, title) => {
      const scope = specialistScopeOf(work);
      const { dispatchKey, memberSpec, teamSpec } = buildSpecialistSpawnSpec(
        work,
        workId,
        dispatchObj,
        stepObj,
        stepObj.agentId,
        title ?? stepObj.specialistSpawnSync?.member?.title ?? null,
        stepObj.ts ?? null,
      );
      let spTeamId = dispatchObj?.specialistTeamId ?? null;
      try {
        const spOpts = await specialistLifecycleOpts(opts);
        await flushPendingSchedulerSyncFailures(
          scope,
          { specialistTeamId: dispatchObj?.specialistTeamId ?? null, dispatchKey, workId },
          spOpts,
        ).catch(() => {});
        spTeamId = resolveSpecialistTeamId(scope, dispatchObj, workId, spOpts);
        let existingTeam = null;
        let needsMemberCheck = false;
        if (!spTeamId) {
          const opened = await dispatchSpecialistTeam(
            scope,
            {
              ...teamSpec,
              members: [memberSpec],
            },
            spOpts,
          );
          spTeamId = opened.team.id;
          if (!opened.created) {
            existingTeam = opened.team;
            needsMemberCheck = true;
          }
        } else {
          existingTeam = getSpecialistTeam(scope, spTeamId, spOpts);
          needsMemberCheck = true;
        }
        if (needsMemberCheck) {
          const hasMember = Boolean(
            existingTeam?.members?.some(
              m => m.memberId === stepObj.id || (stepObj.agentId && m.agentId === stepObj.agentId),
            ),
          );
          if (!hasMember) {
            await addSpecialistMember(scope, spTeamId, memberSpec, spOpts);
          }
        }
        const needsTeamIdUpdate = Boolean(spTeamId && dispatchObj.specialistTeamId !== spTeamId);
        const needsIntentMark = Boolean(stepObj.specialistSpawnSync && stepObj.specialistSpawnSync.status !== "synced");
        if (spTeamId) dispatchObj.specialistTeamId = spTeamId;
        if (stepObj.specialistSpawnSync) {
          stepObj.specialistSpawnSync.status = "synced";
          if (spTeamId) stepObj.specialistSpawnSync.specialistTeamId = spTeamId;
        }
        if (needsTeamIdUpdate || needsIntentMark) {
          await update((w) => {
            if (spTeamId && w.dispatch && !w.dispatch.specialistTeamId) w.dispatch.specialistTeamId = spTeamId;
            const att = w.dispatch?.attempts?.find(a => a.id === stepObj.id);
            if (att?.specialistSpawnSync) {
              att.specialistSpawnSync.status = "synced";
              if (spTeamId) att.specialistSpawnSync.specialistTeamId = spTeamId;
            }
          });
        }
      } catch (spErr) {
        const spOpts = await specialistLifecycleOpts(opts).catch(() => ({
          homeDir: home(opts),
          ...(opts.now !== undefined ? { now: opts.now } : {}),
        }));
        await recordSpecialistSyncFailure(
          scope,
          {
            op: "scheduler-spawn",
            dedupeKey: `scheduler-spawn:${dispatchKey}:${stepObj?.id ?? stepObj?.agentId ?? "-"}`,
            specialistTeamId: spTeamId ?? dispatchObj?.specialistTeamId ?? null,
            agentId: stepObj?.agentId ?? null,
            error: spErr?.message ?? String(spErr),
            code: spErr?.code,
            payload: {
              workId,
              stepId: stepObj?.id ?? null,
              agentId: stepObj?.agentId ?? null,
              specialistTeamId: spTeamId ?? dispatchObj?.specialistTeamId ?? null,
              dispatchKey,
              name: teamSpec.name,
              goal: teamSpec.goal,
              commitmentIds: teamSpec.commitmentIds,
              member: memberSpec,
              ts: stepObj?.ts ?? null,
            },
          },
          spOpts,
        ).catch(() => {});
      }
    };
    if (args) {
      let created;
      try {
        verifyUnitRefs(d, step.tip, projectRoot);
        created = await spawnWorker(args);
      } catch (error) {
        // Only an explicit pre-launch refusal proves nothing ran.
        if (error.spawnRefused) await withMutex(projectKey, () => update((w, state) => {
          if (claim) {
            const { unit } = resolveWaveUnit(state, w);
            if (unit?.spawnClaim?.id === claim.id) unit.spawnClaim = null;
            if (w.superseded || !unit || unit.bindEpoch !== claim.epoch) return;
          }
          current(w);
          w.dispatch.attempts.pop();
          if (!w.dispatch.attempts.length) delete w.dispatch;
        }));
        throw error;
      }
      if (!created?.id) refuseDispatch("SPAWN_UNCONFIRMED");
      // M1 / H3 / M2: re-take withWaveMutex and re-check both epoch (!superseded) and claim.id before binding agentId.
      // If settle refuses, keep spawnClaim marked cancel-pending with the late agent id until cancel is confirmed.
      let settleRefusal = null;
      let persistedSpawnIntent = null;
      await withMutex(projectKey, () => update((w, state, _cfg, ts) => {
        if (claim) {
          try {
            const { unit } = assertWaveWorkPromise(state, w, undefined, { targetBranch, homeDir: opts.homeDir, requireOwnerOk: true });
            if (unit.bindEpoch !== claim.epoch) refuseDispatch("WAVE_EPOCH_STALE");
            if (unit.spawnClaim?.id !== claim.id) refuseDispatch("DISPATCH_STALE");
            const active = current(w);
            active.agentId = created.id;
            if (!active.specialistSpawnSync || active.specialistSpawnSync.status !== "synced") {
              active.specialistSpawnSync = buildSpecialistSpawnSpec(w, workId, w.dispatch, active, created.id, args.title, ts).intent;
            }
            persistedSpawnIntent = active.specialistSpawnSync;
            unit.spawnClaim = null;
            return;
          } catch (err) {
            const { unit } = resolveWaveUnit(state, w);
            if (unit && (!unit.spawnClaim || unit.spawnClaim.id === claim.id)) {
              unit.spawnClaim = {
                id: claim.id,
                workId: claim.workId,
                epoch: claim.epoch,
                bootId: claim.bootId ?? null,
                runnerInstance: claim.runnerInstance ?? null,
                claimedAt: claim.claimedAt,
                status: "cancel-pending",
                cancelPending: true,
                lateAgentId: created.id,
                refusalCode: err?.code ?? "SETTLE_REFUSED",
                cancelRequestedAt: ts,
                cancelAttempts: 0,
                lastCancelError: null,
              };
            }
            const stepRow = w.dispatch?.attempts?.find(a => a.id === step.id);
            if (stepRow) {
              stepRow.settleRefused = {
                code: err?.code ?? "SETTLE_REFUSED",
                agentId: created.id,
                at: ts,
                reason: err?.message ?? String(err),
              };
            }
            checkpoint(w, { actor: "scheduler", summary: `Settle refused bind for ${created.id}: ${err?.code ?? err?.message}` }, ts);
            emit(state, "dispatch-settle-refused", ts, w.project, w);
            settleRefusal = err;
            return;
          }
        }
        const active = current(w);
        active.agentId = created.id;
        if (!active.specialistSpawnSync || active.specialistSpawnSync.status !== "synced") {
          active.specialistSpawnSync = buildSpecialistSpawnSpec(w, workId, w.dispatch, active, created.id, args.title, ts).intent;
        }
        persistedSpawnIntent = active.specialistSpawnSync;
      }));
      if (settleRefusal) {
        const outcome = await tryCancelLateAgent(backend, created.id);
        if (!outcome.cleared) {
          console.warn(`scheduler dispatchUnit: failed to cancel refused agent ${created.id}: ${outcome.error}`);
        }
        await withMutex(projectKey, () => update((w, state, _cfg, ts) => {
          const { unit } = resolveWaveUnit(state, w);
          if (!unit || unit.spawnClaim?.id !== claim.id || unit.spawnClaim?.lateAgentId !== created.id) return;
          if (outcome.cleared) {
            unit.lastClearedSpawnClaim = { ...unit.spawnClaim, clearedAt: ts, reason: outcome.reason ?? "late-agent-cancelled" };
            unit.spawnClaim = null;
            emit(state, "dispatch-settle-cancelled", ts, w.project, w);
          } else {
            unit.spawnClaim.lastCancelError = outcome.error ?? "cancel-unconfirmed";
            unit.spawnClaim.lastCancelAttemptAt = ts;
            unit.spawnClaim.cancelAttempts = (unit.spawnClaim.cancelAttempts ?? 0) + 1;
          }
        }));
        throw settleRefusal;
      }
      step.agentId = created.id;
      if (persistedSpawnIntent) step.specialistSpawnSync = persistedSpawnIntent;
      await syncSchedulerSpawn(d, step, args.title);
    } else if (step.agentId) {
      // Resumed pending/replay dispatch: recover specialist team membership before waiting / outcome.
      await syncSchedulerSpawn(d, step, step.specialistSpawnSync?.member?.title ?? null);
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
    let hitRetryCap = false;
    let outcomeTs = null;
    let outcomeSpec = null;
    const outcomeDispatchKey = specialistDispatchKey(workId, d);
    const receipt = await update((w, state, cfg, ts) => {
      const active = current(w);
      dispatchGrant(w, cfg, opts, null, stakes, targetBranch, state, input.runId);
      // F2 r1 (H1): the receipt binds to the run the attempt was granted under, not just the caller's current id.
      if ((active.runId ?? null) !== storedRunId(state, w.project)) refuseDispatch("CONTROLLER_STALE");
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
          hitRetryCap = true;
        }
      }
      outcomeTs = ts;
      outcomeSpec = writer
        ? {
            outcomeInput: { status: "done", sha: tip, summary: `Implement ${agent.id} written @ ${tip}`, ts },
            autoClose: false,
            closeInput: null,
          }
        : result.outcome === "passed"
          ? {
              outcomeInput: { status: "done", sha: tip, verdict: result.review?.line ?? "PASS", summary: `Review ${agent.id} passed @ ${tip}`, ts },
              autoClose: true,
              closeInput: { outcome: "completed", reason: "review-passed" },
            }
          : {
              outcomeInput: { status: "failed", sha: tip, verdict: result.review?.line ?? result.outcome, summary: `Review ${agent.id} ${result.outcome} @ ${tip}`, ts },
              autoClose: false,
              closeInput: hitRetryCap ? { outcome: "failed", reason: "RETRY_CAP" } : null,
              ...(hitRetryCap ? { archiveWorkers: false } : {}),
            };
      if (!active.specialistSync || active.specialistSync.status !== "synced") {
        active.specialistSync = {
          status: "pending",
          dedupeKey: `scheduler-outcome:${outcomeDispatchKey}:${active.id ?? agent.id ?? "-"}`,
          workId,
          stepId: active.id ?? null,
          agentId: agent.id ?? null,
          specialistTeamId: w.dispatch?.specialistTeamId ?? d?.specialistTeamId ?? null,
          dispatchKey: outcomeDispatchKey,
          outcome: result?.outcome ?? null,
          outcomeInput: outcomeSpec.outcomeInput,
          autoClose: outcomeSpec.autoClose,
          closeInput: outcomeSpec.closeInput,
          ...(outcomeSpec.archiveWorkers !== undefined ? { archiveWorkers: outcomeSpec.archiveWorkers } : {}),
          ts,
        };
      }
      if (passed) return { ok: true, workId, branch: d.branch, targetBranch, base: d.base, tip,
        reviewer: agent.id, review: result.review, revision: d.revision };
    });
    const outcomeScope = specialistScopeOf(work);
    let resolvedSpTeamId = d?.specialistTeamId ?? null;
    try {
      const spOpts = await specialistLifecycleOpts(opts);
      await flushPendingSchedulerSyncFailures(
        outcomeScope,
        { specialistTeamId: d?.specialistTeamId ?? null, dispatchKey: outcomeDispatchKey, workId },
        spOpts,
      ).catch(() => {});
      const spTeamId = resolveSpecialistTeamId(outcomeScope, d, workId, spOpts);
      if (spTeamId) {
        resolvedSpTeamId = spTeamId;
        const rec = await recordSpecialistMemberOutcome(
          outcomeScope,
          spTeamId,
          step.id,
          outcomeSpec.outcomeInput,
          { ...spOpts, autoClose: outcomeSpec.autoClose },
        );
        if (outcomeSpec.closeInput && !rec.autoClosed && rec.team.state !== "closed") {
          await closeSpecialistTeam(
            outcomeScope,
            spTeamId,
            outcomeSpec.closeInput,
            outcomeSpec.archiveWorkers !== undefined ? { ...spOpts, archiveWorkers: outcomeSpec.archiveWorkers } : spOpts,
          );
        }
        await update((w) => {
          const att = w.dispatch?.attempts?.find(a => a.id === step.id);
          if (att?.specialistSync) {
            att.specialistSync.status = "synced";
            att.specialistSync.specialistTeamId = spTeamId;
          }
        }).catch(() => {});
      } else {
        await recordSpecialistSyncFailure(
          outcomeScope,
          {
            op: "scheduler-outcome",
            dedupeKey: `scheduler-outcome:${outcomeDispatchKey}:${step?.id ?? step?.agentId ?? "-"}`,
            specialistTeamId: resolvedSpTeamId,
            agentId: step?.agentId ?? null,
            error: `specialist team not found for dispatchKey ${outcomeDispatchKey}`,
            code: "SPECIALIST_TEAM_NOT_FOUND",
            payload: {
              workId,
              stepId: step?.id ?? null,
              agentId: step?.agentId ?? null,
              specialistTeamId: resolvedSpTeamId,
              dispatchKey: outcomeDispatchKey,
              outcome: result?.outcome ?? null,
              outcomeInput: outcomeSpec.outcomeInput,
              autoClose: outcomeSpec.autoClose,
              closeInput: outcomeSpec.closeInput,
              ...(outcomeSpec.archiveWorkers !== undefined ? { archiveWorkers: outcomeSpec.archiveWorkers } : {}),
              ts: outcomeTs,
            },
          },
          spOpts,
        ).catch(() => {});
      }
    } catch (spErr) {
      const spOpts = await specialistLifecycleOpts(opts).catch(() => ({
        homeDir: home(opts),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
      }));
      await recordSpecialistSyncFailure(
        outcomeScope,
        {
          op: "scheduler-outcome",
          dedupeKey: `scheduler-outcome:${outcomeDispatchKey}:${step?.id ?? step?.agentId ?? "-"}`,
          specialistTeamId: resolvedSpTeamId,
          agentId: step?.agentId ?? null,
          error: spErr?.message ?? String(spErr),
          code: spErr?.code,
          payload: {
            workId,
            stepId: step?.id ?? null,
            agentId: step?.agentId ?? null,
            specialistTeamId: resolvedSpTeamId,
            dispatchKey: outcomeDispatchKey,
            outcome: result?.outcome ?? null,
            outcomeInput: outcomeSpec.outcomeInput,
            autoClose: outcomeSpec.autoClose,
            closeInput: outcomeSpec.closeInput,
            ...(outcomeSpec.archiveWorkers !== undefined ? { archiveWorkers: outcomeSpec.archiveWorkers } : {}),
            ts: outcomeTs,
          },
        },
        spOpts,
      ).catch(() => {});
    }
    if (receipt) {
      verifyUnitRefs(d, tip, projectRoot);
      return receipt;
    }
  }
}

async function tryCancelLateAgent(backend, agentId) {
  if (!agentId) return { cleared: true, reason: "no-agent-id" };
  const cancelFn = typeof backend?.cancelAgent === "function" ? backend.cancelAgent.bind(backend)
    : typeof backend?.stopAgent === "function" ? backend.stopAgent.bind(backend)
    : null;
  let cancelErr = null;
  if (cancelFn) {
    try {
      await cancelFn(agentId);
      return { cleared: true, reason: "cancelled" };
    } catch (err) {
      if (err?.status === 404 || err?.code === "NOT_FOUND" || err?.code === "AGENT_NOT_FOUND") {
        return { cleared: true, reason: "agent-gone" };
      }
      cancelErr = err;
    }
  }
  if (typeof backend?.listAgents === "function") {
    try {
      const agents = await backend.listAgents();
      if (Array.isArray(agents)) {
        const found = agents.find(a => a?.id === agentId);
        if (!found || !isLiveAgent(found)) {
          return { cleared: true, reason: "agent-confirmed-gone" };
        }
      }
    } catch {
      // Roster unreachable: keep cancel-pending until confirmed cancelled or gone.
    }
  }
  return { cleared: false, error: cancelErr?.message ?? (cancelFn ? "cancel-failed" : "no-cancel-method") };
}

/**
 * M1: retries cancellation of a cancel-pending wave spawnClaim outside the lock and clears the claim
 * only when the cancel succeeds or the late agent is confirmed gone.
 */
export async function retryPendingSpawnCancel(project, unitId, opts = {}) {
  const key = String(project ?? "").toLowerCase();
  const withMutex = opts.withWaveMutex ?? ((_k, fn) => fn());
  const stateBefore = readSchedulerState(opts);
  const wave = Object.hasOwn(stateBefore.waves ?? {}, key) ? stateBefore.waves[key] : null;
  const unit = wave?.units?.find(u => u.id === unitId) ?? null;
  const claim = unit?.spawnClaim;
  if (!claim?.cancelPending) return { attempted: false, cleared: true, lateAgentId: null, reason: "none" };
  const lateAgentId = claim.lateAgentId;
  const outcome = await tryCancelLateAgent(opts.backend, lateAgentId);
  await withMutex(key, () => mutateWave("wave-cancel-retry", project, opts, (state, _cfg, ts) => {
    const w = Object.hasOwn(state.waves ?? {}, key) ? state.waves[key] : null;
    const u = w?.units?.find(x => x.id === unitId) ?? null;
    if (!u || !u.spawnClaim?.cancelPending || u.spawnClaim.id !== claim.id || u.spawnClaim.lateAgentId !== lateAgentId) return;
    if (outcome.cleared) {
      u.lastClearedSpawnClaim = { ...u.spawnClaim, clearedAt: ts, reason: outcome.reason ?? "late-agent-cancelled" };
      u.spawnClaim = null;
      emit(state, "dispatch-settle-cancelled", ts, w.project ?? project, null);
    } else {
      u.spawnClaim.lastCancelError = outcome.error ?? "cancel-unconfirmed";
      u.spawnClaim.lastCancelAttemptAt = ts;
      u.spawnClaim.cancelAttempts = (u.spawnClaim.cancelAttempts ?? 0) + 1;
    }
  }));
  return { attempted: true, cleared: outcome.cleared, lateAgentId, reason: outcome.reason ?? null, error: outcome.error ?? null };
}
