import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  MAX_WIREFRAME_BYTES,
  WireframeStoreError,
  getWireframe,
  isValidScreenId,
  listWireframes,
  putWireframe,
  validateScreenData,
} from "../server/wireframe-store.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const root = mkdtempSync(path.join(tmpRoot, "wf-store-unit-"));
after(() => rmSync(root, { recursive: true, force: true }));

const makeHome = (tag) => {
  const homeDir = path.join(root, tag);
  mkdirSync(homeDir, { recursive: true });
  return { homeDir };
};

const sampleScreen = (overrides = {}) => ({
  name: "Settings",
  cols: 24,
  rows: 16,
  boxes: [
    { id: "b1", title: "Nav", kind: "nav", x: 0, y: 0, w: 4, h: 16, intent: "Sections", steer: ["No scroll"] },
    { id: "b2", title: "Main", kind: "form", x: 4, y: 0, w: 20, h: 16, intent: "Fields", steer: ["Hero focus"] },
  ],
  versions: [],
  riffs: [],
  pinned: false,
  ver: null,
  ...overrides,
});

test("put, get, list round-trip with atomic writes and version/etag increments", async () => {
  const opts = makeHome("roundtrip");
  assert.deepEqual(listWireframes("proj1", opts), []);
  assert.equal(getWireframe("proj1", "settings", opts), null);

  const v1 = await putWireframe("proj1", "settings", sampleScreen(), { expectedVersion: 0 }, opts);
  assert.equal(v1.version, 1);
  assert.match(v1.etag, /^w1-[a-f0-9]{12}$/);
  assert.equal(v1.screenId, "settings");
  assert.deepEqual(v1.data, sampleScreen());

  // No leftover temp files in wireframes dir
  const dir = path.join(opts.homeDir, "scratch", "proj1", "wireframes");
  assert.deepEqual(readdirSync(dir), ["settings.json"]);

  const fetched = getWireframe("proj1", "settings", opts);
  assert.deepEqual(fetched, v1);

  const updated = sampleScreen({ pinned: true });
  const v2 = await putWireframe("proj1", "settings", updated, { expectedVersion: 1, expectedEtag: v1.etag }, opts);
  assert.equal(v2.version, 2);
  assert.notEqual(v2.etag, v1.etag);
  assert.equal(v2.data.pinned, true);

  await putWireframe("proj1", "cockpit", sampleScreen({ name: "Cockpit", boxes: [] }), { expectedVersion: 0 }, opts);
  const list = listWireframes("proj1", opts);
  assert.deepEqual(list.map((s) => [s.screenId, s.version, s.boxCount, s.pinned]), [
    ["cockpit", 1, 0, false],
    ["settings", 2, 2, true],
  ]);
});

test("hostile project slugs and screen ids are rejected", async () => {
  const opts = makeHome("hostile");
  for (const badProj of ["", "../x", "a/b", ".hidden", "a..b", "bad\0proj", "a".repeat(65), "foo bar", null, 5]) {
    assert.throws(() => listWireframes(badProj, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_PROJECT", String(badProj));
    assert.throws(() => getWireframe(badProj, "settings", opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_PROJECT", String(badProj));
    await assert.rejects(() => putWireframe(badProj, "settings", sampleScreen(), {}, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_PROJECT", String(badProj));
  }
  for (const badId of ["", "../etc", "a/b", "Settings", "1screen", "-lead", "a.b", "a_b", "a b", "bad\0id", "a".repeat(65), null, 42]) {
    assert.equal(isValidScreenId(badId), false, String(badId));
    assert.throws(() => getWireframe("proj1", badId, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_SCREEN_ID", String(badId));
    await assert.rejects(() => putWireframe("proj1", badId, sampleScreen(), {}, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_SCREEN_ID", String(badId));
  }
});

test("symlink traversal inside store root is refused", async () => {
  const opts = makeHome("symlink");
  const outside = path.join(root, "outside");
  mkdirSync(outside, { recursive: true });
  const projDir = path.join(opts.homeDir, "scratch", "proj1");
  mkdirSync(projDir, { recursive: true });
  symlinkSync(outside, path.join(projDir, "wireframes"));

  assert.throws(() => listWireframes("proj1", opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_STORE_PATH");
  assert.throws(() => getWireframe("proj1", "settings", opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_STORE_PATH");
  await assert.rejects(() => putWireframe("proj1", "settings", sampleScreen(), {}, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_STORE_PATH");
});

test("oversize payload is rejected before deep validation", async () => {
  const opts = makeHome("oversize");
  const huge = sampleScreen();
  huge.boxes[0].intent = "x".repeat(MAX_WIREFRAME_BYTES + 1024);
  await assert.rejects(
    () => putWireframe("proj1", "settings", huge, {}, opts),
    (e) => e instanceof WireframeStoreError && e.code === "SCREEN_TOO_LARGE",
  );
});

test("invalid ScreenData variants are rejected with INVALID_DATA", async () => {
  const opts = makeHome("invalid-data");
  const badCases = [
    null,
    [],
    "str",
    { ...sampleScreen(), extra: 1 },
    sampleScreen({ name: "   " }),
    sampleScreen({ cols: 10, rows: 10 }),
    sampleScreen({ pinned: "yes" }),
    sampleScreen({ ver: "1" }),
    sampleScreen({ boxes: [{ id: "b1", title: "T", kind: "banana", x: 0, y: 0, w: 4, h: 4, intent: "", steer: [] }] }),
    sampleScreen({ boxes: [{ id: "b1", title: "T", kind: "nav", x: 22, y: 0, w: 4, h: 4, intent: "", steer: [] }] }),
    sampleScreen({ boxes: [sampleScreen().boxes[0], { ...sampleScreen().boxes[1], id: "b1" }] }),
    sampleScreen({ boxes: [{ id: "b1", title: "T", kind: "nav", x: 0, y: 0, w: 4, h: 4, intent: "", steer: ["Unknown"] }] }),
    sampleScreen({ versions: [{ v: 1, label: "ok", name: "S", cols: 24, rows: 16, boxes: [] }, { v: 1, label: "dup", name: "S", cols: 24, rows: 16, boxes: [] }] }),
    sampleScreen({ riffs: [{ id: "r1", model: "M", name: "N", note: "x", boxes: [{ id: "b1", title: "T", kind: "nav", x: 0, y: 0, w: 99, h: 2, intent: "", steer: [] }] }] }),
    sampleScreen({ name: "bad\0name" }),
  ];
  for (const bad of badCases) {
    assert.equal(validateScreenData(bad).ok, false);
    await assert.rejects(
      () => putWireframe("proj1", "settings", bad, {}, opts),
      (e) => e instanceof WireframeStoreError && e.code === "INVALID_DATA",
    );
  }
  const cyc = sampleScreen();
  cyc.self = cyc;
  await assert.rejects(() => putWireframe("proj1", "settings", cyc, {}, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_DATA");
});

test("optimistic concurrency: version/etag conflict and concurrent PUT serialization", async () => {
  const opts = makeHome("concurrency");
  const v1 = await putWireframe("proj1", "settings", sampleScreen(), { expectedVersion: 0 }, opts);

  // Stale expectedVersion -> CONFLICT with current
  await assert.rejects(
    () => putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { expectedVersion: 0 }, opts),
    (e) => e instanceof WireframeStoreError && e.code === "CONFLICT" && e.current?.version === 1 && e.current?.etag === v1.etag,
  );

  // Stale expectedEtag -> CONFLICT with current
  await assert.rejects(
    () => putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { expectedEtag: "w1-000000000000" }, opts),
    (e) => e instanceof WireframeStoreError && e.code === "CONFLICT" && e.current?.version === 1,
  );

  // Quoted / weak etag accepted
  const v2 = await putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { expectedEtag: `W/"${v1.etag}"` }, opts);
  assert.equal(v2.version, 2);

  // Concurrent PUTs racing with the same expectedVersion: exactly one wins, one gets CONFLICT
  const results = await Promise.allSettled([
    putWireframe("proj1", "settings", sampleScreen({ name: "Device A" }), { expectedVersion: 2 }, opts),
    putWireframe("proj1", "settings", sampleScreen({ name: "Device B" }), { expectedVersion: 2 }, opts),
  ]);
  const okCount = results.filter((r) => r.status === "fulfilled").length;
  const conflictCount = results.filter((r) => r.status === "rejected" && r.reason instanceof WireframeStoreError && r.reason.code === "CONFLICT").length;
  assert.equal(okCount, 1);
  assert.equal(conflictCount, 1);
  assert.equal(getWireframe("proj1", "settings", opts).version, 3);
});

test("malformed JSON on disk does not crash listWireframes or getWireframe", () => {
  const opts = makeHome("corrupt");
  const dir = path.join(opts.homeDir, "scratch", "proj1", "wireframes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "broken.json"), "{not-json");
  assert.equal(getWireframe("proj1", "broken", opts), null);
  assert.deepEqual(listWireframes("proj1", opts), []);
});
