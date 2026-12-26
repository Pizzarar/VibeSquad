// @solid w22-routing-pins: regression & negative tests for ideas 2980, 2981, 3624, 3625, 3216, 3435, 3451, 2920, 2937, 2634.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROLE_TABLE, resolveRoute } from "../server/role-route.mjs";
import { quotaSnapshot, roleNameHit, roleSpawnConfig, roleSpawnProfile } from "../server/spawn-route.mjs";
import { crossLineBlocker } from "../server/review-writer.mjs";
import { eligibleReviewersForWriter, writerReviewAdmission } from "../server/review-eligibility.mjs";
import { resolveLeadProfile } from "../server/lead-handoff.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";

const now = Date.now();
const exhausted = (id) => ({ id, usedPct: 100, status: "exhausted" });
const open = (id) => ({ id, usedPct: 10, status: "ok", checkedAt: now });
const REVIEW_PEERS = ROLE_TABLE.review.providers.filter((p) => p !== "claude");
const UX_PEERS = ROLE_TABLE["ux-review"].providers.filter((p) => p !== "claude");

function makeTmpProfiles(t, obj) {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR;
  assert.ok(base, "hermetic test tmpdir must be set");
  const dir = fs.mkdtempSync(path.join(base, "w22-routing-pins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "profiles.json");
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

// ---------------------------------------------------------------------------
// Group A: Pins on capitalized legacy Lead / Brainstorm aliases (idea-2980, 2981)
// ---------------------------------------------------------------------------
test("A (idea-2980, idea-2981): explicit provider/model on Lead and Brainstorm hits role route and preserves pin", () => {
  // Bare Lead / Brainstorm without override stay legacy aliases (back-compat).
  assert.equal(roleNameHit("Lead"), null);
  assert.equal(roleNameHit("Brainstorm"), null);
  assert.equal(roleSpawnConfig("Lead", { profiles: DEFAULT_PACK_PROFILES }), null);

  // Explicit pin on capitalized Lead reaches resolveRoute and wins.
  const leadOpus = roleSpawnProfile("Lead", { override: { provider: "claude", model: "claude-opus-5-5" } });
  assert.ok(leadOpus?.profile, "Lead with explicit opus pin must resolve");
  assert.equal(leadOpus.profile.roleKey, "lead");
  assert.equal(leadOpus.profile.provider, "claude");
  assert.equal(leadOpus.profile.model, "claude-opus-5-5");
  assert.equal(leadOpus.route.reason, "explicit");

  // roleSpawnConfig (used by MCP spawn_worker) also returns roleKey so vs.route-override is stamped.
  const leadCfg = roleSpawnConfig("Lead", {
    profiles: DEFAULT_PACK_PROFILES,
    override: { provider: "claude", model: "claude-opus-5-5" },
  });
  assert.ok(leadCfg, "roleSpawnConfig must handle explicit pin on Lead");
  assert.equal(leadCfg.profile.roleKey, "lead");
  assert.equal(leadCfg.spawnCfg.provider, "claude");
  assert.equal(leadCfg.spawnCfg.model, "claude-opus-5-5");

  // Cross-provider explicit pin on Lead (codex) and Brainstorm (claude opus) wins.
  const leadCodex = roleSpawnProfile("Lead", { override: { provider: "codex", model: "gpt-5.4" } });
  assert.equal(leadCodex.profile.provider, "codex");
  assert.equal(leadCodex.profile.model, "gpt-5.4");

  const brainOpus = roleSpawnProfile("Brainstorm", { override: { provider: "claude", model: "claude-opus-5-5" } });
  assert.equal(brainOpus.profile.roleKey, "brainstorm");
  assert.equal(brainOpus.profile.provider, "claude");
  assert.equal(brainOpus.profile.model, "claude-opus-5-5");

  // Named legacy profiles (not bare coordinator aliases) still do not hit roleNameHit.
  assert.equal(roleNameHit("Lead - Claude", ROLE_TABLE, { override: { provider: "codex" } }), null);
});

test("A (idea-2980, idea-2981): explicit pin on disabled/off provider or model for Lead is refused loudly", (t) => {
  const profilesPath = makeTmpProfiles(t, {
    providers: { modes: { claude: "off" } },
  });
  const refused = roleSpawnProfile("Lead", {
    profilesPath,
    override: { provider: "claude", model: "claude-opus-5-5" },
  });
  assert.equal(refused.profile, null);
  assert.equal(refused.refusal?.code, "PROVIDER_DISABLED");
  assert.throws(
    () => roleSpawnConfig("Lead", { profiles: DEFAULT_PACK_PROFILES, profilesPath, override: { provider: "claude", model: "claude-opus-5-5" } }),
    /is off/,
  );

  // Direct resolveRoute also preserves explicit pin or refuses disabled model.
  const direct = resolveRoute({ role: "Lead", explicit: { provider: "claude", model: "claude-opus-5-5" } });
  assert.equal(direct.provider, "claude");
  assert.equal(direct.model, "claude-opus-5-5");
  assert.equal(direct.reason, "explicit");
});

// ---------------------------------------------------------------------------
// Group B: Same-family review fallback (idea-3216, 3624, 3625, 3435) + negative tests
// ---------------------------------------------------------------------------
test("B (idea-3216): lease-reserved independent family allows same-family fallback below tierA-security, but preserves all hard gates", () => {
  const claudeCross = { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true };
  const leasedCodex = { state: (pool) => (pool === "codex" ? { count: 99 } : { count: 0 }) };
  const freeSlots = { state: () => ({ count: 0 }) };
  const usage = [open("codex"), ...REVIEW_PEERS.filter((p) => p !== "codex").map(exhausted), exhausted("agy-claude")];

  // Unpinned normal / UX Review / tierA-invariant fall back to binding same-family when codex is lease-reserved.
  for (const [hint, stakes] of [["Review", "normal"], ["UX Review", "normal"], ["Review", "tierA-invariant"]]) {
    const role = hint === "Review" ? "review" : "ux-review";
    const quota = quotaSnapshot(usage, [], { role, stakes, now, ignoreDiskCaps: true });
    const r = roleSpawnProfile(hint, {
      ...quota, usageList: usage, now, slots: leasedCodex, stakes, writerFamilies: ["claude"], claudeCross,
    });
    assert.equal(r.reviewWaits ?? null, null, `${hint} ${stakes}: ${JSON.stringify(r.reviewWaits)}`);
    assert.equal(r.route?.provider, "claude", `${hint} ${stakes}`);
    assert.equal(r.route?.crossLine?.family, "claude", `${hint} ${stakes}`);
    if (stakes === "tierA-invariant") {
      assert.notEqual(r.route?.model, "claude-haiku-5-5", "Tier A never lands on weakest line");
    }
  }

  // Negative 1: when codex has a free slot, codex reviews (no same-family fallback).
  const qFree = quotaSnapshot(usage, [], { role: "review", stakes: "normal", now, ignoreDiskCaps: true });
  const rFree = roleSpawnProfile("Review", {
    ...qFree, usageList: usage, now, slots: freeSlots, stakes: "normal", writerFamilies: ["claude"], claudeCross,
  });
  assert.equal(rFree.route?.provider, "codex");
  assert.equal(rFree.route?.crossLine, undefined);

  // Negative 2: tierA-security STILL waits (never falls back to same-family).
  const qSec = quotaSnapshot(usage, [], { role: "review", stakes: "tierA-security", now, ignoreDiskCaps: true });
  const rSec = roleSpawnProfile("Review", {
    ...qSec, usageList: usage, now, slots: leasedCodex, stakes: "tierA-security", action: "spawn", writerFamilies: ["claude"], claudeCross,
  });
  assert.equal(rSec.profile, null);
  assert.ok(rSec.reviewWaits);
  assert.ok(rSec.reviewWaits.reservedOn?.includes("codex"));

  // Negative 3: explicit pin into writer's family is STILL refused while codex is only lease-reserved (eligible family up).
  const rPin = roleSpawnProfile("Review", {
    ...qFree, usageList: usage, now, slots: leasedCodex, stakes: "normal",
    override: { provider: "claude", model: "claude-haiku-5-5" },
    writerFamilies: ["claude"], claudeCross,
  });
  assert.equal(rPin.profile, null);
  assert.equal(rPin.reviewWaits?.kind, "pinned");

  // Negative 4: unknown writer family STILL waits.
  const rUnknown = roleSpawnProfile("Review", {
    ...qFree, usageList: usage, now, slots: leasedCodex, stakes: "normal",
    writerFamilies: ["claude"], writersUnresolved: true, claudeCross,
  });
  assert.equal(rUnknown.profile, null);
  assert.ok(rUnknown.reviewWaits);

  // Negative 5: mixed writers at tierA-invariant STILL wait.
  const qInv = quotaSnapshot(usage, [], { role: "review", stakes: "tierA-invariant", now, ignoreDiskCaps: true });
  const rMixed = roleSpawnProfile("Review", {
    ...qInv, usageList: usage, now, slots: leasedCodex, stakes: "tierA-invariant",
    writerFamilies: ["claude", "codex"],
    crossLines: { claude: claudeCross, codex: { models: [], records: [], modelsKnown: false } },
  });
  assert.equal(rMixed.profile, null);
  assert.ok(rMixed.reviewWaits);

  // Negative 6: Tier A weakest-line pin (Haiku) is STILL refused.
  const rWeak = roleSpawnProfile("Review", {
    ...qInv, usageList: usage, now, stakes: "tierA-invariant",
    override: { provider: "claude", model: "claude-haiku-5-5" },
    writerFamilies: ["claude"], claudeCross,
  });
  assert.equal(rWeak.profile, null);
  assert.ok(rWeak.reviewWaits);
});

test("B (idea-3624, idea-3625, idea-3435): manual-only, off, and UX Review with known Claude Sonnet writer fall back to same-family", (t) => {
  const claudeCross = { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true };
  const uRestCapped = [open("antigravity-cli"), ...REVIEW_PEERS.filter((p) => p !== "antigravity-cli").map(exhausted), exhausted("agy-claude")];

  // idea-3624: antigravity-cli manual-only, others capped -> same-family at normal, waits at tierA-security.
  const pManual = makeTmpProfiles(t, { providers: { modes: { "antigravity-cli": "manual-only" } } });
  const qManual = quotaSnapshot(uRestCapped, [], { role: "review", stakes: "normal", now, ignoreDiskCaps: true, profilesPath: pManual });
  const rManual = roleSpawnProfile("Review", { ...qManual, usageList: uRestCapped, now, stakes: "normal", writerFamilies: ["claude"], claudeCross, profilesPath: pManual });
  assert.equal(rManual.reviewWaits ?? null, null);
  assert.equal(rManual.route?.provider, "claude");
  assert.equal(rManual.route?.crossLine?.family, "claude");

  const rManualSec = roleSpawnProfile("Review", { ...qManual, usageList: uRestCapped, now, stakes: "tierA-security", action: "spawn", writerFamilies: ["claude"], claudeCross, profilesPath: pManual });
  assert.equal(rManualSec.profile, null);
  assert.ok(rManualSec.reviewWaits);

  // idea-3625: all independent peers off -> same-family at normal, waits at tierA-security.
  const pAllOff = makeTmpProfiles(t, { providers: { modes: Object.fromEntries(REVIEW_PEERS.map((p) => [p, "off"])) } });
  const uAllOpen = REVIEW_PEERS.map(open);
  const qAllOff = quotaSnapshot(uAllOpen, [], { role: "review", stakes: "normal", now, ignoreDiskCaps: true, profilesPath: pAllOff });
  const rAllOff = roleSpawnProfile("Review", { ...qAllOff, usageList: uAllOpen, now, stakes: "normal", writerFamilies: ["claude"], claudeCross, profilesPath: pAllOff });
  assert.equal(rAllOff.reviewWaits ?? null, null);
  assert.equal(rAllOff.route?.provider, "claude");
  assert.equal(rAllOff.route?.crossLine?.family, "claude");

  // idea-3435: UX Review with known Claude Sonnet writer, antigravity-cli + codex capped -> same-family.
  const uUx = [...UX_PEERS.map(exhausted), exhausted("agy-claude")];
  const qUx = quotaSnapshot(uUx, [], { role: "ux-review", stakes: "normal", now, ignoreDiskCaps: true });
  const rUx = roleSpawnProfile("UX Review", { ...qUx, usageList: uUx, now, stakes: "normal", writerFamilies: ["claude"], claudeCross });
  assert.equal(rUx.reviewWaits ?? null, null);
  assert.equal(rUx.route?.provider, "claude");
  assert.equal(rUx.route?.crossLine?.family, "claude");
});

// ---------------------------------------------------------------------------
// Group C: Mechanical review fallback (idea-3451) & already-fixed 2920/2937
// ---------------------------------------------------------------------------
test("C (idea-3451): stakes=mechanical Review reaches same-family fallback when remaining peers have no cheap rung and are capped at mid", () => {
  const crossLines = {
    claude: { models: ["haiku"], records: [["haiku"]], modelsKnown: true },
    gemini: { models: [], records: [], modelsKnown: false },
    codex: { models: [], records: [], modelsKnown: false },
    kimi: { models: [], records: [], modelsKnown: false },
  };
  const uAllCapped = [...REVIEW_PEERS.map(exhausted), exhausted("agy-claude")];
  const qMech = quotaSnapshot(uAllCapped, [], { role: "review", stakes: "mechanical", now, ignoreDiskCaps: true });
  const rMech = roleSpawnProfile("Review", {
    ...qMech, usageList: uAllCapped, now, stakes: "mechanical",
    writerFamilies: ["claude", "gemini", "codex", "kimi"], crossLines,
  });
  assert.equal(rMech.reviewWaits ?? null, null, `mechanical should fall back: ${JSON.stringify(rMech.reviewWaits)}`);
  assert.equal(rMech.route?.provider, "claude");
  assert.equal(rMech.route?.model, "claude-sonnet-5-5");
  assert.equal(rMech.route?.crossLine?.mode, "cross");

  // Negative: when grok-sub is UP at mid (no cheap rung), an explicit pin into writer's family at stakes=mechanical is STILL refused.
  const uGrokUp = [open("grok-sub"), ...REVIEW_PEERS.filter((p) => p !== "grok-sub").map(exhausted), exhausted("agy-claude")];
  const qGrokUp = quotaSnapshot(uGrokUp, [], { role: "review", stakes: "mechanical", now, ignoreDiskCaps: true });
  const rPinRefused = roleSpawnProfile("Review", {
    ...qGrokUp, usageList: uGrokUp, now, stakes: "mechanical",
    override: { provider: "claude", model: "claude-sonnet-5-5" },
    writerFamilies: ["claude"], claudeCross: crossLines.claude,
  });
  assert.equal(rPinRefused.profile, null);
  assert.equal(rPinRefused.reviewWaits?.kind, "pinned");
  assert.match(crossLineBlocker({ family: "claude", writers: ["claude"], caps: REVIEW_PEERS.filter((p) => p !== "grok-sub"), stakes: "mechanical", role: "review" }), /^uncapped:grok-sub/);
});

test("C (idea-2920, idea-2937): already fixed — mechanical Claude writer admitted and mechanical Review steps up to grok-sub", () => {
  const uGrokUp = [open("grok-sub"), ...REVIEW_PEERS.filter((p) => p !== "grok-sub").map(exhausted), exhausted("agy-claude")];
  const elig = eligibleReviewersForWriter("claude", { stakes: "mechanical", usageList: uGrokUp, now });
  assert.equal(elig.reason, "");
  assert.ok(elig.eligible.some((e) => e.pool === "grok-sub"));

  const adm = writerReviewAdmission("claude", { stakes: "mechanical", usageList: uGrokUp, now });
  assert.equal(adm.reason, "");

  const qRev = quotaSnapshot(uGrokUp, [], { role: "review", stakes: "mechanical", now, ignoreDiskCaps: true });
  const rRev = roleSpawnProfile("Review", { ...qRev, usageList: uGrokUp, now, stakes: "mechanical", writerFamilies: ["claude"] });
  assert.equal(rRev.reviewWaits ?? null, null);
  assert.equal(rRev.route?.provider, "grok-sub");
});

// ---------------------------------------------------------------------------
// Group C: handoff_lead leased Claude slot (idea-2634)
// ---------------------------------------------------------------------------
test("C (idea-2634): resolveLeadProfile does not count a lease-reserved Claude slot as free", () => {
  const usage = [open("claude"), open("codex"), open("antigravity-cli")];
  const freeSlots = { state: () => ({ count: 0 }) };
  const leasedClaude = { state: (pool) => (pool === "claude" ? { count: 99 } : { count: 0 }) };

  // Stored Lead - Claude profile: free -> stays Claude; leased -> fails over to Codex.
  const freeStored = resolveLeadProfile({ labels: { profile: "Lead - Claude" } }, undefined, { usageProviders: usage, slots: freeSlots });
  assert.equal(freeStored.profileName, "Lead - Claude");
  assert.equal(freeStored.spawnCfg.provider, "claude");

  const leasedStored = resolveLeadProfile({ labels: { profile: "Lead - Claude" } }, undefined, { usageProviders: usage, slots: leasedClaude });
  assert.equal(leasedStored.profileName, "Lead - Codex");
  assert.equal(leasedStored.spawnCfg.provider, "codex");
  assert.ok(leasedStored.failover);

  // Role-name "lead" profile: free -> stays claude; leased -> fails over to codex.
  const freeRole = resolveLeadProfile({ labels: { profile: "lead" } }, undefined, { usageProviders: usage, slots: freeSlots });
  assert.equal(freeRole.spawnCfg.provider, "claude");

  const leasedRole = resolveLeadProfile({ labels: { profile: "lead" } }, undefined, { usageProviders: usage, slots: leasedClaude });
  assert.equal(leasedRole.spawnCfg.provider, "codex");
  assert.ok(leasedRole.failover);
  assert.match(leasedRole.failover.reason, /reserved/);
});
