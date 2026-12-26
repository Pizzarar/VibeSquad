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
