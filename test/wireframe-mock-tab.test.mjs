import assert from "node:assert/strict";
import test from "node:test";
import {
  WIREFRAME_MOCK_TAB_PREFIX,
  migrateWireframeTabId,
  parseWireframeMockTabId,
  wireframeMockTabId,
} from "../src/stations/wireframeMockTab.ts";

test("wireframeMockTabId builds wireframe:mock:<id>", () => {
  assert.equal(WIREFRAME_MOCK_TAB_PREFIX, "wireframe:mock:");
  assert.equal(wireframeMockTabId("mock_abc123_0f1e2d"), "wireframe:mock:mock_abc123_0f1e2d");
  assert.equal(wireframeMockTabId("mock_x"), "wireframe:mock:mock_x");
  assert.throws(() => wireframeMockTabId(""), /Invalid mock artifact id/);
  assert.throws(() => wireframeMockTabId("../x"), /Invalid mock artifact id/);
  assert.throws(() => wireframeMockTabId("a:b"), /Invalid mock artifact id/);
  assert.throws(() => wireframeMockTabId("a/b"), /Invalid mock artifact id/);
  assert.throws(() => wireframeMockTabId("has space"), /Invalid mock artifact id/);
});

test("parseWireframeMockTabId round-trips valid ids and rejects invalid ones", () => {
  const id = "mock_abc123_0f1e2d";
  assert.equal(parseWireframeMockTabId(wireframeMockTabId(id)), id);
  assert.equal(parseWireframeMockTabId("wireframe:mock:mock_x"), "mock_x");
  assert.equal(parseWireframeMockTabId("wireframe:mock:"), null);
  assert.equal(parseWireframeMockTabId("wireframe:other:mock_x"), null);
  assert.equal(parseWireframeMockTabId("wireframe:mock:../x"), null);
  assert.equal(parseWireframeMockTabId("wireframe:mock:a:b"), null);
  assert.equal(parseWireframeMockTabId("mock_x"), null);
  assert.equal(parseWireframeMockTabId(/** @type {any} */ (null)), null);
});

test("migrateWireframeTabId migrates wireframe:mock:<id> to wireframe:<screenId> and preserves screen tabs", () => {
  assert.deepEqual(migrateWireframeTabId("wireframe:mock:mock_x"), {
    tabId: "wireframe:settings",
    screenId: "settings",
    artifactId: "mock_x",
  });
  assert.deepEqual(
    migrateWireframeTabId("wireframe:mock:mock_x", (id) => (id === "mock_x" ? "decide" : undefined)),
    { tabId: "wireframe:decide", screenId: "decide", artifactId: "mock_x" },
  );
  assert.deepEqual(migrateWireframeTabId("wireframe:cockpit"), {
    tabId: "wireframe:cockpit",
    screenId: "cockpit",
  });
  assert.equal(migrateWireframeTabId("wireframe:mock:../x"), null);
  assert.equal(migrateWireframeTabId("wireframe:"), null);
  assert.equal(migrateWireframeTabId("station:blueprint"), null);
});
