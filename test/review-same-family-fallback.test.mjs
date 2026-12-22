// idea-3379 + idea-3369 (@bug, owner rule ny-4313066e): a non-tierA-security Review / UX Review whose independent families
// are all capped or have no rung for that role and stakes gets the binding same-family review (crossLine mode cross|self).
// A route with no rung (UX Review on grok-sub / opencode-go; a live ladder without a grok-sub rung) never counts as "an
// independent reviewer is up". Grok with a rung still wins. Tier A security keeps failing closed (studio route + hook).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TIER_LADDER, GROK_SUB_POOL as sub, OPENCODE_GO_POOL as go, automaticRung, registryRow } from "../server/provider-registry.mjs";
import { crossLineBlocker } from "../server/review-writer.mjs";
import { crossCapFamilies } from "../server/review-rule.mjs";
import { ROLE_TABLE } from "../server/role-route.mjs";
import { quotaSnapshot, roleSpawnProfile } from "../server/spawn-route.mjs";

const now = Date.now();
const grok = registryRow("grok-4.7");
const claudeCross = { models: ["opus"], records: [["opus"]], modelsKnown: true };
const exhausted = (id) => ({ id, usedPct: 100, status: "exhausted" });
const open = (id) => ({ id, usedPct: 10, status: "ok", checkedAt: now });

/** roleSpawnProfile for a Claude-written scope with `cappedPools` exhausted and `upPools` reading 10%. */
function review(hint, { cappedPools, upPools = [], ladder, stakes = "normal" }) {
  const role = hint === "Review" ? "review" : "ux-review";
  const usage = [...cappedPools.map(exhausted), ...upPools.map(open)];
  const quota = quotaSnapshot(usage, [], { role, stakes, now, ignoreDiskCaps: true });
  return roleSpawnProfile(hint, { ...quota, usageList: usage, now, stakes, writerFamilies: ["claude"], claudeCross, ...(ladder ? { ladder } : {}) });
}
const sameFamily = (r, why) => {
  assert.equal(r.reviewWaits ?? null, null, `${why}: ${JSON.stringify(r.reviewWaits)}`);
  assert.equal(r.route?.provider, "claude", why);
  assert.equal(r.route?.crossLine?.family, "claude", why);
  assert.ok(["cross", "self"].includes(r.route.crossLine.mode), why);
};

const REVIEW_PEERS = ROLE_TABLE.review.providers.filter((p) => p !== "claude");
const UX_PEERS = ROLE_TABLE["ux-review"].providers.filter((p) => p !== "claude");

test("Review: all independent families capped -> binding same-family review", () => {
  sameFamily(review("Review", { cappedPools: [...REVIEW_PEERS, "agy-claude"] }), "review all capped");
});

test("Review: only grok-sub up but no grok-sub Review rung on the live ladder -> same-family, never refused (idea-3369)", () => {
  const ladder = { ...DEFAULT_TIER_LADDER, [sub]: {} };
  const others = REVIEW_PEERS.filter((p) => p !== sub);
  const r = review("Review", { cappedPools: [...others, "agy-claude"], upPools: [sub], ladder });
  sameFamily(r, "review grok up, no rung");
  // The rung check reads the passed ladder, not the registry default.
  assert.equal(crossCapFamilies("claude", "mid", { ladder }).includes(sub), false);
  assert.equal(crossCapFamilies("claude", "mid").includes(sub), true);
});

test("Review: grok-sub up with an active Review rung -> routes to Grok, not same-family", () => {
  const others = REVIEW_PEERS.filter((p) => p !== sub);
  const r = review("Review", { cappedPools: [...others, "agy-claude"], upPools: [sub] });
  assert.equal(r.reviewWaits ?? null, null);
  assert.deepEqual([r.route?.provider, r.route?.model, r.route?.crossLine], [sub, grok.routeId, undefined]);
  assert.equal(crossLineBlocker({ family: "claude", writers: ["claude"], caps: others, stakes: "normal" }), `uncapped:${sub}`);
});

test("UX Review: all independent families capped -> binding same-family review", () => {
  sameFamily(review("UX Review", { cappedPools: [...UX_PEERS, "agy-claude", sub, go] }), "ux all capped");
});

test("UX Review: grok-sub (and opencode-go) up without a UX Review rung -> same-family, never refused (idea-3379)", () => {
  // The live 13:20Z case: codex + antigravity capped, grok-sub and opencode-go uncapped but rung-less for UX Review.
  assert.equal(automaticRung(sub, "mid", "ux-review", grok.routeId), false);
  const r = review("UX Review", { cappedPools: [...UX_PEERS, "agy-claude"], upPools: [sub, go] });
  sameFamily(r, "ux grok up, no rung");
  assert.deepEqual(crossCapFamilies("claude", "mid", { role: "ux-review" }), ["antigravity-cli", "codex"]);
  assert.equal(crossLineBlocker({ family: "claude", writers: ["claude"], caps: UX_PEERS, stakes: "normal", role: "ux-review" }), "");
  // Before the fix the Review-chain default answered for UX Review too.
  assert.equal(crossLineBlocker({ family: "claude", writers: ["claude"], caps: UX_PEERS, stakes: "normal" }), `uncapped:${go}+${sub}`);
});

test("UX Review: an independent family with a UX Review rung that is up wins over same-family; a stored grok-sub entry stays rung-less", () => {
  // Grok Build has no ux-review role mode, so the "independent family with a rung" case is codex here.
  const up = review("UX Review", { cappedPools: ["antigravity-cli", "agy-claude"], upPools: ["codex", sub] });
  assert.equal(up.reviewWaits ?? null, null);
  assert.equal(up.route?.provider, "codex");
  assert.equal(up.route?.crossLine, undefined);
  // A stored UX Review role that lists grok-sub still cannot route there, and that entry never blocks the fallback.
  const roles = { ...ROLE_TABLE, "ux-review": { ...ROLE_TABLE["ux-review"], providers: [...ROLE_TABLE["ux-review"].providers, sub] } };
  const usage = [...UX_PEERS.map(exhausted), exhausted("agy-claude"), open(sub)];
  const quota = quotaSnapshot(usage, [], { role: "ux-review", now, ignoreDiskCaps: true });
  const r = roleSpawnProfile("UX Review", { ...quota, usageList: usage, now, roles, writerFamilies: ["claude"], claudeCross });
  sameFamily(r, "stored ux role with grok-sub");
});

test("tierA-security still fails closed: a studio-routed Tier A Review never gets a same-family route", () => {
  const usage = [...REVIEW_PEERS.map(exhausted), exhausted("agy-claude")];
  const stakes = "tierA-security";
  const quota = quotaSnapshot(usage, [], { role: "review", stakes, now, ignoreDiskCaps: true });
  for (const hint of ["Review", "UX Review"]) {
    // `action` marks a studio (scheduler/hook) route: Tier A requires independence there.
    const r = roleSpawnProfile(hint, { ...quota, usageList: usage, now, stakes, action: "spawn", writerFamilies: ["claude"], claudeCross });
    assert.equal(r.profile, null, hint);
    assert.ok(r.reviewWaits, hint);
    assert.equal(r.route?.crossLine, undefined, hint);
  }
});
