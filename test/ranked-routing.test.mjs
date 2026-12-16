// Exercise a reviewed data change before the frozen indexes are built. Only
// this test process sees the synthetic scores. No docs or runtime files change.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import * as shipped from "../server/provider-registry.mjs?shipped";

const sol = "gpt-6.2-sol";
const astra = "gpt-6.3-astra";
const kimi = "opencode-go/kimi-k3.1-pro";
const fixture = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/server/provider-registry.mjs")) return result;
    const source = String(result.source).replace("export const PROVIDERS = deepFreeze(", `
      for (const row of Object.values(providerEntries).flatMap(p => p.models)) {
        if (row.id === "${sol}") {
          for (const { role } of row.bestRoles) row.roleScores[role] = { ...row.roleScores.implement, score: 100 };
        }
        if (row.id === "${astra}") row.roleScores.lead = { ...row.roleScores.implement, score: 100 };
        if (row.id === "${sol}") row.roleScores.lead.score = 99;
        if (row.id === "${kimi}") row.roleScores.implement.score = 95;
      }
      $&`);
    return { ...result, source };
  },
});
const registry = await import("../server/provider-registry.mjs");
fixture.deregister();
const { ROLE_KEYS, ROLE_PROVIDER_CHAINS, DEFAULT_TIER_LADDER, validateModelRegistry } = registry;
const { DEFAULT_PACK_PROFILES } = await import("../server/profiles.mjs");
const { resolveProfileWithFailover } = await import("../server/provider-failover.mjs");
const { priceFor } = await import("../runner/adapters/pricing.mjs");
const { ROLE_TABLE, resolveRoute } = await import("../server/role-route.mjs");
const { roleSpawnConfig, roleSpawnProfile, roleProfileLabel } = await import("../server/spawn-route.mjs");
const { roleRungs, rankSpill } = await import("../server/headroom-spill.mjs");
const { roleLandingPick } = await import("../src/roleSpawn.ts");
const now = Date.parse("2026-12-16");

test("a score edit alone promotes GPT through every role, including hidden and aliased profile labels", () => {
  assert.deepEqual(validateModelRegistry({ priceFor, now }), []);
  assert.deepEqual(ROLE_KEYS, Object.keys(ROLE_TABLE));
  for (const role of ROLE_KEYS) {
    if (role !== "implement") assert.notEqual(shipped.ROLE_PROVIDER_CHAINS[role][0], "codex", role);
    assert.equal(ROLE_PROVIDER_CHAINS[role][0], "codex", role);
    const label = roleProfileLabel(role);
    const expected = role === "lead" ? astra : sol;
    assert.equal(resolveRoute({ role, now }).model, expected, role);
    assert.equal(roleSpawnProfile(label, { now }).profile.model, expected, label);
    assert.equal(roleSpawnConfig(label, { now }).spawnCfg.model, expected, label);
    assert.equal(roleLandingPick(role, ROLE_TABLE[role], DEFAULT_TIER_LADDER, "normal", null).model, expected, role);
  }
  for (const alias of ["Lead", "Brainstorm", "Buddy"]) {
    const expected = alias === "Lead" ? astra : sol;
    assert.equal(resolveRoute({ role: alias }).model, expected, alias);
    assert.equal(resolveProfileWithFailover(alias, DEFAULT_PACK_PROFILES, []).profile.model, expected, alias);
  }
  assert.equal(resolveRoute({ role: "Reviewer" }).model, "gemini-4-neon", "fixed legacy alias remains pinned");
  assert.equal(resolveRoute({ role: "Worker" }).model, "claude-sonnet-5-5");
});

test("higher-scored Sol cannot displace a held Tier A fit or break review independence", () => {
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    for (const role of ["lead", "brainstorm", "implement", "review"]) {
      assert.equal(resolveRoute({ role, stakes, caps: ["antigravity-cli", "agy-claude", "claude"] }).model, astra, role);
    }
    const hit = roleSpawnProfile("Review", { stakes, writerFamilies: ["codex"] });
    assert.equal(hit.route.tier, "top");
    assert.equal(hit.route.spill.exclusions.codex, "writer-family");
    assert.equal(hit.profile.model, "gemini-4-neon");
    const pin = roleSpawnProfile("Review", { stakes, writerFamilies: ["codex"], override: { model: sol } });
    assert.equal(pin.reviewWaits.kind, "pinned");
  }
  assert.equal(roleSpawnProfile("Review", { writerFamilies: ["codex"] }).profile.model, "gemini-4-neon");
  assert.equal(roleSpawnProfile("Review", { writerFamilies: ["unknown"] }).reviewWaits.kind, "unknown");
});

test("same-pool score beats cost, and a spill ranks eligible scores before margin", () => {
  const role = "implement";
  const pool = registry.OPENCODE_GO_POOL;
  const quota = { [pool]: { usedPct: 59, hard: 95 }, claude: { usedPct: 1, hard: 95 } };
  const rungs = roleRungs(pool, "mid", role, DEFAULT_TIER_LADDER[pool].mid);
  assert.equal(rungs[0].model, kimi);
  assert.ok(rungs[0].cost > rungs[1].cost);
  assert.equal(resolveRoute({ role, caps: ["codex"], quota }).model, kimi);
  assert.equal(resolveRoute({ role, caps: ["codex"], quota: { claude: quota.claude } }).provider, "claude");
  assert.equal(resolveRoute({ role, caps: ["codex", pool], quota }).provider, "claude");
  assert.equal(resolveRoute({ role, caps: ["codex"], quota, slots: { state: p => ({ count: p === pool ? 36 : 0 }) } }).provider, "claude");
  for (const mode of ["manual-only", "off"]) {
    const routingModes = { modelModes: { [sol]: mode, [kimi]: mode } };
    assert.equal(resolveRoute({ role, routingModes, caps: ["antigravity-cli", "agy-claude", "claude"] }).model, "opencode-go/minimax-m3");
  }
  assert.equal(resolveRoute({ role: "pre-check", caps: ["codex"], modality: "image" }).model, "opencode-go/glm-5.3-flash");
  assert.equal(resolveRoute({ role: "pre-check", stakes: "mechanical" }).model, sol);
  assert.equal(resolveRoute({ role, explicit: { provider: "claude" } }).provider, "claude");
  const roles = { [role]: { ...ROLE_TABLE[role], providers: ["antigravity-cli", "codex"] } };
  assert.equal(resolveRoute({ role }, { roles }).provider, "antigravity-cli");
});

test("ties use margin, effective cost, then stable order, and zero outranks missing", () => {
  const candidate = (pool, score, margin = 10) => ({
    pool, margin, model: pool, row: { id: pool, roleScores: { review: { score } } },
  });
  const lookup = id => ({ input: id === "costly" ? 10 : 1, output: 1 });
  const pick = (...cs) => rankSpill(cs, { role: "review", force: true, now, lookup }).chosen;
  assert.equal(pick(candidate("first", 0), candidate("costly", 1)), "costly");
  assert.equal(pick(candidate("first", 1), candidate("costly", 1, 11)), "costly");
  assert.equal(pick(candidate("costly", 1), candidate("first", 1), candidate("last", 1)), "first");
  assert.equal(pick({ pool: "unknown", row: { id: "unknown" }, margin: 80 }, candidate("costly", 0)), "costly");

});
