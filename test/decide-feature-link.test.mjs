import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { decideFeatureKeys } from "../src/decideFeatureLink.ts";

const row = (key, extra = {}) => ({ key, ask: null, agentIds: [], workIds: [], promiseIds: [], ...extra });

test("a feature that only shares the lane is never linked", () => {
  const rows = [row("lane:proj-a/combat", { lane: "combat", laneId: "combat" }), row("work:w-1", { lane: "combat", workIds: ["w-1"] })];
  assert.deepEqual(decideFeatureKeys({ id: "ny-1", lane: "combat", squad: "proj-a" }, rows), []);
});

test("a recorded work or promise id wins and never falls back to the asker", () => {
  const rows = [row("f-asker", { agentIds: ["ag-1"] }), row("f-work", { workIds: ["w-1"] }), row("f-promise", { promiseIds: ["p-1"] })];
  assert.equal(decideFeatureKeys({ id: "ny-1", askerId: "ag-1", payload: { workId: "w-1" } }, rows)[0], "f-work");
  assert.equal(decideFeatureKeys({ id: "ny-1", askerId: "ag-1", payload: { promiseId: "P-1" } }, rows)[0], "f-promise");
  assert.deepEqual(decideFeatureKeys({ id: "ny-1", askerId: "ag-1", payload: { workId: "w-gone" } }, rows), ["work:w-gone"]);
});

test("ask id, then a single matching asker; an asker on two features links neither", () => {
  const one = [row("f-ask", { ask: { id: "ny-src" } }), row("f-a", { agentIds: ["ag-1"] })];
  assert.deepEqual(decideFeatureKeys({ id: "ny-1", sourceIds: ["ny-src"], askerId: "ag-1" }, one), ["f-ask"]);
  assert.deepEqual(decideFeatureKeys({ id: "ny-1", askerId: "ag-1" }, one), ["f-a"]);
  assert.deepEqual(decideFeatureKeys({ id: "ny-1", asker: { id: "ag-1" } }, one), ["f-a"]);
  assert.deepEqual(decideFeatureKeys({ id: "ny-1", askerId: "ag-1" }, [...one, row("f-b", { agentIds: ["ag-1"] })]), []);
});

test("missing, blank or non-text ids link nothing", () => {
  const rows = [row("f", { workIds: [""], agentIds: [""] })];
  assert.deepEqual(decideFeatureKeys({ id: "ny-1" }, rows), []);
  assert.deepEqual(decideFeatureKeys({ id: "ny-1", askerId: "", asker: null, payload: { workId: "  ", promiseId: 7 } }, rows), []);
});
