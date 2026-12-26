// idea-2375 (@and, Tier A): a relayed fetch() that asks for text/event-stream streams through the host's SSE bridge
// (client.openWebSocket -> createInProcessStreamBridge) instead of the buffering http frame (createInProcessDispatcher,
// which holds the body and answers 504 at its cap). Runs the real shim (src/relayFetchShim.ts), the real client
// (src/remoteRelayTransport.ts connectRelay) and the real createRelayHost over the in-memory fake relay, with the
// buffered cap shortened to 80 ms instead of waiting 60 s. Attacker cases are named "attacker:". No network.
// Run: node --test test/relay-fetch-stream.test.mjs
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { connectRelay as connectRelayStrict } from "../src/remoteRelayTransport.ts";
import { installRelayFetchShim, isRelaySessionActive, isRelayStreamRequest, isTryFrameUrl, RELAY_STREAM_MAX_BUFFERED_BYTES } from "../src/relayFetchShim.ts";
import { LOG_STREAM_MAX_FAILURES, resumableLogStream, resumableTerminalStream, STREAM_ACCEPT } from "../src/terminalStream.ts";
import { createInProcessDispatcher, createInProcessStreamBridge, createRelayHost, loadOrCreateHostKeypair } from "../server/relay-tunnel.mjs";
import { makeRelay } from "./helpers/fake-relay.mjs";

const tmp = mkdtempSync(join(tmpdir(), "vs-relay-fetch-stream-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const HOST_ID = "host-stream-1";
const hostKey = loadOrCreateHostKeypair(join(tmp, "host-keypair.json"));
const PAGE = "https://relay.example/";
const BUFFER_CAP_MS = 80; // stands in for createInProcessDispatcher's 60 s default
const TERM = "/__vibesquad/terminals/tm-0123456789ab/stream";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000, what = "condition") => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
};
const sse = (obj, event) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(obj)}\n\n`;

/**
 * A host whose request listener has a terminals-api-shaped stream route (subscribe + ?since=<n> + 404 for an unknown id),
 * an SSE route that never ends, a binary route and a JSON route. Records every request the listener ran and every close.
 */
function startHost(relay, over = {}, { streamMaxBytes } = {}) {
  const seen = { reqs: [], closed: [], http: [] };
  const clock = { t: Date.now() };
  const revoked = new Set();
  const term = { out: [], subs: new Set() }; // a fake shell: out[i] is chunk i+1 (cursor n = i+1)
  const listener = async (req, res) => {
    const u = new URL(req.url, "http://x");
    seen.reqs.push({ url: req.url, method: req.method, deviceId: req.relayDevice?.id, local: req.socket.localAddress, accept: req.headers.accept });
    req.on("close", () => seen.closed.push(req.url));
    if (u.pathname === TERM) {
      const since = u.searchParams.has("since") ? Number(u.searchParams.get("since")) : 0;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = since; i < term.out.length; i++) res.write(sse({ d: term.out[i], n: i + 1 }));
      const sub = (i) => res.write(sse({ d: term.out[i], n: i + 1 }));
      term.subs.add(sub);
      req.on("close", () => term.subs.delete(sub));
      return;
    }
    if (u.pathname.startsWith("/__vibesquad/terminals/")) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end('{"error":"not found"}');
    }
    if (u.pathname === "/api/slow-events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
      const t = setTimeout(() => res.write(sse({ late: true })), BUFFER_CAP_MS * 3); // well past the buffered cap
      req.on("close", () => clearTimeout(t));
      return;
    }
    if (u.pathname === "/api/binary") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.write(Buffer.from([0, 1, 2, 255]));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.http.push({ method: req.method, url: req.url });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, url: req.url, deviceId: req.relayDevice?.id }));
  };
  const handleHttp = createInProcessDispatcher(listener, { timeoutMs: BUFFER_CAP_MS });
  const openWs = createInProcessStreamBridge(listener, { maxBodyBytes: streamMaxBytes });
  const host = createRelayHost({
    endpoint: "wss://relay.example/",
    hostId: HOST_ID,
    hostKey,
    WebSocketImpl: relay.Sock,
    setTimeoutFn: () => 0, // no host-side reconnect / auth timers
    clearTimeoutFn: () => {},
    rand: () => 0.5,
    now: () => clock.t,
    redeem: async ({ code }) => (code === "123456" && !revoked.has("dev-1") ? { deviceId: "dev-1", token: "tok-1" } : null),
    authenticate: async (t) => (t === "tok-1" && !revoked.has("dev-1") ? { deviceId: "dev-1" } : null),
    isRevoked: (d) => revoked.has(d),
    handleHttp: async (r) => (seen.http.push({ via: "handleHttp", path: r.path }), handleHttp(r)),
    openWs: async (o) => (seen.reqs.push({ via: "openWs", path: o.path }), openWs(o)),
    ...over,
  });
  host.start();
  const write = (d) => {
    term.out.push(d);
    for (const s of term.subs) s(term.out.length - 1);
  };
  return { host, seen, clock, revoked, write, term };
}

const connect = (relay) => connectRelayStrict({ requireSelfCertifiedHostId: false, endpoint: "wss://relay.example", hostId: HOST_ID, hostPubKey: hostKey.pubB64, WebSocketImpl: relay.Sock, timeoutMs: 400 });
async function paired(relay) {
  const c = await connect(relay);
  await c.redeem("123456", "Pixel");
  return c;
}

async function shimmed(relay, opts = {}) {
  await sleep(5); // the host's relay socket opens on a microtask
  const connects = { n: 0 };
  const win = { fetch: async (u) => new Response(`network:${u}`), location: { href: PAGE } };
  const shim = installRelayFetchShim({
    client: await paired(relay),
    reconnect: async () => (connects.n++, paired(relay)),
    win,
    minBackoffMs: 5,
    maxBackoffMs: 20,
    ...opts,
  });
  return { win, shim, connects };
}

const streamsOpened = (seen) => seen.reqs.filter((r) => r.via === "openWs");
const httpFrames = (seen) => seen.http.filter((r) => r.via === "handleHttp");

describe("isRelayStreamRequest: the narrow opt-in rule", () => {
  test("only a GET whose Accept names text/event-stream streams", () => {
    const h = (accept) => new Headers(accept == null ? {} : { accept });
    assert.equal(isRelayStreamRequest("GET", h("text/event-stream")), true);
    assert.equal(isRelayStreamRequest("get", h("application/json, Text/Event-Stream;q=0.9")), true);
    assert.equal(isRelayStreamRequest("GET", h(null)), false, "no Accept: buffered");
    assert.equal(isRelayStreamRequest("GET", h("application/json")), false);
    assert.equal(isRelayStreamRequest("GET", h("text/event-streamx")), false);
    assert.equal(isRelayStreamRequest("GET", h("*/*")), false, "a wildcard is not an ask for a stream");
    for (const m of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) assert.equal(isRelayStreamRequest(m, h("text/event-stream")), false, `${m} never streams`);
  });
});

describe("relayed fetch streaming over the SSE bridge", () => {
  test("isRelaySessionActive tracks install/uninstall per window", async () => {
    const relay = makeRelay();
    startHost(relay);
    const otherWin = { fetch: async () => new Response("ok"), location: { href: PAGE } };
    assert.equal(isRelaySessionActive(otherWin), false);
    const { win, shim } = await shimmed(relay);
    assert.equal(isRelaySessionActive(win), true);
    assert.equal(isRelaySessionActive(otherWin), false);
    shim.uninstall();
    assert.equal(isRelaySessionActive(win), false);
    // Double uninstall must not underflow or break future sessions
    shim.uninstall();
    assert.equal(isRelaySessionActive(win), false);
  });

  test("a stream delivers chunks as the host writes them, well past the buffered cap; the same request without the Accept still 504s", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);

    const t0 = Date.now();
    const res = await win.fetch("/api/slow-events", { headers: STREAM_ACCEPT });
    assert.equal(res.status, 200);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    assert.equal((await reader.read()).value, ": open\n\n", "the first chunk arrives at once");
    assert.ok(Date.now() - t0 < BUFFER_CAP_MS, "before the cap");
    let text = "";
    while (!text.includes('"late":true')) text += (await reader.read()).value;
    assert.ok(Date.now() - t0 >= BUFFER_CAP_MS * 2, "a chunk written after the cap still arrived on the same open stream");
    assert.equal(streamsOpened(h.seen).length, 1);
    assert.equal(httpFrames(h.seen).length, 0, "no http frame was used");
    await reader.cancel();

    // Control: the identical GET without the opt-in takes the buffered http frame and gets the cap's 504 with no body.
    const buffered = await win.fetch("/api/slow-events");
    assert.equal(buffered.status, 504);
    assert.equal(await buffered.text(), "");
    assert.equal(httpFrames(h.seen).length, 1);
    shim.uninstall();
    h.host.stop();
  });

  test("plain fetches keep the buffered path: JSON GET, Accept: application/json and a POST that asks for event-stream", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    assert.deepEqual(await (await win.fetch("/api/teams")).json(), { ok: true, url: "/api/teams", deviceId: "dev-1" });
    assert.equal((await win.fetch("/api/teams", { headers: { accept: "application/json" } })).status, 200);
    assert.equal((await win.fetch("/api/teams", { method: "POST", headers: { accept: "text/event-stream" }, body: "{}" })).status, 200);
    assert.equal(httpFrames(h.seen).length, 3);
    assert.equal(streamsOpened(h.seen).length, 0, "nothing opened a stream");
    // Non-relayed URLs still go to the network untouched, Accept or not.
    assert.equal(await (await win.fetch("/assets/app.js", { headers: STREAM_ACCEPT })).text(), "network:/assets/app.js");
    shim.uninstall();
    h.host.stop();
  });

  test("the stream runs as the paired device on a non-loopback synthetic socket, like an http frame", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    h.write("hello");
    const res = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value, /"d":"hello"/);
    const r = h.seen.reqs.find((x) => x.url === TERM);
    assert.equal(r.deviceId, "dev-1");
    assert.equal(r.local, "relay", "never a loopback socket");
    assert.equal(r.method, "GET");
    await reader.cancel();
    shim.uninstall();
    h.host.stop();
  });

  test("abort closes both ends: the reader rejects with AbortError and the host's request closes; reader.cancel() closes the host side too", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    h.write("a");
    const ac = new AbortController();
    const res = await win.fetch(TERM, { headers: STREAM_ACCEPT, signal: ac.signal });
    const reader = res.body.getReader();
    assert.ok((await reader.read()).value.length > 0);
    ac.abort();
    await assert.rejects(reader.read(), (e) => e?.name === "AbortError");
    await until(() => h.seen.closed.includes(TERM), 5000, "host-side request closed after abort");
    assert.equal(h.term.subs.size, 0, "the host unsubscribed");

    // Aborted while the open is still in flight: rejects like native fetch, and the late-opened stream is closed.
    const ac2 = new AbortController();
    const p = win.fetch(TERM, { headers: STREAM_ACCEPT, signal: ac2.signal });
    ac2.abort();
    await assert.rejects(p, (e) => e?.name === "AbortError");
    await until(() => h.seen.closed.filter((u) => u === TERM).length === streamsOpened(h.seen).length, 5000, "the late stream closed");

    // reader.cancel() through a pipe (what terminalStream does in its finally) closes the host side too.
    const res3 = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const r3 = res3.body.pipeThrough(new TextDecoderStream()).getReader();
    await r3.read();
    const before = h.seen.closed.length;
    await r3.cancel();
    await until(() => h.seen.closed.length > before, 5000, "host-side request closed after cancel");
    assert.equal(h.term.subs.size, 0);
    assert.equal(h.host.status().sessions, 1, "only the streams ended, not the session");
    shim.uninstall();
    h.host.stop();
  });

  test("a session drop and a rekey error the open body (never a silent hang)", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim, connects } = await shimmed(relay);
    h.write("x");
    const res = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const reader = res.body.getReader();
    await reader.read();
    for (const s of [...relay.clients.values()]) s.close(); // the client's relay socket drops
    await assert.rejects(reader.read(), (e) => e instanceof TypeError && /relay/.test(e.message));
    await until(() => connects.n >= 1 && shim.state === "live", 5000, "shim reconnected");

    // Rekey: the host's session clock runs past maxSessionMs, so its next record is { t: "rekey" } and the session ends.
    const res2 = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const reader2 = res2.body.getReader();
    await reader2.read();
    h.clock.t += 25 * 60 * 60 * 1000;
    h.write("y"); // the host's next send on this session hits the rekey
    await assert.rejects(reader2.read(), (e) => e instanceof TypeError);
    shim.uninstall();
    h.host.stop();
  });

  test("resumableTerminalStream over the relay: output streams, a dropped session resumes with ?since=<n> (no lost, no repeated output); 404 is gone", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    const urls = [];
    const got = [];
    const events = [];
    const fetchImpl = (url, init) => (urls.push({ url, accept: init.headers.accept }), win.fetch(url, init));
    h.write("one");
    const stop = resumableTerminalStream(TERM, { onData: (d) => got.push(d), onExit: () => events.push("exit"), onGone: () => events.push("gone"), onGap: () => events.push("gap") }, { fetchImpl, backoffMs: [5] });
    await until(() => got.length === 1, 5000, "first output");
    h.write("two");
    await until(() => got.length === 2, 5000, "live output");
    for (const s of [...relay.clients.values()]) s.close(); // drop the session mid-stream
    h.write("three"); // written while the pane is disconnected
    await until(() => got.length === 3, 5000, "resumed output");
    h.write("four");
    await until(() => got.length === 4, 5000, "output after resume");
    assert.deepEqual(got, ["one", "two", "three", "four"]);
    assert.deepEqual(events, []);
    assert.equal(urls[0].url, TERM);
    assert.ok(urls.some((u) => u.url === `${TERM}?since=2`), `resumed from the cursor: ${urls.map((u) => u.url).join(" ")}`);
    assert.ok(urls.every((u) => u.accept === "text/event-stream"));
    assert.equal(httpFrames(h.seen).length, 0, "never the buffered frame");
    stop();
    await until(() => h.term.subs.size === 0, 5000, "stop() closed the host stream");

    // A shell that is gone (404 before any body) reaches onGone, not a retry loop.
    const gone = [];
    const stop2 = resumableTerminalStream("/__vibesquad/terminals/tm-ffffffffffff/stream", { onData() {}, onExit() {}, onGone: () => gone.push(1), onGap() {} }, { fetchImpl: (u, i) => win.fetch(u, i), backoffMs: [5] });
    await until(() => gone.length === 1, 5000, "onGone");
    stop2();
    shim.uninstall();
    h.host.stop();
  });

  test("the bridge's text-only rule holds: a binary stream is refused on the fetch path, not passed through", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    await assert.rejects(win.fetch("/api/binary", { headers: STREAM_ACCEPT }), (e) => e instanceof TypeError && /binary/.test(e.message));
    await until(() => h.seen.closed.includes("/api/binary"), 5000, "binary stream closed on the host");
    shim.uninstall();
    h.host.stop();
  });
});

describe("attacker: the stream path applies the same allowlist and device auth as http frames", () => {
  test("attacker: denied and out-of-root paths are refused by the host before any handler runs (shim gets 403)", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    // Under the shim's relayed prefixes, but on the host's deny list or not canonical: the host answers ws-open-res ok:false.
    for (const p of ["/__vibesquad/first-run", "/__vibesquad/local-image?path=/etc/passwd", "/__vibesquad/pair/redeem", "/__vibesquad/enter", "/api/%252e%252e/x"]) {
      const res = await win.fetch(p, { headers: STREAM_ACCEPT });
      assert.equal(res.status, 403, p);
      assert.equal(res.body, null);
    }
    // A raw (paired) client asking for paths outside RELAY_ALLOWED_ROOTS: refused the same way.
    const c = await paired(relay);
    for (const p of ["/etc/passwd", "/", "/sw.js", "/assets/x.js", "//evil.example/api/x", "/api/../etc/passwd", "/__vibesquad/%2e%2e/first-run", "relative"]) {
      await assert.rejects(c.openWebSocket(p), /ws denied/, p);
    }
    assert.equal(streamsOpened(h.seen).length, 0, "openWs (and so the request listener) never ran");
    assert.equal(h.seen.reqs.length, 0);
    c.close();
    shim.uninstall();
    h.host.stop();
  });

  test("attacker: an unauthenticated session cannot open a stream (session closed); a revoked device's stream is cut and cannot reopen", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    await sleep(5);
    const anon = await connect(relay);
    let anonClosed = false;
    anon.onclose = () => (anonClosed = true);
    await assert.rejects(anon.openWebSocket(TERM));
    assert.ok(anonClosed, "a stream before auth is a protocol violation: the session is closed");
    assert.equal(h.seen.reqs.length, 0, "no handler ran");

    const fatal = [];
    const { win, shim } = await shimmed(relay, { reconnect: async () => paired(relay), onFatal: (e) => fatal.push(e), maxAttempts: 2 });
    h.write("x");
    const res = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const reader = res.body.getReader();
    await reader.read();
    h.revoked.add("dev-1");
    h.host.revoke("dev-1");
    // closeSession() ends each open stream with ws-close 1000 before the session goes, so the body ENDS (done) rather
    // than errors; either way the reader returns at once and terminalStream treats an end without `exit` as a drop.
    const after = await reader.read().then((r) => (r.done ? "done" : "data"), () => "error");
    assert.notEqual(after, "data", "a revoke ends the open stream");
    await until(() => h.term.subs.size === 0, 5000, "host stream torn down");
    const opened = streamsOpened(h.seen).length;
    await until(() => fatal.length === 1, 5000, "the session cannot come back with a revoked token");
    await assert.rejects(paired(relay).then((c) => c.openWebSocket(TERM)));
    assert.equal(streamsOpened(h.seen).length, opened, "no stream opened after the revoke");
    shim.uninstall();
    h.host.stop();
  });
});

// idea-2384: the Tier A lows of idea-2375 (Review-Sonnet rn-69cc6ce99a6b), all on the real shim, client and host.
describe("relay stream limits: oversize, per-session cap, client buffer cap", () => {
  test("an oversize stream (host maxBodyBytes) errors the open body: read() rejects, the host request closes, the session stays", async () => {
    const relay = makeRelay();
    const h = startHost(relay, {}, { streamMaxBytes: 1024 });
    const { win, shim } = await shimmed(relay);
    h.write("hello");
    const res = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value, /"d":"hello"/);
    h.write("x".repeat(2000)); // past the bridge's 1024-byte cap: ws-close 1009
    await assert.rejects(reader.read(), (e) => e instanceof TypeError && /1009/.test(e.message));
    await until(() => h.term.subs.size === 0, 5000, "host request closed");
    assert.equal(h.host.status().sessions, 1, "only the stream ended");

    shim.uninstall();
    h.host.stop();

    // Oversize before the first chunk (the first replayed chunk alone is too big): the fetch itself rejects.
    const relay2 = makeRelay();
    const h2 = startHost(relay2, {}, { streamMaxBytes: 1024 });
    const s2 = await shimmed(relay2);
    h2.write("x".repeat(2000));
    await assert.rejects(s2.win.fetch(TERM, { headers: STREAM_ACCEPT }), (e) => e instanceof TypeError && /1009/.test(e.message));
    await until(() => h2.term.subs.size === 0, 5000, "second host request closed");
    s2.shim.uninstall();
    h2.host.stop();
  });

  test("a ninth stream on one session gets 403; vsStream's log stream retries, then opens once a slot frees", async () => {
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    h.write("log line");
    // server/relay-tunnel.mjs createRelayHost maxWsPerSession = 8: hold all eight.
    const held = [];
    for (let i = 0; i < 8; i++) {
      const res = await win.fetch(TERM, { headers: STREAM_ACCEPT });
      assert.equal(res.status, 200, `stream ${i + 1}`);
      held.push(res.body.getReader());
    }
    const ninth = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    assert.equal(ninth.status, 403, "the per-session cap answers 403");
    assert.equal(ninth.body, null);

    const ev = [];
    const got = [];
    const urls = [];
    const fetchImpl = (u, i) => (urls.push(u), win.fetch(u, i));
    const stop = resumableLogStream(TERM, { onData: (d) => got.push(d), onOpen: () => ev.push("open"), onRetry: (s) => ev.push(`retry:${s}`), onStopped: (w, s) => ev.push(`stopped:${w}:${s}`) }, { fetchImpl, backoffMs: [5] });
    await until(() => ev.filter((e) => e === "retry:403").length >= 2, 5000, "refused retries");
    assert.equal(got.length, 0);
    await held.pop().cancel(); // another pane closes: a slot frees
    await until(() => got.length === 1, 5000, "the log stream opened");
    assert.deepEqual(got, ["log line"]);
    assert.ok(ev.includes("open"));
    assert.ok(!ev.some((e) => e.startsWith("stopped")), ev.join(" "));
    h.write("more");
    await until(() => got.length === 2, 5000, "live output");
    stop();
    for (const r of held) await r.cancel();
    await until(() => h.term.subs.size === 0, 5000, "all host streams closed");
    shim.uninstall();
    h.host.stop();
  });

  test("vsStream's log stream stops cleanly: refused LOG_STREAM_MAX_FAILURES times in a row it gives up; a 404 stops at once", async () => {
    assert.equal(LOG_STREAM_MAX_FAILURES, 12);
    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim } = await shimmed(relay);
    h.write("x"); // relayStream resolves its Response on the first chunk
    const held = [];
    for (let i = 0; i < 8; i++) held.push((await win.fetch(TERM, { headers: STREAM_ACCEPT })).body.getReader());
    const ev = [];
    let calls = 0;
    const fetchImpl = (u, i) => (calls++, win.fetch(u, i));
    resumableLogStream(TERM, { onData() {}, onRetry: (s) => ev.push(`retry:${s}`), onStopped: (w, s) => ev.push(`stopped:${w}:${s}`) }, { fetchImpl, backoffMs: [2] });
    await until(() => ev.some((e) => e.startsWith("stopped")), 5000, "gave up");
    await sleep(30);
    assert.equal(calls, LOG_STREAM_MAX_FAILURES, "no subscribe after giving up");
    assert.equal(ev.at(-1), "stopped:refused:403");
    assert.equal(ev.filter((e) => e === "retry:403").length, LOG_STREAM_MAX_FAILURES - 1);

    for (const r of held) await r.cancel();
    const gone = [];
    let goneCalls = 0;
    resumableLogStream("/__vibesquad/terminals/tm-ffffffffffff/stream", { onData() {}, onRetry: () => gone.push("retry"), onStopped: (w, s) => gone.push(`${w}:${s}`) }, { fetchImpl: (u, i) => (goneCalls++, win.fetch(u, i)), backoffMs: [2] });
    await until(() => gone.length === 1, 5000, "gone");
    await sleep(30);
    assert.deepEqual(gone, ["gone:404"], "a 404 never retries");
    assert.equal(goneCalls, 1);
    shim.uninstall();
    h.host.stop();
  });

  test("the client buffer cap: a reader that stops reading errors its stream and both ends close; a reader that keeps up never trips it", async () => {
    assert.equal(RELAY_STREAM_MAX_BUFFERED_BYTES, 4 * 1024 * 1024);
    const relay = makeRelay();
    const h = startHost(relay);
    const CAP = 4096;
    const { win, shim } = await shimmed(relay, { maxStreamBufferedBytes: CAP });
    h.write("first");
    const res = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const reader = res.body.getReader(); // never read while the host writes
    const closedBefore = h.seen.closed.length;
    for (let i = 0; i < 6; i++) h.write("y".repeat(1000)); // > CAP unread
    await until(() => h.term.subs.size === 0, 5000, "host request closed by the client");
    assert.ok(h.seen.closed.length > closedBefore);
    await assert.rejects(reader.read(), (e) => e instanceof TypeError && /fell more than 4096 bytes behind/.test(e.message));
    assert.equal(h.host.status().sessions, 1, "only the stream ended");

    // Keeping up: more than CAP in total, each chunk read before the next is written.
    const res2 = await win.fetch(TERM, { headers: STREAM_ACCEPT });
    const r2 = res2.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = (await r2.read()).value; // the replay
    const base = h.term.out.length;
    for (let i = 0; i < 10; i++) {
      h.write(`z${i}`.repeat(500));
      while (!text.includes(`"n":${base + i + 1}}`)) text += (await r2.read()).value;
    }
    assert.ok(text.length > CAP);
    assert.equal(h.term.subs.size, 1, "still open");
    await r2.cancel();
    shim.uninstall();
    h.host.stop();
  });

  test("L3: ended relay session never falls back to native fetch or EventSource for try-frame token URLs", async () => {
    assert.equal(isTryFrameUrl("/__vibesquad/try-frame/tok123/index.html", PAGE), true);
    assert.equal(isTryFrameUrl("/try-frame/tok123/app.js", PAGE), true);
    assert.equal(isTryFrameUrl("/%5f%5fvibesquad/try-frame/tok123/a.wasm", PAGE), true);
    assert.equal(isTryFrameUrl("/__vibesquad//try-frame/tok123/a.wasm", PAGE), true);
    assert.equal(isTryFrameUrl("https://relay.example/try-frame/tok123/", PAGE), true);
    assert.equal(isTryFrameUrl("/assets/try-frame-helper.js", PAGE), false);
    assert.equal(isTryFrameUrl("https://other.example/__vibesquad/try-frame/tok123/", PAGE), false);

    const relay = makeRelay();
    const h = startHost(relay);
    const { win, shim, network } = await shimmed(relay);
    const leaked = [];
    const esLeaked = [];
    const origFetch = win.fetch;
    class TrackingES {
      constructor(url) {
        esLeaked.push(String(url));
      }
      close() {}
    }
    const localWin = {
      fetch: async (input) => {
        leaked.push(String(input instanceof Request ? input.url : input));
        return new Response("leaked", { status: 200 });
      },
      EventSource: TrackingES,
      location: { href: PAGE },
    };
    const r2 = await paired(relay);
    const shim2 = installRelayFetchShim({
      client: r2,
      reconnect: async () => { throw new Error("no reconnect"); },
      win: localWin,
    });
    const capturedFetch = localWin.fetch;
    const capturedES = localWin.EventSource;

    // Active session still blocks bare /try-frame/... (not in RELAYED_PREFIXES) from leaking to relay origin.
    await assert.rejects(
      capturedFetch("/try-frame/secret-tok-123/index.html"),
      (e) => e instanceof TypeError && /try-frame URL blocked/i.test(e.message),
    );
    assert.throws(
      () => new capturedES("/try-frame/secret-tok-123/events"),
      (e) => e instanceof TypeError && /try-frame URL blocked/i.test(e.message),
    );
    assert.deepEqual(leaked, []);
    assert.deepEqual(esLeaked, []);

    // End the relay session; retained fetch/EventSource references must fail closed for all try-frame URLs.
    shim2.uninstall();
    for (const url of [
      "/__vibesquad/try-frame/secret-tok-123/index.html",
      "/try-frame/secret-tok-123/game.pck",
      "/%5f%5fvibesquad/try-frame/secret-tok-123/game.wasm",
      new Request(`${PAGE}__vibesquad/try-frame/secret-tok-123/data.bin`),
    ]) {
      await assert.rejects(
        capturedFetch(url),
        (e) => e instanceof TypeError && /session ended/i.test(e.message),
        `must fail closed for ${url instanceof Request ? url.url : url}`,
      );
    }
    assert.throws(
      () => new capturedES("/__vibesquad/try-frame/secret-tok-123/events"),
      (e) => e instanceof TypeError && /session ended/i.test(e.message),
    );
    assert.deepEqual(leaked, [], "native fetch must never receive try-frame URLs");
    assert.deepEqual(esLeaked, [], "native EventSource must never receive try-frame URLs");

    // Non-try-frame static assets continue to fall back cleanly after uninstall.
    const staticRes = await capturedFetch("/assets/index.js");
    assert.equal(staticRes.status, 200);
    assert.deepEqual(leaked, ["/assets/index.js"]);

    void origFetch;
    void network;
    shim.uninstall();
    h.host.stop();
  });
});
