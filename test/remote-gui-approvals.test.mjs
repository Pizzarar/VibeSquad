// idea-1395 B4 (tierA-security): POST /__vibesquad/remote-gui/{request,poll,consume,cancel} through the real middleware
// (owner / agent gate, AGENT_WRITE_ALLOWLIST) with a stub runner backend; the owner's answer goes through the real
// POST /__vibesquad/decisions/answer. Store state lives in a temp file with an injectable clock.
import "./setup/hermetic.mjs";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const HOME = tmp("vs-gui-home-");
const ROOT = tmp("vs-gui-root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: [{ id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "alpha", name: "Hub", hub: true }, { id: "for", name: "Forge" }] }] }), "utf8");

const { getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const dec = await import("../server/decisions.mjs");
const gui = await import("../server/remote-gui-approvals.mjs");

const who = {
  "tok-plan": { id: "rn-plan", role: "lead", modeId: "plan", team: "alpha", lane: "for" },
  "tok-buddy": { id: "rn-buddy", role: "brainstorm", team: "alpha", lane: "for" },
  "tok-hub": { id: "rn-hub", role: "lead", team: "alpha", lane: "alpha" },
  "tok-w1": { id: "rn-w1", role: "worker", profile: "Implement", team: "alpha", lane: "for" },
  "tok-w2": { id: "rn-w2", role: "worker", profile: "Implement", team: "alpha", lane: "for" },
  "tok-lead": { id: "rn-lead", role: "lead", team: "alpha", lane: "for" },
  "tok-dig": { id: "rn-dig", role: "worker", team: "alpha", lane: "for", digest: true },
};
const sends = [];
const backend = {
  async listAgents() {
    return Object.values(who).map((w) => ({ id: w.id, title: w.id, status: "idle", createdAt: new Date().toISOString(), labels: { team: w.team, lane: w.lane, role: w.role } }));
  },
  async sendAgentPrompt(id, text) { sends.push({ id, text }); return { ok: true }; },
  async updateAgent() {},
  async verifyAgent({ id, token }) {
    const w = who[token];
    if (!w || w.id !== id) throw Object.assign(new Error("bad"), { status: 403 });
    return { ...w };
  },
};
const api = createVibesquadMiddleware(ROOT, { backend, verifyAgent: (c) => backend.verifyAgent(c) });
const srv = http.createServer((req, res) => api(req, res, () => { res.statusCode = 404; res.end("no"); }));
srv.keepAliveTimeout = 0;
const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
after(async () => {
  await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const OWNER = { "x-vibesquad-token": getLocalToken() };
const AG = (tok) => ({ "x-vs-agent-id": who[tok]?.id ?? "rn-nobody", "x-vs-agent-token": tok });
async function call(headers, method, route, body) {
  const r = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json };
}
const G = (action) => `/__vibesquad/remote-gui/${action}`;
const RUN = { host: "winbox", argv: ["notepad.exe", "--token=supersecretvalue99"], timeoutSec: 30, screenshotSec: 10 };
const answer = (headers, id, choice) => call(headers, "POST", "/__vibesquad/decisions/answer", { answers: [{ id, choice }] });

let clock = Date.now();
let storeFile;
beforeEach(() => {
  clock = Date.now();
  storeFile = path.join(tmp("vs-gui-store-"), "approvals.json");
  gui.resetGuiApprovalsForTest({ file: storeFile, now: () => clock });
  dec.resetDecisionStateForTest();
});

const request = async (tok = "tok-w1", run = RUN) => {
  const r = await call(AG(tok), "POST", G("request"), run);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const status = async (rid, tok = "tok-w1") => (await call(AG(tok), "POST", G("poll"), { id: rid })).body?.status;

test("auth: owner, unknown, bad token and digest callers are refused; GET is not an open read", async () => {
  assert.equal((await call(OWNER, "POST", G("request"), RUN)).status, 403);
  assert.equal((await call({}, "POST", G("request"), RUN)).status, 403);
  assert.equal((await call({ "x-vs-agent-id": "rn-w1", "x-vs-agent-token": "wrong" }, "POST", G("request"), RUN)).status, 403);
  assert.equal((await call(AG("tok-dig"), "POST", G("request"), RUN)).status, 403);
  assert.notEqual((await call(AG("tok-w1"), "GET", G("poll"))).status, 200);
  assert.equal(gui.createGuiApprovalStore({ file: storeFile })._records().size, 0);
});

test("the card is built server-side: no lean, alts are [Yes, No], buttonOnly is set, and the command head is masked", async () => {
  const r = await request();
  assert.match(r.rid, /^gui-[0-9a-f]{16}$/);
  const items = (await call(OWNER, "GET", "/__vibesquad/decisions")).body.items;
  const card = items.find((i) => i.id === r.id);
  assert.ok(card, "card on the Decision Desk");
  assert.equal(card.lean, "");
  assert.deepEqual(card.alts, [gui.GUI_YES, gui.GUI_NO]);
  assert.equal(card.buttonOnly, true);
  assert.equal(card.kind, "yesno");
  assert.match(card.ask, /Launch 'notepad\.exe .*' on your winbox screen for 30s, screenshot at 10s\? from rn-w1 \(worker @for\)/);
  assert.doesNotMatch(JSON.stringify(card), /supersecretvalue99/);
  assert.equal(card.asker.id, "rn-w1");
});

test("an agent cannot answer (self-approve) its own card", async () => {
  const r = await request();
  assert.equal((await answer(AG("tok-w1"), r.id, "alt:0")).status, 403);
  assert.equal((await answer(AG("tok-lead"), r.id, "alt:0")).status, 403);
  assert.equal(await status(r.rid), "pending");
});

test("lean is rejected without deciding; alt:1 (No) / not / dismiss all deny; only an explicit Yes (alt:0) approves", async () => {
  const rLean = await request();
  const aLean = await answer(OWNER, rLean.id, "lean");
  assert.equal(aLean.status, 200, JSON.stringify(aLean.body));
  assert.equal(aLean.body.results?.[0]?.status, "rejected");
  assert.equal(await status(rLean.rid), "pending", "lean never approves or silently declines a no-lean gui card");
  assert.equal((await call(AG("tok-w1"), "POST", G("cancel"), { id: rLean.rid })).body.status, "cancelled");
  dec.resetDecisionStateForTest();

  for (const choice of ["alt:1", "not", "dismiss"]) {
    const r = await request();
    const a = await answer(OWNER, r.id, choice);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(await status(r.rid), "denied", choice);
    dec.resetDecisionStateForTest();
  }
  const r = await request();
  assert.equal((await answer(OWNER, r.id, "alt:0")).status, 200);
  assert.equal(await status(r.rid), "approved");
});

test("single use: consume once, then 409; a cancel after consume changes nothing", async () => {
  const r = await request();
  await answer(OWNER, r.id, "alt:0");
  const c1 = await call(AG("tok-w1"), "POST", G("consume"), { id: r.rid, ...RUN });
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  const c2 = await call(AG("tok-w1"), "POST", G("consume"), { id: r.rid, ...RUN });
  assert.equal(c2.status, 409);
  assert.equal((await call(AG("tok-w1"), "POST", G("cancel"), { id: r.rid })).body.status, "consumed");
  // persisted: a restarted server (a new store on the same file) still knows it was used
  const again = gui.resetGuiApprovalsForTest({ file: storeFile, now: () => clock });
  assert.equal([...again._records().values()][0].status, "consumed");
  assert.equal((await call(AG("tok-w1"), "POST", G("consume"), { id: r.rid, ...RUN })).status, 409);
});

test("binding: a different host / argv / timeout / screenshot gets 409 and voids the approval", async () => {
  for (const diff of [{ host: "otherhost" }, { argv: ["calc.exe"] }, { timeoutSec: 31 }, { screenshotSec: 0 }]) {
    const r = await request();
    await answer(OWNER, r.id, "alt:0");
    const bad = await call(AG("tok-w1"), "POST", G("consume"), { id: r.rid, ...RUN, ...diff });
    assert.equal(bad.status, 409, JSON.stringify(diff));
    assert.equal(await status(r.rid), "voided");
    assert.equal((await call(AG("tok-w1"), "POST", G("consume"), { id: r.rid, ...RUN })).status, 409);
    dec.resetDecisionStateForTest();
  }
});

test("another agent cannot poll, consume or cancel someone else's approval", async () => {
  const r = await request();
  await answer(OWNER, r.id, "alt:0");
  assert.equal((await call(AG("tok-w2"), "POST", G("poll"), { id: r.rid })).status, 404);
  assert.equal((await call(AG("tok-w2"), "POST", G("consume"), { id: r.rid, ...RUN })).status, 404);
  assert.equal((await call(AG("tok-w2"), "POST", G("cancel"), { id: r.rid })).status, 404);
  assert.equal(await status(r.rid), "approved");
});

test("expiry: 30 min after the card, pending and approved both expire; a late Yes does not approve", async () => {
  const r1 = await request();
  await answer(OWNER, r1.id, "alt:0");
  clock += gui.GUI_APPROVAL_TTL_MS + 1;
  assert.equal(await status(r1.rid), "expired");
  assert.equal((await call(AG("tok-w1"), "POST", G("consume"), { id: r1.rid, ...RUN })).status, 409);
  dec.resetDecisionStateForTest();
  const r2 = await request();
  clock += gui.GUI_APPROVAL_TTL_MS + 1;
  await answer(OWNER, r2.id, "alt:0");
  assert.equal(await status(r2.rid), "expired");
});

test("rate limit: one open card per agent (429), free again after cancel; 10 open in total", async () => {
  const r = await request();
  assert.equal((await call(AG("tok-w1"), "POST", G("request"), RUN)).status, 429);
  assert.equal((await call(AG("tok-w1"), "POST", G("cancel"), { id: r.rid })).body.status, "cancelled");
  await request();
  // total cap: fill the store directly with other agents' open cards
  const store = gui.resetGuiApprovalsForTest({ file: storeFile, now: () => clock });
  for (let i = 0; i < gui.GUI_MAX_OPEN_TOTAL; i++) {
    store._records().set(`ny-fake${i}`, { id: `ny-fake${i}`, rid: `gui-${String(i).padStart(16, "0")}`, agentId: `rn-x${i}`, status: "pending", createdAt: clock, expiresAt: clock + 60_000 });
  }
  const over = await call(AG("tok-w2"), "POST", G("request"), RUN);
  assert.equal(over.status, 429);
  assert.match(over.body.error, /too many/);
});

test("validation: bad host, empty argv, control chars, oversized argv and timeout are 400", async () => {
  for (const body of [
    { ...RUN, host: "bad host" },
    { ...RUN, argv: [] },
    { ...RUN, argv: ["a\nb"] },
    { ...RUN, argv: ["x".repeat(8101)] },
    { ...RUN, timeoutSec: 0 },
    { ...RUN, screenshotSec: 99 },
  ]) {
    assert.equal((await call(AG("tok-w1"), "POST", G("request"), body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
});

test("listener guard: a grouped, inferred or other-asker Yes is a no", () => {
  const store = gui.resetGuiApprovalsForTest({ file: storeFile, now: () => clock });
  const mk = (n) => {
    const rec = { id: `ny-g${n}`, rid: `gui-${String(n).padStart(16, "0")}`, agentId: "rn-w1", status: "pending", createdAt: clock, expiresAt: clock + 60_000 };
    store._records().set(rec.id, rec);
    return rec;
  };
  const yes = { choice: "alt", altIndex: 0, alts: [gui.GUI_YES], inferred: false, groupSize: 1, askerId: "rn-w1" };
  const cases = [{ groupSize: 2 }, { inferred: true }, { askerId: "rn-w2" }, { alts: ["Yes"] }, { altIndex: 1 }];
  cases.forEach((c, n) => {
    const rec = mk(n);
    store.onAnswer({ ...yes, ...c, id: rec.id });
    assert.equal(rec.status, "denied", JSON.stringify(c));
  });
  const ok = mk(9);
  store.onAnswer({ ...yes, id: ok.id });
  assert.equal(ok.status, "approved");
});

test("a grouped answer never approves a gui card, even when the other source was already answered in the same batch", async () => {
  const r1 = await request("tok-w1");
  const r2 = await request("tok-w2");
  // A fake Assistant that groups the two cards under r1's id (the D3 head shape). The real one only groups inferred items.
  dec.setDecisionAssistantForTest({
    enrich: async (items) => items,
    applyCached: (items) => {
      if (!items.some((i) => i.id === r1.id) || !items.some((i) => i.id === r2.id)) return items;
      return items.filter((i) => i.id !== r2.id).map((i) => (i.id === r1.id ? { ...i, sourceIds: [r1.id, r2.id] } : i));
    },
    reset() {},
  });
  try {
    // r2 first (closes it), then the group head: only r1 is still claimable, but the group is still 2.
    const a = await call(OWNER, "POST", "/__vibesquad/decisions/answer", { answers: [{ id: r2.id, choice: "alt:0" }, { id: r1.id, choice: "alt:0" }] });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(await status(r1.rid, "tok-w1"), "denied");
  } finally {
    dec.setDecisionAssistantForTest();
  }
});

test("restricted callers cannot open GUI cards while coordinators retain needs-you", async () => {
  assert.equal((await call(AG("tok-plan"), "POST", G("request"), RUN)).status, 403);
  for (const tok of ["tok-lead", "tok-buddy", "tok-hub"]) assert.ok((await request(tok)).rid);
});
