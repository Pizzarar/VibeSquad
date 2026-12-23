import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HISTORY_MAX_AGE_MS,
  HISTORY_REFRESH_INTERVAL_MS,
  getTimelineHistory,
  parseMergeSubjectUnit,
  parseWorktreeFromCwd,
  resetTimelineHistoryCache,
  scanTimelineHistory,
} from "../server/timeline-history.mjs";
import { schedulerStatus } from "../server/studio-scheduler.mjs";

const TMP_BASE = join(homedir(), ".cache", "vs-test-tmp", "hub85");

function mkSandbox(t) {
  mkdirSync(TMP_BASE, { recursive: true });
  const root = mkdtempSync(join(TMP_BASE, "th-"));
  const agentsDir = join(root, "runner", "agents");
  const repoDir = join(root, "VibeSquad");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(root, "studio-scheduler"), { recursive: true });
  writeFileSync(
    join(root, "studio-scheduler", "state.json"),
    JSON.stringify({ projects: {}, work: {}, events: [], opLog: {}, opOrder: [], pending: {} }),
  );
  const teamsConfig = {
    teams: [{ id: "vibesquad", name: "VibeSquad", paths: [repoDir], lanes: [{ id: "vibesquad" }] }],
  };
  t.after(() => {
    resetTimelineHistoryCache();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agentsDir, repoDir, teamsConfig };
}

function writeAgent(agentsDir, id, lines, mtimeMs) {
  const file = join(agentsDir, `${id}.jsonl`);
  writeFileSync(file, lines.map(l => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  if (typeof mtimeMs === "number") {
    const sec = mtimeMs / 1000;
    utimesSync(file, sec, sec);
  }
  return file;
}

function createdLine({ ts, cwd, team = "vibesquad", role = "worker", profile = "Implement", labels = {} }) {
  return {
    seq: 0,
    ts,
    type: "created",
    cwd,
    prompt: "SECRET_PROMPT_MUST_NOT_LEAK",
    meta: {
      team,
      role,
      profile,
      labels: { secretLabel: "SECRET_LABEL_MUST_NOT_LEAK", ...labels },
    },
  };
}

const waitFor = async (fn, timeoutMs = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 15));
  }
  return null;
};

test("parseWorktreeFromCwd and parseMergeSubjectUnit handle edge cases", () => {
  assert.deepEqual(
    parseWorktreeFromCwd("/home/u/.vibesquad/worktrees/VibeSquad/my-unit"),
    { projectDir: "VibeSquad", unit: "my-unit" },
  );
  assert.deepEqual(
    parseWorktreeFromCwd("C:\\Users\\u\\.vibesquad\\worktrees\\VibeSquad\\win-unit\\"),
    { projectDir: "VibeSquad", unit: "win-unit" },
  );
  assert.equal(parseWorktreeFromCwd("/home/u/projects/VibeSquad"), null);
  assert.equal(parseMergeSubjectUnit("Merge my-unit: ship feature (@vibesquad idea-1)"), "my-unit");
  assert.equal(parseMergeSubjectUnit("Merge my-unit r2: rename file (@art)"), "my-unit");
  assert.equal(parseMergeSubjectUnit("Merge my-unit (@bug)"), "my-unit");
  assert.equal(parseMergeSubjectUnit("Merge my-unit(@bug)"), "my-unit");
  assert.equal(parseMergeSubjectUnit("Merge origin/master into my-unit"), null);
  assert.equal(parseMergeSubjectUnit("merge(@bug): something"), null);
});

test("matching, exact contract keys, non-writer ignored, main checkout & other projects skipped, no leaks", async t => {
  const { root, agentsDir, repoDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const sha = "a".repeat(40);
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;

  // Earlier Review agent (must NOT set writerStartAt), later Implement agent (sets writerStartAt),
  // second Implement agent (later, must NOT override earliest writerStartAt).
  writeAgent(agentsDir, "rn-rev", [
    createdLine({ ts: now - 500_000, cwd: wt("alpha"), profile: "Review", labels: { feature: "Feat A", stakes: "tierA-security" } }),
    { seq: 1, ts: now - 10_000, type: "archive", text: "SECRET_MSG_MUST_NOT_LEAK" },
  ], now - 10_000);
  writeAgent(agentsDir, "rn-w1", [
    createdLine({ ts: now - 400_000, cwd: wt("alpha"), profile: "Implement", labels: { feature: "Timeline", stakes: "normal" } }),
    { seq: 1, ts: now - 200_000, type: "status" },
  ], now - 200_000);
  writeAgent(agentsDir, "rn-w2", [
    createdLine({ ts: now - 300_000, cwd: wt("alpha"), profile: "Implement - Sonnet", labels: { stakes: "tierA-invariant" } }),
    { seq: 1, ts: now - 50_000, type: "exit" },
  ], now - 50_000);

  // Main checkout agent: skipped.
  writeAgent(agentsDir, "rn-main", [
    createdLine({ ts: now - 600_000, cwd: "/home/u/projects/VibeSquad", role: "lead", profile: "Lead - Claude" }),
  ], now - 5_000);

  // Test repo worktree sharing meta.team=vibesquad: skipped because worktree project dir differs.
  writeAgent(agentsDir, "rn-other-wt", [
    createdLine({ ts: now - 600_000, cwd: "/home/u/.vibesquad/worktrees/B-T1/leak-unit", team: "vibesquad", profile: "Implement" }),
  ], now - 5_000);

  // Substring/prefix unit name must NOT match merge of "alpha".
  writeAgent(agentsDir, "rn-prefix", [
    createdLine({ ts: now - 400_000, cwd: wt("alpha-2"), profile: "Implement" }),
  ], now - 5_000);

  const mergeSec = Math.floor((now - 100_000) / 1000);
  const snap = await scanTimelineHistory({
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: "vibesquad",
    nowFn: () => now,
    gitLogFn: async () => `${sha}\0${mergeSec}\0Merge alpha: done (@vibesquad)\n`,
  });

  assert.equal(snap.generatedAt, now);
  assert.deepEqual(Object.keys(snap).sort(), ["generatedAt", "units"]);
  assert.deepEqual(snap.units.map(u => u.unit).sort(), ["alpha", "alpha-2"]);

  const alpha = snap.units.find(u => u.unit === "alpha");
  assert.deepEqual(Object.keys(alpha).sort(), [
    "feature", "kind", "landedAt", "landedSha", "lastEventAt", "unit", "writerStartAt",
  ]);
  assert.deepEqual(alpha, {
    unit: "alpha",
    feature: "Timeline",
    kind: "normal",
    writerStartAt: now - 400_000,
    lastEventAt: now - 10_000,
    landedAt: mergeSec * 1000,
    landedSha: sha,
  });

  const alpha2 = snap.units.find(u => u.unit === "alpha-2");
  assert.equal(alpha2.landedAt, null);
  assert.equal(alpha2.landedSha, null);

  const json = JSON.stringify(snap);
  assert.equal(json.includes("SECRET_PROMPT"), false);
  assert.equal(json.includes("SECRET_LABEL"), false);
  assert.equal(json.includes("SECRET_MSG"), false);
  assert.equal(json.includes("/home/u/"), false);
  assert.equal(json.includes(repoDir), false);
});

test("two merges picks latest; merge before start stays null", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;
  const shaEarly = "1".repeat(40);
  const shaLate = "2".repeat(40);
  const shaBefore = "3".repeat(40);

  writeAgent(agentsDir, "rn-two", [
    createdLine({ ts: now - 500_000, cwd: wt("two-merges"), profile: "Implement" }),
  ], now - 100_000);
  writeAgent(agentsDir, "rn-pre", [
    createdLine({ ts: now - 100_000, cwd: wt("before-start"), profile: "Implement" }),
  ], now - 50_000);

  const tEarly = Math.floor((now - 300_000) / 1000);
  const tLate = Math.floor((now - 200_000) / 1000);
  const tBefore = Math.floor((now - 400_000) / 1000);

  const snap = await scanTimelineHistory({
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: "vibesquad",
    nowFn: () => now,
    gitLogFn: async () => [
      `${shaEarly}\0${tEarly}\0Merge two-merges: first (@lane)`,
      `${shaLate}\0${tLate}\0Merge two-merges r2: second (@lane)`,
      `${shaBefore}\0${tBefore}\0Merge before-start: old run (@lane)`,
    ].join("\n"),
  });

  const two = snap.units.find(u => u.unit === "two-merges");
  assert.equal(two.landedAt, tLate * 1000);
  assert.equal(two.landedSha, shaLate);

  const pre = snap.units.find(u => u.unit === "before-start");
  assert.equal(pre.landedAt, null);
  assert.equal(pre.landedSha, null);
});

test("malformed line 0, half-written tail line, old file (>14d), and symlink are handled safely", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;

  // Malformed first line: skipped.
  writeAgent(agentsDir, "rn-bad", ["{not json", JSON.stringify({ ts: now, type: "exit" })], now - 1000);

  // Good first line + valid event + half-written trailing line: uses valid event ts.
  writeAgent(agentsDir, "rn-half", [
    createdLine({ ts: now - 100_000, cwd: wt("half-unit"), profile: "Implement" }),
    { seq: 1, ts: now - 20_000, type: "status" },
    '{"seq":2,"ts":18000000',
  ], now - 1000);

  // Older than 14 days: skipped.
  writeAgent(agentsDir, "rn-old", [
    createdLine({ ts: now - HISTORY_MAX_AGE_MS - 10_000, cwd: wt("old-unit"), profile: "Implement" }),
  ], now - HISTORY_MAX_AGE_MS - 10_000);

  // Symlink: skipped.
  const target = join(root, "outside.jsonl");
  writeFileSync(target, JSON.stringify(createdLine({ ts: now - 50_000, cwd: wt("sym-unit"), profile: "Implement" })) + "\n");
  symlinkSync(target, join(agentsDir, "rn-sym.jsonl"));

  const snap = await scanTimelineHistory({
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: "vibesquad",
    nowFn: () => now,
    gitLogFn: async () => "",
  });

  assert.deepEqual(snap.units.map(u => u.unit), ["half-unit"]);
  assert.equal(snap.units[0].writerStartAt, now - 100_000);
  assert.equal(snap.units[0].lastEventAt, now - 20_000);
});

test("caching: unchanged file is not reread; changed file is reread", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;
  const cache = { filesByDir: new Map(), projects: new Map() };

  const f1 = writeAgent(agentsDir, "rn-cache", [
    createdLine({ ts: now - 100_000, cwd: wt("cache-unit"), profile: "Implement" }),
  ], now - 10_000);

  const reads1 = [];
  const s1 = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", cache,
    nowFn: () => now, gitLogFn: async () => "", onFileRead: p => reads1.push(p),
  });
  assert.equal(reads1.length, 1);
  assert.equal(s1.units[0].lastEventAt, now - 100_000);

  // Second scan with unchanged file: zero reads.
  const reads2 = [];
  const s2 = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", cache,
    nowFn: () => now + 1000, gitLogFn: async () => "", onFileRead: p => reads2.push(p),
  });
  assert.equal(reads2.length, 0);
  assert.equal(s2.units[0].lastEventAt, now - 100_000);

  // File grows and mtime advances: reread picks up new lastEventAt.
  writeAgent(agentsDir, "rn-cache", [
    createdLine({ ts: now - 100_000, cwd: wt("cache-unit"), profile: "Implement" }),
    { seq: 1, ts: now - 5_000, type: "archive" },
  ], now - 5_000);
  const reads3 = [];
  const s3 = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", cache,
    nowFn: () => now + 2000, gitLogFn: async () => "", onFileRead: p => reads3.push(p),
  });
  assert.deepEqual(reads3, [f1]);
  assert.equal(s3.units[0].lastEventAt, now - 5_000);
});

test("status returns history: null before first scan finishes, then serves cached snapshot with 60s refresh", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  let clock = 1_800_000_000_000;
  let gitCalls = 0;
  let releaseGit;
  const gitStarted = new Promise(resolveStarted => {
    releaseGit = resolveStarted;
  });
  let finishGit;
  const gitGate = new Promise(resolveGate => {
    finishGit = resolveGate;
  });

  writeAgent(agentsDir, "rn-live", [
    createdLine({ ts: clock - 20_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/live-unit", profile: "Implement" }),
  ], clock - 10_000);

  const opts = {
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: "vibesquad",
    nowFn: () => clock,
    refreshIntervalMs: HISTORY_REFRESH_INTERVAL_MS,
    gitLogFn: async () => {
      gitCalls++;
      releaseGit();
      await gitGate;
      return "";
    },
  };

  // First call must NOT wait and must return history: null.
  const first = schedulerStatus(opts);
  assert.equal(first.history, null);
  await gitStarted;

  // Poll again while scan is still in flight: still null and no second scan started.
  assert.equal(getTimelineHistory(opts), null);
  assert.equal(gitCalls, 1);

  // Release scan and wait for cached snapshot.
  finishGit();
  const done = await waitFor(() => getTimelineHistory(opts));
  assert.ok(done);
  assert.equal(done.units.length, 1);
  assert.equal(done.units[0].unit, "live-unit");

  // Within 60s window: no new scan.
  clock += 30_000;
  assert.equal(schedulerStatus(opts).history.units[0].unit, "live-unit");
  assert.equal(gitCalls, 1);

  // After 60s: triggers one refresh while still returning previous snapshot immediately.
  clock += 31_000;
  const stale = getTimelineHistory(opts);
  assert.equal(stale.units[0].unit, "live-unit");
  await waitFor(() => gitCalls === 2);
  assert.equal(gitCalls, 2);
});

test("real git repo fallback from origin/master to master works without shell", async t => {
  const { root, agentsDir, repoDir, teamsConfig } = mkSandbox(t);
  const git = args => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-b", "master"], { cwd: repoDir, env, stdio: "pipe" });
  writeFileSync(join(repoDir, "a.txt"), "base\n");
  execFileSync("git", ["add", "a.txt"], { cwd: repoDir, env, stdio: "pipe" });
  const baseDate = new Date(Date.now() - 120_000).toISOString();
  execFileSync("git", ["commit", "-m", "base"], {
    cwd: repoDir,
    env: { ...env, GIT_AUTHOR_DATE: baseDate, GIT_COMMITTER_DATE: baseDate },
    stdio: "pipe",
  });
  git(["checkout", "-b", "feat-x"]);
  writeFileSync(join(repoDir, "a.txt"), "feat\n");
  git(["add", "a.txt"]);
  const featDate = new Date(Date.now() - 90_000).toISOString();
  execFileSync("git", ["commit", "-m", "feat"], {
    cwd: repoDir,
    env: { ...env, GIT_AUTHOR_DATE: featDate, GIT_COMMITTER_DATE: featDate },
    stdio: "pipe",
  });
  git(["checkout", "master"]);
  const mergeDate = new Date(Date.now() - 30_000).toISOString();
  execFileSync("git", ["merge", "--no-ff", "feat-x", "-m", "Merge feat-x: landed (@vibesquad)"], {
    cwd: repoDir,
    env: { ...env, GIT_AUTHOR_DATE: mergeDate, GIT_COMMITTER_DATE: mergeDate },
    stdio: "pipe",
  });
  const mergeSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  const now = Date.now();
  writeAgent(agentsDir, "rn-fx", [
    createdLine({ ts: now - 100_000, cwd: `/home/u/.vibesquad/worktrees/VibeSquad/feat-x`, profile: "Implement" }),
  ], now - 10_000);

  const snap = await scanTimelineHistory({
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: "vibesquad",
    nowFn: () => now,
  });
  assert.equal(snap.units.length, 1);
  assert.equal(snap.units[0].landedSha, mergeSha);
  assert.equal(snap.units[0].landedAt, Math.floor(Date.parse(mergeDate) / 1000) * 1000);
});
