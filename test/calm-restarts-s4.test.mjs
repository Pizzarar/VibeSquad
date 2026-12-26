import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectRunnerState, readRunnerLockState, DRAIN_WINDOW_MS } from "../server/restart-coord.mjs";
import { RUNNER_BOOT_MAX_MS } from "../runner/lock.mjs";
import { detectRunner, parseArgs, restartRuntime } from "../scripts/restart-runtime.mjs";

const tmpDirs = [];
const tmp = (prefix = "vs-s4-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const EFI_TEAMS = [{ id: "efi", name: "EFI", hub: "efi", lanes: [{ id: "godot" }, { id: "ui" }] }];

const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

async function miniWorld({ healthBody, agents = [], deferralAgeMin = 5, deferralLeads = null } = {}) {
  const root = tmp("vs-s4-world-");
  const home = path.join(root, "runner");
  const configDir = path.join(root, "config");
  const outDir = path.join(root, "vs");
  mkdirSync(home, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const nowMs = Date.parse("2026-12-26T12:00:00.000Z");
  const iso = (minAgo) => new Date(nowMs - minAgo * 60_000).toISOString();

  const runnerPid = 2001;
  const serverPid = 3001;
  const token = "tok-s4";
  const alive = new Set([runnerPid, serverPid]);
  const calls = [];
  let runnerStopped = false;
  let serverStopped = false;
  let newRunnerPid = 2002;
  let newRunnerSrv = null;

  const startRunnerSrv = async (pid, tok, hash, body) => {
    const srv = http.createServer((req, res) => {
      const json = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
      if (req.headers.authorization !== `Bearer ${tok}`) return json(401, { error: "unauthorized" });
      const url = req.url.split("?")[0];
      calls.push(`${req.method} ${url}`);
      if (url === "/health") return json(200, typeof body === "function" ? body() : body);
      if (url === "/agents") return json(200, { agents });
      if (url === "/drain" && req.method === "POST") return json(200, { ok: true, drain: { until: nowMs + 60_000 } });
      if (url === "/drain" && req.method === "DELETE") return json(200, { ok: true, cleared: true });
      if (url === "/shutdown" && req.method === "POST") {
        runnerStopped = true;
        alive.delete(pid);
        setImmediate(() => close(srv));
        return json(202, { ok: true });
      }
      return json(404, { error: "not found" });
    });
    const port = await listen(srv);
    const lockAt = nowMs - 10_000;
    writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid, startedAt: lockAt }));
    writeFileSync(path.join(home, "runner.json"), JSON.stringify({ pid, port, startedAt: lockAt, lockStartedAt: lockAt }));
    writeFileSync(path.join(home, "token"), tok);
    return { srv, port, pid };
  };

  const oldRunner = await startRunnerSrv(runnerPid, token, "old-hash", healthBody ?? { ok: true, running: 0, held: 0, heldAgents: [], heldWork: {}, pid: runnerPid, hash: "old-hash" });

  let serverSrv = null;
  let serverPort = 0;
  const startServerSrv = async (port = 0) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    serverPort = await listen(srv, port);
    serverSrv = srv;
    alive.add(serverPid);
    return serverPort;
  };
  await startServerSrv();

  if (deferralLeads) {
    const defAt = iso(deferralAgeMin);
    writeFileSync(
      path.join(outDir, `restart-${defAt.replace(/[:.]/g, "-")}.json`),
      JSON.stringify({
        startedAt: iso(deferralAgeMin + 1),
        finishedAt: defAt,
        dryRun: false,
        ok: false,
        errors: [],
        deferred: {
          held: deferralLeads.reduce((n, l) => n + l.heldAgents.length, 0),
          heldAgents: deferralLeads.flatMap((l) => l.heldAgents),
          running: 0,
          leads: deferralLeads,
          unresolved: [],
        },
      }),
    );
  }

  const logDrain = (team, agentId, minAgo = 1) => {
    mkdirSync(path.join(outDir, "teams", team), { recursive: true });
    writeFileSync(
      path.join(outDir, "teams", team, "log.jsonl"),
      JSON.stringify({ ts: iso(minAgo), agent: agentId, lane: "godot", type: "metric", text: "restart-feedback: drained restart", refs: [] }) + "\n",
      { flag: "a" },
    );
  };

  let curNow = nowMs;
  const deps = {
    now: () => curNow,
    sleep: async (ms) => { curNow += ms; await new Promise((r) => setTimeout(r, 1)); },
    pidAlive: (pid) => alive.has(pid),
    procEnv: (pid) => (pid === serverPid ? { VIBESQUAD_HOME: outDir } : null),
    procInfo: (pid) => {
      if (!alive.has(pid)) return null;
      if (pid === serverPid) return { pid, ppid: 1, cmd: "node server/serve.mjs" };
      return { pid, ppid: 1, cmd: "node runner/server.mjs" };
    },
    listenerPid: () => (serverSrv?.listening ? serverPid : null),
    termGracefully: (pid) => {
      if (pid === serverPid) {
        serverStopped = true;
        alive.delete(serverPid);
        close(serverSrv);
      }
    },
    killHard: (pid) => { alive.delete(pid); },
    spawnDetached: (_cmd, args) => {
      if (args.some((a) => /serve\.mjs/.test(a))) {
        startServerSrv(serverPort).then(async () => {
          alive.add(newRunnerPid);
          newRunnerSrv = await startRunnerSrv(newRunnerPid, "tok-new", "new-hash", { ok: true, running: 0, held: 0, heldAgents: [], heldWork: {}, pid: newRunnerPid, hash: "new-hash" });
        });
        return serverPid;
      }
      return newRunnerPid;
    },
    runVs: () => ({ ok: true }),
    regQuery: () => { throw new Error("no reg"); },
    exists: () => false,
    which: () => "",
  };

  const env = { ...process.env, VIBESQUAD_HOME: outDir, VIBESQUAD_DESKTOP_CONFIG_DIR: configDir };
  const run = (extra = {}, logs = [], depsOver = {}) => restartRuntime(
    { ...parseArgs(["--stop-timeout", "2", "--wait-timeout", "5", "--no-resume"]), home, port: serverPort, configDir, outDir, runtimeDir: root, node: process.execPath, teams: EFI_TEAMS, ...extra },
    { ...deps, ...depsOver },
    env,
    (l) => logs.push(l),
  );
  const cleanup = async () => {
    for (const s of [oldRunner.srv, newRunnerSrv?.srv, serverSrv]) if (s?.listening) await close(s);
  };
  return { root, home, configDir, outDir, calls, alive, logDrain, run, cleanup, get runnerStopped() { return runnerStopped; }, get serverStopped() { return serverStopped; } };
}

// ---- RC5 Check #4: cli/vs.mjs has 0 calls to drainGuard() ----------------------------------------------------------

test("S4 (RC5): cli/vs.mjs has 0 calls to drainGuard() and does not import drainGuard", () => {
  const src = readFileSync(path.resolve(import.meta.dirname, "..", "cli", "vs.mjs"), "utf8");
  assert.equal(/\bdrainGuard\s*\(/.test(src), false, "cli/vs.mjs must not call drainGuard()");
  assert.equal(/\brestartDrainGuard\b/.test(src), false, "cli/vs.mjs must not import restartDrainGuard");
});

// ---- S4 part 1: D2 drainGuard enforced inside scripts/restart-runtime.mjs under restart-runtime.lock ---------------

test("S4 (RC5): restartRuntime enforces D2 drainGuard under lock before touching marker/drain/stop; fail-closed on missing heldAgents; --kill-background overrides", async () => {
  const leads = [{ team: "efi", lane: "godot", leadId: "rn-lead-godot", leadTitle: "God1", heldAgents: ["rn-w1"], ask: "x" }];

  // (a) Missing heldAgents (older/bare runner /health): fails closed, never treated as empty []
  const wBare = await miniWorld({
    healthBody: { ok: true, running: 0, pid: 2001, hash: "old-hash" }, // no heldAgents!
    deferralLeads: leads,
  });
  try {
    const r = await wBare.run({});
    assert.equal(r.ok, false);
    assert.equal(r.deferred, undefined, "D2 refusal must not write a new deferral (must not reset 30m clock)");
    assert.ok(r.drainGuardRefused, "records drainGuardRefused");
    assert.deepEqual(r.drainGuardRefused.pending.map((l) => l.leadId), ["rn-lead-godot"]);
    assert.match(r.errors[0], /vs restart: refused:/);
    assert.equal(wBare.runnerStopped, false, "runner untouched");
    assert.equal(wBare.serverStopped, false, "server untouched");
    assert.ok(!wBare.calls.some((c) => c.startsWith("POST /drain") || c.startsWith("POST /shutdown")), `no drain/shutdown calls: ${wBare.calls}`);
    assert.equal(existsSync(path.join(wBare.outDir, "restart-runtime.lock")), false, "lock released");

    // (b) --kill-background overrides D2 drainGuard
    const rKill = await wBare.run({ killBackground: true });
    assert.equal(rKill.ok, true, JSON.stringify(rKill.errors));
    assert.equal(rKill.drainGuardRefused, undefined);
  } finally { await wBare.cleanup(); }

  // (c) Inconsistent held count vs heldAgents length also fails closed
  const wInconsistent = await miniWorld({
    healthBody: { ok: true, running: 0, held: 1, heldAgents: [], pid: 2001, hash: "old-hash" },
    deferralLeads: leads,
  });
  try {
    const r = await wInconsistent.run({});
    assert.equal(r.ok, false);
    assert.ok(r.drainGuardRefused, "inconsistent held/heldAgents fails closed");
  } finally { await wInconsistent.cleanup(); }

  // (d) Runner still holds rn-w1: even after lead logs 'drained restart', restartRuntime refuses
  const wStillHeld = await miniWorld({
    healthBody: { ok: true, running: 0, held: 1, heldAgents: ["rn-w1"], heldWork: { "rn-w1": [{ pid: 9999, name: "bash", cmd: "npm test" }] }, pid: 2001, hash: "old-hash" },
    deferralLeads: leads,
  });
  try {
    wStillHeld.logDrain("efi", "rn-lead-godot", 1);
    const r = await wStillHeld.run({});
    assert.equal(r.ok, false);
    assert.ok(r.drainGuardRefused);
    assert.match(r.errors[0], /still holds rn-w1/);
    assert.equal(wStillHeld.runnerStopped, false);
  } finally { await wStillHeld.cleanup(); }

  // (e) Raw runner agent shape (meta.labels) normalizes for successor lead drain & skipped dead-lane detection
  const wHandoff = await miniWorld({
    healthBody: { ok: true, running: 0, pid: 2001, hash: "old-hash" }, // bare health -> self-report path
    deferralLeads: [
      { team: "efi", lane: "godot", leadId: "rn-lead-old", leadTitle: null, heldAgents: ["rn-w1"], ask: "x" },
      { team: "efi", lane: "ui", leadId: "rn-lead-ui", leadTitle: null, heldAgents: ["rn-w2"], ask: "x" },
    ],
    agents: [
      // Raw runner shape: labels live under meta.labels, NOT top-level labels
      { id: "rn-lead-old", status: "idle", meta: { title: "★ God1 · Godot", labels: { team: "efi", lane: "godot", role: "former-lead" } } },
      { id: "rn-lead-new", status: "idle", meta: { title: "★ God2 · Godot", labels: { team: "efi", lane: "godot", role: "lead", ord: "2" } } },
    ],
  });
  try {
    wHandoff.logDrain("efi", "rn-lead-new", 1);
    const logs = [];
    const r = await wHandoff.run({}, logs);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(logs.some((l) => /drain guard skipped.*efi\/ui/.test(l)), logs.join("\n"));
  } finally { await wHandoff.cleanup(); }

  // (f) Lock acquisition precedes drainGuard: an already-locked home aborts with alreadyRunning without running drainGuard
  const wLocked = await miniWorld({
    healthBody: { ok: true, running: 0, pid: 2001, hash: "old-hash" },
    deferralLeads: leads,
  });
  try {
    const otherPid = 99999;
    wLocked.alive.add(otherPid);
    writeFileSync(path.join(wLocked.outDir, "restart-runtime.lock"), JSON.stringify({ pid: otherPid, at: Date.parse("2026-12-26T12:00:00.000Z") }));
    let coordCalled = false;
    const r = await wLocked.run({}, [], { coord: async () => { coordCalled = true; return import("../server/restart-coord.mjs"); } });
    assert.equal(r.ok, false);
    assert.equal(r.alreadyRunning, true);
    assert.equal(r.drainGuardRefused, undefined);
    assert.equal(coordCalled, false, "drainGuard must not run before acquiring restart-runtime.lock");
  } finally { await wLocked.cleanup(); }
});

// ---- S4 part 2: unified detectRunnerState() & readRunnerLockState() ------------------------------------------------

test("S4 (RC5): detectRunnerState detects a booting runner via live runner.lock even when runner.json is absent or stale", async () => {
  const home = tmp("vs-s4-detect-");
  const now = 1_700_000_000_000;
  const bootPid = 4444;
  const aliveSet = new Set([bootPid]);
  const procTable = new Map([
    [bootPid, { pid: bootPid, ppid: 1, cmd: "node runner/server.mjs --home " + home }],
  ]);

  // 1. runner.json absent, runner.lock holds live booting PID
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: bootPid, startedAt: now - 5_000 }));
  const s1 = await detectRunnerState(home, { alive: (p) => aliveSet.has(p), procInfo: (p) => procTable.get(p) ?? null, now });
  assert.equal(s1.state, "booting");
  assert.equal(s1.present, true, "booting runner is NEVER treated as absent");
  assert.equal(s1.booting, true);
  assert.equal(s1.wedged, false);
  assert.equal(s1.alive, false, "not yet published/listening");
  assert.equal(s1.lockPid, bootPid);
  assert.equal(s1.lock?.booting, true);
  assert.equal(s1.lock?.published, false);

  // 2. runner.json stale (names dead PID 3333), runner.lock holds live booting PID 4444
  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ pid: 3333, port: 49999, startedAt: now - 60_000, lockStartedAt: now - 60_000 }));
  const s2 = await detectRunnerState(home, { alive: (p) => aliveSet.has(p), procInfo: (p) => procTable.get(p) ?? null, now });
  assert.equal(s2.state, "booting");
  assert.equal(s2.present, true);
  assert.equal(s2.booting, true);
  assert.equal(s2.lockPid, bootPid);
  assert.equal(s2.identity, "gone");

  // 3. PID reuse: stale runner.json has same PID 4444 as booting runner.lock, but older lockStartedAt
  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ pid: bootPid, port: 49999, startedAt: now - 60_000, lockStartedAt: now - 60_000 }));
  const sReuse = await detectRunnerState(home, { alive: (p) => aliveSet.has(p), procInfo: (p) => procTable.get(p) ?? null, now });
  assert.equal(sReuse.state, "booting", "stale runner.json with mismatched lockStartedAt must not mask booting runner");
  assert.equal(sReuse.present, true);
  assert.equal(sReuse.booting, true);
  assert.equal(sReuse.alive, false);
  assert.equal(sReuse.staleDiscovery, true);

  // 4. Wedged runner: live runner.lock holder past RUNNER_BOOT_MAX_MS without publishing
  rmSync(path.join(home, "runner.json"), { force: true });
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: bootPid, startedAt: now - RUNNER_BOOT_MAX_MS - 1_000 }));
  const sWedged = await detectRunnerState(home, { alive: (p) => aliveSet.has(p), procInfo: (p) => procTable.get(p) ?? null, now });
  assert.equal(sWedged.state, "wedged");
  assert.equal(sWedged.present, true);
  assert.equal(sWedged.booting, false);
  assert.equal(sWedged.wedged, true);
  assert.equal(sWedged.lockPid, bootPid);

  // 5. Published running runner: runner.json + runner.lock match
  const startAt = now - 2_000;
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: bootPid, startedAt: startAt }));
  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ pid: bootPid, port: 49123, startedAt: startAt, lockStartedAt: startAt }));
  writeFileSync(path.join(home, "token"), "tok-ok");
  const sRun = await detectRunnerState(home, {
    alive: (p) => aliveSet.has(p),
    procInfo: (p) => procTable.get(p) ?? null,
    probeHealth: async () => ({ body: { ok: true, pid: bootPid, running: 0, held: 0, heldAgents: [] }, outcomes: [], refused: false }),
    now,
  });
  assert.equal(sRun.state, "running");
  assert.equal(sRun.alive, true);
  assert.equal(sRun.present, true);
  assert.equal(sRun.booting, false);
  assert.equal(sRun.lock?.published, true);
  assert.equal(sRun.health?.pid, bootPid);
});

test("S4 (RC5): detectRunnerState handles dead, recycled, and malformed runner.lock cleanly", async () => {
  const home = tmp("vs-s4-stale-lock-");
  const now = 1_700_000_000_000;

  // 1. Dead PID in runner.lock
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: 5555, startedAt: now - 1_000 }));
  const sDead = await detectRunnerState(home, { alive: () => false, procInfo: () => null, now });
  assert.equal(sDead.state, "absent");
  assert.equal(sDead.present, false);
  assert.equal(sDead.booting, false);
  assert.equal(sDead.alive, false);
  assert.equal(sDead.lockPid, null);
  assert.equal(sDead.lock?.stale, true);
  assert.equal(sDead.lock?.alive, false);

  // 2. Recycled PID in runner.lock (alive process is not runner/server.mjs)
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: 6666, startedAt: now - 1_000 }));
  const sRecycled = await detectRunnerState(home, {
    alive: (p) => p === 6666,
    procInfo: (p) => (p === 6666 ? { pid: 6666, ppid: 1, cmd: "sleep 3600" } : null),
    now,
  });
  assert.equal(sRecycled.state, "absent");
  assert.equal(sRecycled.present, false);
  assert.equal(sRecycled.booting, false);
  assert.equal(sRecycled.lockPid, null);
  assert.equal(sRecycled.lock?.recycled, true);
  assert.equal(sRecycled.lock?.stale, true);

  // 3. Malformed runner.lock JSON
  writeFileSync(path.join(home, "runner.lock"), "{not-json");
  const sBad = await detectRunnerState(home, { alive: () => true, procInfo: () => null, now });
  assert.equal(sBad.state, "absent");
  assert.equal(sBad.present, false);
  assert.equal(sBad.lock, null);

  // 4. detectRunner in scripts/restart-runtime.mjs delegates to detectRunnerState and dryRun surfaces booting runner
  const bootPid = 7777;
  writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid: bootPid, startedAt: now - 3_000 }));
  const det = await detectRunner(home, {
    coord: () => import("../server/restart-coord.mjs"),
    lock: () => import("../runner/lock.mjs"),
    pidAlive: (p) => p === bootPid,
    procInfo: (p) => (p === bootPid ? { pid: bootPid, ppid: 1, cmd: "node runner/server.mjs" } : null),
    httpCall: async () => { throw new Error("not called"); },
    sleep: async () => {},
    now: () => now,
  });
  assert.equal(det.state, "booting");
  assert.equal(det.booting, true);
  assert.equal(det.present, true);
  assert.equal(det.lockPid, bootPid);

  const lockSnap = readRunnerLockState(home, { alive: (p) => p === bootPid, procInfo: (p) => ({ pid: p, ppid: 1, cmd: "node runner/server.mjs" }), now });
  assert.equal(lockSnap?.booting, true);
  assert.equal(lockSnap?.pid, bootPid);

  // Dry-run plan reports booting runner instead of "runner not running"
  const dry = await restartRuntime(
    { ...parseArgs(["--dry-run"]), home, port: 4189, configDir: tmp("vs-s4-cfg-"), outDir: tmp("vs-s4-out-"), runtimeDir: path.resolve(import.meta.dirname, "..") },
    {
      pidAlive: (p) => p === bootPid,
      procInfo: (p) => (p === bootPid ? { pid: bootPid, ppid: 1, cmd: "node runner/server.mjs" } : null),
      listenerPid: () => null,
      now: () => now,
      sleep: async () => {},
    },
    process.env,
    () => {},
  );
  assert.equal(dry.ok, true);
  assert.equal(dry.plan.detected.runner.state, "booting");
  assert.equal(dry.plan.detected.runner.booting, true);
  assert.equal(dry.plan.detected.runner.lockPid, bootPid);
  assert.ok(dry.plan.steps.some((s) => /booting \(holds runner\.lock/.test(s)), dry.plan.steps.join("\n"));
});
