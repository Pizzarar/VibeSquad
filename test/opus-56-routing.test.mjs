import "./setup/hermetic.mjs";
// idea-3138: claude-opus-5-6 catalog row, spatial-role first rung, trial line beside opus-5-5 on the top/tierA rungs.
import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_PROVIDER_CHAINS, DEFAULT_STAKES_LADDER, DEFAULT_TIER_LADDER, SPATIAL_ROLE_MODELS, isUiPhaseLabel, modelIdByKey, registryRow, automaticRung } from "../server/provider-registry.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";

const O56 = "claude-opus-5-6";
const route = (hint, stakes, extra = {}) => roleSpawnProfile(hint, { stakes, team: "t", lane: "l", callerRole: "lead", ...extra })?.route;

test("catalog: opus-5-6 is an active claude row keyed CLAUDE_OPUS_56_MODEL", () => {
  assert.equal(modelIdByKey("CLAUDE_OPUS_56_MODEL"), O56);
  const r = registryRow(O56);
  assert.equal(r.status, "active");
  assert.equal(r.family, "claude");
  assert.equal(r.pool, "claude");
});

test("ladder: opus-5-5 stays the first rung, 5-6 is the trial alternative (Lead default untouched)", () => {
  for (const rung of [DEFAULT_TIER_LADDER.claude.top, DEFAULT_STAKES_LADDER.claude["tierA-invariant"], DEFAULT_STAKES_LADDER.claude["tierA-security"]]) {
    assert.equal(rung.model, "claude-opus-5-5");
    assert.deepEqual(rung.alternatives.map(a => a.model), [O56]);
  }
  assert.deepEqual(ROLE_PROVIDER_CHAINS.lead, ["claude", "codex", "antigravity-cli"]);
});

test("spatial roles map to opus-5-6; other roles do not", () => {
  assert.deepEqual(Object.keys(SPATIAL_ROLE_MODELS).sort(), ["art-director", "art-painter", "ux-review"]);
  assert.equal(SPATIAL_ROLE_MODELS.implement, undefined);
});

test("spawn route: Art Painter / Art Director on claude get opus-5-6 high; an explicit model pin and Implement are left alone", () => {
  for (const role of ["Art Painter", "Art Director"]) {
    const r = route(role, "normal", { prefer: "claude" });
    assert.equal(r?.provider, "claude", role);
    assert.equal(r.model, O56, role);
    assert.equal(r.effort, "high", role);
  }
  const painter = route("Art Painter", "normal", { prefer: "claude" });
  assert.equal(painter.provider, "claude");
  assert.equal(painter.model, O56);
  const pinned = route("Art Painter", "normal", { prefer: "claude", explicitModel: "claude-sonnet-5-5" });
  assert.notEqual(pinned?.model, O56);
  const impl = route("Implement", "normal", { prefer: "claude" });
  assert.equal(impl.provider, "claude");
  assert.equal(impl.model, "claude-sonnet-5-5");
});

const adv = (ids) => ({ claude: { models: ids.map((id) => ({ id })) } });
const R = (hint, o = {}) => roleSpawnProfile(hint, { team: "t", lane: "l", callerRole: "lead", caps: [], advertisedModels: {}, ...o });

test("M1 fallback: UX Review with the other chains capped keeps a Sonnet route (no tierA-only wait from the 5-6 pin)", () => {
  const r = R("UX Review", { stakes: "normal", caps: ["antigravity-cli", "agy-claude"] });
  assert.notEqual(r?.reviewWaits?.kind, "tierA-only", JSON.stringify(r?.reviewWaits ?? r?.refusal));
  assert.ok(r?.profile, "dispatches");
  assert.equal(r.route.provider, "claude");
  assert.equal(r.route.model, "claude-sonnet-5-5");
});

test("M2 automatic: 5-6 advertised without 5-5 -> Lead / Tier A Implement never auto-pick 5-6", () => {
  const advertisedModels = adv([O56, "claude-sonnet-5-5"]);
  const lead = R("lead", { stakes: "normal", prefer: "claude", advertisedModels: adv([O56]) });
  assert.ok(lead?.route, "lead routes");
  assert.notEqual(lead.route.model, O56, "Lead");
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    const impl = R("Implement", { stakes, prefer: "claude", advertisedModels });
    assert.ok(impl?.route, stakes);
    assert.notEqual(impl?.route?.model, O56, stakes);
  }
});

test("automaticRung rejects 5-6 for every role; explicit and spatial pins stay available", () => {
  for (const role of ["lead", "implement", "review"]) assert.equal(automaticRung("claude", "top", role, O56), false, role);
  assert.equal(registryRow(O56).status, "active");
  const art = R("Art Director", { stakes: "normal", prefer: "claude", advertisedModels: adv([O56, "claude-sonnet-5-5"]) });
  assert.equal(art?.route?.provider, "claude");
  assert.equal(art.route.model, O56);
});

// idea-3138 fu2: UI-phase normal Implement. Signal = explicit opt-in label vs.ui-phase=1 (uiPhase), never prompt text.
test("fu2: uiPhase normal Implement on claude pins opus-5-6 high; no signal stays Sonnet", () => {
  const ui = R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, advertisedModels: adv([O56, "claude-sonnet-5-5"]) });
  assert.equal(ui?.route?.provider, "claude");
  assert.equal(ui.route.model, O56);
  assert.equal(ui.route.effort, "high");
  const plain = R("Implement", { stakes: "normal", prefer: "claude", advertisedModels: adv([O56, "claude-sonnet-5-5"]) });
  assert.equal(plain.route.model, "claude-sonnet-5-5");
  assert.equal(isUiPhaseLabel("1"), true);
  assert.equal(isUiPhaseLabel("0"), false);
  assert.equal(isUiPhaseLabel(undefined), false);
});

test("fu2: uiPhase never pins explicit model, override, tierA, a capped claude, or a missing 5-6; Lead untouched", () => {
  const a = adv([O56, "claude-sonnet-5-5"]);
  assert.notEqual(R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, explicitModel: "claude-sonnet-5-5", advertisedModels: a })?.route?.model, O56, "explicit");
  assert.notEqual(R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, override: { provider: "claude", model: "claude-sonnet-5-5" }, advertisedModels: a })?.route?.model, O56, "override");
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    assert.notEqual(R("Implement", { stakes, prefer: "claude", uiPhase: true, advertisedModels: a })?.route?.model, O56, stakes);
  }
  assert.notEqual(R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, advertisedModels: adv(["claude-sonnet-5-5"]) })?.route?.model, O56, "5-6 not advertised");
  const capped = R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, caps: ["claude"], advertisedModels: a });
  assert.notEqual(capped?.route?.model, O56, "capped");
  assert.notEqual(R("lead", { stakes: "normal", prefer: "claude", uiPhase: true, advertisedModels: a })?.route?.model, O56, "lead");
  assert.notEqual(R("Review", { stakes: "normal", uiPhase: true, advertisedModels: a })?.route?.model, O56, "review");
});
