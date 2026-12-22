// idea-3140 Q1: pure quiet-fold rule keyed on work state.
import assert from "node:assert/strict";
import test from "node:test";
import { foldQuiet, routesToOwner } from "../src/quietFold.ts";

const ids = (a) => a.map((x) => x.id);

test("errored without a one-tap action folds", () => {
  const r = foldQuiet([{ id: "a", state: "errored" }]);
  assert.deepEqual(ids(r.shown), []);
  assert.deepEqual(ids(r.quiet), ["a"]);
  assert.equal(r.quietCount, 1);
});

test("errored with Retry shows", () => {
  const r = foldQuiet([{ id: "a", state: "errored", hasOneTapAction: true }]);
  assert.deepEqual(ids(r.shown), ["a"]);
  assert.equal(r.quietCount, 0);
});

test("running and needs-owner show; idle and done fold", () => {
  const r = foldQuiet([
    { id: "r", state: "running" },
    { id: "n", state: "needs-owner" },
    { id: "i", state: "idle" },
    { id: "d", state: "done" },
  ]);
  assert.deepEqual(ids(r.shown), ["n", "r"]);
  assert.deepEqual(ids(r.quiet), ["i", "d"]);
  assert.equal(r.quietCount, 2);
});

test("unknown is shown (owner cannot tell it is fine)", () => {
  const r = foldQuiet([{ id: "u", state: "unknown" }]);
  assert.deepEqual(ids(r.shown), ["u"]);
});

test("hidden items are never listed or counted", () => {
  const r = foldQuiet([
    { id: "h1", state: "idle", hidden: true },
    { id: "h2", state: "running", hidden: true },
    { id: "h3", state: "errored", hasOneTapAction: true, hidden: true },
    { id: "k", state: "done" },
  ]);
  assert.deepEqual(ids(r.shown), []);
  assert.deepEqual(ids(r.quiet), ["k"]);
  assert.equal(r.quietCount, 1);
});

test("order: needs-owner, errored-with-action, running; input order kept within a group", () => {
  const r = foldQuiet([
    { id: "r1", state: "running" },
    { id: "e1", state: "errored", hasOneTapAction: true },
    { id: "n1", state: "needs-owner" },
    { id: "r2", state: "running" },
    { id: "n2", state: "needs-owner" },
    { id: "e2", state: "errored", hasOneTapAction: true },
  ]);
  assert.deepEqual(ids(r.shown), ["n1", "n2", "e1", "e2", "r1", "r2"]);
});

test("empty input", () => {
  assert.deepEqual(foldQuiet([]), { shown: [], quiet: [], quietCount: 0 });
});

test("routesToOwner: live lead keeps worker errors off the owner; no lead or escalation routes", () => {
  assert.equal(routesToOwner({ hasLiveLead: true }), false);
  assert.equal(routesToOwner({ hasLiveLead: true, escalated: false }), false);
  assert.equal(routesToOwner({ hasLiveLead: false }), true);
  assert.equal(routesToOwner({}), true);
  assert.equal(routesToOwner({ hasLiveLead: true, escalated: true }), true);
});
