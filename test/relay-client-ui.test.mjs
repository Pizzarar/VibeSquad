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
const { connectWithRelayLink, parseRelayPairingLink } = await import("../src/remoteRelayConnect.ts");
const session = await import("../src/remoteSession.ts");
const transport = await import("../src/remoteRelayTransport.ts");
const { relayPathFor, createSseParser, installRelayFetchShim, resumeRelaySession, isFatalRelayError, relaySessionErrorMessage, RelaySessionEndedError } = shimMod;
const { relayPinFor, saveRelayPin, RelayPinMismatchError } = session;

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
function startHost(relay, { key = keyA, id = ID_A } = {}) {
  const tokens = new Map(); // token -> deviceId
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
      tokens.set(token, deviceId);
      return { deviceId, token };
    },
    authenticate: async (t) => {
      seen.authenticate.push(t);
      const d = tokens.get(t);
      return d && !revoked.has(d) ? { deviceId: d } : null;
    },
    isRevoked: (d) => revoked.has(d),
    handleHttp: tunnel.createInProcessDispatcher(listener),
    openWs: tunnel.createInProcessStreamBridge(listener),
  });
  host.start();
  return { host, seen, clock, revoke: (d) => (revoked.add(d), host.revoke(d)) };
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

  test("attacker: a revoked token ends the session (onFatal, shim uninstalled) instead of retrying, with a plain message", async () => {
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
    assert.ok(fatal[0] instanceof transport.RelayAuthError);
    assert.ok(isFatalRelayError(fatal[0]));
    assert.match(relaySessionErrorMessage(fatal[0]), /no longer accepts this browser/);
    assert.equal(win.fetch, nativeFetch, "the shim is gone when onFatal runs");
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

  test("source: a live pairing is handed over open (not closed); browser-only device name; LAN path unchanged", () => {
    const s = src("src/RemotePairScreen.tsx");
    assert.match(s, /if \(!r\.pending && hand\) \{\s*hand\(r\);[^\n]*\n\s*return;/, "non-pending + runner: hand over and return before close()");
    assert.match(s, /__TAURI_INTERNALS__ \? undefined : "VibeSquad Browser"/, "the APK keeps its default device name");
    assert.match(s, /deviceName: relayDeviceName\(\)/);
    assert.doesNotMatch(s, /relay session (UI itself )?is not\s+\/\/ built yet|opens in a later build/, "stale 'not built yet' text is gone");
    assert.match(s, /location\.href = pairRedeemUrl\(hostN, codeN, undefined, location\.origin\);/, "LAN/Meshnet still redeems on the PC");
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
