import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { briefRootFor, laneWorkingDir } from "./brief-path.mjs";
import { writeFileAtomic } from "./brief-write.mjs";
import { updateJsonFileSync, withFileLockSync } from "./file-lock.mjs";
import { runtimeDir } from "./runtime-dir.mjs";
import { readJsonFileWithBom } from "./user-settings.mjs";

// Durable per-lane source of truth (docs/lanes/<lane>/SPEC.md + TASKS.json) that survives
// restarts and provider switches, replacing fragile chat-history handoffs. Shared by the
// server (renders the artifact block into prompts) and the CLI (vs spec / vs task / vs cap).

const UNIT_STATUSES = new Set(["todo", "running", "done", "blocked"]);

function safeLaneId(laneId) {
  return String(laneId || "vibesquad").trim().replace(/[^A-Za-z0-9_-]+/g, "-") || "vibesquad";
}

// `baseDir` (idea-932): an explicit checkout/worktree to hold the artifacts instead of the lane's registry project dir.
function artifactDir(teamId, laneId, rootDir, baseDir) {
  const safeLane = safeLaneId(laneId);
  return join(baseDir || briefRootFor(teamId, safeLane, rootDir), "docs", "lanes", safeLane);
}

function gitPaths(dir) {
  if (!dir) return null;
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return null;
  const [gitDir, commonDir, top] = result.stdout.trimEnd().split(/\r?\n/);
  if (!gitDir || !commonDir || !top) return null;
  try {
    return { gitDir: realpathSync.native(gitDir), commonDir: realpathSync.native(commonDir), top: realpathSync.native(top) };
  } catch {
    return null;
  }
}

function linkedCheckout(candidate, project) {
  return candidate && project && candidate.commonDir === project.commonDir &&
    candidate.gitDir !== candidate.commonDir && candidate.gitDir.replace(/\\/g, "/").includes("/worktrees/");
}

function artifactProject(teamId, laneId, rootDir, checkout) {
  const registered = laneWorkingDir(teamId, laneId, rootDir, undefined, { warn: !checkout });
  if (registered) return { dir: registered, git: gitPaths(registered), fromCheckout: false };
  if (!checkout) return null;

  // An installed runtime may live outside the projects directory. Resolve the same
  // registry relative to the caller's checkout, and require it to name that repo.
  const nearby = laneWorkingDir(teamId, laneId, rootDir, undefined, { projectRoot: checkout.top });
  const git = gitPaths(nearby);
  return git?.commonDir === checkout.commonDir ? { dir: nearby, git, fromCheckout: true } : null;
}

// Prefer the caller's linked worktree of the registered project (idea-932 / idea-1056).
export function laneArtifactWorktree(teamId, laneId, rootDir, cwd) {
  const here = gitPaths(cwd);
  if (!here) return undefined;
  const project = artifactProject(teamId, laneId, rootDir, here);
  if (linkedCheckout(here, project ? project.git : gitPaths(rootDir))) return here.top;
  return project?.fromCheckout ? project.dir : undefined;
}

function realPathWithMissingParents(target) {
  try {
    return realpathSync.native(target);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    const parent = dirname(target);
    if (parent === target) throw err;
    return join(realPathWithMissingParents(parent), basename(target));
  }
}

function inside(base, target) {
  const rel = relative(base, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function artifactWriteDir(teamId, laneId, rootDir = resolve(import.meta.dirname, ".."), baseDir) {
  const candidate = gitPaths(baseDir);
  const project = artifactProject(teamId, laneId, rootDir, candidate);
  if (!project?.git) {
    throw new Error(`Cannot resolve a Git checkout for lane "${laneId}" in team "${teamId}". Configure an existing lane or team project path in teams.json, or pass --team <id> when the lane slug exists in more than one Squad.`);
  }

  const worktree = linkedCheckout(candidate, project.git) ? candidate.top : null;
  const dir = join(worktree || project.dir, "docs", "lanes", safeLaneId(laneId));
  const realDir = realPathWithMissingParents(dir);
  const runtimes = [runtimeDir(), join(homedir(), ".vibesquad", "runtime")];
  const inRuntime = runtimes.some((root) => inside(realPathWithMissingParents(resolve(root)), realDir));
  if (inRuntime || !inside(worktree || project.git.top, realDir)) {
    throw new Error(`Cannot write artifacts for lane "${laneId}" at "${dir}". Choose a project checkout outside the VibeSquad runtime.`);
  }
  return dir;
}

/**
 * Folder holding a lane's durable SPEC.md + TASKS.json artifacts. Safe-slugs the lane id and
 * resolves the lane's project dir (or rootDir in dev, when no project dir resolves).
 */
export function laneArtifactDir(teamId, laneId, rootDir, baseDir) {
  return artifactDir(teamId, laneId, rootDir, baseDir);
}

/** Reads docs/lanes/<lane>/SPEC.md. Never throws: a missing or unreadable file yields exists: false. */
export function readLaneSpec(teamId, laneId, rootDir, baseDir) {
  const safeLane = safeLaneId(laneId);
  const fullPath = join(artifactDir(teamId, laneId, rootDir, baseDir), "SPEC.md");
  const exists = existsSync(fullPath);
  let content = "";
  if (exists) {
    try {
      content = readFileSync(fullPath, "utf8");
    } catch {
      content = "";
    }
  }
  return { laneId: safeLane, path: `docs/lanes/${safeLane}/SPEC.md`, fullPath, exists, content };
}

/** Writes docs/lanes/<lane>/SPEC.md (UTF-8, no BOM), creating the folder as needed. */
export function writeLaneSpec(teamId, laneId, content, rootDir, baseDir) {
  const safeLane = safeLaneId(laneId);
  const dir = artifactWriteDir(teamId, laneId, rootDir, baseDir);
  mkdirSync(dir, { recursive: true });
  const fullPath = join(dir, "SPEC.md");
  const text = String(content ?? "");
  withFileLockSync(fullPath, () => writeFileAtomic(fullPath, text));
  return { laneId: safeLane, path: `docs/lanes/${safeLane}/SPEC.md`, fullPath, bytes: Buffer.byteLength(text, "utf8") };
}

/**
 * Reads docs/lanes/<lane>/TASKS.json. A missing or malformed file yields an empty units list
 * rather than throwing, so callers can treat it as a fresh board.
 */
export function readLaneTasks(teamId, laneId, rootDir, baseDir) {
  const safeLane = safeLaneId(laneId);
  const fullPath = join(artifactDir(teamId, laneId, rootDir, baseDir), "TASKS.json");
  const exists = existsSync(fullPath);
  let units = [];
  let updatedAt = "";
  let unreadable = false;
  if (exists) {
    const res = readJsonFileWithBom(fullPath, { label: "TASKS.json", fallback: null, rewriteBom: false });
    if (res.ok && res.data && typeof res.data === "object" && Array.isArray(res.data.units)) {
      units = res.data.units;
      updatedAt = typeof res.data.updatedAt === "string" ? res.data.updatedAt : "";
    } else {
      unreadable = true;
    }
  }
  return { laneId: safeLane, path: `docs/lanes/${safeLane}/TASKS.json`, fullPath, exists, units, updatedAt, unreadable };
}

/** Merges or appends one unit, writes TASKS.json (2-space indent), and returns the unit + full list. `create`: refuse an id that exists. */
export function upsertLaneTask(teamId, laneId, unitPatch, rootDir, baseDir, { create = false } = {}) {
  const safeLane = safeLaneId(laneId);
  const id = String(unitPatch?.id ?? "").trim();
  if (!id) throw new Error("task set needs a unit id");
  if (id.startsWith("@")) {
    throw new Error(`unit id "${id}" cannot start with "@" (pass a lane with --lane <lane> or vs task @<lane> set <unit-id>)`);
  }

  const dir = artifactWriteDir(teamId, laneId, rootDir, baseDir);
  mkdirSync(dir, { recursive: true });
  const fullPath = join(dir, "TASKS.json");

  let merged;
  let units;
  // Lock the read-modify-write across CLI processes. A corrupt file throws.
  updateJsonFileSync(
    fullPath,
    (data) => {
      units = Array.isArray(data?.units) ? data.units.slice() : [];
      const idx = units.findIndex((u) => String(u?.id) === id);
      const existing = idx >= 0 ? units[idx] : null;
      if (create && existing) throw new Error(`unit "${id}" already exists; change it with vs task set ${id}`);

      const has = (key) => unitPatch && Object.prototype.hasOwnProperty.call(unitPatch, key) && unitPatch[key] !== undefined;
      const val = (key, fallback) => (has(key) ? unitPatch[key] : fallback);

      merged = { id };
      if (has("title") && String(unitPatch.title)) merged.title = String(unitPatch.title);
      else if (existing?.title) merged.title = existing.title;
      merged.goal = String(val("goal", existing?.goal ?? "") ?? "");
      merged.files = Array.isArray(val("files", existing?.files ?? [])) ? val("files", existing?.files ?? []).map(String) : [];
      merged.doneCheck = String(val("doneCheck", existing?.doneCheck ?? "") ?? "");
      const status = String(val("status", existing?.status ?? "todo"));
      merged.status = UNIT_STATUSES.has(status) ? status : "todo";
      if (has("dependsOn")) merged.dependsOn = Array.isArray(unitPatch.dependsOn) ? unitPatch.dependsOn.map(String) : [];
      else if (existing?.dependsOn !== undefined) merged.dependsOn = existing.dependsOn;
      for (const opt of ["feature", "branch", "worktreePath", "commit", "agentId"]) {
        const v = val(opt, existing?.[opt]);
        const text = opt === "feature" && v !== undefined ? String(v ?? "").trim() : v; // "" clears it
        if (text !== undefined && text !== "") merged[opt] = String(text);
      }
      // --reason, blockedReason, blocker, needsOwner: kept only while status is "blocked"; leaving blocked clears them.
      if (merged.status === "blocked") {
        const r = val("reason", existing?.reason);
        const text = r !== undefined ? String(r ?? "").trim() : "";
        if (text) merged.reason = text;
        for (const bf of ["blockedReason", "blocker"]) {
          const bv = val(bf, existing?.[bf]);
          const btext = bv !== undefined ? String(bv ?? "").trim() : "";
          if (btext) merged[bf] = btext;
        }
        const no = val("needsOwner", existing?.needsOwner);
        if (no === true) merged.needsOwner = true;
      }

      if (idx >= 0) units[idx] = merged;
      else units.push(merged);

      return { laneId: safeLane, updatedAt: new Date().toISOString(), units };
    },
    { fallback: {} },
  );

  return { unit: merged, units, fullPath };
}

/**
 * Compact, deterministic lane-artifact block for prompts. Returns "" when neither SPEC.md nor
 * TASKS.json exists yet (so it never injects an empty section).
 */
export function renderLaneArtifactBlock(teamId, laneId, rootDir) {
  const safeLane = safeLaneId(laneId);
  const spec = readLaneSpec(teamId, laneId, rootDir);
  const tasks = readLaneTasks(teamId, laneId, rootDir);
  if (!spec.exists && !tasks.exists) return "";

  const lines = [];
  lines.push(`<!-- vibesquad:lane-artifact:begin lane=${safeLane} -->`);
  lines.push(`Lane Artifact (\`docs/lanes/${safeLane}/\` — durable source of truth across restarts & provider switches):`);
  lines.push(`[SPEC.md]`);
  lines.push(spec.exists ? spec.content : "(none)");
  lines.push(`[TASKS.json]`);
  const open = tasks.units.filter((u) => String(u?.status ?? "").trim().toLowerCase() !== "done");
  const doneCount = tasks.units.length - open.length;
  if (tasks.unreadable) {
    lines.push(`TASKS.json unreadable (see docs/lanes/${safeLane}/TASKS.json)`);
  } else if (!open.length) {
    lines.push("(none)");
  } else {
    for (const u of open) {
      const files = Array.isArray(u.files) ? u.files.map(String).join(", ") : "";
      lines.push(`- ${u.id} [${u.status}] goal="${u.goal ?? ""}" files=[${files}] doneCheck="${u.doneCheck ?? ""}"${u.feature ? ` feature="${u.feature}"` : ""}`);
    }
  }
  if (doneCount > 0) lines.push(`${doneCount} done units (full list: docs/lanes/${safeLane}/TASKS.json)`);
  lines.push(`<!-- vibesquad:lane-artifact:end -->`);
  return lines.join("\n");
}
