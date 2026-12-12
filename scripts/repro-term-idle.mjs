#!/usr/bin/env node
// PLAN_INBOX_1212B T1 repro: does an idle terminal SSE stream end, and on which hop?
// Runs the real handleTerminalsApi + TerminalManager on a spare loopback port and, for IDLE_MS (default 200 s), watches
//   (a) a direct HTTP GET of /__vibesquad/terminals/<id>/stream,
//   (b) the relay SSE bridge (createInProcessStreamBridge, what a relayed ws-open uses),
//   (c) the relay buffering dispatcher (createInProcessDispatcher, what a relayed plain http request uses),
// logging every `: ping` frame and when/why each one ends.
// Usage: VIBESQUAD_HOME=<scratch> node scripts/repro-term-idle.mjs [idleMs]
import http from "node:http";
import { handleTerminalsApi } from "../server/terminals-api.mjs";
import { TerminalManager } from "../server/terminals.mjs";
import { createInProcessDispatcher, createInProcessStreamBridge } from "../server/relay-tunnel.mjs";

const IDLE_MS = Number(process.argv[2]) || 200_000;
const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const log = (hop, msg) => console.log(`${ts()} [${hop}] ${msg}`);

const cwd = process.env.VIBESQUAD_HOME || process.cwd();
const terminals = new TerminalManager();
const sendJson = (res, status, body) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
const listener = (req, res) => handleTerminalsApi(req, res, { readBody: async () => ({}), sendJson, resolveCwd: async () => cwd, terminals });

const server = http.createServer(listener);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();
const term = await terminals.create({ cwd, name: "idle" });
const path = `/__vibesquad/terminals/${term.id}/stream`;
log("setup", `server 127.0.0.1:${port} pid ${process.pid}, terminal ${term.id} pty=${term.pty}, idle ${IDLE_MS / 1000}s`);
log("setup", `node http server.requestTimeout=${server.requestTimeout} headersTimeout=${server.headersTimeout} keepAliveTimeout=${server.keepAliveTimeout} timeout=${server.timeout}`);

const result = {};
// (a) direct HTTP
const a = new Promise((done) => {
  const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
    log("a-direct", `status ${res.statusCode} ${res.headers["content-type"]}`);
    let pings = 0;
    res.setEncoding("utf8");
    res.on("data", (c) => { if (c.includes(": ping")) log("a-direct", `ping #${++pings}`); });
    res.on("end", () => { log("a-direct", "END (res end)"); done((result.a = `ended at ${ts()} after ${pings} pings`)); });
    res.on("error", (e) => { log("a-direct", `ERROR ${e.message}`); done((result.a = `error ${e.message} at ${ts()}`)); });
  });
  req.on("error", (e) => { log("a-direct", `req ERROR ${e.message}`); done((result.a = `req error ${e.message}`)); });
  setTimeout(() => { if (!result.a) { result.a = `ALIVE at ${ts()}`; req.destroy(); } done(result.a); }, IDLE_MS);
});

// (b) relay SSE bridge
const b = new Promise((done) => {
  let pings = 0;
  const bridge = createInProcessStreamBridge(listener);
  void bridge({
    path,
    deviceId: "dev-repro",
    send: (data) => { if (String(data).includes(": ping")) log("b-bridge", `ping #${++pings} forwarded (${JSON.stringify(String(data))})`); },
    close: (code) => { log("b-bridge", `CLOSE code ${code}`); if (!result.b) done((result.b = `closed ${code} at ${ts()} after ${pings} pings`)); },
  }).then((h) => setTimeout(() => { if (!result.b) { result.b = `ALIVE at ${ts()} after ${pings} pings`; h.close(); } done(result.b); }, IDLE_MS));
});

// (c) relay buffering dispatcher (default timeoutMs 60_000)
const c = (async () => {
  const dispatch = createInProcessDispatcher(listener);
  const r = await dispatch({ method: "GET", path, headers: {}, body: Buffer.alloc(0), deviceId: "dev-repro" });
  log("c-dispatch", `resolved status ${r.status}, body ${r.body.length} bytes`);
  return (result.c = `status ${r.status} at ${ts()}`);
})();

await Promise.all([a, b, c]);
console.log(JSON.stringify(result, null, 2));
terminals.killAll?.({ sync: true });
server.close();
setTimeout(() => process.exit(0), 200).unref();
