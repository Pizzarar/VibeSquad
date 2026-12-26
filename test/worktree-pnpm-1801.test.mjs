// idea-1801: pnpm repos get a real (background) install in a new worktree, never a node_modules junction.
import "./setup/worktree-runner.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createManagedWorktree, isPnpmRepo, removeSweptWorktree } from "../server/team-worktrees.mjs";

const base = tmpdir();
let n = 0;
function mkRepo(files) {
  const root = join(base, `t${process.pid}-${++n}`);
  const repo = join(root, "repo");
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  const g = (...a) => execFileSync(existsSync("/usr/bin/git") ? "/usr/bin/git" : "git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, stdio: "pipe" });
  g("init", "-q", "-b", "master");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  for (const f of files) writeFileSync(join(repo, f), "x\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  return { root, repo, env: { VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary"), HOME: root } };
}
const cleanup = (root) => rmSync(root, { recursive: true, force: true });

test("pnpm workspace: no junction, install invoked with the shared store env", () => {
  const { root, repo, env } = mkRepo(["pnpm-workspace.yaml", "pnpm-lock.yaml"]);
  try {
    const calls = [];
    const r = createManagedWorktree(repo, "u1", { env, baseRef: "master", warn: () => {}, pnpmInstall: (a) => (calls.push(a), { started: true, note: "bg" }) });
    assert.equal(r.nodeModules, "pnpm-installing");
    assert.equal(existsSync(join(r.path, "node_modules")), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, r.path);
    assert.ok(calls[0].env.pnpm_config_store_dir, "store dir wired");
    assert.ok(calls[0].logPath.startsWith(root));
  } finally { cleanup(root); }
});

test("pnpm install failure/missing: create succeeds, one-line note, no junction", () => {
  const { root, repo, env } = mkRepo(["pnpm-lock.yaml"]);
  try {
    const warns = [];
    const missing = createManagedWorktree(repo, "u2", { env, baseRef: "master", warn: (l) => warns.push(l), pnpmInstall: () => ({ started: false, note: "pnpm not found: run pnpm install" }) });
    assert.equal(missing.nodeModules, "pnpm-manual");
    assert.match(missing.nodeModulesNote, /pnpm install/);
    assert.match(warns[0], /pnpm install/);
    assert.equal(existsSync(join(missing.path, "node_modules")), false);
    const threw = createManagedWorktree(repo, "u3", { env, baseRef: "master", warn: (l) => warns.push(l), pnpmInstall: () => { throw new Error("boom"); } });
    assert.equal(threw.nodeModules, "pnpm-manual");
    assert.match(threw.nodeModulesNote, /boom/);
    assert.equal(existsSync(join(threw.path, "node_modules")), false);
  } finally { cleanup(root); }
});

test("npm repo hardlink-clones node_modules and never calls pnpm", () => {
  const { root, repo, env } = mkRepo(["package-lock.json"]);
  try {
    const r = createManagedWorktree(repo, "u4", { env, baseRef: "master", warn: () => {}, pnpmInstall: () => { throw new Error("must not run"); } });
    assert.equal(r.nodeModules, "hardlinked");
    assert.equal(lstatSync(join(r.path, "node_modules")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(r.path, "node_modules")).isDirectory(), true);
    assert.equal(isPnpmRepo(r.path), false);
  } finally { cleanup(root); }
});

test("sweep removal deletes a real node_modules in the worktree (pnpm links inside stay link-only)", () => {
  const { root, repo, env } = mkRepo(["pnpm-lock.yaml"]);
  try {
    const r = createManagedWorktree(repo, "u5", { env, baseRef: "master", warn: () => {}, pnpmInstall: () => ({ started: false }) });
    const nm = join(r.path, "node_modules");
    mkdirSync(join(nm, ".pnpm", "a"), { recursive: true });
    writeFileSync(join(nm, ".pnpm", "a", "f.js"), "1");
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "k");
    symlinkSync(outside, join(nm, "lnk"), "junction"); // junction on win32 (no `ln`, no symlink privilege); plain dir symlink elsewhere
    const res = removeSweptWorktree(repo, r.path, { buildOutput: ["node_modules"] });
    assert.equal(res.removed, true, JSON.stringify(res));
    assert.equal(existsSync(r.path), false);
    assert.ok(existsSync(join(outside, "keep.txt")), "link target untouched");
  } finally { cleanup(root); }
});

// ── r1: the CLI must not be held open by the background install; the cap kills the whole process group ──
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const modUrl = new URL("../server/team-worktrees.mjs", import.meta.url).href;
function fakePnpm(dir, body) {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "pnpm");
  writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.0.0; exit 0; fi\n${body}\n`);
  chmodSync(f, 0o755);
}
const posix = process.platform !== "win32";

test("defaultPnpmInstall returns fast and a parent calling it exits promptly (fake slow pnpm)", { skip: !posix }, () => {
  const root = join(base, `w${process.pid}-a`);
  try {
    fakePnpm(join(root, "bin"), `sleep 60 & echo $! > "${root}/pid"; wait`);
    mkdirSync(join(root, "wt"), { recursive: true });
    const code = `import { defaultPnpmInstall } from ${JSON.stringify(modUrl)};
const r = defaultPnpmInstall({ cwd: ${JSON.stringify(join(root, "wt"))}, env: process.env, logPath: ${JSON.stringify(join(root, "log", "i.log"))} });
console.log(JSON.stringify(r.started));`;
    const t0 = Date.now();
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` }, encoding: "utf8", timeout: 20_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "true");
    assert.ok(Date.now() - t0 < 8000, `parent held open ${Date.now() - t0}ms`);
    // stop the detached fake install by its own pid
    try { process.kill(Number(readFileSync(join(root, "pid"), "utf8")), "SIGKILL"); } catch {}
  } finally { cleanup(root); }
});

test("watchdog cap kills pnpm's process group including lifecycle children", { skip: !posix }, async () => {
  const root = join(base, `w${process.pid}-b`);
  try {
    fakePnpm(join(root, "bin"), `sleep 300 & echo $! > "${root}/child"; wait`);
    mkdirSync(join(root, "wt"), { recursive: true });
    const wd = fileURLToPath(new URL("../server/pnpm-install-watchdog.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [wd, "700"], {
      cwd: join(root, "wt"), env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` }, encoding: "utf8", timeout: 20_000,
    });
    assert.equal(res.status, 124, res.stderr);
    const pid = Number(readFileSync(join(root, "child"), "utf8"));
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false, "lifecycle child survived the cap");
  } finally { cleanup(root); }
});
