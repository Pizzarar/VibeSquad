import assert from "node:assert/strict";
import test from "node:test";
import { opensWhen, playerKnows, questReadingOrder, routeTo } from "../src/storybookPlaythrough.ts";

const c = (to, sets = null, needs = null) => ({ to, sets, needs });

test("routeTo: shortest way that satisfies locked choices, with memory at each scene", () => {
  const story = { start: [c("hall"), c("cellar", "Has key")], cellar: [c("hall")], hall: [c("vault", null, "Has key"), c("start")], vault: [], lost: [] };
  const go = (id) => routeTo("start", id, (n) => story[n] ?? []);
  assert.deepEqual(go("hall"), { path: ["start", "hall"], flags: [[], []] });
  assert.deepEqual(go("vault"), { path: ["start", "cellar", "hall", "vault"], flags: [[], ["Has key"], ["Has key"], ["Has key"]] });
  assert.deepEqual(go("start"), { path: ["start"], flags: [[]] });
  assert.equal(go("lost"), null, "unreachable, and the loop back to the start ends");
});

test("questReadingOrder: by stage, open characters first at a tie, never a step before the one it follows", () => {
  const chains = [{ traderId: "builder", steps: [{ id: "b1" }, { id: "b2" }] }, { traderId: "doc", steps: [{ id: "d1" }, { id: "d2" }] }];
  const arc = { arcs: [
    { trader: "builder", level_0: false, steps: [{ id: "b1", stage: 0 }, { id: "b2", stage: 3 }] },
    { trader: "doc", level_0: true, steps: [{ id: "d1", stage: 2 }, { id: "d2", stage: 0 }] },
  ] };
  assert.deepEqual(questReadingOrder(chains, arc), ["b1", "d1", "d2", "b2"]);
  assert.deepEqual(questReadingOrder(chains, undefined), ["b1", "d1", "b2", "d2"], "no arc data: chain position");
  assert.deepEqual(questReadingOrder([], undefined), []);
});

test("opensWhen: plain words, skips the previous step and gates with no id", () => {
  const idx = { get: (k, id) => (k === "location" && id === "dock" ? { display: "The Dock" } : undefined) };
  assert.deepEqual(opensWhen([{ type: "prev_step", id: "x" }, { type: "map", id: "dock" }, { type: "room", id: "med_bay", level: 2 }, { type: "key" }], idx), ["The Dock is open", "med bay is level 2"]);
});

test("playerKnows: finished quests exclude the one on screen; empty path is empty", () => {
  const n = (title, people, places) => ({ title, people, quest: true, places });
  assert.deepEqual(playerKnows([n("A", ["Doc"], []), n("B", ["Doc", "Popper"], ["Dock"])]), { met: ["Doc", "Popper"], done: ["A"], places: ["Dock"] });
  assert.deepEqual(playerKnows([]), { met: [], done: [], places: [] });
});
