// idea-2040 block A fix round 1 (Tier A review rn-68f81b1970ea): forge dirt check at any depth (H2), unit liveness
// regardless of branch (H4), repo resolution (M1), record validation and case collisions (L1, L3), autosweep retry (L4).
// Rule under test: when unsure, keep the dir.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { SCRATCH_DIRT_SHALLOW_DIRS, scratchDirt, scratchRepoRootFor } from "../server/managed-scratch.mjs";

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
    // chmod 000 is a no-op on NTFS, so the unreadable branch cannot be reached there.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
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

/** A unit branch with one commit of its own made in a linked worktree at `wt`, merged into master, worktree removed. */
function mergedUnit(repo, wt, branch) {
  git(["worktree", "add", "-q", "-b", branch, wt], repo);
  writeFileSync(join(wt, `${branch}.txt`), `${branch}\n`);
  git(["add", "."], wt);
  git(["commit", "-q", "-m", `edit ${branch}`], wt);
  git(["merge", "-q", "--no-ff", "-m", `Merge branch '${branch}'`, branch], repo);
  git(["worktree", "remove", "--force", wt], repo);
}
const OLD = Date.parse("2026-01-01T00:00:00Z");
const NOW = OLD + 7 * 24 * 3600_000;
const byUnit = (res) => Object.fromEntries(res.results.map((r) => [r.unit, r]));

test("H4 sweep: a unit stays live while anything sits at its sanctuary path or a live cwd is in it, whatever the branch", () =>
  withTmp(async (tmp) => {
    const { createLocalScratch, judgeRemoteScratch, recordScratch, readScratchRecords, sweepRemoteScratchPhase, sweepScratch } = await import("../server/managed-scratch.mjs");
    const repo = join(tmp, "repo");
    const elsewhere = join(tmp, "elsewhere");
    const wtRoot = join(tmp, "sanctuary");
    const root = join(tmp, "scratch");
    initRepo(repo);
    for (const u of ["u-moved", "u-cwd", "u-left", "u-done", "u-remote", "u-remote-cwd"]) mergedUnit(repo, join(elsewhere, `${u}-first`), u);
    // u-moved: its branch merged, then the unit's sanctuary worktree came back on another (unmerged) branch.
    git(["worktree", "add", "-q", "-b", "u-moved-r2", join(wtRoot, "P", "u-moved")], repo);
    // u-left: something left at the sanctuary path that git does not list.
    mkdirSync(join(wtRoot, "P", "u-left"), { recursive: true });
    for (const u of ["u-moved", "u-cwd", "u-left", "u-done"]) createLocalScratch({ root, project: "P", unit: u, branch: u, repoRoot: repo, now: OLD });
    for (const u of ["u-remote", "u-remote-cwd"]) recordScratch(root, { host: "mediapp", project: "P", unit: u, branch: u, repoRoot: repo, path: `C:\\vs-scratch\\P\\${u}`, now: OLD });
    // u-cwd: a live agent's cwd is in the unit's sanctuary path (the worktree is not even there yet).
    const liveCwds = [join(wtRoot, "P", "u-cwd", "sub"), join(wtRoot, "P", "u-remote-cwd")];
    const common = { root, now: NOW, freshGraceMs: 3600_000, liveCwds, worktreeRoot: wtRoot, holdersOf: () => [] };
    const res = byUnit(sweepScratch({ ...common, apply: true }));
    assert.equal(res["u-moved"].reason, "worktree-present", "a worktree at the unit's path on another branch keeps it");
    assert.equal(res["u-cwd"].reason, "live-cwd");
    assert.equal(res["u-left"].reason, "worktree-present");
    assert.equal(res["u-done"].action, "removed", "control: a done unit is still removed");
    assert.equal(res["u-remote"].action, "remote-check");
    assert.equal(res["u-remote-cwd"].reason, "live-cwd", "remote records see the live cwd too");
    // A refreshed roster that now has a cwd in the unit's sanctuary path keeps it right before removal.
    createLocalScratch({ root, project: "P", unit: "u-late", branch: "u-done", repoRoot: repo, now: OLD });
    const late = byUnit(sweepScratch({ ...common, apply: true, only: (r) => r.unit === "u-late", refreshLiveCwds: () => [join(wtRoot, "P", "u-late")] }));
    assert.equal(late["u-late"].reason, "live-cwd");

    // Remote re-judge: no roster keeps every key; a live cwd in the unit's path keeps it; the apply phase needs a roster.
    const keys = ["mediapp/P/u-remote", "mediapp/P/u-remote-cwd"];
    const blind = judgeRemoteScratch({ root, keys, now: NOW, worktreeRoot: wtRoot });
    assert.deepEqual(blind.remote, []);
    assert.deepEqual(blind.results.map((r) => [r.unit, r.reason]), [["u-remote", "live-cwd-unknown"], ["u-remote-cwd", "live-cwd-unknown"]]);
    const seen = judgeRemoteScratch({ root, keys, liveCwds, now: NOW, worktreeRoot: wtRoot });
    assert.deepEqual(seen.remote.map((r) => r.unit), ["u-remote"]);
    let ran = 0;
    const runPs = async () => {
      ran++;
      return { exitCode: 0, stdout: "" };
    };
    const cand = readScratchRecords(root).filter((r) => r.host === "mediapp");
    const noRoster = await sweepRemoteScratchPhase({ candidates: cand, apply: true, root, runPs, acquire: () => Object.assign(() => {}, { beat: () => true }) });
    assert.deepEqual(noRoster.results.map((r) => r.reason), ["live-cwd-unknown", "live-cwd-unknown"]);
    assert.equal(ran, 0, "the host is never asked without a roster");
  }));

test("H4 record: onBranchChange update moves the record to the branch in use and restarts the fresh grace; the default still refuses", () =>
  withTmp(async (tmp) => {
    const { recordScratch, readScratchRecords, sweepScratch } = await import("../server/managed-scratch.mjs");
    const root = join(tmp, "scratch");
    recordScratch(root, { host: "mediapp", project: "P", unit: "u", branch: "u", repoRoot: tmp, now: OLD });
    assert.throws(() => recordScratch(root, { host: "mediapp", project: "P", unit: "u", branch: "u-r2", repoRoot: tmp, now: NOW }), /already records branch u/);
    const rec = recordScratch(root, { host: "mediapp", project: "P", unit: "u", branch: "u-r2", repoRoot: tmp, now: NOW, onBranchChange: "update" });
    assert.equal(rec.branch, "u-r2");
    assert.deepEqual(rec.previousBranches, ["u"]);
    assert.equal(rec.createdAt, new Date(OLD).toISOString());
    assert.equal(readScratchRecords(root)[0].branch, "u-r2");
    const res = sweepScratch({ root, now: NOW + 60_000, freshGraceMs: 3600_000, liveCwds: [], worktreeRoot: join(tmp, "none") });
    assert.equal(res.results[0].reason, "fresh", "the move restarts the fresh grace");
  }));

test("M1 scratchRepoRootFor: the cwd repo only when named for the project, else the one sanctuary repo of that name, else null", () => {
  const R = (p) => resolve(p); // win32 resolves "/r/Game" to "C:\\r\\Game"
  const proj = (p) => ({ repoRoot: R(p), name: p.split("/").pop() });
  // cwd repo named for the project: used
  assert.equal(scratchRepoRootFor({ project: "Game", cwdRepoRoot: R("/r/Game"), sanctuaryRepos: [proj("/x/Game")] }), R("/r/Game"));
  // --project names another project than the cwd repo: never the cwd repo; the sanctuary repo of that name
  assert.equal(scratchRepoRootFor({ project: "Game", cwdRepoRoot: R("/r/VibeSquad"), sanctuaryRepos: [proj("/r/VibeSquad"), proj("/p/Game")] }), R("/p/Game"));
  // cwd not a repo, no sanctuary repo of that name: null (kept), not VibeSquad's own checkout
  assert.equal(scratchRepoRootFor({ project: "Game", cwdRepoRoot: null, sanctuaryRepos: [proj("/r/VibeSquad")] }), null);
  // two sanctuary repos share the name: ambiguous, null
  assert.equal(scratchRepoRootFor({ project: "Game", sanctuaryRepos: [proj("/a/Game"), proj("/b/Game")] }), null);
  // the same repo listed twice is one hit
  assert.equal(scratchRepoRootFor({ project: "Game", sanctuaryRepos: [proj("/a/Game"), proj("/a/Game")] }), R("/a/Game"));
  // a bad project name: null
  assert.equal(scratchRepoRootFor({ project: "../x", cwdRepoRoot: R("/r/x") }), null);
  // case differs: not the same project
  assert.equal(scratchRepoRootFor({ project: "game", cwdRepoRoot: R("/r/Game") }), null);
});

test("decision 1 scratchDirt: build-output dirs are not entered (no scan-capped), but a .git directly inside one still counts", () =>
  withTmp((tmp) => {
    const origin = join(tmp, "origin");
    initRepo(origin);
    assert.deepEqual([...SCRATCH_DIRT_SHALLOW_DIRS], ["target", "node_modules", ".gradle", ".next", "dist", "build", "__pycache__", ".venv"]);
    // A deep target/ and node_modules (more dirs than the cap) under a clean clone: no longer cut off.
    const big = join(tmp, "u-big");
    const repo = cloneOf(origin, join(big, "proj"));
    for (const name of ["target", "node_modules"]) for (let i = 0; i < 6; i++) mkdirSync(join(repo, name, `d${i}`, "x", "y"), { recursive: true });
    assert.deepEqual(scratchDirt(big, { maxDirs: 10 }), { dirty: false, reason: null });
    // The same tree under an ordinary dir name still caps (fails closed).
    const other = join(tmp, "u-other");
    for (let i = 0; i < 6; i++) mkdirSync(join(other, "stuff", `d${i}`, "x"), { recursive: true });
    assert.equal(scratchDirt(other, { maxDirs: 10 }).reason, "scan-capped");
    // A checkout directly inside a build dir is judged: dirt there keeps the dir.
    const inTarget = join(tmp, "u-in-target");
    writeFileSync(join(cloneOf(origin, join(inTarget, "target")), "README.md"), "changed\n");
    assert.equal(scratchDirt(inTarget).reason, "dirty");
    const inBuild = join(tmp, "u-in-build");
    const br = cloneOf(origin, join(inBuild, "a", "build"));
    writeFileSync(join(br, "n.txt"), "n\n");
    git(["add", "n.txt"], br);
    git(["commit", "-q", "-m", "local"], br);
    assert.equal(scratchDirt(inBuild).reason, "unpushed");
    // Deeper than directly inside: not read (that is the point of not descending).
    const deeper = join(tmp, "u-deeper");
    writeFileSync(join(cloneOf(origin, join(deeper, "node_modules", "pkg")), "README.md"), "changed\n");
    assert.deepEqual(scratchDirt(deeper), { dirty: false, reason: null });
    // The unit dir itself named like a build dir is still walked.
    const self = join(tmp, "build");
    writeFileSync(join(cloneOf(origin, join(self, "a", "repo")), "README.md"), "changed\n");
    assert.equal(scratchDirt(self).reason, "dirty");
  }));

test("L1 readScratchRecords: the raw project and unit must equal the dir and file names, not just after cleaning", () =>
  withTmp(async (tmp) => {
    const { recordScratch, readScratchRecords, sweepScratch } = await import("../server/managed-scratch.mjs");
    const root = join(tmp, "scratch");
    recordScratch(root, { host: "mediapp", project: "P", unit: "u", branch: "u", repoRoot: tmp, now: OLD });
    const dir = join(root, ".registry", "mediapp", "P");
    const base = { host: "mediapp", branch: "b", repoRoot: tmp, path: null, createdAt: new Date(OLD).toISOString() };
    writeFileSync(join(dir, "v.json"), JSON.stringify({ ...base, project: "P/", unit: "v" })); // cleans to P
    writeFileSync(join(dir, "w.json"), JSON.stringify({ ...base, project: "P", unit: "w.git" })); // cleans to w
    writeFileSync(join(dir, "x.json"), JSON.stringify({ ...base, host: "MediaPP", project: "P", unit: "x" }));
    const by = Object.fromEntries(readScratchRecords(root).map((r) => [r.unit, r]));
    assert.equal(by.u.error, undefined);
    for (const k of ["v", "w", "x"]) assert.match(by[k].error, /does not match its file name/, k);
    const res = sweepScratch({ root, now: NOW, liveCwds: [], worktreeRoot: join(tmp, "none") });
    for (const r of res.results.filter((x) => x.unit !== "u")) assert.equal(r.reason, "record-unreadable");
  }));

test("L3 case collisions on a remote host: recordScratch refuses the second spelling; the sweep keeps colliding records", () =>
  withTmp(async (tmp) => {
    const { recordScratch, sweepScratch } = await import("../server/managed-scratch.mjs");
    const root = join(tmp, "scratch");
    const rec = (host, project, unit) => recordScratch(root, { host, project, unit, branch: unit, repoRoot: tmp, now: OLD });
    rec("mediapp", "Proj", "unit-a");
    assert.throws(() => rec("mediapp", "proj", "unit-b"), /differs only in case from the recorded Proj/);
    assert.throws(() => rec("mediapp", "Proj", "Unit-A"), /differs only in case from the recorded Proj\/unit-a/);
    rec("mediapp", "Proj", "unit-a"); // the same spelling again is fine
    rec("mediapp", "Proj", "unit-b");
    rec("otherhost", "proj", "Unit-A"); // another host is another namespace
    rec("local", "proj", "Unit-A"); // forge is case-sensitive
    // Records that collide anyway (written before this check): both kept. Only possible on a case-sensitive FS:
    // on NTFS the second file lands in the existing Proj dir (project "proj" no longer matches its dir name).
    const caseSensitiveFs = process.platform !== "win32" && process.platform !== "darwin";
    if (caseSensitiveFs) {
      const base = { host: "mediapp", branch: "x", repoRoot: tmp, path: null, createdAt: new Date(OLD).toISOString() };
      mkdirSync(join(root, ".registry", "mediapp", "proj"), { recursive: true });
      writeFileSync(join(root, ".registry", "mediapp", "proj", "unit-b.json"), JSON.stringify({ ...base, project: "proj", unit: "unit-b" }));
    }
    const res = sweepScratch({ root, now: NOW, liveCwds: [], worktreeRoot: join(tmp, "none") });
    const reasons = Object.fromEntries(res.results.map((r) => [`${r.host}/${r.project}/${r.unit}`, r.reason]));
    if (caseSensitiveFs) {
      assert.equal(reasons["mediapp/Proj/unit-b"], "case-collision");
      assert.equal(reasons["mediapp/proj/unit-b"], "case-collision");
    }
    assert.notEqual(reasons["mediapp/Proj/unit-a"], "case-collision");
    assert.ok(!res.remote.some((c) => c.unit === "unit-b"), "never handed to the remote phase");
  }));

test("L3 createRemoteScratch: a case-only clash is refused before the remote dir is made", () =>
  withTmp(async (tmp) => {
    const { createRemoteScratch, recordScratch } = await import("../server/managed-scratch.mjs");
    const root = join(tmp, "scratch");
    recordScratch(root, { host: "mediapp", project: "Proj", unit: "unit-a", branch: "unit-a", repoRoot: tmp, now: OLD });
    let calls = 0;
    const runPs = async () => {
      calls++;
      return { exitCode: 0, stdout: "VS-SCRATCH PATH C:\\Users\\u\\vs-scratch\\proj\\unit-a\r\n" };
    };
    await assert.rejects(createRemoteScratch({ root, host: "mediapp", project: "proj", unit: "unit-a", branch: "unit-a", repoRoot: tmp, runPs }), /differs only in case/);
    assert.equal(calls, 0, "no remote call");
  }));

// Review rn-7d380052aabd (re-review of 9c35ef16), new Lows. Same rule: when unsure, keep the dir.
test("review L1 cli: the cwd's branch goes to a scratch record only when the cwd is that project's unit, not another project's same-named unit", () =>
  withTmp((tmp) => {
    const vs = resolve(import.meta.dirname, "..", "cli", "vs.mjs");
    const repoA = join(tmp, "repoA");
    initRepo(repoA);
    const wt = join(tmp, "sanct", "repoA", "u1");
    git(["worktree", "add", "-q", "-b", "feat-x", wt], repoA);
    const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(tmp, "sanct"), VIBESQUAD_SCRATCH_DIR: join(tmp, "scratch") };
    const run = (args) => JSON.parse(execFileSync(process.execPath, [vs, ...args], { cwd: wt, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }));
    // From repoA's u1 (on feat-x), a record for repoB's u1 must not take feat-x: it keeps the unit-name branch.
    const other = run(["scratch", "create", "--project", "repoB", "--json"]);
    assert.deepEqual([other.project, other.unit, other.branch], ["repoB", "u1", "u1"]);
    const otherU = run(["scratch", "create", "u1", "--project", "repoB", "--json"]);
    assert.deepEqual([otherU.project, otherU.unit, otherU.branch], ["repoB", "u1", "u1"]);
    // The cwd's own project and unit still take the branch in use.
    const own = run(["scratch", "create", "--json"]);
    assert.deepEqual([own.project, own.unit, own.branch], ["repoA", "u1", "feat-x"]);
  }));

test("review L2 scratchDirt: a bare or mirror repo anywhere in the unit (also as a build-output dir) keeps it; a checkout's own .git does not count", () =>
  withTmp((tmp) => {
    const origin = join(tmp, "origin");
    initRepo(origin);
    const unit = (name) => {
      const d = join(tmp, name);
      mkdirSync(d, { recursive: true });
      return d;
    };
    const bare = unit("u-bare");
    git(["clone", "-q", "--bare", origin, join(bare, "a", "b", "repo.git")], tmp);
    assert.deepEqual(scratchDirt(bare), { dirty: true, reason: "bare-repo" });
    const mirror = unit("u-mirror");
    git(["clone", "-q", "--mirror", origin, join(mirror, "m.git")], tmp);
    assert.equal(scratchDirt(mirror).reason, "bare-repo");
    // The unit dir itself a bare repo.
    const self = join(tmp, "u-self");
    git(["clone", "-q", "--bare", origin, self], tmp);
    assert.equal(scratchDirt(self).reason, "bare-repo");
    // A build-output dir that is itself a bare repo (never entered, but its shape is checked).
    const inBuild = unit("u-in-build");
    git(["clone", "-q", "--bare", origin, join(inBuild, "build")], tmp);
    assert.equal(scratchDirt(inBuild).reason, "bare-repo");
    // A clean clone (its .git has HEAD/objects/refs) is still clean, and so is a dir with only part of the shape.
    const clean = unit("u-clean");
    cloneOf(origin, join(clean, "repo"));
    mkdirSync(join(clean, "half", "objects"), { recursive: true });
    writeFileSync(join(clean, "half", "HEAD"), "ref: refs/heads/master\n");
    assert.deepEqual(scratchDirt(clean), { dirty: false, reason: null });
  }));

test("review L3 sweepScratch: worktree present is checked again right before removal, from a fresh worktree list (with or without a roster refresh)", () =>
  withTmp(async (tmp) => {
    const { createLocalScratch, sweepScratch } = await import("../server/managed-scratch.mjs");
    const repo = join(tmp, "repo");
    const elsewhere = join(tmp, "elsewhere");
    const wtRoot = join(tmp, "sanctuary");
    const root = join(tmp, "scratch");
    initRepo(repo);
    for (const u of ["u-listed", "u-path", "u-done"]) {
      mergedUnit(repo, join(elsewhere, `${u}-first`), u);
      createLocalScratch({ root, project: "P", unit: u, branch: u, repoRoot: repo, now: OLD });
    }
    const common = { root, now: NOW, freshGraceMs: 3600_000, liveCwds: [], worktreeRoot: wtRoot, holdersOf: () => [] };
    // The window between the first judgement and the removal: the roster refresh is the last hook before the re-check.
    const listed = byUnit(
      sweepScratch({
        ...common,
        apply: true,
        only: (r) => r.unit === "u-listed",
        refreshLiveCwds: () => {
          git(["worktree", "add", "-q", join(elsewhere, "u-listed-again"), "u-listed"], repo); // back on its branch, not in the sanctuary
          return [];
        },
      }),
    );
    assert.equal(listed["u-listed"].reason, "worktree-present", "a worktree on the branch, listed only after the first read, keeps it");
    // No roster refresh: the sweep-lock beat right before the removal is the hook; the unit's sanctuary path reappears.
    let beats = 0;
    const path = byUnit(
      sweepScratch({
        ...common,
        apply: true,
        only: (r) => r.unit === "u-path",
        heartbeat: () => {
          if (++beats === 2) mkdirSync(join(wtRoot, "P", "u-path"), { recursive: true });
          return true;
        },
      }),
    );
    assert.equal(beats, 2);
    assert.equal(path["u-path"].reason, "worktree-present", "the sanctuary path re-created after the first check keeps it");
    // A worktree list that cannot be read right before removal keeps it.
    let calls = 0;
    const gitFailsLate = (args, cwd) => {
      if (args.includes("worktree") && ++calls > 1) throw new Error("boom");
      return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    };
    const unknown = byUnit(sweepScratch({ ...common, apply: true, git: gitFailsLate, only: (r) => r.unit === "u-done" }));
    assert.equal(unknown["u-done"].reason, "worktrees-unknown");
    // Control: nothing changed in the window, so the done unit is removed.
    const done = byUnit(sweepScratch({ ...common, apply: true, only: (r) => r.unit === "u-done", refreshLiveCwds: () => [] }));
    assert.equal(done["u-done"].action, "removed", JSON.stringify(done["u-done"]));
  }));

test("review L3 auto-sweep: forge scratch removal re-reads the roster right before it (readRoster); no reader or an unreadable roster keeps it", () =>
  withTmp(async (tmp) => {
    const { createLocalScratch } = await import("../server/managed-scratch.mjs");
    const { createWorktreeAutoSweep } = await import("../server/worktree-autosweep.mjs");
    const run = async (unit, readRoster) => {
      const repo = join(tmp, unit, "repo");
      const sanct = join(tmp, unit, "sanct");
      const root = join(tmp, unit, "scratch");
      initRepo(repo);
      const wt = join(sanct, "repo", unit);
      git(["worktree", "add", "-q", "-b", unit, wt], repo);
      writeFileSync(join(wt, "a.txt"), "a\n");
      git(["add", "."], wt);
      git(["commit", "-q", "-m", "a"], wt);
      const dir = createLocalScratch({ root, project: "repo", unit, branch: unit, repoRoot: repo, now: OLD }).path;
      const agents = [{ id: "w", cwd: tmp, status: "idle" }];
      const sweep = createWorktreeAutoSweep({ root: sanct, gitActivityMs: 0, backlogEveryMs: Infinity, scratchRoot: root, apply: true, listAgents: async () => agents, log: () => {}, now: () => NOW, readRoster: readRoster && (() => readRoster(dir)) });
      await sweep.tick(); // baseline
      git(["merge", "-q", "--no-ff", "-m", `Merge branch '${unit}'`, unit], repo);
      const res = await sweep.tick();
      const wtRow = res.results.find((r) => r.branch === unit);
      return { wtRow, row: res.scratch.find((r) => r.host === "local" && r.unit === unit), exists: existsSync(dir) };
    };
    // An agent that cd'd into the scratch after the tick's roster read: only the fresh read sees it.
    const late = await run("u-late", (dir) => [{ id: "w", cwd: tmp, status: "idle" }, { id: "late", cwd: join(dir, "sub"), status: "running" }]);
    assert.equal(late.wtRow.action, "removed", "the worktree goes first");
    assert.deepEqual([late.row?.action, late.row?.reason, late.exists], ["kept", "live-cwd", true]);
    // idea-2797: the worktree removal re-reads the same roster first, so no reader (the hermetic runner roster is empty)
    // or an empty roster now keeps the worktree itself; its scratch stays behind it.
    const none = await run("u-none", null);
    assert.deepEqual([none.wtRow.action, none.wtRow.reason], ["kept", "live-cwd-unknown"]);
    assert.deepEqual([none.row?.action, none.row?.reason, none.exists], ["kept", "worktree-present", true]);
    const empty = await run("u-empty", () => []);
    assert.deepEqual([empty.wtRow.reason, empty.row?.reason, empty.exists], ["live-cwd-unknown", "worktree-present", true]);
    const ok = await run("u-ok", () => [{ id: "w", cwd: tmp, status: "idle" }]);
    assert.equal(ok.wtRow.action, "removed", "the worktree goes first");
    assert.deepEqual([ok.row?.action, ok.exists], ["removed", false]);
  }));

test("review L3 worker: a sweep step with refreshRoster loads the sync roster reader and still runs", () =>
  withTmp(async (tmp) => {
    const { runHeavyInWorker } = await import("../server/worktree-autosweep.mjs");
    const res = await runHeavyInWorker("sweep", { root: tmp, groups: [], liveCwds: [], holdCwds: [], apply: false, now: NOW, scratchRoot: join(tmp, "scratch"), refreshRoster: true });
    assert.deepEqual(res, { results: [] });
  }));
