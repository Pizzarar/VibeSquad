import assert from "node:assert/strict";
import test from "node:test";
import { looksLikeHtml, mockProjectFromSearch } from "../src/mockStationLogic.ts";
import { addMockVersion, createMock, getMock, listMockVersions, pinMock } from "../src/mockApi.ts";

test("looksLikeHtml", () => {
  assert.equal(looksLikeHtml("<!doctype html><p>x"), true);
  assert.equal(looksLikeHtml("  <div>hi</div>"), true);
  assert.equal(looksLikeHtml("Make a login screen"), false);
  assert.equal(looksLikeHtml("<"), false);
  assert.equal(looksLikeHtml(""), false);
});
test("mockProjectFromSearch", () => {
  assert.equal(mockProjectFromSearch("?mock=game"), "game");
  assert.equal(mockProjectFromSearch("?mock"), "vibesquad");
  assert.equal(mockProjectFromSearch("?mock=../x"), "vibesquad");
});
test("api client: urls, bodies, error mapping", async () => {
  const calls = [];
  const f = async (url, init) => { calls.push([url, init]); return { ok: true, status: 200, json: async () => ({ ok: true, versions: [{ version: 1 }], artifactId: "a", version: 1, file: "/p" }) }; };
  await createMock("game", "<p></p>", "T", f);
  await addMockVersion("game", "mock_x", "<p></p>", f);
  assert.deepEqual(await listMockVersions("game", "mock_x", f), [{ version: 1 }]);
  await getMock("game", "mock_x", 2, f);
  await pinMock("game", "mock_x", 1, { version: 1 }, f);
  assert.deepEqual(calls.map(c => c[0]), [
    "/__vibesquad/mock-artifacts", "/__vibesquad/mock-artifacts/mock_x/versions",
    "/__vibesquad/mock-artifacts/mock_x/versions?project=game", "/__vibesquad/mock-artifacts/mock_x?project=game&version=2",
    "/__vibesquad/mock-artifacts/mock_x/pin"]);
  assert.equal(JSON.parse(calls[0][1].body).project, "game");
  const bad = async () => ({ ok: false, status: 404, json: async () => ({ ok: false, message: "Unknown mock artifact" }) });
  await assert.rejects(getMock("game", "mock_x", 1, bad), /Unknown mock artifact/);
  const html = async () => ({ ok: false, status: 502, json: async () => { throw new Error("x"); } });
  await assert.rejects(getMock("game", "mock_x", 1, html), /Request failed \(502\)/);
});

// @Dra seat fix H2: per-version script gate (MockStation state).
import { approveRun, scriptsAllowed, versionKey } from "../src/mockStationLogic.ts";
test("H2: owner versions run; seat/unknown versions wait for Run it on that exact version", () => {
  const none = new Set();
  assert.equal(scriptsAllowed({ version: 1, createdBy: "owner" }, "mock_a", none), true, "pasted: unchanged behaviour");
  assert.equal(scriptsAllowed({ version: 2, createdBy: "seat" }, "mock_a", none), false);
  assert.equal(scriptsAllowed({ version: 3 }, "mock_a", none), false, "missing createdBy fails closed");
  assert.equal(scriptsAllowed({ version: 3, createdBy: null }, "mock_a", none), false);
  assert.equal(scriptsAllowed(null, "mock_a", none), false);
  assert.equal(scriptsAllowed({ version: 1, createdBy: "owner" }, null, none), false);
  const ok2 = approveRun(none, "mock_a", 2);
  assert.equal(none.size, 0, "approveRun never mutates the old set");
  assert.equal(scriptsAllowed({ version: 2, createdBy: "seat" }, "mock_a", ok2), true);
  assert.equal(scriptsAllowed({ version: 4, createdBy: "seat" }, "mock_a", ok2), false, "approving v2 never runs v4");
  assert.equal(scriptsAllowed({ version: 2, createdBy: "seat" }, "mock_b", ok2), false, "per artifact");
  assert.equal(versionKey("mock_a", 2), "mock_a:v2");
});
test("H2: MockStation wires the gate into the pane", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/MockStation.tsx", import.meta.url), "utf8");
  assert.match(src, /scriptsAllowed=\{allowed\}/); assert.match(src, /onRunScripts=\{onRunScripts\}/);
  assert.match(src, /scriptsAllowed\(current, artifactId, approved\)/);
});
