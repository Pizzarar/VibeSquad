// Shared by runtime sync and managed worktrees. Only npm's disposable staging tree ever sees npm ci.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { currentHeldLock, withFileLock, withFileLockSync } from "./file-lock.mjs";
import { underTestRunner } from "./test-guard.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const stamp = ".vs-lock-sha256";
const pending = ".vs-deps-incomplete";
export const DEPS_INCOMPLETE_MARKER = pending;
export const MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS = 30_000;
const hiddenLock = ".package-lock.json";
const info = (file) => lstatSync(file, { throwIfNoEntry: false });

function read(file) {
  try { return readFileSync(file, "utf8"); }
  catch (err) { if (err.code === "ENOENT") return null; throw err; }
}

function json(file) {
  try { return JSON.parse(read(file)); }
  catch (err) { if (err instanceof SyntaxError) return null; throw err; }
}

function safePath(path) {
  if (!path || /[\\:]/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Invalid dependency path: ${path}`);
  }
  return path;
}

function stamped(dir, digest) {
  return read(join(dir, stamp))?.trim() === digest && !info(join(dir, pending));
}

function sameLockEntry(installed, target) {
  return !!installed && !!target && typeof target.version === "string" &&
    installed.version === target.version && installed.resolved === target.resolved &&
    installed.integrity === target.integrity;
}

function platformExcludesPackage(entry, libc, platform = process.platform, arch = process.arch) {
  function excludes(values, current) {
    return Array.isArray(values) && (values.includes(`!${current}`) ||
      (!values.includes(current) && values.some((value) => !value.startsWith("!"))));
  }
  return excludes(entry.os, platform) || excludes(entry.cpu, arch) ||
    (platform === "linux" && libc !== null && excludes(entry.libc, libc));
}

function nestedPackages(packages) {
  const groups = new Map();
  for (const [path, entry] of Object.entries(packages ?? {})) {
    if (!path.startsWith("node_modules/")) continue;
    const nested = path.indexOf("/node_modules/", "node_modules/".length);
    if (nested === -1) continue;
    const parent = path.slice(0, nested);
    if (!groups.has(parent)) groups.set(parent, new Map());
    groups.get(parent).set(path, entry);
  }
  return groups;
}

function matchesPackages(repoRoot, packages, libc = null) {
  const installed = json(join(repoRoot, "node_modules", hiddenLock))?.packages;
  if (!installed || !packages) return false;
  if (process.platform === "linux") {
    libc ??= process.report?.getReport?.()?.header?.glibcVersionRuntime ? "glibc" : "musl";
  }
  for (const [parent, entries] of nestedPackages(installed)) {
    if (packages[parent] && [...entries.keys()].some((path) => !packages[path])) return false;
  }
  return Object.entries(packages).every(([path, pkg]) => {
    if (!path || pkg.link) return true;
    const dir = join(repoRoot, safePath(path));
    if (pkg.optional === true && platformExcludesPackage(pkg, libc) && !info(dir)) {
      return !installed[path] || sameLockEntry(installed[path], pkg);
    }
    return sameLockEntry(installed[path], pkg) && statSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
      (pkg.optional !== true || json(join(dir, "package.json"))?.version === pkg.version);
  });
}

export function installedLockMatches({ repoRoot, lockfileText, libc }) {
  const dir = join(repoRoot, "node_modules");
  if (info(join(dir, pending))) return false;
  const current = read(join(dir, stamp));
  return current === null ? matchesPackages(repoRoot, JSON.parse(lockfileText).packages, libc) : current.trim() === hash(lockfileText);
}

function gitFile(repoRoot, ...args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
}

function npmCi(stage, env) {
  // Worktree creation can read an unreviewed branch or archived WIP. Never execute its lifecycle hooks.
  const args = ["ci", "--prefer-offline", "--no-audit", "--no-fund", "--ignore-scripts"];
  const windows = process.platform === "win32";
  execFileSync(windows ? "cmd.exe" : "npm", windows ? ["/d", "/s", "/c", "npm.cmd", ...args] : args, {
    cwd: stage, env: { ...process.env, ...env }, windowsHide: true, timeout: 15 * 60_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

function atomicWrite(dir, name, text) {
  const tmp = join(dir, `.vs-new-lock-${randomUUID()}`);
  try {
    writeFileSync(tmp, text, { flag: "wx" });
    renameSync(tmp, join(dir, name));
  } finally {
    rmSync(tmp, { force: true });
  }
}

function discard(path) {
  try { rmSync(path, { recursive: true, force: true }); } catch {} // open handles on Windows
}

const sharingBackoff = [20, 40];
const sharingWait = new Int32Array(new SharedArrayBuffer(4));
const isSharingError = (err) => err.code === "EPERM" || err.code === "EBUSY";

function renameWithSharingRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return renameSync(from, to); }
    catch (err) {
      if (!isSharingError(err) || attempt === sharingBackoff.length) throw err;
      Atomics.wait(sharingWait, 0, 0, sharingBackoff[attempt]);
    }
  }
}

class DependencyInUseError extends Error {
  constructor(path, cause) {
    super(`Cannot move installed dependency ${path} (${cause.code}). Stop the running VibeSquad server and runner, then retry the dependency upgrade.`, { cause });
    this.code = cause.code;
  }
}

function samePackage(src, dest) {
  const next = json(join(src, "package.json"));
  const old = json(join(dest, "package.json"));
  return !!next?.version && next.version === old?.version && next.name === old.name;
}

function replaceEntry(src, dest, workspace, shim, sameLock, journal) {
  const existing = info(dest);
  const next = info(src);
  if (workspace) {
    if (existing?.isSymbolicLink() && resolve(dirname(dest), readlinkSync(dest)) === workspace) return;
  } else if (shim) {
    if (existing?.isSymbolicLink() && next.isSymbolicLink() && readlinkSync(src) === readlinkSync(dest)) return;
    if (existing?.isFile() && next.isFile() && readFileSync(src).equals(readFileSync(dest))) return;
  } else if (sameLock && existing?.isDirectory() && next.isDirectory() && samePackage(src, dest)) return;

  const tmp = join(dirname(dest), `.vs-new-${randomUUID()}`);
  const old = join(dirname(dest), `.vs-old-${randomUUID()}`);
  try {
    if (workspace) symlinkSync(workspace, tmp, "junction");
    else cpSync(src, tmp, { recursive: true, verbatimSymlinks: true });
    if (existing) {
      try { renameWithSharingRetry(dest, old); }
      catch (err) {
        if (!isSharingError(err)) throw err;
        throw new DependencyInUseError(dest, err);
      }
    }
    try { renameSync(tmp, dest); }
    catch (err) {
      if (existing) renameWithSharingRetry(old, dest);
      throw err;
    }
    if (existing) journal.disposable.push(old);
    journal.undo.push(() => {
      renameWithSharingRetry(dest, tmp);
      if (existing) renameWithSharingRetry(old, dest);
      discard(tmp);
    });
  } finally {
    discard(tmp);
  }
}

function merge(stage, repoRoot, packages) {
  const src = join(stage, "node_modules");
  const dest = join(repoRoot, "node_modules");
  const lock = readFileSync(join(src, hiddenLock), "utf8");
  const staged = JSON.parse(lock)?.packages;
  const installed = info(join(dest, pending)) ? null : json(join(dest, hiddenLock))?.packages;
  const stagedNested = nestedPackages(staged);
  const installedNested = nestedPackages(installed);
  const journal = { undo: [], disposable: [] };

  function sameTree(path) {
    if (!sameLockEntry(installed?.[path], packages[path]) ||
        !sameLockEntry(installed[path], staged?.[path])) return false;
    const next = stagedNested.get(path);
    const old = installedNested.get(path);
    if (next?.size !== old?.size) return false;
    if (!next) return !info(join(dest, path.slice("node_modules/".length), "node_modules"));
    return [...next].every(([nested, entry]) => sameLockEntry(old.get(nested), packages[nested]) &&
      sameLockEntry(old.get(nested), entry) &&
      statSync(join(repoRoot, safePath(nested)), { throwIfNoEntry: false })?.isDirectory());
  }

  function visit(from, to, group = "") {
    if (mkdirSync(to, { recursive: true })) journal.undo.push(() => rmdirSync(to));
    // Never sweep or copy through a scope symlink into another tree.
    if (!info(to).isDirectory()) throw new Error(`Expected real dependency directory: ${to}`);
    for (const name of readdirSync(to)) {
      if (name.startsWith(".vs-old-")) journal.disposable.push(join(to, name));
    }
    for (const name of readdirSync(from)) {
      if (name === hiddenLock || name.startsWith(".vs-")) continue;
      const source = join(from, name);
      const target = join(to, name);
      if (!group && (name === ".bin" || name.startsWith("@"))) {
        if (!info(source).isDirectory()) throw new Error(`Invalid dependency group: ${name}`);
        visit(source, target, name);
      } else {
        const path = ["node_modules", group, name].filter(Boolean).join("/");
        const pkg = packages[path];
        const workspace = pkg?.link ? resolve(repoRoot, safePath(pkg.resolved)) : null;
        const shim = group === ".bin";
        replaceEntry(source, target, workspace, shim, !workspace && !shim && sameTree(path), journal);
      }
    }
  }

  const createdDest = mkdirSync(dest, { recursive: true });
  if (!info(dest).isDirectory()) throw new Error(`Expected real dependency directory: ${dest}`);
  // The marker disables both lock checks until the upgrade or rollback is complete.
  const marker = join(dest, pending);
  const wasIncomplete = info(marker);
  if (!wasIncomplete) atomicWrite(dest, pending, "1");
  try { visit(src, dest); }
  catch (err) {
    if (err instanceof DependencyInUseError) {
      try {
        for (const undo of journal.undo.reverse()) undo();
        if (!wasIncomplete) rmSync(marker);
        if (createdDest) rmdirSync(dest);
      } catch (rollbackError) {
        throw new Error(`${err.message} Rollback failed: ${rollbackError.message}`, { cause: err });
      }
    } else {
      rmSync(join(dest, stamp), { force: true });
      for (const path of journal.disposable) discard(path);
    }
    throw err;
  }
  rmSync(join(dest, stamp), { force: true });
  atomicWrite(dest, hiddenLock, lock);
  rmSync(marker);
  for (const path of journal.disposable) discard(path);
}

function resolveDepsCacheDir({ repoRoot, env = process.env, lockDir }) {
  const testing = underTestRunner(env) || underTestRunner();
  const cache = lockDir ?? join(testing ? env.VS_TEST_TMPDIR || env.TMPDIR || tmpdir() : join(homedir(), ".cache"), "vibesquad-deps");
  const root = realpathSync(repoRoot);
  mkdirSync(cache, { recursive: true });
  const rel = relative(root, realpathSync(cache));
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw new Error("Dependency cache must be outside the checkout");
  return { cache, lockPath: join(cache, hash(root)) };
}

/**
 * Run `fn(lock)` under the same per-repo dependency lock that `ensureMainNodeModules` holds.
 * Re-entrant within the same async execution context (no deadlock if a caller already holds the lock),
 * and bounded by `timeoutMs` with `staleMs: Infinity` (reaps dead PIDs only, never a live npm ci).
 */
export function withMainDepsLock(repoRoot, fn, { env = process.env, lockDir, timeoutMs = MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS, staleMs = Infinity } = {}) {
  const { lockPath } = resolveDepsCacheDir({ repoRoot, env, lockDir });
  const held = currentHeldLock(lockPath);
  if (held) return fn(held);
  return withFileLockSync(lockPath, fn, { timeoutMs, staleMs, checkProcessStart: true });
}

/**
 * Async variant of `withMainDepsLock` for server request/loop paths (Solid245 L4):
 * waits via `withFileLock` (`setTimeout` polling) so a contended lock never freezes the event loop.
 */
export function withMainDepsLockAsync(repoRoot, fn, { env = process.env, lockDir, timeoutMs = MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS, staleMs = Infinity } = {}) {
  const { lockPath } = resolveDepsCacheDir({ repoRoot, env, lockDir });
  const held = currentHeldLock(lockPath);
  if (held) return Promise.resolve().then(() => fn(held));
  return withFileLock(lockPath, fn, { timeoutMs, staleMs, checkProcessStart: true });
}

export function ensureMainNodeModules({
  repoRoot, commit, sourceDir, env = process.env, git = gitFile, install = (stage) => npmCi(stage, env),
  lockDir, logger = console.warn, allowSync,
}) {
  const manifest = (path) => sourceDir || !commit
    ? read(join(sourceDir || repoRoot, path))
    : git(repoRoot, "show", `${commit}:${path}`);
  let text;
  try { text = manifest("package-lock.json"); }
  catch (err) {
    if (sourceDir || !commit || git(repoRoot, "ls-tree", "--name-only", commit, "--", "package-lock.json").trim()) throw err;
  }
  if (text == null) return { status: "no-lockfile" };
  const digest = hash(text);
  const dir = join(repoRoot, "node_modules");
  const current = { status: "up-to-date" };
  if (stamped(dir, digest)) return current;
  if (info(dir)?.isSymbolicLink()) throw new Error("Dependency sync requires the main checkout");
  const { packages } = JSON.parse(text);
  if (!packages) throw new Error("Expected package-lock.json with a packages map");
  const { cache } = resolveDepsCacheDir({ repoRoot, env, lockDir });
  return withMainDepsLock(repoRoot, (lock) => {
    if (stamped(dir, digest)) return current;
    if (allowSync && !allowSync(text)) return { status: "skipped" };
    if (!info(join(dir, stamp)) && !info(join(dir, pending)) && matchesPackages(repoRoot, packages)) {
      lock.assertOwned();
      atomicWrite(dir, stamp, digest);
      return current;
    }
    const stage = mkdtempSync(join(cache, "stage-"));
    try {
      writeFileSync(join(stage, "package-lock.json"), text);
      const files = new Set(["package.json"]);
      for (const pkg of Object.values(packages)) {
        if (pkg.link) files.add(`${safePath(pkg.resolved)}/package.json`);
      }
      for (const path of files) {
        const file = join(stage, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, manifest(path));
      }
      const result = install(stage);
      if (result?.error) throw result.error;
      if (result?.status != null && result.status !== 0) throw new Error(`npm ci exited with status ${result.status}`);
      lock.assertOwned();
      // The default ref may have advanced while npm prepared the staged tree.
      if (allowSync && !allowSync(text)) return { status: "skipped" };
      try { merge(stage, repoRoot, packages); }
      catch (err) {
        logger(`Shared dependency merge failed: ${err.message}`);
        throw err;
      }
      lock.assertOwned();
      atomicWrite(dir, stamp, digest);
      return { status: "synced" };
    } finally {
      discard(stage);
    }
  }, { env, lockDir, timeoutMs: 20 * 60_000, staleMs: Infinity }); // reap dead PIDs only, never a slow live npm ci
}
