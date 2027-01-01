import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  detectSystemd,
  detectTestRun,
  isSystemdMutatingArgs,
  restartRuntime,
  systemctlUser,
  systemctlUserAsync,
  verifyServerHomeOwnership,
} from "../scripts/restart-runtime.mjs";
import { localTokenPath } from "../server/local-token.mjs";

const tmpDirs = [];
const tmp = (prefix = "vs-sd-guard-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
const cleanLater = (d) => { tmpDirs.push(d); return d; };
test.after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function makeFakeSystemctlBin(binDir) {
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";

const stateDir = process.env.FAKE_SD_STATE;
const logFile = path.join(stateDir, "systemctl.log");
const pidFile = path.join(stateDir, "main.pid");
const port = Number(process.env.FAKE_SD_PORT);
const unit = process.env.FAKE_SD_UNIT || "vibesquad-fake-guard";
const unitHome = process.env.FAKE_SD_HOME || "";
const dummyServer = process.env.FAKE_SD_SERVER;
const args = process.argv.slice(2);
appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, args }) + "\\n");

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readMain = () => { try { const p = Number(readFileSync(pidFile, "utf8").trim()); return p > 0 && alive(p) ? p : 0; } catch { return 0; } };
const cmdArgs = args[0] === "--user" ? args.slice(1) : args;
const cmd = cmdArgs[0];

if (cmd === "show") {
  const mainPid = readMain();
  const active = mainPid > 0 ? "active" : "inactive";
  const envLine = \`VIBESQUAD_PORT=\${port} VIBESQUAD_START_RUNNER=0\${unitHome ? \` VIBESQUAD_HOME=\${unitHome}\` : ""}\`;
  process.stdout.write([
    "LoadState=loaded",
    \`ActiveState=\${active}\`,
    \`SubState=\${mainPid > 0 ? "running" : "dead"}\`,
    "UnitFileState=enabled",
    \`MainPID=\${mainPid}\`,
    \`ControlGroup=/user.slice/\${unit}.service\`,
    \`Environment=\${envLine}\`,
    "EnvironmentFiles=",
    \`WorkingDirectory=\${stateDir}\`,
    "KillMode=process",
    "Result=success",
    "ExecMainStatus=0",
  ].join("\\n") + "\\n");
  process.exit(0);
}
if (cmd === "stop") {
  const mainPid = readMain();
  if (mainPid > 0) {
    try { process.kill(mainPid, "SIGTERM"); } catch {}
    const end = Date.now() + 2000;
    while (alive(mainPid) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  try { rmSync(pidFile, { force: true }); } catch {}
  process.exit(0);
}
if (cmd === "start") {
  if (readMain() > 0) process.exit(0);
  const child = spawn(process.execPath, [dummyServer, "server/serve.mjs", String(port)], {
    detached: true,
    stdio: "ignore",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...(unitHome ? { VIBESQUAD_HOME: unitHome } : {}) },
  });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
  process.exit(0);
}
process.exit(0);
`;
  const binPath = path.join(binDir, "systemctl");
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
  return binPath;
}

function makeDummyServerFile(dir) {
  const file = path.join(dir, "dummy-serve.mjs");
  writeFileSync(file, `import http from "node:http";
const port = Number(process.argv[3] || process.argv[2]);
const srv = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, pid: process.pid, port }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`);
  return file;
}

// ---- 1. Test-run detection and loud systemctl refusal --------------------------------------------------------------

test("isSystemdMutatingArgs uses read-only allowlist (stop/start/restart/kill are mutating; show/status are read-only)", () => {
  assert.equal(isSystemdMutatingArgs(["show", "vibesquad.service", "-p", "MainPID"]), false);
  assert.equal(isSystemdMutatingArgs(["status", "vibesquad.service"]), false);
  assert.equal(isSystemdMutatingArgs(["is-active", "vibesquad.service"]), false);
  for (const verb of ["stop", "start", "restart", "reload", "try-restart", "kill", "mask", "disable"]) {
    assert.equal(isSystemdMutatingArgs([verb, "vibesquad.service"]), true, `${verb} must be mutating`);
  }
  assert.equal(isSystemdMutatingArgs([]), true, "empty args fail closed as mutating");
});

test("detectTestRun recognises test markers even in partly cleaned envs, and returns null for clean live env", () => {
  assert.equal(detectTestRun({ PATH: "/usr/bin", HOME: "/home/u", VIBESQUAD_HOME: "/home/u/.vibesquad" }), null);
  assert.ok(detectTestRun({ NODE_TEST_CONTEXT: "child-v8" }));
  assert.ok(detectTestRun({ VS_TEST_RUN: "1" }));
  assert.ok(detectTestRun({ VIBESQUAD_TEST_LOCK_DIR: "/x/locks" }));
  assert.ok(detectTestRun({ NODE_OPTIONS: "--import=file:///repo/test/helpers/live-server-guard-preload.mjs" }));
  assert.ok(detectTestRun({ TMPDIR: "/home/u/.cache/vs-test-tmp/vs-t-abc123" }));
  assert.ok(detectTestRun({ VIBESQUAD_HOME: "/home/u/.cache/vs-test-tmp/vs-t-abc123/home" }));
});

test("systemctlUser and systemctlUserAsync loudly refuse mutating verbs under a test run without spawning", async () => {
  let syncCalled = false;
  let asyncCalled = false;
  const testEnvs = [
    { NODE_TEST_CONTEXT: "child" },
    { VS_TEST_RUN: "1" },
    { NODE_OPTIONS: "--import=file:///repo/test/helpers/live-server-guard-preload.mjs" },
    { TMPDIR: "/cache/vs-t-xyz/tmp" },
  ];
  for (const env of testEnvs) {
    for (const verb of ["stop", "start", "restart"]) {
      const r1 = systemctlUser([verb, "vibesquad.service"], { env, run: () => { syncCalled = true; return { status: 0, stdout: "", stderr: "" }; } });
      assert.equal(r1.status, 1);
      assert.match(r1.stderr, /REFUSED: systemctl --user (stop|start|restart) vibesquad\.service blocked under a test run/);

      const r2 = await systemctlUserAsync([verb, "vibesquad.service"], { env, spawnFn: () => { asyncCalled = true; throw new Error("should not spawn"); } });
      assert.equal(r2.status, 1);
      assert.match(r2.stderr, /REFUSED: systemctl --user (stop|start|restart) vibesquad\.service blocked under a test run/);
    }
  }
  assert.equal(syncCalled, false, "systemctlUser never invoked run() for mutating verb under test run");
  assert.equal(asyncCalled, false, "systemctlUserAsync never invoked spawnFn() for mutating verb under test run");

  // Read-only `show` still works
  let showCalled = false;
  const rShow = systemctlUser(["show", "vibesquad.service"], { env: { VS_TEST_RUN: "1" }, run: () => { showCalled = true; return { status: 0, stdout: "LoadState=loaded\n", stderr: "" }; } });
  assert.equal(showCalled, true);
  assert.equal(rShow.status, 0);
});

test("detectSystemd refuses under a test run before calling systemctl show (even when VIBESQUAD_SYSTEMD_UNIT is unset)", () => {
  let ctlCalled = false;
  const sd = { ctl: () => { ctlCalled = true; return { status: 0, stdout: "", stderr: "" }; }, cgroup: () => "" };
  const det = detectSystemd({
    port: 4180,
    serverPid: 1234,
    env: { NODE_OPTIONS: "--import=file:///repo/test/helpers/live-server-guard-preload.mjs" },
    platform: "linux",
    sd,
  });
  assert.equal(ctlCalled, false, "systemctl show not even called when test run is detected");
  assert.equal(det.use, false);
  assert.match(det.refuse, /refusing to stop\/start\/restart systemd unit vibesquad\.service under a test run/);
});

// ---- 2. Home ownership verification (both direct-signal/port and systemd paths) -------------------------------------

test("verifyServerHomeOwnership matches proc-environ, falls back to server.json/server.lock, and fails closed on mismatch or unknown", () => {
  const homeA = tmp("vs-home-a-");
  const homeB = tmp("vs-home-b-");

  // Proc env matches VIBESQUAD_HOME
  const okProc = verifyServerHomeOwnership({ serverPid: 5001, port: 4181, callerHome: homeA, procEnv: () => ({ VIBESQUAD_HOME: homeA }) });
  assert.equal(okProc.ok, true);
  assert.equal(okProc.via, "proc-environ");

  // Proc env mismatches -> REFUSE (even if caller home has a matching server.json!)
  writeFileSync(path.join(homeA, "server.json"), JSON.stringify({ port: 4181, pid: 5001 }));
  const badProc = verifyServerHomeOwnership({ serverPid: 5001, port: 4181, callerHome: homeA, procEnv: () => ({ VIBESQUAD_HOME: homeB }) });
  assert.equal(badProc.ok, false);
  assert.equal(badProc.via, "proc-environ");
  assert.match(badProc.reason, /belongs to VIBESQUAD_HOME/);

  // Proc env unavailable -> server.json matches
  const okDisc = verifyServerHomeOwnership({ serverPid: 5001, port: 4181, callerHome: homeA, procEnv: () => null });
  assert.equal(okDisc.ok, true);
  assert.equal(okDisc.via, "server.json");

  // Proc env unavailable, no server.json -> server.lock matches
  mkdirSync(path.join(homeB, "studio-scheduler"), { recursive: true });
  writeFileSync(path.join(homeB, "studio-scheduler", "server.lock"), JSON.stringify({ pid: 5002 }));
  const okLock = verifyServerHomeOwnership({ serverPid: 5002, port: 4182, callerHome: homeB, procEnv: () => null });
  assert.equal(okLock.ok, true);
  assert.equal(okLock.via, "server.lock");

  // Neither proc env nor discovery/lock matches -> FAIL CLOSED
  const unknown = verifyServerHomeOwnership({ serverPid: 9999, port: 4181, callerHome: homeA, procEnv: () => null });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.via, "unknown");
  assert.match(unknown.reason, /cannot establish/);
});

test("restartRuntime direct-signal/port path refuses before stopping anything when server belongs to another home or ownership is unknown", async () => {
  const homeA = tmp("vs-caller-a-");
  const homeB = tmp("vs-owner-b-");
  const cfg = tmp("vs-cfg-");

  for (const [label, procEnv, expectedRe] of [
    ["different home", () => ({ VIBESQUAD_HOME: homeB }), /belongs to VIBESQUAD_HOME/],
    ["unknown ownership", () => null, /cannot establish/],
  ]) {
    let termed = 0;
    let killed = 0;
    let spawned = 0;
    const r = await restartRuntime(
      { home: path.join(homeA, "runner"), outDir: homeA, vsHome: homeA, configDir: cfg, port: 49200, wait: false, resume: false, stopTimeoutSec: 1, bootTimeoutSec: 1 },
      {
        pidAlive: (p) => p === 7001,
        procInfo: (p) => (p === 7001 ? { pid: 7001, ppid: 1, cmd: "node server/serve.mjs" } : null),
        procEnv,
        listenerPid: () => 7001,
        termGracefully: () => { termed++; },
        killHard: () => { killed++; },
        spawnDetached: () => { spawned++; return 7002; },
        sleep: async () => {},
      },
      { VIBESQUAD_HOME: homeA },
      () => {},
    );
    assert.equal(r.ok, false, `${label}: must fail`);
    assert.equal(termed, 0, `${label}: must not SIGTERM`);
    assert.equal(killed, 0, `${label}: must not SIGKILL`);
    assert.equal(spawned, 0, `${label}: must not spawn`);
    assert.match(r.errors.join("\n"), expectedRe, label);
  }
});

test("detectSystemd refuses when caller VIBESQUAD_HOME mismatches unit home (running OR down) or EnvironmentFiles hides unit home", () => {
  const makeSd = ({ active = true, mainPid = 1234, envLine = "VIBESQUAD_PORT=4180 VIBESQUAD_HOME=/srv/live-home", envFiles = "" }) => ({
    ctl: () => ({
      status: 0,
      stderr: "",
      stdout: [
        "LoadState=loaded",
        `ActiveState=${active ? "active" : "inactive"}`,
        `SubState=${active ? "running" : "dead"}`,
        "UnitFileState=enabled",
        `MainPID=${mainPid}`,
        "ControlGroup=/user.slice/vibesquad.service",
        `Environment=${envLine}`,
        `EnvironmentFiles=${envFiles}`,
        "WorkingDirectory=/srv/app",
        "KillMode=process",
      ].join("\n") + "\n",
    }),
    cgroup: () => "0::/user.slice/vibesquad.service\n",
  });

  // Server running, caller home mismatches unit home
  const detRun = detectSystemd({
    port: 4180, serverPid: 1234, env: { VIBESQUAD_HOME: "/srv/other-home" }, callerHome: "/srv/other-home",
    platform: "linux", sd: makeSd({ active: true, mainPid: 1234 }),
  });
  assert.equal(detRun.use, false);
  assert.match(detRun.refuse, /does not match systemd unit vibesquad\.service home/);

  // Server down, unit enabled, caller home mismatches unit home
  const detDown = detectSystemd({
    port: 4180, serverPid: null, env: { VIBESQUAD_HOME: "/srv/other-home" }, callerHome: "/srv/other-home",
    platform: "linux", sd: makeSd({ active: false, mainPid: 0 }),
  });
  assert.equal(detDown.use, false);
  assert.match(detDown.refuse, /does not match systemd unit vibesquad\.service home/);

  // Server down, EnvironmentFiles set without VIBESQUAD_HOME in Environment= -> ownership unknown -> refuse
  const detEnvFile = detectSystemd({
    port: 4180, serverPid: null, env: { VIBESQUAD_HOME: "/srv/live-home" }, callerHome: "/srv/live-home",
    platform: "linux", sd: makeSd({ active: false, mainPid: 0, envLine: "VIBESQUAD_PORT=4180", envFiles: "/etc/vs.env" }),
  });
  assert.equal(detEnvFile.use, false);
  assert.match(detEnvFile.refuse, /cannot establish VIBESQUAD_HOME for systemd unit/);
});

// ---- 3. Subprocess grandchild with partly cleaned env is STILL refused before touching fake systemctl ---------------

test("grandchild launched via node cli/vs.mjs restart with partly cleaned env refuses before calling fake systemctl stop/start", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux systemd test");
  const root = tmp("vs-grandchild-");
  const binDir = path.join(root, "bin");
  const stateDir = path.join(root, "state");
  const xdgDir = path.join(root, "empty-xdg");
  const cfgDir = path.join(root, "cfg");
  const callerHome = path.join(root, "caller-home");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(xdgDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(callerHome, { recursive: true });

  const port = await freePort();
  const fakeCtl = makeFakeSystemctlBin(binDir);
  const dummyServer = makeDummyServerFile(root);
  const baseFakeEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: root,
    XDG_RUNTIME_DIR: xdgDir,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(xdgDir, "bus")}`,
    FAKE_SD_STATE: stateDir,
    FAKE_SD_PORT: String(port),
    FAKE_SD_UNIT: "vibesquad-fake-guard",
    FAKE_SD_HOME: callerHome,
    FAKE_SD_SERVER: dummyServer,
  };

  // Start dummy server via fake systemctl
  const startRes = spawnSync(fakeCtl, ["--user", "start", "vibesquad-fake-guard.service"], { env: baseFakeEnv, encoding: "utf8" });
  assert.equal(startRes.status, 0);
  const initialPid = Number(readFileSync(path.join(stateDir, "main.pid"), "utf8").trim());
  assert.ok(initialPid > 0);
  try {
    // Give dummy server a moment to listen
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(localTokenPath(callerHome), "a".repeat(64));

    // Partly cleaned env: NO NODE_TEST_CONTEXT, NO VS_TEST_RUN, NO NODE_OPTIONS, NO VIBESQUAD_TEST_LOCK_DIR, NO TMPDIR!
    const strippedEnv = {
      ...baseFakeEnv,
      VIBESQUAD_HOME: callerHome,
      VIBESQUAD_PORT: String(port),
      VIBESQUAD_SYSTEMD_UNIT: "vibesquad-fake-guard",
      VIBESQUAD_DESKTOP_CONFIG_DIR: cfgDir,
    };
    const cliPath = path.resolve(import.meta.dirname, "..", "cli", "vs.mjs");
    const res = spawnSync(process.execPath, [cliPath, "restart"], { env: strippedEnv, encoding: "utf8", timeout: 15_000 });
    assert.notEqual(res.status, 0, `expected refusal; stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /refused:.*under a test run/i);

    // Dummy server was NEVER stopped; fake systemctl never received stop or start from restart-runtime
    assert.doesNotThrow(() => process.kill(initialPid, 0), "dummy server must still be alive");
    const logLines = readFileSync(path.join(stateDir, "systemctl.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // Only our own initial `start` above should be in the log
    assert.equal(logLines.length, 1, `unexpected systemctl calls: ${JSON.stringify(logLines)}`);
  } finally {
    spawnSync(fakeCtl, ["--user", "stop", "vibesquad-fake-guard.service"], { env: baseFakeEnv, encoding: "utf8" });
  }
});

// ---- 4. Real restart from live home (including agent-shell env) STILL WORKS (proved with fakes) ---------------------

test("real non-test restart from matching home (including agent-shell env) succeeds through fake systemctl stop + start", async (t) => {
  if (process.platform !== "linux") return t.skip("Linux systemd test");
  // Place simulated live home under ~/.cache/vs-test-tmp/live-sim-* (outside vs-t-* test scratch) so detectTestRun sees a real home.
  const cacheBase = path.join(os.homedir(), ".cache", "vs-test-tmp");
  mkdirSync(cacheBase, { recursive: true });
  const root = cleanLater(mkdtempSync(path.join(cacheBase, "live-sim-")));
  const binDir = path.join(root, "bin");
  const stateDir = path.join(root, "state");
  const xdgDir = path.join(root, "empty-xdg");
  const cfgDir = path.join(root, "cfg");
  const liveHome = path.join(root, "live-home");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(xdgDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(liveHome, { recursive: true });

  const port = await freePort();
  const fakeCtl = makeFakeSystemctlBin(binDir);
  const dummyServer = makeDummyServerFile(root);
  const liveEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: root,
    TMPDIR: path.join(liveHome, "tmp"),
    XDG_RUNTIME_DIR: xdgDir,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(xdgDir, "bus")}`,
    VIBESQUAD_HOME: liveHome,
    VIBESQUAD_PORT: String(port),
    VIBESQUAD_SYSTEMD_UNIT: "vibesquad-fake-guard",
    VIBESQUAD_DESKTOP_CONFIG_DIR: cfgDir,
    // Simulate an agent shell inside the service (agent identity must be stripped, restart must still work)
    VS_AGENT_ID: "rn-overlord-1",
    VS_AGENT_TOKEN: "agent-secret-token",
    VS_ROLE: "lead",
    VS_LANE: "vibesquad",
    FAKE_SD_STATE: stateDir,
    FAKE_SD_PORT: String(port),
    FAKE_SD_UNIT: "vibesquad-fake-guard",
    FAKE_SD_HOME: liveHome,
    FAKE_SD_SERVER: dummyServer,
  };
  mkdirSync(liveEnv.TMPDIR, { recursive: true });

  const startRes = spawnSync(fakeCtl, ["--user", "start", "vibesquad-fake-guard.service"], { env: liveEnv, encoding: "utf8" });
  assert.equal(startRes.status, 0);
  const initialPid = Number(readFileSync(path.join(stateDir, "main.pid"), "utf8").trim());
  assert.ok(initialPid > 0);

  try {
    await new Promise((r) => setTimeout(r, 200));
    // Detach restart-runtime via a tiny short-lived launcher so restart-runtime has ppid=1/subreaper (no test-runner ancestor),
    // matching a real detached `vs restart` launched by the server or an agent shell.
    const scriptPath = path.resolve(import.meta.dirname, "..", "scripts", "restart-runtime.mjs");
    const logFile = path.join(liveHome, "restart.log");
    const launcher = spawnSync(process.execPath, [
      "-e",
      `const { spawn } = require("node:child_process");
       const c = spawn(process.execPath, [process.argv[1], "--log", process.argv[2], "--vs-home", process.argv[3], "--home", process.argv[4], "--out-dir", process.argv[3], "--config-dir", process.argv[5], "--port", process.argv[6], "--no-wait", "--no-resume", "--boot-timeout", "5"], { detached: true, stdio: "ignore", env: process.env });
       c.unref();`,
      scriptPath, logFile, liveHome, path.join(liveHome, "runner"), cfgDir, String(port),
    ], { env: liveEnv, encoding: "utf8" });
    assert.equal(launcher.status, 0, launcher.stderr);

    // Wait for restart-<ts>.json to appear (restarted through fake systemctl!)
    let resultDoc = null;
    // Measured 8.65s isolated (detached restart + fake systemctl + bootWait backoff); leave headroom under load.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const files = existsSync(liveHome) ? (await import("node:fs")).readdirSync(liveHome).filter((f) => /^restart-.*\.json$/.test(f)) : [];
      if (files.length) {
        resultDoc = JSON.parse(readFileSync(path.join(liveHome, files[0]), "utf8"));
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(resultDoc, `expected restart result json; log=${existsSync(logFile) ? readFileSync(logFile, "utf8") : "(missing)"}`);
    assert.equal(resultDoc.serverRestarted, true, JSON.stringify(resultDoc));
    assert.equal(resultDoc.relaunch?.mode, "systemd", JSON.stringify(resultDoc.relaunch));
    const newPid = Number(readFileSync(path.join(stateDir, "main.pid"), "utf8").trim());
    assert.ok(newPid > 0 && newPid !== initialPid, `expected new dummy server pid (was ${initialPid}, now ${newPid})`);

    const calls = readFileSync(path.join(stateDir, "systemctl.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).args.join(" "));
    assert.ok(calls.some((c) => c === "--user stop vibesquad-fake-guard.service"), `expected stop call: ${JSON.stringify(calls)}`);
    assert.ok(calls.filter((c) => c === "--user start vibesquad-fake-guard.service").length >= 2, `expected restart start call: ${JSON.stringify(calls)}`);
  } finally {
    spawnSync(fakeCtl, ["--user", "stop", "vibesquad-fake-guard.service"], { env: liveEnv, encoding: "utf8" });
  }
});

// ---- 5. Hub78: failed start wait never leaves the systemd unit stopped and nothing serving --------------------------

test("startServerAndWait: never stops an active unit server that is serving HTTP (e.g. 503 degraded) when boot wait times out", async () => {
  const outDir = tmp("vs-hub78-serving-");
  const cfgDir = tmp("vs-hub78-cfg-");
  const liveHome = "/fake/hub78-live-home";
  const unitPid = 4001;
  const alive = new Set();
  const sdCalls = [];
  let unitActive = false;
  let detachedSpawns = 0;

  const sd = {
    ctl: (args) => {
      sdCalls.push(args.join(" "));
      const [verb] = args;
      if (verb === "show") {
        return {
          status: 0,
          stderr: "",
          stdout: [
            "LoadState=loaded",
            `ActiveState=${unitActive ? "active" : "inactive"}`,
            `SubState=${unitActive ? "running" : "dead"}`,
            "UnitFileState=enabled",
            `MainPID=${unitActive ? unitPid : 0}`,
            "ControlGroup=/user.slice/vibesquad.service",
            `Environment=VIBESQUAD_PORT=49301 VIBESQUAD_START_RUNNER=0 VIBESQUAD_HOME=${liveHome}`,
            "EnvironmentFiles=",
            `WorkingDirectory=${outDir}`,
            "KillMode=process",
          ].join("\n") + "\n",
        };
      }
      if (verb === "start") { unitActive = true; alive.add(unitPid); return { status: 0, stdout: "", stderr: "" }; }
      if (verb === "stop") { unitActive = false; alive.delete(unitPid); return { status: 0, stdout: "", stderr: "" }; }
      return { status: 1, stdout: "", stderr: "unexpected" };
    },
    cgroup: (pid) => (pid === unitPid ? "0::/user.slice/vibesquad.service\n" : ""),
  };

  let nowMs = 1_700_000_000_000;
  const r = await restartRuntime(
    { home: path.join(outDir, "runner"), outDir, vsHome: liveHome, configDir: cfgDir, port: 49301, wait: false, resume: false, stopTimeoutSec: 1, serverBootMs: 500 },
    {
      platform: "linux",
      systemd: sd,
      now: () => nowMs,
      sleep: async (ms) => { nowMs += ms; },
      pidAlive: (p) => alive.has(p),
      procInfo: (p) => (alive.has(p) ? { pid: p, ppid: 1, cmd: "node server/serve.mjs" } : null),
      procEnv: (p) => (alive.has(p) ? { VIBESQUAD_HOME: liveHome } : null),
      listenerPid: () => (unitActive ? unitPid : null),
      httpCall: async () => (unitActive ? { status: 503, body: { ok: false, distReady: false } } : Promise.reject(new Error("ECONNREFUSED"))),
      spawnDetached: () => { detachedSpawns++; return 4002; },
    },
    { PATH: process.env.PATH, VIBESQUAD_HOME: liveHome, VIBESQUAD_DESKTOP_CONFIG_DIR: cfgDir },
    () => {},
  );

  assert.equal(r.ok, false, "restart must report failure when /api/health stays 503");
  assert.equal(unitActive, true, "serving unit must remain active (never stopped)");
  assert.equal(detachedSpawns, 0, "must not launch detached fallback when unit is serving");
  assert.deepEqual(sdCalls.filter((c) => !c.startsWith("show")), ["start vibesquad.service"], "no systemctl stop of serving unit");
  assert.equal(r.relaunch.keptServingUnit?.status, 503);
  assert.equal(r.relaunch.keptServingUnit?.pid, unitPid);
  assert.match(r.errors.join("\n"), /kept unit running instead of stopping it for a detached fallback/);
});

test("startServerAndWait: when detached fallback dies or times out after stopping unit, restarts the unit and reports restart failed", async () => {
  for (const mode of ["fallback-dies", "fallback-times-out", "fallback-spawn-throws"]) {
    const outDir = tmp(`vs-hub78-${mode}-`);
    const cfgDir = tmp(`vs-hub78-cfg-`);
    const liveHome = "/fake/hub78-live-home";
    const unitPid = 4101;
    const fallbackPid = 4102;
    const alive = new Set();
    const sdCalls = [];
    const termed = [];
    let unitActive = false;

    const sd = {
      ctl: (args) => {
        sdCalls.push(args.join(" "));
        const [verb] = args;
        if (verb === "show") {
          return {
            status: 0,
            stderr: "",
            stdout: [
              "LoadState=loaded",
              `ActiveState=${unitActive ? "active" : "inactive"}`,
              `SubState=${unitActive ? "running" : "dead"}`,
              "UnitFileState=enabled",
              `MainPID=${unitActive ? unitPid : 0}`,
              "ControlGroup=/user.slice/vibesquad.service",
              `Environment=VIBESQUAD_PORT=49302 VIBESQUAD_START_RUNNER=0 VIBESQUAD_HOME=${liveHome}`,
              "EnvironmentFiles=",
              `WorkingDirectory=${outDir}`,
              "KillMode=process",
            ].join("\n") + "\n",
          };
        }
        if (verb === "start") { unitActive = true; alive.add(unitPid); return { status: 0, stdout: "", stderr: "" }; }
        if (verb === "stop") { unitActive = false; alive.delete(unitPid); return { status: 0, stdout: "", stderr: "" }; }
        return { status: 1, stdout: "", stderr: "unexpected" };
      },
      cgroup: (pid) => (pid === unitPid ? "0::/user.slice/vibesquad.service\n" : ""),
    };

    let nowMs = 1_700_000_000_000;
    const r = await restartRuntime(
      { home: path.join(outDir, "runner"), outDir, vsHome: liveHome, configDir: cfgDir, port: 49302, wait: false, resume: false, stopTimeoutSec: 1, serverBootMs: 500 },
      {
        platform: "linux",
        systemd: sd,
        now: () => nowMs,
        sleep: async (ms) => { nowMs += ms; },
        pidAlive: (p) => alive.has(p),
        procInfo: (p) => (alive.has(p) ? { pid: p, ppid: 1, cmd: "node server/serve.mjs" } : null),
        procEnv: (p) => (alive.has(p) ? { VIBESQUAD_HOME: liveHome } : null),
        listenerPid: () => null,
        httpCall: async () => { throw new Error("ECONNREFUSED"); },
        termGracefully: (p) => { termed.push(p); alive.delete(p); },
        spawnDetached: (_cmd, _args, o) => {
          if (mode === "fallback-spawn-throws") throw new Error("spawn ENOENT");
          if (mode === "fallback-dies") {
            o?.onExit?.({ code: 1, signal: null });
            return fallbackPid;
          }
          alive.add(fallbackPid);
          return fallbackPid;
        },
      },
      { PATH: process.env.PATH, VIBESQUAD_HOME: liveHome, VIBESQUAD_DESKTOP_CONFIG_DIR: cfgDir },
      () => {},
    );

    assert.equal(r.ok, false, `${mode}: restart must still report failure`);
    assert.equal(unitActive, true, `${mode}: unit must be restarted, never left stopped`);
    assert.deepEqual(
      sdCalls.filter((c) => !c.startsWith("show")),
      ["start vibesquad.service", "stop vibesquad.service", "start vibesquad.service"],
      `${mode}: expected start -> stop (for fallback) -> start (recovery)`,
    );
    assert.equal(r.relaunch.recovery?.attempted, true, mode);
    assert.equal(r.relaunch.recovery?.status, 0, mode);
    if (mode === "fallback-times-out") {
      assert.deepEqual(termed, [fallbackPid], "still-alive unhealthy detached fallback stopped before restarting unit");
    }
  }
});
