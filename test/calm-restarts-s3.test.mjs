import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  SUPPORTS_EXPECTED_BASE,
  SUPPORTS_LOCK_HANDOFF,
  parseSyncArgv,
  pruneStaleTipWorktrees,
  runRestartSync,
  runSync,
  syncRuntimeDir,
} from "../server/sync-runtime.mjs";
import {
  createRestartRequest,
  createRestartRequestLoop,
  fireArgs,
  formatRequestStatus,
  needsBuild,
  readRestartRequest,
} from "../server/restart-request.mjs";
import { parseArgs, restartRuntime } from "../scripts/restart-runtime.mjs";
import { commandRestart } from "../cli/vs.mjs";

const tmpDirs = [];
const tmp = (prefix = "vs-s3-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const put = (dir, rel, body) => {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body, "utf8");
};

const commitAll = (dir, msg) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
};

const trackedRepo = () => {
  const dir = tmp("vs-s3-repo-");
  git(dir, "init", "-q", "-b", "master");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  put(dir, "server/a.mjs", "export const v = 1;\n");
  put(dir, "cli/vs.mjs", "export const cli = 1;\n");
  put(dir, "runner/r.mjs", "export const r = 1;\n");
  put(dir, "public/x.txt", "x1\n");
  put(dir, "package.json", JSON.stringify({ name: "vs-test", version: "0.0.1", type: "module" }) + "\n");
  commitAll(dir, "init");
  return dir;
};

const fakeInstall = () => {
  const home = tmp("vs-s3-home-");
  const runtime = join(home, "runtime");
  const cache = tmp("vs-s3-cache-");
  mkdirSync(join(home, "runner", "agents"), { recursive: true });
  return {
    home,
    runtime,
    cache,
    env: { ...process.env, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtime, XDG_CACHE_HOME: cache },
  };
};

const okBuild = (dir) => {
  put(dir, "dist/index.html", "<html>ok</html>");
  return { ok: true };
};

test("S3 (RC1/RC4): runSync pins (baseSha, targetSha) under sync.lock, verifies expectedBase, and parses --expected-base", () => {
  assert.equal(SUPPORTS_EXPECTED_BASE, true);
  assert.equal(SUPPORTS_LOCK_HANDOFF, true);

  // parseSyncArgv supports --expected-base and --expected-base=
  const p1 = parseSyncArgv(["--tip", "abc1234", "--expected-base", "1111111"]);
  assert.equal(p1.expectedBase, "1111111");
  const p2 = parseSyncArgv(["--expected-base=2222222"]);
  assert.equal(p2.expectedBase, "2222222");
  assert.match(parseSyncArgv(["--expected-base"]).error ?? "", /--expected-base requires/);
  assert.match(parseSyncArgv(["--expected-base=-x"]).error ?? "", /--expected-base requires/);

  const dir = trackedRepo();
  const base = git(dir, "rev-parse", "HEAD");
  put(dir, "server/a.mjs", "export const v = 2;\n");
  const next = commitAll(dir, "update server");
  const { env, runtime } = fakeInstall();

  // Initial sync has baseSha = null and targetSha = base (using --tip)
  const first = runSync({ repoRoot: dir, env, tip: base, build: okBuild, log: () => {} });
  assert.equal(first.synced, true, first.refused);
  assert.equal(first.baseSha, null);
  assert.equal(first.targetSha, base);
  assert.ok(first.live && typeof first.live === "object");
  assert.ok(first.pending && typeof first.pending === "object");

  // Dry run also returns { baseSha, targetSha, live, pending }
  const dry = runSync({ repoRoot: dir, env, dryRun: true, tip: next, log: () => {} });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.baseSha, base);
  assert.equal(dry.targetSha, next);
  assert.ok(dry.live && dry.pending);

  // Invalid expectedBase format is refused
  const badFmt = runSync({ repoRoot: dir, env, tip: next, expectedBase: "not-a-sha", build: okBuild, log: () => {} });
  assert.equal(badFmt.synced, false);
  assert.match(badFmt.refused ?? "", /invalid expectedBase/);

  // Wrong expectedBase is refused with { baseSha, targetSha } and runtime untouched
  const mismatch = runSync({ repoRoot: dir, env, tip: next, expectedBase: "deadbeef1234", build: okBuild, log: () => {} });
  assert.equal(mismatch.synced, false);
  assert.match(mismatch.refused ?? "", /expectedBase mismatch/);
  assert.equal(mismatch.baseSha, base);
  assert.equal(mismatch.targetSha, next);
  assert.equal(JSON.parse(readFileSync(join(runtime, "build-stamp.json"), "utf8")).commit, base);

  // Matching expectedBase (short prefix or full) succeeds and advances stamp
  const matched = runSync({ repoRoot: dir, env, tip: next, expectedBase: base.slice(0, 10), build: okBuild, log: () => {} });
  assert.equal(matched.synced, true, matched.refused);
  assert.equal(matched.baseSha, base);
  assert.equal(matched.targetSha, next);
  assert.equal(JSON.parse(readFileSync(join(runtime, "build-stamp.json"), "utf8")).commit, next);
});

test("S3 (RC1/RC4): runRestartSync refuses legacy target publishers when expectedBase is requested and handles sync.lock timeout cleanly", async () => {
  const dir = trackedRepo();
  // Create a legacy target publisher commit whose server/sync-runtime.mjs does NOT export SUPPORTS_EXPECTED_BASE.
  put(dir, "server/sync-runtime.mjs", "export function runSync() { return { synced: true, commit: 'legacy' }; }\n");
  const legacySha = commitAll(dir, "legacy sync publisher");
  const { env, runtime } = fakeInstall();
  mkdirSync(runtime, { recursive: true });
  const stampedBase = "1111111222222233333334444444555555566666";
  writeFileSync(join(runtime, "build-stamp.json"), JSON.stringify({ commit: stampedBase }), "utf8");

  // 1) Requesting expectedBase against a legacy target publisher refuses cleanly without running legacy runSync.
  const refused = await runRestartSync(dir, { tip: legacySha, ancestors: [], expectedBase: stampedBase, env });
  assert.equal(refused.synced, false);
  assert.match(refused.refused ?? "", /legacy target publisher .* cannot honor expectedBase/);
  assert.equal(refused.baseSha, stampedBase);
  assert.equal(refused.targetSha, legacySha);
  assert.equal(JSON.parse(readFileSync(join(runtime, "build-stamp.json"), "utf8")).commit, stampedBase);

  // 2) Lock contention returns { synced: false, refused } instead of an unhandled rejection (p1b r8 L1).
  writeFileSync(join(runtime, "sync.lock"), JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "held" }), "utf8");
  try {
    const busy = await runRestartSync(dir, { tip: legacySha, ancestors: [], env, lockTimeoutMs: 40 });
    assert.equal(busy.synced, false);
    assert.match(busy.refused ?? "", /another sync holds the runtime lock/);
  } finally {
    rmSync(join(runtime, "sync.lock"), { force: true });
  }
});

test("S3 (RC1): restart-request stores req.autoBuild without mutating req.needs and forwards --expected-commit <targetSha>", async () => {
  const home = tmp("vs-s3-rr-");
  const oldCommit = "aaaaaaa111111122222223333333444444455555";
  const newCommit = "bbbbbbb111111122222223333333444444455555";

  // 1) createRestartRequest keeps req.needs clean (even empty "") and sets req.autoBuild = true.
  const req = createRestartRequest(home, {
    tip: newCommit.slice(0, 8),
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "",
    urgent: true,
    stamp: { commit: oldCommit },
  });
  assert.equal(req.needs, "", "blank req.needs must never be mutated to 'build'");
  assert.equal(req.autoBuild, true);
  assert.equal(needsBuild(req.needs), false);
  assert.match(formatRequestStatus(req), /needs build: sync-runtime/);

  // 2) fireArgs forwards --expected-commit from req.sync.targetSha (or commit)
  assert.deepEqual(
    fireArgs({ id: "rr-1", requestedBy: "rn-ove", sync: { ok: true, targetSha: newCommit } }),
    ["--requester", "rn-ove", "--request-id", "rr-1", "--expected-commit", newCommit],
  );
  assert.deepEqual(
    fireArgs({ id: "rr-1", requestedBy: "owner", sync: { ok: true, commit: "not-hex" } }),
    ["--request-id", "rr-1"],
  );

  // 3) Loop runs sync because of req.autoBuild, persists baseSha/targetSha, and passes updated req.sync to fire().
  const home2 = tmp("vs-s3-loop-");
  const T0 = Date.parse("2026-12-26T12:00:00.000Z");
  createRestartRequest(home2, {
    tip: newCommit.slice(0, 8),
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: T0,
    stamp: null,
  });
  let firedArgs = null;
  const loop = createRestartRequestLoop({
    home: home2,
    env: { ...process.env, VIBESQUAD_HOME: home2, VIBESQUAD_TEST_LOCK_DIR: join(home2, "test-locks") },
    teams: () => [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "VibeSquad" }] }],
    asleepTeams: () => new Set(),
    pauseRegistry: () => ({ teams: [] }),
    conferencesOf: () => [],
    requesterWatch: () => false,
    now: () => T0,
    listAgents: async () => [{ id: "rn-ove", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } }],
    heldList: async () => null,
    runVs: async () => ({ ok: true }),
    sync: async () => ({ ok: true, commit: newCommit, baseSha: oldCommit, targetSha: newCommit, built: false }),
    fire: async (r) => { firedArgs = fireArgs(r); return { ok: true }; },
    stampOf: () => ({ commit: oldCommit }),
  });
  await loop.tick();
  const after = readRestartRequest(home2);
  assert.equal(after.state, "firing");
  assert.equal(after.needs, "server-restart", "loop must never mutate req.needs");
  assert.equal(after.autoBuild, true);
  assert.equal(after.sync?.baseSha, oldCommit);
  assert.equal(after.sync?.targetSha, newCommit);
  assert.ok(firedArgs.includes("--expected-commit") && firedArgs.includes(newCommit), `expected --expected-commit in ${JSON.stringify(firedArgs)}`);
});

test("S3 (RC1/RC4): parseArgs, commandRestart, and restartRuntime verify --expected-commit before stopping anything", async () => {
  // 1) parseArgs validates --expected-commit
  assert.equal(parseArgs(["--expected-commit", "AbCdEf1234"]).expectedCommit, "abcdef1234");
  assert.throws(() => parseArgs(["--expected-commit", "not-hex"]), /bad --expected-commit/);

  // 2) commandRestart forwards --expected-commit to scripts/restart-runtime.mjs
  const home = tmp("vs-s3-cli-");
  const cleanEnv = { VIBESQUAD_HOME: home, PATH: process.env.PATH ?? "" };
  let spawnedArgs = null;
  await commandRestart(
    { requestId: "rr-s3-1", expectedCommit: "abcdef1234" },
    {
      env: cleanEnv,
      hasOwnerProof: () => true,
      drainGuard: () => ({ pending: [], skipped: [] }),
      heldList: async () => null,
      spawnFn: (_bin, args) => { spawnedArgs = args; return 55555; },
    },
  );
  assert.ok(spawnedArgs.includes("--expected-commit") && spawnedArgs.includes("abcdef1234"));
  await assert.rejects(
    () => commandRestart({ expectedCommit: "bad!" }, { env: cleanEnv, hasOwnerProof: () => true }),
    /--expected-commit must be a commit sha/,
  );

  // 3) restartRuntime aborts before marker/drain/stop when build-stamp.json does not match --expected-commit
  const outDir = tmp("vs-s3-out-");
  const rtDir = tmp("vs-s3-rt-");
  const cfgDir = tmp("vs-s3-cfg-");
  mkdirSync(join(rtDir, "server"), { recursive: true });
  writeFileSync(join(rtDir, "server", "serve.mjs"), "// fake\n");
  writeFileSync(join(rtDir, "build-stamp.json"), JSON.stringify({ commit: "1111111222222233333334444444555555566666" }));

  let httpCalls = 0;
  let stopped = false;
  const res = await restartRuntime(
    {
      outDir,
      vsHome: outDir,
      home: join(outDir, "runner"),
      runtimeDir: rtDir,
      configDir: cfgDir,
      requestId: "rr-s3-mismatch",
      expectedCommit: "9999999888888877777776666666555555544444",
    },
    {
      listenerPid: () => null,
      httpCall: async () => { httpCalls++; return { status: 200, body: {} }; },
      termGracefully: async () => { stopped = true; return true; },
      killHard: () => { stopped = true; },
      spawnDetached: () => { throw new Error("must not spawn"); },
      pidAlive: () => false,
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.expectedCommit, "9999999888888877777776666666555555544444");
  assert.equal(res.targetCommit, "1111111222222233333334444444555555566666");
  assert.ok(res.errors.some((e) => /build-stamp\.json mismatch/.test(e)), `expected mismatch error, got ${JSON.stringify(res.errors)}`);
  assert.equal(httpCalls, 0, "must not call runner /drain or /shutdown on expected-commit mismatch");
  assert.equal(stopped, false, "must not stop anything on expected-commit mismatch");
  assert.equal(existsSync(join(cfgDir, "server.restarting")), false, "must not touch server.restarting marker on mismatch");
});

test("idea-2622 L1: pruneStaleTipWorktrees sweeps leaked bootstrap-* dirs alongside tip-* dirs", () => {
  const dir = trackedRepo();
  const { env } = fakeInstall();
  const cacheBase = tmp("vs-s3-sweep-");
  const staleTip = join(cacheBase, "tip-abc1234-99999-aaaa");
  const staleBoot = join(cacheBase, "bootstrap-dead1234");
  const keepOther = join(cacheBase, "unrelated-dir");
  mkdirSync(staleTip, { recursive: true });
  mkdirSync(staleBoot, { recursive: true });
  mkdirSync(keepOther, { recursive: true });
  writeFileSync(join(staleBoot, "index"), "leftover");

  const removed = pruneStaleTipWorktrees(dir, cacheBase, undefined, { log: () => {}, env });
  assert.ok(removed.includes("tip-abc1234-99999-aaaa"));
  assert.ok(removed.includes("bootstrap-dead1234"));
  assert.equal(existsSync(staleTip), false);
  assert.equal(existsSync(staleBoot), false);
  assert.equal(existsSync(keepOther), true, "unrelated dirs must not be touched");
});

test("idea-2622 L2: runRestartSync with no tip builds HEAD in a clean cache worktree", async () => {
  const dir = trackedRepo();
  // Stage real server/ and runner/ modules into the test repo so runRestartSync can bootstrap from HEAD.
  const realRoot = resolve(import.meta.dirname, "..");
  for (const sub of ["server", "runner"]) {
    cpSync(join(realRoot, sub), join(dir, sub), {
      recursive: true,
      filter: (src) => !src.split(/[/\\]/).includes("node_modules"),
    });
  }
  const head = commitAll(dir, "add sync modules");
  const { env, runtime, cache } = fakeInstall();

  const res = await runRestartSync(dir, { env });
  assert.equal(res.synced, true, res.refused || res.skipped);
  assert.equal(res.baseSha, null);
  assert.equal(res.targetSha, head);
  assert.equal(JSON.parse(readFileSync(join(runtime, "build-stamp.json"), "utf8")).commit, head);
  assert.ok(String(res.worktreeDir ?? "").startsWith(join(cache, "vibesquad-sync-worktrees")), `expected cache worktree, got ${res.worktreeDir}`);
  // Worktree and bootstrap dir cleaned up afterwards
  const leftover = existsSync(join(cache, "vibesquad-sync-worktrees")) ? readdirSync(join(cache, "vibesquad-sync-worktrees")) : [];
  assert.deepEqual(leftover, []);
});

test("idea-3113 L1: syncRuntimeDir prunes previously shipped relative leaf symlinks cleanly while still refusing escaping or docs/skills symlinks", { skip: process.platform === "win32" }, () => {
  const dir = trackedRepo();
  put(dir, "runner/source-shim/source-write", "#!/bin/sh\necho shim\n");
  mkdirSync(join(dir, "runner/source-shim"), { recursive: true });
  symlinkSync("source-write", join(dir, "runner/source-shim/cp"));
  commitAll(dir, "add tracked relative symlink");

  const { env, runtime } = fakeInstall();
  const first = syncRuntimeDir(dir, { env });
  assert.equal(first.synced, true, first.error);
  const destShim = join(runtime, "runner/source-shim/cp");
  assert.equal(lstatSync(destShim).isSymbolicLink(), true);
  assert.equal(readlinkSync(destShim), "source-write");

  // 1) Removing the tracked symlink in a later commit prunes it cleanly instead of refusing the sync.
  rmSync(join(dir, "runner/source-shim/cp"));
  commitAll(dir, "remove tracked relative symlink");
  const second = syncRuntimeDir(dir, { env });
  assert.equal(second.synced, true, second.error);
  assert.throws(() => lstatSync(destShim), { code: "ENOENT" }, "stale shipped symlink should be pruned");
  assert.ok(second.pruned.includes("runner/source-shim/cp"));

  // 2) An untracked leaf symlink pointing OUTSIDE runtimeDir is still refused (security preserved).
  const outside = tmp("vs-s3-outside-");
  const secret = join(outside, "secret.txt");
  writeFileSync(secret, "keep-me\n");
  symlinkSync(secret, join(runtime, "runner/evil-abs"));
  const refusedAbs = syncRuntimeDir(dir, { env });
  assert.equal(refusedAbs.synced, false);
  assert.match(refusedAbs.error ?? "", /refusing symlink\/junction in runtime path: runner\/evil-abs/);
  assert.equal(readFileSync(secret, "utf8"), "keep-me\n");
  rmSync(join(runtime, "runner/evil-abs"), { force: true });

  symlinkSync("../../../../etc/passwd", join(runtime, "runner/evil-rel"));
  const refusedRel = syncRuntimeDir(dir, { env });
  assert.equal(refusedRel.synced, false);
  assert.match(refusedRel.error ?? "", /refusing symlink\/junction in runtime path: runner\/evil-rel/);
  rmSync(join(runtime, "runner/evil-rel"), { force: true });
});
