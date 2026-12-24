import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { FINISHED_FOLD_KEY, finishedFoldLabel, orderGanttRows, readFinishedOpen, writeFinishedOpen } from "../src/featureGanttOrder.ts";

const row = (key, category, over = {}) => ({ key, category, isReadyToTry: false, isIdle: false, awaitingOwnerOk: false, dependsOn: [], holdsUp: [], endedAt: null, estimate: { projectedEndMs: null }, ...over });
const order = rows => orderGanttRows(rows).map(r => r.key);

test("planned on top, then moving, waiting on the owner, ready to try, frozen, idle, then finished newest first", () => {
  assert.deepEqual(order([
    row("done-unknown", "finished"),
    row("done-old", "finished", { endedAt: 10 }),
    row("idle", "waiting", { isIdle: true }),
    row("frozen", "frozen"),
    row("ready", "waiting", { isReadyToTry: true }),
    row("ask", "waiting"),
    row("moving", "moving"),
    row("moving-holds", "moving", { holdsUp: ["next"] }),
    row("next", "planned", { dependsOn: ["moving-holds"] }),
    row("done-new", "finished", { endedAt: 20 }),
  ]), ["next", "moving-holds", "moving", "ask", "ready", "frozen", "idle", "done-new", "done-old", "done-unknown"]);
});

test("the soonest planned row sits lowest: owner OK, estimate, then recorded order; a row is never below planned work it waits for", () => {
  assert.deepEqual(order([
    row("first", "planned"),
    row("second", "planned"),
    row("needs-ok", "planned", { awaitingOwnerOk: true, estimate: { projectedEndMs: 1 } }),
    row("tonight", "planned", { estimate: { projectedEndMs: 5 } }),
    row("after-second", "planned", { dependsOn: ["second"], estimate: { projectedEndMs: 2 } }),
    row("moving", "moving"),
  ]), ["needs-ok", "after-second", "second", "first", "tonight", "moving"]);
});

test("a dependency loop still lists every row once; no rows stays empty", () => {
  assert.deepEqual(order([row("a", "planned", { dependsOn: ["b"] }), row("b", "planned", { dependsOn: ["a"] })]).sort(), ["a", "b"]);
  assert.deepEqual(order([]), []);
});

test("a row behind a dependency loop never comes before the loop", () => {
  const at = ms => ({ estimate: { projectedEndMs: ms } });
  const rows = [row("a", "planned", { dependsOn: ["b"], ...at(20) }), row("b", "planned", { dependsOn: ["a"], ...at(30) }), row("d", "planned", { dependsOn: ["a"], ...at(10) })];
  assert.deepEqual(order(rows), ["b", "d", "a"], "read from the bottom: a is next, then d which waits on it");
});

test("fold label counts, and only calls live work live", () => {
  const live = { liveWord: "Live since" }, done = { liveWord: "Finished" };
  assert.equal(finishedFoldLabel(Array(12).fill(live)), "Live · 12");
  assert.equal(finishedFoldLabel([done, {}]), "Finished · 2");
  assert.equal(finishedFoldLabel([live, done]), "Live and finished · 2");
});

test("the fold is closed by default, remembered, and survives blocked storage", () => {
  const m = new Map();
  const store = () => ({ getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) });
  assert.equal(readFinishedOpen(store), false);
  writeFinishedOpen(store, true);
  assert.equal(m.get(FINISHED_FOLD_KEY), "1");
  assert.equal(readFinishedOpen(store), true);
  const blocked = () => { throw new Error("blocked"); };
  assert.equal(readFinishedOpen(blocked), false);
  assert.doesNotThrow(() => writeFinishedOpen(blocked, true));
});
