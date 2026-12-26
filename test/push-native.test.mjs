// Unit tests for native Android push transport (U2 / unit-and-push-transport).
// Strictly in-process: zero ntfy daemon, zero open ports, injected fake fetch only.
import "./setup/hermetic.mjs";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();
mkdirSync(tmpBase, { recursive: true });
const home = mkdtempSync(join(tmpBase, "vs-push-native-home-"));
const root = mkdtempSync(join(tmpBase, "vs-push-native-root-"));
process.env.VIBESQUAD_HOME = home;
delete process.env.VS_NATIVE_PUSH;
delete process.env.VS_NTFY_URL;
delete process.env.VS_NTFY_PUBLISH_TOKEN;
delete process.env.VS_NTFY_TIMEOUT_MS;

const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");

const { nativePushEnabled } = await import("../server/push-flag.mjs");
const {
  NATIVE_PUSH_PING,
  NATIVE_PUSH_PING_BODY,
  createNtfyTransport,
  getOrCreateNativePushDeviceConfig,
  getPushNativePath,
  publishNativePushPing,
  readNativePushState,
  resetPushTransport,
  resolveNtfyConfig,
  revokeAllNativePushDevices,
  revokeNativePushDevice,
  rotateNativePushDevice,
  saveNtfyConfig,
  setPushTransport,
} = await import("../server/push-native.mjs");
const { watchRunnerTransitions, startPushWatcher, stopPushWatcher } = await import("../server/push.mjs");
const { ensureLocalToken } = await import("../server/local-token.mjs");
const { revokeAllDevices, revokeDevice } = await import("../server/auth.mjs");
const { createVibesquadMiddleware, isGatedRead } = await import("../server/vibesquad-api.mjs");

after(() => {
  resetPushTransport();
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  resetPushTransport();
  await stopPushWatcher();
  delete process.env.VS_NATIVE_PUSH;
  delete process.env.VS_NTFY_URL;
  delete process.env.VS_NTFY_PUBLISH_TOKEN;
  delete process.env.VS_NTFY_TIMEOUT_MS;
  rmSync(getPushNativePath(), { force: true });
  rmSync(join(home, "devices.json"), { force: true });
  rmSync(join(home, "settings.json"), { force: true });
});

function writeDevices(list) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "devices.json"), JSON.stringify({ devices: list }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

function makeDeviceRecord(id, role = "owner") {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    record: {
      id,
      name: `Test ${id}`,
      tokenHash: sha256Hex(token),
      role,
      allowedTeams: null,
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    },
  };
}

/** Calls createVibesquadMiddleware directly in memory (no TCP listener / no open port). */
function invokeMiddleware(mw, { method = "GET", url, headers = {}, remoteAddress = "100.64.10.2" } = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { host: "100.64.10.1:8443", ...headers };
    req.socket = {
      localAddress: remoteAddress,
      remoteAddress,
      encrypted: true,
      once() {},
      removeListener() {},
      destroy() {},
    };
    req.destroy = () => {};

    const respHeaders = new Map();
    const chunks = [];
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.setHeader = (k, v) => respHeaders.set(String(k).toLowerCase(), v);
    res.getHeader = (k) => respHeaders.get(String(k).toLowerCase());
    res.removeHeader = (k) => respHeaders.delete(String(k).toLowerCase());
    res.writeHead = (code, hdrs) => {
      res.statusCode = code;
      if (hdrs) for (const [k, v] of Object.entries(hdrs)) res.setHeader(k, v);
      res.headersSent = true;
      return res;
    };
    res.write = (chunk) => {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.headersSent = true;
      const body = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = body ? JSON.parse(body) : null;
      } catch {
        json = null;
      }
      resolve({ status: res.statusCode, headers: Object.fromEntries(respHeaders), body, json });
    };

    try {
      const out = mw(req, res, () => resolve({ status: 404, headers: {}, body: "", json: null, nextCalled: true }));
      if (out && typeof out.catch === "function") out.catch(reject);
      queueMicrotask(() => req.emit("end"));
    } catch (err) {
      reject(err);
    }
  });
}

test("push-flag defaults off and enables only for VS_NATIVE_PUSH === '1'", () => {
  assert.equal(nativePushEnabled({}), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "" }), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "0" }), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "true" }), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "yes" }), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "1" }), true);
});

test("flag off: no disk writes, zero publishes, and route returns 404 NATIVE_PUSH_OFF", async () => {
  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return { ok: true, status: 200 };
  };

  const cfg = getOrCreateNativePushDeviceConfig("dev-off", { env: {} });
  assert.deepEqual(cfg, { enabled: false, configured: false, error: "NATIVE_PUSH_OFF" });
  assert.equal(existsSync(getPushNativePath()), false, "flag off must not create push-native.json");

  const pub = await publishNativePushPing({
    env: { VS_NTFY_URL: "https://ntfy.mesh.internal", VS_NTFY_PUBLISH_TOKEN: "tk_secret" },
    fetchImpl: fakeFetch,
  });
  assert.equal(pub.skipped, true);
  assert.equal(pub.reason, "NATIVE_PUSH_OFF");
  assert.equal(fetchCalls, 0);

  const dev = makeDeviceRecord("dev-flag-off");
  writeDevices([dev.record]);
  const mw = createVibesquadMiddleware(root, { verifyAgent: async () => null });
  const res = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    headers: { "x-vs-device-token": dev.token },
  });
  assert.equal(res.status, 404);
  assert.deepEqual(res.json, { error: "NATIVE_PUSH_OFF" });
  assert.equal(existsSync(getPushNativePath()), false);
});

test("CSPRNG topic + readToken: 128-bit random, distinct per device, stored mode 0600 outside git", () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443", VS_NTFY_PUBLISH_TOKEN: "tk_server_only" };
  const a = getOrCreateNativePushDeviceConfig("phone-alpha-id", { env });
  const a2 = getOrCreateNativePushDeviceConfig("phone-alpha-id", { env });
  const b = getOrCreateNativePushDeviceConfig("phone-beta-id", { env });

  assert.equal(a.enabled, true);
  assert.equal(a.configured, true);
  assert.deepEqual(a2, a, "repeat call returns same topicUrl + readToken without re-minting");

  const topicA = a.topicUrl.split("/").pop();
  const topicB = b.topicUrl.split("/").pop();
  assert.match(topicA, /^[0-9a-f]{32}$/, "128-bit hex topic");
  assert.match(topicB, /^[0-9a-f]{32}$/, "128-bit hex topic");
  assert.notEqual(topicA, topicB);
  assert.equal(topicA.includes("phone-alpha"), false);
  assert.equal(topicB.includes("phone-beta"), false);
  assert.notEqual(a.readToken, b.readToken);
  assert.notEqual(a.readToken, topicA);
  assert.ok(a.readToken.length >= 32, "strong read token");
  assert.equal("publishToken" in a, false, "server publish token must never be returned");

  const file = getPushNativePath();
  assert.equal(existsSync(file), true);
  assert.equal(statSync(file).mode & 0o777, 0o600, "push-native.json must be mode 0600");
  assert.equal(file.startsWith(home), true, "stored under VIBESQUAD_HOME outside git");
});

test("config/env precedence: unset = no publish; file config works; env overrides file", async () => {
  let calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };

  // Unset URL + token: zero publishes.
  assert.equal(resolveNtfyConfig({ env: {}, state: { ntfy: {}, devices: {} } }).configured, false);
  const resUnset = await publishNativePushPing({ env: { VS_NATIVE_PUSH: "1" }, fetchImpl: fakeFetch });
  assert.equal(resUnset.skipped, true);
  assert.equal(resUnset.reason, "unconfigured");
  assert.equal(calls.length, 0);

  // Store file config (mode 0600), mint one device.
  saveNtfyConfig({ baseUrl: "https://100.64.1.1:8443/", publishToken: "tk_file_pub" });
  assert.equal(statSync(getPushNativePath()).mode & 0o777, 0o600);
  const cfg = getOrCreateNativePushDeviceConfig("dev-1", { env: { VS_NATIVE_PUSH: "1" } });
  assert.equal(cfg.topicUrl.startsWith("https://100.64.1.1:8443/"), true, "trailing slash stripped");

  // File config used when env unset.
  const pubFile = await publishNativePushPing({ env: { VS_NATIVE_PUSH: "1" }, fetchImpl: fakeFetch });
  assert.equal(pubFile.sent, 1);
  assert.equal(calls[0].url, cfg.topicUrl);
  assert.equal(calls[0].init.headers.Authorization, "Bearer tk_file_pub");

  // Env overrides file config.
  calls = [];
  const pubEnv = await publishNativePushPing({
    env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.2.2:9443", VS_NTFY_PUBLISH_TOKEN: "tk_env_pub" },
    fetchImpl: fakeFetch,
  });
  assert.equal(pubEnv.sent, 1);
  assert.equal(calls[0].url.startsWith("https://100.64.2.2:9443/"), true);
  assert.equal(calls[0].init.headers.Authorization, "Bearer tk_env_pub");
});

test("publish sends strictly content-free ping to each paired device with redirect:manual", async () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443", VS_NTFY_PUBLISH_TOKEN: "tk_pub_xyz" };
  const devA = getOrCreateNativePushDeviceConfig("dev-a", { env });
  const devB = getOrCreateNativePushDeviceConfig("dev-b", { env });

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };

  const out = await publishNativePushPing({ env, fetchImpl: fakeFetch });
  assert.deepEqual(out, { ok: true, sent: 2, failed: 0, total: 2, transport: "ntfy" });
  assert.equal(calls.length, 2);

  const seenUrls = new Set(calls.map((c) => c.url));
  assert.deepEqual(seenUrls, new Set([devA.topicUrl, devB.topicUrl]));
  for (const c of calls) {
    assert.equal(c.init.method, "POST");
    assert.equal(c.init.redirect, "manual");
    assert.equal(c.init.body, NATIVE_PUSH_PING_BODY);
    assert.deepEqual(JSON.parse(c.init.body), { v: 1, type: "ping" });
    assert.equal(c.init.headers.Authorization, "Bearer tk_pub_xyz");
    assert.equal(c.init.headers["X-Title"], undefined);
    assert.equal(c.init.headers["X-Message"], undefined);
  }

  // Transport ignores any extra payload fields a caller passes directly.
  const extraCalls = [];
  const tx = createNtfyTransport({
    baseUrl: env.VS_NTFY_URL,
    publishToken: env.VS_NTFY_PUBLISH_TOKEN,
    fetchImpl: async (url, init) => {
      extraCalls.push({ url, init });
      return { ok: true, status: 200 };
    },
  });
  await tx.publish({ topic: devA.topicUrl.split("/").pop() }, { cardId: "secret-card", text: "private diff" });
  assert.equal(extraCalls[0].init.body, '{"v":1,"type":"ping"}');
});

test("pluggable PushTransport interface works without changing callers", async () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443" };
  getOrCreateNativePushDeviceConfig("dev-fcm", { env });
  const received = [];
  setPushTransport({
    name: "fake-fcm",
    configured: () => true,
    publish: async (target, payload) => {
      received.push({ target, payload });
      return { ok: true, status: 200 };
    },
  });

  const out = await publishNativePushPing({ env });
  assert.deepEqual(out, { ok: true, sent: 1, failed: 0, total: 1, transport: "fake-fcm" });
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].payload, NATIVE_PUSH_PING);
  assert.match(received[0].target.topic, /^[0-9a-f]{32}$/);
});

test("timeout and non-2xx: single attempt (no retry storm) and zero secret leaks in logs", async () => {
  const env = {
    VS_NATIVE_PUSH: "1",
    VS_NTFY_URL: "https://100.64.9.9:8443",
    VS_NTFY_PUBLISH_TOKEN: "tk_super_secret_pub_token",
    VS_NTFY_TIMEOUT_MS: "500",
  };
  const cfg = getOrCreateNativePushDeviceConfig("dev-err", { env });
  const topic = cfg.topicUrl.split("/").pop();

  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.join(" "));
  try {
    // 1. HTTP 500 -> exactly 1 attempt, no retry storm.
    let attempts = 0;
    const out500 = await publishNativePushPing({
      env,
      fetchImpl: async () => {
        attempts += 1;
        return { ok: false, status: 500 };
      },
    });
    assert.equal(attempts, 1, "must not retry on 500");
    assert.deepEqual(out500, { ok: true, sent: 0, failed: 1, total: 1, transport: "ntfy" });

    // 2. Timeout -> aborts promptly, exactly 1 attempt.
    attempts = 0;
    const outTimeout = await publishNativePushPing({
      env,
      timeoutMs: 500,
      fetchImpl: (_url, init) => {
        attempts += 1;
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        });
      },
    });
    assert.equal(attempts, 1, "must not retry on timeout");
    assert.deepEqual(outTimeout, { ok: true, sent: 0, failed: 1, total: 1, transport: "ntfy" });

    // 3. Network error mentioning secret url/token -> still redacted from logs.
    attempts = 0;
    const outNet = await publishNativePushPing({
      env,
      fetchImpl: async () => {
        attempts += 1;
        throw new Error(`connect failed to ${cfg.topicUrl} with ${env.VS_NTFY_PUBLISH_TOKEN}`);
      },
    });
    assert.equal(attempts, 1, "must not retry on network error");
    assert.deepEqual(outNet, { ok: true, sent: 0, failed: 1, total: 1, transport: "ntfy" });

    const joined = logs.join("\n");
    assert.equal(joined.includes(topic), false, "topic must never appear in logs");
    assert.equal(joined.includes(cfg.readToken), false, "readToken must never appear in logs");
    assert.equal(joined.includes(env.VS_NTFY_PUBLISH_TOKEN), false, "publishToken must never appear in logs");
    assert.equal(joined.includes(cfg.topicUrl), false, "topicUrl must never appear in logs");
    assert.match(joined, /HTTP 500/);
    assert.match(joined, /timeout/);
    assert.match(joined, /network_error/);
  } finally {
    console.warn = origWarn;
  }
});

test("rotate and revoke (direct and via auth.mjs revokeDevice / revokeAllDevices)", () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443", VS_NTFY_PUBLISH_TOKEN: "tk_pub" };
  const d1 = makeDeviceRecord("dev-r1");
  const d2 = makeDeviceRecord("dev-r2");
  const d3 = makeDeviceRecord("dev-r3");
  writeDevices([d1.record, d2.record, d3.record]);

  const c1 = getOrCreateNativePushDeviceConfig("dev-r1", { env });
  getOrCreateNativePushDeviceConfig("dev-r2", { env });
  getOrCreateNativePushDeviceConfig("dev-r3", { env });

  // Rotate changes both topic and readToken.
  assert.deepEqual(rotateNativePushDevice("dev-r1"), { rotated: true });
  const c1Rotated = getOrCreateNativePushDeviceConfig("dev-r1", { env });
  assert.notEqual(c1Rotated.topicUrl, c1.topicUrl);
  assert.notEqual(c1Rotated.readToken, c1.readToken);

  // Direct revoke removes dev-r1 only.
  assert.equal(revokeNativePushDevice("dev-r1"), true);
  assert.equal(revokeNativePushDevice("dev-r1"), false);
  assert.equal(readNativePushState().devices["dev-r1"], undefined);
  assert.ok(readNativePushState().devices["dev-r2"]);

  // auth.mjs revokeDevice removes dev-r2's native push config.
  revokeDevice("dev-r2");
  assert.equal(readNativePushState().devices["dev-r2"], undefined);
  assert.ok(readNativePushState().devices["dev-r3"]);

  // auth.mjs revokeAllDevices clears remaining entries.
  revokeAllDevices();
  assert.deepEqual(readNativePushState().devices, {});
  assert.equal(revokeAllNativePushDevices(), 0);
});

test("HTTP route GET /__vibesquad/push/native/config enforces owner/paired auth and no-store", async () => {
  assert.equal(isGatedRead("/__vibesquad/push/native/config"), true);
  process.env.VS_NATIVE_PUSH = "1";

  const ownerDev = makeDeviceRecord("dev-owner-http", "owner");
  const testerDev = makeDeviceRecord("dev-tester-http", "bug-tester");
  testerDev.record.allowedTeams = ["sq"];
  writeDevices([ownerDev.record, testerDev.record]);
  const localTok = ensureLocalToken();

  const mw = createVibesquadMiddleware(root, { verifyAgent: async () => null });

  // Unpaired remote caller -> 401
  const rUnpaired = await invokeMiddleware(mw, { url: "/__vibesquad/push/native/config" });
  assert.equal(rUnpaired.status, 401);

  // Read-only loopback caller (no token) -> 403
  const rReadOnly = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    remoteAddress: "127.0.0.1",
    headers: { host: "127.0.0.1:4173" },
  });
  assert.equal(rReadOnly.status, 403);

  // Loopback owner with local token (not a paired device) -> 403
  const rLoopOwner = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    remoteAddress: "127.0.0.1",
    headers: { host: "127.0.0.1:4173", "x-vs-local-token": localTok },
  });
  assert.equal(rLoopOwner.status, 403);

  // Bug-tester paired device -> 403
  const rTester = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    headers: { "x-vs-device-token": testerDev.token },
  });
  assert.equal(rTester.status, 403);

  // Paired owner device while VS_NTFY_URL unset -> 503 NATIVE_PUSH_UNCONFIGURED
  const rUnconf = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    headers: { "x-vs-device-token": ownerDev.token },
  });
  assert.equal(rUnconf.status, 503);
  assert.deepEqual(rUnconf.json, { error: "NATIVE_PUSH_UNCONFIGURED" });

  // Paired owner device with ntfy URL configured -> 200 { enabled: true, topicUrl, readToken }
  process.env.VS_NTFY_URL = "https://100.64.55.5:8443";
  process.env.VS_NTFY_PUBLISH_TOKEN = "tk_never_exposed";
  const rOk = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    headers: { "x-vs-device-token": ownerDev.token },
  });
  assert.equal(rOk.status, 200);
  assert.match(rOk.headers["cache-control"] ?? "", /\bno-store\b/);
  assert.equal(rOk.json.enabled, true);
  assert.match(rOk.json.topicUrl, /^https:\/\/100\.64\.55\.5:8443\/[0-9a-f]{32}$/);
  assert.ok(rOk.json.readToken.length >= 32);
  assert.equal(rOk.body.includes("tk_never_exposed"), false);
  assert.deepEqual(Object.keys(rOk.json).sort(), ["enabled", "readToken", "topicUrl"]);

  // Wrong method -> 405
  const rPost = await invokeMiddleware(mw, {
    method: "POST",
    url: "/__vibesquad/push/native/config",
    headers: { "x-vs-device-token": ownerDev.token },
  });
  assert.equal(rPost.status, 405);
});

test("push.mjs hook fires content-free ping on agent transition when flag is on, skips when off or kind disabled", async () => {
  let listener = null;
  const fakeRunner = {
    subscribeEvents(fn) {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  };
  const pings = [];
  setPushTransport({
    name: "spy",
    configured: () => true,
    publish: async (target, payload) => {
      pings.push({ target, payload });
      return { ok: true, status: 200 };
    },
  });

  // Ensure a paired device entry exists.
  const cfg = getOrCreateNativePushDeviceConfig("dev-watch", {
    env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443" },
  });
  const topic = cfg.topicUrl.split("/").pop();

  startPushWatcher(root, { runner: fakeRunner });
  assert.ok(listener);

  // Flag OFF -> zero pings on transition.
  listener({
    kind: "agent",
    agent: { id: "a1", title: "Worker A", status: "running", labels: { role: "worker" }, pendingPermissions: [] },
  });
  listener({
    kind: "agent",
    agent: {
      id: "a1",
      title: "Worker A",
      status: "running",
      labels: { role: "worker" },
      pendingPermissions: [{ id: "p1", toolName: "bash" }],
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(pings.length, 0, "flag off must publish zero pings");

  // Flag ON -> fires content-free ping on new permission transition.
  process.env.VS_NATIVE_PUSH = "1";
  listener({
    kind: "agent",
    agent: {
      id: "a1",
      title: "Worker A",
      status: "running",
      labels: { role: "worker" },
      pendingPermissions: [
        { id: "p1", toolName: "bash" },
        { id: "p2", toolName: "edit" },
      ],
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(pings.length, 1);
  assert.equal(pings[0].target.topic, topic);
  assert.deepEqual(pings[0].payload, { v: 1, type: "ping" });

  // Event kind disabled in settings.json -> zero additional pings.
  writeFileSync(join(home, "settings.json"), JSON.stringify({ pushEvents: { permission: false } }), "utf8");
  listener({
    kind: "agent",
    agent: {
      id: "a1",
      title: "Worker A",
      status: "running",
      labels: { role: "worker" },
      pendingPermissions: [
        { id: "p1", toolName: "bash" },
        { id: "p2", toolName: "edit" },
        { id: "p3", toolName: "write" },
      ],
    },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(pings.length, 1, "disabled event kind must not publish ping");

  // Sanity: watchRunnerTransitions with custom notify stays isolated.
  const customNotes = [];
  const stop = watchRunnerTransitions(fakeRunner, { notify: (n) => customNotes.push(n) });
  stop();
  await stopPushWatcher();
});
