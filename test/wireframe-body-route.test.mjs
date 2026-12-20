import assert from "node:assert/strict";
import test from "node:test";
import { wireframeBodyRoute } from "../src/stations/wireframeRoute.ts";

test("artifactId present routes to mock", () => {
  assert.deepEqual(wireframeBodyRoute("mock_abc"), { kind: "mock", artifactId: "mock_abc" });
});
test("absent/empty/null routes to grid", () => {
  for (const v of [undefined, null, ""]) assert.deepEqual(wireframeBodyRoute(v), { kind: "grid" });
});
test("hostile/invalid ids fall back to grid", () => {
  const bad = ["../etc", "..", "a/b?x=1", "a/b", "   ", " mock_a", "a b", "-lead", "a".repeat(65), 5, {}, [], true];
  for (const v of bad) assert.deepEqual(wireframeBodyRoute(v), { kind: "grid" }, String(v));
});
test("boundary: 64-char id and mixed-case id route to mock", () => {
  const id = "a".repeat(64);
  assert.deepEqual(wireframeBodyRoute(id), { kind: "mock", artifactId: id });
  assert.deepEqual(wireframeBodyRoute("Mock_A-1"), { kind: "mock", artifactId: "Mock_A-1" });
});
