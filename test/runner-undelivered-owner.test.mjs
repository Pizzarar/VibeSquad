import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
  const lead = () => runner.create({ provider: "claude", cwd: dir, meta: { labels: { role: "lead", team: "sample", lane: "sample" } } });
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
  runner.send(id, "stale tab", { owner: true });
  runner.clearRestartGate();
  assert.deepEqual(undelivered(runner), [text, "stale tab"]);
  assert.deepEqual(runs.get(id).prompts, []);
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
