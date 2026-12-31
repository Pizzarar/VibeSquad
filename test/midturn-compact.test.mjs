// bug-3849b-midturn-compact: mid-turn compaction for Claude leads/Buddies,
// auto-compact metric/crossing tracking, and bounded hard-300 wait while a compaction is active.
import "./helpers/clean-env.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CLAUDE_BUDDY_AUTOCOMPACT_TOKENS,
  CLAUDE_LEAD_AUTOCOMPACT_TOKENS,
  claudeAutoCompactTokens,
  createClaudeAdapter,
} from "../runner/adapters/claude.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { createCompactor } from "../server/compact-step.mjs";
import {
  COMPACT_COUNT_LABEL,
  COMPACT_OUTCOME_LABEL,
  COMPACT_STAGE_LABEL,
  autoCompactPending,
  compactPending,
} from "../server/compact-crossing.mjs";
import {
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  resetLeadHandoffState,
} from "../server/lead-handoff.mjs";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});

function fakeSpawn() {
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    impl.calls.push({ file, args, opts, child });
    return child;
  };
  impl.calls = [];
  return impl;
}

function makeFakeRunner() {
  const agents = new Map();
  const sent = [];
  const created = [];
  const listeners = new Set();
  let seq = 0;
  const runner = {
    agents, sent, created,
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    emit(ev) { for (const l of [...listeners]) l(ev); },
    async updateAgent(id, { labels }) {
      const a = agents.get(id);
      if (a && labels) a.labels = { ...a.labels, ...labels };
    },
    async updateLabelsIf(id, { labels, ifLabels }) {
      const a = agents.get(id);
      if (!a) throw new Error(`no such agent ${id}`);
      for (const [k, allowed] of Object.entries(ifLabels ?? {})) {
        if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
      }
      a.labels = { ...a.labels, ...labels };
      return { applied: true };
    },
    async sendAgentPrompt(id, text, opts) {
      sent.push({ id, text, ...(opts ? { opts } : {}) });
      return { ok: true, delivered: true };
    },
    async createAgent(p) {
      const id = `rn-succ-${created.length}`;
      created.push({ id, ...p });
      agents.set(id, { id, provider: p.config?.provider ?? "claude", title: p.config?.title ?? id, labels: p.labels, status: "idle" });
      return { id, labels: p.labels, status: "idle" };
    },
    async fetchAgent(id) { return { agent: agents.get(id) }; },
    async listAgents() { return [...agents.values()]; },
    async deleteHeartbeat() {},
    pushUsage(id, tokens, status = "running") {
      const a = agents.get(id);
      a.status = status;
      a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      this.emit({ kind: "agent", agent: { ...a, labels: { ...a.labels } } });
    },
    pushTimeline(id, fields) {
      this.emit({ kind: "timeline", agentId: id, seq: ++seq, ts: Date.now(), ...fields });
    },
  };
  return runner;
}

function setupWatcher({ hardCapCompactWaitMs } = {}) {
  resetLeadHandoffState();
  const dir = mkdtempSync(join(tmpdir(), "vs-midturn-compact-"));
  tmpDirs.push(dir);
  const home = join(dir, "home");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({ teams: [{ id: "efi", name: "EFI", lanes: [{ id: "efi", name: "EFI" }] }] }),
  );
  process.env.VIBESQUAD_ROOT = dir;
  process.env.VIBESQUAD_HOME = home;
  const r = makeFakeRunner();
  const c = createCompactor({
    runner: r,
    timeoutMs: 200,
    settleMs: 10,
    log: ({ agent, text, teamId, laneId }) => appendVsLogEntry({ teamId, laneId, agent, type: "metric", text }, home),
  });
  const w = startTokenWatcher({
    runner: r,
    rootDir: dir,
    baseHome: home,
    compactor: c,
    ...(hardCapCompactWaitMs !== undefined ? { hardCapCompactWaitMs } : {}),
  });
  const readLog = () => {
    const p = join(home, "teams", "efi", "log.jsonl");
    return existsSync(p) ? readFileSync(p, "utf8") : "";
  };
  return { dir, home, r, w, readLog };
}

const tick = (ms = 40) => new Promise((res) => setTimeout(res, ms));
async function until(pred, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await tick(15);
  }
  return pred();
}

test("claudeAutoCompactTokens: leads and Buddies get 250k (above 150k Buddy cap), workers and text-only seats are untouched", () => {
  assert.equal(CLAUDE_LEAD_AUTOCOMPACT_TOKENS, 250_000);
  assert.equal(CLAUDE_BUDDY_AUTOCOMPACT_TOKENS, 250_000);
  assert.equal(claudeAutoCompactTokens({ role: "lead" }), CLAUDE_LEAD_AUTOCOMPACT_TOKENS);
  assert.equal(claudeAutoCompactTokens({ labels: { role: "lead" } }), CLAUDE_LEAD_AUTOCOMPACT_TOKENS);
  assert.equal(claudeAutoCompactTokens({ role: "brainstorm" }), CLAUDE_BUDDY_AUTOCOMPACT_TOKENS);
  assert.equal(claudeAutoCompactTokens({ labels: { role: "brainstorm" } }), CLAUDE_BUDDY_AUTOCOMPACT_TOKENS);
  assert.equal(claudeAutoCompactTokens({ role: "worker" }), null);
  assert.equal(claudeAutoCompactTokens({ labels: { role: "worker" } }), null);
  assert.equal(claudeAutoCompactTokens({ labels: { role: "digest" } }), null);
  assert.equal(claudeAutoCompactTokens({ role: "lead", labels: { "vs.tools": "none" } }), null);
  // L4: dead meta.autoCompactTokens override is removed; role default always applies.
  assert.equal(claudeAutoCompactTokens({ role: "lead", autoCompactTokens: 180_000 }), CLAUDE_LEAD_AUTOCOMPACT_TOKENS);

  const root = mkdtempSync(join(tmpdir(), "vs-ac-args-"));
  tmpDirs.push(root);
  const spawnImpl = fakeSpawn();
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false, promptsDir: join(root, "prompts") });
  adapter.start({ id: "rn-w", cwd: root, meta: { role: "worker", labels: { role: "worker" } }, env: {}, emit() {}, onExit() {} });
  adapter.start({ id: "rn-b", cwd: root, meta: { role: "brainstorm", labels: { role: "brainstorm" } }, env: {}, emit() {}, onExit() {} });
  assert.ok(!spawnImpl.calls[0].args.includes("--autocompact"), "worker must not get --autocompact");
  const bArgs = spawnImpl.calls[1].args;
  assert.equal(bArgs[bArgs.indexOf("--autocompact") + 1], String(CLAUDE_BUDDY_AUTOCOMPACT_TOKENS));
});

// Real recorded mid-turn auto-compaction frames captured from claude 2.1.345 (claude-haiku-5-5,
// --autocompact 100000, stream-json) with session_id / uuid / timestamps replaced by neutral values.
const PROBE_STATUS_COMPACTING = {
  type: "system",
  subtype: "status",
  status: "compacting",
  compact_output_chars: 0,
  session_id: "sess-probe-1",
  uuid: "uuid-status-1",
  written_at: "2026-01-01T00:00:01.000Z",
};
const PROBE_STATUS_DONE = {
  type: "system",
  subtype: "status",
  status: null,
  compact_result: "success",
  session_id: "sess-probe-1",
  uuid: "uuid-status-2",
  written_at: "2026-01-01T00:00:07.000Z",
};
const PROBE_COMPACT_BOUNDARY = {
  type: "system",
  subtype: "compact_boundary",
  uuid: "uuid-boundary-1",
  compact_metadata: {
    trigger: "auto",
    pre_tokens: 63438,
    post_tokens: 22635,
    cumulative_dropped_tokens: 40803,
    duration_ms: 6150,
    preserved_segment: { head_uuid: "uuid-h", anchor_uuid: "uuid-a", tail_uuid: "uuid-t" },
    preserved_messages: { anchor_uuid: "uuid-a", uuids: ["uuid-h", "uuid-t"], all_uuids: ["uuid-h", "uuid-t"] },
  },
  logical_parent_uuid: "uuid-t",
  session_id: "sess-probe-1",
  written_at: "2026-01-01T00:00:07.100Z",
};

test("EFI reproduction: Claude lead gets --autocompact, parses real recorded frames mid-turn, keeps one chat and logs compact-step", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-efi-claude-"));
  tmpDirs.push(root);
  const spawnImpl = fakeSpawn();
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false, promptsDir: join(root, "prompts") });
  const adapterEvents = [];
  const handle = adapter.start({
    id: "rn-efi-lead",
    model: "claude-opus-5-6",
    cwd: root,
    meta: { role: "lead", labels: { role: "lead", team: "efi", lane: "efi" } },
    env: {},
    emit: (type, data) => adapterEvents.push({ type, ...data }),
    onExit() {},
  });
  const { args, child } = spawnImpl.calls[0];
  const acIdx = args.indexOf("--autocompact");
  assert.ok(acIdx >= 0, "Claude lead must be spawned with --autocompact");
  assert.equal(args[acIdx + 1], "250000");

  const { r, w, readLog } = setupWatcher({ hardCapCompactWaitMs: 500 });
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-efi-lead",
    provider: "claude",
    model: "claude-opus-5-6",
    title: "★ EFI1",
    cwd: root,
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "1" },
    lastUsage: { contextWindowUsedTokens: 147_597, inputTokens: 147_597 },
  };
  r.agents.set(lead.id, lead);

  // Turn starts at 148k -> grows past 150k -> owner steers follow-up at 197k -> wake at 228k
  handle.send("can i get a full export of info?");
  r.pushUsage(lead.id, 147_597, "running");
  await tick();
  r.pushUsage(lead.id, 159_219, "running");
  await tick();
  handle.send("balance too would work, game time.");
  r.pushUsage(lead.id, 196_985, "running");
  await tick();
  r.pushUsage(lead.id, 228_523, "running");
  await tick();

  // Claude CLI starts mid-turn auto-compaction (real recorded status frame)
  child.stdout.write(JSON.stringify(PROBE_STATUS_COMPACTING) + "\n");
  await tick();
  assert.ok(adapterEvents.some((e) => e.type === "compacting" && e.active === true));
  r.pushTimeline(lead.id, { type: "compacting", active: true });

  // Even if a >300k usage reading arrives while auto-compaction is running, do NOT spawn a successor
  r.pushUsage(lead.id, 307_487, "running");
  await tick();
  assert.equal(r.created.length, 0, "must not spawn successor while mid-turn compaction is active");

  // Claude CLI finishes auto-compaction mid-turn (real recorded status:null + compact_boundary order)
  child.stdout.write(JSON.stringify(PROBE_STATUS_DONE) + "\n");
  child.stdout.write(JSON.stringify(PROBE_COMPACT_BOUNDARY) + "\n");
  await tick();
  const doneStatus = adapterEvents.find((e) => e.type === "compacting" && e.active === false);
  assert.deepEqual(doneStatus, { type: "compacting", active: false, trigger: "auto", result: "success" });
  const compactedEv = adapterEvents.find((e) => e.type === "compacted");
  assert.deepEqual(compactedEv, { type: "compacted", before: 63438, after: 22635, trigger: "auto", durationMs: 6150 });
  assert.ok(adapterEvents.some((e) => e.type === "usage" && e.contextTokens === 22635));

  r.pushTimeline(lead.id, { type: "compacting", active: false, result: "success" });
  r.pushTimeline(lead.id, { type: "compacted", before: 63438, after: 22635, trigger: "auto", durationMs: 6150 });
  await tick();
  assert.equal(r.agents.get(lead.id).labels[COMPACT_OUTCOME_LABEL], "ok");
  assert.equal(r.agents.get(lead.id).labels[COMPACT_COUNT_LABEL], "1");

  // Subsequent 22.6k usage reading re-arms the crossing (hysteresis) and clears outcome
  r.pushUsage(lead.id, 22_635, "running");
  await tick();
  assert.equal(r.agents.get(lead.id).labels[COMPACT_STAGE_LABEL], "", "22.6k < re-arm line re-arms crossing");
  assert.equal(r.agents.get(lead.id).labels[COMPACT_OUTCOME_LABEL], "cleared");

  // Turn completes normally with no successor spawned
  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", stop_reason: "end_turn", total_cost_usd: 0.42 }) + "\n");
  await tick();
  r.pushUsage(lead.id, 52_000, "idle");
  await tick();

  assert.equal(r.created.length, 0, "healthy lead must keep one chat with no successor");
  assert.equal(r.agents.get(lead.id).labels[COMPACT_COUNT_LABEL], "1");
  assert.ok(readLog().includes("compact-step lead agent=rn-efi-lead outcome=ok before=63438 after=22635"), "logs compact-step lead metric");
  assert.equal(compactPending.has(lead.id), false);
  assert.equal(autoCompactPending.has(lead.id), false);
});

// Note: no real failure frame was produced in the live CLI probe (only compact_result: "success" was observed).
// These failure frames are synthetic; the adapter treats any compact_result other than "success" (or any
// compact_error) as failed so an unexpected CLI failure string still fails safe.
test("mid-turn auto-compaction failure treats any non-'success' compact_result as failed, logs failed, and hands off past 300k", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-efi-fail-"));
  tmpDirs.push(root);
  const spawnImpl = fakeSpawn();
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false, promptsDir: join(root, "prompts") });
  const adapterEvents = [];
  adapter.start({
    id: "rn-fail-lead",
    cwd: root,
    meta: { role: "lead", labels: { role: "lead", team: "efi", lane: "efi" } },
    env: {},
    emit: (type, data) => adapterEvents.push({ type, ...data }),
    onExit() {},
  });
  const { child } = spawnImpl.calls[0];
  child.stdout.write(JSON.stringify(PROBE_STATUS_COMPACTING) + "\n");
  child.stdout.write(JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "too_few_groups" }) + "\n");
  // Any non-"success" compact_result (even without compact_error) must also map to result="failed".
  child.stdout.write(JSON.stringify(PROBE_STATUS_COMPACTING) + "\n");
  child.stdout.write(JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "aborted" }) + "\n");
  // And compact_error alone without compact_result maps to result="failed".
  child.stdout.write(JSON.stringify(PROBE_STATUS_COMPACTING) + "\n");
  child.stdout.write(JSON.stringify({ type: "system", subtype: "status", status: null, compact_error: "context_too_small" }) + "\n");
  await tick();
  const ended = adapterEvents.filter((e) => e.type === "compacting" && e.active === false);
  assert.deepEqual(ended, [
    { type: "compacting", active: false, trigger: "auto", result: "failed", error: "too_few_groups" },
    { type: "compacting", active: false, trigger: "auto", result: "failed", error: "aborted" },
    { type: "compacting", active: false, trigger: "auto", result: "failed", error: "context_too_small" },
  ]);

  const { r, w, readLog } = setupWatcher({ hardCapCompactWaitMs: 500 });
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-fail-lead",
    provider: "claude",
    title: "★ EFI2",
    cwd: root,
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "2" },
    lastUsage: { contextWindowUsedTokens: 305_000, inputTokens: 305_000 },
  };
  r.agents.set(lead.id, lead);
  r.pushTimeline(lead.id, { type: "compacting", active: true });
  r.pushUsage(lead.id, 305_000, "running");
  await tick();
  assert.equal(r.created.length, 0, "waits while auto-compaction is running");

  // Auto-compaction fails -> clears wait, logs outcome=failed, and hands off immediately
  r.pushTimeline(lead.id, { type: "compacting", active: false, result: "failed", error: "too_few_groups" });
  await until(() => r.created.length === 1);
  assert.equal(r.created.length, 1, "failed compaction past 300k must hand off");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
  assert.ok(readLog().includes("compact-step lead agent=rn-fail-lead outcome=failed"));
});

test("hung compaction past 300k is bounded by hardCapCompactWaitMs and falls through to hard-300 handoff", async (t) => {
  const { r, w, readLog } = setupWatcher({ hardCapCompactWaitMs: 120 });
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-hung-lead",
    provider: "claude",
    title: "★ EFI3",
    cwd: "/x",
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "3" },
    lastUsage: { contextWindowUsedTokens: 310_000, inputTokens: 310_000 },
  };
  r.agents.set(lead.id, lead);
  r.pushTimeline(lead.id, { type: "compacting", active: true });
  r.pushUsage(lead.id, 310_000, "running");
  await tick(40);
  assert.equal(r.created.length, 0, "does not spawn before wait bound expires");

  // Wait past hardCapCompactWaitMs (120ms + 50ms timer buffer) -> timer wakes and hands off
  await until(() => r.created.length === 1);
  assert.equal(r.created.length, 1, "hung compaction must still end in hard-300 handoff");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
  assert.ok(readLog().includes("compact-step lead agent=rn-hung-lead outcome=timeout"));
  assert.ok(readLog().includes("reason=hard-cap-wait"));
});

test("still-over mid-turn compaction past 300k logs still-over and hands off", async (t) => {
  const { r, w, readLog } = setupWatcher({ hardCapCompactWaitMs: 500 });
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-over-lead",
    provider: "claude",
    title: "★ EFI4",
    cwd: "/x",
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "4" },
    lastUsage: { contextWindowUsedTokens: 312_000, inputTokens: 312_000 },
  };
  r.agents.set(lead.id, lead);
  r.pushTimeline(lead.id, { type: "compacting", active: true });
  r.pushUsage(lead.id, 312_000, "running");
  await tick();
  assert.equal(r.created.length, 0);

  // Compaction finishes but stays over 300k
  r.pushTimeline(lead.id, { type: "compacting", active: false });
  r.pushTimeline(lead.id, { type: "compacted", before: 312_000, after: 304_000, trigger: "auto", durationMs: 5000 });
  r.pushUsage(lead.id, 304_000, "running");
  await until(() => r.created.length === 1);
  assert.equal(r.created.length, 1, "still-over compaction must hand off");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
  assert.ok(readLog().includes("compact-step lead agent=rn-over-lead outcome=still-over before=312000 after=304000"));
});

test("provider that cannot compact (codex) still hands off immediately at 300k", async (t) => {
  const { r, w } = setupWatcher({ hardCapCompactWaitMs: 500 });
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-codex-lead",
    provider: "codex",
    model: "gpt-6.2-sol",
    title: "★ EFI5",
    cwd: "/x",
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "5" },
    lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 5000, inputTokens: LEAD_HARD_CAP_DEFAULT + 5000 },
  };
  r.agents.set(lead.id, lead);
  r.pushUsage(lead.id, LEAD_HARD_CAP_DEFAULT + 5000, "running");
  await until(() => r.created.length === 1);
  assert.equal(r.created.length, 1, "non-compact provider hands off at hard cap");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
});

test("errored lead at 300k does not wait on compaction and hands off immediately", async (t) => {
  const { r, w } = setupWatcher({ hardCapCompactWaitMs: 500 });
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-err-lead",
    provider: "claude",
    title: "★ EFI6",
    cwd: "/x",
    status: "error",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "6" },
    lastUsage: { contextWindowUsedTokens: 305_000, inputTokens: 305_000 },
  };
  r.agents.set(lead.id, lead);
  autoCompactPending.set(lead.id, Date.now());
  r.pushUsage(lead.id, 305_000, "error");
  await until(() => r.created.length === 1);
  assert.equal(r.created.length, 1, "errored lead must still hand off immediately");
  assert.equal(r.created[0].labels["vs.handoff-trigger"], "hard-300");
  autoCompactPending.delete(lead.id);
});

test("hysteresis holds after mid-turn auto-compact landing inside the hysteresis band (140k < 150k, >= 135k)", async (t) => {
  const { r, w } = setupWatcher();
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-hyst-lead",
    provider: "claude",
    title: "★ EFI7",
    cwd: "/x",
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "7" },
    lastUsage: { contextWindowUsedTokens: 160_000, inputTokens: 160_000 },
  };
  r.agents.set(lead.id, lead);
  r.pushTimeline(lead.id, { type: "compacted", before: 160_000, after: 140_000, trigger: "auto", durationMs: 3000 });
  await tick();
  assert.equal(r.agents.get(lead.id).labels[COMPACT_STAGE_LABEL], String(LEAD_FLAG_DEFAULT));
  assert.equal(r.agents.get(lead.id).labels[COMPACT_COUNT_LABEL], "1");

  // 140k is inside the hysteresis band (>= 135k re-arm line) -> must NOT re-arm
  r.pushUsage(lead.id, 140_000, "idle");
  await tick();
  assert.equal(r.agents.get(lead.id).labels[COMPACT_STAGE_LABEL], String(LEAD_FLAG_DEFAULT), "must not re-arm inside hysteresis band");
});

test("M2: missing post_tokens records outcome=unknown (not ok) and preserves soft-flag stamps until a real usage reading arrives", async (t) => {
  const { r, w, readLog } = setupWatcher();
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-nopost-lead",
    provider: "claude",
    title: "★ EFI8",
    cwd: "/x",
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "8", "handoff-nudged": "1", "handoff-flagged": "1" },
    lastUsage: { contextWindowUsedTokens: 210_000, inputTokens: 210_000 },
  };
  r.agents.set(lead.id, lead);
  r.pushTimeline(lead.id, { type: "compacted", before: 210_000, trigger: "auto", durationMs: 4000 });
  await tick();
  assert.equal(r.agents.get(lead.id).labels[COMPACT_OUTCOME_LABEL], "unknown");
  assert.equal(r.agents.get(lead.id).labels["handoff-nudged"], "1", "must not clear nudge stamp without a real after measurement");
  assert.equal(r.agents.get(lead.id).labels["handoff-flagged"], "1", "must not clear flag stamp without a real after measurement");
  assert.ok(readLog().includes("compact-step lead agent=rn-nopost-lead outcome=unknown before=210000 after=?"));

  // Next real usage reading under the re-arm line re-arms and clears outcome
  r.pushUsage(lead.id, 45_000, "running");
  await tick();
  assert.equal(r.agents.get(lead.id).labels[COMPACT_STAGE_LABEL], "");
  assert.equal(r.agents.get(lead.id).labels[COMPACT_OUTCOME_LABEL], "cleared");

  // Buddy missing post_tokens also records outcome=unknown and preserves vs.token-warned
  const buddy = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-nopost-buddy",
    provider: "claude",
    title: "Buddy",
    cwd: "/x",
    status: "running",
    labels: { role: "brainstorm", team: "efi", lane: "efi", "vs.token-warned": "1" },
    lastUsage: { contextWindowUsedTokens: 160_000, inputTokens: 160_000 },
  };
  r.agents.set(buddy.id, buddy);
  r.pushTimeline(buddy.id, { type: "compacted", before: 160_000, trigger: "auto", durationMs: 3000 });
  await tick();
  assert.equal(r.agents.get(buddy.id).labels["vs.token-warned"], "1", "Buddy warn label stays until measured");
  assert.ok(readLog().includes("compact-step buddy agent=rn-nopost-buddy outcome=unknown before=160000 after=?"));
});

test("L2: replayed manual /compact event after reconnect + timeout is not double-counted or allowed to overwrite timeout outcome", async (t) => {
  const { r, w, readLog } = setupWatcher();
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-replay-lead",
    provider: "claude",
    title: "★ EFI9",
    cwd: "/x",
    status: "idle",
    labels: {
      role: "lead",
      team: "efi",
      lane: "efi",
      ord: "9",
      [COMPACT_COUNT_LABEL]: "1",
      [COMPACT_OUTCOME_LABEL]: "timeout",
    },
    lastUsage: { contextWindowUsedTokens: 170_000, inputTokens: 170_000 },
  };
  r.agents.set(lead.id, lead);
  // compactPending is empty (simulating compact-step already timed out before reconnect replayed the manual boundary)
  r.pushTimeline(lead.id, { type: "compacted", before: 170_000, after: 60_000, trigger: "manual", durationMs: 5000 });
  r.pushTimeline(lead.id, { type: "compacted", before: 170_000, after: 60_000, durationMs: 5000 });
  await tick();
  assert.equal(r.agents.get(lead.id).labels[COMPACT_COUNT_LABEL], "1", "manual/untagged replay must not bump count");
  assert.equal(r.agents.get(lead.id).labels[COMPACT_OUTCOME_LABEL], "timeout", "manual/untagged replay must not overwrite timeout");
  assert.equal(readLog(), "", "must not log a second compact-step entry");
});

test("removing a lead clears hardCapWaitSince and recordedAutoCompactSeq", async (t) => {
  const { r, w } = setupWatcher({ hardCapCompactWaitMs: 500 });
  t.after(() => w.stop());
  const lead = {
    wakeVersion: 1, wakeOrigins: [], id: "rn-rm-lead",
    provider: "claude",
    title: "★ EFI10",
    cwd: "/x",
    status: "running",
    labels: { role: "lead", team: "efi", lane: "efi", ord: "10" },
    lastUsage: { contextWindowUsedTokens: 310_000, inputTokens: 310_000 },
  };
  r.agents.set(lead.id, lead);
  r.pushTimeline(lead.id, { type: "compacting", active: true });
  r.pushUsage(lead.id, 310_000, "running");
  await tick();
  assert.ok(w.coordinator.state.hardCapWaitSince.has(lead.id), "hardCapWaitSince populated during hard-cap wait");

  r.pushTimeline(lead.id, { type: "compacted", before: 310_000, after: 80_000, trigger: "auto", durationMs: 2000 });
  await tick();
  assert.ok(w.coordinator.state.recordedAutoCompactSeq.has(lead.id), "recordedAutoCompactSeq populated after auto-compact");

  // Re-arm hardCapWaitSince too, then remove the lead
  r.pushTimeline(lead.id, { type: "compacting", active: true });
  r.pushUsage(lead.id, 310_000, "running");
  await tick();
  assert.ok(w.coordinator.state.hardCapWaitSince.has(lead.id));

  r.emit({ kind: "remove", agentId: lead.id });
  await tick();
  assert.equal(w.coordinator.state.hardCapWaitSince.has(lead.id), false, "hardCapWaitSince cleared on remove");
  assert.equal(w.coordinator.state.recordedAutoCompactSeq.has(lead.id), false, "recordedAutoCompactSeq cleared on remove");
});
