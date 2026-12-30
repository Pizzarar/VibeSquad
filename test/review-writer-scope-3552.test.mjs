// bug-3552 (@bug): review-writer-scope diagnostics and fail-closed range handling.
// Temp homes and temp git repos only: never reads the host's ~/.vibesquad.
import "./setup/hermetic.mjs";
import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { MAX_BRANCH_COMMITS, defaultGitResult, loadWriterEvidence } from "../server/review-writer-evidence.mjs";
import { inspectReview, promiseWriterEvidence } from "../server/review-risk.mjs";
import {
  branchWriterRuns,
  formatPromiseScopeMetrics,
  formatPromiseScopeNote,
  formatReviewWaits,
  resolveWriterFamilies,
} from "../server/review-writer.mjs";
import { OPENCODE_GO_POOL } from "../server/provider-registry.mjs";

const UNIT = "unit-3552-test";
const T0 = Date.parse("2026-12-23T03:00:00Z");
const MIN = 60 * 1000;

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" });

function commitWithTime(cwd, file, body, ms, extraMsg = "") {
  mkdirSync(join(cwd, file, ".."), { recursive: true });
  writeFileSync(join(cwd, file), body, "utf8");
  git(cwd, ["add", file]);
  const secs = String(Math.floor(ms / 1000));
  execFileSync("git", ["commit", "-q", "-m", `edit ${file}${extraMsg ? `\n\n${extraMsg}` : ""}`], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      GIT_AUTHOR_DATE: `${secs} +0000`,
      GIT_COMMITTER_DATE: `${secs} +0000`,
    },
  });
  return git(cwd, ["rev-parse", "HEAD"]).trim();
}

function writeLog(home, id, cwd, startMs, endMs, writes = [], file = "a.txt") {
  const dir = join(home, "agents");
  mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "created", ts: startMs, cwd },
    ...writes.map((ts) => ({ type: "tool", phase: "call", ts, name: "Write", input: { file_path: join(cwd, file) } })),
    { type: "turn_done", ts: endMs },
  ];
  writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

function withTempRepo(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-3552-"));
    const vsHome = join(dir, ".vibesquad");
    const runnerHome = join(vsHome, "runner");
    const repo = join(dir, "VibeSquad", ".vibesquad", "worktrees", "VibeSquad", UNIT);
    mkdirSync(runnerHome, { recursive: true });
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "master"]);
    git(repo, ["config", "user.name", "Dev"]);
    git(repo, ["config", "user.email", "dev@example.com"]);
    commitWithTime(repo, "init.txt", "root\n", T0 - 10 * MIN);
    git(repo, ["checkout", "-q", "-b", UNIT]);
    const teamsFile = join(vsHome, "teams.json");
    writeFileSync(
      teamsFile,
      JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
      "utf8",
    );
    const profilesPath = join(vsHome, "profiles.json");
    writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
    const prev = {
      VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
      VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
      VIBESQUAD_PROFILES_PATH: process.env.VIBESQUAD_PROFILES_PATH,
      VIBESQUAD_CAPPED_PROVIDERS_PATH: process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH,
    };
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(vsHome, "capped-providers.json");
    try {
      await fn({ dir, vsHome, runnerHome, repo });
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const makeRun = (id, provider, model, cwd, extra = {}) => ({
  id,
  provider,
  model,
  cwd,
  status: "idle",
  title: `Unit · ${id}`,
  labels: { role: "worker", profile: "Implement", branch: UNIT, team: "vibesquad", lane: "vibesquad", ...(extra.labels ?? {}) },
  ...extra,
  ...(extra.labels ? { labels: { role: "worker", profile: "Implement", branch: UNIT, team: "vibesquad", lane: "vibesquad", ...extra.labels } } : {}),
});

test("git timeout/failure in range scoping sets rangeError and never silently widens to branch scope", withTempRepo(async ({ repo, runnerHome }) => {
  const c1 = commitWithTime(repo, "a.txt", "1\n", T0 + 2 * MIN);
  const c2 = commitWithTime(repo, "b.txt", "2\n", T0 + 15 * MIN);
  writeLog(runnerHome, "rn-claude1", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN]);
  writeLog(runnerHome, "rn-gemini1", repo, T0 + 12 * MIN, T0 + 18 * MIN, [T0 + 14 * MIN]);
  const agents = [
    makeRun("rn-claude1", "claude", "claude-opus-5-5", repo),
    makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo),
  ];
  const realGit = async (cwd, args) => {
    try { return git(cwd, args); } catch { return null; }
  };

  for (const [failCmd, expectedReason] of [
    ["merge-base", "merge-base-failed"],
    ["rev-list", "rev-list-failed"],
  ]) {
    const failingGit = async (cwd, args) => {
      if (failCmd === "merge-base" && args[0] === "merge-base" && args.includes("--is-ancestor")) return null;
      if (failCmd === "rev-list" && args[0] === "rev-list" && !args.includes("--count")) return null;
      return realGit(cwd, args);
    };
    const ev = await loadWriterEvidence({ cwd: repo, branch: UNIT, base: c1, runs: agents, git: failingGit, home: runnerHome });
    assert.ok(ev, failCmd);
    assert.equal(ev.range, false, failCmd);
    assert.equal(ev.rangeError, expectedReason, failCmd);

    const got = await resolveWriterFamilies({
      labels: { reviewRange: `${c1}..${c2}` },
      cwd: repo,
      agents,
      evidence: ({ branch, base, runs }) => loadWriterEvidence({ cwd: repo, branch, base, runs, git: failingGit, home: runnerHome }),
    });
    assert.equal(got.scope, "range-failed", `expected range-failed, got ${got.scope}`);
    assert.deepEqual(got.rangeFailures, [{ branch: UNIT, reason: expectedReason }]);
    assert.deepEqual([...got.families].sort(), ["claude", "gemini"], "fail closed: keep all candidates");
  }

  // Truncated rev-list also records range-truncated rather than widening silently.
  const many = Array.from({ length: MAX_BRANCH_COMMITS + 1 }, (_, i) => (i + 1).toString(16).padStart(40, "0")).join("\n");
  const truncGit = async (cwd, args) => (args[0] === "rev-list" && !args.includes("--count") ? `${c2}\n${many}` : realGit(cwd, args));
  const truncEv = await loadWriterEvidence({ cwd: repo, branch: UNIT, base: c1, runs: agents, git: truncGit, home: runnerHome });
  assert.equal(truncEv.range, false);
  assert.equal(truncEv.rangeError, "range-truncated");
}));

test("non-writer Claude records on the same branch (reviewer, Pre-check, lead, digest) yield gemini only", withTempRepo(async ({ repo, runnerHome }) => {
  const c1 = commitWithTime(repo, "a.txt", "1\n", T0 + 2 * MIN);
  const c2 = commitWithTime(repo, "b.txt", "2\n", T0 + 10 * MIN);
  writeLog(runnerHome, "rn-gemini1", repo, T0 + 8 * MIN, T0 + 12 * MIN, [T0 + 9 * MIN]);
  const agents = [
    makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo),
    makeRun("rn-rev-cl", "claude", "claude-opus-5-5", repo, { labels: { profile: "Review" } }),
    makeRun("rn-pre-cl", "claude", "claude-sonnet-5-5", repo, { labels: { profile: "Pre-check - Flash" } }),
    makeRun("rn-lead-cl", "claude", "claude-opus-5-5", repo, { labels: { role: "lead", profile: "Lead - Opus" } }),
    makeRun("rn-dig-cl", "claude", "claude-haiku-5-5", repo, { labels: { digestFor: "rn-gemini1" } }),
  ];
  assert.deepEqual(branchWriterRuns(UNIT, agents).map((a) => a.id), ["rn-gemini1"]);

  const got = await resolveWriterFamilies({
    labels: { reviewRange: `${c1}..${c2}` },
    cwd: repo,
    agents,
    evidence: ({ branch, base, runs }) => loadWriterEvidence({ cwd: repo, branch, base, runs, home: runnerHome }),
  });
  assert.equal(got.scope, "range");
  assert.deepEqual(got.families, ["gemini"]);
}));

test("real mixed range still yields claude+gemini (mixed-writer rule preserved)", withTempRepo(async ({ repo, runnerHome }) => {
  const base = commitWithTime(repo, "base.txt", "0\n", T0);
  commitWithTime(repo, "cl.txt", "claude\n", T0 + 5 * MIN);
  const tip = commitWithTime(repo, "gem.txt", "gemini\n", T0 + 15 * MIN);
  writeLog(runnerHome, "rn-claude1", repo, T0 + 3 * MIN, T0 + 7 * MIN, [T0 + 4 * MIN]);
  writeLog(runnerHome, "rn-gemini1", repo, T0 + 13 * MIN, T0 + 17 * MIN, [T0 + 14 * MIN]);
  const agents = [
    makeRun("rn-claude1", "claude", "claude-opus-5-5", repo),
    makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo),
  ];

  const got = await resolveWriterFamilies({
    labels: { reviewRange: `${base}..${tip}` },
    cwd: repo,
    agents,
    evidence: ({ branch, base: b, runs }) => loadWriterEvidence({ cwd: repo, branch, base: b, runs, home: runnerHome }),
  });
  assert.equal(got.scope, "range");
  assert.deepEqual([...got.families].sort(), ["claude", "gemini"]);
}));

test("Tier A promise scope reports scope='promise' instead of 'branch'", async () => {
  const got = await resolveWriterFamilies({
    labels: { branch: UNIT, reviewRange: "aaa..bbb" },
    cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${UNIT}`,
    agents: [],
    promise: { families: ["claude", "gemini"], branch: UNIT, tip: "b".repeat(40) },
  });
  assert.equal(got.scope, "promise");
  assert.deepEqual(got.families, ["claude", "gemini"]);
  assert.equal(got.source, "branch");
});

test("defaultGitResult distinguishes exit code 0 from non-zero exit and uses a single 5s call (no module-wide retry)", withTempRepo(async ({ repo }) => {
  const ok = await defaultGitResult(repo, ["rev-parse", "--verify", "HEAD"]);
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 0);
  assert.match(ok.out.trim(), /^[0-9a-f]{40}$/);

  const miss = await defaultGitResult(repo, ["rev-parse", "--verify", "--quiet", "no-such-ref-3552^{commit}"]);
  assert.equal(miss.ok, false);
  assert.equal(miss.out, null);
  assert.equal(typeof miss.code, "number");

  // Confirm no 15s retry remains in defaultGitResult.
  const src = readFileSync(new URL("../server/review-writer-evidence.mjs", import.meta.url), "utf8");
  const fnMatch = src.match(/export async function defaultGitResult\([\s\S]*?\n\}/);
  assert.ok(fnMatch, "defaultGitResult function not found");
  assert.equal((fnMatch[0].match(/gitExecOffLoop\(/g) ?? []).length, 1, "defaultGitResult must call gitExecOffLoop exactly once");
  assert.doesNotMatch(src, /GIT_RETRY_TIMEOUT_MS/);
}));

test("agent-duties logs range failures and names a stale folder branch in the Review refusal", withTempRepo(async ({ vsHome, runnerHome, repo }) => {
  const baseSha = commitWithTime(repo, "a.txt", "1\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-gemini1", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN]);
  const agents = [makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo)];

  const before = new Map();
  const on = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    usageProviders: () => [
      { id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 },
      { id: "codex", status: "exhausted", usedPct: 100 },
      { id: "grok-sub", status: "exhausted", usedPct: 100 },
    ],
    cappedProviders: {
      [OPENCODE_GO_POOL]: { capped: true, reason: "cli cap" },
      codex: { capped: true, reason: "cli cap", resetsAt: "2026-12-26T21:57:00.000Z" },
      "grok-sub": { capped: true, reason: "cli cap" },
    },
    log: () => {},
  })(server);
  try {
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
        get: async () => null,
        setLabels: async () => {},
      },
    };
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {
      // Attach client only.
    }
    const req = {
      config: { title: "Rev", cwd: repo, provider: "claude" },
      prompt: "review",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", "review-base": "no-such-ref-3552" },
    };
    await inspectSpawn(routingFixture(before.get("agent.create")), req);
    const logFile = join(vsHome, "teams", "vibesquad", "log.jsonl");
    const metrics = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).text);
    assert.ok(
      metrics.some((m) => m === `review-writer-scope: range-failed branch=${UNIT} reason=base-unresolvable`),
      `expected range-failed metric in:\n${metrics.join("\n")}`,
    );
    assert.ok(
      !metrics.some((m) => m.startsWith("review-writer-scope: branch ")),
      `must not silently log branch scope:\n${metrics.join("\n")}`,
    );

    // The worktree's folder-named branch remains on the review base after switching branches.
    const realBranch = "real-review-branch";
    git(repo, ["checkout", "-q", "-b", realBranch]);
    commitWithTime(repo, "next.txt", "2\n", T0 + 6 * MIN);
    const refused = {
      ...req,
      labels: { ...req.labels, branch: realBranch, "review-base": baseSha, "vs.writer-family": "claude" },
    };
    await assert.rejects(inspectSpawn(routingFixture(before.get("agent.create")), refused), (err) => {
      assert.equal(err.code, "REVIEW_WAITS_WRITER_FAMILY");
      assert.match(err.message, /review waits:/);
      assert.ok(err.message.includes(`Branch "${UNIT}" sits at the review base with no commits in the requested range (base-at-tip).`), err.message);
      assert.match(err.message, /Fast-forward it to the review tip/);
      assert.match(err.message, /label the Review with the real branch/);
      return true;
    });
    const refusalMetrics = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).text);
    assert.ok(refusalMetrics.includes(`review-writer-scope: range-failed branch=${UNIT} reason=base-at-tip`));
  } finally {
    stop?.();
  }
}));

test("M1: formerly fatal range-truncated does not refuse non-Tier-A Review; logs range-failed and keeps all candidates", withTempRepo(async ({ vsHome, runnerHome, repo }) => {
  // Build 1005 commits on master so fork..tip on UNIT has 1 commit while root..tip hits range-truncated.
  git(repo, ["checkout", "-q", "master"]);
  const rootSha = git(repo, ["rev-parse", "HEAD"]).trim();
  const baseSec = Math.floor((T0 - 2000 * 60_000) / 1000);
  const stream = [];
  for (let i = 1; i <= MAX_BRANCH_COMMITS + 2; i++) {
    const msg = `c${i}\n`;
    stream.push(
      `commit refs/heads/master`,
      `author Dev <dev@example.com> ${baseSec + i} +0000`,
      `committer Dev <dev@example.com> ${baseSec + i} +0000`,
      `data ${msg.length}`,
      `${msg.trim()}`,
      i === 1 ? `from ${rootSha}` : ``,
      ``,
    );
  }
  execFileSync("git", ["fast-import", "--quiet"], {
    cwd: repo,
    input: stream.filter((l, idx) => !(l === "" && stream[idx - 1]?.startsWith("data "))).join("\n") + "\n",
  });
  const masterTip = git(repo, ["rev-parse", "master"]).trim();
  git(repo, ["checkout", "-q", "-B", UNIT, masterTip]);
  commitWithTime(repo, "u.txt", "unit work\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-gemini1", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN], "u.txt");
  const agents = [
    makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo),
  ];

  const before = new Map();
  const on = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    usageProviders: () => [
      { id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 },
      { id: "codex", status: "exhausted", usedPct: 100 },
      { id: "grok-sub", status: "exhausted", usedPct: 100 },
    ],
    cappedProviders: {
      [OPENCODE_GO_POOL]: { capped: true, reason: "cli cap" },
      codex: { capped: true, reason: "cli cap", resetsAt: "2026-12-26T21:57:00.000Z" },
      "grok-sub": { capped: true, reason: "cli cap" },
    },
    log: () => {},
  })(server);
  try {
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
        get: async () => null,
        setLabels: async () => {},
      },
    };
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {
      // Attach client only.
    }
    const req = {
      config: { title: "Rev", cwd: repo, provider: "claude" },
      prompt: "review",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", "review-base": rootSha },
    };
    // Independent Claude reviewer MUST be allowed (no range-failed refusal).
    await inspectSpawn(routingFixture(before.get("agent.create")), req);

    // Candidate family (gemini) MUST still be kept (normal family logic routes away from gemini).
    const gemReq = {
      config: { title: "RevG", cwd: repo, provider: "antigravity-cli", model: "gemini-helium-high" },
      prompt: "review",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", "review-base": rootSha },
    };
    const gemOut = await inspectSpawn(routingFixture(before.get("agent.create")), gemReq);
    assert.ok(
      gemOut.config.model !== "gemini-helium-high",
      `expected normal family routing to avoid writer family gemini, got ${gemOut.config.provider}/${gemOut.config.model}`,
    );

    const logFile = join(vsHome, "teams", "vibesquad", "log.jsonl");
    const metrics = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).text);
    assert.ok(
      metrics.some((m) => m === `review-writer-scope: range-failed branch=${UNIT} reason=range-truncated`),
      `expected range-truncated metric in:\n${metrics.join("\n")}`,
    );
    assert.ok(
      !metrics.some((m) => m.includes("refused Review range-failed")),
      `must not refuse on range-failed:\n${metrics.join("\n")}`,
    );
  } finally {
    stop?.();
  }
}));

test("stacked-on-unpushed-batch promise refusal is self-explaining and still refuses as claude+gemini", withTempRepo(async ({ vsHome, runnerHome, repo }) => {
  const prevRunner = process.env.VIBESQUAD_RUNNER_HOME;
  process.env.VIBESQUAD_RUNNER_HOME = runnerHome;
  const rootSha = git(repo, ["rev-parse", "master"]).trim();
  // Simulate origin/master sitting at rootSha while hub58-land-c is unpushed.
  git(repo, ["update-ref", "refs/remotes/origin/master", rootSha]);

  // Claude wrote an elevating path on desk-answer-store.
  git(repo, ["checkout", "-q", "-b", "desk-answer-store", rootSha]);
  commitWithTime(repo, "runner/limits.mjs", "export const LIMIT = 1;\n", T0 + 2 * MIN);
  commitWithTime(repo, "server/desk-answer-store.mjs", "export const store = {};\n", T0 + 3 * MIN);
  writeLog(runnerHome, "rn-claude1", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN, T0 + 2 * MIN + 30_000], "runner/limits.mjs");

  // Unpushed batch branch merges desk-answer-store.
  git(repo, ["checkout", "-q", "-b", "hub58-land-c", rootSha]);
  execFileSync("git", ["merge", "-q", "--no-ff", "desk-answer-store", "-m", "merge desk-answer-store"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      GIT_AUTHOR_DATE: `${Math.floor((T0 + 6 * MIN) / 1000)} +0000`,
      GIT_COMMITTER_DATE: `${Math.floor((T0 + 6 * MIN) / 1000)} +0000`,
    },
  });
  const batchBase = git(repo, ["rev-parse", "HEAD"]).trim();

  // Gemini-only non-elevating commit stacked on top of hub58-land-c.
  git(repo, ["checkout", "-q", "-b", "batch2-fixes", batchBase]);
  const tip = commitWithTime(repo, "docs/note.txt", "tiny gemini fix\n", T0 + 12 * MIN);
  writeLog(runnerHome, "rn-gemini1", repo, T0 + 10 * MIN, T0 + 15 * MIN, [T0 + 11 * MIN], "docs/note.txt");

  const agents = [
    makeRun("rn-claude1", "claude", "claude-opus-5-5", repo, { labels: { branch: "desk-answer-store" } }),
    makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo, { labels: { branch: "batch2-fixes" } }),
  ];
  const reviewRange = `${batchBase.slice(0, 9)}..${tip.slice(0, 9)}`;
  const reqLabels = {
    team: "vibesquad",
    lane: "vibesquad",
    role: "worker",
    profile: "Review",
    branch: "batch2-fixes",
    reviewRange,
  };

  // Verify data structure returned by promiseWriterEvidence and resolveWriterFamilies.
  const risk = await inspectReview(repo, reqLabels);
  assert.equal(risk.elevated, true);
  assert.equal(risk.stakes, "tierA-invariant");
  const ev = await promiseWriterEvidence(repo, reqLabels, risk, agents);
  assert.deepEqual(ev.families, ["claude", "gemini"]);
  assert.equal(ev.promiseContext, undefined, "L4: promiseContext must be built lazily, not eagerly");
  assert.equal(typeof ev.loadPromiseContext, "function");
  const promiseContext = await ev.loadPromiseContext();
  assert.equal(promiseContext.scanBaseRef, "origin/master");
  assert.equal(promiseContext.scanBaseSha, rootSha.slice(0, 9));
  assert.equal(promiseContext.requestedRange, reviewRange);
  assert.deepEqual(promiseContext.riskClasses, ["persistence", "spending-controls"]);
  assert.ok(promiseContext.elevatingPaths.some((p) => p.path === "runner/limits.mjs"));
  assert.ok(promiseContext.elevatingPaths.some((p) => p.path === "server/desk-answer-store.mjs"));
  assert.ok(promiseContext.unpushedBranches.includes("hub58-land-c"));
  assert.ok(promiseContext.unpushedBranches.includes("desk-answer-store"));
  assert.equal(promiseContext.unpushedBaseBranch, "hub58-land-c");
  assert.ok(promiseContext.contributors.some((c) => c.id === "rn-claude1" && c.branch === "desk-answer-store" && c.families.includes("claude")));
  assert.ok(promiseContext.contributors.some((c) => c.id === "rn-gemini1" && c.branch === "batch2-fixes" && c.families.includes("gemini")));

  const resolved = await resolveWriterFamilies({
    labels: reqLabels,
    cwd: repo,
    agents: [],
    promise: { families: ev.families, branch: risk.branch, tip: risk.tip, loadPromiseContext: ev.loadPromiseContext },
  });
  assert.equal(resolved.scope, "promise");
  assert.equal(resolved.loadPromiseContext, ev.loadPromiseContext);
  assert.deepEqual(await resolved.loadPromiseContext(), promiseContext);

  // Full hook refusal test: pin claude on claude+gemini stacked promise scope.
  const before = new Map();
  const on = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    usageProviders: () => [
      { id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 },
      { id: "codex", status: "exhausted", usedPct: 100 },
      { id: "grok-sub", status: "exhausted", usedPct: 100 },
    ],
    cappedProviders: {
      [OPENCODE_GO_POOL]: { capped: true, reason: "cli cap" },
      codex: { capped: true, reason: "cli cap", resetsAt: "2026-12-26T21:57:00.000Z" },
      "grok-sub": { capped: true, reason: "cli cap" },
    },
    log: () => {},
  })(server);
  try {
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
        get: async () => null,
        setLabels: async () => {},
      },
    };
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {
      // Attach client only.
    }
    const req = {
      config: { title: "Rev", cwd: repo, provider: "claude", model: "claude-opus-5-5" },
      prompt: "review",
      labels: reqLabels,
    };
    let caught = null;
    try {
      await inspectSpawn(routingFixture(before.get("agent.create")), req);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "expected Review spawn to be refused");
    assert.equal(caught.code, "REVIEW_WAITS_WRITER_FAMILY");
    const msg = String(caught.message);
    assert.match(msg, /writer=claude\+gemini/);
    assert.match(msg, /runner\/limits\.mjs \(spending-controls\)/);
    assert.match(msg, /server\/desk-answer-store\.mjs \(persistence\)/);
    assert.ok(msg.includes(`origin/master ${rootSha.slice(0, 9)}`), `missing scan base in:\n${msg}`);
    assert.ok(msg.includes(`not reviewRange ${reviewRange}`), `missing requested range in:\n${msg}`);
    assert.match(msg, /unpushed merged branches: .*hub58-land-c/);
    assert.match(msg, /unpushed merged branches: .*desk-answer-store/);
    assert.match(msg, /claude: rn-claude1 \(desk-answer-store\)/);
    assert.match(msg, /gemini: rn-gemini1 \(batch2-fixes\)/);
    assert.match(msg, /land hub58-land-c on master first, or use review override auth/);

    const logFile = join(vsHome, "teams", "vibesquad", "log.jsonl");
    const entries = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const texts = entries.map((e) => e.text);
    assert.ok(texts.some((t) => t === "review-writer-scope: promise branch=batch2-fixes writer=claude+gemini"), texts.join("\n"));
    assert.ok(texts.some((t) => t.startsWith("review-writer: refused Review writer=claude+gemini") && t.includes("scope=promise")), texts.join("\n"));
    assert.ok(texts.some((t) => t.startsWith("review-writer-promise: elevated=persistence,spending-controls") && t.includes("runner/limits.mjs")), texts.join("\n"));
    assert.ok(texts.some((t) => t.startsWith(`review-writer-promise: base=origin/master@${rootSha.slice(0, 9)}`) && t.includes("hub58-land-c")), texts.join("\n"));
    assert.ok(texts.some((t) => t.startsWith("review-writer-promise: writers=") && t.includes("rn-claude1@desk-answer-store")), texts.join("\n"));
    for (const e of entries.filter((x) => x.text.startsWith("review-writer-promise:"))) {
      assert.ok(e.text.length <= 240, `metric exceeds 240 chars: ${e.text.length}`);
    }
  } finally {
    stop?.();
    if (prevRunner === undefined) delete process.env.VIBESQUAD_RUNNER_HOME;
    else process.env.VIBESQUAD_RUNNER_HOME = prevRunner;
  }
}));

test("promise scope formatter caps elevating paths and unpushed branches at 5 + count, and skips single-writer", () => {
  const ctx = {
    scanBaseRef: "origin/master",
    scanBaseSha: "87e763029",
    requestedRange: "ff9152520..83d58e711",
    riskClasses: ["persistence", "spending-controls"],
    elevatingPaths: Array.from({ length: 7 }, (_, i) => ({ path: `server/store-${i}.mjs`, capabilities: ["persistence"] })),
    unpushedBranches: Array.from({ length: 7 }, (_, i) => `branch-${i}`),
    unpushedBaseBranch: "branch-0",
    contributors: [
      { id: "rn-c1", branch: "branch-1", families: ["claude"] },
      { id: "rn-g1", branch: "top-unit", families: ["gemini"] },
    ],
  };
  assert.equal(formatPromiseScopeNote(ctx, ["gemini"]), "");
  assert.deepEqual(formatPromiseScopeMetrics(ctx, ["gemini"]), []);

  const text = formatReviewWaits({ writer: ["claude", "gemini"], pinned: "claude", promiseContext: ctx });
  assert.match(text, /\+2 more \(7 total\)/);
  assert.match(text, /server\/store-4\.mjs/);
  assert.doesNotMatch(text, /server\/store-5\.mjs/);
  assert.match(text, /branch-4/);
  assert.doesNotMatch(text, /branch-5/);
  assert.match(text, /land branch-0 on master first, or use review override auth/);

  const metrics = formatPromiseScopeMetrics(ctx, ["claude", "gemini"]);
  assert.equal(metrics.length, 3);
  assert.equal(metrics[0].refs.length, 7);
  assert.equal(metrics[1].refs.length, 7);
  for (const m of metrics) assert.ok(m.text.length <= 240, `metric exceeds 240: ${m.text}`);
});

test("L1: promise scope note with empty unpushedBranches gives real mixed-writers action", () => {
  const ctx = {
    scanBaseRef: "origin/master",
    scanBaseSha: "87e763029",
    requestedRange: "",
    riskClasses: ["persistence"],
    elevatingPaths: [{ path: "server/store.mjs", capabilities: ["persistence"] }],
    unpushedBranches: [],
    unpushedBaseBranch: "",
    contributors: [
      { id: "rn-c1", branch: UNIT, families: ["claude"] },
      { id: "rn-g1", branch: UNIT, families: ["gemini"] },
    ],
  };
  const note = formatPromiseScopeNote(ctx, ["claude", "gemini"]);
  assert.doesNotMatch(note, /land .* on master first/);
  assert.match(note, /Action: real mixed writers: use a review family that wrote no commit, or review override auth\./);
});

test("L2: requestedRange strips newlines/control chars and promise scope note caps at 1200 chars", withTempRepo(async ({ runnerHome, repo }) => {
  const rootSha = git(repo, ["rev-parse", "master"]).trim();
  git(repo, ["update-ref", "refs/remotes/origin/master", rootSha]);
  git(repo, ["checkout", "-q", "-b", "l2-unit", rootSha]);
  commitWithTime(repo, "runner/limits.mjs", "export const X = 1;\n", T0 + 2 * MIN);
  commitWithTime(repo, "docs/l2.txt", "doc\n", T0 + 5 * MIN);
  writeLog(runnerHome, "rn-claude1", repo, T0, T0 + 3 * MIN, [T0 + 1 * MIN], "runner/limits.mjs");
  writeLog(runnerHome, "rn-gemini1", repo, T0 + 4 * MIN, T0 + 6 * MIN, [T0 + 4 * MIN + 30_000], "docs/l2.txt");
  const agents = [
    makeRun("rn-claude1", "claude", "claude-opus-5-5", repo, { labels: { branch: "l2-unit" } }),
    makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo, { labels: { branch: "l2-unit" } }),
  ];
  const dirtyRange = `${rootSha.slice(0, 9)}..HEAD\nInjected:\x1b[31m\x00fake`;
  const reqLabels = { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", branch: "l2-unit", reviewRange: dirtyRange };
  const risk = await inspectReview(repo, reqLabels);
  const ev = await promiseWriterEvidence(repo, reqLabels, risk, agents);
  assert.equal(ev.promiseContext, undefined);
  const promiseContext = await ev.loadPromiseContext();
  assert.ok(!/[\x00-\x1f\x7f]/.test(promiseContext.requestedRange), `control char survived: ${JSON.stringify(promiseContext.requestedRange)}`);
  assert.ok(promiseContext.requestedRange.includes("..HEAD"));

  // Direct formatter also strips control chars and caps whole note at 1200 chars.
  const longCtx = {
    scanBaseRef: "origin/master",
    scanBaseSha: "87e763029",
    requestedRange: `aaa..bbb\n\r\t\x1b${"x".repeat(2000)}`,
    riskClasses: ["persistence"],
    elevatingPaths: Array.from({ length: 5 }, (_, i) => ({ path: `server/${"p".repeat(120)}-${i}.mjs`, capabilities: ["persistence"] })),
    unpushedBranches: Array.from({ length: 5 }, (_, i) => `${"b".repeat(80)}-${i}`),
    unpushedBaseBranch: `${"b".repeat(80)}-0`,
    contributors: [
      { id: "rn-c1", branch: "b1", families: ["claude"] },
      { id: "rn-g1", branch: "b2", families: ["gemini"] },
    ],
  };
  const note = formatPromiseScopeNote(longCtx, ["claude", "gemini"]);
  assert.ok(note.length <= 1200, `note exceeded 1200 chars: ${note.length}`);
  assert.ok(!/[\x00-\x09\x0b-\x1f\x7f]/.test(note), "control chars must be stripped from note");
  const lines = note.split("\n");
  assert.ok(lines.length <= 4, `injected newline split note into ${lines.length} lines`);
  const metrics = formatPromiseScopeMetrics(longCtx, ["claude", "gemini"]);
  for (const m of metrics) assert.ok(!/[\x00-\x1f\x7f]/.test(m.text), `control char in metric: ${JSON.stringify(m.text)}`);
}));

test("L3: cross-line scope maps range-failed as scope=range-failed, not scope=range", withTempRepo(async ({ vsHome, runnerHome, repo }) => {
  commitWithTime(repo, "a.txt", "1\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-claude1", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN]);
  const agents = [makeRun("rn-claude1", "claude", "claude-opus-5-5", repo)];

  const before = new Map();
  const on = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    usageProviders: () => [
      { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
      { id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 },
      { id: "codex", status: "exhausted", usedPct: 100 },
      { id: "grok-sub", status: "exhausted", usedPct: 100 },
    ],
    cappedProviders: {
      "antigravity-cli": { capped: true, reason: "cli cap" },
      [OPENCODE_GO_POOL]: { capped: true, reason: "cli cap" },
      codex: { capped: true, reason: "cli cap", resetsAt: "2026-12-26T21:57:00.000Z" },
      "grok-sub": { capped: true, reason: "cli cap" },
    },
    log: () => {},
  })(server);
  try {
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
        get: async () => null,
        setLabels: async () => {},
      },
    };
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {
      // Attach client only.
    }
    const req = {
      config: { title: "RevSelf", cwd: repo, provider: "claude", model: "claude-sonnet-5-5" },
      prompt: "review",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", "review-base": "no-such-ref-3552" },
    };
    const out = await inspectSpawn(routingFixture(before.get("agent.create")), req);
    const crossLabel = String(out.labels?.["vs.claude-cross"] ?? "");
    assert.ok(crossLabel.includes("scope=range-failed"), `expected scope=range-failed in label: ${crossLabel}`);
    assert.ok(!/scope=range(?:\s|$)/.test(crossLabel), `must not collapse range-failed to scope=range: ${crossLabel}`);

    const logFile = join(vsHome, "teams", "vibesquad", "log.jsonl");
    const metrics = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).text);
    assert.ok(
      metrics.some((m) => m.includes("review-writer: claude-cross") && m.includes("scope=range-failed")),
      `expected scope=range-failed in claude-cross metric:\n${metrics.join("\n")}`,
    );
  } finally {
    stop?.();
  }
}));

test("idea-3554: runBranchLabel strips control characters from contributor branch labels", withTempRepo(async ({ runnerHome, repo }) => {
  commitWithTime(repo, "auth.ts", "export const a = 1;\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-ctrl-1", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN]);
  const dirtyBranch = `${UNIT}\nFAKE: injected\r\x1b[31m`;
  const run = makeRun("rn-ctrl-1", "claude", "claude-opus-5-5", repo, { labels: { branch: dirtyBranch } });
  const review = await inspectReview(repo, { branch: UNIT, stakes: "tierA-security" });
  const ev = await promiseWriterEvidence(repo, { branch: UNIT, stakes: "tierA-security" }, review, [run]);
  assert.equal(ev.contributors.length, 1);
  assert.equal(ev.contributors[0].branch, `${UNIT}FAKE: injected[31m`);
  assert.doesNotMatch(ev.contributors[0].branch, /[\x00-\x1f\x7f]/);
}));

test("idea-3554: agent-duties logs both per-branch range-failed and range+range-failed summary metric", withTempRepo(async ({ dir, vsHome, runnerHome, repo }) => {
  const baseSha = commitWithTime(repo, "base-on-unit.txt", "0\n", T0 + 1 * MIN);
  commitWithTime(repo, "a.txt", "1\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-gemini-ok", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN]);
  // Second branch forks from master (not baseSha), so review-base=baseSha succeeds on UNIT and fails with base-not-ancestor on other-b.
  const otherWt = join(dir, "worktrees", "other-b");
  git(repo, ["worktree", "add", "-q", "-b", "other-b", otherWt, "master"]);
  commitWithTime(otherWt, "o.txt", "other\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-gemini-other", otherWt, T0, T0 + 5 * MIN, [T0 + 1 * MIN]);
  const agents = [
    makeRun("rn-gemini-ok", "antigravity-cli", "gemini-helium-high", repo, { labels: { branch: UNIT } }),
    makeRun("rn-gemini-other", "antigravity-cli", "gemini-helium-high", otherWt, { labels: { branch: "other-b" } }),
  ];

  const before = new Map();
  const on = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    usageProviders: () => [
      { id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 },
      { id: "codex", status: "exhausted", usedPct: 100 },
      { id: "grok-sub", status: "exhausted", usedPct: 100 },
    ],
    cappedProviders: {
      [OPENCODE_GO_POOL]: { capped: true, reason: "cli cap" },
      codex: { capped: true, reason: "cli cap", resetsAt: "2026-12-26T21:57:00.000Z" },
      "grok-sub": { capped: true, reason: "cli cap" },
    },
    log: () => {},
  })(server);
  try {
    const paseo = {
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
        get: async () => null,
        setLabels: async () => {},
      },
    };
    try {
      await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo });
    } catch {}
    const req = {
      config: { title: "Rev", cwd: repo, provider: "claude" },
      prompt: "review",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", branch: UNIT, unit: "other-b", "review-base": baseSha },
    };
    await inspectSpawn(routingFixture(before.get("agent.create")), req);
    const logFile = join(vsHome, "teams", "vibesquad", "log.jsonl");
    const metrics = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).text);
    assert.ok(
      metrics.some((m) => m.startsWith("review-writer-scope: range-failed branch=other-b ")),
      `expected per-branch range-failed metric in:\n${metrics.join("\n")}`,
    );
    assert.ok(
      metrics.some((m) => m.startsWith(`review-writer-scope: range+range-failed branch=${UNIT} `)),
      `expected range+range-failed summary metric in:\n${metrics.join("\n")}`,
    );
  } finally {
    stop?.();
  }
}));

test("idea-3554: rejecting loadPromiseContext is caught gracefully and does not mask mixed-writer refusal", withTempRepo(async ({ runnerHome, repo }) => {
  commitWithTime(repo, "auth.ts", "export const a = 1;\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-cl-1", repo, T0, T0 + 3 * MIN, [T0 + 1 * MIN]);
  commitWithTime(repo, "auth.ts", "export const a = 2;\n", T0 + 10 * MIN);
  writeLog(runnerHome, "rn-gm-1", repo, T0 + 8 * MIN, T0 + 12 * MIN, [T0 + 9 * MIN]);
  const agents = [
    makeRun("rn-cl-1", "claude", "claude-opus-5-5", repo),
    makeRun("rn-gm-1", "antigravity-cli", "gemini-4-neon", repo),
  ];
  const review = await inspectReview(repo, { branch: UNIT, stakes: "tierA-security" });
  const ev = await promiseWriterEvidence(repo, { branch: UNIT, stakes: "tierA-security" }, review, agents);
  const ctx = await ev.loadPromiseContext();
  assert.equal(ctx.scanBaseRef, "master");

  // Verify resolveWriterFamilies forwards a rejecting loadPromiseContext and callers catching it degrade cleanly.
  const resolved = await resolveWriterFamilies({
    labels: { branch: UNIT }, cwd: repo, perFamily: true,
    promise: { families: ev.families, branch: review.branch, tip: review.tip, loadPromiseContext: async () => { throw new Error("git failed"); } },
  });
  assert.equal(typeof resolved.loadPromiseContext, "function");
  const degraded = await resolved.loadPromiseContext().catch(() => null);
  assert.equal(degraded, null);
  const msg = formatReviewWaits({ writer: resolved.families, independent: true, waitingOn: ["codex"], promiseContext: degraded });
  assert.match(msg, /review waits:/);
}));
