// B1 cross-file content checks (#20, #21, #22) and #17 currency + singular/plural collision tests.
// Uses invented fixture names only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { entity, makeRegistry, makeSnapshot, validateFinding } from "../server/storybook/schema.mjs";
import { runChecks } from "../server/storybook/checks/index.mjs";
import { checks as contentChecks, runChainShapes, runDuplicateAsks, runQuestCoverage } from "../server/storybook/checks/content.mjs";
import { runNaming } from "../server/storybook/checks/terms.mjs";
import { efiAdapter } from "../server/storybook/adapters/efi.mjs";

const src = (path, line) => ({ path, line });

function makeCtx(entities) {
  const registry = makeRegistry(entities);
  return {
    snapshot: makeSnapshot({ project: "sample", ref: "main", sha: "abcdef1", entities }),
    registry,
    adapter: { id: "sample", defaultRepoPath: null, hooks: { spawnWindow: () => null, killTargetLocations: () => [] } },
    hooks: { spawnWindow: () => null, killTargetLocations: () => [] },
    reader: null,
  };
}

test("content module exports #20, #21, #22", () => {
  assert.deepEqual(contentChecks.map((c) => c.id), ["#20", "#21", "#22"]);
});

test("graceful no-op when project lacks trader relations, currencies, skills, locations, or quest steps", async () => {
  const ctx = makeCtx([
    entity({ id: "alpha", kind: "trader", display: "Alpha", source: src("data/traders.json", 3) }),
    entity({ id: "tonic", kind: "item", display: "Tonic", source: src("data/items.json", 4) }),
  ]);
  const findings = await runChecks(ctx.snapshot, ctx.adapter);
  assert.equal(findings.filter((f) => ["#20", "#21", "#22"].includes(f.check)).length, 0);
  assert.deepEqual(runDuplicateAsks(ctx), []);
  assert.deepEqual(runChainShapes(ctx), []);
  assert.deepEqual(runQuestCoverage(ctx), []);
});

test("#17 currency + singular/plural collision fires and avoids noisy near-misses", () => {
  // Must fire: currency "tokens" collides with squad "token", exact cross-kind id still fires, plural -es/-ies collide.
  const fire = makeCtx([
    entity({ id: "tokens", kind: "currency", display: "Tokens", source: src("data/traders.json", 42) }),
    entity({ id: "token", kind: "squad", display: "Token", source: src("data/squad.json", 11) }),
    entity({ id: "berries", kind: "item", display: "Berries", source: src("data/items.json", 8) }),
    entity({ id: "berry", kind: "skill", display: "Berry", source: src("data/skills.json", 3) }),
    entity({ id: "harbor", kind: "trader", display: "Harbor", source: src("data/traders.json", 5) }),
    entity({ id: "harbor", kind: "location", display: "Harbor", source: src("data/locations.json", 9), data: { enemy_pool: [] } }),
  ]);
  const hits = runNaming(fire).filter((f) => f.severity === "warn" && f.msg.startsWith("cross-kind id"));
  assert.equal(hits.length, 3, hits.map((h) => h.msg).join("\n"));
  for (const h of hits) {
    assert.equal(validateFinding(h).ok, true);
    assert.ok(h.id && h.id.startsWith("check:#17:collision:"), `missing stable id: ${h.id}`);
  }
  const tokHit = hits.find((h) => /tokens/.test(h.msg));
  assert.ok(tokHit, "currency tokens vs squad token should fire");
  assert.match(tokHit.msg, /currency tokens "Tokens" \(data\/traders\.json:42\)/);
  assert.match(tokHit.msg, /squad token "Token" \(data\/squad\.json:11\)/);
  assert.ok(hits.some((h) => /berries/.test(h.msg) && /berry/.test(h.msg)));
  assert.ok(hits.some((h) => /cross-kind id "harbor"/.test(h.msg)));

  // Near-miss: words ending in ss/us/is, short ids, same-kind plural, and recipe+item pair must NOT fire.
  const quiet = makeCtx([
    entity({ id: "brass", kind: "item", display: "Brass", source: src("data/items.json", 1) }),
    entity({ id: "bras", kind: "room", display: "Bras", source: src("data/rooms.json", 1) }),
    entity({ id: "gas", kind: "item", display: "Gas", source: src("data/items.json", 2) }),
    entity({ id: "ga", kind: "skill", display: "Ga", source: src("data/skills.json", 2) }),
    entity({ id: "crates", kind: "item", display: "Crates", source: src("data/items.json", 3) }),
    entity({ id: "crate", kind: "item", display: "Crate", source: src("data/items.json", 4) }),
    entity({ id: "salve", kind: "item", display: "Salve", source: src("data/items.json", 5) }),
    entity({ id: "salves", kind: "recipe", display: "Salves", source: src("data/recipes.json", 5) }),
    entity({ id: "status", kind: "skill", display: "Status", source: src("data/skills.json", 3) }),
    entity({ id: "statu", kind: "room", display: "Statu", source: src("data/rooms.json", 3) }),
    entity({ id: "lens", kind: "item", display: "Lens", source: src("data/items.json", 6) }),
    entity({ id: "len", kind: "squad", display: "Len", source: src("data/squad.json", 6) }),
  ]);
  const quietHits = runNaming(quiet).filter((f) => f.msg.startsWith("cross-kind id"));
  assert.equal(quietHits.length, 0, quietHits.map((h) => h.msg).join("\n"));
});

test("#20 duplicate (item_id, qty) asks: fires across givers & dedupes CSV twins; skips near-misses", () => {
  const entities = [
    entity({ id: "salve", kind: "item", display: "Herbal Salve", source: src("data/items.json", 4) }),
    entity({ id: "linen", kind: "item", display: "Linen", source: src("data/items.json", 9) }),
    entity({ id: "chalk", kind: "item", display: "Chalk", source: src("data/items.json", 12) }),
    // Two different givers asking for salve x420 via deduped CSV encouragement twins (title + story share enc id).
    entity({
      id: "csv:rel:herbalist:0:title", kind: "line", display: "Make Amends", source: src("data/relations.json", 38),
      data: {
        origin: "csv", text: "Make Amends", speakerId: "herbalist", item_id: "salve", qty: 420,
        provenance: [{ origin: "encouragement", id: "enc:herbalist:0", source: src("data/relations.json", 37) }],
      },
    }),
    entity({
      id: "csv:rel:herbalist:0:story", kind: "line", display: "Bring salve", source: src("data/relations.json", 39),
      data: {
        origin: "csv", text: "Bring salve", speakerId: "herbalist", item_id: "salve", qty: 420,
        provenance: [{ origin: "encouragement", id: "enc:herbalist:0", source: src("data/relations.json", 37) }],
      },
    }),
    entity({
      id: "enc:apothecary:1", kind: "line", display: "Restock", source: src("data/relations.json", 70),
      data: { origin: "encouragement", text: "Restock", speakerId: "apothecary", item_id: "salve", qty: 420 },
    }),
    // Cross-source: quest delivery + encouragement ask with exact same (item, qty) across two different givers.
    entity({
      id: "baker_1", kind: "quest_step", display: "Fresh Roll", source: src("data/questlines.json", 15),
      data: { trader: "baker", index: 1, task: { type: "deliver", item_id: "linen", qty: 80 } },
    }),
    entity({
      id: "enc:tailor:0", kind: "line", display: "Patch Up", source: src("data/relations.json", 92),
      data: { origin: "encouragement", text: "Patch Up", speakerId: "tailor", item_id: "linen", qty: 80 },
    }),
    // Same giver asking twice in encouragement with exact same (item, qty) -> clearly a mistake.
    entity({
      id: "enc:mason:0", kind: "line", display: "First", source: src("data/relations.json", 110),
      data: { origin: "encouragement", text: "First", speakerId: "mason", item_id: "chalk", qty: 50 },
    }),
    entity({
      id: "enc:mason:1", kind: "line", display: "Second", source: src("data/relations.json", 112),
      data: { origin: "encouragement", text: "Second", speakerId: "mason", item_id: "chalk", qty: 50 },
    }),
    // Near-misses (must NOT fire):
    // 1. Same item, different qty across givers.
    entity({
      id: "enc:tinker:0", kind: "line", display: "Small", source: src("data/relations.json", 130),
      data: { origin: "encouragement", text: "Small", speakerId: "tinker", item_id: "salve", qty: 20 },
    }),
    // 2. Same giver, quest delivery + encouragement with same item, different qty.
    entity({
      id: "herbalist_1", kind: "quest_step", display: "Starter", source: src("data/questlines.json", 4),
      data: { trader: "herbalist", index: 1, task: { type: "deliver", item_id: "salve", qty: 10 } },
    }),
    // 3. Same giver, quest delivery + encouragement with same item and qty (different contexts, left out).
    entity({
      id: "scribe_1", kind: "quest_step", display: "Notes", source: src("data/questlines.json", 22),
      data: { trader: "scribe", index: 1, task: { type: "deliver", item_id: "chalk", qty: 25 } },
    }),
    entity({
      id: "enc:scribe:0", kind: "line", display: "Makeup", source: src("data/relations.json", 145),
      data: { origin: "encouragement", text: "Makeup", speakerId: "scribe", item_id: "chalk", qty: 25 },
    }),
    // 4. Two quest deliveries by the same giver with identical item+qty (left out as possibly intentional).
    entity({
      id: "courier_1", kind: "quest_step", display: "Run 1", source: src("data/questlines.json", 30),
      data: { trader: "courier", index: 1, task: { type: "deliver", item_id: "chalk", qty: 12 } },
    }),
    entity({
      id: "courier_2", kind: "quest_step", display: "Run 2", source: src("data/questlines.json", 31),
      data: { trader: "courier", index: 2, task: { type: "deliver", item_id: "chalk", qty: 12 } },
    }),
  ];

  const findings = runDuplicateAsks(makeCtx(entities));
  assert.equal(findings.length, 3, findings.map((f) => f.msg).join("\n"));
  for (const f of findings) {
    assert.equal(f.check, "#20");
    assert.equal(f.severity, "warn");
    assert.equal(validateFinding(f).ok, true);
    assert.ok(f.id && f.id.startsWith("check:#20:"));
  }

  const salve = findings.find((f) => /salve/.test(f.msg));
  assert.ok(salve);
  assert.match(salve.msg, /Herbal Salve \(salve\) x420/);
  assert.match(salve.msg, /herbalist \(encouragement enc:herbalist:0, data\/relations\.json:38\)/);
  assert.match(salve.msg, /apothecary \(encouragement enc:apothecary:1, data\/relations\.json:70\)/);
  assert.ok(!/line 39/.test(salve.msg) && !/:39/.test(salve.msg), "should pick earliest twin line 38, not duplicate 39");

  const linen = findings.find((f) => /linen/.test(f.msg));
  assert.ok(linen);
  assert.match(linen.msg, /baker \(quest baker_1, data\/questlines\.json:15\)/);
  assert.match(linen.msg, /tailor \(encouragement enc:tailor:0, data\/relations\.json:92\)/);

  const chalk = findings.find((f) => /chalk/.test(f.msg));
  assert.ok(chalk);
  assert.match(chalk.msg, /mason asks for chalk x50 twice in encouragement/);
  assert.match(chalk.msg, /enc:mason:0 at data\/relations\.json:110/);
  assert.match(chalk.msg, /enc:mason:1 at data\/relations\.json:112/);
});

test("#21 quest-chain shape homogeneity: names chains on shared opener, flags identical sequence, skips near-misses", () => {
  const step = (trader, index, type, line) => entity({
    id: `${trader}_${index}`, kind: "quest_step", display: `${trader} ${index}`, source: src("data/quests.json", line),
    data: { trader, index, task: { type } },
  });

  // Fire opener (4/4 = 100%, only 3 step types -> hint note) + identical sequence (alpha & beta).
  const fire = makeCtx([
    step("alpha", 1, "deliver", 10), step("alpha", 2, "explore", 11),
    step("beta", 1, "deliver", 20), step("beta", 2, "explore", 21),
    step("gamma", 1, "deliver", 30), step("gamma", 2, "craft", 31),
    step("delta", 1, "deliver", 40), step("delta", 2, "explore", 41), step("delta", 3, "craft", 42),
  ]);
  const hits = runChainShapes(fire);
  assert.equal(hits.length, 2, hits.map((f) => f.msg).join("\n"));
  for (const h of hits) {
    assert.equal(h.check, "#21");
    assert.equal(h.severity, "warn");
    assert.equal(validateFinding(h).ok, true);
    assert.ok(h.id.startsWith("check:#21:"));
    assert.match(h.msg, /hint, not an error/);
  }
  const opener = hits.find((h) => h.id === "check:#21:opener:deliver:4of4:alpha+beta+delta+gamma");
  assert.ok(opener);
  for (const name of ["alpha", "beta", "gamma", "delta"]) assert.ok(opener.msg.includes(name), `should name ${name}`);
  assert.match(opener.msg, /only 3 step types in use/);
  assert.match(opener.msg, /data\/quests\.json:10/);

  const seq = hits.find((h) => h.id.startsWith("check:#21:sequence:"));
  assert.ok(seq);
  assert.match(seq.msg, /"deliver -> explore"/);
  assert.match(seq.msg, /alpha.*beta/);

  // Near-miss: 2/4 openers (50% < 75%), all sequences distinct -> no findings.
  const quiet = makeCtx([
    step("alpha", 1, "deliver", 10), step("alpha", 2, "explore", 11),
    step("beta", 1, "deliver", 20), step("beta", 2, "craft", 21),
    step("gamma", 1, "explore", 30), step("gamma", 2, "deliver", 31),
    step("delta", 1, "craft", 40), step("delta", 2, "explore", 41),
  ]);
  assert.deepEqual(runChainShapes(quiet), []);

  // Near-miss: 3/3 = 100% openers, but fewer than 4 chains -> opener check stays quiet.
  const tooFew = makeCtx([
    step("alpha", 1, "deliver", 10), step("alpha", 2, "explore", 11),
    step("beta", 1, "deliver", 20), step("beta", 2, "craft", 21),
    step("gamma", 1, "deliver", 30), step("gamma", 2, "talk", 31),
  ]);
  assert.deepEqual(runChainShapes(tooFew), []);

  // Near-miss: two 1-step chains with identical type do not fire sequence warning.
  const shortChains = makeCtx([
    step("alpha", 1, "deliver", 10),
    step("beta", 1, "deliver", 20),
  ]);
  assert.deepEqual(runChainShapes(shortChains), []);
});

test("#22 coverage is info, collapses contiguous numbered bands, and summarizes skills", () => {
  const mkLoc = (id, display, line) => entity({
    id, kind: "location", display, source: src("data/locations.json", line), data: { enemy_pool: [] },
  });
  const mkSkill = (id, display, line) => entity({
    id, kind: "skill", display, source: src("data/skills.json", line),
  });
  const ctx = makeCtx([
    mkLoc("market_square", "Market Square", 3),
    mkLoc("old_mill", "Old Mill", 20),
    mkLoc("cellar_1", "Cellar 1", 30),
    mkLoc("cellar_2", "Cellar 2", 40),
    mkLoc("cellar_3", "Cellar 3", 50),
    mkLoc("cellar_5", "Cellar 5", 60), // gap after cellar_3 -> separate single
    mkSkill("alchemy", "Alchemy", 5),
    mkSkill("fishing", "Fishing", 10),
    mkSkill("smithing", "Smithing", 15),
    entity({
      id: "alpha_1", kind: "quest_step", display: "Visit Market", source: src("data/quests.json", 4),
      data: { trader: "alpha", index: 1, task: { type: "explore", location: "market_square" } },
      links: [{ rel: "at_location", kind: "location", id: "market_square" }],
    }),
    entity({
      id: "alpha_2", kind: "quest_step", display: "Learn Alchemy", source: src("data/quests.json", 8),
      data: { trader: "alpha", index: 2, task: { type: "reach", skill: "alchemy", level: 5 } },
      links: [{ rel: "needs_skill", kind: "skill", id: "alchemy" }],
    }),
  ]);

  const findings = runQuestCoverage(ctx);
  assert.equal(findings.length, 4, findings.map((f) => f.msg).join("\n"));
  for (const f of findings) {
    assert.equal(f.check, "#22");
    assert.equal(f.severity, "info");
    assert.equal(validateFinding(f).ok, true);
    assert.ok(f.id.startsWith("check:#22:"));
  }

  const single = findings.find((f) => f.id === "check:#22:uncovered-location:old_mill");
  assert.ok(single);
  assert.match(single.msg, /Old Mill \(old_mill, data\/locations\.json:20\)/);

  const band = findings.find((f) => f.id === "check:#22:uncovered-location-band:cellar:1-3");
  assert.ok(band);
  assert.match(band.msg, /cellar_1\.\.cellar_3.*3 places.*data\/locations\.json:30-50/);

  const gap = findings.find((f) => f.id === "check:#22:uncovered-location:cellar_5");
  assert.ok(gap);

  const skills = findings.find((f) => f.id === "check:#22:uncovered-skills:fishing+smithing");
  assert.ok(skills);
  assert.match(skills.msg, /2\/3 skills.*Fishing \(fishing, data\/skills\.json:10\).*Smithing \(smithing, data\/skills\.json:15\)/);

  // Near-miss: all locations and skills covered -> zero #22 findings.
  const allCovered = makeCtx([
    mkLoc("market_square", "Market Square", 3),
    mkSkill("alchemy", "Alchemy", 5),
    entity({
      id: "alpha_1", kind: "quest_step", display: "Visit", source: src("data/quests.json", 4),
      data: { trader: "alpha", index: 1, task: { type: "explore", location: "market_square" } },
      links: [{ rel: "at_location", kind: "location", id: "market_square" }, { rel: "needs_skill", kind: "skill", id: "alchemy" }],
    }),
  ]);
  assert.deepEqual(runQuestCoverage(allCovered), []);
});

test("efiAdapter emits currency entities from trader stock rows and is deterministic", async () => {
  const files = {
    "data/traders.json": JSON.stringify({
      traders: {
        alpha: {
          display_name: "Alpha",
          static_stock: [{ item_id: "apple", cost: 5, currency: "coins" }],
          rotating_pool: [{ item_id: "pear", cost: 2, currency: "tokens" }],
        },
        beta: {
          display_name: "Beta",
          static_stock: [{ item_id: "apple", cost: 4, currency: "coins" }],
          rotating_pool: [],
        },
      },
    }, null, 2),
    "data/squad.json": JSON.stringify({
      members: [{ id: "token", callsign: "Token", name: "Pat" }],
    }, null, 2),
    "data/items.json": JSON.stringify({
      items: [
        { id: "apple", name: "Apple" },
        { id: "pear", name: "Pear" },
      ],
    }, null, 2),
  };
  const reader = {
    sha: "0123456789abcdef0123456789abcdef01234567",
    readFile: async (p) => files[p] ?? null,
    exists: async (p) => Object.hasOwn(files, p),
    listTree: async () => [],
  };
  const loaded = await efiAdapter.load(reader, reader.sha);
  const currencies = loaded.entities.filter((e) => e.kind === "currency");
  assert.deepEqual(currencies.map((c) => c.id), ["coins", "tokens"]);
  assert.deepEqual(currencies[0].data.traders, ["alpha", "beta"]);
  assert.equal(currencies[0].data.uses, 2);
  assert.equal(currencies[1].data.uses, 1);

  const snap = makeSnapshot({ project: "sample", ref: "main", sha: reader.sha, entities: loaded.entities });
  const a = await runChecks(snap, efiAdapter, { reader: null });
  const b = await runChecks(snap, efiAdapter, { reader: null });
  assert.deepEqual(a, b);
  const clash = a.filter((f) => f.check === "#17" && f.severity === "warn" && /tokens/.test(f.msg));
  assert.equal(clash.length, 1, clash.map((f) => f.msg).join("\n"));
  assert.match(clash[0].msg, /currency tokens "Tokens"/);
  assert.match(clash[0].msg, /squad token "Token"/);
});

test("#21 treats task types dialogue_node and dialogue-node as the same type", () => {
  const step = (trader, index, type, line) => entity({
    id: `${trader}_${index}`, kind: "quest_step", display: `${trader} ${index}`, source: src("data/quests.json", line),
    data: { trader, index, task: { type } },
  });
  const ctx = makeCtx([
    step("alpha", 1, "dialogue_node", 10), step("alpha", 2, "deliver", 11),
    step("beta", 1, "dialogue-node", 20), step("beta", 2, "deliver", 21),
    step("gamma", 1, "dialogue_node", 30), step("gamma", 2, "craft", 31),
    step("delta", 1, "dialogue-node", 40), step("delta", 2, "explore", 41),
  ]);
  const hits = runChainShapes(ctx);
  assert.equal(hits.length, 2, hits.map((f) => f.msg).join("\n"));
  const opener = hits.find((h) => h.id === "check:#21:opener:dialogue-node:4of4:alpha+beta+delta+gamma");
  assert.ok(opener, `expected normalized opener finding, got: ${hits.map((h) => h.id).join(", ")}`);
  assert.match(opener.msg, /4\/4 quest chains open with "dialogue-node"/);
  const seq = hits.find((h) => h.id === "check:#21:sequence:dialogue-node>deliver:alpha+beta");
  assert.ok(seq, `expected normalized sequence finding, got: ${hits.map((h) => h.id).join(", ")}`);
  assert.match(seq.msg, /"dialogue-node -> deliver"/);
});

test("#21 opener id changes when 4/4 becomes 4/5 so a dismissed opener shows again", () => {
  const step = (trader, index, type, line) => entity({
    id: `${trader}_${index}`, kind: "quest_step", display: `${trader} ${index}`, source: src("data/quests.json", line),
    data: { trader, index, task: { type } },
  });
  const fourOfFour = [
    step("alpha", 1, "deliver", 10),
    step("beta", 1, "deliver", 20),
    step("gamma", 1, "deliver", 30),
    step("delta", 1, "deliver", 40),
  ];
  const h4 = runChainShapes(makeCtx(fourOfFour)).find((h) => h.id.startsWith("check:#21:opener:"));
  const h5 = runChainShapes(makeCtx([...fourOfFour, step("epsilon", 1, "explore", 50)])).find((h) => h.id.startsWith("check:#21:opener:"));
  assert.ok(h4 && h5);
  assert.match(h4.msg, /^4\/4 quest chains open with "deliver"/);
  assert.match(h5.msg, /^4\/5 quest chains open with "deliver"/);
  assert.notEqual(h4.id, h5.id, "4/4 -> 4/5 must change id so dismissal does not hide the new ratio");
});
