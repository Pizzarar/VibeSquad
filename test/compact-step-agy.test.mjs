// K2b (docs/lanes/perfection/K2B.md) end to end: a fake agy ACP child under the real Runner + ACP adapter, its log events folded
// by the real reduceTurn into the backend's turn events, driving the real compact-step.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner } from "../runner/runner.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { reduceTurn } from "../server/backend/runner-backend.mjs";
import { createCompactor } from "../server/compact-step.mjs";
import { GEMINI_CHEAP_MODEL } from "../server/model-ids.mjs";

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-k2b-")); tmpDirs.push(d); return d; };

/** Fake `agy acp`: prompt n is answered by replies[n](child, msg); records every prompt text. */
function fakeAgy(replies) {
  const prompts = [];
  const impl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    const push = (o) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") push({ id: m.id, result: { protocolVersion: 1 } });
        if (m.method === "session/new") {
          const models = { currentModelId: GEMINI_CHEAP_MODEL, availableModels: [{ modelId: GEMINI_CHEAP_MODEL }] };
          push({ id: m.id, result: { sessionId: "S", models } });
        }
        if (m.method === "session/prompt") {
          prompts.push(m.params.prompt[0].text);
          const reply = replies[Math.min(prompts.length - 1, replies.length - 1)];
          setTimeout(() => reply(push, m), 5);
        }
      }
    });
    return child;
  };
  return { impl, prompts };
}
const usageUpd = (push, used) => push({ method: "session/update", params: { update: { sessionUpdate: "usage_update", used, size: 1048576 } } });

/** The backend side, reduced: turn events from the log (reduceTurn), the meter from the last usage, fetchAgent = the runner now. */
function harness(replies, opts = {}) {
  const agy = fakeAgy(replies);
  const adapter = createAcpAdapter({ spawnImpl: agy.impl, provider: "antigravity-cli", mcp: false, resolved: { file: "/bin/agy", args: [] } });
  const runner = new Runner({ dir: tmp(), adapters: { "antigravity-cli": { start: (o) => adapter.start(o) } } });
  const listeners = new Set();
  const turn = new Map();
  const meter = new Map();
  const emit = (ev) => { for (const l of listeners) l(ev); };
  runner.subscribe((id, e) => {
    if (e.type === "usage" && Number.isFinite(e.contextTokens)) meter.set(id, e.contextTokens);
    if (e.type === "compacted") emit({ kind: "timeline", agentId: id, type: "compacted" });
    const t = turn.get(id) ?? turn.set(id, { status: "idle" }).get(id);
    const ev = reduceTurn(t, e);
    if (ev) emit({ ...ev, agentId: id });
  });
  const labels = [];
  const agentNow = (id) => ({ id, provider: "antigravity-cli", status: turn.get(id)?.status ?? "idle", usedTokens: meter.get(id) ?? 0, labels: {} });
  // Wait for the turn boundary before sending /compact. The usage update can
  // arrive while the first turn is still running.
  const firstTurn = new Promise(resolve => {
    const listener = (event) => {
      if (event.kind !== "turn_ended") return;
      listeners.delete(listener);
      resolve(event.outcome);
    };
    listeners.add(listener);
  });
  const shim = {
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    async sendAgentPrompt(id, text) { const r = runner.send(id, text); return { ok: true, queued: r?.queued === true }; },
    async updateAgent(_id, p) { labels.push(p.labels); },
    async fetchAgent(id) { return { agent: agentNow(id) }; },
  };
  const lines = [];
  const c = createCompactor({ runner: shim, timeoutMs: 400, settleMs: 60, idlePollMs: 10, readEvents: (id) => runner.timeline(id), log: (e) => lines.push(e.text), ...opts });
  return { runner, agy, c, lines, labels, agentNow, firstTurn };
}

test("K2b e2e: agy lead at 150k -> bare /compact, synthesized boundary, ok with after = the summary, spend off the log", { timeout: 5_000 }, async (t) => {
  const h = harness([
    (push, m) => { usageUpd(push, 150_000); push({ id: m.id, result: { stopReason: "end_turn" } }); },
    (push, m) => { usageUpd(push, 152_000); push({ id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 3_000, cachedReadTokens: 147_000, outputTokens: 4_000 } } }); },
  ]);
  t.after(() => h.runner.shutdown());
  const id = h.runner.create({ provider: "antigravity-cli", model: GEMINI_CHEAP_MODEL, cwd: ".", prompt: "hello" });
  const firstTurn = await h.firstTurn;
  assert.equal(firstTurn.kind, "completed", firstTurn.error?.message);
  assert.equal(h.agentNow(id).usedTokens, 150_000);
  const res = await h.c.run(h.agentNow(id), { focus: "keep the plan", cap: 150_000, kind: "lead", armed: true, labels: { "vs.compact-count": "1" } });
  assert.equal(res.outcome, "ok", h.lines.join("\n"));
  assert.deepEqual([res.before, res.after, res.attempts, res.tokens], [150_000, 4_000, 1, 154_000]);
  assert.ok(res.costUsd > 0);
  assert.deepEqual(h.agy.prompts.slice(1), ["/compact"]);
  assert.equal(h.labels.length, 1);
  assert.match(h.lines[0], /^compact-step lead agent=\S+ outcome=ok before=150000 after=4000 cap=150000 ms=\d+ costUsd=[\d.]+ tokens=154000 attempts=1$/);
});

test("K2b e2e: an agy /compact that never ends in end_turn -> no boundary, failed after its one send (the caller's handoff runs, no hang, no re-send)", { timeout: 5_000 }, async (t) => {
  const h = harness([
    (push, m) => { usageUpd(push, 150_000); push({ id: m.id, result: { stopReason: "end_turn" } }); },
    (push, m) => push({ id: m.id, result: { stopReason: "max_tokens" } }),
  ]);
  t.after(() => h.runner.shutdown());
  const id = h.runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "hello" });
  const firstTurn = await h.firstTurn;
  assert.equal(firstTurn.kind, "completed", firstTurn.error?.message);
  assert.equal(h.agentNow(id).usedTokens, 150_000);
  const t0 = Date.now();
  const res = await h.c.run(h.agentNow(id), { cap: 150_000, armed: true, labels: {} });
  assert.equal(res.outcome, "failed");
  assert.equal(res.reason, "no-boundary");
  assert.equal(res.attempts, 1);
  assert.deepEqual(h.agy.prompts.slice(1), ["/compact"]);
  assert.ok(Date.now() - t0 < 2_000);
});

// idea-2912 (rn-e294498aae33, 12-19): agy's quota notice ends the bare /compact turn in end_turn with no usage and no summarizing
// call; the adapter still synthesizes an `unmeasured` boundary. That is no compaction: failed reason=unmeasured, and the armed
// attempt's vs.compact-count / vs.compacted-at go back to what they read (vs.compact-stage stays: the crossing's loop guard).
test("idea-2912 e2e: an agy /compact ended by a quota notice (unmeasured boundary, meter unchanged) -> failed unmeasured, not counted", { timeout: 5_000 }, async (t) => {
  const h = harness([
    (push, m) => { usageUpd(push, 185_610); push({ id: m.id, result: { stopReason: "end_turn" } }); },
    (push, m) => {
      push({ method: "session/update", params: { sessionId: "S", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 10h39m9s.\n" } } } });
      push({ id: m.id, result: { stopReason: "end_turn" } });
    },
  ]);
  t.after(() => h.runner.shutdown());
  const id = h.runner.create({ provider: "antigravity-cli", model: GEMINI_CHEAP_MODEL, cwd: ".", prompt: "hello" });
  const firstTurn = await h.firstTurn;
  assert.equal(firstTurn.kind, "completed", firstTurn.error?.message);
  const res = await h.c.run(h.agentNow(id), { cap: 150_000, kind: "lead", armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
  assert.ok(h.runner.timeline(id).some((e) => e.type === "compacted" && e.unmeasured === true), "the adapter synthesized an unmeasured boundary");
  assert.equal(res.outcome, "failed", h.lines.join("\n"));
  assert.equal(res.reason, "unmeasured");
  assert.equal(res.uncounted, true);
  assert.deepEqual([res.before, res.after], [185_610, 185_610]);
  assert.equal(h.labels.length, 2, "the attempt's label write, then its rollback");
  assert.deepEqual(h.labels[1], { "vs.compacted-at": "", "vs.compact-count": "" });
  assert.match(h.lines[0], /outcome=failed before=185610 after=185610 .*reason=unmeasured attempts=1 -> falling through to handoff$/);
});
