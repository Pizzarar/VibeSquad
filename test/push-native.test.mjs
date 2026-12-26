// Unit tests for native Android push transport (U2 / unit-and-push-transport, Addendum A).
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
  MAX_ENDPOINT_LENGTH,
  NATIVE_PUSH_PING,
  NATIVE_PUSH_PING_BODY,
  clearNativePushEndpoint,
  createNtfyTransport,
  getNativePushConfig,
  getPushNativePath,
  publishNativePushPing,
  readNativePushState,
  resetPushTransport,
  resolveNtfyConfig,
  revokeAllNativePushDevices,
  revokeNativePushDevice,
  saveNtfyConfig,
  setNativePushEndpoint,
  setPushTransport,
  validateNativePushEndpoint,
} = await import("../server/push-native.mjs");
const { watchRunnerTransitions, startPushWatcher, stopPushWatcher } = await import("../server/push.mjs");
const { ensureLocalToken } = await import("../server/local-token.mjs");
const { authenticate, deviceActive, hasDeviceSockets, revokeAllDevices, revokeDevice, trackSocket } = await import(
  "../server/auth.mjs"
);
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
  rmSync(getPushNativePath(), { recursive: true, force: true });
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

function makeFakeSocket() {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.destroy = () => {
    if (sock.destroyed) return;
    sock.destroyed = true;
    sock.emit("close");
  };
  return sock;
}

/** Calls createVibesquadMiddleware directly in memory (no TCP listener / no open port). */
function invokeMiddleware(mw, { method = "GET", url, headers = {}, body = undefined, remoteAddress = "100.64.10.2" } = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    const rawBody =
      body === undefined ? null : typeof body === "string" || Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
    req.headers = {
      host: "100.64.10.1:8443",
      ...(rawBody ? { "content-type": "application/json", "content-length": String(rawBody.length) } : {}),
      ...headers,
    };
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
      const outBody = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = outBody ? JSON.parse(outBody) : null;
      } catch {
        json = null;
      }
      resolve({ status: res.statusCode, headers: Object.fromEntries(respHeaders), body: outBody, json });
    };

    try {
      const out = mw(req, res, () => resolve({ status: 404, headers: {}, body: "", json: null, nextCalled: true }));
      if (out && typeof out.catch === "function") out.catch(reject);
      queueMicrotask(() => {
        if (rawBody) req.emit("data", rawBody);
        req.emit("end");
      });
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

test("flag off: no disk writes, zero publishes, and config/endpoint routes return 404 NATIVE_PUSH_OFF", async () => {
  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return { ok: true, status: 200 };
  };

  assert.deepEqual(getNativePushConfig({ env: {} }), { enabled: false, configured: false, error: "NATIVE_PUSH_OFF" });
  assert.deepEqual(setNativePushEndpoint("dev-off", "https://100.64.9.9:8443/upabc123", { env: {} }), {
    ok: false,
    status: 404,
    error: "NATIVE_PUSH_OFF",
  });
  assert.deepEqual(clearNativePushEndpoint("dev-off", { env: {} }), {
    ok: false,
    status: 404,
    error: "NATIVE_PUSH_OFF",
  });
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
  for (const req of [
    { method: "GET", url: "/__vibesquad/push/native/config" },
    { method: "POST", url: "/__vibesquad/push/native/endpoint", body: { endpoint: "https://100.64.9.9:8443/upabc" } },
    { method: "DELETE", url: "/__vibesquad/push/native/endpoint" },
  ]) {
    const res = await invokeMiddleware(mw, { ...req, headers: { "x-vs-device-token": dev.token } });
    assert.equal(res.status, 404, `${req.method} ${req.url} must return 404 when flag is off`);
    assert.deepEqual(res.json, { error: "NATIVE_PUSH_OFF" });
  }
  assert.equal(existsSync(getPushNativePath()), false);
});

test("L1: ntfy base URL requires https except strict loopback", () => {
  const httpsBase = "https://100.64.9.9:8443";
  assert.equal(resolveNtfyConfig({ env: { VS_NTFY_URL: httpsBase }, state: { ntfy: {}, devices: {} } }).baseUrl, httpsBase);
  assert.equal(
    resolveNtfyConfig({ env: { VS_NTFY_URL: "http://127.0.0.1:8080/" }, state: { ntfy: {}, devices: {} } }).baseUrl,
    "http://127.0.0.1:8080",
  );
  assert.equal(
    resolveNtfyConfig({ env: { VS_NTFY_URL: "http://127.0.0.2:8080" }, state: { ntfy: {}, devices: {} } }).baseUrl,
    "http://127.0.0.2:8080",
  );
  assert.equal(
    resolveNtfyConfig({ env: { VS_NTFY_URL: "http://localhost:8080" }, state: { ntfy: {}, devices: {} } }).baseUrl,
    "http://localhost:8080",
  );
  assert.equal(
    resolveNtfyConfig({ env: { VS_NTFY_URL: "http://[::1]:8080" }, state: { ntfy: {}, devices: {} } }).baseUrl,
    "http://[::1]:8080",
  );

  // Non-loopback http rejected everywhere.
  for (const bad of [
    "http://100.64.9.9:8080",
    "http://ntfy.example.com",
    "http://127.0.0.1.evil.com:8080",
    "ftp://100.64.9.9:8443",
    "https://user:pass@100.64.9.9:8443",
    "https://100.64.9.9:8443?foo=bar",
    "https://100.64.9.9:8443#frag",
  ]) {
    assert.equal(resolveNtfyConfig({ env: { VS_NTFY_URL: bad }, state: { ntfy: {}, devices: {} } }).baseUrl, "", bad);
    assert.throws(() => saveNtfyConfig({ baseUrl: bad }), /https URL/, bad);
  }
  assert.equal(existsSync(getPushNativePath()), false);
});

test("Addendum A & B: validateNativePushEndpoint enforces strict UP topic, optional ?up=1, and canonical form", () => {
  const baseUrl = "https://100.64.9.9:8443";
  assert.deepEqual(validateNativePushEndpoint("https://100.64.9.9:8443/upAbc_123-xyz", { baseUrl }), {
    ok: true,
    endpoint: "https://100.64.9.9:8443/upAbc_123-xyz",
  });
  assert.deepEqual(validateNativePushEndpoint("https://100.64.9.9:8443/upAbc_123-xyz?up=1", { baseUrl }), {
    ok: true,
    endpoint: "https://100.64.9.9:8443/upAbc_123-xyz?up=1",
  });
  assert.deepEqual(validateNativePushEndpoint(`https://100.64.9.9:8443/up${"a".repeat(126)}?up=1`, { baseUrl }), {
    ok: true,
    endpoint: `https://100.64.9.9:8443/up${"a".repeat(126)}?up=1`,
  });
  assert.deepEqual(validateNativePushEndpoint("https://100.64.9.9/upMin1?up=1", { baseUrl: "https://100.64.9.9:443" }), {
    ok: true,
    endpoint: "https://100.64.9.9/upMin1?up=1",
  });

  const invalid = [
    "",
    null,
    undefined,
    123,
    "http://100.64.9.9:8443/upabc",
    "http://127.0.0.1:8080/upabc", // endpoint itself must always be https:
    "https://100.64.9.10:8443/upabc", // wrong host
    "https://100.64.9.9:9443/upabc", // wrong port
    "https://100.64.9.9:8443", // no path segment
    "https://100.64.9.9:8443/", // root path
    "https://100.64.9.9:8443/upabc/", // trailing slash
    "https://100.64.9.9:8443/a/b", // multiple path segments
    "https://100.64.9.9:8443//upabc", // double slash
    "https://100.64.9.9:8443/../upabc", // dot-segment
    "https://100.64.9.9:8443/up%2fabc", // percent encoding
    "https://100.64.9.9:8443/notup123", // non-up topic
    "https://100.64.9.9:8443/UPabc123", // uppercase UP prefix
    "https://100.64.9.9:8443/up", // too short (must have >= 1 char after up)
    "https://100.64.9.9:8443/up?up=1", // too short with ?up=1
    "https://100.64.9.9:8443/upabc?poll=1", // other query
    "https://100.64.9.9:8443/upabc?up=2", // wrong up value
    "https://100.64.9.9:8443/upabc?up=1&poll=1", // extra query param
    "https://100.64.9.9:8443/upabc?up=1&", // trailing ampersand
    "https://100.64.9.9:8443/upabc?up=1?up=1", // double query
    "https://100.64.9.9:8443/upabc?", // bare ? (non-canonical)
    "https://100.64.9.9:8443/upabc#frag", // fragment
    "https://100.64.9.9:8443/upabc?up=1#frag", // fragment after ?up=1
    "https://100.64.9.9:8443/upabc#", // bare #
    "HTTPS://100.64.9.9:8443/upabc", // non-canonical uppercase scheme
    "https://100.64.9.9:8443/upabc?UP=1", // wrong case query key
    "https://100.64.9.9:8443/up%31", // percent-encoded topic char
    "https://100.64.9.9:8443/upabc?%75p=1", // percent-encoded query
    "https://user:pass@100.64.9.9:8443/upabc", // userinfo
    "https://@100.64.9.9:8443/upabc", // empty userinfo
    "https://100.64.9.9:8443/up abc", // whitespace
    " https://100.64.9.9:8443/upabc", // leading space
    "https://100.64.9.9:8443/upabc?up=1 ", // trailing space
    "https://100.64.9.9:8443/upabc\n", // control char
    "https://100.64.9.9:8443/up\\abc", // backslash
    `https://100.64.9.9:8443/up${"a".repeat(127)}`, // topic > 128 chars
    `https://100.64.9.9:8443/up${"a".repeat(MAX_ENDPOINT_LENGTH)}`, // over length cap
  ];
  for (const url of invalid) {
    const res = validateNativePushEndpoint(url, { baseUrl });
    assert.equal(res.ok, false, `expected reject for ${JSON.stringify(url)}`);
  }

  // Non-canonical explicit default port 443 and uppercase host refused.
  assert.equal(validateNativePushEndpoint("https://100.64.9.9:443/upabc?up=1", { baseUrl: "https://100.64.9.9" }).ok, false);
  assert.equal(validateNativePushEndpoint("https://NTFY.EXAMPLE/upabc?up=1", { baseUrl: "https://ntfy.example" }).ok, false);

  // Loopback http base still rejects http endpoint (strict https requirement on endpoint).
  assert.equal(validateNativePushEndpoint("http://127.0.0.1:8080/upabc", { baseUrl: "http://127.0.0.1:8080" }).ok, false);
});

test("Addendum B: endpoint with ?up=1 is stored and published canonically including ?up=1", async () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443", VS_NTFY_PUBLISH_TOKEN: "tk_pub_up1" };
  const epWithUp = "https://100.64.9.9:8443/upQueryTest01?up=1";
  assert.deepEqual(setNativePushEndpoint("dev-up1", epWithUp, { env }), { ok: true, status: 200 });
  assert.equal(readNativePushState().devices["dev-up1"].endpoint, epWithUp);

  const calls = [];
  const out = await publishNativePushPing({
    env,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    },
  });
  assert.deepEqual(out, { ok: true, sent: 1, failed: 0, total: 1, transport: "ntfy" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, epWithUp);
  assert.equal(calls[0].init.body, '{"v":1,"type":"ping"}');

  // Non-up topic and extra query refused by setNativePushEndpoint.
  assert.equal(setNativePushEndpoint("dev-bad", "https://100.64.9.9:8443/otherTopic", { env }).status, 400);
  assert.equal(setNativePushEndpoint("dev-bad", "https://100.64.9.9:8443/upTopic?foo=1", { env }).status, 400);
  assert.equal(setNativePushEndpoint("dev-bad", "https://100.64.9.9:8443/upTopic?", { env }).status, 400);
});

test("Addendum A: config returns {enabled, ntfyBase} with no topic/readToken and stores endpoint mode 0600", () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443/", VS_NTFY_PUBLISH_TOKEN: "tk_server_only" };
  const cfg = getNativePushConfig({ env });
  assert.deepEqual(cfg, { enabled: true, configured: true, ntfyBase: "https://100.64.9.9:8443" });
  assert.equal(existsSync(getPushNativePath()), false, "config read must not mint or write state");
  assert.equal("topicUrl" in cfg, false);
  assert.equal("readToken" in cfg, false);
  assert.equal("publishToken" in cfg, false);

  const res = setNativePushEndpoint("phone-alpha-id", "https://100.64.9.9:8443/upAlpha01", { env });
  assert.deepEqual(res, { ok: true, status: 200 });
  const file = getPushNativePath();
  assert.equal(existsSync(file), true);
  assert.equal(statSync(file).mode & 0o777, 0o600, "push-native.json must be mode 0600");
  assert.equal(file.startsWith(home), true, "stored under VIBESQUAD_HOME outside git");

  const stored = readNativePushState().devices["phone-alpha-id"];
  assert.equal(stored.endpoint, "https://100.64.9.9:8443/upAlpha01");
  assert.equal("topic" in stored, false);
  assert.equal("readToken" in stored, false);
});

test("legacy topic/readToken entries without endpoint are dropped cleanly", () => {
  writeFileSync(
    getPushNativePath(),
    JSON.stringify({
      version: 1,
      ntfy: { baseUrl: "https://100.64.9.9:8443", publishToken: "tk_pub" },
      devices: {
        "old-dev": { topic: "0123456789abcdef0123456789abcdef", readToken: "old-read-tok" },
      },
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  assert.deepEqual(readNativePushState().devices, {});
  assert.deepEqual(setNativePushEndpoint("new-dev", "https://100.64.9.9:8443/upNew01", { env: { VS_NATIVE_PUSH: "1" } }), {
    ok: true,
    status: 200,
  });
  const disk = JSON.parse(readFileSync(getPushNativePath(), "utf8"));
  assert.equal(disk.devices["old-dev"], undefined);
  assert.equal(disk.devices["new-dev"].endpoint, "https://100.64.9.9:8443/upNew01");
});

test("config/env precedence: unset = no publish; file config works; env override refuses cross-origin token leak", async () => {
  let calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };

  assert.equal(resolveNtfyConfig({ env: {}, state: { ntfy: {}, devices: {} } }).configured, false);
  const resUnset = await publishNativePushPing({ env: { VS_NATIVE_PUSH: "1" }, fetchImpl: fakeFetch });
  assert.equal(resUnset.skipped, true);
  assert.equal(resUnset.reason, "unconfigured");
  assert.equal(calls.length, 0);

  saveNtfyConfig({ baseUrl: "https://100.64.1.1:8443/", publishToken: "tk_file_pub" });
  assert.equal(statSync(getPushNativePath()).mode & 0o777, 0o600);
  const endpoint1 = "https://100.64.1.1:8443/upDevOne";
  setNativePushEndpoint("dev-1", endpoint1, { env: { VS_NATIVE_PUSH: "1" } });

  const pubFile = await publishNativePushPing({ env: { VS_NATIVE_PUSH: "1" }, fetchImpl: fakeFetch });
  assert.equal(pubFile.sent, 1);
  assert.equal(calls[0].url, endpoint1);
  assert.equal(calls[0].init.headers.Authorization, "Bearer tk_file_pub");

  // Env overrides baseUrl to another origin: must NOT send env publishToken to old-origin endpoint.
  calls = [];
  const pubCrossOrigin = await publishNativePushPing({
    env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.2.2:9443", VS_NTFY_PUBLISH_TOKEN: "tk_env_pub" },
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(pubCrossOrigin, { ok: true, sent: 0, failed: 1, total: 1, transport: "ntfy" });
  assert.equal(calls.length, 0, "must never leak env publishToken to a mismatched origin");

  // Env override with matching origin uses env publishToken.
  const endpoint2 = "https://100.64.2.2:9443/upDevTwo";
  setNativePushEndpoint("dev-2", endpoint2, { env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.2.2:9443" } });
  const pubEnv = await publishNativePushPing({
    env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.2.2:9443", VS_NTFY_PUBLISH_TOKEN: "tk_env_pub" },
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(pubEnv, { ok: true, sent: 1, failed: 1, total: 2, transport: "ntfy" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, endpoint2);
  assert.equal(calls[0].init.headers.Authorization, "Bearer tk_env_pub");
});

test("publish sends strictly content-free ping to each stored endpoint with redirect:manual", async () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443", VS_NTFY_PUBLISH_TOKEN: "tk_pub_xyz" };
  const epA = "https://100.64.9.9:8443/upDevA";
  const epB = "https://100.64.9.9:8443/upDevB";
  setNativePushEndpoint("dev-a", epA, { env });
  setNativePushEndpoint("dev-b", epB, { env });

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };

  const out = await publishNativePushPing({ env, fetchImpl: fakeFetch });
  assert.deepEqual(out, { ok: true, sent: 2, failed: 0, total: 2, transport: "ntfy" });
  assert.equal(calls.length, 2);

  assert.deepEqual(new Set(calls.map((c) => c.url)), new Set([epA, epB]));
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
  await tx.publish({ endpoint: epA }, { cardId: "secret-card", text: "private diff" });
  assert.equal(extraCalls[0].init.body, '{"v":1,"type":"ping"}');
});

test("pluggable PushTransport interface works without changing callers", async () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443" };
  const ep = "https://100.64.9.9:8443/upFcmTest";
  setNativePushEndpoint("dev-fcm", ep, { env });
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
  assert.equal(received[0].target.endpoint, ep);
});

test("timeout and non-2xx: single attempt (no retry storm) and zero secret/endpoint leaks in logs", async () => {
  const env = {
    VS_NATIVE_PUSH: "1",
    VS_NTFY_URL: "https://100.64.9.9:8443",
    VS_NTFY_PUBLISH_TOKEN: "tk_super_secret_pub_token",
    VS_NTFY_TIMEOUT_MS: "500",
  };
  const endpoint = "https://100.64.9.9:8443/upSecretTopic999";
  setNativePushEndpoint("dev-err", endpoint, { env });

  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.join(" "));
  try {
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

    attempts = 0;
    const outNet = await publishNativePushPing({
      env,
      fetchImpl: async () => {
        attempts += 1;
        throw new Error(`connect failed to ${endpoint} with ${env.VS_NTFY_PUBLISH_TOKEN}`);
      },
    });
    assert.equal(attempts, 1, "must not retry on network error");
    assert.deepEqual(outNet, { ok: true, sent: 0, failed: 1, total: 1, transport: "ntfy" });

    const joined = logs.join("\n");
    assert.equal(joined.includes("upSecretTopic999"), false, "topic segment must never appear in logs");
    assert.equal(joined.includes(endpoint), false, "endpoint URL must never appear in logs");
    assert.equal(joined.includes(env.VS_NTFY_PUBLISH_TOKEN), false, "publishToken must never appear in logs");
    assert.match(joined, /HTTP 500/);
    assert.match(joined, /timeout/);
    assert.match(joined, /network_error/);
  } finally {
    console.warn = origWarn;
  }
});

test("revoke direct and via auth.mjs revokeDevice / revokeAllDevices", () => {
  const env = { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443", VS_NTFY_PUBLISH_TOKEN: "tk_pub" };
  const d1 = makeDeviceRecord("dev-r1");
  const d2 = makeDeviceRecord("dev-r2");
  const d3 = makeDeviceRecord("dev-r3");
  writeDevices([d1.record, d2.record, d3.record]);

  setNativePushEndpoint("dev-r1", "https://100.64.9.9:8443/upR1", { env });
  setNativePushEndpoint("dev-r2", "https://100.64.9.9:8443/upR2", { env });
  setNativePushEndpoint("dev-r3", "https://100.64.9.9:8443/upR3", { env });

  assert.equal(revokeNativePushDevice("dev-r1"), true);
  assert.equal(revokeNativePushDevice("dev-r1"), false);
  assert.equal(readNativePushState().devices["dev-r1"], undefined);
  assert.ok(readNativePushState().devices["dev-r2"]);

  revokeDevice("dev-r2");
  assert.equal(readNativePushState().devices["dev-r2"], undefined);
  assert.ok(readNativePushState().devices["dev-r3"]);

  revokeAllDevices();
  assert.deepEqual(readNativePushState().devices, {});
  assert.equal(revokeAllNativePushDevices(), 0);
});

test("L3: unreadable/corrupt push-native.json is never silently overwritten", async () => {
  const file = getPushNativePath();
  const corrupt = "{not-valid-json-tk_keep_me";
  writeFileSync(file, corrupt, { encoding: "utf8", mode: 0o600 });

  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.join(" "));
  try {
    assert.throws(() => saveNtfyConfig({ baseUrl: "https://100.64.9.9:8443", publishToken: "tk_new" }), /refusing to overwrite/);
    assert.throws(
      () => setNativePushEndpoint("dev-1", "https://100.64.9.9:8443/up1", { env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443" } }),
      /refusing to overwrite/,
    );
    assert.throws(() => clearNativePushEndpoint("dev-1", { env: { VS_NATIVE_PUSH: "1" } }), /refusing to overwrite/);
    assert.throws(() => revokeNativePushDevice("dev-1"), /refusing to overwrite/);
    assert.throws(() => revokeAllNativePushDevices(), /refusing to overwrite/);

    const pub = await publishNativePushPing({
      env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443", VS_NTFY_PUBLISH_TOKEN: "tk_pub" },
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.equal(pub.skipped, true);
    assert.equal(pub.reason, "state_unreadable");

    assert.equal(readFileSync(file, "utf8"), corrupt, "corrupt file must be preserved byte-for-byte");
    assert.equal(logs.join("\n").includes("tk_keep_me"), false, "warning must not leak file contents");
    assert.equal(logs.join("\n").includes("tk_new"), false, "warning must not leak new token");
  } finally {
    console.warn = origWarn;
  }

  // Non-object JSON (array) is also rejected without overwrite.
  writeFileSync(file, "[]", { encoding: "utf8", mode: 0o600 });
  assert.throws(() => saveNtfyConfig({ baseUrl: "https://100.64.9.9:8443" }), /refusing to overwrite/);
  assert.equal(readFileSync(file, "utf8"), "[]");
});

test("M1: auth.mjs revoke hooks catch push-native write/state errors without breaking revoke or locking out owner", () => {
  const d1 = makeDeviceRecord("dev-m1-a");
  const d2 = makeDeviceRecord("dev-m1-b");
  const d3 = makeDeviceRecord("dev-m1-c");
  writeDevices([d1.record, d2.record, d3.record]);

  // Seed devices cache in auth.mjs.
  assert.equal(deviceActive(d1.record.id), true);
  assert.equal(deviceActive(d2.record.id), true);
  assert.equal(deviceActive(d3.record.id), true);

  // Make push-native.json corrupt so revokeNativePushDevice / revokeAllNativePushDevices throw.
  const corrupt = "{corrupt-tk_m1_secret";
  writeFileSync(getPushNativePath(), corrupt, { encoding: "utf8", mode: 0o600 });

  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.join(" "));
  try {
    // 1. Out-of-process revoke (adoptDevices path): drop d1 from devices.json externally.
    const s1 = makeFakeSocket();
    trackSocket(d1.record.id, s1);
    writeDevices([d2.record, d3.record]);
    // Must NOT throw; must adopt fresh list so d2 stays active and d1's socket is dropped.
    assert.equal(deviceActive(d1.record.id), false);
    assert.equal(deviceActive(d2.record.id), true);
    assert.equal(hasDeviceSockets(d1.record.id), false);
    const fakeReq = { headers: { "x-vs-device-token": d2.token } };
    assert.equal(authenticate(fakeReq)?.id, d2.record.id, "owner device must not be locked out");

    // 2. Direct revokeDevice (afterRevoke path): drop d2.
    const s2 = makeFakeSocket();
    trackSocket(d2.record.id, s2);
    const removed = revokeDevice(d2.record.id);
    assert.deepEqual(removed, [d2.record.id]);
    assert.equal(deviceActive(d2.record.id), false);
    assert.equal(hasDeviceSockets(d2.record.id), false);
    assert.equal(deviceActive(d3.record.id), true);

    // 3. revokeAllDevices path: drop d3.
    const s3 = makeFakeSocket();
    trackSocket(d3.record.id, s3);
    const count = revokeAllDevices();
    assert.equal(count, 1);
    assert.equal(deviceActive(d3.record.id), false);
    assert.equal(hasDeviceSockets(d3.record.id), false);

    assert.equal(readFileSync(getPushNativePath(), "utf8"), corrupt, "L3: corrupt file still intact");
    const joined = logs.join("\n");
    assert.match(joined, /native push revoke hook failed/);
    assert.match(joined, /native push revoke-all hook failed/);
    assert.equal(joined.includes("tk_m1_secret"), false);
    assert.equal(joined.includes(d1.token), false);
    assert.equal(joined.includes(d2.token), false);
    assert.equal(joined.includes(d3.token), false);
  } finally {
    console.warn = origWarn;
  }
});

test("HTTP routes GET config and POST/DELETE endpoint enforce owner/paired auth, gating, validation, and no-store", async () => {
  assert.equal(isGatedRead("/__vibesquad/push/native/config"), true);
  assert.equal(isGatedRead("/__vibesquad/push/native/endpoint"), true);
  process.env.VS_NATIVE_PUSH = "1";

  const ownerDev = makeDeviceRecord("dev-owner-http", "owner");
  const testerDev = makeDeviceRecord("dev-tester-http", "bug-tester");
  testerDev.record.allowedTeams = ["sq"];
  writeDevices([ownerDev.record, testerDev.record]);
  const localTok = ensureLocalToken();

  const mw = createVibesquadMiddleware(root, { verifyAgent: async () => null });

  // Unpaired remote caller -> 401
  assert.equal((await invokeMiddleware(mw, { url: "/__vibesquad/push/native/config" })).status, 401);
  assert.equal(
    (await invokeMiddleware(mw, { method: "POST", url: "/__vibesquad/push/native/endpoint", body: { endpoint: "https://100.64.55.5:8443/up1" } })).status,
    401,
  );
  assert.equal((await invokeMiddleware(mw, { method: "DELETE", url: "/__vibesquad/push/native/endpoint" })).status, 401);

  // Read-only loopback caller -> 403
  assert.equal(
    (await invokeMiddleware(mw, { url: "/__vibesquad/push/native/config", remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:4173" } })).status,
    403,
  );
  assert.equal(
    (
      await invokeMiddleware(mw, {
        method: "GET",
        url: "/__vibesquad/push/native/endpoint",
        remoteAddress: "127.0.0.1",
        headers: { host: "127.0.0.1:4173" },
      })
    ).status,
    403,
  );

  // Loopback owner with local token (not a paired device) -> 403
  assert.equal(
    (
      await invokeMiddleware(mw, {
        url: "/__vibesquad/push/native/config",
        remoteAddress: "127.0.0.1",
        headers: { host: "127.0.0.1:4173", "x-vs-local-token": localTok },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await invokeMiddleware(mw, {
        method: "POST",
        url: "/__vibesquad/push/native/endpoint",
        remoteAddress: "127.0.0.1",
        headers: { host: "127.0.0.1:4173", "x-vs-local-token": localTok },
        body: { endpoint: "https://100.64.55.5:8443/up1" },
      })
    ).status,
    403,
  );

  // Bug-tester paired device -> 403
  assert.equal(
    (await invokeMiddleware(mw, { url: "/__vibesquad/push/native/config", headers: { "x-vs-device-token": testerDev.token } })).status,
    403,
  );
  assert.equal(
    (
      await invokeMiddleware(mw, {
        method: "POST",
        url: "/__vibesquad/push/native/endpoint",
        headers: { "x-vs-device-token": testerDev.token },
        body: { endpoint: "https://100.64.55.5:8443/up1" },
      })
    ).status,
    403,
  );

  // Unconfigured ntfyBase -> 503
  const rUnconf = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    headers: { "x-vs-device-token": ownerDev.token },
  });
  assert.equal(rUnconf.status, 503);
  assert.deepEqual(rUnconf.json, { error: "NATIVE_PUSH_UNCONFIGURED" });

  // Configured ntfyBase -> 200 { enabled: true, ntfyBase } (no topic/readToken/publishToken)
  process.env.VS_NTFY_URL = "https://100.64.55.5:8443";
  process.env.VS_NTFY_PUBLISH_TOKEN = "tk_never_exposed";
  const rOk = await invokeMiddleware(mw, {
    url: "/__vibesquad/push/native/config",
    headers: { "x-vs-device-token": ownerDev.token },
  });
  assert.equal(rOk.status, 200);
  assert.match(rOk.headers["cache-control"] ?? "", /\bno-store\b/);
  assert.deepEqual(rOk.json, { enabled: true, ntfyBase: "https://100.64.55.5:8443" });
  assert.equal(rOk.body.includes("tk_never_exposed"), false);

  // Wrong methods -> 405
  assert.equal(
    (await invokeMiddleware(mw, { method: "POST", url: "/__vibesquad/push/native/config", headers: { "x-vs-device-token": ownerDev.token } }))
      .status,
    405,
  );
  assert.equal(
    (await invokeMiddleware(mw, { method: "GET", url: "/__vibesquad/push/native/endpoint", headers: { "x-vs-device-token": ownerDev.token } }))
      .status,
    405,
  );

  // Bad POST bodies -> 400
  assert.equal(
    (
      await invokeMiddleware(mw, {
        method: "POST",
        url: "/__vibesquad/push/native/endpoint",
        headers: { "x-vs-device-token": ownerDev.token, "content-type": "application/json" },
        body: "{bad-json",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await invokeMiddleware(mw, {
        method: "POST",
        url: "/__vibesquad/push/native/endpoint",
        headers: { "x-vs-device-token": ownerDev.token },
        body: { endpoint: "https://evil.example/up1" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await invokeMiddleware(mw, {
        method: "POST",
        url: "/__vibesquad/push/native/endpoint",
        headers: { "x-vs-device-token": ownerDev.token },
        body: {},
      })
    ).status,
    400,
  );

  // Valid POST stores endpoint for calling device without echoing it.
  const ep = "https://100.64.55.5:8443/upOwnerHttp01";
  const rStore = await invokeMiddleware(mw, {
    method: "POST",
    url: "/__vibesquad/push/native/endpoint",
    headers: { "x-vs-device-token": ownerDev.token },
    body: { endpoint: ep },
  });
  assert.equal(rStore.status, 200);
  assert.match(rStore.headers["cache-control"] ?? "", /\bno-store\b/);
  assert.deepEqual(rStore.json, { ok: true });
  assert.equal(rStore.body.includes("upOwnerHttp01"), false);
  assert.equal(readNativePushState().devices[ownerDev.record.id].endpoint, ep);

  // POST { endpoint: null } clears it.
  const rClearNull = await invokeMiddleware(mw, {
    method: "POST",
    url: "/__vibesquad/push/native/endpoint",
    headers: { "x-vs-device-token": ownerDev.token },
    body: { endpoint: null },
  });
  assert.equal(rClearNull.status, 200);
  assert.deepEqual(rClearNull.json, { ok: true, cleared: true });
  assert.equal(readNativePushState().devices[ownerDev.record.id], undefined);

  // Store again, then DELETE clears it; second DELETE is idempotent.
  await invokeMiddleware(mw, {
    method: "POST",
    url: "/__vibesquad/push/native/endpoint",
    headers: { "x-vs-device-token": ownerDev.token },
    body: { endpoint: ep },
  });
  const rDel1 = await invokeMiddleware(mw, {
    method: "DELETE",
    url: "/__vibesquad/push/native/endpoint",
    headers: { "x-vs-device-token": ownerDev.token },
  });
  assert.equal(rDel1.status, 200);
  assert.deepEqual(rDel1.json, { ok: true, cleared: true });

  const rDel2 = await invokeMiddleware(mw, {
    method: "DELETE",
    url: "/__vibesquad/push/native/endpoint",
    headers: { "x-vs-device-token": ownerDev.token },
  });
  assert.equal(rDel2.status, 200);
  assert.deepEqual(rDel2.json, { ok: true, cleared: false });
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

  const endpoint = "https://100.64.9.9:8443/upWatchDev";
  setNativePushEndpoint("dev-watch", endpoint, {
    env: { VS_NATIVE_PUSH: "1", VS_NTFY_URL: "https://100.64.9.9:8443" },
  });

  startPushWatcher(root, { runner: fakeRunner });
  assert.ok(listener);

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
  assert.equal(pings[0].target.endpoint, endpoint);
  assert.deepEqual(pings[0].payload, { v: 1, type: "ping" });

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

  const customNotes = [];
  const stop = watchRunnerTransitions(fakeRunner, { notify: (n) => customNotes.push(n) });
  stop();
  await stopPushWatcher();
});
