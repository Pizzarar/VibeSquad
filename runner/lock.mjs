// Lockfiles that keep ONE runner per home. Shared by runner/server.mjs (runner.lock, held for the runner's life)
// and server/backend/runner-client.mjs (starting.lock, held only while one process spawns the runner).
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { inspectProcess, START_TOLERANCE_MS } from './children.mjs';

export const STALE_START_LOCK_MS = 15000;
// How long a live runner.lock holder that has not published runner.json yet counts as booting. A boot folds every agent log
// before it listens (4590 logs / 401MB took ~8s on 11-15, longer on a cold or busy disk), so the 15s grace above is far too
// short to judge it: stealing from a booting runner is how 5 runners came to listen at once (P0 11-15).
export const RUNNER_BOOT_MAX_MS = 180_000;

/** True when `file` names exactly `me` ({ pid, startedAt }): the same pid with another startedAt is a different lock. */
export function holdsLock(file, me) {
  const info = readLock(file);
  return !!info && info.pid === me?.pid && info.startedAt === me?.startedAt;
}

/** <home>/runner.json ({ port, pid, startedAt, lockStartedAt }) as published by a listening runner, or null. */
export function readPublished(home) {
  try {
    const info = JSON.parse(readFileSync(path.join(home, 'runner.json'), 'utf8'));
    return info && typeof info === 'object' && Number.isInteger(info.pid) ? info : null;
  } catch {
    return null;
  }
}

/**
 * True when runner.json was published by the runner.lock holder `holder` ({ pid, startedAt }): same pid AND the lock's
 * startedAt (runner.json `lockStartedAt`). A pid alone is not enough: a runner that died hard leaves runner.json behind, and
 * once the OS reuses its pid for a new, still-booting runner the stale file would read as that runner's (review H1, P0 11-15).
 */
export function publishedBy(home, holder) {
  const pub = readPublished(home);
  return !!pub && !!holder && pub.pid === holder.pid && pub.lockStartedAt === holder.startedAt;
}

/**
 * A runner.lock holder that is alive but has not published runner.json yet: it is still booting (folding the roster) and
 * must not be stolen from or doubled, until RUNNER_BOOT_MAX_MS after it took the lock (then it is wedged).
 */
export function bootingHolder(home, { alive = pidAlive, now = Date.now(), bootMaxMs = RUNNER_BOOT_MAX_MS } = {}) {
  const info = readLock(path.join(home, 'runner.lock'));
  if (!info || !alive(info.pid) || publishedBy(home, info)) return null;
  return now - (info.startedAt ?? 0) < bootMaxMs ? info : null;
}
// A steal guard (<lock>.steal) older than this is an orphan from a holder that died mid-steal. Its critical section takes
// milliseconds, so a long timeout only delays recovery; a short one would let two stealers in at once.
export const STEAL_GUARD_STALE_MS = 10000;
// Total budget for retrying an EPERM/EACCES create (Windows "delete-pending": the directory entry is
// gone but the name is not yet reclaimable). 30ms was too short under AV/live scanners.
export const LOCK_CREATE_RETRY_BUDGET_MS = 100;
const LOCK_CREATE_RETRY_BACKOFF_MAX_MS = 20; // per-attempt cap keeps the total budget deterministic
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function readLock(file) {
  try {
    const info = JSON.parse(readFileSync(file, 'utf8'));
    return info && typeof info === 'object' ? info : null;
  } catch {
    return null;
  }
}

/**
 * O_EXCL create of `file` holding { pid, startedAt, ...body }. True if we now own it.
 * A write that fails after the create (EDQUOT/ENOSPC: a block quota or a full disk lets open(wx) through, idea-1644 review H1),
 * or comes up short, removes the file and rethrows: an empty or half-written lock would read as a holder mid-create, and as a
 * .steal guard it blocks every stealer for STEAL_GUARD_STALE_MS. The removal checks the inode, so a lock another process put
 * under the name meanwhile is never deleted.
 * The fs ops (`open`/`exists`/`write`/`close`/`fstat`/`stat`/`rm`), `sleep` and `budgetMs` are injectable for tests.
 */
export function tryCreateLock(
  file,
  pid = process.pid,
  { open = openSync, exists = existsSync, sleep = sleepSync, budgetMs = LOCK_CREATE_RETRY_BUDGET_MS, body, write = writeSync, close = closeSync, fstat = fstatSync, stat = statSync, rm = rmSync } = {},
) {
  const deadline = Date.now() + budgetMs;
  let fd;
  for (let attempt = 0; ; attempt++) {
    try {
      fd = open(file, 'wx');
      break;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      if (e.code === 'EPERM' || e.code === 'EACCES') {
        if (exists(file)) return false;
        // Delete-pending: the entry is gone but not yet reclaimable, so retry until the budget runs out.
        if (Date.now() < deadline) {
          const backoff = Math.min(2 * (attempt + 1), LOCK_CREATE_RETRY_BACKOFF_MAX_MS);
          sleep(Math.min(backoff, deadline - Date.now()));
          if (exists(file)) return false;
          continue;
        }
      }
      throw e;
    }
  }
  const data = Buffer.from(JSON.stringify({ pid, startedAt: Date.now(), ...body }));
  try {
    const n = write(fd, data);
    if (typeof n === 'number' && n < data.length) throw Object.assign(new Error(`short write to ${file} (${n} of ${data.length} bytes)`), { code: 'EIO' });
  } catch (e) {
    let ino = null;
    try {
      ino = fstat(fd).ino;
    } catch {}
    try {
      close(fd);
    } catch {}
    try {
      if (ino === null || stat(file).ino === ino) rm(file, { force: true });
    } catch {} // already gone
    throw e;
  }
  close(fd);
  return true;
}

export function releaseLock(file, pid = process.pid) {
  if (readLock(file)?.pid === pid) rmSync(file, { force: true });
}

/**
 * Start lock: O_EXCL file with a stale timeout (also stale when its owner pid is dead).
 * Returns true if acquired; false if another live process holds a fresh lock.
 * `body` adds fields to the lock JSON. `onSteal(old, reason)` runs before a stale holder's lock is removed
 * (reason "dead" | "stale"; not called for an unreadable lock). `createOpts` goes to every tryCreateLock (the lock and the steal
 * guard; tests inject fs faults there).
 */
export function acquireStartLock(file, { staleMs = STALE_START_LOCK_MS, alive = pidAlive, pid = process.pid, body, onSteal, guardStaleMs = STEAL_GUARD_STALE_MS, createOpts = {} } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryCreateLock(file, pid, { ...createOpts, body })) return true;
    const info = readLock(file);
    let age;
    try { age = Date.now() - statSync(file).mtimeMs; } catch { continue; } // vanished: retry
    if (info && alive(info.pid, info) && age < staleMs) return false;
    if (!info && age < 1000) return false; // created but not yet written
    if (!stealStaleLock(file, info, { pid, alive, onSteal, guardStaleMs, createOpts })) return false;
  }
  return false;
}

export const WORKTREE_CLEANUP_BUSY = 'worktree cleanup is in progress; retry shortly';
export const WORKTREE_RUN_LOCK_UNVERIFIABLE_MS = 5 * 60_000;
export const WORKTREE_RUN_LOCK_HEARTBEAT_MS = 60_000;
const WORKTREE_RUN_LOCK_BEAT_THROTTLE_MS = 30_000;
const INSPECT_CACHE_TTL_MS = 5_000;
const PROCESS_START_MS = Date.now() - Math.floor(process.uptime() * 1000);
const heldWorktreeRunLocks = new Map();
const inspectCache = new Map();

/**
 * True when an active sibling `.vs-trash-<unit>-<pid>-<ts>` directory exists for `cwd`, meaning `removeSweptWorktree`
 * moved the checkout out of its live path while deleting it and may still restore it on failure (idea-2785 M1 / idea-3484b).
 * Orphan trash directories left behind by a dead or recycled-PID cleanup process return false so they cannot wedge agent
 * wakes with 409 WORKTREE_CLEANUP_BUSY forever.
 */
export function hasWorktreeTrash(
  cwd,
  {
    alive = pidAlive,
    inspect = inspectProcess,
    now = Date.now(),
    unverifiableStaleMs = WORKTREE_RUN_LOCK_UNVERIFIABLE_MS,
    processStartMs = PROCESS_START_MS,
  } = {},
) {
  if (typeof cwd !== 'string' || !cwd) return false;
  const resolved = path.resolve(cwd);
  const unit = path.basename(resolved);
  if (!unit) return false;
  const parent = path.dirname(resolved);
  let names;
  try {
    names = readdirSync(parent);
  } catch {
    return false;
  }
  const escaped = unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\.vs-trash-${escaped}-(\\d+)-(\\d+)$`, process.platform === 'win32' ? 'i' : '');
  return names.some((n) => {
    const m = re.exec(n);
    if (!m) return false;
    try {
      if (!lstatSync(path.join(parent, n)).isDirectory()) return false;
    } catch {
      return false;
    }
    const pid = Number(m[1]);
    const startedAt = Number(m[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(startedAt)) return false;
    if (!alive(pid)) return false;
    if (pid === process.pid) {
      return startedAt >= processStartMs - START_TOLERANCE_MS;
    }
    const age = now - startedAt;
    if (age >= 0 && age < START_TOLERANCE_MS) return true;
    const createdMs = cachedInspectProcess(pid, startedAt, inspect, now)?.createdMs;
    if (!Number.isFinite(createdMs)) {
      return age >= 0 && age < unverifiableStaleMs;
    }
    return createdMs <= startedAt + START_TOLERANCE_MS;
  });
}

function cachedInspectProcess(pid, startedAt, inspect, now = Date.now()) {
  if (inspect !== inspectProcess) return inspect(pid);
  const key = `${pid}:${startedAt}`;
  const hit = inspectCache.get(key);
  if (hit && now - hit.at < INSPECT_CACHE_TTL_MS) return hit.value;
  const value = inspect(pid);
  if (inspectCache.size > 64) inspectCache.clear();
  inspectCache.set(key, { at: now, value });
  return value;
}

// A recycled PID must not keep a stale lock alive. A matching owner still holds it; an unverifiable owner holds it only up
// to unverifiableStaleMs of lock-file mtime (refreshed by heartbeat / release.beat()) so a legitimate long holder (>5m) keeps
// its lock during slow inspection outages while a crashed holder whose PID was reused cannot wedge spawns forever (idea-2785 L1/M3).
// Default inspect calls are briefly cached to avoid synchronous PowerShell storms on Windows retry loops (idea-2785 L2).
export function acquireWorktreeRunLock(
  agentsDir,
  {
    alive = pidAlive,
    inspect = inspectProcess,
    unverifiableStaleMs = WORKTREE_RUN_LOCK_UNVERIFIABLE_MS,
    processStartMs = PROCESS_START_MS,
    heartbeatMs = WORKTREE_RUN_LOCK_HEARTBEAT_MS,
  } = {},
) {
  const file = path.resolve(agentsDir, '.worktree-run.lock');
  const ownerAlive = (pid, { startedAt } = {}) => {
    if (!alive(pid)) return false;
    const now = Date.now();
    // Same PID: only live if this process actually holds the lock, or a sibling thread started after this process booted.
    if (pid === process.pid) {
      const held = heldWorktreeRunLocks.get(file);
      if (held && held.startedAt === startedAt) return true;
      return Number.isFinite(startedAt) && startedAt >= processStartMs - START_TOLERANCE_MS;
    }
    // Skip process inspection for normal short contention (never short-circuit on future timestamps).
    if (Number.isFinite(startedAt) && now - startedAt >= 0 && now - startedAt < START_TOLERANCE_MS) return true;
    const createdMs = cachedInspectProcess(pid, startedAt, inspect, now)?.createdMs;
    if (!Number.isFinite(createdMs)) {
      let mtimeMs;
      try {
        mtimeMs = statSync(file).mtimeMs;
      } catch {
        return false;
      }
      return Number.isFinite(mtimeMs) && now - mtimeMs < unverifiableStaleMs;
    }
    return createdMs <= startedAt + START_TOLERANCE_MS;
  };
  if (!acquireStartLock(file, { staleMs: Infinity, alive: ownerAlive })) return null;
  const acquired = readLock(file);
  if (acquired) heldWorktreeRunLocks.set(file, acquired);
  let released = false;
  let lastBeat = Date.now();
  const beat = (force = true) => {
    if (released || !acquired) return false;
    const now = Date.now();
    if (!force && now - lastBeat < WORKTREE_RUN_LOCK_BEAT_THROTTLE_MS) return true;
    if (!holdsLock(file, acquired)) return false;
    try {
      const t = new Date(now);
      utimesSync(file, t, t);
      lastBeat = now;
      return true;
    } catch {
      return false;
    }
  };
  let timer = null;
  if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
    timer = setInterval(() => beat(true), heartbeatMs);
    timer.unref?.();
  }
  const release = () => {
    if (released) return;
    released = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    heldWorktreeRunLocks.delete(file);
    releaseLock(file);
  };
  release.beat = beat;
  return release;
}

const WORKTREE_LOG_DIRS_FILE = '.worktree-log-dirs.json';

export function worktreeLogDirs(agentsDir) {
  let text;
  try {
    text = readFileSync(path.join(agentsDir, WORKTREE_LOG_DIRS_FILE), 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return [agentsDir];
    throw err;
  }
  const dirs = JSON.parse(text);
  if (!Array.isArray(dirs) || !dirs.every((dir) => typeof dir === 'string' && path.isAbsolute(dir))) {
    throw new Error('invalid worktree log directories');
  }
  return [agentsDir, ...dirs];
}

// --dir may leave resumable records behind after changing log directories or stopping the runner.
export function registerWorktreeLogDir(agentsDir, logDir) {
  agentsDir = path.resolve(agentsDir);
  logDir = path.resolve(logDir);
  if (logDir === agentsDir) return;
  mkdirSync(agentsDir, { recursive: true });
  const release = acquireWorktreeRunLock(agentsDir);
  if (!release) throw new Error(WORKTREE_CLEANUP_BUSY);
  try {
    const dirs = worktreeLogDirs(agentsDir).slice(1);
    if (dirs.includes(logDir)) return;
    const file = path.join(agentsDir, WORKTREE_LOG_DIRS_FILE);
    writeFileSync(file + '.tmp', JSON.stringify([...dirs, logDir]));
    renameSync(file + '.tmp', file);
  } finally {
    release();
  }
}

const sameHolder = (a, b) => a?.pid === b?.pid && a?.startedAt === b?.startedAt;

/**
 * Remove the stale lock `seen` under <file>.steal. A check-then-rm without the guard lets two stealers both see the same
 * dead holder: A removes it and creates its own lock, then B's late rm deletes A's live lock and both "hold" it.
 * Under the guard the lock is re-read and removed only if it is still the holder we judged stale.
 * Returns false when another live process is mid-steal (the caller treats the lock as held).
 */
function stealStaleLock(file, seen, { pid, alive, onSteal, guardStaleMs, createOpts = {} }) {
  const guard = `${file}.steal`;
  if (!tryCreateLock(guard, pid, createOpts)) {
    let guardAge;
    try { guardAge = Date.now() - statSync(guard).mtimeMs; } catch { guardAge = Infinity; } // released meanwhile
    if (guardAge < guardStaleMs) return false;
    rmSync(guard, { force: true }); // orphaned by a holder that died mid-steal (no-op if it was released)
    // Take the guard in this same call, so clearing an orphan does not use up one of the caller's attempts.
    if (!tryCreateLock(guard, pid, createOpts)) return false; // another stealer got it first
  }
  try {
    const now = readLock(file);
    let age;
    try { age = Date.now() - statSync(file).mtimeMs; } catch { return true; } // released meanwhile: retry the create
    if (seen ? !sameHolder(now, seen) : now || age < 1000) return true; // replaced meanwhile: re-judge it
    if (seen) {
      try { onSteal?.(seen, alive(seen.pid, seen) ? "stale" : "dead"); } catch {} // a failed record must not wedge the lock
    }
    rmSync(file, { force: true });
    return true;
  } finally {
    releaseLock(guard, pid);
  }
}

/**
 * Runner lock: exclusive for the runner's lifetime. `isHealthy()` says whether the holder answers /health.
 * Returns { owned: true } if we hold it now, else { owned: false, holder } when a live runner owns the home.
 */
export async function acquireRunnerLock(home, { isHealthy, alive = pidAlive, bootGraceMs = STALE_START_LOCK_MS, guardStaleMs = STEAL_GUARD_STALE_MS } = {}) {
  const file = path.join(home, 'runner.lock');
  for (let attempt = 0; attempt < 5; attempt++) {
    if (tryCreateLock(file)) return { owned: true, file };
    const info = readLock(file);
    let mtimeAge;
    try { mtimeAge = Date.now() - statSync(file).mtimeMs; } catch { continue; } // vanished: retry the create
    // Created (O_EXCL) but not yet written: another runner is between open and write. Never remove it (review H2).
    if (!info && mtimeAge < 1000) return { owned: false, holder: null };
    if (info && info.pid !== process.pid && alive(info.pid)) {
      const age = Date.now() - (info.startedAt ?? 0);
      // Unpublished (runner.json was not written by this holder): still folding its roster before listen(), so it keeps the
      // lock for up to RUNNER_BOOT_MAX_MS. Published: the short grace, then /health decides.
      const booting = publishedBy(home, info) ? age < bootGraceMs : age < RUNNER_BOOT_MAX_MS;
      if (booting || (await isHealthy?.())) return { owned: false, holder: info.pid };
    }
    // Dead holder or live-but-unresponsive: take over, under the .steal guard and only if the lock still names the holder we
    // judged (a faster stealer may have replaced it while we awaited /health; its lock is then re-judged, never removed).
    if (!stealStaleLock(file, info, { pid: process.pid, alive, guardStaleMs })) return { owned: false, holder: readLock(file)?.pid ?? null };
  }
  return { owned: false, holder: readLock(file)?.pid ?? null };
}
