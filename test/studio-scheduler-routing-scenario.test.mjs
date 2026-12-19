import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { runStudioScenario } from "../scripts/studio-scheduler-scenarios.mjs";

test("routing: four routing checks and the forced revert-all drill are GREEN, real registry untouched", async () => {
  const result = await runStudioScenario("routing");
  assert.equal(result.gate, "GREEN", result.table);
  assert.deepEqual(result.checks.map(c => [c.id, c.ok]), [["1", true], ["2", true], ["3", true], ["4", true], ["5", true], ["R", true]]);
  assert.match(result.table, /ROUTING GATE: GREEN$/);
  assert.equal(result.realRegistryWrites, 0);
  console.log(result.table);
});

// Every check must be able to fail: feeding a check's negative control a good input turns the gate RED.
for (const id of ["1", "2", "3", "3b", "4", "5"]) {
  test(`routing: sabotaged negative control for check ${id} turns the gate RED`, async () => {
    await assert.rejects(runStudioScenario("routing", { sabotage: id }), error => {
      assert.equal(error.routingRows?.find(r => r.id === id[0])?.ok, false, `check ${id} stayed green: ${error.message}`);
      assert.match(error.message, /ROUTING GATE: RED$/);
      for (const other of error.routingRows.filter(r => r.id !== id[0])) assert.equal(other.ok, true, `${other.id} collateral: ${other.why}`);
      return true;
    });
  });
}
