import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Runner } from "../runner/runner.mjs";
import { isRetiredLeadNudgeRow } from "../server/input-provenance.mjs";
import { createLeadHandoffCoordinator, resetLeadHandoffState, selfHandoffVerdict, WRITE_HANDOFF_PROMPT } from "../server/lead-handoff.mjs";
import * as leadHandoffMod from "../server/lead-handoff.mjs";
import { loadBrainstormThresholds, startTokenWatcher } from "../server/token-watch.mjs";
import { buildBrainstormInitialPrompt, performBrainstormRestart, resetBrainstormRestartState, unansweredOwnerMessages } from "../server/brainstorm.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";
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

// M3: two coordinators evaluating the same 260k snapshot send prompt-250 with the same valid clientMsgId; later attempt gets a new id.
test("r6 M3: prompt-250 uses stable clientMsgId per lead+attempt; dedupes across coordinators; later attempt gets new id", async (t) => {
  const hRoot = mkTmp("r6-m3-root-");
  const hHome = mkTmp("r6-m3-home-");
  t.after(() => {
    rmSync(hRoot, { recursive: true, force: true });
    rmSync(hHome, { recursive: true, force: true });
  });
  resetLeadHandoffState();
  const baseLabels = { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1", "vs.compact-count": "1" };
  const sent = [];
  const seenKeys = new Set();
  const makeCoord = () => createLeadHandoffCoordinator({
    rootDir: hRoot,
    baseHome: hHome,
    setLabels: async () => {},
    sendMessage: async (id, text, opts = {}) => {
      sent.push({ id, text, opts });
      if (opts.clientMsgId) seenKeys.add(`${id}:${opts.clientMsgId}`);
    },
    createAgent: async () => ({ id: "rn-s" }),
  });
  const c1 = makeCoord();
  const c2 = makeCoord();
  await Promise.all([
    c1.evaluateLead({ id: "rn-m3", provider: "claude", status: "running", labels: { ...baseLabels } }, { usedTokens: 260_000 }),
    c2.evaluateLead({ id: "rn-m3", provider: "claude", status: "running", labels: { ...baseLabels } }, { usedTokens: 260_000 }),
  ]);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, WRITE_HANDOFF_PROMPT);
  assert.match(String(sent[0].opts?.clientMsgId ?? ""), /^[\w-]{1,64}$/, "must pass valid clientMsgId");
  assert.equal(sent[0].opts.clientMsgId, sent[1].opts.clientMsgId, "same snapshot must produce identical clientMsgId");
  assert.equal(seenKeys.size, 1, "runner dedup collapses both sends into one");

  // A later, separate attempt (different compaction cycle) gets a new id.
  const c3 = makeCoord();
  await c3.evaluateLead(
    { id: "rn-m3", provider: "claude", status: "running", labels: { ...baseLabels, "vs.compact-count": "2" } },
    { usedTokens: 260_000 },
  );
  assert.equal(sent.length, 3);
  assert.notEqual(sent[2].opts.clientMsgId, sent[0].opts.clientMsgId, "later separate attempt must get a new clientMsgId");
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

// H3: Buddy restart sends boot prompt first, then each carried owner message separately (owner:true, stable clientMsgId);
// keeps old Buddy unretired if carry send fails; survives two restarts in a row.
test("r6 H3: Buddy restart sends carried owner messages separately as owner:true; fails before retire; survives two restarts", async (t) => {
  const rootDir = mkTmp("r6-h3-root-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  mkdirSync(join(rootDir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(rootDir, "teams.json"), JSON.stringify({ teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }] }));
  writeFileSync(join(rootDir, "docs", "brainstorm", "l.md"), "# Brief\n", "utf8");
  const profilesPath = join(rootDir, "profiles.json");
  seedDefaultPack(profilesPath);

  const logs = new Map();
  const creates = [];
  const sends = [];
  const archives = [];
  let failSendOnce = true;
  const makeClient = () => ({
    async fetchAgents() { return []; },
    async createAgent(req) {
      const id = `rn-bs-${creates.length + 1}`;
      creates.push({ id, ...req });
      logs.set(id, [ev(0, "input", { text: req.initialPrompt, ...(req.serverPing ? { serverPing: true } : {}) })]);
      return { id, labels: req.labels };
    },
    async updateAgent() {},
    async archiveAgent(id) { archives.push(id); },
    async cancelAgent() {},
    async sendAgentPrompt(id, text, opts = {}) {
      sends.push({ id, text, opts });
      if (failSendOnce && text === "second ask") {
        failSendOnce = false;
        throw new Error("runner busy");
      }
      const list = logs.get(id) ?? [];
      // Deduplicate by clientMsgId just like the runner does.
      if (opts.clientMsgId && list.some((e) => e.type === "input" && e.clientMsgId === opts.clientMsgId)) {
        return { queued: false, deduped: true };
      }
      list.push(ev(list.length, "input", { text, owner: opts.owner === true, ...(opts.clientMsgId ? { clientMsgId: opts.clientMsgId } : {}) }));
      logs.set(id, list);
      return { queued: false };
    },
  });

  const old1 = { id: "rn-bs-0", provider: "claude", status: "idle", labels: { role: "brainstorm", team: "t", lane: "l", profile: "Brainstorm" } };
  logs.set(old1.id, [
    ev(0, "input", { text: "/compact", serverPing: true }),
    ev(1, "input", { text: "first ask", owner: true, ownTurn: true, clientMsgId: "owner-msg-1" }),
    ev(2, "input", { text: "second ask", owner: true, ownTurn: true, clientMsgId: "owner-msg-2" }),
    ev(3, "turn_done", { stopReason: "end_turn" }),
  ]);

  resetBrainstormRestartState();
  // First try fails on second carry send: old Buddy must NOT be retired!
  await assert.rejects(() => performBrainstormRestart(
    { agentId: old1.id, oldAgent: { ...old1 }, reason: "auto-token-limit", agentClient: makeClient(), profilesPath, backstopDelayMs: 60_000, readAgentEvents: (id) => logs.get(id) ?? [] },
    rootDir,
  ));
  assert.deepEqual(archives, [], "old Buddy must stay unarchived when a carry send fails");
  assert.equal(old1.archivedAt, undefined, "oldAgent must not be marked archived on carry failure");
  assert.doesNotMatch(creates[0].initialPrompt, /first ask/, "boot prompt must NOT contain carried owner message");
  assert.doesNotMatch(creates[0].initialPrompt, /second ask/, "boot prompt must NOT contain carried owner message");

  // Retry succeeds: old Buddy retired, both messages arrive in order with stable clientMsgId.
  sends.length = 0;
  resetBrainstormRestartState();
  const r1 = await performBrainstormRestart(
    { agentId: old1.id, oldAgent: { ...old1 }, reason: "auto-token-limit", agentClient: makeClient(), profilesPath, backstopDelayMs: 60_000, readAgentEvents: (id) => logs.get(id) ?? [] },
    rootDir,
  );
  assert.equal(r1.ok, true);
  assert.deepEqual(archives, [old1.id]);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends.map((s) => s.text), ["first ask", "second ask"], "carried messages keep order");
  assert.ok(sends.every((s) => s.opts.owner === true), "carried messages are owner-marked");
  assert.ok(sends.every((s) => /^[\w-]{1,64}$/.test(s.opts.clientMsgId ?? "")), "stable valid clientMsgId required");
  assert.doesNotMatch(creates[1].initialPrompt, /first ask/);
  assert.doesNotMatch(creates[1].initialPrompt, /second ask/);
  const succ1Id = r1.newAgentId;
  const succ1Owners = (logs.get(succ1Id) ?? []).filter((e) => e.type === "input" && e.owner === true);
  assert.deepEqual(succ1Owners.map((e) => e.text), ["first ask", "second ask"]);

  // Second restart in a row BEFORE either message is answered!
  const firstClientIds = sends.map((s) => s.opts.clientMsgId);
  sends.length = 0;
  resetBrainstormRestartState();
  const old2 = { id: succ1Id, provider: "claude", status: "idle", labels: { role: "brainstorm", team: "t", lane: "l", profile: "Brainstorm" } };
  const r2 = await performBrainstormRestart(
    { agentId: old2.id, oldAgent: { ...old2 }, reason: "auto-token-limit", cooldownMs: 0, agentClient: makeClient(), profilesPath, backstopDelayMs: 60_000, readAgentEvents: (id) => logs.get(id) ?? [] },
    rootDir,
  );
  assert.equal(r2.ok, true);
  assert.deepEqual(sends.map((s) => s.text), ["first ask", "second ask"], "second successor receives both messages once");
  assert.deepEqual(sends.map((s) => s.opts.clientMsgId), firstClientIds, "stable carry clientMsgId survives chained restarts");
  assert.equal(unansweredOwnerMessages(logs.get(r2.newAgentId)).text, "first ask\n\nsecond ask", "still found by next scan");
});

// M1: provider switch in AgentDrawer keeps generated recap server-marked and sends owner text separately as owner input.
test("r6 M1: AgentDrawer provider switch separates server-marked recap from owner-marked message", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "src", "AgentDrawer.tsx"), "utf8");
  assert.doesNotMatch(src, /User message to answer now:\\n\$\{text\}/, "must not concatenate owner text into server-marked recap prompt");
  assert.doesNotMatch(src, /initialPrompt:\s*recentTurnsAndMessage/, "must not pass concatenated recap+owner text as initialPrompt");
});

// H4: recovered queued AND owed jobs carry inputSeqs from their turn group so primer excludes the triggering message.
test("r6 H4: recoverQueued and _admitOwed populate inputSeqs so message appears once in prompt, not in primer", async (t) => {
  const dir = mkTmp("r6-h4-");
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const adapter = fakeAdapter();
  const agentsDir = join(dir, "agents");
  const r1 = new Runner({ dir: agentsDir, adapters: { claude: adapter }, maxLive: 4, maxTurns: 4 });

  // Case 1: queued recovery (recoverQueued).
  const idQueued = "rn-h4-queued";
  r1.store.append(idQueued, "created", { provider: "claude", model: "claude-sonnet-4-6", cwd, meta: { labels: { role: "worker", team: "t", lane: "l" } } });
  const qMsg = "UNIQUE_QUEUED_OWNER_MSG_9481";
  r1.store.append(idQueued, "input", { text: "boot prompt", serverPing: true });
  r1.store.append(idQueued, "output", { text: "boot reply" });
  r1.store.append(idQueued, "turn_done", { stopReason: "end_turn" });
  r1.store.append(idQueued, "status", { status: "idle" });
  r1.store.append(idQueued, "input", { text: qMsg, owner: true });
  r1.store.append(idQueued, "status", { status: "queued" });

  // Case 2: owed recovery (_admitOwed via resume).
  const idOwed = "rn-h4-owed";
  r1.store.append(idOwed, "created", { provider: "claude", model: "claude-sonnet-4-6", cwd, meta: { labels: { role: "worker", team: "t", lane: "l" } } });
  r1.store.append(idOwed, "session", { sessionId: "sess-owed" });
  const oMsg = "UNIQUE_OWED_OWNER_MSG_7319";
  r1.store.append(idOwed, "input", { text: "boot prompt", serverPing: true });
  r1.store.append(idOwed, "output", { text: "boot reply" });
  r1.store.append(idOwed, "turn_done", { stopReason: "end_turn" });
  r1.store.append(idOwed, "status", { status: "idle" });
  r1.store.append(idOwed, "input", { text: oMsg, owner: true, ownTurn: true });
  r1.store.append(idOwed, "status", { status: "lost" });
  r1.shutdown?.();

  const adapter2 = fakeAdapter();
  const r2 = new Runner({ dir: agentsDir, adapters: { claude: adapter2 }, maxLive: 4, maxTurns: 4 });
  t.after(() => r2.shutdown?.());
  const recovered = r2.recoverQueued();
  assert.ok(recovered.includes(idQueued), "recoverQueued must pick up idQueued");
  const resumed = r2.resume(idOwed);
  assert.equal(resumed, true, "resume must pick up idOwed");
  await tick(120);

  const qJob = adapter2.sent.get(idQueued) ?? [];
  assert.ok(qJob.some((x) => x.text.includes(qMsg)), "queued owner message must be delivered");
  const qRec = qJob.find((x) => x.text.includes(qMsg));
  assert.ok(!String(qRec.primer ?? "").includes(qMsg), "queued message must NOT also appear in fresh-session primer");

  const oJob = adapter2.sent.get(idOwed) ?? [];
  assert.ok(oJob.some((x) => x.text.includes(oMsg)), "owed owner message must be delivered");
  const oRec = oJob.find((x) => x.text.includes(oMsg));
  assert.ok(!String(oRec.primer ?? "").includes(oMsg), "owed message must NOT also appear in fresh-session primer");
});

// H2: legacy recovery drops only on definite not-found; keeps on 503/timeout/throw; saves after each successful send; live worker keeps owed.
test("r6 H2: legacy recovery retains on 503/throw, drops on 404, saves after each send, keeps live worker", async (t) => {
  const rootDir = mkTmp("r6-h2-root-");
  const homeDir = mkTmp("r6-h2-home-");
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
  const lead = { id: "rn-lead", title: "Lead", status: "idle", labels: { role: "lead", team: "t", lane: "l" } };
  const arch1 = { id: "rn-arch-1", title: "W1", archivedAt: "2026-01-01T00:00:00Z", labels: { role: "worker", team: "t", lane: "l", "vs.parent": "rn-lead" } };
  const arch2 = { id: "rn-arch-2", title: "W2", archivedAt: "2026-01-01T00:00:00Z", labels: { role: "worker", team: "t", lane: "l", "vs.parent": "rn-lead" } };
  const liveW = { id: "rn-live", title: "WL", status: "idle", labels: { role: "worker", team: "t", lane: "l", "vs.parent": "rn-lead" } };

  writeFileSync(pendingFile, JSON.stringify({
    "rn-503": { deadId: "rn-503", title: "W503", where: { team: "t", lane: "l" }, droppedInputs: ["msg503"] },
    "rn-404": { deadId: "rn-404", title: "W404", where: { team: "t", lane: "l" }, droppedInputs: ["msg404"] },
    "rn-arch-1": { deadId: "rn-arch-1", title: "W1", where: { team: "t", lane: "l" }, droppedInputs: ["msg1"] },
    "rn-arch-2": { deadId: "rn-arch-2", title: "W2", where: { team: "t", lane: "l" }, droppedInputs: ["msg2"] },
    "rn-live": { deadId: "rn-live", title: "WL", where: { team: "t", lane: "l" }, droppedInputs: ["liveMsg"] },
  }));

  const sent = [];
  let savedDuringSend2 = null;
  const plugin = createPlugin({ startWatcher: false, doneSweepOnStart: false });
  const dispose = plugin({
    before: () => () => {},
    on: () => () => {},
    log: () => {},
  });
  t.after(() => dispose());

  const paseo = {
    agents: {
      list: async () => ({ entries: [lead, arch1, arch2, liveW].map((agent) => ({ agent })) }),
      ref: (id) => ({
        refresh: async () => {
          if (id === "rn-503") throw Object.assign(new Error("Service Unavailable"), { status: 503 });
          if (id === "rn-404") throw Object.assign(new Error("agent not found"), { status: 404 });
          const hit = [lead, arch1, arch2, liveW].find((a) => a.id === id);
          if (!hit) throw Object.assign(new Error("not found"), { status: 404 });
          return { agent: hit };
        },
        send: async (text, opts) => {
          sent.push({ id, text, opts });
          if (text.includes("rn-arch-2")) {
            savedDuringSend2 = JSON.parse(readFileSync(pendingFile, "utf8"));
            throw new Error("lead send failed on second");
          }
        },
      }),
    },
  };

  dispose.setPaseo(paseo);
  await tick(120);

  const after = JSON.parse(readFileSync(pendingFile, "utf8"));
  assert.ok("rn-503" in after, "503 lookup failure MUST retain pending record");
  assert.equal("rn-404" in after, false, "definite 404 MUST drop pending record");
  assert.equal("rn-arch-1" in after, false, "succeeded send MUST be removed");
  assert.ok("rn-arch-2" in after, "failed send MUST remain");
  assert.ok(savedDuringSend2 && !("rn-arch-1" in savedDuringSend2), "file must be saved immediately after first send succeeds");
  assert.ok(!sent.some((s) => s.text.includes("rn-live")), "live worker must not receive archived recovery notice");
});

// H3 retry safety: when createAgent succeeded and a carry send fails, retrying WITHOUT resetting state
// must reuse the same successor, never spawn a second one, skip confirmed sends, and dedupe uncertain sends.
test("r6 H3 retry: failed carry send reuses successor without spawning a second or duplicating messages", async (t) => {
  const rootDir = mkTmp("r6-h3-retry-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  mkdirSync(join(rootDir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(rootDir, "teams.json"), JSON.stringify({ teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }] }));
  writeFileSync(join(rootDir, "docs", "brainstorm", "l.md"), "# Brief\n", "utf8");
  const profilesPath = join(rootDir, "profiles.json");
  seedDefaultPack(profilesPath);

  const logs = new Map();
  const creates = [];
  const sendCalls = [];
  const archives = [];
  let failSecond = true;
  let uncertainFirst = true;
  const makeClient = () => ({
    async fetchAgents() { return []; },
    async fetchAgent(id) {
      if (!logs.has(id)) throw Object.assign(new Error("not found"), { status: 404 });
      return { agent: { id, labels: { role: "brainstorm", team: "t", lane: "l" } } };
    },
    async createAgent(req) {
      const id = `rn-bs-r-${creates.length + 1}`;
      creates.push({ id, ...req });
      logs.set(id, [ev(0, "input", { text: req.initialPrompt, ...(req.serverPing ? { serverPing: true } : {}) })]);
      return { id, labels: req.labels };
    },
    async updateAgent() {},
    async archiveAgent(id) { archives.push(id); },
    async cancelAgent() {},
    async sendAgentPrompt(id, text, opts = {}) {
      sendCalls.push({ id, text, opts });
      const list = logs.get(id) ?? [];
      // Runner accepts and deduplicates by clientMsgId.
      if (!opts.clientMsgId || !list.some((e) => e.type === "input" && e.clientMsgId === opts.clientMsgId)) {
        list.push(ev(list.length, "input", { text, owner: opts.owner === true, ...(opts.clientMsgId ? { clientMsgId: opts.clientMsgId } : {}) }));
        logs.set(id, list);
      }
      if (uncertainFirst && text === "ask one") {
        uncertainFirst = false;
        throw new Error("timeout after accept");
      }
      if (failSecond && text === "ask two") {
        failSecond = false;
        throw new Error("runner busy on two");
      }
      return { queued: false };
    },
  });

  const old = { id: "rn-bs-orig", provider: "claude", status: "idle", labels: { role: "brainstorm", team: "t", lane: "l", profile: "Brainstorm" } };
  logs.set(old.id, [
    ev(0, "input", { text: "/compact", serverPing: true }),
    ev(1, "input", { text: "ask one", owner: true, ownTurn: true, clientMsgId: "retry-m1" }),
    ev(2, "input", { text: "ask two", owner: true, ownTurn: true, clientMsgId: "retry-m2" }),
    ev(3, "turn_done", { stopReason: "end_turn" }),
  ]);

  resetBrainstormRestartState();
  // Attempt 1: uncertain timeout after "ask one" was already accepted on successor #1.
  await assert.rejects(() => performBrainstormRestart(
    { agentId: old.id, oldAgent: { ...old }, reason: "auto-token-limit", cooldownMs: 0, baseHome: rootDir, agentClient: makeClient(), profilesPath, backstopDelayMs: 60_000, readAgentEvents: (id) => logs.get(id) ?? [] },
    rootDir,
  ));
  assert.equal(creates.length, 1);
  assert.deepEqual(archives, []);

  // Attempt 2 (no reset!): reuses successor #1; "ask one" retried with same clientMsgId (deduped!), "ask two" fails.
  await assert.rejects(() => performBrainstormRestart(
    { agentId: old.id, oldAgent: { ...old }, reason: "auto-token-limit", cooldownMs: 0, baseHome: rootDir, agentClient: makeClient(), profilesPath, backstopDelayMs: 60_000, readAgentEvents: (id) => logs.get(id) ?? [] },
    rootDir,
  ));
  assert.equal(creates.length, 1, "retry 2 must reuse successor #1");
  assert.deepEqual(archives, []);
  const m1Calls = sendCalls.filter((s) => s.text === "ask one");
  assert.equal(m1Calls.length, 2);
  assert.equal(m1Calls[0].opts.clientMsgId, m1Calls[1].opts.clientMsgId, "uncertain retry must reuse same clientMsgId");

  // Attempt 3 (no reset!): reuses successor #1; "ask one" is now confirmed so NOT re-sent; "ask two" succeeds; old Buddy retired.
  const res = await performBrainstormRestart(
    { agentId: old.id, oldAgent: { ...old }, reason: "auto-token-limit", cooldownMs: 0, baseHome: rootDir, agentClient: makeClient(), profilesPath, backstopDelayMs: 60_000, readAgentEvents: (id) => logs.get(id) ?? [] },
    rootDir,
  );
  assert.equal(res.ok, true);
  assert.equal(res.newAgentId, creates[0].id);
  assert.equal(creates.length, 1, "retry 3 must still NOT create a second successor");
  assert.equal(sendCalls.filter((s) => s.text === "ask one").length, 2, "confirmed ask one must NOT be sent again");
  const m2Calls = sendCalls.filter((s) => s.text === "ask two");
  assert.equal(m2Calls.length, 2);
  assert.equal(m2Calls[0].opts.clientMsgId, m2Calls[1].opts.clientMsgId, "retry of ask two must reuse same clientMsgId");
  assert.deepEqual(archives, [old.id]);
  const ownerRows = (logs.get(res.newAgentId) ?? []).filter((e) => e.type === "input" && e.owner === true);
  assert.deepEqual(ownerRows.map((e) => e.text), ["ask one", "ask two"], "each message appears exactly once in order");
});

// L2: retired-notice filtering applies only to server rows, never agent rows.
test("r6 L2: isRetiredLeadNudgeRow keeps agent rows quoting retired notice openings", () => {
  const retiredText = "Wrap up: stop dispatching new blocks, let in-flight workers finish";
  assert.equal(isRetiredLeadNudgeRow({ type: "input", senderId: "rn-worker1", text: retiredText }), false, "agent relay must NOT be dropped");
  assert.equal(isRetiredLeadNudgeRow({ type: "input", senderId: "rn-worker1", serverPing: true, text: retiredText }), false, "agent senderId wins over serverPing");
  assert.equal(isRetiredLeadNudgeRow({ type: "input", serverPing: true, text: retiredText }), true, "serverPing row MUST be dropped");
  assert.equal(isRetiredLeadNudgeRow({ type: "input", owner: false, text: retiredText }), true, "owner:false server row MUST be dropped");
  assert.equal(isRetiredLeadNudgeRow({ type: "input", origin: "bg-wake", text: retiredText }), false, "non-server origin must NOT be dropped");
});
