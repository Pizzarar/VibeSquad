import assert from "node:assert/strict";
import test from "node:test";
import { opensWhen, playerKnows, questReadingOrder, routeTo } from "../src/storybookPlaythrough.ts";
import { buildBreakFixPayload, classifyBreakFix, groupStoryBreaks, isRealProblemBreak } from "../src/storybookBreakFixLogic.ts";
import { indexEntities } from "../src/storybookLogic.ts";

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

function makeBreakIdx() {
  return indexEntities([
    { id: "bandage", kind: "item", display: "Bandage", aliases: [], source: { path: "data/items.json", line: 1 }, links: [], production: null, data: {} },
    { id: "scrap", kind: "item", display: "Scrap Metal", aliases: [], source: { path: "data/items.json", line: 2 }, links: [], production: null, data: {} },
    { id: "scav", kind: "enemy", display: "Scav", aliases: [], source: { path: "data/enemies.json", line: 1 }, links: [], production: null, data: {} },
    { id: "heavy", kind: "enemy", display: "Heavy Guard", aliases: [], source: { path: "data/enemies.json", line: 2 }, links: [], production: null, data: {} },
    { id: "harbor", kind: "location", display: "Harbor", aliases: [], source: { path: "data/locations.json", line: 1 }, links: [], production: null, data: { enemy_pool: [{ id: "scav" }], boss: { enemy_id: "heavy" } } },
    { id: "vault", kind: "location", display: "Sealed Vault", aliases: [], source: { path: "data/locations.json", line: 2 }, links: [], production: null, data: { enemy_pool: [] } },
    { id: "workshop", kind: "room", display: "Workshop", aliases: [], source: { path: "data/rooms.json", line: 1 }, links: [], production: null, data: { max_level: 3 } },
    { id: "q_deliver", kind: "quest_step", display: "Supply Run", aliases: [], source: { path: "data/questlines.json", line: 1 }, links: [{ rel: "trader", kind: "trader", id: "broker" }], production: null, data: { trader: "broker", task: { type: "deliver", item_id: "missing_item", qty: 2 } } },
    { id: "q_kill", kind: "quest_step", display: "Clear Vault", aliases: [], source: { path: "data/questlines.json", line: 2 }, links: [{ rel: "trader", kind: "trader", id: "broker" }], production: null, data: { trader: "broker", task: { type: "kill", enemy_id: "scav", location: "vault", qty: 5 } } },
    { id: "q_reach", kind: "quest_step", display: "Upgrade Bench", aliases: [], source: { path: "data/questlines.json", line: 3 }, links: [{ rel: "trader", kind: "trader", id: "broker" }], production: null, data: { trader: "broker", task: { type: "reach", room: "workshop", level: 7 } } },
  ]);
}

test("classifyBreakFix: data-backed quest and lore breaks are fixable; code breaks return plain reason", () => {
  const idx = makeBreakIdx();

  // #1 dangling item on quest_step
  const p1 = classifyBreakFix({ check: "#1", msg: 'quest_step q_deliver: wants_item -> item "missing_item" does not exist' }, idx.get("quest_step", "q_deliver"), idx);
  assert.equal(p1.kind, "fixable");
  assert.equal(p1.field, "task.item_id");
  assert.equal(p1.currentValue, "missing_item");
  assert.deepEqual(p1.options.map((o) => o.value), ["bandage", "scrap"]);

  // #2 kill target never spawns at location — spawning location ranked first
  const p2 = classifyBreakFix({ check: "#2", msg: "q_kill: kills scav at vault, but scav never spawns there (spawns at: harbor)" }, idx.get("quest_step", "q_kill"), idx);
  assert.equal(p2.kind, "fixable");
  assert.equal(p2.field, "task.location");
  assert.equal(p2.options[0].value, "harbor");
  assert.equal(p2.options[0].hint, "spawns here");

  // #5 reach level above cap
  const p5 = classifyBreakFix({ check: "#5", msg: "q_reach: reach workshop level 7, but the room caps at level 3" }, idx.get("quest_step", "q_reach"), idx);
  assert.equal(p5.kind, "fixable");
  assert.equal(p5.field, "task.level");
  assert.equal(p5.inputKind, "int");
  assert.equal(p5.max, 3);
  assert.equal(p5.suggestedValue, "3");

  // #5 spawn window -> code
  const p5code = classifyBreakFix({ check: "#5", msg: "q_kill: kill scav x5 cannot happen in a default-length raid (harbor 900-1200s vs default raid 600s); needs an extended raid" }, idx.get("quest_step", "q_kill"), idx);
  assert.equal(p5code.kind, "code");
  assert.match(p5code.reason, /lane/i);

  // #19 lore vs roster enemy mismatch on location
  const p19 = classifyBreakFix({ check: "#19", msg: "Sealed Vault: vibe text names `scav` (Scav), but roster is [none]" }, idx.get("location", "vault"), idx);
  assert.equal(p19.kind, "fixable");
  assert.equal(p19.target, "location");
  assert.equal(p19.field, "enemy_pool.add");
  assert.equal(p19.suggestedValue, "scav");

  // #19 boss mismatch on location
  const p19b = classifyBreakFix({ check: "#19", msg: "Sealed Vault: vibe text names boss `heavy`, but location boss is none" }, idx.get("location", "vault"), idx);
  assert.equal(p19b.kind, "fixable");
  assert.equal(p19b.field, "boss.enemy_id");
  assert.equal(p19b.suggestedValue, "heavy");

  // #3 doc drift -> code
  const p3 = classifyBreakFix({ check: "#3", msg: "Harbor: PLAN_MAP_VIBES lists `scav` but the data does not spawn it" }, null, idx);
  assert.equal(p3.kind, "code");
  assert.ok(p3.reason.length > 10);

  // B5: unrelated message mentioning qty/quantity must NOT become a quantity fixer; real invalid qty must.
  const proseQty = classifyBreakFix({ check: "#18", msg: "Story text mentions a huge quantity of rations (qty 5)" }, idx.get("quest_step", "q_deliver"), idx);
  assert.equal(proseQty.kind, "code");
  const badQtyStep = { kind: "quest_step", id: "q_qty", display: "Bad Qty", data: { trader: "popper", task: { type: "deliver", qty: 0 } }, links: [], text: [], refs: [] };
  const realQty = classifyBreakFix({ check: "#5", msg: "q_qty: invalid qty 0" }, badQtyStep, idx);
  assert.equal(realQty.kind, "fixable");
  assert.equal(realQty.field, "task.qty");
});

test("buildBreakFixPayload: validates drafts, integer bounds, and sha", () => {
  const idx = makeBreakIdx();
  const sha = "c".repeat(40);
  const p1 = classifyBreakFix({ check: "#1", msg: 'quest_step q_deliver: wants_item -> item "missing_item" does not exist' }, idx.get("quest_step", "q_deliver"), idx);
  assert.equal(p1.kind, "fixable");
  const ok1 = buildBreakFixPayload(p1, "bandage", sha);
  assert.equal(ok1.ok, true);
  assert.equal(ok1.payload.action, "quest-step-update");
  assert.equal(ok1.payload.value, "bandage");
  assert.equal(ok1.payload.expectedSha, sha);
  assert.equal(buildBreakFixPayload(p1, "not_in_list", sha).ok, false);
  assert.equal(buildBreakFixPayload(p1, "bandage", "short").ok, false);

  const p5 = classifyBreakFix({ check: "#5", msg: "q_reach: reach workshop level 7, but the room caps at level 3" }, idx.get("quest_step", "q_reach"), idx);
  assert.equal(p5.kind, "fixable");
  assert.equal(buildBreakFixPayload(p5, "3", sha).ok, true);
  assert.equal(buildBreakFixPayload(p5, "4", sha).ok, false);
  assert.equal(buildBreakFixPayload(p5, "0", sha).ok, false);
  assert.equal(buildBreakFixPayload(p5, "2.5", sha).ok, false);
});

test("groupStoryBreaks & isRealProblemBreak: keeps every break and groups without dropping", () => {
  const items = [
    { id: "1", title: "Dangling", desc: "", nodeId: "q1", entity: null, check: "#1", severity: "error", fix: { kind: "fixable", fixKey: "a", summary: "", target: "quest_step", field: "task.item_id", fieldLabel: "", currentValue: "", inputKind: "select", options: [], suggestedValue: "" } },
    { id: "2", title: "Raid time", desc: "", nodeId: "q2", entity: null, check: "#5", severity: "info", fix: { kind: "code", reason: "lane" } },
    { id: "3", title: "Doc drift", desc: "", nodeId: null, entity: null, check: "#3", severity: "warn", fix: { kind: "code", reason: "lane" } },
    { id: "4", title: "Word overlap", desc: "", nodeId: null, entity: null, check: "#7", severity: "info", fix: { kind: "code", reason: "lane" } },
  ];
  assert.equal(isRealProblemBreak(items[0]), true);
  assert.equal(isRealProblemBreak(items[1]), true);
  assert.equal(isRealProblemBreak(items[2]), false);
  assert.equal(isRealProblemBreak(items[3]), false);

  const groups = groupStoryBreaks(items);
  assert.deepEqual(groups.map((g) => [g.key, g.items.length]), [["fixable", 1], ["code", 1], ["other", 2]]);
  assert.equal(groups.reduce((n, g) => n + g.items.length, 0), items.length, "never drops any break");
});

test("groupStoryBreaks: keeps a single group inline through five breaks and opens it above five", () => {
  const breaks = Array.from({ length: 6 }, (_, i) => ({ id: String(i), check: "#5" }));
  assert.deepEqual(groupStoryBreaks(breaks.slice(0, 5)).map(g => g.presentation), ["inline"]);
  assert.deepEqual(groupStoryBreaks(breaks).map(g => g.presentation), ["open"]);
});

test("groupStoryBreaks: opens only the first available group when several exist", () => {
  const other = { id: "other", check: "#3" };
  const code = { id: "code", check: "#5" };
  const fixable = { id: "fixable", check: "#1", fix: { kind: "fixable" } };
  const layout = breaks => groupStoryBreaks(breaks).map(g => [g.key, g.presentation]);
  assert.deepEqual(layout([other, code, fixable]), [["fixable", "open"], ["code", "closed"], ["other", "closed"]]);
  assert.deepEqual(layout([other, code]), [["code", "open"], ["other", "closed"]]);
});
