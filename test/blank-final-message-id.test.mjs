// Solid806 M1: a blank final assistant message (a NEW Claude message id) must not be glued onto earlier mid-turn text
// by the runner-backend join, or the digest reads "PASS: mid-turn claim" as the final. Drives the real Claude adapter
// output through toTimeline, then both the inline hook and the recovery sweep over that projection.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-blankfinal-")); tmpDirs.push(d); return d; };
const VS_HOME = tmp();
const CWD = path.join(tmp(), "VibeSquad");
mkdirSync(CWD, { recursive: true });
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = tmp();
writeFileSync(path.join(VS_HOME, "teams.json"), JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", hub: true, paths: ["VibeSquad"] }, { id: "bug-chaser", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));

const { createClaudeAdapter } = await import("../runner/adapters/claude.mjs");
const { toTimeline } = await import("../server/backend/runner-backend.mjs");
const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");

const LOG = path.join(VS_HOME, "teams", "vibesquad", "log.jsonl");
const doneFor = (id) => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []).filter((e) => e.type === "done" && (e.agent === id || (e.refs ?? []).includes(id)));
const clearLog = () => rmSync(LOG, { force: true });

// Run real Claude stream-json lines through the adapter and collect the runner events it emits.
const T0 = Date.now() - 30_000; // after the agent createdAt floor
async function adapterEvents(lines) {
  let child;
  const spawnImpl = () => { child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {}; return child; };
  const events = [];
  let seq = 0;
  events.push({ seq: ++seq, ts: T0, type: "input", text: "build thing", senderId: "lead-1" }); // the runner logs the prompt itself; a lead-sent turn is digestible
  const root = tmp();
  const h = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false, promptsDir: path.join(root, "prompts") })
    .start({ id: "rn-bf", cwd: os.tmpdir(), env: {}, emit: (type, data) => events.push({ seq: ++seq, ts: T0 + seq, type, ...data }), onExit() {} });
  h.send("build thing");
  for (const l of lines) child.stdout.write(JSON.stringify(l) + "\n");
  await new Promise((r) => setTimeout(r, 40));
  return events;
}
const text = (id, t) => ({ type: "assistant", message: { id, content: [{ type: "text", text: t }] } });
const RESULT = { type: "result", subtype: "success", stop_reason: "end_turn" };

function backendFor(id, entries) {
  const agent = { id, title: "Solid806 · implement", status: "idle", cwd: CWD, provider: "claude", archivedAt: null, createdAt: new Date(T0 - 60_000).toISOString(), lastProgressAt: new Date(T0 - 60_000).toISOString(), labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", job: "implement", profile: "Implement" } };
  // The recovery sweep only logs a [done] when a live lane lead exists to receive it.
  const lead = { id: "lead-1", title: "Bug Lead", status: "idle", cwd: CWD, provider: "claude", model: "claude-opus-4-6", archivedAt: null, createdAt: new Date(T0 - 60_000).toISOString(), labels: { team: "vibesquad", lane: "bug-chaser", role: "lead", profile: "Lead" } };
  return {
    async getAgent(aid) { return aid === lead.id ? { ...lead } : { ...agent, labels: { ...agent.labels } }; },
    async listAgents() { return [{ ...lead }, { ...agent, labels: { ...agent.labels } }]; },
    async fetchAgentTimeline(_id, opts = {}) { return { entries: Number(opts.limit) > 0 ? entries.slice(-Number(opts.limit)) : entries.slice() }; },
    async sendAgentPrompt() { return { queued: false }; },
    async setAgentLabels() {}, async archiveAgent() {}, async updateAgent() {}, async cancelAgent() {}, async deleteHeartbeat() {},
    async createAgent() { throw new Error("should not create agents"); },
    subscribeEvents() { return () => {}; },
  };
}

// Inline hook and recovery sweep each get their own agent id + host (the sweep skips a worker already digested inline).
async function digestBoth(id, entries) {
  const run = async (suffix, drive) => {
    clearLog();
    const wid = `${id}-${suffix}`;
    const f = backendFor(wid, entries);
    const host = await createRunnerHookHost(f, { startWatcher: false, pollMs: 20, log: () => {} });
    try { await drive(host, f, wid); return doneFor(wid).map((e) => e.text); } finally { host.dispose(); }
  };
  const inline = await run("inline", async (host, f, wid) => host.emit("agent.turn_ended", { agent: await f.getAgent(wid), turnId: "t1", outcome: { kind: "completed" } }));
  const sweep = await run("sweep", (host) => host.dispose.sweepDoneWorkers(Date.now()));
  return { inline, sweep };
}

test("adapter keeps the Claude message id on output events", async () => {
  const ev = (await adapterEvents([text("msg_1", "hello")])).filter((e) => e.type === "output");
  assert.deepEqual(ev.map((e) => [e.text, e.messageId]), [["hello", "msg_1"]]);
});

test("Solid806 M1: mid-turn PASS then a whitespace-only NEW message never digests as PASS (inline hook and recovery sweep)", async () => {
  const events = await adapterEvents([text("msg_a", "PASS: mid-turn claim that is not the final"), text("msg_b", " \n\t "), RESULT]);
  const rows = toTimeline(events).filter((r) => r.item.type === "assistant_message");
  assert.equal(rows.length, 2, "different message ids stay separate rows");
  assert.equal(rows[0].item.text, "PASS: mid-turn claim that is not the final");
  const { inline, sweep } = await digestBoth("rn-bf-blank", toTimeline(events));
  assert.deepEqual(inline, [], "inline hook fails closed");
  assert.deepEqual(sweep, [], "recovery sweep fails closed");
});

test("Solid808 M1: mid-turn PASS then an EMPTY-string NEW message never digests as PASS (adapter -> toTimeline -> inline hook and sweep)", async () => {
  const events = await adapterEvents([text("msg_a", "PASS: mid-turn claim that is not the final"), text("msg_b", ""), RESULT]);
  const outs = events.filter((e) => e.type === "output");
  assert.deepEqual(outs.map((e) => e.messageId), ["msg_a", "msg_b"], "adapter keeps the empty final's message id");
  const { inline, sweep } = await digestBoth("rn-bf-empty", toTimeline(events));
  assert.deepEqual(inline, [], "inline hook fails closed");
  assert.deepEqual(sweep, [], "recovery sweep fails closed");
});

test("Solid806 M1 null path: chunks of the SAME message id still join, and a real new final still digests", async () => {
  const same = toTimeline(await adapterEvents([text("msg_a", "PASS: part one, "), text("msg_a", "part two"), RESULT])).filter((r) => r.item.type === "assistant_message");
  assert.equal(same.length, 1);
  assert.equal(same[0].item.text, "PASS: part one, part two");
  const real = await digestBoth("rn-bf-real", toTimeline(await adapterEvents([text("msg_a", "working..."), text("msg_b", "PASS: the real final"), RESULT])));
  assert.deepEqual(real.inline, ["PASS: the real final"]);
  assert.deepEqual(real.sweep, ["PASS: the real final"]);
});
