// idea-3470 block A (with idea-2797, idea-2253): the server auto-sweep re-reads live cwds before each removal, keeps
// worktrees a live process or recent git activity is using, walks the whole backlog daily / on the disk alarm, and logs
// a per-pass metric. Branches always survive; report mode removes nothing.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createWorktreeAutoSweep } from "../server/worktree-autosweep.mjs";

const git = (args, cwd) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 30_000 }).trim();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "master"], dir);
  git(["config", "user.email", "t@example.invalid"], dir);
  git(["config", "user.name", "t"], dir);
  writeFile(dir, "README.md", "base\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
}
function writeFile(dir, rel, text) {
  const p = join(dir, rel);
  mkdirSync(resolve(p, ".."), { recursive: true });
  writeFileSync(p, text);
}
function commitFile(dir, rel, text) {
  writeFile(dir, rel, text);
  git(["add", rel], dir);
  git(["commit", "-q", "-m", `edit ${rel}`], dir);
}
function addWorktree(repo, sanct, branch) {
  const p = join(sanct, "repo", branch);
  mkdirSync(join(sanct, "repo"), { recursive: true });
  git(["worktree", "add", "-q", "-b", branch, p, "HEAD"], repo);
  return p;
}
const branchExists = (repo, b) => {
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/heads/${b}`], repo);
    return true;
  } catch {
    return false;
  }
};
const byBranch = (res) => Object.fromEntries((res.results ?? []).map((r) => [r.branch, r]));
/** Age a worktree's git metadata (its .git file and private git dir) so neither freshness nor recent git activity holds it. */
function age(wt, ms = 3 * 24 * 60 * 60_000) {
  const t = new Date(Date.now() - ms);
  const gd = git(["rev-parse", "--absolute-git-dir"], wt);
  for (const f of [join(wt, ".git"), join(gd, "HEAD"), join(gd, "index"), join(gd, "logs", "HEAD"), join(gd, "ORIG_HEAD")]) {
    try {
      utimesSync(f, t, t);
    } catch {}
  }
}
function fixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sanct = join(root, "sanct");
  const repo = join(root, "repo");
  initRepo(repo);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
  return { root, sanct, repo, elsewhere: [{ id: "other", status: "running", cwd: join(root, "elsewhere") }] };
}
const merge = (repo, branch) => {
  git(["merge", "-q", "--no-ff", "-m", `Merge branch '${branch}'`, branch], repo);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
};

test("idea-2797: a live cwd that appears between the tick's roster snapshot and the removal keeps the worktree", async (t) => {
  const { sanct, repo, elsewhere } = fixture(t, "vs-3470-2797-");
  const late = addWorktree(repo, sanct, "unit-late");
  commitFile(late, "l.txt", "l");
  const go = addWorktree(repo, sanct, "unit-go");
  commitFile(go, "g.txt", "g");
  age(late);
  age(go);
  let roster = elsewhere;
  let reads = 0;
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    apply: true,
    backlogEveryMs: Infinity,
    listAgents: async () => elsewhere, // the tick-start snapshot never sees the late agent
    readRoster: () => (reads++, roster),
    log: () => {},
  });
  await sweep.tick();
  merge(repo, "unit-late");
  merge(repo, "unit-go");
  roster = [...elsewhere, { id: "late", status: "running", cwd: late }];
  const by = byBranch(await sweep.tick());
  assert.equal(by["unit-late"].action, "kept");
  assert.equal(by["unit-late"].reason, "live-cwd");
  assert.equal(by["unit-go"].action, "removed");
  assert.ok(reads >= 2, `roster re-read before each removal (reads=${reads})`);
  assert.ok(existsSync(late) && !existsSync(go));
  assert.ok(branchExists(repo, "unit-go"), "branch survives removal");
});

test("idea-2797: no roster reader on apply keeps every worktree (fail closed)", async (t) => {
  const { sanct, repo, elsewhere } = fixture(t, "vs-3470-2797b-");
  const wt = addWorktree(repo, sanct, "unit-blind");
  commitFile(wt, "b.txt", "b");
  age(wt);
  const sweep = createWorktreeAutoSweep({ root: sanct, apply: true, backlogEveryMs: Infinity, listAgents: async () => elsewhere, log: () => {} });
  await sweep.tick();
  merge(repo, "unit-blind");
  const r = byBranch(await sweep.tick())["unit-blind"];
  assert.equal(r.reason, "live-cwd-unknown");
  assert.ok(existsSync(wt));
});
