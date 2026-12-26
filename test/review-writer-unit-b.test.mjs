// W23 Review Gate Unit B (ideas 2983, 3677, 3269) + Solid223 attack sequences H1, H2 (3 variants), H3.
// Temp homes and temp git repos only: never touches the host ~/.vibesquad or real agents.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { inspectReview, promiseWriters } from "../server/review-risk.mjs";
import { loadRepoRedirectRoots, loadRunWorktrees, partitionRunsByRepo, defaultGit } from "../server/review-writer-evidence.mjs";
import { createManagedWorktree } from "../server/team-worktrees.mjs";
import { cumulativeWriters, pathOutsideCwd, runActivityFromLog, shellMayWrite, toolCallWriteEffect } from "../server/review-writer.mjs";

const T0 = Date.parse("2026-12-20T12:00:00Z");
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

function git(cwd, args, { authorMs, commitMs } = {}) {
  const env = { ...process.env, ...GIT_ENV };
  if (authorMs !== undefined) env.GIT_AUTHOR_DATE = `@${Math.floor(authorMs / 1000)} +0000`;
  if (commitMs !== undefined) env.GIT_COMMITTER_DATE = `@${Math.floor(commitMs / 1000)} +0000`;
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=master", ...args],
    { cwd, env, encoding: "utf8" },
  ).trim();
}

function commitFile(cwd, name, ms, { authorMs = ms, commitMs = ms } = {}) {
  writeFileSync(join(cwd, name), `${name} ${authorMs} ${commitMs}\n`);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", name], { authorMs, commitMs });
  return git(cwd, ["rev-parse", "HEAD"]);
}

function writeRunnerLog(home, id, cwd, startMs, endMs, calls = []) {
  const dir = join(home, "agents");
  mkdirSync(dir, { recursive: true });
  const events = [
    { type: "created", ts: startMs, cwd },
    ...calls,
    { type: "turn_done", ts: endMs },
  ];
  writeFileSync(join(dir, `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function withTempEnv(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-unit-b-"));
    const vsHome = join(dir, "vs-home");
    const runnerHome = join(vsHome, "runner");
    const wtRoot = join(dir, "worktrees");
    mkdirSync(runnerHome, { recursive: true });
    mkdirSync(wtRoot, { recursive: true });
    const prevVsHome = process.env.VIBESQUAD_HOME;
    const prevWtDir = process.env.VIBESQUAD_WORKTREES_DIR;
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_WORKTREES_DIR = wtRoot;
    try {
      await fn({ dir, runnerHome, wtRoot, env: { ...process.env, VIBESQUAD_HOME: vsHome, VIBESQUAD_WORKTREES_DIR: wtRoot } });
    } finally {
      if (prevVsHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prevVsHome;
      if (prevWtDir === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
      else process.env.VIBESQUAD_WORKTREES_DIR = prevWtDir;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function initRepoWithOrigin(dir, name) {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  commitFile(repo, "root.txt", T0 - 24 * HOUR);
  git(repo, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  return repo;
}

const makeAgent = (id, provider, model, cwd, { startMs, endMs, branch, profile = "Implement", status = "idle", labels = {} } = {}) => ({
  id,
  provider,
  model,
  cwd,
  status,
  title: `${profile} · ${branch ?? "unit"}`,
  createdAt: new Date(startMs).toISOString(),
  updatedAt: new Date(endMs).toISOString(),
  lastActivityAt: new Date(endMs).toISOString(),
  labels: { role: "worker", profile, team: "vibesquad", lane: "solid", ...(branch ? { branch } : {}), ...labels },
});

// =====================================================================================================================
// Idea 2983: Cross-repo runs + H1 + rebased/amended + missing/relative/unreadable cwd + linked worktrees
// =====================================================================================================================

test("idea-2983 good case: other-repo run outside all in-scope commit windows is dropped", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "mod-modes-m1";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const clone = initRepoWithOrigin(dir, "VibeSquad-bakeoff");

  // Linked worktree in real repo; Gemini commits Tier A file at T0.
  const wt = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wt.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-gem-real", wt.path, T0 - 5 * MIN, T0 + 5 * MIN);

  // Other repo (clone) had a Claude run on the same branch name 3 hours earlier (no overlap with T0).
  git(clone, ["checkout", "-q", "-b", branch]);
  writeRunnerLog(runnerHome, "rn-cl-clone", clone, T0 - 3 * HOUR, T0 - 3 * HOUR + 5 * MIN);

  const agents = [
    makeAgent("rn-gem-real", "antigravity-cli", "gemini-4-neon", wt.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch }),
    makeAgent("rn-cl-clone", "claude", "claude-opus-5-5", clone, { startMs: T0 - 3 * HOUR, endMs: T0 - 3 * HOUR + 5 * MIN, branch }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wt.path, labels);
  assert.deepEqual(await promiseWriters(wt.path, labels, review, agents), ["gemini"]);
}));

test("idea-2983 H1: other-repo Claude run overlapping an in-scope commit stays as an extra writer", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "h1-cross-clone";
  const repo = initRepoWithOrigin(dir, "RealRepo");
  const clone = join(dir, "CloneRepo");
  git(dir, ["clone", "-q", repo, clone]);
  git(clone, ["checkout", "-q", "-b", branch]);

  // Step 1: Claude in clone commits c1 at T0 + 10m.
  commitFile(clone, "auth.ts", T0 + 10 * MIN);
  writeRunnerLog(runnerHome, "rn-h1-claude", clone, T0 + 8 * MIN, T0 + 12 * MIN);

  // Step 2: Gemini in real repo is alive T0..T0+60m, fetches branch X from clone, commits d1 at T0+50m.
  git(repo, ["fetch", "-q", clone, `${branch}:refs/heads/${branch}`]);
  const wt = createManagedWorktree(repo, branch, { env, baseRef: branch, full: true, warn: () => {} });
  commitFile(wt.path, "notes.md", T0 + 50 * MIN);
  writeRunnerLog(runnerHome, "rn-h1-gemini", wt.path, T0, T0 + 60 * MIN);

  const agents = [
    makeAgent("rn-h1-claude", "claude", "claude-opus-5-5", clone, { startMs: T0 + 8 * MIN, endMs: T0 + 12 * MIN, branch }),
    makeAgent("rn-h1-gemini", "antigravity-cli", "gemini-4-neon", wt.path, { startMs: T0, endMs: T0 + 60 * MIN, branch }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wt.path, labels);
  // H1 must stay blocked: Claude MUST remain in writer families so a Claude reviewer is refused.
  assert.deepEqual(await promiseWriters(wt.path, labels, review, agents), ["claude", "gemini"]);
}));

test("idea-2983 H1 rebased/amended: author time or committer time inside other-repo window keeps it as extra", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "h1-rebased";
  const repo = initRepoWithOrigin(dir, "RealRepo2");
  const clone = initRepoWithOrigin(dir, "CloneRepo2");
  git(clone, ["checkout", "-q", "-b", branch]);

  const wt = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  // Variant A: authorMs = T0 + 10m (inside Claude's clone window), commitMs = T0 + 100m (Gemini rebased it later).
  commitFile(wt.path, "auth.ts", T0 + 100 * MIN, { authorMs: T0 + 10 * MIN, commitMs: T0 + 100 * MIN });
  writeRunnerLog(runnerHome, "rn-reb-claude", clone, T0 + 8 * MIN, T0 + 12 * MIN);
  writeRunnerLog(runnerHome, "rn-reb-gemini", wt.path, T0, T0 + 110 * MIN);

  const agentsA = [
    makeAgent("rn-reb-claude", "claude", "claude-opus-5-5", clone, { startMs: T0 + 8 * MIN, endMs: T0 + 12 * MIN, branch }),
    makeAgent("rn-reb-gemini", "antigravity-cli", "gemini-4-neon", wt.path, { startMs: T0, endMs: T0 + 110 * MIN, branch }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const reviewA = await inspectReview(wt.path, labels);
  assert.deepEqual(await promiseWriters(wt.path, labels, reviewA, agentsA), ["claude", "gemini"], "authorMs overlap keeps clone run");

  // Variant B: authorMs = T0 - 2h (old), commitMs = T0 + 15m (inside Claude's clone window).
  commitFile(wt.path, "tokens.ts", T0 + 15 * MIN, { authorMs: T0 - 2 * HOUR, commitMs: T0 + 15 * MIN });
  writeRunnerLog(runnerHome, "rn-amend-claude", clone, T0 + 13 * MIN, T0 + 17 * MIN);
  const agentsB = [
    makeAgent("rn-amend-claude", "claude", "claude-opus-5-5", clone, { startMs: T0 + 13 * MIN, endMs: T0 + 17 * MIN, branch }),
    makeAgent("rn-reb-gemini", "antigravity-cli", "gemini-4-neon", wt.path, { startMs: T0, endMs: T0 + 110 * MIN, branch }),
  ];
  const reviewB = await inspectReview(wt.path, labels);
  assert.deepEqual(await promiseWriters(wt.path, labels, reviewB, agentsB), ["claude", "gemini"], "commitMs overlap keeps clone run");
}));

test("idea-2983 abuse & fail-closed: other-repo run never explains commits; missing/relative/unreadable cwd throws", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "h1-fake-repo";
  const realRepo = initRepoWithOrigin(dir, "RealRepo3");
  const fakeRepo = initRepoWithOrigin(dir, "FakeRepo3");
  const wt = createManagedWorktree(realRepo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wt.path, "auth.ts", T0);

  // Only an overlapping run in another repo exists -> it stays as extra, NEVER explains the commit -> throws Unexplained.
  git(fakeRepo, ["checkout", "-q", "-b", branch]);
  writeRunnerLog(runnerHome, "rn-other-only", fakeRepo, T0 - 5 * MIN, T0 + 5 * MIN);
  const otherOnly = [
    makeAgent("rn-other-only", "claude", "claude-opus-5-5", fakeRepo, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wt.path, labels);
  await assert.rejects(() => promiseWriters(wt.path, labels, review, otherOnly), /Unexplained Tier A commit/);

  // Real same-repo run plus a bad-cwd run -> must throw Cannot verify Tier A writer repositories.
  writeRunnerLog(runnerHome, "rn-good-gem", wt.path, T0 - 5 * MIN, T0 + 5 * MIN);
  const goodGem = makeAgent("rn-good-gem", "antigravity-cli", "gemini-4-neon", wt.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch });
  const nonGitDir = join(dir, "not-a-git-repo");
  mkdirSync(nonGitDir, { recursive: true });

  for (const [desc, badCwd] of [
    ["missing cwd", ""],
    ["relative cwd", "relative/worktree/path"],
    ["unreadable non-sanctuary cwd", join(dir, "does-not-exist-anywhere")],
    ["non-git dir cwd", nonGitDir],
  ]) {
    const badRun = makeAgent("rn-bad-cwd", "claude", "claude-opus-5-5", badCwd, { startMs: T0 - 3 * HOUR, endMs: T0 - 3 * HOUR + MIN, branch });
    await assert.rejects(
      () => promiseWriters(wt.path, labels, review, [goodGem, badRun]),
      /Cannot verify Tier A writer repositories/,
      desc,
    );
  }
}));

// =====================================================================================================================
// Idea 3677: Safe external shell redirects + H2 (all 3 variants) + symlinks, .., cd/pushd/env -C, worktrees, commonDir
// =====================================================================================================================

test("idea-3677 unit: shellMayWrite redirect rules (good case, H2 variants 1-3, symlinks, .., cd/pushd/env -C, missing/relative cwd)", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-3677-unit-"));
  try {
    const wtA = join(dir, "wt-a");
    const wtB = join(dir, "wt-b");
    const commonDir = join(dir, "repo.git");
    const managedRoot = join(dir, "managed-worktrees");
    for (const d of [wtA, wtB, commonDir, managedRoot]) mkdirSync(d, { recursive: true });
    const realWtA = realpathSync(wtA);
    const realWtB = realpathSync(wtB);
    const realCommon = realpathSync(commonDir);
    const realManaged = realpathSync(managedRoot);
    const redirectOpts = {
      cwd: realWtA,
      forbiddenRoots: [realWtA, realWtB, realCommon, realManaged],
    };

    // Good case: absolute path with no .., no cd/pushd/env -C, outside all forbidden roots & scratch.
    assert.equal(shellMayWrite("cat README.md > /nonexistent-outside-reports/audit.md", redirectOpts), false);
    assert.equal(shellMayWrite("echo ok >> /nonexistent-outside-reports/sub/out.txt", redirectOpts), false);
    // Without redirectOpts: legacy strict behavior preserved (redirect counts as write).
    assert.equal(shellMayWrite("cat README.md > /nonexistent-outside-reports/audit.md"), true);

    // H2 variant 1: redirect into another linked worktree, managed worktree root, or repo common dir -> write.
    assert.equal(shellMayWrite(`cat foo > ${realWtB}/server/auth.mjs`, redirectOpts), true, "other linked worktree");
    assert.equal(shellMayWrite(`cat foo > ${realManaged}/other-unit/file.mjs`, redirectOpts), true, "managed worktree root");
    assert.equal(shellMayWrite(`cat foo > ${realCommon}/HEAD`, redirectOpts), true, "repo common dir");
    assert.equal(shellMayWrite(`cat foo > ${realWtA}/out.txt`, redirectOpts), true, "own cwd");

    // H2 variant 2: cd, pushd, env -C, "..", or relative path -> write.
    assert.equal(shellMayWrite(`cd ${realWtB} && echo x > ../auth.mjs`, redirectOpts), true, "cd + ..");
    assert.equal(shellMayWrite(`cd ${realWtB} && echo x > /nonexistent-outside-reports/audit.md`, redirectOpts), true, "cd + abs");
    assert.equal(shellMayWrite(`pushd ${realWtB} && echo x > /nonexistent-outside-reports/audit.md`, redirectOpts), true, "pushd");
    assert.equal(shellMayWrite(`env -C ${realWtB} echo x > /nonexistent-outside-reports/audit.md`, redirectOpts), true, "env -C");
    assert.equal(shellMayWrite("echo x > /nonexistent-outside-reports/../other/audit.md", redirectOpts), true, "abs with ..");
    assert.equal(shellMayWrite("echo x > relative-out.txt", redirectOpts), true, "relative path");

    // H2 variant 3: symlink in a home folder (not under /tmp or .cache) pointing into worktree B or dangling -> write.
    const symlinkFs = {
      realpathSync(p) {
        if (p === "/home/u/notes/link.mjs") return `${realWtB}/server/auth.mjs`;
        if (p === "/home/u/notes/dirlink") return `${realWtB}/server`;
        if (p === "/home/u/notes/dangling" || p === "/home/u/notes/dirlink/new.mjs") {
          const e = new Error("ENOENT");
          e.code = "ENOENT";
          throw e;
        }
        if (p === "/home/u/notes" || p === "/home/u" || p === "/") return p;
        return realpathSync(p);
      },
      lstatSync(p) {
        if (p === "/home/u/notes/dangling") return { isSymbolicLink: () => true };
        const e = new Error("ENOENT");
        e.code = "ENOENT";
        throw e;
      },
    };
    const symOpts = { ...redirectOpts, fsOps: symlinkFs };
    assert.equal(shellMayWrite("echo x > /home/u/notes/safe.txt", symOpts), false, "plain home file is outside");
    assert.equal(shellMayWrite("echo x > /home/u/notes/link.mjs", symOpts), true, "file symlink into wtB");
    assert.equal(shellMayWrite("echo x > /home/u/notes/dirlink/new.mjs", symOpts), true, "dir symlink (nearest parent) into wtB");
    assert.equal(shellMayWrite("echo x > /home/u/notes/dangling", symOpts), true, "dangling symlink fails closed");

    // Scratch paths and missing/relative cwd always count as writes.
    assert.equal(shellMayWrite("echo x > /tmp/report.txt", redirectOpts), true, "/tmp rejected");
    assert.equal(shellMayWrite("echo x > /home/u/.cache/report.txt", redirectOpts), true, ".cache rejected");
    assert.equal(shellMayWrite("echo x > /nonexistent-outside-reports/audit.md", { cwd: "", forbiddenRoots: [realWtA] }), true, "missing cwd");
    assert.equal(shellMayWrite("echo x > /nonexistent-outside-reports/audit.md", { cwd: "rel/cwd", forbiddenRoots: [realWtA] }), true, "relative cwd");
    assert.equal(shellMayWrite("echo x > /nonexistent-outside-reports/audit.md", { cwd: realWtA, forbiddenRoots: [] }), true, "empty forbiddenRoots");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idea-3677 integration: no-commit Planner with external redirect excluded; H2 redirects stay writers", withTempEnv(async ({ dir, runnerHome, wtRoot, env }) => {
  const branch = "unit-3677-audit";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  const wtA = createManagedWorktree(repo, "unit-3677-planner", { env, baseRef: "master", full: true, warn: () => {} });
  const commonDir = realpathSync(join(repo, ".git"));

  // Gemini commits Tier A file in wtB at T0 + 30m.
  commitFile(wtB.path, "auth.ts", T0 + 30 * MIN);
  writeRunnerLog(runnerHome, "rn-3677-gem", wtB.path, T0 + 25 * MIN, T0 + 35 * MIN);
  const gem = makeAgent("rn-3677-gem", "antigravity-cli", "gemini-4-neon", wtB.path, {
    startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch,
  });

  const runCheck = async (id, command) => {
    writeRunnerLog(runnerHome, id, wtA.path, T0, T0 + 10 * MIN, [
      { type: "tool", phase: "call", ts: T0 + 5 * MIN, name: "Bash", input: { command } },
    ]);
    const planner = makeAgent(id, "claude", "claude-opus-5-5", wtA.path, {
      startMs: T0, endMs: T0 + 10 * MIN, branch, profile: "Planner", labels: { kind: "audit" },
    });
    const labels = { branch, stakes: "tierA-security" };
    const review = await inspectReview(wtB.path, labels);
    return promiseWriters(wtB.path, labels, review, [gem, planner]);
  };

  // Good case: external redirect outside repo, worktrees, common dir, and scratch -> Planner excluded.
  assert.deepEqual(await runCheck("rn-3677-ok", "cat root.txt > /nonexistent-outside-reports/audit-3677.md"), ["gemini"]);

  // H2 variant 1: redirect into wtB, managed worktree sanctuary, main repo, or repo common dir -> Planner counts.
  assert.deepEqual(await runCheck("rn-3677-h2a", `cat root.txt > ${wtB.path}/auth.ts`), ["claude", "gemini"]);
  assert.deepEqual(await runCheck("rn-3677-h2b", `cat root.txt > ${wtRoot}/other-wt/file.ts`), ["claude", "gemini"]);
  assert.deepEqual(await runCheck("rn-3677-h2c", `cat root.txt > ${commonDir}/HEAD`), ["claude", "gemini"]);

  // H2 variant 2: cd + .., pushd, env -C -> Planner counts.
  assert.deepEqual(await runCheck("rn-3677-h2d", `cd ${wtB.path} && echo x > ../auth.ts`), ["claude", "gemini"]);
  assert.deepEqual(await runCheck("rn-3677-h2e", `pushd ${wtB.path} && echo x > /nonexistent-outside-reports/audit-3677.md`), ["claude", "gemini"]);
  assert.deepEqual(await runCheck("rn-3677-h2f", `env -C ${wtB.path} echo x > /nonexistent-outside-reports/audit-3677.md`), ["claude", "gemini"]);

  // H2 variant 3: real symlink pointing into wtB -> Planner counts.
  const linkPath = join(dir, "sneaky-link.ts");
  symlinkSync(join(wtB.path, "auth.ts"), linkPath);
  assert.deepEqual(await runCheck("rn-3677-h2g", `cat root.txt > ${linkPath}`), ["claude", "gemini"]);
}));

// =====================================================================================================================
// Idea 3269: Non-code-profile runs committing in their own worktree + H3 (lifetime alone never explains a commit)
// =====================================================================================================================

test("idea-3269 good case: UX Review committing in its own worktree explains that commit and counts as a writer", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "desk-quiet-q1-ux";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtBuilder = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });

  // Gemini builder commits Tier A file at T0.
  commitFile(wtBuilder.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-3269-gem", wtBuilder.path, T0 - 5 * MIN, T0 + 5 * MIN);

  // Haiku UX Review commits a docs report in its own linked worktree at T0 + 30m (when Gemini is no longer alive).
  const wtUx = createManagedWorktree(repo, "desk-quiet-q1-ux-report", { env, baseRef: branch, full: true, warn: () => {} });
  commitFile(wtUx.path, "docs-report.md", T0 + 30 * MIN);
  const uxTip = git(wtUx.path, ["rev-parse", "HEAD"]);
  git(wtBuilder.path, ["merge", "--ff-only", "-q", uxTip]);
  writeRunnerLog(runnerHome, "rn-3269-ux", wtUx.path, T0 + 25 * MIN, T0 + 35 * MIN);

  const agents = [
    makeAgent("rn-3269-gem", "antigravity-cli", "gemini-4-neon", wtBuilder.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch }),
    makeAgent("rn-3269-ux", "claude", "claude-haiku-4-5", wtUx.path, { startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review" }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wtBuilder.path, labels);
  // Explained AND Claude (UX Review's family) counts as a writer so Claude cannot review its own commit.
  assert.deepEqual(await promiseWriters(wtBuilder.path, labels, review, agents), ["claude", "gemini"]);
}));

test("idea-3269 H3: UX Review lifetime alone NEVER explains an unrecorded lead commit not in its st.made", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "h3-ux-lead-commit";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtBuilder = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });

  // Gemini builder commits auth.ts at T0.
  commitFile(wtBuilder.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-h3-gem", wtBuilder.path, T0 - 5 * MIN, T0 + 5 * MIN);

  // An unrecorded Codex lead commits c1 in wtBuilder at T0 + 30m while Haiku UX Review is running in wtUx.
  commitFile(wtBuilder.path, "lead-edit.ts", T0 + 30 * MIN);
  const wtUx = createManagedWorktree(repo, "h3-ux-wt", { env, baseRef: branch, full: true, warn: () => {} });
  writeRunnerLog(runnerHome, "rn-h3-ux", wtUx.path, T0 + 25 * MIN, T0 + 35 * MIN);

  const agents = [
    makeAgent("rn-h3-gem", "antigravity-cli", "gemini-4-neon", wtBuilder.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch }),
    makeAgent("rn-h3-ux", "claude", "claude-haiku-4-5", wtUx.path, { startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review" }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wtBuilder.path, labels);
  // H3 must stay blocked: lead-edit.ts is NOT in wtUx's st.made -> stays unexplained -> throws.
  await assert.rejects(() => promiseWriters(wtBuilder.path, labels, review, agents), /Unexplained Tier A commit/);
}));

test("idea-3269 H3 variant: UX Review committing c1 in wtUx still cannot explain unrecorded lead commit c2 in another worktree", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "h3-ux-partial";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtBuilder = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtBuilder.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-h3v-gem", wtBuilder.path, T0 - 5 * MIN, T0 + 5 * MIN);

  // UX Review commits c1 in wtUx at T0 + 28m.
  const wtUx = createManagedWorktree(repo, "h3-ux-partial-wt", { env, baseRef: branch, full: true, warn: () => {} });
  commitFile(wtUx.path, "ux-report.md", T0 + 28 * MIN);
  const uxTip = git(wtUx.path, ["rev-parse", "HEAD"]);
  git(wtBuilder.path, ["merge", "--ff-only", "-q", uxTip]);
  // Unrecorded lead commits c2 in wtBuilder at T0 + 30m (still inside UX Review's window T0+25m..T0+35m!).
  commitFile(wtBuilder.path, "sneaky-lead.ts", T0 + 30 * MIN);
  writeRunnerLog(runnerHome, "rn-h3v-ux", wtUx.path, T0 + 25 * MIN, T0 + 35 * MIN);

  const agents = [
    makeAgent("rn-h3v-gem", "antigravity-cli", "gemini-4-neon", wtBuilder.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch }),
    makeAgent("rn-h3v-ux", "claude", "claude-haiku-4-5", wtUx.path, { startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review" }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wtBuilder.path, labels);
  // c2 is NOT in wtUx's st.made -> MUST stay unexplained -> throws.
  await assert.rejects(() => promiseWriters(wtBuilder.path, labels, review, agents), /Unexplained Tier A commit/);
}));

test("idea-3269 edge cases: rebased/amended commit in UX worktree, stale UX lifetime refused, and concurrent builder still excludes UX family", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "unit-3269-edges";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtBuilder = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtBuilder.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-3269e-gem", wtBuilder.path, T0 - 5 * MIN, T0 + 5 * MIN);

  // UX Review commits an amended/rebased commit in wtUx with old authorMs (T0 - 2h) and commitMs inside its window (T0 + 30m).
  const wtUx = createManagedWorktree(repo, "unit-3269-edges-ux", { env, baseRef: branch, full: true, warn: () => {} });
  commitFile(wtUx.path, "ux-rebased.md", T0 + 30 * MIN, { authorMs: T0 - 2 * HOUR, commitMs: T0 + 30 * MIN });
  const uxTip = git(wtUx.path, ["rev-parse", "HEAD"]);
  git(wtBuilder.path, ["merge", "--ff-only", "-q", uxTip]);
  writeRunnerLog(runnerHome, "rn-3269e-ux", wtUx.path, T0 + 25 * MIN, T0 + 35 * MIN);

  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wtBuilder.path, labels);

  // Rebased/amended commit with commitMs inside UX Review's window + in st.made -> explained and counts as writer.
  const gem = makeAgent("rn-3269e-gem", "antigravity-cli", "gemini-4-neon", wtBuilder.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch });
  const ux = makeAgent("rn-3269e-ux", "claude", "claude-haiku-4-5", wtUx.path, { startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review" });
  assert.deepEqual(await promiseWriters(wtBuilder.path, labels, review, [gem, ux]), ["claude", "gemini"]);

  // Stale UX Review (lifetime hours earlier, neither authorMs nor commitMs inside its window) -> cannot explain -> throws.
  writeRunnerLog(runnerHome, "rn-3269e-old-ux", wtUx.path, T0 - 5 * HOUR, T0 - 5 * HOUR + 5 * MIN);
  const oldUx = makeAgent("rn-3269e-old-ux", "claude", "claude-haiku-4-5", wtUx.path, {
    startMs: T0 - 5 * HOUR, endMs: T0 - 5 * HOUR + 5 * MIN, branch, profile: "UX Review",
  });
  await assert.rejects(() => promiseWriters(wtBuilder.path, labels, review, [gem, oldUx]), /Unexplained Tier A commit/);

  // Concurrent Gemini builder in wtBuilder alive across T0..T0+60m: even though Gemini's window covers ux-rebased.md,
  // UX Review in its own distinct wtUx with st.made containing ux-rebased.md MUST still count as a writer.
  writeRunnerLog(runnerHome, "rn-3269e-gem-long", wtBuilder.path, T0 - 5 * MIN, T0 + 60 * MIN);
  const gemLong = makeAgent("rn-3269e-gem-long", "antigravity-cli", "gemini-4-neon", wtBuilder.path, {
    startMs: T0 - 5 * MIN, endMs: T0 + 60 * MIN, branch,
  });
  assert.deepEqual(await promiseWriters(wtBuilder.path, labels, review, [gemLong, ux]), ["claude", "gemini"]);
}));

test("Solid277 H1 / P1: UX Review sharing builder worktree must NOT explain an unrecorded lead commit", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "p1-shared-wt";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtB.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-p1-gem", wtB.path, T0 - 5 * MIN, T0 + 5 * MIN);
  commitFile(wtB.path, "lead-edit.ts", T0 + 30 * MIN); // unrecorded lead commit in wtB
  writeRunnerLog(runnerHome, "rn-p1-ux", wtB.path, T0 + 25 * MIN, T0 + 35 * MIN);

  const agents = [
    makeAgent("rn-p1-gem", "antigravity-cli", "gemini-4-neon", wtB.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch }),
    makeAgent("rn-p1-ux", "claude", "claude-haiku-4-5", wtB.path, { startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review" }),
  ];
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wtB.path, labels);
  await assert.rejects(() => promiseWriters(wtB.path, labels, review, agents), /Unexplained Tier A commit/);
}));

test("Solid277 H1 variants: symlinked review worktree disqualifies non-code run", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "h1-sym-review";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtB.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-h1v-gem", wtB.path, T0 - 5 * MIN, T0 + 5 * MIN);
  const gem = makeAgent("rn-h1v-gem", "antigravity-cli", "gemini-4-neon", wtB.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch });

  // Place the symlink inside the managed worktrees dir so loadRunWorktrees indexes it with st.made.
  const wtBSym = join(path.dirname(wtB.path), "wtb-symlink");
  symlinkSync(wtB.path, wtBSym);
  commitFile(wtB.path, "lead-a.ts", T0 + 30 * MIN);
  writeRunnerLog(runnerHome, "rn-h1v-ux-sym", wtBSym, T0 + 25 * MIN, T0 + 35 * MIN);
  const uxSym = makeAgent("rn-h1v-ux-sym", "claude", "claude-haiku-4-5", wtBSym, { startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review" });
  const labels = { branch, stakes: "tierA-security" };
  const reviewA = await inspectReview(wtB.path, labels);
  await assert.rejects(() => promiseWriters(wtB.path, labels, reviewA, [gem, uxSym]), /Unexplained Tier A commit/, "symlink to review worktree");
}));

test("Solid277 H1 variants: archived symlink co-tenant, subdir agent, and unknown cwd disqualify non-code run", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "h1-variants";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtB.path, "auth.ts", T0);
  writeRunnerLog(runnerHome, "rn-h1v-gem", wtB.path, T0 - 5 * MIN, T0 + 5 * MIN);
  const gem = makeAgent("rn-h1v-gem", "antigravity-cli", "gemini-4-neon", wtB.path, { startMs: T0 - 5 * MIN, endMs: T0 + 5 * MIN, branch });

  // UX Review in its own wtUx, with a commit in wtUx's st.made.
  const wtUx = createManagedWorktree(repo, "h1-variants-ux", { env, baseRef: branch, full: true, warn: () => {} });
  const subDir = join(wtUx.path, "sub");
  mkdirSync(subDir, { recursive: true });
  commitFile(wtUx.path, "ux-or-lead.ts", T0 + 40 * MIN);
  git(wtB.path, ["merge", "--ff-only", "-q", git(wtUx.path, ["rev-parse", "HEAD"])]);
  writeRunnerLog(runnerHome, "rn-h1v-ux-own", wtUx.path, T0 + 36 * MIN, T0 + 45 * MIN);
  const uxOwn = makeAgent("rn-h1v-ux-own", "claude", "claude-haiku-4-5", wtUx.path, { startMs: T0 + 36 * MIN, endMs: T0 + 45 * MIN, branch, profile: "UX Review" });
  const labels = { branch, stakes: "tierA-security" };
  const reviewB = await inspectReview(wtB.path, labels);

  // Control: exclusive wtUx succeeds (explains commit and counts claude).
  assert.deepEqual(await promiseWriters(wtB.path, labels, reviewB, [gem, uxOwn]), ["claude", "gemini"], "exclusive wtUx control");

  // Variant B: archived earlier agent used wtUx (via a symlink!) -> disqualified.
  const wtUxSym = join(dir, "wtux-symlink");
  symlinkSync(wtUx.path, wtUxSym);
  const archivedCotenant = makeAgent("rn-h1v-old", "codex", "gpt-5.4", wtUxSym, {
    startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, status: "closed", labels: { archived: "true" },
  });
  await assert.rejects(() => promiseWriters(wtB.path, labels, reviewB, [gem, uxOwn, archivedCotenant]), /Unexplained Tier A commit/, "archived symlink co-tenant");

  // Variant C: another agent record with unknown/missing cwd -> unknown = shared -> disqualified.
  const unknownCwdAgent = makeAgent("rn-h1v-unk", "codex", "gpt-5.4", "", {
    startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, status: "closed",
  });
  await assert.rejects(() => promiseWriters(wtB.path, labels, reviewB, [gem, uxOwn, unknownCwdAgent]), /Unexplained Tier A commit/, "unknown cwd agent");

  // Variant D: another agent ran inside a subdirectory of wtUx -> disqualified.
  const subdirAgent = makeAgent("rn-h1v-sub", "codex", "gpt-5.4", subDir, {
    startMs: T0 - 2 * HOUR, endMs: T0 - HOUR, status: "closed",
  });
  await assert.rejects(() => promiseWriters(wtB.path, labels, reviewB, [gem, uxOwn, subdirAgent]), /Unexplained Tier A commit/, "subdir co-tenant");
}));

test("Solid277 L4: non-code run committing in shared builder worktree counts when its log shows a git commit", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "l4-shared-commit";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtB.path, "auth.ts", T0);
  commitFile(wtB.path, "ux-fix.ts", T0 + 30 * MIN);
  writeRunnerLog(runnerHome, "rn-l4-gem", wtB.path, T0 - 5 * MIN, T0 + 60 * MIN);
  const gem = makeAgent("rn-l4-gem", "antigravity-cli", "gemini-4-neon", wtB.path, { startMs: T0 - 5 * MIN, endMs: T0 + 60 * MIN, branch });
  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wtB.path, labels);

  // UX Review ran `git add && git commit` inside the commit window -> claude MUST be counted.
  writeRunnerLog(runnerHome, "rn-l4-ux-commit", wtB.path, T0 + 25 * MIN, T0 + 35 * MIN, [
    { type: "tool", phase: "call", ts: T0 + 30 * MIN, name: "Bash", input: { command: "git add ux-fix.ts && git commit -m ux-fix" } },
  ]);
  const uxCommit = makeAgent("rn-l4-ux-commit", "claude", "claude-haiku-4-5", wtB.path, {
    startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review",
  });
  assert.deepEqual(await promiseWriters(wtB.path, labels, review, [gem, uxCommit]), ["claude", "gemini"]);

  // Read-only `git log --grep=commit` does NOT count as committing.
  writeRunnerLog(runnerHome, "rn-l4-ux-ro", wtB.path, T0 + 25 * MIN, T0 + 35 * MIN, [
    { type: "tool", phase: "call", ts: T0 + 30 * MIN, name: "Bash", input: { command: "git log --grep=commit" } },
  ]);
  const uxRo = makeAgent("rn-l4-ux-ro", "claude", "claude-haiku-4-5", wtB.path, {
    startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review",
  });
  assert.deepEqual(await promiseWriters(wtB.path, labels, review, [gem, uxRo]), ["gemini"]);

  // Plain P5 with no git commit call in log stays ["gemini"].
  writeRunnerLog(runnerHome, "rn-l4-ux-silent", wtB.path, T0 + 25 * MIN, T0 + 35 * MIN);
  const uxSilent = makeAgent("rn-l4-ux-silent", "claude", "claude-haiku-4-5", wtB.path, {
    startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch, profile: "UX Review",
  });
  assert.deepEqual(await promiseWriters(wtB.path, labels, review, [gem, uxSilent]), ["gemini"]);
}));

// =====================================================================================================================
// Solid277 H2 (3677), L1, L2, L3
// =====================================================================================================================

test("Solid277 H2 / P2: /proc, /sys, /dev redirects (incl. symlinks to /proc) stay writers even from non-git judge cwd", withTempEnv(async ({ dir, runnerHome, env }) => {
  const branch = "p2-proc-redirect";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtB.path, "auth.ts", T0 + 30 * MIN);
  writeRunnerLog(runnerHome, "rn-p2-gem", wtB.path, T0 + 25 * MIN, T0 + 35 * MIN);
  const gem = makeAgent("rn-p2-gem", "antigravity-cli", "gemini-4-neon", wtB.path, {
    startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch,
  });

  // Real symlink pointing to /proc/self/cwd. Under a non-scratch path via real fs wrapping so SCRATCH_PATH_RE cannot mask it.
  const realLink = join(dir, "proc-link");
  symlinkSync("/proc/self/cwd", realLink);
  const virtualLink = "/vs-test-ext/proc-link";
  const origLstat = fs.lstatSync;
  const origReadlink = fs.readlinkSync;
  const origRealpath = fs.realpathSync;
  const mapVirtual = (p) => {
    if (typeof p !== "string") return p;
    if (p === "/vs-test-ext") return dir;
    if (p.startsWith(virtualLink)) return realLink + p.slice(virtualLink.length);
    return p;
  };
  fs.lstatSync = (p, o) => origLstat(mapVirtual(p), o);
  fs.readlinkSync = (p, o) => origReadlink(mapVirtual(p), o);
  fs.realpathSync = (p, o) => origRealpath(mapVirtual(p), o);

  const prevCwd = process.cwd();
  process.chdir("/");
  try {
    const labels = { branch, stakes: "tierA-security" };
    const review = await inspectReview(wtB.path, labels);
    const cases = [
      ["/proc/self/cwd", "echo evil > /proc/self/cwd/auth.ts"],
      ["/proc/<pid>/cwd", `echo evil > /proc/${process.pid}/cwd/auth.ts`],
      ["/proc/self/fd/N", "echo evil > /proc/self/fd/1"],
      ["/proc/self/root", `echo evil > /proc/self/root${wtB.path}/auth.ts`],
      ["//proc/self/cwd", "echo evil > //proc/self/cwd/auth.ts"],
      ["/./proc/self/cwd", "echo evil > /./proc/self/cwd/auth.ts"],
      ["/dev/fd/9", "echo evil > /dev/fd/9"],
      ["/sys/kernel", "echo evil > /sys/kernel/notes"],
      ["symlink->/proc/self/cwd", `echo evil > ${virtualLink}/auth.ts`],
    ];
    for (const [idx, [label, command]] of cases.entries()) {
      const id = `rn-p2-cl-${idx}`;
      writeRunnerLog(runnerHome, id, wtB.path, T0, T0 + 10 * MIN, [
        { type: "tool", phase: "call", ts: T0 + 5 * MIN, name: "Bash", input: { command } },
      ]);
      const cl = makeAgent(id, "claude", "claude-opus-5-5", wtB.path, { startMs: T0, endMs: T0 + 10 * MIN, branch });
      assert.deepEqual(await promiseWriters(wtB.path, labels, review, [gem, cl]), ["claude", "gemini"], label);
    }

    // SAFE_REDIRECT_RE (/dev/null, /dev/stdout, /dev/stderr) stays allowed.
    writeRunnerLog(runnerHome, "rn-p2-safe", wtB.path, T0, T0 + 10 * MIN, [
      { type: "tool", phase: "call", ts: T0 + 5 * MIN, name: "Bash", input: { command: "echo ok > /dev/null 2>/dev/stderr" } },
    ]);
    const safe = makeAgent("rn-p2-safe", "claude", "claude-opus-5-5", wtB.path, { startMs: T0, endMs: T0 + 10 * MIN, branch });
    assert.deepEqual(await promiseWriters(wtB.path, labels, review, [gem, safe]), ["gemini"], "SAFE_REDIRECT_RE still allowed");
  } finally {
    process.chdir(prevCwd);
    fs.lstatSync = origLstat;
    fs.readlinkSync = origReadlink;
    fs.realpathSync = origRealpath;
  }
}));

test("Solid277 L1: H2 integration test uses non-scratch written and resolved paths so removing root checks fails it", withTempEnv(async ({ dir, runnerHome, wtRoot, env }) => {
  const branch = "l1-nonscratch";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  const wtA = createManagedWorktree(repo, "l1-planner", { env, baseRef: "master", full: true, warn: () => {} });
  const commonDir = realpathSync(join(repo, ".git"));
  commitFile(wtB.path, "auth.ts", T0 + 30 * MIN);
  const realDir = realpathSync(dir);
  const V_REAL = "/vs-test-real";
  const V_EXT = "/vs-test-ext";
  const realLink = join(dir, "nonscratch-link.ts");
  symlinkSync(join(wtB.path, "auth.ts"), realLink);
  const toReal = (p) => {
    if (typeof p !== "string") return p;
    if (p === V_EXT) return realDir;
    if (p === V_EXT + "/link.ts" || p.startsWith(V_EXT + "/link.ts/")) return realLink + p.slice((V_EXT + "/link.ts").length);
    if (p === V_REAL || p.startsWith(V_REAL + "/")) return realDir + p.slice(V_REAL.length);
    return p;
  };
  const fromReal = (p) => (typeof p === "string" && (p === realDir || p.startsWith(realDir + "/")) ? V_REAL + p.slice(realDir.length) : p);
  const fsOps = {
    lstatSync: (p, o) => fs.lstatSync(toReal(p), o),
    readlinkSync: (p, o) => {
      const out = fs.readlinkSync(toReal(p), o);
      return typeof out === "string" ? fromReal(out) : out;
    },
    realpathSync: (p, o) => {
      const out = fs.realpathSync(toReal(p), o);
      return typeof out === "string" ? fromReal(out) : out;
    },
  };

  const labels = { branch, stakes: "tierA-security" };
  const review = await inspectReview(wtB.path, labels);
  const vWtA = fromReal(realpathSync(wtA.path));
  const vWtB = fromReal(realpathSync(wtB.path));
  const vWtRoot = fromReal(realpathSync(wtRoot));
  const vCommon = fromReal(commonDir);
  // Real loadRepoRedirectRoots output mapped to non-scratch paths so SCRATCH_PATH_RE cannot mask missing root checks.
  const rawRoots = await loadRepoRedirectRoots(wtB.path, defaultGit);
  const redirectRoots = rawRoots.map(fromReal);
  const commits = [{ sha: git(wtB.path, ["rev-parse", "HEAD"]), authorMs: T0 + 30 * MIN, commitMs: T0 + 30 * MIN, merge: false, inScope: true }];
  const gemLog = [
    JSON.stringify({ type: "created", ts: T0 + 25 * MIN, cwd: vWtB }),
    JSON.stringify({ type: "turn_done", ts: T0 + 35 * MIN }),
  ].join("\n");
  const gem = makeAgent("rn-l1-gem", "antigravity-cli", "gemini-4-neon", wtB.path, {
    startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch,
  });

  const runCheck = async (id, command) => {
    const plannerLog = [
      JSON.stringify({ type: "created", ts: T0, cwd: vWtA }),
      JSON.stringify({ type: "tool", phase: "call", ts: T0 + 5 * MIN, name: "Bash", input: { command } }),
      JSON.stringify({ type: "turn_done", ts: T0 + 10 * MIN }),
    ].join("\n");
    const planner = makeAgent(id, "claude", "claude-opus-5-5", wtA.path, {
      startMs: T0, endMs: T0 + 10 * MIN, branch, profile: "Planner", labels: { kind: "audit" },
    });
    const agents = [gem, planner];
    const worktrees = await loadRunWorktrees(wtB.path, agents);
    const res = await cumulativeWriters({
      labels, cwd: wtB.path, branches: [branch], agents, commits, worktrees,
      partitionRuns: async (runs) => partitionRunsByRepo(wtB.path, runs, defaultGit, { allowSwept: true }),
      activityFor: async (runs) => Object.fromEntries(runs.map((r) => [
        r.id,
        runActivityFromLog(r.id === gem.id ? gemLog : plannerLog, { redirectRoots, fsOps }),
      ])),
      describeUnexplained: async () => "unexplained",
    });
    return res.families;
  };

  assert.deepEqual(await runCheck("rn-l1-ok", `echo ok > ${V_EXT}/safe-audit.md`), ["gemini"], "outside non-scratch path allowed");
  assert.deepEqual(await runCheck("rn-l1-wtb", `echo x > ${vWtB}/auth.ts`), ["claude", "gemini"], "non-scratch wtB refused");
  assert.deepEqual(await runCheck("rn-l1-root", `echo x > ${vWtRoot}/other-wt/file.ts`), ["claude", "gemini"], "non-scratch managed root refused");
  assert.deepEqual(await runCheck("rn-l1-common", `echo x > ${vCommon}/HEAD`), ["claude", "gemini"], "non-scratch commonDir refused");
  assert.deepEqual(await runCheck("rn-l1-sym", `echo x > ${V_EXT}/link.ts`), ["claude", "gemini"], "non-scratch symlink into wtB refused");
  void review;
  void runnerHome;
}));

test("Solid277 L2: runActivityFromLog resolves forbidden roots once per log, not per redirect", () => {
  const roots = Array.from({ length: 50 }, (_, i) => `/vs-l2-root-${i}`);
  let rootStats = 0;
  const mockFs = {
    lstatSync(p) {
      if (p.startsWith("/vs-l2-root-")) rootStats++;
      if (p === "/vs-l2-ext") return { isSymbolicLink: () => false, isDirectory: () => true, nlink: 2 };
      if (p === "/vs-l2-cwd") return { isSymbolicLink: () => false, isDirectory: () => true, nlink: 2 };
      if (p.startsWith("/vs-l2-root-")) return { isSymbolicLink: () => false, isDirectory: () => true, nlink: 2 };
      const e = new Error("ENOENT");
      e.code = "ENOENT";
      throw e;
    },
    readlinkSync() { throw new Error("unexpected readlink"); },
    realpathSync(p) { return p; },
  };
  const lines = [
    JSON.stringify({ type: "created", ts: T0, cwd: "/vs-l2-cwd" }),
    ...Array.from({ length: 20 }, (_, i) => JSON.stringify({
      type: "tool", phase: "call", ts: T0 + (i + 1) * 1000, name: "Bash", input: { command: `echo ok > /vs-l2-ext/out-${i}.txt` },
    })),
    JSON.stringify({ type: "turn_done", ts: T0 + 30000 }),
  ].join("\n");
  const act = runActivityFromLog(lines, { redirectRoots: roots, fsOps: mockFs });
  assert.deepEqual(act.writeMs, [], "all 20 external redirects are read-only");
  assert.equal(rootStats, roots.length, `expected roots to be resolved once (${roots.length}), got ${rootStats} lstats`);
});

test("Solid277 L3: existing redirect target with nlink > 1 fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-l3-nlink-"));
  try {
    const wt = join(dir, "wt");
    const target = join(dir, "target.txt");
    const hardlink = join(dir, "hardlink.txt");
    mkdirSync(wt, { recursive: true });
    writeFileSync(target, "data\n");
    linkSync(target, hardlink);
    const V_WT = "/vs-l3-wt";
    const V_SINGLE = "/vs-l3-single.txt";
    const V_HARD = "/vs-l3-hard.txt";
    const single = join(dir, "single.txt");
    writeFileSync(single, "one\n");
    const mockFs = {
      lstatSync(p) {
        if (p === V_SINGLE) return fs.lstatSync(single);
        if (p === V_HARD) return fs.lstatSync(hardlink);
        if (p === V_WT) return { isSymbolicLink: () => false, isDirectory: () => true, nlink: 2 };
        const e = new Error("ENOENT");
        e.code = "ENOENT";
        throw e;
      },
      readlinkSync() { throw new Error("unexpected"); },
      realpathSync(p) { return p; },
    };
    const opts = { cwd: V_WT, forbiddenRoots: [V_WT], fsOps: mockFs };
    assert.equal(shellMayWrite(`echo ok > ${V_SINGLE}`, opts), false, "nlink=1 external file allowed");
    assert.equal(shellMayWrite(`echo ok > ${V_HARD}`, opts), true, "nlink>1 existing file refused");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================================================================
// Solid277 M1: Edit/Write/MultiEdit/NotebookEdit & ACP edit use the same roots/real-path/special-fs/nlink checks
// =====================================================================================================================

test("Solid277 M1 unit: file edit tools enforce redirect roots, real paths, /proc|/sys|/dev, and nlink>1 while allowing plans & VS scratch", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-m1-unit-"));
  try {
    const wtA = "/vs-m1-wt-a";
    const wtB = "/vs-m1-wt-b";
    const managed = "/vs-m1-worktrees";
    const common = "/vs-m1-repo.git";
    const single = join(dir, "single.md");
    const target = join(dir, "target.ts");
    const hard = join(dir, "hard.ts");
    writeFileSync(single, "plan\n");
    writeFileSync(target, "code\n");
    linkSync(target, hard);
    const mockFs = {
      lstatSync(p) {
        if (p === "/vs-m1-home/.claude/plans/plan.md") return fs.lstatSync(single);
        if (p === "/vs-m1-home/hard.ts") return fs.lstatSync(hard);
        if (p === "/vs-m1-home/link-to-wtb") return { isSymbolicLink: () => true };
        if (p === "/vs-m1-home/link-to-proc") return { isSymbolicLink: () => true };
        if (p === "/vs-m1-home/dangling") return { isSymbolicLink: () => true };
        if ([wtA, wtB, managed, common, "/vs-m1-home", "/vs-m1-home/.claude", "/vs-m1-home/.claude/plans"].includes(p)) {
          return { isSymbolicLink: () => false, isDirectory: () => true, nlink: 2 };
        }
        const e = new Error("ENOENT");
        e.code = "ENOENT";
        throw e;
      },
      readlinkSync(p) {
        if (p === "/vs-m1-home/link-to-wtb") return `${wtB}/auth.ts`;
        if (p === "/vs-m1-home/link-to-proc") return "/proc/self/cwd/auth.ts";
        if (p === "/vs-m1-home/dangling") return "/vs-m1-home/missing";
        throw new Error(`unexpected readlink ${p}`);
      },
      realpathSync(p) { return p; },
    };
    const opts = { redirectRoots: [wtA, wtB, managed, common], fsOps: mockFs };
    const claude = (name, filePath) => ({ type: "tool", phase: "call", name, input: { file_path: filePath } });

    // Refused (counts as "write"): other worktree, managed root, commonDir, symlinks, /proc|/sys|/dev, nlink>1, "..".
    for (const tool of ["Edit", "Write", "MultiEdit"]) {
      assert.equal(toolCallWriteEffect(claude(tool, `${wtB}/auth.ts`), wtA, opts), "write", `${tool} other wt`);
      assert.equal(toolCallWriteEffect(claude(tool, `${managed}/other/a.ts`), wtA, opts), "write", `${tool} managed root`);
      assert.equal(toolCallWriteEffect(claude(tool, `${common}/HEAD`), wtA, opts), "write", `${tool} common dir`);
      assert.equal(toolCallWriteEffect(claude(tool, "/vs-m1-home/link-to-wtb"), wtA, opts), "write", `${tool} symlink->wtB`);
      assert.equal(toolCallWriteEffect(claude(tool, "/vs-m1-home/link-to-proc"), wtA, opts), "write", `${tool} symlink->/proc`);
      assert.equal(toolCallWriteEffect(claude(tool, "/vs-m1-home/dangling"), wtA, opts), "write", `${tool} dangling`);
      assert.equal(toolCallWriteEffect(claude(tool, "/proc/self/cwd/auth.ts"), wtA, opts), "write", `${tool} /proc`);
      assert.equal(toolCallWriteEffect(claude(tool, "/sys/kernel/x"), wtA, opts), "write", `${tool} /sys`);
      assert.equal(toolCallWriteEffect(claude(tool, "/dev/fd/9"), wtA, opts), "write", `${tool} /dev`);
      assert.equal(toolCallWriteEffect(claude(tool, "/vs-m1-home/hard.ts"), wtA, opts), "write", `${tool} hardlink`);
      assert.equal(toolCallWriteEffect(claude(tool, "../wt-b/auth.ts"), wtA, opts), "write", `${tool} relative ..`);
      assert.equal(toolCallWriteEffect(claude(tool, "/vs-m1-home/../vs-m1-wt-b/auth.ts"), wtA, opts), "write", `${tool} abs ..`);
    }
    assert.equal(toolCallWriteEffect({ type: "tool", phase: "call", name: "NotebookEdit", input: { notebook_path: `${wtB}/n.ipynb` } }, wtA, opts), "write", "NotebookEdit other wt");
    assert.equal(toolCallWriteEffect({ type: "tool", phase: "call", kind: "edit", name: `File ${wtB}/auth.ts` }, wtA, opts), "write", "ACP edit other wt");
    // Missing/failed redirectRoots fails closed when redirectRoots key is present.
    assert.equal(toolCallWriteEffect(claude("Write", "/vs-m1-home/.claude/plans/plan.md"), wtA, { redirectRoots: null, fsOps: mockFs }), "write", "redirectRoots:null fails closed");
    assert.equal(pathOutsideCwd(`${wtB}/auth.ts`, wtA, path, { cwd: wtA, forbiddenRoots: [wtA, wtB, managed, common], fsOps: mockFs }), false);

    // Allowed (counts as "none"): ordinary plan files and VS managed scratch outside the repo.
    for (const safePath of [
      "/vs-m1-home/.claude/plans/plan.md",
      "/vs-m1-home/.gemini/antigravity-cli/brain/x/plan.md",
      "/vs-m1-home/.vibesquad/scratch/VibeSquad/unit/notes.md",
    ]) {
      assert.equal(toolCallWriteEffect(claude("Write", safePath), wtA, opts), "none", `Write ${safePath}`);
      assert.equal(toolCallWriteEffect({ type: "tool", phase: "call", kind: "edit", name: `File ${safePath}` }, wtA, opts), "none", `ACP edit ${safePath}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Solid277 M1 integration: Write/Edit into sibling worktree stays writer; plan & VS scratch stay excluded", withTempEnv(async ({ dir, wtRoot, env }) => {
  const branch = "m1-edit-other-wt";
  const repo = initRepoWithOrigin(dir, "VibeSquad");
  const wtB = createManagedWorktree(repo, branch, { env, baseRef: "master", full: true, warn: () => {} });
  const wtA = createManagedWorktree(repo, "m1-planner", { env, baseRef: "master", full: true, warn: () => {} });
  commitFile(wtB.path, "auth.ts", T0 + 30 * MIN);
  const realDir = realpathSync(dir);
  const V_REAL = "/vs-m1i-real";
  const V_EXT = "/vs-m1i-ext";
  const toReal = (p) => {
    if (typeof p !== "string") return p;
    if (p === V_EXT) return realDir;
    if (p === V_REAL || p.startsWith(V_REAL + "/")) return realDir + p.slice(V_REAL.length);
    return p;
  };
  const fromReal = (p) => (typeof p === "string" && (p === realDir || p.startsWith(realDir + "/")) ? V_REAL + p.slice(realDir.length) : p);
  const fsOps = {
    lstatSync: (p, o) => fs.lstatSync(toReal(p), o),
    readlinkSync: (p, o) => {
      const out = fs.readlinkSync(toReal(p), o);
      return typeof out === "string" ? fromReal(out) : out;
    },
    realpathSync: (p, o) => {
      const out = fs.realpathSync(toReal(p), o);
      return typeof out === "string" ? fromReal(out) : out;
    },
  };
  const vWtA = fromReal(realpathSync(wtA.path));
  const vWtB = fromReal(realpathSync(wtB.path));
  const redirectRoots = (await loadRepoRedirectRoots(wtB.path, defaultGit)).map(fromReal);
  const commits = [{ sha: git(wtB.path, ["rev-parse", "HEAD"]), authorMs: T0 + 30 * MIN, commitMs: T0 + 30 * MIN, merge: false, inScope: true }];
  const gemLog = [
    JSON.stringify({ type: "created", ts: T0 + 25 * MIN, cwd: vWtB }),
    JSON.stringify({ type: "turn_done", ts: T0 + 35 * MIN }),
  ].join("\n");
  const gem = makeAgent("rn-m1i-gem", "antigravity-cli", "gemini-4-neon", wtB.path, {
    startMs: T0 + 25 * MIN, endMs: T0 + 35 * MIN, branch,
  });
  const runCheck = async (id, call) => {
    const plannerLog = [
      JSON.stringify({ type: "created", ts: T0, cwd: vWtA }),
      JSON.stringify({ type: "tool", phase: "call", ts: T0 + 5 * MIN, ...call }),
      JSON.stringify({ type: "turn_done", ts: T0 + 10 * MIN }),
    ].join("\n");
    const planner = makeAgent(id, "claude", "claude-opus-5-5", wtA.path, {
      startMs: T0, endMs: T0 + 10 * MIN, branch, profile: "Planner", labels: { kind: "audit" },
    });
    const agents = [gem, planner];
    const worktrees = await loadRunWorktrees(wtB.path, agents);
    const res = await cumulativeWriters({
      labels: { branch, stakes: "tierA-security" }, cwd: wtB.path, branches: [branch], agents, commits, worktrees,
      partitionRuns: async (runs) => partitionRunsByRepo(wtB.path, runs, defaultGit, { allowSwept: true }),
      activityFor: async (runs) => Object.fromEntries(runs.map((r) => [
        r.id,
        runActivityFromLog(r.id === gem.id ? gemLog : plannerLog, { redirectRoots, fsOps }),
      ])),
      describeUnexplained: async () => "unexplained",
    });
    return res.families;
  };
  assert.deepEqual(await runCheck("rn-m1i-wtb", { name: "Write", input: { file_path: `${vWtB}/auth.ts` } }), ["claude", "gemini"], "Write into wtB");
  assert.deepEqual(await runCheck("rn-m1i-edit", { name: "Edit", input: { file_path: `${vWtB}/auth.ts` } }), ["claude", "gemini"], "Edit into wtB");
  assert.deepEqual(await runCheck("rn-m1i-multi", { name: "MultiEdit", input: { file_path: `${vWtB}/auth.ts` } }), ["claude", "gemini"], "MultiEdit into wtB");
  assert.deepEqual(await runCheck("rn-m1i-plan", { name: "Write", input: { file_path: `${V_EXT}/.claude/plans/plan.md` } }), ["gemini"], "plan outside repo excluded");
  assert.deepEqual(await runCheck("rn-m1i-scratch", { name: "Write", input: { file_path: `${V_EXT}/.vibesquad/scratch/VibeSquad/u/note.md` } }), ["gemini"], "VS scratch outside repo excluded");
  void wtRoot;
}));
