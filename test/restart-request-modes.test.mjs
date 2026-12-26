// Calm Restarts U3 (Phase 2): mode-aware restart-request.mjs (`--server-only` fast path vs `full`),
// `--force-full` CLI/API wiring, fail-closed eligibility, pre-upgrade / coverage matching, and sync.lock deferral.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createRestartRequest,
  createRestartRequestLoop,
  effectiveRequestMode,
  evaluateServerOnlyEligibility,
  fireArgs,
  formatRequestStatus,
  isSyncLockContention,
  readRestartRequest,
  requestHoldsDrain,
  requestPath,
  resultCoversRequest,
} from "../server/restart-request.mjs";
import { commandRestartRequest } from "../cli/vs.mjs";

const tmpDirs = [];
const tmp = (prefix = "vs-u3-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "solid" }, { id: "ui" }] }];
const T0 = Date.parse("2026-12-26T19:00:00.000Z");
const BASE_SHA = "1111111111111111111111111111111111111111";
const TARGET_SHA = "2222222222222222222222222222222222222222";
const TARGET_SHA_2 = "3333333333333333333333333333333333333333";

const leadAgent = (id, lane) => ({
  id,
  status: "idle",
  title: `${lane} lead`,
  labels: { team: "vibesquad", lane, role: "lead" },
});

function writeRestartRecord(home, name, rec) {
  const file = path.join(home, name);
  writeFileSync(file, JSON.stringify(rec, null, 2) + "\n", "utf8");
  return file;
}

function logDrained(home, team, agent, tip, ts) {
  const dir = path.join(home, "teams", team);
  mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({ ts: new Date(ts).toISOString(), type: "metric", agent, text: `restart-feedback: drained restart ${tip}` });
  writeFileSync(path.join(dir, "log.jsonl"), line + "\n", { flag: "a" });
}

function makeWorld({
  platform = "linux",
  bootCommit = BASE_SHA,
  health = undefined,
  syncFn = null,
  runnerCheck = () => ({ needed: false, failClosed: false, reason: "no runner files changed", changed: [], closureSize: 12 }),
  stamp = { commit: BASE_SHA },
  agents = [leadAgent("rn-ove", "vibesquad"), leadAgent("rn-solid", "solid"), leadAgent("rn-ui", "ui")],
} = {}) {
  const home = tmp("vs-u3-home-");
  const runtimeDir = tmp("vs-u3-rt-");
  const env = { ...process.env, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtimeDir };
  let nowMs = T0;
  let curStamp = stamp;
  const vsCalls = [];
  const fireCalls = [];
  const drainSetCalls = [];
  const drainClearCalls = [];
  const syncCalls = [];
  const logs = [];

  const defaultSync = async (req) => {
    syncCalls.push(req.tip);
    curStamp = { commit: TARGET_SHA };
    return {
      ok: true,
      commit: TARGET_SHA,
      baseSha: BASE_SHA,
      targetSha: TARGET_SHA,
      built: false,
      live: { needs: { "server-restart": [TARGET_SHA] } },
      pending: { "server-restart": [{ commit: TARGET_SHA }], "runner-restart": [] },
    };
  };

  const loop = createRestartRequestLoop({
    home,
    env,
    platform,
    now: () => nowMs,
    teams: () => TEAMS,
    asleepTeams: () => [],
    listAgents: async () => agents,
    heldList: async () => ({ ids: ["rn-w1"], work: { "rn-w1": [{ pid: 999, cmd: "node test" }] } }),
    runnerHealth: async () => (health !== undefined ? health : { ok: true, pid: 4242, bootCommit }),
    runnerCheck,
    stampOf: () => curStamp,
    sync: syncFn ?? defaultSync,
    runVs: async (args) => { vsCalls.push(args); return { ok: true, out: "" }; },
    fire: async (req) => { fireCalls.push({ req: structuredClone(req), args: fireArgs(req) }); return { ok: true, out: "launched" }; },
    drain: {
      set: async (req) => { drainSetCalls.push({ id: req.id, state: req.state }); return { ok: true }; },
      clear: async (id) => { drainClearCalls.push(id); return { ok: true }; },
    },
    conferencesOf: () => [],
    log: (m) => logs.push(m),
  });

  return {
    home,
    runtimeDir,
    env,
    loop,
    vsCalls,
    fireCalls,
    drainSetCalls,
    drainClearCalls,
    syncCalls,
    logs,
    get now() { return nowMs; },
    set now(v) { nowMs = v; },
    get stamp() { return curStamp; },
    set stamp(v) { curStamp = v; },
    asks: () => vsCalls.filter((c) => c[0] === "send" && /Please drain/i.test(c[2] ?? "")),
  };
}

// ---- 1. Server-only batch: zero drain asks, zero POST /drain/request, fires --server-only, completes via finishRequest ----

test("U3: server-only batch skips lead drain asks and POST /drain/request, fires --server-only, and completes cleanly", async () => {
  const w = makeWorld();
  const req = createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: w.now,
    env: w.env,
    stamp: w.stamp,
  });
  assert.equal(req.autoBuild, true, "stamp != tip marks autoBuild without mutating req.needs");
  assert.equal(req.needs, "server-restart");

  const t1 = await w.loop.tick();
  assert.equal(t1.state, "firing");
  assert.equal(w.asks().length, 0, "0 lead drain asks");
  assert.equal(w.drainSetCalls.length, 0, "0 POST /drain/request calls");
  assert.equal(w.syncCalls.length, 1, "locked sync ran once (not duplicated at fire)");
  assert.equal(w.fireCalls.length, 1, "fired once");
  assert.deepEqual(w.fireCalls[0].args, ["--server-only", "--requester", "rn-ove", "--request-id", req.id, "--expected-commit", TARGET_SHA]);

  const firing = readRestartRequest(w.home);
  assert.equal(firing.mode, "server-only");
  assert.equal(requestHoldsDrain(firing, w.now), false, "server-only request never holds runner drain");
  const statusFiring = formatRequestStatus(firing, w.now);
  assert.match(statusFiring, /mode server-only/);
  assert.match(statusFiring, /zero-drain fast path/);
  assert.doesNotMatch(statusFiring, /runner held list: unknown/);

  // Complete with a server-only restart record (serverRestarted: true, runnerRestarted: false).
  w.now += 2000;
  writeRestartRecord(w.home, "restart-2026-12-26T19-00-02-000Z.json", {
    ok: true,
    requestId: req.id,
    mode: "server-only",
    serverRestarted: true,
    runnerRestarted: false,
    startedAt: new Date(T0 + 500).toISOString(),
    finishedAt: new Date(T0 + 1500).toISOString(),
  });
  const t2 = await w.loop.tick();
  assert.equal(t2.state, "done");
  const done = readRestartRequest(w.home);
  assert.equal(done.state, "done");
  assert.equal(done.mode, "server-only");
  assert.equal(done.result.ok, true);
  assert.equal(done.result.mode, "server-only");
  assert.equal(done.result.serverRestarted, true);
  assert.equal(done.result.runnerRestarted, false);
  assert.match(formatRequestStatus(done, w.now), /result: .* \(mode server-only\)/);
});

// ---- 2. UI-only batch uses the exact same --server-only fast path ----

test("U3: UI-only batch (build,frontend-reload) uses the --server-only fast path with 0 drain asks and 0 runner drain", async () => {
  const w = makeWorld({
    syncFn: async (req) => {
      w.syncCalls.push(req.tip);
      w.stamp = { commit: TARGET_SHA };
      return {
        ok: true,
        commit: TARGET_SHA,
        baseSha: BASE_SHA,
        targetSha: TARGET_SHA,
        built: true,
        live: { needs: { build: [TARGET_SHA], "frontend-reload": [TARGET_SHA] } },
        pending: { "server-restart": [], "runner-restart": [] },
      };
    },
  });
  const req = createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "build,frontend-reload",
    urgent: true,
    now: w.now,
    env: w.env,
    stamp: w.stamp,
  });

  const t1 = await w.loop.tick();
  assert.equal(t1.state, "firing");
  assert.equal(w.asks().length, 0);
  assert.equal(w.drainSetCalls.length, 0);
  assert.equal(w.fireCalls.length, 1);
  assert.equal(w.fireCalls[0].args[0], "--server-only");
  assert.ok(w.fireCalls[0].args.includes("--expected-commit"));
  assert.ok(w.fireCalls[0].args.includes(TARGET_SHA));
  assert.equal(readRestartRequest(w.home).mode, "server-only");
});

// ---- 3. Runner-touching batches still drain leads, call POST /drain/request, and fire full ----

test("U3: pending['runner-restart'] non-empty falls back to full drain + POST /drain/request + full fire", async () => {
  const w = makeWorld({
    syncFn: async (req) => {
      w.syncCalls.push(req.tip);
      w.stamp = { commit: TARGET_SHA };
      return {
        ok: true,
        commit: TARGET_SHA,
        baseSha: BASE_SHA,
        targetSha: TARGET_SHA,
        built: false,
        live: { needs: { "runner-restart": [TARGET_SHA] } },
        pending: { "server-restart": [], "runner-restart": [{ commit: TARGET_SHA }] },
      };
    },
  });
  const req = createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: w.now,
    env: w.env,
    stamp: w.stamp,
  });

  const t1 = await w.loop.tick();
  assert.equal(t1.state, "draining");
  assert.ok(w.asks().length > 0, "leads were asked to drain");
  assert.ok(w.drainSetCalls.length > 0, "POST /drain/request was called");
  assert.equal(w.fireCalls.length, 0, "not fired before drain");
  const cur = readRestartRequest(w.home);
  assert.equal(cur.mode, "full");
  assert.match(cur.modeReason, /pending\["runner-restart"\]/);

  // Drain leads and verify full fire has NO --server-only.
  w.now += 5000;
  logDrained(w.home, "vibesquad", "rn-solid", TARGET_SHA, w.now);
  logDrained(w.home, "vibesquad", "rn-ui", TARGET_SHA, w.now);
  // Clear held work so readiness passes.
  w.now += 40 * 60_000; // past deadline
  const t2 = await w.loop.tick();
  assert.equal(t2.state, "firing");
  assert.equal(w.fireCalls.length, 1);
  assert.equal(w.fireCalls[0].args.includes("--server-only"), false, "full fire must NOT pass --server-only");
  assert.equal(w.syncCalls.length, 1, "already synced for same tip: no redundant re-sync at fire");
});

test("U3: runnerRestartNeeded(bootCommit, targetSha) === true drains leads, calls POST /drain/request, and fires full", async () => {
  const w = makeWorld({
    runnerCheck: () => ({ needed: true, failClosed: false, reason: "runner/server.mjs changed", changed: ["runner/server.mjs"], closureSize: 12 }),
  });
  createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: w.now,
    env: w.env,
    stamp: w.stamp,
  });

  const t1 = await w.loop.tick();
  assert.equal(t1.state, "draining");
  assert.ok(w.asks().length > 0);
  assert.ok(w.drainSetCalls.length > 0);
  assert.equal(readRestartRequest(w.home).mode, "full");

  w.now += 40 * 60_000;
  const t2 = await w.loop.tick();
  assert.equal(t2.state, "firing");
  assert.equal(w.fireCalls.length, 1);
  assert.equal(w.fireCalls[0].args.includes("--server-only"), false);
});

test("U3: explicit --needs runner-restart drains leads and fires full without running early sync", async () => {
  const w = makeWorld();
  createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart,runner-restart",
    urgent: true,
    now: w.now,
    env: w.env,
    stamp: w.stamp,
  });

  const t1 = await w.loop.tick();
  assert.equal(t1.state, "draining");
  assert.ok(w.asks().length > 0);
  assert.ok(w.drainSetCalls.length > 0);
  assert.equal(w.syncCalls.length, 0, "explicit runner-restart does not sync before drain");
  assert.equal(readRestartRequest(w.home).mode, "full");
});

// ---- 4. --force-full (request + CLI wiring + join behavior) ----

test("U3: --force-full forces full drain + POST /drain/request + full fire even when runner is unchanged", async () => {
  const w = makeWorld();
  const req = createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    forceFull: true,
    now: w.now,
    env: w.env,
    stamp: w.stamp,
  });
  assert.equal(req.forceFull, true);
  assert.match(formatRequestStatus(req, w.now), /force-full/);

  const t1 = await w.loop.tick();
  assert.equal(t1.state, "draining");
  assert.ok(w.asks().length > 0, "force-full asks leads to drain");
  assert.ok(w.drainSetCalls.length > 0, "force-full calls POST /drain/request");
  assert.equal(readRestartRequest(w.home).mode, "full");

  w.now += 40 * 60_000;
  const t2 = await w.loop.tick();
  assert.equal(t2.state, "firing");
  assert.equal(w.fireCalls.length, 1);
  assert.equal(w.fireCalls[0].args.includes("--server-only"), false);
});

test("U3: CLI `vs restart request --force-full` forwards forceFull to createRestartRequest", async () => {
  const home = tmp("vs-u3-cli-");
  const env = { ...process.env, VIBESQUAD_HOME: home };
  let captured = "";
  const origWrite = process.stdout.write;
  process.stdout.write = (s) => { captured += String(s); return true; };
  try {
    const code = await commandRestartRequest(
      { _: ["request", TARGET_SHA], needs: "server-restart", urgent: true, forceFull: true },
      { teams: TEAMS, env, hasOwnerProof: () => true, now: () => T0 },
    );
    assert.equal(code, 0);
  } finally {
    process.stdout.write = origWrite;
  }
  const saved = readRestartRequest(home);
  assert.equal(saved.forceFull, true);
  assert.match(captured, /force-full/);
});

test("U3: --force-full for same commit chains instead of joining an in-flight server-only request", async () => {
  const w = makeWorld();
  const first = createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: w.now,
    env: w.env,
    stamp: w.stamp,
  });
  await w.loop.tick();
  assert.equal(readRestartRequest(w.home).state, "firing");
  assert.equal(readRestartRequest(w.home).mode, "server-only");

  const second = createRestartRequest(w.home, {
    tip: TARGET_SHA,
    requestedBy: "owner",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    forceFull: true,
    now: w.now + 1000,
    env: w.env,
    stamp: w.stamp,
  });
  assert.equal(second.state, "chained");
  assert.equal(second.afterId, first.id);
  assert.equal(second.forceFull, true);
});

// ---- 5. Fail-closed & pre-upgrade requests + coverage matching ----

test("U3: missing bootCommit, closure error, and win32 all fail closed to full", async () => {
  // 5a. Missing bootCommit
  const wMissing = makeWorld({ health: { ok: true, pid: 4242 } });
  createRestartRequest(wMissing.home, { tip: TARGET_SHA, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, env: wMissing.env, stamp: wMissing.stamp });
  assert.equal((await wMissing.loop.tick()).state, "draining");
  assert.equal(readRestartRequest(wMissing.home).mode, "full");

  // 5b. Unreachable runner health (null)
  const wNull = makeWorld({ health: null });
  createRestartRequest(wNull.home, { tip: TARGET_SHA, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, env: wNull.env, stamp: wNull.stamp });
  assert.equal((await wNull.loop.tick()).state, "draining");
  assert.equal(readRestartRequest(wNull.home).mode, "full");

  // 5c. Closure error (throws)
  const wThrow = makeWorld({ runnerCheck: () => { throw new Error("git diff failed"); } });
  createRestartRequest(wThrow.home, { tip: TARGET_SHA, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, env: wThrow.env, stamp: wThrow.stamp });
  assert.equal((await wThrow.loop.tick()).state, "draining");
  assert.equal(readRestartRequest(wThrow.home).mode, "full");
  assert.match(readRestartRequest(wThrow.home).modeReason, /runnerRestartNeeded threw/);

  // 5d. win32 platform
  const wWin = makeWorld({ platform: "win32" });
  createRestartRequest(wWin.home, { tip: TARGET_SHA, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, env: wWin.env, stamp: wWin.stamp });
  assert.equal((await wWin.loop.tick()).state, "draining");
  assert.equal(readRestartRequest(wWin.home).mode, "full");
  assert.match(readRestartRequest(wWin.home).modeReason, /win32/);
});

test("U3: pre-upgrade request (no mode field) defaults to full and does NOT complete on a server-only record", async () => {
  const w = makeWorld({ stamp: { commit: TARGET_SHA } });
  // Write a pre-upgrade firing request with NO `mode` field directly to disk.
  const preUpgrade = {
    id: "rr-20261226190000-pre1",
    tip: TARGET_SHA,
    tips: [TARGET_SHA],
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    scope: "all",
    state: "firing",
    createdAt: new Date(T0).toISOString(),
    requestedAt: new Date(T0).toISOString(),
    firedAt: new Date(T0 + 1000).toISOString(),
    deadline: new Date(T0 + 30 * 60_000).toISOString(),
    asked: {},
    drained: {},
    gone: {},
    held: null,
    launch: { ok: true, at: new Date(T0 + 1100).toISOString() },
  };
  writeFileSync(requestPath(w.home), JSON.stringify({ version: 1, current: preUpgrade, history: [] }, null, 2));
  assert.equal(effectiveRequestMode(preUpgrade), "full");
  assert.equal(resultCoversRequest({ ok: true, mode: "server-only", serverRestarted: true, runnerRestarted: false }, preUpgrade), false);
  assert.equal(resultCoversRequest({ ok: true, mode: "full", serverRestarted: true, runnerRestarted: true }, preUpgrade), true);

  // 1) An unbound manual server-only record must NOT match or complete the pre-upgrade full request.
  w.now = T0 + 3000;
  writeRestartRecord(w.home, "restart-2026-12-26T19-00-02-000Z.json", {
    ok: true,
    mode: "server-only",
    serverRestarted: true,
    runnerRestarted: false,
    startedAt: new Date(T0 + 1500).toISOString(),
    finishedAt: new Date(T0 + 2500).toISOString(),
  });
  const t1 = await w.loop.tick();
  assert.equal(t1.state, "firing", "unbound server-only record must be ignored by full request");

  // 2) A requestId-bound server-only record must NOT mark the pre-upgrade full request done (aborts with coverage error).
  w.now = T0 + 5000;
  writeRestartRecord(w.home, "restart-2026-12-26T19-00-04-000Z.json", {
    ok: true,
    requestId: preUpgrade.id,
    mode: "server-only",
    serverRestarted: true,
    runnerRestarted: false,
    startedAt: new Date(T0 + 3500).toISOString(),
    finishedAt: new Date(T0 + 4500).toISOString(),
  });
  const t2 = await w.loop.tick();
  assert.equal(t2.state, "aborted", "requestId-bound server-only record must NOT complete a full request");
  assert.match(readRestartRequest(w.home).abortReason, /does not cover full restart/);
});

test("U3: server-only request completes if U1 promoted it to full (coversServer === true)", async () => {
  const w = makeWorld();
  const req = createRestartRequest(w.home, { tip: TARGET_SHA, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: w.now, env: w.env, stamp: w.stamp });
  await w.loop.tick();
  assert.equal(readRestartRequest(w.home).state, "firing");

  w.now += 3000;
  writeRestartRecord(w.home, "restart-2026-12-26T19-00-02-000Z.json", {
    ok: true,
    requestId: req.id,
    mode: "full",
    promotedFrom: "server-only",
    serverRestarted: true,
    runnerRestarted: true,
    startedAt: new Date(T0 + 500).toISOString(),
    finishedAt: new Date(T0 + 2500).toISOString(),
  });
  const t2 = await w.loop.tick();
  assert.equal(t2.state, "done");
  assert.equal(readRestartRequest(w.home).result.mode, "full");
});

// ---- 6. Solid465 U1 L3: chained successor defers/retries cleanly when sync.lock is briefly held ----

test("U3 (Solid465 U1 L3): chained successor defers cleanly on transient sync.lock contention instead of aborting", async () => {
  let syncAttempt = 0;
  const w = makeWorld({
    syncFn: async (req) => {
      syncAttempt++;
      w.syncCalls.push(req.tip);
      if (syncAttempt === 1) {
        w.stamp = { commit: TARGET_SHA };
        return {
          ok: true,
          commit: TARGET_SHA,
          baseSha: BASE_SHA,
          targetSha: TARGET_SHA,
          built: false,
          pending: { "server-restart": [{ commit: TARGET_SHA }], "runner-restart": [] },
        };
      }
      if (syncAttempt === 2) {
        // Simulate parent's --server-only bounce still briefly holding sync.lock.
        return { ok: false, reason: "refused: another sync holds the runtime lock (sync.lock held by pid 4242)" };
      }
      w.stamp = { commit: TARGET_SHA_2 };
      return {
        ok: true,
        commit: TARGET_SHA_2,
        baseSha: TARGET_SHA,
        targetSha: TARGET_SHA_2,
        built: false,
        pending: { "server-restart": [{ commit: TARGET_SHA_2 }], "runner-restart": [] },
      };
    },
  });

  assert.equal(isSyncLockContention("refused: another sync holds the runtime lock (timeout)"), true);
  assert.equal(isSyncLockContention("Timed out after 15000ms waiting for lock /home/u/.vibesquad/runtime/sync.lock (held by pid 1234)"), true);
  assert.equal(isSyncLockContention("sync.lock busy"), true);
  assert.equal(isSyncLockContention("refused: dirty working tree"), false);
  assert.equal(isSyncLockContention("EACCES: permission denied, open '/home/u/.vibesquad/runtime/sync.lock'"), false);
  assert.equal(isSyncLockContention("no runtime dir for sync.lock"), false);

  const first = createRestartRequest(w.home, { tip: TARGET_SHA, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: w.now, env: w.env, stamp: w.stamp });
  await w.loop.tick();
  assert.equal(readRestartRequest(w.home).state, "firing");

  // Chain a second urgent request while parent is firing.
  const next = createRestartRequest(w.home, { tip: TARGET_SHA_2, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: w.now + 500, env: w.env, stamp: w.stamp });
  assert.equal(next.state, "chained");

  // Complete parent -> promotes next to current (requested).
  w.now += 2000;
  writeRestartRecord(w.home, "restart-2026-12-26T19-00-02-000Z.json", {
    ok: true,
    requestId: first.id,
    mode: "server-only",
    serverRestarted: true,
    runnerRestarted: false,
    startedAt: new Date(T0 + 500).toISOString(),
    finishedAt: new Date(T0 + 1500).toISOString(),
  });
  await w.loop.tick();
  assert.equal(readRestartRequest(w.home).id, next.id);
  assert.equal(readRestartRequest(w.home).state, "requested");

  // Next tick hits sync.lock contention -> MUST defer cleanly, NOT abort!
  w.now += 1000;
  const deferred = await w.loop.tick();
  assert.equal(deferred.deferred, "sync-lock");
  assert.equal(deferred.state, "requested");
  assert.equal(readRestartRequest(w.home).state, "requested");
  assert.equal(readRestartRequest(w.home).syncLockDefers, 1);

  // Following tick succeeds -> fires --server-only for TARGET_SHA_2!
  w.now += 2000;
  const fired = await w.loop.tick();
  assert.equal(fired.state, "firing");
  assert.equal(w.fireCalls.length, 2);
  assert.deepEqual(w.fireCalls[1].args, ["--server-only", "--requester", "rn-ove", "--request-id", next.id, "--expected-commit", TARGET_SHA_2]);
  assert.equal(readRestartRequest(w.home).syncLockDefers, undefined);
});

// ---- 7. Direct unit tests for evaluateServerOnlyEligibility ----

test("U3: evaluateServerOnlyEligibility fails closed on corrupt live-needs.json or non-empty live-needs pending", () => {
  const rt = tmp("vs-u3-elig-");
  writeFileSync(path.join(rt, "live-needs.json"), "{not-json", "utf8");
  const r1 = evaluateServerOnlyEligibility({
    req: { tip: TARGET_SHA, needs: "server-restart" },
    runnerHealth: { bootCommit: BASE_SHA },
    stamp: { commit: TARGET_SHA },
    runtimeDir: rt,
    platform: "linux",
    runnerCheck: () => ({ needed: false }),
  });
  assert.equal(r1.eligible, false);
  assert.match(r1.reason, /live-needs\.json/);

  writeFileSync(path.join(rt, "live-needs.json"), JSON.stringify({ pending: { "runner-restart": [{ commit: TARGET_SHA }] } }), "utf8");
  const r2 = evaluateServerOnlyEligibility({
    req: { tip: TARGET_SHA, needs: "server-restart" },
    runnerHealth: { bootCommit: BASE_SHA },
    stamp: { commit: TARGET_SHA },
    runtimeDir: rt,
    platform: "linux",
    runnerCheck: () => ({ needed: false }),
  });
  assert.equal(r2.eligible, false);
  assert.match(r2.reason, /pending\["runner-restart"\]/);
});

test("U3: server-only fast path still respects active conference/suite hold before firing", async () => {
  const home = tmp("vs-u3-hold-");
  const runtimeDir = tmp("vs-u3-hold-rt-");
  const env = { ...process.env, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtimeDir };
  let nowMs = T0;
  let curStamp = { commit: BASE_SHA };
  let activeConfs = [{ roundId: "conf-1", topic: "design", team: "vibesquad", lane: "solid" }];
  const fireCalls = [];
  const drainSetCalls = [];
  const vsCalls = [];

  const loop = createRestartRequestLoop({
    home,
    env,
    platform: "linux",
    now: () => nowMs,
    teams: () => TEAMS,
    asleepTeams: () => [],
    listAgents: async () => [leadAgent("rn-ove", "vibesquad"), leadAgent("rn-solid", "solid")],
    heldList: async () => null,
    runnerHealth: async () => ({ ok: true, pid: 4242, bootCommit: BASE_SHA }),
    runnerCheck: () => ({ needed: false, failClosed: false, reason: "no runner files changed", changed: [], closureSize: 12 }),
    stampOf: () => curStamp,
    sync: async () => {
      curStamp = { commit: TARGET_SHA };
      return { ok: true, commit: TARGET_SHA, baseSha: BASE_SHA, targetSha: TARGET_SHA, built: false, pending: { "server-restart": [{ commit: TARGET_SHA }], "runner-restart": [] } };
    },
    runVs: async (args) => { vsCalls.push(args); return { ok: true, out: "" }; },
    fire: async (req) => { fireCalls.push(fireArgs(req)); return { ok: true, out: "launched" }; },
    drain: {
      set: async (req) => { drainSetCalls.push(req.id); return { ok: true }; },
      clear: async () => ({ ok: true }),
    },
    conferencesOf: () => activeConfs,
  });

  const req = createRestartRequest(home, { tip: TARGET_SHA, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: nowMs, env, stamp: curStamp });
  const t1 = await loop.tick();
  assert.equal(t1.state, "ready", "held in ready while conference is active");
  assert.equal(fireCalls.length, 0, "must not fire while conference hold is active");
  assert.equal(drainSetCalls.length, 0, "0 POST /drain/request");
  assert.equal(vsCalls.filter((c) => c[0] === "send").length, 0, "0 lead drain asks");
  assert.equal(readRestartRequest(home).mode, "server-only");

  // Once conference ends, next tick fires --server-only immediately.
  activeConfs = [];
  nowMs += 2000;
  const t2 = await loop.tick();
  assert.equal(t2.state, "firing");
  assert.equal(fireCalls.length, 1);
  assert.deepEqual(fireCalls[0], ["--server-only", "--requester", "rn-ove", "--request-id", req.id, "--expected-commit", TARGET_SHA]);
});

test("U3 (Solid467 L1): formatRequestStatus says sync-runtime runs before drain/classification", () => {
  const status = formatRequestStatus({
    id: "req-l1",
    state: "requested",
    tip: TARGET_SHA,
    requestedBy: "rn-ove",
    needs: "build, server-restart",
  });
  assert.match(status, /needs build: sync-runtime \(build if stale\) runs before drain\/classification/);
  assert.doesNotMatch(status, /right before the fire/);
});
