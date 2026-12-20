import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  teams: [{ id: team, lanes: [{ id: team }, { id: lane }] }],
}));
process.env.VIBESQUAD_PROFILES_PATH = join(home, "profiles.json");
writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }));

const lead = { id: "rn-lead", role: "lead", lane, team };
const hub = { id: "rn-hub", role: "lead", lane: team, team, overlord: true };
const hubAgent = { id: hub.id, labels: { role: "lead", team, lane: team } };

const resetLog = () => writeFileSync(logFile, "");

let seq = Date.now() - 60_000;
const nextIso = () => new Date(seq++).toISOString();

function logVerdict({ reviewer, branch, line, profile = "Review - Gemini" }) {
  appendFileSync(logFile, JSON.stringify({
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

function rig(t, branch, record = lead) {
  resetLog();
  const cwd = `/home/u/.vibesquad/worktrees/VibeSquad/${branch}`;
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
      verifyAgent: async () => record,
      request: async (_m, _r, body) => { posts.push(body); return { id: `rn-spawn-${posts.length}` }; },
    },
    hooks: { before: (name, payload) => handlers.get(name)(payload) },
  });
  backend.fetchAgent = async id => ({ agent: { id, ...posts.at(-1), labels: posts.at(-1).meta.labels } });
  backend.refreshLaneWhosHere = async () => {};
  const create = req => backend.createAgent({ ...req, caller });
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
    labels: { branch, "vs.writer-family": "claude", ...(opts.labels ?? {}) },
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
