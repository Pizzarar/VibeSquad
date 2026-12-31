// Focused tests for Work Order A suite progress reader (idea-4491):
// cli/fifo-queue.mjs opt-in joined snapshot + server/suite-progress.mjs read-only snapshot reader.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appendQueue, QUEUE_BEAT_STALE_MS, readQueue } from "../cli/fifo-queue.mjs";
import { SUITE_STALE_MS, suitePaths } from "../cli/suite-slot.mjs";
import { finishSlot, tryAcquireSlot } from "../scripts/suite-lock.mjs";
import {
  createSuiteProgressReader,
  inspectProcessWin32Async,
  PROGRESS_FUTURE_SKEW_MS,
  PROGRESS_START_SKEW_MS,
  readSuiteProgress,
} from "../server/suite-progress.mjs";

const IS_WIN = process.platform === "win32";

function makeLockDir(t, prefix = "vs-suite-prog-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  if (!IS_WIN) chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function progressFile(dir, pid) {
  return path.join(dir, `vibesquad-npm-test-progress-${pid}.jsonl`);
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

const SNAPSHOT_ALLOWED_KEYS = new Set([
  "observedAt",
  "available",
  "unavailableReason",
  "queueTotal",
  "source",
  "items",
]);
const ITEM_ALLOWED_KEYS = new Set([
  "key",
  "phase",
  "agentId",
  "full",
  "source",
  "reason",
  "joinedAt",
  "beatAt",
  "startedAt",
  "lastEventAt",
  "finishedAt",
  "position",
  "total",
  "filesSeen",
  "filesSeenIncomplete",
  "result",
]);
const RESULT_ALLOWED_KEYS = new Set([
  "tests",
  "pass",
  "fail",
  "failingFileCount",
  "exitCode",
  "signal",
  "incomplete",
  "orphaned",
  "died",
]);
const FORBIDDEN_DTO_KEYS = new Set([
  "pid",
  "file",
  "files",
  "failingFiles",
  "command",
  "cmd",
  "lockFile",
  "progressFile",
  "mirrorOf",
  "output",
  "dir",
  "path",
  "rawAgentId",
]);
const TIMESTAMP_KEYS = new Set([
  "observedAt",
  "joinedAt",
  "beatAt",
  "startedAt",
  "lastEventAt",
  "finishedAt",
]);
const OPAQUE_KEY_RE = /^[rw]_[0-9a-f]{16}$/;

function assertNoSensitiveFields(dto, { forbiddenStrings = [], forbiddenPids = [] } = {}) {
  assert.equal(typeof dto, "object");
  assert.notEqual(dto, null);
  for (const key of Object.keys(dto)) {
    assert.equal(SNAPSHOT_ALLOWED_KEYS.has(key), true, `Unexpected snapshot key: ${key}`);
  }
  assert.equal(Array.isArray(dto.items), true, "snapshot.items must be an array");
  for (const item of dto.items) {
    assert.equal(typeof item, "object");
    assert.notEqual(item, null);
    for (const key of Object.keys(item)) {
      assert.equal(ITEM_ALLOWED_KEYS.has(key), true, `Unexpected item key: ${key}`);
    }
    assert.match(item.key, OPAQUE_KEY_RE, `item.key must be an opaque hash: ${item.key}`);
    for (const pid of forbiddenPids) {
      const pidStr = String(pid);
      assert.notEqual(item.key, pidStr, `item.key must not equal raw PID ${pidStr}`);
      assert.notEqual(item.key, `r_${pidStr}`, `item.key must not contain raw PID ${pidStr}`);
      assert.notEqual(item.key, `w_${pidStr}`, `item.key must not contain raw PID ${pidStr}`);
    }
    if (item.result !== null) {
      assert.equal(typeof item.result, "object");
      for (const key of Object.keys(item.result)) {
        assert.equal(RESULT_ALLOWED_KEYS.has(key), true, `Unexpected result key: ${key}`);
      }
    }
  }

  const visit = (node, propKey = null) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, propKey);
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        assert.equal(FORBIDDEN_DTO_KEYS.has(k), false, `DTO must not contain forbidden key ${k}`);
        visit(v, k);
      }
      return;
    }
    if (typeof node === "string") {
      for (const needle of forbiddenStrings) {
        assert.equal(node.includes(String(needle)), false, `DTO field ${propKey} must not leak ${needle}: ${node}`);
      }
      if (propKey !== "key") {
        for (const pid of forbiddenPids) {
          assert.equal(node.includes(String(pid)), false, `DTO field ${propKey} must not leak PID ${pid}: ${node}`);
        }
      }
      return;
    }
    if (typeof node === "number" && !TIMESTAMP_KEYS.has(propKey)) {
      for (const pid of forbiddenPids) {
        assert.notEqual(node, Number(pid), `DTO numeric field ${propKey} must not equal PID ${pid}`);
      }
    }
  };
  visit(dto);
}

test("readQueue default shape is untouched; includeJoined is opt-in and never writes", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = 1_000_000;
  appendQueue(paths, { op: "join", id: "w1", pid: 101, agentId: "agent-a", at: now - 5_000 });
  appendQueue(paths, { op: "join", id: "w2", pid: 102, agentId: null, at: now - 4_000 });
  appendQueue(paths, { op: "join", id: "w3", pid: 103, agentId: "agent-dead", at: now - 3_000 });
  appendQueue(paths, { op: "join", id: "w4", pid: 104, agentId: "agent-old", at: now - 200_000 });
  appendQueue(paths, { op: "join", id: "w5", pid: 105, agentId: "agent-done", at: now - 2_000 });
  appendQueue(paths, { op: "beat", id: "w1", at: now - 1_000 });
  appendQueue(paths, { op: "done", id: "w5" });

  const before = fs.readFileSync(paths.queue, "utf8");
  const alive = (pid) => pid !== 103;

  const def = readQueue(paths, { alive, now, beatStaleMs: QUEUE_BEAT_STALE_MS });
  assert.deepEqual(Object.keys(def).sort(), ["known", "live"]);
  assert.deepEqual([...def.known], ["w1", "w2", "w3", "w4"]);
  assert.deepEqual(def.live.map((e) => e.id), ["w1", "w2"]);

  const opt = readQueue(paths, { alive, now, beatStaleMs: QUEUE_BEAT_STALE_MS, includeJoined: true });
  assert.deepEqual(Object.keys(opt).sort(), ["joined", "known", "live"]);
  assert.deepEqual(opt.live.map((e) => e.id), ["w1", "w2"]);
  assert.deepEqual(opt.joined.map((e) => e.id), ["w1", "w2", "w3", "w4"]);
  assert.equal(opt.joined[0].beat, now - 1_000);
  assert.equal(opt.joined[1].agentId, null);
  assert.equal(fs.readFileSync(paths.queue, "utf8"), before, "reader must never write queue");
});

test("real fixture lifecycle: join -> beat -> acquire -> report -> finish + restart reconstruction", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  // 1. Waiting: #2 of 3 (human ahead, our agent #2, other-project waiter #3, dead waiter behind ignored)
  const tJoin = Date.now() - 60_000;
  let clock = tJoin;
  const PID_OTHER = 5001;
  const PID_OTHER_PROJ = 5002;
  const PID_MINE = process.pid;
  const alive = (pid) => pid === PID_OTHER || pid === PID_OTHER_PROJ || pid === PID_MINE;
  const inspect = (pid) => (pid === PID_MINE ? { name: "node", createdMs: tJoin - 10_000 } : null);

  const reader = createSuiteProgressReader({
    dir,
    now: () => clock,
    alive,
    inspect,
    legacyDir: null,
  });

  appendQueue(paths, { op: "join", id: "q-human", pid: PID_OTHER, agentId: null, at: tJoin });
  appendQueue(paths, { op: "join", id: "q-mine", pid: PID_MINE, agentId: "agent-desk", at: tJoin + 10 });
  appendQueue(paths, { op: "join", id: "q-other-proj", pid: PID_OTHER_PROJ, agentId: "agent-other", at: tJoin + 20 });
  appendQueue(paths, { op: "join", id: "q-dead", pid: 9999, agentId: "agent-dead", at: tJoin + 30 });

  const s1 = reader.read();
  assert.equal(s1.available, true);
  assert.equal(s1.queueTotal, 3);
  const mine1 = s1.items.find((i) => i.agentId === "agent-desk");
  assert.equal(mine1.phase, "waiting");
  assert.equal(mine1.position, 2);
  assert.equal(mine1.total, 3);
  assert.equal(mine1.joinedAt, tJoin + 10);
  assert.equal(mine1.beatAt, tJoin + 10);
  assert.equal(s1.items.find((i) => i.agentId === null).position, 1);
  assert.equal(s1.items.find((i) => i.agentId === "agent-dead").phase, "stale");
  assert.equal(s1.items.find((i) => i.agentId === "agent-dead").reason, "waiter-dead");
  assertNoSensitiveFields(s1, { forbiddenStrings: [dir], forbiddenPids: [PID_MINE, PID_OTHER] });

  // 2. Real beat advances beatAt without changing joinedAt
  clock += 30_000;
  const beatAt = clock;
  appendQueue(paths, { op: "beat", id: "q-mine", at: beatAt });
  const s2 = reader.read();
  const mine2 = s2.items.find((i) => i.agentId === "agent-desk");
  assert.equal(mine2.phase, "waiting");
  assert.equal(mine2.joinedAt, tJoin + 10);
  assert.equal(mine2.beatAt, beatAt);

  // 3. Acquire while join is still present in queue: collapses to acquired
  const slot = tryAcquireSlot(paths, { pid: PID_MINE, agentId: "agent-desk", alive, full: true, files: [] });
  assert.ok(slot);
  clock = Math.max(clock, slot.startedAt);
  const s3 = reader.read();
  assert.equal(s3.items.filter((i) => i.agentId === "agent-desk").length, 1, "wait collapses into claim");
  const acq = s3.items.find((i) => i.agentId === "agent-desk");
  assert.equal(acq.phase, "acquired");
  assert.equal(acq.startedAt, slot.startedAt);
  assert.equal(acq.lastEventAt, null);
  assert.equal(acq.filesSeen, null);
  assert.equal(s3.queueTotal, 2);

  // 4. Queue leave + report file with duplicate lines for 1 file -> running with 1 file seen
  appendQueue(paths, { op: "done", id: "q-mine" });
  const prog = progressFile(dir, PID_MINE);
  const ev1At = slot.startedAt + 500;
  const ev2At = slot.startedAt + 900;
  const sampleFile = "/home/user/repo/test/alpha.test.mjs";
  writeFileSync(
    prog,
    `${JSON.stringify({ t: ev1At, file: sampleFile })}\n${JSON.stringify({ t: ev2At, file: sampleFile })}\n{"t":${ev2At + 100},"file":"partial`,
  );
  clock = ev2At + 1000;
  const s4 = reader.read();
  const run1 = s4.items.find((i) => i.agentId === "agent-desk");
  assert.equal(run1.phase, "running");
  assert.equal(run1.lastEventAt, ev2At);
  assert.equal(run1.filesSeen, 1, "duplicate events count as 1 distinct file");
  assert.equal(run1.filesSeenIncomplete, false);
  assertNoSensitiveFields(s4, { forbiddenStrings: [sampleFile, "alpha.test.mjs", dir], forbiddenPids: [PID_MINE] });

  // Repeated read with no new events must NOT derive or advance lastEventAt
  clock += 15_000;
  const s4b = reader.read();
  const run1b = s4b.items.find((i) => i.agentId === "agent-desk");
  assert.equal(run1b.lastEventAt, ev2At);
  assert.equal(run1b.filesSeen, 1);

  // Complete the trailing partial line + add a second file
  const ev3At = ev2At + 100;
  appendFileSync(prog, `/beta.test.mjs"}\n`);
  const s4c = reader.read();
  const run1c = s4c.items.find((i) => i.agentId === "agent-desk");
  assert.equal(run1c.lastEventAt, ev3At);
  assert.equal(run1c.filesSeen, 2);

  // Restart reconstruction: brand-new reader instance reads disk directly
  const restartedReader = createSuiteProgressReader({
    dir,
    now: () => clock,
    alive,
    inspect,
    legacyDir: null,
  });
  const sr = restartedReader.read();
  const runR = sr.items.find((i) => i.agentId === "agent-desk");
  assert.equal(runR.phase, "running");
  assert.equal(runR.lastEventAt, ev3At);
  assert.equal(runR.filesSeen, 2);
  assert.equal(runR.key, run1c.key, "opaque key is deterministic across restarts");

  // 5. Handoff: progress removed before finishSlot does NOT downgrade running -> acquired
  rmSync(prog, { force: true });
  clock += 1000;
  const sHandoff = reader.read();
  const runH = sHandoff.items.find((i) => i.agentId === "agent-desk");
  assert.equal(runH.phase, "running");
  assert.equal(runH.lastEventAt, ev3At);
  assert.equal(runH.filesSeen, 2);

  // 6. Finish: recorded result with failingFileCount only (no filenames)
  finishSlot(paths, slot, { tests: 5, pass: 4, fail: 1, failingFiles: ["test/beta.test.mjs"], exitCode: 1 });
  assert.equal(existsSync(paths.lock), false);
  const s5 = reader.read();
  const fin = s5.items.find((i) => i.phase === "finished");
  assert.ok(fin);
  assert.equal(fin.agentId, "agent-desk");
  assert.equal(fin.full, true);
  assert.equal(fin.result.tests, 5);
  assert.equal(fin.result.pass, 4);
  assert.equal(fin.result.fail, 1);
  assert.equal(fin.result.failingFileCount, 1);
  assert.equal(fin.result.exitCode, 1);
  assert.equal(fin.result.died, false);
  assertNoSensitiveFields(s5, { forbiddenStrings: ["beta.test.mjs", dir], forbiddenPids: [PID_MINE] });
});

test("suspended waiter expires after 120s and recovers with a real later beat", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  let clock = 2_000_000;
  appendQueue(paths, { op: "join", id: "q-sleep", pid: 2222, agentId: "agent-a", at: clock });

  const reader = createSuiteProgressReader({
    dir,
    now: () => clock,
    alive: (p) => p === 2222,
    legacyDir: null,
  });

  // Alive at 119.999s
  clock += QUEUE_BEAT_STALE_MS - 1;
  assert.equal(reader.read().items[0].phase, "waiting");

  // Expired at 120s
  clock += 1;
  const expired = reader.read();
  assert.equal(expired.queueTotal, 0);
  assert.equal(expired.items[0].phase, "stale");
  assert.equal(expired.items[0].reason, "waiter-expired");

  // Real later beat recovers waiter
  clock += 5_000;
  appendQueue(paths, { op: "beat", id: "q-sleep", at: clock });
  const recovered = reader.read();
  assert.equal(recovered.queueTotal, 1);
  assert.equal(recovered.items[0].phase, "waiting");
  assert.equal(recovered.items[0].beatAt, clock);

  // Explicit leave clears observation
  appendQueue(paths, { op: "done", id: "q-sleep" });
  const cleared = reader.read();
  assert.equal(cleared.queueTotal, 0);
  assert.equal(cleared.items.length, 0);
});

test("distinct simultaneous waits by the same agent are keyed separately", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = 3_000_000;
  appendQueue(paths, { op: "join", id: "w-a1", pid: 3001, agentId: "agent-a", at: now });
  appendQueue(paths, { op: "join", id: "w-a2", pid: 3002, agentId: "agent-a", at: now + 10 });

  const snap = readSuiteProgress({
    dir,
    now: () => now + 50,
    alive: () => true,
    legacyDir: null,
  });
  assert.equal(snap.queueTotal, 2);
  assert.equal(snap.items.length, 2);
  assert.notEqual(snap.items[0].key, snap.items[1].key);
  assert.deepEqual(snap.items.map((i) => i.position), [1, 2]);

  // Earlier claim (startedAt < joinedAt) must NOT collapse a newer wait by the same agent + PID
  const earlierDir = makeLockDir(t, "vs-suite-earlier-");
  const earlierPaths = suitePaths(earlierDir);
  const t2 = 3_100_000;
  writeJson(earlierPaths.lock, { pid: 3001, agentId: "agent-a", startedAt: t2 - 5_000, full: true, files: [] });
  appendQueue(earlierPaths, { op: "join", id: "w-newer", pid: 3001, agentId: "agent-a", at: t2 - 1_000 });
  const nonCollapsed = readSuiteProgress({
    dir: earlierDir,
    now: () => t2,
    alive: (p) => p === 3001,
    legacyDir: null,
  });
  assert.equal(nonCollapsed.queueTotal, 1);
  assert.equal(nonCollapsed.items.some((i) => i.phase === "acquired"), true);
  assert.equal(nonCollapsed.items.some((i) => i.phase === "waiting"), true);
});

test("progress file truncation resets per-run cursor cleanly", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = Date.now();
  const pid = 4500;
  const startedAt = now - 5_000;
  writeJson(paths.lock, { pid, agentId: "agent-trunc", startedAt, full: true, files: [] });
  const prog = progressFile(dir, pid);
  writeFileSync(
    prog,
    `${JSON.stringify({ t: startedAt + 100, file: "/repo/a.mjs" })}\n${JSON.stringify({ t: startedAt + 200, file: "/repo/b.mjs" })}\n`,
  );
  const reader = createSuiteProgressReader({ dir, now: () => now, alive: (p) => p === pid, legacyDir: null });
  const first = reader.read();
  assert.equal(first.items[0].filesSeen, 2);
  assert.equal(first.items[0].lastEventAt, startedAt + 200);

  // Truncate/rewrite with a single new file
  writeFileSync(prog, `${JSON.stringify({ t: startedAt + 300, file: "/repo/c.mjs" })}\n`);
  const second = reader.read();
  assert.equal(second.items[0].filesSeen, 1);
  assert.equal(second.items[0].lastEventAt, startedAt + 300);
});

test("empty progress file means running with no event; missing means acquired", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = Date.now();
  const pid = 4100;
  writeJson(paths.lock, { pid, agentId: "agent-x", startedAt: now - 1000, full: false, files: [] });

  const reader = createSuiteProgressReader({
    dir,
    now: () => now,
    alive: (p) => p === pid,
    inspect: () => null,
    legacyDir: null,
  });
  const missing = reader.read();
  assert.equal(missing.items[0].phase, "acquired");
  assert.equal(missing.items[0].lastEventAt, null);
  assert.equal(missing.items[0].filesSeen, null);

  writeFileSync(progressFile(dir, pid), "");
  const empty = reader.read();
  assert.equal(empty.items[0].phase, "running");
  assert.equal(empty.items[0].lastEventAt, null);
  assert.equal(empty.items[0].filesSeen, null);
});

test("progress bounds: distinct file cap and chunked read omit incomplete count while tracking lastEventAt", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = Date.now();
  const pid = 4200;
  const startedAt = now - 5_000;
  writeJson(paths.lock, { pid, agentId: "agent-cap", startedAt, full: true, files: [] });

  const prog = progressFile(dir, pid);
  const lines = [
    JSON.stringify({ t: startedAt + 100, file: "/repo/test/a.test.mjs" }),
    JSON.stringify({ t: startedAt + 200, file: "/repo/test/b.test.mjs" }),
    JSON.stringify({ t: startedAt + 300, file: "/repo/test/c.test.mjs" }),
    JSON.stringify({ t: startedAt + 400, file: "/repo/test/d.test.mjs" }),
  ].join("\n") + "\n";
  writeFileSync(prog, lines);

  // Distinct file cap of 2 -> filesSeen omitted, lastEventAt still advances
  const cappedReader = createSuiteProgressReader({
    dir,
    now: () => now,
    alive: (p) => p === pid,
    maxDistinctFiles: 2,
    legacyDir: null,
  });
  const capped = cappedReader.read();
  assert.equal(capped.items[0].phase, "running");
  assert.equal(capped.items[0].filesSeen, null);
  assert.equal(capped.items[0].filesSeenIncomplete, true);
  assert.equal(capped.items[0].lastEventAt, startedAt + 400);

  // Chunked read cap smaller than file size -> incomplete until caught up
  const chunkReader = createSuiteProgressReader({
    dir,
    now: () => now,
    alive: (p) => p === pid,
    maxProgressReadBytes: 80,
    legacyDir: null,
  });
  const p1 = chunkReader.read();
  assert.equal(p1.items[0].filesSeen, null);
  assert.equal(p1.items[0].filesSeenIncomplete, true);
  let pLast = p1;
  for (let i = 0; i < 6 && pLast.items[0].filesSeenIncomplete; i++) {
    pLast = chunkReader.read();
  }
  assert.equal(pLast.items[0].filesSeenIncomplete, false);
  assert.equal(pLast.items[0].filesSeen, 4);
  assert.equal(pLast.items[0].lastEventAt, startedAt + 400);

  // Giant file exceeding maxProgressTotalBytes -> omits count, reads tail lastEventAt
  const giantReader = createSuiteProgressReader({
    dir,
    now: () => now,
    alive: (p) => p === pid,
    maxProgressTotalBytes: 100,
    maxProgressReadBytes: 100,
    legacyDir: null,
  });
  const giant = giantReader.read();
  assert.equal(giant.items[0].filesSeen, null);
  assert.equal(giant.items[0].filesSeenIncomplete, true);
  assert.equal(giant.items[0].lastEventAt, startedAt + 400);
});

test("old progress rejected by mtime, birthtime, and event timestamp; future events ignored", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = Date.now();
  const pid = 4300;
  const startedAt = now - 2_000;
  writeJson(paths.lock, { pid, agentId: "agent-oldprog", startedAt, full: true, files: [] });
  const prog = progressFile(dir, pid);

  // 1. Old mtime
  writeFileSync(prog, JSON.stringify({ t: startedAt + 100, file: "/repo/a.mjs" }) + "\n");
  const oldDate = new Date(startedAt - PROGRESS_START_SKEW_MS - 10_000);
  utimesSync(prog, oldDate, oldDate);
  const r1 = readSuiteProgress({ dir, now: () => now, alive: (p) => p === pid, legacyDir: null });
  assert.equal(r1.items[0].phase, "acquired");

  // 2. Fresh mtime, old event timestamp
  writeFileSync(prog, JSON.stringify({ t: startedAt - PROGRESS_START_SKEW_MS - 1000, file: "/repo/a.mjs" }) + "\n");
  const r2 = readSuiteProgress({ dir, now: () => now, alive: (p) => p === pid, legacyDir: null });
  assert.equal(r2.items[0].phase, "acquired");

  // 3. Old birthtime via injected fs
  writeFileSync(prog, JSON.stringify({ t: startedAt + 100, file: "/repo/a.mjs" }) + "\n");
  const birthFs = {
    ...fs,
    fstatSync(fd) {
      const st = fs.fstatSync(fd);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        birthtimeMs: startedAt - PROGRESS_START_SKEW_MS - 10_000,
      });
    },
  };
  const r3 = readSuiteProgress({ dir, now: () => now, alive: (p) => p === pid, fs: birthFs, legacyDir: null });
  assert.equal(r3.items[0].phase, "acquired");

  // 4. Future event ignored while valid event kept
  const validT = startedAt + 500;
  writeFileSync(
    prog,
    `${JSON.stringify({ t: validT, file: "/repo/a.mjs" })}\n${JSON.stringify({ t: now + PROGRESS_FUTURE_SKEW_MS + 60_000, file: "/repo/b.mjs" })}\n`,
  );
  const r4 = readSuiteProgress({ dir, now: () => now, alive: (p) => p === pid, legacyDir: null });
  assert.equal(r4.items[0].phase, "running");
  assert.equal(r4.items[0].lastEventAt, validT);
  assert.equal(r4.items[0].filesSeen, 1);
});

test("PID reuse, dead holder, mtime expiry, and bare PID after restart", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = Date.now();
  const pid = 4400;
  const startedAt = now - 60_000;
  writeJson(paths.lock, { pid, agentId: "agent-r", startedAt, full: true, files: [] });
  writeFileSync(progressFile(dir, pid), JSON.stringify({ t: startedAt + 500, file: "/repo/a.mjs" }) + "\n");

  // PID reused: process created after lock startedAt + skew
  const reused = readSuiteProgress({
    dir,
    now: () => now,
    alive: (p) => p === pid,
    inspect: () => ({ name: "node", createdMs: startedAt + PROGRESS_START_SKEW_MS + 5_000 }),
    legacyDir: null,
  });
  assert.equal(reused.items[0].phase, "stale");
  assert.equal(reused.items[0].reason, "pid-reused");
  assert.equal(reused.items[0].lastEventAt, null);

  // Dead holder
  const dead = readSuiteProgress({
    dir,
    now: () => now,
    alive: () => false,
    legacyDir: null,
  });
  assert.equal(dead.items[0].phase, "stale");
  assert.equal(dead.items[0].reason, "holder-dead");

  // Holder past SUITE_STALE_MS mtime expiry
  const expired = readSuiteProgress({
    dir,
    now: () => now + SUITE_STALE_MS + 1000,
    alive: (p) => p === pid,
    legacyDir: null,
  });
  assert.equal(expired.items[0].phase, "stale");
  assert.equal(expired.items[0].reason, "holder-stale");

  // Bare live PID after restart (no reporter file, unknown process start) -> acquired
  rmSync(progressFile(dir, pid), { force: true });
  const bare = readSuiteProgress({
    dir,
    now: () => now,
    alive: (p) => p === pid,
    inspect: () => null,
    legacyDir: null,
  });
  assert.equal(bare.items[0].phase, "acquired");
  assert.equal(bare.items[0].lastEventAt, null);
  assert.equal(bare.items[0].filesSeen, null);
});

test("legacy holder degrades to acquired and wins under mirror contention", (t) => {
  const primaryDir = makeLockDir(t, "vs-suite-pri-");
  const legacyDir = makeLockDir(t, "vs-suite-leg-");
  const primaryPaths = suitePaths(primaryDir, { legacyDir });
  const now = Date.now();

  // Real old-code holder in legacy dir (no mirrorOf, no reporter)
  writeJson(primaryPaths.legacyLock, {
    pid: 6001,
    agentId: "agent-legacy",
    startedAt: now - 30_000,
    full: true,
    files: [],
  });
  // Transient primary claim taken during mirror contention
  writeJson(primaryPaths.lock, {
    pid: 6002,
    agentId: "agent-transient",
    startedAt: now - 100,
    full: true,
    files: [],
  });

  const contended = readSuiteProgress({
    dir: primaryDir,
    legacyDir,
    now: () => now,
    alive: (p) => p === 6001 || p === 6002,
  });
  assert.equal(contended.items.length, 1);
  assert.equal(contended.items[0].source, "legacy");
  assert.equal(contended.items[0].agentId, "agent-legacy");
  assert.equal(contended.items[0].phase, "acquired");
  assert.equal(contended.items[0].startedAt, now - 30_000);

  // If legacy lock IS a mirror of primary, primary wins
  writeJson(primaryPaths.legacyLock, {
    pid: 6003,
    agentId: "agent-mirror",
    startedAt: now - 10_000,
    full: true,
    files: [],
    mirrorOf: primaryPaths.lock,
  });
  const mirrored = readSuiteProgress({
    dir: primaryDir,
    legacyDir,
    now: () => now,
    alive: (p) => p === 6002 || p === 6003,
  });
  assert.equal(mirrored.items[0].source, "primary");
  assert.equal(mirrored.items[0].agentId, "agent-transient");
});

test("races: result-before-unlock, cancel, lock swap during reporter read, missed-acquire, non-causal result", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const now = Date.now();

  // 1. Result before unlock: matching last.json wins over still-visible lock
  writeJson(paths.lock, { pid: 7001, agentId: "agent-fin", startedAt: now - 5_000, full: true, files: [] });
  writeJson(paths.last, {
    pid: 7001,
    agentId: "agent-fin",
    startedAt: now - 5_000,
    finishedAt: now - 1_000,
    full: true,
    tests: 3,
    pass: 3,
    fail: 0,
    failingFiles: [],
  });
  const rbu = readSuiteProgress({ dir, now: () => now, alive: (p) => p === 7001, legacyDir: null });
  assert.equal(rbu.items.length, 1);
  assert.equal(rbu.items[0].phase, "finished");
  assert.equal(rbu.items[0].result.pass, 3);

  // 2. Recorded death (died: true) -> stale holder-died
  writeJson(paths.last, {
    pid: 7001,
    agentId: "agent-fin",
    startedAt: now - 5_000,
    full: true,
    files: [],
    died: true,
  });
  const died = readSuiteProgress({ dir, now: () => now, alive: () => false, legacyDir: null });
  assert.equal(died.items[0].phase, "stale");
  assert.equal(died.items[0].reason, "holder-died");
  assert.equal(died.items[0].result.died, true);

  // 3. Cancel / vanish with no result -> cleared
  rmSync(paths.lock, { force: true });
  rmSync(paths.last, { force: true });
  const cleared = readSuiteProgress({ dir, now: () => now, alive: () => true, legacyDir: null });
  assert.equal(cleared.items.length, 0);

  // 4. Missed acquire with causal timestamps -> attaches result & collapses waiter
  const tJoin = now - 20_000;
  appendQueue(paths, { op: "join", id: "q-missed", pid: 7002, agentId: "agent-m", at: tJoin });
  writeJson(paths.last, {
    pid: 7002,
    agentId: "agent-m",
    startedAt: tJoin + 100,
    finishedAt: tJoin + 5_000,
    full: true,
    tests: 2,
    pass: 2,
    fail: 0,
    failingFiles: [],
  });
  const missed = readSuiteProgress({ dir, now: () => now, alive: (p) => p === 7002, legacyDir: null });
  assert.equal(missed.queueTotal, 0);
  assert.equal(missed.items.length, 1);
  assert.equal(missed.items[0].phase, "finished");

  // 5. Non-causal earlier result NEVER carries over to a new wait
  rmSync(paths.queue, { force: true });
  appendQueue(paths, { op: "join", id: "q-new", pid: 7002, agentId: "agent-m", at: now - 1_000 });
  const nonCausal = readSuiteProgress({ dir, now: () => now, alive: (p) => p === 7002, legacyDir: null });
  assert.equal(nonCausal.queueTotal, 1);
  assert.equal(nonCausal.items.some((i) => i.phase === "waiting" && i.agentId === "agent-m"), true);
  assert.equal(nonCausal.items.some((i) => i.phase === "finished"), true);

  // 6. Lock replaced during reporter read -> discards old reporter and retries cleanly
  rmSync(paths.queue, { force: true });
  rmSync(paths.last, { force: true });
  const pidOld = 7100;
  const pidNew = 7101;
  writeJson(paths.lock, { pid: pidOld, agentId: "agent-old", startedAt: now - 4_000, full: true, files: [] });
  writeFileSync(progressFile(dir, pidOld), JSON.stringify({ t: now - 3_000, file: "/repo/old.mjs" }) + "\n");
  let swapped = false;
  const swapFs = {
    ...fs,
    openSync(file, flags) {
      const fd = fs.openSync(file, flags);
      if (!swapped && file === progressFile(dir, pidOld)) {
        swapped = true;
        writeJson(paths.lock, { pid: pidNew, agentId: "agent-new", startedAt: now - 500, full: true, files: [] });
      }
      return fd;
    },
  };
  const afterSwap = readSuiteProgress({
    dir,
    now: () => now,
    alive: (p) => p === pidOld || p === pidNew,
    fs: swapFs,
    legacyDir: null,
  });
  assert.equal(swapped, true);
  assert.equal(afterSwap.items.length, 1);
  assert.equal(afterSwap.items[0].agentId, "agent-new");
  assert.equal(afterSwap.items[0].phase, "acquired");
  assert.equal(afterSwap.items[0].lastEventAt, null);

  // 7. Lock vanishes during reporter read without result -> cleared
  rmSync(paths.lock, { force: true });
  writeJson(paths.lock, { pid: pidOld, agentId: "agent-old", startedAt: now - 4_000, full: true, files: [] });
  let removed = false;
  const removeFs = {
    ...fs,
    openSync(file, flags) {
      const fd = fs.openSync(file, flags);
      if (!removed && file === progressFile(dir, pidOld)) {
        removed = true;
        rmSync(paths.lock, { force: true });
      }
      return fd;
    },
  };
  const afterRemove = readSuiteProgress({
    dir,
    now: () => now,
    alive: (p) => p === pidOld,
    fs: removeFs,
    legacyDir: null,
  });
  assert.equal(removed, true);
  assert.equal(afterRemove.items.length, 0);
});

test("security: missing dir is empty; unsafe dirs, symlinks, and invalid PIDs are rejected", (t) => {
  const base = makeLockDir(t);
  const missingDir = path.join(base, "does-not-exist");
  const missing = readSuiteProgress({ dir: missingDir, legacyDir: null });
  assert.equal(missing.available, true);
  assert.equal(missing.items.length, 0);
  assert.equal(missing.queueTotal, 0);

  if (!IS_WIN) {
    // Open permissions dir
    const openDir = path.join(base, "open");
    fs.mkdirSync(openDir, { mode: 0o755 });
    chmodSync(openDir, 0o755);
    const openSnap = readSuiteProgress({ dir: openDir, legacyDir: null });
    assert.equal(openSnap.available, false);
    assert.equal(openSnap.unavailableReason, "unsafe-lock-dir");

    // Symlinked lock dir
    const realDir = makeLockDir(t, "vs-suite-real-");
    const linkDir = path.join(base, "link-dir");
    symlinkSync(realDir, linkDir);
    const linkSnap = readSuiteProgress({ dir: linkDir, legacyDir: null });
    assert.equal(linkSnap.available, false);
    assert.equal(linkSnap.unavailableReason, "unsafe-lock-dir");

    // Symlinked queue file
    const targetQ = path.join(base, "outside.queue");
    writeFileSync(targetQ, JSON.stringify({ op: "join", id: "x", pid: 1, at: Date.now() }) + "\n");
    symlinkSync(targetQ, path.join(realDir, "vibesquad-npm-test.queue"));
    const qLinkSnap = readSuiteProgress({ dir: realDir, legacyDir: null });
    assert.equal(qLinkSnap.available, false);
    assert.equal(qLinkSnap.unavailableReason, "queue-unsafe");

    // Symlinked progress file refused -> stays acquired
    const qDir = makeLockDir(t, "vs-suite-proglink-");
    const now = Date.now();
    writeJson(path.join(qDir, "vibesquad-npm-test.lock"), { pid: 8001, agentId: "a", startedAt: now - 500, full: true, files: [] });
    const outsideProg = path.join(base, "outside.jsonl");
    writeFileSync(outsideProg, JSON.stringify({ t: now - 100, file: "/secret" }) + "\n");
    symlinkSync(outsideProg, progressFile(qDir, 8001));
    const pLinkSnap = readSuiteProgress({ dir: qDir, now: () => now, alive: (p) => p === 8001, legacyDir: null });
    assert.equal(pLinkSnap.items[0].phase, "acquired");
    assert.equal(pLinkSnap.items[0].lastEventAt, null);
  }

  // Invalid PID in lock never derives a progress path
  const badDir = makeLockDir(t, "vs-suite-badpid-");
  writeJson(path.join(badDir, "vibesquad-npm-test.lock"), { pid: "../etc/passwd", agentId: "a", startedAt: Date.now(), full: true });
  const badSnap = readSuiteProgress({ dir: badDir, legacyDir: null });
  assert.equal(badSnap.available, true);
  assert.equal(badSnap.items.length, 0);
});

test("Windows path simulation, CRLF JSONL, and transient EBUSY rename read error", () => {
  const dir = "C:\\Users\\owner\\AppData\\Local\\vibesquad-test-lock";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const queuePath = `${dir}\\vibesquad-npm-test.queue`;
  const progPath = `${dir}\\vibesquad-npm-test-progress-9001.jsonl`;
  const now = 1_700_000_000_000;
  const startedAt = now - 5_000;

  const files = new Map([
    [lockPath, Buffer.from(JSON.stringify({ pid: 9001, agentId: "agent-win", startedAt, full: true, files: [] }) + "\r\n")],
    [queuePath, Buffer.from(JSON.stringify({ op: "join", id: "qw", pid: 9002, agentId: "agent-w2", at: now - 1_000 }) + "\r\n")],
    [progPath, Buffer.from(`${JSON.stringify({ t: startedAt + 500, file: "C:\\repo\\test\\a.test.mjs" })}\r\n${JSON.stringify({ t: startedAt + 900, file: "C:\\repo\\test\\b.test.mjs" })}\r\n`)],
  ]);

  let nextFd = 10;
  const fdMap = new Map();
  const makeFileStat = (size) => ({
    isSymbolicLink: () => false,
    isDirectory: () => false,
    isFile: () => true,
    dev: 0,
    ino: 0,
    size,
    mtimeMs: now - 100,
    birthtimeMs: startedAt,
  });

  const fakeFs = {
    lstatSync(p) {
      if (p === dir) {
        return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
      }
      const b = files.get(p);
      if (!b) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return makeFileStat(b.length);
    },
    openSync(p) {
      const b = files.get(p);
      if (!b) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      const fd = nextFd++;
      fdMap.set(fd, b);
      return fd;
    },
    fstatSync(fd) {
      return makeFileStat(fdMap.get(fd).length);
    },
    readSync(fd, buf, offset, length, position) {
      const src = fdMap.get(fd);
      const n = src.copy(buf, offset, position, position + length);
      return n;
    },
    closeSync(fd) {
      fdMap.delete(fd);
    },
  };

  const snap = readSuiteProgress({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => now,
    alive: (p) => p === 9001 || p === 9002,
    fs: fakeFs,
  });
  assert.equal(snap.available, true);
  assert.equal(snap.queueTotal, 1);
  const running = snap.items.find((i) => i.phase === "running");
  assert.ok(running);
  assert.equal(running.filesSeen, 2);
  assert.equal(running.lastEventAt, startedAt + 900);
  assertNoSensitiveFields(snap, { forbiddenStrings: ["C:\\repo", "a.test.mjs"], forbiddenPids: [9001, 9002] });

  // Transient EBUSY during Windows atomic rename returns unavailable without throwing
  const busyFs = {
    ...fakeFs,
    openSync(p) {
      if (p === lockPath) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return fakeFs.openSync(p);
    },
  };
  const busy = readSuiteProgress({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => now,
    alive: () => true,
    fs: busyFs,
  });
  assert.equal(busy.available, false);
  assert.equal(busy.unavailableReason, "read-error");
});

test("L2: distinct reporter hashes are charged once per chunk while preserving cap and old-event race handling", (t) => {
  const dir = makeLockDir(t);
  const paths = suitePaths(dir);
  const startedAt = Date.now() - 20_000;
  let clock = startedAt + 10_000;
  const pid = 61001;
  const pid2 = 61002;

  writeJson(paths.lock, { pid, startedAt, agentId: "rn-l2", full: true });

  // Single chunk with 12 lines referencing only 2 distinct files while maxDistinctFiles = 3.
  // Duplicate file hashes in the same chunk must NOT consume cap slots.
  const lines = [];
  for (let i = 0; i < 6; i++) {
    lines.push(JSON.stringify({ t: startedAt + 1_000 + i * 100, file: "/repo/test/a.test.mjs" }));
    lines.push(JSON.stringify({ t: startedAt + 1_050 + i * 100, file: "/repo/test/b.test.mjs" }));
  }
  writeFileSync(progressFile(dir, pid), lines.join("\n") + "\n");

  const reader = createSuiteProgressReader({
    dir,
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid || p === pid2,
    inspect: () => null,
    maxDistinctFiles: 3,
  });

  const s1 = reader.read();
  assert.equal(s1.available, true);
  assert.equal(s1.items.length, 1);
  assert.equal(s1.items[0].phase, "running");
  assert.equal(s1.items[0].filesSeen, 2);
  assert.equal(s1.items[0].filesSeenIncomplete, false);

  // Add a 3rd distinct file (repeated 5 times in one chunk) -> still within cap (3 of 3).
  clock += 1_000;
  const chunk2 = Array.from({ length: 5 }, (_, i) =>
    JSON.stringify({ t: startedAt + 3_000 + i * 50, file: "/repo/test/c.test.mjs" }),
  ).join("\n") + "\n";
  appendFileSync(progressFile(dir, pid), chunk2);
  const s2 = reader.read();
  assert.equal(s2.items[0].filesSeen, 3);
  assert.equal(s2.items[0].filesSeenIncomplete, false);

  // Add a 4th distinct file -> exceeds maxDistinctFiles (3), sets filesSeenIncomplete = true.
  clock += 1_000;
  appendFileSync(
    progressFile(dir, pid),
    JSON.stringify({ t: startedAt + 5_000, file: "/repo/test/d.test.mjs" }) + "\n",
  );
  const s3 = reader.read();
  assert.equal(s3.items[0].filesSeen, null);
  assert.equal(s3.items[0].filesSeenIncomplete, true);

  // Old-event race in the same chunk still discards newFileHashes and resets to acquired.
  clock += 1_000;
  const startedAt2 = clock - 1_000;
  writeJson(paths.lock, { pid: pid2, startedAt: startedAt2, agentId: "rn-l2-race", full: true });
  writeFileSync(
    progressFile(dir, pid2),
    [
      JSON.stringify({ t: startedAt2 + 100, file: "/repo/test/fresh.test.mjs" }),
      JSON.stringify({ t: startedAt2 - PROGRESS_START_SKEW_MS - 500, file: "/repo/test/stale.test.mjs" }),
    ].join("\n") + "\n",
  );
  const s4 = reader.read();
  assert.equal(s4.items[0].phase, "acquired");
  assert.equal(s4.items[0].filesSeen, null);
});

test("M2: inspectProcessWin32Async parses bounded off-loop stdout and fails closed on invalid PID/errors", async () => {
  const seen = [];
  const ok = await inspectProcessWin32Async(4321, {
    timeoutMs: 2500,
    spawnCapture: async (file, args, opts) => {
      seen.push({ file, args, opts });
      return "node.exe|1767100000123\r\n";
    },
  });
  assert.deepEqual(ok, { name: "node.exe", createdMs: 1767100000123 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].file, "powershell.exe");
  assert.equal(seen[0].opts.timeoutMs, 2500);
  assert.match(seen[0].args.join(" "), /ProcessId=4321/);

  // Invalid PID never spawns
  let badSpawns = 0;
  const bad = await inspectProcessWin32Async(-1, {
    spawnCapture: async () => {
      badSpawns++;
      return "node.exe|123";
    },
  });
  assert.equal(bad, null);
  assert.equal(badSpawns, 0);

  // Timeout/error returns null without throwing
  const errRes = await inspectProcessWin32Async(4321, {
    spawnCapture: async () => {
      throw new Error("powershell.exe timed out");
    },
  });
  assert.equal(errRes, null);
});

test("M2: readAsync deduplicates concurrent probes, caches within TTL, and preserves PID reuse detection", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock";
  const startedAt = Date.now() - 15_000;
  let clock = startedAt + 5_000;
  const pid = 62001;
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const progPath = `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;

  const files = new Map([
    [lockPath, Buffer.from(JSON.stringify({ pid, startedAt, agentId: "rn-win-async", full: true }) + "\n")],
    [progPath, Buffer.from(JSON.stringify({ t: startedAt + 1_000, file: "C:\\repo\\test\\win.test.mjs" }) + "\n")],
  ]);
  let nextFd = 1;
  const fdMap = new Map();
  const makeStat = (size) => ({
    isSymbolicLink: () => false,
    isDirectory: () => false,
    isFile: () => true,
    size,
    dev: 1,
    ino: 0,
    mtimeMs: startedAt + 1_000,
    birthtimeMs: startedAt,
  });
  const fakeFs = {
    lstatSync(p) {
      if (p === dir) return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false, mode: 0o40700 };
      const b = files.get(p);
      if (!b) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return makeStat(b.length);
    },
    openSync(p) {
      const b = files.get(p);
      if (!b) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      const fd = nextFd++;
      fdMap.set(fd, b);
      return fd;
    },
    fstatSync(fd) {
      return makeStat(fdMap.get(fd).length);
    },
    readSync(fd, buf, offset, length, position) {
      return fdMap.get(fd).copy(buf, offset, position, position + length);
    },
    closeSync(fd) {
      fdMap.delete(fd);
    },
  };

  let probeCalls = 0;
  let releaseProbe;
  const probeGate = new Promise((resolve) => {
    releaseProbe = resolve;
  });

  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      probeCalls++;
      await probeGate;
      return { name: "node.exe", createdMs: startedAt - 500 };
    },
  });

  const p1 = reader.readAsync();
  const p2 = reader.readAsync();
  assert.equal(probeCalls, 1, "concurrent readAsync calls must share one in-flight probe");

  releaseProbe();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.available, true);
  assert.equal(r2.available, true);
  assert.equal(r1.items[0].phase, "running");
  assert.equal(r2.items[0].phase, "running");

  // Cached hit within TTL does not re-probe
  clock += 1_000;
  const r3 = await reader.readAsync();
  assert.equal(probeCalls, 1);
  assert.equal(r3.items[0].phase, "running");

  // PID reuse detection remains enforced asynchronously
  const reuseReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => ({ name: "node.exe", createdMs: startedAt + PROGRESS_START_SKEW_MS + 2_000 }),
  });
  const reused = await reuseReader.readAsync();
  assert.equal(reused.available, true);
  assert.equal(reused.items[0].phase, "stale");
  assert.equal(reused.items[0].reason, "pid-reused");
  assert.equal(reused.items[0].filesSeen, null);
});

function createSimulatedWin32Fs(dir) {
  const entries = new Map();
  let nextFd = 1;
  const fdMap = new Map();
  let injectedOpenError = null;

  const setFile = (p, text, statOverrides = {}) => {
    const buf = Buffer.from(text, "utf8");
    const baseStat = {
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => true,
      dev: 1,
      ino: 0,
      size: buf.length,
      mtimeMs: statOverrides.mtimeMs ?? Date.now(),
      birthtimeMs: statOverrides.birthtimeMs ?? Date.now(),
      ...statOverrides,
    };
    entries.set(p, { buf, stat: { ...baseStat, size: buf.length } });
  };

  const deleteFile = (p) => {
    entries.delete(p);
  };

  const setOpenError = (p, code) => {
    injectedOpenError = p ? { p, code } : null;
  };

  const fakeFs = {
    lstatSync(p) {
      if (p === dir) {
        return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false, mode: 0o40700 };
      }
      const entry = entries.get(p);
      if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return entry.stat;
    },
    openSync(p) {
      if (injectedOpenError && injectedOpenError.p === p) {
        throw Object.assign(new Error(injectedOpenError.code), { code: injectedOpenError.code });
      }
      const entry = entries.get(p);
      if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      const fd = nextFd++;
      fdMap.set(fd, entry);
      return fd;
    },
    fstatSync(fd) {
      return fdMap.get(fd).stat;
    },
    readSync(fd, buf, offset, length, position) {
      return fdMap.get(fd).buf.copy(buf, offset, position, position + length);
    },
    closeSync(fd) {
      fdMap.delete(fd);
    },
  };

  return { fakeFs, setFile, deleteFile, setOpenError };
}

test("M2: binds async Windows probe strictly to exact lock identity across multiple replacements and fails closed on churn/unreadable lock", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock-m2";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const lastPath = `${dir}\\vibesquad-npm-test-last.json`;
  const progFor = (pid) => `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
  const { fakeFs, setFile, deleteFile, setOpenError } = createSimulatedWin32Fs(dir);

  let clock = 1_767_100_000_000;
  const pidA = 63001;
  const pidB = 63002;
  const pidC = 63003;
  const pidD = 63004;
  const tA = clock - 10_000;
  const tB = clock - 5_000;
  const tC = clock - 2_000;
  const tD = clock - 1_000;

  // 1. Multiple replacements: Lock A -> Lock B -> Lock C while each slow probe is in flight.
  // Lock A's probe returns pid-reused (stale), Lock B's returns pid-reused (stale), Lock C's returns live.
  // Neither A's nor B's stale probe may be bound to Lock C.
  setFile(
    lockPath,
    JSON.stringify({ pid: pidA, startedAt: tA, agentId: "agent-a", full: true }) + "\n",
    { birthtimeMs: tA, mtimeMs: tA },
  );
  setFile(progFor(pidC), JSON.stringify({ t: tC + 500, file: "C:\\repo\\test\\c.test.mjs" }) + "\n", {
    birthtimeMs: tC,
    mtimeMs: tC + 500,
  });

  const probedPids = [];
  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => [pidA, pidB, pidC, pidD].includes(p),
    fs: fakeFs,
    maxReadRetries: 2,
    inspectAsync: async (pid) => {
      probedPids.push(pid);
      if (pid === pidA) {
        clock += 100;
        setFile(
          lockPath,
          JSON.stringify({ pid: pidB, startedAt: tB, agentId: "agent-b", full: true }) + "\n",
          { birthtimeMs: tB, mtimeMs: tB },
        );
        return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
      }
      if (pid === pidB) {
        clock += 100;
        setFile(
          lockPath,
          JSON.stringify({ pid: pidC, startedAt: tC, agentId: "agent-c", full: true }) + "\n",
          { birthtimeMs: tC, mtimeMs: tC },
        );
        return { name: "node.exe", createdMs: tB + PROGRESS_START_SKEW_MS + 10_000 };
      }
      return { name: "node.exe", createdMs: tC - 500 };
    },
  });

  const afterMultiReplace = await reader.readAsync();
  assert.deepEqual(probedPids, [pidA, pidB, pidC]);
  assert.equal(afterMultiReplace.available, true);
  assert.equal(afterMultiReplace.items.length, 1);
  assert.equal(afterMultiReplace.items[0].agentId, "agent-c");
  assert.equal(afterMultiReplace.items[0].phase, "running");
  assert.equal(afterMultiReplace.items[0].filesSeen, 1);
  assertNoSensitiveFields(afterMultiReplace, { forbiddenStrings: [dir, "c.test.mjs"], forbiddenPids: [pidA, pidB, pidC] });

  // 2. Continuous churn exceeding retry cap (A -> B -> C -> D with maxReadRetries = 2): fails closed.
  reader.clearCache();
  setFile(
    lockPath,
    JSON.stringify({ pid: pidA, startedAt: tA, agentId: "agent-a", full: true }) + "\n",
    { birthtimeMs: tA, mtimeMs: tA },
  );
  const churnReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: () => true,
    fs: fakeFs,
    maxReadRetries: 2,
    inspectAsync: async (pid) => {
      if (pid === pidA) {
        setFile(lockPath, JSON.stringify({ pid: pidB, startedAt: tB, agentId: "agent-b", full: true }) + "\n", { birthtimeMs: tB, mtimeMs: tB });
      } else if (pid === pidB) {
        setFile(lockPath, JSON.stringify({ pid: pidC, startedAt: tC, agentId: "agent-c", full: true }) + "\n", { birthtimeMs: tC, mtimeMs: tC });
      } else if (pid === pidC) {
        setFile(lockPath, JSON.stringify({ pid: pidD, startedAt: tD, agentId: "agent-d", full: true }) + "\n", { birthtimeMs: tD, mtimeMs: tD });
      }
      return { name: "node.exe", createdMs: tA - 500 };
    },
  });
  const churnSnap = await churnReader.readAsync();
  assert.equal(churnSnap.available, false);
  assert.equal(churnSnap.unavailableReason, "read-error");
  assert.equal(churnSnap.items.length, 0);

  // 3. Lock finishes (vanishes + last.json written) during slow probe even when probe returns pid-reused -> emits finished, not stale.
  setFile(
    lockPath,
    JSON.stringify({ pid: pidA, startedAt: tA, agentId: "agent-a", full: true }) + "\n",
    { birthtimeMs: tA, mtimeMs: tA },
  );
  deleteFile(lastPath);
  const finishDuringProbeReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pidA,
    fs: fakeFs,
    inspectAsync: async () => {
      deleteFile(lockPath);
      setFile(
        lastPath,
        JSON.stringify({
          pid: pidA,
          startedAt: tA,
          finishedAt: clock,
          agentId: "agent-a",
          full: true,
          tests: 4,
          pass: 4,
          fail: 0,
          failingFiles: [],
          exitCode: 0,
        }) + "\n",
      );
      return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
    },
  });
  const finishedSnap = await finishDuringProbeReader.readAsync();
  assert.equal(finishedSnap.available, true);
  assert.equal(finishedSnap.items.length, 1);
  assert.equal(finishedSnap.items[0].phase, "finished");
  assert.equal(finishedSnap.items[0].result.pass, 4);

  // 4. Lock becomes unreadable (EBUSY) during slow probe -> identity unavailable -> fails closed.
  deleteFile(lastPath);
  setFile(
    lockPath,
    JSON.stringify({ pid: pidA, startedAt: tA, agentId: "agent-a", full: true }) + "\n",
    { birthtimeMs: tA, mtimeMs: tA },
  );
  const busyDuringProbeReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pidA,
    fs: fakeFs,
    inspectAsync: async () => {
      setOpenError(lockPath, "EBUSY");
      return { name: "node.exe", createdMs: tA - 500 };
    },
  });
  const busySnap = await busyDuringProbeReader.readAsync();
  setOpenError(null);
  assert.equal(busySnap.available, false);
  assert.equal(busySnap.unavailableReason, "read-error");
  assert.equal(busySnap.items.length, 0);

  // 5. Same PID + startedAt but different lock file identity (birthtimeMs / agentId changed) -> re-probes instead of binding old probe.
  let samePidProbes = 0;
  setFile(
    lockPath,
    JSON.stringify({ pid: pidA, startedAt: tA, agentId: "agent-a1", full: true }) + "\n",
    { birthtimeMs: tA, mtimeMs: tA },
  );
  const identityShiftReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pidA,
    fs: fakeFs,
    inspectAsync: async () => {
      samePidProbes++;
      if (samePidProbes === 1) {
        setFile(
          lockPath,
          JSON.stringify({ pid: pidA, startedAt: tA, agentId: "agent-a2", full: true }) + "\n",
          { birthtimeMs: tA + 250, mtimeMs: tA + 250 },
        );
        return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
      }
      return { name: "node.exe", createdMs: tA - 500 };
    },
  });
  const shiftedSnap = await identityShiftReader.readAsync();
  assert.equal(samePidProbes, 2);
  assert.equal(shiftedSnap.available, true);
  assert.equal(shiftedSnap.items[0].agentId, "agent-a2");
  assert.equal(shiftedSnap.items[0].phase, "acquired");
});

test("M3: reporter events generated during a permitted slow async probe are compared to post-probe clock and never dropped as future", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock-m3";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const pid = 64001;
  const progPath = `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
  const { fakeFs, setFile } = createSimulatedWin32Fs(dir);

  const startedAt = 1_767_200_000_000;
  let clock = startedAt + 1_000; // pre-probe clock = T0
  const preProbeTime = clock;

  setFile(
    lockPath,
    JSON.stringify({ pid, startedAt, agentId: "agent-m3", full: true }) + "\n",
    { birthtimeMs: startedAt, mtimeMs: startedAt },
  );

  // Permitted slow Windows probe takes 7,000ms (> PROGRESS_FUTURE_SKEW_MS = 5,000ms, < WIN_INSPECT_TIMEOUT_MS = 10,000ms).
  // Valid reporter events arrive at preProbeTime + 6,000 and preProbeTime + 6,500 while the probe is in flight,
  // plus one genuinely future event relative to post-probe clock (preProbeTime + 7,000 + PROGRESS_FUTURE_SKEW_MS + 1,000).
  const ev1 = preProbeTime + PROGRESS_FUTURE_SKEW_MS + 1_000; // +6,000ms (valid at post-probe clock +7,000ms!)
  const ev2 = preProbeTime + PROGRESS_FUTURE_SKEW_MS + 1_500; // +6,500ms (valid at post-probe clock +7,000ms!)
  const evTrulyFuture = preProbeTime + 7_000 + PROGRESS_FUTURE_SKEW_MS + 1_000;

  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      // Simulate slow probe elapsed time + reporter events written mid-probe
      setFile(
        progPath,
        [
          JSON.stringify({ t: ev1, file: "C:\\repo\\test\\one.test.mjs" }),
          JSON.stringify({ t: ev2, file: "C:\\repo\\test\\two.test.mjs" }),
          JSON.stringify({ t: evTrulyFuture, file: "C:\\repo\\test\\future.test.mjs" }),
        ].join("\n") + "\n",
        { birthtimeMs: startedAt, mtimeMs: ev2 },
      );
      clock = preProbeTime + 7_000;
      return { name: "node.exe", createdMs: startedAt - 200 };
    },
  });

  const snap = await reader.readAsync();
  assert.equal(snap.available, true);
  assert.equal(snap.observedAt, preProbeTime + 7_000);
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0].phase, "running");
  assert.equal(snap.items[0].lastEventAt, ev2, "valid events written during slow probe must not be dropped as future");
  assert.equal(snap.items[0].filesSeen, 2, "only the 2 valid events count; genuinely future event is still ignored");
  assert.equal(snap.items[0].filesSeenIncomplete, false);
  assertNoSensitiveFields(snap, {
    forbiddenStrings: [dir, "one.test.mjs", "two.test.mjs", "future.test.mjs"],
    forbiddenPids: [pid],
  });
});

test("L1: rejects padded raw agent IDs before attribution and never collapses padded waiter onto null human run", (t) => {
  const dir = makeLockDir(t, "vs-suite-l1-");
  const paths = suitePaths(dir);
  const now = Date.now();
  const startedAt = now - 5_000;

  // 1. Padded lock agentId -> rejected to null (never trimmed to "agent-desk")
  writeJson(paths.lock, { pid: 65001, startedAt, agentId: " agent-desk ", full: true, files: [] });
  appendQueue(paths, { op: "join", id: "q-pad-1", pid: 65002, agentId: "\tagent-desk", at: now - 2_000 });
  appendQueue(paths, { op: "join", id: "q-pad-2", pid: 65003, agentId: "agent-desk\n", at: now - 1_500 });
  appendQueue(paths, { op: "join", id: "q-spaces", pid: 65004, agentId: "   ", at: now - 1_000 });
  appendQueue(paths, { op: "join", id: "q-clean", pid: 65005, agentId: "agent-desk", at: now - 500 });

  const s1 = readSuiteProgress({
    dir,
    legacyDir: null,
    now: () => now,
    alive: (p) => p >= 65001 && p <= 65005,
  });
  assert.equal(s1.available, true);
  assert.equal(s1.queueTotal, 4);
  const active = s1.items.find((i) => i.phase === "acquired");
  assert.equal(active.agentId, null, "padded lock agentId must be rejected before attribution");
  const waiters = s1.items.filter((i) => i.phase === "waiting");
  assert.deepEqual(
    waiters.map((w) => w.agentId),
    [null, null, null, "agent-desk"],
    "only exact unpadded agentId is preserved",
  );

  // 2. Padded waiter must NOT causally collapse onto a human (agentId: null) lock with the same PID
  rmSync(paths.queue, { force: true });
  writeJson(paths.lock, { pid: 65010, startedAt: now - 1_000, agentId: null, full: true, files: [] });
  appendQueue(paths, { op: "join", id: "q-pad-same-pid", pid: 65010, agentId: " agent-human-spoof ", at: now - 2_000 });
  const s2 = readSuiteProgress({
    dir,
    legacyDir: null,
    now: () => now,
    alive: (p) => p === 65010,
  });
  assert.equal(s2.queueTotal, 1, "padded waiter must not falsely collapse onto null human lock");
  assert.equal(s2.items.some((i) => i.phase === "waiting" && i.agentId === null), true);

  // 3. Padded last.json agentId -> rejected to null
  rmSync(paths.lock, { force: true });
  rmSync(paths.queue, { force: true });
  writeJson(paths.last, {
    pid: 65011,
    startedAt: now - 4_000,
    finishedAt: now - 1_000,
    agentId: " agent-finished ",
    full: true,
    tests: 2,
    pass: 2,
    fail: 0,
    failingFiles: [],
    exitCode: 0,
  });
  const s3 = readSuiteProgress({ dir, legacyDir: null, now: () => now, alive: () => true });
  assert.equal(s3.items.length, 1);
  assert.equal(s3.items[0].phase, "finished");
  assert.equal(s3.items[0].agentId, null);
});

test("L2: caps and deduplicates distinct in-flight probes with safe acquired fallback and no cache poisoning", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock-l2cap";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const progFor = (pid) => `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
  const { fakeFs, setFile } = createSimulatedWin32Fs(dir);

  const clock = 1_767_300_000_000;
  const pid1 = 66001;
  const pid2 = 66002;
  const pid3 = 66003;
  const t1 = clock - 3_000;
  const t2 = clock - 2_000;
  const t3 = clock - 1_000;

  setFile(progFor(pid3), JSON.stringify({ t: t3 + 200, file: "C:\\repo\\test\\cap.test.mjs" }) + "\n", {
    birthtimeMs: t3,
    mtimeMs: t3 + 200,
  });

  const gates = new Map();
  let active = 0;
  let maxObservedActive = 0;
  const startedPids = [];

  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => [pid1, pid2, pid3].includes(p),
    fs: fakeFs,
    maxInFlightProbes: 2,
    inspectAsync: async (pid) => {
      startedPids.push(pid);
      active++;
      maxObservedActive = Math.max(maxObservedActive, active);
      try {
        if (!gates.has(pid)) {
          let release;
          const promise = new Promise((r) => {
            release = r;
          });
          gates.set(pid, { promise, release });
        }
        await gates.get(pid).promise;
        return { name: "node.exe", createdMs: t1 - 500 };
      } finally {
        active--;
      }
    },
  });

  // Start 2 concurrent reads for pid1 (deduped -> 1 probe)
  setFile(lockPath, JSON.stringify({ pid: pid1, startedAt: t1, agentId: "agent-1", full: true }) + "\n", { birthtimeMs: t1, mtimeMs: t1 });
  const r1a = reader.readAsync();
  const r1b = reader.readAsync();
  assert.deepEqual(startedPids, [pid1], "same lock identity deduplicates into 1 in-flight probe");

  // Switch lock to pid2 and start read (distinct probe #2, hits cap of 2)
  setFile(lockPath, JSON.stringify({ pid: pid2, startedAt: t2, agentId: "agent-2", full: true }) + "\n", { birthtimeMs: t2, mtimeMs: t2 });
  const r2 = reader.readAsync();
  assert.deepEqual(startedPids, [pid1, pid2]);

  // Switch lock to pid3 while pid1 and pid2 probes are STILL in flight:
  // Cap (2) is reached -> must NOT spawn a 3rd probe, must NOT block, and must degrade safely to acquired (no unverified reporter).
  setFile(lockPath, JSON.stringify({ pid: pid3, startedAt: t3, agentId: "agent-3", full: true }) + "\n", { birthtimeMs: t3, mtimeMs: t3 });
  const r3Fallback = await reader.readAsync();
  assert.deepEqual(startedPids, [pid1, pid2], "must not spawn beyond maxInFlightProbes cap");
  assert.equal(maxObservedActive, 2);
  assert.equal(r3Fallback.available, true);
  assert.equal(r3Fallback.items.length, 1);
  assert.equal(r3Fallback.items[0].agentId, "agent-3");
  assert.equal(r3Fallback.items[0].phase, "acquired", "skipped probe degrades safely to acquired without unverified reporter");
  assert.equal(r3Fallback.items[0].lastEventAt, null);
  assert.equal(r3Fallback.items[0].filesSeen, null);

  // Release pid1 and pid2 probes; settle earlier reads
  gates.get(pid1).release();
  gates.get(pid2).release();
  // Provide immediate resolution for pid3 when retried or probed next
  gates.set(pid3, { promise: Promise.resolve(), release: () => {} });
  await Promise.all([r1a, r1b, r2]);

  // Now that probe slots are free, reading pid3 MUST actually probe (cache was NOT poisoned by skipped fallback) and attach progress!
  const r3After = await reader.readAsync();
  assert.equal(startedPids.includes(pid3), true, "skipped fallback must not poison inspectCache");
  assert.equal(r3After.available, true);
  assert.equal(r3After.items[0].agentId, "agent-3");
  assert.equal(r3After.items[0].phase, "running");
  assert.equal(r3After.items[0].filesSeen, 1);
  assert.equal(maxObservedActive <= 2, true);
});

test("L3: structured privacy assertion allows PID digits inside timestamps/opaque hashes while rejecting actual PID leaks", () => {
  const pid = 1234;
  // Valid DTO where observedAt and opaque hash legitimately contain "1234"
  const cleanDto = {
    observedAt: 1_767_100_001_234,
    available: true,
    unavailableReason: null,
    queueTotal: 0,
    source: "primary",
    items: [
      {
        key: "r_0123456789abcdef",
        phase: "running",
        agentId: "agent-desk",
        full: true,
        source: "primary",
        reason: null,
        joinedAt: null,
        beatAt: null,
        startedAt: 1_767_100_001_234,
        lastEventAt: 1_767_100_001_234,
        finishedAt: null,
        position: null,
        total: null,
        filesSeen: 1,
        filesSeenIncomplete: false,
        result: null,
      },
    ],
  };
  assertNoSensitiveFields(cleanDto, { forbiddenStrings: ["/secret/path"], forbiddenPids: [pid] });

  // Actual PID leak in a forbidden key or non-hash string field MUST fail
  const leakedKeyDto = { ...cleanDto, items: [{ ...cleanDto.items[0], pid }] };
  assert.throws(() => assertNoSensitiveFields(leakedKeyDto, { forbiddenPids: [pid] }));

  const leakedStringDto = { ...cleanDto, items: [{ ...cleanDto.items[0], reason: `holder ${pid}` }] };
  assert.throws(() => assertNoSensitiveFields(leakedStringDto, { forbiddenPids: [pid] }));
});

test("M2 (rn-90ddb1f37d00): simulated Windows replacement changing only omitted identity under same PID/time/metadata never reuses pre-replacement cached probe", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock-m2-identity";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const pid = 67001;
  const progPath = `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
  const { fakeFs, setFile } = createSimulatedWin32Fs(dir);

  const tA = 1_767_400_000_000;
  let clock = tA + 2_000;
  const sameStat = { dev: 1, ino: 0, birthtimeMs: tA, mtimeMs: tA };

  setFile(
    progPath,
    JSON.stringify({ t: tA + 500, file: "C:\\repo\\test\\identity.test.mjs" }) + "\n",
    { dev: 1, ino: 0, birthtimeMs: tA, mtimeMs: tA + 500 },
  );

  // 1. Only agentId changes ("agent-a1" -> "agent-a2") with identical PID, startedAt, dev, ino, birthtimeMs, mtimeMs, and byte size.
  const lockA1 = JSON.stringify({ pid, startedAt: tA, agentId: "agent-a1", full: true }) + "\n";
  const lockA2 = JSON.stringify({ pid, startedAt: tA, agentId: "agent-a2", full: true }) + "\n";
  assert.equal(Buffer.byteLength(lockA1), Buffer.byteLength(lockA2), "fixture must keep identical byte size");

  setFile(lockPath, lockA1, sameStat);
  let probeCalls = 0;
  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      probeCalls++;
      if (probeCalls === 1) {
        // Replace lock mid-probe changing ONLY agentId under identical PID/time/metadata/size.
        setFile(lockPath, lockA2, sameStat);
        return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
      }
      return { name: "node.exe", createdMs: tA - 500 };
    },
  });

  const afterAgentSwap = await reader.readAsync();
  assert.equal(probeCalls, 2, "new agentId identity must re-probe instead of reusing pre-replacement cached probe");
  assert.equal(afterAgentSwap.available, true);
  assert.equal(afterAgentSwap.items.length, 1);
  assert.equal(afterAgentSwap.items[0].agentId, "agent-a2");
  assert.equal(afterAgentSwap.items[0].phase, "running");
  assert.equal(afterAgentSwap.items[0].filesSeen, 1);

  // 2. Only rawAgentId changes (" agent-x1 " -> " agent-x2 ", both normalize agentId to null) under identical PID/time/metadata/size.
  const lockRaw1 = JSON.stringify({ pid, startedAt: tA, agentId: " agent-x1 ", full: true }) + "\n";
  const lockRaw2 = JSON.stringify({ pid, startedAt: tA, agentId: " agent-x2 ", full: true }) + "\n";
  assert.equal(Buffer.byteLength(lockRaw1), Buffer.byteLength(lockRaw2));

  let rawProbeCalls = 0;
  const rawReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      rawProbeCalls++;
      if (rawProbeCalls === 1) {
        return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
      }
      return { name: "node.exe", createdMs: tA - 500 };
    },
  });

  setFile(lockPath, lockRaw1, sameStat);
  const rawSnap1 = await rawReader.readAsync();
  assert.equal(rawProbeCalls, 1);
  assert.equal(rawSnap1.items[0].phase, "stale");
  assert.equal(rawSnap1.items[0].reason, "pid-reused");

  setFile(lockPath, lockRaw2, sameStat);
  const rawSnap2 = await rawReader.readAsync();
  assert.equal(rawProbeCalls, 2, "distinct rawAgentId must not reuse cached probe from prior rawAgentId");
  assert.equal(rawSnap2.items[0].phase, "running");
  assert.equal(rawSnap2.items[0].agentId, null);

  // 3. Only `full` changes (true -> false, same byte size via JSON whitespace) under identical PID/time/metadata.
  const lockFullTrue = `{"pid":${pid},"startedAt":${tA},"agentId":"agent-f1","full":true }\n`;
  const lockFullFalse = `{"pid":${pid},"startedAt":${tA},"agentId":"agent-f1","full":false}\n`;
  assert.equal(Buffer.byteLength(lockFullTrue), Buffer.byteLength(lockFullFalse));

  let fullProbeCalls = 0;
  const fullReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      fullProbeCalls++;
      if (fullProbeCalls === 1) {
        return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
      }
      return { name: "node.exe", createdMs: tA - 500 };
    },
  });

  setFile(lockPath, lockFullTrue, sameStat);
  const fullSnap1 = await fullReader.readAsync();
  assert.equal(fullProbeCalls, 1);
  assert.equal(fullSnap1.items[0].phase, "stale");

  setFile(lockPath, lockFullFalse, sameStat);
  const fullSnap2 = await fullReader.readAsync();
  assert.equal(fullProbeCalls, 2, "distinct full flag must not reuse cached probe");
  assert.equal(fullSnap2.items[0].phase, "running");
  assert.equal(fullSnap2.items[0].full, false);
});

test("M2 (rn-90ddb1f37d00): concurrent reads isolate identity-only replacements while preserving dedupe and maxInFlightProbes cap for equivalent inputs", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock-m2-conc";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const pid = 67002;
  const progPath = `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
  const { fakeFs, setFile } = createSimulatedWin32Fs(dir);

  const tA = 1_767_500_000_000;
  const clock = tA + 2_000;
  const sameStat = { dev: 1, ino: 0, birthtimeMs: tA, mtimeMs: tA };

  const lockC1 = JSON.stringify({ pid, startedAt: tA, agentId: "agent-c1", full: true }) + "\n";
  const lockC2 = JSON.stringify({ pid, startedAt: tA, agentId: "agent-c2", full: true }) + "\n";
  const lockC3 = JSON.stringify({ pid, startedAt: tA, agentId: "agent-c3", full: true }) + "\n";
  assert.equal(Buffer.byteLength(lockC1), Buffer.byteLength(lockC2));
  assert.equal(Buffer.byteLength(lockC2), Buffer.byteLength(lockC3));

  setFile(
    progPath,
    JSON.stringify({ t: tA + 500, file: "C:\\repo\\test\\conc.test.mjs" }) + "\n",
    { dev: 1, ino: 0, birthtimeMs: tA, mtimeMs: tA + 500 },
  );

  const gates = [];
  let probeCalls = 0;
  let active = 0;
  let maxObservedActive = 0;

  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    maxInFlightProbes: 2,
    inspectAsync: async () => {
      const idx = ++probeCalls;
      active++;
      maxObservedActive = Math.max(maxObservedActive, active);
      try {
        let release;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        gates[idx] = { release };
        await gate;
        // Probe 1 (agent-c1) returns pid-reused (stale); Probe 2 (agent-c2) returns live.
        if (idx === 1) {
          return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
        }
        return { name: "node.exe", createdMs: tA - 500 };
      } finally {
        active--;
      }
    },
  });

  // Two concurrent reads for identical lockC1 deduplicate into 1 in-flight probe.
  setFile(lockPath, lockC1, sameStat);
  const r1a = reader.readAsync();
  const r1b = reader.readAsync();
  assert.equal(probeCalls, 1, "equivalent concurrent inputs must deduplicate into 1 probe");

  // Replace lock with lockC2 (only agentId differs under same PID/time/metadata/size).
  // Two concurrent reads for lockC2 must NOT join probe 1, must start probe 2, and must deduplicate onto probe 2.
  setFile(lockPath, lockC2, sameStat);
  const r2a = reader.readAsync();
  const r2b = reader.readAsync();
  assert.equal(probeCalls, 2, "new lock identity must not reuse in-flight probe of replaced lock");
  assert.equal(maxObservedActive, 2);

  // Replace lock briefly with lockC3 while both probe slots (maxInFlightProbes = 2) are occupied:
  // cap must hold, degrading safely to acquired without spawning a 3rd probe.
  setFile(lockPath, lockC3, sameStat);
  const r3Cap = await reader.readAsync();
  assert.equal(probeCalls, 2, "maxInFlightProbes cap must prevent spawning a 3rd concurrent probe");
  assert.equal(r3Cap.available, true);
  assert.equal(r3Cap.items[0].agentId, "agent-c3");
  assert.equal(r3Cap.items[0].phase, "acquired");

  // Restore lockC2 on disk and release Probe 2 (live) then Probe 1 (pid-reused).
  setFile(lockPath, lockC2, sameStat);
  gates[2].release();
  const [s2a, s2b] = await Promise.all([r2a, r2b]);
  assert.equal(s2a.items[0].agentId, "agent-c2");
  assert.equal(s2a.items[0].phase, "running");
  assert.equal(s2b.items[0].agentId, "agent-c2");
  assert.equal(s2b.items[0].phase, "running");

  // Release Probe 1: r1a and r1b see lock replaced by lockC2, retry, hit lockC2's cached live probe (no 3rd probe!).
  gates[1].release();
  const [s1a, s1b] = await Promise.all([r1a, r1b]);
  assert.equal(probeCalls, 2, "retried reads must reuse lockC2 cached probe without extra probe");
  assert.equal(s1a.items[0].agentId, "agent-c2");
  assert.equal(s1a.items[0].phase, "running");
  assert.equal(s1b.items[0].agentId, "agent-c2");
  assert.equal(s1b.items[0].phase, "running");
  assert.equal(maxObservedActive, 2);
});

test("M2 (rn-38ea618a29eb): simulated Windows nonzero ino retains birthtime on reused inode for cached probe and preserves missing-field fallbacks", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock-m2-ino-birth-cache";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const pid = 68001;
  const progPath = `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
  const { fakeFs, setFile } = createSimulatedWin32Fs(dir);

  const tA = 1_767_600_000_000;
  let clock = tA + 2_000;
  const lockBody = JSON.stringify({ pid, startedAt: tA, agentId: "agent-ntfs", full: true }) + "\n";

  setFile(
    progPath,
    JSON.stringify({ t: tA + 500, file: "C:\\repo\\test\\ntfs-cache.test.mjs" }) + "\n",
    { dev: 42, ino: 987654322, birthtimeMs: tA, mtimeMs: tA + 500 },
  );

  // 1. Cached outcome: nonzero ino reused with identical PID, startedAt, effective metadata, size, dev, ino, mtimeMs,
  //    but changed birthtimeMs -> MUST NOT reuse cached probe from pre-replacement lock.
  let probeCalls = 0;
  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      probeCalls++;
      if (probeCalls === 1) {
        return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
      }
      return { name: "node.exe", createdMs: tA - 500 };
    },
  });

  setFile(lockPath, lockBody, { dev: 42, ino: 987654321, birthtimeMs: tA, mtimeMs: tA });
  const first = await reader.readAsync();
  assert.equal(probeCalls, 1);
  assert.equal(first.available, true);
  assert.equal(first.items[0].phase, "stale");
  assert.equal(first.items[0].reason, "pid-reused");

  // Equivalent lock (exact same dev, ino, birthtimeMs) hits cache without re-probing.
  clock += 500;
  const cachedSame = await reader.readAsync();
  assert.equal(probeCalls, 1, "identical (dev, ino, birthtimeMs) must hit cached probe");
  assert.equal(cachedSame.items[0].phase, "stale");
  assert.equal(cachedSame.items[0].reason, "pid-reused");

  // Reused inode (same dev=42, ino=987654321, same PID/startedAt/metadata/size/mtimeMs) with changed creation time.
  setFile(lockPath, lockBody, { dev: 42, ino: 987654321, birthtimeMs: tA + 250, mtimeMs: tA });
  const afterInodeReuse = await reader.readAsync();
  assert.equal(probeCalls, 2, "reused nonzero inode with changed birthtimeMs must not reuse cached probe");
  assert.equal(afterInodeReuse.available, true);
  assert.equal(afterInodeReuse.items[0].agentId, "agent-ntfs");
  assert.equal(afterInodeReuse.items[0].phase, "running");
  assert.equal(afterInodeReuse.items[0].filesSeen, 1);

  // 2. Fallback when birthtimeMs is missing (0) with valid nonzero ino -> uses (dev, ino) without collapsing distinct inodes.
  let noBirthProbes = 0;
  const noBirthReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      noBirthProbes++;
      return noBirthProbes === 1
        ? { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 }
        : { name: "node.exe", createdMs: tA - 500 };
    },
  });
  setFile(lockPath, lockBody, { dev: 42, ino: 1001, birthtimeMs: 0, mtimeMs: tA });
  const nb1 = await noBirthReader.readAsync();
  assert.equal(noBirthProbes, 1);
  assert.equal(nb1.items[0].phase, "stale");
  const nb1Cached = await noBirthReader.readAsync();
  assert.equal(noBirthProbes, 1, "missing birthtimeMs still caches identical (dev, ino)");
  assert.equal(nb1Cached.items[0].phase, "stale");

  setFile(lockPath, lockBody, { dev: 42, ino: 1002, birthtimeMs: 0, mtimeMs: tA });
  const nb2 = await noBirthReader.readAsync();
  assert.equal(noBirthProbes, 2, "missing birthtimeMs still isolates distinct ino");
  assert.equal(nb2.items[0].phase, "running");

  // 3. Fallback when both ino (0) and birthtimeMs (0) are missing -> falls back to mtimeMs.
  let mtimeOnlyProbes = 0;
  const mtimeOnlyReader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    inspectAsync: async () => {
      mtimeOnlyProbes++;
      return mtimeOnlyProbes === 1
        ? { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 }
        : { name: "node.exe", createdMs: tA - 500 };
    },
  });
  setFile(lockPath, lockBody, { dev: 0, ino: 0, birthtimeMs: 0, mtimeMs: tA });
  const mt1 = await mtimeOnlyReader.readAsync();
  assert.equal(mtimeOnlyProbes, 1);
  assert.equal(mt1.items[0].phase, "stale");
  const mt1Cached = await mtimeOnlyReader.readAsync();
  assert.equal(mtimeOnlyProbes, 1, "missing ino and birthtimeMs caches identical mtimeMs");
  assert.equal(mt1Cached.items[0].phase, "stale");

  setFile(lockPath, lockBody, { dev: 0, ino: 0, birthtimeMs: 0, mtimeMs: tA + 300 });
  const mt2 = await mtimeOnlyReader.readAsync();
  assert.equal(mtimeOnlyProbes, 2, "missing ino and birthtimeMs isolates changed mtimeMs");
  assert.equal(mt2.items[0].phase, "running");
});

test("M2 (rn-38ea618a29eb): simulated Windows nonzero ino reused with changed creation time isolates awaiting in-flight probes while keeping dedupe and cap intact", async () => {
  const dir = "C:\\Users\\owner\\.cache\\vibesquad-test-lock-m2-ino-birth-inflight";
  const lockPath = `${dir}\\vibesquad-npm-test.lock`;
  const pid = 68002;
  const progPath = `${dir}\\vibesquad-npm-test-progress-${pid}.jsonl`;
  const { fakeFs, setFile } = createSimulatedWin32Fs(dir);

  const tA = 1_767_700_000_000;
  const clock = tA + 2_000;
  const lockBody = JSON.stringify({ pid, startedAt: tA, agentId: "agent-ntfs-conc", full: true }) + "\n";

  const statBirth1 = { dev: 77, ino: 555666777, birthtimeMs: tA, mtimeMs: tA };
  const statBirth2 = { dev: 77, ino: 555666777, birthtimeMs: tA + 250, mtimeMs: tA };
  const statBirth3 = { dev: 77, ino: 555666777, birthtimeMs: tA + 500, mtimeMs: tA };

  setFile(
    progPath,
    JSON.stringify({ t: tA + 500, file: "C:\\repo\\test\\ntfs-inflight.test.mjs" }) + "\n",
    { dev: 77, ino: 555666778, birthtimeMs: tA, mtimeMs: tA + 500 },
  );

  const gates = [];
  let probeCalls = 0;
  let active = 0;
  let maxObservedActive = 0;

  const reader = createSuiteProgressReader({
    dir,
    platform: "win32",
    legacyDir: null,
    now: () => clock,
    alive: (p) => p === pid,
    fs: fakeFs,
    maxInFlightProbes: 2,
    inspectAsync: async () => {
      const idx = ++probeCalls;
      active++;
      maxObservedActive = Math.max(maxObservedActive, active);
      try {
        let release;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        gates[idx] = { release };
        await gate;
        // Probe 1 (birthtime tA) returns pid-reused (stale); Probe 2 (reused ino, birthtime tA+250) returns live.
        if (idx === 1) {
          return { name: "node.exe", createdMs: tA + PROGRESS_START_SKEW_MS + 10_000 };
        }
        return { name: "node.exe", createdMs: tA - 500 };
      } finally {
        active--;
      }
    },
  });

  // Two concurrent reads for identical nonzero-ino lock deduplicate onto 1 awaiting in-flight probe.
  setFile(lockPath, lockBody, statBirth1);
  const r1a = reader.readAsync();
  const r1b = reader.readAsync();
  assert.equal(probeCalls, 1, "equivalent concurrent reads must deduplicate onto 1 in-flight probe");

  // Reused nonzero inode with ONLY birthtimeMs changed while Probe 1 is still awaiting:
  // two concurrent reads must NOT join Probe 1, must start Probe 2, and must deduplicate onto Probe 2.
  setFile(lockPath, lockBody, statBirth2);
  const r2a = reader.readAsync();
  const r2b = reader.readAsync();
  assert.equal(probeCalls, 2, "reused nonzero inode with changed creation time must not join awaiting in-flight probe");
  assert.equal(maxObservedActive, 2);

  // Third reused-inode creation time while both probe slots (maxInFlightProbes = 2) are occupied:
  // cap holds and degrades safely to acquired without spawning a 3rd probe.
  setFile(lockPath, lockBody, statBirth3);
  const r3Cap = await reader.readAsync();
  assert.equal(probeCalls, 2, "maxInFlightProbes cap must remain enforced across reused-inode replacements");
  assert.equal(r3Cap.available, true);
  assert.equal(r3Cap.items[0].agentId, "agent-ntfs-conc");
  assert.equal(r3Cap.items[0].phase, "acquired");
  assert.equal(r3Cap.items[0].lastEventAt, null);
  assert.equal(r3Cap.items[0].filesSeen, null);

  // Restore statBirth2 on disk and release Probe 2 (live).
  setFile(lockPath, lockBody, statBirth2);
  gates[2].release();
  const [s2a, s2b] = await Promise.all([r2a, r2b]);
  assert.equal(s2a.items[0].agentId, "agent-ntfs-conc");
  assert.equal(s2a.items[0].phase, "running");
  assert.equal(s2a.items[0].filesSeen, 1);
  assert.equal(s2b.items[0].phase, "running");
  assert.equal(s2b.items[0].filesSeen, 1);

  // Release Probe 1 (stale): r1a and r1b detect via sameLockIdentity that birthtimeMs changed on the reused inode,
  // retry, hit statBirth2's cached live probe (no 3rd probe!), and never bind Probe 1's stale outcome to statBirth2.
  gates[1].release();
  const [s1a, s1b] = await Promise.all([r1a, r1b]);
  assert.equal(probeCalls, 2, "retried reads must reuse statBirth2 cached probe without spawning a 3rd probe");
  assert.equal(s1a.items[0].phase, "running");
  assert.equal(s1a.items[0].filesSeen, 1);
  assert.equal(s1b.items[0].phase, "running");
  assert.equal(s1b.items[0].filesSeen, 1);
  assert.equal(maxObservedActive, 2);
});
