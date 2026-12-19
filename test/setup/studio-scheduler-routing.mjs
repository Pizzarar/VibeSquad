import "./hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { runStudioScenario } from "../../scripts/studio-scheduler-scenarios.mjs";

export { runStudioScenario };

// Every check must be able to fail: feeding a check's negative control a good input turns the gate RED.
export function testRoutingSabotage(id) {
  test(`routing: sabotaged negative control for check ${id} turns the gate RED`, async () => {
    await assert.rejects(runStudioScenario("routing", { sabotage: id }), error => {
      assert.equal(error.routingRows?.find(r => r.id === id[0])?.ok, false, `check ${id} stayed green: ${error.message}`);
      assert.match(error.message, /ROUTING GATE: RED$/);
      for (const other of error.routingRows.filter(r => r.id !== id[0])) assert.equal(other.ok, true, `${other.id} collateral: ${other.why}`);
      return true;
    });
  });
}
