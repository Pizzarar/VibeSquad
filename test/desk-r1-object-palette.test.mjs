import assert from "node:assert/strict";
import test from "node:test";
import { formatObjectRef, parseObjectRef } from "../src/objectRef.ts";
import { resolvePaletteDestination, routePaletteAsk } from "../src/paletteRouting.ts";

test("object refs round-trip current and future kinds, splitting on the first colon", () => {
  const refs = {
    project: "garden", lane: "garden/catalog", card: "idea-2562", decision: "ny-1",
    plan: "docs/PLAN_CATALOG.md", agent: "rn-buddy", encounter: "boss:phase-2",
    screen: "/root/Player", version: "pv_1", "product-asset": "sprites/hero.png",
  };
  for (const [kind, id] of Object.entries(refs)) {
    const ref = formatObjectRef(kind, id);
    assert.equal(ref, `${kind}:${id}`);
    assert.deepEqual(parseObjectRef(ref), { kind, id });
  }
});

test("malformed object refs fail validation", () => {
  for (const ref of ["", "agent", "agent:", "agent: ", ":id", "Agent:id", "agent:id\nquery"]) {
    assert.equal(parseObjectRef(ref), null, ref);
  }
  assert.throws(() => formatObjectRef("agent:worker", "id"), TypeError);
});

const buddy = { id: "rn-buddy", name: "Catalog Buddy" };
const agent = { id: "rn-editor", name: "Editor" };
const hub = { id: "rn-hub", name: "RiffBot" };
const recipients = {
  agents: new Map([[agent.id, agent]]),
  lanes: new Map([["garden/catalog", buddy], ["other/catalog", { id: "rn-other", name: "Other Buddy" }]]),
  projects: new Map([["garden", hub]]),
};
const lane = { squadId: "garden", laneId: "catalog" };
const send = (target, text) => ({ kind: "send", agentId: target.id, recipientName: target.name, text });

test("a bound card produces one send to its lane Buddy with the card id quoted", () => {
  assert.deepEqual(routePaletteAsk({ ...lane, objectRef: "card:idea-2562" }, " Can you update this? ", recipients),
    send(buddy, "[idea-2562] Can you update this?"));
});

test("a bound decision produces a Decision Desk reply payload", () => {
  assert.deepEqual(routePaletteAsk({ objectRef: "decision:ny-1", recipientName: "Catalog Lead" }, "Use the first draft.", recipients),
    { kind: "decision", recipientName: "Catalog Lead", answer: { id: "ny-1", choice: "reply", text: "Use the first draft." } });
});

test("idea-3765: a bound button-only decision (e.g. remote-gui launch card) refuses free-text palette replies", () => {
  const boundLaunch = { objectRef: "decision:ny-gui-1", decisionId: "ny-gui-1", recipientName: "Builder", buttonOnly: true };
  assert.equal(resolvePaletteDestination(boundLaunch, recipients), null);
  assert.equal(routePaletteAsk(boundLaunch, "yes launch it", recipients), null);
  assert.equal(routePaletteAsk(boundLaunch, "looks good", recipients), null);
});

test("lanes, plans, agents and projects resolve to their selected recipients", () => {
  assert.deepEqual(routePaletteAsk({ objectRef: "lane:garden/catalog" }, "Status?", recipients), send(buddy, "Status?"));
  assert.deepEqual(routePaletteAsk({ ...lane, objectRef: "plan:docs/PLAN_CATALOG.md" }, "Status?", recipients),
    send(buddy, "[docs/PLAN_CATALOG.md] Status?"));
  assert.deepEqual(routePaletteAsk({ objectRef: "agent:rn-editor" }, "Status?", recipients), send(agent, "Status?"));
  assert.deepEqual(routePaletteAsk({ objectRef: "project:garden" }, "Status?", recipients), send(hub, "Status?"));
});

test("missing recipients and blank asks produce no delivery", () => {
  assert.equal(routePaletteAsk({ objectRef: "lane:garden/missing" }, "Status?", recipients), null);
  assert.equal(routePaletteAsk({ objectRef: "agent:rn-editor" }, "  ", recipients), null);
});
