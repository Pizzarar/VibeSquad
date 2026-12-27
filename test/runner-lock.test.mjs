// tryCreateLock retry budget: a Windows delete-pending EPERM/EACCES (the directory entry is gone but the
// name is not yet reclaimable) is retried for ~LOCK_CREATE_RETRY_BUDGET_MS (100ms), not the old ~30ms, then
// gives up (rethrows) instead of hanging. The fs ops are injected so the failure mode is deterministic.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquireStartLock, acquireWorktreeRunLock, hasWorktreeTrash, readLock, tryCreateLock } from "../runner/lock.mjs";

function tmp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vs-lock-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const EPERM = () => Object.assign(new Error("EPERM"), { code: "EPERM" });

test("tryCreateLock retries a transient EPERM/delete-pending until it clears within the budget", (t) => {
  const file = path.join(tmp(t), "runner.lock");
  const t0 = Date.now();
  let calls = 0;
  const open = (f, flags) => {
    calls++;
    // fails for the first ~60ms, then the delete-pending entry is reclaimable and the real create succeeds
    if (Date.now() - t0 < 60) throw EPERM();
    return openSync(f, flags);
  };
  assert.equal(tryCreateLock(file, process.pid, { open, exists: () => false }), true);
  assert.ok(calls >= 3, `retried before succeeding (calls=${calls})`);
  assert.ok(Date.now() - t0 >= 50, `retried past the old ~30ms budget (${Date.now() - t0}ms)`);
  assert.ok(existsSync(file), "lock file written once open succeeded");
});

test("tryCreateLock gives up near the ~100ms budget on a persistent EPERM instead of hanging", { timeout: 5000 }, (t) => {
  const file = path.join(tmp(t), "runner.lock");
  const t0 = Date.now();
  assert.throws(() => tryCreateLock(file, process.pid, { open: () => { throw EPERM(); }, exists: () => false }), (e) => e.code === "EPERM");
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 80, `gave up after ${elapsed}ms, expected ~100ms`);
  assert.ok(elapsed < 2000, `did not hang (${elapsed}ms)`);
  assert.equal(existsSync(file), false, "no lock file left behind");
});

// idea-1644 review H1: under a block quota (EDQUOT) or a full disk (ENOSPC) open(wx) succeeds and the write fails. The empty
// file must not survive: it reads as a holder mid-create (1s) and, as a .steal guard, blocks every stealer for 10s.
const EDQUOT = () => Object.assign(new Error("EDQUOT: disk quota exceeded"), { code: "EDQUOT" });

test("tryCreateLock: a write that fails after O_EXCL removes the empty file and rethrows; the next create wins", (t) => {
  const file = path.join(tmp(t), "x.lock");
  assert.throws(() => tryCreateLock(file, 4242, { write: () => { throw EDQUOT(); } }), (e) => e.code === "EDQUOT");
  assert.equal(existsSync(file), false, "no 0-byte lock left behind");
  assert.equal(tryCreateLock(file, 4242), true);
  assert.equal(readLock(file).pid, 4242);
});

test("tryCreateLock: a short write (quota hit mid-buffer) is a failure too, and leaves no half-written lock", (t) => {
  const file = path.join(tmp(t), "x.lock");
  assert.throws(() => tryCreateLock(file, 4242, { write: () => 3 }), (e) => e.code === "EIO" && /short write/.test(e.message));
  assert.equal(existsSync(file), false);
});

test("tryCreateLock: the cleanup never removes a lock another process put under the name meanwhile", (t) => {
  const file = path.join(tmp(t), "x.lock");
  const write = (fd) => {
    rmSync(file); // a stealer judged our empty file and replaced it before our cleanup ran
    writeFileSync(file, JSON.stringify({ pid: 777, startedAt: 1 }));
    throw EDQUOT();
  };
  assert.throws(() => tryCreateLock(file, 4242, { write }), (e) => e.code === "EDQUOT");
  assert.equal(readLock(file)?.pid, 777, "the other process's lock is untouched");
});

test("acquireStartLock (runner start lock): a failed write throws and leaves neither the lock nor a .steal guard", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "starting.lock");
  const createOpts = { write: () => { throw EDQUOT(); } };
  assert.throws(() => acquireStartLock(file, { pid: 4242, createOpts }), (e) => e.code === "EDQUOT");
  assert.equal(existsSync(file), false);
  // A dead holder: the steal path creates the guard, whose write fails the same way.
  writeFileSync(file, JSON.stringify({ pid: 2147483646, startedAt: 1 }));
  assert.throws(() => acquireStartLock(file, { pid: 4242, alive: () => false, createOpts }), (e) => e.code === "EDQUOT");
  assert.equal(existsSync(`${file}.steal`), false, "no 0-byte steal guard left behind");
  assert.equal(readLock(file)?.pid, 2147483646, "the dead holder's lock is still there to steal");
  // Unchanged behaviour once the write works: the dead holder is taken over at once, a live one refuses.
  assert.equal(acquireStartLock(file, { pid: 4242, alive: (p) => p === 4242 }), true);
  assert.equal(readLock(file).pid, 4242);
  assert.equal(acquireStartLock(file, { pid: 5151, alive: (p) => p === 4242 }), false);
});

test("a worktree lock is recoverable after PID reuse and keeps a matching or unknown owner", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, ".worktree-run.lock");
  const pid = process.pid + 1;
  const startedAt = Date.now() - 60_000;
  writeFileSync(file, JSON.stringify({ pid, startedAt }));
  const alive = () => true;
  assert.equal(acquireWorktreeRunLock(dir, { alive, inspect: () => null }), null);
  assert.equal(acquireWorktreeRunLock(dir, { alive, inspect: () => ({ createdMs: startedAt - 1000 }) }), null);
  const release = acquireWorktreeRunLock(dir, { alive, inspect: () => ({ createdMs: startedAt + 20_000 }) });
  assert.equal(typeof release, "function");
  assert.equal(readLock(file).pid, process.pid);
  release();
  assert.equal(existsSync(file), false);
});

test("idea-2785 L1: stale same-PID orphan and long-unverifiable worktree locks are reclaimed", (t) => {
  const dir = tmp(t);
  const file = path.join(dir, ".worktree-run.lock");
  const now = Date.now();
  // Crashed predecessor at the same PID started before this process booted.
  writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: now - 60_000 }));
  const release1 = acquireWorktreeRunLock(dir, { alive: () => true, processStartMs: now });
  assert.equal(typeof release1, "function");
  release1();
  assert.equal(existsSync(file), false);

  // Unverifiable owner (inspect returns null) with old startedAt but fresh mtime is kept (idea-2785 M3).
  writeFileSync(file, JSON.stringify({ pid: process.pid + 2, startedAt: now - 10 * 60_000 }));
  assert.equal(acquireWorktreeRunLock(dir, { alive: () => true, inspect: () => null, unverifiableStaleMs: 5 * 60_000 }), null);

  // Unverifiable owner (inspect returns null) with stale mtime past unverifiableStaleMs is stolen instead of wedging forever.
  const staleDate = new Date(now - 10 * 60_000);
  utimesSync(file, staleDate, staleDate);
  const release2 = acquireWorktreeRunLock(dir, { alive: () => true, inspect: () => null, unverifiableStaleMs: 5 * 60_000 });
  assert.equal(typeof release2, "function");
  // release.beat() refreshes mtime so a long-running holder keeps the lock alive.
  utimesSync(file, staleDate, staleDate);
  assert.ok(Date.now() - statSync(file).mtimeMs > 5 * 60_000);
  assert.equal(release2.beat(), true);
  assert.ok(Date.now() - statSync(file).mtimeMs < 10_000);
  release2();
  assert.equal(existsSync(file), false);
});

test("hasWorktreeTrash: blocks on live cleanup owner, ignores dead-process and recycled-PID orphan trash", (t) => {
  const parent = tmp(t);
  const wt = path.join(parent, "u-trash-test");
  const now = Date.now();

  // Dead-process orphan trash must NOT wedge wakes with 409 forever.
  const deadTrash = path.join(parent, `.vs-trash-u-trash-test-999999-${now - 60_000}`);
  mkdirSync(deadTrash);
  assert.equal(hasWorktreeTrash(wt, { alive: () => false, now }), false);

  // Recycled-PID orphan trash (PID alive, but OS process created after the trash timestamp).
  assert.equal(
    hasWorktreeTrash(wt, {
      alive: () => true,
      inspect: () => ({ createdMs: now - 10_000 }),
      now,
    }),
    false,
  );

  // Live cleanup owner (PID alive and process started before the trash timestamp).
  assert.equal(
    hasWorktreeTrash(wt, {
      alive: () => true,
      inspect: () => ({ createdMs: now - 120_000 }),
      now,
    }),
    true,
  );

  // Unverifiable owner (inspect returns null): fresh within unverifiableStaleMs -> true, stale -> false.
  assert.equal(
    hasWorktreeTrash(wt, {
      alive: () => true,
      inspect: () => null,
      now,
      unverifiableStaleMs: 5 * 60_000,
    }),
    true,
  );
  assert.equal(
    hasWorktreeTrash(wt, {
      alive: () => true,
      inspect: () => null,
      now: now + 10 * 60_000,
      unverifiableStaleMs: 5 * 60_000,
    }),
    false,
  );

  // Same-PID trash: live current process -> true, crashed predecessor before processStartMs -> false.
  rmSync(deadTrash, { recursive: true, force: true });
  const samePidTrash = path.join(parent, `.vs-trash-u-trash-test-${process.pid}-${now - 60_000}`);
  mkdirSync(samePidTrash);
  assert.equal(hasWorktreeTrash(wt, { alive: () => true, now, processStartMs: now - 120_000 }), true);
  assert.equal(hasWorktreeTrash(wt, { alive: () => true, now, processStartMs: now }), false);
});

test("Solid474 M1: future startedAt timestamps do not short-circuit liveness checks", (t) => {
  const dir = tmp(t);
  const now = Date.now();
  const futureStartedAt = now + 60_000;

  // hasWorktreeTrash must call inspect instead of short-circuiting, and must not stay true forever when unverifiable.
  const wt = path.join(dir, "u-future-trash");
  const futureTrash = path.join(dir, `.vs-trash-u-future-trash-${process.pid + 3}-${futureStartedAt}`);
  mkdirSync(futureTrash);
  let trashInspected = false;
  assert.equal(
    hasWorktreeTrash(wt, {
      alive: () => true,
      inspect: () => {
        trashInspected = true;
        return null;
      },
      now,
      unverifiableStaleMs: 5 * 60_000,
    }),
    false,
  );
  assert.equal(trashInspected, true, "hasWorktreeTrash must inspect owner when startedAt is in the future");

  // acquireWorktreeRunLock must also inspect owner instead of short-circuiting on a future startedAt.
  const lockFile = path.join(dir, ".worktree-run.lock");
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid + 3, startedAt: futureStartedAt }));
  let lockInspected = false;
  const release = acquireWorktreeRunLock(dir, {
    alive: () => true,
    inspect: () => {
      lockInspected = true;
      return { createdMs: futureStartedAt + 20_000 };
    },
  });
  assert.equal(lockInspected, true, "acquireWorktreeRunLock must inspect owner when startedAt is in the future");
  assert.equal(typeof release, "function");
  release();
  assert.equal(existsSync(lockFile), false);
});
