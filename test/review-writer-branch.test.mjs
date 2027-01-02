// idea-2840 (@bug P0): the Review writer guard matches a writer run to a branch by the git state of its worktree, not by the
// worktree's name. Replay of One Chat W2: worktrees w2-2-a / r6 / r7 / b committed to branches onechat-w2-2-*, carried no
// branch label, and a Review of onechat-w2-2-b (which merged the others) misread their writers.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deltaReviewRange, inspectReview, promiseWriters, verifyReview } from "../server/review-risk.mjs";
import { branchWriterRuns, resolveWriterFamilies, runBranchNames, widenBranchRuns } from "../server/review-writer.mjs";
import { loadRunWorktrees, loadWriterEvidence, runLogNamesBranch, spawnBranchLabel } from "../server/review-writer-evidence.mjs";

const T0 = Date.parse("2026-12-18T21:00:00Z");
const MIN = 60 * 1000;
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

function git(cwd, args, ms) {
  const env = { ...process.env, ...GIT_ENV };
  if (ms !== undefined) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${Math.floor(ms / 1000)} +0000`;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false",
    "-c", "init.defaultBranch=master", ...args], { cwd, env, encoding: "utf8" }).trim();
}
function commitFile(cwd, name, ms) {
  writeFileSync(join(cwd, name), `${name} ${ms}\n`);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", name], ms);
  return git(cwd, ["rev-parse", "HEAD"]);
}
const iso = (ms) => new Date(ms).toISOString();
function run(id, provider, model, cwd, start, end, extra = {}) {
  return {
    id, provider, model, cwd, status: "closed", title: `W2 ${id}`, createdAt: iso(start), updatedAt: iso(end),
    labels: { role: "worker", profile: "Implement", team: "vibesquad", lane: "studio-scheduler", stakes: "tierA-invariant" },
    ...extra,
  };
}
function writeRunLog(id, prompt, start, end = start + 10 * MIN) {
  const dir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ seq: 0, ts: start, type: "created", prompt })}\n`
    + `${JSON.stringify({ seq: 1, ts: end, type: "status", status: "idle" })}\n`);
}

// Repo + managed worktrees (the sanctuary namespace sameRepoAsRuns / loadRunWorktrees recognise):
//   w2-a on onechat-a (gemini writer, commit a1), w2-b on onechat-b (claude writer, b1, merges onechat-a).
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "vs-writer-branch-"));
  const prevRoot = process.env.VIBESQUAD_WORKTREES_DIR;
  process.env.VIBESQUAD_WORKTREES_DIR = join(dir, "worktrees");
  t.after(() => {
    if (prevRoot === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
    else process.env.VIBESQUAD_WORKTREES_DIR = prevRoot;
    rmSync(dir, { recursive: true, force: true });
  });
  const main = join(dir, "VibeSquad");
  const wt = (name) => join(dir, "worktrees", "VibeSquad", name);
  mkdirSync(main, { recursive: true });
  git(main, ["init", "-q"]);
  commitFile(main, "root.txt", T0 - 60 * MIN);
  git(main, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
  git(main, ["worktree", "add", "-q", "-b", "onechat-a", wt("w2-a"), "origin/master"]);
  const a1 = commitFile(wt("w2-a"), "storage.ts", T0 + 5 * MIN);
  git(main, ["worktree", "add", "-q", "-b", "onechat-b", wt("w2-b"), "origin/master"]);
  const b1 = commitFile(wt("w2-b"), "storage.test.mjs", T0 + 30 * MIN);
  git(wt("w2-b"), ["merge", "-q", "--no-ff", "--no-edit", "onechat-a"], T0 + 31 * MIN);
  const tip = git(wt("w2-b"), ["rev-parse", "HEAD"]);
  const runA = run("rn-wa0000000001", "antigravity-cli", "gemini-4-neon", wt("w2-a"), T0, T0 + 10 * MIN);
  const runB = run("rn-wb0000000001", "claude", "claude-opus-5-5", wt("w2-b"), T0 + 20 * MIN, T0 + 40 * MIN);
  return { dir, main, wt, a1, b1, tip, runA, runB };
}

test("idea-2840: Tier A finds a writer whose worktree name differs from its branch (live and archived run)", async (t) => {
  const f = await fixture(t);
  const labels = { branch: "onechat-b" };
  const review = await inspectReview(f.wt("w2-b"), labels);
  assert.equal(review.elevated, true);
  // Before idea-2840, w2-a's run (branch onechat-a) matched no looked-up name and a1 was unexplained.
  assert.deepEqual(await promiseWriters(f.wt("w2-b"), labels, review, [f.runA, f.runB]), ["claude", "gemini"]);
  const archived = { ...f.runA, archivedAt: iso(T0 + 50 * MIN), labels: { ...f.runA.labels, "vs.auto-archived": "1" } };
  assert.deepEqual(await promiseWriters(f.wt("w2-b"), labels, review, [archived, f.runB]), ["claude", "gemini"]);
  // The unknown writer still refuses: no run for w2-a at all.
  await assert.rejects(promiseWriters(f.wt("w2-b"), labels, review, [f.runB]), /Unexplained Tier A commit/);
});

test("idea-2840: a worktree that switched branch after committing still owns its commits (HEAD reflog)", async (t) => {
  const f = await fixture(t);
  git(f.wt("w2-a"), ["checkout", "-q", "-b", "onechat-a-next"]);
  const map = await loadRunWorktrees(f.main, [f.runA, f.runB]);
  const a = map.get(f.wt("w2-a"));
  assert.equal(a.unreadable, false);
  assert.deepEqual(a.branches.sort(), ["onechat-a-next"]);
  assert.ok(a.made.has(f.a1), "a1 was made in w2-a");
  assert.ok(map.get(f.wt("w2-b")).made.has(f.tip), "the merge was made in w2-b");
  const review = await inspectReview(f.wt("w2-b"), { branch: "onechat-b" });
  assert.deepEqual(await promiseWriters(f.wt("w2-b"), { branch: "onechat-b" }, review, [f.runA, f.runB]), ["claude", "gemini"]);
});

test("idea-2840: a labels.branch run matches without any worktree, and the git branch only widens the names", () => {
  const labeled = run("rn-lb0000000001", "claude", "claude-opus-5-5", "/nowhere/worktrees/VibeSquad/x", T0, T0 + MIN);
  labeled.labels.branch = "origin/onechat-w2-2-b";
  assert.deepEqual(branchWriterRuns("onechat-w2-2-b", [labeled]), [labeled]);
  const named = run("rn-nm0000000001", "claude", "claude-opus-5-5", "/x/worktrees/VibeSquad/w2-2-b", T0, T0 + MIN);
  const worktrees = new Map([[named.cwd, { branches: ["onechat-w2-2-b"], made: new Set(), unreadable: false }]]);
  assert.deepEqual(branchWriterRuns("onechat-w2-2-b", [named]), [], "the old name rule alone misses it");
  assert.deepEqual(branchWriterRuns("onechat-w2-2-b", [named], worktrees), [named]);
  assert.deepEqual(branchWriterRuns("w2-2-b", [named], worktrees), [named], "the worktree name still matches");
  assert.deepEqual(runBranchNames(named, worktrees), ["w2-2-b", "onechat-w2-2-b"]);
  // A reviewer run in that worktree is never a writer.
  const reviewer = { ...named, labels: { ...named.labels, profile: "Review" } };
  assert.deepEqual(branchWriterRuns("onechat-w2-2-b", [reviewer], worktrees), []);
});

test("idea-2840: a gone worktree fails closed: unreadable log = extra writer, log naming the branch = candidate", async (t) => {
  const f = await fixture(t);
  // w2-c on onechat-c: a gemini run commits, then the worktree is swept (the branch stays).
  git(f.main, ["worktree", "add", "-q", "-b", "onechat-c", f.wt("w2-c"), "origin/master"]);
  commitFile(f.wt("w2-c"), "auth.mjs", T0 + 70 * MIN);
  git(f.main, ["worktree", "remove", "--force", f.wt("w2-c")]);
  const runC = run("rn-wc0000000001", "antigravity-cli", "gemini-4-neon", f.wt("w2-c"), T0 + 65 * MIN, T0 + 75 * MIN);
  // An unrelated gone run, outside the commit's time: never pulled in.
  const runOld = run("rn-wo0000000001", "codex", "gpt-6.2-sol", f.wt("w2-old"), T0 - 300 * MIN, T0 - 290 * MIN);
  const agents = [runC, runOld, f.runB];
  const map = await loadRunWorktrees(f.main, agents);
  assert.equal(map.get(runC.cwd).unreadable, true);
  assert.equal(map.get(runOld.cwd).unreadable, true);

  // Non-Tier-A: a Review of onechat-c from the main checkout. Before idea-2840: no run matched, families [].
  const resolve = () => resolveWriterFamilies({
    labels: { branch: "onechat-c" }, cwd: f.main, agents, perFamily: true,
    evidence: ({ branch, base, runs }) => loadWriterEvidence({ cwd: f.main, branch, base, runs }),
    runWorktrees: (list) => loadRunWorktrees(f.main, list),
    namesBranch: (r, names) => runLogNamesBranch(r.id, names),
  });
  let got = await resolve(); // no runner log at all: cannot tell
  assert.deepEqual(got.families, ["gemini"]);
  assert.equal(got.unresolved, true);
  const review = await inspectReview(f.main, { branch: "onechat-c" });
  // Tier A: an extra writer never explains a commit, so the scope stays unexplained (refuse).
  await assert.rejects(promiseWriters(f.main, { branch: "onechat-c" }, review, agents, f.main), /Unexplained Tier A commit/);

  writeRunLog(runC.id, "Implement splice on branch onechat-c in worktree w2-c", T0 + 65 * MIN);
  writeRunLog(runOld.id, "onechat-c", T0 - 300 * MIN);
  got = await resolve();
  assert.deepEqual(got.families, ["gemini"]);
  assert.deepEqual(await promiseWriters(f.main, { branch: "onechat-c" }, review, agents, f.main), ["gemini"]);

  // A readable log that never names the branch drops the run: the commit is unexplained again (refuse, never pass).
  writeRunLog(runC.id, "Implement onechat-cx elsewhere", T0 + 65 * MIN);
  await assert.rejects(promiseWriters(f.main, { branch: "onechat-c" }, review, agents, f.main), /Unexplained Tier A commit/);
});

test("idea-2841 M1: a gone writer whose log never names the branch is not hidden behind an overlapping candidate (tierA-security)", async (t) => {
  const f = await fixture(t);
  // w2-c on onechat-c: a gemini run commits auth.mjs, then its worktree is swept (the branch stays).
  git(f.main, ["worktree", "add", "-q", "-b", "onechat-c", f.wt("w2-c"), "origin/master"]);
  const c1 = commitFile(f.wt("w2-c"), "auth.mjs", T0 + 70 * MIN);
  git(f.main, ["worktree", "remove", "--force", f.wt("w2-c")]);
  const runC = run("rn-wc0000000002", "antigravity-cli", "gemini-4-neon", f.wt("w2-c"), T0 + 65 * MIN, T0 + 75 * MIN);
  // Its readable log never names the branch (it was given the folder only), but it ran `git commit` just before c1.
  const logC = (calls) => {
    const dir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${runC.id}.jsonl`), [
      { seq: 0, ts: T0 + 65 * MIN, type: "created", cwd: runC.cwd, prompt: "Implement the auth fix in the folder you were given" },
      ...calls,
      { seq: 9, ts: T0 + 75 * MIN, type: "status", status: "idle" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  logC([{ seq: 1, ts: T0 + 69 * MIN, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -am auth" } }]);
  // A claude run labeled for onechat-c, alive over the same window in another folder: its lifetime alone explains c1.
  const runD = run("rn-wd0000000002", "claude", "claude-opus-5-5", f.wt("w2-d"), T0 + 60 * MIN, T0 + 80 * MIN);
  runD.labels.branch = "onechat-c";
  const agents = [runC, runD];
  const review = await inspectReview(f.main, { branch: "onechat-c" });
  assert.equal(review.elevated, true);
  assert.equal(review.stakes, "tierA-security");
  assert.equal(git(f.main, ["rev-parse", "onechat-c"]), c1);
  // Before idea-2841 the silent log dropped runC and Tier A settled on claude alone.
  assert.deepEqual(await promiseWriters(f.main, { branch: "onechat-c" }, review, agents, f.main), ["claude", "gemini"]);
  // So a gemini (same-family) reviewer stamped with the claude-only writer set is refused at tierA-security.
  const reviewer = {
    id: "rn-rv0000000002", provider: "antigravity-cli", model: "gemini-4-neon", cwd: f.main,
    chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
    labels: { role: "worker", profile: "Review", stakes: review.stakes, "vs.review-tip": review.tip,
      "vs.review-base": review.base, "vs.review-branch": "onechat-c", "vs.review-writers": "claude" },
  };
  await assert.rejects(verifyReview(f.main, review.tip, reviewer, async () => agents), /reviewer-ineligible=gemini/);
  // A claude reviewer is the writer's family too now; only a third family passes.
  await assert.rejects(verifyReview(f.main, review.tip, { ...reviewer, provider: "claude", model: "claude-opus-5-5" },
    async () => agents), /reviewer-ineligible=claude/);
  await verifyReview(f.main, review.tip, { ...reviewer, provider: "codex", model: "gpt-6.2-sol" }, async () => agents);

  // A readable log with no call that could have committed (only file edits, or nothing near c1): it never made c1, so it
  // drops as before and the candidate's lifetime explains the commit.
  logC([{ seq: 1, ts: T0 + 69 * MIN, type: "tool", phase: "call", name: "Write", input: { file_path: join(runC.cwd, "x.txt") } }]);
  assert.deepEqual(await promiseWriters(f.main, { branch: "onechat-c" }, review, agents, f.main), ["claude"]);
  logC([{ seq: 1, ts: T0 + 50 * MIN, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -am early" } }]);
  assert.deepEqual(await promiseWriters(f.main, { branch: "onechat-c" }, review, agents, f.main), ["claude"]);
  // A log that cannot be parsed: cannot tell, the run stays a writer.
  writeFileSync(join(process.env.VIBESQUAD_HOME, "runner", "agents", `${runC.id}.jsonl`), "not json\n");
  assert.deepEqual(await promiseWriters(f.main, { branch: "onechat-c" }, review, agents, f.main), ["claude", "gemini"]);
});

test("idea-2840: widenBranchRuns never adds a run outside the scope, and needs worktrees to do anything", async () => {
  const gone = run("rn-gn0000000001", "claude", "claude-opus-5-5", "/r/worktrees/VibeSquad/w9", T0, T0 + MIN);
  const commits = [{ sha: "a".repeat(40), authorMs: T0 + 30 * MIN, commitMs: T0 + 30 * MIN, inScope: true }];
  const worktrees = new Map([[gone.cwd, { branches: [], made: new Set(), unreadable: true }]]);
  const ask = async () => null;
  assert.deepEqual(await widenBranchRuns({ runs: [], names: ["b"], agents: [gone], commits, namesBranch: ask }), { runs: [], extras: [] });
  assert.deepEqual(await widenBranchRuns({ runs: [], names: ["b"], agents: [gone], worktrees, commits, namesBranch: ask }),
    { runs: [], extras: [] }, "lifetime holds no in-scope commit");
  const live = { ...gone, updatedAt: iso(T0 + 40 * MIN) };
  assert.deepEqual(await widenBranchRuns({ runs: [], names: ["b"], agents: [live], worktrees, commits, namesBranch: ask }),
    { runs: [], extras: [live] });
  const noTimes = { ...gone, createdAt: undefined, updatedAt: undefined };
  assert.deepEqual(await widenBranchRuns({ runs: [], names: ["b"], agents: [noTimes], worktrees, commits }),
    { runs: [], extras: [noTimes] }, "unknown lifetime and no log reader: fail closed");
});

test("idea-2840: a writer spawn records its worktree's branch; reviewers, main checkouts and labeled spawns are untouched", async (t) => {
  const f = await fixture(t);
  const writer = { role: "worker", profile: "Implement" };
  assert.equal(await spawnBranchLabel(writer, { cwd: f.wt("w2-a") }), "onechat-a");
  assert.equal(await spawnBranchLabel({ ...writer, branch: "other" }, { cwd: f.wt("w2-a") }), "");
  assert.equal(await spawnBranchLabel({ role: "worker", profile: "Review" }, { cwd: f.wt("w2-a") }), "");
  assert.equal(await spawnBranchLabel({ role: "lead" }, { cwd: f.wt("w2-a") }), "");
  assert.equal(await spawnBranchLabel(writer, { cwd: f.main }), "", "main checkout");
  assert.equal(await spawnBranchLabel(writer, { cwd: f.wt("gone") }), "", "missing worktree");
  git(f.wt("w2-a"), ["checkout", "-q", "--detach"]);
  assert.equal(await spawnBranchLabel(writer, { cwd: f.wt("w2-a") }), "", "detached HEAD");
});

test("Solid62 M1: deltaReviewRange keeps the full scope once the tip is on any upstream mainline", async () => {
  const base = "a".repeat(40), tip = "b".repeat(40), up = "c".repeat(40);
  const labels = { reviewRange: `${base}..${tip}` };
  const fakeGit = (onRef) => async (...args) => {
    if (args[0] === "rev-parse") {
      const ref = args[3].replace(/\^\{commit\}$/, "");
      if (ref === base) return base;
      if (ref === tip) return tip;
      return ref === onRef ? up : null;
    }
    if (args[0] === "merge-base") return args[3] === up && onRef ? "" : (args[2] === base ? "" : null);
    return null;
  };
  // Not on any mainline: the delta range stands.
  assert.deepEqual(await deltaReviewRange("/x", labels, tip, fakeGit("")), { base, tip });
  for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/master", "refs/remotes/origin/main"]) {
    assert.equal(await deltaReviewRange("/x", labels, tip, fakeGit(ref)), null, ref);
  }
});
