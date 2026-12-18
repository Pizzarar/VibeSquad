// B8 (PLAN_ONE_CHAT_W1): typed bug / pref / owner-confirm cards, additive over the existing inbox store.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { addInboxCards, listInboxCards, readInboxCards } from "../server/inbox.mjs";

function home(t) {
  const h = mkdtempSync(path.join(tmpdir(), "vs-inbox-types-"));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  return h;
}

test("create and list each type; filter by type", (t) => {
  const baseHome = home(t);
  addInboxCards({ ideas: ["crash on save"], cardType: "bug", payload: { severity: "high" }, baseHome });
  addInboxCards({ ideas: ["dark mode default"], cardType: "pref", payload: { key: "theme", value: "dark" }, baseHome });
  addInboxCards({ ideas: ["ship the release?"], cardType: "owner-confirm", payload: { question: "Ship 1.2?", options: ["yes", "no"] }, baseHome });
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
