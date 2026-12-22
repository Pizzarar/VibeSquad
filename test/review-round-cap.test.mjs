import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { callTool, createContext } from "../server/mcp/tools.mjs";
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
    ...(opts.profile ? { profile: opts.profile } : {}),
  });
  return { posts, spawnReview, setPaseo: stop.setPaseo, writer, cwd };
}

test("0 or 1 prior FAIL allows Review; 2 prior FAILs on same branch refuses with split / needs-you guidance", async t => {
  const branch = "unit-cap-basic";
  const { posts, spawnReview, setPaseo, writer } = rig(t, branch);
  setPaseo(makeRoster([hubAgent, writer]));

  // 0 FAILs -> allowed
  await spawnReview();
  assert.equal(posts.length, 1);

  // 1 FAIL -> allowed
  logVerdict({ reviewer: "rn-r1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  await spawnReview();
  assert.equal(posts.length, 2);

  // 2 FAILs -> refused with branch, count, split and needs-you instructions
  logVerdict({ reviewer: "rn-r2", branch, line: "FAIL 0/2/0 bbbbbbb" });
  await assert.rejects(
    () => spawnReview(),
    err => {
      assert.equal(err.code, "REVIEW_ROUND_CAP");
      assert.equal(err.spawnRefused, true);
      assert.match(err.message, /Review round cap \(2 FAIL rounds\) reached for branch unit-cap-basic/);
      assert.match(err.message, /Split into smaller reviewed slices/);
      assert.match(err.message, /vs log needs-you/);
      return true;
    },
  );
  assert.equal(posts.length, 2);
});

test("PASS, NO-VERDICT, UX Review, and active/initializing reviews do NOT count toward the 2-FAIL cap", async t => {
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

  // Only 1 qualifying FAIL -> still allowed!
  await spawnReview();
  assert.equal(posts.length, 1);

  // Add a 2nd completed code Review FAIL (from runner timeline only, not in log) -> now code Review is refused
  agents.push({ id: "rn-r2-live", cwd, status: "idle", labels: { role: "worker", profile: "Review", team, lane, branch } });
  timelines["rn-r2-live"] = "FAIL 0/1/0 3333333";
  setPaseo(makeRoster(agents, timelines));
  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });

  // UX Review spawn itself is excluded from the code Review cap
  await spawnReview({ profile: "UX Review" });
  assert.equal(posts.length, 2);
});

test("different branch with 2 FAILs does NOT block a fresh branch", async t => {
  const fresh = "unit-fresh-branch";
  const { posts, spawnReview, setPaseo, writer } = rig(t, fresh);
  setPaseo(makeRoster([hubAgent, writer]));

  logVerdict({ reviewer: "rn-other-1", branch: "unit-other-branch", line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-other-2", branch: "unit-other-branch", line: "FAIL 2/0/0 bbbbbbb" });

  await spawnReview();
  assert.equal(posts.length, 1);
});

test("valid Overlord/owner override ref allows round 3+; invalid or missing ref still refuses", async t => {
  const branch = "unit-cap-override";
  const { posts, spawnReview, setPaseo, writer } = rig(t, branch);
  const peerLead = { id: "rn-peer", labels: { role: "lead", team, lane } };
  setPaseo(makeRoster([hubAgent, peerLead, writer]));

  logVerdict({ reviewer: "rn-r1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-r2", branch, line: "FAIL 1/1/0 bbbbbbb" });

  // Missing ref -> refused
  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });

  // Invalid refs -> refused (bogus ts, peer issuer, wrong lane, non-decision entry)
  const peerRef = logDecision({
    agent: peerLead.id,
    text: formatReviewOverrideAuth({ caller: lead.id, lane }),
  });
  const wrongLaneRef = logDecision({
    agent: hub.id,
    text: formatReviewOverrideAuth({ caller: lead.id, lane: "other-lane" }),
  });
  const noteRef = logDecision({
    agent: "owner",
    type: "note",
    text: formatReviewOverrideAuth({ caller: lead.id, lane }),
  });
  for (const bad of ["not-a-timestamp", nextIso(), peerRef, wrongLaneRef, noteRef]) {
    await assert.rejects(() => spawnReview({ overrideAuthRef: bad }), { code: "REVIEW_ROUND_CAP" });
    await assert.rejects(() => spawnReview({ labels: { overrideRef: bad } }), { code: "REVIEW_ROUND_CAP" });
  }
  assert.equal(posts.length, 0);

  // Valid Overlord caller-bound decision via overrideAuthRef -> allowed
  const overlordRef = logDecision({
    agent: hub.id,
    text: formatReviewOverrideAuth({ caller: lead.id, lane, note: "round 3 ok" }),
  });
  await spawnReview({ overrideAuthRef: overlordRef });
  assert.equal(posts.length, 1);

  // Valid owner standing-window decision via labels.overrideRef -> allowed
  const ownerRef = logDecision({
    agent: "owner",
    text: formatReviewOverrideWindowAuth({
      lanes: "bug*",
      until: new Date(Date.now() + 3_600_000).toISOString(),
      note: "owner ok",
    }),
  });
  await spawnReview({ labels: { overrideRef: ownerRef } });
  assert.equal(posts.length, 2);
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

  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
  assert.equal(posts.length, 0);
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
});

test("M3: model-restricted owner override window matching the routed model allows round 3", async t => {
  const branch = "unit-cap-model-window";
  const { posts, spawnReview, setPaseo, writer } = rig(t, branch);
  setPaseo(makeRoster([hubAgent, writer]));

  // Observe the model selected by routing for Review
  await spawnReview();
  assert.equal(posts.length, 1);
  const routedModel = posts[0].model;
  assert.ok(routedModel, "expected routing to select a model");

  logVerdict({ reviewer: "rn-m3-1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-m3-2", branch, line: "FAIL 0/1/0 bbbbbbb" });

  // Window restricted to a different model -> refused
  const wrongModelRef = logDecision({
    agent: "owner",
    text: formatReviewOverrideWindowAuth({
      lanes: "bug*",
      until: new Date(Date.now() + 3_600_000).toISOString(),
      model: "other-model-id",
      note: "wrong model",
    }),
  });
  await assert.rejects(() => spawnReview({ overrideAuthRef: wrongModelRef }), { code: "REVIEW_ROUND_CAP" });
  assert.equal(posts.length, 1);

  // Window restricted to the actual routed model -> allowed
  const matchingModelRef = logDecision({
    agent: "owner",
    text: formatReviewOverrideWindowAuth({
      lanes: "bug*",
      until: new Date(Date.now() + 3_600_000).toISOString(),
      model: routedModel,
      note: "routed model ok",
    }),
  });
  await spawnReview({ overrideAuthRef: matchingModelRef });
  assert.equal(posts.length, 2);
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

  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
  assert.equal(posts.length, 0);
});

test("r3 M2: legacy docs: FAIL verdicts in team log do NOT trigger REVIEW_ROUND_CAP", async t => {
  const branch = "unit-cap-docs-excluded";
  const { posts, spawnReview, setPaseo, writer } = rig(t, branch);
  setPaseo(makeRoster([hubAgent, writer]));

  logVerdict({ reviewer: "rn-docs-1", branch, line: "FAIL 1/0/0 docs:docs/lanes/bug-chaser/SPEC.md" });
  logVerdict({ reviewer: "rn-docs-2", branch, line: "FAIL 0/2/0 docs:README.md" });

  await spawnReview();
  assert.equal(posts.length, 1);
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

  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
  assert.equal(posts.length, 1);
});

test("r3 M4: roster lookup error fails open with 0 team-log FAILs, but still enforces cap via team log", async t => {
  const branch = "unit-cap-roster-error";
  const { posts, spawnReview, setPaseo } = rig(t, branch);
  setPaseo({
    agents: {
      list: async () => { throw new Error("roster unavailable"); },
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }),
    },
  });

  // 0 team-log FAILs -> succeeds despite roster error
  await spawnReview();
  assert.equal(posts.length, 1);

  // 2 team-log FAILs -> still refused via team-log check
  logVerdict({ reviewer: "rn-log-1", branch, line: "FAIL 1/0/0 aaaaaaa" });
  logVerdict({ reviewer: "rn-log-2", branch, line: "FAIL 0/1/0 bbbbbbb" });
  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
  assert.equal(posts.length, 1);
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
  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
  assert.equal(posts.length, 0);
});

test("idea-3172: button -> grant -> one Review passes the cap; a second use is refused", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-once");
  const id = askOverride();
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

  await spawnReview({ overrideAuthRef: body.grant.ref });
  assert.equal(posts.length, 1);
  assert.deepEqual(liveGrants(), []);
  await assert.rejects(() => spawnReview({ overrideAuthRef: body.grant.ref }), err => {
    assert.equal(err.code, "REVIEW_ROUND_CAP");
    assert.match(err.message, /already used \(single use\)/);
    return true;
  });
  assert.equal(posts.length, 1);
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

test("idea-3172: a grant for another caller or lane is refused and not burned; an expired grant is refused", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-binding");
  const other = mintGrant({ team, lane, caller: "rn-someone-else", cardId: "ny-00000000000000000001" });
  await assert.rejects(() => spawnReview({ overrideAuthRef: `grant:${other.grant.id}` }), err => {
    assert.match(err.message, /bound to rn-someone-else/);
    return true;
  });
  const otherLane = mintGrant({ team, lane: "other-lane", caller: lead.id, cardId: "ny-00000000000000000002" });
  await assert.rejects(() => spawnReview({ overrideAuthRef: `grant:${otherLane.grant.id}` }), err => {
    assert.match(err.message, /bound to lane other-lane/);
    return true;
  });
  assert.equal(liveGrants().length, 2); // refused uses do not consume
  const stale = mintGrant({ team, lane, caller: lead.id, cardId: "ny-00000000000000000003", now: Date.now() - GRANT_TTL_MS - 1 });
  await assert.rejects(() => spawnReview({ overrideAuthRef: `grant:${stale.grant.id}` }), err => {
    assert.match(err.message, /unknown, expired or revoked grant/);
    return true;
  });
  await assert.rejects(() => spawnReview({ overrideAuthRef: "grant:not-a-grant" }), /malformed grant ref/);
  assert.equal(posts.length, 0);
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
  const { posts, spawnReview } = capRig(t, "unit-grant-reopen");
  const id = askOverride();
  const failingLog = (e) => { if (e.type === "you") throw new Error("disk full"); return appendVsLogEntry(e); };
  const first = await pressGrant(id, { appendLog: failingLog });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  await spawnReview({ overrideAuthRef: first.body.grant.ref });
  assert.equal(posts.length, 1);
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

test("Sol r1 M2: redemption uses the caller's verified Squad, not the request's; a reassigned caller cannot redeem the old Squad's grant", async t => {
  // The caller was minted a grant in `team`, then reassigned to squad-b; its spawn request still names `team` (labels + env).
  const moved = { ...lead, team: "squad-b" };
  const stale = (req) => ({ ...req, labels: { ...req.labels, team, lane }, env: { ...req.env, VS_TEAM: team, VS_LANE: lane } });
  const { posts, spawnReview } = capRig(t, "unit-grant-moved", moved, { mutate: stale });
  // The branch is capped in squad-b too (the cap counts in the caller's own Squad, Sol r2 M3).
  const fileB = join(home, "teams", "squad-b", "log.jsonl");
  mkdirSync(dirname(fileB), { recursive: true });
  logVerdict({ reviewer: "rn-b1", branch: "unit-grant-moved", line: "FAIL 1/0/0 ccccccc", file: fileB });
  logVerdict({ reviewer: "rn-b2", branch: "unit-grant-moved", line: "FAIL 1/0/0 ddddddd", file: fileB });
  const { grant } = mintGrant({ team, lane, caller: lead.id, cardId: "ny-00000000000000000077" });
  await assert.rejects(() => spawnReview({ overrideAuthRef: `grant:${grant.id}` }), err => {
    assert.equal(err.code, "REVIEW_ROUND_CAP");
    assert.match(err.message, /unknown, expired or revoked grant/);
    return true;
  });
  assert.equal(posts.length, 0);
  assert.equal(liveGrants().length, 1, "the old Squad's grant is not burned");
});

test("Sol r1 M2: a redeemed grant carries the checked Squad and lane to the runner", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-scope");
  const { grant } = mintGrant({ team, lane, caller: lead.id, cardId: "ny-00000000000000000078" });
  await spawnReview({ overrideAuthRef: `grant:${grant.id}` });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].meta.labels["vs.override-team"], team);
  assert.equal(posts[0].meta.labels["vs.override-lane"], lane);
});

test("Sol r2 M2: a handoff that retires the asker after the first read: nothing is minted or sent, the card stays open", async t => {
  const { spawnReview } = capRig(t, "unit-grant-retired");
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
  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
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
    const { posts, spawnReview } = capRig(t, `unit-grant-fail-${ans.choice}`);
    const id = askOverride();
    const first = await pressGrant(id, { send: async () => { throw new Error("runner down"); } });
    assert.equal(first.body.ok, false, JSON.stringify(first.body));
    const ref = first.body.grant.ref;
    assert.equal(liveGrants().length, 1, "a failed delivery leaves the grant live for a resend");
    const backend = { listAgents: async () => [leadAgent], sendAgentPrompt: async () => {} };
    const [res] = await answerDecisions([{ id, altIndex: null, text: "", ...ans }], { backend, teams: deskTeams, appendLog: appendVsLogEntry, pickLiveAgent: () => null });
    assert.ok(["dismissed", "delivered"].includes(res.status), JSON.stringify(res));
    assert.deepEqual(liveGrants(), [], "the closed card's grant is revoked");
    await assert.rejects(() => spawnReview({ overrideAuthRef: ref }), { code: "REVIEW_ROUND_CAP" });
    assert.equal(posts.length, 0);
  });
}

test("Sol r3 M1 (a): an owner chat `you` entry closes the card after a failed delivery; the old grant is refused", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-fail-chat");
  const id = askOverride();
  const first = await pressGrant(id, { send: async () => { throw new Error("runner down"); } });
  assert.equal(first.body.ok, false, JSON.stringify(first.body));
  const ref = first.body.grant.ref;
  // The owner answers in chat: a plain `you` entry in the lane (not a Desk answer) closes the card by the log rule.
  appendVsLogEntry({ teamId: team, laneId: lane, agent: "you", type: "you", text: "no, split it instead" });
  const again = await pressGrant(id);
  assert.equal(again.status, 409, JSON.stringify(again.body));
  await assert.rejects(() => spawnReview({ overrideAuthRef: ref }), err => {
    assert.equal(err.code, "REVIEW_ROUND_CAP");
    assert.match(err.message, /never delivered/);
    return true;
  });
  assert.equal(posts.length, 0);
});

test("Sol r3 M2: an agent caller whose lookup fails gets no Squad fallback from request labels/env; the Review is refused", async t => {
  const decoy = (req) => ({ ...req, labels: { ...req.labels, team: "squad-b", lane }, env: { ...req.env, VS_TEAM: "squad-b", VS_LANE: lane } });
  // (A verifyAgent that throws already refuses earlier in createAgent; these are the lookups that return no matching record.)
  for (const verify of [async () => null, async () => ({ ...lead, id: "rn-someone-else" })]) {
    const { posts, spawnReview } = capRig(t, "unit-grant-unverified", lead, { mutate: decoy, verify });
    await assert.rejects(() => spawnReview(), err => {
      assert.equal(err.code, "REVIEW_ROUND_CAP", err.message);
      assert.match(err.message, /could not be verified/);
      return true;
    });
    assert.equal(posts.length, 0);
  }
});

test("Sol r3 M2: the owner path (no agent caller) still counts in the request's Squad", async t => {
  const { posts, spawnReview } = capRig(t, "unit-grant-owner-path", null);
  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
  const other = capRig(t, "unit-grant-owner-path-b", null, { mutate: (req) => ({ ...req, labels: { ...req.labels, team: "squad-b", lane } }) });
  await other.spawnReview();
  assert.equal(other.posts.length, 1);
  assert.equal(posts.length, 0);
});

test("Sol r2 M3: an unpinned Review naming a decoy Squad in labels/env is still capped by the caller's own Squad's FAILs", async t => {
  // The caller is verified in `team` (2 FAILs on the branch); its request names squad-b, where the branch has none.
  const decoy = (req) => ({ ...req, labels: { ...req.labels, team: "squad-b", lane }, env: { ...req.env, VS_TEAM: "squad-b", VS_LANE: lane } });
  const { posts, spawnReview } = capRig(t, "unit-grant-decoy", lead, { mutate: decoy });
  await assert.rejects(() => spawnReview(), { code: "REVIEW_ROUND_CAP" });
  assert.equal(posts.length, 0);
  // And a grant redeems in the same (verified) Squad the cap counted in, with the scope stamp.
  const { grant } = mintGrant({ team, lane, caller: lead.id, cardId: "ny-00000000000000000079" });
  await spawnReview({ overrideAuthRef: `grant:${grant.id}` });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].meta.labels["vs.override-team"], team);
});
