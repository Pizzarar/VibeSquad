import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import {
  coversFull,
  coversRunner,
  coversServer,
  deferralChain,
  listRestartRecords,
  matchesProgressForRequest,
  matchRestartResult,
  readRestartRecord,
  readRestartResults,
  resolveContainedRestartFile,
} from "../server/restart-coord.mjs";
import {
  createRestartRequest,
  fireArgs,
  readRestartProgress,
  restartResults,
  stepRequest,
} from "../server/restart-request.mjs";
import { parseArgs, PROGRESS_FILE, restartRuntime } from "../scripts/restart-runtime.mjs";
import { commandRestart } from "../cli/vs.mjs";
import { classifyItem } from "../server/watch-sets.mjs";

const tmpDirs = [];
function mkTmp(prefix = "vs-calm-s2-") {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

test("S2 (RC2): coversServer / coversRunner / coversFull handle additive schema, legacy modes, dryRun, and failures", () => {
  // Explicit booleans take precedence
  assert.equal(coversServer({ ok: true, dryRun: false, serverRestarted: true, runnerRestarted: false, mode: "server-only" }), true);
  assert.equal(coversRunner({ ok: true, dryRun: false, serverRestarted: true, runnerRestarted: false, mode: "server-only" }), false);
  assert.equal(coversFull({ ok: true, dryRun: false, serverRestarted: true, runnerRestarted: false, mode: "server-only" }), false);

  assert.equal(coversServer({ ok: true, dryRun: false, serverRestarted: true, runnerRestarted: true, mode: "full" }), true);
  assert.equal(coversRunner({ ok: true, dryRun: false, serverRestarted: true, runnerRestarted: true, mode: "full" }), true);
  assert.equal(coversFull({ ok: true, dryRun: false, serverRestarted: true, runnerRestarted: true, mode: "full" }), true);

  // Legacy records without explicit booleans or mode default to full when ok:true && !dryRun
  assert.equal(coversServer({ ok: true }), true);
  assert.equal(coversRunner({ ok: true }), true);
  assert.equal(coversFull({ ok: true }), true);

  // Mode fallbacks when booleans are absent
  assert.equal(coversServer({ ok: true, mode: "build-only" }), false);
  assert.equal(coversRunner({ ok: true, mode: "build-only" }), false);
  assert.equal(coversServer({ ok: true, mode: "runner-only" }), false);
  assert.equal(coversRunner({ ok: true, mode: "runner-only" }), true);
  assert.equal(coversServer({ ok: true, mode: "server-only" }), true);
  assert.equal(coversRunner({ ok: true, mode: "server-only" }), false);

  // Failed / dryRun / null never cover
  assert.equal(coversServer({ ok: false, serverRestarted: true }), false);
  assert.equal(coversRunner({ ok: true, dryRun: true, runnerRestarted: true }), false);
  assert.equal(coversFull(null), false);
});

test("S2 (RC2/RC7): path-containment and regular-file validation rejects traversal, symlinks, directories, and non-matching names", () => {
  const root = mkTmp("vs-s2-contain-");
  const home = path.join(root, "home");
  const outside = path.join(root, "outside");
  const sub = path.join(home, "sub");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(sub, { recursive: true });

  const goodFile = path.join(home, "restart-2026-12-26T10-00-00-000Z.json");
  fs.writeFileSync(goodFile, JSON.stringify({ ok: true, startedAt: "2026-12-26T10:00:00.000Z" }));

  const outsideFile = path.join(outside, "restart-2026-12-26T11-00-00-000Z.json");
  fs.writeFileSync(outsideFile, JSON.stringify({ ok: true, startedAt: "2026-12-26T11:00:00.000Z" }));

  const nestedFile = path.join(sub, "restart-2026-12-26T12-00-00-000Z.json");
  fs.writeFileSync(nestedFile, JSON.stringify({ ok: true, startedAt: "2026-12-26T12:00:00.000Z" }));

  const otherName = path.join(home, "not-a-restart.json");
  fs.writeFileSync(otherName, JSON.stringify({ ok: true }));

  // Directory named like a restart record
  fs.mkdirSync(path.join(home, "restart-2026-12-26T13-00-00-000Z.json"));

  // Symlinks (outside and inside home)
  const symOut = path.join(home, "restart-2026-12-26T14-00-00-000Z.json");
  const symIn = path.join(home, "restart-2026-12-26T15-00-00-000Z.json");
  fs.symlinkSync(outsideFile, symOut);
  fs.symlinkSync(goodFile, symIn);

  assert.ok(resolveContainedRestartFile(home, "restart-2026-12-26T10-00-00-000Z.json"));
  assert.ok(resolveContainedRestartFile(home, goodFile));

  // Rejects traversal, outside absolute paths, nested subdirs, wrong basenames, dirs, and symlinks
  assert.equal(resolveContainedRestartFile(home, "../outside/restart-2026-12-26T11-00-00-000Z.json"), null);
  assert.equal(resolveContainedRestartFile(home, outsideFile), null);
  assert.equal(resolveContainedRestartFile(home, "sub/restart-2026-12-26T12-00-00-000Z.json"), null);
  assert.equal(resolveContainedRestartFile(home, nestedFile), null);
  assert.equal(resolveContainedRestartFile(home, "not-a-restart.json"), null);
  assert.equal(resolveContainedRestartFile(home, "restart-2026-12-26T13-00-00-000Z.json"), null);
  assert.equal(resolveContainedRestartFile(home, symOut), null);
  assert.equal(resolveContainedRestartFile(home, symIn), null);

  assert.equal(readRestartRecord(home, "../outside/restart-2026-12-26T11-00-00-000Z.json"), null);
  assert.equal(readRestartRecord(home, symOut), null);
  assert.equal(readRestartRecord(home, "restart-2026-12-26T13-00-00-000Z.json"), null);

  // listRestartRecords and readRestartResults only return the single valid regular file
  const listed = listRestartRecords(home);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "restart-2026-12-26T10-00-00-000Z.json");
  assert.equal(listed[0].rec.ok, true);

  const results = readRestartResults(home);
  assert.equal(results.length, 1);
  assert.equal(results[0].file, goodFile);
  assert.equal(restartResults(home).length, 1);
});

test("S2 (RC2): matchRestartResult and matchesProgressForRequest enforce strict requestId with legacy fallback only when absent", () => {
  const firedAt = "2026-12-26T10:00:00.000Z";
  const req = {
    id: "rr-target-1",
    createdAt: "2026-12-26T09:50:00.000Z",
    requestedAt: "2026-12-26T09:50:00.000Z",
    firedAt,
  };
  const now = Date.parse("2026-12-26T10:01:00.000Z");

  // (1) Exact requestId match wins over a newer legacy record without requestId
  const newerLegacy = { file: "/h/restart-b.json", ok: true, startedAt: "2026-12-26T10:00:20.000Z" };
  const exactOwn = { file: "/h/restart-a.json", ok: true, requestId: "rr-target-1", startedAt: "2026-12-26T10:00:05.000Z" };
  assert.equal(matchRestartResult([newerLegacy, exactOwn], req, { now }), exactOwn);

  // (2) Record with a DIFFERENT requestId NEVER matches even within timestamp floor
  const otherReqRec = { file: "/h/restart-c.json", ok: true, requestId: "rr-other-2", startedAt: "2026-12-26T10:00:10.000Z" };
  assert.equal(matchRestartResult([otherReqRec], req, { now }), null);

  // (3) Legacy record without requestId matches via timestamp fallback
  assert.equal(matchRestartResult([otherReqRec, newerLegacy], req, { now }), newerLegacy);

  // (4) Previous result is excluded
  const reqWithPrev = { ...req, previousResult: "/h/restart-b.json" };
  assert.equal(matchRestartResult([newerLegacy], reqWithPrev, { now }), null);

  // (5) matchesProgressForRequest: strict requestId when present, legacy timestamp fallback when absent
  assert.equal(matchesProgressForRequest({ pid: 10, startedAt: "2026-12-26T10:00:01.000Z", requestId: "rr-target-1" }, req), true);
  assert.equal(matchesProgressForRequest({ pid: 10, startedAt: "2026-12-26T10:00:01.000Z", requestId: "rr-other-2" }, req), false);
  assert.equal(matchesProgressForRequest({ pid: 10, startedAt: "2026-12-26T10:00:01.000Z" }, req), true);
  assert.equal(matchesProgressForRequest({ pid: 10, startedAt: "2026-12-26T09:58:00.000Z" }, req), false);
});

test("S2 (RC2): deferralChain only clears on coversFull(r), not server-only records", () => {
  const dir = mkTmp("vs-s2-defer-");
  const t1 = "2026-12-26T10:00:00.000Z";
  const t2 = "2026-12-26T10:05:00.000Z";
  const t3 = "2026-12-26T10:10:00.000Z";
  const now = Date.parse("2026-12-26T10:12:00.000Z");

  fs.writeFileSync(path.join(dir, "restart-2026-12-26T10-00-00-000Z.json"), JSON.stringify({
    startedAt: t1,
    finishedAt: t1,
    ok: false,
    dryRun: false,
    deferred: { leads: [{ team: "vibesquad", lane: "solid", leadId: "rn-lead1", heldAgents: ["rn-w1"] }] },
  }));
  // Server-only restart does not restart the runner, so runner deferral stays active
  fs.writeFileSync(path.join(dir, "restart-2026-12-26T10-05-00-000Z.json"), JSON.stringify({
    startedAt: t2,
    finishedAt: t2,
    ok: true,
    dryRun: false,
    mode: "server-only",
    serverRestarted: true,
    runnerRestarted: false,
  }));
  const chainStillOpen = deferralChain(dir, { now });
  assert.ok(chainStillOpen, "server-only record must not clear a runner deferral chain");
  assert.equal(chainStillOpen.leads.length, 1);

  // Full restart clears the deferral chain
  fs.writeFileSync(path.join(dir, "restart-2026-12-26T10-10-00-000Z.json"), JSON.stringify({
    startedAt: t3,
    finishedAt: t3,
    ok: true,
    dryRun: false,
    mode: "full",
    serverRestarted: true,
    runnerRestarted: true,
  }));
  assert.equal(deferralChain(dir, { now }), null);
});

test("S2 (RC2): parseArgs, fireArgs, and commandRestart validate and forward --request-id", async () => {
  // parseArgs
  assert.equal(parseArgs(["--request-id", "rr-20261226100000-abcd"]).requestId, "rr-20261226100000-abcd");
  assert.throws(() => parseArgs(["--request-id"]), /needs a value/);
  assert.throws(() => parseArgs(["--request-id", "../bad"]), /bad --request-id/);

  // fireArgs
  assert.deepEqual(fireArgs({ id: "rr-123", requestedBy: "owner" }), ["--request-id", "rr-123"]);
  assert.deepEqual(fireArgs({ id: "rr-123", requestedBy: "rn-lead" }), ["--requester", "rn-lead", "--request-id", "rr-123"]);
  assert.deepEqual(fireArgs({ id: "../bad", requestedBy: "owner" }), []);

  // commandRestart forwards --request-id to restart-runtime.mjs
  const home = mkTmp("vs-s2-cli-");
  const ownerEnv = { PATH: process.env.PATH, VIBESQUAD_HOME: home };
  let spawnedArgs = null;
  await commandRestart(
    { _: [], requestId: "rr-cli-1" },
    {
      env: ownerEnv,
      hasOwnerProof: () => true,
      drainGuard: () => ({ pending: [], skipped: [], cleared: [], deferral: null }),
      heldList: async () => null,
      spawnFn: (_exe, args) => { spawnedArgs = args; return 12345; },
    },
  );
  assert.ok(Array.isArray(spawnedArgs));
  const idx = spawnedArgs.indexOf("--request-id");
  assert.ok(idx >= 0 && spawnedArgs[idx + 1] === "rr-cli-1", `expected --request-id rr-cli-1 in ${JSON.stringify(spawnedArgs)}`);

  // commandRestart rejects bad --request-id
  await assert.rejects(
    () => commandRestart(
      { _: [], requestId: "../escape" },
      {
        env: ownerEnv,
        hasOwnerProof: () => true,
        drainGuard: () => ({ pending: [], skipped: [], cleared: [], deferral: null }),
        heldList: async () => null,
        spawnFn: () => 12345,
      },
    ),
    /--request-id must be a request id/,
  );
});

test("S2 (RC2): restartRuntime writes requestId, mode, serverRestarted, runnerRestarted, targetCommit into restart-<ts>.json and requestId into progress", async () => {
  const dir = mkTmp("vs-s2-rt-");
  const home = path.join(dir, "runner");
  const outDir = path.join(dir, "out");
  const configDir = path.join(dir, "cfg");
  const rtDir = path.join(dir, "runtime");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(path.join(rtDir, "server"), { recursive: true });
  fs.writeFileSync(path.join(rtDir, "server", "serve.mjs"), "// stub\n");
  fs.writeFileSync(path.join(rtDir, "build-stamp.json"), JSON.stringify({ commit: "deadbeef1234567890" }));

  const fakeRunner = await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, running: 0, held: 0, heldAgents: [], pid: 5555, hash: "h-new" }));
      if (req.url === "/agents?full=1") return res.end(JSON.stringify({ ids: [], agents: [] }));
      if (req.url === "/drain") return res.end(JSON.stringify({ ok: true, until: Date.now() + 60_000 }));
      res.statusCode = 404;
      res.end("{}");
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
  const fakeServer = await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") return res.end(JSON.stringify({ ok: true }));
      res.statusCode = 404;
      res.end("{}");
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });

  try {
    let now = 1_700_000_000_000;
    const r = await restartRuntime(
      {
        home,
        outDir,
        configDir,
        runtimeDir: rtDir,
        port: fakeServer.port,
        requestId: "rr-s2-full-1",
        wait: false,
        resume: false,
      },
      {
        coord: () => import("../server/restart-coord.mjs"),
        lock: () => import("../runner/lock.mjs"),
        runVs: () => ({ ok: true }),
        exists: fs.existsSync,
        sleep: async (ms) => { now += ms; },
        now: () => now,
        pidAlive: (pid) => pid === 5555 || pid === 6666,
        procInfo: () => null,
        listenerPid: () => null,
        termGracefully: () => true,
        killHard: () => true,
        spawnDetached: () => {
          fs.writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port: fakeRunner.port, pid: 5555, startedAt: now }));
          fs.writeFileSync(path.join(home, "token"), "tok-s2");
          return 6666;
        },
        serverStopMode: "graceful",
        platform: "linux",
        systemd: null,
      },
      { ...process.env, VIBESQUAD_HOME: dir, VIBESQUAD_TEST_LOCK_DIR: path.join(dir, "test-locks") },
      () => {},
    );
    assert.equal(r.ok, true, `expected ok:true, got errors: ${JSON.stringify(r.errors)}`);
    assert.equal(r.requestId, "rr-s2-full-1");
    assert.equal(r.mode, "full");
    assert.equal(r.serverRestarted, true);
    assert.equal(r.runnerRestarted, true);
    assert.equal(r.targetCommit, "deadbeef1234567890");

    // Verify on-disk restart-<ts>.json and vs-restart-progress.json both carry requestId
    const diskResults = readRestartResults(outDir);
    assert.equal(diskResults.length, 1);
    assert.equal(diskResults[0].requestId, "rr-s2-full-1");
    assert.equal(diskResults[0].mode, "full");
    assert.equal(diskResults[0].serverRestarted, true);
    assert.equal(diskResults[0].runnerRestarted, true);
    assert.equal(diskResults[0].targetCommit, "deadbeef1234567890");

    const prog = JSON.parse(fs.readFileSync(path.join(outDir, PROGRESS_FILE), "utf8"));
    assert.equal(prog.requestId, "rr-s2-full-1");
    assert.equal(prog.phase, "finished");

    // readRestartProgress matches own requestId and rejects a different requestId
    const ownReq = { id: "rr-s2-full-1", firedAt: new Date(now - 1000).toISOString() };
    const otherReq = { id: "rr-s2-other-2", firedAt: new Date(now - 1000).toISOString() };
    assert.ok(readRestartProgress(outDir, ownReq, { alive: () => false }));
    assert.equal(readRestartProgress(outDir, otherReq, { alive: () => false }), null);
  } finally {
    fakeRunner.srv.closeAllConnections?.();
    fakeServer.srv.closeAllConnections?.();
    await new Promise((res) => fakeRunner.srv.close(res));
    await new Promise((res) => fakeServer.srv.close(res));
  }
});

test("S2 (RC2): watch-sets classifyItem honors strict requestId binding and still allows replacement after abort", () => {
  const set = { createdAt: "2026-12-26T10:00:00.000Z", stallMin: 15 };
  const item = { kind: "restart", ref: "", request: "rr-1", requestAt: "2026-12-26T09:59:00.000Z", state: "waiting", since: "2026-12-26T10:00:00.000Z" };

  // While rr-1 is firing, a restart record explicitly bound to rr-2 must NOT complete rr-1's watch
  const firingReq = { id: "rr-1", state: "firing", createdAt: "2026-12-26T09:59:00.000Z", firedAt: "2026-12-26T10:00:05.000Z" };
  const otherRec = {
    name: "restart-2026-12-26T10-00-10-000Z.json",
    rec: { ok: true, requestId: "rr-2", startedAt: "2026-12-26T10:00:10.000Z", finishedAt: "2026-12-26T10:00:12.000Z" },
  };
  const v1 = classifyItem(item, set, {
    now: Date.parse("2026-12-26T10:01:00.000Z"),
    restarts: [otherRec],
    restartRequests: [firingReq],
  });
  assert.equal(v1.state, "waiting", "record with different requestId must not finish active bound watch");

  // Once rr-1 is aborted, a later replacement restart (rr-2) DOES finish the watch
  const abortedReq = { ...firingReq, state: "aborted", abortReason: "deferred" };
  const doneReq2 = { id: "rr-2", state: "done", tip: "abcdef1234", createdAt: "2026-12-26T10:00:08.000Z", firedAt: "2026-12-26T10:00:09.000Z" };
  const v2 = classifyItem(item, set, {
    now: Date.parse("2026-12-26T10:01:00.000Z"),
    restarts: [otherRec],
    restartRequests: [abortedReq, doneReq2],
  });
  assert.equal(v2.state, "done", "replacement restart after bound request aborted must finish watch");
  assert.match(v2.report, /after rr-1 aborted/);
});
