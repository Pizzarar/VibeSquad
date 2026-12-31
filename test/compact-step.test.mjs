import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as flushEvents } from "node:timers/promises";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { createCompactor, compactSpendFromLog, compactSummaryFromLog, canCompact, compactCommand, COMPACTED_AT_LABEL, COMPACT_ATTEMPT_ID_LABEL, COMPACT_TIMEOUT_MS, BUDDY_COMPACT_FOCUS, LEAD_COMPACT_FOCUS } from "../server/compact-step.mjs";
import { COMPACT_COUNT_LABEL, compactNotAttempted, createCrossingTracker } from "../server/compact-crossing.mjs";
import { LEAD_FLAG_DEFAULT, LEAD_HARD_CAP_DEFAULT } from "../server/lead-handoff.mjs";

test("compact commands honor a new provider's registry capability", () => {
  const registry = { acme: { compact: { focus: true, aliases: ["acme-cli"] } }, other: {} };
  assert.equal(canCompact({ provider: "acme-cli" }, registry), true);
  assert.equal(compactCommand({ provider: "acme" }, "keep context", registry), "/compact keep context");
  assert.equal(canCompact({ provider: "other" }, registry), false);
});

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });

/** Fake runner. `mode` decides what a `/compact` turn does: ok | over | timeout | fail. */
function makeRunner(mode = "ok") {
  const agents = new Map();
  const sent = [];
  const created = [];
  const listeners = new Set();
  let seq = 0;
  const runner = {
    mode, agents, sent, created,
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    emit(ev) { for (const l of listeners) l(ev); },
    async updateAgent(id, { labels }) { const a = agents.get(id); if (a && labels) a.labels = { ...a.labels, ...labels }; }, // runner fold: key-by-key merge
    async sendAgentPrompt(id, text, opts) {
      sent.push({ id, text, ...opts });
      if (!text.startsWith("/compact")) return;
      if (runner.mode === "fail") throw new Error("runner down");
      if (runner.mode === "timeout") return;
      const a = agents.get(id);
      const after = runner.mode === "ok" ? 40_000 : a.lastUsage.contextWindowUsedTokens;
      setTimeout(() => {
        runner.emit({ kind: "timeline", agentId: id, seq: ++seq, type: "compacted" });
        // The compactor reads the new meter through fetchAgent.
        a.lastUsage = { contextWindowUsedTokens: after, inputTokens: after };
      }, 5);
    },
    async createAgent(p) {
      const id = `rn-new${created.length}`;
      created.push({ id, ...p });
      agents.set(id, { id, provider: "claude", title: p.config?.title ?? id, labels: p.labels, status: "idle" });
      return { id, labels: p.labels, status: "idle" };
    },
    async fetchAgent(id) { return { agent: agents.get(id) }; },
    async deleteHeartbeat() {},
    setUsage(id, tokens) {
      const a = agents.get(id);
      a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      return { ...a, labels: { ...a.labels } };
    },
    usage(id, tokens) {
      this.emit({ kind: "agent", agent: this.setUsage(id, tokens) });
    },
  };
  return runner;
}

function setup(mode) {
  const dir = mkdtempSync(join(tmpdir(), "vs-compact-step-")); tmpDirs.push(dir);
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }] }));
  process.env.VIBESQUAD_ROOT = dir;
  process.env.VIBESQUAD_HOME = join(dir, "home");
  const r = makeRunner(mode);
  const compactor = createCompactor({
    runner: r, timeoutMs: 120, settleMs: 40,
    log: ({ agent, text, teamId, laneId }) => appendVsLogEntry({ teamId, laneId, agent, type: "metric", text }),
  });
  const restarts = [];
  const watch = () => startTokenWatcher({ runner: r, rootDir: dir, baseHome: join(dir, "home"), compactor, compactCrossing: createCrossingTracker(), restartBuddy: async (b) => { restarts.push(b); } });
  const laneLog = () => { const p = join(dir, "home", "logs", "t--l.jsonl"); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
  return { dir, r, compactor, restarts, watch, laneLog };
}

const buddy = (id, provider = "claude") => ({ wakeVersion: 1, wakeOrigins: [], id, provider, title: "Buddy", status: "idle", labels: { role: "brainstorm", team: "t", lane: "l" } });
const lead = (id, provider = "claude") => ({ wakeVersion: 1, wakeOrigins: [], id, provider, title: "★ L1", status: "idle", cwd: "/x", labels: { role: "lead", team: "t", lane: "l", ord: "1" } });
const compacts = (r) => r.sent.filter((s) => s.text.startsWith("/compact"));

test("buddy: compaction under the cap -> no restart, same id, outcome in its own lane log", async (t) => {
  const { r, restarts, watch, laneLog } = setup("ok");
  r.agents.set("rn-b", buddy("rn-b"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 151_000));
  assert.equal(restarts.length, 0);
  assert.deepEqual(compacts(r).map((s) => s.text), [`/compact ${BUDDY_COMPACT_FOCUS}`]);
  assert.equal(compacts(r)[0].serverPing, true);
  assert.ok(r.agents.get("rn-b").labels[COMPACTED_AT_LABEL]);
  assert.match(laneLog(), /compact-step buddy agent=rn-b outcome=ok before=151000 after=40000/);
});

test("buddy: still over the cap after compaction -> does NOT restart below 250k", async (t) => {
  const { r, restarts, watch, laneLog } = setup("over");
  r.agents.set("rn-b", buddy("rn-b"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 160_000));
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0, "r5 H3: never restart below 250k");
  assert.match(laneLog(), /outcome=still-over/);
});

test("buddy: compaction timeout -> does NOT restart below 250k", async (t) => {
  const { r, restarts, watch, laneLog } = setup("timeout");
  r.agents.set("rn-b", buddy("rn-b"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 160_000));
  assert.equal(restarts.length, 0, "r5 H3: never restart below 250k");
  assert.match(laneLog(), /outcome=timeout/);
});

test("buddy: a failed send -> does NOT restart below 250k", async (t) => {
  const { r, restarts, watch, laneLog } = setup("fail");
  r.agents.set("rn-b", buddy("rn-b"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 160_000));
  assert.match(laneLog(), /outcome=failed .* reason=send/);
  assert.equal(restarts.length, 0, "r5 H3: never restart below 250k");
});

test("providers without a working /compact (codex / opencode): no /compact, no restart below 250k", async (t) => {
  const { r, restarts, watch } = setup("ok");
  r.agents.set("rn-b", buddy("rn-b", "codex"));
  r.agents.set("rn-l", lead("rn-l", "opencode"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 160_000));
  await w.evaluate(r.setUsage("rn-l", LEAD_FLAG_DEFAULT + 5));
  assert.equal(compacts(r).length, 0);
  assert.equal(restarts.length, 0, "r5 H3: no restart below 250k");
  assert.deepEqual(r.sent.map((s) => s.text), [], "Hub80: no 150k wrap-up nudge for no-compact lead");
});

// ---- K2b (docs/lanes/perfection/K2B.md): agy compacts in place with a bare /compact ----

test("K2b agy Buddy over the cap: bare /compact (no focus), compacted -> no restart, same id", async (t) => {
  const { r, restarts, watch, laneLog } = setup("ok");
  r.agents.set("rn-ab", buddy("rn-ab", "antigravity-cli"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-ab", 160_000));
  assert.deepEqual(compacts(r).map((s) => s.text), ["/compact"]);
  assert.equal(restarts.length, 0);
  assert.match(laneLog(), /compact-step buddy agent=rn-ab outcome=ok before=160000 after=40000/);
});

test("K2b agy Buddy: second crossing without a drop under the re-arm line -> no immediate 2nd /compact, no restart below 250k", async (t) => {
  const { r, restarts, watch } = setup("ok");
  r.agents.set("rn-ab", buddy("rn-ab", "agy")); // alias spelling
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-ab", 151_000));
  await w.evaluate(r.setUsage("rn-ab", 140_000));
  await w.evaluate(r.setUsage("rn-ab", 152_000));
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0, "r5 H3: never restart below 250k");
});

test("K2b agy Buddy still over after /compact (meter not lowered) -> does NOT restart below 250k", async (t) => {
  const { r, restarts, watch } = setup("over");
  r.agents.set("rn-ab", buddy("rn-ab", "antigravity-cli"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-ab", 160_000));
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0, "r5 H3: never restart below 250k");
});

test("K2b agy Buddy busy (runner says running): no /compact, no restart, compacted at the next idle", async (t) => {
  const { r, compactor, restarts, watch } = setup("ok");
  r.agents.set("rn-ab", buddy("rn-ab", "antigravity-cli"));
  const realFetch = r.fetchAgent;
  let busy = true;
  r.fetchAgent = async (id) => ({ agent: { ...(await realFetch(id)).agent, ...(busy && id === "rn-ab" ? { status: "running" } : {}) } });
  const w = watch();
  t.after(() => w.stop());
  const run = t.mock.method(compactor, "run");
  await w.evaluate(r.setUsage("rn-ab", 160_000)); // snapshot idle, runner running (C1)
  assert.equal(compacts(r).length, 0);
  assert.equal(restarts.length, 0);
  busy = false;
  r.emit({ kind: "turn_ended", agentId: "rn-ab", agent: { ...r.agents.get("rn-ab") } });
  await flushEvents();
  assert.equal(run.mock.callCount(), 1);
  assert.equal((await run.mock.calls[0].result).outcome, "ok");
  await flushEvents(); // Let the watcher finish handling the compactor result.
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0);
});

test("K2b agy lead past the soft flag: bare /compact, compacted -> no nudge, no handoff", async () => {
  const { r, watch, laneLog } = setup("ok");
  r.agents.set("rn-al", lead("rn-al", "antigravity-cli"));
  const w = watch();
  r.usage("rn-al", LEAD_FLAG_DEFAULT + 35_000 + 5); // G2: agy working tokens = meter - 35k preamble
  await tick(300);
  assert.deepEqual(r.sent.map((s) => s.text), ["/compact"]);
  assert.equal(r.created.length, 0);
  assert.match(laneLog(), /compact-step lead agent=rn-al outcome=ok/);
  w.stop();
});

test("K2b agy lead past the hard cap: forced handoff at once, no compaction first", async (t) => {
  const { r, watch } = setup("ok");
  const agent = lead("rn-al", "antigravity-cli");
  const tokens = LEAD_HARD_CAP_DEFAULT + 1;
  agent.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
  r.agents.set(agent.id, agent);
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(agent);
  assert.equal(compacts(r).length, 0);
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
});

test("second crossing without a drop under the re-arm line: no immediate second compaction, no restart below 250k", async (t) => {
  const { r, restarts, watch } = setup("ok");
  r.agents.set("rn-b", buddy("rn-b"));
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 151_000));
  assert.equal(restarts.length, 0);
  await w.evaluate(r.setUsage("rn-b", 140_000)); // K2c: above 90% of the cap (135k) -> not re-armed
  await w.evaluate(r.setUsage("rn-b", 152_000)); // grew back over the cap
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0, "r5 H3: never restart below 250k");
  // a restarted server (empty memory) still honours the label
  const c2 = createCompactor({ runner: r });
  assert.equal((await c2.run(r.agents.get("rn-b"), { focus: "x", cap: 1 })).reason, "already-compacted");
});

test("buddy mid-turn is not compacted; it waits for idle", async (t) => {
  const { r, restarts, watch } = setup("ok");
  r.agents.set("rn-b", { ...buddy("rn-b"), status: "running" });
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 160_000));
  assert.equal(compacts(r).length, 0);
  assert.equal(restarts.length, 0);
  r.agents.get("rn-b").status = "idle";
  await w.evaluate(r.setUsage("rn-b", 160_001));
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0);
});

test("buddy that jumped past 150k: compacts immediately without sending a warning nudge", async (t) => {
  const { r, restarts, watch } = setup("ok");
  const b = buddy("rn-b");
  r.agents.set("rn-b", b);
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-b", 160_000));
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0);
  assert.ok(!r.sent.some((s) => s.text.includes("warn threshold")), "no 80k warning nudge");
});

test("lead: compacted under the soft flag -> no nudge, no handoff, same id", async () => {
  const { r, watch, laneLog } = setup("ok");
  r.agents.set("rn-l", lead("rn-l"));
  const w = watch();
  r.usage("rn-l", LEAD_FLAG_DEFAULT + 5);
  await tick(250);
  assert.deepEqual(r.sent.map((s) => s.text), [`/compact ${LEAD_COMPACT_FOCUS}`]);
  assert.equal(r.created.length, 0);
  assert.match(laneLog(), /compact-step lead agent=rn-l outcome=ok/);
  w.stop();
});

test("lead: still over / timeout -> no 150k soft nudge; lead keeps working", async () => {
  for (const mode of ["over", "timeout"]) {
    const { r, watch } = setup(mode);
    r.agents.set("rn-l", lead("rn-l"));
    const w = watch();
    r.usage("rn-l", LEAD_FLAG_DEFAULT + 5);
    await tick(500);
    assert.deepEqual(r.sent.map((s) => s.text), [`/compact ${LEAD_COMPACT_FOCUS}`], mode);
    assert.equal(r.created.length, 0, mode);
    w.stop();
  }
});

test("lead: past the hard cap -> forced handoff at once, no compaction attempt first (K2c)", async (t) => {
  const { r, watch } = setup("ok");
  const agent = lead("rn-l");
  const tokens = LEAD_HARD_CAP_DEFAULT + 1;
  agent.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
  r.agents.set(agent.id, agent);
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(agent);
  assert.equal(compacts(r).length, 0);
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
});

for (const [label, extra] of [["errored", { status: "error" }], ["lost", { status: "idle", lost: true }]]) {
  test(`K2b lead ${label} past the soft flag: no /compact, no stamp, no 150k nudge`, async () => {
    const { r, watch } = setup("ok");
    r.agents.set("rn-le", { ...lead("rn-le"), ...extra });
    const w = watch();
    r.usage("rn-le", LEAD_FLAG_DEFAULT + 5);
    await tick(150);
    assert.equal(compacts(r).length, 0);
    const l = r.agents.get("rn-le").labels;
    assert.equal(l["vs.compacted-at"], undefined);
    assert.equal(l["handoff-nudged"], undefined);
    w.stop();
  });
}

test("K2b lead queued past the soft flag still defers (not dead): no nudge, compacted on the idle upsert", async () => {
  const { r, watch } = setup("ok");
  r.agents.set("rn-lq", { ...lead("rn-lq"), status: "queued" });
  const w = watch();
  r.usage("rn-lq", LEAD_FLAG_DEFAULT + 5);
  await tick(100);
  assert.equal(r.sent.length, 0);
  assert.equal(r.agents.get("rn-lq").labels["handoff-nudged"], undefined);
  r.agents.get("rn-lq").status = "idle";
  r.usage("rn-lq", LEAD_FLAG_DEFAULT + 6);
  await tick(250);
  assert.equal(compacts(r).length, 1);
  w.stop();
});

test("lead: running lead past the soft flag defers: no nudge, no stamp, compacted on the idle upsert", async () => {
  const { r, watch } = setup("ok");
  r.agents.set("rn-l", { ...lead("rn-l"), status: "running" });
  const w = watch();
  r.usage("rn-l", LEAD_FLAG_DEFAULT + 5);
  await tick(100);
  assert.equal(r.sent.length, 0);
  assert.equal(r.created.length, 0);
  assert.equal(r.agents.get("rn-l").labels["handoff-nudged"], undefined);
  assert.equal(r.agents.get("rn-l").labels["needs-you"], undefined);
  r.agents.get("rn-l").status = "idle";
  r.usage("rn-l", LEAD_FLAG_DEFAULT + 6);
  await tick(250);
  assert.deepEqual(r.sent.map((s) => s.text), [`/compact ${LEAD_COMPACT_FOCUS}`]);
  w.stop();
});

test("lead: running lead past the hard cap still goes to the forced handoff (no deferral)", async (t) => {
  const { r, watch } = setup("ok");
  const agent = { ...lead("rn-l"), status: "running" };
  const tokens = LEAD_HARD_CAP_DEFAULT + 1;
  agent.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
  r.agents.set(agent.id, agent);
  const w = watch();
  t.after(() => w.stop());
  await w.evaluate(agent);
  assert.equal(compacts(r).length, 0);
  assert.equal(r.created.length, 1);
});

// Real claude-adapter log shapes: usage never carries costUsd; turn_done carries the session-cumulative total_cost_usd;
// after `compacted` the adapter emits a synthetic usage { inputTokens: post_tokens, outputTokens: 0 }.
const ev = (type, o = {}) => ({ type, ...o });

function fakeRun(agent, events) {
  const listeners = new Set();
  const runner = {
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    async updateAgent() {},
    async sendAgentPrompt() { setTimeout(() => { agent.usedTokens = 30_000; for (const l of listeners) l({ kind: "timeline", agentId: agent.id, type: "compacted" }); }, 5); },
    async fetchAgent() { return { agent }; },
  };
  const lines = [];
  const c = createCompactor({ runner, timeoutMs: 200, settleMs: 80, log: (e) => lines.push(e.text), readEvents: () => events });
  return { c, lines };
}

test("compact-step logs the /compact turn costUsd + tokens from the log (turn_done cumulative cost, post_tokens usage after compacted counts)", async () => {
  const a = { id: "rn-c", provider: "claude", status: "idle", labels: {}, usedTokens: 150_000 };
  const { c, lines } = fakeRun(a, [
    ev("input", { text: "work" }), ev("usage", { inputTokens: 5000, outputTokens: 500 }), ev("turn_done", { costUsd: 1.5 }),
    ev("input", { text: "/compact keep the brief" }),
    ev("compacted", { before: 150000, after: 30000 }), // real /compact: no usage before compacted
    ev("usage", { contextTokens: 30000, inputTokens: 30000, outputTokens: 0 }), // the only usage in the turn: adapter post_tokens
    ev("turn_done", { costUsd: 1.75 }),
  ]);
  const res = await c.run(a, { focus: "x", cap: 100_000 });
  assert.equal(res.outcome, "ok");
  assert.equal(res.costUsd, 0.25);
  assert.equal(res.tokens, 30000);
  assert.match(lines[0], /outcome=ok before=150000 after=30000 cap=100000 ms=\d+ costUsd=0\.25 tokens=30000/);
});

test("compact-step: /compact arriving mid-turn -> the prior turn_done only moves the baseline", async () => {
  const a = { id: "rn-m", provider: "claude", status: "idle", labels: {}, usedTokens: 150_000 };
  const { c } = fakeRun(a, [
    ev("input", { text: "work" }), ev("usage", { inputTokens: 100000, outputTokens: 9000 }),
    ev("input", { text: "/compact" }),
    ev("usage", { inputTokens: 4000, outputTokens: 1000 }), // still the old turn
    ev("turn_done", { costUsd: 3.0 }), // old turn ends: reset
    ev("compacted", { before: 150000, after: 30000 }),
    ev("usage", { inputTokens: 30000, outputTokens: 0 }),
    ev("turn_done", { costUsd: 3.2 }),
  ]);
  const res = await c.run(a, { cap: 100_000 });
  assert.equal(res.costUsd, 0.2);
  assert.equal(res.tokens, 30000);
});

test("compact-step without a readable log omits costUsd/tokens instead of guessing", async () => {
  const a = { id: "rn-d", provider: "claude", status: "idle", labels: {}, usedTokens: 150_000 };
  const { c, lines } = fakeRun(a, []);
  const res = await c.run(a, { cap: 100_000 });
  assert.equal(res.outcome, "ok");
  assert.equal(res.costUsd, undefined);
  assert.doesNotMatch(lines[0], /costUsd=|tokens=/);
});

test("compactSpendFromLog matches a /compact line after a coalesced wake prefix (ignores earlier /compact)", () => {
  const events = [
    ev("input", { text: "/compact earlier" }),
    ev("compacted", { before: 120000, after: 25000 }),
    ev("turn_done", { costUsd: 0.5 }),
    ev("input", { text: "work" }),
    ev("usage", { inputTokens: 8000, outputTokens: 1000 }),
    ev("turn_done", { costUsd: 1.5 }),
    ev("input", { text: "<wake>\n\n/compact keep the brief" }),
    ev("compacted", { before: 150000, after: 30000 }),
    ev("usage", { inputTokens: 30000, outputTokens: 0 }),
    ev("turn_done", { costUsd: 1.8 }),
  ];
  assert.deepEqual(compactSpendFromLog(events), { costUsd: 0.3, tokens: 30000 });
});

test("compactSpendFromLog does not match /compact mentioned mid-sentence", () => {
  const events = [
    ev("input", { text: "work" }),
    ev("turn_done", { costUsd: 1.0 }),
    ev("input", { text: "please run /compact later\nand mention /compact mid-line too" }),
    ev("compacted", { before: 150000, after: 30000 }),
    ev("usage", { inputTokens: 30000, outputTokens: 0 }),
    ev("turn_done", { costUsd: 1.25 }),
  ];
  assert.equal(compactSpendFromLog(events), null);
});

// ---- K2a (docs/lanes/perfection/K2A.md): per-cause guards; one send per run since the K2a cleanup (C2/C3/C4 fail closed) ----

/**
 * Scripted runner for one agent. onSend(n, emit) runs on the n-th send and returns the runner's answer ({ queued }); emit pushes a
 * backend event for the agent (turn_started / turn_ended / timeline compacted). fresh(fetchCount) is the runner's status now.
 */
function scripted(agent, { onSend = () => ({ ok: true, queued: false }), fresh, events = () => [], opts = {}, cas = true } = {}) {
  const listeners = new Set();
  const sends = [];
  const labelWrites = [];
  const metaEvents = [];
  let fetches = 0;
  let lastSendOpts = null;
  let lastSendRes = null;
  const emit = (ev) => { for (const l of listeners) l({ agentId: agent.id, ...ev }); };
  const later = (ms, ev) => setTimeout(() => emit(ev), ms);
  const runner = {
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    async updateAgent(_id, { labels }) { labelWrites.push(labels); agent.labels = { ...agent.labels, ...labels }; },
    ...(cas ? {
      async updateLabelsIf(_id, op) {
        if (op.ifArchived !== undefined && Boolean(agent.archivedAt) !== op.ifArchived) return { applied: false };
        const cur = agent.labels ?? {};
        for (const [k, allowed] of Object.entries(op.ifLabels ?? {})) {
          if (!allowed.map(String).includes(String(cur[k] ?? "").trim())) return { applied: false };
        }
        const stampId = typeof op.labels?.[COMPACT_ATTEMPT_ID_LABEL] === "string" && op.labels[COMPACT_ATTEMPT_ID_LABEL].trim()
          ? op.labels[COMPACT_ATTEMPT_ID_LABEL].trim()
          : null;
        if (stampId) {
          const compactReplaced = Object.fromEntries(
            Object.keys(op.labels).map((k) => [k, cur[k] === undefined || cur[k] === null ? "" : String(cur[k])])
          );
          metaEvents.push({ type: "meta", patch: { labels: { ...op.labels } }, compactReplaced });
        }
        labelWrites.push(op.labels);
        agent.labels = { ...cur, ...op.labels };
        return { applied: true };
      },
    } : {}),
    async sendAgentPrompt(_id, text, sendOpts) {
      lastSendOpts = sendOpts ?? null;
      sends.push({ text, at: Date.now(), opts: sendOpts });
      const res = await onSend(sends.length, later, sendOpts);
      lastSendRes = res;
      return res;
    },
    async fetchAgent() { fetches++; return { agent: fresh ? { ...agent, ...fresh(fetches, emit) } : agent }; },
  };
  const lines = [];
  const c = createCompactor({
    runner, timeoutMs: 150, queueTimeoutMs: 600, settleMs: 20, idlePollMs: 10,
    log: (e) => lines.push(e.text),
    readEvents: () => {
      const raw = events();
      if (!Array.isArray(raw)) return raw;
      const cid = lastSendOpts?.clientMsgId;
      const sid = lastSendOpts?.compactGuard?.expectedSessionId;
      let hasMatchedInput = false;
      const mapped = raw.map((e) => {
        if (e?.type === "input" && e.compactManaged === true) {
          hasMatchedInput = true;
          return {
            ...e,
            ...(cid && !Object.hasOwn(e, "clientMsgId") ? { clientMsgId: cid } : {}),
            ...(sid && !Object.hasOwn(e, "compactSessionId") ? { compactSessionId: sid } : {}),
          };
        }
        return e;
      });
      if (!hasMatchedInput && cid && Number.isSafeInteger(lastSendRes?.inputSeq)) {
        mapped.unshift({ type: "input", seq: lastSendRes.inputSeq, text: "/compact", compactManaged: true, clientMsgId: cid, ...(sid ? { compactSessionId: sid } : {}) });
      }
      return [...metaEvents, ...mapped];
    },
    ...opts,
  });
  return { c, sends, labelWrites, lines, emit };
}
const K = (id) => ({ id, provider: "claude", status: "idle", labels: {}, usedTokens: 150_000 });
const ENDED = { kind: "turn_ended", outcome: { kind: "completed" } };
const STARTED = { kind: "turn_started" };
const COMPACTED = { kind: "timeline", type: "compacted" };
const DIRECT_LOG = () => [ev("status", { status: "idle" }), ev("input", { text: "/compact x" }), ev("status", { status: "running" })];
const STEERED_LOG = () => [ev("status", { status: "idle" }), ev("input", { text: "New team log event" }), ev("status", { status: "running" }), ev("input", { text: "/compact x" }), ev("status", { status: "running" })];

test("compact-step logs ms=0 when the elapsed clock rolls back during a send", async () => {
  let now = 10_000;
  const agent = K("rn-clock-rollback");
  const { c, lines } = scripted(agent, {
    onSend() {
      now -= 1_000;
      throw new Error("runner down");
    },
    opts: { nowMs: () => now },
  });

  const res = await c.run(agent);
  assert.equal(res.reason, "send");
  assert.match(lines[0], /\bms=0\b/);
});

test("compact-step honors a zero settle window after a clock rollback", async (t) => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  let fetches = 0;
  let reads = 0;
  const agent = K("rn-settle-clock-rollback");
  const { c, lines } = scripted(agent, {
    onSend(_n, later) {
      later(0, COMPACTED);
      return { queued: false };
    },
    fresh() {
      fetches++;
      if (fetches === 2) now = 9_000;
      if (fetches === 3) now = 10_000;
      return {};
    },
    events() {
      reads++;
      if (reads === 1) now -= 1_000;
      else now += 1_000;
      return [];
    },
    opts: { settleMs: 0 },
  });

  const res = await c.run(agent);
  assert.equal(res.outcome, "ok");
  assert.match(lines[0], /\bms=\d+\b/);
  assert.equal(fetches, 2);
  assert.equal(reads, 1);
});

test("compact-step bounds a positive settle window when Date.now rolls back mid-wait", async (t) => {
  let wallNow = 10_000;
  t.mock.method(Date, "now", () => wallNow);
  let fetches = 0;
  let reads = 0;
  const agent = K("rn-settle-positive-rollback");
  const { c, lines } = scripted(agent, {
    onSend(_n, later) {
      later(0, COMPACTED);
      return { queued: false };
    },
    fresh() {
      fetches++;
      if (fetches >= 2) wallNow -= 60_000;
      return {};
    },
    events() {
      reads++;
      wallNow -= 60_000;
      return [];
    },
    opts: { settleMs: 120 },
  });

  const t0 = performance.now();
  const res = await c.run(agent);
  const elapsed = performance.now() - t0;
  assert.equal(res.outcome, "ok");
  assert.ok(fetches >= 3, `expected usedNow to poll across the settle window, got fetches=${fetches}`);
  assert.ok(reads >= 2, `expected spendOf to poll across the settle window, got reads=${reads}`);
  assert.ok(elapsed < 1_000, `settle window extended by wall-clock rollback: ${elapsed}ms`);
  const loggedMs = Number(lines[0].match(/\bms=(\d+)\b/)?.[1]);
  assert.ok(Number.isFinite(loggedMs) && loggedMs >= 100, `expected monotonic ms in log, got: ${lines[0]}`);
});

test("compact-step bounds positive turn and queue timeouts when Date.now rolls back mid-wait", async (t) => {
  let wallNow = 10_000;
  t.mock.method(Date, "now", () => wallNow);

  const turnAgent = K("rn-turn-timeout-rollback");
  let turnFetches = 0;
  const turn = scripted(turnAgent, {
    onSend() {
      wallNow -= 60_000;
      return { queued: false };
    },
    fresh() {
      turnFetches++;
      wallNow -= 60_000;
      return {};
    },
    opts: { timeoutMs: 80, idlePollMs: 15 },
  });
  const t0 = performance.now();
  const turnRes = await turn.c.run(turnAgent, { hardCap: 999_999 });
  const turnElapsed = performance.now() - t0;
  assert.equal(turnRes.outcome, "timeout");
  assert.equal(turnRes.reason, "turn");
  assert.ok(turnFetches >= 2, `expected hard-cap poll rollback during turn timeout, got ${turnFetches}`);
  assert.ok(turnElapsed < 1_000, `turn timeout extended by wall-clock rollback: ${turnElapsed}ms`);
  const turnLoggedMs = Number(turn.lines[0].match(/\bms=(\d+)\b/)?.[1]);
  assert.ok(Number.isFinite(turnLoggedMs) && turnLoggedMs >= 50, `expected monotonic ms in turn log, got: ${turn.lines[0]}`);

  const queueAgent = K("rn-queue-timeout-rollback");
  const queue = scripted(queueAgent, {
    onSend() {
      wallNow -= 60_000;
      return { queued: true };
    },
    opts: { queueTimeoutMs: 80 },
  });
  const q0 = performance.now();
  const queueRes = await queue.c.run(queueAgent);
  const queueElapsed = performance.now() - q0;
  assert.equal(queueRes.outcome, "timeout");
  assert.equal(queueRes.reason, "queue");
  assert.ok(queueElapsed < 1_000, `queue timeout extended by wall-clock rollback: ${queueElapsed}ms`);
  const queueLoggedMs = Number(queue.lines[0].match(/\bms=(\d+)\b/)?.[1]);
  assert.ok(Number.isFinite(queueLoggedMs) && queueLoggedMs >= 50, `expected monotonic ms in queue log, got: ${queue.lines[0]}`);
});

test("K2a defaults: 240s /compact turn timeout", () => {
  assert.equal(COMPACT_TIMEOUT_MS, 240_000);
});

test("K2a C1: snapshot idle but the runner says running (or queued) -> skipped busy, no label, no send, retried at the next idle", async () => {
  for (const now of [{ status: "running" }, { status: "initializing", queued: { ahead: 2 } }, { status: "idle", queued: { ahead: 0 } }, { status: "error", queued: { ahead: 0 } }]) {
    const a = K("rn-c1");
    let state = now;
    const { c, sends, labelWrites, lines } = scripted(a, { fresh: () => state, onSend: (_n, later) => { later(5, COMPACTED); return { ok: true, queued: false }; }, events: DIRECT_LOG });
    const res = await c.run(a, { focus: "x", cap: 200_000, retryTurnError: true });
    assert.deepEqual(res, { outcome: "skipped", reason: "busy" }, JSON.stringify(now));
    assert.equal(sends.length, 0);
    assert.equal(labelWrites.length, 0);
    assert.equal(a.labels[COMPACTED_AT_LABEL], undefined);
    assert.equal(c.tried.has(a.id), false);
    assert.equal(lines.length, 0);
    state = { status: "idle" }; // the next idle re-evaluates and compacts
    assert.equal((await c.run(a, { focus: "x", cap: 200_000 })).outcome, "ok");
    assert.equal(sends.length, 1);
  }
});

test("K2a cleanup: a C2-shaped landing (turn end before the queued /compact's turn starts) fails closed to handoff, no wait, no re-send", async () => {
  const a = K("rn-c2");
  // Pre-cleanup this park was waited through (c2Ignored=1) and the later start + boundary read as ok.
  const { c, sends, labelWrites, lines } = scripted(a, {
    onSend: (_n, later) => { later(10, ENDED); later(40, STARTED); later(70, COMPACTED); return { ok: true, queued: true, ahead: 2 }; },
    events: DIRECT_LOG,
  });
  const t0 = Date.now();
  const res = await c.run(a, { focus: "x", cap: 200_000 });
  assert.equal(res.outcome, "failed");
  assert.equal(res.reason, "ended-before-start");
  assert.equal(res.attempts, 1);
  assert.equal(res.c2Ignored, undefined);
  assert.equal(res.retries, undefined);
  assert.equal(sends.length, 1);
  assert.equal(labelWrites.length, 1);
  assert.ok(Date.now() - t0 < 60, `returned at the turn end, not after the later boundary: ${Date.now() - t0}ms`);
  assert.match(lines[0], /outcome=failed .* reason=ended-before-start attempts=1 -> falling through to handoff$/);
  assert.doesNotMatch(lines[0], /retries=|c2Ignored=/);
});

test("K2a C2: a queued /compact that never starts -> timeout reason=queue (bounded, no hang)", async () => {
  const a = K("rn-c2q");
  const { c, lines } = scripted(a, { onSend: () => ({ ok: true, queued: true }), events: DIRECT_LOG, opts: { queueTimeoutMs: 120 } });
  const res = await c.run(a, { focus: "x", cap: 200_000 });
  assert.equal(res.outcome, "timeout");
  assert.equal(res.reason, "queue");
  assert.match(lines[0], /outcome=timeout .* reason=queue attempts=1 -> falling through to handoff$/);
});

test("K2a cleanup: a merged (C3 coalesced) or steered (C1/C4) landing waits up to the turn deadline -> failed reason=no-boundary, one send", async () => {
  for (const [label, events] of [["merged", () => [ev("status", { status: "idle" }), ev("input", { text: "New team log event\n\n/compact x" }), ev("status", { status: "running" })]], ["steered", STEERED_LOG]]) {
    const a = K(`rn-nb-${label}`);
    // timeoutMs is 150ms; the late boundary at 300ms falls outside the bound, so the wait fails closed at ~150ms.
    const { c, sends, lines } = scripted(a, { onSend: (_n, later) => { later(10, ENDED); later(300, COMPACTED); return { ok: true, queued: false }; }, events, opts: { timeoutMs: 150 } });
    const t0 = Date.now();
    const res = await c.run(a, { focus: "x", cap: 200_000 });
    const elapsed = Date.now() - t0;
    assert.equal(res.outcome, "failed", label);
    assert.equal(res.reason, "no-boundary", label);
    assert.equal(res.attempts, 1, label);
    assert.equal(res.retries, undefined, label);
    assert.equal(sends.length, 1, label);
    assert.ok(elapsed >= 130 && elapsed < 260, `${label}: waited up to the 150ms bound before failing closed: ${elapsed}ms`);
    assert.match(lines[0], /outcome=failed .* reason=no-boundary attempts=1 -> falling through to handoff$/, label);
    assert.equal((await c.run(a, { focus: "x" })).reason, "already-compacted", label); // one run per crossing
    assert.equal(sends.length, 1, label);
  }
});

test("K2a C5: the turn clock starts at turn start, not at send", async () => {
  const a = K("rn-c5");
  // Queued 120ms, then a 100ms compaction: 220ms after the send, past the 150ms budget only if it counted from the send.
  const { c } = scripted(a, { onSend: (_n, later) => { later(120, STARTED); later(220, COMPACTED); return { ok: true, queued: true }; }, events: DIRECT_LOG });
  const res = await c.run(a, { focus: "x", cap: 200_000 });
  assert.equal(res.outcome, "ok");
  // A turn that runs past the budget from its start still times out (reason=turn).
  const b = K("rn-c5b");
  const s2 = scripted(b, { onSend: (_n, later) => { later(10, STARTED); later(400, COMPACTED); return { ok: true, queued: true }; }, events: DIRECT_LOG });
  const r2 = await s2.c.run(b, { focus: "x", cap: 200_000 });
  assert.equal(r2.outcome, "timeout");
  assert.equal(r2.reason, "turn");
  assert.match(s2.lines[0], /reason=turn attempts=1/);
});

test("usa-77: a first-try ok line carries attempts=1 and no retries= / c2Ignored= (fields dropped in the K2a cleanup)", async () => {
  const first = K("rn-usa77-first");
  const s0 = scripted(first, { onSend: () => { setImmediate(() => s0.emit(COMPACTED)); return { ok: true, queued: false }; }, events: DIRECT_LOG });
  const r0 = await s0.c.run(first, { focus: "x", cap: 200_000, kind: "lead" });
  assert.equal(r0.outcome, "ok");
  assert.equal(r0.attempts, 1);
  assert.equal(r0.retries, undefined);
  assert.equal(r0.c2Ignored, undefined);
  assert.match(s0.lines[0], /^compact-step lead agent=rn-usa77-first outcome=ok before=150000 after=150000 cap=200000 ms=\d+ attempts=1$/);
});

test("K2a: a failed send -> failed reason=send, label written once, no retry", async () => {
  const a = K("rn-send");
  const listeners = new Set();
  let sends = 0;
  const runner = {
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    async updateAgent(_id, { labels }) { a.labels = labels; },
    async sendAgentPrompt() { sends++; throw new Error("runner down"); },
    async fetchAgent() { return { agent: a }; },
  };
  const lines = [];
  const res = await createCompactor({ runner, timeoutMs: 100, log: (e) => lines.push(e.text) }).run(a, { focus: "x" });
  assert.equal(res.outcome, "failed");
  assert.equal(res.reason, "send");
  assert.equal(sends, 1);
  assert.ok(a.labels[COMPACTED_AT_LABEL]);
  assert.equal(listeners.size, 0, "the event subscription is released");
  assert.match(lines[0], /reason=send attempts=1 -> falling through to handoff/);
});

// ---- K2a+K2c fix round (Gemini K2a FAIL 0/2/1/1, Sonnet K2a/K2c minors) ----

test("K2 tail A1: a started /compact turn that runs past the hard cap stops at once with reason=hard-cap (no wait for the turn timeout)", async () => {
  const a = K("rn-a1");
  let fetched = 0;
  const { c, sends } = scripted(a, {
    onSend: () => ({ ok: true, queued: false }), // the turn opens and never ends (no boundary, no turn_ended)
    fresh: (n) => { fetched = n; return n === 1 ? { status: "idle" } : { status: "running", usedTokens: n >= 3 ? 305_000 : 160_000 }; },
    events: DIRECT_LOG,
  });
  const t0 = Date.now();
  const res = await c.run(a, { focus: "x", cap: 200_000, hardCap: 300_000 });
  assert.equal(res.outcome, "failed");
  assert.equal(res.reason, "hard-cap");
  assert.equal(res.rawUsed, 305_000);
  assert.equal(sends.length, 1);
  assert.ok(Date.now() - t0 < 120, `stopped by the poll, not the 150ms turn timeout: ${Date.now() - t0}ms`);
  assert.equal(fetched, 3); // A2: the reading that tripped the cap is reported, no refetch after the stop
});

test("K2 tail A1: without a hardCap the started turn still waits out its own timeout (no meter polling)", async () => {
  const a = K("rn-a1b");
  let fetched = 0;
  const { c } = scripted(a, { onSend: () => ({ ok: true, queued: false }), fresh: (n) => { fetched = n; return { status: n === 1 ? "idle" : "running", usedTokens: 999_000 }; }, events: DIRECT_LOG });
  const res = await c.run(a, { focus: "x", cap: 200_000 });
  assert.equal(res.outcome, "timeout");
  assert.equal(res.reason, "turn");
  assert.equal(fetched, 1); // only the pre-send busy check
});

test("K2 tail A1: a queued /compact is not meter-polled before its turn starts (the hard cap stop needs a started turn)", async () => {
  const a = K("rn-a1q");
  let fetched = 0;
  const { c } = scripted(a, {
    onSend: (_n, later) => { later(40, STARTED); return { ok: true, queued: true }; },
    fresh: (n) => { fetched = n; return n === 1 ? { status: "idle" } : { status: "running", usedTokens: 305_000 }; },
    events: DIRECT_LOG,
  });
  const res = await c.run(a, { focus: "x", cap: 200_000, hardCap: 300_000 });
  assert.equal(res.reason, "hard-cap");
  assert.equal(res.rawUsed, 305_000);
  assert.equal(fetched, 2); // first poll after the turn started
});

test("K2b compact-step: agy gets a bare /compact (focus dropped); codex / opencode skip no-compact (no label, no send, not an attempt)", async () => {
  const a = { ...K("rn-k2b"), provider: "antigravity-cli" };
  const { c, sends, labelWrites } = scripted(a, { onSend: (_n, later) => { later(5, COMPACTED); return { ok: true, queued: false }; }, events: DIRECT_LOG });
  const res = await c.run(a, { focus: "keep the plan", cap: 200_000, armed: true, labels: {} });
  assert.equal(res.outcome, "ok");
  assert.deepEqual(sends.map((x) => x.text), ["/compact"]);
  assert.equal(labelWrites.length, 1);
  for (const provider of ["codex", "opencode", "", undefined]) {
    const o = { ...K(`rn-${provider}`), provider };
    const s2 = scripted(o);
    const r2 = await s2.c.run(o, { focus: "x", cap: 1, armed: true });
    assert.deepEqual(r2, { outcome: "skipped", reason: "no-compact", ...(provider === "codex" ? { labelOwnership: "none" } : {}) });
    assert.equal(compactNotAttempted(r2), true);
    assert.equal(s2.sends.length + s2.labelWrites.length, 0);
  }
  assert.equal(compactCommand({ provider: "claude" }, "keep it"), "/compact keep it");
  assert.equal(compactCommand({ provider: "agy" }, "keep it"), "/compact");
  assert.deepEqual(["claude", "antigravity-cli", "agy", "Antigravity", "opencode", "codex"].map((p) => canCompact({ provider: p })), [true, true, true, true, false, false]);
});

test("K2b compact-step: agy /compact turn running past the hard cap stops with reason=hard-cap (the forced handoff wins)", async () => {
  const a = { ...K("rn-k2bh"), provider: "antigravity-cli" };
  const { c, sends } = scripted(a, {
    onSend: () => ({ ok: true, queued: false }),
    fresh: (n) => (n === 1 ? { status: "idle" } : { status: "running", usedTokens: 302_000 }),
    events: DIRECT_LOG,
  });
  const res = await c.run(a, { cap: 150_000, hardCap: 300_000, armed: true, labels: {} });
  assert.equal(res.reason, "hard-cap");
  assert.equal(res.rawUsed, 302_000);
  assert.equal(sends.length, 1);
});

test("K2c fix: armed run skips the once-per-life guards and writes only the label patch + vs.compacted-at", async () => {
  const a = { ...K("rn-arm"), labels: { role: "lead", [COMPACTED_AT_LABEL]: "2026-11-20T00:00:00Z", "vs.compact-count": "1" } };
  const { c, labelWrites } = scripted(a, { onSend: (_n, later) => { later(5, COMPACTED); return { ok: true, queued: false }; }, events: DIRECT_LOG });
  assert.equal((await c.run(a, { focus: "x" })).reason, "already-compacted"); // unarmed: the label guard holds
  const res = await c.run(a, { focus: "x", cap: 200_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" } });
  assert.equal(res.outcome, "ok");
  assert.deepEqual(Object.keys(labelWrites[0]).sort(), ["vs.compact-count", "vs.compact-stage", COMPACTED_AT_LABEL].sort());
  assert.equal(a.labels.role, "lead"); // merged, not replaced
  assert.equal((await c.run(a, { focus: "x", armed: true, labels: {} })).outcome, "ok"); // armed again (tracker decides)
});

test("K2a fix: pending -- an in-flight run is visible to others and a second run for the same agent is a busy skip", async () => {
  const a = K("rn-pend");
  const pending = new Set();
  let seen = null;
  let c2 = null;
  const { c } = scripted(a, {
    onSend: (_n, later) => { seen = pending.has(a.id); later(30, COMPACTED); return { ok: true, queued: false }; },
    events: DIRECT_LOG, opts: { pending },
  });
  const p = c.run(a, { focus: "x", cap: 200_000 });
  await tick(10);
  c2 = await c.run(a, { focus: "x", armed: true });
  assert.deepEqual(c2, { outcome: "skipped", reason: "busy" });
  assert.equal((await p).outcome, "ok");
  assert.equal(seen, true);
  assert.equal(pending.has(a.id), false); // cleared after the run
});

test("K2a: RunnerBackend.sendAgentPrompt returns the runner's { ok, queued, ahead } (the C2 queued detection depends on it)", async () => {
  const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
  const calls = [];
  const b = new RunnerBackend({ client: { request: async (...args) => { calls.push(args); return { ok: true, queued: true, ahead: 2 }; } }, hooks: false });
  assert.deepEqual(await b.sendAgentPrompt("rn-q", "/compact x"), { ok: true, queued: true, ahead: 2 });
  assert.equal(calls[0][1], "/agents/rn-q/input");
});

test("K2a fix: a Buddy busy skip defers (no restart) and its turn_ended alone re-evaluates and compacts", async (t) => {
  const { r, restarts } = setup("ok");
  const outcomes = [{ outcome: "skipped", reason: "busy" }, { outcome: "ok", after: 40_000 }];
  const run = t.mock.fn(async () => outcomes.shift());
  const compactor = { tried: new Set(), run };
  r.agents.set("rn-bb", buddy("rn-bb"));
  const w = startTokenWatcher({ runner: r, rootDir: process.env.VIBESQUAD_ROOT, baseHome: process.env.VIBESQUAD_HOME, compactor, restartBuddy: async (b) => { restarts.push(b); } });
  t.after(() => w.stop());
  await w.evaluate(r.setUsage("rn-bb", 151_000));
  assert.equal(run.mock.callCount(), 1);
  assert.equal(restarts.length, 0);
  r.emit({ kind: "turn_ended", agentId: "rn-bb", agent: { ...r.agents.get("rn-bb") } }); // no idle upsert follows
  await flushEvents();
  assert.equal(run.mock.callCount(), 2);
  assert.equal((await run.mock.calls[1].result).outcome, "ok");
  await flushEvents();
  assert.equal(restarts.length, 0);
});


// idea-2912 r3 (L1): only an attempt that provably never compacted is rolled back. A /compact stopped at the hard cap or timed out
// (turn / queue) may still be running and compact after run() returns: it keeps its count and vs.compacted-at, so the next
// crossing cannot re-arm a second /compact on top of it (loop prevention). No rollback write, no `uncounted`.
for (const [what, opts, fresh, outcome, reason, { queued = false, compactorOpts = {} } = {}] of [
  ["stopped at the hard cap", { hardCap: 300_000 }, (n) => (n === 1 ? { status: "idle" } : { status: "running", usedTokens: 305_000 }), "failed", "hard-cap"],
  ["timed out (turn)", {}, (n) => ({ status: n === 1 ? "idle" : "running", usedTokens: 160_000 }), "timeout", "turn"],
  // idea-2915 L3: a /compact still waiting in the runner queue can start (and compact) after run() gives up on it: counted too.
  ["timed out (queue)", {}, undefined, "timeout", "queue", { queued: true, compactorOpts: { queueTimeoutMs: 120 } }],
]) {
  test(`idea-2912 r3: an armed /compact ${what} stays counted (no rollback)`, async () => {
    const a = K(`rn-l1-${reason}`);
    const { c, labelWrites } = scripted(a, { onSend: () => ({ ok: true, queued }), fresh, events: DIRECT_LOG, opts: compactorOpts });
    const res = await c.run(a, { focus: "x", cap: 200_000, armed: true, labels: { [COMPACT_COUNT_LABEL]: "1" }, ...opts });
    assert.equal(res.outcome, outcome);
    assert.equal(res.reason, reason);
    assert.equal(res.uncounted, undefined);
    assert.equal(labelWrites.length, 1, "the attempt's label write only: no rollback");
    assert.ok(labelWrites[0][COMPACTED_AT_LABEL], "the attempt keeps its compacted stamp");
    assert.equal(a.labels[COMPACT_COUNT_LABEL], "1", "the count the caller passed is not rolled back");
  });
}

test("N3: compactSummaryFromLog reads compacted.summary, falls back to /compact turn output, or returns null when absent", () => {
  assert.equal(
    compactSummaryFromLog([
      { type: "input", text: "/compact keep everything" },
      { type: "compacted", summary: "Summary from boundary." },
      { type: "turn_done", costUsd: 0.01 },
    ]),
    "Summary from boundary.",
  );
  assert.equal(
    compactSummaryFromLog([
      { type: "input", text: "/compact keep everything" },
      { type: "output", text: "Prior turn output" },
      { type: "turn_done", costUsd: 0.01 },
      { type: "compacted" },
      { type: "output", text: "Actual summary line 1" },
      { type: "output", text: "Actual summary line 2" },
      { type: "turn_done", costUsd: 0.02 },
    ]),
    "Actual summary line 1\nActual summary line 2",
  );
  assert.equal(
    compactSummaryFromLog([
      { type: "input", text: "/compact" },
      { type: "compacted", before: 160_000, after: 40_000 },
      { type: "turn_done", costUsd: 0.02 },
    ]),
    null,
  );
});

// Replay of rn-84a14479329b seq 312-339: a leftover steered message finishes its own turn right after /compact is sent
// (no boundary yet), an unrelated wake starts a turn, and then the real /compact boundary lands.
test("late leftover turn_ended before /compact boundary waits for the real compaction: outcome ok, one send, no handoff", async () => {
  const a = { ...K("rn-late-steer"), usedTokens: 160_089 };
  const pending = new Set();
  let pendingAfterLateEnd = null;
  const { c, sends, lines } = scripted(a, {
    onSend: (_n, later) => {
      // 325-328: leftover steer from 315 finishes without a boundary while /compact is still outstanding.
      later(10, ENDED);
      setTimeout(() => { pendingAfterLateEnd = pending.has(a.id); }, 20);
      // 331-332: unrelated wake opens a turn before the real compaction lands.
      later(30, STARTED);
      // 336-339: real compaction boundary lands, meter drops, /compact turn finishes.
      setTimeout(() => { a.usedTokens = 10_820; }, 55);
      later(60, COMPACTED);
      later(65, ENDED);
      return { ok: true, queued: false };
    },
    events: () => [
      ev("input", { text: "time correction" }),
      ev("input", { text: "/compact keep the plan" }),
      ev("turn_done", { costUsd: 2.71 }),
      ev("compacted", { before: 160_089, after: 10_820 }),
      ev("usage", { contextTokens: 10_820, inputTokens: 10_820, outputTokens: 0 }),
      ev("turn_done", { costUsd: 2.87 }),
    ],
    opts: { timeoutMs: 200, pending },
  });
  const res = await c.run(a, { focus: "keep the plan", cap: 150_000, kind: "lead", armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
  assert.equal(res.outcome, "ok", lines.join("\n"));
  assert.equal(res.after, 10_820);
  assert.equal(res.attempts, 1);
  assert.equal(sends.length, 1);
  assert.equal(pendingAfterLateEnd, true, "compactPending stays set while waiting for the real boundary");
  assert.equal(pending.has(a.id), false);
  assert.match(lines[0], /outcome=ok before=160089 after=10820 .* attempts=1$/);
  assert.doesNotMatch(lines[0], /falling through to handoff/);
});

test("swallowed /compact (turn_ended with no boundary and no late compacted) still fails closed after the bound, one send only", async () => {
  const a = K("rn-swallowed");
  const { c, sends, lines } = scripted(a, {
    onSend: (_n, later) => {
      later(10, ENDED);
      return { ok: true, queued: false };
    },
    events: DIRECT_LOG,
    opts: { timeoutMs: 120 },
  });
  const t0 = Date.now();
  const res = await c.run(a, { focus: "x", cap: 200_000, kind: "lead", armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
  const elapsed = Date.now() - t0;
  assert.equal(res.outcome, "failed", lines.join("\n"));
  assert.equal(res.reason, "no-boundary");
  assert.equal(res.attempts, 1);
  assert.equal(sends.length, 1);
  assert.ok(elapsed >= 100 && elapsed < 300, `bounded wait expected ~120ms, got ${elapsed}ms`);
  assert.match(lines[0], /outcome=failed .* reason=no-boundary attempts=1 -> falling through to handoff$/);
});

test("hard cap reached during the extra wait after a no-boundary turn_ended stops immediately with reason=hard-cap", async () => {
  const a = K("rn-late-hardcap");
  let sawEnded = false;
  const { c, sends, lines } = scripted(a, {
    onSend: (_n, later) => {
      later(10, ENDED);
      setTimeout(() => { sawEnded = true; }, 12);
      later(250, COMPACTED);
      return { ok: true, queued: false };
    },
    fresh: (n) => (n === 1 ? { status: "idle" } : { status: "idle", usedTokens: sawEnded ? 305_000 : 160_000 }),
    events: DIRECT_LOG,
    opts: { timeoutMs: 300, idlePollMs: 10 },
  });
  const t0 = Date.now();
  const res = await c.run(a, { focus: "x", cap: 200_000, hardCap: 300_000, kind: "lead", armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
  const elapsed = Date.now() - t0;
  assert.equal(res.outcome, "failed", lines.join("\n"));
  assert.equal(res.reason, "hard-cap");
  assert.equal(res.rawUsed, 305_000);
  assert.equal(res.uncounted, undefined);
  assert.equal(sends.length, 1);
  assert.ok(elapsed < 150, `hard-cap poll should stop before the 300ms bound, got ${elapsed}ms`);
});

test("M1: a foreign turn failing or cancelled during the wait after a no-boundary turn_ended does not abort compaction", async () => {
  for (const kind of ["failed", "cancelled"]) {
    const a = K(`rn-foreign-${kind}`);
    const { c, sends, lines } = scripted(a, {
      onSend: (_n, later) => {
        later(10, ENDED);
        later(20, STARTED);
        later(35, { kind: "turn_ended", outcome: { kind } });
        setTimeout(() => { a.usedTokens = 10_820; }, 55);
        later(60, COMPACTED);
        later(65, ENDED);
        return { ok: true, queued: false };
      },
      events: () => [
        ev("input", { text: "/compact keep the plan" }),
        ev("compacted", { before: 150_000, after: 10_820 }),
        ev("usage", { contextTokens: 10_820, inputTokens: 10_820, outputTokens: 0 }),
        ev("turn_done", { costUsd: 1.0 }),
      ],
      opts: { timeoutMs: 250 },
    });
    const res = await c.run(a, { focus: "keep the plan", cap: 150_000, kind: "lead", armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "ok", `${kind}: ${lines.join("\n")}`);
    assert.equal(res.after, 10_820, kind);
    assert.equal(res.attempts, 1, kind);
    assert.equal(sends.length, 1, kind);
  }
});

test("direct /compact whose own turn fails or is cancelled (after its own turn_started) still fails promptly as turn-failed", async () => {
  for (const kind of ["failed", "cancelled"]) {
    const a = K(`rn-direct-${kind}`);
    const { c, sends } = scripted(a, {
      onSend: (_n, later) => {
        later(5, STARTED);
        later(15, { kind: "turn_ended", outcome: { kind } });
        later(200, COMPACTED);
        return { ok: true, queued: false };
      },
      events: DIRECT_LOG,
      opts: { timeoutMs: 300 },
    });
    const t0 = Date.now();
    const res = await c.run(a, { focus: "x", cap: 200_000 });
    const elapsed = Date.now() - t0;
    assert.equal(res.outcome, "failed", kind);
    assert.equal(res.reason, "turn-failed", kind);
    assert.equal(sends.length, 1, kind);
    assert.ok(elapsed < 120, `${kind}: should fail promptly without waiting for timeoutMs, got ${elapsed}ms`);
  }
});

test("idea-2845: compact-step pins label write to role via updateLabelsIf and skips compaction if lead was retired", async () => {
  const a = lead("rn-retire-race");
  const ifCalls = [];
  const plainCalls = [];
  const sends = [];
  const listeners = new Set();
  const runner = {
    subscribeEvents: (l) => { listeners.add(l); return () => listeners.delete(l); },
    async fetchAgent() { return { agent: a }; },
    async updateAgent(id, body) { plainCalls.push({ id, body }); },
    async updateLabelsIf(id, op) {
      ifCalls.push({ id, op });
      // Lead retired before the label write landed.
      return { applied: false };
    },
    async sendAgentPrompt(id, text) { sends.push({ id, text }); return { ok: true, queued: false }; },
  };
  const c = createCompactor({ runner, timeoutMs: 120, settleMs: 40 });
  const res = await c.run(a, {
    focus: LEAD_COMPACT_FOCUS,
    cap: 150_000,
    kind: "lead",
    armed: true,
    labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" },
  });
  assert.equal(ifCalls.length, 1, "must route compaction label write through updateLabelsIf");
  assert.deepEqual(ifCalls[0].op.ifLabels, { role: ["lead"] });
  assert.equal(ifCalls[0].op.ifArchived, false);
  assert.equal(plainCalls.length, 0, "must not fall back to unpinned updateAgent when updateLabelsIf rejects");
  assert.equal(sends.length, 0, "must not send /compact to a lead whose role changed");
  assert.equal(res.outcome, "skipped");
  assert.equal(res.reason, "role-changed");
  assert.equal(compactNotAttempted(res), true);
});

test("idea-2845 L2: default label write without patch sends only vs.compacted-at, never first-class labels", async () => {
  const FIRST_CLASS = ["squad", "team", "lane", "role", "ord", "profile"];
  const a = { ...lead("rn-no-patch"), labels: { squad: "vibesquad", team: "vibesquad", lane: "solid", role: "lead", ord: "1", profile: "default" } };
  const ifCalls = [];
  const listeners = new Set();
  const runner = {
    subscribeEvents: (l) => { listeners.add(l); return () => listeners.delete(l); },
    async fetchAgent() { return { agent: a }; },
    async updateAgent() { throw new Error("unexpected plain updateAgent"); },
    async updateLabelsIf(id, op) {
      const bad = Object.keys(op.labels ?? {}).filter((k) => FIRST_CLASS.includes(k));
      if (bad.length) throw new Error(`labels-if may not write ${bad.join(", ")}`);
      ifCalls.push({ id, op });
      return { applied: true };
    },
    async sendAgentPrompt(_id, _text) {
      queueMicrotask(() => {
        for (const l of listeners) l({ kind: "turn_started", agentId: a.id });
        for (const l of listeners) l({ kind: "timeline", type: "compacted", agentId: a.id });
      });
      return { ok: true, queued: false };
    },
  };
  const c = createCompactor({ runner, timeoutMs: 120, settleMs: 20 });
  const res = await c.run(a, { focus: LEAD_COMPACT_FOCUS, cap: 150_000, kind: "lead" });
  assert.equal(ifCalls.length, 1);
  assert.deepEqual(Object.keys(ifCalls[0].op.labels), [COMPACTED_AT_LABEL]);
  assert.equal(res.outcome, "ok");
});

test("idea-4285: Codex runtime capability gating, bare /compact, real drop vs unmeasured vs explicit compact-failed", async () => {
  // Unknown (undefined) and legacy (false) fail closed; confirmed runtime capability (true) enables bare /compact.
  assert.equal(canCompact({ provider: "codex" }), false);
  assert.equal(canCompact({ provider: "codex", compactSupported: false }), false);
  assert.equal(canCompact({ provider: "codex", compactSupported: true }), true);
  assert.equal(canCompact({ provider: "claude", compactSupported: false }), false);
  assert.equal(compactCommand({ provider: "codex", compactSupported: true }, "keep everything"), "/compact");

  // Unknown/legacy skips with no sends and no label writes (explicit labelOwnership: "none").
  for (const extra of [{}, { compactSupported: false }]) {
    const a = { ...K("rn-codex-nocap"), provider: "codex", ...extra };
    const s = scripted(a);
    const res = await s.c.run(a, { focus: "x", cap: 150_000, armed: true, labels: {} });
    assert.deepEqual(res, { outcome: "skipped", reason: "no-compact", labelOwnership: "none" });
    assert.equal(compactNotAttempted(res), true);
    assert.equal(s.sends.length + s.labelWrites.length, 0);
  }

  // Fresh runner snapshot downgrading compactSupported to false or omitting it on a changed/unknown session skips before label write or send.
  for (const freshSnap of [
    { status: "idle", sessionId: "S1", compactSupported: false },
    { status: "idle", sessionId: "S2", compactSupported: undefined }, // H1: changed session with unknown/omitted capability
    { status: "idle", compactSupported: undefined }, // H1: unknown legacy snapshot omitting compactSupported
  ]) {
    const a = { ...K("rn-codex-downgrade"), provider: "codex", sessionId: "S1", compactSupported: true };
    const s = scripted(a, { fresh: () => freshSnap });
    const res = await s.c.run(a, { focus: "x", cap: 150_000, armed: true, labels: {} });
    assert.deepEqual(res, { outcome: "skipped", reason: "no-compact", labelOwnership: "none" });
    assert.equal(s.sends.length + s.labelWrites.length, 0);
  }

  // Confirmed Codex with real post-compact drop in same session strictly after boundary -> ok with bare /compact.
  {
    const a = { ...K("rn-codex-ok"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        later(5, { ...STARTED, seq: 10, compactInputSeq: 9 });
        later(10, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 11, compactInputSeq: 9 });
        return { ok: true, queued: false, inputSeq: 9 };
      },
      fresh: (n) => (n === 1
        ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
        : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 42_000, lastSeq: 12 }),
      events: () => [
        ev("input", { seq: 9, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 11, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }),
        ev("usage", { seq: 12, contextTokens: 42_000, sessionId: "S1", compactInputSeq: 9 }),
        ev("turn_done", { seq: 13, compactInputSeq: 9 }),
      ],
    });
    const res = await s.c.run(a, { focus: "keep plan", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "ok");
    assert.equal(res.after, 42_000);
    assert.deepEqual(s.sends.map((x) => x.text), ["/compact"]);
  }

  // H2: concurrent auto-compaction, foreign-session boundary, or events prior to queued manual start never score as own manual compaction or failure.
  {
    const a = { ...K("rn-codex-h2"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        // Prior to queued manual start: stale/early manual boundary & auto failure must both be ignored.
        later(5, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 9 });
        later(8, { kind: "timeline", type: "compacting", active: false, result: "failed", trigger: "auto", sessionId: "S1", seq: 10 });
        later(12, { ...STARTED, seq: 14, compactInputSeq: 13 });
        // After manual start: concurrent auto boundary, foreign session boundary, and auto failure must be ignored.
        later(16, { kind: "timeline", type: "compacted", trigger: "auto", sessionId: "S1", seq: 15, compactInputSeq: 13 });
        later(18, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S-other", seq: 16, compactInputSeq: 13 });
        later(20, { kind: "timeline", type: "compacting", active: false, result: "failed", trigger: "auto", sessionId: "S1", seq: 17, compactInputSeq: 13 });
        // Own correlated manual boundary finally arrives.
        later(28, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 18, compactInputSeq: 13 });
        return { ok: true, queued: true, ahead: 1, inputSeq: 13 };
      },
      fresh: (n) => (n === 1
        ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
        : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 48_000, lastSeq: 19 }),
      events: () => [
        ev("input", { seq: 13, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 18, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 13 }),
        ev("usage", { seq: 19, contextTokens: 48_000, sessionId: "S1", compactInputSeq: 13 }),
        ev("turn_done", { seq: 20, compactInputSeq: 13 }),
      ],
      opts: { timeoutMs: 250, queueTimeoutMs: 250 },
    });
    const res = await s.c.run(a, { focus: "keep plan", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "ok");
    assert.equal(res.after, 48_000);
  }

  // H3: unmeasured, missing post-boundary usage, stale lastSeq, zero meter, or changed session after boundary cannot pass.
  for (const [label, freshAfter, logEvents] of [
    [
      "no-drop",
      { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 11 },
      [ev("input", { seq: 9, text: "/compact", compactManaged: true }), ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }), ev("turn_done", { seq: 11, compactInputSeq: 9 })],
    ],
    [
      "stale-pre-boundary-only",
      { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 42_000, lastSeq: 10 },
      [ev("input", { seq: 9, text: "/compact", compactManaged: true }), ev("usage", { seq: 9, contextTokens: 42_000, sessionId: "S1", compactInputSeq: 9 }), ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }), ev("turn_done", { seq: 11, compactInputSeq: 9 })],
    ],
    [
      "changed-session-after-boundary",
      { status: "idle", sessionId: "S2", compactSupported: true, usedTokens: 42_000, lastSeq: 12 },
      [ev("input", { seq: 9, text: "/compact", compactManaged: true }), ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }), ev("session", { seq: 11, sessionId: "S2" }), ev("usage", { seq: 12, contextTokens: 42_000, sessionId: "S2", compactInputSeq: 9 })],
    ],
    [
      "zero-meter",
      { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 0, lastSeq: 11 },
      [ev("input", { seq: 9, text: "/compact", compactManaged: true }), ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }), ev("usage", { seq: 11, contextTokens: 0, sessionId: "S1", compactInputSeq: 9 })],
    ],
  ]) {
    const a = { ...K(`rn-codex-h3-${label}`), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        later(5, { ...STARTED, seq: 10, compactInputSeq: 9 });
        later(10, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 10, compactInputSeq: 9 });
        return { ok: true, queued: false, inputSeq: 9 };
      },
      fresh: (n) => (n === 1 ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 } : freshAfter),
      events: () => logEvents,
    });
    const res = await s.c.run(a, { focus: "keep plan", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "failed", label);
    assert.equal(res.reason, "unmeasured", label);
    assert.equal(res.uncounted, undefined, `${label}: managed unmeasured failure stays counted for coordinator retry/cooldown`);
    assert.equal(res.labelOwnership, "owned", label);
    assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0], `${label}: owned failure supplies attemptPin`);
    assert.equal(s.labelWrites.length, 1, `${label}: must not roll back before returning owned failure`);
  }

  // Explicit manual compacting(active:false, result:"failed"|"cancelled") fails closed promptly without waiting for timeoutMs.
  for (const result of ["failed", "cancelled"]) {
    const a = { ...K(`rn-codex-${result}`), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        later(5, { ...STARTED, seq: 10, compactInputSeq: 9 });
        later(15, { kind: "timeline", type: "compacting", active: false, result, trigger: "manual", sessionId: "S1", seq: 11, compactInputSeq: 9 });
        later(20, { kind: "turn_ended", outcome: { kind: "completed" }, seq: 12, compactInputSeq: 9 });
        return { ok: true, queued: false, inputSeq: 9 };
      },
      fresh: () => ({ status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }),
      opts: { timeoutMs: 400 },
    });
    const t0 = Date.now();
    const res = await s.c.run(a, { focus: "keep plan", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    const elapsed = Date.now() - t0;
    assert.equal(res.outcome, "failed", result);
    assert.equal(res.reason, "compact-failed", result);
    assert.equal(res.uncounted, undefined, `${result}: managed compact-failed stays counted owned + pin`);
    assert.equal(res.labelOwnership, "owned", result);
    assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0], `${result}: supplies attemptPin`);
    assert.equal(s.labelWrites.length, 1, `${result}: must not roll back before returning owned failure`);
    assert.ok(elapsed < 150, `${result}: expected prompt failure, got ${elapsed}ms`);
  }

  // H1 (r2): runner-side precondition rejection performs full atomic rollback of every stamped key and returns rolled-back (no pin).
  for (const [rejectReason, expectedReason] of [["busy", "busy"], ["session-changed", "no-compact"], ["no-compact", "no-compact"]]) {
    const a = { ...K(`rn-codex-reject-${rejectReason}`), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: () => ({ ok: true, queued: false, rejected: true, reason: rejectReason }),
      fresh: () => ({ status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }),
    });
    const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1", "vs.compact-attempt-at": "2026-12-29T02:00:00.000Z" } });
    assert.deepEqual(res, { outcome: "skipped", reason: expectedReason, labelOwnership: "rolled-back" }, rejectReason);
    assert.equal(a.labels[COMPACTED_AT_LABEL], "", `${rejectReason}: compacted-at restored to absence`);
    assert.equal(a.labels[COMPACT_ATTEMPT_ID_LABEL], "", `${rejectReason}: unique attempt-id restored to absence`);
    assert.equal(a.labels["vs.compact-stage"], "", `${rejectReason}: stage restored to absence`);
    assert.equal(a.labels["vs.compact-count"], "", `${rejectReason}: count restored to absence`);
    assert.equal(a.labels["vs.compact-attempt-at"], "", `${rejectReason}: attempt-at restored to absence`);
  }

  // H2 (r2): valid manual boundary arriving before queued turn_started settles via authoritative inputSeq + compactInputSeq correlation.
  {
    const a = { ...K("rn-codex-h2-early"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        // Boundary (seq 10, compactInputSeq 9) arrives before turn_started.
        later(5, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 10, compactInputSeq: 9 });
        later(15, { kind: "turn_started", seq: 11, compactInputSeq: 9 });
        return { ok: true, queued: true, ahead: 1, inputSeq: 9 };
      },
      fresh: (n) => (n === 1
        ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
        : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 45_000, lastSeq: 11 }),
      events: () => [
        ev("input", { seq: 9, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }),
        ev("usage", { seq: 11, contextTokens: 45_000, sessionId: "S1", compactInputSeq: 9 }),
        ev("turn_done", { seq: 12, compactInputSeq: 9 }),
      ],
    });
    const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "ok");
    assert.equal(res.after, 45_000);
  }

  // H2+M2 (r4): managed runtime attempt with returned inputSeq fails closed on untagged boundary/usage (incomplete log).
  {
    const a = { ...K("rn-codex-m2-untagged"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        later(5, { kind: "turn_started", seq: 10, compactInputSeq: 9 });
        later(10, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 11, compactInputSeq: 9 });
        return { ok: true, queued: false, inputSeq: 9 };
      },
      fresh: (n) => (n === 1
        ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
        : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 42_000, lastSeq: 12 }),
      // Incomplete log: boundary is tagged, but usage is UNTAGGED (missing compactInputSeq) -> must fail closed as unmeasured.
      events: () => [
        ev("input", { seq: 9, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 11, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }),
        ev("usage", { seq: 12, contextTokens: 42_000, sessionId: "S1" }),
        ev("turn_done", { seq: 13, compactInputSeq: 9 }),
      ],
    });
    const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "failed");
    assert.equal(res.reason, "unmeasured");
    assert.equal(res.uncounted, undefined);
    assert.equal(res.labelOwnership, "owned");
    assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0]);
  }

  // H3 (r2): later turn's or later auto-compaction's meter cannot satisfy an unmeasured /compact attempt.
  for (const [label, logEvents] of [
    [
      "later-turn-usage",
      [
        ev("input", { seq: 9, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }),
        ev("turn_done", { seq: 11, compactInputSeq: 9 }),
        ev("input", { seq: 12, text: "next turn" }),
        ev("usage", { seq: 13, contextTokens: 40_000, sessionId: "S1" }),
      ],
    ],
    [
      "later-auto-compact-usage",
      [
        ev("input", { seq: 9, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }),
        ev("compacted", { seq: 11, before: 220_000, trigger: "auto", unmeasured: true, sessionId: "S1" }),
        ev("usage", { seq: 12, contextTokens: 40_000, sessionId: "S1" }),
      ],
    ],
  ]) {
    const a = { ...K(`rn-codex-h3-r2-${label}`), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        later(5, { kind: "turn_started", seq: 10, compactInputSeq: 9 });
        later(10, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 10, compactInputSeq: 9 });
        return { ok: true, queued: false, inputSeq: 9 };
      },
      // Even if fetchAgent now shows 40k from the later turn/auto-compact, this attempt had no usage of its own.
      fresh: (n) => (n === 1
        ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
        : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 40_000, lastSeq: 13 }),
      events: () => logEvents,
    });
    const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "failed", label);
    assert.equal(res.reason, "unmeasured", label);
    assert.equal(res.uncounted, undefined, label);
    assert.equal(res.labelOwnership, "owned", label);
    assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0], label);
  }

  // H2 (r3): delayed earlier turn_ended (seq <= inputSeq) cannot abort a queued /compact attempt.
  {
    const a = { ...K("rn-codex-h2-delayed-end"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        // Delayed turn_ended from earlier turn (seq 7 <= inputSeq 9) arrives before queued /compact starts.
        later(4, { kind: "turn_ended", outcome: { kind: "completed" }, seq: 7 });
        later(10, { kind: "turn_started", seq: 10, compactInputSeq: 9 });
        later(16, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 11, compactInputSeq: 9 });
        return { ok: true, queued: true, ahead: 1, inputSeq: 9 };
      },
      fresh: (n) => (n === 1
        ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
        : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 46_000, lastSeq: 12 }),
      events: () => [
        ev("input", { seq: 9, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 11, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }),
        ev("usage", { seq: 12, contextTokens: 46_000, sessionId: "S1", compactInputSeq: 9 }),
        ev("turn_done", { seq: 13, compactInputSeq: 9 }),
      ],
    });
    const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "ok");
    assert.equal(res.after, 46_000);
  }

  // M1 (r4): initial stamp CAS-checks current labels (before-stamp race), snapshots replaced values, and rolls back only those if still owner (after-stamp race).
  for (const raceMode of ["none", "before-stamp", "after-stamp"]) {
    const a = {
      ...K(`rn-codex-m1-cas-${raceMode}`),
      provider: "codex",
      sessionId: "S1",
      compactSupported: true,
      usedTokens: 220_000,
      lastSeq: 8,
      labels: { role: "lead", "vs.compact-stage": "100000", "vs.compact-count": "1", "vs.compact-attempt-at": "2026-12-29T01:00:00.000Z", [COMPACTED_AT_LABEL]: "2026-12-29T01:00:00.000Z" },
    };
    const casOps = [];
    let sends = 0;
    const runner = {
      subscribeEvents: () => () => {},
      async fetchAgent() {
        const snap = { ...a, labels: { ...a.labels } };
        if (raceMode === "before-stamp" && casOps.length === 0) {
          // Concurrent attempt mutates labels AFTER fetchAgent snapshot and BEFORE our initial stamp CAS runs.
          a.labels["vs.compact-stage"] = "250000";
          a.labels["vs.compact-attempt-at"] = "2026-12-29T02:55:00.000Z";
        }
        return { agent: snap };
      },
      async updateAgent() { throw new Error("unexpected unpinned updateAgent"); },
      async updateLabelsIf(_id, op) {
        casOps.push(op);
        const match = Object.entries(op.ifLabels ?? {}).every(([k, vals]) => vals.includes(String(a.labels[k] ?? "").trim()));
        if (!match) return { applied: false };
        if (op.labels?.[COMPACT_ATTEMPT_ID_LABEL]) {
          const compactReplaced = Object.fromEntries(Object.keys(op.labels).map((k) => [k, a.labels[k] === undefined ? "" : String(a.labels[k])]));
          metaLog.push({ type: "meta", patch: { labels: { ...op.labels } }, compactReplaced });
        }
        a.labels = { ...a.labels, ...op.labels };
        if (casOps.length === 1 && raceMode === "after-stamp") {
          a.labels["vs.compact-attempt-at"] = "2026-12-29T02:59:00.000Z";
          a.labels["vs.compact-stage"] = "250000";
        }
        return { applied: true };
      },
      async sendAgentPrompt() { sends++; return { ok: true, queued: false, rejected: true, reason: "busy" }; },
    };
    const metaLog = [];
    const c = createCompactor({ runner, timeoutMs: 120, settleMs: 20, readEvents: () => metaLog });
    const res = await c.run({ ...a, labels: { ...a.labels } }, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "2", "vs.compact-attempt-at": "2026-12-29T02:30:00.000Z" },
    });
    assert.equal(res.outcome, "skipped", raceMode);
    assert.equal(res.reason, "busy", raceMode);
    if (raceMode === "before-stamp") {
      assert.equal(res.labelOwnership, "none");
      assert.equal(casOps.length, 1, "before-stamp race rejects on initial CAS");
      assert.equal(sends, 0, "before-stamp race never dispatches /compact");
      assert.equal(a.labels["vs.compact-stage"], "250000", "before-stamp race preserves concurrent attempt stage");
      assert.equal(a.labels["vs.compact-attempt-at"], "2026-12-29T02:55:00.000Z", "before-stamp race preserves concurrent attempt timestamp");
    } else if (raceMode === "none") {
      assert.equal(res.labelOwnership, "rolled-back");
      assert.equal(casOps.length, 2, "must perform CAS-pinned rollback");
      assert.equal(a.labels["vs.compact-stage"], "100000", "stage restored for immediate next-idle eligibility");
      assert.equal(a.labels["vs.compact-count"], "1", "count restored");
      assert.equal(a.labels["vs.compact-attempt-at"], "2026-12-29T01:00:00.000Z", "attempt-at restored");
      assert.equal(a.labels[COMPACTED_AT_LABEL], "2026-12-29T01:00:00.000Z", "compacted-at restored");
    } else {
      assert.equal(res.labelOwnership, "lost");
      assert.equal(casOps.length, 2, "after-stamp race attempts CAS rollback");
      assert.equal(a.labels["vs.compact-stage"], "250000", "CAS rollback must never undo newer attempt stage");
      assert.equal(a.labels["vs.compact-attempt-at"], "2026-12-29T02:59:00.000Z", "CAS rollback must never undo newer attempt timestamp");
    }
  }

  // M1 (r5+r6): stale plan (diverged labels, replaced session, or fresh context already below planned crossing) fails closed non-mutating before initial stamp.
  for (const [caseName, freshOverride] of [
    ["diverged-labels", { labels: { role: "lead", "vs.compact-stage": "250000", "vs.compact-count": "2", "vs.compact-attempt-at": "2026-12-29T02:50:00.000Z" } }],
    ["replaced-session", { sessionId: "S2", compactSupported: true }],
    ["context-already-dropped-to-41k", { usedTokens: 41_000 }],
  ]) {
    const staleAgent = {
      ...K(`rn-codex-m1-stale-${caseName}`),
      provider: "codex",
      sessionId: "S1",
      compactSupported: true,
      usedTokens: 220_000,
      lastSeq: 8,
      labels: { role: "lead", "vs.compact-stage": "100000", "vs.compact-count": "1" },
    };
    let labelWrites = 0;
    let sends = 0;
    const runner = {
      subscribeEvents: () => () => {},
      async fetchAgent() {
        return { agent: { ...staleAgent, ...freshOverride } };
      },
      async updateLabelsIf() { labelWrites++; return { applied: true }; },
      async sendAgentPrompt() { sends++; return { ok: true, queued: false }; },
    };
    const c = createCompactor({ runner, timeoutMs: 120, settleMs: 20 });
    const res = await c.run(staleAgent, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" } });
    assert.deepEqual(res, { outcome: "skipped", reason: "stale-plan", labelOwnership: "none" }, caseName);
    assert.equal(c.tried.has(staleAgent.id), false, `${caseName}: stale-plan skip must not mutate tried`);
    assert.equal(labelWrites, 0, `${caseName}: stale plan must not stamp labels`);
    assert.equal(sends, 0, `${caseName}: stale plan must not dispatch /compact`);
  }

  // H1 (r5) + Bug1133: completed/cancelled dispatched attempt stays counted owned + attemptPin (no rollback write in compactor),
  // so newer attempt labels cannot be overwritten by compactor OR by a consumer CAS using res.attemptPin.
  {
    const a = {
      ...K("rn-codex-h1-cancel-cas"),
      provider: "codex",
      sessionId: "S1",
      compactSupported: true,
      usedTokens: 220_000,
      lastSeq: 8,
      labels: { role: "lead", "vs.compact-stage": "100000", "vs.compact-count": "1", [COMPACTED_AT_LABEL]: "2026-12-29T01:00:00.000Z" },
    };
    const listeners = new Set();
    let casCount = 0;
    let sentClientMsgId = null;
    const runner = {
      subscribeEvents: (l) => { listeners.add(l); return () => listeners.delete(l); },
      async fetchAgent() { return { agent: { ...a, labels: { ...a.labels } } }; },
      async updateLabelsIf(_id, op) {
        casCount++;
        const match = Object.entries(op.ifLabels ?? {}).every(([k, vals]) => vals.includes(String(a.labels[k] ?? "").trim()));
        if (!match) return { applied: false };
        a.labels = { ...a.labels, ...op.labels };
        return { applied: true };
      },
      async sendAgentPrompt(_id, _text, opts) {
        sentClientMsgId = opts?.clientMsgId ?? null;
        // Newer attempt overwrites labels before queued cancellation arrives.
        a.labels["vs.compact-count"] = "5";
        a.labels[COMPACTED_AT_LABEL] = "2026-12-29T02:59:59.000Z";
        a.labels[COMPACT_ATTEMPT_ID_LABEL] = "newer-attempt-id";
        setTimeout(() => {
          for (const l of listeners) l({ agentId: a.id, kind: "timeline", type: "compacting", active: false, result: "cancelled", trigger: "manual", sessionId: "S1", seq: 10, compactInputSeq: 9 });
        }, 10);
        return { ok: true, queued: true, ahead: 1, inputSeq: 9 };
      },
    };
    const c = createCompactor({
      runner, timeoutMs: 200, queueTimeoutMs: 200, settleMs: 20,
      readEvents: () => (sentClientMsgId ? [ev("input", { seq: 9, text: "/compact", compactManaged: true, clientMsgId: sentClientMsgId, compactSessionId: "S1" })] : []),
    });
    const res = await c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" } });
    assert.equal(res.outcome, "failed");
    assert.equal(res.reason, "compact-failed");
    assert.equal(res.uncounted, undefined, "counted failure must not report uncounted");
    assert.equal(res.labelOwnership, "owned");
    assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0]);
    assert.equal(casCount, 1, "compactor must not roll back before returning owned failure");
    // Consumer CAS with res.attemptPin rejects cleanly because newer attempt took ownership.
    const consumerCas = await runner.updateLabelsIf(a.id, { labels: { "vs.compact-stage": "" }, ...res.attemptPin });
    assert.deepEqual(consumerCas, { applied: false });
    assert.equal(a.labels["vs.compact-count"], "5", "newer count remains intact");
    assert.equal(a.labels[COMPACTED_AT_LABEL], "2026-12-29T02:59:59.000Z", "newer compacted-at remains intact");
  }

  // M2 (r5): summary and spend are bound strictly to this managed attempt; never borrow later unrelated turn/compaction summary or spend.
  {
    const a = { ...K("rn-codex-m2-bound-spend"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
    const s = scripted(a, {
      onSend: (_n, later) => {
        later(5, { kind: "turn_started", seq: 10, compactInputSeq: 9 });
        later(10, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 11, compactInputSeq: 9 });
        return { ok: true, queued: false, inputSeq: 9 };
      },
      fresh: (n) => (n === 1
        ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
        : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 43_000, lastSeq: 15 }),
      events: () => [
        ev("turn_done", { seq: 8, costUsd: 1.0 }),
        ev("input", { seq: 9, text: "/compact", compactManaged: true }),
        ev("compacted", { seq: 11, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1", compactInputSeq: 9 }),
        ev("usage", { seq: 12, contextTokens: 43_000, inputTokens: 1000, outputTokens: 200, sessionId: "S1", compactInputSeq: 9 }),
        ev("turn_done", { seq: 13, costUsd: 1.12, compactInputSeq: 9 }),
        // Later unrelated compaction with different summary and higher spend must NEVER be borrowed.
        ev("input", { seq: 14, text: "/compact" }),
        ev("output", { seq: 15, text: "LATER UNRELATED SUMMARY" }),
        ev("compacted", { seq: 16, before: 180_000, trigger: "manual", summary: "LATER UNRELATED SUMMARY" }),
        ev("usage", { seq: 17, contextTokens: 30_000, inputTokens: 50_000, outputTokens: 5_000 }),
        ev("turn_done", { seq: 18, costUsd: 5.99 }),
      ],
    });
    const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
    assert.equal(res.outcome, "ok");
    assert.equal(res.after, 43_000);
    assert.equal(res.costUsd, 0.12, "spend must come from exact managed attempt, not later turn");
    assert.equal(res.tokens, 1200, "tokens must come from exact managed attempt");
    assert.equal(res.summary, undefined, "must not borrow later unrelated summary");
    assert.equal(res.labelOwnership, "owned");
    assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0], "owned attempt supplies unique attempt id pin");
    assert.deepEqual(res.attemptPin.ifLabels.role, [""], "absent projected role pins to ['']");
    assert.deepEqual(res.attemptPin.ifLabels.team, [""], "absent projected team pins to ['']");
    assert.deepEqual(res.attemptPin.ifLabels.squad, [""], "absent projected squad pins to ['']");
    assert.deepEqual(res.attemptPin.ifLabels.lane, [""], "absent projected lane pins to ['']");
    assert.equal(res.attemptPin.ifArchived, false);
  }

  // Ownership contract: unique attempt-id prevents ABA across identical timestamp/stage/count; no unguarded fallback without CAS;
  // explicit none for all pre-stamp skips; rolled-back vs lost on CAS miss/error; H1/H2/M1/M2/M3/L1 invariants.
  {
    // 1. No managed unguarded fallback when atomic CAS is unavailable (missing updateLabelsIf -> none; generic 404 -> reconciles unapplied via lastSeq -> none, or ambiguous -> lost).
    for (const [mode, lastSeq, expectedOwnership] of [["missing", 8, "none"], ["404-unapplied", 8, "none"], ["404-ambiguous", undefined, "lost"]]) {
      let unguardedWrites = 0;
      let sends = 0;
      const a = { ...K(`rn-codex-nocas-${mode}`), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, ...(lastSeq !== undefined ? { lastSeq } : {}), labels: { role: "lead", team: "t1", lane: "l1" } };
      const runner = {
        subscribeEvents: () => () => {},
        async fetchAgent() { return { agent: { ...a, labels: { ...a.labels } } }; },
        async updateAgent() { unguardedWrites++; },
        ...(mode.startsWith("404") ? { async updateLabelsIf() { const err = new Error("not found"); err.status = 404; throw err; } } : {}),
        async sendAgentPrompt() { sends++; return { ok: true, queued: false, inputSeq: 9 }; },
      };
      const c = createCompactor({ runner, timeoutMs: 120, settleMs: 20, readEvents: () => [] });
      const res = await c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
      assert.equal(res.outcome, "failed", mode);
      assert.equal(res.reason, "label-write", mode);
      assert.equal(res.labelOwnership, expectedOwnership, mode);
      assert.equal(res.attemptPin, undefined, mode);
      assert.equal(unguardedWrites, 0, `${mode}: managed attempt must never fall back to unguarded updateAgent`);
      assert.equal(sends, 0, `${mode}: must not dispatch /compact without atomic CAS`);
    }

    // 2. Explicit labelOwnership: "none" on pre-stamp busy / already-compacted / missing-session (M2) / retired-role (M3) skips.
    {
      const busyAgent = { ...K("rn-codex-pre-busy"), provider: "codex", sessionId: "S1", compactSupported: true, status: "running" };
      const sBusy = scripted(busyAgent);
      assert.deepEqual(await sBusy.c.run(busyAgent, { focus: "x", cap: 150_000, armed: true, labels: {} }), { outcome: "skipped", reason: "busy", labelOwnership: "none" });
      const alreadyAgent = { ...K("rn-codex-pre-already"), provider: "codex", sessionId: "S1", compactSupported: true, labels: { [COMPACTED_AT_LABEL]: "2026-12-29T00:00:00.000Z" } };
      const sAlready = scripted(alreadyAgent);
      assert.deepEqual(await sAlready.c.run(alreadyAgent, { focus: "x", cap: 150_000, armed: false }), { outcome: "skipped", reason: "already-compacted", labelOwnership: "none" });
      // M2: missing sessionId on either planned or fresh snapshot -> stale-plan, zero stamp/send.
      for (const [m2Name, plannedSid, freshSid] of [["missing-planned-sid", undefined, "S1"], ["missing-fresh-sid", "S1", ""]]) {
        const aM2 = { ...K(`rn-codex-m2-${m2Name}`), provider: "codex", ...(plannedSid ? { sessionId: plannedSid } : {}), compactSupported: true, usedTokens: 220_000 };
        const sM2 = scripted(aM2, { fresh: () => ({ status: "idle", sessionId: freshSid, compactSupported: true, usedTokens: 220_000 }) });
        assert.deepEqual(await sM2.c.run(aM2, { focus: "x", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000" } }), { outcome: "skipped", reason: "stale-plan", labelOwnership: "none" }, m2Name);
        assert.equal(sM2.sends.length + sM2.labelWrites.length, 0, m2Name);
      }
      // M3: retired role skipped pre-stamp with role-changed, zero stamp/send.
      const retiredAgent = { ...K("rn-codex-m3-retired"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, labels: { role: "former-lead", team: "t1", lane: "l1" } };
      const sRet = scripted(retiredAgent);
      assert.deepEqual(await sRet.c.run(retiredAgent, { focus: "x", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000" } }), { outcome: "skipped", reason: "role-changed", labelOwnership: "none" });
      assert.equal(sRet.sends.length + sRet.labelWrites.length, 0);
    }

    // 3. Full rollback on positively proven pre-dispatch send error (status: 0) restores EVERY stamped key preserving exact raw prior values (L1).
    {
      const a = {
        ...K("rn-codex-full-rb-send"),
        provider: "codex",
        sessionId: "S1",
        compactSupported: true,
        usedTokens: 220_000,
        labels: { role: "lead", team: "t1", lane: "l1", "vs.compact-count": "  1  ", [COMPACTED_AT_LABEL]: " 2026-12-29T01:00:00.000Z " },
      };
      const s = scripted(a, {
        onSend: () => { throw Object.assign(new Error("runner not running"), { status: 0 }); },
        fresh: () => ({ status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, labels: { ...a.labels } }),
      });
      const res = await s.c.run(a, {
        focus: "keep",
        cap: 150_000,
        armed: true,
        labels: { "vs.compact-stage": "150000", "vs.compact-count": "2", "vs.compact-attempt-at": "2026-12-29T02:00:00.000Z" },
      });
      assert.equal(res.outcome, "failed");
      assert.equal(res.reason, "send");
      assert.equal(res.uncounted, true);
      assert.equal(res.labelOwnership, "rolled-back");
      assert.equal(res.attemptPin, undefined, "rolled-back must not repin restored previous labels");
      assert.equal(a.labels["vs.compact-stage"], "", "absent stage restored to ''");
      assert.equal(a.labels["vs.compact-attempt-at"], "", "absent attempt-at restored to ''");
      assert.equal(a.labels[COMPACT_ATTEMPT_ID_LABEL], "", "absent unique attempt-id restored to ''");
      assert.equal(a.labels["vs.compact-count"], "  1  ", "L1: exact raw prior count restored");
      assert.equal(a.labels[COMPACTED_AT_LABEL], " 2026-12-29T01:00:00.000Z ", "L1: exact raw prior compacted-at restored");
    }

    // 4. H1: ambiguous transport error (err.transport=true, no reconciled log input) NEVER rolls back -> keeps owned + attemptPin.
    {
      const a = { ...K("rn-codex-h1-ambiguous"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, labels: { role: "lead", team: "t1", lane: "l1" } };
      const s = scripted(a, {
        onSend: () => { throw Object.assign(new Error("socket closed"), { status: 504, transport: true, code: "ECONNRESET" }); },
        fresh: () => ({ status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, labels: { ...a.labels } }),
        events: () => [],
      });
      const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
      assert.equal(res.outcome, "failed");
      assert.equal(res.reason, "send");
      assert.equal(res.uncounted, undefined, "ambiguous transport must not report uncounted");
      assert.equal(res.labelOwnership, "owned", "ambiguous transport must keep ownership");
      assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0]);
      assert.equal(s.labelWrites.length, 1, "must never roll back on ambiguous transport");
    }

    // 5. H2: managed send returning 2xx WITHOUT inputSeq (and no reconciled log input) fails closed as missing-identity, never falling through to legacy untagged path.
    {
      const a = { ...K("rn-codex-h2-missing-id"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 };
      const s = scripted(a, {
        onSend: (_n, later) => {
          later(5, { kind: "timeline", type: "compacted", trigger: "manual", sessionId: "S1", seq: 10 });
          return { ok: true, queued: false }; // missing inputSeq
        },
        fresh: (n) => (n === 1
          ? { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8 }
          : { status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 40_000, lastSeq: 12 }),
        events: () => [
          ev("input", { seq: 9, text: "/compact", compactManaged: true, clientMsgId: "other-attempt-id" }),
          ev("compacted", { seq: 10, before: 220_000, trigger: "manual", unmeasured: true, sessionId: "S1" }),
          ev("usage", { seq: 11, contextTokens: 40_000, sessionId: "S1" }),
        ],
      });
      const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
      assert.equal(res.outcome, "failed");
      assert.equal(res.reason, "missing-identity");
      assert.equal(res.labelOwnership, "owned");
      assert.ok(res.attemptPin?.ifLabels?.[COMPACT_ATTEMPT_ID_LABEL]?.[0]);
    }

    // 6. M1: durable pre-delivery drop (preDelivery: true) routes to full atomic CAS rollback -> rolled-back (no pin);
    // while in-flight cancel stays counted owned + pin.
    {
      const a = { ...K("rn-codex-m1-predelivery"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8, labels: { role: "Buddy", squad: "sq-1", lane: "l1" } };
      let capturedGuard = null;
      let sentClientMsgId = null;
      const listeners = new Set();
      const labelWrites = [];
      const metaLog = [];
      const runner = {
        subscribeEvents: (l) => { listeners.add(l); return () => listeners.delete(l); },
        async fetchAgent() { return { agent: { ...a, labels: { ...a.labels } } }; },
        async updateLabelsIf(_id, op) {
          const match = Object.entries(op.ifLabels ?? {}).every(([k, vals]) => vals.includes(String(a.labels[k] ?? "").trim()));
          if (!match) return { applied: false };
          if (op.labels?.[COMPACT_ATTEMPT_ID_LABEL]) {
            const compactReplaced = Object.fromEntries(Object.keys(op.labels).map((k) => [k, a.labels[k] === undefined ? "" : String(a.labels[k])]));
            metaLog.push({ type: "meta", patch: { labels: { ...op.labels } }, compactReplaced });
          }
          labelWrites.push(op);
          a.labels = { ...a.labels, ...op.labels };
          return { applied: true };
        },
        async sendAgentPrompt(_id, _text, opts) {
          capturedGuard = opts.compactGuard;
          sentClientMsgId = opts.clientMsgId ?? null;
          setTimeout(() => {
            for (const l of listeners) l({ agentId: a.id, kind: "timeline", type: "compacting", active: false, result: "cancelled", trigger: "manual", preDelivery: true, reason: "no-compact", sessionId: "S1", seq: 10, compactInputSeq: 9 });
          }, 10);
          return { ok: true, queued: true, ahead: 1, inputSeq: 9 };
        },
      };
      const c = createCompactor({
        runner, timeoutMs: 200, queueTimeoutMs: 200, settleMs: 20,
        readEvents: () => [...metaLog, ...(sentClientMsgId ? [ev("input", { seq: 9, text: "/compact", compactManaged: true, clientMsgId: sentClientMsgId, compactSessionId: "S1" })] : [])],
      });
      const res = await c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1", "vs.compact-attempt-at": "2026-12-29T02:00:00.000Z" } });
      // M3: canonical role alias Buddy -> brainstorm + squad fallback + raw projected inputs pinned.
      assert.equal(capturedGuard.expectedRole, "brainstorm");
      assert.equal(capturedGuard.expectedTeam, "sq-1");
      assert.equal(capturedGuard.expectedLane, "l1");
      assert.deepEqual(labelWrites[0].ifLabels.role, ["Buddy"]);
      assert.deepEqual(labelWrites[0].ifLabels.team, [""]);
      assert.deepEqual(labelWrites[0].ifLabels.squad, ["sq-1"]);
      assert.deepEqual(labelWrites[0].ifLabels.lane, ["l1"]);
      // M1: proven pre-delivery drop -> full rollback, no pin.
      assert.deepEqual(res, { outcome: "skipped", reason: "no-compact", labelOwnership: "rolled-back" });
      assert.equal(a.labels["vs.compact-stage"], "");
      assert.equal(a.labels["vs.compact-count"], "");
      assert.equal(a.labels["vs.compact-attempt-at"], "");
      assert.equal(a.labels[COMPACTED_AT_LABEL], "");
      assert.equal(a.labels[COMPACT_ATTEMPT_ID_LABEL], "");
    }

    // 7. Anti-ABA: two attempts with identical timestamp/stage/count get distinct vs.compact-attempt-id;
    // pre-dispatch rollback of attempt 1 after attempt 2 replaces it with identical timestamp/stage/count misses CAS -> labelOwnership: "lost".
    {
      const sameTs = "2026-12-29T02:00:00.000Z";
      const a = {
        ...K("rn-codex-aba"),
        provider: "codex",
        sessionId: "S1",
        compactSupported: true,
        usedTokens: 220_000,
        lastSeq: 8,
        labels: { role: "lead", team: "t1", lane: "l1" },
      };
      const seenIf = [];
      const metaLog = [];
      const runner = {
        subscribeEvents: () => () => {},
        async fetchAgent() { return { agent: { ...a, labels: { ...a.labels } } }; },
        async updateLabelsIf(_id, op) {
          seenIf.push(op.ifLabels);
          const match = Object.entries(op.ifLabels ?? {}).every(([k, vals]) => vals.includes(String(a.labels[k] ?? "").trim()));
          if (!match) return { applied: false };
          if (op.labels?.[COMPACT_ATTEMPT_ID_LABEL]) {
            const compactReplaced = Object.fromEntries(Object.keys(op.labels).map((k) => [k, a.labels[k] === undefined ? "" : String(a.labels[k])]));
            metaLog.push({ type: "meta", patch: { labels: { ...op.labels } }, compactReplaced });
          }
          a.labels = { ...a.labels, ...op.labels };
          return { applied: true };
        },
        async sendAgentPrompt() {
          // Simulate a newer attempt with the EXACT same timestamp/stage/count but a different unique attempt-id.
          a.labels = {
            ...a.labels,
            "vs.compact-stage": "150000",
            "vs.compact-count": "1",
            "vs.compact-attempt-at": sameTs,
            [COMPACTED_AT_LABEL]: sameTs,
            [COMPACT_ATTEMPT_ID_LABEL]: "newer-attempt-uuid",
          };
          throw Object.assign(new Error("runner down before dispatch"), { status: 0 });
        },
      };
      const c = createCompactor({ runner, timeoutMs: 200, settleMs: 20, readEvents: () => metaLog });
      const res = await c.run(a, {
        focus: "keep",
        cap: 150_000,
        armed: true,
        labels: { "vs.compact-stage": "150000", "vs.compact-count": "1", "vs.compact-attempt-at": sameTs },
      });
      assert.equal(res.outcome, "failed");
      assert.equal(res.reason, "send");
      assert.equal(res.uncounted, undefined);
      assert.equal(res.labelOwnership, "lost", "ABA replacement with identical timestamp/stage/count must fail CAS rollback -> lost");
      assert.equal(res.attemptPin, undefined);
      assert.equal(a.labels[COMPACT_ATTEMPT_ID_LABEL], "newer-attempt-uuid", "newer attempt ownership must remain intact");
      assert.deepEqual(seenIf[0].role, ["lead"]);
      assert.deepEqual(seenIf[0].team, ["t1"]);
      assert.deepEqual(seenIf[0].squad, [""]);
      assert.deepEqual(seenIf[0].lane, ["l1"]);
      assert.ok(seenIf[1][COMPACT_ATTEMPT_ID_LABEL]?.[0] && seenIf[1][COMPACT_ATTEMPT_ID_LABEL][0] !== "newer-attempt-uuid");
    }

    // 8. Rollback error (updateLabelsIf throws on rollback) -> labelOwnership: "lost" (distinct from "rolled-back").
    {
      let calls = 0;
      const a = { ...K("rn-codex-rb-err"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, labels: { role: "brainstorm", team: "t1", lane: "l1" } };
      const runner = {
        subscribeEvents: () => () => {},
        async fetchAgent() { return { agent: { ...a, labels: { ...a.labels } } }; },
        async updateLabelsIf(_id, op) {
          calls++;
          if (calls === 2) throw new Error("runner 500 on rollback");
          a.labels = { ...a.labels, ...op.labels };
          return { applied: true };
        },
        async sendAgentPrompt() { throw Object.assign(new Error("runner down"), { status: 0 }); },
      };
      const c = createCompactor({ runner, timeoutMs: 120, settleMs: 20 });
      const res = await c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
      assert.equal(res.outcome, "failed");
      assert.equal(res.reason, "send");
      assert.equal(res.labelOwnership, "lost", "rollback error must report lost, never rolled-back");
      assert.equal(res.uncounted, undefined);
      assert.equal(res.attemptPin, undefined);
    }

    // 9. H3: exact tagged pre-delivery drop appearing AFTER a replacement session event in durable log is still reconciled on valid-ack path before timeout!
    {
      const a = { ...K("rn-codex-h3-drop-after-session"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8, labels: { role: "lead", team: "t1", lane: "l1" } };
      const s = scripted(a, {
        // No SSE event emitted (simulating missed SSE); only durable log has replacement session followed by exact tagged pre-delivery drop.
        onSend: () => ({ ok: true, queued: true, ahead: 1, inputSeq: 9 }),
        fresh: () => ({ status: "idle", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8, labels: { ...a.labels } }),
        events: () => [
          ev("input", { seq: 9, text: "/compact", compactManaged: true }),
          ev("session", { seq: 10, sessionId: "S2" }),
          ev("compacting", { seq: 11, active: false, result: "cancelled", trigger: "manual", preDelivery: true, reason: "session-changed", compactInputSeq: 9 }),
        ],
        opts: { timeoutMs: 80, queueTimeoutMs: 80 },
      });
      const res = await s.c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
      assert.deepEqual(res, { outcome: "skipped", reason: "no-compact", labelOwnership: "rolled-back" });
      assert.equal(a.labels["vs.compact-stage"], "");
      assert.equal(a.labels[COMPACT_ATTEMPT_ID_LABEL], "");
    }

    // 10. H1 (r10): acknowledged stamp with empty/missing durable meta.compactReplaced fails closed as "lost" with ZERO rollback write!
    {
      let casCalls = 0;
      const a = { ...K("rn-codex-h1-no-meta-rb"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8, labels: { role: "lead", team: "t1", lane: "l1" } };
      const runner = {
        subscribeEvents: () => () => {},
        async fetchAgent() { return { agent: { ...a, labels: { ...a.labels } } }; },
        async updateLabelsIf(_id, op) {
          casCalls++;
          a.labels = { ...a.labels, ...op.labels };
          return { applied: true };
        },
        async sendAgentPrompt() { return { ok: true, queued: false, rejected: true, reason: "busy" }; },
      };
      // Empty log (no durable meta.compactReplaced record) -> must NOT fall back to snapshot values!
      const c = createCompactor({ runner, timeoutMs: 120, settleMs: 20, readEvents: () => [] });
      const res = await c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
      assert.deepEqual(res, { outcome: "skipped", reason: "busy", labelOwnership: "lost" });
      assert.equal(casCalls, 1, "H1: must fail closed as lost without issuing a guessed rollback write");
    }

    // 11. M2 (r10): exit arriving in durable log AFTER initial read with NO SSE events and NO hardCap is caught by bounded periodic durable check well before timeoutMs!
    {
      let sentClientMsgId = null;
      let exitLogged = false;
      const a = { ...K("rn-codex-m2-periodic"), provider: "codex", sessionId: "S1", compactSupported: true, usedTokens: 220_000, lastSeq: 8, labels: { role: "lead", team: "t1", lane: "l1" } };
      const runner = {
        subscribeEvents: () => () => {}, // silent stream: zero SSE events!
        async fetchAgent() { return { agent: { ...a, labels: { ...a.labels } } }; },
        async updateLabelsIf(_id, op) { a.labels = { ...a.labels, ...op.labels }; return { applied: true }; },
        async sendAgentPrompt(_id, _text, opts) {
          sentClientMsgId = opts.clientMsgId;
          setTimeout(() => { exitLogged = true; }, 60); // lands AFTER initial durable read!
          return { ok: true, queued: false, inputSeq: 9 };
        },
      };
      const c = createCompactor({
        runner, timeoutMs: 1500, queueTimeoutMs: 1500, settleMs: 20, idlePollMs: 50,
        readEvents: () => [
          ...(sentClientMsgId ? [ev("input", { seq: 9, text: "/compact", compactManaged: true, clientMsgId: sentClientMsgId, compactSessionId: "S1" })] : []),
          ...(exitLogged ? [ev("exit", { seq: 10, code: 1, compactInputSeq: 9 })] : []),
        ],
      });
      const t0 = Date.now();
      const res = await c.run(a, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
      const elapsed = Date.now() - t0;
      assert.equal(res.outcome, "failed");
      assert.equal(res.reason, "compact-failed");
      assert.equal(res.labelOwnership, "owned");
      assert.ok(elapsed < 400, `M2: periodic durable check must settle promptly without stream (got ${elapsed}ms vs 1500ms timeout)`);
    }
  }
});
