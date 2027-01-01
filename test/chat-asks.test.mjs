// Tests for server/chat-asks.mjs (idea-3549, idea-3561):
// - Parity with src/decisionLogic.ts
// - Incremental JSONL reading (0 bytes/opens on unchanged poll, rotation/truncation reset)
// - Answered / dismissed / withdrawn / superseded asks stay gone (including after server restart)
// - Archived, closed non-resumable, retired, digest, and replaced chats are excluded and evicted
// - Squad isolation (orphan/unassigned skipped; cross-Squad never mixed)
// - Mock seats (mockSeat=1, vs.tools=none, unknown labels) never read or returned
// - Owner-only HTTP auth on GET /__vibesquad/decisions (unauth/agent/read-only/tester -> 403)
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  alternativeText as srvAltText,
  approvalText as srvApprovalText,
  chatAskDismissKey as srvDismissKey,
  chatAsksFromEvents,
  chatDecisionBaseId,
  createChatAskIndex,
  decodeChatTransfer as srvDecodeTransfer,
  parseChatDecisionFence,
  parseScopedChatAskId as srvParseScoped,
  replacedChatAgentIds,
  scopedChatAskId as srvScopedId,
} from "../server/chat-asks.mjs";
import { handleDecisionsList, resetDecisionStateForTest } from "../server/decisions.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { Runner } from "../runner/runner.mjs";
import { createServer as createRunnerServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import {
  alternativeText as uiAltText,
  approvalText as uiApprovalText,
  chatAskDismissKey as uiDismissKey,
  chatDecisionStates as uiChatDecisionStates,
  decisionCardId as uiCardId,
  decisionFromEntries as uiDecisionFromEntries,
  parseDecision as uiParseDecision,
  parseScopedChatAskId as uiParseScoped,
  scopedChatAskId as uiScopedId,
} from "../src/decisionLogic.ts";
import { pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";
import { decodeChatTransfer as uiDecodeTransfer, encodeChatTransfer } from "../src/contextChipLogic.ts";

const TEAMS = [
  { id: "alpha", name: "Alpha", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "feat", name: "Feature" }] },
  { id: "beta", name: "Beta", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "ui", name: "UI" }] },
];

const fence = ({ summary, decides = "Changes plan", action = "Ship it", alt = ["Hold it"], kind, riff, status, supersedes, withdrawn }) => {
  const lines = ["```vs:decision"];
  if (kind) lines.push(`kind: ${kind}`);
  if (status) lines.push(`status: ${status}`);
  if (withdrawn) lines.push(`withdrawn: true`);
  if (supersedes) lines.push(`supersedes: ${supersedes}`);
  if (summary) lines.push(`summary: ${summary}`);
  if (decides && !status && !withdrawn) lines.push(`decides: ${decides}`);
  if (action && !kind && !status && !withdrawn) lines.push(`do: ${action}`);
  if (!kind && !status && !withdrawn) for (const a of alt) lines.push(`alt: ${a}`);
  if (riff) lines.push(`vs:riff @${riff}`);
  lines.push("```");
  return lines.join("\n");
};

function makeHome(t) {
  const base = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-chat-asks-"));
  mkdirSync(join(base, "runner", "agents"), { recursive: true });
  mkdirSync(join(base, "teams", "alpha"), { recursive: true });
  mkdirSync(join(base, "teams", "beta"), { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function writeAgentLog(home, id, events) {
  const file = join(home, "runner", "agents", `${id}.jsonl`);
  writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return file;
}

function appendAgentLog(home, id, events) {
  const file = join(home, "runner", "agents", `${id}.jsonl`);
  appendFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}

function makeAgent(id, team, lane, role, extra = {}) {
  return {
    id,
    title: extra.title ?? `${role}-${lane}`,
    status: extra.status ?? "idle",
    cwd: `/repo/${team}`,
    labels: { team, lane, role, backend: "runner", ...(extra.labels ?? {}) },
    ...(extra.createdAt !== undefined ? { createdAt: extra.createdAt } : {}),
    ...(extra.archivedAt ? { archivedAt: extra.archivedAt } : {}),
    ...(extra.resumable !== undefined ? { resumable: extra.resumable } : {}),
  };
}

test("server/chat-asks matches src/decisionLogic parsing, ids, replies, and transfer decoding", () => {
  const body = "summary: Ship alpha?\ndecides: Release scope\ndo: Ship now\nalt: Wait until tomorrow\nvs:riff @feat";
  const srv = parseChatDecisionFence(body);
  const ui = uiParseDecision(body);
  assert.deepEqual(srv, ui);

  const ref = "message:rn-w1/2026-12-26T08:00:00.000Z";
  assert.equal(chatDecisionBaseId(srv, ref), uiCardId("rn-w1", ui, ref));
  assert.equal(srvScopedId(chatDecisionBaseId(srv, ref), "Alpha"), uiScopedId(uiCardId("rn-w1", ui, ref), "Alpha"));
  assert.deepEqual(srvParseScoped(srvScopedId(chatDecisionBaseId(srv, ref), "alpha")), uiParseScoped(uiScopedId(uiCardId("rn-w1", ui, ref), "alpha")));
  assert.equal(srvDismissKey("decision:alpha:feat:abc", ref), uiDismissKey("decision:alpha:feat:abc", ref));
  assert.equal(srvApprovalText(srv), uiApprovalText(ui));
  assert.equal(srvAltText("Wait until tomorrow"), uiAltText("Wait until tomorrow"));

  const encoded = encodeChatTransfer("Yes, ship it", ref, "Worker");
  assert.deepEqual(srvDecodeTransfer(encoded), uiDecodeTransfer(encoded));
});

test("lists worker, Buddy, and non-hub lead asks across streaming output chunks with thoughts", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const worker = makeAgent("rn-worker-1", "alpha", "feat", "worker", { title: "Worker One" });
  const buddy = makeAgent("rn-buddy-1", "alpha", "feat", "brainstorm", { title: "Buddy" });
  const lead = makeAgent("rn-lead-1", "beta", "ui", "lead", { title: "UI Lead" });

  // Split fence across two output chunks separated by a thought (must coalesce and keep first ts!).
  const workerFence = fence({ summary: "Worker ask?", action: "Apply patch" });
  const mid = Math.floor(workerFence.length / 2);
  writeAgentLog(home, worker.id, [
    { type: "output", text: workerFence.slice(0, mid), ts: t0, seq: 1 },
    { type: "thought", text: "double checking", ts: t0 + 100, seq: 2 },
    { type: "output", text: workerFence.slice(mid), ts: t0 + 200, seq: 3 },
    { type: "turn_done", ts: t0 + 300, seq: 4 },
  ]);
  writeAgentLog(home, buddy.id, [
    { type: "output", text: fence({ summary: "Buddy question?", kind: "answer" }), ts: t0 + 1000, seq: 1 },
    { type: "turn_done", ts: t0 + 1100, seq: 2 },
  ]);
  writeAgentLog(home, lead.id, [
    { type: "output", text: fence({ summary: "Lead choice?", action: "Merge now" }), ts: t0 + 2000, seq: 1 },
    { type: "turn_done", ts: t0 + 2100, seq: 2 },
  ]);

  const idx = createChatAskIndex();
  const { asks } = await idx.collect({ teams: TEAMS, agents: [worker, buddy, lead], homeDir: home, now: t0 + 5000 });
  assert.equal(asks.length, 3);
  const byAgent = new Map(asks.map((a) => [a.agentId, a]));
  assert.equal(byAgent.get(worker.id).projectId, "alpha");
  assert.equal(byAgent.get(worker.id).offer.summary, "Worker ask?");
  assert.equal(byAgent.get(worker.id).offer.sourceRef, `message:${worker.id}/${new Date(t0).toISOString()}`);
  assert.equal(byAgent.get(buddy.id).projectId, "alpha");
  assert.equal(byAgent.get(buddy.id).offer.kind, "answer");
  assert.equal(byAgent.get(lead.id).projectId, "beta");
  assert.equal(byAgent.get(lead.id).laneLabel, "ui");

  // Second poll with unchanged files reads 0 bytes and opens 0 files.
  const before = idx.stats();
  assert.ok(before.totalBytesRead > 0);
  const second = await idx.collect({ teams: TEAMS, agents: [worker, buddy, lead], homeDir: home, now: t0 + 6000 });
  const after = idx.stats();
  assert.equal(second.asks.length, 3);
  assert.equal(after.totalBytesRead, before.totalBytesRead, "unchanged poll reads 0 bytes");
  assert.equal(after.totalFileOpens, before.totalFileOpens, "unchanged poll opens 0 files");
});

test("answered, dismissed, withdrawn, and superseded asks disappear and stay gone after restart", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const w = makeAgent("rn-worker-life", "alpha", "feat", "worker");
  const askApproved = fence({ summary: "Approve me?", action: "Run step" });
  const askReply = fence({ summary: "Reply to me?", kind: "answer" });
  const askWithdraw = fence({ summary: "Withdraw me?", action: "Old plan" });
  const askSuperseded = fence({ summary: "Supersede me?", action: "First try" });
  const askOpen = fence({ summary: "Still open?", action: "Keep me" });
  const askRepeat = fence({ summary: "Repeat ask?", action: "Do X" });

  writeAgentLog(home, w.id, [
    { type: "output", text: askApproved, ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
    { type: "output", text: askReply, ts: t0 + 100, seq: 3 },
    { type: "turn_done", ts: t0 + 110, seq: 4 },
    { type: "output", text: askWithdraw, ts: t0 + 200, seq: 5 },
    { type: "turn_done", ts: t0 + 210, seq: 6 },
    { type: "output", text: askSuperseded, ts: t0 + 300, seq: 7 },
    { type: "turn_done", ts: t0 + 310, seq: 8 },
    { type: "output", text: askOpen, ts: t0 + 400, seq: 9 },
    { type: "turn_done", ts: t0 + 410, seq: 10 },
    { type: "output", text: askRepeat, ts: t0 + 500, seq: 11 },
    { type: "turn_done", ts: t0 + 510, seq: 12 },
  ]);

  const idx1 = createChatAskIndex();
  const initial = await idx1.collect({ teams: TEAMS, agents: [w], homeDir: home, now: t0 + 1000 });
  assert.equal(initial.asks.length, 6);

  const replyRef = `message:${w.id}/${new Date(t0 + 100).toISOString()}`;
  const repeatRef1 = `message:${w.id}/${new Date(t0 + 500).toISOString()}`;
  const openOffer = initial.asks.find((a) => a.offer.summary === "Still open?").offer;
  const openDismissKey = srvDismissKey(openOffer.id, openOffer.sourceRef);

  // Append answers, withdrawal, supersede, and a NEW repeat ask after answering the old repeat ask.
  appendAgentLog(home, w.id, [
    { type: "input", text: "Approved: Run step. Go ahead.", owner: true, ts: t0 + 600, seq: 13 },
    { type: "input", text: encodeChatTransfer("Go ahead with B", replyRef, "Worker"), owner: true, ts: t0 + 610, seq: 14 },
    { type: "output", text: fence({ status: "withdrawn", summary: "Withdraw me?" }), ts: t0 + 620, seq: 15 },
    { type: "turn_done", ts: t0 + 625, seq: 16 },
    { type: "output", text: fence({ summary: "Replacement ask?", action: "Second try", supersedes: "Supersede me?" }), ts: t0 + 630, seq: 17 },
    { type: "turn_done", ts: t0 + 635, seq: 18 },
    { type: "input", text: encodeChatTransfer("Answered old repeat", repeatRef1, "Worker"), owner: true, ts: t0 + 640, seq: 19 },
    { type: "output", text: askRepeat, ts: t0 + 650, seq: 20 },
    { type: "turn_done", ts: t0 + 655, seq: 21 },
  ]);

  const bytesBeforeDelta = idx1.stats().totalBytesRead;
  const after = await idx1.collect({ teams: TEAMS, agents: [w], homeDir: home, now: t0 + 2000, dismissedCards: [openDismissKey] });
  assert.ok(idx1.stats().totalBytesRead > bytesBeforeDelta, "incremental read picked up appended bytes");
  assert.deepEqual(
    after.asks.map((a) => a.offer.summary).sort(),
    ["Repeat ask?", "Replacement ask?"],
  );

  // Simulate server restart: fresh index instance reads from disk and agrees 100%.
  const idxAfterRestart = createChatAskIndex();
  const restarted = await idxAfterRestart.collect({ teams: TEAMS, agents: [w], homeDir: home, now: t0 + 3000, dismissedCards: [openDismissKey] });
  assert.deepEqual(
    restarted.asks.map((a) => a.offer.summary).sort(),
    ["Repeat ask?", "Replacement ask?"],
  );
});

test("archived, closed, retired, digest, replaced, orphan, and mock-seat chats are excluded and evicted", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const live = makeAgent("rn-live", "alpha", "feat", "worker");
  const archived = makeAgent("rn-arch", "alpha", "feat", "worker", { archivedAt: "2026-12-26T08:10:00.000Z" });
  const closedDead = makeAgent("rn-closed", "alpha", "feat", "worker", { status: "closed", resumable: false });
  const formerLead = makeAgent("rn-old-lead", "alpha", "feat", "former-lead");
  const digest = makeAgent("rn-digest", "alpha", "feat", "worker", { labels: { digestFor: "rn-live" } });
  const replaced = makeAgent("rn-replaced", "alpha", "feat", "brainstorm", { archivedAt: "2026-12-26T08:15:00.000Z" });
  const replacement = makeAgent("rn-replacement", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-replaced" } });
  const respawned = makeAgent("rn-respawned", "alpha", "feat", "worker", { labels: { respawnedAs: "rn-live" } });
  const orphan = { id: "rn-orphan", title: "Orphan", status: "idle", cwd: "/elsewhere", labels: { role: "worker", backend: "runner" } };
  const seat = makeAgent("rn-seat", "alpha", "feat", "worker", { labels: { mockSeat: "1" } });
  const textOnly = makeAgent("rn-textonly", "alpha", "feat", "worker", { labels: { "vs.tools": "none" } });
  const unknownLabels = { id: "rn-unknown", title: "Unknown", status: "idle", cwd: "/repo/alpha", labels: { backend: "runner" } };

  const all = [live, archived, closedDead, formerLead, digest, replaced, replacement, respawned, orphan, seat, textOnly, unknownLabels];
  for (const a of all) {
    writeAgentLog(home, a.id, [
      { type: "output", text: fence({ summary: `SECRET-${a.id}?`, action: "Proceed" }), ts: t0, seq: 1 },
      { type: "turn_done", ts: t0 + 10, seq: 2 },
    ]);
  }

  const idx = createChatAskIndex();
  const res = await idx.collect({ teams: TEAMS, agents: all, homeDir: home, now: t0 + 1000 });
  assert.deepEqual([...new Set(res.asks.map((a) => a.agentId))].sort(), ["rn-live", "rn-replacement"]);
  assert.deepEqual(
    res.asks.filter((a) => a.agentId === "rn-replacement").map((a) => a.offer.summary).sort(),
    ["SECRET-rn-replaced?", "SECRET-rn-replacement?"],
    "restarted successor carries predecessor's open ask under its own agentId",
  );

  // Now archive rn-live: it drops immediately and is evicted from the index cache.
  const archivedLive = { ...live, archivedAt: "2026-12-26T08:20:00.000Z" };
  const res2 = await idx.collect({ teams: TEAMS, agents: [archivedLive, replaced, replacement], homeDir: home, now: t0 + 2000 });
  assert.deepEqual([...new Set(res2.asks.map((a) => a.agentId))], ["rn-replacement"]);
  assert.equal(idx.stats().agents, 2, "archived agent evicted while referenced restart predecessor stays cached");
});

test("answered offer is returned only when matching an open logged decision (no old chat text leak)", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const w = makeAgent("rn-worker-mirror", "alpha", "feat", "worker");
  writeAgentLog(home, w.id, [
    { type: "output", text: fence({ summary: "Old private ask?", action: "Secret step" }), ts: t0, seq: 1 },
    { type: "input", text: "Approved: Secret step. Go ahead.", owner: true, ts: t0 + 10, seq: 2 },
    { type: "output", text: fence({ summary: "Logged mirror ask?", action: "Mirror step" }), ts: t0 + 100, seq: 3 },
    { type: "input", text: "Approved: Mirror step. Go ahead.", owner: true, ts: t0 + 110, seq: 4 },
  ]);

  const idx = createChatAskIndex();
  const openDecision = {
    id: "ny-00000000000000000001",
    squad: "alpha",
    ask: "Logged mirror ask?",
    sourceRef: `message:${w.id}/${new Date(t0 + 100).toISOString()}`,
  };
  const { asks } = await idx.collect({
    teams: TEAMS,
    agents: [w],
    homeDir: home,
    now: t0 + 2000,
    openDecisions: [openDecision],
  });
  assert.equal(asks.length, 1);
  assert.equal(asks[0].offer.summary, "Logged mirror ask?");
  assert.equal(asks[0].offer.answered, true);
});

test("file truncation/rotation resets incremental reader cleanly", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const w = makeAgent("rn-worker-rot", "alpha", "feat", "worker");
  writeAgentLog(home, w.id, [
    { type: "output", text: fence({ summary: "Before rotate?", action: "Old" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
  ]);
  const idx = createChatAskIndex();
  assert.equal((await idx.collect({ teams: TEAMS, agents: [w], homeDir: home, now: t0 + 1000 })).asks[0].offer.summary, "Before rotate?");

  writeAgentLog(home, w.id, [
    { type: "output", text: fence({ summary: "After rotate?", action: "New" }), ts: t0 + 2000, seq: 1 },
    { type: "turn_done", ts: t0 + 2010, seq: 2 },
  ]);
  const after = await idx.collect({ teams: TEAMS, agents: [w], homeDir: home, now: t0 + 3000 });
  assert.deepEqual(after.asks.map((a) => a.offer.summary), ["After rotate?"]);
});

test("GET /__vibesquad/decisions returns chatAsks for owner and returns 403 for non-owner/agent/read-only/tester", async (t) => {
  resetDecisionStateForTest();
  const home = makeHome(t);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  });

  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  writeFileSync(join(home, "teams.json"), JSON.stringify({ folders: [], teams: TEAMS }), "utf8");
  const w = makeAgent("rn-worker-api", "alpha", "feat", "worker");
  const seat = makeAgent("rn-seat-api", "alpha", "feat", "worker", { labels: { mockSeat: "1" } });
  writeAgentLog(home, w.id, [
    { type: "output", text: fence({ summary: "Owner-only ask?", action: "Proceed" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
  ]);
  writeAgentLog(home, seat.id, [
    { type: "output", text: fence({ summary: "MOCK_SEAT_PRIVATE_TEXT?", action: "Leak" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
  ]);

  // Direct handler check for owner vs non-owner.
  const callHandler = async (owner) => {
    let status = 200;
    let body = null;
    const res = {
      writeHead(code) { status = code; },
      end(raw) { body = JSON.parse(raw); },
      setHeader() {},
    };
    await handleDecisionsList({ method: "GET", url: "/__vibesquad/decisions" }, res, {
      owner,
      sendJson: (_res, code, data) => { status = code; body = data; },
      backend: { listAgents: async () => [w, seat] },
      rootDir: home,
      homeDir: home,
      now: () => t0 + 5000,
      chatAskIndex: createChatAskIndex(),
    });
    return { status, body };
  };

  assert.equal((await callHandler(false)).status, 403);
  const ownerRes = await callHandler(true);
  assert.equal(ownerRes.status, 200);
  assert.equal(ownerRes.body.chatAsksOk, true);
  assert.deepEqual(ownerRes.body.chatAsks.map((a) => a.offer.summary), ["Owner-only ask?"]);
  assert.ok(!JSON.stringify(ownerRes.body).includes("MOCK_SEAT_PRIVATE_TEXT"));

  // Middleware auth gate check: unauthenticated / agent / read-only / tester cannot read /__vibesquad/decisions.
  const mw = createVibesquadMiddleware(home, {
    homeDir: home,
    backend: {
      listAgents: async () => [w, seat],
      verifyAgent: async ({ id, token }) => (id === "rn-worker-api" && token === "valid-tok" ? { id, team: "alpha", lane: "feat", role: "worker" } : null),
    },
  });
  const srv = createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("nf"); }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const port = srv.address().port;
  const rUnauth = await fetch(`http://127.0.0.1:${port}/__vibesquad/decisions`);
  assert.equal(rUnauth.status, 403);
  const rAgentBad = await fetch(`http://127.0.0.1:${port}/__vibesquad/decisions`, {
    headers: { "x-vs-agent-id": "rn-worker-api", "x-vs-agent-token": "bogus" },
  });
  assert.equal(rAgentBad.status, 403);
  const rAgentValid = await fetch(`http://127.0.0.1:${port}/__vibesquad/decisions`, {
    headers: { "x-vs-agent-id": "rn-worker-api", "x-vs-agent-token": "valid-tok" },
  });
  assert.equal(rAgentValid.status, 403);
});

test("buildLocalChatOffersByProject dedupes server + remembered jump asks per project and keeps answered occurrence closed", async (t) => {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-chat-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { readFileSync } = await import("node:fs");
  const stub = (name, code) => writeFileSync(join(dir, name), code, "utf8");
  stub("react.mjs", "export const useSyncExternalStore = (_sub, snap) => snap();");
  stub("closedMirrors.mjs", "export const isClosedMirrorRef = () => false; export const offerSourceRefAmbiguity = () => ({ shared: new Set(), duplicateSummary: new Set() });");
  stub("pinActions.mjs", "export const isDecisionDismissed = (id) => Boolean(globalThis.__testDismissed?.has(id));");
  stub("decisionLogic.mjs", `export { ambiguousChatAskBases, parseScopedChatAskId, scopedChatAskId } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/decisionLogic.ts")).href)};`);
  const src = readFileSync(join(process.cwd(), "src/chatAskStore.ts"), "utf8")
    .replace('"react"', '"./react.mjs"')
    .replace("./closedMirrors", "./closedMirrors.mjs")
    .replace("./decisionLogic.ts", "./decisionLogic.mjs")
    .replace("./pinActions", "./pinActions.mjs");
  writeFileSync(join(dir, "chatAskStore.mjs"), transformSync("chatAskStore.ts", src).code, "utf8");
  const { buildLocalChatOffersByProject } = await import(pathToFileURL(join(dir, "chatAskStore.mjs")).href);

  const serverAsks = [
    {
      projectId: "alpha",
      projectName: "Alpha",
      agentId: "rn-w1",
      agentTitle: "Worker",
      offer: { id: "decision-p:alpha:*:feat:abc", summary: "Ask 1?", action: "Do 1", alternatives: [], riffLane: "feat", sourceRef: "message:rn-w1/2026-12-26T08:00:00.000Z", answered: false },
    },
    {
      projectId: "alpha",
      projectName: "Alpha",
      agentId: "rn-w1",
      agentTitle: "Worker",
      offer: { id: "decision-p:alpha:*:feat:ans", summary: "Answered?", action: "Done", alternatives: [], riffLane: "feat", sourceRef: "message:rn-w1/2026-12-26T07:00:00.000Z", answered: true },
    },
  ];
  const remembered = new Map([
    ["decision-p:alpha:*:feat:abc", {
      agentId: "rn-w1",
      agentTitle: "Worker",
      projectId: "alpha",
      projectName: "Alpha",
      offer: { id: "decision:*:feat:abc", summary: "Ask 1?", action: "Do 1", alternatives: [], riffLane: "feat", sourceRef: "message:rn-w1/2026-12-26T08:00:00.000Z" },
    }],
    ["decision-p:alpha:*:feat:ans", {
      agentId: "rn-w1",
      agentTitle: "Worker",
      projectId: "alpha",
      projectName: "Alpha",
      offer: { id: "decision:*:feat:ans", summary: "Answered?", action: "Done", alternatives: [], riffLane: "feat", sourceRef: "message:rn-w1/2026-12-26T07:00:00.000Z" },
    }],
    ["decision:*:-:jump2", {
      agentId: "rn-orphan",
      agentTitle: "Orphan",
      projectId: "",
      projectName: "Chat",
      offer: { id: "decision:*:-:jump2", summary: "Jumped?", action: "Do 2", alternatives: [], riffLane: null, sourceRef: "message:rn-orphan/2026-12-26T08:01:00.000Z" },
    }],
  ]);
  const map = buildLocalChatOffersByProject(serverAsks, remembered, []);
  const alphaOffers = map.get("alpha");
  assert.equal(alphaOffers.length, 2, "server ask and matching remembered ask dedupe");
  assert.equal(alphaOffers.find((o) => o.id === "decision-p:alpha:*:feat:abc").answered, false);
  assert.equal(alphaOffers.find((o) => o.id === "decision-p:alpha:*:feat:ans").answered, true, "remembered ask must not resurrect same answered occurrence");
  assert.equal(map.get("").length, 1, "unscoped jumped ask stays counted");
});

test("M2: open ask survives restart chain (vs.restarted-from), shows once under new agent, and closes on answer or withdrawal from any link", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");

  // 3-link restart chain: a -> b -> c (c is live; a & b archived/retired)
  const a = makeAgent("rn-chain-a", "alpha", "feat", "former-lead", { title: "Lead A", archivedAt: "2026-12-26T08:00:30.000Z" });
  const b = makeAgent("rn-chain-b", "alpha", "feat", "former-lead", { title: "Lead B", archivedAt: "2026-12-26T08:02:00.000Z", labels: { "vs.restarted-from": "rn-chain-a" } });
  const c = makeAgent("rn-chain-c", "alpha", "feat", "lead", { title: "Lead C", labels: { "vs.restarted-from": "rn-chain-b" } });

  // Also test a handed-over lead stays excluded (existing behavior)
  const handoffOld = makeAgent("rn-handoff-old", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:01:00.000Z" });
  const handoffNew = makeAgent("rn-handoff-new", "alpha", "feat", "brainstorm", { labels: { "vs.handoff-from": "rn-handoff-old" } });

  // Also test a cross-Squad or mock-seat predecessor is never read
  const seatPred = makeAgent("rn-seat-pred", "alpha", "feat", "brainstorm", { archivedAt: "2026-12-26T08:01:00.000Z", labels: { mockSeat: "1" } });
  const afterSeat = makeAgent("rn-after-seat", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-seat-pred" } });
  const otherSquadPred = makeAgent("rn-beta-pred", "beta", "ui", "brainstorm", { archivedAt: "2026-12-26T08:01:00.000Z" });
  const afterOtherSquad = makeAgent("rn-alpha-after-beta", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-beta-pred" } });

  // Loop guard: d restarted from e, e restarted from d (both archived), plus live f restarted from d
  const loopD = makeAgent("rn-loop-d", "alpha", "feat", "worker", { status: "closed", resumable: false, labels: { "vs.restarted-from": "rn-loop-e" } });
  const loopE = makeAgent("rn-loop-e", "alpha", "feat", "worker", { archivedAt: "2026-12-26T08:01:00.000Z", labels: { "vs.restarted-from": "rn-loop-d" } });
  const loopF = makeAgent("rn-loop-f", "alpha", "feat", "worker", { labels: { "vs.restarted-from": "rn-loop-d" } });

  const askA1 = fence({ summary: "Chain choice from A?", action: "Run A" });
  const askA2 = fence({ summary: "Chain answer from A?", kind: "answer" });
  const askA3 = fence({ summary: "Withdraw from C?", action: "Old A" });
  const askA4 = fence({ summary: "Answer from A?", action: "Old A2" });
  const askB1 = fence({ summary: "Ask from B?", action: "Do B" });
  const askC1 = fence({ summary: "Ask from C?", action: "Do C" });

  writeAgentLog(home, a.id, [
    { type: "output", text: askA1, ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
    { type: "output", text: askA2, ts: t0 + 20, seq: 3 },
    { type: "turn_done", ts: t0 + 30, seq: 4 },
    { type: "output", text: askA3, ts: t0 + 40, seq: 5 },
    { type: "turn_done", ts: t0 + 50, seq: 6 },
    { type: "output", text: askA4, ts: t0 + 60, seq: 7 },
    { type: "turn_done", ts: t0 + 70, seq: 8 },
  ]);
  writeAgentLog(home, b.id, [
    { type: "output", text: askB1, ts: t0 + 100, seq: 1 },
    { type: "turn_done", ts: t0 + 110, seq: 2 },
  ]);
  writeAgentLog(home, c.id, [
    { type: "output", text: askC1, ts: t0 + 200, seq: 1 },
    { type: "turn_done", ts: t0 + 210, seq: 2 },
  ]);
  writeAgentLog(home, handoffOld.id, [
    { type: "output", text: fence({ summary: "Handoff old ask?", action: "No" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
  ]);
  writeAgentLog(home, handoffNew.id, []);
  writeAgentLog(home, seatPred.id, [
    { type: "output", text: fence({ summary: "SEAT_PRED_SECRET?", action: "No" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
  ]);
  writeAgentLog(home, afterSeat.id, []);
  writeAgentLog(home, otherSquadPred.id, [
    { type: "output", text: fence({ summary: "BETA_PRED_SECRET?", action: "No" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
  ]);
  writeAgentLog(home, afterOtherSquad.id, []);
  writeAgentLog(home, loopD.id, [
    { type: "output", text: fence({ summary: "Loop D ask?", action: "Do D" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
  ]);
  writeAgentLog(home, loopE.id, [
    { type: "output", text: fence({ summary: "Loop E ask?", action: "Do E" }), ts: t0 + 15, seq: 1 },
    { type: "turn_done", ts: t0 + 25, seq: 2 },
  ]);
  writeAgentLog(home, loopF.id, []);

  const allAgents = [a, b, c, handoffOld, handoffNew, seatPred, afterSeat, otherSquadPred, afterOtherSquad, loopD, loopE, loopF];
  const idx = createChatAskIndex();
  const initial = await idx.collect({ teams: TEAMS, agents: allAgents, homeDir: home, now: t0 + 5000 });

  const chainAsks = initial.asks.filter((x) => x.agentId === c.id);
  assert.deepEqual(
    chainAsks.map((x) => x.offer.summary).sort(),
    ["Answer from A?", "Ask from B?", "Ask from C?", "Chain answer from A?", "Chain choice from A?", "Withdraw from C?"],
    "all open asks from restart chain show once under newest live agent",
  );
  assert.ok(initial.asks.every((x) => x.agentId !== a.id && x.agentId !== b.id), "replaced agents never emit standalone asks");
  assert.equal(chainAsks.find((x) => x.offer.summary === "Chain choice from A?").offer.sourceRef, `message:${a.id}/${new Date(t0).toISOString()}`);
  assert.ok(!initial.asks.some((x) => x.offer.summary === "Handoff old ask?"), "vs.handoff-from predecessor remains excluded");
  assert.ok(!initial.asks.some((x) => x.offer.summary.includes("SEAT_PRED_SECRET")), "mock-seat predecessor never read");
  assert.ok(!initial.asks.some((x) => x.offer.summary.includes("BETA_PRED_SECRET")), "cross-Squad predecessor never read");

  const loopAsks = initial.asks.filter((x) => x.agentId === loopF.id);
  assert.deepEqual(loopAsks.map((x) => x.offer.summary).sort(), ["Loop D ask?", "Loop E ask?"], "restart cycle terminates safely");

  // Answer A1 via choice text under B, answer A2 via transferRef under C, withdraw A3 under C, answer A4 under A
  const refA2 = `message:${a.id}/${new Date(t0 + 20).toISOString()}`;
  appendAgentLog(home, b.id, [
    { type: "input", text: "Approved: Run A. Go ahead.", owner: true, ts: t0 + 300, seq: 3 },
  ]);
  appendAgentLog(home, c.id, [
    { type: "input", text: encodeChatTransfer("Go ahead with answer", refA2, "Lead C"), owner: true, ts: t0 + 310, seq: 3 },
    { type: "output", text: fence({ status: "withdrawn", summary: "Withdraw from C?" }), ts: t0 + 320, seq: 4 },
    { type: "turn_done", ts: t0 + 325, seq: 5 },
  ]);
  appendAgentLog(home, a.id, [
    { type: "input", text: "Approved: Old A2. Go ahead.", owner: true, ts: t0 + 330, seq: 9 },
  ]);

  const after = await idx.collect({ teams: TEAMS, agents: allAgents, homeDir: home, now: t0 + 6000 });
  const remaining = after.asks.filter((x) => x.agentId === c.id).map((x) => x.offer.summary).sort();
  assert.deepEqual(remaining, ["Ask from B?", "Ask from C?"], "answers and withdrawals under any link close the ask");

  // Archiving the live head evicts its archived/closed predecessors from cache too
  const archivedA = { ...a, archivedAt: new Date(t0 + 7000).toISOString() };
  const archivedB = { ...b, status: "closed", resumable: false };
  const archivedC = { ...c, archivedAt: new Date(t0 + 7000).toISOString() };
  // First confirm archived/closed predecessors STILL contribute while c is live
  const withClosedPreds = await idx.collect({ teams: TEAMS, agents: [archivedA, archivedB, c], homeDir: home, now: t0 + 7000 });
  assert.deepEqual(
    withClosedPreds.asks.filter((x) => x.agentId === c.id).map((x) => x.offer.summary).sort(),
    ["Ask from B?", "Ask from C?"],
    "archived/closed predecessors still contribute while successor is live",
  );
  await idx.collect({ teams: TEAMS, agents: [archivedA, archivedB, archivedC], homeDir: home, now: t0 + 7000 });
  assert.equal(idx.stats().agents, 0, "unreferenced chain predecessors evicted when successor archives");
});

test("M3: open asks older than 14 days are excluded from Decide while fresh and undated asks stay visible", async (t) => {
  const home = makeHome(t);
  const now = Date.parse("2026-12-26T10:00:00.000Z");
  const dayMs = 24 * 3600 * 1000;
  const w = makeAgent("rn-worker-age", "alpha", "feat", "worker");
  const logFile = writeAgentLog(home, w.id, [
    { type: "output", text: fence({ summary: "Too old open ask?", action: "Drop from index" }), ts: now - 14 * dayMs - 1000, seq: 1 },
    { type: "turn_done", ts: now - 14 * dayMs, seq: 2 },
    { type: "output", text: fence({ summary: "Recent open ask?", action: "Keep me" }), ts: now - 13 * dayMs, seq: 3 },
    { type: "turn_done", ts: now - 13 * dayMs + 10, seq: 4 },
    { type: "output", text: fence({ summary: "Undated open ask?", action: "Keep undated" }), seq: 5 },
    { type: "turn_done", seq: 6 },
  ]);

  const idx = createChatAskIndex();
  const { asks } = await idx.collect({ teams: TEAMS, agents: [w], homeDir: home, now });
  assert.deepEqual(
    asks.map((a) => a.offer.summary).sort(),
    ["Recent open ask?", "Undated open ask?"],
    "asks older than 14 days are filtered out; recent and undated asks stay",
  );
  // The old question stays untouched in its chat transcript.
  const { readFileSync } = await import("node:fs");
  assert.ok(readFileSync(logFile, "utf8").includes("Too old open ask?"));
});

test("M4: QuickWinsUi tab title and BoringHome fallback suppress closed logged mirrors and honor chatAsksOk", async (t) => {
  const { readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-m4-counts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const closedRef = "message:rn-w1/2026-12-26T08:00:00.000Z";
  const serverAsks = [{
    projectId: "alpha",
    projectName: "Alpha",
    agentId: "rn-w1",
    agentTitle: "Worker",
    offer: { id: "decision-p:alpha:*:feat:mirror1", summary: "Closed mirror ask?", action: "Done", alternatives: [], riffLane: "feat", sourceRef: closedRef, answered: false },
  }];
  const closedMirrors = new Map([["alpha", new Set([closedRef])]]);

  const stub = (name, code) => writeFileSync(join(dir, name), code, "utf8");
  stub("react.mjs", `
    export const useEffect = (fn) => { fn(); };
    export const useMemo = (fn) => fn();
    export const useRef = (v) => ({ current: v });
    export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];
    export const useSyncExternalStore = (_s, snap) => snap();
    export default { createElement: () => null };
  `);
  stub("agentTypes.mjs", "");
  stub("paseo.mjs", "export const updateAgent = async () => {};");
  stub("panes.mjs", "export const getPanes = () => ({}); export const pruneRestoredTabs = () => {};");
  stub("pinFocus.mjs", "export const exitSquadsHome = () => {}; export const getPinFocus = () => null;");
  stub("renameAgent.mjs", "export const planAgentRename = () => null; export const renameDraftFor = () => '';");
  stub("teams.mjs", "export const UNASSIGNED = { id: '_unassigned' }; export const getFolders = () => []; export const saveTeams = async () => {};");
  stub("decideCounts.mjs", `
    export const isDecideCountDash = (count, unreadable = 0, incomplete = false) => count === null || ((unreadable > 0 || incomplete) && count === 0);
    export const computeDecideCounts = (input) => {
      const unreadableCount = input.unreadableCount ?? 0;
      if (!input.decisionsKnown) return { total: null, unreadableCount, byProject: new Map() };
      let n = input.decisions.length;
      for (const list of input.chatOffersByProject.values()) {
        for (const o of list) if (!o.answered) n++;
      }
      return { total: n, unreadableCount, byProject: new Map() };
    };
  `);
  stub("BoringDecisionDesk.mjs", "export const useDecisionKnown = () => globalThis.__m4Known ?? true; export const useOpenDecisions = () => [];");
  stub("decideLink.mjs", "export const useRememberedChatAsks = () => new Map();");
  stub("pinActions.mjs", "export const dismissedVersion = () => 0; export const subscribeDismissed = () => () => {}; export const isDecisionDismissed = () => false;");
  stub("proposalCounts.mjs", "export const useProposalCounts = () => ({}); export const useProposalStatus = () => globalThis.__m4ProposalStatus ?? 'ready'; export const useProposalLoadingActive = () => Boolean(globalThis.__m4LoadingActive);");
  stub("shellV2AttentionCounts.mjs", "export const usePublishedAttention = () => globalThis.__m4Published ?? null;");
  stub("quickwins.mjs", `
    export const BASE_TITLE = 'VibeSquad';
    export const BUSY_DELAY_MS = 200;
    export const fullTime = () => '';
    export const renameKeyAction = () => null;
    export const renameOutcome = () => null;
    export const tabTitle = (c, b = BASE_TITLE, u = 0, inc = false) => {
      if (c === null || ((u > 0 || inc) && c === 0)) return '(—) ' + b;
      if (u > 0 || inc) return '(' + (c > 99 ? '99+' : c + '+') + ') ' + b;
      return c > 0 ? '(' + (c > 99 ? '99+' : c) + ') ' + b : b;
    };
  `);
  stub("prefs.mjs", "export const formatTimestamp = () => ''; export const usePref = () => ['rel'];");
  stub("ui.mjs", "export const useClock = (f) => f(0);");
  stub("chromeFont.mjs", "export const chromeGlyphStyle = () => ({});");
  stub("closedMirrors.mjs", `
    export const useTeamLogs = () => globalThis.__m4Logs ?? {};
    export const useClosedMirrorRefs = () => globalThis.__m4Closed ?? new Map();
    export const isClosedMirrorRef = (m, p, r) => Boolean(m?.get(p)?.has(r));
    export const offerSourceRefAmbiguity = () => ({ shared: new Set(), duplicateSummary: new Set() });
  `);
  stub("demoFlag.mjs", "export const DEMO = false;");
  stub("demo.mjs", "export const demoLog = () => [];");
  stub("decisionLogic.mjs", `export { ambiguousChatAskBases, parseScopedChatAskId, scopedChatAskId } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/decisionLogic.ts")).href)};`);
  const storeSrc = readFileSync(join(process.cwd(), "src/chatAskStore.ts"), "utf8")
    .replace('"react"', '"./react.mjs"')
    .replace("./closedMirrors", "./closedMirrors.mjs")
    .replace("./decisionLogic.ts", "./decisionLogic.mjs")
    .replace("./pinActions", "./pinActions.mjs");
  writeFileSync(join(dir, "chatAskStore.mjs"), transformSync("chatAskStore.ts", storeSrc).code, "utf8");

  const qwSrc = readFileSync(join(process.cwd(), "src/QuickWinsUi.tsx"), "utf8")
    .replace(/from "react"/g, 'from "./react.mjs"')
    .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`);
  writeFileSync(join(dir, "QuickWinsUi.mjs"), transformSync("QuickWinsUi.tsx", qwSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code, "utf8");

  const { setServerChatAsks } = await import(pathToFileURL(join(dir, "chatAskStore.mjs")).href);
  const { useAttentionTitle } = await import(pathToFileURL(join(dir, "QuickWinsUi.mjs")).href);

  const prevDoc = globalThis.document;
  globalThis.document = { title: "", querySelector: () => null };
  globalThis.__m4Closed = closedMirrors;
  globalThis.__m4Known = true;
  t.after(() => { globalThis.document = prevDoc; delete globalThis.__m4Closed; delete globalThis.__m4Known; });

  setServerChatAsks(serverAsks, true, true);
  useAttentionTitle([{ team: { id: "alpha", name: "Alpha", lanes: [] } }]);
  assert.equal(globalThis.document.title, "VibeSquad", "QuickWinsUi tab title must suppress closed logged mirror ask");

  // bug-4792 H1: published incomplete (error/partial) never clears tab title; confirmed zero still clears it.
  globalThis.__m4Published = { total: 0, counts: new Map(), unreadable: 0, incomplete: true };
  useAttentionTitle([{ team: { id: "alpha", name: "Alpha", lanes: [] } }]);
  assert.equal(globalThis.document.title, "(—) VibeSquad", "incomplete zero shows unknown dash in tab title");

  globalThis.__m4Published = { total: 3, counts: new Map([["alpha", 3]]), unreadable: 0, incomplete: true };
  useAttentionTitle([{ team: { id: "alpha", name: "Alpha", lanes: [] } }]);
  assert.equal(globalThis.document.title, "(3+) VibeSquad", "incomplete non-zero shows N+ in tab title");

  globalThis.__m4Published = { total: 0, counts: new Map(), unreadable: 0, incomplete: false };
  useAttentionTitle([{ team: { id: "alpha", name: "Alpha", lanes: [] } }]);
  assert.equal(globalThis.document.title, "VibeSquad", "confirmed zero clears tab title");

  // bug-4783 M1: with no published snapshot and no live proposal fetcher, loading settles to unknown (never false 0).
  globalThis.__m4Published = null;
  globalThis.__m4ProposalStatus = "loading";
  globalThis.__m4LoadingActive = false;
  useAttentionTitle([{ team: { id: "alpha", name: "Alpha", lanes: [] } }]);
  assert.equal(globalThis.document.title, "(—) VibeSquad", "no-fetcher loading settles to unknown dash, never false 0");
  delete globalThis.__m4ProposalStatus;
  delete globalThis.__m4LoadingActive;
  delete globalThis.__m4Published;

  // Also check BoringHome source wires closedMirrorRefsByProject + chatAsksOk into its fallback count.
  const homeSrc = readFileSync(join(process.cwd(), "src/BoringHome.tsx"), "utf8");
  assert.match(homeSrc, /buildLocalChatOffersByProject\([^)]*closedMirror|fallbackClosedMirrors/, "BoringHome fallback must pass closedMirrorRefsByProject");
  assert.match(homeSrc, /!chatAsksAuthoritative \|\| chatAsksOk/, "BoringHome fallback must honor chatAsksOk");
});

test("L2: status: closed/resolved never turns a real question into a withdrawal, and explicit withdraw markers also hide chat cards", () => {
  // 1. A real question containing `status: closed` or `status: resolved` stays a real question.
  const realWithClosed = parseChatDecisionFence("summary: Reopen closed ticket?\nstatus: closed\ndo: Reopen it\nalt: Leave closed");
  assert.ok(realWithClosed && !realWithClosed.__withdraw, "real question with status: closed must not become a withdrawal");
  assert.equal(realWithClosed.summary, "Reopen closed ticket?");
  assert.equal(realWithClosed.action, "Reopen it");

  const realWithResolved = parseChatDecisionFence("summary: Follow up on resolved item?\nstatus: resolved\nkind: answer");
  assert.ok(realWithResolved && !realWithResolved.__withdraw, "real question with status: resolved must not become a withdrawal");
  assert.equal(realWithResolved.kind, "answer");

  // 2. Standalone status: closed / status: resolved must NOT withdraw an existing ask.
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const serverAfterClosed = chatAsksFromEvents("rn-l2", [
    { type: "output", text: fence({ summary: "Keep open?", action: "Proceed" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
    { type: "output", text: fence({ status: "closed", summary: "Keep open?" }), ts: t0 + 20, seq: 3 },
    { type: "turn_done", ts: t0 + 30, seq: 4 },
  ]);
  assert.equal(serverAfterClosed[0].withdrawn, false, "status: closed must not withdraw an open ask");

  // 3. Explicit withdraw marker withdraws on BOTH server and browser chat cards.
  const serverWithdrawn = chatAsksFromEvents("rn-l2", [
    { type: "output", text: fence({ summary: "Old question?", action: "Proceed" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 10, seq: 2 },
    { type: "output", text: fence({ status: "withdrawn", summary: "Old question?" }), ts: t0 + 20, seq: 3 },
    { type: "turn_done", ts: t0 + 30, seq: 4 },
  ]);
  assert.equal(serverWithdrawn[0].withdrawn, true, "explicit status: withdrawn closes server ask");

  const entries = [
    { item: { type: "assistant_message", text: fence({ summary: "Old question?", action: "Proceed" }) }, timestamp: new Date(t0).toISOString(), seqStart: 1 },
    { item: { type: "assistant_message", text: fence({ status: "withdrawn", summary: "Old question?" }) }, timestamp: new Date(t0 + 20).toISOString(), seqStart: 2 },
  ];
  assert.deepEqual(uiChatDecisionStates("rn-l2", entries), [], "explicit withdraw removes offer from chatDecisionStates");
  assert.equal(uiDecisionFromEntries("rn-l2", entries), null, "explicit withdraw hides pinned chat card");

  const closedOnlyEntries = [
    { item: { type: "assistant_message", text: fence({ summary: "Keep open?", kind: "answer" }) }, timestamp: new Date(t0).toISOString(), seqStart: 1 },
    { item: { type: "assistant_message", text: fence({ status: "closed", summary: "Keep open?" }) }, timestamp: new Date(t0 + 20).toISOString(), seqStart: 2 },
  ];
  assert.equal(uiChatDecisionStates("rn-l2", closedOnlyEntries).length, 1, "status: closed does not withdraw chat card");
  assert.equal(uiDecisionFromEntries("rn-l2", closedOnlyEntries)?.summary, "Keep open?");
});

test("Solid249 P1 (M1): forged cross-Squad vs.restarted-from or vs.handoff-from on a live victim does not hide its ask", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const victim = makeAgent("rn-victim-b", "beta", "ui", "lead");
  const fakerRestart = makeAgent("rn-faker-a", "alpha", "feat", "worker", { labels: { "vs.restarted-from": "rn-victim-b" } });
  const fakerHandoff = makeAgent("rn-faker-h", "alpha", "feat", "worker", { labels: { "vs.handoff-from": "rn-victim-b" } });

  writeAgentLog(home, victim.id, [
    { type: "output", text: fence({ summary: "Beta owner question?", action: "Ship it" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, fakerRestart.id, []);
  writeAgentLog(home, fakerHandoff.id, []);

  assert.equal(replacedChatAgentIds([victim, fakerRestart, fakerHandoff], TEAMS).has(victim.id), false);

  const idx = createChatAskIndex();
  const res = await idx.collect({ teams: TEAMS, agents: [victim, fakerRestart, fakerHandoff], homeDir: home, now: t0 + 1000 });
  assert.equal(res.asks.length, 1);
  assert.equal(res.asks[0].projectId, "beta");
  assert.equal(res.asks[0].agentId, victim.id);
  assert.equal(res.asks[0].offer.summary, "Beta owner question?");
});

test("Solid249 P2 (M2): forged same-Squad vs.restarted-from on a live victim does not move or close its ask; unknown Squad fails closed", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const victim = makeAgent("rn-victim-a", "alpha", "feat", "lead");
  const faker = makeAgent("rn-faker2-a", "alpha", "feat", "worker", { labels: { "vs.restarted-from": "rn-victim-a" } });

  writeAgentLog(home, victim.id, [
    { type: "output", text: fence({ summary: "Alpha lead question?", action: "Ship it" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, faker.id, []);

  const idx = createChatAskIndex();
  const before = await idx.collect({ teams: TEAMS, agents: [victim, faker], homeDir: home, now: t0 + 1000 });
  assert.equal(before.asks.length, 1);
  assert.equal(before.asks[0].agentId, victim.id);

  // Sending a Decide answer carrying the victim's sourceRef to the faker must NOT close the victim's ask.
  appendAgentLog(home, faker.id, [
    { type: "input", text: encodeChatTransfer("Yes go", before.asks[0].offer.sourceRef, "x"), ts: t0 + 500, seq: 1 },
  ]);
  const after = await idx.collect({ teams: TEAMS, agents: [victim, faker], homeDir: home, now: t0 + 1000 });
  assert.equal(after.asks.length, 1);
  assert.equal(after.asks[0].agentId, victim.id);
  assert.equal(after.asks[0].offer.answered, false);

  // Also check unknown Squad on either side fails closed in replacedChatAgentIds (even when predecessor is archived).
  const archAlpha = makeAgent("rn-arch-a", "alpha", "feat", "brainstorm", { archivedAt: "2026-12-26T08:00:05.000Z" });
  const unknownSucc = { id: "rn-unk-succ", title: "Unknown", status: "idle", cwd: "/elsewhere", labels: { role: "brainstorm", backend: "runner", "vs.restarted-from": "rn-arch-a" } };
  const unknownPred = { id: "rn-unk-pred", title: "Unknown", status: "idle", archivedAt: "2026-12-26T08:00:05.000Z", cwd: "/elsewhere", labels: { role: "brainstorm", backend: "runner" } };
  const alphaSucc = makeAgent("rn-alpha-succ", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-unk-pred" } });
  const replaced = replacedChatAgentIds([archAlpha, unknownSucc, unknownPred, alphaSucc], TEAMS);
  assert.equal(replaced.has(archAlpha.id), false, "unknown successor Squad must not replace predecessor");
  assert.equal(replaced.has(unknownPred.id), false, "unknown predecessor Squad must not be replaced");
});

test("Solid249 P3 (M3): two live successors claiming one archived predecessor pick newest createdAt (stable id tie-break), and answering closes it for good", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const pred = makeAgent("rn-pred3", "alpha", "feat", "brainstorm", { archivedAt: "2026-12-26T08:00:05.000Z" });
  const s1 = { ...makeAgent("rn-succ3-1", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-pred3" } }), createdAt: "2026-12-26T08:00:10.000Z" };
  const s2 = { ...makeAgent("rn-succ3-2", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-pred3" } }), createdAt: "2026-12-26T08:00:20.000Z" };

  writeAgentLog(home, pred.id, [
    { type: "output", text: fence({ summary: "Shared pred question?", action: "Ship it" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, s1.id, []);
  writeAgentLog(home, s2.id, []);

  // Regardless of roster ordering, newer createdAt (s2) owns the ask.
  const idx = createChatAskIndex();
  const r1 = await idx.collect({ teams: TEAMS, agents: [pred, s1, s2], homeDir: home, now: t0 + 1000 });
  const r2 = await idx.collect({ teams: TEAMS, agents: [pred, s2, s1], homeDir: home, now: t0 + 1000 });
  assert.equal(r1.asks.length, 1);
  assert.equal(r1.asks[0].agentId, s2.id);
  assert.equal(r2.asks.length, 1);
  assert.equal(r2.asks[0].agentId, s2.id);

  // Answer through owner (s2): must stay closed and NOT reappear under s1.
  appendAgentLog(home, s2.id, [
    { type: "input", text: encodeChatTransfer("Yes go", r1.asks[0].offer.sourceRef, "x"), ts: t0 + 500, seq: 1 },
  ]);
  const after = await idx.collect({ teams: TEAMS, agents: [pred, s1, s2], homeDir: home, now: t0 + 1000 });
  assert.deepEqual(after.asks, [], "answered question must not resurrect under the other successor");

  // Same createdAt (or undated): tie-break on id is stable regardless of array order.
  const t1 = { ...makeAgent("rn-tie-a", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-pred-tie" } }) };
  const t2 = { ...makeAgent("rn-tie-b", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-pred-tie" } }) };
  const predTie = makeAgent("rn-pred-tie", "alpha", "feat", "brainstorm", { archivedAt: "2026-12-26T08:00:05.000Z" });
  writeAgentLog(home, predTie.id, [
    { type: "output", text: fence({ summary: "Tie question?", action: "Ship it" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, t1.id, []);
  writeAgentLog(home, t2.id, []);
  const idxTie = createChatAskIndex();
  const rt1 = await idxTie.collect({ teams: TEAMS, agents: [predTie, t1, t2], homeDir: home, now: t0 + 1000 });
  const rt2 = await idxTie.collect({ teams: TEAMS, agents: [predTie, t2, t1], homeDir: home, now: t0 + 1000 });
  assert.equal(rt1.asks[0].agentId, rt2.asks[0].agentId, "tie-break must not depend on array order");
  assert.equal(rt1.asks[0].agentId, t2.id);
});

test("Solid249 P6 (L1): predecessor missing from the agent list fails closed", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const s = makeAgent("rn-succ6", "alpha", "feat", "lead", { labels: { "vs.restarted-from": "rn-pred6" } });
  writeAgentLog(home, "rn-pred6", [
    { type: "output", text: fence({ summary: "Evicted pred question?", action: "Ship it" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, s.id, []);
  const idx = createChatAskIndex();
  const res = await idx.collect({ teams: TEAMS, agents: [s], homeDir: home, now: t0 + 1000 });
  assert.deepEqual(res.asks, []);
});

test("Solid249 real restart: archived same-Squad predecessor carries open ask over to live successor", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const pred = makeAgent("rn-real-old", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:05.000Z" });
  const succ = makeAgent("rn-real-new", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-real-old" } });
  writeAgentLog(home, pred.id, [
    { type: "output", text: fence({ summary: "Carried question?", action: "Ship it" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, succ.id, []);
  assert.equal(replacedChatAgentIds([pred, succ], TEAMS).has(pred.id), true);
  const idx = createChatAskIndex();
  const res = await idx.collect({ teams: TEAMS, agents: [pred, succ], homeDir: home, now: t0 + 1000 });
  assert.equal(res.asks.length, 1);
  assert.equal(res.asks[0].agentId, succ.id);
  assert.equal(res.asks[0].offer.summary, "Carried question?");
});

test("Solid249 L2: undated asks persist and the 500-per-agent cap evicts oldest offers", async (t) => {
  const home = makeHome(t);
  const w = makeAgent("rn-cap-500", "alpha", "feat", "worker");
  const events = [];
  for (let i = 1; i <= 550; i++) {
    events.push({ type: "output", text: fence({ summary: `Undated ask #${i}?`, action: `Action ${i}` }), seq: i * 2 - 1 });
    events.push({ type: "turn_done", seq: i * 2 });
  }
  writeAgentLog(home, w.id, events);
  const idx = createChatAskIndex();
  const res = await idx.collect({ teams: TEAMS, agents: [w], homeDir: home, now: Date.parse("2027-12-26T08:00:00.000Z") });
  assert.equal(res.asks.length, 500, "at most 500 offers retained per agent");
  assert.ok(!res.asks.some((a) => a.offer.summary === "Undated ask #1?"), "oldest ask evicted");
  assert.ok(!res.asks.some((a) => a.offer.summary === "Undated ask #50?"), "50th ask evicted");
  assert.ok(res.asks.some((a) => a.offer.summary === "Undated ask #51?"), "51st ask retained");
  assert.ok(res.asks.some((a) => a.offer.summary === "Undated ask #550?"), "newest ask retained");
});

test("real RunnerBackend + handleDecisionsList carries open ask across archived Buddy restart without full archived scan", async (t) => {
  const home = makeHome(t);
  const workDir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-chat-asks-cwd-"));
  const prevHome = process.env.VIBESQUAD_HOME;
  const savedEnv = {};
  for (const k of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "VS_PORT", "VS_SERVER_URL", "VS_API_URL"]) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.VIBESQUAD_HOME = home;
  writeFileSync(join(home, "teams.json"), JSON.stringify({ folders: [], teams: TEAMS }), "utf8");

  const parkableAdapter = {
    canPark: true,
    start({ emit, resume }) {
      setImmediate(() => emit("session", { sessionId: resume ?? "sess-1" }));
      return {
        send(text) {
          emit("status", { status: "running" });
          if (text.includes("ASK_OLD")) {
            emit("output", { text: fence({ summary: "Carried across real archive?", action: "Ship it" }) });
          } else if (text.includes("ASK_UNREF")) {
            emit("output", { text: fence({ summary: "Unreferenced archived ask?", action: "Never show" }) });
          } else {
            emit("output", { text: "ready" });
          }
          emit("turn_done", {});
          emit("status", { status: "idle" });
        },
        cancel() {},
        kill() {},
      };
    },
  };

  const runner = new Runner({ dir: join(home, "runner", "agents"), adapters: { claude: parkableAdapter } });
  const srv = createRunnerServer(runner, { token: "tok-real-restart" });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  writeDiscovery(join(home, "runner"), { port: srv.address().port, token: "tok-real-restart" });
  const rc = new RunnerClient({ home: join(home, "runner"), env: {} });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", hooks: false });

  t.after(async () => {
    backend.dispose?.();
    await new Promise((r) => srv.close(r));
    runner.shutdown?.();
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  // Create old Buddy with open ask + unreferenced archived Buddy with open ask.
  const oldBuddy = await backend.createAgent({
    config: { provider: "claude", model: "m", cwd: workDir, title: "Buddy Old" },
    initialPrompt: "ASK_OLD",
    labels: { team: "alpha", lane: "feat", role: "brainstorm" },
    env: {},
  });
  const unrefOld = await backend.createAgent({
    config: { provider: "claude", model: "m", cwd: workDir, title: "Buddy Unref" },
    initialPrompt: "ASK_UNREF",
    labels: { team: "alpha", lane: "feat", role: "brainstorm" },
    env: {},
  });
  await backend.waitForFinish(oldBuddy.id, 3000);
  await backend.waitForFinish(unrefOld.id, 3000);
  runner.park(oldBuddy.id);
  runner.park(unrefOld.id);
  await backend.updateAgent(oldBuddy.id, { name: "(old) Buddy Old", labels: { team: "alpha", lane: "feat", role: "former-brainstorm" } });
  await backend.updateAgent(unrefOld.id, { name: "(old) Buddy Unref", labels: { team: "alpha", lane: "feat", role: "former-brainstorm" } });
  await backend.archiveAgent(oldBuddy.id);
  await backend.archiveAgent(unrefOld.id);

  // Create live successor pointing to oldBuddy via vs.restarted-from.
  const newBuddy = await backend.createAgent({
    config: { provider: "claude", model: "m", cwd: workDir, title: "Buddy New" },
    initialPrompt: "hello",
    labels: { team: "alpha", lane: "feat", role: "brainstorm", "vs.restarted-from": oldBuddy.id },
    env: {},
  });
  await backend.waitForFinish(newBuddy.id, 3000);

  const reqs = [];
  const origRequest = rc.request.bind(rc);
  rc.request = async (method, urlPath, ...rest) => {
    reqs.push(`${method} ${urlPath}`);
    return origRequest(method, urlPath, ...rest);
  };

  const callDecisions = async (idx) => {
    let status = 0;
    let body = null;
    await handleDecisionsList(
      { method: "GET", url: "/__vibesquad/decisions" },
      { writeHead(c) { status = c; }, end(raw) { body = JSON.parse(raw); }, setHeader() {} },
      {
        owner: true,
        sendJson: (_r, c, d) => { status = c; body = d; },
        backend,
        rootDir: home,
        homeDir: home,
        now: () => Date.now(),
        chatAskIndex: idx,
      },
    );
    return { status, body };
  };

  const idx = createChatAskIndex();
  const first = await callDecisions(idx);
  assert.equal(first.status, 200);
  assert.equal(first.body.chatAsksOk, true);
  assert.equal(first.body.chatAsks.length, 1);
  assert.equal(first.body.chatAsks[0].agentId, newBuddy.id);
  assert.equal(first.body.chatAsks[0].offer.summary, "Carried across real archive?");
  assert.ok(reqs.includes("GET /agents?full=1&archived=0"), "must list live agents only");
  assert.ok(reqs.includes(`GET /agents/${oldBuddy.id}`), "must look up referenced archived predecessor by id");
  assert.ok(!reqs.includes(`GET /agents/${unrefOld.id}`), "must never look up unreferenced archived agents");

  // Second poll hits predecessor cache (0 per-agent HTTP requests).
  reqs.length = 0;
  const second = await callDecisions(idx);
  assert.equal(second.status, 200);
  assert.equal(second.body.chatAsks.length, 1);
  assert.equal(second.body.chatAsks[0].agentId, newBuddy.id);
  assert.deepEqual(reqs, ["GET /agents?full=1&archived=0"]);
});

test("resolvePredecessor: multi-hop chain, hop limit, loop protection, caching, safety guards, and error resilience", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");

  // 1) Multi-hop archived chain: live -> arch2 -> arch1
  const arch1 = makeAgent("rn-mp-1", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z" });
  const arch2 = makeAgent("rn-mp-2", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:02.000Z", labels: { "vs.restarted-from": "rn-mp-1" } });
  const live = makeAgent("rn-mp-3", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-mp-2" } });
  const archUnref = makeAgent("rn-mp-unref", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z" });
  writeAgentLog(home, arch1.id, [{ type: "output", text: fence({ summary: "Two hops back?", action: "Keep" }), ts: t0, seq: 1 }, { type: "turn_done", ts: t0 + 1, seq: 2 }]);
  writeAgentLog(home, arch2.id, []);
  writeAgentLog(home, live.id, []);
  writeAgentLog(home, archUnref.id, [{ type: "output", text: fence({ summary: "Never list me?", action: "Drop" }), ts: t0, seq: 1 }, { type: "turn_done", ts: t0 + 1, seq: 2 }]);

  const store = new Map([[arch1.id, arch1], [arch2.id, arch2], [archUnref.id, archUnref]]);
  const lookups = [];
  const resolvePredecessor = async (id) => {
    lookups.push(id);
    return store.get(id) ?? null;
  };
  const idx = createChatAskIndex({ maxChainHops: 2 });
  const r1 = await idx.collect({ teams: TEAMS, agents: [live], homeDir: home, now: t0 + 1000, resolvePredecessor });
  assert.deepEqual(r1.asks.map((a) => ({ agentId: a.agentId, summary: a.offer.summary })), [{ agentId: live.id, summary: "Two hops back?" }]);
  assert.deepEqual(lookups, ["rn-mp-2", "rn-mp-1"]);

  // Cached on second poll within TTL.
  lookups.length = 0;
  const r2 = await idx.collect({ teams: TEAMS, agents: [live], homeDir: home, now: t0 + 2000, resolvePredecessor });
  assert.equal(r2.asks.length, 1);
  assert.deepEqual(lookups, []);

  // Evicted once live successor is gone.
  const r3 = await idx.collect({ teams: TEAMS, agents: [], homeDir: home, now: t0 + 3000, resolvePredecessor });
  assert.equal(r3.asks.length, 0);
  assert.equal(idx.stats().agents, 0);

  // 2) Hop limit stops traversal (maxChainHops=1 follows arch2 only, not arch1).
  const limLookups = [];
  const idxLim = createChatAskIndex({ maxChainHops: 1 });
  const rLim = await idxLim.collect({
    teams: TEAMS,
    agents: [live],
    homeDir: home,
    now: t0 + 1000,
    resolvePredecessor: async (id) => { limLookups.push(id); return store.get(id) ?? null; },
  });
  assert.deepEqual(rLim.asks, []);
  assert.deepEqual(limLookups, ["rn-mp-2"]);

  // 3) Loop protection across archived agents.
  const loopA = makeAgent("rn-lp-a", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z", labels: { "vs.restarted-from": "rn-lp-b" } });
  const loopB = makeAgent("rn-lp-b", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:02.000Z", labels: { "vs.restarted-from": "rn-lp-a" } });
  const loopLive = makeAgent("rn-lp-live", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-lp-b" } });
  writeAgentLog(home, loopA.id, [{ type: "output", text: fence({ summary: "Loop ask?", action: "Go" }), ts: t0, seq: 1 }, { type: "turn_done", ts: t0 + 1, seq: 2 }]);
  writeAgentLog(home, loopB.id, []);
  writeAgentLog(home, loopLive.id, []);
  const loopStore = new Map([[loopA.id, loopA], [loopB.id, loopB]]);
  const loopLookups = [];
  const rLoop = await createChatAskIndex({ maxChainHops: 10 }).collect({
    teams: TEAMS,
    agents: [loopLive],
    homeDir: home,
    now: t0 + 1000,
    resolvePredecessor: async (id) => { loopLookups.push(id); return loopStore.get(id) ?? null; },
  });
  assert.deepEqual(loopLookups, ["rn-lp-b", "rn-lp-a"]);
  assert.deepEqual(rLoop.asks.map((a) => a.offer.summary), ["Loop ask?"]);

  // 4) Safety guards on looked-up archived predecessors: cross-Squad, unknown Squad, mock seat, digest, live, mismatched id.
  const badPreds = [
    ["rn-bad-xsquad", makeAgent("rn-bad-xsquad", "beta", "ui", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z" })],
    ["rn-bad-unk", { id: "rn-bad-unk", title: "Unk", status: "idle", archivedAt: "2026-12-26T08:00:01.000Z", cwd: "/elsewhere", labels: { role: "former-brainstorm", backend: "runner" } }],
    ["rn-bad-seat", makeAgent("rn-bad-seat", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z", labels: { mockSeat: "1" } })],
    ["rn-bad-digest", makeAgent("rn-bad-digest", "alpha", "feat", "digest", { archivedAt: "2026-12-26T08:00:01.000Z" })],
    ["rn-bad-live", makeAgent("rn-bad-live", "alpha", "feat", "brainstorm")],
    ["rn-bad-mismatch", makeAgent("rn-other-id", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z" })],
  ];
  const badStore = new Map(badPreds);
  const badSuccs = badPreds.map(([id], i) => {
    writeAgentLog(home, id, [{ type: "output", text: fence({ summary: `LEAK_${id}`, action: "No" }), ts: t0, seq: 1 }, { type: "turn_done", ts: t0 + 1, seq: 2 }]);
    const s = makeAgent(`rn-bad-succ-${i}`, "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": id } });
    writeAgentLog(home, s.id, []);
    return s;
  });
  const rBad = await createChatAskIndex().collect({
    teams: TEAMS,
    agents: badSuccs,
    homeDir: home,
    now: t0 + 1000,
    resolvePredecessor: async (id) => badStore.get(id) ?? null,
  });
  assert.deepEqual(rBad.asks, [], "every unsafe looked-up predecessor must be rejected");

  // 5) Transient error marks scan incomplete (chatAsksOk: false), backs off retries, keeps cached
  // state/read position so recovery re-reads 0 bytes, and treats >10m permanent failures as unreadable.
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  });
  let flakyCalls = 0;
  let fakeNow = t0 + 5000;
  writeFileSync(join(home, "teams.json"), JSON.stringify({ folders: [], teams: TEAMS }), "utf8");
  const idxFlaky = createChatAskIndex();
  const callWithBackend = async (backend, index = idxFlaky) => {
    let status = 0;
    let body = null;
    await handleDecisionsList(
      { method: "GET", url: "/__vibesquad/decisions" },
      { writeHead(c) { status = c; }, end(raw) { body = JSON.parse(raw); }, setHeader() {} },
      { owner: true, sendJson: (_r, c, d) => { status = c; body = d; }, backend, rootDir: home, homeDir: home, now: () => fakeNow, chatAskIndex: index },
    );
    return { status, body };
  };
  const flakyBackend = {
    listAgents: async () => [live],
    fetchAgent: async (id) => {
      flakyCalls++;
      if (flakyCalls === 1) throw new Error("temporary 503");
      return { agent: store.get(id) ?? null };
    },
  };
  const f1 = await callWithBackend(flakyBackend);
  assert.equal(f1.status, 200);
  assert.equal(f1.body.chatAsksOk, false, "failed predecessor lookup must mark chatAsksOk false");
  assert.deepEqual(f1.body.chatAsks, []);
  // Backoff skips immediate retry while keeping chatAsksOk false.
  const fBackoff = await callWithBackend(flakyBackend);
  assert.equal(fBackoff.body.chatAsksOk, false);
  assert.equal(flakyCalls, 1, "immediate poll during backoff must not hammer failing lookup");
  // After backoff expires, lookup recovers and returns the carried ask.
  fakeNow += 6_000;
  const f2 = await callWithBackend(flakyBackend);
  assert.equal(f2.status, 200);
  assert.equal(f2.body.chatAsksOk, true);
  assert.equal(f2.body.chatAsks.length, 1);
  assert.equal(f2.body.chatAsks[0].offer.summary, "Two hops back?");

  // Cached state and read position survive a later lookup failure after cache TTL expires (0 bytes re-read on recovery).
  const bytesAfterWarm = idxFlaky.stats().totalBytesRead;
  fakeNow += 61_000; // past PRED_CACHE_TTL_MS (60s)
  let failNext = true;
  const refreshFlakyBackend = {
    listAgents: async () => [live],
    fetchAgent: async (id) => {
      if (failNext) {
        failNext = false;
        throw new Error("temporary 502");
      }
      return { agent: store.get(id) ?? null };
    },
  };
  const f3 = await callWithBackend(refreshFlakyBackend);
  assert.equal(f3.body.chatAsksOk, false, "refresh failure must report chatAsksOk false");
  fakeNow += 6_000;
  const f4 = await callWithBackend(refreshFlakyBackend);
  assert.equal(f4.body.chatAsksOk, true);
  assert.equal(f4.body.chatAsks.length, 1);
  assert.equal(idxFlaky.stats().totalBytesRead, bytesAfterWarm, "recovery poll must reuse kept predecessor read position (0 bytes re-read)");

  // Permanent failure (> 10 min) logs once, keeps readable asks from other agents, and returns chatAsksOk: true.
  const healthyAgent = makeAgent("rn-healthy-keep", "alpha", "feat", "worker");
  writeAgentLog(home, healthyAgent.id, [
    { type: "output", text: fence({ summary: "Still readable?", action: "Yes" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  const permIdx = createChatAskIndex();
  const permBackend = {
    listAgents: async () => [live, healthyAgent],
    fetchAgent: async () => { throw new Error("permanent 500"); },
  };
  const origWarn = console.warn;
  const warns = [];
  console.warn = (...args) => warns.push(args.join(" "));
  t.after(() => { console.warn = origWarn; });
  fakeNow = t0 + 100_000;
  const p1 = await callWithBackend(permBackend, permIdx);
  assert.equal(p1.body.chatAsksOk, false);
  assert.deepEqual(p1.body.chatAsks.map((a) => a.offer.summary), ["Still readable?"], "readable asks must still be returned while degraded");
  assert.equal(warns.filter((w) => w.includes("rn-mp-2")).length, 0);
  fakeNow += 10 * 60_000 + 1000;
  const p2 = await callWithBackend(permBackend, permIdx);
  assert.equal(p2.body.chatAsksOk, true, "after 10 minutes of failure, record is treated as unreadable rather than unknown forever");
  assert.equal(p2.body.chatAsksUnreadable, 1, "after 10 minutes, never-readable record must report chatAsksUnreadable=1");
  assert.deepEqual(p2.body.chatAsksUnreadableByProject, { alpha: 1 });
  assert.deepEqual(p2.body.chatAsks.map((a) => a.offer.summary), ["Still readable?"]);
  const p3 = await callWithBackend(permBackend, permIdx);
  assert.equal(p3.body.chatAsksOk, true);
  assert.equal(p3.body.chatAsksUnreadable, 1);
  assert.deepEqual(p3.body.chatAsksUnreadableByProject, { alpha: 1 });
  assert.equal(warns.filter((w) => w.includes("rn-mp-2")).length, 1, "permanent failure must be logged once");
});

test("Solid274 M1: non-ENOENT log stat error marks scan degraded instead of silently reporting complete", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const badLogAgent = makeAgent("rn-badlog-dir", "alpha", "feat", "worker");
  const goodAgent = makeAgent("rn-goodlog-ok", "alpha", "feat", "worker");
  // Place a regular file where <id>.jsonl's parent? No, simulate ENOTDIR by placing a non-dir? Easier: create a symlink loop (ELOOP).
  const agentsDir = join(home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const { symlinkSync } = await import("node:fs");
  const loopPath = join(agentsDir, `${badLogAgent.id}.jsonl`);
  symlinkSync(loopPath, loopPath); // stat() fails with ELOOP (not ENOENT)
  writeAgentLog(home, goodAgent.id, [
    { type: "output", text: fence({ summary: "Good log ask?", action: "Proceed" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  const idx = createChatAskIndex();
  const r = await idx.collect({ teams: TEAMS, agents: [badLogAgent, goodAgent], homeDir: home, now: t0 + 1000 });
  assert.equal(r.degraded, true, "non-ENOENT stat error (ELOOP) must mark collect result degraded");
  assert.deepEqual(r.asks.map((a) => a.offer.summary), ["Good log ask?"], "other readable logs still return their asks");
});

test("Solid274 L1: two live successors of one predecessor close the carried question when answered through either successor", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const pred = makeAgent("rn-dbl-pred", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:05.000Z" });
  const olderSucc = makeAgent("rn-dbl-old", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:01:00.000Z",
    labels: { "vs.restarted-from": pred.id },
  });
  const newerSucc = makeAgent("rn-dbl-new", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:02:00.000Z",
    labels: { "vs.restarted-from": pred.id },
  });
  writeAgentLog(home, pred.id, [
    { type: "output", text: fence({ summary: "Keep blue theme?", action: "Keep blue" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  // Answer sent through the OLDER live successor closes the carried ask owned by the newer successor.
  writeAgentLog(home, olderSucc.id, [
    { type: "input", text: "Approved: Keep blue. Go ahead.", owner: true, ts: t0 + 60_000, seq: 1 },
  ]);
  // Newer successor also asks a brand-new question with the same action later; older reply must NOT close it.
  writeAgentLog(home, newerSucc.id, [
    { type: "output", text: fence({ summary: "Keep blue theme again?", action: "Keep blue" }), ts: t0 + 180_000, seq: 1 },
    { type: "turn_done", ts: t0 + 180_001, seq: 2 },
  ]);
  const r = await createChatAskIndex().collect({
    teams: TEAMS,
    agents: [olderSucc, newerSucc],
    homeDir: home,
    now: t0 + 200_000,
    resolvePredecessor: async (id) => (id === pred.id ? pred : null),
  });
  assert.deepEqual(
    r.asks.map((a) => ({ agentId: a.agentId, summary: a.offer.summary })),
    [{ agentId: newerSucc.id, summary: "Keep blue theme again?" }],
    "answer in older sibling must close predecessor's ask without closing newer successor's own later ask",
  );

  // Reverse case: answering through the NEWER successor also closes the carried ask.
  const pred2 = makeAgent("rn-dbl-pred2", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:05.000Z" });
  const olderSucc2 = makeAgent("rn-dbl-old2", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:01:00.000Z",
    labels: { "vs.restarted-from": pred2.id },
  });
  const newerSucc2 = makeAgent("rn-dbl-new2", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:02:00.000Z",
    labels: { "vs.restarted-from": pred2.id },
  });
  writeAgentLog(home, pred2.id, [
    { type: "output", text: fence({ summary: "Keep green theme?", action: "Keep green" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, olderSucc2.id, []);
  writeAgentLog(home, newerSucc2.id, [
    { type: "input", text: "Approved: Keep green. Go ahead.", owner: true, ts: t0 + 60_000, seq: 1 },
  ]);
  const r2 = await createChatAskIndex().collect({
    teams: TEAMS,
    agents: [olderSucc2, newerSucc2],
    homeDir: home,
    now: t0 + 200_000,
    resolvePredecessor: async (id) => (id === pred2.id ? pred2 : null),
  });
  assert.deepEqual(r2.asks, [], "answer in newer sibling must close predecessor's ask too");
});

test("Solid274 L4: separate chains look up in parallel with concurrency limit, and poll timeout marks degraded", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const count = 6;
  const liveAgents = [];
  const store = new Map();
  for (let i = 0; i < count; i++) {
    const predId = `rn-par-p${i}`;
    const liveId = `rn-par-l${i}`;
    store.set(predId, makeAgent(predId, "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z" }));
    liveAgents.push(makeAgent(liveId, "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": predId } }));
    writeAgentLog(home, predId, [
      { type: "output", text: fence({ summary: `Ask ${i}?`, action: `Do ${i}` }), ts: t0, seq: 1 },
      { type: "turn_done", ts: t0 + 1, seq: 2 },
    ]);
    writeAgentLog(home, liveId, []);
  }
  let inFlight = 0;
  let maxInFlight = 0;
  const idx = createChatAskIndex({ lookupConcurrency: 3, pollTimeoutMs: 5_000 });
  const r = await idx.collect({
    teams: TEAMS,
    agents: liveAgents,
    homeDir: home,
    now: t0 + 10_000,
    resolvePredecessor: async (id) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((res) => setTimeout(res, 30));
      inFlight--;
      return store.get(id) ?? null;
    },
  });
  assert.equal(r.degraded, false);
  assert.equal(r.asks.length, count);
  assert.ok(maxInFlight > 1, `expected parallel lookups across chains (maxInFlight=${maxInFlight})`);
  assert.ok(maxInFlight <= 3, `expected concurrency capped at 3 (maxInFlight=${maxInFlight})`);

  // Poll timeout marks degraded and returns promptly instead of hanging or reporting zero/ok.
  const start = Date.now();
  const idxTimeout = createChatAskIndex({ pollTimeoutMs: 40 });
  const rt = await idxTimeout.collect({
    teams: TEAMS,
    agents: [liveAgents[0]],
    homeDir: home,
    now: t0 + 10_000,
    resolvePredecessor: () => new Promise(() => {}), // never resolves
  });
  assert.equal(rt.degraded, true, "timed-out poll must be marked degraded");
  assert.ok(Date.now() - start < 2_000, "poll timeout must return promptly");
});

test("Solid288 M1a/M1b: last-good predecessor keeps carried ask after 10m; never-readable record sets unreadableCount", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const pred = makeAgent("rn-m1-pred", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:05.000Z" });
  const succ = makeAgent("rn-m1-succ", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:01:00.000Z",
    labels: { "vs.restarted-from": pred.id },
  });
  const neverSucc = makeAgent("rn-m1-never", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:02:00.000Z",
    labels: { "vs.restarted-from": "rn-m1-missing-rec" },
  });
  writeAgentLog(home, pred.id, [
    { type: "output", text: fence({ summary: "Carried?", action: "Go" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, succ.id, [{ type: "status", status: "idle", ts: t0 + 60_000 }]);
  writeAgentLog(home, neverSucc.id, [{ type: "status", status: "idle", ts: t0 + 60_000 }]);

  let failPred = false;
  const resolvePredecessor = async (id) => {
    if (id === "rn-m1-missing-rec") throw Object.assign(new Error("runner 500"), { status: 500 });
    if (failPred) throw Object.assign(new Error("runner 500"), { status: 500 });
    return id === pred.id ? pred : null;
  };
  const origWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = origWarn; });

  // M1a: warm cache, then fail permanently past 10m -> carried ask must stay listed and counted (incl during backoff).
  const idxA = createChatAskIndex();
  const T = t0 + 3600_000;
  const rOk = await idxA.collect({ teams: TEAMS, agents: [succ], homeDir: home, now: T, resolvePredecessor });
  assert.equal(rOk.degraded, false);
  assert.deepEqual(rOk.asks.map((a) => a.offer.summary), ["Carried?"]);

  failPred = true;
  const rFail1 = await idxA.collect({ teams: TEAMS, agents: [succ], homeDir: home, now: T + 61_000, resolvePredecessor });
  assert.deepEqual(rFail1.asks.map((a) => a.offer.summary), ["Carried?"], "last-good copy must keep carried ask during lookup failure");
  assert.equal(rFail1.degraded, true);

  const rBackoff = await idxA.collect({ teams: TEAMS, agents: [succ], homeDir: home, now: T + 62_000, resolvePredecessor });
  assert.deepEqual(rBackoff.asks.map((a) => a.offer.summary), ["Carried?"], "last-good copy must keep carried ask during backoff");

  const rGiveUp = await idxA.collect({ teams: TEAMS, agents: [succ], homeDir: home, now: T + 61_000 + 660_000, resolvePredecessor });
  assert.deepEqual(rGiveUp.asks.map((a) => a.offer.summary), ["Carried?"], "last-good copy must keep carried ask after 10m give-up");
  assert.equal(rGiveUp.degraded, false);
  assert.equal(rGiveUp.unreadableCount, 0);

  // M1b: never-readable record stays degraded for 10m, then reports unreadableCount: 1 (never looks clean).
  const idxB = createChatAskIndex();
  const b1 = await idxB.collect({ teams: TEAMS, agents: [neverSucc], homeDir: home, now: T, resolvePredecessor });
  assert.equal(b1.degraded, true);
  assert.equal(b1.unreadableCount, 0);

  const b2 = await idxB.collect({ teams: TEAMS, agents: [neverSucc], homeDir: home, now: T + 11 * 60_000, resolvePredecessor });
  assert.equal(b2.degraded, false);
  assert.equal(b2.unreadableCount, 1, "never-readable record must stay flagged as unreadable after 10m");
});

test("Solid288 M2/L5: overlapping collect polls on a growing log never corrupt state or mix different options", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const a = makeAgent("rn-overlap", "alpha", "feat", "worker");
  const f = join(home, "runner", "agents", `${a.id}.jsonl`);
  mkdirSync(join(home, "runner", "agents"), { recursive: true });
  const line = (e) => JSON.stringify(e) + "\n";
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const key = (r) => JSON.stringify(r.asks.map((x) => [x.offer.summary, x.offer.answered]).sort());

  let mismatches = 0;
  for (let it = 0; it < 20; it++) {
    writeFileSync(f, line({ type: "status", status: "idle", ts: t0 }));
    const idx = createChatAskIndex();
    const opts = { teams: TEAMS, agents: [a], homeDir: home, now: t0 + 1e7 };
    await idx.collect(opts);
    let ts = t0 + 10;
    for (let round = 0; round < 3; round++) {
      let chunk = "";
      const nAsk = 1 + Math.floor(rnd() * 3);
      for (let q = 0; q < nAsk; q++) {
        const id = `${it}-${round}-${q}`;
        const pad = Math.floor(rnd() * 80_000);
        chunk += line({ type: "output", text: `\`\`\`vs:decision\nsummary: Q${id}?\ndecides: d\n`, ts: ts++ });
        chunk += line({ type: "usage", pad: "y".repeat(pad), ts: ts++ });
        chunk += line({ type: "output", text: `do: Do ${id}\nalt: Hold\n\`\`\`\n`, ts: ts++ });
        chunk += line({ type: "turn_done", ts: ts++ });
        chunk += line({ type: "usage", pad: "z".repeat(Math.floor(rnd() * 80_000)), ts: ts++ });
        if (rnd() < 0.5) chunk += line({ type: "input", text: `Approved: Do ${id}. Go ahead.`, owner: true, ts: ts++ });
      }
      appendFileSync(f, chunk);
      const k = 2 + Math.floor(rnd() * 3);
      await Promise.all(Array.from({ length: k }, () => idx.collect(opts)));
    }
    const got = await idx.collect(opts);
    const fresh = await createChatAskIndex().collect(opts);
    if (key(got) !== key(fresh)) mismatches++;
  }
  assert.equal(mismatches, 0, `overlapping polls corrupted read state in ${mismatches}/20 runs`);

  // Different options must not share a result; rejected run must not block later ones.
  const b = makeAgent("rn-overlap-b", "alpha", "feat", "worker");
  writeAgentLog(home, b.id, [
    { type: "output", text: fence({ summary: "Ask B?", action: "Yes B" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  const idxShare = createChatAskIndex();
  const [resA, resB] = await Promise.all([
    idxShare.collect({ teams: TEAMS, agents: [a], homeDir: home, now: t0 + 1e7 }),
    idxShare.collect({ teams: TEAMS, agents: [b], homeDir: home, now: t0 + 1e7 }),
  ]);
  assert.ok(resB.asks.some((x) => x.offer.summary === "Ask B?"), "caller with agent B must not receive agent A's result");
  assert.ok(!resA.asks.some((x) => x.offer.summary === "Ask B?"), "caller with agent A must not receive agent B's result");

  // Rejected run (e.g. non-string homeDir causing TypeError inside collectInner) must not block later polls.
  const idxRej = createChatAskIndex();
  await assert.rejects(() => idxRej.collect({ teams: TEAMS, agents: [b], homeDir: null, now: t0 + 1e7 }));
  const afterRej = await idxRej.collect({ teams: TEAMS, agents: [b], homeDir: home, now: t0 + 1e7 });
  assert.ok(afterRej.asks.some((x) => x.offer.summary === "Ask B?"), "subsequent poll must succeed after a rejected run");
});

test("Solid288 L1: lookup returning wrong id, array, or non-object counts as a failure", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const succ = makeAgent("rn-l1-succ", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:01:00.000Z",
    labels: { "vs.restarted-from": "rn-l1-pred" },
  });
  writeAgentLog(home, succ.id, [{ type: "status", status: "idle", ts: t0 }]);
  const origWarn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = origWarn; });

  for (const bad of ["not-an-object", ["array"], { id: "rn-wrong-id", labels: {} }]) {
    const idx = createChatAskIndex();
    const r1 = await idx.collect({
      teams: TEAMS,
      agents: [succ],
      homeDir: home,
      now: t0 + 10_000,
      resolvePredecessor: async () => bad,
    });
    assert.equal(r1.degraded, true, `invalid lookup result ${JSON.stringify(bad)} must mark degraded`);
    const r2 = await idx.collect({
      teams: TEAMS,
      agents: [succ],
      homeDir: home,
      now: t0 + 10_000 + 11 * 60_000,
      resolvePredecessor: async () => bad,
    });
    assert.equal(r2.degraded, false);
    assert.equal(r2.unreadableCount, 1, `invalid lookup result ${JSON.stringify(bad)} must count as unreadable after 10m`);
  }
});

test("Solid288 L2: maxBytesPerAgent cap marks degraded until caught up; dropped oversized line sets unreadableCount", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const a = makeAgent("rn-l2-cap", "alpha", "feat", "worker");
  writeAgentLog(home, a.id, [
    { type: "usage", pad: "x".repeat(400), ts: t0 },
    { type: "output", text: fence({ summary: "After cap?", action: "Yes" }), ts: t0 + 1 },
    { type: "turn_done", ts: t0 + 2 },
  ]);
  const idxCap = createChatAskIndex({ maxBytesPerAgent: 250 });
  const c1 = await idxCap.collect({ teams: TEAMS, agents: [a], homeDir: home, now: t0 + 10_000 });
  assert.equal(c1.degraded, true, "truncated read under maxBytesPerAgent must mark degraded");
  const c2 = await idxCap.collect({ teams: TEAMS, agents: [a], homeDir: home, now: t0 + 10_000 });
  const c3 = await idxCap.collect({ teams: TEAMS, agents: [a], homeDir: home, now: t0 + 10_000 });
  assert.equal(c3.degraded, false, "once caught up to EOF, degraded must clear");
  assert.deepEqual(c3.asks.map((x) => x.offer.summary), ["After cap?"]);
  assert.equal(c3.unreadableCount, 0);
  void c2;

  const b = makeAgent("rn-l2-line", "alpha", "feat", "worker");
  writeAgentLog(home, b.id, [
    { type: "output", text: `${"z".repeat(400)}`, ts: t0 },
    { type: "output", text: fence({ summary: "Still visible?", action: "Yes" }), ts: t0 + 1 },
    { type: "turn_done", ts: t0 + 2 },
  ]);
  const idxLine = createChatAskIndex({ maxLineBytes: 250 });
  const l1 = await idxLine.collect({ teams: TEAMS, agents: [b], homeDir: home, now: t0 + 10_000 });
  assert.equal(l1.degraded, false, "dropped oversized line must not leave count unknown forever");
  assert.equal(l1.unreadableCount, 1, "dropped oversized line must be reported via unreadableCount");
  assert.deepEqual(l1.unreadableByProject, { alpha: 1 });
  assert.deepEqual(l1.asks.map((x) => x.offer.summary), ["Still visible?"]);
  // Subsequent unchanged poll keeps unreadableCount=1 rather than claiming a clean zero.
  const l2 = await idxLine.collect({ teams: TEAMS, agents: [b], homeDir: home, now: t0 + 11_000 });
  assert.equal(l2.unreadableCount, 1);
  assert.deepEqual(l2.unreadableByProject, { alpha: 1 });
});

test("idea-4904/4906: unreadableByProject tracks per-project counts, shared predecessors, recovery, and preserves owner-only HTTP gate", async (t) => {
  const home = makeHome(t);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  });
  writeFileSync(join(home, "teams.json"), JSON.stringify({ folders: [], teams: TEAMS }), "utf8");
  const t0 = Date.parse("2026-12-26T09:00:00.000Z");

  // Alpha has 2 unreadable chats (oversized line + permanent missing predecessor); Beta has 0.
  const alphaOversized = makeAgent("rn-u-a1", "alpha", "feat", "worker");
  const alphaPredSucc = makeAgent("rn-u-a2", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T09:01:00.000Z",
    labels: { "vs.restarted-from": "rn-u-apred" },
  });
  const betaHealthy = makeAgent("rn-u-b1", "beta", "ui", "worker");

  writeAgentLog(home, alphaOversized.id, [{ type: "output", text: "x".repeat(400), ts: t0 }]);
  writeAgentLog(home, alphaPredSucc.id, []);
  writeAgentLog(home, betaHealthy.id, [{ type: "output", text: "healthy", ts: t0 }]);

  const idx = createChatAskIndex({ maxLineBytes: 250 });
  const failingPred = async () => { throw new Error("permanent 500"); };
  // Warm past 10m give-up window for rn-u-apred.
  await idx.collect({ teams: TEAMS, agents: [alphaOversized, alphaPredSucc, betaHealthy], homeDir: home, now: t0 + 10_000, resolvePredecessor: failingPred });
  const rAlpha2 = await idx.collect({ teams: TEAMS, agents: [alphaOversized, alphaPredSucc, betaHealthy], homeDir: home, now: t0 + 10_000 + 10 * 60_000 + 1_000, resolvePredecessor: failingPred });
  assert.equal(rAlpha2.degraded, false);
  assert.equal(rAlpha2.unreadableCount, 2);
  assert.deepEqual(rAlpha2.unreadableByProject, { alpha: 2 });

  // Verify HTTP owner-only boundary on GET /__vibesquad/decisions still returns 403 for non-owner.
  const callList = async (owner) => {
    let status = 0;
    let body = null;
    await handleDecisionsList(
      { method: "GET", headers: {} },
      { statusCode: 200 },
      {
        owner,
        homeDir: home,
        rootDir: home,
        now: () => t0 + 10_000 + 10 * 60_000 + 2_000,
        chatAskIndex: idx,
        backend: {
          listAgents: async () => [alphaOversized, alphaPredSucc, betaHealthy],
          fetchAgent: failingPred,
        },
        assistant: { enrich: async (x) => x, supersededOf: () => [] },
        contextSource: { attach: async (items) => ({ items, hold: new Set() }) },
        sendJson: (_res, code, json) => { status = code; body = json; },
      },
    );
    return { status, body };
  };
  const nonOwner = await callList(false);
  assert.equal(nonOwner.status, 403);
  assert.equal(nonOwner.body?.chatAsksUnreadableByProject, undefined);
  const ownerRes = await callList(true);
  assert.equal(ownerRes.status, 200);
  assert.equal(ownerRes.body.chatAsksUnreadable, 2);
  assert.deepEqual(ownerRes.body.chatAsksUnreadableByProject, { alpha: 2 });

  // Shared unreadable predecessor referenced by both Alpha and Beta marks both conservatively.
  const sharedIdx = createChatAskIndex({ maxLineBytes: 250 });
  const aShared = makeAgent("rn-sh-a", "alpha", "feat", "brainstorm", { labels: { "vs.restarted-from": "rn-sh-pred" } });
  const bShared = makeAgent("rn-sh-b", "beta", "ui", "brainstorm", { labels: { "vs.restarted-from": "rn-sh-pred" } });
  writeAgentLog(home, aShared.id, []);
  writeAgentLog(home, bShared.id, []);
  await sharedIdx.collect({ teams: TEAMS, agents: [aShared, bShared], homeDir: home, now: t0 + 10_000, resolvePredecessor: failingPred });
  const rShared = await sharedIdx.collect({ teams: TEAMS, agents: [aShared, bShared], homeDir: home, now: t0 + 10_000 + 10 * 60_000 + 1_000, resolvePredecessor: failingPred });
  assert.equal(rShared.unreadableCount, 1);
  assert.deepEqual(rShared.unreadableByProject, { alpha: 1, beta: 1 });

  // Recovery: when unreadable agents resolve/recover, unreadableCount=0 and unreadableByProject={}.
  const rRecovered = await sharedIdx.collect({ teams: TEAMS, agents: [betaHealthy], homeDir: home, now: t0 + 10_000 + 10 * 60_000 + 2_000, resolvePredecessor: async () => null });
  assert.equal(rRecovered.unreadableCount, 0);
  assert.deepEqual(rRecovered.unreadableByProject, {});
});

test("idea-4906 (rn-4ba7c1169852): handleDecisionsList normalizes chatAsksUnreadableByProject with isolated fixture", async (t) => {
  resetDecisionStateForTest();
  const home = makeHome(t);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  t.after(() => {
    resetDecisionStateForTest();
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  });

  const t0 = Date.parse("2026-12-26T09:30:00.000Z");
  writeFileSync(join(home, "teams.json"), JSON.stringify({ folders: [], teams: TEAMS }), "utf8");
  const agent = makeAgent("rn-norm-a1", "alpha", "feat", "worker");

  const callListWith = async (collected, owner = true) => {
    let status = 0;
    let body = null;
    await handleDecisionsList(
      { method: "GET", headers: {} },
      { statusCode: 200 },
      {
        owner,
        homeDir: home,
        rootDir: home,
        now: () => t0,
        chatAskIndex: { collect: async () => collected },
        backend: { listAgents: async () => [agent] },
        assistant: { enrich: async (x) => x, supersededOf: () => [] },
        contextSource: { attach: async (items) => ({ items, hold: new Set() }) },
        sendJson: (_res, code, json) => { status = code; body = json; },
      },
    );
    return { status, body };
  };

  // Own enumerable "__proto__" key (as produced by JSON.parse) plus mixed casing, whitespace,
  // floats, invalid numeric/non-numeric values, blank keys, and prototype-pollution keys.
  const dirtyMap = {
    ...JSON.parse('{"__proto__": 7, " __proto__ ": 8}'),
    " Alpha ": 2.9,
    BETA: 1.2,
    gamma: 0,
    delta: -3,
    epsilon: Number.NaN,
    zeta: Number.POSITIVE_INFINITY,
    eta: Number.NEGATIVE_INFINITY,
    theta: "4",
    iota: null,
    kappa: undefined,
    lambda: true,
    mu: { nested: 1 },
    "": 5,
    "   ": 6,
    constructor: 9,
    " Constructor ": 10,
    prototype: 11,
    " PROTOTYPE ": 12,
  };

  const normalized = await callListWith({
    asks: [],
    degraded: false,
    unreadableCount: 3.7,
    unreadableByProject: dirtyMap,
  });
  assert.equal(normalized.status, 200);
  assert.equal(normalized.body.chatAsksUnreadable, 3);
  assert.deepEqual(normalized.body.chatAsksUnreadableByProject, { alpha: 2, beta: 1 });
  assert.deepEqual(Object.keys(normalized.body.chatAsksUnreadableByProject).sort(), ["alpha", "beta"]);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.body.chatAsksUnreadableByProject, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.body.chatAsksUnreadableByProject, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.body.chatAsksUnreadableByProject, "prototype"), false);
  assert.equal(Object.getPrototypeOf(normalized.body.chatAsksUnreadableByProject), Object.prototype);

  // Non-object / array / null / primitive maps normalize cleanly to {}.
  for (const [label, badMap] of [
    ["null", null],
    ["undefined", undefined],
    ["array", ["alpha"]],
    ["string", "alpha"],
    ["number", 4],
  ]) {
    const res = await callListWith({
      asks: [],
      degraded: false,
      unreadableCount: 1,
      unreadableByProject: badMap,
    });
    assert.equal(res.status, 200, `${label}: returns 200`);
    assert.equal(res.body.chatAsksUnreadable, 1, `${label}: keeps readable count`);
    assert.deepEqual(res.body.chatAsksUnreadableByProject, {}, `${label}: normalizes map to empty object`);
  }

  // Invalid unreadableCount values clamp to 0 without failing the response.
  for (const [label, badCount] of [
    ["zero", 0],
    ["negative", -2],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ]) {
    const res = await callListWith({
      asks: [],
      degraded: false,
      unreadableCount: badCount,
      unreadableByProject: { alpha: 1 },
    });
    assert.equal(res.status, 200, `${label}: returns 200`);
    assert.equal(res.body.chatAsksUnreadable, 0, `${label}: clamps invalid count to 0`);
  }

  // Non-owner remains forbidden and receives no unreadable map.
  const denied = await callListWith({
    asks: [],
    degraded: false,
    unreadableCount: 2,
    unreadableByProject: { alpha: 2 },
  }, false);
  assert.equal(denied.status, 403);
  assert.equal(denied.body?.chatAsksUnreadableByProject, undefined);
});

test("Solid288 L3: one timed-out lookup does not drop other chains' cached/last-good carried questions", async (t) => {
  const home = makeHome(t);
  const t0 = Date.parse("2026-12-26T08:00:00.000Z");
  const predGood = makeAgent("rn-l3-gp", "alpha", "feat", "former-brainstorm", { archivedAt: "2026-12-26T08:00:01.000Z" });
  const succGood = makeAgent("rn-l3-gs", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:02:00.000Z",
    labels: { "vs.restarted-from": predGood.id },
  });
  const succHang = makeAgent("rn-l3-hs", "alpha", "feat", "brainstorm", {
    createdAt: "2026-12-26T08:03:00.000Z", // newer -> processed first in worker pool
    labels: { "vs.restarted-from": "rn-l3-hp" },
  });
  writeAgentLog(home, predGood.id, [
    { type: "output", text: fence({ summary: "Good carried?", action: "Keep" }), ts: t0, seq: 1 },
    { type: "turn_done", ts: t0 + 1, seq: 2 },
  ]);
  writeAgentLog(home, succGood.id, []);
  writeAgentLog(home, succHang.id, []);

  const idx = createChatAskIndex({ lookupConcurrency: 1, pollTimeoutMs: 40 });
  // Warm good chain first.
  const warm = await idx.collect({
    teams: TEAMS,
    agents: [succGood],
    homeDir: home,
    now: t0 + 10_000,
    resolvePredecessor: async (id) => (id === predGood.id ? predGood : null),
  });
  assert.deepEqual(warm.asks.map((a) => a.offer.summary), ["Good carried?"]);

  // Now add a hanging newer chain; with concurrency 1, hang hits poll timeout BEFORE good chain is visited.
  const r = await idx.collect({
    teams: TEAMS,
    agents: [succHang, succGood],
    homeDir: home,
    now: t0 + 20_000,
    resolvePredecessor: (id) => (id === "rn-l3-hp" ? new Promise(() => {}) : Promise.resolve(predGood)),
  });
  assert.equal(r.degraded, true);
  assert.deepEqual(r.asks.map((a) => a.offer.summary), ["Good carried?"], "other chain's carried question must survive a timed-out lookup");
});
