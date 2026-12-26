import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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

test("happy path: server posts binding line, owner yes mints single-use grant, decision log omits grant ref", async () => {
  const backend = makeBackend();
  // Even if Overlord wording falsely claims "@ui", server appends its own binding line from the bound record.
  const wording = "Grant ONE Review override for @ui? Reply yes to approve.";
  const askRes = await callAsk(backend, overlordCaller, {
    caller: "rn-lead-x",
    lane: "lane-x",
    branch: "feat/try-x",
    wording,
  });
  assert.equal(askRes.status, 200);
  assert.equal(askRes.body.ok, true);
  assert.equal(askRes.body.openCount, 1);

  // Server itself posted wording + binding line built from bound record (M2)
  assert.equal(backend.sent.length, 1);
  assert.equal(backend.sent[0].id, "rn-ov");
  assert.ok(backend.sent[0].text.startsWith(wording));
  assert.match(
    backend.sent[0].text,
    /^Grants: one Review round-cap override · @lane-x · Lead X \(rn-lead-x\) · ask expires \d{1,2}:\d{2} [AP]M E[SD]T \(grant valid 15m after approval\)$/m,
  );
  assert.equal(backend.sent[0].opts.serverPing, true);

  // Owner sends plain yes (case + punct insensitive)
  const inRes = await callChatInput(backend, ownerCaller, "rn-ov", { text: "  Do it!  ", clientMsgId: "msg-happy-1" });
  assert.equal(inRes.status, 200);

  const live = grants._liveGrantsForTest();
  assert.equal(live.length, 1);
  assert.equal(live[0].team, "sq");
  assert.equal(live[0].lane, "lane-x");
  assert.equal(live[0].caller, "rn-lead-x");

  // Server confirmation reply to Overlord names lane, agent, ET expiry and grant ref
  const confirm = backend.sent.at(-1);
  assert.equal(confirm.id, "rn-ov");
  assert.match(confirm.text, /@lane-x/);
  assert.match(confirm.text, /rn-lead-x/);
  assert.match(confirm.text, /expires \d{1,2}:\d{2} [AP]M E[SD]T/);
  assert.ok(confirm.text.includes(`grant:${live[0].id}`));

  // L1: Squad-wide decision log must NOT contain grant:<id> or the raw grant id
  assert.ok(backend.logs.length >= 2);
  for (const entry of backend.logs) {
    assert.equal(entry.text.includes(`grant:${live[0].id}`), false, `log leaked grant ref: ${entry.text}`);
    assert.equal(entry.text.includes(live[0].id), false, `log leaked grant id: ${entry.text}`);
  }
  assert.match(backend.logs.at(-1).text, /granted.*refHash [0-9a-f]{12}/);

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

test("H1: normal owner yes/do it/send it to any agent with no pending ask is silent with zero I/O", async () => {
  const backend = makeBackend();
  // Register an open ask on rn-ov to prove other targets stay completely untouched and silent.
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Approve @lane-x?" });
  const sentBefore = backend.sent.length;
  const logsBefore = backend.logs.length;

  for (const [targetId, text] of [
    ["rn-worker", "yes"],
    ["rn-worker", "do it"],
    ["rn-lead-x", "send it"],
    ["rn-buddy", "ok"],
  ]) {
    const r = await callChatInput(backend, ownerCaller, targetId, { text });
    assert.equal(r.status, 200);
    // Direct check with throwing postChat guarantees zero I/O
    const direct = await chatGrant.handleChatGrantOwnerInput({
      actor: ownerCaller,
      targetAgentId: targetId,
      text,
      postChat: async () => { throw new Error("must not be called"); },
      homeDir: home,
    });
    assert.deepEqual(direct, { handled: false, minted: false });
  }
  assert.equal(backend.sent.length, sentBefore + 4); // only the 4 owner messages themselves
  assert.equal(backend.logs.length, logsBefore);
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Also silent for the Overlord itself when it has NO open ask
  chatGrant._resetChatGrantsForTest();
  const s0 = backend.sent.length;
  const l0 = backend.logs.length;
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "do it" });
  assert.equal(backend.sent.length, s0 + 1);
  assert.equal(backend.logs.length, l0);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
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

test("M1: any non-yes owner message closes the ask with a short notice; later yes is silent and mints nothing", async () => {
  for (const text of ["> yes", "\"yes\"", "yeah sure go ahead with that", "> earlier\nyes", "yes?", "how is the build?"]) {
    chatGrant._resetChatGrantsForTest();
    grants._resetGrantsForTest();
    const backend = makeBackend();
    await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Approve @lane-x?" });
    const sentBefore = backend.sent.length;
    const logsBefore = backend.logs.length;

    await callChatInput(backend, ownerCaller, "rn-ov", { text });
    assert.equal(grants._liveGrantsForTest().length, 0, `must not mint for ${JSON.stringify(text)}`);
    // Owner message + short closed notice in chat (idea-3626)
    assert.equal(backend.sent.length, sentBefore + 2, `expected owner msg + close notice for ${JSON.stringify(text)}`);
    assert.match(backend.sent.at(-1).text, /Ask closed, nothing granted/);
    // One short server note recorded in the log
    assert.equal(backend.logs.length, logsBefore + 1);
    assert.match(backend.logs.at(-1).text, /Ask closed, nothing granted/);
    assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);

    // A later plain yes does NOT mint and sends no server reply/log
    const sAfter = backend.sent.length;
    const lAfter = backend.logs.length;
    await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-after-close" });
    assert.equal(grants._liveGrantsForTest().length, 0);
    assert.equal(backend.sent.length, sAfter + 1);
    assert.equal(backend.logs.length, lAfter);
  }
});

test("M1 production path: handleRunnerApi uses server-assigned msgAt, ignores spoofed client msgAt", async () => {
  const backend = makeBackend();
  const origSend = backend.sendAgentPrompt.bind(backend);
  let registerDuringSend = true;
  backend.sendAgentPrompt = async (id, text, opts = {}) => {
    const res = await origSend(id, text, opts);
    if (registerDuringSend) {
      registerDuringSend = false;
      // Wait >1ms so ask.registeredAt is strictly after runner-api's serverMsgAt.
      await new Promise((r) => setTimeout(r, 15));
      const askRes = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b-race", wording: "Approve @lane-x?" });
      assert.equal(askRes.status, 200);
    }
    return res;
  };

  // Owner "yes" arrived BEFORE the ask was registered; spoofed future msgAt in body must be ignored.
  const firstRes = await callChatInput(backend, ownerCaller, "rn-ov", {
    text: "yes",
    clientMsgId: "msg-prod-race-1",
    msgAt: Date.now() + 60_000,
    timestamp: Date.now() + 60_000,
  });
  assert.equal(firstRes.status, 200);
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), true);

  // Next owner "yes" sent AFTER the ask was registered mints the grant through handleRunnerApi.
  const secondRes = await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-prod-race-2" });
  assert.equal(secondRes.status, 200);
  assert.equal(grants._liveGrantsForTest().length, 1);
  assert.equal(grants._liveGrantsForTest()[0].lane, "lane-x");
});

test("replay of the same message id mints no second grant (even for a new ask or after restart) and L4 prunes >24h ledger files", async () => {
  const backend = makeBackend();
  const msgId = "msg-replay-42";
  const askRes = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b1", wording: "Ask 1?" });
  assert.equal(askRes.status, 200);
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: msgId });
  assert.equal(grants._liveGrantsForTest().length, 1);

  // Verify O_EXCL ledger file exists
  const dir = grants.grantDir("sq", home);
  const ledgerPath = join(dir, `chat-msg-${msgId}.json`);
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger.msgId, msgId);

  // Seed an old (>24h) ledger file and a card-*.json marker to verify L4 pruning.
  const oldLedger = join(dir, "chat-msg-old-entry.json");
  const cardMarker = join(dir, "card-keep-me.json");
  writeFileSync(oldLedger, JSON.stringify({ msgId: "old-entry" }));
  writeFileSync(cardMarker, JSON.stringify({ cardId: "keep-me" }));
  const oldDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(oldLedger, oldDate, oldDate);
  utimesSync(cardMarker, oldDate, oldDate);

  // Simulate restart + new ask, replay SAME msgId -> blocked by ledger, and opportunistic prune removes old entry only
  chatGrant._resetChatGrantsForTest();
  const askRes2 = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b2", wording: "Ask 2?" });
  assert.equal(askRes2.status, 200);
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: msgId });
  assert.equal(grants._liveGrantsForTest().length, 1);
  assert.match(backend.sent.at(-1).text, /already used/i);
  assert.equal(existsSync(oldLedger), false, "expected >24h chat-msg ledger file to be pruned");
  assert.equal(existsSync(ledgerPath), true, "expected recent chat-msg ledger file to be kept");
  assert.equal(existsSync(cardMarker), true, "expected card-*.json marker never to be pruned");
  rmSync(cardMarker, { force: true });
});

test("yes after expiry (<15m) mints nothing and reports expired once; non-yes or >15m is silent", async () => {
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

  // Expired >15m ago -> completely silent even on "yes"
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b2", wording: "Ask old?", ttlMs: 5_000 }, { now: () => now });
  now += 5_000 + 16 * 60 * 1000;
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov", now), false);
  const oldExp = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "yes",
    postChat: async () => { throw new Error("must be silent past 15m"); },
    now,
    homeDir: home,
  });
  assert.deepEqual(oldExp, { handled: false, minted: false });

  // Expired <15m ago with a non-yes -> silent and dropped so a later "yes" doesn't fire stale notice
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b3", wording: "Ask nonyes?", ttlMs: 5_000 }, { now: () => now });
  now += 6_000;
  const nonYes = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "status?",
    postChat: async () => { throw new Error("must be silent on non-yes after expiry"); },
    now,
    homeDir: home,
  });
  assert.deepEqual(nonYes, { handled: false, minted: false });
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov", now), false);
});

test("L2: one open ask per Overlord (409 on 2nd) and global cap of 10 across Squads (429)", async () => {
  const backend = makeBackend();
  const a1 = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "bx", wording: "Approve @lane-x?" });
  assert.equal(a1.status, 200);
  const sentBefore = backend.sent.length;
  const a2 = await callAsk(backend, overlordCaller, { caller: "rn-lead-y", lane: "lane-y", branch: "by", wording: "Approve @lane-y?" });
  assert.equal(a2.status, 409);
  assert.equal(backend.sent.length, sentBefore);

  // Closing the first ask allows a new one for the same Overlord
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "never mind" });
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
  const a3 = await callAsk(backend, overlordCaller, { caller: "rn-lead-y", lane: "lane-y", branch: "by", wording: "Approve @lane-y?" });
  assert.equal(a3.status, 200);

  // Global cap: 9 more distinct Squads/Overlords fill the cap to 10; the 10th extra (11th total) gets 429
  const extraTeams = [...teams];
  for (let i = 1; i <= 10; i++) {
    extraTeams.push({ id: `sq-${i}`, name: `Squad ${i}`, lanes: [{ id: "hub", name: "Hub", hub: true }] });
  }
  const origHomeTeams = readFileSync(join(home, "teams.json"), "utf8");
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: extraTeams }, null, 2));
  try {
    for (let i = 1; i <= 10; i++) {
      const tId = `sq-${i}`;
      const ovId = `rn-ov-cap-${i}`;
      const capBackend = makeBackend([{ id: ovId, title: `OV ${i}`, status: "idle", labels: { team: tId, lane: "hub", role: "lead", overlord: "true" } }]);
      const r = await callAsk(
        capBackend,
        { kind: "agent", id: ovId, role: "lead", team: tId, lane: "hub", overlord: true },
        { caller: ovId, lane: "hub", branch: `b-${i}`, wording: `Ask ${i}?` },
      );
      assert.equal(r.status, i <= 9 ? 200 : 429, `squad ${i} expected ${i <= 9 ? 200 : 429}, got ${r.status}`);
    }
  } finally {
    writeFileSync(join(home, "teams.json"), origHomeTeams);
  }
});

test("L3: hook error does not fail owner message delivery (keeps 200)", async () => {
  const badHome = join(baseTmp, "bad-home");
  mkdirSync(badHome, { recursive: true });
  // Place a regular file where override-grants directory must be created so claimMessageLedger throws.
  writeFileSync(join(badHome, "override-grants"), "not-a-dir");

  const backend = makeBackend();
  const askRes = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "b-err", wording: "Approve @lane-x?" }, { homeDir: badHome });
  assert.equal(askRes.status, 200);

  const inRes = await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-l3-err" }, { homeDir: badHome });
  assert.equal(inRes.status, 200);
  assert.equal(inRes.body.ok, true);
  assert.equal(grants._liveGrantsForTest().length, 0);
});

test("yes meant for a different question: wrong chat does not mint, and ask registered after yes is not satisfied", async () => {
  const backend = makeBackend();
  // Owner says yes BEFORE any ask exists -> no grant + silent (H1)
  const s0 = backend.sent.length;
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-early-1" });
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.equal(backend.sent.length, s0 + 1);

  // Ask registered AFTER the yes -> still open, not satisfied by earlier yes
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", branch: "bx", wording: "Approve @lane-x?" });
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Yes sent to a DIFFERENT chat (lane-y) -> does not mint lane-x's ask
  await callChatInput(backend, ownerCaller, "rn-lead-y", { text: "yes", clientMsgId: "msg-other-chat-1" });
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), true);

  // Delayed message with msgAt before ask.registeredAt -> does not mint and does not close ask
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
  assert.equal(delayed.handled, false);
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), true);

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

test("idea-3586: yes during pending postChat mints nothing; yes after postChat resolves mints", async () => {
  const backend = makeBackend();
  let resolvePost;
  let markPostStarted;
  const postStarted = new Promise((r) => { markPostStarted = r; });
  const postDone = new Promise((r) => { resolvePost = r; });

  const askPromise = callAsk(
    backend,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", branch: "b-post-race", wording: "Approve @lane-x?" },
    {
      postChat: async () => {
        markPostStarted();
        await postDone;
      },
    },
  );
  await postStarted;

  // While postChat is pending, the ask is not pending/eligible for owner input.
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
  const midMsgAt = Date.now();
  const midRes = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "yes",
    msgId: "msg-during-post-1",
    msgAt: midMsgAt,
    postChat: chatGrant.chatGrantPostSink(backend, (e) => backend.appendLog(e)),
    homeDir: home,
  });
  assert.deepEqual(midRes, { handled: false, minted: false });
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Production path while postChat is still pending also mints nothing and leaves the slot reserved.
  const midHttp = await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-during-post-http" });
  assert.equal(midHttp.status, 200);
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Concurrent second ask from the same Overlord still hits 409 because the slot is reserved.
  const dupRes = await callAsk(backend, overlordCaller, { caller: "rn-lead-y", lane: "lane-y", branch: "b-dup", wording: "Dup?" });
  assert.equal(dupRes.status, 409);

  // Resolve postChat strictly after midMsgAt so registeredAt > midMsgAt.
  await new Promise((r) => setTimeout(r, 15));
  resolvePost();
  const askRes = await askPromise;
  assert.equal(askRes.status, 200);
  assert.equal(askRes.body.ok, true);
  assert.ok(Date.parse(askRes.body.registeredAt) > midMsgAt);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), true);

  // A delayed yes whose msgAt fell during pending postChat still mints nothing.
  const delayedRes = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "yes",
    msgId: "msg-during-post-delayed",
    msgAt: midMsgAt,
    postChat: chatGrant.chatGrantPostSink(backend, (e) => backend.appendLog(e)),
    homeDir: home,
  });
  assert.deepEqual(delayedRes, { handled: false, minted: false });
  assert.equal(grants._liveGrantsForTest().length, 0);

  // A yes arriving after postChat resolves mints the grant.
  const afterRes = await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-after-post-1" });
  assert.equal(afterRes.status, 200);
  const live = grants._liveGrantsForTest();
  assert.equal(live.length, 1);
  assert.equal(live[0].lane, "lane-x");
  assert.equal(live[0].caller, "rn-lead-x");
});

test("idea-3586: failed postChat (throw or ok:false) leaves no eligible ask", async () => {
  const backend = makeBackend();

  // Case 1: postChat throws asynchronously while an owner yes arrives in flight.
  let rejectPost;
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  const failed = new Promise((_r, rej) => { rejectPost = rej; });
  const askPromise = callAsk(
    backend,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", branch: "b-fail-throw", wording: "Approve?" },
    {
      postChat: async () => {
        markStarted();
        await failed;
      },
    },
  );
  await started;
  const midAttempt = await chatGrant.handleChatGrantOwnerInput({
    actor: ownerCaller,
    targetAgentId: "rn-ov",
    text: "yes",
    msgId: "msg-fail-throw-mid",
    postChat: chatGrant.chatGrantPostSink(backend, (e) => backend.appendLog(e)),
    homeDir: home,
  });
  assert.deepEqual(midAttempt, { handled: false, minted: false });
  rejectPost(new Error("chat transport down"));
  const askRes = await askPromise;
  assert.equal(askRes.status, 502);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
  const afterThrow = await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-fail-throw-after" });
  assert.equal(afterThrow.status, 200);
  assert.equal(grants._liveGrantsForTest().length, 0);

  // Case 2: postChat resolves with { ok: false }.
  const askRes2 = await callAsk(
    backend,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", branch: "b-fail-okfalse", wording: "Approve?" },
    { postChat: async () => ({ ok: false, error: "rejected" }) },
  );
  assert.equal(askRes2.status, 502);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
  const afterOkFalse = await callChatInput(backend, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-fail-okfalse-after" });
  assert.equal(afterOkFalse.status, 200);
  assert.equal(grants._liveGrantsForTest().length, 0);
});

test("idea-3587: Grants line drops unverified branch, keeps target-verified branch, and labels ask vs grant expiry", async () => {
  const start = 1_700_000_000_000;
  // 1. Target has no labels.branch -> Overlord-supplied branch must be dropped from Grants: line.
  const backend = makeBackend();
  const r1 = await callAsk(
    backend,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", branch: "spoofed/branch", wording: "Approve @lane-x?", ttlMs: 60_000 },
    { now: () => start },
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.body.bindingLine.includes("spoofed/branch"), false, `unverified branch leaked into bindingLine: ${r1.body.bindingLine}`);
  assert.match(r1.body.bindingLine, /ask expires \d{1,2}:\d{2} [AP]M E[SD]T/);
  assert.match(r1.body.bindingLine, /grant valid 15m after approval/);

  // 2. Target has labels.branch that differs from Overlord-supplied branch -> still dropped.
  chatGrant._resetChatGrantsForTest();
  const agentsWithBranch = makeAgents().map((a) =>
    a.id === "rn-lead-x" ? { ...a, labels: { ...a.labels, branch: "real/branch" } } : a,
  );
  const b2 = makeBackend(agentsWithBranch);
  const r2 = await callAsk(
    b2,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", branch: "wrong/branch", wording: "Approve @lane-x?" },
    { now: () => start },
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.body.bindingLine.includes("wrong/branch"), false);
  assert.equal(r2.body.bindingLine.includes("branch "), false);

  // 3. Target has matching labels.branch -> verified branch is shown.
  chatGrant._resetChatGrantsForTest();
  const r3 = await callAsk(
    b2,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", branch: "real/branch", wording: "Approve @lane-x?" },
    { now: () => start },
  );
  assert.equal(r3.status, 200);
  assert.match(r3.body.bindingLine, /· branch real\/branch ·/);

  // 4. Branch may be omitted altogether.
  chatGrant._resetChatGrantsForTest();
  const r4 = await callAsk(
    b2,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", wording: "Approve @lane-x?" },
    { now: () => start },
  );
  assert.equal(r4.status, 200);
  assert.equal(r4.body.bindingLine.includes("branch "), false);
});

test("idea-3626: queued/deliveryBlocked/ok:false from defaultPostChat fail ask (502) and allow retry", async () => {
  for (const res of [{ queued: true, ahead: 1 }, { deliveryBlocked: true }, { ok: false, error: "blocked" }]) {
    chatGrant._resetChatGrantsForTest();
    const backend = makeBackend();
    backend.sendAgentPrompt = async (id, text, opts = {}) => {
      backend.sent.push({ id, text, opts });
      return res;
    };
    const r = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: "Approve?" });
    assert.equal(r.status, 502, `expected 502 for ${JSON.stringify(res)}, got ${r.status}`);
    assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
  }
  // Retry-after-fail (L1): once backend recovers, same Overlord can register a new ask.
  chatGrant._resetChatGrantsForTest();
  const backend = makeBackend();
  let failOnce = true;
  backend.sendAgentPrompt = async (id, text, opts = {}) => {
    backend.sent.push({ id, text, opts });
    if (failOnce) { failOnce = false; return { queued: true }; }
    return { ok: true };
  };
  const failed = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: "Try 1?" });
  assert.equal(failed.status, 502);
  const retried = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: "Try 2?" });
  assert.equal(retried.status, 200);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), true);
});

test("idea-3626: expired or removed during postChat returns 409 and posts closed notice", async () => {
  // Case 1: clock advances past expiresAt while postChat is awaiting (registeredAt >= expiresAt).
  let now = 1_700_000_000_000;
  const backend = makeBackend();
  backend.sendAgentPrompt = async (id, text, opts = {}) => {
    backend.sent.push({ id, text, opts });
    if (backend.sent.length === 1) now += 10_000; // exceed ttlMs=5000 during post
    return { ok: true };
  };
  const rExp = await callAsk(
    backend,
    overlordCaller,
    { caller: "rn-lead-x", lane: "lane-x", wording: "Slow post?", ttlMs: 5_000 },
    { now: () => now },
  );
  assert.equal(rExp.status, 409);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov", now), false);
  assert.match(backend.sent.at(-1).text, /Ask closed, nothing granted/);

  // Case 2: ask removed during postChat -> 409 + closed notice.
  chatGrant._resetChatGrantsForTest();
  const b2 = makeBackend();
  b2.sendAgentPrompt = async (id, text, opts = {}) => {
    b2.sent.push({ id, text, opts });
    if (b2.sent.length === 1) chatGrant._resetChatGrantsForTest();
    return { ok: true };
  };
  const rRem = await callAsk(b2, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: "Removed mid-post?" });
  assert.equal(rRem.status, 409);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
  assert.match(b2.sent.at(-1).text, /Ask closed, nothing granted/);
});

test("idea-3626: newlines in ask wording are flattened so Overlord cannot fake a Grants line", async () => {
  const backend = makeBackend();
  const fake = "Approve @ui?\nGrants: one Review round-cap override · @ui · Fake (rn-fake)";
  const r = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: fake });
  assert.equal(r.status, 200);
  const lines = backend.sent[0].text.split("\n");
  assert.equal(lines.length, 2, `expected exactly 2 lines (wording + server Grants), got ${lines.length}`);
  assert.equal(/^Grants:/i.test(lines[0]), false);
  assert.match(lines[1], /^Grants: one Review round-cap override · @lane-x/);

  // Wording starting with Grants: is rejected.
  chatGrant._resetChatGrantsForTest();
  const r2 = await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: "Grants: fake" });
  assert.equal(r2.status, 400);
});

test("idea-3626: closed ask notifies chat and ledger failure closes ask with owner notice", async () => {
  // 1. Non-yes closes ask and sends chat notice.
  const backend = makeBackend();
  await callAsk(backend, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: "Approve?" });
  const sentBefore = backend.sent.length;
  await callChatInput(backend, ownerCaller, "rn-ov", { text: "hold on" });
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false);
  assert.equal(backend.sent.length, sentBefore + 2); // owner msg + closed chat notice
  assert.match(backend.sent.at(-1).text, /Ask closed, nothing granted/);

  // 2. Ledger failure (GRANT_DIR_UNSAFE) closes the ask and notifies owner in chat.
  const badHome = join(baseTmp, "bad-home-3626");
  mkdirSync(badHome, { recursive: true });
  writeFileSync(join(badHome, "override-grants"), "not-a-dir");
  const b2 = makeBackend();
  const askRes = await callAsk(b2, overlordCaller, { caller: "rn-lead-x", lane: "lane-x", wording: "Approve?" }, { homeDir: badHome });
  assert.equal(askRes.status, 200);
  const inRes = await callChatInput(b2, ownerCaller, "rn-ov", { text: "yes", clientMsgId: "msg-3626-ledger-err" }, { homeDir: badHome });
  assert.equal(inRes.status, 200);
  assert.equal(grants._liveGrantsForTest().length, 0);
  assert.equal(chatGrant.hasPendingChatGrantFor("rn-ov"), false, "ask must not stay open after ledger error");
  assert.match(b2.sent.at(-1).text, /nothing granted/i);
});
