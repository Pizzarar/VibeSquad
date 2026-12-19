// medium-all (owner 12-19 11:44 AM ET): Lead/Brainstorm and tierA writers resolve to medium; only tierA Review/UX Review stay high.
import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDERS } from "../server/provider-registry.mjs";
import { resolveRoute } from "../server/role-route.mjs";

const POOLS = ["claude", "antigravity-cli", "codex"];
const route = (role, stakes, pool) => resolveRoute({ role, stakes, lane: "feat", explicit: { provider: pool } });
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
