import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { leadFallbackPack } from "../server/hooks/agent-duties.ts";
import { VS_TOOLS } from "../server/mcp/tools.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { createWork, readSchedulerState, retireWork, schedulerStatus } from "../server/studio-scheduler.mjs";
import { isOpenUnit, openUnitsOf } from "../server/lane-open-units.mjs";

function mkTempDir(prefix) {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function makeFakeGit(dir) {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

function writeJsonl(file, events) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// idea-3497: lead spawn rule + non-refusing warning when labels.feature missing
// ---------------------------------------------------------------------------

test("idea-3497: leadFallbackPack asks for feature=<plain title> next to job and ord", () => {
  const pack = leadFallbackPack();
  assert.match(pack, /label `job=<job>`, `ord=<ord>`, `feature=<plain title>`/);
  assert.match(pack, /`labels` `\{job, ord, feature\}`/);
});

test("idea-3497: spawn_worker warns without refusing when a lead spawns a worker without labels.feature", async (t) => {
  const home = mkTempDir("vs-3497-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const callerRec = {
    id: "rn-lead00000001",
    status: "running",
    labels: { role: "lead", team: "sq", lane: "desk" },
  };
  const ctx = {
    env: { VIBESQUAD_HOME: home, VS_AGENT_ID: callerRec.id, VS_AGENT_TOKEN: "tok", VS_ROLE: "lead", VS_TEAM: "sq", VS_LANE: "desk" },
    identity: { agentId: callerRec.id, token: "tok", role: "lead", team: "sq", lane: "desk" },
    verifyAgent: async () => ({ id: callerRec.id, role: "lead", team: "sq", lane: "desk" }),
    loadProfiles: async () => [{ name: "Implement", roleKey: "implement", provider: "claude", model: "claude-sonnet-4-6" }],
    resolveProfile: async () => ({ profile: { name: "Implement", roleKey: "implement" }, spawn: { provider: "claude", model: "claude-sonnet-4-6" } }),
    implementerArms: [],
    readCaps: () => ({}),
    writeLog: async () => {},
    withBackend: async (_opts, fn) => fn({
      fetchAgents: async () => ({ entries: [{ agent: callerRec }] }),
      listAgents: async () => [callerRec],
      createAgent: async (req) => {
        calls.push(req);
        return { agent: { id: `rn-wrk${String(calls.length).padStart(8, "0")}`, title: req.title, labels: req.labels, provider: req.provider, model: req.model } };
      },
    }),
  };

  // Without labels.feature: succeeds (never refuses) and warns.
  const noFeat = await VS_TOOLS.spawn_worker.run(ctx, {
    title: "Desk1 · fix titles",
    profile: "Implement",
    prompt: "Do the work",
    cwd: home,
    labels: { job: "fix titles" },
  });
  assert.ok(noFeat.id, "must still spawn");
  assert.match(noFeat.warning ?? "", /labels\.feature/);
  assert.equal(calls.length, 1);

  // With labels.feature: no warning.
  const withFeat = await VS_TOOLS.spawn_worker.run(ctx, {
    title: "Desk2 · fix titles",
    profile: "Implement",
    prompt: "Do the work",
    cwd: home,
    labels: { job: "fix titles", feature: "Timeline titles" },
  });
  assert.ok(withFeat.id);
  assert.equal(withFeat.warning, undefined);
  assert.equal(calls.length, 2);

  // Non-lead caller (brainstorm) without labels.feature: no warning.
  const buddyCtx = {
    ...ctx,
    env: { ...ctx.env, VS_ROLE: "brainstorm" },
    identity: { ...ctx.identity, role: "brainstorm" },
    verifyAgent: async () => ({ id: callerRec.id, role: "brainstorm", team: "sq", lane: "desk" }),
  };
  const buddySpawn = await VS_TOOLS.spawn_worker.run(buddyCtx, {
    title: "Desk3 · spike",
    profile: "Implement",
    prompt: "Spike",
    cwd: home,
    labels: { job: "spike" },
  });
  assert.ok(buddySpawn.id);
  assert.equal(buddySpawn.warning, undefined);
});

// ---------------------------------------------------------------------------
// idea-3236: roster feed sends clipped, redacted lastMessage only when shown
// ---------------------------------------------------------------------------

test("idea-3236: RunnerBackend.overlay attaches clipped, redacted lastMessage for blocked/error agents only, never seats", async (t) => {
  const runnerHome = mkTempDir("vs-3236-");
  t.after(() => fs.rmSync(runnerHome, { recursive: true, force: true }));
  const agentsDir = path.join(runnerHome, "agents");
  const secretToken = "sk-proj-secret1234567890abcdef";
  const hostPath = "/home/alice/secret-repo/server/auth.mjs";

  // Errored agent with secret + host path + long tail
  writeJsonl(path.join(agentsDir, "rn-err1.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: hostPath, meta: { title: "Err", labels: { role: "worker" } } },
    { type: "input", seq: 2, ts: 2000, text: "run it" },
    { type: "output", seq: 3, ts: 3000, text: `Failed calling ${hostPath} with ${secretToken} ` },
    { type: "output", seq: 4, ts: 4000, text: "details ".repeat(60) },
  ]);

  // Errored agent whose turn has only an error event (no output)
  writeJsonl(path.join(agentsDir, "rn-err2.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "Err2", labels: { role: "worker" } } },
    { type: "output", seq: 2, ts: 2000, text: "old turn reply" },
    { type: "input", seq: 3, ts: 3000, text: "new turn" },
    { type: "error", seq: 4, ts: 4000, message: "Permission denied at /home/alice/.config/token" },
  ]);

  // Running agent (card does not need lastMessage)
  writeJsonl(path.join(agentsDir, "rn-run1.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "Run", labels: { role: "worker" } } },
    { type: "output", seq: 2, ts: 2000, text: "working on it" },
  ]);

  // Seat transcript agent (must NEVER expose lastMessage)
  writeJsonl(path.join(agentsDir, "rn-seat1.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "Seat", labels: { role: "worker", mockSeat: "1" } } },
    { type: "output", seq: 2, ts: 2000, text: "confidential owner seat text" },
  ]);

  const backend = new RunnerBackend({
    client: { home: runnerHome, request: async () => { throw new Error("unused"); } },
    hooks: false,
  });

  // 1. Errored agent gets clipped, redacted lastMessage
  backend.live.turn.set("rn-err1", { status: "idle", errored: true, failedTurn: "4" });
  const err1 = backend.overlay({ id: "rn-err1", status: "idle", updatedAt: "2026-12-26T00:00:04.000Z", labels: { role: "worker" } });
  assert.equal(err1.status, "error");
  assert.equal(typeof err1.lastMessage, "string");
  assert.ok(err1.lastMessage.length > 0 && err1.lastMessage.length <= 240, `length=${err1.lastMessage.length}`);
  assert.ok(!err1.lastMessage.includes(secretToken), "secret token must be masked");
  assert.ok(!err1.lastMessage.includes("/home/alice"), "host path must be redacted");
  assert.match(err1.lastMessage, /\*\*\*/);
  assert.ok(err1.lastMessage.endsWith("…"));

  // 2. Error-only current turn falls back to error event (not old turn output)
  backend.live.turn.set("rn-err2", { status: "idle", errored: true, failedTurn: "4" });
  const err2 = backend.overlay({ id: "rn-err2", status: "idle", updatedAt: "2026-12-26T00:00:04.000Z", labels: { role: "worker" } });
  assert.match(err2.lastMessage ?? "", /Permission denied/);
  assert.ok(!err2.lastMessage.includes("/home/alice"));

  // 3. Agent with pending permission / requiresAttention gets lastMessage
  const perm = backend.overlay({ id: "rn-run1", status: "running", requiresAttention: true, pendingPermissions: [{ id: "p1", toolName: "Bash" }], updatedAt: "2026-12-26T00:00:02.000Z", labels: { role: "worker" } });
  assert.equal(perm.lastMessage, "working on it");

  // 4. Plain running agent omits lastMessage
  const run1 = backend.overlay({ id: "rn-run1", status: "running", requiresAttention: false, pendingPermissions: [], updatedAt: "2026-12-26T00:00:02.000Z", labels: { role: "worker" } });
  assert.equal(run1.lastMessage, undefined);

  // 5. Seat transcript omits lastMessage even when errored
  backend.live.turn.set("rn-seat1", { status: "idle", errored: true, failedTurn: "2" });
  const seat1 = backend.overlay({ id: "rn-seat1", status: "idle", updatedAt: "2026-12-26T00:00:02.000Z", labels: { role: "worker", mockSeat: "1" } });
  assert.equal(seat1.lastMessage, undefined);

  // 6. GET /__vibesquad/runner/agents overlays lastMessage too
  const fakeApiBackend = {
    listAgents: async () => [{ id: "rn-err1", status: "idle", updatedAt: "2026-12-26T00:00:04.000Z", labels: { role: "worker" } }],
    overlay: (a) => backend.overlay(a),
  };
  let body = null;
  await handleRunnerApi(
    { url: "/__vibesquad/runner/agents", method: "GET" },
    { setHeader() {}, end() {} },
    {
      readBody: async () => ({}),
      sendJson: (_res, _status, data) => { body = data; },
      backend: fakeApiBackend,
      caller: { kind: "owner" },
    },
  );
  assert.equal(body?.agents?.[0]?.status, "error");
  assert.ok(body?.agents?.[0]?.lastMessage, "GET /agents must include lastMessage for errored agent");
  assert.ok(!body.agents[0].lastMessage.includes(secretToken));

  // 7. In-memory turn error fallback when no JSONL file exists
  backend.live.turn.set("rn-mem", { status: "idle", errored: true, error: "quota exceeded for sk-1234567890abcdef", failedTurn: "9" });
  const mem = backend.overlay({ id: "rn-mem", status: "idle", updatedAt: "2026-12-26T00:00:09.000Z", labels: { role: "worker" } });
  assert.match(mem.lastMessage ?? "", /quota exceeded/);
  assert.ok(!mem.lastMessage.includes("sk-1234567890abcdef"));
});

// ---------------------------------------------------------------------------
// idea-3420: retireWork keeps reasonCode alongside hint reason
// ---------------------------------------------------------------------------

test("idea-3420: retireWork preserves reasonCode for CODE: <hint> and bare CODE reasons", async (t) => {
  const home = mkTempDir("vs-3420-");
  const repo = mkTempDir("vs-3420-repo-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  makeFakeGit(repo);
  const teamsConfig = {
    teams: [{ id: "proj", name: "Proj", paths: [repo], lanes: [{ id: "feature-wave", name: "Wave" }] }],
  };
  const opts = { homeDir: home, rootDir: repo, teamsConfig };

  const w1 = await createWork({ project: "proj", lane: "feature-wave", kind: "deliver", nextAction: "Feature Timeline" }, opts);
  await retireWork(w1.workId, {
    outcome: "needs-owner",
    reason: "PROMISE_UNAUTHORIZED: authorize Promise proposal:p1 on the Desk (Proposals waiting), then vs scheduler wave reset proj u1 --branch <new-branch>, then vs scheduler wave tick proj",
  }, opts);

  const w2 = await createWork({ project: "proj", lane: "feature-wave", kind: "deliver", nextAction: "Second unit" }, opts);
  await retireWork(w2.workId, { outcome: "needs-owner", reason: "STALE_BRANCH" }, opts);

  const status = schedulerStatus(opts);
  const r1 = status.work.find((w) => w.workId === w1.workId);
  assert.equal(r1.retired.outcome, "needs-owner");
  assert.equal(r1.retired.reasonCode, "PROMISE_UNAUTHORIZED");
  assert.match(r1.retired.reason, /^PROMISE_UNAUTHORIZED: authorize Promise proposal:p1/);

  const r2 = status.work.find((w) => w.workId === w2.workId);
  assert.equal(r2.retired.reasonCode, "STALE_BRANCH");
  assert.equal(r2.retired.reason, "STALE_BRANCH");

  // Confirm disk state has it too.
  assert.equal(readSchedulerState(opts).work[w1.workId].retired.reasonCode, "PROMISE_UNAUTHORIZED");
});

// ---------------------------------------------------------------------------
// idea-3156: schedulerStatus.laneBlocked (cap 10) + laneBlockedTotal
// ---------------------------------------------------------------------------

test("idea-3156: schedulerStatus emits laneBlocked capped at 10 + uncapped laneBlockedTotal for status=blocked only", (t) => {
  const home = mkTempDir("vs-3156-");
  const repo = mkTempDir("vs-3156-repo-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  makeFakeGit(repo);
  const teamsConfig = {
    teams: [{ id: "proj", name: "Proj", paths: [repo], lanes: [{ id: "desk", name: "Desk" }, { id: "clean", name: "Clean" }] }],
  };
  const units = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `b${i + 1}`,
      goal: `Blocked unit ${i + 1}`,
      status: "blocked",
      ...(i === 0 ? { reason: "waits on owner budget", needsOwner: true } : {}),
      ...(i === 1 ? { blockedReason: "depends on @bug fix" } : {}),
    })),
    { id: "p1", goal: "Parked", status: "parked", reason: "later" },
    { id: "s1", goal: "Superseded", status: "superseded", reason: "replaced" },
    { id: "d1", goal: "Dropped", status: "dropped", reason: "nope" },
    { id: "c1", goal: "Cancelled", status: "cancelled", reason: "stopped" },
    { id: "t1", goal: "Todo", status: "todo" },
    { id: "dn1", goal: "Done", status: "done" },
  ];
  writeJson(path.join(repo, "docs", "lanes", "desk", "TASKS.json"), { units });
  writeJson(path.join(repo, "docs", "lanes", "clean", "TASKS.json"), { units: [{ id: "ok1", goal: "Open", status: "todo" }] });

  // Open-unit rule remains completely separate from blocked units.
  assert.equal(isOpenUnit({ status: "blocked" }), false);
  assert.deepEqual(openUnitsOf({ units }).map((u) => u.id), ["t1"]);

  const status = schedulerStatus({ homeDir: home, rootDir: repo, teamsConfig, project: "proj" });
  assert.equal(status.laneBlockedTotal?.["proj/desk"], 12);
  assert.equal(status.laneBlocked?.["proj/desk"]?.length, 10);
  assert.deepEqual(status.laneBlocked["proj/desk"][0], {
    id: "b1",
    goal: "Blocked unit 1",
    reason: "waits on owner budget",
    needsOwner: true,
  });
  assert.deepEqual(status.laneBlocked["proj/desk"][1], {
    id: "b2",
    goal: "Blocked unit 2",
    reason: "depends on @bug fix",
  });
  assert.deepEqual(status.laneBlocked["proj/desk"][2], {
    id: "b3",
    goal: "Blocked unit 3",
    reason: null,
  });
  assert.equal(status.laneBlocked["proj/clean"], undefined);
  assert.equal(status.laneBlockedTotal["proj/clean"], undefined);
});
