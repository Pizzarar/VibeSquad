// idea-1801: pnpm repos get a real (background) install in a new worktree, never a node_modules junction.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, lstatSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createManagedWorktree, isPnpmRepo, removeSweptWorktree } from "../server/team-worktrees.mjs";

const base = join(homedir(), ".cache", "vs-test-tmp", "bug-1801");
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

test("npm repo keeps the node_modules junction and never calls pnpm", () => {
  const { root, repo, env } = mkRepo(["package-lock.json"]);
  try {
    const r = createManagedWorktree(repo, "u4", { env, baseRef: "master", warn: () => {}, pnpmInstall: () => { throw new Error("must not run"); } });
    assert.equal(r.nodeModules, "linked");
    assert.ok(lstatSync(join(r.path, "node_modules")).isSymbolicLink());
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
    execFileSync("ln", ["-s", outside, join(nm, "lnk")]);
    const res = removeSweptWorktree(repo, r.path, { buildOutput: ["node_modules"] });
    assert.equal(res.removed, true, JSON.stringify(res));
    assert.equal(existsSync(r.path), false);
    assert.ok(existsSync(join(outside, "keep.txt")), "link target untouched");
  } finally { cleanup(root); }
});
