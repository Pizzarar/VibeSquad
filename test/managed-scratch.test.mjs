// idea-2040 block A (docs/PLAN_INBOX_1211A.md): managed scratch keyed by unit, swept after the unit's branch merges.
// Tier A: the sweep fails closed (unmerged, merged-unknown, no own commit, worktree still there, live cwd, open handle,
// dirty/unpushed clone, .vs-keep, path escape all keep the dir), dry run by default, links never followed.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  SCRATCH_KEEP_MARKER,
  SCRATCH_MANAGED_MARKER,
  assertManagedScratchPath,
  buildRemoteScratchCreateScript,
  buildRemoteScratchSweepScript,
  createLocalScratch,
  createRemoteScratch,
  formatScratchList,
  generatedRoot,
  generatedUnitDir,
  inferScratchKey,
  listLocalScratch,
  listRemoteScratch,
  parseRemoteScratchLines,
  readScratchRecords,
  recordScratch,
  remoteScriptFits,
  resolveManagedScratchRoot,
  sweepRemoteScratch,
  sweepRemoteScratchPhase,
  sweepScratch,
} from "../server/managed-scratch.mjs";
import { buildPsWrapper, buildScratchPrunePsScript, buildShCommand, parseRemoteArgs, scratchNameOf } from "../cli/remote.mjs";
import { defaultGit, sweepAllRepos } from "../server/team-worktrees.mjs";
import { createWorktreeAutoSweep, startWorktreeAutoSweep } from "../server/worktree-autosweep.mjs";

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
function commitIn(dir, rel, text) {
  writeFileSync(join(dir, rel), text);
  git(["add", rel], dir);
  git(["commit", "-q", "-m", `edit ${rel}`], dir);
}
/** A unit branch with one commit of its own made in a linked worktree; merged into master unless `merge: false`; worktree removed unless `keepWt`. */
function unitBranch(repo, wtBase, branch, { merge = true, keepWt = false } = {}) {
  const wt = join(wtBase, branch);
  git(["worktree", "add", "-q", "-b", branch, wt], repo);
  commitIn(wt, `${branch}.txt`, `${branch}\n`);
  if (merge) git(["merge", "-q", "--no-ff", "-m", `Merge branch '${branch}'`, branch], repo);
  if (!keepWt) git(["worktree", "remove", "--force", wt], repo);
  return wt;
}
const OLD = Date.parse("2026-01-01T00:00:00Z");
const NOW = OLD + 7 * 24 * 3600_000;
const HOUR_MS = 3600_000;
// Whole seconds let the TTL fixtures compare utimes/readback exactly, even on filesystems that round timestamps.
const ttlFixtureNow = () => Math.floor(Date.now() / 1000) * 1000 + 72 * HOUR_MS;
const setAge = (path, hours, now) => {
  const time = new Date(now - hours * HOUR_MS);
  utimesSync(path, time, time);
};
const byUnit = (res) => Object.fromEntries(res.results.map((r) => [r.unit, r]));

async function withTmp(fn) {
  const root = mkdtempSync(join(tmpdir(), "vs-2040-"));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("idea-4418: patch-id times out even if Git ignores SIGTERM", { skip: process.platform === "win32" }, () =>
  withTmp((tmp) => {
    writeFileSync(join(tmp, "git"), "#!/bin/sh\ntrap '' TERM\nexec sleep 3\n", { mode: 0o755 });
    const started = performance.now();
    assert.throws(() => defaultGit(["patch-id", "--stable"], tmp, {
      input: "test patch\n", env: { PATH: `${tmp}:${process.env.PATH}` }, timeoutMs: 250,
    }), { code: "ETIMEDOUT" });
    assert.ok(performance.now() - started < 2_500, "Git must exit before its fallback sleep finishes");
  }));

test("idea-4418: patch-id has a five-second default timeout even with piped input", () => {
  let timeout;
  defaultGit(["patch-id", "--stable"], process.cwd(), {
    input: "test patch\n", platform: "linux",
    exec: (_file, _args, opts) => {
      timeout = opts.timeout;
      return "";
    },
  });
  assert.equal(timeout, 5_000);
});

test("idea-4418: scratch listing reports a patch-id timeout as unknown and still lists other entries", () =>
  withTmp((tmp) => {
    const root = join(tmp, "scratch");
    const repo = join(tmp, "repo");
    initRepo(repo);
    assert.equal(defaultGit(["patch-id", "--stable"], repo), "", "stdin is closed when no patch is supplied");
    const branch = "a-squashed";
    git(["checkout", "-qb", branch], repo);
    commitIn(repo, "one.txt", "one\n");
    commitIn(repo, "two.txt", "two\n");
    git(["checkout", "-q", "master"], repo);
    commitIn(repo, "upstream.txt", "upstream\n");
    git(["merge", "-q", "--squash", branch], repo);
    git(["commit", "-qm", "squash"], repo);
    unitBranch(repo, join(tmp, "worktrees"), "b-merged");
    for (const unit of [branch, "b-merged"]) {
      createLocalScratch({ root, project: "repo", unit, branch: unit, repoRoot: repo });
    }

    const normal = listLocalScratch({ root }).find((row) => row.unit === branch);
    assert.equal(normal.mergedBy, "squash-patch");
    const calls = [];
    const slowGit = (args, cwd, opts) => {
      if (args[0] === "patch-id") {
        calls.push(opts);
        throw Object.assign(new Error("injected timeout"), { code: "ETIMEDOUT" });
      }
      return defaultGit(args, cwd, opts);
    };
    const rows = Object.fromEntries(listLocalScratch({ root, git: slowGit }).map((row) => [row.unit, row]));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].input.includes("diff --git "));
    assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs <= 5_000);
    assert.equal(rows[branch].merged, null);
    assert.equal(rows[branch].mergedNote, "git-timeout");
    assert.equal(rows["b-merged"].mergedBy, "ancestor");
  }));

test("resolveManagedScratchRoot: VIBESQUAD_SCRATCH_DIR wins; else a sibling of the worktree sanctuary", () => {
  assert.equal(resolveManagedScratchRoot({ VIBESQUAD_SCRATCH_DIR: "/x/s" }), resolve("/x/s"));
  assert.equal(resolveManagedScratchRoot({ VIBESQUAD_WORKTREES_DIR: "/x/vs/worktrees" }), resolve("/x/vs/scratch"));
});

test("create on forge: <root>/<project>/<unit>, project marked, record unit -> branch; idempotent; one unit, one branch", () =>
  withTmp((tmp) => {
    const root = join(tmp, "scratch");
    const a = createLocalScratch({ root, project: "VibeSquad", unit: "bug-1", branch: "bug-1", repoRoot: tmp, now: OLD });
    assert.equal(a.path, join(root, "VibeSquad", "bug-1"));
    assert.equal(a.created, true);
    assert.ok(existsSync(join(root, "VibeSquad", SCRATCH_MANAGED_MARKER)));
    const again = createLocalScratch({ root, project: "VibeSquad", unit: "bug-1", branch: "bug-1", repoRoot: tmp, now: NOW });
    assert.equal(again.created, false);
    const recs = readScratchRecords(root);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].createdAt, new Date(OLD).toISOString(), "an existing record keeps its createdAt");
    assert.throws(() => createLocalScratch({ root, project: "VibeSquad", unit: "bug-1", branch: "other" }), /already records branch/);
    assert.throws(() => createLocalScratch({ root, project: "VibeSquad", unit: "../x", branch: "b" }), /contains "\.\."/);
    assert.throws(() => createLocalScratch({ root, project: "..", unit: "u", branch: "b" }), /refused/);
    assert.equal(scratchNameOf("feature/x"), "feature-x");
  }));

test("create on mediapp (runPs stubbed): script makes + marks the unit dir; record kept on forge; busy and junction refuse", () =>
  withTmp(async (tmp) => {
    const root = join(tmp, "scratch");
    const calls = [];
    const runPs = async (host, script) => {
      calls.push({ host, script });
      return { exitCode: 0, stdout: "noise\r\nVS-SCRATCH PATH C:\\Users\\a\\vs-scratch\\VibeSquad\\u-1\r\n", stderr: "" };
    };
    const r = await createRemoteScratch({ root, host: "mediapp", project: "VibeSquad", unit: "u-1", branch: "u-1", repoRoot: tmp, runPs });
    assert.equal(r.path, "C:\\Users\\a\\vs-scratch\\VibeSquad\\u-1");
    assert.equal(calls[0].host, "mediapp");
    assert.match(calls[0].script, /'VibeSquad'/);
    assert.match(calls[0].script, /'u-1'/);
    assert.ok(calls[0].script.includes(SCRATCH_MANAGED_MARKER));
    const rec = readScratchRecords(root).find((x) => x.host === "mediapp");
    assert.equal(rec.unit, "u-1");
    assert.equal(rec.path, r.path);
    await assert.rejects(createRemoteScratch({ root, host: "mediapp", project: "P", unit: "u-2", runPs: async () => ({ exitCode: 75, stdout: "" }) }), /busy/);
    await assert.rejects(createRemoteScratch({ root, host: "mediapp", project: "P", unit: "u-3", runPs: async () => ({ exitCode: 3, stdout: "VS-SCRATCH ESCAPE\n" }) }), /junction/);
    assert.equal(readScratchRecords(root).length, 1, "a failed create records nothing");
    await assert.rejects(createRemoteScratch({ root, host: "bad host", project: "P", unit: "u", runPs }), /refused scratch host/);
    assert.ok(buildRemoteScratchCreateScript("P", "u").includes("ReparsePoint"));
  }));

test("sweep: merged + worktree gone is removed; unmerged, live cwd, dirty, unpushed, branch missing, no own commit, worktree present, pinned, fresh, open handle are kept; dry run by default", () =>
  withTmp((tmp) => {
    const repo = join(tmp, "repo");
    const wtBase = join(tmp, "wts");
    const root = join(tmp, "scratch");
    initRepo(repo);
    const units = {
      done: unitBranch(repo, wtBase, "u-done"),
      unmerged: unitBranch(repo, wtBase, "u-unmerged", { merge: false }),
      live: unitBranch(repo, wtBase, "u-live"),
      dirty: unitBranch(repo, wtBase, "u-dirty"),
      unpushed: unitBranch(repo, wtBase, "u-unpushed"),
      pinned: unitBranch(repo, wtBase, "u-pinned"),
      wt: unitBranch(repo, wtBase, "u-wt", { keepWt: true }),
      open: unitBranch(repo, wtBase, "u-open"),
      fresh: unitBranch(repo, wtBase, "u-fresh"),
    };
    git(["branch", "u-noown"], repo); // created at master, never committed on: merged by ancestry alone
    const mk = (unit, branch = unit, now = OLD) => createLocalScratch({ root, project: "P", unit, branch, repoRoot: repo, now }).path;
    const dirs = {};
    for (const u of ["u-done", "u-unmerged", "u-live", "u-dirty", "u-unpushed", "u-pinned", "u-wt", "u-open", "u-noown"]) dirs[u] = mk(u);
    dirs["u-missing"] = mk("u-missing", "gone-branch");
    dirs["u-fresh"] = mk("u-fresh", "u-fresh", NOW - 60_000);
    for (const d of Object.values(dirs)) writeFileSync(join(d, "big.bin"), "x".repeat(1000));
    git(["clone", "-q", repo, join(dirs["u-dirty"], "clone")], tmp);
    writeFileSync(join(dirs["u-dirty"], "clone", "README.md"), "changed\n");
    git(["clone", "-q", repo, join(dirs["u-unpushed"], "clone")], tmp);
    git(["config", "user.email", "t@example.invalid"], join(dirs["u-unpushed"], "clone"));
    git(["config", "user.name", "t"], join(dirs["u-unpushed"], "clone"));
    commitIn(join(dirs["u-unpushed"], "clone"), "n.txt", "n\n");
    writeFileSync(join(dirs["u-pinned"], SCRATCH_KEEP_MARKER), "");
    const liveCwds = [join(dirs["u-live"], "sub")];
    const fd = openSync(join(dirs["u-open"], "big.bin"), "r");
    try {
      const common = { root, now: NOW, freshGraceMs: 3600_000, liveCwds };
      // Dry run is the default: nothing removed, the merged unit reported.
      const dry = sweepScratch(common);
      assert.equal(dry.apply, false);
      const d = byUnit(dry);
      assert.equal(d["u-done"].action, "would-remove");
      assert.equal(d["u-done"].bytes, 1000);
      assert.ok(Object.values(dirs).every((p) => existsSync(p)), "a dry run removes nothing");
      // Apply without a roster keeps everything.
      const blind = byUnit(sweepScratch({ ...common, apply: true, liveCwds: null }));
      assert.equal(blind["u-done"].reason, "live-cwd-unknown");
      assert.ok(existsSync(dirs["u-done"]));

      const res = sweepScratch({ ...common, apply: true });
      const by = byUnit(res);
      assert.equal(by["u-done"].action, "removed");
      assert.equal(existsSync(dirs["u-done"]), false);
      const expect = {
        "u-unmerged": "unmerged",
        "u-live": "live-cwd",
        "u-dirty": "dirty",
        "u-unpushed": "unpushed",
        "u-pinned": "pinned",
        "u-wt": "worktree-present",
        "u-missing": "branch-missing",
        "u-noown": "no-own-commit",
        "u-fresh": "fresh",
      };
      if (process.platform === "linux") expect["u-open"] = "open-handle";
      for (const [u, reason] of Object.entries(expect)) {
        assert.equal(by[u].action, "kept", u);
        assert.equal(by[u].reason, reason, u);
        assert.ok(existsSync(dirs[u]), u);
      }
      assert.equal(by["u-unmerged"].merged, false);
      assert.equal(by["u-dirty"].merged, false);
      assert.equal(by["u-unpushed"].merged, false);
      assert.equal(by["u-missing"].merged, null, "branch missing = merged unknown (fail closed)");
      assert.ok(!readScratchRecords(root).some((r) => r.unit === "u-done"), "the removed unit's record is dropped");
      assert.equal(readdirSync(join(root, ".trash")).length, 0, "the trash is emptied");
      for (const b of Object.keys(units).map((k) => `u-${k}`)) assert.ok(git(["rev-parse", "--verify", `refs/heads/${b}`], repo), "branch refs are never touched");
      // A holder probe that cannot answer keeps the dir.
      const unk = byUnit(sweepScratch({ ...common, apply: true, holdersOf: () => null, only: (r) => r.unit === "u-fresh", freshGraceMs: 0 }));
      assert.equal(unk["u-fresh"].reason, "open-handle-unknown");
      // A refreshed roster that now holds the dir keeps it; an unreadable refresh keeps it too.
      const late = byUnit(sweepScratch({ ...common, apply: true, freshGraceMs: 0, only: (r) => r.unit === "u-fresh", refreshLiveCwds: () => [dirs["u-fresh"]] }));
      assert.equal(late["u-fresh"].reason, "live-cwd");
      const lateUnk = byUnit(sweepScratch({ ...common, apply: true, freshGraceMs: 0, only: (r) => r.unit === "u-fresh", refreshLiveCwds: () => null }));
      assert.equal(lateUnk["u-fresh"].reason, "live-cwd-unknown");
      // A lost sweep lock keeps it.
      const lost = byUnit(sweepScratch({ ...common, apply: true, freshGraceMs: 0, only: (r) => r.unit === "u-fresh", heartbeat: () => false }));
      assert.equal(lost["u-fresh"].reason, "sweep-lock-lost");
      assert.ok(existsSync(dirs["u-fresh"]));
      // dryRunGoneBranches only changes dry-run reporting; apply still needs the worktree gone.
      const assumed = byUnit(sweepScratch({ ...common, only: (r) => r.unit === "u-wt", dryRunGoneBranches: new Set(["u-wt"]) }));
      assert.equal(assumed["u-wt"].action, "would-remove");
      const assumedApply = byUnit(sweepScratch({ ...common, apply: true, only: (r) => r.unit === "u-wt", dryRunGoneBranches: new Set(["u-wt"]) }));
      assert.equal(assumedApply["u-wt"].reason, "worktree-present");
    } finally {
      closeSync(fd);
    }
  }));

test("paths: .. and symlinked unit/project dirs are refused; the sweep never follows a link out of the root", { skip: process.platform === "win32" && "symlinks need privileges" }, () =>
  withTmp((tmp) => {
    const repo = join(tmp, "repo");
    const root = join(tmp, "scratch");
    const outside = join(tmp, "outside");
    initRepo(repo);
    unitBranch(repo, join(tmp, "wts"), "u-link");
    unitBranch(repo, join(tmp, "wts"), "u-plink");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "precious.txt"), "keep me");
    mkdirSync(join(root, "P"), { recursive: true });
    symlinkSync(outside, join(root, "P", "u-link"));
    recordScratch(root, { project: "P", unit: "u-link", branch: "u-link", repoRoot: repo, now: OLD });
    mkdirSync(join(outside, "u-plink"));
    symlinkSync(outside, join(root, "Q"));
    recordScratch(root, { project: "Q", unit: "u-plink", branch: "u-plink", repoRoot: repo, now: OLD });
    assert.throws(() => assertManagedScratchPath(join(root, "P", "u-link"), root), (e) => e.code === "EESCAPE");
    assert.throws(() => assertManagedScratchPath(join(root, "Q", "u-plink"), root), (e) => e.code === "EESCAPE");
    assert.throws(() => assertManagedScratchPath(`${root}/P/../P/x`, root), /contains \.\./);
    assert.throws(() => assertManagedScratchPath(root, root), (e) => e.code === "EESCAPE");
    assert.throws(() => recordScratch(root, { project: "P", unit: "../../etc", branch: "b" }), /refused/);
    assert.throws(() => createLocalScratch({ root, project: "Q", unit: "new", branch: "new" }), /link or not a directory/);
    const by = byUnit(sweepScratch({ root, apply: true, liveCwds: [], now: NOW, freshGraceMs: 0 }));
    assert.equal(by["u-link"].reason, "escape");
    assert.equal(by["u-plink"].reason, "escape");
    assert.equal(readFileSync(join(outside, "precious.txt"), "utf8"), "keep me");
    assert.ok(existsSync(join(outside, "u-plink")));
  }));

test("TTL uses the newest tree activity or record time and requires both exact branch refs to be absent", () =>
  withTmp((tmp) => {
    const root = join(tmp, "scratch");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const now = ttlFixtureNow();
    const make = (unit, hours = 49, recordTime = OLD) => {
      const { path } = createLocalScratch({ root, project: "P", unit, branch: unit, repoRoot: repo, now: recordTime });
      const file = join(path, "nested", "output");
      mkdirSync(join(path, "nested"));
      writeFileSync(file, "output");
      for (const p of [file, join(path, "nested"), path]) setAge(p, hours, now);
      return path;
    };
    const old = make("old");
    make("young", 47);
    make("boundary", 48);
    const recentEdit = make("recent-edit");
    setAge(join(recentEdit, "nested", "output"), 47, now);
    make("recent-record", 49, now - 47 * HOUR_MS);
    make("local-ref");
    git(["branch", "local-ref"], repo);
    make("origin-ref");
    git(["update-ref", "refs/remotes/origin/origin-ref", "HEAD"], repo);
    git(["pack-refs", "--all"], repo);

    const opts = { root, worktreeRoot: join(tmp, "sanct"), now, liveCwds: [], holdersOf: () => [] };
    const res = sweepScratch(opts);
    assert.equal(res.apply, false);
    assert.deepEqual(res.results.filter((r) => r.action === "ttl-eligible").map((r) => r.unit), ["old"]);
    assert.deepEqual(byUnit(res).old, {
      host: "local", project: "P", unit: "old", branch: "old", path: old,
      merged: null, mergedBy: null, action: "ttl-eligible", reason: "branch-missing", bytes: 6, capped: false, ageMs: 49 * HOUR_MS,
    });
    const exactRefs = [];
    const trackExactRefs = (args, cwd) => {
      if (args[0] === "show-ref" && args[1] === "--exists") exactRefs.push(args[2]);
      return git(args, cwd);
    };
    const filtered = sweepScratch({ ...opts, only: () => false, reportTtl: true, git: trackExactRefs });
    assert.deepEqual(filtered.results.map((r) => r.unit), ["old"]);
    assert.deepEqual(exactRefs.filter((ref) => ref.endsWith("-ref")).sort(), [
      "refs/heads/local-ref", "refs/heads/origin-ref", "refs/remotes/origin/origin-ref",
    ]);
    assert.equal(byUnit(sweepScratch({ ...opts, freshGraceMs: 50 * HOUR_MS })).old.reason, "branch-missing");
    const uncertainGit = (args, cwd) => {
      if (args[0] === "show-ref" && args.at(-1) === "refs/remotes/origin/old") throw Object.assign(new Error("lookup failed"), { status: 1 });
      return git(args, cwd);
    };
    assert.equal(byUnit(sweepScratch({ ...opts, git: uncertainGit })).old.action, "kept");
    assert.equal(byUnit(sweepScratch({ ...opts, apply: true })).old.action, "ttl-eligible");
    assert.ok(existsSync(join(old, "nested", "output")));
    assert.ok(readScratchRecords(root).some((r) => r.unit === "old"));
  }));

test("TTL keeps a tree just renamed into a marked project with old mtimes", () =>
  withTmp((tmp) => {
    const root = join(tmp, "scratch");
    const project = join(root, "marked");
    const source = join(tmp, "source");
    const file = join(source, "output");
    mkdirSync(source);
    writeFileSync(file, "output");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, SCRATCH_MANAGED_MARKER), "idea-2040\n");
    const beforeMove = Date.now();
    setAge(file, 100, beforeMove);
    setAge(source, 100, beforeMove);
    const moved = join(project, "moved");
    renameSync(source, moved);

    assert.ok(lstatSync(moved).mtimeMs < beforeMove - 48 * HOUR_MS);
    const opts = { root, worktreeRoot: join(tmp, "sanct"), now: Date.now(), liveCwds: [], holdersOf: () => [] };
    assert.deepEqual(sweepScratch(opts).results, []);
    assert.equal(byUnit(sweepScratch({ ...opts, now: opts.now + 49 * HOUR_MS })).moved.action, "ttl-eligible");
  }));

test("TTL keeps pinned, live, held, dirty, escaped, or uncertain scratch", () =>
  withTmp((tmp) => {
    const root = join(tmp, "scratch");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const make = (unit) => createLocalScratch({ root, project: "P", unit, branch: unit, repoRoot: repo, now: OLD }).path;
    const pinned = make("pinned");
    writeFileSync(join(pinned, SCRATCH_KEEP_MARKER), "");
    const live = make("live");
    const held = make("held");
    const unknown = make("unknown-holder");
    make("existing-worktree");
    const control = make("control");
    const dirty = make("dirty");
    git(["clone", "-q", repo, join(dirty, "clone")], tmp);
    writeFileSync(join(dirty, "clone", "README.md"), "changed");
    const worktreeRoot = join(tmp, "sanct");
    mkdirSync(join(worktreeRoot, "P", "existing-worktree"), { recursive: true });
    // Judge the freshly cloned tree 49 hours from now, including its nested .git directory.
    const now = Date.now() + 49 * HOUR_MS;
    const escape = join(root, "P", "escape");
    symlinkSync(repo, escape, "junction");
    recordScratch(root, { project: "P", unit: "escape", branch: "escape", repoRoot: repo, now: OLD });
    const opts = { root, worktreeRoot, now, liveCwds: [live], holdersOf: (p) => {
      if (p === unknown) throw new Error("probe unavailable");
      return p === held ? [123] : [];
    } };
    const pick = { ...opts, only: (r) => r.unit !== "control", reportTtl: true };
    const res = sweepScratch(pick);
    assert.deepEqual(res.results.filter((r) => r.action === "ttl-eligible").map((r) => r.path), [control]);
    assert.deepEqual(res.results.filter((r) => r.action !== "ttl-eligible"), sweepScratch({ ...pick, reportTtl: false }).results);
    const rows = byUnit(res);
    for (const unit of ["dirty", "existing-worktree", "held", "unknown-holder"]) {
      assert.equal(rows[unit].action, "kept");
      assert.equal(rows[unit].reason, "branch-missing");
    }
    assert.equal(rows.escape.reason, "escape");
    assert.equal(rows.live.reason, "live-cwd");
    assert.equal(rows.pinned.reason, "pinned");
    const eligible = (overrides) => sweepScratch({ ...opts, ...overrides }).results.filter((r) => r.action === "ttl-eligible");
    assert.deepEqual(eligible({ liveCwds: null }), []);
    assert.deepEqual(eligible({ holdersOf: () => null }), []);
  }));

test("TTL reports unregistered units only in marked projects with known-empty registry slots", () =>
  withTmp((tmp) => {
    const root = join(tmp, "scratch");
    const now = ttlFixtureNow();
    const make = (project, unit) => {
      const path = join(root, project, unit);
      mkdirSync(path, { recursive: true });
      setAge(path, 49, now);
      return path;
    };
    const orphan = make("marked", "orphan");
    make("marked", "bad-record");
    make("marked", "linked-record");
    make("unmarked", "stray");
    make("linked-marker", "stray");
    const marker = join(root, "marked", SCRATCH_MANAGED_MARKER);
    writeFileSync(marker, "idea-2040\n");
    symlinkSync(marker, join(root, "linked-marker", SCRATCH_MANAGED_MARKER), "file");
    const registry = join(root, ".registry", "local", "marked");
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, "bad-record.json"), "bad json\n");
    symlinkSync(join(tmp, "missing"), join(registry, "linked-record.json"), "file");
    const opts = { root, now, liveCwds: [], worktreeRoot: join(tmp, "sanct"), holdersOf: () => [], only: () => false, reportTtl: true };
    for (const apply of [false, true]) {
      assert.deepEqual(sweepScratch({ ...opts, apply }).results, [{
        host: "local", project: "marked", unit: "orphan", branch: null, path: orphan,
        action: "ttl-eligible", reason: "unregistered", ageMs: 49 * HOUR_MS, bytes: 0, capped: false,
      }]);
      assert.ok(existsSync(orphan));
    }
  }));

test("list: a 300 GB unit dir (capped walk) shows biggest first with merged state; unregistered dirs of marked projects show too", () =>
  withTmp((tmp) => {
    const repo = join(tmp, "repo");
    const root = join(tmp, "scratch");
    initRepo(repo);
    unitBranch(repo, join(tmp, "wts"), "u-big");
    createLocalScratch({ root, project: "P", unit: "u-big", branch: "u-big", repoRoot: repo, now: OLD });
    createLocalScratch({ root, project: "P", unit: "u-small", branch: "u-small", repoRoot: repo, now: OLD });
    mkdirSync(join(root, "P", "stray"));
    const sizeOf = (d) => (d.endsWith("u-big") ? { bytes: 300 * 1024 ** 3, capped: true } : { bytes: 10, capped: false });
    const rows = listLocalScratch({ root, sizeOf });
    assert.deepEqual(
      rows.map((r) => r.unit),
      ["u-big", "u-small", "stray"],
    );
    assert.equal(rows[0].merged, true);
    assert.equal(rows[1].merged, null);
    assert.equal(rows[1].mergedNote, "branch-missing");
    assert.equal(rows[2].registered, false);
    const text = formatScratchList(rows);
    assert.match(text.split("\n")[0], /^\s*>=300(\.0)? GB\s+local\s+P\/u-big\s+u-big\s+merged\(/);
    assert.match(text, /P\/stray .*unknown\(unregistered\)/);
    assert.equal(formatScratchList([]), "(no managed scratch)\n");
  }));

test("remote sweep: busy / unreachable keep every unit; dry run never accepts a removal; apply drops records of removed units", () =>
  withTmp(async (tmp) => {
    const root = join(tmp, "scratch");
    const mk = (unit) => recordScratch(root, { host: "mediapp", project: "P", unit, branch: unit, repoRoot: tmp, now: OLD });
    const cands = ["a", "b"].map(mk).map((r) => ({ ...r, file: readScratchRecords(root).find((x) => x.unit === r.unit).file }));
    const busy = await sweepRemoteScratch({ candidates: cands, apply: true, runPs: async () => ({ exitCode: 75, stdout: "" }) });
    assert.deepEqual(busy.results.map((r) => r.reason), ["remote-busy", "remote-busy"]);
    const down = await sweepRemoteScratch({ candidates: cands, apply: true, runPs: async () => { throw new Error("ssh"); } });
    assert.deepEqual(down.results.map((r) => r.reason), ["remote-unreachable", "remote-unreachable"]);
    const huge = { host: "mediapp", project: "0A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4Y5z_-a9B8c7D6e5F4g3H2i1J0k9L8m7N6o5P4q3R2s1T0u9V8w7", unit: "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0F9e8D7c6B5a4_-q1W2e3R4t5Y6u7I8o9P0a1S2d3F4g5H6j7K8l9Z0x1C2v3", branch: "huge" };
    let hugeCalls = 0;
    const tooLong = await sweepRemoteScratch({ candidates: [huge], apply: true, runPs: async () => { hugeCalls++; return { exitCode: 0, stdout: "" }; } });
    assert.equal(hugeCalls, 0);
    assert.deepEqual(tooLong.results.map((r) => r.reason), ["remote-script-too-long"]);
    const line = (unit, action, reason = null) => `VS-SCRATCH ${JSON.stringify({ project: "P", unit, action, reason, bytes: 5, capped: false })}`;
    const lie = await sweepRemoteScratch({ candidates: cands, runPs: async () => ({ exitCode: 0, stdout: `${line("a", "removed")}\n${line("b", "would-remove")}` }) });
    assert.equal(lie.apply, false);
    assert.equal(lie.results[0].reason, "unexpected-remote-removal");
    assert.equal(lie.results[1].action, "would-remove");
    let script = "";
    const ok = await sweepRemoteScratch({
      candidates: cands,
      apply: true,
      runPs: async (h, s) => {
        script = s;
        return { exitCode: 0, stdout: `${line("a", "removed")}\r\n${line("b", "kept", "dirty")}\r\ngarbage` };
      },
    });
    assert.match(script, /\$vsApply=\$true/);
    assert.deepEqual(ok.results.map((r) => [r.unit, r.action, r.reason]), [["a", "removed", null], ["b", "kept", "dirty"]]);
    assert.deepEqual(readScratchRecords(root).map((r) => r.unit), ["b"]);
    assert.equal(parseRemoteScratchLines("VS-SCRATCH {bad json\nVS-SCRATCH {\"project\":1}").size, 0);
    assert.match(buildRemoteScratchSweepScript([{ project: "P", unit: "a" }]), /\$vsApply=\$false/);
    const six = Array.from({ length: 6 }, (_, i) => ({ project: "VibeSquad", unit: `bug-unit-with-a-long-name-${i}` }));
    assert.ok(remoteScriptFits(buildRemoteScratchSweepScript(six, { apply: true })), "a full batch fits the Windows command limit");
    // list: exit 75 is reported as busy, not as an empty host
    await assert.rejects(listRemoteScratch({ root, host: "mediapp", runPs: async () => ({ exitCode: 75, stdout: "" }) }), /busy/);
    const rows = await listRemoteScratch({ root, host: "mediapp", merged: false, runPs: async () => ({ exitCode: 0, stdout: `${line("b", "listed")}\n${line("z", "listed")}` }) });
    assert.deepEqual(rows.map((r) => [r.unit, r.registered]), [["b", true], ["z", false]]);
  }));

test("remote phase: apply re-takes the sweep lock (busy keeps all), re-judges on forge, a failed re-judge keeps all", () =>
  withTmp(async (tmp) => {
    const root = join(tmp, "scratch");
    const cand = { host: "mediapp", project: "P", unit: "a", branch: "a" };
    let ran = 0;
    const runPs = async () => {
      ran++;
      return { exitCode: 0, stdout: "" };
    };
    const busy = await sweepRemoteScratchPhase({ candidates: [cand], apply: true, root, acquire: () => null, runPs, liveCwds: [] });
    assert.equal(busy.busy, true);
    assert.equal(busy.results[0].reason, "sweep-busy");
    const rel = Object.assign(() => {}, { beat: () => true });
    const failed = await sweepRemoteScratchPhase({ candidates: [cand], apply: true, root, acquire: () => rel, runPs, liveCwds: [], judge: async () => { throw new Error("worker died"); } });
    assert.equal(failed.results[0].reason, "rejudge-failed");
    // No record for the candidate any more: the forge re-judge drops it, the host is never asked.
    const gone = await sweepRemoteScratchPhase({ candidates: [cand], apply: true, root, acquire: () => rel, runPs, liveCwds: [] });
    assert.deepEqual(gone.results, []);
    assert.equal(ran, 0);
    const local = await sweepRemoteScratchPhase({ candidates: [{ ...cand, host: "local" }], apply: true, root, runPs });
    assert.deepEqual(local.results, []);
  }));

test("vs remote --scratch: unit-keyed wrapper (ps + sh), --unit needs --scratch, prune skips managed project dirs, key from a worktree cwd", () =>
  withTmp((tmp) => {
    const ps = buildPsWrapper("echo hi", { pidFileName: "p.pid", scratch: true, agentId: "rn-1", scratchKey: { project: "VibeSquad", unit: "bug-2040a" } });
    assert.match(ps, /'vs-scratch'\) 'VibeSquad'/);
    assert.match(ps, /\$__vsScratchDir = Join-Path \$__vsScratchProj 'bug-2040a'/);
    assert.ok(ps.includes(SCRATCH_MANAGED_MARKER));
    assert.ok(!ps.includes("'rn-1'"), "the unit key replaces the agent-id dir");
    const legacy = buildPsWrapper("echo hi", { pidFileName: "p.pid", scratch: true, agentId: "rn-1" });
    assert.ok(legacy.includes("'rn-1'") && !legacy.includes(SCRATCH_MANAGED_MARKER), "no key: legacy agent dir unchanged");
    const sh = buildShCommand("dir", { scratch: true, scratchKey: { project: "VibeSquad", unit: "u" } });
    assert.ok(sh.includes("%USERPROFILE%\\vs-scratch\\VibeSquad\\u") && sh.includes(SCRATCH_MANAGED_MARKER));
    assert.throws(() => parseRemoteArgs(["mediapp", "--unit", "u", "--", "echo"]), /need --scratch/);
    assert.throws(() => parseRemoteArgs(["mediapp", "--scratch", "--unit", "..", "--", "echo"]), /refused/);
    const opts = parseRemoteArgs(["mediapp", "--scratch", "--unit", "feat/x", "--project", "VibeSquad", "--", "echo"]);
    assert.deepEqual([opts.scratchUnit, opts.scratchProject], ["feat-x", "VibeSquad"]);
    const prune = buildScratchPrunePsScript({ pidFileName: "p.pid", agentId: "rn-1" });
    assert.ok(prune.includes(`Join-Path $__vsFull '${SCRATCH_MANAGED_MARKER}'`) && /\{ continue \}/.test(prune));
    const wtRoot = join(tmp, "worktrees");
    mkdirSync(join(wtRoot, "VibeSquad", "bug-2040a", "src"), { recursive: true });
    assert.deepEqual(inferScratchKey({ cwd: join(wtRoot, "VibeSquad", "bug-2040a", "src"), worktreeRoot: wtRoot }), { project: "VibeSquad", unit: "bug-2040a" });
    assert.equal(inferScratchKey({ cwd: tmp, worktreeRoot: wtRoot }), null);
    assert.deepEqual(inferScratchKey({ cwd: tmp, unit: "u", mainCheckout: join(tmp, "Proj") }), { project: "Proj", unit: "u" });
    assert.equal(inferScratchKey({ cwd: tmp, unit: "u" }), null, "no project: no key");
  }));

test("vs worktree sweep path: sweepAllRepos runs the scratch hook in the same pass and summarizes it", () =>
  withTmp((tmp) => {
    const repo = join(tmp, "repo");
    const sanct = join(tmp, "sanct");
    const root = join(tmp, "scratch");
    initRepo(repo);
    unitBranch(repo, join(sanct, "repo"), "u-a", { keepWt: true });
    createLocalScratch({ root, project: "repo", unit: "u-a", branch: "u-a", repoRoot: repo, now: OLD });
    const { path: orphan } = createLocalScratch({ root, project: "repo", unit: "orphan", branch: "deleted", repoRoot: repo, now: OLD });
    const output = join(orphan, "output");
    writeFileSync(output, "output");
    const now = Date.now() + 49 * HOUR_MS;
    let seen = null;
    const res = sweepAllRepos({
      root: sanct,
      liveCwds: [],
      freshGraceMs: 0,
      scratchSweep: ({ heartbeat, report }) => {
        seen = { heartbeat, report };
        const gone = new Set(report.repos.flatMap((r) => r.results.filter((x) => x.action === "would-remove").map((x) => x.branch)));
        return sweepScratch({ root, worktreeRoot: sanct, liveCwds: [], now, freshGraceMs: 0, dryRunGoneBranches: gone, holdersOf: () => [] });
      },
    });
    assert.equal(seen.heartbeat, null, "dry run holds no lock");
    assert.equal(byUnit(res.scratch)["u-a"].action, "would-remove");
    assert.equal(byUnit(res.scratch).orphan.action, "ttl-eligible");
    assert.equal(res.summary.scratch.remove, 1);
    assert.equal(res.summary.scratch.bytes, 0);
    assert.equal(res.summary.scratch.ttlEligible, 1);
    assert.equal(res.summary.scratch.ttlBytes, 6);
    const applied = sweepAllRepos({ root: sanct, apply: true, liveCwds: [], freshGraceMs: 0, scratchSweep: ({ heartbeat }) => sweepScratch({ root, apply: true, liveCwds: [], now: NOW, freshGraceMs: 0, heartbeat }) });
    assert.equal(byUnit(applied.scratch)["u-a"].action, "removed", "worktree removed first, then its scratch in the same locked pass");
    assert.equal(existsSync(join(root, "repo", "u-a")), false);
    assert.ok(existsSync(output));
    const boom = sweepAllRepos({ root: sanct, scratchSweep: () => { throw new Error("x"); } });
    assert.equal(boom.scratch.error, "x");
  }));

test("auto-sweep: a merge that moves master sweeps that unit's forge scratch after its worktree, and sends its mediapp scratch to the host", () =>
  withTmp(async (tmp) => {
    const repo = join(tmp, "repo");
    const sanct = join(tmp, "sanct");
    const root = join(tmp, "scratch");
    initRepo(repo);
    const wt = join(sanct, "repo", "u-auto");
    git(["worktree", "add", "-q", "-b", "u-auto", wt], repo);
    commitIn(wt, "a.txt", "a\n");
    const other = join(sanct, "repo", "u-other");
    git(["worktree", "add", "-q", "-b", "u-other", other], repo);
    commitIn(other, "o.txt", "o\n");
    const local = createLocalScratch({ root, project: "repo", unit: "u-auto", branch: "u-auto", repoRoot: repo, now: OLD }).path;
    const untouched = createLocalScratch({ root, project: "repo", unit: "u-other", branch: "u-other", repoRoot: repo, now: OLD }).path;
    const orphan = createLocalScratch({ root, project: "repo", unit: "orphan", branch: "deleted", repoRoot: repo, now: OLD }).path;
    const now = () => Date.now() + 49 * HOUR_MS;
    recordScratch(root, { host: "mediapp", project: "repo", unit: "u-auto", branch: "u-auto", repoRoot: repo, now: OLD });
    const scripts = [];
    const runPs = async (host, script) => {
      scripts.push({ host, script });
      const apply = /\$vsApply=\$true/.test(script);
      return { exitCode: 0, stdout: `VS-SCRATCH ${JSON.stringify({ project: "repo", unit: "u-auto", action: apply ? "removed" : "would-remove", bytes: 7, capped: false })}\n` };
    };
    const agents = [{ id: "w", cwd: tmp, status: "idle" }];
    const dryLogs = [];
    const logs = [];
    const dry = createWorktreeAutoSweep({ root: sanct, gitActivityMs: 0, backlogEveryMs: Infinity, scratchRoot: root, runPs, listAgents: async () => agents, log: (t) => dryLogs.push(t), now });
    const sweep = createWorktreeAutoSweep({ root: sanct, gitActivityMs: 0, backlogEveryMs: Infinity, scratchRoot: root, runPs, apply: true, listAgents: async () => agents, readRoster: () => agents, log: (t) => logs.push(t), now });
    await dry.tick();
    await sweep.tick(); // baselines
    git(["merge", "-q", "--no-ff", "-m", "Merge branch 'u-auto'", "u-auto"], repo);
    const dres = await dry.tick();
    const ds = Object.fromEntries(dres.scratch.map((r) => [`${r.host}/${r.unit}`, r]));
    assert.equal(ds["local/u-auto"].action, "would-remove", "dry run reports the scratch the worktree removal would free");
    assert.equal(ds["mediapp/u-auto"].action, "would-remove");
    assert.equal(ds["local/orphan"], undefined);
    assert.ok(!dryLogs.some((t) => t.includes("ttl-eligible")));
    assert.ok(existsSync(local));
    assert.ok(dryLogs.some((t) => /^scratch-autosweep would-remove host=local unit=repo\/u-auto /.test(t)), dryLogs.join("\n"));
    assert.ok(scripts.every((s) => /\$vsApply=\$false/.test(s.script)));
    const res = await sweep.tick();
    const s = Object.fromEntries(res.scratch.map((r) => [`${r.host}/${r.unit}`, r]));
    assert.equal(res.results.find((r) => r.branch === "u-auto").action, "removed");
    assert.equal(s["local/u-auto"].action, "removed");
    assert.equal(existsSync(local), false);
    assert.equal(s["mediapp/u-auto"].action, "removed");
    assert.ok(scripts.some((x) => x.host === "mediapp" && /\$vsApply=\$true/.test(x.script)));
    assert.ok(existsSync(untouched), "an unmerged unit's scratch is not a candidate");
    assert.equal(s["local/orphan"], undefined);
    assert.ok(existsSync(orphan));
    assert.equal(s["local/u-other"], undefined);
    assert.ok(!readScratchRecords(root).some((r) => r.unit === "u-auto"));
    assert.ok(logs.some((t) => /^scratch-autosweep removed host=mediapp unit=repo\/u-auto branch=u-auto bytes=7$/.test(t)), logs.join("\n"));
  }));

test("auto-sweep forceScratch (disk alarm): a steady branch skips scratch normally, an alarm tick inspects it and keeps .vs-keep", () =>
  withTmp(async (tmp) => {
    const repo = join(tmp, "repo");
    const sanct = join(tmp, "sanct");
    const root = join(tmp, "scratch");
    initRepo(repo);
    const done = unitBranch(repo, join(sanct, "repo"), "done", { merge: true, keepWt: false });
    const pinned = unitBranch(repo, join(sanct, "repo"), "pinned", { merge: true, keepWt: false });
    const mk = (unit) => createLocalScratch({ root, project: "repo", unit, branch: unit, repoRoot: repo, now: OLD }).path;
    const dir = mk("done");
    const pinDir = mk("pinned");
    writeFileSync(join(pinDir, SCRATCH_KEEP_MARKER), "");
    const agents = [{ id: "w", cwd: tmp, status: "idle" }];
    const sweep = createWorktreeAutoSweep({ root: sanct, gitActivityMs: 0, backlogEveryMs: Infinity, scratchRoot: root, listAgents: async () => agents, readRoster: () => agents, log: () => {}, now: () => Date.now() + 49 * HOUR_MS });
    await sweep.tick(); // baseline: no tip moves afterwards
    const steady = await sweep.tick();
    assert.equal(steady.scratch, undefined, "no tip moved, nothing queued: scratch is not inspected");
    const forced = await sweep.tick({ forceScratch: true });
    const byUnit = Object.fromEntries((forced.scratch ?? []).map((r) => [r.unit, r]));
    assert.equal(byUnit.done?.action, "would-remove", JSON.stringify(forced.scratch));
    assert.equal(byUnit.pinned?.action, "kept");
    assert.ok(existsSync(dir) && existsSync(pinDir), "report mode removes nothing");
    void done; void pinned;
  }));

test("auto-sweep scheduler: an alarm trigger never overlaps a running tick and runs once after it", () =>
  withTmp(async (tmp) => {
    let active = 0, maxActive = 0, calls = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const runner = { listAgents: async () => { calls++; active++; maxActive = Math.max(maxActive, active); await gate; active--; return []; } };
    const sanct = join(tmp, "sanct");
    const repo = join(tmp, "repo");
    initRepo(repo);
    unitBranch(repo, join(sanct, "repo"), "u", { merge: false, keepWt: true });
    const ws = startWorktreeAutoSweep({ runner, tickMs: 3_600_000, root: sanct, scratchRoot: join(tmp, "scratch"), runHeavy: async (name) => (name === "repos" ? [] : { results: [] }), log: () => {} });
    try {
      // Hold the first (scheduled) tick open: forceScratch forces it past the early return into listAgents().
      ws.trigger({ forceScratch: true }); // coalesces behind the start-up tick, then runs and blocks on the gate
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(calls, 1, "one forced tick in flight");
      ws.trigger({ forceScratch: true });
      ws.trigger({ forceScratch: true });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calls, 1, "triggers during a live tick are queued, not overlapped");
      release();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(calls, 2, "the queued trigger ran once after the first finished");
      assert.equal(maxActive, 1, "ticks never overlapped");
    } finally {
      ws.stop();
    }
  }));

test("idea-3137: a queued forced sweep does not start after stop()", () =>
  withTmp(async (tmp) => {
    let calls = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const runner = { listAgents: async () => { calls++; await gate; return []; } };
    const sanct = join(tmp, "sanct");
    const ws = startWorktreeAutoSweep({ runner, tickMs: 3_600_000, root: sanct, scratchRoot: join(tmp, "scratch"), runHeavy: async (name) => (name === "repos" ? [] : { results: [] }), log: () => {} });
    ws.trigger({ forceScratch: true });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(calls, 1);
    const q = ws.trigger({ forceScratch: true });
    assert.equal(q.queued, true);
    ws.stop();
    assert.deepEqual(await q.result, { skipped: "stopped" });
    release();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls, 1, "queued forced sweep must not run after stop()");
  }));

test("auto-sweep retries merged scratch without a ref move and drops removed, gone, pinned and dry-run results", () =>
  withTmp(async (tmp) => {
    const repo = join(tmp, "repo");
    const sanct = join(tmp, "sanct");
    const root = join(tmp, "scratch");
    initRepo(repo);
    const units = ["retry", "pin", "gone"];
    const wts = {};
    const dirs = {};
    for (const unit of units) {
      wts[unit] = unitBranch(repo, join(sanct, "repo"), unit, { merge: false, keepWt: true });
      writeFileSync(join(wts[unit], "README.md"), "dirty\n");
      dirs[unit] = createLocalScratch({ root, project: "repo", unit, branch: unit, repoRoot: repo, now: OLD }).path;
    }
    recordScratch(root, { host: "mediapp", project: "repo", unit: "retry", branch: "retry", repoRoot: repo, now: OLD });
    const runs = [];
    const runPs = async (host, script) => {
      const action = /\$vsApply=\$true/.test(script) ? "removed" : "would-remove";
      runs.push({ host, action });
      return { exitCode: 0, stdout: `VS-SCRATCH ${JSON.stringify({ project: "repo", unit: "retry", action })}\n` };
    };
    const idle = { id: "w", cwd: tmp, status: "idle" };
    let agents = [idle];
    const opts = { root: sanct, gitActivityMs: 0, backlogEveryMs: Infinity, scratchRoot: root, runPs, listAgents: async () => agents, readRoster: () => agents, log: () => {}, now: () => NOW };
    const sweep = createWorktreeAutoSweep({ ...opts, apply: true });
    const dry = createWorktreeAutoSweep(opts);
    await sweep.tick();
    await dry.tick();
    for (const unit of units) git(["merge", "-q", "--no-ff", "-m", `Merge branch '${unit}'`, unit], repo);
    const first = await sweep.tick();
    assert.equal(first.scratch.length, 4);
    assert.ok(first.scratch.every((r) => r.reason === "worktree-present"));
    assert.ok((await dry.tick()).scratch.every((r) => r.reason === "worktree-present"));
    assert.deepEqual(runs, []);

    git(["worktree", "remove", "--force", wts.retry], repo);
    writeFileSync(join(dirs.pin, SCRATCH_KEEP_MARKER), "");
    rmSync(dirs.gone, { recursive: true });
    agents = [];
    assert.equal((await sweep.tick()).skipped, "agents-unreadable");
    agents = [idle];
    const preview = await dry.tick();
    assert.equal(preview.apply, false);
    assert.equal(preview.scratch.find((r) => r.host === "local" && r.unit === "retry").action, "would-remove");
    assert.ok(existsSync(dirs.retry));
    assert.equal((await dry.tick()).scratch, undefined);

    const retry = await sweep.tick();
    assert.equal(retry.results.length, 0);
    assert.deepEqual(Object.fromEntries(retry.scratch.map((r) => [`${r.host}/${r.unit}`, r.reason ?? r.action])), {
      "local/retry": "removed", "local/pin": "pinned", "local/gone": "gone", "mediapp/retry": "removed",
    });
    assert.deepEqual(runs, [{ host: "mediapp", action: "would-remove" }, { host: "mediapp", action: "removed" }]);
    assert.ok(!existsSync(dirs.retry) && existsSync(dirs.pin) && existsSync(wts.pin));
    assert.equal((await sweep.tick()).scratch, undefined);
  }));

test("auto-sweep leaves dirty merged scratch for manual cleanup without retrying it", () =>
  withTmp(async (tmp) => {
    const repo = join(tmp, "repo");
    const sanct = join(tmp, "sanct");
    const root = join(tmp, "scratch");
    initRepo(repo);
    unitBranch(repo, join(sanct, "repo"), "dirty", { merge: false, keepWt: true });
    const { path } = createLocalScratch({ root, project: "repo", unit: "dirty", branch: "dirty", repoRoot: repo, now: OLD });
    const clone = join(path, "clone");
    initRepo(clone);
    writeFileSync(join(clone, "README.md"), "dirty\n");
    const badAge = createLocalScratch({ root, project: "repo", unit: "bad-age", branch: "dirty", repoRoot: repo, now: OLD });
    const recordFile = join(root, ".registry", "local", "repo", "bad-age.json");
    writeFileSync(recordFile, JSON.stringify({ ...JSON.parse(readFileSync(recordFile, "utf8")), createdAt: "invalid" }));

    let rosterReads = 0;
    const sweep = createWorktreeAutoSweep({
      root: sanct, gitActivityMs: 0, backlogEveryMs: Infinity, scratchRoot: root, apply: true, log: () => {}, now: () => NOW,
      listAgents: async () => { rosterReads++; return [{ id: "w", cwd: tmp, status: "idle" }]; },
      readRoster: () => [{ id: "w", cwd: tmp, status: "idle" }], // idea-2797: the worktree removal re-reads the roster
    });
    await sweep.tick();
    git(["merge", "-q", "--no-ff", "-m", "Merge branch 'dirty'", "dirty"], repo);
    const merged = await sweep.tick();
    assert.deepEqual(Object.fromEntries(merged.scratch.map(({ unit, action, reason }) => [unit, [action, reason]])), {
      dirty: ["kept", "dirty"], "bad-age": ["kept", "record-unreadable"],
    });
    assert.ok(existsSync(clone));
    assert.ok(existsSync(badAge.path));
    assert.equal((await sweep.tick()).scratch, undefined);
    assert.equal((await sweep.tick()).scratch, undefined);
    assert.equal(rosterReads, 1);
  }));

test("merge tick prunes generated renders without a scratch registry and preserves the manifest", () =>
  withTmp(async (tmp) => {
    const repo = join(tmp, "repo");
    const sanct = join(tmp, "sanct");
    const scratchRoot = join(tmp, "absent-scratch");
    initRepo(repo);
    unitBranch(repo, join(sanct, "repo"), "art-close", { merge: false });
    unitBranch(repo, join(sanct, "repo"), "art-open", { merge: false, keepWt: true });
    assert.equal(generatedRoot(), join(process.env.VIBESQUAD_HOME, "generated"));
    const make = (lane, unit) => {
      const dir = generatedUnitDir("repo", lane, unit);
      for (const round of ["r1", "r2", "r3"]) mkdirSync(join(dir, round), { recursive: true });
      for (const file of ["r1/draft.png", "r2/canon.png", "r2/pin.png", "r2/legacy.png", "r2/draft.png", "r3/unlisted.png", "gallery.png"]) {
        writeFileSync(join(dir, file), file);
      }
      const manifest = {
        unit, lane, kind: "cast", entries: [
          { file: "r1/draft.png", prompt: "Étude" },
          { file: "r2/canon.png", promotedTo: "art/canon.png" },
          { file: "r2/pin.png", pinned: true },
          { file: "r2/legacy.png", canonPath: "art/legacy.png" },
          { file: "r2/draft.png", pinned: false },
        ],
      };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
      return { dir, manifest };
    };
    const closed = make("art", "art-close");
    const open = make("art", "art-open");
    const pinned = make("pinned-lane", "art-close");
    const live = make("live-lane", "art-close");
    const malformed = make("malformed-lane", "art-close");
    const missing = make("missing-lane", "art-close");
    writeFileSync(join(pinned.dir, SCRATCH_KEEP_MARKER), "");
    writeFileSync(join(malformed.dir, "manifest.json"), "{");
    rmSync(join(missing.dir, "manifest.json"));
    const snapshot = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((ent) => {
        const file = join(ent.parentPath, ent.name);
        return [file, ent.isFile() ? readFileSync(file, "utf8") : null];
      }).sort();
    const untouched = [open, pinned, live, malformed].map(({ dir }) => [dir, snapshot(dir)]);
    const before = snapshot(closed.dir);
    const agents = [{ id: "w", cwd: live.dir, status: "running" }];
    const opts = { root: sanct, gitActivityMs: 0, backlogEveryMs: Infinity, scratchRoot, listAgents: async () => agents, readRoster: () => agents, log: () => {}, now: () => NOW };
    const dry = createWorktreeAutoSweep(opts);
    const sweep = createWorktreeAutoSweep({ ...opts, apply: true });
    await dry.tick();
    await sweep.tick();
    git(["merge", "-q", "--no-ff", "-m", "Merge branch 'art-close'", "art-close"], repo);
    const report = await dry.tick();
    assert.equal(report.scratch.find((r) => r.lane === "art").action, "would-prune");
    assert.deepEqual(snapshot(closed.dir), before, "dry run leaves contents intact");

    const result = await sweep.tick();
    const rows = Object.fromEntries(result.scratch.map((row) => [row.lane, row]));
    assert.equal(rows.art.action, "pruned");
    assert.equal(rows.art.files, 4);
    assert.equal(rows["pinned-lane"].reason, "pinned");
    assert.equal(rows["live-lane"].reason, "live-cwd");
    assert.equal(rows["malformed-lane"].reason, "manifest-unreadable");
    assert.equal(rows["missing-lane"].action, "pruned");
    assert.equal(existsSync(scratchRoot), false);
    assert.deepEqual(readdirSync(join(closed.dir, "r2")).sort(), ["canon.png", "legacy.png", "pin.png"]);
    assert.deepEqual(readdirSync(closed.dir).sort(), ["manifest.json", "r2"]);
    assert.deepEqual(readdirSync(missing.dir), []);
    const manifest = JSON.parse(readFileSync(join(closed.dir, "manifest.json"), "utf8"));
    closed.manifest.entries[0].pruned = true;
    closed.manifest.entries[4].pruned = true;
    assert.deepEqual(manifest, closed.manifest);
    for (const [dir, contents] of untouched) assert.deepEqual(snapshot(dir), contents);
  }));

test("generated sweep prunes through a symlinked home ancestor using the recorded branch", () =>
  withTmp((tmp) => {
    const repo = join(tmp, "repo");
    const root = join(tmp, "scratch");
    const worktreeRoot = join(tmp, "worktrees");
    const project = "Team Repo";
    const unit = "art-unit";
    const branch = "art-merged";
    initRepo(repo);
    unitBranch(repo, worktreeRoot, branch);
    createLocalScratch({ root, project, unit, branch, repoRoot: repo, now: OLD });
    const actual = join(tmp, "actual");
    const linked = join(tmp, "linked");
    mkdirSync(actual);
    symlinkSync(actual, linked, "junction");
    const prevHome = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = join(linked, "home");
    try {
      const dir = generatedUnitDir(project, "art", unit);
      const round = join(dir, "r1");
      mkdirSync(round, { recursive: true });
      writeFileSync(join(round, "draft.png"), "draft");

      const result = sweepScratch({
        root, worktreeRoot, generatedRepos: [{ project, repoRoot: repo }],
        liveCwds: [], holdersOf: () => [], apply: true, now: NOW,
      }).results.find((row) => row.lane === "art");
      assert.equal(result?.branch, branch);
      assert.equal(result.action, "pruned");
      assert.equal(result.files, 1);
      assert.equal(existsSync(round), false);
    } finally {
      process.env.VIBESQUAD_HOME = prevHome;
    }
  }));

test("generated sweep keeps a merged unit with an open handle or a linked round", () =>
  withTmp((tmp) => {
    const repo = join(tmp, "handles-repo");
    initRepo(repo);
    unitBranch(repo, join(tmp, "worktrees"), "art-handle");
    const project = "handles-repo";
    const dir = generatedUnitDir(project, "art", "art-handle");
    const external = join(tmp, "outside");
    mkdirSync(dir, { recursive: true });
    mkdirSync(external);
    writeFileSync(join(external, "draft.png"), "outside");
    writeFileSync(join(dir, "gallery.png"), "gallery");
    symlinkSync(external, join(dir, "r1"), "junction");
    const opts = { root: join(tmp, "scratch"), worktreeRoot: join(tmp, "worktrees"), generatedRepos: [{ project, repoRoot: repo }], liveCwds: [], apply: true };
    assert.equal(sweepScratch({ ...opts, holdersOf: () => [123] }).results[0].reason, "open-handle");
    assert.equal(readFileSync(join(dir, "gallery.png"), "utf8"), "gallery");
    assert.equal(sweepScratch({ ...opts, holdersOf: () => [] }).results[0].action, "pruned");
    assert.equal(readFileSync(join(external, "draft.png"), "utf8"), "outside");
  }));

test("cli: vs scratch create (unit + branch from the worktree cwd) | list | root, and vs worktree sweep reports scratch (dry run)", () =>
  withTmp((tmp) => {
    const vs = resolve(import.meta.dirname, "..", "cli", "vs.mjs");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const wt = join(tmp, "sanct", "repo", "u1");
    git(["worktree", "add", "-q", "-b", "u1", wt], repo);
    commitIn(wt, "a.txt", "a\n");
    git(["merge", "-q", "--no-ff", "-m", "Merge branch 'u1'", "u1"], repo);
    const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(tmp, "sanct"), VIBESQUAD_SCRATCH_DIR: join(tmp, "scratch") };
    const run = (args, cwd) => execFileSync(process.execPath, [vs, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    assert.match(run(["--help"], tmp), /\.vs-keep.*each lane owns cleanup/);
    assert.equal(run(["scratch", "root"], tmp).trim(), join(tmp, "scratch"));
    const made = JSON.parse(run(["scratch", "create", "--json"], wt));
    assert.deepEqual([made.project, made.unit, made.branch, made.path], ["repo", "u1", "u1", join(tmp, "scratch", "repo", "u1")]);
    assert.equal(run(["scratch", "create", "u2", "--project", "repo", "--branch", "feat/u2"], tmp).trim(), join(tmp, "scratch", "repo", "u2"));
    const review = JSON.parse(run(["scratch", "create", "short-ux-r4", "--json"], wt));
    assert.equal(review.branch, "u1");
    assert.equal(JSON.parse(run(["scratch", "create", "short-ux-r4", "--json"], wt)).branch, "u1");
    const rf = join(tmp, "scratch", ".registry", "local", "repo", "u1.json");
    writeFileSync(rf, JSON.stringify({ ...JSON.parse(readFileSync(rf, "utf8")), createdAt: new Date(OLD).toISOString() }));
    assert.match(run(["scratch", "list"], tmp), /repo\/u1 +u1 +merged\(/);
    const out = JSON.parse(run(["worktree", "sweep", "--quiet"], tmp));
    const s = Object.fromEntries(out.scratch.results.map((r) => [r.unit, r]));
    assert.equal(out.apply, false);
    assert.equal(s.u1.action, "would-remove", JSON.stringify(out.scratch));
    assert.equal(s.u2.reason, "fresh");
    const summary = JSON.parse(run(["worktree", "sweep", "--summary", "--quiet"], tmp)).summary.scratch;
    assert.equal(summary.ttlEligible, 0);
    assert.equal(summary.ttlBytes, 0);
    assert.ok(existsSync(join(tmp, "scratch", "repo", "u1")) && existsSync(wt), "dry run removes nothing");
  }));

test("idea-2791: review copies report only after 48h and confirmed source merge or deletion", () =>
  withTmp((tmp) => {
    const repo = join(tmp, "repo");
    const root = join(tmp, "scratch");
    const worktreeRoot = join(tmp, "wts");
    initRepo(repo);
    unitBranch(repo, worktreeRoot, "landed");
    unitBranch(repo, worktreeRoot, "open", { merge: false });
    unitBranch(repo, worktreeRoot, "deleted", { merge: false });
    git(["branch", "-D", "deleted"], repo);
    const make = (unit, branch = unit) =>
      createLocalScratch({ root, project: "P", unit, branch, repoRoot: repo, now: OLD }).path;
    const old = make("landed-ux5-review");
    const clone = make("landed-ux-r2");
    git(["clone", "-q", repo, clone], tmp);
    git(["branch", "landed-ux-r2", "landed"], repo);
    make("explicit-deleted-review", "deleted");
    createLocalScratch({ root, project: "P", unit: "short-ux-r4", branch: "short-ux-r4", repoRoot: repo, agentId: "reviewer", now: OLD });
    make("open-ux-r6");
    make("explicit-review", "landed");
    make("explicit-open-review", "open");
    const pinned = make("landed-review");
    writeFileSync(join(pinned, SCRATCH_KEEP_MARKER), "");
    unitBranch(repo, worktreeRoot, "landed-ux-r3");
    make("landed-ux-r3");
    const opts = { root, worktreeRoot, now: ttlFixtureNow(), liveCwds: [], holdersOf: () => [] };
    const check = (extra = {}) => byUnit(sweepScratch({ ...opts, ...extra }));
    const rows = check({ creatorCwds: new Map([["reviewer", join(worktreeRoot, "P", "open", "subdir")]]) });
    assert.equal(rows["short-ux-r4"].source, "open");
    assert.equal(rows["short-ux-r4"].reason, "review-source-unmerged");
    assert.equal(rows["landed-ux5-review"].action, "ttl-eligible");
    assert.equal(rows["landed-ux-r2"].action, "ttl-eligible");
    assert.equal(rows["landed-ux-r2"].reason, "review-source-merged");
    assert.equal(rows["explicit-deleted-review"].reason, "review-source-missing");
    assert.equal(rows["explicit-deleted-review"].action, "ttl-eligible");
    assert.equal(rows["explicit-review"].action, "ttl-eligible");
    assert.equal(rows["explicit-open-review"].action, "kept");
    assert.equal(rows["open-ux-r6"].reason, "review-source-unmerged");
    assert.equal(rows["landed-review"].reason, "pinned");
    assert.equal(rows["landed-ux-r3"].reason, "review-branch-held");
    assert.equal(check({ now: Date.now() + 47 * HOUR_MS })["landed-ux-r2"].action, "kept");
    assert.equal(check({ liveCwds: [old] })["landed-ux5-review"].reason, "live-cwd");
    assert.equal(check({ reportTtl: false })["explicit-review"].action, "kept");
    assert.equal(check({ holdersOf: () => [123] })["landed-ux-r2"].action, "kept");
    assert.match(formatScratchList(listLocalScratch({ root })), /review source landed, 48h report only/);
    const fail = (args, cwd) => {
      if (args[0] === "show-ref" && args.at(-1).endsWith("/deleted")) throw new Error("broken git");
      return git(args, cwd);
    };
    assert.equal(check({ git: fail })["explicit-deleted-review"].action, "kept");
    writeFileSync(join(clone, "README.md"), "edit");
    assert.equal(check()["landed-ux-r2"].reason, "dirty");
    git(["config", "user.email", "t@example.invalid"], clone);
    git(["config", "user.name", "t"], clone);
    commitIn(clone, "README.md", "saved");
    assert.equal(check()["landed-ux-r2"].reason, "unpushed");
    git(["update-ref", "refs/remotes/origin/saved", "HEAD"], clone);
    assert.equal(check()["landed-ux-r2"].reason, "own-commit");
    assert.ok(existsSync(clone));
  }));

test("idea-2791: legacy review sources require an existing creator or suffix-derived branch", () =>
  withTmp((tmp) => {
    const repo = join(tmp, "repo");
    const root = join(tmp, "scratch");
    const worktreeRoot = join(tmp, "wts");
    initRepo(repo);
    unitBranch(repo, worktreeRoot, "landed");
    git(["update-ref", "refs/remotes/origin/remote", "landed"], repo);
    const creatorCwds = new Map([
      ["reviewer", join(worktreeRoot, "P", "unrelated-folder", "src")],
      ["other", join(worktreeRoot, "P", "invalid ref")],
    ]);
    const units = ["landed-review", "landed-ux-review", "landed-ux5-review", "remote-ux-r4"];
    for (const unit of [...units, "missing-review"]) {
      const agentId = unit === "landed-ux-review" ? "other" : "reviewer";
      createLocalScratch({ root, project: "P", unit, branch: unit, repoRoot: repo, agentId, now: OLD });
    }
    const opts = { root, worktreeRoot, creatorCwds };
    const rows = byUnit(sweepScratch({ ...opts, now: ttlFixtureNow(), liveCwds: [], holdersOf: () => [] }));
    const listed = Object.fromEntries(listLocalScratch(opts).map((r) => [r.unit, r]));
    for (const unit of units) {
      assert.equal(rows[unit].source, unit.split("-")[0]);
      assert.equal(rows[unit].reason, "review-source-merged");
      assert.equal(rows[unit].action, "ttl-eligible");
      assert.equal(listed[unit].source, rows[unit].source);
    }
    assert.equal(rows["missing-review"].action, "kept");
    assert.equal(rows["missing-review"].reason, "review-source-unknown");
    assert.equal(listed["missing-review"].mergedNote, "review-source-unknown");
  }));

test("idea-2758: skipping reportTtl preserves the exact deletion/keep candidate list", () =>
  withTmp((tmp) => {
    const setupCase = (name) => {
      const base = join(tmp, name);
      const repo = join(base, "repo");
      const root = join(base, "scratch");
      const worktreeRoot = join(base, "wts");
      const now = ttlFixtureNow();
      mkdirSync(worktreeRoot, { recursive: true });
      initRepo(repo);
      // Merged, own commit, worktree gone -> eligible for removal
      unitBranch(repo, worktreeRoot, "merged-gone", { merge: true, keepWt: false });
      createLocalScratch({ root, project: "P", unit: "merged-gone", branch: "merged-gone", repoRoot: repo, now: OLD });
      // Merged, worktree present -> kept
      unitBranch(repo, worktreeRoot, "merged-wt", { merge: true, keepWt: true });
      createLocalScratch({ root, project: "P", unit: "merged-wt", branch: "merged-wt", repoRoot: repo, now: OLD });
      // Unmerged -> kept
      unitBranch(repo, worktreeRoot, "open", { merge: false, keepWt: false });
      createLocalScratch({ root, project: "P", unit: "open", branch: "open", repoRoot: repo, now: OLD });
      // Pinned -> kept
      unitBranch(repo, worktreeRoot, "pinned", { merge: true, keepWt: false });
      const pinDir = createLocalScratch({ root, project: "P", unit: "pinned", branch: "pinned", repoRoot: repo, now: OLD }).path;
      writeFileSync(join(pinDir, SCRATCH_KEEP_MARKER), "");
      // Gone (dir removed by hand, record remains)
      unitBranch(repo, worktreeRoot, "gone-dir", { merge: true, keepWt: false });
      const goneDir = createLocalScratch({ root, project: "P", unit: "gone-dir", branch: "gone-dir", repoRoot: repo, now: OLD }).path;
      rmSync(goneDir, { recursive: true, force: true });
      // Remote record (pending remote check)
      unitBranch(repo, worktreeRoot, "rem-merged", { merge: true, keepWt: false });
      recordScratch(root, { host: "mediapp", project: "P", unit: "rem-merged", branch: "rem-merged", repoRoot: repo, now: OLD });
      // TTL-eligible registered unit (branch-missing, >48h old)
      const ttlOld = createLocalScratch({ root, project: "P", unit: "ttl-old", branch: "deleted-branch", repoRoot: repo, now: OLD }).path;
      const ttlFile = join(ttlOld, "out.txt");
      writeFileSync(ttlFile, "output");
      setAge(ttlFile, 49, now);
      setAge(ttlOld, 49, now);
      // TTL-eligible unregistered dir in marked project (>48h old)
      const unreg = join(root, "P", "unreg-old");
      mkdirSync(unreg, { recursive: true });
      const unregFile = join(unreg, "out.txt");
      writeFileSync(unregFile, "stray");
      setAge(unregFile, 49, now);
      setAge(unreg, 49, now);
      // Review scratch (>48h old, source merged)
      const revDir = createLocalScratch({ root, project: "P", unit: "merged-gone-review", branch: "merged-gone", repoRoot: repo, now: OLD }).path;
      setAge(revDir, 49, now);
      return { base, repo, root, worktreeRoot, now, ttlOld, unreg };
    };

    const normalize = (res, base) => ({
      trashPurged: res.trashPurged,
      remote: res.remote.map((x) => `${x.host}/${x.project}/${x.unit}`).sort(),
      candidates: res.results
        .filter((r) => ["would-remove", "removed", "trashed", "gone", "remote-check", "pruned", "would-prune"].includes(r.action))
        .map((r) => [r.host, r.project, r.unit, r.action, r.reason ?? null, r.merged ?? null, r.mergedBy ?? null])
        .sort(),
      keptNonTtl: res.results
        .filter((r) => r.action === "kept" && r.unit !== "ttl-old" && r.unit !== "merged-gone-review")
        .map((r) => [r.host, r.project, r.unit, r.action, r.reason ?? null])
        .sort(),
      dirExists: (rel) => existsSync(join(base, rel)),
    });

    for (const apply of [false, true]) {
      const a = setupCase(`with-ttl-${apply}`);
      const b = setupCase(`no-ttl-${apply}`);
      const resWith = sweepScratch({ root: a.root, worktreeRoot: a.worktreeRoot, apply, liveCwds: [], holdersOf: () => [], now: a.now, reportTtl: true });
      const resWithout = sweepScratch({ root: b.root, worktreeRoot: b.worktreeRoot, apply, liveCwds: [], holdersOf: () => [], now: b.now, reportTtl: false });

      assert.deepEqual(normalize(resWithout, b.base).candidates, normalize(resWith, a.base).candidates, `apply=${apply} deletion candidates match`);
      assert.deepEqual(normalize(resWithout, b.base).keptNonTtl, normalize(resWith, a.base).keptNonTtl, `apply=${apply} non-TTL kept entries match`);
      assert.deepEqual(normalize(resWithout, b.base).remote, normalize(resWith, a.base).remote, `apply=${apply} remote candidates match`);
      assert.equal(resWithout.trashPurged, resWith.trashPurged, `apply=${apply} trashPurged matches`);
      assert.ok(resWith.results.some((r) => r.action === "ttl-eligible"), `apply=${apply} fixture actually had TTL entries`);
      assert.equal(resWithout.results.some((r) => r.action === "ttl-eligible"), false, `apply=${apply} reportTtl:false skips TTL entries`);
      assert.equal(existsSync(join(a.root, "P", "merged-gone")), !apply);
      assert.equal(existsSync(join(b.root, "P", "merged-gone")), !apply);
      assert.ok(existsSync(a.ttlOld) && existsSync(b.ttlOld));
      assert.ok(existsSync(a.unreg) && existsSync(b.unreg));
    }
  }));

test("idea-2758: CLI vs worktree sweep --apply skips the read-only TTL inventory while dry run still reports it", () =>
  withTmp((tmp) => {
    const vs = resolve(import.meta.dirname, "..", "cli", "vs.mjs");
    const repo = join(tmp, "repo");
    const sanct = join(tmp, "sanct");
    const root = join(tmp, "scratch");
    const home = join(tmp, "home");
    const agentsDir = join(home, "runner", "agents");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(sanct, { recursive: true });
    initRepo(repo);

    // One merged unit whose worktree is already gone (apply removes this)
    unitBranch(repo, join(sanct, "repo"), "merged-gone", { merge: true, keepWt: false });
    const mergedDir = createLocalScratch({ root, project: "repo", unit: "merged-gone", branch: "merged-gone", repoRoot: repo, now: OLD }).path;

    // One >48h branch-missing registered unit (TTL-eligible in dry run only).
    // Shift Date.now() in the child process by +72h because POSIX cannot backdate ctimeMs.
    const ttlShiftMs = 72 * HOUR_MS;
    const ttlNow = ttlFixtureNow();
    const ttlOld = createLocalScratch({ root, project: "repo", unit: "ttl-old", branch: "missing-branch", repoRoot: repo, now: OLD }).path;
    const ttlFile = join(ttlOld, "out.txt");
    writeFileSync(ttlFile, "output");
    setAge(ttlFile, 49, ttlNow);
    setAge(ttlOld, 49, ttlNow);

    // One >48h unregistered dir in marked project (TTL-eligible in dry run only)
    const unreg = join(root, "repo", "unreg-old");
    mkdirSync(unreg, { recursive: true });
    setAge(unreg, 49, ttlNow);

    const clockPreload = join(tmp, "shift-clock.mjs");
    writeFileSync(clockPreload, `const realNow = Date.now.bind(Date);\nDate.now = () => realNow() + ${ttlShiftMs};\n`);

    // Valid runner roster with one live agent elsewhere so --apply passes the live-cwd guard
    const elsewhere = join(tmp, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const ts = Date.now();
    writeFileSync(
      join(agentsDir, "rn-sweep-test-1.jsonl"),
      [
        { seq: 0, ts, type: "created", provider: "claude", model: null, cwd: elsewhere, meta: { role: "worker", labels: { role: "worker", lane: "solid" } } },
        { seq: 1, ts, type: "status", status: "running" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: sanct, VIBESQUAD_SCRATCH_DIR: root, VIBESQUAD_HOME: home };
    for (const k of ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN", "VIBESQUAD_AGENT_ID", "VIBESQUAD_AGENT_TOKEN"]) delete env[k];
    const run = (args) => spawnSync(process.execPath, ["--import", clockPreload, vs, "worktree", "sweep", "--quiet", ...args], { cwd: tmp, env, encoding: "utf8", timeout: 120_000 });

    const dry = run([]);
    assert.equal(dry.status, 0, dry.stderr);
    const dryJson = JSON.parse(dry.stdout);
    const dryUnits = Object.fromEntries(dryJson.scratch.results.map((r) => [r.unit, r]));
    assert.equal(dryUnits["merged-gone"].action, "would-remove");
    assert.equal(dryUnits["ttl-old"].action, "ttl-eligible");
    assert.equal(dryUnits["unreg-old"].action, "ttl-eligible");
    assert.equal(dryJson.summary.scratch.ttlEligible, 2);

    const applied = run(["--apply"]);
    assert.equal(applied.status, 0, applied.stderr);
    const appliedJson = JSON.parse(applied.stdout);
    const appliedUnits = Object.fromEntries(appliedJson.scratch.results.map((r) => [r.unit, r]));
    assert.equal(appliedUnits["merged-gone"].action, "removed");
    assert.equal(existsSync(mergedDir), false);
    assert.equal(appliedJson.scratch.results.some((r) => r.action === "ttl-eligible"), false, JSON.stringify(appliedJson.scratch.results));
    assert.equal(appliedUnits["ttl-old"].action, "kept");
    assert.equal(appliedUnits["ttl-old"].reason, "branch-missing");
    assert.equal(appliedUnits["unreg-old"], undefined, "unregistered TTL dir is not inventoried under the sweep lock");
    assert.equal(appliedJson.summary.scratch.ttlEligible, undefined, "an apply skips the TTL inventory: no misleading 0");
    assert.equal(appliedJson.summary.scratch.ttlBytes, undefined);
    assert.ok(existsSync(ttlOld) && existsSync(unreg));
  }));
