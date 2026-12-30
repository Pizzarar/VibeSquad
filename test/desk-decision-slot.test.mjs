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
  logItemId,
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
    teamId: "sq", laneId: "art", type: "needs-you", text: "L1 unauth v1", do: "ship", kind: "yesno",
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
