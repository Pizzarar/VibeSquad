// E5-R1 standalone zero-knowledge relay (server/relay-server.mjs): real sockets on 127.0.0.1, real createRelayHost
// (server/relay-tunnel.mjs) and the real TS client (src/remoteRelayTransport.ts). Run: node --test test/relay-server.test.mjs
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectRelay } from "../src/remoteRelayTransport.ts";
import {
  clientIp,
  createRelayServer,
  CSP,
  MAX_WIRE_CHARS,
  relayConfigFromEnv,
  resolveStaticTarget,
  selfCertifyingHostId as relaySelfId,
  verifyHostAuth,
} from "../server/relay-server.mjs";
import { answerHostChallenge, createRelayHost, loadOrCreateHostKeypair, selfCertifyingHostId } from "../server/relay-tunnel.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "vs-relay-srv-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const hostKey = loadOrCreateHostKeypair(join(tmp, "k", "host-keypair.json"));
const otherKey = loadOrCreateHostKeypair(join(tmp, "k2", "host-keypair.json"));
const HOST_ID = selfCertifyingHostId(hostKey.publicRaw);
const OTHER_ID = selfCertifyingHostId(otherKey.publicRaw);
const PLAN_CSP =
  "default-src 'self'; connect-src 'self' wss:; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";

// static dir: index + one hashed asset; a secret beside it and one outside it, plus a symlink escaping assets/
const STATIC = join(tmp, "dist-remote");
mkdirSync(join(STATIC, "assets"), { recursive: true });
writeFileSync(join(STATIC, "index.html"), "<!doctype html><title>VS relay</title>");
writeFileSync(join(STATIC, "assets", "app-abc123.js"), "console.log('app')");
writeFileSync(join(STATIC, "secret.txt"), "TOPSECRET-inside");
// what vite copies from public/ into dist-remote/: fonts/, the icon, the manifest, sw.js and other top-level pages
mkdirSync(join(STATIC, "fonts"), { recursive: true });
writeFileSync(join(STATIC, "fonts", "ibm-plex-mono-400.woff2"), "wOF2-font");
writeFileSync(join(STATIC, "vibesquad.ico"), "ICO");
writeFileSync(join(STATIC, "manifest.webmanifest"), '{"name":"VibeSquad"}');
writeFileSync(join(STATIC, "sw.js"), "self.addEventListener('fetch', () => {})");
writeFileSync(join(STATIC, "how-it-works.html"), "<p>public page</p>");
// public/ images the remote app loads by absolute path: root icons, ui/ (nested u3/, busts/) and office/ art
writeFileSync(join(STATIC, "vibesquad-192.png"), "PNG-192");
writeFileSync(join(STATIC, "vibesquad-512.png"), "PNG-512");
mkdirSync(join(STATIC, "ui", "u3"), { recursive: true });
mkdirSync(join(STATIC, "office"), { recursive: true });
writeFileSync(join(STATIC, "ui", "bayer-dark.png"), "PNG-bayer");
writeFileSync(join(STATIC, "ui", "u3", "panel-frame-dark.png"), "PNG-u3");
writeFileSync(join(STATIC, "ui", "u3", "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
writeFileSync(join(STATIC, "ui", "u3", "evil.js"), "alert('ui-js')");
writeFileSync(join(STATIC, "ui", "u3", "kit.json"), '{"kit":1}');
writeFileSync(join(STATIC, "ui", "page.html"), "<p>ui page</p>");
writeFileSync(join(STATIC, "ui", ".hidden.png"), "PNG-hidden");
writeFileSync(join(STATIC, "office", "floor-dark.png"), "PNG-floor");
writeFileSync(join(STATIC, "office", "evil.js"), "alert('office-js')");
writeFileSync(join(tmp, "secret.txt"), "TOPSECRET-outside");
let symlinked = true;
try {
  symlinkSync(join(tmp, "secret.txt"), join(STATIC, "assets", "link.js"));
  symlinkSync(join(tmp, "secret.txt"), join(STATIC, "fonts", "link.woff2"));
  symlinkSync(join(tmp, "secret.txt"), join(STATIC, "ui", "u3", "link.png"));
} catch {
  symlinked = false; // Windows without symlink rights
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
async function startRelay(over = {}) {
  const events = [];
  const relay = createRelayServer({ port: 0, staticDir: STATIC, onEvent: (e) => events.push(e), ...over });
  servers.push(relay);
  const addr = await relay.listen();
  return { relay, port: addr.port, addr, events };
}

// Funnel stand-in: the client dials wss://<forge>.ts.net/ws, Funnel terminates TLS and proxies to the loopback relay.
const viaFunnel = (port) =>
  class extends globalThis.WebSocket {
    constructor(url) {
      const u = new URL(url);
      super(`ws://127.0.0.1:${port}${u.pathname}${u.search}`);
    }
  };

function startHost(port, over = {}) {
  const events = [];
  const host = createRelayHost({
    endpoint: `ws://127.0.0.1:${port}/`,
    hostId: HOST_ID,
    hostKey,
    WebSocketImpl: globalThis.WebSocket,
    onEvent: (e) => events.push(e),
    backoff: { base: 60_000 },
    redeem: async ({ code }) => (code === "123456" ? { deviceId: "dev-1", token: "tok-SECRET-1" } : null),
    authenticate: async (t) => (t === "tok-SECRET-1" ? { deviceId: "dev-1" } : null),
    handleHttp: async (req) => ({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from(`echo:${req.method}:${req.path}:${req.body}`) }),
    openWs: async ({ send }) => ({ message: (d) => send(`ws-echo:${d}`, false), close() {} }),
    ...over,
  });
  host.start();
  return { host, events };
}
const connectClient = (port) =>
  connectRelay({ endpoint: "wss://forge.example.ts.net/ws", hostId: HOST_ID, hostPubKey: hostKey.pubB64, WebSocketImpl: viaFunnel(port), timeoutMs: 5000 });

// ---- raw RFC 6455 test client (lets a test send exactly the bytes it wants and set X-Forwarded-For) -------------------

function maskFrame(opcode, payload, { fin = true, len = payload.length, masked = true } = {}) {
  let head;
  if (len < 126) head = Buffer.from([0, len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = (fin ? 0x80 : 0) | opcode;
  if (!masked) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const mask = randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

function wrap(socket, head) {
  const w = { socket, msgs: [], closeCode: null, ended: false, pings: 0, pongs: 0 };
  let buf = Buffer.alloc(0);
  const onData = (c) => {
    buf = Buffer.concat([buf, c]);
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) return;
      const op = buf[0] & 0xf;
      const p = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      if (op === 1) w.msgs.push(JSON.parse(p.toString("utf8")));
      else if (op === 8) w.closeCode = p.length >= 2 ? p.readUInt16BE(0) : 1005;
      else if (op === 9) {
        w.pings++;
        if (!socket.destroyed) socket.write(maskFrame(10, Buffer.from(p))); // auto-pong, like a browser
      }
      else if (op === 10) w.pongs++;
    }
  };
  if (head?.length) onData(head);
  socket.on("data", onData);
  socket.on("close", () => (w.ended = true));
  socket.on("error", () => {});
  w.send = (obj) => socket.write(maskFrame(1, Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj))));
  w.close = () => socket.destroy();
  w.next = async (pred = () => true, what = "frame") => {
    let found;
    await until(() => (found = w.msgs.find(pred)), 5000, what);
    return found;
  };
  return w;
}

function rawUpgrade(port, { hostId = HOST_ID, role = "client", query, xff, headers = {} } = {}) {
  const path = query ?? `/ws?hostId=${encodeURIComponent(hostId)}&role=${role}`;
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        ...(xff ? { "X-Forwarded-For": xff } : {}),
        ...headers,
      },
    });
    req.on("upgrade", (res, socket, head) => resolve({ status: 101, ws: wrap(socket, head), headers: res.headers }));
    req.on("response", (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A raw role=host socket that really holds the key (answers the challenge with answerHostChallenge). */
async function rawHost(port, key = hostKey, hostId = HOST_ID) {
  const r = await rawUpgrade(port, { hostId, role: "host" });
  assert.equal(r.status, 101);
  const ch = await r.ws.next((m) => m.t === "host-challenge", "host-challenge");
  r.ws.send(answerHostChallenge({ hostKey: key, hostId, challenge: ch }));
  await r.ws.next((m) => m.t === "host-ok", "host-ok");
  return r.ws;
}

function http(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------------------------------------------------

describe("bind + CLI", () => {
  test("listens on 127.0.0.1 only; non-loopback binds are refused; env config", async () => {
    const { addr } = await startRelay();
    assert.equal(addr.host, "127.0.0.1");
    for (const host of ["0.0.0.0", "::", "192.168.1.10", ""]) assert.throws(() => createRelayServer({ host, port: 0 }), /loopback only/);
    assert.deepEqual(relayConfigFromEnv({}), { port: 4185, host: "127.0.0.1", allowedHostId: "", staticDir: undefined, trustProxy: true });
    const c = relayConfigFromEnv({ VS_RELAY_PORT: "5000", VS_RELAY_ALLOWED_HOST_ID: HOST_ID, VS_RELAY_STATIC_DIR: STATIC, VS_RELAY_TRUST_PROXY: "0" });
    assert.equal(c.port, 5000);
    assert.equal(c.allowedHostId, HOST_ID);
    assert.equal(c.staticDir, STATIC);
    assert.equal(c.trustProxy, false);
    assert.throws(() => relayConfigFromEnv({ VS_RELAY_PORT: "nope" }));
    assert.throws(() => createRelayServer({ allowedHostId: "bad id!" }));
  });

  test("CLI entrypoint reads VS_RELAY_* and binds loopback; VS_RELAY_HOST=0.0.0.0 exits non-zero", async () => {
    const run = (env) => {
      const child = spawn(process.execPath, [join(ROOT, "server", "relay-server.mjs")], {
        env: { PATH: process.env.PATH, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      const exited = new Promise((r) => child.on("exit", (code) => r(code)));
      return { child, out: () => out, exited };
    };
    const ok = run({ VS_RELAY_PORT: "0", VS_RELAY_STATIC_DIR: STATIC, VS_RELAY_ALLOWED_HOST_ID: HOST_ID });
    await until(() => /listening on/.test(ok.out()), 10_000, "CLI listening line");
    assert.match(ok.out(), /listening on http:\/\/127\.0\.0\.1:\d+ \(allowlist on, trustProxy on\)/);
    ok.child.kill("SIGTERM");
    await ok.exited;
    const bad = run({ VS_RELAY_PORT: "0", VS_RELAY_HOST: "0.0.0.0" });
    assert.notEqual(await bad.exited, 0);
    assert.match(bad.out(), /loopback only/);
  });

  test("zero-knowledge by construction: node built-ins only, no host-side module, no home dir, never logs payloads", () => {
    const src = readFileSync(join(ROOT, "server", "relay-server.mjs"), "utf8");
    const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    assert.deepEqual(imports.sort(), ["node:crypto", "node:fs", "node:http", "node:net", "node:path", "node:url"]);
    const code = src
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
      .join("\n");
    for (const bad of ["homedir", "node:os", "child_process", "fetch(", ".vibesquad", "host-keypair", "devices.json", "local-token"]) {
      assert.ok(!code.includes(bad), `relay-server.mjs must not reference ${bad}`);
    }
    // the only console output is the CLI logger, which prints event type/role/status/reason, never b, query or ip
    assert.equal((code.match(/console\.log/g) ?? []).length, 2);
    assert.equal(relaySelfId(hostKey.publicRaw), HOST_ID, "local selfCertifyingHostId agrees with the tunnel's");
  });
});

describe("E2EE round trip through relay-server.mjs", () => {
  test("real createRelayHost proves the key, real TS client redeems, fetches and streams; framing matches fake-relay", async () => {
    const { relay, port, events } = await startRelay({ allowedHostId: HOST_ID });
    const { host, events: hostEvents } = startHost(port);
    await until(() => host.status().relayAuth === "ok" && relay.hasActiveHost(HOST_ID), 5000, "host-ok");
    assert.ok(hostEvents.some((e) => e.type === "relay-host-auth-sent"));
    const c = await connectClient(port);
    await assert.rejects(c.redeem("000000"));
    assert.deepEqual(await c.redeem("123456", "Work PC"), { deviceId: "dev-1", token: "tok-SECRET-1" });
    const res = await c.fetch("/api/echo?q=1", { method: "POST", body: "hello" });
    assert.equal(await res.text(), "echo:POST:/api/echo?q=1:hello");
    const ws = await c.openWebSocket("/ws");
    const got = new Promise((r) => (ws.onmessage = (e) => r(e.data)));
    ws.send("hi");
    assert.equal(await got, "ws-echo:hi");
    // a second, token-authenticated client in parallel
    const c2 = await connectClient(port);
    assert.deepEqual(await c2.authenticate("tok-SECRET-1"), { deviceId: "dev-1" });
    assert.equal((await c2.fetch("/api/two")).status, 200);
    assert.equal(relay.stats().clients, 2);
    // client close reaches the host as {t:"close",cid}
    c.close();
    await until(() => host.status().sessions === 1, 5000, "host saw the close");
    // events never carry payloads, ids, ips or tokens
    const flat = JSON.stringify(events);
    for (const s of ["tok-SECRET-1", "123456", "hello", HOST_ID, "127.0.0.1"]) assert.ok(!flat.includes(s), `event log leaked ${s}`);
    c2.close();
    host.stop();
    await until(() => relay.stats().sockets === 0, 5000, "all sockets released");
  });

  test("raw framing contract: open/msg/close to host, msg/close to client, no echo of host-initiated closes", async () => {
    const { relay, port } = await startRelay();
    const h = await rawHost(port);
    const cl = (await rawUpgrade(port)).ws;
    const open = await h.next((m) => m.t === "open", "open");
    assert.deepEqual(Object.keys(open).sort(), ["cid", "t"]);
    const big = "A".repeat(MAX_WIRE_CHARS - 64);
    cl.send({ t: "msg", b: big });
    const fwd = await h.next((m) => m.t === "msg", "c2h msg");
    assert.deepEqual(fwd, { t: "msg", cid: open.cid, b: big }, "just-under-cap frame is forwarded intact");
    h.send({ t: "msg", cid: open.cid, b: "QUJD" });
    assert.deepEqual(await cl.next((m) => m.t === "msg", "h2c msg"), { t: "msg", b: "QUJD" });
    h.send({ t: "msg", cid: "not-a-cid", b: "QUJD" }); // unknown cid: dropped
    h.send({ t: "close", cid: open.cid });
    await cl.next((m) => m.t === "close", "client close");
    await until(() => cl.closeCode === 1000, 5000, "client closed 1000");
    await sleep(50);
    assert.equal(h.msgs.filter((m) => m.t === "close").length, 0, "host-initiated close is not echoed back");
    // client-initiated close reaches the host
    const cl2 = (await rawUpgrade(port)).ws;
    const open2 = await h.next((m) => m.t === "open" && m.cid !== open.cid, "open 2");
    cl2.send({ t: "close" });
    assert.deepEqual(await h.next((m) => m.t === "close", "c2h close"), { t: "close", cid: open2.cid });
    // malformed client frames close 1008, binary 1003, unmasked 1002
    for (const [bytes, code] of [
      [maskFrame(1, Buffer.from("{not json")), 1008],
      [maskFrame(1, Buffer.from(JSON.stringify({ t: "msg", b: "not base64!" }))), 1008],
      [maskFrame(2, Buffer.from([1, 2, 3])), 1003],
      [maskFrame(1, Buffer.from("{}"), { masked: false }), 1002],
    ]) {
      const x = (await rawUpgrade(port)).ws;
      x.socket.write(bytes);
      await until(() => x.closeCode === code, 5000, `close ${code}`);
    }
    // host going away closes its clients with {t:"close"}
    const cl3 = (await rawUpgrade(port)).ws;
    await h.next((m) => m.t === "open" && m.cid !== open.cid && m.cid !== open2.cid, "open 3");
    h.close();
    await cl3.next((m) => m.t === "close", "client told host is gone");
    await until(() => cl3.ended, 5000, "client socket ended");
    assert.equal(relay.hasActiveHost(HOST_ID), false);
  });

  test("a client with no proven host gets {t:\"close\"} at once (1013), never a held socket", async () => {
    const { relay, port } = await startRelay();
    const r = await rawUpgrade(port);
    assert.equal(r.status, 101);
    await r.ws.next((m) => m.t === "close", "close");
    await until(() => r.ws.closeCode === 1013, 5000, "1013");
    await until(() => relay.stats().sockets === 0, 5000, "released");
  });
});

describe("role=host proof of possession (T16)", () => {
  test("squatters (no key, wrong key, silence, junk) are rejected 1008 and never displace the live host", async () => {
    const { relay, port, events } = await startRelay({ hostAuthTimeoutMs: 300 });
    const { host, events: hostEvents } = startHost(port);
    await until(() => host.status().relayAuth === "ok", 5000, "host-ok");

    // 1. knows the public key only: right pub, forged proof
    const s1 = (await rawUpgrade(port, { role: "host" })).ws;
    const ch1 = await s1.next((m) => m.t === "host-challenge", "challenge");
    assert.equal(Buffer.from(ch1.pub, "base64").length, 32);
    assert.equal(Buffer.from(ch1.nonce, "base64").length, 32);
    s1.send({ t: "host-auth", pub: hostKey.pubB64, proof: randomBytes(32).toString("base64") });
    await until(() => s1.closeCode === 1008, 5000, "s1 1008");
    assert.ok(!s1.msgs.some((m) => m.t === "host-ok"));
    // 2. a real key and a valid proof, but for a different key than this hostId names
    const s2 = (await rawUpgrade(port, { role: "host" })).ws;
    const ch2 = await s2.next((m) => m.t === "host-challenge", "challenge");
    s2.send(answerHostChallenge({ hostKey: otherKey, hostId: OTHER_ID, challenge: ch2 }));
    await until(() => s2.closeCode === 1008, 5000, "s2 1008");
    // 3. replays a proof from another socket's challenge
    const s3 = (await rawUpgrade(port, { role: "host" })).ws;
    await s3.next((m) => m.t === "host-challenge", "challenge");
    s3.send(answerHostChallenge({ hostKey, hostId: HOST_ID, challenge: ch1 }));
    await until(() => s3.closeCode === 1008, 5000, "s3 replay 1008");
    // 4. a low-order (all-zero) key under the id that key self-certifies (so the all-zero DH check is what refuses it)
    const zero = Buffer.alloc(32);
    const s4 = (await rawUpgrade(port, { role: "host", hostId: relaySelfId(zero) })).ws;
    await s4.next((m) => m.t === "host-challenge", "challenge");
    s4.send({ t: "host-auth", pub: zero.toString("base64"), proof: randomBytes(32).toString("base64") });
    await until(() => s4.closeCode === 1008, 5000, "s4 1008");
    // 5. silence: 10 s in production, 300 ms here
    const s5 = (await rawUpgrade(port, { role: "host" })).ws;
    await until(() => s5.closeCode === 1008, 5000, "s5 auth timeout");
    // 6. routing frames before proving
    const s6 = (await rawUpgrade(port, { role: "host" })).ws;
    await s6.next((m) => m.t === "host-challenge", "challenge");
    s6.send({ t: "msg", cid: "x", b: "QUJD" });
    await until(() => s6.closeCode === 1008, 5000, "s6 1008");

    assert.equal(relay.hasActiveHost(HOST_ID), true);
    assert.equal(host.status().connected, true);
    assert.ok(!hostEvents.some((e) => e.type === "disconnected"), "live host never dropped");
    assert.ok(events.filter((e) => e.type === "host-auth-failed").length >= 5);
    assert.ok(events.some((e) => e.type === "host-auth-timeout"));
    const c = await connectClient(port);
    assert.deepEqual(await c.redeem("123456"), { deviceId: "dev-1", token: "tok-SECRET-1" });
    c.close();
    host.stop();
  });

  test("a prior host is replaced only by a valid proof; its clients are closed; the new host serves", async () => {
    const { relay, port, events } = await startRelay();
    const a = startHost(port);
    await until(() => a.host.status().relayAuth === "ok", 5000, "A ok");
    const c = await connectClient(port);
    await c.redeem("123456");
    let closed = null;
    c.onclose = (e) => (closed = e ?? true);
    const b = startHost(port, { handleHttp: async () => ({ status: 200, body: Buffer.from("from-B") }) });
    await until(() => b.host.status().relayAuth === "ok", 5000, "B ok");
    await until(() => a.events.some((e) => e.type === "disconnected"), 5000, "A dropped");
    a.host.stop(); // otherwise A re-proves after its backoff and takes the slot back (newest valid proof wins)
    await until(() => closed, 5000, "A's client closed");
    assert.ok(events.some((e) => e.type === "host-replaced"));
    assert.equal(relay.stats().hosts, 1);
    const c2 = await connectClient(port);
    await c2.redeem("123456");
    assert.equal(await (await c2.fetch("/api/x")).text(), "from-B");
    c2.close();
    b.host.stop();
  });

  test("verifyHostAuth: proof is bound to the hostId, the nonce and the relay ephemeral key", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const eph = generateKeyPairSync("x25519");
    const pub = Buffer.from(eph.publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
    const nonce = randomBytes(32);
    const frame = answerHostChallenge({ hostKey, hostId: HOST_ID, challenge: { pub, nonce: nonce.toString("base64") } });
    assert.equal(verifyHostAuth({ hostId: HOST_ID, ephPrivateKey: eph.privateKey, nonce, frame }), true);
    assert.equal(verifyHostAuth({ hostId: OTHER_ID, ephPrivateKey: eph.privateKey, nonce, frame }), false);
    assert.equal(verifyHostAuth({ hostId: HOST_ID, ephPrivateKey: eph.privateKey, nonce: randomBytes(32), frame }), false);
    assert.equal(verifyHostAuth({ hostId: HOST_ID, ephPrivateKey: generateKeyPairSync("x25519").privateKey, nonce, frame }), false);
    assert.equal(verifyHostAuth({ hostId: HOST_ID, ephPrivateKey: eph.privateKey, nonce, frame: { ...frame, proof: frame.proof.slice(0, -4) } }), false);
    assert.equal(verifyHostAuth({ hostId: HOST_ID, ephPrivateKey: eph.privateKey, nonce, frame: null }), false);
  });
});

describe("allowlist + caps (T8/T9)", () => {
  test("wrong hostId is rejected 403 for both roles under VS_RELAY_ALLOWED_HOST_ID; malformed queries 400", async () => {
    const { port } = await startRelay({ allowedHostId: HOST_ID });
    for (const role of ["host", "client"]) {
      const r = await rawUpgrade(port, { hostId: OTHER_ID, role });
      assert.equal(r.status, 403, role);
      assert.equal(r.headers["content-security-policy"], PLAN_CSP);
    }
    assert.equal((await rawUpgrade(port, { role: "client" })).status, 101, "the allowed id still connects");
    assert.equal((await rawUpgrade(port, { query: `/ws?hostId=${HOST_ID}&role=admin` })).status, 400);
    assert.equal((await rawUpgrade(port, { query: `/ws?hostId=${HOST_ID}&hostId=${OTHER_ID}&role=client` })).status, 400);
    assert.equal((await rawUpgrade(port, { query: `/ws?role=client` })).status, 400);
    assert.equal((await rawUpgrade(port, { query: `/elsewhere?hostId=${HOST_ID}&role=client` })).status, 404);
    assert.equal((await rawUpgrade(port, { headers: { "Sec-WebSocket-Version": "8" } })).status, 400);
  });

  test("per-IP concurrent cap (8) uses the rightmost non-loopback X-Forwarded-For hop; a forged left hop does not help", async () => {
    const { relay, port } = await startRelay();
    const { host } = startHost(port);
    await until(() => host.status().relayAuth === "ok", 5000, "host-ok");
    const open = [];
    for (let i = 0; i < 8; i++) {
      const r = await rawUpgrade(port, { xff: "203.0.113.7" });
      assert.equal(r.status, 101, `socket ${i}`);
      open.push(r.ws);
    }
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.7" })).status, 429);
    assert.equal((await rawUpgrade(port, { xff: "198.51.100.1, 203.0.113.7" })).status, 429, "forged left hop ignored");
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.7, 127.0.0.1" })).status, 429, "loopback hops skipped");
    const other = await rawUpgrade(port, { xff: "203.0.113.8" });
    assert.equal(other.status, 101, "another IP is unaffected");
    open[0].close();
    await until(() => relay.stats().clients === 8, 5000, "slot freed");
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.7" })).status, 101);
    host.stop();
  });

  test("per-IP rate cap (30/min) counts every attempt and rolls with the window", async () => {
    let clock = 1_000_000;
    const { port } = await startRelay({ now: () => clock });
    for (let i = 0; i < 30; i++) {
      const r = await rawUpgrade(port, { xff: "203.0.113.9", hostId: i % 2 ? HOST_ID : "", role: "client" }); // invalid ones count too
      assert.notEqual(r.status, 429, `attempt ${i}`);
      r.ws?.close();
    }
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.9" })).status, 429);
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.10" })).status, 101);
    clock += 60_001;
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.9" })).status, 101, "window rolled");
  });

  test("per-hostId client cap and the trustProxy switch", async () => {
    const { port } = await startRelay({ maxClientsPerHost: 2 });
    const h = await rawHost(port);
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.20" })).status, 101);
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.21" })).status, 101);
    assert.equal((await rawUpgrade(port, { xff: "203.0.113.22" })).status, 503);
    h.close();
    const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff ? { "x-forwarded-for": xff } : {} });
    assert.equal(clientIp(req("127.0.0.1", "1.2.3.4, 5.6.7.8"), true), "5.6.7.8");
    assert.equal(clientIp(req("127.0.0.1", "1.2.3.4, 5.6.7.8"), false), "127.0.0.1");
    assert.equal(clientIp(req("::ffff:127.0.0.1", "2001:db8::1"), true), "2001:db8::1");
    assert.equal(clientIp(req("10.0.0.5", "1.2.3.4"), true), "10.0.0.5", "XFF only trusted from a loopback peer");
    assert.equal(clientIp(req("127.0.0.1", "1.2.3.4, garbage"), true), "127.0.0.1", "malformed proxy hop never picks a bucket");
    assert.equal(clientIp(req("127.0.0.1"), true), "127.0.0.1");
  });

  test("oversize frames close 1009 from the header, before buffering or JSON.parse (client and host side)", async () => {
    const { relay, port } = await startRelay();
    const h = await rawHost(port);
    // a header announcing 2 GiB with no payload: closed at once, nothing buffered
    const c1 = (await rawUpgrade(port)).ws;
    c1.socket.write(maskFrame(1, Buffer.alloc(0), { len: 2 ** 31 }).subarray(0, 14));
    await until(() => c1.closeCode === 1009, 5000, "c1 1009");
    // one byte over the cap, not even JSON
    const c2 = (await rawUpgrade(port)).ws;
    c2.socket.write(maskFrame(1, Buffer.alloc(MAX_WIRE_CHARS + 1, 0x41)));
    await until(() => c2.closeCode === 1009, 5000, "c2 1009");
    // fragmented: each fragment small, the sum over the cap
    const c3 = (await rawUpgrade(port)).ws;
    const half = Buffer.alloc(Math.ceil(MAX_WIRE_CHARS / 2) + 1, 0x41);
    c3.socket.write(Buffer.concat([maskFrame(1, half, { fin: false }), maskFrame(0, half, { fin: false })]));
    await until(() => c3.closeCode === 1009, 5000, "c3 1009");
    // a browser-style WebSocket sees the 1009 close code
    const ws = new globalThis.WebSocket(`ws://127.0.0.1:${port}/ws?hostId=${HOST_ID}&role=client`);
    await new Promise((r) => ws.addEventListener("open", r));
    const code = new Promise((r) => ws.addEventListener("close", (e) => r(e.code)));
    ws.send("x".repeat(MAX_WIRE_CHARS + 1));
    assert.equal(await code, 1009);
    // the host side has the same cap
    h.socket.write(maskFrame(1, Buffer.alloc(MAX_WIRE_CHARS + 1, 0x41)));
    await until(() => h.closeCode === 1009, 5000, "host 1009");
    await until(() => relay.stats().sockets === 0, 5000, "released");
  });

  test("half-open sockets are dropped by the ping sweep; a live host (auto-pong) stays", async () => {
    const { relay, port, events } = await startRelay({ pingIntervalMs: 100 });
    const { host, events: hostEvents } = startHost(port);
    await until(() => host.status().relayAuth === "ok", 5000, "host-ok");
    const dead = (await rawUpgrade(port, { xff: "203.0.113.30" })).ws;
    dead.socket.pause(); // never reads, never pongs
    await until(() => events.some((e) => e.type === "idle-timeout"), 5000, "idle-timeout");
    await until(() => relay.stats().clients === 0, 5000, "half-open client dropped");
    await sleep(300);
    assert.equal(relay.hasActiveHost(HOST_ID), true);
    assert.ok(!hostEvents.some((e) => e.type === "disconnected"));
    host.stop();
  });
});

describe("Tier A R1 hardening (WsConn parser, backpressure, handshake, raw sockets)", () => {
  // R1 finding 1: 0-byte continuation frames passed the byte cap and grew the fragment list without bound.
  test("a fragmented message is capped at 128 frames, 0-byte continuations included; a message at the cap still delivers", async () => {
    const { relay, port } = await startRelay();
    const h = await rawHost(port);
    // 1 opening frame + 200 empty continuations: closed 1009 at frame 129, never accumulated
    const c1 = (await rawUpgrade(port)).ws;
    const flood = [maskFrame(1, Buffer.alloc(0), { fin: false })];
    for (let i = 0; i < 200; i++) flood.push(maskFrame(0, Buffer.alloc(0), { fin: false }));
    c1.socket.write(Buffer.concat(flood));
    await until(() => c1.closeCode === 1009, 5000, "c1 1009 too many fragments");
    // the same on the host socket (role=host has the same parser)
    const flood2 = [maskFrame(1, Buffer.alloc(0), { fin: false })];
    for (let i = 0; i < 200; i++) flood2.push(maskFrame(0, Buffer.alloc(0), { fin: false }));
    h.socket.write(Buffer.concat(flood2));
    await until(() => h.closeCode === 1009, 5000, "host 1009 too many fragments");
    await until(() => relay.stats().sockets === 0, 5000, "released");

    // exactly 128 frames (empty ones interleaved with a ping) is a legal message and arrives whole at the host
    const h2 = await rawHost(port);
    const c2 = (await rawUpgrade(port)).ws;
    const open = await h2.next((m) => m.t === "open", "open");
    const text = Buffer.from(JSON.stringify({ t: "msg", b: "QUJD" }));
    const frames = [maskFrame(1, text.subarray(0, 5), { fin: false })];
    for (let i = 0; i < 125; i++) frames.push(maskFrame(0, Buffer.alloc(0), { fin: false }));
    frames.push(maskFrame(9, Buffer.from("mid-message ping"))); // control frame between fragments (RFC 6455 §5.4)
    frames.push(maskFrame(0, text.subarray(5, 9), { fin: false }));
    frames.push(maskFrame(0, text.subarray(9)));
    assert.equal(frames.length, 129); // 128 data frames + the ping
    c2.socket.write(Buffer.concat(frames));
    const got = await h2.next((m) => m.t === "msg" && m.cid === open.cid, "reassembled msg");
    assert.equal(got.b, "QUJD");
    await until(() => c2.pongs === 1, 5000, "pong for the interleaved ping");
    assert.equal(c2.closeCode, null);
    h2.close();
  });

  test("a header and payload split into tiny TCP reads reassemble (7/16/64-bit lengths, masks across chunk edges)", async () => {
    const { port } = await startRelay();
    const h = await rawHost(port);
    const c = (await rawUpgrade(port)).ws;
    c.socket.setNoDelay(true);
    const open = await h.next((m) => m.t === "open", "open");
    for (const n of [4, 300, 70_000]) {
      const b = Buffer.alloc(n, "A").toString("base64");
      const frame = maskFrame(1, Buffer.from(JSON.stringify({ t: "msg", b })));
      for (let o = 0; o < frame.length; ) {
        const step = o < 16 ? 1 : 4093; // 1-byte header reads, then odd-sized payload reads
        c.socket.write(frame.subarray(o, o + step));
        o += step;
        await sleep(o < 16 ? 2 : 0);
      }
      const got = await h.next((m) => m.t === "msg" && m.cid === open.cid && m.b === b, `msg of ${n}`);
      assert.equal(got.b.length, b.length);
    }
    h.close();
  });

  // R1 finding 2: PONGs were written with no write-queue check, so a ping flood that never reads grew memory unbounded.
  test("a ping flood from a peer that never reads is terminated at the write backlog cap", async () => {
    const { relay, port, events } = await startRelay({ maxBufferedBytes: 64 * 1024 });
    await rawHost(port);
    const c = (await rawUpgrade(port)).ws;
    c.socket.pause(); // never reads: pongs pile up in the relay's write queue
    const batch = Buffer.concat(Array.from({ length: 2000 }, () => maskFrame(9, Buffer.alloc(125, 0x50))));
    for (let i = 0; i < 400 && !events.some((e) => e.type === "write-backpressure"); i++) {
      if (!c.socket.write(batch)) await new Promise((r) => c.socket.once("drain", r).once("close", r));
      if (c.socket.destroyed) break;
      await sleep(0);
    }
    await until(() => events.some((e) => e.type === "write-backpressure" && e.role === "client"), 10_000, "write-backpressure");
    await until(() => relay.stats().clients === 0, 5000, "flooder dropped");
    c.close();
  });

  test("a client that never sends a msg (pings only) is closed 1008 at the hello deadline; a real client is not", async () => {
    const { relay, port, events } = await startRelay({ clientHelloTimeoutMs: 300, pingIntervalMs: 100 });
    const h = await rawHost(port);
    const lurker = (await rawUpgrade(port, { xff: "203.0.113.40" })).ws;
    const timer = setInterval(() => lurker.socket.write(maskFrame(9, Buffer.from("hi"))), 50); // alive, but no msg
    const real = (await rawUpgrade(port, { xff: "203.0.113.41" })).ws;
    real.send({ t: "msg", b: "aGk=" }); // the E2EE handshake goes first in a real client
    await until(() => lurker.closeCode === 1008, 5000, "lurker 1008");
    clearInterval(timer);
    assert.ok(lurker.pongs > 0, "the lurker was answered while alive");
    assert.ok(events.some((e) => e.type === "client-hello-timeout"));
    await sleep(600); // well past the deadline, through several ping sweeps
    assert.equal(real.closeCode, null);
    assert.equal(relay.stats().clients, 1);
    h.close();
  });

  // R1 finding 3: RFC 6455 §4.2.1 requires the Upgrade token in Connection.
  test("the upgrade needs the Upgrade token in Connection (list form accepted)", async () => {
    const { relay, port } = await startRelay();
    // Node only emits 'upgrade' when Connection carries the token; without it the request is plain HTTP: 426, never 101
    assert.equal((await rawUpgrade(port, { headers: { Connection: "keep-alive" } })).status, 426);
    assert.equal((await rawUpgrade(port, { headers: { Connection: "keep-alive, Upgrade" } })).status, 101);
    // and onUpgrade itself rejects a request missing it, whoever emits the event
    const fake = (connection) => {
      const out = { text: "", destroyed: false };
      const socket = { on() {}, end: (s) => (out.text += s ?? ""), destroy: () => (out.destroyed = true), write: (s) => (out.text += s) };
      const headers = { upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64") };
      if (connection !== undefined) headers.connection = connection;
      relay.server.emit("upgrade", { method: "GET", url: `/ws?hostId=${HOST_ID}&role=client`, headers, socket: { remoteAddress: "127.0.0.1" } }, socket, Buffer.alloc(0));
      return out.text.split("\r\n", 1)[0];
    };
    assert.equal(fake(undefined), "HTTP/1.1 400 Bad Request");
    assert.equal(fake("keep-alive"), "HTTP/1.1 400 Bad Request");
    assert.equal(fake("upgradeX"), "HTTP/1.1 400 Bad Request");
  });

  // R1 finding 4: raw pre-upgrade TCP sockets were not bounded by maxSockets.
  test("raw TCP sockets are capped by maxConnections and dropped when their headers never finish", async () => {
    const { port, events } = await startRelay({ maxConnections: 3, headersTimeoutMs: 300, requestTimeoutMs: 600 });
    const raw = () =>
      new Promise((resolve) => {
        const s = connect(port, "127.0.0.1", () => resolve(s));
        s.gone = false;
        s.on("close", () => (s.gone = true));
        s.resume(); // read, so the relay's FIN/close is seen
        s.on("error", () => {});
      });
    const held = [await raw(), await raw(), await raw()];
    for (const s of held) s.write("GET / HTTP/1.1\r\nHost: x\r\n"); // headers never finished
    const fourth = await raw();
    await until(() => fourth.gone, 5000, "4th socket dropped");
    assert.ok(events.some((e) => e.type === "tcp-dropped"));
    // the slowloris sockets are closed by the headers timeout, freeing the slots
    await until(() => held.every((s) => s.gone), 5000, "headers timeout closes held sockets");
    assert.equal((await http(port, "GET", "/")).status, 200);
  });

  test("the HTTP idle timeout never applies to an upgraded WebSocket", async () => {
    const { relay, port } = await startRelay({ httpIdleTimeoutMs: 150, pingIntervalMs: 60_000 });
    const h = await rawHost(port);
    await sleep(600);
    assert.equal(h.ended, false);
    assert.equal(relay.hasActiveHost(HOST_ID), true);
    h.close();
  });
});

describe("static client (dist-remote/)", () => {
  const SEC = (h) => {
    assert.equal(h["content-security-policy"], PLAN_CSP);
    assert.equal(h["x-content-type-options"], "nosniff");
    assert.equal(h["referrer-policy"], "no-referrer");
    assert.equal(h["cross-origin-opener-policy"], "same-origin");
  };

  test("/ and /pair serve index.html with the plan's CSP, no-referrer, nosniff, COOP and no-store; assets immutable", async () => {
    assert.equal(CSP, PLAN_CSP);
    const { port } = await startRelay();
    for (const path of ["/", "/pair", "/pair?x=1"]) {
      const r = await http(port, "GET", path);
      assert.equal(r.status, 200, path);
      assert.match(r.headers["content-type"], /^text\/html/);
      assert.equal(r.headers["cache-control"], "no-store");
      SEC(r.headers);
      assert.match(r.body, /VS relay/);
    }
    const head = await http(port, "HEAD", "/");
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    SEC(head.headers);
    const a = await http(port, "GET", "/assets/app-abc123.js");
    assert.equal(a.status, 200);
    assert.match(a.headers["content-type"], /^text\/javascript/);
    assert.equal(a.headers["cache-control"], "public, max-age=31536000, immutable");
    SEC(a.headers);
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const r = await http(port, method, "/");
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.allow, "GET, HEAD");
      SEC(r.headers);
    }
    const nf = await http(port, "GET", "/nope");
    assert.equal(nf.status, 404);
    SEC(nf.headers);
    assert.equal((await http(port, "GET", "/ws")).status, 426);
    const empty = mkdtempSync(join(tmp, "empty-"));
    const { port: p2 } = await startRelay({ staticDir: empty });
    assert.equal((await http(p2, "GET", "/")).status, 503);
  });

  test("path traversal (.., %2e%2e, %2f, %5c, null byte, symlink escape) is blocked", async () => {
    const { port } = await startRelay();
    const paths = [
      "/assets/../secret.txt",
      "/assets/../../secret.txt",
      "/assets/%2e%2e/secret.txt",
      "/assets/%2E%2E/%2E%2E/secret.txt",
      "/assets/%2e%2e%2fsecret.txt",
      "/assets/..%2fsecret.txt",
      "/assets/..%5csecret.txt",
      "/assets/..\\secret.txt",
      "/assets/app-abc123.js%00",
      "/assets/%00../secret.txt",
      "/assets/%252e%252e/secret.txt",
      "/assets/",
      "/assets/.",
      "/assets/%2e",
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/secret.txt",
      "/index.html",
      "/assets/%E0%A4%A", // bad percent-encoding
      "/fonts/../secret.txt",
      "/fonts/%2e%2e/secret.txt",
      "/fonts/..%2fsecret.txt",
      "/fonts/..%5csecret.txt",
      "/fonts/ibm-plex-mono-400.woff2%00",
      "/fonts/%2e%2e/assets/app-abc123.js",
      "/fonts/",
      "/fonts/sub/ibm-plex-mono-400.woff2",
      "/assets/../fonts/ibm-plex-mono-400.woff2",
      ...(symlinked ? ["/assets/link.js", "/fonts/link.woff2"] : []),
    ];
    for (const p of paths) {
      const r = await http(port, "GET", p);
      assert.ok(r.status === 400 || r.status === 404, `${p} -> ${r.status}`);
      assert.ok(!r.body.includes("TOPSECRET"), `${p} leaked`);
      SEC(r.headers);
    }
    // pure resolver: never leaves <staticDir>/assets
    assert.equal(resolveStaticTarget("/assets/%2e%2e/x", STATIC).status, 404);
    assert.equal(resolveStaticTarget("/assets/a%00b", STATIC).status, 400);
    assert.equal(resolveStaticTarget("//evil.example/assets/x", STATIC).status, 400);
    assert.equal(resolveStaticTarget("http://x/assets/app.js", STATIC).status, 400);
    assert.ok(resolveStaticTarget("/assets/app-abc123.js", STATIC).file.startsWith(join(STATIC, "assets")));
    assert.ok(resolveStaticTarget("/fonts/x.woff2", STATIC).file.startsWith(join(STATIC, "fonts")));
    assert.equal(resolveStaticTarget("/fonts/%2e%2e/x", STATIC).status, 404);
    assert.equal(resolveStaticTarget("/Fonts/x.woff2", STATIC).status, 404);
  });

  test("/fonts/* is served with the same containment; unhashed, so cached a day, not immutable", async () => {
    const { port } = await startRelay();
    const r = await http(port, "GET", "/fonts/ibm-plex-mono-400.woff2");
    assert.equal(r.status, 200);
    assert.equal(r.body, "wOF2-font");
    assert.equal(r.headers["content-type"], "font/woff2");
    assert.equal(r.headers["cache-control"], "public, max-age=86400");
    SEC(r.headers);
    assert.equal((await http(port, "HEAD", "/fonts/ibm-plex-mono-400.woff2")).status, 200);
    assert.equal((await http(port, "GET", "/fonts/missing.woff2")).status, 404);
    assert.equal((await http(port, "POST", "/fonts/ibm-plex-mono-400.woff2")).status, 405);
  });

  test("/vibesquad.ico and /manifest.webmanifest are served", async () => {
    const { port } = await startRelay();
    const ico = await http(port, "GET", "/vibesquad.ico");
    assert.equal(ico.status, 200);
    assert.equal(ico.body, "ICO");
    assert.equal(ico.headers["content-type"], "image/x-icon");
    SEC(ico.headers);
    const man = await http(port, "GET", "/manifest.webmanifest");
    assert.equal(man.status, 200);
    assert.equal(man.body, '{"name":"VibeSquad"}');
    assert.equal(man.headers["content-type"], "application/manifest+json");
    assert.equal(man.headers["cache-control"], "no-store");
    SEC(man.headers);
  });

  test("/sw.js and every other top-level path are 404 (a service worker would sit outside SRI and survive updates)", async () => {
    const { port } = await startRelay();
    for (const p of ["/sw.js", "/sw.js?v=2", "/%73w.js", "/assets/sw.js", "/fonts/sw.js", "/how-it-works.html", "/index.html", "/secret.txt", "/VIBESQUAD.ICO", "/VIBESQUAD-192.PNG", "/vibesquad.ico/x", "/manifest.webmanifest/"]) {
      const r = await http(port, "GET", p);
      assert.equal(r.status, 404, p);
      assert.ok(!/addEventListener|public page|TOPSECRET/.test(r.body), `${p} leaked a file`);
      SEC(r.headers);
    }
  });

  test("root icons, ui/ (nested) and office/ images are served: image types only, a day of cache, same headers", async () => {
    const { port } = await startRelay();
    const ok = [
      ["/vibesquad-192.png", "PNG-192", "image/png"],
      ["/vibesquad-512.png", "PNG-512", "image/png"],
      ["/ui/bayer-dark.png", "PNG-bayer", "image/png"],
      ["/ui/u3/panel-frame-dark.png", "PNG-u3", "image/png"],
      ["/ui/u3/panel-frame-dark.png?v=3", "PNG-u3", "image/png"],
      ["/office/floor-dark.png", "PNG-floor", "image/png"],
      ["/ui/u3/icon.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml"],
    ];
    for (const [p, body, type] of ok) {
      const r = await http(port, "GET", p);
      assert.equal(r.status, 200, p);
      assert.equal(r.body, body, p);
      assert.equal(r.headers["content-type"], type, p);
      assert.equal(r.headers["cache-control"], "public, max-age=86400", p);
      SEC(r.headers); // svg keeps nosniff and the CSP
    }
    assert.equal((await http(port, "HEAD", "/vibesquad-512.png")).status, 200);
    assert.equal((await http(port, "GET", "/ui/u3/missing.png")).status, 404);
    assert.equal((await http(port, "POST", "/ui/bayer-dark.png")).status, 405);
    assert.equal(resolveStaticTarget("/vibesquad-192.png", STATIC).root, STATIC);
    assert.ok(resolveStaticTarget("/ui/u3/x.png", STATIC).file.startsWith(join(STATIC, "ui", "u3")));
  });

  test("allowed image dirs never serve scripts, pages, data, dotfiles or deeper paths, and never escape", async () => {
    const { port } = await startRelay();
    const paths = [
      "/sw.js",
      "/how-it-works.html",
      "/ui/u3/evil.js",
      "/office/evil.js",
      "/ui/u3/evil.js?x.png",
      "/ui/u3/evil.js%00.png",
      "/ui/u3/kit.json",
      "/ui/page.html",
      "/ui/.hidden.png",
      "/ui/%2ehidden.png",
      "/ui/u3/deeper/panel-frame-dark.png",
      "/office/sub/floor-dark.png",
      "/ui/u3/",
      "/ui/u3//panel-frame-dark.png",
      "/ui/../secret.txt",
      "/ui/../vibesquad-192.png",
      "/ui/u3/../../secret.txt",
      "/ui/u3/%2e%2e/%2e%2e/secret.txt",
      "/ui/%2e%2e%2fsecret.txt",
      "/ui/u3%2fpanel-frame-dark.png",
      "/ui/u3/..%5c..%5csecret.txt",
      "/office/..\\secret.txt",
      "/office/%2e%2e/ui/bayer-dark.png",
      "/office/%252e%252e/secret.txt",
      "/ui/U3/panel-frame-dark.PNG",
      "/vibesquad-192.png/x",
      "/%2e%2e/secret.png",
      ...(symlinked ? ["/ui/u3/link.png"] : []),
    ];
    for (const p of paths) {
      const r = await http(port, "GET", p);
      assert.ok(r.status === 400 || r.status === 404, `${p} -> ${r.status}`);
      assert.ok(!/TOPSECRET|alert\(|addEventListener|page<|"kit"|PNG-/.test(r.body), `${p} leaked`);
      SEC(r.headers);
    }
    assert.equal(resolveStaticTarget("/ui/u3/%2e%2e/x.png", STATIC).status, 404);
    assert.equal(resolveStaticTarget("/ui/a%00b.png", STATIC).status, 400);
    assert.equal(resolveStaticTarget("/ui/a/b/c.png", STATIC).status, 404);
    assert.equal(resolveStaticTarget("/office/x.svg.js", STATIC).status, 404);
  });
});
