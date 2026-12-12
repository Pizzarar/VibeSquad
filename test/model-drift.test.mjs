// @mod registry R3: drift check, injected fakes only (no live CLI).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diffRegistry, isDriftOff, runDriftCheck, clearDriftOff, needsYouFor } from "../server/model-drift.mjs";
import { validateModelRegistry } from "../server/provider-registry.mjs";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const row = (o) => ({ provider: "opencode", id: "a/x", family: "deepseek", pool: "opencode", priceRef: "plan", status: "active", retireDate: null, bestRoles: [], source: "t", ...o });
const tmp = () => path.join(fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "drift-")), "model-drift.json");
const lists = (ids, loaded = true) => ({ opencode: { loaded, ids } });
async function run(rows, l, file, extra = {}) {
  const logged = [];
  const r = await runDriftCheck({ rows, probe: async () => l, log: (e) => logged.push(e), now: NOW, file, ...extra });
  return { logged, r };
}

test("a removed live id raises exactly one needs-you; the second run none", async () => {
  const file = tmp();
  const rows = [row({ id: "a/x" }), row({ id: "a/y" })];
  const a = await run(rows, lists(["a/x"]), file);
  assert.equal(a.logged.length, 1);
  assert.match(a.logged[0].text, /a\/y/);
  assert.equal(a.logged[0].do, "mark off");
  assert.ok(a.logged[0].alt.every((x) => x.length <= 240));
  const b = await run(rows, lists(["a/x"]), file);
  assert.equal(b.logged.length, 0);
});

test("a failed list raises nothing (unknown, never gone)", async () => {
  const rows = [row({ id: "a/x" })];
  const a = await run(rows, lists([], false), tmp());
  assert.equal(a.logged.length, 0);
  const t = await runDriftCheck({ rows, probe: async () => { throw new Error("boom"); }, log: () => assert.fail(), now: NOW, file: tmp() });
  assert.equal(t.raised.length, 0);
});

test("a live id without a row is new (add as trial row)", async () => {
  const a = await run([row({ id: "a/x" })], lists(["a/x", "a/z"]), tmp());
  assert.equal(a.logged.length, 1);
  assert.equal(a.logged[0].do, "add as trial row");
});

test("retiring: 14 days triggers, 15 does not; lean names replacedBy", async () => {
  const day = (n) => new Date(NOW + n * 86400_000).toISOString().slice(0, 10);
  const in14 = diffRegistry({ rows: [row({ id: "a/x", retireDate: day(14), replacedBy: "GEMINI_TOP_MODEL" })], lists: lists(["a/x"]), now: NOW });
  assert.deepEqual(in14.map((c) => c.kind), ["retiring"]);
  assert.match(needsYouFor(in14[0]).do, /swap to GEMINI_TOP_MODEL/);
  assert.equal(diffRegistry({ rows: [row({ id: "a/x", retireDate: day(15) })], lists: lists(["a/x"]), now: NOW }).length, 0);
});

test("a gone active row reads as off until cleared; a gone trial row does not", async () => {
  const file = tmp();
  await run([row({ id: "a/x" }), row({ id: "a/t", status: "trial" })], lists([]), file);
  assert.equal(isDriftOff("a/x", { file }), true);
  assert.equal(isDriftOff("A/X", { file }), true);
  assert.equal(isDriftOff("a/t", { file }), false);
  clearDriftOff("a/x", { file });
  assert.equal(isDriftOff("a/x", { file }), false);
});

test("watch rows: never gone; on a live list they are new-on-sub; validator rules", async () => {
  const w = row({ id: "xai/grok-5", status: "watch", family: "grok", pool: undefined, priceRef: undefined });
  const a = await run([w], lists([]), tmp());
  assert.equal(a.logged.length, 0);
  const b = await run([w], lists(["xai/grok-5"]), tmp());
  assert.equal(b.logged.length, 1);
  assert.match(b.logged[0].text, /watch row/);
  assert.equal(b.logged[0].do, "add as trial row");
  assert.deepEqual(validateModelRegistry({ rows: [w] }), []);
  assert.match(validateModelRegistry({ rows: [{ ...w, family: "" }] }).join(), /watch row needs a family/);
  assert.match(validateModelRegistry({ rows: [{ ...w, source: "" }] }).join(), /source note missing/);
  assert.match(validateModelRegistry({ rows: [{ ...w, bestRoles: [{ role: "*", stakes: "top", thinking: null }] }] }).join(), /watch row has a ladder slot/);
});
