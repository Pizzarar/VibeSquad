// idea-2040 C: shared per-project build caches (server/build-caches.mjs, runner agentEnv, vs remote --build-clone).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildCacheEnv, defaultPnpmStoreDir, projectOfCwd, resolveManagedCacheRoot } from "../server/build-caches.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { buildPsWrapper, buildShCommand, parseRemoteArgs } from "../cli/remote.mjs";

const root = mkdtempSync(join(tmpdir(), "vs-caches-"));
after(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const env = { HOME: home, VIBESQUAD_WORKTREES_DIR: join(root, "base", "worktrees"), PATH: "/usr/bin" };
const main = join(root, "repos", "Proj");
const linked = join(root, "elsewhere", "unit-a");
mkdirSync(join(main, ".git"), { recursive: true });
mkdirSync(join(linked, "sub"), { recursive: true });
writeFileSync(join(linked, ".git"), `gitdir: ${join(main, ".git", "worktrees", "unit-a")}\n`);

test("projectOfCwd: sanctuary path, main checkout and linked worktree name the same project; no repo is null", () => {
  assert.equal(projectOfCwd(join(env.VIBESQUAD_WORKTREES_DIR, "Proj", "unit-b", "src"), env), "Proj");
  assert.equal(projectOfCwd(main, env), "Proj");
  assert.equal(projectOfCwd(join(linked, "sub"), env), "Proj");
  assert.equal(projectOfCwd(home, env), null);
});

test("one pnpm store: pnpm's own default location, and a configured store-dir wins", () => {
  assert.equal(defaultPnpmStoreDir(env, "linux"), join(home, ".local", "share", "pnpm", "store"));
  assert.equal(buildCacheEnv(env, { cwd: main, platform: "linux" }).pnpm_config_store_dir, join(home, ".local", "share", "pnpm", "store"));
  assert.deepEqual(buildCacheEnv({ ...env, pnpm_config_store_dir: "/x" }, { cwd: main }), {});
  writeFileSync(join(main, ".npmrc"), "store-dir=/y\n");
  assert.deepEqual(buildCacheEnv(env, { cwd: main }), {});
  rmSync(join(main, ".npmrc"));
});

test("cargo target: not shared locally by default; opt-in is per project under the managed base; a set value wins", () => {
  assert.equal(buildCacheEnv(env, { cwd: main }).CARGO_TARGET_DIR, undefined);
  const on = { ...env, VS_SHARED_CARGO_TARGET: "1" };
  const want = join(resolveManagedCacheRoot(env), "Proj", "cargo-target");
  assert.equal(resolveManagedCacheRoot(env), join(root, "base", "cache"));
  assert.equal(buildCacheEnv(on, { cwd: main }).CARGO_TARGET_DIR, want);
  assert.equal(buildCacheEnv(on, { cwd: linked }).CARGO_TARGET_DIR, want);
  assert.equal(buildCacheEnv({ ...on, CARGO_TARGET_DIR: "/mine" }, { cwd: main }).CARGO_TARGET_DIR, undefined);
});

test("runner agentEnv sets the cache env for the agent's cwd", () => {
  const base = { ...env, VS_SHARED_CARGO_TARGET: "1" };
  const got = agentEnv("rn-cache", { role: "worker" }, base, { cwd: linked });
  assert.equal(got.CARGO_TARGET_DIR, join(root, "base", "cache", "Proj", "cargo-target"));
  assert.ok(got.pnpm_config_store_dir.endsWith(join("pnpm", "store")));
  assert.equal(agentEnv("rn-cache", {}, base).pnpm_config_store_dir, undefined, "no cwd, no change");
});

test("vs remote --build-clone: one clone and cargo target per project (ps and sh), never per unit", () => {
  const opts = parseRemoteArgs(["mediapp", "--build-clone", "--project", "drat", "--", "cargo build"]);
  assert.equal(opts.buildClone, true);
  assert.equal(opts.scratchProject, "drat");
  const ps = buildPsWrapper(opts.cmd, { pidFileName: "p.pid", buildProject: "drat" });
  assert.match(ps, /Join-Path \(Join-Path \$env:USERPROFILE 'vs-cache'\) 'drat'/);
  assert.match(ps, /\$env:CARGO_TARGET_DIR = Join-Path \$__vsCache 'cargo-target'/);
  assert.match(ps, /Set-Location -LiteralPath \$env:VS_BUILD_CLONE/);
  const sh = buildShCommand("cargo build", { buildProject: "drat" });
  assert.ok(sh.includes('set "CARGO_TARGET_DIR=%USERPROFILE%\\vs-cache\\drat\\cargo-target"'), sh);
  assert.ok(sh.includes('cd /d "%USERPROFILE%\\vs-cache\\drat\\clone" && cargo build'), sh);
  assert.ok(!buildPsWrapper("x", { pidFileName: "p.pid" }).includes("vs-cache"), "off by default");
  assert.throws(() => buildPsWrapper("x", { buildProject: "../up" }), /refused scratch project/);
  assert.throws(() => parseRemoteArgs(["mediapp", "--build-clone", "--scratch", "--", "x"]), /cannot be combined/);
  assert.throws(() => parseRemoteArgs(["mediapp", "--build-clone", "--unit", "u", "--", "x"]), /need --scratch/);
});
