// The machine-wide `npm test` slot (scripts/run-tests.mjs): one lock, an opt-in FIFO queue and a last-run record.
// The watcher (server/watch-sets.mjs) reads these file names and fields, so keep them stable.
//   <dir>/vibesquad-npm-test.lock       {pid, agentId, startedAt, full, files}  O_EXCL, held for the run (runner/lock.mjs)
//   <dir>/vibesquad-npm-test-last.json  {agentId, pid, startedAt, finishedAt, full, files, tests, pass, fail, failingFiles} on exit,
//                                       or {agentId, pid, startedAt, full, files, died:true} written by whoever steals a dead holder's lock
// full: true only for a whole-suite run (no file args); files: the file args. A watch set's suite item accepts only full runs.
//   <dir>/vibesquad-npm-test.queue      append-only JSON lines: join / beat / done, see readQueue
// idea-3534: small targeted runs (1..SMALL_MAX_FILES explicit test files, no globs/dirs/flags) use their own bounded lane
// so workers do not starve behind full suites on the single suite FIFO slot:
//   <dir>/vibesquad-npm-test-small-<i>.lock  {pid, agentId, startedAt, full:false, lane:"small", slotIndex, files}
//   <dir>/vibesquad-npm-test-small.queue     append-only JSON lines (same format as readQueue)
// <dir> is testLockDir() (cli/fifo-queue.mjs): one fixed machine-wide dir independent of TMPDIR, or VIBESQUAD_TEST_LOCK_DIR
// (tests point it at a temp dir so they never touch the real slot).
// idea-1644 cutover: with the default dir, the lock is also mirrored into the pre-1644 /tmp dir (legacyTestLockDir in
// cli/fifo-queue.mjs), so a suite on old code (a worktree branched before the move) and one on new code still exclude each other.
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { acquireStartLock, pidAlive, readLock, releaseLock } from "../runner/lock.mjs";
import { appendQueue, mirrorLegacyLock, QUEUE_BEAT_MS, QUEUE_BEAT_STALE_MS, QUEUE_POLL_MS, readQueue, releaseMirror, RETRY_CODES, sleepSync } from "../cli/fifo-queue.mjs";

export const SMALL_MAX_FILES = 4;
export const SMALL_SLOT_MAX = 2;
export const SMALL_CONCURRENCY = 2;
export const FULL_CONCURRENCY_MAX = 8;

/**
 * Compute `--test-concurrency` for `scripts/run-tests.mjs`. Explicit `VS_TEST_CONCURRENCY` wins; small-lane runs cap at
 * SMALL_CONCURRENCY; full-suite runs cap at FULL_CONCURRENCY_MAX and lower by SMALL_CONCURRENCY per busy small slot
 * (down to 2, or 1 on 1-2 CPU boxes) so full + small runs stay within the box's concurrency budget.
 */
export function computeTestConcurrency({ env = process.env, cpus = 4, small = false, busySmallSlots = 0 } = {}) {
  const n = Math.floor(Number(env?.VS_TEST_CONCURRENCY));
  if (n >= 1) return n;
  const avail = Math.max(1, Math.floor(Number(cpus) || 1) - 1);
  if (small) return Math.max(1, Math.min(SMALL_CONCURRENCY, avail));
  const base = Math.max(1, Math.min(FULL_CONCURRENCY_MAX, avail));
  const busy = Math.max(0, Math.floor(Number(busySmallSlots) || 0));
  return Math.min(base, Math.max(2, base - busy * SMALL_CONCURRENCY));
}
const SMALL_LOCK_PREFIX = "vibesquad-npm-test-small-";
const SMALL_QUEUE_NAME = "vibesquad-npm-test-small.queue";
const GLOB_CHAR_RE = /[*?[\]{}]/;
const EXPLICIT_TEST_FILE_RE = /\.(?:test|spec|fixture)\.(?:m?js|cjs|mts|cts|ts)$/i;

/**
 * idea-3534: classify a `run-tests.mjs` invocation. Only 1..maxFiles explicit test files (no flags, no globs, no
 * directories) qualify for the small lane; everything else (empty default, >maxFiles, globs, dirs, flags) uses the
 * single machine-wide full suite slot.
 */
export function classifyTestRun(files = [], { root = process.cwd(), maxFiles = SMALL_MAX_FILES, stat = statSync } = {}) {
  if (!Array.isArray(files) || files.length === 0) return { full: true, small: false, reason: "no file args (full suite)" };
  if (files.length > maxFiles) return { full: false, small: false, reason: `${files.length} file args exceeds small-lane limit of ${maxFiles}` };
  for (const arg of files) {
    if (typeof arg !== "string" || !arg.trim()) return { full: false, small: false, reason: "empty file arg" };
    if (arg.startsWith("-")) return { full: false, small: false, reason: `flag arg ${arg} cannot use the small lane` };
    if (GLOB_CHAR_RE.test(arg)) return { full: false, small: false, reason: `glob pattern ${arg} cannot use the small lane` };
    if (!EXPLICIT_TEST_FILE_RE.test(arg)) return { full: false, small: false, reason: `${arg} is not an explicit test file` };
    const resolved = path.isAbsolute(arg) ? arg : path.resolve(root, arg);
    try {
      if (stat(resolved).isDirectory()) return { full: false, small: false, reason: `directory ${arg} cannot use the small lane` };
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") return { full: false, small: false, reason: `cannot inspect ${arg} (${e?.code || e?.message})` };
    }
  }
  return { full: false, small: true, reason: null };
}

export function smallQueuePaths(paths) {
  return { ...paths, queue: path.join(paths.dir, SMALL_QUEUE_NAME) };
}

export function smallLockPath(paths, index) {
  return path.join(paths.dir, `${SMALL_LOCK_PREFIX}${index}.lock`);
}

/** Holders of small-lane slots 0..max-1. `fresh` is true when alive and within staleMs (or mid-create). */
export function smallSlotHolders(paths, { max = SMALL_SLOT_MAX, alive = pidAlive, staleMs = SUITE_STALE_MS, now = Date.now() } = {}) {
  const out = [];
  for (let index = 0; index < max; index++) {
    const lockFile = smallLockPath(paths, index);
    let mtime;
    try { mtime = statSync(lockFile).mtimeMs; } catch { continue; }
    const info = readLock(lockFile);
    const fresh = info ? alive(info.pid) && now - mtime < staleMs : now - mtime < 1000;
    out.push({ index, lockFile, pid: info?.pid ?? null, agentId: info?.agentId ?? null, startedAt: info?.startedAt ?? null, files: Array.isArray(info?.files) ? info.files : [], fresh });
  }
  return out;
}

// The waiter line (join/beat/done fold) is shared with the named slot pools (cli/slot-pool.mjs) and lives in cli/fifo-queue.mjs.
export { QUEUE_BEAT_MS, QUEUE_BEAT_STALE_MS, QUEUE_POLL_MS, readQueue };
import { slotHolder, SUITE_STALE_MS } from "../cli/suite-slot.mjs";
export { liveFullSuite, slotHolder, suitePaths, SUITE_STALE_MS } from "../cli/suite-slot.mjs";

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
 * idea-3534: try to acquire any of the bounded small-lane slots (0..max-1). Dead or stale holders are reclaimed via
 * acquireStartLock (same O_EXCL + .steal guard as the full slot) without touching the full suite's lock or last record.
 */
export function tryAcquireSmallSlot(paths, { max = SMALL_SLOT_MAX, pid = process.pid, agentId = callerAgentId(), alive = pidAlive, staleMs = SUITE_STALE_MS, files = [], onSteal } = {}) {
  for (let slotIndex = 0; slotIndex < max; slotIndex++) {
    const lockFile = smallLockPath(paths, slotIndex);
    const startedAt = Date.now();
    const run = { full: false, lane: "small", slotIndex, files: [...files] };
    const ok = acquireStartLock(lockFile, {
      staleMs,
      alive,
      pid,
      body: { agentId, startedAt, ...run },
      onSteal: (old, reason) => onSteal?.(old, reason, slotIndex),
    });
    if (ok) return { pid, agentId, startedAt, lockFile, ...run };
  }
  return null;
}

/** A drain won the race to start. Drop only this claim, without publishing a result. */
export function cancelSlot(paths, slot) {
  if (slot?.lane === "small") {
    releaseMirror(slot.lockFile, slot);
    return;
  }
  releaseMirror(paths.lock, slot);
  releaseMirror(slot.legacyLock, slot);
}

/**
 * End of the run: write the result record (before the release, so a stealer that finds the lock still there sees the
 * result and writes no died record), then drop the lock. Skips the record if another run has already taken the lock over.
 */
export function finishSlot(paths, slot, { tests = null, pass = null, fail = null, failingFiles = [], ...extra } = {}) {
  const isSmall = slot?.lane === "small";
  const lockFile = isSmall ? slot.lockFile : paths.lock;
  const cur = readLock(lockFile);
  const ours = sameRun(cur, slot);
  // Small-lane runs never touch the shared last-run record (vibesquad-npm-test-last.json), so a small run
  // finishing right after a full suite cannot overwrite the full result before watch-sets reads it.
  if (!isSmall && (ours || !cur)) {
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
  if (ours) rmSync(lockFile, { force: true });
  if (!isSmall) releaseMirror(slot.legacyLock, slot);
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

/**
 * idea-3534: wait FIFO for one of the bounded small-lane slots (vibesquad-npm-test-small.queue).
 * Up to `free` waiters at the head may try the locks so open slots fill promptly without losing FIFO order.
 */
export async function waitForSmallSlot(
  paths,
  {
    max = SMALL_SLOT_MAX,
    pid = process.pid,
    agentId = callerAgentId(),
    alive = pidAlive,
    staleMs = SUITE_STALE_MS,
    pollMs = QUEUE_POLL_MS,
    beatMs = QUEUE_BEAT_MS,
    beatStaleMs = QUEUE_BEAT_STALE_MS,
    files = [],
    onWait,
    onJoin,
    onSteal,
  } = {},
) {
  const qp = smallQueuePaths(paths);
  const id = `${pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const join = () => appendQueue(qp, { op: "join", id, pid, agentId, at: Date.now() });
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    try {
      appendQueue(qp, { op: "done", id });
    } catch {}
  };
  join();
  onJoin?.({ id, leave });
  let lastBeat = Date.now();
  const beat = () => {
    appendQueue(qp, { op: "beat", id, at: Date.now() });
    lastBeat = Date.now();
  };
  let shown = "";
  try {
    for (;;) {
      const { known, live } = readQueue(qp, { alive, beatStaleMs });
      const idx = live.findIndex((e) => e.id === id);
      if (!known.has(id)) {
        join();
        lastBeat = Date.now();
      } else if (idx < 0) {
        beat();
      }
      if (idx < 0) {
        await new Promise((r) => setTimeout(r, pollMs));
        continue;
      }
      const holders = smallSlotHolders(paths, { max, alive, staleMs });
      const busy = holders.filter((h) => h.fresh).length;
      const free = Math.max(0, max - busy);
      if (idx === 0 || idx < free) {
        const slot = tryAcquireSmallSlot(paths, { max, pid, agentId, alive, staleMs, files, onSteal });
        if (slot) {
          leave();
          if (live.length === 1) rmSync(qp.queue, { force: true });
          return slot;
        }
      }
      const liveHolders = holders.filter((h) => h.fresh);
      const key = `${idx + 1}|${live.length}|${liveHolders.map((h) => `${h.index}:${h.pid}:${h.startedAt}`).join(",")}`;
      if (key !== shown) {
        shown = key;
        onWait?.({ position: idx + 1, waiting: live.length, holders: liveHolders, max });
      }
      if (Date.now() - lastBeat >= beatMs) beat();
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } catch (e) {
    leave();
    throw e;
  }
}
