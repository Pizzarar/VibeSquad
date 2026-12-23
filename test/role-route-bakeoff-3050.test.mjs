// Regression tests for idea-3050 (owner GO 12-20, based on LEAD_BAKEOFF_1219.md):
// 1. Gemini Lead default rung -> gemini-4-hydrogen-medium (medium effort), dropping hydrogen-high/helium-high as defaults.
// 2. Default Implement / rework spawns -> medium effort across providers (explicit thinking: "high" still escalates; Tier A Review keeps high).
// 3. Tier A Review Pre-check rule sync across docs/profiles/LEAD_PACK + non-blocking advisory in before("agent.create").
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { COORDINATOR_PROFILES } from "../server/coordinator-profiles.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { createPlugin, leadFallbackPack } from "../server/hooks/agent-duties.ts";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { DEFAULT_PACK_PROFILES, TIER_A_PRECHECK_RULE, loadProfiles } from "../server/profiles.mjs";
import { resolveProfileWithFailover } from "../server/provider-failover.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { catalogFallbacks, effortVariantModel, familyOfProviderModel, routingMode } from "../server/provider-registry.mjs";
import { roleSpawnConfig } from "../server/spawn-route.mjs";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

const HERMETIC = { routingModes: {}, caps: [], advertisedModels: {} };
const TMP = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp");
mkdirSync(TMP, { recursive: true });

test("Lever 1 (updated idea-3109): Lead chain is Opus -> Sol -> Neon, keeping explicit overrides and other roles intact", () => {
  for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
    const def = resolveRoute({ role: "lead", lane: "vibesquad", stakes, ...HERMETIC });
    assert.deepEqual([def.provider, def.model, def.effort], ["claude", "claude-opus-5-6", "medium"], `default lead/${stakes}`);
    const codex = resolveRoute({ role: "lead", lane: "vibesquad", stakes, ...HERMETIC, caps: ["claude"] });
    assert.deepEqual([codex.provider, codex.model, codex.effort], ["codex", "gpt-6.2-sol", "medium"], `codex lead/${stakes}`);
    const agy = resolveRoute({ role: "lead", lane: "vibesquad", stakes, ...HERMETIC, caps: ["claude", "codex"] });
    assert.deepEqual([agy.provider, agy.model, agy.effort], ["antigravity-cli", "gemini-4-neon", "medium"], `agy lead/${stakes}`);
    const agyPin = resolveRoute({ role: "lead", stakes, explicit: { provider: "antigravity-cli" }, ...HERMETIC });
    assert.deepEqual([agyPin.provider, agyPin.model, agyPin.effort], ["antigravity-cli", "gemini-4-neon", "medium"], `agy explicit lead/${stakes}`);
  }

  // Coordinator profiles use Opus / Sol / Neon; Brainstorm stays gemini-4-neon.
  const leadGem = COORDINATOR_PROFILES.find((p) => p.name === "Lead - Gemini");
  const leadCodex = COORDINATOR_PROFILES.find((p) => p.name === "Lead - Codex");
  const bsGem = COORDINATOR_PROFILES.find((p) => p.name === "Brainstorm - Gemini");
  assert.deepEqual([leadGem.model, leadGem.thinkingOptionId], ["gemini-4-neon", "medium"]);
  assert.deepEqual([leadCodex.model, leadCodex.thinkingOptionId], ["gpt-6.2-sol", "medium"]);
  assert.deepEqual([bsGem.model, bsGem.thinkingOptionId], ["gemini-4-neon", "medium"]);

  // Explicit overrides to hydrogen-medium, hydrogen-high, and helium-high remain reachable.
  const medHyd = resolveRoute({ role: "lead", explicit: { provider: "antigravity-cli", model: "gemini-4-hydrogen-medium", effort: "medium" }, ...HERMETIC });
  assert.deepEqual([medHyd.provider, medHyd.model, medHyd.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"]);
  const highHyd = resolveRoute({ role: "lead", explicit: { provider: "antigravity-cli", model: "gemini-4-hydrogen-high", effort: "high" }, ...HERMETIC });
  assert.deepEqual([highHyd.provider, highHyd.model, highHyd.effort], ["antigravity-cli", "gemini-4-hydrogen-high", "high"]);
  const highHel = resolveRoute({ role: "lead", explicit: { provider: "antigravity-cli", model: "gemini-helium-high", effort: "high" }, ...HERMETIC });
  assert.deepEqual([highHel.provider, highHel.model, highHel.effort], ["antigravity-cli", "gemini-helium-high", "high"]);

  // Review stays on Neon and Pre-check defaults to Hydrogen low.
  assert.equal(resolveRoute({ role: "review", explicit: { provider: "antigravity-cli" }, ...HERMETIC }).model, "gemini-4-neon");
  const pc = resolveRoute({ role: "pre-check", explicit: { provider: "antigravity-cli" }, ...HERMETIC });
  assert.deepEqual([pc.provider, pc.model, pc.effort], ["antigravity-cli", "gemini-4-hydrogen-low", "low"]);
  const pcDef = resolveRoute({ role: "pre-check", ...HERMETIC });
  assert.deepEqual([pcDef.provider, pcDef.model, pcDef.effort], ["antigravity-cli", "gemini-4-hydrogen-low", "low"]);
  const pcFlash = resolveRoute({ role: "Pre-check - Flash", ...HERMETIC });
  assert.deepEqual([pcFlash.provider, pcFlash.model, pcFlash.effort], ["antigravity-cli", "gemini-4-hydrogen-low", "low"]);

  // Legacy Tier A Lead routes follow Opus -> Sol -> Neon while preserving explicit model pins.
  for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
    const leg = resolveRoute({ role: "Lead - Gemini", stakes, ...HERMETIC });
    assert.deepEqual([leg.provider, leg.model, leg.effort], ["antigravity-cli", "gemini-4-neon", "medium"], `legacy Lead - Gemini/${stakes}`);
    const fo = resolveRoute({ ...HERMETIC, role: "Lead - Claude", stakes, caps: ["claude"] });
    assert.deepEqual([fo.provider, fo.model, fo.effort], ["codex", "gpt-6.2-sol", "medium"], `legacy Lead - Claude failover/${stakes}`);
    const foNeon = resolveRoute({ ...HERMETIC, role: "Lead - Claude", stakes, caps: ["claude", "codex"] });
    assert.deepEqual([foNeon.provider, foNeon.model, foNeon.effort], ["antigravity-cli", "gemini-4-neon", "medium"], `legacy Lead - Claude failover to Neon/${stakes}`);
  }
  const legPin = resolveRoute({ role: "Lead - Gemini", stakes: "tierA-security", explicit: { model: "gemini-4-hydrogen-medium" }, ...HERMETIC });
  assert.deepEqual([legPin.provider, legPin.model], ["antigravity-cli", "gemini-4-hydrogen-medium"], "legacy Lead explicit model pin preserved");
});

test("Gemini Implement uses Helium High at normal stakes and Neon at Tier A", () => {
  for (const [stakes, model, effort, tier] of [
    ["normal", "gemini-helium-high", "high", "mid"],
    ["tierA-invariant", "gemini-4-neon", "medium", "top"],
    ["tierA-security", "gemini-4-neon", "medium", "top"],
  ]) {
    const route = resolveRoute({ role: "implement", stakes, explicit: { provider: "antigravity-cli" }, ...HERMETIC });
    assert.deepEqual([route.provider, route.model, route.effort, route.tier], ["antigravity-cli", model, effort, tier], stakes);
  }
  assert.deepEqual(catalogFallbacks("antigravity-cli", "gemini-helium-high"), ["gemini-4-hydrogen-medium"]);
  assert.equal(familyOfProviderModel("antigravity-cli", "gemini-helium-high"), "gemini");
  const fb = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli" },
    ...HERMETIC, routingModes: { modelModes: { "gemini-helium-high": "off" } },
  });
  assert.deepEqual([fb.provider, fb.model, fb.effort, fb.tier], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium", "mid"]);

  const noSilentCheap = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli" },
    routingModes: {}, caps: [],
    advertisedModels: { "antigravity-cli": { models: [{ id: "gemini-helium-medium" }, { id: "gemini-4-neon-medium" }] } },
  });
  assert.deepEqual([noSilentCheap.provider, noSilentCheap.model, noSilentCheap.effort, noSilentCheap.tier], ["antigravity-cli", "gemini-4-neon", "medium", "mid"]);
});

test("H2 regression: base gemini-helium off/manual-only and exact gemini-helium-high switches govern Helium High", () => {
  for (const mode of ["off", "manual-only"]) {
    const modes = { modelModes: { "gemini-helium": mode } };
    assert.equal(routingMode("antigravity-cli", "gemini-helium-high", modes), mode, `base switch ${mode}`);
    const auto = resolveRoute({ role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli" }, ...HERMETIC, routingModes: modes });
    assert.deepEqual([auto.provider, auto.model, auto.effort, auto.tier], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium", "mid"], `auto fallback ${mode}`);
    const manual = resolveRoute({ role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-helium-high" }, ...HERMETIC, routingModes: modes });
    if (mode === "off") assert.equal(manual.reason, "model-disabled", "base off blocks manual pick");
    else assert.deepEqual([manual.provider, manual.model, manual.effort], ["antigravity-cli", "gemini-helium-high", "high"], "base manual-only allows manual pick");
  }
  const exactOffManual = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-helium-high" },
    ...HERMETIC, routingModes: { modelModes: { "gemini-helium-high": "off" } },
  });
  assert.equal(exactOffManual.reason, "model-disabled", "exact off blocks manual pick");
});

test("r2 H1 regression (Lead/claude manual-only -> claude-opus-5-6)", () => {
  const route = resolveRoute({
    role: "lead", stakes: "normal", explicit: { provider: "claude" }, ...HERMETIC,
    routingModes: { modes: { claude: "manual-only" } },
  });
  assert.deepEqual([route.provider, route.model], ["claude", "claude-opus-5-6"]);
  const offRoute = resolveRoute({
    role: "lead", stakes: "normal", explicit: { provider: "claude" }, ...HERMETIC,
    routingModes: { modes: { claude: "off" } },
  });
  assert.deepEqual([offRoute.reason, offRoute.model], ["provider-disabled", undefined]);
});

test("r2 H1 regression (Tier A Implement/codex manual-only -> gpt-6.3-astra)", () => {
  const route = resolveRoute({
    role: "implement", stakes: "tierA-invariant", explicit: { provider: "codex" }, ...HERMETIC,
    routingModes: { modes: { codex: "manual-only" } },
  });
  assert.deepEqual([route.provider, route.model], ["codex", "gpt-6.3-astra"]);
  const offRoute = resolveRoute({
    role: "implement", stakes: "tierA-invariant", explicit: { provider: "codex" }, ...HERMETIC,
    routingModes: { modes: { codex: "off" } },
  });
  assert.deepEqual([offRoute.reason, offRoute.model], ["provider-disabled", undefined]);
});

test("r2 H1 regression (Implement/antigravity-cli manual-only -> gemini-helium-high)", () => {
  const route = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli" }, ...HERMETIC,
    routingModes: { modes: { "antigravity-cli": "manual-only" } },
  });
  assert.deepEqual([route.provider, route.model], ["antigravity-cli", "gemini-helium-high"]);
  const offRoute = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli" }, ...HERMETIC,
    routingModes: { modes: { "antigravity-cli": "off" } },
  });
  assert.deepEqual([offRoute.reason, offRoute.model], ["provider-disabled", undefined]);
});

test("r2 L1 regression: exact gemini-helium-high pin keeps suffix effort on top/cheap tiers; explicit effort still wins", () => {
  for (const [role, stakes] of [
    ["lead", "normal"],
    ["implement", "tierA-invariant"],
    ["implement", "mechanical"],
  ]) {
    const r = resolveRoute({
      role, stakes, explicit: { provider: "antigravity-cli", model: "gemini-helium-high" }, ...HERMETIC,
    });
    assert.deepEqual([r.provider, r.model, r.effort], ["antigravity-cli", "gemini-helium-high", "high"], `${role}/${stakes} keeps -high suffix effort`);

    const explicitMed = resolveRoute({
      role, stakes, explicit: { provider: "antigravity-cli", model: "gemini-helium-high", effort: "medium" }, ...HERMETIC,
    });
    assert.deepEqual([explicitMed.provider, explicitMed.model, explicitMed.effort], ["antigravity-cli", "gemini-helium-medium", "medium"], `${role}/${stakes} explicit effort wins`);
  }
});

test("r2 L2 regression: gemini-4-hydrogen-medium inherits base gemini-4-hydrogen mode switch", () => {
  for (const mode of ["off", "manual-only"]) {
    const modes = { modelModes: { "gemini-4-hydrogen": mode } };
    assert.equal(routingMode("antigravity-cli", "gemini-4-hydrogen-medium", modes), mode, `hydrogen-medium inherits ${mode}`);
  }
  assert.equal(routingMode("antigravity-cli", "gemini-4-hydrogen-medium", { modelModes: { "gemini-4-hydrogen-medium": "manual-only" } }), "manual-only");
});

test("r3 M1 rule lock: provider-only pin prefers active over manual-only on codex and claude, preserving all-manual-only behavior", () => {
  // Codex (today's real config: brainstorm top rung has gpt-6.3-astra + gpt-6.2-sol).
  const codexDefault = resolveRoute({
    role: "brainstorm", stakes: "normal", explicit: { provider: "codex" }, ...HERMETIC,
  });
  assert.deepEqual([codexDefault.provider, codexDefault.model], ["codex", "gpt-6.3-astra"]);

  const codexAstraManual = resolveRoute({
    role: "brainstorm", stakes: "normal", explicit: { provider: "codex" }, ...HERMETIC,
    routingModes: { modelModes: { "gpt-6.3-astra": "manual-only" } },
  });
  assert.deepEqual([codexAstraManual.provider, codexAstraManual.model], ["codex", "gpt-6.2-sol"]);

  for (const routingModes of [
    { modelModes: { "gpt-6.3-astra": "manual-only", "gpt-6.2-sol": "manual-only" } },
    { modes: { codex: "manual-only" } },
  ]) {
    const codexAllManual = resolveRoute({
      role: "brainstorm", stakes: "normal", explicit: { provider: "codex" }, ...HERMETIC, routingModes,
    });
    assert.deepEqual([codexAllManual.provider, codexAllManual.model], ["codex", "gpt-6.3-astra"]);
  }

  // Claude (lead top rung has claude-opus-5-6 + claude-opus-5-5).
  const claudeDefault = resolveRoute({
    role: "lead", stakes: "normal", explicit: { provider: "claude" }, ...HERMETIC,
  });
  assert.deepEqual([claudeDefault.provider, claudeDefault.model], ["claude", "claude-opus-5-6"]);

  const claude56Manual = resolveRoute({
    role: "lead", stakes: "normal", explicit: { provider: "claude" }, ...HERMETIC,
    routingModes: { modelModes: { "claude-opus-5-6": "manual-only" } },
  });
  assert.deepEqual([claude56Manual.provider, claude56Manual.model], ["claude", "claude-opus-5-5"]);

  for (const routingModes of [
    { modelModes: { "claude-opus-5-6": "manual-only", "claude-opus-5-5": "manual-only" } },
    { modes: { claude: "manual-only" } },
  ]) {
    const claudeAllManual = resolveRoute({
      role: "lead", stakes: "normal", explicit: { provider: "claude" }, ...HERMETIC, routingModes,
    });
    assert.deepEqual([claudeAllManual.provider, claudeAllManual.model], ["claude", "claude-opus-5-6"]);
  }
});

test("r3 L1 rule lock: non-Helium effort-suffixed model pins launch at suffix effort on antigravity-cli and agy-claude", () => {
  const neonLow = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-4-neon-low" }, ...HERMETIC,
  });
  assert.deepEqual([neonLow.provider, neonLow.model, neonLow.effort], ["antigravity-cli", "gemini-4-neon-low", "low"]);

  const neonHigh = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-4-neon-high" }, ...HERMETIC,
  });
  assert.deepEqual([neonHigh.provider, neonHigh.model, neonHigh.effort], ["antigravity-cli", "gemini-4-neon-high", "high"]);

  const agyQualified = resolveRoute({
    role: "review", stakes: "normal", explicit: { model: "agy-claude/claude-opus-5-5-high" }, ...HERMETIC,
  });
  assert.deepEqual([agyQualified.provider, agyQualified.model, agyQualified.effort], ["agy-claude", "agy-claude/claude-opus-5-5-high", "high"]);

  const agySplit = resolveRoute({
    role: "review", stakes: "normal", explicit: { provider: "agy-claude", model: "claude-opus-5-5-high" }, ...HERMETIC,
  });
  assert.deepEqual([agySplit.provider, agySplit.model, agySplit.effort], ["agy-claude", "claude-opus-5-5-high", "high"]);
});

test("r3 L2 regression: mode check reads the launched effort variant for Helium medium and Hydrogen high pins", () => {
  // Helium: provider pin + explicit effort medium launches gemini-helium-medium -> off falls through to Hydrogen.
  const heliumFallthrough = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", effort: "medium" }, ...HERMETIC,
    routingModes: { modelModes: { "gemini-helium-medium": "off" } },
  });
  assert.deepEqual([heliumFallthrough.provider, heliumFallthrough.model, heliumFallthrough.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"]);

  // Helium: explicit model pin + effort medium refuses when gemini-helium-medium is off.
  const heliumPinOff = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-helium-high", effort: "medium" }, ...HERMETIC,
    routingModes: { modelModes: { "gemini-helium-medium": "off" } },
  });
  assert.deepEqual([heliumPinOff.reason, heliumPinOff.provider, heliumPinOff.model], ["model-disabled", undefined, undefined]);

  // Helium: provider pin + effort medium refuses when all mid variants at medium are off.
  const heliumAllOff = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", effort: "medium" }, ...HERMETIC,
    routingModes: {
      modelModes: {
        "gemini-helium-medium": "off",
        "gemini-4-hydrogen-medium": "off",
        "gemini-4-neon-medium": "off",
        "gemini-4-carbon-medium": "off",
      },
    },
  });
  assert.deepEqual([heliumAllOff.reason, heliumAllOff.provider, heliumAllOff.model], ["model-disabled", undefined, undefined]);

  // Control: turning off gemini-helium-medium does not block gemini-helium-high.
  const heliumHighOk = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli" }, ...HERMETIC,
    routingModes: { modelModes: { "gemini-helium-medium": "off" } },
  });
  assert.deepEqual([heliumHighOk.provider, heliumHighOk.model, heliumHighOk.effort], ["antigravity-cli", "gemini-helium-high", "high"]);

  // Hydrogen: provider pin + effort high skips gemini-4-hydrogen-medium when gemini-4-hydrogen-high is off.
  const hydrogenFallthrough = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", effort: "high" }, ...HERMETIC,
    routingModes: { modelModes: { "gemini-helium": "off", "gemini-4-hydrogen-high": "off" } },
  });
  assert.deepEqual([hydrogenFallthrough.provider, hydrogenFallthrough.model, hydrogenFallthrough.effort], ["antigravity-cli", "gemini-4-neon", "high"]);

  // Hydrogen: explicit model pin gemini-4-hydrogen-medium + effort high refuses when gemini-4-hydrogen-high is off.
  const hydrogenPinOff = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-4-hydrogen-medium", effort: "high" }, ...HERMETIC,
    routingModes: { modelModes: { "gemini-4-hydrogen-high": "off" } },
  });
  assert.deepEqual([hydrogenPinOff.reason, hydrogenPinOff.provider, hydrogenPinOff.model], ["model-disabled", undefined, undefined]);

  // Control: turning off gemini-4-hydrogen-high does not block gemini-4-hydrogen-medium at medium effort.
  const hydrogenMediumOk = resolveRoute({
    role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-4-hydrogen-medium" }, ...HERMETIC,
    routingModes: { modelModes: { "gemini-4-hydrogen-high": "off" } },
  });
  assert.deepEqual([hydrogenMediumOk.provider, hydrogenMediumOk.model, hydrogenMediumOk.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"]);
});

test("r1 H1/M1/L1 regression: cross-effort pins keep pool/row switches, direct-Claude does not block agy-claude, and -max names stay model-disabled", () => {
  // H1: turning off agy-claude pool must block cross-effort pins on antigravity-cli (fail closed, never resolve to direct claude pool).
  for (const [model, effort] of [["claude-opus-5-5-high", "medium"], ["claude-sonnet-5-5-medium", "high"]]) {
    const poolOff = resolveRoute({
      role: "review", stakes: "tierA-security", explicit: { provider: "antigravity-cli", model, effort }, ...HERMETIC,
      routingModes: { modes: { "agy-claude": "off" } },
    });
    assert.deepEqual([poolOff.reason, poolOff.provider, poolOff.model], ["model-disabled", undefined, undefined], `agy-claude off blocks ${model}@${effort}`);
  }

  // M1: turning off effort-bound row claude-opus-5-5-high must block cross-effort pins at medium on both agy-claude and antigravity-cli.
  for (const provider of ["agy-claude", "antigravity-cli"]) {
    const rowOff = resolveRoute({
      role: "review", stakes: "tierA-security", explicit: { provider, model: "claude-opus-5-5-high", effort: "medium" }, ...HERMETIC,
      routingModes: { modelModes: { "claude-opus-5-5-high": "off" } },
    });
    assert.deepEqual([rowOff.reason, rowOff.provider, rowOff.model], ["model-disabled", undefined, undefined], `row off blocks ${provider}/claude-opus-5-5-high@medium`);
  }
  // Strictly stricter: turning off the explicit variant id also blocks the cross-effort pin.
  const variantOff = resolveRoute({
    role: "review", stakes: "tierA-security", explicit: { provider: "agy-claude", model: "claude-opus-5-5-high", effort: "medium" }, ...HERMETIC,
    routingModes: { modelModes: { "claude-opus-5-5-medium": "off" } },
  });
  assert.deepEqual([variantOff.reason, variantOff.provider, variantOff.model], ["model-disabled", undefined, undefined]);

  // M1 reverse: direct-Claude switch modelModes["claude-opus-5-5"] must NOT block agy-claude variants.
  for (const [provider, effort] of [["agy-claude", undefined], ["agy-claude", "medium"], ["antigravity-cli", "medium"]]) {
    const agyOk = resolveRoute({
      role: "review", stakes: "tierA-security",
      explicit: { provider, model: "claude-opus-5-5-high", ...(effort ? { effort } : {}) },
      ...HERMETIC,
      routingModes: { modelModes: { "claude-opus-5-5": "off" } },
    });
    assert.deepEqual(
      [agyOk.reason, agyOk.provider, agyOk.model, agyOk.effort],
      ["explicit", provider, "claude-opus-5-5-high", effort ?? "high"],
      `direct claude switch does not touch ${provider}@${effort ?? "high"}`,
    );
  }
  // Control: direct-Claude switch still blocks direct Claude.
  const directOff = resolveRoute({
    role: "review", stakes: "tierA-security", explicit: { provider: "claude", model: "claude-opus-5-5" }, ...HERMETIC,
    routingModes: { modelModes: { "claude-opus-5-5": "off" } },
  });
  assert.deepEqual([directOff.reason, directOff.provider, directOff.model], ["model-disabled", undefined, undefined]);

  // L1: non-effort -max name suffix (opencode-go/qwen3.8-max) is not rewritten as an effort variant and stays model-disabled.
  assert.equal(effortVariantModel("antigravity-cli", "opencode-go/qwen3.8-max", "medium"), "opencode-go/qwen3.8-max");
  const qwenMaxOff = resolveRoute({
    role: "implement", stakes: "normal",
    explicit: { provider: "antigravity-cli", model: "opencode-go/qwen3.8-max", effort: "medium" },
    ...HERMETIC,
  });
  assert.deepEqual([qwenMaxOff.reason, qwenMaxOff.provider, qwenMaxOff.model], ["model-disabled", undefined, undefined]);
});

test("r2 L3 regression: Helium cap seen at launch swaps in gemini-4-hydrogen-medium and resets effort to medium", async (t) => {
  const dir = mkdtempSync(join(TMP, "helium-launch-cap-"));
  const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });
  const teams = join(dir, "teams.json");
  const profilesFile = join(dir, "profiles.json");
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  writeFileSync(profilesFile, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  Object.assign(process.env, {
    VIBESQUAD_HOME: dir,
    VIBESQUAD_TEAMS_FILE: teams,
    VIBESQUAD_PROFILES_PATH: profilesFile,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json"),
  });

  const before = new Map();
  const server = { before: (n, fn) => (before.set(n, fn), () => before.delete(n)), on: () => () => {} };
  let tNow = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => (tNow += 10), ttlMs: 1 }),
    startWatcher: false,
    cappedProviders: { "gemini-helium": { until: "2999-01-01T00:00:00Z", reason: "capped" } },
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
  })(server);
  t.after(() => stop?.());

  const runHook = routingFixture(before.get("agent.create"));
  const out = await runHook({
    request: {
      config: { cwd: "/projects/VibeSquad/.worktrees/helium-l3", provider: "antigravity-cli", model: "gemini-helium-high", thinkingOptionId: "high" },
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "normal" },
    },
  });
  assert.equal(out.config.provider, "antigravity-cli");
  assert.equal(out.config.model, "gemini-4-hydrogen-medium");
  assert.equal(out.config.thinkingOptionId, "medium", "effort resets to match fallback id");
});

test("M1 regression: any Helium cap falls back Implement to gemini-4-hydrogen-medium without capping antigravity-cli", () => {
  const adv = { "antigravity-cli": { models: [{ id: "gemini-helium-high" }, { id: "gemini-helium-medium" }, { id: "gemini-4-hydrogen-medium" }, { id: "gemini-4-hydrogen-low" }, { id: "gemini-4-neon-medium" }] } };
  for (const cap of ["gemini-helium", "gemini-helium-medium", "gemini-helium-high"]) {
    const defCap = resolveRoute({ role: "implement", stakes: "normal", routingModes: {}, caps: [cap], advertisedModels: adv });
    assert.deepEqual([defCap.provider, defCap.model, defCap.effort, defCap.tier], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium", "mid"], `default cap=${cap}`);
    const provCap = resolveRoute({ role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli" }, routingModes: {}, caps: [cap], advertisedModels: adv });
    assert.deepEqual([provCap.provider, provCap.model, provCap.effort, provCap.tier], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium", "mid"], `provider pin cap=${cap}`);
    const pinCap = resolveRoute({ role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-helium-high" }, routingModes: {}, caps: [cap], advertisedModels: adv });
    assert.equal(pinCap.capped, true, `manual pin capped cap=${cap}`);
    assert.ok(pinCap.reasons.includes("explicit-capped"), `manual pin explicit-capped reason cap=${cap}`);
  }
  const mechCapHigh = resolveRoute({ role: "implement", stakes: "mechanical", routingModes: {}, caps: ["gemini-helium-high"], advertisedModels: adv });
  assert.deepEqual([mechCapHigh.provider, mechCapHigh.model, mechCapHigh.tier], ["antigravity-cli", "gemini-4-hydrogen-low", "cheap"], "helium-high cap also blocks cheap helium-medium");
});

test("H1/L2 regression: explicit model pins and callerModel fallback keep the launched model's effort on normal Implement", () => {
  for (const [model, wantEffort] of [
    ["gemini-4-hydrogen-medium", "medium"],
    ["gemini-4-neon", "medium"],
    ["gemini-4-carbon", "medium"],
    ["gemini-helium-high", "high"],
  ]) {
    const r = resolveRoute({ role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model }, ...HERMETIC });
    assert.deepEqual([r.provider, r.model, r.effort], ["antigravity-cli", model, wantEffort], `explicit pin ${model}`);
    const cfg = roleSpawnConfig("Implement", { stakes: "normal", override: { provider: "antigravity-cli", model }, ...HERMETIC });
    assert.deepEqual([cfg.spawnCfg.provider, cfg.spawnCfg.model, cfg.spawnCfg.thinkingOptionId], ["antigravity-cli", model, wantEffort], `roleSpawnConfig ${model}`);
  }
  // Availability check matches launched effort (no -high variant advertised for Hydrogen).
  const advNoHigh = { "antigravity-cli": { models: [{ id: "gemini-4-hydrogen-medium" }, { id: "gemini-4-neon-medium" }] } };
  const pinAdv = resolveRoute({ role: "implement", stakes: "normal", explicit: { provider: "antigravity-cli", model: "gemini-4-hydrogen-medium" }, routingModes: {}, caps: [], advertisedModels: advNoHigh });
  assert.deepEqual([pinAdv.provider, pinAdv.model, pinAdv.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"], "pin checked at medium, not high");
  // L2: callerModel fallback checks the launched effort (medium) for non-high caller models when all default rungs are absent.
  const callerFb = resolveRoute({
    role: "implement", stakes: "normal",
    callerModel: { provider: "antigravity-cli", model: "gemini-4-carbon" },
    routingModes: {}, caps: ["opencode-go", "claude", "codex"],
    advertisedModels: { "antigravity-cli": { models: [{ id: "gemini-4-carbon-medium" }] } },
  });
  assert.deepEqual([callerFb.provider, callerFb.model, callerFb.effort], ["antigravity-cli", "gemini-4-carbon", "medium"], "callerModel fallback checks medium");
});

test("M1 regression (idea-3109): loadProfiles migrates unmodified Lead - Gemini (gemini-4-hydrogen-medium -> gemini-4-neon) and preserves deliberate pins", (t) => {
  const dir = mkdtempSync(join(TMP, "bakeoff-lead-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profilesPath = join(dir, "profiles.json");
  const shippedLead = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const prevShipped = { ...shippedLead, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium" };
  const customNoteLead = { ...shippedLead, id: "custom-lead-note", name: "Lead - Gemini", model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium", notes: "Custom lead instructions" };
  const pinnedModelLead = { ...shippedLead, id: "custom-lead-pin", name: "Lead - Gemini", model: "gemini-4-hydrogen-high", thinkingOptionId: "high" };
  const pinnedEffortLead = { ...shippedLead, id: "custom-lead-effort", name: "Lead - Gemini", model: "gemini-4-hydrogen-medium", thinkingOptionId: "high" };
  writeFileSync(profilesPath, JSON.stringify({ profiles: [prevShipped, customNoteLead, pinnedModelLead, pinnedEffortLead] }), "utf8");

  const loaded = loadProfiles(profilesPath, { paseoProfiles: [], autoSeed: false }).profiles;
  assert.deepEqual([loaded[0].model, loaded[0].thinkingOptionId], ["gemini-4-neon", "medium"], "unmodified idea-3050 Lead - Gemini migrated back to neon");
  assert.equal(loaded[1].model, "gemini-4-hydrogen-medium", "user-edited note Lead - Gemini preserved");
  assert.deepEqual([loaded[2].model, loaded[2].thinkingOptionId], ["gemini-4-hydrogen-high", "high"], "deliberate model pin preserved");
  assert.deepEqual([loaded[3].model, loaded[3].thinkingOptionId], ["gemini-4-hydrogen-medium", "high"], "deliberate effort pin preserved");

  const persisted = JSON.parse(readFileSync(profilesPath, "utf8")).profiles;
  assert.equal(persisted[0].model, "gemini-4-neon", "migrated model persisted");
});

test("M1 r2 regression: loadProfiles and spawn hook upgrade 4c986f62 Pre-check - Flash (gemini-helium-medium -> gemini-4-hydrogen-low) at normal and mechanical stakes", async (t) => {
  const dir = mkdtempSync(join(TMP, "bakeoff-precheck-mig-"));
  const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });
  const profilesPath = join(dir, "profiles.json");
  const shippedPrecheck = DEFAULT_PACK_PROFILES.find((p) => p.name === "Pre-check - Flash");
  const shippedScout = DEFAULT_PACK_PROFILES.find((p) => p.name === "Scout - Flash");
  const prevShipped = { ...shippedPrecheck, model: "gemini-helium-medium", thinkingOptionId: "medium" };
  const customNote = { ...shippedPrecheck, id: "custom-pc-note", name: "Pre-check - Flash", model: "gemini-helium-medium", thinkingOptionId: "medium", notes: "Custom pre-check note" };
  const pinnedModel = { ...shippedPrecheck, id: "custom-pc-model", name: "Pre-check - Flash", model: "gemini-4-neon", thinkingOptionId: "medium" };
  const pinnedEffort = { ...shippedPrecheck, id: "custom-pc-effort", name: "Pre-check - Flash", model: "gemini-helium-medium", thinkingOptionId: "high" };
  writeFileSync(profilesPath, JSON.stringify({ profiles: [prevShipped, customNote, pinnedModel, pinnedEffort, shippedScout] }), "utf8");

  const loaded = loadProfiles(profilesPath, { paseoProfiles: [], autoSeed: false }).profiles;
  assert.deepEqual([loaded[0].model, loaded[0].thinkingOptionId], ["gemini-4-hydrogen-low", "low"], "4c986f62 Pre-check - Flash upgraded");
  assert.deepEqual([loaded[1].model, loaded[1].thinkingOptionId], ["gemini-helium-medium", "medium"], "user-edited note preserved");
  assert.deepEqual([loaded[2].model, loaded[2].thinkingOptionId], ["gemini-4-neon", "medium"], "deliberate model pin preserved");
  assert.deepEqual([loaded[3].model, loaded[3].thinkingOptionId], ["gemini-helium-medium", "high"], "deliberate effort pin preserved");
  assert.deepEqual([loaded[4].model, loaded[4].thinkingOptionId], ["gemini-helium-medium", "medium"], "Scout - Flash untouched");

  const persisted = JSON.parse(readFileSync(profilesPath, "utf8")).profiles;
  assert.deepEqual([persisted[0].model, persisted[0].thinkingOptionId], ["gemini-4-hydrogen-low", "low"], "upgraded Pre-check - Flash persisted");

  // Re-seed profiles.json with 4c986f62 Pre-check - Flash and launch via before("agent.create") at normal and mechanical stakes.
  const hookProfilesPath = join(dir, "hook-profiles.json");
  const teamsFile = join(dir, "teams.json");
  const pack4c98 = DEFAULT_PACK_PROFILES.map((p) =>
    p.name === "Pre-check - Flash" ? { ...p, model: "gemini-helium-medium", thinkingOptionId: "medium" } : p,
  );
  writeFileSync(hookProfilesPath, JSON.stringify({ profiles: pack4c98 }), "utf8");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }), "utf8");
  Object.assign(process.env, {
    VIBESQUAD_HOME: dir,
    VIBESQUAD_TEAMS_FILE: teamsFile,
    VIBESQUAD_PROFILES_PATH: hookProfilesPath,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json"),
  });

  const before = new Map();
  const server = { before: (n, fn) => (before.set(n, fn), () => before.delete(n)), on: () => () => {} };
  let tNow = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => (tNow += 10), ttlMs: 1 }),
    startWatcher: false,
    cappedProviders: {},
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
  })(server);
  t.after(() => stop?.());

  const runHook = routingFixture(before.get("agent.create"));
  for (const stakes of ["normal", "mechanical"]) {
    const out = await runHook({
      request: {
        config: { cwd: "/projects/VibeSquad/.worktrees/bakeoff-m1-r2", provider: "antigravity-cli" },
        labels: { profile: "Pre-check - Flash", team: "vibesquad", lane: "vibesquad", role: "worker", stakes },
      },
    });
    assert.equal(out.config.provider, "antigravity-cli", `Pre-check - Flash/${stakes} provider`);
    assert.equal(out.config.model, "gemini-4-hydrogen-low", `Pre-check - Flash/${stakes} model`);
    assert.equal(out.config.thinkingOptionId, "low", `Pre-check - Flash/${stakes} effort`);
  }
});

test("M3 regression: Implement/Planner/Spec/Work Order/Senior Reasoning failover preserves worker role and prompt (never Buddy)", async (t) => {
  const claudeCapped = [
    { id: "claude", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 },
  ];
  for (const name of ["Implement - Sonnet", "Implement - Opus", "Planner - Sonnet", "Spec - Opus", "Senior Reasoning - DSP"]) {
    const usage = name.endsWith("- DSP")
      ? [{ id: "opencode", status: "ok", usedPct: 99, remainingPct: 1 }, { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 }]
      : claudeCapped;
    const orig = DEFAULT_PACK_PROFILES.find((p) => p.name === name);
    const fo = resolveProfileWithFailover(name, DEFAULT_PACK_PROFILES, usage);
    assert.equal(fo.failedOver, true, `${name} fails over`);
    assert.equal(fo.toProfile, "Implement - Gemini", `${name} -> Implement - Gemini`);
    assert.equal(fo.profile.provider, "antigravity-cli", `${name} provider`);
    assert.equal(fo.profile.model, "gemini-4-neon", `${name} model`);
    assert.equal(fo.profile.role, "worker", `${name} stays worker`);
    assert.equal(fo.profile.notes, orig.notes, `${name} preserves own prompt notes`);
    assert.ok(!/brainstorm on gemini|you are.*buddy/i.test(fo.profile.notes || ""), `${name} has no Buddy prompt`);
    if (name !== "Planner - Sonnet" && name !== "Spec - Opus") {
      assert.ok(!/never edit source/i.test(fo.profile.notes || ""), `${name} has no never-edit-source`);
    }
  }
  const woFo = resolveProfileWithFailover("Work Order - DSP", DEFAULT_PACK_PROFILES, [
    { id: "opencode", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "claude", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 },
  ]);
  assert.equal(woFo.toProfile, "Implement - Gemini");
  assert.equal(woFo.profile.role, "worker");
  assert.ok(!/never edit source/i.test(woFo.profile.notes || ""));

  // End-to-end through before("agent.create") with Claude capped: both omitted role and explicit role=worker.
  const dir = mkdtempSync(join(TMP, "bakeoff-impl-fo-"));
  const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });
  const teams = join(dir, "teams.json");
  const profilesFile = join(dir, "profiles.json");
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  writeFileSync(profilesFile, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  Object.assign(process.env, {
    VIBESQUAD_HOME: dir,
    VIBESQUAD_TEAMS_FILE: teams,
    VIBESQUAD_PROFILES_PATH: profilesFile,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json"),
  });

  const before = new Map();
  const server = { before: (n, fn) => (before.set(n, fn), () => before.delete(n)), on: () => () => {} };
  let tNow = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => (tNow += 10), ttlMs: 1 }),
    startWatcher: false,
    cappedProviders: { claude: { until: "2999-01-01T00:00:00Z", reason: "capped" } },
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
  })(server);
  t.after(() => stop?.());

  const runHook = routingFixture(before.get("agent.create"));
  for (const explicitRole of [undefined, "worker"]) {
    const labels = { profile: "Implement - Sonnet", team: "vibesquad", lane: "vibesquad", ...(explicitRole ? { role: explicitRole } : {}) };
    const out = await runHook({
      request: {
        config: { cwd: "/projects/VibeSquad/.worktrees/bakeoff-m3", provider: "claude" },
        labels,
      },
    });
    assert.equal(out.config.provider, "antigravity-cli", `role=${explicitRole} provider`);
    assert.equal(out.config.model, "gemini-4-neon", `role=${explicitRole} model`);
    assert.equal(out.labels.role, "worker", `role=${explicitRole} stays worker`);
    assert.notEqual(out.labels.profile, "Brainstorm - Gemini", `role=${explicitRole} never Brainstorm - Gemini`);
    const sys = String(out.config.systemPrompt ?? "");
    assert.ok(!/never edit source/i.test(sys), `role=${explicitRole} prompt has no Buddy never-edit-source`);
    assert.ok(sys.includes("Role: worker."), `role=${explicitRole} gets worker prompt`);
  }
});

test("Lever 2: Implement defaults to medium on Claude/Codex and Tier A (Helium high builder at normal on antigravity-cli); explicit high escalates; Tier A Review keeps high", async () => {
  for (const pool of ["claude", "antigravity-cli", "codex"]) {
    for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
      const r = resolveRoute({ role: "implement", stakes, explicit: { provider: pool }, ...HERMETIC });
      const want = stakes === "normal" && pool === "antigravity-cli" ? "high" : "medium";
      assert.equal(r.effort, want, `implement/${stakes}/${pool}`);
    }
    const esc = resolveRoute({ role: "implement", stakes: "tierA-security", explicit: { provider: pool, effort: "high" }, ...HERMETIC });
    assert.equal(esc.effort, "high", `explicit high implement/${pool}`);
  }

  // Even a custom ladder rung with high effort on Implement drops to medium unless caller explicitly escalates.
  const customLadder = { claude: { mid: { model: "claude-sonnet-5-5", effort: "high" }, top: { model: "claude-opus-5-5", effort: "high" } } };
  assert.equal(resolveRoute({ role: "implement", stakes: "normal", ladder: customLadder, explicit: { provider: "claude" }, ...HERMETIC }).effort, "medium");
  assert.equal(resolveRoute({ role: "implement", stakes: "normal", ladder: customLadder, explicit: { provider: "claude", effort: "high" }, ...HERMETIC }).effort, "high");

  // Tier A Review and UX Review preserve high effort.
  for (const pool of ["claude", "antigravity-cli", "codex"]) {
    for (const stakes of ["tierA-invariant", "tierA-security"]) {
      for (const role of ["review", "ux-review"]) {
        assert.equal(resolveRoute({ role, stakes, explicit: { provider: pool }, ...HERMETIC }).effort, "high", `${role}/${stakes}/${pool}`);
      }
    }
  }

  // Rework spawns via spawn_worker default to medium (both normal and explicit tierA with stakesReason).
  const dir = mkdtempSync(join(TMP, "bakeoff-rework-"));
  const teams = [{ id: "mx", name: "Matrix", paths: ["matrix"], lanes: [{ id: "feat", name: "Feat" }] }];
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevProf = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_HOME = dir;
  process.env.VIBESQUAD_PROFILES_PATH = join(dir, "profiles.json");
  try {
    const creates = [];
    const backend = {
      createAgent: async (req) => { creates.push(req); return { id: `rn-${creates.length}`, title: req.config.title }; },
      sendAgentPrompt: async () => {},
      fetchAgents: async () => ({ entries: [] }),
    };
    const ctx = createContext({
      env: { VIBESQUAD_HOME: dir, VS_EXP6_END: "2999-01-01T00:00:00Z" },
      ...verifiedIdentity({ agentId: "rn-lead", team: "mx", lane: "feat", role: "lead" }, { backend, teams }),
      cwd: "/w",
      teams,
      loadProfiles: async () => USER_PROFILES,
      withBackend: async (_t, fn) => fn(backend),
      findLiveLeads: async () => [],
      writeLog: async () => {},
    });
    await callTool(ctx, "spawn_worker", { title: "Fixer 1", profile: "Implement", prompt: "fix it", rework: true, provider: "claude" });
    await callTool(ctx, "spawn_worker", { title: "Fixer 2", profile: "Implement", prompt: "fix tierA", rework: true, stakes: "tierA-invariant", stakesReason: "state-machine lock fix", provider: "claude" });
    await callTool(ctx, "spawn_worker", { title: "Fixer 3", profile: "Implement", prompt: "escalate", rework: true, provider: "claude", thinking: "high" });
    assert.equal(creates[0].config.thinkingOptionId, "medium", "rework normal -> medium");
    assert.equal(creates[1].config.thinkingOptionId, "medium", "rework tierA -> medium");
    assert.equal(creates[2].config.thinkingOptionId, "high", "rework explicit thinking=high -> high");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevProf === undefined) delete process.env.VIBESQUAD_PROFILES_PATH; else process.env.VIBESQUAD_PROFILES_PATH = prevProf;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Lever 3: Tier A Review Pre-check rule is synced across LEAD_PACK, profiles, pack JSON, and docs", () => {
  assert.ok(leadFallbackPack().includes(TIER_A_PRECHECK_RULE), "leadFallbackPack has TIER_A_PRECHECK_RULE");
  const leadProfile = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  assert.ok(leadProfile.notes.includes(TIER_A_PRECHECK_RULE), "DEFAULT_PACK_PROFILES Lead note has TIER_A_PRECHECK_RULE");

  const srcProfiles = readFileSync(new URL("../src/profiles.ts", import.meta.url), "utf8");
  assert.ok(srcProfiles.includes(TIER_A_PRECHECK_RULE), "src/profiles.ts has TIER_A_PRECHECK_RULE");

  const packJson = JSON.parse(readFileSync(new URL("../docs/profiles/vibesquad-profiles-pack.json", import.meta.url), "utf8"));
  for (const p of packJson.profiles.filter((x) => x.role === "lead")) {
    assert.ok(p.notes.includes(TIER_A_PRECHECK_RULE), `pack JSON ${p.name} has TIER_A_PRECHECK_RULE`);
  }

  const defaultPackMd = readFileSync(new URL("../docs/profiles/DEFAULT_PACK.md", import.meta.url), "utf8");
  assert.ok(defaultPackMd.includes("Tier A Review Pre-check") && defaultPackMd.includes("claude-haiku-5-5"), "DEFAULT_PACK.md documents Tier A Pre-check");

  const leadRulesMd = readFileSync(new URL("../guide/Setup/templates/LEAD_RULES.md", import.meta.url), "utf8");
  assert.ok(leadRulesMd.includes("Tier A Review Pre-check") && leadRulesMd.includes("claude-haiku-5-5"), "LEAD_RULES.md documents Tier A Pre-check");
});

test("Lever 3 / M4: Tier A Review advisory is scoped to a COMPLETED Pre-check in the same cwd (and matching tip), always non-blocking", async (t) => {
  const dir = mkdtempSync(join(TMP, "bakeoff-precheck-adv-"));
  const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });
  const teams = join(dir, "teams.json");
  const profilesFile = join(dir, "profiles.json");
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  writeFileSync(profilesFile, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  Object.assign(process.env, {
    VIBESQUAD_HOME: dir,
    VIBESQUAD_TEAMS_FILE: teams,
    VIBESQUAD_PROFILES_PATH: profilesFile,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json"),
  });

  const before = new Map();
  const listeners = new Map();
  const server = {
    before: (n, fn) => (before.set(n, fn), () => before.delete(n)),
    on: (n, fn) => {
      const list = listeners.get(n) ?? [];
      list.push(fn);
      listeners.set(n, list);
      return () => {};
    },
  };
  let tNow = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => (tNow += 10), ttlMs: 1 }),
    startWatcher: false,
    cappedProviders: {},
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
  })(server);
  t.after(() => stop?.());

  const runHook = routingFixture(before.get("agent.create"));
  const emitTurnEnded = async (agent, outcome = { kind: "completed" }) => {
    const fakePaseo = {
      agents: {
        ref: () => ({ refresh: async () => ({ agent }) }),
        list: async () => ({ entries: [] }),
      },
    };
    for (const fn of listeners.get("agent.turn_ended") ?? []) {
      await fn({ agent, turnId: "t1", outcome }, { paseo: fakePaseo });
    }
  };
  const cwdA = "/projects/VibeSquad/.worktrees/bakeoff-3050-a";
  const cwdB = "/projects/VibeSquad/.worktrees/bakeoff-3050-b";

  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.error = (...a) => logs.push(a.join(" "));
  try {
    // 1. Tier A Review with NO prior Pre-check -> allowed (non-blocking), stamps vs.precheck-gate=advisory.
    const rev1 = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-security", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(rev1, "Tier A Review spawn must not be refused");
    assert.equal(rev1.labels["vs.precheck-gate"], "advisory");
    assert.ok(logs.some((l) => l.includes("[vibesquad]") && l.includes("tierA-precheck-advisory")), "emits [vibesquad] advisory warning");

    // 2. Spawn an in-flight Pre-check in cwdA (not yet completed) -> MUST NOT suppress advisory.
    await runHook({
      request: {
        config: { cwd: cwdA, provider: "antigravity-cli" },
        labels: { profile: "Pre-check", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "normal" },
      },
    });
    logs.length = 0;
    const revInFlight = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revInFlight, "non-blocking while Pre-check is in-flight");
    assert.equal(revInFlight.labels["vs.precheck-gate"], "advisory", "in-flight Pre-check does not suppress advisory");

    // 3. Complete Pre-check in cwdA on tip-111 -> MUST NOT suppress advisory in cwdB (different worktree on same lane)!
    await emitTurnEnded({
      id: "rn-pc-a",
      cwd: cwdA,
      labels: { profile: "Pre-check", team: "vibesquad", lane: "vibesquad", role: "worker", "vs.tip": "tip-111" },
    });
    logs.length = 0;
    const revOtherCwd = await runHook({
      request: {
        config: { cwd: cwdB, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revOtherCwd, "non-blocking in different cwd");
    assert.equal(revOtherCwd.labels["vs.precheck-gate"], "advisory", "Pre-check in cwdA does not suppress advisory in cwdB");

    // 4. Tier A Review in cwdA on a NEW tip (tip-222 != tip-111) -> advisory still emitted (non-blocking).
    logs.length = 0;
    const revNewTip = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-222" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revNewTip, "non-blocking on stale tip");
    assert.equal(revNewTip.labels["vs.precheck-gate"], "advisory", "Pre-check on old tip does not suppress advisory for new tip");

    // 5. Tier A Review in cwdA on matching tip-111 -> advisory IS suppressed!
    logs.length = 0;
    const revMatched = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revMatched);
    assert.equal(revMatched.labels["vs.precheck-gate"], undefined, "completed Pre-check in same cwd + matching tip suppresses advisory");
    assert.ok(!logs.some((l) => l.includes("tierA-precheck-advisory")), "no advisory warning once matching Pre-check completed");
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});

test("M2 r2 regression: running Pre-check sub-step and different commit SHA on same branch do NOT suppress advisory; idle completion on matching HEAD SHA DOES suppress", async (t) => {
  const dir = mkdtempSync(join(TMP, "bakeoff-m2-r2-"));
  const repoDir = join(dir, "VibeSquad");
  mkdirSync(repoDir, { recursive: true });
  const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });

  const git = (...args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  git("init", "-b", "master");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repoDir, "base.txt"), "base\n", "utf8");
  git("add", "base.txt");
  git("commit", "-m", "base");
  git("checkout", "-b", "feat-m2");
  writeFileSync(join(repoDir, "a.txt"), "v1\n", "utf8");
  git("add", "a.txt");
  git("commit", "-m", "c1");

  const teams = join(dir, "teams.json");
  const profilesFile = join(dir, "profiles.json");
  const agentsDir = join(dir, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const nowMs = Date.now();
  writeFileSync(
    join(agentsDir, "rn-w-m2.jsonl"),
    [
      JSON.stringify({ type: "created", ts: nowMs - 60_000, cwd: repoDir, meta: { cwd: repoDir, provider: "claude", model: "claude-sonnet-5-5", labels: { role: "worker", branch: "feat-m2" } } }),
      JSON.stringify({ type: "turn_started", ts: nowMs - 60_000 }),
      JSON.stringify({ type: "tool", phase: "call", ts: nowMs - 5_000, name: "Bash", input: { command: "git commit -m c1" } }),
      JSON.stringify({ type: "tool", phase: "call", ts: nowMs + 5_000, name: "Bash", input: { command: "git commit -m c2" } }),
      JSON.stringify({ type: "turn_ended", ts: nowMs + 60_000, outcome: { kind: "completed" } }),
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: [repoDir] }], paths: [repoDir] }] }));
  writeFileSync(profilesFile, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  Object.assign(process.env, {
    VIBESQUAD_HOME: dir,
    VIBESQUAD_TEAMS_FILE: teams,
    VIBESQUAD_PROFILES_PATH: profilesFile,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json"),
  });

  const before = new Map();
  const listeners = new Map();
  const server = {
    before: (n, fn) => (before.set(n, fn), () => before.delete(n)),
    on: (n, fn) => {
      const list = listeners.get(n) ?? [];
      list.push(fn);
      listeners.set(n, list);
      return () => {};
    },
  };
  let tNow = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => (tNow += 10), ttlMs: 1 }),
    startWatcher: false,
    cappedProviders: {},
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
  })(server);
  t.after(() => stop?.());

  const runHook = routingFixture(before.get("agent.create"));
  const writerEntry = {
    agent: {
      id: "rn-w-m2",
      cwd: repoDir,
      provider: "claude",
      model: "claude-sonnet-5-5",
      status: "idle",
      labels: { role: "worker", profile: "Implement - Sonnet", team: "vibesquad", lane: "vibesquad", branch: "feat-m2", "vs.family": "claude" },
    },
  };
  const emitTurnEnded = async (agent, outcome = { kind: "completed" }) => {
    const fakePaseo = {
      agents: {
        ref: () => ({ refresh: async () => ({ agent }) }),
        list: async () => ({ entries: [writerEntry] }),
      },
    };
    for (const fn of listeners.get("agent.turn_ended") ?? []) {
      await fn({ agent, turnId: "t1", outcome }, { paseo: fakePaseo });
    }
  };

  // 1. Sub-step turn_ended while Pre-check worker is still running -> MUST NOT suppress advisory.
  await emitTurnEnded({
    id: "rn-pc-running",
    cwd: repoDir,
    status: "running",
    labels: { profile: "Pre-check", team: "vibesquad", lane: "vibesquad", role: "worker" },
  });
  const revAfterRunning = await runHook({
    request: {
      config: { cwd: repoDir, provider: "claude" },
      labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant" },
      env: { VS_WRITER_FAMILY: "glm" },
    },
  });
  assert.equal(revAfterRunning.labels["vs.precheck-gate"], "advisory", "still-running Pre-check sub-step must not suppress advisory");

  // 2. Idle completion of Pre-check on normal branch checkout at c1 -> resolves HEAD SHA and DOES suppress advisory on c1.
  await emitTurnEnded({
    id: "rn-pc-idle",
    cwd: repoDir,
    status: "idle",
    labels: { profile: "Pre-check", team: "vibesquad", lane: "vibesquad", role: "worker" },
  });
  const revMatchingSha = await runHook({
    request: {
      config: { cwd: repoDir, provider: "claude" },
      labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant" },
      env: { VS_WRITER_FAMILY: "glm" },
    },
  });
  assert.equal(revMatchingSha.labels["vs.precheck-gate"], undefined, "idle Pre-check on matching branch HEAD SHA suppresses advisory");

  // 3. New commit c2 on the SAME branch in the SAME worktree -> different HEAD SHA MUST NOT suppress advisory.
  writeFileSync(join(repoDir, "a.txt"), "v2\n", "utf8");
  git("add", "a.txt");
  git("commit", "-m", "c2");
  const revDifferentSha = await runHook({
    request: {
      config: { cwd: repoDir, provider: "claude" },
      labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant" },
      env: { VS_WRITER_FAMILY: "glm" },
    },
  });
  assert.equal(revDifferentSha.labels["vs.precheck-gate"], "advisory", "different commit SHA on same branch in same worktree must not suppress advisory");
});
