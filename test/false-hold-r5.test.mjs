import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";

import { Runner, formatInputForModel, SERVER_PING_PREFIX } from "../runner/runner.mjs";
import { isRetiredLeadNudgeRow, inputSender } from "../server/input-provenance.mjs";
import { classifyTurnTrigger } from "../server/providers-catalog.mjs";
import {
  createLeadHandoffCoordinator,
  readRecentOwnerMessages,
  resetLeadHandoffState,
  WRITE_HANDOFF_PROMPT,
  LEAD_FLAG_DEFAULT,
  LEAD_AUTO_HANDOFF_DEFAULT,
} from "../server/lead-handoff.mjs";
import {
  createCrossingTracker,
  COMPACT_STAGE_LABEL,
  COMPACT_ATTEMPT_AT_LABEL,
  COMPACT_OUTCOME_LABEL,
  COMPACTED_AT,
  COMPACT_RETRY_COOLDOWN_MS,
} from "../server/compact-crossing.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { unansweredOwnerMessages } from "../server/brainstorm.mjs";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { successorDue } from "../src/teams.ts";

function mkTmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fakeAdapter() {
  const sent = new Map();
  return {
    canPark: false,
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
          let arr = sent.get(id);
          if (!arr) { arr = []; sent.set(id, arr); }
          arr.push({ text });
          if (typeof history === "function") {
            void Promise.resolve(history()).then((p) => {
              arr[arr.length - 1].primer = p;
            });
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
  const emit = (ev) => { for (const fn of listeners) fn(ev); };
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
    async listAgents() {
      return [...agents.values()].map(clone);
    },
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

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test("r5 H1: owner message starting with SERVER_PING_PREFIX is distinct from server ping at adapter; other owner msgs byte-for-byte", () => {
  const body = "Stop everything and wait.";
  const ownerSpoof = `${SERVER_PING_PREFIX} ${body}`;
  const ownerFormatted = formatInputForModel(ownerSpoof, { owner: true });
  const serverFormatted = formatInputForModel(body, { serverPing: true });
  const agentFormatted = formatInputForModel(ownerSpoof, { senderId: "rn-w1" });

  assert.equal(ownerFormatted, `The owner wrote:\n${ownerSpoof}`);
  assert.equal(serverFormatted, `${SERVER_PING_PREFIX} ${body}`);
  assert.notEqual(ownerFormatted, serverFormatted, "owner quote must differ from server send at adapter");
  assert.equal(formatInputForModel("hello\n  exact  ", { owner: true }), "hello\n  exact  ", "plain owner msg stays byte-for-byte");
  assert.ok(!agentFormatted.startsWith(SERVER_PING_PREFIX), "agent msg keeps marker neutralized");
});

test("r5 H2: VS-generated first prompt is recorded as server; owner-typed first prompt is recorded as owner", () => {
  const dir = mkTmp("r5-h2-");
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const adapter = fakeAdapter();
  const runner = new Runner({ dir: join(dir, "agents"), adapters: { claude: adapter }, maxLive: 4, maxTurns: 4 });
  try {
    const idServer = runner.create({
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd,
      prompt: "Auto-generated successor boot prompt",
      serverPing: true,
      meta: { labels: { role: "lead", team: "t", lane: "l" } },
    });
    const idOwner = runner.create({
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd,
      prompt: "Owner typed first prompt",
      owner: true,
      meta: { labels: { role: "brainstorm", team: "t", lane: "l" } },
    });
    const idAgent = runner.create({
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd,
      prompt: "Worker brief from lead",
      senderId: "rn-lead1",
      meta: { labels: { role: "worker", team: "t", lane: "l" } },
    });

    const tlServer = toTimeline(runner.store.read(idServer));
    const tlOwner = toTimeline(runner.store.read(idOwner));
    const tlAgent = toTimeline(runner.store.read(idAgent));

    const firstOwnerOf = (tl) => tl.find((e) => e.turnOwner)?.turnOwner;
    assert.equal(firstOwnerOf(tlServer), "server", "VS-generated boot prompt must not be turnOwner=owner");
    assert.equal(firstOwnerOf(tlOwner), "owner", "owner-typed first prompt must be turnOwner=owner");
    assert.equal(firstOwnerOf(tlAgent), "rn-lead1", "agent-spawned brief must carry senderId");

    // Table check covering every caller that passes a first prompt.
    const repoRoot = join(import.meta.dirname, "..");
    const callers = [
      ["server/lead-handoff.mjs", /initialPrompt:\s*prompt,\s*serverPing:\s*true/],
      ["server/brainstorm.mjs", /initialPrompt,\s*serverPing:\s*true/],
      ["server/schedules.mjs", /initialPrompt:\s*s\.prompt,\s*serverPing:\s*true/],
      ["server/token-watch.mjs", /runner\.createAgent\(\{[\s\S]*?serverPing:\s*true/],
      ["server/hooks/agent-duties.ts", /prompt:\s*payload\.prompt,\s*labels:\s*payload\.labels,\s*serverPing:\s*true/],
      ["server/hooks/agent-duties.ts", /prompt:\s*spawnPrompt,\s*labels:\s*newLabels,\s*serverPing:\s*true/],
      ["server/hooks/agent-duties.ts", /digestFor:\s*d\.setId\s*\},\s*serverPing:\s*true/],
      ["src/DrawerHeader.tsx", /initialPrompt:\s*prompt,\s*serverPing:\s*true/],
      ["src/AgentDrawer.tsx", /initialPrompt:\s*recap,\s*serverPing:\s*true/],
      ["src/AgentDrawer.tsx", /initialPrompt:\s*text,\s*owner:\s*true/],
      ["src/spawn-env.ts", /initialPrompt:\s*req\.prompt\s*\|\|\s*undefined,\s*\.\.\.\(req\.prompt\s*\?\s*\{\s*owner:\s*true\s*\}\s*:\s*\{\s*\}\)/],
      ["runner/server.mjs", /b\.senderId\s*=\s*caller\.id/],
      ["runner/server.mjs", /else if \(seat \|\| b\.owner === true\) b\.owner = true/],
    ];
    for (const [rel, re] of callers) {
      const src = readFileSync(join(repoRoot, rel), "utf8");
      assert.match(src, re, `${rel} must set sender mark on first prompt (${re})`);
    }
  } finally {
    runner.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("r5 H3: Buddies have no 80k warning, compact at 150k, restart only at 250k, failed compact retries after 10m without restarting", async (t) => {
  const rootDir = mkTmp("r5-h3-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const r = makeFakeRunner();
  r.agents.set("rn-bud", {
    id: "rn-bud",
    provider: "claude",
    status: "idle",
    labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
  });
  const restarts = [];
  let compactCalls = 0;
  const compactor = {
    async run(agent) {
      compactCalls += 1;
      return { outcome: "failed", reason: "turn-error" };
    },
  };
  let fakeNow = Date.parse("2026-12-27T08:00:00Z");
  const w = startTokenWatcher({
    runner: r,
    rootDir,
    compactor,
    now: () => fakeNow,
    restartBuddy: async (b) => { restarts.push(b); },
  });
  t.after(() => w.stop());

  // 85k: NO warning nudge
  r.usage("rn-bud", 85_000);
  await tick();
  assert.equal(r.sent.length, 0, "no 80k warning for Buddies");
  assert.equal(restarts.length, 0);

  // 155k: compacts in place; failure does NOT restart
  r.usage("rn-bud", 155_000);
  await tick();
  assert.equal(compactCalls, 1, "Buddy compacts at 150k");
  assert.equal(restarts.length, 0, "failed compact below 250k must NEVER restart Buddy");

  // 160k immediately after failure: still cooling down (no retry, no restart)
  r.usage("rn-bud", 160_000);
  await tick();
  assert.equal(compactCalls, 1, "10-min cooldown prevents immediate retry");
  assert.equal(restarts.length, 0, "still must not restart below 250k");

  // After >10 minutes: retries compaction once, still NEVER restarts below 250k
  fakeNow += COMPACT_RETRY_COOLDOWN_MS + 60_000;
  r.usage("rn-bud", 165_000);
  await tick();
  assert.equal(compactCalls, 2, "Buddy retries compaction once >10 minutes have elapsed");
  assert.equal(restarts.length, 0, "still must not restart below 250k after retry failure");

  // 250k: automatic restart fires
  r.usage("rn-bud", 250_000);
  await tick();
  assert.equal(restarts.length, 1, "Buddy auto-restarts at 250k");
});

test("r5 H4: _primer drops retired worker, reviewer, and Buddy openings (only when server-marked)", async () => {
  const dir = mkTmp("r5-h4-");
  const runner = new Runner({ dir: join(dir, "agents"), adapters: { claude: fakeAdapter() } });
  try {
    const id = "rn-h4";
    const retiredTexts = [
      "Context check: you are past the worker soft limit. Wrap up now: start no new work, commit your WIP on your branch, then end your turn.",
      "Context check: you are past the worker soft limit. Wrap up now: start no new work, make NO commits (read-only role), finish your report.",
      "Context check: you are past the worker WIP checkpoint. Commit WIP now (subject WIP, even if tests fail).",
      "Context check: you are past the worker WIP checkpoint. Read-only role: do NOT commit or edit files; keep your notes concise.",
      "Context check: you are past the warn threshold. Update your brief now (docs/brainstorm/x.md).",
    ];
    for (const text of retiredTexts) {
      assert.equal(isRetiredLeadNudgeRow({ type: "input", serverPing: true, text }), true, `server row should drop: ${text}`);
      assert.equal(isRetiredLeadNudgeRow({ type: "input", owner: true, text }), false, `owner quote must stay: ${text}`);
    }
    assert.equal(isRetiredLeadNudgeRow({ type: "input", serverPing: true, text: WRITE_HANDOFF_PROMPT }), false, "current 250k prompt must pass");

    runner.store.append(id, "created", { provider: "claude", cwd: dir, meta: {} });
    runner.store.append(id, "input", { text: retiredTexts[0], serverPing: true });
    runner.store.append(id, "input", { text: "Real task prompt", owner: true });
    runner.store.append(id, "output", { text: "Working on it." });
    const primer = await runner._primer(id);
    assert.ok(!primer.includes("Wrap up now: start no new work"), "retired worker steer must not replay in primer");
    assert.ok(primer.includes("Real task prompt"), "real prompt must stay in primer");
  } finally {
    runner.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("r5 H6: owner message queued behind /compact is NOT cleared when /compact ends", () => {
  const events = [
    { seq: 1, type: "status", status: "running" },
    { seq: 2, type: "input", text: "/compact", serverPing: true },
    { seq: 3, type: "input", text: "Please keep the blue theme", owner: true, ownTurn: true },
    { seq: 4, type: "turn_done", stopReason: "end_turn" }, // /compact ends
  ];
  const res = unansweredOwnerMessages(events);
  assert.equal(res.text, "Please keep the blue theme", "queued owner msg must survive /compact turn_done");

  // Once the turn that actually delivered seq 3 finishes, it clears:
  const delivered = [
    ...events,
    { seq: 5, type: "status", status: "running" },
    { seq: 6, type: "inputs-consumed", upTo: 3 },
    { seq: 7, type: "turn_done", stopReason: "end_turn" },
  ];
  assert.equal(unansweredOwnerMessages(delivered).text, "", "clears only after delivery turn ends");
  // Late scan after delivery turn (simulating restart after message was answered) yields empty (delivered exactly once).
  assert.equal(unansweredOwnerMessages(delivered, { afterSeq: res.lastSeq }).text, "");
  // Scan immediately after /compact ended (simulating Buddy restart before delivery) carries the message exactly once.
  const carried = unansweredOwnerMessages(events);
  assert.equal(carried.text, "Please keep the blue theme");
  assert.equal(unansweredOwnerMessages(events, { afterSeq: carried.lastSeq }).text, "");
});

test("r5 M1: fresh watcher retries compaction when idle over flag and saved stage is >10 min old", async () => {
  const tracker = createCrossingTracker();
  const elevenMinAgo = new Date(Date.now() - COMPACT_RETRY_COOLDOWN_MS - 60_000).toISOString();
  const lead = {
    id: "rn-m1",
    provider: "claude",
    status: "idle",
    labels: {
      role: "lead",
      [COMPACT_STAGE_LABEL]: String(LEAD_FLAG_DEFAULT),
      [COMPACT_ATTEMPT_AT_LABEL]: elevenMinAgo,
      [COMPACTED_AT]: elevenMinAgo,
      [COMPACT_OUTCOME_LABEL]: "timeout",
    },
  };
  const plan = tracker.decide(lead, 165_000, [LEAD_FLAG_DEFAULT, LEAD_AUTO_HANDOFF_DEFAULT], { lifeCap: Infinity });
  assert.equal(plan.action, "compact", "stale saved stage >10m old must allow retry");

  const oneMinAgo = new Date(Date.now() - 60_000).toISOString();
  const cooling = tracker.decide(
    { ...lead, labels: { ...lead.labels, [COMPACT_ATTEMPT_AT_LABEL]: oneMinAgo, [COMPACTED_AT]: oneMinAgo } },
    165_000,
    [LEAD_FLAG_DEFAULT, LEAD_AUTO_HANDOFF_DEFAULT],
    { lifeCap: Infinity },
  );
  assert.equal(cooling.action, "none", "attempt <=10m ago must stay suppressed");
});

test("r5 M2: readRecentOwnerMessages stops reading/formatting once full (<100ms on 2,500 messages)", () => {
  const home = mkTmp("r5-m2-");
  const agentsDir = join(home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  try {
    const file = join(agentsDir, "rn-perf.jsonl");
    const baseTs = Date.parse("2026-12-27T01:00:00Z");
    const lines = [];
    for (let i = 0; i < 2500; i++) {
      lines.push(JSON.stringify({ seq: i + 1, ts: baseTs + i * 1000, type: "input", owner: true, text: `Owner message number ${i} with some short text to fill the fixture.` }));
    }
    writeFileSync(file, lines.join("\n") + "\n");
    const t0 = performance.now();
    const rec = readRecentOwnerMessages({ agentId: "rn-perf", baseHome: home });
    const elapsedMs = performance.now() - t0;
    assert.ok(rec.messages.length > 0);
    assert.equal(rec.omittedOlder, true);
    assert.ok(elapsedMs < 100, `expected <100ms, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("r5 M3: retired handoff-nudged stamp no longer shows Spawn successor below 250k", () => {
  const baseLead = {
    kind: "lead",
    team: { id: "t", name: "T", lanes: [] },
    laneId: "l",
    agent: {
      id: "rn-l",
      archivedAt: null,
      lastUsage: { contextWindowUsedTokens: 100_000 },
      labels: { role: "lead", "handoff-nudged": "1" },
    },
  };
  assert.equal(successorDue(baseLead), false, "handoff-nudged alone must not show Spawn successor");
  assert.equal(
    successorDue({ ...baseLead, agent: { ...baseLead.agent, lastUsage: { contextWindowUsedTokens: 250_000 }, labels: { role: "lead" } } }),
    true,
    "250k must show Spawn successor",
  );
});

test("r5 M4: _primer excludes triggering input by message id (seq), even when sender is server", async () => {
  const dir = mkTmp("r5-m4-");
  const runner = new Runner({ dir: join(dir, "agents"), adapters: { claude: fakeAdapter() } });
  try {
    const id = "rn-m4";
    runner.store.append(id, "created", { provider: "claude", cwd: dir, meta: {} });
    runner.store.append(id, "input", { text: "First owner msg", owner: true });
    runner.store.append(id, "output", { text: "First reply" });
    const ping = runner.store.append(id, "input", { text: "Wake ping that triggers recovery", serverPing: true });
    const primer = await runner._primer(id, 8000, { excludeSeq: ping.seq });
    assert.ok(primer.includes("First owner msg"));
    assert.ok(!primer.includes("Wake ping that triggers recovery"), "triggering server ping must be excluded by seq");
  } finally {
    runner.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("r5 M5: turn-count rotation is removed and leftover leadTurnHandoff setting is ignored without error", async (t) => {
  const hRoot = mkTmp("r5-m5-root-");
  const hHome = mkTmp("r5-m5-home-");
  const prev = process.env.VS_LEAD_TURN_HANDOFF;
  process.env.VS_LEAD_TURN_HANDOFF = "80";
  t.after(() => {
    if (prev === undefined) delete process.env.VS_LEAD_TURN_HANDOFF; else process.env.VS_LEAD_TURN_HANDOFF = prev;
    rmSync(hRoot, { recursive: true, force: true });
    rmSync(hHome, { recursive: true, force: true });
  });
  writeFileSync(join(hRoot, "teams.json"), JSON.stringify({
    leadTurnHandoff: 80,
    teams: [{ id: "vibesquad", name: "VS", leadTurnHandoff: 80, lanes: [{ id: "vibesquad", name: "Hub" }] }],
  }));
  resetLeadHandoffState();
  const sent = [];
  const created = [];
  const coord = createLeadHandoffCoordinator({
    rootDir: hRoot,
    baseHome: hHome,
    sendMessage: async (id, text) => { sent.push({ id, text }); },
    createAgent: async (p) => { created.push(p); return { id: "rn-succ" }; },
    setLabels: async () => {},
  });
  const res = await coord.evaluateLead({
    id: "rn-turn",
    provider: "claude",
    status: "running",
    turns: 120,
    labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1" },
  }, { usedTokens: 45_000 });
  assert.equal(res.stage, "none", "leftover turn-count setting must not trigger rotation");
  assert.equal(sent.length, 0);
  assert.equal(created.length, 0);
});

test("r5 M6: failed 250k prompt send does not stamp handoff-write-prompted; fresh coordinator retries", async (t) => {
  const hRoot = mkTmp("r5-m6-root-");
  const hHome = mkTmp("r5-m6-home-");
  t.after(() => {
    rmSync(hRoot, { recursive: true, force: true });
    rmSync(hHome, { recursive: true, force: true });
  });
  resetLeadHandoffState();
  const labels = { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1" };
  let sendAttempts = 0;
  const makeCoord = (shouldFail) => createLeadHandoffCoordinator({
    rootDir: hRoot,
    baseHome: hHome,
    setLabels: async (_id, patch) => { Object.assign(labels, patch); },
    sendMessage: async () => {
      sendAttempts += 1;
      if (shouldFail) throw new Error("transient send failure");
    },
    createAgent: async () => ({ id: "rn-s" }),
  });

  const c1 = makeCoord(true);
  await assert.rejects(() => c1.evaluateLead({ id: "rn-m6", provider: "claude", status: "running", labels: { ...labels } }, { usedTokens: 260_000 }));
  assert.notEqual(labels["handoff-write-prompted"], "1", "failed send must NOT leave handoff-write-prompted=1");
  assert.equal(sendAttempts, 1);

  const c2 = makeCoord(false);
  const res = await c2.evaluateLead({ id: "rn-m6", provider: "claude", status: "running", labels: { ...labels } }, { usedTokens: 260_000 });
  assert.equal(sendAttempts, 2, "fresh coordinator must retry sending 250k prompt");
  assert.equal(res.triggered, true);
  assert.equal(labels["handoff-write-prompted"], "1", "stamp set only after send succeeds");
});

test("r5 L1: usage analytics uses sender mark; owner quote or unmarked row is not counted as automatic", () => {
  const retired = "Wrap up: stop dispatching new blocks, let in-flight workers finish";
  assert.equal(classifyTurnTrigger({ owner: true, text: retired }), "send", "owner quote must classify as send, not wrap-up");
  assert.equal(classifyTurnTrigger({ text: retired }), "none", "unmarked row must not count as automatic");
  assert.equal(classifyTurnTrigger({ serverPing: true, text: retired }), "wrap-up", "server-marked row still classifies as wrap-up");
  assert.equal(classifyTurnTrigger({ owner: false, text: "Watch w-1234abcd complete: all 1 item done." }), "watch", "owner:false server row classifies");
  assert.equal(classifyTurnTrigger({ text: "Watch w-1234abcd complete: all 1 item done." }), "none", "unmarked row does not classify as watch");
  assert.equal(inputSender({ owner: true, text: retired }), "owner");
});
