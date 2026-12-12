// idea-2001/2037: a stale refs/remotes/origin/HEAD must not beat the main checkout's real default branch.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { resolveWorktreeBase } from "../server/team-worktrees.mjs";

const g = (cwd, ...a) =>
  execFileSync("/usr/bin/git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (cwd, name) => {
  writeFileSync(join(cwd, `${name}.txt`), name);
  g(cwd, "add", ".");
  g(cwd, "commit", "-q", "-m", name);
};
const base = () => mkdtempSync(join(process.env.TMPDIR || tmpdir(), "vs-2037-"));

// Back-Room-Games shape: origin has only `tui` (old); local `main` is far ahead and lives on another remote.
test("idea-2001: origin/HEAD pointing at a branch strictly behind the checked-out main (no origin/main) is ignored", () => {
  const root = base();
  try {
    const origin = join(root, "origin.git");
    const repo = join(root, "repo");
    g(root, "init", "-q", "--bare", "-b", "tui", origin);
    g(root, "init", "-q", "-b", "tui", repo);
    commit(repo, "c1");
    g(repo, "remote", "add", "origin", origin);
    g(repo, "push", "-q", "origin", "tui");
    g(repo, "checkout", "-q", "-b", "main");
    commit(repo, "c2");
    commit(repo, "c3");
    g(repo, "fetch", "-q", "origin");
    g(repo, "remote", "set-head", "origin", "tui");
    assert.equal(g(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"), "origin/tui");
    const r = resolveWorktreeBase(repo);
    assert.equal(r.defaultBranch, "main");
    assert.equal(r.baseRef, "main");
    assert.equal(g(repo, "rev-parse", r.baseRef), g(repo, "rev-parse", "main"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Normal shape (VibeSquad): origin/HEAD -> origin/master, checkout on master: unchanged, base is origin/master.
test("idea-2001: normal origin/HEAD -> master with checkout on master still bases on origin/master", () => {
  const root = base();
  try {
    const origin = join(root, "origin.git");
    const repo = join(root, "repo");
    g(root, "init", "-q", "--bare", "-b", "master", origin);
    g(root, "init", "-q", "-b", "master", repo);
    commit(repo, "c1");
    g(repo, "remote", "add", "origin", origin);
    g(repo, "push", "-q", "origin", "master");
    g(repo, "remote", "set-head", "origin", "master");
    commit(repo, "c2"); // local ahead (unpushed): origin/HEAD is behind but is the checked-out branch's own remote
    const r = resolveWorktreeBase(repo);
    assert.equal(r.defaultBranch, "master");
    assert.equal(r.baseRef, "origin/master");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A feature branch checked out ahead of master (not on origin) must not hijack the default either.
test("idea-2001: checkout on an unpushed feature branch ahead of origin/master still resolves to master", () => {
  const root = base();
  try {
    const origin = join(root, "origin.git");
    const repo = join(root, "repo");
    g(root, "init", "-q", "--bare", "-b", "master", origin);
    g(root, "init", "-q", "-b", "master", repo);
    commit(repo, "c1");
    g(repo, "remote", "add", "origin", origin);
    g(repo, "push", "-q", "origin", "master");
    g(repo, "remote", "set-head", "origin", "master");
    g(repo, "checkout", "-q", "-b", "feature");
    commit(repo, "f1");
    const r = resolveWorktreeBase(repo);
    // origin/HEAD is stale-by-rule here, but the fallthrough (master on origin) lands on the same answer.
    assert.equal(r.defaultBranch, "master");
    assert.equal(r.baseRef, "origin/master");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
