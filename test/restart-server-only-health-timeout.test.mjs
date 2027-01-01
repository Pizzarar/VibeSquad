// idea-4004: A server-only restart must NEVER promote to full and stop a live runner
// when runner /health times out.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { restartRuntime, GUARD_OUTCOME_PREFIX, LOCK_WAIT_PREFIX, STARTED_LINE, PROGRESS_FILE } from "../scripts/restart-runtime.mjs";
import { commandRestart, confirmRestartStarted, RESTART_LOCK_WAIT_PREFIX } from "../cli/vs.mjs";
import {
  abortRestartRequest,
  createRestartRequest,
  createRestartRequestLoop,
  formatRequestStatus,
  isSyncLockContention,
  MAX_HEALTH_TIMEOUT_DEFERS,
  readRestartRequest,
  requestPath,
} from "../server/restart-request.mjs";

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
const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }] }];

async function createHelperWorld(worldOpts = {}) {
  const {
    runnerAlive = true,
    runnerCmd = null,
    healthMode = "timeout", // "timeout" | "ok" | "econnrefused" | "body"
    healthBody = null,
    targetCommit = TARGET_SHA,
    platform = "linux",
    serverStopMode = "graceful",
    liveNeeds = null,
    liveNeedsRaw = null,
    closureResult = { needed: false, failClosed: false, reason: "no runner files changed", changed: [], closureSize: 12 },
    coord = null,
    onSyncLock = null,
    onHealthAttempt = null,
  } = worldOpts;
  const bootCommit = "bootCommit" in worldOpts ? worldOpts.bootCommit : BOOT_SHA;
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
  if (targetCommit !== null) {
    writeFileSync(path.join(runtimeDir, "build-stamp.json"), JSON.stringify({ commit: targetCommit, builtAt: new Date(T0).toISOString() }));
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
    healthAttempts: 0,
    drainCalls: [],
    shutdownCalls: [],
    termCalls: [],
    killCalls: [],
    spawned: [],
    logs: [],
    serverUp: true,
    healthMode,
    healthBody,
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
    platform,
    serverStopMode,
    ...(coord ? { coord } : {}),
    now: () => w.nowMs,
    sleep: async (ms) => { w.nowMs += ms; },
    pidAlive: (pid) => w.alive.has(pid),
    procEnv: (pid) => (w.alive.has(pid) ? { VIBESQUAD_HOME: outDir } : null),
    procInfo: (pid) => (w.alive.has(pid) ? { pid, ppid: 1, cmd: w.cmds.get(pid) ?? "" } : null),
    listenerPid: (port) => (port === w.serverPort && w.serverUp && w.alive.has(w.serverPid) ? w.serverPid : null),
    httpCall: async (url, reqOpts) => {
      if (url.includes(`:${w.runnerPort}/health`)) {
        w.healthAttempts += 1;
        if (typeof onHealthAttempt === "function") await onHealthAttempt(w, w.healthAttempts);
        if (w.healthMode === "timeout") {
          if (Number.isFinite(reqOpts?.timeoutMs)) w.nowMs += reqOpts.timeoutMs;
          const err = new Error("request timed out");
          err.code = "ETIMEDOUT";
          throw err;
        }
        if (w.healthMode === "econnrefused") {
          const err = new Error("connect ECONNREFUSED");
          err.code = "ECONNREFUSED";
          throw err;
        }
        if (w.healthMode === "body") {
          return { status: 200, body: w.healthBody };
        }
        return { status: 200, body: { ok: true, pid: w.runnerPid, running: 1, held: 0, heldAgents: [], heldWork: {}, hash: "h-1", bootCommit } };
      }
      if (url.includes(`:${w.runnerPort}/shutdown`)) {
        w.shutdownCalls.push({ at: w.nowMs });
        w.alive.delete(w.runnerPid);
        return { status: 202, body: { ok: true } };
      }
      if (url.includes(`:${w.runnerPort}/drain`)) {
        w.drainCalls.push({ at: w.nowMs });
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
    runnerRestartNeeded: closureResult === "omit" ? null : () => closureResult,
    withSyncLock: async (_dir, fn) => {
      if (typeof onSyncLock === "function") await onSyncLock(w);
      return fn();
    },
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

// (a) Live runner, /health times out, server-only -> helper refuses after one detectRunner round; no promotion, runner not stopped.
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
    assert.equal(w.healthAttempts, 4, `expected initial round (3 probes) + 1 re-check probe under sync.lock = 4 probes, got ${w.healthAttempts}`);
    assert.ok(w.nowMs - T0 < 30_000, `expected refusal within 30s fake clock, got ${w.nowMs - T0}ms`);
    assert.match(res.errors.join("\n"), /did not answer \/health.*not promoted to full/i);
    assert.ok(res.runnerHealthTimeout && res.runnerHealthTimeout.pid === w.runnerPid);
    assert.deepEqual(res.runnerHealthTimeout.outcomes, ["ETIMEDOUT", "ETIMEDOUT", "ETIMEDOUT", "ETIMEDOUT"]);
    assert.equal(res.runnerHealthTimeout.attempts, 4);
    const guardLine = w.logs.find((l) => l.includes(GUARD_OUTCOME_PREFIX));
    assert.ok(guardLine && guardLine.includes("runner-health-timeout"), "guard outcome must report runner-health-timeout");
  } finally {
    await stop();
  }
});

// (b) Runner process dead -> refused without promoting to full.
test("(b) server-only refuses without promoting to full when runner process is genuinely dead", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: false,
    healthMode: "econnrefused",
  });
  try {
    const initialServerPid = w.serverPid;
    const res = await run({ serverOnly: true });
    assertServerOnlyRefused(res, w, initialServerPid, /runner is not running \(absent\)/, "(b) dead runner");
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

function createCoordWorld({
  deadlineMin = 15,
  needs = "server-restart",
  healthFn,
  syncFn = async () => ({ ok: true, commit: TARGET_SHA, targetSha: TARGET_SHA, pending: { "runner-restart": [] } }),
  runnerStateFn = async () => ({ alive: true, present: true, state: "running", pid: 5001 }),
  useDefaultRunnerState = false,
} = {}) {
  const home = tmp("vs-4004-coord-home-");
  const runtimeDir = tmp("vs-4004-coord-rt-");
  const env = { ...process.env, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtimeDir };
  const w = {
    home,
    runtimeDir,
    env,
    nowMs: T0,
    drainSetCalls: [],
    drainClearCalls: [],
    fireCalls: [],
    vsCalls: [],
    logs: [],
  };

  createRestartRequest(home, {
    tip: TARGET_SHA.slice(0, 7),
    needs,
    requestedBy: "rn-lead",
    team: "vibesquad",
    lane: "bug-chaser",
    deadlineMin,
    now: w.nowMs,
  });

  w.loop = createRestartRequestLoop({
    home,
    env,
    platform: "linux",
    now: () => w.nowMs,
    teams: () => TEAMS,
    asleepTeams: () => [],
    listAgents: async () => [{ id: "rn-lead", status: "idle", title: "Lead", labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" } }],
    heldList: async () => null,
    runnerHealth: healthFn,
    ...(useDefaultRunnerState ? {} : { runnerState: runnerStateFn }),
    runnerCheck: () => ({ needed: false, failClosed: false, reason: "no runner files changed", changed: [], closureSize: 12 }),
    stampOf: () => ({ commit: TARGET_SHA }),
    sync: syncFn,
    runVs: async (args) => { w.vsCalls.push(args); return { ok: true, out: "" }; },
    fire: async (req) => { w.fireCalls.push(req); return { ok: true, out: "launched" }; },
    drain: {
      set: async (req) => { w.drainSetCalls.push(req); return { ok: true }; },
      clear: async (id) => { w.drainClearCalls.push(id); return { ok: true }; },
    },
    conferencesOf: () => [],
    log: (line) => w.logs.push(line),
  });

  return w;
}

const timeoutHealth = async () => {
  const err = new Error("ETIMEDOUT");
  err.code = "ETIMEDOUT";
  throw err;
};

// (d) Coordinator: defers (counter 1..4, never past deadline), then aborts; mode never "full".
test("(d) coordinator defers 1..4 (and never past deadline), then aborts without setting mode: full", async () => {
  // Full 1..4 defer cycle then abort
  assert.equal(MAX_HEALTH_TIMEOUT_DEFERS, 4);
  const w = createCoordWorld({ deadlineMin: 15, healthFn: timeoutHealth });
  for (let i = 1; i <= MAX_HEALTH_TIMEOUT_DEFERS; i++) {
    const r = await w.loop.tick();
    assert.equal(r.deferred, "runner-health-timeout");
    const req = readRestartRequest(w.home);
    assert.equal(req.mode, undefined, `tick ${i}: must never set mode: full`);
    assert.equal(req.modeReason, undefined, `tick ${i}: must not write modeReason on deferral`);
    assert.equal(req.healthTimeoutDefers, i);
    assert.doesNotMatch(formatRequestStatus(req, w.nowMs), /mode:\s*pending/i);
    assert.equal(w.drainSetCalls.length, 0);
    assert.equal(w.fireCalls.length, 0);
    w.nowMs += 15_000;
  }

  const finalRes = await w.loop.tick();
  assert.equal(finalRes.state, "aborted");
  const aborted = readRestartRequest(w.home);
  assert.equal(aborted.state, "aborted");
  assert.equal(aborted.mode, undefined, "must never set mode: full on retry exhaustion");
  assert.equal(aborted.modeReason, undefined, "must not leave modeReason on aborted request");
  assert.equal(aborted.healthTimeoutDefers, MAX_HEALTH_TIMEOUT_DEFERS);
  assert.match(aborted.abortReason ?? "", /did not answer \/health.*not promoted to full/i);
  assert.doesNotMatch(formatRequestStatus(aborted, w.nowMs), /pending/i, "aborted status must not show pending");
  assert.equal(w.drainSetCalls.length, 0);
  assert.equal(w.fireCalls.length, 0);

  // Never past deadline: 1-min deadline aborts immediately once deadline is reached even with defers < 4
  const wd = createCoordWorld({ deadlineMin: 1, healthFn: timeoutHealth });
  const rd1 = await wd.loop.tick();
  assert.equal(rd1.deferred, "runner-health-timeout");
  assert.equal(readRestartRequest(wd.home).healthTimeoutDefers, 1);
  wd.nowMs += 60_000; // hits deadline
  const rd2 = await wd.loop.tick();
  assert.equal(rd2.state, "aborted");
  const abortedAtDeadline = readRestartRequest(wd.home);
  assert.equal(abortedAtDeadline.state, "aborted");
  assert.equal(abortedAtDeadline.mode, undefined);
  assert.equal(abortedAtDeadline.healthTimeoutDefers, 1);
  assert.match(abortedAtDeadline.abortReason ?? "", /after 1 retries.*not promoted to full/i);
});

// (e) Abort notice reaches requester AND Hub via the existing notice path; drain is released.
test("(e) abort notice reaches requester and Hub (blocker + restart-feedback), and drain is released", async () => {
  const w = createCoordWorld({ deadlineMin: 15, healthFn: timeoutHealth });
  for (let i = 0; i < MAX_HEALTH_TIMEOUT_DEFERS; i++) {
    await w.loop.tick();
    w.nowMs += 15_000;
  }
  await w.loop.tick();
  const req = readRestartRequest(w.home);
  assert.equal(req.state, "aborted");
  assert.ok(req.notifiedAt, "abort must set notifiedAt via finishRequest");

  assert.equal(w.vsCalls.filter((c) => c[0] === "log" && c[1] === "needs-you").length, 0, "must not log owner needs-you");
  const blockers = w.vsCalls.filter((c) => c[0] === "log" && c[1] === "blocker");
  assert.equal(blockers.length, 1, "Hub must receive one blocker log entry");
  assert.match(blockers[0][2], /runner \/health timeout/i);
  assert.match(blockers[0][2], /not promoted to full/i);

  const feedback = w.vsCalls.filter((c) => c[0] === "log" && c[1] === "restart-feedback");
  assert.equal(feedback.length, 1, "restart-feedback must record the abort");
  assert.match(feedback[0][2], /aborted:.*did not answer \/health/i);

  const reqSends = w.vsCalls.filter((c) => c[0] === "send" && c[1] === "rn-lead");
  assert.equal(reqSends.length, 1, "requester must receive one abort notice");
  assert.match(reqSends[0][2], /not promoted to full/i);
  assert.ok(reqSends[0].includes("--server-ping"));

  assert.equal(w.drainClearCalls.length, 1, "drain must be released on abort");

  // Re-ticking must not re-send notices
  await w.loop.tick();
  assert.equal(w.vsCalls.filter((c) => c[0] === "log" && c[1] === "needs-you").length, 0);
  assert.equal(w.vsCalls.filter((c) => c[0] === "log" && c[1] === "blocker").length, 1);
  assert.equal(w.vsCalls.filter((c) => c[0] === "send" && c[1] === "rn-lead").length, 1);
});

// (f) /health recovers on tick 3 -> stays server-only.
test("(f) /health recovers on tick 3 -> stays server-only", async () => {
  let calls = 0;
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => {
      calls += 1;
      if (calls < 3) return timeoutHealth();
      return { ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 1, held: 0, heldAgents: [] };
    },
  });

  const r1 = await w.loop.tick();
  assert.equal(r1.deferred, "runner-health-timeout");
  assert.equal(readRestartRequest(w.home).healthTimeoutDefers, 1);

  w.nowMs += 15_000;
  const r2 = await w.loop.tick();
  assert.equal(r2.deferred, "runner-health-timeout");
  assert.equal(readRestartRequest(w.home).healthTimeoutDefers, 2);

  w.nowMs += 15_000;
  await w.loop.tick();
  const req = readRestartRequest(w.home);
  assert.equal(req.mode, "server-only");
  assert.equal(req.modeReason, "runner unchanged");
  assert.equal(w.fireCalls.length, 1, "should proceed to fire server-only after recovery");
  assert.equal(w.drainSetCalls.length, 0);
});

// (g) A second request after an abort starts clean (no leftover counter/modeReason).
test("(g) second request after abort starts clean with no leftover healthTimeoutDefers or modeReason", async () => {
  let healthy = false;
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => (healthy
      ? { ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 1, held: 0, heldAgents: [] }
      : timeoutHealth()),
  });

  for (let i = 0; i < MAX_HEALTH_TIMEOUT_DEFERS; i++) {
    await w.loop.tick();
    w.nowMs += 15_000;
  }
  await w.loop.tick();
  assert.equal(readRestartRequest(w.home).state, "aborted");

  const req2 = createRestartRequest(w.home, {
    tip: TARGET_SHA.slice(0, 7),
    needs: "server-restart",
    requestedBy: "rn-lead",
    team: "vibesquad",
    lane: "bug-chaser",
    deadlineMin: 15,
    now: w.nowMs,
  });
  assert.equal(req2.healthTimeoutDefers, undefined);
  assert.equal(req2.modeReason, undefined);
  assert.equal(req2.mode, undefined);

  // Confirm first tick of req2 counts from 1 (not 5) while unhealthy
  const r1 = await w.loop.tick();
  assert.equal(r1.deferred, "runner-health-timeout");
  const after = readRestartRequest(w.home);
  assert.equal(after.healthTimeoutDefers, 1);
  assert.equal(after.mode, undefined);

  // And recovers cleanly to server-only
  healthy = true;
  w.nowMs += 15_000;
  await w.loop.tick();
  const doneReq = readRestartRequest(w.home);
  assert.equal(doneReq.mode, "server-only");
});

function patchRequestDoc(home, fn) {
  const file = requestPath(home);
  const doc = JSON.parse(readFileSync(file, "utf8"));
  fn(doc);
  writeFileSync(file, JSON.stringify(doc, null, 2));
}

function writeWatches(home, sets) {
  writeFileSync(path.join(home, "watches.json"), JSON.stringify({ version: 1, sets }));
}

// (h) M1: refusal happens after initial 3-probe round + 1 re-check probe (4 total) and total fake-clock time stays under 30 s.
test("(h) M1: refusal after 4 probes (3 initial + 1 re-check) and < 30s fake clock with all probes timing out", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
  });
  try {
    const startMs = w.nowMs;
    const res = await run({ serverOnly: true });
    const elapsedMs = w.nowMs - startMs;
    assert.equal(res.ok, false);
    assert.equal(res.mode, "server-only");
    assert.equal(w.healthAttempts, 4, "must run 3 initial probes + 1 re-check probe under sync.lock (4 total)");
    assert.equal(res.runnerHealthTimeout?.attempts, 4, "attempts must equal recorded probe outcomes from both looks");
    assert.equal(elapsedMs, 19_000, `expected (3000+1000+5000+2000+5000)+3000=19000ms, got ${elapsedMs}ms`);
    assert.ok(elapsedMs < 30_000, `expected elapsed < 30000ms, got ${elapsedMs}ms`);
  } finally {
    await stop();
  }
});

// (i) M2: --force-full folded in during the last probe -> not aborted, next tick goes full.
test("(i) M2: --force-full folded in during the last probe -> not aborted, next tick goes full", async () => {
  let mutated = false;
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: timeoutHealth,
    runnerStateFn: async () => {
      if (!mutated) {
        mutated = true;
        patchRequestDoc(w.home, (doc) => { doc.current.forceFull = true; });
      }
      return { alive: true, present: true, state: "running", pid: 5001 };
    },
  });
  patchRequestDoc(w.home, (doc) => { doc.current.healthTimeoutDefers = MAX_HEALTH_TIMEOUT_DEFERS; });

  const r1 = await w.loop.tick();
  assert.notEqual(r1.state, "aborted", "must not abort when forceFull was folded in during probe");
  assert.equal(r1.deferred, undefined);
  const after1 = readRestartRequest(w.home);
  assert.equal(after1.state, "requested");
  assert.equal(after1.mode, undefined);
  assert.equal(w.vsCalls.length, 0, "must emit no abort notices");
  assert.equal(w.drainClearCalls.length, 0, "must not release drain");

  const r2 = await w.loop.tick();
  assert.notEqual(r2.state, "aborted");
  const after2 = readRestartRequest(w.home);
  assert.equal(after2.mode, "full");
  assert.equal(after2.modeReason, "force-full requested");
});

// (j) M2: deadline shortened during a probe -> no deferral past it; extended -> no early abort.
test("(j) M2: deadline shortened during probe aborts; deadline extended during probe defers", async () => {
  // Shortened during probe -> no deferral past deadline
  const ws = createCoordWorld({
    deadlineMin: 15,
    healthFn: timeoutHealth,
    runnerStateFn: async () => {
      patchRequestDoc(ws.home, (doc) => {
        doc.current.deadline = new Date(ws.nowMs).toISOString();
      });
      return { alive: true, present: true, state: "running", pid: 5001 };
    },
  });
  const rs = await ws.loop.tick();
  assert.equal(rs.state, "aborted", "must not defer past shortened deadline");
  assert.equal(readRestartRequest(ws.home).state, "aborted");
  assert.equal(readRestartRequest(ws.home).healthTimeoutDefers, undefined);

  // Extended during probe -> no early abort
  const we = createCoordWorld({
    deadlineMin: 1,
    healthFn: timeoutHealth,
    runnerStateFn: async () => {
      patchRequestDoc(we.home, (doc) => {
        doc.current.deadline = new Date(we.nowMs + 10 * 60_000).toISOString();
      });
      return { alive: true, present: true, state: "running", pid: 5001 };
    },
  });
  we.nowMs += 60_000; // past original 1-min deadline
  const re = await we.loop.tick();
  assert.equal(re.deferred, "runner-health-timeout", "must defer when deadline was extended during probe");
  assert.equal(readRestartRequest(we.home).state, "requested");
  assert.equal(readRestartRequest(we.home).healthTimeoutDefers, 1);
  assert.equal(we.vsCalls.length, 0);
});

// (k) M2: request cancelled and replaced during a probe -> replacement untouched and tick does not return "aborted".
test("(k) M2: request cancelled and replaced during probe -> replacement untouched and tick does not return aborted", async () => {
  let req2 = null;
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: timeoutHealth,
    runnerStateFn: async () => {
      if (!req2) {
        patchRequestDoc(w.home, (doc) => {
          doc.current.state = "aborted";
          doc.current.abortedAt = new Date(w.nowMs).toISOString();
          doc.current.abortReason = "cancelled by owner";
          doc.current.notifiedAt = new Date(w.nowMs).toISOString();
        });
        req2 = createRestartRequest(w.home, {
          tip: TARGET_SHA.slice(0, 7),
          needs: "server-restart",
          requestedBy: "rn-lead",
          team: "vibesquad",
          lane: "bug-chaser",
          deadlineMin: 15,
          now: w.nowMs,
        });
      }
      return { alive: true, present: true, state: "running", pid: 5001 };
    },
  });
  patchRequestDoc(w.home, (doc) => { doc.current.healthTimeoutDefers = MAX_HEALTH_TIMEOUT_DEFERS; });

  const r = await w.loop.tick();
  assert.notEqual(r.state, "aborted", "tick must not report aborted for a replaced request");
  assert.equal(r.state, req2.state);
  const current = readRestartRequest(w.home);
  assert.equal(current.id, req2.id);
  assert.equal(current.state, "requested");
  assert.equal(current.healthTimeoutDefers, undefined);
  assert.equal(w.vsCalls.length, 0, "must emit no notices for the cancelled/replaced request");
  assert.equal(w.drainClearCalls.length, 0);
});

// (l) L1: requester with bound watch gets 0 direct sends (watch delivers request-aborted); unwatched gets 1 direct send.
test("(l) L1: watched requester gets no direct notice (one via watch); unwatched gets exactly one", async () => {
  // Watched requester (bound to this request id in watches.json)
  const ww = createCoordWorld({ deadlineMin: 15, healthFn: timeoutHealth });
  const reqW = readRestartRequest(ww.home);
  writeWatches(ww.home, [{
    id: "ws-bound-1",
    owner: "rn-lead",
    team: "vibesquad",
    lane: "bug-chaser",
    createdAt: new Date(T0).toISOString(),
    stallMin: 15,
    items: [{ kind: "restart", ref: "", request: reqW.id, state: "waiting", since: new Date(T0).toISOString() }],
    pings: [],
  }]);
  patchRequestDoc(ww.home, (doc) => { doc.current.healthTimeoutDefers = MAX_HEALTH_TIMEOUT_DEFERS; });
  const rw = await ww.loop.tick();
  assert.equal(rw.state, "aborted");
  assert.equal(ww.vsCalls.filter((c) => c[0] === "send" && c[1] === "rn-lead").length, 0, "watched requester must not get a duplicate direct send");
  assert.equal(ww.vsCalls.filter((c) => c[0] === "log" && c[1] === "needs-you").length, 0, "must not log owner needs-you");
  assert.equal(ww.vsCalls.filter((c) => c[0] === "log" && c[1] === "blocker").length, 1, "Hub still gets one blocker log");
  assert.equal(ww.vsCalls.filter((c) => c[0] === "log" && c[1] === "restart-feedback").length, 1, "restart-feedback still logged");

  // Unwatched requester
  const wu = createCoordWorld({ deadlineMin: 15, healthFn: timeoutHealth });
  patchRequestDoc(wu.home, (doc) => { doc.current.healthTimeoutDefers = MAX_HEALTH_TIMEOUT_DEFERS; });
  const ru = await wu.loop.tick();
  assert.equal(ru.state, "aborted");
  const directSends = wu.vsCalls.filter((c) => c[0] === "send" && c[1] === "rn-lead");
  assert.equal(directSends.length, 1, "unwatched requester must get exactly one direct notice");
  assert.match(directSends[0][2], /not promoted to full/i);
  assert.ok(directSends[0].includes("--server-ping"));
  assert.equal(wu.vsCalls.filter((c) => c[0] === "log" && c[1] === "needs-you").length, 0, "must not log owner needs-you");
  assert.equal(wu.vsCalls.filter((c) => c[0] === "log" && c[1] === "blocker").length, 1, "Hub still gets one blocker log");
  assert.equal(wu.vsCalls.filter((c) => c[0] === "log" && c[1] === "restart-feedback").length, 1, "restart-feedback still logged");
});

// (m) L2: status of the aborted request shows no "pending".
test("(m) L2: status of aborted request shows no 'pending'", async () => {
  const w = createCoordWorld({ deadlineMin: 15, healthFn: timeoutHealth });
  for (let i = 0; i < MAX_HEALTH_TIMEOUT_DEFERS; i++) {
    await w.loop.tick();
    w.nowMs += 15_000;
  }
  await w.loop.tick();
  const aborted = readRestartRequest(w.home);
  assert.equal(aborted.state, "aborted");
  assert.equal(aborted.modeReason, undefined);
  assert.doesNotMatch(formatRequestStatus(aborted, w.nowMs), /pending/i);
});

// (n) R3 M1 (1): first look misses, runner exits before second look under sync.lock -> refused (never promotes to full).
test("(n) R3 M1 (1): first look misses, runner exited before sync.lock re-check -> refused", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onSyncLock: (world) => {
      world.alive.delete(world.runnerPid);
      world.cmds.delete(world.runnerPid);
    },
  });
  try {
    const initialServerPid = w.serverPid;
    const res = await run({ serverOnly: true });
    assertServerOnlyRefused(res, w, initialServerPid, /runner is not running \(absent\)/, "(n) exited before sync.lock re-check");
    assert.equal(res.runnerHealthTimeout, undefined);
    assert.equal(w.healthAttempts, 3, "exited runner needs no extra health probe on second look");
  } finally {
    await stop();
  }
});

// (o) R3 M1 (2): first look misses, runner answers on second look under sync.lock -> server-only completes.
test("(o) R3 M1 (2): first look misses, runner answers on sync.lock re-check -> server-only completes", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onSyncLock: (world) => {
      world.healthMode = "ok";
    },
  });
  try {
    const res = await run({ serverOnly: true });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "server-only");
    assert.equal(res.promotedFrom, undefined);
    assert.equal(res.serverRestarted, true);
    assert.equal(res.runnerRestarted, false);
    assert.ok(w.alive.has(w.runnerPid), "live runner must remain running");
    assert.equal(w.shutdownCalls.length, 0);
  } finally {
    await stop();
  }
});

// (p) R3 M1 (3): first look misses, healthy replacement with another pid appears before sync.lock re-check -> server-only completes.
test("(p) R3 M1 (3): first look misses, healthy replacement runner with new pid before sync.lock re-check -> server-only completes", async () => {
  const newPid = 5002;
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onSyncLock: (world) => {
      world.alive.delete(world.runnerPid);
      world.cmds.delete(world.runnerPid);
      world.runnerPid = newPid;
      world.alive.add(newPid);
      world.cmds.set(newPid, `node ${path.join(world.runtimeDir, "runner", "server.mjs")} --home ${world.home}`);
      const lockStartedAt = world.nowMs - 5_000;
      writeFileSync(path.join(world.home, "runner.lock"), JSON.stringify({ pid: newPid, startedAt: lockStartedAt }));
      writeFileSync(path.join(world.home, "runner.json"), JSON.stringify({ port: world.runnerPort, pid: newPid, startedAt: lockStartedAt + 500, lockStartedAt }));
      world.healthMode = "ok";
    },
  });
  try {
    const res = await run({ serverOnly: true });
    assert.equal(res.ok, true);
    assert.equal(res.mode, "server-only");
    assert.equal(res.promotedFrom, undefined);
    assert.equal(res.serverRestarted, true);
    assert.equal(res.runnerRestarted, false);
    assert.ok(w.alive.has(newPid), "replacement runner must remain running");
    assert.equal(w.shutdownCalls.length, 0);
  } finally {
    await stop();
  }
});

// (q) R3 M2: coordinator with REAL default runnerState handles recycled non-runner pid (-> full) vs runner/server.mjs pid (-> defer).
test("(q) R3 M2: default runnerState treats live non-runner pid as recycled (full, no defer) and runner/server.mjs pid as present (defer)", async () => {
  const writeRunnerDiscovery = (home, pid, nowMs) => {
    const rHome = path.join(home, "runner");
    mkdirSync(rHome, { recursive: true });
    const lockStartedAt = nowMs - 20_000;
    writeFileSync(path.join(rHome, "runner.lock"), JSON.stringify({ pid, startedAt: lockStartedAt }));
    writeFileSync(path.join(rHome, "runner.json"), JSON.stringify({ port: 59999, pid, startedAt: lockStartedAt + 500, lockStartedAt }));
  };
  const stopChild = async (child) => {
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2000);
      child.once("exit", () => { clearTimeout(t); resolve(); });
      try { child.kill("SIGTERM"); } catch { clearTimeout(t); resolve(); }
    });
  };

  // Recycled pid: live child process that is NOT a runner
  const nonRunner = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
  try {
    const w = createCoordWorld({ deadlineMin: 15, healthFn: timeoutHealth, useDefaultRunnerState: true });
    writeRunnerDiscovery(w.home, nonRunner.pid, w.nowMs);
    const r = await w.loop.tick();
    assert.equal(r.deferred, undefined, "recycled non-runner pid must not defer");
    const req = readRestartRequest(w.home);
    assert.equal(req.mode, "full", "recycled non-runner pid must go full on first tick");
    assert.equal(req.healthTimeoutDefers, undefined);
    assert.match(req.modeReason ?? "", /absent/i);
  } finally {
    await stopChild(nonRunner);
  }

  // Real runner-like command line containing runner/server.mjs
  const fakeRunner = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)", "runner/server.mjs"], { stdio: "ignore" });
  try {
    const w = createCoordWorld({ deadlineMin: 15, healthFn: timeoutHealth, useDefaultRunnerState: true });
    writeRunnerDiscovery(w.home, fakeRunner.pid, w.nowMs);
    const r = await w.loop.tick();
    assert.equal(r.deferred, "runner-health-timeout", "live process with runner/server.mjs cmdline must defer");
    const req = readRestartRequest(w.home);
    assert.equal(req.mode, undefined);
    assert.equal(req.healthTimeoutDefers, 1);
  } finally {
    await stopChild(fakeRunner);
  }
});

// (r) R5 H1: runner exits during the locked /health probe -> refused, nobody shut down; second run with runner absent -> refused.
test("(r) R5 H1: runner exits during the locked probe -> refused, nobody shut down; next run absent -> refused", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onHealthAttempt: (world, attempt) => {
      if (attempt === 4) {
        world.alive.delete(world.runnerPid);
        world.cmds.delete(world.runnerPid);
      }
    },
  });
  try {
    const initialServerPid = w.serverPid;
    const res1 = await run({ serverOnly: true });
    assert.equal(w.healthAttempts, 4, "expected 3 initial probes + 1 locked probe");
    assert.equal(res1.ok, false);
    assert.equal(res1.mode, "server-only");
    assert.equal(res1.promotedFrom, undefined, "dead pid read before probe must not promote to full");
    assert.equal(res1.runnerRestarted, false);
    assert.equal(res1.serverRestarted, false);
    assert.equal(w.shutdownCalls.length, 0, "must not send /shutdown");
    assert.equal(w.termCalls.length, 0, "must not SIGTERM anyone");
    assert.equal(w.killCalls.length, 0, "must not SIGKILL anyone");
    assert.ok(res1.runnerHealthTimeout && res1.runnerHealthTimeout.pid === w.runnerPid);
    const guardLine = w.logs.find((l) => l.includes(GUARD_OUTCOME_PREFIX));
    assert.ok(guardLine && guardLine.includes("runner-health-timeout"));

    w.logs.length = 0;
    const res2 = await run({ serverOnly: true });
    assertServerOnlyRefused(res2, w, initialServerPid, /runner is not running \(absent\)/, "(r) second run absent");
  } finally {
    await stop();
  }
});

// (s) R4 L1: dead discovery pid 5001 with live booting lock holder 5002 -> refused with pid 5002 (not full), in helper and coordinator.
test("(s) R4 L1: dead discovery pid 5001 with live booting lock holder 5002 -> refused, reports pid 5002, not full", async () => {
  const bootPid = 5002;
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: false,
    healthMode: "timeout",
  });
  try {
    w.alive.add(bootPid);
    w.cmds.set(bootPid, `node ${path.join(w.runtimeDir, "runner", "server.mjs")} --home ${w.home}`);
    writeFileSync(path.join(w.home, "runner.lock"), JSON.stringify({ pid: bootPid, startedAt: w.nowMs - 5_000 }));
    const res = await run({ serverOnly: true });
    assert.equal(res.ok, false);
    assert.equal(res.mode, "server-only");
    assert.equal(res.promotedFrom, undefined, "live booting lock holder must not promote to full");
    assert.equal(res.runnerHealthTimeout?.state, "booting");
    assert.equal(res.runnerHealthTimeout?.pid, bootPid);
    assert.match(res.errors.join("\n"), /pid 5002, state booting/);
    assert.doesNotMatch(res.errors.join("\n"), /pid 5001/);
  } finally {
    await stop();
  }

  // Coordinator records lockPid 5002 on deferral and abort when state is booting with dead discovery pid 5001.
  const cw = createCoordWorld({
    deadlineMin: 15,
    healthFn: timeoutHealth,
    runnerStateFn: async () => ({ alive: false, present: true, state: "booting", pid: 5001, lockPid: bootPid }),
  });
  const r1 = await cw.loop.tick();
  assert.equal(r1.deferred, "runner-health-timeout");
  const req1 = readRestartRequest(cw.home);
  assert.equal(req1.mode, undefined);
  assert.match(req1.events.at(-1)?.text ?? "", /pid 5002, state booting/);
  assert.doesNotMatch(req1.events.at(-1)?.text ?? "", /pid 5001/);

  patchRequestDoc(cw.home, (doc) => { doc.current.healthTimeoutDefers = MAX_HEALTH_TIMEOUT_DEFERS; });
  const r2 = await cw.loop.tick();
  assert.equal(r2.state, "aborted");
  const req2 = readRestartRequest(cw.home);
  assert.match(req2.abortReason ?? "", /pid 5002, state booting/);
  assert.doesNotMatch(req2.abortReason ?? "", /pid 5001/);
});

// (t) R5 H1: pid 5001 replaced by live 5002 during the last probe, which then times out -> refused, no /shutdown, 5002 alive.
test("(t) R5 H1: pid 5001 replaced by live 5002 during the last probe (timeout) -> refused, no /shutdown, 5002 alive", async () => {
  const replacementPid = 5002;
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onHealthAttempt: (world, attempt) => {
      if (attempt === 4) {
        world.alive.delete(world.runnerPid);
        world.cmds.delete(world.runnerPid);
        world.runnerPid = replacementPid;
        world.alive.add(replacementPid);
        world.cmds.set(replacementPid, `node ${path.join(world.runtimeDir, "runner", "server.mjs")} --home ${world.home}`);
        const lockStartedAt = world.nowMs - 5_000;
        writeFileSync(path.join(world.home, "runner.lock"), JSON.stringify({ pid: replacementPid, startedAt: lockStartedAt }));
        writeFileSync(path.join(world.home, "runner.json"), JSON.stringify({ port: world.runnerPort, pid: replacementPid, startedAt: lockStartedAt + 500, lockStartedAt }));
      }
    },
  });
  try {
    const res = await run({ serverOnly: true });
    assert.equal(w.healthAttempts, 4, "expected 3 initial probes + 1 locked probe");
    assert.equal(res.ok, false);
    assert.equal(res.mode, "server-only");
    assert.equal(res.promotedFrom, undefined, "replaced runner during timeout must not promote to full");
    assert.equal(res.runnerRestarted, false);
    assert.equal(res.serverRestarted, false);
    assert.equal(w.shutdownCalls.length, 0, "must not send /shutdown");
    assert.ok(!w.termCalls.includes(replacementPid), "must not SIGTERM replacement runner 5002");
    assert.ok(!w.killCalls.includes(replacementPid), "must not SIGKILL replacement runner 5002");
    assert.ok(w.alive.has(replacementPid), "replacement runner 5002 must stay alive");
    const guardLine = w.logs.find((l) => l.includes(GUARD_OUTCOME_PREFIX));
    assert.ok(guardLine && guardLine.includes("runner-health-timeout"));
  } finally {
    await stop();
  }
});

// (u) R5 H2: coordinator treats empty object {} from runnerHealth like a timeout (defer, never full); { hash: "x" } keeps base behaviour.
test("(u) R5 H2: coordinator treats {} health as timeout (defer, never full) and { hash: 'x' } without bootCommit as base (full)", async () => {
  const wEmpty = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({}),
  });
  const rEmpty = await wEmpty.loop.tick();
  assert.equal(rEmpty.deferred, "runner-health-timeout", "empty {} health answer must defer like a timeout");
  const reqEmpty = readRestartRequest(wEmpty.home);
  assert.equal(reqEmpty.mode, undefined, "empty {} health answer must never promote to full");
  assert.equal(reqEmpty.healthTimeoutDefers, 1);

  const wNoBoot = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ hash: "x" }),
  });
  const rNoBoot = await wNoBoot.loop.tick();
  assert.equal(rNoBoot.deferred, undefined, "non-empty health answer without bootCommit must keep base behaviour");
  const reqNoBoot = readRestartRequest(wNoBoot.home);
  assert.equal(reqNoBoot.mode, "full");
  assert.equal(reqNoBoot.modeReason, "runner /health missing valid bootCommit");
  assert.equal(reqNoBoot.healthTimeoutDefers, undefined);
});

// (v) R5 M1: coordinator aborts when helper refuses with runner-health-timeout, preserving the refusal text; nothing restarted.
test("(v) R5 M1: coordinator aborts on helper runner-health-timeout refusal with refusal text in reason and nothing restarted", async () => {
  const { w: hw, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
  });
  try {
    const cw = createCoordWorld({
      deadlineMin: 15,
      healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 1, held: 0, heldAgents: [] }),
    });
    const r1 = await cw.loop.tick();
    assert.equal(cw.fireCalls.length, 1);
    assert.equal(readRestartRequest(cw.home).state, "firing", `expected firing, got ${r1.state}`);

    const hRes = await run({ serverOnly: true });
    assert.equal(hRes.ok, false);
    assert.equal(hRes.runnerRestarted, false);
    assert.equal(hRes.serverRestarted, false);
    assert.equal(hw.shutdownCalls.length, 0);
    assert.ok(hRes.resultFile, "helper must write resultFile on refusal");
    const refusalText = hRes.errors[0];
    assert.match(refusalText, /vs restart: refused: server-only restart aborted because live runner.*not promoted to full/);
    writeFileSync(path.join(cw.home, path.basename(hRes.resultFile)), readFileSync(hRes.resultFile, "utf8"));

    const r2 = await cw.loop.tick();
    assert.equal(r2.state, "aborted");
    const aborted = readRestartRequest(cw.home);
    assert.equal(aborted.state, "aborted");
    assert.ok(aborted.abortReason?.includes(refusalText), `expected abortReason to contain helper refusal text:\n  reason: ${aborted.abortReason}\n  refusal: ${refusalText}`);
    assert.equal(aborted.result?.ok, false);
  } finally {
    await stop();
  }
});

// ---- r6: helper never promotes --server-only to full; refuses every ineligible reason cleanly -----------------------

function assertServerOnlyRefused(res, w, initialServerPid, expectedReasonRe, label) {
  assert.equal(res.ok, false, `${label}: ok must be false`);
  assert.equal(res.mode, "server-only", `${label}: mode must stay server-only`);
  assert.equal(res.promotedFrom, undefined, `${label}: promotedFrom must be undefined`);
  assert.equal(res.promotionReason, undefined, `${label}: promotionReason must be undefined`);
  assert.equal(res.runnerRestarted, false, `${label}: runnerRestarted must be false`);
  assert.equal(res.serverRestarted, false, `${label}: serverRestarted must be false`);
  assert.equal(w.shutdownCalls.length, 0, `${label}: zero /shutdown calls`);
  assert.equal(w.termCalls.length, 0, `${label}: zero SIGTERM calls`);
  assert.equal(w.killCalls.length, 0, `${label}: zero SIGKILL calls`);
  assert.equal(w.drainCalls.length, 0, `${label}: zero /drain calls`);
  assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false, `${label}: no marker file`);
  assert.equal(res.steps.some((s) => s.step === "marker touched"), false, `${label}: marker never touched`);
  assert.equal(w.alive.has(initialServerPid), true, `${label}: server pid unchanged and alive`);
  assert.equal(w.serverPid, initialServerPid, `${label}: server pid unchanged`);

  const refusalSteps = res.steps.filter((s) => s.step === "refused: server-only restart not possible");
  assert.equal(refusalSteps.length, 1, `${label}: expected one refusal step`);

  const guardLines = w.logs.filter((l) => l.includes(GUARD_OUTCOME_PREFIX));
  assert.equal(guardLines.length, 1, `${label}: expected one guard outcome line`);
  const guardPayload = JSON.parse(guardLines[0].slice(guardLines[0].indexOf(GUARD_OUTCOME_PREFIX) + GUARD_OUTCOME_PREFIX.length));
  assert.equal(guardPayload.ok, false, `${label}: guard ok must be false`);
  assert.equal(guardPayload.reason, "server-only-refused", `${label}: guard reason must be server-only-refused`);
  assert.equal(guardPayload.resultFile, res.resultFile, `${label}: guard resultFile matches`);
  assert.match(guardPayload.message, /^vs restart: refused: server-only restart is not possible: .+; nothing was restarted\. Run vs restart request to get a full restart with a drain\.$/, `${label}: exact refusal message format`);
  assert.match(guardPayload.message, expectedReasonRe, `${label}: guard message names reason`);
  assert.ok(res.errors.some((e) => e === `server-only: ${guardPayload.message}`), `${label}: fail('server-only', msg) recorded`);
}

test("r6: server-only refuses every ineligible reason with zero /shutdown, signals, drain, or marker (table)", async () => {
  const cases = [
    {
      name: "platform win32",
      world: { runnerAlive: true, healthMode: "ok", platform: "win32", serverStopMode: "tree-kill" },
      reasonRe: /platform win32 \/ serverStopMode tree-kill requires full restart/,
    },
    {
      name: "serverStopMode tree-kill on linux",
      world: { runnerAlive: true, healthMode: "ok", platform: "linux", serverStopMode: "tree-kill" },
      reasonRe: /platform linux \/ serverStopMode tree-kill requires full restart/,
    },
    {
      name: "runner absent",
      world: { runnerAlive: false, healthMode: "econnrefused" },
      reasonRe: /runner is not running \(absent\)/,
    },
    {
      name: "runner not live and healthy",
      world: {
        runnerAlive: true,
        healthMode: "ok",
        coord: async () => ({
          detectRunnerState: async () => ({
            alive: false,
            present: true,
            pid: 5001,
            state: "running",
            health: { ok: true, pid: 5001, bootCommit: BOOT_SHA, hash: "h-1" },
          }),
        }),
      },
      reasonRe: /runner is not live and healthy/,
    },
    {
      name: "missing bootCommit",
      world: { runnerAlive: true, healthMode: "ok", bootCommit: undefined },
      reasonRe: /runner \/health missing valid bootCommit/,
    },
    {
      name: "empty {} health body",
      world: { runnerAlive: true, healthMode: "body", healthBody: {} },
      reasonRe: /runner \/health missing valid bootCommit/,
    },
    {
      name: "bad build-stamp commit",
      world: { runnerAlive: true, healthMode: "ok", targetCommit: "not-a-sha" },
      reasonRe: /runtime build-stamp\.json missing valid commit/,
    },
    {
      name: "unreadable live-needs.json",
      world: { runnerAlive: true, healthMode: "ok", liveNeedsRaw: "{not-json" },
      reasonRe: /live-needs\.json is unreadable or malformed/,
    },
    {
      name: "pending runner-restart non-empty",
      world: { runnerAlive: true, healthMode: "ok", liveNeeds: { pending: { "runner-restart": [{ commit: TARGET_SHA, at: new Date(T0).toISOString() }] } } },
      reasonRe: /pending\["runner-restart"\] is non-empty \(1\)/,
    },
    {
      name: "closure says restart needed",
      world: { runnerAlive: true, healthMode: "ok", closureResult: { needed: true, failClosed: false, reason: "runner/server.mjs changed", changed: ["runner/server.mjs"], closureSize: 12 } },
      reasonRe: /runner restart needed: runner\/server\.mjs changed/,
    },
    {
      name: "sync.lock failure",
      world: {
        runnerAlive: true,
        healthMode: "ok",
        onSyncLock: () => { throw new Error("Timed out after 30000ms waiting for lock /rt/sync.lock (held by pid 1234)"); },
      },
      reasonRe: /sync\.lock failed: Timed out after 30000ms waiting for lock \/rt\/sync\.lock \(held by pid 1234\)/,
    },
  ];

  for (const tc of cases) {
    const { w, run, close: stop } = await createHelperWorld(tc.world);
    try {
      const initialServerPid = w.serverPid;
      const res = await run({
        serverOnly: true,
        expectedCommit: tc.world.targetCommit === "not-a-sha" ? undefined : TARGET_SHA,
      });
      assertServerOnlyRefused(res, w, initialServerPid, tc.reasonRe, tc.name);
      if (tc.name === "sync.lock failure") {
        assert.equal(isSyncLockContention(res.errors[0]), true, "isSyncLockContention must still recognise sync.lock error text");
      }
    } finally {
      await stop();
    }
  }
});

test("r6: Hub1153 #1 replacement 5002 published while old runner 5001 detection waits refuses cleanly", async () => {
  const replacementPid = 5002;
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    runnerCmd: "",
    healthMode: "timeout",
    onHealthAttempt: (world, attempt) => {
      if (attempt === 4) {
        world.alive.delete(5001);
        world.cmds.delete(5001);
        world.runnerPid = replacementPid;
        world.alive.add(replacementPid);
        world.cmds.set(replacementPid, `node ${path.join(world.runtimeDir, "runner", "server.mjs")} --home ${world.home}`);
        const lockStartedAt = world.nowMs - 2_000;
        writeFileSync(path.join(world.home, "runner.lock"), JSON.stringify({ pid: replacementPid, startedAt: lockStartedAt }));
        writeFileSync(path.join(world.home, "runner.json"), JSON.stringify({ port: world.runnerPort, pid: replacementPid, startedAt: lockStartedAt + 500, lockStartedAt }));
      }
    },
  });
  try {
    const initialServerPid = w.serverPid;
    const res = await run({ serverOnly: true });
    assertServerOnlyRefused(res, w, initialServerPid, /runner is not running \(absent\)/, "Hub1153 #1 replacement 5002 during detection");
    assert.equal(w.alive.has(replacementPid), true, "replacement runner 5002 must stay alive");
  } finally {
    await stop();
  }
});

test("r6: Hub1153 #2 sync.lock timeout after failed probes refuses cleanly (isSyncLockContention matches)", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onSyncLock: () => {
      throw new Error("Timed out after 30000ms waiting for lock /runtime/sync.lock (held by pid 4242)");
    },
  });
  try {
    const initialServerPid = w.serverPid;
    const res = await run({ serverOnly: true });
    assertServerOnlyRefused(res, w, initialServerPid, /sync\.lock failed: Timed out after 30000ms waiting for lock \/runtime\/sync\.lock \(held by pid 4242\)/, "Hub1153 #2 sync.lock timeout after failed probes");
    assert.equal(isSyncLockContention(res.errors[0]), true, "coordinator isSyncLockContention must recognise the refused sync.lock reason");
    assert.equal(w.alive.has(w.runnerPid), true, "runner 5001 must stay alive");
  } finally {
    await stop();
  }
});

test("r6: Hub1153 #3 {} on locked probe after failed initial probes refuses cleanly", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onHealthAttempt: (world, attempt) => {
      if (attempt === 4) {
        world.healthMode = "body";
        world.healthBody = {};
      }
    },
  });
  try {
    const initialServerPid = w.serverPid;
    const res = await run({ serverOnly: true });
    assertServerOnlyRefused(res, w, initialServerPid, /runner \/health missing valid bootCommit/, "Hub1153 #3 {} on locked probe");
    assert.equal(w.alive.has(w.runnerPid), true, "runner 5001 must stay alive");
  } finally {
    await stop();
  }
});

test("r6: Hub1153 #4 malformed live-needs.json with a healthy runner refuses cleanly", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "ok",
    liveNeedsRaw: "{not-json",
  });
  try {
    const initialServerPid = w.serverPid;
    const res = await run({ serverOnly: true });
    assertServerOnlyRefused(res, w, initialServerPid, /live-needs\.json is unreadable or malformed/, "Hub1153 #4 malformed live-needs.json");
    assert.equal(w.alive.has(w.runnerPid), true, "runner 5001 must stay alive");
  } finally {
    await stop();
  }
});

test("r6: closure cannot load refuses server-only cleanly (via real restartRuntime)", () => {
  const root = tmp("vs-4004-closure-err-");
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
  writeFileSync(path.join(runtimeDir, "build-stamp.json"), JSON.stringify({ commit: TARGET_SHA, builtAt: new Date(T0).toISOString() }));
  const lockStartedAt = T0 - 20_000;
  writeFileSync(path.join(home, "token"), "tok");
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: 5001, startedAt: lockStartedAt }));
  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: 59991, pid: 5001, startedAt: lockStartedAt + 500, lockStartedAt }));

  const hookPath = path.join(root, "block-closure-hook.mjs");
  const driverPath = path.join(root, "run-closure-err.mjs");
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  writeFileSync(hookPath, `
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.includes("runner-closure.mjs")) {
          throw new Error("simulated runner-closure load failure");
        }
        return nextResolve(specifier, context);
      },
    });
  `);
  writeFileSync(driverPath, `
    import { existsSync } from "node:fs";
    import path from "node:path";
    import { restartRuntime, GUARD_OUTCOME_PREFIX } from ${JSON.stringify(path.join(repoRoot, "scripts", "restart-runtime.mjs"))};
    const home = ${JSON.stringify(home)};
    const configDir = ${JSON.stringify(configDir)};
    const outDir = ${JSON.stringify(outDir)};
    const runtimeDir = ${JSON.stringify(runtimeDir)};
    const alive = new Set([5001, 6001]);
    const logs = [];
    const signals = { shutdown: 0, term: 0, kill: 0, drain: 0 };
    let nowMs = ${T0};
    const res = await restartRuntime(
      { serverOnly: true, home, configDir, outDir, runtimeDir, port: 59992, expectedCommit: ${JSON.stringify(TARGET_SHA)}, wait: false, stopTimeoutSec: 5, bootTimeoutSec: 5 },
      {
        platform: "linux",
        serverStopMode: "graceful",
        now: () => nowMs,
        sleep: async (ms) => { nowMs += ms; },
        pidAlive: (pid) => alive.has(pid),
        procEnv: () => ({ VIBESQUAD_HOME: outDir }),
        procInfo: (pid) => alive.has(pid) ? { pid, ppid: 1, cmd: pid === 5001 ? "node runner/server.mjs" : "node server/serve.mjs" } : null,
        listenerPid: (port) => port === 59992 ? 6001 : null,
        httpCall: async (url) => {
          if (url.includes("/shutdown")) { signals.shutdown++; alive.delete(5001); return { status: 202, body: { ok: true } }; }
          if (url.includes("/drain")) { signals.drain++; return { status: 200, body: { ok: true } }; }
          if (url.includes(":59991/health")) return { status: 200, body: { ok: true, pid: 5001, running: 0, held: 0, heldAgents: [], heldWork: {}, hash: "h-1", bootCommit: ${JSON.stringify(BOOT_SHA)} } };
          return { status: 200, body: { ok: true } };
        },
        termGracefully: (pid) => { signals.term++; alive.delete(pid); },
        killHard: (pid) => { signals.kill++; alive.delete(pid); },
        spawnDetached: () => 7001,
        withSyncLock: async (_d, fn) => fn(),
        runVs: () => ({ ok: true, out: "" }),
      },
      { VIBESQUAD_HOME: outDir, VIBESQUAD_RUNTIME_DIR: runtimeDir },
      (line) => logs.push(line),
    );
    const guardLine = logs.find((l) => l.includes(GUARD_OUTCOME_PREFIX)) ?? null;
    const guard = guardLine ? JSON.parse(guardLine.slice(guardLine.indexOf(GUARD_OUTCOME_PREFIX) + GUARD_OUTCOME_PREFIX.length)) : null;
    console.log(JSON.stringify({
      ok: res.ok, mode: res.mode, promotedFrom: res.promotedFrom, promotionReason: res.promotionReason,
      runnerRestarted: res.runnerRestarted, serverRestarted: res.serverRestarted,
      errors: res.errors, resultFile: res.resultFile,
      refusalSteps: res.steps.filter((s) => s.step === "refused: server-only restart not possible").length,
      markerTouched: res.steps.some((s) => s.step === "marker touched"),
      markerExists: existsSync(path.join(configDir, "server.restarting")),
      serverAlive: alive.has(6001),
      signals, guard,
    }));
  `);
  const run = spawnSync(process.execPath, ["--import", hookPath, driverPath], { encoding: "utf8" });
  assert.equal(run.status, 0, `subprocess failed: ${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.ok, false);
  assert.equal(out.mode, "server-only");
  assert.equal(out.promotedFrom, undefined);
  assert.equal(out.promotionReason, undefined);
  assert.equal(out.runnerRestarted, false);
  assert.equal(out.serverRestarted, false);
  assert.deepEqual(out.signals, { shutdown: 0, term: 0, kill: 0, drain: 0 });
  assert.equal(out.markerTouched, false);
  assert.equal(out.markerExists, false);
  assert.equal(out.serverAlive, true);
  assert.equal(out.refusalSteps, 1);
  assert.equal(out.guard?.ok, false);
  assert.equal(out.guard?.reason, "server-only-refused");
  assert.match(out.guard?.message ?? "", /cannot load runner-closure: simulated runner-closure load failure/);
  assert.match(out.errors[0] ?? "", /^server-only: vs restart: refused: server-only restart is not possible: cannot load runner-closure:/);
});

test("r6: eligible server-only restart and plain full restart still behave as before", async () => {
  // Eligible server-only restart
  {
    const { w, run, close: stop } = await createHelperWorld({ runnerAlive: true, healthMode: "ok" });
    try {
      const initialRunnerPid = w.runnerPid;
      const initialServerPid = w.serverPid;
      const res = await run({ serverOnly: true });
      assert.equal(res.ok, true);
      assert.equal(res.mode, "server-only");
      assert.equal(res.serverRestarted, true);
      assert.equal(res.runnerRestarted, false);
      assert.equal(res.promotedFrom, undefined);
      assert.equal(w.shutdownCalls.length, 0);
      assert.equal(w.drainCalls.length, 0);
      assert.equal(w.alive.has(initialRunnerPid), true);
      assert.notEqual(w.serverPid, initialServerPid);
    } finally {
      await stop();
    }
  }

  // Plain full restart (no --server-only)
  {
    const { w, run, close: stop } = await createHelperWorld({ runnerAlive: true, healthMode: "ok" });
    try {
      const res = await run({ serverOnly: false, wait: false });
      assert.equal(res.mode, "full");
      assert.equal(res.promotedFrom, undefined);
      assert.ok(w.shutdownCalls.length >= 1, "plain full restart still stops runner via /shutdown");
    } finally {
      await stop();
    }
  }
});

// idea-4011 (a): cancel during a succeeding runner health check must win — never overwrite aborted state, never launch, release drain.
test("idea-4011 (a): cancel during a successful health probe after recovery -> stays aborted, no launch, drain released", async () => {
  let calls = 0;
  let cancelled = false;
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("request timed out");
        err.code = "ETIMEDOUT";
        throw err;
      }
      // Cancel arrives while the recovering /health probe is succeeding.
      abortRestartRequest(w.home, { by: "owner", reason: "cancel during recovery", now: w.nowMs });
      cancelled = true;
      return { ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] };
    },
  });

  const t1 = await w.loop.tick();
  assert.equal(t1.deferred, "runner-health-timeout");
  assert.equal(readRestartRequest(w.home).healthTimeoutDefers, 1);

  w.nowMs += 15_000;
  const t2 = await w.loop.tick();
  assert.equal(cancelled, true);
  assert.equal(t2.state, "aborted", "tick must return aborted when cancel arrived during succeeding /health probe");
  assert.equal(w.fireCalls.length, 0, "cancelled request must never launch");
  assert.equal(w.drainClearCalls.length, 1, "drain must be released when cancelled during /health probe");
  const after = readRestartRequest(w.home);
  assert.equal(after.state, "aborted");
  assert.equal(after.mode, undefined, "cancelled request must not be overwritten with mode: server-only/full");
  assert.match(after.abortReason ?? "", /aborted by owner: cancel during recovery/);
});

test("idea-4011 (a): cancel during sync inside server-only mode check -> stays aborted, no launch, drain released", async () => {
  let syncCalls = 0;
  const w = createCoordWorld({
    deadlineMin: 15,
    needs: "server-restart,build",
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    syncFn: async () => {
      syncCalls += 1;
      abortRestartRequest(w.home, { by: "owner", reason: "cancel during sync", now: w.nowMs });
      return { ok: true, commit: TARGET_SHA, targetSha: TARGET_SHA, pending: { "runner-restart": [] } };
    },
  });

  const r = await w.loop.tick();
  assert.equal(syncCalls, 1);
  assert.equal(r.state, "aborted");
  assert.equal(w.fireCalls.length, 0, "cancelled request must never launch");
  assert.equal(w.drainClearCalls.length, 1, "drain must be released");
  const after = readRestartRequest(w.home);
  assert.equal(after.state, "aborted");
  assert.equal(after.mode, undefined);
  assert.equal(after.sync, undefined, "sync result must not be written onto cancelled request");
  assert.match(after.abortReason ?? "", /aborted by owner: cancel during sync/);
});

test("idea-4011 (a): cancel during failing pre-disqualify health probe -> stays aborted, mode not overwritten", async () => {
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => {
      abortRestartRequest(w.home, { by: "owner", reason: "cancel during bad health", now: w.nowMs });
      return { hash: "no-boot-commit" };
    },
  });

  const r = await w.loop.tick();
  assert.equal(r.state, "aborted");
  assert.equal(w.fireCalls.length, 0);
  assert.equal(w.drainClearCalls.length, 1);
  const after = readRestartRequest(w.home);
  assert.equal(after.state, "aborted");
  assert.equal(after.mode, undefined, "mode must not be overwritten on an aborted request");
});

// idea-4011 (b): verify idea-4004 already prevents a sync.lock failure after a missed health probe from turning server-only into full.
test("idea-4011 (b): sync.lock failure after missed health probe stays server-only refusal and cleans up restart-runtime.lock", async () => {
  const { w, run, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
    onSyncLock: () => {
      throw new Error("fixture sync lock timed out");
    },
  });
  try {
    const initialServerPid = w.serverPid;
    const res = await run({ serverOnly: true });
    assertServerOnlyRefused(res, w, initialServerPid, /sync\.lock failed: fixture sync lock timed out/, "idea-4011 (b) syncLockFailureAfterMiss");
    assert.equal(res.promotedFrom, undefined);
    assert.equal(res.promotionReason, undefined);
    assert.equal(existsSync(path.join(w.outDir, "restart-runtime.lock")), false, "restart-runtime.lock must be released");
    assert.equal(w.alive.has(w.runnerPid), true, "runner 5001 must stay alive");
  } finally {
    await stop();
  }
});

// idea-4011 (c): when another process holds sync.lock ~12s after missed /health probes, helper logs lock-wait and CLI
// extends its wait past 30s to receive the real guard outcome; if even the extended wait expires, CLI reports "still pending".
test("idea-4011 (c): helper emits lock-wait on contended sync.lock and CLI extends wait past 30s with fake lock holder", async () => {
  assert.equal(RESTART_LOCK_WAIT_PREFIX, LOCK_WAIT_PREFIX);

  // 1. Helper emits lock-wait (waiting + acquired) and waiting-sync-lock progress when sync.lock exists.
  const logLines = [];
  const { w, close: stop } = await createHelperWorld({
    runnerAlive: true,
    healthMode: "timeout",
  });
  try {
    const lockFile = path.join(w.runtimeDir, "sync.lock");
    // Fake lock holder creates sync.lock before restartRuntime reaches runUnderSyncLock.
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: w.nowMs, token: "fake-holder" }));

    const res = await restartRuntime(
      {
        home: w.home,
        outDir: w.outDir,
        configDir: w.configDir,
        runtimeDir: w.runtimeDir,
        port: w.serverPort,
        expectedCommit: TARGET_SHA,
        serverOnly: true,
        wait: false,
        stopTimeoutSec: 5,
        bootTimeoutSec: 5,
      },
      {
        platform: "linux",
        serverStopMode: "graceful",
        now: () => w.nowMs,
        sleep: async (ms) => { w.nowMs += ms; },
        pidAlive: (pid) => w.alive.has(pid),
        procEnv: (pid) => (w.alive.has(pid) ? { VIBESQUAD_HOME: w.outDir } : null),
        procInfo: (pid) => (w.alive.has(pid) ? { pid, ppid: 1, cmd: w.cmds.get(pid) ?? "" } : null),
        listenerPid: (port) => (port === w.serverPort && w.serverUp && w.alive.has(w.serverPid) ? w.serverPid : null),
        httpCall: async (url, reqOpts) => {
          if (url.includes(`:${w.runnerPort}/health`)) {
            w.healthAttempts += 1;
            if (Number.isFinite(reqOpts?.timeoutMs)) w.nowMs += reqOpts.timeoutMs;
            const err = new Error("request timed out");
            err.code = "ETIMEDOUT";
            throw err;
          }
          return { status: 200, body: { ok: true } };
        },
        termGracefully: (pid) => { w.termCalls.push(pid); },
        killHard: (pid) => { w.killCalls.push(pid); },
        spawnDetached: () => 9999,
        runnerRestartNeeded: () => ({ needed: false, failClosed: false, reason: "no runner files changed", changed: [], closureSize: 12 }),
        withSyncLock: async (_dir, fn, lockOpts) => {
          // Simulate sync taking the lock during actual acquisition (not pre-existing before entry).
          lockOpts?.onWait?.();
          const prog = JSON.parse(readFileSync(path.join(w.outDir, PROGRESS_FILE), "utf8"));
          assert.equal(prog.phase, "waiting-sync-lock", "progress should show waiting-sync-lock while contended");
          // Fake lock holder holds sync.lock for ~12s on the fake clock.
          w.nowMs += 12_000;
          rmSync(lockFile, { force: true });
          return fn();
        },
        runVs: () => ({ ok: true, out: "" }),
      },
      { ...process.env, VIBESQUAD_HOME: w.outDir, VIBESQUAD_RUNTIME_DIR: w.runtimeDir },
      (line) => logLines.push(line),
    );
    assert.equal(res.ok, false);
    assert.equal(res.mode, "server-only");
    assert.equal(w.termCalls.length, 0);
    assert.ok(logLines.some((l) => l.includes(LOCK_WAIT_PREFIX) && l.includes('"state":"waiting"')), "must log lock-wait waiting");
    assert.ok(logLines.some((l) => l.includes(LOCK_WAIT_PREFIX) && l.includes('"state":"acquired"')), "must log lock-wait acquired");
    const guardLine = logLines.find((l) => l.includes(GUARD_OUTCOME_PREFIX));
    assert.ok(guardLine, "guard outcome line must be emitted");

    // 2. CLI confirmRestartStarted extends past 30s when lock-wait is logged and receives the real guard outcome at 32s.
    const logDir = tmp("vs-4011-cli-log-");
    const logFile = path.join(logDir, "restart.log");
    writeFileSync(logFile, `[t0] ${STARTED_LINE} (pid 42)\n`);
    let t = 0;
    const outcome = await confirmRestartStarted(logFile, 42, {
      waitForGuard: true,
      alive: () => true,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        if (t === 16_000) {
          writeFileSync(logFile, `[t16] ${LOCK_WAIT_PREFIX}{"lock":"sync.lock","state":"waiting"}\n`, { flag: "a" });
        }
        if (t === 28_000) {
          writeFileSync(logFile, `[t28] ${LOCK_WAIT_PREFIX}{"lock":"sync.lock","state":"acquired"}\n`, { flag: "a" });
        }
        if (t === 32_000) {
          writeFileSync(logFile, `${guardLine}\n`, { flag: "a" });
        }
      },
    });
    assert.equal(t, 32_000, "CLI must keep waiting past 30s while lock-wait is present and finish at 32s");
    assert.equal(typeof outcome, "object");
    assert.equal(outcome.status, "refused");
    assert.equal(outcome.reason, "runner-health-timeout");

    // 3. Same timeline without lock-wait still times out at 30s with guard_pending (no regression).
    const logFileNoLock = path.join(logDir, "restart-nolock.log");
    writeFileSync(logFileNoLock, `[t0] ${STARTED_LINE} (pid 42)\n`);
    let t2 = 0;
    const outcomeNoLock = await confirmRestartStarted(logFileNoLock, 42, {
      waitForGuard: true,
      alive: () => true,
      now: () => t2,
      sleep: async (ms) => {
        t2 += ms;
        if (t2 === 32_000) writeFileSync(logFileNoLock, `${guardLine}\n`, { flag: "a" });
      },
    });
    assert.equal(t2, 30_000);
    assert.equal(outcomeNoLock, "guard_pending");

    // 4. Extended wait is bounded (30s + 35s = 65s): if lock is still held past 65s, returns guard_pending (never hangs / never reports started).
    const logFileLong = path.join(logDir, "restart-long.log");
    writeFileSync(logFileLong, `[t0] ${STARTED_LINE} (pid 42)\n[t16] ${LOCK_WAIT_PREFIX}{"lock":"sync.lock","state":"waiting"}\n`);
    let t3 = 0;
    const outcomeLong = await confirmRestartStarted(logFileLong, 42, {
      waitForGuard: true,
      alive: () => true,
      now: () => t3,
      sleep: async (ms) => { t3 += ms; },
    });
    assert.equal(t3, 65_000);
    assert.equal(outcomeLong, "guard_pending");
  } finally {
    await stop();
  }

  // 5. CLI commandRestart reports "still pending: <requestId>, check vs restart status" (never failure, never "restart launched").
  const home = tmp("vs-4011-cli-home-");
  const out = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  let rc;
  try {
    rc = await commandRestart(
      { requestId: "rr-4011" },
      {
        env: { VIBESQUAD_HOME: home },
        teams: TEAMS,
        hasOwnerProof: () => true,
        spawnFn: () => 7777,
        confirmStart: async () => "guard_pending",
      },
    );
  } finally {
    process.stdout.write = origWrite;
  }
  const stdout = out.join("");
  assert.equal(rc, 75);
  assert.match(stdout, /still pending: rr-4011, check vs restart status/);
  assert.doesNotMatch(stdout, /restart launched/);
});

test("idea-4011 M1: coordinator records pending launch without claiming ok:true and keeps watching for helper result", async () => {
  const { runVsAsync, RESTART_PENDING_EXIT_CODE, formatRequestStatus, requestHoldsDrain, FIRING_DRAIN_MAX_MS } = await import("../server/restart-request.mjs");
  const pendingRes = await runVsAsync(["restart"], {
    exec: async () => ({ ok: false, code: RESTART_PENDING_EXIT_CODE, out: "vs restart: still pending: rr-m1, check vs restart status\n", err: "" }),
  });
  assert.equal(pendingRes.ok, false);
  assert.equal(pendingRes.pending, true);
  assert.equal(pendingRes.code, RESTART_PENDING_EXIT_CODE);

  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const logs = [];
  const req = readRestartRequest(w.home);
  const loop = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    runnerCheck: () => ({ needed: false, reason: "server-only" }),
    sync: async () => ({ ok: true, commit: TARGET_SHA, targetSha: TARGET_SHA, built: false, pending: { "runner-restart": [] } }),
    stampOf: () => ({ commit: TARGET_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => pendingRes,
    log: (m) => logs.push(m),
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  await loop.tick();
  const cur = readRestartRequest(w.home);
  assert.equal(cur.state, "firing");
  assert.equal(cur.launch?.pending, true);
  assert.equal(cur.launch?.ok, undefined);
  assert.ok(logs.some((m) => /launch pending/.test(m)), JSON.stringify(logs));
  assert.ok(!logs.some((m) => /vs restart launched/.test(m)), JSON.stringify(logs));
  const status = formatRequestStatus(cur, w.nowMs);
  assert.match(status, /launch pending: waiting for helper result/);
  assert.doesNotMatch(status, /vs restart launched/);
  // idea-4011 r2 M2: pending launch keeps a non-server-only drain held until helper result lands (bounded by FIRING_DRAIN_MAX_MS).
  const fullPending = { ...cur, mode: "full" };
  assert.equal(requestHoldsDrain(fullPending, w.nowMs), true, "pending launch must keep drain held");
  assert.equal(requestHoldsDrain(fullPending, Date.parse(fullPending.firedAt) + FIRING_DRAIN_MAX_MS), false, "pending launch drain still bounded by FIRING_DRAIN_MAX_MS");
  assert.equal(requestHoldsDrain({ ...fullPending, launch: { ok: true, at: fullPending.launch.at } }, w.nowMs), false, "confirmed launch releases request drain");
  assert.equal(requestHoldsDrain({ ...fullPending, launch: { ok: false, at: fullPending.launch.at, error: "boom" } }, w.nowMs), false, "failed launch releases request drain");
  // Request remains firing until helper result lands, then transitions to done.
  w.nowMs += 5000;
  await loop.tick();
  assert.equal(readRestartRequest(w.home).state, "firing");
  writeFileSync(
    path.join(w.home, "restart-2026-12-27T18-00-00-000Z.json"),
    JSON.stringify({ ok: true, mode: "server-only", serverRestarted: true, runnerRestarted: false, requestId: req.id, startedAt: new Date(w.nowMs - 1000).toISOString(), finishedAt: new Date(w.nowMs).toISOString() }),
  );
  w.nowMs += 5000;
  await loop.tick();
  const doneReq = readRestartRequest(w.home);
  assert.equal(doneReq.state, "done");
  assert.equal(requestHoldsDrain({ ...doneReq, mode: "full" }, w.nowMs), false, "done request releases drain");
  const doneStatus = formatRequestStatus(doneReq, w.nowMs);
  assert.doesNotMatch(doneStatus, /launch pending: waiting for helper result/);
  assert.match(doneStatus, /launch confirmed by helper result/);
  const abortedStatus = formatRequestStatus({ ...cur, state: "aborted", abortedAt: new Date(w.nowMs).toISOString(), abortReason: "timed out" }, w.nowMs);
  assert.doesNotMatch(abortedStatus, /launch pending: waiting for helper result/);
  assert.match(abortedStatus, /launch did not confirm before abort/);
});

test("idea-4011 M2: lock-wait marker fires from actual withFileLock contention (not pre-check)", async () => {
  const { withFileLock } = await import("../server/file-lock.mjs");
  const dir = tmp("vs-4011-m2-lock-");
  const lockBase = path.join(dir, "sync");

  // 1. Uncontended acquisition does not emit onWait.
  let waits = 0;
  await withFileLock(lockBase, async () => "ok", { onWait: () => { waits += 1; }, timeoutMs: 2000, staleMs: Infinity });
  assert.equal(waits, 0);

  // 2. Contended acquisition (sync takes sync.lock right before acquire) emits onWait once and acquires after release.
  let releaseHolder;
  const holderReady = new Promise((r) => { releaseHolder = r; });
  const holder = withFileLock(lockBase, async () => {
    await new Promise((r) => setTimeout(r, 80));
    releaseHolder();
  }, { timeoutMs: 2000, staleMs: Infinity });
  const events = [];
  await withFileLock(lockBase, async () => { events.push("acquired"); }, {
    onWait: () => { events.push("waiting"); },
    timeoutMs: 2000,
    staleMs: Infinity,
  });
  await holder;
  await holderReady;
  assert.deepEqual(events, ["waiting", "acquired"]);

  // 3. Helper runUnderSyncLock does NOT emit lock-wait solely from a pre-existing snapshot when acquire succeeds immediately.
  const logLines = [];
  const { w, close: stop } = await createHelperWorld({ runnerAlive: true, healthMode: "timeout" });
  try {
    const staleLock = path.join(w.runtimeDir, "sync.lock");
    writeFileSync(staleLock, JSON.stringify({ pid: process.pid, startedAt: w.nowMs, token: "vanishing" }));
    await restartRuntime(
      {
        home: w.home, outDir: w.outDir, configDir: w.configDir, runtimeDir: w.runtimeDir,
        port: w.serverPort, expectedCommit: TARGET_SHA, serverOnly: true, wait: false, stopTimeoutSec: 5, bootTimeoutSec: 5,
      },
      {
        platform: "linux", serverStopMode: "graceful",
        now: () => w.nowMs, sleep: async (ms) => { w.nowMs += ms; },
        pidAlive: (pid) => w.alive.has(pid),
        procEnv: (pid) => (w.alive.has(pid) ? { VIBESQUAD_HOME: w.outDir } : null),
        procInfo: (pid) => (w.alive.has(pid) ? { pid, ppid: 1, cmd: w.cmds.get(pid) ?? "" } : null),
        listenerPid: (port) => (port === w.serverPort && w.serverUp && w.alive.has(w.serverPid) ? w.serverPid : null),
        httpCall: async () => { const err = new Error("timeout"); err.code = "ETIMEDOUT"; throw err; },
        termGracefully: (pid) => { w.termCalls.push(pid); },
        killHard: (pid) => { w.killCalls.push(pid); },
        spawnDetached: () => 9999,
        runnerRestartNeeded: () => ({ needed: false, failClosed: false, reason: "ok", changed: [], closureSize: 12 }),
        withSyncLock: async (_dir, fn) => { rmSync(staleLock, { force: true }); return fn(); }, // vanished before wait
        runVs: () => ({ ok: true, out: "" }),
      },
      { ...process.env, VIBESQUAD_HOME: w.outDir, VIBESQUAD_RUNTIME_DIR: w.runtimeDir },
      (line) => logLines.push(line),
    );
    assert.ok(!logLines.some((l) => l.includes(LOCK_WAIT_PREFIX)), `should not emit lock-wait without real contention: ${logLines.join("\n")}`);
  } finally {
    await stop();
  }
});

test("idea-4011 M3: owner cancels during runtimeLag() -> no sync-refused, no needs-you, no requester send", async () => {
  const w = createCoordWorld({
    deadlineMin: 15,
    needs: "server-restart,build",
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const reqA = readRestartRequest(w.home);
  const vsCalls = [];
  const logs = [];
  let lagCalled = false;
  const loop = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    sync: async () => ({ ok: false, reason: "dirty runtime checkout" }),
    runtimeLag: async () => {
      lagCalled = true;
      abortRestartRequest(w.home, { by: "owner", reason: "cancel during lag", now: w.nowMs });
      return { sha: BOOT_SHA, behind: 1 };
    },
    stampOf: () => ({ commit: BOOT_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    runVs: async (args) => { vsCalls.push(args); return { ok: true, out: "" }; },
    fire: async () => { throw new Error("must not fire"); },
    log: (m) => logs.push(m),
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  const res = await loop.tick();
  assert.equal(lagCalled, true);
  assert.equal(res.state, "aborted");
  const after = readRestartRequest(w.home);
  assert.equal(after.id, reqA.id);
  assert.equal(after.state, "aborted");
  assert.match(after.abortReason ?? "", /cancel during lag/);
  assert.equal(after.sync, undefined, "sync refusal must not overwrite cancelled request");
  assert.deepEqual(vsCalls, [], `must emit no needs-you/sync-refused/send after cancel, got ${JSON.stringify(vsCalls)}`);
  assert.ok(!logs.some((m) => /sync-skipped|sync-refused/.test(m)), JSON.stringify(logs));
});

test("idea-4011 M4: A cancelled and B created during A's agent-list read -> stale tick drops without draining for B", async () => {
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const reqA = readRestartRequest(w.home);
  let reqB = null;
  const drainSetIds = [];
  const drainClearIds = [];
  const loop = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs,
    listAgents: async () => {
      // Cancel A and create B while A's agent-list read is in flight.
      abortRestartRequest(w.home, { by: "owner", reason: "replace A", now: w.nowMs });
      reqB = createRestartRequest(w.home, { tip: TARGET_SHA.slice(0, 7), requestedBy: "owner", team: "vibesquad", lane: "bug-chaser", now: w.nowMs + 10 });
      return [];
    },
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    runnerCheck: () => ({ needed: true, reason: "full" }),
    stampOf: () => ({ commit: TARGET_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    drain: {
      set: async (req) => { drainSetIds.push(req.id); return { ok: true, status: 200 }; },
      clear: async (id) => { drainClearIds.push(id); return { ok: true, status: 200 }; },
    },
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => { throw new Error("must not fire"); },
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  const res = await loop.tick();
  assert.ok(reqB && reqB.id !== reqA.id);
  assert.equal(res.dropped, true);
  assert.ok(!drainSetIds.includes(reqB.id), `stale tick must not drain for B (${reqB.id}): ${JSON.stringify(drainSetIds)}`);
  assert.equal(readRestartRequest(w.home).id, reqB.id);
  assert.equal(readRestartRequest(w.home).state, "requested");
  assert.equal(readRestartRequest(w.home).mode, undefined);
});

test("idea-4011 L1: direct (non-coordinated) pending restart points to pid, progress file, and log instead of vs restart status", async () => {
  const home = tmp("vs-4011-l1-home-");
  const out = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  let rc;
  try {
    rc = await commandRestart(
      {},
      {
        env: { VIBESQUAD_HOME: home },
        teams: TEAMS,
        hasOwnerProof: () => true,
        spawnFn: () => 8888,
        confirmStart: async () => "guard_pending",
      },
    );
  } finally {
    process.stdout.write = origWrite;
  }
  const stdout = out.join("");
  assert.equal(rc, 75);
  assert.match(stdout, /still pending: pid 8888/);
  assert.match(stdout, /vs-restart-progress\.json/);
  assert.match(stdout, /log:/);
  assert.doesNotMatch(stdout, /vs restart status/);
  assert.doesNotMatch(stdout, /restart launched/);
});

test("idea-4011 r3 M1: releaseDrain with drainHeld undefined never sends id:null when a current request exists", async () => {
  // Case 1: fresh loop starts on a terminal request A -> clears A by id, never null.
  const w1 = createCoordWorld({ deadlineMin: 15 });
  const reqA = readRestartRequest(w1.home);
  abortRestartRequest(w1.home, { by: "owner", reason: "aborted before restart", now: w1.nowMs });
  const cleared1 = [];
  const loop1 = createRestartRequestLoop({
    home: w1.home,
    env: w1.env,
    platform: "linux",
    now: () => w1.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    drain: { set: async () => ({ ok: true }), clear: async (id) => { cleared1.push(id); return { ok: true }; } },
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => { throw new Error("must not fire"); },
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  await loop1.tick();
  assert.deepEqual(cleared1, [reqA.id], "terminal request in fresh process clears by request id, not null");

  // Case 2: fresh loop runs scoped abortOnSyncRefusal for A while drainHeld is undefined -> clears A by id, never null.
  const w2 = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const req2 = readRestartRequest(w2.home);
  const cleared2 = [];
  const loop2 = createRestartRequestLoop({
    home: w2.home,
    env: w2.env,
    platform: "linux",
    now: () => w2.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    sync: async () => ({ ok: false, reason: "dirty checkout" }),
    runtimeLag: async () => ({ sha: BOOT_SHA, behind: 1 }),
    stampOf: () => ({ commit: BOOT_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    drain: { set: async () => ({ ok: true }), clear: async (id) => { cleared2.push(id); return { ok: true }; } },
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => { throw new Error("must not fire"); },
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  await loop2.tick();
  assert.equal(readRestartRequest(w2.home).state, "aborted");
  assert.ok(cleared2.length >= 1, "scoped abort released drain");
  assert.ok(cleared2.every((id) => id === req2.id), `must never send null/other id: ${JSON.stringify(cleared2)}`);

  // Case 3: fresh loop starts with unreadable request file -> clears null (runner only clears id-less legacy drain).
  const w3 = createCoordWorld({ deadlineMin: 15 });
  writeFileSync(path.join(w3.home, "restart-request.json"), "{bad json");
  const cleared3 = [];
  const loop3 = createRestartRequestLoop({
    home: w3.home,
    env: w3.env,
    platform: "linux",
    now: () => w3.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    drain: { set: async () => ({ ok: true }), clear: async (id) => { cleared3.push(id); return { ok: true }; } },
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => { throw new Error("must not fire"); },
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  const r3 = await loop3.tick();
  assert.equal(r3.unreadable, true);
  assert.deepEqual(cleared3, [null], "no readable current request sends null (legacy-only clear at runner)");
});

test("idea-4011 r3 H1: in-flight drain POST for A landing after A cancelled and B created is immediately cleared by A id", async () => {
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const reqA = readRestartRequest(w.home);
  let reqB = null;
  let runnerDrain = null;
  let releaseAPost = null;
  let aPostInFlight = null;
  const events = [];

  const drain = {
    set: async (req) => {
      if (req.id === reqA.id) {
        await new Promise((resolve) => {
          releaseAPost = () => {
            // Simulate A's delayed POST /drain/request finally arriving at runner AFTER A cancelled and B created.
            runnerDrain = { id: req.id, tip: req.tip };
            events.push(`set:${req.id}`);
            resolve();
          };
          aPostInFlight?.();
        });
        return { ok: true, status: 200, body: { ok: true, drain: { kind: "request", request: runnerDrain } } };
      }
      runnerDrain = { id: req.id, tip: req.tip };
      events.push(`set:${req.id}`);
      return { ok: true, status: 200, body: { ok: true, drain: { kind: "request", request: runnerDrain } } };
    },
    clear: async (id) => {
      events.push(`clear:${id}`);
      if (runnerDrain && runnerDrain.id === id) {
        runnerDrain = null;
        return { ok: true, cleared: true, drain: null };
      }
      return { ok: true, cleared: false, drain: runnerDrain };
    },
  };

  const loop = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    runnerCheck: () => ({ needed: true, reason: "full" }),
    stampOf: () => ({ commit: TARGET_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    drain,
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => ({ ok: true, out: "" }),
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });

  // Start A's tick and wait until A's drain POST is in flight.
  const startedA = new Promise((resolve) => { aPostInFlight = resolve; });
  const tickA = loop.tick();
  await startedA;

  // Cancel A and create B while A's POST is still delayed on the wire.
  abortRestartRequest(w.home, { by: "owner", reason: "cancel A", now: w.nowMs });
  reqB = createRestartRequest(w.home, { tip: TARGET_SHA.slice(0, 7), requestedBy: "owner", team: "vibesquad", lane: "bug-chaser", now: w.nowMs + 10 });

  // Now A's delayed POST lands on the runner (storing A.id) and its response reaches the coordinator.
  releaseAPost();
  const resA = await tickA;
  assert.equal(resA.dropped, true, "stale tick A dropped");
  assert.deepEqual(events, [`set:${reqA.id}`, `clear:${reqA.id}`], "coordinator immediately clears A by id on stale response");
  assert.equal(runnerDrain, null, "runner drain is no longer stuck on cancelled A");

  // Also verify: if B is already held at the runner, clearing A by id leaves B intact.
  const loopB = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs + 20,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    runnerCheck: () => ({ needed: true, reason: "full" }),
    stampOf: () => ({ commit: TARGET_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    drain,
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => ({ ok: true, out: "" }),
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  await drain.set(reqB);
  assert.equal(runnerDrain?.id, reqB.id);
  const clrA = await drain.clear(reqA.id);
  assert.equal(clrA.cleared, false, "clearing A never clears B");
  assert.equal(runnerDrain?.id, reqB.id, "B drain remains held");
  assert.ok(loopB);
});

test("idea-4011 r3 M3: pending launch resolves only on a result tagged with its requestId (or timeout)", async () => {
  const { FIRING_TIMEOUT_MS, readRestartProgress, stepRequest } = await import("../server/restart-request.mjs");
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const req = readRestartRequest(w.home);
  const loop = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    runnerCheck: () => ({ needed: false, reason: "server-only" }),
    sync: async () => ({ ok: true, commit: TARGET_SHA, targetSha: TARGET_SHA, built: false, pending: { "runner-restart": [] } }),
    stampOf: () => ({ commit: TARGET_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => ({ ok: false, pending: true, code: 75, out: `vs restart: still pending: ${req.id}` }),
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });
  await loop.tick();
  assert.equal(readRestartRequest(w.home).state, "firing");
  assert.equal(readRestartRequest(w.home).launch?.pending, true);

  // Untagged result (no requestId) must NOT resolve the pending launch.
  w.nowMs += 5000;
  writeFileSync(
    path.join(w.home, "restart-2026-12-27T18-00-01-000Z.json"),
    JSON.stringify({ ok: true, mode: "full", serverRestarted: true, runnerRestarted: true, startedAt: new Date(w.nowMs - 1000).toISOString(), finishedAt: new Date(w.nowMs).toISOString() }),
  );
  await loop.tick();
  assert.equal(readRestartRequest(w.home).state, "firing", "untagged ok result must not resolve pending launch");

  // Untagged progress with alive:false must NOT match (or abort) the pending launch.
  const { matchesProgressForRequest } = await import("../server/restart-coord.mjs");
  writeFileSync(
    path.join(w.home, "vs-restart-progress.json"),
    JSON.stringify({ pid: 99, startedAt: new Date(w.nowMs).toISOString(), phase: "waiting", at: new Date(w.nowMs).toISOString() }),
  );
  const withUntaggedProgress = readRestartRequest(w.home);
  assert.equal(matchesProgressForRequest({ pid: 99, startedAt: new Date(w.nowMs).toISOString(), alive: false }, withUntaggedProgress), false);
  assert.equal(readRestartProgress(w.home, withUntaggedProgress, { alive: () => false }), null);

  // Result tagged with a DIFFERENT requestId must NOT resolve the pending launch.
  w.nowMs += 5000;
  writeFileSync(
    path.join(w.home, "restart-2026-12-27T18-00-02-000Z.json"),
    JSON.stringify({ ok: true, mode: "full", serverRestarted: true, runnerRestarted: true, requestId: "rr-other-9999", startedAt: new Date(w.nowMs - 1000).toISOString(), finishedAt: new Date(w.nowMs).toISOString() }),
  );
  await loop.tick();
  assert.equal(readRestartRequest(w.home).state, "firing", "mismatched requestId must not resolve pending launch");

  // Result tagged with this request's id DOES resolve it.
  w.nowMs += 5000;
  writeFileSync(
    path.join(w.home, "restart-2026-12-27T18-00-03-000Z.json"),
    JSON.stringify({ ok: true, mode: "server-only", serverRestarted: true, runnerRestarted: false, requestId: req.id, startedAt: new Date(w.nowMs - 1000).toISOString(), finishedAt: new Date(w.nowMs).toISOString() }),
  );
  await loop.tick();
  assert.equal(readRestartRequest(w.home).state, "done", "matching requestId resolves pending launch");

  // Timeout path still aborts a pending launch with no matching tagged result.
  const firedMs = w.nowMs;
  const timedOut = { ...readRestartRequest(w.home), state: "firing", firedAt: new Date(firedMs).toISOString(), launch: { pending: true, at: new Date(firedMs).toISOString() } };
  delete timedOut.doneAt;
  delete timedOut.result;
  stepRequest(timedOut, { now: firedMs + FIRING_TIMEOUT_MS + 1, results: [] });
  assert.equal(timedOut.state, "aborted");
});

test("idea-4011 r3 M4: firing request drain TTL is capped to remaining FIRING_DRAIN_MAX_MS and stops refreshing at cap", async () => {
  const { FIRING_DRAIN_MAX_MS, REQUEST_DRAIN_TTL_MS, requestDrainBody, requestHoldsDrain } = await import("../server/restart-request.mjs");
  const firedMs = Date.parse("2026-12-27T18:00:00.000Z");
  const req = { id: "rr-cap-1", tip: "abc1234", state: "firing", mode: "full", firedAt: new Date(firedMs).toISOString(), launch: { pending: true, at: new Date(firedMs).toISOString() } };

  // Early in firing: full REQUEST_DRAIN_TTL_MS.
  const early = requestDrainBody(req, REQUEST_DRAIN_TTL_MS, firedMs + 60_000);
  assert.equal(early.ttlMs, REQUEST_DRAIN_TTL_MS);

  // Near cap (30s left): capped to 30_000 so runner expiry matches hook FIRING_DRAIN_MAX_MS.
  const near = requestDrainBody(req, REQUEST_DRAIN_TTL_MS, firedMs + FIRING_DRAIN_MAX_MS - 30_000);
  assert.equal(near.ttlMs, 30_000);
  assert.equal(firedMs + FIRING_DRAIN_MAX_MS - 30_000 + near.ttlMs, firedMs + FIRING_DRAIN_MAX_MS);

  // Less than 1000ms left (runner minimum ttlMs is 1000) or past cap: returns null (no refresh).
  assert.equal(requestDrainBody(req, REQUEST_DRAIN_TTL_MS, firedMs + FIRING_DRAIN_MAX_MS - 500), null);
  assert.equal(requestDrainBody(req, REQUEST_DRAIN_TTL_MS, firedMs + FIRING_DRAIN_MAX_MS), null);
  assert.equal(requestDrainBody(req, REQUEST_DRAIN_TTL_MS, firedMs + FIRING_DRAIN_MAX_MS + 10_000), null);
  assert.equal(requestHoldsDrain(req, firedMs + FIRING_DRAIN_MAX_MS), false);

  // Missing firedAt while firing fails closed (no refresh).
  assert.equal(requestDrainBody({ ...req, firedAt: undefined }, REQUEST_DRAIN_TTL_MS, firedMs), null);

  // Non-firing open request keeps full TTL.
  assert.equal(requestDrainBody({ ...req, state: "draining" }, REQUEST_DRAIN_TTL_MS, firedMs + FIRING_DRAIN_MAX_MS).ttlMs, REQUEST_DRAIN_TTL_MS);

  // Loop stops refreshing and releases drain once past FIRING_DRAIN_MAX_MS.
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const baseReq = readRestartRequest(w.home);
  const loopFiredAt = w.nowMs;
  writeFileSync(
    path.join(w.home, "restart-request.json"),
    JSON.stringify({ current: { ...baseReq, state: "firing", mode: "full", firedAt: new Date(loopFiredAt).toISOString(), launch: { pending: true, at: new Date(loopFiredAt).toISOString() } }, history: [] }),
  );
  const setTtls = [];
  const clearedIds = [];
  const loop = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    stampOf: () => ({ commit: TARGET_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    drain: {
      set: async (r) => {
        const b = requestDrainBody(r, REQUEST_DRAIN_TTL_MS, w.nowMs);
        if (b) setTtls.push(b.ttlMs);
        return { ok: true, status: 200 };
      },
      clear: async (id) => { clearedIds.push(id); return { ok: true, status: 200 }; },
    },
    runVs: async () => ({ ok: true, out: "" }),
    fire: async () => { throw new Error("must not re-fire"); },
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });

  w.nowMs = loopFiredAt + FIRING_DRAIN_MAX_MS - 20_000;
  await loop.tick();
  assert.deepEqual(setTtls, [20_000], "drain refresh capped to remaining 20s");
  assert.deepEqual(clearedIds, []);

  w.nowMs = loopFiredAt + FIRING_DRAIN_MAX_MS;
  await loop.tick();
  assert.deepEqual(setTtls, [20_000], "no refresh once at FIRING_DRAIN_MAX_MS");
  assert.deepEqual(clearedIds, [baseReq.id], "drain released by id at FIRING_DRAIN_MAX_MS");
});

test("idea-4011 r4 H1: cancel A then queue B before next tick releases held drain A by id and prevents detached scan kill", async () => {
  const { Runner } = await import("../runner/runner.mjs");
  const { DETACHED_FILE } = await import("../runner/detached.mjs");
  const runnerDir = tmp("vs-4011-r4-h1-runner-");
  const fakeKills = [];
  let foundEntries = [];
  const ems = new Map();
  let nextPid = 9100;
  const runner = new Runner({
    dir: runnerDir,
    adapters: {
      fake: {
        canPark: true,
        start({ id, emit }) {
          const pid = nextPid++;
          ems.set(id, emit);
          return { pid, send() { emit("status", { status: "running" }); }, cancel() {}, kill() {} };
        },
      },
    },
    parkGraceMs: 0,
    parkHoldPollMs: 20,
    bgProbe: async () => [],
    detachedScanMs: 60_000,
    detachedFile: path.join(runnerDir, DETACHED_FILE),
    detachedProbe: {
      scan: async () => foundEntries.map((e) => ({ ...e })),
      kill: async (entries) => { fakeKills.push(...entries.map((e) => e.root)); return { killed: entries, skipped: [] }; },
      reapLedger: async () => ({ reaped: [], gone: [], skipped: [], left: [] }),
    },
  });
  try {
    const agentId = runner.create({ provider: "fake", cwd: os.tmpdir(), prompt: "go" });
    ems.get(agentId)("session", { sessionId: `s-${agentId}` });

    const w = createCoordWorld({
      deadlineMin: 15,
      healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    });
    const reqA = readRestartRequest(w.home);
    const clearedIds = [];
    const loop = createRestartRequestLoop({
      home: w.home,
      env: w.env,
      platform: "linux",
      now: () => w.nowMs,
      listAgents: async () => [
        { id: "rn-lead", status: "running", title: "Lead", labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" } },
        { id: "rn-other", status: "running", title: "Other", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } },
      ],
      heldList: async () => null,
      runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
      runnerCheck: () => ({ needed: true, reason: "full" }),
      stampOf: () => ({ commit: TARGET_SHA }),
      teams: () => TEAMS,
      asleepTeams: () => [],
      pauseRegistry: () => ({ teams: TEAMS }),
      drain: {
        set: async (req) => {
          runner.setRequestDrain({ id: req.id, tip: req.tip, ttlMs: 300_000, reason: `restart ${req.id}` });
          await runner._detachedScan;
          return { ok: true, status: 200 };
        },
        clear: async (id) => {
          clearedIds.push(id);
          const cleared = runner.clearRequestDrain({ id });
          return { ok: true, status: 200, cleared };
        },
      },
      runVs: async () => ({ ok: true, out: "" }),
      fire: async () => { throw new Error("must not fire"); },
      progressOf: () => null,
      conferencesOf: () => [],
      requesterWatch: () => false,
    });

    // Tick 1: A holds drain on runner while draining.
    await loop.tick();
    assert.equal(readRestartRequest(w.home).state, "draining", "tick 1 leaves A draining");
    const drainA = runner.drainState();
    assert.equal(drainA?.request?.id, reqA.id, "tick 1 holds drain for A");

    // Cancel A, then queue B (--window -> queued, requestHoldsDrain(B) === false) before next tick.
    abortRestartRequest(w.home, { by: "owner", reason: "cancel A", now: w.nowMs });
    const reqB = createRestartRequest(w.home, {
      tip: TARGET_SHA.slice(0, 7),
      requestedBy: "owner",
      team: "vibesquad",
      lane: "bug-chaser",
      window: true,
      now: w.nowMs + 10,
    });
    assert.equal(reqB.state, "queued");
    assert.notEqual(reqB.id, reqA.id);

    // Tick 2: coordinator sees B queued (not holding drain), must release held drain A by A's own id.
    await loop.tick();
    assert.deepEqual(clearedIds, [reqA.id], "must clear held drain A by its own id");
    assert.equal(runner.drainState(), null, "runner drain A must be cleared");

    // Detached scan with work started after A's drain began must NOT kill it.
    foundEntries = [{ agentId, tokenSha: "x", root: 600, pgid: 600, createdMs: drainA.since + 5000, cmd: "npm test", pids: [{ pid: 600 }] }];
    const scanRes = await runner.scanDetached({ why: "drain" });
    assert.equal(scanRes.refused.length, 0);
    assert.deepEqual(fakeKills, [], "no detached work killed after A cancelled and B queued");

    // Also verify stale held drain D is cleared by D's own id when cur transitions to a different terminal request E.
    const w2 = createCoordWorld({ deadlineMin: 15 });
    const reqC = readRestartRequest(w2.home);
    abortRestartRequest(w2.home, { by: "owner", reason: "abort C", now: w2.nowMs });
    const cleared2 = [];
    const loop2 = createRestartRequestLoop({
      home: w2.home,
      env: w2.env,
      platform: "linux",
      now: () => w2.nowMs,
      listAgents: async () => [
        { id: "rn-lead", status: "running", title: "Lead", labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" } },
        { id: "rn-other", status: "running", title: "Other", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } },
      ],
      heldList: async () => null,
      runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
      runnerCheck: () => ({ needed: true, reason: "full" }),
      stampOf: () => ({ commit: TARGET_SHA }),
      teams: () => TEAMS,
      asleepTeams: () => [],
      pauseRegistry: () => ({ teams: TEAMS }),
      drain: {
        set: async (req) => { runner.setRequestDrain({ id: req.id, tip: req.tip, ttlMs: 300_000, reason: `restart ${req.id}` }); await runner._detachedScan; return { ok: true, status: 200 }; },
        clear: async (id) => { cleared2.push(id); return { ok: true, status: 200, cleared: runner.clearRequestDrain({ id }) }; },
      },
      runVs: async () => ({ ok: true, out: "" }),
      fire: async () => { throw new Error("must not fire"); },
      progressOf: () => null,
      conferencesOf: () => [],
      requesterWatch: () => false,
    });
    const reqD = createRestartRequest(w2.home, { tip: TARGET_SHA.slice(0, 7), requestedBy: "owner", team: "vibesquad", lane: "bug-chaser", now: w2.nowMs + 20 });
    await loop2.tick();
    assert.equal(runner.drainState()?.request?.id, reqD.id);
    abortRestartRequest(w2.home, { by: "owner", reason: "cancel D", now: w2.nowMs + 30 });
    const reqE = createRestartRequest(w2.home, { tip: TARGET_SHA.slice(0, 7), requestedBy: "owner", team: "vibesquad", lane: "bug-chaser", now: w2.nowMs + 40 });
    abortRestartRequest(w2.home, { by: "owner", reason: "cancel E", now: w2.nowMs + 50 });
    await loop2.tick();
    assert.notEqual(reqE.id, reqD.id);
    assert.notEqual(reqC.id, reqD.id);
    assert.deepEqual(cleared2, [reqD.id], "terminal replacement E clears held drain D by D's own id");
    assert.equal(runner.drainState(), null);
  } finally {
    runner.shutdown();
  }
});

test("idea-4011 r4 M1: queuing B while A's cancellation log is in flight still sends A's close/lift notice", async () => {
  const w = createCoordWorld({
    deadlineMin: 15,
    healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
  });
  const reqA = readRestartRequest(w.home);
  let reqB = null;
  const sends = [];
  const logs = [];
  const loop = createRestartRequestLoop({
    home: w.home,
    env: w.env,
    platform: "linux",
    now: () => w.nowMs,
    listAgents: async () => [
      { id: "rn-lead", status: "running", title: "Lead", labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" } },
      { id: "rn-other", status: "running", title: "Other", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } },
    ],
    heldList: async () => null,
    runnerHealth: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, running: 0, held: 0, heldAgents: [] }),
    runnerCheck: () => ({ needed: true, reason: "full" }),
    stampOf: () => ({ commit: TARGET_SHA }),
    teams: () => TEAMS,
    asleepTeams: () => [],
    pauseRegistry: () => ({ teams: TEAMS }),
    runVs: async (args) => {
      if (args[0] === "log" && args[1] === "restart-feedback" && String(args[2]).includes("aborted") && !reqB) {
        // Queue B while A's cancellation log is in flight (A is already marked notifiedAt on disk).
        reqB = createRestartRequest(w.home, {
          tip: TARGET_SHA.slice(0, 7),
          requestedBy: "owner",
          team: "vibesquad",
          lane: "bug-chaser",
          window: true,
          now: w.nowMs + 10,
        });
      }
      if (args[0] === "log") logs.push(args);
      if (args[0] === "send") sends.push({ to: args[1], text: String(args[2]) });
      return { ok: true, out: "" };
    },
    fire: async () => { throw new Error("must not fire"); },
    progressOf: () => null,
    conferencesOf: () => [],
    requesterWatch: () => false,
  });

  // Tick 1: A asks rn-other to hold.
  await loop.tick();
  assert.equal(readRestartRequest(w.home).state, "draining");
  assert.ok(readRestartRequest(w.home).asked?.["rn-other"], "rn-other was asked to hold for A");

  // Cancel A before Tick 2; Tick 2 logs abort, B queues mid-log, A's lift notice MUST still send.
  abortRestartRequest(w.home, { by: "owner", reason: "cancel A", now: w.nowMs + 5 });
  sends.length = 0;
  logs.length = 0;
  await loop.tick();

  assert.ok(reqB && reqB.id !== reqA.id, "B replaced current while A's cancellation log was in flight");
  assert.equal(readRestartRequest(w.home).id, reqB.id);
  assert.equal(readRestartRequest(w.home).state, "queued");
  const sendsForA = sends.filter((s) => s.to === "rn-other" && s.text.includes(reqA.id) && /lift your background-suite hold/i.test(s.text));
  assert.equal(sendsForA.length, 1, `expected sendsForA=1, got ${JSON.stringify(sends)}`);
});

test("idea-4011 r5 H1: fresh coordinator reads runner drain owner, clears A (not queued B), retries on cleared:false, prevents detached kill", async () => {
  const { Runner } = await import("../runner/runner.mjs");
  const { DETACHED_FILE } = await import("../runner/detached.mjs");
  const runnerDir = tmp("vs-4011-r5-h1-runner-");
  const fakeKills = [];
  let foundEntries = [];
  const ems = new Map();
  let nextPid = 9200;
  const runner = new Runner({
    dir: runnerDir,
    adapters: {
      fake: {
        canPark: true,
        start({ id, emit }) {
          const pid = nextPid++;
          ems.set(id, emit);
          return { pid, send() { emit("status", { status: "running" }); }, cancel() {}, kill() {} };
        },
      },
    },
    parkGraceMs: 0,
    parkHoldPollMs: 20,
    bgProbe: async () => [],
    detachedScanMs: 60_000,
    detachedFile: path.join(runnerDir, DETACHED_FILE),
    detachedProbe: {
      scan: async () => foundEntries.map((e) => ({ ...e })),
      kill: async (entries) => { fakeKills.push(...entries.map((e) => e.root)); return { killed: entries, skipped: [] }; },
      reapLedger: async () => ({ reaped: [], gone: [], skipped: [], left: [] }),
    },
  });
  try {
    const agentId = runner.create({ provider: "fake", cwd: os.tmpdir(), prompt: "go" });
    ems.get(agentId)("session", { sessionId: `s-${agentId}` });

    // A was cancelled after setting runner drain; B is now queued on disk.
    const w = createCoordWorld({ deadlineMin: 15 });
    const reqA = readRestartRequest(w.home);
    const drainA = runner.setRequestDrain({ id: reqA.id, tip: TARGET_SHA.slice(0, 7), ttlMs: 300_000, reason: `restart ${reqA.id}` });
    await runner._detachedScan;
    abortRestartRequest(w.home, { by: "owner", reason: "cancel A", now: w.nowMs });
    const reqB = createRestartRequest(w.home, {
      tip: TARGET_SHA.slice(0, 7),
      requestedBy: "owner",
      team: "vibesquad",
      lane: "bug-chaser",
      window: true,
      now: w.nowMs + 10,
    });
    assert.equal(reqB.state, "queued");
    assert.notEqual(reqB.id, reqA.id);

    // Fresh coordinator (drainHeld undefined): first clear returns cleared:false (must retry), second clears A.
    const clearedIds = [];
    let forceFalse = true;
    let healthReads = 0;
    const freshLoop = createRestartRequestLoop({
      home: w.home,
      env: w.env,
      platform: "linux",
      now: () => w.nowMs,
      listAgents: async () => [],
      heldList: async () => null,
      runnerHealth: async () => { healthReads += 1; return { ok: true, pid: 5001, bootCommit: BOOT_SHA, drain: runner.drainState() }; },
      teams: () => TEAMS,
      asleepTeams: () => [],
      pauseRegistry: () => ({ teams: TEAMS }),
      drain: {
        set: async () => { throw new Error("must not set drain for queued B"); },
        clear: async (id) => {
          clearedIds.push(id);
          if (forceFalse) { forceFalse = false; return { ok: true, status: 200, cleared: false, drain: runner.drainState() }; }
          const cleared = runner.clearRequestDrain({ id });
          return { ok: true, status: 200, cleared, drain: runner.drainState() };
        },
      },
      runVs: async () => ({ ok: true, out: "" }),
      fire: async () => { throw new Error("must not fire"); },
      progressOf: () => null,
      conferencesOf: () => [],
      requesterWatch: () => false,
    });

    // Tick 1: reads drain owner (A), sends clear(A) — never B — gets cleared:false so does not mark cleanup done.
    await freshLoop.tick();
    assert.ok(healthReads >= 1, "fresh coordinator must read runner drain owner first");
    assert.deepEqual(clearedIds, [reqA.id], "must clear A by its own id, never queued B");
    assert.equal(runner.drainState()?.request?.id, reqA.id, "runner still holds A after cleared:false");

    // Tick 2: retries, reads owner (A), clears A with cleared:true.
    await freshLoop.tick();
    assert.deepEqual(clearedIds, [reqA.id, reqA.id], "must retry on cleared:false");
    assert.equal(runner.drainState(), null, "A's drain must be cleared on retry");
    assert.equal(readRestartRequest(w.home).id, reqB.id, "B remains current");
    assert.equal(readRestartRequest(w.home).state, "queued", "B remains queued and untouched");

    // Tick 3: cleanup marked complete after cleared:true, no more DELETEs.
    await freshLoop.tick();
    assert.equal(clearedIds.length, 2, "no further DELETE once cleared:true");

    // Detached scan kills nothing now that A is cleared.
    foundEntries = [{ agentId, tokenSha: "x", root: 601, pgid: 601, createdMs: drainA.since + 5000, cmd: "npm test", pids: [{ pid: 601 }] }];
    const scanRes = await runner.scanDetached({ why: "drain" });
    assert.equal(scanRes.refused.length, 0);
    assert.deepEqual(fakeKills, [], "no detached work killed after fresh coordinator clears A");

    // Id-less legacy drain with no open drain-holding request (B queued) clears with null.
    const legacyCleared = [];
    let legacyHeld = { id: "", tip: "" };
    const legacyLoop = createRestartRequestLoop({
      home: w.home,
      env: w.env,
      platform: "linux",
      now: () => w.nowMs,
      listAgents: async () => [],
      heldList: async () => null,
      runnerHealth: async () => ({ ok: true, drain: legacyHeld ? { kind: "request", request: legacyHeld } : null }),
      teams: () => TEAMS,
      asleepTeams: () => [],
      pauseRegistry: () => ({ teams: TEAMS }),
      drain: {
        set: async () => { throw new Error("must not set drain for queued B"); },
        clear: async (id) => { legacyCleared.push(id); legacyHeld = null; return { ok: true, cleared: true, drain: null }; },
      },
      runVs: async () => ({ ok: true, out: "" }),
      fire: async () => { throw new Error("must not fire"); },
      progressOf: () => null,
      conferencesOf: () => [],
      requesterWatch: () => false,
    });
    await legacyLoop.tick();
    assert.deepEqual(legacyCleared, [null], "id-less legacy drain cleared with null when B is queued");

    // Restart-only drain (no .request) sends no DELETE /drain/request and marks cleanup complete.
    const restartOnlyCleared = [];
    const restartOnlyLoop = createRestartRequestLoop({
      home: w.home,
      env: w.env,
      platform: "linux",
      now: () => w.nowMs,
      listAgents: async () => [],
      heldList: async () => null,
      runnerHealth: async () => ({ ok: true, drain: { kind: "restart", since: w.nowMs - 1000, until: w.nowMs + 60_000, reason: "vs restart" } }),
      teams: () => TEAMS,
      asleepTeams: () => [],
      pauseRegistry: () => ({ teams: TEAMS }),
      drain: {
        set: async () => { throw new Error("must not set drain for queued B"); },
        clear: async (id) => { restartOnlyCleared.push(id); return { ok: true, cleared: false }; },
      },
      runVs: async () => ({ ok: true, out: "" }),
      fire: async () => { throw new Error("must not fire"); },
      progressOf: () => null,
      conferencesOf: () => [],
      requesterWatch: () => false,
    });
    await restartOnlyLoop.tick();
    await restartOnlyLoop.tick();
    assert.deepEqual(restartOnlyCleared, [], "restart-only drain sends no /drain/request DELETE");
  } finally {
    runner.shutdown();
  }
});

test("idea-4011 r5 L1: matching helper result abort during idle wait drops 'did not confirm' phrase", async () => {
  const { stepRequest } = await import("../server/restart-request.mjs");
  const w = createCoordWorld({ deadlineMin: 15 });
  const req = readRestartRequest(w.home);
  const firedAt = new Date(w.nowMs).toISOString();
  const base = {
    ...req,
    state: "firing",
    firedAt,
    launch: { pending: true, at: firedAt },
  };
  const stepRes = stepRequest(base, {
    now: w.nowMs + 5000,
    leads: [],
    drained: new Set(),
    held: null,
    results: [{
      file: "restart-2026-12-27T18-00-00-000Z.json",
      ok: false,
      requestId: req.id,
      controlAbort: { by: "owner", reason: "wrong tip" },
      errors: ["aborted by owner while waiting for runner idle: wrong tip; nothing was stopped"],
      startedAt: firedAt,
      finishedAt: new Date(w.nowMs + 4000).toISOString(),
    }],
    asleep: new Set(),
    verdicts: new Map(),
    progress: null,
    stamp: null,
  });
  assert.ok(stepRes !== null);
  assert.equal(base.state, "aborted");
  assert.equal(base.result?.controlAbort, true);
  const status = formatRequestStatus(base, w.nowMs + 5000);
  assert.doesNotMatch(status, /did not confirm/i);
  assert.match(status, /vs restart abort by owner while the restart waited for runner idle: wrong tip; nothing was stopped/);

  // Also works for persisted records without result.controlAbort (inferred from matching result + abortReason).
  const legacyStatus = formatRequestStatus({
    ...base,
    result: { file: base.result.file, ok: false, finishedAt: base.result.finishedAt },
  }, w.nowMs + 5000);
  assert.doesNotMatch(legacyStatus, /did not confirm/i);
});

test("idea-4072/4074: releaseDrain retries until DELETE confirms the request drain is gone", async (t) => {
  const makeLoop = ({ clearFn, healthFn, withRequest = true }) => {
    const home = tmp("vs-4072-home-");
    const runtimeDir = tmp("vs-4072-rt-");
    const env = { ...process.env, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtimeDir };
    const logs = [];
    const setCalls = [];
    let nowMs = T0;
    const req = withRequest ? createRestartRequest(home, {
      tip: TARGET_SHA.slice(0, 7),
      needs: "server-restart",
      requestedBy: "rn-lead",
      team: "vibesquad",
      lane: "bug-chaser",
      deadlineMin: 15,
      now: nowMs,
    }) : null;
    const loop = createRestartRequestLoop({
      home,
      env,
      platform: "linux",
      now: () => nowMs,
      teams: () => TEAMS,
      asleepTeams: () => [],
      listAgents: async () => [
        { id: "rn-lead", status: "running", title: "Lead", labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" } },
        { id: "rn-other", status: "running", title: "Hub", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } },
      ],
      heldList: async () => null,
      runnerHealth: healthFn ?? (async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA, drain: null })),
      runnerState: async () => ({ alive: true, present: true, state: "running", pid: 5001 }),
      runnerCheck: () => ({ needed: true, reason: "full" }),
      stampOf: () => ({ commit: TARGET_SHA }),
      sync: async () => ({ ok: true, commit: TARGET_SHA, targetSha: TARGET_SHA, pending: { "runner-restart": [] } }),
      runVs: async () => ({ ok: true, out: "" }),
      fire: async () => { throw new Error("must not fire"); },
      drain: {
        set: async (r) => { setCalls.push(r.id); return { ok: true }; },
        clear: clearFn,
      },
      conferencesOf: () => [],
      log: (line) => logs.push(line),
    });
    return { home, req, loop, logs, setCalls, tick: () => { nowMs += 1000; return loop.tick(); }, now: () => nowMs };
  };

  // (1) Unprobed: held drain A, runner already lost it (cleared:false, drain:null) -> one DELETE, no retry logs over 5 ticks.
  const goneCalls = [];
  const wGone = makeLoop({
    clearFn: async (id) => { goneCalls.push(id); return { ok: true, status: 200, cleared: false, drain: null }; },
  });
  await wGone.tick();
  assert.equal(readRestartRequest(wGone.home).state, "draining");
  assert.deepEqual(wGone.setCalls, [wGone.req.id]);
  abortRestartRequest(wGone.home, { by: "owner", reason: "cancel A", now: wGone.now() });
  for (let i = 0; i < 6; i++) await wGone.tick();
  assert.deepEqual(goneCalls, [wGone.req.id], "unprobed drain:null must send exactly one DELETE");
  assert.equal(wGone.logs.filter((l) => /will retry|not confirmed/i.test(l)).length, 0, `unexpected retry logs: ${JSON.stringify(wGone.logs)}`);

  // (2) Unprobed: held drain A, runner holds a different drain id -> one DELETE, no retry logs over 5 ticks.
  const otherCalls = [];
  const wOther = makeLoop({
    clearFn: async (id) => {
      otherCalls.push(id);
      return { ok: true, status: 200, cleared: false, drain: { kind: "request", request: { id: "rr-other-9999", tip: "deadbee" } } };
    },
  });
  await wOther.tick();
  abortRestartRequest(wOther.home, { by: "owner", reason: "cancel A", now: wOther.now() });
  for (let i = 0; i < 6; i++) await wOther.tick();
  assert.deepEqual(otherCalls, [wOther.req.id], "unprobed different drain id must send exactly one DELETE");
  assert.equal(wOther.logs.filter((l) => /will retry|not confirmed/i.test(l)).length, 0, `unexpected retry logs: ${JSON.stringify(wOther.logs)}`);

  // (3) Unprobed: held drain A, runner still holds A with cleared:false -> still retries until gone.
  const heldCalls = [];
  let runnerStillHoldsA = true;
  const wHeld = makeLoop({
    clearFn: async (id) => {
      heldCalls.push(id);
      return {
        ok: true,
        status: 200,
        cleared: false,
        drain: runnerStillHoldsA ? { kind: "request", request: { id: wHeld.req.id, tip: TARGET_SHA.slice(0, 7) } } : null,
      };
    },
  });
  await wHeld.tick();
  abortRestartRequest(wHeld.home, { by: "owner", reason: "cancel A", now: wHeld.now() });
  await wHeld.tick();
  const heldAfterTick1 = heldCalls.length;
  assert.ok(heldAfterTick1 >= 1, "must attempt DELETE on abort tick");
  await wHeld.tick();
  assert.equal(heldCalls.length, heldAfterTick1 + 1, "must keep retrying on next tick while runner still holds exact id A");
  assert.ok(heldCalls.every((id) => id === wHeld.req.id));
  const retryLogsWhileHeld = wHeld.logs.filter((l) => /will retry/i.test(l)).length;
  assert.equal(retryLogsWhileHeld, heldCalls.length, "must log retry for each unconfirmed DELETE while runner still holds A");
  runnerStillHoldsA = false;
  const heldBeforeGone = heldCalls.length;
  for (let i = 0; i < 5; i++) await wHeld.tick();
  assert.equal(heldCalls.length, heldBeforeGone + 1, "must stop retrying after runner reports drain:null");
  assert.equal(wHeld.logs.filter((l) => /will retry/i.test(l)).length, retryLogsWhileHeld, "no further retry logs after drain:null");

  // (4) Probed: health reports A, DELETE returns cleared:false and drain:null -> one DELETE, no retry logs over 5 ticks.
  const probedCalls = [];
  let probedHealthReads = 0;
  const wProbed = makeLoop({
    healthFn: async () => {
      probedHealthReads += 1;
      return { ok: true, pid: 5001, bootCommit: BOOT_SHA, drain: { kind: "request", request: { id: wProbed.req.id, tip: TARGET_SHA.slice(0, 7) } } };
    },
    clearFn: async (id) => { probedCalls.push(id); return { ok: true, status: 200, cleared: false, drain: null }; },
  });
  abortRestartRequest(wProbed.home, { by: "owner", reason: "cancel A", now: wProbed.now() });
  for (let i = 0; i < 6; i++) await wProbed.tick();
  assert.deepEqual(probedCalls, [wProbed.req.id], "probed drain:null must send exactly one DELETE");
  assert.equal(probedHealthReads, 1, "probed drain:null must mark drainHeld=null and stop re-probing");
  assert.equal(wProbed.logs.filter((l) => /will retry|not confirmed/i.test(l)).length, 0, `unexpected retry logs: ${JSON.stringify(wProbed.logs)}`);

  // (5) Probed: health reports A, DELETE returns cleared:false with different holder B -> re-probes and clears B.
  const swapCalls = [];
  let currentHolder = null;
  const wSwap = makeLoop({
    healthFn: async () => ({
      ok: true,
      pid: 5001,
      bootCommit: BOOT_SHA,
      drain: currentHolder ? { kind: "request", request: { id: currentHolder, tip: TARGET_SHA.slice(0, 7) } } : null,
    }),
    clearFn: async (id) => {
      swapCalls.push(id);
      if (swapCalls.length === 1) {
        currentHolder = "rr-orphan-b";
        return { ok: true, status: 200, cleared: false, drain: { kind: "request", request: { id: currentHolder, tip: TARGET_SHA.slice(0, 7) } } };
      }
      currentHolder = null;
      return { ok: true, status: 200, cleared: true, drain: null };
    },
  });
  currentHolder = wSwap.req.id;
  abortRestartRequest(wSwap.home, { by: "owner", reason: "cancel A", now: wSwap.now() });
  await wSwap.tick();
  await wSwap.tick();
  await wSwap.tick();
  assert.deepEqual(swapCalls, [wSwap.req.id, "rr-orphan-b"], "probed holder swap must re-probe and clear orphaned B");

  for (const [name, response] of [
    ["without a drain field", { ok: true, cleared: false }],
    ["with ok:false and drain:null", { ok: false, cleared: false, drain: null }],
  ]) {
    await t.test(`unprobed DELETE retries ${name}`, async () => {
      const calls = [];
      let reply = response;
      const w = makeLoop({ clearFn: async (id) => { calls.push(id); return reply; } });
      await w.tick();
      abortRestartRequest(w.home, { by: "owner", reason: "cancel A", now: w.now() });
      await w.tick();
      assert.ok(calls.length > 0, "must try to clear A on abort");
      const afterAbort = calls.length;
      await w.tick();
      assert.deepEqual(calls.slice(afterAbort), [w.req.id], "unconfirmed clear must retry on the next tick");
      assert.equal(w.logs.filter((line) => /runner drain clear not confirmed/.test(line)).length, calls.length);
      reply = { ok: true, cleared: false, drain: null };
      for (let i = 0; i < 3; i++) await w.tick();
      assert.deepEqual(calls, Array(afterAbort + 2).fill(w.req.id), "confirmed absence must stop further retries");
    });
  }

  await t.test("unprobed null target retries an id-less holder and stops on rr-b", async () => {
    const calls = [];
    let holder = { tip: TARGET_SHA.slice(0, 7) };
    const w = makeLoop({
      withRequest: false,
      healthFn: async () => ({ ok: true, pid: 5001, bootCommit: BOOT_SHA }),
      clearFn: async (id) => {
        calls.push(id);
        return { ok: true, cleared: false, drain: { kind: "request", request: holder } };
      },
    });
    await w.tick();
    await w.tick();
    assert.deepEqual(calls, [null, null], "an id-less holder matches a null target");
    holder = { ...holder, id: "rr-b" };
    for (let i = 0; i < 3; i++) await w.tick();
    assert.deepEqual(calls, [null, null, null], "a named holder ends null-target retries");
  });

  await t.test("unprobed DELETE stops on a restart-only drain", async () => {
    const calls = [];
    const w = makeLoop({
      clearFn: async (id) => {
        calls.push(id);
        return { ok: true, cleared: false, drain: { kind: "restart" } };
      },
    });
    await w.tick();
    abortRestartRequest(w.home, { by: "owner", reason: "cancel A", now: w.now() });
    for (let i = 0; i < 3; i++) await w.tick();
    assert.deepEqual(calls, [w.req.id]);
    assert.deepEqual(w.logs.filter((line) => /runner drain clear not confirmed|runner drain held by/.test(line)), []);
  });

  await t.test("unprobed DELETE logs the foreign holder once", () => {
    assert.deepEqual(wOther.logs.filter((line) => line.includes("runner drain held by")), [
      `restart-request ${wOther.req.id}: runner drain held by rr-other-9999; stopping clear retries`,
    ]);
  });
});
