import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SERVER_LOCK_HELD,
  acquireServerLock,
  bootServerWithLock,
  getServerLockState,
  serverLockPath,
} from "../server/serve.mjs";
import { processStart } from "../server/file-lock.mjs";

const serveScript = fileURLToPath(new URL("../server/serve.mjs", import.meta.url));

function makeHome(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vs-server-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitForOutput(child, pattern, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern}; output:\n${out}`));
    }, timeoutMs);
    const onData = (chunk) => {
      out += chunk.toString("utf8");
      if (pattern.test(out)) {
        cleanup();
        resolve(out);
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`Process exited early (code=${code} signal=${signal}) before matching ${pattern}; output:\n${out}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", onExit);
  });
}

function waitForExit(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out waiting for child exit; stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.stdout?.on("data", (c) => { stdout += c.toString("utf8"); });
    child.stderr?.on("data", (c) => { stderr += c.toString("utf8"); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function serverEnv(homeDir, port) {
  return {
    ...process.env,
    VIBESQUAD_HOME: homeDir,
    VIBESQUAD_PORT: String(port),
    VIBESQUAD_START_RUNNER: "0",
    VS_RUNNER_HOOKS: "0",
    VS_QUOTA_ALERT: "0",
    VS_USAGE_WEEKLY: "0",
    VS_CREDIT_GUARD: "0",
    VS_GO_USAGE: "0",
    VS_GROK_USAGE: "0",
    VS_USAGE_WARM: "0",
    VS_TOKEN_WATCH: "0",
    VS_TOKEN_FLAG_SWEEP: "0",
    VS_SEAT_RECOVERY: "0",
    VS_DISK_ALARM: "0",
    VS_IDLE_KICK: "0",
    VS_TEMP_TTL: "0",
    VS_WORKTREE_AUTOSWEEP: "0",
  };
}

test("second server exits SERVER_LOCK_HELD before startRunnerLifecycle, migration, reconcile, or wave routes", async (t) => {
  const homeDir = makeHome(t);
  const lockFile = serverLockPath(homeDir);

  // 1. Direct boot-sequence ordering proof: lock is held before runner, migration, reconcile, and wave routes.
  const order = [];
  let waveRoutesEnabled = false;
  const firstLock = await bootServerWithLock({
    homeDir,
    bootId: "boot-first",
    startRunner: (lock) => {
      assert.equal(lock.stillOwned(), true);
      assert.equal(getServerLockState().held, true);
      assert.equal(waveRoutesEnabled, false);
      order.push("startRunnerLifecycle");
    },
    migrateWaves: () => { order.push("migrateWaves"); },
    reconcileWaves: () => { order.push("reconcileWaves"); },
    enableWaveRoutes: () => {
      waveRoutesEnabled = true;
      order.push("enableWaveRoutes");
    },
  });
  assert.ok(firstLock);
  assert.deepEqual(order, ["startRunnerLifecycle", "migrateWaves", "reconcileWaves", "enableWaveRoutes"]);

  // Second boot while firstLock is held: refused with SERVER_LOCK_HELD, none of the hooks run.
  const secondCalls = [];
  let lockError = null;
  let secondWaveRoutes = false;
  const secondLock = await bootServerWithLock({
    homeDir,
    bootId: "boot-second",
    startRunner: () => { secondCalls.push("startRunnerLifecycle"); },
    migrateWaves: () => { secondCalls.push("migrateWaves"); },
    reconcileWaves: () => { secondCalls.push("reconcileWaves"); },
    enableWaveRoutes: () => {
      secondWaveRoutes = true;
      secondCalls.push("enableWaveRoutes");
    },
    onLockHeld: (err) => { lockError = err; },
  });
  assert.equal(secondLock, null);
  assert.equal(lockError?.code, SERVER_LOCK_HELD);
  assert.deepEqual(secondCalls, []);
  assert.equal(secondWaveRoutes, false);
  firstLock.release();
  assert.equal(existsSync(lockFile), false);

  // 2. Real two-process proof: server 1 holds <vsHome>/studio-scheduler/server.lock on port1;
  //    server 2 on port2 against the same VIBESQUAD_HOME exits immediately with SERVER_LOCK_HELD
  //    before touching the runner or any state.
  const port1 = await getFreePort();
  const port2 = await getFreePort();
  const child1 = spawn(process.execPath, [serveScript], {
    env: serverEnv(homeDir, port1),
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child1.exitCode === null) child1.kill("SIGTERM");
  });

  await waitForOutput(child1, /VibeSquad serving/);
  assert.equal(existsSync(lockFile), true, "first server must hold server.lock");
  const holderBefore = JSON.parse(readFileSync(lockFile, "utf8"));
  assert.equal(holderBefore.pid, child1.pid);
  assert.equal(typeof holderBefore.bootId, "string");
  assert.ok(holderBefore.bootId.length > 0);
  assert.equal(typeof holderBefore.startedAt, "number");

  const child2 = spawn(process.execPath, [serveScript], {
    env: serverEnv(homeDir, port2),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const res2 = await waitForExit(child2);
  assert.equal(res2.code, 1, `expected exit 1, got code=${res2.code} stderr=${res2.stderr}`);
  assert.match(res2.stderr, /SERVER_LOCK_HELD/);
  assert.doesNotMatch(res2.stdout, /VibeSquad serving/);

  // Lock still belongs to server 1 unchanged; no scheduler state was created by server 2.
  const holderAfter = JSON.parse(readFileSync(lockFile, "utf8"));
  assert.deepEqual(holderAfter, holderBefore);
  assert.equal(existsSync(path.join(homeDir, "studio-scheduler", "state.json")), false);

  child1.kill("SIGTERM");
  await waitForExit(child1);
});

test("server.lock writes pid, bootId, processStart, startedAt and refuses live holder regardless of age", (t) => {
  const homeDir = makeHome(t);
  const lockFile = serverLockPath(homeDir);
  mkdirSync(path.dirname(lockFile), { recursive: true });

  // Very old lock from a live holder (staleMs: Infinity -> never reaped by age alone).
  writeFileSync(lockFile, JSON.stringify({
    pid: process.ppid,
    bootId: "ancient-boot",
    startedAt: 1,
    processStart: "boot-1/100",
  }));
  assert.throws(
    () => acquireServerLock({
      homeDir,
      alive: () => true,
      getProcessStart: (pid) => (pid === process.ppid ? "boot-1/100" : processStart(pid)),
    }),
    (err) => err?.code === SERVER_LOCK_HELD && err.holder?.bootId === "ancient-boot",
  );

  // Clean acquire writes pid, bootId, startedAt, and processStart (when available).
  rmSync(lockFile, { force: true });
  const handle = acquireServerLock({
    homeDir,
    bootId: "fresh-boot",
    getProcessStart: () => "boot-2/200",
  });
  t.after(() => handle.release());
  const written = JSON.parse(readFileSync(lockFile, "utf8"));
  assert.equal(written.pid, process.pid);
  assert.equal(written.bootId, "fresh-boot");
  assert.equal(written.processStart, "boot-2/200");
  assert.equal(typeof written.startedAt, "number");
});

test("server.lock treats unknown processStart as live (never death) and reaps only on !pidAlive or processStart mismatch", (t) => {
  const homeDir = makeHome(t);
  const lockFile = serverLockPath(homeDir);
  mkdirSync(path.dirname(lockFile), { recursive: true });

  // Live pid + unknown processStart -> NOT death -> must refuse SERVER_LOCK_HELD.
  writeFileSync(lockFile, JSON.stringify({
    pid: process.ppid,
    bootId: "unknown-start-boot",
    startedAt: Date.now(),
    processStart: "boot-1/100",
  }));
  assert.throws(
    () => acquireServerLock({
      homeDir,
      alive: () => true,
      getProcessStart: () => undefined,
    }),
    { code: SERVER_LOCK_HELD },
  );

  // Live pid + processStart mismatch (PID reuse) -> reaped and acquired.
  const reapedReuse = acquireServerLock({
    homeDir,
    bootId: "after-reuse",
    alive: () => true,
    getProcessStart: (pid) => (pid === process.ppid ? "boot-2/999" : "boot-2/500"),
  });
  assert.equal(reapedReuse.bootId, "after-reuse");
  assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).bootId, "after-reuse");
  reapedReuse.release();

  // Dead pid -> reaped and acquired.
  writeFileSync(lockFile, JSON.stringify({
    pid: 2147483000,
    bootId: "dead-boot",
    startedAt: Date.now(),
    processStart: "boot-1/100",
  }));
  const reapedDead = acquireServerLock({
    homeDir,
    bootId: "after-dead",
    alive: () => false,
    getProcessStart: () => undefined,
  });
  assert.equal(reapedDead.bootId, "after-dead");
  reapedDead.release();
});

test("server.lock release removes lock only while still owned by the same pid and bootId", (t) => {
  const homeDir = makeHome(t);
  const lockFile = serverLockPath(homeDir);
  const handle = acquireServerLock({ homeDir, bootId: "owner-1" });
  // Simulate successor replacing lock.
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid + 1, bootId: "owner-2", startedAt: Date.now() }));
  assert.equal(handle.stillOwned(), false);
  handle.release();
  assert.equal(existsSync(lockFile), true);
  assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).bootId, "owner-2");
});
