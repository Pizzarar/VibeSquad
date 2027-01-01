// B8 (PLAN_ONE_CHAT_W1): typed bug / pref / owner-confirm cards, additive over the existing inbox store.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { addInboxCards, listInboxCards, readInboxCards } from "../server/inbox.mjs";
import { NEEDS_YOU_GATE_WARNING } from "../server/needs-you-fields.mjs";

function home(t) {
  const h = mkdtempSync(path.join(tmpdir(), "vs-inbox-types-"));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  return h;
}

test("create and list each type; filter by type", (t) => {
  const baseHome = home(t);
  addInboxCards({ ideas: ["crash on save"], cardType: "bug", payload: { severity: "high" }, baseHome });
  addInboxCards({ ideas: ["dark mode default"], cardType: "pref", payload: { key: "theme", value: "dark" }, baseHome });
  addInboxCards({ ideas: ["ship the release?"], cardType: "owner-confirm", payload: { question: "Ship 1.2?", options: ["yes", "no"], gate: "public-outward" }, baseHome });
  addInboxCards({ ideas: ["plain old idea"], baseHome });
  for (const [type, n] of [["bug", 1], ["pref", 1], ["owner-confirm", 1], ["untyped", 1], ["all", 4], ["", 4]]) {
    assert.equal(listInboxCards({ cardType: type, status: "all", baseHome }).length, n, type);
  }
  const pref = listInboxCards({ cardType: "pref", baseHome })[0];
  assert.deepEqual(pref.payload, { key: "theme", value: "dark" });
  assert.deepEqual(listInboxCards({ cardType: "owner-confirm", baseHome })[0].payload.options, ["yes", "no"]);
});

test("untyped cards are unchanged: no cardType or payload keys", (t) => {
  const baseHome = home(t);
  addInboxCards({ ideas: ["legacy"], baseHome });
  const c = readInboxCards(baseHome)[0];
  assert.equal("cardType" in c, false);
  assert.equal("payload" in c, false);
});

test("invalid type, bad payload and missing required fields are rejected without writing", (t) => {
  const baseHome = home(t);
  assert.throws(() => addInboxCards({ ideas: ["x"], cardType: "nope", baseHome }), /cardType must be one of/);
  assert.throws(() => addInboxCards({ ideas: ["x"], payload: { a: 1 }, baseHome }), /payload needs a cardType/);
  assert.throws(() => addInboxCards({ ideas: ["x"], cardType: "pref", payload: {}, baseHome }), /needs a non-empty "key"/);
  assert.throws(() => addInboxCards({ ideas: ["x"], cardType: "owner-confirm", baseHome }), /"question"/);
  assert.throws(() => addInboxCards({ ideas: ["x"], cardType: "bug", payload: [1], baseHome }), /plain object/);
  assert.throws(() => addInboxCards({ ideas: ["x"], cardType: "bug", payload: { t: "x".repeat(5000) }, baseHome }), /too large/);
  assert.throws(() => listInboxCards({ cardType: "bogus", baseHome }), /cardType filter/);
  assert.equal(readInboxCards(baseHome).length, 0);
});

test("idea-4628: owner-confirm requires payload.gate in NEEDS_YOU_GATES (direct, CLI, and API); legacy stored cards stay readable", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const http = await import("node:http");
  const baseHome = home(t);
  const rootDir = home(t);
  writeFileSync(
    path.join(rootDir, "teams.json"),
    JSON.stringify({ teams: [{ id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }] }] }),
    "utf8",
  );

  // Direct helper: missing, empty, invalid, legacy, and non-string gates are refused without writing.
  for (const badGate of [undefined, "", "none", "bogus", "master-push", "scope-change", 123, null]) {
    const payload = { question: "Ship it?", ...(badGate !== undefined ? { gate: badGate } : {}) };
    assert.throws(
      () => addInboxCards({ ideas: ["ship?"], cardType: "owner-confirm", payload, baseHome }),
      (err) => {
        assert.match(err.message, /owner-confirm card payload needs a valid "gate"/);
        assert.ok(err.message.includes(NEEDS_YOU_GATE_WARNING));
        assert.match(err.message, /vs log needs-you --gate/);
        assert.match(err.message, /vs log blocker/);
        return true;
      },
      `badGate=${String(badGate)}`,
    );
  }
  assert.equal(readInboxCards(baseHome).length, 0);

  // Direct helper: valid gate accepted and canonicalized.
  const ok = addInboxCards({
    ideas: ["auth change?"],
    cardType: "owner-confirm",
    payload: { question: "Change auth boundary?", gate: "tiera-security" },
    baseHome,
  });
  assert.equal(ok.added[0].payload.gate, "tierA-security");

  // API path: POST /__vibesquad/inbox rejects without gate (400) and accepts with valid gate (200).
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevIgnore = process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  process.env.VIBESQUAD_HOME = baseHome;
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    if (prevIgnore === undefined) delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
    else process.env.VIBESQUAD_IGNORE_HOME_TEAMS = prevIgnore;
  });
  const { getLocalToken } = await import("../server/auth.mjs");
  const { localTokenHeaders } = await import("../server/local-token.mjs");
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  getLocalToken();
  const mw = createVibesquadMiddleware(rootDir);
  const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("not found"); }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  const port = srv.address().port;
  const postInbox = async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/__vibesquad/inbox`, {
      method: "POST",
      headers: { ...localTokenHeaders(), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const apiRefused = await postInbox({
    ideas: ["ship?"],
    teamId: "sq",
    laneId: "sq",
    cardType: "owner-confirm",
    payload: { question: "Ship?" },
  });
  assert.equal(apiRefused.status, 400);
  assert.match(apiRefused.json.error, /vs log needs-you --gate/);
  assert.match(apiRefused.json.error, /vs log blocker/);
  assert.equal(readInboxCards(baseHome).length, 1);

  const apiAccepted = await postInbox({
    ideas: ["delete?"],
    teamId: "sq",
    laneId: "sq",
    cardType: "owner-confirm",
    payload: { question: "Delete prod bucket?", gate: "delete" },
  });
  assert.equal(apiAccepted.status, 200);
  assert.equal(apiAccepted.json.added[0].payload.gate, "delete");

  // CLI path: `vs inbox add --card-type owner-confirm --payload ...`
  const cliPath = path.resolve(import.meta.dirname, "../cli/vs.mjs");
  const env = { ...process.env, VIBESQUAD_HOME: baseHome, VIBESQUAD_TEAMS_FILE: path.join(rootDir, "teams.json"), VIBESQUAD_IGNORE_HOME_TEAMS: "1", VIBESQUAD_PORT: String(port) };
  delete env.VS_AGENT_ID;
  delete env.PASEO_AGENT_ID;
  delete env.VS_AGENT_TOKEN;
  const cliRefused = spawnSync(
    process.execPath,
    [cliPath, "inbox", "add", "ship?", "--team", "sq", "--lane", "sq", "--card-type", "owner-confirm", "--payload", JSON.stringify({ question: "Ship?" })],
    { env, encoding: "utf8" },
  );
  assert.notEqual(cliRefused.status, 0);
  assert.match(cliRefused.stderr, /vs log needs-you --gate/);
  assert.match(cliRefused.stderr, /vs log blocker/);

  const cliAccepted = spawnSync(
    process.execPath,
    [cliPath, "inbox", "add", "spend?", "--team", "sq", "--lane", "sq", "--card-type", "owner-confirm", "--payload", JSON.stringify({ question: "Buy domain?", gate: "money" })],
    { env, encoding: "utf8" },
  );
  assert.equal(cliAccepted.status, 0, cliAccepted.stderr);
  assert.equal(readInboxCards(baseHome).at(-1).payload.gate, "money");

  // Legacy stored card without gate stays readable.
  const inboxPath = path.join(baseHome, "inbox.json");
  const legacy = { id: "idea-999", text: "Old confirm", title: "Old confirm", teamId: "sq", laneId: "sq", scope: "other", status: "parked", cardType: "owner-confirm", payload: { question: "Legacy?" }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  writeFileSync(inboxPath, JSON.stringify([...readInboxCards(baseHome), legacy]), "utf8");
  const loaded = listInboxCards({ cardType: "owner-confirm", status: "all", baseHome }).find((c) => c.id === "idea-999");
  assert.ok(loaded);
  assert.deepEqual(loaded.payload, { question: "Legacy?" });
});

test("bug card needs no payload; typed card keeps request id idempotency", (t) => {
  const baseHome = home(t);
  const a = addInboxCards({ ideas: ["b"], cardType: "bug", requestId: "r1", baseHome });
  const b = addInboxCards({ ideas: ["b"], cardType: "bug", requestId: "r1", baseHome });
  assert.equal(b.replayed, true);
  assert.equal(readInboxCards(baseHome).length, 1);
  assert.deepEqual(a.added[0].payload, {});
});

// B8 rework: UI display helpers (additive; untyped renders nothing) and wiring in Inbox + Desk.
test("inboxCardType helpers and UI wiring", async () => {
  const { readFileSync } = await import("node:fs");
  const { transformSync } = await import("rolldown/utils");
  const root = path.resolve(import.meta.dirname, "..");
  const src = readFileSync(path.join(root, "src/inboxCardType.ts"), "utf8");
  const js = transformSync("inboxCardType.ts", src).code;
  const m = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
  assert.equal(m.cardTypeLabel("bug"), "bug");
  assert.equal(m.cardTypeLabel("owner-confirm"), "owner-confirm");
  assert.equal(m.cardTypeLabel(undefined), null);
  assert.equal(m.cardTypeLabel("toString"), null);
  assert.equal(m.cardPayloadSummary(undefined, { a: 1 }), "");
  assert.equal(m.cardPayloadSummary("bug", {}), "");
  assert.equal(m.cardPayloadSummary("pref", { value: "dark", key: "theme" }), "key: theme · value: dark");
  assert.equal(m.cardPayloadSummary("owner-confirm", { options: ["yes", "no"], question: "Ship?" }), "question: Ship? · options: yes / no");
  assert.ok(m.cardPayloadSummary("bug", { note: "x".repeat(500) }).length <= 160);
  // Truncation is disclosed: the full text is available (uncapped) for the "show full" disclosure.
  const long = { note: "x".repeat(500) };
  assert.ok(m.cardPayloadSummary("bug", long, Infinity).length > 500);
  assert.match(m.cardPayloadSummary("bug", long), /…$/);
  const line = readFileSync(path.join(root, "src/CardPayloadLine.tsx"), "utf8");
  assert.match(line, /<details/);
  assert.match(line, /show full/);
  for (const f of ["src/IdeaInbox.tsx", "src/BoringDecisionDesk.tsx"]) {
    const s = readFileSync(path.join(root, f), "utf8");
    assert.match(s, /cardTypeLabel\(/, f);
    assert.match(s, /<CardPayloadLine/, f);
  }
  // Off-screen row shows the type badge + payload too.
  const desk = readFileSync(path.join(root, "src/BoringDecisionDesk.tsx"), "utf8");
  assert.ok(desk.slice(desk.indexOf("boring-decision-offscreen-main")).includes("decision-type-badge"));
  assert.match(readFileSync(path.join(root, "server/inbox.d.mts"), "utf8"), /splitDump\?: boolean;\s+cardType\?:/);
});
