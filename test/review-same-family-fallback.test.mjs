// idea-3379 + idea-3369 (@bug, owner rule ny-4313066e): a non-tierA-security Review / UX Review whose independent families
// are all capped or have no rung for that role and stakes gets the binding same-family review (crossLine mode cross|self).
// A route with no rung (UX Review on grok-sub / opencode-go; a live ladder without a grok-sub rung) never counts as "an
// independent reviewer is up". Grok with a rung still wins. Tier A security keeps failing closed (studio route + hook).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TIER_LADDER, GROK_SUB_POOL as sub, OPENCODE_GO_POOL as go, automaticRung, registryRow } from "../server/provider-registry.mjs";
import { crossLineBlocker, crossLineVerdict } from "../server/review-writer.mjs";
import { reviewRisk } from "../server/risk-classifier.mjs";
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

// idea-3379 (owner rule ny-4313066e, Hub54 12-22): one review range. Only tierA-security waits; tierA-invariant takes the
// binding same-family review when no independent family is up, under the same rules as normal stakes.
const INV = "tierA-invariant";
const invReview = (hint, { models = ["opus"], modelsKnown = true, upPools = [], writerFamilies = ["claude"], writersUnresolved = false, action, stakes = INV } = {}) => {
  const role = hint === "Review" ? "review" : "ux-review";
  const peers = (role === "review" ? REVIEW_PEERS : [...UX_PEERS, sub, go]).filter((p) => !upPools.includes(p));
  const usage = [...[...peers, "agy-claude"].map(exhausted), ...upPools.map(open)];
  const quota = quotaSnapshot(usage, [], { role, stakes, now, ignoreDiskCaps: true });
  return roleSpawnProfile(hint, {
    ...quota, usageList: usage, now, stakes, writerFamilies, writersUnresolved, ...(action ? { action } : {}),
    claudeCross: { models, records: [models], modelsKnown },
  });
};

test("tierA-invariant (1): every independent family capped -> binding same-family Review and UX Review, studio route too", () => {
  for (const hint of ["Review", "UX Review"]) {
    sameFamily(invReview(hint), `${hint} inv`);
    sameFamily(invReview(hint, { action: "spawn" }), `${hint} inv studio`);
  }
  // tierA-security on the same state still waits (studio route).
  const sec = invReview("Review", { stakes: "tierA-security", action: "spawn" });
  assert.ok(sec.reviewWaits);
  assert.equal(sec.route?.crossLine, undefined);
});

test("tierA-invariant (1): Grok up with an active Tier A Review rung -> Grok reviews, never same-family", () => {
  const r = invReview("Review", { upPools: [sub] });
  assert.equal(r.reviewWaits ?? null, null);
  assert.equal(r.route?.provider, sub);
  assert.equal(r.route?.crossLine, undefined);
  assert.equal(crossLineBlocker({ family: "claude", writers: ["claude"], caps: REVIEW_PEERS.filter((p) => p !== sub), stakes: INV }), `uncapped:${sub}`);
});

test("tierA-invariant (2)+(3): never Haiku; a line no writer used is preferred (mode=cross), else the Opus self-review", () => {
  // Sonnet wrote: Opus is free -> cross (Haiku is free too, but Tier A never lands on it).
  const sonnet = invReview("Review", { models: ["sonnet"] });
  sameFamily(sonnet, "sonnet writer");
  assert.deepEqual([sonnet.route.model, sonnet.route.crossLine.mode], ["claude-opus-5-5", "cross"]);
  // Opus wrote: Sonnet is free -> cross on Sonnet.
  const opus = invReview("Review", { models: ["opus"] });
  assert.deepEqual([opus.route.model, opus.route.crossLine.mode], ["claude-sonnet-5-5", "cross"]);
  // Opus + Sonnet wrote: only Haiku is free, and Tier A never lands on it -> binding Opus self-review.
  const both = invReview("Review", { models: ["opus", "sonnet"] });
  assert.deepEqual([both.route.model, both.route.crossLine.mode], ["claude-opus-5-5", "self"]);
  for (const r of [sonnet, opus, both]) assert.notEqual(r.route.model, "claude-haiku-5-5");
  // Normal stakes on the same Opus + Sonnet scope may use the free Haiku line.
  assert.equal(invReview("Review", { models: ["opus", "sonnet"], stakes: "normal" }).route.model, "claude-haiku-5-5");
});

test("tierA-invariant (4): an unknown writer family still waits", () => {
  const r = invReview("Review", { writersUnresolved: true });
  assert.equal(r.profile, null);
  assert.ok(r.reviewWaits);
  assert.equal(crossLineBlocker({ family: "claude", writers: ["claude"], writersUnresolved: true, stakes: INV }), "writer-family-unknown");
});

test("tierA-invariant (4): records that disagree on the writer lines still wait; mixed writers wait (normal stakes keep the cross-line review)", () => {
  const pre = { family: "claude", writers: ["claude"], caps: [...REVIEW_PEERS, "agy-claude"], stakes: INV, reviewerModel: "claude-opus-5-5" };
  const v = crossLineVerdict({ ...pre, writerModels: [], records: [["opus"], ["sonnet"]], writerModelsKnown: false });
  assert.equal(v.ok, false);
  assert.match(v.reason, /^ambiguous-scope/);
  // claude+codex writers with every other family capped: tierA-invariant now answers exactly as normal stakes (B3 rule).
  const mixed = (stakes) => {
    const usage = [...REVIEW_PEERS, "agy-claude"].map(exhausted);
    const quota = quotaSnapshot(usage, [], { role: "review", stakes, now, ignoreDiskCaps: true });
    const r = roleSpawnProfile("Review", { ...quota, usageList: usage, now, stakes, writerFamilies: ["claude", "codex"],
      crossLines: { claude: claudeCross, codex: { models: [], records: [], modelsKnown: false } } });
    return [r.reviewWaits?.kind ?? null, r.route?.crossLine?.family ?? null];
  };
  // Hub54 12-22: mixed writers (two families) WAIT at tierA-invariant; normal stakes keep the Claude cross-line review.
  assert.deepEqual(mixed("normal"), [null, "claude"]);
  assert.deepEqual(mixed(INV), ["capped", null]);
  assert.equal(crossLineBlocker({ family: "claude", writers: ["claude", "codex"], caps: [...REVIEW_PEERS, "agy-claude"], stakes: INV }), "mixed-writers");
  assert.equal(crossLineBlocker({ family: "claude", writers: ["claude", "codex"], caps: [...REVIEW_PEERS, "agy-claude"], stakes: "normal" }), "");
});

test("tierA-invariant (5): risk classifier: only an effective tierA-security requires an independent reviewer", () => {
  const inv = reviewRisk(["server/teams-file-lock.mjs"], { stakes: INV });
  assert.deepEqual([inv.stakes, inv.elevated, inv.requiresIndependent], [INV, true, false]);
  // A tierA-security path floor wins over the spawn's stakes=tierA-invariant.
  const floor = reviewRisk(["server/relay-auth.mjs"], { stakes: INV });
  assert.deepEqual([floor.stakes, floor.elevated, floor.requiresIndependent], ["tierA-security", true, true]);
  const min = reviewRisk([], { stakes: INV, "vs.min-stakes": "tierA-security" });
  assert.equal(min.requiresIndependent, true);
  assert.equal(reviewRisk([], { stakes: "normal" }).requiresIndependent, false);
});
