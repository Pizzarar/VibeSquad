// @desk G2 (docs/PLAN_DESK_DD_FRICTION.md): the close verb. `vs log decision "<why>" --closes <id|last>` (and MCP `report`
// closes) closes a Decision Desk card only when the verified caller is its asker, or its lane's live lead or Buddy; anyone
// else logs the decision without closing. The needs-you write answer names the card's id. tierA-security: a new close path.
// A real Runner + runner HTTP server answers GET /verify-agent; the VS middleware runs on a temp VIBESQUAD_HOME, and the real
// CLI is spawned as each agent.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const ADMIN = "adm1n-t0k";
const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "cli", "vs.mjs");

const HOME = tmp("vs-g2-home-");
process.env.VIBESQUAD_HOME = HOME;
delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
for (const k of ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN", "VS_TEAM", "VS_LANE", "VS_ROLE", "VS_DIGEST"]) delete process.env[k];

const { Runner } = await import("../runner/runner.mjs");
const { createServer: createRunnerServer, writeDiscovery } = await import("../runner/server.mjs");
const { RunnerClient } = await import("../server/backend/runner-client.mjs");
const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { localTokenHeaders } = await import("../server/local-token.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { buildAnswerPrompt, collectOpenDecisions, handleDecisionsList, logItemId, mayCloseItem, openDecisions, resolveLogClose, validateClosesValue } = await import("../server/decisions.mjs");
const { parseArgs } = await import("../cli/vs.mjs");
const { VS_TOOLS: TOOLS, createContext: createToolContext } = await import("../server/mcp/tools.mjs");

const TEAMS = [
  { id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "art", name: "Art" }, { id: "ui", name: "UI" }, { id: "handoff", name: "Handoff" }] },
  { id: "outside", name: "Other Squad", paths: [], lanes: [{ id: "outside", name: "Other Hub", hub: true }] },
];
writeFileSync(path.join(HOME, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");

function fakeAdapter() {
  return {
    canPark: true,
    start({ id, emit }) {
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return { pid: 5000, ready: Promise.resolve(), send(text) { emit("status", { status: "running" }); emit("output", { text: `echo:${text}` }); emit("status", { status: "idle" }); }, cancel() {}, kill() {} };
    },
  };
}

const runnerHome = path.join(HOME, "runner");
const runner = new Runner({ dir: path.join(runnerHome, "agents"), adapters: { claude: fakeAdapter() }, parkGraceMs: 60_000, bgProbe: null });
const mk = (meta) => runner.create({ provider: "claude", cwd: HOME, meta });
/** The Squad Overlord (hub lead): its override records are stamped, so the CLI prints an override-auth-ref (idea-2958). */
let overlordId;
const OVERLORD = () => (overlordId ??= mk({ team: "sq", lane: "sq", role: "lead", labels: {} }));
const ids = {
  lead: mk({ team: "sq", lane: "art", role: "lead", labels: {} }),
  buddy: mk({ team: "sq", lane: "art", role: "brainstorm", labels: {} }),
  topicBuddy: mk({ team: "sq", lane: "art", role: "brainstorm", labels: { topic: "palette" } }), // the asker that dies
  uiLead: mk({ team: "sq", lane: "ui", role: "lead", labels: {} }), // unrelated: another lane's lead
};
ids.worker = mk({ team: "sq", lane: "art", role: "worker", labels: { "vs.parent": ids.lead } });
const runnerSrv = createRunnerServer(runner, { token: ADMIN, hash: "h" });
runnerSrv.keepAliveTimeout = 0;
const runnerPort = await listen(runnerSrv);
writeDiscovery(runnerHome, { port: runnerPort, token: ADMIN });

const backend = new RunnerBackend({ client: new RunnerClient({ home: runnerHome, env: {} }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
const api = createVibesquadMiddleware(ROOT, { backend });
const hits = [];
const vsSrv = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url.split("?")[0]}`);
  api(req, res, () => { res.statusCode = 404; res.end("no"); });
});
vsSrv.keepAliveTimeout = 0;
const vsPort = await listen(vsSrv);
after(async () => { await close(vsSrv); await close(runnerSrv); runner.shutdown(); });
getLocalToken();
const tokenOf = (id) => runner.tokensById.get(id);

/** Run the real CLI as agent `who` (with its own token). */
function vs(args, { who = "" } = {}) {
  const env = { ...process.env, VIBESQUAD_HOME: HOME, VIBESQUAD_PORT: String(vsPort), VS_AGENT_ID: who, PASEO_AGENT_ID: who, VS_AGENT_TOKEN: who ? tokenOf(who) : "" };
  for (const k of ["VS_TEAM", "VS_LANE", "VS_ROLE", "VS_DIGEST"]) delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd: HOME, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr, json: () => JSON.parse(stdout.trim().split(/\r?\n/).at(-1)) }));
  });
}
async function post(headers, route, body) {
  const r = await fetch(`http://127.0.0.1:${vsPort}${route}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
const agentHeaders = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": tokenOf(id) });
const openIds = async () => new Set((await collectOpenDecisions({ teams: TEAMS, agents: await backend.listAgents(), ownerNames: ["you"] })).map((i) => i.id));
const teamLog = () => (existsSync(path.join(HOME, "teams", "sq", "log.jsonl")) ? readFileSync(path.join(HOME, "teams", "sq", "log.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);

async function ask(who, text, gate = "public-outward") {
  const r = await vs(["log", "needs-you", text, "--gate", gate], { who });
  assert.equal(r.status, 0, r.stderr);
  const entry = r.json();
  assert.match(entry.decisionId, /^ny-[0-9a-f]{20}$/, "the needs-you write answer names the Decision Desk id");
  assert.equal(entry.decisionId, logItemId("sq", entry), "the printed id is the feed's id for that entry");
  assert.ok(r.stderr.includes(`decision id: ${entry.decisionId}`), r.stderr);
  assert.ok((await openIds()).has(entry.decisionId), "the card is open");
  return entry.decisionId;
}

test("G2: the asker's `vs log decision \"done, no longer needed\" --closes last` closes its own newest card (only that one)", async () => {
  const older = await ask(ids.lead, "G2 older ask: keep the old palette?");
  const newest = await ask(ids.lead, "G2 newest ask: ship the icon set?");
  const r = await vs(["log", "decision", "done, no longer needed", "--closes", "last"], { who: ids.lead });
  assert.equal(r.status, 0, r.stderr);
  const entry = r.json();
  assert.deepEqual(entry.close, { id: newest, closed: true, as: "asker" });
  assert.deepEqual(teamLog().at(-1).closes, [newest], "the stored entry carries closes");
  assert.equal(teamLog().at(-1).agent, ids.lead);
  assert.ok(r.stderr.includes(`closed ${newest} (as asker)`), r.stderr);
  const open = await openIds();
  assert.equal(open.has(newest), false, "the closed card leaves the feed");
  assert.equal(open.has(older), true, "last closes only the newest open one");
  // By id too.
  const byId = await vs(["log", "decision", "older one is moot too", "--closes", older], { who: ids.lead });
  assert.equal(byId.status, 0, byId.stderr);
  assert.equal(byId.json().close.closed, true);
  assert.equal((await openIds()).has(older), false);
});

test("G2: the same close from an unrelated agent (another lane's lead) is ignored: the decision is logged, the card stays open", async () => {
  const id = await ask(ids.buddy, "G2 Buddy ask: split the art lane?");
  const r = await vs(["log", "decision", "done, no longer needed", "--closes", id], { who: ids.uiLead });
  assert.equal(r.status, 0, r.stderr);
  const entry = r.json();
  assert.equal(entry.close.closed, false);
  assert.match(entry.close.reason, /only its asker, or the live lead or Buddy/);
  assert.equal(entry.closes, undefined, "an ignored close is not written");
  assert.equal(teamLog().at(-1).closes, undefined);
  assert.equal(teamLog().at(-1).agent, ids.uiLead);
  assert.ok(r.stderr.includes("warning: close not honoured"), r.stderr);
  assert.equal((await openIds()).has(id), true, "the card stays open");
  // `last` from the unrelated agent names its own asks only: it has none.
  const last = await vs(["log", "decision", "done, no longer needed", "--closes", "last"], { who: ids.uiLead });
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(last.json().close, { closed: false, reason: "you have no open needs-you" });
  assert.equal((await openIds()).has(id), true);
  // The card's own lane lead may close it.
  const lead = await vs(["log", "decision", "folded into the lane plan", "--closes", id], { who: ids.lead });
  assert.deepEqual(lead.json().close, { id, closed: true, as: "lead" });
  assert.equal((await openIds()).has(id), false);
});

test("G2: a lane lead closes a dead asker's card; the lane's live Buddy may close a card too", async () => {
  const id = await ask(ids.topicBuddy, "G2 topic Buddy ask: which palette?");
  runner.archive(ids.topicBuddy); // the asker is gone
  assert.equal((await openIds()).has(id), true, "a dead asker alone does not close the card");
  const r = await vs(["log", "decision", "asker retired; palette settled in plan", "--closes", id], { who: ids.lead });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json().close, { id, closed: true, as: "lead" });
  assert.equal((await openIds()).has(id), false);
  // A Buddy of the lane may close too (as buddy).
  const id2 = await ask(ids.lead, "G2 lead ask the Buddy closes");
  const b = await vs(["log", "decision", "answered in the lane", "--closes", id2], { who: ids.buddy });
  assert.deepEqual(b.json().close, { id: id2, closed: true, as: "buddy" });
  assert.equal((await openIds()).has(id2), false);
});

test("G2: --closes on a non-decision type is an error (CLI, server and MCP); the owner's shell and a plain worker cannot close", async () => {
  const id = await ask(ids.lead, "G2 ask that stays open");
  for (const type of ["done", "needs-you", "blocker", "metric"]) {
    const before = hits.length;
    const r = await vs(["log", type, "x", "--closes", id], { who: ids.lead });
    assert.notEqual(r.status, 0, `${type} --closes must fail`);
    assert.match(r.stderr, /--closes applies to decision entries only/);
    assert.equal(hits.length, before, "refused before anything is sent");
  }
  const bad = await vs(["log", "decision", "x", "--closes", "not-an-id"], { who: ids.lead });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--closes needs a Decision Desk id/);
  // Server: the same refusals for a direct POST.
  const srvType = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", { type: "done", text: "x", closes: id });
  assert.equal(srvType.status, 400, srvType.text);
  assert.match(srvType.body.error, /decision entries only/);
  const srvBad = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", { type: "decision", text: "x", closes: "ny-zz" });
  assert.equal(srvBad.status, 400, srvBad.text);
  // Verified owner withdrawal (idea-1674): owner may withdraw via local token (never counts as a `you` answer/approval,
  // never closes other cards in the lane, never accepts a spoofed runner agent id).
  const owner = await post(localTokenHeaders(), "/__vibesquad/vs-log", { teamId: "sq", laneId: "art", type: "decision", text: "obsolete dup", closes: id, agent: ids.lead });
  assert.equal(owner.status, 200, owner.text);
  assert.deepEqual(owner.body.close, { id, closed: true, as: "owner" });
  assert.equal(owner.body.entry.type, "decision", "withdrawal is a decision entry, never an owner `you` answer");
  assert.equal(owner.body.entry.withdrawn, true);
  assert.notEqual(owner.body.entry.agent, ids.lead, "owner withdrawal ignores a spoofed runner agent id");
  assert.equal((await openIds()).has(id), false, "owner withdrawal removes the card from the open list");
  // A plain worker may not log a decision at all (X1c), closes or not.
  const idWorker = await ask(ids.lead, "G2 ask a worker tries to close");
  const worker = await post(agentHeaders(ids.worker), "/__vibesquad/vs-log", { type: "decision", text: "x", closes: idWorker });
  assert.equal(worker.status, 403, worker.text);
  assert.equal((await openIds()).has(idWorker), true, "nothing closed it");
  // MCP report: closes only on type decision.
  const ctx = createToolContext({ env: { VS_AGENT_ID: ids.lead, VS_AGENT_TOKEN: tokenOf(ids.lead), VIBESQUAD_HOME: HOME, VIBESQUAD_PORT: String(vsPort) } });
  await assert.rejects(TOOLS.report.run(ctx, { type: "done", text: "x", closes: id }), /closes only applies to type decision/);
  await assert.rejects(TOOLS.report.run(ctx, { type: "decision", text: "x", closes: "bogus" }), /closes must be a decision id/);
  assert.equal(parseArgs(["log", "decision", "x", "--closes", "last"]).closes, "last");
});

test("G2: MCP report closes = last from the asker closes its card; a needs-you report returns its decisionId", async () => {
  const ctx = createToolContext({ env: { VS_AGENT_ID: ids.buddy, VS_AGENT_TOKEN: tokenOf(ids.buddy), VIBESQUAD_HOME: HOME, VIBESQUAD_PORT: String(vsPort) } });
  const asked = await TOOLS.report.run(ctx, { type: "needs-you", text: "G2 MCP ask: rename the lane?", gate: "public-outward" });
  assert.match(asked.decisionId, /^ny-[0-9a-f]{20}$/);
  assert.equal((await openIds()).has(asked.decisionId), true);
  const closed = await TOOLS.report.run(ctx, { type: "decision", text: "done, no longer needed", closes: "last" });
  assert.deepEqual(closed.close, { id: asked.decisionId, closed: true, as: "asker" });
  assert.equal((await openIds()).has(asked.decisionId), false);
});

test("D0a live CLI and MCP: explicit gate=none ordinary ask routes to FYI with no card; omitted, invalid, legacy gates or protected topics stay a card", async () => {
  const { NEEDS_YOU_NO_CARD_NOTICE } = await import("../server/needs-you-fields.mjs");
  const cliFyi = await vs(["log", "needs-you", "Try rounded tabs in art lane?", "--gate", "none", "--lean", "Use 6px radius"], { who: ids.lead });
  assert.equal(cliFyi.status, 0, cliFyi.stderr);
  const cliEntry = cliFyi.json();
  assert.equal(cliEntry.type, "decision");
  assert.equal(cliEntry.chatFyi, true);
  assert.equal(cliEntry.decisionId, undefined);
  assert.ok(cliFyi.stderr.includes(NEEDS_YOU_NO_CARD_NOTICE), cliFyi.stderr);
  assert.ok(!cliFyi.stderr.includes("decision id:"), cliFyi.stderr);

  const cliOmitted = await vs(["log", "needs-you", "Pushing to master now?"], { who: ids.lead });
  assert.equal(cliOmitted.status, 0, cliOmitted.stderr);
  const cliOmittedEntry = cliOmitted.json();
  assert.equal(cliOmittedEntry.type, "needs-you");
  assert.match(cliOmittedEntry.decisionId, /^ny-[0-9a-f]{20}$/);
  assert.equal((await openIds()).has(cliOmittedEntry.decisionId), true);
  await vs(["log", "decision", "cleanup", "--closes", cliOmittedEntry.decisionId], { who: ids.lead });

  const ctx = createToolContext({ env: { VS_AGENT_ID: ids.buddy, VS_AGENT_TOKEN: tokenOf(ids.buddy), VIBESQUAD_HOME: HOME, VIBESQUAD_PORT: String(vsPort) } });
  const mcpFyi = await TOOLS.report.run(ctx, { type: "needs-you", text: "Use warmer border tone?", gate: "none" });
  assert.equal(mcpFyi.logged, true);
  assert.equal(mcpFyi.type, "decision");
  assert.equal(mcpFyi.chatFyi, true);
  assert.equal(mcpFyi.decisionId, undefined);
  assert.equal(mcpFyi.note, NEEDS_YOU_NO_CARD_NOTICE);

  const mcpOmitted = await TOOLS.report.run(ctx, { type: "needs-you", text: "Merge to master and deploy?" });
  assert.equal(mcpOmitted.type, "needs-you");
  assert.match(mcpOmitted.decisionId, /^ny-[0-9a-f]{20}$/);
  assert.equal((await openIds()).has(mcpOmitted.decisionId), true);
  await TOOLS.report.run(ctx, { type: "decision", text: "cleanup", closes: mcpOmitted.decisionId });

  const mcpInvalid = await TOOLS.report.run(ctx, { type: "needs-you", text: "Ship wave 4G?", gate: "master_push" });
  assert.equal(mcpInvalid.type, "needs-you");
  assert.match(mcpInvalid.decisionId, /^ny-[0-9a-f]{20}$/);
  assert.equal((await openIds()).has(mcpInvalid.decisionId), true);
  await TOOLS.report.run(ctx, { type: "decision", text: "cleanup", closes: mcpInvalid.decisionId });

  const mcpBlank = await TOOLS.report.run(ctx, { type: "needs-you", text: "Ambiguous blank gate?", gate: "   " });
  assert.equal(mcpBlank.type, "needs-you");
  assert.match(mcpBlank.decisionId, /^ny-[0-9a-f]{20}$/);
  assert.equal((await openIds()).has(mcpBlank.decisionId), true);
  await TOOLS.report.run(ctx, { type: "decision", text: "cleanup", closes: mcpBlank.decisionId });

  const mcpProtected = await TOOLS.report.run(ctx, { type: "needs-you", text: "Push wave 4G to origin/master?", gate: "none" });
  assert.equal(mcpProtected.type, "needs-you");
  assert.match(mcpProtected.decisionId, /^ny-[0-9a-f]{20}$/);
  assert.equal((await openIds()).has(mcpProtected.decisionId), true);
  await TOOLS.report.run(ctx, { type: "decision", text: "cleanup", closes: mcpProtected.decisionId });

  const mcpHold = await TOOLS.report.run(ctx, { type: "needs-you", text: "SPAWN HOLD lane art: last 3 worker spawns failed at start.", gate: "none" });
  assert.equal(mcpHold.type, "needs-you");
  assert.match(mcpHold.decisionId, /^ny-[0-9a-f]{20}$/);
  assert.equal((await openIds()).has(mcpHold.decisionId), true);
  await TOOLS.report.run(ctx, { type: "decision", text: "cleanup", closes: mcpHold.decisionId });
});

// ---- Pure: the derive-time rule in openDecisions (entries reaching the log another way are re-checked) ----

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (m) => new Date(T0 + m * 60_000).toISOString();
const rec = (id, lane, role, extra = {}) => ({ id, title: id, status: "idle", labels: { team: "sq", lane, role }, ...extra });
const AG = {
  asker: rec("rn-asker000001", "art", "lead"),
  artLead: rec("rn-artlead0001", "art", "lead"),
  artBuddy: rec("rn-artbuddy001", "art", "brainstorm"),
  oldLead: rec("rn-oldlead0001", "art", "former-lead", { archivedAt: at(1) }),
  uiLead: rec("rn-uilead00001", "ui", "lead"),
  artWorker: rec("rn-artwork0001", "art", "worker"),
};
const ask0 = { ts: at(0), agent: AG.asker.id, lane: "art", type: "needs-you", text: "pure ask" };
const ID0 = logItemId("sq", ask0);
const feed = (extra, agents = Object.values(AG)) =>
  openDecisions({ squads: [{ id: "sq", name: "Squad", entries: [ask0, ...extra] }], agents, teams: TEAMS, now: T0 + 3600_000, ownerNames: ["you"] }).map((i) => i.id);
const closeBy = (agent, m = 5, over = {}) => ({ ts: at(m), agent, lane: "art", type: "decision", text: "close", refs: [], closes: [ID0], ...over });

test("G2 pure: a closes entry counts from the asker or a lead / Buddy (current or former) of the item's lane only", () => {
  assert.deepEqual(feed([]), [ID0]);
  assert.deepEqual(feed([closeBy(AG.asker.id)]), [], "asker");
  assert.deepEqual(feed([closeBy(AG.artLead.id)]), [], "lane lead");
  assert.deepEqual(feed([closeBy(AG.artBuddy.id)]), [], "lane Buddy");
  assert.deepEqual(feed([closeBy(AG.oldLead.id)]), [], "a lead that handed off later still closed it");
  assert.deepEqual(feed([closeBy(AG.uiLead.id)]), [ID0], "another lane's lead: ignored");
  assert.deepEqual(feed([closeBy(AG.artWorker.id)]), [ID0], "a worker of the lane: ignored");
  assert.deepEqual(feed([closeBy("rn-unknown0001")]), [ID0], "an agent with no record: ignored");
  assert.deepEqual(feed([closeBy("you")]), [], "verified owner name may withdraw (idea-1674)");
  assert.deepEqual(feed([closeBy(AG.asker.id, 5, { type: "done" })]), [ID0], "closes on a non-decision entry: ignored");
  assert.deepEqual(feed([closeBy(AG.asker.id, -5)]), [ID0], "a close older than the ask: ignored");
  assert.deepEqual(feed([closeBy(AG.asker.id, 5, { closes: "ny-nope" })]), [ID0], "a malformed closes: ignored");
  assert.deepEqual(feed([closeBy(AG.asker.id, 5, { text: `closes ${ID0}`, closes: undefined, refs: [`decision:${ID0}`] })]), [ID0], "an id in text / refs is not a close");
  // Identity comes from the agent record, not labels the entry claims.
  assert.deepEqual(feed([closeBy(AG.uiLead.id, 5, { lane: "art", role: "lead" })]), [ID0]);
});

test("G2 pure: mayCloseItem / validateClosesValue / resolveLogClose (the write-time check)", async () => {
  const item = { id: ID0, squad: "sq", lane: "art", askerId: AG.asker.id };
  const byId = new Map(Object.values(AG).map((a) => [a.id, a]));
  assert.equal(mayCloseItem(AG.artLead.id, item, { byId, teams: TEAMS }), true);
  assert.equal(mayCloseItem(AG.uiLead.id, item, { byId, teams: TEAMS }), false);
  assert.equal(mayCloseItem("", item, { byId, teams: TEAMS }), false);
  assert.equal(validateClosesValue(" last "), "last");
  assert.throws(() => validateClosesValue("ny-1"), /decision id/);
  assert.throws(() => validateClosesValue(42), /decision id/);
  const items = [{ id: ID0, squad: "sq", lane: "art", askerId: AG.asker.id, ts: T0 }];
  const deps = (agents) => ({ backend: { listAgents: async () => agents }, teams: TEAMS, teamId: "sq", collect: async () => items });
  const live = Object.values(AG);
  assert.deepEqual(await resolveLogClose({ ...deps(live), caller: { id: AG.artLead.id }, type: "decision", closes: ID0 }), { id: ID0, closed: true, as: "lead" });
  assert.equal((await resolveLogClose({ ...deps(live), caller: { id: AG.oldLead.id }, type: "decision", closes: ID0 })).closed, false, "a former lead is not the live lead at write time");
  assert.equal((await resolveLogClose({ ...deps(live), caller: { id: AG.artLead.id }, type: "decision", closes: ID0, teamId: "oth" })).closed, false, "the entry's Squad must be the item's");
  assert.equal((await resolveLogClose({ ...deps(live), caller: { id: AG.artLead.id }, type: "decision", closes: "ny-00000000000000000000" })).closed, false);
  await assert.rejects(resolveLogClose({ ...deps(live), caller: null, type: "decision", closes: ID0 }), (e) => e.status === 400);
  await assert.rejects(resolveLogClose({ ...deps(live), caller: { id: AG.asker.id }, type: "done", closes: ID0 }), (e) => e.status === 400);
  await assert.rejects(resolveLogClose({ ...deps(live), backend: { listAgents: async () => { throw new Error("down"); } }, caller: { id: AG.asker.id }, type: "decision", closes: ID0 }), (e) => e.status === 503, "fail closed");
});

test("G2: the delivered answer prompt names the decision id", () => {
  const prompt = buildAnswerPrompt({ id: ID0, squad: "sq", lane: "art", askerId: AG.asker.id, ts: T0, ask: "pure ask", decides: "", lean: "", alts: [] }, { choice: "reply", text: "go" });
  assert.ok(prompt.includes(`Decision ${ID0}`), prompt);
});

// idea-2947: `vs log decision ["<note>"] --override-caller <id> --override-lane <lane>` emits the typed Review-pin record.
test("idea-2947: vs log decision --override-caller/--override-lane writes the typed record and prints its ref", async () => {
  const { parseReviewOverrideAuth } = await import("../server/route-override.mjs");
  const r = await vs(["log", "decision", "for B delta", "--override-caller", ids.worker, "--override-lane", "art"], { who: OVERLORD() });
  assert.equal(r.status, 0, r.stderr);
  const entry = r.json();
  assert.equal(entry.text, `review-override-auth caller=${ids.worker} lane=art; for B delta`);
  assert.deepEqual(parseReviewOverrideAuth(entry.text), { caller: ids.worker, lane: "art", note: "for B delta" });
  assert.ok(r.stderr.includes(`override-auth-ref: ${entry.ts}`), r.stderr);
  assert.ok(teamLog().some((e) => e.ts === entry.ts && e.type === "decision" && e.text === entry.text));
  // idea-2958: an ordinary lane lead's record is unstamped, so it gets the warning and no ref.
  const lead = await vs(["log", "decision", "lead try", "--override-caller", ids.worker, "--override-lane", "art"], { who: ids.lead });
  assert.equal(lead.status, 0, lead.stderr);
  assert.ok(lead.stderr.includes("warning: no override-auth-ref:"), lead.stderr);
  assert.ok(!lead.stderr.includes("override-auth-ref: " + lead.json().ts), lead.stderr);
  const bare = await vs(["log", "decision", "--override-caller", ids.worker, "--override-lane", "art"], { who: ids.lead });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.json().text, `review-override-auth caller=${ids.worker} lane=art`);
  const before = teamLog().length;
  for (const args of [
    ["log", "decision", "--override-caller", ids.worker],
    ["log", "decision", "x", "--override-lane", "art"],
    ["log", "decision", "x", "--override-caller", "rn-1;lane=art", "--override-lane", "art"],
    ["log", "done", "x", "--override-caller", ids.worker, "--override-lane", "art"],
  ]) {
    const bad = await vs(args, { who: ids.lead });
    assert.notEqual(bad.status, 0, args.join(" "));
    assert.match(bad.stderr, /override-caller|invalid caller id|decision entries only/, bad.stderr);
  }
  assert.equal(teamLog().length, before, "a refused emit writes nothing");
});

// M1 (idea-2992): write-time verified authority stamp on review-override-auth decisions.
test("idea-2992 M1: /vs-log stamps verified authority for owner and Overlord only, never ordinary leads or forged bodies", async () => {
  const hubLead = OVERLORD();
  // 1. Overlord (hub lead) gets reviewOverrideAuthority: "overlord".
  const rHub = await vs(["log", "decision", "hub-win", "--override-lanes", "bk-*", "--override-until", "+4h"], { who: hubLead });
  assert.equal(rHub.status, 0, rHub.stderr);
  assert.equal(rHub.json().reviewOverrideAuthority, "overlord");
  assert.equal(teamLog().find((e) => e.ts === rHub.json().ts)?.reviewOverrideAuthority, "overlord");

  // 2. Owner shell gets reviewOverrideAuthority: "owner".
  const rOwner = await vs(["log", "decision", "owner-win", "--override-lanes", "bk-*", "--override-until", "+4h", "--team", "sq"]);
  assert.equal(rOwner.status, 0, rOwner.stderr);
  assert.equal(rOwner.json().reviewOverrideAuthority, "owner");
  assert.equal(teamLog().find((e) => e.ts === rOwner.json().ts)?.reviewOverrideAuthority, "owner");

  // 3. Ordinary lane lead gets NO reviewOverrideAuthority stamp.
  const rLead = await vs(["log", "decision", "lead-win", "--override-lanes", "bk-*", "--override-until", "+4h"], { who: ids.lead });
  assert.equal(rLead.status, 0, rLead.stderr);
  assert.equal(rLead.json().reviewOverrideAuthority, undefined);
  assert.equal(teamLog().find((e) => e.ts === rLead.json().ts)?.reviewOverrideAuthority, undefined);

  // 4. Forged reviewOverrideAuthority in POST /vs-log body from an ordinary lead is ignored.
  const res = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", {
    teamId: "sq",
    laneId: "art",
    type: "decision",
    text: `review-override-auth lanes=bk-* until=${new Date(Date.now() + 3600_000).toISOString()}`,
    reviewOverrideAuthority: "overlord",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.entry.reviewOverrideAuthority, undefined);

  // M2: POST /vs-log refuses an overlong review-override-auth head with HTTP 400 (never silently truncating model=).
  const before = teamLog().length;
  const overlongHead = `review-override-auth lanes=bk-${"z".repeat(185)}* until=${new Date(Date.now() + 3600_000).toISOString()} model=claude-sonnet-5-5`;
  const badRes = await post(agentHeaders(hubLead), "/__vibesquad/vs-log", {
    teamId: "sq",
    laneId: "sq",
    type: "decision",
    text: overlongHead,
  });
  assert.equal(badRes.status, 400);
  assert.match(badRes.body.error, /exceeds 240-char limit/);
  assert.equal(teamLog().length, before);
});

// idea-2992: `vs log decision ["<note>"] --override-lanes <prefix*> --override-until <ISO|+Nh|+Nm> [--override-model <id>]`.
test("idea-2992: vs log decision --override-lanes/--override-until/--override-model writes the standing window record and prints its ref", async () => {
  const { parseReviewOverrideAuth } = await import("../server/route-override.mjs");
  const r = await vs(["log", "decision", "bake-off", "--override-lanes", "bk-*", "--override-until", "+4h", "--override-model", "gpt-6.2-sol"], { who: OVERLORD() });
  assert.equal(r.status, 0, r.stderr);
  const entry = r.json();
  const parsed = parseReviewOverrideAuth(entry.text);
  assert.ok(parsed && "lanes" in parsed, entry.text);
  assert.equal(parsed.lanes, "bk-*");
  assert.equal(parsed.model, "gpt-6.2-sol");
  assert.equal(parsed.note, "bake-off");
  assert.ok(r.stderr.includes(`override-auth-ref: ${entry.ts}`), r.stderr);
  assert.ok(r.stderr.includes(`until ${parsed.until}`), r.stderr);
  const plain = await vs(["log", "decision", "lead window", "--override-lanes", "bk-*", "--override-until", "+4h"], { who: ids.lead });
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.stderr.includes("warning: no override-auth-ref:"), plain.stderr);

  const bare = await vs(["log", "decision", "--override-lanes", "bk-*", "--override-until", "+30m"], { who: ids.lead });
  assert.equal(bare.status, 0, bare.stderr);
  const bareParsed = parseReviewOverrideAuth(bare.json().text);
  assert.equal(bareParsed.lanes, "bk-*");
  assert.equal(bareParsed.model, "");
  assert.equal(bareParsed.note, "");

  const before = teamLog().length;
  for (const args of [
    ["log", "decision", "--override-lanes", "*", "--override-until", "+4h"],
    ["log", "decision", "--override-lanes", "bk-a-t1", "--override-until", "+4h"],
    ["log", "decision", "--override-lanes", "bk-*", "--override-until", "+13h"],
    ["log", "decision", "--override-lanes", "bk-*"],
    ["log", "decision", "--override-until", "+4h"],
    ["log", "decision", "--override-caller", ids.worker, "--override-lane", "art", "--override-lanes", "bk-*", "--override-until", "+4h"],
    ["log", "done", "x", "--override-lanes", "bk-*", "--override-until", "+4h"],
  ]) {
    const bad = await vs(args, { who: ids.lead });
    assert.notEqual(bad.status, 0, args.join(" "));
    assert.match(bad.stderr, /invalid lanes glob|exceeds 12h cap|override-lanes|cannot mix|decision entries only/, bad.stderr);
  }
  assert.equal(teamLog().length, before, "a refused standing emit writes nothing");
});

test("Sol r2 M1: a /vs-log close respects the Desk claim while an answer is in flight", async () => {
  const { claimDecision } = await import("../server/decisions.mjs");
  const id = await ask(ids.lead, "M1: close while Desk answer is in flight?");
  const release = claimDecision(id);
  assert.ok(release);
  try {
    const mid = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", { type: "decision", text: "never mind", closes: id });
    assert.equal(mid.status, 409, mid.text);
    assert.match(mid.body.error, /answering .* on the Decision Desk/);
    assert.equal((await openIds()).has(id), true, "the refused close wrote nothing");
  } finally {
    release();
  }
  const r = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", { type: "decision", text: "split instead", closes: id });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.close.closed, true);
  assert.equal((await openIds()).has(id), false);
});

test("idea-1674: Overlord and owner withdraw duplicate cards with --dup-of without counting as an owner answer", async () => {
  const existingHub = (await backend.listAgents()).find((a) => a.labels?.team === "sq" && a.labels?.lane === "sq" && a.labels?.role === "lead" && !a.archivedAt);
  const overlord = existingHub ? existingHub.id : mk({ team: "sq", lane: "sq", role: "lead", labels: {} });
  const otherAsk = await ask(ids.lead, "1674 original music card");
  const dupAsk = await ask(ids.buddy, "1674 duplicate music card");
  const r = await vs(["log", "decision", "--closes", dupAsk, "--dup-of", otherAsk], { who: overlord });
  assert.equal(r.status, 0, r.stderr);
  const entry = r.json();
  assert.deepEqual(entry.close, { id: dupAsk, closed: true, as: "overlord" });
  assert.equal(entry.type, "decision");
  assert.equal(entry.withdrawn, true);
  assert.equal(entry.duplicateOf, otherAsk);
  assert.equal(entry.agent, overlord);
  assert.ok(entry.ts);
  assert.equal(entry.text, `duplicate of ${otherAsk}`);
  assert.ok(r.stderr.includes(`closed ${dupAsk} (as overlord) (duplicate of ${otherAsk})`), r.stderr);
  const openAfterOv = await openIds();
  assert.equal(openAfterOv.has(dupAsk), false, "withdrawn duplicate leaves the open list");
  assert.equal(openAfterOv.has(otherAsk), true, "withdrawal does not close other open cards in the lane");

  // Validate stored log history keeps who, when, reason, and duplicateOf.
  const stored = teamLog().find((e) => e.ts === entry.ts && e.closes?.includes(dupAsk));
  assert.ok(stored);
  assert.equal(stored.agent, overlord);
  assert.equal(stored.withdrawn, true);
  assert.equal(stored.duplicateOf, otherAsk);

  // Owner CLI withdrawal with --dup-of also works; --closes last is refused for owner.
  const ownerLast = await vs(["log", "decision", "x", "--closes", "last"]);
  assert.notEqual(ownerLast.status, 0);
  assert.match(ownerLast.stderr, /explicit decision id/);
  const dupBad = await vs(["log", "decision", "--closes", otherAsk, "--dup-of", otherAsk], { who: overlord });
  assert.notEqual(dupBad.status, 0);
  assert.match(dupBad.stderr, /different card/);
  const dupNoClose = await vs(["log", "decision", "x", "--dup-of", otherAsk], { who: overlord });
  assert.notEqual(dupNoClose.status, 0);
  assert.match(dupNoClose.stderr, /with --closes only/);

  const actionRes = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", {
    teamId: "sq",
    laneId: "art",
    type: "needs-you",
    text: "1674 button-only dup",
    refs: ["review-waiver:w1"],
  });
  assert.equal(actionRes.status, 200, actionRes.text);
  const btnId = actionRes.body.decisionId;
  // Overlord is STILL refused on button-only approval cards.
  const ovBtn = await post(agentHeaders(overlord), "/__vibesquad/vs-log", {
    teamId: "sq",
    laneId: "sq",
    type: "decision",
    closes: btnId,
    dupOf: otherAsk,
  });
  assert.equal(ovBtn.status, 200, ovBtn.text);
  assert.equal(ovBtn.body.close.closed, false);
  assert.match(ovBtn.body.close.reason, /button-only/i);
  assert.equal((await openIds()).has(btnId), true, "agent/Overlord cannot withdraw button-only approval card");
  // Owner may withdraw the duplicate button-only card as a decision (never approved/executed).
  const owBtn = await vs(["log", "decision", "superseded dup", "--closes", btnId, "--dup-of", otherAsk, "--team", "sq"]);
  assert.equal(owBtn.status, 0, owBtn.stderr);
  assert.deepEqual(owBtn.json().close, { id: btnId, closed: true, as: "owner" });
  assert.equal(owBtn.json().type, "decision");
  assert.equal(owBtn.json().withdrawn, true);
  assert.equal((await openIds()).has(btnId), false, "owner withdrawal removes duplicate button-only card");
  assert.equal((await openIds()).has(otherAsk), true, "otherAsk still open after owner withdrawal");
});

test("idea-1674: Overlord from another Squad cannot withdraw; openDecisions matches createOpenAskIndex", async () => {
  const { createOpenAskIndex } = await import("../server/decisions.mjs");
  const teams2 = [
    ...TEAMS,
    { id: "sq2", name: "Squad2", paths: [], lanes: [{ id: "sq2", name: "Hub2", hub: true }] },
  ];
  const ovOther = rec("rn-ovother0001", "sq2", "lead");
  ovOther.labels.team = "sq2";
  const ovHere = rec("rn-ovhere00001", "sq", "lead");
  const item = { id: ID0, squad: "sq", lane: "art", askerId: AG.asker.id, ts: T0 };
  const all = [...Object.values(AG), ovHere, ovOther];
  assert.equal(mayCloseItem(ovHere.id, item, { byId: new Map(all.map((a) => [a.id, a])), teams: teams2 }), true);
  assert.equal(mayCloseItem(ovOther.id, item, { byId: new Map(all.map((a) => [a.id, a])), teams: teams2 }), false);
  assert.equal(mayCloseItem("you", { ...item, buttonOnly: true }, { byId: new Map(all.map((a) => [a.id, a])), teams: teams2, ownerNames: ["you"] }), true);
  assert.equal(mayCloseItem(ovHere.id, { ...item, buttonOnly: true }, { byId: new Map(all.map((a) => [a.id, a])), teams: teams2, ownerNames: ["you"] }), false);

  // Overlord withdrawal reflected consistently via createOpenAskIndex.collectOpenDecisions.
  const idxHome = tmp("vs-1674-idx-");
  const idxDir = path.join(idxHome, "teams", "sq");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(idxDir, { recursive: true });
  const logFile = path.join(idxDir, "log.jsonl");
  const withdraw = closeBy(ovHere.id, 10, { withdrawn: true, duplicateOf: "ny-11111111111111111111" });
  writeFileSync(logFile, [ask0, withdraw].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const idx = createOpenAskIndex();
  const open = await idx.collectOpenDecisions({ teams: teams2, agents: all, now: T0 + 3600_000, homeDir: idxHome, ownerNames: ["you"] });
  assert.deepEqual(open, []);
});

test("w24-rest-lows L1: owner close with unusual body agent name actually closes the card", async () => {
  const id = await ask(ids.lead, "L1 unusual owner agent ask");
  const r = await post(localTokenHeaders(), "/__vibesquad/vs-log", {
    teamId: "sq",
    laneId: "art",
    type: "decision",
    text: "withdrawing as unusual name",
    closes: id,
    agent: "Owner",
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.close, { id, closed: true, as: "owner" });
  assert.equal(r.body.entry.agent, "you", "owner close writes the owner's name, never body.agent");
  assert.equal((await openIds()).has(id), false, "card actually leaves the open list");
});

test("w24-rest-lows L3: --dup-of target must exist, be open, be in the same Squad, and not form a loop", async () => {
  const missingId = "ny-deadbeefdeadbeefdead";
  const aId = await ask(ids.lead, "L3 card A");
  const bId = await ask(ids.lead, "L3 card B");

  // 1. Non-existent target
  const miss = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "decision", closes: aId, dupOf: missingId,
  });
  assert.equal(miss.status, 400, miss.text);
  assert.match(miss.body.error, /open|exist/i);
  assert.equal((await openIds()).has(aId), true, "refused dup-of leaves card open");

  // 2. --closes last resolving to the same card as --dup-of
  const selfLast = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "decision", closes: "last", dupOf: bId,
  });
  assert.equal(selfLast.status, 400, selfLast.text);
  assert.match(selfLast.body.error, /different card/i);
  assert.equal((await openIds()).has(bId), true);

  // 3. Target in another Squad
  const teamsPath = path.join(HOME, "teams.json");
  const prevTeams = readFileSync(teamsPath, "utf8");
  try {
    writeFileSync(teamsPath, JSON.stringify({
      teams: [...TEAMS, { id: "other", name: "Other", paths: [], lanes: [{ id: "other", name: "Hub", hub: true }] }],
    }), "utf8");
    const otherLead = mk({ team: "other", lane: "other", role: "lead", labels: {} });
    const otherRes = await post(agentHeaders(otherLead), "/__vibesquad/vs-log", {
      teamId: "other", laneId: "other", type: "needs-you", text: "L3 other squad card", gate: "public-outward",
    });
    assert.equal(otherRes.status, 200, otherRes.text);
    const otherId = otherRes.body.decisionId;
    const cross = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "decision", closes: aId, dupOf: otherId,
    });
    assert.equal(cross.status, 400, cross.text);
    assert.match(cross.body.error, /another Squad/i);
    assert.equal((await openIds()).has(aId), true);
  } finally {
    writeFileSync(teamsPath, prevTeams, "utf8");
  }

  // 4. Valid withdrawal of A as duplicate of B succeeds; then withdrawing B as duplicate of closed A is refused.
  const ok = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "decision", closes: aId, dupOf: bId,
  });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.body.close, { id: aId, closed: true, as: "asker" });
  const closedTarget = await post(agentHeaders(ids.lead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "decision", closes: bId, dupOf: aId,
  });
  assert.equal(closedTarget.status, 400, closedTarget.text);
  assert.match(closedTarget.body.error, /open|closed/i);
  assert.equal((await openIds()).has(bId), true, "B stays open");

  // 5. Indirect loop check via resolveLogClose when a log already has a C -> D edge and D is being closed --dup-of C.
  const { mkdirSync } = await import("node:fs");
  const loopHome = tmp("vs-l3-loop-");
  mkdirSync(path.join(loopHome, "teams", "sq"), { recursive: true });
  const cAsk = { ts: at(0), agent: AG.asker.id, lane: "art", type: "needs-you", text: "loop C" };
  const dAsk = { ts: at(1), agent: AG.asker.id, lane: "art", type: "needs-you", text: "loop D" };
  const cId = logItemId("sq", cAsk);
  const dId = logItemId("sq", dAsk);
  const priorEdge = { ts: at(2), agent: AG.artLead.id, lane: "art", type: "decision", text: `duplicate of ${dId}`, closes: [cId], withdrawn: true, duplicateOf: dId };
  writeFileSync(path.join(loopHome, "teams", "sq", "log.jsonl"), [cAsk, dAsk, priorEdge].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const fakeOpenItems = [
    { id: cId, squad: "sq", lane: "art", askerId: AG.asker.id, ts: T0 },
    { id: dId, squad: "sq", lane: "art", askerId: AG.asker.id, ts: T0 + 60_000 },
  ];
  await assert.rejects(
    resolveLogClose({
      caller: { id: AG.artLead.id, team: "sq" },
      type: "decision",
      closes: dId,
      dupOf: cId,
      teamId: "sq",
      homeDir: loopHome,
      now: T0 + 3600_000,
      backend: { listAgents: async () => Object.values(AG) },
      teams: TEAMS,
      collect: async () => fakeOpenItems,
    }),
    /loop/i,
  );
});

test("w24-rest-lows L5: compactOpenAskState drops authorized withdrawals and keeps unauthorized or button-only agent closes", async () => {
  const { createOpenAskIndex } = await import("../server/decisions.mjs");
  const { mkdirSync } = await import("node:fs");
  const idxHome = tmp("vs-l5-idx-");
  const idxDir = path.join(idxHome, "teams", "sq");
  mkdirSync(idxDir, { recursive: true });
  const ovHere = rec("rn-ovl50000001", "sq", "lead");
  const all = [...Object.values(AG), ovHere];
  const askOv = { ts: at(0), agent: AG.asker.id, lane: "art", type: "needs-you", text: "L5 ov withdrawn" };
  const askOw = { ts: at(1), agent: AG.asker.id, lane: "art", type: "needs-you", text: "L5 owner withdrawn" };
  const askBad = { ts: at(2), agent: AG.asker.id, lane: "art", type: "needs-you", text: "L5 bad closer keeps open" };
  const askBtn = { ts: at(3), agent: AG.asker.id, lane: "art", type: "needs-you", text: "L5 button-only", refs: ["review-waiver:w1"] };
  const entries = [
    askOv,
    askOw,
    askBad,
    askBtn,
    { ts: at(5), agent: ovHere.id, lane: "sq", type: "decision", text: "withdrawn", closes: [logItemId("sq", askOv)], withdrawn: true },
    { ts: at(6), agent: "you", lane: "art", type: "decision", text: "withdrawn", closes: [logItemId("sq", askOw)], withdrawn: true },
    { ts: at(7), agent: AG.uiLead.id, lane: "ui", type: "decision", text: "bad close", closes: [logItemId("sq", askBad)], withdrawn: true },
    { ts: at(8), agent: AG.asker.id, lane: "art", type: "decision", text: "self close btn", closes: [logItemId("sq", askBtn)], withdrawn: true },
  ];
  writeFileSync(path.join(idxDir, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const idx = createOpenAskIndex();
  const open = await idx.collectOpenDecisions({ teams: TEAMS, agents: all, now: T0 + 3600_000, homeDir: idxHome, ownerNames: ["you"] });
  assert.deepEqual(
    open.map((i) => i.id).sort(),
    [logItemId("sq", askBad), logItemId("sq", askBtn)].sort(),
  );
  assert.equal(idx.stats(idxHome, "sq").needsYouCount, 2, "compaction drops Overlord/owner-withdrawn cards from state.needsYou and keeps the 2 open cards");
});

const slottedAsk = (who, text, slot, scope = {}) => post(who ? agentHeaders(who) : localTokenHeaders(), "/__vibesquad/vs-log", {
  type: "needs-you", text, slot, ...scope,
});

test("idea-4471: an authorized successor supersedes an earlier ask in the same Squad slot", async () => {
  const old = mk({ team: "sq", lane: "handoff", role: "lead", labels: {} });
  const prior = await slottedAsk(old, "4471 first handoff ask", "handoff-ask", { laneId: "handoff" });
  assert.equal(prior.status, 200, prior.text);
  runner.archive(old);
  const successor = mk({ team: "sq", lane: "handoff", role: "lead", labels: {} });
  const next = await slottedAsk(successor, "4471 successor ask", "handoff-ask", { laneId: "handoff" });
  assert.equal(next.status, 200, next.text);
  const oldId = prior.body.decisionId;
  const newId = next.body.decisionId;
  const [created, closed] = teamLog().slice(-2);
  assert.equal(logItemId("sq", created), newId);
  assert.equal(created.slot, "handoff-ask");
  assert.deepEqual(closed.closes, [oldId]);
  assert.equal(closed.type, "decision");
  assert.equal(closed.withdrawn, true);
  assert.equal(closed.supersededBy, newId);
  const open = await openIds();
  assert.ok(open.has(newId));
  assert.equal(open.has(oldId), false);
  const third = await slottedAsk(successor, "4471 third handoff ask", "handoff-ask", { laneId: "handoff" });
  assert.equal(third.status, 200, third.text);
  const items = await collectOpenDecisions({ teams: TEAMS, agents: await backend.listAgents() });
  assert.deepEqual(items.find((item) => item.id === third.body.decisionId)?.slotUpdate, {
    previousText: "4471 successor ask", count: 3,
  });
});

test("idea-4471: slots search the Squad, warn on denied closes, and leave other Squads and answered cards alone", async () => {
  const slot = "4471-palette";
  const old = await slottedAsk(ids.buddy, "4471 ask from Art", slot, { laneId: "art" });
  const other = await slottedAsk("", "4471 another Squad", slot, { teamId: "outside", laneId: "outside" });
  const answered = await slottedAsk(ids.buddy, "4471 already answered", "4471-answered", { laneId: "art" });
  for (const r of [old, other, answered]) assert.equal(r.status, 200, r.text);
  const answer = await post(localTokenHeaders(), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "you", agent: "you",
    text: "4471 owner answered", refs: [`decision:${answered.body.decisionId}`],
  });
  assert.equal(answer.status, 200, answer.text);

  const r = await vs(["log", "needs-you", "4471 question from UI", "--slot", slot], { who: ids.uiLead });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`warning: ${old.body.decisionId} stayed open: only its asker`));
  assert.doesNotMatch(r.stderr, new RegExp(other.body.decisionId));
  const differentSlot = await slottedAsk(ids.buddy, "4471 explicit prior in a different slot", "4471-other", { laneId: "art" });
  assert.equal(differentSlot.status, 200, differentSlot.text);
  const next = await slottedAsk("", "4471 owner combines Art and UI", slot, {
    teamId: "sq", laneId: "art", replaces: differentSlot.body.decisionId,
  });
  assert.equal(next.status, 200, next.text);
  const open = await openIds();
  assert.ok(open.has(next.body.decisionId));
  assert.ok(open.has(other.body.decisionId));
  assert.equal(open.has(answered.body.decisionId), false);
  const withdrawn = teamLog().filter((e) => e.supersededBy === next.body.decisionId).flatMap((e) => e.closes);
  assert.deepEqual(new Set(withdrawn), new Set([old.body.decisionId, r.json().decisionId, differentSlot.body.decisionId]));
  const feed = await handleDecisionsList({ method: "GET" }, {}, {
    owner: true, backend, rootDir: ROOT,
    sendJson: (_res, status, value) => ({ status, value: JSON.parse(JSON.stringify(value)) }),
    contextSource: { attach: async (items) => ({ items, hold: new Set() }) },
    assistant: { enrich: async (items) => items },
  });
  assert.equal(feed.status, 200);
  const live = feed.value.items.find((item) => item.id === next.body.decisionId);
  assert.equal(live.slot, slot);
  assert.deepEqual(live.slotUpdate, { previousText: "4471 question from UI", count: 3 });
  assert.deepEqual(next.body.entry.slotUpdate, live.slotUpdate);

  const cross = await post(localTokenHeaders(), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "4471 explicit cross-Squad replacement", replaces: other.body.decisionId,
  });
  assert.equal(cross.status, 200, cross.text);
  assert.deepEqual(cross.body.warnings, [`${other.body.decisionId} stayed open: that decision is in another Squad`]);
  assert.ok((await openIds()).has(other.body.decisionId));

  const alreadyAnswered = await slottedAsk(ids.buddy, "4471 same slot after the answer", "4471-answered", { laneId: "art", replaces: answered.body.decisionId });
  assert.equal(alreadyAnswered.status, 200, alreadyAnswered.text);
  assert.equal(alreadyAnswered.body.warnings, undefined);
  assert.equal(teamLog().some((e) => e.closes?.includes(answered.body.decisionId)), false);
});

test("idea-4471: --replaces works without a slot and shares close authorization and the Desk claim", async () => {
  const { claimDecision } = await import("../server/decisions.mjs");
  const prior = await ask(ids.buddy, "4471 explicit replacement target");
  const release = claimDecision(prior);
  assert.ok(release);
  try {
    const r = await vs(["log", "needs-you", "4471 answer in flight", "--replaces", prior], { who: ids.lead });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, new RegExp(`warning: ${prior} stayed open: .*being handled`));
    const open = await openIds();
    assert.ok(open.has(prior));
    assert.ok(open.has(r.json().decisionId));
  } finally {
    release();
  }
  const denied = await vs(["log", "needs-you", "4471 unauthorized", "--replaces", prior], { who: ids.uiLead });
  assert.equal(denied.status, 0, denied.stderr);
  assert.match(denied.stderr, new RegExp(`warning: ${prior} stayed open: only its asker`));

  const replaced = await vs(["log", "needs-you", "4471 authorized", "--replaces", prior], { who: ids.lead });
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.deepEqual(teamLog().at(-1).closes, [prior]);
  assert.equal(teamLog().at(-1).supersededBy, replaced.json().decisionId);
  assert.equal((await openIds()).has(prior), false);
});

test("idea-4471: concurrent identical appends in a Squad slot have distinct IDs and leave the latest open", async () => {
  const write = () => slottedAsk(ids.lead, "4471 concurrent ask", "4471-concurrent", { laneId: "art" });
  const responses = await Promise.all([write(), write()]);
  for (const r of responses) assert.equal(r.status, 200, r.text);
  const inLogOrder = teamLog().filter((e) => e.slot === "4471-concurrent").map((e) => logItemId("sq", e));
  assert.equal(new Set(inLogOrder).size, 2);
  const open = await openIds();
  assert.deepEqual(inLogOrder.filter((id) => open.has(id)), inLogOrder.slice(-1));
});

test("idea-4471: the newest denied prior remains a separate card and stays out of the slot history", async () => {
  const slot = "4471-authorized-lineage";
  const allowed = await slottedAsk(ids.uiLead, "4471 authorized predecessor", slot, { laneId: "ui" });
  const denied = await slottedAsk(ids.buddy, "4471 newer but independent Art ask", slot, { laneId: "art" });
  const next = await slottedAsk(ids.uiLead, "4471 replacement from UI", slot, { laneId: "ui" });
  for (const r of [allowed, denied, next]) assert.equal(r.status, 200, r.text);
  const allowedId = allowed.body.decisionId;
  const deniedId = denied.body.decisionId;
  const nextId = next.body.decisionId;
  assert.equal(next.body.warnings.length, 1);
  assert.match(next.body.warnings[0], new RegExp(`^${deniedId} stayed open: only its asker`));
  assert.deepEqual(teamLog().filter((e) => e.supersededBy === nextId).map((e) => e.closes), [[allowedId]]);

  const feed = await handleDecisionsList({ method: "GET" }, {}, {
    owner: true, backend, rootDir: ROOT,
    sendJson: (_res, status, value) => ({ status, value }),
    contextSource: { attach: async (items) => ({ items, hold: new Set() }) },
    assistant: { enrich: async (items) => items },
  });
  assert.equal(feed.status, 200);
  assert.deepEqual(feed.value.items.filter((item) => item.slot === slot).map((item) => ({
    id: item.id, ask: item.ask, slotUpdate: item.slotUpdate,
  })), [
    { id: deniedId, ask: "4471 newer but independent Art ask", slotUpdate: undefined },
    { id: nextId, ask: "4471 replacement from UI", slotUpdate: { previousText: "4471 authorized predecessor", count: 2 } },
  ]);
  assert.deepEqual(next.body.entry.slotUpdate, { previousText: "4471 authorized predecessor", count: 2 });
});

test("idea-4471: MCP reports the new decision ID and warnings, and API validates slot syntax", async () => {
  const prior = await slottedAsk(ids.buddy, "4471 MCP prior in Art", "4471-mcp", { laneId: "art" });
  assert.equal(prior.status, 200, prior.text);
  const ctx = createToolContext({ env: { VS_AGENT_ID: ids.uiLead, VS_AGENT_TOKEN: tokenOf(ids.uiLead), VIBESQUAD_HOME: HOME, VIBESQUAD_PORT: String(vsPort) } });
  const report = await TOOLS.report.run(ctx, { type: "needs-you", text: "4471 MCP from UI", slot: "4471-mcp", replaces: prior.body.decisionId });
  assert.equal(report.logged, true);
  assert.equal(report.slot, "4471-mcp");
  assert.equal(report.slotUpdate, undefined);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], new RegExp(`^${prior.body.decisionId} stayed open: only its asker`));
  const open = await openIds();
  assert.ok(open.has(prior.body.decisionId));
  assert.ok(open.has(report.decisionId));

  const update = await TOOLS.report.run(ctx, { type: "needs-you", text: "4471 updated MCP ask", slot: "4471-mcp" });
  assert.equal(update.slot, "4471-mcp");
  assert.deepEqual(update.slotUpdate, { previousText: "4471 MCP from UI", count: 2 });
  assert.equal(update.warnings.length, 1);

  const before = teamLog().length;
  const invalid = await slottedAsk(ids.lead, "4471 invalid slot", "BAD/slot", { laneId: "art" });
  assert.equal(invalid.status, 400, invalid.text);
  assert.equal(teamLog().length, before);
});
