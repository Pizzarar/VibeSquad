// @and P3 (idea-2868) M4: on the meshnet HTTPS listener the device routes run BEFORE serve.mjs's generic authenticate(),
// so their structural refusals (agent headers, foreign Host) answer 403 even with no credentials, instead of the generic
// 401 "unpaired" page. Drives the real listener built by createMeshnetMux (TLS sniffing mux -> https server), HTTP and
// WebSocket upgrade. Pattern: test/cli-devices.test.mjs "X1 R1 H1".
// idea-2868 L2 RP3: POST /reset over meshnet HTTPS works for an owner-role paired device (VS_DEVICE_FAKE=1: serve.mjs's
// routes use the fake host singleton, driven into `stuck` here) and is refused for agents and non-owner devices.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import tls from "node:tls";
import { after, before, test } from "node:test";

const MESH_IP = "100.64.0.7";
process.env.VIBESQUAD_MESHNET_IP = MESH_IP;
process.env.VS_DEVICE_FAKE = "1";
const auth = await import("../server/auth.mjs");
const { createMeshnetMux } = await import("../server/serve.mjs");
const { DEVICE_PREFIX, fakeDeviceHost } = await import("../server/device-routes.mjs");

let mux, port;
before(async () => {
  ({ mux } = createMeshnetMux({ port: 4180, meshnetHost: "", meshnetIp: MESH_IP, tls: auth.getTls() }));
  await new Promise((ok) => mux.listen(0, "127.0.0.1", ok));
  port = mux.address().port;
});
after(async () => {
  await new Promise((ok) => mux.close(ok));
  delete process.env.VIBESQUAD_MESHNET_IP;
  delete process.env.VS_DEVICE_FAKE;
});

const GOOD_HOST = `${MESH_IP}:4180`;

function get(path, headers, method = "GET") {
  return new Promise((ok, fail) => {
    const req = httpsRequest({ host: "127.0.0.1", port, path, method, rejectUnauthorized: false, headers: { host: GOOD_HOST, ...headers } }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (d) => (body += d)).on("end", () => ok({ status: res.statusCode, body }));
    });
    req.on("error", fail);
    req.end();
  });
}

/** Raw TLS WebSocket upgrade; resolves with the HTTP status line's code (101 or the refusal). */
function upgrade(path, headers) {
  return new Promise((ok, fail) => {
    const s = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const h = { host: GOOD_HOST, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-protocol": "vs-device.v1", ...headers }; // gitleaks:allow
      s.write(`GET ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
    });
    let buf = "";
    s.setEncoding("utf8");
    s.on("data", (d) => {
      buf += d;
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      if (m) { s.destroy(); ok(Number(m[1])); }
    });
    s.on("error", fail);
    s.on("close", () => { if (!/^HTTP\/1\.1 \d{3}/.test(buf)) fail(new Error(`upgrade closed with no status: ${JSON.stringify(buf)}`)); });
  });
}

test("M4 meshnet HTTPS: bad Host with no credentials -> 403 (not the generic 401)", async () => {
  const r = await get(`${DEVICE_PREFIX}list`, { host: "evil.example:4180" });
  assert.equal(r.status, 403, r.body);
  assert.match(r.body, /unknown Host/);
  const r2 = await get(`${DEVICE_PREFIX}dev_fakeemulator01/session`, { host: "rebind.attacker.test" });
  assert.equal(r2.status, 403, r2.body);
});

test("M4 meshnet HTTPS: an x-vs-agent-* header with no credentials -> 403 (not the generic 401)", async () => {
  for (const h of [{ "x-vs-agent-token": "t" }, { "x-vs-agent-id": "rn-1" }, { "X-VS-Agent-Whatever": "1" }]) {
    const r = await get(`${DEVICE_PREFIX}list`, h);
    assert.equal(r.status, 403, `${JSON.stringify(h)}: ${r.body}`);
    assert.match(r.body, /agents cannot use device control/);
  }
});

test("M4 meshnet HTTPS: a clean request with no credentials -> 401 from the device gate", async () => {
  const r = await get(`${DEVICE_PREFIX}list`, {});
  assert.equal(r.status, 401, r.body);
  assert.match(r.body, /not signed in/);
});

test("M4 meshnet HTTPS upgrade: bad Host / agent header -> 403, clean -> 401, before any credential lookup", async () => {
  const path = `${DEVICE_PREFIX}dev_fakeemulator01/stream`;
  assert.equal(await upgrade(path, { host: "evil.example:4180" }), 403);
  assert.equal(await upgrade(path, { "x-vs-agent-token": "t" }), 403);
  assert.equal(await upgrade(path, {}), 401);
});

test("RP3 meshnet HTTPS /reset: owner-role paired device -> 200 from stuck; agent header, tester device, no credential refused first", async () => {
  const ID = "dev_fakeemulator01";
  const host = fakeDeviceHost();
  const lease = host.acquireStreamLease(ID, { skipPush: true, retryMs: 5 });
  await lease.start();
  host.fail.stop = 1000;
  await assert.rejects(lease.stop(), { code: "TEARDOWN_FAILED" });
  host.fail.stop = 0;
  assert.equal(host.leaseState(ID), "stuck");
  const path = `${DEVICE_PREFIX}${ID}/reset`;
  const asked = host.calls.retryLeaseStop;
  const owner = await auth.redeemPairCode({ rawCode: auth.createPairCode() });
  const tester = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["squad-a"] }) });
  assert.equal((await get(path, { "x-vs-device-token": owner.token, "x-vs-agent-id": "rn-1" }, "POST")).status, 403);
  assert.equal((await get(path, { "x-vs-device-token": tester.token }, "POST")).status, 403);
  assert.equal((await get(path, {}, "POST")).status, 401);
  assert.equal((await get(path, { "x-vs-device-token": owner.token })).status, 405);
  assert.equal(host.calls.retryLeaseStop, asked, "nothing refused reached the host");
  const r = await get(path, { "x-vs-device-token": owner.token }, "POST");
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(JSON.parse(r.body), { state: "closed" });
  assert.equal(host.leaseState(ID), "none");
});
