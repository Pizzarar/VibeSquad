// idea-3000: `vs worktree create <unit> [<base-ref> | --base <ref>]` must honor positional
// and flag base refs, validate that the ref resolves to a commit, and refuse unknown flags
// or extra unexpected arguments loudly instead of silently branching off origin/master.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createManagedWorktree } from "../server/team-worktrees.mjs";

const VS_CLI = resolve(import.meta.dirname, "..", "cli", "vs.mjs");

const runGit = (args, cwd) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
  }).trim();

function runVs(args, { cwd, env }) {
  return spawnSync(process.execPath, [VS_CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
}

function initOriginAndClone(root) {
  const origin = join(root, "origin.git");
  const pusher = join(root, "pusher");
  const clone = join(root, "clone");
  execFileSync("git", ["init", "-q", "--bare", origin], { windowsHide: true });
  execFileSync("git", ["init", "-q", "-b", "master", pusher], { windowsHide: true });
  runGit(["remote", "add", "origin", origin], pusher);

  writeFileSync(join(pusher, "file.txt"), "v1-base\n");
  runGit(["add", "file.txt"], pusher);
  runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "c1-base"], pusher);
  const c1 = runGit(["rev-parse", "HEAD"], pusher);

  writeFileSync(join(pusher, "file.txt"), "v2-origin-tip\n");
  runGit(["add", "file.txt"], pusher);
  runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "c2-origin-tip"], pusher);
  const c2 = runGit(["rev-parse", "HEAD"], pusher);

  runGit(["push", "-q", "-u", "origin", "master"], pusher);
  execFileSync("git", ["clone", "-q", "-c", "core.autocrlf=false", origin, clone], { windowsHide: true });

  // Also create a side branch off c1 so we can test branch-name refs as well as SHAs.
  runGit(["branch", "pinned-base", c1], clone);
  return { clone, c1, c2 };
}

test("idea-3000: vs worktree create honors positional <ref> (short SHA and branch) and --base <ref> instead of origin/master", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-3000-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { clone, c1, c2 } = initOriginAndClone(root);
    assert.notEqual(c1, c2);
    const shortC1 = c1.slice(0, 8);

    // 1. Positional short SHA: `vs worktree create <unit> <short-sha>`
    const rPosSha = runVs(["worktree", "create", "neon-pos-sha", shortC1], { cwd: clone, env });
    assert.equal(rPosSha.status, 0, rPosSha.stderr);
    const posShaPath = rPosSha.stdout.trim();
    assert.equal(runGit(["rev-parse", "HEAD"], posShaPath), c1);
    assert.equal(readFileSync(join(posShaPath, "file.txt"), "utf8"), "v1-base\n");

    // 2. Positional branch name: `vs worktree create <unit> <branch-ref>`
    const rPosBranch = runVs(["worktree", "create", "neon-pos-branch", "pinned-base", "--json"], { cwd: clone, env });
    assert.equal(rPosBranch.status, 0, rPosBranch.stderr);
    const posBranchOut = JSON.parse(rPosBranch.stdout);
    assert.equal(runGit(["rev-parse", "HEAD"], posBranchOut.path), c1);

    // 3. Explicit --base <ref>: `vs worktree create <unit> --base <short-sha>`
    const rFlagBase = runVs(["worktree", "create", "neon-flag-base", "--base", shortC1], { cwd: clone, env });
    assert.equal(rFlagBase.status, 0, rFlagBase.stderr);
    const flagBasePath = rFlagBase.stdout.trim();
    assert.equal(runGit(["rev-parse", "HEAD"], flagBasePath), c1);
    assert.equal(readFileSync(join(flagBasePath, "file.txt"), "utf8"), "v1-base\n");

    // 4. Control: without a base ref, it still branches off origin/master (c2).
    const rDefault = runVs(["worktree", "create", "neon-default"], { cwd: clone, env });
    assert.equal(rDefault.status, 0, rDefault.stderr);
    assert.equal(runGit(["rev-parse", "HEAD"], rDefault.stdout.trim()), c2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-3000: invalid/unknown base ref refuses loudly without creating a worktree or branch", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-3000-badref-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { clone, c1, c2 } = initOriginAndClone(root);

    for (const args of [
      ["worktree", "create", "unit-bad-pos", "deadbeef0000"],
      ["worktree", "create", "unit-bad-flag", "--base", "refs/heads/does-not-exist"],
    ]) {
      const r = runVs(args, { cwd: clone, env });
      assert.notEqual(r.status, 0, `expected failure for ${args.join(" ")}`);
      assert.match(r.stderr, /baseRef not found/);
      const unit = args[2];
      assert.equal(existsSync(join(wtDir, "clone", unit)), false, `worktree dir must not exist for ${unit}`);
      const refCheck = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${unit}`], { cwd: clone });
      assert.notEqual(refCheck.status, 0, `branch ${unit} must not be created`);
    }

    assert.throws(
      () => createManagedWorktree(clone, "unit-direct-bad", { env, baseRef: "no-such-commit" }),
      /baseRef not found/,
    );
    assert.throws(
      () => createManagedWorktree(clone, "unit-direct-empty", { env, baseRef: "   " }),
      /invalid worktree baseRef/,
    );

    // Existing branch at c2 must refuse loudly if caller asks for baseRef c1.
    runGit(["branch", "existing-at-c2", c2], clone);
    const rMismatch = runVs(["worktree", "create", "existing-at-c2", c1.slice(0, 8)], { cwd: clone, env });
    assert.notEqual(rMismatch.status, 0);
    assert.match(rMismatch.stderr, /already exists at .* differs from baseRef/);
    assert.equal(existsSync(join(wtDir, "clone", "existing-at-c2")), false);

    // Existing branch already at c1 succeeds when baseRef resolves to c1.
    runGit(["branch", "existing-at-c1", c1], clone);
    const rMatch = runVs(["worktree", "create", "existing-at-c1", c1.slice(0, 8)], { cwd: clone, env });
    assert.equal(rMatch.status, 0, rMatch.stderr);
    assert.equal(runGit(["rev-parse", "HEAD"], rMatch.stdout.trim()), c1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-4396: a managed worktree can start on the real branch without creating a folder-named ref", (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-4396-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  runGit(["init", "-q", "-b", "master", repo], root);
  runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"], repo);
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  const result = runVs(["worktree", "create", "unit-folder", "--branch", "real-unit", "--base", "master", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const worktree = JSON.parse(result.stdout);
  assert.equal(worktree.path, join(wtDir, "repo", "unit-folder"));
  assert.equal(worktree.branch, "real-unit");
  assert.equal(runGit(["symbolic-ref", "--short", "HEAD"], worktree.path), "real-unit");
  assert.equal(runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repo), "master\nreal-unit");

  const invalid = runVs(["worktree", "create", "..", "--branch", "invalid-unit", "--base", "master"], { cwd: repo, env });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /invalid worktree unit/);
  assert.equal(runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repo), "master\nreal-unit");
});

test("idea-4396: --branch checks out an existing branch and honors a positional base for a new branch", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-4396-branch-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { clone, c1 } = initOriginAndClone(root);
    const existing = runVs(["worktree", "create", "existing-folder", "--branch", "pinned-base", "--json"], { cwd: clone, env });
    assert.equal(existing.status, 0, existing.stderr);
    const newBranch = runVs(["worktree", "create", "new-folder", c1, "--branch", "real-new", "--json"], { cwd: clone, env });
    assert.equal(newBranch.status, 0, newBranch.stderr);
    for (const [result, folder, branch] of [[existing, "existing-folder", "pinned-base"], [newBranch, "new-folder", "real-new"]]) {
      const { path } = JSON.parse(result.stdout);
      assert.equal(path, join(wtDir, "clone", folder));
      assert.equal(runGit(["symbolic-ref", "--short", "HEAD"], path), branch);
      assert.equal(runGit(["rev-parse", "HEAD"], path), c1);
    }
    assert.equal(runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], clone), "master\npinned-base\nreal-new");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-4396: worktree creation rejects leading dashes in branch and unit names", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-4396-dash-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { clone, c1 } = initOriginAndClone(root);
    const cases = [
      ["unit", "--branch=-bad"],
      ["-bad", "--branch", "real"],
      [" -bad", "--branch", "real"],
    ];
    for (const args of cases) {
      const result = runVs(["worktree", "create", ...args, "--base", c1], { cwd: clone, env });
      assert.notEqual(result.status, 0, args.join(" "));
      assert.match(result.stderr, /unknown option "-bad"/);
    }
    for (const unit of ["-bad", " -bad"]) {
      assert.throws(() => createManagedWorktree(clone, "real", { env, baseRef: c1, unit }), /invalid worktree unit/);
    }
    assert.equal(existsSync(wtDir), false);
    assert.equal(runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], clone), "master\npinned-base");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-3000: unexpected extra positional args and unknown/unsupported flags refuse loudly", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-3000-args-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { clone, c1 } = initOriginAndClone(root);
    const shortC1 = c1.slice(0, 8);

    const badCases = [
      { args: ["worktree", "create", "u-extra", shortC1, "extra-arg"], pattern: /unexpected extra argument/ },
      { args: ["worktree", "create", "u-both-base", shortC1, "--base", shortC1], pattern: /not both/ },
      { args: ["worktree", "create", "u-empty-base", "--base="], pattern: /--base requires a non-empty ref/ },
      { args: ["worktree", "create", "u-missing-base", "--base", "--json"], pattern: /--base needs a value/ },
      { args: ["worktree", "create", "u-unknown-flag", "--from", shortC1], pattern: /unknown option "--from"/ },
      { args: ["worktree", "create", "u-global-ref", "--ref", shortC1], pattern: /unknown option "--ref"/ },
      { args: ["worktree", "create", "u-global-commit", "--commit", shortC1], pattern: /unknown option "--commit"/ },
      { args: ["worktree", "create", "u-global-apply", "--apply"], pattern: /unknown option "--apply"/ },
      { args: ["worktree", "create", "u-short-flag", "-b", shortC1], pattern: /unknown option "-b"/ },
    ];

    for (const { args, pattern } of badCases) {
      const r = runVs(args, { cwd: clone, env });
      assert.notEqual(r.status, 0, `expected non-zero exit for: vs ${args.join(" ")}`);
      assert.match(r.stderr, pattern, `unexpected stderr for vs ${args.join(" ")}: ${r.stderr}`);
      assert.equal(existsSync(join(wtDir, "clone", args[2])), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-3000: vs --help, vs worktree --help, and vs worktree help document base-ref usage", () => {
  const env = { ...process.env };
  for (const args of [["--help"], ["worktree", "--help"], ["worktree", "help"]]) {
    const r = runVs(args, { cwd: process.cwd(), env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /vs worktree create <unit> \[<base-ref> \| --base <ref>\]/);
  }
});
