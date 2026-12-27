// idea-1644: the machine-wide test lock dir moved off /tmp (a full tmpfs quota, EDQUOT 12-06, failed every `npm test` and
// `vs slot run`) to <passwd home>/.cache/vibesquad-test-lock, still ONE dir per OS user whatever TMPDIR/HOME/XDG say. During
// the cutover new code mirrors each lock into the pre-1644 /tmp dir, so old code (a worktree branched before the move, a
// `vs slot run` started before the restart) and new code still exclude each other. Every test uses its own dirs; the real
// slot is never touched.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { accountHome, ensureTestLockDir, legacyTestLockDir, mirrorLegacyLock, testLockDir } from "../cli/fifo-queue.mjs";
import { finishSlot, slotHolder, suitePaths, tryAcquireSlot, waitForSlot } from "../scripts/suite-lock.mjs";
import { beatPoolSlot, poolHolders, poolPaths, poolStatus, releasePoolSlot, tryAcquirePoolSlot, tryClaimPoolSlot } from "../cli/slot-pool.mjs";
import { acquireStartLock, readLock } from "../runner/lock.mjs";
import { newerSuite } from "../server/watch-sets.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const href = (...p) => pathToFileURL(path.join(root, ...p)).href;
const OLD_PID = 424242;
const DEAD_PID = 2147483646;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const posixOnly = { skip: process.platform === "win32" && "POSIX lock dir" };

function tmp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vs-lockdir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A new-dir + legacy-dir pair, both private (0700) like ensureTestLockDir makes them. */
function dirs(t) {
  const base = tmp(t);
  const neu = ensureTestLockDir(path.join(base, "new"));
  const old = ensureTestLockDir(path.join(base, "old"));
  return { base, neu, old };
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of ["VS_AGENT_ID", "PASEO_AGENT_ID", "NODE_TEST_CONTEXT", "VIBESQUAD_TEST_LOCK_DIR", "VIBESQUAD_LEGACY_TEST_LOCK"]) if (!(k in extra)) delete env[k];
  return env;
}

test("default POSIX lock dir is <passwd home>/.cache/vibesquad-test-lock and ignores TMPDIR, HOME and XDG_CACHE_HOME", () => {
  const env = { TMPDIR: "/home/x/.vibesquad/tmp", HOME: "/probe/home", XDG_CACHE_HOME: "/probe/home/.cache" };
  assert.equal(testLockDir(env, { platform: "linux", home: "/home/x" }), "/home/x/.cache/vibesquad-test-lock");
  assert.equal(testLockDir({}, { platform: "darwin", home: "/Users/x" }), "/Users/x/.cache/vibesquad-test-lock");
  assert.equal(testLockDir({ VIBESQUAD_TEST_LOCK_DIR: "/srv/lk", TMPDIR: "/t" }, { platform: "linux", home: "/home/x" }), "/srv/lk", "override still wins");
  assert.equal(testLockDir({ VIBESQUAD_TEST_LOCK_DIR: " " }, { platform: "linux", home: "/home/x" }), "/home/x/.cache/vibesquad-test-lock", "blank override = default");
  assert.equal(testLockDir({ LOCALAPPDATA: String.raw`C:\Users\x\AppData\Local` }, { platform: "win32", home: String.raw`C:\Users\x` }), String.raw`C:\Users\x\AppData\Local\vibesquad-test-lock`, "Windows unchanged");
  // The home comes from the passwd entry, not $HOME (runner/limits.mjs rewrites HOME for its probes).
  assert.equal(accountHome("linux", { userInfo: () => ({ homedir: "/home/real" }), homedir: () => "/probe/home" }), "/home/real");
  assert.equal(accountHome("linux", { userInfo: () => { throw new Error("no passwd entry"); }, homedir: () => "/fallback" }), "/fallback");
  assert.equal(accountHome("win32", { userInfo: () => ({ homedir: "/nope" }), homedir: () => String.raw`C:\Users\x` }), String.raw`C:\Users\x`);
});

test("two real processes with different TMPDIR, HOME and XDG_CACHE_HOME resolve the same lock dir, off /tmp", posixOnly, (t) => {
  const probe = `
    const { testLockDir, legacyTestLockDir } = await import(${JSON.stringify(href("cli", "fifo-queue.mjs"))});
    const { suitePaths } = await import(${JSON.stringify(href("scripts", "suite-lock.mjs"))});
    const { poolPaths } = await import(${JSON.stringify(href("cli", "slot-pool.mjs"))});
    const os = await import("node:os");
    const p = suitePaths();
    console.log(JSON.stringify({ tmp: os.tmpdir(), home: os.homedir(), dir: testLockDir(), lock: p.lock, legacyLock: p.legacyLock, pool: poolPaths("godot").slot(0), legacyPool: poolPaths("godot").legacySlot(0) }));`;
  const run = (d) => {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env: cleanEnv({ TMPDIR: d, TMP: d, TEMP: d, HOME: d, XDG_CACHE_HOME: path.join(d, ".cache") }), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const a = run(tmp(t));
  const b = run(tmp(t));
  assert.notEqual(a.tmp, b.tmp, "precondition: different temp dirs");
  assert.notEqual(a.home, b.home, "precondition: different $HOME");
  const { tmp: _ta, home: _ha, ...ra } = a;
  const { tmp: _tb, home: _hb, ...rb } = b;
  assert.deepEqual(ra, rb);
  assert.equal(ra.dir, path.join(os.userInfo().homedir, ".cache", "vibesquad-test-lock"));
  assert.equal(path.dirname(ra.lock), ra.dir);
  assert.ok(!ra.dir.startsWith("/tmp/"), ra.dir);
  assert.equal(ra.legacyLock, `/tmp/vibesquad-test-lock-${process.getuid()}/vibesquad-npm-test.lock`, "the cutover mirror names the pre-1644 dir");
  assert.equal(ra.legacyPool, `/tmp/vibesquad-test-lock-${process.getuid()}/vibesquad-slot-godot-0.lock`);
});

test("legacyTestLockDir: the pre-1644 /tmp dir on POSIX; none on Windows, under an override, or with VIBESQUAD_LEGACY_TEST_LOCK=0", () => {
  assert.equal(legacyTestLockDir({}, { platform: "linux", uid: 1000 }), "/tmp/vibesquad-test-lock-1000");
  assert.equal(legacyTestLockDir({ TMPDIR: "/x" }, { platform: "darwin", uid: 501 }), "/tmp/vibesquad-test-lock-501");
  assert.equal(legacyTestLockDir({}, { platform: "win32" }), null);
  assert.equal(legacyTestLockDir({ VIBESQUAD_TEST_LOCK_DIR: "/srv/lk" }, { platform: "linux", uid: 1 }), null);
  assert.equal(legacyTestLockDir({ VIBESQUAD_LEGACY_TEST_LOCK: "0" }, { platform: "linux", uid: 1 }), null);
  // Explicit dirs (tests, overrides) get no mirror unless asked for.
  assert.equal(suitePaths("/x").legacyLock, null);
  assert.equal(poolPaths("godot", "/x").legacySlot, null);
  assert.equal(suitePaths("/x", { legacyDir: "/old" }).legacyLock, path.join("/old", "vibesquad-npm-test.lock"));
});

test("the new default path is still fail-closed: created 0700, a symlink, an open mode or a foreign owner is refused", posixOnly, (t) => {
  const home = tmp(t);
  const dir = testLockDir({}, { platform: "linux", home });
  assert.equal(dir, path.join(home, ".cache", "vibesquad-test-lock"));
  assert.equal(ensureTestLockDir(dir), dir, "creates ~/.cache and the dir");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.throws(() => ensureTestLockDir(dir, { uid: process.getuid() + 1 }), (e) => e.code === "EVSLOCKDIR" && /owned by uid/.test(e.message));
  chmodSync(dir, 0o755);
  assert.throws(() => ensureTestLockDir(dir), (e) => e.code === "EVSLOCKDIR" && /mode 755/.test(e.message));
  rmSync(dir, { recursive: true });
  const target = path.join(home, "elsewhere");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, dir);
  assert.throws(() => ensureTestLockDir(dir), (e) => e.code === "EVSLOCKDIR" && /is a symlink/.test(e.message));
});

// ---------------------------------------------------------------------------
// Cutover: the npm test slot
// ---------------------------------------------------------------------------

test("cutover: a live old-code holder in the legacy dir blocks new code, which gives its new lock back", posixOnly, (t) => {
  const { neu, old } = dirs(t);
  const oldPaths = suitePaths(old); // what pre-1644 code uses: the /tmp dir only
  const paths = suitePaths(neu, { legacyDir: old });
  const alive = (pid) => pid === OLD_PID || pid === process.pid;
  assert.ok(tryAcquireSlot(oldPaths, { pid: OLD_PID, agentId: "rn-old", alive }), "old code holds the /tmp slot");
  assert.equal(tryAcquireSlot(paths, { alive }), null, "new code is refused");
  assert.equal(existsSync(paths.lock), false, "the new lock was given back, not left behind");
  assert.equal(slotHolder(paths).pid, OLD_PID, "the holder shown is the old-code run");
  assert.equal(readLock(oldPaths.lock).pid, OLD_PID, "the old holder's lock is untouched");
});

test("cutover: new code mirrors its lock into the legacy dir, old code is refused there, finish releases both", posixOnly, (t) => {
  const { neu, old } = dirs(t);
  const paths = suitePaths(neu, { legacyDir: old });
  const slot = tryAcquireSlot(paths, { agentId: "rn-new", full: true });
  assert.ok(slot);
  assert.equal(slot.legacyLock, paths.legacyLock);
  const mirror = readLock(paths.legacyLock);
  assert.equal(mirror.pid, process.pid);
  assert.equal(mirror.startedAt, slot.startedAt);
  assert.equal(mirror.agentId, "rn-new");
  assert.equal(mirror.mirrorOf, paths.lock);
  // Pre-1644 code: tryAcquireSlot(suitePaths(<legacy dir>)) is acquireStartLock on that file.
  assert.equal(tryAcquireSlot(suitePaths(old), { pid: OLD_PID, alive: (p) => p === process.pid || p === OLD_PID }), null, "old code sees a live holder");
  finishSlot(paths, slot, { tests: 1, pass: 1, fail: 0 });
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(paths.legacyLock), false, "the mirror is released with the slot");
  assert.equal(JSON.parse(readFileSync(paths.last, "utf8")).pass, 1);
  assert.ok(tryAcquireSlot(suitePaths(old), { pid: OLD_PID, alive: () => true }), "old code gets the slot afterwards");
});

test("cutover: a dead old-code holder's legacy lock is taken over and gets a died record there", posixOnly, (t) => {
  const { neu, old } = dirs(t);
  const oldPaths = suitePaths(old);
  assert.ok(tryAcquireSlot(oldPaths, { pid: DEAD_PID, agentId: "rn-old", full: true, alive: () => true }));
  const paths = suitePaths(neu, { legacyDir: old });
  const slot = tryAcquireSlot(paths);
  assert.ok(slot, "a dead legacy holder does not block");
  assert.equal(readLock(paths.legacyLock).pid, process.pid);
  const died = JSON.parse(readFileSync(oldPaths.last, "utf8"));
  assert.equal(died.died, true);
  assert.equal(died.pid, DEAD_PID);
  assert.equal(died.agentId, "rn-old");
  finishSlot(paths, slot);
});

test("cutover: an unusable legacy dir (over quota, unsafe) is skipped and the new lock alone stands", posixOnly, (t) => {
  const { base, neu } = dirs(t);
  // A legacy "dir" that is a file: like EDQUOT, the mirror cannot be made, and old code could not lock there either.
  const asFile = path.join(base, "file");
  writeFileSync(asFile, "x");
  const slot = tryAcquireSlot(suitePaths(neu, { legacyDir: asFile }));
  assert.ok(slot);
  assert.equal(slot.legacyLock, undefined);
  finishSlot(suitePaths(neu, { legacyDir: asFile }), slot);
  // Open mode: refused by checkTestLockDir, so skipped (never written through).
  const open = path.join(base, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  const s2 = tryAcquireSlot(suitePaths(neu, { legacyDir: open }));
  assert.ok(s2);
  assert.equal(existsSync(path.join(open, "vibesquad-npm-test.lock")), false, "nothing written into an unsafe legacy dir");
  // A write that fails mid-create (EDQUOT after O_EXCL) also reads as skipped.
  assert.equal(mirrorLegacyLock(path.join(base, "quota", "x.lock"), { ensureDir: () => { throw Object.assign(new Error("quota"), { code: "EDQUOT" }); } }), "skipped");
});

// Review H1: /tmp over its block quota lets open(wx) create the mirror and then fails the write (EDQUOT). That must read as
// "skipped" and leave nothing behind, or the empty lock / .steal guard blocks every new-code suite (1s, then 10s per guard).
const EDQUOT = () => Object.assign(new Error("EDQUOT: disk quota exceeded"), { code: "EDQUOT" });
const quotaFull = { write: () => { throw EDQUOT(); } };

test("cutover H1: a mirror write that fails after O_EXCL is skipped, leaves no empty lock, and the next suite mirrors at once", posixOnly, (t) => {
  const { neu, old: oldDir } = dirs(t);
  const file = path.join(oldDir, "vibesquad-npm-test.lock");
  assert.equal(mirrorLegacyLock(file, { body: { agentId: "rn-new" }, createOpts: quotaFull }), "skipped");
  assert.equal(existsSync(file), false, "no 0-byte mirror left in the legacy dir");
  const paths = suitePaths(neu, { legacyDir: oldDir });
  const slot = tryAcquireSlot(paths);
  assert.ok(slot, "the next suite is not refused by a ghost holder");
  assert.equal(slot.legacyLock, paths.legacyLock, "and mirrors normally once the write works");
  finishSlot(paths, slot);
});

test("cutover H1: a failed steal-guard write over a dead old holder leaves no .steal guard; the next caller takes over at once", posixOnly, (t) => {
  const { neu, old: oldDir } = dirs(t);
  const file = path.join(oldDir, "vibesquad-npm-test.lock");
  writeFileSync(file, JSON.stringify({ pid: DEAD_PID, startedAt: 1, agentId: "rn-old" }));
  assert.equal(mirrorLegacyLock(file, { createOpts: quotaFull }), "skipped");
  assert.equal(existsSync(`${file}.steal`), false, "no 0-byte guard left to block stealers for 10s");
  const paths = suitePaths(neu, { legacyDir: oldDir });
  const slot = tryAcquireSlot(paths);
  assert.ok(slot);
  assert.equal(readLock(file).pid, process.pid, "the dead holder was taken over");
  finishSlot(paths, slot);
});

test("cutover H1: a 0-byte mirror left by pre-fix code is taken over after the 1s mid-create grace, not held forever", posixOnly, (t) => {
  const { neu, old: oldDir } = dirs(t);
  const file = path.join(oldDir, "vibesquad-npm-test.lock");
  writeFileSync(file, "");
  const paths = suitePaths(neu, { legacyDir: oldDir });
  assert.equal(tryAcquireSlot(paths), null, "within 1s it may still be a holder mid-create");
  assert.equal(existsSync(paths.lock), false);
  const past = new Date(Date.now() - 2_000);
  utimesSync(file, past, past);
  const slot = tryAcquireSlot(paths);
  assert.ok(slot);
  assert.equal(readLock(file).pid, process.pid);
  finishSlot(paths, slot);
});

test("cutover: --queue waits on a live old-code holder, shows it, and takes the slot once it is released", posixOnly, async (t) => {
  const { neu, old: oldDir } = dirs(t);
  const oldPaths = suitePaths(oldDir);
  const alive = (pid) => pid === OLD_PID || pid === process.pid;
  assert.ok(tryAcquireSlot(oldPaths, { pid: OLD_PID, agentId: "rn-old", alive }));
  const paths = suitePaths(neu, { legacyDir: oldDir });
  const waits = [];
  const got = waitForSlot(paths, { alive, pollMs: 10, onWait: (w) => waits.push(w) });
  await sleep(100);
  assert.equal(waits[0]?.holder?.pid, OLD_PID, "the wait names the old-code holder");
  assert.equal(existsSync(paths.lock), false, "no new lock is held while waiting");
  rmSync(oldPaths.lock); // the old run finishes
  const slot = await got;
  assert.equal(readLock(paths.legacyLock).pid, process.pid, "and mirrors into the legacy dir");
  finishSlot(paths, slot);
});

// Real processes: old-code and new-code suites racing for the slot never overlap. "old" locks only the legacy dir
// (pre-1644 suitePaths(<tmp dir>)); "new" locks the new dir and mirrors.
const RACER = `
import { appendFileSync, closeSync, openSync, rmSync } from "node:fs";
import path from "node:path";
import { finishSlot, suitePaths, tryAcquireSlot } from ${JSON.stringify(href("scripts", "suite-lock.mjs"))};
const { NEW, OLD, KIND, NAME, SHARED } = process.env;
const paths = KIND === "old" ? suitePaths(OLD) : suitePaths(NEW, { legacyDir: OLD });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 3; i++) {
  let slot;
  while (!(slot = tryAcquireSlot(paths))) await sleep(Math.random() * 5);
  const occupied = path.join(SHARED, "occupied");
  try { closeSync(openSync(occupied, "wx")); } catch { appendFileSync(path.join(SHARED, "log"), "OVERLAP " + NAME + "\\n"); }
  appendFileSync(path.join(SHARED, "log"), "enter " + NAME + "\\n");
  await sleep(15);
  rmSync(occupied, { force: true });
  finishSlot(paths, slot);
}
`;

test("cutover: racing old-code and new-code suites never hold the slot at once", { ...posixOnly, timeout: 60000 }, async (t) => {
  const { base, neu, old: oldDir } = dirs(t);
  const kids = ["old", "new", "old", "new", "old", "new"].map((kind, i) =>
    spawn(process.execPath, ["--input-type=module", "-e", RACER], { env: cleanEnv({ NEW: neu, OLD: oldDir, KIND: kind, NAME: `${kind}${i}`, SHARED: base }), stdio: ["ignore", "ignore", "pipe"] }),
  );
  const codes = await Promise.all(kids.map((c) => new Promise((r) => { let err = ""; c.stderr.on("data", (d) => (err += d)); c.on("exit", (code) => r({ code, err })); })));
  for (const c of codes) assert.equal(c.code, 0, c.err);
  const log = readFileSync(path.join(base, "log"), "utf8");
  assert.equal(log.match(/^enter /gm).length, 18);
  assert.doesNotMatch(log, /OVERLAP/);
});

// ---------------------------------------------------------------------------
// Cutover: the slot pools, and the watcher
// ---------------------------------------------------------------------------

test("cutover pools: a live old-code holder of slot i makes new code take another index; the mirror is beaten and released", posixOnly, (t) => {
  const { neu, old: oldDir } = dirs(t);
  const alive = (pid) => pid === OLD_PID || pid === process.pid;
  const oldPaths = poolPaths("godot", oldDir); // pre-1644 `vs slot run`
  const old0 = tryAcquirePoolSlot(oldPaths, { max: 2, pid: OLD_PID, alive });
  assert.equal(old0.index, 0);
  const paths = poolPaths("godot", neu, { legacyDir: oldDir });
  const slot = tryAcquirePoolSlot(paths, { max: 2, alive });
  assert.equal(slot.index, 1, "index 0 is the old holder's");
  assert.equal(existsSync(paths.slot(0)), false, "the new slot 0 was given back");
  assert.equal(slot.legacyFile, paths.legacySlot(1));
  assert.equal(readLock(paths.legacySlot(1)).pid, process.pid);
  assert.equal(tryAcquirePoolSlot(paths, { max: 2, pid: process.pid + 1, alive: () => true }), null, "max 2 is full across old and new");
  assert.equal(tryAcquirePoolSlot(oldPaths, { max: 2, pid: OLD_PID + 1, alive: () => true }), null, "old code sees the mirror too");
  const past = new Date(Date.now() - 60_000);
  utimesSync(slot.legacyFile, past, past);
  assert.equal(beatPoolSlot(slot), true);
  assert.ok(Date.now() - statSync(slot.legacyFile).mtimeMs < 5_000, "the beat refreshes the mirror, so old code does not reclaim it as stale");
  releasePoolSlot(slot);
  assert.equal(existsSync(slot.file), false);
  assert.equal(existsSync(slot.legacyFile), false);
});

// Review M1: the holders list (reservation math, busy counts, `vs slot status`, `vs remote` busy lines) includes live
// old-code holders in the legacy dir, so a reserved pool is not over-given and status does not read idle.
test("cutover pools M1: poolHolders and poolStatus include live old-code holders; a mirror is not counted twice", posixOnly, (t) => {
  const { neu, old: oldDir } = dirs(t);
  const alive = (pid) => pid === OLD_PID || pid === process.pid;
  const old0 = tryAcquirePoolSlot(poolPaths("godot", oldDir), { max: 3, pid: OLD_PID, alive, squad: "other" });
  assert.equal(old0.index, 0);
  const paths = poolPaths("godot", neu, { legacyDir: oldDir });
  const seen = poolHolders(paths, { alive });
  assert.deepEqual(seen.map((h) => [h.index, h.pid, h.fresh, h.legacy]), [[0, OLD_PID, true, true]]);
  const slot = tryAcquirePoolSlot(paths, { max: 3, alive });
  assert.equal(slot.index, 1);
  assert.deepEqual(poolHolders(paths, { alive }).map((h) => [h.index, h.pid, !!h.legacy]), [[0, OLD_PID, true], [1, process.pid, false]], "slot 1's mirror is not a second holder");
  const st = poolStatus("godot", { dir: neu, legacyDir: oldDir, max: 3, alive });
  assert.equal(st.holders.filter((h) => h.fresh).length, 2);
  assert.equal(poolStatus("godot", { dir: neu, max: 3, alive }).holders.length, 1, "an explicit dir alone reads only that dir");
  releasePoolSlot(slot);
});

test("cutover pools M1: a reservation counts an old-code holder of the shared slot (godot 3, efi:2)", posixOnly, (t) => {
  const { neu, old: oldDir } = dirs(t);
  const alive = (pid) => pid === OLD_PID || pid === process.pid || pid === process.pid + 1;
  assert.ok(tryAcquirePoolSlot(poolPaths("godot", oldDir), { max: 3, pid: OLD_PID, alive, squad: "other" }), "an old-code non-efi run holds the shared slot");
  const paths = poolPaths("godot", neu, { legacyDir: oldDir });
  const reserve = { efi: 2 };
  assert.equal(tryClaimPoolSlot(paths, { max: 3, reserve, squad: "other", alive }), null, "a second non-efi run would eat efi's reservation");
  const efi = tryClaimPoolSlot(paths, { max: 3, reserve, squad: "efi", alive });
  assert.ok(efi, "efi still gets its reserved slot");
  releasePoolSlot(efi);
});

test("cutover L1: slotHolder does not read a legacy lock from an unsafe dir", posixOnly, (t) => {
  const { neu, old: oldDir } = dirs(t);
  writeFileSync(path.join(oldDir, "vibesquad-npm-test.lock"), JSON.stringify({ pid: OLD_PID, startedAt: 1, agentId: "rn-forged" }));
  const paths = suitePaths(neu, { legacyDir: oldDir });
  assert.equal(slotHolder(paths)?.pid, OLD_PID, "a private legacy dir is read");
  chmodSync(oldDir, 0o777);
  assert.equal(slotHolder(paths), null, "an open legacy dir is not");
  chmodSync(oldDir, 0o700);
});

test("cutover watcher: newerSuite takes the later record per field; the primary wins a tie", () => {
  const a = { agentId: "rn-a", startedAt: 1000 };
  const b = { agentId: "rn-b", startedAt: "1970-01-01T00:00:02.000Z" };
  assert.deepEqual(newerSuite({ result: a, lock: null }, { result: b, lock: a }), { result: b, full: null, lock: a });
  assert.deepEqual(newerSuite({ result: b }, { result: a }), { result: b, full: null, lock: null });
  assert.deepEqual(newerSuite({ result: a }, {}), { result: a, full: null, lock: null });
  assert.deepEqual(newerSuite({}, { lock: { ...a } }), { result: null, full: null, lock: { ...a } });
  const tie = { agentId: "rn-mirror", startedAt: 1000 };
  assert.equal(newerSuite({ lock: a }, { lock: tie }).lock, a, "a mirror with the same startedAt reads as the primary");
  assert.equal(newerSuite({ full: a }, { full: b }).full, b, "idea-3088: the kept full-suite record is picked per field too");
});

test("cutover watcher: a suite result only in the legacy dir (old-code run) satisfies a suite item; an unsafe legacy dir does not", posixOnly, async (t) => {
  const { createWatchEngine, addWatch, SUITE_RESULT_FILE } = await import("../server/watch-sets.mjs");
  const { base, neu, old: oldDir } = dirs(t);
  const home = path.join(base, "home");
  mkdirSync(home);
  const T0 = Date.parse("2026-12-06T12:00:00.000Z");
  const rec = { agentId: "rn-runner", pid: 111, startedAt: T0 + 1000, full: true, files: [], finishedAt: T0 + 2000, tests: 5, pass: 5, fail: 0, failingFiles: [] };
  writeFileSync(path.join(oldDir, SUITE_RESULT_FILE), JSON.stringify(rec));
  const a = addWatch({ owner: "lead-1", items: [{ kind: "suite", ref: "rn-runner" }] }, { home, now: T0 });
  const delivered = [];
  const mk = (opts) => {
    const engine = createWatchEngine({ home, now: () => T0 + 3000, alive: () => true, deliver: (d) => { delivered.push(d); engine.markAttempted([d.key], d.owner); }, retryMs: 0, ...opts });
    engine.start();
    return engine;
  };
  const noLegacy = mk({ tmpdir: neu });
  await noLegacy.tick();
  assert.notEqual(noLegacy.get(a.id).items[0].state, "done", "an explicit tmpdir reads only that dir");
  noLegacy.stop?.();
  chmodSync(oldDir, 0o777);
  const unsafe = mk({ tmpdir: neu, legacyTmpdir: oldDir });
  await unsafe.tick();
  assert.notEqual(unsafe.get(a.id).items[0].state, "done", "an open legacy dir is not read");
  unsafe.stop?.();
  chmodSync(oldDir, 0o700);
  const engine = mk({ tmpdir: neu, legacyTmpdir: oldDir });
  await engine.tick();
  assert.equal(engine.get(a.id).items[0].state, "done");
  assert.match(delivered.at(-1)?.text ?? "", /PASS 5\/5 pass/);
  engine.stop?.();
});

test("no second hard-coded lock dir: only cli/fifo-queue.mjs names vibesquad-test-lock", () => {
  const r = spawnSync("git", ["grep", "-l", "vibesquad-test-lock", "--", "cli", "scripts", "server", "runner", "docs", ":(exclude)docs/releases"], { cwd: root, encoding: "utf8" });
  const files = r.stdout.split("\n").filter(Boolean);
  assert.deepEqual(files, ["cli/fifo-queue.mjs"]);
  const watch = readFileSync(path.join(root, "server", "watch-sets.mjs"), "utf8");
  assert.match(watch, /tmpdir \?\? testLockDir\(\)/);
  assert.match(watch, /legacyTmpdir = tmpdir === undefined \? legacyTestLockDir\(\) : null/);
});
