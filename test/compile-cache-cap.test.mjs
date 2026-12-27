// idea-3470 block B: compile-cache size cap. Fixtures live under ~/.cache/vs-test-tmp/bug-3470b (R19), never real cache roots.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_CAP_BYTES, capCompileCache, resolveCapBytes, verifyCacheEntry } from "../server/compile-cache-cap.mjs";
import { hermeticizeEnv, sharedCompileCacheDir } from "../scripts/test-child-env.mjs";

const BASE = join(homedir(), ".cache", "vs-test-tmp", "bug-3470b");
const NOW = Date.parse("2026-12-22T20:00:00Z");
const HOUR = 3600_000;
const VER = "v22.23.5-x64-9ac5647c-1000";

let n = 0;
function fixture() {
  const dir = join(BASE, `case-${process.pid}-${n++}`);
  rmSync(dir, { recursive: true, force: true });
  const rootA = join(dir, "rootA");
  const rootB = join(dir, "rootB");
  const outside = join(dir, "outside");
  for (const d of [rootA, rootB, outside]) mkdirSync(d, { recursive: true });
  return { dir, rootA, rootB, outside };
}

// Writes one cache version entry of `bytes` with every mtime set to `mtimeMs`.
function cacheEntry(parent, bytes, mtimeMs, name = VER) {
  const entry = join(parent, "node-compile-cache", name);
  mkdirSync(entry, { recursive: true });
  const f = join(entry, "blob");
  writeFileSync(f, Buffer.alloc(bytes));
  const t = mtimeMs / 1000;
  utimesSync(f, t, t);
  utimesSync(entry, t, t);
  return entry;
}

test("over cap: oldest entries go first until under cap; newer kept", () => {
  const { rootA, rootB } = fixture();
  const oldest = cacheEntry(join(rootA, "u1"), 1000, NOW - 10 * HOUR);
  const middle = cacheEntry(join(rootB, "u2", "nested"), 1000, NOW - 5 * HOUR);
  const newest = cacheEntry(rootA, 1000, NOW - 2 * HOUR);
  const lines = [];
  const r = capCompileCache({ roots: [rootA, rootB], capBytes: 1500, now: NOW, log: (l, m) => lines.push([l, m]) });
  assert.equal(r.totalBefore, 3000);
  assert.deepEqual(r.removed.sort(), [middle, oldest].sort());
  assert.equal(r.freedBytes, 2000);
  assert.equal(r.totalAfter, 1000);
  assert.ok(!existsSync(oldest) && !existsSync(middle));
  assert.ok(existsSync(newest));
  assert.equal(lines.length, 1);
  assert.match(lines[0][0], /removed 2 dirs, freed 0\.00 GB/);
  assert.equal(lines[0][1].removed, 2);
});

test("under cap: nothing removed", () => {
  const { rootA } = fixture();
  const e = cacheEntry(rootA, 1000, NOW - 10 * HOUR);
  const r = capCompileCache({ roots: [rootA], capBytes: 5000, now: NOW });
  assert.deepEqual(r.removed, []);
  assert.ok(existsSync(e));
});

test("fresh entry (< 30 min) is kept even when over cap", () => {
  const { rootA } = fixture();
  const fresh = cacheEntry(join(rootA, "a"), 1000, NOW - 10 * 60_000);
  const old = cacheEntry(join(rootA, "b"), 1000, NOW - 3 * HOUR);
  const r = capCompileCache({ roots: [rootA], capBytes: 0, now: NOW });
  assert.deepEqual(r.removed, [old]);
  assert.equal(r.skippedFresh, 1);
  assert.ok(existsSync(fresh));
  assert.equal(r.totalAfter, 1000);
});

test("a fresh file deep inside an old entry marks the entry in use", () => {
  const { rootA } = fixture();
  const e = cacheEntry(rootA, 1000, NOW - 5 * HOUR);
  const f = join(e, "recent");
  writeFileSync(f, "x");
  utimesSync(f, (NOW - 60_000) / 1000, (NOW - 60_000) / 1000);
  const r = capCompileCache({ roots: [rootA], capBytes: 0, now: NOW });
  assert.deepEqual(r.removed, []);
  assert.ok(existsSync(e));
});

test("cache outside the roots is never touched", () => {
  const { rootA, outside } = fixture();
  const out = cacheEntry(outside, 1000, NOW - 10 * HOUR);
  const r = capCompileCache({ roots: [rootA], capBytes: 0, now: NOW });
  assert.equal(r.totalBefore, 0);
  assert.ok(existsSync(out));
  assert.equal(verifyCacheEntry(out, [rootA]), false);
});

test("symlink escaping a root is not followed or deleted", () => {
  const { rootA, outside } = fixture();
  const out = cacheEntry(outside, 1000, NOW - 10 * HOUR);
  // a symlinked unit dir, and a symlinked node-compile-cache dir, both pointing outside
  symlinkSync(outside, join(rootA, "link-unit"));
  mkdirSync(join(rootA, "u3"));
  symlinkSync(join(outside, "node-compile-cache"), join(rootA, "u3", "node-compile-cache"));
  // and a symlinked version entry inside a real cache dir
  mkdirSync(join(rootA, "u4", "node-compile-cache"), { recursive: true });
  symlinkSync(out, join(rootA, "u4", "node-compile-cache", "v22.0.0-x64-deadbeef-1000"));
  const r = capCompileCache({ roots: [rootA], capBytes: 0, now: NOW });
  assert.deepEqual(r.removed, []);
  assert.equal(r.totalBefore, 0);
  assert.ok(existsSync(join(out, "blob")));
  assert.equal(verifyCacheEntry(join(rootA, "u4", "node-compile-cache", "v22.0.0-x64-deadbeef-1000"), [rootA]), false);
});

test("root that is itself a symlink resolves to its real path; entries still confined", () => {
  const { dir, rootA } = fixture();
  const e = cacheEntry(rootA, 1000, NOW - 10 * HOUR);
  const linkRoot = join(dir, "link-root");
  symlinkSync(rootA, linkRoot);
  const r = capCompileCache({ roots: [linkRoot], capBytes: 0, now: NOW });
  assert.equal(r.removed.length, 1);
  assert.ok(!existsSync(e));
});

test("non-cache dirs and non-version entries under a root are untouched", () => {
  const { rootA } = fixture();
  const other = join(rootA, "u5", "some-cache", VER);
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "blob"), Buffer.alloc(1000));
  const stray = join(rootA, "u6", "node-compile-cache", "not-a-version");
  mkdirSync(stray, { recursive: true });
  writeFileSync(join(stray, "blob"), Buffer.alloc(1000));
  const strayFile = join(rootA, "u6", "node-compile-cache", "loose.bin");
  writeFileSync(strayFile, Buffer.alloc(1000));
  const t = (NOW - 10 * HOUR) / 1000;
  for (const p of [other, stray, strayFile]) utimesSync(p, t, t);
  const r = capCompileCache({ roots: [rootA], capBytes: 0, now: NOW });
  assert.deepEqual(r.removed, []);
  assert.equal(r.totalBefore, 0);
  assert.ok(existsSync(other) && existsSync(stray) && existsSync(strayFile));
  assert.ok(r.refused.includes(stray) && r.refused.includes(strayFile));
});

test("node_modules and .git are not walked", () => {
  const { rootA } = fixture();
  const inNm = cacheEntry(join(rootA, "clone", "node_modules"), 1000, NOW - 10 * HOUR);
  const r = capCompileCache({ roots: [rootA], capBytes: 0, now: NOW });
  assert.equal(r.totalBefore, 0);
  assert.ok(existsSync(inNm));
});

test("missing root is skipped without error; dryRun deletes nothing", () => {
  const { rootA, dir } = fixture();
  const e = cacheEntry(rootA, 1000, NOW - 10 * HOUR);
  const r = capCompileCache({ roots: [join(dir, "nope"), rootA], capBytes: 0, now: NOW, dryRun: true });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.removed, [e]);
  assert.ok(existsSync(e));
});

test("cap env override: valid number wins, junk falls back to default", () => {
  assert.equal(resolveCapBytes({}), DEFAULT_CAP_BYTES);
  assert.equal(DEFAULT_CAP_BYTES, 2 * 1024 ** 3);
  assert.equal(resolveCapBytes({ VS_COMPILE_CACHE_CAP_BYTES: "1048576" }), 1048576);
  assert.equal(resolveCapBytes({ VS_COMPILE_CACHE_CAP_BYTES: "lots" }), DEFAULT_CAP_BYTES);
  assert.equal(resolveCapBytes({ VS_COMPILE_CACHE_CAP_BYTES: "-5" }), DEFAULT_CAP_BYTES);
});

test("android-sdk under a root is untouched even with capBytes=0", () => {
  const { rootA } = fixture();
  const sdk = join(rootA, "android-sdk", "platform-tools");
  mkdirSync(sdk, { recursive: true });
  const adb = join(sdk, "adb");
  writeFileSync(adb, "fake");
  const old = (NOW - 48 * HOUR) / 1000;
  utimesSync(adb, old, old);
  utimesSync(sdk, old, old);
  utimesSync(join(rootA, "android-sdk"), old, old);
  const r = capCompileCache({ roots: [rootA], capBytes: 0, now: NOW });
  assert.deepEqual(r.removed, []);
  assert.equal(r.totalBefore, 0);
  assert.ok(existsSync(adb));
});

test("idea-3478: test harness points NODE_COMPILE_CACHE at one shared dir across per-run vs-t-* TMPDIRs", () => {
  const fakeHome = join(BASE, "fake-home");
  const testTmp = join(BASE, "shared-tmp");
  // VS_TEST_TMPDIR sets the shared node-compile-cache directly under it.
  assert.equal(
    sharedCompileCacheDir({ VS_TEST_TMPDIR: testTmp, TMPDIR: join(testTmp, "vs-t-aaa111") }, { home: fakeHome, platform: "linux" }),
    join(testTmp, "node-compile-cache"),
  );
  // Inherited per-run vs-t-* scratch dir resolves back up to its parent directory.
  assert.equal(
    sharedCompileCacheDir({ TMPDIR: join(testTmp, "vs-t-bbb222") }, { home: fakeHome, platform: "linux" }),
    join(testTmp, "node-compile-cache"),
  );
  // Valid caller-supplied NODE_COMPILE_CACHE outside ~/.vibesquad is preserved.
  const custom = join(BASE, "custom-cache");
  assert.equal(
    sharedCompileCacheDir({ NODE_COMPILE_CACHE: custom, TMPDIR: testTmp }, { home: fakeHome, platform: "linux" }),
    null,
  );
  // NODE_DISABLE_COMPILE_CACHE keeps the cache off.
  assert.equal(
    sharedCompileCacheDir({ NODE_DISABLE_COMPILE_CACHE: "1", VS_TEST_TMPDIR: testTmp }, { home: fakeHome, platform: "linux" }),
    null,
  );
  // The shared dir stays outside ~/.vibesquad.
  assert.ok(!sharedCompileCacheDir({ VS_TEST_TMPDIR: testTmp }, { home: fakeHome, platform: "linux" }).startsWith(join(fakeHome, ".vibesquad")));
  // A NODE_COMPILE_CACHE inside ~/.vibesquad is replaced with the safe shared dir.
  const env = { NODE_COMPILE_CACHE: join(fakeHome, ".vibesquad", "cache"), VS_TEST_TMPDIR: testTmp, TMPDIR: join(testTmp, "vs-t-ccc333") };
  hermeticizeEnv(env, { home: fakeHome, platform: "linux" });
  assert.equal(env.NODE_COMPILE_CACHE, join(testTmp, "node-compile-cache"));
});

test.after(() => rmSync(BASE, { recursive: true, force: true }));
