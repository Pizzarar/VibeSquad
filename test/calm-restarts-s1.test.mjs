// Calm Restarts S1 tests (docs/PLAN_CALM_RESTARTS.md):
// 1. One runner-staleness definition: hashRunnerFiles hashes exact runnerImportClosure (fail-safe, slim runtime mirror).
// 2. Mutual exclusion: POST /restart-gate returns busy:true under any drain (vs restart or request);
//    POST /drain and POST /drain/request return 409 while the restart gate is closed.
// 3. Shared 409 -> 503/transport rediscovery handler (admitRunnerDrain) in restart-request.mjs and restart-runtime.mjs,
//    covering all applicable RC3 findings and upgrade cases.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Runner } from "../runner/runner.mjs";
import { createServer, hashRunnerFiles } from "../runner/server.mjs";
import { admitRunnerDrain, handleDrainAdmission, RESTART_GATE_MAX_TTL_MS } from "../server/restart-coord.mjs";
import { closeRestartGate, restartIfStillIdle, superviseRunner } from "../server/runner-supervisor.mjs";
import * as rr from "../server/restart-request.mjs";
import { restartRuntime } from "../scripts/restart-runtime.mjs";
import { trackedRuntimeFiles } from "../server/sync-runtime.mjs";
import { RunnerDownError, RunnerHttpError } from "../server/backend/runner-client.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs = [];
after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });
const tmp = (prefix = "vs-s1-") => { const d = mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; };
const ADMIN = "admin-token-s1";
const adminHdr = { authorization: `Bearer ${ADMIN}` };

async function startRunnerServer(opts = {}) {
  const adapter = {
    canPark: true,
    start({ emit }) {
      return { pid: 1234, send() { emit("status", { status: "running" }); }, cancel() {}, kill() {} };
    },
  };
  const runner = new Runner({
    dir: path.join(tmp(), "agents"),
    adapters: { fake: adapter },
    parkGraceMs: 0,
    parkHoldPollMs: 20,
    parkHoldMaxMs: 60_000,
    bgProbe: async () => [],
    ...opts,
  });
  const srv = createServer(runner, { token: ADMIN, hash: "s1-hash", onShutdown() {} });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const call = async (method, route, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { ...adminHdr, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, body: json };
  };
  const stop = async () => { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); runner.shutdown(); };
  return { runner, port, call, stop };
}

// ---- 1. Hash unification, fail-safe, upgrade, slim runtime mirror ----

test("S1: hashRunnerFiles matches across repo root, runner/ subdir, and a slim TRACKED_ENTRIES runtime copy", () => {
  const hRepo = hashRunnerFiles(REPO_ROOT);
  const hRunnerDir = hashRunnerFiles(path.join(REPO_ROOT, "runner"));
  assert.match(hRepo, /^[0-9a-f]{64}$/);
  assert.equal(hRepo, hRunnerDir, "root and root/runner yield the exact same closure hash");

  // Build a slim runtime mirror containing only TRACKED_ENTRIES (no .git, no src/, no test/, no docs/).
  const slim = tmp("vs-s1-slim-");
  const tracked = trackedRuntimeFiles(REPO_ROOT, "HEAD");
  for (const rel of tracked) {
    const src = path.join(REPO_ROOT, ...rel.split("/"));
    if (!existsSync(src)) continue;
    const dst = path.join(slim, ...rel.split("/"));
    mkdirSync(path.dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
  assert.equal(existsSync(path.join(slim, ".git")), false);
  assert.equal(existsSync(path.join(slim, "src")), false);
  assert.equal(hashRunnerFiles(slim), hRepo, "slim runtime mirror computes the exact same closure hash without git");
  assert.equal(hashRunnerFiles(path.join(slim, "runner")), hRepo);
});

test("S1: slim runtime copy boots runner/server.mjs and reports the closure hash on /health", async () => {
  const slim = tmp("vs-s1-slim-boot-");
  const home = path.join(tmp("vs-s1-slim-home-"), "runner");
  const tracked = trackedRuntimeFiles(REPO_ROOT, "HEAD");
  for (const rel of tracked) {
    const src = path.join(REPO_ROOT, ...rel.split("/"));
    if (!existsSync(src)) continue;
    const dst = path.join(slim, ...rel.split("/"));
    mkdirSync(path.dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
  const expectedHash = hashRunnerFiles(slim);
  assert.match(expectedHash, /^[0-9a-f]{64}$/);

  const child = spawn(process.execPath, [path.join(slim, "runner", "server.mjs"), "--port", "0", "--home", home], {
    cwd: slim,
    env: { ...process.env, VIBESQUAD_HOME: path.dirname(home), VIBESQUAD_START_RUNNER: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c; });
  try {
    const discFile = path.join(home, "runner.json");
    const tokenFile = path.join(home, "token");
    const deadline = Date.now() + 15_000;
    while ((!existsSync(discFile) || !existsSync(tokenFile)) && Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`slim runner exited early (${child.exitCode}): ${stderr}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(discFile), `slim runner did not publish runner.json: ${stderr}`);
    const { port } = JSON.parse(readFileSync(discFile, "utf8"));
    const token = readFileSync(tokenFile, "utf8").trim();
    const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.hash, expectedHash, "booted slim runner reports the exact closure hash");
  } finally {
    try { child.kill("SIGTERM"); } catch {}
    await new Promise((r) => child.once("exit", r));
  }
});

test("S1: hashRunnerFiles fails safe (null) on dynamic import or symlink escape, and supervisor skips stale-hash kill", async () => {
  const root = tmp("vs-s1-failsafe-");
  mkdirSync(path.join(root, "runner"), { recursive: true });
  writeFileSync(path.join(root, "runner", "server.mjs"), "export async function load(x) { return import(x); }\n");
  assert.equal(hashRunnerFiles(root), null, "dynamic import fails safe to null");

  // Symlink escaping root also fails safe to null.
  const outside = tmp("vs-s1-outside-");
  writeFileSync(path.join(outside, "secret.mjs"), "export const x = 1;\n");
  const root2 = tmp("vs-s1-sym-");
  mkdirSync(path.join(root2, "runner"), { recursive: true });
  symlinkSync(path.join(outside, "secret.mjs"), path.join(root2, "runner", "link.mjs"));
  writeFileSync(path.join(root2, "runner", "server.mjs"), 'import "./link.mjs";\n');
  assert.equal(hashRunnerFiles(root2), null, "symlink fails safe to null");

  // Supervisor with diskHash returning null does NOT kill a healthy live runner.
  const logs = [];
  const pending = [];
  let restarts = 0;
  const sup = superviseRunner({ rc: { healthy: async () => true } }, {
    checkMs: 5000,
    minBackoffMs: 100,
    maxBackoffMs: 400,
    healthInfo: async () => ({ hash: "live-hash", running: 0, held: 0, drain: null }),
    diskHash: () => null,
    restart: async () => { restarts += 1; },
    log: (m) => logs.push(m),
    setTimer: (fn) => { pending.push(fn); return { unref() {} }; },
    clearTimer() {},
  });
  await sup.ready;
  await pending.shift()();
  assert.equal(restarts, 0, "never kills live runner when disk closure hash is unavailable");
  assert.equal(logs.filter((l) => /closure hash unavailable/.test(l)).length, 1, "logged once");
  sup.stop();
});

// ---- 2. Runner /restart-gate <-> /drain* mutual exclusion (RC3 p1 r4 M1, r5 M1, r6 M1) ----

test("S1 (RC3): POST /restart-gate returns busy:true while vs restart OR request drain is active; closes once cleared", async () => {
  const s = await startRunnerServer();
  try {
    // 1. vs restart drain blocks /restart-gate
    assert.equal((await s.call("POST", "/drain", { ttlMs: 60_000, reason: "vs restart pid 1" })).status, 200);
    const g1 = await s.call("POST", "/restart-gate", { ttlMs: 30_000 });
    assert.equal(g1.status, 200);
    assert.equal(g1.body.gated, false);
    assert.equal(g1.body.busy, true);
    assert.equal(g1.body.drain.kind, "restart");
    assert.equal((await s.call("DELETE", "/drain")).status, 200);

    // 2. request drain ALSO blocks /restart-gate (fixes p1 r4 M1, p1 r5 M1)
    assert.equal((await s.call("POST", "/drain/request", { id: "rr-1", tip: "abc1234", ttlMs: 60_000, reason: "req" })).status, 200);
    const g2 = await s.call("POST", "/restart-gate", { ttlMs: 30_000 });
    assert.equal(g2.status, 200);
    assert.equal(g2.body.gated, false);
    assert.equal(g2.body.busy, true);
    assert.equal(g2.body.drain.kind, "request");

    // closeRestartGate + restartIfStillIdle against this runner refuses to kill while request drain is active.
    const owner = {
      rc: {
        request: async (method, route, body) => {
          const r = await s.call(method, route, body);
          if (r.status >= 400) throw new RunnerHttpError(r.status, r.body?.error ?? "err");
          return r.body;
        },
      },
    };
    let kills = 0;
    const res = await restartIfStillIdle(owner, { gate: closeRestartGate, restart: async () => { kills += 1; } });
    assert.equal(res.restarted, false);
    assert.equal(res.gate.busy, true);
    assert.equal(res.gate.drain.kind, "request");
    assert.equal(kills, 0, "RR1 must not kill runner while request drain is active");

    // 3. Clearing request drain lets /restart-gate close.
    assert.equal((await s.call("DELETE", "/drain/request", { id: "rr-1" })).status, 200);
    const g3 = await s.call("POST", "/restart-gate", { ttlMs: 30_000 });
    assert.equal(g3.status, 200);
    assert.equal(g3.body.gated, true);
    assert.equal(g3.body.busy, false);
  } finally {
    await s.stop();
  }
});

test("S1 (RC3): POST /drain and POST /drain/request return 409 while restart gate is closed; accept once reopened", async () => {
  const s = await startRunnerServer();
  try {
    const g = await s.call("POST", "/restart-gate", { ttlMs: 30_000 });
    assert.equal(g.body.gated, true);

    const d1 = await s.call("POST", "/drain", { ttlMs: 60_000, reason: "vs restart" });
    assert.equal(d1.status, 409);
    assert.equal(d1.body.code, "RESTART_GATE_CLOSED");
    assert.equal(s.runner.drainState(), null, "drain must not be set while gate is closed");

    const d2 = await s.call("POST", "/drain/request", { id: "rr-2", tip: "abc1234", ttlMs: 60_000, reason: "req" });
    assert.equal(d2.status, 409);
    assert.equal(d2.body.code, "RESTART_GATE_CLOSED");
    assert.equal(s.runner.drainState(), null, "request drain must not be set while gate is closed");

    // Reopen gate -> both routes accept again.
    assert.equal((await s.call("DELETE", "/restart-gate")).body.cleared, true);
    assert.equal((await s.call("POST", "/drain/request", { id: "rr-2", tip: "abc1234", ttlMs: 60_000, reason: "req" })).status, 200);
    assert.equal((await s.call("POST", "/drain", { ttlMs: 60_000, reason: "vs restart" })).status, 200);
  } finally {
    await s.stop();
  }
});

// ---- 3. Shared admitRunnerDrain & callers (RC3 p1b r7 M1, r8 M1, r8 M3, minimal r1-r3 M1) ----

test("S1: admitRunnerDrain retries 409 -> 503 -> transport error with rediscovery and defers on timeout", async () => {
  // Sequence: 409 -> 503 -> ECONNRESET -> 200
  let t = 0;
  let rediscovers = 0;
  const seq = [
    () => { throw new RunnerHttpError(409, "restart gate is closed"); },
    () => { throw new RunnerDownError("RUNNER_DOWN"); },
    () => { const e = new Error("socket hang up"); e.code = "ECONNRESET"; throw e; },
    () => ({ ok: true, drain: { kind: "request" } }),
  ];
  const r1 = await admitRunnerDrain({
    attempt: () => seq.shift()(),
    rediscover: () => { rediscovers += 1; },
    sleep: (ms) => { t += ms; },
    now: () => t,
    timeoutMs: 2000,
    intervalMs: 100,
  });
  assert.equal(r1.status, "accepted");
  assert.equal(r1.attempts, 4);
  assert.equal(r1.gateClosed, true);
  assert.equal(rediscovers, 3);

  // Timeout after 409 -> 503 -> transport error => deferred (never accepted, never dropped).
  t = 0;
  const seq2 = [
    () => ({ status: 409, body: { error: "restart gate is closed" } }),
    () => ({ status: 503, body: { error: "runner down" } }),
    () => { const e = new Error("connect ECONNREFUSED"); e.code = "ECONNREFUSED"; throw e; },
  ];
  let idx = 0;
  const r2 = await admitRunnerDrain({
    attempt: () => seq2[Math.min(idx++, seq2.length - 1)](),
    rediscover: () => {},
    sleep: (ms) => { t += ms; },
    now: () => t,
    timeoutMs: 300,
    intervalMs: 100,
  });
  assert.equal(r2.status, "deferred");
  assert.equal(r2.reason, "restart-gate");
  assert.equal(r2.gateClosed, true);

  // Legacy 404 (old runner without /drain) => unsupported immediately, no retry.
  const r3 = await admitRunnerDrain({
    attempt: () => ({ status: 404, body: { error: "not found" } }),
    sleep: () => assert.fail("must not retry 404"),
  });
  assert.equal(r3.status, "unsupported");
  assert.equal(r3.httpStatus, 404);
});

test("S1 (RC3): restart-request never persists firing or drops drain on 409 -> 503 -> transport -> fold -> 200, and refreshes (draining)", async () => {
  const home = tmp("vs-s1-rr-rc3-");
  const T0 = Date.parse("2026-12-26T10:00:00.000Z");
  const MIN = 60_000;
  let now = T0;
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }] }];
  const agents = [
    { id: "rn-hub", title: "Hub", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" }, createdAt: "2026-12-26T00:00:00Z" },
  ];
  const req = rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-hub", team: "vibesquad", lane: "vibesquad", urgent: true, deadlineMin: 5, now: T0 });

  let mode = "409";
  let fires = 0;
  let rediscovers = 0;
  const seenReasons = [];
  const loop = rr.createRestartRequestLoop({
    home,
    env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: path.join(home, "test-locks") },
    teams: () => teams,
    now: () => now,
    sleep: async () => {},
    drainAdmitTimeoutMs: 0, // force cross-tick deferral to exercise persistent drainGatePending
    log: () => {},
    listAgents: async () => agents,
    heldList: async () => ({ ids: [], work: {} }),
    runVs: async () => ({ ok: true }),
    fire: async () => { fires += 1; return { ok: true }; },
    drain: {
      set: async (r) => {
        seenReasons.push(rr.requestDrainBody(r).reason);
        if (mode === "409") throw new RunnerHttpError(409, "restart gate is closed");
        if (mode === "503") throw new RunnerDownError("RUNNER_DOWN");
        if (mode === "transport") { const e = new Error("ECONNRESET"); e.code = "ECONNRESET"; throw e; }
        return { ok: true };
      },
      clear: async () => {},
      rediscover: async () => { rediscovers += 1; },
    },
  });

  // Tick 1: 0 other leads -> would become ready & fire, but 409 defers BEFORE persisting `firing` (p1b r7 M1, minimal r3 M1).
  const t1 = await loop.tick();
  assert.equal(t1.deferred, "restart-gate");
  assert.equal(rr.readRestartRequest(home).state, "ready", "must stay ready on disk, never persist firing before 409 check");
  assert.equal(fires, 0);

  // Tick 2: 503 (RUNNER_DOWN while RR1 swaps runner) -> stays deferred, never drops pending drain (minimal r1 M1).
  mode = "503";
  const t2 = await loop.tick();
  assert.equal(t2.deferred, "restart-gate");
  assert.equal(rr.readRestartRequest(home).state, "ready");
  assert.equal(fires, 0);

  // Tick 3: transport error (ECONNRESET) -> stays deferred (p1b r8 M1).
  mode = "transport";
  const t3 = await loop.tick();
  assert.equal(t3.deferred, "restart-gate");
  assert.equal(rr.readRestartRequest(home).state, "ready");
  assert.equal(fires, 0);

  // Concurrent fold while 409-deferred -> must NOT discard deferral or launch (minimal r2 M1).
  rr.createRestartRequest(home, { tip: "def5678", requestedBy: "rn-hub", team: "vibesquad", lane: "vibesquad", urgent: true, now: now + 1000 });
  const t4 = await loop.tick();
  assert.equal(t4.deferred, "restart-gate");
  assert.equal(rr.readRestartRequest(home).state, "ready");
  assert.equal(fires, 0);

  // New runner is up -> 200 accepted -> now commits firing and launches once!
  mode = "200";
  now += MIN;
  const t5 = await loop.tick();
  assert.equal(t5.state, "firing");
  assert.equal(fires, 1);
  assert.equal(rr.readRestartRequest(home).id, req.id);
  assert.ok(seenReasons.every((r) => !/\(requested\)$/.test(r)), `never wrote (requested): ${seenReasons.join(", ")}`);
});

test("S1 (upgrade): restart-request with old runner returning 404 on /drain/request still fires normally", async () => {
  const home = tmp("vs-s1-rr-404-");
  const T0 = Date.parse("2026-12-26T10:00:00.000Z");
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }] }];
  const agents = [{ id: "rn-hub", title: "Hub", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" }, createdAt: "2026-12-26T00:00:00Z" }];
  rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-hub", team: "vibesquad", lane: "vibesquad", urgent: true, now: T0 });
  let fires = 0;
  const loop = rr.createRestartRequestLoop({
    home,
    env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: path.join(home, "test-locks") },
    teams: () => teams,
    now: () => T0,
    log: () => {},
    listAgents: async () => agents,
    heldList: async () => ({ ids: [], work: {} }),
    runVs: async () => ({ ok: true }),
    fire: async () => { fires += 1; return { ok: true }; },
    drain: {
      set: async () => { throw new RunnerHttpError(404, "not found"); },
      clear: async () => {},
    },
  });
  const res = await loop.tick();
  assert.equal(res.state, "firing");
  assert.equal(fires, 1);
});

test("S1 (RC3): restart-runtime handles 409 -> 503/transport rediscovery (defers on timeout, succeeds after swap)", async () => {
  // Spin up two fake runner HTTP servers: old runner returns 409 then 503, new runner accepts 200.
  const makeFakeRunner = (handler) => new Promise((resolve) => {
    const srv = http.createServer((req, res) => handler(req, res));
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });

  // Case A: 409 -> 503 until timeout -> restart-runtime defers cleanly and stops NOTHING.
  {
    const dir = tmp("vs-s1-rt-defer-");
    const home = path.join(dir, "runner");
    const outDir = path.join(dir, "out");
    const configDir = path.join(dir, "cfg");
    mkdirSync(home, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    let drainCalls = 0;
    let shutdownCalls = 0;
    const oldR = await makeFakeRunner((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, running: 0, held: 0, heldAgents: [], pid: 1111, hash: "old-h" }));
      if (req.url === "/drain" && req.method === "POST") {
        drainCalls += 1;
        res.statusCode = drainCalls === 1 ? 409 : 503;
        return res.end(JSON.stringify({ ok: false, error: drainCalls === 1 ? "restart gate is closed" : "runner down" }));
      }
      if (req.url === "/shutdown") { shutdownCalls += 1; res.statusCode = 202; return res.end(JSON.stringify({ ok: true })); }
      res.statusCode = 404;
      res.end("{}");
    });
    writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: oldR.port, pid: 1111, startedAt: Date.now() }));
    writeFileSync(path.join(home, "token"), "tok-old");
    try {
      let now = 1_000_000;
      const r = await restartRuntime(
        { home, outDir, configDir, port: 49999, wait: true, drainAdmitTimeoutMs: 300, drainAdmitIntervalMs: 100 },
        {
          coord: () => import("../server/restart-coord.mjs"),
          lock: () => import("../runner/lock.mjs"),
          runVs: () => ({ ok: true }),
          exists: existsSync,
          sleep: async (ms) => { now += ms; },
          now: () => now,
          pidAlive: (pid) => pid === 1111,
          procInfo: (pid) => (pid === 1111 ? { cmd: "node runner/server.mjs", ppid: 1 } : null),
          listenerPid: () => null,
          termGracefully: () => true,
          killHard: () => true,
          spawnDetached: () => 9999,
          httpCall: async (url, opts = {}) => {
            const resp = await fetch(url, {
              method: opts.method ?? "GET",
              headers: { ...(opts.headers ?? {}), ...(opts.body ? { "content-type": "application/json" } : {}) },
              body: opts.body ? JSON.stringify(opts.body) : undefined,
            });
            let body = null;
            try { body = await resp.json(); } catch {}
            return { status: resp.status, body };
          },
          serverStopMode: "graceful",
          platform: "linux",
          systemd: null,
        },
        { ...process.env, VIBESQUAD_HOME: dir, VIBESQUAD_TEST_LOCK_DIR: path.join(dir, "test-locks") },
      );
      assert.equal(r.ok, false, "must abort/defer when restart gate stays closed");
      assert.equal(r.deferred?.reason, "restart-gate");
      assert.equal(r.deferred?.gateClosed, true);
      assert.equal(shutdownCalls, 0, "must NEVER proceed to /shutdown after 409 -> 503");
      assert.ok(drainCalls >= 2, "retried through 409 and 503");
    } finally {
      oldR.srv.closeAllConnections?.();
      await new Promise((res) => oldR.srv.close(res));
    }
  }

  // Case B: 409 on old runner -> transport error -> rediscover new runner -> 200 accepted on new runner.
  {
    const dir = tmp("vs-s1-rt-swap-");
    const home = path.join(dir, "runner");
    const outDir = path.join(dir, "out");
    const configDir = path.join(dir, "cfg");
    mkdirSync(home, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    let oldDrains = 0;
    let newDrains = 0;
    let newShutdown = false;
    const oldR = await makeFakeRunner((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, running: 0, held: 0, heldAgents: [], pid: 1111, hash: "old-h" }));
      if (req.url === "/drain" && req.method === "POST") {
        oldDrains += 1;
        res.statusCode = 409;
        return res.end(JSON.stringify({ ok: false, error: "restart gate is closed" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
    const newR = await makeFakeRunner((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer tok-new") { res.statusCode = 401; return res.end("{}"); }
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, running: 0, held: 0, heldAgents: [], pid: 2222, hash: "new-h" }));
      if (req.url === "/drain" && req.method === "POST") {
        newDrains += 1;
        return res.end(JSON.stringify({ ok: true, drain: { since: 1, until: Date.now() + 60_000, kind: "restart" } }));
      }
      if (req.url === "/drain" && req.method === "DELETE") return res.end(JSON.stringify({ ok: true, cleared: true, drain: null }));
      if (req.url === "/agents?full=1") return res.end(JSON.stringify({ ids: [], agents: [] }));
      if (req.url === "/shutdown") { newShutdown = true; res.statusCode = 202; return res.end(JSON.stringify({ ok: true })); }
      res.statusCode = 404;
      res.end("{}");
    });
    writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: oldR.port, pid: 1111, startedAt: Date.now() }));
    writeFileSync(path.join(home, "token"), "tok-old");
    let swapped = false;
    let alivePids = new Set([1111]);
    try {
      let now = 1_000_000;
      let sleeps = 0;
      const r = await restartRuntime(
        { home, outDir, configDir, port: 49998, wait: true, waitTimeoutSec: 30, stopTimeoutSec: 5, drainAdmitTimeoutMs: 2000, drainAdmitIntervalMs: 100 },
        {
          coord: () => import("../server/restart-coord.mjs"),
          lock: () => import("../runner/lock.mjs"),
          runVs: () => ({ ok: true }),
          exists: existsSync,
          sleep: async (ms) => {
            now += ms;
            sleeps += 1;
            if (sleeps === 1) {
              // Simulate RR1 killing old runner before new runner publishes (transport error window).
              alivePids.delete(1111);
              rmSync(path.join(home, "runner.json"), { force: true });
            } else if (sleeps === 2 && !swapped) {
              // New runner publishes discovery.
              swapped = true;
              alivePids.add(2222);
              writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: newR.port, pid: 2222, startedAt: now }));
              writeFileSync(path.join(home, "token"), "tok-new");
            }
          },
          now: () => now,
          pidAlive: (pid) => alivePids.has(pid),
          procInfo: (pid) => (alivePids.has(pid) ? { cmd: "node runner/server.mjs", ppid: 1 } : null),
          listenerPid: () => null,
          termGracefully: () => true,
          killHard: () => true,
          spawnDetached: () => 9999,
          httpCall: async (url, opts = {}) => {
            const resp = await fetch(url, {
              method: opts.method ?? "GET",
              headers: { ...(opts.headers ?? {}), ...(opts.body ? { "content-type": "application/json" } : {}) },
              body: opts.body ? JSON.stringify(opts.body) : undefined,
            });
            let body = null;
            try { body = await resp.json(); } catch {}
            return { status: resp.status, body };
          },
          serverStopMode: "graceful",
          platform: "linux",
          systemd: null,
        },
        { ...process.env, VIBESQUAD_HOME: dir, VIBESQUAD_TEST_LOCK_DIR: path.join(dir, "test-locks") },
      );
      assert.equal(oldDrains, 1, "old runner returned 409 once");
      assert.equal(newDrains, 1, "rediscovered new runner accepted POST /drain");
      assert.equal(r.deferred ?? null, null, "not deferred once new runner accepted");
      const drainStep = r.steps.find((s) => s.step === "drain set");
      assert.ok(drainStep, "drain set step recorded");
      assert.equal(drainStep.pid, 2222, "drain set on the newly discovered runner");
      assert.equal(r.oldHash, "new-h", "oldHash updated to rediscovered runner");
      assert.equal(newShutdown, true, "proceeded to graceful /shutdown on the rediscovered runner");
    } finally {
      oldR.srv.closeAllConnections?.();
      newR.srv.closeAllConnections?.();
      await Promise.all([new Promise((res) => oldR.srv.close(res)), new Promise((res) => newR.srv.close(res))]);
    }
  }
});

// ---- 4. Solid377 review fixes (H1, M1, L1, L2, L5) ----

test("S1 H1: admitRunnerDrain bounds 409 gate TTL (<=120s), rejects 500/403 immediately, and returns gate-expired on downtime", async () => {
  // Oversized `until` is clamped to RESTART_GATE_MAX_TTL_MS (120s) and repeated 409s expire past 120s.
  let t = 1_000_000;
  const rCap = await admitRunnerDrain({
    attempt: () => ({ status: 409, body: { error: "restart gate is closed", until: t + 999_999_999 } }),
    sleep: (ms) => { t += ms; },
    now: () => t,
    timeoutMs: 180_000,
    intervalMs: 10_000,
  });
  assert.equal(rCap.status, "gate-expired");
  assert.equal(rCap.gateMaxUntil, 1_000_000 + RESTART_GATE_MAX_TTL_MS);
  assert.equal(rCap.gateUntil, 1_000_000 + RESTART_GATE_MAX_TTL_MS);
  assert.equal(t, 1_000_000 + RESTART_GATE_MAX_TTL_MS, "must not wait beyond 120s max gate TTL");

  // 409 followed by 500 or 403 returns `failed` immediately (not stuck as rediscovery).
  for (const code of [500, 403]) {
    t = 0;
    let n = 0;
    const r = await admitRunnerDrain({
      attempt: () => (++n === 1 ? { status: 409, body: { error: "gate closed", until: 30_000 } } : { status: code, body: { error: `HTTP ${code}` } }),
      sleep: (ms) => { t += ms; },
      now: () => t,
      timeoutMs: 15_000,
      intervalMs: 100,
    });
    assert.equal(r.status, "failed", `status ${code} after 409 must not stay in rediscovery`);
    assert.equal(r.httpStatus, code);
    assert.equal(r.attempts, 2);
  }

  // 409 followed by >15s of 503 returns `gate-expired` (not `deferred`).
  t = 0;
  let calls = 0;
  const rExp = await admitRunnerDrain({
    attempt: () => (++calls === 1 ? { status: 409, body: { error: "gate closed", until: 60_000 } } : { status: 503, body: { error: "runner down" } }),
    sleep: (ms) => { t += ms; },
    now: () => t,
    timeoutMs: 15_000,
    intervalMs: 1000,
  });
  assert.equal(rExp.status, "gate-expired");
  assert.equal(rExp.reason, "restart-gate-expired");
  assert.equal(rExp.lastStatus, 503);
  assert.equal(t, 15_000);

  // handleDrainAdmission dispatches all outcomes cleanly and falls back to onFailed when specific handlers omitted.
  const seen = [];
  handleDrainAdmission({ status: "accepted" }, { onAccepted: () => seen.push("a") });
  handleDrainAdmission({ status: "deferred" }, { onDeferred: () => seen.push("d") });
  handleDrainAdmission({ status: "gate-expired" }, { onGateExpired: () => seen.push("g"), onFailed: () => seen.push("f") });
  handleDrainAdmission({ status: "gate-expired" }, { onFailed: () => seen.push("gf") });
  handleDrainAdmission({ status: "unsupported" }, { onUnsupported: () => seen.push("u") });
  handleDrainAdmission({ status: "failed" }, { onFailed: () => seen.push("f") });
  assert.deepEqual(seen, ["a", "d", "g", "gf", "u", "f"]);
});

test("S1 H1: restart-request after 409 + repeated 503/500/403 past deadline still fires instead of sticking at ready", async () => {
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }] }];
  const agents = [
    { id: "rn-hub", title: "Hub", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" }, createdAt: "2026-12-26T00:00:00Z" },
  ];

  // Subcase A: 409 (until +20s) followed by repeated 503 past deadline (2 min) -> expires and fires.
  {
    const home = tmp("vs-s1-h1-503-");
    const T0 = Date.parse("2026-12-26T10:00:00.000Z");
    let now = T0;
    let calls = 0;
    let fires = 0;
    rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-hub", team: "vibesquad", lane: "vibesquad", urgent: true, deadlineMin: 1, now: T0 });
    const loop = rr.createRestartRequestLoop({
      home,
      env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: path.join(home, "test-locks") },
      teams: () => teams,
      now: () => now,
      sleep: async () => {},
      drainAdmitTimeoutMs: 0,
      log: () => {},
      listAgents: async () => agents,
      heldList: async () => ({ ids: [], work: {} }),
      runVs: async () => ({ ok: true }),
      fire: async () => { fires += 1; return { ok: true }; },
      drain: {
        set: async () => {
          calls += 1;
          if (calls === 1) throw Object.assign(new RunnerHttpError(409, "restart gate is closed"), { until: T0 + 20_000 });
          throw new RunnerDownError("RUNNER_DOWN");
        },
        clear: async () => {},
      },
    });
    const t1 = await loop.tick();
    assert.equal(t1.deferred, "restart-gate");
    assert.equal(fires, 0);

    now = T0 + 10_000;
    const t2 = await loop.tick();
    assert.equal(t2.deferred, "restart-gate");
    assert.equal(fires, 0);

    // Past the 409's `until` (and later past the request's 1-min deadline): must expire and fire, never stick at ready.
    now = T0 + 90_000;
    const t3 = await loop.tick();
    assert.equal(t3.state, "firing");
    assert.equal(fires, 1, "must fire once 409 gate TTL expires during repeated 503s");
  }

  // Subcase B: 409 followed by repeated 500 or 403 -> falls back immediately and fires.
  for (const errStatus of [500, 403]) {
    const home = tmp(`vs-s1-h1-${errStatus}-`);
    const T0 = Date.parse("2026-12-26T10:00:00.000Z");
    let now = T0;
    let calls = 0;
    let fires = 0;
    rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-hub", team: "vibesquad", lane: "vibesquad", urgent: true, deadlineMin: 1, now: T0 });
    const loop = rr.createRestartRequestLoop({
      home,
      env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: path.join(home, "test-locks") },
      teams: () => teams,
      now: () => now,
      sleep: async () => {},
      drainAdmitTimeoutMs: 0,
      log: () => {},
      listAgents: async () => agents,
      heldList: async () => ({ ids: [], work: {} }),
      runVs: async () => ({ ok: true }),
      fire: async () => { fires += 1; return { ok: true }; },
      drain: {
        set: async () => {
          calls += 1;
          if (calls === 1) throw Object.assign(new RunnerHttpError(409, "restart gate is closed"), { until: T0 + 60_000 });
          throw new RunnerHttpError(errStatus, `HTTP ${errStatus}`);
        },
        clear: async () => {},
      },
    });
    const t1 = await loop.tick();
    assert.equal(t1.deferred, "restart-gate");
    assert.equal(fires, 0);

    now = T0 + 65_000;
    const t2 = await loop.tick();
    assert.equal(t2.state, "firing", `must advance/fire on ${errStatus} after 409`);
    assert.equal(fires, 1);
  }
});

test("S1 M1: vs restart after 409 + >15s runner downtime falls back to base repair instead of aborting, and abort wording is distinct", async () => {
  // Distinct wording in deferredAbortReason (no misleading "on background work").
  const msg = rr.deferredAbortReason({
    deferred: { reason: "restart-gate", gateClosed: true, lastStatus: 409, error: "restart gate is closed" },
    errors: ["deferred: runner restart gate closed (restart gate is closed); nothing was stopped"],
  });
  assert.match(msg, /runner restart gate is closed/);
  assert.doesNotMatch(msg, /background work/i);
  assert.doesNotMatch(msg, /deferred:\s*deferred:/i);

  // 409 followed by >15s of 503 with default 15s drainAdmitTimeoutMs -> falls back (does NOT abort), proceeds to /shutdown.
  const dir = tmp("vs-s1-m1-repair-");
  const home = path.join(dir, "runner");
  const outDir = path.join(dir, "out");
  const configDir = path.join(dir, "cfg");
  mkdirSync(home, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  let drainCalls = 0;
  let shutdownCalls = 0;
  const fakeRunner = await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, running: 0, held: 0, heldAgents: [], pid: 3333, hash: "old-h" }));
      if (req.url === "/drain" && req.method === "POST") {
        drainCalls += 1;
        res.statusCode = drainCalls === 1 ? 409 : 503;
        return res.end(JSON.stringify({ ok: false, error: drainCalls === 1 ? "restart gate is closed" : "runner down", ...(drainCalls === 1 ? { until: 1_000_000 + 60_000 } : {}) }));
      }
      if (req.url === "/agents?full=1") return res.end(JSON.stringify({ ids: [], agents: [] }));
      if (req.url === "/shutdown") { shutdownCalls += 1; res.statusCode = 202; return res.end(JSON.stringify({ ok: true })); }
      res.statusCode = 404;
      res.end("{}");
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: fakeRunner.port, pid: 3333, startedAt: 1_000_000 }));
  writeFileSync(path.join(home, "token"), "tok-m1");
  try {
    let now = 1_000_000;
    const r = await restartRuntime(
      { home, outDir, configDir, port: 49997, wait: true, waitTimeoutSec: 5, stopTimeoutSec: 2, drainAdmitIntervalMs: 3000 },
      {
        coord: () => import("../server/restart-coord.mjs"),
        lock: () => import("../runner/lock.mjs"),
        runVs: () => ({ ok: true }),
        exists: existsSync,
        sleep: async (ms) => { now += ms; },
        now: () => now,
        pidAlive: (pid) => pid === 3333,
        procInfo: (pid) => (pid === 3333 ? { cmd: "node runner/server.mjs", ppid: 1 } : null),
        listenerPid: () => null,
        termGracefully: () => true,
        killHard: () => true,
        spawnDetached: () => 9999,
        httpCall: async (url, opts = {}) => {
          const resp = await fetch(url, {
            method: opts.method ?? "GET",
            headers: { ...(opts.headers ?? {}), ...(opts.body ? { "content-type": "application/json" } : {}) },
            body: opts.body ? JSON.stringify(opts.body) : undefined,
          });
          let body = null;
          try { body = await resp.json(); } catch {}
          return { status: resp.status, body };
        },
        serverStopMode: "graceful",
        platform: "linux",
        systemd: null,
      },
      { ...process.env, VIBESQUAD_HOME: dir, VIBESQUAD_TEST_LOCK_DIR: path.join(dir, "test-locks") },
    );
    assert.equal(r.deferred ?? null, null, "must NOT abort with deferred after >15s of 503 following 409");
    const drainNotSet = r.steps.find((s) => s.step === "drain not set");
    assert.ok(drainNotSet, "records fallback drain not set step");
    assert.match(String(drainNotSet.error ?? ""), /rediscovery expired/);
    assert.ok(drainCalls >= 2, "retried through 409 and 503 before falling back");
    assert.equal(shutdownCalls, 1, "carried on to stop/relaunch runner instead of aborting");
  } finally {
    fakeRunner.srv.closeAllConnections?.();
    await new Promise((res) => fakeRunner.srv.close(res));
  }
});

test("S1 L2 + L5: deferred tick at ready preserves emitted log actions and shares one drain-admit budget per tick", async () => {
  const home = tmp("vs-s1-l2-l5-");
  const T0 = Date.parse("2026-12-26T10:00:00.000Z");
  let now = T0;
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }] }];
  const agents = [
    { id: "rn-hub", title: "Hub", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" }, createdAt: "2026-12-26T00:00:00Z" },
    { id: "rn-a", title: "Lead A", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "alpha", role: "lead" }, createdAt: "2026-12-26T00:00:00Z" },
  ];
  rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-hub", team: "vibesquad", lane: "vibesquad", urgent: true, now: T0 });
  const logged = [];
  let drainCalls = 0;
  let fires = 0;
  const loop = rr.createRestartRequestLoop({
    home,
    env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: path.join(home, "test-locks") },
    teams: () => teams,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    drainAdmitTimeoutMs: 500,
    drainAdmitIntervalMs: 100,
    log: () => {},
    listAgents: async () => agents,
    heldList: async () => ({ ids: [], work: {} }),
    runVs: async (args) => { if (args[0] === "log") logged.push(args.join(" ")); return { ok: true }; },
    fire: async () => { fires += 1; return { ok: true }; },
    drain: {
      set: async () => {
        drainCalls += 1;
        throw Object.assign(new RunnerHttpError(409, "restart gate is closed"), { until: T0 + 30_000 });
      },
      clear: async () => {},
    },
  });
  const t1 = await loop.tick();
  assert.equal(t1.deferred, "restart-gate");
  assert.equal(t1.state, "ready");
  assert.equal(fires, 0);
  assert.ok(t1.actions.some((a) => a.kind === "log"), "L2: log actions from first step are preserved on deferred ready tick");
  assert.ok(logged.length >= 1, "L2: log actions were actually dispatched via runVs");

  // L5: second tick while drainGatePending is active stalls at most 1x drainAdmitTimeoutMs (500ms) and calls drain via single pre-admit window.
  const before = now;
  const t2 = await loop.tick();
  assert.equal(t2.deferred, "restart-gate");
  assert.equal(t2.state, "ready");
  assert.ok(now - before <= 500, `L5: tick stalled ${now - before}ms (> 500ms budget)`);
  assert.ok(drainCalls > 0);
});

test("S1 M1 (Solid382 / Solid394): real-clock attempt latency aligns rediscovery window with deadline and returns gate-expired (not deferred)", async () => {
  // (a) Simulated real clock: attempt 1 (409) takes +5 ms, later ECONNREFUSED attempts take +0 ms
  //     (so a regression to two-clock gateStartedAt = tNow would hit left <= 0 before rediscoveryWindowMs and return deferred).
  let t = 1_000;
  let calls = 0;
  const rExp = await admitRunnerDrain({
    attempt: () => {
      calls += 1;
      if (calls === 1) {
        t += 5;
        return { status: 409, body: { error: "restart gate is closed", until: t + 60_000 } };
      }
      const e = new Error("connect ECONNREFUSED");
      e.code = "ECONNREFUSED";
      throw e;
    },
    sleep: (ms) => { t += ms; },
    now: () => t,
    timeoutMs: 150,
    rediscoveryWindowMs: 150,
    intervalMs: 25,
  });
  assert.equal(rExp.status, "gate-expired", "must expire rediscovery instead of returning deferred when attempt latency consumes >=1 ms");
  assert.equal(rExp.reason, "restart-gate-expired");
  assert.equal(rExp.lastStatus, 0);
  assert.ok(calls >= 2);

  // (b) Same latency pattern, but 409 persists on every attempt with gate TTL still open -> stays deferred.
  t = 1_000;
  const rActive = await admitRunnerDrain({
    attempt: () => {
      t += 5;
      return { status: 409, body: { error: "restart gate is closed", until: t + 60_000 } };
    },
    sleep: (ms) => { t += ms; },
    now: () => t,
    timeoutMs: 150,
    rediscoveryWindowMs: 150,
    intervalMs: 25,
  });
  assert.equal(rActive.status, "deferred", "active 409 within gate TTL must still defer");
  assert.equal(rActive.reason, "restart-gate");
  assert.equal(rActive.lastStatus, 409);

  // (c) Real wall-clock window (150 ms): attempt 1 (409) is slower (~20 ms) than later ECONNREFUSED attempts (0 ms) -> gate-expired.
  let wallCalls = 0;
  const rWall = await admitRunnerDrain({
    attempt: async () => {
      wallCalls += 1;
      if (wallCalls === 1) {
        await new Promise((r) => setTimeout(r, 20));
        return { status: 409, body: { error: "restart gate is closed", until: Date.now() + 60_000 } };
      }
      const e = new Error("connect ECONNREFUSED");
      e.code = "ECONNREFUSED";
      throw e;
    },
    timeoutMs: 150,
    rediscoveryWindowMs: 150,
    intervalMs: 20,
  });
  assert.equal(rWall.status, "gate-expired", "real-clock 409 -> ECONNREFUSED must return gate-expired");
  assert.equal(rWall.reason, "restart-gate-expired");
  assert.ok(wallCalls >= 2);

  // (d) vs restart (default 15 s timeoutMs & rediscoveryWindowMs) with 5 ms per attempt:
  //     409 on call 1 then ECONNREFUSED -> falls back to base repair (/shutdown), never aborts with deferred.
  const dir = tmp("vs-s1-m1-clock-");
  const home = path.join(dir, "runner");
  const outDir = path.join(dir, "out");
  const configDir = path.join(dir, "cfg");
  mkdirSync(home, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  let rtDrainCalls = 0;
  let shutdownCalls = 0;
  const fakeRunner = await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, running: 0, held: 0, heldAgents: [], pid: 4444, hash: "old-h" }));
      if (req.url === "/agents?full=1") return res.end(JSON.stringify({ ids: [], agents: [] }));
      if (req.url === "/shutdown") { shutdownCalls += 1; res.statusCode = 202; return res.end(JSON.stringify({ ok: true })); }
      res.statusCode = 404;
      res.end("{}");
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: fakeRunner.port, pid: 4444, startedAt: 1_000_000 }));
  writeFileSync(path.join(home, "token"), "tok-m1-clock");
  try {
    let now = 1_000_000;
    const r = await restartRuntime(
      { home, outDir, configDir, port: 49996, wait: true, waitTimeoutSec: 5, stopTimeoutSec: 2, drainAdmitIntervalMs: 3000 },
      {
        coord: () => import("../server/restart-coord.mjs"),
        lock: () => import("../runner/lock.mjs"),
        runVs: () => ({ ok: true }),
        exists: existsSync,
        sleep: async (ms) => { now += ms; },
        now: () => now,
        pidAlive: (pid) => pid === 4444,
        procInfo: (pid) => (pid === 4444 ? { cmd: "node runner/server.mjs", ppid: 1 } : null),
        listenerPid: () => null,
        termGracefully: () => true,
        killHard: () => true,
        spawnDetached: () => 9999,
        httpCall: async (url, opts = {}) => {
          if (String(url).endsWith("/drain") && (opts.method ?? "GET") === "POST") {
            rtDrainCalls += 1;
            if (rtDrainCalls === 1) {
              now += 5; // attempt 1 slower (+5 ms) than later ECONNREFUSED attempts (+0 ms)
              return { status: 409, body: { ok: false, error: "restart gate is closed", until: now + 60_000 } };
            }
            const e = new Error("connect ECONNREFUSED");
            e.code = "ECONNREFUSED";
            throw e;
          }
          const resp = await fetch(url, {
            method: opts.method ?? "GET",
            headers: { ...(opts.headers ?? {}), ...(opts.body ? { "content-type": "application/json" } : {}) },
            body: opts.body ? JSON.stringify(opts.body) : undefined,
          });
          let body = null;
          try { body = await resp.json(); } catch {}
          return { status: resp.status, body };
        },
        serverStopMode: "graceful",
        platform: "linux",
        systemd: null,
      },
      { ...process.env, VIBESQUAD_HOME: dir, VIBESQUAD_TEST_LOCK_DIR: path.join(dir, "test-locks") },
    );
    assert.equal(r.deferred ?? null, null, "vs restart must repair instead of aborting with deferred after 409 + ECONNREFUSED timeout");
    const drainNotSet = r.steps.find((s) => s.step === "drain not set");
    assert.ok(drainNotSet, "records fallback drain not set step");
    assert.match(String(drainNotSet.error ?? ""), /rediscovery expired/);
    assert.ok(rtDrainCalls >= 2);
    assert.equal(shutdownCalls, 1, "proceeded to /shutdown instead of aborting");
  } finally {
    fakeRunner.srv.closeAllConnections?.();
    await new Promise((res) => fakeRunner.srv.close(res));
  }
});
