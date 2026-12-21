import "./setup/hermetic.mjs";
// idea-3138: claude-opus-5-6 catalog row, spatial-role first rung, trial line beside opus-5-5 on the top/tierA rungs.
import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_PROVIDER_CHAINS, DEFAULT_STAKES_LADDER, DEFAULT_TIER_LADDER, SPATIAL_ROLE_MODELS, modelIdByKey, registryRow } from "../server/provider-registry.mjs";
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
    if (r?.provider !== "claude") continue; // chain landed elsewhere: the pin is claude-only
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
