import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureMainNodeModules, installedLockMatches } from "./deps-sync.mjs";
import { withFileLock, withFileLockSync } from "./file-lock.mjs";
import { linkNodeModules, runtimeDir as runtimeDirOf } from "./runtime-dir.mjs";
import { checkDrainGuard, coversRunner, coversServer, DRAIN_OVERRIDE_FLAG, drainOverrideRequested, listRestartRecords } from "./restart-coord.mjs";
import { detachDependencyLinks, lockUnusedWorktree } from "./team-worktrees.mjs";
import { RUNNER_ENTRY, runnerImportClosure, runnerRestartNeeded } from "./runner-closure.mjs";

import { BUILTIN_SKILLS_PATH } from "./vs-skills.mjs";
import { captureBootBuildStamp, getBootBuildStamp, gitCommonDirOf } from "./stale-runtime.mjs";

export { RUNNER_ENTRY, runnerImportClosure, runnerRestartNeeded };
// Calm Restarts S3 (RC1/RC4): advertised to runRestartSync so it can refuse legacy target publishers
// that cannot honor expectedBase or run under an already-held sync.lock.
export const SUPPORTS_EXPECTED_BASE = true;
export const SUPPORTS_LOCK_HANDOFF = true;

const rootDir = resolve(import.meta.dirname, "..");

/** Tracked files the build itself rewrites (`npm run build` runs generate-licenses first): never "dirty" for the guard. */
const GENERATED = new Set(["public/THIRD-PARTY-LICENSES.txt"]);
/**
 * idea-401: tracked edits the guard ignores. docs/ and artifacts/ are excluded from the runtime copy except for docs/skills/, and are never
 * built (isUiInput), so lane docs other agents leave uncommitted on master no longer make every sync need --force.
 * Untracked files are ignored too (statusPaths "no"): since idea-404 the copy reads only git-tracked files at the synced
 * commit, so they can't reach the runtime. Anything else dirty (server/, cli/, src/, package.json) refuses.
 */
const DIRT_IGNORED_DIRS = ["docs/", "artifacts/"];
export const guardIgnoresDirt = (p) => GENERATED.has(p) || DIRT_IGNORED_DIRS.some((d) => p.startsWith(d));
const guardDirt = (repoRoot, git) => statusPaths(repoRoot, git, "no").filter((p) => !guardIgnoresDirt(p));

/** Paths changed vs HEAD (staged or not, renames as delete+add), plus untracked non-ignored files when asked. */
function statusPaths(repoRoot, git, untracked) {
  const split = (out) => out.split("\0").map((p) => p.trim()).filter(Boolean);
  const paths = split(git(repoRoot, "diff", "--name-only", "--no-renames", "-z", "HEAD"));
  if (untracked === "all") paths.push(...split(git(repoRoot, "ls-files", "-z", "--others", "--exclude-standard")));
  return paths;
}

// Only the main checkout, on master and clean, may overwrite the live runtime. A linked worktree or a
// unit branch would copy unmerged code into it (11-06 crash). --force / VIBESQUAD_SYNC_FORCE=1 overrides.
export function syncSkipReason(repoRoot = rootDir, { force = false, git = defaultGit } = {}) {
  if (force) return null;
  try {
    const abs = (p) => resolve(repoRoot, p);
    const gitDir = abs(git(repoRoot, "rev-parse", "--git-dir"));
    const common = abs(git(repoRoot, "rev-parse", "--git-common-dir"));
    if (gitDir.toLowerCase() !== common.toLowerCase()) return "linked worktree, not the main checkout";
    const branch = git(repoRoot, "rev-parse", "--abbrev-ref", "HEAD");
    if (branch !== "master") return `on branch ${branch}, not master`;
    const dirt = guardDirt(repoRoot, git);
    if (dirt.length) return `working tree not clean (${dirt[0]}${dirt.length > 1 ? ` +${dirt.length - 1} more` : ""})`;
  } catch (err) {
    return `cannot verify git state (${String(err?.message ?? err).split("\n")[0]})`;
  }
  return null;
}

function defaultGit(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] }).trim();
}

const runtimeDirFor = (env) => runtimeDirOf(env);
const vsHomeFor = (env) => env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const short = (sha) => String(sha ?? "").slice(0, 7);
const firstLine = (err) => String(err?.message ?? err).split("\n")[0];

/**
 * idea-404 (PLAN_INBOX_TOP3_1121 I1): the runtime gets exactly the files git tracks at the synced commit, read from the object
 * store (never the working tree), so untracked scratch files, and uncommitted edits made by other agents between the guard and
 * the copy, never reach it. `scripts/restart-runtime.mjs`: `vs restart` launches it, so the runtime cli/ needs it beside it.
 */
// package.json carries the version server-start.mjs logs; without it the runtime's copy goes stale (idea-496).
export const TRACKED_ENTRIES = Object.freeze([
  "public", "server", "cli", "runner", BUILTIN_SKILLS_PATH, "package.json",
  "scripts/restart-runtime.mjs", "scripts/remote/gui-wrapper.ps1",
  // Imports of the usage export's scorecard worker.
  "scripts/audit-trust.mjs", "scripts/w1-scorecard.mjs", "scripts/audit-owner-stamps.mjs", "scripts/comms-labeler.mjs",
]);
/** Build output, untracked by design (gitignored): copied from the working tree; distStatus vouches that it matches HEAD. */
export const BUILT_ENTRIES = Object.freeze(["dist"]);
/**
 * Runtime dirs that mirror git: a file in them that is not tracked at the synced commit is stale (deleted or renamed in git,
 * or an untracked file an older sync copied) and is removed. node_modules is never touched; neither is anything outside
 * these dirs (the installer's plugin/, other docs/, node_modules/, scripts/ extras, the stamps and the lock).
 */
const MIRRORED_DIRS = ["public", "server", "cli", "runner", BUILTIN_SKILLS_PATH];
const isVendored = (rel) => rel.split("/").includes("node_modules");
// Case-folded on every platform: the stale scan runs before the swap, so on a case-insensitive disk (Windows, macOS) a file
// renamed only by case would otherwise be pruned right after its new spelling was placed. A case-only leftover on a
// case-sensitive disk is harmless; deleting a live file is not.
const pathKey = (rel) => rel.toLowerCase();

/** Every file under `dir`, as `/`-separated paths relative to `base`; skips node_modules when asked. */
function listFiles(dir, base = dir, out = [], { skipVendored = false } = {}) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (skipVendored && e.isDirectory() && e.name === "node_modules") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out, { skipVendored });
    else out.push(relative(base, p).replace(/\\/g, "/"));
  }
  return out;
}

function gitExec(repoRoot, args, { input, env } = {}) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8", windowsHide: true, maxBuffer: 256 << 20, input, env: env ? { ...process.env, ...env } : process.env,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
}

/** The blob paths git tracks under TRACKED_ENTRIES at `commit` (submodule links skipped). */
export function trackedRuntimeFiles(repoRoot, commit) {
  return trackedFiles(repoRoot, commit, TRACKED_ENTRIES);
}

function trackedFiles(repoRoot, commit, entries) {
  const out = gitExec(repoRoot, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...entries]);
  const files = [];
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [, type] = rec.slice(0, tab).split(" ");
    if (type === "blob") files.push(rec.slice(tab + 1));
  }
  return files.sort();
}

/**
 * Write `files` as they are at `commit` under `stage`, through a throwaway index (the repo's own index and working tree are
 * never read or touched). checkout-index applies .gitattributes (eol=lf) the way a clean checkout would.
 */
function stageFromCommit(repoRoot, commit, files, stage, indexFile) {
  if (!files.length) return;
  const env = { GIT_INDEX_FILE: indexFile };
  gitExec(repoRoot, ["read-tree", commit], { env });
  const prefix = `${stage.replace(/\\/g, "/")}/`;
  // core.autocrlf pinned off: the machine-wide Git for Windows default (true) must not decide the runtime's bytes; the
  // repo's .gitattributes (eol=lf) still applies, so this writes what a clean checkout of this repo holds.
  gitExec(repoRoot, ["-c", "core.autocrlf=false", "checkout-index", "-f", "-z", "--stdin", `--prefix=${prefix}`], { env, input: `${files.join("\0")}\0` });
}

/**
 * After the stale files moved out, drop the directories that left empty (server/backend/ once its last file was deleted
 * from git), walking up to, but never removing, the mirrored dir itself. Best effort: rmdir refuses a non-empty dir, and
 * a failure here never fails a sync that already succeeded.
 */
function removeEmptiedDirs(runtimeDir, pruned) {
  const dirs = new Set();
  for (const rel of pruned) {
    const parts = rel.split("/").slice(0, -1);
    for (let n = parts.length; n > 1; n--) dirs.add(parts.slice(0, n).join("/"));
  }
  for (const rel of [...dirs].sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a))) {
    try { rmdirSync(join(runtimeDir, rel)); } catch {}
  }
}

const describeErr = (err) => String(err?.stderr || "").trim().split("\n")[0] || firstLine(err);

const DIST_INDEX_KEY = "dist/index.html";
export const DIST_ASSET_HISTORY_FILE = ".dist-asset-history.json";
export const DIST_OWNED_ASSETS_FILE = ".vs-dist-owned-assets.json";
export const DIST_KEEP_BUILDS = 5;
export const DIST_MAX_ASSET_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const isDistIndex = (rel) => pathKey(rel) === DIST_INDEX_KEY;
const isDistAsset = (rel) => pathKey(rel).startsWith("dist/assets/");

/**
 * Match strictly Vite-generated hashed asset filenames under `dist/assets/` (e.g. `index-D4f8aK2b.js`,
 * `style-1a2b3c4d.css`, `chunk-Ab12Cd34.js.map`). Unhashed files like `orphan-old.js` never match.
 */
const VITE_HASHED_ASSET_BASENAME_RE = /^.+-(?=[^./]*[0-9A-Z])[A-Za-z0-9_-]{8,}\.(?:[cm]?js|css|js\.map|css\.map|map|woff2?|ttf|eot|otf|svg|png|jpe?g|webp|gif|avif|ico|wasm)$/;
export function isViteHashedAsset(rel) {
  const norm = String(rel ?? "").replace(/\\/g, "/");
  if (!isDistAsset(norm)) return false;
  const parts = norm.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  return VITE_HASHED_ASSET_BASENAME_RE.test(parts.at(-1));
}

function assertSafeRuntimePath(runtimeDir, rel, realRuntime, { allowLeafSymlink = false, allowContainedLeafSymlink = false } = {}) {
  const parts = String(rel).replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (parts.some((p) => p === "..")) {
    throw new Error(`refusing unsafe runtime path: ${rel}`);
  }
  let cur = runtimeDir;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (i === parts.length - 1) {
        if (allowLeafSymlink) return;
        if (allowContainedLeafSymlink) {
          // idea-3113 L1: allow pruning or replacing a previously shipped relative leaf symlink whose
          // target stays strictly inside runtimeDir (never followed; moved via rename/unlink only).
          try {
            const target = readlinkSync(cur);
            if (!isAbsolute(target)) {
              const parentReal = realpathSync(dirname(cur));
              const resolvedTarget = resolve(parentReal, target);
              if (isStrictlyInside(realRuntime, resolvedTarget)) return;
            }
          } catch {}
        }
      }
      throw new Error(`refusing symlink/junction in runtime path: ${relative(runtimeDir, cur).replace(/\\/g, "/")}`);
    }
    const realCur = realpathSync(cur);
    if (!isStrictlyInside(realRuntime, realCur)) {
      throw new Error(`refusing runtime path escaping runtimeDir: ${relative(runtimeDir, cur).replace(/\\/g, "/")}`);
    }
  }
}

function isStrictlyInside(parentReal, childReal) {
  const rel = relative(parentReal, childReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Walk `dir` without ever following symlinks/junctions; returns `{ rel, abs }[]` for regular files only. */
function listRegularFilesNoSymlinks(dir, base, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    let lst;
    try { lst = lstatSync(abs); } catch { continue; }
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) listRegularFilesNoSymlinks(abs, base, out);
    else if (lst.isFile()) out.push({ rel: relative(base, abs).replace(/\\/g, "/"), abs, mtimeMs: lst.mtimeMs });
  }
  return out;
}

/**
 * Parse asset references under `./assets/` or `/assets/` (or `assets/`) from a built `dist/index.html`
 * (`src="..."`, `src='...'`, `src=...`, and `href=...`), returning normalized `dist/assets/...` paths.
 */
export function extractDistIndexAssetRefs(html) {
  const refs = new Set();
  const text = String(html ?? "");
  for (const m of text.matchAll(/(?:^|\s)(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw) continue;
    const clean = raw.split(/[?#]/, 1)[0];
    const match = clean.match(/^(?:\.?\/)?(assets\/.+)$/);
    if (!match) continue;
    const rel = `dist/${match[1].replace(/\\/g, "/")}`;
    refs.add(rel);
  }
  return [...refs].sort();
}

/**
 * Order staged files so `dist/index.html` is always placed strictly last, after all `dist/assets/*` and
 * other non-index files. Combined with single-rename replacement for `dist/*`, a fresh page load never
 * sees an index pointing at a missing chunk or a missing index.
 */
export function orderSyncFiles(files) {
  return [...files].sort((a, b) => {
    const ai = isDistIndex(a) ? 1 : 0;
    const bi = isDistIndex(b) ? 1 : 0;
    if (ai !== bi) return ai - bi;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function isRegularFileOrMissing(path) {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isFile();
  } catch (err) {
    return err?.code === "ENOENT";
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function hashRegularFileInside(abs, realAssetsDir) {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const real = realpathSync(abs);
    if (!isStrictlyInside(realAssetsDir, real)) return null;
    return createHash("sha256").update(readFileSync(real)).digest("hex");
  } catch {
    return null;
  }
}

function readOwnedDistAssets(ledgerPath) {
  if (!isRegularFileOrMissing(ledgerPath)) return null;
  const raw = readJson(ledgerPath);
  const owned = new Map();
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.assets) ? raw.assets : null;
  if (list) {
    // Backward-compatible legacy array format: entries without a recorded SHA-256 hash
    // are stored as `null` and preserved during pruning until a sync records their hash.
    for (const item of list) {
      if (typeof item !== "string") continue;
      const norm = item.replace(/\\/g, "/");
      if (isDistAsset(norm)) owned.set(norm, null);
    }
    return owned;
  }
  if (raw?.assets && typeof raw.assets === "object" && !Array.isArray(raw.assets)) {
    for (const [key, val] of Object.entries(raw.assets)) {
      const norm = key.replace(/\\/g, "/");
      if (!isDistAsset(norm)) continue;
      if (val === null) owned.set(norm, null);
      else if (typeof val === "string" && SHA256_HEX_RE.test(val)) owned.set(norm, val.toLowerCase());
    }
  }
  return owned;
}

function writeRuntimeJsonAtomic(filePath, data, realRuntime) {
  let realParent;
  try {
    realParent = realpathSync(dirname(filePath));
  } catch {
    return false;
  }
  if (realParent !== realRuntime && !isStrictlyInside(realRuntime, realParent)) return false;
  if (!isRegularFileOrMissing(filePath)) return false;

  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  let fd;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeFileSync(fd, payload, "utf8");
    closeSync(fd);
    fd = undefined;
    if (!isRegularFileOrMissing(filePath)) {
      try { rmSync(tmpPath, { force: true }); } catch {}
      return false;
    }
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { rmSync(tmpPath, { force: true }); } catch {}
    return false;
  }
}

function writeOwnedDistAssets(ledgerPath, ownedMap, at, realRuntime) {
  const assets = Object.create(null);
  for (const key of [...ownedMap.keys()].sort()) {
    assets[key] = ownedMap.get(key);
  }
  return writeRuntimeJsonAtomic(
    ledgerPath,
    { version: 2, updatedAt: at, assets },
    realRuntime,
  );
}

/**
 * Bounded prune for old sync-owned build chunks under `dist/assets/` (idea-2975 P2).
 * Keeps old chunks for open tabs across recent builds while preventing unbounded growth:
 *  - Tracks sync-owned assets and their SHA-256 hashes in `.vs-dist-owned-assets.json` beside `dist/`.
 *  - Pruning ONLY deletes files that pass realpath containment inside runtime `dist/assets/` AND are
 *    recorded in the owned-assets ledger with a matching SHA-256 of the current on-disk file (legacy
 *    hashless entries without a recorded SHA-256 are preserved until a sync records their hash), AND
 *    are not referenced by the active `dist/index.html`, AND are not in `currentAssets` or the last
 *    `keepBuilds` distinct builds, AND are older than `maxAgeMs`. Thus stale unchanged sync-owned
 *    assets (e.g. `dist/assets/brand.svg`) are pruned cleanly, while locally replaced assets and
 *    manually placed files (e.g. `brand-20261220.svg`) are NEVER deleted.
 * Never touches `dist/index.html` or anything outside `dist/assets/`.
 */
export function pruneOldDistAssets(runtimeDir, currentAssets, {
  commit = null,
  keepBuilds = DIST_KEEP_BUILDS,
  maxAgeMs = DIST_MAX_ASSET_AGE_MS,
  now = Date.now,
} = {}) {
  const distDir = join(runtimeDir, "dist");
  const assetsDir = join(distDir, "assets");
  if (!currentAssets?.length || !existsSync(assetsDir)) return [];

  // Realpath containment: refuse to prune if dist/ or dist/assets/ is a symlink/junction or escapes runtimeDir.
  let realRuntime;
  let realAssetsDir;
  try {
    if (lstatSync(distDir).isSymbolicLink() || lstatSync(assetsDir).isSymbolicLink()) return [];
    realRuntime = realpathSync(runtimeDir);
    const realDistDir = realpathSync(distDir);
    realAssetsDir = realpathSync(assetsDir);
    if (!isStrictlyInside(realRuntime, realDistDir) || !isStrictlyInside(realDistDir, realAssetsDir)) return [];
  } catch {
    return [];
  }

  const normalizeAssets = (list) =>
    [...new Set(list.map((a) => String(a ?? "").replace(/\\/g, "/")).filter(isDistAsset))].sort();
  const normalized = normalizeAssets(currentAssets);
  if (!normalized.length) return [];

  const at = new Date(now()).toISOString();

  // Update sync-owned assets ledger: record every asset synced from this Vite build with its SHA-256 hash.
  const ledgerPath = join(runtimeDir, DIST_OWNED_ASSETS_FILE);
  const owned = readOwnedDistAssets(ledgerPath);
  if (owned === null) return [];
  for (const rel of normalized) {
    const hash = hashRegularFileInside(join(runtimeDir, rel), realAssetsDir);
    if (hash) owned.set(rel, hash);
  }
  if (!writeOwnedDistAssets(ledgerPath, owned, at, realRuntime)) return [];

  const histPath = join(runtimeDir, DIST_ASSET_HISTORY_FILE);
  if (!isRegularFileOrMissing(histPath)) return [];
  const prev = readJson(histPath);
  const history = Array.isArray(prev)
    ? prev.filter((e) => e && Array.isArray(e.assets))
    : [];
  const limit = Math.max(1, Number.isFinite(keepBuilds) ? Math.floor(keepBuilds) : DIST_KEEP_BUILDS);
  const buildKey = (assets) => JSON.stringify(assets);
  const incomingKey = buildKey(normalized);
  const existing = history.find((entry) => buildKey(normalizeAssets(entry.assets)) === incomingKey);
  const seenBuildKeys = new Set([incomingKey]);
  const deduped = [{ commit: commit ?? existing?.commit ?? null, at, assets: normalized }];
  for (const entry of history) {
    const entryAssets = normalizeAssets(entry.assets);
    if (!entryAssets.length) continue;
    const key = buildKey(entryAssets);
    if (seenBuildKeys.has(key)) continue;
    seenBuildKeys.add(key);
    deduped.push({ ...entry, assets: entryAssets });
  }
  const trimmed = deduped.slice(0, limit);
  if (!writeRuntimeJsonAtomic(histPath, trimmed, realRuntime)) return [];

  const keepKeys = new Set(normalized.map(pathKey));
  for (const entry of trimmed) {
    for (const rel of entry.assets) keepKeys.add(pathKey(rel));
  }
  // Never prune any asset referenced by the active runtime dist/index.html.
  const activeIndexPath = join(distDir, "index.html");
  if (existsSync(activeIndexPath)) {
    try {
      const activeHtml = readFileSync(activeIndexPath, "utf8");
      for (const ref of extractDistIndexAssetRefs(activeHtml)) keepKeys.add(pathKey(ref));
    } catch {}
  }

  const cutoff = maxAgeMs > 0 ? now() - maxAgeMs : Infinity;
  const removed = [];
  for (const { rel, abs, mtimeMs } of listRegularFilesNoSymlinks(assetsDir, runtimeDir)) {
    if (!owned.has(rel)) continue;
    if (keepKeys.has(pathKey(rel))) continue;
    if (maxAgeMs > 0 && mtimeMs >= cutoff) continue;
    let realCandidate;
    try {
      realCandidate = realpathSync(abs);
    } catch {
      continue;
    }
    if (!isStrictlyInside(realAssetsDir, realCandidate)) continue;
    const expectedHash = owned.get(rel);
    if (typeof expectedHash !== "string" || !SHA256_HEX_RE.test(expectedHash)) continue;
    let actualHash;
    try {
      const st = lstatSync(realCandidate);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      actualHash = createHash("sha256").update(readFileSync(realCandidate)).digest("hex");
    } catch {
      continue;
    }
    if (actualHash !== expectedHash) continue;
    try {
      rmSync(abs, { force: true });
      removed.push(rel);
      owned.delete(rel);
    } catch {}
  }
  if (removed.length) {
    writeOwnedDistAssets(ledgerPath, owned, at, realRuntime);
  }
  return removed.sort();
}

/**
 * Copy the synced commit's runtime files into the live runtime without ever leaving it half-updated: stage them beside it
 * (tracked entries from git at `commit`, dist/ from the working tree), verify the stage, then swap file by file with rename
 * (each replaced file kept in a backup dir), then move stale mirrored files into the same backup. `dist/index.html` is
 * always placed last and replaced in a single rename so fresh page loads never see a missing index or missing chunk.
 * Any failure rolls every step back, leaves build-stamp.json at the old commit and returns `{synced: false, error}`.
 * `commit` defaults to HEAD; runSync passes the sha it guarded. `ops.rename` is injectable for tests.
 */
export function syncRuntimeDir(repoRoot = rootDir, { env = process.env, ops = {}, commit = null, builtFrom = null, distKeepBuilds = DIST_KEEP_BUILDS, distMaxAgeMs = DIST_MAX_ASSET_AGE_MS, now = Date.now } = {}) {
  const rename = ops.rename ?? renameSync;
  const runtimeDir = runtimeDirFor(env);
  const builtRoot = builtFrom ?? repoRoot;

  let sha;
  let tracked;
  try {
    sha = gitExec(repoRoot, ["rev-parse", "--verify", `${commit ?? "HEAD"}^{commit}`]).trim();
    tracked = trackedRuntimeFiles(repoRoot, sha);
  } catch (err) {
    return { synced: false, runtimeDir, error: `cannot read the git-tracked file list at ${commit ? short(commit) : "HEAD"} (${describeErr(err)}); only tracked files are synced, the live runtime was kept` };
  }

  mkdirSync(runtimeDir, { recursive: true }); // first sync on a fresh machine (Linux/forge): create + seed, once the source is readable the runtime
  const stage = join(runtimeDir, `.sync-stage-${process.pid}`);
  const backup = join(runtimeDir, `.sync-backup-${process.pid}`);
  const indexFile = join(runtimeDir, `.sync-index-${process.pid}`);
  const clean = () => { for (const d of [stage, backup, indexFile]) rmSync(d, { recursive: true, force: true }); };
  clean();
  let pruned = [];
  let stagedDistAssets = [];
  try {
    try {
      stageFromCommit(repoRoot, sha, tracked, stage, indexFile);
    } catch (err) {
      throw new Error(`cannot write the tracked files at ${short(sha)} (${describeErr(err)})`);
    }
    for (const entry of BUILT_ENTRIES) {
      const src = join(builtRoot, entry);
      if (existsSync(src)) cpSync(src, join(stage, entry), { recursive: true });
    }
    const files = existsSync(stage) ? orderSyncFiles(listFiles(stage)) : [];
    stagedDistAssets = files.filter(isDistAsset);
    const trackedKeys = new Set(tracked.map(pathKey));
    const staged = new Set(files.map(pathKey));
    const stagedExact = new Set(files);
    for (const rel of tracked) if (!staged.has(pathKey(rel))) throw new Error(`staged copy is missing tracked ${rel}`);
    for (const rel of files) {
      if (trackedKeys.has(pathKey(rel))) continue;
      if (!BUILT_ENTRIES.some((e) => rel.startsWith(`${e}/`))) throw new Error(`staged ${rel} is not tracked at ${short(sha)}`);
      if (statSync(join(stage, rel)).size !== statSync(join(builtRoot, rel)).size) throw new Error(`staged ${rel} does not match the repo copy`);
    }
    const isBuiltinSkillPath = (rel) => rel === BUILTIN_SKILLS_PATH || rel.startsWith(`${BUILTIN_SKILLS_PATH}/`);
    for (const rel of files) {
      if (isBuiltinSkillPath(rel) && lstatSync(join(stage, rel)).isSymbolicLink()) {
        throw new Error(`refusing staged symlink in runtime path: ${rel}`);
      }
    }
    // Solid942 H1: with frontend sources present, a staged copy without dist/index.html is never publishable.
    if (existsSync(join(builtRoot, "src")) && !staged.has(DIST_INDEX_KEY)) throw new Error("staged copy is missing dist/index.html (the frontend build wrote none)");
    if (staged.has(DIST_INDEX_KEY)) {
      const stagedHtml = readFileSync(join(stage, "dist", "index.html"), "utf8");
      const missingAssets = [];
      for (const assetRel of extractDistIndexAssetRefs(stagedHtml)) {
        const parts = assetRel.split("/");
        if (parts.some((p) => p === "" || p === "." || p === "..") || !stagedExact.has(assetRel)) {
          missingAssets.push(assetRel);
        }
      }
      if (missingAssets.length) {
        const shown = missingAssets.slice(0, 5).join(", ");
        const more = missingAssets.length > 5 ? ` +${missingAssets.length - 5} more` : "";
        throw new Error(`staged dist/index.html references missing asset(s): ${shown}${more}`);
      }
    }
    const realRuntime = realpathSync(runtimeDir);
    const stale = [];
    for (const dir of MIRRORED_DIRS) {
      assertSafeRuntimePath(runtimeDir, dir, realRuntime);
      if (!existsSync(join(runtimeDir, dir))) continue;
      for (const rel of listFiles(join(runtimeDir, dir), runtimeDir, [], { skipVendored: true })) {
        if (!isVendored(rel) && !trackedKeys.has(pathKey(rel))) {
          assertSafeRuntimePath(runtimeDir, rel, realRuntime, {
            allowContainedLeafSymlink: !rel.startsWith("dist/") && !isBuiltinSkillPath(rel),
          });
          stale.push(rel);
        }
      }
    }
    const filesIdentical = (a, b) => {
      try {
        const sa = lstatSync(a);
        const sb = lstatSync(b);
        if (sa.isSymbolicLink() && sb.isSymbolicLink()) {
          return readlinkSync(a) === readlinkSync(b);
        }
        if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
        if (process.platform !== "win32" && (sa.mode & 0o111) !== (sb.mode & 0o111)) return false;
        return readFileSync(a).equals(readFileSync(b));
      } catch {
        return false;
      }
    };
    const nonIndexFiles = files.filter((rel) => !isDistIndex(rel));
    const indexFiles = files.filter(isDistIndex);
    const done = [];
    let indexPublished = false;
    const placeFile = (rel) => {
      const stagedPath = join(stage, rel);
      const stagedIsSymlink = lstatSync(stagedPath).isSymbolicLink();
      if (stagedIsSymlink && isBuiltinSkillPath(rel)) {
        throw new Error(`refusing staged symlink in runtime path: ${rel}`);
      }
      assertSafeRuntimePath(runtimeDir, rel, realRuntime, {
        allowLeafSymlink: stagedIsSymlink && !rel.startsWith("dist/") && !isBuiltinSkillPath(rel),
        allowContainedLeafSymlink: !rel.startsWith("dist/") && !isBuiltinSkillPath(rel),
      });
      const dest = join(runtimeDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      let had = false;
      try {
        lstatSync(dest);
        had = true;
      } catch {}
      // P1 H4: if the live target already has byte-for-byte identical content, skip the backup+rename
      // dance so RR1 never sees a transient missing-file or hash change on unchanged runner files.
      if (had && filesIdentical(stagedPath, dest)) return;
      // dist/* files (especially dist/index.html, placed strictly last) are replaced in a single rename
      // so live HTTP requests never hit a gap where the file is absent on disk.
      const atomicReplace = rel.startsWith("dist/");
      if (had) {
        mkdirSync(dirname(join(backup, rel)), { recursive: true });
        if (atomicReplace) copyFileSync(dest, join(backup, rel));
        else rename(dest, join(backup, rel));
      }
      const step = { rel, had, placed: false, atomicReplace };
      done.push(step);
      rename(stagedPath, dest);
      step.placed = true;
    };
    try {
      for (const rel of nonIndexFiles) placeFile(rel);
      for (const rel of stale.sort()) {
        mkdirSync(dirname(join(backup, rel)), { recursive: true });
        rename(join(runtimeDir, rel), join(backup, rel));
        done.push({ rel, had: true, placed: false, atomicReplace: false });
      }
      pruned = stale;
      // Absolute final publication step: swap dist/index.html only after every new chunk and stale move succeeded.
      for (const rel of indexFiles) {
        placeFile(rel);
        indexPublished = true;
      }
    } catch (err) {
      for (const { rel, had, placed, atomicReplace } of done.reverse()) {
        try {
          if (atomicReplace && had) {
            if (placed) renameSync(join(backup, rel), join(runtimeDir, rel));
          } else {
            // Never delete newly placed dist/assets chunks if a new index.html was already published.
            if (placed && !(indexPublished && isDistAsset(rel))) rmSync(join(runtimeDir, rel), { force: true });
            if (had) renameSync(join(backup, rel), join(runtimeDir, rel));
          }
        } catch {}
      }
      throw err;
    }
  } catch (err) {
    clean();
    return { synced: false, runtimeDir, error: `copy failed, the live runtime was kept: ${firstLine(err)}` };
  }
  clean();
  removeEmptiedDirs(runtimeDir, pruned);
  let prunedDistAssets = [];
  if (stagedDistAssets.length) {
    try {
      prunedDistAssets = pruneOldDistAssets(runtimeDir, stagedDistAssets, {
        commit: sha,
        keepBuilds: distKeepBuilds,
        maxAgeMs: distMaxAgeMs,
        now,
      });
    } catch {}
  }
  linkNodeModules(repoRoot, runtimeDir); // a first sync into a fresh dir needs the deps too (no-op when the runtime has them)

  // The live server serves runtime/dist-desktop/VibeSquad.apk. Ship the staged build only as a verified pair
  // (sidecar present and equal to the apk's hash), via temp file + rename, apk first and sidecar last.
  // Note: the APK is always copied from repoRoot/dist-desktop (not the --tip worktree), as APKs are built out-of-band.
  try {
    const dist = join(repoRoot, "dist-desktop");
    const apk = join(dist, "VibeSquad.apk");
    const side = `${apk}.sha256`;
    if (existsSync(apk) && existsSync(side)) {
      const want = readFileSync(side, "utf8").trim().toLowerCase();
      const got = createHash("sha256").update(readFileSync(apk)).digest("hex");
      if (want === got) {
        const destDir = join(runtimeDir, "dist-desktop");
        mkdirSync(destDir, { recursive: true });
        for (const [src, name] of [[apk, "VibeSquad.apk"], [side, "VibeSquad.apk.sha256"]]) {
          const tmp = join(destDir, `${name}.tmp-${process.pid}`);
          try {
            copyFileSync(src, tmp);
            renameSync(tmp, join(destDir, name));
          } catch {
            rmSync(tmp, { force: true }); // locked live file: leave the old pair
            break;
          }
        }
      }
    }
  } catch {}

  let stamp = null;
  try {
    const gitOut = (...args) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", windowsHide: true }).trim();
    stamp = {
      commit: sha, // the commit the files were read from, even if HEAD moved during the copy
      repo: gitOut("rev-parse", "--path-format=absolute", "--git-common-dir"),
      builtAt: new Date().toISOString(),
    };
    writeFileSync(join(runtimeDir, "build-stamp.json"), JSON.stringify(stamp), "utf8");
    const tauriRuntime = join(repoRoot, "src-tauri", "runtime");
    // A detached tip build must not stamp the shared checkout's desktop bundle.
    if (!builtFrom && existsSync(tauriRuntime)) {
      writeFileSync(join(tauriRuntime, "build-stamp.json"), JSON.stringify(stamp), "utf8");
    }
  } catch {}

  try {
    const vsHome = vsHomeFor(env);
    mkdirSync(vsHome, { recursive: true });
    writeFileSync(join(vsHome, "stale.json"), JSON.stringify({ stale: null }), "utf8");
  } catch {}

  return { synced: true, runtimeDir, commit: stamp?.commit ?? sha, pruned, prunedDistAssets };
}

// --- What a merge needs to go live (PLAN_V03_STABILIZE R1) ----------------------------------------------------------
// Each merge to master declares it in a git trailer on the merge commit: `Live-Needs: server-restart, build` (or `none`).
// Sync applies what it safely can (build) and only reports restarts: the Overlord picks the window for `vs restart`.

export const LIVE_NEEDS_TRAILER = "Live-Needs";
export const LIVE_NEEDS = ["build", "frontend-reload", "runner-restart", "server-restart"];
/** Commit + UI working-tree fingerprint the repo dist/ was built from, written by this script after vite ran. */
export const DIST_STAMP = ".vs-build.json";
const LIVE_NEEDS_FILE = "live-needs.json"; // in the runtime dir: restart debt carried until a successful `vs restart`
const UNKNOWN_BASELINE = "unknown-baseline";

/** `"server-restart, build"` -> `{needs: ["build", "server-restart"], unknown: []}`. `none` adds nothing. */
export function parseLiveNeeds(value) {
  const needs = new Set();
  const unknown = [];
  for (const raw of String(value ?? "").split(/[\s,]+/)) {
    const t = raw.toLowerCase();
    if (!t || t === "none") continue;
    if (LIVE_NEEDS.includes(t)) needs.add(t);
    else unknown.push(raw);
  }
  return { needs: [...needs].sort(), unknown };
}

const UI_FILES = new Set(["index.html", "vite.config.ts", "package.json", "package-lock.json", "tsconfig.json"]);
// server/ scripts run on their own (build, sync), never inside the live server process.
const SERVER_SCRIPTS = new Set(["server/sync-runtime.mjs", "server/build-desktop.mjs", "server/build-android.mjs", "server/generate-licenses.mjs"]);
const isTestFile = (p) => /\.test\.[cm]?[jt]sx?$/.test(p);
const CODE_RE = /\.[cm]?[jt]sx?$/;
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.\.?\/[^"']+)["']/g;

/**
 * Seed files under `dirs` (code, not tests, not `skip`) plus everything they reach by relative import, as repo paths.
 * Static and literal dynamic imports only; the directory prefixes in inferLiveNeeds still cover a seed dir wholesale.
 */
function importClosure(repoRoot, dirs, skip = new Set()) {
  const found = new Set();
  const queue = [];
  const add = (rel) => {
    if (found.has(rel)) return;
    found.add(rel);
    queue.push(rel);
  };
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(join(repoRoot, dir), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(rel); }
      else if (CODE_RE.test(e.name) && !isTestFile(rel) && !skip.has(rel)) add(rel);
    }
  };
  for (const d of dirs) walk(d);
  while (queue.length) {
    const rel = queue.shift();
    let text;
    try { text = readFileSync(join(repoRoot, rel), "utf8"); } catch { continue; }
    for (const m of text.matchAll(IMPORT_RE)) {
      const to = relative(repoRoot, resolve(repoRoot, dirname(rel), m[1])).replace(/\\/g, "/");
      if (!to.startsWith("..")) add(to);
    }
  }
  return found;
}

/** What each long-lived piece loads: the UI bundle (src/), the server process (server/), the runner process (runner/). */
export function importGraph(repoRoot) {
  return {
    ui: importClosure(repoRoot, ["src"]),
    server: importClosure(repoRoot, ["server"], SERVER_SCRIPTS),
    runner: importClosure(repoRoot, ["runner"]),
  };
}

const isUiInput = (p, graph) => !isTestFile(p) && (p.startsWith("src/") || p.startsWith("public/") || UI_FILES.has(p) || !!graph?.ui?.has(p));
const isRunnerHashedMjs = (p) => p.startsWith("runner/") && p.endsWith(".mjs");

/** Fallback for an undeclared merge: what its changed paths need, by directory and by the import graph (importGraph). */
export function inferLiveNeeds(paths, graph = {}) {
  const out = new Set();
  for (const p of paths) {
    // idea-3085 L2: docs/skills/*.md are read from disk on every call (server/vs-skills.mjs keeps no cache), so an edit needs no restart.
    // RR1 (`runner/server.mjs` hashRunnerFiles) now hashes the exact `runnerImportClosure` (`graph.runner`).
    // Keep `isRunnerHashedMjs` conservatively here so any `runner/**/*.mjs` (including `*.test.mjs`) still
    // requires a runner restart (preserving existing fail-closed inference tests and older-runner parity).
    if (isRunnerHashedMjs(p) || graph.runner?.has(p)) out.add("runner-restart");
    if (isTestFile(p)) continue;
    if (isUiInput(p, graph)) out.add("build").add("frontend-reload");
    if (p === "package.json" || p === "package-lock.json" || (p.startsWith("server/") && !SERVER_SCRIPTS.has(p)) || graph.server?.has(p)) out.add("server-restart");
    if (p.startsWith("runner/")) out.add("runner-restart");
  }
  return [...out].sort();
}

/**
 * The live needs of every first-parent commit in from..to (the merges, plus any direct commit to master), oldest first.
 * A valid trailer is authoritative for that merge. An undeclared merge is inferred from its diff against the first parent;
 * a trailer with an unknown token gets its valid tokens plus the inference. `needs[need]` lists the short commits that
 * need it; `buildCommits` lists every commit whose paths touch a UI input or that declares build (a rebuild is cheap
 * and safe, so the paths count even when the declaration says none). `{ok: false}` when from is not an ancestor of to.
 */
export function readLiveNeeds(repoRoot, from, to = "HEAD", { git = defaultGit, graph = importGraph(repoRoot) } = {}) {
  let raw;
  try {
    git(repoRoot, "merge-base", "--is-ancestor", from, to);
    raw = git(repoRoot, "log", "--first-parent", "--diff-merges=first-parent", "--name-only", "--no-renames", "-z",
      `--format=%x1e%H%x1f%(trailers:key=${LIVE_NEEDS_TRAILER},valueonly,separator=%x2C,unfold)%x1f`, `${from}..${to}`);
  } catch {
    return { ok: false, reason: `${short(from)} is not an ancestor of ${to}` };
  }
  const needs = {};
  const declaredNeeds = {};
  const undeclared = [];
  const unknown = [];
  const buildCommits = [];
  const chunks = raw.split("\x1e").slice(1).reverse();
  for (const chunk of chunks) {
    const [sha, trailer = "", rest = ""] = chunk.split("\x1f");
    const commit = short(sha);
    const paths = rest.replace(/^\0+/, "").replace(/^\n+/, "").split("\0").filter(Boolean);
    const inferred = inferLiveNeeds(paths, graph);
    const declared = trailer.trim() ? parseLiveNeeds(trailer) : null;
    for (const value of declared?.unknown ?? []) unknown.push({ commit, value });
    const valid = declared && !declared.unknown.length;
    const got = valid ? declared.needs : [...new Set([...(declared?.needs ?? []), ...inferred])].sort();
    if (!valid) undeclared.push({ commit, inferred });
    for (const n of declared?.needs ?? []) (declaredNeeds[n] ??= []).push(commit);
    for (const n of got) (needs[n] ??= []).push(commit);
    if (got.includes("build") || inferred.includes("build")) buildCommits.push(commit);
  }
  return { ok: true, commits: chunks.length, needs, declaredNeeds, undeclared, unknown, buildCommits };
}

/**
 * idea-2975 P2: downgrade inferred `runner-restart` to nothing when no file in the runner's static ESM import
 * closure (from `runner/server.mjs`) changed between `prev` and `head`. Fails closed on any error, and NEVER
 * discards an explicit `Live-Needs: runner-restart` trailer.
 */
function maybeTrimRunnerRestart(repoRoot, prev, head, live, { git, runnerCheck = runnerRestartNeeded } = {}) {
  const existing = live?.needs?.["runner-restart"];
  if (!existing?.length) return live;
  if (live?.declaredNeeds?.["runner-restart"]?.length) return live;
  const check = runnerCheck(prev, head, { repoRoot, git });
  if (check.needed) return live;
  const needs = { ...live.needs };
  delete needs["runner-restart"];
  return {
    ...live,
    needs,
    runnerRestartTrimmed: {
      trimmed: true,
      original: existing,
      reason: check.reason,
      closureSize: check.closureSize,
    },
  };
}

/**
 * Live needs since the last synced commit, never silently empty. prev..head when prev is an ancestor; after a rebase or
 * force-push, the merge-base..head merges plus whatever the prev..head diff implies (code rolled back is a change too);
 * with no usable baseline (missing/corrupt stamp, prev not in this repo), assume server-restart + runner-restart.
 */
export function liveNeedsSince(repoRoot, prev, head, { git = defaultGit, graph = importGraph(repoRoot), runnerCheck = runnerRestartNeeded } = {}) {
  const conservative = (why) => ({
    ok: true, commits: 0, undeclared: [], unknown: [], buildCommits: [],
    needs: { "runner-restart": [UNKNOWN_BASELINE], "server-restart": [UNKNOWN_BASELINE] },
    note: `${why}: assuming server-restart + runner-restart`,
  });
  if (!prev || !head) return conservative("no readable previous sync stamp");
  const direct = readLiveNeeds(repoRoot, prev, head, { git, graph });
  if (direct.ok) return maybeTrimRunnerRestart(repoRoot, prev, head, direct, { git, runnerCheck });
  let base;
  let paths;
  try {
    base = git(repoRoot, "merge-base", prev, head);
    paths = git(repoRoot, "diff", "--name-only", "--no-renames", "-z", prev, head).split("\0").filter(Boolean);
  } catch {
    return conservative(`previous sync ${short(prev)} is not in this repo's history`);
  }
  const r = readLiveNeeds(repoRoot, base, head, { git, graph });
  if (!r.ok) return conservative(`previous sync ${short(prev)} has no merge-base with HEAD`);
  const label = `${short(prev)}..${short(head)}`;
  const diffNeeds = inferLiveNeeds(paths, graph);
  for (const n of diffNeeds) (r.needs[n] ??= []).push(label);
  if (diffNeeds.includes("build")) r.buildCommits.push(label);
  return maybeTrimRunnerRestart(repoRoot, prev, head, { ...r, note: `previous sync ${short(prev)} is not an ancestor of HEAD (rebase/force-push): read from merge-base ${short(base)} plus the ${label} diff` }, { git, runnerCheck });
}

/** Hash of the uncommitted UI inputs (tracked edits and untracked files); "" when the UI part of the tree is clean. */
function uiTreeFingerprint(repoRoot, git, graph) {
  const paths = statusPaths(repoRoot, git, "all").filter((p) => isUiInput(p, graph)).sort();
  if (!paths.length) return "";
  const h = createHash("sha256");
  for (const p of paths) {
    h.update(`${p}\0`);
    try { h.update(readFileSync(join(repoRoot, p))); } catch { h.update("<deleted>"); }
    h.update("\0");
  }
  return h.digest("hex");
}

/**
 * Is the repo dist/ the build of the current tree? Stale when there is no stamp, UI inputs changed in commits since the
 * stamp, or the uncommitted UI inputs differ from the ones the stamped build saw (so a dirty build is rebuilt only once).
 */
export function distStatus(repoRoot, head, { git = defaultGit, graph = importGraph(repoRoot) } = {}) {
  if (!existsSync(join(repoRoot, "src"))) return { stale: false, reason: "no frontend sources" };
  if (!head) return { stale: false, reason: "no git HEAD to compare (forced)" };
  if (!existsSync(join(repoRoot, "dist"))) return { stale: true, reason: "dist/ is missing" };
  // Solid942 H1: a failed build can leave a valid stamp beside a missing index.html; never trust the stamp then.
  if (!existsSync(distIndexPath(repoRoot))) return { stale: true, reason: "dist/index.html is missing (a stamp alone does not prove a build)" };
  const stamp = readJson(join(repoRoot, "dist", DIST_STAMP));
  if (typeof stamp?.commit !== "string") return { stale: true, reason: `dist/ has no ${DIST_STAMP} (built outside npm run build / sync)` };
  let ui;
  try { ui = uiTreeFingerprint(repoRoot, git, graph); } catch (err) { return { stale: true, reason: `cannot read the working tree (${firstLine(err)})` }; }
  if ((stamp.ui ?? "") !== ui) return { stale: true, reason: `uncommitted UI inputs differ from the ones dist/ was built with` };
  if (stamp.commit === head) return { stale: false, reason: `dist/ built at HEAD ${short(head)}` };
  const r = readLiveNeeds(repoRoot, stamp.commit, head, { git, graph });
  if (!r.ok) return { stale: true, reason: `dist/ stamp ${short(stamp.commit)} is not in HEAD's history` };
  if (r.buildCommits.length) return { stale: true, reason: `dist/ built at ${short(stamp.commit)}, UI inputs changed in ${r.buildCommits.join(" ")}` };
  return { stale: false, reason: `no UI input changed since dist/ was built at ${short(stamp.commit)}` };
}

function writeDistStamp(repoRoot, head, git, graph) {
  const dirty = guardDirt(repoRoot, git).length > 0;
  const ui = uiTreeFingerprint(repoRoot, git, graph);
  writeFileSync(join(repoRoot, "dist", DIST_STAMP), JSON.stringify({ commit: head, dirty, ui, builtAt: new Date().toISOString() }), "utf8");
}

export const EMPTY_BUILD_ERROR = "vite build exited 0 but wrote no dist/index.html";
const distIndexPath = (repoRoot) => join(repoRoot, "dist", "index.html");
/**
 * Remove any old dist/index.html before a build (Solid922): after the build, its presence is then proof this build wrote it.
 * No mtime compare, so a real rewrite on a coarse-timestamp filesystem is never mistaken for a no-op build.
 */
export function clearDistIndex(repoRoot) { rmSync(distIndexPath(repoRoot), { force: true }); }

/** The frontend half of `npm run build` (vite only: no tsc, no licenses). Never calls sync. `exec`/`exists` for tests. */
export function viteBuild(repoRoot, { exec = execFileSync, exists = existsSync, clearIndex = clearDistIndex, indexExists = (r) => existsSync(distIndexPath(r)) } = {}) {
  const vite = join(repoRoot, "node_modules", "vite", "bin", "vite.js");
  if (!exists(vite)) return { ok: false, error: `vite is not installed (${vite}); run npm install, then npm run build` };
  try {
    try { clearIndex(repoRoot); } catch (err) { return { ok: false, error: `could not remove the old dist/index.html before vite build: ${firstLine(err)}` }; }
    exec(process.execPath, [vite, "build"], { cwd: repoRoot, encoding: "utf8", windowsHide: true, timeout: 10 * 60_000, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
    // Solid916: a top-level await in vite.config.ts's import graph made vite exit 0 silently with no dist/index.html.
    if (!indexExists(repoRoot)) return { ok: false, error: `${EMPTY_BUILD_ERROR} (dist/index.html is missing); check vite.config.ts and the server modules it imports for a top-level await` };
    return { ok: true };
  } catch (err) {
    const lines = [err?.stderr, err?.stdout].flatMap((s) => String(s ?? "").split("\n")).map((l) => l.trim()).filter(Boolean);
    const line = lines.findLast((l) => /error/i.test(l)) ?? lines.at(-1) ?? firstLine(err);
    return { ok: false, error: `vite build failed: ${line}` };
  }
}

/**
 * Start time of the newest successful (non-dry) `vs restart` record that actually restarted `target`
 * (`"server"` or `"runner"`), from `~/.vibesquad/restart-<ts>.json`; 0 when none.
 */
function lastRestartOkAt(vsHome, target = "server") {
  const covers = target === "server" ? coversServer : target === "runner" ? coversRunner : () => false;
  let best = 0;
  for (const { rec } of listRestartRecords(vsHome)) {
    const at = Date.parse(rec?.startedAt ?? "");
    if (covers(rec) && at > best) best = at;
  }
  return best;
}

/** The commit recorded by the newest successful server-start record (idea-116), or null when none. */
function lastServerStartCommit(vsHome) {
  let best = null;
  let bestAt = 0;
  let names = [];
  try { names = readdirSync(vsHome); } catch {}
  for (const name of names) {
    if (!/^server-start-.*\.json$/.test(name)) continue;
    const r = readJson(join(vsHome, name));
    if (r?.ok !== true || r.dryRun || typeof r.commit !== "string") continue;
    const at = Date.parse(r?.startedAt ?? "");
    if (at > bestAt) { bestAt = at; best = r.commit; }
  }
  return best;
}

/**
 * idea-116: record, on server start, the commit the running server actually loaded, so a manual or desktop-respawn
 * restart (which never writes a `restart-<ts>.json`) still clears earlier server-restart debt on the next sync. The
 * commit is the runtime dir's build-stamp.json (the hash it was synced from) when the server runs from a runtime dir,
 * else the checkout's HEAD. Written as `~/.vibesquad/server-start-<ts>.json` — deliberately NOT a `restart-<ts>.json`,
 * which the restart state machine (restart-request, drain guard) reads as a completed `vs restart`.
 */
export function recordServerStart({ repoRoot = rootDir, env = process.env, now = Date.now, git = defaultGit, runtimeDir = runtimeDirFor(env), vsHome = vsHomeFor(env) } = {}) {
  let commit = null;
  let fromRoot = false;
  let rootRepo = null;
  // A repo checkout's running commit is its HEAD; a packaged/synced runtime dir's is its own build-stamp.json.
  const rootStamp = readJson(join(repoRoot, "build-stamp.json"));
  if (typeof rootStamp?.commit === "string") {
    commit = rootStamp.commit;
    rootRepo = typeof rootStamp?.repo === "string" ? rootStamp.repo : null;
    fromRoot = true;
  }
  if (!commit) {
    try {
      commit = git(repoRoot, "rev-parse", "HEAD");
      rootRepo = gitCommonDirOf(repoRoot);
      fromRoot = true;
    } catch { /* not a git checkout */ }
  }
  if (!commit) { const rt = readJson(join(runtimeDir, "build-stamp.json")); if (typeof rt?.commit === "string") commit = rt.commit; }
  if (fromRoot && commit && !getBootBuildStamp()) {
    captureBootBuildStamp(repoRoot, { force: true, fallbackCommit: commit, fallbackRepo: rootRepo });
  }
  const at = new Date(now()).toISOString();
  const rec = { startedAt: at, commit: commit ?? null, ok: true, dryRun: false, source: "server-start" };
  try {
    mkdirSync(vsHome, { recursive: true });
    writeFileSync(join(vsHome, `server-start-${at.replace(/[:.]/g, "-")}.json`), JSON.stringify(rec, null, 2), "utf8");
  } catch (err) {
    return { ok: false, error: `cannot write server-start record (${firstLine(err)})` };
  }
  return { ok: true, commit, at };
}

/** idea-116: a server start that actually loaded `entryCommit` (or a descendant of it) covers that pending entry. */
function coveredByServerStart(repoRoot, startCommit, entryCommit, git) {
  if (!startCommit || !entryCommit) return false;
  if (startCommit === entryCommit || startCommit.startsWith(entryCommit)) return true; // same commit (full vs short)
  try { git(repoRoot, "merge-base", "--is-ancestor", entryCommit, startCommit); return true; } catch { return false; }
}

/**
 * Pending restart debt (server-restart and runner-restart): earlier entries not yet covered by a successful
 * restart record of a mode that actually restarted that target (or, for server-restart, a server start that
 * loaded them), plus this range's new needs.
 */
function restartDebt(repoRoot, runtimeDir, env, live, at, { git = defaultGit } = {}) {
  const vsHome = vsHomeFor(env);
  const serverClearedAt = lastRestartOkAt(vsHome, "server");
  const runnerClearedAt = lastRestartOkAt(vsHome, "runner");
  const startCommit = lastServerStartCommit(vsHome); // a server start covers server-restart only when it loaded that commit or later
  const prevPending = readJson(join(runtimeDir, LIVE_NEEDS_FILE))?.pending ?? {};
  const serverOwed = (prevPending["server-restart"] ?? [])
    .filter((e) => Date.parse(e.at) > serverClearedAt && !coveredByServerStart(repoRoot, startCommit, e.commit, git));
  for (const commit of live.needs["server-restart"] ?? []) serverOwed.push({ commit, at });

  const runnerOwed = (prevPending["runner-restart"] ?? [])
    .filter((e) => Date.parse(e.at) > runnerClearedAt);
  for (const commit of live.needs["runner-restart"] ?? []) runnerOwed.push({ commit, at });

  const pending = {};
  if (serverOwed.length) pending["server-restart"] = serverOwed;
  if (runnerOwed.length) pending["runner-restart"] = runnerOwed;
  return pending;
}

const ACTION = {
  "server-restart": "not restarted by sync; the Overlord picks the window: vs restart --dry-run, then vs restart",
  "runner-restart": "the runner supervisor (RR1) restarts it once idle; vs restart also covers it",
  "frontend-reload": "reload open VibeSquad windows (Ctrl+R)",
};

/**
 * The sync entry point: git guard, restart-drain guard (idea-197), runtime lock, dist freshness (rebuild or refuse, idea-100), staged copy, then the
 * live-needs report since the last synced commit. It never restarts the server or runner.
 * Returns `{synced, refused?, skipped?, live, dist, pending}`.
 */
export function cacheWorktreesDir(env = process.env) {
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "vibesquad-sync-worktrees");
}

export function removeTempWorktree(repoRoot, wtDir, git = defaultGit, { log = (line) => console.warn(line), detach = detachDependencyLinks, env = process.env } = {}) {
  const guard = lockUnusedWorktree(wtDir, { env });
  if (guard.reason) {
    log(`[sync-runtime] kept worktree ${wtDir} (${guard.reason})`);
    return false;
  }
  try {
    if (existsSync(wtDir)) {
      // A node_modules or .venv link/junction (see linkNodeModules) must be detached before removal:
      // git worktree remove / rmSync walking it on Windows deletes the main checkout's real node_modules.
      try {
        detach(wtDir);
      } catch (err) {
        log(`[sync-runtime] WARNING: could not detach dependency links in ${wtDir} (${err?.code ?? firstLine(err)}); skipping worktree remove and rmSync to protect main checkout node_modules`);
        return false;
      }
    }
    try { git(repoRoot, "worktree", "remove", "--force", wtDir); } catch {}
    try { rmSync(wtDir, { recursive: true, force: true }); } catch {}
  } finally {
    guard.release();
  }
  try { git(repoRoot, "worktree", "prune"); } catch {}
  return true;
}

export function pruneStaleTipWorktrees(repoRoot, cacheBase, git = defaultGit, { log = (line) => console.warn(line), detach = detachDependencyLinks, env = process.env } = {}) {
  const removed = [];
  let entries = [];
  try { entries = readdirSync(cacheBase, { withFileTypes: true }); } catch { return removed; }
  const selfPath = resolve(import.meta.filename);
  for (const e of entries) {
    // idea-2622 L1: sweep leaked bootstrap-* dirs alongside tip-* worktrees.
    const isBootstrap = e.name.startsWith("bootstrap-");
    if (!e.isDirectory() || (!e.name.startsWith("tip-") && !isBootstrap)) continue;
    const staleDir = join(cacheBase, e.name);
    // Never delete the bootstrap-* directory that hosts the currently executing module.
    if (isBootstrap && selfPath.startsWith(resolve(staleDir) + sep)) continue;
    if (removeTempWorktree(repoRoot, staleDir, git, { log, detach, env })) removed.push(e.name);
  }
  try { git(repoRoot, "worktree", "prune"); } catch {}
  return removed;
}

const EXPECTED_BASE_RE = /^[0-9a-f]{7,40}$/i;

function checkExpectedBase(actualBase, expectedBase) {
  const want = String(expectedBase ?? "").trim().toLowerCase();
  if (!EXPECTED_BASE_RE.test(want)) {
    return { ok: false, reason: `invalid expectedBase ${expectedBase}` };
  }
  const got = typeof actualBase === "string" ? actualBase.trim().toLowerCase() : "";
  if (!got) {
    return { ok: false, reason: `expectedBase mismatch: runtime build-stamp has no commit (expected ${short(want)})` };
  }
  if (got === want || got.startsWith(want) || want.startsWith(got)) {
    return { ok: true };
  }
  return { ok: false, reason: `expectedBase mismatch: runtime build-stamp is ${short(got)}, expected ${short(want)}` };
}

// Shared by the live bootstrap (before importing any requested code) and the selected sync itself.
function resolveSyncTip(repoRoot, wantTip, ancestors, git = defaultGit) {
  const refuse = (refused) => ({ synced: false, refused });
  const allRefs = [wantTip, ...(Array.isArray(ancestors) ? ancestors.map((a) => String(a ?? "").trim()).filter(Boolean) : [])];
  const resolved = [];
  const seen = new Set();
  for (let i = 0; i < allRefs.length; i++) {
    const ref = allRefs[i];
    let sha;
    try {
      sha = git(repoRoot, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
    } catch (err) {
      return refuse(`${i === 0 ? "requested tip" : "earlier folded tip"} ${ref} is not a known commit (${firstLine(err)})`);
    }
    if (!seen.has(sha)) {
      seen.add(sha);
      resolved.push({ ref, sha });
    }
  }
  const isAncestor = (a, b) => {
    if (a === b) return true;
    try {
      git(repoRoot, "merge-base", "--is-ancestor", a, b);
      return true;
    } catch {
      return false;
    }
  };
  // M2: pick the single folded tip that descends from all others (regardless of request order);
  // refuse only on real divergence where no tip contains all folded work.
  const descendant = resolved.find((cand) => resolved.every((other) => isAncestor(other.sha, cand.sha)));
  if (!descendant) {
    return refuse(`folded tips diverge (${resolved.map((r) => short(r.sha)).join(", ")}); no single tip is a descendant of all folded tips`);
  }
  const tipSha = descendant.sha;
  const isOnMaster = (sha) => {
    for (const ref of ["refs/remotes/origin/master", "refs/heads/master"]) {
      try {
        git(repoRoot, "merge-base", "--is-ancestor", sha, ref);
        return true;
      } catch {}
    }
    return false;
  };
  if (!isOnMaster(tipSha)) {
    return refuse(`requested tip ${descendant.ref} (${short(tipSha)}) is not an ancestor of refs/remotes/origin/master or refs/heads/master`);
  }
  return { tipSha, ancestors: resolved.map(({ sha }) => sha).filter((sha) => sha !== tipSha) };
}

/**
 * idea-2615 / Calm Restarts S3 (RC1, RC4): the runtime starts this child with the stamped checkout as cwd.
 * Acquire sync.lock BEFORE resolving folded tips, reading build-stamp.json, verifying optional expectedBase,
 * and importing the target commit's sync-runtime.mjs. Refuses legacy target publishers that cannot honor
 * expectedBase when requested, and keeps sync.lock held across target dispatch whenever the target supports
 * lock handoff.
 */
export async function runRestartSync(repoRoot, { tip, ancestors, expectedBase = null, env = process.env, git = defaultGit, lockTimeoutMs = 5000 } = {}) {
  if (!tip) {
    const skipped = syncSkipReason(repoRoot, { git });
    if (skipped) return { synced: false, skipped };
    tip = "HEAD";
  }
  const guard = checkDrainGuard("sync-runtime", { vsHome: vsHomeFor(env), env });
  if (!guard.ok) return { synced: false, refused: guard.message };

  const wantExpectedBase = typeof expectedBase === "string" && expectedBase.trim() ? expectedBase.trim() : null;
  if (wantExpectedBase !== null && !EXPECTED_BASE_RE.test(wantExpectedBase)) {
    return { synced: false, refused: `invalid expectedBase ${expectedBase}` };
  }

  const runtimeDir = runtimeDirFor(env);
  let legacyDispatch = null;
  let entered = false;
  let lockedResult;
  try {
    lockedResult = await withFileLock(join(runtimeDir, "sync"), async () => {
      entered = true;
      const selected = resolveSyncTip(repoRoot, tip, ancestors, git);
      if (selected.refused) return selected;

      const rawPrev = readJson(join(runtimeDir, "build-stamp.json"))?.commit ?? null;
      const baseSha = typeof rawPrev === "string" && rawPrev.trim() ? rawPrev.trim() : null;
      if (wantExpectedBase !== null) {
        const check = checkExpectedBase(baseSha, wantExpectedBase);
        if (!check.ok) return { synced: false, refused: check.reason, baseSha, targetSha: selected.tipSha };
      }

      const cache = cacheWorktreesDir(env);
      mkdirSync(cache, { recursive: true });
      const dir = mkdtempSync(join(cache, "bootstrap-"));
      let keepBootstrapDir = false;
      try {
        const stage = join(dir, "source");
        const files = trackedFiles(repoRoot, selected.tipSha, ["server", "runner", "cli", "scripts", "package.json"]);
        stageFromCommit(repoRoot, selected.tipSha, files, stage, join(dir, "index"));
        const sync = await import(pathToFileURL(join(stage, "server", "sync-runtime.mjs")).href);
        const canHonorExpectedBase = sync.SUPPORTS_EXPECTED_BASE === true;
        const canHandoffLock = sync.SUPPORTS_LOCK_HANDOFF === true;
        if (wantExpectedBase !== null && (!canHonorExpectedBase || !canHandoffLock)) {
          return {
            synced: false,
            refused: `legacy target publisher at ${short(selected.tipSha)} cannot honor expectedBase`,
            baseSha,
            targetSha: selected.tipSha,
          };
        }
        if (canHandoffLock) {
          return await sync.runSync({
            repoRoot,
            env,
            tip: selected.tipSha,
            ancestors: selected.ancestors,
            ...(wantExpectedBase !== null ? { expectedBase: wantExpectedBase } : {}),
            lockHeld: true,
          });
        }
        // Legacy target publisher (no expectedBase requested): cannot share sync.lock, so defer
        // invoking it until after withFileLock releases sync.lock.
        keepBootstrapDir = true;
        legacyDispatch = { sync, dir, tipSha: selected.tipSha, ancestors: selected.ancestors };
        return null;
      } finally {
        if (!keepBootstrapDir) rmSync(dir, { recursive: true, force: true });
      }
    }, { timeoutMs: lockTimeoutMs, staleMs: Infinity });
  } catch (err) {
    if (entered) throw err;
    return { synced: false, refused: `another sync holds the runtime lock (${firstLine(err)})` };
  }

  if (legacyDispatch) {
    try {
      return await legacyDispatch.sync.runSync({
        repoRoot,
        env,
        tip: legacyDispatch.tipSha,
        ancestors: legacyDispatch.ancestors,
      });
    } finally {
      rmSync(legacyDispatch.dir, { recursive: true, force: true });
    }
  }
  return lockedResult;
}

export function runSync({
  repoRoot = rootDir, env = process.env, force = false, noBuild = false, dryRun = false, lockTimeoutMs = 5000,
  git = defaultGit, build = viteBuild, log = (line) => console.log(line), now = Date.now, ignoreDrain = false, logVs = null,
  tip = null, ancestors = [], expectedBase = null, lockHeld = false, ensureDeps = ensureMainNodeModules,
} = {}) {
  const wantTip = typeof tip === "string" && tip.trim() ? tip.trim() : null;
  const wantExpectedBase = typeof expectedBase === "string" && expectedBase.trim() ? expectedBase.trim() : null;
  const refuse = (why, extra = {}) => {
    log(`[sync-runtime] refused: ${why}; the live runtime is unchanged`);
    return { synced: false, refused: why, ...extra };
  };
  // `npm run build` runs vite and then this script: the dist it just wrote is the build of the current tree.
  const postBuild = !dryRun && !wantTip && env.npm_lifecycle_event === "build";
  // Solid916: vite can exit 0 and write nothing (top-level await in vite.config.ts's import graph); never stamp or sync that.
  // Solid922: `npm run build` runs `sync-runtime.mjs --clear-dist-index` right before vite, so an index.html here was written
  // by this build, never a leftover from an earlier one. Solid936 M2: checked before any git call (HEAD is needed only for
  // the .vs-build.json stamp), so an empty build refuses without running git at all.
  if (postBuild && !existsSync(distIndexPath(repoRoot))) {
    return refuse(`${EMPTY_BUILD_ERROR}; check vite.config.ts and the server modules it imports for a top-level await`);
  }
  let head = null;
  try { head = git(repoRoot, "rev-parse", "HEAD"); } catch {}
  const graph = importGraph(repoRoot);
  const runtimeDir = runtimeDirFor(env);
  // The runtime dir is created only once the git and drain guards and the --no-build check have passed (the sync lock or
  // syncRuntimeDir, whichever runs first); a failed vite build still leaves the empty dir the lock made.
  if (postBuild && head) { try { writeDistStamp(repoRoot, head, git, graph); } catch {} }

  if (wantExpectedBase !== null && !EXPECTED_BASE_RE.test(wantExpectedBase)) {
    return refuse(`invalid expectedBase ${expectedBase}`);
  }

  // idea-1406 (Hub4 binding constraints):
  // - When a specific `tip` is requested, NEVER checkout, reset, or fast-forward the shared main checkout (other lanes
  //   keep dirty docs/files there). Build ONLY from a clean detached worktree under ~/.cache.
  // - For folded requests (`ancestors`), refuse if any earlier folded tip is not an ancestor of `tip`.
  if (!wantTip) {
    const skip = syncSkipReason(repoRoot, { force, git });
    if (skip) {
      log(`[sync-runtime] skipped: ${skip} (use --force or VIBESQUAD_SYNC_FORCE=1)`);
      return { synced: false, skipped: skip };
    }
  }

  // idea-197: a sync while a `vs restart` waits on a coordinated drain swaps live runtime files under that restart (and the
  // runner supervisor restarts on runner changes). Refuse until the restart goes through or the D2 window ends; --force
  // covers the git guard only; the owner's --ignore-drain / VIBESQUAD_IGNORE_DRAIN=1 goes ahead and logs one
  // restart-feedback line. A dry run copies nothing and still reports.
  let drainOverride = null;
  if (!dryRun) {
    const g = checkDrainGuard("sync-runtime", { vsHome: vsHomeFor(env), env, override: ignoreDrain, now: now(), ...(logVs ? { logVs } : {}) });
    if (!g.ok) {
      log(`[sync-runtime] ${g.message} The live runtime is unchanged.`);
      return { synced: false, refused: g.message, drainPending: true };
    }
    if (g.overridden) {
      log(`[sync-runtime] ${g.note}`);
      drainOverride = { logged: g.logged.ok === true, text: g.text };
    }
  }

  const body = () => {
    // Calm Restarts S3 (RC1, RC4): resolve folded tips, read build-stamp.json, and verify optional
    // expectedBase once under sync.lock so (baseSha, targetSha) cannot drift between checks and publish.
    let tipSha = null;
    if (wantTip) {
      const selected = resolveSyncTip(repoRoot, wantTip, ancestors, git);
      if (selected.refused) return refuse(selected.refused);
      tipSha = selected.tipSha;
    } else {
      try { head = git(repoRoot, "rev-parse", "HEAD"); } catch {}
    }
    const targetSha = tipSha ?? head ?? null;
    const rawPrev = readJson(join(runtimeDir, "build-stamp.json"))?.commit ?? null;
    const baseSha = typeof rawPrev === "string" && rawPrev.trim() ? rawPrev.trim() : null;
    const at = new Date(now()).toISOString();

    if (wantExpectedBase !== null) {
      const check = checkExpectedBase(baseSha, wantExpectedBase);
      if (!check.ok) return refuse(check.reason, { baseSha, targetSha });
    }

    if (dryRun) {
      const live = liveNeedsSince(repoRoot, baseSha, targetSha, { git, graph });
      const dist = distStatus(repoRoot, targetSha, { git, graph });
      const range = `${baseSha ? short(baseSha) : "?"}..${short(targetSha) || "?"}`;
      if (tipSha) log(`[sync-runtime] dry run: would build tip ${short(tipSha)} in a clean worktree under ${cacheWorktreesDir(env)}`);
      log("[sync-runtime] dry run: nothing copied or built");
      const pending = restartDebt(repoRoot, runtimeDir, env, live, at, { git });
      report({ log, range, live, built: false, dist, pending, dryRun: true });
      return { synced: false, dryRun: true, baseSha, targetSha, live, dist, pending };
    }

    if (targetSha) {
      try {
        const result = ensureDeps({ repoRoot, commit: targetSha, env, logger: log });
        if (result?.error) throw new Error(result.error);
      } catch (err) {
        return refuse(`dependency sync failed for ${short(targetSha)}: ${firstLine(err)}`, { baseSha, targetSha });
      }
    }

    if (tipSha) {
      const cacheBase = cacheWorktreesDir(env);
      mkdirSync(cacheBase, { recursive: true });
      // L1: clean up any leaked tip-* / bootstrap-* dirs left behind by an earlier SIGTERM/SIGKILL before adding a new one.
      pruneStaleTipWorktrees(repoRoot, cacheBase, git, { log, env });
      const wtDir = join(cacheBase, `tip-${short(tipSha)}-${process.pid}-${randomBytes(4).toString("hex")}`);
      try {
        git(repoRoot, "worktree", "add", "--detach", "--force", wtDir, tipSha);
      } catch (err) {
        removeTempWorktree(repoRoot, wtDir, git, { log, env });
        return refuse(`cannot create clean worktree for tip ${short(tipSha)} under ${cacheBase} (${firstLine(err)})`, { baseSha, targetSha });
      }
      try {
        linkNodeModules(repoRoot, wtDir);
        const warnings = [];
        // L2: another worktree can sync a different lock after we release the dependency lock.
        const tipLock = join(wtDir, "package-lock.json");
        if (existsSync(tipLock) && !installedLockMatches({ repoRoot, lockfileText: readFileSync(tipLock, "utf8") })) {
          const warnMsg = `package-lock.json at tip ${short(tipSha)} differs from installed shared node_modules`;
          warnings.push(warnMsg);
          log(`[sync-runtime] WARNING: ${warnMsg}`);
        }
        const wtGraph = importGraph(wtDir);
        const live = liveNeedsSince(repoRoot, baseSha, tipSha, { git, graph: wtGraph });
        const dist = distStatus(wtDir, tipSha, { git, graph: wtGraph });
        const range = `${baseSha ? short(baseSha) : "?"}..${short(tipSha)}`;
        let built = false;
        if (dist.stale) {
          if (noBuild) return refuse(`dist is stale (${dist.reason}) and --no-build was given`, { baseSha, targetSha, live, dist });
          log(`[sync-runtime] building tip ${short(tipSha)} in clean worktree ${wtDir}: ${dist.reason}`);
          const b = build(wtDir);
          if (!b?.ok) return refuse(`dist is stale (${dist.reason}) and the build failed: ${b?.error ?? "unknown error"}`, { baseSha, targetSha, live, dist });
          try { writeDistStamp(wtDir, tipSha, git, wtGraph); } catch {}
          built = true;
        }

        const res = syncRuntimeDir(repoRoot, { env, commit: tipSha, builtFrom: wtDir, now });
        if (!res.synced) return refuse(`${res.error ?? "copy failed"}; build-stamp.json not advanced`, { baseSha, targetSha, live, dist });
        const gone = res.pruned?.length ? `, removed ${res.pruned.length} file(s) no longer tracked: ${res.pruned.slice(0, 5).join(" ")}${res.pruned.length > 5 ? ` +${res.pruned.length - 5} more` : ""}` : "";
        log(`[sync-runtime] synced ${res.runtimeDir} (${short(res.commit)}, clean worktree under ${cacheBase}${gone})`);

        const pending = restartDebt(repoRoot, runtimeDir, env, live, at, { git });
        try {
          writeFileSync(join(runtimeDir, LIVE_NEEDS_FILE), JSON.stringify({ at, from: baseSha, to: tipSha, live, pending }, null, 2), "utf8");
        } catch {}
        report({ log, range, live, built, dist, pending });
        return { ...res, baseSha, targetSha: res.commit ?? tipSha, built, live, dist, pending, worktreeDir: wtDir, ...(warnings.length ? { warnings } : {}), ...(drainOverride ? { drainOverride } : {}) };
      } finally {
        removeTempWorktree(repoRoot, wtDir, git, { log, env });
      }
    }

    const live = liveNeedsSince(repoRoot, baseSha, head, { git, graph });
    const dist = distStatus(repoRoot, head, { git, graph });
    const range = `${baseSha ? short(baseSha) : "?"}..${short(head) || "?"}`;

    let built = false;
    if (dist.stale) {
      if (noBuild) return refuse(`dist is stale (${dist.reason}) and --no-build was given`, { baseSha, targetSha, live, dist });
      log(`[sync-runtime] building: ${dist.reason}`);
      const b = build(repoRoot);
      if (!b?.ok) return refuse(`dist is stale (${dist.reason}) and the build failed: ${b?.error ?? "unknown error"}`, { baseSha, targetSha, live, dist });
      // Solid928 M1: the dist check above runs without Git HEAD too; HEAD is needed only for the .vs-build.json stamp.
    if (head) { try { writeDistStamp(repoRoot, head, git, graph); } catch {} }
      built = true;
    }

    const res = syncRuntimeDir(repoRoot, { env, commit: head, now });
    if (!res.synced) return refuse(`${res.error ?? "copy failed"}; build-stamp.json not advanced`, { baseSha, targetSha, live, dist });
    const gone = res.pruned?.length ? `, removed ${res.pruned.length} file(s) no longer tracked: ${res.pruned.slice(0, 5).join(" ")}${res.pruned.length > 5 ? ` +${res.pruned.length - 5} more` : ""}` : "";
    log(`[sync-runtime] synced ${res.runtimeDir} (${short(res.commit)}, git-tracked files only${gone})`);

    // Restart debt survives later syncs (a docs merge after a server merge) until a `vs restart` that started after it.
    const pending = restartDebt(repoRoot, runtimeDir, env, live, at, { git });
    try {
      writeFileSync(join(runtimeDir, LIVE_NEEDS_FILE), JSON.stringify({ at, from: baseSha, to: head, live, pending }, null, 2), "utf8");
    } catch {}
    report({ log, range, live, built, dist, pending });
    return { ...res, baseSha, targetSha: res.commit ?? head, built, live, dist, pending, ...(drainOverride ? { drainOverride } : {}) };
  };

  if (dryRun || lockHeld) return body();
  // --no-build with a stale dist is refused before the lock: the lock file lives in the runtime dir and would create it.
  if (noBuild && !wantTip) {
    const early = distStatus(repoRoot, head, { git, graph });
    if (early.stale) return refuse(`dist is stale (${early.reason}) and --no-build was given`, { dist: early });
  }
  let entered = false;
  try {
    // Never reap a live holder during a dependency lock wait, npm ci or vite build.
    return withFileLockSync(join(runtimeDir, "sync"), () => { entered = true; return body(); }, { timeoutMs: lockTimeoutMs, staleMs: Infinity });
  } catch (err) {
    if (entered) throw err;
    return refuse(`another sync holds the runtime lock (${firstLine(err)})`);
  }
}

function report({ log, range, live, built, dist, pending, dryRun = false }) {
  const needs = new Set(Object.keys(live.needs));
  if (built || (dryRun && dist.stale)) needs.add("build").add("frontend-reload");
  if (pending["server-restart"]?.length) needs.add("server-restart");
  if (pending["runner-restart"]?.length) needs.add("runner-restart");
  const parts = [...needs].sort().map((n) => {
    if (n === "build") return dryRun && dist.stale ? `build (would build: ${dist.reason})` : built ? "build (applied)" : `build (${dist.reason})`;
    if ((n === "server-restart" || n === "runner-restart") && pending[n]?.length) return `${n} (pending since ${pending[n][0].commit}: ${ACTION[n]})`;
    return `${n} (${ACTION[n]})`;
  });
  log(`[sync-runtime] live-needs ${range}: ${parts.length ? parts.join(", ") : "none"}`);
  if (live.runnerRestartTrimmed?.trimmed) {
    log(`[sync-runtime] downgraded runner-restart to none: ${live.runnerRestartTrimmed.reason}`);
  }
  if (live.note) log(`[sync-runtime] note: ${live.note}`);
  if (live.undeclared.length) {
    const shown = live.undeclared.slice(0, 10).map((u) => `${u.commit}=${u.inferred.join("+") || "none"}`).join(" ");
    log(`[sync-runtime] undeclared (no valid ${LIVE_NEEDS_TRAILER} trailer, inferred from paths): ${shown}${live.undeclared.length > 10 ? ` +${live.undeclared.length - 10} more` : ""}`);
  }
  for (const u of live.unknown) log(`[sync-runtime] unknown ${LIVE_NEEDS_TRAILER} value "${u.value}" in ${u.commit} (valid: none, ${LIVE_NEEDS.join(", ")})`);
}

const FLAGS = ["--force", "--no-build", "--dry-run", DRAIN_OVERRIDE_FLAG];
export const SYNC_RESULT_ENV = "VIBESQUAD_SYNC_RESULT";

export function parseSyncArgv(argv) {
  let force = false;
  let noBuild = false;
  let dryRun = false;
  let ignoreDrain = false;
  let tip = null;
  let expectedBase = null;
  const ancestors = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") force = true;
    else if (a === "--no-build") noBuild = true;
    else if (a === "--dry-run") dryRun = true;
    else if (a === DRAIN_OVERRIDE_FLAG) ignoreDrain = true;
    else if (a === "--tip") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) return { error: "--tip requires a commit or ref" };
      tip = v;
    } else if (a.startsWith("--tip=")) {
      const v = a.slice("--tip=".length);
      if (!v || v.startsWith("-")) return { error: "--tip requires a commit or ref" };
      tip = v;
    } else if (a === "--require-ancestor") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) return { error: "--require-ancestor requires a commit or ref" };
      ancestors.push(v);
    } else if (a.startsWith("--require-ancestor=")) {
      const v = a.slice("--require-ancestor=".length);
      if (!v || v.startsWith("-")) return { error: "--require-ancestor requires a commit or ref" };
      ancestors.push(v);
    } else if (a === "--expected-base") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) return { error: "--expected-base requires a commit sha" };
      expectedBase = v;
    } else if (a.startsWith("--expected-base=")) {
      const v = a.slice("--expected-base=".length);
      if (!v || v.startsWith("-")) return { error: "--expected-base requires a commit sha" };
      expectedBase = v;
    } else {
      return { error: `unknown flag ${a} (known: ${[...FLAGS, "--tip <ref>", "--require-ancestor <ref>", "--expected-base <sha>"].join(" ")})` };
    }
  }
  return { force, noBuild, dryRun, ignoreDrain, tip, ancestors, expectedBase };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const argv = process.argv.slice(2);
  const parsed = argv.length === 1 && argv[0] === "--clear-dist-index" ? { clearDistIndex: true } : parseSyncArgv(argv);
  if (parsed.clearDistIndex) {
    // `npm run build`'s pre-vite step (Solid922): npm runs scripts from the package root, so cwd is the repo being built.
    clearDistIndex(process.cwd());
  } else if (parsed.error) {
    console.error(`[sync-runtime] ${parsed.error}`);
    process.exitCode = 2;
  } else {
    const res = runSync({
      force: parsed.force || process.env.VIBESQUAD_SYNC_FORCE === "1",
      noBuild: parsed.noBuild,
      dryRun: parsed.dryRun,
      ignoreDrain: parsed.ignoreDrain || drainOverrideRequested(argv),
      tip: parsed.tip,
      ancestors: parsed.ancestors,
      expectedBase: parsed.expectedBase,
    });
    finishSync(res);
  }
}

export function finishSync(res) {
  if (res?.refused) process.exitCode = 1;
  // idea-398 / Calm Restarts S3: the restart-request loop runs this script and reads the outcome here instead of parsing log lines.
  const out = process.env[SYNC_RESULT_ENV];
  if (out) {
    const {
      synced = false,
      skipped = null,
      refused = null,
      commit = null,
      baseSha = null,
      targetSha = commit ?? null,
      built = false,
      live = null,
      pending = null,
      warnings,
    } = res ?? {};
    try {
      writeFileSync(
        out,
        JSON.stringify({
          synced,
          skipped,
          refused,
          commit,
          baseSha,
          targetSha,
          built,
          ...(live !== null ? { live } : {}),
          ...(pending !== null ? { pending } : {}),
          ...(warnings?.length ? { warnings } : {}),
        }),
        "utf8",
      );
    } catch {}
  }
}
