// idea-2040 C: shared per-project build caches (server/build-caches.mjs, runner agentEnv, vs remote --build-clone).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildCacheEnv, defaultPnpmStoreDir, projectOfCwd, resolveDefaultAndroidSdkRoot, resolveManagedCacheRoot } from "../server/build-caches.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { buildPsWrapper, buildShCommand, parseRemoteArgs, runRemote } from "../cli/remote.mjs";

const root = mkdtempSync(join(tmpdir(), "vs-caches-"));
after(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const env = { HOME: home, VIBESQUAD_WORKTREES_DIR: join(root, "base", "worktrees"), PATH: "/usr/bin" };
const main = join(root, "repos", "Proj");
const linked = join(root, "elsewhere", "unit-a");
mkdirSync(join(main, ".git"), { recursive: true });
mkdirSync(join(linked, "sub"), { recursive: true });
writeFileSync(join(linked, ".git"), `gitdir: ${join(main, ".git", "worktrees", "unit-a")}\n`);

const key = projectOfCwd(main);

test("projectOfCwd: main checkout and linked worktree name the same project; no repo is null", () => {
  assert.match(key, /^Proj-[0-9a-f]{8}$/);
  assert.equal(projectOfCwd(join(linked, "sub")), key);
  assert.equal(projectOfCwd(home), null);
});

test("projectOfCwd: two repos with the same folder name get different keys, so they never share a cargo target", () => {
  const other = join(root, "work", "Proj");
  mkdirSync(join(other, ".git"), { recursive: true });
  assert.match(projectOfCwd(other), /^Proj-[0-9a-f]{8}$/);
  assert.notEqual(projectOfCwd(other), key);
  const on = { ...env, VS_SHARED_CARGO_TARGET: "1" };
  assert.notEqual(buildCacheEnv(on, { cwd: other }).CARGO_TARGET_DIR, buildCacheEnv(on, { cwd: main }).CARGO_TARGET_DIR);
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
  const want = join(resolveManagedCacheRoot(env), key, "cargo-target");
  assert.equal(resolveManagedCacheRoot(env), join(root, "base", "cache"));
  assert.equal(buildCacheEnv(on, { cwd: main }).CARGO_TARGET_DIR, want);
  assert.equal(buildCacheEnv(on, { cwd: linked }).CARGO_TARGET_DIR, want);
  assert.equal(buildCacheEnv({ ...on, CARGO_TARGET_DIR: "/mine" }, { cwd: main }).CARGO_TARGET_DIR, undefined);
});

test("runner agentEnv sets the cache env for the agent's cwd", () => {
  const base = { ...env, VS_SHARED_CARGO_TARGET: "1" };
  const got = agentEnv("rn-cache", { role: "worker" }, base, { cwd: linked });
  assert.equal(got.CARGO_TARGET_DIR, join(root, "base", "cache", key, "cargo-target"));
  assert.ok(got.pnpm_config_store_dir.endsWith(join("pnpm", "store")));
  assert.equal(agentEnv("rn-cache", {}, base).pnpm_config_store_dir, undefined, "no cwd, no change");
});

test("vs remote --build-clone: one clone and cargo target per project (ps and sh), never per unit", () => {
  const opts = parseRemoteArgs(["winbox", "--build-clone", "--ref", "abc1234", "--project", "drat", "--", "cargo build"]);
  assert.equal(opts.buildClone, true);
  assert.equal(opts.scratchProject, "drat");
  const ps = buildPsWrapper(opts.cmd, { pidFileName: "p.pid", buildProject: "drat", buildRef: opts.buildRef });
  assert.match(ps, /Join-Path \(Join-Path \$env:USERPROFILE 'vs-cache'\) 'drat'/);
  assert.match(ps, /\$env:CARGO_TARGET_DIR = Join-Path \$__vsCache 'cargo-target'/);
  assert.match(ps, /Set-Location -LiteralPath \$env:VS_BUILD_CLONE/);
  const sh = buildShCommand("cargo build", { buildProject: "drat", buildRef: "abc1234" });
  assert.ok(sh.includes('set "CARGO_TARGET_DIR=%USERPROFILE%\\vs-cache\\drat\\cargo-target"'), sh);
  assert.ok(sh.includes('cd /d "%USERPROFILE%\\vs-cache\\drat\\clone" && git fetch --quiet --prune origin && (git rev-parse'), sh);
  assert.ok(!buildPsWrapper("x", { pidFileName: "p.pid" }).includes("vs-cache"), "off by default");
  assert.throws(() => buildPsWrapper("x", { buildProject: "../up", buildRef: "main" }), /refused scratch project/);
  assert.throws(() => parseRemoteArgs(["winbox", "--build-clone", "--scratch", "--", "x"]), /cannot be combined/);
  assert.throws(() => parseRemoteArgs(["winbox", "--build-clone", "--unit", "u", "--", "x"]), /need --scratch/);
});

test("vs remote --build-clone --ref: required, validated, checked out before the command (ps and sh)", () => {
  assert.throws(() => parseRemoteArgs(["winbox", "--build-clone", "--", "x"]), /--build-clone needs --ref/);
  assert.throws(() => parseRemoteArgs(["winbox", "--ref", "main", "--", "x"]), /--ref needs --build-clone/);
  for (const bad of ["a b", "x;rm", "a'b", "a&b", "-f", "a..b"]) {
    assert.throws(() => parseRemoteArgs(["winbox", "--build-clone", "--ref", bad, "--", "x"]), /refused --ref/, bad);
  }
  assert.equal(parseRemoteArgs(["winbox", "--build-clone", "--ref=origin/feat/x", "--", "x"]).buildRef, "feat/x");
  const ps = buildPsWrapper("cargo build", { pidFileName: "p.pid", buildProject: "drat", buildRef: "feat/x" });
  assert.ok(ps.includes("git checkout --quiet --force --detach 'refs/remotes/origin/feat/x'"), ps);
  assert.ok(ps.indexOf("git fetch") < ps.indexOf("git checkout") && ps.indexOf("git checkout") < ps.indexOf("\ncargo build\n"), ps);
  assert.match(ps, /git checkout [^\n]+\nif \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}\ncargo build/);
  const sh = buildShCommand("a || b", { buildProject: "drat", buildRef: "main" });
  assert.ok(sh.endsWith("--detach refs/remotes/origin/main || exit 1 & a || b"), sh);
  assert.throws(() => buildShCommand("x", { buildProject: "drat" }), /refused --ref/);
});

test("vs remote --build-clone --sh: refuses a folder with no .git before any git command, and never creates it", () => {
  const sh = buildShCommand("cargo build", { buildProject: "drat", buildRef: "main" });
  const clone = "%USERPROFILE%\\vs-cache\\drat\\clone";
  const check = `(if not exist "${clone}\\.git" (echo vs remote: no git clone at "${clone}"; clone it there once with a plain vs remote call 1>&2 & exit 2))`;
  assert.ok(sh.startsWith(check), sh);
  assert.ok(sh.indexOf("git fetch") > check.length, sh);
  assert.ok(!sh.includes("mkdir"), sh);
});

test("idea-2185: vs remote --build-clone --ps checks .git before changing dir and never creates an empty clone dir", () => {
  const ps = buildPsWrapper("cargo build", { pidFileName: "p.pid", buildProject: "drat", buildRef: "main" });
  assert.ok(!ps.includes("New-Item"), ps);
  assert.ok(ps.indexOf("Test-Path -LiteralPath (Join-Path $env:VS_BUILD_CLONE '.git')") < ps.indexOf("Set-Location -LiteralPath $env:VS_BUILD_CLONE"), ps);
  assert.ok(ps.indexOf("Test-Path -LiteralPath (Join-Path $env:VS_BUILD_CLONE '.git')") < ps.indexOf("git fetch"), ps);
});

test("vs remote --build-clone --ref <hex>: origin's branch of that name wins over reading it as a sha (ps and sh)", () => {
  const branch = "refs/remotes/origin/cafe1234";
  const ps = buildPsWrapper("cargo build", { pidFileName: "p.pid", buildProject: "drat", buildRef: "cafe1234" });
  const probe = `git rev-parse --verify --quiet '${branch}' | Out-Null\n$__vsRef = if ($LASTEXITCODE -eq 0) { '${branch}' } else { 'cafe1234' }\n`;
  assert.ok(ps.includes(probe), ps);
  assert.ok(ps.indexOf("git fetch") < ps.indexOf(probe), ps);
  assert.match(ps, /git checkout --quiet --force --detach \$__vsRef\nif \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}\ncargo build/);
  const sh = buildShCommand("cargo build", { buildProject: "drat", buildRef: "cafe1234" });
  const pick = `git fetch --quiet --prune origin && (git rev-parse --verify --quiet ${branch} >nul & if errorlevel 1 (git checkout --quiet --force --detach cafe1234) else (git checkout --quiet --force --detach ${branch})) || exit 1 & cargo build`;
  assert.ok(sh.endsWith(pick), sh);
  for (const ref of ["main", "cafe12", "cafe123x"]) {
    assert.ok(!buildShCommand("x", { buildProject: "drat", buildRef: ref }).includes("rev-parse"), ref);
    assert.ok(!buildPsWrapper("x", { pidFileName: "p.pid", buildProject: "drat", buildRef: ref }).includes("rev-parse"), ref);
  }
});

test("vs remote --build-clone is refused, before any ssh, when the host's slot pool is above 1", async () => {
  const run = async (extra) => {
    let err = "";
    let spawned = 0;
    const code = await runRemote(
      parseRemoteArgs(["winbox", "--build-clone", "--ref", "main", "--project", "drat", "--", "x"]),
      {
        env: { ...env, ...extra },
        configPath: join(root, "no-hosts.json"),
        lockDir: join(root, "locks"),
        stdout: { write() {} },
        stderr: { write: (s) => { err += s; } },
        spawnFn: () => { spawned += 1; throw new Error("no ssh in tests"); },
      },
    );
    return { code, err, spawned };
  };
  for (const extra of [{ VS_REMOTE_HOSTS: "winbox=winbox-ssh", VS_SLOT_MAX_REMOTE_WINBOX: "2" }, { VS_REMOTE_HOSTS: "winbox=winbox-ssh:3" }]) {
    const got = await run(extra);
    assert.equal(got.code, 2);
    assert.equal(got.spawned, 0);
    assert.match(got.err, /--build-clone refused: winbox has [23] slots/);
  }
});

test("resolveDefaultAndroidSdkRoot: managed cache root + android-sdk, with legacy fallback only when new default is absent", async () => {
  const { symlinkSync } = await import("node:fs");
  const h = join(root, "sdk-default-home");
  const cacheSdk = join(h, ".vibesquad", "cache", "android-sdk");
  const legacySdk = join(h, ".vibesquad", "android-sdk");
  const plainEnv = {};
  assert.equal(resolveManagedCacheRoot(plainEnv, h), join(h, ".vibesquad", "cache"));
  assert.equal(resolveDefaultAndroidSdkRoot(plainEnv, h), cacheSdk, "neither exists -> new default");
  mkdirSync(legacySdk, { recursive: true });
  assert.equal(resolveDefaultAndroidSdkRoot(plainEnv, h), legacySdk, "only legacy exists -> keep using legacy");
  mkdirSync(cacheSdk, { recursive: true });
  assert.equal(resolveDefaultAndroidSdkRoot(plainEnv, h), cacheSdk, "both exist -> prefer new default");
  rmSync(cacheSdk, { recursive: true, force: true });
  symlinkSync(join(root, "missing-sdk-target"), cacheSdk);
  assert.equal(resolveDefaultAndroidSdkRoot(plainEnv, h), cacheSdk, "dangling symlink at new default is not masked by legacy");
  rmSync(cacheSdk, { force: true });
  assert.equal(
    resolveDefaultAndroidSdkRoot({ VIBESQUAD_WORKTREES_DIR: join(root, "custom-base", "worktrees") }, h),
    legacySdk,
    "custom cache root absent + legacy exists -> legacy",
  );
  mkdirSync(join(root, "custom-base", "cache", "android-sdk"), { recursive: true });
  assert.equal(
    resolveDefaultAndroidSdkRoot({ VIBESQUAD_WORKTREES_DIR: join(root, "custom-base", "worktrees") }, h),
    join(root, "custom-base", "cache", "android-sdk"),
    "custom cache root follows VIBESQUAD_WORKTREES_DIR",
  );
});
