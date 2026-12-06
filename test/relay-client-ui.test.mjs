// E5-R2 browser relay session (idea-1460, docs/lanes/android-app/E5_THREAT_MODEL.md §2 H3, §7 item 6 + pin-store rule):
// src/relayFetchShim.ts routes the app's same-origin /api/* and /__vibesquad/* through the E2EE relay channel, the
// remote build is SRI-tagged (vite.config.ts remoteSriPlugin), main.tsx strips the pairing fragment before any app
// module runs, RemotePairScreen hands a live relay pairing to the session runner, and a relay browser session never
// registers a service worker (the relay does not serve /sw.js). The shim runs over the in-memory fake relay with the
// real connectRelay client and the real createRelayHost + in-process dispatch/stream bridge. Attacker cases: "attacker:".
// Run: node --test test/relay-client-ui.test.mjs
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { makeRelay } from "./helpers/fake-relay.mjs";

const rootDir = resolve(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "vs-relay-client-ui-"));
process.env.VIBESQUAD_HOME = home;
process.env.PASEO_HOME = join(home, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [] }));
after(() => rmSync(home, { recursive: true, force: true }));

const tunnel = await import("../server/relay-tunnel.mjs");
const link = await import("../server/relay-link.mjs");
const shimMod = await import("../src/relayFetchShim.ts");
const connectMod = await import("../src/remoteRelayConnect.ts");
const { connectWithRelayLink, parseRelayPairingLink } = connectMod;
const session = await import("../src/remoteSession.ts");
const transport = await import("../src/remoteRelayTransport.ts");
const { relayPathFor, createSseParser, installRelayFetchShim, resumeRelaySession, isFatalRelayError, relaySessionErrorMessage, RelaySessionEndedError } = shimMod;
const { relayPinFor, relayHostFor, saveRelayPin, forgetHost, RelayPinMismatchError } = session;

const src = (f) => readFileSync(join(rootDir, f), "utf8");
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000, what = "condition") => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
};
const fakeStore = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k) };
};

const keyA = tunnel.loadOrCreateHostKeypair(join(home, "host-a.json"));
const keyB = tunnel.loadOrCreateHostKeypair(join(home, "host-b.json")); // attacker / rotated key
const ID_A = tunnel.selfCertifyingHostId(keyA.publicRaw);
const ID_B = tunnel.selfCertifyingHostId(keyB.publicRaw);
const RELAY = "wss://relay.example/ws";
const PAGE = "https://relay.example/pair";

describe("relayPathFor: only the page's own /api/* and /__vibesquad/* are relayed", () => {
  test("same-origin API paths keep path + query; relative, absolute and URL inputs", () => {
    assert.equal(relayPathFor("/api/teams?x=1&y=2", PAGE), "/api/teams?x=1&y=2");
    assert.equal(relayPathFor("api/teams", "https://relay.example/"), "/api/teams");
    assert.equal(relayPathFor("https://relay.example/__vibesquad/runner/events", PAGE), "/__vibesquad/runner/events");
    assert.equal(relayPathFor(new URL("https://relay.example/api/x#frag"), PAGE), "/api/x", "the fragment never travels");
    assert.equal(relayPathFor("/api/", PAGE), "/api/");
  });

  test("static assets, the pair page and look-alike prefixes go to the network untouched", () => {
    for (const p of ["/", "/pair", "/assets/index-abc.js", "/assets/inline-0123456789.js", "/fonts/x.woff2", "/vibesquad.ico", "/manifest.webmanifest", "/sw.js", "/api", "/apix/y", "/__vibesquad", "/__vibesquadx/y", "/x/api/y"]) {
      assert.equal(relayPathFor(p, PAGE), null, p);
    }
    assert.equal(relayPathFor("/api/../assets/x.js", PAGE), null, "dot segments are resolved before the prefix check");
  });

  test("attacker: cross-origin, other scheme, other port, protocol-relative and non-http URLs are never relayed", () => {
    for (const u of [
      "https://evil.example/api/teams",
      "http://relay.example/api/teams",
      "https://relay.example:8443/api/teams",
      "//evil.example/api/teams",
      "https://relay.example.evil.example/api/x",
      "data:text/plain,/api/x",
      "javascript:alert(1)//api/",
      "blob:https://relay.example/api",
    ]) {
      assert.equal(relayPathFor(u, PAGE), null, u);
    }
    assert.equal(relayPathFor("/api/x", "not a url"), null);
    assert.equal(relayPathFor("http://[bad", PAGE), null);
  });
});

describe("createSseParser: WHATWG event-stream interpretation", () => {
  const run = (chunks) => {
    const out = [];
    const retries = [];
    const p = createSseParser((e) => out.push(e), (ms) => retries.push(ms));
    for (const c of chunks) p.push(c);
    return { out, retries };
  };

  test("chunks split mid-field and mid-line give the same events as one chunk", () => {
    const whole = "event: hello\nid: 7\ndata: one\ndata: two\n\ndata: three\n\n";
    const a = run([whole]).out;
    const b = run(whole.split("")).out;
    const c = run(["eve", "nt: hel", "lo\nid", ": 7\nda", "ta: one\nd", "ata: two\n", "\nda", "ta: three\n", "\n"]).out;
    const want = [
      { type: "hello", data: "one\ntwo", lastEventId: "7" },
      { type: "message", data: "three", lastEventId: "7" },
    ];
    assert.deepEqual(a, want);
    assert.deepEqual(b, want);
    assert.deepEqual(c, want);
  });

  test("CRLF, lone CR and a CRLF split across chunks are one line ending each", () => {
    assert.deepEqual(run(["data: a\r\ndata: b\r\n\r\n"]).out, [{ type: "message", data: "a\nb", lastEventId: "" }]);
    assert.deepEqual(run(["data: a\rdata: b\r\r"]).out, [{ type: "message", data: "a\nb", lastEventId: "" }]);
    assert.deepEqual(run(["data: a\r", "\ndata: b\r", "\n\r", "\n"]).out, [{ type: "message", data: "a\nb", lastEventId: "" }], "no phantom blank line");
    // A chunk ending in \r\r dispatches at once (no wait for the next chunk), and a CRLF split after it adds nothing.
    const out = [];
    const p = createSseParser((e) => out.push(e));
    p.push("data: x\r\r");
    assert.deepEqual(out, [{ type: "message", data: "x", lastEventId: "" }]);
    p.push("\ndata: y\n\n");
    assert.deepEqual(out.map((e) => e.data), ["x", "y"]);
  });

  test("comments, unknown fields, events without data, BOM; event type resets, id persists; no space after the colon", () => {
    const { out } = run(["\ufeff: keepalive\n\nevent: ping\n\nfoo: bar\ndata:x\n\n", "data\n\nid: 9\nevent: tick\ndata: t\n\ndata: after\n\n"]);
    assert.deepEqual(out, [
      { type: "message", data: "x", lastEventId: "" },
      { type: "message", data: "", lastEventId: "" },
      { type: "tick", data: "t", lastEventId: "9" },
      { type: "message", data: "after", lastEventId: "9" },
    ]);
  });

  test("retry: only all-digit values; id with NUL is ignored; an unterminated event is not dispatched", () => {
    const { out, retries } = run(["retry: 1500\nretry: 2s\nretry:250\n\nid: ok\n\nid: bad\0id\ndata: z\n\ndata: partial"]);
    assert.deepEqual(retries, [1500, 250]);
    assert.deepEqual(out, [{ type: "message", data: "z", lastEventId: "ok" }]);
  });
});

// ---- the shim over a real host + real client --------------------------------------------------------------------------

/** createRelayHost over the fake relay, answering through the same in-process dispatcher / stream bridge as the wiring. */
function startHost(relay, { key = keyA, id = ID_A, pending = false, hostOptions = {} } = {}) {
  const mode = { fault: false }; // idea-1659: fault = authenticate throws (a transient host fault, e.g. devices.json unreadable)
  const tokens = new Map(); // token -> deviceId
  const waiting = new Map(); // E4b: device-minted ticket -> deviceId, until approve()
  const revoked = new Set(); // revoked device ids
  const seen = { http: [], streams: [], redeem: 0, authenticate: [] };
  const clock = { t: Date.now() };
  let streamN = 0;
  const listener = async (req, res) => {
    const u = new URL(req.url, "http://x");
    if (req.relayDevice?.id && revoked.has(req.relayDevice.id)) {
      res.statusCode = 401;
      return res.end('{"error":"unpaired"}');
    }
    if (u.pathname === "/__vibesquad/runner/events" || u.pathname === "/api/denied-stream") {
      seen.streams.push({ path: u.pathname, deviceId: req.relayDevice?.id });
      if (u.pathname === "/api/denied-stream") {
        res.statusCode = 403;
        return res.end("forbidden");
      }
      const n = ++streamN;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`retry: 15\n\n: open\n\nid: ${n}\nevent: hello\ndata: open ${n}\n\n`);
      res.write(`data: {"n":${n}}\n\n`);
      if (n === 1) setTimeout(() => res.end(), 5); // the first stream ends: EventSource must retry
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.http.push({ method: req.method, path: req.url, deviceId: req.relayDevice?.id, ct: req.headers["content-type"] ?? "", body: Buffer.concat(chunks).toString() });
    if (u.pathname === "/api/auth/status") {
      res.statusCode = 404; // an old server: the fold is skipped, the pairing stands
      return res.end("not found");
    }
    if (u.pathname === "/api/echo") {
      res.setHeader("content-type", "application/json");
      res.setHeader("x-echo", "1");
      return res.end(JSON.stringify({ method: req.method, path: req.url, ct: req.headers["content-type"] ?? "", body: Buffer.concat(chunks).toString(), deviceId: req.relayDevice?.id }));
    }
    res.statusCode = 404;
    res.end("nope");
  };
  const host = tunnel.createRelayHost({
    endpoint: RELAY,
    hostId: id,
    hostKey: key,
    WebSocketImpl: relay.Sock,
    setTimeoutFn: () => 0, // no host-side timers (relay reconnect / auth timeout) in these tests
    clearTimeoutFn: () => {},
    rand: () => 0.5,
    now: () => clock.t,
    redeem: async ({ code, label }) => {
      seen.redeem++;
      if (code !== "123456") return null;
      const deviceId = `dev-${label.replace(/\W/g, "")}`;
      const token = `tok-${deviceId}-${seen.redeem}`;
      if (pending) {
        waiting.set(token, deviceId);
        return { pending: true, deviceId, token };
      }
      tokens.set(token, deviceId);
      return { deviceId, token };
    },
    authenticate: async (t) => {
      seen.authenticate.push(t);
      if (mode.fault) throw new Error("devices.json unreadable");
      if (waiting.has(t)) return { pending: true };
      const d = tokens.get(t);
      return d && !revoked.has(d) ? { deviceId: d } : null;
    },
    isRevoked: (d) => revoked.has(d),
    handleHttp: tunnel.createInProcessDispatcher(listener),
    openWs: tunnel.createInProcessStreamBridge(listener),
    ...hostOptions,
  });
  host.start();
  const approve = (t) => {
    tokens.set(t, waiting.get(t));
    waiting.delete(t);
  };
  const decline = (t) => waiting.delete(t);
  return { host, seen, clock, mode, approve, decline, waiting, revoke: (d) => (revoked.add(d), host.revoke(d)) };
}

/** Pairs a fresh browser store with host A through the real link path; returns the open session and the pieces to resume. */
async function pairBrowser(relay, h) {
  for (let i = 0; i < 20; i++) await tick();
  const store = fakeStore();
  const connects = [];
  const connect = (o) => (connects.push({ endpoint: o.endpoint, hostId: o.hostId, hostPubKey: o.hostPubKey }), transport.connectRelay({ ...o, WebSocketImpl: relay.Sock, timeoutMs: 400 }));
  const f = parseRelayPairingLink(link.buildBrowserRelayPairingLink({ hostId: ID_A, pub: keyA.pubB64, relay: RELAY, code: "123456" }));
  assert.ok(f, "the https browser link parses like the APK link");
  const r = await connectWithRelayLink(f, { store, connect, deviceName: "VibeSquad Browser" });
  assert.equal(r.pending, false);
  return { r, store, connect, connects };
}

/** A window stand-in: a native fetch that records what reached the network, and a native EventSource marker class. */
function makeWin({ withEventSource = true } = {}) {
  const network = [];
  class NativeES {
    constructor(url) {
      this.url = String(url);
      this.native = true;
    }
    close() {}
  }
  const nativeFetch = async (input) => {
    network.push(String(input instanceof Request ? input.url : input));
    return new Response("from network", { status: 200 });
  };
  const win = { fetch: nativeFetch, location: { href: PAGE } };
  if (withEventSource) win.EventSource = NativeES;
  return { win, network, nativeFetch, NativeES };
}

describe("installRelayFetchShim over the fake relay (real connectRelay + createRelayHost)", () => {
  test("fetch round-trip: API calls go through the channel as the paired device; assets and cross-origin stay on the network", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { r, store } = await pairBrowser(relay, h);
    assert.equal(relayPinFor(ID_A, store).token, "tok-dev-VibeSquadBrowser-1", "the browser names itself; the token is stored with the pin");
    const { win, network, nativeFetch } = makeWin();
    const shim = installRelayFetchShim({ client: r.client, reconnect: async () => (await resumeRelaySession(ID_A, { store })).client, win });
    assert.notEqual(win.fetch, nativeFetch);

    const res = await win.fetch("/api/echo?q=1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hi: "there" }) });
    assert.ok(res instanceof Response);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-echo"), "1");
    const j = await res.json();
    assert.deepEqual(j, { method: "POST", path: "/api/echo?q=1", ct: "application/json", body: '{"hi":"there"}', deviceId: "dev-VibeSquadBrowser" });
    // FormData / URLSearchParams bodies get their content-type, as native fetch would set it.
    const form = await (await win.fetch("/api/echo", { method: "POST", body: new URLSearchParams({ a: "1" }) })).json();
    assert.match(form.ct, /application\/x-www-form-urlencoded/);
    assert.equal(form.body, "a=1");
    // A Request object input.
    const viaReq = await (await win.fetch(new Request("https://relay.example/api/echo", { method: "PUT", body: "raw" }))).json();
    assert.equal(viaReq.method, "PUT");
    assert.equal(viaReq.body, "raw");
    // Tier A R1 #3: the EFFECTIVE method (init over the Request's) decides the body; a GET override sends no body, no throw.
    const overridden = await (await win.fetch(new Request("https://relay.example/api/echo", { method: "POST", body: "x" }), { method: "GET" })).json();
    assert.equal(overridden.method, "GET");
    assert.equal(overridden.body, "");
    const headOverride = await win.fetch(new Request("https://relay.example/api/echo", { method: "POST", body: "x" }), { method: "HEAD" });
    assert.ok(headOverride instanceof Response);
    assert.equal((await win.fetch("/api/missing")).status, 404, "a non-2xx answer is a Response, not a throw");

    await win.fetch("/assets/index-abc.js");
    await win.fetch("https://other.example/api/teams");
    assert.deepEqual(network, ["/assets/index-abc.js", "https://other.example/api/teams"], "only non-relayed requests reach the network");
    assert.ok(!relay.frames.some((f) => f.raw.includes("/api/echo") || f.raw.includes("there") || f.raw.includes("tok-dev")), "the relay sees neither paths, bodies nor the token in clear");

    // An aborted signal rejects like native fetch.
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(win.fetch("/api/echo", { signal: ac.signal }), (e) => e?.name === "AbortError");
    shim.uninstall();
    assert.equal(win.fetch, nativeFetch);
    h.host.stop();
  });

  test("EventSource: a /__vibesquad/runner/events stream fires open/message events; a host-ended stream retries; a refused one is CLOSED", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { r, store } = await pairBrowser(relay, h);
    const { win, NativeES } = makeWin();
    const shim = installRelayFetchShim({ client: r.client, reconnect: async () => (await resumeRelaySession(ID_A, { store })).client, win });
    const ES = win.EventSource;
    assert.notEqual(ES, NativeES);
    assert.equal(ES.OPEN, 1);

    const native = new ES("https://other.example/stream");
    assert.equal(native.native, true, "cross-origin streams get the real EventSource");
    assert.ok(native instanceof ES, "instanceof still holds for native ones");

    const es = new ES("/__vibesquad/runner/events");
    assert.equal(es.readyState, 0);
    assert.equal(es.url, "https://relay.example/__vibesquad/runner/events");
    const log = [];
    es.onopen = () => log.push("open");
    es.onerror = () => log.push(`error:${es.readyState}`);
    es.onmessage = (e) => log.push(`message:${e.data}`);
    es.addEventListener("hello", (e) => log.push(`hello:${e.data}:${e.lastEventId}`));
    await until(() => log.filter((x) => x === "open").length >= 2 && log.includes('message:{"n":2}'), 5000, "stream reopened after the host ended it");
    assert.deepEqual(log.slice(0, 3), ["open", "hello:open 1:1", 'message:{"n":1}']);
    const i = log.indexOf("error:0");
    assert.ok(i > 2, `a host-ended stream fires error while CONNECTING (retrying): ${log.join(" ")}`);
    assert.deepEqual(log.slice(i + 1, i + 4), ["open", "hello:open 2:2", 'message:{"n":2}']);
    assert.equal(es.readyState, 1);
    assert.deepEqual(
      h.seen.streams.map((s) => s.deviceId),
      ["dev-VibeSquadBrowser", "dev-VibeSquadBrowser"],
      "each (re)open ran as the paired device",
    );

    // A refused stream (non-2xx: close code 4000 + status) fails for good, like native EventSource.
    const denied = new ES("/api/denied-stream");
    const dlog = [];
    denied.onopen = () => dlog.push("open");
    denied.onerror = () => dlog.push(`error:${denied.readyState}`);
    await until(() => dlog.includes("error:2"), 5000, "refused stream closed");
    await sleep(60);
    assert.equal(h.seen.streams.filter((s) => s.path === "/api/denied-stream").length, 1, "no retry after a refusal");
    assert.equal(denied.readyState, 2);

    es.close();
    assert.equal(es.readyState, 2);
    shim.uninstall();
    h.host.stop();
  });

  test("uninstall puts the original fetch and EventSource back (or removes an EventSource that was never there) and closes the client", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { r, store } = await pairBrowser(relay, h);
    const { win, nativeFetch, NativeES } = makeWin();
    const shim = installRelayFetchShim({ client: r.client, reconnect: async () => (await resumeRelaySession(ID_A, { store })).client, win });
    const es = new win.EventSource("/__vibesquad/runner/events");
    await until(() => es.readyState === 1, 5000, "stream open");
    shim.uninstall();
    assert.equal(win.fetch, nativeFetch);
    assert.equal(win.EventSource, NativeES);
    assert.equal(es.readyState, 2, "relayed streams close with the session");
    await until(() => h.host.status().sessions === 0, 5000, "host session closed");
    shim.uninstall(); // idempotent

    const { r: r2, store: s2 } = await pairBrowser(relay, h);
    const bare = makeWin({ withEventSource: false });
    const shim2 = installRelayFetchShim({ client: r2.client, reconnect: async () => (await resumeRelaySession(ID_A, { store: s2 })).client, win: bare.win });
    assert.equal(typeof bare.win.EventSource, "function");
    shim2.uninstall();
    assert.equal("EventSource" in bare.win, false, "no EventSource before, none after");
    assert.equal(bare.win.fetch, bare.nativeFetch);
    h.host.stop();
  });

  test("rekey and a dropped session reconnect against the STORED pin with the stored token (no redeem, no link); streams come back", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { r, store, connect, connects } = await pairBrowser(relay, h);
    const pin = relayPinFor(ID_A, store);
    const { win } = makeWin();
    const states = [];
    const fatal = [];
    const shim = installRelayFetchShim({
      client: r.client,
      reconnect: async () => (await resumeRelaySession(ID_A, { store, connect })).client,
      onState: (s) => states.push(s),
      onFatal: (e) => fatal.push(e),
      win,
      minBackoffMs: 5,
      maxBackoffMs: 20,
    });
    const es = new win.EventSource("/__vibesquad/runner/events");
    let opens = 0;
    es.onopen = () => opens++;
    await until(() => opens >= 1, 5000, "stream open");
    const redeems = h.seen.redeem;
    const authsBefore = h.seen.authenticate.length;
    connects.length = 0;

    // Rekey (M5): the host's session clock runs past maxSessionMs; its next record is { t: "rekey" } and it closes.
    h.clock.t += 25 * 60 * 60 * 1000;
    await win.fetch("/api/echo").catch(() => {}); // the request that hit the rekey may fail like a network blip
    await until(() => states.includes("reconnecting") && states.at(-1) === "live", 5000, "reconnected after rekey");
    const ok = await win.fetch("/api/echo");
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).deviceId, "dev-VibeSquadBrowser");
    assert.ok(connects.length >= 1);
    for (const c of connects) assert.deepEqual(c, { endpoint: pin.endpoint, hostId: ID_A, hostPubKey: pin.pubKey }, "pinned to the stored key + endpoint");
    assert.equal(h.seen.redeem, redeems, "no code is redeemed again");
    assert.ok(h.seen.authenticate.slice(authsBefore).every((t) => t === pin.token), "re-authenticated with the stored token only");

    // A plain drop (the host closed the session, token still valid): reconnect again, stream reopens.
    const opensBefore = opens;
    states.length = 0;
    h.host.revokeAll(); // closes every session; tokens stay valid
    await until(() => states.at(-1) === "live" && states.includes("reconnecting"), 5000, "reconnected after drop");
    await until(() => opens > opensBefore, 5000, "stream reopened over the new session");
    assert.equal((await win.fetch("/api/echo")).status, 200);
    assert.deepEqual(fatal, []);
    assert.equal(shim.state, "live");
    shim.uninstall();
    h.host.stop();
  });

  test("attacker: a revoked token ends the session (onFatal, shim uninstalled) instead of retrying; the PC said 'invalid', so the token goes, the pin stays, re-pair message", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { r, store, connect } = await pairBrowser(relay, h);
    const { win, nativeFetch } = makeWin();
    const fatal = [];
    let attempts = 0;
    installRelayFetchShim({
      client: r.client,
      reconnect: async () => (attempts++, (await resumeRelaySession(ID_A, { store, connect })).client),
      onFatal: (e) => fatal.push(e),
      win,
      minBackoffMs: 5,
      maxBackoffMs: 10,
    });
    assert.equal((await win.fetch("/api/echo")).status, 200);
    h.revoke("dev-VibeSquadBrowser");
    await until(() => fatal.length === 1, 5000, "onFatal");
    assert.equal(attempts, 1, "a rejected token is not retried");
    assert.ok(fatal[0] instanceof RelaySessionEndedError, String(fatal[0]));
    assert.ok(isFatalRelayError(fatal[0]));
    const label = relayHostFor(ID_A, store).label;
    assert.equal(relaySessionErrorMessage(fatal[0], "Home PC"), `${label} no longer accepts this browser. Pair again with a new link.`);
    assert.equal(win.fetch, nativeFetch, "the shim is gone when onFatal runs");
    // idea-1659: the host answered reason "invalid" inside the E2EE channel (only the PC holding the pinned key can),
    // so the dead token is dropped. The pin (key + endpoint) stays: a new link for the same PC re-pairs against it.
    const pin = relayPinFor(ID_A, store);
    assert.ok(pin, "the pin stays");
    assert.equal(pin.pubKey, keyA.pubB64);
    assert.equal(pin.endpoint, RELAY);
    assert.equal(pin.token, undefined, "the token the PC called invalid is gone");
    // A second Connect press has nothing to offer: the plain "pair with a new link" ending, no auth sent.
    const sent = h.seen.authenticate.length;
    await assert.rejects(resumeRelaySession(ID_A, { store, connect }), (e) => e instanceof RelaySessionEndedError && /not paired/.test(e.message));
    assert.equal(h.seen.authenticate.length, sent);
    h.host.stop();
  });

  test("attacker: a pin mismatch from reconnect is fatal at once; a host answering with a different key is never sent the token", async () => {
    // Unit: whatever reconnect throws for the pin (RelayPinMismatchError) ends the session after ONE attempt.
    const relay = makeRelay();
    const h = startHost(relay);
    const { r, store, connect } = await pairBrowser(relay, h);
    const { win, nativeFetch } = makeWin();
    const fatal = [];
    let attempts = 0;
    installRelayFetchShim({
      client: r.client,
      reconnect: async () => {
        attempts++;
        throw new RelayPinMismatchError(ID_A);
      },
      onFatal: (e) => fatal.push(e),
      win,
      minBackoffMs: 5,
    });
    h.host.revokeAll();
    await until(() => fatal.length === 1, 5000, "onFatal");
    assert.equal(attempts, 1);
    assert.ok(fatal[0] instanceof RelayPinMismatchError);
    assert.equal(win.fetch, nativeFetch);
    h.host.stop();

    // End to end: the PC behind the relay now answers with another key (rotated or an impostor). The resume handshake is
    // pinned to the stored key, so it fails and the stored token never crosses; the session ends (onFatal) after the
    // bounded retries, and the stored pin is unchanged.
    const before = JSON.stringify(relayPinFor(ID_A, store));
    const impostor = startHost(relay, { key: keyB, id: ID_A });
    for (let i = 0; i < 20; i++) await tick();
    const w2 = makeWin();
    const fatal2 = [];
    const { r: live } = await (async () => {
      // A fresh session object to hand the shim; it drops at once, so the shim must reconnect to the impostor.
      const c = { fetch: async () => new Response(""), openWebSocket: async () => ({}), close() {}, onclose: null };
      return { r: { client: c } };
    })();
    installRelayFetchShim({
      client: live.client,
      reconnect: async () => (await resumeRelaySession(ID_A, { store, connect })).client,
      onFatal: (e) => fatal2.push(e),
      win: w2.win,
      minBackoffMs: 5,
      maxBackoffMs: 10,
      maxAttempts: 2,
    });
    const authsBefore = impostor.seen.authenticate.length;
    live.client.onclose(new Error("dropped"));
    await until(() => fatal2.length === 1, 10000, "onFatal against the impostor");
    assert.equal(impostor.seen.authenticate.length, authsBefore, "the impostor never saw an authenticate (no token sent)");
    assert.equal(JSON.stringify(relayPinFor(ID_A, store)), before, "the stored pin is untouched");
    assert.equal(w2.win.fetch, w2.nativeFetch);
    impostor.host.stop();
  });


  test("idea-1659 attacker: a bad-token flood (host throttle) or a host fault refuses a GOOD token without dropping it; it works again afterwards", async () => {
    const relay = makeRelay();
    const h = startHost(relay, { hostOptions: { authFailLimit: 2 } });
    const { r, store, connect } = await pairBrowser(relay, h);
    r.client.close();
    const token = relayPinFor(ID_A, store).token;
    assert.ok(token);
    // The attacker floods bad tokens through its own sessions until the host-wide throttle is on.
    for (let i = 0; i < 2; i++) {
      const a = await connect({ endpoint: RELAY, hostId: ID_A, hostPubKey: keyA.pubB64 });
      await assert.rejects(a.authenticate(`tok-guess-${i}`), (e) => e.reason === "invalid");
      a.close();
    }
    const before = store.getItem(session.REMOTE_SESSION_KEY);
    await assert.rejects(resumeRelaySession(ID_A, { store, connect }), (e) => e instanceof transport.RelayAuthError && e.reason === "throttled");
    assert.equal(store.getItem(session.REMOTE_SESSION_KEY), before, "throttled: the store is byte-identical, the token is kept");
    assert.match(relaySessionErrorMessage(new transport.RelayAuthError("token rejected", "throttled"), "Home PC"), /didn.t accept this browser.*Connect again in a minute/);
    h.clock.t += 61_000; // the flood window passes
    const ok = await resumeRelaySession(ID_A, { store, connect });
    assert.equal(ok.pending, false, "the kept token works once the throttle window passed");
    ok.client.close();
    // A host fault (authenticate throws): "error", kept.
    h.mode.fault = true;
    await assert.rejects(resumeRelaySession(ID_A, { store, connect }), (e) => e instanceof transport.RelayAuthError && e.reason === "error");
    assert.equal(relayPinFor(ID_A, store).token, token, "a host fault never drops the token");
    h.mode.fault = false;
    const back = await resumeRelaySession(ID_A, { store, connect });
    back.client.close();
    h.host.stop();
  });

  test("idea-1659: token throttled (kept) + pending ticket invalid (dropped) -> a plain refusal, never 'no longer accepts' while the token is stored", async () => {
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok", pendingToken: "ticket" });
    const connect = async () => ({
      authenticate: async (t) => Promise.reject(new transport.RelayAuthError("token rejected", t === "tok" ? "throttled" : "invalid")),
      close() {},
      onclose: null,
    });
    let err;
    await assert.rejects(resumeRelaySession(ID_A, { store, connect }), (e) => ((err = e), true));
    assert.ok(!(err instanceof RelaySessionEndedError), String(err));
    assert.ok(shimMod.isTokenRejected(err) && !transport.isTokenInvalid(err), "a plain refusal, not the PC's invalid");
    assert.doesNotMatch(relaySessionErrorMessage(err, "Home PC"), /no longer accepts/);
    assert.match(relaySessionErrorMessage(err, "Home PC"), /didn.t accept this browser.*Connect again in a minute/);
    assert.equal(relayPinFor(ID_A, store).token, "tok", "the throttled token is kept");
    assert.equal(relayPinFor(ID_A, store).pendingToken, undefined, "the invalid ticket went");
  });

  test("idea-1659: an older host (no reason) keeps the token exactly as before", async () => {
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok" });
    const before = store.getItem(session.REMOTE_SESSION_KEY);
    const connect = async () => ({ authenticate: async () => Promise.reject(new transport.RelayAuthError("token rejected")), close() {}, onclose: null });
    await assert.rejects(resumeRelaySession(ID_A, { store, connect }), (e) => shimMod.isTokenRejected(e) && !transport.isTokenInvalid(e));
    assert.equal(store.getItem(session.REMOTE_SESSION_KEY), before);
  });

  test("resumeRelaySession: nothing stored, or no token, ends with RelaySessionEndedError; a pending ticket is RelayPendingError", async () => {
    await assert.rejects(resumeRelaySession(ID_A, { store: fakeStore() }), RelaySessionEndedError);
    const s = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, s);
    await assert.rejects(resumeRelaySession(ID_A, { store: s }), (e) => e instanceof RelaySessionEndedError && /not paired/.test(e.message));
    assert.ok(isFatalRelayError(new RelaySessionEndedError("x")));
    assert.ok(isFatalRelayError(new transport.RelayPendingError()));
    assert.ok(!isFatalRelayError(new transport.RelayAuthError("host did not answer the handshake")), "a silent host is retried");
    assert.ok(!isFatalRelayError(new Error("relay connect timed out")));
    assert.ok(!isFatalRelayError(new transport.RelayRekeyError()));
    // Pending: the stored ticket authenticates as pending -> the client is closed and RelayPendingError surfaces.
    const ps = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, ps, new Date(), "", { pendingToken: "ticket" });
    let closed = 0;
    const connect = async () => ({
      authenticate: async () => {
        throw new transport.RelayPendingError();
      },
      close: () => closed++,
      onclose: null,
    });
    await assert.rejects(resumeRelaySession(ID_A, { store: ps, connect }), transport.RelayPendingError);
    assert.equal(closed, 1);
  });
});

// ---- E4b approval wait (UX R1 #3) --------------------------------------------------------------------------------------

describe("awaitRelayApproval: the browser checks for the phone's Approve by itself, bounded by the ticket TTL", () => {
  const { awaitRelayApproval, RelayApprovalTimeoutError, PENDING_APPROVAL_TTL_MS, APPROVAL_RECONNECT_MIN_MS } = shimMod;
  const ticketStore = () => {
    const s = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, s, new Date(), "Home PC", { pendingToken: "ticket-1" });
    return s;
  };
  /** A fake pending client: authenticate answers pending (or what `answer` says), close() fires onclose like the real one. */
  const fakeClient = (log, answer = () => Promise.reject(new transport.RelayPendingError())) => {
    const c = {
      onclose: null,
      closed: false,
      authenticate: (t) => (log.push({ t: "auth", token: t, client: c }), c.closed ? Promise.reject(new Error("relay session closed")) : answer(t, c)),
      fetch: async () => new Response("{}", { status: 404 }),
      close() {
        if (c.closed) return;
        c.closed = true;
        c.onclose?.(new Error("closed"));
      },
    };
    return c;
  };
  /** A virtual clock: sleep advances it, so a 60 s wait runs in microseconds and every timing is exact. */
  const virtualTime = (t0 = 1_000_000) => {
    const v = { now: t0, sleeps: [] };
    v.clock = () => v.now;
    v.sleep = async (ms) => {
      v.sleeps.push(ms);
      v.now += ms;
      await tick();
    };
    return v;
  };

  test("approval on the SAME open pending client hands over an authenticated session; the ticket becomes the token; no second connection", async () => {
    const relay = makeRelay();
    const h = startHost(relay, { pending: true });
    for (let i = 0; i < 20; i++) await tick();
    const store = fakeStore();
    const connects = [];
    const connect = (o) => (connects.push(o.hostPubKey), transport.connectRelay({ ...o, WebSocketImpl: relay.Sock, timeoutMs: 400 }));
    const f = parseRelayPairingLink(link.buildBrowserRelayPairingLink({ hostId: ID_A, pub: keyA.pubB64, relay: RELAY, code: "123456" }));
    const first = await connectWithRelayLink(f, { store, connect, deviceName: "VibeSquad Browser" });
    assert.equal(first.pending, true);
    const ticket = relayPinFor(ID_A, store).pendingToken;
    assert.ok(ticket);
    let polls = 0;
    const r = await awaitRelayApproval(first, {
      store,
      connect,
      pollMs: 5,
      sleep: async (ms) => {
        await sleep(ms);
        if (++polls === 3) h.approve(ticket); // the owner taps Approve on the phone after a few checks
      },
    });
    assert.equal(r.pending, false);
    assert.equal(r.client, first.client, "the open pending client is reused and handed over");
    assert.equal(connects.length, 1, "no new relay connection while the pending session is open");
    assert.equal(h.seen.authenticate.filter((t) => t === ticket).length, 3, "re-sent authenticate on the open client until approved");
    const pin = relayPinFor(ID_A, store);
    assert.equal(pin.token, ticket, "the approved ticket is the working token now");
    assert.equal(pin.pendingToken, undefined);
    const { win } = makeWin();
    const shim = installRelayFetchShim({ client: r.client, reconnect: async () => (await resumeRelaySession(ID_A, { store, connect })).client, win });
    const echo = await (await win.fetch("/api/echo")).json();
    assert.equal(echo.deviceId, "dev-VibeSquadBrowser", "the handed-over session runs requests as the approved device");
    shim.uninstall();
    h.host.stop();
  });

  test("a closed pending session reconnects through the STORED pin no more often than every 10 s; polls keep their interval; stops at the TTL", async () => {
    const v = virtualTime();
    const store = ticketStore();
    const log = [];
    const connects = [];
    // The host's 30 s auth timer: every pending client closes 30 s after it opened.
    const opened = new Map();
    const answer = (t, c) => {
      if (v.now - opened.get(c) >= 30_000) {
        c.close();
        return Promise.reject(new Error("relay session closed"));
      }
      return Promise.reject(new transport.RelayPendingError());
    };
    const first = fakeClient(log, answer);
    opened.set(first, v.now);
    const connect = async (o) => {
      connects.push({ at: v.now, endpoint: o.endpoint, hostPubKey: o.hostPubKey, hostId: o.hostId });
      const c = fakeClient(log, answer);
      opened.set(c, v.now);
      return c;
    };
    const started = v.now;
    await assert.rejects(
      awaitRelayApproval({ client: first, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store, connect, clock: v.clock, sleep: v.sleep, startedAt: started }),
      (e) => e instanceof RelayApprovalTimeoutError && /stopped checking/.test(e.message) && /this browser/.test(e.message),
    );
    assert.ok(v.now <= started + PENDING_APPROVAL_TTL_MS, "never checks past the ticket TTL");
    assert.ok(v.now >= started + PENDING_APPROVAL_TTL_MS - 3_000, "keeps checking until close to the TTL");
    assert.ok(connects.length >= 1 && connects.length <= 2, `new relay connections in one TTL: ${connects.length}`);
    const times = [started, ...connects.map((c) => c.at)];
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= APPROVAL_RECONNECT_MIN_MS, `reconnect ${i} after ${times[i] - times[i - 1]} ms`);
    for (const c of connects) assert.deepEqual([c.endpoint, c.hostPubKey, c.hostId], [RELAY, keyA.pubB64, ID_A], "every reconnect is pinned to the stored key + endpoint");
    assert.ok(v.sleeps.every((ms) => ms >= 3_000), `no check sooner than the poll interval: ${v.sleeps}`);
    assert.ok(log.every((a) => a.token === "ticket-1"), "only the stored ticket is ever sent");
    assert.ok(first.closed && log.every((a) => a.client.closed), "every pending client is closed at the end");
    assert.equal(relayPinFor(ID_A, store).pendingToken, "ticket-1", "a timeout keeps the ticket (a late Approve still lets Connect work)");
  });

  test("reconnect after a transport error waits the full 10 s, and an Approve seen by a reconnect hands over that session", async () => {
    const v = virtualTime();
    const store = ticketStore();
    const log = [];
    const connects = [];
    const first = fakeClient(log);
    let n = 0;
    const connect = async () => {
      connects.push(v.now);
      if (++n === 1) throw new Error("relay connect timed out");
      // Approved meanwhile: the reconnect authenticates with the ticket and gets a live session.
      return fakeClient(log, async () => ({ deviceId: "dev-b" }));
    };
    const started = v.now;
    first.close(); // the pending session drops at once
    const r = await awaitRelayApproval({ client: first, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store, connect, clock: v.clock, sleep: v.sleep, startedAt: started });
    assert.equal(r.pending, false);
    assert.equal(connects.length, 2);
    assert.ok(connects[0] - started >= APPROVAL_RECONNECT_MIN_MS && connects[1] - connects[0] >= APPROVAL_RECONNECT_MIN_MS, `connects at ${connects.map((t) => t - started)}`);
    assert.equal(relayPinFor(ID_A, store).token, "ticket-1");
    assert.equal(relayPinFor(ID_A, store).pendingToken, undefined);
  });

  test("attacker: the stored key changes under the wait -> it stops before any further authenticate or connect (never another pin)", async () => {
    const v = virtualTime();
    const store = ticketStore();
    const log = [];
    const connects = [];
    const first = fakeClient(log);
    const connect = async (o) => (connects.push(o.hostPubKey), fakeClient(log));
    let k = 0;
    const sleep2 = async (ms) => {
      await v.sleep(ms);
      if (++k === 2) {
        // Something rewrites this relay id's pin to another key (a second tab, a tampered store).
        const sess = JSON.parse(store.getItem(session.REMOTE_SESSION_KEY));
        sess.hosts[0].relay.pubKey = keyB.pubB64;
        store.setItem(session.REMOTE_SESSION_KEY, JSON.stringify(sess));
      }
    };
    await assert.rejects(
      awaitRelayApproval({ client: first, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store, connect, clock: v.clock, sleep: sleep2 }),
      RelayPinMismatchError,
    );
    assert.equal(log.length, 1, "one check before the change, none after");
    assert.deepEqual(connects, [], "no connection to any key");
    assert.ok(first.closed);
    // Forget in another tab: the pin is gone -> the wait ends, nothing is sent.
    const store2 = ticketStore();
    const log2 = [];
    const c2 = fakeClient(log2);
    await assert.rejects(
      awaitRelayApproval({ client: c2, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, {
        store: store2,
        connect,
        clock: v.clock,
        sleep: async (ms) => (await v.sleep(ms), session.forgetHost(ID_A, store2)),
      }),
      RelaySessionEndedError,
    );
    assert.equal(log2.length, 0);
  });

  test("the PC turns the ticket down -> a plain message, no retry, the ticket is KEPT (a refusal may be the host's throttle); a held working token is kept and used", async () => {
    const v = virtualTime();
    const store = ticketStore();
    const log = [];
    const first = fakeClient(log, () => Promise.reject(new transport.RelayAuthError("token rejected")));
    await assert.rejects(
      awaitRelayApproval({ client: first, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store, clock: v.clock, sleep: v.sleep }),
      (e) => e instanceof RelaySessionEndedError && /turned down this browser/.test(e.message),
    );
    assert.equal(log.length, 1);
    assert.ok(relayPinFor(ID_A, store), "the pin stays");
    assert.equal(relayPinFor(ID_A, store).pendingToken, "ticket-1", "Tier A R1 #2: a refused ticket is kept (lead keep-the-token rule), Connect can still use it");
    // Already paired (working token) and a new device-minted code was declined: resume with the working token instead.
    const s2 = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, s2, new Date(), "Home PC", { token: "good", pendingToken: "ticket-2" });
    const log2 = [];
    const first2 = fakeClient(log2, () => Promise.reject(new transport.RelayAuthError("token rejected")));
    const resumed = [];
    const connect = async (o) => (resumed.push(o.hostPubKey), fakeClient(log2, async (t) => (t === "good" ? { deviceId: "dev-ok" } : Promise.reject(new transport.RelayAuthError("token rejected")))));
    const r = await awaitRelayApproval({ client: first2, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store: s2, connect, clock: v.clock, sleep: v.sleep });
    assert.equal(r.pending, false);
    assert.deepEqual(resumed, [keyA.pubB64]);
    assert.equal(relayPinFor(ID_A, s2).token, "good", "the working token is never dropped for a refused ticket (X1 R1 L1)");
    assert.equal(relayPinFor(ID_A, s2).pendingToken, "ticket-2", "the refused ticket is not cleared either");
    r.client.close();
  });

  test("idea-1659: a ticket the PC calls 'invalid' is cleared (pin stays); a held working token is kept and used", async () => {
    const v = virtualTime();
    const store = ticketStore();
    const log = [];
    const first = fakeClient(log, () => Promise.reject(new transport.RelayAuthError("token rejected", "invalid")));
    await assert.rejects(
      awaitRelayApproval({ client: first, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store, clock: v.clock, sleep: v.sleep }),
      (e) => e instanceof RelaySessionEndedError && /turned down this browser/.test(e.message),
    );
    assert.ok(relayPinFor(ID_A, store), "the pin stays");
    assert.equal(relayPinFor(ID_A, store).pendingToken, undefined, "the PC said invalid: the ticket is cleared");
    const s2 = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, s2, new Date(), "Home PC", { token: "good", pendingToken: "ticket-2" });
    const log2 = [];
    const first2 = fakeClient(log2, () => Promise.reject(new transport.RelayAuthError("token rejected", "invalid")));
    const connect = async () => fakeClient(log2, async (t) => (t === "good" ? { deviceId: "dev-ok" } : Promise.reject(new transport.RelayAuthError("token rejected", "invalid"))));
    const r = await awaitRelayApproval({ client: first2, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store: s2, connect, clock: v.clock, sleep: v.sleep });
    assert.equal(r.pending, false);
    assert.equal(relayPinFor(ID_A, s2).token, "good", "the working token is kept");
    assert.equal(relayPinFor(ID_A, s2).pendingToken, undefined, "only the invalid ticket went");
    r.client.close();
    // A throttled ticket is kept (same as a missing reason, covered above).
    const s3 = ticketStore();
    const first3 = fakeClient([], () => Promise.reject(new transport.RelayAuthError("token rejected", "throttled")));
    await assert.rejects(
      awaitRelayApproval({ client: first3, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store: s3, clock: v.clock, sleep: v.sleep }),
      RelaySessionEndedError,
    );
    assert.equal(relayPinFor(ID_A, s3).pendingToken, "ticket-1");
  });

  test("abort (Stop waiting / leaving the screen) ends the wait and closes the pending client", async () => {
    const store = ticketStore();
    const log = [];
    const first = fakeClient(log);
    const ctl = new AbortController();
    const p = awaitRelayApproval({ client: first, relayId: ID_A, hostId: "", deviceId: "d", pending: true, label: "Home PC", repointed: false }, { store, pollMs: 5, signal: ctl.signal });
    await sleep(12);
    ctl.abort();
    await assert.rejects(p);
    assert.ok(first.closed);
  });

  test("source: the pair screen runs the wait for a pending code, says 'this browser' (never 'this phone'), and tells the user what happens next", () => {
    const s = src("src/RemotePairScreen.tsx");
    assert.match(s, /if \(r\.pending && hand\) \{[\s\S]*?awaitRelayApproval\(r, \{ signal: ctl\.signal \}\)[\s\S]*?hand\(live\);/);
    assert.match(s, /opens \$\{knownPc \|\| "your PC"\} by itself once you approve/);
    assert.doesNotMatch(s, /Approve this phone/);
    assert.doesNotMatch(src("src/relayFetchShim.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""), /this phone"|on this phone|This phone/);
    assert.doesNotMatch(src("src/remoteRelayConnect.ts"), /This phone already/);
  });
});

// ---- RemotePairScreen: the hand-over props (SSR render of the real component) ----------------------------------------

describe("RemotePairScreen: relay session props", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-relay-pair-screen-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const reactUrl = import.meta.resolve("react");
  const srcUrl = (f) => JSON.stringify(pathToFileURL(join(rootDir, "src", f)).href);
  writeFileSync(join(dir, "diagOverlay.mjs"), "export function diagStep() {}\n");
  writeFileSync(join(dir, "vsTrust.mjs"), "export function nativeTrust() { return null; }\nexport function createTrustClient() { return null; }\n");
  const code = transformSync("RemotePairScreen.tsx", src("src/RemotePairScreen.tsx"), { lang: "tsx", jsx: { runtime: "classic" } })
    .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace('"react"', JSON.stringify(reactUrl))
    .replace('"./remoteRelayTransport"', srcUrl("remoteRelayTransport.ts"))
    .replace('"./remoteRelayConnect"', srcUrl("remoteRelayConnect.ts"))
    .replace('"./relayFetchShim"', srcUrl("relayFetchShim.ts"))
    .replace('"./remoteSession"', srcUrl("remoteSession.ts"))
    .replace('"./diagOverlay"', '"./diagOverlay.mjs"')
    .replace('"./vsTrust"', '"./vsTrust.mjs"');
  writeFileSync(join(dir, "RemotePairScreen.mjs"), code);
  const render = async (props, store) => {
    const { RemotePairScreen } = await import(pathToFileURL(join(dir, "RemotePairScreen.mjs")).href);
    const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true, writable: true });
    try {
      return renderToStaticMarkup(React.createElement(RemotePairScreen, props));
    } finally {
      if (prev) Object.defineProperty(globalThis, "localStorage", prev);
      else delete globalThis.localStorage;
    }
  };

  test("saved relay pins with a token (or a pending ticket) get a Connect-over-relay button; the notice shows as the error", async () => {
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok" });
    const html = await render({ onRelayConnect() {}, onRelaySession() {}, relayNotice: "Disconnected from Home PC." }, store);
    assert.match(html, /data-testid="relay-connect-pc"[^>]*>Connect to Home PC over relay</);
    assert.match(html, /data-testid="pair-error"[^>]*>Disconnected from Home PC\./);
    // Without the runner props: no Connect button, no notice (the APK-only "pairs and reports" behaviour).
    const bare = await render({}, store);
    assert.doesNotMatch(bare, /relay-connect-pc|pair-error/);
    // A pin with neither token nor ticket gets no button.
    const empty = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, empty, new Date(), "Home PC");
    assert.doesNotMatch(await render({ onRelayConnect() {} }, empty), /relay-connect-pc/);
  });

  test("UX R1 #7: an info notice (Disconnect, waiting for approval) is a neutral note, not the red alert", async () => {
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok" });
    const html = await render({ onRelayConnect() {}, onRelaySession() {}, relayNotice: "Disconnected from Home PC.", relayNoticeTone: "info" }, store);
    assert.match(html, /data-testid="relay-done"[^>]*>Disconnected from Home PC\./);
    assert.doesNotMatch(html, /pair-error/);
    // Empty form + saved relay PC: Connect is the primary action, Pair and Scan step back to ghost.
    assert.match(html, /class="btn ok remote-pair-go" data-testid="relay-connect-pc"/);
    assert.match(html, /class="btn ghost remote-pair-go"[^>]*data-testid="pair-go"/);
    assert.ok(html.indexOf("relay-connect-pc") < html.indexOf("scan-qr"), "Connect comes before Scan");
  });

  test("UX R1 #8 (lead decision): after 'didn't accept' the token is kept, so Connect AND Forget both stay on screen", async () => {
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok" });
    const notice = relaySessionErrorMessage(new transport.RelayAuthError("token rejected"), "Home PC");
    const html = await render({ onRelayConnect() {}, onRelaySession() {}, relayNotice: notice }, store);
    assert.match(html, /data-testid="pair-error"[^>]*>Home PC didn(&#x27;|')t accept this browser\. If you removed it there, press Forget Home PC, then make a new code on your phone and open its link\. Otherwise press Connect again in a minute\./);
    assert.match(html, /data-testid="relay-connect-pc"[^>]*>Connect to Home PC over relay</, "Connect stays");
    assert.match(html, /data-testid="forget-relay-pc"[^>]*>Forget Home PC \(relay\)</, "Forget stays");
    // A pin with no token and no ticket (never paired, or Forget on another PC entry) has no Connect but keeps Forget.
    const bare = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, bare, new Date(), "Home PC");
    const h2 = await render({ onRelayConnect() {}, onRelaySession() {} }, bare);
    assert.doesNotMatch(h2, /relay-connect-pc/);
    assert.match(h2, /data-testid="forget-relay-pc"/);
  });

  test("UX R2 #2/#3: each saved relay PC has its own Forget; Forget removes only that PC; the message sits above the folded network form", async () => {
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok-a" });
    saveRelayPin(ID_B, { endpoint: RELAY, pubKey: keyB.pubB64 }, store, new Date(), "Work PC", { token: "tok-b" });
    const html = await render({ onRelayConnect() {}, onRelaySession() {}, relayNotice: "Work PC didn't accept this browser." }, store);
    assert.match(html, /data-testid="forget-relay-pc"[^>]*>Forget Home PC \(relay\)</);
    assert.match(html, /data-testid="forget-relay-pc"[^>]*>Forget Work PC \(relay\)</);
    assert.equal((html.match(/data-testid="forget-relay-pc"/g) || []).length, 2, "one Forget per PC, none extra");
    assert.ok(html.indexOf("pair-error") < html.indexOf("scan-qr"), "message before the network form");
    assert.ok(html.indexOf("forget-relay-pc") < html.indexOf("scan-qr"), "Forget before the network form");
    assert.match(html, /relay-show-network[^>]*>Use a network address instead</);
    assert.match(html, /class="remote-pair-net" hidden=""/);
    // Source: each Forget removes only the id of the PC it sits beside.
    const screen = readFileSync(new URL("../src/RemotePairScreen.tsx", import.meta.url), "utf8");
    assert.match(screen, /forgetHost\(h\.relay!\.hostId \|\| h\.hostId\)/);
    forgetHost(ID_A, store);
    assert.equal(relayPinFor(ID_A, store), null);
    assert.ok(relayPinFor(ID_B, store)?.token, "the other PC is untouched");
  });

  test("idea-1659: after the PC said 'invalid' the token is gone: no Connect, Forget stays, the re-pair message shows", async () => {
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok" });
    connectMod.dropRefusedCredentials(ID_A, keyA.pubB64, store, { token: "tok" });
    const notice = relaySessionErrorMessage(new transport.RelayAuthError("token rejected", "invalid"), "Home PC");
    assert.equal(notice, "Home PC no longer accepts this browser. Pair again with a new link.");
    const html = await render({ onRelayConnect() {}, onRelaySession() {}, relayNotice: notice }, store);
    assert.match(html, /data-testid="pair-error"[^>]*>Home PC no longer accepts this browser\. Pair again with a new link\./);
    assert.doesNotMatch(html, /relay-connect-pc/, "nothing left to connect with");
    assert.match(html, /data-testid="forget-relay-pc"/, "the pin (and Forget) stays");
  });

  test("source: the client clears a token / ticket only behind the PC's 'invalid' (idea-1659), never on any other refusal", () => {
    const shim = src("src/relayFetchShim.ts");
    const conn = src("src/remoteRelayConnect.ts");
    assert.doesNotMatch(shim, /clearRejectedRelayToken/);
    assert.doesNotMatch(shim, /token:\s*null/, "nothing in the shim writes the working token away directly");
    const calls = (text) => text.split("\n").filter((l) => /dropRefusedCredentials\(/.test(l) && !/export function/.test(l));
    assert.ok(calls(shim).length >= 1 && calls(shim).every((l) => /isTokenInvalid\(e\)/.test(l)), calls(shim).join("\n"));
    assert.equal(calls(conn).length, 2);
    assert.ok(calls(conn).every((l) => /tokenDead|ticketDead/.test(l)), calls(conn).join("\n"));
    assert.equal((conn.match(/tokenDead = isTokenInvalid\(e\)/g) || []).length, 1);
    assert.equal((conn.match(/ticketDead = isTokenInvalid\(e\)/g) || []).length, 1);
    assert.match(conn, /if \(tokenDead\) token = "";/, "the only other token clear is the same verdict");
  });
});

describe("relay session pill: placement (UX R1 #1)", () => {
  test("source: the pill sits in app chrome slots, never position:fixed over the app", () => {
    const main = src("src/main.tsx");
    const pill = main.slice(main.indexOf("function RelaySessionPill"), main.indexOf("// Dev-only layout check"));
    assert.ok(pill.length > 200, "RelaySessionPill found");
    assert.doesNotMatch(pill, /position:\s*["']fixed["']/);
    assert.doesNotMatch(pill, /zIndex/);
    const slots = main.slice(main.indexOf("const RELAY_PILL_SLOTS"), main.indexOf("const shown ="));
    assert.match(slots, /boring-sidebar-footer/);
    assert.match(slots, /\.phone-bar/);
    assert.ok(slots.indexOf("boring-sidebar-footer") < slots.indexOf(".phone-bar"), "desktop slot is tried first");
    const css = src("src/styles.css");
    assert.match(css, /\.relay-pill-slot\[data-place="float"\] \{ position: fixed;[^}]*z-index: 50;/, "float only as the loading fallback, low z-index");
  });

  test("source: a live pairing is handed over open (not closed); browser-only device name; LAN path unchanged", () => {
    const s = src("src/RemotePairScreen.tsx");
    assert.match(s, /if \(!r\.pending && hand\) \{\s*hand\(r\);[^\n]*\n\s*return;/, "non-pending + runner: hand over and return before close()");
    assert.match(s, /__TAURI_INTERNALS__ \? undefined : "VibeSquad Browser"/, "the APK keeps its default device name");
    assert.match(s, /deviceName: relayDeviceName\(\)/);
    assert.doesNotMatch(s, /relay session (UI itself )?is not\s+\/\/ built yet|opens in a later build/, "stale 'not built yet' text is gone");
    assert.match(s, /location\.href = pairRedeemUrl\(hostN, codeN, undefined, location\.origin\);/, "LAN/Meshnet still redeems on the PC");
  });
});

// ---- RemotePairScreen: state transitions keep the hook order (Tier A R1 High) -------------------------------------------
// No DOM or test renderer is installed, and renderToStaticMarkup renders once. So the component's "react" import is
// swapped for a small hooks runtime: it calls RemotePairScreen as a plain function, keeps one slot per hook call across
// renders and throws React's own errors when a render calls more, fewer or different hooks than the previous one did.
// The test then drives the component's REAL onClick / onChange / onSubmit handlers from the returned element tree. Effects
// are recorded but not run (as in SSR), so no probe, deep link or network work starts.

describe("RemotePairScreen: moving between the relay screen, the reopening screen and the form keeps the hook order", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-relay-pair-hooks-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const reactUrl = JSON.stringify(import.meta.resolve("react"));
  const srcUrl = (f) => JSON.stringify(pathToFileURL(join(rootDir, "src", f)).href);
  writeFileSync(
    join(dir, "hooks.mjs"),
    `import Real from ${reactUrl};
let cur = null;
const sameDeps = (a, b) => Boolean(a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i])));
function slot(kind) {
  const inst = cur;
  if (!inst) throw new Error("hook called outside a render");
  const i = inst.i++;
  let s = inst.slots[i];
  if (inst.renders > 0 && !s) throw new Error("Rendered more hooks than during the previous render.");
  if (s && s.kind !== kind) throw new Error("React has detected a change in the order of Hooks: " + s.kind + " became " + kind + " (hook " + i + ").");
  if (!s) s = inst.slots[i] = { kind, inst };
  return s;
}
export function useState(init) {
  const s = slot("useState");
  if (!("value" in s)) {
    s.value = typeof init === "function" ? init() : init;
    s.set = (v) => {
      s.value = typeof v === "function" ? v(s.value) : v;
      s.inst.dirty = true;
    };
  }
  return [s.value, s.set];
}
export function useRef(v) {
  const s = slot("useRef");
  if (!("ref" in s)) s.ref = { current: v };
  return s.ref;
}
export function useCallback(fn, deps) {
  const s = slot("useCallback");
  if (!("fn" in s) || !sameDeps(s.deps, deps)) Object.assign(s, { fn, deps });
  return s.fn;
}
export function useMemo(make, deps) {
  const s = slot("useMemo");
  if (!("val" in s) || !sameDeps(s.deps, deps)) Object.assign(s, { val: make(), deps });
  return s.val;
}
export function useEffect() { slot("useEffect"); }
export function useLayoutEffect() { slot("useLayoutEffect"); }
export default { createElement: Real.createElement, Fragment: Real.Fragment };
export function mount(Component, props) {
  const inst = { slots: [], i: 0, renders: 0, count: 0, dirty: false, out: null };
  const render = () => {
    inst.i = 0;
    cur = inst;
    try {
      inst.out = Component(props);
    } finally {
      cur = null;
    }
    if (inst.renders > 0 && inst.i < inst.count) throw new Error("Rendered fewer hooks than expected. This may be caused by an accidental early return statement.");
    inst.count = inst.i;
    inst.renders++;
  };
  render();
  return {
    inst,
    get tree() { return inst.out; },
    flush() {
      for (let n = 0; inst.dirty; n++) {
        if (n > 50) throw new Error("render loop");
        inst.dirty = false;
        render();
      }
    },
  };
}
`,
  );
  // The live pairing fragment the screen reads at mount: the real module, with pairingFragment made settable.
  writeFileSync(
    join(dir, "fragment.mjs"),
    `export * from ${srcUrl("remoteRelayTransport.ts")};\nexport let pairingFragment = null;\nexport function setPairingFragment(f) { pairingFragment = f; }\n`,
  );
  writeFileSync(join(dir, "diagOverlay.mjs"), "export function diagStep() {}\n");
  writeFileSync(join(dir, "vsTrust.mjs"), "export function nativeTrust() { return null; }\nexport function createTrustClient() { return null; }\n");
  const hooksUrl = JSON.stringify(pathToFileURL(join(dir, "hooks.mjs")).href);
  const code = transformSync("RemotePairScreen.tsx", src("src/RemotePairScreen.tsx"), { lang: "tsx", jsx: { runtime: "classic" } })
    .code.replace(/^/, `import React from ${hooksUrl};\n`)
    .replace('"react"', hooksUrl)
    .replace('"./remoteRelayTransport"', '"./fragment.mjs"')
    .replace('"./remoteRelayConnect"', srcUrl("remoteRelayConnect.ts"))
    .replace('"./relayFetchShim"', srcUrl("relayFetchShim.ts"))
    .replace('"./remoteSession"', srcUrl("remoteSession.ts"))
    .replace('"./diagOverlay"', '"./diagOverlay.mjs"')
    .replace('"./vsTrust"', '"./vsTrust.mjs"');
  writeFileSync(join(dir, "RemotePairScreen.mjs"), code);

  const load = async () => ({
    ...(await import(pathToFileURL(join(dir, "hooks.mjs")).href)),
    ...(await import(pathToFileURL(join(dir, "fragment.mjs")).href)),
    ...(await import(pathToFileURL(join(dir, "RemotePairScreen.mjs")).href)),
  });
  /** Every host element (string type) in the tree; function components (QrScanner) are left unexpanded. */
  const walk = (node, out = []) => {
    if (Array.isArray(node)) node.forEach((n) => walk(n, out));
    else if (node && typeof node === "object" && "props" in node) {
      if (typeof node.type === "string") out.push(node);
      walk(node.props.children, out);
    }
    return out;
  };
  const text = (node) =>
    Array.isArray(node) ? node.map(text).join("") : node == null || typeof node === "boolean" ? "" : typeof node === "object" ? text(node.props?.children) : String(node);
  const byTestId = (tree, id) => walk(tree).find((e) => e.props["data-testid"] === id);
  const byText = (tree, type, t) => walk(tree).find((e) => e.type === type && text(e).trim() === t);
  const withGlobals = async (store, fn) => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true, writable: true });
    try {
      return await fn();
    } finally {
      if (prev) Object.defineProperty(globalThis, "localStorage", prev);
      else delete globalThis.localStorage;
    }
  };
  const relayFragment = () => parseRelayPairingLink(link.buildBrowserRelayPairingLink({ hostId: ID_A, pub: keyA.pubB64, relay: RELAY, code: "123456" }));

  test("harness check: it throws React's errors for a hook after an early return", async () => {
    const { mount, useState } = await load();
    const Bad = () => {
      const [flag, setFlag] = useState(true);
      Bad.set = setFlag;
      if (flag) return null;
      useState(0);
      return null;
    };
    const m = mount(Bad, {});
    Bad.set(false);
    assert.throws(() => m.flush(), /Rendered more hooks than during the previous render/);
  });

  test("relay link -> 'Use a network address instead' -> the network form -> paste a relay link -> the relay screen again", async () => {
    const { mount, setPairingFragment, RemotePairScreen } = await load();
    await withGlobals(fakeStore(), async () => {
      setPairingFragment(relayFragment());
      try {
        const m = mount(RemotePairScreen, {});
        assert.ok(byTestId(m.tree, "relay-pair-short"), "starts on the relay short screen");
        byTestId(m.tree, "relay-use-network").props.onClick();
        m.flush(); // c38c9243: "Rendered more hooks than during the previous render."
        assert.ok(byTestId(m.tree, "pair-host"), "the network form shows");
        assert.ok(!byTestId(m.tree, "relay-pair-short"));
        // Form -> a relay link arrives (paste + Pair, the same apply() a scan or deep link runs).
        byTestId(m.tree, "pair-link").props.onChange({ target: { value: link.buildBrowserRelayPairingLink({ hostId: ID_A, pub: keyA.pubB64, relay: RELAY, code: "654321" }) } });
        m.flush();
        walk(m.tree).find((e) => e.type === "form").props.onSubmit({ preventDefault() {} });
        m.flush(); // c38c9243: "Rendered fewer hooks than expected."
        assert.ok(byTestId(m.tree, "relay-pair-short"), "back on the relay screen");
        assert.match(text(byTestId(m.tree, "relay-confirm")), /Code 654 321/);
        assert.ok(m.inst.renders >= 4);
      } finally {
        setPairingFragment(null);
      }
    });
  });

  test("a plain form (no link at load) -> a relay link arrives -> the relay screen", async () => {
    const { mount, RemotePairScreen } = await load();
    await withGlobals(fakeStore(), async () => {
      const m = mount(RemotePairScreen, {});
      assert.ok(byTestId(m.tree, "pair-host"), "starts on the form");
      byTestId(m.tree, "pair-link").props.onChange({ target: { value: link.buildBrowserRelayPairingLink({ hostId: ID_A, pub: keyA.pubB64, relay: RELAY, code: "123456" }) } });
      m.flush();
      walk(m.tree).find((e) => e.type === "form").props.onSubmit({ preventDefault() {} });
      m.flush(); // c38c9243: "Rendered fewer hooks than expected."
      assert.ok(byTestId(m.tree, "relay-pair-short"), "the relay screen shows");
    });
  });

  test("returning browser: the folded form opens with 'Use a network address instead' (the hook that moved)", async () => {
    const { mount, RemotePairScreen } = await load();
    const store = fakeStore();
    saveRelayPin(ID_A, { endpoint: RELAY, pubKey: keyA.pubB64 }, store, new Date(), "Home PC", { token: "tok" });
    await withGlobals(store, async () => {
      const m = mount(RemotePairScreen, { onRelayConnect() {}, onRelaySession() {} });
      const net = () => walk(m.tree).find((e) => e.props.className === "remote-pair-net");
      assert.equal(net().props.hidden, true, "folded");
      byTestId(m.tree, "relay-show-network").props.onClick();
      m.flush();
      assert.equal(net().props.hidden, false, "unfolded");
      assert.ok(!byTestId(m.tree, "relay-show-network"));
    });
  });

  test("APK reopening a saved PC -> 'Pair a different PC' -> the form; and -> 'Forget' -> the form", async () => {
    const { mount, RemotePairScreen } = await load();
    for (const press of ["Pair a different PC", "Forget 192.168.1.20:4180"]) {
      const store = fakeStore();
      session.saveSession("192.168.1.20:4180", store, new Date(), "", "");
      await withGlobals(store, async () => {
        const m = mount(RemotePairScreen, {});
        assert.match(text(walk(m.tree).find((e) => e.type === "h1")), /Connecting to 192\.168\.1\.20:4180/, "starts on the reopening screen");
        byText(m.tree, "button", press).props.onClick();
        m.flush(); // c38c9243: "Rendered more hooks than during the previous render."
        assert.ok(byTestId(m.tree, "pair-host"), `${press}: the form shows`);
        if (press.startsWith("Forget")) assert.equal(session.readSession(store)?.hosts.length ?? 0, 0, "the PC is forgotten");
        else assert.ok(byTestId(m.tree, "reconnect-pc"), "the saved PC keeps its Reconnect");
      });
    }
  });

  test("source: no hook call after the first early return in RemotePairScreen", () => {
    const s = src("src/RemotePairScreen.tsx");
    const start = s.indexOf("export function RemotePairScreen(");
    const body = s.slice(start, s.indexOf("\n}\n", start)); // the component body only (QrScanner below has its own hooks)
    const afterReturn = body.slice(body.indexOf("\n  if (reopening && saved) {"));
    assert.ok(afterReturn.length < body.length, "anchor found");
    assert.doesNotMatch(afterReturn, /\buse(State|Effect|Ref|Callback|Memo|LayoutEffect|Context|Reducer)\(/);
  });
});

// ---- boot order, SRI build, no service worker -------------------------------------------------------------------------

describe("remote build: fragment stripped first, SRI on the remote build only, no service worker", () => {
  test("main.tsx: the first import is ./remoteRelayTransport (strips #hostId=&pub=&relay=&code= before any app module)", () => {
    const main = src("src/main.tsx");
    const first = /^import\s[^;]*?from\s+["']([^"']+)["'];|^import\s+["']([^"']+)["'];/m.exec(main);
    assert.equal(first?.[1] ?? first?.[2], "./remoteRelayTransport");
    assert.equal(/^import /m.exec(main)?.index, main.indexOf('import { pairingFragment } from "./remoteRelayTransport"'), "no import statement above it");
    assert.doesNotMatch(src("src/remoteRelayTransport.ts").replace(/\/\/.*$/gm, ""), /from\s+["']\.\//, "the transport imports no app module");
  });

  test("main.tsx: relay auto-resume never runs while a LAN/Meshnet host is active, after Disconnect, or with a link in the URL", () => {
    const main = src("src/main.tsx");
    assert.match(main, /if \(pairingFragment \|\| ss\(\(s\) => s\.getItem\(NO_RESUME_KEY\)\)\) return null;/);
    assert.match(main, /if \(!s \|\| activeMeshnetHost\(s\)\) return null;/);
    assert.match(main, /reconnect: async \(\) => \(await resumeRelaySession\(r\.relayId\)\)\.client/, "reconnect only from the stored pin");
  });

  test("vite.config.ts: the SRI plugin is in the remote build's plugin list only", async () => {
    const cfgMod = await import("../vite.config.ts");
    const prev = process.env.VITE_VS_REMOTE;
    delete process.env.VITE_VS_REMOTE;
    try {
      const names = (mode) => cfgMod.default({ mode, command: "build" }).plugins.flat(Infinity).map((p) => p?.name);
      assert.ok(!names("production").includes("vibesquad-remote-sri"), "desktop build: no SRI rewrite");
      assert.ok(!names("development").includes("vibesquad-remote-sri"));
      assert.ok(names("remote").includes("vibesquad-remote-sri"), "remote build: SRI rewrite");
    } finally {
      if (prev === undefined) delete process.env.VITE_VS_REMOTE;
      else process.env.VITE_VS_REMOTE = prev;
    }
    const p = cfgMod.remoteSriPlugin();
    assert.equal(p.apply, "build");
  });

  test("remoteSriPlugin: inline script moved to a file, integrity on every script/stylesheet/modulepreload, manifest covers lazy chunks", async () => {
    const { remoteSriPlugin, sriIntegrity } = await import("../vite.config.ts");
    const out = join(home, "dist-sri");
    mkdirSync(join(out, "assets"), { recursive: true });
    const files = { "assets/index-a.js": "console.log('main')", "assets/vendor-b.js": "export const v=1", "assets/lazy-c.js": "export const lazy=1", "assets/index-d.css": "body{}" };
    for (const [f, c] of Object.entries(files)) writeFileSync(join(out, f), c);
    writeFileSync(
      join(out, "index.html"),
      `<!doctype html><html><head><script>\n  document.documentElement.dataset.theme = "dark";\n</script>` +
        `<script type="module" crossorigin src="./assets/index-a.js"></script>` +
        `<link rel="modulepreload" crossorigin href="./assets/vendor-b.js">` +
        `<link rel="stylesheet" crossorigin href="./assets/index-d.css">` +
        `<link rel="icon" href="./vibesquad.ico"><link rel="manifest" href="./manifest.webmanifest"></head><body></body></html>`,
    );
    const p = remoteSriPlugin();
    p.configResolved({ root: home, base: "./", build: { outDir: "dist-sri" } });
    p.writeBundle({}, Object.fromEntries(Object.keys(files).map((f) => [f, { type: "chunk" }])));
    const html = readFileSync(join(out, "index.html"), "utf8");
    assert.doesNotMatch(html, /<script>[^<]/, "no inline script left (the relay CSP has no 'unsafe-inline')");
    const inline = readdirSync(join(out, "assets")).find((f) => /^inline-[0-9a-f]{10}\.js$/.test(f));
    assert.ok(inline, "the theme snippet became a file");
    assert.match(readFileSync(join(out, "assets", inline), "utf8"), /dataset\.theme = "dark"/);
    const sri = (f) => sriIntegrity(readFileSync(join(out, f)));
    assert.equal(sri("assets/index-a.js"), `sha384-${createHash("sha384").update("console.log('main')").digest("base64")}`);
    for (const f of [`assets/${inline}`, "assets/index-a.js", "assets/vendor-b.js", "assets/index-d.css"]) {
      assert.ok(html.includes(`${f}" integrity="${sri(f)}" crossorigin="anonymous"`) || new RegExp(`${f.replace(/[.]/g, "\\.")}"[^>]*integrity="${sri(f).replace(/[+/]/g, "\\$&")}"`).test(html), `integrity for ${f}`);
    }
    assert.equal((html.match(/integrity=/g) ?? []).length, 4, "one integrity per script / stylesheet / modulepreload; icon + manifest untouched");
    assert.equal((html.match(/crossorigin/g) ?? []).length, 4, "no duplicated crossorigin attribute");
    const manifest = JSON.parse(readFileSync(join(out, "sri-manifest.json"), "utf8"));
    assert.equal(manifest.algorithm, "sha384");
    assert.equal(manifest.files["assets/lazy-c.js"], sri("assets/lazy-c.js"), "lazy chunks are covered by the manifest");
    assert.equal(manifest.files[`assets/${inline}`], sri(`assets/${inline}`));
    assert.equal(manifest.files["index.html"], sri("index.html"));

    // An inline module script cannot run under the relay CSP: the build fails instead of shipping a broken page.
    writeFileSync(join(out, "index.html"), `<html><head><script type="module">import "x"</script><script src="./assets/index-a.js"></script></head></html>`);
    assert.throws(() => p.writeBundle({}, {}), /cannot run under the relay CSP/);
    // attacker-ish: a script tag pointing outside the build has nothing to hash: refuse rather than ship it untagged.
    writeFileSync(join(out, "index.html"), `<html><head><script src="https://cdn.example/x.js"></script></head></html>`);
    assert.throws(() => p.writeBundle({}, {}), /not a build asset/);
    writeFileSync(join(out, "index.html"), `<html><head><script src="../outside.js"></script></head></html>`);
    assert.throws(() => p.writeBundle({}, {}), /not a build asset/);
  });

  test("no service worker in the remote build: every register() call is behind isRemote(), and only notifications.tsx registers", () => {
    const hits = [];
    const walk = (d) => {
      for (const e of readdirSync(join(rootDir, d), { withFileTypes: true })) {
        const rel = `${d}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (/\.(tsx?|mjs|js)$/.test(e.name) && /serviceWorker\s*\.\s*register\s*\(/.test(src(rel))) hits.push(rel);
      }
    };
    walk("src");
    assert.deepEqual(hits, ["src/notifications.tsx"]);
    const n = src("src/notifications.tsx");
    const sites = [...n.matchAll(/serviceWorker\s*\.\s*register\s*\(/g)].map((m) => m.index);
    assert.equal(sites.length, 2);
    for (const at of sites) {
      // The nearest guard above each call site returns early in the remote build.
      const before = n.slice(Math.max(0, at - 600), at);
      assert.match(before, /if \(isRemote\(\) \|\| typeof window === "undefined" \|\| !\("serviceWorker" in navigator\)\) return( null)?;/, `guard before register at ${at}`);
    }
    assert.match(src("src/remoteSession.ts"), /export function isRemote\(\): boolean \{\s*return BUILD_REMOTE;/, "isRemote is the build constant (true for dist-remote)");
  });
});
