// Real-process startup check for TLS refusal (idea-3775 + idea-3771):
// Spawns the real `node server/serve.mjs` in an isolated throwaway HOME/VIBESQUAD_HOME on a spare port
// (never 4180) with fake loopback-routed LAN/Meshnet addresses (127.0.0.2 / 127.0.0.3), runner supervision,
// relay, and all background watchers disabled.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, test } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const LAN_IP = "127.0.0.2";
const MESH_IP = "127.0.0.3";
const MESH_HOST = "fixture-pc.example";

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function snapshotDir(dir) {
  const entries = [];
  const walk = (cur, relPrefix) => {
    for (const name of readdirSync(cur).sort()) {
      const full = join(cur, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = statSync(full);
      if (st.isDirectory()) {
        entries.push({ path: `${rel}/`, mode: (st.mode & 0o777).toString(8), type: "dir" });
        walk(full, rel);
      } else {
        entries.push({ path: rel, mode: (st.mode & 0o777).toString(8), sha256: sha256(readFileSync(full)), bytes: st.size });
      }
    }
  };
  walk(dir, "");
  return entries;
}

function getFreePort() {
  return new Promise((ok, fail) => {
    const srv = net.createServer();
    srv.on("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => {
        if (!port || port === 4180) return fail(new Error(`invalid spare port: ${port}`));
        ok(port);
      });
    });
  });
}

function httpRequest({ host = "127.0.0.1", port, path, method = "GET", headers = {} }) {
  return new Promise((ok, fail) => {
    const req = http.request({ host, port, path, method, headers, timeout: 3000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("timeout", () => req.destroy(new Error(`timeout ${method} ${host}:${port}${path}`)));
    req.on("error", fail);
    req.end();
  });
}

function httpsGet({ host, port, path, ca, headers = {} }) {
  return new Promise((ok, fail) => {
    const req = https.request({ host, port, path, method: "GET", ca, headers, timeout: 3000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("timeout", () => req.destroy(new Error(`timeout HTTPS GET ${host}:${port}${path}`)));
    req.on("error", fail);
    req.end();
  });
}

function probeTcpClosed(host, port, timeoutMs = 1500) {
  return new Promise((ok, fail) => {
    const sock = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      fail(new Error(`TCP probe timed out on ${host}:${port}`));
    }, timeoutMs);
    sock.once("connect", () => {
      clearTimeout(timer);
      sock.destroy();
      ok(false);
    });
    sock.once("error", (err) => {
      clearTimeout(timer);
      if (err?.code === "ECONNREFUSED") ok(true);
      else fail(err);
    });
  });
}

async function waitForHttp(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpRequest({ port, path: "/" });
      if (r.status > 0) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not answer on http://127.0.0.1:${port}/ within ${timeoutMs}ms`);
}

async function waitForTcpOpen(host, port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const closed = await probeTcpClosed(host, port).catch(() => true);
    if (!closed) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`nothing listening on ${host}:${port} within ${timeoutMs}ms`);
}

function childEnv({ baseDir, vsHome, port }) {
  const fakeHome = join(baseDir, "home");
  mkdirSync(fakeHome, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("VS_AGENT_") || key.startsWith("VS_RUNNER_") || key.startsWith("PASEO_")) {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: join(fakeHome, ".config"),
    XDG_DATA_HOME: join(fakeHome, ".local", "share"),
    XDG_CACHE_HOME: join(fakeHome, ".cache"),
    VIBESQUAD_HOME: vsHome,
    VIBESQUAD_RUNTIME_DIR: join(baseDir, "runtime"),
    VIBESQUAD_TEAMS_FILE: join(vsHome, "teams.json"),
    VIBESQUAD_PORT: String(port),
    VIBESQUAD_LAN: "1",
    VIBESQUAD_LAN_IP: LAN_IP,
    VIBESQUAD_MESHNET_IP: MESH_IP,
    VIBESQUAD_MESHNET_HOST: MESH_HOST,
    VIBESQUAD_START_RUNNER: "0",
    VS_RUNNER_HOOKS: "0",
    VS_QUOTA_ALERT: "0",
    VS_USAGE_WEEKLY: "0",
    VS_CREDIT_GUARD: "0",
    VS_GO_USAGE: "0",
    VS_GROK_USAGE: "0",
    VS_USAGE_WARM: "0",
    VS_TOKEN_WATCH: "0",
    VS_TOKEN_FLAG_SWEEP: "0",
    VS_SEAT_RECOVERY: "0",
    VS_DISK_ALARM: "0",
    VS_IDLE_KICK: "0",
    VS_TEMP_TTL: "0",
    VS_WORKTREE_AUTOSWEEP: "0",
    NODE_ENV: "test",
    PASEO_HOME: join(baseDir, "paseo"),
  });
  delete env.INVOCATION_ID;
  delete env.VIBESQUAD_HEADLESS;
  return env;
}

function spawnRealServer({ baseDir, vsHome, port, nodeArgs = [], extraEnv = {} }) {
  const logs = [];
  const child = spawn(process.execPath, [...nodeArgs, join(REPO_ROOT, "server", "serve.mjs")], {
    cwd: REPO_ROOT,
    env: { ...childEnv({ baseDir, vsHome, port }), ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => logs.push(d));
  child.stderr.on("data", (d) => logs.push(d));
  const killByPid = async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {}
    const exited = await new Promise((ok) => {
      const t = setTimeout(() => ok(false), 3000);
      child.once("exit", () => {
        clearTimeout(t);
        ok(true);
      });
    });
    if (!exited && child.pid) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {}
      await new Promise((ok) => child.once("exit", () => ok()));
    }
  };
  return { child, logs: () => logs.join(""), killByPid };
}

async function waitForLog(getLogs, re, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (re.test(getLogs())) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("real serve.mjs start with damaged ca.key and unusable leaf", () => {
  const tempDirs = [];
  afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
  });

  test("preserves tls files byte-for-byte, serves PC page without https links, blocks LAN listener, keeps refusal after restore until restart", { skip: !existsSync(join(REPO_ROOT, "dist", "index.html")) ? "dist/index.html not built" : false }, async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "vs-real-start-"));
    tempDirs.push(baseDir);
    const vsHome = join(baseDir, "vs-home");
    mkdirSync(vsHome, { recursive: true });
    writeFileSync(join(vsHome, "teams.json"), JSON.stringify({ teams: [] }));
    writeFileSync(join(vsHome, "settings.json"), JSON.stringify({ lanEnabled: true }));

    // Generate a valid TLS set inside the throwaway VIBESQUAD_HOME.
    const prevHome = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = vsHome;
    const auth = await import("../server/auth.mjs");
    try {
      auth.resetTlsCacheForTest();
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    } finally {
      if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prevHome;
      auth.resetTlsCacheForTest();
    }

    const tlsDir = join(vsHome, "tls");
    const origKey = readFileSync(join(tlsDir, "ca.key"));
    const origLeaf = readFileSync(join(tlsDir, "server.crt"));
    const origCa = readFileSync(join(tlsDir, "ca.crt"));

    // Damage ca.key AND make the leaf unusable.
    writeFileSync(join(tlsDir, "ca.key"), "damaged key\n", { mode: 0o600 });
    writeFileSync(join(tlsDir, "server.crt"), "not a valid leaf cert\n", { mode: 0o644 });

    const beforeHash = snapshotDir(tlsDir);
    const port = await getFreePort();
    assert.notEqual(port, 4180);

    const proc1 = spawnRealServer({ baseDir, vsHome, port });
    try {
      const rootRes = await waitForHttp(port);
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers["content-type"] ?? "", /text\/html/i);
      assert.match(rootRes.body, /<!doctype html|<html/i);

      await waitForLog(proc1.logs, /TLS setup skipped:/);
      const afterHash = snapshotDir(tlsDir);
      assert.deepEqual(afterHash, beforeHash, "tls folder names, bytes, and modes must be identical before and after start");

      const token = readFileSync(join(vsHome, "local-token"), "utf8").trim();
      const authHeaders = { "x-vibesquad-token": token };

      // /api/auth/status answers without any https links.
      const stRes = await httpRequest({ port, path: "/api/auth/status", headers: authHeaders });
      assert.equal(stRes.status, 200);
      const st = JSON.parse(stRes.body);
      assert.equal(st.ok, true);
      assert.equal(st.lanCertCovered, false);
      assert.equal(st.lanHttpsUrl, null);
      assert.equal(st.meshnetHttpsUrl, null);
      assert.equal(st.caHttpUrl, null);
      assert.equal(st.desktopSetupHttpUrl, null);

      // Log contains the plain refusal with both ways out, exactly once for this start.
      const refusalMatches = proc1.logs().match(/TLS setup skipped:/g) ?? [];
      assert.equal(refusalMatches.length, 1, `expected refusal logged once, got ${refusalMatches.length}`);
      assert.match(proc1.logs(), /Restore ca\.key from a backup, or run `vs tls renew`/i);
      assert.match(proc1.logs(), /Existing files were kept/i);

      // Nothing listens on the LAN address at that port.
      assert.equal(await probeTcpClosed(LAN_IP, port), true, `nothing should listen on ${LAN_IP}:${port}`);
      assert.equal(await probeTcpClosed(MESH_IP, port), true, `nothing should listen on ${MESH_IP}:${port}`);

      // Restore ca.key and leaf while the server still runs: refusal stays in force (point A) and advice says restart.
      writeFileSync(join(tlsDir, "ca.key"), origKey, { mode: 0o600 });
      writeFileSync(join(tlsDir, "server.crt"), origLeaf, { mode: 0o644 });

      const stAfterRestore = JSON.parse((await httpRequest({ port, path: "/api/auth/status", headers: authHeaders })).body);
      assert.equal(stAfterRestore.lanCertCovered, false);
      assert.equal(stAfterRestore.lanHttpsUrl, null);
      assert.equal(stAfterRestore.meshnetHttpsUrl, null);
      assert.equal(stAfterRestore.caHttpUrl, null);
      assert.equal(stAfterRestore.desktopSetupHttpUrl, null);

      const psAfterRestore = await httpRequest({ port, path: "/__vibesquad/pair/start", method: "POST", headers: authHeaders });
      assert.equal(psAfterRestore.status, 503);
      const psBody = JSON.parse(psAfterRestore.body);
      assert.equal(psBody.lanCertAction, "restart-listener");
      assert.match(psBody.lanCertNextStep ?? "", /restart VibeSquad on this PC/i);
      assert.doesNotMatch(psBody.lanCertNextStep ?? "", /pair .*again/i);

      const devAfterRestore = JSON.parse((await httpRequest({ port, path: "/__vibesquad/devices", headers: authHeaders })).body);
      assert.equal(devAfterRestore.lanCertCovered, false);
      assert.equal(devAfterRestore.lanHttpsUrl, null);
      assert.equal(devAfterRestore.meshnetIp, null);
      assert.equal(devAfterRestore.caHttpUrl, null);
      assert.equal(devAfterRestore.lanCertAction, "restart-listener");
      assert.doesNotMatch(devAfterRestore.lanCertNextStep ?? "", /pair .*again/i);

      assert.equal(await probeTcpClosed(LAN_IP, port), true, "LAN listener must still be down before restart");
    } finally {
      await proc1.killByPid();
    }

    // Real restart of the child process: listener now answers HTTPS and links are back.
    const proc2 = spawnRealServer({ baseDir, vsHome, port });
    try {
      await waitForHttp(port);
      await waitForTcpOpen(LAN_IP, port);
      const token = readFileSync(join(vsHome, "local-token"), "utf8").trim();
      const authHeaders = { "x-vibesquad-token": token };

      const st2 = JSON.parse((await httpRequest({ port, path: "/api/auth/status", headers: authHeaders })).body);
      assert.equal(st2.lanCertCovered, true);
      assert.equal(st2.lanHttpsUrl, `https://${LAN_IP}:${port}`);
      assert.equal(st2.meshnetHttpsUrl, `https://${MESH_HOST}:${port}`);

      const tlsCheck = await httpsGet({ host: LAN_IP, port, path: "/api/auth/status", ca: origCa, headers: authHeaders });
      assert.equal(tlsCheck.status, 200);
      assert.equal(JSON.parse(tlsCheck.body).ok, true);

      const ps2 = await httpRequest({ port, path: "/__vibesquad/pair/start", method: "POST", headers: authHeaders });
      assert.equal(ps2.status, 200);
      const ps2Body = JSON.parse(ps2.body);
      assert.match(ps2Body.lanPairUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:${port}/pair\\?code=`));
      assert.match(ps2Body.pairUrl ?? "", new RegExp(`^https://${MESH_IP.replace(/\./g, "\\.")}:${port}/pair\\?code=`));
    } finally {
      await proc2.killByPid();
    }
  });

  test("reports LAN listening state before server.listen so startup requests never get dead links", { skip: !existsSync(join(REPO_ROOT, "dist", "index.html")) ? "dist/index.html not built" : false }, async () => {
    for (const lanEnabled of [true, false]) {
      const baseDir = mkdtempSync(join(tmpdir(), `vs-real-startup-gate-${lanEnabled ? "on" : "off"}-`));
      tempDirs.push(baseDir);
      const vsHome = join(baseDir, "vs-home");
      mkdirSync(vsHome, { recursive: true });
      writeFileSync(join(vsHome, "teams.json"), JSON.stringify({ teams: [] }));
      writeFileSync(join(vsHome, "settings.json"), JSON.stringify({ lanEnabled }));

      const prevHome = process.env.VIBESQUAD_HOME;
      process.env.VIBESQUAD_HOME = vsHome;
      const auth = await import("../server/auth.mjs");
      try {
        auth.resetTlsCacheForTest();
        auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_IP });
      } finally {
        if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
        else process.env.VIBESQUAD_HOME = prevHome;
        auth.resetTlsCacheForTest();
      }

      const pausedFile = join(baseDir, "paused");
      const releaseFile = join(baseDir, "release");
      const preload = join(baseDir, "pause-lifecycle.mjs");
      writeFileSync(
        preload,
        [
          'import fs from "node:fs";',
          'import http from "node:http";',
          'const pausedFile = process.env.VS_TEST_PAUSED_FILE;',
          'const releaseFile = process.env.VS_TEST_RELEASE_FILE;',
          'const origListen = http.Server.prototype.listen;',
          'let listening = false;',
          'http.Server.prototype.listen = function (...args) {',
          '  listening = true;',
          '  return origListen.apply(this, args);',
          '};',
          'const origReaddir = fs.promises.readdir.bind(fs.promises);',
          'let pausedOnce = false;',
          'fs.promises.readdir = async function (p, ...args) {',
          '  if (listening && !pausedOnce && typeof p === "string" && (p.endsWith("/agents") || p.endsWith("\\\\agents"))) {',
          '    pausedOnce = true;',
          '    fs.writeFileSync(pausedFile, p);',
          '    const deadline = Date.now() + 10_000;',
          '    while (!fs.existsSync(releaseFile) && Date.now() < deadline) {',
          '      await new Promise((r) => setTimeout(r, 25));',
          '    }',
          '  }',
          '  return origReaddir(p, ...args);',
          '};',
          "",
        ].join("\n"),
      );

      const port = await getFreePort();
      assert.notEqual(port, 4180);
      const proc = spawnRealServer({
        baseDir,
        vsHome,
        port,
        nodeArgs: ["--import", preload],
        extraEnv: {
          VIBESQUAD_LAN: lanEnabled ? "1" : "0",
          VS_RUNNER_HOOKS: "1",
          VS_TEST_PAUSED_FILE: pausedFile,
          VS_TEST_RELEASE_FILE: releaseFile,
        },
      });
      try {
        const deadline = Date.now() + 10_000;
        while (!existsSync(pausedFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(existsSync(pausedFile), true, `expected startup to pause in startRunnerLifecycle (lanEnabled=${lanEnabled})\n${proc.logs()}`);

        const token = readFileSync(join(vsHome, "local-token"), "utf8").trim();
        const authHeaders = { "x-vibesquad-token": token };

        // While startRunnerLifecycle is still running, no LAN/Meshnet listener exists yet.
        assert.equal(await probeTcpClosed(LAN_IP, port), true, `LAN must not listen yet (lanEnabled=${lanEnabled})`);
        assert.equal(await probeTcpClosed(MESH_IP, port), true, `Meshnet must not listen yet (lanEnabled=${lanEnabled})`);

        const st = JSON.parse((await httpRequest({ port, path: "/api/auth/status", headers: authHeaders })).body);
        assert.equal(st.ok, true);
        assert.equal(st.lanCertCovered, false, `lanCertCovered must be false before listeners bind (lanEnabled=${lanEnabled})\n${JSON.stringify(st)}\nLOGS:\n${proc.logs()}`);
        assert.equal(st.lanHttpsUrl, null, `lanHttpsUrl must be null before listeners bind (lanEnabled=${lanEnabled})`);
        assert.equal(st.meshnetHttpsUrl, null, `meshnetHttpsUrl must be null before listeners bind (lanEnabled=${lanEnabled})`);
        assert.equal(st.caHttpUrl, null);
        assert.equal(st.desktopSetupHttpUrl, null);

        const ps = await httpRequest({ port, path: "/__vibesquad/pair/start", method: "POST", headers: authHeaders });
        assert.equal(ps.status, 503, `pair/start must return 503 before listeners bind (lanEnabled=${lanEnabled})`);
        const psBody = JSON.parse(ps.body);
        assert.equal(psBody.code, undefined);
        assert.equal(psBody.lanCertAction, lanEnabled ? "starting" : "lan-off");
        if (lanEnabled) assert.equal(psBody.lanCertNextStep, "VibeSquad is still starting. Try again in a moment.");

        const dev = JSON.parse((await httpRequest({ port, path: "/__vibesquad/devices", headers: authHeaders })).body);
        assert.equal(dev.lanCertCovered, false);
        assert.equal(dev.lanHttpsUrl, null);
        assert.equal(dev.meshnetIp, null);
        assert.equal(dev.lanCertAction, lanEnabled ? "starting" : "lan-off");

        // Let startup finish.
        writeFileSync(releaseFile, "1");
        if (lanEnabled) {
          await waitForTcpOpen(LAN_IP, port);
          const stAfter = JSON.parse((await httpRequest({ port, path: "/api/auth/status", headers: authHeaders })).body);
          assert.equal(stAfter.lanCertCovered, true);
          assert.equal(stAfter.lanHttpsUrl, `https://${LAN_IP}:${port}`);
          assert.equal(stAfter.meshnetHttpsUrl, `https://${MESH_HOST}:${port}`);
        } else {
          await waitForLog(proc.logs, /Loopback only\./);
          assert.equal(await probeTcpClosed(LAN_IP, port), true);
          const stAfter = JSON.parse((await httpRequest({ port, path: "/api/auth/status", headers: authHeaders })).body);
          assert.equal(stAfter.lanCertCovered, false);
          assert.equal(stAfter.lanHttpsUrl, null);
        }
      } finally {
        await proc.killByPid();
      }
    }
  });
});
