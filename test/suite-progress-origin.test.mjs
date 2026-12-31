// idea-4533 / review rn-38ea618a29eb M3:
// Defensive origin guard for GET /__vibesquad/runner/suite-progress on paired-cookie owner reads.
// Standard cookie auth exempts GET; this endpoint opts into cookieReadOriginRefusal() before any
// suite-progress source, roster, or teams registry access while preserving same-origin owner,
// authenticated relay, header-token, local owner, and expected no-Origin owner clients.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";

const rootDir = resolve(import.meta.dirname, "..");
const tmpBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();
mkdirSync(tmpBase, { recursive: true });
const home = mkdtempSync(join(tmpBase, "vs-suite-progress-origin-"));
process.env.VIBESQUAD_HOME = home;
process.env.PASEO_HOME = join(home, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
process.env.VIBESQUAD_MESHNET_IP = "100.64.0.7";
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad" }] }));

const auth = await import("../server/auth.mjs");
const { handleRunnerApi } = await import("../server/runner-api.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");

after(() => rmSync(home, { recursive: true, force: true }));

const MESH_HOST = "100.64.0.7:4180";
const MESH_ORIGIN = `https://${MESH_HOST}`;
const SUITE_PROGRESS_URL = "/__vibesquad/runner/suite-progress";

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) {
      this.headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return this.headers[String(k).toLowerCase()];
    },
    end(b) {
      this.body += b ?? "";
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

let ipCounter = 10;
const nextIp = () => `100.64.0.${++ipCounter}`;

async function pairOwnerDevice(name) {
  const code = auth.createPairCode();
  const res = fakeRes();
  await auth.handlePairRedeem(
    {
      url: `/pair?code=${code}&name=${encodeURIComponent(name)}`,
      method: "GET",
      headers: { host: MESH_HOST },
      socket: { remoteAddress: nextIp() },
      on() {},
    },
    res,
  );
  assert.equal(res.statusCode, 302, res.body);
  const m = /vs_device=([^;]+)/.exec(String(res.headers["set-cookie"] ?? ""));
  assert.ok(m, "paired response sets vs_device cookie");
  return m[1];
}

const listen = (srv) => new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok(srv.address().port)));
const close = (srv) => new Promise((ok) => srv.close(ok));

function sendRequest(mod, { port, path = SUITE_PROGRESS_URL, method = "GET", headers = {} }) {
  return new Promise((ok, fail) => {
    const req = mod(
      { host: "127.0.0.1", port, path, method, rejectUnauthorized: false, headers },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () =>
          ok({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          }),
        );
      },
    );
    req.on("error", fail);
    req.end();
  });
}

function makeFixtureSpies() {
  const counts = { reader: 0, roster: 0, registry: 0 };
  const snapshot = {
    observedAt: 1_767_100_045_000,
    available: true,
    unavailableReason: null,
    queueTotal: 1,
    source: "lock-dir",
    items: [
      {
        key: "r_0123456789abcdef",
        phase: "running",
        agentId: "rn-worker-1",
        full: true,
        startedAt: 1_767_100_010_000,
        updatedAt: 1_767_100_040_000,
        filesDone: 3,
        filesTotal: 10,
      },
    ],
  };
  const suiteProgressReader = {
    read() {
      counts.reader += 1;
      return snapshot;
    },
  };
  const backend = {
    async listAgents() {
      counts.roster += 1;
      return [
        {
          id: "rn-worker-1",
          title: "Suite worker",
          status: "running",
          archivedAt: null,
          labels: { team: "vibesquad", lane: "desk", role: "worker" },
        },
      ];
    },
  };
  const teamsRegistryReader = () => {
    counts.registry += 1;
    return [{ id: "vibesquad", name: "VibeSquad" }];
  };
  const reset = () => {
    counts.reader = 0;
    counts.roster = 0;
    counts.registry = 0;
  };
  return { counts, suiteProgressReader, backend, teamsRegistryReader, reset };
}

let ownerToken;
let ownerDeviceId;
before(async () => {
  ownerToken = await pairOwnerDevice("Owner tablet");
  ownerDeviceId = auth.listDevices().find((d) => d.name === "Owner tablet")?.id;
  assert.ok(ownerDeviceId, "paired owner device id");
});

describe("cookieOriginRefusal / cookieReadOriginRefusal decision table", () => {
  const cookieGet = (headers = {}, { encrypted = true, host = MESH_HOST, cookie = `vs_device=${ownerToken}` } = {}) => ({
    url: SUITE_PROGRESS_URL,
    method: "GET",
    headers: { ...(host !== null ? { host } : {}), ...(cookie ? { cookie } : {}), ...headers },
    socket: { remoteAddress: nextIp(), localAddress: encrypted ? "100.64.0.7" : "127.0.0.1", encrypted },
  });

  test("allows same-origin Origin (case-insensitive) and expected no-Origin shapes on paired-cookie GET", () => {
    for (const headers of [
      { origin: MESH_ORIGIN },
      { origin: MESH_ORIGIN, "sec-fetch-site": "same-origin" },
      { origin: `HTTPS://${MESH_HOST}` },
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "none" },
      {},
    ]) {
      assert.equal(auth.cookieReadOriginRefusal(cookieGet(headers)), null, JSON.stringify(headers));
    }
  });

  test("denies cross-origin, opaque, empty, wrong-scheme, wrong-port, Tauri, and cross/same-site Sec-Fetch-Site on paired-cookie GET", () => {
    const badHeaders = [
      { origin: "https://evil.example" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      { origin: "null" },
      { origin: "" },
      { origin: `http://${MESH_HOST}` },
      { origin: "https://100.64.0.7" },
      { origin: `https://${MESH_HOST}.evil.example` },
      { origin: `${MESH_ORIGIN}, https://evil.example` },
      { origin: "http://tauri.localhost" },
      { origin: "https://tauri.localhost" },
      { origin: "tauri://localhost" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "same-origin, cross-site" },
    ];
    for (const headers of badHeaders) {
      assert.ok(auth.cookieReadOriginRefusal(cookieGet(headers)), `expected refusal for ${JSON.stringify(headers)}`);
    }
    assert.ok(
      auth.cookieReadOriginRefusal(cookieGet({ origin: MESH_ORIGIN }, { host: null })),
      "missing Host with Origin present is refused",
    );
  });

  test("preserves E5 relay, header-token, and proven local-owner requests", () => {
    const relayReq = {
      url: SUITE_PROGRESS_URL,
      method: "GET",
      relayDevice: Object.freeze({ id: ownerDeviceId }),
      headers: { host: "relay.example", cookie: `vs_device=${ownerToken}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      socket: { remoteAddress: "203.0.113.9", localAddress: "203.0.113.9", encrypted: true },
    };
    assert.equal(auth.cookieReadOriginRefusal(relayReq), null, "relay authenticates by channel identity");

    const xHeaderReq = cookieGet({ "x-vs-device-token": ownerToken, origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    assert.equal(auth.cookieReadOriginRefusal(xHeaderReq), null, "x-vs-device-token header is not cookie auth");

    const bearerReq = cookieGet({ authorization: `Bearer ${ownerToken}`, origin: "https://evil.example" });
    assert.equal(auth.cookieReadOriginRefusal(bearerReq), null, "Bearer token header is not cookie auth");

    const tauriLocalOwner = {
      url: SUITE_PROGRESS_URL,
      method: "GET",
      headers: {
        host: "127.0.0.1:4180",
        origin: "http://tauri.localhost",
        "x-vibesquad-token": auth.getLocalToken(),
        cookie: `vs_device=${ownerToken}`,
      },
      socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", encrypted: false },
    };
    assert.equal(auth.cookieReadOriginRefusal(tauriLocalOwner), null, "local owner on loopback with Tauri origin is preserved");
  });
});

describe("handleRunnerApi direct origin guard on GET /__vibesquad/runner/suite-progress", () => {
  test("rejects cross-site paired-cookie GET with 403 and zero source/roster/registry reads", async () => {
    const spies = makeFixtureSpies();
    const deniedCases = [
      { label: "foreign Origin", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, origin: "https://evil.example" } },
      { label: "opaque Origin: null", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, origin: "null" } },
      { label: "wrong scheme", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, origin: `http://${MESH_HOST}` } },
      { label: "Sec-Fetch-Site: cross-site", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, "sec-fetch-site": "cross-site" } },
      { label: "Sec-Fetch-Site: same-site", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, "sec-fetch-site": "same-site" } },
    ];
    for (const tc of deniedCases) {
      spies.reset();
      const res = fakeRes();
      let status = null;
      let body = null;
      await handleRunnerApi(
        { url: SUITE_PROGRESS_URL, method: "GET", headers: tc.headers, socket: { encrypted: true } },
        res,
        {
          readBody: async () => ({}),
          sendJson: (_r, s, b) => {
            status = s;
            body = b;
          },
          caller: { kind: "owner" },
          backend: spies.backend,
          rootDir,
          suiteProgressReader: spies.suiteProgressReader,
          teamsRegistryReader: spies.teamsRegistryReader,
        },
      );
      assert.equal(status, 403, tc.label);
      assert.deepEqual(body, { error: auth.CROSS_SITE_ERROR }, tc.label);
      assert.equal(res.getHeader("cache-control"), "no-store", tc.label);
      assert.deepEqual(spies.counts, { reader: 0, roster: 0, registry: 0 }, `${tc.label}: no data reads`);
    }
  });

  test("allows same-origin, no-Origin, and relay owner GETs and projects fixture data", async () => {
    const spies = makeFixtureSpies();
    const allowedCases = [
      { label: "same-origin Origin", req: { url: SUITE_PROGRESS_URL, method: "GET", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, origin: MESH_ORIGIN }, socket: { encrypted: true } } },
      { label: "no-Origin + same-origin fetch site", req: { url: SUITE_PROGRESS_URL, method: "GET", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, "sec-fetch-site": "same-origin" }, socket: { encrypted: true } } },
      { label: "no-Origin + none fetch site", req: { url: SUITE_PROGRESS_URL, method: "GET", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, "sec-fetch-site": "none" }, socket: { encrypted: true } } },
      { label: "no-Origin + no fetch site", req: { url: SUITE_PROGRESS_URL, method: "GET", headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}` }, socket: { encrypted: true } } },
      { label: "authenticated relay", req: { url: SUITE_PROGRESS_URL, method: "GET", relayDevice: Object.freeze({ id: ownerDeviceId }), headers: { host: "relay.example", origin: "https://evil.example", "sec-fetch-site": "cross-site", cookie: `vs_device=${ownerToken}` }, socket: { encrypted: true } } },
    ];
    for (const tc of allowedCases) {
      spies.reset();
      const res = fakeRes();
      let status = null;
      let body = null;
      await handleRunnerApi(tc.req, res, {
        readBody: async () => ({}),
        sendJson: (_r, s, b) => {
          status = s;
          body = b;
        },
        caller: { kind: "owner" },
        backend: spies.backend,
        rootDir,
        suiteProgressReader: spies.suiteProgressReader,
        teamsRegistryReader: spies.teamsRegistryReader,
      });
      assert.equal(status, 200, tc.label);
      assert.equal(body.available, true, tc.label);
      assert.equal(body.items.length, 1, tc.label);
      assert.equal(body.items[0].team, "vibesquad", tc.label);
      assert.equal(spies.counts.reader, 1, tc.label);
      assert.equal(spies.counts.roster, 1, tc.label);
      assert.equal(spies.counts.registry, 1, tc.label);
    }
  });
});

describe("createVibesquadMiddleware end-to-end TLS, loopback, and relay origin guard", () => {
  const spies = makeFixtureSpies();
  let httpsServer;
  let httpsPort;
  let httpServer;
  let httpPort;
  let middleware;

  before(async () => {
    middleware = createVibesquadMiddleware(rootDir, {
      homeDir: home,
      backend: spies.backend,
      suiteProgressReader: spies.suiteProgressReader,
      teamsRegistryReader: spies.teamsRegistryReader,
    });
    const handler = (req, res) =>
      middleware(req, res, () => {
        res.statusCode = 404;
        res.end();
      });
    const tls = auth.getTls();
    httpsServer = createHttpsServer({ key: tls.key, cert: tls.cert }, handler);
    httpsPort = await listen(httpsServer);
    httpServer = createHttpServer(handler);
    httpPort = await listen(httpServer);
  });

  after(async () => {
    await close(httpsServer);
    await close(httpServer);
  });

  test("TLS paired-cookie owner GET: denies cross-origin / cross-site / same-site with 403 and zero data reads", async () => {
    const base = { host: MESH_HOST, cookie: `vs_device=${ownerToken}` };
    const denied = [
      { label: "foreign Origin", headers: { ...base, origin: "https://evil.example", "sec-fetch-site": "cross-site" } },
      { label: "opaque Origin: null", headers: { ...base, origin: "null" } },
      { label: "wrong scheme http://", headers: { ...base, origin: `http://${MESH_HOST}` } },
      { label: "wrong port", headers: { ...base, origin: "https://100.64.0.7" } },
      { label: "Tauri origin on remote TLS", headers: { ...base, origin: "http://tauri.localhost" } },
      { label: "no Origin + cross-site", headers: { ...base, "sec-fetch-site": "cross-site" } },
      { label: "no Origin + same-site", headers: { ...base, "sec-fetch-site": "same-site" } },
    ];
    for (const tc of denied) {
      spies.reset();
      const r = await sendRequest(httpsRequest, { port: httpsPort, headers: tc.headers });
      assert.equal(r.status, 403, `${tc.label}: ${r.text}`);
      assert.deepEqual(r.json(), { error: auth.CROSS_SITE_ERROR }, tc.label);
      assert.match(String(r.headers["cache-control"] ?? ""), /\bno-store\b/i, tc.label);
      assert.deepEqual(spies.counts, { reader: 0, roster: 0, registry: 0 }, `${tc.label}: no data reads`);
    }
  });

  test("TLS paired-cookie owner GET: allows same-origin, no-Origin (same-origin/none/absent), and header-token clients", async () => {
    const base = { host: MESH_HOST, cookie: `vs_device=${ownerToken}` };
    const allowed = [
      { label: "exact same-origin", headers: { ...base, origin: MESH_ORIGIN, "sec-fetch-site": "same-origin" } },
      { label: "case-insensitive same-origin", headers: { ...base, origin: `HTTPS://${MESH_HOST}` } },
      { label: "no-Origin + Sec-Fetch-Site: same-origin", headers: { ...base, "sec-fetch-site": "same-origin" } },
      { label: "no-Origin + Sec-Fetch-Site: none", headers: { ...base, "sec-fetch-site": "none" } },
      { label: "no-Origin + no Sec-Fetch-Site", headers: base },
      { label: "x-vs-device-token header", headers: { host: MESH_HOST, "x-vs-device-token": ownerToken } },
      { label: "Authorization Bearer header", headers: { host: MESH_HOST, authorization: `Bearer ${ownerToken}` } },
    ];
    for (const tc of allowed) {
      spies.reset();
      const r = await sendRequest(httpsRequest, { port: httpsPort, headers: tc.headers });
      assert.equal(r.status, 200, `${tc.label}: ${r.text}`);
      const data = r.json();
      assert.equal(data.available, true, tc.label);
      assert.equal(data.items.length, 1, tc.label);
      assert.equal(data.items[0].lane, "desk", tc.label);
      assert.equal(spies.counts.reader, 1, tc.label);
    }
  });

  test("global cookie GET auth is unchanged on other routes (e.g. GET /__vibesquad/devices)", async () => {
    const r = await sendRequest(httpsRequest, {
      port: httpsPort,
      path: "/__vibesquad/devices",
      headers: { host: MESH_HOST, cookie: `vs_device=${ownerToken}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json().devices.some((d) => d.name === "Owner tablet"));
  });

  test("loopback HTTP: enforces origin on paired-cookie GET while preserving local-token, vs_local, and Tauri shell owners", async () => {
    const loopOrigin = `http://127.0.0.1:${httpPort}`;

    // Denied: paired cookie on loopback with foreign Origin or sibling loopback port or cross-site Sec-Fetch-Site
    for (const headers of [
      { cookie: `vs_device=${ownerToken}`, origin: "https://evil.example" },
      { cookie: `vs_device=${ownerToken}`, origin: "http://127.0.0.1:3000" },
      { cookie: `vs_device=${ownerToken}`, "sec-fetch-site": "cross-site" },
    ]) {
      spies.reset();
      const r = await sendRequest(httpRequest, { port: httpPort, headers });
      assert.equal(r.status, 403, `${JSON.stringify(headers)}: ${r.text}`);
      assert.deepEqual(r.json(), { error: auth.CROSS_SITE_ERROR });
      assert.deepEqual(spies.counts, { reader: 0, roster: 0, registry: 0 });
    }

    // Allowed: paired cookie on loopback with matching ownOrigin
    spies.reset();
    let r = await sendRequest(httpRequest, { port: httpPort, headers: { cookie: `vs_device=${ownerToken}`, origin: loopOrigin } });
    assert.equal(r.status, 200, r.text);
    assert.equal(spies.counts.reader, 1);

    // Allowed: local token header with no Origin
    spies.reset();
    r = await sendRequest(httpRequest, { port: httpPort, headers: { "x-vibesquad-token": auth.getLocalToken() } });
    assert.equal(r.status, 200, r.text);
    assert.equal(spies.counts.reader, 1);

    // Allowed: local token + stray vs_device cookie from Tauri desktop shell
    spies.reset();
    r = await sendRequest(httpRequest, {
      port: httpPort,
      headers: { "x-vibesquad-token": auth.getLocalToken(), cookie: `vs_device=${ownerToken}`, origin: "http://tauri.localhost" },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(spies.counts.reader, 1);

    // Allowed: vs_local cookie from same origin and Tauri shell
    const login = await sendRequest(httpRequest, { port: httpPort, path: `/__vibesquad/local-login?t=${auth.mintLocalLoginNonce()}` });
    assert.equal(login.status, 302, login.text);
    const m = /vs_local=([^;]+)/.exec(String(login.headers["set-cookie"] ?? ""));
    assert.ok(m, "vs_local set");
    for (const origin of [loopOrigin, "http://tauri.localhost"]) {
      spies.reset();
      r = await sendRequest(httpRequest, { port: httpPort, headers: { cookie: `vs_local=${m[1]}`, origin } });
      assert.equal(r.status, 200, `${origin}: ${r.text}`);
      assert.equal(spies.counts.reader, 1);
    }
  });

  test("authenticated E5 relay owner GET succeeds through middleware; unknown relay device is denied before data reads", async () => {
    const dispatchRelay = async (relayId, extraHeaders = {}) => {
      const res = fakeRes();
      await new Promise((resolveDone) => {
        const origEnd = res.end.bind(res);
        res.end = (b) => {
          origEnd(b);
          resolveDone();
        };
        const req = {
          url: SUITE_PROGRESS_URL,
          method: "GET",
          relayDevice: Object.freeze({ id: relayId }),
          headers: { host: "relay.example", ...extraHeaders },
          socket: { remoteAddress: "203.0.113.9", localAddress: "203.0.113.9", encrypted: true },
          on() {},
        };
        middleware(req, res, () => {
          res.statusCode = 404;
          res.end();
        });
      });
      return res;
    };

    spies.reset();
    const ok = await dispatchRelay(ownerDeviceId, {
      cookie: `vs_device=${ownerToken}`,
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().available, true);
    assert.equal(ok.json().items.length, 1);
    assert.equal(spies.counts.reader, 1);

    spies.reset();
    const denied = await dispatchRelay("dev-nonexistent-id");
    assert.equal(denied.statusCode, 401, denied.body);
    assert.deepEqual(spies.counts, { reader: 0, roster: 0, registry: 0 });
  });
});
