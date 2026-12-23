import assert from "node:assert/strict";
import test from "node:test";
import { resolveWireframeRoute, wireframeBodyRoute } from "../src/stations/wireframeRoute.ts";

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

test("resolveWireframeRoute: mock-only, boxes-only, and both", () => {
  // Only boxes (no mock) -> boxes default
  assert.deepEqual(resolveWireframeRoute({ screenId: "cockpit" }), {
    screenId: "cockpit",
    defaultView: "boxes",
  });
  // Only mock (legacy wireframe:mock:<id> tab with no known screen) -> mock default, NO screen attached
  assert.deepEqual(resolveWireframeRoute({ artifactId: "mock_abc" }), {
    artifactId: "mock_abc",
    defaultView: "mock",
  });
  // Linked screen from legacy artifactId -> opens on the right screen with mock default
  assert.deepEqual(
    resolveWireframeRoute({
      artifactId: "mock_abc",
      linkedScreenForArtifact: (id) => (id === "mock_abc" ? "decide" : undefined),
    }),
    { screenId: "decide", artifactId: "mock_abc", defaultView: "mock" },
  );
  // Both (screen with linked mock) -> mock default, keyed by same screenId
  assert.deepEqual(
    resolveWireframeRoute({
      screenId: "cockpit",
      linkedArtifactForScreen: (s) => (s === "cockpit" ? "mock_1" : undefined),
    }),
    { screenId: "cockpit", artifactId: "mock_1", defaultView: "mock" },
  );
  // Hostile artifactId ignored -> falls back to boxes
  assert.deepEqual(resolveWireframeRoute({ screenId: "cockpit", artifactId: "../etc" }), {
    screenId: "cockpit",
    defaultView: "boxes",
  });
});
