// The `npm test` slot (scripts/run-tests.mjs + scripts/suite-lock.mjs + runner/lock.mjs acquireStartLock): mutual
// exclusion under racing acquirers and stealers, FIFO --queue, died records for crashed holders, crashed waiters skipped,
// and a normal run leaving no lock/queue behind. Every test uses its own VIBESQUAD_TEST_LOCK_DIR, never the real slot.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callerAgentId, classifyTestRun, computeTestConcurrency, finishSlot, readLast, recordDied, readQueue, SMALL_MAX_FILES, SMALL_SLOT_MAX, smallLockPath, smallQueuePaths, smallSlotHolders, suitePaths, tryAcquireSlot, tryAcquireSmallSlot, waitForSlot, waitForSmallSlot } from "../scripts/suite-lock.mjs";
import { acquireStartLock, readLock } from "../runner/lock.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUITE_LOCK = pathToFileURL(path.join(root, "scripts", "suite-lock.mjs")).href;
const DEAD_PID = 2147483646;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vs-suite-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!("VS_AGENT_ID" in extra)) delete env.VS_AGENT_ID;
  delete env.PASEO_AGENT_ID;
  delete env.NODE_TEST_CONTEXT; // set by our own runner; a nested node --test would skip its files
  return env;
}

// A child that takes the slot (mode try | spin | queue), records enter/exit in <dir>/log, and holds it for HOLD ms
// (or until killed when HOLD=forever). A second holder inside the critical section logs OVERLAP.
const WORKER = `
import { appendFileSync, closeSync, openSync, rmSync } from "node:fs";
import path from "node:path";
import { finishSlot, suitePaths, tryAcquireSlot, waitForSlot } from ${JSON.stringify(SUITE_LOCK)};
const { DIR, MODE, HOLD, NAME } = process.env;
const paths = suitePaths(DIR);
const log = (s) => appendFileSync(path.join(DIR, "log"), s + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let slot;
if (MODE === "queue") slot = await waitForSlot(paths, { pollMs: 20, onWait: (w) => console.log("wait " + w.position) });
else if (MODE === "spin") while (!(slot = tryAcquireSlot(paths))) await sleep(Math.random() * 5);
else if (!(slot = tryAcquireSlot(paths))) { console.log("refused"); process.exit(3); }
const occupied = path.join(DIR, "occupied");
try { closeSync(openSync(occupied, "wx")); } catch { log("OVERLAP " + NAME); }
log("enter " + NAME);
console.log("acquired " + slot.startedAt);
if (HOLD === "forever") setInterval(() => {}, 1000);
else {
  await sleep(Number(HOLD));
  rmSync(occupied, { force: true });
  log("exit " + NAME);
  finishSlot(paths, slot, { tests: 1, pass: 1, fail: 0, failingFiles: [] });
}
`;

function worker(dir, mode, { hold = 30, name = mode, env = {} } = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", WORKER], {
    env: cleanEnv({ DIR: dir, MODE: mode, HOLD: String(hold), NAME: name, ...env }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.out = "";
  child.stdout.on("data", (d) => (child.out += d));
  child.stderr.on("data", (d) => (child.out += d));
  child.exited = new Promise((r) => child.on("exit", (code) => r(code)));
  return child;
}

async function until(pred, what, ms = 15000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const logLines = (dir) => (existsSync(path.join(dir, "log")) ? readFileSync(path.join(dir, "log"), "utf8").trim().split("\n") : []);

test("callerAgentId reads VS_AGENT_ID, then PASEO_AGENT_ID, else null", () => {
  assert.equal(callerAgentId({ VS_AGENT_ID: "a1", PASEO_AGENT_ID: "p1" }), "a1");
  assert.equal(callerAgentId({ PASEO_AGENT_ID: "p1" }), "p1");
  assert.equal(callerAgentId({}), null);
  assert.equal(callerAgentId({ VS_AGENT_ID: "  " }), null);
});

test("lock body is {pid, agentId, startedAt, full, files}; a live holder refuses a second acquirer; finish records and releases", (t) => {
  const paths = suitePaths(tmp(t));
  const slot = tryAcquireSlot(paths, { agentId: "agent-a", full: true, files: [] });
  assert.ok(slot);
  const body = readLock(paths.lock);
  assert.equal(body.pid, process.pid);
  assert.equal(body.agentId, "agent-a");
  assert.equal(body.startedAt, slot.startedAt);
  assert.equal(body.full, true);
  assert.deepEqual(body.files, []);
  assert.equal(tryAcquireSlot(paths, { agentId: "agent-b" }), null, "fresh live lock blocks");
  finishSlot(paths, slot, { tests: 4, pass: 3, fail: 1, failingFiles: ["test/x.test.mjs"] });
  assert.equal(existsSync(paths.lock), false);
  const last = readLast(paths);
  assert.deepEqual(
    { ...last, finishedAt: typeof last.finishedAt },
    { agentId: "agent-a", pid: process.pid, startedAt: slot.startedAt, finishedAt: "number", full: true, files: [], tests: 4, pass: 3, fail: 1, failingFiles: ["test/x.test.mjs"] },
  );
  assert.deepEqual(readdirSync(paths.dir).sort(), ["vibesquad-npm-test-last-full.json", "vibesquad-npm-test-last.json"], "no tmp or guard files left behind");
});

test("racing stealers of a dead holder never both hold the lock (steal guard)", { timeout: 60000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  writeFileSync(paths.lock, JSON.stringify({ pid: DEAD_PID, agentId: "ghost", startedAt: 1 }));
  const kids = Array.from({ length: 8 }, (_, i) => worker(dir, "spin", { name: `s${i}`, hold: 25 }));
  const codes = await Promise.all(kids.map((k) => k.exited));
  assert.deepEqual(codes, kids.map(() => 0), kids.map((k) => k.out).join("\n"));
  const lines = logLines(dir);
  assert.deepEqual(lines.filter((l) => l.startsWith("OVERLAP")), []);
  assert.equal(lines.filter((l) => l.startsWith("enter")).length, 8);
  // enter/exit strictly alternate: nobody entered while another was inside
  lines.forEach((l, i) => assert.equal(l.split(" ")[0], i % 2 ? "exit" : "enter", lines.join("\n")));
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(`${paths.lock}.steal`), false);
});

test("steal guard: a stealer that judged the dead holder before another stealer won does not delete the winner's lock", (t) => {
  // Deterministic interleaving of the race above: B reads the dead holder, then (inside B's liveness check) A steals it and
  // creates its own lock. An unguarded check-then-rm would now delete A's live lock and let B in too.
  const file = path.join(tmp(t), "x.lock");
  writeFileSync(file, JSON.stringify({ pid: DEAD_PID, startedAt: 1 }));
  const A = 111, B = 222;
  let raced = false;
  const alive = (pid) => {
    if (pid === DEAD_PID && !raced) {
      raced = true;
      assert.equal(acquireStartLock(file, { pid: A, alive: (p) => p === A }), true, "A steals first");
    }
    return pid === A;
  };
  assert.equal(acquireStartLock(file, { pid: B, alive }), false, "B must not also hold the lock");
  assert.equal(readLock(file).pid, A);
  assert.equal(existsSync(`${file}.steal`), false);
});

test("steal guard: a fresh guard blocks the steal; an orphaned one is cleared", (t) => {
  const file = path.join(tmp(t), "x.lock");
  writeFileSync(file, JSON.stringify({ pid: DEAD_PID, startedAt: 1 }));
  writeFileSync(`${file}.steal`, JSON.stringify({ pid: DEAD_PID, startedAt: 1 }));
  assert.equal(acquireStartLock(file), false, "another stealer is mid-steal");
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${file}.steal`, old, old);
  assert.equal(acquireStartLock(file), true, "orphaned guard cleared, dead holder stolen");
  assert.equal(readLock(file).pid, process.pid);
  assert.equal(existsSync(`${file}.steal`), false);
});

test("steal guard: clearing an orphaned guard and stealing happen in one attempt, even when attempts are tight", (t) => {
  // Before: the orphan removal returned early and used up an attempt, so orphan + any transient miss exhausted all 3.
  const file = path.join(tmp(t), "x.lock");
  writeFileSync(file, JSON.stringify({ pid: DEAD_PID, startedAt: 1 }));
  writeFileSync(`${file}.steal`, JSON.stringify({ pid: DEAD_PID, startedAt: 1 }));
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${file}.steal`, old, old);
  let judged = 0;
  assert.equal(acquireStartLock(file, { alive: (p) => (judged++, p === process.pid) }), true);
  assert.equal(readLock(file).pid, process.pid);
  assert.equal(existsSync(`${file}.steal`), false);
  // One liveness judgment of the holder (no onSteal, so no reason check). The early-return version needed a second round.
  assert.equal(judged, 1, `orphan cleared and holder stolen in the first attempt (judged=${judged})`);
});

test("concurrent --queue waiters are served one at a time and leave no lock or queue file", { timeout: 60000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const kids = Array.from({ length: 6 }, (_, i) => worker(dir, "queue", { name: `q${i}`, hold: 25 }));
  const codes = await Promise.all(kids.map((k) => k.exited));
  assert.deepEqual(codes, kids.map(() => 0), kids.map((k) => k.out).join("\n"));
  const lines = logLines(dir);
  assert.deepEqual(lines.filter((l) => l.startsWith("OVERLAP")), []);
  assert.equal(lines.filter((l) => l.startsWith("enter")).length, 6);
  lines.forEach((l, i) => assert.equal(l.split(" ")[0], i % 2 ? "exit" : "enter", lines.join("\n")));
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(paths.queue), false, "the last claimer compacts the queue");
});

test("--queue is FIFO: waiters get the slot in arrival order", { timeout: 60000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const held = tryAcquireSlot(paths, { agentId: "holder" });
  assert.ok(held);
  const kids = [];
  for (const [i, name] of ["first", "second", "third"].entries()) {
    const k = worker(dir, "queue", { name, hold: 20 });
    kids.push(k);
    await until(() => k.out.includes(`wait ${i + 1}`), `${name} at #${i + 1}`);
  }
  finishSlot(paths, held);
  await Promise.all(kids.map((k) => k.exited));
  assert.deepEqual(logLines(dir).filter((l) => l.startsWith("enter")), ["enter first", "enter second", "enter third"]);
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(paths.queue), false);
});

test("a crashed holder is stolen and gets a died record", { timeout: 30000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const k = worker(dir, "try", { hold: "forever", env: { VS_AGENT_ID: "agent-crash" } });
  await until(() => k.out.includes("acquired"), "holder acquired");
  const startedAt = Number(/acquired (\d+)/.exec(k.out)[1]);
  assert.equal(tryAcquireSlot(paths), null, "live holder blocks");
  k.kill("SIGKILL");
  await k.exited;
  const slot = tryAcquireSlot(paths, { agentId: "agent-next" });
  assert.ok(slot, "dead holder's lock taken over");
  const crashed = readLast(paths);
  assert.equal(typeof crashed.diedAt, "number");
  assert.deepEqual({ ...crashed, diedAt: undefined }, { agentId: "agent-crash", pid: k.pid, startedAt, diedAt: undefined, full: false, files: [], died: true });
  assert.equal(readLock(paths.lock).agentId, "agent-next");
  finishSlot(paths, slot, { tests: 1, pass: 1, fail: 0 });
  assert.equal(readLast(paths).agentId, "agent-next");
  assert.equal(readLast(paths).died, undefined);
});

test("a holder that wrote its own result before dying gets no died record", (t) => {
  const paths = suitePaths(tmp(t));
  const result = { agentId: "agent-x", pid: DEAD_PID, startedAt: 5, finishedAt: 9, tests: 3, pass: 3, fail: 0, failingFiles: [] };
  writeFileSync(paths.lock, JSON.stringify({ pid: DEAD_PID, agentId: "agent-x", startedAt: 5 }));
  writeFileSync(paths.last, JSON.stringify(result));
  const slot = tryAcquireSlot(paths);
  assert.ok(slot);
  assert.deepEqual(readLast(paths), result);
  finishSlot(paths, slot);
});

test("a live holder past the 2h stale age is taken over with a died record (reason stale)", (t) => {
  const paths = suitePaths(tmp(t));
  writeFileSync(paths.lock, JSON.stringify({ pid: DEAD_PID, agentId: "agent-stuck", startedAt: 7, full: true, files: [] }));
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  utimesSync(paths.lock, old, old);
  const slot = tryAcquireSlot(paths, { alive: () => true });
  assert.ok(slot);
  assert.deepEqual({ ...readLast(paths), diedAt: undefined }, { agentId: "agent-stuck", pid: DEAD_PID, startedAt: 7, diedAt: undefined, full: true, files: [], died: true, reason: "stale" }, "a died full run stays marked full");
  finishSlot(paths, slot);
});

test("a crashed queued waiter does not block the waiters behind it", { timeout: 30000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const held = tryAcquireSlot(paths, { agentId: "holder" });
  const a = worker(dir, "queue", { name: "a" });
  await until(() => a.out.includes("wait 1"), "a at #1");
  const b = worker(dir, "queue", { name: "b" });
  await until(() => b.out.includes("wait 2"), "b at #2");
  a.kill("SIGKILL");
  await a.exited;
  await until(() => b.out.includes("wait 1"), "b moves up to #1 past the dead waiter");
  finishSlot(paths, held);
  assert.equal(await b.exited, 0, b.out);
  assert.deepEqual(logLines(dir).filter((l) => l.startsWith("enter")), ["enter b"]);
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(paths.queue), false);
});

test("readQueue folds join/beat/done and skips dead pids and silent waiters", (t) => {
  const paths = suitePaths(tmp(t));
  const now = 1_000_000;
  const lines = [
    { op: "join", id: "dead", pid: DEAD_PID, at: now },
    { op: "join", id: "silent", pid: process.pid, at: now - 200_000 },
    { op: "join", id: "beaten", pid: process.pid, at: now - 200_000 },
    { op: "beat", id: "beaten", at: now - 1000 },
    { op: "join", id: "gone", pid: process.pid, at: now },
    { op: "done", id: "gone" },
    { op: "join", id: "fresh", pid: process.pid, agentId: "ag", at: now },
  ];
  writeFileSync(paths.queue, lines.map((l) => JSON.stringify(l)).join("\n") + "\n{torn");
  const q = readQueue(paths, { now, beatStaleMs: 120_000 });
  assert.deepEqual(q.live.map((e) => e.id), ["beaten", "fresh"]);
  assert.deepEqual([...q.known].sort(), ["beaten", "dead", "fresh", "silent"]);
});

test("a waiter whose queue line was compacted away re-joins and still gets the slot", { timeout: 30000 }, async (t) => {
  const paths = suitePaths(tmp(t));
  const held = tryAcquireSlot(paths, { agentId: "holder" });
  let waits = 0;
  const waiting = waitForSlot(paths, { agentId: "w", pollMs: 20, onWait: () => waits++ });
  await until(() => waits > 0, "waiter queued");
  rmSync(paths.queue, { force: true });
  await until(() => readQueue(paths).live.length === 1, "waiter re-joined");
  finishSlot(paths, held);
  const slot = await waiting;
  assert.equal(readLock(paths.lock).agentId, "w");
  finishSlot(paths, slot);
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(paths.queue), false);
});

function suiteFiles(dir) {
  const pass = path.join(dir, "pass.test.mjs");
  const fail = path.join(dir, "fail.test.mjs");
  writeFileSync(pass, 'import test from "node:test";\ntest("ok case", () => {});\n');
  writeFileSync(fail, 'import test from "node:test";\ntest("bad case", () => { throw new Error("boom"); });\n');
  return { pass, fail };
}

const RUN_TESTS = path.join(root, "scripts", "run-tests.mjs");

test("run-tests.mjs: a normal run keeps the spec output, writes the last record, and leaves no lock", { timeout: 60000 }, (t) => {
  const dir = tmp(t);
  const { pass, fail } = suiteFiles(dir);
  // Use a glob pattern so the run takes the main suite slot (small-lane runs do not write the shared last record).
  const glob = path.join(dir, "*.test.mjs").split(path.sep).join("/");
  const r = spawnSync(process.execPath, [RUN_TESTS, glob], { cwd: root, env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir, VS_AGENT_ID: "agent-e2e" }), encoding: "utf8" });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /✔ ok case/);
  assert.match(r.stdout, /✖ bad case/);
  assert.match(r.stdout, /ℹ tests 2/);
  assert.doesNotMatch(r.stdout, /failingFiles/, "the summary reporter prints nothing");
  const last = JSON.parse(readFileSync(path.join(dir, "vibesquad-npm-test-last.json"), "utf8"));
  assert.equal(last.agentId, "agent-e2e");
  assert.equal(last.pid, r.pid);
  assert.ok(last.startedAt <= last.finishedAt);
  assert.deepEqual([last.tests, last.pass, last.fail], [2, 1, 1]);
  assert.deepEqual(last.failingFiles, [path.relative(root, fail).split(path.sep).join("/")]);
  assert.equal(last.full, false, "file args = a partial run");
  assert.deepEqual(last.files, [glob]);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("vibesquad-")), ["vibesquad-npm-test-last.json"], "no lock, queue or summary left");
});

test("run-tests.mjs: a non-zero exit with no counted failure records fail >= 1, never a silent pass", { timeout: 60000 }, (t) => {
  const dir = tmp(t);
  // > SMALL_MAX_FILES puts the run on the main suite slot so it writes the shared last record.
  const missing = Array.from({ length: SMALL_MAX_FILES + 1 }, (_, i) => path.join(dir, `missing-${i}.test.mjs`));
  const r = spawnSync(process.execPath, [RUN_TESTS, ...missing], { cwd: root, env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir }), encoding: "utf8" });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const last = JSON.parse(readFileSync(path.join(dir, "vibesquad-npm-test-last.json"), "utf8"));
  assert.ok(last.fail >= 1, JSON.stringify(last));
  assert.equal(last.exitCode, 1);
  assert.equal(last.incomplete, true);
  assert.equal(existsSync(path.join(dir, "vibesquad-npm-test.lock")), false);
});

test("run-tests.mjs: without --queue a held full slot refuses non-small runs; with --queue they wait and then run", { timeout: 60000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const { pass } = suiteFiles(dir);
  // 5 files (> SMALL_MAX_FILES) is classified as a non-small run and uses the full-suite slot.
  const many = Array.from({ length: SMALL_MAX_FILES + 1 }, (_, i) => {
    const f = path.join(dir, `many-${i}.test.mjs`);
    writeFileSync(f, 'import test from "node:test";\ntest("ok", () => {});\n');
    return f;
  });
  const env = cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir });
  const held = tryAcquireSlot(paths, { agentId: "holder" });
  const refused = spawnSync(process.execPath, [RUN_TESTS, ...many], { cwd: root, env, encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /npm test refused: another suite is running \(pid \d+, agent holder/);
  assert.equal(readLock(paths.lock).agentId, "holder");

  // idea-3534: a single-file run uses the small lane and runs immediately even while the full slot is held.
  const solo = spawnSync(process.execPath, [RUN_TESTS, "--queue", pass], { cwd: root, env, encoding: "utf8" });
  assert.equal(solo.status, 0, solo.stdout + solo.stderr);
  assert.match(solo.stdout, /ℹ pass 1/);
  assert.equal(readLock(paths.lock).agentId, "holder", "full slot holder untouched by small run");

  const q = spawn(process.execPath, [RUN_TESTS, "--queue", ...many], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  q.stdout.on("data", (d) => (out += d));
  q.stderr.on("data", (d) => (out += d));
  const code = new Promise((r) => q.on("exit", r));
  await until(() => out.includes("npm test queued: #1 of 1"), "queued position printed");
  finishSlot(paths, held);
  assert.equal(await code, 0, out);
  assert.match(out, new RegExp(`ℹ pass ${many.length}`));
  const last = readLast(paths);
  assert.deepEqual([last.agentId, last.tests, last.pass, last.fail, last.failingFiles, last.full, last.files], [null, many.length, many.length, 0, [], false, many], "--queue is not a file arg");
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(paths.queue), false);
});

test("idea-3534: classifyTestRun only allows 1..SMALL_MAX_FILES explicit test files into the small lane", (t) => {
  const dir = tmp(t);
  const f = (n) => path.join(dir, n);
  mkdirSync(f("subdir"));
  mkdirSync(f("sneaky.test.mjs")); // directory named like a test file
  const opts = { root: dir };

  assert.deepEqual(classifyTestRun([], opts).full, true);
  assert.equal(classifyTestRun([], opts).small, false);
  assert.equal(classifyTestRun(["a.test.mjs"], opts).small, true);
  assert.equal(classifyTestRun(["a.test.mjs", "b.test.ts", "c.spec.mjs", "d.fixture.mjs"], opts).small, true);
  assert.equal(classifyTestRun(["a.test.mjs", "b.test.mjs", "c.test.mjs", "d.test.mjs", "e.test.mjs"], opts).small, false, "more than SMALL_MAX_FILES");
  for (const bad of [
    "test/*.test.mjs",
    "test/a?.test.mjs",
    "test/[ab].test.mjs",
    "test/{a,b}.test.mjs",
    "subdir",
    "subdir/",
    ".",
    "sneaky.test.mjs",
    "--test-name-pattern=foo",
    "--shard=1/2",
    "scripts/run-tests.mjs",
    "",
    "   ",
  ]) {
    const c = classifyTestRun([bad], opts);
    assert.equal(c.small, false, `expected ${JSON.stringify(bad)} not to be small`);
    assert.equal(c.full, false);
  }
  assert.equal(classifyTestRun([f("missing.test.mjs")], opts).small, true, "single missing test file fails fast in small lane");
});

test("w17 M1: computeTestConcurrency lowers full-suite concurrency while small slots are busy", () => {
  assert.equal(computeTestConcurrency({ env: {}, cpus: 20, small: false, busySmallSlots: 0 }), 8);
  assert.equal(computeTestConcurrency({ env: {}, cpus: 20, small: false, busySmallSlots: 1 }), 6);
  assert.equal(computeTestConcurrency({ env: {}, cpus: 20, small: false, busySmallSlots: 2 }), 4);
  assert.equal(computeTestConcurrency({ env: {}, cpus: 20, small: false, busySmallSlots: 4 }), 2);
  assert.equal(computeTestConcurrency({ env: {}, cpus: 2, small: false, busySmallSlots: 2 }), 1);
  assert.equal(computeTestConcurrency({ env: {}, cpus: 20, small: true, busySmallSlots: 2 }), 2);
  assert.equal(computeTestConcurrency({ env: { VS_TEST_CONCURRENCY: "5" }, cpus: 20, small: false, busySmallSlots: 2 }), 5);
});

test("idea-3534: small lane allows SMALL_SLOT_MAX concurrent runs, refuses/queues the next, and leaves full slot untouched", { timeout: 60000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const { pass } = suiteFiles(dir);
  const env = cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir });
  const full = tryAcquireSlot(paths, { agentId: "full-holder", full: true });
  const s0 = tryAcquireSmallSlot(paths, { agentId: "s0", files: ["a.test.mjs"] });
  const s1 = tryAcquireSmallSlot(paths, { agentId: "s1", files: ["b.test.mjs"] });
  assert.ok(full && s0 && s1);
  assert.equal(SMALL_SLOT_MAX, 2);
  assert.equal(tryAcquireSmallSlot(paths, { agentId: "s2", files: ["c.test.mjs"] }), null, "3rd small slot refused");

  const refused = spawnSync(process.execPath, [RUN_TESTS, pass], { cwd: root, env, encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /npm test refused: all 2 small-run slots are busy/);

  const q = spawn(process.execPath, [RUN_TESTS, "--queue", pass], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  q.stdout.on("data", (d) => (out += d));
  q.stderr.on("data", (d) => (out += d));
  const code = new Promise((r) => q.on("exit", r));
  await until(() => out.includes("npm test queued (small lane): #1 of 1"), "small-lane queue position printed");
  finishSlot(paths, s0);
  assert.equal(await code, 0, out);
  assert.match(out, /ℹ pass 1/);
  finishSlot(paths, s1);
  assert.equal(readLock(paths.lock).agentId, "full-holder", "full slot untouched");
  assert.equal(existsSync(smallLockPath(paths, 0)), false);
  assert.equal(existsSync(smallLockPath(paths, 1)), false);
  assert.equal(existsSync(smallQueuePaths(paths).queue), false);
  finishSlot(paths, full);
});

test("idea-3534: a crashed or stale small-slot holder is reclaimed without clobbering a full-suite last record or racing stealers", { timeout: 30000 }, async (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const fullResult = { agentId: "full-run", pid: DEAD_PID, startedAt: 100, finishedAt: 200, full: true, files: [], tests: 10, pass: 10, fail: 0, failingFiles: [] };
  writeFileSync(paths.last, JSON.stringify(fullResult));

  // Dead holder in slot 0, stale live holder in slot 1.
  writeFileSync(smallLockPath(paths, 0), JSON.stringify({ pid: DEAD_PID, agentId: "dead-s0", startedAt: 1, full: false, lane: "small", slotIndex: 0, files: ["a.test.mjs"] }));
  writeFileSync(smallLockPath(paths, 1), JSON.stringify({ pid: process.pid, agentId: "stale-s1", startedAt: 2, full: false, lane: "small", slotIndex: 1, files: ["b.test.mjs"] }));
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  utimesSync(smallLockPath(paths, 1), old, old);

  const stolen = [];
  const next0 = tryAcquireSmallSlot(paths, { agentId: "new-s0", files: ["c.test.mjs"], onSteal: (old, reason, idx) => stolen.push({ pid: old.pid, reason, idx }) });
  const next1 = tryAcquireSmallSlot(paths, { agentId: "new-s1", files: ["d.test.mjs"], onSteal: (old, reason, idx) => stolen.push({ pid: old.pid, reason, idx }) });
  assert.ok(next0 && next1);
  assert.deepEqual(stolen, [
    { pid: DEAD_PID, reason: "dead", idx: 0 },
    { pid: process.pid, reason: "stale", idx: 1 },
  ]);
  assert.deepEqual(readLast(paths), fullResult, "stealing dead/stale small slots must not clobber full-suite last record");
  assert.equal(smallSlotHolders(paths).filter((h) => h.fresh).length, 2);
  finishSlot(paths, next0);
  finishSlot(paths, next1);

  // Dead small-slot queued waiter is skipped and does not block waiters behind it.
  const hold0 = tryAcquireSmallSlot(paths, { max: 1, agentId: "h0" });
  const qp = smallQueuePaths(paths);
  const now = Date.now();
  writeFileSync(qp.queue, [
    JSON.stringify({ op: "join", id: "dead-w", pid: DEAD_PID, agentId: "ghost", at: now }),
  ].join("\n") + "\n");
  const waiting = waitForSmallSlot(paths, { max: 1, agentId: "live-w", pollMs: 20 });
  await sleep(40);
  finishSlot(paths, hold0);
  const won = await waiting;
  assert.equal(won.agentId, "live-w");
  finishSlot(paths, won);
  assert.equal(existsSync(smallLockPath(paths, 0)), false);
  assert.equal(existsSync(qp.queue), false);

  // Racing stealers of a dead small-slot holder never both hold slot 0.
  writeFileSync(smallLockPath(paths, 0), JSON.stringify({ pid: DEAD_PID, agentId: "dead-race", startedAt: 1, full: false, lane: "small", slotIndex: 0 }));
  const A = 111, B = 222;
  let raced = false;
  const alive = (pid) => {
    if (pid === DEAD_PID && !raced) {
      raced = true;
      assert.ok(tryAcquireSmallSlot(paths, { max: 1, pid: A, agentId: "A", alive: (p) => p === A }), "A steals first");
    }
    return pid === A;
  };
  assert.equal(tryAcquireSmallSlot(paths, { max: 1, pid: B, agentId: "B", alive }), null, "B must not also hold slot 0");
  assert.equal(readLock(smallLockPath(paths, 0)).pid, A);
  assert.equal(existsSync(`${smallLockPath(paths, 0)}.steal`), false);
  rmSync(smallLockPath(paths, 0), { force: true });
});

test("M1 (idea-3534): a small-lane run finishing after a full-suite PASS does not overwrite the shared last record", { timeout: 60000 }, (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const { pass, fail } = suiteFiles(dir);

  // Full suite finishes with a PASS.
  const fullSlot = tryAcquireSlot(paths, { agentId: "full-lead", full: true, files: [] });
  assert.ok(fullSlot);
  finishSlot(paths, fullSlot, { tests: 100, pass: 100, fail: 0, failingFiles: [] });
  const expected = readLast(paths);
  assert.equal(expected.full, true);
  assert.equal(expected.fail, 0);
  assert.equal(expected.agentId, "full-lead");

  // Direct finishSlot on a small-lane slot leaves the shared record untouched and releases its own lock.
  const smallSlot = tryAcquireSmallSlot(paths, { agentId: "small-worker", files: [fail] });
  assert.ok(smallSlot);
  finishSlot(paths, smallSlot, { tests: 1, pass: 0, fail: 1, failingFiles: [fail] });
  assert.equal(existsSync(smallSlot.lockFile), false);
  assert.deepEqual(readLast(paths), expected, "small finishSlot must preserve full-suite PASS record");

  // End-to-end run-tests.mjs on the small lane also preserves the shared record (even when failing).
  const r = spawnSync(process.execPath, [RUN_TESTS, pass, fail], { cwd: root, env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir, VS_AGENT_ID: "small-e2e" }), encoding: "utf8" });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(readLast(paths), expected, "small run-tests.mjs must preserve full-suite PASS record");
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("vibesquad-")).sort(), ["vibesquad-npm-test-last-full.json", "vibesquad-npm-test-last.json"]);
});

// idea-309: a wedged file (test running, no events) is named, killed with its child process, and the run ends failed.
function hungFixture(dir, pidFile) {
  const hung = path.join(dir, "hung.test.mjs");
  writeFileSync(hung, `import test from "node:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
test("wedged", async () => {
  const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  await new Promise(() => {});
});
`);
  return hung;
}

test("run-tests.mjs: a hung test file is killed with its child after VS_TEST_FILE_TIMEOUT_MS, named on stderr, and the slot is freed", { timeout: 90000 }, (t) => {
  const dir = tmp(t);
  const pidFile = path.join(dir, "child.pid");
  const hung = path.join(dir, "hung.test.mjs");
  writeFileSync(hung, `import test from "node:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
test("wedged", async () => {
  const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  await new Promise(() => {});
});
`);
  const okFiles = Array.from({ length: SMALL_MAX_FILES }, (_, i) => {
    const f = path.join(dir, `ok-${i}.test.mjs`);
    writeFileSync(f, 'import test from "node:test";\ntest("ok", () => {});\n');
    return f;
  });
  const r = spawnSync(process.execPath, [RUN_TESTS, hung, ...okFiles], { cwd: root, env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir, VS_TEST_FILE_TIMEOUT_MS: "3000" }), encoding: "utf8", timeout: 80000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /TEST FILE TIMEOUT: .*hung\.test\.mjs/);
  const childPid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  try { process.kill(childPid, 0); } catch { alive = false; }
  assert.equal(alive, false, "the file's child process (stand-in for headless Edge) is killed");
  const last = JSON.parse(readFileSync(path.join(dir, "vibesquad-npm-test-last.json"), "utf8"));
  assert.ok(last.fail >= 1);
  assert.ok(last.failingFiles.some((f) => f.endsWith("hung.test.mjs")), JSON.stringify(last));
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("vibesquad-")), ["vibesquad-npm-test-last.json"]);
});

// The watchdog must not depend on how the file arg is spelled: a relative path (what `npm test -- test/x.test.mjs` passes,
// and a path whose reporter name differs from data.file) fires the same way. The fixture sits under the repo's tmp dir.
test("run-tests.mjs: the watchdog fires when the hung file is passed as a relative path", { timeout: 90000 }, (t) => {
  const dir = mkdtempSync(path.join(root, ".tmp-hang-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockDir = tmp(t);
  const pidFile = path.join(dir, "child.pid");
  const hung = hungFixture(dir, pidFile);
  const rel = path.relative(root, hung).split(path.sep).join("/");
  assert.ok(!path.isAbsolute(rel));
  const r = spawnSync(process.execPath, [RUN_TESTS, rel], { cwd: root, env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: lockDir, VS_TEST_FILE_TIMEOUT_MS: "3000" }), encoding: "utf8", timeout: 80000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /TEST FILE TIMEOUT: .*hung\.test\.mjs/);
  let alive = true;
  try { process.kill(Number(readFileSync(pidFile, "utf8")), 0); } catch { alive = false; }
  assert.equal(alive, false, "child killed");
});

test("run-tests.mjs: caps node --test file concurrency (idea-412); VS_TEST_CONCURRENCY=1 serialises files", { timeout: 60000 }, (t) => {
  const dir = tmp(t);
  const log = path.join(dir, "spans.log");
  const mk = (n) => {
    const f = path.join(dir, `span${n}.test.mjs`);
    writeFileSync(f, `import test from "node:test";\nimport { appendFileSync } from "node:fs";\ntest("s${n}", async () => { appendFileSync(${JSON.stringify(log)}, "start\\n"); await new Promise((r) => setTimeout(r, 600)); appendFileSync(${JSON.stringify(log)}, "end\\n"); });\n`);
    return f;
  };
  const files = [mk(1), mk(2), mk(3)];
  const r = spawnSync(process.execPath, [RUN_TESTS, ...files], { cwd: root, env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir, VS_TEST_CONCURRENCY: "1" }), encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(log, "utf8"), "start\nend\n".repeat(3), "one file at a time");
  const src = readFileSync(RUN_TESTS, "utf8");
  assert.match(src, /computeTestConcurrency\(/, "delegates concurrency cap to computeTestConcurrency");
  assert.equal(computeTestConcurrency({ env: {}, cpus: 20, small: false, busySmallSlots: 0 }), 8, "default cap is 8");
  assert.match(src, /--test-concurrency=\$\{testConcurrency\(\)\}/);
});

// Forge 11-23: the slot lived in os.tmpdir(), so callers with different TMPDIRs (runner shells' ~/.vibesquad/tmp, the forge unit's
// ~/.cache/vibesquad-tmp, a plain shell's /tmp) each got their own "machine-wide" lock, and the server's watcher read yet another
// last-run record. testLockDir() is fixed; only VIBESQUAD_TEST_LOCK_DIR moves it.
test("the suite slot, the slot pools and the watcher share one lock dir regardless of TMPDIR", async (t) => {
  const { testLockDir } = await import("../cli/fifo-queue.mjs");
  // idea-1644: off /tmp, under the passwd home's .cache (more cases: test/lock-dir-cutover.test.mjs).
  assert.equal(testLockDir({}, { platform: "linux", home: "/home/x" }), "/home/x/.cache/vibesquad-test-lock");
  assert.equal(testLockDir({ TMPDIR: "/home/x/.vibesquad/tmp" }, { platform: "darwin", home: "/Users/x" }), "/Users/x/.cache/vibesquad-test-lock");
  assert.equal(testLockDir({ LOCALAPPDATA: String.raw`C:\Users\x\AppData\Local`, TEMP: String.raw`D:\t` }, { platform: "win32", home: String.raw`C:\Users\x` }), String.raw`C:\Users\x\AppData\Local\vibesquad-test-lock`);
  assert.equal(testLockDir({}, { platform: "win32", home: String.raw`C:\Users\x` }), String.raw`C:\Users\x\AppData\Local\vibesquad-test-lock`);
  assert.equal(testLockDir({ VIBESQUAD_TEST_LOCK_DIR: "/srv/lk" }, { platform: "linux" }), "/srv/lk", "the env override still wins");
  assert.equal(testLockDir({ VIBESQUAD_TEST_LOCK_DIR: "  " }, { platform: "linux", home: "/home/x" }), "/home/x/.cache/vibesquad-test-lock", "blank override = default");

  // Real processes: two different TMPDIRs, no override -> the same lock, last-run record, pool lock and watcher dir.
  const a = tmp(t);
  const b = tmp(t);
  const probe = `
    const { suitePaths } = await import(${JSON.stringify(SUITE_LOCK)});
    const { poolPaths } = await import(${JSON.stringify(pathToFileURL(path.join(root, "cli", "slot-pool.mjs")).href)});
    const os = await import("node:os");
    const p = suitePaths();
    console.log(JSON.stringify({ tmp: os.tmpdir(), lock: p.lock, last: p.last, pool: poolPaths("godot").slot(0) }));`;
  const run = (tmpDir) => {
    const env = cleanEnv({ TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir });
    delete env.VIBESQUAD_TEST_LOCK_DIR;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const ra = run(a);
  const rb = run(b);
  assert.notEqual(ra.tmp, rb.tmp, "precondition: the two processes really see different temp dirs");
  assert.deepEqual({ lock: ra.lock, last: ra.last, pool: ra.pool }, { lock: rb.lock, last: rb.last, pool: rb.pool });
  const dir = testLockDir({});
  assert.equal(path.dirname(ra.lock), dir);
  assert.ok(!ra.lock.startsWith(a) && !ra.lock.startsWith(b), ra.lock);
  // The server's watcher reads the suite files from the same dir by default.
  const src = readFileSync(path.join(root, "server", "watch-sets.mjs"), "utf8");
  assert.match(src, /const td = tmpdir \?\? testLockDir\(\)/);
});

// Tier A review M1: the default lock dir sits in a shared /tmp, so it must fail closed when it is not provably ours.
test("ensureTestLockDir creates a private dir and refuses a symlink, a file, an open mode or a foreign owner; npm test exits 1", { skip: process.platform === "win32" && "POSIX owner/mode" }, async (t) => {
  const { checkTestLockDir, ensureTestLockDir } = await import("../cli/fifo-queue.mjs");
  const base = tmp(t);
  const fresh = path.join(base, "fresh");
  assert.equal(ensureTestLockDir(fresh), fresh);
  assert.equal(statSync(fresh).mode & 0o777, 0o700, "created owner-only");
  assert.equal(ensureTestLockDir(fresh), fresh, "an existing private dir is reused");
  const refused = (dir, re, opts) => assert.throws(() => ensureTestLockDir(dir, opts), (e) => e.code === "EVSLOCKDIR" && re.test(e.message), dir);
  const target = path.join(base, "target");
  mkdirSync(target, { mode: 0o700 });
  const link = path.join(base, "link");
  symlinkSync(target, link);
  refused(link, /is a symlink/);
  const file = path.join(base, "file");
  writeFileSync(file, "x");
  refused(file, /is not a directory/);
  const open = path.join(base, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  refused(open, /mode 777 is open to group\/other/);
  chmodSync(open, 0o750);
  refused(open, /mode 750/);
  refused(fresh, /owned by uid \d+, not \d+/, { uid: process.getuid() + 1 });
  assert.match(checkTestLockDir(path.join(base, "missing")), /cannot stat \(ENOENT\)/);
  // The launcher refuses before taking the slot, with the reason, and leaves nothing in the dir.
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "run-tests.mjs"), "test/does-not-matter.test.mjs"], { cwd: root, env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: link }), encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /npm test: refusing the test lock dir .*link: it is a symlink/);
  assert.deepEqual(readdirSync(target), [], "nothing written through the link");
});

// idea-1780: default suite globs include server/hooks/*.test.ts and run-tests.mjs executes .test.ts files with hermetic preload + summary reporting.
test("run-tests.mjs: runs .test.ts files with hermetic preload and summary reporting, and defaults to DEFAULT_SUITE_GLOBS", { timeout: 60000 }, async (t) => {
  const { DEFAULT_SUITE_GLOBS, resolveDefaultSuiteFiles } = await import("../scripts/suite-globs.mjs");
  assert.deepEqual(DEFAULT_SUITE_GLOBS, ["test/*.test.mjs", "server/hooks/*.test.ts"]);
  const resolved = resolveDefaultSuiteFiles(root);
  assert.ok(resolved.includes("server/hooks/agent-duties-e2e.test.ts"), "agent-duties-e2e.test.ts in default suite");
  assert.ok(resolved.includes("server/hooks/spawn-prompt-hygiene.test.ts"), "spawn-prompt-hygiene.test.ts in default suite");
  const src = readFileSync(RUN_TESTS, "utf8");
  assert.match(src, /\.\.\.\(files\.length \? files : DEFAULT_SUITE_GLOBS\)/);

  const dir = tmp(t);
  const tsPass = path.join(dir, "pass.test.ts");
  const tsFail = path.join(dir, "fail.test.ts");
  writeFileSync(
    tsPass,
    'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("ts ok", () => { const label: string = process.env["VS_" + "AGENT_ID"] ?? "scrubbed"; assert.equal(label, "scrubbed"); });\n',
  );
  writeFileSync(
    tsFail,
    'import test from "node:test";\ntest("ts bad", () => { const msg: string = "ts-boom"; throw new Error(msg); });\n',
  );
  const glob = path.join(dir, "*.test.ts").split(path.sep).join("/");
  const r = spawnSync(process.execPath, [RUN_TESTS, glob], {
    cwd: root,
    env: cleanEnv({ VIBESQUAD_TEST_LOCK_DIR: dir, VS_AGENT_ID: "agent-ts" }),
    encoding: "utf8",
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /✔ ts ok/);
  assert.match(r.stdout, /✖ ts bad/);
  const last = JSON.parse(readFileSync(path.join(dir, "vibesquad-npm-test-last.json"), "utf8"));
  assert.deepEqual([last.tests, last.pass, last.fail], [2, 1, 1]);
  assert.deepEqual(last.failingFiles, [path.relative(root, tsFail).split(path.sep).join("/")]);
});

// H2/M1/L1: the full run's record is written inside finishSlot / recordDied, atomically, before the lock is released.
test("finishSlot: a full run writes last-full.json before releasing the lock; a partial run never touches it", (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const full = tryAcquireSlot(paths, { agentId: "rn-full", full: true });
  assert.ok(full);
  finishSlot(paths, full, { tests: 3, pass: 3, fail: 0, failingFiles: [] });
  assert.equal(existsSync(paths.lock), false);
  const kept = JSON.parse(readFileSync(paths.lastFull, "utf8"));
  assert.deepEqual([kept.pid, kept.startedAt, kept.full, kept.pass], [full.pid, full.startedAt, true, 3]);
  assert.deepEqual(kept, readLast(paths), "same record as the shared last-run file");
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), [], "no temp file left behind");
  const part = tryAcquireSlot(paths, { agentId: "rn-part", full: false, files: ["a", "b", "c", "d", "e"] });
  finishSlot(paths, part, { tests: 5, pass: 4, fail: 1, failingFiles: ["a"] });
  assert.equal(readLast(paths).full, false);
  assert.equal(JSON.parse(readFileSync(paths.lastFull, "utf8")).pass, 3, "a partial run leaves the kept full record alone");
});

test("finishSlot: the kept record is written before the lock is released (a failed write leaves the lock held)", (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  mkdirSync(paths.lastFull); // the atomic rename onto a directory fails
  const full = tryAcquireSlot(paths, { agentId: "rn-full", full: true });
  assert.throws(() => finishSlot(paths, full, { tests: 1, pass: 1, fail: 0, failingFiles: [] }));
  assert.equal(existsSync(paths.lock), true, "the lock is only released after last-full.json is written");
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), [], "the failed atomic write cleans its temp file");
});

test("recordDied: a dead full run's died record (with diedAt) goes to last and last-full; a dead partial run's only to last", (t) => {
  const dir = tmp(t);
  const paths = suitePaths(dir);
  const old = { pid: DEAD_PID, agentId: "rn-x", startedAt: 1000, full: true, files: [] };
  recordDied(paths, old);
  const rec = readLast(paths);
  assert.equal(rec.died, true);
  assert.ok(rec.diedAt > 1000);
  assert.deepEqual(JSON.parse(readFileSync(paths.lastFull, "utf8")), rec);
  rmSync(paths.lastFull);
  recordDied(paths, { ...old, pid: DEAD_PID - 1, full: false });
  assert.equal(existsSync(paths.lastFull), false);
});
