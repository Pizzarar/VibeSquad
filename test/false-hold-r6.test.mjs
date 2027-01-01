import { failedCompactRetry } from "./helpers/compact-retry.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setImmediate as nextImmediate, setTimeout as delay } from "node:timers/promises";

import { Runner } from "../runner/runner.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { createLeadHandoffCoordinator, isAgentNotFoundError, resetLeadHandoffState, selfHandoffVerdict } from "../server/lead-handoff.mjs";
import * as leadHandoffMod from "../server/lead-handoff.mjs";
import { loadBrainstormThresholds, startTokenWatcher } from "../server/token-watch.mjs";
import { buildBrainstormInitialPrompt, unansweredOwnerMessages } from "../server/brainstorm.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { buildNewSquadTeamDef } from "../src/newSquadDef.ts";
import { getBrainstormThresholds, successorDue } from "../src/teams.ts";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const mkTmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const ev = (seq, type, extra = {}) => ({ seq, ts: seq, type, ...extra });

function fakeAdapter() {
  const sent = new Map();
  return {
    canPark: true,
    lazyResume: false,
    sent,
    textsOf: (id) => (sent.get(id) ?? []).map((x) => x.text),
    start({ id, emit, history }) {
      let open = false;
      return {
        pid: process.pid,
        steerable: () => open,
        send(text) {
          open = true;
          const arr = sent.get(id) ?? [];
          if (!sent.has(id)) sent.set(id, arr);
          const rec = { text, primer: undefined };
          arr.push(rec);
          if (typeof history === "function") {
            void Promise.resolve(history()).then((p) => { rec.primer = p; });
          }
          emit("status", { status: "running" });
        },
        cancel() { open = false; },
        kill() { open = false; },
        cleanup() {},
      };
    },
    cleanup() {},
  };
}

function makeFakeRunner() {
  const agents = new Map();
  const sent = [];
  const created = [];
  const listeners = new Set();
  const emit = (evObj) => { for (const fn of listeners) fn(evObj); };
  const clone = (a) => ({ ...a, labels: { ...(a.labels ?? {}) } });
  return {
    agents,
    sent,
    created,
    emit,
    subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    async fetchAgent(id) {
      const a = agents.get(id);
      if (!a) throw Object.assign(new Error("not found"), { status: 404 });
      return { agent: clone(a) };
    },
    async listAgents() { return [...agents.values()].map(clone); },
    async updateAgent(id, patch = {}) {
      const a = agents.get(id);
      if (!a) return;
      if (patch.labels) a.labels = { ...(a.labels ?? {}), ...patch.labels };
      if (patch.name) a.title = patch.name;
      emit({ kind: "agent", agent: clone(a) });
    },
    async sendAgentPrompt(id, text, opts = {}) {
      sent.push({ id, text, ...opts });
      return { queued: false };
    },
    async createAgent(p) {
      const id = `rn-succ-${created.length + 1}`;
      const a = { id, provider: p.config?.provider ?? "claude", model: p.config?.model ?? null, cwd: p.config?.cwd ?? "", status: "idle", labels: { ...(p.labels ?? {}) }, prompt: p.initialPrompt ?? p.prompt ?? "" };
      created.push(a);
      agents.set(id, a);
      return clone(a);
    },
    async deleteHeartbeat() {},
    usage(id, used, status = "idle") {
      const a = agents.get(id);
      a.status = status;
      a.lastUsage = { contextWindowUsedTokens: used };
      emit({ kind: "agent", agent: clone(a) });
    },
  };
}

// H1: old saved default brainstormRestartTokens: 150000 migrates to 250k; custom values stay; new Squads don't write it.
test("r6 H1: brainstormRestartTokens=150000 reads as 250k (team and global); custom stays; upgraded Squad compacts at 160k without restart", async (t) => {
  const rootDir = mkTmp("r6-h1-root-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  writeFileSync(join(rootDir, "teams.json"), JSON.stringify({
    brainstormRestartTokens: 150_000,
    teams: [
      { id: "old", name: "Old", brainstormRestartTokens: 150_000, lanes: [{ id: "l", name: "L" }] },
      { id: "global", name: "Global", lanes: [{ id: "g", name: "G" }] },
      { id: "custom", name: "Custom", brainstormRestartTokens: 180_000, lanes: [{ id: "c", name: "C" }] },
    ],
  }));

  const agentIn = (team, lane) => ({ wakeVersion: 1, wakeOrigins: [], id: `rn-${team}`, provider: "claude", status: "idle", labels: { role: "brainstorm", team, lane } });
  assert.equal(loadBrainstormThresholds(agentIn("old", "l"), rootDir).restartTokens, 250_000, "team 150000 migrates to 250k");
  assert.equal(loadBrainstormThresholds(agentIn("global", "g"), rootDir).restartTokens, 250_000, "global 150000 migrates to 250k");
  assert.equal(loadBrainstormThresholds(agentIn("custom", "c"), rootDir).restartTokens, 180_000, "custom owner value stays");
  assert.equal(getBrainstormThresholds({ brainstormRestartTokens: 150_000 }).restartTokens, 250_000, "UI helper migrates 150000 to 250k");
  assert.equal(getBrainstormThresholds({ brainstormRestartTokens: 180_000 }).restartTokens, 180_000, "UI helper keeps custom value");

  const fresh = buildNewSquadTeamDef({ id: "fresh", name: "Fresh", folderPath: "/tmp/fresh", existingTeams: [] });
  assert.equal("brainstormRestartTokens" in fresh, false, "new Squad must not write brainstormRestartTokens");
  assert.equal("brainstormWarnTokens" in fresh, false, "new Squad must not write brainstormWarnTokens");

  const r = makeFakeRunner();
  const bud = agentIn("old", "l");
  r.agents.set(bud.id, bud);
  const restarts = [];
  const compacts = [];
  const watcher = startTokenWatcher({
    runner: r,
    rootDir,
    isAsleep: () => false,
    restartBuddy: async (body) => { restarts.push(body); return { ok: true, newAgentId: "rn-new" }; },
    compactor: {
      run: async (a, opts) => { compacts.push({ id: a.id, opts }); return { outcome: "ok", after: 80_000 }; },
    },
  });
  t.after(() => watcher.stop());
  r.usage(bud.id, 160_000, "idle");
  await tick(50);
  assert.equal(compacts.length, 1, "upgraded Squad at 160k must compact in place");
  assert.equal(restarts.length, 0, "upgraded Squad at 160k must NOT restart");
});

test("successorDue requires a current handoff marker or the automatic threshold", () => {
  const member = (labels, used = 160_000) => ({
    kind: "lead",
    team: { id: "t", name: "T", color: "#000", lanes: [], paths: [] },
    laneId: "l",
    agent: {
      id: "rn-lead",
      status: "idle",
      labels: { role: "lead", team: "t", lane: "l", ...labels },
      lastUsage: { contextWindowUsedTokens: used },
    },
  });
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1" })), false, "legacy pair alone must be false");
  assert.equal(successorDue(member({ "handoff-flagged": "1" })), false, "handoff-flagged alone must be false");
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1", "handoff-write-prompted": "1" })), true);
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1", "handoff-auto-250": "1" })), true);
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1", "handoff-ready": "1" })), true);
  assert.equal(successorDue(member({ "handoff-capped": "1" })), true);
  assert.equal(successorDue(member({ "handoff-hard-300": "1" })), true);
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1" }, 250_000)), true, "250k+ still due");
});

// r8 M1: prompt-250 claims label first, then sends with serverPing: true (no p250- clientMsgId).
test("r8 M1: prompt-250 claims handoff-write-prompted before sending and passes serverPing without clientMsgId", async (t) => {
  const hRoot = mkTmp("r8-m1-root-");
  const hHome = mkTmp("r8-m1-home-");
  t.after(() => {
    rmSync(hRoot, { recursive: true, force: true });
    rmSync(hHome, { recursive: true, force: true });
  });
  resetLeadHandoffState();
  const order = [];
  const sent = [];
  const coord = createLeadHandoffCoordinator({
    rootDir: hRoot,
    baseHome: hHome,
    setLabels: async (_id, patch) => {
      order.push("label");
      assert.equal(patch["handoff-write-prompted"], "1");
    },
    sendMessage: async (_id, _text, opts = {}) => {
      order.push("send");
      sent.push(opts);
    },
    createAgent: async () => ({ id: "rn-s" }),
  });
  const res = await coord.evaluateLead(
    { id: "rn-m1", provider: "claude", status: "running", labels: { ...failedCompactRetry, role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1" } },
    { usedTokens: 260_000 },
  );
  assert.equal(res.triggered, true);
  assert.deepEqual(order, ["label", "send"]);
  assert.equal(sent[0].serverPing, true);
  assert.equal(sent[0].clientMsgId, undefined);
});

// r8 H3: Buddy at >=250k defers when queued, starting, mid-turn, or snapshot has queued; restarts when idle or errored.
test("r8 H3: Buddy at 260k defers while queued, starting, or mid-turn (event or fresh snap); restarts when idle or errored", async (t) => {
  const rootDir = mkTmp("r8-h3-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const r = makeFakeRunner();
  const restarts = [];
  const w = startTokenWatcher({
    runner: r,
    rootDir,
    restartBuddy: async (b) => { restarts.push(b.agentId); },
  });
  t.after(() => w.stop());

  // Queued status, starting status, running status, and idle+queued: none restart.
  for (const [id, provider, status, extra] of [
    ["rn-b-queued", "claude", "queued", {}],
    ["rn-b-starting", "antigravity-cli", "starting", {}],
    ["rn-b-running", "codex", "running", {}],
    ["rn-b-hasq", "claude", "idle", { queued: true }],
  ]) {
    r.agents.set(id, { wakeVersion: 1, wakeOrigins: [], id, provider, status, ...extra, labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } });
    r.usage(id, 260_000, status);
    await tick();
  }
  assert.deepEqual(restarts, [], "queued, starting, mid-turn, or queued-flag Buddy must NOT restart at 260k");

  // Once idle (no queued), the same queued Buddy restarts.
  r.agents.get("rn-b-hasq").queued = false;
  r.usage("rn-b-queued", 260_000, "idle");
  await tick();
  assert.deepEqual(restarts, ["rn-b-queued"], "previously deferred Buddy restarts once idle");

  // Fresh fetchAgent showing queued also defers an idle event snapshot.
  const origFetch = r.fetchAgent.bind(r);
  r.fetchAgent = async (id) => {
    if (id === "rn-b-freshq") return { agent: { ...r.agents.get(id), status: "idle", queued: true } };
    return origFetch(id);
  };
  r.agents.set("rn-b-freshq", { wakeVersion: 1, wakeOrigins: [], id: "rn-b-freshq", provider: "claude", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } });
  r.usage("rn-b-freshq", 260_000, "idle");
  await tick();
  assert.ok(!restarts.includes("rn-b-freshq"), "fresh snapshot with queued must defer restart");

  // Errored Buddy still restarts at 260k.
  r.agents.set("rn-b-err", { wakeVersion: 1, wakeOrigins: [], id: "rn-b-err", provider: "claude", status: "error", labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } });
  r.usage("rn-b-err", 260_000, "error");
  await tick();
  assert.ok(restarts.includes("rn-b-err"), "errored Buddy still restarts at 260k");
});

// r10 H1: dropped owner steerOnly input produces empty carry and never stamps owner: true.
test("r10 H1: dropped owner steerOnly input gives empty carry", async (t) => {
  const dir = mkTmp("r10-h1-");
  const agentsDir = join(dir, "agents");
  mkdirSync(agentsDir, { recursive: true });
  const received = [];
  const adapter = {
    canPark: false,
    start({ emit }) {
      let open = false;
      return {
        pid: process.pid,
        steerable: () => open,
        send(text, opts = {}) {
          if (opts.steerOnly) return false; // turn-ending / ACP drop -> runner logs steer_dropped
          open = true;
          received.push(text);
          emit("status", { status: "running" });
        },
        cancel() {
          open = false;
          emit("turn_done", { stopReason: "cancelled" });
        },
        kill() { open = false; },
        cleanup() {},
      };
    },
    cleanup() {},
  };
  const runner = new Runner({ dir: agentsDir, adapters: { fake: adapter }, maxLive: 2 });
  t.after(() => { runner.shutdown?.(); rmSync(dir, { recursive: true, force: true }); });

  const id = runner.create({ provider: "fake", model: "m", cwd: dir, prompt: "original prompt" });
  await tick(20);
  const res = runner.send(id, "dropped owner steer", { owner: true, steerOnly: true });
  assert.equal(res.delivered, false);
  const agentSteer = runner.send(id, "non-owner steer", { owner: false, steerOnly: true });
  assert.equal(agentSteer.delivered, false);
  runner.cancel(id);
  await tick(20);

  const events = readFileSync(join(agentsDir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const steerRows = events.filter((e) => e.type === "input" && e.steerOnly === true);
  assert.equal(steerRows.length, 2);
  assert.notEqual(steerRows[0].owner, true, "steerOnly input row must not carry owner: true");
  assert.equal(steerRows[1].owner, false, "steerOnly input row keeps owner: false");
  assert.deepEqual(received, ["original prompt"]);
  assert.equal(unansweredOwnerMessages(events).text, "", "dropped owner steer must produce empty carry");
});

// r10 M1 (updated for r16 rule 2): runner read decides token count, not concurrent live snapshot.
test("r10 M1: runner read of 260k decides over concurrent idle 100k snapshot; no-usage snapshot does not suppress restart", async (t) => {
  const rootDir = mkTmp("r10-m1-root-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const r = makeFakeRunner();
  let releaseFetch = null;
  const fetchStarted = new Promise((resolve) => {
    r.fetchAgent = async (id) => {
      const snap = { ...r.agents.get(id), labels: { ...(r.agents.get(id)?.labels ?? {}) } };
      resolve();
      await new Promise((res) => { releaseFetch = res; });
      return { agent: snap };
    };
  });
  const restarts = [];
  const w = startTokenWatcher({
    runner: r,
    rootDir,
    restartBuddy: async (b) => { restarts.push(b.agentId); },
  });
  t.after(() => w.stop());

  r.agents.set("rn-b-shrink", {
    wakeVersion: 1, wakeOrigins: [], id: "rn-b-shrink",
    provider: "claude",
    status: "idle",
    queued: false,
    labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
  });
  r.usage("rn-b-shrink", 260_000, "idle");
  await fetchStarted;

  // Newer idle snapshot below restart cap arrives while old 260k lookup is in flight.
  r.agents.set("rn-b-shrink", { ...r.agents.get("rn-b-shrink"), status: "idle", queued: false, lastUsage: { contextWindowUsedTokens: 100_000 } });
  r.emit({ kind: "agent", agent: { ...r.agents.get("rn-b-shrink") } });
  await tick();

  releaseFetch();
  await tick(40);
  assert.deepEqual(restarts, ["rn-b-shrink"], "r16: runner read of 260k decides restart despite concurrent 100k event");

  // A later 260k crossing does not double-restart.
  r.fetchAgent = async (id) => ({ agent: { ...r.agents.get(id), labels: { ...(r.agents.get(id)?.labels ?? {}) } } });
  r.usage("rn-b-shrink", 260_000, "idle");
  await tick(40);
  assert.deepEqual(restarts, ["rn-b-shrink"], "already restarted Buddy does not double-restart");

  // A snapshot with no usage number does not count as small.
  r.agents.set("rn-b-nousage", {
    wakeVersion: 1, wakeOrigins: [], id: "rn-b-nousage",
    provider: "claude",
    status: "idle",
    queued: false,
    labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
  });
  r.fetchAgent = async (id) => ({ agent: { wakeVersion: 1, wakeOrigins: [], id, provider: "claude", status: "idle", queued: false, labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } } });
  r.usage("rn-b-nousage", 260_000, "idle");
  await tick(40);
  assert.deepEqual(restarts, ["rn-b-shrink", "rn-b-nousage"], "no-usage snapshot must not suppress restart");
});

// r11 M1 (updated for r16 rule 2 + rule 4): runner reads always return 100k -> 0 restarts, recheck triggers at most one more read (2 total).
test("r11 M1: fetched 100k resolving after newer 265k upsert triggers one recheck read and does not restart when read stays 100k", async (t) => {
  const rootDir = mkTmp("r11-m1-root-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const r = makeFakeRunner();
  let releaseFetch = null;
  let fetchCount = 0;
  const fetchStarted = new Promise((resolve) => {
    r.fetchAgent = async (id) => {
      fetchCount += 1;
      const snap = { ...r.agents.get(id), status: "idle", queued: false, lastUsage: { contextWindowUsedTokens: 100_000 }, labels: { ...(r.agents.get(id)?.labels ?? {}) } };
      if (fetchCount === 1) {
        resolve();
        await new Promise((res) => { releaseFetch = res; });
      }
      return { agent: snap };
    };
  });
  const restarts = [];
  const w = startTokenWatcher({
    runner: r,
    rootDir,
    restartBuddy: async (b) => { restarts.push(b.agentId); },
  });
  t.after(() => w.stop());

  r.agents.set("rn-b-grow", {
    wakeVersion: 1, wakeOrigins: [], id: "rn-b-grow",
    provider: "claude",
    status: "idle",
    queued: false,
    labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
  });
  r.usage("rn-b-grow", 260_000, "idle");
  await fetchStarted;

  // Newer idle 265k upsert arrives before the 100k fetch resolves.
  r.agents.set("rn-b-grow", { ...r.agents.get("rn-b-grow"), status: "idle", queued: false, lastUsage: { contextWindowUsedTokens: 265_000 } });
  r.emit({ kind: "agent", agent: { ...r.agents.get("rn-b-grow") } });
  await tick();

  releaseFetch();
  await tick(40);
  assert.deepEqual(restarts, [], "r16: runner reads stayed 100k so no restart");
  assert.equal(fetchCount, 2, "r16: queued 265k triggers one recheck read then stops");
});

// r11 M2: pending entry with live or archived respawnOf agent gives 0 blockers and empty file; list failure logs 1 blocker.
test("r11 M2: handOverLegacyPendingContextResumes skips existing live/archived respawnOf agents, logs on roster failure, and does not overlap", async (t) => {
  const rootDir = mkTmp("r11-m2-root-");
  const homeDir = mkTmp("r11-m2-home-");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_ROOT = rootDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  const pendingFile = join(homeDir, "context-resume-pending.json");
  const logFile = join(homeDir, "teams", "alpha", "log.jsonl");
  const runStart = async (listFn, waitMs = 30) => {
    const plugin = createPlugin({ startWatcher: false, doneSweepOnStart: false });
    const dispose = plugin({ before: () => () => {}, on: () => () => {}, log: () => {} });
    dispose.setPaseo({
      agents: {
        list: listFn,
        ref: () => ({ refresh: async () => ({ agent: null }), send: async () => {} }),
      },
    });
    await tick(waitMs);
    return dispose;
  };

  // Case 1: live and archived respawnOf agents -> 0 blockers, empty file.
  writeFileSync(pendingFile, JSON.stringify({
    "rn-live-dead": { deadId: "rn-live-dead", where: { team: "alpha", lane: "feat" }, nextStep: "already handed to live" },
    "rn-arch-dead": { deadId: "rn-arch-dead", where: { team: "alpha", lane: "feat" }, nextStep: "already handed to archived" },
  }));
  let gotFilter = null;
  const d1 = await runStart(async (opts) => {
    gotFilter = opts;
    return {
      entries: [
        { agent: { id: "rn-succ-live", labels: { respawnOf: "rn-live-dead" } } },
        { id: "rn-succ-arch", archivedAt: "2026-12-27T00:00:00Z", labels: { respawnOf: "rn-arch-dead" } },
      ],
    };
  });
  d1();
  assert.deepEqual(gotFilter, { filter: { includeArchived: true } }, "must request archived agents too");
  assert.equal(existsSync(logFile), false, "existing live/archived respawnOf agents must produce 0 blockers");
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, "utf8")), {}, "pending file must be emptied");

  // Case 2 (updated for r13 L1): roster read failure -> 0 blockers, logs once, keeps every row for next start.
  writeFileSync(pendingFile, JSON.stringify({
    "rn-list-fail": { deadId: "rn-list-fail", where: { team: "alpha", lane: "feat" }, nextStep: "must not be lost" },
  }));
  const d2Logs = [];
  const origLog = console.log;
  console.log = (...args) => { d2Logs.push(args.join(" ")); };
  try {
    const d2Plugin = createPlugin({ startWatcher: false, doneSweepOnStart: false });
    const d2 = d2Plugin({ before: () => () => {}, on: () => () => {}, log: (m) => d2Logs.push(String(m)) });
    d2.setPaseo({
      agents: {
        list: async () => { throw new Error("roster unavailable"); },
        ref: () => ({ refresh: async () => ({ agent: null }), send: async () => {} }),
      },
    });
    await tick(30);
    d2();
  } finally {
    console.log = origLog;
  }
  assert.equal(existsSync(logFile), false, "roster read failure must log 0 blockers");
  assert.equal("rn-list-fail" in JSON.parse(readFileSync(pendingFile, "utf8")), true, "pending row must be kept on roster read failure");
  assert.equal(d2Logs.filter((l) => l.includes("roster read failed")).length, 1, "roster read failure must log once");

  // Case 3: concurrent setPaseo calls do not overlap.
  writeFileSync(pendingFile, JSON.stringify({
    "rn-overlap": { deadId: "rn-overlap", where: { team: "alpha", lane: "feat" }, nextStep: "no overlap" },
  }));
  let calls = 0;
  let releaseList = null;
  const plugin = createPlugin({ startWatcher: false, doneSweepOnStart: false });
  const dispose = plugin({ before: () => () => {}, on: () => () => {}, log: () => {} });
  const api = {
    agents: {
      list: async () => {
        calls += 1;
        await new Promise((res) => { releaseList = res; });
        return { entries: [{ id: "rn-succ-ov", labels: { respawnOf: "rn-overlap" } }] };
      },
      ref: () => ({ refresh: async () => ({ agent: null }), send: async () => {} }),
    },
  };
  dispose.setPaseo(api);
  dispose.setPaseo(api);
  await tick(15);
  assert.equal(calls, 1, "second setPaseo while first handover is in flight must not overlap");
  releaseList();
  await tick(30);
  dispose();
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, "utf8")), {});
});

// r10 M2: append succeeds + first rename fails + second start gives one blocker and empty file.
test("r10 M2: handOverLegacyPendingContextResumes deduplicates blocker on retry after failed rename", async (t) => {
  const rootDir = mkTmp("r10-m2-root-");
  const homeDir = mkTmp("r10-m2-home-");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_ROOT = rootDir;
  const origRename = fs.renameSync;
  t.after(() => {
    fs.renameSync = origRename;
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  const startOnce = async () => {
    const plugin = createPlugin({ startWatcher: false, doneSweepOnStart: false });
    const dispose = plugin({ before: () => () => {}, on: () => () => {}, log: () => {} });
    dispose.setPaseo({
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({ refresh: async () => ({ agent: null }), send: async () => {} }),
      },
    });
    await tick(30);
    dispose();
  };

  const pendingFile = join(homeDir, "context-resume-pending.json");
  writeFileSync(pendingFile, JSON.stringify({
    "rn-retry": {
      deadId: "rn-retry",
      where: { team: "alpha", lane: "feat" },
      title: "WorkerRetry",
      nextStep: "finish retry test",
    },
  }));

  let failedOnce = false;
  fs.renameSync = (from, to) => {
    if (!failedOnce && String(to) === pendingFile) {
      failedOnce = true;
      throw Object.assign(new Error("simulated rename failure"), { code: "EPERM" });
    }
    return origRename(from, to);
  };

  await startOnce();
  assert.equal(failedOnce, true, "rename failure was injected");
  const logFile = join(homeDir, "teams", "alpha", "log.jsonl");
  assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 1, "first start wrote one blocker");
  assert.equal("rn-retry" in JSON.parse(readFileSync(pendingFile, "utf8")), true, "entry stayed after failed rename");

  await startOnce();
  const rows = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1, "second start must not duplicate the blocker");
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, "utf8")), {}, "pending file is emptied after second start");
});

// r9 H1: legacy context-resume-pending.json hands off undelivered follow-ups locally to team log once.
test("r9 H1: legacy context-resume-pending.json writes blocker log once per undelivered entry, skips fallbackPingSent, keeps failed writes, ignores corrupt/empty", async (t) => {
  const rootDir = mkTmp("r9-h1-root-");
  const homeDir = mkTmp("r9-h1-home-");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_ROOT = rootDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });
  const logs = [];
  const origConsoleLog = console.log;
  console.log = (...args) => logs.push(args.map(String).join(" "));
  t.after(() => { console.log = origConsoleLog; });

  const startOnce = async (expectedListCalls = 1) => {
    let listCalls = 0;
    let sends = 0;
    const plugin = createPlugin({ startWatcher: false, doneSweepOnStart: false });
    const dispose = plugin({ before: () => () => {}, on: () => () => {}, log: () => {} });
    dispose.setPaseo({
      agents: {
        list: async () => { listCalls += 1; return { entries: [] }; },
        ref: () => ({ refresh: async () => ({ agent: null }), send: async () => { sends += 1; } }),
      },
    });
    await tick(30);
    dispose();
    assert.equal(listCalls, expectedListCalls, "list agents only once when eligible entries exist");
    assert.equal(sends, 0, "must not send any message");
  };

  const pendingFile = join(homeDir, "context-resume-pending.json");
  const longFollowUp = "Continue unit X: " + "verify full text is never truncated. ".repeat(10);
  // Make log.jsonl for fail-team a directory so appendFileSync fails with EISDIR.
  mkdirSync(join(homeDir, "teams", "fail-team", "log.jsonl"), { recursive: true });
  writeFileSync(pendingFile, JSON.stringify({
    "rn-undelivered": {
      deadId: "rn-undelivered",
      where: { team: "alpha", lane: "feat" },
      title: "Worker1",
      nextStep: longFollowUp,
      rawLast: "last note",
    },
    "rn-sent": {
      deadId: "rn-sent",
      where: { team: "alpha", lane: "feat" },
      nextStep: "already sent",
      fallbackPingSent: true,
    },
    "rn-nolane": {
      deadId: "rn-nolane",
      where: { team: "alpha" },
      rawLast: "no-lane follow-up",
    },
    "rn-noteam": {
      deadId: "rn-noteam",
      rawLast: "no-team follow-up",
    },
    "rn-fail": {
      deadId: "rn-fail",
      where: { team: "fail-team", lane: "hub" },
      nextStep: "should stay on disk",
    },
  }));

  await startOnce();
  const logFile = join(homeDir, "teams", "alpha", "log.jsonl");
  const rows = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 2, "exactly two entries logged (undelivered + no-lane); fallbackPingSent/no-team/failed skipped");
  assert.equal(rows[0].type, "blocker");
  assert.equal(rows[0].lane, "feat");
  assert.ok(rows[0].text.includes("rn-undelivered"), "worker id included");
  assert.ok(rows[0].text.includes(longFollowUp.trim()), "full follow-up text included without truncation");
  assert.equal(rows[1].type, "blocker");
  assert.equal(rows[1].lane, "vibesquad", "missing lane defaults to vibesquad hub lane");
  assert.ok(rows[1].text.includes("rn-nolane") && rows[1].text.includes("no-lane follow-up"));

  const after = JSON.parse(readFileSync(pendingFile, "utf8"));
  assert.equal("rn-undelivered" in after, false, "delivered entry removed from file");
  assert.equal("rn-nolane" in after, false, "delivered no-lane entry removed from file");
  assert.equal("rn-sent" in after, true, "fallbackPingSent entry untouched");
  assert.equal("rn-noteam" in after, true, "no-team entry kept");
  assert.equal("rn-fail" in after, true, "failed log write entry kept for next start");

  // Second start adds nothing.
  await startOnce();
  const rowsAfterSecond = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rowsAfterSecond.length, 2, "second start adds nothing");

  // Corrupt file is left untouched and named in one log line.
  logs.length = 0;
  writeFileSync(pendingFile, "{not-json");
  await startOnce(0);
  assert.equal(readFileSync(pendingFile, "utf8"), "{not-json", "corrupt file untouched");
  assert.equal(logs.filter((l) => l.includes("context-resume-pending.json")).length, 1, "corrupt file named in one log line");

  // Empty file does nothing.
  logs.length = 0;
  writeFileSync(pendingFile, "");
  await startOnce(0);
  assert.equal(logs.filter((l) => l.includes("context-resume-pending.json")).length, 0, "empty file does nothing");
});

// r9 H3: older idle fetchAgent lookup released after newer queued event makes zero restart calls; restarts once idle.
test("r9 H3: newer queued event wins over older idle fetchAgent snapshot; restarts once Buddy is idle", async (t) => {
  const rootDir = mkTmp("r9-h3-root-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const r = makeFakeRunner();
  let releaseFetch = null;
  let fetchCount = 0;
  const fetchStarted = new Promise((resolve) => {
    r.fetchAgent = async (id) => {
      fetchCount += 1;
      const snap = { ...r.agents.get(id), labels: { ...(r.agents.get(id)?.labels ?? {}) } };
      if (fetchCount === 1) {
        resolve();
        await new Promise((res) => { releaseFetch = res; });
      }
      return { agent: snap };
    };
  });
  const restarts = [];
  const w = startTokenWatcher({
    runner: r,
    rootDir,
    restartBuddy: async (b) => { restarts.push(b.agentId); },
  });
  t.after(() => w.stop());

  r.agents.set("rn-b-race", {
    wakeVersion: 1, wakeOrigins: [], id: "rn-b-race",
    provider: "claude",
    status: "idle",
    queued: false,
    labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
  });
  r.usage("rn-b-race", 260_000, "idle");
  await fetchStarted;

  // Newer queued owner-turn event arrives while older idle lookup is still in flight.
  r.agents.set("rn-b-race", { ...r.agents.get("rn-b-race"), status: "running", queued: true });
  r.emit({ kind: "agent", agent: { ...r.agents.get("rn-b-race") } });
  await tick();

  // Release the older idle lookup result.
  releaseFetch();
  await tick(40);
  assert.equal(restarts.length, 0, "older idle lookup must not trigger restart when newer event is queued");

  // Once the Buddy becomes idle, restart fires once.
  r.fetchAgent = async (id) => ({ agent: { ...r.agents.get(id), labels: { ...(r.agents.get(id)?.labels ?? {}) } } });
  r.agents.set("rn-b-race", { ...r.agents.get("rn-b-race"), status: "idle", queued: false });
  r.emit({ kind: "agent", agent: { ...r.agents.get("rn-b-race") } });
  await tick(40);
  assert.deepEqual(restarts, ["rn-b-race"], "restarts once Buddy is idle");
});

// L1: turn rotation stamp removed from vsAsked and constant deleted.
test("r6 L1: handoff-turn-rotation no longer authorizes self-handoff and TURN_ROTATION_LABEL is deleted", () => {
  const lead = { id: "rn-l1", status: "idle", labels: { role: "lead", team: "t", lane: "l", "handoff-turn-rotation": "1" } };
  assert.equal(selfHandoffVerdict(lead).refuse, true, "retired turn-rotation stamp must not authorize self-handoff");
  assert.equal("TURN_ROTATION_LABEL" in leadHandoffMod, false, "TURN_ROTATION_LABEL must be deleted");
});

// Leftover 80k advice removed from Buddy boot prompt and DrawerHeader.
test("r6 80k cleanup: Buddy boot prompt and DrawerHeader remove 80k warning advice", () => {
  const boot = buildBrainstormInitialPrompt({ laneId: "l", laneUpper: "L", summaryContent: "# Brief", latestPlan: "docs/PLAN.md" });
  assert.doesNotMatch(boot, /80k/i, "Buddy boot prompt must not mention >=80k");
  const drawerHeader = readFileSync(join(import.meta.dirname, "..", "src", "DrawerHeader.tsx"), "utf8");
  assert.doesNotMatch(drawerHeader, /Getting heavy/, "DrawerHeader must not contain Getting heavy banner");
  assert.doesNotMatch(drawerHeader, /brainstorm-warn-banner/, "DrawerHeader must not render brainstorm-warn-banner");
  const duties = readFileSync(join(import.meta.dirname, "..", "server", "hooks", "agent-duties.ts"), "utf8");
  assert.doesNotMatch(duties, /At >=80k tokens/, "BRAINSTORM_PACK must not mention >=80k");
});

// r7 H5: isAgentNotFoundError trusts HTTP status first and only matches exact agent-not-found messages when no status is set.
test("r7 H5: isAgentNotFoundError rejects 503 even with discovery-file not-found text and matches only exact agent-not-found without status", () => {
  assert.equal(isAgentNotFoundError(Object.assign(new Error("runner discovery file not found"), { status: 503 })), false);
  assert.equal(isAgentNotFoundError(Object.assign(new Error("no such agent"), { status: 503 })), false);
  assert.equal(isAgentNotFoundError(Object.assign(new Error("agent not found"), { statusCode: 503 })), false);
  assert.equal(isAgentNotFoundError(Object.assign(new Error("not found"), { status: 404 })), true);
  assert.equal(isAgentNotFoundError(Object.assign(new Error("Service Unavailable"), { status: 404 })), true);
  assert.equal(isAgentNotFoundError(new Error("runner discovery file not found")), false);
  assert.equal(isAgentNotFoundError(new Error("file not found")), false);
  assert.equal(isAgentNotFoundError(new Error("no such agent rn-1")), true);
  assert.equal(isAgentNotFoundError(new Error("agent rn-1 not found")), true);
  assert.equal(isAgentNotFoundError(new Error("unknown agent")), true);
  assert.equal(isAgentNotFoundError(new Error("agent not found")), true);
});

// r12 M2: existing successor gets respawnedAs backlink and open watch retargeted before dropping the row;
// accepts reverse direction (old worker already has respawnedAs); keeps row if label write or retarget fails; no archive/resume/create.
test("r12 M2: handOverLegacyPendingContextResumes repairs respawnedAs and retargets watches before clearing row, keeps row on failure", async (t) => {
  const { addWatch, listWatches } = await import("../server/watch-sets.mjs");
  const rootDir = mkTmp("r12-m2-root-");
  const homeDir = mkTmp("r12-m2-home-");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_ROOT = rootDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  const pendingFile = join(homeDir, "context-resume-pending.json");
  const logFile = join(homeDir, "teams", "alpha", "log.jsonl");
  const watchTarget = (id) => listWatches({ home: homeDir }).find((s) => s.id === id)?.items?.[0]?.ref;

  const runCase = async ({ entries, setLabels, watchSets = false, subscribeRunnerEvents }) => {
    let archived = 0;
    let created = 0;
    let sent = 0;
    const plugin = createPlugin({
      startWatcher: false,
      doneSweepOnStart: false,
      watchSets,
      ...(subscribeRunnerEvents ? { subscribeRunnerEvents } : {}),
      setLabels,
    });
    const dispose = plugin({ before: () => () => {}, on: () => () => {}, log: () => {} });
    dispose.setPaseo({
      agents: {
        list: async () => ({ entries }),
        create: async () => { created += 1; return { id: "rn-unexpected" }; },
        ref: () => ({
          refresh: async () => ({ agent: null }),
          archive: async () => { archived += 1; },
          send: async () => { sent += 1; },
        }),
      },
    });
    await tick(40);
    dispose();
    return { archived, created, sent };
  };

  // Case A: successor carries respawnOf, old worker lacks respawnedAs (and Case B: different respawnedAs) -> repaired & retargeted, no blocker, row removed.
  const wA = addWatch({ owner: "rn-lead", items: [{ kind: "agent", ref: "rn-old-a" }] }, { home: homeDir }).id;
  const wB = addWatch({ owner: "rn-lead", items: [{ kind: "agent", ref: "rn-old-b" }] }, { home: homeDir }).id;
  // Case C: reverse direction — old worker already has respawnedAs, no respawnOf agent -> retargeted, no blocker, row removed.
  const wC = addWatch({ owner: "rn-lead", items: [{ kind: "agent", ref: "rn-old-c" }] }, { home: homeDir }).id;
  writeFileSync(pendingFile, JSON.stringify({
    "rn-old-a": { deadId: "rn-old-a", where: { team: "alpha", lane: "feat" }, nextStep: "a" },
    "rn-old-b": { deadId: "rn-old-b", where: { team: "alpha", lane: "feat" }, nextStep: "b" },
    "rn-old-c": { deadId: "rn-old-c", where: { team: "alpha", lane: "feat" }, nextStep: "c" },
  }));
  const labelWrites = [];
  const res1 = await runCase({
    entries: [
      { id: "rn-old-a", labels: {} },
      { id: "rn-new-a", labels: { respawnOf: "rn-old-a" } },
      { id: "rn-old-b", labels: { respawnedAs: "rn-wrong" } },
      { id: "rn-new-b", labels: { respawnOf: "rn-old-b" } },
      { id: "rn-old-c", labels: { respawnedAs: "rn-new-c" } },
    ],
    setLabels: async (id, labels) => { labelWrites.push({ id, labels }); },
  });
  assert.deepEqual(res1, { archived: 0, created: 0, sent: 0 }, "no archive, create, or send");
  assert.deepEqual(labelWrites, [
    { id: "rn-old-a", labels: { respawnedAs: "rn-new-a" } },
    { id: "rn-old-b", labels: { respawnedAs: "rn-new-b" } },
  ]);
  assert.equal(watchTarget(wA), "rn-new-a");
  assert.equal(watchTarget(wB), "rn-new-b");
  assert.equal(watchTarget(wC), "rn-new-c");
  assert.equal(existsSync(logFile), false, "0 blockers logged for existing successors");
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, "utf8")), {});

  // Case D: label write fails -> row stays on disk for next start.
  const wD = addWatch({ owner: "rn-lead", items: [{ kind: "agent", ref: "rn-old-d" }] }, { home: homeDir }).id;
  writeFileSync(pendingFile, JSON.stringify({
    "rn-old-d": { deadId: "rn-old-d", where: { team: "alpha", lane: "feat" }, nextStep: "d" },
  }));
  await runCase({
    entries: [
      { id: "rn-old-d", labels: {} },
      { id: "rn-new-d", labels: { respawnOf: "rn-old-d" } },
    ],
    setLabels: async () => { throw new Error("label write failed"); },
  });
  assert.equal("rn-old-d" in JSON.parse(readFileSync(pendingFile, "utf8")), true, "row kept when setLabels fails");
  assert.equal(watchTarget(wD), "rn-old-d");
  assert.equal(existsSync(logFile), false, "no blocker logged on label write failure");

  // Case E: watch retarget fails (corrupt watches.json) with active watch engine -> row stays on disk.
  const watchesFile = join(homeDir, "watches.json");
  writeFileSync(watchesFile, "{corrupt");
  writeFileSync(pendingFile, JSON.stringify({
    "rn-old-e": { deadId: "rn-old-e", where: { team: "alpha", lane: "feat" }, nextStep: "e" },
  }));
  await runCase({
    entries: [
      { id: "rn-old-e", labels: { respawnedAs: "rn-new-e" } },
      { id: "rn-new-e", labels: { respawnOf: "rn-old-e" } },
    ],
    watchSets: { home: homeDir },
    setLabels: async () => {},
  });
  assert.equal("rn-old-e" in JSON.parse(readFileSync(pendingFile, "utf8")), true, "row kept when watch retarget fails");
  assert.equal(existsSync(logFile), false);
});

test("r13 M2: Buddy over restart cap during busy lower-cap compaction is re-evaluated at settle time without dropping, double-restarting, or restarting after drop", async (t) => {
  const runProbe = async ({ dropToAfter = null, compactOutcome = "still-over", emitCount = 1 }) => {
    const rootDir = mkTmp("r13-m2-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const listeners = new Set();
    let releaseCompact;
    const calls = [];
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r13m2",
      provider: "claude",
      status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: 155_000 },
    };
    const emit = (tok) => {
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      buddy.status = "idle";
      for (const fn of listeners) fn({ kind: "agent", agent: { ...buddy, labels: { ...buddy.labels } } });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => [],
      fetchAgent: async () => ({ agent: { ...buddy, labels: { ...buddy.labels } } }),
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const compactor = {
      run: async (_a, opts) => {
        calls.push(["manual", opts.cap]);
        if (opts.labels) buddy.labels = { ...buddy.labels, ...opts.labels };
        await new Promise((r) => { releaseCompact = r; });
        return { outcome: compactOutcome, after: dropToAfter ?? 255_000 };
      },
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      compactor,
      restartBuddy: async () => { calls.push(["restart"]); return { ok: true }; },
    });
    try {
      emit(155_000);
      await tick(20);
      for (let i = 0; i < emitCount; i += 1) emit(255_000);
      if (dropToAfter !== null) emit(dropToAfter);
      releaseCompact();
      await tick(50);
    } finally {
      w.stop();
    }
    return calls;
  };

  assert.deepEqual(await runProbe({}), [["manual", 150_000], ["restart"]], "reviewer probe: 255k idle during 150k compaction restarts after settle");
  assert.deepEqual(await runProbe({ dropToAfter: 80_000, compactOutcome: "ok" }), [["manual", 150_000]], "compaction succeeded and reading dropped: no restart");
  assert.deepEqual(await runProbe({ emitCount: 3 }), [["manual", 150_000], ["restart"]], "multiple 255k events during compaction produce one restart only");
});

test("r14 M1: ok compaction measured below restartTokens drops queued rechecks until a post-settlement reading", async (t) => {
  const runCase = async ({
    compactOutcome = "ok",
    after = 80_000,
    omitAfter = false,
    compactReason,
    refreshMode = "throw",
    emitSecondHighDuringCompact = false,
    emitSecondHighDuringRefresh = false,
    emitHighMicrotaskTicks = 0,
    postSettleHigh = false,
  }) => {
    const rootDir = mkTmp("r14-m1-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const listeners = new Set();
    let releaseCompact;
    let releaseRefresh;
    let refreshInFlight = false;
    let refreshCalls = 0;
    let inPostSettle = false;
    const calls = [];
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r14m1",
      provider: "claude",
      status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: 155_000 },
    };
    const emit = (tok) => {
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      buddy.status = "idle";
      for (const fn of listeners) fn({ kind: "agent", agent: { ...buddy, labels: { ...buddy.labels } } });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => [],
      fetchAgent: async () => {
        // Authorize the initial compact separately from the scripted replay reads.
        if (!releaseCompact) return { agent: { ...buddy } };
        refreshCalls += 1;
        if (inPostSettle) {
          if (refreshMode === "throw") throw new Error("refresh down");
          return { agent: { ...buddy, labels: { ...buddy.labels }, lastUsage: { contextWindowUsedTokens: 255_000 } } };
        }
        if (refreshMode === "throw") throw new Error("refresh down");
        if (emitSecondHighDuringRefresh && refreshCalls === 1) {
          refreshInFlight = true;
          await new Promise((r) => { releaseRefresh = r; });
          refreshInFlight = false;
        }
        return { agent: { ...buddy, labels: { ...buddy.labels }, lastUsage: { contextWindowUsedTokens: 80_000 } } };
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const compactor = {
      run: async (_a, opts) => {
        calls.push(["manual", opts.cap]);
        if (opts.labels) buddy.labels = { ...buddy.labels, ...opts.labels };
        await new Promise((r) => { releaseCompact = r; });
        return {
          outcome: compactOutcome,
          ...(compactReason ? { reason: compactReason } : {}),
          ...(omitAfter ? {} : { after }),
        };
      },
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      compactor,
      restartBuddy: async (body) => { calls.push(["restart", body.usedTokens]); return { ok: true }; },
    });
    try {
      emit(155_000);
      await tick(20);
      emit(255_000);
      if (emitSecondHighDuringCompact) emit(255_000);
      releaseCompact();
      if (emitHighMicrotaskTicks > 0) {
        for (let i = 0; i < emitHighMicrotaskTicks; i += 1) await Promise.resolve();
        emit(255_000);
      }
      if (emitSecondHighDuringRefresh) {
        await tick(20);
        if (refreshInFlight) {
          emit(255_000);
          releaseRefresh();
        }
      }
      await tick(50);
      const afterSettle = calls.slice();
      if (postSettleHigh) {
        inPostSettle = true;
        emit(255_000);
        await tick(50);
      }
      return { afterSettle, final: calls, refreshCalls };
    } finally {
      w.stop();
    }
  };

  await t.test("255k during ok(80k) with throwing refresh: no restart; new 255k after settlement restarts once", async () => {
    const c = await runCase({ refreshMode: "throw", postSettleHigh: true });
    assert.deepEqual(c.afterSettle, [["manual", 150_000]], "ok after 80k with throwing refresh: no restart");
    assert.deepEqual(c.final, [["manual", 150_000], ["restart", 255_000]], "new 255k after settlement restarts once");
  });

  await t.test("two 255k readings before settlement during ok(80k) with 80k refresh: no restart; new 255k after settlement restarts once", async () => {
    const c = await runCase({ refreshMode: "80k", emitSecondHighDuringCompact: true, emitSecondHighDuringRefresh: true, postSettleHigh: true });
    assert.deepEqual(c.afterSettle, [["manual", 150_000]], "ok after 80k with second 255k before settlement and 80k refresh: no restart");
    assert.deepEqual(c.final, [["manual", 150_000], ["restart", 255_000]], "new 255k after settlement restarts once");
    assert.equal(c.refreshCalls, 3, "recheck fetch, refresh-window reading, and post-settlement reading each fetched");
  });

  await t.test("second 255k queued in microtask window before evaluation settles: still dropped", async () => {
    const c = await runCase({ refreshMode: "throw", emitHighMicrotaskTicks: 2 });
    assert.deepEqual(c.afterSettle, [["manual", 150_000]], "255k queued in microtask before evaluation settles must be dropped");
  });

  await t.test("compaction failed with 255k during it: still one restart", async () => {
    const c = await runCase({ compactOutcome: "failed", after: 80_000, refreshMode: "throw" });
    assert.deepEqual(c.final, [["manual", 150_000], ["restart", 255_000]], "failed compaction keeps r13 recheck");
  });

  await t.test("compaction ok with after 255k: still one restart", async () => {
    const c = await runCase({ compactOutcome: "ok", after: 255_000, refreshMode: "throw" });
    assert.deepEqual(c.final, [["manual", 150_000], ["restart", 255_000]], "ok compaction with after >= restartTokens keeps r13 recheck");
  });

  await t.test("compaction skipped, busy, or ok without finite after: still keep r13 recheck", async () => {
    const cSkip = await runCase({ compactOutcome: "skipped", compactReason: "no-compact", after: 80_000, refreshMode: "throw" });
    assert.deepEqual(cSkip.final, [["manual", 150_000], ["restart", 255_000]], "skipped compaction keeps r13 recheck");
    const cBusy = await runCase({ compactOutcome: "skipped", compactReason: "busy", after: 80_000, refreshMode: "throw" });
    assert.deepEqual(cBusy.final, [["manual", 150_000], ["restart", 255_000]], "busy compaction keeps r13 recheck");
    const cNoAfter = await runCase({ compactOutcome: "ok", omitAfter: true, refreshMode: "throw" });
    assert.deepEqual(cNoAfter.final, [["manual", 150_000], ["restart", 255_000]], "ok compaction with missing after keeps r13 recheck");
    const cNull = await runCase({ compactOutcome: "ok", after: null, refreshMode: "throw" });
    assert.deepEqual(cNull.final, [["manual", 150_000], ["restart", 255_000]], "ok compaction with null after keeps r13 recheck");
    const cInf = await runCase({ compactOutcome: "ok", after: Number.POSITIVE_INFINITY, refreshMode: "throw" });
    assert.deepEqual(cInf.final, [["manual", 150_000], ["restart", 255_000]], "ok compaction with Infinity after keeps r13 recheck");
    const cNaN = await runCase({ compactOutcome: "ok", after: Number.NaN, refreshMode: "throw" });
    assert.deepEqual(cNaN.final, [["manual", 150_000], ["restart", 255_000]], "ok compaction with NaN after keeps r13 recheck");
  });
});

test("r13 L1: roster failure keeps pending row, watch target, and logs once; next start repairs", async (t) => {
  const { addWatch, listWatches } = await import("../server/watch-sets.mjs");
  const rootDir = mkTmp("r13-l1-root-");
  const homeDir = mkTmp("r13-l1-home-");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_ROOT = rootDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  const pendingFile = join(homeDir, "context-resume-pending.json");
  const logFile = join(homeDir, "teams", "alpha", "log.jsonl");
  const wId = addWatch({ owner: "rn-lead", items: [{ kind: "agent", ref: "rn-old-l1" }] }, { home: homeDir }).id;
  const watchTarget = () => listWatches({ home: homeDir }).find((s) => s.id === wId)?.items?.[0]?.ref;
  writeFileSync(pendingFile, JSON.stringify({
    "rn-old-l1": { deadId: "rn-old-l1", where: { team: "alpha", lane: "feat" }, nextStep: "keep me" },
  }));

  const writes = [];
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(" ")); };
  t.after(() => { console.log = origLog; });
  const runOnce = async (listFn) => {
    const plugin = createPlugin({
      startWatcher: false,
      doneSweepOnStart: false,
      setLabels: async (id, labels) => { writes.push({ id, labels }); },
    });
    const dispose = plugin({ before: () => () => {}, on: () => () => {}, log: (m) => logs.push(String(m)) });
    dispose.setPaseo({
      agents: { list: listFn, ref: () => ({ refresh: async () => ({ agent: null }), send: async () => {} }) },
    });
    await tick(40);
    dispose();
  };

  await runOnce(async () => { throw new Error("temporary roster outage"); });
  assert.equal("rn-old-l1" in JSON.parse(readFileSync(pendingFile, "utf8")), true, "row kept on roster failure");
  assert.equal(watchTarget(), "rn-old-l1", "watch stays on predecessor");
  assert.deepEqual(writes, [], "zero backlink writes");
  assert.equal(existsSync(logFile), false, "zero blockers logged");
  assert.equal(logs.filter((m) => m.includes("roster read failed")).length, 1, "logged once");

  await runOnce(async () => ({
    entries: [
      { id: "rn-old-l1", labels: {} },
      { id: "rn-new-l1", labels: { respawnOf: "rn-old-l1" } },
    ],
  }));
  assert.deepEqual(writes, [{ id: "rn-old-l1", labels: { respawnedAs: "rn-new-l1" } }]);
  assert.equal(watchTarget(), "rn-new-l1");
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, "utf8")), {});
});

test("r13 L2: legacy fallback row with fallbackPingSent and missing archive label sets label, sends no second ping, keeps row on write failure", async (t) => {
  const rootDir = mkTmp("r13-l2-root-");
  const homeDir = mkTmp("r13-l2-home-");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_ROOT = rootDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  const pendingFile = join(homeDir, "context-resume-pending.json");
  const logFile = join(homeDir, "teams", "alpha", "log.jsonl");
  const runOnce = async (setLabels) => {
    let sent = 0;
    const plugin = createPlugin({ startWatcher: false, doneSweepOnStart: false, setLabels });
    const dispose = plugin({ before: () => () => {}, on: () => () => {}, log: () => {} });
    dispose.setPaseo({
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({ refresh: async () => ({ agent: null }), send: async () => { sent += 1; } }),
      },
    });
    await tick(40);
    dispose();
    return sent;
  };

  // Write succeeds -> sets vs.auto-archived, removes row, 0 pings, 0 blockers.
  writeFileSync(pendingFile, JSON.stringify({
    "rn-fallback": { deadId: "rn-fallback", where: { team: "alpha", lane: "feat" }, fallbackPingSent: true, fallbackLabelSet: false },
  }));
  const writes = [];
  const sent1 = await runOnce(async (id, labels) => { writes.push({ id, labels }); });
  assert.equal(sent1, 0, "no second ping");
  assert.deepEqual(writes, [{ id: "rn-fallback", labels: { "vs.auto-archived": "1" } }]);
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, "utf8")), {});
  assert.equal(existsSync(logFile), false);

  // Write fails (non-404) -> row stays on disk.
  writeFileSync(pendingFile, JSON.stringify({
    "rn-fb-fail": { deadId: "rn-fb-fail", where: { team: "alpha", lane: "feat" }, fallbackPingSent: true, fallbackLabelSet: false },
  }));
  await runOnce(async () => { throw new Error("runner write failed"); });
  assert.equal("rn-fb-fail" in JSON.parse(readFileSync(pendingFile, "utf8")), true, "row kept when archive label write fails");

  // Agent not found (404) -> treated as done (same as base), row removed.
  writeFileSync(pendingFile, JSON.stringify({
    "rn-fb-gone": { deadId: "rn-fb-gone", where: { team: "alpha", lane: "feat" }, fallbackPingSent: true, fallbackLabelSet: false },
  }));
  await runOnce(async () => { const e = new Error("agent not found"); e.status = 404; throw e; });
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, "utf8")), {}, "404 removes row like base");
});

test("r15 M1: queued over-cap reading after ok(<restartTokens) compaction is decided by one fresh fetchAgent read", async (t) => {
  const { createCompactor } = await import("../server/compact-step.mjs");

  await t.test("real createCompactor: 255k arrives after 80k sample and before settlement, fresh read says 255k: one restart", async () => {
    const rootDir = mkTmp("r15-m1-real-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const listeners = new Set();
    const calls = [];
    let currentTokens = 155_000;
    let emittedDuringSpend = false;
    let fetchCalls = 0;
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r15-real",
      provider: "claude",
      status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: currentTokens },
    };
    const snapshot = (tok = currentTokens) => ({
      ...buddy,
      labels: { ...buddy.labels },
      lastUsage: { contextWindowUsedTokens: tok },
    });
    const emit = (evObj) => { for (const fn of listeners) fn(evObj); };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => [],
      fetchAgent: async () => {
        fetchCalls += 1;
        return { agent: snapshot() };
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async (id, text) => {
        calls.push(["send", text]);
        // Simulate real /compact completing and shrinking the sampled meter to 80k.
        setTimeout(() => {
          currentTokens = 80_000;
          emit({ kind: "timeline", type: "compacted", agentId: id, trigger: "manual" });
          emit({ kind: "turn_ended", agentId: id, status: "ok", agent: snapshot(80_000) });
        }, 10);
        return { queued: false };
      },
      deleteHeartbeat: async () => {},
    };
    const compactor = createCompactor({
      runner,
      settleMs: 500,
      log: () => {},
      readEvents: async () => {
        if (!emittedDuringSpend) {
          emittedDuringSpend = true;
          // Reviewer's race: runner publishes idle 255k after usedNow() sampled 80k and before spendOf() finishes.
          currentTokens = 255_000;
          emit({ kind: "agent", agent: snapshot(255_000) });
        }
        return [
          { type: "input", text: "/compact" },
          { type: "compacted", trigger: "manual" },
          { type: "turn_done", costUsd: 0.05 },
        ];
      },
    });
    const w = startTokenWatcher({
      runner,
      rootDir,
      compactor,
      restartBuddy: async (body) => { calls.push(["restart", body.usedTokens]); return { ok: true }; },
    });
    try {
      emit({ kind: "agent", agent: snapshot(155_000) });
      await tick(120);
      assert.deepEqual(
        calls.filter(([k]) => k === "restart"),
        [["restart", 255_000]],
        "genuine 255k arriving between compaction sample and settlement must trigger exactly one restart",
      );
      assert.ok(fetchCalls >= 3, "compactor + recheck performed fresh reads");
    } finally {
      w.stop();
    }
  });

  const runControlled = async ({
    fetchImpl,
    omitFetchAgent = false,
    emitDuringFreshRead = false,
    postSettleHigh = false,
    freshTokensAfterSettle = 255_000,
    restartImpl,
    concurrentEvalMode = false,
  }) => {
    const rootDir = mkTmp("r15-m1-ctrl-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const listeners = new Set();
    let releaseCompact;
    let releaseFirstFetch;
    let firstFetchStarted;
    let firstFetchHit = false;
    const firstFetchPromise = new Promise((r) => { firstFetchStarted = () => { firstFetchHit = true; r(); }; });
    let fetchCount = 0;
    let inPostSettle = false;
    const calls = [];
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r15-ctrl",
      provider: "claude",
      status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: 155_000 },
    };
    const emit = (tok, status = "idle") => {
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      buddy.status = status;
      for (const fn of listeners) fn({ kind: "agent", agent: { ...buddy, labels: { ...buddy.labels } } });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => [],
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    if (!omitFetchAgent) {
      runner.fetchAgent = async () => {
        if (!releaseCompact) return { agent: { ...buddy } }; // pre-compact authorization
        fetchCount += 1;
        const n = fetchCount;
        if (inPostSettle) {
          return { agent: { ...buddy, labels: { ...buddy.labels }, lastUsage: { contextWindowUsedTokens: freshTokensAfterSettle } } };
        }
        if (concurrentEvalMode && n === 1) {
          firstFetchStarted();
          await new Promise((r) => { releaseFirstFetch = r; });
          return { agent: { ...buddy, labels: { ...buddy.labels }, status: "idle", lastUsage: { contextWindowUsedTokens: 255_000 } } };
        }
        return fetchImpl({ n, buddy, emit, firstFetchStarted });
      };
    }
    const compactor = {
      run: async (_a, opts) => {
        calls.push(["manual", opts.cap]);
        if (opts.labels) buddy.labels = { ...buddy.labels, ...opts.labels };
        await new Promise((r) => { releaseCompact = r; });
        return { outcome: "ok", after: 80_000 };
      },
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      compactor,
      restartBuddy: async (body) => {
        calls.push(["restart", body.usedTokens]);
        if (restartImpl) return restartImpl(body, calls);
        return { ok: true };
      },
    });
    try {
      emit(155_000);
      await tick(20);
      emit(255_000);
      releaseCompact?.();
      if (concurrentEvalMode) {
        await Promise.race([firstFetchPromise, tick(50)]);
        emit(255_000);
        await tick(20);
        releaseFirstFetch?.();
      } else if (emitDuringFreshRead) {
        await tick(20);
        emit(255_000);
      }
      await tick(60);
      const afterSettle = calls.slice();
      if (postSettleHigh) {
        inPostSettle = true;
        emit(255_000);
        await tick(60);
      }
      return { afterSettle, final: calls, fetchCount, firstFetchHit };
    } finally {
      w.stop();
    }
  };

  await t.test("stale 255k with fresh read 80k: no restart", async () => {
    const c = await runControlled({
      fetchImpl: async ({ buddy }) => ({ agent: { ...buddy, labels: { ...buddy.labels }, lastUsage: { contextWindowUsedTokens: 80_000 } } }),
    });
    assert.deepEqual(c.afterSettle, [["manual", 150_000]]);
    assert.equal(c.fetchCount, 1);
  });

  await t.test("stale 255k with throwing fresh read (async and sync): no restart, post-settlement 255k still works", async () => {
    const cAsync = await runControlled({
      fetchImpl: async () => { throw new Error("runner down"); },
      postSettleHigh: true,
    });
    assert.deepEqual(cAsync.afterSettle, [["manual", 150_000]]);
    assert.deepEqual(cAsync.final, [["manual", 150_000], ["restart", 255_000]]);

    const cSync = await runControlled({
      fetchImpl: () => { throw new Error("sync boom"); },
    });
    assert.deepEqual(cSync.afterSettle, [["manual", 150_000]]);
  });

  await t.test("stale 255k when fetchAgent returns nothing (null / undefined / empty): no restart", async () => {
    for (const val of [null, undefined, {}, { agent: null }]) {
      const c = await runControlled({ fetchImpl: async () => val });
      assert.deepEqual(c.afterSettle, [["manual", 150_000]]);
      assert.equal(c.fetchCount, 1);
    }
  });

  await t.test("replay read 255k then restart-stage read 80k: no restart (r17 reads runner last)", async () => {
    const c = await runControlled({
      fetchImpl: async ({ n, buddy }) => ({
        agent: {
          ...buddy,
          labels: { ...buddy.labels },
          lastUsage: { contextWindowUsedTokens: n === 1 ? 255_000 : 80_000 },
        },
      }),
    });
    assert.deepEqual(c.afterSettle, [["manual", 150_000]], "r17: restart-stage read of 80k overrides replay read of 255k");
    assert.equal(c.fetchCount, 2);
  });

  await t.test("replay read 255k then restart-stage runner read throws: restarts once using 255k from the first read", async () => {
    const c = await runControlled({
      fetchImpl: async ({ n, buddy }) => {
        if (n === 1) return { agent: { ...buddy, labels: { ...buddy.labels }, lastUsage: { contextWindowUsedTokens: 255_000 } } };
        throw new Error("second fetch down");
      },
    });
    assert.deepEqual(c.afterSettle, [["manual", 150_000], ["restart", 255_000]]);
  });

  await t.test("runner without fetchAgent: skips compaction and restart", async () => {
    const c = await runControlled({ omitFetchAgent: true });
    assert.deepEqual(c.afterSettle, []);
    assert.equal(c.fetchCount, 0);
  });

  await t.test("another evaluation starts during the fresh read: one restart at most", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const c = await runControlled({
      concurrentEvalMode: true,
      restartImpl: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await tick(40);
        inFlight -= 1;
        return { ok: true };
      },
    });
    assert.equal(c.firstFetchHit, true, "recheck fresh read started before concurrent evaluation");
    assert.equal(c.afterSettle.filter(([k]) => k === "restart").length, 1, "at most one restart when another eval starts during fresh read");
    assert.equal(maxInFlight, 1, "no overlapping restart evaluation");
  });

  await t.test("fresh read returns closed or retired Buddy over cap: no restart", async () => {
    const cClosed = await runControlled({
      fetchImpl: async ({ buddy }) => ({ agent: { ...buddy, status: "closed", labels: { ...buddy.labels }, lastUsage: { contextWindowUsedTokens: 255_000 } } }),
    });
    assert.deepEqual(cClosed.afterSettle, [["manual", 150_000]]);
    const cRetired = await runControlled({
      fetchImpl: async ({ buddy }) => ({ agent: { ...buddy, labels: { ...buddy.labels, "vs.restarted-into": "rn-new" }, lastUsage: { contextWindowUsedTokens: 255_000 } } }),
    });
    assert.deepEqual(cRetired.afterSettle, [["manual", 150_000]]);
  });
});

test("r16: event only says look; runner read inside evaluation decides", async (t) => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  const makeHarness = ({ fetchImpl, initialTokens = 155_000 } = {}) => {
    const rootDir = mkTmp("r16-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const listeners = new Set();
    const calls = [];
    const compactDone = deferred();
    let fetchCount = 0;
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r16",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: initialTokens },
    };
    const emit = (tok, status = "idle") => {
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      buddy.status = status;
      for (const fn of listeners) fn({ kind: "agent", agent: { ...buddy, labels: { ...buddy.labels } } });
    };
    const remove = () => {
      for (const fn of listeners) fn({ kind: "remove", agentId: buddy.id });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => [],
      fetchAgent: async (id) => {
        if (!calls.length && initialTokens < 250_000) return { agent: { ...buddy } }; // pre-compact authorization
        fetchCount += 1;
        return fetchImpl({ n: fetchCount, id, buddy: { ...buddy, labels: { ...buddy.labels } } });
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const compactor = {
      run: async (_a, opts) => {
        calls.push(["manual", opts.cap]);
        if (opts.labels) buddy.labels = { ...buddy.labels, ...opts.labels };
        await compactDone.promise;
        return { outcome: "ok", after: 80_000 };
      },
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      compactor,
      restartBuddy: async (body) => { calls.push(["restart", body.usedTokens]); return { ok: true }; },
    });
    t.after(() => w.stop());
    const restarts = () => calls.filter(([k]) => k === "restart");
    return { w, emit, remove, releaseCompact: () => compactDone.resolve(), restarts, fetchCount: () => fetchCount };
  };

  await t.test("delayed 140k row replaces queued 255k; reads say 255k: exactly one restart, no further event", async () => {
    const h = makeHarness({
      fetchImpl: async ({ buddy }) => ({ agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 255_000 } } }),
    });
    h.emit(155_000);
    await tick(20);
    h.emit(255_000);
    h.emit(140_000);
    h.releaseCompact();
    await tick(60);
    assert.deepEqual(h.restarts(), [["restart", 255_000]]);
    assert.equal(h.fetchCount(), 2);
  });

  await t.test("delayed 255k upsert during read; read 1 says 80k and read 2 says 80k: no restart, reads stop at 2", async () => {
    const read1Started = deferred();
    const read1Release = deferred();
    const h = makeHarness({
      fetchImpl: async ({ n, buddy }) => {
        if (n === 1) {
          read1Started.resolve();
          await read1Release.promise;
        }
        return { agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 80_000 } } };
      },
    });
    h.emit(155_000);
    await tick(20);
    h.emit(255_000);
    h.releaseCompact();
    await read1Started.promise;
    h.emit(255_000);
    read1Release.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), []);
    assert.equal(h.fetchCount(), 2);
  });

  await t.test("delayed 255k upsert during normal fetch that returns 80k, next read also 80k: no restart, reads stop at 2", async () => {
    const read1Started = deferred();
    const read1Release = deferred();
    const h = makeHarness({
      initialTokens: 255_000,
      fetchImpl: async ({ n, buddy }) => {
        if (n === 1) {
          read1Started.resolve();
          await read1Release.promise;
        }
        return { agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 80_000 } } };
      },
    });
    h.emit(255_000);
    await read1Started.promise;
    h.emit(255_000);
    read1Release.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), []);
    assert.equal(h.fetchCount(), 2);
  });

  await t.test("255k upsert during read that said 80k, next read says 255k: exactly one restart", async () => {
    const read1Started = deferred();
    const read1Release = deferred();
    const h = makeHarness({
      fetchImpl: async ({ n, buddy }) => {
        if (n === 1) {
          read1Started.resolve();
          await read1Release.promise;
          return { agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 80_000 } } };
        }
        return { agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 255_000 } } };
      },
    });
    h.emit(155_000);
    await tick(20);
    h.emit(255_000);
    h.releaseCompact();
    await read1Started.promise;
    h.emit(255_000);
    read1Release.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), [["restart", 255_000]]);
    assert.equal(h.fetchCount(), 3);
  });

  await t.test("stop during the first read: no restart, no further reads", async () => {
    const read1Started = deferred();
    const read1Release = deferred();
    const h = makeHarness({
      fetchImpl: async ({ n, buddy }) => {
        if (n === 1) {
          read1Started.resolve();
          await read1Release.promise;
        }
        return { agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 255_000 } } };
      },
    });
    h.emit(155_000);
    await tick(20);
    h.emit(255_000);
    h.releaseCompact();
    await read1Started.promise;
    h.w.stop();
    read1Release.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), []);
    assert.equal(h.fetchCount(), 1);
  });

  await t.test("stop during the second read: no restart, no further reads", async () => {
    const read1Started = deferred();
    const read1Release = deferred();
    const read2Started = deferred();
    const read2Release = deferred();
    const h = makeHarness({
      fetchImpl: async ({ n, buddy }) => {
        if (n === 1) {
          read1Started.resolve();
          await read1Release.promise;
          return { agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 80_000 } } };
        }
        if (n === 2) {
          read2Started.resolve();
          await read2Release.promise;
        }
        return { agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 255_000 } } };
      },
    });
    h.emit(155_000);
    await tick(20);
    h.emit(255_000);
    h.releaseCompact();
    await read1Started.promise;
    h.emit(255_000);
    read1Release.resolve();
    await read2Started.promise;
    h.w.stop();
    read2Release.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), []);
    assert.equal(h.fetchCount(), 2);
  });

  await t.test("stop between compaction and replay: no restart, no reads", async () => {
    const h = makeHarness({
      fetchImpl: async ({ buddy }) => ({ agent: { ...buddy, lastUsage: { contextWindowUsedTokens: 255_000 } } }),
    });
    h.emit(155_000);
    await tick(20);
    h.emit(255_000);
    h.releaseCompact();
    h.w.stop();
    await tick(60);
    assert.deepEqual(h.restarts(), []);
    assert.equal(h.fetchCount(), 0);
  });

  await t.test("agent removed during a read: no restart", async () => {
    for (const [label, initialTokens, fetchBody] of [
      ["recheck read returns 255k", 155_000, (b) => ({ agent: { ...b, lastUsage: { contextWindowUsedTokens: 255_000 } } })],
      ["normal read returns empty", 255_000, () => ({})],
      ["normal read returns 255k", 255_000, (b) => ({ agent: { ...b, lastUsage: { contextWindowUsedTokens: 255_000 } } })],
    ]) {
      const readStarted = deferred();
      const readRelease = deferred();
      const h = makeHarness({
        initialTokens,
        fetchImpl: async ({ buddy }) => {
          readStarted.resolve();
          await readRelease.promise;
          return fetchBody(buddy);
        },
      });
      if (initialTokens < 250_000) {
        h.emit(initialTokens);
        await tick(20);
        h.emit(255_000);
        h.releaseCompact();
      } else {
        h.emit(initialTokens);
      }
      await readStarted.promise;
      h.remove();
      readRelease.resolve();
      await tick(60);
      assert.deepEqual(h.restarts(), [], label);
    }
  });
});

test("r17: restart stage reads runner last and re-checks wake eligibility", async (t) => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const awaitRef = async (promise, ms = 500) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out waiting for unref timer")), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const makeHarness = ({ initialTokens = 155_000, lane = "vibesquad", fetchImpl, listAgentsImpl, restartImpl, restartRetryMs = 20, isAsleepImpl } = {}) => {
    const rootDir = mkTmp("r17-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const listeners = new Set();
    const calls = [];
    const compactDone = deferred();
    const heldLanes = new Set();
    let currentTokens = initialTokens;
    let currentLane = lane;
    let fetchCount = 0;
    let listCount = 0;
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r17",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: "vibesquad", lane: currentLane, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: currentTokens },
    };
    const snap = (tok = currentTokens, ln = currentLane) => ({
      ...buddy,
      labels: { ...buddy.labels, lane: ln },
      lastUsage: { contextWindowUsedTokens: tok },
    });
    const emit = (tok = currentTokens, { status = "idle", ln = currentLane } = {}) => {
      currentTokens = tok;
      currentLane = ln;
      buddy.status = status;
      buddy.labels = { ...buddy.labels, lane: ln };
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      for (const fn of listeners) fn({ kind: "agent", agent: snap(tok, ln) });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => {
        listCount += 1;
        return listAgentsImpl ? listAgentsImpl({ n: listCount, snap }) : [];
      },
      fetchAgent: async (id) => {
        if (!calls.length && initialTokens < 250_000) return { agent: snap() }; // pre-compact authorization
        fetchCount += 1;
        return fetchImpl ? fetchImpl({ n: fetchCount, id, snap }) : { agent: snap() };
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const compactor = {
      run: async (_a, opts) => {
        calls.push(["manual", opts.cap]);
        if (opts.labels) buddy.labels = { ...buddy.labels, ...opts.labels };
        await compactDone.promise;
        return { outcome: "ok", after: 80_000 };
      },
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      compactor,
      restartRetryMs,
      isAsleep: isAsleepImpl ?? ((a) => heldLanes.has(a?.labels?.lane)),
      restartBuddy: async (body) => {
        calls.push(["restart", body.usedTokens]);
        return restartImpl ? restartImpl(body, calls) : { ok: true };
      },
    });
    t.after(() => w.stop());
    const restarts = () => calls.filter(([k]) => k === "restart");
    return { emit, heldLanes, releaseCompact: () => compactDone.resolve(), restarts, fetchCount: () => fetchCount, listCount: () => listCount };
  };

  await t.test("M1: first restart fails, retry subject read held, usage drops to 80k meanwhile -> no second restart", async () => {
    const fetchStarted = deferred();
    const fetchRelease = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      initialTokens: 255_000,
      fetchImpl: async ({ n, snap }) => {
        if (n === 2) {
          fetchStarted.resolve();
          await fetchRelease.promise;
        }
        return { agent: snap() };
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000);
    await awaitRef(fetchStarted.promise);
    h.emit(80_000);
    fetchRelease.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), [["restart", 255_000]], "retry must not restart once runner and event both report 80k");
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 0);
  });

  await t.test("M1 control: first restart fails, retry roster read held, still 255k after -> exactly one retry", async () => {
    const listStarted = deferred();
    const listRelease = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      initialTokens: 255_000,
      listAgentsImpl: async ({ n, snap }) => {
        if (n === 1) {
          listStarted.resolve();
          await listRelease.promise;
        }
        return [snap()];
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000);
    await awaitRef(listStarted.promise);
    listRelease.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), [["restart", 255_000], ["restart", 255_000]]);
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);
  });

  await t.test("M2: hold set while replay read is pending, read returns 255k idle -> no restart until hold clears", async () => {
    const read1Started = deferred();
    const read1Release = deferred();
    const h = makeHarness({
      initialTokens: 155_000,
      fetchImpl: async ({ n, snap }) => {
        if (n === 1) {
          read1Started.resolve();
          await read1Release.promise;
        }
        return { agent: snap(255_000) };
      },
    });
    h.emit(155_000);
    await tick(20);
    h.emit(255_000);
    h.releaseCompact();
    await read1Started.promise;
    h.heldLanes.add("vibesquad");
    read1Release.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), [], "lane hold set during replay read must block restart");

    h.heldLanes.delete("vibesquad");
    h.emit(255_000);
    await tick(60);
    assert.deepEqual(h.restarts(), [["restart", 255_000]], "after hold clears, a new over-cap event restarts once");
  });

  await t.test("M2: fresh snapshot in a held lane while event names the old lane -> no restart", async () => {
    const h = makeHarness({
      initialTokens: 155_000,
      lane: "old-lane",
      fetchImpl: async ({ snap }) => ({ agent: snap(255_000, "held-lane") }),
    });
    h.heldLanes.add("held-lane");
    h.emit(155_000, { ln: "old-lane" });
    await tick(20);
    h.emit(255_000, { ln: "old-lane" });
    h.releaseCompact();
    await tick(60);
    assert.deepEqual(h.restarts(), [], "fresh snapshot in a held lane must block restart");
  });

  await t.test("normal path: hold set while its read is pending -> no restart", async () => {
    const readStarted = deferred();
    const readRelease = deferred();
    const h = makeHarness({
      initialTokens: 255_000,
      fetchImpl: async ({ snap }) => {
        readStarted.resolve();
        await readRelease.promise;
        return { agent: snap(255_000) };
      },
    });
    h.emit(255_000);
    await readStarted.promise;
    h.heldLanes.add("vibesquad");
    readRelease.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), [], "lane hold set during normal read must block restart");
  });
});

test("r18: retry check uses the final snapshot and keeps unknown state eligible", async (t) => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const awaitRef = async (promise, ms = 500) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out waiting for unref timer")), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const makeHarness = ({ initialTokens = 255_000, lane = "vibesquad", fetchImpl, listAgentsImpl, restartImpl, restartRetryMs = 20 } = {}) => {
    const rootDir = mkTmp("r18-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const listeners = new Set();
    const calls = [];
    let currentTokens = initialTokens;
    let currentLane = lane;
    let fetchCount = 0;
    let listCount = 0;
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r18",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: "vibesquad", lane: currentLane, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: currentTokens },
    };
    const otherBuddy = (ln) => ({
      id: "rn-buddy-r18-other",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: "vibesquad", lane: ln, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: 10_000 },
    });
    const snap = (tok = currentTokens, ln = currentLane) => ({
      ...buddy,
      labels: { ...buddy.labels, lane: ln },
      lastUsage: { contextWindowUsedTokens: tok },
    });
    const emit = (tok = currentTokens, { status = "idle", ln = currentLane } = {}) => {
      currentTokens = tok;
      currentLane = ln;
      buddy.status = status;
      buddy.labels = { ...buddy.labels, lane: ln };
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      for (const fn of listeners) fn({ kind: "agent", agent: snap(tok, ln) });
    };
    const emitOther = (ln) => {
      for (const fn of listeners) fn({ kind: "agent", agent: otherBuddy(ln) });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => {
        listCount += 1;
        return listAgentsImpl ? listAgentsImpl({ n: listCount, snap, otherBuddy }) : [];
      },
      fetchAgent: async (id) => {
        fetchCount += 1;
        return fetchImpl ? fetchImpl({ n: fetchCount, id, snap }) : { agent: snap() };
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      restartRetryMs,
      isAsleep: () => false,
      restartBuddy: async (body) => {
        calls.push({ kind: "restart", usedTokens: body.usedTokens, lane: body.oldAgent?.labels?.lane });
        return restartImpl ? restartImpl(body, calls) : { ok: true };
      },
    });
    t.after(() => w.stop());
    const restarts = () => calls.filter((c) => c.kind === "restart");
    return { emit, emitOther, restarts, fetchCount: () => fetchCount, listCount: () => listCount };
  };

  await t.test("M1: final read fails at retry, runner recovers, new 255k event -> restarts once more", async () => {
    const retryRead = deferred();
    let listDown = false;
    let restartCalls = 0;
    const h = makeHarness({
      fetchImpl: async ({ snap }) => ({ agent: snap(255_000) }),
      listAgentsImpl: async ({ snap }) => {
        if (listDown) {
          retryRead.resolve();
          throw new Error("runner read unavailable");
        }
        return [snap(255_000)];
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) {
          listDown = true;
          throw new Error("transient spawn failure");
        }
        return { ok: true };
      },
    });
    h.emit(255_000);
    await awaitRef(retryRead.promise);
    await tick(60);
    assert.equal(h.restarts().length, 1, "must not dispatch while final read fails on retry");

    listDown = false;
    h.emit(255_000);
    await tick(60);
    assert.deepEqual(
      h.restarts().map((r) => [r.kind, r.usedTokens]),
      [["restart", 255_000], ["restart", 255_000]],
      "failed final read on retry must leave Buddy eligible for the next 255k event",
    );
    assert.equal(h.fetchCount(), 3);
    assert.equal(h.listCount(), 2);
  });

  await t.test("M2a: moved to new lane, another Buddy only in old lane -> retry dispatched with new lane in oldAgent", async () => {
    const retryDone = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      lane: "old-lane",
      fetchImpl: async ({ n, snap }) => ({ agent: snap(255_000, n >= 2 ? "new-lane" : "old-lane") }),
      listAgentsImpl: async ({ snap, otherBuddy }) => [snap(255_000, "new-lane"), otherBuddy("old-lane")],
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        retryDone.resolve();
        return { ok: true };
      },
    });
    h.emitOther("old-lane");
    h.emit(255_000, { ln: "old-lane" });
    await awaitRef(retryDone.promise).catch(() => {});
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [
        { kind: "restart", usedTokens: 255_000, lane: "old-lane" },
        { kind: "restart", usedTokens: 255_000, lane: "new-lane" },
      ],
      "retry must match other Buddy against final snapshot lane and pass new lane in oldAgent",
    );
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);
  });

  await t.test("M2b: moved to new lane, another Buddy only in new lane -> no retry dispatch", async () => {
    const listHit = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      lane: "old-lane",
      fetchImpl: async ({ n, snap }) => ({ agent: snap(255_000, n >= 2 ? "new-lane" : "old-lane") }),
      listAgentsImpl: async ({ snap, otherBuddy }) => {
        listHit.resolve();
        return [snap(255_000, "new-lane"), otherBuddy("new-lane")];
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emitOther("new-lane");
    h.emit(255_000, { ln: "old-lane" });
    await awaitRef(listHit.promise);
    await tick(60);
    assert.equal(h.restarts().length, 1, "must suppress retry when another Buddy exists in the final snapshot's new lane");
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);
  });

  await t.test("control: not moved, another Buddy in the same lane -> no retry dispatch", async () => {
    const listHit = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      lane: "vibesquad",
      fetchImpl: async ({ snap }) => ({ agent: snap(255_000, "vibesquad") }),
      listAgentsImpl: async ({ snap, otherBuddy }) => {
        listHit.resolve();
        return [snap(255_000, "vibesquad"), otherBuddy("vibesquad")];
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emitOther("vibesquad");
    h.emit(255_000, { ln: "vibesquad" });
    await awaitRef(listHit.promise);
    await tick(60);
    assert.equal(h.restarts().length, 1, "must suppress retry when another Buddy exists in the same lane");
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);
  });
});

test("r19: retry matches live map only and uses one final snapshot for scope, usage, and cap", async (t) => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const awaitRef = async (promise, ms = 500) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out waiting for unref timer")), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const makeHarness = ({
    initialTokens = 255_000,
    team = "alpha",
    lane = "lane-a",
    teamsJson,
    fetchImpl,
    listAgentsImpl,
    restartImpl,
    restartRetryMs = 20,
  } = {}) => {
    const rootDir = mkTmp("r19-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    if (teamsJson) writeFileSync(join(rootDir, "teams.json"), JSON.stringify(teamsJson));
    const listeners = new Set();
    const calls = [];
    let currentTokens = initialTokens;
    let currentTeam = team;
    let currentLane = lane;
    let fetchCount = 0;
    let listCount = 0;
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r19",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: currentTeam, lane: currentLane, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: currentTokens },
    };
    const otherBuddy = (ln, tm = currentTeam) => ({
      id: "rn-buddy-r19-other",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: tm, lane: ln, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: 10_000 },
    });
    const snap = (tok = currentTokens, ln = currentLane, tm = currentTeam) => ({
      ...buddy,
      labels: { ...buddy.labels, team: tm, lane: ln },
      lastUsage: { contextWindowUsedTokens: tok },
    });
    const emit = (tok = currentTokens, { status = "idle", ln = currentLane, tm = currentTeam } = {}) => {
      currentTokens = tok;
      currentTeam = tm;
      currentLane = ln;
      buddy.status = status;
      buddy.labels = { ...buddy.labels, team: tm, lane: ln };
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      for (const fn of listeners) fn({ kind: "agent", agent: snap(tok, ln, tm) });
    };
    const emitOther = (ln, tm = currentTeam) => {
      for (const fn of listeners) fn({ kind: "agent", agent: otherBuddy(ln, tm) });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => {
        listCount += 1;
        return listAgentsImpl ? listAgentsImpl({ n: listCount, snap, otherBuddy }) : [];
      },
      fetchAgent: async (id) => {
        fetchCount += 1;
        return fetchImpl ? fetchImpl({ n: fetchCount, id, snap }) : { agent: snap() };
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      restartRetryMs,
      isAsleep: () => false,
      restartBuddy: async (body) => {
        calls.push({
          kind: "restart",
          usedTokens: body.usedTokens,
          team: body.oldAgent?.labels?.team,
          lane: body.oldAgent?.labels?.lane,
        });
        return restartImpl ? restartImpl(body, calls) : { ok: true };
      },
    });
    t.after(() => w.stop());
    const restarts = () => calls.filter((c) => c.kind === "restart");
    return { emit, emitOther, restarts, fetchCount: () => fetchCount, listCount: () => listCount };
  };

  const alphaBetaTeams = {
    teams: [
      { id: "alpha", name: "Alpha", brainstormRestartTokens: 250_000, lanes: [{ id: "lane-a", name: "Lane A" }] },
      { id: "beta", name: "Beta", brainstormRestartTokens: 300_000, lanes: [{ id: "lane-b", name: "Lane B" }] },
    ],
  };

  await t.test("M1: retry, peer leaves scope before roster read answers -> one more restart", async () => {
    const listStarted = deferred();
    const listRelease = deferred();
    let peerLane = "lane-a";
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      teamsJson: alphaBetaTeams,
      listAgentsImpl: async ({ n, snap, otherBuddy }) => {
        if (n === 1) {
          listStarted.resolve();
          await listRelease.promise;
        }
        return [snap(255_000, "lane-a", "alpha"), otherBuddy(peerLane, "alpha")];
      },
      fetchImpl: async ({ snap }) => ({ agent: snap(255_000, "lane-a", "alpha") }),
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emitOther("lane-a", "alpha");
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(listStarted.promise);
    peerLane = "lane-b";
    h.emitOther("lane-b", "alpha");
    listRelease.resolve();
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
      ],
      "peer leaving scope before roster read answers must allow the retry restart",
    );
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);
  });

  await t.test("M1: retry, peer arrives in scope before roster read answers -> no second restart", async () => {
    const listStarted = deferred();
    const listRelease = deferred();
    let peerLane = "lane-b";
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      teamsJson: alphaBetaTeams,
      listAgentsImpl: async ({ n, snap, otherBuddy }) => {
        if (n === 1) {
          listStarted.resolve();
          await listRelease.promise;
        }
        return [snap(255_000, "lane-a", "alpha"), otherBuddy(peerLane, "alpha")];
      },
      fetchImpl: async ({ snap }) => ({ agent: snap(255_000, "lane-a", "alpha") }),
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emitOther("lane-b", "alpha");
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(listStarted.promise);
    peerLane = "lane-a";
    h.emitOther("lane-a", "alpha");
    listRelease.resolve();
    await tick(60);
    assert.equal(h.restarts().length, 1, "peer arriving in scope before roster read answers must suppress the retry restart");
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);
  });

  await t.test("M2: Alpha 250k / Beta 300k, 255k moved to Beta by final read -> no restart until 305k with Beta labels", async () => {
    let snapTokens = 255_000;
    const h = makeHarness({
      initialTokens: 255_000,
      team: "alpha",
      lane: "lane-a",
      teamsJson: alphaBetaTeams,
      fetchImpl: async ({ snap }) => ({ agent: snap(snapTokens, "lane-b", "beta") }),
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await tick(60);
    assert.deepEqual(h.restarts(), [], "255k moved to Beta (300k cap) must not restart");

    snapTokens = 305_000;
    h.emit(305_000, { tm: "beta", ln: "lane-b" });
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [{ kind: "restart", usedTokens: 305_000, team: "beta", lane: "lane-b" }],
      "later 305k event in Beta must restart once with Beta labels",
    );
  });

  await t.test("M2: Alpha 250k / Beta 300k, 255k moved to Beta with 305k at final read -> restarts once with Beta labels", async () => {
    const h = makeHarness({
      initialTokens: 255_000,
      team: "alpha",
      lane: "lane-a",
      teamsJson: alphaBetaTeams,
      fetchImpl: async ({ snap }) => ({ agent: snap(305_000, "lane-b", "beta") }),
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [{ kind: "restart", usedTokens: 305_000, team: "beta", lane: "lane-b" }],
      "305k moved to Beta at final read must restart once with 305k and Beta labels",
    );
  });

  await t.test("M1 regression: failed roster read on retry leaves Buddy eligible for next 255k event", async () => {
    const retryRead = deferred();
    let listDown = false;
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      teamsJson: alphaBetaTeams,
      fetchImpl: async ({ snap }) => ({ agent: snap(255_000, "lane-a", "alpha") }),
      listAgentsImpl: async ({ snap }) => {
        if (listDown) {
          retryRead.resolve();
          throw new Error("runner read unavailable");
        }
        return [snap(255_000, "lane-a", "alpha")];
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) {
          listDown = true;
          throw new Error("transient spawn failure");
        }
        return { ok: true };
      },
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(retryRead.promise);
    await tick(60);
    assert.equal(h.restarts().length, 1, "must not dispatch while roster read fails on retry");

    listDown = false;
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
      ],
      "failed roster read on retry must leave Buddy eligible for the next 255k event",
    );
    assert.equal(h.fetchCount(), 3);
    assert.equal(h.listCount(), 2);
  });
});

test("r20: retry reads the roster once and keeps peer-blocked Buddies eligible", async (t) => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const awaitRef = async (promise, ms = 500) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out waiting for unref timer")), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const alphaBetaTeams = {
    teams: [
      { id: "alpha", name: "Alpha", brainstormRestartTokens: 250_000, lanes: [{ id: "lane-a", name: "Lane A" }] },
      { id: "beta", name: "Beta", brainstormRestartTokens: 300_000, lanes: [{ id: "lane-b", name: "Lane B" }] },
    ],
  };

  const makeHarness = ({
    initialTokens = 255_000,
    team = "alpha",
    lane = "lane-a",
    teamsJson = alphaBetaTeams,
    fetchImpl,
    listAgentsImpl,
    restartImpl,
    restartRetryMs = 20,
  } = {}) => {
    const rootDir = mkTmp("r20-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    if (teamsJson) writeFileSync(join(rootDir, "teams.json"), JSON.stringify(teamsJson));
    const listeners = new Set();
    const calls = [];
    let currentTokens = initialTokens;
    let currentTeam = team;
    let currentLane = lane;
    let fetchCount = 0;
    let listCount = 0;
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r20",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: currentTeam, lane: currentLane, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: currentTokens },
    };
    const otherBuddy = (ln, tm = currentTeam) => ({
      id: "rn-buddy-r20-other",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: tm, lane: ln, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: 10_000 },
    });
    const snap = (tok = currentTokens, ln = currentLane, tm = currentTeam) => ({
      ...buddy,
      labels: { ...buddy.labels, team: tm, lane: ln },
      lastUsage: { contextWindowUsedTokens: tok },
    });
    const emit = (tok = currentTokens, { status = "idle", ln = currentLane, tm = currentTeam } = {}) => {
      currentTokens = tok;
      currentTeam = tm;
      currentLane = ln;
      buddy.status = status;
      buddy.labels = { ...buddy.labels, team: tm, lane: ln };
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      for (const fn of listeners) fn({ kind: "agent", agent: snap(tok, ln, tm) });
    };
    const emitOther = (ln, tm = currentTeam) => {
      for (const fn of listeners) fn({ kind: "agent", agent: otherBuddy(ln, tm) });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => {
        listCount += 1;
        return listAgentsImpl ? listAgentsImpl({ n: listCount, snap, otherBuddy }) : [snap()];
      },
      fetchAgent: async (id) => {
        fetchCount += 1;
        return fetchImpl ? fetchImpl({ n: fetchCount, id, snap }) : { agent: snap() };
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      restartRetryMs,
      isAsleep: () => false,
      restartBuddy: async (body) => {
        calls.push({
          kind: "restart",
          usedTokens: body.usedTokens,
          team: body.oldAgent?.labels?.team,
          lane: body.oldAgent?.labels?.lane,
        });
        return restartImpl ? restartImpl(body, calls) : { ok: true };
      },
    });
    t.after(() => w.stop());
    const restarts = () => calls.filter((c) => c.kind === "restart");
    return { emit, emitOther, restarts, fetchCount: () => fetchCount, listCount: () => listCount };
  };

  for (const [before, after, expected] of [
    ["vibesquad", "explore", 2],
    ["explore", "vibesquad", 1],
  ]) {
    await t.test(`stream gap: peer ${before} -> ${after} while disconnected -> ${expected} dispatch(es)`, async () => {
      const home = mkTmp("r20-stream-gap-");
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const start = Date.now();
      const record = (id, lane, contextTokens, seq) => ({
        wakeVersion: 1, wakeOrigins: [], id,
        provider: "codex",
        cwd: home,
        status: "idle",
        createdAt: start,
        updatedAt: start + seq,
        lastSeq: seq,
        meta: { labels: { team: "vibesquad", lane, topic: "fixture", role: "brainstorm", "vs.token-warned": "1" } },
        usage: { contextTokens, contextMax: 400000 },
      });
      const subject = record("rn-fixture-subject", "vibesquad", 255000, 1);
      let peer = record("rn-fixture-peer", before, 30000, 1);
      let seq = 1;
      writeDiscovery(home, { port: 23456, token: "fixture" });
      const reconnected = deferred();
      let sawDisconnect = false;
      let subjectReads = 0;
      let retryRosters = 0;
      let restarts = 0;
      let sseAllowed = true;
      let sse;
      const client = new RunnerClient({
        home,
        fetchImpl: async (url) => {
          const pathname = new URL(url).pathname;
          if (pathname === "/events") {
            if (!sseAllowed) return new Response(null, { status: 503 });
            return new Response(new ReadableStream({ start(controller) { sse = controller; } }));
          }
          if (pathname === "/write-seq") return Response.json({ boot: "fixture", seq });
          if (pathname.endsWith("/timeline")) return Response.json({ events: [] });
          if (pathname === "/agents") {
            if (!sseAllowed) {
              retryRosters += 1;
              nextImmediate().then(() => { sseAllowed = true; });
            }
            return Response.json({ writeSeq: { boot: "fixture", seq }, agents: [peer, subject] });
          }
          if (pathname === "/agents/" + subject.id) {
            subjectReads += 1;
            return Response.json(subject);
          }
          throw new Error("Unexpected fixture request " + pathname);
        },
      });
      const runner = new RunnerBackend({ client, rootDir: home, hooks: false });
      runner.enableCatchUp();
      const unsubscribe = runner.subscribeEvents((event) => {
        if (event.kind === "disconnected" && !sawDisconnect) {
          sawDisconnect = true;
          seq += 1;
          peer = record(peer.id, after, 30000, seq);
        }
        if (event.kind === "connected" && sawDisconnect && sseAllowed) reconnected.resolve();
      });
      const watcher = startTokenWatcher({
        runner,
        rootDir: home,
        baseHome: home,
        isAsleep: () => false,
        getBuddyThresholds: () => ({ compactTokens: 150000, restartTokens: 250000, warnTokens: 80000 }),
        compactor: { run: async () => ({ outcome: "skipped", reason: "unsupported" }) },
        async restartBuddy() {
          restarts += 1;
          if (restarts === 1) {
            sseAllowed = false;
            sse.close();
            throw new Error("first restart failed before spawn");
          }
          return { ok: true };
        },
      });
      t.after(() => { watcher.stop(); unsubscribe(); });
      try {
        await awaitRef(reconnected.promise, 9000);
        await runner.live.chain;
        await nextImmediate();
        assert.equal(restarts, expected);
        assert.equal(subjectReads, after === "vibesquad" ? 3 : 2);
        assert.equal(retryRosters, 1);
      } finally {
        watcher.stop();
        unsubscribe();
      }
    });
  }

  await t.test("peer present at retry, then gone -> next 255k event restarts once", async () => {
    const retryRead = deferred();
    let peerPresent = true;
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      listAgentsImpl: async ({ n, snap, otherBuddy }) => {
        if (n === 1) retryRead.resolve();
        return peerPresent
          ? [snap(255_000, "lane-a", "alpha"), otherBuddy("lane-a", "alpha")]
          : [snap(255_000, "lane-a", "alpha")];
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(retryRead.promise);
    await tick(60);
    assert.equal(h.restarts().length, 1, "peer in retry roster must suppress retry now");
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);

    peerPresent = false;
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
      ],
      "peer leaving after retry must allow the next 255k event to restart once",
    );
    assert.equal(h.fetchCount(), 3);
    assert.equal(h.listCount(), 2);
  });

  await t.test("cap on retry: Alpha 250k / Beta 300k, direct read shows 255k moved to Beta -> no retry until 305k with Beta labels", async () => {
    const retryRead = deferred();
    let subjectTokens = 255_000;
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      fetchImpl: async ({ n, snap }) => {
        if (n === 1) return { agent: snap(255_000, "lane-a", "alpha") };
        if (n === 2) retryRead.resolve();
        return { agent: snap(subjectTokens, "lane-b", "beta") };
      },
      listAgentsImpl: async ({ snap }) => [snap(subjectTokens, "lane-b", "beta")],
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(retryRead.promise);
    await tick(60);
    assert.equal(h.restarts().length, 1, "255k moved to Beta (300k cap) at retry must not restart");
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 0);

    subjectTokens = 305_000;
    h.emit(305_000, { tm: "beta", ln: "lane-b" });
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
        { kind: "restart", usedTokens: 305_000, team: "beta", lane: "lane-b" },
      ],
      "later 305k event in Beta must retry once with Beta labels",
    );
    assert.equal(h.fetchCount(), 3);
    assert.equal(h.listCount(), 1);
  });

  await t.test("cap on retry: Alpha 250k / Beta 300k, direct read shows 305k moved to Beta -> retries once with Beta labels", async () => {
    const retryRead = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      fetchImpl: async ({ n, snap }) => {
        if (n === 1) return { agent: snap(255_000, "lane-a", "alpha") };
        if (n === 2) retryRead.resolve();
        return { agent: snap(305_000, "lane-b", "beta") };
      },
      listAgentsImpl: async ({ snap }) => [snap(305_000, "lane-b", "beta")],
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(retryRead.promise);
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
        { kind: "restart", usedTokens: 305_000, team: "beta", lane: "lane-b" },
      ],
      "305k moved to Beta in retry read must retry once with 305k and Beta labels",
    );
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 1);
  });

  await t.test("shrink to 80k on retry direct read -> no second restart", async () => {
    const fetchStarted = deferred();
    const fetchRelease = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      fetchImpl: async ({ n, snap }) => {
        if (n === 2) {
          fetchStarted.resolve();
          await fetchRelease.promise;
          return { agent: snap(80_000, "lane-a", "alpha") };
        }
        return { agent: snap(255_000, "lane-a", "alpha") };
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(fetchStarted.promise);
    h.emit(80_000, { tm: "alpha", ln: "lane-a" });
    fetchRelease.resolve();
    await tick(60);
    assert.deepEqual(h.restarts(), [{ kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" }]);
    assert.equal(h.fetchCount(), 2);
    assert.equal(h.listCount(), 0);
  });

  for (const [label, badKind] of [
    ["rejected roster read", "reject-roster"],
    ["non-list roster result", "bad-roster"],
    ["unreadable subject read", "null-subject"],
  ]) {
    await t.test(`retry ${label} -> no restart now, stays eligible for next 255k event`, async () => {
      const retryRead = deferred();
      let broken = true;
      let restartCalls = 0;
      const h = makeHarness({
        team: "alpha",
        lane: "lane-a",
        fetchImpl: async ({ n, snap }) => {
          if (broken && badKind === "null-subject" && n >= 2) {
            retryRead.resolve();
            return { agent: null };
          }
          return { agent: snap(255_000, "lane-a", "alpha") };
        },
        listAgentsImpl: async (ctx) => {
          if (broken && badKind !== "null-subject") {
            retryRead.resolve();
            if (badKind === "reject-roster") throw new Error("runner roster unavailable");
            return { agents: [] };
          }
          return [ctx.snap(255_000, "lane-a", "alpha")];
        },
        restartImpl: async () => {
          restartCalls += 1;
          if (restartCalls === 1) throw new Error("transient spawn failure");
          return { ok: true };
        },
      });
      h.emit(255_000, { tm: "alpha", ln: "lane-a" });
      await awaitRef(retryRead.promise);
      await tick(60);
      assert.equal(h.restarts().length, 1);

      broken = false;
      h.emit(255_000, { tm: "alpha", ln: "lane-a" });
      await tick(60);
      assert.deepEqual(
        h.restarts(),
        [
          { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
          { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
        ],
      );
      assert.equal(h.fetchCount(), 3);
      assert.equal(h.listCount(), badKind === "null-subject" ? 1 : 2);
    });
  }

  for (const [before, after, expected] of [
    ["lane-a", "lane-b", 2],
    ["lane-b", "lane-a", 1],
  ]) {
    await t.test(`peer move delivered before roster answers (${before} -> ${after}) -> ${expected} dispatch(es)`, async () => {
      const listStarted = deferred();
      const listRelease = deferred();
      let peerLane = before;
      let restartCalls = 0;
      const h = makeHarness({
        team: "alpha",
        lane: "lane-a",
        listAgentsImpl: async ({ n, snap, otherBuddy }) => {
          if (n === 1) {
            listStarted.resolve();
            await listRelease.promise;
          }
          return [snap(255_000, "lane-a", "alpha"), otherBuddy(peerLane, "alpha")];
        },
        restartImpl: async () => {
          restartCalls += 1;
          if (restartCalls === 1) throw new Error("transient spawn failure");
          return { ok: true };
        },
      });
      h.emitOther(before, "alpha");
      h.emit(255_000, { tm: "alpha", ln: "lane-a" });
      await awaitRef(listStarted.promise);
      peerLane = after;
      h.emitOther(after, "alpha");
      listRelease.resolve();
      await tick(60);
      assert.equal(h.restarts().length, expected);
      assert.equal(h.fetchCount(), 2);
      assert.equal(h.listCount(), 1);
    });
  }
});

test("r21: retry roster read bypasses warm cache for internal status and usage changes", async (t) => {
  for (const mode of ["wake", "idle", "usage-drop"]) {
    await t.test(`stream gap with warm cache (${mode})`, async () => {
      const home = mkTmp(`r21-cached-${mode}-`);
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const token = "test-token";
      let emit;
      const native = new Runner({
        dir: join(home, "agents"),
        parkGraceMs: 60_000,
        adapters: {
          fake: {
            canPark: true,
            start(args) {
              emit = args.emit;
              return { pid: 424242, send() { emit("status", { status: "running" }); }, cancel() {}, kill() {} };
            },
          },
        },
      });
      const id = native.create({
        provider: "fake",
        cwd: home,
        prompt: "fixture",
        meta: {
          labels: {
            team: "vibesquad",
            lane: "vibesquad",
            role: "brainstorm",
            "vs.token-warned": "1",
          },
        },
      });
      emit("session", { sessionId: "fixture-session" });
      emit("usage", { contextTokens: 255_000, contextMax: 400_000 });
      emit("turn_done", {});
      emit("status", { status: "idle" });
      assert.equal(native.status(id).usage.contextTokens, 255_000);
      const server = createServer(native, { token });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = server.address().port;
      writeDiscovery(home, { port, token });
      const firstFailure = Promise.withResolvers();
      let primed = false;
      let sseAllowed = true;
      let sse;
      const trace = [];
      const dispatches = [];
      const client = new RunnerClient({
        home,
        fetchImpl: async (url, options) => {
          const pathname = new URL(url).pathname;
          if (pathname === "/events") {
            if (!sseAllowed) return new Response(null, { status: 503 });
            return new Response(new ReadableStream({ start(controller) { sse = controller; } }));
          }
          const response = await fetch(url, options);
          if (primed) {
            const json = await response.clone().json();
            if (pathname === "/agents") trace.push(["roster", json.agents.map((a) => ({ status: a.status, tokens: a.usage?.contextTokens })), json.writeSeq]);
            if (pathname === "/agents/" + id) trace.push(["subject", json.status]);
            if (pathname === "/write-seq") trace.push(["write-seq", json]);
          }
          return response;
        },
      });
      const backend = new RunnerBackend({ client, rootDir: home, hooks: false });
      backend.enableCatchUp();
      const watcher = startTokenWatcher({
        runner: backend,
        rootDir: home,
        baseHome: home,
        isAsleep: () => false,
        getBuddyThresholds: () => ({ compactTokens: 150_000, restartTokens: 250_000, warnTokens: 80_000 }),
        compactor: { run: async () => ({ outcome: "skipped", reason: "unsupported" }) },
        async restartBuddy({ oldAgent, usedTokens }) {
          dispatches.push({ supplied: oldAgent.status, usedTokens, runner: native.status(id).status });
          if (dispatches.length === 1) {
            sseAllowed = false;
            sse.close();
            firstFailure.resolve();
            throw new Error("first restart failed before spawn");
          }
          return { ok: true };
        },
      });
      try {
        const start = await Promise.race([
          firstFailure.promise.then(() => Date.now()),
          delay(2500, null, { ref: false }).then(() => { throw new Error("first dispatch never fired"); }),
        ]);
        await delay(Math.max(0, 4200 + start - Date.now()));
        const stamp = await client.runnerWriteSeq();
        const warm = (await backend.listAgents()).find((a) => a.id === id);
        assert.equal(warm.status, "idle");
        assert.equal(warm.lastUsage.contextWindowUsedTokens, 255_000);
        primed = true;
        if (mode === "wake") {
          const entry = native.live.get(id);
          entry.heldWork = [{ pid: 424243, name: "fixture job", cmd: "fixture job" }];
          native._wakeAfterBackground(id, entry);
          assert.equal(native.status(id).status, "running");
          assert.equal(native.timeline(id).filter((event) => event.type === "input").at(-1).origin, "bg-wake");
          assert.deepEqual(await client.runnerWriteSeq(), stamp);
        } else if (mode === "usage-drop") {
          emit("usage", { contextTokens: 80_000, contextMax: 400_000 });
          assert.equal(native.status(id).usage.contextTokens, 80_000);
          assert.deepEqual(await client.runnerWriteSeq(), stamp);
        }
        await delay(Math.max(0, 5400 + start - Date.now()));
        assert.equal(dispatches.length, mode === "idle" ? 2 : 1, `unexpected dispatches for ${mode}: ${JSON.stringify({ dispatches, trace })}`);
        assert.equal(trace.filter(([kind]) => kind === "subject").length, 1, `retry must read the subject directly despite warm cache: ${JSON.stringify(trace)}`);
        if (mode === "wake") assert.deepEqual(trace.find(([kind]) => kind === "subject"), ["subject", "running"]);
        if (mode === "idle") {
          assert.equal(dispatches[1].supplied, "idle");
          assert.equal(dispatches[1].runner, "idle");
        }
      } finally {
        watcher.stop();
        native.shutdown();
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
    });
  }
});

test("r22: retry restores direct subject read before peer-only roster read", async (t) => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const awaitRef = async (promise, ms = 2000) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out waiting for promise")), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const makeRealFixture = async ({ restartRetryMs = 40, wrapServer } = {}) => {
    const home = mkTmp("r22-real-");
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const token = "test-token";
    let emit;
    const native = new Runner({
      dir: join(home, "agents"),
      parkGraceMs: 60_000,
      adapters: {
        fake: {
          canPark: true,
          start(args) {
            const agentEmit = args.emit;
            if (!emit) emit = agentEmit;
            return { pid: 424242, send() { agentEmit("status", { status: "running" }); }, cancel() {}, kill() {} };
          },
        },
      },
    });
    const id = native.create({
      provider: "fake",
      cwd: home,
      prompt: "fixture",
      meta: { labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm", "vs.token-warned": "1" } },
    });
    emit("session", { sessionId: "fixture-session" });
    emit("usage", { contextTokens: 255_000, contextMax: 400_000 });
    emit("turn_done", {});
    emit("status", { status: "idle" });
    const server = createServer(native, { token });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    writeDiscovery(home, { port: server.address().port, token });
    if (wrapServer) wrapServer({ server, native, id, home });
    t.after(() => {
      native.shutdown();
      server.closeAllConnections();
      server.close();
    });
    return { home, native, id, server, token };
  };

  await t.test("shared-scan: subject wakes before retry reads while earlier scan answers idle -> no second dispatch", async () => {
    const subjectSampled = deferred();
    const retryReturned = deferred();
    const firstFailure = deferred();
    const trace = [];
    const dispatches = [];
    let disconnected = false;
    let overlap = false;
    let sse;
    let scan = null;
    const { home, native, id, server } = await makeRealFixture({
      restartRetryMs: 40,
      wrapServer: ({ server: srv, native: n, id: agentId, home: fixtureHome }) => {
        // Ensure a second agent exists so statusAllAsync yields after sampling the subject.
        n.create({ provider: "fake", cwd: fixtureHome, prompt: "other", meta: { labels: { team: "other", lane: "other", role: "worker" } } });
        const origStatus = n.status.bind(n);
        n.status = (aId, options) => {
          const result = origStatus(aId, options);
          if (scan && aId === agentId && options?.scan) {
            trace.push(["scan sampled subject", result.status]);
            subjectSampled.resolve();
          }
          return result;
        };
        const origStatusAllAsync = n.statusAllAsync.bind(n);
        n.statusAllAsync = (_sliceMs, options) => {
          const inFlight = n._scanLive;
          const result = origStatusAllAsync(0, options);
          if (overlap) trace.push(["runner scan", inFlight === result ? "joined" : "started"]);
          return result;
        };
        const other = new RunnerClient({ home: fixtureHome });
        const handle = srv.listeners("request")[0];
        srv.removeListener("request", handle);
        srv.on("request", async (req, res) => {
          if (req.headers["x-fixture-retry"] !== "yes") return handle(req, res);
          scan = other.request("GET", "/agents?full=1&archived=0");
          await awaitRef(subjectSampled.promise);
          assert.ok(n._scanLive, "runner scan should still be in flight after yielding");
          const entry = n.live.get(agentId);
          entry.heldWork = [{ pid: 424243, name: "fixture job", cmd: "fixture job" }];
          n._wakeAfterBackground(agentId, entry);
          assert.equal(origStatus(agentId).status, "running");
          trace.push(["native background wake", "running"]);
          return handle(req, res);
        });
      },
    });
    const client = new RunnerClient({
      home,
      fetchImpl: async (url, options) => {
        const pathname = new URL(url).pathname;
        if (pathname === "/events") {
          if (disconnected) return new Response(null, { status: 503 });
          return new Response(new ReadableStream({ start(controller) { sse = controller; } }));
        }
        const isRetryRead = disconnected && !overlap && (pathname === "/agents" || pathname === "/agents/" + id);
        if (isRetryRead) overlap = true;
        const headers = isRetryRead ? { ...options.headers, "x-fixture-retry": "yes" } : options.headers;
        const response = await fetch(url, { ...options, headers });
        if (isRetryRead) {
          const body = await response.clone().json();
          const row = pathname === "/agents" ? body.agents.find((r) => r.id === id) : body;
          trace.push(["retry HTTP response", pathname === "/agents" ? "roster" : "individual", row.status]);
          retryReturned.resolve();
        }
        return response;
      },
    });
    const backend = new RunnerBackend({ client, rootDir: home, hooks: false });
    backend.enableCatchUp();
    const watcher = startTokenWatcher({
      runner: backend,
      rootDir: home,
      baseHome: home,
      restartRetryMs: 40,
      isAsleep: () => false,
      getBuddyThresholds: () => ({ compactTokens: 150_000, restartTokens: 250_000, warnTokens: 80_000 }),
      compactor: { run: async () => ({ outcome: "skipped", reason: "unsupported" }) },
      async restartBuddy({ oldAgent }) {
        dispatches.push({ supplied: oldAgent.status, runner: native.status(id).status });
        if (dispatches.length === 1) {
          disconnected = true;
          sse.close();
          firstFailure.resolve();
          throw new Error("first restart failed before spawn");
        }
        return { ok: true };
      },
    });
    t.after(() => watcher.stop());
    await awaitRef(firstFailure.promise);
    await awaitRef(retryReturned.promise);
    const earlier = await scan;
    await tick(80);
    assert.equal(earlier.agents.find((row) => row.id === id).status, "idle");
    assert.deepEqual(dispatches, [{ supplied: "idle", runner: "idle" }], JSON.stringify({ dispatches, trace }));
    assert.ok(
      trace.some(([kind, target, status]) => kind === "retry HTTP response" && target === "individual" && status === "running"),
      JSON.stringify(trace),
    );
  });

  await t.test("warm 2s roster cache with idle subject row, subject running on direct read -> no second dispatch", async () => {
    const firstFailure = deferred();
    let sseAllowed = true;
    let sse;
    const dispatches = [];
    const { home, native, id } = await makeRealFixture();
    const client = new RunnerClient({
      home,
      fetchImpl: async (url, options) => {
        const pathname = new URL(url).pathname;
        if (pathname === "/events") {
          if (!sseAllowed) return new Response(null, { status: 503 });
          return new Response(new ReadableStream({ start(controller) { sse = controller; } }));
        }
        return fetch(url, options);
      },
    });
    const backend = new RunnerBackend({ client, rootDir: home, hooks: false });
    backend.enableCatchUp();
    const watcher = startTokenWatcher({
      runner: backend,
      rootDir: home,
      baseHome: home,
      restartRetryMs: 400,
      isAsleep: () => false,
      getBuddyThresholds: () => ({ compactTokens: 150_000, restartTokens: 250_000, warnTokens: 80_000 }),
      compactor: { run: async () => ({ outcome: "skipped", reason: "unsupported" }) },
      async restartBuddy({ oldAgent }) {
        dispatches.push({ supplied: oldAgent.status, runner: native.status(id).status });
        if (dispatches.length === 1) {
          sseAllowed = false;
          sse.close();
          firstFailure.resolve();
          throw new Error("first restart failed before spawn");
        }
        return { ok: true };
      },
    });
    t.after(() => watcher.stop());
    await awaitRef(firstFailure.promise);
    // Warm the 2s roster cache while the subject is still idle.
    const warm = (await backend.listAgents()).find((a) => a.id === id);
    assert.equal(warm.status, "idle");
    const entry = native.live.get(id);
    entry.heldWork = [{ pid: 424243, name: "fixture job", cmd: "fixture job" }];
    native._wakeAfterBackground(id, entry);
    assert.equal(native.status(id).status, "running");
    await tick(550);
    assert.deepEqual(dispatches, [{ supplied: "idle", runner: "idle" }]);
  });

  const alphaBetaTeams = {
    teams: [
      { id: "alpha", name: "Alpha", brainstormRestartTokens: 250_000, lanes: [{ id: "lane-a", name: "Lane A" }] },
      { id: "beta", name: "Beta", brainstormRestartTokens: 300_000, lanes: [{ id: "lane-b", name: "Lane B" }] },
    ],
  };

  const makeHarness = ({
    initialTokens = 255_000,
    team = "alpha",
    lane = "lane-a",
    fetchImpl,
    listAgentsImpl,
    restartImpl,
    restartRetryMs = 20,
  } = {}) => {
    const rootDir = mkTmp("r22-root-");
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    writeFileSync(join(rootDir, "teams.json"), JSON.stringify(alphaBetaTeams));
    const listeners = new Set();
    const calls = [];
    let currentTokens = initialTokens;
    let currentTeam = team;
    let currentLane = lane;
    let fetchCount = 0;
    let listCount = 0;
    const buddy = {
      wakeVersion: 1, wakeOrigins: [], id: "rn-buddy-r22",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: currentTeam, lane: currentLane, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: currentTokens },
    };
    const otherBuddy = (ln, tm = currentTeam) => ({
      id: "rn-buddy-r22-other",
      provider: "claude",
      status: "idle",
      queued: false,
      labels: { team: tm, lane: ln, role: "brainstorm" },
      lastUsage: { contextWindowUsedTokens: 10_000 },
    });
    const snap = (tok = currentTokens, ln = currentLane, tm = currentTeam, status = "idle") => ({
      ...buddy,
      status,
      labels: { ...buddy.labels, team: tm, lane: ln },
      lastUsage: { contextWindowUsedTokens: tok },
    });
    const emit = (tok = currentTokens, { status = "idle", ln = currentLane, tm = currentTeam } = {}) => {
      currentTokens = tok;
      currentTeam = tm;
      currentLane = ln;
      buddy.status = status;
      buddy.labels = { ...buddy.labels, team: tm, lane: ln };
      buddy.lastUsage = { contextWindowUsedTokens: tok };
      for (const fn of listeners) fn({ kind: "agent", agent: snap(tok, ln, tm, status) });
    };
    const emitTurnEnded = (tok = currentTokens, { ln = currentLane, tm = currentTeam } = {}) => {
      buddy.status = "idle";
      for (const fn of listeners) fn({ kind: "turn_ended", agentId: buddy.id, agent: snap(tok, ln, tm, "idle") });
    };
    const emitOther = (ln, tm = currentTeam) => {
      for (const fn of listeners) fn({ kind: "agent", agent: otherBuddy(ln, tm) });
    };
    const runner = {
      subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      listAgents: async () => {
        listCount += 1;
        return listAgentsImpl ? listAgentsImpl({ n: listCount, snap, otherBuddy }) : [snap()];
      },
      fetchAgent: async (id) => {
        fetchCount += 1;
        return fetchImpl ? fetchImpl({ n: fetchCount, id, snap }) : { agent: snap() };
      },
      updateAgent: async (_id, patch = {}) => { if (patch.labels) buddy.labels = { ...buddy.labels, ...patch.labels }; },
      sendAgentPrompt: async () => ({ queued: false }),
      deleteHeartbeat: async () => {},
    };
    const w = startTokenWatcher({
      runner,
      rootDir,
      restartRetryMs,
      isAsleep: () => false,
      restartBuddy: async (body) => {
        calls.push({
          kind: "restart",
          usedTokens: body.usedTokens,
          team: body.oldAgent?.labels?.team,
          lane: body.oldAgent?.labels?.lane,
        });
        return restartImpl ? restartImpl(body, calls) : { ok: true };
      },
    });
    t.after(() => w.stop());
    const restarts = () => calls.filter((c) => c.kind === "restart");
    return { emit, emitTurnEnded, emitOther, restarts, fetchCount: () => fetchCount, listCount: () => listCount };
  };

  for (const [before, after, expected] of [
    ["vibesquad", "explore", 2],
    ["explore", "vibesquad", 1],
  ]) {
    await t.test(`stream gap: peer ${before} -> ${after} -> ${expected} dispatch(es)`, async () => {
      const home = mkTmp("r22-stream-gap-");
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const start = Date.now();
      const record = (id, lane, contextTokens, seq) => ({
        wakeVersion: 1, wakeOrigins: [], id,
        provider: "codex",
        cwd: home,
        status: "idle",
        createdAt: start,
        updatedAt: start + seq,
        lastSeq: seq,
        meta: { labels: { team: "vibesquad", lane, topic: "fixture", role: "brainstorm", "vs.token-warned": "1" } },
        usage: { contextTokens, contextMax: 400_000 },
      });
      const subject = record("rn-fixture-subject", "vibesquad", 255_000, 1);
      let peer = record("rn-fixture-peer", before, 30_000, 1);
      let seq = 1;
      writeDiscovery(home, { port: 23456, token: "fixture" });
      const reconnected = deferred();
      let sawDisconnect = false;
      let restarts = 0;
      let sseAllowed = true;
      let sse;
      const client = new RunnerClient({
        home,
        fetchImpl: async (url) => {
          const pathname = new URL(url).pathname;
          if (pathname === "/events") {
            if (!sseAllowed) return new Response(null, { status: 503 });
            return new Response(new ReadableStream({ start(controller) { sse = controller; } }));
          }
          if (pathname === "/write-seq") return Response.json({ boot: "fixture", seq });
          if (pathname.endsWith("/timeline")) return Response.json({ events: [] });
          if (pathname === "/agents") {
            if (!sseAllowed) nextImmediate().then(() => { sseAllowed = true; });
            return Response.json({ writeSeq: { boot: "fixture", seq }, agents: [peer, subject] });
          }
          if (pathname === "/agents/" + subject.id) return Response.json(subject);
          throw new Error("Unexpected fixture request " + pathname);
        },
      });
      const runner = new RunnerBackend({ client, rootDir: home, hooks: false });
      runner.enableCatchUp();
      const unsubscribe = runner.subscribeEvents((event) => {
        if (event.kind === "disconnected" && !sawDisconnect) {
          sawDisconnect = true;
          seq += 1;
          peer = record(peer.id, after, 30_000, seq);
        }
        if (event.kind === "connected" && sawDisconnect && sseAllowed) reconnected.resolve();
      });
      const watcher = startTokenWatcher({
        runner,
        rootDir: home,
        baseHome: home,
        restartRetryMs: 40,
        isAsleep: () => false,
        getBuddyThresholds: () => ({ compactTokens: 150_000, restartTokens: 250_000, warnTokens: 80_000 }),
        compactor: { run: async () => ({ outcome: "skipped", reason: "unsupported" }) },
        async restartBuddy() {
          restarts += 1;
          if (restarts === 1) {
            sseAllowed = false;
            sse.close();
            throw new Error("first restart failed before spawn");
          }
          return { ok: true };
        },
      });
      t.after(() => { watcher.stop(); unsubscribe(); });
      await awaitRef(reconnected.promise, 9000);
      await runner.live.chain;
      await tick(120);
      assert.equal(restarts, expected);
    });
  }

  for (const [before, after, expected] of [
    ["lane-a", "lane-b", 2],
    ["lane-b", "lane-a", 1],
  ]) {
    await t.test(`peer move while subject read pending (${before} -> ${after}) -> later roster decides (${expected})`, async () => {
      const fetchStarted = deferred();
      const fetchRelease = deferred();
      let peerLane = before;
      let restartCalls = 0;
      const h = makeHarness({
        team: "alpha",
        lane: "lane-a",
        fetchImpl: async ({ n, snap }) => {
          if (n === 2) {
            fetchStarted.resolve();
            await fetchRelease.promise;
          }
          return { agent: snap(255_000, "lane-a", "alpha") };
        },
        listAgentsImpl: async ({ snap, otherBuddy }) => [snap(255_000, "lane-a", "alpha"), otherBuddy(peerLane, "alpha")],
        restartImpl: async () => {
          restartCalls += 1;
          if (restartCalls === 1) throw new Error("transient spawn failure");
          return { ok: true };
        },
      });
      h.emitOther(before, "alpha");
      h.emit(255_000, { tm: "alpha", ln: "lane-a" });
      await awaitRef(fetchStarted.promise);
      peerLane = after;
      h.emitOther(after, "alpha");
      fetchRelease.resolve();
      await tick(60);
      assert.equal(h.restarts().length, expected);
      assert.equal(h.fetchCount(), 2);
      assert.equal(h.listCount(), 1);
    });
  }

  await t.test("subject reassigned to higher-cap team on retry (stale roster subject row ignored) -> no dispatch under cap", async () => {
    const retryRead = deferred();
    let subjectTokens = 255_000;
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      fetchImpl: async ({ n, snap }) => {
        if (n === 1) return { agent: snap(255_000, "lane-a", "alpha") };
        if (n === 2) retryRead.resolve();
        return { agent: snap(subjectTokens, "lane-b", "beta") };
      },
      // Roster carries a stale Alpha 255k row for the subject; it must be ignored.
      listAgentsImpl: async ({ snap }) => [snap(255_000, "lane-a", "alpha")],
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(retryRead.promise);
    await tick(60);
    assert.deepEqual(h.restarts(), [{ kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" }]);

    subjectTokens = 305_000;
    h.emit(305_000, { tm: "beta", ln: "lane-b" });
    await tick(60);
    assert.deepEqual(h.restarts(), [
      { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
      { kind: "restart", usedTokens: 305_000, team: "beta", lane: "lane-b" },
    ]);
  });

  await t.test("busy event for subject during roster await -> no dispatch, re-evaluated on turn_ended", async () => {
    const listStarted = deferred();
    const listRelease = deferred();
    let restartCalls = 0;
    const h = makeHarness({
      team: "alpha",
      lane: "lane-a",
      fetchImpl: async ({ snap }) => ({ agent: snap(255_000, "lane-a", "alpha", "idle") }),
      listAgentsImpl: async ({ n, snap }) => {
        if (n === 1) {
          listStarted.resolve();
          await listRelease.promise;
        }
        return [snap(255_000, "lane-a", "alpha", "idle")];
      },
      restartImpl: async () => {
        restartCalls += 1;
        if (restartCalls === 1) throw new Error("transient spawn failure");
        return { ok: true };
      },
    });
    h.emit(255_000, { tm: "alpha", ln: "lane-a" });
    await awaitRef(listStarted.promise);
    h.emit(255_000, { tm: "alpha", ln: "lane-a", status: "running" });
    listRelease.resolve();
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [{ kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" }],
      "busy event during roster await must block retry dispatch",
    );

    h.emitTurnEnded(255_000, { tm: "alpha", ln: "lane-a" });
    await tick(60);
    assert.deepEqual(
      h.restarts(),
      [
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
        { kind: "restart", usedTokens: 255_000, team: "alpha", lane: "lane-a" },
      ],
      "turn_ended must re-evaluate a Buddy put into restartWaiting during the roster await",
    );
  });
});
