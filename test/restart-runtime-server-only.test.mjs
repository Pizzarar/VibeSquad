// Calm Restarts U1 (Phase 2): zero-drain --server-only in scripts/restart-runtime.mjs,
// bootCommit on runner/server.mjs GET /health, and cli/vs.mjs --server-only + S5 follow-ups (Solid457 M1, L1, L2).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createServer as createRunnerServer, readBootCommit } from "../runner/server.mjs";
import { parseArgs, restartRuntime, STARTED_LINE } from "../scripts/restart-runtime.mjs";
import { commandRestart, confirmRestartStarted } from "../cli/vs.mjs";

const tmpDirs = [];
const tmp = (prefix = "vs-u1-") => {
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
const call = (port, method, route, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (res) => {
    let s = "";
    res.on("data", (c) => { s += c; });
    res.on("end", () => resolve({ status: res.statusCode, body: s }));
  });
  req.on("error", reject);
  req.end(method === "POST" ? "{}" : undefined);
});

const BOOT_SHA = "1111111111111111111111111111111111111111";
const TARGET_SHA = "2222222222222222222222222222222222222222";
const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "solid" }] }];

/**
 * Hermetic fake machine for testing --server-only and promotion paths in scripts/restart-runtime.mjs.
 */
async function createWorld(opts = {}) {
  const {
    targetCommit = TARGET_SHA,
    runnerLive = true,
    runnerHealthy = true,
    liveNeeds = null,
    liveNeedsRaw = null,
    serverBootFails = false,
    platform = "linux",
    serverStopMode = "graceful",
    closureResult = { needed: false, failClosed: false, reason: "no runner files changed", changed: [], closureSize: 12 },
    withDeferral = false,
  } = opts;
  const bootCommit = "bootCommit" in opts ? opts.bootCommit : BOOT_SHA;
  const root = tmp("vs-u1-world-");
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
  if (targetCommit !== null) {
    writeFileSync(path.join(runtimeDir, "build-stamp.json"), JSON.stringify({ commit: targetCommit, builtAt: new Date().toISOString() }));
  }
  if (liveNeedsRaw !== null) {
    writeFileSync(path.join(runtimeDir, "live-needs.json"), liveNeedsRaw);
  } else if (liveNeeds !== null) {
    writeFileSync(path.join(runtimeDir, "live-needs.json"), JSON.stringify(liveNeeds));
  }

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
    drainCalls: [],
    shutdownCalls: [],
    termCalls: [],
    killCalls: [],
    spawned: [],
    syncLockEvents: [],
    closureCalls: [],
    serverUp: true,
    allSrvs: [],
    nowMs: Date.parse("2026-12-26T19:00:00.000Z"),
  };

  if (withDeferral) {
    const defAt = new Date(w.nowMs - 5 * 60_000).toISOString();
    writeFileSync(
      path.join(outDir, `restart-${defAt.replace(/[:.]/g, "-")}.json`),
      JSON.stringify({
        startedAt: new Date(w.nowMs - 6 * 60_000).toISOString(),
        finishedAt: defAt,
        dryRun: false,
        ok: false,
        errors: [],
        deferred: {
          held: 1,
          heldAgents: ["rn-w1"],
          running: 0,
          leads: [{ team: "u1-test-team", lane: "u1-test-lane", leadId: "rn-lead-u1", leadTitle: "U1Lead", heldAgents: ["rn-w1"], ask: "drain" }],
          unresolved: [],
        },
      }),
    );
  }

  // Fake runner HTTP server
  const runnerToken = "u1-test-token";
  const runnerSrv = http.createServer((req, res) => {
    const url = req.url.split("?")[0];
    if (req.headers.authorization !== `Bearer ${runnerToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    if (req.method === "GET" && url === "/health") {
      if (!runnerHealthy) {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false }));
      }
      const body = {
        ok: true,
        pid: w.runnerPid,
        running: 1, // active turn! --server-only must NOT drain or cut it
        held: withDeferral ? 1 : 0,
        heldAgents: withDeferral ? ["rn-w1"] : [],
        heldWork: withDeferral ? { "rn-w1": [{ pid: 9999, name: "node", cmd: "node suite.mjs" }] } : {},
        hash: "runner-hash-abc",
        ...(bootCommit !== undefined ? { bootCommit } : {}),
      };
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(body));
    }
    if (url === "/drain") {
      w.drainCalls.push({ method: req.method, at: w.nowMs });
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, drain: { until: w.nowMs + 60_000 } }));
    }
    if (req.method === "POST" && url === "/shutdown") {
      w.shutdownCalls.push({ at: w.nowMs });
      w.alive.delete(w.runnerPid);
      res.writeHead(202, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === "GET" && url === "/agents") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify([
        { id: "rn-w1", status: "running", meta: { labels: { team: "u1-test-team", lane: "u1-test-lane", role: "worker" } } },
        { id: "rn-lead-u1", status: "idle", meta: { labels: { team: "u1-test-team", lane: "u1-test-lane", role: "lead" } } },
      ]));
    }
    res.writeHead(404);
    res.end();
  });
  w.runnerPort = await listen(runnerSrv);
  w.allSrvs.push(runnerSrv);

  if (runnerLive) {
    w.alive.add(w.runnerPid);
    w.cmds.set(w.runnerPid, `node ${path.join(runtimeDir, "runner", "server.mjs")} --home ${home}`);
    writeFileSync(path.join(home, "token"), runnerToken);
    writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: w.runnerPort, pid: w.runnerPid, startedAt: w.nowMs - 10_000 }));
  }

  // Fake VS server HTTP server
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
    platform,
    serverStopMode,
    now: () => w.nowMs,
    sleep: async (ms) => { w.nowMs += ms; },
    pidAlive: (pid) => w.alive.has(pid),
    procEnv: (pid) => (w.alive.has(pid) ? { VIBESQUAD_HOME: outDir } : null),
    procInfo: (pid) => (w.alive.has(pid) ? { pid, ppid: 1, cmd: w.cmds.get(pid) ?? "" } : null),
    listenerPid: (port) => (port === w.serverPort && w.serverUp && w.alive.has(w.serverPid) ? w.serverPid : null),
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
        if (serverBootFails) {
          // Simulate immediate pre-listen crash (non-zero exit)
          w.alive.delete(pid);
          opts.onExit?.({ code: 1, signal: null });
        } else {
          w.serverPid = pid;
          w.alive.add(pid);
          w.cmds.set(pid, `${cmd} ${args.join(" ")}`);
          w.serverUp = true;
        }
      }
      return pid;
    },
    runnerRestartNeeded: (from, to, opts) => {
      w.closureCalls.push({ from, to, opts });
      return typeof closureResult === "function" ? closureResult(from, to, opts) : closureResult;
    },
    withSyncLock: async (dir, fn) => {
      w.syncLockEvents.push({ event: "acquire", dir });
      try {
        return await fn();
      } finally {
        w.syncLockEvents.push({ event: "release", dir });
      }
    },
  };

  const closeAll = async () => {
    for (const s of w.allSrvs) await close(s);
  };

  return { w, deps, closeAll };
}

// ---- 1. runner/server.mjs exposes bootCommit on GET /health ---------------------------------------------------------

test("U1: runner/server.mjs exposes bootCommit on GET /health (captured once at boot, null when missing/malformed)", async () => {
  const dir = tmp("vs-u1-stamp-");
  // Missing build-stamp.json -> null
  assert.equal(readBootCommit(dir), null);

  // Malformed build-stamp.json -> null
  writeFileSync(path.join(dir, "build-stamp.json"), "{bad json");
  assert.equal(readBootCommit(dir), null);

  // Non-hex commit -> null
  writeFileSync(path.join(dir, "build-stamp.json"), JSON.stringify({ commit: "not-a-sha!" }));
  assert.equal(readBootCommit(dir), null);

  // Valid commit -> lowercase sha
  writeFileSync(path.join(dir, "build-stamp.json"), JSON.stringify({ commit: BOOT_SHA.toUpperCase() }));
  assert.equal(readBootCommit(dir), BOOT_SHA);

  const runner = { live: new Map(), list: () => [] };
  const srv = createRunnerServer(runner, { token: "t", hash: "h", bootCommit: readBootCommit(dir) });
  const port = await listen(srv);
  try {
    // Overwrite build-stamp.json after boot: /health must STILL report the boot commit!
    writeFileSync(path.join(dir, "build-stamp.json"), JSON.stringify({ commit: TARGET_SHA }));
    const res = await call(port, "GET", "/health", { authorization: "Bearer t" });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.bootCommit, BOOT_SHA);
  } finally {
    await close(srv);
  }

  // Explicit null bootCommit -> null in /health
  const srvNull = createRunnerServer(runner, { token: "t", hash: "h", bootCommit: null });
  const portNull = await listen(srvNull);
  try {
    const res = await call(portNull, "GET", "/health", { authorization: "Bearer t" });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).bootCommit, null);
  } finally {
    await close(srvNull);
  }
});

// ---- 2. Zero-drain --server-only happy path -------------------------------------------------------------------------

test("U1: --server-only bounces serve.mjs only: runner stays same PID, 0 drain/shutdown calls, runner.json untouched, requestId + targetCommit recorded", async () => {
  assert.equal(parseArgs(["--server-only"]).serverOnly, true);
  assert.equal(parseArgs([]).serverOnly, false);

  const { w, deps, closeAll } = await createWorld({
    liveNeeds: { pending: { "server-restart": [{ commit: TARGET_SHA, at: new Date().toISOString() }] } },
  });
  try {
    const initialRunnerPid = w.runnerPid;
    const initialServerPid = w.serverPid;
    const runnerJsonBefore = readFileSync(path.join(w.home, "runner.json"), "utf8");

    const logs = [];
    const res = await restartRuntime(
      {
        serverOnly: true,
        home: w.home,
        port: w.serverPort,
        configDir: w.configDir,
        outDir: w.outDir,
        runtimeDir: w.runtimeDir,
        requestId: "rr-u1-happy",
        expectedCommit: TARGET_SHA,
        waitTimeoutSec: 30,
        stopTimeoutSec: 5,
        bootTimeoutSec: 10,
      },
      deps,
      { VIBESQUAD_HOME: w.outDir },
      (l) => logs.push(l),
    );

    assert.equal(res.ok, true, `expected ok=true, errors=${JSON.stringify(res.errors)}`);
    assert.equal(res.mode, "server-only");
    assert.equal(res.serverRestarted, true);
    assert.equal(res.runnerRestarted, false);
    assert.equal(res.requestId, "rr-u1-happy");
    assert.equal(res.targetCommit, TARGET_SHA);
    assert.equal(res.runnerPid, initialRunnerPid);
    assert.equal(w.alive.has(initialRunnerPid), true, "runner stayed alive");
    assert.equal(w.drainCalls.length, 0, "0 drain calls");
    assert.equal(w.shutdownCalls.length, 0, "0 runner /shutdown calls");
    assert.equal(w.termCalls.includes(initialServerPid), true, "old server stopped via SIGTERM");
    assert.notEqual(w.serverPid, initialServerPid, "new server spawned");
    assert.equal(readFileSync(path.join(w.home, "runner.json"), "utf8"), runnerJsonBefore, "runner.json untouched");
    assert.deepEqual(w.syncLockEvents.map((e) => e.event), ["acquire", "release"], "ran under sync.lock");
    assert.equal(w.closureCalls.length, 1);
    assert.equal(w.closureCalls[0].from, BOOT_SHA);
    assert.equal(w.closureCalls[0].to, TARGET_SHA);

    // Persisted result file matches schema
    const saved = JSON.parse(readFileSync(res.resultFile, "utf8"));
    assert.equal(saved.mode, "server-only");
    assert.equal(saved.serverRestarted, true);
    assert.equal(saved.runnerRestarted, false);
    assert.equal(saved.requestId, "rr-u1-happy");
    assert.equal(saved.targetCommit, TARGET_SHA);
    assert.equal(saved.ok, true);
  } finally {
    await closeAll();
  }
});

// ---- 3. Win32 / tree-kill refuses --server-only without touching anything --------------------------------------------

test("U1: win32 / tree-kill unconditionally refuses --server-only without promoting or touching processes", async () => {
  for (const cfg of [
    { platform: "win32", serverStopMode: "tree-kill" },
    { platform: "linux", serverStopMode: "tree-kill" },
  ]) {
    const { w, deps, closeAll } = await createWorld({ ...cfg, withDeferral: true });
    try {
      const res = await restartRuntime(
        {
          serverOnly: true,
          home: w.home,
          port: w.serverPort,
          configDir: w.configDir,
          outDir: w.outDir,
          runtimeDir: w.runtimeDir,
          waitTimeoutSec: 30,
          stopTimeoutSec: 5,
          bootTimeoutSec: 10,
          teams: [{ id: "u1-test-team", lanes: [{ id: "u1-test-lane" }] }],
        },
        deps,
        { VIBESQUAD_HOME: w.outDir },
        () => {},
      );
      assert.equal(res.ok, false);
      assert.equal(res.mode, "server-only");
      assert.equal(res.promotedFrom, undefined);
      assert.equal(res.drainGuardRefused, undefined, `must refuse before D2 drainGuard for ${JSON.stringify(cfg)}`);
      assert.ok(res.errors.some((e) => /server-only restart is not possible: platform .* requires full restart/.test(e)));
      assert.equal(w.termCalls.length, 0, "nothing stopped");
      assert.equal(w.killCalls.length, 0, "nothing killed");
      assert.equal(w.shutdownCalls.length, 0, "runner untouched");
      assert.equal(w.drainCalls.length, 0, "no drain");
      assert.equal(w.syncLockEvents.length, 0, "refused before sync.lock");
    } finally {
      await closeAll();
    }
  }
});

// ---- 4. Fail-closed refusals without promoting to full --------------------------------------------------------------

test("U1: missing/null bootCommit, changed runner closure, non-empty pending['runner-restart'], corrupt live-needs, or unhealthy runner fail closed -> refuse without promoting to full", async () => {
  const cases = [
    { name: "missing bootCommit", opts: { bootCommit: undefined } },
    { name: "null bootCommit", opts: { bootCommit: null } },
    { name: "runner closure changed", opts: { closureResult: { needed: true, failClosed: false, reason: "runner/server.mjs changed", changed: ["runner/server.mjs"], closureSize: 12 } } },
    { name: "pending runner-restart non-empty", opts: { liveNeeds: { pending: { "runner-restart": [{ commit: TARGET_SHA, at: new Date().toISOString() }] } } } },
    { name: "corrupt live-needs.json", opts: { liveNeedsRaw: "{not-json" } },
    { name: "runner unhealthy", opts: { runnerHealthy: false } },
    { name: "runner not live", opts: { runnerLive: false } },
  ];

  for (const tc of cases) {
    const { w, deps, closeAll } = await createWorld({ ...tc.opts, withDeferral: true });
    try {
      const res = await restartRuntime(
        {
          serverOnly: true,
          home: w.home,
          port: w.serverPort,
          configDir: w.configDir,
          outDir: w.outDir,
          runtimeDir: w.runtimeDir,
          waitTimeoutSec: 30,
          stopTimeoutSec: 5,
          bootTimeoutSec: 10,
          teams: [{ id: "u1-test-team", lanes: [{ id: "u1-test-lane" }] }],
        },
        deps,
        { VIBESQUAD_HOME: w.outDir },
        () => {},
      );
      if (tc.opts.runnerHealthy === false) {
        // idea-4004: live runner whose /health fails must refuse with runner-health-timeout without promoting to full.
        assert.equal(res.ok, false, `${tc.name}: must refuse`);
        assert.equal(res.mode, "server-only", `${tc.name}: must not promote to full`);
        assert.equal(res.promotedFrom, undefined, `${tc.name}: must not record promotedFrom`);
        assert.ok(res.runnerHealthTimeout, `${tc.name}: records runnerHealthTimeout`);
        assert.equal(res.runnerHealthTimeout.pid, w.runnerPid, `${tc.name}: names live runner pid`);
        assert.equal(w.termCalls.length, 0, `${tc.name}: nothing stopped`);
        assert.equal(w.shutdownCalls.length, 0, `${tc.name}: runner untouched`);
        assert.equal(w.drainCalls.length, 0, `${tc.name}: no drain`);
        assert.deepEqual(w.syncLockEvents.map((e) => e.event), ["acquire", "release"], `${tc.name}: sync.lock released on refusal`);
      } else {
        assert.equal(res.ok, false, `${tc.name}: must refuse`);
        assert.equal(res.mode, "server-only", `${tc.name}: must not promote to full`);
        assert.equal(res.promotedFrom, undefined, `${tc.name}: must not record promotedFrom`);
        assert.equal(res.drainGuardRefused, undefined, `${tc.name}: must refuse before D2 drainGuard`);
        assert.ok(res.errors.some((e) => /^server-only: vs restart: refused: server-only restart is not possible: /.test(e)), `${tc.name}: records server-only refusal`);
        assert.equal(w.termCalls.length, 0, `${tc.name}: nothing stopped`);
        assert.equal(w.shutdownCalls.length, 0, `${tc.name}: runner untouched`);
        assert.equal(w.drainCalls.length, 0, `${tc.name}: no drain`);
        assert.deepEqual(w.syncLockEvents.map((e) => e.event), ["acquire", "release"], `${tc.name}: sync.lock released on refusal`);
      }
    } finally {
      await closeAll();
    }
  }
});

// ---- 5. Failed server boot leaves live runner alive, ok: false, no rollback / no full-drain fallback -----------------

test("U1: failed server boot in --server-only leaves runner alive (0 drain/shutdown calls), writes ok: false, no full-drain fallback", async () => {
  const { w, deps, closeAll } = await createWorld({ serverBootFails: true });
  try {
    const initialRunnerPid = w.runnerPid;
    const res = await restartRuntime(
      {
        serverOnly: true,
        home: w.home,
        port: w.serverPort,
        configDir: w.configDir,
        outDir: w.outDir,
        runtimeDir: w.runtimeDir,
        requestId: "rr-u1-failboot",
        expectedCommit: TARGET_SHA,
        waitTimeoutSec: 30,
        stopTimeoutSec: 5,
        bootTimeoutSec: 5,
      },
      deps,
      { VIBESQUAD_HOME: w.outDir },
      () => {},
    );

    assert.equal(res.ok, false);
    assert.equal(res.mode, "server-only");
    assert.equal(res.serverRestarted, false);
    assert.equal(res.runnerRestarted, false);
    assert.equal(res.requestId, "rr-u1-failboot");
    assert.ok(res.errors.some((e) => /server start/.test(e)), `expected server start error, got ${JSON.stringify(res.errors)}`);
    assert.equal(w.alive.has(initialRunnerPid), true, "live runner stayed untouched");
    assert.equal(w.drainCalls.length, 0, "no full-drain fallback");
    assert.equal(w.shutdownCalls.length, 0, "runner never stopped");
    assert.equal(existsSync(path.join(w.home, "runner.json")), true, "runner.json still intact");
    assert.deepEqual(w.syncLockEvents.map((e) => e.event), ["acquire", "release"], "sync.lock released on failure");

    const saved = JSON.parse(readFileSync(res.resultFile, "utf8"));
    assert.equal(saved.ok, false);
    assert.equal(saved.mode, "server-only");
    assert.equal(saved.runnerRestarted, false);
  } finally {
    await closeAll();
  }
});

test("U1: unexpected spawn error after server-only commit never falls back to full drain and leaves runner alive", async () => {
  const { w, deps, closeAll } = await createWorld();
  try {
    const initialRunnerPid = w.runnerPid;
    const throwingDeps = {
      ...deps,
      spawnDetached: () => { throw new Error("spawn ENOENT"); },
    };
    const res = await restartRuntime(
      {
        serverOnly: true,
        home: w.home,
        port: w.serverPort,
        configDir: w.configDir,
        outDir: w.outDir,
        runtimeDir: w.runtimeDir,
        requestId: "rr-u1-spawn-throw",
        expectedCommit: TARGET_SHA,
        waitTimeoutSec: 30,
        stopTimeoutSec: 5,
        bootTimeoutSec: 5,
      },
      throwingDeps,
      { VIBESQUAD_HOME: w.outDir },
      () => {},
    );
    assert.equal(res.ok, false);
    assert.equal(res.mode, "server-only");
    assert.equal(res.promotedFrom, undefined, "must NOT promote to full after server-only commit");
    assert.equal(w.alive.has(initialRunnerPid), true, "runner stayed alive");
    assert.equal(w.drainCalls.length, 0, "0 drain calls");
    assert.equal(w.shutdownCalls.length, 0, "0 runner shutdown calls");
    assert.ok(res.errors.some((e) => /spawn ENOENT/.test(e)));
  } finally {
    await closeAll();
  }
});

// ---- 6. --expected-commit mismatch under sync.lock refuses before stopping anything ---------------------------------

test("U1: --server-only with --expected-commit mismatch refuses under sync.lock before stopping anything", async () => {
  const { w, deps, closeAll } = await createWorld();
  try {
    const res = await restartRuntime(
      {
        serverOnly: true,
        home: w.home,
        port: w.serverPort,
        configDir: w.configDir,
        outDir: w.outDir,
        runtimeDir: w.runtimeDir,
        expectedCommit: "deadbeef00000000000000000000000000000000",
        waitTimeoutSec: 30,
        stopTimeoutSec: 5,
        bootTimeoutSec: 5,
      },
      deps,
      { VIBESQUAD_HOME: w.outDir },
      () => {},
    );
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /build-stamp\.json mismatch/.test(e)));
    assert.equal(w.termCalls.length, 0);
    assert.equal(w.shutdownCalls.length, 0);
    assert.deepEqual(w.syncLockEvents.map((e) => e.event), ["acquire", "release"]);
  } finally {
    await closeAll();
  }
});

// ---- 7. CLI --server-only flag + Solid457 M1, L1, L2 follow-ups -----------------------------------------------------

test("U1 + Solid457 M1/L1/L2: CLI forwards --server-only, reports guard_pending, exited_before_guard (no duplicate result), and includes resultFile + log on refusal", async () => {
  const home = tmp("vs-u1-cli-");
  const env = { VIBESQUAD_HOME: home };
  const base = { env, teams: TEAMS, hasOwnerProof: () => true };

  // --server-only flag forwarded to scripts/restart-runtime.mjs
  const seenArgs = [];
  await commandRestart(
    { serverOnly: true },
    { ...base, spawnFn: (_exe, args) => { seenArgs.push(...args); return 9999; }, confirmStart: async () => "started" },
  );
  assert.ok(seenArgs.includes("--server-only"), `expected --server-only in args: ${JSON.stringify(seenArgs)}`);

  // M1: confirmRestartStarted returns "guard_pending" on timeout after STARTED_LINE (never "started")
  const logDir = tmp("vs-u1-log-");
  const logFile = path.join(logDir, "restart.log");
  let t = 0;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
  writeFileSync(logFile, `[x] ${STARTED_LINE} (pid 42)\n`);
  const pending = await confirmRestartStarted(logFile, 42, { waitForGuard: true, alive: () => true, timeoutMs: 500, ...clock });
  assert.equal(pending, "guard_pending");

  // L1: confirmRestartStarted returns "exited_before_guard" when child wrote STARTED_LINE then exited without guard line
  const exitedBefore = await confirmRestartStarted(logFile, 42, { waitForGuard: true, alive: () => false, ...clock });
  assert.equal(exitedBefore, "exited_before_guard");

  // L1 in commandRestart: if child already wrote a restart-*.json, do NOT write a duplicate launchFailed record
  const homeL1 = tmp("vs-u1-l1-");
  const childResult = path.join(homeL1, "restart-2026-12-26T19-00-00-000Z.json");
  writeFileSync(childResult, JSON.stringify({ ok: false, requestId: "rr-l1", errors: ["crash"] }));
  await assert.rejects(
    () => commandRestart(
      { requestId: "rr-l1" },
      { env: { VIBESQUAD_HOME: homeL1 }, teams: TEAMS, hasOwnerProof: () => true, spawnFn: () => 5555, confirmStart: async () => "exited_before_guard" },
    ),
    (err) => {
      assert.match(err.message, /exited before guard result/);
      assert.doesNotMatch(err.message, /never wrote/);
      assert.ok(err.message.includes(childResult), `expected child result path in error: ${err.message}`);
      return true;
    },
  );
  const filesL1 = readdirSync(homeL1).filter((f) => /^restart-.*\.json$/.test(f));
  assert.equal(filesL1.length, 1, "no duplicate launchFailed restart-*.json written");

  // L2: refusal error output includes both log path and st.resultFile
  const refusedResult = path.join(home, "restart-refused.json");
  await assert.rejects(
    () => commandRestart(
      {},
      {
        ...base,
        spawnFn: () => 6666,
        confirmStart: async () => ({ status: "refused", reason: "drain-guard", message: "vs restart: refused: pending lead", resultFile: refusedResult }),
      },
    ),
    (err) => {
      assert.match(err.message, /vs restart: refused: pending lead/);
      assert.match(err.message, /log:/);
      assert.ok(err.message.includes(`result: ${refusedResult}`), `expected result path in refusal error: ${err.message}`);
      return true;
    },
  );
});
