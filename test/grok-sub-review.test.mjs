import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TIER_LADDER, GROK_SUB_POOL as sub, automaticRung, familyLines, modelRows, registryRow, validateModelRegistry,
} from "../server/provider-registry.mjs";
import { eligibleReviewersForWriter } from "../server/review-eligibility.mjs";
import { crossLineVerdict, reviewFamilyOf } from "../server/review-writer.mjs";
import { ROLE_TABLE, resolveRoute } from "../server/role-route.mjs";
import { quotaSnapshot, roleSpawnProfile } from "../server/spawn-route.mjs";

const tierA = ["tierA-security", "tierA-invariant"];
const active = registryRow("grok-4.7");
const next = "antigravity-cli";
const roles = { review: { ...ROLE_TABLE.review, providers: [sub, next] } };
const now = Date.now();
const usageList = [{ id: sub, usedPct: 10, checkedAt: now }];
const opts = { roles, caps: [], usageList, now };
const eligible = (writer, extra) => eligibleReviewersForWriter(writer, { ...opts, ...extra }).eligible;

test("Grok shadow reviews require a normal explicit pick and cannot grant other roles or self-review", () => {
  const override = { provider: "grok", model: "grok-4.6" };
  for (const row of modelRows().filter(r => r.pool === sub && r.id !== active.id)) {
    assert.deepEqual([row.status, row.bestRoles, row.privacyUnverified, row.zdr], ["trial", [], true, false]);
    assert.deepEqual(row.trialRoles.map(f => [f.role, f.stakes, f.thinking]),
      [["review", "mid", "medium"], ["review", "normal", "medium"]]);
  }
  for (const model of ["grok-4.5", "grok-sub/grok-4.6", "grok-9.9"]) {
    const ladder = { [sub]: { mid: { model } } };
    assert.deepEqual(eligible("claude", { ladder }), []);
  }
  for (const writer of ["claude", "codex"]) {
    const result = roleSpawnProfile("Review", { writerFamilies: [writer], override });
    assert.deepEqual([result.route.provider, result.profile.model, result.profile.modeId], [sub, override.model, "default"]);
  }
  for (const stakes of [...tierA, "mechanical"]) {
    for (const model of ["grok-4.5", "grok-4.6", "grok-sub/grok-4.20"]) {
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

for (const stakes of ["normal", ...tierA]) {
  test(`default ${stakes} Review routes to Grok Build for independent writers when peers are capped`, () => {
    const cappedPeers = [...ROLE_TABLE.review.providers.filter(pool => pool !== sub), "agy-claude"];
    const usage = [...usageList, ...cappedPeers.map(id => ({ id, usedPct: 100, status: "exhausted" }))];
    const quota = quotaSnapshot(usage, [], { role: "review", stakes, now, ignoreDiskCaps: true });
    const review = writerFamilies => roleSpawnProfile("Review", { ...quota, usageList: usage, now, stakes, writerFamilies });
    const effort = stakes === "normal" ? "medium" : "high";
    for (const writer of ["claude", "codex", "gemini"]) {
      const { profile, route } = review([writer]);
      assert.deepEqual([route?.provider, route?.model, route?.effort], [sub, active.routeId, effort], writer);
      assert.deepEqual([profile?.provider, profile?.model, profile?.modeId], ["grok", active.routeId, "default"], writer);
    }
    const grokWriter = reviewFamilyOf("opencode", "xai/grok-4.7");
    assert.equal(grokWriter, reviewFamilyOf("grok", active.routeId));
    for (const writerFamilies of [[grokWriter], ["claude", grokWriter]]) {
      const result = review(writerFamilies);
      assert.equal(result.profile, null);
      assert.ok(result.reviewWaits);
    }
  });
}

test("unknown Grok headroom blocks automatic Review and does not authorize same-family fallback", () => {
  const usage = ROLE_TABLE.review.providers.filter(pool => pool !== sub)
    .map(id => ({ id, usedPct: 100, status: "exhausted" }));
  const quota = quotaSnapshot(usage, [], { role: "review", now, ignoreDiskCaps: true });
  assert.equal(quota.caps.includes(sub), false);
  const result = roleSpawnProfile("Review", {
    ...quota, usageList: usage, now, writerFamilies: ["claude"], explicitModel: active.routeId,
    claudeCross: { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true },
  });
  assert.equal(result.profile, null);
  assert.equal(result.explicitCapped, true);
  assert.equal(result.reviewWaits.structuralReasons[sub], "review quota usage unknown");
  assert.equal(result.reviewWaits.waitingOn.includes(sub), false);
});

test("an independent Grok rung skips Grok writers and spills to the next family on cap", () => {
  const pools = (writer, caps) => eligible(writer, { caps }).map(r => r.pool);
  const review = (writer, caps) => roleSpawnProfile("Review", { roles, writerFamilies: [writer], caps });
  for (const writer of ["claude", "codex"]) {
    assert.deepEqual(pools(writer, []), [sub, next]);
    const { route, profile } = review(writer, []);
    assert.deepEqual([route.provider, route.model, route.effort], [sub, active.routeId, "medium"]);
    assert.deepEqual([profile.provider, profile.model, profile.modeId], ["grok", active.routeId, "default"]);
    assert.deepEqual(pools(writer, [sub]), [next]);
    assert.equal(review(writer, [sub]).route.provider, next);
    assert.deepEqual(pools(writer, [sub, next]), []);
    assert.equal(review(writer, [sub, next]).profile, null);
  }
  assert.deepEqual(pools("grok", []), [next]);
  assert.equal(review("grok", []).route.provider, next);
  assert.deepEqual(pools("grok", [next]), []);
  assert.equal(review("grok", [next]).profile, null);
  assert.equal(crossLineVerdict({ family: "grok", writers: ["grok"], reviewerModel: "grok-4.7",
    writerModels: ["4.6"], writerModelsKnown: true, records: [["4.6"]], caps: ROLE_TABLE.review.providers }).ok, false);
});

test("Tier A admits 4.7, rejects 4.20 and preserves families without lines", () => {
  assert.deepEqual(familyLines("grok").reviewLines, []);
  const weak = "grok-sub/grok-4.20";
  // A synthetic active 4.20 row isolates the floor from the registry status check.
  const weakRung = { model: weak, customRow: { ...active, id: weak, routeId: "grok-4.20" } };
  const ladder = { ...DEFAULT_TIER_LADDER, [sub]: { mid: weakRung, top: weakRung } };
  assert.equal(automaticRung(sub, "top", "review", active.routeId), true);
  assert.equal(automaticRung(sub, "top", "review", weak, "top", weakRung.customRow), false);
  assert.equal(eligible("claude", { ladder })[0].model, weak);
  for (const stakes of tierA) {
    assert.deepEqual(eligible("claude", { stakes })[0], { family: "grok", pool: sub, model: active.routeId });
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
    const bestRoles = ["top", ...tierA].map(stakes => ({ role: "review", stakes, thinking: "high" }));
    const errors = validateModelRegistry({ rows: [{ ...row, status: "active", privacyUnverified: false, zdr: true, bestRoles }],
      ladder: {}, chains: {}, tiers: {}, warn() {} });
    if (row.routeId === "grok-4.7") assert.deepEqual(errors, []);
    else assert.equal(errors.filter(error => error.includes("strongest")).length, bestRoles.length);
  }
});
