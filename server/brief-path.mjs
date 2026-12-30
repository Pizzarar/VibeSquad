import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findLaneInRegistry, resolveWorktreeRootPath } from "./identity.mjs";
import { resolveTeamsFilePath } from "./teams-file.mjs";
import { readJsonFileWithBom } from "./user-settings.mjs";

// The one place that decides which folder holds docs/brainstorm/<lane>.md. Shared by the server and the Paseo plugin.

function loadTeams(rootDir) {
  const res = readJsonFileWithBom(resolveTeamsFilePath(rootDir), { label: "teams.json", fallback: { teams: [] }, recordWarning: true });
  return (res.data ?? { teams: [] }).teams ?? [];
}

const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Folder a never-spawned Team should start in. Registry paths are usually folder names ("MyGame")
 * matched against agent cwds, so try each as an absolute path, then as a sibling of this repo's main checkout,
 * then under ~/projects. Lane paths win over team paths. Returns null when nothing exists on disk.
 */
export function laneWorkingDir(teamId, laneId, rootDir, teams = loadTeams(rootDir), { projectRoot = rootDir, warn = true } = {}) {
  // Lane ids, aliases and names all resolve; the named team's lanes win a tie.
  const hit = (teamId && findLaneInRegistry(laneId, teams.filter((t) => t.id === teamId))) || findLaneInRegistry(laneId, teams);
  const team = hit?.team || teams.find((t) => t.id === teamId);
  if (!team) return null;
  const lane = hit?.lane;
  const candidates = [...(lane?.paths ?? []), ...(lane?.path ? [lane.path] : []), ...(team.paths ?? [])]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean);
  for (const p of candidates) {
    const full = resolveProjectPath(p, projectRoot, { warn });
    if (full) return full;
  }
  return null;
}

/** laneWorkingDir for one named project: a lane id another project also uses can never lead to that project's folder. */
export function projectWorkingDir(teamId, laneId, rootDir, teams = loadTeams(rootDir)) {
  const team = teams.find((t) => t.id.toLowerCase() === String(teamId).toLowerCase());
  return team ? laneWorkingDir(team.id, laneId, rootDir, [team]) : null;
}

/**
 * idea-343: the folder new projects are cloned into: the parent of this repo's main checkout (e.g. C:\Users\you\projects)
 * when rootDir is a git checkout, else ~/projects (the installed app's rootDir is %LOCALAPPDATA%\VibeSquad\runtime, whose
 * parent is no projects folder). Always one of projectBases, so the clone resolves like any registered project path.
 */
export function primaryProjectsDir(rootDir) {
  const mainRoot = rootDir ? resolveWorktreeRootPath(rootDir) || rootDir : null;
  if (mainRoot && existsSync(join(mainRoot, ".git"))) {
    const parent = dirname(resolve(mainRoot));
    if (isDir(parent)) return parent;
  }
  return join(homedir(), "projects");
}

const projectBases = (rootDir) => {
  const mainRoot = resolveWorktreeRootPath(rootDir) || rootDir;
  return [...new Set([dirname(resolve(mainRoot)), dirname(resolve(rootDir)), join(homedir(), "projects")])];
};

/**
 * One registry path ("MyGame" or an absolute path) as an existing folder inside the project roots, or null.
 * UNC / device paths are refused before any fs call (a stat would reach out over SMB).
 */
export function resolveProjectPath(p, rootDir, { warn = false } = {}) {
  const raw = String(p ?? "").trim();
  if (!raw || /^[\\/]{2}/.test(raw)) return null;
  const bases = projectBases(rootDir);
  const tries = isAbsolute(raw) ? [resolve(raw)] : bases.map((base) => resolve(base, raw));
  for (const full of tries) {
    if (!insideProjectRoots(full, bases)) {
      if (warn && isDir(full)) console.warn(`[vibesquad] ignoring lane path outside the project folders: ${full}`);
      continue;
    }
    if (isDir(full)) return full;
  }
  return null;
}

// A lane folder must be a project under one of the sibling roots (the main checkout counts), never a root itself or above it.
function insideProjectRoots(full, bases) {
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  return bases.some((base) => {
    const rel = relative(norm(resolve(base)), norm(full));
    return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  });
}


const BRIEF_REF_MAX = 500;
const BRIEF_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BRIEF_EXT_RE = /\.(?:md|txt|json)$/i;

/**
 * Shared brief ref validator (wave-loop + studio-scheduler dispatchUnit): relative POSIX repo path under `docs/`
 * ending in .md/.txt/.json. Rejects ~, dotfiles/.env, traversal, URLs/schemes, spaces/newlines, and other paths.
 */
export function briefRefOk(brief) {
  if (typeof brief !== "string" || /[\r\n\0]/.test(brief)) return false;
  const b = brief.trim();
  if (!b || b.length > BRIEF_REF_MAX || !b.startsWith("docs/")) return false;
  const parts = b.split("/");
  return parts.length >= 2 && parts.every(p => BRIEF_SEGMENT_RE.test(p) && !p.includes("..")) && BRIEF_EXT_RE.test(b);
}


/**
 * Folder holding `docs/brainstorm/<lane>.md`: the lane's project working dir, because the installed app's
 * rootDir is its own runtime folder. Falls back to rootDir only when no project dir resolves (dev).
 */
export function briefRootFor(teamId, laneId, rootDir, teams) {
  return laneWorkingDir(teamId, laneId, rootDir, teams) || rootDir;
}
