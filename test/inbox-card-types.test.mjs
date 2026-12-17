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
