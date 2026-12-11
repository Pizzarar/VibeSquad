// idea-2040 block A fix round 1 (Tier A review rn-68f81b1970ea): forge dirt check at any depth (H2), unit liveness
// regardless of branch (H4), repo resolution (M1), record validation and case collisions (L1, L3), autosweep retry (L4).
// Rule under test: when unsure, keep the dir.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scratchDirt } from "../server/managed-scratch.mjs";

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "master"], dir);
  git(["config", "user.email", "t@example.invalid"], dir);
  git(["config", "user.name", "t"], dir);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
}
/** A clean clone of `origin` at `dir` (its commits are all on the remote). */
function cloneOf(origin, dir) {
  mkdirSync(join(dir, ".."), { recursive: true });
  git(["clone", "-q", origin, dir], join(dir, ".."));
  git(["config", "user.email", "t@example.invalid"], dir);
  git(["config", "user.name", "t"], dir);
  return dir;
}

async function withTmp(fn) {
  const root = mkdtempSync(join(tmpdir(), "vs-2040fix-"));
  try {
    return await fn(root);
  } finally {
    try {
      chmodSync(join(root, "u-unreadable", "locked"), 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
}

test("H2 scratchDirt: clones at any depth, detached HEAD commits, stashes, unreadable dirs and a cut-off scan all keep the dir", () =>
  withTmp((tmp) => {
    const origin = join(tmp, "origin");
    initRepo(origin);
    const unit = (name) => {
      const d = join(tmp, name);
      mkdirSync(d, { recursive: true });
      return d;
    };
    // A clean clone four levels down: clean.
    const clean = unit("u-clean");
    cloneOf(origin, join(clean, "a", "b", "c", "repo"));
    assert.deepEqual(scratchDirt(clean), { dirty: false, reason: null });
    // Uncommitted work four levels down (the old scan stopped at two): dirty.
    const deep = unit("u-deep");
    writeFileSync(join(cloneOf(origin, join(deep, "a", "b", "c", "repo")), "README.md"), "changed\n");
    assert.equal(scratchDirt(deep).reason, "dirty");
    // A commit on a detached HEAD (no branch holds it): unpushed.
    const detached = unit("u-detached");
    const dr = cloneOf(origin, join(detached, "work", "repo"));
    git(["checkout", "-q", "--detach"], dr);
    writeFileSync(join(dr, "n.txt"), "n\n");
    git(["add", "n.txt"], dr);
    git(["commit", "-q", "-m", "detached work"], dr);
    assert.equal(scratchDirt(detached).reason, "unpushed");
    // A stash with a clean tree: stashed.
    const stashed = unit("u-stash");
    const sr = cloneOf(origin, join(stashed, "repo"));
    writeFileSync(join(sr, "README.md"), "wip\n");
    git(["stash", "push", "-q", "-m", "vs-2040fix-test"], sr);
    assert.equal(git(["status", "--porcelain"], sr), "");
    assert.equal(scratchDirt(stashed).reason, "stashed");
    // An empty `git init` (unborn HEAD, nothing in it): clean, not an error.
    const unborn = unit("u-unborn");
    git(["init", "-q", join(unborn, "fresh")], tmp);
    assert.deepEqual(scratchDirt(unborn), { dirty: false, reason: null });
    // More dirs than the cap: the scan was cut off, so the dir is kept.
    const many = unit("u-many");
    for (let i = 0; i < 6; i++) mkdirSync(join(many, `d${i}`));
    assert.equal(scratchDirt(many, { maxDirs: 3 }).reason, "scan-capped");
    assert.deepEqual(scratchDirt(many, { maxDirs: 50 }), { dirty: false, reason: null });
    // L2: a subdir that cannot be read is not known to be clean.
    if (process.getuid?.() !== 0) {
      const ur = unit("u-unreadable");
      mkdirSync(join(ur, "locked", "inner"), { recursive: true });
      chmodSync(join(ur, "locked"), 0o000);
      assert.equal(scratchDirt(ur).reason, "unreadable");
    }
    // A git that fails keeps it (stubbed: every call throws).
    const broken = unit("u-broken");
    mkdirSync(join(broken, "x", ".git"), { recursive: true });
    assert.equal(
      scratchDirt(broken, {
        git: () => {
          throw new Error("git broke");
        },
      }).reason,
      "unreadable",
    );
  }));
