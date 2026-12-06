// The machine-wide `npm test` slot (scripts/run-tests.mjs): one lock, an opt-in FIFO queue and a last-run record.
// The watcher (server/watch-sets.mjs) reads these file names and fields, so keep them stable.
//   <dir>/vibesquad-npm-test.lock       {pid, agentId, startedAt, full, files}  O_EXCL, held for the run (runner/lock.mjs)
//   <dir>/vibesquad-npm-test-last.json  {agentId, pid, startedAt, finishedAt, full, files, tests, pass, fail, failingFiles} on exit,
//                                       or {agentId, pid, startedAt, full, files, died:true} written by whoever steals a dead holder's lock
// full: true only for a whole-suite run (no file args); files: the file args. A watch set's suite item accepts only full runs.
//   <dir>/vibesquad-npm-test.queue      append-only JSON lines: join / beat / done, see readQueue
// <dir> is testLockDir() (cli/fifo-queue.mjs): one fixed machine-wide dir independent of TMPDIR, or VIBESQUAD_TEST_LOCK_DIR
// (tests point it at a temp dir so they never touch the real slot).
// idea-1644 cutover: with the default dir, the lock is also mirrored into the pre-1644 /tmp dir (legacyTestLockDir in
// cli/fifo-queue.mjs), so a suite on old code (a worktree branched before the move) and one on new code still exclude each other.
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { acquireStartLock, pidAlive, readLock, releaseLock } from "../runner/lock.mjs";
import { appendQueue, checkTestLockDir, legacyTestLockDir, mirrorLegacyLock, QUEUE_BEAT_MS, QUEUE_BEAT_STALE_MS, QUEUE_POLL_MS, readQueue, releaseMirror, RETRY_CODES, sleepSync, testLockDir } from "../cli/fifo-queue.mjs";

// The waiter line (join/beat/done fold) is shared with the named slot pools (cli/slot-pool.mjs) and lives in cli/fifo-queue.mjs.
export { QUEUE_BEAT_MS, QUEUE_BEAT_STALE_MS, QUEUE_POLL_MS, readQueue };
export const SUITE_STALE_MS = 2 * 60 * 60 * 1000; // a live holder older than this is stuck and gets taken over

const LOCK_NAME = "vibesquad-npm-test.lock";
const LAST_NAME = "vibesquad-npm-test-last.json";

/**
 * The slot's files in `dir`. With no `dir` (the real slot), `legacyLock`/`legacyLast` name the idea-1644 cutover mirror in
 * legacyTestLockDir(); an explicit dir (tests, VIBESQUAD_TEST_LOCK_DIR) gets no mirror unless `legacyDir` is passed.
 */
export function suitePaths(dir, { legacyDir = dir === undefined ? legacyTestLockDir() : null } = {}) {
  dir ??= testLockDir();
  return {
    dir,
    lock: path.join(dir, LOCK_NAME),
    last: path.join(dir, LAST_NAME),
    queue: path.join(dir, "vibesquad-npm-test.queue"),
    legacyLock: legacyDir ? path.join(legacyDir, LOCK_NAME) : null,
    legacyLast: legacyDir ? path.join(legacyDir, LAST_NAME) : null,
  };
}

/**
 * Who holds the slot: the lock in the new dir, else an old-code holder of the cutover mirror. null when neither exists.
 * The legacy lock is read only from a dir that passes checkTestLockDir, like everywhere else.
 */
export function slotHolder(paths) {
  const cur = readLock(paths.lock);
  if (cur || !paths.legacyLock || checkTestLockDir(path.dirname(paths.legacyLock))) return cur;
  return readLock(paths.legacyLock);
}

/** The agent running this suite: the runner exports VS_AGENT_ID (and PASEO_AGENT_ID) to every agent. null for a human. */
export function callerAgentId(env = process.env) {
  const id = String(env.VS_AGENT_ID || env.PASEO_AGENT_ID || "").trim();
  return id || null;
}

/** Write-then-rename so a reader never sees half a file. Windows refuses the rename while a reader has the target open; retry briefly. */
export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 20 || !RETRY_CODES.includes(e.code)) {
        rmSync(tmp, { force: true });
        throw e;
      }
      sleepSync(10 + attempt * 5);
    }
  }
}

export function readLast(paths) {
  return readLock(paths.last);
}

const sameRun = (a, b) => a?.pid === b?.pid && a?.startedAt === b?.startedAt;

/** The old holder's lock is being stolen: record that its run died, unless it already wrote its own result. */
export function recordDied(paths, old, reason = "dead") {
  if (!Number.isInteger(old?.pid)) return;
  if (sameRun(readLast(paths), old)) return;
  const rec = { agentId: old.agentId ?? null, pid: old.pid, startedAt: old.startedAt ?? null, full: old.full === true, files: Array.isArray(old.files) ? old.files : [], died: true };
  if (reason !== "dead") rec.reason = reason; // "stale": alive but past SUITE_STALE_MS
  writeJsonAtomic(paths.last, rec);
}

/**
 * One try for the slot. Returns the slot {pid, agentId, startedAt, full, files[, legacyLock]} or null while another live run
 * holds it. With paths.legacyLock (cutover), the lock taken here is mirrored there; a live old-code holder of the mirror makes
 * this try fail and the new lock is given back at once (always new lock first, then the mirror, so two new-code callers
 * contend on the new lock only and cannot deadlock).
 */
export function tryAcquireSlot(paths, { pid = process.pid, agentId = callerAgentId(), alive = pidAlive, staleMs = SUITE_STALE_MS, full = false, files = [] } = {}) {
  const startedAt = Date.now();
  const run = { full: full === true, files: [...files] };
  const ok = acquireStartLock(paths.lock, {
    staleMs,
    alive,
    pid,
    body: { agentId, startedAt, ...run },
    onSteal: (old, reason) => recordDied(paths, old, reason),
  });
  if (!ok) return null;
  const slot = { pid, agentId, startedAt, ...run };
  if (paths.legacyLock) {
    const m = mirrorLegacyLock(paths.legacyLock, {
      pid,
      alive,
      staleMs,
      body: { agentId, startedAt, ...run, mirrorOf: paths.lock },
      onSteal: (old, reason) => recordDied({ last: paths.legacyLast }, old, reason),
    });
    if (m === "held") {
      releaseLock(paths.lock, pid);
      return null;
    }
    if (m === "taken") slot.legacyLock = paths.legacyLock;
  }
  return slot;
}

/**
 * End of the run: write the result record (before the release, so a stealer that finds the lock still there sees the
 * result and writes no died record), then drop the lock. Skips the record if another run has already taken the lock over.
 */
export function finishSlot(paths, slot, { tests = null, pass = null, fail = null, failingFiles = [], ...extra } = {}) {
  const cur = readLock(paths.lock);
  const ours = sameRun(cur, slot);
  if (ours || !cur) {
    writeJsonAtomic(paths.last, {
      agentId: slot.agentId ?? null,
      pid: slot.pid,
      startedAt: slot.startedAt,
      finishedAt: Date.now(),
      full: slot.full === true,
      files: Array.isArray(slot.files) ? slot.files : [],
      tests,
      pass,
      fail,
      failingFiles,
      ...extra,
    });
  }
  if (ours) rmSync(paths.lock, { force: true });
  releaseMirror(slot.legacyLock, slot);
}

/**
 * Wait FIFO for the slot (`npm test -- --queue`). Joins the queue, and only the head of the live line tries the lock,
 * so arrivals are served in order. The lock alone keeps two runs apart; the queue only decides who tries next.
 * `onWait({position, waiting, holder})` fires when the position or holder changes. `onJoin({id, leave})` hands a signal
 * handler the way out of the line before the slot is won. Resolves with the slot.
 */
export async function waitForSlot(
  paths,
  {
    pid = process.pid,
    agentId = callerAgentId(),
    alive = pidAlive,
    staleMs = SUITE_STALE_MS,
    pollMs = QUEUE_POLL_MS,
    beatMs = QUEUE_BEAT_MS,
    beatStaleMs = QUEUE_BEAT_STALE_MS,
    full = false,
    files = [],
    onWait,
    onJoin,
  } = {},
) {
  const id = `${pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const join = () => appendQueue(paths, { op: "join", id, pid, agentId, at: Date.now() });
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    try {
      appendQueue(paths, { op: "done", id });
    } catch {}
  };
  join();
  onJoin?.({ id, leave });
  let lastBeat = Date.now();
  const beat = () => {
    appendQueue(paths, { op: "beat", id, at: Date.now() });
    lastBeat = Date.now();
  };
  let shown = "";
  try {
    for (;;) {
      const { known, live } = readQueue(paths, { alive, beatStaleMs });
      const idx = live.findIndex((e) => e.id === id);
      if (!known.has(id)) {
        join(); // our line was compacted away (a claimer emptied the file just as we joined): join again at the tail
        lastBeat = Date.now();
      } else if (idx < 0) {
        beat(); // we went silent past beatStaleMs (a suspended machine) and were skipped: a fresh beat restores our place
      }
      if (idx < 0) {
        await new Promise((r) => setTimeout(r, pollMs));
        continue;
      }
      if (idx === 0) {
        const slot = tryAcquireSlot(paths, { pid, agentId, alive, staleMs, full, files });
        if (slot) {
          leave();
          if (live.length === 1) rmSync(paths.queue, { force: true }); // nobody behind us: compact (a racing joiner re-joins)
          return slot;
        }
      }
      const holder = slotHolder(paths);
      const key = `${idx + 1}|${holder?.pid}|${holder?.startedAt}`;
      if (key !== shown) {
        shown = key;
        onWait?.({ position: idx + 1, waiting: live.length, holder });
      }
      if (Date.now() - lastBeat >= beatMs) beat();
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } catch (e) {
    leave();
    throw e;
  }
}
