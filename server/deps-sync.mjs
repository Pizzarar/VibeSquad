// Shared by runtime sync and managed worktrees. Only npm's disposable staging tree ever sees npm ci.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withFileLockSync } from "./file-lock.mjs";
import { underTestRunner } from "./test-guard.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const stamp = ".vs-lock-sha256";
const pending = ".vs-deps-incomplete";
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

function matchesPackages(repoRoot, packages) {
  const installed = json(join(repoRoot, "node_modules", hiddenLock))?.packages;
  return !!installed && !!packages && Object.entries(packages).every(([path, pkg]) =>
    !path || pkg.link || (installed[path] && installed[path].version === pkg.version &&
      statSync(join(repoRoot, safePath(path)), { throwIfNoEntry: false })?.isDirectory()));
}

export function installedLockMatches({ repoRoot, lockfileText }) {
  const dir = join(repoRoot, "node_modules");
  if (info(join(dir, pending))) return false;
  const current = read(join(dir, stamp));
  return current === null ? matchesPackages(repoRoot, JSON.parse(lockfileText).packages) : current.trim() === hash(lockfileText);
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

function samePackage(src, dest) {
  const next = json(join(src, "package.json"));
  const old = json(join(dest, "package.json"));
  return !!next?.version && next.version === old?.version && next.name === old.name;
}

function replaceEntry(src, dest, workspace, shim) {
  const existing = info(dest);
  const next = info(src);
  if (workspace) {
    if (existing?.isSymbolicLink() && resolve(dirname(dest), readlinkSync(dest)) === workspace) return;
  } else if (shim) {
    if (existing?.isSymbolicLink() && next.isSymbolicLink() && readlinkSync(src) === readlinkSync(dest)) return;
    if (existing?.isFile() && next.isFile() && readFileSync(src).equals(readFileSync(dest))) return;
  } else if (existing?.isDirectory() && next.isDirectory() && samePackage(src, dest)) return;

  const tmp = join(dirname(dest), `.vs-new-${randomUUID()}`);
  const old = join(dirname(dest), `.vs-old-${randomUUID()}`);
  try {
    if (workspace) symlinkSync(workspace, tmp, "junction");
    else cpSync(src, tmp, { recursive: true, verbatimSymlinks: true });
    if (existing) renameSync(dest, old);
    try { renameSync(tmp, dest); }
    catch (err) {
      if (existing) renameSync(old, dest);
      throw err;
    }
    if (existing) discard(old);
  } finally {
    discard(tmp);
  }
}

function merge(stage, repoRoot, packages) {
  const src = join(stage, "node_modules");
  const dest = join(repoRoot, "node_modules");
  const lock = readFileSync(join(src, hiddenLock), "utf8");
  function visit(from, to, group = "") {
    mkdirSync(to, { recursive: true });
    // Never sweep or copy through a scope symlink into another tree.
    if (!info(to).isDirectory()) throw new Error(`Expected real dependency directory: ${to}`);
    for (const name of readdirSync(to)) {
      if (name.startsWith(".vs-old-")) discard(join(to, name));
    }
    for (const name of readdirSync(from)) {
      if (name === hiddenLock || name.startsWith(".vs-")) continue;
      const source = join(from, name);
      const target = join(to, name);
      if (!group && (name === ".bin" || name.startsWith("@"))) {
        if (!info(source).isDirectory()) throw new Error(`Invalid dependency group: ${name}`);
        visit(source, target, name);
      } else {
        const pkg = packages[["node_modules", group, name].filter(Boolean).join("/")];
        const workspace = pkg?.link ? resolve(repoRoot, safePath(pkg.resolved)) : null;
        replaceEntry(source, target, workspace, group === ".bin");
      }
    }
  }

  mkdirSync(dest, { recursive: true });
  if (!info(dest).isDirectory()) throw new Error(`Expected real dependency directory: ${dest}`);
  // Invalidate the previous digest before the first swap. An interrupted merge must not pass
  // either the old stamp check or the hidden-lock fallback on retry.
  atomicWrite(dest, pending, "1");
  rmSync(join(dest, stamp), { force: true });
  visit(src, dest);
  atomicWrite(dest, hiddenLock, lock);
  rmSync(join(dest, pending));
}

export function ensureMainNodeModules({
  repoRoot, commit, sourceDir, env = process.env, git = gitFile, install = (stage) => npmCi(stage, env),
  lockDir, logger = console.warn,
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
  const testing = underTestRunner(env) || underTestRunner();
  const cache = lockDir ?? join(testing ? env.VS_TEST_TMPDIR || env.TMPDIR || tmpdir() : join(homedir(), ".cache"), "vibesquad-deps");
  const root = realpathSync(repoRoot);
  mkdirSync(cache, { recursive: true });
  const rel = relative(root, realpathSync(cache));
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw new Error("Dependency cache must be outside the checkout");
  return withFileLockSync(join(cache, hash(root)), (lock) => {
    if (stamped(dir, digest)) return current;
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
  }, { timeoutMs: 16 * 60_000, staleMs: Infinity }); // reap dead PIDs only, never a slow live npm ci
}
