// OS-owned mutex for scripts/restart-runtime.mjs (idea-4002).
// Uses real child processes, stubbed deps, and temp dirs only (never ~/.vibesquad, never systemctl, never real restarts).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPT_URL = new URL("../scripts/restart-runtime.mjs", import.meta.url).href;

const tmpDirs = [];
const spawnedPids = new Set();
test.after(() => {
  for (const pid of spawnedPids) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});

function makeDir(prefix = "vs-rmx-") {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function makeWorldDirs() {
  const root = makeDir();
  const outDir = path.join(root, "out");
  const home = path.join(root, "home");
  const configDir = path.join(root, "cfg");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  return { root, outDir, home, configDir, lockFile: path.join(outDir, "restart-runtime.lock") };
}

function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (existsSync(file)) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${file}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function runChild(modeConfig) {
  const workerSource = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { spawn } from 'node:child_process';
    import { setTimeout as delay } from 'node:timers/promises';

    const cfg = JSON.parse(process.env.RMX_CFG);

    // Optional pause right before writing or removing restart-runtime.lock.
    if (cfg.pauseBeforeLockFile || cfg.pauseBeforeRmLock) {
      const target = cfg.pauseBeforeRmLock ? 'rmSync' : 'openSync';
      const orig = fs[target];
      let pausedOnce = false;
      fs[target] = function patched(file, ...rest) {
        const match = cfg.pauseBeforeRmLock ? String(file) === cfg.lockFile : (String(file) === cfg.lockFile && rest[0] === 'wx');
        if (!pausedOnce && match) {
          pausedOnce = true;
          fs.writeFileSync(cfg.pausedSignal, String(process.pid));
          const sab = new Int32Array(new SharedArrayBuffer(4));
          const end = Date.now() + 5000;
          while (!fs.existsSync(cfg.releaseSignal) && Date.now() < end) Atomics.wait(sab, 0, 0, 15);
        }
        return orig.apply(this, arguments);
      };
      syncBuiltinESMExports();
    }

    // Optional signal right when net.createServer().listen hits EADDRINUSE.
    if (cfg.signalOnBusy) {
      const netMod = (await import('node:net')).default;
      const origCreate = netMod.createServer;
      let signaled = false;
      netMod.createServer = function patchedCreate(...args) {
        const srv = origCreate.apply(this, args);
        srv.once('error', (e) => {
          if (!signaled && e?.code === 'EADDRINUSE') {
            signaled = true;
            fs.writeFileSync(cfg.signalOnBusy, String(process.pid));
          }
        });
        return srv;
      };
      syncBuiltinESMExports();
    }

    const { restartRuntime } = await import(${JSON.stringify(SCRIPT_URL)});

    // Optional barrier so all children reach restartRuntime at nearly the same instant.
    if (cfg.startGateFile) {
      if (cfg.readyFile) fs.writeFileSync(cfg.readyFile, String(process.pid));
      const end = Date.now() + 5000;
      while (!fs.existsSync(cfg.startGateFile) && Date.now() < end) {
        await delay(2);
      }
    }

    const sleepMs = cfg.sleepInBodyMs ?? 0;
    const nowOffsetMs = cfg.nowOffsetMs ?? 0;
    const logs = [];
    const env = {
      ...process.env,
      VIBESQUAD_HOME: cfg.outDir,
      VIBESQUAD_SYSTEMD_UNIT: 'off',
    };
    const deps = {
      systemd: null,
      now: () => Date.now() + nowOffsetMs,
      sleep: (ms) => delay(cfg.realSleep ? ms : Math.min(ms, 20)),
      coord: async () => ({}),
      listenerPid: () => {
        if (cfg.entriesFile) {
          fs.appendFileSync(cfg.entriesFile, process.pid + '\\n');
        }
        if (cfg.enteredSignal) {
          fs.writeFileSync(cfg.enteredSignal, String(process.pid));
        }
        if (cfg.spawnGrandchildFile) {
          const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
            detached: true,
            stdio: 'ignore',
          });
          gc.unref();
          fs.writeFileSync(cfg.spawnGrandchildFile, String(gc.pid));
        }
        if (cfg.holdInBodySignal) {
          const sab = new Int32Array(new SharedArrayBuffer(4));
          const end = Date.now() + (cfg.holdMaxMs ?? 10000);
          while (!fs.existsSync(cfg.holdInBodySignal) && Date.now() < end) {
            Atomics.wait(sab, 0, 0, 15);
          }
        }
        if (sleepMs > 0) {
          const sab = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(sab, 0, 0, sleepMs);
        }
        // Return a non-serve pid so restart stops cleanly without touching any server or spawning anything.
        return 999999;
      },
      procInfo: (pid) => pid === 999999 ? { pid, ppid: 1, cmd: 'not-serve-stub' } : null,
      spawnDetached: () => { throw new Error('stub spawnDetached should never be called'); },
      killHard: () => {},
      termGracefully: () => {},
    };

    const r = await restartRuntime(
      { home: cfg.home, outDir: cfg.outDir, configDir: cfg.configDir, wait: false, resume: false, port: 49999, stopTimeoutSec: 1, bootTimeoutSec: 1 },
      deps,
      env,
      (line) => logs.push(line)
    );
    const out = {
      pid: process.pid,
      ok: r.ok,
      alreadyRunning: !!r.alreadyRunning,
      errors: r.errors,
      steps: r.steps.map((s) => s.step),
      logs,
    };
    process.stdout.write(JSON.stringify(out) + '\\n');
  `;

  const child = spawn(process.execPath, ["--input-type=module", "-e", workerSource], {
    env: {
      ...process.env,
      VIBESQUAD_SYSTEMD_UNIT: "off",
      RMX_CFG: JSON.stringify(modeConfig),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawnedPids.add(child.pid);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const done = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      spawnedPids.delete(child.pid);
      let parsed = null;
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length) {
        try { parsed = JSON.parse(lines.at(-1)); } catch {}
      }
      resolve({ pid: child.pid, code, signal, stdout, stderr, result: parsed });
    });
  });
  return { child, done };
}

function readEntries(entriesFile) {
  if (!existsSync(entriesFile)) return [];
  return readFileSync(entriesFile, "utf8").split(/\r?\n/).filter(Boolean);
}

const hasOsName = process.platform === "linux" || process.platform === "win32";
const skipWithoutOsName = hasOsName ? false : `OS restart mutex only runs on linux/win32 (host: ${process.platform})`;

function stubDeps({ onEnter, nowOffsetMs = 0, now, sleep, pidAlive } = {}) {
  return {
    systemd: null,
    now: now ?? (() => Date.now() + nowOffsetMs),
    sleep: sleep ?? (() => Promise.resolve()),
    ...(pidAlive ? { pidAlive } : {}),
    coord: async () => ({}),
    listenerPid: () => {
      if (onEnter) onEnter();
      return 999999;
    },
    procInfo: (pid) => (pid === 999999 ? { pid, ppid: 1, cmd: "not-serve-stub" } : null),
    spawnDetached: () => { throw new Error("stub spawnDetached should never be called"); },
    killHard: () => {},
    termGracefully: () => {},
  };
}

async function osSocketPath(outDir, platform = process.platform) {
  const { restartPipePath } = await import(SCRIPT_URL);
  return restartPipePath(outDir, platform);
}

async function tryBindSocket(outDir, platform = process.platform) {
  const sockPath = await osSocketPath(outDir, platform);
  return new Promise((resolve) => {
    const srv = net.createServer((s) => s.destroy());
    srv.once("error", (e) => resolve({ ok: false, code: e.code }));
    srv.listen({ path: sockPath, exclusive: true }, () => {
      srv.close(() => resolve({ ok: true }));
    });
  });
}

test("dead holder lock file + 8 children together: exactly one enters, 7 say already-running (x10)", { skip: skipWithoutOsName }, async () => {
  for (let round = 1; round <= 10; round++) {
    const dirs = makeWorldDirs();
    const entriesFile = path.join(dirs.root, "entries.log");
    const enteredSignal = path.join(dirs.root, "entered");
    const holdInBodySignal = path.join(dirs.root, "hold-release");
    const gateFile = path.join(dirs.root, "go");
    writeFileSync(dirs.lockFile, JSON.stringify({ pid: 4999999, at: Date.now() }));

    const readyFiles = Array.from({ length: 8 }, (_, i) => path.join(dirs.root, `ready-${i}`));
    const children = readyFiles.map((readyFile) =>
      runChild({ ...dirs, entriesFile, startGateFile: gateFile, readyFile, enteredSignal, holdInBodySignal })
    );
    await Promise.all(readyFiles.map((f) => waitForFile(f)));
    writeFileSync(gateFile, "go");

    await waitForFile(enteredSignal);
    const holderPid = Number(readFileSync(enteredSignal, "utf8").trim());
    // Wait until all 7 losers finish (refusing at once with no wait), then release the winner.
    await Promise.all(children.filter((c) => c.child.pid !== holderPid).map((c) => c.done));
    writeFileSync(holdInBodySignal, "go");

    const outcomes = await Promise.all(children.map((c) => c.done));
    const entries = readEntries(entriesFile);
    const refused = outcomes.filter((o) => o.result?.alreadyRunning === true);
    assert.equal(entries.length, 1, `round ${round}: expected 1 entry, got ${entries.length} (${entries.join(",")}); stderr=${outcomes.map((o) => o.stderr).filter(Boolean).join(" | ")}`);
    assert.equal(refused.length, 7, `round ${round}: expected 7 already-running, got ${refused.length}; results=${JSON.stringify(outcomes.map((o) => o.result?.errors))}`);
    assert.ok(refused.every((o) => o.result.logs.some((l) => l.includes('"reason":"already-running"'))), `round ${round}: guard outcome must be already-running`);
    assert.equal(existsSync(dirs.lockFile), false, `round ${round}: lock file cleaned up`);
  }
});

test("no lock file + 8 children together, one paused between taking OS name and writing lock file: still exactly one", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const entriesFile = path.join(dirs.root, "entries.log");
  const pausedSignal = path.join(dirs.root, "paused");
  const releaseSignal = path.join(dirs.root, "release");
  const enteredSignal = path.join(dirs.root, "entered");
  const holdInBodySignal = path.join(dirs.root, "hold-release");
  const gateFile = path.join(dirs.root, "go");

  const holder = runChild({
    ...dirs,
    entriesFile,
    pauseBeforeLockFile: true,
    pausedSignal,
    releaseSignal,
    enteredSignal,
    holdInBodySignal,
  });
  await waitForFile(pausedSignal);
  assert.equal(existsSync(dirs.lockFile), false, "holder has the OS name but has not written lock file yet");

  const readyFiles = Array.from({ length: 7 }, (_, i) => path.join(dirs.root, `ready-${i}`));
  const contenders = readyFiles.map((readyFile) => runChild({ ...dirs, entriesFile, readyFile, startGateFile: gateFile }));
  await Promise.all(readyFiles.map((f) => waitForFile(f)));
  writeFileSync(gateFile, "go");
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(existsSync(dirs.lockFile), false, "still no lock file while holder is paused");
  assert.equal(readEntries(entriesFile).length, 0, "no contender entered restart body");

  writeFileSync(releaseSignal, "go");
  await waitForFile(enteredSignal);
  const contenderOutcomes = await Promise.all(contenders.map((c) => c.done));
  assert.equal(contenderOutcomes.filter((o) => o.result?.alreadyRunning).length, 7, "all 7 contenders must be refused");
  assert.ok(contenderOutcomes.every((o) => o.result.logs.some((l) => l.includes('"reason":"already-running"'))));

  writeFileSync(holdInBodySignal, "go");
  const holderOut = await holder.done;
  assert.equal(holderOut.result?.alreadyRunning, false, `holder stderr=${holderOut.stderr}`);
  assert.deepEqual(readEntries(entriesFile), [String(holder.child.pid)], "only holder entered restart body");
  assert.equal(existsSync(dirs.lockFile), false, "lock file cleaned up");
});

test("holder killed with SIGKILL: next run enters at once even with stale lock file left behind", async () => {
  const dirs = makeWorldDirs();
  const entriesFile = path.join(dirs.root, "entries.log");
  const enteredSignal = path.join(dirs.root, "entered");
  const holdInBodySignal = path.join(dirs.root, "release");

  const holder = runChild({ ...dirs, entriesFile, enteredSignal, holdInBodySignal });
  await waitForFile(enteredSignal);
  assert.equal(existsSync(dirs.lockFile), true, "holder wrote lock file");
  const holderPid = holder.child.pid;

  holder.child.kill("SIGKILL");
  const killed = await holder.done;
  assert.equal(killed.signal, "SIGKILL");
  assert.equal(JSON.parse(readFileSync(dirs.lockFile, "utf8")).pid, holderPid, "dead holder lock file remains");

  const next = await runChild({ ...dirs, entriesFile }).done;
  assert.equal(next.result?.alreadyRunning, false, `next run should enter; stderr=${next.stderr}`);
  assert.equal(readEntries(entriesFile).length, 2, "both holder and next run entered");
  assert.equal(existsSync(dirs.lockFile), false, "next run released lock file");
});

test("holder finishes quickly while contender already refused: contender does not run a second restart", async () => {
  const dirs = makeWorldDirs();
  const entriesFile = path.join(dirs.root, "entries.log");
  const enteredSignal = path.join(dirs.root, "entered");
  const holdInBodySignal = path.join(dirs.root, "release");

  const holder = runChild({ ...dirs, entriesFile, enteredSignal, holdInBodySignal });
  await waitForFile(enteredSignal);

  const contender = await runChild({ ...dirs, entriesFile }).done;
  assert.equal(contender.result?.alreadyRunning, true);

  writeFileSync(holdInBodySignal, "go");
  await holder.done;
  await new Promise((r) => setTimeout(r, 100));

  assert.deepEqual(readEntries(entriesFile), [String(holder.child.pid)], "only one restart entered");
});

test("holder alive with lock `at` 44 minutes old is refused; 46 minutes old with busy name is also refused", async () => {
  for (const ageMin of [44, 46]) {
    const dirs = makeWorldDirs();
    const entriesFile = path.join(dirs.root, "entries.log");
    const enteredSignal = path.join(dirs.root, "entered");
    const holdInBodySignal = path.join(dirs.root, "release");
    const holder = runChild({ ...dirs, entriesFile, enteredSignal, holdInBodySignal, nowOffsetMs: -ageMin * 60000 });
    await waitForFile(enteredSignal);
    const holderPid = holder.child.pid;
    const contender = await runChild({ ...dirs, entriesFile }).done;
    assert.equal(contender.result?.alreadyRunning, true, `${ageMin}m old lock with busy name must be refused`);
    const fixedMsg = `another restart is already running; if it has been going for more than 45 minutes it may be stuck, and the lock file at ${dirs.lockFile} names its pid`;
    assert.ok(contender.result.logs.some((l) => l.includes(fixedMsg)), `should emit fixed busy message naming ${dirs.lockFile}`);
    assert.ok(!contender.result.logs.some((l) => l.includes(`pid ${holderPid}`)), `busy refusal must not name holder pid ${holderPid}`);
    assert.deepEqual(readEntries(entriesFile), [String(holderPid)], "contender must not enter");
    writeFileSync(holdInBodySignal, "go");
    await holder.done;
  }
});

test("in-process sequential runs: name is free after success, exception under lock, already-running, and lock-failed", { skip: skipWithoutOsName }, async () => {
  const { restartRuntime } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");

  // 1. Success -> second run works immediately
  {
    const dirs = makeWorldDirs();
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    let entered = 0;
    await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; } }), env, () => {});
    assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "name free after first run");
    await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; } }), env, () => {});
    assert.equal(entered, 2, "both sequential runs entered");
    assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "name free after second run");
  }

  // 2. Exception under lock -> name freed and lock file removed
  {
    const dirs = makeWorldDirs();
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    const r1 = await restartRuntime(opts, stubDeps({ onEnter: () => { throw new Error("boom under lock"); } }), env, () => {});
    assert.equal(r1.ok, false);
    assert.equal(existsSync(dirs.lockFile), false, "lock file removed after exception");
    assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "name free after exception");
    let entered = 0;
    await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; } }), env, () => {});
    assert.equal(entered, 1, "run after exception entered");
  }

  // 3. Base already-running early return -> name freed
  {
    const dirs = makeWorldDirs();
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    writeFileSync(dirs.lockFile, JSON.stringify({ pid: 555555, at: Date.now() }));
    const logs = [];
    const r1 = await restartRuntime(opts, { ...stubDeps(), pidAlive: (p) => p === 555555 }, env, (line) => logs.push(line));
    assert.equal(r1.alreadyRunning, true);
    assert.ok(logs.some((l) => l.includes("pid 555555")), "live holder refusal after owning OS name must keep naming pid");
    assert.equal(existsSync(dirs.lockFile), true, "EEXIST for live holder must leave lock file intact");
    assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "name free after already-running early return");
    rmSync(dirs.lockFile, { force: true });
    let entered = 0;
    await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; } }), env, () => {});
    assert.equal(entered, 1);
  }

  // 4. Base lock-failed early return -> name freed
  {
    const dirs = makeWorldDirs();
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    const origOpen = fs.default.openSync;
    fs.default.openSync = function patched(file, flags) {
      if (String(file) === dirs.lockFile && flags === "wx") {
        throw Object.assign(new Error("cannot create lock"), { code: "EACCES" });
      }
      return origOpen.apply(this, arguments);
    };
    syncBuiltinESMExports();
    let r1;
    try {
      r1 = await restartRuntime(opts, stubDeps(), env, () => {});
    } finally {
      fs.default.openSync = origOpen;
      syncBuiltinESMExports();
    }
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.includes("could not take restart lock"));
    assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "name free after lock-failed early return");
    let entered = 0;
    await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; } }), env, () => {});
    assert.equal(entered, 1);
  }
});

test("grandchild process started by holder does not keep the name after holder exits", { skip: skipWithoutOsName }, async () => {
  const { takeRestartName } = await import(SCRIPT_URL);
  const dirs = makeWorldDirs();
  const entriesFile = path.join(dirs.root, "entries.log");
  const gcFile = path.join(dirs.root, "grandchild.pid");

  const holder = await runChild({ ...dirs, entriesFile, spawnGrandchildFile: gcFile }).done;
  assert.equal(holder.result?.alreadyRunning, false, `holder stderr=${holder.stderr}`);
  const gcPid = Number(readFileSync(gcFile, "utf8").trim());
  assert.ok(Number.isInteger(gcPid) && gcPid > 0);
  spawnedPids.add(gcPid);
  let srv = null;
  try {
    // Confirm grandchild is still alive
    assert.doesNotThrow(() => process.kill(gcPid, 0), "grandchild must still be alive");
    // M2: takeRestartName must return a server on the first try with no waiting
    srv = await takeRestartName(dirs.outDir);
    assert.ok(srv && srv !== "busy", `expected server on first try while grandchild alive, got ${srv}`);
    assert.equal(typeof srv.close, "function", "takeRestartName must return a net.Server");
  } finally {
    if (srv && typeof srv.close === "function") await new Promise((r) => srv.close(() => r()));
    try { process.kill(gcPid, "SIGKILL"); } catch {}
    spawnedPids.delete(gcPid);
  }
});

test("three-process H1: A holds aged lock, B sees EADDRINUSE, A finishes, C takes name and enters, B resumes -> B refuses and leaves C lock untouched", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const entriesFile = path.join(dirs.root, "entries.log");
  const aEntered = path.join(dirs.root, "a-entered");
  const aRelease = path.join(dirs.root, "a-release");
  const bPaused = path.join(dirs.root, "b-paused");
  const bRelease = path.join(dirs.root, "b-release");
  const cEntered = path.join(dirs.root, "c-entered");
  const cRelease = path.join(dirs.root, "c-release");

  const procA = runChild({ ...dirs, entriesFile, enteredSignal: aEntered, holdInBodySignal: aRelease, nowOffsetMs: -46 * 60000 });
  await waitForFile(aEntered);

  const procB = runChild({ ...dirs, entriesFile, pauseBeforeRmLock: true, pausedSignal: bPaused, releaseSignal: bRelease });
  const bRace = await Promise.race([
    waitForFile(bPaused, 4000).then(() => "paused"),
    procB.done.then((out) => ({ out })),
  ]);

  if (bRace === "paused") {
    writeFileSync(aRelease, "go");
    await procA.done;
    const procC = runChild({ ...dirs, entriesFile, enteredSignal: cEntered, holdInBodySignal: cRelease });
    await waitForFile(cEntered);
    const cLockBefore = readFileSync(dirs.lockFile, "utf8");
    writeFileSync(bRelease, "go");
    const outB = await procB.done;
    const cLockAfter = existsSync(dirs.lockFile) ? readFileSync(dirs.lockFile, "utf8") : null;
    writeFileSync(cRelease, "go");
    await procC.done;
    assert.equal(outB.result?.alreadyRunning, true, `B must refuse; entries=${readEntries(entriesFile).join(",")}`);
    assert.equal(cLockAfter, cLockBefore, "C's fresh lock file must stay untouched");
    assert.deepEqual(readEntries(entriesFile), [String(procA.child.pid), String(procC.child.pid)]);
    return;
  }

  assert.equal(bRace.out.result?.alreadyRunning, true, `B must refuse; stderr=${bRace.out.stderr}`);
  writeFileSync(aRelease, "go");
  await procA.done;
  const procC = runChild({ ...dirs, entriesFile, enteredSignal: cEntered, holdInBodySignal: cRelease });
  await waitForFile(cEntered);
  assert.equal(JSON.parse(readFileSync(dirs.lockFile, "utf8")).pid, procC.child.pid, "C owns lock file");
  writeFileSync(cRelease, "go");
  await procC.done;
  assert.deepEqual(readEntries(entriesFile), [String(procA.child.pid), String(procC.child.pid)]);
});

test("free OS name with 46-minute-old live lock file is taken over (base rule)", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
  let entered = 0;
  writeFileSync(dirs.lockFile, JSON.stringify({ pid: 555555, at: Date.now() - 46 * 60000 }));
  const r = await restartRuntime(
    { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 },
    stubDeps({ onEnter: () => { entered += 1; }, pidAlive: (p) => p === 555555 }),
    env,
    () => {}
  );
  assert.equal(r.alreadyRunning, undefined, "free name with 46m old file must take over");
  assert.equal(entered, 1);
  assert.equal(existsSync(dirs.lockFile), false);
});

test("directory at lock-file path: first call throws as on base; after removing it, same process can run at once", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
  const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
  mkdirSync(dirs.lockFile);

  await assert.rejects(
    () => restartRuntime(opts, stubDeps(), env, () => {}),
    (err) => err && (err.code === "ERR_FS_EISDIR" || err.code === "EISDIR")
  );
  assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "name must be released when lock-file block throws");

  rmSync(dirs.lockFile, { recursive: true, force: true });
  let entered = 0;
  const r2 = await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; } }), env, () => {});
  assert.equal(r2.alreadyRunning, undefined, "retry in same process must not be blocked");
  assert.equal(entered, 1, "retry entered");
});

test("R7 lock table: missing, empty-old-mtime, unreadable, stale-46m, EACCES", async (t) => {
  const { restartRuntime } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");

  const cases = [
    { name: "busy + missing file refuses", setup: "missing", codes: ["EADDRINUSE"], expect: { reason: "already-running", fixedBusy: true, entered: 0, sleeps: 0 } },
    { name: "busy + empty file with 24h old mtime refuses", setup: "empty-old", codes: ["EADDRINUSE"], expect: { reason: "already-running", fixedBusy: true, entered: 0, sleeps: 0, preserveFile: true } },
    { name: "busy + unreadable file refuses", setup: "unreadable", codes: ["EADDRINUSE"], expect: { reason: "already-running", fixedBusy: true, entered: 0, sleeps: 0, preserveFile: true } },
    { name: "busy + recorded holder 46 min old refuses with fixed message", setup: "stale-46m", codes: ["EADDRINUSE"], expect: { reason: "already-running", fixedBusy: true, forbidParts: ["46 min", "pid 555555", "by hand"], entered: 0, sleeps: 0, preserveFile: true } },
    { name: "bind error EACCES refuses with lock-failed and never touches the lock file", setup: "young", codes: ["EACCES"], expect: { reason: "lock-failed", codeInMsg: "EACCES", entered: 0, sleeps: 0, preserveFile: true } },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      const dirs = makeWorldDirs();
      const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
      const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
      const origCreateServer = net.createServer;
      const origReadFileSync = fs.default.readFileSync;
      let clock = Date.now();
      let entered = 0;
      let sleeps = 0;
      let attempt = 0;
      let lockReads = 0;
      let beforeContent = null;
      let beforeMtime = null;

      if (row.setup === "empty-old") {
        writeFileSync(dirs.lockFile, "");
        const oldTime = new Date(clock - 24 * 60 * 60 * 1000);
        utimesSync(dirs.lockFile, oldTime, oldTime);
        beforeContent = "";
        beforeMtime = statSync(dirs.lockFile).mtimeMs;
      } else if (row.setup === "unreadable") {
        writeFileSync(dirs.lockFile, JSON.stringify({ pid: 555555, at: clock - 46 * 60000 }));
        beforeContent = origReadFileSync(dirs.lockFile, "utf8");
        beforeMtime = statSync(dirs.lockFile).mtimeMs;
      } else if (row.setup === "stale-46m") {
        beforeContent = JSON.stringify({ pid: 555555, at: clock - 46 * 60000 });
        writeFileSync(dirs.lockFile, beforeContent);
        beforeMtime = statSync(dirs.lockFile).mtimeMs;
      } else if (row.setup === "young") {
        beforeContent = JSON.stringify({ pid: 555555, at: clock });
        writeFileSync(dirs.lockFile, beforeContent);
        beforeMtime = statSync(dirs.lockFile).mtimeMs;
      }

      fs.default.readFileSync = function patchedRead(file, enc) {
        if (String(file) === dirs.lockFile) {
          lockReads += 1;
          if (row.setup === "unreadable") throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        return origReadFileSync.apply(this, arguments);
      };
      syncBuiltinESMExports();

      net.createServer = () => {
        const ee = new EventEmitter();
        ee.listen = () => {
          const code = row.codes[Math.min(attempt, row.codes.length - 1)];
          attempt += 1;
          setImmediate(() => ee.emit("error", Object.assign(new Error(`err ${code}`), { code })));
          return ee;
        };
        ee.unref = () => ee;
        ee.close = (cb) => cb?.();
        return ee;
      };

      const logs = [];
      let r;
      try {
        r = await restartRuntime(
          opts,
          {
            ...stubDeps({
              onEnter: () => { entered += 1; },
              now: () => clock,
              sleep: (ms) => { clock += ms; sleeps += 1; return Promise.resolve(); },
              pidAlive: (p) => p === 555555,
            }),
            platform: "linux",
          },
          env,
          (line) => logs.push(line)
        );
      } finally {
        net.createServer = origCreateServer;
        fs.default.readFileSync = origReadFileSync;
        syncBuiltinESMExports();
      }

      assert.equal(entered, row.expect.entered, "entered count");
      assert.equal(sleeps, row.expect.sleeps, "sleep count");
      assert.equal(lockReads, 0, "busy/bind-error path must do zero reads of the lock file");

      if (row.expect.enter) {
        assert.equal(r.alreadyRunning, undefined, "stale 46m holder must go on");
        assert.equal(existsSync(dirs.lockFile), false, "lock file removed after run");
      } else {
        const guardLine = logs.find((l) => l.includes("restart-runtime guard: "));
        assert.ok(guardLine, `expected guard outcome log; logs=${JSON.stringify(logs)}`);
        assert.ok(guardLine.includes(`"reason":"${row.expect.reason}"`), `expected reason ${row.expect.reason} in ${guardLine}`);
        if (row.expect.reason === "already-running") {
          assert.equal(r.alreadyRunning, true);
        } else {
          assert.equal(r.alreadyRunning, undefined);
          assert.equal(r.ok, false);
        }
        if (row.expect.codeInMsg) {
          assert.ok(guardLine.includes(row.expect.codeInMsg), `expected ${row.expect.codeInMsg} in ${guardLine}`);
        }
        if (row.expect.fixedBusy) {
          const expectedMsg = `vs restart: another restart is already running; if it has been going for more than 45 minutes it may be stuck, and the lock file at ${dirs.lockFile} names its pid`;
          assert.ok(guardLine.includes(expectedMsg), `expected fixed busy message in ${guardLine}`);
        }
        for (const part of row.expect.forbidParts ?? []) {
          assert.ok(!guardLine.includes(part), `did not expect ${part} in ${guardLine}`);
        }
        if (row.expect.preserveFile) {
          assert.equal(existsSync(dirs.lockFile), true, "lock file must remain untouched");
          assert.equal(readFileSync(dirs.lockFile, "utf8"), beforeContent, "lock file contents unchanged");
          assert.equal(statSync(dirs.lockFile).mtimeMs, beforeMtime, "lock file mtime unchanged");
        } else {
          assert.equal(existsSync(dirs.lockFile), false, "missing lock file must not be created");
        }
      }
    });
  }
});

test("R7 H1: two Windows spellings give the same pipe name", async () => {
  const { takeRestartName } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origCreateServer = net.createServer;
  const origRealpath = fs.default.realpathSync;
  const origNative = origRealpath.native;
  const heard = [];
  let nativeCalls = 0;

  const mapPath = (p) => (String(p).includes("upper") ? "C:\\VSData" : "C:\\vsdata");
  const patchedRealpath = Object.assign(
    (p) => mapPath(p),
    { native: (p) => { nativeCalls += 1; return mapPath(p); } }
  );
  fs.default.realpathSync = patchedRealpath;
  syncBuiltinESMExports();

  net.createServer = () => {
    const ee = new EventEmitter();
    ee.listen = (o, cb) => {
      heard.push(o.path);
      setImmediate(() => cb?.());
      return ee;
    };
    ee.unref = () => ee;
    ee.close = (cb) => cb?.();
    return ee;
  };
  try {
    const s1 = await takeRestartName("C:\\upper-dir", "win32");
    const s2 = await takeRestartName("C:\\lower-dir", "win32");
    assert.ok(s1 && s1 !== "busy");
    assert.ok(s2 && s2 !== "busy");
    assert.equal(nativeCalls, 2, "win32 must use realpathSync.native");
    const expected = "\\\\.\\pipe\\vs-restart-" + createHash("sha256").update("c:\\vsdata").digest("hex").slice(0, 32);
    assert.equal(heard[0], expected);
    assert.equal(heard[1], expected);
    assert.equal(heard[0], heard[1], "two Windows spellings must produce the same pipe name");
  } finally {
    net.createServer = origCreateServer;
    origRealpath.native = origNative;
    fs.default.realpathSync = origRealpath;
    syncBuiltinESMExports();
  }
});

test("R7 M2: a non-string configDir throws before taking the OS name and leaves the name free", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
  const opts = { home: dirs.home, outDir: dirs.outDir, configDir: 123, wait: false, resume: false, port: 49999 };

  await assert.rejects(() => restartRuntime(opts, stubDeps(), env, () => {}), TypeError);
  assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "OS name must remain free when configDir is non-string");
  assert.equal(existsSync(dirs.lockFile), false, "lock file must not be created when configDir is non-string");
});

test("M1: cleanup throws (directory at marker path): rejects as on base and releases both name and lock file", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime, takeRestartName } = await import(SCRIPT_URL);
  const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
  const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
  const markerFile = path.join(dirs.configDir, "server.restarting");
  mkdirSync(markerFile, { recursive: true });

  await assert.rejects(
    () => restartRuntime(opts, stubDeps(), env, () => {}),
    (err) => err && (err.code === "ERR_FS_EISDIR" || err.code === "EISDIR")
  );

  assert.equal(existsSync(dirs.lockFile), false, "lock file must be removed when cleanup throws");
  const srv = await takeRestartName(dirs.outDir);
  try {
    assert.ok(srv && srv !== "busy", `expected name released after cleanup throw, got ${srv}`);
  } finally {
    if (srv && typeof srv.close === "function") await new Promise((r) => srv.close(() => r()));
  }
});

test("busy name with no lock file refuses at once with 0 sleeps even if name would be freed on next try", async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const origCreateServer = net.createServer;
  let clock = Date.now();
  let sleeps = 0;
  let entered = 0;
  let listens = 0;
  let closed = 0;

  net.createServer = () => {
    const ee = new EventEmitter();
    ee.listen = (_opts, cb) => {
      listens += 1;
      if (listens === 1) {
        setImmediate(() => ee.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" })));
      } else {
        setImmediate(() => cb?.());
      }
      return ee;
    };
    ee.unref = () => ee;
    ee.close = (cb) => { closed += 1; cb?.(); };
    return ee;
  };
  const logs = [];
  try {
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const r = await restartRuntime(
      { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 },
      {
        ...stubDeps({
          onEnter: () => { entered += 1; },
          now: () => clock,
          sleep: (ms) => { clock += ms; sleeps += 1; return Promise.resolve(); },
        }),
        platform: "linux",
      },
      env,
      (line) => logs.push(line)
    );
    assert.equal(r.alreadyRunning, true, "must refuse immediately when name is busy and no lock file exists");
    assert.equal(entered, 0, "must not enter restart body");
    assert.equal(sleeps, 0, "must refuse with 0 sleeps");
    assert.equal(listens, 1, "must make only one attempt");
    assert.equal(closed, 0, "must not close a name it never owned");
    assert.equal(existsSync(dirs.lockFile), false, "must not create lock file");
    assert.ok(logs.some((l) => l.includes('"reason":"already-running"')));
  } finally {
    net.createServer = origCreateServer;
  }
});

test("two processes: B gets EADDRINUSE before A writes lock file and A finishes at once -> B refuses", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const entriesFile = path.join(dirs.root, "entries.log");
  const pausedSignal = path.join(dirs.root, "a-paused");
  const releaseSignal = path.join(dirs.root, "a-release");
  const bBusySignal = path.join(dirs.root, "b-busy");

  const procA = runChild({
    ...dirs,
    entriesFile,
    pauseBeforeLockFile: true,
    pausedSignal,
    releaseSignal,
  });
  await waitForFile(pausedSignal);
  assert.equal(existsSync(dirs.lockFile), false, "A holds OS name but has not written lock file yet");

  const procB = runChild({
    ...dirs,
    entriesFile,
    signalOnBusy: bBusySignal,
    realSleep: true,
  });
  await waitForFile(bBusySignal);
  assert.equal(existsSync(dirs.lockFile), false, "B hit EADDRINUSE before A wrote its lock file");

  // Release A so it writes its lock file, runs, finishes, and frees both name and lock file immediately.
  writeFileSync(releaseSignal, "go");
  const [outA, outB] = await Promise.all([procA.done, procB.done]);

  assert.equal(outA.result?.alreadyRunning, false, `A stderr=${outA.stderr}`);
  assert.equal(outB.result?.alreadyRunning, true, `B must refuse after EADDRINUSE; entered=${readEntries(entriesFile).length}, B=${JSON.stringify(outB.result)}`);
  assert.ok(outB.result.logs.some((l) => l.includes('"reason":"already-running"')));
  assert.deepEqual(readEntries(entriesFile), [String(procA.child.pid)], "only A may enter restart body");
  assert.equal(existsSync(dirs.lockFile), false, "lock file cleaned up");
});

test("release order removes lock file before releasing OS name, and restart started right after another finished succeeds", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const origCreateServer = net.createServer;
  let lockExistsAtNameRelease = null;

  net.createServer = function patchedCreateServer(...args) {
    const srv = origCreateServer.apply(this, args);
    const origClose = srv.close.bind(srv);
    srv.close = (cb) => {
      lockExistsAtNameRelease = existsSync(dirs.lockFile);
      return origClose(cb);
    };
    return srv;
  };
  try {
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    let entered = 0;
    let sleeps = 0;
    const r1 = await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; }, sleep: () => { sleeps += 1; return Promise.resolve(); } }), env, () => {});
    assert.equal(r1.alreadyRunning, undefined);
    assert.equal(lockExistsAtNameRelease, false, "lock file must be removed before OS name is released");
    assert.equal(existsSync(dirs.lockFile), false, "lock file removed before name release");

    const r2 = await restartRuntime(opts, stubDeps({ onEnter: () => { entered += 1; }, sleep: () => { sleeps += 1; return Promise.resolve(); } }), env, () => {});
    assert.equal(r2.alreadyRunning, undefined, "restart started right after previous finished must succeed");
    assert.equal(entered, 2);
    assert.equal(sleeps, 0);
  } finally {
    net.createServer = origCreateServer;
  }

  // Also verify across two sequential child processes.
  const childDirs = makeWorldDirs();
  const entriesFile = path.join(childDirs.root, "entries.log");
  const first = await runChild({ ...childDirs, entriesFile }).done;
  const second = await runChild({ ...childDirs, entriesFile }).done;
  assert.equal(first.result?.alreadyRunning, false, `first stderr=${first.stderr}`);
  assert.equal(second.result?.alreadyRunning, false, `second stderr=${second.stderr}`);
  assert.equal(readEntries(entriesFile).length, 2, "both sequential child restarts entered");
});

test("H1 cleanup race: A paused in cleanup still holds OS name, B refuses until A lets go, and A never deletes B's lock file", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const entriesFile = path.join(dirs.root, "entries.log");
  const aPaused = path.join(dirs.root, "a-paused");
  const aRelease = path.join(dirs.root, "a-release");
  const bEntered = path.join(dirs.root, "b-entered");
  const bRelease = path.join(dirs.root, "b-release");

  // A holds an aged lock (>45m) and pauses in cleanup before rmSync(lockFile).
  const procA = runChild({
    ...dirs,
    entriesFile,
    pauseBeforeRmLock: true,
    pausedSignal: aPaused,
    releaseSignal: aRelease,
    nowOffsetMs: -46 * 60000,
  });
  await waitForFile(aPaused);
  assert.equal(JSON.parse(readFileSync(dirs.lockFile, "utf8")).pid, procA.child.pid, "A owns lock file before cleanup unlink");

  const procB = runChild({
    ...dirs,
    entriesFile,
    enteredSignal: bEntered,
    holdInBodySignal: bRelease,
  });
  const bRace = await Promise.race([
    waitForFile(bEntered, 4000).then(() => "entered"),
    procB.done.then((out) => ({ out })),
  ]);

  if (bRace === "entered") {
    // Broken order (name released before unlink): B replaced A's aged lock; resume A so we can observe if A deletes B's file.
    const bLockPidBefore = JSON.parse(readFileSync(dirs.lockFile, "utf8")).pid;
    writeFileSync(aRelease, "go");
    await procA.done;
    const bLockExistsAfterA = existsSync(dirs.lockFile);
    writeFileSync(bRelease, "go");
    await procB.done;
    assert.fail(`B entered while A was paused in cleanup (B lock pid=${bLockPidBefore}, survived A's resume=${bLockExistsAfterA})`);
  }

  assert.equal(bRace.out.result?.alreadyRunning, true, `B must refuse while A holds OS name in cleanup; stderr=${bRace.out.stderr}`);
  assert.ok(bRace.out.result.logs.some((l) => l.includes('"reason":"already-running"')));
  assert.equal(JSON.parse(readFileSync(dirs.lockFile, "utf8")).pid, procA.child.pid, "A's lock file remains intact while B refused");

  writeFileSync(aRelease, "go");
  const outA = await procA.done;
  assert.equal(outA.result?.alreadyRunning, false, `A stderr=${outA.stderr}`);
  assert.equal(existsSync(dirs.lockFile), false, "A removed its own lock file");

  // Once A has finished, a new run C enters cleanly and owns its own lock file.
  const cEntered = path.join(dirs.root, "c-entered");
  const cRelease = path.join(dirs.root, "c-release");
  const procC = runChild({ ...dirs, entriesFile, enteredSignal: cEntered, holdInBodySignal: cRelease });
  await waitForFile(cEntered);
  assert.equal(JSON.parse(readFileSync(dirs.lockFile, "utf8")).pid, procC.child.pid, "C owns lock file after A exited");
  writeFileSync(cRelease, "go");
  const outC = await procC.done;
  assert.equal(outC.result?.alreadyRunning, false, `C stderr=${outC.stderr}`);
  assert.equal(existsSync(dirs.lockFile), false, "C cleaned up its lock file");
  assert.deepEqual(readEntries(entriesFile), [String(procA.child.pid), String(procC.child.pid)]);
});

test("H1 nested finally: throwing lock removal in cleanup still releases OS name", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origRmSync = fs.default.rmSync;
  const origCreateServer = net.createServer;
  const order = [];
  let threw = false;

  fs.default.rmSync = function patchedRm(file, ...rest) {
    if (!threw && String(file) === dirs.lockFile) {
      threw = true;
      order.push("rm-throw");
      throw Object.assign(new Error("simulated lock unlink failure"), { code: "EACCES" });
    }
    return origRmSync.apply(this, arguments);
  };
  syncBuiltinESMExports();

  net.createServer = function patchedCreateServer(...args) {
    const srv = origCreateServer.apply(this, args);
    const origClose = srv.close.bind(srv);
    srv.close = (cb) => {
      order.push("name-close");
      return origClose(cb);
    };
    return srv;
  };

  try {
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    await assert.rejects(
      () => restartRuntime(opts, stubDeps(), env, () => {}),
      (err) => err && err.code === "EACCES" && err.message.includes("simulated lock unlink failure")
    );
    assert.equal(threw, true, "rmSync on lock file must have been attempted");
    assert.deepEqual(order, ["rm-throw", "name-close"], "lock removal must run before OS name release");
    assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "OS name must be released even when lock removal throws");
  } finally {
    net.createServer = origCreateServer;
    fs.default.rmSync = origRmSync;
    syncBuiltinESMExports();
  }
});

test("R8 M1: mixed-case Windows path gives helper and production the same name", async () => {
  const { takeRestartName } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origCreateServer = net.createServer;
  const origRealpath = fs.default.realpathSync;
  const origNative = origRealpath.native;
  const mixed = "C:\\Users\\Someone\\VSData";
  const heard = [];

  const patchedRealpath = Object.assign(
    () => mixed,
    { native: () => mixed }
  );
  fs.default.realpathSync = patchedRealpath;
  syncBuiltinESMExports();

  net.createServer = () => {
    const ee = new EventEmitter();
    ee.listen = (o, cb) => {
      heard.push(o.path);
      setImmediate(() => cb?.());
      return ee;
    };
    ee.unref = () => ee;
    ee.close = (cb) => cb?.();
    return ee;
  };
  try {
    const s = await takeRestartName(mixed, "win32");
    assert.ok(s && s !== "busy");
    assert.equal(await osSocketPath(mixed, "win32"), heard[0], "helper and production must compute the same Windows pipe path");
    const expected = "\\\\.\\pipe\\vs-restart-" + createHash("sha256").update(mixed.toLowerCase()).digest("hex").slice(0, 32);
    assert.equal(heard[0], expected);
  } finally {
    net.createServer = origCreateServer;
    origRealpath.native = origNative;
    fs.default.realpathSync = origRealpath;
    syncBuiltinESMExports();
  }
});

test("H1: EACCES on lock-file read during cleanup leaves no lock file and frees OS name", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origReadFileSync = fs.default.readFileSync;
  let entered = false;
  let cleanupReads = 0;

  fs.default.readFileSync = function patchedRead(file, ...rest) {
    if (entered && String(file) === dirs.lockFile) {
      cleanupReads += 1;
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return origReadFileSync.apply(this, arguments);
  };
  syncBuiltinESMExports();

  try {
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    await restartRuntime(opts, stubDeps({ onEnter: () => { entered = true; } }), env, () => {});
    assert.equal(entered, true, "run must enter body and own lock file");
    assert.equal(cleanupReads, 0, "cleanup must not re-read the lock file");
    assert.equal(existsSync(dirs.lockFile), false, "lock file must be removed even when reading it throws EACCES");
    assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "OS name must be free after cleanup");
  } finally {
    fs.default.readFileSync = origReadFileSync;
    syncBuiltinESMExports();
  }
});

test("M1: bind EACCES does zero reads of the lock file", async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origCreateServer = net.createServer;
  const origReadFileSync = fs.default.readFileSync;
  const clock = Date.now();
  const beforeContent = JSON.stringify({ pid: 555555, at: clock });
  writeFileSync(dirs.lockFile, beforeContent);
  const beforeMtime = statSync(dirs.lockFile).mtimeMs;
  let lockReads = 0;

  fs.default.readFileSync = function patchedRead(file, ...rest) {
    if (String(file) === dirs.lockFile) lockReads += 1;
    return origReadFileSync.apply(this, arguments);
  };
  syncBuiltinESMExports();

  net.createServer = () => {
    const ee = new EventEmitter();
    ee.listen = () => {
      setImmediate(() => ee.emit("error", Object.assign(new Error("err EACCES"), { code: "EACCES" })));
      return ee;
    };
    ee.unref = () => ee;
    ee.close = (cb) => cb?.();
    return ee;
  };

  const logs = [];
  let r;
  try {
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    r = await restartRuntime(opts, { ...stubDeps({ now: () => clock }), platform: "linux" }, env, (line) => logs.push(line));
  } finally {
    net.createServer = origCreateServer;
    fs.default.readFileSync = origReadFileSync;
    syncBuiltinESMExports();
  }

  assert.equal(r.ok, false);
  assert.equal(r.alreadyRunning, undefined);
  assert.equal(lockReads, 0, "bind EACCES must do zero reads of the lock file");
  assert.ok(logs.some((l) => l.includes('"reason":"lock-failed"') && l.includes("EACCES")));
  assert.equal(existsSync(dirs.lockFile), true, "lock file must remain untouched");
  assert.equal(readFileSync(dirs.lockFile, "utf8"), beforeContent, "lock file contents unchanged");
  assert.equal(statSync(dirs.lockFile).mtimeMs, beforeMtime, "lock file mtime unchanged");
});

test("H1: busy EADDRINUSE does zero reads of the lock file and leaves it untouched", async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origCreateServer = net.createServer;
  const origReadFileSync = fs.default.readFileSync;
  const clock = Date.now();
  const beforeContent = JSON.stringify({ pid: 555555, at: clock - 46 * 60000 });
  writeFileSync(dirs.lockFile, beforeContent);
  const beforeMtime = statSync(dirs.lockFile).mtimeMs;
  let lockReads = 0;

  fs.default.readFileSync = function patchedRead(file, ...rest) {
    if (String(file) === dirs.lockFile) lockReads += 1;
    return origReadFileSync.apply(this, arguments);
  };
  syncBuiltinESMExports();

  net.createServer = () => {
    const ee = new EventEmitter();
    ee.listen = () => {
      setImmediate(() => ee.emit("error", Object.assign(new Error("err EADDRINUSE"), { code: "EADDRINUSE" })));
      return ee;
    };
    ee.unref = () => ee;
    ee.close = (cb) => cb?.();
    return ee;
  };

  const logs = [];
  let r;
  try {
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    r = await restartRuntime(opts, { ...stubDeps({ now: () => clock }), platform: "linux" }, env, (line) => logs.push(line));
  } finally {
    net.createServer = origCreateServer;
    fs.default.readFileSync = origReadFileSync;
    syncBuiltinESMExports();
  }

  const fixedMsg = `another restart is already running; if it has been going for more than 45 minutes it may be stuck, and the lock file at ${dirs.lockFile} names its pid`;
  assert.equal(r.alreadyRunning, true);
  assert.equal(lockReads, 0, "busy EADDRINUSE must do zero reads of the lock file");
  assert.ok(logs.some((l) => l.includes('"reason":"already-running"') && l.includes(fixedMsg)));
  assert.ok(!logs.some((l) => l.includes("555555")), "busy refusal must not name the lock file pid");
  assert.equal(existsSync(dirs.lockFile), true, "lock file must remain untouched");
  assert.equal(readFileSync(dirs.lockFile, "utf8"), beforeContent, "lock file contents unchanged");
  assert.equal(statSync(dirs.lockFile).mtimeMs, beforeMtime, "lock file mtime unchanged");
});

test("M1: simulated ENOSPC on lock-file write removes the created file and frees OS name", { skip: skipWithoutOsName }, async () => {
  const dirs = makeWorldDirs();
  const { restartRuntime } = await import(SCRIPT_URL);
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const origOpen = fs.default.openSync;
  const origWrite = fs.default.writeFileSync;
  const lockFds = new Set();
  let writeAttempts = 0;

  fs.default.openSync = function patchedOpen(file, flags, ...rest) {
    const fd = origOpen.apply(this, arguments);
    if (String(file) === dirs.lockFile && flags === "wx") lockFds.add(fd);
    return fd;
  };
  fs.default.writeFileSync = function patchedWrite(file, data, o) {
    if (lockFds.has(file)) {
      writeAttempts += 1;
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    }
    return origWrite.apply(this, arguments);
  };
  syncBuiltinESMExports();

  let r;
  try {
    const env = { ...process.env, VIBESQUAD_HOME: dirs.outDir, VIBESQUAD_SYSTEMD_UNIT: "off" };
    const opts = { home: dirs.home, outDir: dirs.outDir, configDir: dirs.configDir, wait: false, resume: false, port: 49999 };
    r = await restartRuntime(opts, stubDeps(), env, () => {});
  } finally {
    fs.default.openSync = origOpen;
    fs.default.writeFileSync = origWrite;
    syncBuiltinESMExports();
  }

  assert.equal(r.ok, false);
  assert.ok(r.errors.includes("could not take restart lock"));
  assert.ok(writeAttempts >= 1, "simulated ENOSPC write must have run");
  assert.equal(existsSync(dirs.lockFile), false, "failed lock write must not leave the lock file behind");
  assert.equal((await tryBindSocket(dirs.outDir)).ok, true, "OS name must be free after failed lock write");
});
