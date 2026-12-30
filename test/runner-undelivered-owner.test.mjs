import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Runner } from "../runner/runner.mjs";

function fixture(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vs-undelivered-"));
  const runs = new Map();
  const runner = new Runner({
    dir,
    adapters: { claude: {
      canPark: true,
      start({ id, emit, onExit }) {
        const run = { emit, onExit, prompts: [] };
        runs.set(id, run);
        return {
          send(text, opts) { run.prompts.push({ text, receipt: opts?.ownerReceipt }); },
          cancel() {},
          kill() {},
        };
      },
    } },
    ...options,
  });
  t.after(() => { runner.shutdown(); rmSync(dir, { force: true, recursive: true }); });
  const lead = (labels = {}) => runner.create({ provider: "claude", cwd: dir, meta: { labels: { role: "lead", team: "sample", lane: "sample", ...labels } } });
  return { runner, runs, lead, dir };
}

const text = "Keep  the original text.";
const undelivered = (runner) => runner.undeliveredOwnerInputs().map((row) => row.text);

test("provider cap before acceptance leaves the owner's text undelivered", (t) => {
  const { runner, runs, lead } = fixture(t);
  const id = lead();
  runner.send(id, text, { owner: true });
  runs.get(id).onExit({ code: 1, error: "You've hit your limit · resets 8pm" });
  assert.deepEqual(undelivered(runner), [text]);
});

test("process exit keeps only unconfirmed inputs", (t) => {
  const { runner, runs, lead } = fixture(t);
  const id = lead();
  const run = runs.get(id);
  runner.send(id, "already accepted", { owner: true });
  run.prompts[0].receipt.settle(true);
  run.emit("status", { status: "idle" });
  runner.send(id, text, { owner: true });
  run.onExit({ code: 0 });
  assert.deepEqual(undelivered(runner), [text]);
});

test("retirement preserves queued and late owner inputs on the old lead", (t) => {
  const { runner, runs, lead } = fixture(t);
  const id = lead();
  runner.setRestartGate(60_000);
  runner.send(id, text, { owner: true });
  runner.updateMeta(id, { labels: { role: "former-lead" } });
  assert.equal(runner.send(id, "stale tab", { owner: true, pilotReceipt: "pilot-ticket" }).undelivered, true);
  runner.clearRestartGate();
  assert.deepEqual(undelivered(runner), [text, "stale tab"]);
  assert.deepEqual(runs.get(id).prompts, []);
  const stale = runner.store.read(id).find(row => row.type === "input" && row.text === "stale tab");
  assert.equal(stale.pilotReceipt, undefined);
});

test("restart recovers unconfirmed inputs at any age without replaying them", (t) => {
  const { runner, runs, lead, dir } = fixture(t);
  const id = lead();
  const run = runs.get(id);
  runner.send(id, "accepted before restart", { owner: true });
  run.prompts[0].receipt.settle(true);
  run.emit("status", { status: "idle" });
  runner.send(id, text, { owner: true });
  runner.shutdown({ keepResumable: true });
  const reboot = fixture(t, { dir, queueMaxAgeMs: 1 });
  reboot.runner.recoverQueued();
  assert.deepEqual(undelivered(reboot.runner), [text]);
  assert.equal(reboot.runs.size, 0);
  const [notice] = reboot.runner.undeliveredOwnerInputs();
  assert.equal(reboot.runner.dismissOwnerInput(id, notice.seq), true);
  assert.equal(reboot.runner.dismissOwnerInput(id, notice.seq), false);
  assert.deepEqual(undelivered(reboot.runner), []);
});

test("resend targets the current coordinator once and keeps the original on a rejected send", (t) => {
  const { runner, runs, lead } = fixture(t);
  const old = lead();
  runner.send(old, text, { owner: true });
  runner.updateMeta(old, { labels: { role: "former-lead" } });
  const current = lead();
  const foreign = runner.create({ provider: "claude", cwd: os.tmpdir(), meta: { labels: { role: "lead", team: "different" } } });
  const [{ seq }] = runner.undeliveredOwnerInputs();
  const opts = { owner: true, clientMsgId: "resend-1", resendOwnerInput: { agentId: old, seq } };
  assert.throws(() => runner.send(old, text, opts), { status: 409 });
  assert.throws(() => runner.send(foreign, text, opts), { status: 409 });
  assert.throws(() => runner.send(current, "different text", opts), { status: 409 });
  assert.deepEqual(undelivered(runner), [text]);
  runner.send(current, text, opts);
  runner.send(current, text, opts);
  assert.throws(() => runner.send(current, text, { ...opts, clientMsgId: "resend-2" }), { status: 409 });
  assert.deepEqual(runs.get(old).prompts.map(row => row.text), [text]);
  assert.deepEqual(runs.get(current).prompts.map(row => row.text), [text]);
  assert.deepEqual(undelivered(runner), []);
  runs.get(current).onExit({ code: 1 });
  assert.equal(runner.undeliveredOwnerInputs()[0].agentId, current);
});

for (const superseded of [false, true]) {
  test(superseded ? "a live coordinator takes precedence over a superseded lost lead" :
    "resend resumes the lost coordinator after restart", (t) => {
    const { runner, runs, lead, dir } = fixture(t);
    const id = lead({ ord: "2" });
    runs.get(id).emit("session", { sessionId: "saved-session" });
    runner.send(id, text, { owner: true });
    runner.shutdown({ keepResumable: true });

    const reboot = fixture(t, { dir });
    reboot.runner.recoverQueued();
    assert.equal(reboot.runner.status(id).status, "lost");
    assert.equal(reboot.runner.status(id).resumable, true);
    const [{ seq }] = reboot.runner.undeliveredOwnerInputs();
    const resend = { owner: true, resendOwnerInput: { agentId: id, seq } };
    let target = id;
    if (superseded) {
      target = reboot.lead({ ord: "1" });
      assert.throws(() => reboot.runner.send(id, text, resend), { code: "OWNER_RESEND_CONFLICT", status: 409 });
      assert.deepEqual(undelivered(reboot.runner), [text]);
      assert.equal(reboot.runs.has(id), false);
    }
    reboot.runner.send(target, text, resend);
    const [prompt] = reboot.runs.get(target).prompts;
    assert.equal(prompt.text, text);
    prompt.receipt.settle(true);
    assert.deepEqual(undelivered(reboot.runner), []);
  });
}

test("an unreadable agent log does not block owner notices or resend", (t) => {
  const { runner, runs, lead } = fixture(t);
  const source = lead({ role: "former-lead" });
  const target = lead();
  runner.send(source, text, { owner: true });
  const [{ seq }] = runner.undeliveredOwnerInputs();
  mkdirSync(runner.store.file("rn-bad"));
  runner.send(target, text, { owner: true, resendOwnerInput: { agentId: source, seq } });
  assert.deepEqual(runs.get(target).prompts.map(row => row.text), [text]);
  assert.deepEqual(undelivered(runner), []);
});

test("queue-after-turn records the message now and waits for its own turn", (t) => {
  const { runner, runs, lead } = fixture(t);
  const id = lead();
  const run = runs.get(id);
  runner.send(id, 'first', { owner: true });
  assert.equal(runner.send(id, text, { owner: true, queueAfterTurn: true }).queued, true);
  assert.deepEqual(run.prompts.map(row => row.text), ['first']);
  run.prompts[0].receipt.settle(true);
  run.emit('status', { status: 'idle' });
  assert.deepEqual(run.prompts.map(row => row.text), ['first', text]);
});

test("owner notices stay in their original lane and only the current coordinator can resend them", (t) => {
  const { runner, runs, lead } = fixture(t);
  const source = lead({ role: "former-lead" });
  const superseded = lead({ ord: "1" });
  const current = lead({ ord: "2" });
  const otherLane = lead({ lane: "other" });
  runner.send(source, text, { owner: true });
  runner.send(otherLane, "other lane text", { owner: true });
  runs.get(otherLane).onExit({ code: 1 });
  const [{ seq }] = runner.undeliveredOwnerInputs("sample", "sample");
  assert.deepEqual(runner.undeliveredOwnerInputs("sample", "sample").map(row => [row.agentId, row.lane]), [[source, "sample"]]);
  assert.deepEqual(runner.undeliveredOwnerInputs("sample", "other").map(row => row.agentId), [otherLane]);
  const resend = { owner: true, resendOwnerInput: { agentId: source, seq } };
  assert.throws(() => runner.send(otherLane, text, resend), { status: 409, code: "OWNER_RESEND_CONFLICT" });
  assert.throws(() => runner.send(superseded, text, resend), { status: 409, code: "OWNER_RESEND_CONFLICT" });
  assert.deepEqual(runs.get(superseded).prompts, []);
  runner.send(current, text, resend);
  assert.deepEqual(runs.get(current).prompts.map(row => row.text), [text]);
  assert.deepEqual(runner.undeliveredOwnerInputs("sample", "sample"), []);
});

test("all retired coordinator aliases preserve late owner messages", (t) => {
  const { runner, runs, lead } = fixture(t);
  for (const role of ["former-lead", "former-overlord", "old-lead", "retired", "old"]) {
    const id = lead({ role });
    assert.equal(runner.send(id, role, { owner: true }).undelivered, true, role);
    assert.deepEqual(runs.get(id).prompts, [], role);
  }
  assert.equal(undelivered(runner).length, 5);
});

test("a queued resend stays undelivered if its coordinator is replaced before dispatch", (t) => {
  const { runner, runs, lead } = fixture(t);
  const source = lead({ role: "former-lead" });
  const target = lead({ ord: "1" });
  runner.send(source, text, { owner: true });
  const [{ seq }] = runner.undeliveredOwnerInputs("sample", "sample");
  runner.setRestartGate(60_000);
  assert.equal(runner.send(target, text, { owner: true, resendOwnerInput: { agentId: source, seq } }).queued, true);
  const current = lead({ ord: "2" });
  runner.clearRestartGate();
  assert.deepEqual(runs.get(target).prompts, []);
  const [notice] = runner.undeliveredOwnerInputs("sample", "sample");
  assert.equal(notice.agentId, target);
  runner.send(current, text, { owner: true, resendOwnerInput: { agentId: target, seq: notice.seq } });
  assert.deepEqual(runs.get(current).prompts.map(row => row.text), [text]);
});

test("a pre-lane ledger entry follows its source lane at the time it was logged", (t) => {
  const { runner, lead } = fixture(t);
  const source = lead({ lane: "sample" });
  const row = runner.store.append(source, "input", { text, ownerInput: { text, team: "sample" } });
  runner.store.append(source, "owner-input-delivery", { input: row.seq, outcome: "undelivered" });
  runner.updateMeta(source, { labels: { lane: "other", role: "former-lead" } });
  assert.deepEqual(runner.undeliveredOwnerInputs("sample", "sample").map(notice => notice.seq), [row.seq]);
  assert.deepEqual(runner.undeliveredOwnerInputs("sample", "other"), []);
});

test("registered lane aliases resolve to the same owner notice scope", (t) => {
  writeFileSync(path.join(process.env.VIBESQUAD_HOME, "teams.json"), JSON.stringify({
    teams: [{ id: "sample", lanes: [{ id: "sample", aliases: ["former-name"] }, { id: "other" }] }],
  }));
  const { runner, lead } = fixture(t);
  const source = lead({ lane: "former-name", role: "former-lead" });
  const current = lead();
  runner.send(source, text, { owner: true });
  const [notice] = runner.undeliveredOwnerInputs("sample", "sample");
  assert.equal(notice.lane, "sample");
  assert.deepEqual(runner.undeliveredOwnerInputs("sample", "other"), []);
  runner.send(current, text, { owner: true, resendOwnerInput: { agentId: source, seq: notice.seq } });
  assert.deepEqual(runner.undeliveredOwnerInputs("sample", "sample"), []);
});

test("resend uses current coordinator metadata after the runner warms its folds", (t) => {
  const { runner, runs, lead } = fixture(t);
  const source = lead({ role: "former-lead" });
  const old = lead({ ord: "1" });
  const replacement = lead({ ord: "0" });
  runner.recoverQueued();
  runner.send(source, text, { owner: true });
  const [{ seq }] = runner.undeliveredOwnerInputs("sample", "sample");
  runner.updateMeta(replacement, { labels: { ord: "2" } });
  const resend = { owner: true, resendOwnerInput: { agentId: source, seq } };
  assert.throws(() => runner.send(old, text, resend), { status: 409, code: "OWNER_RESEND_CONFLICT" });
  runner.send(replacement, text, resend);
  assert.deepEqual(runs.get(replacement).prompts.map(row => row.text), [text]);
});
