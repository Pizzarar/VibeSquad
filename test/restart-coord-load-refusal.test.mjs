// idea-3893: a clear refusal when server/restart-coord.mjs fails to load or lacks a required export (vs restart,
// vs restart --dry-run, vs restart request and the request loop). Harness modeled on test/calm-restarts-s4.test.mjs miniWorld.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import * as coordMod from "../server/restart-coord.mjs";
import { coordLoadRefusal, needsDrainGuard, parseArgs, restartRuntime } from "../scripts/restart-runtime.mjs";
import { confirmRestartStarted } from "../cli/vs.mjs";
import { createRestartRequest, createRestartRequestLoop, readRestartRequest, REQUEST_FILE, restartRefusalLine, runVsAsync, stepRequest } from "../server/restart-request.mjs";

const tmpDirs = [];
const tmp = (prefix) => { const d = mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
test.after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

const EFI_TEAMS = [{ id: "efi", name: "EFI", hub: "efi", lanes: [{ id: "godot" }, { id: "ui" }] }];
const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const iso = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();
const LEADS = [{ team: "efi", lane: "godot", leadId: "rn-lead-godot", leadTitle: "God1", heldAgents: ["rn-w1"], ask: "x" }];

/** A world whose old runner is gone (runner.json names dead pid 2001, no /health): the restart itself would go on. */
async function deadWorld({ heldWork = {}, extraAlive = [], leads = LEADS, deferral = false } = {}) {
  const root = tmp("vs-3893-");
  const home = path.join(root, "runner");
  const configDir = path.join(root, "config");
  const outDir = path.join(root, "vs");
  mkdirSync(home, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const runnerPid = 2001;
  const serverPid = 3001;
  const newRunnerPid = 2002;
  const alive = new Set([serverPid, ...extraAlive]);
  const calls = [];
  const servers = [];
  writeFileSync(path.join(home, "runner.json"), JSON.stringify({ pid: runnerPid, port: 1, startedAt: NOW - 60_000, lockStartedAt: NOW - 60_000 }));
  writeFileSync(path.join(home, "token"), "tok-old");

  const startRunnerSrv = async (pid, tok) => {
    const srv = http.createServer((req, res) => {
      const json = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
      if (req.headers.authorization !== `Bearer ${tok}`) return json(401, { error: "unauthorized" });
      const url = req.url.split("?")[0];
      calls.push(`${req.method} ${url}`);
      if (url === "/health") return json(200, { ok: true, running: 0, held: 0, heldAgents: [], heldWork: {}, pid, hash: "new-hash" });
      if (url === "/agents") return json(200, { agents: [] });
      if (url === "/drain") return json(200, { ok: true, cleared: true });
      return json(404, { error: "not found" });
    });
    const port = await listen(srv);
    servers.push(srv);
    const lockAt = NOW - 1_000;
    writeFileSync(path.join(home, "runner.lock"), JSON.stringify({ pid, startedAt: lockAt }));
    writeFileSync(path.join(home, "runner.json"), JSON.stringify({ pid, port, startedAt: lockAt, lockStartedAt: lockAt }));
    writeFileSync(path.join(home, "token"), tok);
  };
  let serverSrv = null;
  let serverPort = 0;
  const startServerSrv = async (port = 0) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/api/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }
      res.writeHead(404); res.end();
    });
    serverPort = await listen(srv, port);
    serverSrv = srv;
    servers.push(srv);
    alive.add(serverPid);
  };
  await startServerSrv();
  if (deferral) {
    const defAt = iso(5);
    writeFileSync(path.join(outDir, `restart-${defAt.replace(/[:.]/g, "-")}.json`), JSON.stringify({
      startedAt: iso(6), finishedAt: defAt, dryRun: false, ok: false, errors: [],
      deferred: { held: 1, heldAgents: leads.flatMap((l) => l.heldAgents), heldWork, running: 0, leads, unresolved: [] },
    }));
  }
  let curNow = NOW;
  const deps = {
    now: () => curNow,
    sleep: async (ms) => { curNow += ms; await new Promise((r) => setTimeout(r, 1)); },
    pidAlive: (pid) => alive.has(pid),
    procEnv: (pid) => (pid === serverPid ? { VIBESQUAD_HOME: outDir } : null),
    procInfo: (pid) => (!alive.has(pid) ? null : { pid, ppid: 1, cmd: pid === serverPid ? "node server/serve.mjs" : pid === runnerPid || pid === newRunnerPid ? "node runner/server.mjs" : "bash -c npm test" }),
    listenerPid: () => (serverSrv?.listening ? serverPid : null),
    termGracefully: (pid) => { if (pid === serverPid) { alive.delete(serverPid); close(serverSrv); } },
    killHard: (pid) => { alive.delete(pid); },
    spawnDetached: (_cmd, args) => {
      if (args.some((a) => /serve\.mjs/.test(a))) {
        startServerSrv(serverPort).then(async () => { alive.add(newRunnerPid); await startRunnerSrv(newRunnerPid, "tok-new"); });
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
  const run = (extra = {}, logs = [], over = {}) => restartRuntime(
    { ...parseArgs(["--stop-timeout", "2", "--wait-timeout", "5", "--no-resume"]), home, port: serverPort, configDir, outDir, runtimeDir: root, node: process.execPath, teams: EFI_TEAMS, ...extra },
    { ...deps, ...over }, env, (l) => logs.push(l),
  );
  const cleanup = async () => { for (const s of servers) if (s.listening) await close(s); };
  return { home, outDir, alive, calls, deps, run, cleanup, runnerPid };
}

const guardLines = (logs) => logs.filter((l) => l.includes("restart-runtime guard: ")).map((l) => JSON.parse(l.slice(l.indexOf("restart-runtime guard: ") + 23)));

test("idea-3893: restart-coord fails to load: clear refusal, guard outcome for the CLI, nothing touched", async () => {
  const w = await deadWorld();
  try {
    const logs = [];
    const boom = async () => { throw new SyntaxError("Unexpected token '}' in restart-coord.mjs"); };
    const r = await w.run({}, logs, { coord: boom, coordFallback: boom });
    assert.equal(r.ok, false);
    assert.match(r.errors[0], /^vs restart: refused: restart-coord failed to load \(Unexpected token '\}' in restart-coord\.mjs\)/);
    assert.match(r.errors[0], /Repair .*server[\\/]restart-coord\.mjs/);
    assert.match(r.errors[0], /--kill-background is owner-only/);
    assert.equal(r.errors.length, 1);
    const g = guardLines(logs);
    assert.equal(g.length, 1);
    assert.equal(g[0].reason, "coord-load-failed");
    assert.equal(g[0].message, r.errors[0]);
    assert.ok(!r.steps.some((s) => s.step === "marker touched"));
    assert.equal(existsSync(path.join(w.outDir, "restart-runtime.lock")), false);

    // --kill-background does not get past it either (detection needs restart-coord).
    const r2 = await w.run({ killBackground: true }, [], { coord: boom, coordFallback: boom });
    assert.equal(r2.ok, false);
    assert.match(r2.errors[0], /restart-coord failed to load/);

    // d.coord fails but the fallback loads: no refusal from the load check.
    const logs3 = [];
    const r3 = await w.run({}, logs3, { coord: boom, coordFallback: async () => coordMod });
    assert.ok(!String(r3.errors[0] ?? "").includes("restart-coord failed to load"), JSON.stringify(r3.errors));
    assert.deepEqual(guardLines(logs3)[0], { ok: true });
  } finally { await w.cleanup(); }
});

test("idea-3893 (Solid928 M2): --dry-run with a restart-coord syntax error goes through the coord-load refusal (no throw, no plan)", async () => {
  const w = await deadWorld();
  try {
    const logs = [];
    const boom = async () => { throw new SyntaxError("Unexpected token '}' in restart-coord.mjs"); };
    const r = await w.run({ dryRun: true }, logs, { coord: boom, coordFallback: boom });
    assert.equal(r.ok, false);
    assert.equal(r.plan, undefined);
    assert.match(r.errors[0], /^vs restart: refused: restart-coord failed to load \(Unexpected token '\}' in restart-coord\.mjs\)/);
    assert.match(r.errors[0], /npm run sync-runtime from the VibeSquad source checkout/);
    assert.ok(logs.some((l) => l === r.errors[0]), "the refusal is printed");
    assert.ok(r.steps.some((s) => s.step === "refused: restart-coord failed to load"));
    // A loadable restart-coord still plans as before.
    const ok = await w.run({ dryRun: true }, [], { coord: async () => coordMod, coordFallback: async () => coordMod });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
    assert.ok(ok.plan);
  } finally { await w.cleanup(); }
});

test("idea-4075: --dry-run uses the preflight's validated runner detector without reloading it", async () => {
  const w = await deadWorld();
  try {
    let loaded = false;
    const boom = async () => { throw new SyntaxError("restart-coord became unavailable"); };
    const coord = async () => {
      if (loaded) return boom();
      loaded = true;
      return coordMod;
    };
    const r = await w.run({ dryRun: true }, [], { coord, coordFallback: boom });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.plan.detected.runner.state, "absent");
    assert.equal(existsSync(path.join(w.outDir, "restart-runtime.lock")), false);
  } finally { await w.cleanup(); }
});

test("idea-4095: server-only coord-load refusals explain that runner detection is unavailable", async () => {
  const w = await deadWorld();
  try {
    const boom = async () => { throw new SyntaxError("restart-coord syntax error"); };
    for (const dryRun of [false, true]) {
      const logs = [];
      const r = await w.run({ serverOnly: true, dryRun }, logs, { coord: boom, coordFallback: boom });
      assert.equal(r.ok, false);
      assert.match(r.errors[0], /restart-coord failed to load \(restart-coord syntax error\); runner detection cannot run, so nothing was stopped/);
      assert.match(r.errors[0], /Repair .*restart-coord\.mjs/);
      if (!dryRun) assert.equal(guardLines(logs)[0].message, r.errors[0]);
    }
  } finally { await w.cleanup(); }
});

test("idea-3893 (Solid928 M2): a restart-coord without detectRunnerState refuses before detection (normal and --dry-run), never 'detectFn is not a function'", async () => {
  const w = await deadWorld();
  try {
    const { detectRunnerState: _omit, ...rest } = coordMod;
    const partial = async () => rest;
    for (const extra of [{}, { dryRun: true }]) {
      const logs = [];
      const r = await w.run(extra, logs, { coord: partial, coordFallback: partial });
      assert.equal(r.ok, false);
      assert.equal(r.errors.length, 1, JSON.stringify(r.errors));
      assert.match(r.errors[0], /restart-coord failed to load \(no detectRunnerState export\)/);
      assert.ok(!r.errors.join("\n").includes("is not a function"), JSON.stringify(r.errors));
      if (!extra.dryRun) {
        assert.equal(guardLines(logs)[0].reason, "coord-load-failed");
        assert.ok(!r.steps.some((s) => s.step === "marker touched"));
      }
    }
  } finally { await w.cleanup(); }
});

test("idea-3893 (Solid875 M1): when the coord-load refusal ack is published, the saved result already holds the full error and repair steps", async () => {
  const w = await deadWorld();
  try {
    const boom = async () => { throw new SyntaxError(`Unexpected token '}' in ${"/very/long/runtime/path/".repeat(6)}restart-coord.mjs`); };
    let atAck = null;
    const logs = [];
    const r = await w.run({ requestId: "rq-875" }, { push: (l) => {
      logs.push(l);
      const g = guardLines([l])[0];
      if (g) atAck = { g, saved: existsSync(g.resultFile) ? JSON.parse(readFileSync(g.resultFile, "utf8")) : null };
    } }, { coord: boom, coordFallback: boom });
    assert.ok(atAck, "guard ack published");
    assert.ok(atAck.saved, "result file on disk before the ack");
    assert.equal(atAck.saved.ok, false);
    assert.deepEqual(atAck.saved.errors, [atAck.g.message]);
    assert.match(atAck.saved.errors[0], /restart-coord failed to load \(Unexpected token/);
    assert.match(atAck.saved.errors[0], /Repair .*restart-coord\.mjs/);
    assert.equal(r.errors.length, 1);
    // The request loop reading at that moment aborts with the full saved message, not the 300-char CLI tail.
    const req = { id: "rq-875", state: "firing", firedAt: iso(1), createdAt: iso(2), requestedBy: "owner", team: "vibesquad", lane: "vibesquad", asked: {}, drained: {}, gone: {}, launch: { ok: false, at: iso(1), error: atAck.g.message.slice(-300) } };
    stepRequest(req, { now: NOW, results: [{ ...atAck.saved, startedAt: iso(1), finishedAt: iso(0) }] });
    assert.equal(req.state, "aborted");
    assert.match(req.reason ?? req.abortReason ?? "", /restart-coord failed to load \(Unexpected token/);
  } finally { await w.cleanup(); }
});

test("idea-3893 (Solid884 M1): the result is written atomically (temp + rename); a failed write never puts a missing resultFile in the ack", async () => {
  const w = await deadWorld();
  try {
    const boom = async () => { throw new SyntaxError("Unexpected token '}'"); };
    const writes = [];
    const spy = (f, data) => { writes.push(f); writeFileSync(f, data); };
    const logs = [];
    await w.run({}, logs, { coord: boom, coordFallback: boom, writeFileSync: spy });
    assert.ok(writes.length >= 2 && writes.every((f) => f.endsWith(".tmp")), JSON.stringify(writes));
    const g = guardLines(logs)[0];
    assert.ok(g.resultFile && existsSync(g.resultFile) && !existsSync(writes[0]));
    const logs2 = [];
    const r2 = await w.run({}, logs2, { coord: boom, coordFallback: boom, writeFileSync: () => { throw new Error("ENOSPC"); } });
    const g2 = guardLines(logs2)[0];
    assert.equal(g2.reason, "coord-load-failed");
    assert.equal("resultFile" in g2, false, JSON.stringify(g2));
    assert.equal(r2.resultFile, undefined);
    assert.ok(!readdirSync(w.outDir).some((f) => f.endsWith(".tmp")), "no temp file left behind");
  } finally { await w.cleanup(); }
});

test("idea-3893 (Solid884 M3): a fired request with no launch record keeps the saved refusal past 300 chars (repair steps survive)", () => {
  const msg = coordLoadRefusal(new Error(`SyntaxError: Unexpected token '}' in ${"/very/long/runtime/path/".repeat(6)}restart-coord.mjs:12`));
  assert.ok(msg.length > 300);
  const req = { id: "rq-884", state: "firing", firedAt: iso(1), createdAt: iso(2), requestedBy: "owner", team: "vibesquad", lane: "vibesquad", asked: {}, drained: {}, gone: {} };
  stepRequest(req, { now: NOW, results: [{ requestId: "rq-884", startedAt: iso(1), finishedAt: iso(0), ok: false, errors: [msg] }] });
  assert.equal(req.state, "aborted");
  const reason = req.reason ?? req.abortReason ?? "";
  assert.match(reason, /node --check/);
  assert.match(reason, /npm run sync-runtime from the VibeSquad source checkout/);
  assert.match(reason, /--kill-background is owner-only/);
});

test("idea-3893: a loaded restart-coord without drainGuard refuses instead of skipping the guard", async () => {
  const w = await deadWorld();
  try {
    const partial = async () => ({ detectRunnerState: coordMod.detectRunnerState });
    const r = await w.run({}, [], { coord: partial, coordFallback: partial });
    assert.equal(r.ok, false);
    assert.match(r.errors[0], /restart-coord failed to load \(no drainGuard export\)/);
  } finally { await w.cleanup(); }
});

test("idea-3893 (Solid973 M1): --server-only does not need drainGuard (dry-run and normal); a full restart still refuses without it", async () => {
  assert.equal(needsDrainGuard({}), true);
  assert.equal(needsDrainGuard({ serverOnly: true }), false);
  assert.equal(needsDrainGuard({ killBackground: true }), false);
  assert.equal(needsDrainGuard(parseArgs(["--server-only"])), false);
  assert.equal(needsDrainGuard(parseArgs([])), true);
  const w = await deadWorld();
  try {
    const { drainGuard: _omit, ...rest } = coordMod;
    const noGuard = async () => rest;
    for (const extra of [{ serverOnly: true, dryRun: true }, { serverOnly: true }]) {
      const logs = [];
      const r = await w.run(extra, logs, { coord: noGuard, coordFallback: noGuard });
      const all = r.errors.join("\n");
      assert.ok(!/no drainGuard export/.test(all), `${JSON.stringify(extra)}: ${all}`);
      assert.ok(!r.steps.some((s) => s.step === "refused: restart-coord failed to load"), JSON.stringify(r.steps.map((s) => s.step)));
      assert.ok(!guardLines(logs).some((g) => g.reason === "coord-load-failed"), JSON.stringify(guardLines(logs)));
      if (extra.dryRun) { assert.equal(r.ok, true, all); assert.ok(r.plan); }
    }
    for (const extra of [{ dryRun: true }, {}]) {
      const logs = [];
      const r = await w.run(extra, logs, { coord: noGuard, coordFallback: noGuard });
      assert.equal(r.ok, false);
      assert.match(r.errors[0], /restart-coord failed to load \(no drainGuard export\)/);
      if (!extra.dryRun) {
        assert.equal(guardLines(logs)[0].reason, "coord-load-failed");
        assert.ok(!r.steps.some((s) => s.step === "marker touched"));
      }
    }
  } finally { await w.cleanup(); }
});

test("idea-3893: vs restart reports the refusal once; a fired request aborts with it (no retry)", async () => {
  const msg = coordLoadRefusal(new Error("Cannot find module './x.mjs'\nstack line"));
  assert.match(msg, /restart-coord failed to load \(Cannot find module '\.\/x\.mjs'\);/);
  assert.ok(!msg.includes("stack line"));
  const dir = tmp("vs-3893-cli-");
  const logFile = path.join(dir, "restart.log");
  writeFileSync(logFile, `restart-runtime started (pid 1)\n[t] restart-runtime guard: ${JSON.stringify({ ok: false, reason: "coord-load-failed", message: msg, resultFile: "/r.json" })}\n`);
  const st = await confirmRestartStarted(logFile, 1, { waitForGuard: true, alive: () => true, timeoutMs: 10 });
  assert.deepEqual(st, { status: "refused", reason: "coord-load-failed", message: msg, resultFile: "/r.json" });

  const req = { id: "rq-1", state: "firing", firedAt: iso(1), createdAt: iso(2), requestedBy: "owner", team: "vibesquad", lane: "vibesquad", asked: {}, drained: {}, gone: {} };
  stepRequest(req, { now: NOW, results: [{ requestId: "rq-1", startedAt: iso(1), finishedAt: iso(0), ok: false, errors: [msg] }] });
  assert.equal(req.state, "aborted");
  assert.match(req.reason ?? req.outcome?.reason ?? JSON.stringify(req), /restart-coord failed to load/);
});

test("idea-3893 (Solid869 M1): a refused launch whose 300-char CLI tail lost the coord error aborts with the saved result's full message, no retry", () => {
  const msg = coordLoadRefusal(new Error(`SyntaxError: Unexpected token '}' in ${"/very/long/runtime/path/".repeat(6)}restart-coord.mjs:12`));
  assert.ok(msg.length > 300);
  const cliTail = `${msg}\nlog: /h/logs/restart.log\nresult: /h/restart-x.json`.slice(-300);
  assert.ok(!cliTail.includes("restart-coord failed to load"), "the CLI tail alone has lost the error");
  const req = { id: "rq-2", state: "firing", firedAt: iso(1), createdAt: iso(2), requestedBy: "owner", team: "vibesquad", lane: "vibesquad", asked: {}, drained: {}, gone: {}, launch: { ok: false, at: iso(1), error: cliTail } };
  const actions = stepRequest(req, { now: NOW, results: [{ requestId: "rq-2", startedAt: iso(1), finishedAt: iso(0), ok: false, errors: [msg] }] });
  assert.equal(req.state, "aborted");
  assert.ok(!actions.some((a) => a.kind === "fire"), "no retry");
  const reason = req.reason ?? req.abortReason ?? "";
  assert.match(reason, /restart-coord failed to load \(SyntaxError: Unexpected token/);
  assert.match(reason, /node --check/);
  assert.match(reason, /npm run sync-runtime from the VibeSquad source checkout/);
  assert.doesNotMatch(reason, /did not launch/);
  // No saved result: the launch error still aborts as before.
  const bare = { ...req, id: "rq-3", state: "firing", reason: undefined, abortReason: undefined };
  stepRequest(bare, { now: NOW, results: [] });
  assert.equal(bare.state, "aborted");
  assert.match(bare.reason ?? bare.abortReason ?? "", /vs restart did not launch/);
});

test("idea-3893 (Solid892 M2): a refused launch aborts with its own error, not an unrelated manual.json; its own requestId refusal still wins", () => {
  const msg = coordLoadRefusal(new Error(`SyntaxError: Unexpected token '}' in ${"/very/long/runtime/path/".repeat(6)}restart-coord.mjs:12`));
  const base = { state: "firing", firedAt: iso(1), createdAt: iso(2), requestedBy: "owner", team: "vibesquad", lane: "vibesquad", asked: {}, drained: {}, gone: {}, launch: { ok: false, at: iso(1), error: "spawn EACCES own-launch" } };
  const manual = { file: "/h/manual.json", startedAt: iso(1), finishedAt: iso(0), ok: false, errors: ["unrelated manual restart failed"] };
  const a = { ...base, id: "rq-892a" };
  stepRequest(a, { now: NOW, results: [manual] });
  assert.equal(a.state, "aborted");
  assert.match(a.reason ?? a.abortReason ?? "", /vs restart did not launch: spawn EACCES own-launch/);
  assert.doesNotMatch(a.reason ?? a.abortReason ?? "", /unrelated manual/);
  const b = { ...base, id: "rq-892b" };
  stepRequest(b, { now: NOW, results: [{ ...manual, file: "/h/restart-x.json", requestId: "rq-892b", errors: [msg] }] });
  assert.equal(b.state, "aborted");
  assert.match(b.reason ?? b.abortReason ?? "", /restart-coord failed to load \(SyntaxError: Unexpected token/);
  assert.match(b.reason ?? b.abortReason ?? "", /node --check/);
});

/** Runs the vs CLI with server/restart-coord.mjs replaced by `source` (a temp home, a refusing systemctl on PATH). */
function runCliWithCoord(source, argv) {
  const root = tmp("vs-3893-cli-start-");
  const vsHome = path.join(root, "home");
  const bin = path.join(root, "bin");
  mkdirSync(vsHome, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(vsHome, "local-token"), "a".repeat(64)); // a fake owner token for this temp home only
  // Belt and braces: a systemctl on PATH that refuses, so nothing real can be touched even if the guard were skipped.
  writeFileSync(path.join(bin, "systemctl"), "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(bin, "systemctl"), 0o755);
  const loader = path.join(root, "broken-coord.mjs");
  writeFileSync(loader, `import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(\`export async function load(url, ctx, next) {
  if (url.endsWith("/server/restart-coord.mjs")) return { format: "module", source: ${JSON.stringify(source)}, shortCircuit: true };
  return next(url, ctx);
}\`));
`);
  const cli = path.resolve(import.meta.dirname, "..", "cli", "vs.mjs");
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: root, TMPDIR: root, VS_TEST_TMPDIR: root, VIBESQUAD_HOME: vsHome, VIBESQUAD_PORT: "1", NODE_OPTIONS: `--import ${loader}` };
  const r = spawnSync(process.execPath, [cli, ...argv], { env, encoding: "utf8", timeout: 60_000 });
  return { r, out: `${r.stdout}\n${r.stderr}`, vsHome };
}

test("idea-3893 (Solid860 H1): a broken restart-coord.mjs does not crash the vs CLI; vs restart prints the coord-load-failed refusal", () => {
  // Solid884 M2: `vs restart request` too (it loads restart-request.mjs, which imports restart-coord.mjs).
  for (const argv of [["restart"], ["restart", "request", "abc1234"]]) {
    const { r, out } = runCliWithCoord("export const broken = ;", argv);
    assert.doesNotMatch(out, /SyntaxError/, out);
    assert.match(out, /vs restart: refused: restart-coord failed to load \(Unexpected token ';'\)/, out);
    assert.match(out, /Repair .*server[\\/]restart-coord\.mjs/);
    assert.match(out, /node --check.*npm run sync-runtime from the VibeSquad source checkout/, out);
    assert.equal(r.status, 1, out);
  }
});

test("idea-3893 (Solid892 M1): vs restart request refuses with the repair steps when restart-coord.mjs lacks a required export", () => {
  const { r, out } = runCliWithCoord("export const broken = 1;", ["restart", "request", "abc1234"]);
  assert.doesNotMatch(out, /^SyntaxError/m, out);
  assert.match(out, /vs restart: refused: restart-coord failed to load \(.*restart-coord\.mjs.*does not provide an export named/, out);
  assert.match(out, /Repair .*server[\\/]restart-coord\.mjs/);
  assert.match(out, /node --check.*npm run sync-runtime from the VibeSquad source checkout/, out);
  assert.equal(r.status, 1, out);
});

test("idea-3893 (Solid936 M3): a primary restart-coord with non-callable detectRunnerState/drainGuard uses the fallback's in --dry-run and normal mode alike", async () => {
  const w = await deadWorld();
  try {
    const used = { detect: 0, guard: 0 };
    const fallback = {
      ...coordMod,
      detectRunnerState: (...a) => { used.detect++; return coordMod.detectRunnerState(...a); },
      drainGuard: (...a) => { used.guard++; return coordMod.drainGuard(...a); },
    };
    const primary = { ...coordMod, detectRunnerState: "not a function", drainGuard: { truthy: true } };
    const over = { coord: async () => primary, coordFallback: async () => fallback };
    const dry = await w.run({ dryRun: true }, [], over);
    assert.equal(dry.ok, true, JSON.stringify(dry.errors));
    assert.ok(dry.plan);
    assert.ok(used.detect > 0, "dry-run detection used the fallback's detectRunnerState");
    used.detect = 0;
    const logs = [];
    const r = await w.run({}, logs, over);
    assert.ok(!r.errors.join("\n").match(/is not a function|failed to load|no detectRunnerState/), JSON.stringify(r.errors));
    assert.ok(used.detect > 0 && used.guard > 0, JSON.stringify(used));
    assert.deepEqual(guardLines(logs)[0], { ok: true });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  } finally { await w.cleanup(); }
});

test("idea-3893 (Solid971 M1): vs restart request --force-full refuses (exit 1, no request saved) when only drainGuard is missing", () => {
  // Every real export, with drainGuard shadowed: restart-request.mjs still loads (it does not import drainGuard).
  const real = `${pathToFileURL(path.resolve(import.meta.dirname, "..", "server", "restart-coord.mjs")).href}?real`;
  const { r, out, vsHome } = runCliWithCoord(`export * from '${real}'; export const drainGuard = undefined;`, ["restart", "request", "abc1234", "--force-full"]);
  assert.match(out, /vs restart: refused: restart-coord failed to load \(no drainGuard export\)/, out);
  assert.match(out, /Repair .*server[\\/]restart-coord\.mjs/, out);
  assert.equal(r.status, 1, out);
  assert.equal(existsSync(path.join(vsHome, REQUEST_FILE)), false, "no restart request was persisted");
  assert.doesNotMatch(out, /state=requested|requested/i, out);
});

test("idea-3893 (Solid971 M2): a refusal whose result file was not saved aborts the request with the full coordinator error and file to repair", async () => {
  const msg = coordLoadRefusal(new Error(`SyntaxError: Unexpected token '}' in ${"/very/long/runtime/path/".repeat(6)}restart-coord.mjs:12`));
  assert.ok(msg.length > 300);
  // The CLI output when the guard ack carries no resultFile (the save failed): the message, then the log path.
  const cliErr = `${msg}\nlog: /h/logs/restart-runtime.log\n`;
  const exec = async () => ({ ok: false, code: 1, out: "", err: cliErr });
  const direct = await runVsAsync(["restart"], { exec });
  assert.ok(!direct.error.includes("restart-coord failed to load"), "the 300-char tail alone has lost the coordinator error");
  assert.equal(direct.refusal, msg);
  assert.equal(restartRefusalLine("vs: other\nnothing here"), null);

  const home = tmp("vs-3893-m2-");
  const OVE = { id: "rn-ove", title: "rn-ove · t", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" }, createdAt: "2026-11-19T00:00:00Z" };
  let t = NOW;
  let fires = 0;
  const loop = createRestartRequestLoop({
    home,
    teams: () => [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }] }],
    now: () => t,
    listAgents: async () => [OVE],
    heldList: async () => null,
    runVs: async () => ({ ok: true }),
    sync: async (req) => ({ ok: true, commit: req?.tip ?? null, built: true }),
    fire: async () => { fires++; return runVsAsync(["restart"], { exec }); },
  });
  createRestartRequest(home, { tip: "abc1234def", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", now: NOW });
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(readRestartRequest(home).launch.refusal.length > 300, true, JSON.stringify(readRestartRequest(home).launch));
  t += 60_000;
  assert.equal((await loop.tick()).state, "aborted");
  const reason = readRestartRequest(home).abortReason;
  assert.ok(reason.length > 300, reason);
  assert.match(reason, /restart-coord failed to load \(SyntaxError: Unexpected token .?\}.? in \/very\/long/);
  assert.match(reason, /Repair \S*server\/restart-coord\.mjs/);
  assert.match(reason, /node --check.*npm run sync-runtime from the VibeSquad source checkout/);
  assert.match(reason, /--kill-background is owner-only/);
  await loop.tick();
  assert.equal(fires, 1, "no retry");
});

test("idea-3893 (Solid971 L1): the result temp file is random and created exclusively; a planted symlink is never written through", async () => {
  const w = await deadWorld();
  try {
    const boom = async () => { throw new SyntaxError("Unexpected token '}'"); };
    const victim = path.join(tmp("vs-3893-victim-"), "victim.txt");
    writeFileSync(victim, "untouched");
    const seen = [];
    const plant = (f, data, opts) => {
      seen.push({ f, opts });
      symlinkSync(victim, f); // an attacker wins the race to the temp name
      return writeFileSync(f, data, opts);
    };
    const logs = [];
    const r = await w.run({}, logs, { coord: boom, coordFallback: boom, writeFileSync: plant });
    assert.ok(seen.length >= 1);
    for (const { f, opts } of seen) {
      assert.match(path.basename(f), /^restart-.*\.json\.[0-9a-f]{12}\.tmp$/, f);
      assert.deepEqual(opts, { flag: "wx", encoding: "utf8" });
    }
    assert.notEqual(seen[0].f, seen[1]?.f, "each write uses a fresh random name");
    assert.equal(readFileSync(victim, "utf8"), "untouched", "the symlink target was not overwritten");
    const g = guardLines(logs)[0];
    assert.equal(g.reason, "coord-load-failed");
    assert.equal("resultFile" in g, false, "a failed exclusive create never names a result file");
    assert.equal(r.resultFile, undefined);
    assert.match(g.message, /restart-coord failed to load/);
  } finally { await w.cleanup(); }
});
