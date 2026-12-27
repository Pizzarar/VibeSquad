// idea-4004: A server-only restart must NEVER promote to full and stop a live runner
// when runner /health times out.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { restartRuntime, GUARD_OUTCOME_PREFIX } from "../scripts/restart-runtime.mjs";

const tmpDirs = [];
const tmp = (prefix = "vs-4004-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});

const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

const BOOT_SHA = "1111111111111111111111111111111111111111";
const TARGET_SHA = "2222222222222222222222222222222222222222";
const T0 = Date.parse("2026-12-27T14:00:00.000Z");

async function createHelperWorld({
  runnerAlive = true,
  runnerCmd = null,
  healthMode = "timeout", // "timeout" | "ok" | "econnrefused"
  bootCommit = BOOT_SHA,
  targetCommit = TARGET_SHA,
} = {}) {
  const root = tmp("vs-4004-helper-");
  const home = path.join(root, "runner");
  const configDir = path.join(root, "config");
  const outDir = path.join(root, "vs");
  const runtimeDir = path.join(root, "runtime");
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  mkdirSync(path.join(runtimeDir, "server"), { recursive: true });
  mkdirSync(path.join(runtimeDir, "runner"), { recursive: true });
  writeFileSync(path.join(runtimeDir, "server", "serve.mjs"), "// stub serve\n");
  writeFileSync(path.join(runtimeDir, "runner", "server.mjs"), "// stub runner\n");
  writeFileSync(path.join(runtimeDir, "build-stamp.json"), JSON.stringify({ commit: targetCommit, builtAt: new Date(T0).toISOString() }));

  const w = {
    root,
    home,
    configDir,
    outDir,
    runtimeDir,
    runnerPid: 5001,
    serverPid: 6001,
    nextPid: 7000,
    alive: new Set(),
    cmds: new Map(),
    healthAttempts: 0,
    shutdownCalls: [],
    termCalls: [],
    killCalls: [],
    spawned: [],
    logs: [],
    serverUp: true,
    allSrvs: [],
    nowMs: T0,
  };

  const runnerToken = "token-4004";
  const runnerSrv = http.createServer((req, res) => {
    const url = req.url.split("?")[0];
    if (req.headers.authorization !== `Bearer ${runnerToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    if (req.method === "GET" && url === "/health") {
      w.healthAttempts += 1;
      if (healthMode === "ok") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, pid: w.runnerPid, running: 1, held: 0, heldAgents: [], heldWork: {}, hash: "h-1", bootCommit }));
      }
      res.writeHead(504);
      return res.end();
    }
    if (req.method === "POST" && url === "/shutdown") {
      w.shutdownCalls.push({ at: w.nowMs });
      w.alive.delete(w.runnerPid);
      res.writeHead(202, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404);
    res.end();
  });
  w.runnerPort = await listen(runnerSrv);
  w.allSrvs.push(runnerSrv);

  const lockStartedAt = w.nowMs - 20_000;
  writeFileSync(path.join(home, "token"), runnerToken);
  writeFileSync(
    path.join(home, "runner.lock"),
    JSON.stringify({ pid: w.runnerPid, startedAt: lockStartedAt }),
  );
  writeFileSync(
    path.join(home, "runner.json"),
    JSON.stringify({ port: w.runnerPort, pid: w.runnerPid, startedAt: lockStartedAt + 500, lockStartedAt }),
  );

  if (runnerAlive) {
    w.alive.add(w.runnerPid);
    w.cmds.set(w.runnerPid, runnerCmd ?? `node ${path.join(runtimeDir, "runner", "server.mjs")} --home ${home}`);
  }

  const serverSrv = http.createServer((req, res) => {
    if (req.url === "/api/health" && w.serverUp) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(503);
    res.end();
  });
  w.serverPort = await listen(serverSrv);
  w.allSrvs.push(serverSrv);
  w.alive.add(w.serverPid);
  w.cmds.set(w.serverPid, `node ${path.join(runtimeDir, "server", "serve.mjs")}`);

  const deps = {
    platform: "linux",
    serverStopMode: "graceful",
    now: () => w.nowMs,
    sleep: async (ms) => { w.nowMs += ms; },
    pidAlive: (pid) => w.alive.has(pid),
    procEnv: (pid) => (w.alive.has(pid) ? { VIBESQUAD_HOME: outDir } : null),
    procInfo: (pid) => (w.alive.has(pid) ? { pid, ppid: 1, cmd: w.cmds.get(pid) ?? "" } : null),
    listenerPid: (port) => (port === w.serverPort && w.serverUp && w.alive.has(w.serverPid) ? w.serverPid : null),
    httpCall: async (url) => {
      if (url.includes(`:${w.runnerPort}/health`)) {
        w.healthAttempts += 1;
        if (healthMode === "timeout") {
          const err = new Error("request timed out");
          err.code = "ETIMEDOUT";
          throw err;
        }
        if (healthMode === "econnrefused") {
          const err = new Error("connect ECONNREFUSED");
          err.code = "ECONNREFUSED";
          throw err;
        }
        return { status: 200, body: { ok: true, pid: w.runnerPid, running: 1, held: 0, heldAgents: [], heldWork: {}, hash: "h-1", bootCommit } };
      }
      if (url.includes(`:${w.runnerPort}/shutdown`)) {
        w.shutdownCalls.push({ at: w.nowMs });
        w.alive.delete(w.runnerPid);
        return { status: 202, body: { ok: true } };
      }
      if (url.includes(`:${w.runnerPort}/drain`)) {
        return { status: 200, body: { ok: true, drain: { until: w.nowMs + 60_000 } } };
      }
      if (url.includes(`:${w.serverPort}/api/health`)) {
        return w.serverUp ? { status: 200, body: { ok: true } } : { status: 503, body: {} };
      }
      return { status: 200, body: { ok: true } };
    },
    termGracefully: (pid) => {
      w.termCalls.push(pid);
      w.alive.delete(pid);
      if (pid === w.serverPid) w.serverUp = false;
    },
    killHard: (pid) => {
      w.killCalls.push(pid);
      w.alive.delete(pid);
      if (pid === w.serverPid) w.serverUp = false;
    },
    spawnDetached: (cmd, args, opts) => {
      const pid = ++w.nextPid;
      w.spawned.push({ pid, cmd, args, cwd: opts.cwd });
      if (args.some((a) => String(a).includes("serve.mjs"))) {
        w.serverPid = pid;
        w.alive.add(pid);
        w.cmds.set(pid, `${cmd} ${args.join(" ")}`);
        w.serverUp = true;
      }
      return pid;
    },
    runnerRestartNeeded: () => ({ needed: false, failClosed: false, reason: "no runner files changed", changed: [], closureSize: 12 }),
    withSyncLock: async (_dir, fn) => fn(),
    runVs: () => ({ ok: true, out: "" }),
  };

  const env = { ...process.env, VIBESQUAD_HOME: outDir, VIBESQUAD_RUNTIME_DIR: runtimeDir };
  const run = (extraOpts = {}) => restartRuntime(
    {
      home,
      outDir,
      configDir,
      runtimeDir,
      port: w.serverPort,
      expectedCommit: targetCommit,
      wait: false,
      stopTimeoutSec: 5,
      bootTimeoutSec: 5,
      ...extraOpts,
    },
    deps,
    env,
    (line) => w.logs.push(line),
  );

  return {
    w,
    run,
    close: async () => { for (const s of w.allSrvs) await close(s); },
  };
}

// (a) Live runner, /health times out, server-only -> helper retries then refuses; no promotion, runner not stopped.
test("(a) server-only refuses without promoting or stopping when live runner /health times out", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
  });
  try {
    const res = await run({ serverOnly: true });
    assert.equal(res.ok, false);
    assert.equal(res.mode, "server-only");
    assert.equal(res.promotedFrom, undefined, "must not promote to full");
    assert.equal(res.runnerRestarted, false);
    assert.equal(res.serverRestarted, false);
    assert.equal(w.shutdownCalls.length, 0, "must not send /shutdown to live runner");
    assert.ok(!w.termCalls.includes(w.runnerPid), "must not SIGTERM live runner");
    assert.ok(!w.killCalls.includes(w.runnerPid), "must not SIGKILL live runner");
    assert.ok(w.alive.has(w.runnerPid), "live runner must remain running");
    assert.ok(w.healthAttempts >= 5, `expected bounded /health retries, got ${w.healthAttempts}`);
    assert.match(res.errors.join("\n"), /did not answer \/health.*not promoted to full/i);
    assert.ok(res.runnerHealthTimeout && res.runnerHealthTimeout.pid === w.runnerPid);
    assert.deepEqual(res.runnerHealthTimeout.outcomes, ["ETIMEDOUT"]);
    assert.equal(res.runnerHealthTimeout.attempts, 5);
    const guardLine = w.logs.find((l) => l.includes(GUARD_OUTCOME_PREFIX));
    assert.ok(guardLine && guardLine.includes("runner-health-timeout"), "guard outcome must report runner-health-timeout");
  } finally {
    await stop();
  }
});

// (b) Runner process dead -> promotes to full as today.
test("(b) server-only still promotes to full when runner process is genuinely dead", async () => {
  const { run, close: stop } = await createHelperWorld({
    runnerAlive: false,
    healthMode: "econnrefused",
  });
  try {
    const res = await run({ serverOnly: true });
    assert.equal(res.mode, "full");
    assert.equal(res.promotedFrom, "server-only");
    assert.ok(res.promotionReason, "promotionReason should explain why it promoted");
  } finally {
    await stop();
  }
});

// (c) Explicit full with /health timing out -> unchanged.
test("(c) explicit full restart is unchanged when runner /health times out", async () => {
  const { run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
  });
  try {
    const res = await run({ serverOnly: false });
    assert.equal(res.mode, "full");
    assert.equal(res.promotedFrom, undefined);
    assert.equal(res.runnerHealthTimeout, undefined);
  } finally {
    await stop();
  }
});
