import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { leadFallbackPack } from "../server/hooks/agent-duties.ts";
import { VS_TOOLS } from "../server/mcp/tools.mjs";
import { ROSTER_LAST_MESSAGE_CAP, RunnerBackend, redactRosterText, scanLastMessage } from "../server/backend/runner-backend.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { createWork, readSchedulerState, retireWork, schedulerStatus } from "../server/studio-scheduler.mjs";
import { runAgentVerb } from "../cli/vs.mjs";

function mkTempDir(prefix) {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function makeFakeGit(dir) {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
}

function writeJsonl(file, events) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// idea-3497: lead spawn rule + non-refusing warning when labels.feature missing
// ---------------------------------------------------------------------------

test("idea-3497: leadFallbackPack asks for feature=<plain title> and doing next to job and ord", () => {
  const pack = leadFallbackPack();
  assert.match(pack, /label `job=<job>`, `ord=<ord>`, `feature=<plain title>`, `doing=<1-2 plain sentences for the Floor card>`/);
  assert.match(pack, /`labels` `\{job, ord, feature, doing\}`/);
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

  // With labels.feature and labels.doing: no warning.
  const withFeat = await VS_TOOLS.spawn_worker.run(ctx, {
    title: "Desk2 · fix titles",
    profile: "Implement",
    prompt: "Do the work",
    cwd: home,
    labels: { job: "fix titles", feature: "Timeline titles", doing: "Fixing timeline titles." },
  });
  assert.ok(withFeat.id);
  assert.equal(withFeat.warning, undefined);
  assert.equal(calls.length, 2);

  // Non-lead caller (brainstorm) without labels.feature or labels.doing: no warning.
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

test("Floor doing: spawn_worker schema documents labels.doing, keeps/trims/cuts at 240 on a word, and warns without refusing", async (t) => {
  const schema = VS_TOOLS.spawn_worker.inputSchema.properties.labels.properties.doing;
  assert.ok(schema, "spawn_worker labels schema must define doing");
  assert.match(schema.description, /Fixing the Floor lists so every card can be reached by scrolling\. Next it takes before and after screenshots\./);

  const home = mkTempDir("vs-doing-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const callerRec = {
    id: "rn-lead00000002",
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
        return { agent: { id: `rn-do${String(calls.length).padStart(7, "0")}`, title: req.title, labels: req.labels, provider: req.provider, model: req.model } };
      },
    }),
  };

  // Missing doing: spawns and warns without refusing.
  const noDoing = await VS_TOOLS.spawn_worker.run(ctx, {
    title: "Desk1 · scroll",
    profile: "Implement",
    prompt: "Do it",
    cwd: home,
    labels: { job: "scroll", feature: "Floor scrolling" },
  });
  assert.ok(noDoing.id, "must still spawn without doing");
  assert.match(noDoing.warning ?? "", /labels\.doing/);
  assert.equal(calls.at(-1).labels.doing, undefined);

  // Whitespace-only doing: treated as missing, spawns and warns.
  const blankDoing = await VS_TOOLS.spawn_worker.run(ctx, {
    title: "Desk2 · scroll",
    profile: "Implement",
    prompt: "Do it",
    cwd: home,
    labels: { job: "scroll", feature: "Floor scrolling", doing: "   \n\t  " },
  });
  assert.ok(blankDoing.id);
  assert.match(blankDoing.warning ?? "", /labels\.doing/);
  assert.equal(calls.at(-1).labels.doing, undefined);

  // Trimmed & whitespace collapsed: kept with no warning.
  const trimmed = await VS_TOOLS.spawn_worker.run(ctx, {
    title: "Desk3 · scroll",
    profile: "Implement",
    prompt: "Do it",
    cwd: home,
    labels: {
      job: "scroll",
      feature: "Floor scrolling",
      doing: "  Fixing the Floor lists\n   so every card\tcan be reached.  Next it takes shots.  ",
    },
  });
  assert.ok(trimmed.id);
  assert.equal(trimmed.warning, undefined);
  assert.equal(calls.at(-1).labels.doing, "Fixing the Floor lists so every card can be reached. Next it takes shots.");

  // Cut at 240 chars on a word boundary.
  const longText = "Checking " + "scrollbar behavior across themes and zoom levels ".repeat(8);
  const longRes = await VS_TOOLS.spawn_worker.run(ctx, {
    title: "Desk4 · scroll",
    profile: "Implement",
    prompt: "Do it",
    cwd: home,
    labels: { job: "scroll", feature: "Floor scrolling", doing: longText },
  });
  assert.ok(longRes.id);
  assert.equal(longRes.warning, undefined);
  const saved = calls.at(-1).labels.doing;
  assert.ok(saved.length <= 240, `expected <= 240 chars, got ${saved.length}: ${saved}`);
  assert.ok(longText.startsWith(saved), "cut must be a clean prefix");
  assert.ok(/\s/.test(longText[saved.length]), `must cut on a word boundary, next char was ${JSON.stringify(longText[saved.length])}`);
  assert.ok(!/\s$/.test(saved), "cut must not leave trailing whitespace");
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
  // No TASKS.json in this temp repo, so laneBlocked / laneBlockedTotal stay omitted.
  assert.equal(status.laneBlocked, undefined);
  assert.equal(status.laneBlockedTotal, undefined);
});

// ---------------------------------------------------------------------------
// Solid158 review fixes: prose secret redaction, split-window drop, cache key, vs spawn --feature
// ---------------------------------------------------------------------------

test("Solid158 M1: redactRosterText masks prose secrets without changing maskCommandSecrets", () => {
  // All values below are fabricated test fixtures.
  const samples = [
    ["token in backticks", "saw `ghp_FakeToken1234567890` in output", "ghp_FakeToken1234567890"],
    ["token in square brackets", "key [glpat-FakeLab_1234567890] failed", "glpat-FakeLab_1234567890"],
    ["token in parens", "bad (sk-proj-FakeKey1234567890) here", "sk-proj-FakeKey1234567890"],
    ["AWS key in braces", "aws {AKIA0000FAKE12345678} denied", "AKIA0000FAKE12345678"],
    ["AWS STS key", "temp ASIA0000FAKE12345678 expired", "ASIA0000FAKE12345678"],
    ["JSON api_key pair", '{"api_key": "fake-json-key-98765", "ok": false}', "fake-json-key-98765"],
    ["prose password colon", "login failed: password: fakePassValue99", "fakePassValue99"],
    ["backticked password colon", "try `password: fakeTickedPass` next", "fakeTickedPass"],
    ["Slack token in brackets", "bot (xoxb-fake-1234567890) revoked", "xoxb-fake-1234567890"],
    ["Google API key", "key [AIzaFakeKey12345678901234567890] rejected", "AIzaFakeKey12345678901234567890"],
    ["JWT in backticks", "jwt `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.fakesig` invalid", "eyJhbGciOiJIUzI1NiJ9"],
    ["Bearer in prose", "sent Bearer fakeBearerVal99 to host", "fakeBearerVal99"],
    ["Basic in prose", "sent Basic ZmFrZTpzZWNyZXQ= to host", "ZmFrZTpzZWNyZXQ="],
  ];
  for (const [label, input, leaked] of samples) {
    const out = redactRosterText(input);
    assert.ok(!out.includes(leaked), `${label} leaked in: ${out}`);
    assert.ok(out.includes("***"), `${label} missing mask in: ${out}`);
  }
  // Benign token-count prose remains readable.
  assert.equal(redactRosterText("budget max_tokens: 4096 reached"), "budget max_tokens: 4096 reached");
  assert.equal(redactRosterText("password: 123456"), "password: ***");
  assert.equal(redactRosterText('{"api_key": "fake-abc", "status": "ok"}'), '{"api_key": "***", "status": "ok"}');
});

test("Solid158 L1: scanLastMessage drops partial leading output when tail window does not reach a boundary", (t) => {
  const dir = mkTempDir("vs-scan-win-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "rn-split.jsonl");
  const bigPad = "x".repeat(2000);
  const lines = [
    JSON.stringify({ type: "created", seq: 1, ts: 1 }),
    JSON.stringify({ type: "input", seq: 2, ts: 2, text: "start" }),
  ];
  let seq = 3;
  // Exceed the 256 KB scan cap with pure contiguous output events (no break event).
  for (let i = 0; i < 40; i++) {
    lines.push(JSON.stringify({ type: "output", seq: seq++, ts: seq, text: `${bigPad} ` }));
  }
  lines.push(JSON.stringify({ type: "output", seq: seq++, ts: seq, text: "sk-proj-" }));
  for (let i = 0; i < 150; i++) {
    lines.push(JSON.stringify({ type: "output", seq: seq++, ts: seq, text: i === 0 ? "FAKE_SPLIT_TAIL_1234567890 " : `${bigPad} ` }));
  }
  fs.writeFileSync(log, lines.join("\n") + "\n", "utf8");
  assert.ok(fs.statSync(log).size > 256 * 1024, "log must exceed 256 KB scan cap");
  assert.equal(scanLastMessage(log), "");

  // When an intact error event follows the cut output, the intact error is still returned.
  const logWithErr = path.join(dir, "rn-split-err.jsonl");
  const errLines = [...lines, JSON.stringify({ type: "error", seq: seq++, ts: seq, message: "turn failed cleanly" })];
  fs.writeFileSync(logWithErr, errLines.join("\n") + "\n", "utf8");
  assert.equal(scanLastMessage(logWithErr), "turn failed cleanly");
});

test("Solid158 L2: lastMessageCache ignores updatedAt for usage/meta/status while stream is live and invalidates on message events", async (t) => {
  const runnerHome = mkTempDir("vs-lm-cache-");
  t.after(() => fs.rmSync(runnerHome, { recursive: true, force: true }));
  const logFile = path.join(runnerHome, "agents", "rn-cache1.jsonl");
  writeJsonl(logFile, [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "C1", labels: { role: "worker" } } },
    { type: "input", seq: 2, ts: 2000, text: "go" },
    { type: "output", seq: 3, ts: 3000, text: "first message" },
  ]);

  let seq = 3;
  let currentAgent = {
    id: "rn-cache1",
    status: "running",
    requiresAttention: true,
    pendingPermissions: [{ id: "p1", toolName: "Bash" }],
    turns: 0,
    lastPromptAt: "2026-12-26T00:00:02.000Z",
    updatedAt: "2026-12-26T00:00:03.000Z",
    labels: { role: "worker" },
  };
  let openCalls = 0;
  const origOpenSync = fs.openSync;
  fs.openSync = (p, ...rest) => {
    if (String(p) === logFile) openCalls++;
    return origOpenSync(p, ...rest);
  };
  t.after(() => { fs.openSync = origOpenSync; });

  const backend = new RunnerBackend({
    client: {
      home: runnerHome,
      request: async () => ({ agent: { ...currentAgent } }),
      stream: () => ({ close() {} }),
    },
    hooks: false,
  });
  backend.live.hwm = new Map([["rn-cache1", seq]]);
  const unsub = backend.subscribeEvents(() => {});
  t.after(unsub);

  // First overlay reads the log once.
  const first = backend.overlay({ ...currentAgent });
  assert.equal(first.lastMessage, "first message");
  assert.equal(openCalls, 1);

  // usage, meta, and status events bump updatedAt but must hit the cache (0 extra reads).
  for (const ev of [
    { type: "usage", seq: ++seq, ts: 4000 },
    { type: "meta", seq: ++seq, ts: 5000 },
    { type: "status", seq: ++seq, ts: 6000, status: "running" },
  ]) {
    currentAgent = { ...currentAgent, updatedAt: new Date(ev.ts).toISOString() };
    await backend.handleLogEvent({ id: "rn-cache1", event: ev });
  }
  assert.equal(openCalls, 1, "usage/meta/status must not re-read transcript");

  // New output event invalidates cache; next overlay sees fresh text with 1 read.
  fs.appendFileSync(logFile, JSON.stringify({ type: "output", seq: ++seq, ts: 7000, text: " updated" }) + "\n", "utf8");
  currentAgent = { ...currentAgent, updatedAt: new Date(7000).toISOString() };
  await backend.handleLogEvent({ id: "rn-cache1", event: { type: "output", seq, ts: 7000, text: " updated" } });
  const after = backend.overlay({ ...currentAgent });
  assert.equal(after.lastMessage, "first message updated");
  assert.equal(openCalls, 2, "output event must invalidate cache and re-read once");
});

test("Solid158 L3: vs spawn --feature forwards labels.feature to spawn_worker", async (t) => {
  const home = mkTempDir("vs-spawn-feat-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let received = null;
  const ctx = {
    identity: { agentId: "rn-lead00000001", token: "tok", role: "lead", team: "sq", lane: "desk" },
    env: { VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-lead00000001", VS_AGENT_TOKEN: "tok", VS_ROLE: "lead", VS_TEAM: "sq", VS_LANE: "desk" },
    verifyAgent: async () => ({ id: "rn-lead00000001", role: "lead", team: "sq", lane: "desk" }),
    loadProfiles: async () => [{ name: "Implement", roleKey: "implement", provider: "claude", model: "claude-sonnet-4-6" }],
    resolveProfile: async () => ({ profile: { name: "Implement", roleKey: "implement" }, spawn: { provider: "claude", model: "claude-sonnet-4-6" } }),
    implementerArms: [],
    readCaps: () => ({}),
    writeLog: async () => {},
    withBackend: async (_opts, fn) => fn({
      fetchAgents: async () => ({ entries: [{ agent: { id: "rn-lead00000001", status: "running", labels: { role: "lead", team: "sq", lane: "desk" } } }] }),
      listAgents: async () => [{ id: "rn-lead00000001", status: "running", labels: { role: "lead", team: "sq", lane: "desk" } }],
      createAgent: async (req) => {
        received = req;
        return { agent: { id: "rn-wrk1", title: req.title, labels: req.labels, provider: req.provider, model: req.model } };
      },
    }),
  };
  const res = await runAgentVerb("spawn", {
    title: "Desk1 · titles",
    profile: "Implement",
    prompt: "do it",
    cwd: home,
    feature: "Timeline titles",
    _: [],
  }, ctx);
  assert.equal(received?.labels?.feature, "Timeline titles");
  assert.doesNotMatch(res.warning ?? "", /labels\.feature/);
});

// ---------------------------------------------------------------------------
// Security re-review fixes (items 1-4): linear bound, missed secrets, error precedence, over-masking
// ---------------------------------------------------------------------------

test("Security item 1: redactRosterText bounds 256 KB hostile input without blocking the event loop or leaking split secrets", () => {
  // All values below are fabricated test fixtures.
  const hostile = [
    ["KEYKEY", " " + "KEY".repeat(85_000)],
    ["tokentoken", " " + "token".repeat(52_000)],
    ["PASSPASSPASS_", " " + "PASS_".repeat(52_000)],
    ["spaced KEYKEY", (" " + "KEY".repeat(1300)).repeat(64)],
    ["repeated colons", "a:".repeat(128_000)],
    ["unclosed PEM begin flood", '-----BEGIN PRIVATE KEY-----"'.repeat(9_000)],
  ];
  for (const [label, input] of hostile) {
    const t0 = performance.now();
    const out = redactRosterText(input);
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `${label} took ${ms.toFixed(1)}ms (expected < 500ms)`);
    assert.equal(typeof out, "string");
  }

  // Secret spanning past 240 chars is still masked before final clipping.
  const near240 = `${"status ".repeat(33)}sk-proj-FakeSpanSecret1234567890 trailing`;
  const redactedNear240 = redactRosterText(near240);
  assert.ok(!redactedNear240.includes("sk-proj-Fake"), `leaked before clip: ${redactedNear240}`);
  assert.ok(redactedNear240.includes("***"), `missing mask: ${redactedNear240}`);

  // Secret cut in half by the 4 KB bound must never reach the shown text (even when earlier text shrinks).
  const padTo4k = `${"word ".repeat(818)}sk-proj-FakeCutBoundary1234567890`;
  const outCut = redactRosterText(padTo4k);
  assert.ok(!outCut.includes("sk-proj-"), `cut secret prefix leaked: ${outCut.slice(-40)}`);
  assert.ok(!outCut.includes("FakeCutBoundary"), `cut secret tail leaked: ${outCut.slice(-40)}`);

  // PEM block spanning past 4 KB must still be masked before newlines are collapsed or cut.
  const hugePemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj".repeat(140);
  const pemInput = `key leaked:\n-----BEGIN PRIVATE KEY-----\n${hugePemBody}\n-----END PRIVATE KEY-----\nafter`;
  const pemOut = redactRosterText(pemInput);
  assert.ok(!pemOut.includes("MIIEvQIBADAN"), `huge PEM body leaked: ${pemOut.slice(0, 120)}`);
  assert.ok(pemOut.includes("***"), `huge PEM missing mask: ${pemOut}`);
  assert.ok(pemOut.includes("after"), `text after PEM should remain: ${pemOut}`);
});

test("Security item 2: redactRosterText masks prose forms, private_key, PEM blocks, short names, query values, and arrow sep", () => {
  // All values below are fabricated test fixtures.
  const mustMask = [
    ["prose the password is", "login failed because the password is fakePassValue99 today", "fakePassValue99"],
    ["prose use password ... to log in", "try: use password fakePwValue99 to log in", "fakePwValue99"],
    ["prose the key is", "error: the key is fakeApiKey99", "fakeApiKey99"],
    ["private_key JSON", '{"private_key": "fake-priv-key-body-123", "ok": false}', "fake-priv-key-body-123"],
    ["private_key kv", "private_key: fakePrivKeyVal99", "fakePrivKeyVal99"],
    [
      "PEM block with END",
      "dump:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEfakeBodyLineOne12345\nMIIEfakeBodyLineTwo67890\n-----END RSA PRIVATE KEY-----\ndone",
      "MIIEfakeBodyLine",
    ],
    [
      "PEM block without END",
      "dump:\n-----BEGIN PRIVATE KEY-----\nMIIEfakeNoEndLine12345\nMIIEfakeNoEndMore67890",
      "MIIEfakeNoEnd",
    ],
    [
      "PEM block inside JSON with \\n escapes",
      '{"private_key": "-----BEGIN EC PRIVATE KEY-----\\nMHcCAQEEIfakeEcBody12345\\n-----END EC PRIVATE KEY-----\\n", "ok": true}',
      "MHcCAQEEIfakeEcBody12345",
    ],
    [
      "PEM block inside JSON with \\n escapes and no END",
      '{"private_key": "-----BEGIN PRIVATE KEY-----\\nMIIEfakeJsonNoEnd12345", "ok": true}',
      "MIIEfakeJsonNoEnd12345",
    ],
    ["JSON pass", '{"pass": "fakePass99", "ok": false}', "fakePass99"],
    ["JSON pwd", '{"pwd": "fakePwd99!", "ok": false}', "fakePwd99!"],
    ["JSON auth", '{"auth": "dXNlcjpwYXNz", "ok": false}', "dXNlcjpwYXNz"],
    ["JSON sig", '{"sig": "a1b2c3d4e5f67890", "ok": false}', "a1b2c3d4e5f67890"],
    ["JSON code", '{"code": "4/0AfJohXnFakeCode99", "ok": false}', "4/0AfJohXnFakeCode99"],
    ["JSON sid", '{"sid": "sess_1234567890abcdef", "ok": false}', "sess_1234567890abcdef"],
    ["kv pass", "pass=fakePass99", "fakePass99"],
    ["kv pwd", "pwd: fakePwd99!", "fakePwd99!"],
    ["kv auth", "auth=dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["kv sig", "sig=deadbeef12345678", "deadbeef12345678"],
    ["kv code", "code=482910", "482910"],
    ["kv sid", "sid=sess987654321", "sess987654321"],
    ["query ?key=", "GET https://example.com/api?key=AIzaFakeQueryKey123456&v=1", "AIzaFakeQueryKey123456"],
    ["query ?pass=", "GET https://example.com/login?pass=fakePass99&u=bob", "fakePass99"],
    ["query ?pwd=", "GET https://example.com/login?user=bob&pwd=fakePwd99", "fakePwd99"],
    ["query ?auth=", "GET https://example.com/cb?auth=dXNlcjpwYXNz&ok=1", "dXNlcjpwYXNz"],
    ["query ?sig=", "GET https://example.com/cb?sig=deadbeef12345678&exp=1", "deadbeef12345678"],
    ["query ?code=", "GET https://example.com/cb?code=4/0AfJohXnFake&state=s1", "4/0AfJohXnFake"],
    ["query ?sid=", "GET https://example.com/app?sid=sess123456789&p=home", "sess123456789"],
    ["client_secret unicode arrow", "config client_secret → fakeArrowSecret99", "fakeArrowSecret99"],
  ];
  for (const [label, input, leaked] of mustMask) {
    const out = redactRosterText(input);
    assert.ok(!out.includes(leaked), `${label} leaked "${leaked}" in: ${out}`);
    assert.ok(out.includes("***"), `${label} missing mask in: ${out}`);
  }
  // Query parameter values stop at & so sibling params stay intact.
  assert.equal(
    redactRosterText("GET https://example.com/api?key=AIzaFakeQueryKey123456&v=1"),
    "GET https://example.com/api?key=***&v=1",
  );
  // Benign prose forms and short names remain readable.
  const mustKeep = [
    "exit code: 1",
    "status code 404",
    "the key is to retry",
    "auth: failed",
    "pass: ok",
    "the password is wrong",
    "the key is missing",
  ];
  for (const input of mustKeep) {
    assert.equal(redactRosterText(input), input, `over-masked: ${input}`);
  }
});

test("Security item 3: errored agents show a newer failure instead of earlier output", (t) => {
  const runnerHome = mkTempDir("vs-err-prec-");
  t.after(() => fs.rmSync(runnerHome, { recursive: true, force: true }));
  const agentsDir = path.join(runnerHome, "agents");

  writeJsonl(path.join(agentsDir, "rn-e-tool.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "E1", labels: { role: "worker" } } },
    { type: "input", seq: 2, ts: 2000, text: "push it" },
    { type: "output", seq: 3, ts: 3000, text: "I'll try the push" },
    { type: "tool", seq: 4, ts: 4000, name: "Bash" },
    { type: "error", seq: 5, ts: 5000, message: "rate limit hit" },
  ]);

  writeJsonl(path.join(agentsDir, "rn-e-done.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "E2", labels: { role: "worker" } } },
    { type: "input", seq: 2, ts: 2000, text: "finish up" },
    { type: "output", seq: 3, ts: 3000, text: "done" },
    { type: "turn_done", seq: 4, ts: 4000 },
    { type: "error", seq: 5, ts: 5000, message: "runner crashed" },
  ]);

  writeJsonl(path.join(agentsDir, "rn-e-recov.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "E3", labels: { role: "worker" } } },
    { type: "input", seq: 2, ts: 2000, text: "retry" },
    { type: "error", seq: 3, ts: 3000, message: "transient error" },
    { type: "output", seq: 4, ts: 4000, text: "recovered output" },
  ]);

  // Direct scanLastMessage behaviour: non-error keeps output; error prefers newer failure.
  assert.equal(scanLastMessage(path.join(agentsDir, "rn-e-tool.jsonl")), "I'll try the push");
  assert.equal(scanLastMessage(path.join(agentsDir, "rn-e-tool.jsonl"), { preferError: true }), "rate limit hit");
  assert.equal(scanLastMessage(path.join(agentsDir, "rn-e-done.jsonl")), "done");
  assert.equal(scanLastMessage(path.join(agentsDir, "rn-e-done.jsonl"), { preferError: true }), "runner crashed");
  assert.equal(scanLastMessage(path.join(agentsDir, "rn-e-recov.jsonl"), { preferError: true }), "recovered output");

  // RunnerBackend.overlay sets preferError for agents in error status, and keeps old behaviour otherwise.
  const backend = new RunnerBackend({
    client: { home: runnerHome, request: async () => { throw new Error("unused"); } },
    hooks: false,
  });
  backend.live.turn.set("rn-e-tool", { status: "idle", errored: true, failedTurn: "5" });
  backend.live.turn.set("rn-e-done", { status: "idle", errored: true, failedTurn: "5" });
  assert.equal(
    backend.overlay({ id: "rn-e-tool", status: "idle", updatedAt: "2026-12-26T00:00:05.000Z", labels: { role: "worker" } }).lastMessage,
    "rate limit hit",
  );
  assert.equal(
    backend.overlay({ id: "rn-e-done", status: "idle", updatedAt: "2026-12-26T00:00:05.000Z", labels: { role: "worker" } }).lastMessage,
    "runner crashed",
  );
  assert.equal(
    backend.overlay({ id: "rn-e-tool", status: "running", requiresAttention: true, updatedAt: "2026-12-26T00:00:05.000Z", labels: { role: "worker" } }).lastMessage,
    "I'll try the push",
  );
});

test("Security item 4: redactRosterText avoids over-masking prose and non-secret keys while keeping real auth masked", () => {
  const mustKeep = [
    "basic setup done",
    "Basic idea: split",
    "Bearer tokens are rejected",
    "tokenizer: x",
    "secretary: x",
    "tokenTTL: 5m",
  ];
  for (const input of mustKeep) {
    assert.equal(redactRosterText(input), input, `over-masked: ${input}`);
  }
  const mustMask = [
    ["Authorization Bearer header", "Authorization: Bearer fakeBearerVal99", "fakeBearerVal99"],
    ["Authorization Basic header", "Authorization: Basic ZmFrZTpzZWNyZXQ=", "ZmFrZTpzZWNyZXQ="],
    ["prose Bearer token", "sent Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "eyJhbGciOiJIUzI1NiJ9"],
    ["prose Basic base64", "sent Basic ZmFrZTpzZWNyZXQ=", "ZmFrZTpzZWNyZXQ="],
  ];
  for (const [label, input, leaked] of mustMask) {
    const out = redactRosterText(input);
    assert.ok(!out.includes(leaked), `${label} leaked in: ${out}`);
    assert.ok(out.includes("***"), `${label} missing mask in: ${out}`);
  }
});

test("overlay/_withLastMessage fails closed without live or live.known", (t) => {
  const runnerHome = mkTempDir("solid-w26-noknown-");
  t.after(() => fs.rmSync(runnerHome, { recursive: true, force: true }));
  const agentsDir = path.join(runnerHome, "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  writeJsonl(path.join(agentsDir, "rn-noknown.jsonl"), [
    { type: "created", seq: 1, ts: 1000, provider: "claude", model: "m", cwd: "/w", meta: { title: "N", labels: { role: "worker" } } },
    { type: "input", seq: 2, ts: 2000, text: "go" },
    { type: "error", seq: 3, ts: 3000, message: "boom failure" },
  ]);

  const baseAgent = { id: "rn-noknown", status: "idle", updatedAt: "2026-12-26T00:00:03.000Z", labels: { role: "worker" } };

  const noLive = Object.create(RunnerBackend.prototype);
  Object.defineProperty(noLive, "rc", { value: { home: runnerHome } });
  Object.defineProperty(noLive, "lastMessageCache", { value: new Map() });
  assert.equal(noLive._withLastMessage(baseAgent, "boom").lastMessage, undefined);

  const noKnown = Object.create(RunnerBackend.prototype);
  Object.defineProperty(noKnown, "rc", { value: { home: runnerHome } });
  Object.defineProperty(noKnown, "lastMessageCache", { value: new Map() });
  Object.defineProperty(noKnown, "live", {
    value: { turn: new Map([["rn-noknown", { status: "idle", errored: true, failedTurn: "4" }]]) },
    writable: true,
  });
  const overlaid = noKnown.overlay(baseAgent);
  assert.equal(overlaid.status, "error");
  assert.equal(overlaid.errorTurnId, "4");
  assert.equal(overlaid.lastMessage, undefined);

  noKnown.live.known = new Map();
  assert.equal(noKnown.overlay(baseAgent).lastMessage, "boom failure");
});

// ---------------------------------------------------------------------------
// w26-redaction-lows: items 1-4 (Solid178 M1, M2, L1, L2, L3)
// ---------------------------------------------------------------------------

test("w26-redaction-lows item 1: maskPemBlocks stays linear on BEGIN..END floods with and without trailing quote", () => {
  const pemBegin5 = ["-----", "BEGIN", " PRIVATE KEY-----"].join("");
  const pemEndX = ["-----", "END", " X-----"].join("");
  const block = `${pemBegin5}x${pemEndX} `;
  const smallCount = 1_500; // ~66 KB
  const largeCount = 6_000; // ~264 KB (4x)
  for (const suffix of ["", '"']) {
    const small = block.repeat(smallCount) + suffix;
    const large = block.repeat(largeCount) + suffix;
    const t0 = performance.now();
    const outSmall = redactRosterText(small);
    const msSmall = performance.now() - t0;
    const t1 = performance.now();
    const outLarge = redactRosterText(large);
    const msLarge = performance.now() - t1;
    assert.ok(!outSmall.includes("BEGIN PRIVATE KEY"), `small flood leaked BEGIN (suffix=${suffix})`);
    assert.ok(!outLarge.includes("BEGIN PRIVATE KEY"), `large flood leaked BEGIN (suffix=${suffix})`);
    assert.ok(msLarge < 250, `264 KB BEGIN..END flood (suffix=${JSON.stringify(suffix)}) took ${msLarge.toFixed(1)}ms (expected < 250ms; 66 KB took ${msSmall.toFixed(1)}ms)`);
  }
});

test("w26-redaction-lows item 2: => and U+21D2 arrow separators mask the value", () => {
  const cases = [
    ["single-quoted =>", "'password' => 'FakeSecret9'", "FakeSecret9"],
    ["double-quoted =>", '"api_key" => "FakeKey9"', "FakeKey9"],
    ["ruby symbol =>", ':secret => "FakeSec9"', "FakeSec9"],
    ["unicode double arrow", "password \u21d2 FakeP9", "FakeP9"],
  ];
  for (const [label, input, leaked] of cases) {
    const out = redactRosterText(input);
    assert.ok(!out.includes(leaked), `${label} leaked "${leaked}" in: ${out}`);
    assert.ok(out.includes("***"), `${label} missing mask in: ${out}`);
  }
});

test("w26-redaction-lows item 3: additional prose forms and PEM edge cases are masked", () => {
  const pemBegin5 = ["-----", "BEGIN", " PRIVATE KEY-----"].join("");
  const pemEnd5 = ["-----", "END", " PRIVATE KEY-----"].join("");
  const pemBegin4 = ["----", "BEGIN", " PRIVATE KEY----"].join("");
  const pemEnd4 = ["----", "END", " PRIVATE KEY----"].join("");
  const mustMask = [
    ["lowercase prose password", "The password is hunterfake", "hunterfake"],
    ["prose password is:", "the password is: Hunter2Fake", "Hunter2Fake"],
    ["bare password is", "password is Hunter2Fake", "Hunter2Fake"],
    ["use the password", "use the password Hunter2Fake", "Hunter2Fake"],
    ["log in with password", "log in with password Hunter2Fake", "Hunter2Fake"],
    ["short key pw:", "pw: Hunter2Fake", "Hunter2Fake"],
    ["query ?pass= lowercase", "GET https://example.com/login?pass=fakelower&u=1", "fakelower"],
    ["session_id kv", "session_id: FakeSess9", "FakeSess9"],
    ["cookie kv", "cookie: session=FakeCookie9", "FakeCookie9"],
    [
      "PEM with stray apostrophe in body",
      `${pemBegin5}\npart1'apostrophe'restFAKE2\n${pemEnd5}\nafter`,
      "restFAKE2",
    ],
    [
      "4-dash PEM block",
      `${pemBegin4}\nMIIEfakeFourDashBody99\n${pemEnd4}\ndone`,
      "MIIEfakeFourDashBody99",
    ],
    [
      "orphan PEM body whose BEGIN was in an earlier segment",
      `MIIEorphanBodySecret99\n${pemEnd5}\nafter`,
      "MIIEorphanBodySecret99",
    ],
  ];
  for (const [label, input, leaked] of mustMask) {
    const out = redactRosterText(input);
    assert.ok(!out.includes(leaked), `${label} leaked "${leaked}" in: ${out}`);
    assert.ok(out.includes("***"), `${label} missing mask in: ${out}`);
  }
  // Trailing text after PEM blocks is preserved.
  const pemTail = redactRosterText(`${pemBegin5}\npart1'apostrophe'restFAKE2\n${pemEnd5}\nafter`);
  assert.ok(pemTail.includes("after"), `text after PEM dropped: ${pemTail}`);
  const orphanTail = redactRosterText(`MIIEorphanBodySecret99\n${pemEnd5}\nafter`);
  assert.ok(orphanTail.includes("after"), `text after orphan PEM dropped: ${orphanTail}`);
});

test("w26-redaction-lows item 4: reason codes and benign short-key values stay readable", () => {
  const mustKeep = [
    "(code: SPAWN_FEATURE_REQUIRED)",
    "code = UNKNOWN_ERROR",
    "code: OPEN_FINDINGS",
    "code: 12/34",
    "tests: 3/3 passed",
    "auth: OAuth2 flow",
  ];
  for (const input of mustKeep) {
    assert.equal(redactRosterText(input), input, `over-masked: ${input}`);
  }
  assert.equal(redactRosterText("pass: 3/3 suites"), "pass: *** suites");
});

test("w26-redaction-lows item 5: pre-set lastMessage is redacted and clipped, and real RunnerBackend has live.known as Map", (t) => {
  const runnerHome = mkTempDir("solid-w26-preset-");
  t.after(() => fs.rmSync(runnerHome, { recursive: true, force: true }));
  const backend = new RunnerBackend({
    client: { home: runnerHome, request: async () => { throw new Error("unused"); } },
    hooks: false,
  });
  assert.ok(backend.live.known instanceof Map, "real RunnerBackend must initialize live.known as a Map");

  const secret = "FakePresetSecret99";
  const longPreset = `failed with password=${secret} ${"detail ".repeat(50)}`;
  const agent = {
    id: "rn-preset1",
    status: "error",
    updatedAt: "2026-12-26T00:00:05.000Z",
    labels: { role: "worker" },
    lastMessage: longPreset,
  };
  const out = backend._withLastMessage(agent);
  assert.ok(typeof out.lastMessage === "string" && out.lastMessage.length > 0, "redacted lastMessage kept");
  assert.ok(!out.lastMessage.includes(secret), `pre-set lastMessage leaked secret: ${out.lastMessage}`);
  assert.ok(out.lastMessage.includes("***"), `pre-set lastMessage missing mask: ${out.lastMessage}`);
  assert.ok(out.lastMessage.length <= ROSTER_LAST_MESSAGE_CAP, `pre-set lastMessage exceeds cap: ${out.lastMessage.length}`);

  // If a pre-set lastMessage redacts to empty (single >4KB token), lastMessage must be dropped, never left raw.
  const hugeTokenAgent = {
    ...agent,
    id: "rn-preset2",
    lastMessage: ["sk", "-proj-"].join("") + "A".repeat(5000),
  };
  const outEmpty = backend._withLastMessage(hugeTokenAgent);
  assert.equal(outEmpty.lastMessage, undefined, "pre-set lastMessage that redacts to empty must be omitted");
});
