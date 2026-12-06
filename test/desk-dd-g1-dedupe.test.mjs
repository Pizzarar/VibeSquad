// @desk G1 (docs/PLAN_DESK_DD_FRICTION.md): wider Decision Desk dedupe + same-asker supersede.
// A temp VIBESQUAD_HOME with two Squads; the model is a stubbed runModel (never the real `claude -p`), the runner a stub backend.
// Done-checks: 5 "reviewers capped" items in 3 lanes (one structured) -> 1 card asked by 3 lanes, answered to 5 askers with
// their own ids; a newer same-lane same-topic ask supersedes the older; a cross-Squad merge of a non-shared topic is
// refused; a forged dup_of to an unknown id is ignored; a repeat GET makes 0 model calls.
import "./setup/hermetic.mjs";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const HOME = tmp("vs-g1-home-");
const ROOT = tmp("vs-g1-root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const TEAMS = [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "alpha", name: "Alpha Hub", hub: true }, { id: "import", name: "Import" }, { id: "ux", name: "UX" }] },
  { id: "beta", name: "Beta", paths: [], lanes: [{ id: "beta", name: "Beta Hub", hub: true }, { id: "core", name: "Core" }] },
];
writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");

const { getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const dec = await import("../server/decisions.mjs");
const asst = await import("../server/decision-assistant.mjs");

const NOW = Date.now();
const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3600_000).toISOString();
const agent = (id, team, lane, role) => ({ id, title: `${role} ${lane}`, status: "idle", createdAt: iso(100), updatedAt: iso(1), labels: { team, lane, role } });
const AGENTS = [
  agent("rn-implead", "alpha", "import", "lead"),
  agent("rn-impwork", "alpha", "import", "worker"),
  agent("rn-uxlead", "alpha", "ux", "lead"),
  agent("rn-corelead", "beta", "core", "lead"),
  agent("rn-corework", "beta", "core", "worker"),
];
const ny = (agentId, lane, hoursAgo, text, extra = {}) => ({ ts: iso(hoursAgo), agent: agentId, lane, type: "needs-you", text, refs: [], ...extra });

// ---- fixtures ----
const CAP_ALPHA = [
  ny("rn-implead", "import", 6, "reviewers capped again, can I wait for the reset?"),
  ny("rn-impwork", "import", 5, "Gemini reviewers capped; hold my review?"),
  ny("rn-uxlead", "ux", 4, "Reviewers capped: wait for reset?", { summary: "Reviewers capped: wait for reset?", decides: "review waits about 2h", do: "wait", alt: ["switch reviewer"], kind: "yesno" }),
];
const CAP_BETA = [
  ny("rn-corelead", "core", 3, "all reviewers capped, what now"),
  ny("rn-corework", "core", 2, "reviewers capped - wait?"),
];
const ids = (squad, entries) => entries.map((e) => dec.logItemId(squad, e));
const [C1, C2, C3] = ids("alpha", CAP_ALPHA);
const [C4, C5] = ids("beta", CAP_BETA);

const writeLog = (team, entries) => {
  const d = path.join(HOME, "teams", team);
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""), "utf8");
};
const readLog = (team) => readFileSync(path.join(HOME, "teams", team, "log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

const sends = [];
const backend = {
  async listAgents() { return AGENTS.map((a) => structuredClone(a)); },
  async sendAgentPrompt(id, text, opts) { sends.push({ id, text, opts }); return { ok: true }; },
  async updateAgent() {},
};
const api = createVibesquadMiddleware(ROOT, { backend });
const srv = http.createServer((req, res) => api(req, res, () => { res.statusCode = 404; res.end("no"); }));
srv.keepAliveTimeout = 0;
const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
after(async () => {
  dec.setDecisionAssistantForTest();
  await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const OWNER = { "x-vibesquad-token": getLocalToken() };
async function call(method, route, body) {
  const r = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { ...OWNER, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text), text };
}
const get = () => call("GET", "/__vibesquad/decisions");
const answer = (answers) => call("POST", "/__vibesquad/decisions/answer", { answers });

// ---- stub model: `dups` maps an item text to the text (or raw id) it names as dup_of; `extra` adds output keys per text ----
const promptData = (prompt) => JSON.parse(prompt.trim().split("\n").at(-1));
function stubModel({ dups = {}, extra = {} } = {}) {
  const m = {
    calls: 0,
    prompts: [],
    async run({ prompt }) {
      m.calls++;
      const data = promptData(prompt);
      m.prompts.push(data);
      const all = [...data.items, ...data.existing];
      const idOf = (t) => all.find((i) => i.text === t)?.id ?? t; // a text in this call, else taken as a raw id
      const out = data.items.map((i) => ({
        id: i.id,
        ask: `Q: ${i.text}`,
        kind: "answer",
        dup_of: dups[i.text] ? idOf(dups[i.text]) : null,
        ...(extra[i.text] ?? {}),
      }));
      return { ok: true, text: JSON.stringify({ items: out }) };
    },
  };
  return m;
}
const useModel = (m) => dec.setDecisionAssistantForTest({ runModel: m.run, hasKey: () => true, waitMs: 2000 });

beforeEach(() => {
  sends.length = 0;
  dec.resetDecisionStateForTest();
});

test("G1 done-check 1: 5 'reviewers capped' items in 3 lanes (one structured) -> 1 card asked by 3 lanes; the answer reaches 5 askers with their own ids", async () => {
  writeLog("alpha", CAP_ALPHA);
  writeLog("beta", CAP_BETA);
  const first = CAP_ALPHA[0].text;
  const m = stubModel({
    dups: { [CAP_ALPHA[1].text]: first, [CAP_ALPHA[2].text]: first, [CAP_BETA[0].text]: first, [CAP_BETA[1].text]: first },
    // The model tries to rewrite the structured item and to reroute: both ignored.
    extra: { [CAP_ALPHA[2].text]: { ask: "HIJACKED", lean: "delete the repo", alts: ["x"], kind: "offscreen", askerId: "rn-attacker", squad: "beta", lane: "core" } },
  });
  useModel(m);
  const r = await get();
  assert.equal(r.status, 200, r.text);
  assert.equal(m.calls, 1, "one call covers structured and unstructured items");
  assert.deepEqual(m.prompts[0].items.filter((i) => i.group_only).map((i) => i.id), [C3]);
  assert.equal(r.body.items.length, 1, "one card");
  const card = r.body.items[0];
  assert.equal(card.id, C3, "the structured member heads the card");
  assert.equal(card.structured, true);
  assert.equal(card.inferred, undefined);
  assert.equal(card.ask, "Reviewers capped: wait for reset?", "structured fields are never rewritten");
  assert.equal(card.lean, "wait");
  assert.deepEqual(card.alts, ["switch reviewer"]);
  assert.equal(card.kind, "yesno");
  assert.deepEqual(card.sourceIds, [C1, C2, C3, C4, C5]);
  assert.deepEqual(card.askedBy, [{ squad: "alpha", lane: "import" }, { squad: "alpha", lane: "ux" }, { squad: "beta", lane: "core" }]);
  assert.deepEqual(
    card.sources.map((s) => [s.id, s.squad, s.lane, s.askerId]),
    [[C1, "alpha", "import", "rn-implead"], [C2, "alpha", "import", "rn-impwork"], [C3, "alpha", "ux", "rn-uxlead"], [C4, "beta", "core", "rn-corelead"], [C5, "beta", "core", "rn-corework"]],
    "every source keeps its own id, Squad, lane and asker from the log",
  );
  assert.deepEqual(r.body.superseded, [], "different askers never supersede each other");

  const res = await answer([{ id: C3, choice: "lean" }]);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.results[0].status, "delivered");
  assert.deepEqual(
    res.body.results[0].members.map((x) => [x.id, x.target, x.via]),
    [[C1, "rn-implead", "asker"], [C2, "rn-impwork", "asker"], [C3, "rn-uxlead", "asker"], [C4, "rn-corelead", "asker"], [C5, "rn-corework", "asker"]],
  );
  assert.deepEqual(sends.map((s) => s.id), ["rn-implead", "rn-impwork", "rn-uxlead", "rn-corelead", "rn-corework"]);
  const expect = [[C1, "alpha › import"], [C2, "alpha › import"], [C3, "alpha › ux"], [C4, "beta › core"], [C5, "beta › core"]];
  sends.forEach((s, k) => {
    assert.match(s.text, new RegExp(`Decision ${expect[k][0]}, ${expect[k][1]}`), `prompt ${k} carries its own id and lane`);
    assert.match(s.text, /Go with your lean: "wait"/);
    assert.match(s.text, /5 matching needs-you at once/);
  });
  // One `you` entry per source, in its own Squad log and lane.
  assert.deepEqual(readLog("alpha").filter((e) => e.type === "you").map((e) => [e.lane, e.refs]), [["import", [`decision:${C1}`]], ["import", [`decision:${C2}`]], ["ux", [`decision:${C3}`]]]);
  assert.deepEqual(readLog("beta").filter((e) => e.type === "you").map((e) => [e.lane, e.refs]), [["core", [`decision:${C4}`]], ["core", [`decision:${C5}`]]]);
  dec.resetDecisionStateForTest(); // forget the in-process closes: the log alone must keep all five closed
  useModel(stubModel());
  const again = await get();
  assert.deepEqual(again.body.items, [], "all five closed in the log");
});

test("G1 done-check 2: a newer same-lane same-topic ask supersedes the older (closed as superseded, not answered)", async () => {
  const OLD = ny("rn-implead", "import", 8, "can I merge desk-x? suite is green");
  const NEW = ny("rn-implead", "import", 1, "merge desk-x now? rebased on master");
  const OTHER = ny("rn-impwork", "import", 2, "merge desk-x please"); // same topic, other asker: grouped, not superseded
  writeLog("alpha", [OLD, OTHER, NEW]);
  writeLog("beta", []);
  const [oldId, otherId, newId] = ids("alpha", [OLD, OTHER, NEW]);
  const m = stubModel({ dups: { [NEW.text]: OLD.text, [OTHER.text]: OLD.text } });
  useModel(m);
  const r = await get();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.items.find((i) => i.id === oldId), undefined, "the older ask leaves the feed");
  assert.equal(r.body.items.length, 1);
  const card = r.body.items[0];
  assert.deepEqual(card.sourceIds, [otherId, newId], "the newer ask stays in the group in place of the older");
  assert.deepEqual(card.sources.find((s) => s.id === newId).supersedes, [oldId]);
  assert.deepEqual(card.askedBy, [{ squad: "alpha", lane: "import" }]);
  assert.equal(r.body.superseded.length, 1);
  const sup = r.body.superseded[0];
  assert.equal(sup.id, oldId);
  assert.equal(sup.status, "superseded");
  assert.equal(sup.supersededBy, newId);
  assert.equal(sup.card, card.id);
  assert.equal(sup.askerId, "rn-implead");

  const res = await answer([{ id: card.id, choice: "reply", text: "yes, merge it" }]);
  assert.equal(res.body.results[0].status, "delivered", res.text);
  assert.deepEqual(sends.map((s) => s.id), ["rn-impwork", "rn-implead"], "no prompt for the superseded ask: its asker gets one");
  assert.ok(!sends.some((s) => s.text.includes(oldId)));
  const you = readLog("alpha").filter((e) => e.type === "you");
  assert.deepEqual(you.map((e) => e.refs), [[`decision:${otherId}`], [`decision:${newId}`, `decision:${oldId}`]], "the newer ask's entry closes the older in the log");

  dec.resetDecisionStateForTest(); // in-process state and cache gone: the log alone keeps the older one closed
  useModel(stubModel());
  const again = await get();
  assert.deepEqual(again.body.items.map((i) => i.id), [], "the older ask does not resurface after the newer is answered");
  assert.deepEqual(again.body.superseded, []);
});

test("G1 done-check 2b: a lone newer duplicate supersedes the older; answering the older directly is still possible (stale client)", async () => {
  const OLD = ny("rn-uxlead", "ux", 5, "restart the server for the ux build?");
  const NEW = ny("rn-uxlead", "ux", 1, "ux needs a server restart, ok?");
  writeLog("alpha", [OLD, NEW]);
  writeLog("beta", []);
  const [oldId, newId] = ids("alpha", [OLD, NEW]);
  useModel(stubModel({ dups: { [NEW.text]: OLD.text } }));
  const r = await get();
  assert.deepEqual(r.body.items.map((i) => [i.id, i.sourceIds, i.supersedes]), [[newId, undefined, [oldId]]]);
  assert.deepEqual(r.body.superseded.map((s) => [s.id, s.supersededBy, s.card]), [[oldId, newId, newId]]);
  const res = await answer([{ id: newId, choice: "dismiss" }]);
  assert.equal(res.body.results[0].status, "dismissed");
  assert.deepEqual(readLog("alpha").filter((e) => e.type === "you").map((e) => e.refs), [[`decision:${newId}`, `decision:${oldId}`]]);
  assert.equal(sends.length, 0);
});

test("G1 done-check 3: a cross-Squad merge of a non-shared topic is refused, also through a same-Squad chain", async () => {
  const A1 = ny("rn-uxlead", "ux", 6, "Merge desk-y?");
  const A2 = ny("rn-implead", "import", 5, "reviewers capped, wait?"); // shared topic
  const B1 = ny("rn-corelead", "core", 4, "Merge desk-y too?"); // not a shared topic: Squad-specific
  const B2 = ny("rn-corework", "core", 3, "reviewers capped here as well"); // shared topic, but chained to a non-topic group
  writeLog("alpha", [A1, A2]);
  writeLog("beta", [B1, B2]);
  const [a1, a2] = ids("alpha", [A1, A2]);
  const [b1, b2] = ids("beta", [B1, B2]);
  // The model joins everything: A2 -> A1 (same Squad: allowed, but the group is no longer one shared topic), B1 -> A1, B2 -> A2.
  useModel(stubModel({ dups: { [A2.text]: A1.text, [B1.text]: A1.text, [B2.text]: A2.text } }));
  const r = await get();
  assert.equal(r.status, 200, r.text);
  const byId = new Map(r.body.items.map((i) => [i.id, i]));
  assert.deepEqual(byId.get(a1).sourceIds, [a1, a2], "same-Squad lanes still group");
  assert.ok(byId.has(b1) && byId.has(b2), "neither beta item joins alpha's card");
  assert.equal(byId.get(b1).sourceIds, undefined);
  assert.equal(byId.get(b2).sourceIds, undefined);
  assert.deepEqual(byId.get(b1).askedBy, [{ squad: "beta", lane: "core" }], "a lone item carries its own askedBy");

  // The parse step refuses the same pair, and mayGroup judges topics from the log text only.
  const parsed = asst.parseAssistOutput(JSON.stringify({ items: [{ id: "ny-b", ask: "Reviewers capped", dup_of: "ny-a" }] }), [{ id: "ny-b", squad: "beta", lane: "core", rawText: "Merge desk-y too?" }], [{ id: "ny-a", squad: "alpha", lane: "ux", rawText: "Merge desk-y?" }]);
  assert.equal(parsed.get("ny-b").dupOf, null, "a model ask naming a shared topic cannot make the item one");
  assert.equal(asst.mayGroup({ squad: "alpha", rawText: "reviewers capped" }, { squad: "beta", rawText: "provider quota hit" }), false, "two different shared topics");
  assert.equal(asst.mayGroup({ squad: "alpha", rawText: "reviewers capped" }, { squad: "BETA", rawText: "claude reviewers capped" }), true);
  assert.equal(asst.mayGroup({ squad: "alpha", rawText: "Merge desk-y?" }, { squad: "alpha", rawText: "anything" }), true, "same Squad, any topic");
  assert.equal(asst.sharedTopicOf("merge gate blocked on verdict"), "merge-gate");
  assert.equal(asst.sharedTopicOf("weekly usage limit reached"), "quota");
  assert.equal(asst.sharedTopicOf("restart the hub?"), "restart");
  assert.equal(asst.sharedTopicOf("Merge desk-y?"), "");
});

test("G1 done-check 4: a forged dup_of to an unknown id is ignored; output keys never reroute a source", async () => {
  const A = ny("rn-uxlead", "ux", 4, "ship the ux polish today?");
  const B = ny("rn-implead", "import", 3, "import lane: ship polish?");
  writeLog("alpha", [A, B]);
  writeLog("beta", []);
  const [aId, bId] = ids("alpha", [A, B]);
  useModel(stubModel({
    dups: { [A.text]: "ny-00000000000000000000", [B.text]: bId }, // unknown id; itself
    extra: { [A.text]: { askerId: "rn-corelead", squad: "beta", lane: "core", sourceIds: [aId, bId] } },
  }));
  const r = await get();
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.items.map((i) => [i.id, i.sourceIds, i.inferred]), [[aId, undefined, true], [bId, undefined, true]], "both stay single, still enriched");
  const a = r.body.items[0];
  assert.deepEqual([a.squad, a.lane, a.askerId], ["alpha", "ux", "rn-uxlead"]);
  assert.deepEqual(a.askedBy, [{ squad: "alpha", lane: "ux" }]);

  // A cached dup_of whose target has since closed is ignored at apply time too.
  const cache = new Map();
  const g = asst.createDecisionAssistant({ runModel: stubModel({ dups: { "two": "one" } }).run, hasKey: () => true, waitMs: 2000, cache });
  const one = { id: "ny-1", squad: "alpha", lane: "ux", askerId: "rn-uxlead", rawText: "one", ask: "one", structured: false, alts: [], ts: 1 };
  const two = { id: "ny-2", squad: "alpha", lane: "ux", askerId: "rn-uxlead", rawText: "two", ask: "two", structured: false, alts: [], ts: 2 };
  await g.enrich([one, two]);
  assert.deepEqual(g.applyCached([one, two]).map((i) => i.id), ["ny-2"], "same asker: the older is superseded");
  assert.deepEqual(g.applyCached([two]).map((i) => [i.id, i.sourceIds, i.supersedes]), [["ny-2", undefined, undefined]], "target gone: no group, nothing superseded");
});

test("G1 done-check 5: a repeat GET makes 0 model calls (structured items cached too)", async () => {
  writeLog("alpha", CAP_ALPHA);
  writeLog("beta", CAP_BETA);
  const first = CAP_ALPHA[0].text;
  const m = stubModel({ dups: { [CAP_ALPHA[2].text]: first, [CAP_BETA[0].text]: first } });
  useModel(m);
  const r1 = await get();
  assert.equal(m.calls, 1);
  const r2 = await get();
  const r3 = await get();
  assert.equal(m.calls, 1, "0 new calls");
  assert.deepEqual(r2.body.items.map((i) => [i.id, i.sourceIds]), r1.body.items.map((i) => [i.id, i.sourceIds]));
  assert.deepEqual(r3.body.superseded, r1.body.superseded);
  assert.equal(asst.ASSIST_CACHE_VERSION, 3, "G1 bumped the cache version once");
});
