import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { HUB_LEAD_RULES, createPlugin, leadFallbackPack, rolePack } from "../server/hooks/agent-duties.ts";
import { VS_TOOLS, callTool, createContext } from "../server/mcp/tools.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { formatReviewOverrideAuth, formatReviewOverrideWindowAuth } from "../server/route-override.mjs";

const home = process.env.VIBESQUAD_HOME;
const team = "vibesquad";
const lane = "bug-chaser";
const logFile = join(home, "teams", team, "log.jsonl");
mkdirSync(join(home, "teams", team), { recursive: true });
writeFileSync(join(home, "teams.json"), JSON.stringify({
  teams: [{ id: team, lanes: [{ id: team }, { id: lane }] }, { id: "squad-b", lanes: [{ id: "squad-b" }, { id: lane }] }],
}));
process.env.VIBESQUAD_PROFILES_PATH = join(home, "profiles.json");
writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }));

const lead = { id: "rn-lead", role: "lead", lane, team };
const hub = { id: "rn-hub", role: "lead", lane: team, team, overlord: true };
const hubAgent = { id: hub.id, labels: { role: "lead", team, lane: team } };

const resetLog = () => writeFileSync(logFile, "");
const readLogEntries = (file = logFile) => {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
};
const roundMetrics = (branch, file = logFile) =>
  readLogEntries(file).filter(e => e.type === "metric" && String(e.text ?? "").includes(`review-rounds: branch=${branch} `));

let seq = Date.now() - 60_000;
const nextIso = () => new Date(seq++).toISOString();

function logVerdict({ reviewer, branch, line, profile = "Review - Gemini", file = logFile }) {
  appendFileSync(file, JSON.stringify({
    ts: nextIso(),
    type: "done",
    agent: reviewer,
    lane,
    text: line,
    refs: [reviewer],
    verdict: { reviewer, profile, line, branch, writer_family: "claude", findings: [] },
  }) + "\n");
}

function logDecision({ agent, text, type = "decision", authority }) {
  const ts = nextIso();
  const reviewOverrideAuthority = authority !== undefined
    ? authority
    : (type === "decision" ? (String(agent).startsWith("rn-") ? "overlord" : "owner") : undefined);
  appendFileSync(logFile, JSON.stringify({
    ts, type, agent, lane: team, text, refs: [],
    ...(reviewOverrideAuthority ? { reviewOverrideAuthority } : {}),
  }) + "\n");
  return ts;
}

function makeRoster(agents, timelines = {}) {
  return {
    agents: {
      list: async () => ({ entries: agents.map(agent => ({ agent })) }),
      ref: id => ({
        timeline: {
          refetch: async () => ({
            entries: timelines[id]
              ? [{ item: { type: "assistant_message", text: timelines[id] }, turnEnd: true }]
              : [],
          }),
        },
      }),
    },
  };
}

function rig(t, branch, record = lead, { cwd: customCwd, omitBranchLabel = false, mutate = (req) => req, verify = async () => record } = {}) {
  resetLog();
  const cwd = customCwd ?? `/home/u/.vibesquad/worktrees/VibeSquad/${branch}`;
  const handlers = new Map();
  let now = 0;
  const stop = createPlugin({
    startWatcher: false,
    log() {},
    cappedProviders: {},
    usageProviders: [],
    dispatchSlots: createDispatchSlots({ clock: () => now, ttlMs: 1 }),
  })({
    before: (name, fn) => (handlers.set(name, fn), () => {}),
    on: () => () => {},
  });
  t.after(() => stop());
  const caller = record ? { id: record.id, token: "test" } : null;
  const posts = [];
  const backend = new RunnerBackend({
    client: {
      requireRunning: async () => { now += 10; },
      verifyAgent: (...a) => verify(...a),
      request: async (_m, _r, body) => { posts.push(body); return { id: `rn-spawn-${posts.length}` }; },
    },
    hooks: { before: (name, payload) => handlers.get(name)(payload) },
  });
  backend.fetchAgent = async id => ({ agent: { id, ...posts.at(-1), labels: posts.at(-1).meta.labels } });
  backend.refreshLaneWhosHere = async () => {};
  const create = req => backend.createAgent({ ...mutate(req), caller });
  const ctx = createContext({
    env: {}, cwd, exp14: false,
    identity: { team, lane, ...(caller && { agentId: caller.id, token: caller.token }) },
    loadProfiles: async () => DEFAULT_PACK_PROFILES,
    withBackend: async (_, fn) => fn({ createAgent: create, verifyAgent: async () => record }),
    writeLog: async () => {},
  });
  const writer = {
    id: "rn-impl", cwd, provider: "claude", model: "claude-sonnet-5-5", status: "idle",
    labels: { role: "worker", profile: "Implement", team, lane, branch },
  };
  const spawnReview = (opts = {}) => callTool(ctx, "spawn_worker", {
    title: `Review ${branch}`,
    profile: "Review",
    prompt: "Check changes",
    labels: { ...(omitBranchLabel ? {} : { branch }), "vs.writer-family": "claude", ...(opts.labels ?? {}) },
    ...(opts.overrideAuthRef ? { overrideAuthRef: opts.overrideAuthRef } : {}),
    ...(opts.overrideReason ? { overrideReason: opts.overrideReason } : {}),
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.profile ? { profile: opts.profile } : {}),
  });
  return { posts, spawnReview, setPaseo: stop.setPaseo, writer, cwd };
}

test("no round cap: rounds 1, 2, 3 (2 FAILs) and 5 (4 FAILs) spawn with no ref and log metric once fails >= 2", async t => {
  const branch = "unit-cap-basic";
  const { posts, spawnReview, setPaseo, writer } = rig(t, branch);
  setPaseo(makeRoster([hubAgent, writer]));

  // Round 1 (0 FAILs) -> allowed, no metric line
  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics(branch).length, 0);

  // Round 2 (1 FAIL) -> allowed, no metric line
  logVerdict({ reviewer: "rn-r1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  await spawnReview();
  assert.equal(posts.length, 2);
  assert.equal(roundMetrics(branch).length, 0);

  // Round 3 (2 FAILs) -> allowed with NO ref, logs one metric line with branch + count
  logVerdict({ reviewer: "rn-r2", branch, line: "FAIL 0/2/0 bbbbbbb" });
  await spawnReview();
  assert.equal(posts.length, 3);
  let metrics = roundMetrics(branch);
  assert.equal(metrics.length, 1);
  assert.match(metrics[0].text, /review-rounds: branch=unit-cap-basic fails=2\b/);

  // Round 5 (4 FAILs) -> allowed with NO ref, logs another metric line with count=4
  logVerdict({ reviewer: "rn-r3", branch, line: "FAIL 1/0/0 ccccccc" });
  logVerdict({ reviewer: "rn-r4", branch, line: "FAIL 0/1/0 ddddddd" });
  await spawnReview();
  assert.equal(posts.length, 4);
  metrics = roundMetrics(branch);
  assert.equal(metrics.length, 2);
  assert.match(metrics[1].text, /review-rounds: branch=unit-cap-basic fails=4\b/);
});

test("PASS, NO-VERDICT, UX Review, and active/initializing reviews do NOT count in the review-rounds metric", async t => {
  const branch = "unit-cap-exclusions";
  const { posts, spawnReview, setPaseo, writer, cwd } = rig(t, branch);

  // 1 real completed FAIL
  logVerdict({ reviewer: "rn-r1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  // PASS does not count
  logVerdict({ reviewer: "rn-r-pass", branch, line: "PASS 0/0/0 bbbbbbb" });
  // NO-VERDICT (no attested verdict field) does not count
  appendFileSync(logFile, JSON.stringify({
    ts: nextIso(), type: "done", agent: "rn-r-nv", lane, text: "NO-VERDICT: timed out", refs: ["rn-r-nv"],
  }) + "\n");
  // UX Review verdict row does not count
  logVerdict({ reviewer: "rn-ux-1", branch, line: "FAIL 1/0/0 ccccccc", profile: "UX Review" });

  // Active/initializing/starting reviews in roster do NOT count (even if their timeline has FAIL)
  const agents = [
    hubAgent,
    writer,
    { id: "rn-r1", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } }, // same id as log -> deduped
    { id: "rn-running", cwd, status: "running", labels: { role: "worker", profile: "Review", team, lane, branch } },
    { id: "rn-init", cwd, status: "initializing", labels: { role: "worker", profile: "Review", team, lane, branch } },
    { id: "rn-starting", cwd, status: "starting", labels: { role: "worker", profile: "Review", team, lane, branch } },
    { id: "rn-ux-live", cwd, status: "idle", labels: { role: "worker", profile: "UX Review", team, lane, branch } },
    { id: "rn-pass-live", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } },
    { id: "rn-nv-live", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } },
  ];
  const timelines = {
    "rn-r1": "FAIL 1/0/0 aaaaaaa",
    "rn-running": "FAIL 1/0/0 ddddddd",
    "rn-init": "FAIL 1/0/0 eeeeeee",
    "rn-starting": "FAIL 1/0/0 fffffff",
    "rn-ux-live": "FAIL 1/0/0 1111111",
    "rn-pass-live": "PASS 0/0/0 2222222",
    "rn-nv-live": "Looks mostly fine, forgot verdict line",
  };
  setPaseo(makeRoster(agents, timelines));

  // Only 1 qualifying FAIL -> no metric line
  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics(branch).length, 0);

  // Add a 2nd completed code Review FAIL (from runner timeline only, not in log) -> allowed, logs fails=2
  agents.push({ id: "rn-r2-live", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } });
  timelines["rn-r2-live"] = "FAIL 0/1/0 3333333";
  setPaseo(makeRoster(agents, timelines));
  await spawnReview();
  assert.equal(posts.length, 2);
  assert.equal(roundMetrics(branch).length, 1);
  assert.match(roundMetrics(branch)[0].text, /fails=2\b/);

  // UX Review spawn itself does not emit a code Review metric line
  await spawnReview({ profile: "UX Review" });
  assert.equal(posts.length, 3);
  assert.equal(roundMetrics(branch).length, 1);
});

test("different branch with 2 FAILs does NOT emit a metric for a fresh branch", async t => {
  const fresh = "unit-fresh-branch";
  const { posts, spawnReview, setPaseo, writer } = rig(t, fresh);
  setPaseo(makeRoster([hubAgent, writer]));

  logVerdict({ reviewer: "rn-other-1", branch: "unit-other-branch", line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-other-2", branch: "unit-other-branch", line: "FAIL 2/0/0 bbbbbbb" });

  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics(fresh).length, 0);
});

test("same-family reviews and unauthorized pins are STILL refused at round 3+ (2+ FAILs)", async t => {
  const branch = "unit-cap-still-guarded";
  const { posts, spawnReview, setPaseo, writer } = rig(t, branch);
  setPaseo(makeRoster([hubAgent, writer]));

  logVerdict({ reviewer: "rn-r1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-r2", branch, line: "FAIL 1/1/0 bbbbbbb" });

  // Unauthorized provider/model pin -> STILL refused
  await assert.rejects(
    () => spawnReview({ provider: "gemini", model: "gemini-2.5-pro" }),
    /REVIEW_OVERRIDE_UNAUTHORIZED/,
  );

  // Pin with bogus overrideAuthRef -> STILL refused
  await assert.rejects(
    () => spawnReview({ provider: "gemini", model: "gemini-2.5-pro", overrideReason: "try", overrideAuthRef: "not-a-timestamp" }),
    /REVIEW_OVERRIDE_UNAUTHORIZED/,
  );

  // Same-family review (writer=claude, pinned reviewer=claude) with valid Overlord pin ref -> STILL refused for writer independence
  const overlordRef = logDecision({
    agent: hub.id,
    text: formatReviewOverrideAuth({ caller: lead.id, lane, note: "pin only" }),
  });
  await assert.rejects(
    () => spawnReview({ provider: "claude", model: "claude-sonnet-5-5", overrideReason: "same family test", overrideAuthRef: overlordRef }),
    /writer'?s own family|same-family|refused/i,
  );
  assert.equal(posts.length, 0);

  // Unpinned cross-family review at round 3 -> succeeds with NO ref and logs fails=2
  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics(branch).length, 1);
  assert.match(roundMetrics(branch)[0].text, /fails=2\b/);
});

test("M1: reviewer without branch label resolves actual Git branch from cwd even when folder name differs", async t => {
  const repoDir = join(home, "m1-repo");
  const wtDir = join(home, "worktrees", "folder-differs-from-branch");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(home, "worktrees"), { recursive: true });
  const git = (cwd, args) => execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@t" },
    stdio: "pipe",
  });
  git(repoDir, ["init", "-b", "master"]);
  writeFileSync(join(repoDir, "a.txt"), "init\n");
  git(repoDir, ["add", "a.txt"]);
  git(repoDir, ["commit", "-m", "init"]);
  git(repoDir, ["worktree", "add", "-b", "unit-real-branch", wtDir]);
  writeFileSync(join(wtDir, "a.txt"), "change\n");
  git(wtDir, ["add", "a.txt"]);
  git(wtDir, ["commit", "-m", "change"]);

  const { posts, spawnReview, setPaseo, writer } = rig(t, "unit-real-branch", lead, { cwd: wtDir, omitBranchLabel: true });
  // Normal Review log snapshot omits verdict.branch, and historical reviewer runs omit branch/unit labels.
  appendFileSync(logFile, JSON.stringify({
    ts: nextIso(),
    type: "done",
    agent: "rn-m1-log",
    lane,
    text: "FAIL 1/0/0 aaaaaaa",
    refs: ["rn-m1-log"],
    verdict: { reviewer: "rn-m1-log", profile: "Review - Gemini", line: "FAIL 1/0/0 aaaaaaa", writer_family: "claude", findings: [] },
  }) + "\n");
  const agents = [
    hubAgent,
    writer,
    { id: "rn-m1-log", cwd: wtDir, status: "idle", labels: { role: "worker", profile: "Review", team, lane } },
    { id: "rn-m1-live", cwd: wtDir, status: "idle", labels: { role: "worker", profile: "Review", team, lane } },
  ];
  const timelines = {
    "rn-m1-live": "FAIL 0/1/0 bbbbbbb",
  };
  setPaseo(makeRoster(agents, timelines));

  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics("unit-real-branch").length, 1);
  assert.match(roundMetrics("unit-real-branch")[0].text, /fails=2\b/);
});

test("M2: plan-review FAIL verdicts (plan:<sha256>) do NOT count against code Review rounds", async t => {
  const branch = "unit-cap-plan-excluded";
  const planSha1 = "a".repeat(64);
  const planSha2 = "b".repeat(64);
  const { posts, spawnReview, setPaseo, writer, cwd } = rig(t, branch);

  // Two plan FAIL verdicts in team log
  logVerdict({ reviewer: "rn-plan-log-1", branch, line: `FAIL 1/0/0 plan:${planSha1}` });
  logVerdict({ reviewer: "rn-plan-log-2", branch, line: `FAIL 0/2/0 plan:${planSha2}` });

  // Two plan FAIL verdicts in runner timelines (undigested)
  const agents = [
    hubAgent,
    writer,
    { id: "rn-plan-live-1", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } },
    { id: "rn-plan-live-2", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } },
  ];
  const timelines = {
    "rn-plan-live-1": `FAIL 1/0/0 plan:${planSha1}`,
    "rn-plan-live-2": `FAIL 0/1/0 plan:${planSha2}`,
  };
  setPaseo(makeRoster(agents, timelines));

  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics(branch).length, 0);
});

test("M3: --review-override-ask is refused on CLI and MCP report; help text and rules reflect no round cap", async () => {
  const cliPath = resolve("cli/vs.mjs");
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, "log", "needs-you", "Allow round 3?", "--review-override-ask"], {
      env: { ...process.env, VIBESQUAD_HOME: home },
      stdio: "pipe",
      encoding: "utf8",
    }),
    err => {
      assert.match(String(err.stderr || err.message), /never need the owner/i);
      assert.match(String(err.stderr || err.message), /spawn the next Review/i);
      return true;
    },
  );
  const help = execFileSync(process.execPath, [cliPath, "--help"], {
    env: { ...process.env, VIBESQUAD_HOME: home },
    encoding: "utf8",
  });
  assert.doesNotMatch(help, /--review-override-ask/);
  assert.doesNotMatch(help, /Grant review override/);

  const ctx = createContext({
    env: {}, cwd: home,
    identity: { team, lane, agentId: lead.id, token: "test" },
    loadProfiles: async () => DEFAULT_PACK_PROFILES,
    withBackend: async (_, fn) => fn({ verifyAgent: async () => lead }),
    writeLog: async () => { throw new Error("must not log"); },
  });
  await assert.rejects(
    () => callTool(ctx, "report", { type: "needs-you", text: "Allow round 3?", reviewOverrideAsk: true }),
    /never need the owner.*spawn the next Review/i,
  );
  assert.doesNotMatch(VS_TOOLS.spawn_worker.description, /Grant review override|grant:<id>/);
  assert.doesNotMatch(VS_TOOLS.report.description, /reviewOverrideAsk/);

  const ruleLine = "Never ask the owner to start, repeat or approve a review. Fix and re-review until you judge the work usable.";
  assert.ok(leadFallbackPack().includes(ruleLine));
  assert.ok(rolePack("lead", "", false, true).includes(ruleLine));
  assert.ok(rolePack("lead", "", false, true).includes(HUB_LEAD_RULES));
});

test("L1: branch comparison is case-sensitive (unit-Case FAILs do NOT block unit-case)", async t => {
  const { posts, spawnReview, setPaseo, writer } = rig(t, "unit-case");
  const upperCwd = "/home/u/.vibesquad/worktrees/VibeSquad/unit-Case";

  // 1 FAIL in log + 1 FAIL in timeline on `unit-Case`
  logVerdict({ reviewer: "rn-case-log", branch: "unit-Case", line: "FAIL 1/0/0 aaaaaaa" });
  const agents = [
    hubAgent,
    writer,
    { id: "rn-case-live", cwd: upperCwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch: "unit-Case" } },
  ];
  const timelines = {
    "rn-case-live": "FAIL 0/1/0 bbbbbbb",
  };
  setPaseo(makeRoster(agents, timelines));

  await spawnReview();
  assert.equal(posts.length, 1);
});

test("r3 M1: task-only unit label does NOT shadow actual Git branch at cwd", async t => {
  const repoDir = join(home, "r3-m1-repo");
  mkdirSync(repoDir, { recursive: true });
  const git = (cwd, args) => execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@t" },
    stdio: "pipe",
  });
  git(repoDir, ["init", "-b", "bug-3041-test"]);
  writeFileSync(join(repoDir, "a.txt"), "init\n");
  git(repoDir, ["add", "a.txt"]);
  git(repoDir, ["commit", "-m", "init"]);

  const { posts, spawnReview, setPaseo, writer } = rig(t, "bug-3041-test", lead, { cwd: repoDir, omitBranchLabel: true });
  // One team-log FAIL (without verdict.branch) and one timeline FAIL, both carrying only task unit="idea-3041"
  appendFileSync(logFile, JSON.stringify({
    ts: nextIso(),
    type: "done",
    agent: "rn-r3-m1-log",
    lane,
    text: "FAIL 1/0/0 aaaaaaa",
    refs: ["rn-r3-m1-log"],
    verdict: { reviewer: "rn-r3-m1-log", profile: "Review - Gemini", line: "FAIL 1/0/0 aaaaaaa", writer_family: "claude", findings: [] },
  }) + "\n");
  const agents = [
    hubAgent,
    writer,
    { id: "rn-r3-m1-log", cwd: repoDir, status: "idle", labels: { role: "worker", profile: "Review", team, lane, unit: "idea-3041" } },
    { id: "rn-r3-m1-live", cwd: repoDir, status: "idle", labels: { role: "worker", profile: "Review", team, lane, unit: "idea-3041" } },
  ];
  const timelines = {
    "rn-r3-m1-live": "FAIL 0/1/0 bbbbbbb",
  };
  setPaseo(makeRoster(agents, timelines));

  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics("bug-3041-test").length, 1);
  assert.match(roundMetrics("bug-3041-test")[0].text, /fails=2\b/);
});

test("r3 M2: legacy docs: FAIL verdicts in team log do NOT count in review-rounds metric", async t => {
  const branch = "unit-cap-docs-excluded";
  const { posts, spawnReview, setPaseo, writer } = rig(t, branch);
  setPaseo(makeRoster([hubAgent, writer]));

  logVerdict({ reviewer: "rn-docs-1", branch, line: "FAIL 1/0/0 docs:docs/lanes/bug-chaser/SPEC.md" });
  logVerdict({ reviewer: "rn-docs-2", branch, line: "FAIL 0/2/0 docs:README.md" });

  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics(branch).length, 0);
});

test("r3 M3: older PASS in team log does not suppress newer completed FAIL in timeline; same FAIL in both still counts once", async t => {
  const branch = "unit-cap-pass-then-fail";
  const { posts, spawnReview, setPaseo, writer, cwd } = rig(t, branch);

  // First confirm a single reviewer with the same FAIL in both team-log and timeline counts as 1 (allowed)
  logVerdict({ reviewer: "rn-dup", branch, line: "FAIL 1/0/0 aaaaaaa" });
  setPaseo(makeRoster(
    [hubAgent, writer, { id: "rn-dup", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } }],
    { "rn-dup": "FAIL 1/0/0 aaaaaaa" },
  ));
  await spawnReview();
  assert.equal(posts.length, 1);

  // Now reset and test: R1 has older PASS in team-log + newer completed FAIL in timeline, R2 has 1 FAIL -> total 2 -> blocked
  resetLog();
  logVerdict({ reviewer: "rn-r1", branch, line: "PASS 0/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-r2", branch, line: "FAIL 0/1/0 bbbbbbb" });
  setPaseo(makeRoster(
    [
      hubAgent,
      writer,
      { id: "rn-r1", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } },
      { id: "rn-r2", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } },
    ],
    {
      "rn-r1": "FAIL 1/0/0 ccccccc",
      "rn-r2": "FAIL 0/1/0 bbbbbbb",
    },
  ));

  await spawnReview();
  assert.equal(posts.length, 2);
  assert.equal(roundMetrics(branch).length, 1);
  assert.match(roundMetrics(branch)[0].text, /fails=2\b/);
});

test("r3 M4: roster lookup error does not refuse spawn; team-log FAILs still log metric", async t => {
  const branch = "unit-cap-roster-error";
  const { posts, spawnReview, setPaseo } = rig(t, branch);
  setPaseo({
    agents: {
      list: async () => { throw new Error("roster unavailable"); },
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }),
    },
  });

  // 0 team-log FAILs -> succeeds despite roster error, no metric
  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics(branch).length, 0);

  // 2 team-log FAILs -> still succeeds despite roster error, logs fails=2
  logVerdict({ reviewer: "rn-log-1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-log-2", branch, line: "FAIL 0/1/0 bbbbbbb" });
  await spawnReview();
  assert.equal(posts.length, 2);
  assert.equal(roundMetrics(branch).length, 1);
  assert.match(roundMetrics(branch)[0].text, /fails=2\b/);
});

// idea-3172: the owner's "Grant review override" button mints a single-use grant:<id>; answers never mint.
const { appendVsLogEntry } = await import("../server/brainstorm.mjs");
const { answerDecisions, handleDecisionsGrantOverride, logItemId, resetDecisionStateForTest } = await import("../server/decisions.mjs");
const grantsMod = await import("../server/review-override-grants.mjs");
const { GRANT_TTL_MS } = grantsMod;
// Direct mints stand in for a delivered grant (the button handler marks it after its own delivery closes the card).
const mintGrant = (o) => { const r = grantsMod.mintGrant(o); grantsMod.markGrantDelivered(r.grant.id); return r; };
const { readdirSync } = await import("node:fs");
const deskTeams = [{ id: team, lanes: [{ id: team }, { id: lane }] }];
const leadAgent = { id: lead.id, status: "idle", labels: { role: "lead", team, lane } };
const grantDir = join(home, "override-grants", team);
const liveGrants = () => grantsMod._liveGrantsForTest().map(g => g.id); // live grants are server memory only (Sol r2 H1)
const clearGrants = () => {
  grantsMod._resetGrantsForTest();
  for (const n of (() => { try { return readdirSync(grantDir); } catch { return []; } })()) rmSync(join(grantDir, n), { force: true });
};
const { rmSync } = await import("node:fs");

function askOverride({ agent = lead.id, tagged = true, text = "Allow Review round 3 on this branch?", lean = "Allow one more Review round", alts = ["Split the branch instead"] } = {}) {
  const { entry } = appendVsLogEntry({ teamId: team, laneId: lane, agent, type: "needs-you", text, do: lean, alt: alts, ...(tagged ? { reviewOverrideAsk: true } : {}) });
  return logItemId(team, entry);
}

const capRig = (t, branch, record = lead, opts = {}) => {
  resetDecisionStateForTest();
  clearGrants();
  const r = rig(t, branch, record, opts);
  r.setPaseo(makeRoster([hubAgent, leadAgent, r.writer]));
  logVerdict({ reviewer: "rn-r1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-r2", branch, line: "FAIL 1/1/0 bbbbbbb" });
  return r;
};

async function pressGrant(id, { asker = lead.id, owner = true, prompts = [], appendLog = appendVsLogEntry, send = async () => {}, list = async () => {}, roster = () => [leadAgent] } = {}) {
  let status = 0;
  let body = null;
  await handleDecisionsGrantOverride({ method: "POST", headers: { "content-type": "application/json" } }, {}, {
    owner,
    sendJson: (_res, s, b) => { status = s; body = b; },
    readBody: async () => ({ id, asker }),
    backend: { listAgents: async () => { await list(); return roster(); }, sendAgentPrompt: async (to, prompt) => { prompts.push({ to, prompt }); await send(); } },
    appendLog,
    pickLiveAgent: () => null,
  });
  return { status, body, prompts };
}

test("idea-3172: lean, option and reply answers on a tagged override ask mint nothing", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-answers");
  const backend = { listAgents: async () => [leadAgent], sendAgentPrompt: async () => {} };
  for (const [i, ans] of [{ choice: "lean" }, { choice: "alt", altIndex: 0 }, { choice: "reply", text: "grant it, go ahead" }, { choice: "not" }].entries()) {
    const id = askOverride({ text: `Override ask ${i}?` });
    const [res] = await answerDecisions([{ id, altIndex: null, text: "", ...ans }], { backend, teams: deskTeams, appendLog: appendVsLogEntry, pickLiveAgent: () => null });
    assert.equal(res.status, "delivered", JSON.stringify(res));
  }
  assert.deepEqual(liveGrants(), []);
  await spawnReview();
  assert.equal(posts.length, 1);
});

test("idea-3172: legacy override-ask cards still load and grant button still handles races/binding without blocking spawn", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-once");
  const id = askOverride();
  const { collectOpenDecisions } = await import("../server/decisions.mjs");
  const open = await collectOpenDecisions({ teams: deskTeams, agents: [leadAgent] });
  assert.ok(open.some(i => i.id === id && i.reviewOverrideAsk === true), "older pending override-ask card still loads");
  const { status, body, prompts } = await pressGrant(id);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.match(body.grant.ref, /^grant:[0-9a-f]{32}$/);
  assert.equal(body.grant.caller, lead.id);
  assert.equal(body.grant.lane, lane);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].to, lead.id);
  assert.ok(prompts[0].prompt.includes(`overrideAuthRef ${body.grant.ref}`), prompts[0].prompt);
  // The answer closed the card: pressing again is refused, no second grant.
  const again = await pressGrant(id);
  assert.equal(again.status, 409);
  assert.equal(liveGrants().length, 1);

  // Spawns pass with no cap refusal and do not consume the grant.
  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(liveGrants().length, 1);
});

test("idea-3172: the grant button refuses non-owners, untagged asks, a mismatched shown asker and owner-shell asks", async t => {
  capRig(t, "unit-grant-refusals");
  const tagged = askOverride();
  assert.equal((await pressGrant(tagged, { owner: false })).status, 403);
  assert.equal((await pressGrant(askOverride({ tagged: false, text: "Untagged?" }))).status, 409);
  const wrong = await pressGrant(tagged, { asker: "rn-other" });
  assert.equal(wrong.status, 409);
  assert.match(wrong.body.error, /reload the Desk/);
  const ownerAsk = await pressGrant(askOverride({ agent: "owner", text: "Owner shell ask?" }), { asker: "owner" });
  assert.equal(ownerAsk.status, 409);
  assert.equal((await pressGrant("ny-zzzz")).status, 400);
  assert.deepEqual(liveGrants(), []);
});

test("idea-3172: a grant for another caller or lane is not consumed by Review spawn", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-binding");
  const other = mintGrant({ team, lane, caller: "rn-someone-else", cardId: "ny-00000000000000000001" });
  const otherLane = mintGrant({ team, lane: "other-lane", caller: lead.id, cardId: "ny-00000000000000000002" });
  await spawnReview({ overrideAuthRef: `grant:${other.grant.id}` });
  await spawnReview({ overrideAuthRef: `grant:${otherLane.grant.id}` });
  assert.equal(liveGrants().length, 2);
  assert.equal(posts.length, 2);
});

const gate = () => { let open; const p = new Promise(r => { open = r; }); return { wait: () => p, open: () => open() }; };

test("Sol r1 M1: an Answer in flight for the card wins; the button mints nothing", async t => {
  capRig(t, "unit-grant-race-answer");
  const id = askOverride();
  const g = gate();
  const reached = gate();
  const backend = { listAgents: async () => [leadAgent], sendAgentPrompt: async () => { reached.open(); await g.wait(); } };
  const answering = answerDecisions([{ id, choice: "lean", altIndex: null, text: "" }], { backend, teams: deskTeams, appendLog: appendVsLogEntry, pickLiveAgent: () => null });
  await reached.wait(); // the answer holds its claim and is mid-delivery
  const pressed = await pressGrant(id);
  assert.equal(pressed.status, 409, JSON.stringify(pressed.body));
  assert.match(pressed.body.error, /no grant was issued/);
  g.open();
  assert.equal((await answering)[0].status, "delivered");
  assert.deepEqual(liveGrants(), []);
  assert.equal((await pressGrant(id)).status, 409); // answered: closed
  assert.deepEqual(liveGrants(), []);
});

test("Sol r1 M1: the button claims the card first; an Answer racing it is rejected and only the grantee is sent to", async t => {
  capRig(t, "unit-grant-race-button");
  const id = askOverride();
  const g = gate();
  const prompts = [];
  const reached = gate();
  const pressing = pressGrant(id, { prompts, send: () => { reached.open(); return g.wait(); } });
  await reached.wait(); // the button holds its claim, has minted and is mid-delivery
  const sent = [];
  const backend = { listAgents: async () => [leadAgent], sendAgentPrompt: async (to) => { sent.push(to); } };
  const [ans] = await answerDecisions([{ id, choice: "lean", altIndex: null, text: "" }], { backend, teams: deskTeams, appendLog: appendVsLogEntry, pickLiveAgent: () => null });
  assert.equal(ans.status, "rejected");
  assert.deepEqual(sent, []);
  g.open();
  const { status, body } = await pressing;
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(prompts.map(p => p.to), [lead.id]);
  assert.equal(liveGrants().length, 1);
});

test("Sol r1 M1: a close the asker logged before the press is seen after the claim; nothing is minted", async t => {
  capRig(t, "unit-grant-closed-first");
  const id = askOverride();
  appendVsLogEntry({ teamId: team, laneId: lane, agent: lead.id, type: "decision", text: "split instead", closes: [id] });
  const pressed = await pressGrant(id);
  assert.equal(pressed.status, 409, JSON.stringify(pressed.body));
  assert.deepEqual(liveGrants(), []);
});

test("Sol r1 H2: a card that reopens after its grant was consumed (close lost before a restart) mints no second grant", async t => {
  capRig(t, "unit-grant-reopen");
  const id = askOverride();
  const failingLog = (e) => { if (e.type === "you") throw new Error("disk full"); return appendVsLogEntry(e); };
  const first = await pressGrant(id, { appendLog: failingLog });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(grantsMod.consumeGrant({ team, ref: first.body.grant.ref, caller: lead.id, lane }).ok, true);
  resetDecisionStateForTest(); // the restart: closedHere is gone and the `you` entry never landed, so the card is open again
  const again = await pressGrant(id);
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.match(again.body.error, /already issued its one grant/);
  assert.deepEqual(liveGrants(), []);
});

test("Sol r1 H2: a reopened card whose grant is still live resends the same grant", async t => {
  capRig(t, "unit-grant-reopen-live");
  const id = askOverride();
  const failingLog = (e) => { if (e.type === "you") throw new Error("disk full"); return appendVsLogEntry(e); };
  const first = await pressGrant(id, { appendLog: failingLog });
  resetDecisionStateForTest();
  const again = await pressGrant(id);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.grant.ref, first.body.grant.ref);
  assert.equal(again.body.grant.reused, true);
  assert.equal(liveGrants().length, 1);
});

test("Sol r1 M1: an Answer that arrives while the button reads the card is rejected; one outcome only", async t => {
  capRig(t, "unit-grant-race-read");
  const id = askOverride();
  const g = gate();
  const reading = gate();
  const prompts = [];
  const pressing = pressGrant(id, { prompts, list: () => { reading.open(); return g.wait(); } });
  await reading.wait(); // the button is awaiting its agent / log read
  const sent = [];
  const backend = { listAgents: async () => [leadAgent], sendAgentPrompt: async (to) => { sent.push(to); } };
  const [ans] = await answerDecisions([{ id, choice: "lean", altIndex: null, text: "" }], { backend, teams: deskTeams, appendLog: appendVsLogEntry, pickLiveAgent: () => null });
  g.open();
  const { status, body } = await pressing;
  assert.equal(ans.status, "rejected", JSON.stringify(ans));
  assert.deepEqual(sent, []);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(prompts.length, 1);
  assert.equal(liveGrants().length, 1);
});

test("Sol r2 M2: a handoff that retires the asker after the first read: nothing is minted or sent, the card stays open", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-retired");
  const id = askOverride();
  const retired = { ...leadAgent, labels: { ...leadAgent.labels, role: "former-lead" } };
  let reads = 0;
  const prompts = [];
  const pressed = await pressGrant(id, { prompts, roster: () => (++reads === 1 ? [leadAgent] : [retired]) });
  assert.equal(pressed.status, 409, JSON.stringify(pressed.body));
  assert.match(pressed.body.error, /not live.*no grant was issued/);
  assert.deepEqual(prompts, []);
  assert.deepEqual(liveGrants(), []);
  // Nothing minted: the card is not spent, and is still open for the lane.
  const { collectOpenDecisions } = await import("../server/decisions.mjs");
  assert.ok((await collectOpenDecisions({ teams: deskTeams, agents: [leadAgent] })).some(i => i.id === id), "the card stays open");
  await spawnReview();
  assert.equal(posts.length, 1);
});

test("Sol r2 M2: a resend whose asker retired since the first (failed) delivery revokes the live grant and sends nothing", async t => {
  capRig(t, "unit-grant-retired-resend");
  const id = askOverride();
  const first = await pressGrant(id, { send: async () => { throw new Error("runner down"); } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.ok, false);
  assert.equal(liveGrants().length, 1, "a failed delivery leaves the grant live for a resend");
  const retired = { ...leadAgent, labels: { ...leadAgent.labels, role: "former-lead" } };
  let reads = 0;
  const prompts = [];
  const again = await pressGrant(id, { prompts, roster: () => (++reads === 1 ? [leadAgent] : [retired]) });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.deepEqual(prompts, []);
  assert.deepEqual(liveGrants(), [], "the retired asker's grant is revoked");
});

for (const [label, ans] of [["dismiss", { choice: "dismiss" }], ["an ordinary answer", { choice: "lean" }]]) {
  test(`Sol r3 M1: ${label} after a failed grant delivery revokes the live grant (no redeemable grant left)`, async t => {
    capRig(t, `unit-grant-fail-${ans.choice}`);
    const id = askOverride();
    const first = await pressGrant(id, { send: async () => { throw new Error("runner down"); } });
    assert.equal(first.body.ok, false, JSON.stringify(first.body));
    assert.equal(liveGrants().length, 1, "a failed delivery leaves the grant live for a resend");
    const backend = { listAgents: async () => [leadAgent], sendAgentPrompt: async () => {} };
    const [res] = await answerDecisions([{ id, altIndex: null, text: "", ...ans }], { backend, teams: deskTeams, appendLog: appendVsLogEntry, pickLiveAgent: () => null });
    assert.ok(["dismissed", "delivered"].includes(res.status), JSON.stringify(res));
    assert.deepEqual(liveGrants(), [], "the closed card's grant is revoked");
  });
}

test("Sol r3 M1 (a): an owner chat `you` entry closes the card after a failed delivery; the old grant is refused", async t => {
  capRig(t, "unit-grant-fail-chat");
  const id = askOverride();
  const first = await pressGrant(id, { send: async () => { throw new Error("runner down"); } });
  assert.equal(first.body.ok, false, JSON.stringify(first.body));
  const ref = first.body.grant.ref;
  // The owner answers in chat: a plain `you` entry in the lane (not a Desk answer) closes the card by the log rule.
  appendVsLogEntry({ teamId: team, laneId: lane, agent: "you", type: "you", text: "no, split it instead" });
  const again = await pressGrant(id);
  assert.equal(again.status, 409, JSON.stringify(again.body));
  const consumed = grantsMod.consumeGrant({ team, ref, caller: lead.id, lane });
  assert.equal(consumed.ok, false);
  assert.match(consumed.reason, /never delivered/);
});

test("Sol r3 M2: an agent caller whose lookup fails does NOT refuse a Review spawn", async t => {
  const decoy = (req) => ({ ...req, labels: { ...req.labels, team: "squad-b", lane }, env: { ...req.env, VS_TEAM: "squad-b", VS_LANE: lane } });
  for (const verify of [async () => null, async () => ({ ...lead, id: "rn-someone-else" })]) {
    const { posts, spawnReview } = capRig(t, "unit-grant-unverified", lead, { mutate: decoy, verify });
    await spawnReview();
    assert.equal(posts.length, 1);
  }
});

test("Sol r3 M2: the owner path (no agent caller) spawns with no cap and logs review-rounds metric for the request Squad", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-owner-path", null);
  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics("unit-grant-owner-path").length, 1);
  assert.match(roundMetrics("unit-grant-owner-path")[0].text, /fails=2\b/);
  const other = capRig(t, "unit-grant-owner-path-b", null, { mutate: (req) => ({ ...req, labels: { ...req.labels, team: "squad-b", lane } }) });
  await other.spawnReview();
  assert.equal(other.posts.length, 1);
  assert.equal(roundMetrics("unit-grant-owner-path-b").length, 0);
});

test("Sol r2 M3: an unpinned Review naming a decoy Squad still spawns and counts FAILs in the caller's own Squad for the metric", async t => {
  const decoy = (req) => ({ ...req, labels: { ...req.labels, team: "squad-b", lane }, env: { ...req.env, VS_TEAM: "squad-b", VS_LANE: lane } });
  const { posts, spawnReview } = capRig(t, "unit-grant-decoy", lead, { mutate: decoy });
  await spawnReview();
  assert.equal(posts.length, 1);
  assert.equal(roundMetrics("unit-grant-decoy").length, 1);
  assert.match(roundMetrics("unit-grant-decoy")[0].text, /fails=2\b/);
});

test("idea-3722: POST /__vibesquad/vs-log with reviewOverrideAsk true is refused and writes nothing", async t => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { getLocalToken } = await import("../server/auth.mjs");
  resetLog();
  const api = createVibesquadMiddleware(home, {
    homeDir: home,
    backend: { listAgents: async () => [hubAgent, leadAgent] },
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/__vibesquad/vs-log`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vibesquad-token": getLocalToken(),
    },
    body: JSON.stringify({
      team,
      lane,
      type: "needs-you",
      text: "Allow Review round 3?",
      reviewOverrideAsk: true,
    }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(String(body.error), /never need the owner.*spawn the next Review/i);
  assert.deepEqual(readLogEntries(), []);
});
