// @desk D1 (docs/PLAN_DESK_DECISION_SLOT.md, idea-4469): disjoint model-grouping skip for slot items
// (including candidate targets) and end-to-end stale-answer refusal across all server answer paths
// (decisions/answer, push/act, owner-actions/preview & run).
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const ADMIN = "adm1n-slot-stale-t0k";
const ROOT = path.resolve(import.meta.dirname, "..");

const HOME = tmp("vs-slot-stale-home-");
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
const {
  answerDecisions,
  claimDecision,
  collectOpenDecisions,
  collectSupersededDecisions,
  createOpenAskIndex,
  logItemId,
  openDecisions,
  resetDecisionStateForTest,
  resolveSupersededTarget,
  supersededMapOf,
} = await import("../server/decisions.mjs");
const { appendVsLogEntry } = await import("../server/brainstorm.mjs");
const { createDecisionAssistant, mayGroup } = await import("../server/decision-assistant.mjs");
const { createPushNonceStore, handlePushAct, handlePushPending } = await import("../server/push-actions.mjs");

const TEAMS = [
  { id: "sq", name: "Squad A", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "art", name: "Art" }, { id: "ui", name: "UI" }] },
];
writeFileSync(path.join(HOME, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");

const deliveredPrompts = [];
function fakeAdapter() {
  return {
    canPark: true,
    start({ id, emit }) {
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return {
        pid: 5000,
        ready: Promise.resolve(),
        send(text) {
          deliveredPrompts.push({ id, text });
          emit("status", { status: "running" });
          emit("output", { text: `echo:${text}` });
          emit("status", { status: "idle" });
        },
        cancel() {},
        kill() {},
      };
    },
  };
}

const runnerHome = path.join(HOME, "runner");
const runner = new Runner({ dir: path.join(runnerHome, "agents"), adapters: { claude: fakeAdapter() }, parkGraceMs: 60_000, bgProbe: null });
const mk = (meta) => runner.create({ provider: "claude", cwd: HOME, meta });
const ids = {
  hub1: mk({ team: "sq", lane: "sq", role: "lead", labels: {} }),
  artLead: mk({ team: "sq", lane: "art", role: "lead", labels: {} }),
  uiLead: mk({ team: "sq", lane: "ui", role: "lead", labels: {} }),
};
const runnerSrv = createRunnerServer(runner, { token: ADMIN, hash: "h" });
runnerSrv.keepAliveTimeout = 0;
const runnerPort = await listen(runnerSrv);
writeDiscovery(runnerHome, { port: runnerPort, token: ADMIN });

const backend = new RunnerBackend({ client: new RunnerClient({ home: runnerHome, env: {} }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
const api = createVibesquadMiddleware(ROOT, { backend });
const vsSrv = http.createServer((req, res) => {
  api(req, res, () => { res.statusCode = 404; res.end("no"); });
});
vsSrv.keepAliveTimeout = 0;
const vsPort = await listen(vsSrv);
after(async () => { await close(vsSrv); await close(runnerSrv); runner.shutdown(); });
getLocalToken();
const ownerHeaders = () => ({ ...localTokenHeaders(), "content-type": "application/json" });
const agentHeaders = (id) => ({ "x-vs-agent-id": id, "x-vs-agent-token": runner.tokensById.get(id) });

function writeSquadLog(teamId, entry) {
  const dir = path.join(HOME, "teams", teamId);
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "log.jsonl"), JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

async function post(headers, route, body) {
  const r = await fetch(`http://127.0.0.1:${vsPort}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}

async function get(headers, route) {
  const r = await fetch(`http://127.0.0.1:${vsPort}${route}`, { method: "GET", headers });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}

test("D1 model grouping: Decision Assistant skips slot items (including as candidate targets)", async () => {
  const slotStructured = {
    id: "ny-11111111111111111111", squad: "sq", lane: "sq", askerId: "rn-1",
    ask: "push 25 tips", rawText: "push 25 tips", structured: true, slot: "push-ask", ts: 1000,
  };
  const slotUnstructured = {
    id: "ny-22222222222222222222", squad: "sq", lane: "sq", askerId: "rn-1",
    ask: "restart daemon?", rawText: "restart daemon?", structured: false, slot: "restart-ask", ts: 2000,
  };
  const plainItem = {
    id: "ny-33333333333333333333", squad: "sq", lane: "sq", askerId: "rn-1",
    ask: "restart daemon now?", rawText: "restart daemon now?", structured: false, ts: 3000,
  };

  assert.equal(mayGroup(slotStructured, plainItem), false);
  assert.equal(mayGroup(plainItem, slotStructured), false);
  assert.equal(mayGroup(slotUnstructured, plainItem), false);
  assert.equal(mayGroup(slotStructured, slotUnstructured), false);

  const prompts = [];
  const assistant = createDecisionAssistant({
    hasKey: () => true,
    runModel: async ({ prompt }) => {
      prompts.push(prompt);
      const doc = JSON.parse(prompt.split("\n").at(-1));
      return {
        ok: true,
        text: JSON.stringify({
          items: doc.items.map((it) => ({
            id: it.id,
            ask: it.text,
            decides: "yes",
            lean: "do it",
            alts: [],
            kind: "yesno",
            dup_of: it.id === plainItem.id ? slotUnstructured.id : null,
          })),
        }),
      };
    },
  });

  // 1. Structured slot item makes 0 model calls
  const res1 = await assistant.enrich([slotStructured]);
  assert.equal(assistant.calls(), 0);
  assert.equal(res1.length, 1);

  // 2. Unstructured slot item gets inferred, then is excluded from `existing` candidate targets for plainItem
  await assistant.enrich([slotUnstructured]);
  assert.equal(assistant.calls(), 1);
  const res2 = await assistant.enrich([slotUnstructured, plainItem]);
  assert.equal(assistant.calls(), 2);
  const secondDoc = JSON.parse(prompts[1].split("\n").at(-1));
  assert.deepEqual(secondDoc.existing, [], "slot item never sent as dup_of candidate target");
  assert.equal(res2.length, 2, "slot item never grouped even if model outputs dup_of");
  assert.equal(res2.find((i) => i.id === plainItem.id).sourceIds, undefined);
});

test("D1 stale-answer guard: decisions/answer refuses superseded ids transitively, survives restart, and ignores unauthorized closes", async () => {
  await backend.updateAgent(ids.hub1, { labels: { role: "former-lead" } });
  const hub2 = mk({ team: "sq", lane: "sq", role: "lead", labels: {} });

  const now = Date.now();
  const e1 = writeSquadLog("sq", {
    ts: new Date(now - 3000).toISOString(), agent: ids.hub1, lane: "sq", team: "sq",
    type: "needs-you", text: "push 8 tips", summary: "push 8 tips", do: "push", kind: "yesno", slot: "push-ask", refs: [],
  });
  const id1 = logItemId("sq", e1);
  const e2 = writeSquadLog("sq", {
    ts: new Date(now - 2000).toISOString(), agent: hub2, lane: "sq", team: "sq",
    type: "needs-you", text: "push 22 tips", summary: "push 22 tips", do: "push", kind: "yesno", slot: "push-ask", refs: [],
  });
  const id2 = logItemId("sq", e2);
  writeSquadLog("sq", {
    ts: new Date(now - 1900).toISOString(), agent: hub2, lane: "sq", team: "sq",
    type: "decision", text: `superseded by ${id2}`, closes: [id1], withdrawn: true, supersededBy: id2, refs: [],
  });
  const e3 = writeSquadLog("sq", {
    ts: new Date(now - 1000).toISOString(), agent: hub2, lane: "sq", team: "sq",
    type: "needs-you", text: "push 25 tips", summary: "push 25 tips", do: "push", kind: "yesno", slot: "push-ask", refs: [],
  });
  const id3 = logItemId("sq", e3);
  writeSquadLog("sq", {
    ts: new Date(now - 900).toISOString(), agent: hub2, lane: "sq", team: "sq",
    type: "decision", text: `superseded by ${id3}`, closes: [id2], withdrawn: true, supersededBy: id3, refs: [],
  });

  // Answering id1 -> refused, points transitively to id3, 0 prompts delivered
  const before = deliveredPrompts.length;
  const r1 = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: id1, choice: "lean" }] });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.ok, false);
  assert.equal(r1.body.results[0].status, "rejected");
  assert.equal(r1.body.results[0].superseded, true);
  assert.equal(r1.body.results[0].supersededBy, id3);
  assert.match(r1.body.results[0].error, new RegExp(id3));
  assert.equal(deliveredPrompts.length, before);

  // Restart simulation: resetDecisionStateForTest() -> durable log still refuses id2 with pointer to id3
  resetDecisionStateForTest();
  const r2 = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: id2, choice: "lean" }] });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.results[0].status, "rejected");
  assert.equal(r2.body.results[0].superseded, true);
  assert.equal(r2.body.results[0].supersededBy, id3);
  assert.equal(deliveredPrompts.length, before);

  // Unauthorized supersededBy close (uiLead closing artLead's card) is ignored: card remains open and answerable
  const eArt = writeSquadLog("sq", {
    ts: new Date(now - 500).toISOString(), agent: ids.artLead, lane: "art", team: "sq",
    type: "needs-you", text: "art palette?", summary: "art palette?", do: "warm", kind: "yesno", refs: [],
  });
  const artId = logItemId("sq", eArt);
  writeSquadLog("sq", {
    ts: new Date(now - 400).toISOString(), agent: ids.uiLead, lane: "ui", team: "sq",
    type: "decision", text: `unauthorized supersede`, closes: [artId], withdrawn: true, supersededBy: id3, refs: [],
  });
  const rArt = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: artId, choice: "lean" }] });
  assert.equal(rArt.status, 200);
  assert.equal(rArt.body.ok, true);
  assert.equal(rArt.body.results[0].status, "delivered");

  // Pure first-authorized-close immutability & cycle-safe resolveSupersededTarget
  const t0 = "2026-12-30T10:00:00.000Z";
  const t1 = "2026-12-30T10:01:00.000Z";
  const t2 = "2026-12-30T10:02:00.000Z";
  const p1 = { ts: t0, agent: "rn-a", lane: "art", type: "needs-you", text: "p1" };
  const p2 = { ts: t1, agent: "rn-a", lane: "art", type: "needs-you", text: "p2" };
  const p3 = { ts: t2, agent: "rn-a", lane: "art", type: "needs-you", text: "p3" };
  const pi1 = logItemId("sq", p1);
  const pi2 = logItemId("sq", p2);
  const pi3 = logItemId("sq", p3);
  const supMap = supersededMapOf({
    squads: [{
      id: "sq",
      entries: [
        p1, p2,
        { ts: t1, agent: "rn-a", lane: "art", type: "decision", text: "first", closes: [pi1], supersededBy: pi2 },
        p3,
        { ts: t2, agent: "rn-a", lane: "art", type: "decision", text: "late", closes: [pi1], supersededBy: pi3 },
      ],
    }],
    agents: [],
    teams: TEAMS,
    now: Date.parse("2026-12-30T10:05:00.000Z"),
  });
  assert.equal(supMap.get(pi1), pi2, "first authorized supersede link is immutable");
  assert.equal(resolveSupersededTarget(pi1, supMap), pi2);
  // Cycle safety
  const cyclic = new Map([[pi1, pi2], [pi2, pi1]]);
  assert.equal(resolveSupersededTarget(pi1, cyclic), pi2);
});

test("D1 stale-answer guard: push/act and owner-actions preview/run refuse superseded cards with 409 + supersededBy", async () => {
  const now = Date.now();
  // 1. Push/act path
  const p1 = writeSquadLog("sq", {
    ts: new Date(now - 2000).toISOString(), agent: ids.artLead, lane: "art", team: "sq",
    type: "needs-you", text: "push-act v1", summary: "push-act v1", do: "yes", kind: "yesno", slot: "push-act-slot", refs: [],
  });
  const pid1 = logItemId("sq", p1);

  const pushStore = createPushNonceStore();
  const pendingRes = { status: 0, body: null };
  await handlePushPending(
    { method: "GET", headers: { "x-vs-push": "1" } },
    {},
    {
      owner: true,
      sendJson: (_r, s, b) => { pendingRes.status = s; pendingRes.body = b; },
      backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: pushStore, deviceId: "dev-1",
    },
  );
  assert.equal(pendingRes.status, 200);
  const pendingCard = pendingRes.body.items.find((c) => c.cardId === pid1);
  assert.ok(pendingCard);

  const p2 = writeSquadLog("sq", {
    ts: new Date(now - 1000).toISOString(), agent: ids.artLead, lane: "art", team: "sq",
    type: "needs-you", text: "push-act v2", summary: "push-act v2", do: "yes", kind: "yesno", slot: "push-act-slot", refs: [],
  });
  const pid2 = logItemId("sq", p2);
  writeSquadLog("sq", {
    ts: new Date(now - 900).toISOString(), agent: ids.artLead, lane: "art", team: "sq",
    type: "decision", text: `superseded by ${pid2}`, closes: [pid1], withdrawn: true, supersededBy: pid2, refs: [],
  });

  const before = deliveredPrompts.length;
  const actRes = { status: 0, body: null };
  await handlePushAct(
    { method: "POST", headers: { "content-type": "application/json" } },
    {},
    {
      owner: true,
      sendJson: (_r, s, b) => { actRes.status = s; actRes.body = b; },
      readBody: async () => ({ cardId: pid1, revision: pendingCard.revision, nonce: pendingCard.nonce, action: "approve" }),
      backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: pushStore, deviceId: "dev-1",
      pickLiveAgent: () => null,
    },
  );
  assert.equal(actRes.status, 409);
  assert.equal(actRes.body.superseded, true);
  assert.equal(actRes.body.supersededBy, pid2);
  assert.equal(deliveredPrompts.length, before);

  // 2. Owner-actions preview + run path
  const a1 = writeSquadLog("sq", {
    ts: new Date(now - 800).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "needs-you", text: "sweep old", summary: "sweep old", kind: "action",
    action: { verb: "sweep-apply", args: { project: "sq" } }, slot: "sweep-slot", refs: [],
  });
  const aid1 = logItemId("sq", a1);
  const a2 = writeSquadLog("sq", {
    ts: new Date(now - 700).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "needs-you", text: "sweep new", summary: "sweep new", kind: "action",
    action: { verb: "sweep-apply", args: { project: "sq" } }, slot: "sweep-slot", refs: [],
  });
  const aid2 = logItemId("sq", a2);
  writeSquadLog("sq", {
    ts: new Date(now - 600).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "decision", text: `superseded by ${aid2}`, closes: [aid1], withdrawn: true, supersededBy: aid2, refs: [],
  });

  const prevOld = await get(ownerHeaders(), `/__vibesquad/owner-actions/preview?cardId=${encodeURIComponent(aid1)}`);
  assert.equal(prevOld.status, 409, prevOld.text);
  assert.equal(prevOld.body.code, "DECISION_SUPERSEDED");
  assert.equal(prevOld.body.superseded, true);
  assert.equal(prevOld.body.supersededBy, aid2);

  const runOld = await post(ownerHeaders(), "/__vibesquad/owner-actions/run", {
    cardId: aid1, verb: "sweep-apply", previewHash: "0".repeat(64),
  });
  assert.equal(runOld.status, 409, runOld.text);
  assert.equal(runOld.body.code, "DECISION_SUPERSEDED");
  assert.equal(runOld.body.superseded, true);
  assert.equal(runOld.body.supersededBy, aid2);
});

test("D1 end-to-end on fe442a168 vs-log: real slot/replaces log representation (closes, supersededBy, duplicateOf) refuses stale answers and returns current open replacement", async () => {
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "live slot v1", slot: "e2e-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const v1 = r1.body.decisionId;

  const r2 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "live slot v2", slot: "e2e-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r2.status, 200, r2.text);
  const v2 = r2.body.decisionId;

  const r3 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "live slot v3", slot: "e2e-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r3.status, 200, r3.text);
  const v3 = r3.body.decisionId;

  // Verify fe442a168 persisted closes:[old], supersededBy:new, duplicateOf:new
  const logPath = path.join(HOME, "teams", "sq", "log.jsonl");
  assert.ok(existsSync(logPath));
  const logEntries = readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const w1 = logEntries.find((e) => e.type === "decision" && Array.isArray(e.closes) && e.closes.includes(v1));
  assert.ok(w1, "v1 withdrawal persisted");
  assert.equal(w1.supersededBy, v2);
  assert.equal(w1.duplicateOf, v2);

  // Stale answer to v1 returns current open replacement v3
  const before = deliveredPrompts.length;
  const stale1 = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: v1, choice: "lean" }] });
  assert.equal(stale1.status, 200);
  assert.equal(stale1.body.ok, false);
  assert.equal(stale1.body.results[0].status, "rejected");
  assert.equal(stale1.body.results[0].superseded, true);
  assert.equal(stale1.body.results[0].supersededBy, v3);
  assert.equal(stale1.body.results[0].currentReplacement, v3);
  assert.equal(deliveredPrompts.length, before);

  // Answer live replacement v3 -> succeeds
  const liveAns = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: v3, choice: "lean" }] });
  assert.equal(liveAns.status, 200);
  assert.equal(liveAns.body.ok, true);
  assert.equal(liveAns.body.results[0].status, "delivered");

  // After v3 is closed, stale answer to v1 is still refused as superseded (without claiming v3 is open)
  const staleAfterClose = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: v1, choice: "lean" }] });
  assert.equal(staleAfterClose.status, 200);
  assert.equal(staleAfterClose.body.results[0].status, "rejected");
  assert.equal(staleAfterClose.body.results[0].superseded, true);
  assert.equal(staleAfterClose.body.results[0].supersededBy, v3);
  assert.equal(staleAfterClose.body.results[0].currentReplacement, undefined);
  assert.match(staleAfterClose.body.results[0].error, /already closed/);
});

test("L1 race: answerDecisions refuses X when supersession claims/closes/releases X between open read and claim", async () => {
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "L1 sup v1", slot: "l1-sup-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const v1 = r1.body.decisionId;

  let v2 = "";
  let interleaved = false;
  const before = deliveredPrompts.length;
  const results = await answerDecisions([{ id: v1, choice: "lean", altIndex: null, text: "" }], {
    backend,
    teams: TEAMS,
    appendLog: (e) => appendVsLogEntry(e, { homeDir: HOME }),
    ownerName: "you",
    pickLiveAgent: () => null,
    homeDir: HOME,
    assistant: {
      applyCached(items) {
        if (!interleaved) {
          interleaved = true;
          assert.ok(items.some((i) => i.id === v1), "initial open read saw v1 as open");
          const release = claimDecision(v1);
          assert.ok(release, "v1 not yet claimed before Phase 1");
          try {
            const added = appendVsLogEntry({
              teamId: "sq", laneId: "art", agent: ids.artLead, type: "needs-you",
              text: "L1 sup v2", do: "ship", kind: "yesno", slot: "l1-sup-slot", askNonce: "l1-sup-v2",
            }, { homeDir: HOME });
            v2 = logItemId("sq", added.entry);
            appendVsLogEntry({
              teamId: "sq", laneId: "art", agent: ids.artLead, type: "decision",
              text: `duplicate of ${v2}`, closes: [v1], withdrawn: true, duplicateOf: v2, supersededBy: v2,
            }, { homeDir: HOME });
          } finally {
            release();
          }
        }
        return items;
      },
    },
  });
  assert.equal(interleaved, true);
  assert.equal(results[0].status, "rejected");
  assert.equal(results[0].superseded, true);
  assert.equal(results[0].supersededBy, v2);
  assert.equal(results[0].currentReplacement, v2);
  assert.equal(deliveredPrompts.length, before, "no prompt delivered to superseded v1");

  // Ordinary answer to live replacement v2 still succeeds
  const liveAns = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: v2, choice: "lean" }] });
  assert.equal(liveAns.status, 200);
  assert.equal(liveAns.body.ok, true);
  assert.equal(liveAns.body.results[0].status, "delivered");
  assert.equal(deliveredPrompts.length, before + 1);
});

test("L1 race: answerDecisions refuses X when manual close claims/closes/releases X between open read and claim", async () => {
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "L1 manual close v1", do: "ship", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const m1 = r1.body.decisionId;

  let interleaved = false;
  const before = deliveredPrompts.length;
  const results = await answerDecisions([{ id: m1, choice: "lean", altIndex: null, text: "" }], {
    backend,
    teams: TEAMS,
    appendLog: (e) => appendVsLogEntry(e, { homeDir: HOME }),
    ownerName: "you",
    pickLiveAgent: () => null,
    homeDir: HOME,
    assistant: {
      applyCached(items) {
        if (!interleaved) {
          interleaved = true;
          assert.ok(items.some((i) => i.id === m1));
          const release = claimDecision(m1);
          assert.ok(release);
          try {
            appendVsLogEntry({
              teamId: "sq", laneId: "art", agent: ids.artLead, type: "decision",
              text: "withdrawn manually", closes: [m1], withdrawn: true,
            }, { homeDir: HOME });
          } finally {
            release();
          }
        }
        return items;
      },
    },
  });
  assert.equal(interleaved, true);
  assert.equal(results[0].status, "rejected");
  assert.equal(results[0].superseded, undefined);
  assert.equal(results[0].supersededBy, undefined);
  assert.equal(results[0].error, "unknown or closed decision id");
  assert.equal(deliveredPrompts.length, before, "no prompt delivered to manually closed card");
});

test("L1 race: answerDecisions holds claim through re-check and dispatch, blocking concurrent supersession", async () => {
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "L1 hold v1", slot: "l1-hold-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const h1 = r1.body.decisionId;

  let listCalls = 0;
  let claimedDuringRecheck = false;
  let claimedDuringSend = false;
  let supRes = null;
  const wrappedBackend = {
    async listAgents() {
      listCalls++;
      if (listCalls === 2) {
        claimedDuringRecheck = claimDecision(h1) === null;
        supRes = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
          teamId: "sq", laneId: "art", type: "needs-you", text: "L1 hold v2", slot: "l1-hold-slot", do: "ship", kind: "yesno",
        });
      }
      return backend.listAgents();
    },
    async sendAgentPrompt(id, prompt, opts) {
      claimedDuringSend = claimDecision(h1) === null;
      return backend.sendAgentPrompt(id, prompt, opts);
    },
    updateAgent: backend.updateAgent?.bind(backend),
    fetchAgent: backend.fetchAgent?.bind(backend),
  };

  const before = deliveredPrompts.length;
  const results = await answerDecisions([{ id: h1, choice: "lean", altIndex: null, text: "" }], {
    backend: wrappedBackend,
    teams: TEAMS,
    appendLog: (e) => appendVsLogEntry(e, { homeDir: HOME }),
    ownerName: "you",
    pickLiveAgent: () => null,
    homeDir: HOME,
  });
  assert.equal(listCalls, 2);
  assert.equal(claimedDuringRecheck, true, "inFlight claim held during Phase 1b re-check");
  assert.equal(claimedDuringSend, true, "inFlight claim held during Phase 2 sendAgentPrompt");
  assert.equal(supRes?.status, 200);
  assert.ok(supRes?.body?.warnings?.some((w) => w.includes(h1) && w.includes("being handled on the Decision Desk")));
  assert.equal(results[0].status, "delivered");
  assert.equal(deliveredPrompts.length, before + 1);

  const afterRelease = claimDecision(h1);
  assert.ok(afterRelease, "claim released in finally after answerDecisions completes");
  afterRelease();
});

test("L1 race: denied unauthorized replacement interleaved before claim leaves card independent and answerable", async () => {
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "L1 unauth v1", gate: "public-outward", do: "ship", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const u1 = r1.body.decisionId;

  let interleaved = false;
  const before = deliveredPrompts.length;
  const results = await answerDecisions([{ id: u1, choice: "lean", altIndex: null, text: "" }], {
    backend,
    teams: TEAMS,
    appendLog: (e) => appendVsLogEntry(e, { homeDir: HOME }),
    ownerName: "you",
    pickLiveAgent: () => null,
    homeDir: HOME,
    assistant: {
      applyCached(items) {
        if (!interleaved) {
          interleaved = true;
          const release = claimDecision(u1);
          assert.ok(release);
          try {
            appendVsLogEntry({
              teamId: "sq", laneId: "ui", agent: ids.uiLead, type: "decision",
              text: "unauthorized supersede", closes: [u1], withdrawn: true, supersededBy: "ny-aaaaaaaaaaaaaaaaaaaa",
            }, { homeDir: HOME });
          } finally {
            release();
          }
        }
        return items;
      },
    },
  });
  assert.equal(interleaved, true);
  assert.equal(results[0].status, "delivered");
  assert.equal(deliveredPrompts.length, before + 1);
});

test("L1 race: push/act refuses X when supersession completes between collectOpenCards and answerDecisions claim", async () => {
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "L1 push v1", slot: "l1-push-slot", do: "yes", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const p1 = r1.body.decisionId;

  const pushStore = createPushNonceStore();
  const pendingRes = { status: 0, body: null };
  await handlePushPending(
    { method: "GET", headers: { "x-vs-push": "1" } },
    {},
    {
      owner: true,
      sendJson: (_r, s, b) => { pendingRes.status = s; pendingRes.body = b; },
      backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: pushStore, deviceId: "dev-l1",
    },
  );
  assert.equal(pendingRes.status, 200);
  const pendingCard = pendingRes.body.items.find((c) => c.cardId === p1);
  assert.ok(pendingCard);

  let p2 = "";
  let listCalls = 0;
  const wrappedBackend = {
    async listAgents() {
      listCalls++;
      if (listCalls === 2) {
        // After handlePushAct's collectOpenCards saw p1 open, before answerDecisions claims p1.
        const r2 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
          teamId: "sq", laneId: "art", type: "needs-you", text: "L1 push v2", slot: "l1-push-slot", do: "yes", kind: "yesno",
        });
        assert.equal(r2.status, 200, r2.text);
        p2 = r2.body.decisionId;
      }
      return backend.listAgents();
    },
    sendAgentPrompt: backend.sendAgentPrompt.bind(backend),
    updateAgent: backend.updateAgent?.bind(backend),
    fetchAgent: backend.fetchAgent?.bind(backend),
  };

  const before = deliveredPrompts.length;
  const actRes = { status: 0, body: null };
  await handlePushAct(
    { method: "POST", headers: { "content-type": "application/json" } },
    {},
    {
      owner: true,
      sendJson: (_r, s, b) => { actRes.status = s; actRes.body = b; },
      readBody: async () => ({ cardId: p1, revision: pendingCard.revision, nonce: pendingCard.nonce, action: "approve" }),
      backend: wrappedBackend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: pushStore, deviceId: "dev-l1",
      pickLiveAgent: () => null,
    },
  );
  assert.equal(listCalls, 2);
  assert.equal(actRes.status, 409);
  assert.equal(actRes.body.superseded, true);
  assert.equal(actRes.body.supersededBy, p2);
  assert.equal(deliveredPrompts.length, before, "push/act delivered 0 prompts after interleaved supersession");
});

test("L1 audit: owner-action run claims cardId before reading open decisions", async () => {
  const now = Date.now();
  const oa1 = writeSquadLog("sq", {
    ts: new Date(now - 500).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "needs-you", text: "L1 owner action", summary: "L1 owner action", kind: "action",
    action: { verb: "sweep-apply", args: { project: "sq" } }, slot: "l1-oa-slot", refs: [],
  });
  const oaid = logItemId("sq", oa1);

  let claimedBeforeOpenRead = false;
  const origList = backend.listAgents.bind(backend);
  backend.listAgents = async () => {
    claimedBeforeOpenRead = claimDecision(oaid) === null;
    return origList();
  };
  try {
    const res = await post(ownerHeaders(), "/__vibesquad/owner-actions/run", {
      cardId: oaid, verb: "sweep-apply", previewHash: "0".repeat(64),
    });
    assert.equal(res.status, 409, res.text);
    assert.equal(claimedBeforeOpenRead, true, "handleOwnerAction(run) holds claimDecision(cardId) before listAgents/collectOpenDecisions");
  } finally {
    backend.listAgents = origList;
  }
  const afterRelease = claimDecision(oaid);
  assert.ok(afterRelease, "owner-action claim released in finally");
  afterRelease();
});

test("H1 durable provenance: authorized supersession stays closed after closer role/lane change and roster removal, retaining slotUpdate and stale guard", async () => {
  const artCloser = mk({ team: "sq", lane: "art", role: "lead", labels: {} });
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "H1 prior v1", slot: "h1-prov-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const v1 = r1.body.decisionId;

  const r2 = await post(agentHeaders(artCloser), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "H1 successor v2", slot: "h1-prov-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r2.status, 200, r2.text);
  const v2 = r2.body.decisionId;

  // Verify server-owned durable provenance record was persisted.
  const supFile = path.join(HOME, "teams", "sq", "decision-supersessions.json");
  assert.ok(existsSync(supFile), "decision-supersessions.json persisted at write boundary");
  const persisted = JSON.parse(readFileSync(supFile, "utf8"));
  assert.ok(Array.isArray(persisted[v1]), "provenance stored as bounded exact-tuple array");
  assert.equal(persisted[v1].length, 1);
  assert.equal(persisted[v1][0]?.supersededBy, v2);
  assert.equal(persisted[v1][0]?.agent, artCloser);
  assert.equal(persisted[v1][0]?.as, "lead");

  const assertStillSuperseded = async (label, overrideAgents = null) => {
    const agents = overrideAgents ?? await backend.listAgents();
    const open = await collectOpenDecisions({ teams: TEAMS, agents, homeDir: HOME, maxItems: Infinity });
    assert.equal(open.some((i) => i.id === v1), false, `${label}: prior v1 stays closed`);
    const cur = open.find((i) => i.id === v2);
    assert.ok(cur, `${label}: successor v2 stays open`);
    assert.deepEqual(cur.slotUpdate, { previousText: "H1 prior v1", count: 2 }, `${label}: slotUpdate retained`);

    const idx = createOpenAskIndex();
    const indexed = await idx.collectOpenDecisions({ teams: TEAMS, agents, homeDir: HOME });
    assert.equal(indexed.some((i) => i.id === v1), false, `${label}: incremental open-ask index keeps v1 closed`);

    const supMap = await collectSupersededDecisions({ teams: TEAMS, agents, homeDir: HOME });
    assert.equal(resolveSupersededTarget(v1, supMap), v2, `${label}: stale-answer guard keeps v1 -> v2`);
  };

  // 1. Closer changes role from lead -> worker
  await backend.updateAgent(artCloser, { labels: { role: "worker" } });
  await assertStillSuperseded("after role change");

  // 2. Closer changes lane from art -> ui (even as lead of another lane)
  await backend.updateAgent(artCloser, { labels: { lane: "ui", role: "lead" } });
  await assertStillSuperseded("after lane change");

  // 3. Closer is removed from the live runner roster completely
  const agentsWithoutCloser = (await backend.listAgents()).filter((a) => a.id !== artCloser);
  await assertStillSuperseded("after roster removal", agentsWithoutCloser);

  // Stale answer via HTTP is still rejected with currentReplacement: v2
  const before = deliveredPrompts.length;
  const stale = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: v1, choice: "lean" }] });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.results[0].status, "rejected");
  assert.equal(stale.body.results[0].superseded, true);
  assert.equal(stale.body.results[0].supersededBy, v2);
  assert.equal(stale.body.results[0].currentReplacement, v2);
  assert.equal(deliveredPrompts.length, before);
});

test("H1 fail-closed: denied supersession stays open, untrusted request fields and forged metadata are ignored", async () => {
  const r1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "H1 protected ask", slot: "h1-denied-slot", do: "ship", kind: "yesno",
  });
  assert.equal(r1.status, 200, r1.text);
  const protectedId = r1.body.decisionId;

  // Unauthorized uiLead attempts supersession with forged request fields
  const forgedReq = await post(agentHeaders(ids.uiLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "ui", type: "needs-you", text: "H1 unauthorized attempt",
    slot: "h1-denied-slot", replaces: protectedId, do: "ship", kind: "yesno",
    supersededBy: "ny-bbbbbbbbbbbbbbbbbbbb", closeAuthority: "owner", as: "owner", authorized: true,
  });
  assert.equal(forgedReq.status, 200, forgedReq.text);
  assert.ok(forgedReq.body.warnings?.some((w) => w.includes(protectedId)), "denied supersession warns");

  const open = await collectOpenDecisions({ teams: TEAMS, agents: await backend.listAgents(), homeDir: HOME, maxItems: Infinity });
  assert.ok(open.some((i) => i.id === protectedId), "denied prior stays open");

  const supFile = path.join(HOME, "teams", "sq", "decision-supersessions.json");
  const persisted = existsSync(supFile) ? JSON.parse(readFileSync(supFile, "utf8")) : {};
  assert.equal(persisted[protectedId], undefined, "denied supersession never written to server provenance");

  // Pure fail-closed checks on forged/mismatched provenance metadata (including button-only cards)
  const now = Date.parse("2026-12-30T12:00:00.000Z");
  const t0 = "2026-12-30T11:58:00.000Z";
  const t1 = "2026-12-30T11:59:00.000Z";
  const normalAsk = { ts: t0, agent: "rn-art", lane: "art", type: "needs-you", text: "normal ask" };
  const normalId = logItemId("sq", normalAsk);
  const nextAsk = { ts: t1, agent: "rn-ui", lane: "ui", type: "needs-you", text: "next ask" };
  const nextId = logItemId("sq", nextAsk);
  const forgedClose = { ts: t1, agent: "rn-ui", lane: "ui", type: "decision", text: "forged", closes: [normalId], supersededBy: nextId };

  // Missing provenance + unauthorized agent -> stays open
  assert.equal(
    openDecisions({ squads: [{ id: "sq", entries: [normalAsk, nextAsk, forgedClose] }], agents: [], teams: TEAMS, now }).some((i) => i.id === normalId),
    true,
    "missing provenance fails closed",
  );
  // Mismatched supersededBy in provenance -> stays open
  assert.equal(
    openDecisions({
      squads: [{ id: "sq", entries: [normalAsk, nextAsk, forgedClose], supersessions: { [normalId]: { supersededBy: "ny-cccccccccccccccccccc", agent: "rn-ui", as: "lead", recordedAt: now } } }],
      agents: [], teams: TEAMS, now,
    }).some((i) => i.id === normalId),
    true,
    "mismatched supersededBy fails closed",
  );
  // Mismatched agent in provenance -> stays open
  assert.equal(
    openDecisions({
      squads: [{ id: "sq", entries: [normalAsk, nextAsk, forgedClose], supersessions: { [normalId]: { supersededBy: nextId, agent: "rn-other", as: "lead", recordedAt: now } } }],
      agents: [], teams: TEAMS, now,
    }).some((i) => i.id === normalId),
    true,
    "mismatched agent fails closed",
  );
  // Invalid authority role -> stays open
  assert.equal(
    openDecisions({
      squads: [{ id: "sq", entries: [normalAsk, nextAsk, forgedClose], supersessions: { [normalId]: { supersededBy: nextId, agent: "rn-ui", as: "worker", recordedAt: now } } }],
      agents: [], teams: TEAMS, now,
    }).some((i) => i.id === normalId),
    true,
    "invalid authority role fails closed",
  );
  // Button-only card cannot be closed by non-owner provenance
  const actionAsk = {
    ts: t0, agent: "rn-art", lane: "art", type: "needs-you", text: "sweep ask", kind: "action",
    action: { verb: "sweep-apply", args: { project: "sq" } },
  };
  const actionId = logItemId("sq", actionAsk);
  const actionClose = { ts: t1, agent: "rn-art", lane: "art", type: "decision", text: "forged", closes: [actionId], supersededBy: nextId };
  assert.equal(
    openDecisions({
      squads: [{ id: "sq", entries: [actionAsk, nextAsk, actionClose], supersessions: { [actionId]: [{ supersededBy: nextId, agent: "rn-art", as: "lead", recordedAt: now }] } }],
      agents: [], teams: TEAMS, now,
    }).some((i) => i.id === actionId),
    true,
    "button-only card fails closed for non-owner provenance",
  );
  // Preceding single-object local provenance format remains readable (and still enforces button-only)
  assert.equal(
    openDecisions({
      squads: [{ id: "sq", entries: [normalAsk, nextAsk, forgedClose], supersessions: { [normalId]: { supersededBy: nextId, agent: "rn-ui", as: "lead", recordedAt: now } } }],
      agents: [], teams: TEAMS, now,
    }).some((i) => i.id === normalId),
    false,
    "preceding single-object provenance format remains readable",
  );
});

test("H1 fault injection: interrupted close after provenance write does not break retry, roster removal, or restart; earlier commitment cannot be displaced", async () => {
  let failNextSupersessionAppend = false;
  let injectedFaults = 0;
  const faultApi = createVibesquadMiddleware(ROOT, {
    backend,
    appendLog(entry, opts) {
      if (failNextSupersessionAppend && entry.type === "decision" && entry.supersededBy) {
        failNextSupersessionAppend = false;
        injectedFaults += 1;
        throw new Error("simulated crash after provenance write before canonical close append");
      }
      return appendVsLogEntry(entry, opts);
    },
  });
  const faultSrv = http.createServer((req, res) => {
    faultApi(req, res, () => { res.statusCode = 404; res.end("no"); });
  });
  faultSrv.keepAliveTimeout = 0;
  const faultPort = await listen(faultSrv);
  const postFault = async (headers, route, body) => {
    const r = await fetch(`http://127.0.0.1:${faultPort}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body: json, text };
  };

  try {
    const closer1 = mk({ team: "sq", lane: "art", role: "lead", labels: {} });
    const closer2 = mk({ team: "sq", lane: "art", role: "lead", labels: {} });

    // 1. Original ask v1
    const r1 = await postFault(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "needs-you", text: "H1 fault prior v1", slot: "h1-fault-slot", do: "ship", kind: "yesno",
    });
    assert.equal(r1.status, 200, r1.text);
    const v1 = r1.body.decisionId;

    // 2. Attempt 1: interrupt AFTER durable provenance write, BEFORE canonical close append
    failNextSupersessionAppend = true;
    const r2 = await postFault(agentHeaders(closer1), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "needs-you", text: "H1 interrupted v2", replaces: v1, do: "ship", kind: "yesno",
    });
    assert.equal(r2.status, 200, r2.text);
    const v2Interrupted = r2.body.decisionId;
    assert.equal(injectedFaults, 1, "deterministic fault triggered between provenance write and log append");
    assert.ok(r2.body.warnings?.some((w) => w.includes(v1)), "interrupted supersession warns that v1 stayed open");

    // Orphan preparation exists on disk, but CANNOT authorize closing v1 by itself
    const supFile = path.join(HOME, "teams", "sq", "decision-supersessions.json");
    const afterFault = JSON.parse(readFileSync(supFile, "utf8"));
    assert.ok(Array.isArray(afterFault[v1]), "orphan preparation persisted in exact-tuple list");
    assert.ok(afterFault[v1].some((rec) => rec.supersededBy === v2Interrupted && rec.agent === closer1));

    const openAfterFault = await collectOpenDecisions({ teams: TEAMS, agents: await backend.listAgents(), homeDir: HOME, maxItems: Infinity });
    assert.ok(openAfterFault.some((i) => i.id === v1), "orphan preparation never closes v1 by itself");
    const idxAfterFault = await createOpenAskIndex().collectOpenDecisions({ teams: TEAMS, agents: await backend.listAgents(), homeDir: HOME });
    assert.ok(idxAfterFault.some((i) => i.id === v1), "slim index agrees v1 is still open after orphan preparation");
    const supAfterFault = await collectSupersededDecisions({ teams: TEAMS, agents: await backend.listAgents(), homeDir: HOME });
    assert.equal(resolveSupersededTarget(v1, supAfterFault), null, "orphan preparation does not create a redirect");

    // 3. Retry with a different replacement v3_live and a different authorized closer (closer2)
    const r3 = await postFault(agentHeaders(closer2), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "needs-you", text: "H1 live retry v3", slot: "h1-fault-slot", replaces: v1, do: "ship", kind: "yesno",
    });
    assert.equal(r3.status, 200, r3.text);
    const v3Live = r3.body.decisionId;
    assert.equal(Boolean(r3.body.warnings?.some((w) => w.includes(v1))), false, "retry succeeds cleanly without warning on v1");

    const afterRetry = JSON.parse(readFileSync(supFile, "utf8"));
    assert.equal(afterRetry[v1].length, 2, "both exact-tuple records kept without overwriting");
    assert.ok(afterRetry[v1].some((rec) => rec.supersededBy === v2Interrupted && rec.agent === closer1));
    assert.ok(afterRetry[v1].some((rec) => rec.supersededBy === v3Live && rec.agent === closer2));

    // 4. Change closer2 role/lane, remove both closers from roster, and simulate server restart
    await backend.updateAgent(closer2, { labels: { lane: "ui", role: "worker" } });
    await backend.updateAgent(closer1, { labels: { lane: "ui", role: "worker" } });
    resetDecisionStateForTest();
    const agentsWithoutClosers = (await backend.listAgents()).filter((a) => a.id !== closer1 && a.id !== closer2);

    const openAfterRestart = await collectOpenDecisions({ teams: TEAMS, agents: agentsWithoutClosers, homeDir: HOME, maxItems: Infinity });
    assert.equal(openAfterRestart.some((i) => i.id === v1), false, "v1 stays closed after retry + closer removal + restart");
    const curV3 = openAfterRestart.find((i) => i.id === v3Live);
    assert.ok(curV3, "live retry replacement v3 stays open");
    assert.deepEqual(curV3.slotUpdate, { previousText: "H1 fault prior v1", count: 2 }, "slotUpdate points to committed v3");

    const idxAfterRestart = await createOpenAskIndex().collectOpenDecisions({ teams: TEAMS, agents: agentsWithoutClosers, homeDir: HOME });
    assert.equal(idxAfterRestart.some((i) => i.id === v1), false, "slim index keeps v1 closed across restart");
    assert.ok(idxAfterRestart.some((i) => i.id === v3Live), "slim index keeps v3 open across restart");

    const supAfterRestart = await collectSupersededDecisions({ teams: TEAMS, agents: agentsWithoutClosers, homeDir: HOME });
    assert.equal(resolveSupersededTarget(v1, supAfterRestart), v3Live, "redirect points to committed v3, not interrupted v2");

    // Stale-answer refusal via HTTP (fresh state) rejects v1 and points to v3Live
    const stale = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: v1, choice: "lean" }] });
    assert.equal(stale.status, 200);
    assert.equal(stale.body.results[0].status, "rejected");
    assert.equal(stale.body.results[0].superseded, true);
    assert.equal(stale.body.results[0].supersededBy, v3Live);
    assert.equal(stale.body.results[0].currentReplacement, v3Live);

    // 5. Earlier acknowledged commitment cannot be displaced by a later retry or forged/second close
    const r4 = await postFault(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "needs-you", text: "H1 late attempt v4", replaces: v1, do: "ship", kind: "yesno",
    });
    assert.equal(r4.status, 200, r4.text);
    const v4Late = r4.body.decisionId;
    const afterLate = JSON.parse(readFileSync(supFile, "utf8"));
    assert.equal(afterLate[v1].length, 2, "already-closed v1 does not record a new supersession on late retry");

    // Even if a forged second close by the SAME agent (closer2) is appended to log.jsonl,
    // scan and slim index both keep v1 closed and first committed close (v3Live) wins.
    writeSquadLog("sq", {
      ts: new Date(Date.now() + 5_000).toISOString(),
      agent: closer2,
      lane: "art",
      team: "sq",
      type: "decision",
      text: `forged duplicate of ${v4Late}`,
      closes: [v1],
      withdrawn: true,
      supersededBy: v4Late,
      refs: [],
    });
    resetDecisionStateForTest();
    const openAfterForged = await collectOpenDecisions({ teams: TEAMS, agents: agentsWithoutClosers, homeDir: HOME, maxItems: Infinity });
    assert.equal(openAfterForged.some((i) => i.id === v1), false, "full scan keeps v1 closed despite later forged same-agent close");
    const idxAfterForged = await createOpenAskIndex().collectOpenDecisions({ teams: TEAMS, agents: agentsWithoutClosers, homeDir: HOME });
    assert.equal(idxAfterForged.some((i) => i.id === v1), false, "slim index keeps v1 closed despite later forged same-agent close");
    const supAfterForged = await collectSupersededDecisions({ teams: TEAMS, agents: agentsWithoutClosers, homeDir: HOME });
    assert.equal(resolveSupersededTarget(v1, supAfterForged), v3Live, "earlier committed v3Live cannot be displaced by later forged close");

    // 6. Preceding single-object local provenance format on disk stays readable and upgrades cleanly on next write
    const now = Date.now();
    const legacyAsk = writeSquadLog("sq", {
      ts: new Date(now - 3000).toISOString(), agent: "rn-legacy-asker", lane: "art", team: "sq",
      type: "needs-you", text: "H1 legacy single-object ask", refs: [],
    });
    const legacyId = logItemId("sq", legacyAsk);
    const legacyNext = writeSquadLog("sq", {
      ts: new Date(now - 2000).toISOString(), agent: "rn-legacy-closer", lane: "art", team: "sq",
      type: "needs-you", text: "H1 legacy single-object replacement", refs: [],
    });
    const legacyNextId = logItemId("sq", legacyNext);
    writeSquadLog("sq", {
      ts: new Date(now - 1000).toISOString(), agent: "rn-legacy-closer", lane: "art", team: "sq",
      type: "decision", text: `duplicate of ${legacyNextId}`, closes: [legacyId], withdrawn: true, supersededBy: legacyNextId, refs: [],
    });
    const rawSup = JSON.parse(readFileSync(supFile, "utf8"));
    rawSup[legacyId] = { supersededBy: legacyNextId, agent: "rn-legacy-closer", as: "lead", recordedAt: now };
    writeFileSync(supFile, JSON.stringify(rawSup, null, 2), "utf8");

    const openLegacy = await collectOpenDecisions({ teams: TEAMS, agents: [], homeDir: HOME, maxItems: Infinity });
    assert.equal(openLegacy.some((i) => i.id === legacyId), false, "legacy single-object provenance keeps ask closed on disk read");
    const idxLegacy = await createOpenAskIndex().collectOpenDecisions({ teams: TEAMS, agents: [], homeDir: HOME });
    assert.equal(idxLegacy.some((i) => i.id === legacyId), false, "slim index reads legacy single-object provenance");
    const supLegacy = await collectSupersededDecisions({ teams: TEAMS, agents: [], homeDir: HOME });
    assert.equal(resolveSupersededTarget(legacyId, supLegacy), legacyNextId, "legacy single-object provenance preserves redirect");

    // Next supersession write preserves legacy entry (upgraded to array)
    const u1 = await postFault(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "needs-you", text: "H1 upgrade trigger v1", slot: "h1-upgrade-slot", do: "ship", kind: "yesno",
    });
    const u2 = await postFault(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "needs-you", text: "H1 upgrade trigger v2", slot: "h1-upgrade-slot", do: "ship", kind: "yesno",
    });
    assert.equal(u1.status, 200);
    assert.equal(u2.status, 200);
    const upgraded = JSON.parse(readFileSync(supFile, "utf8"));
    assert.ok(Array.isArray(upgraded[legacyId]), "legacy single-object record upgraded cleanly to array on write");
    assert.equal(upgraded[legacyId][0]?.supersededBy, legacyNextId);
  } finally {
    await close(faultSrv);
  }
});

test("H2 group stale guard: requested card going stale rejects entire answer with zero sibling deliveries or alsoCloses; live group and sibling-only stale still work", async () => {
  const mkAsk = async (text) => {
    const r = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
      teamId: "sq", laneId: "art", type: "needs-you", text, gate: "public-outward", do: "ship", kind: "yesno",
    });
    assert.equal(r.status, 200, r.text);
    return r.body.decisionId;
  };
  const countYouRefs = (targetId) => {
    const logPath = path.join(HOME, "teams", "sq", "log.jsonl");
    return readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
      .filter((e) => e.type === "you" && Array.isArray(e.refs) && e.refs.includes(`decision:${targetId}`)).length;
  };

  // Case 1: Requested group head becomes stale before Phase 1b -> reject whole answer, 0 prompts, 0 commits, 0 alsoCloses
  const gHead = await mkAsk("H2 head ask");
  const gSib = await mkAsk("H2 sibling ask");
  const gAlso = await mkAsk("H2 sibling alsoCloses ask");
  let gHeadV2 = "";
  let interleaved1 = false;
  const before1 = deliveredPrompts.length;
  const res1 = await answerDecisions([{ id: gHead, choice: "lean", altIndex: null, text: "" }], {
    backend,
    teams: TEAMS,
    appendLog: (e) => appendVsLogEntry(e, { homeDir: HOME }),
    ownerName: "you",
    pickLiveAgent: () => null,
    homeDir: HOME,
    assistant: {
      applyCached(items) {
        const head = items.find((i) => i.id === gHead);
        const sib = items.find((i) => i.id === gSib);
        if (!head || !sib) return items;
        if (!interleaved1) {
          interleaved1 = true;
          const release = claimDecision(gHead);
          assert.ok(release);
          try {
            const added = appendVsLogEntry({
              teamId: "sq", laneId: "art", agent: ids.artLead, type: "needs-you",
              text: "H2 head replacement", gate: "public-outward", do: "ship", kind: "yesno", askNonce: "h2-head-v2",
            }, { homeDir: HOME });
            gHeadV2 = logItemId("sq", added.entry);
            appendVsLogEntry({
              teamId: "sq", laneId: "art", agent: ids.artLead, type: "decision",
              text: `duplicate of ${gHeadV2}`, closes: [gHead], withdrawn: true, duplicateOf: gHeadV2, supersededBy: gHeadV2,
            }, { homeDir: HOME });
          } finally {
            release();
          }
        }
        return [
          ...items.filter((i) => i.id !== gHead && i.id !== gSib),
          {
            ...head,
            sourceIds: [gHead, gSib],
            sources: [
              { id: gHead, supersedes: [] },
              { id: gSib, supersedes: [gAlso] },
            ],
          },
        ];
      },
    },
  });
  assert.equal(interleaved1, true);
  assert.equal(res1[0].status, "rejected");
  assert.equal(res1[0].superseded, true);
  assert.equal(res1[0].supersededBy, gHeadV2);
  assert.equal(res1[0].currentReplacement, gHeadV2);
  assert.equal(deliveredPrompts.length, before1, "0 prompts delivered when requested group card became stale");
  assert.equal(countYouRefs(gHead), 0, "0 you entries for stale head");
  assert.equal(countYouRefs(gSib), 0, "0 you entries for live sibling");
  assert.equal(countYouRefs(gAlso), 0, "0 you entries for sibling alsoCloses");
  const openAfter1 = await collectOpenDecisions({ teams: TEAMS, agents: await backend.listAgents(), homeDir: HOME, maxItems: Infinity });
  assert.ok(openAfter1.some((i) => i.id === gSib), "sibling stays open");
  assert.ok(openAfter1.some((i) => i.id === gAlso), "alsoCloses target stays open");

  // Case 2: Only non-requested sibling becomes stale before Phase 1b -> requested head still delivered, stale sibling rejected in members
  let gSibV2 = "";
  let interleaved2 = false;
  const gHead2 = await mkAsk("H2 live head ask");
  const before2 = deliveredPrompts.length;
  const res2 = await answerDecisions([{ id: gHead2, choice: "lean", altIndex: null, text: "" }], {
    backend,
    teams: TEAMS,
    appendLog: (e) => appendVsLogEntry(e, { homeDir: HOME }),
    ownerName: "you",
    pickLiveAgent: () => null,
    homeDir: HOME,
    assistant: {
      applyCached(items) {
        const head = items.find((i) => i.id === gHead2);
        const sib = items.find((i) => i.id === gSib);
        if (!head || !sib) return items;
        if (!interleaved2) {
          interleaved2 = true;
          const release = claimDecision(gSib);
          assert.ok(release);
          try {
            const added = appendVsLogEntry({
              teamId: "sq", laneId: "art", agent: ids.artLead, type: "needs-you",
              text: "H2 sibling replacement", gate: "public-outward", do: "ship", kind: "yesno", askNonce: "h2-sib-v2",
            }, { homeDir: HOME });
            gSibV2 = logItemId("sq", added.entry);
            appendVsLogEntry({
              teamId: "sq", laneId: "art", agent: ids.artLead, type: "decision",
              text: `duplicate of ${gSibV2}`, closes: [gSib], withdrawn: true, duplicateOf: gSibV2, supersededBy: gSibV2,
            }, { homeDir: HOME });
          } finally {
            release();
          }
        }
        return [
          ...items.filter((i) => i.id !== gHead2 && i.id !== gSib),
          {
            ...head,
            sourceIds: [gHead2, gSib],
            sources: [{ id: gHead2, supersedes: [] }, { id: gSib, supersedes: [] }],
          },
        ];
      },
    },
  });
  assert.equal(interleaved2, true);
  assert.equal(res2[0].status, "delivered");
  assert.equal(deliveredPrompts.length, before2 + 1, "exactly 1 prompt delivered for live requested head");
  assert.equal(res2[0].members.find((m) => m.id === gHead2)?.status, "delivered");
  const sibMember = res2[0].members.find((m) => m.id === gSib);
  assert.equal(sibMember?.status, "rejected");
  assert.equal(sibMember?.superseded, true);
  assert.equal(sibMember?.supersededBy, gSibV2);
  assert.equal(sibMember?.currentReplacement, gSibV2);

  // Case 3: Legitimate still-live group answer delivers both head and sibling
  const gLive1 = await mkAsk("H2 live group head");
  const gLive2 = await mkAsk("H2 live group sibling");
  const before3 = deliveredPrompts.length;
  const res3 = await answerDecisions([{ id: gLive1, choice: "lean", altIndex: null, text: "" }], {
    backend,
    teams: TEAMS,
    appendLog: (e) => appendVsLogEntry(e, { homeDir: HOME }),
    ownerName: "you",
    pickLiveAgent: () => null,
    homeDir: HOME,
    assistant: {
      applyCached(items) {
        const h = items.find((i) => i.id === gLive1);
        const s = items.find((i) => i.id === gLive2);
        if (!h || !s) return items;
        return [
          ...items.filter((i) => i.id !== gLive1 && i.id !== gLive2),
          { ...h, sourceIds: [gLive1, gLive2], sources: [{ id: gLive1, supersedes: [] }, { id: gLive2, supersedes: [] }] },
        ];
      },
    },
  });
  assert.equal(res3[0].status, "delivered");
  assert.equal(deliveredPrompts.length, before3 + 1, "bundled delivery for live group");
  assert.equal(res3[0].members.every((m) => m.status === "delivered"), true);
  assert.equal(countYouRefs(gLive1), 1);
  assert.equal(countYouRefs(gLive2), 1);
});

test("M1 open-scope replacement: push/act and owner-actions only offer currentReplacement when same-scope open data includes successor (open, transitive, closed)", async () => {
  // 1. Phone push/act: open, transitive, and closed successor
  const pr1 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "M1 push v1", slot: "m1-push-slot", do: "yes", kind: "yesno",
  });
  assert.equal(pr1.status, 200, pr1.text);
  const pid1 = pr1.body.decisionId;

  const pushStore = createPushNonceStore();
  const getPending = async () => {
    const out = { status: 0, body: null };
    await handlePushPending(
      { method: "GET", headers: { "x-vs-push": "1" } },
      {},
      {
        owner: true,
        sendJson: (_r, s, b) => { out.status = s; out.body = b; },
        backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: pushStore, deviceId: "dev-m1",
      },
    );
    return out;
  };
  const actPush = async (cardId, revision, nonce) => {
    const out = { status: 0, body: null };
    await handlePushAct(
      { method: "POST", headers: { "content-type": "application/json" } },
      {},
      {
        owner: true,
        sendJson: (_r, s, b) => { out.status = s; out.body = b; },
        readBody: async () => ({ cardId, revision, nonce, action: "approve" }),
        backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: pushStore, deviceId: "dev-m1",
        pickLiveAgent: () => null,
      },
    );
    return out;
  };

  const pending1 = (await getPending()).body.items.find((c) => c.cardId === pid1);
  assert.ok(pending1);

  // Supersede pid1 -> pid2 (open)
  const pr2 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "M1 push v2", slot: "m1-push-slot", do: "yes", kind: "yesno",
  });
  const pid2 = pr2.body.decisionId;
  const pending2 = (await getPending()).body.items.find((c) => c.cardId === pid2);
  assert.ok(pending2);

  const actOpen = await actPush(pid1, pending1.revision, pending1.nonce);
  assert.equal(actOpen.status, 409);
  assert.equal(actOpen.body.superseded, true);
  assert.equal(actOpen.body.supersededBy, pid2);
  assert.equal(actOpen.body.currentReplacement, pid2);
  assert.match(actOpen.body.error, new RegExp(`answer ${pid2} instead`));

  // Supersede pid2 -> pid3 (transitive open)
  const pr3 = await post(agentHeaders(ids.artLead), "/__vibesquad/vs-log", {
    teamId: "sq", laneId: "art", type: "needs-you", text: "M1 push v3", slot: "m1-push-slot", do: "yes", kind: "yesno",
  });
  const pid3 = pr3.body.decisionId;
  const actTransitive = await actPush(pid2, pending2.revision, pending2.nonce);
  assert.equal(actTransitive.status, 409);
  assert.equal(actTransitive.body.superseded, true);
  assert.equal(actTransitive.body.supersededBy, pid3);
  assert.equal(actTransitive.body.currentReplacement, pid3);
  assert.match(actTransitive.body.error, new RegExp(`answer ${pid3} instead`));

  // Close pid3 via owner answer; now acting on pid1 (fresh nonce via new store) must NOT offer pid3 as answerable
  const ans3 = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: pid3, choice: "lean" }] });
  assert.equal(ans3.status, 200);
  assert.equal(ans3.body.ok, true);

  const pushStoreClosed = createPushNonceStore();
  const closedNonceRec = pushStoreClosed.issue("dev-m1-closed", pid1, "rev-old");
  const actClosed = { status: 0, body: null };
  await handlePushAct(
    { method: "POST", headers: { "content-type": "application/json" } },
    {},
    {
      owner: true,
      sendJson: (_r, s, b) => { actClosed.status = s; actClosed.body = b; },
      readBody: async () => ({ cardId: pid1, revision: "rev-old", nonce: closedNonceRec.nonce, action: "approve" }),
      backend, rootDir: ROOT, homeDir: HOME, env: { VS_NATIVE_PUSH: "1" }, store: pushStoreClosed, deviceId: "dev-m1-closed",
      pickLiveAgent: () => null,
    },
  );
  assert.equal(actClosed.status, 409);
  assert.equal(actClosed.body.superseded, true);
  assert.equal(actClosed.body.supersededBy, pid3, "historical supersededBy kept as metadata");
  assert.equal(actClosed.body.currentReplacement, undefined, "no currentReplacement when successor is closed");
  assert.match(actClosed.body.error, /already closed/);
  assert.doesNotMatch(actClosed.body.error, /answer .* instead/);

  // 2. Typed owner actions (preview & run): open, transitive, and closed successor
  const now = Date.now();
  const oa1 = writeSquadLog("sq", {
    ts: new Date(now - 600).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "needs-you", text: "M1 sweep v1", summary: "M1 sweep v1", kind: "action",
    action: { verb: "sweep-apply", args: { project: "sq" } }, slot: "m1-oa-slot", refs: [],
  });
  const oaid1 = logItemId("sq", oa1);
  const oa2 = writeSquadLog("sq", {
    ts: new Date(now - 500).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "needs-you", text: "M1 sweep v2", summary: "M1 sweep v2", kind: "action",
    action: { verb: "sweep-apply", args: { project: "sq" } }, slot: "m1-oa-slot", refs: [],
  });
  const oaid2 = logItemId("sq", oa2);
  writeSquadLog("sq", {
    ts: new Date(now - 450).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "decision", text: `superseded by ${oaid2}`, closes: [oaid1], withdrawn: true, supersededBy: oaid2, refs: [],
  });

  // Open successor
  const prevOpen = await get(ownerHeaders(), `/__vibesquad/owner-actions/preview?cardId=${encodeURIComponent(oaid1)}`);
  assert.equal(prevOpen.status, 409, prevOpen.text);
  assert.equal(prevOpen.body.code, "DECISION_SUPERSEDED");
  assert.equal(prevOpen.body.supersededBy, oaid2);
  assert.equal(prevOpen.body.currentReplacement, oaid2);
  assert.match(prevOpen.body.error, new RegExp(`answer ${oaid2} instead`));

  // Transitive open successor (oaid1 -> oaid2 -> oaid3)
  const oa3 = writeSquadLog("sq", {
    ts: new Date(now - 400).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "needs-you", text: "M1 sweep v3", summary: "M1 sweep v3", kind: "action",
    action: { verb: "sweep-apply", args: { project: "sq" } }, slot: "m1-oa-slot", refs: [],
  });
  const oaid3 = logItemId("sq", oa3);
  writeSquadLog("sq", {
    ts: new Date(now - 350).toISOString(), agent: "you", lane: "sq", team: "sq",
    type: "decision", text: `superseded by ${oaid3}`, closes: [oaid2], withdrawn: true, supersededBy: oaid3, refs: [],
  });

  const runTrans = await post(ownerHeaders(), "/__vibesquad/owner-actions/run", {
    cardId: oaid1, verb: "sweep-apply", previewHash: "0".repeat(64),
  });
  assert.equal(runTrans.status, 409, runTrans.text);
  assert.equal(runTrans.body.code, "DECISION_SUPERSEDED");
  assert.equal(runTrans.body.supersededBy, oaid3);
  assert.equal(runTrans.body.currentReplacement, oaid3);
  assert.match(runTrans.body.error, new RegExp(`answer ${oaid3} instead`));

  // Close oaid3 (owner dismiss) -> preview & run on oaid1 must NOT offer oaid3 as answerable
  const dismiss3 = await post(ownerHeaders(), "/__vibesquad/decisions/answer", { answers: [{ id: oaid3, choice: "dismiss" }] });
  assert.equal(dismiss3.status, 200);
  assert.equal(dismiss3.body.ok, true);

  const prevClosed = await get(ownerHeaders(), `/__vibesquad/owner-actions/preview?cardId=${encodeURIComponent(oaid1)}`);
  assert.equal(prevClosed.status, 409, prevClosed.text);
  assert.equal(prevClosed.body.code, "DECISION_SUPERSEDED");
  assert.equal(prevClosed.body.superseded, true);
  assert.equal(prevClosed.body.supersededBy, oaid3);
  assert.equal(prevClosed.body.currentReplacement, undefined);
  assert.match(prevClosed.body.error, /already closed/);
  assert.doesNotMatch(prevClosed.body.error, /answer .* instead/);

  const runClosed = await post(ownerHeaders(), "/__vibesquad/owner-actions/run", {
    cardId: oaid1, verb: "sweep-apply", previewHash: "0".repeat(64),
  });
  assert.equal(runClosed.status, 409, runClosed.text);
  assert.equal(runClosed.body.code, "DECISION_SUPERSEDED");
  assert.equal(runClosed.body.superseded, true);
  assert.equal(runClosed.body.supersededBy, oaid3);
  assert.equal(runClosed.body.currentReplacement, undefined);
  assert.match(runClosed.body.error, /already closed/);
  assert.doesNotMatch(runClosed.body.error, /answer .* instead/);
});
