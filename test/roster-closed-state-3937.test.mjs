// idea-3937 / Bug852 rn-5c7345dd05a0 finding H3:
// Real Runner status records for lost (resumable & non-resumable) and exited agents are flattened to
// status: "closed" by toAgent(). Preserve lost & exited flags through normalization (toAgent, finishFold,
// CLI agentRow) without leaking the raw exit record, and ensure unarchived, non-retired-role lost/exited
// leads at/above hardCapTokens are NOT skipped by token-watch or lead-handoff.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { afterEach, beforeEach } from "node:test";
import { spawnSync } from "node:child_process";

import { Runner } from "../runner/runner.mjs";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";
import { readRunnerAgentSync, toAgent } from "../server/backend/runner-backend.mjs";
import { isDeadForCompact } from "../server/compact-crossing.mjs";
import { isClosedUnretiredLead, resetLeadHandoffState } from "../server/lead-handoff.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
const CLI_PATH = new URL("../cli/vs.mjs", import.meta.url).pathname;

const tmpDirs = [];
const prevVsHome = process.env.VIBESQUAD_HOME;
const prevVsRoot = process.env.VIBESQUAD_ROOT;
const mkTmp = (prefix = "vs-h3-roster-") => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

beforeEach(() => resetLeadHandoffState());
afterEach(() => resetLeadHandoffState());

test.after(() => {
  if (prevVsHome === undefined) delete process.env.VIBESQUAD_HOME;
  else process.env.VIBESQUAD_HOME = prevVsHome;
  if (prevVsRoot === undefined) delete process.env.VIBESQUAD_ROOT;
  else process.env.VIBESQUAD_ROOT = prevVsRoot;
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
});

const until = async (pred, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting for runner state");
};

function fakeSpawn() {
  const calls = [];
  const impl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 0; child.emit("exit", 0, null); };
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", () => setImmediate(() => child.push({ type: "result", subtype: "success" })));
    const sid = `sess-${calls.length + 1}`;
    setImmediate(() => child.push({ type: "system", subtype: "init", session_id: sid, model: "claude-opus-5-5" }));
    calls.push(child);
    return child;
  };
  return impl;
}

const mkRunner = (dir, spawnImpl = fakeSpawn()) =>
  new Runner({
    dir,
    adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
    parkGraceMs: 60_000,
    bgProbe: null,
  });

function makeRoot() {
  const dir = mkTmp("vs-h3-root-");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({ teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }] }),
  );
  process.env.VIBESQUAD_ROOT = dir;
  return dir;
}

function makeFakeBackend() {
  const agents = new Map();
  const sent = [];
  const created = [];
  const listeners = new Set();
  return {
    agents,
    sent,
    created,
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    async updateAgent(id, { name, labels }) {
      const a = agents.get(id);
      if (!a) return;
      if (labels) a.labels = { ...a.labels, ...labels };
      if (name) a.title = name;
    },
    async updateLabelsIf(id, { labels, ifLabels }) {
      const a = agents.get(id);
      if (!a) throw new Error(`no such agent ${id}`);
      for (const [k, allowed] of Object.entries(ifLabels)) {
        if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
      }
      a.labels = { ...a.labels, ...labels };
      return { applied: true };
    },
    async sendAgentPrompt(id, text, opts) { sent.push({ id, text, ...opts }); },
    async createAgent(p) {
      const id = `rn-succ-${created.length + 1}`;
      const rec = { id, title: p.config?.title ?? id, labels: { ...(p.labels ?? {}) }, status: "idle" };
      created.push({ id, ...p });
      agents.set(id, rec);
      return rec;
    },
    async fetchAgent(id) { return { agent: agents.get(id) ?? null }; },
    async listAgents() { return [...agents.values()]; },
    async deleteHeartbeat() {},
  };
}

/**
 * Capture real Runner status records for:
 * - lostResumable (saved session, fresh Runner has no live child)
 * - lostNoSession (no session event, fresh Runner has no live child)
 * - exited (runner shutdown logged an exit event with a secret in stderr/reason)
 */
async function captureRealClosedRecords(rootDir, tokens) {
  const home = mkTmp("vs-h3-home-");
  const agentsDir = join(home, "agents");
  mkdirSync(agentsDir, { recursive: true });
  const SECRET = "TOP_SECRET_EXIT_TOKEN_3937";

  const leadMeta = (title, extraLabels = {}) => ({
    title,
    labels: { team: "t", lane: "l", role: "lead", ord: "1", ...extraLabels },
  });

  // 1) lost (resumable: true)
  const r1 = mkRunner(agentsDir);
  const lostResumableId = r1.create({ provider: "claude", cwd: rootDir, prompt: "hi", meta: leadMeta("★ L ord1 lost-res") });
  await until(() => r1.status(lostResumableId).status === "idle" && r1.status(lostResumableId).resumable);
  r1.store.append(lostResumableId, "usage", { contextTokens: tokens, inputTokens: tokens });
  const r2 = mkRunner(agentsDir);
  const lostResumableRaw = r2.status(lostResumableId);
  assert.equal(lostResumableRaw.status, "lost");
  assert.equal(lostResumableRaw.resumable, true);

  // 2) exited (with secret inside exit event to verify toAgent never leaks raw exit payload)
  r1.shutdown();
  r1.store.append(lostResumableId, "exit", { code: 1, reason: `crash ${SECRET}` });
  const r3 = mkRunner(agentsDir);
  const exitedId = r3.create({ provider: "claude", cwd: rootDir, prompt: "bye", meta: leadMeta("★ L ord1 exited") });
  await until(() => r3.status(exitedId).status === "idle" && r3.status(exitedId).resumable);
  r3.store.append(exitedId, "usage", { contextTokens: tokens, inputTokens: tokens });
  r3.store.append(exitedId, "exit", { code: 1, reason: `crash ${SECRET}` });
  const exitedRaw = r3.status(exitedId);
  assert.equal(exitedRaw.status, "exited");
  assert.equal(exitedRaw.resumable, false);

  // 3) lost (resumable: false — no session)
  const lostNoSessionId = "rn-lost-nosess";
  r3.store.append(lostNoSessionId, "created", { provider: "claude", model: "claude-opus-5-5", cwd: rootDir, meta: leadMeta("★ L ord1 lost-nosess") });
  r3.store.append(lostNoSessionId, "usage", { contextTokens: tokens, inputTokens: tokens });
  r3.store.append(lostNoSessionId, "status", { status: "running" });
  const lostNoSessionRaw = r3.status(lostNoSessionId);
  assert.equal(lostNoSessionRaw.status, "lost");
  assert.equal(lostNoSessionRaw.resumable, false);

  // Offline fold parity check via runner.json (startedAt in the future so running/idle predate boot -> lost)
  writeFileSync(join(home, "runner.json"), JSON.stringify({ port: 1, pid: process.pid, startedAt: Date.now() + 60_000 }));
  const exitedFolded = readRunnerAgentSync(exitedId, { home });
  const lostNoSessionFolded = readRunnerAgentSync(lostNoSessionId, { home });

  // Build lostResumableId cleanly without the post-shutdown exit in its own log for parity check
  const lrHome = mkTmp("vs-h3-lr-home-");
  const lrAgents = join(lrHome, "agents");
  mkdirSync(lrAgents, { recursive: true });
  const rLr = mkRunner(lrAgents);
  const lrId = rLr.create({ provider: "claude", cwd: rootDir, prompt: "hi", meta: leadMeta("★ L ord1 lost-res-fold") });
  await until(() => rLr.status(lrId).status === "idle" && rLr.status(lrId).resumable);
  rLr.store.append(lrId, "usage", { contextTokens: tokens, inputTokens: tokens });
  writeFileSync(join(lrHome, "runner.json"), JSON.stringify({ port: 1, pid: process.pid, startedAt: Date.now() + 60_000 }));
  const lrFolded = readRunnerAgentSync(lrId, { home: lrHome });
  const lrRaw = mkRunner(lrAgents).status(lrId);
  rLr.shutdown();

  r2.shutdown();
  r3.shutdown();

  return {
    secret: SECRET,
    home,
    lrHome,
    lostResumable: { raw: lrRaw, agent: toAgent(lrRaw), folded: lrFolded },
    lostNoSession: { raw: lostNoSessionRaw, agent: toAgent(lostNoSessionRaw), folded: lostNoSessionFolded },
    exited: { raw: exitedRaw, agent: toAgent(exitedRaw), folded: exitedFolded },
  };
}

test("H3: toAgent and finishFold preserve lost/exited/resumable flags from real Runner closed records without leaking exit payload", async () => {
  const rootDir = makeRoot();
  const cap = await captureRealClosedRecords(rootDir, 307_000);

  for (const [name, expected] of [
    ["lostResumable", { status: "closed", lost: true, exited: false, resumable: true }],
    ["lostNoSession", { status: "closed", lost: true, exited: false, resumable: false }],
    ["exited", { status: "closed", lost: false, exited: true, resumable: false }],
  ]) {
    const { agent, folded } = cap[name];
    assert.equal(agent.status, expected.status, `${name} toAgent.status`);
    assert.equal(agent.lost, expected.lost, `${name} toAgent.lost`);
    assert.equal(agent.exited, expected.exited, `${name} toAgent.exited`);
    assert.equal(agent.resumable, expected.resumable, `${name} toAgent.resumable`);
    assert.equal(agent.lastUsage?.contextWindowUsedTokens, 307_000, `${name} toAgent.lastUsage`);
    assert.equal(folded.status, expected.status, `${name} finishFold.status`);
    assert.equal(folded.lost, expected.lost, `${name} finishFold.lost`);
    assert.equal(folded.exited, expected.exited, `${name} finishFold.exited`);
    assert.equal(folded.resumable, expected.resumable, `${name} finishFold.resumable`);
    assert.ok(!JSON.stringify(agent).includes(cap.secret), `${name} must not leak raw exit payload`);
    assert.equal(isDeadForCompact(agent), true, `${name} isDeadForCompact`);
    assert.equal(isClosedUnretiredLead(agent), true, `${name} isClosedUnretiredLead`);
  }

  assert.equal(isDeadForCompact({ status: "idle", exited: true }), true);
  assert.equal(isClosedUnretiredLead({ id: "rn-bare", status: "closed", labels: { team: "t", lane: "l", role: "lead" } }), false);
});

test("H3: token-watch replaces real toAgent() lost (resumable & non-resumable) and exited leads at 307k without /compact, and skips duplicate re-eval", async () => {
  const rootDir = makeRoot();
  process.env.VIBESQUAD_HOME = mkTmp("vs-h3-vshome-");
  const cap = await captureRealClosedRecords(rootDir, 307_000);

  for (const name of ["lostResumable", "lostNoSession", "exited"]) {
    const r = makeFakeBackend();
    const lead = structuredClone(cap[name].agent);
    r.agents.set(lead.id, lead);
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: process.env.VIBESQUAD_HOME,
      compactor: { run: async () => { assert.fail(`${name} must not attempt /compact`); } },
    });
    try {
      const res = await w.evaluate({ ...lead });
      assert.equal(res.role, "lead", `${name} role`);
      assert.equal(res.result?.stage, "hard-300", `${name} stage`);
      assert.equal(res.result?.triggered, true, `${name} triggered`);
      assert.equal(r.created.length, 1, `${name} created 1 successor`);
      assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300", `${name} trigger label`);
      assert.equal(r.sent.filter((s) => s.text.startsWith("/compact")).length, 0, `${name} sent no /compact`);

      // Re-evaluating the stamped dead lead must NOT spawn a second successor.
      const res2 = await w.evaluate({ ...r.agents.get(lead.id) });
      assert.equal(res2.result?.triggered, false, `${name} repeat eval does not re-trigger`);
      assert.equal(r.created.length, 1, `${name} still only 1 successor`);
    } finally {
      w.stop();
    }
  }
});

test("H3: token-watch keeps skipping synthetic bare closed leads, archived/retired exited leads, and lost/exited leads below hard cap", async () => {
  const rootDir = makeRoot();
  process.env.VIBESQUAD_HOME = mkTmp("vs-h3-vshome-skip-");
  const overCap = await captureRealClosedRecords(rootDir, 307_000);
  const underCap = await captureRealClosedRecords(rootDir, 180_000);

  const skipCases = [
    ["bare-closed-900k", { id: "rn-bare", status: "closed", labels: { team: "t", lane: "l", role: "lead" }, lastUsage: { contextWindowUsedTokens: 900_000, inputTokens: 900_000 } }],
    ["archived-exited-307k", { ...structuredClone(overCap.exited.agent), archivedAt: new Date().toISOString() }],
    ["former-lead-exited-307k", { ...structuredClone(overCap.exited.agent), labels: { ...overCap.exited.agent.labels, role: "former-lead" } }],
    ["lost-resumable-180k", structuredClone(underCap.lostResumable.agent)],
    ["lost-nosession-180k", structuredClone(underCap.lostNoSession.agent)],
    ["exited-180k", structuredClone(underCap.exited.agent)],
  ];

  for (const [name, agent] of skipCases) {
    const r = makeFakeBackend();
    r.agents.set(agent.id, agent);
    const w = startTokenWatcher({ runner: r, rootDir, baseHome: process.env.VIBESQUAD_HOME });
    try {
      const res = await w.evaluate({ ...agent });
      assert.equal(res.role, "skip", `${name} must skip`);
      assert.equal(r.created.length, 0, `${name} must not create successor`);
      assert.equal(r.sent.length, 0, `${name} must not send messages`);
    } finally {
      w.stop();
    }
  }
});

test("H3: vs who preserves lost status for real lost resumable runner lead and excludes exited/non-resumable leads", async () => {
  const rootDir = makeRoot();
  const vsHome = mkTmp("vs-h3-cli-home-");
  const agentsDir = join(vsHome, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    join(vsHome, "teams.json"),
    JSON.stringify({ teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }] }),
  );

  const cap = await captureRealClosedRecords(rootDir, 307_000);
  // Write real log for lost-resumable and exited leads under this isolated VIBESQUAD_HOME.
  const now = Date.now();
  const t0 = now - 60_000;
  writeFileSync(
    join(agentsDir, "rn-lost-res.jsonl"),
    [
      { seq: 0, ts: t0, type: "created", provider: "claude", model: "claude-opus-5-5", cwd: rootDir, meta: { title: "★ L ord1", labels: { team: "t", lane: "l", role: "lead", ord: "1" } } },
      { seq: 1, ts: t0, type: "session", sessionId: "sess-1" },
      { seq: 2, ts: t0, type: "usage", contextTokens: 307_000, inputTokens: 307_000 },
      { seq: 3, ts: t0, type: "status", status: "idle" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  writeFileSync(
    join(agentsDir, "rn-exited-lead.jsonl"),
    [
      { seq: 0, ts: t0, type: "created", provider: "claude", model: "claude-opus-5-5", cwd: rootDir, meta: { title: "★ L ord2", labels: { team: "t", lane: "l", role: "lead", ord: "2" } } },
      { seq: 1, ts: t0, type: "session", sessionId: "sess-2" },
      { seq: 2, ts: t0, type: "usage", contextTokens: 307_000, inputTokens: 307_000 },
      { seq: 3, ts: t0, type: "exit", code: 1, reason: `crash ${cap.secret}` },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  writeFileSync(join(vsHome, "runner", "runner.json"), JSON.stringify({ port: 1, pid: process.pid, startedAt: now }));

  const childEnv = { ...process.env };
  delete childEnv.VIBESQUAD_IGNORE_HOME_TEAMS;
  delete childEnv.VS_AGENT_ID;
  delete childEnv.VS_AGENT_TOKEN;
  delete childEnv.PASEO_AGENT_ID;
  const res = spawnSync(process.execPath, [CLI_PATH, "who", "lead", "--team", "t", "--lane", "l", "--json"], {
    cwd: rootDir,
    env: { ...childEnv, VIBESQUAD_HOME: vsHome, VIBESQUAD_ROOT: rootDir, VIBESQUAD_PORT: "1" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.entries.map((e) => e.id), ["rn-lost-res"]);
  assert.equal(parsed.entries[0].status, "lost");
  assert.ok(!res.stdout.includes(cap.secret));

  const exitedFold = readRunnerAgentSync("rn-exited-lead", { home: join(vsHome, "runner") });
  assert.equal(exitedFold.status, "closed");
  assert.equal(exitedFold.exited, true);
  assert.equal(exitedFold.lost, false);
  assert.equal(exitedFold.resumable, false);
});
