import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireBrowserSlot, browserSlotCount, DEFAULT_BROWSER_SLOTS } from "../scripts/ui-overlap/browser-slots.mjs";

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), "vs-slots-"));

test("browserSlotCount: default, override, junk falls back", () => {
  assert.equal(browserSlotCount({}), DEFAULT_BROWSER_SLOTS);
  assert.equal(browserSlotCount({ VS_BROWSER_SLOTS: "2" }), 2);
  assert.equal(browserSlotCount({ VS_BROWSER_SLOTS: "0" }), DEFAULT_BROWSER_SLOTS);
  assert.equal(browserSlotCount({ VS_BROWSER_SLOTS: "x" }), DEFAULT_BROWSER_SLOTS);
});

test("the cap holds: a third acquirer waits until a slot is released", async () => {
  const env = { VS_BROWSER_SLOTS_DIR: mk(), VS_BROWSER_SLOTS: "2" };
  const a = await acquireBrowserSlot({ env });
  const b = await acquireBrowserSlot({ env });
  assert.notEqual(a.slot, b.slot);
  let got = null;
  const p = acquireBrowserSlot({ env, pollMs: 20 }).then((s) => { got = s; });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(got, null, "still queued while both slots are held");
  a.release();
  a.release(); // idempotent
  await p;
  assert.equal(got.slot, a.slot);
  got.release(); b.release();
});

test("a slot held by a dead pid is reaped", async () => {
  const dir = mk();
  fs.writeFileSync(path.join(dir, "slot-0.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now() }));
  const s = await acquireBrowserSlot({ env: { VS_BROWSER_SLOTS_DIR: dir, VS_BROWSER_SLOTS: "1" } });
  assert.equal(s.slot, 0);
  s.release();
});

test("wait budget exhausted: proceeds without a slot instead of deadlocking", async () => {
  const env = { VS_BROWSER_SLOTS_DIR: mk(), VS_BROWSER_SLOTS: "1" };
  const a = await acquireBrowserSlot({ env });
  const b = await acquireBrowserSlot({ env, waitMs: 100, pollMs: 20 });
  assert.equal(b.slot, -1);
  a.release();
});
