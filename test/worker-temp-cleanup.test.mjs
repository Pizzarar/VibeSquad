// idea-1842 & idea-1827: per-worker temp dir cleanup on exit + test tmp inode preflight.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Runner, WORKER_TMP_PREFIX, createWorkerTempDir, removeWorkerTempDir } from "../runner/runner.mjs";
import { isManagedDir } from "../runner/dir-guard.mjs";
import { checkTestTmp } from "../scripts/test-child-env.mjs";

function fakeAdapter() {
  const started = [];
  return {
    started,
    canPark: false,
    start({ id, env, onExit }) {
      const rec = { id, env, onExit, killed: false };
      started.push(rec);
      return {
        pid: 999999,
        send() {},
        kill() { rec.killed = true; },
      };
    },
  };
}

test("idea-1842: worker gets its own vs-w-* TMPDIR that is removed on exit without touching other workers", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vs-wt-clean-"));
  try {
    const adapter = fakeAdapter();
    const runner = new Runner({
      dir: path.join(root, "agents"),
      adapters: { claude: adapter },
      reaper: null,
      maxLive: 4,
    });
    const w1 = runner.create({ provider: "claude", cwd: root, meta: { role: "worker", team: "t", lane: "l" } });
    const w2 = runner.create({ provider: "claude", cwd: root, meta: { role: "worker", team: "t", lane: "l" } });
    const lead = runner.create({ provider: "claude", cwd: root, meta: { role: "lead", team: "t", lane: "l" } });
    await new Promise((r) => setTimeout(r, 20));

    const r1 = adapter.started.find((x) => x.id === w1);
    const r2 = adapter.started.find((x) => x.id === w2);
    const rl = adapter.started.find((x) => x.id === lead);
    assert.ok(r1 && r2 && rl);

    assert.ok(path.basename(r1.env.TMPDIR).startsWith(WORKER_TMP_PREFIX), r1.env.TMPDIR);
    assert.ok(path.basename(r2.env.TMPDIR).startsWith(WORKER_TMP_PREFIX), r2.env.TMPDIR);
    assert.notEqual(r1.env.TMPDIR, r2.env.TMPDIR);
    assert.equal(path.basename(rl.env.TMPDIR || "").startsWith(WORKER_TMP_PREFIX), false, "lead keeps shared TMPDIR");

    // Simulate worker 1 creating a shot/chromium dir inside its own TMPDIR, and worker 2 creating its own file.
    mkdirSync(path.join(r1.env.TMPDIR, "shots"), { recursive: true });
    writeFileSync(path.join(r1.env.TMPDIR, "shots", "a.png"), "x");
    writeFileSync(path.join(r2.env.TMPDIR, "keep.txt"), "y");

    // Worker 1 exits: only its own temp dir is removed; worker 2's remains intact.
    r1.onExit({ code: 0 });
    assert.equal(existsSync(r1.env.TMPDIR), false);
    assert.equal(existsSync(path.join(r2.env.TMPDIR, "keep.txt")), true);

    // Worker 2 exits: its own temp dir is removed.
    r2.onExit({ code: 0 });
    assert.equal(existsSync(r2.env.TMPDIR), false);
    runner.shutdown?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-1842: with reaper configured, worker temp dir is removed after reaper completes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vs-wt-reap-"));
  try {
    const adapter = fakeAdapter();
    let reaped = false;
    const runner = new Runner({
      dir: path.join(root, "agents"),
      adapters: { claude: adapter },
      reapDelayMs: 10,
      reaper: async () => { reaped = true; return { reaped: [], skipped: [] }; },
      maxLive: 2,
    });
    runner.create({ provider: "claude", cwd: root, meta: { role: "worker", team: "t", lane: "l" } });
    await new Promise((r) => setTimeout(r, 20));
    const rec = adapter.started[0];
    assert.ok(existsSync(rec.env.TMPDIR));
    rec.onExit({ code: 0 });
    // Still exists until reaper runs.
    assert.equal(existsSync(rec.env.TMPDIR), true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(reaped, true);
    assert.equal(existsSync(rec.env.TMPDIR), false);
    runner.shutdown?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-1842: removeWorkerTempDir refuses non-vs-w- dirs, symlinks, root itself, outside root, symlink ancestor escape, and other agent ids", () => {
  const outer = mkdtempSync(path.join(tmpdir(), "vs-wt-safe-"));
  const expectedRoot = path.join(outer, "expected-root");
  const outsideRoot = path.join(outer, "outside-root");
  mkdirSync(expectedRoot, { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  try {
    const other = path.join(expectedRoot, "other-dir");
    mkdirSync(other);
    assert.equal(removeWorkerTempDir(other, { root: expectedRoot }), false);
    assert.equal(existsSync(other), true);

    // Direct symlink to a directory
    const link = path.join(expectedRoot, `${WORKER_TMP_PREFIX}rn-123-link`);
    symlinkSync(other, link, "junction");
    assert.equal(removeWorkerTempDir(link, { root: expectedRoot, id: "rn-123" }), false);
    assert.equal(existsSync(other), true);

    // The root itself, even if its name starts with vs-w-
    const rootNamedLikeWorker = path.join(outer, `${WORKER_TMP_PREFIX}rn-123-root`);
    mkdirSync(rootNamedLikeWorker);
    assert.equal(removeWorkerTempDir(rootNamedLikeWorker, { root: rootNamedLikeWorker, id: "rn-123" }), false);
    assert.equal(existsSync(rootNamedLikeWorker), true);

    // Real vs-w-* dir outside expectedRoot
    const outsideDir = createWorkerTempDir("rn-123", { TMPDIR: outsideRoot });
    assert.ok(outsideDir && existsSync(outsideDir));
    assert.equal(removeWorkerTempDir(outsideDir, { root: expectedRoot, id: "rn-123" }), false);
    assert.equal(existsSync(outsideDir), true);

    // Symlink ancestor inside expectedRoot escaping to outsideRoot
    const escapeLink = path.join(expectedRoot, "escape-link");
    symlinkSync(outsideRoot, escapeLink, "junction");
    const viaEscape = path.join(escapeLink, path.basename(outsideDir));
    assert.equal(removeWorkerTempDir(viaEscape, { root: expectedRoot, id: "rn-123" }), false);
    assert.equal(existsSync(outsideDir), true);

    // Another agent's temp dir inside expectedRoot
    const otherAgentDir = createWorkerTempDir("rn-999", { TMPDIR: expectedRoot });
    assert.ok(otherAgentDir && existsSync(otherAgentDir));
    assert.equal(removeWorkerTempDir(otherAgentDir, { root: expectedRoot, id: "rn-123" }), false);
    assert.equal(existsSync(otherAgentDir), true);

    // Agent's own real temp dir inside expectedRoot: allowed
    const own = createWorkerTempDir("rn-123", { TMPDIR: expectedRoot });
    assert.ok(own && existsSync(own));
    assert.equal(removeWorkerTempDir(own, { root: expectedRoot, id: "rn-123" }), true);
    assert.equal(existsSync(own), false);

    // Clean up remaining test dirs using their own valid roots/ids
    assert.equal(removeWorkerTempDir(outsideDir, { root: outsideRoot, id: "rn-123" }), true);
    assert.equal(removeWorkerTempDir(otherAgentDir, { root: expectedRoot, id: "rn-999" }), true);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("dir-guard allows subdirs inside a worker's own vs-w-* TMPDIR while refusing loose siblings", () => {
  const base = mkdtempSync(path.join(tmpdir(), "vs-dg-base-"));
  const fakeHome = path.join(base, "home");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(path.join(base, ".git"));
  try {
    const workerTmp = createWorkerTempDir("rn-dg", { TMPDIR: base });
    const env = { ...process.env, HOME: fakeHome, TMPDIR: workerTmp };
    assert.equal(isManagedDir(path.join(workerTmp, "shots"), { env }), true);
    assert.equal(isManagedDir(path.join(base, "not-vs-dir-guard-probe"), { env }), false);
    removeWorkerTempDir(workerTmp);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("idea-1827: checkTestTmp fails fast on low free inodes and ignores files=0 filesystems", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vs-inode-check-"));
  try {
    const low = checkTestTmp(dir, {
      statfs: () => ({ bavail: 10 ** 7, bsize: 4096, files: 1_000_000, ffree: 500 }),
    });
    assert.equal(low.ok, false);
    assert.match(low.error, /500 free inodes/);

    const ok = checkTestTmp(dir, {
      statfs: () => ({ bavail: 10 ** 7, bsize: 4096, files: 1_000_000, ffree: 500_000 }),
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.freeInodes, 500_000);

    const noInodeTable = checkTestTmp(dir, {
      statfs: () => ({ bavail: 10 ** 7, bsize: 4096, files: 0, ffree: 0 }),
    });
    assert.equal(noInodeTable.ok, true);
    assert.equal(noInodeTable.freeInodes, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("w27-m1: worker temp dir is kept on rate-limit park and failed resume, but removed on both archive paths", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vs-wt-resumable-"));
  const createdDirs = [];
  try {
    let failNextResume = false;
    const started = [];
    const adapter = {
      canPark: true,
      start({ id, env, emit, onExit, resume }) {
        if (resume && failNextResume) {
          failNextResume = false;
          throw new Error("transient resume failure");
        }
        const rec = { id, env, emit, onExit, resume, killed: false };
        started.push(rec);
        if (env.TMPDIR) createdDirs.push(env.TMPDIR);
        return {
          pid: 999999,
          send() {},
          kill() { rec.killed = true; },
        };
      },
    };
    const runner = new Runner({
      dir: path.join(root, "agents"),
      adapters: { claude: adapter },
      reapDelayMs: 10,
      reaper: async () => ({ reaped: [], skipped: [] }),
      maxLive: 4,
    });

    // 1. Rate-limit park on exit: session is parked/resumable -> keep TMPDIR.
    const w1 = runner.create({ provider: "claude", cwd: root, meta: { role: "worker", team: "t", lane: "l" } });
    await new Promise((r) => setTimeout(r, 20));
    const r1 = started.find((x) => x.id === w1);
    assert.ok(r1);
    r1.emit("session", { sessionId: "sess-1" });
    writeFileSync(path.join(r1.env.TMPDIR, "keep.txt"), "state-1");
    r1.onExit({ code: 1, error: "HTTP 429 too many requests" });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(path.join(r1.env.TMPDIR, "keep.txt")), true, "rate-limit park must keep worker TMPDIR");

    // 2. Failed resume: _start throws with resume set -> must keep worker TMPDIR.
    failNextResume = true;
    runner.send(w1, "resume-attempt");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(path.join(r1.env.TMPDIR, "keep.txt")), true, "failed resume must keep worker TMPDIR");

    // 3. Archive already-parked worker (_reapArchivedNotLive): archive is end of run -> must remove TMPDIR.
    runner.archive(w1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(existsSync(r1.env.TMPDIR), false, "archiving a parked worker must remove its TMPDIR");

    // 4. Archive live parkable worker (_stopKeepingSession): archive is end of run -> must remove TMPDIR.
    const w2 = runner.create({ provider: "claude", cwd: root, meta: { role: "worker", team: "t", lane: "l" } });
    await new Promise((r) => setTimeout(r, 20));
    const r2 = started.find((x) => x.id === w2);
    assert.ok(r2);
    r2.emit("session", { sessionId: "sess-2" });
    writeFileSync(path.join(r2.env.TMPDIR, "drop2.txt"), "state-2");
    runner.archive(w2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(existsSync(r2.env.TMPDIR), false, "archiving a live parkable worker must remove its TMPDIR");

    runner.shutdown?.();
  } finally {
    for (const d of new Set(createdDirs)) removeWorkerTempDir(d);
    rmSync(root, { recursive: true, force: true });
  }
});
