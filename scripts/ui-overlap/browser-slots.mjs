// idea-3277: cap how many Chromium sessions run at once across ALL test processes.
// `node --test --test-concurrency=8` runs 8 files at once; each browser file launches Chromium (and many open several pages), so
// 8-10 browsers on one box starve each other: `context.newPage timed out after 30000ms`, `Target crashed`, composers measured
// before layout settles. Every file passes alone. A slot is an O_EXCL file under a machine-wide dir, held from launch until the
// browser disconnects/closes (or the owner pid dies), so the cap holds across processes. Soft by design: a wait that outlasts
// BROWSER_SLOT_WAIT_MS logs a warning and proceeds without a slot rather than failing or deadlocking (unless throwOnTimeout is set).
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { testLockDir } from "../../cli/fifo-queue.mjs";
import { pidAlive, readLock, tryCreateLock } from "../../runner/lock.mjs";
import { processStart } from "../../server/file-lock.mjs";

export const DEFAULT_BROWSER_SLOTS = 3;
export const BROWSER_SLOT_WAIT_MS = 240_000;
export const BROWSER_SLOT_STALE_MS = 15 * 60_000;
const POLL_MS = 150;
const START_CACHE_MS = 5_000;

const held = new AsyncLocalStorage();
/** Run `fn` marking that this async context already owns a slot (the proxy launch inside must not take a second one). */
export const runWithSlotHeld = (fn) => held.run(true, fn);
export const slotAlreadyHeld = () => held.getStore() === true;

/**
 * Slots exist for the test suite only: dev scripts (ui-overlap, ui-clicks, perf/typing-trace) and agent screenshot recipes must
 * neither queue behind suites nor hold slots tests wait on. `node --test` sets NODE_TEST_CONTEXT in every test process.
 * Always read from the real process env (the `env` option of acquireBrowserSlot only locates/sizes the slot dir).
 */
export const inTestContext = () => !!process.env.NODE_TEST_CONTEXT;

export function browserSlotCount(env = process.env) {
  const n = Math.floor(Number(env.VS_BROWSER_SLOTS));
  return n >= 1 ? n : DEFAULT_BROWSER_SLOTS;
}

/**
 * VS_BROWSER_SLOTS_DIR is the only override and resolves relative to the working directory.
 * The default ignores VIBESQUAD_TEST_LOCK_DIR: the hermetic preload gives every
 * test process its own, which would split the machine-wide cap into one dir per file.
 */
export function browserSlotsDir(env = process.env, opts) {
  const o = String(env.VS_BROWSER_SLOTS_DIR ?? "").trim();
  if (o) return path.resolve(o);
  const { VIBESQUAD_TEST_LOCK_DIR: _ignored, ...rest } = env;
  return path.join(testLockDir(rest, opts), "browser-slots");
}

/** Remove the slot file only if it is still ours: pid AND token match (a reaped holder must not free the reaper's slot). */
function releaseSlot(file, pid, token) {
  const info = readLock(file);
  if (info?.pid === pid && info.token === token) fs.rmSync(file, { force: true });
}

function readProcessStart(pid) {
  const start = processStart(pid);
  // Retain the raw /proc start ticks used by Linux browser slot records.
  return process.platform === "linux" ? start?.split("/").at(-1) : start;
}

function ownerAlive(info, now, startCache) {
  if (!pidAlive(info.pid)) return false;
  // Legacy records and unavailable process metadata fall back to PID liveness and the existing slot age limit.
  if (typeof info.processStart !== "string" || !info.processStart) return true;
  let current;
  if (process.platform === "linux" || info.pid === process.pid) {
    current = readProcessStart(info.pid);
  } else {
    // ps and PowerShell spawn subprocesses. Avoid doing that on every contention poll.
    const cached = startCache.get(info.pid);
    if (cached?.recorded === info.processStart && now - cached.checkedAt < START_CACHE_MS) {
      current = cached.start;
    } else {
      current = readProcessStart(info.pid);
      if (startCache.size >= 64) startCache.clear();
      startCache.set(info.pid, { checkedAt: Date.now(), recorded: info.processStart, start: current });
    }
  }
  return current === undefined || current === info.processStart;
}

function reapIfStale(file, staleMs, now, startCache) {
  const info = readLock(file);
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { return; }
  const startedAt = Number.isFinite(info?.startedAt) ? info.startedAt : mtime;
  const dead = info ? !ownerAlive(info, now, startCache) : now - mtime > 2_000; // an unreadable file may be mid-create: give it 2s
  if (!dead && now - startedAt <= staleMs) return;
  const again = readLock(file);
  if (again?.pid === info?.pid && again?.startedAt === info?.startedAt && again?.token === info?.token) {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Wait for a free slot and return `{ release }` (idempotent). Resolves with a no-op release when the slots dir is
 * unusable or when `waitMs` runs out with `throwOnTimeout: false`. When `throwOnTimeout: true`, throws a clear error
 * if `waitMs` is exhausted (so a dead holder cannot hang the suite).
 */
export async function acquireBrowserSlot({
  env = process.env,
  waitMs = BROWSER_SLOT_WAIT_MS,
  staleMs = BROWSER_SLOT_STALE_MS,
  pollMs = POLL_MS,
  signal,
  throwOnTimeout = false,
} = {}) {
  const noop = { release() {}, waitedMs: 0, slot: -1 };
  if (!inTestContext()) return noop;
  const dir = browserSlotsDir(env);
  const n = browserSlotCount(env);
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return noop; }
  const ownStart = readProcessStart(process.pid);
  const start = Date.now();
  const startCache = new Map();
  for (;;) {
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const file = path.join(dir, `slot-${i}.lock`);
      try {
        // Reap is read-then-rm, not atomic: two reapers can race and briefly over-admit. Accepted (soft cap, load shaper only).
        reapIfStale(file, staleMs, now, startCache);
        const token = randomUUID(); // ownership = pid + token: a holder reaped after staleMs must not free the reaper's slot
        if (tryCreateLock(file, process.pid, { body: { token, processStart: ownStart } })) {
          let done = false;
          const exit = () => releaseSlot(file, process.pid, token);
          process.once("exit", exit);
          return {
            slot: i,
            waitedMs: Date.now() - start,
            release() {
              if (done) return;
              done = true;
              process.off("exit", exit);
              try { releaseSlot(file, process.pid, token); } catch {}
            },
          };
        }
      } catch { return noop; }
    }
    if (signal?.aborted) return noop;
    const waitedMs = Date.now() - start;
    if (waitedMs >= waitMs) {
      if (throwOnTimeout) {
        throw new Error(`Timed out waiting for a browser slot after ${waitedMs}ms (limit ${waitMs}ms)`);
      }
      if (waitMs > 0) {
        console.warn(`[browser-slots] timed out waiting for a browser slot after ${waitedMs}ms (limit ${waitMs}ms); proceeding without a slot`);
      }
      return noop;
    }
    await new Promise((r) => setTimeout(r, pollMs + Math.floor(Math.random() * pollMs)));
  }
}
