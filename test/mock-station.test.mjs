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
