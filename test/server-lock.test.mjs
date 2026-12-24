import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SERVER_LOCK_HELD,
  SERVER_LOCK_REAP_TIMEOUT,
  SERVER_LOCK_REAP_TIMEOUT_MS,
  acquireServerLock,
  serverLockPath,
} from "../server/serve.mjs";
import { REAP_GUARD_STALE_MS, processStart } from "../server/file-lock.mjs";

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

function canConnect(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on("error", () => resolve(false));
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

async function startFakeRunner(t, homeDir) {
  const requests = [];
  const openStreams = new Set();
  const srv = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": ok\n\n");
      openStreams.add(res);
      req.on("close", () => openStreams.delete(res));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (pathname === "/health") return res.end(JSON.stringify({ ok: true }));
    if (pathname === "/agents") return res.end(JSON.stringify({ agents: [] }));
    return res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  const runnerDir = path.join(homeDir, "runner");
  mkdirSync(runnerDir, { recursive: true });
  writeFileSync(path.join(runnerDir, "runner.json"), JSON.stringify({ port, pid: process.pid, startedAt: Date.now() }));
  writeFileSync(path.join(runnerDir, "token"), "fake-runner-token\n");
  t.after(async () => {
    for (const res of openStreams) {
      try { res.end(); } catch {}
    }
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  });
  return { port, requests };
}

async function waitForCondition(pred, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(pred(), `Timed out waiting for condition after ${timeoutMs}ms`);
}

function serverEnv(homeDir, port) {
  return {
    ...process.env,
    VIBESQUAD_HOME: homeDir,
    VIBESQUAD_PORT: String(port),
    VIBESQUAD_LAN: "0",
    VIBESQUAD_START_RUNNER: "0",
    // Runner hooks intentionally ON so the test proves isMain takes server.lock before startRunnerLifecycle() and runner calls.
    VS_RUNNER_HOOKS: "1",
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

function createBootSpy(t, dir) {
  const traceFile = path.join(dir, "boot-spy.log");
  const hookFile = path.join(dir, "boot-spy-hook.mjs");
  writeFileSync(hookFile, `
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
const trace = ${JSON.stringify(traceFile)};
registerHooks({
  load(url, context, nextLoad) {
    const res = nextLoad(url, context);
    if (typeof res.source !== "string" && !Buffer.isBuffer(res.source)) return res;
    let src = res.source.toString("utf8");
    if (url.endsWith("/server/serve.mjs")) {
      src = src.replace(
        "serverLock = acquireServerLock({ homeDir: vsHome() });",
        "serverLock = acquireServerLock({ homeDir: vsHome() }); (await import('node:fs')).appendFileSync(" + JSON.stringify(trace) + ", 'acquireServerLock:done\\\\n');",
      ).replace(
        'server.listen(port, "127.0.0.1", async () => {',
        '(await import("node:fs")).appendFileSync(' + JSON.stringify(trace) + ', "server.listen:before\\\\n"); server.listen(port, "127.0.0.1", async () => {',
      );
      return { ...res, source: src };
    }
    if (url.endsWith("/server/backend/runner-lifecycle.mjs")) {
      src = src.replace(
        "export async function startRunnerLifecycle(",
        "export async function startRunnerLifecycle(...__a) { (await import('node:fs')).appendFileSync(" + JSON.stringify(trace) + ", 'startRunnerLifecycle\\\\n'); return __origStartRunnerLifecycle(...__a); } async function __origStartRunnerLifecycle(",
      );
      return { ...res, source: src };
    }
    if (url.endsWith("/server/vibesquad-api.mjs")) {
      src = src.replace(
        "export function createVibesquadMiddleware(",
        "import { appendFileSync as __spyAppend } from 'node:fs'; export function createVibesquadMiddleware(...__a) { __spyAppend(" + JSON.stringify(trace) + ", 'createVibesquadMiddleware\\\\n'); return __origCreateVibesquadMiddleware(...__a); } function __origCreateVibesquadMiddleware(",
      );
      return { ...res, source: src };
    }
    if (url.endsWith("/server/studio-scheduler.mjs")) {
      src = src.replace(
        "export async function migrateWaveState(",
        "import { appendFileSync as __spyAppend } from 'node:fs'; export async function migrateWaveState(...__a) { __spyAppend(" + JSON.stringify(trace) + ", 'migrateWaveState\\\\n'); return __origMigrateWaveState(...__a); } async function __origMigrateWaveState(",
      );
      return { ...res, source: src };
    }
    return res;
  },
});
`);
  const readTrace = () => (existsSync(traceFile) ? readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean) : []);
  const clearTrace = () => rmSync(traceFile, { force: true });
  return { hookFile, traceFile, readTrace, clearTrace };
}

test("second server exits SERVER_LOCK_HELD before startRunnerLifecycle, migration, reconcile, or wave routes", async (t) => {
  const homeDir = makeHome(t);
  const lockFile = serverLockPath(homeDir);
  const runner = await startFakeRunner(t, homeDir);
  const spy = createBootSpy(t, homeDir);

  // 1. Real server 1 boots with VS_RUNNER_HOOKS=1, acquires server.lock, starts runner lifecycle, and hits the fake runner.
  const port1 = await getFreePort();
  const port2 = await getFreePort();
  const child1 = spawn(process.execPath, ["--import", spy.hookFile, serveScript], {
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
  await waitForCondition(() => runner.requests.length > 0, 5000);
  assert.ok(
    runner.requests.length > 0,
    "sanity check: first server with VS_RUNNER_HOOKS=1 must contact the runner",
  );
  assert.ok(
    spy.readTrace().includes("startRunnerLifecycle"),
    `sanity check: spy must observe startRunnerLifecycle on first server; saw ${JSON.stringify(spy.readTrace())}`,
  );
  // L1: verify boot order: server.lock < migrateWaveState < getApi() (createVibesquadMiddleware) < server.listen < startRunnerLifecycle.
  const trace1 = spy.readTrace();
  const lockIdx = trace1.indexOf("acquireServerLock:done");
  const migrateIdx = trace1.indexOf("migrateWaveState");
  const apiIdx = trace1.indexOf("createVibesquadMiddleware");
  const listenIdx = trace1.indexOf("server.listen:before");
  const runnerIdx = trace1.indexOf("startRunnerLifecycle");
  assert.ok(lockIdx >= 0, `expected acquireServerLock:done in trace; saw ${JSON.stringify(trace1)}`);
  assert.ok(migrateIdx > lockIdx, `expected migrateWaveState after server.lock; saw ${JSON.stringify(trace1)}`);
  assert.ok(apiIdx > migrateIdx, `expected getApi()/createVibesquadMiddleware after migrateWaveState; saw ${JSON.stringify(trace1)}`);
  assert.ok(listenIdx > apiIdx, `expected getApi()/createVibesquadMiddleware before server.listen; saw ${JSON.stringify(trace1)}`);
  assert.ok(runnerIdx > listenIdx, `expected startRunnerLifecycle after server.listen; saw ${JSON.stringify(trace1)}`);

  // 2. Real server 2 on port2 against the same VIBESQUAD_HOME with VS_RUNNER_HOOKS=1 exits immediately with SERVER_LOCK_HELD.
  spy.clearTrace();
  const child2 = spawn(process.execPath, ["--import", spy.hookFile, serveScript], {
    env: serverEnv(homeDir, port2),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const res2 = await waitForExit(child2);
  assert.equal(res2.code, 1, `expected exit 1, got code=${res2.code} stderr=${res2.stderr}`);
  assert.match(res2.stderr, /SERVER_LOCK_HELD/);
  assert.doesNotMatch(res2.stdout, /VibeSquad serving/);
  assert.deepEqual(
    spy.readTrace(),
    [],
    `refused server 2 must never call startRunnerLifecycle or createVibesquadMiddleware; saw ${JSON.stringify(spy.readTrace())}`,
  );

  // Lock still belongs to server 1 unchanged; port2 never listened (no routes enabled); no scheduler state created.
  const holderAfter = JSON.parse(readFileSync(lockFile, "utf8"));
  assert.deepEqual(holderAfter, holderBefore);
  assert.equal(await canConnect(port2), false, "refused server must not bind port or enable routes");
  assert.equal(existsSync(path.join(homeDir, "studio-scheduler", "state.json")), false);

  child1.kill("SIGTERM");
  await waitForExit(child1);

  // 3. Zero-noise runner probe: hold server.lock in-process, clear runner request log & spy trace, and spawn a refused
  //    isMain child with VS_RUNNER_HOOKS=1. Proves the refused child makes ZERO calls to the runner, startRunnerLifecycle,
  //    or createVibesquadMiddleware.
  runner.requests.length = 0;
  spy.clearTrace();
  const held = acquireServerLock({ homeDir, bootId: "held-in-test" });
  t.after(() => held.release());
  const port3 = await getFreePort();
  const child3 = spawn(process.execPath, ["--import", spy.hookFile, serveScript], {
    env: serverEnv(homeDir, port3),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const res3 = await waitForExit(child3);
  assert.equal(res3.code, 1, `expected exit 1, got code=${res3.code} stderr=${res3.stderr}`);
  assert.match(res3.stderr, /SERVER_LOCK_HELD/);
  assert.deepEqual(
    spy.readTrace(),
    [],
    `refused server 3 must never call startRunnerLifecycle or createVibesquadMiddleware; saw ${JSON.stringify(spy.readTrace())}`,
  );
  assert.deepEqual(
    runner.requests,
    [],
    `refused server must not call the runner before exiting SERVER_LOCK_HELD; saw: ${JSON.stringify(runner.requests)}`,
  );
  assert.equal(await canConnect(port3), false, "refused server must not bind port or enable routes");
  held.release();
});

test("server.lock keeps polling while stale lock reap guard is briefly held, and uses SERVER_LOCK_REAP_TIMEOUT on timeout", async (t) => {
  const homeDir = makeHome(t);
  const lockFile = serverLockPath(homeDir);
  const reapFile = `${lockFile}.reap`;
  mkdirSync(path.dirname(lockFile), { recursive: true });

  // Stale lock + briefly held .reap guard -> must keep polling and acquire once .reap is released (not throw SERVER_LOCK_HELD).
  writeFileSync(lockFile, JSON.stringify({
    pid: 2147483000,
    bootId: "stale-boot",
    startedAt: Date.now(),
    processStart: "boot-1/100",
  }));
  writeFileSync(reapFile, JSON.stringify({ pid: process.ppid, startedAt: Date.now() }));
  const releaser = spawn(process.execPath, [
    "-e",
    `setTimeout(() => { try { require("node:fs").rmSync(${JSON.stringify(reapFile)}, { force: true }); } catch {} }, 60);`,
  ], { stdio: "ignore" });
  t.after(() => {
    if (releaser.exitCode === null) releaser.kill("SIGKILL");
  });

  const acquired = acquireServerLock({
    homeDir,
    bootId: "after-brief-reap",
    alive: () => false,
    reapTimeoutMs: 2000,
    pollMs: 10,
  });
  assert.equal(acquired.bootId, "after-brief-reap");
  assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).bootId, "after-brief-reap");
  acquired.release();
  await waitForExit(releaser);

  // Stale lock + stuck .reap guard past bounded deadline -> throws SERVER_LOCK_REAP_TIMEOUT (never SERVER_LOCK_HELD).
  writeFileSync(lockFile, JSON.stringify({
    pid: 2147483000,
    bootId: "stale-stuck",
    startedAt: Date.now(),
    processStart: "boot-1/100",
  }));
  writeFileSync(reapFile, JSON.stringify({ pid: process.ppid, startedAt: Date.now() }));
  t.after(() => rmSync(reapFile, { force: true }));
  assert.throws(
    () => acquireServerLock({
      homeDir,
      bootId: "never-acquired",
      alive: () => false,
      reapTimeoutMs: 60,
      pollMs: 10,
    }),
    (err) => err?.code === SERVER_LOCK_REAP_TIMEOUT && err?.code !== SERVER_LOCK_HELD,
  );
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
  let mkdirCalls = 0;
  assert.throws(
    () => acquireServerLock({
      homeDir,
      alive: () => true,
      getProcessStart: (pid) => (pid === process.ppid ? "boot-1/100" : processStart(pid)),
      mkdirFn: (...args) => { mkdirCalls++; return mkdirSync(...args); },
    }),
    (err) => err?.code === SERVER_LOCK_HELD && err.holder?.bootId === "ancient-boot",
  );
  assert.equal(mkdirCalls, 0, "refused boot must not call mkdir on <home>/studio-scheduler");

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

test("server.lock acquires when a dead .reap guard is just under REAP_GUARD_STALE_MS", (t) => {
  assert.ok(
    SERVER_LOCK_REAP_TIMEOUT_MS > REAP_GUARD_STALE_MS,
    `SERVER_LOCK_REAP_TIMEOUT_MS (${SERVER_LOCK_REAP_TIMEOUT_MS}) must be strictly greater than REAP_GUARD_STALE_MS (${REAP_GUARD_STALE_MS})`,
  );
  const homeDir = makeHome(t);
  const lockFile = serverLockPath(homeDir);
  const reapFile = `${lockFile}.reap`;
  mkdirSync(path.dirname(lockFile), { recursive: true });

  writeFileSync(lockFile, JSON.stringify({
    pid: 2147483000,
    bootId: "stale-dead-reaper",
    startedAt: Date.now() - 10_000,
    processStart: "boot-1/100",
  }));
  writeFileSync(reapFile, JSON.stringify({ pid: 2147483001, startedAt: Date.now() }));
  // Set .reap mtime to just under REAP_GUARD_STALE_MS ago so acquireServerLock must outlast the guard's remaining age.
  const almostStale = new Date(Date.now() - (REAP_GUARD_STALE_MS - 150));
  utimesSync(reapFile, almostStale, almostStale);
  t.after(() => rmSync(reapFile, { force: true }));

  const acquired = acquireServerLock({
    homeDir,
    bootId: "after-dead-reap-guard",
    alive: () => false,
    pollMs: 10,
  });
  t.after(() => acquired.release());
  assert.equal(acquired.bootId, "after-dead-reap-guard");
  assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).bootId, "after-dead-reap-guard");
});
