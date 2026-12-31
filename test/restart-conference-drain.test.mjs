// idea-3830: restart drain awareness for running conference rounds across
// server/restart-coord.mjs, server/restart-request.mjs, scripts/restart-runtime.mjs, and server/conference-room.mjs.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONFERENCE_ROOMS_FILE,
  CONFERENCE_SEAT_TIMEOUT_MS,
  CONFERENCE_FINALIZER_TIMEOUT_MS,
  CONFERENCE_SEAT_GRACE_MS,
  liveConferenceRounds,
  conferenceDescription,
} from "../server/restart-coord.mjs";
import {
  createRestartRequest,
  createRestartRequestLoop,
  deferredAbortReason,
  formatRequestStatus,
  progressLine,
  readRestartRequest,
  stepRequest,
} from "../server/restart-request.mjs";
import {
  restartRuntime,
  CONTROL_FILE,
} from "../scripts/restart-runtime.mjs";
import {
  createConferenceRoom,
  SEAT_TIMEOUT_MS,
  FINALIZER_TIMEOUT_MS,
} from "../server/conference-room.mjs";
import { readScriptProgress } from "../server/restart-request.mjs";
import { guestSeats } from "../server/council-ask.mjs";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
function mkHome(prefix = "vs-conf-drain-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function writeRooms(home, rooms) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, CONFERENCE_ROOMS_FILE), JSON.stringify({ rooms }, null, 2));
}

function makeRoom({
  id = "room-1",
  squad = "vibesquad",
  title = "Architecture Sync",
  lineup = [
    { provider: "claude", model: "opus", label: "Opus" },
    { provider: "gemini", model: "pro", label: "Pro" },
    { provider: "codex", model: "gpt-5", label: "Codex" },
  ],
  finalizer = 2,
  roundId = "round-1",
  status = "running",
  seatStartedAt = new Date().toISOString(),
  replies = [],
  serverPid = undefined,
} = {}) {
  const round = {
    roundId,
    ts: seatStartedAt,
    seatStartedAt,
    owner: "pitch",
    status,
    replies,
    ...(serverPid !== undefined ? { serverPid } : {}),
  };
  return { id, squad, title, archived: false, lineup, finalizer, rounds: [round], updatedAt: seatStartedAt };
}

// ---- 1. liveConferenceRounds & conferenceDescription ---------------------------------------------------------------

test("liveConferenceRounds detects active normal and finalizer seats, ignores non-running rounds", () => {
  assert.equal(SEAT_TIMEOUT_MS, CONFERENCE_SEAT_TIMEOUT_MS);
  assert.equal(FINALIZER_TIMEOUT_MS, CONFERENCE_FINALIZER_TIMEOUT_MS);
  const home = mkHome();
  const now = Date.parse("2026-12-26T14:00:00.000Z");
  const fiveMinAgo = new Date(now - 5 * 60_000).toISOString();
  const fifteenMinAgo = new Date(now - 15 * 60_000).toISOString();

  writeRooms(home, [
    // Normal seat (seat 1/3) started 5 min ago -> live (limit 10m + 2m grace)
    makeRoom({ id: "r-normal", title: "Normal Seat", seatStartedAt: fiveMinAgo, replies: [], serverPid: 4242 }),
    // Finalizer seat (seat 3/3) started 15 min ago -> live (limit 20m + 2m grace)
    makeRoom({
      id: "r-fin",
      title: "Finalizer Seat",
      roundId: "round-fin",
      seatStartedAt: fifteenMinAgo,
      replies: [{ seatIndex: 0, status: "ok" }, { seatIndex: 1, status: "ok" }],
    }),
    // Completed, stopped, interrupted -> ignored
    makeRoom({ id: "r-done", roundId: "round-done", status: "done", seatStartedAt: fiveMinAgo }),
    makeRoom({ id: "r-stop", roundId: "round-stop", status: "stopped", seatStartedAt: fiveMinAgo }),
    makeRoom({ id: "r-int", roundId: "round-int", status: "interrupted", seatStartedAt: fiveMinAgo }),
  ]);

  const live = liveConferenceRounds(home, { now, alive: (pid) => pid === 4242 });
  assert.equal(live.length, 2);
  assert.equal(live[0].roomId, "r-normal");
  assert.equal(live[0].isFinalizer, false);
  assert.equal(live[0].seatLimitMs, CONFERENCE_SEAT_TIMEOUT_MS);
  assert.equal(live[0].seatIndex, 0);
  assert.equal(live[0].seatCount, 3);
  assert.equal(live[1].roomId, "r-fin");
  assert.equal(live[1].isFinalizer, true);
  assert.equal(live[1].seatLimitMs, CONFERENCE_FINALIZER_TIMEOUT_MS);
  assert.equal(live[1].seatIndex, 2);

  assert.match(conferenceDescription([live[0]]), /1 running conference round \(Normal Seat, seat 1\/3, room r-normal\)/);
  assert.match(conferenceDescription(live), /2 running conference rounds \(Normal Seat.*Finalizer Seat/);
});

test("liveConferenceRounds filters stale/zombie rounds by dead serverPid or seat timeout + grace", () => {
  const home = mkHome();
  const now = Date.parse("2026-12-26T14:00:00.000Z");
  const fiveMinAgo = new Date(now - 5 * 60_000).toISOString();
  const pastNormal = new Date(now - (CONFERENCE_SEAT_TIMEOUT_MS + CONFERENCE_SEAT_GRACE_MS + 1000)).toISOString();
  const pastFinalizer = new Date(now - (CONFERENCE_FINALIZER_TIMEOUT_MS + CONFERENCE_SEAT_GRACE_MS + 1000)).toISOString();

  writeRooms(home, [
    // Dead serverPid -> orphaned zombie, must be ignored even if recent
    makeRoom({ id: "r-dead-pid", roundId: "round-dead", seatStartedAt: fiveMinAgo, serverPid: 99999 }),
    // Normal seat past 10m + 2m grace -> stale
    makeRoom({ id: "r-stale-normal", roundId: "round-sn", seatStartedAt: pastNormal, replies: [] }),
    // Finalizer seat past 20m + 2m grace -> stale
    makeRoom({
      id: "r-stale-fin",
      roundId: "round-sf",
      seatStartedAt: pastFinalizer,
      replies: [{ seatIndex: 0, status: "ok" }, { seatIndex: 1, status: "ok" }],
    }),
    // Missing/corrupt timestamp -> fail safe, ignored
    { id: "r-bad-ts", title: "Bad TS", lineup: [{}], rounds: [{ roundId: "round-bad", status: "running", seatStartedAt: "not-a-date" }] },
  ]);

  const live = liveConferenceRounds(home, { now, alive: () => false });
  assert.deepEqual(live, []);
});

test("liveConferenceRounds fails safe on missing, empty, or corrupt conference-rooms.json", () => {
  const home = mkHome();
  // Missing file
  assert.deepEqual(liveConferenceRounds(home), []);

  // Corrupt JSON
  fs.writeFileSync(path.join(home, CONFERENCE_ROOMS_FILE), "{not valid json");
  assert.deepEqual(liveConferenceRounds(home), []);

  // Valid JSON but wrong shape
  fs.writeFileSync(path.join(home, CONFERENCE_ROOMS_FILE), JSON.stringify({ rooms: "nope" }));
  assert.deepEqual(liveConferenceRounds(home), []);

  // Null / empty home
  assert.deepEqual(liveConferenceRounds(""), []);
});

// ---- 2. server/restart-request.mjs integration ---------------------------------------------------------------------

test("restart-request holds drain while conference round is live, reports in status, and fires as soon as round finishes", async () => {
  const home = mkHome();
  let t = Date.parse("2026-12-26T14:00:00.000Z");
  const now = () => t;

  writeRooms(home, [
    makeRoom({ id: "room-live", title: "Design Review", roundId: "rnd-1", seatStartedAt: new Date(t - 60_000).toISOString(), serverPid: process.pid }),
  ]);

  createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-overlord", team: "vibesquad", lane: "vibesquad", deadlineMin: 30, now: t, stamp: null });

  const leads = [{ id: "rn-bug", status: "idle", labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" } }];
  const teams = [{ id: "vibesquad", lanes: [{ id: "vibesquad", hub: true }, { id: "bug-chaser" }] }];
  const fired = [];
  const vsCalls = [];

  const loop = createRestartRequestLoop({
    home,
    now,
    listAgents: async () => leads,
    heldList: async () => ({ ids: [], work: {} }),
    teams: () => teams,
    asleepTeams: () => new Set(),
    pauseRegistry: () => ({ teams: [] }),
    runVs: async (args) => { vsCalls.push(args); return { ok: true, out: "" }; },
    fire: async (req) => { fired.push(req.id); return { ok: true, out: "launched" }; },
    stampOf: () => null,
  });

  // Tick 1: lead auto-drains, but running conference round holds the request in draining
  const r1 = await loop.tick();
  assert.equal(r1.state, "draining");
  assert.equal(fired.length, 0, "must not fire while conference round is running");

  const cur1 = readRestartRequest(home);
  assert.equal(cur1.conferences?.length, 1);
  assert.equal(cur1.conferences[0].roundId, "rnd-1");

  const statusText = formatRequestStatus(cur1, t);
  assert.match(statusText, /waiting for 1 running conference round \(Design Review, seat 1\/3, room room-live\)/);

  // Tick 2: round finishes -> request fires immediately
  t += 15_000;
  writeRooms(home, [
    makeRoom({ id: "room-live", title: "Design Review", roundId: "rnd-1", status: "done", seatStartedAt: new Date(t - 75_000).toISOString() }),
  ]);
  const r2 = await loop.tick();
  assert.equal(r2.state, "firing");
  assert.equal(fired.length, 1, "fires immediately once conference round finishes");
  const cur2 = readRestartRequest(home);
  assert.equal(cur2.conferences, undefined);
});

test("restart-request aborts cleanly when deadline passes with conference round still running (bounded wait)", () => {
  const t0 = Date.parse("2026-12-26T14:00:00.000Z");
  const req = {
    id: "rr-conf-1",
    tip: "abc1234",
    tips: ["abc1234"],
    requestedBy: "owner",
    team: "vibesquad",
    lane: "vibesquad",
    state: "draining",
    createdAt: new Date(t0).toISOString(),
    requestedAt: new Date(t0).toISOString(),
    deadline: new Date(t0 + 30 * 60_000).toISOString(),
    asked: {},
    drained: {},
    gone: {},
  };
  const confs = [{ roomId: "r1", title: "Long Pitch", roundId: "rnd-long", seatIndex: 2, seatCount: 3, isFinalizer: true }];

  // Before deadline -> stays draining
  stepRequest(req, { now: t0 + 10 * 60_000, leads: [], held: { byLead: {}, unresolved: [], gone: [] }, conferences: confs });
  assert.equal(req.state, "draining");
  assert.equal(req.conferences.length, 1);

  // Past deadline -> aborts cleanly instead of deadlocking or cutting mid-seat
  stepRequest(req, { now: t0 + 31 * 60_000, leads: [], held: { byLead: {}, unresolved: [], gone: [] }, conferences: confs });
  assert.equal(req.state, "aborted");
  assert.match(req.abortReason, /deadline passed with 1 running conference round \(Long Pitch, seat 3\/3, room r1\) still running, nothing fired/);
});

test("progressLine and deferredAbortReason format conference rounds clearly", () => {
  const now = Date.parse("2026-12-26T14:00:00.000Z");
  const confs = [{ roomId: "room-9", title: "Sprint Pitch", roundId: "rnd-9", seatIndex: 1, seatCount: 4 }];

  const line = progressLine({
    pid: 1234,
    alive: true,
    phase: "waiting",
    running: 0,
    held: 0,
    conferences: confs,
    waitDeadline: new Date(now + 5 * 60_000).toISOString(),
    at: new Date(now).toISOString(),
  }, now);
  assert.match(line, /waiting for 1 running conference round \(Sprint Pitch, seat 2\/4, room room-9\)/);

  const unhealthyLine = progressLine({
    pid: 1234,
    alive: true,
    phase: "waiting",
    runnerUnhealthy: true,
    conferences: confs,
    waitDeadline: new Date(now + 5 * 60_000).toISOString(),
    at: new Date(now).toISOString(),
  }, now);
  assert.doesNotMatch(unhealthyLine, /for runner idle/);
  assert.match(unhealthyLine, /waiting for 1 running conference round \(Sprint Pitch, seat 2\/4, room room-9\) \(runner not healthy\)/);

  const reason = deferredAbortReason({ deferred: { conferences: confs } });
  assert.match(reason, /the restart deferred on 1 running conference round \(Sprint Pitch, seat 2\/4, room room-9\)/);
});

// ---- 3. scripts/restart-runtime.mjs integration --------------------------------------------------------------------

const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

async function miniWorld({ confRooms = null, onSleep = null, runnerHealthy = true } = {}) {
  const tmp = mkHome("vs-rt-conf-");
  const home = path.join(tmp, "runner");
  const configDir = path.join(tmp, "config");
  const outDir = path.join(tmp, "vs");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  if (confRooms !== null) {
    if (typeof confRooms === "string") fs.writeFileSync(path.join(outDir, CONFERENCE_ROOMS_FILE), confRooms);
    else writeRooms(outDir, confRooms);
  }

  let clock = Date.parse("2026-12-26T14:00:00.000Z");
  const alive = new Set([1001, 1002]);
  let runnerPid = 1001;
  let serverPid = 1002;
  let shutdownCalls = 0;

  const runnerSrv = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      if (!runnerHealthy) {
        res.writeHead(503);
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.end(JSON.stringify({ ok: true, pid: runnerPid, running: 0, held: 0, heldAgents: [], heldWork: {}, hash: "h1" }));
      return;
    }
    if (req.url === "/drain") { res.end(JSON.stringify({ ok: true, cleared: true })); return; }
    if (req.url === "/shutdown" && req.method === "POST") {
      shutdownCalls++;
      alive.delete(runnerPid);
      res.writeHead(202);
      res.end("{}");
      return;
    }
    if (req.url?.startsWith("/agents")) { res.end(JSON.stringify({ agents: [] })); return; }
    res.writeHead(404);
    res.end("{}");
  });
  const runnerPort = await listen(runnerSrv);

  const serverSrv = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (!alive.has(serverPid)) { res.writeHead(503); res.end("{}"); return; }
    if (req.url === "/api/health") { res.end(JSON.stringify({ ok: true })); return; }
    res.writeHead(404);
    res.end("{}");
  });
  const serverPort = await listen(serverSrv);

  fs.writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: runnerPort, pid: runnerPid }));
  fs.writeFileSync(path.join(home, "token"), "tok");

  let sleepCount = 0;
  const deps = {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      sleepCount++;
      if (onSleep) onSleep({ sleepCount, clock, outDir });
    },
    pidAlive: (pid) => alive.has(pid),
    procEnv: (pid) => (pid === serverPid ? { VIBESQUAD_HOME: outDir } : null),
    procInfo: (pid) => {
      if (!alive.has(pid)) return null;
      if (pid === runnerPid) return { pid, ppid: serverPid, cmd: "node runner/server.mjs" };
      if (pid === serverPid) return { pid, ppid: 1, cmd: "node server/serve.mjs" };
      return null;
    },
    listenerPid: (p) => (p === serverPort && alive.has(serverPid) ? serverPid : null),
    termGracefully: (pid) => { alive.delete(pid); },
    killHard: (pid) => { alive.delete(pid); },
    spawnDetached: (_cmd, args) => {
      const nextPid = 2000 + sleepCount;
      alive.add(nextPid);
      if (args.some((a) => String(a).includes("serve.mjs"))) {
        serverPid = nextPid;
        runnerPid = nextPid + 1;
        alive.add(runnerPid);
        fs.writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: runnerPort, pid: runnerPid }));
      }
      return nextPid;
    },
    serverStopMode: "graceful",
    runVs: () => ({ ok: true }),
  };

  const opts = {
    home,
    port: serverPort,
    configDir,
    outDir,
    vsHome: outDir,
    runtimeDir: tmp,
    node: process.execPath,
    wait: true,
    force: true,
    resume: false,
    waitTimeoutSec: 10,
    stopTimeoutSec: 5,
    bootTimeoutSec: 10,
    killBackground: false,
  };
  fs.mkdirSync(path.join(tmp, "server"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "server", "serve.mjs"), "");

  return {
    outDir,
    opts,
    deps,
    get shutdownCalls() { return shutdownCalls; },
    get sleepCount() { return sleepCount; },
    close: async () => { await close(runnerSrv); await close(serverSrv); },
  };
}

test("restartRuntime waits for running conference round until it finishes, then proceeds", async () => {
  const t0 = Date.parse("2026-12-26T14:00:00.000Z");
  const w = await miniWorld({
    confRooms: [makeRoom({ id: "r-wait", title: "Live Pitch", roundId: "rnd-wait", seatStartedAt: new Date(t0 - 10_000).toISOString(), serverPid: 1002 })],
    onSleep: ({ sleepCount, outDir }) => {
      if (sleepCount === 2) {
        writeRooms(outDir, [makeRoom({ id: "r-wait", title: "Live Pitch", roundId: "rnd-wait", status: "done", seatStartedAt: new Date(t0 - 10_000).toISOString() })]);
      }
    },
  });
  try {
    const r = await restartRuntime(w.opts, w.deps, { ...process.env, VIBESQUAD_HOME: w.outDir }, () => {});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.deferred, undefined);
    assert.ok(w.sleepCount >= 2, "waited for conference round before stopping");
    assert.equal(w.shutdownCalls, 1, "restarted after conference round finished");
  } finally {
    await w.close();
  }
});

test("restartRuntime defers cleanly when conference round outlasts waitTimeoutSec (bounded wait, nothing stopped)", async () => {
  const t0 = Date.parse("2026-12-26T14:00:00.000Z");
  const w = await miniWorld({
    confRooms: [makeRoom({ id: "r-long", title: "Marathon Pitch", roundId: "rnd-long", seatStartedAt: new Date(t0 - 10_000).toISOString(), serverPid: 1002 })],
  });
  try {
    const r = await restartRuntime(w.opts, w.deps, { ...process.env, VIBESQUAD_HOME: w.outDir }, () => {});
    assert.equal(r.ok, false);
    assert.ok(r.deferred, "must defer instead of cutting mid-seat");
    assert.equal(r.deferred.conferences.length, 1);
    assert.equal(r.deferred.conferences[0].roundId, "rnd-long");
    assert.equal(w.shutdownCalls, 0, "runner and server must not be stopped on deferral");
    assert.ok(r.errors.some((e) => /deferred: 1 running conference round \(Marathon Pitch/.test(e)));
  } finally {
    await w.close();
  }
});

test("restartRuntime does not deadlock on stale running round or corrupt conference-rooms.json, and honors --kill-background / --no-wait", async () => {
  const t0 = Date.parse("2026-12-26T14:00:00.000Z");

  // 1. Stale round (dead serverPid 99999) -> proceeds immediately
  const wStale = await miniWorld({
    confRooms: [makeRoom({ id: "r-zombie", title: "Zombie", roundId: "rnd-z", seatStartedAt: new Date(t0 - 10_000).toISOString(), serverPid: 99999 })],
  });
  try {
    const r = await restartRuntime(wStale.opts, wStale.deps, { ...process.env, VIBESQUAD_HOME: wStale.outDir }, () => {});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(wStale.shutdownCalls, 1);
  } finally { await wStale.close(); }

  // 2. Corrupt conference-rooms.json -> fails safe and proceeds
  const wCorrupt = await miniWorld({ confRooms: "{corrupt-json" });
  try {
    const r = await restartRuntime(wCorrupt.opts, wCorrupt.deps, { ...process.env, VIBESQUAD_HOME: wCorrupt.outDir }, () => {});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(wCorrupt.shutdownCalls, 1);
  } finally { await wCorrupt.close(); }

  // 3. Forced override (--kill-background) bypasses conference wait
  const wForce = await miniWorld({
    confRooms: [makeRoom({ id: "r-live2", title: "Forced", roundId: "rnd-f", seatStartedAt: new Date(t0 - 10_000).toISOString(), serverPid: 1002 })],
  });
  try {
    const r = await restartRuntime({ ...wForce.opts, killBackground: true }, wForce.deps, { ...process.env, VIBESQUAD_HOME: wForce.outDir }, () => {});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(wForce.shutdownCalls, 1);
  } finally { await wForce.close(); }

  // 4. --no-wait bypasses conference wait
  const wNoWait = await miniWorld({
    confRooms: [makeRoom({ id: "r-live3", title: "NoWait", roundId: "rnd-nw", seatStartedAt: new Date(t0 - 10_000).toISOString(), serverPid: 1002 })],
  });
  try {
    const r = await restartRuntime({ ...wNoWait.opts, wait: false }, wNoWait.deps, { ...process.env, VIBESQUAD_HOME: wNoWait.outDir }, () => {});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(wNoWait.shutdownCalls, 1);
  } finally { await wNoWait.close(); }
});

// ---- 4. unhealthy-runner abort, confHome isolation, and conference-room serverPid tracking ---------------------------

test("restartRuntime honors abort immediately and reports accurate progress during unhealthy-runner conference wait", async () => {
  const t0 = Date.parse("2026-12-26T14:00:00.000Z");
  let seenProgress = null;
  let abortWrittenAtSleep = null;
  let waitPolls = 0;
  const w = await miniWorld({
    runnerHealthy: false,
    confRooms: [makeRoom({ id: "r-unhealthy", title: "Unhealthy Wait", roundId: "rnd-uh", seatStartedAt: new Date(t0 - 10_000).toISOString(), serverPid: 1002 })],
    onSleep: ({ sleepCount, outDir }) => {
      const p = readScriptProgress(outDir, { alive: () => true });
      if (p?.phase === "waiting") {
        waitPolls++;
        if (abortWrittenAtSleep === null) {
          seenProgress = p;
          abortWrittenAtSleep = sleepCount;
          fs.writeFileSync(path.join(outDir, CONTROL_FILE), JSON.stringify({
            pid: process.pid,
            nonce: "n-abort-1",
            by: "owner",
            abort: { reason: "stop wait now" },
          }));
        }
      }
    },
  });
  try {
    const r = await restartRuntime({ ...w.opts, waitTimeoutSec: 60 }, w.deps, { ...process.env, VIBESQUAD_HOME: w.outDir }, () => {});
    assert.equal(r.ok, false);
    assert.equal(waitPolls, 1, "must abort on the first poll instead of waiting out waitTimeoutSec");
    assert.equal(w.sleepCount, abortWrittenAtSleep, "must not sleep again after abort control is written");
    assert.equal(w.shutdownCalls, 0, "must not stop runner or server on abort");
    assert.equal(r.controlAbort?.by, "owner");
    assert.match(r.errors[0], /aborted by owner while waiting for conference rounds: stop wait now; nothing was stopped/);
    assert.ok(seenProgress, "expected progress file while waiting");
    assert.equal(seenProgress.runnerUnhealthy, true);
    const formatted = progressLine(seenProgress, t0);
    assert.doesNotMatch(formatted, /for runner idle/);
    assert.match(formatted, /waiting for 1 running conference round \(Unhealthy Wait.*\(runner not healthy\)/);
  } finally {
    await w.close();
  }
});

test("restartRuntime confHome prefers opts.outDir over env.VIBESQUAD_HOME", async () => {
  const t0 = Date.parse("2026-12-26T14:00:00.000Z");
  const liveEnvHome = mkHome("vs-live-env-");
  writeRooms(liveEnvHome, [
    makeRoom({ id: "r-env-live", title: "Live Env Room", roundId: "rnd-env", seatStartedAt: new Date(t0 - 10_000).toISOString(), serverPid: process.pid }),
  ]);
  const w = await miniWorld();
  try {
    const opts = { ...w.opts };
    delete opts.vsHome;
    const r = await restartRuntime(opts, w.deps, { ...process.env, VIBESQUAD_HOME: liveEnvHome }, () => {});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.deferred, undefined, "must not read conference-rooms.json from env.VIBESQUAD_HOME when opts.outDir is set");
    assert.equal(w.sleepCount, 0, "must not wait on env.VIBESQUAD_HOME conference round");
    assert.equal(w.shutdownCalls, 1);
  } finally {
    await w.close();
  }
});

test("conference-room allows starting a round during restart drain, records/clears serverPid, and restart drain waits on it", async () => {
  const home = mkHome("vs-conf-gate-");
  const capOpts = { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true, guestCliVersion: () => "codex-cli 0.177.3" };
  const seat = guestSeats(capOpts).find((s) => s.available);
  assert.ok(seat, "expected at least one available guest seat");

  let seenServerPid = null;
  let releaseSeat = null;
  let seatStarted = null;
  const seatStartedPromise = new Promise((r) => { seatStarted = r; });
  const gate = new Promise((r) => { releaseSeat = r; });

  const service = createConferenceRoom({
    baseHome: home,
    capOpts,
    runGuest: async () => {
      const live = liveConferenceRounds(home);
      seenServerPid = live[0]?.serverPid ?? null;
      seatStarted();
      await gate;
      return { ok: true, text: "answer\n```slate\n## Where the seats agree\n- Yes\n## Where the seats disagree\n- None\n```" };
    },
  });

  const room = await service.create({
    squad: "vibesquad",
    title: "Drain Gate Room",
    lineup: [seat],
  });

  // Activate a restart request in draining state
  let t = Date.now();
  createRestartRequest(home, { tip: "abc1234", requestedBy: "owner", deadlineMin: 30, now: t, stamp: null });

  const fired = [];
  const loop = createRestartRequestLoop({
    home,
    now: () => t,
    listAgents: async () => [],
    heldList: async () => ({ ids: [], work: {} }),
    teams: () => [{ id: "vibesquad", lanes: [{ id: "vibesquad", hub: true }] }],
    asleepTeams: () => new Set(),
    pauseRegistry: () => ({ teams: [] }),
    runVs: async () => ({ ok: true, out: "" }),
    fire: async (req) => { fired.push(req.id); return { ok: true, out: "launched" }; },
    stampOf: () => null,
  });

  // Starting a round during an active restart drain is ALLOWED (not refused with 409)
  const started = await service.startRound(room.id, { message: "allowed during drain" });
  await seatStartedPromise;
  assert.equal(seenServerPid, process.pid, "running round recorded serverPid");
  const liveMid = liveConferenceRounds(home);
  assert.equal(liveMid.length, 1);
  assert.equal(liveMid[0].roundId, started.roundId);
  assert.equal(liveMid[0].serverPid, process.pid);

  // Restart drain waits on the round started during the drain
  const tick1 = await loop.tick();
  assert.equal(tick1.state, "draining");
  assert.equal(fired.length, 0, "restart drain must wait for round started during drain");
  assert.equal(readRestartRequest(home).conferences?.[0]?.roundId, started.roundId);

  // Finish the round -> clears serverPid and allows restart drain to fire
  releaseSeat();
  const res = await started.done;
  assert.equal(res.round.status, "done");
  assert.equal(res.round.serverPid, undefined, "completed round cleared serverPid");
  assert.deepEqual(liveConferenceRounds(home), []);

  t += 5_000;
  const tick2 = await loop.tick();
  assert.equal(tick2.state, "firing");
  assert.equal(fired.length, 1, "restart drain fires once the round finishes");

  // Also verify startRetryFinalizer records serverPid and clears it on done, and stop clears serverPid
  let retryRelease;
  let retryStarted;
  const retryStartedPromise = new Promise((r) => { retryStarted = r; });
  const retryGate = new Promise((r) => { retryRelease = r; });
  const retryService = createConferenceRoom({
    baseHome: home,
    capOpts,
    runGuest: async () => {
      retryStarted();
      await retryGate;
      return { ok: true, text: "answer without slate" };
    },
  });
  const room2 = await retryService.create({ squad: "vibesquad", title: "Retry Room", lineup: [seat] });
  const first = await retryService.startRound(room2.id, { message: "first pitch" });
  await retryStartedPromise;
  assert.equal(liveConferenceRounds(home).find((c) => c.roomId === room2.id)?.serverPid, process.pid);
  // Stop clears serverPid
  await retryService.stop(room2.id);
  retryRelease();
  await first.done;
  const stoppedRoom = retryService.get(room2.id);
  assert.equal(stoppedRoom.rounds.at(-1).status, "stopped");
  assert.equal(stoppedRoom.rounds.at(-1).serverPid, undefined, "stopped round cleared serverPid");

  // Retry finalizer records and clears serverPid
  let finSeenPid = null;
  const finService = createConferenceRoom({
    baseHome: home,
    capOpts,
    runGuest: async () => {
      finSeenPid = liveConferenceRounds(home).find((c) => c.roomId === room2.id)?.serverPid ?? null;
      return { ok: true, text: "retried\n```slate\n## Where the seats agree\n- Yes\n## Where the seats disagree\n- None\n```" };
    },
  });
  const finRes = await finService.retryFinalizer(room2.id);
  assert.equal(finSeenPid, process.pid, "retry finalizer recorded serverPid while running");
  assert.equal(finRes.round.status, "done");
  assert.equal(finRes.round.serverPid, undefined, "retry finalizer cleared serverPid on done");
});

test("M1: liveConferenceRounds budgets active finalizer recovery and preserved-reply manual retries as 20m finalizers", async () => {
  const home = mkHome("vs-conf-drain-m1-");
  const now = Date.parse("2026-12-31T00:00:00.000Z");
  const fifteenMinAgo = new Date(now - 15 * 60_000).toISOString();
  const capOpts = { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true, guestCliVersion: () => "codex-cli 0.177.3" };
  const avail = guestSeats(capOpts).filter((s) => s.available);
  const seatA = avail[0];
  const seatB = avail[1] ?? avail[0];
  const baseRoom = {
    id: "room-m1",
    title: "Recovery Room",
    squad: "vibesquad",
    lineup: [seatA, seatB],
    finalizer: 0,
  };
  const writeRooms = (rooms) => fs.writeFileSync(path.join(home, CONFERENCE_ROOMS_FILE), JSON.stringify({ rooms }));

  // 1) Automatic recovery carrying finalizationNotice with finalizer reply still present -> 20m finalizer.
  writeRooms([{
    ...baseRoom,
    rounds: [{
      roundId: "r-auto",
      status: "running",
      seatStartedAt: fifteenMinAgo,
      serverPid: process.pid,
      finalizationNotice: "The finalizer timed out. Asking Carbon to finalize.",
      replies: [{ seatIndex: 0, seat: seatA, status: "timeout", text: "" }],
    }],
  }]);
  let live = liveConferenceRounds(home, { now, alive: () => true });
  assert.equal(live.length, 1);
  assert.equal(live[0].isFinalizer, true);
  assert.equal(live[0].seatLimitMs, CONFERENCE_FINALIZER_TIMEOUT_MS);
  assert.equal(live[0].seatIndex, 0);

  // 2) Manual retry with finalizerRetry=true and preserved contributing reply at seatIndex=0 -> 20m finalizer.
  writeRooms([{
    ...baseRoom,
    rounds: [{
      roundId: "r-manual",
      status: "running",
      seatStartedAt: fifteenMinAgo,
      serverPid: process.pid,
      finalizerRetry: true,
      replies: [
        { seatIndex: 0, seat: seatA, status: "ok", text: "Preserved prose" },
        { seatIndex: 1, seat: seatB, status: "ok", text: "Other seat prose" },
      ],
    }],
  }]);
  live = liveConferenceRounds(home, { now, alive: () => true });
  assert.equal(live.length, 1);
  assert.equal(live[0].isFinalizer, true);
  assert.equal(live[0].seatLimitMs, CONFERENCE_FINALIZER_TIMEOUT_MS);
  assert.equal(live[0].seatIndex, 0);

  // 3) After seat 0's finalizer retry finishes (finalizerRetry cleared), seat 1 is budgeted as a 10m normal seat.
  writeRooms([{
    ...baseRoom,
    rounds: [{
      roundId: "r-next-seat",
      status: "running",
      seatStartedAt: new Date(now - 5 * 60_000).toISOString(),
      serverPid: process.pid,
      finalizerNotice: "Finalizer (Seat 1) answered without a Slate. The retry did not write a Slate.",
      replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: "Seat 0 prose" }],
    }],
  }]);
  live = liveConferenceRounds(home, { now, alive: () => true });
  assert.equal(live.length, 1);
  assert.equal(live[0].isFinalizer, false);
  assert.equal(live[0].seatLimitMs, CONFERENCE_SEAT_TIMEOUT_MS);
  assert.equal(live[0].seatIndex, 1);

  // 4) Real startRetryFinalizer preserves contributing reply at seat 0 and sets finalizerRetry=true.
  const retryStarted = Promise.withResolvers();
  const releaseRetry = Promise.withResolvers();
  let calls = 0;
  const svc = createConferenceRoom({
    baseHome: home,
    capOpts,
    runGuest: async () => {
      calls += 1;
      if (calls <= 2) return { ok: true, text: `reply-${calls}` };
      if (calls === 3) return { ok: true, text: "seat-1-reply" };
      retryStarted.resolve();
      await releaseRetry.promise;
      return { ok: true, text: "final\n```slate\nsummary\n```" };
    },
  });
  const created = await svc.create({ title: "Live M1", squad: "vibesquad", lineup: [seatA, seatB], finalizer: 0 });
  await svc.round(created.id, { message: "go" });
  const retry = await svc.startRetryFinalizer(created.id);
  await retryStarted.promise;
  const liveRetry = liveConferenceRounds(home, { now: Date.now(), alive: () => true }).find(r => r.roomId === created.id);
  assert.equal(liveRetry.isFinalizer, true);
  assert.equal(liveRetry.seatLimitMs, CONFERENCE_FINALIZER_TIMEOUT_MS);
  assert.equal(liveRetry.seatIndex, 0);
  releaseRetry.resolve();
  await retry.done;
});

test("idea-4515 M1: completed finalizationNotice does not keep finalizer budget for subsequent seats", () => {
  const home = mkHome("vs-conf-drain-4515-");
  const now = Date.parse("2026-12-31T02:00:00.000Z");
  const fiveMinAgo = new Date(now - 5 * 60_000).toISOString();
  const fifteenMinAgo = new Date(now - 15 * 60_000).toISOString();
  const baseRoom = {
    id: "room-4515",
    title: "Three Seat Recovery",
    squad: "vibesquad",
    lineup: [
      { provider: "claude", model: "opus", label: "Seat 1" },
      { provider: "gemini", model: "pro", label: "Seat 2" },
      { provider: "codex", model: "gpt-5", label: "Seat 3" },
    ],
    finalizer: 0,
  };
  const twoReplies = [
    { seatIndex: 0, status: "ok", text: "Seat 1 prose" },
    { seatIndex: 1, status: "ok", text: "Seat 2 prose" },
  ];
  const completedNotice = "Finalizer (Seat 1) timed out. The retry did not write a Slate.";
  const completedWithAskPrefix = "The finalizer timed out. Asking Seat 1 to finalize. The retry wrote the Slate.";

  // Completed finalizationNotice with seat 3 running at minute 15 -> past 10m + 2m grace, not live.
  writeRooms(home, [{
    ...baseRoom,
    rounds: [{
      roundId: "r-completed-15m",
      status: "running",
      seatStartedAt: fifteenMinAgo,
      serverPid: process.pid,
      finalizationNotice: completedNotice,
      replies: twoReplies,
    }],
  }]);
  assert.deepEqual(liveConferenceRounds(home, { now, alive: () => true }), []);

  // Same fixture at minute 5 -> seat 3 budgeted as a normal 10m seat, not seat 1 as finalizer.
  writeRooms(home, [{
    ...baseRoom,
    rounds: [{
      roundId: "r-completed-5m",
      status: "running",
      seatStartedAt: fiveMinAgo,
      serverPid: process.pid,
      finalizationNotice: completedWithAskPrefix,
      replies: twoReplies,
    }],
  }]);
  let live = liveConferenceRounds(home, { now, alive: () => true });
  assert.equal(live.length, 1);
  assert.equal(live[0].isFinalizer, false);
  assert.equal(live[0].seatLimitMs, CONFERENCE_SEAT_TIMEOUT_MS);
  assert.equal(live[0].seatIndex, 2);

  // In-flight legacy finalizationNotice phrases still keep the 20m finalizer budget on seat 1.
  for (const notice of [
    "The finalizer timed out. Asking Seat 1 to finalize.",
    "The finalizer timed out. Asking Seat 1 to finalize again.",
    "Finalizer (Seat 1) answered without a Slate. Started one retry of this seat.",
    "The finalizer failed. Retrying the finalizer once.",
  ]) {
    writeRooms(home, [{
      ...baseRoom,
      rounds: [{
        roundId: "r-inflight",
        status: "running",
        seatStartedAt: fifteenMinAgo,
        serverPid: process.pid,
        finalizationNotice: notice,
        replies: twoReplies,
      }],
    }]);
    live = liveConferenceRounds(home, { now, alive: () => true });
    assert.equal(live.length, 1, `expected live for in-flight notice: ${notice}`);
    assert.equal(live[0].isFinalizer, true);
    assert.equal(live[0].seatLimitMs, CONFERENCE_FINALIZER_TIMEOUT_MS);
    assert.equal(live[0].seatIndex, 0);
  }
});
