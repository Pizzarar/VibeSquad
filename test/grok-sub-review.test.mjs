import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TIER_LADDER, GROK_SUB_POOL as sub, automaticRung, familyLines, modelRows, registryRow,
  validateModelRegistry,
} from "../server/provider-registry.mjs";
import { eligibleReviewersForWriter } from "../server/review-eligibility.mjs";
import { crossLineVerdict } from "../server/review-writer.mjs";
import { ROLE_TABLE, resolveRoute } from "../server/role-route.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";

const tierA = ["tierA-security", "tierA-invariant"];
const next = "antigravity-cli";
const roles = { review: { ...ROLE_TABLE.review, providers: [sub, next] } };
const now = Date.now();
const usageList = [{ id: sub, usedPct: 10, checkedAt: now }];
const opts = { roles, caps: [], usageList, now };
const eligible = (writer, extra) => eligibleReviewersForWriter(writer, { ...opts, ...extra }).eligible;

// Exercise the route after promotion without activating any real model.
// A customRow exists only in memory. Stored ladder overrides carry no row.
function rung(model, tier) {
  const bestRoles = tier === "mid" ? registryRow("grok-4.7").trialRoles : [{ role: "review", stakes: tier }];
  return { model, customRow: { id: model, pool: sub, family: "grok", status: "active", bestRoles } };
}

test("Grok shadow reviews require a normal explicit pick and cannot grant other roles or self-review", () => {
  const override = { provider: "grok", model: "grok-4.7" };
  assert.equal(DEFAULT_TIER_LADDER[sub], undefined);
  assert.equal(resolveRoute({ role: "review", explicit: { provider: sub } }).reason, "inactive-or-role-tier");
  for (const model of ["grok-4.7", "grok-sub/grok-4.6", "grok-9.9"]) {
    const ladder = { [sub]: { mid: { model } } };
    assert.deepEqual(eligible("claude", { ladder }), []);
  }
  for (const writer of ["claude", "codex"]) {
    const result = roleSpawnProfile("Review", { writerFamilies: [writer], override });
    assert.deepEqual([result.route.provider, result.profile.model, result.profile.modeId], [sub, override.model, "ask"]);
  }
  for (const stakes of [...tierA, "mechanical"]) {
    for (const model of ["grok-4.7", "grok-4.6", "grok-sub/grok-4.20"]) {
      const result = roleSpawnProfile("Review", { stakes, writerFamilies: ["claude"], override: { ...override, model } });
      assert.equal(result.profile, null);
      assert.ok(result.refusal);
    }
  }
  for (const role of ["lead", "brainstorm", "implement", "ux-review"]) {
    assert.equal(resolveRoute({ role, explicit: override }).reason, "inactive-or-role-tier", role);
  }
  assert.equal(resolveRoute({ role: "pre-check", explicit: override }).provider, sub);
  const self = roleSpawnProfile("Review", { writerFamilies: ["grok"], override });
  assert.equal(self.reviewWaits.kind, "pinned");
  assert.equal(self.profile, null);
});

test("an independent Grok rung skips Grok writers and spills to the next family on cap", () => {
  const ladder = { [sub]: { mid: rung("grok-9.9", "mid") }, [next]: DEFAULT_TIER_LADDER[next] };
  const pools = (writer, caps) => eligible(writer, { ladder, caps }).map(r => r.pool);
  const review = (writer, caps) => roleSpawnProfile("Review", { roles, ladder, writerFamilies: [writer], caps });
  for (const writer of ["claude", "codex"]) {
    assert.deepEqual(pools(writer, []), [sub, next]);
    assert.equal(review(writer, []).route.provider, sub);
    assert.deepEqual(pools(writer, [sub]), [next]);
    assert.equal(review(writer, [sub]).route.provider, next);
    assert.deepEqual(pools(writer, [sub, next]), []);
  }
  assert.deepEqual(pools("grok", []), [next]);
  assert.deepEqual(pools("grok", [next]), []);
  assert.equal(review("grok", [next]).profile, null);
  assert.equal(crossLineVerdict({ family: "grok", writers: ["grok"], reviewerModel: "grok-4.7",
    writerModels: ["4.6"], writerModelsKnown: true, records: [["4.6"]], caps: ROLE_TABLE.review.providers }).ok, false);
});

test("Tier A rejects 4.20 even without reviewLines and preserves families without lines", () => {
  assert.deepEqual(familyLines("grok").reviewLines, []);
  // Use the same synthetic active fit on both lines to isolate the floor
  // from the trial ceiling and the separate E3 registry validation.
  for (const [model, allowed] of [["grok-4.7", true], ["grok-4.20", false]]) {
    assert.equal(automaticRung(sub, "top", "review", model, "top", rung(model, "top").customRow), allowed);
  }
  const weak = "grok-sub/grok-4.20";
  const ladder = { [sub]: { mid: rung(weak, "mid"), top: rung(weak, "top") }, [next]: DEFAULT_TIER_LADDER[next] };
  assert.equal(eligible("claude", { ladder })[0].model, weak);
  for (const stakes of tierA) {
    assert.deepEqual(eligible("claude", { ladder, stakes }).map(r => r.pool), [next]);
    assert.equal(roleSpawnProfile("Review", { roles, ladder, stakes, writerFamilies: ["claude"] }).route.provider, next);
    const go = "opencode-go";
    for (const family of ["kimi", "glm"]) {
      assert.deepEqual(familyLines(family).lines, []);
      const model = go + "/" + family + "-test";
      const hit = eligible("claude", { stakes, roles: { review: { providers: [go] } }, ladder: { [go]: { top: { model } } } });
      assert.deepEqual(hit, [{ family, pool: go, model }]);
    }
  }
});

test("only the strongest Grok Build line can receive future Tier A review fits", () => {
  for (const row of modelRows().filter(r => r.pool === sub)) {
    assert.deepEqual(row.trialRoles.map(f => [f.role, f.stakes, f.thinking]),
      [["review", "mid", "medium"], ["review", "normal", "medium"]]);
    const bestRoles = ["top", ...tierA].map(stakes => ({ role: "review", stakes, thinking: "high" }));
    const errors = validateModelRegistry({ rows: [{ ...row, status: "active", privacyUnverified: false, zdr: true, bestRoles }],
      ladder: {}, chains: {}, tiers: {}, warn() {} });
    if (row.routeId === "grok-4.7") assert.deepEqual(errors, []);
    else assert.equal(errors.filter(error => error.includes("strongest")).length, bestRoles.length);
  }
});
