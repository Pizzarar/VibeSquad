// idea-2001/2037: a stale refs/remotes/origin/HEAD must not beat the main checkout's real default branch.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { resolveWorktreeBase } from "../server/team-worktrees.mjs";

const g = (cwd, ...a) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const spawnOk = (cwd, ...a) => spawnSync("git", a, { cwd }).status;
const commit = (cwd, name) => {
  writeFileSync(join(cwd, `${name}.txt`), name);
  g(cwd, "add", ".");
  g(cwd, "commit", "-q", "-m", name);
};
const base = () => mkdtempSync(join(process.env.TMPDIR || tmpdir(), "vs-2037-"));

// Back-Room-Games shape: origin has only `tui` (HEAD -> tui); `main` DIVERGED from it (both sides have unique commits)
// and lives on a second remote `local`, with no origin/main.
test("idea-2001: diverged origin/HEAD target + checked-out main that lives on another remote -> main wins", () => {
  const root = base();
  try {
    const origin = join(root, "origin.git");
    const localRemote = join(root, "local.git");
    const repo = join(root, "repo");
    g(root, "init", "-q", "--bare", "-b", "tui", origin);
    g(root, "init", "-q", "--bare", "-b", "main", localRemote);
    g(root, "init", "-q", "-b", "tui", repo);
    commit(repo, "c1");
    g(repo, "remote", "add", "origin", origin);
    g(repo, "remote", "add", "local", localRemote);
    g(repo, "checkout", "-q", "-b", "main");
    commit(repo, "m1");
    commit(repo, "m2");
    g(repo, "push", "-q", "local", "main");
    g(repo, "checkout", "-q", "tui");
    commit(repo, "t1"); // tui has a commit main lacks
    g(repo, "push", "-q", "origin", "tui");
    g(repo, "checkout", "-q", "main");
    g(repo, "branch", "-q", "-D", "tui");
    g(repo, "fetch", "-q", "--all");
    g(repo, "remote", "set-head", "origin", "tui");
    assert.equal(g(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"), "origin/tui");
    assert.notEqual(spawnOk(repo, "merge-base", "--is-ancestor", "origin/tui", "main"), 0, "fixture must be diverged");
    const r = resolveWorktreeBase(repo);
    assert.equal(r.defaultBranch, "main");
    assert.equal(r.baseRef, "main");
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

// origin default `dev` (HEAD -> dev); checkout on an unpushed feature branch: origin/dev must win (not `feature`).
for (const strayMaster of [false, true]) {
  test(`idea-2001: origin default dev + unpushed feature checkout -> origin/dev${strayMaster ? " (stray origin/master present)" : ""}`, () => {
    const root = base();
    try {
      const origin = join(root, "origin.git");
      const repo = join(root, "repo");
      g(root, "init", "-q", "--bare", "-b", "dev", origin);
      g(root, "init", "-q", "-b", "dev", repo);
      commit(repo, "c1");
      g(repo, "remote", "add", "origin", origin);
      g(repo, "push", "-q", "origin", "dev");
      if (strayMaster) g(repo, "push", "-q", "origin", "dev:master");
      g(repo, "fetch", "-q", "origin");
      g(repo, "remote", "set-head", "origin", "dev");
      g(repo, "checkout", "-q", "-b", "feature");
      commit(repo, "f1");
      const r = resolveWorktreeBase(repo);
      assert.equal(r.defaultBranch, "dev");
      assert.equal(r.baseRef, "origin/dev");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// idea-2321: a feature branch pushed to a fork (not the fork's HEAD) must not hijack origin/HEAD -> dev.
test("idea-2321: origin default dev + feature checkout also on a fork remote -> origin/dev wins", () => {
  const root = base();
  try {
    const origin = join(root, "origin.git");
    const fork = join(root, "fork.git");
    const repo = join(root, "repo");
    g(root, "init", "-q", "--bare", "-b", "dev", origin);
    g(root, "init", "-q", "--bare", "-b", "dev", fork);
    g(root, "init", "-q", "-b", "dev", repo);
    commit(repo, "c1");
    g(repo, "remote", "add", "origin", origin);
    g(repo, "remote", "add", "fork", fork);
    g(repo, "push", "-q", "origin", "dev");
    g(repo, "push", "-q", "fork", "dev");
    g(repo, "checkout", "-q", "-b", "feat-x");
    commit(repo, "f1");
    g(repo, "push", "-q", "fork", "feat-x");
    g(repo, "fetch", "-q", "--all");
    g(repo, "remote", "set-head", "origin", "dev");
    g(repo, "remote", "set-head", "fork", "dev");
    const r = resolveWorktreeBase(repo);
    assert.equal(r.defaultBranch, "dev");
    assert.equal(r.baseRef, "origin/dev");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Companion case: a non-main/master branch that IS another remote's HEAD still beats stale origin/HEAD.
test("idea-2321: non-main branch that is another remote's HEAD target still wins over stale origin/HEAD", () => {
  const root = base();
  try {
    const origin = join(root, "origin.git");
    const upstream = join(root, "upstream.git");
    const repo = join(root, "repo");
    g(root, "init", "-q", "--bare", "-b", "tui", origin);
    g(root, "init", "-q", "--bare", "-b", "trunk", upstream);
    g(root, "init", "-q", "-b", "tui", repo);
    commit(repo, "c1");
    g(repo, "remote", "add", "origin", origin);
    g(repo, "remote", "add", "upstream", upstream);
    g(repo, "checkout", "-q", "-b", "trunk");
    commit(repo, "k1");
    g(repo, "push", "-q", "upstream", "trunk");
    g(repo, "checkout", "-q", "tui");
    commit(repo, "t1");
    g(repo, "push", "-q", "origin", "tui");
    g(repo, "checkout", "-q", "trunk");
    g(repo, "fetch", "-q", "--all");
    g(repo, "remote", "set-head", "origin", "tui");
    g(repo, "remote", "set-head", "upstream", "trunk");
    const r = resolveWorktreeBase(repo);
    assert.equal(r.defaultBranch, "trunk");
    assert.equal(r.baseRef, "trunk");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
