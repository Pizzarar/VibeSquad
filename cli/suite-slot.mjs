// Read-only half of scripts/suite-lock.mjs. The installed runtime ships cli/ and runner/.
import { statSync } from "node:fs";
import path from "node:path";
import { pidAlive, readLock } from "../runner/lock.mjs";
import { checkTestLockDir, legacyTestLockDir, testLockDir } from "./fifo-queue.mjs";

export const SUITE_STALE_MS = 2 * 60 * 60 * 1000; // a live holder older than this is stuck and gets taken over

const LOCK_NAME = "vibesquad-npm-test.lock";
const LAST_NAME = "vibesquad-npm-test-last.json";
const LAST_FULL_NAME = "vibesquad-npm-test-last-full.json";

/**
 * The slot's files in `dir`. With no `dir` (the real slot), `legacyLock`/`legacyLast` name the idea-1644 cutover mirror in
 * legacyTestLockDir(); an explicit dir (tests, VIBESQUAD_TEST_LOCK_DIR) gets no mirror unless `legacyDir` is passed.
 */
export function suitePaths(dir, { env = process.env, legacyDir = dir === undefined ? legacyTestLockDir(env) : null } = {}) {
  dir ??= testLockDir(env);
  return {
    dir,
    lock: path.join(dir, LOCK_NAME),
    last: path.join(dir, LAST_NAME),
    lastFull: path.join(dir, LAST_FULL_NAME), // idea-3088: the last FULL run's record; partial runs never touch it
    queue: path.join(dir, "vibesquad-npm-test.queue"),
    legacyLock: legacyDir ? path.join(legacyDir, LOCK_NAME) : null,
    legacyLast: legacyDir ? path.join(legacyDir, LAST_NAME) : null,
  };
}

/**
 * Who holds the slot: the lock in the new dir, else an old-code holder of the cutover mirror. null when neither exists.
 * The legacy lock is read only from a dir that passes checkTestLockDir, like everywhere else.
 */
export function slotHolder(paths, read = readLock) {
  const cur = read(paths.lock);
  if (cur || !paths.legacyLock || checkTestLockDir(path.dirname(paths.legacyLock))) return cur;
  return read(paths.legacyLock);
}

// Match acquireStartLock: staleness is the lock mtime, not startedAt. Filter each
// candidate before falling back so a dead primary cannot hide a legacy run.
export function liveFullSuite({ env = process.env, paths, now = Date.now(), alive = pidAlive } = {}) {
  // Callers can pass just their runtime settings. Keep the process-wide test
  // lock override (in particular the hermetic test parent's isolation).
  paths ??= suitePaths(undefined, { env: env === process.env ? env : { ...process.env, ...env } });
  return slotHolder(paths, (file) => {
    if (file === paths.lock && checkTestLockDir(paths.dir)) return null;
    const holder = readLock(file);
    if (holder?.full !== true || !alive(holder.pid)) return null;
    try {
      if (now - statSync(file).mtimeMs >= SUITE_STALE_MS) return null;
    } catch { return null; } // released during the read
    return { pid: holder.pid, startedAt: holder.startedAt, agentId: holder.agentId ?? null };
  });
}

export function suiteDescription(suite) {
  return `full suite (pid ${suite.pid}${suite.agentId ? `, agent ${suite.agentId}` : ""})`;
}
