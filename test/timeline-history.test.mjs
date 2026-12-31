import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open as fsOpen } from "node:fs/promises";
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
  resolveLandingRefs,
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
  assert.equal(parseMergeSubjectUnit("Merge branch 'desk-answer-store' into desk-one-decide"), "desk-answer-store");
  assert.equal(parseMergeSubjectUnit("Merge branch 'darkroom-bin-windowing' (idea-2557)"), "darkroom-bin-windowing");
  assert.equal(parseMergeSubjectUnit("Merge commit 'd7bc9004' into hub48-landing"), null);
  assert.equal(parseMergeSubjectUnit("Merge branch 'feat/x' into main"), null);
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
    { seq: 1, ts: now - 10_000, type: "turn_done", text: "SECRET_MSG_MUST_NOT_LEAK" },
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
    kind: null,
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
    { seq: 1, ts: now - 5_000, type: "turn_done" },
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

test("M1: history emits recorded labels.kind, never routing stakes or reviewer kind", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;

  // Writer with labels.kind="deliver" and stakes="normal"; earlier reviewer with labels.kind="audit".
  writeAgent(agentsDir, "rn-rev-k", [
    createdLine({ ts: now - 500_000, cwd: wt("u-deliver"), profile: "Review", labels: { kind: "audit", stakes: "tierA-security" } }),
  ], now - 10_000);
  writeAgent(agentsDir, "rn-w-k", [
    createdLine({ ts: now - 400_000, cwd: wt("u-deliver"), profile: "Implement", labels: { kind: "DELIVER", stakes: "normal" } }),
  ], now - 10_000);

  // Writer with only stakes (no labels.kind) -> null.
  writeAgent(agentsDir, "rn-w-stakes-only", [
    createdLine({ ts: now - 400_000, cwd: wt("u-stakes-only"), profile: "Implement", labels: { stakes: "normal" } }),
  ], now - 10_000);

  // Writer with no labels.kind, reviewer with labels.kind="pre-check" -> null (don't borrow reviewer kind).
  writeAgent(agentsDir, "rn-rev-only", [
    createdLine({ ts: now - 500_000, cwd: wt("u-rev-kind"), profile: "Review", labels: { kind: "pre-check" } }),
  ], now - 10_000);
  writeAgent(agentsDir, "rn-w-nokind", [
    createdLine({ ts: now - 400_000, cwd: wt("u-rev-kind"), profile: "Implement" }),
  ], now - 10_000);

  // Writer with a stakes value mistakenly stored in labels.kind -> null.
  writeAgent(agentsDir, "rn-w-badkind", [
    createdLine({ ts: now - 400_000, cwd: wt("u-bad-kind"), profile: "Implement", labels: { kind: "normal" } }),
  ], now - 10_000);

  const snap = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: "vibesquad",
    nowFn: () => now, gitLogFn: async () => "",
  });

  assert.equal(snap.units.find(u => u.unit === "u-deliver").kind, "deliver");
  assert.equal(snap.units.find(u => u.unit === "u-stakes-only").kind, null);
  assert.equal(snap.units.find(u => u.unit === "u-rev-kind").kind, null);
  assert.equal(snap.units.find(u => u.unit === "u-bad-kind").kind, null);
});

test("M2: two projects polling at once share one directory walk and bound total read concurrency", async t => {
  const { root, agentsDir } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const repoA = join(root, "ProjA");
  const repoB = join(root, "ProjB");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  const cache = { filesByDir: new Map(), dirs: new Map(), projects: new Map() };

  for (let i = 0; i < 40; i++) {
    const isA = i % 2 === 0;
    writeAgent(agentsDir, `rn-m2-${i}`, [
      createdLine({
        ts: now - 100_000,
        cwd: `/home/u/.vibesquad/worktrees/${isA ? "ProjA" : "ProjB"}/u-${i}`,
        team: isA ? "proja" : "projb",
        profile: "Implement",
      }),
    ], now - 10_000);
  }

  let dirWalks = 0;
  let reads = 0;
  let inFlightReads = 0;
  let maxConcurrentReads = 0;
  const openFn = async (p, flags) => {
    inFlightReads++;
    if (inFlightReads > maxConcurrentReads) maxConcurrentReads = inFlightReads;
    await new Promise(r => setTimeout(r, 2));
    const fh = await fsOpen(p, flags);
    const origClose = fh.close.bind(fh);
    fh.close = async () => {
      inFlightReads--;
      return origClose();
    };
    return fh;
  };

  const [snapA, snapB] = await Promise.all([
    scanTimelineHistory({
      homeDir: root, agentsDir, repoDir: repoA, project: "proja", cache,
      nowFn: () => now, gitLogFn: async () => "",
      onDirWalk: () => { dirWalks++; },
      onFileRead: () => { reads++; },
      openFn,
    }),
    scanTimelineHistory({
      homeDir: root, agentsDir, repoDir: repoB, project: "projb", cache,
      nowFn: () => now, gitLogFn: async () => "",
      onDirWalk: () => { dirWalks++; },
      onFileRead: () => { reads++; },
      openFn,
    }),
  ]);

  assert.equal(dirWalks, 1, "two cold projects polling at once must perform one directory walk");
  assert.equal(reads, 40, "each file must be read once across both projects");
  assert.ok(maxConcurrentReads <= 16, `expected <= 16 concurrent reads, got ${maxConcurrentReads}`);
  assert.equal(snapA.units.length, 20);
  assert.equal(snapB.units.length, 20);

  // Also verify getTimelineHistory reuses fresh dir snapshot for a second project polling inside refreshIntervalMs.
  const optsB = {
    homeDir: root, agentsDir, repoDir: repoB, project: "projb", cache,
    nowFn: () => now + 1000, gitLogFn: async () => "",
    onDirWalk: () => { dirWalks++; },
    reuseDirIfFreshMs: HISTORY_REFRESH_INTERVAL_MS,
  };
  await scanTimelineHistory(optsB);
  assert.equal(dirWalks, 1, "fresh directory snapshot must be reused within refreshIntervalMs");
});

test("M3: open uses O_NOFOLLOW and validates handle (rejects swapped symlink, swapped file, and directory)", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;

  // File that will be swapped with a symlink right between lstat and open.
  const symRaceFile = writeAgent(agentsDir, "rn-sym-race", [
    createdLine({ ts: now - 100_000, cwd: wt("orig-sym"), profile: "Implement" }),
  ], now - 10_000);
  const secretTarget = join(root, "secret.jsonl");
  writeFileSync(secretTarget, JSON.stringify(createdLine({ ts: now - 50_000, cwd: wt("secret-unit"), profile: "Implement" })) + "\n");

  // File that will be swapped with a brand-new regular file (different inode) right between lstat and open.
  const swapRaceFile = writeAgent(agentsDir, "rn-swap-race", [
    createdLine({ ts: now - 100_000, cwd: wt("orig-swap"), profile: "Implement" }),
  ], now - 10_000);
  const origSwapIno = statSync(swapRaceFile).ino;
  const replacementTmp = join(root, "replacement.jsonl");
  writeFileSync(replacementTmp, JSON.stringify(createdLine({ ts: now - 50_000, cwd: wt("swapped-unit"), profile: "Implement" })) + "\n");
  utimesSync(replacementTmp, (now - 10_000) / 1000, (now - 10_000) / 1000);
  assert.notEqual(statSync(replacementTmp).ino, origSwapIno, "replacement file must have distinct inode");

  // Directory masquerading with .jsonl suffix.
  mkdirSync(join(agentsDir, "rn-dir.jsonl"), { recursive: true });

  // Normal untouched file.
  writeAgent(agentsDir, "rn-good", [
    createdLine({ ts: now - 100_000, cwd: wt("good-unit"), profile: "Implement" }),
  ], now - 10_000);

  const readPaths = [];
  const openFlagsSeen = [];
  const openFn = async (p, flags) => {
    openFlagsSeen.push(flags);
    if (p === symRaceFile) {
      unlinkSync(symRaceFile);
      symlinkSync(secretTarget, symRaceFile);
    } else if (p === swapRaceFile) {
      renameSync(replacementTmp, swapRaceFile);
    }
    return fsOpen(p, flags);
  };

  const snap = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: "vibesquad",
    nowFn: () => now, gitLogFn: async () => "",
    onFileRead: p => readPaths.push(p),
    openFn,
  });

  assert.deepEqual(snap.units.map(u => u.unit), ["good-unit"]);
  assert.equal(readPaths.includes(symRaceFile), false, "symlink race target must never be read");
  assert.equal(readPaths.includes(swapRaceFile), false, "swapped file must never be read");
  assert.equal(openFlagsSeen.length >= 1, true);
  // On Linux, O_NOFOLLOW is non-zero and must be passed to open().
  const { constants } = await import("node:fs");
  if (constants.O_NOFOLLOW) {
    for (const f of openFlagsSeen) {
      assert.equal((f & constants.O_NOFOLLOW) !== 0, true, "open must pass O_NOFOLLOW");
    }
  }
});

test("item 4: keeps last good snapshot when git log fails on both refs", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  let clock = 1_800_000_000_000;
  const sha = "f".repeat(40);
  const mergeSec = Math.floor((clock - 50_000) / 1000);
  writeAgent(agentsDir, "rn-keep", [
    createdLine({ ts: clock - 100_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/kept-unit", profile: "Implement" }),
  ], clock - 10_000);

  let failGit = false;
  const refsTried = [];
  let releaseFail;
  const failDone = new Promise(resolve => { releaseFail = resolve; });

  const opts = {
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: "vibesquad",
    nowFn: () => clock,
    refreshIntervalMs: HISTORY_REFRESH_INTERVAL_MS,
    gitLogFn: async (_repoDir, ref) => {
      if (!failGit) return `${sha}\0${mergeSec}\0Merge kept-unit: landed (@vibesquad)\n`;
      refsTried.push(ref);
      if (refsTried.length >= 2) releaseFail();
      throw new Error(`git log failed for ${ref}`);
    },
  };

  // Seed good snapshot.
  assert.equal(getTimelineHistory(opts), null);
  const first = await waitFor(() => getTimelineHistory(opts));
  assert.ok(first);
  assert.equal(first.units.length, 1);
  assert.equal(first.units[0].landedSha, sha);
  assert.equal(first.units[0].landedAt, mergeSec * 1000);

  // Trigger refresh where BOTH origin/master and master fail.
  failGit = true;
  clock += HISTORY_REFRESH_INTERVAL_MS + 1000;
  const during = getTimelineHistory(opts);
  assert.equal(during.units[0].landedSha, sha);
  await failDone;
  await new Promise(r => setTimeout(r, 30));

  const after = getTimelineHistory(opts);
  assert.ok(after, "previous good snapshot must remain");
  assert.equal(after.generatedAt, first.generatedAt, "failed git log must not replace snapshot");
  assert.equal(after.units[0].landedSha, sha, "landedSha must not be wiped to null");
  assert.equal(after.units[0].landedAt, mergeSec * 1000, "landedAt must not be wiped to null");
  assert.deepEqual(refsTried, ["origin/master", "master"]);
});

test("missing origin/master and master refs still load history and refresh until merges load, then preserve good snapshot", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  let clock = 1_800_000_000_000;
  const sha = "a".repeat(40);
  const mergeSec = Math.floor((clock - 20_000) / 1000);
  writeAgent(agentsDir, "rn-u1", [
    createdLine({ ts: clock - 100_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/unit-one", profile: "Implement" }),
  ], clock - 10_000);

  let mode = "missing-ref";
  const missingErr = (ref) => Object.assign(new Error(`fatal: ambiguous argument '${ref}': unknown revision or path not in the working tree.`), {
    stderr: `fatal: ambiguous argument '${ref}': unknown revision or path not in the working tree.`,
  });
  const opts = {
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: "vibesquad",
    nowFn: () => clock,
    refreshIntervalMs: HISTORY_REFRESH_INTERVAL_MS,
    gitLogFn: async (_repoDir, ref) => {
      if (mode === "missing-ref") throw missingErr(ref);
      return `${sha}\0${mergeSec}\0Merge unit-one: landed (@vibesquad)\n`;
    },
  };

  assert.equal(getTimelineHistory(opts), null);
  const first = await waitFor(() => getTimelineHistory(opts));
  assert.deepEqual(first.units.map(u => u.unit), ["unit-one"]);
  assert.equal(first.units[0].landedSha, null);

  // Refresh while refs are still absent still discovers new units.
  writeAgent(agentsDir, "rn-u2", [
    createdLine({ ts: clock - 90_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/unit-two", profile: "Implement" }),
  ], clock - 5_000);
  clock += HISTORY_REFRESH_INTERVAL_MS + 1000;
  const second = await waitFor(() => {
    const snap = getTimelineHistory(opts);
    return snap?.units?.some(u => u.unit === "unit-two") ? snap : null;
  });
  assert.deepEqual(second.units.map(u => u.unit).sort(), ["unit-one", "unit-two"]);

  // Once merges load successfully, a later missing-ref failure must NOT wipe landedSha.
  mode = "ok";
  clock += HISTORY_REFRESH_INTERVAL_MS + 1000;
  const landed = await waitFor(() => {
    const snap = getTimelineHistory(opts);
    return snap?.units?.find(u => u.unit === "unit-one")?.landedSha === sha ? snap : null;
  });
  assert.equal(landed.units.find(u => u.unit === "unit-one").landedSha, sha);

  mode = "missing-ref";
  clock += HISTORY_REFRESH_INTERVAL_MS + 1000;
  getTimelineHistory(opts);
  await new Promise(r => setTimeout(r, 40));
  const after = getTimelineHistory(opts);
  assert.equal(after.generatedAt, landed.generatedAt, "missing-ref error after good merge scan keeps previous snapshot");
  assert.equal(after.units.find(u => u.unit === "unit-one").landedSha, sha);
});

function initGitEnv() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

function makeCommitWithMerge(repoDir, { baseBranch = "main", unit = "feat-main", joinBranch = null, offsetBaseSec = 180, offsetFeatSec = 120, offsetMergeSec = 30 } = {}) {
  const env = initGitEnv();
  const git = (args, dateIso) => execFileSync("git", args, {
    cwd: repoDir,
    env: dateIso ? { ...env, GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso } : env,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
  const now = Date.now();
  const isoAt = sec => new Date(now - sec * 1000).toISOString();
  git(["init", "-b", baseBranch]);
  writeFileSync(join(repoDir, "a.txt"), "base\n");
  git(["add", "a.txt"]);
  git(["commit", "-m", "base"], isoAt(offsetBaseSec));
  if (joinBranch) {
    git(["branch", joinBranch]);
    git(["checkout", "-b", unit]);
    writeFileSync(join(repoDir, "a.txt"), `${unit}\n`);
    git(["add", "a.txt"]);
    git(["commit", "-m", unit], isoAt(offsetFeatSec));
    git(["checkout", joinBranch]);
    git(["merge", "--no-ff", unit, "-m", "merge: join slice"], isoAt(offsetFeatSec - 20));
    git(["checkout", baseBranch]);
    const mergeDate = isoAt(offsetMergeSec);
    git(["merge", "--no-ff", joinBranch, "-m", `Merge ${joinBranch}: landed join (@efi)`], mergeDate);
    return { now, mergeSha: git(["rev-parse", "HEAD"]), mergeTs: Math.floor(Date.parse(mergeDate) / 1000) * 1000 };
  }
  git(["checkout", "-b", unit]);
  writeFileSync(join(repoDir, "a.txt"), `${unit}\n`);
  git(["add", "a.txt"]);
  git(["commit", "-m", unit], isoAt(offsetFeatSec));
  git(["checkout", baseBranch]);
  const mergeDate = isoAt(offsetMergeSec);
  git(["merge", "--no-ff", unit, "-m", `Merge ${unit}: landed (@efi)`], mergeDate);
  return { now, mergeSha: git(["rev-parse", "HEAD"]), mergeTs: Math.floor(Date.parse(mergeDate) / 1000) * 1000 };
}

test("idea-4585: local main-only repo finds merge and join-branch landings via refs/heads/main", async t => {
  const { root, agentsDir, repoDir, teamsConfig } = mkSandbox(t);
  const { now, mergeTs } = makeCommitWithMerge(repoDir, { baseBranch: "main", unit: "efi-slice", joinBranch: "efi-join" });
  const env = initGitEnv();
  const git = args => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf8", stdio: "pipe" }).trim();
  const mainSha = git(["rev-parse", "main"]);
  assert.deepEqual(
    resolveLandingRefs(repoDir),
    [{ ref: "main", fullRef: "refs/heads/main", branch: "main", sha: mainSha.toLowerCase() }],
  );

  // Also include a unit literally named "main" to confirm loadBranchStates skips the resolved landing branch.
  writeAgent(agentsDir, "rn-efi", [
    createdLine({ ts: now - 160_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/efi-slice", profile: "Implement" }),
  ], now - 5_000);
  writeAgent(agentsDir, "rn-main-branch", [
    createdLine({ ts: now - 160_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/main", profile: "Implement" }),
  ], now - 5_000);

  const snap = await scanTimelineHistory({ homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", nowFn: () => now });
  const efi = snap.units.find(u => u.unit === "efi-slice");
  assert.equal(efi.landedAt, mergeTs, "join-branch unit on main must resolve landing timestamp");
  assert.equal(efi.landedSha, null, "join-branch arrival without own merge uses null sha");
  const mainUnit = snap.units.find(u => u.unit === "main");
  assert.equal(mainUnit.landedAt, null);
});

test("idea-4585: origin/HEAD takes precedence over fallback order, dangling origin/HEAD falls through, and origin/main beats origin/master when unset", async t => {
  const { root, agentsDir, repoDir, teamsConfig } = mkSandbox(t);
  const { now, mergeSha, mergeTs } = makeCommitWithMerge(repoDir, { baseBranch: "main", unit: "efi-origin" });
  const env = initGitEnv();
  const git = args => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf8", stdio: "pipe" }).trim();
  const mainSha = git(["rev-parse", "main"]).toLowerCase();
  const baseSha = git(["rev-parse", "main^1"]).toLowerCase();

  // Create origin/main at mergeSha, origin/master at baseSha (lacks merge).
  git(["update-ref", "refs/remotes/origin/main", mergeSha]);
  git(["update-ref", "refs/remotes/origin/master", baseSha]);
  // Without origin/HEAD: origin/main precedes origin/master.
  assert.deepEqual(resolveLandingRefs(repoDir).map(r => r.ref), ["origin/main", "origin/master", "main"]);

  // Dangling origin/HEAD falls through to origin/main.
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);
  assert.deepEqual(resolveLandingRefs(repoDir).map(r => r.ref), ["origin/main", "origin/master", "main"]);

  // Explicit origin/HEAD -> origin/master puts origin/master first (VibeSquad unchanged).
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"]);
  assert.deepEqual(resolveLandingRefs(repoDir).map(r => r.ref), ["origin/master", "origin/main", "main"]);

  // Explicit origin/HEAD -> origin/trunk (custom branch) puts origin/trunk first.
  git(["update-ref", "refs/remotes/origin/trunk", mainSha]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
  assert.deepEqual(resolveLandingRefs(repoDir).map(r => r.ref), ["origin/trunk", "origin/main", "origin/master", "main"]);

  // Point origin/HEAD -> origin/main and move local main back to baseSha to prove scan reads origin/main, not local main.
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  git(["update-ref", "refs/heads/main", baseSha]);
  writeAgent(agentsDir, "rn-efi-o", [
    createdLine({ ts: now - 160_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/efi-origin", profile: "Implement" }),
  ], now - 5_000);
  const snap = await scanTimelineHistory({ homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", nowFn: () => now });
  assert.equal(snap.units.find(u => u.unit === "efi-origin").landedSha, mergeSha);
  assert.equal(snap.units.find(u => u.unit === "efi-origin").landedAt, mergeTs);
});

test("idea-4585: repo with neither main nor master nor origin/HEAD returns no crash and no landed cards", async t => {
  const { root, agentsDir, repoDir, teamsConfig } = mkSandbox(t);
  const { now } = makeCommitWithMerge(repoDir, { baseBranch: "dev", unit: "dev-unit" });
  assert.deepEqual(resolveLandingRefs(repoDir), []);

  writeAgent(agentsDir, "rn-dev", [
    createdLine({ ts: now - 160_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/dev-unit", profile: "Implement" }),
  ], now - 5_000);

  // Direct scan returns null (same missing-ref contract).
  assert.equal(
    await scanTimelineHistory({ homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", nowFn: () => now }),
    null,
  );
  // Cached status path returns snapshot with no landed cards and does not crash.
  const opts = { homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", nowFn: () => now };
  assert.equal(getTimelineHistory(opts), null);
  const snap = await waitFor(() => getTimelineHistory(opts));
  assert.ok(snap);
  assert.equal(snap.units.length, 1);
  assert.equal(snap.units[0].landedAt, null);
  assert.equal(snap.units[0].landedSha, null);
});

test("idea-4585: landing cache invalidates when resolved default ref changes from local main to origin/main", async t => {
  const { root, agentsDir, repoDir, teamsConfig } = mkSandbox(t);
  const { now } = makeCommitWithMerge(repoDir, { baseBranch: "main", unit: "first-unit" });
  const env = initGitEnv();
  const git = (args, dateIso) => execFileSync("git", args, {
    cwd: repoDir,
    env: dateIso ? { ...env, GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso } : env,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
  const cache = { filesByDir: new Map(), dirs: new Map(), projects: new Map(), landings: new Map() };

  writeAgent(agentsDir, "rn-1", [
    createdLine({ ts: now - 160_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/first-unit", profile: "Implement" }),
  ], now - 5_000);
  await scanTimelineHistory({ homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", cache, nowFn: () => now });
  const key = `vibesquad\0${repoDir}`;
  assert.equal(cache.landings.get(key)?.masterRef, "refs/heads/main");

  // Add origin/main with a second commit merged via join branch; local main stays behind.
  const oldMain = git(["rev-parse", "main"]);
  git(["branch", "j2"]);
  git(["checkout", "-b", "second-unit"]);
  writeFileSync(join(repoDir, "b.txt"), "second\n");
  git(["add", "b.txt"]);
  git(["commit", "-m", "second"], new Date(now - 20_000).toISOString());
  git(["checkout", "j2"]);
  git(["merge", "--no-ff", "second-unit", "-m", "merge: join 2"], new Date(now - 15_000).toISOString());
  const joinMergeDate = new Date(now - 10_000).toISOString();
  git(["checkout", "--detach", oldMain]);
  git(["merge", "--no-ff", "j2", "-m", "Merge j2: landed (@efi)"], joinMergeDate);
  const newOriginSha = git(["rev-parse", "HEAD"]);
  git(["checkout", "main"]);
  git(["update-ref", "refs/remotes/origin/main", newOriginSha]);

  writeAgent(agentsDir, "rn-2", [
    createdLine({ ts: now - 50_000, cwd: "/home/u/.vibesquad/worktrees/VibeSquad/second-unit", profile: "Implement" }),
  ], now - 1_000);
  const snap2 = await scanTimelineHistory({ homeDir: root, rootDir: root, teamsConfig, project: "vibesquad", cache, nowFn: () => now });
  assert.equal(cache.landings.get(key)?.masterRef, "refs/remotes/origin/main");
  assert.equal(snap2.units.find(u => u.unit === "second-unit").landedAt, Math.floor(Date.parse(joinMergeDate) / 1000) * 1000);
});
