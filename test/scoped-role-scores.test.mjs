import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { priceFor } from "../runner/adapters/pricing.mjs";
import {
  DEFAULT_TIER_LADDER, GROK_SUB_PREFIX, ROLE_KEYS, ROLE_PROVIDER_CHAINS, compareRoleRank, effectiveRoleScore, modelRows, registryRow, validateModelRegistry,
} from "../server/provider-registry.mjs";
import { roleRungs, rankRoleWalk, rankSpill } from "../server/headroom-spill.mjs";
import { ROLE_TABLE, resolveRoute } from "../server/role-route.mjs";
import { normalizeRoles } from "../server/profiles-v2.mjs";
import { effectiveWalkOrder, landingPick } from "../src/roleSpawn.ts";

const normal = { stakes: "normal", tier: "mid" };
const cell = "implement|normal|mid";
const role = "implement";
const gemini = "antigravity-cli";
const go = "opencode-go";
const hosted = "agy-claude";
const neon = "gemini-4-neon";
const sonnet = "claude-sonnet-5-5";
const carbon = "gemini-4-carbon";
const now = Date.parse("2026-12-16T20:13:45.942Z");

const cells = line => line.split("|").slice(1, -1).map(s => s.replaceAll("`", "").trim());

test("reviewed 1216 table covers every supported pair and exact primary and web anchors", () => {
  const path = "docs/lanes/usage/MODEL_RESEARCH_1216.md";
  const lines = readFileSync(new URL("../" + path, import.meta.url), "utf8").split(/\r?\n/);
  const proposals = lines.slice(176, 273).map(cells);
  const anchors = lines.slice(276, 291).map(cells);
  const agyAllowed = new Set(["review", "ux-review", "planner"]);
  const agyModels = new Set(["claude-opus-5-5-high", "claude-sonnet-5-5-medium"]);
  // idea-3109: Astra is no longer a Codex Lead rung (Sol is), so its 1216 lead cell is archived like its review cell.
  const archived = ([id, role]) => (id === "gpt-6.3-astra" && (role === "review" || role === "lead"))
    || (agyModels.has(id) && !agyAllowed.has(role));
  assert.deepEqual(proposals.filter(([id, role]) => id === "gpt-6.3-astra" && role === "review"), [["gpt-6.3-astra", "review", "73", "web", "0", "2026-12-11"]]);
  const activeProposals = proposals.filter(proposal => !archived(proposal));
  const pairs = modelRows().flatMap(row => {
    if (/^docs\/lanes\/usage\/MODEL_RESEARCH_1218B?\.md#L/.test(row.scoreSource ?? "")) return [];
    if (row.id === "gemini-4-hydrogen-medium" && row.scoreSource === "docs/lanes/model-agnostic-ops/ROLE_FIT_MAP.md#L30") return []; // Added after 1216 scorecard for idea-3050 Lead bake-off.
    if (row.id === "gemini-helium-high" && row.scoreSource === "docs/lanes/usage/MODEL_RESEARCH_1222.md#L21") return []; // Owner 2026-12-22 ET: main builder for normal Implement.
    if (row.id === "claude-opus-5-6" && row.scoreSource === "docs/lanes/model-agnostic-ops/ROLE_FIT_MAP.md#L31") return []; // Added 12-21 (idea-3138) after the 1216 scorecard; web priors carry over the Opus 5.5 scores until 5.6 has runs.
    if (row.id === GROK_SUB_PREFIX + "grok-4.7") return []; // Activated after the 1216 scorecard without a score.
    const supported = ROLE_KEYS.filter(key => row.status === "active" &&
      row.bestRoles.some(b => b.role === "*" || b.role === key));
    assert.deepEqual(Object.keys(row.roleScores ?? {}).sort(), supported.sort(), row.id);
    return supported.map(key => row.id + "/" + key);
  });
  assert.equal(pairs.length, 81);
  assert.deepEqual(activeProposals.map(([id, key]) => id + "/" + key).sort(), pairs.sort());
  for (const [id, key, score, basis, n, asOf] of activeProposals) {
    const row = registryRow(id);
    const { scoreSource, ...entry } = effectiveRoleScore(row, key, normal);
    assert.deepEqual(entry, { score: Number(score), basis, n: Number(n), asOf }, id + "/" + key);
    assert.equal(scoreSource, basis === "web" ? row.webScoreSource ?? row.scoreSource : row.scoreSource);
  }
  assert.equal(new Set(anchors.map(([id]) => id)).size, 15);
  for (const [id, primary, supporting] of anchors) {
    const row = registryRow(id);
    assert.equal(row.scoreSource, primary);
    assert.equal(row.webScoreSource, supporting === "—" ? undefined : supporting);
    for (const source of [primary, row.webScoreSource].filter(Boolean)) {
      const [file, line] = source.split("#L");
      assert.equal(file, path);
      assert.equal(cells(lines[Number(line) - 1])[0], id);
    }
  }
});

test("1218 xAI web priors match exactly the ten researched cells without measured scores", () => {
  const path = "docs/lanes/usage/MODEL_RESEARCH_1218.md";
  const lines = readFileSync(new URL("../" + path, import.meta.url), "utf8").split(/\r?\n/);
  const proposals = lines.slice(46, 56).map(cells);
  const rows = modelRows().filter(row => row.id.startsWith("xai/"));
  assert.equal(rows.flatMap(row => Object.keys(row.roleScores ?? {})).length, 10);
  for (const [id, role, score, basis, n, asOf] of proposals) {
    const row = registryRow(id);
    assert.ok(["watch", "off"].includes(row.status));
    assert.equal(row.measuredScores, undefined);
    assert.equal(row.scoreSource, path + "#L" + (47 + proposals.findIndex(([model]) => model === id)));
    assert.deepEqual(effectiveRoleScore(row, role, normal),
      { score: Number(score), basis, n: Number(n), asOf, scoreSource: row.scoreSource }, id + "/" + role);
  }
});

test("1218B Helium has the four researched web priors", () => {
  const path = "docs/lanes/usage/MODEL_RESEARCH_1218B.md";
  const lines = readFileSync(new URL("../" + path, import.meta.url), "utf8").split(/\r?\n/);
  const row = registryRow("gemini-helium-medium");
  assert.equal(row.status, "active");
  assert.equal(row.scoreSource, path + "#L32");
  assert.equal(row.measuredScores, undefined);
  assert.equal(registryRow("gemini-4-hydrogen-low").status, "active");
  assert.equal(registryRow("gemini-4-hydrogen-low").replacedBy, undefined);
  const proposals = lines.slice(31, 35).map(cells);
  assert.equal(Object.keys(row.roleScores).length, proposals.length);
  for (const [id, key, score, basis, n, asOf] of proposals) {
    assert.equal(row.id, id);
    assert.deepEqual(row.roleScores[key], { score: Number(score), basis, n: Number(n), asOf });
  }
});

test("only normal/mid Implement uses the measured cohort, including through effort aliases", () => {
  assert.deepEqual(modelRows().filter(row => row.measuredScores).map(row => row.id).sort(), [sonnet, carbon, neon]);
  for (const [id, score, n, prior, date] of [
    [neon, 87, 64, 86, "2026-11-18"], [sonnet, 82, 277, 85, "2026-09-28"], [carbon, 69, 40, 68, "2026-11-10"],
  ]) {
    const row = registryRow(id);
    assert.deepEqual(Object.keys(row.measuredScores), [cell]);
    assert.equal(row.implementNormalMid, row.measuredScores[cell]);
    assert.deepEqual(effectiveRoleScore(row, role, normal),
      { score, n, basis: "measured", asOf: "2026-12-16", scoreSource: row.scoreSource });
    for (const scope of [undefined, { tier: "mid" }, { stakes: "normal" }, { ...normal, requestedTier: "top" },
      { ...normal, stakes: ["normal"] }, { ...normal, tier: ["mid"] },
      { ...normal, stakes: "mechanical" }, { ...normal, tier: "cheap" }, { ...normal, tier: "top" },
      { stakes: "tierA-security", tier: "top" }, { stakes: "tierA-invariant", tier: "top" }]) {
      assert.deepEqual(effectiveRoleScore(registryRow(id + "[high]"), role, scope),
        { score: prior, n: 0, basis: "web", asOf: date, scoreSource: row.webScoreSource });
    }
  }
  assert.equal(effectiveRoleScore(registryRow(sonnet + "-medium"), role, normal), undefined);
  assert.equal(effectiveRoleScore(registryRow(sonnet + "-medium"), "review", normal).score, 70);
  assert.equal(effectiveRoleScore(registryRow("gemini-4-neon-low"), role, { stakes: "mechanical", tier: "cheap" }).score, 86);
  assert.deepEqual(roleRungs(gemini, "mid", role, { model: carbon }, normal), []);
});

test("changing the Implement measurement cannot reorder static, Tier A or mechanical comparisons", () => {
  const rows = modelRows().filter(row => row.status === "active");
  // Force a rank reversal in the measured cell so a leak also breaks the order outside it.
  const order = (key, scope, score) => rows.map(row => ({
    ...scope, row: row.id === neon
      ? { ...row, measuredScores: { [cell]: { ...row.measuredScores[cell], score } } }
      : row,
  })).sort((a, b) => compareRoleRank(a, b, key)).map(c => c.row.id);
  assert.notDeepEqual(order(role, normal, 0), order(role, normal, 100));
  for (const scope of [{}, { stakes: "tierA-invariant", tier: "top" }, { stakes: "tierA-security", tier: "top" },
    { stakes: "mechanical", tier: "cheap" }, { ...normal, requestedTier: "cheap" }]) {
    assert.equal(effectiveRoleScore(registryRow(neon), role, scope).score, 86);
    for (const key of ROLE_KEYS) assert.deepEqual(order(key, scope, 0), order(key, scope, 100), key);
  }
});

test("a second cell in a fixture selects only its own role, stakes and requested tier", () => {
  const row = registryRow(neon);
  const measured = { ...row.measuredScores[cell], score: 95 };
  const fixture = { ...row, measuredScores: { ...row.measuredScores, "review|normal|mid": measured } };
  assert.equal(effectiveRoleScore(fixture, "review", normal).score, 95);
  assert.equal(effectiveRoleScore(fixture, role, normal).score, 87);
  for (const scope of [{ ...normal, stakes: "mechanical" }, { ...normal, tier: "top" }, { ...normal, requestedTier: "top" }]) {
    assert.equal(effectiveRoleScore(fixture, "review", scope).score, row.roleScores.review.score);
  }
});

test("rung, walk, spill and UI agree on the qualified cell and on cross-tier fallback", () => {
  const ladder = DEFAULT_TIER_LADDER;
  const expected = [gemini, go, "claude", "codex"];
  assert.deepEqual(ROLE_PROVIDER_CHAINS.implement, [gemini, "claude", go, "codex"]);
  assert.deepEqual(resolveRoute({ role, now }).walk, expected);
  assert.deepEqual(effectiveWalkOrder(ROLE_TABLE.implement, ladder, "normal"), expected);
  const capped = [gemini];
  assert.equal(resolveRoute({ role, caps: capped, now }).provider, go);
  assert.equal(landingPick(ROLE_TABLE.implement, ladder, "normal", { capped }).provider, go);
  for (const [options, winner] of [[normal, go], [{ ...normal, requestedTier: "cheap" }, "claude"], [{}, "claude"]]) {
    const pick = pool => roleRungs(pool, "mid", role, ladder[pool].mid, options)[0];
    const pools = ["claude", go];
    assert.equal(rankRoleWalk(pools, role, pick)[0], winner);
    assert.equal(rankSpill(pools.map(pool => ({ pool, ...pick(pool) })), { role, force: true }).chosen, winner);
  }
  // Make the web tie observable. A leaked +1 for Neon would beat the cheaper Astra.
  const lookup = id => ({ input: id === "gpt-6.3-astra" ? 1 : 10, output: 1 });
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    assert.equal(resolveRoute({ role, stakes, lookup }).model, "gpt-6.3-astra");
    assert.equal(resolveRoute({ role, stakes, lookup, caps: ["codex"] }).model, neon);
  }
  assert.equal(resolveRoute({ role, stakes: "mechanical" }).model, "gemini-helium-medium");
});

test("scoped evidence requires a valid measurement, distinct anchor and web baseline", () => {
  const row = registryRow(neon);
  const entry = row.measuredScores[cell];
  const check = patch => validateModelRegistry({
    priceFor, rows: [{ ...row, ...patch }], chains: {}, ladder: {}, tiers: {}, modelIdsSource: "", disabledProviders: [], now,
  });
  assert.deepEqual(check({}), []);
  const withCell = (key, patch) => ({ measuredScores: { [key]: { ...entry, ...patch } } });
  assert.deepEqual(check(withCell(cell, { n: 20 })), []);
  const second = patch => ({ measuredScores: { ...row.measuredScores, "review|normal|mid": { ...entry, ...patch } } });
  assert.deepEqual(check(second({})), []);
  assert.match(check(second({ n: 19 })).join(), /review\|normal\|mid.*n>=20/);
  for (const patch of [{ n: 19 }, { n: 0, basis: "web" }, { score: 101 }, { asOf: "2026-02-29" }]) {
    assert.match(check(withCell(cell, patch)).join(), /measuredScores/);
  }
  for (const key of ["implement|normal", cell + "|", "unknown|normal|mid", "implement|wrong|mid", "implement|normal|wrong"]) {
    assert.match(check(withCell(key)).join(), /expected role\|stakes\|tier/);
  }
  for (const measuredScores of [undefined, null, [], {}]) {
    assert.match(check({ measuredScores }).join(), /non-empty cell map/);
  }
  for (const scoreSource of [undefined, registryRow(sonnet).scoreSource, row.scoreSource.replace("#L21", "#L99999")]) {
    assert.match(check({ scoreSource }).join(), /scoreSource/);
  }
  for (const webScoreSource of [undefined, row.scoreSource, registryRow(sonnet).webScoreSource]) {
    assert.match(check({ webScoreSource }).join(), /webScoreSource/);
  }
  assert.match(check({ roleScores: { implement: entry } }).join(), /web prior/);
  assert.match(check({ roleScores: { review: row.roleScores.review } }).join(), /web prior/);
});

test("on load only an exact previous default adopts the new Implement order", () => {
  const load = providers => normalizeRoles({ implement: { providers } }).implement;
  const prior = ["codex", go, "claude", gemini];
  const upgraded = load(prior);
  assert.deepEqual(upgraded.providers, ROLE_TABLE.implement.providers);
  assert.deepEqual(load([...prior].reverse()).providers, [...prior].reverse());
  assert.equal(resolveRoute({ role, now }, { roles: { implement: upgraded } }).model, "gemini-helium-high");
});
