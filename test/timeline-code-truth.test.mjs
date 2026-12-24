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
  gitSync(repo, "checkout", "master");
  gitSync(repo, "merge", "--no-ff", "br-live", "-m", "Merge br-live: live feature");
  const liveMergeSha = gitSync(repo, "rev-parse", "HEAD");
  const runningSha = liveMergeSha; // server boots here

  // Feature B: merged onto master AFTER server booted (pending restart -> NOT live, built!).
  gitSync(repo, "checkout", "-b", "br-pending");
  writeFileSync(join(repo, "pending.txt"), "pending\n");
  gitSync(repo, "add", ".");
  gitSync(repo, "commit", "-m", "pending work");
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
    baseSha, runningSha, liveMergeSha, pendingMergeSha, commitOnlySha, otherSha,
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
        { id: "u-live", status: "done", branch: "br-live" },
        { id: "u-pending", status: "done", branch: "br-pending" },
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
    // TASKS.json done units
    assert.deepEqual(truth.units["u-live"], { codeState: "found", inRunningVersion: true });
    assert.deepEqual(truth.units["u-pending"], { codeState: "found", inRunningVersion: false });
    assert.deepEqual(truth.units["u-commit"], { codeState: "found" });
    assert.deepEqual(truth.units["u-ref"], { codeState: "found" });
    assert.deepEqual(truth.units["u-empty"], { codeState: "found" });
    assert.deepEqual(truth.units["u-nocode"], { codeState: "missing" });
    assert.deepEqual(truth.units["u-badsha"], { codeState: "missing" });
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
      units: [{ id: "u-live", status: "done", branch: "br-live" }],
      historyUnits: [{ unit: "br-live", landedAt: 1000, landedSha: f.liveMergeSha }],
      workItems: [{ workId: "w-live", publish: { state: "published", sha: f.liveMergeSha } }],
    });
    assert.equal(noStamp.runningVersionState, "unknown");
    assert.equal(noStamp.shas[f.liveMergeSha], "unknown");
    assert.equal(noStamp.work["w-live"], "unknown");
    assert.equal(noStamp.units["u-live"].inRunningVersion, "unknown");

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
    assert.equal(failed.units["u-nocode"].codeState, "unknown");
    assert.equal(failed.units["u-live"].codeState, "unknown");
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
    assert.deepEqual(truth.units["u-has-code"], { codeState: "found" });
    assert.deepEqual(truth.units["u-no-code"], { codeState: "missing" });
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
    assert.equal(warm.units["u-0"].codeState, "found");
    assert.equal(warm.units["u-1"].codeState, "found");
    assert.equal(warm.units["u-2"].codeState, "missing");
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
        { id: "live-1", goal: "Live piece", status: "done", feature: "True States", branch: "br-live" },
        { id: "pend-1", goal: "Pending piece", status: "done", feature: "True States", branch: "br-pending" },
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
