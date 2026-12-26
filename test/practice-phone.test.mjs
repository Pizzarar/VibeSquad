// Practice phone start/stop routes and logic (@and, docs/lanes/android-app/DEVICE_HOST.md & PHONE_THREAT_MODEL.md).
// Fake host only: never touches mediapp, adb, or a real emulator.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createFakeDeviceHost } from "../server/device-fake.mjs";
import { DEVICE_PREFIX, WS_PROTOCOL, createDeviceRoutes, defaultAuth } from "../server/device-routes.mjs";
import { createDeviceDeployManager, deployStateDir } from "../server/device-deploy.mjs";
import { processStart } from "../server/file-lock.mjs";
import { normalizeRelayTarget } from "../server/relay-tunnel.mjs";
import { ClientFrameParser, encodeClientFrame } from "../server/device-ws.mjs";
import {
  describePracticeNotSetUp,
  formatEndedReason,
  formatPracticeElapsed,
  parsePracticeStatusResponse,
  shouldAutoReconnect,
  shouldPollPractice,
  shouldShowPracticeCancel,
  shouldShowPracticeStart,
  shouldShowPracticeStop,
} from "../src/phonePaneLogic.ts";

const auth = await import("../server/auth.mjs");
const LOCAL = { "x-vibesquad-token": auth.getLocalToken() };

const servers = [];
after(() => {
  for (const s of servers) {
    s.routes.closeAll();
    s.server.closeAllConnections?.();
    s.server.close();
  }
});

async function start(opts = {}) {
  const host = opts.host ?? createFakeDeviceHost({ devices: [] });
  const routes = createDeviceRoutes({
    getHost: opts.getHost ?? (() => host),
    pingMs: 0,
    env: opts.env ?? { VS_DEVICE_FAKE: "1" },
    ...opts.routes,
  });
  const server = createServer((req, res) => {
    if (!routes.handleHttp(req, res)) {
      res.statusCode = 404;
      res.end("nope");
    }
  });
  server.on("upgrade", routes.upgradeListener);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  servers.push({ server, routes, host, port });
  return { server, routes, host, port };
}

function http(port, method, path, headers = {}, body = undefined) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
    const req = httpRequest({
      hostname: "127.0.0.1",
      port,
      method,
      path,
      headers: {
        host: `127.0.0.1:${port}`,
        ...(payload !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (raw += d));
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { /* non-json */ }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function wsConnect(port, path, { protocols = [], headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port }, () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", // gitleaks:allow
        "Sec-WebSocket-Version: 13",
        ...(protocols.length ? [`Sec-WebSocket-Protocol: ${protocols.join(", ")}`] : []),
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      sock.write(lines.join("\r\n"));
    });
    let head = Buffer.alloc(0);
    const parser = new ClientFrameParser();
    const msgs = [];
    const waiters = [];
    let closed = false;
    const onData = (d) => {
      head = Buffer.concat([head, d]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx < 0) return;
      sock.off("data", onData);
      const headerText = head.subarray(0, idx).toString("latin1");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(headerText)?.[1] ?? 0);
      const rest = head.subarray(idx + 4);
      if (status !== 101) {
        sock.destroy();
        return resolve({ status, body: rest.toString("utf8") });
      }
      const feed = (chunk) => {
        if (!chunk.length) return;
        let offset = 0;
        while (offset < chunk.length) {
          const b0 = chunk[offset];
          if (offset + 2 > chunk.length) break;
          let len = chunk[offset + 1] & 0x7f;
          let hdr = 2;
          if (len === 126) { if (offset + 4 > chunk.length) break; len = chunk.readUInt16BE(offset + 2); hdr = 4; }
          else if (len === 127) { if (offset + 10 > chunk.length) break; len = Number(chunk.readBigUInt64BE(offset + 2)); hdr = 10; }
          if (offset + hdr + len > chunk.length) break;
          const opcode = b0 & 0x0f;
          const payload = chunk.subarray(offset + hdr, offset + hdr + len);
          offset += hdr + len;
          if (opcode === 1) {
            const m = JSON.parse(payload.toString("utf8"));
            msgs.push(m);
            for (const w of [...waiters]) {
              if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
            }
          } else if (opcode === 8) {
            closed = true;
          }
        }
      };
      let pending = rest;
      sock.on("data", (c) => { pending = Buffer.concat([pending, c]); feed(pending); pending = Buffer.alloc(0); });
      sock.on("close", () => { closed = true; });
      feed(rest);
      resolve({
        status,
        sock,
        parser,
        isClosed: () => closed || sock.destroyed,
        close: () => { try { sock.write(encodeClientFrame(8, Buffer.alloc(0))); } catch {} sock.end(); },
        next: (pred, timeoutMs = 4000) => {
          const hit = msgs.find(pred);
          if (hit) { msgs.splice(msgs.indexOf(hit), 1); return Promise.resolve(hit); }
          return new Promise((res, rej) => {
            const w = { pred, res: (m) => { clearTimeout(t); res(m); } };
            const t = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); rej(new Error(`timed out waiting for msg; got ${JSON.stringify(msgs)}`)); }, timeoutMs);
            waiters.push(w);
          });
        },
      });
    };
    sock.on("data", onData);
    sock.on("error", reject);
  });
}

async function until(pred, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition timed out");
}

test("practice routes enforce deviceGate and relay denylist on GET/start/stop", async () => {
  let hostCalls = 0;
  const host = createFakeDeviceHost({ devices: [] });
  const { port } = await start({ host, getHost: () => { hostCalls++; return host; } });
  const { port: relayPort } = await start({
    host,
    getHost: () => { hostCalls++; return host; },
    routes: { auth: { ...defaultAuth, isRelayRequest: () => true } },
  });

  const tester = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["squad-a"] }) });
  const playtest = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "owner-playtest" }) });
  const owner = await auth.redeemPairCode({ rawCode: auth.createPairCode() });

  const endpoints = [
    ["GET", `${DEVICE_PREFIX}practice`],
    ["POST", `${DEVICE_PREFIX}practice/start`],
    ["POST", `${DEVICE_PREFIX}practice/cancel`],
    ["POST", `${DEVICE_PREFIX}practice/stop`],
  ];

  for (const [method, path] of endpoints) {
    assert.equal(normalizeRelayTarget(method, path), null, `relay denylist drops ${method} ${path}`);
    assert.equal((await http(relayPort, method, path, LOCAL)).status, 403, `relay gate ${method} ${path}`);
    assert.equal((await http(port, method, path, { ...LOCAL, "x-vs-agent-id": "rn-1", "x-vs-agent-token": "t" })).status, 403, `agent header ${method} ${path}`);
    assert.equal((await http(port, method, path, { ...LOCAL, "x-vs-agent-token": "t" })).status, 403, `agent token only ${method} ${path}`);
    assert.equal((await http(port, method, path, { ...LOCAL, origin: "https://evil.example" })).status, 403, `cross-site origin ${method} ${path}`);
    assert.equal((await http(port, method, path, { ...LOCAL, "sec-fetch-site": "cross-site" })).status, 403, `sec-fetch-site ${method} ${path}`);
    assert.equal((await http(port, method, path, { "x-vs-device-token": tester.token })).status, 403, `bug-tester ${method} ${path}`);
    assert.equal((await http(port, method, path, { "x-vs-device-token": playtest.token })).status, 403, `owner-playtest ${method} ${path}`);
    assert.equal((await http(port, method, path, {})).status, 401, `unauthenticated ${method} ${path}`);
    assert.equal((await http(port, method, path, { ...LOCAL, host: "evil.example:4180" })).status, 403, `bad host ${method} ${path}`);
  }
  assert.equal(hostCalls, 0, "no refused request ever touched getHost");

  // Owner paired device passes gate on GET /practice.
  const okGet = await http(port, "GET", `${DEVICE_PREFIX}practice`, { "x-vs-device-token": owner.token });
  assert.equal(okGet.status, 200);
  assert.equal(okGet.body.configured, true);
  assert.equal(hostCalls, 0, "GET /practice must not create or boot a host");

  // Wrong methods get 405.
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}practice`, LOCAL)).status, 405);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}practice/start`, LOCAL)).status, 405);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}practice/cancel`, LOCAL)).status, 405);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}practice/stop`, LOCAL)).status, 405);
});

test("status never creates a host; client-supplied AVD/serial/port/path/gpu are refused; oversized body gets 413", async () => {
  let hostCalls = 0;
  const host = createFakeDeviceHost({ devices: [] });
  const { port } = await start({ host, getHost: () => { hostCalls++; return host; } });

  const st = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(st.status, 200);
  assert.equal(st.body.state, "idle");
  assert.equal(st.body.canStart, true);
  assert.equal(st.body.canStop, false);
  assert.equal(hostCalls, 0);
  assert.doesNotMatch(st.raw, /vs_pixel_x86_64|emulator-\d+|AVD/i);

  for (const payload of [
    { avd: "evil_avd" },
    { avdName: "evil_avd" },
    { serial: "emulator-5554" },
    { port: 5554 },
    { path: "/tmp/emu" },
    { gpu: "host" },
    { deviceId: "dev_other0001" },
  ]) {
    const rs = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, payload);
    assert.deepEqual([rs.status, rs.body.code], [400, "BAD_ARGS"], `start rejected ${JSON.stringify(payload)}`);
    const rp = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, payload);
    assert.deepEqual([rp.status, rp.body.code], [400, "BAD_ARGS"], `stop rejected ${JSON.stringify(payload)}`);
  }
  assert.equal(hostCalls, 0);
  assert.equal(host.calls.bootEmulator, 0);
  assert.equal(host.calls.stopEmulator, 0);

  const big = JSON.stringify({ pad: "x".repeat(5000) });
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, big)).status, 413);
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, big)).status, 413);
});

test("ssh host with unset VS_DEVICE_PRACTICE_AVD reports not configured and refuses start; invalid value rejected without echoing", async () => {
  let hostCalls = 0;
  const host = createFakeDeviceHost({ devices: [] });
  const sshEnv = { VS_DEVICE_HOST: "ssh:mediapp" };
  const { port } = await start({ host, env: sshEnv, getHost: () => { hostCalls++; return host; } });

  const st = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(st.status, 200);
  assert.equal(st.body.configured, false);
  assert.equal(st.body.canStart, false);
  assert.equal(st.body.notSetUpReason, "not_configured");
  assert.doesNotMatch(st.raw, /mediapp|AVD|serial/i);

  const rs = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.deepEqual([rs.status, rs.body.code], [409, "NOT_CONFIGURED"]);
  assert.equal(hostCalls, 0);
  assert.equal(host.calls.bootEmulator, 0);

  // Also guards when a custom getHost returns kind: "ssh" even if env didn't say ssh:.
  const customSshHost = { ...host, kind: "ssh" };
  const { port: p2 } = await start({ host: customSshHost, env: {}, getHost: () => customSshHost });
  const rs2 = await http(p2, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.deepEqual([rs2.status, rs2.body.code], [409, "NOT_CONFIGURED"]);
  assert.equal(host.calls.bootEmulator, 0);

  // Invalid VS_DEVICE_PRACTICE_AVD is refused and never echoed back.
  const { port: p3 } = await start({
    host,
    env: { VS_DEVICE_FAKE: "1", VS_DEVICE_PRACTICE_AVD: "bad;rm -rf /secret/path" },
  });
  const st3 = await http(p3, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(st3.body.configured, false);
  assert.equal(st3.body.notSetUpReason, "invalid_config");
  assert.doesNotMatch(st3.raw, /bad;rm|secret\/path/i);
  const rs3 = await http(p3, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.deepEqual([rs3.status, rs3.body.code], [409, "INVALID_CONFIG"]);
});

test("double start joins one boot; stop unavailable while starting; stop works once ready; owner-started device never stopped", async () => {
  const host = createFakeDeviceHost({
    devices: [{ id: "dev_ownerphone01", serial: "dev_ownerphone01", state: "device", kind: "emulator" }],
    delays: { boot: 120 },
  });
  const { port } = await start({ host, env: { VS_DEVICE_FAKE: "1", VS_DEVICE_PRACTICE_AVD: "my_practice_avd" } });

  // Before starting anything, stop must refuse and never touch the owner's emulator.
  const stopOwner = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([stopOwner.status, stopOwner.body.code], [409, "NOT_OURS"]);
  assert.equal(host.calls.stopEmulator, 0);

  // Concurrent double start returns 202 and runs only one boot.
  const [s1, s2] = await Promise.all([
    http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {}),
    http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {}),
  ]);
  assert.equal(s1.status, 202);
  assert.equal(s2.status, 202);
  assert.equal(s1.body.state, "starting");
  assert.equal(host.calls.bootEmulator, 1);
  assert.equal(host.bootCalls[0].avdName, "my_practice_avd");
  assert.equal(s1.body.canStop, false);
  assert.match(s1.body.stopUnavailableReason, /starting/i);
  assert.doesNotMatch(JSON.stringify(s1.body), /my_practice_avd/);

  // Stop while starting is refused cleanly.
  const stopStarting = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([stopStarting.status, stopStarting.body.code], [409, "BOOT_IN_PROGRESS"]);

  // Wait for background boot to complete.
  let st;
  await until(async () => {
    st = (await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body;
    return st.state === "running";
  });
  // (poll synchronously via helper)
  const ready = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(ready.body.state, "running");
  assert.equal(ready.body.canStop, true);
  assert.equal(ready.body.canStart, false);
  assert.ok(ready.body.deviceId && ready.body.deviceId !== "dev_ownerphone01");

  // Starting again while running returns 409.
  const s3 = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.deepEqual([s3.status, s3.body.code], [409, "ALREADY_RUNNING"]);
  assert.equal(host.calls.bootEmulator, 1);

  // Stop removes only our practice phone, never the owner's.
  const stopOk = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(stopOk.status, 200);
  assert.equal(stopOk.body.state, "idle");
  assert.equal(stopOk.body.lastEvent, "stopped");
  assert.equal(host.calls.stopEmulator, 1);
  assert.equal(host.stopCalls[0].id, ready.body.deviceId);
  const listAfter = (await http(port, "GET", `${DEVICE_PREFIX}list`, LOCAL)).body.devices;
  assert.deepEqual(listAfter.map((d) => d.id), ["dev_ownerphone01"]);
});

test("stop while viewing ends the stream session first; stuck lease keeps ownership", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  const { port, routes } = await start({ host });
  const s = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.equal(s.status, 202);
  let deviceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { deviceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(deviceId);

  const tok = (await http(port, "POST", `${DEVICE_PREFIX}${deviceId}/session`, LOCAL)).body.token;
  const ws = await wsConnect(port, `${DEVICE_PREFIX}${deviceId}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${tok}`], headers: LOCAL });
  assert.equal(ws.status, 101);
  await ws.next((m) => m.t === "config");
  assert.equal(routes.sessions.size, 1);

  // First attempt: stream teardown gets stuck -> phone must NOT be stopped underneath it.
  host.fail.stop = 10;
  const stuckStop = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([stuckStop.status, stuckStop.body.code], [503, "TEARDOWN_FAILED"]);
  assert.equal(stuckStop.body.state, "stop_failed");
  assert.equal(stuckStop.body.canStop, true);
  assert.equal(stuckStop.body.unconfirmed, true);
  assert.equal(host.calls.stopEmulator, 0);

  // Clear stuck lease via /reset, open a fresh stream, then Stop closes the stream cleanly and stops the phone.
  host.fail.stop = 0;
  const reset = await http(port, "POST", `${DEVICE_PREFIX}${deviceId}/reset`, LOCAL);
  assert.equal(reset.status, 200);
  const tok2 = (await http(port, "POST", `${DEVICE_PREFIX}${deviceId}/session`, LOCAL)).body.token;
  const ws2 = await wsConnect(port, `${DEVICE_PREFIX}${deviceId}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${tok2}`], headers: LOCAL });
  assert.equal(ws2.status, 101);
  await ws2.next((m) => m.t === "config");

  const stopOk = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(stopOk.status, 200);
  assert.equal(stopOk.body.state, "idle");
  assert.equal(routes.sessions.size, 0);
  assert.equal(host.calls.stopEmulator, 1);
  ws2.close();
});

test("stop refuses while a branch build is busy on the practice phone", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  let busy = true;
  const deployManager = {
    rememberDeviceKey() {},
    getDeployStatus: () => ({ job: busy ? { phase: "installing" } : null, busy, otherServer: false }),
    closeAll: async () => {},
  };
  const { port } = await start({ host, routes: { deployManager } });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let deviceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { deviceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(deviceId);

  const refused = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([refused.status, refused.body.code], [409, "DEPLOY_BUSY"]);
  assert.equal(host.calls.stopEmulator, 0);

  busy = false;
  const ok = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(ok.status, 200);
  assert.equal(host.calls.stopEmulator, 1);
});

test("unconfirmed stop stays retryable; boot failure with ownedEmulatorId keeps ownership; boot timeout retries via start; errors redact secrets", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  const { port } = await start({ host });

  // 1. Boot timeout with sensitive details in error message (no ownedEmulatorId).
  host.practice.bootError = { code: "BOOT_TIMEOUT", message: "emulator-5556 at /home/secret/sdk on mediapp failed" };
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let failed;
  for (let i = 0; i < 40; i++) {
    failed = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (failed.body.state === "failed") break;
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.equal(failed.body.state, "failed");
  assert.equal(failed.body.canStart, true);
  assert.equal(failed.body.canStop, false);
  assert.doesNotMatch(failed.raw, /emulator-5556|\/home\/secret|mediapp|AVD/i);

  // 2. Boot failure carrying ownedEmulatorId keeps ownership so Stop can retry.
  host.practice.bootError = {
    code: "BOOT_TIMEOUT",
    message: "emulator-5558 timed out on ssh:mediapp C:\\Users\\alice\\Sdk",
    ownedEmulatorId: "dev_leakedemu01",
  };
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let leaked;
  for (let i = 0; i < 40; i++) {
    leaked = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (leaked.body.state === "stop_failed") break;
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.equal(leaked.body.state, "stop_failed");
  assert.equal(leaked.body.deviceId, "dev_leakedemu01");
  assert.equal(leaked.body.canStop, true);
  assert.equal(leaked.body.unconfirmed, true);
  assert.doesNotMatch(leaked.raw, /emulator-5558|mediapp|alice|AVD/i);

  // 3. Unconfirmed stop keeps ownership and stays retryable.
  host.practice.stopFail = 1;
  const badStop = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([badStop.status, badStop.body.code], [503, "EMU_STOP_FAILED"]);
  assert.equal(badStop.body.state, "stop_failed");
  assert.equal(badStop.body.canStop, true);
  assert.equal(badStop.body.unconfirmed, true);

  // Retry succeeds.
  const goodStop = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(goodStop.status, 200);
  assert.equal(goodStop.body.state, "idle");
  assert.equal(goodStop.body.lastEvent, "stopped");
  assert.equal(goodStop.body.unconfirmed, false);
});

test("emulator dying by itself is noticed on listDevices and cleared cleanly by Stop", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  const { port } = await start({ host });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let deviceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { deviceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(deviceId);

  host.removeDevice(deviceId);
  const listResp = await http(port, "GET", `${DEVICE_PREFIX}list`, LOCAL);
  assert.equal(listResp.body.devices.length, 0);

  const st = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(st.body.lastEvent, "exited");
  assert.equal(st.body.canStop, true);
  assert.match(st.body.error, /went offline/i);

  const cleared = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.state, "idle");
  assert.equal(cleared.body.canStart, true);
});

test("shutdown stops our practice phone before host.shutdown(); fresh server instance does not own surviving phone", async () => {
  const order = [];
  const host = createFakeDeviceHost({ devices: [] });
  const origStop = host.stopEmulator.bind(host);
  const origShutdown = host.shutdown.bind(host);
  host.stopEmulator = async (...args) => { order.push("stopEmulator"); return origStop(...args); };
  host.shutdown = async (...args) => { order.push("shutdown"); return origShutdown(...args); };

  const { port, routes } = await start({ host });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let deviceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { deviceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(deviceId);

  const results = await routes.closeAll();
  assert.deepEqual(results, []);
  assert.deepEqual(order, ["stopEmulator", "shutdown"]);
  assert.equal(host.ownedEmulators.size, 0);

  // Simulate post-crash restart: a surviving emulator exists on the host, new routes instance does not own it.
  const survivorHost = createFakeDeviceHost({
    devices: [{ id: "dev_survivoremu01", serial: "dev_survivoremu01", state: "device", kind: "emulator" }],
  });
  const { port: p2 } = await start({ host: survivorHost });
  const st2 = await http(p2, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(st2.body.state, "idle");
  assert.equal(st2.body.canStop, false);
  const stop2 = await http(p2, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([stop2.status, stop2.body.code], [409, "NOT_OURS"]);
  assert.equal(survivorHost.calls.stopEmulator, 0);
});

test("phonePaneLogic practice helpers", () => {
  assert.equal(parsePracticeStatusResponse(null), null);
  assert.equal(parsePracticeStatusResponse({ configured: true, state: "bogus" }), null);
  const parsed = parsePracticeStatusResponse({
    configured: true,
    state: "starting",
    deviceId: null,
    startedAt: 1000,
    elapsedMs: 5200,
    canStart: false,
    canStop: false,
    stopUnavailableReason: "Stop isn't available while the practice phone is starting.",
    error: null,
    errorCode: null,
    unconfirmed: false,
    lastEvent: null,
    notSetUpReason: null,
  });
  assert.ok(parsed);
  assert.equal(shouldPollPractice(parsed), true);
  assert.equal(formatPracticeElapsed(0), "0s");
  assert.equal(formatPracticeElapsed(12_900), "12s");
  assert.equal(formatPracticeElapsed(65_000), "1m 05s");
  assert.equal(shouldShowPracticeStart({ ...parsed, state: "idle", canStart: true }, 0, "no_device"), true);
  assert.equal(shouldShowPracticeStart({ ...parsed, state: "idle", canStart: true }, 0, "tools_missing"), false);
  assert.equal(shouldShowPracticeStart({ ...parsed, state: "idle", canStart: true }, 1, "no_device"), false);
  assert.equal(shouldShowPracticeCancel(parsed, 0, "no_device"), true);
  assert.equal(shouldShowPracticeCancel(parsed, 0, "ended"), true);
  assert.equal(shouldShowPracticeCancel(parsed, 1, "no_device"), false);
  assert.equal(shouldShowPracticeCancel({ ...parsed, state: "idle", canStart: true, canCancel: false }, 0, "no_device"), false);
  assert.equal(shouldShowPracticeCancel({ ...parsed, canCancel: false }, 0, "no_device"), false);
  assert.equal(parsed.canCancel, true);
  assert.equal(shouldShowPracticeStop({ ...parsed, state: "running", deviceId: "dev_abc12345", canStop: true }, "dev_abc12345"), true);
  assert.equal(shouldShowPracticeStop({ ...parsed, state: "running", deviceId: "dev_abc12345", canStop: true }, "dev_other001"), false);
  assert.equal(shouldShowPracticeStop({ ...parsed, state: "stop_failed", deviceId: "dev_abc12345", canStop: true }, ""), true);
  assert.equal(describePracticeNotSetUp({ ...parsed, configured: false, notSetUpReason: "not_configured" }), "The practice phone isn't set up on this server yet. Ask the coordinator in chat to set it up.");
  assert.equal(describePracticeNotSetUp({ ...parsed, configured: false, notSetUpReason: "invalid_config" }), "The practice phone isn't set up on this server yet. Ask the coordinator in chat to set it up.");
  assert.equal(formatEndedReason("EMULATOR_STOPPING"), "The practice phone is stopping.");
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: false, endedReason: "EMULATOR_STOPPING", attempt: 0 }), false);
});

test("H1: shutdown during start aborts the in-flight boot and finishes before host.shutdown()", async () => {
  const order = [];
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 5000 } });
  const origBoot = host.bootEmulator.bind(host);
  const origShutdown = host.shutdown.bind(host);
  let sawAbort = false;
  host.bootEmulator = (avd, opts = {}) => {
    order.push("boot-start");
    opts.signal?.addEventListener("abort", () => { sawAbort = true; order.push("boot-abort"); }, { once: true });
    return origBoot(avd, opts);
  };
  host.shutdown = async (...args) => { order.push("host-shutdown"); return origShutdown(...args); };

  const { port, routes } = await start({ host, routes: { practiceShutdownStopTimeoutMs: 1000 } });
  const st = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.equal(st.status, 202);
  assert.equal(st.body.state, "starting");
  for (let i = 0; i < 40 && host.calls.bootEmulator < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(host.calls.bootEmulator, 1);

  const t0 = Date.now();
  const results = await routes.closeAll();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `closeAll should abort boot quickly, took ${elapsed}ms`);
  assert.equal(sawAbort, true, "closeAll must abort the in-flight bootEmulator signal");
  assert.deepEqual(results, []);
  assert.equal(host.ownedEmulators.size, 0);
  assert.deepEqual(order, ["boot-start", "boot-abort", "host-shutdown"]);
  const afterSt = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(afterSt.body.state, "idle");
  assert.equal(afterSt.body.deviceId, null);
});

test("H2: boot finishing after shutdown with failing stopEmulator keeps ownership, stop_failed, unconfirmed, and reports in closeAll", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  let resolveBoot = null;
  host.bootEmulator = () => new Promise((res) => { resolveBoot = res; });
  host.stopEmulator = async () => {
    host.calls.stopEmulator++;
    throw Object.assign(new Error("remote stop not confirmed"), { code: "EMU_STOP_FAILED" });
  };

  const { port, routes } = await start({ host, routes: { practiceShutdownStopTimeoutMs: 1500 } });
  const st = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.equal(st.status, 202);
  for (let i = 0; i < 40 && !resolveBoot; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(resolveBoot);

  const closing = routes.closeAll();
  await new Promise((r) => setTimeout(r, 30));
  host.ownedEmulators.add("dev_lateemu00001");
  resolveBoot({ id: "dev_lateemu00001" });

  const results = await closing;
  assert.ok(results.some((r) => r.id === "dev_lateemu00001" && r.ok === false && r.error?.code === "EMU_STOP_FAILED"),
    `closeAll must report failed stop for late boot, got ${JSON.stringify(results)}`);
  const afterSt = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(afterSt.body.state, "stop_failed");
  assert.equal(afterSt.body.unconfirmed, true);
  assert.equal(afterSt.body.deviceId, "dev_lateemu00001");
  assert.equal(afterSt.body.canStop, true);
  assert.notEqual(afterSt.body.lastEvent, "stopped");
});

test("H2b: boot failing with ownedEmulatorId after shutdown whose stopEmulator fails keeps ownership and reports in closeAll", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  let rejectBoot = null;
  host.bootEmulator = () => new Promise((_res, rej) => { rejectBoot = rej; });
  host.stopEmulator = async () => {
    host.calls.stopEmulator++;
    throw Object.assign(new Error("stop failed"), { code: "EMU_STOP_FAILED" });
  };

  const { port, routes } = await start({ host, routes: { practiceShutdownStopTimeoutMs: 1500 } });
  const st = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.equal(st.status, 202);
  for (let i = 0; i < 40 && !rejectBoot; i++) await new Promise((r) => setTimeout(r, 10));
  const closing = routes.closeAll();
  await new Promise((r) => setTimeout(r, 30));
  const err = Object.assign(new Error("timeout"), { code: "BOOT_TIMEOUT", ownedEmulatorId: "dev_leaked000001" });
  rejectBoot(err);

  const results = await closing;
  assert.ok(results.some((r) => r.id === "dev_leaked000001" && r.ok === false),
    `closeAll must report leaked boot emulator stop failure, got ${JSON.stringify(results)}`);
  const afterSt = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(afterSt.body.state, "stop_failed");
  assert.equal(afterSt.body.unconfirmed, true);
  assert.equal(afterSt.body.deviceId, "dev_leaked000001");
  assert.equal(afterSt.body.canStop, true);
});

test("H3: stuck-lease shutdown retries lease stop within budget, stops owned emulator anyway, and reports unconfirmed teardown", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  const { port, routes } = await start({ host, routes: { practiceShutdownStopTimeoutMs: 1000 } });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let deviceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { deviceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(deviceId);

  const tok = await http(port, "POST", `${DEVICE_PREFIX}${deviceId}/session`, LOCAL);
  assert.equal(tok.status, 200);
  const ws = await wsConnect(port, `${DEVICE_PREFIX}${deviceId}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${tok.body.token}`], headers: LOCAL });
  assert.equal(ws.status, 101);
  await ws.next((m) => m.t === "config");

  host.fail.stop = 99;
  const retryBefore = host.calls.retryLeaseStop;
  const results = await routes.closeAll();
  ws.close();
  assert.ok(host.calls.retryLeaseStop > retryBefore, "closeAll must retry stuck lease stop");
  assert.equal(host.calls.stopEmulator, 1, "closeAll must still stop owned emulator even if lease stays stuck");
  assert.equal(host.ownedEmulators.size, 0, "owned emulator must not be orphaned");
  assert.ok(results.some((r) => r.id === deviceId && r.ok === false),
    `closeAll must report unconfirmed teardown, got ${JSON.stringify(results)}`);
});

test("H2/H1b: unconfirmed stop at shutdown and unconfirmed unregistered ssh boot abort report failure in closeAll", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  const { port, routes } = await start({ host, routes: { practiceShutdownStopTimeoutMs: 1000 } });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let deviceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { deviceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(deviceId);
  host.practice.stopFail = 1;
  const results = await routes.closeAll();
  assert.ok(results.some((r) => r.id === deviceId && r.ok === false && r.error?.code === "EMU_STOP_FAILED"),
    `expected unconfirmed stop failure in closeAll, got ${JSON.stringify(results)}`);
  const st = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(st.body.state, "stop_failed");
  assert.equal(st.body.unconfirmed, true);
  assert.equal(st.body.canStop, true);

  // Unregistered ssh abort (ownedEmulatorId + unconfirmed + unregistered, matching real SshDeviceHost)
  const sshHost = createFakeDeviceHost({ devices: [] });
  sshHost.kind = "ssh";
  sshHost.bootEmulator = (_avd, opts = {}) => new Promise((_res, rej) => {
    opts.signal?.addEventListener("abort", () => {
      const e = Object.assign(new Error("remote abort unconfirmed"), {
        code: "ABORTED",
        ownedEmulatorId: "dev_unregabort01",
        unconfirmed: true,
        unregistered: true,
      });
      rej(e);
    }, { once: true });
  });
  const s2 = await start({ host: sshHost, routes: { practiceAvd: "vs_pixel_x86_64", practiceShutdownStopTimeoutMs: 1000 } });
  const start2 = await http(s2.port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.equal(start2.status, 202);
  const res2 = await s2.routes.closeAll();
  assert.ok(res2.some((r) => r.id === "dev_unregabort01" && r.ok === false), `expected unconfirmed abort in closeAll, got ${JSON.stringify(res2)}`);
  const st2 = await http(s2.port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(st2.body.state, "stop_failed");
  assert.equal(st2.body.unconfirmed, true);
  assert.equal(st2.body.canStart, false);
  assert.equal(st2.body.canStop, true);
  assert.equal(st2.body.deviceId, "dev_unregabort01");
});

test("L1: getDeployStatus throwing refuses Stop as DEPLOY_BUSY without becoming a permanent dead end", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  let throwNext = true;
  const deployManager = {
    rememberDeviceKey() {},
    getDeployStatus() {
      if (throwNext) throw new Error("corrupt deploy state");
      return { busy: false, job: null };
    },
    getDeploy() { return null; },
    async closeAll() {},
  };
  const { port, routes } = await start({ host, routes: { deployManager } });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  let deviceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { deviceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(deviceId);

  const stop1 = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([stop1.status, stop1.body.code], [409, "DEPLOY_BUSY"]);
  assert.equal(stop1.body.canStop, true, "Stop must stay retryable when getDeployStatus throws");
  assert.equal(host.calls.stopEmulator, 0);

  throwNext = false;
  const stop2 = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(stop2.status, 200);
  assert.equal(stop2.body.state, "idle");
  assert.equal(host.calls.stopEmulator, 1);

  // Even if getDeployStatus always throws, shutdown still stops the emulator.
  throwNext = true;
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") break;
    await new Promise((res) => setTimeout(res, 20));
  }
  const results = await routes.closeAll();
  assert.deepEqual(results, []);
  assert.equal(host.ownedEmulators.size, 0);
});

test("L2: unregistered unconfirmed ssh launch exposes canStop, retries without emu kill, and clears to idle when gone", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  host.kind = "ssh";
  let emuKillCount = 0;
  let gone = false;
  host.bootEmulator = async () => {
    const e = Object.assign(new Error("timeout before registration"), {
      code: "BOOT_TIMEOUT",
      ownedEmulatorId: "dev_unreglaunch01",
      unconfirmed: true,
      unregistered: true,
    });
    throw e;
  };
  host.stopEmulator = async (id) => {
    host.calls.stopEmulator++;
    assert.equal(id, "dev_unreglaunch01");
    // Real SshDeviceHost never sends emu kill for unregistered launches; simulate exit-evidence check only
    if (!gone) throw Object.assign(new Error("still present or not yet settled"), { code: "EMU_STOP_FAILED" });
  };
  // Ensure deploy manager throwing on unknown unregistered handle does NOT block Stop with DEPLOY_BUSY
  const deployManager = {
    rememberDeviceKey() {},
    getDeployStatus() { throw new Error("UNKNOWN_DEVICE"); },
    getDeploy() { return null; },
    async closeAll() {},
  };
  const { port } = await start({ host, routes: { practiceAvd: "vs_pixel_x86_64", deployManager } });
  const startRes = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.equal(startRes.status, 202);
  let st = null;
  for (let i = 0; i < 40; i++) {
    st = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (st.body.state === "stop_failed") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(st.body.state, "stop_failed");
  assert.equal(st.body.unconfirmed, true);
  assert.equal(st.body.canStart, false);
  assert.equal(st.body.canStop, true, "unregistered unconfirmed state must allow Stop retry");
  assert.equal(st.body.deviceId, "dev_unreglaunch01");
  assert.match(st.body.error, /close it on that PC/i);

  const stop1 = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([stop1.status, stop1.body.code], [503, "EMU_STOP_FAILED"]);
  assert.equal(stop1.body.canStop, true);
  assert.equal(stop1.body.canStart, false);
  assert.match(stop1.body.error, /close it on that PC/i);
  assert.equal(emuKillCount, 0);

  gone = true;
  const stop2 = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(stop2.status, 200);
  assert.equal(stop2.body.state, "idle");
  assert.equal(stop2.body.unconfirmed, false);
  assert.equal(stop2.body.canStart, true);
  assert.equal(stop2.body.canStop, false);
  assert.equal(emuKillCount, 0);
});

test("L3: closeAll() runs deploy/streams/emulator stop in parallel under one deadline, stops emulator before host.shutdown(), and finishes inside cap", async () => {
  const { DEVICE_SHUTDOWN_TIMEOUT_MS } = await import("../server/device-routes.mjs");
  assert.equal(DEVICE_SHUTDOWN_TIMEOUT_MS, 10_000);

  const events = [];
  const t0Ref = { t: 0 };
  const mark = (name, extra = {}) => events.push({ name, at: Date.now() - t0Ref.t, ...extra });

  const host = createFakeDeviceHost({ devices: [] });
  let shutdownOpts = null;
  let stopTimer = null;
  let shutdownTimer = null;
  let deployTimer = null;
  host.stopEmulator = async (id, opts = {}) => {
    mark("emu-stop-start", { timeoutMs: opts.timeoutMs });
    await new Promise((r) => setTimeout(r, 250));
    mark("emu-stop-done");
    host.ownedEmulators.delete(id);
  };
  host.shutdown = async (opts = {}) => {
    shutdownOpts = opts;
    mark("host-shutdown-start", { timeoutMs: opts.timeoutMs });
    await new Promise((r) => { shutdownTimer = setTimeout(r, 5000); shutdownTimer.unref?.(); });
    mark("host-shutdown-done");
    return { stopped: true };
  };
  const deployManager = {
    rememberDeviceKey() {},
    getDeployStatus() { return { busy: false, job: null }; },
    getDeploy() { return null; },
    async closeAll() {
      mark("deploy-close-start");
      await new Promise((r) => { deployTimer = setTimeout(r, 5000); deployTimer.unref?.(); });
      mark("deploy-close-done");
    },
  };
  const capMs = 2000;
  const { port, routes } = await start({ host, routes: { deployManager, shutdownTimeoutMs: capMs } });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") break;
    await new Promise((res) => setTimeout(res, 20));
  }

  // Slow stream teardown on another device runs in parallel too
  const otherDev = { id: "dev_otherstream001", serial: "dev_otherstream001", state: "device", kind: "phone" };
  host.setDevices([...await host.listDevices(), otherDev]);
  const origAcquire = host.acquireStreamLease.bind(host);
  host.acquireStreamLease = (id, opts) => {
    const lease = origAcquire(id, opts);
    if (id !== otherDev.id) return lease;
    return Object.freeze({
      ...lease,
      stop: async () => {
        mark("stream-stop-start");
        await new Promise((r) => { stopTimer = setTimeout(r, 5000); stopTimer.unref?.(); });
        mark("stream-stop-done");
        return { state: "closed" };
      },
    });
  };
  const tok = await http(port, "POST", `${DEVICE_PREFIX}${otherDev.id}/session`, LOCAL);
  assert.equal(tok.status, 200);
  const ws = await wsConnect(port, `${DEVICE_PREFIX}${otherDev.id}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${tok.body.token}`], headers: LOCAL });
  assert.equal(ws.status, 101);
  await ws.next((m) => m.t === "config");

  t0Ref.t = Date.now();
  const results = await routes.closeAll();
  const elapsed = Date.now() - t0Ref.t;
  ws.close();
  if (stopTimer) clearTimeout(stopTimer);
  if (shutdownTimer) clearTimeout(shutdownTimer);
  if (deployTimer) clearTimeout(deployTimer);

  assert.ok(elapsed <= capMs + 400, `closeAll must finish inside cap=${capMs}ms, took ${elapsed}ms`);
  const emuStart = events.find((e) => e.name === "emu-stop-start");
  const emuDone = events.find((e) => e.name === "emu-stop-done");
  const deployStart = events.find((e) => e.name === "deploy-close-start");
  const streamStart = events.find((e) => e.name === "stream-stop-start");
  const hostStart = events.find((e) => e.name === "host-shutdown-start");
  assert.ok(emuStart && emuDone && deployStart && streamStart && hostStart, `missing events: ${JSON.stringify(events)}`);
  assert.ok(emuStart.at < 200, `emulator stop must start immediately in parallel with deploy, started at ${emuStart.at}ms`);
  assert.ok(streamStart.at < 200, `stream stop must start immediately in parallel, started at ${streamStart.at}ms`);
  assert.ok(emuDone.at <= hostStart.at, `emulator stop (${emuDone.at}ms) must finish before host.shutdown() (${hostStart.at}ms)`);
  assert.ok(Number.isFinite(shutdownOpts?.timeoutMs) && shutdownOpts.timeoutMs <= capMs, `host.shutdown must receive remaining budget, got ${JSON.stringify(shutdownOpts)}`);
  assert.ok(results.some((r) => r.ok === false), `unconfirmed/timed-out shutdown steps must be reported, got ${JSON.stringify(results)}`);
});

test("fake device host keeps caller serial for deviceKey across init, setDevices, and listDevices (idea-3720)", async () => {
  const home = mkdtempSync(join(tmpdir(), "vs-fake-key-"));
  try {
    const hostA = createFakeDeviceHost({
      home,
      devices: [
        { id: "dev_fakea01", serial: "SER-SAME-1", state: "device", kind: "emulator" },
        { id: "dev_fakenoserial01", state: "device", kind: "emulator" },
      ],
    });
    const hostB = createFakeDeviceHost({
      home,
      devices: [
        { id: "dev_fakeb01", serial: "SER-SAME-1", state: "device", kind: "emulator" },
        { id: "dev_fakediff01", serial: "SER-DIFF-2", state: "device", kind: "emulator" },
      ],
    });

    assert.equal(hostA.deviceKey("dev_fakea01"), hostB.deviceKey("dev_fakeb01"));
    assert.notEqual(hostA.deviceKey("dev_fakea01"), hostB.deviceKey("dev_fakediff01"));
    const listA = await hostA.listDevices();
    assert.equal(listA.find((d) => d.id === "dev_fakea01").serial, "SER-SAME-1");
    assert.equal(listA.find((d) => d.id === "dev_fakenoserial01").serial, "dev_fakenoserial01");

    hostA.setDevices([
      { id: "dev_fakea02", serial: "SER-SAME-3", state: "device", kind: "emulator" },
      { id: "dev_fakea03", state: "device", kind: "emulator" },
    ]);
    hostB.setDevices([
      { id: "dev_fakeb02", serial: "SER-SAME-3", state: "device", kind: "emulator" },
      { id: "dev_fakeb03", serial: "SER-DIFF-4", state: "device", kind: "emulator" },
    ]);
    assert.equal(hostA.deviceKey("dev_fakea02"), hostB.deviceKey("dev_fakeb02"));
    assert.notEqual(hostA.deviceKey("dev_fakea02"), hostB.deviceKey("dev_fakeb03"));
    assert.equal((await hostA.listDevices()).find((d) => d.id === "dev_fakea03").serial, "dev_fakea03");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("stop vs deploy race: deploy refused while stopping, re-check refuses stop and restores state, other devices unaffected (idea-3720)", async () => {
  const otherDev = { id: "dev_otherdev0001", serial: "dev_otherdev0001", state: "device", kind: "phone" };
  const host = createFakeDeviceHost({ devices: [otherDev] });
  const startDeployCalls = [];
  let deployBusy = false;
  let releaseLeaseStop = null;
  let onLeaseStopEntered = null;
  let flipBusyOnLeaseStop = false;

  let practiceId = null;
  const deployManager = {
    rememberDeviceKey() {},
    getDeployStatus(id) {
      return { busy: id === practiceId ? deployBusy : false, job: null };
    },
    getDeploy() { return null; },
    async startDeploy({ deviceId }) {
      startDeployCalls.push(deviceId);
      return { jobId: "dep_testjob01", deviceId, phase: "queued" };
    },
    async closeAll() {},
  };

  const origAcquire = host.acquireStreamLease.bind(host);
  host.acquireStreamLease = (id, opts) => {
    const lease = origAcquire(id, opts);
    if (id !== practiceId) return lease;
    return Object.freeze({
      ...lease,
      stop: async (reason) => {
        onLeaseStopEntered?.();
        if (releaseLeaseStop) {
          await new Promise((resolve) => { releaseLeaseStop.wait = resolve; });
        }
        if (flipBusyOnLeaseStop) deployBusy = true;
        return lease.stop(reason);
      },
    });
  };

  const { port } = await start({ host, routes: { deployManager } });
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { practiceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(practiceId);

  const openStream = async () => {
    const tok = await http(port, "POST", `${DEVICE_PREFIX}${practiceId}/session`, LOCAL);
    assert.equal(tok.status, 200);
    const ws = await wsConnect(port, `${DEVICE_PREFIX}${practiceId}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${tok.body.token}`], headers: LOCAL });
    assert.equal(ws.status, 101);
    await ws.next((m) => m.t === "config");
    return ws;
  };

  // Order A: Stop starts first (enters stopping, blocks in lease.stop); deploy to practice phone is refused, other device succeeds.
  const wsA = await openStream();
  releaseLeaseStop = { wait: null };
  let enteredA;
  const enteredAPromise = new Promise((r) => { enteredA = r; });
  onLeaseStopEntered = enteredA;
  const stopAP = http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  await enteredAPromise;

  const midState = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
  assert.equal(midState.body.state, "stopping");

  const deployPractice = await http(port, "POST", `${DEVICE_PREFIX}${practiceId}/deploy`, LOCAL, { ref: "master" });
  assert.deepEqual([deployPractice.status, deployPractice.body.code], [409, "EMULATOR_STOPPING"]);
  assert.deepEqual(startDeployCalls, [], "deploy to stopping practice phone must not call startDeploy");

  const deployOther = await http(port, "POST", `${DEVICE_PREFIX}${otherDev.id}/deploy`, LOCAL, { ref: "master" });
  assert.equal(deployOther.status, 202, "deploy to another device must be unaffected");
  assert.deepEqual(startDeployCalls, [otherDev.id]);

  releaseLeaseStop.wait();
  const stopARes = await stopAP;
  wsA.close();
  assert.equal(stopARes.status, 200);
  assert.equal(stopARes.body.state, "idle");
  assert.equal(host.calls.stopEmulator, 1);

  // Order B: Deploy becomes busy during async teardown after stopping is set; Stop re-checks, refuses, and preserves prior stop_failed state.
  releaseLeaseStop = null;
  onLeaseStopEntered = null;
  await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  practiceId = null;
  for (let i = 0; i < 40; i++) {
    const r = await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL);
    if (r.body.state === "running") { practiceId = r.body.deviceId; break; }
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(practiceId);
  host.practice.stopFail = 1;
  const failedOnce = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(failedOnce.status, 503);
  assert.equal(failedOnce.body.state, "stop_failed");
  assert.equal(failedOnce.body.unconfirmed, true);
  assert.equal(failedOnce.body.errorCode, "EMU_STOP_FAILED");
  const stopCallsBefore = host.calls.stopEmulator;

  const wsB = await openStream();
  flipBusyOnLeaseStop = true;
  const stopBRes = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  wsB.close();
  assert.deepEqual([stopBRes.status, stopBRes.body.code], [409, "DEPLOY_BUSY"]);
  assert.equal(host.calls.stopEmulator, stopCallsBefore, "re-check must prevent stopEmulator when deploy became busy");
  assert.equal(stopBRes.body.state, "stop_failed", "refused Stop must restore prior state");
  assert.equal(stopBRes.body.unconfirmed, true, "refused Stop must restore unconfirmed");
  assert.equal(stopBRes.body.errorCode, "EMU_STOP_FAILED", "refused Stop must restore errorCode");
  assert.equal(stopBRes.body.canStop, true);

  deployBusy = false;
  flipBusyOnLeaseStop = false;
  const stopClean = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(stopClean.status, 200);
  assert.equal(stopClean.body.state, "idle");
});

test("closeAll orders late boot cleanup before host.shutdown() within single deadline (idea-3720)", async () => {
  // Case A: late boot cleanup finishes after emuDeadline (900ms) but before deadline (1200ms).
  {
    const marks = [];
    const t0 = { v: 0 };
    const mark = (name, extra = {}) => marks.push({ name, at: Date.now() - t0.v, ...extra });
    const host = createFakeDeviceHost({ devices: [] });
    host.bootEmulator = (_avd, opts = {}) => new Promise((_res, rej) => {
      opts.signal?.addEventListener("abort", () => {
        mark("late-cleanup-start");
        setTimeout(() => {
          mark("late-cleanup-done");
          rej(Object.assign(new Error("late cleanup finished"), { code: "ABORTED" }));
        }, 1000);
      }, { once: true });
    });
    host.shutdown = async (opts = {}) => {
      mark("host-shutdown-start", { timeoutMs: opts.timeoutMs });
      return { stopped: true };
    };
    const capMs = 1200;
    const { port, routes } = await start({ host, routes: { shutdownTimeoutMs: capMs } });
    const started = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
    assert.equal(started.status, 202);
    t0.v = Date.now();
    await routes.closeAll();
    const elapsed = Date.now() - t0.v;
    const cleanupDone = marks.find((m) => m.name === "late-cleanup-done");
    const shutdownStart = marks.find((m) => m.name === "host-shutdown-start");
    assert.ok(cleanupDone && shutdownStart, `missing marks: ${JSON.stringify(marks)}`);
    assert.ok(cleanupDone.at <= shutdownStart.at, `host.shutdown() (${shutdownStart.at}ms) must not start before late boot cleanup (${cleanupDone.at}ms)`);
    assert.ok(elapsed <= capMs + 300, `closeAll must stay inside single deadline ${capMs}ms, took ${elapsed}ms`);
  }

  // Case B: late boot cleanup hangs past deadline -> host.shutdown() is skipped and deadline is not lengthened.
  {
    let hostShutdownCalled = false;
    let hangTimer = null;
    const host = createFakeDeviceHost({ devices: [] });
    host.bootEmulator = (_avd, opts = {}) => new Promise((_res, rej) => {
      opts.signal?.addEventListener("abort", () => {
        hangTimer = setTimeout(() => rej(Object.assign(new Error("hung"), { code: "ABORTED" })), 5000);
        hangTimer.unref?.();
      }, { once: true });
    });
    host.shutdown = async () => { hostShutdownCalled = true; return { stopped: true }; };
    const capMs = 600;
    const { port, routes } = await start({ host, routes: { shutdownTimeoutMs: capMs } });
    const started = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
    assert.equal(started.status, 202);
    const t0 = Date.now();
    const results = await routes.closeAll();
    const elapsed = Date.now() - t0;
    if (hangTimer) clearTimeout(hangTimer);
    assert.equal(hostShutdownCalled, false, "host.shutdown() must not start while late boot cleanup is still running");
    assert.ok(elapsed <= capMs + 300, `closeAll must not lengthen deadline ${capMs}ms, took ${elapsed}ms`);
    assert.ok(results.some((r) => String(r.id).startsWith("host:") && r.ok === false && r.error?.code === "SHUTDOWN_UNCONFIRMED"),
      `expected SHUTDOWN_UNCONFIRMED for skipped host shutdown, got ${JSON.stringify(results)}`);
  }
});

test("sendDeployError hides raw non-DeployError messages with paths and keeps DeployError messages (idea-3704)", async () => {
  const { DeployError } = await import("../server/device-deploy.mjs");
  const dev = { id: "dev_deperr0001", serial: "dev_deperr0001", state: "device", kind: "phone" };
  const host = createFakeDeviceHost({ devices: [dev] });
  let nextErr = Object.assign(new Error("ENOENT: open /home/secret/keystore.jks"), { code: "ENOENT" });
  const deployManager = {
    rememberDeviceKey() {},
    getDeployStatus() { return { busy: false, job: null }; },
    getDeploy() { return null; },
    async startDeploy() { throw nextErr; },
    async closeAll() {},
  };
  const errs = [];
  const origErr = console.error;
  console.error = (...x) => errs.push(x.join(" "));
  try {
    const { port } = await start({ host, routes: { deployManager } });
    const r1 = await http(port, "POST", `${DEVICE_PREFIX}${dev.id}/deploy`, LOCAL, { ref: "master" });
    assert.equal(r1.status, 500);
    assert.equal(r1.body.code, "ENOENT");
    assert.equal(r1.body.error, "deploy error");
    assert.doesNotMatch(r1.raw, /\/home\/secret|keystore\.jks/i);
    assert.ok(errs.some((e) => e.includes("/home/secret/keystore.jks")), "server must log raw error detail");

    nextErr = new DeployError("BAD_REF", "bad ref details", { status: 400 });
    const r2 = await http(port, "POST", `${DEVICE_PREFIX}${dev.id}/deploy`, LOCAL, { ref: "master" });
    assert.equal(r2.status, 400);
    assert.equal(r2.body.code, "BAD_REF");
    assert.equal(r2.body.error, "bad ref details");
  } finally {
    console.error = origErr;
  }
});

test("device-fake copies unregistered on bootError without adding to liveDevices (idea-3721)", async () => {
  const host = createFakeDeviceHost({ devices: [] });
  host.practice.bootError = {
    code: "BOOT_TIMEOUT",
    message: "timeout before registration",
    ownedEmulatorId: "dev_fakeunreg01",
    unconfirmed: true,
    unregistered: true,
  };
  const err = await host.bootEmulator("vs_pixel_x86_64").then(() => null, (e) => e);
  assert.equal(err?.code, "BOOT_TIMEOUT");
  assert.equal(err?.ownedEmulatorId, "dev_fakeunreg01");
  assert.equal(err?.unconfirmed, true);
  assert.equal(err?.unregistered, true);
  assert.equal(host.ownedEmulators.has("dev_fakeunreg01"), true);
  assert.equal((await host.listDevices()).some((d) => d.id === "dev_fakeunreg01"), false);
});

test("practice/cancel aborts an in-flight start cleanly and enforces state/body rules (idea-3692)", async () => {
  const host = createFakeDeviceHost({ devices: [], delays: { boot: 5000 } });
  const { port } = await start({ host });

  // Idle -> 409 NOT_STARTING; bad body -> 400; oversized -> 413.
  const idleCancel = await http(port, "POST", `${DEVICE_PREFIX}practice/cancel`, LOCAL, {});
  assert.deepEqual([idleCancel.status, idleCancel.body.code], [409, "NOT_STARTING"]);
  const badArgs = await http(port, "POST", `${DEVICE_PREFIX}practice/cancel`, LOCAL, { avd: "evil" });
  assert.deepEqual([badArgs.status, badArgs.body.code], [400, "BAD_ARGS"]);
  const big = "{" + `"x":"${"a".repeat(5000)}"` + "}";
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}practice/cancel`, LOCAL, big)).status, 413);

  // Start -> canCancel is true; Cancel returns 202 stopping; duplicate Cancel joins; Stop during cancel returns 409 BOOT_IN_PROGRESS.
  const s = await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {});
  assert.equal(s.status, 202);
  assert.equal(s.body.state, "starting");
  assert.equal(s.body.canCancel, true);

  const c1 = await http(port, "POST", `${DEVICE_PREFIX}practice/cancel`, LOCAL, {});
  assert.equal(c1.status, 202);
  assert.equal(c1.body.state, "stopping");
  assert.equal(c1.body.canCancel, false);
  assert.equal(c1.body.joined, false);

  await until(async () => (await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body.state === "idle");
  const after = (await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body;
  assert.equal(after.state, "idle");
  assert.equal(after.canStart, true);
  assert.equal(after.canCancel, false);
  assert.equal(after.lastEvent, "stopped");
  assert.equal(host.ownedEmulators.size, 0);

  // Race: cancel called while a non-aborting boot resolves with an emulator -> stops that emulator and settles idle.
  let releaseBoot;
  const racingHost = createFakeDeviceHost({ devices: [] });
  racingHost.bootEmulator = async () => {
    await new Promise((r) => { releaseBoot = r; });
    racingHost.ownedEmulators.add("dev_fakerace01");
    racingHost.setDevices([{ id: "dev_fakerace01", serial: "dev_fakerace01", state: "device", kind: "emulator" }]);
    return { id: "dev_fakerace01" };
  };
  const { port: p2 } = await start({ host: racingHost });
  assert.equal((await http(p2, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {})).status, 202);
  const rc1 = await http(p2, "POST", `${DEVICE_PREFIX}practice/cancel`, LOCAL, {});
  assert.equal(rc1.status, 202);
  assert.equal(rc1.body.state, "stopping");
  const rc2 = await http(p2, "POST", `${DEVICE_PREFIX}practice/cancel`, LOCAL, {});
  assert.equal(rc2.status, 202);
  assert.equal(rc2.body.joined, true);
  const stopDuringCancel = await http(p2, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.deepEqual([stopDuringCancel.status, stopDuringCancel.body.code], [409, "BOOT_IN_PROGRESS"]);
  releaseBoot();
  await until(async () => (await http(p2, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body.state === "idle");
  assert.equal(racingHost.ownedEmulators.size, 0);
  assert.equal(racingHost.calls.stopEmulator, 1);

  // Race: cancel hits unconfirmed stop failure -> settles stop_failed with canStop, does NOT pollute closeAll after user recovers.
  let releaseUnconf;
  const unconfHost = createFakeDeviceHost({ devices: [] });
  unconfHost.practice.stopFail = 1;
  unconfHost.bootEmulator = async () => {
    await new Promise((r) => { releaseUnconf = r; });
    unconfHost.ownedEmulators.add("dev_fakeunconf01");
    unconfHost.setDevices([{ id: "dev_fakeunconf01", serial: "dev_fakeunconf01", state: "device", kind: "emulator" }]);
    return { id: "dev_fakeunconf01" };
  };
  const { port: p3, routes: r3 } = await start({ host: unconfHost });
  assert.equal((await http(p3, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {})).status, 202);
  assert.equal((await http(p3, "POST", `${DEVICE_PREFIX}practice/cancel`, LOCAL, {})).status, 202);
  releaseUnconf();
  await until(async () => (await http(p3, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body.state === "stop_failed");
  const sf = (await http(p3, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body;
  assert.equal(sf.canStop, true);
  assert.equal(sf.unconfirmed, true);
  const retryStop = await http(p3, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(retryStop.status, 200);
  assert.equal(retryStop.body.state, "idle");
  const closed = await r3.closeAll();
  assert.equal(closed.every((x) => x.ok), true);
});

async function spawnPeerSleeper() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return child;
}

test("practice/stop shares cross-server phone lock: refuses live peer, keeps stream, releases on error, reaps dead lock, guards shutdown (idea-3725)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vs-practice-lock-"));
  const peer = await spawnPeerSleeper();
  t.after(() => {
    try { peer.kill("SIGKILL"); } catch {}
    rmSync(home, { recursive: true, force: true });
  });

  const projectName = "VibeSquad";
  const host = createFakeDeviceHost({ devices: [] });
  const deploy = createDeviceDeployManager({ home, project: projectName, repoRoot: process.cwd() });
  const { port, routes } = await start({
    host,
    routes: { deployManager: deploy, deployOpts: { home, project: projectName } },
  });

  // Start the practice phone so this server owns it.
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {})).status, 202);
  let practice;
  await until(async () => {
    practice = (await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body;
    return practice.state === "running" && Boolean(practice.deviceId);
  });
  const ownedId = practice.deviceId;
  const deviceKey = host.deviceKey(ownedId, { home });
  assert.ok(deviceKey, "expected fake host to compute stable deviceKey");
  const lockDir = deployStateDir(projectName, home);
  mkdirSync(lockDir, { recursive: true });
  const lockFile = join(lockDir, `device-${deviceKey}.lock`);

  // Attach a fake session so we verify a refused Stop never ends the viewer's stream.
  let sessionEnded = 0;
  routes.sessions.set(ownedId, {
    id: ownedId,
    end: async () => { sessionEnded++; return { ok: true }; },
  });

  // 1. Live peer holds the lock -> Stop refuses with 409, does not call stopEmulator, does not end stream, leaves lock intact.
  const peerStart = processStart(peer.pid);
  const peerLockBody = JSON.stringify({
    pid: peer.pid,
    startedAt: new Date().toISOString(),
    token: "peer-token-1234",
    processStart: peerStart,
    jobId: "peer-job-1",
    deviceKey,
  });
  writeFileSync(lockFile, peerLockBody);
  let stopInvoked = 0;
  const origStop = host.stopEmulator.bind(host);
  host.stopEmulator = async (...args) => {
    stopInvoked++;
    return origStop(...args);
  };

  const refusedPeer = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(refusedPeer.status, 409);
  assert.equal(refusedPeer.body.code, "DEPLOY_BUSY");
  assert.equal(refusedPeer.body.otherServer, true);
  assert.match(refusedPeer.body.error, /Another VibeSquad server/i);
  assert.equal(stopInvoked, 0, "Stop must not kill a phone held by a live peer");
  assert.equal(sessionEnded, 0, "Stop refused by peer lock must not end active stream");
  assert.equal(existsSync(lockFile), true, "peer lock file must remain untouched");
  assert.equal(readFileSync(lockFile, "utf8"), peerLockBody);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body.state, "running");

  // 1b. Server shutdown must NOT kill a phone held by a live peer.
  const closeRes = await routes.closeAll();
  assert.equal(stopInvoked, 0, "closeAll must not kill a phone held by a live peer");
  assert.equal(closeRes.some((x) => x.ok === false && x.error?.code === "DEPLOY_BUSY"), true);
  assert.equal(existsSync(lockFile), true, "peer lock file must remain intact after shutdown");

  // 2. Crashed holder (dead PID) does not block Stop for good.
  peer.kill("SIGKILL");
  await new Promise((r) => peer.once("exit", r));
  // Keep a lock owned by the now-dead PID (stale).
  writeFileSync(lockFile, JSON.stringify({
    pid: peer.pid,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    token: "dead-token-1234",
    processStart: peerStart,
    jobId: "dead-job-1",
    deviceKey,
  }));

  // 3. Stop error releases the lock so a retry or peer deploy can proceed.
  let enteredStop;
  let releaseStop;
  const enteredStopP = new Promise((r) => { enteredStop = r; });
  const releaseStopP = new Promise((r) => { releaseStop = r; });
  let failNextStop = true;
  host.stopEmulator = async (...args) => {
    stopInvoked++;
    enteredStop();
    await releaseStopP;
    if (failNextStop) {
      failNextStop = false;
      throw Object.assign(new Error("boom"), { code: "EMU_STOP_FAILED" });
    }
    return origStop(...args);
  };

  const failingStopP = http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  await enteredStopP;
  // While Stop is in flight, the cross-server lock file MUST be held by this server.
  assert.equal(existsSync(lockFile), true, "Stop must hold the cross-server lock while stopping");
  const heldLock = JSON.parse(readFileSync(lockFile, "utf8"));
  assert.equal(heldLock.pid, process.pid);
  assert.equal(heldLock.deviceKey, deviceKey);
  assert.match(heldLock.jobId, /^practice-stop-/);
  assert.throws(
    () => deploy.acquireDeviceStopLock(ownedId, host),
    (err) => err?.code === "DEPLOY_BUSY" && err?.status === 409,
    "concurrent lock acquire must be refused while Stop holds the phone lock",
  );
  // Real second process (different PID) must see the lock as held by a live peer server.
  const peerProbe = await new Promise((resolve) => {
    const child = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import { createDeviceDeployManager } from "./server/device-deploy.mjs";
       const mgr = createDeviceDeployManager({ home: ${JSON.stringify(home)}, project: ${JSON.stringify(projectName)}, repoRoot: process.cwd() });
       try {
         mgr.acquireDeviceStopLock(${JSON.stringify(ownedId)}, { deviceKey: () => ${JSON.stringify(deviceKey)} });
         console.log("ACQUIRED");
       } catch (e) {
         console.log(JSON.stringify({ code: e?.code, status: e?.status, otherServer: e?.otherServer }));
       }`,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.once("close", () => resolve(out.trim()));
  });
  assert.deepEqual(JSON.parse(peerProbe), { code: "DEPLOY_BUSY", status: 409, otherServer: true });
  releaseStop();
  const failingStop = await failingStopP;
  assert.equal(failingStop.status, 503);
  assert.equal(existsSync(lockFile), false, "Stop MUST release the phone lock even when stopEmulator throws");

  // 4. Retry Stop succeeds and leaves no lock behind.
  const okStop = await http(port, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
  assert.equal(okStop.status, 200);
  assert.equal(okStop.body.state, "idle");
  assert.equal(existsSync(lockFile), false, "lock file must be removed after Stop succeeds");
  assert.ok(stopInvoked >= 2);
});

test("review L1/L2: shutdown logs when skipping peer-locked phone and still stops on non-peer lock failure", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "vs-practice-l1l2-home-"));
  const scratchRoot = mkdtempSync(join(tmpdir(), "vs-practice-l1l2-scratch-"));
  t.after(() => {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
    try { rmSync(scratchRoot, { recursive: true, force: true }); } catch {}
  });
  const projectName = "proj-l1l2";
  const host = createFakeDeviceHost({
    devices: [],
    practiceConfigured: true,
    practiceBootMs: 20,
    practiceAvd: "vs_pixel_x86_64",
  });
  let stopInvoked = 0;
  const origStop = host.stopEmulator.bind(host);
  host.stopEmulator = async (...args) => {
    stopInvoked++;
    return origStop(...args);
  };

  // Case L1: live peer holds lock -> closeAll skips stopping AND logs a clear warning.
  const peer = spawn(process.execPath, ["-e", "setInterval(()=>{},10000)"], { stdio: "ignore" });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(" ")); };
  try {
    const deploy = createDeviceDeployManager({ home, scratchRoot, project: projectName, repoRoot: process.cwd() });
    const routes = createDeviceRoutes({ getHost: () => host, pingMs: 0, env: { VS_DEVICE_FAKE: "1" }, deployManager: deploy });
    const server = createServer((req, res) => { if (!routes.handleHttp(req, res)) { res.writeHead(404); res.end(); } });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    t.after(async () => {
      server.close();
      try { peer.kill("SIGKILL"); } catch {}
    });

    assert.equal((await http(port, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {})).status, 202);
    let st;
    await until(async () => {
      st = (await http(port, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body;
      return st.state === "running" && Boolean(st.deviceId);
    });
    const deviceKey = host.deviceKey(st.deviceId, { home });
    const lockDir = deployStateDir(projectName, home);
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, `device-${deviceKey}.lock`), JSON.stringify({
      pid: peer.pid,
      startedAt: new Date().toISOString(),
      token: "peer-l1-tok", // gitleaks:allow
      processStart: processStart(peer.pid),
      jobId: "peer-job-l1",
      deviceKey,
    }));
    const res1 = await routes.closeAll();
    assert.equal(stopInvoked, 0, "must not kill peer-locked emulator");
    assert.equal(res1.some((x) => x.ok === false && x.error?.code === "DEPLOY_BUSY"), true);
    assert.ok(
      warns.some((w) => /live peer/i.test(w) && /no owner/i.test(w) && w.includes(st.deviceId)),
      `expected clear shutdown warning for peer-locked phone, got: ${JSON.stringify(warns)}`,
    );
  } finally {
    console.warn = origWarn;
    try { peer.kill("SIGKILL"); } catch {}
  }

  // Case L2: non-peer lock failure (DEVICE_KEY_UNAVAILABLE / LOCK_FAILED / mkdir error) -> closeAll STILL stops our own phone.
  for (const [label, lockErr] of [
    ["DEVICE_KEY_UNAVAILABLE", Object.assign(new Error("no key"), { code: "DEVICE_KEY_UNAVAILABLE" })],
    ["LOCK_FAILED", Object.assign(new Error("cannot write lock"), { code: "LOCK_FAILED" })],
    ["EACCES", Object.assign(new Error("permission denied"), { code: "EACCES" })],
  ]) {
    let stops = 0;
    const h = createFakeDeviceHost({
      devices: [],
      practiceConfigured: true,
      practiceBootMs: 20,
      practiceAvd: "vs_pixel_x86_64",
    });
    const oStop = h.stopEmulator.bind(h);
    h.stopEmulator = async (...args) => { stops++; return oStop(...args); };
    const fakeDeploy = {
      ...createDeviceDeployManager({ home, scratchRoot, project: projectName, repoRoot: process.cwd() }),
      acquireDeviceStopLock: () => { throw lockErr; },
    };
    const r = createDeviceRoutes({ getHost: () => h, pingMs: 0, env: { VS_DEVICE_FAKE: "1" }, deployManager: fakeDeploy });
    const s = createServer((req, res) => { if (!r.handleHttp(req, res)) { res.writeHead(404); res.end(); } });
    await new Promise((res) => s.listen(0, "127.0.0.1", res));
    const p = s.address().port;
    try {
      assert.equal((await http(p, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {})).status, 202);
      await until(async () => (await http(p, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body.state === "running");
      const closeRes = await r.closeAll();
      assert.equal(stops, 1, `${label}: shutdown must still stop our own phone on non-peer lock error`);
      assert.equal(closeRes.some((x) => x.ok === false), false, `${label}: expected clean shutdown, got ${JSON.stringify(closeRes)}`);
    } finally {
      s.close();
    }
  }

  // Case L3: outside shutdown, LOCK_FAILED and DEVICE_KEY_UNAVAILABLE return their own codes (503), not DEPLOY_BUSY (409).
  for (const [label, lockErr, expectedCode] of [
    ["DEVICE_KEY_UNAVAILABLE", Object.assign(new Error("no key"), { code: "DEVICE_KEY_UNAVAILABLE" }), "DEVICE_KEY_UNAVAILABLE"],
    ["LOCK_FAILED", Object.assign(new Error("cannot write lock"), { code: "LOCK_FAILED" }), "LOCK_FAILED"],
    ["EACCES", Object.assign(new Error("permission denied"), { code: "EACCES" }), "LOCK_FAILED"],
  ]) {
    const h = createFakeDeviceHost({
      devices: [],
      practiceConfigured: true,
      practiceBootMs: 20,
      practiceAvd: "vs_pixel_x86_64",
    });
    const fakeDeploy = {
      ...createDeviceDeployManager({ home, scratchRoot, project: projectName, repoRoot: process.cwd() }),
      acquireDeviceStopLock: () => { throw lockErr; },
    };
    const r = createDeviceRoutes({ getHost: () => h, pingMs: 0, env: { VS_DEVICE_FAKE: "1" }, deployManager: fakeDeploy });
    const s = createServer((req, res) => { if (!r.handleHttp(req, res)) { res.writeHead(404); res.end(); } });
    await new Promise((res) => s.listen(0, "127.0.0.1", res));
    const p = s.address().port;
    try {
      assert.equal((await http(p, "POST", `${DEVICE_PREFIX}practice/start`, LOCAL, {})).status, 202);
      await until(async () => (await http(p, "GET", `${DEVICE_PREFIX}practice`, LOCAL)).body.state === "running");
      const stopRes = await http(p, "POST", `${DEVICE_PREFIX}practice/stop`, LOCAL, {});
      assert.equal(stopRes.status, 503, `${label}: expected 503, got ${stopRes.status}`);
      assert.equal(stopRes.body.code, expectedCode, `${label}: expected ${expectedCode}, got ${stopRes.body.code}`);
      assert.notEqual(stopRes.body.otherServer, true, `${label}: must not set otherServer`);
      await r.closeAll();
    } finally {
      s.close();
    }
  }
});
