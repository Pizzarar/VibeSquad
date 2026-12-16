import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { priceFor } from "../runner/adapters/pricing.mjs";
import {
  DEFAULT_TIER_LADDER, ROLE_KEYS, ROLE_PROVIDER_CHAINS, effectiveRoleScore, modelRows, registryRow, validateModelRegistry,
} from "../server/provider-registry.mjs";
import { roleRungs, rankRoleWalk, rankSpill } from "../server/headroom-spill.mjs";
import { ROLE_TABLE, resolveRoute } from "../server/role-route.mjs";
import { normalizeRoles } from "../server/profiles-v2.mjs";
import { effectiveWalkOrder, landingPick } from "../src/roleSpawn.ts";

const normal = { stakes: "normal", tier: "mid" };
const role = "implement";
const gemini = "antigravity-cli";
const go = "opencode-go";
const hosted = "agy-claude";
const neon = "gemini-4-neon";
const sonnet = "claude-sonnet-5-5";
const carbon = "gemini-4-carbon";
const now = Date.parse("2026-12-16T20:13:45.942Z");

test("reviewed 1216 table covers every supported pair and exact primary and web anchors", () => {
  const path = "docs/lanes/usage/MODEL_RESEARCH_1216.md";
  const lines = readFileSync(new URL("../" + path, import.meta.url), "utf8").split(/\r?\n/);
  const cells = line => line.split("|").slice(1, -1).map(s => s.replaceAll("`", "").trim());
  const proposals = lines.slice(176, 273).map(cells);
  const anchors = lines.slice(276, 291).map(cells);
  const pairs = modelRows().flatMap(row => {
    const supported = ROLE_KEYS.filter(key => row.status === "active" &&
      row.bestRoles.some(b => b.role === "*" || b.role === key));
    assert.deepEqual(Object.keys(row.roleScores ?? {}).sort(), supported.sort(), row.id);
    return supported.map(key => row.id + "/" + key);
  });
  assert.equal(pairs.length, 97);
  assert.deepEqual(proposals.map(([id, key]) => id + "/" + key).sort(), pairs.sort());
  for (const [id, key, score, basis, n, asOf] of proposals) {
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

test("only normal/mid Implement uses the measured cohort, including through effort aliases", () => {
  for (const [id, score, n, prior, date] of [
    [neon, 87, 64, 86, "2026-11-18"], [sonnet, 82, 277, 85, "2026-09-28"], [carbon, 69, 40, 68, "2026-11-10"],
  ]) {
    const row = registryRow(id);
    assert.deepEqual(effectiveRoleScore(row, role, normal),
      { score, n, basis: "measured", asOf: "2026-12-16", scoreSource: row.scoreSource });
    for (const scope of [undefined, { tier: "mid" }, { stakes: "normal" }, { ...normal, requestedTier: "top" },
      { ...normal, stakes: "mechanical" }, { ...normal, tier: "cheap" }, { ...normal, tier: "top" },
      { stakes: "tierA-security", tier: "top" }, { stakes: "tierA-invariant", tier: "top" }]) {
      assert.deepEqual(effectiveRoleScore(registryRow(id + "[high]"), role, scope),
        { score: prior, n: 0, basis: "web", asOf: date, scoreSource: row.webScoreSource });
    }
  }
  assert.equal(effectiveRoleScore(registryRow(sonnet + "-medium"), role, normal).score, 85);
  assert.equal(effectiveRoleScore(registryRow("gemini-4-neon-low"), role, { stakes: "mechanical", tier: "cheap" }).score, 86);
  assert.deepEqual(roleRungs(gemini, "mid", role, { model: carbon }, normal), []);
});

test("rung, walk, spill and UI agree on the qualified cell and on cross-tier fallback", () => {
  const ladder = DEFAULT_TIER_LADDER;
  const expected = [gemini, hosted, go, "claude", "codex"];
  assert.deepEqual(ROLE_PROVIDER_CHAINS.implement, [gemini, "claude", go, "codex"]);
  assert.deepEqual(resolveRoute({ role, now }).walk, expected);
  assert.deepEqual(effectiveWalkOrder(ROLE_TABLE.implement, ladder, "normal"), expected);
  const capped = [gemini, hosted];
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
  assert.equal(resolveRoute({ role, stakes: "mechanical" }).model, "gemini-4-hydrogen-low");
});

test("scoped evidence requires a valid measurement, distinct anchor and web baseline", () => {
  const row = registryRow(neon);
  const check = patch => validateModelRegistry({
    priceFor, rows: [{ ...row, ...patch }], chains: {}, ladder: {}, tiers: {}, modelIdsSource: "", disabledProviders: [], now,
  });
  assert.deepEqual(check({}), []);
  for (const patch of [{ n: 19 }, { n: 0, basis: "web" }, { score: 101 }, { asOf: "2026-02-29" }]) {
    assert.match(check({ implementNormalMid: { ...row.implementNormalMid, ...patch } }).join(), /implementNormalMid/);
  }
  for (const webScoreSource of [undefined, row.scoreSource, registryRow(sonnet).webScoreSource]) {
    assert.match(check({ webScoreSource }).join(), /webScoreSource/);
  }
  assert.match(check({ roleScores: { implement: row.implementNormalMid } }).join(), /implementNormalMid/);
});

test("on load only an exact previous default adopts the new Implement order", () => {
  const load = providers => normalizeRoles({ implement: { providers } }).implement;
  const prior = ["codex", go, "claude", gemini];
  const upgraded = load(prior);
  assert.deepEqual(upgraded.providers, ROLE_TABLE.implement.providers);
  assert.deepEqual(load([...prior].reverse()).providers, [...prior].reverse());
  assert.equal(resolveRoute({ role, now }, { roles: { implement: upgraded } }).model, neon);
});
