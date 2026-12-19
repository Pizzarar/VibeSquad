import assert from "node:assert/strict";
import test from "node:test";
import { runStudioScenario } from "./setup/studio-scheduler-routing.mjs";

test("routing: four routing checks and the forced revert-all drill are GREEN, real registry untouched", async () => {
  const result = await runStudioScenario("routing");
  assert.equal(result.gate, "GREEN", result.table);
  assert.deepEqual(result.checks.map(c => [c.id, c.ok]), [["1", true], ["2", true], ["3", true], ["4", true], ["5", true], ["R", true]]);
  assert.match(result.table, /ROUTING GATE: GREEN$/);
  assert.equal(result.realRegistryWrites, 0);
  console.log(result.table);
});
