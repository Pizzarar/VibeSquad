import assert from "node:assert/strict";
import test from "node:test";
import {
  latestVersionNumber,
  loadMockLatest,
  looksLikeHtml,
  mergeLoadedVersion,
  mockArtifactFromSearch,
  mockProjectFromSearch,
} from "../src/mockStationLogic.ts";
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
test("mockArtifactFromSearch", () => {
  assert.equal(mockArtifactFromSearch("?mock&artifact=mock_abc123_0f1e2d"), "mock_abc123_0f1e2d");
  assert.equal(mockArtifactFromSearch("?mock=game&artifact=mock_x"), "mock_x");
  assert.equal(mockArtifactFromSearch("?mock"), null);
  assert.equal(mockArtifactFromSearch("?mock&artifact="), null);
  assert.equal(mockArtifactFromSearch("?mock&artifact=../evil"), null);
  assert.equal(mockArtifactFromSearch("?mock&artifact=a:b"), null);
});
test("latestVersionNumber and mergeLoadedVersion", () => {
  assert.equal(latestVersionNumber([]), null);
  assert.equal(latestVersionNumber([{ version: 2 }]), 2);
  assert.equal(latestVersionNumber([{ version: 1 }, { version: 4 }, { version: 3 }]), 4);
  const rows = [{ version: 1, title: "a" }, { version: 2, title: "b" }];
  const merged = mergeLoadedVersion(rows, 2, "<p>v2</p>");
  assert.deepEqual(merged, [{ version: 1, title: "a" }, { version: 2, title: "b", html: "<p>v2</p>" }]);
  assert.equal(rows[1].html, undefined);
});
test("loadMockLatest fetches latest version html and handles empty/errors", async () => {
  const calls = [];
  const loaded = await loadMockLatest("game", "mock_abc123_0f1e2d", {
    list: async (project, id) => {
      calls.push(["list", project, id]);
      return [{ version: 1, title: "v1" }, { version: 3, title: "v3" }, { version: 2, title: "v2" }];
    },
    get: async (project, id, version) => {
      calls.push(["get", project, id, version]);
      return { version, html: "<p>latest</p>" };
    },
  });
  assert.deepEqual(calls, [
    ["list", "game", "mock_abc123_0f1e2d"],
    ["get", "game", "mock_abc123_0f1e2d", 3],
  ]);
  assert.equal(loaded.artifactId, "mock_abc123_0f1e2d");
  assert.equal(loaded.selectedVersion, 3);
  assert.deepEqual(loaded.versions, [
    { version: 1, title: "v1" },
    { version: 3, title: "v3", html: "<p>latest</p>" },
    { version: 2, title: "v2" },
  ]);

  let getCalled = false;
  const empty = await loadMockLatest("game", "mock_empty", {
    list: async () => [],
    get: async () => { getCalled = true; return { version: 1, html: "" }; },
  });
  assert.equal(getCalled, false);
  assert.deepEqual(empty, { artifactId: "mock_empty", versions: [], selectedVersion: null });

  await assert.rejects(
    loadMockLatest("game", "mock_missing", {
      list: async () => { throw new Error("Unknown mock artifact"); },
      get: async () => ({ version: 1, html: "" }),
    }),
    /Unknown mock artifact/,
  );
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
