import assert from "node:assert/strict";
import test from "node:test";
import { wireframeBodyRoute } from "../src/stations/wireframeRoute.ts";

test("artifactId present routes to mock", () => {
  assert.deepEqual(wireframeBodyRoute("mock_abc"), { kind: "mock", artifactId: "mock_abc" });
});
test("absent/empty/null routes to grid", () => {
  for (const v of [undefined, null, ""]) assert.deepEqual(wireframeBodyRoute(v), { kind: "grid" });
});
