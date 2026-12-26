import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  createRestartRequest,
  finishRequest,
  formatRequestStatus,
  readRestartRequest,
  requestPath,
} from "../server/restart-request.mjs";
import { detectRunnerState, readRunnerLockState } from "../server/restart-coord.mjs";
import { localTokenPath } from "../server/local-token.mjs";
import { GUARD_OUTCOME_PREFIX, STARTED_LINE } from "../scripts/restart-runtime.mjs";
import {
  commandRestart,
  commandRestartRequest,
  confirmRestartStarted,
  RESTART_GUARD_PREFIX,
  RESTART_STARTED_LINE,
} from "../cli/vs.mjs";

const tmpDirs = [];
const tmp = (prefix = "vs-s5-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "solid" }] }];
const T0 = Date.parse("2026-12-26T18:00:00.000Z");

async function capIO(fn) {
  const out = [];
  const err = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (s) => { out.push(String(s)); return true; };
  process.stderr.write = (s) => { err.push(String(s)); return true; };
  let ret;
  try { ret = await fn(); } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { ret, out: out.join(""), err: err.join("") };
}

// ---- Gate #5 static invariants --------------------------------------------------------------------------------------

test("S5 Gate #5: restart-request.mjs sets state = 'done' | 'aborted' ONLY inside finishRequest()", () => {
  const src = readFileSync(path.resolve(import.meta.dirname, "..", "server", "restart-request.mjs"), "utf8");
  const lines = src.split(/\r?\n/);
  const fnStart = lines.findIndex((l) => /^export function finishRequest\b/.test(l));
  assert.ok(fnStart >= 0, "finishRequest must be exported");
  // Find the closing brace of finishRequest at column 0.
  let fnEnd = -1;
  for (let i = fnStart + 1; i < lines.length; i++) {
    if (/^\}/.test(lines[i])) { fnEnd = i; break; }
  }
  assert.ok(fnEnd > fnStart, "finishRequest closing brace found");

  const terminalWrites = [];
  for (let i = 0; i < lines.length; i++) {
    if (/\.state\s*=\s*["'](done|aborted)["']/.test(lines[i])) {
      terminalWrites.push({ line: i + 1, text: lines[i].trim(), inside: i >= fnStart && i <= fnEnd });
    }
  }
  assert.equal(terminalWrites.length, 2, `expected exactly 2 terminal state assignments (done + aborted), got: ${JSON.stringify(terminalWrites)}`);
  assert.ok(terminalWrites.every((w) => w.inside), `all terminal state writes must be inside finishRequest(): ${JSON.stringify(terminalWrites)}`);
  assert.equal(/\bfunction abort\s*\(/.test(src), false, "legacy abort() helper must be deleted");
});

test("S5 Gate #5 & #4: commandRestartRequest uses formatRequestStatus() with no hardcoded mode prose; cli/vs.mjs has 0 drainGuard() calls", () => {
  const src = readFileSync(path.resolve(import.meta.dirname, "..", "cli", "vs.mjs"), "utf8");
  assert.equal(/\bdrainGuard\s*\(/.test(src), false, "cli/vs.mjs must have 0 calls to drainGuard()");
  const start = src.indexOf("export async function commandRestartRequest(");
  const end = src.indexOf("export async function commandRestart(", start);
  assert.ok(start > 0 && end > start);
  const body = src.slice(start, end);
  assert.ok(body.includes("rr.formatRequestStatus("), "commandRestartRequest must format replies via rr.formatRequestStatus()");
  assert.equal(body.includes("draining NOW"), false, "no hardcoded 'draining NOW' prose");
  assert.equal(body.includes("folded into active drain"), false, "no hardcoded 'folded into active drain' prose");
  assert.equal(body.includes("updated: folded into the queued request"), false, "no hardcoded 'updated: folded into' prose");
});

// ---- S5 part 1: finishRequest() invariants --------------------------------------------------------------------------

test("S5 (RC2): finishRequest() never persists done without a valid successful result record", () => {
  const doc = { version: 1, current: null, history: [], lastSuccessfulFinishedAt: undefined };
  const makeReq = () => ({
    id: "rr-test-nores",
    tip: "abc1234",
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    state: "firing",
    createdAt: new Date(T0).toISOString(),
    firedAt: new Date(T0 + 1000).toISOString(),
    asked: {},
    drained: {},
    gone: {},
  });

  for (const badResult of [null, undefined, {}, { ok: false, file: "/x/restart-1.json" }]) {
    const req = makeReq();
    doc.current = req;
    const res = finishRequest(doc, req, { state: "done", result: badResult }, { now: T0 + 2000 });
    assert.equal(req.state, "aborted", `must not persist done for result=${JSON.stringify(badResult)}`);
    assert.match(req.abortReason, /without a successful result record/);
    assert.equal(res.successor, null);
    assert.ok(req.notifiedAt, "notifyClosed still ran");
  }
});

test("S5 (RC2): finishRequest() blocks done when reconcileFailed is true, runs stamp/work verification, and atomically promotes req.next", () => {
  const tip = "1111111222222233333333444444445555555566";
  const nextReq = {
    id: "rr-next-1",
    tip: "bbbbbbb",
    tips: ["bbbbbbb"],
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    scope: "all",
    state: "chained",
    afterId: "rr-cur-1",
    createdAt: new Date(T0 + 5000).toISOString(),
    deadlineMin: 30,
    asked: {},
    drained: {},
    gone: {},
  };
  const makeCur = () => ({
    id: "rr-cur-1",
    tip,
    tips: [tip],
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    state: "firing",
    createdAt: new Date(T0).toISOString(),
    firedAt: new Date(T0 + 1000).toISOString(),
    asked: {},
    drained: {},
    gone: {},
    next: structuredClone(nextReq),
  });
  const okResult = { ok: true, file: "/tmp/restart-2026.json", finishedAt: new Date(T0 + 10_000).toISOString() };

  // 1. reconcileFailed blocks transition to done completely
  const reqBlocked = makeCur();
  const docBlocked = { version: 1, current: reqBlocked, history: [] };
  const blocked = finishRequest(docBlocked, reqBlocked, { state: "done", result: okResult }, { now: T0 + 10_000, stamp: { commit: tip }, reconcileFailed: true });
  assert.equal(blocked.blocked, "reconcile-failed");
  assert.equal(reqBlocked.state, "firing", "state unchanged when commitment reconcile failed");
  assert.equal(reqBlocked.notifiedAt, undefined);

  // 2. stamp mismatch turns done into aborted (degraded) and cancels req.next
  const reqBadStamp = makeCur();
  const docBadStamp = { version: 1, current: reqBadStamp, history: [] };
  const badStampRes = finishRequest(docBadStamp, reqBadStamp, { state: "done", result: okResult }, { now: T0 + 10_000, stamp: { commit: "deadbeef00000000000000000000000000000000" } });
  assert.equal(reqBadStamp.state, "aborted");
  assert.equal(reqBadStamp.result.degraded, true);
  assert.match(reqBadStamp.abortReason, /build-stamp mismatch/);
  assert.equal(reqBadStamp.next.state, "aborted", "chained successor cancelled when parent aborts");
  assert.equal(badStampRes.successor, null);
  assert.equal(docBadStamp.current, reqBadStamp);

  // 3. valid done populates result, sets lastSuccessfulFinishedAt, promotes req.next, and emits notifyClosed actions
  const reqOk = makeCur();
  const docOk = { version: 1, current: reqOk, history: [] };
  const fin = finishRequest(docOk, reqOk, { state: "done", result: okResult }, { now: T0 + 10_000, stamp: { commit: tip } });
  assert.equal(reqOk.state, "done");
  assert.equal(reqOk.result.ok, true);
  assert.equal(reqOk.result.file, "/tmp/restart-2026.json");
  assert.equal(docOk.lastSuccessfulFinishedAt, okResult.finishedAt);
  assert.ok(fin.successor, "successor promoted");
  assert.equal(docOk.current.id, "rr-next-1");
  assert.equal(docOk.current.state, "queued", "cooldown applied to promoted successor");
  assert.equal(docOk.current.previousResult, "/tmp/restart-2026.json");
  assert.equal(docOk.history[0].id, "rr-cur-1");
  assert.ok(reqOk.notifiedAt);
  assert.ok(fin.actions.some((a) => a.kind === "log" && /restart-done/.test(a.text)));
});

// ---- S5 part 2: commandRestartRequest() single formatter ------------------------------------------------------------

test("S5 (RC7): commandRestartRequest formats joined firing request truthfully via formatRequestStatus (no contradictory prose)", async () => {
  const home = tmp("vs-s5-cli-");
  const env = { VIBESQUAD_HOME: home };
  const opts = { teams: TEAMS, env, hasOwnerProof: () => true, now: () => T0 };

  createRestartRequest(home, { tip: "abc1234def", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, stamp: null });
  const doc = JSON.parse(readFileSync(requestPath(home), "utf8"));
  doc.current.state = "firing";
  doc.current.firedAt = new Date(T0 + 5000).toISOString();
  writeFileSync(requestPath(home), JSON.stringify(doc));

  // Same tip joins the in-flight firing request: CLI output must report `firing`, never "folded into active drain".
  const joined = await capIO(() => commandRestartRequest({ _: ["request", "abc1234def"], needs: "server-restart" }, opts));
  assert.equal(joined.ret, 0);
  assert.match(joined.out, /restart request rr-\S+: firing \(tip abc1234def,/);
  assert.doesNotMatch(joined.out, /folded into active drain|draining NOW/);

  // Extend on an open draining request formats via formatRequestStatus too.
  const home2 = tmp("vs-s5-ext-");
  createRestartRequest(home2, { tip: "abc1234def", requestedBy: "owner", team: "vibesquad", lane: "vibesquad", urgent: true, now: T0, stamp: null });
  const ext = await capIO(() => commandRestartRequest({ _: ["extend", "15"] }, { ...opts, env: { VIBESQUAD_HOME: home2 } }));
  assert.equal(ext.ret, 0);
  assert.equal(ext.out, `${formatRequestStatus(readRestartRequest(home2), T0)}\n`);
});

// ---- S4 review follow-up M1: direct CLI `vs restart` waits past guard and exits non-zero on drainGuard refusal ------

test("S4 M1: RESTART_GUARD_PREFIX mirrors GUARD_OUTCOME_PREFIX and confirmRestartStarted waits past guard when waitForGuard=true", async () => {
  assert.equal(RESTART_STARTED_LINE, STARTED_LINE);
  assert.equal(RESTART_GUARD_PREFIX, GUARD_OUTCOME_PREFIX);

  const dir = tmp("vs-s5-guard-");
  const log = path.join(dir, "restart.log");
  let t = 0;
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };

  // 1. Guard refused in child -> returns { status: "refused", ... } even though STARTED_LINE was already written
  writeFileSync(log, `[x] ${STARTED_LINE} (pid 5)\n${GUARD_OUTCOME_PREFIX}${JSON.stringify({ ok: false, reason: "drain-guard", message: "vs restart: refused: pending lead rn-godot" })}\n`);
  const refused = await confirmRestartStarted(log, 5, { waitForGuard: true, alive: () => false, ...clock });
  assert.deepEqual(refused, { status: "refused", reason: "drain-guard", message: "vs restart: refused: pending lead rn-godot", resultFile: null });

  // 2. Guard passes asynchronously after STARTED_LINE -> waits until guard ok:true arrives
  writeFileSync(log, `[x] ${STARTED_LINE} (pid 5)\n`);
  let polls = 0;
  const passed = await confirmRestartStarted(log, 5, {
    waitForGuard: true,
    alive: () => true,
    now: clock.now,
    sleep: async (ms) => {
      t += ms;
      if (++polls === 2) writeFileSync(log, `${GUARD_OUTCOME_PREFIX}${JSON.stringify({ ok: true })}\n`, { flag: "a" });
    },
  });
  assert.equal(passed, "started");
  assert.equal(polls, 2, "waited past STARTED_LINE for guard outcome");

  // 3. Slow detect() past timeoutMs after STARTED_LINE -> does not hang, returns distinct "guard_pending" (Solid457 M1)
  writeFileSync(log, `[x] ${STARTED_LINE} (pid 5)\n`);
  const slow = await confirmRestartStarted(log, 5, { waitForGuard: true, alive: () => true, timeoutMs: 500, ...clock });
  assert.equal(slow, "guard_pending");
});

test("S4 M1: commandRestart throws refusal (non-zero, no 'restart launched', no duplicate launchFailed record) when guard refuses", async () => {
  const home = tmp("vs-s5-cli-refuse-");
  const env = { VIBESQUAD_HOME: home };
  const base = { env, teams: TEAMS, hasOwnerProof: () => true };

  // Refused by drainGuard in detached child
  const refuseMsg = "vs restart: refused: the last restart deferred 5 min ago on background work";
  const outRefused = [];
  const origOut = process.stdout.write;
  process.stdout.write = (s) => { outRefused.push(String(s)); return true; };
  try {
    await assert.rejects(
      () => commandRestart({}, {
        ...base,
        spawnFn: () => 4321,
        confirmStart: async () => ({ status: "refused", reason: "drain-guard", message: refuseMsg, resultFile: null }),
      }),
      /vs restart: refused: the last restart deferred 5 min ago/,
    );
  } finally {
    process.stdout.write = origOut;
  }
  assert.equal(/restart launched \(pid \d+\)/.test(outRefused.join("")), false, "must NOT print 'restart launched' when guard refused");
  const files = readdirSync(home).filter((f) => /^restart-.*\.json$/.test(f));
  assert.equal(files.length, 0, "must NOT write a duplicate launchFailed restart-*.json when child wrote its own refusal");

  // Real detached child via actual `node cli/vs.mjs restart` against a home with an active un-drained deferral:
  // verifies real non-zero exit code, refusal on stderr, zero 'restart launched' on stdout, and single result record.
  const e2eHome = tmp("vs-s5-e2e-refuse-");
  const e2eConfigDir = tmp("vs-s5-e2e-cfg-");
  const e2eXdg = tmp("vs-s5-e2e-xdg-");
  const e2ePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(p));
    });
  });
  const tokPath = localTokenPath(e2eHome);
  mkdirSync(path.dirname(tokPath), { recursive: true });
  writeFileSync(tokPath, "a".repeat(64));
  const defAt = new Date(Date.now() - 2 * 60_000).toISOString();
  writeFileSync(
    path.join(e2eHome, `restart-${defAt.replace(/[:.]/g, "-")}.json`),
    JSON.stringify({
      startedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      finishedAt: defAt,
      dryRun: false,
      ok: false,
      errors: [],
      deferred: {
        held: 1,
        heldAgents: ["rn-w1"],
        running: 0,
        leads: [{ team: "vibesquad", lane: "solid", leadId: "rn-lead-solid", leadTitle: "Solid1", heldAgents: ["rn-w1"], ask: "x" }],
        unresolved: [],
      },
    }),
  );
  // Isolate from live port 4180, live systemd unit, and live desktop/user bus so this test can never touch the live service.
  const cleanEnv = {
    ...process.env,
    VIBESQUAD_HOME: e2eHome,
    VIBESQUAD_PORT: String(e2ePort),
    VIBESQUAD_SYSTEMD_UNIT: "off",
    VIBESQUAD_DESKTOP_CONFIG_DIR: e2eConfigDir,
    XDG_RUNTIME_DIR: e2eXdg,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(e2eXdg, "bus")}`,
  };
  for (const k of ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_ORD", "VS_PROFILE"]) delete cleanEnv[k];
  const cliPath = path.resolve(import.meta.dirname, "..", "cli", "vs.mjs");
  const cliRes = spawnSync(process.execPath, [cliPath, "restart"], { env: cleanEnv, encoding: "utf8", timeout: 15_000 });
  assert.notEqual(cliRes.status, 0, `CLI must exit non-zero when drainGuard refuses; stdout=${cliRes.stdout} stderr=${cliRes.stderr}`);
  assert.match(cliRes.stderr, /vs restart: refused: the last restart deferred/);
  assert.equal(cliRes.stdout.includes("restart launched"), false, `CLI must not print 'restart launched' on refusal; got stdout=${cliRes.stdout}`);
  const e2eRecords = readdirSync(e2eHome).filter((f) => /^restart-.*\.json$/.test(f)).map((f) => JSON.parse(readFileSync(path.join(e2eHome, f), "utf8")));
  assert.ok(e2eRecords.some((r) => r.drainGuardRefused), "child wrote its drainGuardRefused record");
  assert.equal(e2eRecords.some((r) => r.launchFailed), false, "CLI did not write a duplicate launchFailed record");
});

// ---- S4 review follow-up L1: missing/invalid startedAt in runner.lock fails closed as wedged ------------------------

test("S4 L1: readRunnerLockState and detectRunnerState treat missing or non-finite startedAt as wedged (fail closed)", async () => {
  const now = 1_700_000_000_000;
  const pid = 8888;
  const alive = (p) => p === pid;
  const procInfo = (p) => (p === pid ? { pid, ppid: 1, cmd: "node runner/server.mjs" } : null);

  for (const badLock of [
    { pid },
    { pid, startedAt: null },
    { pid, startedAt: "not-a-number" },
    { pid, startedAt: 0 },
    { pid, startedAt: -5000 },
  ]) {
    const home = tmp("vs-s5-l1-");
    writeFileSync(path.join(home, "runner.lock"), JSON.stringify(badLock));
    const lockState = readRunnerLockState(home, { alive, procInfo, now });
    assert.ok(lockState, `lockState returned for ${JSON.stringify(badLock)}`);
    assert.equal(lockState.alive, true);
    assert.equal(lockState.startedAt, null);
    assert.equal(lockState.booting, false, `must not treat ${JSON.stringify(badLock)} as booting forever`);
    assert.equal(lockState.wedged, true, `must fail closed as wedged for ${JSON.stringify(badLock)}`);

    const det = await detectRunnerState(home, { alive, procInfo, now });
    assert.equal(det.state, "wedged");
    assert.equal(det.present, true);
    assert.equal(det.booting, false);
    assert.equal(det.wedged, true);
    assert.equal(det.lockPid, pid);
    assert.equal(det.lockStartedAt, null);
  }
});
