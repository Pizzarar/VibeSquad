import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Runner } from "../runner/runner.mjs";
import { createLeadHandoffCoordinator, isAgentNotFoundError, resetLeadHandoffState, selfHandoffVerdict } from "../server/lead-handoff.mjs";
import * as leadHandoffMod from "../server/lead-handoff.mjs";
import { loadBrainstormThresholds, startTokenWatcher } from "../server/token-watch.mjs";
import { buildBrainstormInitialPrompt } from "../server/brainstorm.mjs";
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

  const agentIn = (team, lane) => ({ id: `rn-${team}`, provider: "claude", status: "idle", labels: { role: "brainstorm", team, lane } });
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

// M2: handoff-flagged + handoff-nudged pair below 250k does not trigger successorDue unless current marker is set.
test("r6 M2: successorDue ignores paired handoff-nudged + handoff-flagged below 250k unless current marker is set", () => {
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
  assert.equal(successorDue(member({ "handoff-flagged": "1" })), true, "handoff-flagged alone must be true");
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1", "handoff-write-prompted": "1" })), true);
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1", "handoff-auto-250": "1" })), true);
  assert.equal(successorDue(member({ "handoff-flagged": "1", "handoff-nudged": "1", "handoff-ready": "1" })), true);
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
    { id: "rn-m1", provider: "claude", status: "running", labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1" } },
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
    r.agents.set(id, { id, provider, status, ...extra, labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } });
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
  r.agents.set("rn-b-freshq", { id: "rn-b-freshq", provider: "claude", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } });
  r.usage("rn-b-freshq", 260_000, "idle");
  await tick();
  assert.ok(!restarts.includes("rn-b-freshq"), "fresh snapshot with queued must defer restart");

  // Errored Buddy still restarts at 260k.
  r.agents.set("rn-b-err", { id: "rn-b-err", provider: "claude", status: "error", labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } });
  r.usage("rn-b-err", 260_000, "error");
  await tick();
  assert.ok(restarts.includes("rn-b-err"), "errored Buddy still restarts at 260k");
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

  const startOnce = async () => {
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
    assert.equal(listCalls, 0, "must not list agents");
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
  await startOnce();
  assert.equal(readFileSync(pendingFile, "utf8"), "{not-json", "corrupt file untouched");
  assert.equal(logs.filter((l) => l.includes("context-resume-pending.json")).length, 1, "corrupt file named in one log line");

  // Empty file does nothing.
  logs.length = 0;
  writeFileSync(pendingFile, "");
  await startOnce();
  assert.equal(logs.filter((l) => l.includes("context-resume-pending.json")).length, 0, "empty file does nothing");
});

// r9 H3: older idle fetchAgent lookup released after newer queued event makes zero restart calls; restarts once idle.
test("r9 H3: newer queued event wins over older idle fetchAgent snapshot; restarts once Buddy is idle", async (t) => {
  const rootDir = mkTmp("r9-h3-root-");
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

  r.agents.set("rn-b-race", {
    id: "rn-b-race",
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
