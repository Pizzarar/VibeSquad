// @and P3 (idea-2868): device WebSocket framing, owner-only gate (real auth.mjs on a loopback listener), single-use stream
// tokens, controller/viewer roles, rate limit, viewer/stream caps, late joiner keyframe, relay denylist, no listener opened.
// idea-2868 L2: StreamLease routes (per-device stuck 503, stuck leaves maxStreams, POST /reset RP3, shutdown RP5).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import net from "node:net";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { ClientFrameParser, DeviceWsConn, encodeClientFrame, encodeFrame, isValidCloseCode } from "../server/device-ws.mjs";
import { DEVICE_PREFIX, WS_PROTOCOL, createDeviceRoutes, defaultAuth, deviceGate, encodeVideoFrame, installDeviceShutdown } from "../server/device-routes.mjs";
import { spawn as spawnChild } from "node:child_process";
import { createFakeDeviceHost } from "../server/device-fake.mjs";
import { DeviceStream, splitAnnexB } from "../server/device-stream.mjs";
import { normalizeRelayTarget } from "../server/relay-tunnel.mjs";
import { EventEmitter } from "node:events";

const auth = await import("../server/auth.mjs");
const ID = "dev_fakeemulator01", ID2 = "dev_fakeemulator02";
const LOCAL = { "x-vibesquad-token": auth.getLocalToken() };

// ---- WebSocket framing ----------------------------------------------------------------------------------------------
test("ws parser: masked text in any chunking; refuses unmasked, RSV, fragments, oversize, long control frames", () => {
  const f = Buffer.concat([encodeClientFrame(1, Buffer.from("héllo")), encodeClientFrame(9, Buffer.from("p")), encodeClientFrame(1, Buffer.alloc(300, 97))]);
  for (const step of [1, 2, 5, 64, f.length]) {
    const p = new ClientFrameParser();
    const out = [];
    for (let i = 0; i < f.length; i += step) out.push(...p.push(f.subarray(i, i + step)));
    assert.deepEqual(out.map((x) => [x.opcode, x.payload.length]), [[1, 6], [9, 1], [1, 300]], `step ${step}`);
    assert.equal(out[0].payload.toString("utf8"), "héllo");
  }
  const code = (buf, opts) => { try { new ClientFrameParser(opts).push(buf); return 0; } catch (e) { return e.closeCode; } };
  const unmasked = encodeFrame(1, Buffer.from("x"));
  assert.equal(code(unmasked), 1002);
  assert.equal(code(encodeClientFrame(1, Buffer.from("x"), { rsv: 4 })), 1002);
  assert.equal(code(encodeClientFrame(1, Buffer.from("x"), { fin: false })), 1003);
  assert.equal(code(encodeClientFrame(0, Buffer.from("x"))), 1003);
  assert.equal(code(encodeClientFrame(9, Buffer.alloc(126))), 1002);
  assert.equal(code(encodeClientFrame(1, Buffer.alloc(8193))), 1009);
  assert.equal(code(encodeClientFrame(1, Buffer.alloc(70000))), 1009);
  // 64-bit length bigger than 2^53 is refused on the header, before any allocation
  const huge = Buffer.from([0x81, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4]);
  assert.equal(code(huge), 1009);
  assert.equal(code(encodeClientFrame(3, Buffer.alloc(1))), 1002);
});

class FakeSock extends EventEmitter {
  out = []; writableLength = 0; destroyed = false; ended = false;
  write(b) { this.out.push(b); return true; }
  end() { this.ended = true; }
  destroy() { this.destroyed = true; this.emit("close"); }
}

test("ws conn: droppable binary skipped over the soft cap, hard cap terminates, binary/invalid UTF-8 from the client close it", () => {
  const s = new FakeSock();
  const c = new DeviceWsConn(s, { pingMs: 0, softBufferedBytes: 100, hardBufferedBytes: 1000 });
  assert.equal(c.sendBinary(Buffer.alloc(10), { droppable: true }), true);
  s.writableLength = 500;
  assert.equal(c.sendBinary(Buffer.alloc(10), { droppable: true }), false, "dropped");
  assert.equal(c.sendText("still"), true, "control text still goes");
  s.writableLength = 2000;
  const closed = [];
  c.on("close", (e) => closed.push(e));
  assert.equal(c.sendText("x"), false);
  assert.equal(s.destroyed, true);
  assert.equal(closed[0].code, 1008);
  for (const [frame, want] of [[encodeClientFrame(2, Buffer.from([1])), 1003], [encodeClientFrame(1, Buffer.from([0xff, 0xfe])), 1007]]) {
    const s2 = new FakeSock();
    const c2 = new DeviceWsConn(s2, { pingMs: 0 });
    const ev = [];
    c2.on("close", (e) => ev.push(e.code));
    s2.emit("data", frame);
    assert.deepEqual(ev, [want]);
  }
});

test("ws conn: ping keepalive terminates a silent peer", async () => {
  const s = new FakeSock();
  const c = new DeviceWsConn(s, { pingMs: 15 });
  const keep = setTimeout(() => {}, 5000); // the ping timer is unref'd
  const done = new Promise((r) => c.on("close", r));
  const e = await done;
  clearTimeout(keep);
  assert.equal(e.code, 1001);
  assert.ok(s.out.some((b) => b[0] === 0x89), "sent a ping first");
});

// ---- gate (relay / agent / host are request-shape checks) ----------------------------------------------------------
const fakeReq = (over = {}) => ({ socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" }, method: "GET", ...over, headers: { host: "localhost:4180", ...over.headers } });

test("gate: relayed requests, agent headers and foreign Host are 403 before any credential check", () => {
  let credChecked = 0;
  const a = { ...Object.fromEntries(Object.entries(auth).filter(([k]) => typeof auth[k] === "function")) };
  const spy = { isRelayRequest: (r) => Boolean(r.relayDevice), hasAgentHeaders: auth.hasAgentHeaders, isAllowedHostHeader: auth.isAllowedHostHeader, ownOrigin: auth.ownOrigin,
    isLocalOwner: () => { credChecked++; return true; }, authenticate: () => { credChecked++; return { id: "x", role: "owner" }; }, isOwnerDevice: auth.isOwnerDevice, originRefusal: () => null };
  assert.ok(a);
  assert.equal(deviceGate(fakeReq({ relayDevice: { id: "d1" } }), spy).status, 403);
  assert.equal(deviceGate(fakeReq({ headers: { "x-vs-agent-id": "rn-1", "x-vs-agent-token": "t" } }), spy).status, 403);
  assert.equal(deviceGate(fakeReq({ headers: { host: "evil.example:4180" } }), spy).status, 403);
  assert.equal(deviceGate(fakeReq({ headers: { origin: "https://evil.example" } }), spy).status, 403);
  assert.equal(deviceGate(fakeReq({ headers: { "sec-fetch-site": "cross-site" } }), spy).status, 403);
  assert.equal(credChecked, 0);
  assert.deepEqual(deviceGate(fakeReq({ headers: { origin: "tauri://localhost" } }), spy), { principal: "local" });
  // real auth: a relayed request is refused even with the local token header
  assert.equal(deviceGate(fakeReq({ relayDevice: { id: "d1" }, headers: { ...LOCAL } })).status, 403);
});

test("relay denylist: every /__vibesquad/device/ path is refused; /__vibesquad/devices is not caught", () => {
  for (const p of ["/__vibesquad/device/list", `/__vibesquad/device/${ID}/stream`, `/__vibesquad/device/${ID}/session`, "/__vibesquad/DEVICE/list", "/__vibesquad/device/"]) {
    assert.equal(normalizeRelayTarget("GET", p), null, p);
    assert.equal(normalizeRelayTarget("POST", p), null, p);
  }
  assert.notEqual(normalizeRelayTarget("GET", "/__vibesquad/devices"), null);
});

// ---- live loopback server with real auth ---------------------------------------------------------------------------
const servers = [];
after(() => { for (const s of servers) { s.routes.closeAll(); s.server.closeAllConnections?.(); s.server.close(); } });

async function start(opts = {}) {
  const host = opts.host ?? createFakeDeviceHost({ fps: 20, devices: [{ id: ID, serial: ID, state: "device", kind: "emulator" }, { id: ID2, serial: ID2, state: "device", kind: "emulator" }, { id: "dev_offline01", serial: "x", state: "offline", kind: "phone" }] });
  const routes = createDeviceRoutes({ getHost: () => host, streamFactory: (h, id) => new DeviceStream(h, id, { skipPush: true, retryMs: 5 }), pingMs: 0, ...opts.routes });
  const server = createServer((req, res) => { const r = routes.handleHttp(req, res); if (!r) { res.statusCode = 404; res.end(); } });
  server.on("upgrade", routes.upgradeListener);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  servers.push({ server, routes });
  return { host, routes, server, port };
}

/** One request over node:http, which (unlike fetch) sends exactly the Host header we give it. */
function rawRequest(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, setHost: false }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const http = (port, method, path, headers = {}) => rawRequest(port, method, path, { host: `localhost:${port}`, ...headers });

/** Minimal WebSocket client over a raw socket. */
function wsConnect(port, path, { protocols = [], headers = {} } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    const key = Buffer.from("0123456789abcdef").toString("base64");
    const hdrs = { Host: `localhost:${port}`, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13", ...headers };
    if (protocols.length) hdrs["Sec-WebSocket-Protocol"] = protocols.join(", ");
    sock.write(`GET ${path} HTTP/1.1\r\n${Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
    let buf = Buffer.alloc(0), headDone = false;
    const c = new EventEmitter();
    Object.assign(c, { json: [], bin: [], closeCode: null, sock,
      send: (obj) => sock.write(encodeClientFrame(1, Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj)))),
      raw: (frame) => sock.write(frame),
      close: () => sock.destroy(),
      next: (pred, ms = 3000) => new Promise((res, rej) => {
        const hit = c.json.find(pred); if (hit) return res(hit);
        const t = setTimeout(() => rej(new Error("timeout waiting for message; got " + JSON.stringify(c.json.map((m) => m.t)))), ms);
        const on = (m) => { if (pred(m)) { clearTimeout(t); c.off("json", on); res(m); } };
        c.on("json", on);
      }),
      nextBin: (pred = () => true, ms = 3000) => new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error("timeout waiting for binary")), ms);
        const on = (b) => { if (pred(b)) { clearTimeout(t); c.off("bin", on); res(b); } };
        c.on("bin", on);
      }),
      closed: new Promise((res) => sock.on("close", () => res(c.closeCode))) });
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!headDone) {
        const i = buf.indexOf("\r\n\r\n");
        if (i < 0) return;
        const head = buf.subarray(0, i).toString();
        c.status = Number(head.split(" ")[1]);
        c.headers = Object.fromEntries(head.split("\r\n").slice(1).map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
        buf = buf.subarray(i + 4);
        headDone = true;
        if (c.status !== 101) { c.body = buf.toString(); return resolve(c); }
        resolve(c);
      }
      if (c.status !== 101) return;
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const op = buf[0] & 0x0f, payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 1) { const m = JSON.parse(payload.toString()); c.json.push(m); c.emit("json", m); }
        else if (op === 2) { c.bin.push(payload); c.emit("bin", payload); }
        else if (op === 8) c.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      }
    });
  });
}

const session = async (port, id = ID, headers = LOCAL) => {
  const r = await http(port, "POST", `${DEVICE_PREFIX}${id}/session`, headers);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.protocol, WS_PROTOCOL);
  return r.body.token;
};
const openStream = async (port, id = ID, headers = LOCAL) => {
  const token = await session(port, id, headers);
  const c = await wsConnect(port, `${DEVICE_PREFIX}${id}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${token}`], headers });
  assert.equal(c.status, 101, c.body);
  return c;
};

test("upgradeListener: a non-device upgrade (/ws) gets an HTTP 404, not a bare socket destroy (no hang-up for other paths)", async () => {
  const { port } = await start();
  const raw = await new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    sock.on("data", (d) => { buf += d; });
    sock.on("error", () => {});
    sock.on("close", () => resolve(buf));
    sock.write(`GET /ws HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.from("0123456789abcdef").toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
  assert.match(raw, /^HTTP\/1\.1 404 Not Found\r\n/);
});

test("auth: no credential -> 401 on list, session and stream; tester device -> 403; owner device and local owner -> 200", async () => {
  const { port } = await start();
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}list`)).status, 401);
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}${ID}/session`)).status, 401);
  const ws = await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL, "vs-token.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"] });
  assert.equal(ws.status, 401);
  // owner-role paired device (header token) and a bug-tester one
  const owner = await auth.redeemPairCode({ rawCode: auth.createPairCode() });
  const tester = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["squad-a"] }) });
  const playtest = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "owner-playtest" }) });
  assert.equal(owner.state, "paired"); assert.equal(tester.state, "paired"); assert.equal(playtest.state, "paired");
  for (const d of [tester, playtest]) {
    const h = { "x-vs-device-token": d.token };
    assert.equal((await http(port, "GET", `${DEVICE_PREFIX}list`, h)).status, 403);
    assert.equal((await http(port, "POST", `${DEVICE_PREFIX}${ID}/session`, h)).status, 403);
    assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL, "vs-token.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"], headers: h })).status, 403);
  }
  const list = await http(port, "GET", `${DEVICE_PREFIX}list`, { "x-vs-device-token": owner.token });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.devices.map((d) => Object.keys(d).sort()), [["id", "kind", "state"], ["id", "kind", "state"], ["id", "kind", "state"]], "no serials");
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}list`, LOCAL)).status, 200);
  // agent headers are refused even with the local token
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}list`, { ...LOCAL, "x-vs-agent-id": "rn-x", "x-vs-agent-token": "t" })).status, 403);
  // a cookie'd owner device: POST with a foreign Origin is 403, same-origin is 200
  const cookie = { cookie: `vs_device=${owner.token}` };
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}${ID}/session`, { ...cookie, origin: "http://evil.example" })).status, 403);
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}${ID}/session`, { ...cookie, origin: `http://localhost:${port}` })).status, 200);
  // the paired device can stream with its own token
  const c = await openStream(port, ID, { "x-vs-device-token": owner.token });
  await c.next((m) => m.t === "config");
  c.close();
});

test("auth: bad Origin on the WebSocket -> 403; bad Host -> 403; unknown/offline device -> 404; wrong methods", async () => {
  const { port } = await start();
  const token = await session(port);
  const ws = await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${token}`], headers: { ...LOCAL, Origin: "https://evil.example" } });
  assert.equal(ws.status, 403);
  // http() goes through node:http, so this Host really reaches the server (fetch would replace it)
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}list`, { ...LOCAL, host: "evil.example" })).status, 403);
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}${ID}/session`, { ...LOCAL, host: `evil.example:${port}` })).status, 403);
  const t2 = await session(port);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${t2}`], headers: { ...LOCAL, Host: "evil.example" } })).status, 403);
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}dev_unknown1/session`, LOCAL)).status, 404);
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}dev_offline01/session`, LOCAL)).status, 404);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}${ID}/session`, LOCAL)).status, 405);
  assert.equal((await http(port, "POST", `${DEVICE_PREFIX}list`, LOCAL)).status, 405);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}${ID}/stream`, LOCAL)).status, 426);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}..%2Flist`, LOCAL)).status, 404);
});

test("stream token: single use, bound to device and principal, expires, never accepted from the URL", async () => {
  let clock = 1_000_000;
  const { port, routes } = await start({ routes: { now: () => clock } });
  const proto = (t) => [WS_PROTOCOL, `vs-token.${t}`];
  // wrong device
  let t = await session(port, ID);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID2}/stream`, { protocols: proto(t), headers: LOCAL })).status, 401);
  // ... and it was burned by the failed try
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: proto(t), headers: LOCAL })).status, 401);
  // wrong principal: minted by the local owner, presented by a paired owner device
  const owner = await auth.redeemPairCode({ rawCode: auth.createPairCode() });
  t = await session(port, ID);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: proto(t), headers: { "x-vs-device-token": owner.token } })).status, 401);
  // expired
  t = await session(port, ID);
  clock += 30_001;
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: proto(t), headers: LOCAL })).status, 401);
  // in the URL: refused (and not consumed: the query path never reaches the token lookup)
  t = await session(port, ID);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream?token=${t}`, { protocols: proto(t), headers: LOCAL })).status, 400);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [`vs-token.${t}`], headers: LOCAL })).status, 401, "vs-device.v1 required");
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL], headers: LOCAL })).status, 401, "token required");
  // good once, then never again
  const ok = await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: proto(t), headers: LOCAL });
  assert.equal(ok.status, 101);
  assert.equal(ok.headers["sec-websocket-protocol"], WS_PROTOCOL);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: proto(t), headers: LOCAL })).status, 401);
  ok.close();
  assert.equal(routes.pendingTokens() <= 1, true);
});

test("session: hello/role/config then keyframes in the v1 wire format; second viewer is view-only; claim/release", async () => {
  const { port, host } = await start();
  const a = await openStream(port);
  const hello = await a.next((m) => m.t === "hello");
  assert.equal(hello.deviceId, ID);
  assert.equal((await a.next((m) => m.t === "role")).role, "controller");
  const cfg = await a.next((m) => m.t === "config");
  assert.deepEqual([cfg.codec, cfg.width, cfg.height], ["avc1.42C01E", 144, 256]);
  const frame = await a.nextBin();
  assert.equal(frame[0], 1, "kind video");
  assert.equal(frame[1] & 1, 1, "first frame for a viewer is a keyframe");
  assert.deepEqual(splitAnnexB(frame.subarray(10)).map((n) => n.type), [7, 8, 5]);
  const b = await openStream(port);
  assert.equal((await b.next((m) => m.t === "role")).role, "viewer");
  await b.next((m) => m.t === "config");
  const bf = await b.nextBin();
  assert.equal(bf[1] & 1, 1, "late joiner starts on a keyframe");
  // viewer input is refused; controller input reaches the device
  b.send({ t: "tap", x: 0.5, y: 0.5 });
  assert.equal((await b.next((m) => m.t === "error")).code, "VIEW_ONLY");
  a.send({ t: "tap", x: 0.5, y: 0.5 });
  a.send({ t: "key", key: "back" });
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(host.controlLog.filter((m) => m.type !== "reset").map((m) => [m.type, m.action]), [["touch", 0], ["touch", 1], ["key", 0], ["key", 1]]);
  assert.ok(host.controlLog.some((m) => m.type === "reset"), "late joiner asked the device for a fresh keyframe");
  // bad input from the controller: error, socket stays open
  a.send({ t: "touch", a: "down", p: 0, x: 7, y: 0 });
  assert.equal((await a.next((m) => m.t === "error" && m.code === "BAD_INPUT")).code, "BAD_INPUT");
  a.send("not json");
  // claim while held -> CONTROLLED; release -> b can claim
  b.send({ t: "claim" });
  assert.equal((await b.next((m) => m.t === "error" && m.code === "CONTROLLED")).code, "CONTROLLED");
  a.send({ t: "release" });
  await b.next((m) => m.t === "controller" && m.held === false);
  b.send({ t: "claim" });
  assert.equal((await b.next((m) => m.t === "role" && m.role === "controller")).role, "controller");
  b.send({ t: "ping", id: 7 });
  assert.equal((await b.next((m) => m.t === "pong")).id, 7);
  // controller leaving frees control
  b.close();
  await a.next((m) => m.t === "controller" && m.held === false && a.json.filter((x) => x.t === "controller").length >= 3);
  a.close();
});

test("rate limit: a flood past the token bucket is dropped with RATE_LIMITED", async () => {
  const { port } = await start({ routes: { inputRatePerSec: 10, inputBurst: 10 } });
  const a = await openStream(port);
  await a.next((m) => m.t === "config");
  for (let i = 0; i < 40; i++) a.send({ t: "ping", id: i });
  await a.next((m) => m.t === "error" && m.code === "RATE_LIMITED");
  await new Promise((r) => setTimeout(r, 50));
  const pongs = a.json.filter((m) => m.t === "pong").length;
  assert.ok(pongs >= 9 && pongs <= 12, `pongs ${pongs}`);
  a.close();
});

test("caps: max viewers per stream (429) and one stream at a time (409); last viewer leaving stops the device server", async () => {
  const { port, host, routes } = await start({ routes: { maxViewers: 2 } });
  const a = await openStream(port), b = await openStream(port);
  await a.next((m) => m.t === "config");
  const t = await session(port);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${t}`], headers: LOCAL })).status, 429);
  const t2 = await session(port, ID2);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID2}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${t2}`], headers: LOCAL })).status, 409);
  a.close(); b.close();
  for (let i = 0; i < 50 && routes.sessions.size; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(routes.sessions.size, 0);
  assert.equal(host.servers.size, 0);
});

test("session end: device side closing sends ended to every viewer; oversize/binary client frames close only that viewer", async () => {
  const { port, host } = await start();
  const a = await openStream(port), b = await openStream(port);
  await a.next((m) => m.t === "config");
  b.raw(encodeClientFrame(1, Buffer.alloc(9000, 32)));
  assert.equal(await b.closed, 1009);
  const c = await openStream(port);
  c.raw(encodeClientFrame(2, Buffer.from([1, 2])));
  assert.equal(await c.closed, 1003);
  const [srv] = host.servers;
  srv.video.push(null); // device server went away
  assert.ok((await a.next((m) => m.t === "ended")).reason);
  await a.closed;
});

test("no listener: a full session on the fake host and openForwardStream open no server socket", async () => {
  const { port } = await start();
  const orig = net.Server.prototype.listen;
  let listens = 0;
  net.Server.prototype.listen = function (...a) { listens++; return orig.apply(this, a); };
  try {
    const a = await openStream(port);
    await a.next((m) => m.t === "config");
    await a.nextBin();
    a.send({ t: "tap", x: 0.1, y: 0.1 });
    await new Promise((r) => setTimeout(r, 60));
    a.close();
  } finally { net.Server.prototype.listen = orig; }
  assert.equal(listens, 0);
  for (const f of ["device-stream.mjs", "device-routes.mjs", "device-ws.mjs", "device-fake.mjs"]) {
    const src = readFileSync(new URL(`../server/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /createServer\s*\(|\.listen\s*\(/, f);
  }
});

test("encodeVideoFrame layout", () => {
  const f = encodeVideoFrame({ key: true, pts: 2 ** 40 + 5, data: Buffer.from([9, 9]) });
  assert.deepEqual([f[0], f[1], Number(f.readBigUInt64BE(2)), f.length], [1, 1, 2 ** 40 + 5, 12]);
  assert.equal(encodeVideoFrame({ key: false, pts: 0, data: Buffer.alloc(0) })[1], 0);
});

// ---- review fixes (Codex Sol Tier A FAIL 0/2/5/3) -------------------------------------------------------------------
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 3000) => { const end = Date.now() + ms; while (!pred()) { if (Date.now() > end) throw new Error("condition not met in time"); await tick(5); } };
const fakeHost = (o = {}) => createFakeDeviceHost({ fps: 20, devices: [{ id: ID, serial: ID, state: "device", kind: "emulator" }, { id: ID2, serial: ID2, state: "device", kind: "emulator" }], ...o });

test("H1: last viewer leaving during startup: the slot stays taken until teardown ends, nothing is orphaned, then a new stream works", async () => {
  const host = fakeHost({ delays: { spawn: 120, remove: 40 } });
  const { port, routes } = await start({ host });
  const a = await openStream(port);
  await tick(20); // the lease's spawn step is pending
  a.close();
  await until(() => routes.sessions.get(ID)?.ended);
  const t2 = await session(port, ID2);
  const busy = await wsConnect(port, `${DEVICE_PREFIX}${ID2}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${t2}`], headers: LOCAL });
  assert.equal(busy.status, 409, "no overlapping stream while the old one tears down");
  const t1 = await session(port, ID);
  assert.equal((await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${t1}`], headers: LOCAL })).status, 409, "same device: also waits");
  await until(() => routes.sessions.size === 0);
  assert.equal(host.servers.size, 0, "the scrcpy server that arrived after the stop was disposed");
  assert.equal(host.forwards.size, 0, "its forward too");
  const b = await openStream(port, ID2);
  await b.next((m) => m.t === "config");
  b.close();
  await until(() => routes.sessions.size === 0);
  assert.equal(host.servers.size, 0);
});

test("H1: closeAll() settles only after every device teardown", async () => {
  const host = fakeHost({ delays: { remove: 60 } });
  const { port, routes } = await start({ host });
  const a = await openStream(port);
  await a.next((m) => m.t === "config");
  await routes.closeAll();
  assert.equal(routes.sessions.size, 0);
  assert.equal(host.forwards.size, 0);
  assert.equal(host.servers.size, 0);
});

const touches = (host) => host.controlLog.filter((m) => m.type === "touch");

test("M2: release mid-swipe drops the rest of the swipe and lifts the pointer; nothing more reaches the device", async () => {
  const host = fakeHost();
  const { port } = await start({ host });
  const a = await openStream(port), b = await openStream(port);
  await a.next((m) => m.t === "config");
  a.send({ t: "swipe", x1: 0.1, y1: 0.1, x2: 0.9, y2: 0.9, ms: 3000 }); // 30 moves, 100 ms apart
  await until(() => touches(host).length >= 2);
  a.send({ t: "release" });
  await b.next((m) => m.t === "controller" && m.held === false);
  const n = touches(host).length;
  assert.equal(touches(host).at(-1).action, 1, "the live gesture was ended with a touch-up");
  assert.ok(n < 8, `swipe cut short (${n} touch events)`);
  b.send({ t: "claim" });
  await b.next((m) => m.t === "role" && m.role === "controller");
  await tick(350);
  assert.equal(touches(host).length, n, "no delayed step from the old controller after the handover");
  a.close(); b.close();
});

test("M2: a controller disconnecting mid-tap/mid-swipe leaves no queued input for the remaining viewer", async () => {
  const host = fakeHost();
  const { port } = await start({ host });
  const a = await openStream(port), b = await openStream(port);
  await a.next((m) => m.t === "config");
  a.send({ t: "swipe", x1: 0.1, y1: 0.1, x2: 0.9, y2: 0.9, ms: 3000 });
  await until(() => touches(host).length >= 2);
  a.close();
  await b.next((m) => m.t === "controller" && m.held === false);
  await until(() => touches(host).at(-1).action === 1);
  const n = touches(host).length;
  await tick(350);
  assert.equal(touches(host).length, n);
  assert.ok(n < 8, `swipe cut short (${n})`);
  b.close();
});

test("M3: a close frame that arrived with the upgrade (head) unregisters the viewer: no dead controller, no held slot", async () => {
  const host = fakeHost();
  const { port, routes } = await start({ host });
  const mkReq = (token) => ({ method: "GET", url: `${DEVICE_PREFIX}${ID}/stream`, socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" },
    headers: { host: `localhost:${port}`, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
      "sec-websocket-protocol": `${WS_PROTOCOL}, vs-token.${token}`, ...LOCAL } });
  const sock = new FakeSock();
  assert.equal(routes.handleUpgrade(mkReq(await session(port)), sock, encodeClientFrame(8, Buffer.from([0x03, 0xe8]))), true);
  await until(() => routes.sessions.size === 0);
  assert.equal(host.servers.size, 0);
  // a socket that is already gone is never registered
  const dead = new FakeSock(); dead.destroyed = true;
  routes.handleUpgrade(mkReq(await session(port)), dead, Buffer.alloc(0));
  assert.equal(routes.sessions.size, 0);
  // and the slot really is free
  const c = await openStream(port);
  assert.equal((await c.next((m) => m.t === "role")).role, "controller");
  c.close();
});

test("M4: a token-only agent header is refused (403) before any credential check, even with the local token", async () => {
  let creds = 0;
  const spy = { isRelayRequest: () => false, ...Object.fromEntries(["hasAgentHeaders", "isAllowedHostHeader", "ownOrigin", "isOwnerDevice", "originRefusal"].map((k) => [k, auth[k]])),
    isLocalOwner: () => { creds++; return true; }, authenticate: () => { creds++; return null; } };
  assert.equal(deviceGate(fakeReq({ headers: { "x-vs-agent-token": "t" } }), spy).status, 403);
  assert.equal(deviceGate(fakeReq({ headers: { "X-VS-Agent-Token": "t" } }), spy).status, 403);
  assert.equal(creds, 0);
  const { port } = await start();
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}list`, { ...LOCAL, "x-vs-agent-token": "t" })).status, 403);
  assert.equal((await http(port, "GET", `${DEVICE_PREFIX}list`, { "x-vs-agent-token": "t" })).status, 403, "403, not 401");
});

test("M5: write caps are on the projected queue (one frame cannot overshoot the hard cap); droppable frames too", () => {
  const s = new FakeSock();
  const c = new DeviceWsConn(s, { pingMs: 0, softBufferedBytes: 100, hardBufferedBytes: 1000 });
  s.writableLength = 50;
  assert.equal(c.sendBinary(Buffer.alloc(80), { droppable: true }), false, "50 + 80 > soft cap: dropped");
  assert.equal(c.sendBinary(Buffer.alloc(30), { droppable: true }), true);
  s.writableLength = 0;
  assert.equal(c.sendBinary(Buffer.alloc(300), { droppable: true }), true, "an empty queue always takes one frame (no keyframe starvation)");
  s.writableLength = 900;
  const ev = [];
  c.on("close", (e) => ev.push(e.code));
  assert.equal(c.sendBinary(Buffer.alloc(200)), false, "900 + 200 > hard cap");
  assert.deepEqual(ev, [1008]);
  assert.equal(s.destroyed, true);
});

test("M5: a peer-initiated close (frame or half-close) gets a bounded deadline that destroys the socket", async () => {
  for (const how of ["frame", "end"]) {
    const s = new FakeSock();
    const c = new DeviceWsConn(s, { pingMs: 0, closeTimeoutMs: 20 });
    const keep = setTimeout(() => {}, 2000);
    if (how === "frame") s.emit("data", encodeClientFrame(8, Buffer.from([0x03, 0xe8])));
    else s.emit("end");
    assert.equal(c.closed, true);
    assert.equal(s.destroyed, false);
    await tick(60);
    clearTimeout(keep);
    assert.equal(s.destroyed, true, `${how}: destroyed by the close deadline`);
  }
});

test("L1: non-minimal length encodings are refused (1002)", () => {
  const code = (buf) => { try { new ClientFrameParser().push(buf); return 0; } catch (e) { return e.closeCode; } };
  const m = [1, 2, 3, 4];
  assert.equal(code(Buffer.from([0x81, 0x80 | 126, 0, 5, ...m, 0, 0, 0, 0, 0])), 1002, "16-bit length for 5 bytes");
  assert.equal(code(Buffer.from([0x81, 0x80 | 127, 0, 0, 0, 0, 0, 0, 0, 200, ...m])), 1002, "64-bit length for 200 bytes");
  assert.equal(code(Buffer.from([0x81, 0x80 | 127, 0x80, 0, 0, 0, 0, 0, 0, 0, ...m])), 1002, "64-bit length with the top bit set");
  assert.equal(code(Buffer.from([0x81, 0x80 | 126, 0, 126, ...m])), 0, "minimal 16-bit length is fine");
});

test("L1: close payloads are validated; an invalid code is never echoed", () => {
  const replyTo = (payload) => {
    const s = new FakeSock();
    const c = new DeviceWsConn(s, { pingMs: 0, closeTimeoutMs: 1 });
    const ev = [];
    c.on("close", (e) => ev.push(e.code));
    s.emit("data", encodeClientFrame(8, payload));
    const f = s.out.find((b) => (b[0] & 0x0f) === 8);
    return { sent: f[1] >= 2 ? f.readUInt16BE(2) : null, reported: ev[0] };
  };
  const cc = (n, reason = Buffer.alloc(0)) => { const b = Buffer.alloc(2); b.writeUInt16BE(n, 0); return Buffer.concat([b, reason]); };
  assert.deepEqual(replyTo(Buffer.alloc(0)), { sent: null, reported: 1005 });
  assert.deepEqual(replyTo(cc(1000, Buffer.from("bye"))), { sent: 1000, reported: 1000 });
  assert.deepEqual(replyTo(cc(4001)), { sent: 4001, reported: 4001 });
  assert.deepEqual(replyTo(Buffer.from([3])), { sent: 1002, reported: 1002 }, "1-byte payload");
  for (const bad of [0, 999, 1004, 1005, 1006, 1015, 1100, 2999, 5000, 65535]) assert.deepEqual(replyTo(cc(bad)), { sent: 1002, reported: 1002 }, `code ${bad}`);
  assert.deepEqual(replyTo(cc(1000, Buffer.from([0xff, 0xfe]))), { sent: 1007, reported: 1007 }, "invalid UTF-8 reason");
  assert.equal(isValidCloseCode(1011), true);
});

test("L2: a hostile JSON value from the controller is BAD_INPUT and the socket stays usable", async () => {
  const { port } = await start();
  const a = await openStream(port);
  await a.next((m) => m.t === "config");
  a.send('{"t":"text","s":{"toString":1}}');
  assert.equal((await a.next((m) => m.t === "error")).code, "BAD_INPUT");
  a.send('{"t":"touch","a":{"toString":1},"p":0,"x":0,"y":0}');
  await a.next((m) => m.t === "error" && a.json.filter((x) => x.t === "error").length >= 2);
  a.send({ t: "ping", id: 3 });
  assert.equal((await a.next((m) => m.t === "pong")).id, 3);
  a.close();
});

// ---- round 2 (Sol P3 r2) -------------------------------------------------------------------------------------------
const keys = (host) => host.controlLog.filter((m) => m.type === "key");

test("M2 r2: a key the controller left down gets a key-up on release and on disconnect; completed presses are not repeated", async () => {
  for (const how of ["release", "disconnect"]) {
    const host = fakeHost();
    const { port } = await start({ host });
    const a = await openStream(port), b = await openStream(port);
    await a.next((m) => m.t === "config");
    a.send({ t: "key", key: "back" }); // press = down + up
    a.send({ t: "key", code: 59, a: "down", meta: 1 }); // shift held
    a.send({ t: "key", code: 113, a: "down" }); a.send({ t: "key", code: 113, a: "up" }); // ctrl down then up
    await until(() => keys(host).length === 5);
    if (how === "release") a.send({ t: "release" }); else a.close();
    await b.next((m) => m.t === "controller" && m.held === false);
    await until(() => keys(host).length === 6);
    assert.deepEqual(keys(host).at(-1), { type: "key", action: 1, keycode: 59 }, `${how}: shift released`);
    await tick(60);
    assert.equal(keys(host).length, 6, `${how}: only the held key is released`);
    // the next controller starts clean: its own release sends nothing extra
    b.send({ t: "claim" });
    await b.next((m) => m.t === "role" && m.role === "controller");
    b.send({ t: "release" });
    await b.next((m) => m.t === "role" && m.role === "viewer");
    await tick(30);
    assert.equal(keys(host).length, 6);
    if (how === "release") a.close();
    b.close();
  }
});

test("M2 r2: a cancelled pointer is not forgotten: the handover sends its touch-up (scrcpy 3.3.1 retires a slot only on up)", async () => {
  const host = fakeHost();
  const { port } = await start({ host });
  const a = await openStream(port), b = await openStream(port);
  await a.next((m) => m.t === "config");
  a.send({ t: "touch", a: "down", p: 2, x: 0.5, y: 0.5 });
  a.send({ t: "touch", a: "cancel", p: 2, x: 0.5, y: 0.5 });
  a.send({ t: "touch", a: "down", p: 3, x: 0.2, y: 0.2 }); a.send({ t: "touch", a: "up", p: 3, x: 0.2, y: 0.2 });
  await until(() => touches(host).length === 4);
  a.send({ t: "release" });
  await b.next((m) => m.t === "controller" && m.held === false);
  await until(() => touches(host).length === 5);
  assert.deepEqual([touches(host).at(-1).action, touches(host).at(-1).pointerId], [1, 2], "touch-up for the cancelled pointer 2");
  await tick(60);
  assert.equal(touches(host).length, 5, "pointer 3 was already up: nothing for it");
  a.close(); b.close();
});

class FakeProc extends EventEmitter {
  pid = 4242; platform = "linux"; killed = [];
  kill(pid, sig) { this.killed.push([pid, sig]); }
}
const quietLog = () => { const lines = []; return { lines, error: (m) => lines.push(String(m)) }; };

test("H1 r2: installDeviceShutdown awaits closeAll() before re-raising the signal, removes its handlers, logs unconfirmed teardowns", async () => {
  const proc = new FakeProc(), log = quietLog();
  let finish;
  const closeAll = () => new Promise((r) => { finish = r; });
  installDeviceShutdown(closeAll, { proc, log, timeoutMs: 5000 });
  assert.equal(proc.listenerCount("SIGTERM"), 1);
  assert.equal(proc.listenerCount("SIGINT"), 1);
  proc.emit("SIGTERM");
  await tick(30);
  assert.deepEqual(proc.killed, [], "not re-raised while the device teardown runs");
  finish([{ id: ID, ok: true }, { id: ID2, ok: false, error: new Error("not released: adb forward tcp:1") }]);
  await until(() => proc.killed.length === 1);
  assert.deepEqual(proc.killed, [[4242, "SIGTERM"]]);
  assert.equal(proc.listenerCount("SIGTERM"), 0, "default action restored before re-raising");
  assert.equal(proc.listenerCount("SIGHUP"), 0);
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], new RegExp(`device ${ID2} teardown NOT confirmed`));
});

test("H1 r2: installDeviceShutdown is bounded (a hung closeAll still exits) and a second signal exits at once", async () => {
  const proc = new FakeProc(), log = quietLog();
  installDeviceShutdown(() => new Promise(() => {}), { proc, log, timeoutMs: 40 });
  proc.emit("SIGINT");
  await tick(10);
  assert.deepEqual(proc.killed, []);
  await until(() => proc.killed.length === 1, 1000);
  assert.deepEqual(proc.killed, [[4242, "SIGINT"]]);
  assert.match(log.lines.join("\n"), /still running after 40 ms/);
  const p2 = new FakeProc();
  installDeviceShutdown(() => new Promise(() => {}), { proc: p2, log: quietLog(), timeoutMs: 5000 });
  p2.emit("SIGTERM");
  p2.emit("SIGINT");
  assert.deepEqual(p2.killed, [[4242, "SIGINT"]], "second signal: immediate");
  // a closeAll that throws still exits
  const p3 = new FakeProc(), l3 = quietLog();
  installDeviceShutdown(() => { throw new Error("boom"); }, { proc: p3, log: l3, timeoutMs: 5000 });
  p3.emit("SIGTERM");
  await until(() => p3.killed.length === 1);
  assert.match(l3.lines[0], /device teardown failed: boom/);
});

test("H1 r2: serve.mjs wires installDeviceShutdown(closeAll) in its main block", () => {
  const src = readFileSync(new URL("../server/serve.mjs", import.meta.url), "utf8");
  const main = src.slice(src.indexOf("if (isMain) {"));
  assert.match(main, /installDeviceShutdown\(\(\) => deviceRoutes\.closeAll\(\)\)/);
  assert.ok(main.indexOf("installDeviceShutdown(") < main.indexOf("server.listen("), "installed before the server listens");
});

test("H1 r2: a real SIGTERM during stream startup and during a live stream tears the device down before the process dies", async () => {
  for (const phase of ["startup", "live"]) {
    const child = spawnChild(process.execPath, [new URL("./fixtures/device-shutdown-child.mjs", import.meta.url).pathname, JSON.stringify(phase === "startup" ? { spawn: 400 } : {})], { stdio: ["ignore", "pipe", "pipe"] });
    const events = [];
    let buf = "";
    const seen = new EventEmitter();
    child.stdout.setEncoding("utf8").on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); events.push(m); seen.emit("ev", m); } });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
    const waitEv = (name) => new Promise((res, rej) => { const hit = events.find((e) => e.ev === name); if (hit) return res(hit); const t = setTimeout(() => rej(new Error(`no ${name}; got ${JSON.stringify(events)} ${stderr}`)), 5000); seen.on("ev", (e) => { if (e.ev === name) { clearTimeout(t); res(e); } }); });
    const { port } = await waitEv("listening");
    const c = await openStream(port);
    if (phase === "live") await c.next((m) => m.t === "config");
    else await tick(60); // the lease's spawn step is still pending
    child.kill("SIGTERM");
    const done = await waitEv("closeAll-done");
    const { signal } = await exited;
    assert.equal(signal, "SIGTERM", `${phase}: the process still dies by SIGTERM (${stderr})`);
    assert.deepEqual(done.results.map((r) => r.ok), [true], phase);
    assert.deepEqual([done.servers, done.forwards, done.sessions], [0, 0, 0], `${phase}: nothing left on the device host`);
    const names = events.map((e) => e.ev);
    assert.ok(names.includes("spawned") && names.includes("server-stopped"), `${phase}: ${names}`);
    assert.ok(names.indexOf("server-stopped") < names.indexOf("closeAll-done"));
    if (phase === "live") assert.ok(names.includes("forward-removed"));
    c.close();
  }
});

// ---- round 3 (Sol P3 r3) -------------------------------------------------------------------------------------------
const srvOf = (host) => [...host.servers][0];

test("M3 r3: rotation mid-touch, then handoff: the touch-up is built for the NEW size, so scrcpy applies it and retires the slot", async () => {
  for (const how of ["release", "disconnect"]) {
    const host = fakeHost();
    const { port } = await start({ host });
    const a = await openStream(port), b = await openStream(port);
    await a.next((m) => m.t === "config");
    a.send({ t: "touch", a: "down", p: 1, x: 0.9, y: 0.9 });
    await until(() => srvOf(host).pointers.has(1));
    a.send({ t: "rotate" });
    await b.next((m) => m.t === "config" && m.width === 256 && m.height === 144);
    if (how === "release") a.send({ t: "release" }); else a.close();
    await b.next((m) => m.t === "controller" && m.held === false);
    await until(() => touches(host).length === 2);
    const up = touches(host).at(-1);
    assert.deepEqual([up.action, up.pointerId, up.width, up.height, up.ignored], [1, 1, 256, 144, undefined], how);
    assert.ok(up.x >= 0 && up.x <= 255 && up.y >= 0 && up.y <= 143, `${how}: in frame (${up.x},${up.y})`);
    assert.equal(srvOf(host).pointers.size, 0, `${how}: the finger slot is retired on the device`);
    if (how === "release") a.close();
    b.close();
  }
});

test("M3 r3: a device-side rotation while a tap's up (or swipe) is still queued: the queued touches are re-targeted, none ignored", async () => {
  const host = fakeHost();
  const { port } = await start({ host });
  const a = await openStream(port);
  await a.next((m) => m.t === "config");
  a.send({ t: "tap", x: 0.5, y: 0.5 }); // down now, up 40 ms later
  await until(() => touches(host).length === 1);
  srvOf(host).rotate(); // the device rotates on its own (auto-rotate), between the down and the up
  await a.next((m) => m.t === "config" && m.width === 256);
  await until(() => touches(host).length === 2);
  assert.deepEqual(touches(host).map((t) => [t.action, t.width, t.height, t.ignored]), [[0, 144, 256, undefined], [1, 256, 144, undefined]]);
  assert.equal(srvOf(host).pointers.size, 0);
  a.send({ t: "swipe", x1: 0.1, y1: 0.1, x2: 0.9, y2: 0.9, ms: 600 });
  await until(() => touches(host).length >= 5);
  srvOf(host).rotate(); // back to portrait mid-swipe
  await until(() => touches(host).at(-1).action === 1, 3000);
  assert.deepEqual(touches(host).filter((t) => t.ignored), [], "no touch was built for a stale size");
  assert.equal(srvOf(host).pointers.size, 0);
  a.close();
});

// ---- idea-2868 L2: StreamLease routes (docs/PLAN_PHONE_STREAM_LEASE_1224.md RP2, RP3, RP5) -------------------------
const reset = (port, id = ID, headers = LOCAL, method = "POST") => http(port, method, `${DEVICE_PREFIX}${id}/reset`, headers);
/** Opens a stream on `id`, then makes every stop attempt fail and closes it: the lease ends `stuck`, the session is dropped. */
async function makeStuck(port, host, routes, id = ID) {
  const a = await openStream(port, id);
  await a.next((m) => m.t === "config");
  host.fail.stop = 1000;
  a.close();
  await until(() => host.leaseState(id) === "stuck");
  await tick(20); // the session settles a few microtasks after its lease ends stuck
  host.fail.stop = 0;
}

test("RP3 /reset matrix: GET 405, bad id 404, none/starting/active/closed 409 LEASE_NOT_STUCK with the state", async () => {
  const delays = {};
  const host = fakeHost({ delays });
  const { port, routes } = await start({ host });
  assert.equal((await reset(port, ID, LOCAL, "GET")).status, 405);
  assert.equal((await reset(port, ID, LOCAL, "PUT")).status, 405);
  for (const bad of ["dev_ab", "nodev_fakeemulator01", "dev_bad%2Fid1"]) assert.equal((await reset(port, bad)).status, 404, bad);
  const none = await reset(port);
  assert.deepEqual([none.status, none.body.code, none.body.state], [409, "LEASE_NOT_STUCK", "none"]);
  delays.spawn = 300;
  const s = await openStream(port);
  await until(() => host.leaseState(ID) === "starting");
  const starting = await reset(port);
  assert.deepEqual([starting.status, starting.body.state], [409, "starting"]);
  delays.spawn = 0;
  await s.next((m) => m.t === "config");
  const active = await reset(port);
  assert.deepEqual([active.status, active.body.state], [409, "active"]);
  s.close();
  await until(() => routes.sessions.size === 0);
  const closed = await reset(port); // a closed lease is deleted from the host: it reads none
  assert.deepEqual([closed.status, closed.body.state], [409, "none"]);
  assert.equal(host.calls.retryLeaseStop, 4, "only the 4 valid POSTs reached the host (405 and 404 never ask it)");
});

test("RP3 /reset while stopping joins the in-flight stop pass: its 200 when it closes, its 503 when it ends stuck", async () => {
  const delays = {};
  const host = fakeHost({ delays, leaseRetryMs: [80, 80, 80] });
  const { port, routes } = await start({ host });
  // closes: the pass is slowed after the server stop, /reset joins it (no second pass)
  delays.stop = 250;
  let a = await openStream(port);
  await a.next((m) => m.t === "config");
  a.close();
  await until(() => host.leaseState(ID) === "stopping");
  let passes = host.calls.stopPasses;
  const ok = await reset(port);
  assert.deepEqual([ok.status, ok.body], [200, { state: "closed" }]);
  assert.equal(host.calls.stopPasses - passes, 0, "joined the in-flight pass, started none");
  assert.equal(host.leaseState(ID), "none");
  await until(() => routes.sessions.size === 0);
  // ends stuck: every attempt of the in-flight pass fails, /reset returns that pass's 503
  delays.stop = 0;
  a = await openStream(port);
  await a.next((m) => m.t === "config");
  host.fail.stop = 4; // exactly the pass's 1 + 3 attempts
  a.close();
  await until(() => host.leaseState(ID) === "stopping");
  passes = host.calls.stopPasses;
  const bad = await reset(port);
  assert.deepEqual([bad.status, bad.body.code], [503, "TEARDOWN_FAILED"]);
  assert.ok(bad.body.held.includes("server"), JSON.stringify(bad.body));
  assert.equal(host.calls.stopPasses - passes, 0, "joined, started none");
  assert.equal(host.leaseState(ID), "stuck");
  const fixed = await reset(port); // fresh pass from stuck, fail counter used up
  assert.deepEqual([fixed.status, fixed.body.state], [200, "closed"]);
  assert.equal(host.servers.size, 0);
});

test("RP3 stuck locks only its device: 503 TEARDOWN_FAILED on /session and /stream, maxStreams excludes it so another device streams, /reset frees it", async () => {
  const host = fakeHost();
  const { port, routes } = await start({ host }); // maxStreams = 1
  const spare = await session(port, ID); // minted before the failure
  await makeStuck(port, host, routes);
  const m = await http(port, "POST", `${DEVICE_PREFIX}${ID}/session`, LOCAL);
  assert.deepEqual([m.status, m.body.code], [503, "TEARDOWN_FAILED"]);
  assert.match(m.body.error, /\/reset retries/);
  const up = await wsConnect(port, `${DEVICE_PREFIX}${ID}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${spare}`], headers: LOCAL });
  assert.equal(up.status, 503);
  assert.equal(JSON.parse(up.body).code, "TEARDOWN_FAILED");
  // the other device is not locked and the stuck lease takes no stream slot
  const t2 = await session(port, ID2);
  const b = await wsConnect(port, `${DEVICE_PREFIX}${ID2}/stream`, { protocols: [WS_PROTOCOL, `vs-token.${t2}`], headers: LOCAL });
  assert.equal(b.status, 101, `another device streams while ${ID} is stuck (maxStreams 1): ${b.body}`);
  await b.next((x) => x.t === "config");
  assert.deepEqual([...routes.sessions.keys()], [ID2], "the stuck session left the stream slots");
  b.close();
  await until(() => routes.sessions.size === 0 && host.leaseState(ID2) === "none");
  assert.equal(host.leaseState(ID), "stuck", "a stream on another device does not touch it");
  const r = await reset(port);
  assert.deepEqual([r.status, r.body.state], [200, "closed"]);
  assert.deepEqual([host.leaseState(ID), host.servers.size, host.forwards.size], ["none", 0, 0]);
  const c = await openStream(port, ID);
  await c.next((x) => x.t === "config");
  c.close();
  await until(() => routes.sessions.size === 0);
});

test("RP2 double /reset from stuck is single-flight: ONE fresh stop pass, both callers get its answer (200 and 503)", async () => {
  const delays = {};
  const host = fakeHost({ delays, leaseRetryMs: [60, 60, 60] });
  const { port, routes } = await start({ host });
  await makeStuck(port, host, routes);
  // still stuck after the pass: both get its 503
  host.fail.stop = 4;
  let passes = host.calls.stopPasses;
  let rs = await Promise.all([reset(port), reset(port)]);
  assert.deepEqual(rs.map((r) => [r.status, r.body.code]), [[503, "TEARDOWN_FAILED"], [503, "TEARDOWN_FAILED"]]);
  assert.equal(host.calls.stopPasses - passes, 1, "one shared pass");
  assert.equal(host.leaseState(ID), "stuck");
  // confirmed: both get its 200
  delays.stop = 150;
  passes = host.calls.stopPasses;
  rs = await Promise.all([reset(port), reset(port)]);
  assert.deepEqual(rs.map((r) => [r.status, r.body.state]), [[200, "closed"], [200, "closed"]]);
  assert.equal(host.calls.stopPasses - passes, 1, "one shared pass");
  assert.equal(host.servers.size, 0);
});

test("RP3 /reset auth: relay, agent headers and non-owner devices are refused before the host is asked; unauthenticated 401; owner device 200", async () => {
  const host = fakeHost();
  const { port, routes } = await start({ host });
  await makeStuck(port, host, routes);
  const { port: relayPort } = await start({ host, routes: { auth: { ...defaultAuth, isRelayRequest: () => true } } });
  const asked = host.calls.retryLeaseStop;
  const r1 = await reset(relayPort);
  assert.deepEqual([r1.status, r1.body.error], [403, "device control is not available over the relay"]);
  assert.equal(normalizeRelayTarget("POST", `${DEVICE_PREFIX}${ID}/reset`), null, "the E5 relay denylist drops it before it reaches the server");
  for (const h of [{ "x-vs-agent-id": "rn-x", "x-vs-agent-token": "t" }, { "x-vs-agent-token": "t" }]) {
    assert.equal((await reset(port, ID, { ...LOCAL, ...h })).status, 403, JSON.stringify(h));
  }
  const tester = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["squad-a"] }) });
  const playtest = await auth.redeemPairCode({ rawCode: auth.createPairCode(undefined, null, { role: "owner-playtest" }) });
  for (const d of [tester, playtest]) assert.equal((await reset(port, ID, { "x-vs-device-token": d.token })).status, 403);
  assert.equal((await reset(port, ID, {})).status, 401);
  assert.equal((await reset(port, ID, { ...LOCAL, origin: "http://evil.example" })).status, 403, "cross-site");
  assert.equal(host.calls.retryLeaseStop, asked, "no refused request reached retryLeaseStop");
  assert.equal(host.leaseState(ID), "stuck");
  const owner = await auth.redeemPairCode({ rawCode: auth.createPairCode() });
  const ok = await reset(port, ID, { "x-vs-device-token": owner.token });
  assert.deepEqual([ok.status, ok.body.state], [200, "closed"]);
});

test("L2 closeAll: ends sessions, then shuts down only hosts getHost() returned (a restart never touches an unused host)", async () => {
  const host = fakeHost();
  let handed = 0;
  const routes = createDeviceRoutes({ getHost: () => { handed++; return host; }, pingMs: 0 });
  assert.deepEqual(await routes.closeAll(), []);
  assert.deepEqual([handed, host.calls.shutdown], [0, 0], "never opened: no shutdown, no adb kill-server");
  // a stuck lease the session already dropped is reported per device from shutdown()'s SHUTDOWN_UNCONFIRMED .stuck
  const { port, routes: r2 } = await start({ host });
  await makeStuck(port, host, r2);
  host.fail.stop = 1000;
  const res = await r2.closeAll();
  assert.deepEqual(res.map((x) => [x.id, x.ok, x.error?.code]), [[ID, false, "SHUTDOWN_UNCONFIRMED"]]);
  assert.equal(host.calls.shutdown, 1);
  host.fail.stop = 0;
  assert.deepEqual(await r2.closeAll(), [], "a later shutdown retries the stuck lease and succeeds");
  assert.equal(host.leaseState(ID), "none");
});

test("RP5 installDeviceShutdown logs SHUTDOWN_UNCONFIRMED per device and still re-raises (unit: results and a .stuck rejection)", async () => {
  const proc = new FakeProc(), log = quietLog();
  const e = Object.assign(new Error("stream teardown unconfirmed"), { code: "SHUTDOWN_UNCONFIRMED", stuck: [ID] });
  installDeviceShutdown(async () => [{ id: ID, ok: false, error: e }, { id: ID2, ok: true }], { proc, log, timeoutMs: 5000 });
  proc.emit("SIGTERM");
  await until(() => proc.killed.length === 1);
  assert.deepEqual(proc.killed, [[4242, "SIGTERM"]]);
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], new RegExp(`SHUTDOWN_UNCONFIRMED device ${ID} teardown NOT confirmed`));
  const p2 = new FakeProc(), l2 = quietLog();
  installDeviceShutdown(() => Promise.reject(Object.assign(new Error("x"), { code: "SHUTDOWN_UNCONFIRMED", stuck: [ID, ID2] })), { proc: p2, log: l2, timeoutMs: 5000 });
  p2.emit("SIGHUP");
  await until(() => p2.killed.length === 1);
  assert.deepEqual(p2.killed, [[4242, "SIGHUP"]]);
  assert.equal(l2.lines.length, 2);
  assert.match(l2.lines[1], new RegExp(`SHUTDOWN_UNCONFIRMED device ${ID2}`));
});

test("RP5 a real SIGTERM with a stuck lease: SHUTDOWN_UNCONFIRMED is logged, adb kill-server is skipped, and the process still dies by SIGTERM", async () => {
  const child = spawnChild(process.execPath, [new URL("./fixtures/device-shutdown-child.mjs", import.meta.url).pathname, JSON.stringify({ failStop: 1000 })], { stdio: ["ignore", "pipe", "pipe"] });
  const events = [];
  let buf = "", stderr = "";
  const seen = new EventEmitter();
  child.stdout.setEncoding("utf8").on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); events.push(m); seen.emit("ev", m); } });
  child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
  const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  const waitEv = (name) => new Promise((res, rej) => { const hit = events.find((e) => e.ev === name); if (hit) return res(hit); const t = setTimeout(() => rej(new Error(`no ${name}; got ${JSON.stringify(events)} ${stderr}`)), 5000); seen.on("ev", (e) => { if (e.ev === name) { clearTimeout(t); res(e); } }); });
  const { port } = await waitEv("listening");
  const c = await openStream(port);
  await c.next((m) => m.t === "config");
  child.kill("SIGTERM");
  const done = await waitEv("closeAll-done");
  const { code, signal } = await exited;
  assert.deepEqual([code, signal], [null, "SIGTERM"], `the process still dies by SIGTERM (${stderr})`);
  assert.deepEqual(done.results, [{ id: ID, ok: false, code: "SHUTDOWN_UNCONFIRMED" }]);
  assert.equal(done.lease, "stuck");
  const names = events.map((e) => e.ev);
  assert.ok(names.includes("lease-stuck") && names.includes("shutdown"), String(names));
  assert.ok(!names.includes("adb-killed"), "kill-server skipped while a lease is stuck");
  assert.match(stderr, new RegExp(`SHUTDOWN_UNCONFIRMED device ${ID} teardown NOT confirmed`));
  c.close();
});
