// idea-3572 (@bug): a merge commit whose tree equals one of its parents (e.g. `git merge -s ours`) adds no content of
// its own, so Tier A writer evidence comes from the parent commits rather than refusing the merge commit itself.
// Real conflict resolutions (tree differs from all parents) and unexplained parent commits must still refuse.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectReview, promiseWriters } from "../server/review-risk.mjs";
import { defaultGit, isCleanMerge, isNoopMerge } from "../server/review-writer-evidence.mjs";

const UNIT = "unit-noop-merge";
const T0 = Date.parse("2026-12-23T06:00:00Z");
const MIN = 60 * 1000;

const git = (cwd, args, ms = T0) => {
  const iso = new Date(ms).toISOString();
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: iso,
      GIT_COMMITTER_DATE: iso,
    },
  }).trim();
};

const commitFile = (repo, relPath, content, ms = T0) => {
  const full = join(repo, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  git(repo, ["add", relPath], ms);
  git(repo, ["commit", "-q", "-m", `update ${relPath}`], ms);
  return git(repo, ["rev-parse", "HEAD"], ms);
};

const withRepo = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-noop-merge-"));
  const repo = join(dir, "worktrees", UNIT);
  try {
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "master"]);
    commitFile(repo, "shared.txt", "base\n", T0 - 10 * MIN);
    commitFile(repo, "test/token-flag-readers-2821.test.mjs", "base test\n", T0 - 10 * MIN);
    const root = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/master", root]);
    await fn({ dir, repo, root });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const writerRun = (id, provider, model, cwd, from, to, stakes = "normal") => ({
  id,
  provider,
  model,
  cwd,
  status: "idle",
  title: "Bug · unit",
  labels: { role: "worker", profile: "Implement", team: "vibesquad", lane: "bug-chaser", stakes },
  createdAt: new Date(from).toISOString(),
  updatedAt: new Date(to).toISOString(),
});

test("idea-3572 (a): -s ours merge with tree == parent1 needs no writer run for the merge",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    // Parent 1 edits both a conflicting file and a Tier A ("token") test file.
    const parentCommit = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "ours token test\n", T0);
    commitFile(repo, "shared.txt", "ours\n", T0 + MIN);

    // Side branch edits shared.txt differently so merge-tree conflicts (isCleanMerge === false).
    const side = join(dir, "worktrees", "side-branch");
    git(repo, ["worktree", "add", "-q", "-b", "side-branch", side, root]);
    const sideCommit = commitFile(side, "shared.txt", "theirs\n", T0 + 10 * MIN);

    // Lead performs `-s ours` merge later, with no writer run covering the merge timestamp.
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-branch"], T0 + 3 * 60 * MIN);
    const merge = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(git(repo, ["show", "--cc", "--format=", merge]), "");
    assert.equal(await isCleanMerge(repo, merge), false);
    assert.equal(await isNoopMerge(repo, merge), true);

    const agents = [
      writerRun("rn-gemini-ours", "antigravity-cli", "gemini-4-neon", repo, T0 - MIN, T0 + 2 * MIN, "normal"),
      writerRun("rn-claude-side", "claude", "claude-opus-5-5", side, T0 + 9 * MIN, T0 + 11 * MIN, "normal"),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.stakes, "tierA-security");
    assert.ok(review.matches.some(m => m.path === "test/token-flag-readers-2821.test.mjs"));
    assert.deepEqual(await promiseWriters(repo, labels, review, agents), ["claude", "gemini"]);

    // sanity: the parent commit SHA was distinct from merge
    assert.notEqual(parentCommit, merge);
    assert.notEqual(sideCommit, merge);
  }),
);

test("idea-3572 (a2): merge whose tree == parent2 verbatim is also a no-op merge",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "shared.txt", "ours\n", T0);

    const side = join(dir, "worktrees", "side-theirs");
    git(repo, ["worktree", "add", "-q", "-b", "side-theirs", side, root]);
    commitFile(side, "shared.txt", "theirs\n", T0 + 10 * MIN);
    commitFile(side, "test/token-flag-readers-2821.test.mjs", "theirs token test\n", T0 + 11 * MIN);

    git(repo, ["merge", "-q", "-X", "theirs", "--no-edit", "side-theirs"], T0 + 3 * 60 * MIN);
    const merge = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(git(repo, ["rev-parse", `${merge}^{tree}`]), git(repo, ["rev-parse", `${merge}^2^{tree}`]));
    assert.equal(await isCleanMerge(repo, merge), false);
    assert.equal(await isNoopMerge(repo, merge), true);

    const agents = [
      writerRun("rn-claude-ours", "claude", "claude-opus-5-5", repo, T0 - MIN, T0 + MIN, "normal"),
      writerRun("rn-gemini-side", "antigravity-cli", "gemini-4-neon", side, T0 + 9 * MIN, T0 + 12 * MIN, "normal"),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.deepEqual(await promiseWriters(repo, labels, review, agents), ["claude", "gemini"]);
  }),
);

test("idea-3572 (b): real conflict resolution (tree differs from all parents) still refuses without evidence",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "test/token-flag-readers-2821.test.mjs", "ours token\n", T0);

    const side = join(dir, "worktrees", "side-conflict");
    git(repo, ["worktree", "add", "-q", "-b", "side-conflict", side, root]);
    commitFile(side, "test/token-flag-readers-2821.test.mjs", "theirs token\n", T0 + 10 * MIN);

    assert.throws(() => git(repo, ["merge", "-q", "--no-ff", "--no-edit", "side-conflict"], T0 + 3 * 60 * MIN));
    writeFileSync(join(repo, "test/token-flag-readers-2821.test.mjs"), "resolved both\n");
    git(repo, ["add", "test/token-flag-readers-2821.test.mjs"], T0 + 3 * 60 * MIN);
    git(repo, ["commit", "-q", "--no-edit"], T0 + 3 * 60 * MIN);
    const merge = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(repo, merge), false);
    assert.equal(await isNoopMerge(repo, merge), false);

    const agents = [
      writerRun("rn-gemini-ours", "antigravity-cli", "gemini-4-neon", repo, T0 - MIN, T0 + MIN, "normal"),
      writerRun("rn-claude-side", "claude", "claude-opus-5-5", side, T0 + 9 * MIN, T0 + 11 * MIN, "normal"),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(merge.slice(0, 8)),
    );
  }),
);

test("idea-3572 (c): parent commit without writer evidence still refuses (no-op merge never hides it)",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    const parentCommit = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "ours token test\n", T0);
    commitFile(repo, "shared.txt", "ours\n", T0 + MIN);

    const side = join(dir, "worktrees", "side-unrecorded");
    git(repo, ["worktree", "add", "-q", "-b", "side-unrecorded", side, root]);
    const sideCommit = commitFile(side, "shared.txt", "theirs\n", T0 + 10 * MIN);

    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-unrecorded"], T0 + 3 * 60 * MIN);
    const merge = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isNoopMerge(repo, merge), true);

    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);

    // Missing writer run for the parent commit that edited test/token-flag-readers-2821.test.mjs.
    const onlySide = [
      writerRun("rn-claude-side", "claude", "claude-opus-5-5", side, T0 + 9 * MIN, T0 + 11 * MIN, "normal"),
    ];
    await assert.rejects(
      promiseWriters(repo, labels, review, onlySide),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(parentCommit.slice(0, 8)) &&
        !error.message.includes(merge.slice(0, 8)),
    );

    // Missing writer run for the discarded side-branch parent commit also still refuses.
    const onlyOurs = [
      writerRun("rn-gemini-ours", "antigravity-cli", "gemini-4-neon", repo, T0 - MIN, T0 + 2 * MIN, "normal"),
    ];
    await assert.rejects(
      promiseWriters(repo, labels, review, onlyOurs),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(sideCommit.slice(0, 8)) &&
        !error.message.includes(merge.slice(0, 8)),
    );
  }),
);

test("idea-3572 (d): isNoopMerge fails closed on non-merges, edited merges, bad ids and git errors",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "shared.txt", "ours\n", T0);
    const side = join(dir, "worktrees", "side-err");
    git(repo, ["worktree", "add", "-q", "-b", "side-err", side, root]);
    commitFile(side, "shared.txt", "theirs\n", T0 + MIN);

    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-err"], T0 + 2 * MIN);
    const noop = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isNoopMerge(repo, noop), true);
    assert.equal(await isNoopMerge(repo, git(repo, ["rev-parse", "HEAD^1"])), false); // non-merge
    assert.equal(await isNoopMerge(repo, "HEAD"), false); // bad id

    // Failing rev-list or rev-parse returns false (fail closed).
    for (const failing of ["rev-list", "rev-parse"]) {
      const stub = async (cwd, args) => args[0] === failing ? null : defaultGit(cwd, args);
      assert.equal(await isNoopMerge(repo, noop, stub), false, failing);
    }
    // Single parent tree lookup failure also returns false (fail closed).
    const p2 = git(repo, ["rev-parse", `${noop}^2`]);
    const partialFail = async (cwd, args) =>
      args[0] === "rev-parse" && args.at(-1) === `${p2}^{tree}` ? null : defaultGit(cwd, args);
    assert.equal(await isNoopMerge(repo, noop, partialFail), false);

    // Edited `-s ours` merge (tree no longer matches either parent) returns false.
    git(repo, ["reset", "-q", "--hard", "HEAD^1"]);
    git(repo, ["merge", "-q", "-s", "ours", "--no-commit", "side-err"], T0 + 3 * MIN);
    const edited = commitFile(repo, "extra.txt", "hand edit\n", T0 + 3 * MIN);
    assert.equal(await isNoopMerge(repo, edited), false);
  }),
);
