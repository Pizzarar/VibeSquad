// Pin tests for Calm Restarts S1 (docs/PLAN_CALM_RESTARTS.md):
// Verify today's baseline behaviour BEFORE S1 changes, and keep passing after S1.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner } from "../runner/runner.mjs";
import { createServer } from "../runner/server.mjs";
import { superviseRunner } from "../server/runner-supervisor.mjs";
import * as rr from "../server/restart-request.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (prefix = "vs-s1-pin-") => { const d = mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; };
const ADMIN = "admin-token-s1-pin";
const adminHdr = { authorization: `Bearer ${ADMIN}` };

async function startRunnerServer() {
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
  });
  const srv = createServer(runner, { token: ADMIN, hash: "pin-hash", onShutdown() {} });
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
  return { runner, call, stop };
}

test("S1 pin: POST/DELETE /restart-gate and POST/DELETE /drain* baseline behaviour when uncontended", async () => {
  const s = await startRunnerServer();
  try {
    // Gate closes when idle and reopens on DELETE.
    const g1 = await s.call("POST", "/restart-gate", { ttlMs: 30_000 });
    assert.equal(g1.status, 200);
    assert.equal(g1.body.gated, true);
    const delG = await s.call("DELETE", "/restart-gate");
    assert.equal(delG.status, 200);
    assert.equal(delG.body.cleared, true);

    // Both drain kinds set and clear independently when gate is open.
    const dReq = await s.call("POST", "/drain/request", { id: "rr-pin1", tip: "abc1234", ttlMs: 60_000, reason: "req" });
    assert.equal(dReq.status, 200);
    assert.equal(dReq.body.drain.kind, "request");

    const dRes = await s.call("POST", "/drain", { ttlMs: 60_000, reason: "vs restart" });
    assert.equal(dRes.status, 200);
    assert.equal(dRes.body.drain.kind, "restart");

    const h = await s.call("GET", "/health");
    assert.equal(h.status, 200);
    assert.equal(h.body.drain.kind, "restart");
    assert.equal(h.body.drain.request.id, "rr-pin1");

    // Clearing vs restart drain leaves the request drain intact.
    const cRes = await s.call("DELETE", "/drain");
    assert.equal(cRes.status, 200);
    assert.equal(cRes.body.cleared, true);
    assert.equal(cRes.body.drain.kind, "request");

    const cReq = await s.call("DELETE", "/drain/request", { id: "rr-pin1" });
    assert.equal(cReq.status, 200);
    assert.equal(cReq.body.cleared, true);
    assert.equal(cReq.body.drain, null);
  } finally {
    await s.stop();
  }
});

test("S1 pin: restart-request loop lifecycle (requested -> draining -> firing -> done) with drain set & release", async () => {
  const home = tmp("vs-s1-rr-");
  const T0 = Date.parse("2026-12-26T10:00:00.000Z");
  const MIN = 60_000;
  let now = T0;
  const sets = [];
  const clears = [];
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "solid" }] }];
  const agents = [
    { id: "rn-hub", title: "Hub", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" }, createdAt: "2026-12-26T00:00:00Z" },
    { id: "rn-sol", title: "Solid", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "solid", role: "lead" }, createdAt: "2026-12-26T00:00:00Z" },
  ];
  const req = rr.createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-hub", team: "vibesquad", lane: "vibesquad", urgent: true, deadlineMin: 5, now: T0 });
  const loop = rr.createRestartRequestLoop({
    home,
    env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: path.join(home, "test-locks") },
    teams: () => teams,
    now: () => now,
    log: () => {},
    listAgents: async () => agents,
    heldList: async () => null,
    runVs: async () => ({ ok: true }),
    fire: async () => ({ ok: true }),
    drain: {
      set: async (r) => { sets.push(rr.requestDrainBody(r)); },
      clear: async (id) => { clears.push(id); },
    },
  });

  // Tick 1: requested -> draining; drain set once with "(draining)".
  const t1 = await loop.tick();
  assert.equal(t1.state, "draining");
  assert.equal(sets.length, 1);
  assert.match(sets[0].reason, /\(draining\)$/);

  // Tick 2 past deadline: fires and records launch.
  now = T0 + 6 * MIN;
  const t2 = await loop.tick();
  assert.equal(t2.state, "firing");
  assert.equal(rr.readRestartRequest(home).launch.ok, true);

  // Tick 3: launched -> drain released once; result file closes to done.
  now += MIN;
  const at = new Date(now).toISOString();
  writeFileSync(path.join(home, `restart-${at.replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: at, finishedAt: at, dryRun: false, ok: true, errors: [] }));
  const t3 = await loop.tick();
  assert.equal(t3.state, "done");
  assert.deepEqual(clears, [req.id]);
});

test("S1 pin: runner-supervisor restarts once per distinct stale disk hash and defers on vs restart drain", async () => {
  const pending = [];
  let restarts = 0;
  const state = { disk: "h-new", health: { hash: "h-old", running: 0, held: 0, drain: { since: 1, until: 2, kind: "restart", reason: "vs restart" } } };
  const sup = superviseRunner({ rc: { healthy: async () => true } }, {
    checkMs: 5000,
    minBackoffMs: 100,
    maxBackoffMs: 400,
    healthInfo: async () => state.health,
    diskHash: () => state.disk,
    restart: async () => { restarts += 1; },
    log: () => {},
    setTimer: (fn) => { pending.push(fn); return { unref() {} }; },
    clearTimer() {},
  });
  await sup.ready;
  assert.equal(restarts, 0, "deferred while vs restart drain active");
  state.health = { hash: "h-old", running: 0, held: 0, drain: null };
  await pending.shift()();
  assert.equal(restarts, 1, "restarts once drain ends");
  await pending.shift()();
  assert.equal(restarts, 1, "does not restart loop for same disk hash");
  sup.stop();
});
