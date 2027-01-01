// Cross-Squad idea card move (`vs inbox move` + POST /__vibesquad/inbox/move):
// Tests allowed callers (owner, live Overlord of card's Squad), refused callers through the real middleware
// (lane lead, Buddy, worker, former Overlord, third-Squad Overlord, forged env/body), target Squad resolution,
// full field/text/attachment/evidence preservation, crash-safe retry idempotency, concurrent moves, dry-run,
// no dispatch/side-effects, and that ordinary cross-Squad inbox add stays 403.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p = "vs-inbox-move-") => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const ADMIN = "adm1n-move-tok";
const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");

const HOME = tmp("vs-move-home-");
const ROOT = tmp("vs-move-root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_PROFILES_PATH = path.join(HOME, "profiles.json");
writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ profiles: [] }));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VS_AGENT_ID;
delete process.env.PASEO_AGENT_ID;
delete process.env.VS_AGENT_TOKEN;

const { Runner } = await import("../runner/runner.mjs");
const { createServer: createRunnerServer, writeDiscovery } = await import("../runner/server.mjs");
const { RunnerClient } = await import("../server/backend/runner-client.mjs");
const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { addInboxCards, attachInboxMedia, getInboxMediaDir, readInboxCards, triageInboxCards, writeInboxCards } = await import("../server/inbox.mjs");
const { moveInboxCard } = await import("../server/inbox-move.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");

const TEAMS = [
  { id: "sq", name: "Squad Alpha", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "art", name: "Art" }] },
  { id: "quiet", name: "Quiet Squad", paths: [], lanes: [{ id: "quiet", name: "Quiet Hub", hub: true }, { id: "q-main", name: "Main" }] },
  { id: "third", name: "Third Squad", paths: [], lanes: [{ id: "third", name: "Third Hub", hub: true }, { id: "t-main", name: "Main" }] },
  { id: "dup-a", name: "Shared Name", paths: [], lanes: [{ id: "dup-a", name: "Hub", hub: true }] },
  { id: "dup-b", name: "Shared Name", paths: [], lanes: [{ id: "dup-b", name: "Hub", hub: true }] },
];
writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");

let adapterSends = 0;
let adapterStarts = 0;
function fakeAdapter() {
  return {
    canPark: true,
    start({ id, emit }) {
      adapterStarts += 1;
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return {
        pid: 5100,
        ready: Promise.resolve(),
        send(text) {
          adapterSends += 1;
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
const mk = (meta) => runner.create({ provider: "claude", cwd: ROOT, meta });

const ids = {
  overlord: mk({ team: "sq", lane: "sq", role: "lead", title: "Alpha Overlord", labels: {} }),
  formerOldOverlord: mk({ team: "sq", lane: "sq", role: "lead", title: "(old) Alpha Overlord", labels: {} }),
  formerRoleOverlord: mk({ team: "sq", lane: "sq", role: "former-lead", title: "Former Overlord", labels: {} }),
  laneLead: mk({ team: "sq", lane: "art", role: "lead", title: "Art Lead", labels: {} }),
  buddy: mk({ team: "sq", lane: "art", role: "brainstorm", title: "Art Buddy", labels: {} }),
  worker: mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", title: "Art Worker", labels: {} }),
  thirdOverlord: mk({ team: "third", lane: "third", role: "lead", title: "Third Overlord", labels: {} }),
  linkedAgent: mk({ team: "sq", lane: "art", role: "brainstorm", title: "Topic Buddy", labels: { "vs.inbox-card-id": "idea-linked-label" } }),
  topicAgent: mk({ team: "sq", lane: "art", role: "worker", title: "Topic Worker", labels: {} }),
};
// Note: Squad "quiet" deliberately has NO live agents at all!

const runnerSrv = createRunnerServer(runner, { token: ADMIN, hash: "h" });
runnerSrv.keepAliveTimeout = 0;
const runnerPort = await listen(runnerSrv);
writeDiscovery(runnerHome, { port: runnerPort, token: ADMIN });

const backend = new RunnerBackend({ client: new RunnerClient({ home: runnerHome, env: {} }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
const api = createVibesquadMiddleware(ROOT, { backend });
const vsSrv = http.createServer((req, res) => { api(req, res, () => { res.statusCode = 404; res.end("no"); }); });
vsSrv.keepAliveTimeout = 0;
const vsPort = await listen(vsSrv);
after(async () => { await close(vsSrv); await close(runnerSrv); runner.shutdown(); });

const OWNER_TOKEN = getLocalToken();
const ownerCookie = () => ({ cookie: `vs_local=${sha256Hex(`vs_local-cookie:${OWNER_TOKEN}`)}` });
const agentHeaders = (id, token = runner.tokensById.get(id)) => ({ "x-vs-agent-id": id, "x-vs-agent-token": token });
const hdr = (who) => (who === "header" ? { "x-vibesquad-token": OWNER_TOKEN } : who === "cookie" ? ownerCookie() : who === "none" ? {} : agentHeaders(who));

async function call(who, method, route, body) {
  const r = await fetch(`http://127.0.0.1:${vsPort}${route}`, {
    method,
    headers: { ...hdr(who), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: r.status, body: json, text };
}

function seed(cards) {
  writeInboxCards(cards, HOME);
}

// 1x1 valid PNG bytes
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

test("owner (header & cookie) and live Overlord can move a card to a Squad with no live agents; response leaks no other cards and starts nothing", async () => {
  const sendsBefore = adapterSends;
  const startsBefore = adapterStarts;
  const agentsBefore = (await backend.listAgents()).length;

  const longBody = [
    '- Leading bullet with "double quotes" and \'single quotes\'',
    "1. Numbered line with `backticks` and $vars",
    "",
    "Long paragraph: " + "x".repeat(5000),
  ].join("\n");

  seed([
    {
      id: "idea-10",
      text: longBody,
      title: "Complex card title",
      teamId: "sq",
      laneId: "art",
      scope: "art",
      status: "accepted",
      evidenceWaitAt: "2026-06-15T12:00:00.000Z",
      source: "brainstorm-dump",
      cardType: "bug",
      payload: { severity: "high", repro: "click button" },
      evidence: [{ id: "ev-1", uri: "file:///tmp/repro.png" }],
      mergedFromIds: ["idea-2"],
      createdAt: "2026-06-15T12:00:00.000Z",
      updatedAt: "2026-06-15T12:00:00.000Z",
    },
    {
      id: "idea-11",
      text: "Second card for cookie owner",
      title: "Cookie card",
      teamId: "sq",
      laneId: "art",
      scope: "UI",
      status: "parked",
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    },
    {
      id: "idea-12",
      text: "Third card for Overlord move",
      title: "Overlord card",
      teamId: "sq",
      laneId: "art",
      scope: "infra",
      status: "parked",
      createdAt: "2026-07-02T00:00:00.000Z",
      updatedAt: "2026-07-02T00:00:00.000Z",
    },
    {
      id: "idea-99",
      text: "Secret card already in Quiet Squad",
      title: "Quiet secret",
      teamId: "quiet",
      laneId: "q-main",
      scope: "other",
      status: "parked",
      createdAt: "2026-05-01T00:00:00.000Z",
      updatedAt: "2026-05-01T00:00:00.000Z",
    },
  ]);

  // 1. Owner via header, resolving target by case-insensitive Squad name ("quiet squad")
  const r1 = await call("header", "POST", "/__vibesquad/inbox/move", {
    cardId: "idea-10",
    toSquad: "quiet squad",
    reason: "belongs to quiet",
  });
  assert.equal(r1.status, 200, r1.text);
  assert.deepEqual(Object.keys(r1.body).sort(), ["dryRun", "newCardId", "ok", "oldCardId", "toSquad"]);
  assert.equal(r1.body.ok, true);
  assert.equal(r1.body.dryRun, false);
  assert.equal(r1.body.oldCardId, "idea-10");
  assert.deepEqual(r1.body.toSquad, { id: "quiet", name: "Quiet Squad" });
  assert.equal(r1.body.cards, undefined); // never leaks target Squad cards

  const cards1 = readInboxCards(HOME);
  const old10 = cards1.find((c) => c.id === "idea-10");
  const new10 = cards1.find((c) => c.id === r1.body.newCardId);
  assert.equal(old10.status, "archived");
  assert.equal(old10.evidenceWaitAt, undefined);
  assert.match(old10.summaryNote, new RegExp(r1.body.newCardId));
  assert.equal(old10.movedTo.cardId, r1.body.newCardId);
  assert.equal(old10.movedTo.teamId, "quiet");

  assert.equal(new10.teamId, "quiet");
  assert.equal(new10.laneId, "_unassigned");
  assert.equal(new10.status, "parked");
  assert.equal(new10.parkedAt, undefined);
  assert.equal(new10.evidenceWaitAt, undefined);
  assert.equal(new10.text, longBody); // quotes, newlines, bullets, long content unchanged
  assert.equal(new10.title, "Complex card title");
  assert.equal(new10.scope, "art");
  assert.equal(new10.cardType, "bug");
  assert.deepEqual(new10.payload, { severity: "high", repro: "click button" });
  assert.deepEqual(new10.evidence, [{ id: "ev-1", uri: "file:///tmp/repro.png" }]);
  assert.deepEqual(new10.mergedFromIds, ["idea-2"]);
  assert.equal(new10.createdAt, "2026-06-15T12:00:00.000Z");
  assert.equal(new10.movedFrom.cardId, "idea-10");
  assert.equal(new10.movedFrom.teamId, "sq");
  assert.equal(new10.movedFrom.movedBy, "owner");
  assert.equal(new10.movedFrom.reason, "belongs to quiet");
  assert.ok(Number.isFinite(Date.parse(new10.movedFrom.movedAt)));

  // 2. Owner via cookie
  const r2 = await call("cookie", "POST", "/__vibesquad/inbox/move", { cardId: "idea-11", toSquad: "quiet" });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.body.toSquad.id, "quiet");

  // 3. Live Overlord of card's Squad (sq -> quiet, where quiet has NO live agents)
  const r3 = await call(ids.overlord, "POST", "/__vibesquad/inbox/move", {
    cardId: "idea-12",
    toSquad: "QUIET",
    reason: "wrong Squad",
  });
  assert.equal(r3.status, 200, r3.text);
  assert.equal(r3.body.cards, undefined);
  const new12 = readInboxCards(HOME).find((c) => c.id === r3.body.newCardId);
  assert.equal(new12.movedFrom.movedBy, ids.overlord);
  assert.equal(new12.movedFrom.cardId, "idea-12");
  assert.equal(new12.teamId, "quiet");
  assert.equal(new12.laneId, "_unassigned");

  // No agents started, spawned, or messaged
  assert.equal(adapterSends, sendsBefore);
  assert.equal(adapterStarts, startsBefore);
  assert.equal((await backend.listAgents()).length, agentsBefore);
});

test("every refused caller gets 403 with a plain sentence through the real middleware, including forged body fields", async () => {
  seed([
    { id: "idea-20", text: "sq card", title: "sq card", teamId: "sq", laneId: "art", scope: "other", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  const forgedBody = {
    cardId: "idea-20",
    toSquad: "quiet",
    role: "lead",
    overlord: true,
    team: "sq",
    teamId: "sq",
    lane: "sq",
    callerId: ids.overlord,
    caller: { kind: "owner" },
  };

  const refusedCallers = [
    ["lane lead", ids.laneLead],
    ["Buddy", ids.buddy],
    ["worker", ids.worker],
    ["former Overlord ((old) title)", ids.formerOldOverlord],
    ["former Overlord (former-lead role)", ids.formerRoleOverlord],
    ["third-Squad Overlord", ids.thirdOverlord],
    ["unauthenticated", "none"],
  ];

  for (const [label, who] of refusedCallers) {
    const r = await call(who, "POST", "/__vibesquad/inbox/move", forgedBody);
    assert.equal(r.status, 403, `${label}: expected 403, got ${r.status} (${r.text})`);
    assert.notEqual(r.body?.ok, true, `${label}: must not succeed`);
    assert.ok(typeof r.body?.error === "string" && r.body.error.length > 10, `${label}: expected plain sentence error, got ${r.text}`);
  }

  // Card must remain untouched
  const cards = readInboxCards(HOME);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, "parked");
  assert.equal(cards[0].teamId, "sq");
});

test("ordinary cross-Squad POST /__vibesquad/inbox (add) is still refused with 403 even for Overlord", async () => {
  const r1 = await call(ids.overlord, "POST", "/__vibesquad/inbox", { ideas: ["sneaky"], teamId: "quiet" });
  assert.equal(r1.status, 403, r1.text);
  const r2 = await call(ids.laneLead, "POST", "/__vibesquad/inbox", { ideas: ["sneaky"], laneId: "q-main" });
  assert.equal(r2.status, 403, r2.text);
});

test("target Squad validation refuses unknown, ambiguous, and same Squad with clear candidates", async () => {
  seed([
    { id: "idea-30", text: "card", title: "card", teamId: "sq", laneId: "art", scope: "other", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  const unknown = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-30", toSquad: "nonexistent" });
  assert.equal(unknown.status, 400, unknown.text);
  assert.match(unknown.body.error, /unknown target Squad/i);
  assert.match(unknown.body.error, /quiet/);

  const ambiguous = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-30", toSquad: "shared name" });
  assert.equal(ambiguous.status, 400, ambiguous.text);
  assert.match(ambiguous.body.error, /ambiguous/i);
  assert.match(ambiguous.body.error, /dup-a/);
  assert.match(ambiguous.body.error, /dup-b/);

  const same = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-30", toSquad: "Squad Alpha" });
  assert.equal(same.status, 400, same.text);
  assert.match(same.body.error, /already in Squad/i);
});

test("card eligibility refuses archived, already moved, handed-off, dispatched, and live-agent-linked cards", async () => {
  seed([
    { id: "idea-40", text: "arch", title: "arch", teamId: "sq", laneId: "art", scope: "other", status: "archived", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "idea-41", text: "moved", title: "moved", teamId: "sq", laneId: "art", scope: "other", status: "archived", movedTo: { cardId: "idea-999", teamId: "quiet" }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "idea-42", text: "handoff", title: "handoff", teamId: "sq", laneId: "art", scope: "other", status: "handed-off", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "idea-43", text: "sent", title: "sent", teamId: "sq", laneId: "art", scope: "other", status: "parked", deliveredTo: ids.buddy, deliveredAt: "2026-01-02T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "idea-linked-label", text: "label linked", title: "label linked", teamId: "sq", laneId: "art", scope: "other", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "idea-44", text: "topic linked", title: "topic linked", teamId: "sq", laneId: "art", scope: "other", status: "parked", topicAgentId: ids.topicAgent, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  const cases = [
    ["idea-40", /archived/i],
    ["idea-41", /already moved/i],
    ["idea-42", /handed-off/i],
    ["idea-43", /dispatched/i],
    ["idea-linked-label", /linked to live agent/i],
    ["idea-44", /linked to live agent/i],
  ];

  for (const [cardId, rx] of cases) {
    const r = await call("header", "POST", "/__vibesquad/inbox/move", { cardId, toSquad: "quiet" });
    assert.equal(r.status, 409, `${cardId}: expected 409, got ${r.status} (${r.text})`);
    assert.match(r.body.error, rx, `${cardId}: unexpected error "${r.body.error}"`);
  }
});

test("attachments are copied to the new card's media folder and survive archiving the old card", async () => {
  seed([
    { id: "idea-50", text: "Card with screenshot", title: "Screenshot card", teamId: "sq", laneId: "art", scope: "UI", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);
  const attached = await attachInboxMedia({ cardId: "idea-50", mime: "image/png", bytes: TINY_PNG, baseHome: HOME });
  assert.equal(attached.ok, true);
  const oldPath = attached.attachment.path;
  assert.ok(existsSync(oldPath));

  const res = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-50", toSquad: "quiet" });
  assert.equal(res.status, 200, res.text);

  const cards = readInboxCards(HOME);
  const newCard = cards.find((c) => c.id === res.body.newCardId);
  assert.equal(newCard.attachments?.length, 1);
  const newPath = newCard.attachments[0].path;
  assert.notEqual(newPath, oldPath);
  assert.ok(newPath.startsWith(path.join(getInboxMediaDir(HOME), newCard.id)));
  assert.ok(existsSync(newPath), "copied attachment must exist on disk");
  assert.deepEqual(readFileSync(newPath), TINY_PNG);
  assert.ok(newCard.text.includes(newPath), "new card text should link the copied attachment path");
  assert.ok(!newCard.text.includes(oldPath), "new card text should not keep the deleted old attachment path");
  assert.ok(!existsSync(oldPath), "old card's attachment should be cleaned up when archived");
});

test("retry after failure between step 1 (create) and step 2 (archive) finishes cleanly with exactly one new card", async () => {
  seed([
    { id: "idea-60", text: "Crash safety test", title: "Crash test", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  // First attempt fails right after step 1 (new card written & confirmed, before step 2 archive)
  await assert.rejects(
    () => moveInboxCard(
      { cardId: "idea-60", toSquad: "quiet", reason: "crash test", baseHome: HOME },
      ROOT,
      {
        caller: { kind: "owner" },
        agents: [],
        afterCreate: async () => { throw new Error("simulated crash before archive"); },
      },
    ),
    /simulated crash before archive/,
  );

  // Crash between the two steps leaves BOTH cards, never none
  const midCards = readInboxCards(HOME);
  assert.equal(midCards.length, 2);
  const midOld = midCards.find((c) => c.id === "idea-60");
  const midNew = midCards.find((c) => c.movedFrom?.cardId === "idea-60");
  assert.equal(midOld.status, "parked");
  assert.ok(midNew, "new card must exist after step 1");

  // Retry finishes step 2 and never creates a second card
  const retry = await moveInboxCard(
    { cardId: "idea-60", toSquad: "quiet", reason: "crash test", baseHome: HOME },
    ROOT,
    { caller: { kind: "owner" }, agents: [] },
  );
  assert.equal(retry.ok, true);
  assert.equal(retry.newCardId, midNew.id);

  const finalCards = readInboxCards(HOME);
  assert.equal(finalCards.length, 2);
  assert.equal(finalCards.filter((c) => c.movedFrom?.cardId === "idea-60").length, 1);
  assert.equal(finalCards.find((c) => c.id === "idea-60").status, "archived");
});

test("two simultaneous moves of the same card produce exactly one new card", async () => {
  seed([
    { id: "idea-70", text: "Concurrent move test", title: "Race test", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  const [a, b] = await Promise.all([
    call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-70", toSquad: "quiet" }),
    call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-70", toSquad: "quiet" }),
  ]);

  const statuses = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(statuses, [200, 409], `expected one 200 and one 409, got ${JSON.stringify(statuses)}`);

  const cards = readInboxCards(HOME);
  assert.equal(cards.filter((c) => c.movedFrom?.cardId === "idea-70").length, 1);
  assert.equal(cards.find((c) => c.id === "idea-70").status, "archived");
});

test("CLI `vs inbox move`: --dry-run writes nothing, owner & Overlord move works, forged env vars are refused", async () => {
  seed([
    { id: "idea-80", text: "CLI move card", title: "CLI move", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  const baseEnv = {
    ...process.env,
    VIBESQUAD_HOME: HOME,
    VIBESQUAD_PORT: String(vsPort),
    VIBESQUAD_IGNORE_HOME_TEAMS: "1",
  };
  delete baseEnv.VS_AGENT_ID;
  delete baseEnv.PASEO_AGENT_ID;
  delete baseEnv.VS_AGENT_TOKEN;

  const runCli = (args, extraEnv = {}) => new Promise((resolveRun) => {
    const child = spawn(process.execPath, [CLI, "inbox", "move", ...args], {
      cwd: ROOT,
      env: { ...baseEnv, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (status) => resolveRun({ status, stdout, stderr }));
  });

  // Dry run writes nothing
  const dry = await runCli(["idea-80", "--to-squad", "Quiet Squad", "--reason", "check", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\[dry-run\].*idea-80.*quiet/i);
  assert.equal(readInboxCards(HOME).length, 1);
  assert.equal(readInboxCards(HOME)[0].status, "parked");

  // Worker with forged VS_ROLE=lead, VS_LANE=sq, VS_TEAM=sq is refused with 403
  const forgedWorker = await runCli(["idea-80", "--to-squad", "quiet"], {
    VS_AGENT_ID: ids.worker,
    VS_AGENT_TOKEN: runner.tokensById.get(ids.worker),
    VS_ROLE: "lead",
    VS_LANE: "sq",
    VS_TEAM: "sq",
  });
  assert.notEqual(forgedWorker.status, 0);
  assert.match(forgedWorker.stderr, /403/);
  assert.equal(readInboxCards(HOME).length, 1);

  // Live Overlord succeeds through CLI -> server
  const ov = await runCli(["idea-80", "--to-squad", "quiet", "--reason", "belongs there"], {
    VS_AGENT_ID: ids.overlord,
    VS_AGENT_TOKEN: runner.tokensById.get(ids.overlord),
  });
  assert.equal(ov.status, 0, ov.stderr);
  assert.match(ov.stdout, /moved idea-80 → idea-\d+ in Squad Quiet Squad \(quiet\)/);
  assert.equal(readInboxCards(HOME).find((c) => c.id === "idea-80").status, "archived");
});

test("M1: concurrent edit or dispatch between create and archive aborts with 409, rolls back new card, and preserves the edit", async () => {
  seed([
    { id: "idea-90", text: "Original text", title: "Original", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  // Simulate an edit landing between Step 1 (create) and Step 2 (locked recheck + archive)
  await assert.rejects(
    () => moveInboxCard(
      { cardId: "idea-90", toSquad: "quiet", baseHome: HOME },
      ROOT,
      {
        caller: { kind: "owner" },
        agents: [],
        afterCreate: async () => {
          triageInboxCards(
            { action: "update", cardId: "idea-90", patch: { text: "Edited while move was in flight" }, baseHome: HOME },
            ROOT,
          );
        },
      },
    ),
    (e) => e?.status === 409 && /modified while the move was in progress/i.test(e.message) && /Squad Alpha.*\(sq\)/.test(e.message),
  );

  // Old card is NOT archived, retains its edit, and the rolled-back new card is gone
  const afterConflict = readInboxCards(HOME);
  assert.equal(afterConflict.length, 1);
  assert.equal(afterConflict[0].id, "idea-90");
  assert.equal(afterConflict[0].status, "parked");
  assert.equal(afterConflict[0].text, "Edited while move was in flight");

  // Retry succeeds and carries the edited text
  const retry = await moveInboxCard(
    { cardId: "idea-90", toSquad: "quiet", baseHome: HOME },
    ROOT,
    { caller: { kind: "owner" }, agents: [] },
  );
  assert.equal(retry.ok, true);
  const moved = readInboxCards(HOME).find((c) => c.id === retry.newCardId);
  assert.equal(moved.text, "Edited while move was in flight");

  // Concurrent dispatch between Step 1 and Step 2 also aborts with 409 and rolls back
  seed([
    { id: "idea-91", text: "Will be dispatched", title: "Dispatch race", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);
  await assert.rejects(
    () => moveInboxCard(
      { cardId: "idea-91", toSquad: "quiet", baseHome: HOME },
      ROOT,
      {
        caller: { kind: "owner" },
        agents: [],
        afterCreate: async () => {
          const cur = readInboxCards(HOME);
          const target = cur.find((c) => c.id === "idea-91");
          target.deliveredTo = ids.buddy;
          target.deliveredAt = "2026-02-01T00:00:00.000Z";
          writeInboxCards(cur, HOME);
        },
      },
    ),
    (e) => e?.status === 409 && /dispatched/i.test(e.message),
  );
  const afterDispatchRace = readInboxCards(HOME);
  assert.equal(afterDispatchRace.length, 1);
  assert.equal(afterDispatchRace[0].status, "parked");
  assert.equal(afterDispatchRace[0].deliveredTo, ids.buddy);
});

test("M2: reserved move: requestId prefix is refused on inbox add so agents cannot block a future move", async () => {
  seed([
    { id: "idea-92", text: "Legit card", title: "Legit", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  const agentAttempt = await call(ids.worker, "POST", "/__vibesquad/inbox", {
    ideas: ["squat move prefix"],
    teamId: "sq",
    requestId: "move:idea-92",
  });
  assert.equal(agentAttempt.status, 400, agentAttempt.text);
  assert.match(agentAttempt.body.error, /reserved/i);

  const upperAttempt = await call("header", "POST", "/__vibesquad/inbox", {
    ideas: ["squat uppercase prefix"],
    teamId: "sq",
    requestId: "MOVE:idea-92",
  });
  assert.equal(upperAttempt.status, 400, upperAttempt.text);
  assert.match(upperAttempt.body.error, /reserved/i);

  assert.throws(
    () => addInboxCards({ ideas: ["direct"], teamId: "sq", requestId: "move:idea-92", baseHome: HOME }, ROOT),
    /reserved/i,
  );

  // Legitimate move of idea-92 still succeeds
  const moved = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-92", toSquad: "quiet" });
  assert.equal(moved.status, 200, moved.text);
});

test("L1: internal 500 errors are returned as HTTP 500 (not 400), while malformed JSON stays 400", async () => {
  const missingAtt = path.join(getInboxMediaDir(HOME), "idea-93", "missing.png");
  seed([
    {
      id: "idea-93",
      text: `Broken attachment\n\nScreenshot: ${missingAtt}`,
      title: "Missing media",
      teamId: "sq",
      laneId: "art",
      scope: "UI",
      status: "parked",
      attachments: [{ path: missingAtt, mime: "image/png", bytes: 10 }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);

  const res500 = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-93", toSquad: "quiet" });
  assert.equal(res500.status, 500, res500.text);
  assert.match(res500.body.error, /attachment file missing on disk/i);

  const badJson = await fetch(`http://127.0.0.1:${vsPort}/__vibesquad/inbox/move`, {
    method: "POST",
    headers: { ...hdr("header"), "content-type": "application/json" },
    body: "{not-json",
  });
  assert.equal(badJson.status, 400);
});

test("L2: move error messages include Squad name and id", async () => {
  seed([
    { id: "idea-94", text: "open", title: "open", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    { id: "idea-95", text: "moved", title: "moved", teamId: "sq", laneId: "art", scope: "infra", status: "archived", movedTo: { cardId: "idea-999", teamId: "quiet", teamName: "Quiet Squad" }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);

  const third = await call(ids.thirdOverlord, "POST", "/__vibesquad/inbox/move", { cardId: "idea-94", toSquad: "quiet" });
  assert.equal(third.status, 403);
  assert.match(third.body.error, /"Squad Alpha" \(sq\)/);
  assert.match(third.body.error, /"Third Squad" \(third\)/);

  const former = await call(ids.formerOldOverlord, "POST", "/__vibesquad/inbox/move", { cardId: "idea-94", toSquad: "quiet" });
  assert.equal(former.status, 403);
  assert.match(former.body.error, /"Squad Alpha" \(sq\)/);

  const same = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-94", toSquad: "sq" });
  assert.equal(same.status, 400);
  assert.match(same.body.error, /"Squad Alpha" \(sq\)/);

  const already = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-95", toSquad: "quiet" });
  assert.equal(already.status, 409);
  assert.match(already.body.error, /"Squad Alpha" \(sq\)/);
  assert.match(already.body.error, /"Quiet Squad" \(quiet\)/);
});

test("L3: same-name attachments are disambiguated cleanly and written atomically with no leftover temp files", async () => {
  const pngA = Buffer.concat([TINY_PNG, Buffer.from("AAA")]);
  const pngB = Buffer.concat([TINY_PNG, Buffer.from("BBB")]);
  const srcA = path.join(getInboxMediaDir(HOME), "idea-96", "a", "shot.png");
  const srcB = path.join(getInboxMediaDir(HOME), "idea-96", "b", "shot.png");
  mkdirSync(path.dirname(srcA), { recursive: true });
  mkdirSync(path.dirname(srcB), { recursive: true });
  writeFileSync(srcA, pngA);
  writeFileSync(srcB, pngB);

  seed([
    {
      id: "idea-96",
      text: `Two screenshots\n- First: ${srcA}\n- Second: ${srcB}`,
      title: "Same-name attachments",
      teamId: "sq",
      laneId: "art",
      scope: "UI",
      status: "parked",
      attachments: [
        { path: srcA, mime: "image/png", bytes: pngA.length },
        { path: srcB, mime: "image/png", bytes: pngB.length },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);

  const res = await call("header", "POST", "/__vibesquad/inbox/move", { cardId: "idea-96", toSquad: "quiet" });
  assert.equal(res.status, 200, res.text);

  const newCard = readInboxCards(HOME).find((c) => c.id === res.body.newCardId);
  assert.equal(newCard.attachments?.length, 2);
  const [att1, att2] = newCard.attachments;
  assert.notEqual(att1.path, att2.path);
  assert.equal(path.basename(att1.path), "shot.png");
  assert.equal(path.basename(att2.path), "shot-2.png");
  assert.deepEqual(readFileSync(att1.path), pngA);
  assert.deepEqual(readFileSync(att2.path), pngB);
  assert.ok(newCard.text.includes(att1.path));
  assert.ok(newCard.text.includes(att2.path));
  assert.ok(!newCard.text.includes(srcA));
  assert.ok(!newCard.text.includes(srcB));

  const destFiles = readdirSync(path.join(getInboxMediaDir(HOME), newCard.id));
  assert.deepEqual(destFiles.sort(), ["shot-2.png", "shot.png"]);
});

test("L4: offline CLI checks live runner agents when available and skips live-agent label check cleanly when truly offline", async () => {
  const runOfflineCli = (args, extraEnv = {}) => new Promise((resolveRun) => {
    const env = {
      ...process.env,
      VIBESQUAD_PORT: "1", // unreachable VS server
      VIBESQUAD_TEAMS_FILE: path.join(ROOT, "teams.json"),
      VIBESQUAD_IGNORE_HOME_TEAMS: "1",
      ...extraEnv,
    };
    delete env.VS_AGENT_ID;
    delete env.PASEO_AGENT_ID;
    delete env.VS_AGENT_TOKEN;
    const child = spawn(process.execPath, [CLI, "inbox", "move", ...args], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (status) => resolveRun({ status, stdout, stderr }));
  });

  // 1. VS server unreachable, but runner IS alive: live-agent label check catches linkedAgent
  seed([
    { id: "idea-linked-label", text: "linked", title: "linked", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);
  const blockedOffline = await runOfflineCli(["idea-linked-label", "--to-squad", "quiet"], { VIBESQUAD_HOME: HOME });
  assert.notEqual(blockedOffline.status, 0);
  assert.match(blockedOffline.stderr, /linked to live agent/i);

  // 2. Truly offline (no VS server, no runner in isolated home): moves cleanly without crashing
  const offlineHome = tmp("vs-move-offline-");
  writeFileSync(path.join(offlineHome, "local-token"), OWNER_TOKEN, "utf8");
  writeInboxCards([
    { id: "idea-97", text: "offline card", title: "offline", teamId: "sq", laneId: "art", scope: "infra", status: "parked", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ], offlineHome);
  const okOffline = await runOfflineCli(["idea-97", "--to-squad", "quiet"], { VIBESQUAD_HOME: offlineHome });
  assert.equal(okOffline.status, 0, okOffline.stderr);
  assert.match(okOffline.stdout, /moved idea-97 → idea-\d+ in Squad Quiet Squad \(quiet\)/);
  assert.equal(readInboxCards(offlineHome).find((c) => c.id === "idea-97").status, "archived");

  // 3. Direct offline moveInboxCard (agents=null): skips label scan cleanly, still refuses topicAgentId
  writeInboxCards([
    { id: "idea-98", text: "topic card", title: "topic", teamId: "sq", laneId: "art", scope: "infra", status: "parked", topicAgentId: "rn-some-agent", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  ], offlineHome);
  await assert.rejects(
    () => moveInboxCard({ cardId: "idea-98", toSquad: "quiet", baseHome: offlineHome }, ROOT, { caller: { kind: "owner" } }),
    (e) => e?.status === 409 && /linked to live agent rn-some-agent/i.test(e.message),
  );
});
