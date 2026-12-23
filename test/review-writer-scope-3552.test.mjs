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
import { branchWriterRuns, resolveWriterFamilies } from "../server/review-writer.mjs";
import { OPENCODE_GO_POOL } from "../server/provider-registry.mjs";

const UNIT = "unit-3552-test";
const T0 = Date.parse("2026-12-23T03:00:00Z");
const MIN = 60 * 1000;

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" });

function commitWithTime(cwd, file, body, ms, extraMsg = "") {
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

function writeLog(home, id, cwd, startMs, endMs, writes = []) {
  const dir = join(home, "agents");
  mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "created", ts: startMs, cwd },
    ...writes.map((ts) => ({ type: "tool", phase: "call", ts, name: "Write", input: { file_path: join(cwd, "a.txt") } })),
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

test("defaultGitResult distinguishes exit code 0 from non-zero exit", withTempRepo(async ({ repo }) => {
  const ok = await defaultGitResult(repo, ["rev-parse", "--verify", "HEAD"]);
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 0);
  assert.match(ok.out.trim(), /^[0-9a-f]{40}$/);

  const miss = await defaultGitResult(repo, ["rev-parse", "--verify", "--quiet", "no-such-ref-3552^{commit}"]);
  assert.equal(miss.ok, false);
  assert.equal(miss.out, null);
  assert.equal(typeof miss.code, "number");
}));

test("agent-duties hook logs review-writer-scope: range-failed instead of silently logging branch", withTempRepo(async ({ vsHome, runnerHome, repo }) => {
  commitWithTime(repo, "a.txt", "1\n", T0 + 2 * MIN);
  writeLog(runnerHome, "rn-gemini1", repo, T0, T0 + 5 * MIN, [T0 + 1 * MIN]);
  const agents = [makeRun("rn-gemini1", "antigravity-cli", "gemini-helium-high", repo)];

  const before = new Map();
  const on = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    usageProviders: () => [{ id: OPENCODE_GO_POOL, status: "exhausted", usedPct: 100 }],
    cappedProviders: { [OPENCODE_GO_POOL]: { capped: true } },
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
  } finally {
    stop?.();
  }
}));
