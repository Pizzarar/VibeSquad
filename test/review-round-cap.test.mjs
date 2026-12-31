import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { BRAINSTORM_PACK, HUB_LEAD_RULES, createPlugin, leadFallbackPack, rolePack } from "../server/hooks/agent-duties.ts";
import { VS_TOOLS, callTool, createContext } from "../server/mcp/tools.mjs";
import { BRAINSTORM_NOTE_BODY, DEFAULT_PACK_PROFILES, LEAD_NOTE_BODY } from "../server/profiles.mjs";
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
});

test("dispatch prompts give a single repair pass and fan out separate branches", () => {
  const hubPack = rolePack("lead", "", false, true);
  for (const prompt of [
    BRAINSTORM_PACK, leadFallbackPack(), hubPack, BRAINSTORM_NOTE_BODY, LEAD_NOTE_BODY,
    VS_TOOLS.spawn_worker.description,
  ]) {
    assert.match(prompt, /After a failed review, make one repair pass/);
    assert.match(prompt, /offer safe slices for the owner to try or stage the work under the existing gates, and card residual findings/);
    assert.match(prompt, /Escalate any High on a protected boundary \(secrets, push-guard \/ public push, deletes, money, Tier A security or invariants\) to the Overlord/);
    assert.match(prompt, /Never ask the owner to start, repeat or approve a review/);
    assert.match(prompt, /at most one active worker or review per unit \(branch\)/);
    assert.match(prompt, /Fan out independent work into separate units in parallel/);
    assert.doesNotMatch(prompt, /fix and re-review until|start the next fix round|Review spawns are never capped/i);
  }
  assert.ok(hubPack.includes(HUB_LEAD_RULES));
  assert.match(HUB_LEAD_RULES, /Fan out independent work across lanes in parallel by default/);
  assert.match(HUB_LEAD_RULES, /rolling preview \(integration branch\) as their reviews pass/);
  assert.doesNotMatch(rolePack("lead", "", false, false), /rolling preview/);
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

const leadAgent = { id: lead.id, status: "idle", labels: { role: "lead", team, lane } };
const capRig = (t, branch, record = lead, opts = {}) => {
  const r = rig(t, branch, record, opts);
  r.setPaseo(makeRoster([hubAgent, leadAgent, r.writer]));
  logVerdict({ reviewer: "rn-r1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-r2", branch, line: "FAIL 1/1/0 bbbbbbb" });
  return r;
};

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
