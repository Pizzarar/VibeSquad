import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withFileLock, withFileLockSync } from "./file-lock.mjs";
import { canonicalRegistryText, spliceTeamRows } from "./json-splice.mjs";
import { loadRegistry, registryFault, registryIdCollisions, resolveLane, resolveTeam } from "./registry-resolve.mjs";
import { AUTONOMY_MODES } from "./studio-autonomy-policy.mjs";
import { isForbiddenRealHome, isForbiddenRepoTeams } from "./test-guard.mjs";
import { LEAD_AUTO_HANDOFF_DEFAULT, LEAD_FLAG_DEFAULT, LEAD_HARD_CAP_DEFAULT } from "./lead-thresholds.mjs";
import { clearConfigWarning, readJsonFileWithBom } from "./user-settings.mjs";
import { safeSegment } from "./brainstorm-paths.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEAM_ID = /^[A-Za-z0-9_-]+$/;
const MAX_TEAMS = 200;
const MAX_LANES = 500;
const MAX_PATHS = 64;
const MAX_PATH_LEN = 1024;
const MAX_FOLDERS = 64;
const MAX_FOLDER_NAME = 64;
let teamsTmpSeq = 0;

// ---- B11a: project folders + Active/Asleep (docs/lanes/boring-mode) ----
// A folder is `{ name, asleep }` at the top level of teams.json; a team joins one with `team.folder = <name>`. A team in an
// asleep folder gets no automated wakes (idle kicks, schedules, watch pings, tester-card delivery, token nudges, restart
// drain asks). Nothing is killed on sleep and owner-typed messages always go through.

const SLEEP_FOLDER = Object.freeze({ name: "Sleep", asleep: true });
export const DEFAULT_FOLDERS = Object.freeze([SLEEP_FOLDER]);

/** The folder list of a parsed teams.json (or `{ folders }`): its own when it has one, else a fresh copy of the default. */
export function foldersOf(data) {
  if (!Array.isArray(data?.folders)) return DEFAULT_FOLDERS.map((f) => ({ ...f }));
  const folders = data.folders.map(f => f?.name === SLEEP_FOLDER.name ? { ...SLEEP_FOLDER } : f);
  if (!folders.some(f => f?.name === SLEEP_FOLDER.name)) folders.push({ ...SLEEP_FOLDER });
  return folders;
}

const lc = (v) => String(v ?? "").trim().toLowerCase();

const uniq = ids => [...new Set(ids)];

// One Chat W2-2: a team may carry a project default `controller`; a lane's own `controller` overrides it. Effective
// controller = lane override, else team default, else "classic". New registry lanes (no field) inherit the default.
// Registries without a team field behave exactly as before (lane-only). A lane the registry does not list stays classic.
const CONTROLLERS = ["classic", "one-chat"];
export function effectiveLaneController(team, lane) {
  if (CONTROLLERS.includes(lane?.controller)) return lane.controller;
  return team?.controller === "one-chat" ? "one-chat" : "classic";
}

// W2-2 rebuild R1: every Squad/lane lookup here goes through server/registry-resolve.mjs (re-exported for callers).
export { registryIdCollisions };

// A controller owns one lane, even when the team shares a direction across lanes. `cfg` is a parsed registry or a
// Registry from loadRegistry. Fail closed: a faulted registry (case-colliding ids anywhere), a missing or an ambiguous
// Squad/lane all read classic.
export function laneControllerOf(teamId, laneId, cfg) {
  const reg = loadRegistry(cfg);
  if (reg.faulted) return "classic";
  const hit = resolveLane(reg, teamId, laneId);
  return hit.kind === "found" ? effectiveLaneController(hit.team, hit.lane) : "classic";
}

/** The team's project default controller ("classic" when unset, unknown, ambiguous, or the registry is faulted). */
export function projectControllerOf(teamId, cfg) {
  const reg = loadRegistry(cfg);
  if (reg.faulted) return "classic";
  const hit = resolveTeam(reg, teamId);
  return hit.kind === "found" && hit.team.controller === "one-chat" ? "one-chat" : "classic";
}

// Capture even a short pilot that starts and ends between two idle ticks.
const classicListeners = new Set();
export function onClassicRestored(fn) {
  classicListeners.add(fn);
  return () => classicListeners.delete(fn);
}

// Fires once per Squad/lane whose EFFECTIVE controller (lane override or team default), read through the same resolver
// as laneControllerOf, went one-chat -> classic in this write. Never for a one-chat flip, an unchanged lane, or a lane/team the write removed. A faulted
// `before` registry read classic everywhere (laneControllerOf), so it restores nothing.
function notifyClassicRestored(file, before, after) {
  if (!classicListeners.size || !Array.isArray(before) || !Array.isArray(after)) return;
  const was = loadRegistry(before);
  const now = loadRegistry(after);
  if (was.faulted) return;
  const fired = new Set();
  for (const team of before) {
    if (!Array.isArray(team?.lanes) || typeof team.id !== "string") continue;
    for (const lane of team.lanes) {
      if (typeof lane?.id !== "string") continue;
      const key = `${lc(team.id)}\u0000${lc(lane.id)}`;
      if (fired.has(key)) continue;
      fired.add(key);
      if (laneControllerOf(team.id, lane.id, was) !== "one-chat") continue;
      if (resolveLane(now, team.id, lane.id).kind !== "found" || laneControllerOf(team.id, lane.id, now) === "one-chat") continue;
      for (const fn of classicListeners) {
        try { fn(file, team.id, lane.id); }
        catch (err) { console.warn("[vibesquad] Classic resume listener failed", err); }
      }
    }
  }
}

/**
 * True when a team sits in an asleep folder. `teamOrId` is a team object or an id resolved (case-insensitive) in `cfg`.
 * No folder, an unknown folder or an unknown/ambiguous team: awake (false), so a typo never silences a Squad (grants on
 * a faulted registry are refused at the registryFault boundary instead).
 */
export function isTeamAsleep(teamOrId, cfg = {}) {
  let team = teamOrId;
  if (typeof teamOrId === "string") {
    const hit = resolveTeam(cfg, teamOrId);
    team = hit.kind === "found" ? hit.team : null;
  }
  const name = typeof team?.folder === "string" ? team.folder : "";
  if (!name) return false;
  const folder = foldersOf(cfg).find((f) => f?.name === name);
  return Boolean(folder?.asleep);
}

/** Share the B11a rule with new-agent admission, which also covers Classic roles. */
export function assertTeamCanStart(team, rootDir) {
  const cfg = readTeamsConfig(rootDir);
  if (!isTeamAsleep(team, cfg)) return;
  throw Object.assign(new Error(`TEAM_ASLEEP: ${team} is in a sleeping folder. Move the project out of Sleep or wake its custom folder to start work.`),
    { code: "TEAM_ASLEEP", status: 409, spawnRefused: true });
}

/** Lowercased ids of every asleep team in `cfg` (`{ teams, folders }`). */
export function asleepTeamIds(cfg = {}) {
  const out = new Set();
  for (const t of Array.isArray(cfg?.teams) ? cfg.teams : []) {
    if (t?.id && isTeamAsleep(t, cfg)) out.add(lc(t.id));
  }
  return out;
}

const teamsConfigCache = new Map();
/**
 * `{ teams, folders }` from the live registry, cached on the file's path + mtime + size + inode so per-tick callers (idle
 * kick, schedules, watch sets) see a wake on their next tick without re-parsing an unchanged file.
 */
export function readTeamsConfig(rootDir = REPO_ROOT) {
  const file = resolveTeamsFilePath(rootDir);
  let st = null;
  try {
    st = fs.statSync(file);
  } catch {}
  const key = st ? `${st.mtimeMs}:${st.size}:${st.ino}` : "missing";
  const hit = teamsConfigCache.get(file);
  if (hit && hit.key === key) return hit.cfg;
  const res = readJsonFileWithBom(file, { label: "teams.json", fallback: null, recordWarning: true });
  const data = res.data && typeof res.data === "object" ? res.data : {};
  const cfg = { teams: Array.isArray(data.teams) ? data.teams : [], folders: foldersOf(data) };
  teamsConfigCache.set(file, { key, cfg });
  return cfg;
}

/** Throws on a folders array the registry can't safely hold: `{ name, asleep }`, names trimmed, non-empty and unique. */
export function validateFoldersBody(folders) {
  if (!Array.isArray(folders)) throw new Error("folders must be an array");
  if (folders.filter(f => f?.name !== SLEEP_FOLDER.name).length > MAX_FOLDERS) throw new Error("too many folders");
  const seen = new Set();
  for (const f of folders) {
    if (!f || typeof f !== "object" || Array.isArray(f)) throw new Error("each folder must be an object");
    if (typeof f.name !== "string" || !f.name.trim() || f.name !== f.name.trim() || f.name.length > MAX_FOLDER_NAME) {
      throw new Error("bad folder name");
    }
    if (typeof f.asleep !== "boolean") throw new Error(`folder ${f.name}: asleep must be a boolean`);
    if (seen.has(f.name)) throw new Error(`duplicate folder ${f.name}`);
    seen.add(f.name);
  }
}

// The one teams registry lookup shared by the server, the CLI and the plugin's server modules.
// Order: VIBESQUAD_TEAMS_FILE > <VIBESQUAD_HOME or ~/.vibesquad>/teams.json > <repo>/teams.json > teams.example.json.
// VIBESQUAD_IGNORE_HOME_TEAMS skips the home file. Env is read per call so tests can point it at temp dirs.

export function vibesquadHome() {
  return path.resolve(process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"));
}

export function homeTeamsFilePath() {
  return path.join(vibesquadHome(), "teams.json");
}

export function resolveTeamsFilePath(rootDir = REPO_ROOT) {
  return resolveTeamsRegistry(rootDir).file;
}

export function resolveTeamsRegistry(rootDir = REPO_ROOT) {
  if (process.env.VIBESQUAD_TEAMS_FILE) {
    const p = path.resolve(process.env.VIBESQUAD_TEAMS_FILE);
    if (fs.existsSync(p)) return { file: p, example: false };
  }
  if (!process.env.VIBESQUAD_IGNORE_HOME_TEAMS && !isForbiddenRealHome(vibesquadHome())) {
    const homeTeams = homeTeamsFilePath();
    if (fs.existsSync(homeTeams)) return { file: homeTeams, example: false };
  }
  const local = path.join(rootDir, "teams.json");
  if (fs.existsSync(local) && !isForbiddenRepoTeams(local)) return { file: local, example: false };
  return { file: path.join(rootDir, "teams.example.json"), example: true };
}

/** Where a save goes: the file being read, except the bundled example is never overwritten. */
export function resolveTeamsWritePath(rootDir = REPO_ROOT) {
  if (process.env.VIBESQUAD_TEAMS_FILE) return path.resolve(process.env.VIBESQUAD_TEAMS_FILE);
  const read = resolveTeamsFilePath(rootDir);
  if (path.basename(read) !== "teams.example.json") return read;
  return process.env.VIBESQUAD_IGNORE_HOME_TEAMS ? path.join(rootDir, "teams.json") : homeTeamsFilePath();
}

/** Content hash of the registry file; a PUT that sends a stale one gets 409 instead of overwriting newer edits. */
export function teamsRevision(file) {
  try {
    return createHash("sha1").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return "none";
  }
}

export function releaseFreezeOf(team) {
  return team?.direction?.releaseFreeze ?? null;
}

/** Leave unset scheduling choices explicit. Reading a project never assigns policy. */
export function directionOf(team) {
  const direction = team?.direction;
  return {
    polishStopped: direction?.polishStopped === true,
    releaseFreeze: releaseFreezeOf(team),
    priority: direction?.priority ?? null,
    autonomy: direction?.autonomy ?? null,
    hold: direction?.hold ?? null,
  };
}

function validateDirection(direction) {
  function exactObject(value, keys, name) {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) {
      throw new Error(`${name} must be an object containing only ${keys.join(", ")}`);
    }
  }
  const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
  exactObject(direction, ["polishStopped", "releaseFreeze", "priority", "autonomy", "hold"], "direction");
  const { polishStopped, releaseFreeze: freeze, priority, autonomy, hold } = direction;
  if (priority !== undefined && !["push", "maintain", "park"].includes(priority)) {
    throw new Error("priority must be push, maintain or park");
  }
  if (autonomy !== undefined && !AUTONOMY_MODES.includes(autonomy)) {
    throw new Error("autonomy must be explore, build, health or leave");
  }
  if (hold != null) {
    exactObject(hold, ["at", "by"], "hold");
    if (!nonEmpty(hold.at) || !nonEmpty(hold.by)) throw new Error("hold.at and hold.by must be non-empty strings");
  }
  if (polishStopped !== undefined && typeof polishStopped !== "boolean") throw new Error("polishStopped must be boolean");
  if (freeze === undefined) return;
  exactObject(freeze, ["commit", "at", "release", "items"], "releaseFreeze");
  if (!nonEmpty(freeze.commit)) throw new Error("commit must be a non-empty string");
  if (freeze.release !== undefined && !nonEmpty(freeze.release)) throw new Error("release must be a non-empty string");
  if (freeze.items !== undefined && (!Array.isArray(freeze.items) || freeze.items.some(item => typeof item !== "string"))) {
    throw new Error("items must be an array of strings");
  }
  const { at } = freeze;
  // Date.parse alone accepts non-ISO input and rolls impossible dates into the next month.
  if (typeof at !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(at)
      || !Number.isFinite(Date.parse(at)) || new Date(at.slice(0, 10)).toISOString().slice(0, 10) !== at.slice(0, 10)) {
    throw new Error("releaseFreeze.at must be an ISO timestamp");
  }
}

const isValidTurnHandoff = (v) => Number.isInteger(v) && v >= 0;

export function validateLeadTurnHandoff(_value, _where = "") {
  // Retired (r5 M5): leftover saved leadTurnHandoff settings are ignored without error.
}

/** Throws on a teams array the registry can't safely hold (ids are slug-safe, paths are strings). */
export function validateTeamsBody(teams) {
  if (!Array.isArray(teams)) throw new Error("teams must be an array");
  if (teams.length > MAX_TEAMS) throw new Error("too many teams");
  const checkPaths = (obj, where) => {
    if (obj.paths !== undefined) {
      if (!Array.isArray(obj.paths) || obj.paths.length > MAX_PATHS) throw new Error(`${where}: paths must be an array of strings`);
      for (const p of obj.paths) if (typeof p !== "string" || p.length > MAX_PATH_LEN) throw new Error(`${where}: paths must be strings`);
    }
    if (obj.path != null && (typeof obj.path !== "string" || obj.path.length > MAX_PATH_LEN)) throw new Error(`${where}: path must be a string`);
  };
  for (const t of teams) {
    if (!t || typeof t !== "object" || Array.isArray(t)) throw new Error("each team must be an object");
    if (typeof t.id !== "string" || !TEAM_ID.test(t.id)) throw new Error("bad team id");
    if (t.controller !== undefined && !CONTROLLERS.includes(t.controller)) {
      throw new Error(`team ${t.id}: controller must be classic or one-chat`);
    }
    if (t.direction !== undefined) validateDirection(t.direction);
    checkPaths(t, `team ${t.id}`);
    if (t.folder !== undefined && (typeof t.folder !== "string" || !t.folder.trim() || t.folder !== t.folder.trim() || t.folder.length > MAX_FOLDER_NAME)) {
      throw new Error(`team ${t.id}: bad folder`);
    }
    if (t.studioEnabled !== undefined && typeof t.studioEnabled !== "boolean") {
      throw new Error(`team ${t.id}: bad studioEnabled`);
    }
    if (t.gameProject !== undefined && typeof t.gameProject !== "boolean") {
      throw new Error(`team ${t.id}: bad gameProject`);
    }
    validateLeadTurnHandoff(t.leadTurnHandoff, `team ${t.id}`);
    if (t.quickLanes !== undefined) {
      if (!t.quickLanes || typeof t.quickLanes !== "object" || Array.isArray(t.quickLanes)) {
        throw new Error(`team ${t.id}: bad quickLanes`);
      }
      for (const v of Object.values(t.quickLanes)) {
        if (v !== undefined && (typeof v !== "string" || !TEAM_ID.test(v))) {
          throw new Error(`team ${t.id}: bad quickLanes`);
        }
      }
    }
    if (t.lanes === undefined) continue;
    if (!Array.isArray(t.lanes) || t.lanes.length > MAX_LANES) throw new Error(`team ${t.id}: lanes must be an array`);
    for (const l of t.lanes) {
      if (!l || typeof l !== "object" || Array.isArray(l)) throw new Error(`team ${t.id}: each lane must be an object`);
      if (typeof l.id !== "string" || !TEAM_ID.test(l.id)) throw new Error(`team ${t.id}: bad lane id`);
      if (l.controller !== undefined && !CONTROLLERS.includes(l.controller)) {
        throw new Error(`lane ${l.id}: controller must be classic or one-chat`);
      }
      checkPaths(l, `lane ${l.id}`);
    }
  }
  // W2-2: `site` + `SITE` (or lanes `art` + `ART` in one Squad) would fault the whole registry (registry-resolve.mjs).
  // Refused on every write, so only a legacy or hand-edited file can be ambiguous; the error names the collision.
  const collisions = registryIdCollisions(teams);
  if (collisions.length) {
    throw Object.assign(new Error(`duplicate id (case-insensitive): ${collisions.join("; ")}`), { code: "AMBIGUOUS_ID" });
  }
  // Brainstorm uses these segments for shared logs. Compare case-insensitively for filesystems that fold case.
  const idsByLogKey = new Map();
  for (const { id } of teams) {
    const key = safeSegment(id).toLowerCase();
    const previous = idsByLogKey.get(key);
    if (previous !== undefined) {
      throw Object.assign(new Error(`team IDs ${previous} and ${id} share the sanitized log key ${key}`), { code: "AMBIGUOUS_ID" });
    }
    idsByLogKey.set(key, id);
  }
}

/**
 * Shared locked + atomic + revision-checked writer for teams.json. Returns `{ status: 200 | 409, file, prevTeams, body }`.
 * Sync (blocks while the lock is busy): `vs pin` and other one-shot callers. The server uses writeTeamsRegistryAsync.
 */
export function writeTeamsRegistry(parsed, rootDir = REPO_ROOT) {
  const { file, write } = teamsRegistryWrite(parsed, rootDir);
  return withFileLockSync(file, write);
}

/** writeTeamsRegistry for the server process: waits for the lock without blocking the event loop (idea-227). */
export async function writeTeamsRegistryAsync(parsed, rootDir = REPO_ROOT) {
  const { file, write } = teamsRegistryWrite(parsed, rootDir);
  return withFileLock(file, write);
}

/**
 * B11a: one direction or folder edit applied to the CURRENT registry inside the lock, so it never clobbers a concurrent write.
 * `op`: createFolder {name, asleep?} | renameFolder {name, newName} | deleteFolder {name} | setFolderAsleep {name, asleep}
 * | setTeamFolder {teamId, folder|null} | groupProjects {name, teamId, targetId} | setDirection {teamId, direction}
 * | setLaneController {teamId, laneId, controller: classic | one-chat | null} | setProjectController {teamId, controller}
 * | revertAllControllers {teamId}; optional `revision` is checked like a PUT.
 * Returns `{ status, file, prevTeams, body }` (400 bad op or malformed revision, 404 unknown folder/team, 409 duplicate
 * name, stale revision, or REGISTRY_AMBIGUOUS when the registry on disk has case-colliding ids).
 * setProjectController (One Chat W2-2): sets the team's default controller in ONE write; lane overrides still win. The
 * restore listener fires only for lanes whose EFFECTIVE controller becomes classic (a one-chat flip fires none).
 * body.changed = lanes whose effective controller moved, body.overrides = lanes pinned against the new default.
 * revertAllControllers (One Chat W2-1, W2-2): team default -> "classic" and every lane override cleared in ONE write, so
 * every lane is effectively classic; the listener fires once per lane that was effectively one-chat. body.reverted lists
 * those lane ids, body.cleared the lanes whose override was removed; nothing to change = no write.
 */
export async function patchTeamsRegistryAsync(op, rootDir = REPO_ROOT, fileOverride, { controllerRun } = {}) {
  if (!op || typeof op !== "object" || Array.isArray(op)) return { status: 400, body: { error: "body must be an object" } };
  const file = fileOverride ?? resolveTeamsWritePath(rootDir);
  return withFileLock(file, (lock) => {
    const { cur, readPath, currentRevision } = readCurrentRegistry(rootDir, fileOverride);
    // A present revision is a stale-write guard: it is a 40-hex content hash (or "none" for a missing file). Anything
    // else (null, empty, a number, a malformed string) is a 400, never "no guard". Only a well-formed revision that no
    // longer matches is stale (409).
    if (op.revision !== undefined && !isRevisionString(op.revision)) {
      return { status: 400, file: readPath, prevTeams: cur.teams, body: { error: "revision must be a teams.json revision string" } };
    }
    if (typeof op.revision === "string" && op.revision !== currentRevision) {
      return { status: 409, file: readPath, prevTeams: cur.teams, body: { error: "teams.json changed", ...cur, folders: foldersOf(cur), revision: currentRevision } };
    }
    const r = planTeamsPatch(op, cur);
    if (r.error) {
      return { status: r.status, file: readPath, prevTeams: cur.teams,
        body: { error: r.error, ...(r.code && { code: r.code }), ...(r.collisions && { collisions: r.collisions }) } };
    }
    // Idempotent controller ops: no write, no revision bump, no listener (a revert-all still clears a stored run id).
    if (r.noop) {
      const out = { status: 200, file: readPath, prevTeams: cur.teams, body: { ...r.noop, revision: currentRevision } };
      return controllerRun && op.op === "revertAllControllers" ? clearRun(controllerRun, r.noop.teamId).then(w => withWarning(out, w)) : out;
    }
    // Feature waves F2: a flip that makes a lane effectively one-chat mints the project's run id BEFORE the write (a
    // failed write only stales the old run); revert-all, or the last one-chat lane leaving, clears it after the write.
    const run = controllerRun ? controllerRunAction(op, cur.teams, r) : null;
    // Without a hook the callback stays synchronous (unchanged lock timing).
    if (run?.action === "mint") return Promise.resolve(controllerRun("mint", run.teamId)).then(runId => write(runId));
    return write();
    function write(runId) {
      // W2-2 R6 (I5): a PATCH keeps the exact bytes of every row it does not touch (server/json-splice.mjs contract).
      let raw;
      try { raw = path.resolve(readPath) === path.resolve(file) ? fs.readFileSync(readPath, "utf8") : undefined; } catch { raw = undefined; }
      const result = commitRegistry(lock, { rootDir, file, parsed: {}, cur, teams: r.teams, folders: r.folders, raw });
      if (r.extra) result.body = { ...result.body, ...r.extra };
      if (runId) result.body = { ...result.body, runId };
      if (run?.action === "clear" && result.status === 200) return clearRun(controllerRun, run.teamId).then(w => withWarning(result, w));
      return result;
    }
  });
}

// A failed clear leaves the lanes classic (CONTROLLER_CHANGED still refuses) and the next flip mints a fresh id. r1 (L2):
// the write already landed, so the PATCH stays 200 but says so: logged, and body.controllerRunWarning for the caller.
async function clearRun(controllerRun, teamId) {
  try { await controllerRun("clear", teamId); return null; } catch (e) {
    const warning = `controller run clear failed for ${teamId}: ${e?.message ?? e}`;
    console.warn(`[vibesquad] ${warning}`);
    return warning;
  }
}
const withWarning = (result, warning) => (warning ? { ...result, body: { ...result.body, controllerRunWarning: warning } } : result);

const CONTROLLER_OPS = new Set(["setLaneController", "setProjectController", "revertAllControllers"]);
/** F2, pure: `{ action: "mint" | "clear", teamId }` for a committed controller op, or null when the run id stays. */
export function controllerRunAction(op, prevTeams, planned) {
  if (!CONTROLLER_OPS.has(op?.op) || !planned?.teams) return null;
  if (op.op === "revertAllControllers") return { action: "clear", teamId: planned.extra.teamId };
  const oneChat = t => new Set((Array.isArray(t?.lanes) ? t.lanes : [])
    .filter(l => effectiveLaneController(t, l) === "one-chat").map(l => l.id));
  for (const next of planned.teams) {
    const before = oneChat((prevTeams ?? []).find(t => t?.id === next.id)), after = oneChat(next);
    if ([...after].some(id => !before.has(id))) return { action: "mint", teamId: next.id };
    if (before.size && !after.size) return { action: "clear", teamId: next.id };
  }
  return null;
}

/**
 * Pure: the outcome of one PATCH op on a parsed registry `cur` (`{ teams, folders, ... }`), WITHOUT the revision check
 * or the write. `{ teams, folders, extra? }` = the validated result to commit; `{ noop }` = nothing to write (body
 * fields); `{ status, error, code?, collisions? }` = refused. The registry is resolved ONCE here: a faulted registry
 * refuses every op with 409 REGISTRY_AMBIGUOUS before any other logic, and every Squad/lane lookup goes through it.
 */
export function planTeamsPatch(op, cur) {
  if (!op || typeof op !== "object" || Array.isArray(op)) return { status: 400, error: "body must be an object" };
  const reg = loadRegistry(cur);
  const fault = registryFault(reg);
  if (fault) return fault;
  const { teams } = reg;
  const findTeam = (teamId) => {
    if (typeof teamId !== "string" || !teamId) return { status: 400, error: "teamId is required" };
    const hit = resolveTeam(reg, teamId);
    return hit.kind === "found" ? { team: hit.team } : { status: 404, error: "unknown team" };
  };
  let r;
  if (op.op === "setLaneController") {
    // null clears this lane’s override so it follows the project default.
    if (op.controller === undefined) return { status: 400, error: "controller is required" };
    if (op.open !== undefined || op.close !== undefined) r = planLaneOpenClose(op, reg, cur);
    else {
      const hit = resolveLane(reg, op.teamId, op.laneId);
      if (hit.kind !== "found") return { status: 404, error: "unknown team or lane" };
      const { team, lane } = hit;
      const { controller: _previous, ...inheritedLane } = lane;
      const nextLane = op.controller === null ? inheritedLane : { ...lane, controller: op.controller };
      const lanes = team.lanes.map(l => l === lane ? nextLane : l);
      r = { teams: teams.map(t => t === team ? { ...t, lanes } : t), folders: foldersOf(cur) };
    }
  } else if (op.op === "setProjectController") {
    if (typeof op.teamId !== "string" || !op.teamId) return { status: 400, error: "teamId is required" };
    if (!CONTROLLERS.includes(op.controller)) return { status: 400, error: "controller must be classic or one-chat" };
    const found = findTeam(op.teamId);
    if (!found.team) return found;
    const { team } = found;
    const lanes = Array.isArray(team.lanes) ? team.lanes : [];
    const nextTeam = { ...team, controller: op.controller };
    // Lanes whose own override differs from the new default keep it (override beats default); listed so the caller sees them.
    const overrides = uniq(lanes.filter(l => CONTROLLERS.includes(l?.controller) && l.controller !== op.controller).map(l => l.id));
    if ((team.controller ?? "classic") === op.controller) {
      // Idempotent: same default means no write, no revision bump, no listener.
      return { noop: { ok: true, teamId: team.id, controller: op.controller, changed: [], overrides } };
    }
    const changed = uniq(lanes.filter(l => effectiveLaneController(nextTeam, l) !== effectiveLaneController(team, l)).map(l => l.id));
    r = { teams: teams.map(t => t === team ? nextTeam : t), folders: foldersOf(cur),
      extra: { teamId: team.id, controller: op.controller, changed, overrides } };
  } else if (op.op === "revertAllControllers") {
    const found = findTeam(op.teamId);
    if (!found.team) return found;
    const { team } = found;
    const lanes = Array.isArray(team.lanes) ? team.lanes : [];
    // W2-2: every lane ends effectively classic: team default -> "classic" and every lane override cleared, ONE write.
    // reverted = exactly the lanes whose effective controller goes one-chat -> classic; cleared = overrides removed.
    // Lane ids are unique per Squad (validation, R1), so each lane is listed once.
    const reverted = uniq(lanes.filter(l => effectiveLaneController(team, l) === "one-chat").map(l => l.id));
    const cleared = uniq(lanes.filter(l => l?.controller !== undefined).map(l => l.id));
    if (!cleared.length && (team.controller === undefined || team.controller === "classic")) {
      // Idempotent: nothing to revert means no write, so a repeat tap never bumps the revision or re-fires listeners.
      return { noop: { ok: true, teamId: team.id, reverted, cleared } };
    }
    const next = lanes.map(l => {
      if (l?.controller === undefined) return l;
      const { controller: _drop, ...rest } = l;
      return rest;
    });
    r = { teams: teams.map(t => t === team ? { ...t, controller: "classic", lanes: next } : t), folders: foldersOf(cur),
      extra: { teamId: team.id, reverted, cleared } };
  } else if (op.op === "setDirection") {
    if (op.direction === undefined) return { status: 400, error: "direction is required" };
    const hit = resolveTeam(reg, op.teamId);
    if (hit.kind !== "found") return { status: 404, error: "unknown team" };
    r = { teams: teams.map(t => t === hit.team ? { ...t, direction: op.direction } : t), folders: foldersOf(cur) };
  } else {
    r = applyFolderOp(op, teams, foldersOf(cur));
  }
  if (r.error || r.noop) return r;
  try {
    validateTeamsBody(r.teams);
    validateFoldersBody(r.folders);
  } catch (e) {
    return { status: e?.code === "AMBIGUOUS_ID" ? 409 : 400, error: String(e?.message ?? e) };
  }
  return r;
}

/**
 * idea-3408, pure: setLaneController with `open: true` (controller "one-chat") or `close: true` (controller = the
 * override to restore, null = inherit). Lanes are back-end plumbing the server opens and closes (feature waves), so open
 * adds the lane row when the Squad has none, or reopens a done/removed row (as `vs pin new` reopens); close marks a lane
 * the open created/reopened `state: "removed"` (as `vs pin remove`) and restores the prior override. Never touches the
 * team default. extra.lane = { created, reopened, prev } (what close needs to undo). A lane already effectively one-chat
 * opens as a noop (no write, no run-id mint) whose noop.lane carries `adopted: true`; a close on a missing lane is a noop.
 * Server-only: PATCH /api/teams refuses open/close (r1 L1).
 */
function planLaneOpenClose(op, reg, cur) {
  const open = op.open === true, close = op.close === true;
  if (open === close) return { status: 400, error: "exactly one of open or close must be true" };
  if (open && op.controller !== "one-chat") return { status: 400, error: "open needs controller one-chat" };
  if (close && op.controller !== null && !CONTROLLERS.includes(op.controller)) return { status: 400, error: "close needs controller classic, one-chat or null" };
  if (close && op.removed !== undefined && typeof op.removed !== "boolean") return { status: 400, error: "removed must be a boolean" };
  if (typeof op.laneId !== "string" || !TEAM_ID.test(op.laneId)) return { status: 400, error: "bad lane id" };
  const teamHit = resolveTeam(reg, op.teamId);
  if (teamHit.kind !== "found") return { status: 404, error: "unknown team" };
  const { team } = teamHit;
  const hit = resolveLane(reg, team.id, op.laneId);
  const lane = hit.kind === "found" ? hit.lane : null;
  const lanes = Array.isArray(team.lanes) ? team.lanes : [];
  const shut = l => l?.state === "done" || l?.state === "removed";
  let nextLane, extra;
  if (open) {
    const prev = CONTROLLERS.includes(lane?.controller) ? lane.controller : null;
    if (lane && !shut(lane) && effectiveLaneController(team, lane) === "one-chat") {
      // r1 M2: no write, but the caller still gets a close token (adopted): the wave retires the lane at its end.
      return { noop: { ok: true, teamId: team.id, laneId: lane.id, controller: "one-chat",
        lane: { created: false, reopened: false, prev, adopted: true } } };
    }
    if (lane) {
      const { doneAt: _d, removedAt: _r, state: _s, ...rest } = lane;
      nextLane = shut(lane) ? { ...rest, controller: "one-chat" } : { ...lane, controller: "one-chat" };
    } else nextLane = { id: op.laneId, controller: "one-chat" };
    extra = { teamId: team.id, laneId: nextLane.id, controller: "one-chat",
      lane: { created: !lane, reopened: Boolean(lane && shut(lane)), prev } };
  } else {
    if (!lane) return { noop: { ok: true, teamId: team.id, laneId: op.laneId, controller: op.controller, lane: null } };
    const { controller: _c, ...inherited } = lane;
    nextLane = op.controller === null ? inherited : { ...inherited, controller: op.controller };
    if (op.removed === true && !shut(lane)) nextLane = { ...nextLane, state: "removed", removedAt: op.at ?? new Date().toISOString() };
    extra = { teamId: team.id, laneId: lane.id, controller: op.controller, removed: op.removed === true };
  }
  const nextLanes = lane ? lanes.map(l => l === lane ? nextLane : l) : [...lanes, nextLane];
  return { teams: reg.teams.map(t => t === team ? { ...t, lanes: nextLanes } : t), folders: foldersOf(cur), extra };
}

const isRevisionString = v => typeof v === "string" && (/^[0-9a-f]{40}$/.test(v) || v === "none");

/** Pure: the `{ teams, folders }` after one PATCH op, or `{ status, error }`. Never mutates its inputs. */
export function applyFolderOp(op, teams, folders) {
  const name = typeof op.name === "string" ? op.name.trim() : "";
  const has = (n) => folders.some((f) => f.name === n);
  const bad = (status, error) => ({ status, error });
  // Called directly (not via planTeamsPatch) on an ambiguous id: refuse like the registry boundary, never guess a row.
  const ambiguous = (hit) => ({ ...registryFault(teams), error: `teamId ${op.teamId} matches several Squads by case (${hit.ids.join(", ")})` });
  if (name === SLEEP_FOLDER.name && ["renameFolder", "deleteFolder", "setFolderAsleep"].includes(op.op)) {
    return bad(400, "Sleep is permanent. Move projects out of Sleep to wake them.");
  }
  switch (op.op) {
    case "groupProjects": {
      if (!name) return bad(400, "name is required");
      if (has(name)) return bad(409, `folder ${name} already exists`);
      const first = resolveTeam(teams, op.teamId);
      const second = resolveTeam(teams, op.targetId);
      if (first.kind === "ambiguous" || second.kind === "ambiguous") return registryFault(teams);
      if (first.kind !== "found" || second.kind !== "found") return bad(404, "Both projects must exist");
      if (first.team === second.team) return bad(400, "Choose two different projects");
      return {
        teams: teams.map(t => t === first.team || t === second.team ? { ...t, folder: name } : t),
        folders: [...folders, { name, asleep: false }],
      };
    }
    case "createFolder": {
      if (!name) return bad(400, "name is required");
      if (op.asleep !== undefined && typeof op.asleep !== "boolean") return bad(400, "asleep must be a boolean");
      if (has(name)) return bad(409, `folder ${name} already exists`);
      return { teams, folders: [...folders, { name, asleep: op.asleep === true }] };
    }
    case "renameFolder": {
      const newName = typeof op.newName === "string" ? op.newName.trim() : "";
      if (!name || !newName) return bad(400, "name and newName are required");
      if (!has(name)) return bad(404, `no folder ${name}`);
      if (newName !== name && has(newName)) return bad(409, `folder ${newName} already exists`);
      return {
        teams: teams.map((t) => (t?.folder === name ? { ...t, folder: newName } : t)),
        folders: folders.map((f) => (f.name === name ? { ...f, name: newName } : f)),
      };
    }
    case "deleteFolder": {
      if (!name) return bad(400, "name is required");
      if (!has(name)) return bad(404, `no folder ${name}`);
      return {
        teams: teams.map((t) => (t?.folder === name ? withoutFolder(t) : t)),
        folders: folders.filter((f) => f.name !== name),
      };
    }
    case "setFolderAsleep": {
      if (!name) return bad(400, "name is required");
      if (typeof op.asleep !== "boolean") return bad(400, "asleep must be a boolean");
      if (!has(name)) return bad(404, `no folder ${name}`);
      return { teams, folders: folders.map((f) => (f.name === name ? { ...f, asleep: op.asleep } : f)) };
    }
    case "setTeamFolder": {
      const teamId = typeof op.teamId === "string" ? op.teamId : "";
      if (!teamId) return bad(400, "teamId is required");
      if (op.folder !== null && op.folder !== undefined && typeof op.folder !== "string") return bad(400, "folder must be a string or null");
      const folder = typeof op.folder === "string" ? op.folder.trim() : "";
      const hit = resolveTeam(teams, teamId);
      if (hit.kind === "ambiguous") return ambiguous(hit);
      if (hit.kind !== "found") return bad(404, `no team ${teamId}`);
      if (folder && !has(folder)) return bad(404, `no folder ${folder}`);
      return { teams: teams.map(t => (t === hit.team ? (folder ? { ...t, folder } : withoutFolder(t)) : t)), folders };
    }
    default:
      return bad(400, "unknown op");
  }
}

function withoutFolder(t) {
  const { folder: _folder, ...rest } = t;
  return rest;
}

function readCurrentRegistry(rootDir, readPath = resolveTeamsFilePath(rootDir)) {
  const curRes = readJsonFileWithBom(readPath, {
    label: "teams.json",
    fallback: {},
    recordWarning: true,
  });
  const { revision: _staleRevision, ...cur } = curRes.data ?? {};
  return { cur, readPath, currentRevision: teamsRevision(readPath) };
}

/** Validates the body (throws) and returns the locked write for <teams.json>.lock. */
function teamsRegistryWrite(parsed, rootDir) {
  const teams = Array.isArray(parsed) ? parsed : parsed?.teams;
  validateTeamsBody(teams);
  if (!Array.isArray(parsed)) validateLeadTurnHandoff(parsed?.leadTurnHandoff);
  const folders = !Array.isArray(parsed) && parsed?.folders !== undefined ? parsed.folders : undefined;
  if (folders !== undefined) validateFoldersBody(folders);
  const file = resolveTeamsWritePath(rootDir);
  return { file, write: (lock) => {
    const { cur, readPath, currentRevision } = readCurrentRegistry(rootDir);
    if (!Array.isArray(parsed) && typeof parsed.revision === "string" && parsed.revision !== currentRevision) {
      return { status: 409, file: readPath, prevTeams: cur.teams, body: { error: "teams.json changed", ...cur, folders: foldersOf(cur), revision: currentRevision } };
    }
    // F2 r1 (M1): controller changes go through PATCH (setLaneController / setProjectController / revertAllControllers),
    // the only path that mints or clears the project's controller-run id. A full-registry write that edits a controller
    // field would flip lanes without rotating the run, so it is refused against the same locked snapshot it replaces.
    const controllerEdits = putControllerEdits(cur.teams, teams);
    if (controllerEdits.length) {
      return { status: 409, file: readPath, prevTeams: cur.teams, body: { error: "controller changes must use PATCH /api/teams (setLaneController, setProjectController or revertAllControllers)",
        code: "CONTROLLER_VIA_PATCH", controllerEdits, ...cur, folders: foldersOf(cur), revision: currentRevision } };
    }
    // Determine which teams are new from the same locked snapshot the write replaces.
    const existingIds = new Set((Array.isArray(cur.teams) ? cur.teams : []).map((team) => team?.id));
    const seedPitches = new Map();
    const persistedTeams = [];
    for (const { seedPitch, ...team } of teams) {
      if (seedPitch !== undefined && !existingIds.has(team.id)) {
        if (typeof seedPitch !== "string" || seedPitch.length > 8_000) {
          return { status: 400, body: { error: "seedPitch must be a string of at most 8,000 characters" } };
        }
        const pitch = seedPitch.replace(/\r\n/g, "\n").replace(/(?![\n\t])\p{Cc}/gu, "").trim();
        if (pitch) seedPitches.set(team.id, pitch);
      }
      persistedTeams.push(team);
    }
    const result = commitRegistry(lock, { rootDir, file, parsed: Array.isArray(parsed) ? {} : parsed, cur, teams: persistedTeams, folders });
    return { ...result, seedPitches };
  } };
}

// F2 r1 (M1), pure: "<team>" / "<team>/<lane>" entries whose explicit `controller` field a full write changes. Absent,
// null and "classic"-on-a-new-row compare as unset; removed teams and lanes are not edits (nothing left to dispatch).
export function putControllerEdits(prevTeams, nextTeams) {
  const norm = v => (v === undefined || v === null ? null : v);
  const prevById = new Map((Array.isArray(prevTeams) ? prevTeams : []).map(t => [t?.id, t]));
  const edits = [];
  for (const team of Array.isArray(nextTeams) ? nextTeams : []) {
    const before = prevById.get(team?.id);
    const fresh = v => (norm(v) === "classic" ? null : norm(v));
    if (before ? norm(before.controller) !== norm(team.controller) : fresh(team?.controller) !== null) edits.push(String(team?.id));
    const prevLanes = new Map((Array.isArray(before?.lanes) ? before.lanes : []).map(l => [l?.id, l]));
    for (const lane of Array.isArray(team?.lanes) ? team.lanes : []) {
      const was = prevLanes.get(lane?.id);
      if (was ? norm(was.controller) !== norm(lane?.controller) : fresh(lane?.controller) !== null) edits.push(`${team.id}/${lane?.id}`);
    }
  }
  return edits;
}

/** Writes `cur` + the new teams (+ folders when given; else the file's own are kept) atomically under the held lock. */
function commitRegistry(lock, { rootDir, file, parsed, cur, teams, folders, raw }) {
  const curById = new Map((Array.isArray(cur.teams) ? cur.teams : []).map(t => [t?.id, t]));
  const firstTeam = teams[0] ?? null;
  const leadFlagTokens =
    typeof parsed.leadFlagTokens === "number"
      ? parsed.leadFlagTokens
      : typeof firstTeam?.leadFlagTokens === "number"
        ? firstTeam.leadFlagTokens
        : cur.leadFlagTokens ?? cur.leadHandoffTokens ?? LEAD_FLAG_DEFAULT;
  const leadAutoHandoffTokens =
    typeof parsed.leadAutoHandoffTokens === "number"
      ? parsed.leadAutoHandoffTokens
      : typeof firstTeam?.leadAutoHandoffTokens === "number"
        ? firstTeam.leadAutoHandoffTokens
        : cur.leadAutoHandoffTokens ?? LEAD_AUTO_HANDOFF_DEFAULT;
  const leadHardCapTokens =
    typeof parsed.leadHardCapTokens === "number"
      ? parsed.leadHardCapTokens
      : typeof firstTeam?.leadHardCapTokens === "number"
        ? firstTeam.leadHardCapTokens
        : cur.leadHardCapTokens ?? LEAD_HARD_CAP_DEFAULT;
  const { leadTurnHandoff: _curTurnHandoff, ...curWithoutTurnHandoff } = cur;
  // Rotation is retired, but settings clients may omit this field. Keep valid
  // saved values (including zero) unless explicitly cleared with null.
  const turnHandoff = parsed.leadTurnHandoff === undefined ? _curTurnHandoff : parsed.leadTurnHandoff;
  const next = {
    ...curWithoutTurnHandoff,
    ...(isValidTurnHandoff(turnHandoff) ? { leadTurnHandoff: turnHandoff } : {}),
    leadHandoffTokens: leadFlagTokens,
    leadFlagTokens,
    leadAutoHandoffTokens,
    leadHardCapTokens,
    ...(typeof parsed.brainstormRestartTokens === "number" ? { brainstormRestartTokens: parsed.brainstormRestartTokens } : {}),
    teams: teams.map(team => {
      const prevTeam = curById.get(team.id);
      let nextTeam = team;
      if (team.leadTurnHandoff === null) {
        const { leadTurnHandoff: _drop, ...rest } = team;
        nextTeam = rest;
      } else if (team.leadTurnHandoff === undefined && isValidTurnHandoff(prevTeam?.leadTurnHandoff)) {
        nextTeam = { ...team, leadTurnHandoff: prevTeam.leadTurnHandoff };
      }
      const freeze = nextTeam.direction?.releaseFreeze;
      if (freeze?.release === undefined) return nextTeam;
      // Normalize only a direction this write supplies: a PATCH that leaves a team's direction object untouched (other
      // Squads, or a controller op on this one) keeps its bytes as they are (One Chat W2-1 review).
      if (prevTeam?.direction === nextTeam.direction) return nextTeam;
      return { ...nextTeam, direction: { ...nextTeam.direction, releaseFreeze: { ...freeze, release: freeze.release.trim() } } };
    }),
    ...(folders !== undefined ? { folders } : {}),
  };
  writeRegistryAtomic(lock, file, next, raw === undefined ? undefined : spliceTeamRows(raw, Array.isArray(cur.teams) ? cur.teams : [], next));
  notifyClassicRestored(file, cur.teams, next.teams);
  return {
    status: 200,
    file,
    prevTeams: cur.teams,
    body: {
      ok: true,
      revision: teamsRevision(resolveTeamsFilePath(rootDir)),
      teams: next.teams,
      leadFlagTokens: next.leadFlagTokens,
      leadAutoHandoffTokens: next.leadAutoHandoffTokens,
      leadHardCapTokens: next.leadHardCapTokens,
      ...(next.leadTurnHandoff !== undefined ? { leadTurnHandoff: next.leadTurnHandoff } : {}),
      folders: foldersOf(next),
    },
  };
}

function writeRegistryAtomic(lock, file, next, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Unique per write, so two PUTs in this process never share a temp file.
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${++teamsTmpSeq}`;
  try {
    // PUT: canonical whole file. PATCH passes `text` (json-splice) so untouched rows keep their bytes.
    fs.writeFileSync(tmp, text ?? canonicalRegistryText(next), "utf8");
    // idea-234 (L4 parity with file-lock updateJsonFile): a holder reaped as stale must not rename its stale view over
    // the newer writer's teams.json. Checked last, right before the rename; the catch below drops the temp file.
    lock.assertOwned();
    fs.renameSync(tmp, file);
    // Drop the read cache now: an in-process write must never depend on the stat key (NTFS may reuse an ino) changing.
    teamsConfigCache.delete(file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  clearConfigWarning(file);
}

// Keep the registry lock through the synchronous settings edit. Only seed a missing
// autonomy, without normalizing any other registry field or replacing a newer hold.
export function withKeepBuildingTeam(rootDir, teamId, enabled, prepareExemption) {
  const file = resolveTeamsWritePath(rootDir);
  return withFileLock(file, lock => {
    const result = readJsonFileWithBom(resolveTeamsFilePath(rootDir), { rewriteBom: false });
    if (!result.ok || !Array.isArray(result.data?.teams)) throw new Error("Unreadable teams registry");
    const registry = result.data;
    const fault = registryFault(registry);
    if (fault) return { status: 409, body: { error: fault.error, code: fault.code, collisions: fault.collisions } };
    const hit = resolveTeam(registry, teamId);
    if (hit.kind !== "found") return { status: 404, body: { error: "Unknown Squad" } };
    // Keep-building takes the exact id the UI sent (a case variant is a stale or hand-typed id).
    if (hit.team.id !== teamId) return { status: 409, body: { error: "Check the Squad id" } };
    const team = hit.team;
    const saveExemption = prepareExemption();
    const seed = enabled && team.direction?.autonomy == null;
    if (seed) {
      if (team.direction != null && (typeof team.direction !== "object" || Array.isArray(team.direction))) {
        throw new Error("Invalid direction");
      }
      const direction = { ...team.direction, autonomy: "build" };
      validateDirection(direction);
      const teams = registry.teams.map(t => t === team ? { ...team, direction } : t);
      writeRegistryAtomic(lock, file, { ...registry, teams });
    }
    try {
      lock.assertOwned();
      saveExemption?.();
      return { status: 200, body: { enabled }, changed: !!saveExemption };
    } catch (error) {
      if (seed) writeRegistryAtomic(lock, file, registry);
      throw error;
    }
  });
}
