import assert from "node:assert/strict";
import { test } from "node:test";
import { noStorybookReason, plainBreak, taskWords } from "../src/storybookPlain.ts";
import { checkLabel, indexEntities } from "../src/storybookLogic.ts";

const entity = (kind, id, display) => ({ kind, id, display, data: {}, text: [], refs: [] });
const idx = indexEntities([entity("enemy", "pmc_squad", "PMC Squad")]);
const quest = entity("quest_step", "broker_2", "Hired Guns");
const place = entity("location", "railway_yard", "Railway Yard");

test("breaks read as plain sentences, with names instead of ids", () => {
  const late = plainBreak({ check: "#5", msg: "broker_2: kill pmc_squad x10 cannot happen in a default-length raid (harbor_district 1200-2400s vs default raid 600s); needs an extended raid" }, quest, idx);
  assert.equal(late.title, "Hired Guns can’t be done in a normal raid");
  assert.match(late.desc, /^PMC Squad \(10 needed\)/);
  assert.equal(plainBreak({ check: "#17", msg: 'cross-kind id "doc" is used by squad (Saint) + trader (Doc)' }, null, idx).title, "Saint and Doc are easy to mix up");
  assert.equal(plainBreak({ check: "#19", msg: "Railway Yard: vibe text names `scav` (Scav), but roster is [ganger]" }, place, idx).title, "Scav never shows up in Railway Yard");
  assert.equal(plainBreak({ check: "#3", msg: "Railway Yard: PLAN_MAP_VIBES lists `pmc_squad` but the data does not spawn it at railway_yard" }, place, idx).desc, "The notes put PMC Squad here, but the game does not.");
  const overCap = plainBreak({ check: "#5", msg: "medic_1: reach bay_clinic level 6, but the room caps at level 3" }, entity("quest_step", "medic_1", "Clinic Expansion"), indexEntities([entity("room", "bay_clinic", "Bay Clinic")]));
  assert.equal(overCap.title, "Clinic Expansion asks for a level that’s too high");
  assert.equal(overCap.desc, "Bay Clinic tops out at level 3, but this step asks for level 6.");
  const missingItem = plainBreak({ check: "#1", msg: 'quest_step broker_1: item -> item "lost_crate" does not exist' }, entity("quest_step", "broker_1", "Lantern Parts"), idx);
  assert.equal(missingItem.title, "Lantern Parts asks for a missing item");
  assert.match(missingItem.desc, /lost crate/);
  assert.doesNotMatch(missingItem.title + missingItem.desc, /broker_1|lost_crate/);
  const wrongPlace = plainBreak(
    { check: "#2", msg: "broker_2: kills pmc_squad at railway_yard, but pmc_squad never spawns there (spawns at: harbor_district)" },
    quest,
    indexEntities([entity("enemy", "pmc_squad", "PMC Squad"), entity("location", "railway_yard", "Railway Yard"), entity("location", "harbor_district", "Harbor District")]),
  );
  assert.equal(wrongPlace.title, "PMC Squad does not appear at Railway Yard");
  assert.match(wrongPlace.desc, /Harbor District/);
  assert.doesNotMatch(wrongPlace.title + wrongPlace.desc, /broker_2|pmc_squad|railway_yard|harbor_district/);
  assert.notEqual(checkLabel("#2"), "dangling reference");
  for (const plain of [late, overCap, missingItem, wrongPlace]) assert.doesNotMatch(plain.title + plain.desc, /_|\ds\b/);
});

test("a message with no plain version is left to the usual wording", () => {
  assert.equal(plainBreak({ check: "#12", msg: "something new" }, null, idx), null);
  assert.deepEqual(plainBreak({ check: "#3", msg: "something new" }, null, idx), { title: "Design notes are out of date", desc: "something new" });
});

test("quest goals start a sentence", () => {
  assert.equal(taskWords({ type: "deliver", qty: 10 }).verb, "Bring 10");
  assert.equal(taskWords({ type: "kill", qty: 8 }).verb, "Defeat 8 enemies");
  assert.equal(taskWords({ type: "kill", qty: 8, enemy_id: "scav" }).verb, "Defeat 8");
  assert.equal(taskWords({ type: "extract", qty: 1 }).verb, "Get out alive");
  assert.equal(taskWords({ type: "find_clue", qty: 2 }).verb, "find clue ×2");
  assert.equal(taskWords({}).verb, "");
});

test("a project without a Storybook says why", () => {
  const app = noStorybookReason("vibesquad", null);
  assert.match(app.why, /not a game/);
  assert.equal(app.ask, null);
  assert.match(noStorybookReason("team-load-bearing", ["docs/brainstorm/load-bearing.md", "README.md", ".gitignore"]).why, /idea stage/);
  assert.match(noStorybookReason("drat", ["docs/a.md", "src/main.gd"]).why, /can’t read/);
  assert.match(noStorybookReason("drat", null).why, /can’t read/, "an unknown file list never claims the project is only notes");
});
