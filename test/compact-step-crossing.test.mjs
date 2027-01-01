// K2c (docs/PLAN_PER_K2_1124.md): compaction once per threshold CROSSING for leads and Buddies, before each soft handoff
// stage, with a life cap; the hard cap never waits on it.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROVIDERS } from "../server/provider-registry.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { canCompact, createCompactor, LEAD_COMPACT_FOCUS } from "../server/compact-step.mjs";
import {
  COMPACT_COUNT_LABEL,
  COMPACT_LIFE_CAP,
  COMPACT_STAGE_LABEL,
  COMPACT_OUTCOME_LABEL,
  COMPACT_ATTEMPT_AT_LABEL,
  COMPACTED_AT,
  compactPending,
  createCrossingTracker,
} from "../server/compact-crossing.mjs";
import { budget, until } from "./helpers/load-budget.mjs";
import {
  buildPostCompactNote,
  collectPostCompactRecords,
  collectPostCompactRecordsAsync,
  COMPACT_NOTE_COUNT_LABEL,
  COMPACT_NOTE_PENDING_LABEL,
  COMPACT_NOTE_UNKNOWN_WAIT_MS,
  compactMissMetric,
  createLeadHandoffCoordinator,
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_COMPACT_LIFE_CAP,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  POST_COMPACT_NOTE_MAX_CHARS,
  resetLeadHandoffState,
  selfHandoffVerdict,
  SOFT_FLAG_REASON,
  WRITE_HANDOFF_PROMPT,
} from "../server/lead-handoff.mjs";
import { CHIPS_MAX_CHARS } from "../server/context-chips.mjs";
import { clientCollisionSourceId, formatAutoIntakeTitle, openCommitmentLedger } from "../server/commitments.mjs";
import { withReplyLane } from "../server/owner-replies.mjs";

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const FLAG = LEAD_FLAG_DEFAULT;
const AUTO = LEAD_AUTO_HANDOFF_DEFAULT;
const BUDDY_CAP = 150_000; // BRAINSTORM_RESTART_DEFAULT
const REARM_LINE = FLAG * 0.9; // 90% of the lowest stage (the flag)
const IN_BAND = FLAG - 10_000; // under the flag, above both re-arm lines (hysteresis band)

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });

/** Fake runner. r.mode decides what the next `/compact` turn does: ok (-> r.okAfter) | over | timeout | no-boundary | fail. Labels merge (runner fold). */
function makeRunner(mode = "ok") {
  const agents = new Map();
  const sent = [];
  const created = [];
  const labelWrites = [];
  const labelIfWrites = [];
  const listeners = new Set();
  let seq = 0;
  const runner = {
    mode, okAfter: 40_000, agents, sent, created, labelWrites, labelIfWrites,
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    emit(ev) { for (const l of listeners) l(ev); },
    async updateAgent(id, { labels }) {
      const a = agents.get(id);
      labelWrites.push({ id, labels: { ...labels } });
      if (a && labels) a.labels = { ...a.labels, ...labels };
    },
    // idea-2821: Runner.updateLabelsIf semantics (compare-and-set in one step); applied writes go to labelIfWrites.
    async updateLabelsIf(id, { labels, ifLabels }) {
      const a = agents.get(id);
      if (!a) throw new Error(`no such agent ${id}`);
      for (const [k, allowed] of Object.entries(ifLabels)) {
        if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
      }
      a.labels = { ...a.labels, ...labels };
      labelIfWrites.push({ id, labels: { ...labels }, ifLabels });
      return { applied: true };
    },
    async sendAgentPrompt(id, text, opts) {
      sent.push({ id, text, ...(opts ? { opts } : {}) });
      if (!text.startsWith("/compact")) return;
      if (runner.mode === "fail") throw new Error("runner down");
      if (runner.mode === "timeout") return;
      if (runner.mode === "no-boundary") { // the /compact turn ends with no compaction boundary event
        setTimeout(() => runner.emit({ kind: "turn_ended", agentId: id, outcome: { kind: "completed" } }), 5);
        return;
      }
      const a = agents.get(id);
      const after = runner.mode === "ok" ? runner.okAfter : a.lastUsage.contextWindowUsedTokens;
      setTimeout(() => {
        runner.emit({ kind: "timeline", agentId: id, seq: ++seq, type: "compacted" });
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
    usage(id, tokens) {
      const a = agents.get(id);
      a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      this.emit({ kind: "agent", agent: { ...a, labels: { ...a.labels } } });
    },
  };
  return runner;
}

function setup(mode = "ok", { compactor, timeoutMs = budget(2000), oneChat = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vs-compact-crossing-")); tmpDirs.push(dir);
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({
      teams: [{
        id: "t",
        name: "T",
        ...(oneChat ? { leadTurnHandoff: 0 } : {}),
        lanes: [{ id: "l", name: "L", ...(oneChat ? { controller: "one-chat" } : {}) }],
      }],
    }),
  );
  process.env.VIBESQUAD_ROOT = dir;
  process.env.VIBESQUAD_HOME = join(dir, "home");
  const r = makeRunner(mode);
  let compactLogCount = 0;
  const c = compactor ?? createCompactor({
    runner: r, timeoutMs, settleMs: 20,
    log: ({ agent, text, teamId, laneId }) => {
      compactLogCount += 1;
      return appendVsLogEntry({ teamId, laneId, agent, type: "metric", text });
    },
  });
  const restarts = [];
  // idea-2880: no injected lead tracker. The lead coordinator's own default (LEAD_COMPACT_LIFE_CAP) is what these tests run.
  const w = startTokenWatcher({ runner: r, rootDir: dir, baseHome: join(dir, "home"), compactor: c, restartBuddy: async (b) => { restarts.push(b); } });
  const laneLog = () => { const p = join(dir, "home", "logs", "t--l.jsonl"); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
  return { r, w, compactor: c, restarts, laneLog, compactLogs: () => compactLogCount };
}

const buddy = (id, extra = {}) => ({ wakeVersion: 1, wakeOrigins: [], id, provider: "claude", title: "Buddy", status: "idle", labels: { role: "brainstorm", team: "t", lane: "l", ...extra } });
const lead = (id, extra = {}) => ({ wakeVersion: 1, wakeOrigins: [], id, provider: "claude", title: "★ L1", status: "idle", cwd: "/x", labels: { role: "lead", team: "t", lane: "l", ord: "1", ...extra } });
const compacts = (r) => r.sent.filter((s) => s.text.startsWith("/compact"));
const texts = (r) => r.sent.map((s) => (s.text.startsWith("/compact") ? "/compact" : s.text === WRITE_HANDOFF_PROMPT ? "packet" : s.text));
/** Emit a usage upsert and wait on an observed condition (preferred) or a short flush tick for no-op checks. */
async function step(r, id, tokens, wait = 120) {
  r.usage(id, tokens);
  if (typeof wait === "function") {
    const ok = await until(wait, 3000);
    assert.ok(ok, `step(${id}, ${tokens}) timed out waiting for condition`);
    await tick(0); // let token-watch's runEvaluate().finally(busy.delete) flush before the next usage event
  } else {
    await tick(wait);
  }
}

// ---- pure tracker ----

test("tracker: armed -> compact; same stage again -> none; higher stage -> compact; drop under 90% of the lowest -> rearm", () => {
  const t = createCrossingTracker();
  const a = { id: "x", labels: {} };
  const p1 = t.decide(a, FLAG + 1, [FLAG, AUTO]);
  assert.equal(p1.action, "compact");
  assert.equal(p1.cap, FLAG);
  assert.deepEqual(p1.labels, { [COMPACT_STAGE_LABEL]: String(FLAG), [COMPACT_COUNT_LABEL]: "1" }); // a patch: compact-step adds vs.compacted-at
  t.record("x", p1.cap, p1.count);
  assert.equal(t.decide(a, FLAG + 9, [FLAG, AUTO]).action, "none"); // mem covers a snapshot without the label yet
  assert.equal(t.decide(a, IN_BAND, [FLAG, AUTO]).action, "none"); // inside the hysteresis band
  const p2 = t.decide(a, AUTO + 1, [FLAG, AUTO]);
  assert.deepEqual([p2.action, p2.cap, p2.count], ["compact", AUTO, 2]);
  t.record("x", p2.cap, p2.count);
  const re = t.decide(a, REARM_LINE - 1, [FLAG, AUTO]);
  assert.equal(re.action, "rearm");
  assert.deepEqual(re.labels, { [COMPACTED_AT]: "", [COMPACT_STAGE_LABEL]: "" }); // only the two keys: never the snapshot (count)
  t.rearm("x", re.count);
  assert.deepEqual(t.decide(a, FLAG, [FLAG, AUTO]).count, 3);
});

test("K2b r1 (Review-Gemini note 2): the post-compact ESTIMATE never re-arms; the next real reading decides", () => {
  const t = createCrossingTracker();
  const est = { id: "x", labels: {}, lastUsage: { contextWindowUsedTokens: 4_000, compactEstimate: true } };
  const p = t.decide(est, BUDDY_CAP + 1, [BUDDY_CAP]);
  t.record("x", p.cap, p.count);
  assert.equal(t.decide(est, 4_000, [BUDDY_CAP]).action, "none", "an estimate under the re-arm line does not re-arm");
  const real = { id: "x", labels: {}, lastUsage: { contextWindowUsedTokens: 4_000 } };
  assert.equal(t.decide(real, 4_000, [BUDDY_CAP]).action, "rearm", "a real reading under it does");
});

test("tracker: pre-K2c label (vs.compacted-at only) reads as one attempt at the lowest stage; life cap from the count label", () => {
  const t = createCrossingTracker();
  const legacy = { id: "x", labels: { [COMPACTED_AT]: "2026-11-20T00:00:00Z" } };
  const withinCooldown = { nowMs: Date.parse("2026-11-20T00:05:00Z") };
  assert.equal(t.decide(legacy, FLAG + 1, [FLAG, AUTO], withinCooldown).action, "none");
  assert.equal(t.decide(legacy, FLAG + 1, [FLAG, AUTO], { nowMs: Date.parse("2026-11-20T00:11:00Z") }).action, "compact");
  assert.deepEqual(t.decide(legacy, AUTO + 1, [FLAG, AUTO], withinCooldown).count, 2);
  assert.equal(t.decide(legacy, 10_000, [FLAG, AUTO]).action, "rearm");
  const spent = { id: "y", labels: { [COMPACT_COUNT_LABEL]: String(COMPACT_LIFE_CAP) } };
  assert.deepEqual(t.decide(spent, FLAG + 1, [FLAG, AUTO]), { action: "life-cap", cap: FLAG, count: COMPACT_LIFE_CAP, labels: { [COMPACT_STAGE_LABEL]: String(FLAG) } });
});

// ---- lead ladder ----

// idea-3849: leads have no compaction life cap (Infinity); Buddies keep COMPACT_LIFE_CAP (5).
test("idea-3849: the lead tracker has no compact life cap (Infinity), while COMPACT_LIFE_CAP stays 5 for Buddies", () => {
  assert.equal(LEAD_COMPACT_LIFE_CAP, Infinity);
  assert.equal(COMPACT_LIFE_CAP, 5);
});

test("idea-2880: a Claude lead at the flag compacts in place first: no nudge, no successor, same id, logged outcome=ok", async () => {
  const { r, w, laneLog, compactLogs } = setup("ok");
  r.agents.set("rn-l", lead("rn-l"));
  await step(r, "rn-l", FLAG - 1);
  assert.equal(r.sent.length, 0, "under the flag: nothing");
  await step(r, "rn-l", FLAG, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
  await step(r, "rn-l", r.okAfter);
  assert.deepEqual(texts(r), ["/compact"]);
  assert.equal(r.created.length, 0);
  const l = r.agents.get("rn-l").labels;
  assert.equal(l.role, "lead");
  assert.equal(l["handoff-nudged"], undefined);
  assert.match(laneLog(), /compact-step lead agent=rn-l outcome=ok/);
  w.stop();
});

for (const [mode, outcome, reason] of [["timeout", "timeout", "turn"], ["no-boundary", "failed", "no-boundary"], ["fail", "failed", "send"]]) {
  test(`Hub80: a lead compaction that ends ${mode} sends no 150k nudge and retries on a later idle`, async () => {
    const { r, w, laneLog, compactLogs } = setup(mode, { timeoutMs: 150 });
    r.agents.set("rn-l", lead("rn-l"));
    await step(r, "rn-l", FLAG + 5, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
    assert.deepEqual(texts(r), ["/compact"]);
    assert.match(laneLog(), new RegExp(`compact-step lead agent=rn-l outcome=${outcome} .*reason=${reason}.*falling through to handoff`));
    // Same idle and running->idle within 10 minutes: does not spin
    await step(r, "rn-l", FLAG + 9);
    assert.equal(compacts(r).length, 1);
    assert.equal(r.agents.get("rn-l").labels["handoff-nudged"], undefined);
    r.agents.get("rn-l").status = "running";
    await step(r, "rn-l", FLAG + 11);
    r.agents.get("rn-l").status = "idle";
    await step(r, "rn-l", FLAG + 13);
    assert.equal(compacts(r).length, 1, "does not retry within 10-min cooldown");
    // Once more than 10 minutes have passed since the last attempt: retries compaction on idle
    const pastCooldown = new Date(Date.now() - 11 * 60_000).toISOString();
    r.agents.get("rn-l").labels["vs.compact-attempt-at"] = pastCooldown;
    r.agents.get("rn-l").labels["vs.compacted-at"] = pastCooldown;
    await step(r, "rn-l", FLAG + 15, () => compactLogs() >= 2 && !compactPending.has("rn-l"));
    assert.equal(compacts(r).length, 2);
    assert.deepEqual(texts(r), ["/compact", "/compact"]);
    w.stop();
  });
}

test("Hub80: a non-Claude lead with no compact path (gemini) sends no 150k nudge and keeps working", async () => {
  const { r, w, laneLog } = setup("ok");
  r.agents.set("rn-g", { ...lead("rn-g"), provider: "gemini" });
  await step(r, "rn-g", FLAG + 5);
  assert.deepEqual(texts(r), []);
  assert.equal(r.agents.get("rn-g").labels[COMPACT_COUNT_LABEL], undefined, "no attempt counted");
  assert.doesNotMatch(laneLog(), /agent=rn-g/);
  w.stop();
});


test("lead: re-armed after the meter drops; the second crossing compacts again (no nudge, same id)", async () => {
  const { r, w, compactLogs } = setup("ok");
  r.agents.set("rn-l", lead("rn-l"));
  await step(r, "rn-l", FLAG + 5, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
  assert.equal(r.agents.get("rn-l").labels[COMPACT_COUNT_LABEL], "1");
  await step(r, "rn-l", 40_000, () => r.agents.get("rn-l").labels[COMPACT_STAGE_LABEL] === ""); // the next turn's upsert, under the re-arm line
  const l = r.agents.get("rn-l").labels;
  assert.deepEqual([l[COMPACTED_AT], l[COMPACT_STAGE_LABEL], l[COMPACT_COUNT_LABEL]], ["", "", "1"]);
  await step(r, "rn-l", FLAG + 7, () => compactLogs() >= 2 && !compactPending.has("rn-l"));
  assert.deepEqual(texts(r), ["/compact", "/compact"]);
  assert.equal(r.agents.get("rn-l").labels[COMPACT_COUNT_LABEL], "2");
  assert.ok(r.agents.get("rn-l").labels[COMPACTED_AT]);
  assert.equal(r.created.length, 0);
  w.stop();
});

test("lead: a compaction that lands inside the hysteresis band is not re-armed: no 2nd /compact, no 150k nudge", async () => {
  const { r, w, compactLogs } = setup("ok");
  r.okAfter = IN_BAND;
  r.agents.set("rn-l", lead("rn-l"));
  await step(r, "rn-l", FLAG + 5, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
  await step(r, "rn-l", IN_BAND);
  await step(r, "rn-l", FLAG + 7);
  assert.deepEqual(texts(r), ["/compact"]);
  w.stop();
});

test("lead: a compaction attempt comes before the 250k packet stage (no 150k nudge); each stage tried once per crossing", async () => {
  const { r, w, compactLogs } = setup("over");
  r.agents.set("rn-l", lead("rn-l"));
  await step(r, "rn-l", FLAG + 5, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
  assert.deepEqual(texts(r), ["/compact"]);
  await step(r, "rn-l", FLAG + 9); // same crossing, same stage: no second attempt (loop guard)
  assert.deepEqual(texts(r), ["/compact"]);
  await step(r, "rn-l", AUTO + 5, () => compactLogs() >= 2 && !compactPending.has("rn-l"));
  assert.deepEqual(texts(r), ["/compact", "/compact"]);
  expireCooldown(r.agents.get("rn-l"));
  await step(r, "rn-l", AUTO + 5, () => texts(r).includes("packet") && !compactPending.has("rn-l"));
  assert.deepEqual(texts(r), ["/compact", "/compact", "/compact", "packet"]);
  assert.equal(r.agents.get("rn-l").labels[COMPACT_STAGE_LABEL], String(AUTO));
  await step(r, "rn-l", AUTO + 9);
  assert.equal(compacts(r).length, 3);
  w.stop();
});

test("lead: an ok compaction at the 250k stage skips the packet stage", async () => {
  const { r, w, compactLogs } = setup("over");
  r.agents.set("rn-l", lead("rn-l"));
  await step(r, "rn-l", FLAG + 5, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
  r.mode = "ok";
  r.okAfter = 200_000;
  r.agents.get("rn-l").lastUsage = { contextWindowUsedTokens: AUTO + 5, inputTokens: AUTO + 5 };
  const res = await w.evaluate({ ...r.agents.get("rn-l"), labels: { ...r.agents.get("rn-l").labels } });
  assert.equal(res.result.stage, "compact");
  assert.deepEqual(texts(r), ["/compact", "/compact"]);
  w.stop();
});

test("lead: a failed compaction sends no 150k nudge and does not spin on the same idle", async () => {
  const { r, w, compactLogs } = setup("fail");
  r.agents.set("rn-l", lead("rn-l"));
  await step(r, "rn-l", FLAG + 5, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
  assert.deepEqual(texts(r), ["/compact"]);
  await step(r, "rn-l", FLAG + 6);
  await step(r, "rn-l", FLAG + 7);
  assert.equal(compacts(r).length, 1);
  assert.equal(r.agents.get("rn-l").labels[COMPACT_STAGE_LABEL], "");
  w.stop();
});

test("lead: no life cap (idea-3849) -> 6th crossing compacts in place with no reason=life-cap and no handoff nudge", async () => {
  const { r, w, laneLog, compactLogs } = setup("ok");
  r.agents.set("rn-l", lead("rn-l"));
  for (let i = 0; i < COMPACT_LIFE_CAP; i++) {
    await step(r, "rn-l", FLAG + 5, () => compactLogs() >= i + 1 && !compactPending.has("rn-l"));
    await step(r, "rn-l", 40_000, () => r.agents.get("rn-l").labels[COMPACT_STAGE_LABEL] === "");
  }
  assert.equal(compacts(r).length, COMPACT_LIFE_CAP);
  await step(r, "rn-l", FLAG + 5, () => compactLogs() >= COMPACT_LIFE_CAP + 1 && !compactPending.has("rn-l"));
  assert.equal(compacts(r).length, COMPACT_LIFE_CAP + 1);
  assert.equal(texts(r).includes("nudge"), false);
  assert.equal(laneLog().includes("reason=life-cap"), false);
  assert.equal(laneLog().split("\n").filter((l) => l.includes("compact-step lead")).length, COMPACT_LIFE_CAP + 1);
  w.stop();
});

test("lead: a busy skip (K2a: running or queued) defers to the next idle: no nudge, no stamp, no attempt counted", async () => {
  const outcomes = [{ outcome: "skipped", reason: "busy" }, { outcome: "ok", after: 40_000 }];
  const calls = [];
  const compactor = { tried: new Set(), run: async (agent, opts) => { calls.push({ labels: { ...agent.labels }, opts }); return outcomes.shift(); } };
  const { r, w } = setup("ok", { compactor });
  r.agents.set("rn-l", lead("rn-l"));
  r.agents.get("rn-l").lastUsage = { contextWindowUsedTokens: FLAG + 5, inputTokens: FLAG + 5 };
  const first = await w.evaluate({ ...r.agents.get("rn-l") });
  assert.equal(first.result.stage, "compact-deferred");
  assert.equal(r.sent.length, 0);
  assert.equal(r.labelWrites.length, 0);
  const second = await w.evaluate({ ...r.agents.get("rn-l") });
  assert.equal(second.result.stage, "compact");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.labels[COMPACT_COUNT_LABEL], "1"); // the busy skip did not count
  assert.equal(calls[1].opts.focus, LEAD_COMPACT_FOCUS);
  assert.equal(calls[1].opts.armed, true); // the crossing tracker is the loop guard (no tried/label workaround)
  assert.equal(calls[1].opts.hardCap, LEAD_HARD_CAP_DEFAULT);
  w.stop();
});

test("lead: the hard cap stays immediate on the raw meter, also when the crossing is armed or a compaction is busy", async () => {
  const compactor = { tried: new Set(), run: async () => ({ outcome: "skipped", reason: "busy" }) };
  const { r, w } = setup("ok", { compactor });
  r.agents.set("rn-l", { ...lead("rn-l"), status: "running" });
  await step(r, "rn-l", LEAD_HARD_CAP_DEFAULT + 1, () => r.created.length === 1);
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
  w.stop();
});

test("lead: a handoff already under way (packet prompted) is not compacted", async () => {
  const { r, w } = setup("ok");
  r.agents.set("rn-l", lead("rn-l", { "handoff-write-prompted": "1", "handoff-nudged": "1" }));
  await step(r, "rn-l", AUTO + 5);
  assert.equal(compacts(r).length, 0);
  w.stop();
});

test("lead: a timed-out attempt stays counted and clears vs.compact-stage for later-idle retry (no 150k nudge)", async () => {
  const { r, w } = setup("timeout", { timeoutMs: 150 });
  r.agents.set("rn-l", lead("rn-l", { [COMPACTED_AT]: "", [COMPACT_STAGE_LABEL]: "", [COMPACT_COUNT_LABEL]: "2" }));
  await step(r, "rn-l", FLAG + 5, () => r.agents.get("rn-l").labels["vs.compact-outcome"] === "timeout" && !compactPending.has("rn-l"));
  const l = r.agents.get("rn-l").labels;
  assert.ok(l[COMPACTED_AT]);
  assert.equal(l[COMPACT_STAGE_LABEL], "");
  assert.equal(l[COMPACT_COUNT_LABEL], "3");
  assert.equal(l["handoff-nudged"], undefined);
  w.stop();
});

test("idea-2912: a lead compaction that never ran (send failed) rolls back count and compacted stamp, clears stage for later-idle retry (never spins)", async () => {
  const { r, w } = setup("fail");
  r.agents.set("rn-l", lead("rn-l", { [COMPACTED_AT]: "", [COMPACT_STAGE_LABEL]: "", [COMPACT_COUNT_LABEL]: "2" }));
  await step(r, "rn-l", FLAG + 5, () => r.agents.get("rn-l").labels["vs.compact-outcome"] === "failed" && !compactPending.has("rn-l"));
  const l = r.agents.get("rn-l").labels;
  assert.equal(l[COMPACTED_AT], "", "no compacted stamp for an attempt that never ran");
  assert.equal(l[COMPACT_STAGE_LABEL], "", "cleared so a later idle can retry");
  assert.equal(l[COMPACT_COUNT_LABEL], "2", "the failed attempt is not counted toward the life cap");
  await step(r, "rn-l", FLAG + 9);
  assert.equal(compacts(r).length, 1, "does not spin on the same idle");
  w.stop();
});

// ---- Buddy path ----

test("buddy: re-armed after the meter drops; second crossing compacts in place with no warning nudge and no restart", async () => {
  const { r, w, restarts, compactLogs } = setup("ok");
  r.agents.set("rn-b", buddy("rn-b"));
  await step(r, "rn-b", BUDDY_CAP + 1, () => compactLogs() >= 1 && !compactPending.has("rn-b"));
  await step(r, "rn-b", 40_000, () => r.agents.get("rn-b").labels[COMPACT_STAGE_LABEL] === "");
  const l = r.agents.get("rn-b").labels;
  assert.equal(l[COMPACT_STAGE_LABEL], "");
  await step(r, "rn-b", BUDDY_CAP + 2, () => compactLogs() >= 2 && !compactPending.has("rn-b"));
  assert.equal(compacts(r).length, 2);
  assert.equal(restarts.length, 0);
  w.stop();
});

test("buddy: no re-arm inside the hysteresis band -> stays below 250k without restarting", async () => {
  const { r, w, restarts, compactLogs } = setup("ok");
  r.okAfter = 140_000;
  r.agents.set("rn-b", buddy("rn-b"));
  await step(r, "rn-b", BUDDY_CAP + 1, () => compactLogs() >= 1 && !compactPending.has("rn-b"));
  await step(r, "rn-b", 140_000);
  await step(r, "rn-b", BUDDY_CAP + 2);
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0, "never restarts below 250k");
  w.stop();
});

// K2b r1: agy's meter after /compact is the adapter's estimate (the summary) until the next real turn. A compaction that did not
// shrink the session must not re-arm on that estimate and compact again at the next turn: the real reading restarts instead.
const estimate = (r, id, tokens) => {
  const a = r.agents.get(id);
  a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens, compactEstimate: true };
  r.emit({ kind: "agent", agent: { ...a, labels: { ...a.labels } } });
};
test("K2b r1: agy Buddy: post-compact estimate does not re-arm; still-over reading below 250k never restarts", async () => {
  const { r, w, restarts, compactLogs } = setup("ok");
  r.okAfter = 4_000;
  r.agents.set("rn-b", { ...buddy("rn-b"), provider: "antigravity-cli" });
  await step(r, "rn-b", BUDDY_CAP + 1, () => compactLogs() >= 1 && !compactPending.has("rn-b"));
  assert.equal(compacts(r).length, 1);
  const writes = r.labelWrites.length;
  estimate(r, "rn-b", 4_000);
  await tick(100);
  assert.equal(r.labelWrites.length, writes, "no re-arm write on the estimate");
  assert.equal(r.agents.get("rn-b").labels[COMPACT_STAGE_LABEL], String(BUDDY_CAP));
  await step(r, "rn-b", BUDDY_CAP + 2);
  assert.equal(compacts(r).length, 1, "this crossing was tried: no immediate second /compact");
  assert.equal(restarts.length, 0, "never restarts below 250k");
  w.stop();
});

test("K2b r1: agy lead: the post-compact estimate does not re-arm; a still-over real reading sends no 150k nudge and no 2nd /compact", async () => {
  const { r, w, compactLogs } = setup("ok");
  r.okAfter = 4_000;
  r.agents.set("rn-l", { ...lead("rn-l"), provider: "antigravity-cli" });
  const AGY = 35_000; // lead-handoff PROVIDER_PREAMBLE_TOKENS: the agy lead ladder runs on working tokens
  await step(r, "rn-l", FLAG + AGY + 5, () => compactLogs() >= 1 && !compactPending.has("rn-l"));
  assert.equal(compacts(r).length, 1);
  estimate(r, "rn-l", 4_000);
  await tick(100);
  assert.equal(r.agents.get("rn-l").labels[COMPACT_STAGE_LABEL], String(FLAG), "not re-armed on the estimate");
  await step(r, "rn-l", FLAG + AGY + 7);
  assert.deepEqual(texts(r), ["/compact"]);
  w.stop();
});

test("buddy: a failed compaction does not fall through to restart below 250k", async () => {
  const { r, w, restarts } = setup("fail");
  r.agents.set("rn-b", buddy("rn-b"));
  await step(r, "rn-b", BUDDY_CAP + 1);
  await tick(100);
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0, "failed compact below 250k must never restart");
  w.stop();
});

test("buddy: no life cap below 250k; keeps compacting in place", async () => {
  assert.equal(COMPACT_LIFE_CAP, 5);
  const { r, w, restarts, compactLogs } = setup("ok");
  r.agents.set("rn-b", buddy("rn-b", { [COMPACT_COUNT_LABEL]: String(COMPACT_LIFE_CAP) }));
  await step(r, "rn-b", BUDDY_CAP + 1, () => compactLogs() >= 1 && !compactPending.has("rn-b"));
  assert.equal(compacts(r).length, 1);
  assert.equal(restarts.length, 0);
  w.stop();
});

test("buddy: a busy skip defers (no restart, not counted); the next idle compacts", async () => {
  const outcomes = [{ outcome: "skipped", reason: "busy" }, { outcome: "ok", after: 40_000 }];
  const calls = [];
  const compactor = { tried: new Set(), run: async (_agent, opts) => { calls.push({ ...opts.labels }); return outcomes.shift(); } };
  const { r, w, restarts } = setup("ok", { compactor });
  r.agents.set("rn-b", buddy("rn-b"));
  await step(r, "rn-b", BUDDY_CAP + 1, () => calls.length === 1);
  assert.equal(restarts.length, 0);
  await step(r, "rn-b", BUDDY_CAP + 2, () => calls.length === 2);
  assert.equal(restarts.length, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][COMPACT_COUNT_LABEL], "1");
  w.stop();
});

// ---- K2a+K2c fix round ----

test("tracker: re-arm needs a real drop -- 25% under the tried stage as well as under 90% of the lowest stage", () => {
  const t = createCrossingTracker();
  const a = { id: "x", labels: {} };
  t.record("x", FLAG, 1);
  assert.equal(t.decide(a, FLAG * 0.8, [FLAG, AUTO]).action, "none"); // under 90% of the flag, but less than a 25% drop from it
  assert.equal(t.decide(a, FLAG * 0.75, [FLAG, AUTO]).action, "none");
  assert.equal(t.decide(a, FLAG * 0.75 - 1, [FLAG, AUTO]).action, "rearm");
  t.record("y", AUTO, 2);
  assert.equal(t.decide({ id: "y", labels: {} }, REARM_LINE - 1, [FLAG, AUTO]).action, "rearm"); // 250k stage: the 90%-of-flag line binds
});

test("lead: an ok compaction clears any legacy stale soft flag (needs-you trio, handoff-nudged/-flagged) with no 150k nudge", async () => {
  const { r, w, compactLogs } = setup("over");
  r.agents.set("rn-l", lead("rn-l", { "handoff-nudged": "1", "handoff-flagged": "1", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" }));
  r.mode = "ok";
  await step(r, "rn-l", AUTO + 5, () => compactLogs() >= 1 && r.agents.get("rn-l").labels["handoff-nudged"] === "" && !compactPending.has("rn-l"));
  const l = r.agents.get("rn-l").labels;
  assert.deepEqual([l["needs-you"], l["needs-you-reason"], l["needs-you-at"], l["handoff-nudged"], l["handoff-flagged"]], ["", "", "", "", ""]);
  assert.deepEqual(texts(r), ["/compact"]);
  w.stop();
});

test("lead: re-arm clears the soft flag too, but never an owner-facing needs-you that is not the soft flag's", async () => {
  const { r, w } = setup("ok");
  r.agents.set("rn-l", lead("rn-l", { [COMPACT_STAGE_LABEL]: String(FLAG), [COMPACT_COUNT_LABEL]: "1", "handoff-nudged": "1", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" }));
  r.agents.set("rn-m", lead("rn-m", { [COMPACT_STAGE_LABEL]: String(FLAG), [COMPACT_COUNT_LABEL]: "1", "handoff-nudged": "1", "needs-you": "pick a schema", ord: "2" }));
  await step(r, "rn-l", 40_000, () => r.agents.get("rn-l").labels["handoff-nudged"] === "");
  await step(r, "rn-m", 40_000, () => r.agents.get("rn-m").labels["handoff-nudged"] === "");
  assert.deepEqual([r.agents.get("rn-l").labels["needs-you"], r.agents.get("rn-l").labels["handoff-nudged"]], ["", ""]);
  assert.deepEqual([r.agents.get("rn-m").labels["needs-you"], r.agents.get("rn-m").labels["handoff-nudged"]], ["pick a schema", ""]);
  // The lead re-arm patch goes through labels-if, pinned on the role read (rn-1a3f39c65dcf: never a snapshot, never a role).
  const rearm = r.labelIfWrites.find((x) => x.id === "rn-m" && COMPACT_STAGE_LABEL in x.labels);
  assert.equal(COMPACT_COUNT_LABEL in rearm.labels, false); // a patch: the count is never written back from a snapshot
  assert.equal("role" in rearm.labels, false);
  assert.deepEqual(rearm.ifLabels.role, ["lead"]);
  assert.equal(r.labelWrites.some((x) => x.id === "rn-m" && "role" in x.labels), false);
  w.stop();
});

test("lead: a compaction in flight (shared pending) defers another coordinator's soft stages and bounds the hard-cap wait", async () => {
  const { r, w } = setup("ok");
  r.agents.set("rn-l", lead("rn-l"));
  const pending = new Set(["rn-l"]);
  let clock = 1_000_000;
  const http = createLeadHandoffCoordinator({
    rootDir: process.env.VIBESQUAD_ROOT, baseHome: process.env.VIBESQUAD_HOME, compactPending: pending,
    hardCapCompactWaitMs: 1_000, now: () => clock,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }), sendMessage: (id, text) => r.sendAgentPrompt(id, text),
    createAgent: (p) => r.createAgent(p), listAgents: async () => [...r.agents.values()], getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });
  const res = await http.evaluateLead({ ...r.agents.get("rn-l"), lastUsage: { contextWindowUsedTokens: FLAG + 5 } });
  assert.equal(res.stage, "compact-deferred");
  assert.equal(r.sent.length, 0);
  // bug-3849b: hard cap defers while a compaction is actively running, bounded by hardCapCompactWaitMs.
  const waiting = await http.evaluateLead({ ...r.agents.get("rn-l"), lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 1 } });
  assert.equal(waiting.stage, "compact-deferred");
  assert.equal(waiting.hardCapWaiting, true);
  assert.equal(r.created.length, 0);
  // Once the wait bound expires (hung compaction), Stage 4 (hard-300) acts.
  clock += 1_500;
  const hard = await http.evaluateLead({ ...r.agents.get("rn-l"), lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 1 } });
  assert.equal(hard.stage, "hard-300");
  assert.equal(r.created.length, 1);
  w.stop();
});

test("lead: a self handoff through another coordinator (shared slot maps) is under way: no compaction", async () => {
  resetLeadHandoffState();
  const { r, w } = setup("ok");
  r.agents.set("rn-l", lead("rn-l"));
  const http = createLeadHandoffCoordinator({
    rootDir: process.env.VIBESQUAD_ROOT, baseHome: process.env.VIBESQUAD_HOME, sharedSlots: true,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }), sendMessage: (id, text) => r.sendAgentPrompt(id, text),
    createAgent: (p) => r.createAgent({ ...p, labels: p.labels }), listAgents: async () => [...r.agents.values()], getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });
  const res = await http.triggerSelfHandoff(r.agents.get("rn-l"));
  assert.equal(res.ok, true, JSON.stringify(res));
  await step(r, "rn-l", FLAG + 5, 200);
  assert.equal(compacts(r).length, 0);
  w.stop();
  resetLeadHandoffState();
});

test("lead: a compaction stopped at the hard cap (reason=hard-cap) hands off in the same evaluation", async () => {
  const compactor = { tried: new Set(), run: async () => ({ outcome: "failed", reason: "hard-cap", rawUsed: LEAD_HARD_CAP_DEFAULT + 10 }) };
  const { r, w } = setup("ok", { compactor });
  r.agents.set("rn-l", lead("rn-l"));
  r.agents.get("rn-l").lastUsage = { contextWindowUsedTokens: AUTO + 5, inputTokens: AUTO + 5 };
  const res = await w.evaluate({ ...r.agents.get("rn-l") });
  assert.equal(res.result.stage, "hard-300");
  assert.equal(r.created.length, 1);
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
  w.stop();
});

test("buddy: no life-cap restart even after server restart below 250k", async () => {
  const { r, w, restarts } = setup("ok");
  r.agents.set("rn-b", buddy("rn-b", { [COMPACT_COUNT_LABEL]: String(COMPACT_LIFE_CAP) }));
  await step(r, "rn-b", BUDDY_CAP + 1, () => restarts.length === 0 && !compactPending.has("rn-b"));
  assert.equal(restarts.length, 0);
  w.stop();
  const w2 = startTokenWatcher({ runner: r, rootDir: process.env.VIBESQUAD_ROOT, baseHome: process.env.VIBESQUAD_HOME, compactor: createCompactor({ runner: r }), restartBuddy: async (b) => { restarts.push(b); } });
  await step(r, "rn-b", BUDDY_CAP + 2);
  assert.equal(restarts.length, 0);
  w2.stop();
});

// ---- One Chat Never Ends (N1) ----

function setupOneChat(mode = "ok", extra = {}) {
  return setup(mode, { ...extra, oneChat: true });
}

// Independent of the unsupported-provider policy. A repeated pre-compact
// reading at idle must never rotate an otherwise healthy lead.
for (const [status, scenario] of [["idle", "ordinary no-rotation"], ["running", "busy then cooling"]]) {
  test(`N1 amendment: 260k ${scenario}`, async (t) => {
    const { r, w } = setupOneChat();
    t.after(() => w.stop());
    const a = { ...lead(`rn-healthy-${status}`), status };
    r.agents.set(a.id, a);
    const evaluate = () => {
      a.lastUsage = { contextWindowUsedTokens: 260_000 };
      return w.evaluate({ ...a });
    };
    if (status === "running") {
      assert.equal((await evaluate()).result.stage, "compact-deferred");
      assert.equal(compacts(r).length, 0);
      assert.equal(r.created.length, 0);
      a.status = "idle";
    }
    assert.equal((await evaluate()).result.stage, "compact");
    assert.equal(a.labels[COMPACT_OUTCOME_LABEL], "ok");
    assert.equal((await evaluate()).result.stage, "compact-pending");
    assert.deepEqual(compacts(r).map(prompt => prompt.id), [a.id]);
    assert.equal(r.created.length, 0);
    assert.equal(texts(r).includes("packet"), false);
  });
}

const noCompactProvider = Object.keys(PROVIDERS).find(id => !canCompact({ provider: id }));

function writeCurrentPacket() {
  const dir = join(process.env.VIBESQUAD_HOME, "teams", "t");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "packet-l.md"), "# packet\n");
}

test("N1 amendment: unsupported at 260k hands off Classic only", async (t) => {
  assert.ok(noCompactProvider);
  for (const oneChat of [false, true]) {
    const { r, w, compactor } = setup("ok", { oneChat });
    const run = t.mock.method(compactor, "run");
    t.after(() => w.stop());
    writeCurrentPacket();
    const a = { ...lead("rn-unsupported-" + oneChat), provider: noCompactProvider, lastUsage: { contextWindowUsedTokens: 260_000 } };
    r.agents.set(a.id, a);
    const { result } = await w.evaluate({ ...a });
    assert.equal(run.mock.callCount(), 0, "unsupported capability must skip dispatch");
    assert.equal(compacts(r).length, 0);
    if (!oneChat) {
      assert.equal(result.stage, "auto-250");
      assert.equal(r.created.length, 1);
      assert.equal(r.created[0].labels["vs.handoff-trigger"], "auto-250");
      continue;
    }
    assert.equal(result.stage, "compact-unsupported");
    assert.equal(result.triggered, false);
    assert.equal(a.labels["vs.compact-status"], result.stage);
    const writes = r.labelIfWrites.length;
    assert.equal((await w.evaluate({ ...a })).result.stage, result.stage);
    assert.equal(r.labelIfWrites.length, writes);
    assert.equal(r.created.length, 0);
    assert.equal(r.agents.get(a.id), a);
    a.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT };
    assert.equal((await w.evaluate({ ...a })).result.stage, "hard-300");
    assert.equal(r.created.length, 1);
  }
});

test("N1 amendment: same 260k One Chat lead tracks unavailable and restored capability", async (t) => {
  const { r, w } = setupOneChat();
  t.after(() => w.stop());
  const a = lead("rn-capability");
  r.agents.set(a.id, a);
  const evaluate = () => {
    a.lastUsage = { contextWindowUsedTokens: 260_000 };
    return w.evaluate({ ...a });
  };
  assert.equal(canCompact(a), true);
  assert.equal((await evaluate()).result.stage, "compact");
  assert.equal((await evaluate()).result.stage, "compact-pending");
  assert.equal(compacts(r).length, 1);
  assert.equal(r.created.length, 0);
  const supported = a.provider;
  a.provider = noCompactProvider;
  assert.equal((await evaluate()).result.stage, "compact-unsupported");
  a.provider = supported;
  assert.equal((await evaluate()).result.stage, "compact-pending");
  assert.equal(a.labels["vs.compact-status"], "");
  assert.equal(compacts(r).length, 1);
  assert.equal(r.created.length, 0);
});

test("N1 amendment: idle jump to 260k during a running evaluation compacts the same lead", async (t) => {
  const { r, w } = setupOneChat();
  t.after(() => w.stop());
  const a = lead("rn-jump");
  r.agents.set(a.id, a);
  a.status = "running";
  r.usage(a.id, 120_000);
  a.status = "idle";
  await step(r, a.id, 260_000, () => a.labels[COMPACT_OUTCOME_LABEL] === "ok");
  assert.equal(compacts(r).length, 1);
  assert.equal(r.created.length, 0);
});

function expireCooldown(a, cap = AUTO) {
  const old = new Date(Date.now() - 11 * 60_000).toISOString();
  if (a.labels[COMPACTED_AT]) a.labels[COMPACTED_AT] = old;
  a.labels[COMPACT_ATTEMPT_AT_LABEL] = old + "|" + cap;
}

for (const oneChat of [false, true]) {
  for (const [mode, outcome] of [["fail", "failed"], ["timeout", "timeout"], ["over", "still-over"]]) {
    test(`N1 retry: ${oneChat ? "One Chat" : "Classic"} 260k ${outcome}`, async (t) => {
      const { r, w } = setup(mode, { oneChat, timeoutMs: budget(150) });
      t.after(() => w.stop());
      writeCurrentPacket();
      const a = { ...lead("rn-retry"), lastUsage: { contextWindowUsedTokens: 260_000 } };
      r.agents.set(a.id, a);
      assert.equal((await w.evaluate({ ...a })).result.stage, "compact-cooling");
      assert.equal(a.labels[COMPACT_OUTCOME_LABEL], outcome);
      assert.equal(selfHandoffVerdict(a).refuse, true);
      assert.equal((await w.evaluate({ ...a })).result.stage, "compact-cooling");
      assert.equal(compacts(r).length, 1);
      assert.equal(r.created.length, 0);
      expireCooldown(a);
      const retry = await w.evaluate({ ...a });
      assert.equal(compacts(r).length, 2);
      assert.equal(a.labels[COMPACT_OUTCOME_LABEL], outcome);
      if (oneChat) {
        assert.equal(retry.result.stage, "compact-exhausted");
        assert.equal(a.labels["vs.compact-status"], "compact-exhausted");
        assert.equal(selfHandoffVerdict(a).refuse, true);
        expireCooldown(a);
        w.stop();
        const restarted = startTokenWatcher({ runner: r, rootDir: process.env.VIBESQUAD_ROOT, baseHome: process.env.VIBESQUAD_HOME });
        t.after(() => restarted.stop());
        assert.equal((await restarted.evaluate({ ...a })).result.stage, "compact-exhausted");
        assert.equal(compacts(r).length, 2);
        assert.equal(r.created.length, 0);
        assert.equal(r.agents.get(a.id), a);
        a.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT };
        assert.equal((await restarted.evaluate({ ...a })).result.stage, "hard-300");
      } else {
        assert.equal(retry.result.stage, "auto-250");
      }
      assert.equal(r.created.length, 1);
      assert.equal(r.created[0].labels["vs.handoff-trigger"], oneChat ? "hard-300" : "auto-250");
    });
  }
}

test("N1 retry: native failures inside cooldown cannot spend the Classic retry", async (t) => {
  const { r, w } = setup("fail");
  t.after(() => w.stop());
  writeCurrentPacket();
  const a = { ...lead("rn-native"), lastUsage: { contextWindowUsedTokens: 260_000 } };
  r.agents.set(a.id, a);
  for (const seq of [1, 2]) {
    await w.coordinator.recordAutoCompact({ ...a }, { before: 260_000, failed: true, seq });
    assert.equal((await w.evaluate({ ...a })).result.stage, "compact-cooling");
    assert.equal(r.created.length, 0);
  }
  expireCooldown(a);
  assert.equal((await w.evaluate({ ...a })).result.stage, "auto-250");
  assert.equal(compacts(r).length, 1);
  assert.equal(r.created.length, 1);
});

test("N1 retry: One Chat shows exhaustion at 150k and gives 250k a fresh budget", async (t) => {
  const { r, w } = setupOneChat("fail");
  t.after(() => w.stop());
  const a = { ...lead("rn-threshold"), lastUsage: { contextWindowUsedTokens: FLAG + 100 } };
  r.agents.set(a.id, a);
  await w.evaluate({ ...a });
  expireCooldown(a, FLAG);
  assert.equal((await w.evaluate({ ...a })).result.stage, "compact-exhausted");
  assert.equal(a.labels["vs.compact-status"], "compact-exhausted");
  expireCooldown(a, FLAG);
  assert.equal((await w.evaluate({ ...a })).result.stage, "compact-exhausted");
  assert.equal(compacts(r).length, 2);
  a.lastUsage = { contextWindowUsedTokens: 260_000 };
  assert.equal((await w.evaluate({ ...a })).result.stage, "compact-cooling");
  assert.equal(a.labels["vs.compact-status"], "");
  assert.equal(compacts(r).length, 3);
  assert.equal(r.created.length, 0);
});

test("N1 retry: success and re-arm reset the failure budget", async (t) => {
  const { r, w } = setupOneChat("fail");
  t.after(() => w.stop());
  const a = lead("rn-rearm");
  r.agents.set(a.id, a);
  const evaluate = async (tokens = 260_000) => {
    a.lastUsage = { contextWindowUsedTokens: tokens };
    return (await w.evaluate({ ...a })).result.stage;
  };
  assert.equal(await evaluate(), "compact-cooling");
  expireCooldown(a);
  r.mode = "ok";
  assert.equal(await evaluate(), "compact");
  assert.equal(await evaluate(), "compact-pending");
  expireCooldown(a);
  r.mode = "fail";
  assert.equal(await evaluate(), "compact-cooling");
  expireCooldown(a);
  assert.equal(await evaluate(), "compact-exhausted");
  await evaluate(40_000);
  assert.equal(a.labels["vs.compact-status"], "");
  assert.equal(await evaluate(), "compact-cooling");
  assert.equal(compacts(r).length, 5);
  assert.equal(r.created.length, 0);
});

for (const status of ["idle", "errored", "queued"]) {
  test(`N1 amendment: pending compact yields to ${status === "idle" ? "300k" : status} lead recovery`, async (t) => {
    const { r, w } = setupOneChat();
    t.after(() => w.stop());
    const a = lead("rn-recover");
    r.agents.set(a.id, a);
    a.lastUsage = { contextWindowUsedTokens: 260_000 };
    assert.equal((await w.evaluate({ ...a })).result.stage, "compact");
    a.lastUsage = { contextWindowUsedTokens: 260_000 };
    assert.equal((await w.evaluate({ ...a })).result.stage, "compact-pending");
    a.status = status;
    if (status === "idle") a.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT };
    if (status === "queued") a.lastPromptAt = new Date(0).toISOString();
    await w.evaluate({ ...a });
    assert.equal(r.created.length, 1);
    assert.equal(r.created[0].labels["vs.handoff-trigger"], status === "idle" ? "hard-300" : "auto-250");
  });
}

test("N1: one-chat lead goes past 5 compactions (150k and 250k) with the same agent and no life-cap handoff", async () => {
  const { r, w, laneLog, compactLogs } = setupOneChat("ok");
  r.agents.set("rn-oc", lead("rn-oc"));
  const totalCompacts = COMPACT_LIFE_CAP + 2;
  for (let i = 0; i < totalCompacts; i++) {
    const target = i % 2 === 0 ? FLAG + 100 : AUTO + 100;
    await step(r, "rn-oc", target, () => compactLogs() >= i + 1 && !compactPending.has("rn-oc"));
    await step(r, "rn-oc", 40_000, () => r.agents.get("rn-oc").labels[COMPACT_STAGE_LABEL] === "");
  }
  assert.equal(compacts(r).length, totalCompacts);
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_COUNT_LABEL], String(totalCompacts));
  assert.equal(r.created.length, 0);
  assert.equal(laneLog().includes("reason=life-cap"), false);
  w.stop();
});

test("N1: one-chat lead keeps crossing loop guard when compaction barely shrinks", async () => {
  const { r, w, compactLogs } = setupOneChat("ok");
  r.okAfter = IN_BAND; // 140k: under 150k so outcome=ok, but above rearm line (112.5k)
  r.agents.set("rn-oc", lead("rn-oc"));
  await step(r, "rn-oc", FLAG + 100, () => compactLogs() >= 1 && !compactPending.has("rn-oc"));
  await step(r, "rn-oc", IN_BAND, 80); // does not re-arm
  await step(r, "rn-oc", FLAG + 500, 120); // same stage: loop guard prevents a 2nd 150k compaction
  assert.equal(compacts(r).length, 1);
  // Crossing 250k still compacts at the higher stage.
  r.okAfter = 40_000;
  await step(r, "rn-oc", AUTO + 100, () => compactLogs() >= 2 && !compactPending.has("rn-oc"));
  assert.equal(compacts(r).length, 2);
  assert.equal(r.created.length, 0);
  w.stop();
});

test("N1: a high lifetime count does not bypass One Chat retry cooldown at 250k", async () => {
  for (const mode of ["over", "fail"]) {
    const { r, w } = setupOneChat(mode);
    r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: String(COMPACT_LIFE_CAP + 1) }));
    await step(r, "rn-oc", AUTO + 100, () => r.agents.get("rn-oc").labels["vs.compact-failures"] === "1");
    assert.equal(compacts(r).length, 1, mode);
    assert.equal(r.created.length, 0, mode);
    w.stop();
  }
});

for (const status of ["error", "errored"]) {
  test(`idea-3928: a lead in ${status} compacts in place at 250k`, async (t) => {
    const { r, w, compactLogs, laneLog } = setupOneChat();
    t.after(() => w.stop());
    r.agents.set("rn-oc", { ...lead("rn-oc"), status });
    await step(r, "rn-oc", AUTO, () => r.created.length > 0 || (compactLogs() > 0 && !compactPending.has("rn-oc")));
    assert.equal(compacts(r).length, 1);
    assert.equal(r.created.length, 0);
    assert.equal(r.agents.get("rn-oc").labels.role, "lead");
    assert.match(laneLog(), /outcome=ok .*cap=250000/);
  });

  test(`idea-3928: a lead in ${status} hands off at 250k after a failed compaction`, async (t) => {
    const { r, w, laneLog } = setupOneChat("fail");
    t.after(() => w.stop());
    r.agents.set("rn-oc", { ...lead("rn-oc"), status });
    await step(r, "rn-oc", AUTO, () => r.created.length === 1);
    assert.equal(compacts(r).length, 1);
    assert.match(laneLog(), /outcome=failed .*reason=send/);
    assert.equal(r.created[0].labels["vs.handoff-trigger"], "auto-250");
  });
}

test("N1: one-chat lead still hands off on 300k hard cap, dead lead, and capped provider", async () => {
  // 300k hard cap
  {
    const { r, w } = setupOneChat("ok");
    r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "7" }));
    await step(r, "rn-oc", LEAD_HARD_CAP_DEFAULT + 10, () => r.created.length === 1);
    assert.equal(compacts(r).length, 0);
    assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
    w.stop();
  }
  // Closed and lost snapshots need a resumable session to remain eligible for handoff.
  for (const state of [
    { status: "closed", resumable: true },
    { status: "lost", resumable: true },
    { status: "exited" },
    { status: "error", lost: true },
    { status: "errored", exited: true },
  ]) {
    const { r, w } = setupOneChat("ok");
    const id = `rn-dead-${state.status}`;
    const agent = { ...lead(id), ...state, lastUsage: { contextWindowUsedTokens: AUTO } };
    r.agents.set(id, agent);
    const result = state.status === "closed"
      ? await createLeadHandoffCoordinator({
          rootDir: process.env.VIBESQUAD_ROOT,
          baseHome: process.env.VIBESQUAD_HOME,
          sharedSlots: true,
          setLabels: (aId, labels, name) => r.updateAgent(aId, { ...(name ? { name } : {}), labels }),
          sendMessage: (aId, text, opts) => r.sendAgentPrompt(aId, text, { ...opts, serverPing: true }),
          createAgent: (p) => r.createAgent({ config: p.config, initialPrompt: p.initialPrompt || p.prompt, labels: p.labels, ...(p.env ? { env: p.env } : {}) }),
          listAgents: async () => [...r.agents.values()],
        }).evaluateLead(agent)
      : (await w.evaluate(agent)).result;
    assert.equal(compacts(r).length, 0);
    assert.equal(result.triggered, true, state.status);
    assert.equal(r.created[0].labels["vs.handoff-trigger"], "auto-250");
    w.stop();
  }
  // A new provider cap takes precedence even while a successful compact is cooling down.
  {
    resetLeadHandoffState();
    const { r, w } = setupOneChat();
    const a = lead("rn-capped");
    r.agents.set(a.id, a);
    a.lastUsage = { contextWindowUsedTokens: 260_000 };
    assert.equal((await w.evaluate({ ...a })).result.stage, "compact");
    a.lastUsage = { contextWindowUsedTokens: 260_000 };
    assert.equal((await w.evaluate({ ...a })).result.stage, "compact-pending");
    writeFileSync(join(process.env.VIBESQUAD_HOME, "capped-providers.json"), JSON.stringify({
      capped: { claude: { reason: "quota", updatedAt: new Date().toISOString() } },
    }));
    const { result: res } = await w.evaluate({ ...a });
    assert.equal(compacts(r).length, 1);
    assert.equal(res.stage, "capped");
    assert.equal(res.triggered, true);
    assert.equal(r.created.length, 1);
    assert.equal(r.created[0].labels["vs.handoff-trigger"], "capped");
    w.stop();
    resetLeadHandoffState();
  }
});

// ---- One Chat Never Ends (N2) ----

const recallNotes = (r) => r.sent.filter((s) => s.text.startsWith("[Post-compaction recall"));

test("N2: LEAD_COMPACT_FOCUS keeps promises, owner decisions, and unanswered owner messages", () => {
  assert.match(LEAD_COMPACT_FOCUS, /promise/i);
  assert.match(LEAD_COMPACT_FOCUS, /owner decision/i);
  assert.match(LEAD_COMPACT_FOCUS, /unanswered owner message/i);
});

test("N2: one-chat lead gets one system recall note after compaction from saved records (<=1500 chars); classic gets none", async () => {
  // One-chat lead with saved records in existing stores
  const { r, w, compactLogs } = setupOneChat("ok");
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  await ledger.add({ kind: "work", title: "Finish Hub466 compaction ladder", sourceMsgId: "msg-1", sourceIndex: 0 });
  appendVsLogEntry({ teamId: "t", laneId: "l", agent: "owner", type: "decision", text: "Keep one-chat coordinator alive via compaction", homeDir: baseHome });
  await withReplyLane({ teamId: "t", laneId: "l", baseHome }, async (lane) => {
    await lane.deliver({
      agent: lead("rn-oc"),
      kind: "chat",
      chips: "# chips",
      reply: null,
      text: "Did the hub chat deploy cleanly?",
      send: async () => ({ ok: true }),
    });
  });

  r.agents.set("rn-oc", lead("rn-oc"));
  await step(r, "rn-oc", FLAG + 100, () => compactLogs() >= 1 && !compactPending.has("rn-oc"));
  const notes = recallNotes(r);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].opts?.serverPing, true);
  assert.ok(notes[0].text.length <= POST_COMPACT_NOTE_MAX_CHARS, `note length ${notes[0].text.length} > ${POST_COMPACT_NOTE_MAX_CHARS}`);
  assert.match(notes[0].text, /Finish Hub466 compaction ladder/);
  assert.match(notes[0].text, /Keep one-chat coordinator alive via compaction/);
  assert.doesNotMatch(notes[0].text, /Did the hub chat deploy cleanly\?/);
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");

  // Re-evaluating the same compaction or restarting the server mid-way must NOT double-send the note.
  await step(r, "rn-oc", 40_000, () => r.agents.get("rn-oc").labels[COMPACT_STAGE_LABEL] === "");
  w.stop();
  const w2 = startTokenWatcher({
    runner: r,
    rootDir: process.env.VIBESQUAD_ROOT,
    baseHome,
    compactor: createCompactor({ runner: r, settleMs: 20 }),
    restartBuddy: async () => {},
  });
  await step(r, "rn-oc", 50_000, 100);
  assert.equal(recallNotes(r).length, 1);
  w2.stop();

  // Classic lane lead gets NO recall note after compaction.
  const classic = setup("ok");
  classic.r.agents.set("rn-cl", lead("rn-cl"));
  await step(classic.r, "rn-cl", FLAG + 100, () => classic.compactLogs() >= 1 && !compactPending.has("rn-cl"));
  assert.equal(recallNotes(classic.r).length, 0);
  classic.w.stop();
});

test("N2: post-compaction recall note never delivers mid-turn, delivers once idle, and stays <= 1500 chars", async () => {
  // Cap check with large records
  const bigNote = buildPostCompactNote({
    laneId: "vibesquad",
    openTasks: Array.from({ length: 12 }, (_, i) => ({ id: `task-${i}`, label: `Task ${i} `.repeat(20), nextAction: "keep going ".repeat(10) })),
    recentDecisions: Array.from({ length: 8 }, (_, i) => ({ ts: `2026-12-24T0${i}:00:00Z`, type: "decision", text: `Decision ${i} `.repeat(25) })),
    unansweredOwnerMessage: { text: "Please check this urgent thing ".repeat(20) },
  });
  assert.ok(bigNote.length <= POST_COMPACT_NOTE_MAX_CHARS, `expected <= ${POST_COMPACT_NOTE_MAX_CHARS}, got ${bigNote.length}`);

  // Mid-turn deferral: agent has vs.compact-count=1, no vs.compact-note-count, currently running
  const { r, w } = setupOneChat("ok");
  r.agents.set("rn-oc", { ...lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1" }), status: "running" });
  await step(r, "rn-oc", 45_000, 100);
  assert.equal(recallNotes(r).length, 0);

  // Once idle, it delivers once (with serverPing: true) and stamps vs.compact-note-count=1.
  r.agents.get("rn-oc").status = "idle";
  await step(r, "rn-oc", 46_000, () => recallNotes(r).length === 1);
  assert.equal(recallNotes(r).length, 1);
  assert.equal(recallNotes(r)[0].opts?.serverPing, true);
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");

  // Another idle tick does not double-send.
  await step(r, "rn-oc", 47_000, 100);
  assert.equal(recallNotes(r).length, 1);
  w.stop();
});

// ---- One Chat Never Ends (N3) ----

test("N3: one-chat compaction logs one metric line naming lacked saved records (metric only, no swap)", async () => {
  const { r, w, laneLog, compactLogs } = setupOneChat("ok", {
    compactor: undefined,
  });
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  await ledger.add({ kind: "work", title: "Finish Hub466 compaction ladder", sourceMsgId: "msg-1", sourceIndex: 0 });
  appendVsLogEntry({ teamId: "t", laneId: "l", agent: "owner", type: "decision", text: "Keep purple theme for dashboard", homeDir: baseHome });
  await withReplyLane({ teamId: "t", laneId: "l", baseHome }, async (lane) => {
    await lane.deliver({
      agent: lead("rn-oc"),
      kind: "chat",
      chips: "# chips",
      reply: null,
      text: "Did the midnight backup finish?",
      send: async () => ({ ok: true }),
    });
  });

  // Summary mentions the task, but lacks the decision and the unanswered owner message.
  let cLogs = 0;
  const c = createCompactor({
    runner: r,
    timeoutMs: budget(2000),
    settleMs: 20,
    readEvents: () => [
      { type: "input", text: `/compact ${LEAD_COMPACT_FOCUS}` },
      { type: "compacted", summary: "Working on Hub466 compaction ladder." },
      { type: "turn_done", costUsd: 0.01 },
    ],
    log: ({ agent, text, teamId, laneId }) => {
      cLogs += 1;
      return appendVsLogEntry({ teamId, laneId, agent, type: "metric", text });
    },
  });
  const wWithSummary = startTokenWatcher({ runner: r, rootDir: process.env.VIBESQUAD_ROOT, baseHome, compactor: c, restartBuddy: async () => {} });
  r.agents.set("rn-oc", lead("rn-oc"));
  await step(r, "rn-oc", FLAG + 100, () => cLogs >= 1 && !compactPending.has("rn-oc"));
  await tick(50);

  const missLines = laneLog().split("\n").filter((l) => l.includes("compact-miss-check"));
  assert.equal(missLines.length, 1);
  assert.match(missLines[0], /compact-miss-check lead agent=rn-oc provider=claude count=1 summary=ok missing=2 tasks=0\/1 decisions=1\/1 unanswered=1\/1/);
  assert.equal(missLines[0].includes("Keep purple theme"), false, "M4: metric must never log decision text");
  assert.equal(missLines[0].includes("midnight backup"), false, "M4: metric must never log owner message text");
  assert.equal(r.created.length, 0); // metric only: no automatic swap
  wWithSummary.stop();
});

test("N3: when summary text is unavailable, logs summary=unavailable instead of guessing; classic logs none", async () => {
  const { r, w, laneLog, compactLogs } = setupOneChat("ok");
  const baseHome = process.env.VIBESQUAD_HOME;
  appendVsLogEntry({ teamId: "t", laneId: "l", agent: "owner", type: "decision", text: "Ship beta on Friday", homeDir: baseHome });
  r.agents.set("rn-oc", lead("rn-oc"));
  await step(r, "rn-oc", FLAG + 100, () => compactLogs() >= 1 && !compactPending.has("rn-oc"));
  await tick(50);

  const missLines = laneLog().split("\n").filter((l) => l.includes("compact-miss-check"));
  assert.equal(missLines.length, 1);
  assert.match(missLines[0], /compact-miss-check lead agent=rn-oc provider=claude count=1 summary=unavailable checked=1/);
  assert.equal(r.created.length, 0);
  w.stop();

  // Classic lane never logs compact-miss-check.
  const classic = setup("ok");
  classic.r.agents.set("rn-cl", lead("rn-cl"));
  await step(classic.r, "rn-cl", FLAG + 100, () => classic.compactLogs() >= 1 && !compactPending.has("rn-cl"));
  assert.equal(classic.laneLog().includes("compact-miss-check"), false);
  classic.w.stop();
});

// ---- Repair Pass (H1, M1, M2, M3, M4, L1, L3) ----

test("H1: 250k compaction ending at 200k flushes deferred recall note once idle", async () => {
  const { r, w } = setupOneChat("ok");
  r.agents.set("rn-oc", {
    ...lead("rn-oc", { [COMPACT_COUNT_LABEL]: "2", [COMPACT_STAGE_LABEL]: String(AUTO) }),
    status: "running",
  });
  // Busy at 200k (between 150k flag and 250k auto): deferred.
  await step(r, "rn-oc", 200_000, 80);
  assert.equal(recallNotes(r).length, 0);

  // Idle at 200k (still >= flagTokens!): MUST flush because vs.compact-count (2) > vs.compact-note-count (0).
  r.agents.get("rn-oc").status = "idle";
  await step(r, "rn-oc", 200_000, () => recallNotes(r).length === 1);
  assert.equal(recallNotes(r).length, 1);
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "2");
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  assert.equal(r.created.length, 0);
  w.stop();
});

test("M1: failed send leaves pending mark and retries once idle, sent exactly once with same noteId/clientMsgId", async () => {
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const rootDir = process.env.VIBESQUAD_ROOT;
  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "turn_done" }) + "\n");
  let noteAttempts = 0;
  const sentNoteAttempts = [];
  const coord = createLeadHandoffCoordinator({
    rootDir,
    baseHome,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    sendMessage: async (id, text, opts) => {
      if (text.startsWith("[Post-compaction recall")) {
        noteAttempts += 1;
        sentNoteAttempts.push({ text, opts });
        if (noteAttempts === 1) throw new Error("transient runner error");
      }
      return r.sendAgentPrompt(id, text, opts);
    },
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });

  r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(AUTO) }));

  // First attempt fails: vs.compact-note-pending set, vs.compact-note-count NOT stamped.
  const first = await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.notEqual(first.stage, "compact-note");
  const pending1 = r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL];
  assert.match(pending1, /^1:c1-[a-f0-9]+:\d+$/);
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], undefined);
  assert.equal(noteAttempts, 1);

  // Second attempt succeeds with the SAME noteId and clientMsgId; count stamped and pending cleared.
  const second = await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(second.stage, "compact-note");
  assert.equal(second.triggered, true);
  assert.equal(noteAttempts, 2);
  assert.equal(sentNoteAttempts[0].opts.clientMsgId, sentNoteAttempts[1].opts.clientMsgId);
  assert.match(sentNoteAttempts[0].opts.clientMsgId, /^cn-c1-[a-f0-9]+$/);
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  assert.equal(recallNotes(r).length, 1);

  // Third evaluation never double-sends.
  await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(noteAttempts, 2);
  assert.equal(recallNotes(r).length, 1);
});

test("M1: restart between compact-count and note sends once; restart after logged delivery recovers without double send", async () => {
  // Case A: restart after vs.compact-count=1 was persisted, before note was claimed/sent.
  {
    const { r, w } = setupOneChat("ok");
    r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(FLAG) }));
    w.stop();
    const w2 = startTokenWatcher({
      runner: r,
      rootDir: process.env.VIBESQUAD_ROOT,
      baseHome: process.env.VIBESQUAD_HOME,
      compactor: createCompactor({ runner: r, settleMs: 20 }),
      restartBuddy: async () => {},
    });
    await step(r, "rn-oc", 100_000, () => recallNotes(r).length === 1);
    assert.equal(recallNotes(r).length, 1);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    w2.stop();
  }

  // Case B: restart after pending mark was written AND input event landed in <id>.jsonl, before compact-note-count was stamped.
  {
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const logDir = join(baseHome, "runner", "agents");
    mkdirSync(logDir, { recursive: true });
    const noteId = "c1-deadbeef1234";
    writeFileSync(
      join(logDir, "rn-oc.jsonl"),
      JSON.stringify({ type: "input", text: `[Post-compaction recall (l, note=${noteId}, from saved records; system note)]` }) + "\n",
    );
    r.agents.set("rn-oc", lead("rn-oc", {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:0`,
      [COMPACT_STAGE_LABEL]: String(AUTO),
    }));
    const w2 = startTokenWatcher({
      runner: r,
      rootDir: process.env.VIBESQUAD_ROOT,
      baseHome,
      compactor: createCompactor({ runner: r, settleMs: 20 }),
      restartBuddy: async () => {},
    });
    await step(r, "rn-oc", 200_000, () => r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL] === "1");
    assert.equal(recallNotes(r).length, 0, "must NOT double-send when note is already in agent log");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    w2.stop();
  }

  // Case C: restart after pending mark was written, agent log exists, input event is NOT in it -> retries with same noteId.
  {
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const logDir = join(baseHome, "runner", "agents");
    mkdirSync(logDir, { recursive: true });
    const noteId = "c1-cafebabe5678";
    writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "turn_done" }) + "\n");
    r.agents.set("rn-oc", lead("rn-oc", {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:0`,
      [COMPACT_STAGE_LABEL]: String(AUTO),
    }));
    const w2 = startTokenWatcher({
      runner: r,
      rootDir: process.env.VIBESQUAD_ROOT,
      baseHome,
      compactor: createCompactor({ runner: r, settleMs: 20 }),
      restartBuddy: async () => {},
    });
    await step(r, "rn-oc", 200_000, () => recallNotes(r).length === 1);
    assert.equal(recallNotes(r).length, 1);
    assert.equal(recallNotes(r)[0].opts?.clientMsgId, `cn-${noteId}`);
    assert.match(recallNotes(r)[0].text, new RegExp(`note=${noteId},`));
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    w2.stop();
  }
});

test("M2 & L1: answered/unanswered/pending owner messages, variant ids, full sourceText, oldest-first, drop count, line-end cuts", async () => {
  const { w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });

  // 1) Answered ask stored under bare id "ans-1" while receipt.reply carries "c:ans-1" -> must NOT reappear.
  const ans = await ledger.add({ kind: "ask", title: "Already answered question", sourceMsgId: "ans-1", sourceIndex: 0, origin: "owner-intake" });
  await ledger.answer(ans.commitment.id, { note: "done" });
  await withReplyLane({ teamId: "t", laneId: "l", baseHome }, async (lane) => {
    await lane.deliver({
      agent: lead("rn-oc"),
      kind: "chat",
      chips: "# chips",
      reply: null,
      text: "Already answered question",
      clientMsgId: "ans-1",
      send: async () => ({ ok: true }),
    });
  });
  let recs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome });
  assert.equal(recs.unansweredOwnerMessages.length, 0, "answered message with variant sourceMsgId must not reappear");

  // 2) Collision key answered ask (c:#<hash>) must NOT reappear from receipt.reply either.
  const colText = "Collision answered text payload";
  const colId = clientCollisionSourceId("c:dup-1", colText);
  const colAsk = await ledger.add({ kind: "ask", title: colText, sourceMsgId: colId, sourceText: colText, sourceIndex: 0, origin: "owner-intake" });
  await ledger.answer(colAsk.commitment.id, { note: "yes" });
  await withReplyLane({ teamId: "t", laneId: "l", baseHome }, async (lane) => {
    await lane.deliver({
      agent: lead("rn-oc"),
      kind: "chat",
      chips: "# chips",
      reply: null,
      text: colText,
      clientMsgId: "dup-1",
      send: async () => ({ ok: true }),
    });
  });
  recs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome });
  assert.equal(recs.unansweredOwnerMessages.length, 0, "answered collision message must not reappear");

  // 3) Older open ask (80-char title) + newer settled reply (full text > 80 chars) + pending owner chat -> ALL 3 oldest first.
  await ledger.add({
    kind: "ask",
    title: "Older open ask title",
    sourceMsgId: "c:older-1",
    sourceIndex: 0,
    origin: "owner-intake",
  });
  const longSettled = "Settled owner message that is deliberately well over eighty characters long so we prove full sourceText is preserved instead of an 80-char title.";
  await ledger.add({
    kind: "ask",
    title: longSettled.slice(0, 79) + "…",
    sourceMsgId: "c:newer-2",
    sourceText: longSettled,
    sourceIndex: 0,
    origin: "owner-intake",
  });
  await withReplyLane({ teamId: "t", laneId: "l", baseHome }, async (lane) => {
    await lane.deliver({
      agent: lead("rn-oc"),
      kind: "chat",
      chips: "# chips",
      reply: null,
      text: longSettled,
      clientMsgId: "newer-2",
      send: async () => ({ ok: true }),
    });
  });

  // Inject a pending owner chat directly into owner-replies store to simulate an in-flight delivery.
  const repliesFile = join(baseHome, "owner-replies", "t.l.json");
  const state = JSON.parse(readFileSync(repliesFile, "utf8"));
  state.pending = {
    id: "rn-oc",
    nonce: "nonce-pending-3",
    offset: 0,
    target: { id: "rn-oc" },
    reply: { seq: state.seq + 1, agentId: "rn-oc", text: "Pending owner question number three", clientMsgId: "pend-3" },
  };
  writeFileSync(repliesFile, JSON.stringify(state));

  recs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome });
  assert.equal(recs.unansweredOwnerMessages.length, 3);
  assert.equal(recs.unansweredOwnerMessages[0].text, "Older open ask title");
  assert.equal(recs.unansweredOwnerMessages[1].text, longSettled);
  assert.equal(recs.unansweredOwnerMessages[2].text, "Pending owner question number three");
  assert.equal(recs.unansweredOwnerMessages[2].pending, true);

  // 4) Size cap says how many more unanswered messages were dropped (never drops silently), and cuts only at line ends (L1).
  const manyMsgs = Array.from({ length: 12 }, (_, i) => ({
    text: `Unanswered message ${i} ` + "detail ".repeat(30),
  }));
  const capped = buildPostCompactNote({
    laneId: "vibesquad",
    unansweredOwnerMessages: manyMsgs,
    maxChars: 600,
  });
  assert.ok(capped.length <= 600);
  assert.match(capped, /…and \d+ more unanswered$/m);
  assert.match(capped, /Unanswered message 11 /);
  assert.equal(capped.includes("Unanswered message 0 "), false, "M1: oldest unanswered message must be dropped first");
  // L1: cut only at line ends (last line is a complete bullet, not a half-cut JSON string).
  const lastLine = capped.split("\n").at(-1);
  assert.match(lastLine, /^- …and \d+ more unanswered$/);
});

test("M3: one-chat lead with leadTurnHandoff unset, 0, or 80 at 250k compacts and never rotates for length", async () => {
  for (const cfg of [{ label: "unset" }, { label: "0", value: 0 }, { label: "80", value: 80 }]) {
    const { r, w, compactLogs } = setupOneChat("ok");
    if (cfg.value !== undefined) {
      const teamsPath = join(process.env.VIBESQUAD_ROOT, "teams.json");
      const doc = JSON.parse(readFileSync(teamsPath, "utf8"));
      doc.leadTurnHandoff = cfg.value;
      doc.teams[0].leadTurnHandoff = cfg.value;
      writeFileSync(teamsPath, JSON.stringify(doc));
    }
    r.agents.set("rn-oc", { ...lead("rn-oc"), turns: 120 });
    await step(r, "rn-oc", AUTO + 100, () => compactLogs() >= 1 && !compactPending.has("rn-oc"));
    assert.equal(compacts(r).length, 1, `leadTurnHandoff=${cfg.label} must still compact at 250k`);
    assert.equal(r.created.length, 0, `leadTurnHandoff=${cfg.label} must never rotate one-chat lead`);
    w.stop();
  }
});

test("M4: compactMissMetric logs counts and record ids only (never decision/task/message text)", () => {
  const line = compactMissMetric({
    id: "rn-oc",
    provider: "claude",
    count: 3,
    result: {
      available: true,
      totalChecked: 3,
      totalTasks: 1,
      totalDecisions: 1,
      totalUnanswered: 1,
      hasUnanswered: true,
      missingCount: 3,
      missingTasks: [{ id: "wrk-42", label: "SECRET TASK LABEL" }],
      missingDecisions: [{ id: "dec-9", text: "SECRET DECISION TEXT" }],
      missingUnansweredCount: 1,
      missingUnansweredList: [{ id: "cmt_123", text: "SECRET OWNER MESSAGE" }],
      missingUnanswered: true,
    },
  });
  assert.match(line, /missing=3 tasks=1\/1 decisions=1\/1 unanswered=1\/1 lacks=task:wrk-42,decision:dec-9,unanswered:cmt_123/);
  assert.equal(line.includes("SECRET"), false);
});

test("L3: five compactions in a row on the same one-chat agent deliver 5 recall notes and spawn 0 successors", async () => {
  const { r, w, compactLogs } = setupOneChat("ok");
  r.agents.set("rn-oc", lead("rn-oc"));
  for (let i = 1; i <= 5; i++) {
    await step(r, "rn-oc", i % 2 === 1 ? FLAG + 100 : AUTO + 100, () => compactLogs() >= i && !compactPending.has("rn-oc"));
    await step(r, "rn-oc", 40_000, () => r.agents.get("rn-oc").labels[COMPACT_STAGE_LABEL] === "");
  }
  assert.equal(compacts(r).length, 5);
  assert.equal(recallNotes(r).length, 5);
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_COUNT_LABEL], "5");
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "5");
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  assert.equal(r.created.length, 0);
  w.stop();
});

test("M1 fix: 1500-char cap drops oldest unanswered owner messages first and keeps the newest ask", () => {
  const oldest = "OLDEST_ASK_0 " + "alpha ".repeat(90);
  const middle1 = "MIDDLE_ASK_1 " + "beta ".repeat(90);
  const middle2 = "MIDDLE_ASK_2 " + "gamma ".repeat(90);
  const newest = "NEWEST_ASK_3 " + "delta ".repeat(80);
  const note = buildPostCompactNote({
    laneId: "vibesquad",
    unansweredOwnerMessages: [
      { text: oldest },
      { text: middle1 },
      { text: middle2 },
      { text: newest },
    ],
  });
  assert.ok(note.length <= POST_COMPACT_NOTE_MAX_CHARS);
  assert.equal(note.includes("NEWEST_ASK_3"), true, "newest unanswered ask must be kept");
  assert.equal(note.includes(newest.trim()), true, "full newest ask must fit when older asks are dropped");
  assert.equal(note.includes("OLDEST_ASK_0"), false, "oldest ask must be dropped first");
  const dropped = [oldest, middle1, middle2].filter((m) => !note.includes(m.slice(0, 12))).length;
  assert.ok(dropped >= 2, `expected at least 2 dropped older asks, got ${dropped}`);
  assert.match(note, new RegExp(`^- …and ${dropped} more unanswered$`, "m"));
});

test("M2 fix: older open ask recovers full owner text from agent log via sourceTextHash", async () => {
  const { w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });

  const olderFull = "Older owner ask that is definitely longer than eighty characters so the auto-intake title cuts it off, yet the full request including the final clause KEEP_FULL_TAIL_MARKER must survive compaction recall.";
  const multiParaFull = "Paragraph one of a multi-paragraph older ask with enough detail to exceed eighty characters.\n\nParagraph two with PARA_TWO_MARKER that must not be stripped by chip stripping.";

  const added1 = await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(olderFull),
    sourceMsgId: "c:older-full-1",
    sourceText: olderFull,
    sourceIndex: 0,
    origin: "owner-intake",
  });
  await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(multiParaFull),
    sourceMsgId: "c:older-full-2",
    sourceText: multiParaFull,
    sourceIndex: 0,
    origin: "owner-intake",
  });
  assert.equal("sourceText" in added1.commitment, false, "commitment ledger does not duplicate full sourceText");
  assert.ok(added1.commitment.title.length <= 80);

  // Newer settled reply moves owner-replies receipt past both older asks.
  const newerText = "Newer settled owner reply";
  await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(newerText),
    sourceMsgId: "c:newer-after-older",
    sourceText: newerText,
    sourceIndex: 0,
    origin: "owner-intake",
  });
  await withReplyLane({ teamId: "t", laneId: "l", baseHome }, async (lane) => {
    await lane.deliver({
      agent: lead("rn-oc"),
      kind: "chat",
      chips: "# chips",
      reply: null,
      text: newerText,
      clientMsgId: "newer-after-older",
      send: async () => ({ ok: true }),
    });
  });

  // Agent log holds both older owner inputs (prefixed with Context chips).
  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  const chipsPrefix = "# Context chips (l, from vs records; capped 6000 chars)\n\n## Active work\n- none\n\n";
  writeFileSync(
    join(logDir, "rn-oc.jsonl"),
    [
      JSON.stringify({ type: "input", owner: true, text: chipsPrefix + olderFull }),
      JSON.stringify({ type: "input", owner: true, text: chipsPrefix + multiParaFull }),
      JSON.stringify({ type: "input", owner: false, text: "Unrelated agent prompt" }),
      JSON.stringify({ type: "input", owner: true, text: newerText }),
    ].join("\n") + "\n",
  );

  const recs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc" });
  assert.equal(recs.unansweredOwnerMessages.length, 3);
  assert.equal(recs.unansweredOwnerMessages[0].text, olderFull);
  assert.equal(recs.unansweredOwnerMessages[1].text, multiParaFull.replace(/\n+/g, " "));
  assert.equal(recs.unansweredOwnerMessages[2].text, newerText);

  const note = buildPostCompactNote({ laneId: "l", ...recs });
  assert.ok(note.length <= POST_COMPACT_NOTE_MAX_CHARS);
  assert.match(note, /KEEP_FULL_TAIL_MARKER/);
  assert.match(note, /PARA_TWO_MARKER/);
  assert.equal(note.includes("Active work - none"), false, "chips prefix must not leak into recovered owner message");

  // Metrics must never contain recovered full text.
  const metric = compactMissMetric({
    id: "rn-oc",
    provider: "claude",
    count: 1,
    result: {
      available: true,
      totalChecked: 3,
      totalTasks: 0,
      totalDecisions: 0,
      totalUnanswered: 3,
      hasUnanswered: true,
      missingCount: 3,
      missingTasks: [],
      missingDecisions: [],
      missingUnansweredCount: 3,
      missingUnansweredList: recs.unansweredOwnerMessages,
      missingUnanswered: true,
    },
  });
  assert.equal(metric.includes("KEEP_FULL_TAIL_MARKER"), false);
  assert.equal(metric.includes("PARA_TWO_MARKER"), false);
});

test("L1 fix: ENOENT agent log after crash is treated as unknown (no double send, pending kept until log reappears)", async () => {
  // Case 1: ENOENT -> deferred (0 sent, pending kept) -> log reappears without marker -> retried once with same noteId.
  {
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const rootDir = process.env.VIBESQUAD_ROOT;
    const noteId = "c1-deadbeef0001";
    const coord = createLeadHandoffCoordinator({
      rootDir,
      baseHome,
      usageProviders: () => [],
      setLabels: (id, labels) => r.updateAgent(id, { labels }),
      sendMessage: (id, text, opts) => r.sendAgentPrompt(id, text, opts),
      createAgent: (p) => r.createAgent(p),
      listAgents: async () => [...r.agents.values()],
      getAgent: async (id) => r.agents.get(id) ?? null,
      deleteHeartbeat: async () => {},
    });

    r.agents.set("rn-oc", lead("rn-oc", {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:42`,
      [COMPACT_STAGE_LABEL]: String(AUTO),
    }));

    const missing = await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.notEqual(missing.stage, "compact-note");
    assert.equal(recallNotes(r).length, 0, "ENOENT must NOT trigger a second send");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], undefined, "must NOT mark note sent on ENOENT");
    assert.match(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], new RegExp(`^1:${noteId}:42:\\d+$`), "pending mark must remain with persisted unknownSince so note is not lost forever");

    // Log reappears without the note marker -> sends once with the same noteId/clientMsgId.
    const logDir = join(baseHome, "runner", "agents");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "turn_done" }) + "\n");

    const retried = await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(retried.stage, "compact-note");
    assert.equal(recallNotes(r).length, 1);
    assert.equal(recallNotes(r)[0].opts?.clientMsgId, `cn-${noteId}`);
    assert.match(recallNotes(r)[0].text, new RegExp(`note=${noteId},`));
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  }

  // Case 2: ENOENT -> deferred (0 sent, pending kept) -> log reappears WITH marker -> recovers without sending twice.
  {
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const rootDir = process.env.VIBESQUAD_ROOT;
    const noteId = "c1-deadbeef0002";
    const coord = createLeadHandoffCoordinator({
      rootDir,
      baseHome,
      usageProviders: () => [],
      setLabels: (id, labels) => r.updateAgent(id, { labels }),
      sendMessage: (id, text, opts) => r.sendAgentPrompt(id, text, opts),
      createAgent: (p) => r.createAgent(p),
      listAgents: async () => [...r.agents.values()],
      getAgent: async (id) => r.agents.get(id) ?? null,
      deleteHeartbeat: async () => {},
    });

    r.agents.set("rn-oc", lead("rn-oc", {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:0`,
      [COMPACT_STAGE_LABEL]: String(AUTO),
    }));

    await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(recallNotes(r).length, 0);
    assert.match(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], new RegExp(`^1:${noteId}:0:\\d+$`));

    const logDir = join(baseHome, "runner", "agents");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, "rn-oc.jsonl"),
      JSON.stringify({ type: "input", text: `[Post-compaction recall (l, note=${noteId}, from saved records; system note)]` }) + "\n",
    );

    await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(recallNotes(r).length, 0, "must NOT double-send once recovered from reappeared log");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  }
});

test("L2 fix: invalid lead.id outside runner id charset is refused before joining into agent log path", async () => {
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const rootDir = process.env.VIBESQUAD_ROOT;
  const noteId = "c1-badid0000001";

  // Plant a decoy jsonl OUTSIDE runner/agents/ where "../escape" would traverse.
  const runnerDir = join(baseHome, "runner");
  mkdirSync(join(runnerDir, "agents"), { recursive: true });
  const secretAsk = "SECRET_OUTSIDE_AGENTS_ASK_TEXT " + "sensitive ".repeat(12);
  writeFileSync(
    join(runnerDir, "escape.jsonl"),
    [
      JSON.stringify({ type: "input", text: `[Post-compaction recall (l, note=${noteId}, from saved records; system note)]` }),
      JSON.stringify({ type: "input", owner: true, text: secretAsk }),
    ].join("\n") + "\n",
  );

  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(secretAsk),
    sourceMsgId: "c:escape-1",
    sourceText: secretAsk,
    sourceIndex: 0,
    origin: "owner-intake",
  });

  // collectPostCompactRecords must refuse "../escape" and never read outside runner/agents/.
  const recs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome, agentId: "../escape" });
  assert.equal(recs.unansweredOwnerMessages[0].text.includes("sensitive sensitive sensitive sensitive sensitive sensitive sensitive sensitive sensitive sensitive sensitive"), false);

  const coord = createLeadHandoffCoordinator({
    rootDir,
    baseHome,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    sendMessage: (id, text, opts) => r.sendAgentPrompt(id, text, opts),
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });

  for (const badId of ["../escape", "rn-oc/../../escape", "rn-oc.bak", "a".repeat(65)]) {
    r.agents.set(badId, {
      ...lead(badId, {
        [COMPACT_COUNT_LABEL]: "1",
        [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:0`,
        [COMPACT_STAGE_LABEL]: String(AUTO),
      }),
    });
    const res = await coord.evaluateLead({ ...r.agents.get(badId), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.notEqual(res.stage, "compact-note");
    assert.equal(r.agents.get(badId).labels[COMPACT_NOTE_COUNT_LABEL], undefined, `badId=${badId} must not read decoy log or confirm delivery`);
    assert.equal(r.agents.get(badId).labels[COMPACT_NOTE_PENDING_LABEL], `1:${noteId}:0`, `badId=${badId} must keep pending mark untouched`);
  }
  assert.equal(recallNotes(r).length, 0, "invalid lead.id must never send a note");
});

test("M1 review fix: collectPostCompactRecordsAsync yields between 256 KiB chunks and caches looked-up hashes (found or not)", async () => {
  const { w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });

  const foundText = "Found owner ask over eighty chars so it requires recovery from the multi-chunk log FOUND_HASH_MARKER " + "x".repeat(40);
  const missingText = "Missing owner ask over eighty chars never present initially MISSING_HASH_MARKER " + "y".repeat(40);
  await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(foundText), sourceMsgId: "c:m1-found", sourceText: foundText, sourceIndex: 0, origin: "owner-intake" });
  await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(missingText), sourceMsgId: "c:m1-miss", sourceText: missingText, sourceIndex: 0, origin: "owner-intake" });

  // Write a >1 MiB agent log so reading backwards spans multiple 256 KiB chunks and must yield.
  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, "rn-oc.jsonl");
  const padLine = JSON.stringify({ type: "delta", text: "p".repeat(1024) }) + "\n";
  writeFileSync(logFile, JSON.stringify({ type: "input", owner: true, text: foundText }) + "\n" + padLine.repeat(1100));

  const hashCache = { lookedUp: new Set(), found: new Map() };
  let yieldedTurns = 0;
  let done = false;
  const probe = (async () => {
    while (!done) {
      await new Promise((res) => setImmediate(res));
      if (!done) yieldedTurns += 1;
    }
  })();
  const first = await collectPostCompactRecordsAsync({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc", hashCache });
  done = true;
  await probe;

  assert.ok(yieldedTurns >= 2, `expected event loop to run between chunks, got ${yieldedTurns} yields`);
  assert.equal(first.unansweredOwnerMessages[0].text, foundText);
  assert.equal(first.unansweredOwnerMessages[1].text, formatAutoIntakeTitle(missingText));
  assert.equal(hashCache.lookedUp.size, 2, "both found and missing hashes must be recorded as looked up");
  assert.equal(hashCache.found.size, 1);

  // Rewrite log with the previously-missing ask and without the found ask: same compact count's hashCache MUST skip rescanning both.
  writeFileSync(logFile, JSON.stringify({ type: "input", owner: true, text: missingText }) + "\n");
  const cached = await collectPostCompactRecordsAsync({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc", hashCache });
  assert.equal(cached.unansweredOwnerMessages[0].text, foundText, "found hash must come from cache without rescanning");
  assert.equal(cached.unansweredOwnerMessages[1].text, formatAutoIntakeTitle(missingText), "missing hash must NOT be rescanned for the same compact count");

  // A brand-new cache (next compact count) picks up the newly-present text.
  const freshCache = { lookedUp: new Set(), found: new Map() };
  const second = await collectPostCompactRecordsAsync({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc", hashCache: freshCache });
  assert.equal(second.unansweredOwnerMessages[1].text, missingText);
});

test("M1 review fix: idle retries do not rescan looked-up hashes for the same compact count", async () => {
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const rootDir = process.env.VIBESQUAD_ROOT;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  const missingFull = "Initially absent ask that exceeds eighty chars so title truncates LATE_ARRIVAL_MARKER " + "z".repeat(30);
  await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(missingFull), sourceMsgId: "c:m1-retry", sourceText: missingFull, sourceIndex: 0, origin: "owner-intake" });

  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, "rn-oc.jsonl");
  writeFileSync(logFile, JSON.stringify({ type: "turn_done" }) + "\n");

  let sendCount = 0;
  const sentNotes = [];
  const coord = createLeadHandoffCoordinator({
    rootDir,
    baseHome,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    sendMessage: async (id, text, opts) => {
      if (text.startsWith("[Post-compaction recall")) {
        sendCount += 1;
        sentNotes.push(text);
        if (sendCount === 1) throw new Error("transient send failure");
      }
      return r.sendAgentPrompt(id, text, opts);
    },
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });

  r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(AUTO) }));
  await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(sendCount, 1);
  assert.equal(sentNotes[0].includes("LATE_ARRIVAL_MARKER"), false);

  // Append the previously-missing ask to the log before the idle retry for the SAME compact count=1.
  writeFileSync(logFile, JSON.stringify({ type: "turn_done" }) + "\n" + JSON.stringify({ type: "input", owner: true, text: missingFull }) + "\n");
  await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(sendCount, 2);
  assert.equal(sentNotes[1].includes("LATE_ARRIVAL_MARKER"), false, "same compact count retry must NOT rescan already-checked missing hash");
});

test("M1 review fix: async read guard prevents duplicate sends and never misses a new compaction", async () => {
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const rootDir = process.env.VIBESQUAD_ROOT;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  const oldAsk = "Long owner ask for concurrent async recovery test CONCURRENT_MARKER " + "q".repeat(40);
  await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(oldAsk), sourceMsgId: "c:m1-conc", sourceText: oldAsk, sourceIndex: 0, origin: "owner-intake" });

  // Multi-megabyte log guarantees async chunk yields during evaluation.
  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  const padLine = JSON.stringify({ type: "delta", text: "w".repeat(1024) }) + "\n";
  writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "input", owner: true, text: oldAsk }) + "\n" + padLine.repeat(2200));

  // Subcase A: two concurrent idle evaluations for the same compact count send exactly ONE recall note.
  {
    let sendCount = 0;
    const coord = createLeadHandoffCoordinator({
      rootDir,
      baseHome,
      usageProviders: () => [],
      setLabels: (id, labels) => r.updateAgent(id, { labels }),
      sendMessage: async (id, text, opts) => {
        if (text.startsWith("[Post-compaction recall")) sendCount += 1;
        return r.sendAgentPrompt(id, text, opts);
      },
      createAgent: (p) => r.createAgent(p),
      listAgents: async () => [...r.agents.values()],
      getAgent: async (id) => r.agents.get(id) ?? null,
      deleteHeartbeat: async () => {},
    });

    r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(AUTO) }));
    const snap = { ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } };
    const [res1, res2] = await Promise.all([coord.evaluateLead(snap), coord.evaluateLead(snap)]);
    assert.equal(sendCount, 1, "concurrent evaluations must never send the note twice");
    assert.equal(res1.stage === "compact-note" || res2.stage === "compact-note", true);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  }

  // Subcase B: while eval 1 is suspended in async log read for compact #1, eval 2 triggers compact #2 (not blocked, not missed, note #2 delivered).
  {
    r.sent.length = 0;
    let compactCalls = 0;
    const tracker = createCrossingTracker({ lifeCap: LEAD_COMPACT_LIFE_CAP });
    const coord = createLeadHandoffCoordinator({
      rootDir,
      baseHome,
      compactCrossing: tracker,
      usageProviders: () => [],
      setLabels: (id, labels) => r.updateAgent(id, { labels }),
      sendMessage: async (id, text, opts) => r.sendAgentPrompt(id, text, opts),
      createAgent: (p) => r.createAgent(p),
      listAgents: async () => [...r.agents.values()],
      getAgent: async (id) => r.agents.get(id) ?? null,
      deleteHeartbeat: async () => {},
      compactStep: async (agent, opts) => {
        compactCalls += 1;
        const count = compactCalls;
        r.updateAgent(agent.id, { labels: { ...opts.labels, [COMPACT_COUNT_LABEL]: String(count) } });
        return { outcome: "ok", after: count === 1 ? 140_000 : 120_000, summary: "compacted" };
      },
    });

    r.agents.set("rn-oc", lead("rn-oc"));
    const p1 = coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: FLAG + 100 } });
    // Let eval 1 finish compactStep #1 and enter the yielding async log read, then fire eval 2 crossing AUTO (250k).
    await new Promise((res) => setImmediate(res));
    const p2 = coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: AUTO + 100 } });
    const [e1, e2] = await Promise.all([p1, p2]);
    assert.equal(compactCalls, 2, "compaction #2 must NOT be blocked or missed during async log read for #1");
    assert.equal(e1.stage, "compact");
    assert.equal(e2.stage, "compact");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_COUNT_LABEL], "2");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "2", "note for compaction #2 must be delivered");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    const notes = recallNotes(r);
    assert.equal(notes.length, 1, "superseded note #1 must be aborted without sending twice");
    assert.match(notes[0].text, /note=c2-/);
  }
});

test("M2 review fix: missing (ENOENT) agent log sends once with same clientMsgId after bounded wait, surviving restart", async () => {
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const rootDir = process.env.VIBESQUAD_ROOT;
  const noteId = "c1-enoentbound01";
  const bound = 5_000;
  let fakeNow = 1_735_000_000_000;
  const makeCoord = (sendImpl) => createLeadHandoffCoordinator({
    rootDir,
    baseHome,
    now: () => fakeNow,
    compactNoteUnknownWaitMs: bound,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    sendMessage: sendImpl,
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });

  // Case 1: first ENOENT records unknownSince; restart during wait keeps original timestamp; inside bound = 0 sends;
  // at bound = sends ONCE with same clientMsgId while keeping pending (:f) set until send finishes.
  {
    assert.ok(COMPACT_NOTE_UNKNOWN_WAIT_MS > 0 && COMPACT_NOTE_UNKNOWN_WAIT_MS < 10 * 60 * 1000, "default bound must be positive and inside 10-min dedup TTL");
    let pendingDuringSend = null;
    const attempts = [];
    const sendImpl = async (id, text, opts) => {
      if (text.startsWith("[Post-compaction recall")) {
        pendingDuringSend = r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL];
        attempts.push({ text, opts });
      }
      return r.sendAgentPrompt(id, text, opts);
    };

    r.agents.set("rn-oc", lead("rn-oc", {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:42`,
      [COMPACT_STAGE_LABEL]: String(AUTO),
    }));

    const coord1 = makeCoord(sendImpl);
    await coord1.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(attempts.length, 0);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], `1:${noteId}:42:${fakeNow}`);

    // Simulate process restart halfway through the wait: wait must NOT reset.
    fakeNow += 3_000;
    const coord2 = makeCoord(sendImpl);
    await coord2.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(attempts.length, 0, "must NOT send before bound expires");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], `1:${noteId}:42:${1_735_000_000_000}`, "restart must preserve original unknownSince timestamp");

    // 1 ms before bound: still 0 sends.
    fakeNow += 1_999;
    await coord2.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(attempts.length, 0);

    // At bound: concurrent evaluations send ONCE with same clientMsgId, keeping pending stamp until send completes.
    fakeNow += 1;
    const snap = { ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } };
    await Promise.all([coord2.evaluateLead(snap), coord2.evaluateLead(snap)]);
    assert.equal(attempts.length, 1, "must send at most once when bound expires");
    assert.equal(attempts[0].opts.clientMsgId, `cn-${noteId}`);
    assert.match(attempts[0].text, new RegExp(`note=${noteId},`));
    assert.equal(pendingDuringSend, `1:${noteId}:42:${1_735_000_000_000}:f`, "pending stamp must stay intact until fallback send finishes");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  }

  // Case 2: if fallback send fails (or process restarts after :f was claimed), never send a second time while ENOENT persists.
  {
    r.sent.length = 0;
    let attempts = 0;
    const failingSend = async (id, text, opts) => {
      if (text.startsWith("[Post-compaction recall")) {
        attempts += 1;
        throw new Error("still unreachable");
      }
      return r.sendAgentPrompt(id, text, opts);
    };
    const t0 = 1_735_000_100_000;
    fakeNow = t0 + bound;
    r.agents.set("rn-oc", lead("rn-oc", {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:0:${t0}`,
      [COMPACT_STAGE_LABEL]: String(AUTO),
    }));
    const coord3 = makeCoord(failingSend);
    await coord3.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(attempts, 1);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], undefined);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], `1:${noteId}:0:${t0}:f`);

    // Restart well past another bound: still ENOENT -> must NOT send a second blind time.
    fakeNow += bound * 10;
    const coord4 = makeCoord(failingSend);
    await coord4.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(attempts, 1, "must never send a second time while ENOENT persists after :f");

    // Once the log reappears without marker, normal retry succeeds once with same clientMsgId.
    const logDir = join(baseHome, "runner", "agents");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "turn_done" }) + "\n");
    const recoveredAttempts = [];
    const coord5 = makeCoord(async (id, text, opts) => {
      if (text.startsWith("[Post-compaction recall")) recoveredAttempts.push({ opts });
      return r.sendAgentPrompt(id, text, opts);
    });
    await coord5.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(recoveredAttempts.length, 1);
    assert.equal(recoveredAttempts[0].opts.clientMsgId, `cn-${noteId}`);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
  }
});

test("L1 review fix: asks created in the same millisecond preserve insertion order instead of random id order", async () => {
  const { w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  const total = 20;
  for (let i = 0; i < total; i++) {
    await ledger.add({
      kind: "ask",
      title: `Same-ms ask #${String(i).padStart(2, "0")}`,
      sourceMsgId: `c:same-ms-${i}`,
      sourceIndex: 0,
      origin: "owner-intake",
    });
  }
  // Force every ask to share the exact same millisecond timestamp while keeping random commitment ids.
  const sameTs = "2026-12-24T23:00:00.123Z";
  const doc = JSON.parse(readFileSync(ledger.path, "utf8"));
  for (const c of doc.commitments) c.createdAt = sameTs;
  writeFileSync(ledger.path, JSON.stringify(doc, null, 2));

  const recs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome });
  const got = recs.unansweredOwnerMessages.map((m) => m.text);
  const expected = Array.from({ length: total }, (_, i) => `Same-ms ask #${String(i).padStart(2, "0")}`);
  assert.deepEqual(got, expected, "same-ms asks must stay in exact ledger insertion order");
});

test("L2 review fix: symlinks and non-files are refused for both recovery and delivery checks", async () => {
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const rootDir = process.env.VIBESQUAD_ROOT;
  const runnerDir = join(baseHome, "runner");
  const logDir = join(runnerDir, "agents");
  mkdirSync(logDir, { recursive: true });

  const secretText = "SECRET_SYMLINK_TARGET_ASK " + "do-not-read ".repeat(12);
  const noteId = "c1-symlink0000001";
  const targetFile = join(runnerDir, "secret-target.jsonl");
  writeFileSync(
    targetFile,
    [
      JSON.stringify({ type: "input", text: `[Post-compaction recall (l, note=${noteId}, from saved records; system note)]` }),
      JSON.stringify({ type: "input", owner: true, text: secretText }),
    ].join("\n") + "\n",
  );

  // Symlink agent log.
  symlinkSync(targetFile, join(logDir, "rn-sym.jsonl"));
  // Non-file (directory) agent log.
  mkdirSync(join(logDir, "rn-dir.jsonl"), { recursive: true });

  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(secretText),
    sourceMsgId: "c:sym-1",
    sourceText: secretText,
    sourceIndex: 0,
    origin: "owner-intake",
  });

  for (const id of ["rn-sym", "rn-dir"]) {
    const syncRecs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome, agentId: id });
    assert.equal(syncRecs.unansweredOwnerMessages[0].text.includes("do-not-read do-not-read do-not-read do-not-read do-not-read do-not-read do-not-read"), false, `sync recovery must refuse ${id}`);
    const asyncRecs = await collectPostCompactRecordsAsync({ teamId: "t", laneId: "l", baseHome, agentId: id });
    assert.equal(asyncRecs.unansweredOwnerMessages[0].text.includes("do-not-read do-not-read do-not-read do-not-read do-not-read do-not-read do-not-read"), false, `async recovery must refuse ${id}`);
  }

  const coord = createLeadHandoffCoordinator({
    rootDir,
    baseHome,
    compactNoteUnknownWaitMs: 0,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    sendMessage: (id, text, opts) => r.sendAgentPrompt(id, text, opts),
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });

  for (const id of ["rn-sym", "rn-dir"]) {
    r.agents.set(id, lead(id, {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_NOTE_PENDING_LABEL]: `1:${noteId}:0`,
      [COMPACT_STAGE_LABEL]: String(AUTO),
    }));
    const res = await coord.evaluateLead({ ...r.agents.get(id), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.notEqual(res.stage, "compact-note");
    assert.equal(r.agents.get(id).labels[COMPACT_NOTE_COUNT_LABEL], undefined, `${id} must not confirm delivery from symlink/non-file`);
    assert.equal(r.agents.get(id).labels[COMPACT_NOTE_PENDING_LABEL], `1:${noteId}:0`, `${id} must be treated as error (not ENOENT unknown) and keep pending untouched`);
  }
  assert.equal(recallNotes(r).length, 0, "symlink/non-file must never trigger blind fallback send");
});

test("L3 review fix: recovers owner text with maximum-size chips prefix across a 256 KiB chunk boundary", async () => {
  const { w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });

  const header = "# Context chips (l, from vs records; capped 6000 chars)\n\n## Active work\n- ";
  const chipsPrefix = header + "c".repeat(CHIPS_MAX_CHARS - header.length);
  assert.equal(chipsPrefix.length, CHIPS_MAX_CHARS);

  const ownerFull = "Max-chips owner ask crossing the 256 KiB chunk boundary CROSSING_BOUNDARY_TAIL_MARKER " + "m".repeat(500);
  await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(ownerFull),
    sourceMsgId: "c:l3-cross",
    sourceText: ownerFull,
    sourceIndex: 0,
    origin: "owner-intake",
  });

  // Construct JSONL so the owner event itself straddles the exact 256 KiB boundary measured backwards from EOF.
  const CHUNK = 256 * 1024;
  const targetLine = JSON.stringify({ type: "input", owner: true, text: `${chipsPrefix}\n\n${ownerFull}` }) + "\n";
  const targetBufLen = Buffer.byteLength(targetLine, "utf8");
  const trailingFillerLen = CHUNK - Math.floor(targetBufLen / 2);
  const trailingEventPrefix = '{"type":"delta","text":"';
  const trailingEventSuffix = '"}\n';
  const trailingTextLen = trailingFillerLen - Buffer.byteLength(trailingEventPrefix + trailingEventSuffix, "utf8");
  assert.ok(trailingTextLen > 0);
  const trailingLine = trailingEventPrefix + "t".repeat(trailingTextLen) + trailingEventSuffix;
  const leadingLine = JSON.stringify({ type: "delta", text: "lead" }) + "\n";

  // Verify the target line actually crosses the 256 KiB-from-EOF boundary.
  const tailBytes = Buffer.byteLength(trailingLine, "utf8");
  assert.ok(tailBytes < CHUNK && tailBytes + targetBufLen > CHUNK, "owner line must straddle the 256 KiB chunk boundary from EOF");

  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "rn-oc.jsonl"), leadingLine + targetLine + trailingLine);

  const syncRecs = collectPostCompactRecords({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc" });
  assert.equal(syncRecs.unansweredOwnerMessages.length, 1);
  assert.equal(syncRecs.unansweredOwnerMessages[0].text, ownerFull);
  assert.equal(syncRecs.unansweredOwnerMessages[0].text.includes("Context chips"), false);

  const asyncRecs = await collectPostCompactRecordsAsync({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc" });
  assert.equal(asyncRecs.unansweredOwnerMessages.length, 1);
  assert.equal(asyncRecs.unansweredOwnerMessages[0].text, ownerFull);
  assert.equal(asyncRecs.unansweredOwnerMessages[0].text.includes("Context chips"), false);
});

test("H1 tier-A fix: two coordinators over one fake runner never double-send (both orders, stale snapshot, crash recovery, newer compaction)", async () => {
  const mkCoord = (r, extra = {}) => createLeadHandoffCoordinator({
    rootDir: process.env.VIBESQUAD_ROOT,
    baseHome: process.env.VIBESQUAD_HOME,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    clearLabelsIf: (id, op) => r.updateLabelsIf(id, op),
    sendMessage: extra.sendMessage ?? ((id, text, opts) => r.sendAgentPrompt(id, text, opts)),
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: extra.getAgent ?? (async (id) => r.agents.get(id) ?? null),
    deleteHeartbeat: async () => {},
    ...(extra.compactStep ? { compactStep: extra.compactStep } : {}),
    ...(extra.compactCrossing ? { compactCrossing: extra.compactCrossing } : {}),
  });

  const seedLargeLog = (baseHome, text) => {
    const logDir = join(baseHome, "runner", "agents");
    mkdirSync(logDir, { recursive: true });
    const padLine = JSON.stringify({ type: "delta", text: "x".repeat(1024) }) + "\n";
    writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "input", owner: true, text }) + "\n" + padLine.repeat(2400));
  };

  // Order 1: coordA compacts (#1) and enters yielding async scan; coordB flushes on the same fake runner.
  {
    resetLeadHandoffState();
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
    const ask = "Order1 long ask " + "a".repeat(120);
    await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(ask), sourceMsgId: "c:h1-o1", sourceText: ask, sourceIndex: 0, origin: "owner-intake" });
    seedLargeLog(baseHome, ask);

    const noteIds = [];
    const sendMessage = async (id, text, opts) => {
      const m = text.match(/note=([^,]+),/);
      if (m) noteIds.push(m[1]);
      return r.sendAgentPrompt(id, text, opts);
    };
    const coordA = mkCoord(r, {
      sendMessage,
      compactStep: async (agent, opts) => {
        r.updateAgent(agent.id, { labels: { ...opts.labels, [COMPACT_COUNT_LABEL]: "1" } });
        return { outcome: "ok", after: 140_000, summary: "ok" };
      },
    });
    const coordB = mkCoord(r, { sendMessage });

    r.agents.set("rn-oc", lead("rn-oc"));
    const pA = coordA.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: FLAG + 100 } });
    await new Promise((res) => setImmediate(res));
    const pB = coordB.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    await Promise.all([pA, pB]);

    assert.equal(noteIds.length, 1, `order 1 must send exactly 1 note, got ${JSON.stringify(noteIds)}`);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    resetLeadHandoffState();
  }

  // Order 2: coordB enters flush scan first; coordA enters flush scan on the same fake runner (with stale snapshot).
  {
    resetLeadHandoffState();
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
    const ask = "Order2 long ask " + "b".repeat(120);
    await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(ask), sourceMsgId: "c:h1-o2", sourceText: ask, sourceIndex: 0, origin: "owner-intake" });
    seedLargeLog(baseHome, ask);

    const noteIds = [];
    const sendMessage = async (id, text, opts) => {
      const m = text.match(/note=([^,]+),/);
      if (m) noteIds.push(m[1]);
      return r.sendAgentPrompt(id, text, opts);
    };
    const coordA = mkCoord(r, { sendMessage });
    const coordB = mkCoord(r, { sendMessage });

    r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(AUTO) }));
    const staleSnap = { ...r.agents.get("rn-oc"), labels: { ...r.agents.get("rn-oc").labels }, lastUsage: { contextWindowUsedTokens: 200_000 } };
    const pB = coordB.evaluateLead(staleSnap);
    await new Promise((res) => setImmediate(res));
    const pA = coordA.evaluateLead(staleSnap);
    await Promise.all([pA, pB]);

    assert.equal(noteIds.length, 1, `order 2 must send exactly 1 note, got ${JSON.stringify(noteIds)}`);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    resetLeadHandoffState();
  }

  // Order 2b: coordB claims pending before scanning; coordA (without clearLabelsIf fallback, or stale labels) sees pending & note-count on re-read.
  {
    resetLeadHandoffState();
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
    const ask = "Order2b long ask " + "c".repeat(120);
    await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(ask), sourceMsgId: "c:h1-o2b", sourceText: ask, sourceIndex: 0, origin: "owner-intake" });
    seedLargeLog(baseHome, ask);

    let pendingAtScanStart = "";
    let notesSentAtClaim = -1;
    const origUpdateIf = r.updateLabelsIf.bind(r);
    const noteIds = [];
    const coordA = createLeadHandoffCoordinator({
      rootDir: process.env.VIBESQUAD_ROOT,
      baseHome,
      usageProviders: () => [],
      setLabels: (id, labels) => r.updateAgent(id, { labels }),
      clearLabelsIf: async (id, op) => r.updateLabelsIf(id, op),
      sendMessage: async (id, text, opts) => {
        const m = text.match(/note=([^,]+),/);
        if (m) noteIds.push(m[1]);
        pendingClaimedBeforeSend = Boolean(origGet("rn-oc")?.labels?.[COMPACT_NOTE_PENDING_LABEL]);
        return r.sendAgentPrompt(id, text, opts);
      },
      createAgent: (p) => r.createAgent(p),
      listAgents: async () => [...r.agents.values()],
      getAgent: async (id) => r.agents.get(id) ?? null,
      deleteHeartbeat: async () => {},
      compactStep: async (agent, opts) => {
        r.updateAgent(agent.id, { labels: { ...opts.labels, [COMPACT_COUNT_LABEL]: "1" } });
        return { outcome: "ok", after: 140_000, summary: "ok" };
      },
    });
    const origGet = r.agents.get.bind(r.agents);
    r.agents.set("rn-oc", lead("rn-oc"));
    let pendingClaimedBeforeSend = false;
    r.updateLabelsIf = async (id, op) => {
      if (op?.labels?.[COMPACT_NOTE_PENDING_LABEL]?.startsWith("1:")) {
        pendingAtScanStart = op.labels[COMPACT_NOTE_PENDING_LABEL];
        notesSentAtClaim = noteIds.length;
      }
      return origUpdateIf(id, op);
    };
    const coordB = mkCoord(r, {
      sendMessage: async (id, text, opts) => {
        const m = text.match(/note=([^,]+),/);
        if (m) noteIds.push(m[1]);
        pendingClaimedBeforeSend = Boolean(origGet("rn-oc")?.labels?.[COMPACT_NOTE_PENDING_LABEL]);
        return r.sendAgentPrompt(id, text, opts);
      },
    });
    // Start coordA compacting and coordB flushing concurrently: whichever wins must claim pending before scanning/sending, and only 1 note is sent.
    const pA = coordA.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: FLAG + 100 } });
    const pB = coordB.evaluateLead({ ...r.agents.get("rn-oc"), labels: { ...lead("rn-oc").labels, [COMPACT_COUNT_LABEL]: "1" }, lastUsage: { contextWindowUsedTokens: 200_000 } });
    await Promise.all([pA, pB]);
    assert.match(pendingAtScanStart, /^1:c1-[a-f0-9]+:\d+$/, "pending must be claimed BEFORE async log scan starts");
    assert.equal(notesSentAtClaim, 0, "pending claim must happen before sendMessage");
    assert.equal(noteIds.length, 1);
    assert.equal(pendingClaimedBeforeSend, true, "winner must have pending claimed before sending");
    resetLeadHandoffState();
  }

  // Crash between claim and send: coordA claims pending and throws before send; coordB recovers and sends ONCE with the same noteId.
  {
    resetLeadHandoffState();
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const logDir = join(baseHome, "runner", "agents");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "turn_done" }) + "\n");

    const noteIds = [];
    const clientMsgIds = [];
    const coordA = mkCoord(r, {
      sendMessage: async (id, text, opts) => {
        if (text.startsWith("[Post-compaction recall")) throw new Error("simulated crash before send");
        return r.sendAgentPrompt(id, text, opts);
      },
    });
    const coordB = mkCoord(r, {
      sendMessage: async (id, text, opts) => {
        const m = text.match(/note=([^,]+),/);
        if (m) noteIds.push(m[1]);
        if (opts?.clientMsgId) clientMsgIds.push(opts.clientMsgId);
        return r.sendAgentPrompt(id, text, opts);
      },
    });

    r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(AUTO) }));
    const rA = await coordA.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.notEqual(rA.stage, "compact-note");
    const claimed = r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL];
    const claimedId = claimed.split(":")[1];
    assert.match(claimedId, /^c1-[a-f0-9]+$/);

    const rB = await coordB.evaluateLead({ ...r.agents.get("rn-oc"), labels: { ...lead("rn-oc").labels, [COMPACT_COUNT_LABEL]: "1" }, lastUsage: { contextWindowUsedTokens: 200_000 } });
    assert.equal(rB.stage, "compact-note");
    assert.deepEqual(noteIds, [claimedId]);
    assert.deepEqual(clientMsgIds, [`cn-${claimedId}`]);
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    resetLeadHandoffState();
  }

  // Newer compaction across TWO coordinators is never blocked or missed.
  {
    resetLeadHandoffState();
    const { r, w } = setupOneChat("ok");
    w.stop();
    const baseHome = process.env.VIBESQUAD_HOME;
    const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
    const ask = "Newer compact ask " + "n".repeat(120);
    await ledger.add({ kind: "ask", title: formatAutoIntakeTitle(ask), sourceMsgId: "c:h1-new", sourceText: ask, sourceIndex: 0, origin: "owner-intake" });
    seedLargeLog(baseHome, ask);

    let compactCalls = 0;
    const tracker = createCrossingTracker({ lifeCap: LEAD_COMPACT_LIFE_CAP });
    const compactStep = async (agent, opts) => {
      compactCalls += 1;
      const count = compactCalls;
      r.updateAgent(agent.id, { labels: { ...opts.labels, [COMPACT_COUNT_LABEL]: String(count) } });
      return { outcome: "ok", after: count === 1 ? 140_000 : 120_000, summary: "ok" };
    };
    const coordA = mkCoord(r, { compactStep, compactCrossing: tracker });
    const coordB = mkCoord(r, { compactStep, compactCrossing: tracker });

    r.agents.set("rn-oc", lead("rn-oc"));
    const pA = coordA.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: FLAG + 100 } });
    await new Promise((res) => setImmediate(res));
    const pB = coordB.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: AUTO + 100 } });
    await Promise.all([pA, pB]);

    assert.equal(compactCalls, 2, "newer compaction on coordB must not be blocked or missed");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], "2");
    assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_PENDING_LABEL], "");
    const notes = recallNotes(r);
    assert.equal(notes.length, 1, "superseded note #1 must abort without sending");
    assert.match(notes[0].text, /note=c2-/);
    resetLeadHandoffState();
  }
});

test("M1 tier-A fix: hash is not cached as looked up when the log cannot be opened or read", async () => {
  const { w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  const fullAsk = "Retry after unreadable log RECOVER_AFTER_OPEN_ERROR " + "r".repeat(60);
  await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(fullAsk),
    sourceMsgId: "c:m1-open-err",
    sourceText: fullAsk,
    sourceIndex: 0,
    origin: "owner-intake",
  });

  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, "rn-oc.jsonl");
  // First scan: log file is missing (cannot be opened).
  const hashCache = { lookedUp: new Set(), found: new Map() };
  const first = await collectPostCompactRecordsAsync({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc", hashCache });
  assert.equal(first.unansweredOwnerMessages[0].text, formatAutoIntakeTitle(fullAsk));
  assert.equal(hashCache.lookedUp.size, 0, "unreadable/missing log must NOT mark hashes as looked up");

  // Second scan: log is now readable with the full ask -> MUST recover it!
  writeFileSync(logFile, JSON.stringify({ type: "input", owner: true, text: fullAsk }) + "\n");
  const second = await collectPostCompactRecordsAsync({ teamId: "t", laneId: "l", baseHome, agentId: "rn-oc", hashCache });
  assert.equal(second.unansweredOwnerMessages[0].text, fullAsk, "retry after log becomes readable must recover full text");
  assert.equal(hashCache.lookedUp.size, 1);
  assert.equal(hashCache.found.size, 1);
});

test("L1 tier-A fix: automatic recall never sends cached owner text across retry or handoff", async () => {
  resetLeadHandoffState();
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const ledger = openCommitmentLedger({ teamId: "t", laneId: "l" }, { rootDir: baseHome });
  const secretAsk = "Owner secret text cached before retire " + "s".repeat(60) + " SECRET_DROP_MARKER";
  await ledger.add({
    kind: "ask",
    title: formatAutoIntakeTitle(secretAsk),
    sourceMsgId: "c:l1-drop",
    sourceText: secretAsk,
    sourceIndex: 0,
    origin: "owner-intake",
  });
  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, "rn-oc.jsonl");
  writeFileSync(logFile, JSON.stringify({ type: "input", owner: true, text: secretAsk }) + "\n");

  const sentNotes = [];
  const coord = createLeadHandoffCoordinator({
    rootDir: process.env.VIBESQUAD_ROOT,
    baseHome,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    clearLabelsIf: (id, op) => r.updateLabelsIf(id, op),
    sendMessage: async (id, text, opts) => {
      if (text.startsWith("[Post-compaction recall")) {
        sentNotes.push(text);
        throw new Error("fail send so hash cache stays populated");
      }
      return r.sendAgentPrompt(id, text, opts);
    },
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });

  r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(AUTO) }));
  await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(sentNotes.length, 1);
  assert.doesNotMatch(sentNotes[0], /SECRET_DROP_MARKER/);

  // Remove the secret from disk before retrying with the warm cache.
  writeFileSync(logFile, JSON.stringify({ type: "turn_done" }) + "\n");
  await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(sentNotes.length, 2);
  assert.doesNotMatch(sentNotes[1], /SECRET_DROP_MARKER/);

  // Hand off / retire the lead: hash cache entry MUST be dropped across coordinators sharing the same baseHome.
  await coord.triggerSelfHandoff(r.agents.get("rn-oc"), { retireImmediately: true });
  const coord2 = createLeadHandoffCoordinator({
    rootDir: process.env.VIBESQUAD_ROOT,
    baseHome,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    clearLabelsIf: (id, op) => r.updateLabelsIf(id, op),
    sendMessage: async (id, text, opts) => {
      if (text.startsWith("[Post-compaction recall")) {
        sentNotes.push(text);
        throw new Error("fail send so hash cache stays populated");
      }
      return r.sendAgentPrompt(id, text, opts);
    },
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => r.agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });
  // Simulate checking the cache again for rn-oc after retire.
  r.updateAgent("rn-oc", { labels: { role: "lead", [COMPACT_COUNT_LABEL]: "1", [COMPACT_NOTE_COUNT_LABEL]: "" } });
  await coord2.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(sentNotes.length, 3);
  assert.doesNotMatch(sentNotes[2], /SECRET_DROP_MARKER/);
  resetLeadHandoffState();
});

test("L2 tier-A fix: local labels are not marked confirmed when confirm CAS pin fails and are re-read from runner", async () => {
  resetLeadHandoffState();
  const { r, w } = setupOneChat("ok");
  w.stop();
  const baseHome = process.env.VIBESQUAD_HOME;
  const logDir = join(baseHome, "runner", "agents");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "rn-oc.jsonl"), JSON.stringify({ type: "turn_done" }) + "\n");

  let confirmPinFailed = false;
  let getAgentAfterConfirmFail = 0;
  const coord = createLeadHandoffCoordinator({
    rootDir: process.env.VIBESQUAD_ROOT,
    baseHome,
    usageProviders: () => [],
    setLabels: (id, labels) => r.updateAgent(id, { labels }),
    clearLabelsIf: async (id, op) => {
      if (op?.labels?.[COMPACT_NOTE_COUNT_LABEL] === "1") {
        confirmPinFailed = true;
        return { applied: false };
      }
      return r.updateLabelsIf(id, op);
    },
    sendMessage: async (id, text, opts) => r.sendAgentPrompt(id, text, opts),
    createAgent: (p) => r.createAgent(p),
    listAgents: async () => [...r.agents.values()],
    getAgent: async (id) => {
      if (confirmPinFailed) getAgentAfterConfirmFail += 1;
      return r.agents.get(id) ?? null;
    },
    deleteHeartbeat: async () => {},
  });

  r.agents.set("rn-oc", lead("rn-oc", { [COMPACT_COUNT_LABEL]: "1", [COMPACT_STAGE_LABEL]: String(AUTO) }));
  await coord.evaluateLead({ ...r.agents.get("rn-oc"), lastUsage: { contextWindowUsedTokens: 200_000 } });
  assert.equal(confirmPinFailed, true);
  assert.ok(getAgentAfterConfirmFail >= 1, "must re-read runner labels when confirm CAS pin fails");
  assert.equal(r.agents.get("rn-oc").labels[COMPACT_NOTE_COUNT_LABEL], undefined);
  resetLeadHandoffState();
});

test("idea-3849: non-pilot lead compacts past 5 (no life cap), no reason=life-cap logged, and failed/still-over still hands off", async () => {
  const { r, w, laneLog, compactLogs } = setup("ok");
  r.agents.set("rn-l", lead("rn-l"));
  const totalCompacts = COMPACT_LIFE_CAP + 2;
  for (let i = 0; i < totalCompacts; i++) {
    await step(r, "rn-l", FLAG + 100, () => compactLogs() >= i + 1 && !compactPending.has("rn-l"));
    await step(r, "rn-l", 40_000, () => r.agents.get("rn-l").labels[COMPACT_STAGE_LABEL] === "");
  }
  assert.equal(compacts(r).length, totalCompacts);
  assert.equal(r.agents.get("rn-l").labels[COMPACT_COUNT_LABEL], String(totalCompacts));
  assert.equal(r.created.length, 0);
  assert.equal(laneLog().includes("reason=life-cap"), false);
  w.stop();

  for (const mode of ["fail", "over"]) {
    const s = setup(mode);
    s.r.agents.set("rn-l2", lead("rn-l2", { [COMPACT_COUNT_LABEL]: String(COMPACT_LIFE_CAP + 1) }));
    await step(s.r, "rn-l2", AUTO + 100, () => s.r.agents.get("rn-l2").labels["vs.compact-failures"] === "1");
    assert.equal(texts(s.r).includes("packet"), false);
    expireCooldown(s.r.agents.get("rn-l2"));
    await step(s.r, "rn-l2", AUTO + 100, () => texts(s.r).includes("packet") && !compactPending.has("rn-l2"));
    assert.equal(compacts(s.r).length, 2, mode);
    assert.equal(texts(s.r).includes("packet"), true, mode);
    // Once the handoff packet exists, the next evaluation spawns the auto-250 successor.
    const packetPath = join(process.env.VIBESQUAD_HOME, "teams", "t", "packet-l.md");
    mkdirSync(join(process.env.VIBESQUAD_HOME, "teams", "t"), { recursive: true });
    writeFileSync(packetPath, "# packet\n");
    await step(s.r, "rn-l2", AUTO + 100, () => s.r.created.length === 1);
    assert.equal(s.r.created.length, 1, mode);
    assert.equal(s.r.created[0].labels["vs.handoff-trigger"], "auto-250", mode);
    s.w.stop();
  }
});

test("idea-3850: stale pre-compact usage mid-turn does not send SOFT_FLAG_NUDGE; idle stale usage stays in place until the hard cap", async () => {
  // 1) Reproduces rn-1b1b8b8a5d67 / rn-0a7e4ff998b1: ACP /compact succeeds (estimated 6517 -> crossing still armed at 150k),
  //    then next turn starts (status=running) and emits stale pre-compact usage 208193 (without estimated:true), then 51494.
  {
    const compactor = { tried: new Set(), run: async () => ({ outcome: "ok", after: 6_517 }) };
    const { r, w } = setup("ok", { compactor });
    r.agents.set("rn-agy", { ...lead("rn-agy"), provider: "antigravity-cli", status: "idle" });
    r.agents.get("rn-agy").lastUsage = { contextWindowUsedTokens: 200_820, inputTokens: 200_820 };

    const c = await w.evaluate({ ...r.agents.get("rn-agy") });
    assert.equal(c.result.stage, "compact");
    assert.equal(r.agents.get("rn-agy").labels["vs.compact-outcome"], "ok");

    // Next turn begins after resume: stale pre-compact usage 208193 arrives mid-turn (no estimated/compactEstimate).
    const agy = r.agents.get("rn-agy");
    agy.status = "running";
    agy.lastUsage = { contextWindowUsedTokens: 208_193, inputTokens: 208_193 };
    const staleEval = await w.evaluate({ ...agy });
    assert.equal(staleEval.result.stage, "compact-deferred");
    assert.equal(staleEval.result.triggered, false);
    assert.equal(texts(r).includes("nudge"), false, "stale mid-turn reading must not send SOFT_FLAG_NUDGE");
    assert.notEqual(r.agents.get("rn-agy").labels["handoff-nudged"], "1");

    // 9s later, real post-compact reading 51494 arrives mid-turn -> re-arms cleanly, still no nudge.
    agy.lastUsage = { contextWindowUsedTokens: 51_494, inputTokens: 51_494 };
    await w.evaluate({ ...agy });
    assert.equal(r.agents.get("rn-agy").labels[COMPACT_STAGE_LABEL], "");
    assert.equal(texts(r).includes("nudge"), false);
    w.stop();
  }

  // 2) Real still-over after ok compaction: when the turn finishes (status=idle) still over 150k, SOFT_FLAG_NUDGE fires.
  {
    const compactor = { tried: new Set(), run: async () => ({ outcome: "ok", after: 6_517 }) };
    const { r, w } = setup("ok", { compactor });
    r.agents.set("rn-over150", { ...lead("rn-over150"), status: "idle" });
    r.agents.get("rn-over150").lastUsage = { contextWindowUsedTokens: FLAG + 20_000, inputTokens: FLAG + 20_000 };
    assert.equal((await w.evaluate({ ...r.agents.get("rn-over150") })).result.stage, "compact");

    // Mid-turn reading still over 150k -> deferred while running
    const a = r.agents.get("rn-over150");
    a.status = "running";
    a.lastUsage = { contextWindowUsedTokens: FLAG + 25_000, inputTokens: FLAG + 25_000 };
    assert.equal((await w.evaluate({ ...a })).result.stage, "compact-deferred");
    assert.equal(texts(r).includes("nudge"), false);

    // Turn ends (idle) still over 150k -> Hub80: NO 150k nudge; lead keeps working until 250k
    a.status = "idle";
    const idleEval = await w.evaluate({ ...a });
    assert.equal(idleEval.result.stage, "none");
    assert.equal(idleEval.result.triggered, false);
    assert.deepEqual(texts(r), []);
    w.stop();
  }

  // 3) A stale reading after ok compaction at 250k must not start a handoff, even at idle.
  {
    const compactor = { tried: new Set(), run: async () => ({ outcome: "ok", after: 6_517 }) };
    const { r, w } = setup("ok", { compactor });
    r.agents.set("rn-over250", { ...lead("rn-over250"), status: "idle" });
    r.agents.get("rn-over250").lastUsage = { contextWindowUsedTokens: AUTO + 10_000, inputTokens: AUTO + 10_000 };
    assert.equal((await w.evaluate({ ...r.agents.get("rn-over250") })).result.stage, "compact");

    const a = r.agents.get("rn-over250");
    a.status = "running";
    a.lastUsage = { contextWindowUsedTokens: AUTO + 15_000, inputTokens: AUTO + 15_000 };
    assert.equal((await w.evaluate({ ...a })).result.stage, "compact-deferred");
    assert.equal(texts(r).includes("packet"), false);

    // Turn ends with the same stale reading
    a.status = "idle";
    const idleEval = await w.evaluate({ ...a });
    assert.equal(idleEval.result.stage, "compact-pending");
    assert.equal(idleEval.result.triggered, false);
    assert.equal(texts(r).includes("packet"), false);
    w.stop();
  }

  // 4) Raw 300k hard cap is NEVER deferred, even mid-turn right after an ok compaction.
  {
    const compactor = { tried: new Set(), run: async () => ({ outcome: "ok", after: 6_517 }) };
    const { r, w } = setup("ok", { compactor });
    r.agents.set("rn-hard300", { ...lead("rn-hard300"), status: "idle" });
    r.agents.get("rn-hard300").lastUsage = { contextWindowUsedTokens: FLAG + 10_000, inputTokens: FLAG + 10_000 };
    assert.equal((await w.evaluate({ ...r.agents.get("rn-hard300") })).result.stage, "compact");

    const a = r.agents.get("rn-hard300");
    a.status = "running";
    a.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 500, inputTokens: LEAD_HARD_CAP_DEFAULT + 500 };
    const hardEval = await w.evaluate({ ...a });
    assert.equal(hardEval.result.stage, "hard-300");
    assert.equal(hardEval.result.triggered, true);
    assert.equal(r.created.length, 1);
    assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
    w.stop();
  }
});

function nativeCompactWatcher(t) {
  const { r, w } = setup();
  t.after(() => w.stop());
  writeCurrentPacket();
  const a = { ...lead("rn-native-trigger"), lastUsage: { contextWindowUsedTokens: 260_000 } };
  r.agents.set(a.id, a);
  let seq = 0;
  async function finish(trigger, failed) {
    const emit = fields => r.emit({ kind: "timeline", agentId: a.id, seq: ++seq, ...fields });
    emit({ type: "compacting", active: true });
    emit({ type: "compacting", active: false, result: failed ? "failed" : "success", trigger });
    if (!failed) emit({ type: "compacted", before: 260_000, after: 40_000, trigger });
    await new Promise(resolve => setImmediate(resolve));
  }
  return { r, a, finish, recorded: () => w.coordinator.state.recordedAutoCompactSeq.get(a.id),
    stage: async () => (await w.evaluate({ ...a })).result.stage };
}

for (const [trigger, failed] of [["manual", false], ["manual", true], [undefined, true], ["unknown", true]]) {
  test(`N1 watcher: ${trigger ?? "untagged"} ${failed ? "failure" : "success"} leaves Classic retry available`, async t => {
    const { r, a, finish, recorded, stage } = nativeCompactWatcher(t);
    await finish(trigger, failed);
    assert.equal(recorded(), undefined);
    assert.equal(a.labels["vs.compact-failures"], undefined);
    assert.equal(a.labels[COMPACT_ATTEMPT_AT_LABEL], undefined);
    assert.equal(await stage(), "compact");
    assert.equal(compacts(r).length, 1);
    assert.equal(r.created.length, 0);
  });
}

test("N1 watcher: auto failure cools then retries in place", async t => {
  const { r, a, finish, recorded, stage } = nativeCompactWatcher(t);
  await finish("auto", true);
  assert.equal(recorded(), 2);
  assert.equal(a.labels["vs.compact-failures"], "1");
  assert.equal(await stage(), "compact-cooling");
  assert.equal(compacts(r).length, 0);
  expireCooldown(a);
  assert.equal(await stage(), "compact");
  assert.equal(compacts(r).length, 1);
  assert.equal(r.created.length, 0);
});

test("N1 watcher: only auto success resets an existing failure", async t => {
  const { a, finish, recorded } = nativeCompactWatcher(t);
  await finish("auto", true);
  await finish("manual", false);
  assert.equal(recorded(), 2);
  assert.equal(a.labels["vs.compact-failures"], "1");
  await finish("auto", false);
  assert.equal(recorded(), 8);
  assert.equal(a.labels["vs.compact-failures"], "");
  assert.equal(a.labels[COMPACT_OUTCOME_LABEL], "ok");
});

async function emitNativeOutcome(r, a, seq, outcome) {
  const event = { kind: "timeline", agentId: a.id, seq, trigger: "auto", before: 260_000 };
  r.emit(outcome === "failed"
    ? { ...event, type: "compacting", active: false, result: "failed" }
    : { ...event, type: "compacted", after: 255_000 });
  await new Promise(resolve => setImmediate(resolve));
}

for (const oneChat of [false, true]) {
  for (const outcome of ["failed", "still-over"]) {
    test(`N1 H1: ${oneChat ? "One Chat" : "Classic"} repeated native ${outcome} preserves retry deadline`, async t => {
      const { r, w } = setup("fail", { oneChat });
      t.after(() => w.stop());
      writeCurrentPacket();
      const a = { ...lead(`rn-anchor-${oneChat}-${outcome}`), lastUsage: { contextWindowUsedTokens: 260_000 } };
      r.agents.set(a.id, a);
      const start = Date.now();
      let now = start;
      t.mock.method(Date, "now", () => now);
      for (const minute of [0, 4, 9]) {
        now = start + minute * 60_000;
        await emitNativeOutcome(r, a, minute + 1, outcome);
        assert.equal(a.labels["vs.compact-failures"], "1");
        assert.equal((await w.evaluate({ ...a })).result.stage, "compact-cooling");
        assert.equal(compacts(r).length, 0);
      }
      assert.equal(a.labels[COMPACT_ATTEMPT_AT_LABEL], new Date(start).toISOString() + "|" + AUTO);
      if (outcome === "still-over") assert.equal(a.labels[COMPACTED_AT], new Date(now).toISOString());
      now = start + 10 * 60_000;
      assert.equal((await w.evaluate({ ...a })).result.stage, oneChat ? "compact-exhausted" : "auto-250");
      assert.equal(compacts(r).length, 1);
      assert.equal(r.created.length, oneChat ? 0 : 1);
      if (oneChat) assert.equal(a.labels["vs.compact-status"], "compact-exhausted");
      else assert.equal(r.created[0].labels["vs.handoff-trigger"], "auto-250");
    });
  }
}

test("N1 M1: native 250k failure cools despite an earlier 150k stage", async t => {
  const { r, w } = setup();
  t.after(() => w.stop());
  const a = { ...lead("rn-earlier-stage"), lastUsage: { contextWindowUsedTokens: 260_000 } };
  r.agents.set(a.id, a);
  r.emit({ kind: "timeline", agentId: a.id, seq: 1, type: "compacted", trigger: "auto", before: 155_000, after: 140_000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.labels[COMPACT_STAGE_LABEL], String(FLAG));
  await emitNativeOutcome(r, a, 2, "failed");
  assert.equal(compacts(r).length, 0);
  assert.equal((await w.evaluate({ ...a })).result.stage, "compact-cooling");
  assert.equal(r.created.length, 0);
});

for (const [status, tokens] of [["running", 260_000], ["idle", 120_000]]) {
  test(`N1 L1: busy roster replay catches ${status === "running" ? "idle edge" : "token jump"}`, async t => {
    const { r, w } = setupOneChat();
    t.after(() => w.stop());
    const a = { ...lead("rn-roster-" + status), status };
    r.agents.set(a.id, a);
    r.usage(a.id, tokens);
    a.status = "idle";
    a.lastUsage = { contextWindowUsedTokens: 260_000 };
    r.emit({ kind: "roster", agents: [{ ...a }] });
    assert.ok(await until(() => a.labels[COMPACT_OUTCOME_LABEL] === "ok", 1500));
    assert.equal(compacts(r).length, 1);
    assert.equal(r.created.length, 0);
  });
}

for (const [failures, expected] of [["1", "compact-cooling"], ["2", "compact-exhausted"]]) {
  test(`N1 L2: One Chat flushes a deferred note once during ${expected}`, async t => {
    const { r, w } = setupOneChat();
    t.after(() => w.stop());
    const a = { ...lead("rn-held-note-" + failures, {
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_STAGE_LABEL]: String(FLAG),
      [COMPACT_OUTCOME_LABEL]: "failed",
      [COMPACT_ATTEMPT_AT_LABEL]: new Date(Date.now() - (failures === "2" ? 660_000 : 0)).toISOString() + "|" + AUTO,
      "vs.compact-failures": failures,
    }), lastUsage: { contextWindowUsedTokens: 260_000 } };
    r.agents.set(a.id, a);
    assert.equal((await w.evaluate({ ...a })).result.stage, expected);
    assert.equal(recallNotes(r).length, 1);
    assert.equal(a.labels[COMPACT_NOTE_COUNT_LABEL], "1");
    assert.equal((await w.evaluate({ ...a })).result.stage, expected);
    assert.equal(recallNotes(r).length, 1);
    assert.equal(compacts(r).length, 0);
    assert.equal(r.created.length, 0);
  });
}

for (const [trigger, tokens] of [["auto", 260_000], ["manual", 260_000], ["manual", 305_000]]) {
  test(`N1 stream-json: Claude ${trigger} failure at ${tokens} reaches watcher`, async t => {
    const { r, w, laneLog } = setup();
    t.after(() => w.stop());
    const a = { ...lead("rn-stream-" + trigger), status: "running" };
    r.agents.set(a.id, a);
    const root = process.env.VIBESQUAD_ROOT;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
    });
    const adapter = createClaudeAdapter({ spawnImpl: () => child, command: process.execPath, mcp: false, promptsDir: join(root, "prompts") });
    const backend = Object.create(RunnerBackend.prototype);
    backend.live = { emitted: new WeakSet() };
    const events = [];
    backend.listeners = new Set([ev => { events.push(ev); r.emit(ev); }]);
    let seq = 0;
    const handle = adapter.start({
      id: a.id, cwd: root, meta: a, env: {}, onExit() {},
      emit: (type, data) => backend.emitTimeline({ id: a.id, event: { seq: ++seq, type, ...data } }),
    });
    t.after(() => handle.kill());
    handle.send(trigger === "manual" ? "/compact keep decisions" : "continue");
    const status = fields => child.stdout.write(JSON.stringify({ type: "system", subtype: "status", ...fields }) + "\n");
    status({ status: "compacting" });
    r.usage(a.id, tokens);
    await tick();
    assert.equal(r.created.length, 0);
    status({ status: null, compact_result: "failed", compact_error: "too_few_groups" });
    await tick();
    assert.equal(a.labels["vs.compact-failures"], trigger === "auto" ? "1" : undefined);
    if (tokens >= 300_000) {
      await until(() => r.created.length === 1);
      assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
      assert.match(laneLog(), /before=305000.*reason=manual-too_few_groups/);
    }
    if (trigger === "auto" || tokens >= 300_000) assert.equal(a.labels[COMPACT_OUTCOME_LABEL], "failed");
    assert.equal(events.find(e => e.result === "failed")?.trigger, trigger);
    assert.equal(w.coordinator.state.recordedAutoCompactSeq.has(a.id), trigger === "auto");
  });
}

for (const oneChat of [false, true]) {
  for (const outcome of ["still-over", "failed"]) {
    test(`N1 busy retry: ${oneChat ? "One Chat" : "Classic"} native ${outcome} after cooldown leaves one explicit retry`, async t => {
      const { r, w } = setup("fail", { oneChat });
      t.after(() => w.stop());
      writeCurrentPacket();
      const a = { ...lead("rn-busy-retry"), status: "running", lastUsage: { contextWindowUsedTokens: 260_000 } };
      r.agents.set(a.id, a);
      const start = Date.now();
      let now = start;
      t.mock.method(Date, "now", () => now);
      for (const minute of [0, 11]) {
        now = start + minute * 60_000;
        await emitNativeOutcome(r, a, minute + 1, outcome);
        assert.equal(a.labels["vs.compact-failures"], "1");
        assert.equal(a.labels[COMPACT_ATTEMPT_AT_LABEL], new Date(start).toISOString() + "|" + AUTO);
        assert.equal(compacts(r).length, 0);
        assert.equal(r.created.length, 0);
        assert.notEqual(a.labels["vs.compact-status"], "compact-exhausted");
      }
      a.status = "idle";
      r.usage(a.id, 255_000);
      await until(() => oneChat ? a.labels["vs.compact-status"] === "compact-exhausted" : r.created.length === 1);
      assert.equal(compacts(r).length, 1);
      assert.equal(a.labels["vs.compact-failures"], "2");
      assert.equal(r.created.length, oneChat ? 0 : 1);
    });
  }
}

test("N1 controller: corrupt teams.json falls back to Classic", async t => {
  const { r, w } = setup("ok", { oneChat: true });
  t.after(() => w.stop());
  writeCurrentPacket();
  writeFileSync(join(process.env.VIBESQUAD_ROOT, "teams.json"), "{");
  const a = { ...lead("rn-corrupt"), provider: noCompactProvider, lastUsage: { contextWindowUsedTokens: 260_000 } };
  r.agents.set(a.id, a);
  assert.equal((await w.evaluate({ ...a })).result.stage, "auto-250");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "auto-250");
});

test("N1 controller: 150k exhaustion does not stamp a One Chat lead during self-handoff", async t => {
  const { r, w } = setupOneChat("fail");
  t.after(() => w.stop());
  const a = { ...lead("rn-self-handoff", {
    [COMPACT_OUTCOME_LABEL]: "failed", [COMPACT_ATTEMPT_AT_LABEL]: new Date().toISOString() + "|" + FLAG,
    "vs.compact-failures": "2",
  }), lastUsage: { contextWindowUsedTokens: FLAG + 100 } };
  r.agents.set(a.id, a);
  w.coordinator.state.selfHandedOff.add(a.id);
  assert.equal((await w.evaluate({ ...a })).result.stage, "none");
  assert.equal(a.labels["vs.compact-status"], undefined);
  w.coordinator.state.selfHandedOff.delete(a.id);
  assert.equal((await w.evaluate({ ...a })).result.stage, "compact-exhausted");
});
