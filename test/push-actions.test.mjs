// @and U1 (unit-and-push-act-api): tests for server/push-actions.mjs, server/push-flag.mjs,
// server/decisions.mjs sensitiveRef hook, and server/vibesquad-api.mjs route wiring.
// Pure in-process: zero TCP ports, zero network, zero ntfy. Temp dirs live under ~/.cache/vs-test-tmp/and770.
import "./setup/hermetic.mjs";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP_BASE = path.join(os.homedir(), ".cache", "vs-test-tmp", "and770");
mkdirSync(TMP_BASE, { recursive: true });
const dirs = [];
const makeTmp = (prefix) => {
  const d = mkdtempSync(path.join(TMP_BASE, prefix));
  dirs.push(d);
  return d;
};

const HOME = makeTmp("home-");
const ROOT = makeTmp("root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VS_NATIVE_PUSH;

const TEAMS = [
  {
    id: "alpha",
    name: "Alpha",
    paths: [],
    lanes: [
      { id: "alpha", name: "Alpha Hub", hub: true },
      { id: "ui", name: "UI" },
    ],
  },
];
writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");

const auth = await import("../server/auth.mjs");
const { nativePushEnabled } = await import("../server/push-flag.mjs");
const { createVibesquadMiddleware, isGatedRead, agentWriteAllowed } = await import("../server/vibesquad-api.mjs");
const dec = await import("../server/decisions.mjs");
const proposals = await import("../server/proposals.mjs");
const pa = await import("../server/push-actions.mjs");

// Register three paired devices in devices.json: owner A, owner B, bug-tester, owner-playtest.
const crypto = await import("node:crypto");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const TOK_OWNER_A = "a".repeat(64);
const TOK_OWNER_B = "b".repeat(64);
const TOK_TESTER = "c".repeat(64);
const TOK_PLAYTEST = "d".repeat(64);
writeFileSync(
  path.join(HOME, "devices.json"),
  JSON.stringify({
    devices: [
      { id: "dev-owner-a", name: "Phone A", role: "owner", tokenHash: sha(TOK_OWNER_A), createdAt: new Date().toISOString() },
      { id: "dev-owner-b", name: "Phone B", role: "owner", tokenHash: sha(TOK_OWNER_B), createdAt: new Date().toISOString() },
      { id: "dev-tester", name: "Tester", role: "bug-tester", allowedTeams: ["alpha"], tokenHash: sha(TOK_TESTER), createdAt: new Date().toISOString() },
      { id: "dev-playtest", name: "Playtest", role: "owner-playtest", tokenHash: sha(TOK_PLAYTEST), createdAt: new Date().toISOString() },
    ],
  }),
  "utf8",
);

const NOW = Date.now();
const iso = (minsAgo) => new Date(NOW - minsAgo * 60_000).toISOString();
const AGENTS = [
  { id: "rn-uilead", title: "UI Lead", status: "idle", createdAt: iso(120), updatedAt: iso(1), labels: { team: "alpha", lane: "ui", role: "lead" } },
  { id: "rn-overlord", title: "Overlord", status: "idle", createdAt: iso(120), updatedAt: iso(1), labels: { team: "alpha", lane: "alpha", role: "lead" } },
];

const logFile = path.join(HOME, "teams", "alpha", "log.jsonl");
const proposalsFile = path.join(ROOT, "docs", "lanes", "ui", "proposals.json");
const writeLog = (entries) => {
  mkdirSync(path.dirname(logFile), { recursive: true });
  writeFileSync(logFile, entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""), "utf8");
};
const readLog = () => {
  try {
    return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const clearProposals = () => rmSync(path.join(ROOT, "docs"), { recursive: true, force: true });

const ny = (text, extra = {}, minsAgo = 10) => ({
  ts: iso(minsAgo),
  agent: "rn-uilead",
  lane: "ui",
  type: "needs-you",
  text,
  refs: [],
  ...extra,
});

// In-memory stub backend (zero network / zero ports).
let sends = [];
let failNextSend = false;
let sendDelayMs = 0;
const backend = {
  async listAgents() { return AGENTS.map((a) => structuredClone(a)); },
  async sendAgentPrompt(id, text, opts) {
    if (sendDelayMs) await new Promise((r) => setTimeout(r, sendDelayMs));
    if (failNextSend) { failNextSend = false; throw new Error("simulated runner failure"); }
    sends.push({ id, text, opts });
    return { ok: true };
  },
  async updateAgent() {},
  async verifyAgent({ id, token }) {
    if (token !== "good-agent-token") throw Object.assign(new Error("bad"), { status: 403 });
    return { id, role: "lead", team: "alpha", lane: "ui" };
  },
};

const api = createVibesquadMiddleware(ROOT, { backend, verifyAgent: (c) => backend.verifyAgent(c) });

// Invoke middleware in-memory (no sockets / ports).
async function invoke({ method = "GET", url = "/", headers = {}, body = undefined, remoteAddress = "127.0.0.1", localAddress = "127.0.0.1", rawBody = undefined, contentType = "application/json" } = {}) {
  const payload = body === undefined ? rawBody : JSON.stringify(body);
  const req = payload !== undefined ? Readable.from([Buffer.from(payload)]) : Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = {
    host: localAddress === "127.0.0.1" ? "127.0.0.1:4173" : "100.64.0.10:4173",
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
  };
  if (payload !== undefined && !("content-type" in req.headers) && contentType !== null) {
    req.headers["content-type"] = contentType;
  }
  req.socket = Object.assign(new EventEmitter(), { remoteAddress, localAddress, encrypted: remoteAddress !== "127.0.0.1" });

  let statusCode = 200;
  const resHeaders = {};
  const chunks = [];
  let finished = false;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  const res = {
    get statusCode() { return statusCode; },
    set statusCode(v) { statusCode = v; },
    get headersSent() { return finished; },
    setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
    getHeader(k) { return resHeaders[k.toLowerCase()]; },
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
      return res;
    },
    write(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      finished = true;
      resolveDone();
    },
  };

  await new Promise((resolve) => {
    const maybe = api(req, res, () => {
      statusCode = 404;
      res.end("not handled");
    });
    Promise.resolve(maybe).finally(() => resolve());
  });
  await done;
  const text = Buffer.concat(chunks).toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: statusCode, headers: resHeaders, text, body: json };
}

const LOCAL_OWNER = { "x-vibesquad-token": auth.getLocalToken() };
const OWNER_A = { "x-vs-device-token": TOK_OWNER_A };
const OWNER_B = { "x-vs-device-token": TOK_OWNER_B };
const PUSH_HDR = { "x-vs-push": "1" };
const remoteOpts = { remoteAddress: "100.64.0.20", localAddress: "100.64.0.10" };

beforeEach(() => {
  sends = [];
  failNextSend = false;
  sendDelayMs = 0;
  dec.resetDecisionStateForTest();
  pa.resetPushActionsForTest();
  clearProposals();
  writeLog([]);
  delete process.env.VS_NATIVE_PUSH;
});

after(() => {
  delete process.env.VS_NATIVE_PUSH;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function mkReq(method, headers = {}, extra = {}) {
  return {
    method,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" },
    ...extra,
  };
}

function mkRes() {
  const out = { status: 0, body: null, headers: {} };
  return {
    out,
    setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
    sendJson(_res, status, body) { out.status = status; out.body = body; },
  };
}

test("flag off by default returns 404 NATIVE_PUSH_OFF on both routes", async () => {
  assert.equal(nativePushEnabled({}), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "0" }), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "true" }), false);
  assert.equal(nativePushEnabled({ VS_NATIVE_PUSH: "1" }), true);

  const g = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...LOCAL_OWNER, ...PUSH_HDR } });
  assert.equal(g.status, 404);
  assert.deepEqual(g.body, { error: "NATIVE_PUSH_OFF" });

  const p = await invoke({
    method: "POST",
    url: "/__vibesquad/push/act",
    headers: OWNER_A,
    body: { cardId: "ny-00000000000000000000", revision: "rev-1", nonce: "a".repeat(32), action: "approve" },
    ...remoteOpts,
  });
  assert.equal(p.status, 404);
  assert.deepEqual(p.body, { error: "NATIVE_PUSH_OFF" });

  process.env.VS_NATIVE_PUSH = "0";
  const g0 = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(g0.status, 404);
  assert.deepEqual(g0.body, { error: "NATIVE_PUSH_OFF" });

  // L1: flag-off returns 404 NATIVE_PUSH_OFF before owner check in direct handler calls.
  const dg = mkRes();
  await pa.handlePushPending(mkReq("GET", PUSH_HDR), dg, {
    owner: false, sendJson: dg.sendJson, backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "0" },
  });
  assert.equal(dg.out.status, 404);
  assert.deepEqual(dg.out.body, { error: "NATIVE_PUSH_OFF" });

  const dp = mkRes();
  await pa.handlePushAct(mkReq("POST", { "content-type": "application/json" }), dp, {
    owner: false, sendJson: dp.sendJson, readBody: async () => ({}), backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "0" },
  });
  assert.equal(dp.out.status, 404);
  assert.deepEqual(dp.out.body, { error: "NATIVE_PUSH_OFF" });

  // L1: flag-off returns 404 NATIVE_PUSH_OFF before gated() 403 in middleware (read-only loopback + verified agent).
  const roPending = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: PUSH_HDR });
  assert.equal(roPending.status, 404);
  assert.deepEqual(roPending.body, { error: "NATIVE_PUSH_OFF" });
  const roAct = await invoke({ method: "POST", url: "/__vibesquad/push/act", body: {} });
  assert.equal(roAct.status, 404);
  assert.deepEqual(roAct.body, { error: "NATIVE_PUSH_OFF" });

  const agentHdr = { "x-vs-agent-id": "rn-uilead", "x-vs-agent-token": "good-agent-token" };
  const agPending = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...agentHdr, ...PUSH_HDR } });
  assert.equal(agPending.status, 404);
  assert.deepEqual(agPending.body, { error: "NATIVE_PUSH_OFF" });
  const agAct = await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: agentHdr, body: {} });
  assert.equal(agAct.status, 404);
  assert.deepEqual(agAct.body, { error: "NATIVE_PUSH_OFF" });

  // Tester/playtest allowlists remain 403 even when flag is off.
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { "x-vs-device-token": TOK_TESTER, ...PUSH_HDR }, ...remoteOpts })).status, 403);
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { "x-vs-device-token": TOK_PLAYTEST, ...PUSH_HDR }, ...remoteOpts })).status, 403);
});

test("routes are owner/paired only (isGatedRead, agent, read-only, tester, playtest, unpaired)", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  assert.equal(isGatedRead("/__vibesquad/push/pending"), true);
  assert.equal(agentWriteAllowed("/__vibesquad/push/act"), false);

  // Unpaired remote -> 401
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending", ...remoteOpts })).status, 401);
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", body: {}, ...remoteOpts })).status, 401);

  // Read-only loopback (no token) -> 403
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending" })).status, 403);
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", body: {} })).status, 403);

  // Verified agent -> 403
  const agentHdr = { "x-vs-agent-id": "rn-uilead", "x-vs-agent-token": "good-agent-token" };
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: agentHdr })).status, 403);
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: agentHdr, body: {} })).status, 403);

  // Bug-tester device -> 403
  const testerHdr = { "x-vs-device-token": TOK_TESTER };
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: testerHdr, ...remoteOpts })).status, 403);
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: testerHdr, body: {}, ...remoteOpts })).status, 403);

  // Owner-playtest device -> 403
  const playtestHdr = { "x-vs-device-token": TOK_PLAYTEST };
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: playtestHdr, ...remoteOpts })).status, 403);
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: playtestHdr, body: {}, ...remoteOpts })).status, 403);

  // Local owner + paired owner device -> 200 (with X-VS-Push: 1)
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...LOCAL_OWNER, ...PUSH_HDR } })).status, 200);
  const rA = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(rA.status, 200);
  assert.match(rA.headers["cache-control"], /no-store/);
  assert.deepEqual(rA.body, { items: [] });

  // Authorization: Bearer paired owner token -> 200
  const rBearer = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { authorization: `Bearer ${TOK_OWNER_B}`, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(rBearer.status, 200);
});

test("L2: GET /__vibesquad/push/pending requires X-VS-Push: 1; rejects missing/invalid with 403 before rate limit or nonce mint", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  writeLog([ny("Enable compact mode?", { summary: "Enable compact mode?", do: "enable", alt: ["keep current"], kind: "yesno" })]);
  const store = pa.createPushNonceStore({ pendingPerMin: 1, now: () => NOW });

  for (const hdrs of [{}, { "x-vs-push": "" }, { "x-vs-push": "0" }, { "x-vs-push": "true" }]) {
    const r = mkRes();
    await pa.handlePushPending(mkReq("GET", hdrs), r, {
      owner: true, deviceId: "device:a", sendJson: r.sendJson, backend, rootDir: ROOT, homeDir: HOME,
      env: { VS_NATIVE_PUSH: "1" }, store, now: () => NOW,
    });
    assert.equal(r.out.status, 403, `headers ${JSON.stringify(hdrs)} must be rejected with 403`);
    assert.equal(store.size(), 0, "rejected GET must not mint nonces");
  }

  // Real fetch with X-VS-Push: 1 still gets its full quota (1/min) and mints the nonce.
  const ok = mkRes();
  await pa.handlePushPending(mkReq("GET", PUSH_HDR), ok, {
    owner: true, deviceId: "device:a", sendJson: ok.sendJson, backend, rootDir: ROOT, homeDir: HOME,
    env: { VS_NATIVE_PUSH: "1" }, store, now: () => NOW,
  });
  assert.equal(ok.out.status, 200);
  assert.equal(ok.out.body.items.length, 1);
  assert.equal(store.size(), 1);

  // Middleware check: cross-site cookie GET without X-VS-Push: 1 -> 403.
  const cookieGet = await invoke({
    method: "GET",
    url: "/__vibesquad/push/pending",
    headers: { cookie: `vs_device=${TOK_OWNER_A}`, origin: "https://evil.example" },
    ...remoteOpts,
  });
  assert.equal(cookieGet.status, 403);
  const headerGet = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: OWNER_A, ...remoteOpts });
  assert.equal(headerGet.status, 403);
});

test("rate limit on GET /__vibesquad/push/pending is per device", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  const store = pa.createPushNonceStore({ pendingPerMin: 2, now: () => NOW });
  const callPending = async (deviceId) => {
    const r = mkRes();
    await pa.handlePushPending(mkReq("GET", PUSH_HDR), r, {
      owner: true, deviceId, sendJson: r.sendJson, backend, rootDir: ROOT, homeDir: HOME,
      env: { VS_NATIVE_PUSH: "1" }, store, now: () => NOW,
    });
    return r.out;
  };
  assert.equal((await callPending("device:a")).status, 200);
  assert.equal((await callPending("device:a")).status, 200);
  assert.equal((await callPending("device:a")).status, 429);
  assert.equal((await callPending("device:b")).status, 200);
});

test("one live nonce per (cardId, deviceId); no mint per GET; distinct across devices; L-b unlocked until POST", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  writeLog([ny("Enable compact mode?", { summary: "Enable compact mode?", do: "enable", alt: ["keep current"], kind: "yesno" })]);

  const g1 = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  const g2 = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  const g3 = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_B, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(g1.status, 200);
  assert.equal(g1.body.items.length, 1);
  const itemA = g1.body.items[0];
  assert.match(itemA.nonce, /^[0-9a-f]{32}$/);
  assert.equal(g2.body.items[0].nonce, itemA.nonce, "repeated GET reuses live nonce (no mint-per-GET)");
  assert.equal(g2.body.items[0].revision, itemA.revision);
  assert.notEqual(g3.body.items[0].nonce, itemA.nonce, "different device gets its own nonce");

  // L-b: simulate tapping notification and declining phone unlock (no POST sent).
  // Nonce stays live, so a subsequent valid POST succeeds.
  const act = await invoke({
    method: "POST",
    url: "/__vibesquad/push/act",
    headers: OWNER_A,
    body: { cardId: itemA.cardId, revision: itemA.revision, nonce: itemA.nonce, action: "approve" },
    ...remoteOpts,
  });
  assert.equal(act.status, 200);
  assert.equal(act.body.ok, true);
  assert.equal(act.body.result.status, "delivered");
  assert.equal(sends.length, 1);
});

test("idempotent retry returns exact first result; mismatch/device/card/revision/expired/answered/changed -> 409", async () => {
  const clock = { now: NOW };
  const store = pa.createPushNonceStore({ ttlMs: 30 * 60_000, now: () => clock.now });
  const entry = ny("Enable theme?", { summary: "Enable theme?", do: "enable", alt: ["skip"], kind: "yesno" });
  writeLog([entry]);

  const getPending = async (deviceId) => {
    const r = mkRes();
    await pa.handlePushPending(mkReq("GET", PUSH_HDR), r, {
      owner: true, deviceId, sendJson: r.sendJson, backend, rootDir: ROOT, homeDir: HOME,
      env: { VS_NATIVE_PUSH: "1" }, store, now: () => clock.now,
    });
    return r.out;
  };
  const postAct = async (deviceId, body) => {
    const r = mkRes();
    await pa.handlePushAct(mkReq("POST", { "content-type": "application/json" }), r, {
      owner: true, deviceId, sendJson: r.sendJson, readBody: async () => body,
      backend, rootDir: ROOT, homeDir: HOME, appendLog: (e) => writeLog([...readLog(), { ...e, ts: new Date(clock.now).toISOString() }]),
      pickLiveAgent: (agents) => agents[0], env: { VS_NATIVE_PUSH: "1" }, store, now: () => clock.now,
    });
    return r.out;
  };

  const pA = (await getPending("device:a")).body.items[0];
  const pB = (await getPending("device:b")).body.items[0];

  // Cross-device nonce presentation -> 409
  assert.equal((await postAct("device:b", { cardId: pA.cardId, revision: pA.revision, nonce: pA.nonce, action: "approve" })).status, 409);
  // Wrong cardId -> 409
  assert.equal((await postAct("device:a", { cardId: "ny-00000000000000000000", revision: pA.revision, nonce: pA.nonce, action: "approve" })).status, 409);
  // Wrong revision -> 409
  assert.equal((await postAct("device:a", { cardId: pA.cardId, revision: "rev-wrong", nonce: pA.nonce, action: "approve" })).status, 409);

  // Delivery failure releases lock so owner can retry.
  failNextSend = true;
  assert.equal((await postAct("device:a", { cardId: pA.cardId, revision: pA.revision, nonce: pA.nonce, action: "approve" })).status, 502);
  assert.equal(sends.length, 0);

  // First successful POST -> 200
  const first = await postAct("device:a", { cardId: pA.cardId, revision: pA.revision, nonce: pA.nonce, action: "approve" });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(sends.length, 1);

  // Same nonce + same action retry -> 200 with exact first result (no second send!)
  const retry = await postAct("device:a", { cardId: pA.cardId, revision: pA.revision, nonce: pA.nonce, action: "approve" });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.ok, true);
  assert.equal(retry.body.replayed, true);
  assert.deepEqual(retry.body.result, first.body.result);
  assert.equal(sends.length, 1);

  // Same nonce + different action (cross-action replay) -> 409
  assert.equal((await postAct("device:a", { cardId: pA.cardId, revision: pA.revision, nonce: pA.nonce, action: "not_now" })).status, 409);
  assert.equal((await postAct("device:a", { cardId: pA.cardId, revision: pA.revision, nonce: pA.nonce, action: "reply", text: "hi" })).status, 409);

  // Device B tries to act on the already-answered card -> 409
  assert.equal((await postAct("device:b", { cardId: pB.cardId, revision: pB.revision, nonce: pB.nonce, action: "approve" })).status, 409);

  // Expired after 30 min -> 409 even for same-action retry
  clock.now = NOW + 31 * 60_000;
  assert.equal((await postAct("device:a", { cardId: pA.cardId, revision: pA.revision, nonce: pA.nonce, action: "approve" })).status, 409);
});

test("reply idempotency rejects changed reply text with 409; changed card invalidates old nonce with 409", async () => {
  const clock = { now: NOW };
  const store = pa.createPushNonceStore({ ttlMs: 30 * 60_000, now: () => clock.now });
  const answerCard = ny("Which font?", { summary: "Which font?", kind: "answer" }, 5);
  writeLog([answerCard]);

  const getPending = async () => {
    const r = mkRes();
    await pa.handlePushPending(mkReq("GET", PUSH_HDR), r, {
      owner: true, deviceId: "device:a", sendJson: r.sendJson, backend, rootDir: ROOT, homeDir: HOME,
      env: { VS_NATIVE_PUSH: "1" }, store, now: () => clock.now,
    });
    return r.out.body.items[0];
  };
  const postAct = async (body) => {
    const r = mkRes();
    await pa.handlePushAct(mkReq("POST", { "content-type": "application/json" }), r, {
      owner: true, deviceId: "device:a", sendJson: r.sendJson, readBody: async () => body,
      backend, rootDir: ROOT, homeDir: HOME, appendLog: (e) => writeLog([...readLog(), { ...e, ts: new Date(clock.now).toISOString() }]),
      pickLiveAgent: (agents) => agents[0], env: { VS_NATIVE_PUSH: "1" }, store, now: () => clock.now,
    });
    return r.out;
  };

  const item = await getPending();
  assert.equal(item.allowQuickApprove, false);
  assert.equal(item.allowReply, true);
  // approve on kind:"answer" -> 403
  assert.equal((await postAct({ cardId: item.cardId, revision: item.revision, nonce: item.nonce, action: "approve" })).status, 403);

  const okReply = await postAct({ cardId: item.cardId, revision: item.revision, nonce: item.nonce, action: "reply", text: "JetBrains Mono" });
  assert.equal(okReply.status, 200);
  // Same nonce + same text -> 200 replay
  const sameReply = await postAct({ cardId: item.cardId, revision: item.revision, nonce: item.nonce, action: "reply", text: "JetBrains Mono" });
  assert.equal(sameReply.status, 200);
  assert.equal(sameReply.body.replayed, true);
  // Same nonce + DIFFERENT text -> 409
  assert.equal((await postAct({ cardId: item.cardId, revision: item.revision, nonce: item.nonce, action: "reply", text: "Comic Sans" })).status, 409);

  // Expiry on live nonce + card changed -> 409
  dec.resetDecisionStateForTest();
  store.reset();
  const c2 = ny("Enable grid?", { summary: "Enable grid?", do: "enable", kind: "yesno" }, 4);
  writeLog([c2]);
  const i2 = await getPending();
  // Mutate the log entry's `do` via rewriting with same id? In decisions.mjs id hashes text; simulate revision mismatch by changing summary in-place with same ts/text
  const c2Modified = { ...c2, summary: "Enable grid v2?" };
  writeLog([c2Modified]);
  const staleAct = await postAct({ cardId: i2.cardId, revision: i2.revision, nonce: i2.nonce, action: "approve" });
  assert.equal(staleAct.status, 409);
  const refreshed = await getPending();
  assert.notEqual(refreshed.revision, i2.revision);
  assert.notEqual(refreshed.nonce, i2.nonce);
  // Old nonce rejected even with new revision
  assert.equal((await postAct({ cardId: refreshed.cardId, revision: refreshed.revision, nonce: i2.nonce, action: "approve" })).status, 409);
});

test("allowlist and protected cards: secrets, master push, deletes, money, buttonOnly, sensitiveRef, unknown kinds -> false + 403", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  const cases = [
    { label: "yesno-lean", entry: ny("Use spacing 16px?", { summary: "Use spacing 16px?", do: "yes", alt: ["no"], kind: "yesno" }, 20), qa: true, qr: true },
    { label: "yesno-alts-only", entry: ny("Show badge?", { summary: "Show badge?", alt: ["yes", "no"], kind: "yesno" }, 19), qa: true, qr: true },
    { label: "yesno-empty", entry: ny("Toggle thing?", { summary: "Toggle thing?", kind: "yesno" }, 18), qa: false, qr: true },
    { label: "answer", entry: ny("Pick label name", { summary: "Pick label name", kind: "answer" }, 17), qa: false, qr: true },
    { label: "offscreen", entry: ny("Test mic on desk", { summary: "Test mic on desk", do: "ok", kind: "offscreen" }, 16), qa: false, qr: false },
    { label: "unknown-kind", entry: ny("Mystery ask", { summary: "Mystery ask", do: "yes", kind: "custom_weird" }, 15), qa: false, qr: false },
    { label: "unstructured", entry: ny("Free text ask?", {}, 14), qa: false, qr: false },
    { label: "secret-word", entry: ny("Rotate the API key?", { summary: "Rotate the API key?", do: "yes", kind: "yesno" }, 13), qa: false, qr: false, redacted: true },
    { label: "secret-token", entry: ny("Check sk-1234567890abcdefghijklmnop", { summary: "Check sk-1234567890abcdefghijklmnop", do: "yes", kind: "yesno" }, 12), qa: false, qr: false, redacted: true },
    { label: "master-push", entry: ny("Push to master now?", { summary: "Push to master now?", do: "push", kind: "yesno" }, 11), qa: false, qr: false, redacted: true },
    { label: "delete", entry: ny("Delete old branch?", { summary: "Delete old branch?", do: "delete", kind: "yesno" }, 10), qa: false, qr: false, redacted: true },
    { label: "money", entry: ny("Spend $40 on credits?", { summary: "Spend $40 on credits?", do: "yes", kind: "yesno" }, 9), qa: false, qr: false, redacted: true },
    { label: "owner-confirm", entry: ny("Ship build?", { summary: "Ship build?", do: "yes", kind: "yesno", cardType: "owner-confirm" }, 8), qa: false, qr: false, redacted: true },
    { label: "button-only-ref", entry: ny("Approve waiver?", { summary: "Approve waiver?", do: "yes", kind: "yesno", refs: ["review-waiver:w1"] }, 7), qa: false, qr: false, redacted: true },
    { label: "sensitive-ref", entry: ny("Rotate it?", { summary: "Rotate it?", do: "yes", kind: "yesno", refs: ["secret:OPENAI_API_KEY"] }, 6), qa: false, qr: false, redacted: true },
  ];
  writeLog(cases.map((c) => c.entry));

  const g = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(g.status, 200);
  assert.equal(g.body.items.length, cases.length);

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const item = g.body.items[i];
    assert.equal(item.allowQuickApprove, c.qa, `${c.label}: allowQuickApprove`);
    assert.equal(item.allowReply, c.qr, `${c.label}: allowReply`);
    if (c.redacted) {
      assert.equal(item.title, "VibeSquad · Needs you", `${c.label}: redacted title`);
      assert.equal(item.body, "Open VibeSquad on your phone to review this request.", `${c.label}: redacted body`);
      assert.ok(!item.body.includes("sk-"), `${c.label}: no token leaked`);
      assert.ok(!item.body.includes("$40"), `${c.label}: no amount leaked`);
    }
  }
  // Check all 11 blocked cards × 3 actions = 33 POSTs through handlePushAct (with a high-cap store so we test 403, not 429).
  const matrixStore = pa.createPushNonceStore({ pendingPerMin: 100, actPerMin: 100, now: () => NOW });
  const gp = mkRes();
  await pa.handlePushPending(mkReq("GET", PUSH_HDR), gp, {
    owner: true, deviceId: "device:dev-owner-a", sendJson: gp.sendJson, backend, rootDir: ROOT, homeDir: HOME,
    env: { VS_NATIVE_PUSH: "1" }, store: matrixStore, now: () => NOW,
  });
  assert.equal(gp.out.status, 200);
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const item = gp.out.body.items[i];
    if (!c.qa && !c.qr) {
      for (const action of ["approve", "not_now", "reply"]) {
        const rr = mkRes();
        await pa.handlePushAct(mkReq("POST", { "content-type": "application/json" }), rr, {
          owner: true, deviceId: "device:dev-owner-a", sendJson: rr.sendJson,
          readBody: async () => ({ cardId: item.cardId, revision: item.revision, nonce: item.nonce, action, ...(action === "reply" ? { text: "ok" } : {}) }),
          backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: matrixStore, now: () => NOW,
        });
        assert.equal(rr.out.status, 403, `${c.label}: ${action} must return 403`);
      }
    }
  }
  // Also prove the real middleware returns 403 for a protected card.
  const secretItem = g.body.items[7];
  const mw403 = await invoke({
    method: "POST",
    url: "/__vibesquad/push/act",
    headers: OWNER_A,
    body: { cardId: secretItem.cardId, revision: secretItem.revision, nonce: secretItem.nonce, action: "approve" },
    ...remoteOpts,
  });
  assert.equal(mw403.status, 403);
  assert.equal(sends.length, 0, "no quick action dispatched for blocked cards");

  // Also test yesno-alts-only approves with alt:0.
  const altsItem = g.body.items[1];
  const rAlt = await invoke({
    method: "POST",
    url: "/__vibesquad/push/act",
    headers: OWNER_A,
    body: { cardId: altsItem.cardId, revision: altsItem.revision, nonce: altsItem.nonce, action: "approve" },
    ...remoteOpts,
  });
  assert.equal(rAlt.status, 200);
  assert.equal(sends.length, 1);
  assert.match(sends[0].text, /Go with option 1/);
});

test("proposal authorize path dispatches cleanly; money proposal is protected 403; not_now defers safely", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  const actor = { kind: "agent", id: "rn-uilead", role: "lead" };
  const safe = proposals.upsertProposal("alpha", "ui", { id: "prop-safe1", title: "Compact header layout", summary: "Tighter top bar." }, actor, ROOT);
  proposals.setProposalPromise("alpha", "ui", safe.proposal.id, {
    kind: "explore",
    curiosity: "Does a shorter header feel calmer?",
    experiment: "Try compact padding in Storybook.",
    spendingLimit: { maxUnits: 1, maxMinutes: 20 },
  }, actor, ROOT);

  const money = proposals.upsertProposal("alpha", "ui", { id: "prop-money1", title: "Run cloud eval", summary: "Paid batch run." }, actor, ROOT);
  proposals.setProposalPromise("alpha", "ui", money.proposal.id, {
    kind: "explore",
    curiosity: "Compare accuracy",
    experiment: "Run eval suite",
    spendingLimit: { maxUsd: 25 },
  }, actor, ROOT);

  const g = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(g.status, 200);
  const safeItem = g.body.items.find((x) => x.cardId === "proposal:alpha:ui:prop-safe1");
  const moneyItem = g.body.items.find((x) => x.cardId === "proposal:alpha:ui:prop-money1");
  assert.ok(safeItem);
  assert.ok(moneyItem);
  assert.equal(safeItem.allowQuickApprove, true);
  assert.equal(safeItem.allowReply, false);
  assert.equal(moneyItem.allowQuickApprove, false);
  assert.equal(moneyItem.allowReply, false);
  assert.equal(moneyItem.body, "Open VibeSquad on your phone to review this request.");

  // reply on safe proposal -> 403
  assert.equal((await invoke({
    method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, ...remoteOpts,
    body: { cardId: safeItem.cardId, revision: safeItem.revision, nonce: safeItem.nonce, action: "reply", text: "go" },
  })).status, 403);

  // money proposal -> 403 on all quick actions
  for (const action of ["approve", "not_now", "reply"]) {
    assert.equal((await invoke({
      method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, ...remoteOpts,
      body: { cardId: moneyItem.cardId, revision: moneyItem.revision, nonce: moneyItem.nonce, action, ...(action === "reply" ? { text: "go" } : {}) },
    })).status, 403);
  }

  // approve safe proposal -> 200 & authorized in proposals.json + logged
  const app = await invoke({
    method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, ...remoteOpts,
    body: { cardId: safeItem.cardId, revision: safeItem.revision, nonce: safeItem.nonce, action: "approve" },
  });
  assert.equal(app.status, 200);
  assert.equal(app.body.result.status, "authorized");
  const saved = proposals.readLaneProposals("alpha", "ui", ROOT).proposals.find((p) => p.id === "prop-safe1");
  assert.equal(proposals.proposalBuildAuthState(saved), "authorized");
  assert.ok(readLog().some((e) => e.type === "you" && e.refs?.includes("proposal:prop-safe1")));

  // Idempotent retry on proposal approve
  const retry = await invoke({
    method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, ...remoteOpts,
    body: { cardId: safeItem.cardId, revision: safeItem.revision, nonce: safeItem.nonce, action: "approve" },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.replayed, true);
  assert.deepEqual(retry.body.result, app.body.result);

  // not_now on a second non-money proposal defers without authorizing
  const defer = proposals.upsertProposal("alpha", "ui", { id: "prop-defer1", title: "Alt icon style", summary: "Try outline icons." }, actor, ROOT);
  proposals.setProposalPromise("alpha", "ui", defer.proposal.id, {
    kind: "explore", curiosity: "Cleaner look?", experiment: "Render preview.", spendingLimit: { maxUnits: 1 },
  }, actor, ROOT);
  const g2 = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  const deferItem = g2.body.items.find((x) => x.cardId === "proposal:alpha:ui:prop-defer1");
  const dRes = await invoke({
    method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, ...remoteOpts,
    body: { cardId: deferItem.cardId, revision: deferItem.revision, nonce: deferItem.nonce, action: "not_now" },
  });
  assert.equal(dRes.status, 200);
  assert.equal(dRes.body.result.status, "deferred");
  const savedDefer = proposals.readLaneProposals("alpha", "ui", ROOT).proposals.find((p) => p.id === "prop-defer1");
  assert.equal(proposals.proposalBuildAuthState(savedDefer), "none");
  const g3 = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(g3.body.items.some((x) => x.cardId === deferItem.cardId), false);
});

test("bodies are short, redacted of secrets, diffs, control chars, and host paths; validation returns 400/405/415", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  const redacted = pa.redactNotificationText(
    "diff --git a/x b/x\n@@ -1 +1 @@\nCheck /home/alice/repo/file.mjs with ghp_1234567890abcdefghij12345 and Bearer eyJhbGciOiJIUzI1NiJ9.xxx.yyy and password=hunter2\u202e",
  );
  assert.ok(!redacted.includes("diff --git"));
  assert.ok(!redacted.includes("@@ -1"));
  assert.ok(!redacted.includes("/home/alice"));
  assert.ok(!redacted.includes("ghp_"));
  assert.ok(!redacted.includes("eyJhbGci"));
  assert.ok(!redacted.includes("hunter2"));
  assert.ok(!redacted.includes("\u202e"));
  assert.ok(redacted.length <= pa.PUSH_BODY_MAX);

  const longAsk = `Switch card layout to compact mode ${"word ".repeat(60)}`.trim();
  writeLog([ny(longAsk, { summary: longAsk, do: "switch", kind: "yesno" })]);
  const g = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  assert.equal(g.status, 200);
  assert.ok(g.body.items[0].body.length <= pa.PUSH_BODY_MAX);
  assert.ok(g.body.items[0].body.endsWith("…"));

  // Wrong methods
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/pending", headers: OWNER_A, body: {}, ...remoteOpts })).status, 405);
  assert.equal((await invoke({ method: "GET", url: "/__vibesquad/push/act", headers: OWNER_A, ...remoteOpts })).status, 405);
  // Wrong content-type
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, rawBody: "x=1", contentType: "text/plain", ...remoteOpts })).status, 415);
  // Bad payloads
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, body: { cardId: "x", revision: "r", nonce: "short", action: "approve" }, ...remoteOpts })).status, 400);
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, body: { cardId: "x", revision: "r", nonce: "a".repeat(32), action: "reply", text: "   " }, ...remoteOpts })).status, 400);
  assert.equal((await invoke({ method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, body: { cardId: "x", revision: "r", nonce: "a".repeat(32), action: "bogus" }, ...remoteOpts })).status, 400);
});

test("concurrent in-flight POST rejects second call with 409 and sends only once", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  writeLog([ny("Use rounded corners?", { summary: "Use rounded corners?", do: "yes", kind: "yesno" })]);
  const g = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
  const item = g.body.items[0];
  sendDelayMs = 40;
  const [r1, r2] = await Promise.all([
    invoke({ method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, body: { cardId: item.cardId, revision: item.revision, nonce: item.nonce, action: "approve" }, ...remoteOpts }),
    invoke({ method: "POST", url: "/__vibesquad/push/act", headers: OWNER_A, body: { cardId: item.cardId, revision: item.revision, nonce: item.nonce, action: "approve" }, ...remoteOpts }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal(sends.length, 1);
});

test("H1: grouping Decision Assistant never fans a phone approve out to a protected sibling card", async () => {
  process.env.VS_NATIVE_PUSH = "1";
  const safe = ny("Use spacing 16px?", { summary: "Use spacing 16px?", do: "yes", alt: ["no"], kind: "yesno" }, 20);
  const del = {
    ts: iso(10),
    agent: "rn-overlord",
    lane: "alpha",
    type: "needs-you",
    text: "Delete old branch?",
    summary: "Delete old branch?",
    do: "yes",
    alt: ["no"],
    kind: "yesno",
    refs: [],
  };
  writeLog([safe, del]);

  const groupingAssistant = {
    enrich: async (items) => items,
    applyCached(items) {
      if (items.length < 2) return items;
      const [head, ...rest] = items;
      return [{
        ...head,
        sourceIds: items.map((i) => i.id),
        sources: items.map((i) => ({
          id: i.id,
          squad: i.squad,
          lane: i.lane,
          askerId: i.askerId,
          supersedes: rest.map((r) => r.id),
        })),
      }];
    },
    reset() {},
  };

  // Case 1: grouping assistant installed as process-wide decisionAssistant (production path).
  dec.setDecisionAssistantForTest(groupingAssistant);
  try {
    const g = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
    assert.equal(g.status, 200);
    assert.equal(g.body.items.length, 2);
    const safeItem = g.body.items.find((i) => i.allowQuickApprove);
    const delItem = g.body.items.find((i) => !i.allowQuickApprove);
    assert.ok(safeItem, "safe card is quick-approvable");
    assert.ok(delItem, "protected delete card is NOT quick-approvable");
    assert.equal(delItem.title, "VibeSquad · Needs you");

    const act = await invoke({
      method: "POST",
      url: "/__vibesquad/push/act",
      headers: OWNER_A,
      body: { cardId: safeItem.cardId, revision: safeItem.revision, nonce: safeItem.nonce, action: "approve" },
      ...remoteOpts,
    });
    assert.equal(act.status, 200);
    assert.equal(act.body.result.status, "delivered");
    assert.equal(sends.length, 1, "only the exact safe card receives the answer");
    assert.equal(sends[0].id, "rn-uilead");

    // Protected sibling must remain open and untouched.
    const after = await invoke({ method: "GET", url: "/__vibesquad/push/pending", headers: { ...OWNER_A, ...PUSH_HDR }, ...remoteOpts });
    assert.equal(after.status, 200);
    assert.equal(after.body.items.length, 1);
    assert.equal(after.body.items[0].cardId, delItem.cardId);
  } finally {
    dec.setDecisionAssistantForTest();
  }

  // Case 2: grouping assistant passed directly in ctx.assistant (reviewer PoC shape) is also ignored.
  sends = [];
  dec.resetDecisionStateForTest();
  writeLog([safe, del]);
  const store = pa.createPushNonceStore({ now: () => NOW });
  const gp = mkRes();
  const ctx = {
    owner: true,
    deviceId: "device:x",
    backend,
    rootDir: ROOT,
    homeDir: HOME,
    env: { VS_NATIVE_PUSH: "1" },
    store,
    assistant: groupingAssistant,
    appendLog: () => {},
    now: () => NOW,
  };
  await pa.handlePushPending(mkReq("GET", PUSH_HDR), gp, { ...ctx, sendJson: gp.sendJson });
  assert.equal(gp.out.status, 200);
  const head = gp.out.body.items.find((i) => i.allowQuickApprove);
  const prot = gp.out.body.items.find((i) => !i.allowQuickApprove);
  assert.ok(head && prot);
  const rp = mkRes();
  await pa.handlePushAct(mkReq("POST", { "content-type": "application/json" }), rp, {
    ...ctx,
    sendJson: rp.sendJson,
    readBody: async () => ({ cardId: head.cardId, revision: head.revision, nonce: head.nonce, action: "approve" }),
  });
  assert.equal(rp.out.status, 200);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].id, "rn-uilead");
});
