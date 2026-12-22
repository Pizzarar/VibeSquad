import assert from "node:assert/strict";
import test from "node:test";
import { cockpitNeedKinds, cockpitNeeds } from "../src/shellV2CockpitNeeds.ts";

const decision = (id, fields = {}) => ({ id, squad: "studio", lane: "desk", ask: `Ask ${id}`, kind: "yesno", lean: "Yes", alts: ["Yes", "No"], ...fields });
const offer = (id, fields = {}) => ({ id, summary: `Offer ${id}`, answered: false, ...fields });
const row = (id, kind = "label", fields = {}) => ({ item: { id, kind, agent: { id }, who: id, reason: "waiting" }, member: { laneId: "desk", agent: { id } }, lane: "Desk", who: `Agent ${id}`, ...fields });
const blocked = { id: "blocked:w1", laneId: "desk", laneName: "Desk", title: "Blocked promise", reason: "needs you" };
const proposal = { id: "proposal:p1", laneId: "desk", laneName: "Desk", title: "Approve it", reason: "Promise approval required" };
const input = (fields = {}) => ({ decisions: [], projectId: "studio", offers: [], attention: [], extra: [], ...fields });

test("count == cards for every kind, and every kind is a card", () => {
  const cards = cockpitNeeds(input({ decisions: [decision("d1"), decision("d2")], offers: [offer("o1")], attention: [row("a1", "permission")], extra: [blocked, proposal] }));
  assert.deepEqual(cockpitNeedKinds(cards), { decision: 2, offer: 1, attention: 1, blocked: 1, proposal: 1 });
  assert.equal(cards.length, 6);
  for (const kind of ["decision", "offer", "attention", "blocked", "proposal"]) {
    const one = cockpitNeeds(input({ decisions: kind === "decision" ? [decision("d")] : [], offers: kind === "offer" ? [offer("o")] : [],
      attention: kind === "attention" ? [row("a", "error")] : [], extra: kind === "blocked" ? [blocked] : kind === "proposal" ? [proposal] : [] }));
    assert.equal(one.length, 1, kind);
    assert.equal(one[0].kind, kind);
  }
});

test("answered offers, finished attention, other projects and non-blocked/proposal extras are not cards", () => {
  const cards = cockpitNeeds(input({
    decisions: [decision("d1", { squad: "other" })], offers: [offer("o1", { answered: true })],
    attention: [row("a1", "finished")], extra: [{ ...blocked, id: "decision:x" }],
  }));
  assert.equal(cards.length, 0);
});

test("a label row whose agent already has a decision or an open offer is the same ask", () => {
  const cards = cockpitNeeds(input({ decisions: [decision("d1", { askerId: "a1" })], attention: [row("a1", "label"), row("a2", "label"), row("a1", "error")] }));
  // a1's label is the decision's own ask (dropped); its error row and a2's label stay.
  assert.deepEqual(cards.map(card => card.id).sort(), ["attention:a1", "attention:a2", "d1"]);
  const withOffer = cockpitNeeds(input({ offers: [offer("o1")], offerAgentId: "a9", attention: [row("a9", "label")] }));
  assert.deepEqual(withOffer.map(card => card.kind), ["offer"]);
});

test("duplicate ids collapse to one card", () => {
  const cards = cockpitNeeds(input({ decisions: [decision("d1"), decision("d1")], extra: [blocked, blocked] }));
  assert.equal(cards.length, 2);
});

test("a chat offer hides the logged decision that mirrors it only when the offers belong to the project", () => {
  const mirror = decision("d1", { ask: "Pick a drawer", rawText: "Pick a drawer" });
  const shown = cockpitNeeds(input({ decisions: [mirror], offers: [offer("o1", { summary: "Pick a drawer" })], offersBelong: false }));
  assert.ok(shown.some(card => card.id === "d1"));
  assert.ok(!shown.some(card => card.id === "o1"));
});
