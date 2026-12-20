import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { withFileLock } from "../server/file-lock.mjs";
import { assertManagedScratchPath, createLocalScratch } from "../server/managed-scratch.mjs";
import {
  MAX_WIREFRAME_BYTES,
  MAX_WIREFRAME_RECORD_BYTES,
  STALE_TMP_MS,
  WIREFRAME_STORE_DIR,
  WireframeStoreError,
  getWireframe,
  isValidScreenId,
  listWireframes,
  pendingWriteQueueSize,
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

  // No leftover temp files in reserved wireframes dir
  const dir = path.join(opts.homeDir, "scratch", WIREFRAME_STORE_DIR, "proj1");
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
  const nsDir = path.join(opts.homeDir, "scratch", WIREFRAME_STORE_DIR);
  mkdirSync(nsDir, { recursive: true });
  symlinkSync(outside, path.join(nsDir, "proj1"));

  assert.throws(() => listWireframes("proj1", opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_STORE_PATH");
  assert.throws(() => getWireframe("proj1", "settings", opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_STORE_PATH");
  await assert.rejects(() => putWireframe("proj1", "settings", sampleScreen(), {}, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_STORE_PATH");
});

test("oversize payload is rejected before deep validation", async () => {
  const opts = makeHome("oversize");
  const huge = sampleScreen();
  huge.boxes[0].intent = "x".repeat(MAX_WIREFRAME_BYTES + 1024);
  await assert.rejects(
    () => putWireframe("proj1", "settings", huge, { expectedVersion: 0 }, opts),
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
      () => putWireframe("proj1", "settings", bad, { expectedVersion: 0 }, opts),
      (e) => e instanceof WireframeStoreError && e.code === "INVALID_DATA",
    );
  }
  const cyc = sampleScreen();
  cyc.self = cyc;
  await assert.rejects(() => putWireframe("proj1", "settings", cyc, { expectedVersion: 0 }, opts), (e) => e instanceof WireframeStoreError && e.code === "INVALID_DATA");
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
  const dir = path.join(opts.homeDir, "scratch", WIREFRAME_STORE_DIR, "proj1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "broken.json"), "{not-json");
  assert.equal(getWireframe("proj1", "broken", opts), null);
  assert.deepEqual(listWireframes("proj1", opts), []);
});

test("M1: malformed ScreenData inside valid JSON envelope on disk is rejected on read/list/409", async () => {
  const opts = makeHome("m1-disk");
  const dir = path.join(opts.homeDir, "scratch", WIREFRAME_STORE_DIR, "proj1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "bad-data.json"), JSON.stringify({
    v: 1,
    screenId: "bad-data",
    version: 3,
    etag: "w3-deadbeefcafe",
    updatedAt: "2026-12-20T00:00:00.000Z",
    data: { name: "Broken", cols: 24, rows: 16, boxes: "not-an-array", versions: [], riffs: [], pinned: false, ver: null },
  }));
  assert.equal(getWireframe("proj1", "bad-data", opts), null);
  assert.deepEqual(listWireframes("proj1", opts), []);
  // A PUT with expectedVersion 1 treats the malformed file as absent (current: null), never returning malformed data in 409
  await assert.rejects(
    () => putWireframe("proj1", "bad-data", sampleScreen(), { expectedVersion: 1 }, opts),
    (e) => e instanceof WireframeStoreError && e.code === "CONFLICT" && e.current === null,
  );
});

test("M2: cross-process file lock serializes concurrent PUTs from two separate processes", async () => {
  const opts = makeHome("m2-xproc");
  await putWireframe("proj1", "settings", sampleScreen(), { expectedVersion: 0 }, opts);
  const storeUrl = fileURLToPath(new URL("../server/wireframe-store.mjs", import.meta.url));
  const script = `
    import { putWireframe } from ${JSON.stringify(storeUrl)};
    const name = process.argv[1];
    const homeDir = process.argv[2];
    const screen = {
      name, cols: 24, rows: 16,
      boxes: [{ id: "b1", title: name, kind: "nav", x: 0, y: 0, w: 4, h: 16, intent: "", steer: [] }],
      versions: [], riffs: [], pinned: false, ver: null,
    };
    try {
      const r = await putWireframe("proj1", "settings", screen, { expectedVersion: 1 }, { homeDir });
      console.log(JSON.stringify({ ok: true, version: r.version }));
    } catch (e) {
      console.log(JSON.stringify({ ok: false, code: e.code }));
    }
  `;
  const runChild = (label) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, label, opts.homeDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`child exited ${code}: ${err}`));
      resolve(JSON.parse(out.trim()));
    });
  });

  const [r1, r2] = await Promise.all([runChild("ProcA"), runChild("ProcB")]);
  const oks = [r1, r2].filter((r) => r.ok);
  const conflicts = [r1, r2].filter((r) => !r.ok && r.code === "CONFLICT");
  assert.equal(oks.length, 1, `expected 1 winner, got ${JSON.stringify([r1, r2])}`);
  assert.equal(conflicts.length, 1, `expected 1 conflict, got ${JSON.stringify([r1, r2])}`);
  assert.equal(getWireframe("proj1", "settings", opts).version, 2);
});

test("M3: null expectedEtag and contradictory ifMatch/expectedEtag are rejected", async () => {
  const opts = makeHome("m3-precond");
  const v1 = await putWireframe("proj1", "settings", sampleScreen(), { expectedVersion: 0 }, opts);

  await assert.rejects(
    () => putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { expectedEtag: null }, opts),
    (e) => e instanceof WireframeStoreError && e.code === "INVALID_VERSION",
  );
  await assert.rejects(
    () => putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { ifMatch: `"${v1.etag}"`, expectedEtag: null }, opts),
    (e) => e instanceof WireframeStoreError && e.code === "INVALID_VERSION",
  );
  await assert.rejects(
    () => putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { ifMatch: '"w1-000000000000"', expectedEtag: v1.etag }, opts),
    (e) => e instanceof WireframeStoreError && e.code === "INVALID_VERSION",
  );
  // Matching ifMatch and expectedEtag succeeds
  const v2 = await putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { ifMatch: `"${v1.etag}"`, expectedEtag: v1.etag }, opts);
  assert.equal(v2.version, 2);
});

test("M4: reserved .wireframes namespace does not collide with managed scratch unit 'wireframes' and migrates legacy safely", async () => {
  const opts = makeHome("m4-ns");
  const scratchDir = path.join(opts.homeDir, "scratch");
  const v1 = await putWireframe("proj1", "settings", sampleScreen(), { expectedVersion: 0 }, opts);
  const storeDir = path.join(scratchDir, WIREFRAME_STORE_DIR, "proj1");
  assert.equal(readdirSync(storeDir).includes("settings.json"), true);

  // Reserved namespace is rejected by assertManagedScratchPath so sweep can never target it
  assert.throws(() => assertManagedScratchPath(storeDir, scratchDir), (e) => e?.code === "EESCAPE");

  // Creating a managed scratch unit literally named 'wireframes' uses <scratch>/proj1/wireframes without touching the store
  const unit = createLocalScratch({ root: scratchDir, project: "proj1", unit: "wireframes", branch: "wireframes", repoRoot: opts.homeDir });
  assert.equal(unit.path, path.join(scratchDir, "proj1", "wireframes"));
  assert.equal(getWireframe("proj1", "settings", opts).etag, v1.etag);

  // Legacy migration: un-registered <scratch>/<proj>/wireframes migrates safely
  const legacyOpts = makeHome("m4-legacy");
  const legacyDir = path.join(legacyOpts.homeDir, "scratch", "proj2", "wireframes");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(path.join(legacyDir, "settings.json"), JSON.stringify({
    v: 1, screenId: "settings", version: 2, etag: "w2-123456789abc", updatedAt: "2026-12-20T00:00:00.000Z", data: sampleScreen({ name: "Legacy" }),
  }));
  const migrated = getWireframe("proj2", "settings", legacyOpts);
  assert.equal(migrated?.data.name, "Legacy");
  assert.equal(migrated?.version, 2);
  assert.equal(readdirSync(path.join(legacyOpts.homeDir, "scratch", WIREFRAME_STORE_DIR, "proj2")).includes("settings.json"), true);

  // Legacy migration is SKIPPED if 'wireframes' is a registered managed scratch unit
  const regOpts = makeHome("m4-reg");
  const regScratch = path.join(regOpts.homeDir, "scratch");
  createLocalScratch({ root: regScratch, project: "proj3", unit: "wireframes", branch: "wireframes", repoRoot: regOpts.homeDir });
  writeFileSync(path.join(regScratch, "proj3", "wireframes", "settings.json"), JSON.stringify({
    v: 1, screenId: "settings", version: 1, etag: "w1-123456789abc", updatedAt: "2026-12-20T00:00:00.000Z", data: sampleScreen({ name: "UnitFile" }),
  }));
  assert.equal(getWireframe("proj3", "settings", regOpts), null);
});

test("L2: regular-file check, read-size cap, listing bound, and write queue cleanup", async () => {
  const opts = makeHome("l2-bounds");
  const dir = path.join(opts.homeDir, "scratch", WIREFRAME_STORE_DIR, "proj1");
  mkdirSync(dir, { recursive: true });

  // Non-regular file (directory named dirscreen.json) is ignored
  mkdirSync(path.join(dir, "dirscreen.json"));
  assert.equal(getWireframe("proj1", "dirscreen", opts), null);

  // Oversize file on disk (> MAX_WIREFRAME_RECORD_BYTES) is skipped before reading
  writeFileSync(path.join(dir, "huge.json"), " ".repeat(MAX_WIREFRAME_RECORD_BYTES + 100));
  assert.equal(getWireframe("proj1", "huge", opts), null);

  // Listing bound
  for (const id of ["s1", "s2", "s3", "s4", "s5"]) {
    await putWireframe("proj1", id, sampleScreen({ name: id }), { expectedVersion: 0 }, opts);
  }
  const bounded = listWireframes("proj1", { ...opts, maxList: 3 });
  assert.deepEqual(bounded.map((s) => s.screenId), ["s1", "s2", "s3"]);

  // Write queue entries are released after settle (both success and error)
  await assert.rejects(
    () => putWireframe("proj1", "s1", sampleScreen(), { expectedVersion: 99 }, opts),
    (e) => e instanceof WireframeStoreError && e.code === "CONFLICT",
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingWriteQueueSize(), 0);
});

test("L2: putWireframe requires a precondition (expectedVersion, If-Match, or expectedEtag)", async () => {
  const opts = makeHome("l2-precond");
  await assert.rejects(
    () => putWireframe("proj1", "settings", sampleScreen(), {}, opts),
    (e) => e instanceof WireframeStoreError && e.code === "PRECONDITION_REQUIRED",
  );
  assert.equal(getWireframe("proj1", "settings", opts), null);

  // expectedVersion: 0 is allowed for create
  const v1 = await putWireframe("proj1", "settings", sampleScreen(), { expectedVersion: 0 }, opts);
  assert.equal(v1.version, 1);

  // Unconditional overwrite of existing screen is also rejected
  await assert.rejects(
    () => putWireframe("proj1", "settings", sampleScreen({ pinned: true }), {}, opts),
    (e) => e instanceof WireframeStoreError && e.code === "PRECONDITION_REQUIRED",
  );
  assert.equal(getWireframe("proj1", "settings", opts).data.pinned, false);
});

test("L3: stale temp files are cleaned inside the lock on list and write, while fresh or locked temp files stay intact", async () => {
  const opts = makeHome("l3-tmp");
  const v1 = await putWireframe("proj1", "settings", sampleScreen(), { expectedVersion: 0 }, opts);
  const dir = path.join(opts.homeDir, "scratch", WIREFRAME_STORE_DIR, "proj1");

  const staleForWrite = path.join(dir, ".settings.abcdef012345.tmp");
  const freshForWrite = path.join(dir, ".settings.112233445566.tmp");
  const staleForList = path.join(dir, ".cockpit.fedcba987654.tmp");
  const oldSec = (Date.now() - STALE_TMP_MS - 60_000) / 1000;

  writeFileSync(staleForWrite, "partial");
  utimesSync(staleForWrite, oldSec, oldSec);
  writeFileSync(freshForWrite, "in-flight");
  writeFileSync(staleForList, "partial");
  utimesSync(staleForList, oldSec, oldSec);

  // Write on settings cleans stale settings temp inside the lock, leaves fresh temp and other screen's temp
  await putWireframe("proj1", "settings", sampleScreen({ pinned: true }), { expectedVersion: v1.version }, opts);
  let names = readdirSync(dir);
  assert.equal(names.includes(".settings.abcdef012345.tmp"), false, "stale temp for settings cleaned on write");
  assert.equal(names.includes(".settings.112233445566.tmp"), true, "fresh temp left intact");
  assert.equal(names.includes(".cockpit.fedcba987654.tmp"), true, "other screen temp not touched by settings write");

  // While cockpit's lock is held, listWireframes skips cleaning cockpit's stale temp (proving lock coordination)
  const cockpitFile = path.join(dir, "cockpit.json");
  await withFileLock(cockpitFile, () => {
    listWireframes("proj1", opts);
    assert.equal(readdirSync(dir).includes(".cockpit.fedcba987654.tmp"), true, "locked screen temp skipped by list");
  });

  // Once unlocked, listWireframes cleans cockpit's stale temp and keeps fresh temp
  listWireframes("proj1", opts);
  names = readdirSync(dir);
  assert.equal(names.includes(".cockpit.fedcba987654.tmp"), false, "stale temp cleaned on list once lock is free");
  assert.equal(names.includes(".settings.112233445566.tmp"), true, "fresh temp still intact");
});

test("L4: legacy migration runs under the file lock and never clobbers a concurrent PUT", async () => {
  const opts = makeHome("l4-migrate-lock");
  const legacyDir = path.join(opts.homeDir, "scratch", "proj1", "wireframes");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(path.join(legacyDir, "settings.json"), JSON.stringify({
    v: 1, screenId: "settings", version: 1, etag: "w1-111111111111", updatedAt: "2026-12-20T00:00:00.000Z", data: sampleScreen({ name: "Legacy Old" }),
  }));

  // Race a child process calling getWireframe (triggers migrateLegacyDir) against a parent PUT
  const storeUrl = fileURLToPath(new URL("../server/wireframe-store.mjs", import.meta.url));
  const script = `
    import { getWireframe } from ${JSON.stringify(storeUrl)};
    const r = getWireframe("proj1", "settings", { homeDir: process.argv[1] });
    console.log(JSON.stringify({ name: r?.data?.name ?? null, version: r?.version ?? null }));
  `;
  const childPromise = new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, opts.homeDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(err))));
  });
  // Concurrent PUT either runs before migration (expectedVersion 0 wins) or after migration (CONFLICT with Legacy Old)
  let putRes = null;
  let putConflict = false;
  try {
    putRes = await putWireframe("proj1", "settings", sampleScreen({ name: "Fresh Put" }), { expectedVersion: 0 }, opts);
  } catch (e) {
    if (e instanceof WireframeStoreError && e.code === "CONFLICT") putConflict = true;
    else throw e;
  }
  const childRes = await childPromise;
  const finalRec = getWireframe("proj1", "settings", opts);
  assert.ok(finalRec, "record exists after race");
  if (putRes) {
    assert.equal(finalRec.data.name, "Fresh Put", "migration must never clobber a winning PUT");
  } else {
    assert.equal(putConflict, true);
    assert.equal(finalRec.data.name, "Legacy Old");
    assert.equal(childRes.name, "Legacy Old");
  }
});
