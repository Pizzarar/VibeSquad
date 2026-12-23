import assert from "node:assert/strict";
import test from "node:test";
import {
  ARTIFACT_ID_RE,
  latestVersionNumber,
  loadMockLatest,
  loadMockVersion,
  looksLikeHtml,
  mergeLoadedVersion,
  mockArtifactFromSearch,
  mockProjectFromSearch,
  startMockMountLoad,
} from "../src/mockStationLogic.ts";
import { addMockVersion, createMock, getMock, listMockVersions, listUiPackScreens, pinMock } from "../src/mockApi.ts";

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
  const noScreens = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  assert.deepEqual(await listUiPackScreens("game", noScreens), []);
  const badScreens = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, screens: "oops" }) });
  assert.deepEqual(await listUiPackScreens("game", badScreens), []);
});

// @Dra seat fix H2 + L2: per-version script gate (MockStation state).
import { approveRun, scriptsAllowed, versionKey } from "../src/mockStationLogic.ts";
import { isOutsideVersion, previousVersion } from "../src/mockArtifactView.ts";
test("H2+L2: import, legacy owner, seat, and unknown versions all wait for Run it on that exact version", () => {
  const none = new Set();
  assert.equal(scriptsAllowed({ version: 1, createdBy: "import" }, "mock_a", none), false, "pasted/imported: scripts off until Run it");
  assert.equal(scriptsAllowed({ version: 1, createdBy: "owner" }, "mock_a", none), false, "legacy owner: indistinguishable from paste, fails closed");
  assert.equal(scriptsAllowed({ version: 2, createdBy: "seat" }, "mock_a", none), false);
  assert.equal(scriptsAllowed({ version: 3 }, "mock_a", none), false, "missing createdBy fails closed");
  assert.equal(scriptsAllowed({ version: 3, createdBy: null }, "mock_a", none), false);
  assert.equal(scriptsAllowed(null, "mock_a", none), false);
  assert.equal(scriptsAllowed({ version: 1, createdBy: "import" }, null, none), false);
  const ok1 = approveRun(none, "mock_a", 1);
  assert.equal(none.size, 0, "approveRun never mutates the old set");
  assert.equal(scriptsAllowed({ version: 1, createdBy: "import" }, "mock_a", ok1), true, "Run it approves that exact import version");
  assert.equal(scriptsAllowed({ version: 1, createdBy: "owner" }, "mock_a", ok1), true, "Run it approves that exact legacy owner version");
  assert.equal(scriptsAllowed({ version: 2, createdBy: "seat" }, "mock_a", ok1), false, "riff on approved import never inherits trust silently");
  assert.equal(scriptsAllowed({ version: 2, createdBy: "import" }, "mock_a", ok1), false, "pasted v2 never inherits v1 approval");
  assert.equal(scriptsAllowed({ version: 1, createdBy: "import" }, "mock_b", ok1), false, "per artifact");
  assert.equal(versionKey("mock_a", 2), "mock_a:v2");
});
test("L2: Undo from approved riff back to unapproved import/owner keeps scripts off", () => {
  const versions = [
    { version: 1, createdBy: "import" },
    { version: 2, createdBy: "seat" },
  ];
  const approvedV2 = approveRun(new Set(), "mock_a", 2);
  assert.equal(scriptsAllowed(versions[1], "mock_a", approvedV2), true);
  const undoTarget = previousVersion(versions, 2);
  assert.equal(undoTarget, 1);
  assert.equal(scriptsAllowed(versions[0], "mock_a", approvedV2), false, "Undo to v1 does not inherit v2 approval");
});
test("L2: isOutsideVersion flags import, legacy owner, and missing createdBy, not seat or snapshot", () => {
  assert.equal(isOutsideVersion({ createdBy: "import" }), true);
  assert.equal(isOutsideVersion({ createdBy: "owner" }), true);
  assert.equal(isOutsideVersion({ createdBy: null }), true);
  assert.equal(isOutsideVersion({}), true);
  assert.equal(isOutsideVersion({ createdBy: "seat" }), false);
  assert.equal(isOutsideVersion({ createdBy: "snapshot" }), false);
  assert.equal(isOutsideVersion(null), false);
});
test("H2: MockStation wires the gate into the pane", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/MockStation.tsx", import.meta.url), "utf8");
  assert.match(src, /scriptsAllowed=\{allowed\}/); assert.match(src, /onRunScripts=\{onRunScripts\}/);
  assert.match(src, /scriptsAllowed\(current, artifactId, approved\)/);
});

// L1: stale-response / unmount guard in the mount effect.
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flushMicrotasks = () => new Promise(r => setImmediate(r));

test("L1: startMockMountLoad suppresses stale resolve/reject after cancel", async () => {
  // 1) Normal resolve delivers loaded result and calls onDone.
  const ok = deferred();
  const eventsOk = [];
  startMockMountLoad("game", "mock_ok", {
    list: () => ok.promise,
    get: async (_p, _id, version) => ({ version, html: "<p>v2</p>" }),
  }, {
    onStart: () => eventsOk.push("start"),
    onLoaded: (res) => eventsOk.push(["loaded", res.artifactId, res.selectedVersion]),
    onError: (id, msg) => eventsOk.push(["error", id, msg]),
    onDone: () => eventsOk.push("done"),
  });
  assert.deepEqual(eventsOk, ["start"]);
  ok.resolve([{ version: 2, title: "v2" }]);
  await flushMicrotasks();
  assert.deepEqual(eventsOk, ["start", ["loaded", "mock_ok", 2], "done"]);

  // 2) Cancel before resolve (unmount or artifact switch) suppresses onLoaded and onDone.
  const staleOk = deferred();
  const eventsStaleOk = [];
  const cancelOk = startMockMountLoad("game", "mock_old", {
    list: () => staleOk.promise,
    get: async (_p, _id, version) => ({ version, html: "<p>old</p>" }),
  }, {
    onStart: () => eventsStaleOk.push("start"),
    onLoaded: (res) => eventsStaleOk.push(["loaded", res.artifactId]),
    onError: (id, msg) => eventsStaleOk.push(["error", id, msg]),
    onDone: () => eventsStaleOk.push("done"),
  });
  cancelOk();
  staleOk.resolve([{ version: 1, title: "old" }]);
  await flushMicrotasks();
  assert.deepEqual(eventsStaleOk, ["start"]);

  // 3) Cancel before reject suppresses onError and onDone.
  const staleErr = deferred();
  const eventsStaleErr = [];
  const cancelErr = startMockMountLoad("game", "mock_err", {
    list: () => staleErr.promise,
    get: async () => ({ version: 1, html: "" }),
  }, {
    onStart: () => eventsStaleErr.push("start"),
    onLoaded: (res) => eventsStaleErr.push(["loaded", res.artifactId]),
    onError: (id, msg) => eventsStaleErr.push(["error", id, msg]),
    onDone: () => eventsStaleErr.push("done"),
  });
  cancelErr();
  staleErr.reject(new Error("late failure"));
  await flushMicrotasks();
  assert.deepEqual(eventsStaleErr, ["start"]);

  // 4) Normal reject delivers error message and calls onDone.
  const err = deferred();
  const eventsErr = [];
  startMockMountLoad("game", "mock_missing", {
    list: () => err.promise,
    get: async () => ({ version: 1, html: "" }),
  }, {
    onStart: () => eventsErr.push("start"),
    onLoaded: (res) => eventsErr.push(["loaded", res.artifactId]),
    onError: (id, msg) => eventsErr.push(["error", id, msg]),
    onDone: () => eventsErr.push("done"),
  });
  err.reject(new Error("Unknown mock artifact"));
  await flushMicrotasks();
  assert.deepEqual(eventsErr, ["start", ["error", "mock_missing", "Unknown mock artifact"], "done"]);

  // 5) Shared ARTIFACT_ID_RE exported for wireframeMockTab (L3).
  assert.equal(ARTIFACT_ID_RE.test("mock_abc123_0f1e2d"), true);
  assert.equal(ARTIFACT_ID_RE.test("../bad"), false);
});

test("M2: loadMockVersion ignores result when artifact changed before or during load", async () => {
  let current = "mock_a";
  const listA = deferred();
  const getA = deferred();
  const p = loadMockVersion("game", "mock_a", 2, {
    list: () => listA.promise,
    get: () => getA.promise,
  }, () => current === "mock_a");

  // User switches from A to B before A finishes loading.
  current = "mock_b";
  listA.resolve([{ version: 1, title: "v1" }, { version: 2, title: "v2" }]);
  getA.resolve({ version: 2, html: "<p>A v2</p>" });
  assert.equal(await p, null, "stale load must return null when artifact changed");

  // Already stale before starting: reader is never called.
  let called = false;
  const skipped = await loadMockVersion("game", "mock_a", 2, {
    list: async () => { called = true; return []; },
    get: async () => { called = true; return { version: 2, html: "" }; },
  }, () => current === "mock_a");
  assert.equal(skipped, null);
  assert.equal(called, false);

  // Still current: returns merged version.
  const fresh = await loadMockVersion("game", "mock_b", 1, {
    list: async () => [{ version: 1, title: "B v1" }],
    get: async (_p, _id, v) => ({ version: v, html: "<p>B v1</p>" }),
  }, () => current === "mock_b");
  assert.deepEqual(fresh, {
    artifactId: "mock_b",
    selectedVersion: 1,
    versions: [{ version: 1, title: "B v1", html: "<p>B v1</p>" }],
  });
});
