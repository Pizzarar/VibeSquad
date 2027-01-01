import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { createWork, isWorkWakeBlocked } from "../server/studio-scheduler.mjs";
import { addWatch, cancelWatch } from "../server/watch-sets.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { createLeadHandoffCoordinator, WRITE_HANDOFF_PROMPT, LEAD_FLAG_DEFAULT, LEAD_HARD_CAP_DEFAULT, PROVIDER_PREAMBLE_TOKENS, NON_CLAUDE_LEAD_CAP_RULES, buildSuccessorPrompt, getHandoffPacketPath, resetLeadHandoffState } from "../server/lead-handoff.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

// idea-2915 L2: lead-handoff keeps process-wide capped claims and shared HTTP slots keyed by lead id; many tests here reuse
// "rn-lead", so every test starts and ends with that state cleared.
beforeEach(() => resetLeadHandoffState());
afterEach(() => resetLeadHandoffState());

const tick = () => new Promise((r) => setTimeout(r, 15));

const tmpDirs = [];
const prevVsHome = process.env.VIBESQUAD_HOME;
test.after(() => {
  if (prevVsHome === undefined) delete process.env.VIBESQUAD_HOME;
  else process.env.VIBESQUAD_HOME = prevVsHome;
  for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} }
});
const mkTmp = () => { const d = mkdtempSync(join(tmpdir(), "vs-token-watch-")); tmpDirs.push(d); return d; };
process.env.VIBESQUAD_HOME = mkTmp();

/** Fake RunnerBackend: stores agents, records writes, and replays events to listeners. Labels persist across watcher instances. */
function makeRunner() {
  // Only the fake transport adds the runner envelope. Keep the role fixtures
  // unchanged and preserve explicit incomplete or restricted test snapshots.
  const snapshot = a => ({ wakeVersion: 1, wakeOrigins: [], ...a });
  const agents = new Map();
  const sent = [];
  const created = [];
  const listeners = new Set();
  const runner = {
    agents,
    sent,
    created,
    subscribeEvents(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(ev) {
      if (ev.agent) ev = { ...ev, agent: snapshot(ev.agent) };
      if (ev.agents) ev = { ...ev, agents: ev.agents.map(snapshot) };
      for (const l of listeners) l(ev);
    },
    async updateAgent(id, { name, labels }) {
      const a = agents.get(id);
      if (!a) return;
      if (labels) a.labels = { ...a.labels, ...labels }; // the runner merges a labels patch per key (runner/fold-index.mjs)
      if (name) a.title = name;
    },
    // idea-2821: Runner.updateLabelsIf semantics (compare-and-set in one step).
    async updateLabelsIf(id, { labels, ifLabels }) {
      const a = agents.get(id);
      if (!a) throw new Error(`no such agent ${id}`);
      for (const [k, allowed] of Object.entries(ifLabels)) {
        if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
      }
      a.labels = { ...a.labels, ...labels };
      return { applied: true };
    },
    async sendAgentPrompt(id, text, opts) {
      sent.push({ id, text, ...opts });
    },
    async createAgent(p) {
      const id = `rn-new${created.length}`;
      created.push({ id, ...p });
      agents.set(id, { id, title: p.config?.title ?? id, labels: p.labels, status: "idle" });
      return { id, labels: p.labels, status: "idle" };
    },
    async fetchAgent(id) {
      const a = agents.get(id);
      if (a && !Object.hasOwn(a, "wakeVersion")) return { agent: snapshot(a) };
      return { agent: agents.get(id) };
    },
    async deleteHeartbeat() {},
    usage(id, tokens) {
      const a = agents.get(id);
      a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      this.emit({ kind: "agent", agent: { ...a, labels: { ...a.labels } } });
    },
  };
  return runner;
}

function makeRoot() {
  const dir = mkTmp();
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }] }));
  process.env.VIBESQUAD_ROOT = dir;
  return dir;
}

const lead = (id) => ({ id, title: "★ L1", status: "idle", cwd: "/x", labels: { role: "lead", team: "t", lane: "l", ord: "1" } });
const buddy = (id) => ({ id, title: "Buddy", status: "idle", labels: { role: "brainstorm", team: "t", lane: "l" } });
const worker = (id) => ({ id, title: "w", status: "idle", labels: { role: "worker", team: "t", lane: "l" } });

for (const replay of [false, true]) {
  test(`idea-3867 L1: post-compact grace rechecks without new usage${replay ? " after a manual timeline replay" : ""}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const rootDir = makeRoot();
    const r = makeRunner();
    const a = { ...lead("rn-post-compact"), provider: "claude" };
    let now = Date.now();
    a.status = "running";
    Object.assign(a.labels, {
      "vs.compacted-at": new Date(now - 180_000).toISOString(),
      "vs.compact-stage": "250000",
      "vs.compact-outcome": "ok",
    });
    r.agents.set(a.id, a);
    const realCoord = createLeadHandoffCoordinator({
      rootDir,
      now: () => now,
      fetchAgents: () => r.fetchAgents(),
      sendAgentPrompt: (id, text, opts) => r.sendAgentPrompt(id, text, { ...opts, serverPing: true }),
      updateAgent: (id, patch) => r.updateAgent(id, patch),
      createAgent: (opts) => r.createAgent(opts),
    });
    const stages = [];
    const coordinator = {
      evaluateLead: async (...args) => {
        const res = await realCoord.evaluateLead(...args);
        stages.push(res?.stage);
        return res;
      },
    };
    const w = startTokenWatcher({ runner: r, rootDir, now: () => now, coordinator });
    t.after(w.stop);

    r.usage(a.id, 250_000);
    await flush();
    assert.deepEqual(stages, ["compact-deferred"]);
    assert.deepEqual(r.sent, []);
    if (replay) {
      r.emit({ kind: "timeline", type: "compacting", agentId: a.id, active: false });
      r.emit({ kind: "timeline", type: "compacted", agentId: a.id, trigger: "manual" });
    }

    now += 119_999;
    t.mock.timers.tick(119_999);
    await flush();
    assert.deepEqual(stages, ["compact-deferred"]);
    now += 1;
    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(stages, ["compact-deferred", "compact-pending"]);
    assert.deepEqual(r.sent, []);
  });
}

test("idea-3867 L1: a shorter compaction recheck replaces the pending timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const r = makeRunner();
  const a = { ...lead("rn-shorter-recheck"), status: "running" };
  r.agents.set(a.id, a);
  const waiting = (recheckInMs) => ({ postCompactWaiting: true, recheckInMs });
  const evaluateLead = t.mock.fn(async () => waiting(120_000));
  evaluateLead.mock.mockImplementationOnce(async () => waiting(500), 1);
  const w = startTokenWatcher({ runner: r, rootDir: makeRoot(), coordinator: { evaluateLead } });
  t.after(w.stop);

  r.emit({ kind: "agent", agent: a });
  await flush();
  r.emit({ kind: "agent", agent: a });
  await flush();
  t.mock.timers.tick(500);
  await flush();
  assert.equal(evaluateLead.mock.callCount(), 3);
});

test("idea-2880: a lead at the flag compacts first (one attempt, no nudge); a failed attempt falls through to one nudge (no owner needs-you, idea-2821), none again after restart", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  const outcomes = [{ outcome: "ok", after: 40_000 }];
  const attempts = [];
  // Like compact-step: the attempt's label patch is written with vs.compacted-at, so the tried crossing survives a restart.
  const compactor = {
    run: async (agent, opts) => {
      attempts.push(opts.cap);
      await r.updateAgent(agent.id, { labels: { ...opts.labels, "vs.compacted-at": new Date().toISOString() } });
      return outcomes.shift() ?? { outcome: "failed", reason: "no-boundary" };
    },
  };
  r.agents.set("rn-lead", { ...lead("rn-lead"), provider: "claude" });
  let w = startTokenWatcher({ runner: r, rootDir, compactor });
  r.usage("rn-lead", LEAD_FLAG_DEFAULT - 1);
  await tick();
  assert.equal(r.sent.length, 0);
  assert.deepEqual(attempts, []);
  // First crossing: compaction ok -> no nudge, no stamp.
  r.usage("rn-lead", LEAD_FLAG_DEFAULT);
  await tick();
  assert.deepEqual(attempts, [LEAD_FLAG_DEFAULT]);
  assert.equal(r.sent.length, 0, "compact-first: no wrap-up nudge after an ok compaction");
  assert.equal(r.agents.get("rn-lead").labels["handoff-nudged"], undefined);
  // Back under the re-arm line, then a second crossing whose compaction fails -> no 150k nudge, retries on a later idle.
  r.usage("rn-lead", 40_000);
  await tick();
  r.usage("rn-lead", LEAD_FLAG_DEFAULT + 10);
  await tick();
  r.usage("rn-lead", LEAD_FLAG_DEFAULT + 20);
  await tick();
  assert.deepEqual(attempts, [LEAD_FLAG_DEFAULT, LEAD_FLAG_DEFAULT], "does not spin on the same idle");
  assert.deepEqual(r.sent, [], "Hub80: no 150k wrap-up nudge after failed compaction");
  assert.equal(r.agents.get("rn-lead").labels["handoff-nudged"], undefined);
  assert.equal(r.agents.get("rn-lead").labels["needs-you"], undefined, "never raises an owner needs-you card");
  // server restart: new watcher over the same labels, roster replay + more usage
  w.stop();
  w = startTokenWatcher({ runner: r, rootDir, compactor });
  r.emit({ kind: "roster", agents: [{ ...r.agents.get("rn-lead") }] });
  r.usage("rn-lead", LEAD_FLAG_DEFAULT + 30);
  await tick();
  assert.equal(r.sent.length, 0);
  assert.equal(attempts.length, 2, "does not spin on the same idle after restart");
  w.stop();
});

test("lead: hard cap runs one successor handoff, none again after restart", async (t) => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-lead", lead("rn-lead"));
  let w = startTokenWatcher({ runner: r, rootDir, baseHome: join(rootDir, "home") });
  t.after(() => w.stop());
  const evaluate = t.mock.method(w.coordinator, "evaluateLead");
  r.usage("rn-lead", LEAD_HARD_CAP_DEFAULT + 1);
  r.usage("rn-lead", LEAD_HARD_CAP_DEFAULT + 2);
  await new Promise(setImmediate); // allow the fresh Lead read
  assert.equal(evaluate.mock.callCount(), 1);
  await evaluate.mock.calls[0].result;
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].labels["vs.handoff-from"], "rn-lead");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
  w.stop();
  w = startTokenWatcher({ runner: r, rootDir, baseHome: join(rootDir, "home") });
  const evaluateAfterRestart = t.mock.method(w.coordinator, "evaluateLead");
  r.usage("rn-lead", LEAD_HARD_CAP_DEFAULT + 3);
  await new Promise(setImmediate); // allow the fresh Lead read
  await evaluateAfterRestart.mock.calls[0].result;
  assert.equal(r.created.length, 1);
});

test("idea-214: the hard-cap handoff re-points a busy worker with a steer-only notice through the token-watch wiring", async (t) => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-lead", lead("rn-lead"));
  const w1 = { ...worker("rn-w1"), status: "running", labels: { ...worker("rn-w1").labels, "vs.parent": "rn-lead" } };
  r.agents.set("rn-w1", w1);
  const w = startTokenWatcher({ runner: r, rootDir, baseHome: join(rootDir, "home") });
  t.after(() => w.stop());
  r.emit({ kind: "agent", agent: { ...w1, labels: { ...w1.labels } } }); // the watcher's live roster sees the busy worker
  const evaluate = t.mock.method(w.coordinator, "evaluateLead");
  r.usage("rn-lead", LEAD_HARD_CAP_DEFAULT + 1);
  await new Promise(setImmediate); // allow the fresh Lead read
  await evaluate.mock.calls[0].result;
  assert.equal(r.created.length, 1);
  const notice = r.sent.filter((s) => s.id === "rn-w1");
  assert.equal(notice.length, 1);
  assert.match(notice[0].text, /^Report to /);
  assert.equal(notice[0].steerOnly, true, "steerOnly reaches runner.sendAgentPrompt: a worker idle by now is never woken");
});

test("buddy: no 80k warning, compacts at 150k, one restart at 250k, none after restart", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-bud", buddy("rn-bud"));
  const restarts = [];
  const opts = { runner: r, rootDir, restartBuddy: async (b) => { restarts.push(b); } };
  let w = startTokenWatcher(opts);
  r.usage("rn-bud", 79_999);
  await tick();
  assert.equal(r.sent.length, 0);
  r.usage("rn-bud", 85_000);
  r.usage("rn-bud", 90_000);
  await tick();
  assert.equal(r.sent.length, 0, "no 80k warning for Buddies (r5 H3)");
  assert.equal(restarts.length, 0);
  w.stop();
  w = startTokenWatcher(opts);
  r.usage("rn-bud", 150_000);
  await tick();
  assert.equal(restarts.length, 0, "no 150k restart for Buddies (r5 H3)");
  r.usage("rn-bud", 250_000);
  r.usage("rn-bud", 251_000);
  await tick();
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0].agentId, "rn-bud");
  assert.ok(restarts[0].reason.startsWith("auto"));
  // restarted Buddy (label set by the restart) is never restarted again, even by a fresh watcher
  r.agents.get("rn-bud").labels["vs.restarted-into"] = "rn-new";
  w.stop();
  w = startTokenWatcher(opts);
  r.usage("rn-bud", 300_000);
  await tick();
  assert.equal(restarts.length, 1);
  w.stop();
});

test("buddy: team restart threshold overrides default (no 80k warning)", async () => {
  const rootDir = makeRoot();
  writeFileSync(join(rootDir, "teams.json"), JSON.stringify({ teams: [{ id: "t", name: "T", brainstormWarnTokens: 10_000, brainstormRestartTokens: 20_000, lanes: [{ id: "l", name: "L" }] }] }));
  const r = makeRunner();
  const restarts = [];
  r.agents.set("rn-bud", buddy("rn-bud"));
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (b) => { restarts.push(b); } });
  r.usage("rn-bud", 10_500);
  await tick();
  assert.equal(r.sent.length, 0, "no warn nudge sent");
  assert.equal(restarts.length, 0);
  r.usage("rn-bud", 20_500);
  await tick();
  assert.equal(restarts.length, 1, "team brainstormRestartTokens override still triggers restart");
  w.stop();
});

test("idle workers (idea-162 P0: never an input to an idle worker) and closed agents: nothing at any size", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-w", worker("rn-w"));
  r.agents.set("rn-closed", { ...lead("rn-closed"), status: "closed" });
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async () => assert.fail("no restart") });
  r.usage("rn-w", 900_000);
  r.usage("rn-closed", 900_000);
  await tick();
  assert.equal(r.sent.length, 0); // worker-context-guard.test.mjs covers the running-worker rungs
  assert.equal(r.created.length, 0);
  w.stop();
});

test("Root cause: a lead whose handoff-flagged/needs-you were pre-set by the browser still gets the nudge, once", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  const l = lead("rn-lead");
  l.labels["handoff-flagged"] = "1"; // what src/App.tsx used to write at 150k: this suppressed the nudge for good
  l.labels["needs-you"] = "Lead at 150k+ tokens: wrap up and hand off at a good stopping point";
  r.agents.set("rn-lead", l);
  const w = startTokenWatcher({ runner: r, rootDir });
  r.usage("rn-lead", 160_000);
  r.usage("rn-lead", 161_000);
  await tick();
  assert.deepEqual(r.sent, [], "Hub80: no 150k wrap-up nudge even if old handoff-flagged/needs-you were pre-set");
  assert.equal(r.agents.get("rn-lead").labels["handoff-nudged"], undefined);
  // idea-2821 rn-08e4ba642d0b: an unstamped flag (no needs-you-at) on a live lead is left for the retire / sweep clear (a
  // re-raise would look identical); the Desk never shows it meanwhile.
  assert.equal(r.agents.get("rn-lead").labels["needs-you"], "Lead at 150k+ tokens: wrap up and hand off at a good stopping point");
  w.stop();
});

test("buddy: the default performBrainstormRestart wiring restarts once (reason auto-token-limit) and never loops", async () => {
  const rootDir = makeRoot();
  writeFileSync(join(rootDir, "docs", "brainstorm", "l.md"), "# Brief\n\n## Open\n- x\n", "utf8");
  const { seedDefaultPack } = await import("../server/profiles.mjs");
  const { resetBrainstormRestartState } = await import("../server/brainstorm.mjs");
  const profilesPath = join(rootDir, "profiles.json");
  seedDefaultPack(profilesPath);
  resetBrainstormRestartState();
  const r = makeRunner();
  r.agents.set("rn-bud", buddy("rn-bud"));
  const creates = [];
  const updates = [];
  const agentClient = {
    async fetchAgents() { return []; },
    async createAgent(req) { creates.push(req); return { id: `bs-${creates.length}`, labels: req.labels }; },
    async updateAgent(id, patch) { updates.push({ id, patch }); if (id === "rn-bud" && patch.labels) r.agents.get(id).labels = { ...patch.labels }; },
    async archiveAgent() {},
    async cancelAgent() {},
  };
  const w = startTokenWatcher({ runner: r, rootDir, restartExtra: { agentClient, profilesPath, backstopDelayMs: 60_000 } });
  r.usage("rn-bud", 250_000);
  r.usage("rn-bud", 251_000);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(creates.length, 1, "exactly one replacement Buddy");
  assert.equal(creates[0].labels["vs.restart-reason"], "auto-token-limit");
  assert.equal(creates[0].labels["vs.restarted-from"], "rn-bud");
  // the restarted Buddy's next usage event (labels now carry vs.restarted-into) must not restart again
  r.usage("rn-bud", 252_000);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(creates.length, 1, "no restart loop");
  w.stop();
});

test("token-watch coordinator: a transient fetchAgent error is not 'dead' (confirmTakeover throws); only not-found reads as missing", async () => {
  const runner = makeRunner();
  const rootDir = makeRoot();
  runner.agents.set("rn-succ", { id: "rn-succ", title: "S", status: "idle", labels: { role: "lead", "vs.handoff-from": "rn-old" } });
  const realFetch = runner.fetchAgent.bind(runner);
  let mode = "transient";
  runner.fetchAgent = async (id) => {
    if (mode === "transient") throw new Error("socket hang up");
    if (mode === "missing") throw new Error("agent rn-succ not found");
    return realFetch(id);
  };
  const w = startTokenWatcher({ runner, rootDir });
  try {
    await assert.rejects(w.coordinator.confirmTakeover("rn-succ"), /socket hang up/);
    mode = "missing";
    const r = await w.coordinator.confirmTakeover("rn-succ");
    assert.equal(r.confirmed, false);
  } finally { w.stop(); }
});

// idea-353: the wrap-up notice must not cost an idle, watch-armed lead its own turn, and must never be dropped.
function idleAwareRunner(r, state) {
  r.sendAgentPrompt = async (id, text, opts) => {
    if (opts?.steerOnly) {
      if (state.running) {
        r.sent.push({ id, text, ...opts });
        return { delivered: true };
      }
      r.steerDrops = (r.steerDrops ?? 0) + 1;
      return { delivered: false, reason: "idle" };
    }
    r.sent.push({ id, text, ...opts });
  };
  return r;
}

// G1 (unit-buddy-midturn-restart): Usage's agy Buddy went 21k->158k in ONE turn and was restarted mid-reply 3x in 26 min.
// Warned at 80k already (the usual path); the jump-past-the-warn case is its own test below.
// K2b: agy compacts now (compact-step COMPACT_PROVIDERS), so the no-compaction G1 path is pinned on codex; the errored case stays agy.
const agyBuddy = (id, status = "running", provider = "codex") => ({ ...buddy(id), provider, status });

test("G1: a non-Claude Buddy over the cap mid-turn is NOT restarted until its turn ends, then exactly once", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-agy", agyBuddy("rn-agy"));
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (b) => { restarts.push(b); } });
  r.usage("rn-agy", 21_000);
  r.usage("rn-agy", 258_000);
  await tick();
  r.usage("rn-agy", 270_000); // still the same turn
  await tick();
  assert.equal(restarts.length, 0, "never restarted mid-turn");
  r.agents.get("rn-agy").status = "idle"; // the turn ends: the runner's idle upsert
  r.emit({ kind: "agent", agent: { ...r.agents.get("rn-agy"), labels: { ...r.agents.get("rn-agy").labels } } });
  await tick();
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0].agentId, "rn-agy");
  assert.equal(restarts[0].reason, "auto-token-limit");
  r.usage("rn-agy", 271_000);
  await tick();
  assert.equal(restarts.length, 1, "one restart per Buddy");
  w.stop();
});

test("G1: a stale idle snapshot does not restart a Buddy the runner reports running; its turn_ended does", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-agy", agyBuddy("rn-agy"));
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (b) => { restarts.push(b); } });
  const a = r.agents.get("rn-agy");
  a.lastUsage = { contextWindowUsedTokens: 260_000, inputTokens: 260_000 };
  r.emit({ kind: "agent", agent: { ...a, status: "idle", labels: { ...a.labels } } }); // replayed / lagging snapshot
  await tick();
  assert.equal(restarts.length, 0, "the runner's status now (running) wins over the snapshot");
  a.status = "idle";
  r.emit({ kind: "turn_ended", agentId: "rn-agy", turnId: "9", outcome: { kind: "completed" }, agent: { ...a, labels: { ...a.labels } } });
  await tick();
  assert.equal(restarts.length, 1, "the deferred restart runs at turn end without another usage event");
  w.stop();
});

test("G1: an errored (not running) non-Claude Buddy over the cap still restarts", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-agy", agyBuddy("rn-agy", "error", "antigravity-cli")); // K2b: a compacting provider too (no turn to compact in)
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (b) => { restarts.push(b); } });
  r.usage("rn-agy", 260_000);
  await tick();
  assert.equal(restarts.length, 1);
  w.stop();
});

test("K2b: an errored Claude Buddy over the cap restarts too (no turn to compact in; it used to wait in the compaction branch forever)", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-cle", agyBuddy("rn-cle", "error", "claude"));
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (b) => { restarts.push(b); } });
  r.usage("rn-cle", 260_000);
  await tick();
  assert.equal(restarts.length, 1);
  assert.equal(r.sent.filter((x) => x.text.startsWith("/compact")).length, 0);
  w.stop();
});

// K2b r1 (Review-Gemini + Review-Sonnet M1): the Buddy compaction gate is a deny-list (isDeadForCompact), like the lead's. A queued /
// starting / parked Buddy over the cap defers (no restart, no /compact) and compacts once idle; a lost / errored one restarts.
for (const provider of ["claude", "antigravity-cli"]) {
  for (const status of ["queued", "starting", "parked"]) {
    test(`K2b r1: a ${status} ${provider} Buddy over the cap defers (no restart, no /compact), then compacts once idle`, async () => {
      const rootDir = makeRoot();
      const r = makeRunner();
      r.agents.set("rn-b", agyBuddy("rn-b", status, provider));
      const restarts = [];
      const tries = [];
      const compactor = { run: async (a, o) => { tries.push({ status: a.status, cap: o.cap }); return { outcome: "ok" }; } };
      const w = startTokenWatcher({ runner: r, rootDir, compactor, restartBuddy: async (b) => { restarts.push(b); } });
      r.usage("rn-b", 160_000);
      await tick();
      assert.equal(restarts.length, 0, `a ${status} Buddy is never restarted (its queued turn would be lost)`);
      assert.equal(tries.length, 0, `nor compacted while ${status}`);
      assert.equal(r.sent.filter((x) => x.text.startsWith("/compact")).length, 0);
      r.agents.get("rn-b").status = "idle";
      r.usage("rn-b", 160_500);
      await tick();
      assert.deepEqual(tries, [{ status: "idle", cap: 150_000 }], "compacted once idle");
      assert.equal(restarts.length, 0, "a good compaction keeps the same id");
      w.stop();
    });
  }
  for (const [name, patch] of [["lost", { status: "idle", lost: true }], ["errored", { status: "error" }]]) {
    test(`K2b r1: a ${name} ${provider} Buddy over the cap restarts (no /compact: no turn to compact in)`, async () => {
      const rootDir = makeRoot();
      const r = makeRunner();
      r.agents.set("rn-b", { ...agyBuddy("rn-b", "idle", provider), ...patch });
      const restarts = [];
      const tries = [];
      const compactor = { run: async () => { tries.push(1); return { outcome: "ok" }; } };
      const w = startTokenWatcher({ runner: r, rootDir, compactor, restartBuddy: async (b) => { restarts.push(b); } });
      r.usage("rn-b", 260_000);
      await tick();
      assert.equal(tries.length, 0, `a ${name} Buddy is not compacted`);
      assert.equal(r.sent.filter((x) => x.text.startsWith("/compact")).length, 0);
      assert.equal(restarts.length, 1);
      w.stop();
    });
  }
}

test("G1: an unrelated turn_ended (no deferred restart) evaluates nothing", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-agy", agyBuddy("rn-agy", "idle"));
  r.agents.get("rn-agy").lastUsage = { contextWindowUsedTokens: 160_000, inputTokens: 160_000 };
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (b) => { restarts.push(b); } });
  const a = r.agents.get("rn-agy");
  r.emit({ kind: "turn_ended", agentId: "rn-agy", turnId: "1", outcome: { kind: "completed" }, agent: { ...a, labels: { ...a.labels } } });
  await tick();
  assert.equal(restarts.length, 0, "turn_ended alone only re-checks a Buddy whose restart is waiting");
  w.stop();
});

test("G1: a Claude Buddy already compacted once and still over the cap waits for its turn to end too (no second /compact)", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  const b = { ...buddy("rn-cl"), provider: "claude", status: "running" };
  b.labels = { ...b.labels, "vs.compacted-at": "2026-11-19T00:00:00Z" };
  r.agents.set("rn-cl", b);
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (x) => { restarts.push(x); } });
  r.usage("rn-cl", 260_000);
  await tick();
  assert.equal(restarts.length, 0);
  r.agents.get("rn-cl").status = "idle";
  r.usage("rn-cl", 260_500);
  await tick();
  assert.equal(restarts.length, 1);
  assert.equal(r.sent.filter((s) => s.text.startsWith("/compact")).length, 0);
  w.stop();
});

test("G1 R2: a non-compacting Buddy that jumps past the warn in ONE turn gets the brief nudge at turn end, then restarts after that brief turn", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  const b = { ...buddy("rn-agy"), provider: "codex", status: "running" };
  r.agents.set("rn-agy", b);
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (x) => { restarts.push(x); } });
  const snap = () => ({ ...r.agents.get("rn-agy"), labels: { ...r.agents.get("rn-agy").labels } });
  r.usage("rn-agy", 21_000);
  r.usage("rn-agy", 258_000); // same turn: 21k -> 258k, past auto-restart cap
  await tick();
  assert.equal(r.sent.length, 0, "no nudge into the running turn");
  assert.equal(restarts.length, 0);
  r.agents.get("rn-agy").status = "idle"; // the owner's turn ends
  r.emit({ kind: "agent", agent: snap() });
  r.emit({ kind: "turn_ended", agentId: "rn-agy", turnId: "1", outcome: { kind: "completed" }, agent: snap() });
  await tick();
  assert.equal(restarts.length, 1, "restarts once idle at 250k+ with no 80k warning");
  assert.equal(r.sent.length, 0, "no warning nudge");
  w.stop();
});

test("G1 R2: idle Buddy jumping straight to 250k+ restarts immediately with no warning nudge", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-agy", { ...buddy("rn-agy"), provider: "codex", status: "idle" });
  const restarts = [];
  const w = startTokenWatcher({ runner: r, rootDir, restartBuddy: async (x) => { restarts.push(x); } });
  r.usage("rn-agy", 260_000);
  await tick();
  assert.equal(r.sent.length, 0, "no warning nudge");
  assert.equal(restarts.length, 1);
  w.stop();
});

test("G2: an agy lead is measured in working tokens (meter minus the fixed preamble)", async () => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-agy-lead", { ...lead("rn-agy-lead"), provider: "antigravity-cli" });
  // K2b / idea-2880: agy compacts first; a failed compaction falls through to the nudge, so the stub pins the working-token gate.
  const tries = [];
  const compactor = { run: async (a, o) => { tries.push(o.cap); return { outcome: "failed", reason: "test" }; } };
  const w = startTokenWatcher({ runner: r, rootDir, compactor });
  r.usage("rn-agy-lead", LEAD_FLAG_DEFAULT + 10); // raw over the flag, working tokens under it: no nudge
  await tick();
  assert.equal(r.sent.length, 0, "agy lead under the preamble-adjusted flag is not nudged");
  assert.equal(tries.length, 0, "nor compacted");
  r.usage("rn-agy-lead", LEAD_FLAG_DEFAULT + PROVIDER_PREAMBLE_TOKENS["antigravity-cli"] + 10);
  await tick();
  assert.deepEqual(tries, [LEAD_FLAG_DEFAULT]);
  assert.deepEqual(r.sent, [], "Hub80: no 150k nudge even after failed compaction");
  w.stop();
});

test("G2: the non-Claude lead cap rules ride the successor prompt, claude's does not", () => {
  const base = { laneId: "x", nextOrd: 2, oldLead: { id: "a" }, trigger: "auto-250", packetPath: "p", summaryPath: "s", latestPlan: "l" };
  assert.ok(buildSuccessorPrompt({ ...base, provider: "antigravity-cli" }).includes(NON_CLAUDE_LEAD_CAP_RULES));
  assert.ok(!buildSuccessorPrompt({ ...base, provider: "claude" }).includes(NON_CLAUDE_LEAD_CAP_RULES));
});

test("G2 review M: the preamble subtraction never delays the 300k hard cap (raw meter)", async (t) => {
  const rootDir = makeRoot();
  const r = makeRunner();
  const agent = { ...lead("rn-agy-hard"), provider: "antigravity-cli" };
  Object.assign(agent, { wakeVersion: 1, wakeOrigins: [] });
  const tokens = LEAD_HARD_CAP_DEFAULT + 1; // raw over the cap, working tokens (265k) under it
  agent.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
  r.agents.set(agent.id, agent);
  const w = startTokenWatcher({ runner: r, rootDir, baseHome: join(rootDir, "home") });
  t.after(() => w.stop());
  await w.evaluate(agent);
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
});

test("stale work labels and unreadable scheduler data do not suppress context safeguards", async () => {
  for (const state of ["done", "blocked", "evidence-ready", "corrupt"]) {
    const rootDir = makeRoot(), baseHome = join(rootDir, "home");
    const { workId } = await createWork({ project: "t", lane: "l", kind: "deliver", state: state === "corrupt" ? "active" : state },
      { homeDir: baseHome, rootDir, appendLog: () => {} });
    if (state === "corrupt") writeFileSync(join(baseHome, "studio-scheduler", "state.json"), "{");
    const runner = makeRunner(), agent = lead("rn-stale");
    Object.assign(agent, { wakeVersion: 1, wakeOrigins: [] });
    agent.labels["vs.work-id"] = workId;
    runner.agents.set(agent.id, agent);
    const watcher = startTokenWatcher({ runner, rootDir, baseHome });
    try {
      agent.lastUsage = { contextWindowUsedTokens: LEAD_FLAG_DEFAULT, inputTokens: LEAD_FLAG_DEFAULT };
      await watcher.evaluate(agent);
      assert.deepEqual(runner.sent, [], `${state}: no 150k nudge`);
      const tokens = LEAD_HARD_CAP_DEFAULT + 1;
      agent.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      await watcher.evaluate(agent);
      assert.equal(runner.created[0]?.labels["vs.handoff-trigger"], "hard-300", state);
    } finally { watcher.stop(); }
  }
});

// idea-2910 r2 (H1): a capped lead sends no upserts of its own; losing its successor re-evaluates it (orphaned stamp cleared).
test("idea-2910 r2: removing a capped lead's successor re-evaluates the lead and clears the orphaned stamp", async (t) => {
  const rootDir = makeRoot();
  const r = makeRunner();
  r.agents.set("rn-lead", { ...lead("rn-lead"), lastUsage: { contextWindowUsedTokens: LEAD_FLAG_DEFAULT + 10, inputTokens: LEAD_FLAG_DEFAULT + 10 },
    labels: { ...lead("rn-lead").labels, "handoff-flagged": "1", "handoff-nudged": "1", "handoff-capped": "1" } });
  r.agents.set("rn-succ", { id: "rn-succ", title: "★ L2", status: "idle", cwd: "/x", labels: { role: "lead", team: "t", lane: "l", ord: "2", "vs.handoff-from": "rn-lead" } });
  const w = startTokenWatcher({ runner: r, rootDir, baseHome: join(rootDir, "home"), readEvents: () => [] });
  t.after(() => w.stop());
  r.emit({ kind: "roster", agents: [{ ...r.agents.get("rn-lead") }, { ...r.agents.get("rn-succ") }] });
  await tick();
  assert.equal(r.agents.get("rn-lead").labels["handoff-capped"], "1", "live successor: the stamp stands");
  r.agents.delete("rn-succ");
  r.emit({ kind: "remove", agentId: "rn-succ" });
  await tick();
  await tick();
  assert.equal(r.agents.get("rn-lead").labels["handoff-capped"], "", "no successor left: the orphaned stamp is cleared on the spot");
});

// ---- idea-2910 / 2911 r3 (Grok Tier A on 691c1412) ----

/** A claude cap in a temp capped-providers.json (the coordinator's default cap source), removed after the test. */
function capClaude(t) {
  const file = join(mkTmp(), "capped-providers.json");
  writeFileSync(file, JSON.stringify({ capped: { claude: { reason: "test cap", updatedAt: new Date().toISOString() } } }));
  const prev = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = file;
  t.after(() => { if (prev === undefined) delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH; else process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = prev; });
}
const cappedLead = (id, extra = {}) => ({ ...lead(id), provider: "claude", lastUsage: { contextWindowUsedTokens: LEAD_FLAG_DEFAULT + 10, inputTokens: LEAD_FLAG_DEFAULT + 10 },
  labels: { ...lead(id).labels, "handoff-flagged": "1", "handoff-capped": "1", ...extra } });
const runnerSucc = (from) => ({ id: "rn-succ", title: "★ L2", provider: "codex", status: "idle", cwd: "/x", labels: { role: "lead", team: "t", lane: "l", ord: "2", "vs.handoff-from": from } });

// M1: the successor is in the runner (not yet upserted into `live`); L2: a restart roster lists the capped lead before its
// successor. Neither may un-stamp the lead or mint a second successor. The control (no successor anywhere) proves the harness does
// spawn a capped successor, so the zero counts above it are not vacuous.
for (const [what, setupCase, expectCreated] of [
  ["M1: the successor is only in the runner roster (runner.listAgents), not in live", "runner", 0],
  ["L2: a restart roster lists the capped lead before its successor", "roster", 0],
  ["control: no successor anywhere -> one capped successor", "none", 1],
]) {
  test(`idea-2910 r3: ${what}`, async (t) => {
    capClaude(t);
    const rootDir = makeRoot();
    const r = makeRunner();
    r.listAgents = async () => [...r.agents.values()];
    r.agents.set("rn-lead", cappedLead("rn-lead"));
    if (setupCase !== "none") r.agents.set("rn-succ", runnerSucc("rn-lead"));
    const w = startTokenWatcher({ runner: r, rootDir, baseHome: join(rootDir, "home"), readEvents: () => [] });
    t.after(() => w.stop());
    const evaluate = t.mock.method(w.coordinator, "evaluateLead");
    if (setupCase === "roster") r.emit({ kind: "roster", agents: [{ ...r.agents.get("rn-lead") }, { ...r.agents.get("rn-succ") }] });
    else r.usage("rn-lead", LEAD_FLAG_DEFAULT + 10);
    await new Promise(setImmediate); // allow the fresh Lead read
    for (const c of evaluate.mock.calls) await c.result;
    await tick();
    assert.equal(r.created.length, expectCreated);
    assert.equal(r.agents.get("rn-lead").labels["handoff-capped"], "1");
    if (expectCreated) assert.equal(r.created[0].labels["vs.handoff-trigger"], "capped");
  });
}

// H1 (another process / a restart): a stamp claimed a moment ago by a spawn this process did not run is kept, and the lead (which
// sends no upserts of its own) is re-evaluated once the claim window is up, so a stamp whose spawn really died is recovered.
test("idea-2910 r3: a fresh stamp claimed elsewhere is kept, then re-checked by token-watch when the claim window ends", async (t) => {
  capClaude(t);
  const rootDir = makeRoot();
  const r = makeRunner();
  r.listAgents = async () => [...r.agents.values()];
  r.agents.set("rn-lead", cappedLead("rn-lead", { "handoff-capped-at": new Date(Date.now() - (10 * 60_000 - 300)).toISOString() }));
  const w = startTokenWatcher({ runner: r, rootDir, baseHome: join(rootDir, "home"), readEvents: () => [] });
  t.after(() => w.stop());
  r.usage("rn-lead", LEAD_FLAG_DEFAULT + 10);
  await tick();
  assert.equal(r.created.length, 0, "inside the claim window: the other spawn may still create");
  assert.equal(r.agents.get("rn-lead").labels["handoff-capped"], "1");
  await new Promise((res) => setTimeout(res, 1600)); // recheckInMs = window left (~0.3 s) + 1 s
  await tick();
  assert.equal(r.created.length, 1, "re-checked past the window: orphaned stamp recovered with one successor");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "capped");
});

// idea-3040: Mod33 (Claude lead in a one-chat pilot lane) reached 317k with 0 compactions and no 300k hard cap because
// token-watch passed role:"lead" to isWorkWakeBlocked, which treats one-chat leads as paused/asleep.
test("idea-3040: one-chat pilot Claude lead still compacts at 150k and hard-caps at 300k, while asleep Squad still skips", async (t) => {
  const rootDir = mkTmp();
  const teamsJson = JSON.stringify({
    teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L", controller: "one-chat" }] }],
  });
  writeFileSync(join(rootDir, "teams.json"), teamsJson);
  // Sanity: classic lead wakes are still blocked for one-chat in studio-scheduler (non-vacuous check).
  assert.equal(isWorkWakeBlocked({ project: "t", lane: "l", role: "lead" }, { rootDir, homeDir: rootDir }), true);

  const r = makeRunner();
  const compacted = [];
  const compactor = {
    run: async (a, opts) => {
      compacted.push({ id: a.id, cap: opts.cap });
      return { outcome: "ok", after: 12_000 };
    },
  };
  const w = startTokenWatcher({ runner: r, rootDir, baseHome: rootDir, compactor });
  t.after(() => w.stop());

  // 1) Idle Claude lead in one-chat lane crossing 150k: must compact, not skip as asleep.
  const mod33 = {
    wakeVersion: 1, wakeOrigins: [],
    id: "rn-mod33",
    title: "★ Mod33",
    provider: "claude",
    status: "idle",
    cwd: "/x",
    labels: { role: "lead", team: "t", lane: "l", ord: "33" },
    lastUsage: { contextWindowUsedTokens: LEAD_FLAG_DEFAULT + 10, inputTokens: LEAD_FLAG_DEFAULT + 10 },
  };
  r.agents.set(mod33.id, mod33);
  const res150 = await w.evaluate(mod33);
  assert.equal(res150.asleep, undefined);
  assert.equal(res150.result?.stage, "compact");
  assert.equal(res150.result?.triggered, true);
  assert.deepEqual(compacted, [{ id: "rn-mod33", cap: LEAD_FLAG_DEFAULT }]);

  // 2) Running Claude lead in one-chat lane at 317k (past 300k hard cap): must fire hard-300 forced handoff.
  const mod33Over = {
    ...mod33,
    status: "running",
    lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 17_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 17_000 },
  };
  r.agents.set(mod33Over.id, mod33Over);
  const res317 = await w.evaluate(mod33Over);
  assert.equal(res317.asleep, undefined);
  assert.equal(res317.result?.stage, "hard-300");
  assert.equal(res317.result?.triggered, true);
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");

  // 3) An actually asleep Squad still skips the one-chat lead.
  const asleepRoot = mkTmp();
  writeFileSync(join(asleepRoot, "teams.json"), JSON.stringify({
    folders: [{ name: "ZZZ", asleep: true }],
    teams: [{ id: "t", name: "T", folder: "ZZZ", lanes: [{ id: "l", name: "L", controller: "one-chat" }] }],
  }));
  const wAsleep = startTokenWatcher({ runner: makeRunner(), rootDir: asleepRoot, baseHome: asleepRoot, compactor });
  t.after(() => wAsleep.stop());
  const resAsleep = await wAsleep.evaluate(mod33Over);
  assert.equal(resAsleep.role, "skip");
  assert.equal(resAsleep.asleep, true);
});

// idea-3051: 80-turn lead rotation works for both classic and one-chat pilot leads (respecting idle/packet guards and
// never double-triggering), while workers and Buddies at >= 80 turns are untouched.
test("r5 M5: turn-count rotation is removed — classic and one-chat leads at 80+ turns never rotate", async (t) => {
  const prevTurns = process.env.VS_LEAD_TURN_HANDOFF;
  process.env.VS_LEAD_TURN_HANDOFF = "80";
  t.after(() => {
    if (prevTurns === undefined) delete process.env.VS_LEAD_TURN_HANDOFF;
    else process.env.VS_LEAD_TURN_HANDOFF = prevTurns;
  });
  const root = makeRoot();
  const r = makeRunner();
  const lead1 = {
    wakeVersion: 1, wakeOrigins: [],
    ...lead("rn-classic-lead"),
    status: "idle",
    turns: 120,
    lastUsage: { contextWindowUsedTokens: 40_000, inputTokens: 40_000 },
  };
  r.agents.set(lead1.id, lead1);
  const w = startTokenWatcher({ runner: r, rootDir: root, baseHome: join(root, "home") });
  t.after(() => w.stop());
  const out = await w.evaluate(lead1);
  assert.equal(out.result?.stage, "none");
  assert.equal(r.sent.length, 0);
  assert.equal(r.created.length, 0);
});

test("idea-3051: workers and Buddies at >= 80 turns with low tokens are NOT rotated or restarted", async (t) => {
  const rootDir = makeRoot();
  const r = makeRunner();
  const restarts = [];
  const w = startTokenWatcher({
    runner: r,
    rootDir,
    baseHome: join(rootDir, "home"),
    restartBuddy: async (body) => { restarts.push(body); },
  });
  t.after(() => w.stop());

  const bud = {
    wakeVersion: 1, wakeOrigins: [],
    ...buddy("rn-buddy-80"),
    status: "idle",
    turns: 120,
    lastUsage: { contextWindowUsedTokens: 20_000, inputTokens: 20_000 },
  };
  const work = {
    id: "rn-worker-80",
    title: "Worker 80",
    provider: "claude",
    status: "idle",
    cwd: "/x",
    turns: 120,
    labels: { role: "worker", team: "t", lane: "l", "vs.parent": "rn-lead" },
    lastUsage: { contextWindowUsedTokens: 20_000, inputTokens: 20_000 },
  };
  r.agents.set(bud.id, bud);
  r.agents.set(work.id, work);

  await w.evaluate(bud);
  await w.evaluate(work);
  assert.equal(restarts.length, 0, "Buddy is unaffected by lead turn-rotation threshold");
  assert.equal(r.sent.length, 0, "no nudge sent to Buddy or worker");
  assert.equal(r.created.length, 0, "no successor spawned for Buddy or worker");
});

test("w21-restart-retry: cooldown-active clears restarted mark, does not loop during cooldown, and retries once idle after cooldown", async (t) => {
  const rootDir = makeRoot();
  const r = makeRunner();
  const calls = [];
  let inCooldown = true;
  const w = startTokenWatcher({
    runner: r,
    rootDir,
    baseHome: join(rootDir, "home"),
    restartBuddy: async (body) => {
      calls.push(body.agentId);
      if (inCooldown) return { ok: true, skipped: true, reason: "cooldown-active", retryAfterMs: 60 };
      return { ok: true, newAgentId: "rn-buddy-next" };
    },
  });
  t.after(() => w.stop());

  const b = { ...buddy("rn-buddy-cd"), labels: { role: "brainstorm", team: "t", lane: "l" } };
  r.agents.set(b.id, b);

  // Over cap during cooldown -> skipped, mark cleared, timer armed.
  r.usage(b.id, 260_000);
  await tick();
  assert.equal(calls.length, 1);

  // Additional usage events during the cooldown must NOT loop restartBuddy.
  r.usage(b.id, 265_000);
  r.usage(b.id, 270_000);
  await tick();
  assert.equal(calls.length, 1, "must not loop restartBuddy while cooldown timer is armed");

  // Cooldown ends while Buddy is idle with NO new usage event -> timer retries once and succeeds.
  inCooldown = false;
  await new Promise((res) => setTimeout(res, 160));
  assert.equal(calls.length, 2, "timer must retry once cooldown ends even with no new usage event");

  // Extra usage after successful restart must NOT restart twice.
  r.usage(b.id, 280_000);
  await tick();
  assert.equal(calls.length, 2, "must not restart twice after retry succeeds");
});

test("w21-restart-retry: cooldown retry timer does not restart archived, replaced, asleep, mid-turn, or stopped Buddies", async (t) => {
  const rootDir = makeRoot();

  // 1) Archived before cooldown ends
  {
    const r = makeRunner();
    const calls = [];
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartBuddy: async () => {
        calls.push(1);
        return { ok: true, skipped: true, reason: "cooldown-active", retryAfterMs: 40 };
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-arch"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    b.archivedAt = new Date().toISOString();
    r.emit({ kind: "agent", agent: { ...b } });
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 1, "archived Buddy must not be retried");
  }

  // 2) Replaced (vs.restarted-into) before cooldown ends
  {
    const r = makeRunner();
    const calls = [];
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartBuddy: async () => {
        calls.push(1);
        return { ok: true, skipped: true, reason: "cooldown-active", retryAfterMs: 40 };
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-repl"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    b.labels["vs.restarted-into"] = "rn-b-new";
    b.labels.role = "former-brainstorm";
    r.emit({ kind: "agent", agent: { ...b, labels: { ...b.labels } } });
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 1, "replaced Buddy must not be retried");
  }

  // 3) Put to sleep before cooldown ends
  {
    const r = makeRunner();
    const calls = [];
    let asleep = false;
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      isAsleep: () => asleep,
      restartBuddy: async () => {
        calls.push(1);
        return { ok: true, skipped: true, reason: "cooldown-active", retryAfterMs: 40 };
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-sleep"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    asleep = true;
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 1, "asleep Buddy must not be retried");
  }

  // 4) Mid-turn when cooldown ends: deferred until turn_ended, then restarted
  {
    const r = makeRunner();
    const calls = [];
    let inCooldown = true;
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartBuddy: async () => {
        calls.push(1);
        if (inCooldown) return { ok: true, skipped: true, reason: "cooldown-active", retryAfterMs: 40 };
        return { ok: true, newAgentId: "rn-b-mt-next" };
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-mt"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    inCooldown = false;
    b.status = "running";
    r.emit({ kind: "agent", agent: { ...b } });
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 1, "mid-turn Buddy must not be restarted when cooldown ends");
    b.status = "idle";
    r.emit({ kind: "turn_ended", agentId: b.id, agent: { ...b } });
    await tick();
    assert.equal(calls.length, 2, "deferred mid-turn Buddy restarts once turn_ended arrives");
  }

  // 5) Shutdown clears timer
  {
    const r = makeRunner();
    const calls = [];
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartBuddy: async () => {
        calls.push(1);
        return { ok: true, skipped: true, reason: "cooldown-active", retryAfterMs: 40 };
      },
    });
    const b = { ...buddy("rn-b-stop"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    w.stop();
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 1, "shutdown must clear cooldown retry timer");
  }
});

test("w21-restart-lows (1): restartBuddy throw or ok:false retries once after backoff, then stops with one visible warning", async (t) => {
  const rootDir = makeRoot();

  // Case A: throws once, succeeds on the single retry
  {
    const r = makeRunner();
    const calls = [];
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartRetryMs: 40,
      restartBuddy: async (body) => {
        calls.push(body.agentId);
        if (calls.length === 1) throw new Error("transient runner error");
        return { ok: true, newAgentId: "rn-b-ok" };
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-throw-ok"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 2, "must retry once after throw");
    r.usage(b.id, 270_000);
    await tick();
    assert.equal(calls.length, 2, "must not restart again after retry succeeds");
  }

  // Case B: returns ok:false twice -> retries ONCE, then stops and logs one visible warning
  {
    const r = makeRunner();
    const calls = [];
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(" "));
    t.after(() => { console.warn = origWarn; });
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartRetryMs: 40,
      restartBuddy: async (body) => {
        calls.push(body.agentId);
        return { ok: false, reason: "agent-list-unavailable", error: "runner busy" };
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-fail2"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 2, "must retry once after ok:false");
    r.usage(b.id, 275_000);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(calls.length, 2, "must stop after the single retry");
    const retryWarns = warns.filter((m) => m.includes("rn-b-fail2") && /failed after retry/i.test(m));
    assert.equal(retryWarns.length, 1, `expected exactly one visible failure warning, got: ${JSON.stringify(warns)}`);
  }
});

test("w21-restart-lows (1): retry does not duplicate when Buddy is replaced/archived or restart partly succeeded", async (t) => {
  const rootDir = makeRoot();

  // Case A: partial success (returns ok:false with newAgentId) -> treated as done, no retry
  {
    const r = makeRunner();
    const calls = [];
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartRetryMs: 40,
      restartBuddy: async (body) => {
        calls.push(body.agentId);
        return { ok: false, newAgentId: "rn-b-partial-new", error: "retire log failed" };
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-partial"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 1, "partial restart with newAgentId must be treated as done (no retry)");
  }

  // Case B: another live Buddy appears for the same lane before backoff elapses -> no retry
  {
    const r = makeRunner();
    const calls = [];
    const w = startTokenWatcher({
      runner: r,
      rootDir,
      baseHome: join(rootDir, "home"),
      restartRetryMs: 50,
      restartBuddy: async (body) => {
        calls.push(body.agentId);
        throw new Error("boom");
      },
    });
    t.after(() => w.stop());
    const b = { ...buddy("rn-b-dup1"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(b.id, b);
    r.usage(b.id, 260_000);
    await tick();
    assert.equal(calls.length, 1);
    const other = { ...buddy("rn-b-dup2"), labels: { role: "brainstorm", team: "t", lane: "l" } };
    r.agents.set(other.id, other);
    r.emit({ kind: "agent", agent: { ...other } });
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(calls.length, 1, "must not retry when another live Buddy already owns the lane");
  }
});

for (const [name, fields] of Object.entries({
  plan: { permissionMode: "plan" },
  steered: { wakeOrigins: [{ id: "rn-review", role: "worker", profile: "Review", readOnlySpawn: true }] },
  incomplete: { wakeVersion: undefined },
})) test(`r9 token watcher refuses ${name} Lead and Buddy automation`, async t => {
  const runner = makeRunner(), rootDir = makeRoot();
  const restartBuddy = t.mock.fn(async () => ({ ok: true }));
  const w = startTokenWatcher({ runner, rootDir, baseHome: join(rootDir, "home"), restartBuddy });
  t.after(() => w.stop());
  for (const a of [lead("rn-capped"), buddy("rn-buddy")]) {
    const agent = { wakeVersion: 1, wakeOrigins: [], ...a, ...fields, provider: "codex", lastUsage: { contextWindowUsedTokens: 310000 } };
    runner.agents.set(a.id, agent);
    await w.evaluate(agent);
  }
  assert.deepEqual([runner.created.length, restartBuddy.mock.callCount(), runner.sent.length], [0, 0, 0]);
});

test("r9 token watcher retains a restricted turn edge even with a clean next snapshot", async t => {
  const runner = makeRunner();
  const coordinator = { evaluateLead: t.mock.fn(), recordAutoCompact: t.mock.fn() };
  const watcher = startTokenWatcher({ runner, coordinator, isAsleep: () => false });
  t.after(watcher.stop);
  const agent = { ...lead("rn-edge"), wakeVersion: 1, wakeOrigins: [] };
  runner.emit({ kind: "turn_ended", agentId: agent.id, agent,
    wakeVersion: 1, wakeOrigins: [{ id: "rn-review", readOnlySpawn: true }] });
  await tick();
  runner.emit({ kind: "timeline", type: "compacted", trigger: "auto", agentId: agent.id });
  await tick();
  assert.deepEqual([coordinator.evaluateLead.mock.callCount(), coordinator.recordAutoCompact.mock.callCount()], [0, 0]);
});

test("r9 token watcher refuses missing, mismatched and incomplete Buddy refreshes", async t => {
  const current = { ...buddy("rn-b"), wakeVersion: 1, wakeOrigins: [] };
  for (const fresh of [null, { ...current, id: "rn-other" }, { ...current, wakeVersion: undefined }, { ...current, modeId: "plan" }]) {
    const runner = makeRunner();
    runner.fetchAgent = async () => ({ agent: fresh });
    const restartBuddy = t.mock.fn();
    const watcher = startTokenWatcher({ runner, restartBuddy, isAsleep: () => false });
    t.after(watcher.stop);
    await watcher.evaluate({ ...current, provider: "codex", lastUsage: { contextWindowUsedTokens: 310000 } });
    assert.equal(restartBuddy.mock.callCount(), 0);
  }
});

const reviewSteer = { wakeVersion: 1, wakeOrigins: [{ id: "rn-review", role: "worker", profile: "Review", readOnlySpawn: true }] };

for (const edge of ["hard cap", "failed compact", "claim"]) {
  test(`r10 running ACP Lead rechecks Review steer on ${edge}`, async t => {
    const runner = makeRunner(), rootDir = makeRoot();
    const id = "rn-running";
    const row = { ...lead(id), status: "running", provider: "codex", modeId: "auto",
      lastUsage: { contextWindowUsedTokens: 310000 } };
    runner.agents.set(id, row);
    const claim = edge === "claim";
    const watcher = startTokenWatcher({ runner, rootDir, baseHome: join(rootDir, "home"),
      hardCapCompactWaitMs: 100, ...(claim ? { coordinator: {
        evaluateLead: async () => ({ claimPending: true, recheckInMs: 1 }),
      } } : {}) });
    t.after(watcher.stop);
    const evaluate = t.mock.method(watcher.coordinator, "evaluateLead");
    const compact = { kind: "timeline", type: "compacting", agentId: id };
    if (!claim) runner.emit({ ...compact, active: true });
    runner.emit({ kind: "agent", agent: row });
    await tick();
    assert.equal((await evaluate.mock.calls[0].result)[claim ? "claimPending" : "hardCapWaiting"], true);
    // ACP input changes the runner snapshot without another running upsert.
    runner.agents.set(id, { ...row, ...reviewSteer });
    if (edge === "failed compact") runner.emit({ ...compact, active: false, result: "failed" });
    await new Promise(resolve => setTimeout(resolve, claim ? 1150 : 250));
    assert.equal(runner.created.length, 0);
    assert.equal(evaluate.mock.callCount(), 1);
  });
}

test("r10 Lead handoff rechecks the source after claiming the hard cap", async t => {
  const runner = makeRunner(), rootDir = makeRoot();
  const row = { ...lead("rn-race"), wakeVersion: 1, wakeOrigins: [], lastUsage: { contextWindowUsedTokens: 310000 } };
  runner.agents.set(row.id, row);
  const update = runner.updateLabelsIf;
  runner.updateLabelsIf = async (...args) => {
    const result = await update(...args);
    runner.agents.set(row.id, { ...row, ...reviewSteer });
    return result;
  };
  const watcher = startTokenWatcher({ runner, rootDir, baseHome: join(rootDir, "home") });
  t.after(watcher.stop);
  await assert.rejects(watcher.evaluate(row), /Lead automation source no longer authorized/);
  assert.deepEqual(runner.agents.get(row.id).wakeOrigins, reviewSteer.wakeOrigins);
  assert.equal(runner.created.length, 0);
});

test("r11 Buddy compaction checks the fresh source below restart cap", async t => {
  const current = { ...buddy("rn-b"), provider: "claude", wakeVersion: 1, wakeOrigins: [],
    lastUsage: { contextWindowUsedTokens: 160000 } };
  for (const fresh of [null, { ...current, modeId: "plan" }, current]) {
    const runner = makeRunner();
    runner.fetchAgent = async () => ({ agent: fresh });
    const compactor = { run: t.mock.fn(async () => ({ outcome: "ok" })) };
    const watcher = startTokenWatcher({ runner, compactor, isAsleep: () => false });
    t.after(watcher.stop);
    await watcher.evaluate(current);
    assert.equal(compactor.run.mock.callCount(), fresh === current ? 1 : 0);
  }
});
