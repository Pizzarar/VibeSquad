// medium-all (owner 12-19 11:44 AM ET): Lead/Brainstorm and tierA writers resolve to medium; only tierA Review/UX Review stay high.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pickModel } from "../runner/adapters/acp.mjs";
import { loadRoles } from "../server/profiles-v2.mjs";
import { AGY_CLAUDE_FAMILY, PROVIDERS, resolveModelRequest } from "../server/provider-registry.mjs";
import { resolveRoute } from "../server/role-route.mjs";

const POOLS = ["claude", "antigravity-cli", "codex"];
// Hermetic: no live routing modes, caps or advertised-model cache.
const HERMETIC = { routingModes: {}, caps: [], advertisedModels: {} };
const route = (role, stakes, pool, opts) => resolveRoute({ role, stakes, lane: "feat", ...HERMETIC, explicit: { provider: pool } }, opts);
const eff = (role, stakes, pool) => route(role, stakes, pool).effort;

test("lead and brainstorm resolve medium on every pool, at normal and tierA stakes", () => {
  for (const pool of POOLS) for (const role of ["lead", "brainstorm"]) for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
    assert.equal(eff(role, stakes, pool), "medium", `${role}/${stakes}/${pool}`);
  }
});

test("tierA Implement and Planner keep the top model but drop to medium", () => {
  const top = { claude: "claude-opus-5-5", "antigravity-cli": "gemini-4-neon", codex: "gpt-6.3-astra" };
  for (const pool of POOLS) for (const stakes of ["tierA-security", "tierA-invariant"]) {
    for (const role of ["implement", "planner"]) {
      const r = route(role, stakes, pool);
      assert.equal(r.effort, "medium", `${role}/${stakes}/${pool}`);
      assert.equal(r.tier, "top");
    }
    assert.equal(route("implement", stakes, pool).model, top[pool], `${stakes}/${pool}`);
  }
});

test("tierA Review and UX Review keep high", () => {
  for (const pool of POOLS) for (const stakes of ["tierA-security", "tierA-invariant"]) for (const role of ["review", "ux-review"]) {
    assert.equal(eff(role, stakes, pool), "high", `${role}/${stakes}/${pool}`);
  }
});

test("normal Implement and Review are unchanged (medium, mid tier)", () => {
  for (const pool of POOLS) for (const role of ["implement", "review"]) {
    const r = route(role, "normal", pool);
    assert.deepEqual([r.effort, r.tier], ["medium", "mid"], `${role}/${pool}`);
  }
});

test("an explicit effort still wins over the medium-all cap", () => {
  const r = resolveRoute({ role: "implement", stakes: "tierA-security", explicit: { provider: "claude", effort: "high" } });
  assert.equal(r.effort, "high");
  const l = resolveRoute({ role: "lead", stakes: "normal", lane: "feat", explicit: { provider: "codex", effort: "high" } });
  assert.equal(l.effort, "high");
});

test("registry: no coordinator effort above medium", () => {
  for (const [id, p] of Object.entries(PROVIDERS)) if (p.coordinator?.effort) assert.equal(p.coordinator.effort, "medium", id);
});

// H1: the launch path selects the advertised id for the routed effort (agy-claude effort-bound ids, Neon dash variants).
const ids = (base, levels = ["low", "medium", "high"]) => levels.map(e => ({ modelId: `${base}-${e}` }));

test("launch: agy-claude tierA writer routes medium and launches the -medium sibling; tierA Review launches -high", () => {
  const adv = ids("claude-opus-5-5");
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    for (const [role, effort] of [["implement", "medium"], ["planner", "medium"], ["review", "high"], ["ux-review", "high"]]) {
      const r = route(role, stakes, AGY_CLAUDE_FAMILY);
      assert.equal(r.provider, AGY_CLAUDE_FAMILY, `${role}/${stakes}`);
      assert.equal(r.effort, effort, `${role}/${stakes}`);
      assert.equal(pickModel(r.model, adv, r.effort), `claude-opus-5-5-${effort}`, `${role}/${stakes}`);
    }
  }
});

test("launch: Neon with every variant advertised launches the variant of the routed effort", () => {
  const adv = ids("gemini-4-neon");
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    for (const role of ["review", "ux-review", "implement", "lead"]) {
      const r = route(role, stakes, "antigravity-cli");
      assert.equal(r.model, "gemini-4-neon");
      assert.equal(pickModel(r.model, adv, r.effort), `gemini-4-neon-${r.effort}`, `${role}/${stakes}`);
    }
  }
  // No effort (or an effort the catalog lacks) keeps the old medium-first pick.
  assert.equal(pickModel("gemini-4-neon", adv), "gemini-4-neon-medium");
  assert.equal(pickModel("gemini-4-neon", ids("gemini-4-neon", ["low", "medium"]), "high"), "gemini-4-neon-medium");
});

test("launch: the effort swap never leaves the advertised catalog or rewrites fallback / route ids", () => {
  // Sibling not advertised: the exact effort-bound id stays.
  assert.equal(resolveModelRequest("claude-opus-5-5-high", [{ modelId: "claude-opus-5-5-high" }], "medium"), "claude-opus-5-5-high");
  // A cheap fallback id (not a registry row id) is never upgraded by the route's effort.
  assert.equal(resolveModelRequest("gemini-4-neon-low", ids("gemini-4-neon"), "medium"), "gemini-4-neon-low");
  // A routeId row (Helium) is exact.
  assert.equal(resolveModelRequest("gemini-helium-medium", ids("gemini-helium"), "high"), "gemini-helium-medium");
  // Codex brackets keep their own rule.
  assert.equal(resolveModelRequest("gpt-6.3-astra", [{ id: "gpt-6.3-astra[medium]" }, { id: "gpt-6.3-astra[high]" }], "high"), "gpt-6.3-astra[high]");
});

// H2: a saved v2 role holding the old shipped Codex coordinator mode is not a user override.
function savedRoles(modes) {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp"), "medium-all-"));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "profiles.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 2, roles: {
    lead: { name: "Lead", modes: { codex: modes.lead } },
    brainstorm: { name: "Brainstorm", modes: { codex: modes.brainstorm } },
  } }));
  return loadRoles(path).roles;
}

test("saved v2 modes: the retired Codex { default, high } coordinator mode yields to the registry medium", () => {
  const roles = savedRoles({ lead: { modeId: "default", effort: "high" }, brainstorm: { modeId: "default", effort: "high" } });
  for (const role of ["lead", "brainstorm"]) {
    assert.equal(roles[role].modes.codex.effort, "medium", role);
    for (const stakes of ["normal", "tierA-security"]) {
      const r = route(role, stakes, "codex", { roles });
      assert.deepEqual([r.model, r.effort], ["gpt-6.3-astra", "medium"], `${role}/${stakes}`);
    }
  }
});

test("saved v2 modes: a genuine user effort still wins", () => {
  const roles = savedRoles({ lead: { modeId: "default", effort: "xhigh" }, brainstorm: { modeId: "default", effort: "low" } });
  assert.equal(route("lead", "normal", "codex", { roles }).effort, "xhigh");
  assert.equal(route("brainstorm", "normal", "codex", { roles }).effort, "low");
});

test("mechanical stakes never resolve high for any role", () => {
  for (const pool of POOLS) for (const role of ["implement", "planner", "review", "ux-review", "lead", "brainstorm"]) {
    assert.notEqual(eff(role, "mechanical", pool), "high", `${role}/${pool}`);
  }
});

test("legacy Review - Sonnet / Review - Gemini / UX Reviewer - Opus spellings keep high at tierA, medium at normal", () => {
  for (const name of ["Review - Sonnet", "Review - Gemini", "UX Reviewer - Opus", "UX Review", "ux-review"]) {
    for (const stakes of ["tierA-security", "tierA-invariant"]) {
      const r = resolveRoute({ role: name, stakes, ...HERMETIC });
      assert.deepEqual([r.effort, r.tier], ["high", "top"], `${name}/${stakes}`);
    }
    assert.equal(resolveRoute({ role: name, stakes: "normal", ...HERMETIC }).effort, "medium", name);
  }
});
