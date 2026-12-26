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

test("idea-3572 H1: merge tree == out-of-range ancestor of base refuses (ported Bug205 PoC)",
  withRepo(async ({ repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "shared.txt", "legit claude work\n", T0);
    // Unknown actor checks out old master R1 and merges unit with -s ours -> tree == R1, reverting R2.
    git(repo, ["checkout", "-q", "--detach", r1]);
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", UNIT], T0 + 3 * 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-B", UNIT, m]);
    assert.equal(await isCleanMerge(repo, m), false);
    assert.equal(await isNoopMerge(repo, m), true); // tree matches parent R1, which is out of range

    const agents = [writerRun("rn-claude", "claude", "claude-opus-5-5", repo, T0 - MIN, T0 + 2 * MIN)];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, r2);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m.slice(0, 8)),
    );
  }),
);

test("idea-3572 H1: nested skipped merges bottoming out on an out-of-range parent refuse",
  withRepo(async ({ dir, repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);

    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "shared.txt", "legit p1\n", T0);
    const side2 = join(dir, "worktrees", "side-nested");
    git(repo, ["worktree", "add", "-q", "-b", "side-nested", side2, r2]);
    commitFile(side2, "other.txt", "legit p2\n", T0 + 10 * MIN);

    // M1: -s ours from out-of-range R1 merging UNIT -> tree == R1 (out of range).
    git(repo, ["checkout", "-q", "--detach", r1]);
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", UNIT], T0 + 2 * 60 * MIN);
    const m1 = git(repo, ["rev-parse", "HEAD"]);
    // M2: -s ours from M1 merging side-nested -> tree == M1 == R1 (nested chain bottoming out of range).
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-nested"], T0 + 3 * 60 * MIN);
    const m2 = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-B", UNIT, m2]);
    assert.equal(await isNoopMerge(repo, m1), true);
    assert.equal(await isNoopMerge(repo, m2), true);

    const agents = [
      writerRun("rn-claude-p1", "claude", "claude-opus-5-5", repo, T0 - MIN, T0 + MIN),
      writerRun("rn-gemini-p2", "antigravity-cli", "gemini-4-neon", side2, T0 + 9 * MIN, T0 + 11 * MIN),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    // Under rule (1)+(2)+(3), m1 is NOT skipped (matched parent r1 is an ancestor of review.base r2, failing (2)), so
    // promiseWriters refuses on m1. m2 IS skipped because m1 is not an ancestor of r2 and r2 is already an ancestor of
    // m1 (via UNIT), so no commit in side-nested ^m1 is reachable from r2; m1 stays in the check and accounts for the
    // revert of r2.
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m1.slice(0, 8)) &&
        !error.message.includes(m2.slice(0, 8)),
    );
  }),
);

test("idea-3572 H1: nested -s ours over a clean merge with an out-of-range parent refuses",
  withRepo(async ({ dir, repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);

    // C1: clean merge of out-of-range R1 and an empty commit (tree == R1, reverting R2).
    const emptyBranch = join(dir, "worktrees", "side-empty");
    git(repo, ["worktree", "add", "-q", "-b", "side-empty", emptyBranch, r1]);
    git(emptyBranch, ["commit", "-q", "--allow-empty", "-m", "empty"], T0);
    git(repo, ["checkout", "-q", "--detach", r1]);
    git(repo, ["merge", "-q", "--no-ff", "--no-edit", "side-empty"], T0 + MIN);
    const c1 = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(repo, c1), true);

    // Side branch with a legit commit off R2.
    const side2 = join(dir, "worktrees", "side-real");
    git(repo, ["worktree", "add", "-q", "-b", "side-real", side2, r2]);
    commitFile(side2, "shared.txt", "legit work\n", T0 + 10 * MIN);

    // M2: -s ours on C1 merging side-real -> tree == C1 == R1.
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-real"], T0 + 3 * 60 * MIN);
    const m2 = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-B", UNIT, m2]);

    const agents = [
      writerRun("rn-claude-empty", "claude", "claude-opus-5-5", emptyBranch, T0 - MIN, T0 + 30 * 1000),
      writerRun("rn-gemini-real", "antigravity-cli", "gemini-4-neon", side2, T0 + 9 * MIN, T0 + 11 * MIN),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m2.slice(0, 8)),
    );
  }),
);

test("idea-3572 L1: octopus -s ours merge (3 parents, tree == in-range parent1) refuses",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "test/token-flag-readers-2821.test.mjs", "ours token test\n", T0);

    const sideA = join(dir, "worktrees", "side-oct-a");
    git(repo, ["worktree", "add", "-q", "-b", "side-oct-a", sideA, root]);
    commitFile(sideA, "shared.txt", "oct a\n", T0 + 10 * MIN);

    const sideB = join(dir, "worktrees", "side-oct-b");
    git(repo, ["worktree", "add", "-q", "-b", "side-oct-b", sideB, root]);
    commitFile(sideB, "other.txt", "oct b\n", T0 + 20 * MIN);

    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-oct-a", "side-oct-b"], T0 + 3 * 60 * MIN);
    const oct = git(repo, ["rev-parse", "HEAD"]);
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", oct]).split(/\s+/);
    assert.equal(parents.length, 4); // commit + 3 parents
    assert.equal(git(repo, ["rev-parse", `${oct}^{tree}`]), git(repo, ["rev-parse", `${parents[1]}^{tree}`]));
    assert.equal(await isCleanMerge(repo, oct), false);
    assert.equal(await isNoopMerge(repo, oct), false);

    const agents = [
      writerRun("rn-gemini-p1", "antigravity-cli", "gemini-4-neon", repo, T0 - MIN, T0 + MIN),
      writerRun("rn-claude-a", "claude", "claude-opus-5-5", sideA, T0 + 9 * MIN, T0 + 11 * MIN),
      writerRun("rn-claude-b", "claude", "claude-opus-5-5", sideB, T0 + 19 * MIN, T0 + 21 * MIN),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(oct.slice(0, 8)),
    );
  }),
);

test("idea-3572 r3 (poc2): stale unit branch + -s ours origin/master (matched parent in range, base not ancestor) refuses",
  withRepo(async ({ repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);

    // Unit branch forked from stale master r1, legit Claude commit P whose own parent (r1) is outside r2..M.
    git(repo, ["checkout", "-q", "-b", UNIT, r1]);
    commitFile(repo, "shared.txt", "legit claude work\n", T0);
    // Lead (no writer run): `git merge -s ours origin/master` -> tree == P, silently reverts r2's hardening.
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", r2], T0 + 3 * 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(repo, m), false);
    assert.equal(await isNoopMerge(repo, m), true);

    const agents = [writerRun("rn-claude", "claude", "claude-opus-5-5", repo, T0 - MIN, T0 + 2 * MIN)];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, r2);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m.slice(0, 8)),
    );
  }),
);

test("idea-3572 r3: matched parent has base as ancestor, but matched parent's own commits lack evidence -> refuses on that parent",
  withRepo(async ({ dir, repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);

    // Branch forked from r2 (so base r2 IS an ancestor of matched parent p).
    git(repo, ["checkout", "-q", "-b", UNIT, r2]);
    const p = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "unrecorded ours token test\n", T0);

    // Side branch also forked from r2 with a recorded commit.
    const side = join(dir, "worktrees", "side-recorded");
    git(repo, ["worktree", "add", "-q", "-b", "side-recorded", side, r2]);
    commitFile(side, "test/token-flag-readers-2821.test.mjs", "theirs token test\n", T0 + 10 * MIN);

    // Lead merges side with -s ours -> tree == p, and r2 is an ancestor of p.
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-recorded"], T0 + 3 * 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(repo, m), false);
    assert.equal(await isNoopMerge(repo, m), true);
    assert.equal(git(repo, ["merge-base", "--is-ancestor", r2, p]), "");
    assert.notEqual(r1, r2);

    // Only side-recorded has a writer run; p has none.
    const agents = [writerRun("rn-claude-side", "claude", "claude-opus-5-5", side, T0 + 9 * MIN, T0 + 11 * MIN)];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, r2);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(p.slice(0, 8)) &&
        !error.message.includes(m.slice(0, 8)),
    );
  }),
);

test("idea-3572 r3 (adversarial): dropped side brings in master via a clean merge -> refuses on M",
  withRepo(async ({ dir, repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);

    // A: legit unit commit off old master r1.
    git(repo, ["checkout", "-q", "-b", UNIT, r1]);
    commitFile(repo, "shared.txt", "legit claude work\n", T0);

    // D: side branch off r1 that merges master r2 cleanly (no direct parent == r2).
    const side = join(dir, "worktrees", "side-with-master");
    git(repo, ["worktree", "add", "-q", "-b", "side-with-master", side, r1]);
    commitFile(side, "side.txt", "side work\n", T0 + 5 * MIN);
    git(side, ["merge", "-q", "--no-ff", "--no-edit", r2], T0 + 6 * MIN);

    // Lead runs -s ours on A merging D -> drops r2 indirectly.
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-with-master"], T0 + 3 * 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isNoopMerge(repo, m), true);

    const agents = [
      writerRun("rn-claude", "claude", "claude-opus-5-5", repo, T0 - MIN, T0 + 2 * MIN),
      writerRun("rn-gemini", "antigravity-cli", "gemini-4-neon", side, T0 + 4 * MIN, T0 + 7 * MIN),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, r2);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m.slice(0, 8)),
    );
  }),
);

test("idea-3572 r3 (adversarial): A based on old master while D carries base indirectly -> refuses on M",
  withRepo(async ({ dir, repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);

    // A: legit commit off old master r1.
    git(repo, ["checkout", "-q", "-b", UNIT, r1]);
    commitFile(repo, "shared.txt", "legit claude work\n", T0);

    // D: branch forked from r2 with its own commit (so D is strictly ahead of base r2).
    const side = join(dir, "worktrees", "side-off-base");
    git(repo, ["worktree", "add", "-q", "-b", "side-off-base", side, r2]);
    commitFile(side, "side.txt", "work off r2\n", T0 + 5 * MIN);

    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-off-base"], T0 + 3 * 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isNoopMerge(repo, m), true);

    const agents = [
      writerRun("rn-claude", "claude", "claude-opus-5-5", repo, T0 - MIN, T0 + 2 * MIN),
      writerRun("rn-gemini", "antigravity-cli", "gemini-4-neon", side, T0 + 4 * MIN, T0 + 6 * MIN),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, r2);
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m.slice(0, 8)),
    );
  }),
);

test("idea-3572 r3 (Desk7 shape): A off old master, D off old master (neither reaches base) -> skips M, checks A and D",
  withRepo(async ({ dir, repo, root }) => {
    const r1 = root;
    const r2 = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\n", T0 - 5 * MIN);
    git(repo, ["update-ref", "refs/remotes/origin/master", r2]);

    // A: legit commit off old master r1 (touches Tier A file separately so review is elevated).
    git(repo, ["checkout", "-q", "-b", UNIT, r1]);
    commitFile(repo, "test/token-flag-readers-2821.test.mjs", "ours token change\n", T0);

    // D: branch off old master r1 (does NOT contain r2).
    const side = join(dir, "worktrees", "side-stale");
    git(repo, ["worktree", "add", "-q", "-b", "side-stale", side, r1]);
    commitFile(side, "side.txt", "stale side\n", T0 + 5 * MIN);

    // M: -s ours keeping A, dropping D.
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-stale"], T0 + 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isNoopMerge(repo, m), true);

    // Later merge r2 into UNIT cleanly? No, conflict on token file — resolve with a recorded commit after M
    // (Wait: base in this test with no r2 in UNIT is r1; we want base == r2, so merge r2 cleanly via another file).
    // Reset to verify r2 as review.base with non-conflicting A and D:
    const tip2 = join(dir, "worktrees", "unit-after-r2");
    git(repo, ["worktree", "add", "-q", "-b", "unit-after-r2", tip2, r1]);
    commitFile(tip2, "shared.txt", "ours shared\n", T0);
    const side2 = join(dir, "worktrees", "side-stale-2");
    git(repo, ["worktree", "add", "-q", "-b", "side-stale-2", side2, r1]);
    commitFile(side2, "shared.txt", "theirs shared\n", T0 + 5 * MIN);
    git(tip2, ["merge", "-q", "-s", "ours", "--no-edit", "side-stale-2"], T0 + 60 * MIN);
    const m2 = git(tip2, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(tip2, m2), false);
    assert.equal(await isNoopMerge(tip2, m2), true);
    // Cleanly bring r2 into unit-after-r2 AFTER m2 (mirrors desk-one-decide 3d0355389 before merging 57e5bd4cf).
    git(tip2, ["merge", "-q", "--no-ff", "--no-edit", r2], T0 + 120 * MIN);
    const afterR2 = git(tip2, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(tip2, afterR2), true);
    // Touch a Tier A file with a recorded run so review is elevated.
    commitFile(tip2, "test/token-flag-readers-2821.test.mjs", "HARDENED security check\nunit addition\n", T0 + 130 * MIN);

    const agents = [
      writerRun("rn-claude-a", "claude", "claude-opus-5-5", tip2, T0 - MIN, T0 + 2 * MIN),
      writerRun("rn-gemini-d", "antigravity-cli", "gemini-4-neon", side2, T0 + 4 * MIN, T0 + 6 * MIN),
      writerRun("rn-claude-u", "claude", "claude-opus-5-5", tip2, T0 + 129 * MIN, T0 + 131 * MIN),
    ];
    const labels = { branch: "unit-after-r2" };
    const review = await inspectReview(tip2, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, r2);
    assert.deepEqual(await promiseWriters(tip2, labels, review, agents), ["claude", "gemini"]);
  }),
);

test("idea-3572 (cc-probe2): criss-cross range excludes second base b2; M = -s ours (b2, d) refuses",
  withRepo(async ({ dir, repo, root }) => {
    const r0 = root;
    // b1: mainline commit 1 with extra history so |b1..tip| < |b2..tip| and nearestFork picks review.base = b1.
    const b1Wt = join(dir, "worktrees", "cc-b1");
    git(repo, ["worktree", "add", "-q", "-b", "cc-b1", b1Wt, r0]);
    commitFile(b1Wt, "x1.txt", "x1\n", T0 - 9 * MIN);
    commitFile(b1Wt, "x2.txt", "x2\n", T0 - 8 * MIN - 30 * 1000);
    const b1 = commitFile(b1Wt, "b1.txt", "b1\n", T0 - 8 * MIN);

    // b2: mainline commit 2 (touches a different file, independent of b1)
    const b2Wt = join(dir, "worktrees", "cc-b2");
    git(repo, ["worktree", "add", "-q", "-b", "cc-b2", b2Wt, r0]);
    const b2 = commitFile(b2Wt, "b2.txt", "b2\n", T0 - 7 * MIN);

    // origin/master merges both b1 and b2 cleanly, so both are ancestors of main (and excluded by --not main).
    const mainWt = join(dir, "worktrees", "cc-main");
    git(repo, ["worktree", "add", "-q", "-b", "cc-main", mainWt, b1]);
    git(mainWt, ["merge", "-q", "--no-ff", "--no-edit", b2], T0 - 6 * MIN);
    const mainTip = git(mainWt, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/master", mainTip]);

    // d: side commit off r0 (NOT descending from b1).
    const side = join(dir, "worktrees", "cc-d");
    git(repo, ["worktree", "add", "-q", "-b", "cc-d", side, r0]);
    const d = commitFile(side, "d.txt", "d\n", T0);

    // M: -s ours on b2 merging d -> tree(M) == tree(b2), where b2 is NOT in review.range ([tip, --not, mainTip]).
    // M has no writer run covering its timestamp.
    git(repo, ["checkout", "-q", "-B", UNIT, b2]);
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "cc-d"], T0 + 3 * 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(repo, m), false);
    assert.equal(await isNoopMerge(repo, m), true);

    // Merge b1 into UNIT cleanly so tip contains both b1 and b2 (criss-cross: merge-base --all == {b1, b2}).
    // Add one extra commit on tip touching a Tier A file so review is elevated.
    git(repo, ["merge", "-q", "--no-ff", "--no-edit", b1], T0 + 4 * 60 * MIN);
    const extra = commitFile(repo, "test/token-flag-readers-2821.test.mjs", "tier a edit\n", T0 + 4 * 60 * MIN + MIN);

    const bases = git(repo, ["merge-base", "--all", "HEAD", mainTip]).split("\n").filter(Boolean);
    assert.equal(bases.length, 2);
    assert.ok(bases.includes(b1) && bases.includes(b2));
    assert.notEqual(d, b1);
    assert.notEqual(m, extra);

    const agents = [
      writerRun("rn-claude-d", "claude", "claude-opus-5-5", side, T0 - MIN, T0 + MIN),
      writerRun("rn-gemini-tip", "antigravity-cli", "gemini-4-neon", repo, T0 + 4 * 60 * MIN - MIN, T0 + 4 * 60 * MIN + 2 * MIN),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, b1);
    assert.deepEqual(review.range, [review.tip, "--not", mainTip]);
    // Verify the exact old (2)+(3) preconditions would have passed (neither b2 nor d is an ancestor of review.base b1).
    assert.throws(() => git(repo, ["merge-base", "--is-ancestor", b2, b1]));
    assert.equal(git(repo, ["rev-list", "--count", d, `^${b2}`]), git(repo, ["rev-list", "--count", d, `^${b2}`, `^${b1}`]));
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m.slice(0, 8)),
    );
  }),
);

test("idea-3572 (cc-3prime): criss-cross range excludes second base b2 on dropped side; M = -s ours (A, b2) refuses",
  withRepo(async ({ dir, repo, root }) => {
    const r0 = root;
    const b1Wt = join(dir, "worktrees", "cc3-b1");
    git(repo, ["worktree", "add", "-q", "-b", "cc3-b1", b1Wt, r0]);
    commitFile(b1Wt, "x1.txt", "x1\n", T0 - 9 * MIN);
    commitFile(b1Wt, "x2.txt", "x2\n", T0 - 8 * MIN - 30 * 1000);
    const b1 = commitFile(b1Wt, "b1.txt", "b1\n", T0 - 8 * MIN);

    const b2Wt = join(dir, "worktrees", "cc3-b2");
    git(repo, ["worktree", "add", "-q", "-b", "cc3-b2", b2Wt, r0]);
    const b2 = commitFile(b2Wt, "b2.txt", "b2\n", T0 - 7 * MIN);

    const mainWt = join(dir, "worktrees", "cc3-main");
    git(repo, ["worktree", "add", "-q", "-b", "cc3-main", mainWt, b1]);
    git(mainWt, ["merge", "-q", "--no-ff", "--no-edit", b2], T0 - 6 * MIN);
    const mainTip = git(mainWt, ["rev-parse", "HEAD"]);
    git(repo, ["update-ref", "refs/remotes/origin/master", mainTip]);

    // A: in-range commit off r0 (NOT in main).
    git(repo, ["checkout", "-q", "-B", UNIT, r0]);
    const a = commitFile(repo, "a.txt", "a\n", T0);

    // M: -s ours on A dropping b2 (which IS excluded by --not main).
    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", b2], T0 + 3 * 60 * MIN);
    const m = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isCleanMerge(repo, m), false);
    assert.equal(await isNoopMerge(repo, m), true);

    // Add b1 cleanly so merge-base --all == {b1, b2} and tip touches a Tier A file.
    git(repo, ["merge", "-q", "--no-ff", "--no-edit", b1], T0 + 4 * 60 * MIN);
    commitFile(repo, "test/token-flag-readers-2821.test.mjs", "tier a edit\n", T0 + 4 * 60 * MIN + MIN);

    const bases = git(repo, ["merge-base", "--all", "HEAD", mainTip]).split("\n").filter(Boolean);
    assert.equal(bases.length, 2);
    assert.ok(bases.includes(b1) && bases.includes(b2));
    assert.notEqual(a, b1);

    const agents = [
      writerRun("rn-claude-a", "claude", "claude-opus-5-5", repo, T0 - MIN, T0 + MIN),
      writerRun("rn-gemini-tip", "antigravity-cli", "gemini-4-neon", repo, T0 + 4 * 60 * MIN - MIN, T0 + 4 * 60 * MIN + 2 * MIN),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    assert.equal(review.elevated, true);
    assert.equal(review.base, b1);
    assert.deepEqual(review.range, [review.tip, "--not", mainTip]);
    // Old (3) would pass because b2 is not reachable from review.base b1; (3') excludes mainTip so b2 is caught.
    assert.equal(git(repo, ["rev-list", "--count", b2, `^${a}`]), git(repo, ["rev-list", "--count", b2, `^${a}`, `^${b1}`]));
    assert.notEqual(git(repo, ["rev-list", "--count", b2, `^${a}`]), git(repo, ["rev-list", "--count", b2, `^${a}`, `^${mainTip}`]));
    await assert.rejects(
      promiseWriters(repo, labels, review, agents),
      error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
        error.message.includes(m.slice(0, 8)),
    );
  }),
);

test("idea-3573: invalid or empty review.base fails closed and does not skip a no-op merge",
  withRepo(async ({ dir, repo, root }) => {
    git(repo, ["checkout", "-q", "-b", UNIT]);
    commitFile(repo, "test/token-flag-readers-2821.test.mjs", "ours token test\n", T0);
    commitFile(repo, "shared.txt", "ours\n", T0 + MIN);

    const side = join(dir, "worktrees", "side-bad-base");
    git(repo, ["worktree", "add", "-q", "-b", "side-bad-base", side, root]);
    commitFile(side, "shared.txt", "theirs\n", T0 + 10 * MIN);

    git(repo, ["merge", "-q", "-s", "ours", "--no-edit", "side-bad-base"], T0 + 3 * 60 * MIN);
    const merge = git(repo, ["rev-parse", "HEAD"]);
    assert.equal(await isNoopMerge(repo, merge), true);

    const agents = [
      writerRun("rn-gemini-ours", "antigravity-cli", "gemini-4-neon", repo, T0 - MIN, T0 + 2 * MIN, "normal"),
      writerRun("rn-claude-side", "claude", "claude-opus-5-5", side, T0 + 9 * MIN, T0 + 11 * MIN, "normal"),
    ];
    const labels = { branch: UNIT };
    const review = await inspectReview(repo, labels);
    // Valid full OID review.base skips the no-op merge.
    assert.deepEqual(await promiseWriters(repo, labels, review, agents), ["claude", "gemini"]);
    // Empty or non-OID review.base fails closed and refuses the no-op merge.
    for (const badBase of ["", "master", "HEAD", "short123"]) {
      await assert.rejects(
        promiseWriters(repo, labels, { ...review, base: badBase }, agents),
        error => error.message.startsWith("Unexplained Tier A commit or missing writer history") &&
          error.message.includes(merge.slice(0, 8)),
        `expected refusal for review.base=${JSON.stringify(badBase)}`,
      );
    }
  }),
);
