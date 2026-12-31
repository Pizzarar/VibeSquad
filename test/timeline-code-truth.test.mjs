import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { captureBootBuildStamp, getBootBuildStamp, gitCommonDirOf, resetBootBuildStamp } from "../server/stale-runtime.mjs";
import {
  applyCodeTruthToHistory,
  codeTruthUnitKey,
  createCodeTruthCache,
  getTimelineCodeTruth,
  resolveRunningScope,
  scanTimelineCodeTruth,
} from "../server/timeline-code-truth.mjs";
import * as scheduler from "../server/studio-scheduler.mjs";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";

function gitSync(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeGitSpier(calls) {
  return (repoDir, args, input) => new Promise((res, rej) => {
    calls.push(args[0]);
    const child = execFile("git", args, { cwd: repoDir, timeout: 15_000, maxBuffer: 64 << 20, windowsHide: true }, (err, out) =>
      err ? rej(err) : res(String(out)),
    );
    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

function buildTestRepo() {
  const root = mkdtempSync(join(tmpdir(), "vs-code-truth-"));
  const repo = join(root, "VibeSquad");
  mkdirSync(repo, { recursive: true });
  gitSync(repo, "init", "-b", "master");
  writeFileSync(join(repo, "a.txt"), "base\n");
  gitSync(repo, "add", ".");
  gitSync(repo, "commit", "-m", "base");
  const baseSha = gitSync(repo, "rev-parse", "HEAD");

  // Feature A: merged into base/running commit A (live).
  gitSync(repo, "checkout", "-b", "br-live");
  writeFileSync(join(repo, "live.txt"), "live\n");
  gitSync(repo, "add", ".");
  gitSync(repo, "commit", "-m", "live work");
  const liveCommitSha = gitSync(repo, "rev-parse", "HEAD");
  gitSync(repo, "checkout", "master");
  gitSync(repo, "merge", "--no-ff", "br-live", "-m", "Merge br-live: live feature");
  const liveMergeSha = gitSync(repo, "rev-parse", "HEAD");
  const runningSha = liveMergeSha; // server boots here

  // Feature B: merged onto master AFTER server booted (pending restart -> NOT live, built!).
  gitSync(repo, "checkout", "-b", "br-pending");
  writeFileSync(join(repo, "pending.txt"), "pending\n");
  gitSync(repo, "add", ".");
  gitSync(repo, "commit", "-m", "pending work");
  const pendingCommitSha = gitSync(repo, "rev-parse", "HEAD");
  gitSync(repo, "checkout", "master");
  gitSync(repo, "merge", "--no-ff", "br-pending", "-m", "Merge br-pending: pending restart feature");
  const pendingMergeSha = gitSync(repo, "rev-parse", "HEAD");
  // Delete the branch ref after merge to verify deleted-merged-branch resolution.
  gitSync(repo, "branch", "-D", "br-pending");

  // Feature C: unmerged branch with a commit (built, not live).
  gitSync(repo, "checkout", "-b", "br-commit-only");
  writeFileSync(join(repo, "co.txt"), "commit only\n");
  gitSync(repo, "add", ".");
  gitSync(repo, "commit", "-m", "commit only work");
  const commitOnlySha = gitSync(repo, "rev-parse", "HEAD");
  gitSync(repo, "checkout", "master");

  // Feature D: empty branch cut off master with NO commits of its own (built, NEVER falsely live!).
  gitSync(repo, "branch", "br-empty-cut", runningSha);

  // Feature E: branch ref only (no commit recorded in TASKS.json, unmerged).
  gitSync(repo, "checkout", "-b", "br-ref-only");
  writeFileSync(join(repo, "ref.txt"), "ref only\n");
  gitSync(repo, "add", ".");
  gitSync(repo, "commit", "-m", "ref only work");
  gitSync(repo, "checkout", "master");

  // Runtime dir with build-stamp.json.
  const runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, "build-stamp.json"), JSON.stringify({
    commit: runningSha,
    repo: gitCommonDirOf(repo),
    builtAt: "2026-12-24T20:00:00Z",
  }));

  // Second repo representing another Squad's project.
  const otherRepo = join(root, "OtherGame");
  mkdirSync(otherRepo, { recursive: true });
  gitSync(otherRepo, "init", "-b", "master");
  writeFileSync(join(otherRepo, "g.txt"), "game\n");
  gitSync(otherRepo, "add", ".");
  gitSync(otherRepo, "commit", "-m", "game init");
  const otherSha = gitSync(otherRepo, "rev-parse", "HEAD");

  return {
    root, repo, runtimeDir, otherRepo,
    baseSha, runningSha, liveCommitSha, liveMergeSha, pendingCommitSha, pendingMergeSha, commitOnlySha, otherSha,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("boot stamp stays frozen when build-stamp.json updates during a pending restart", async () => {
  const f = buildTestRepo();
  try {
    resetBootBuildStamp();
    const boot = captureBootBuildStamp(f.runtimeDir);
    assert.equal(boot.commit, f.runningSha);

    // Simulate sync-runtime updating build-stamp.json to the newer master commit BEFORE restart.
    writeFileSync(join(f.runtimeDir, "build-stamp.json"), JSON.stringify({
      commit: f.pendingMergeSha,
      repo: gitCommonDirOf(f.repo),
      builtAt: "2026-12-24T20:10:00Z",
    }));

    // Frozen boot stamp must still report the OLD runningSha, not the new stamp on disk!
    assert.equal(getBootBuildStamp().commit, f.runningSha);

    const truth = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      cache: createCodeTruthCache(),
      units: [
        { id: "u-live", status: "done", branch: "br-live", commit: f.liveCommitSha },
        { id: "u-pending", status: "done", branch: "br-pending", commit: f.pendingCommitSha },
        { id: "u-branch-only", status: "done", branch: "br-live" },
        { id: "u-commit", status: "done", commit: f.commitOnlySha },
        { id: "u-ref", status: "done", branch: "br-ref-only" },
        { id: "u-empty", status: "done", branch: "br-empty-cut" },
        { id: "u-nocode", status: "done" },
        { id: "u-badsha", status: "done", commit: "deadbeefdeadbeef" },
      ],
      historyUnits: [
        { unit: "br-live", landedAt: 1000, landedSha: f.liveMergeSha },
        { unit: "br-pending", landedAt: 2000, landedSha: f.pendingMergeSha },
      ],
      workItems: [
        { workId: "w-live", publish: { state: "published", sha: f.liveMergeSha } },
        { workId: "w-pending", publish: { state: "published", sha: f.pendingMergeSha } },
        { workId: "w-nosha", publish: { state: "published" } },
      ],
    });

    assert.equal(truth.runningVersionState, "checked");
    assert.equal(truth.runningCommit, f.runningSha);
    // Landing containment
    assert.equal(truth.shas[f.liveMergeSha], true);
    assert.equal(truth.shas[f.pendingMergeSha], false);
    assert.equal(truth.work["w-live"], true);
    assert.equal(truth.work["w-pending"], false);
    assert.equal(truth.work["w-nosha"], "unknown");
    // TASKS.json done units (keyed by lane + id)
    const k = (id) => codeTruthUnitKey("", id);
    assert.deepEqual(truth.units[k("u-live")], { codeState: "found", inRunningVersion: true });
    assert.deepEqual(truth.units[k("u-pending")], { codeState: "found", inRunningVersion: false });
    assert.deepEqual(truth.units[k("u-branch-only")], { codeState: "found" });
    assert.deepEqual(truth.units[k("u-commit")], { codeState: "found" });
    assert.deepEqual(truth.units[k("u-ref")], { codeState: "found" });
    assert.deepEqual(truth.units[k("u-empty")], { codeState: "found" });
    assert.deepEqual(truth.units[k("u-nocode")], { codeState: "missing" });
    assert.deepEqual(truth.units[k("u-badsha")], { codeState: "missing" });
  } finally {
    resetBootBuildStamp();
    f.cleanup();
  }
});

test("unknown running version and git failures never claim live or missing", async () => {
  const f = buildTestRepo();
  try {
    // Missing boot stamp on VibeSquad -> unknown
    const noStamp = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningStamp: null,
      cache: createCodeTruthCache(),
      units: [
        { id: "u-live", status: "done", branch: "br-live", commit: f.liveCommitSha },
        { id: "u-branch-only", status: "done", branch: "br-live" },
      ],
      historyUnits: [{ unit: "br-live", landedAt: 1000, landedSha: f.liveMergeSha }],
      workItems: [{ workId: "w-live", publish: { state: "published", sha: f.liveMergeSha } }],
    });
    assert.equal(noStamp.runningVersionState, "unknown");
    assert.equal(noStamp.shas[f.liveMergeSha], "unknown");
    assert.equal(noStamp.work["w-live"], "unknown");
    assert.equal(noStamp.units[codeTruthUnitKey("", "u-live")].inRunningVersion, "unknown");
    assert.equal(noStamp.units[codeTruthUnitKey("", "u-branch-only")].inRunningVersion, undefined);

    // Unresolvable running commit SHA -> unknown
    const badCommit = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: "0000000000000000000000000000000000000000",
      cache: createCodeTruthCache(),
      historyUnits: [{ unit: "br-live", landedAt: 1000, landedSha: f.liveMergeSha }],
    });
    assert.equal(badCommit.runningVersionState, "unknown");
    assert.equal(badCommit.shas[f.liveMergeSha], "unknown");

    // Git failure on cat-file / log -> codeState: "unknown", never "missing" or "live"
    const failed = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: f.runningSha,
      cache: createCodeTruthCache(),
      gitFn: async () => { throw new Error("git unavailable"); },
      units: [{ id: "u-nocode", status: "done" }, { id: "u-live", status: "done", branch: "br-live" }],
      historyUnits: [{ unit: "br-live", landedAt: 1000, landedSha: f.liveMergeSha }],
    });
    assert.equal(failed.runningVersionState, "unknown");
    assert.equal(failed.units[codeTruthUnitKey("", "u-nocode")].codeState, "unknown");
    assert.equal(failed.units[codeTruthUnitKey("", "u-live")].codeState, "unknown");
    assert.equal(failed.shas[f.liveMergeSha], "unknown");

    // applyCodeTruthToHistory with null truth marks VibeSquad history as unknown before first scan completes
    const rawHistory = { generatedAt: 10, units: [{ unit: "br-live", landedAt: 1000, landedSha: f.liveMergeSha }] };
    assert.equal(applyCodeTruthToHistory(rawHistory, null, { appliesFallback: true }).runningVersionState, "unknown");
    assert.equal(applyCodeTruthToHistory(rawHistory, null, { appliesFallback: false }), rawHistory);
  } finally {
    f.cleanup();
  }
});

test("other Squads' projects without a matching stamp keep legacy meaning for live", async () => {
  const f = buildTestRepo();
  try {
    const stamp = { commit: f.runningSha, repo: gitCommonDirOf(f.repo) };
    const scope = resolveRunningScope({ repoDir: f.otherRepo, projectKey: "othergame", runningStamp: stamp });
    assert.equal(scope.applies, false);

    const truth = await scanTimelineCodeTruth({
      repoDir: f.otherRepo,
      projectKey: "othergame",
      runningStamp: stamp,
      cache: createCodeTruthCache(),
      units: [
        { id: "u-has-code", status: "done", commit: f.otherSha },
        { id: "u-no-code", status: "done" },
      ],
      historyUnits: [{ unit: "g1", landedAt: 1000, landedSha: f.otherSha }],
      workItems: [{ workId: "wg", publish: { state: "published", sha: f.otherSha } }],
    });
    assert.equal(truth.runningVersionState, "not-applicable");
    assert.deepEqual(truth.units[codeTruthUnitKey("", "u-has-code")], { codeState: "found" });
    assert.deepEqual(truth.units[codeTruthUnitKey("", "u-no-code")], { codeState: "missing" });
    assert.deepEqual(truth.work, {});
    const enriched = applyCodeTruthToHistory({ generatedAt: 10, units: [{ unit: "g1", landedAt: 1000, landedSha: f.otherSha }] }, truth);
    assert.equal(enriched.runningVersionState, "not-applicable");
    assert.equal(enriched.units[0].inRunningVersion, undefined);
  } finally {
    f.cleanup();
  }
});

test("git lookups are batched (O(1) spawns) and cached across repeated polls", async () => {
  const f = buildTestRepo();
  try {
    const calls = [];
    const cache = createCodeTruthCache();
    const units = Array.from({ length: 120 }, (_, i) => ({
      id: `u-${i}`,
      status: "done",
      ...(i % 3 === 0 ? { commit: f.commitOnlySha } : i % 3 === 1 ? { branch: "br-ref-only" } : {}),
    }));

    const first = getTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: f.runningSha,
      units,
      cache,
      gitFn: makeGitSpier(calls),
      nowFn: () => 1_000_000,
    });
    assert.equal(first, null, "first poll returns null immediately without blocking");
    // Wait for single-flight async refresh to finish.
    await cache.projects.get(`${resolve(f.repo)}\0vibesquad`).inFlight;
    const coldSpawns = calls.length;
    assert.ok(coldSpawns <= 3, `expected <= 3 git spawns for 120 units, got ${coldSpawns}: ${calls.join(", ")}`);

    calls.length = 0;
    const warm = getTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: f.runningSha,
      units,
      cache,
      gitFn: makeGitSpier(calls),
      nowFn: () => 1_005_000,
    });
    assert.ok(warm, "warm poll returns cached snapshot");
    assert.equal(calls.length, 0, "warm poll performs zero git spawns");
    assert.equal(warm.units[codeTruthUnitKey("", "u-0")].codeState, "found");
    assert.equal(warm.units[codeTruthUnitKey("", "u-1")].codeState, "found");
    assert.equal(warm.units[codeTruthUnitKey("", "u-2")].codeState, "missing");
  } finally {
    f.cleanup();
  }
});

test("schedulerStatus wires codeState/inRunningVersion and parseSchedulerStatus preserves them", async () => {
  const f = buildTestRepo();
  try {
    mkdirSync(join(f.repo, "docs", "lanes", "core"), { recursive: true });
    writeFileSync(join(f.repo, "docs", "lanes", "core", "TASKS.json"), JSON.stringify({
      units: [
        { id: "open-1", goal: "Open work", status: "todo", feature: "True States" },
        { id: "live-1", goal: "Live piece", status: "done", feature: "True States", branch: "br-live", commit: f.liveCommitSha },
        { id: "pend-1", goal: "Pending piece", status: "done", feature: "True States", branch: "br-pending", commit: f.pendingCommitSha },
        { id: "none-1", goal: "No code piece", status: "done", feature: "True States" },
      ],
    }));
    const teamsConfig = { teams: [{ id: "vibesquad", paths: [f.repo], lanes: [{ id: "core" }] }] };
    const cache = createCodeTruthCache();
    const baseOpts = {
      homeDir: f.root,
      rootDir: f.root,
      teamsConfig,
      project: "vibesquad",
      readProposalsFn: () => ({ proposals: [] }),
      runningStamp: { commit: f.runningSha, repo: gitCommonDirOf(f.repo) },
      codeTruthCache: cache,
    };

    // First call kicks off async verification, never blocks.
    const st1 = scheduler.schedulerStatus(baseOpts);
    assert.equal(st1.laneFeatureUnits["vibesquad/core"].find(u => u.id === "live-1").codeState, undefined);
    const entry = cache.projects.get(`${resolve(f.repo)}\0vibesquad`);
    if (entry?.inFlight) await entry.inFlight;

    // Second call returns verified states.
    const st2 = scheduler.schedulerStatus(baseOpts);
    const parsed = parseSchedulerStatus(st2);
    const units = Object.fromEntries(parsed.laneFeatureUnits["vibesquad/core"].map(u => [u.id, u]));
    assert.equal(units["live-1"].codeState, "found");
    assert.equal(units["live-1"].inRunningVersion, true);
    assert.equal(units["pend-1"].codeState, "found");
    assert.equal(units["pend-1"].inRunningVersion, false);
    assert.equal(units["none-1"].codeState, "missing");

    // Bad optional fields are dropped cleanly by parseSchedulerStatus.
    const sanitized = parseSchedulerStatus({
      work: [],
      laneFeatureUnits: { "x/y": [{ id: "a", goal: "g", status: "done", codeState: "bogus", inRunningVersion: "maybe" }] },
      history: {
        generatedAt: 1,
        runningVersionState: "bogus",
        workRunning: { w1: true, w2: false, w3: "unknown", w4: "invalid" },
        units: [{ unit: "u", feature: null, kind: null, writerStartAt: null, lastEventAt: null, landedAt: 1, landedSha: null, inRunningVersion: "invalid" }],
      },
    });
    assert.deepEqual(sanitized.laneFeatureUnits["x/y"][0], { id: "a", goal: "g", status: "done" });
    assert.equal(sanitized.history.runningVersionState, undefined);
    assert.deepEqual(sanitized.history.workRunning, { w1: true, w2: false, w3: "unknown" });
    assert.equal(sanitized.history.units[0].inRunningVersion, undefined);
  } finally {
    f.cleanup();
  }
});

test("H1: merge attribution requires unit commit to be second parent or ancestor of it (no subject-name live inference)", async () => {
  const f = buildTestRepo();
  try {
    // Reuse branch name "reused-br" for two separate merges: first in running version, second after boot.
    gitSync(f.repo, "checkout", "-b", "reused-br", f.baseSha);
    writeFileSync(join(f.repo, "r1.txt"), "first\n");
    gitSync(f.repo, "add", ".");
    gitSync(f.repo, "commit", "-m", "reused first");
    const firstCommit = gitSync(f.repo, "rev-parse", "HEAD");
    gitSync(f.repo, "checkout", "master");
    gitSync(f.repo, "reset", "--hard", f.baseSha);
    gitSync(f.repo, "merge", "--no-ff", "reused-br", "-m", "Merge reused-br: first unit");
    const runningAtFirst = gitSync(f.repo, "rev-parse", "HEAD");

    // Second merge on the same branch name, with two commits (ancestor + tip) AFTER runningAtFirst.
    gitSync(f.repo, "checkout", "-B", "reused-br", runningAtFirst);
    writeFileSync(join(f.repo, "r2a.txt"), "second ancestor\n");
    gitSync(f.repo, "add", ".");
    gitSync(f.repo, "commit", "-m", "reused second a");
    const secondAncestor = gitSync(f.repo, "rev-parse", "HEAD");
    writeFileSync(join(f.repo, "r2b.txt"), "second tip\n");
    gitSync(f.repo, "add", ".");
    gitSync(f.repo, "commit", "-m", "reused second b");
    const secondTip = gitSync(f.repo, "rev-parse", "HEAD");
    gitSync(f.repo, "checkout", "master");
    // Advance master with an unrelated side branch so its commit is in merge2's firstParent (NOT merge2's side branch).
    gitSync(f.repo, "checkout", "-b", "side-other", runningAtFirst);
    writeFileSync(join(f.repo, "side.txt"), "side\n");
    gitSync(f.repo, "add", ".");
    gitSync(f.repo, "commit", "-m", "unrelated side");
    const sideCommit = gitSync(f.repo, "rev-parse", "HEAD");
    gitSync(f.repo, "checkout", "master");
    gitSync(f.repo, "merge", "--no-ff", "side-other", "-m", "Merge side-other: unrelated");
    // Re-cut a third commit starting from master (so sideCommit is in merge3.firstParent AND merge3.p2).
    gitSync(f.repo, "merge", "--no-ff", "reused-br", "-m", "Merge reused-br: second unit");
    gitSync(f.repo, "checkout", "-B", "reused-br", "master");
    writeFileSync(join(f.repo, "r3.txt"), "third\n");
    gitSync(f.repo, "add", ".");
    gitSync(f.repo, "commit", "-m", "reused third");
    gitSync(f.repo, "checkout", "master");
    gitSync(f.repo, "merge", "--no-ff", "reused-br", "-m", "Merge reused-br: third unit");

    const calls = [];
    const truth = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: runningAtFirst,
      cache: createCodeTruthCache(),
      gitFn: makeGitSpier(calls),
      units: [
        { lane: "hub", id: "u-first", status: "done", branch: "reused-br", commit: firstCommit },
        { lane: "hub", id: "u-second-tip", status: "done", branch: "reused-br", commit: secondTip },
        { lane: "hub", id: "u-second-anc", status: "done", branch: "reused-br", commit: secondAncestor },
        { lane: "hub", id: "u-no-commit", status: "done", branch: "reused-br" },
        { lane: "hub", id: "reused-br", status: "done" },
        { lane: "hub", id: "u-side-wrong-br", status: "done", branch: "reused-br", commit: sideCommit },
        { lane: "hub", id: "u-direct-in-running", status: "done", commit: f.baseSha },
        { lane: "hub", id: "u-unmerged", status: "done", branch: "reused-br", commit: f.commitOnlySha },
      ],
    });

    const k = (id) => codeTruthUnitKey("hub", id);
    assert.deepEqual(truth.units[k("u-first")], { codeState: "found", inRunningVersion: true });
    assert.deepEqual(truth.units[k("u-second-tip")], { codeState: "found", inRunningVersion: false });
    assert.deepEqual(truth.units[k("u-second-anc")], { codeState: "found", inRunningVersion: false });
    // Branch or id matching a merge subject without a recorded commit must leave inRunningVersion unset -> reads "built".
    assert.deepEqual(truth.units[k("u-no-commit")], { codeState: "found" });
    assert.deepEqual(truth.units[k("reused-br")], { codeState: "found" });
    // Commit already reachable from firstParent (merged by side-other) must not be attributed to reused-br's merge.
    assert.deepEqual(truth.units[k("u-side-wrong-br")], { codeState: "found" });
    // Recorded commit directly contained in running version is valid evidence even without any matching merge subject.
    assert.deepEqual(truth.units[k("u-direct-in-running")], { codeState: "found", inRunningVersion: true });
    // Unmerged commit with reused branch name must not inherit the older merge's live state.
    assert.deepEqual(truth.units[k("u-unmerged")], { codeState: "found" });
    // Still batched O(1) git spawns.
    assert.ok(calls.length <= 4, `expected <= 4 batched git spawns, got ${calls.length}: ${calls.join(", ")}`);
  } finally {
    f.cleanup();
  }
});

test("M1: unresolvable SHAs are not cached as null and branch refs are re-checked without master moving", async () => {
  const f = buildTestRepo();
  try {
    const cache = createCodeTruthCache();
    // Create a detached commit whose ref does not exist yet on a branch we will add later.
    const orphanSha = gitSync(f.repo, "commit-tree", gitSync(f.repo, "rev-parse", "HEAD^{tree}"), "-m", "future commit");

    // First scan: bogus SHA missing, branch "br-temp" does not exist, "br-ref-only" exists.
    const s1 = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: f.runningSha,
      cache,
      nowFn: () => 1_000_000,
      units: [
        { lane: "core", id: "u-sha", status: "done", commit: orphanSha },
        { lane: "core", id: "u-del", status: "done", branch: "br-ref-only" },
        { lane: "core", id: "u-add", status: "done", branch: "br-temp" },
      ],
    });
    assert.equal(s1.units[codeTruthUnitKey("core", "u-del")].codeState, "found");
    assert.equal(s1.units[codeTruthUnitKey("core", "u-add")].codeState, "missing");

    // Verify a non-existent SHA is never stored as null in cache.refs.
    const badSha = "1234567890abcdef1234567890abcdef12345678";
    await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: f.runningSha,
      cache,
      nowFn: () => 1_000_100,
      units: [{ lane: "core", id: "u-bad", status: "done", commit: badSha }],
    });
    const refEntry = cache.refs.get(resolve(f.repo));
    assert.equal(refEntry.resolved.has(badSha), false, "unresolvable SHA must not be cached as null");
    assert.equal(refEntry.resolved.has("refs/heads/br-ref-only"), false, "mutable branch ref must not be cached");

    // Delete br-ref-only and create br-temp WITHOUT moving master!
    const masterBefore = gitSync(f.repo, "rev-parse", "master");
    gitSync(f.repo, "branch", "-D", "br-ref-only");
    gitSync(f.repo, "branch", "br-temp", f.commitOnlySha);
    assert.equal(gitSync(f.repo, "rev-parse", "master"), masterBefore);

    // Re-scan with the same cache and same timestamp: deleted branch becomes missing, created branch becomes found.
    const s2 = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: f.runningSha,
      cache,
      nowFn: () => 1_000_200,
      units: [
        { lane: "core", id: "u-del", status: "done", branch: "br-ref-only" },
        { lane: "core", id: "u-add", status: "done", branch: "br-temp" },
      ],
    });
    assert.equal(s2.units[codeTruthUnitKey("core", "u-del")].codeState, "missing", "deleted branch must stop reading found");
    assert.equal(s2.units[codeTruthUnitKey("core", "u-add")].codeState, "found", "newly created branch must read found");
  } finally {
    f.cleanup();
  }
});

test("M2: two lanes with the same unit id do not overwrite each other", async () => {
  const f = buildTestRepo();
  try {
    mkdirSync(join(f.repo, "docs", "lanes", "lane-a"), { recursive: true });
    mkdirSync(join(f.repo, "docs", "lanes", "lane-b"), { recursive: true });
    writeFileSync(join(f.repo, "docs", "lanes", "lane-a", "TASKS.json"), JSON.stringify({
      units: [{ id: "shared-id", goal: "Lane A unit", status: "done", feature: "Feat A", commit: f.liveCommitSha }],
    }));
    writeFileSync(join(f.repo, "docs", "lanes", "lane-b", "TASKS.json"), JSON.stringify({
      units: [{ id: "shared-id", goal: "Lane B unit", status: "done", feature: "Feat B" }],
    }));

    const truth = await scanTimelineCodeTruth({
      repoDir: f.repo,
      projectKey: "vibesquad",
      runningCommit: f.runningSha,
      cache: createCodeTruthCache(),
      units: [
        { lane: "lane-a", id: "shared-id", status: "done", commit: f.liveCommitSha },
        { lane: "lane-b", id: "shared-id", status: "done" },
      ],
    });
    assert.deepEqual(truth.units[codeTruthUnitKey("lane-a", "shared-id")], { codeState: "found", inRunningVersion: true });
    assert.deepEqual(truth.units[codeTruthUnitKey("lane-b", "shared-id")], { codeState: "missing" });

    const teamsConfig = { teams: [{ id: "vibesquad", paths: [f.repo], lanes: [{ id: "lane-a" }, { id: "lane-b" }] }] };
    const cache = createCodeTruthCache();
    const baseOpts = {
      homeDir: f.root,
      rootDir: f.root,
      teamsConfig,
      project: "vibesquad",
      readProposalsFn: () => ({ proposals: [] }),
      runningStamp: { commit: f.runningSha, repo: gitCommonDirOf(f.repo) },
      codeTruthCache: cache,
    };
    scheduler.schedulerStatus(baseOpts);
    const entry = cache.projects.get(`${resolve(f.repo)}\0vibesquad`);
    if (entry?.inFlight) await entry.inFlight;
    const st = scheduler.schedulerStatus(baseOpts);
    const unitA = st.laneFeatureUnits["vibesquad/lane-a"].find(u => u.id === "shared-id");
    const unitB = st.laneFeatureUnits["vibesquad/lane-b"].find(u => u.id === "shared-id");
    assert.equal(unitA.codeState, "found");
    assert.equal(unitA.inRunningVersion, true);
    assert.equal(unitB.codeState, "missing");
    assert.equal(unitB.inRunningVersion, undefined);
  } finally {
    f.cleanup();
  }
});

test("L1: schedulerStatus prefers the project's main checkout over a lane's linked worktree", async () => {
  const f = buildTestRepo();
  const wtDir = join(f.root, "wt-first-lane");
  try {
    gitSync(f.repo, "worktree", "add", "-b", "wt-branch", wtDir, "master");
    mkdirSync(join(wtDir, "docs", "lanes", "wt-lane"), { recursive: true });
    writeFileSync(join(wtDir, "docs", "lanes", "wt-lane", "TASKS.json"), JSON.stringify({
      units: [{ id: "u-wt", goal: "WT unit", status: "done", feature: "WT Feat", commit: f.liveCommitSha }],
    }));
    mkdirSync(join(f.repo, "docs", "lanes", "main-lane"), { recursive: true });
    writeFileSync(join(f.repo, "docs", "lanes", "main-lane", "TASKS.json"), JSON.stringify({
      units: [{ id: "u-main", goal: "Main unit", status: "done", feature: "Main Feat", commit: f.liveCommitSha }],
    }));

    // Even when the first lane points at a linked worktree and team.paths is empty, codeTruth keys on the main checkout.
    const teamsConfig = {
      teams: [{
        id: "vibesquad",
        lanes: [
          { id: "wt-lane", paths: [wtDir] },
          { id: "main-lane", paths: [f.repo] },
        ],
      }],
    };
    const cache = createCodeTruthCache();
    const opts = {
      homeDir: f.root,
      rootDir: f.root,
      teamsConfig,
      project: "vibesquad",
      readProposalsFn: () => ({ proposals: [] }),
      runningStamp: { commit: f.runningSha, repo: gitCommonDirOf(f.repo) },
      codeTruthCache: cache,
    };
    scheduler.schedulerStatus(opts);
    assert.ok(cache.projects.has(`${resolve(f.repo)}\0vibesquad`), "must choose main checkout over linked worktree");
    assert.equal(cache.projects.has(`${resolve(wtDir)}\0vibesquad`), false, "must not key code truth on a sweepable worktree");
    const entry = cache.projects.get(`${resolve(f.repo)}\0vibesquad`);
    if (entry?.inFlight) await entry.inFlight;
    const st = scheduler.schedulerStatus(opts);
    assert.equal(st.laneFeatureUnits["vibesquad/main-lane"].find(u => u.id === "u-main").inRunningVersion, true);
  } finally {
    try { gitSync(f.repo, "worktree", "remove", "--force", wtDir); } catch { /* ignore */ }
    f.cleanup();
  }
});

test("L2: when no main checkout resolves, schedulerStatus does not pick a sweepable directory and reports unknown", async () => {
  const f = buildTestRepo();
  const fakeDir = join(f.root, "no-git-checkout");
  try {
    mkdirSync(join(fakeDir, "docs", "lanes", "core"), { recursive: true });
    writeFileSync(join(fakeDir, "docs", "lanes", "core", "TASKS.json"), JSON.stringify({
      units: [{ id: "u-1", goal: "No main checkout", status: "done", feature: "Feat", commit: f.liveCommitSha }],
    }));
    const teamsConfig = {
      teams: [{ id: "vibesquad", paths: [fakeDir], lanes: [{ id: "core", paths: [fakeDir] }] }],
    };
    const cache = createCodeTruthCache();
    const st = scheduler.schedulerStatus({
      homeDir: f.root,
      rootDir: f.root,
      teamsConfig,
      project: "vibesquad",
      readProposalsFn: () => ({ proposals: [] }),
      runningStamp: { commit: f.runningSha, repo: gitCommonDirOf(f.repo) },
      codeTruthCache: cache,
    });
    assert.equal(cache.projects.size, 0, "must not key code truth on a non-main directory");
    const unit = st.laneFeatureUnits["vibesquad/core"].find(u => u.id === "u-1");
    assert.equal(unit.codeState, "unknown");
    assert.equal(unit.inRunningVersion, "unknown");
  } finally {
    f.cleanup();
  }
});

test("idea-4585: scanTimelineCodeTruth resolves origin/main and invalidates caches when origin/main moves", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-code-truth-main-"));
  const repo = join(root, "EFI");
  try {
    mkdirSync(repo, { recursive: true });
    gitSync(repo, "init", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "base\n");
    gitSync(repo, "add", ".");
    gitSync(repo, "commit", "-m", "base");
    const baseSha = gitSync(repo, "rev-parse", "HEAD");

    gitSync(repo, "checkout", "-b", "br-efi-1");
    writeFileSync(join(repo, "f1.txt"), "f1\n");
    gitSync(repo, "add", ".");
    gitSync(repo, "commit", "-m", "f1");
    gitSync(repo, "checkout", "main");
    gitSync(repo, "merge", "--no-ff", "br-efi-1", "-m", "Merge br-efi-1: first EFI feature");
    const f1Merge = gitSync(repo, "rev-parse", "HEAD");
    gitSync(repo, "branch", "-D", "br-efi-1");

    // Put origin/main at f1Merge and rewind local main to baseSha so only origin/main has the merge.
    gitSync(repo, "update-ref", "refs/remotes/origin/main", f1Merge);
    gitSync(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    gitSync(repo, "update-ref", "refs/heads/main", baseSha);

    const cache = createCodeTruthCache();
    const s1 = await scanTimelineCodeTruth({
      repoDir: repo,
      projectKey: "efi",
      runningStamp: null,
      cache,
      units: [{ id: "u1", lane: "core", status: "done", branch: "br-efi-1" }],
    });
    assert.equal(s1.runningVersionState, "not-applicable");
    assert.equal(s1.units[codeTruthUnitKey("core", "u1")].codeState, "found");
    assert.equal(cache.merges.get(resolve(repo)).masterSha, f1Merge.toLowerCase());
    assert.equal(cache.merges.get(resolve(repo)).byUnit.has("br-efi-1"), true);

    // Advance origin/main with a second merge; cache must invalidate via landingRefSha.
    gitSync(repo, "checkout", "-b", "br-efi-2", f1Merge);
    writeFileSync(join(repo, "f2.txt"), "f2\n");
    gitSync(repo, "add", ".");
    gitSync(repo, "commit", "-m", "f2");
    gitSync(repo, "checkout", "--detach", f1Merge);
    gitSync(repo, "merge", "--no-ff", "br-efi-2", "-m", "Merge br-efi-2: second EFI feature");
    const f2Merge = gitSync(repo, "rev-parse", "HEAD");
    gitSync(repo, "branch", "-D", "br-efi-2");
    gitSync(repo, "update-ref", "refs/remotes/origin/main", f2Merge);

    const s2 = await scanTimelineCodeTruth({
      repoDir: repo,
      projectKey: "efi",
      runningStamp: null,
      cache,
      units: [{ id: "u2", lane: "core", status: "done", branch: "br-efi-2" }],
    });
    assert.equal(s2.runningVersionState, "not-applicable");
    assert.equal(s2.units[codeTruthUnitKey("core", "u2")].codeState, "found");
    assert.equal(cache.merges.get(resolve(repo)).masterSha, f2Merge.toLowerCase());
    assert.equal(cache.merges.get(resolve(repo)).byUnit.has("br-efi-2"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
