import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const baseTmp = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-chat-grant-"));
const home = join(baseTmp, "home");
const rootDir = join(baseTmp, "repo");
mkdirSync(home, { recursive: true });
mkdirSync(join(rootDir, "docs"), { recursive: true });
process.env.VIBESQUAD_HOME = home;

const teams = [
  {
    id: "sq",
    name: "Squad",
    lanes: [
      { id: "hub", name: "Hub", hub: true },
      { id: "lane-x", name: "Lane X" },
      { id: "lane-y", name: "Lane Y" },
    ],
  },
];
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams }, null, 2));
writeFileSync(join(rootDir, "teams.json"), JSON.stringify({ teams }, null, 2));

const grants = await import("../server/review-override-grants.mjs");
const chatGrant = await import("../server/chat-grant.mjs");
const { handleRunnerApi } = await import("../server/runner-api.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { createSyntheticRequest, createSyntheticResponse } = await import("../server/relay-tunnel.mjs");

after(() => { rmSync(baseTmp, { recursive: true, force: true }); });

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function writeDevices(list) {
  writeFileSync(join(home, "devices.json"), JSON.stringify({ devices: list }, null, 2));
}

function makeAgents() {
  return [
    { id: "rn-ov", title: "Hub Lead", status: "idle", labels: { team: "sq", lane: "hub", role: "lead", overlord: "true" } },
    { id: "rn-lead-x", title: "Lead X", status: "idle", labels: { team: "sq", lane: "lane-x", role: "lead" } },
    { id: "rn-lead-y", title: "Lead Y", status: "idle", labels: { team: "sq", lane: "lane-y", role: "lead" } },
    { id: "rn-buddy", title: "Buddy", status: "idle", labels: { team: "sq", lane: "hub", role: "brainstorm" } },
    { id: "rn-worker", title: "Worker", status: "idle", labels: { team: "sq", lane: "lane-x", role: "worker" } },
  ];
}

function makeBackend(agents = makeAgents()) {
  const sent = [];
  const logs = [];
  const known = new Map(agents.map((a) => [a.id, a]));
  return {
    sent,
    logs,
    live: { known },
    async listAgents() { return agents; },
    async fetchAgent(id) { return { agent: known.get(id) ?? null }; },
    async sendAgentPrompt(id, text, opts = {}) {
      sent.push({ id, text, opts });
      return { ok: true };
    },
    async verifyAgent({ id, token }) {
      const a = known.get(id);
      if (!a || token !== `tok-${id}`) throw Object.assign(new Error("bad agent token"), { status: 403 });
      return { id: a.id, role: a.labels.role, team: a.labels.team, lane: a.labels.lane, overlord: a.labels.overlord === "true" };
    },
    appendLog(entry) { logs.push(entry); },
  };
}

const overlordCaller = { kind: "agent", id: "rn-ov", role: "lead", team: "sq", lane: "hub", overlord: true };
const ownerCaller = { kind: "owner" };

async function callAsk(backend, caller, body, opts = {}) {
  const res = { status: 0, body: null };
  await chatGrant.handleChatGrantAsk(
    { method: "POST", url: "/__vibesquad/chat-grant/ask", headers: {} },
    res,
    {
      caller,
      readBody: async () => body,
      sendJson: (_r, status, payload) => { res.status = status; res.body = payload; },
      backend,
      rootDir,
      appendLog: (e) => backend.appendLog(e),
      homeDir: home,
      ...opts,
    },
  );
  return res;
}

async function callChatInput(backend, caller, targetId, body, opts = {}) {
  const res = { status: 0, body: null };
  await handleRunnerApi(
    { method: "POST", url: `/__vibesquad/runner/agents/${targetId}/input`, headers: {} },
    res,
    {
      readBody: async () => body,
      sendJson: (_r, status, payload) => { res.status = status; res.body = payload; },
      backend,
      caller,
      rootDir,
      appendLog: (e) => backend.appendLog(e),
      homeDir: home,
      ...opts,
    },
  );
  return res;
}

async function dispatchMiddleware(mw, req) {
  const res = createSyntheticResponse();
  await new Promise((resolve) => {
    const origEnd = res.end.bind(res);
    res.end = (...args) => { const r = origEnd(...args); resolve(); return r; };
    const maybe = mw(req, res, () => { res.statusCode = 404; res.end(JSON.stringify({ error: "next" })); });
    if (maybe && typeof maybe.then === "function") maybe.catch(() => resolve());
  });
  const out = res.result();
  let json = null;
  try { json = JSON.parse(out.body.toString("utf8")); } catch {}
  return { status: out.status, json, text: out.body.toString("utf8") };
}

beforeEach(() => {
  grants._resetGrantsForTest();
  chatGrant._resetChatGrantsForTest();
});

test("happy path: Overlord registers ask, server posts exact wording, owner yes mints one single-use grant", async () => {
  const backend = makeBackend();
  const wording = "Grant ONE Review override for @lane-x (branch feat/try-x, agent rn-lead-x)? Reply yes to approve.";
  const askRes = await callAsk(backend, overlordCaller, {
    caller: "rn-lead-x",
    lane: "lane-x",
    branch: "feat/try-x",
    wording,
  });
  assert.equal(askRes.status, 200);
  assert.equal(askRes.body.ok, true);
  assert.equal(askRes.body.openCount, 1);

  // Server itself posted the exact wording to owner chat (Overlord thread)
  assert.equal(backend.sent.length, 1);
  assert.equal(backend.sent[0].id, "rn-ov");
  assert.equal(backend.sent[0].text, wording);
  assert.equal(backend.sent[0].opts.serverPing, true);

  // Owner sends plain yes (case + punct insensitive)
  const inRes = await callChatInput(backend, ownerCaller, "rn-ov", { text: "  Do it!  ", clientMsgId: "msg-happy-1" });
  assert.equal(inRes.status, 200);

  const live = grants._liveGrantsForTest();
  assert.equal(live.length, 1);
  assert.equal(live[0].team, "sq");
  assert.equal(live[0].lane, "lane-x");
  assert.equal(live[0].caller, "rn-lead-x");

  // Server confirmation reply names lane, agent, expiry and grant ref
  const confirm = backend.sent.at(-1);
  assert.equal(confirm.id, "rn-ov");
  assert.match(confirm.text, /@lane-x/);
  assert.match(confirm.text, /rn-lead-x/);
  assert.match(confirm.text, /expires /);
  assert.ok(confirm.text.includes(`grant:${live[0].id}`));

  // Bound strictly to lane-x + rn-lead-x (not Overlord or lane-y)
  const ref = `grant:${live[0].id}`;
  assert.equal(grants.consumeGrant({ team: "sq", ref, caller: "rn-ov", lane: "hub" }).ok, false);
  assert.equal(grants.consumeGrant({ team: "sq", ref, caller: "rn-lead-y", lane: "lane-y" }).ok, false);
  assert.equal(grants.consumeGrant({ team: "sq", ref, caller: "rn-lead-x", lane: "lane-x" }).ok, true);
  // Single use
  const second = grants.consumeGrant({ team: "sq", ref, caller: "rn-lead-x", lane: "lane-x" });
  assert.equal(second.ok, false);
  assert.match(second.reason, /already used/);
});

test("clear yes fixed set accepts whole-message variants and rejects quotes/substrings/questions", () => {
  for (const ok of ["yes", "Y", "yep.", "Yeah!!", "ok", "GO", "do it", "Do   it.", "send it!"]) {
    assert.equal(chatGrant.isClearYes(ok), true, `expected yes: ${JSON.stringify(ok)}`);
  }
  for (const bad of ["> yes", "\"yes\"", "'yes'", "`yes`", "yes?", "yes, please", "yes for @lane-x", "actually yes", "> quote\nyes", "yes\nmore", "do\tit", "maybe", "no", "okay"]) {
    assert.equal(chatGrant.isClearYes(bad), false, `expected reject: ${JSON.stringify(bad)}`);
  }
});

test("forged agent send 'yes' (even with body.owner=true) mints no grant", async () => {
  const backend = makeBackend();
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Approve @lane-x?" });

  // Agent tries to spoof owner via body.owner: true
  const agentRes = await callChatInput(backend, overlordCaller, "rn-ov", { text: "yes", owner: true, clientMsgId: "msg-forged-1" });
  assert.equal(agentRes.status, 200);
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Direct helper guard
  const direct = await chatGrant.handleChatGrantOwnerInput({ actor: { kind: "agent", id: "rn-ov" }, targetAgentId: "rn-ov", text: "yes", msgId: "msg-forged-2", homeDir: home });
  assert.deepEqual(direct, { handled: false, minted: false });
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Full middleware with x-vs-agent-id header (MCP/agent send path)
  const mw = createVibesquadMiddleware(rootDir, { backend, homeDir: home });
  const req = createSyntheticRequest({
    method: "POST",
    path: "/__vibesquad/runner/agents/rn-ov/input",
    headers: { "content-type": "application/json", "x-vs-agent-id": "rn-lead-x", "x-vs-agent-token": "tok-rn-lead-x" },
    body: Buffer.from(JSON.stringify({ text: "yes", owner: true, clientMsgId: "msg-forged-3" })),
    deviceId: "dev-owner",
  });
  await dispatchMiddleware(mw, req);
  assert.equal(grants._liveGrantsForTest().length, 0);
});

test("quoted/forwarded yes and longer messages mint no grant and server replies unclear", async () => {
  const backend = makeBackend();
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Approve @lane-x?" });

  for (const text of ["> yes", "\"yes\"", "yeah sure go ahead with that", "> earlier\nyes", "yes?"]) {
    const before = backend.sent.length;
    await callChatInput(backend, ownerCaller, "rn-ov", { text });
    assert.equal(grants._liveGrantsForTest().length, 0, `must not mint for ${JSON.stringify(text)}`);
    assert.ok(backend.sent.length > before);
    assert.match(backend.sent.at(-1).text, /unclear/i);
  }
});

test("replay of the same message id mints no second grant (even for a new ask or after restart)", async () => {
  const backend = makeBackend();
  const msgId = "msg-replay-42";
  const askRes = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Ask 1?" });
  assert.equal(askRes.status, 200);
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: msgId });
  assert.equal(grants._liveGrantsForTest().length, 1);

  // Verify O_EXCL ledger file exists
  const ledgerPath = join(grants.grantDir("sq", home), `chat-msg-${msgId}.json`);
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger.msgId, msgId);

  // Replay against closed ask -> no second grant
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: msgId });
  assert.equal(grants._liveGrantsForTest().length, 1);

  // Simulate restart + new ask, replay SAME msgId -> blocked by ledger, ask stays ungranted
  chatGrant._resetChatGrantsForTest();
  const askRes2 = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b2", wording: "Ask 2?" });
  assert.equal(askRes2.status, 200);
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: msgId });
  assert.equal(grants._liveGrantsForTest().length, 1);
  assert.match(backend.sent.at(-1).text, /already used/i);
});

test("yes after expiry mints nothing and reports expired once", async () => {
  let now = 1_700_000_000_000;
  const backend = makeBackend();
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Ask expiring?", ttlMs: 5_000 }, { now: () => now });

  now += 6_000;
  const res = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "yes",
    msgId: "msg-exp-1",
    postChat: chatGrant.chatGrantPostSink(backend, (e) => backend.appendLog(e)),
    now,
    homeDir: home,
  });
  assert.equal(res.minted, false);
  assert.equal(res.reason, "expired");
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.match(backend.sent.at(-1).text, /expired/i);

  // Subsequent plain chat does not repeat expired spam
  const later = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "how is the build?",
    postChat: chatGrant.chatGrantPostSink(backend, (e) => backend.appendLog(e)),
    now: now + 1_000,
    homeDir: home,
  });
  assert.equal(later.handled, false);
});

test("two open asks mint nothing and server explains in chat", async () => {
  const backend = makeBackend();
  const a1 = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "bx", wording: "Approve @lane-x?" });
  const a2 = await callAsk(backend, overlordCaller, { caller: "rn-lead-y", lane: "lane-y", branch: "by", wording: "Approve @lane-y?" });
  assert.equal(a1.status, 200);
  assert.equal(a2.status, 200);
  assert.equal(a2.body.openCount, 2);

  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-two-1" });
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.match(backend.sent.at(-1).text, /2 open review-override asks/i);
  assert.match(backend.sent.at(-1).text, /@lane-x/);
  assert.match(backend.sent.at(-1).text, /@lane-y/);
});

test("yes meant for a different question: wrong chat does not mint, and ask registered after yes is not satisfied", async () => {
  const backend = makeBackend();
  // Owner says yes BEFORE any ask exists -> no grant + server says so
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-early-1" });
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.match(backend.sent.at(-1).text, /No open review-override ask/i);

  // Ask registered AFTER the yes -> still open, not satisfied by earlier yes
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "bx", wording: "Approve @lane-x?" });
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Yes sent to a DIFFERENT chat (lane-y) -> does not mint lane-x's ask
  await callChatInput(backend, ownerCaller, "rn-lead-y", { text: "yes", clientMsgId: "msg-other-chat-1" });
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Delayed message with msgAt before ask.registeredAt -> does not mint
  const delayed = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "yes",
    msgId: "msg-delayed-1",
    msgAt: Date.now() - 60_000,
    postChat: chatGrant.chatGrantPostSink(backend, (e) => backend.appendLog(e)),
    homeDir: home,
  });
  assert.equal(delayed.minted, false);
  assert.equal(delayed.reason, "no-open-ask");
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Normal unrelated message with NO open ask does not spam
  chatGrant._resetChatGrantsForTest();
  const sentBefore = backend.sent.length;
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "what is the status of @lane-x?" });
  assert.equal(backend.sent.length, sentBefore + 1); // only the owner message itself, no server reply
});

test("non-Overlord registering an ask is refused (worker, lane lead, buddy, owner, conflicted hub)", async () => {
  const backend = makeBackend();
  for (const badCaller of [
    ownerCaller,
    { kind: "agent", id: "rn-worker", role: "worker", team: "sq", lane: "lane-x", overlord: false },
    { kind: "agent", id: "rn-lead-x", role: "lead", team: "sq", lane: "lane-x", overlord: false },
    { kind: "agent", id: "rn-buddy", role: "brainstorm", team: "sq", lane: "hub", overlord: false },
  ]) {
    const r = await callAsk(backend, badCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Approve?" });
    assert.equal(r.status, 403, `expected 403 for ${JSON.stringify(badCaller)}`);
  }

  // Contested hub roster: two live leads in hub -> neither is unique live Overlord winner
  const contestedAgents = [...makeAgents(), { id: "rn-ov-2", title: "Hub Lead 2", status: "idle", labels: { team: "sq", lane: "hub", role: "lead", overlord: "true" } }];
  const contestedBackend = makeBackend(contestedAgents);
  const rConflict = await callAsk(contestedBackend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Approve?" });
  assert.equal(rConflict.status, 403);
  assert.equal(backend.sent.length, 0);
  assert.equal(contestedBackend.sent.length, 0);
});

test("undelivered confirmation reply leaves grant unredeemable (fail closed)", async () => {
  const backend = makeBackend();
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Approve @lane-x?" });
  const r = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "yes",
    msgId: "msg-fail-reply",
    postChat: async () => { throw new Error("chat down"); },
    homeDir: home,
  });
  assert.equal(r.minted, true);
  assert.equal(r.delivered, false);
  const live = grants._liveGrantsForTest();
  assert.equal(live.length, 1);
  const redeem = grants.consumeGrant({ team: "sq", ref: `grant:${live[0].id}`, caller: "rn-lead-x", lane: "lane-x" });
  assert.equal(redeem.ok, false);
  assert.match(redeem.reason, /never delivered/i);
});

test("relay auth: relayed owner device mints; relayed tester/playtest/revoked device does not", async () => {
  writeDevices([
    { id: "dev-owner", name: "Phone", role: "owner", tokenHash: sha256("tok-owner") },
    { id: "dev-tester", name: "Tester", role: "bug-tester", allowedTeams: ["sq"], tokenHash: sha256("tok-tester") },
    { id: "dev-playtest", name: "Playtest", role: "owner-playtest", tokenHash: sha256("tok-playtest") },
  ]);
  const backend = makeBackend();
  const mw = createVibesquadMiddleware(rootDir, { backend, homeDir: home });
  const askRes = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b-relay", wording: "Approve @lane-x from phone?" });
  assert.equal(askRes.status, 200);

  // Non-owner relayed devices cannot mint
  for (const devId of ["dev-tester", "dev-playtest", "dev-revoked"]) {
    const req = createSyntheticRequest({
      method: "POST",
      path: "/__vibesquad/runner/agents/rn-ov/input",
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ text: "yes", clientMsgId: `msg-relay-${devId}` })),
      deviceId: devId,
    });
    const out = await dispatchMiddleware(mw, req);
    assert.ok(out.status === 401 || out.status === 403, `expected 401/403 for ${devId}, got ${out.status}`);
    assert.equal(grants._liveGrantsForTest().length, 0);
  }

  // Paired owner device through E5 relay reaches owner actor and mints
  const okReq = createSyntheticRequest({
    method: "POST",
    path: "/__vibesquad/runner/agents/rn-ov/input",
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ text: "yep", clientMsgId: "msg-relay-owner-ok" })),
    deviceId: "dev-owner",
  });
  const okOut = await dispatchMiddleware(mw, okReq);
  assert.equal(okOut.status, 200);
  const live = grants._liveGrantsForTest();
  assert.equal(live.length, 1);
  assert.equal(live[0].lane, "lane-x");
  assert.equal(live[0].caller, "rn-lead-x");
  assert.equal(grants.consumeGrant({ team: "sq", ref: `grant:${live[0].id}`, caller: "rn-lead-x", lane: "lane-x" }).ok, true);
});
