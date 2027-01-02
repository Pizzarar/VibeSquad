// medium-all (owner 12-19 11:44 AM ET): Lead/Brainstorm and tierA writers resolve to medium; only tierA Review/UX Review stay high.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pickModel } from "../runner/adapters/acp.mjs";
import { buildRolesFromProfiles, loadRoles, migrateProfilesData, normalizeRoles } from "../server/profiles-v2.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { AGY_CLAUDE_FAMILY, PROVIDERS, resolveModelRequest } from "../server/provider-registry.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { saveRoles } from "../server/roles-api.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";

const POOLS = ["claude", "antigravity-cli", "codex"];
// Hermetic: no live routing modes, caps or advertised-model cache.
const HERMETIC = { routingModes: {}, caps: [], advertisedModels: {} };
const route = (role, stakes, pool, opts) => resolveRoute({ role, stakes, lane: "feat", ...HERMETIC, explicit: { provider: pool } }, opts);
const eff = (role, stakes, pool) => route(role, stakes, pool).effort;

test("lead and brainstorm resolve medium on every pool except Neon lead (high), at normal and tierA stakes", () => {
  for (const pool of POOLS) for (const role of ["lead", "brainstorm"]) for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
    const want = role === "lead" && pool === "antigravity-cli" ? "high" : "medium";
    assert.equal(eff(role, stakes, pool), want, `${role}/${stakes}/${pool}`);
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

test("normal Implement and Review are unchanged (medium, mid tier; Helium high builder on antigravity-cli)", () => {
  for (const pool of POOLS) for (const role of ["implement", "review"]) {
    const r = route(role, "normal", pool);
    const wantEffort = role === "implement" && pool === "antigravity-cli" ? "high" : "medium";
    assert.deepEqual([r.effort, r.tier], [wantEffort, "mid"], `${role}/${pool}`);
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

// H1: the launch path selects the advertised id for the routed effort (agy-claude effort-bound ids, Neon dash variants).
const ids = (base, levels = ["low", "medium", "high"]) => levels.map(e => ({ modelId: `${base}-${e}` }));

test("launch: agy-claude tierA writer routes medium and launches the -medium sibling; tierA Review launches -high", () => {
  const adv = ids("claude-opus-5-5");
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    for (const [role, effort] of [["implement", "medium"], ["planner", "medium"], ["review", "high"], ["ux-review", "high"]]) {
      const r = route(role, stakes, AGY_CLAUDE_FAMILY);
      assert.equal(r.provider, AGY_CLAUDE_FAMILY, `${role}/${stakes}`);
      assert.equal(r.effort, effort, `${role}/${stakes}`);
      assert.equal(pickModel(r.model, adv, r.effort), `claude-opus-5-5-${effort}`, `${role}/${stakes}`);
    }
  }
});

test("launch: Neon with every variant advertised launches the variant of the routed effort", () => {
  const adv = ids("gemini-4-neon");
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    for (const role of ["review", "ux-review", "implement", "brainstorm"]) {
      const r = route(role, stakes, "antigravity-cli");
      assert.equal(r.model, "gemini-4-neon");
      assert.equal(pickModel(r.model, adv, r.effort), `gemini-4-neon-${r.effort}`, `${role}/${stakes}`);
    }
    // idea-3109 + neon-lead-high: Lead on Gemini is Neon at high (hydrogen only via an explicit owner pin).
    const leadRoute = route("lead", stakes, "antigravity-cli");
    assert.equal(leadRoute.model, "gemini-4-neon");
    assert.equal(leadRoute.effort, "high");
    assert.equal(pickModel(leadRoute.model, adv, leadRoute.effort), "gemini-4-neon-high");
  }
  // No effort keeps the old medium-first pick; an effort the catalog lacks is unavailable, never another effort (r2 H1).
  assert.equal(pickModel("gemini-4-neon", adv), "gemini-4-neon-medium");
  assert.equal(pickModel("gemini-4-neon", ids("gemini-4-neon", ["low", "medium"]), "high"), null);
  // idea-3024 M2: when both bare and -<effort> are advertised on a thinkingSuffixes provider, prefer -<effort>.
  const bareAndHigh = [{ modelId: "gemini-4-neon" }, { modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-medium" }];
  assert.equal(resolveModelRequest("gemini-4-neon", bareAndHigh, "high"), "gemini-4-neon-high");
  assert.equal(resolveModelRequest("gemini-4-neon", bareAndHigh, "high", "antigravity-cli"), "gemini-4-neon-high");
  // Without an effort, the bare exact id still wins; non-thinkingSuffixes providers still prefer bare exact id.
  assert.equal(resolveModelRequest("gemini-4-neon", bareAndHigh), "gemini-4-neon");
  assert.equal(
    resolveModelRequest("opencode-go/custom", [{ modelId: "opencode-go/custom" }, { modelId: "opencode-go/custom-high" }], "high", "opencode"),
    "opencode-go/custom",
  );
});

test("launch: the effort swap never leaves the advertised catalog or rewrites fallback / route ids", () => {
  // Sibling not advertised: unavailable (r2 H1), never the bound id at its own effort. Same effort: exact.
  assert.equal(resolveModelRequest("claude-opus-5-5-high", [{ modelId: "claude-opus-5-5-high" }], "medium"), null);
  assert.equal(resolveModelRequest("claude-opus-5-5-high", [{ modelId: "claude-opus-5-5-high" }], "high"), "claude-opus-5-5-high");
  assert.equal(resolveModelRequest("claude-opus-5-5-high", [{ modelId: "claude-opus-5-5-high" }]), "claude-opus-5-5-high");
  // A cheap fallback id (not a registry row id) is never upgraded by the route's effort.
  assert.equal(resolveModelRequest("gemini-4-neon-low", ids("gemini-4-neon"), "medium"), "gemini-4-neon-low");
  // A routeId row (Helium) is exact.
  assert.equal(resolveModelRequest("gemini-helium-medium", ids("gemini-helium"), "high"), "gemini-helium-medium");
  // Codex brackets keep their own rule.
  assert.equal(resolveModelRequest("gpt-6.3-astra", [{ id: "gpt-6.3-astra[medium]" }, { id: "gpt-6.3-astra[high]" }], "high"), "gpt-6.3-astra[high]");
});

// H2: a saved v2 role holding the old shipped Codex coordinator mode is not a user override.
function savedRoles(modes) {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp"), "medium-all-"));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "profiles.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 2, profiles: [], roles: {
    lead: { name: "Lead", modes: { codex: modes.lead } },
    brainstorm: { name: "Brainstorm", modes: { codex: modes.brainstorm } },
  } }));
  return loadRoles(path).roles;
}

test("saved v2 modes: the retired Codex { default, high } coordinator mode yields to the registry medium", () => {
  const roles = savedRoles({ lead: { modeId: "default", effort: "high" }, brainstorm: { modeId: "default", effort: "high" } });
  for (const role of ["lead", "brainstorm"]) {
    assert.equal(roles[role].modes.codex.effort, "medium", role);
    for (const stakes of ["normal", "tierA-security"]) {
      const r = route(role, stakes, "codex", { roles });
      // idea-3109: Codex Lead runs Sol; Codex Brainstorm keeps Astra.
      assert.deepEqual([r.model, r.effort], [role === "lead" ? "gpt-6.2-sol" : "gpt-6.3-astra", "medium"], `${role}/${stakes}`);
    }
  }
});

test("saved v2 modes: a genuine user effort still wins", () => {
  const roles = savedRoles({ lead: { modeId: "default", effort: "xhigh" }, brainstorm: { modeId: "default", effort: "low" } });
  assert.equal(route("lead", "normal", "codex", { roles }).effort, "xhigh");
  assert.equal(route("brainstorm", "normal", "codex", { roles }).effort, "low");
});

test("mechanical stakes never resolve high for any role except Neon lead (never downshifts)", () => {
  for (const pool of POOLS) for (const role of ["implement", "planner", "review", "ux-review", "lead", "brainstorm"]) {
    if (role === "lead" && pool === "antigravity-cli") {
      assert.equal(eff(role, "mechanical", pool), "high", `${role}/${pool}`);
    } else {
      assert.notEqual(eff(role, "mechanical", pool), "high", `${role}/${pool}`);
    }
  }
});

test("legacy Review - Sonnet / Review - Gemini / UX Reviewer - Opus spellings keep high at tierA, medium at normal", () => {
  for (const name of ["Review - Sonnet", "Review - Gemini", "UX Reviewer - Opus", "UX Review", "ux-review"]) {
    for (const stakes of ["tierA-security", "tierA-invariant"]) {
      const r = resolveRoute({ role: name, stakes, ...HERMETIC });
      assert.deepEqual([r.effort, r.tier], ["high", "top"], `${name}/${stakes}`);
    }
    assert.equal(resolveRoute({ role: name, stakes: "normal", ...HERMETIC }).effort, "medium", name);
  }
});

// r2 H1: the effort policy runs before the availability check, so the routed variant is the one looked up.
const only = (runner, models) => ({ [runner]: { models: models.map(modelId => ({ modelId })) } });

test("route: agy-claude tierA writer is kept when only Opus Medium is advertised, and skipped when only High is", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const ok = resolveRoute({ role: "implement", stakes, lane: "feat", routingModes: {}, caps: [], explicit: { provider: AGY_CLAUDE_FAMILY },
      advertisedModels: only("antigravity-cli", ["claude-opus-5-5-medium", "gemini-4-neon-medium"]) });
    assert.deepEqual([ok.provider, ok.effort], [AGY_CLAUDE_FAMILY, "medium"], stakes);
    assert.equal(pickModel(ok.model, [{ modelId: "claude-opus-5-5-medium" }], ok.effort), "claude-opus-5-5-medium");
    const walk = resolveRoute({ role: "implement", stakes, lane: "feat", routingModes: {}, caps: [],
      advertisedModels: only("antigravity-cli", ["claude-opus-5-5-medium", "gemini-4-neon-medium"]) });
    assert.ok(!walk.spill?.exclusions?.[AGY_CLAUDE_FAMILY], `${stakes}: agy-claude not excluded (${JSON.stringify(walk.spill)})`);
    const high = resolveRoute({ role: "implement", stakes, lane: "feat", routingModes: {}, caps: [], explicit: { provider: AGY_CLAUDE_FAMILY },
      advertisedModels: only("antigravity-cli", ["claude-opus-5-5-high"]) });
    assert.notEqual(high.provider, AGY_CLAUDE_FAMILY, `${stakes}: High-only catalog cannot serve a medium writer`);
    assert.ok(high.reasons.includes("model-unavailable"), stakes);
  }
});

test("route: tierA Review on agy with only Neon Medium advertised walks to the next pool instead of launching Medium", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const r = resolveRoute({ role: "review", stakes, lane: "feat", routingModes: {}, caps: [], writers: ["claude"],
      advertisedModels: only("antigravity-cli", ["gemini-4-neon-medium"]) });
    assert.notEqual(r.provider, "antigravity-cli", `${stakes}: ${r.provider}/${r.model}/${r.effort}`);
    assert.equal(r.effort, "high", stakes);
    const pinned = resolveRoute({ role: "review", stakes, lane: "feat", routingModes: {}, caps: [], explicit: { provider: "antigravity-cli" },
      advertisedModels: only("antigravity-cli", ["gemini-4-neon-medium"]) });
    assert.notEqual(pinned.provider, "antigravity-cli", stakes);
    assert.ok(pinned.reasons.includes("model-unavailable"), stakes);
  }
});

// r2 H2: the spawn hook with the legacy Lead / Brainstorm / Implement - Sonnet names and no explicit effort.
const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
async function hookSpawn(profile, stakes) {
  const dir = mkdtempSync(join(TMP, "medium-all-hook-"));
  const prev = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const teams = join(dir, "teams.json");
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  Object.assign(process.env, { VIBESQUAD_HOME: dir, VIBESQUAD_TEAMS_FILE: teams, VIBESQUAD_PROFILES_PATH: join(dir, "profiles.json"),
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json") });
  const before = new Map();
  const server = { before: (n, fn) => (before.set(n, fn), () => before.delete(n)), on: () => () => {} };
  const stop = createPlugin({ dispatchSlots: createDispatchSlots({ clock: () => 0, ttlMs: 1 }), startWatcher: false, cappedProviders: {},
    setLabels: async () => {}, archiveAgent: async () => {}, applyAgentSettings: async () => {}, refuseAgent: async () => {} })(server);
  try {
    const req = { config: { cwd: "/projects/VibeSquad/.worktrees/medium-all", provider: "claude" },
      labels: { profile, team: "vibesquad", lane: "vibesquad", role: "worker", stakes } };
    if (/review/i.test(profile)) req.env = { VS_WRITER_FAMILY: "glm" };
    return (await routingFixture(before.get("agent.create"))({ request: req })) ?? req;
  } finally {
    stop?.();
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}
const TMP = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp");
mkdirSync(TMP, { recursive: true });

test("hook: legacy Lead / Brainstorm / Implement - Sonnet at tierA resolve medium; Implement medium; Review - Gemini high", async () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    for (const name of ["Lead", "Brainstorm", "Implement - Sonnet", "Implement"]) {
      const out = await hookSpawn(name, stakes);
      assert.equal(out.config.thinkingOptionId, "medium", `${name}/${stakes}: ${out.config.provider}/${out.config.model}`);
    }
    const rev = await hookSpawn("Review - Gemini", stakes);
    assert.equal(rev.config.thinkingOptionId, "high", `Review - Gemini/${stakes}`);
  }
});

// r2 M1: a fresh Settings save of explicit high survives reload; only the never-saved retired default migrates.
test("saved v2 modes: a Settings save of explicit high for Lead and Brainstorm survives reload and routing", () => {
  const dir = mkdtempSync(join(TMP, "medium-all-save-"));
  const path = join(dir, "profiles.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 2, profiles: [], roles: {
    lead: { name: "Lead", modes: { codex: { modeId: "default", effort: "high" } } },
    brainstorm: { name: "Brainstorm", modes: { codex: { modeId: "default", effort: "high" } } },
  } }));
  // Before any save, the stored copy of the retired default still migrates.
  assert.equal(loadRoles(path).roles.lead.modes.codex.effort, "medium");
  saveRoles({ lead: { modes: { codex: { modeId: "default", effort: "high" } } }, brainstorm: { modes: { codex: { modeId: "default", effort: "high" } } } }, path);
  const roles = loadRoles(path).roles;
  for (const role of ["lead", "brainstorm"]) {
    assert.equal(roles[role].modes.codex.effort, "high", role);
    assert.equal(route(role, "normal", "codex", { roles }).effort, "high", role);
  }
  // A later save of another role keeps the user's high.
  saveRoles({ implement: { prompt: "x" } }, path);
  assert.equal(loadRoles(path).roles.lead.modes.codex.effort, "high");
});

test("saved v2 modes: a save that leaves a stale retired default untouched still migrates it to medium", () => {
  const dir = mkdtempSync(join(TMP, "medium-all-save2-"));
  const path = join(dir, "profiles.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 2, profiles: [], roles: {
    lead: { name: "Lead", modes: { codex: { modeId: "default", effort: "high" } } },
  } }));
  saveRoles({ implement: { prompt: "x" } }, path);
  assert.equal(loadRoles(path).roles.lead.modes.codex.effort, "medium");
  assert.equal(route("lead", "normal", "codex", { roles: loadRoles(path).roles }).effort, "medium");
});

test("saved v2 modes: medium-all-1219 keeps explicit Codex high while migrating stale Gemini lead medium to high; new save keeps Gemini lead medium", () => {
  const dir = mkdtempSync(join(TMP, "neon-lead-high-save-"));
  const path = join(dir, "profiles.json");
  writeFileSync(path, JSON.stringify({
    schemaVersion: 2,
    roleEffortPolicy: "medium-all-1219",
    profiles: [],
    roles: {
      lead: {
        name: "Lead",
        modes: {
          codex: { modeId: "default", effort: "high" },
          "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Lead - Gemini" },
        },
      },
      brainstorm: {
        name: "Brainstorm",
        modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Brainstorm - Gemini" } },
      },
    },
  }));
  const before = loadRoles(path).roles;
  assert.equal(before.lead.modes.codex.effort, "high", "explicit Codex high saved under medium-all-1219 stays high");
  assert.equal(before.lead.modes["antigravity-cli"].effort, "high", "stale Gemini lead medium migrates to high");
  assert.equal(before.brainstorm.modes["antigravity-cli"].effort, "medium", "Brainstorm - Gemini stays medium");
  assert.equal(route("lead", "normal", "antigravity-cli", { roles: before }).effort, "high");

  // Once saved under neon-lead-high-0102, an explicit Gemini lead medium survives reload.
  saveRoles({ lead: { modes: { codex: { modeId: "default", effort: "high" }, "antigravity-cli": { modeId: "accept-edits", effort: "medium" } } } }, path);
  const after = loadRoles(path).roles;
  assert.equal(after.lead.modes["antigravity-cli"].effort, "medium");
  assert.equal(route("lead", "normal", "antigravity-cli", { roles: after }).effort, "medium");
  assert.equal(after.lead.modes.codex.effort, "high");
});

test("H2 regression (rn-42805ebb2c1a): custom-ID, custom-notes, and custom-prompt Lead - Gemini overrides stay medium in v1/v2 migration", () => {
  const builtinGemini = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const customId = { ...builtinGemini, id: "custom_lead_gem_med", model: "gemini-4-neon", thinkingOptionId: "medium" };
  const customNotes = { ...builtinGemini, model: "gemini-4-neon", thinkingOptionId: "medium", notes: "Owner customized Lead Gemini notes" };

  // 1) Custom-ID Lead - Gemini stays medium in v1 buildRolesFromProfiles, migrateProfilesData, loadRoles, and normalizeRoles.
  const builtCustomId = buildRolesFromProfiles([customId]).roles;
  assert.equal(builtCustomId.lead.modes["antigravity-cli"].effort, "medium");
  const migCustomId = migrateProfilesData({ version: 1, profiles: [customId] });
  assert.equal(migCustomId.data.roles.lead.modes["antigravity-cli"].effort, "medium");
  const normCustomId = normalizeRoles(migCustomId.data.roles, { profiles: migCustomId.data.profiles });
  assert.equal(normCustomId.lead.modes["antigravity-cli"].effort, "medium");

  const dir = mkdtempSync(join(TMP, "neon-lead-h2-"));
  const customIdPath = join(dir, "custom-id.json");
  writeFileSync(customIdPath, JSON.stringify({ version: 1, profiles: [customId] }));
  assert.equal(loadRoles(customIdPath).roles.lead.modes["antigravity-cli"].effort, "medium");
  writeFileSync(customIdPath, JSON.stringify(migCustomId.data));
  assert.equal(loadRoles(customIdPath).roles.lead.modes["antigravity-cli"].effort, "medium");

  // 2) Built-in Lead - Gemini with custom notes stays medium across v1, v2 migration, loadRoles, and normalizeRoles.
  const builtCustomNotes = buildRolesFromProfiles([customNotes]).roles;
  assert.equal(builtCustomNotes.lead.modes["antigravity-cli"].effort, "medium");
  const migCustomNotes = migrateProfilesData({ version: 1, profiles: [customNotes] });
  assert.equal(migCustomNotes.data.roles.lead.modes["antigravity-cli"].effort, "medium");
  const normCustomNotes = normalizeRoles(migCustomNotes.data.roles, { profiles: migCustomNotes.data.profiles });
  assert.equal(normCustomNotes.lead.modes["antigravity-cli"].effort, "medium");
  const customNotesPath = join(dir, "custom-notes.json");
  writeFileSync(customNotesPath, JSON.stringify(migCustomNotes.data));
  assert.equal(loadRoles(customNotesPath).roles.lead.modes["antigravity-cli"].effort, "medium");

  // 3) Existing v2 lead role saved under medium-all-1219 with a custom prompt keeps medium.
  const customPromptPath = join(dir, "custom-prompt.json");
  writeFileSync(customPromptPath, JSON.stringify({
    schemaVersion: 2,
    roleEffortPolicy: "medium-all-1219",
    profiles: [],
    roles: {
      lead: {
        name: "Lead",
        prompt: "Owner custom lead prompt",
        modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Lead - Gemini" } },
      },
    },
  }));
  assert.equal(loadRoles(customPromptPath).roles.lead.modes["antigravity-cli"].effort, "medium");
  // Per-mode custom prompt also keeps medium even if role prompt is a shipped note.
  const customModePrompt = normalizeRoles({
    lead: {
      name: "Lead",
      prompt: builtinGemini.notes,
      modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", prompt: "Mode-specific custom prompt", from: "Lead - Gemini" } },
    },
  }, { effortPolicy: "medium-all-1219" });
  assert.equal(customModePrompt.lead.modes["antigravity-cli"].effort, "medium");
});

test("H2 regression (rn-51980ef62570): saving medium on medium-all-1219 v2 lead with shipped prompt and mode stamps leadGeminiRoleEffortPolicy and reloads medium", async () => {
  const { handleRolesApi } = await import("../server/roles-api.mjs");
  const { loadProfiles } = await import("../server/profiles.mjs");
  const builtinGemini = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const dir = mkdtempSync(join(TMP, "neon-lead-h2-save-"));
  const path = join(dir, "profiles.json");
  const ladderPath = join(dir, "stakes-ladder.json");
  writeFileSync(path, JSON.stringify({
    schemaVersion: 2,
    roleEffortPolicy: "medium-all-1219",
    profiles: [{ ...builtinGemini, model: "gemini-4-neon", thinkingOptionId: "medium" }],
    roles: {
      lead: {
        name: "Lead",
        prompt: builtinGemini.notes,
        modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Lead - Gemini" } },
      },
    },
  }));
  let reply;
  await handleRolesApi(
    { method: "PUT" },
    {},
    {
      profilesPath: path,
      ladderPath,
      readBody: async () => ({
        roles: {
          lead: {
            name: "Lead",
            prompt: builtinGemini.notes,
            modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Lead - Gemini" } },
          },
        },
      }),
      sendJson: (_res, status, body) => { reply = { status, body }; },
    },
  );
  assert.equal(reply.status, 200);
  const onDisk = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(onDisk.roleEffortPolicy, "neon-lead-high-0102");
  assert.equal(onDisk.leadGeminiRoleEffortPolicy, "neon-lead-high-0102");
  assert.equal(onDisk.leadGeminiEffortPolicy, undefined);
  assert.equal(loadRoles(path).roles.lead.modes["antigravity-cli"].effort, "medium");
  assert.equal(reply.body.roles.lead.modes["antigravity-cli"].effort, "medium");
  assert.equal(route("lead", "normal", "antigravity-cli", { roles: loadRoles(path).roles }).effort, "medium");
  // v1 migration stays independent until v1 itself is saved or migrated.
  assert.equal(
    loadProfiles(path, { autoSeed: false, paseoProfiles: [] }).profiles.find((p) => p.name === "Lead - Gemini").thinkingOptionId,
    "high",
  );
  const afterV1 = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(afterV1.leadGeminiEffortPolicy, "neon-lead-high-0102");
  assert.equal(afterV1.leadGeminiRoleEffortPolicy, "neon-lead-high-0102");
  assert.equal(loadRoles(path).roles.lead.modes["antigravity-cli"].effort, "medium");
});

test("H1 regression (rn-bffe73a090fd): decoupled v1 and v2 migration stamps never suppress each other in either order", async () => {
  const { handleRolesApi } = await import("../server/roles-api.mjs");
  const { loadProfiles } = await import("../server/profiles.mjs");
  const builtinGemini = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const builtinBrainstorm = DEFAULT_PACK_PROFILES.find((p) => p.name === "Brainstorm - Gemini");
  const makeMediumAllFixture = (prefix) => {
    const dir = mkdtempSync(join(TMP, prefix));
    const path = join(dir, "profiles.json");
    const ladderPath = join(dir, "stakes-ladder.json");
    writeFileSync(path, JSON.stringify({
      schemaVersion: 2,
      roleEffortPolicy: "medium-all-1219",
      profiles: [
        { ...builtinGemini, model: "gemini-4-neon", thinkingOptionId: "medium" },
        { ...builtinBrainstorm },
      ],
      roles: {
        lead: {
          name: "Lead",
          prompt: builtinGemini.notes,
          modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Lead - Gemini" } },
        },
        brainstorm: {
          name: "Brainstorm",
          prompt: builtinBrainstorm.notes,
          modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Brainstorm - Gemini" } },
        },
      },
    }));
    return { path, ladderPath };
  };

  // (a) Open Profiles first -> v1 upgrades to high, AND subsequent loadRoles() resolves v2 lead to high (not medium).
  {
    const { path } = makeMediumAllFixture("neon-lead-h1-a-");
    const loadedV1 = loadProfiles(path, { autoSeed: false, paseoProfiles: [] });
    assert.equal(loadedV1.profiles.find((p) => p.name === "Lead - Gemini").thinkingOptionId, "high");
    const onDisk = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(onDisk.leadGeminiEffortPolicy, "neon-lead-high-0102");
    assert.equal(onDisk.leadGeminiRoleEffortPolicy, undefined);
    const loadedV2 = loadRoles(path);
    assert.equal(loadedV2.roles.lead.modes["antigravity-cli"].effort, "high");
    assert.equal(route("lead", "normal", "antigravity-cli", { roles: loadedV2.roles }).effort, "high");
  }

  // (b) Save ONLY brainstorm first -> v2 lead stays high, AND subsequent loadProfiles() upgrades v1 Lead - Gemini to high.
  {
    const { path, ladderPath } = makeMediumAllFixture("neon-lead-h1-b-");
    let reply;
    await handleRolesApi(
      { method: "PUT" },
      {},
      {
        profilesPath: path,
        ladderPath,
        readBody: async () => ({
          roles: {
            brainstorm: {
              name: "Brainstorm",
              prompt: builtinBrainstorm.notes,
              modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Brainstorm - Gemini" } },
            },
          },
        }),
        sendJson: (_res, status, body) => { reply = { status, body }; },
      },
    );
    assert.equal(reply.status, 200);
    const afterSave = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(afterSave.roleEffortPolicy, "neon-lead-high-0102");
    assert.equal(afterSave.leadGeminiRoleEffortPolicy, "neon-lead-high-0102");
    assert.equal(afterSave.leadGeminiEffortPolicy, undefined);
    assert.equal(route("lead", "normal", "antigravity-cli", { roles: loadRoles(path).roles }).effort, "high");
    const loadedV1 = loadProfiles(path, { autoSeed: false, paseoProfiles: [] });
    assert.equal(loadedV1.profiles.find((p) => p.name === "Lead - Gemini").thinkingOptionId, "high");
    const afterV1 = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(afterV1.leadGeminiEffortPolicy, "neon-lead-high-0102");
    assert.equal(afterV1.leadGeminiRoleEffortPolicy, "neon-lead-high-0102");
  }

  // (c) Pure v1 file with stamped medium migrates to v2 keeping medium AND stamps leadGeminiRoleEffortPolicy.
  {
    const dir = mkdtempSync(join(TMP, "neon-lead-h1-c-"));
    const path = join(dir, "profiles.json");
    const v1Doc = {
      version: 1,
      leadGeminiEffortPolicy: "neon-lead-high-0102",
      profiles: [{ ...builtinGemini, model: "gemini-4-neon", thinkingOptionId: "medium" }],
    };
    const mig = migrateProfilesData(v1Doc);
    assert.equal(mig.ok, true);
    assert.equal(mig.data.leadGeminiEffortPolicy, "neon-lead-high-0102");
    assert.equal(mig.data.leadGeminiRoleEffortPolicy, "neon-lead-high-0102");
    writeFileSync(path, JSON.stringify(mig.data));
    assert.equal(loadRoles(path).roles.lead.modes["antigravity-cli"].effort, "medium");
    assert.equal(route("lead", "normal", "antigravity-cli", { roles: loadRoles(path).roles }).effort, "medium");
  }
});

test("H1 regression (rn-a56692f89615): medium-all-1219 file with legacy gemini-4-hydrogen-medium Lead upgrades to high in both orders", async () => {
  const { handleRolesApi } = await import("../server/roles-api.mjs");
  const { loadProfiles } = await import("../server/profiles.mjs");
  const builtinGemini = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const builtinBrainstorm = DEFAULT_PACK_PROFILES.find((p) => p.name === "Brainstorm - Gemini");
  const makeHydrogenFixture = (prefix, overrides = {}) => {
    const dir = mkdtempSync(join(TMP, prefix));
    const path = join(dir, "profiles.json");
    const ladderPath = join(dir, "stakes-ladder.json");
    writeFileSync(path, JSON.stringify({
      schemaVersion: 2,
      roleEffortPolicy: "medium-all-1219",
      profiles: [
        { ...builtinGemini, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium", ...overrides },
        { ...builtinBrainstorm },
      ],
      roles: {
        lead: {
          name: "Lead",
          prompt: builtinGemini.notes,
          modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Lead - Gemini" } },
        },
        brainstorm: {
          name: "Brainstorm",
          prompt: builtinBrainstorm.notes,
          modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Brainstorm - Gemini" } },
        },
      },
    }));
    return { path, ladderPath };
  };

  // (a) Opening Profiles first yields v2 Lead high.
  {
    const { path } = makeHydrogenFixture("neon-lead-h1-hydro-a-");
    const loadedV1 = loadProfiles(path, { autoSeed: false, paseoProfiles: [] });
    const leadV1 = loadedV1.profiles.find((p) => p.name === "Lead - Gemini");
    assert.equal(leadV1.model, "gemini-4-neon");
    assert.equal(leadV1.thinkingOptionId, "high");
    assert.equal(loadRoles(path).roles.lead.modes["antigravity-cli"].effort, "high");
  }

  // (b) Saving only Brainstorm first also upgrades v2 Lead to high (does not freeze stale medium).
  {
    const { path, ladderPath } = makeHydrogenFixture("neon-lead-h1-hydro-b-");
    let reply;
    await handleRolesApi(
      { method: "PUT" },
      {},
      {
        profilesPath: path,
        ladderPath,
        readBody: async () => ({
          roles: {
            brainstorm: {
              name: "Brainstorm",
              prompt: builtinBrainstorm.notes,
              modes: { "antigravity-cli": { modeId: "accept-edits", effort: "medium", from: "Brainstorm - Gemini" } },
            },
          },
        }),
        sendJson: (_res, status, body) => { reply = { status, body }; },
      },
    );
    assert.equal(reply.status, 200);
    assert.equal(reply.body.roles.lead.modes["antigravity-cli"].effort, "high");
    assert.equal(loadRoles(path).roles.lead.modes["antigravity-cli"].effort, "high");
    const loadedV1 = loadProfiles(path, { autoSeed: false, paseoProfiles: [] });
    const leadV1 = loadedV1.profiles.find((p) => p.name === "Lead - Gemini");
    assert.equal(leadV1.model, "gemini-4-neon");
    assert.equal(leadV1.thinkingOptionId, "high");
    assert.equal(loadRoles(path).roles.lead.modes["antigravity-cli"].effort, "high");
  }

  // (c) Modified legacy hydrogen profile (custom id or custom notes) keeps v2 Lead at medium.
  for (const [label, overrides] of [
    ["custom-id", { id: "custom_lead_hydro" }],
    ["custom-notes", { notes: "Owner customized hydrogen notes" }],
    ["low-effort", { thinkingOptionId: "low" }],
  ]) {
    const { path } = makeHydrogenFixture(`neon-lead-h1-hydro-${label}-`, overrides);
    assert.equal(loadRoles(path).roles.lead.modes["antigravity-cli"].effort, "medium", label);
  }
});

test("M2 regression (rn-a56692f89615): unmarked partial v2 file synthesizing missing lead drops retired Codex high to medium", () => {
  const builtinCodex = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Codex");
  const builtinGemini = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const dir = mkdtempSync(join(TMP, "neon-lead-m2-partial-"));
  const unmarkedPath = join(dir, "unmarked.json");
  writeFileSync(unmarkedPath, JSON.stringify({
    schemaVersion: 2,
    profiles: [
      { ...builtinCodex, modeId: "default", thinkingOptionId: "high" },
      { ...builtinGemini, model: "gemini-4-neon", thinkingOptionId: "medium" },
    ],
    roles: {
      brainstorm: { name: "Brainstorm", modes: { codex: { modeId: "default", effort: "medium" } } },
    },
  }));
  const unmarked = loadRoles(unmarkedPath).roles;
  assert.equal(unmarked.lead.modes.codex.effort, "medium", "retired Codex high drops to medium");
  assert.equal(unmarked.lead.modes["antigravity-cli"].effort, "high", "unmodified Gemini Neon medium upgrades to high");

  // With v1 leadGeminiEffortPolicy stamped, Codex retired high still drops to medium while Gemini medium is preserved.
  const stampedGeminiPath = join(dir, "stamped-gemini.json");
  writeFileSync(stampedGeminiPath, JSON.stringify({
    schemaVersion: 2,
    leadGeminiEffortPolicy: "neon-lead-high-0102",
    profiles: [
      { ...builtinCodex, modeId: "default", thinkingOptionId: "high" },
      { ...builtinGemini, model: "gemini-4-neon", thinkingOptionId: "medium" },
    ],
    roles: {
      brainstorm: { name: "Brainstorm", modes: { codex: { modeId: "default", effort: "medium" } } },
    },
  }));
  const stamped = loadRoles(stampedGeminiPath).roles;
  assert.equal(stamped.lead.modes.codex.effort, "medium", "retired Codex high still drops to medium");
  assert.equal(stamped.lead.modes["antigravity-cli"].effort, "medium", "v1-stamped Gemini medium stays medium");
});

test("idea-3086: resolveModelRequest honors requested thinkingOptionId over exact match for bracketed model IDs", () => {
  const bracketed = [{ modelId: "m[low]" }, { modelId: "m[medium]" }, { modelId: "m[high]" }];
  assert.equal(resolveModelRequest("m[medium]", bracketed, "high"), "m[high]");
  assert.equal(resolveModelRequest("m[medium]", bracketed, "low"), "m[low]");
  assert.equal(resolveModelRequest("m[medium]", bracketed, "medium"), "m[medium]");
  assert.equal(resolveModelRequest("m[medium]", bracketed, ""), "m[medium]");
  // If the requested effort sibling is not advertised, keep the stored exact id.
  assert.equal(resolveModelRequest("m[medium]", [{ modelId: "m[medium]" }], "high"), "m[medium]");
  // When both bare and bracketed variants are advertised, an explicit effort selects m[effort].
  const bareAndBracketed = [{ modelId: "m" }, { modelId: "m[medium]" }, { modelId: "m[high]" }];
  assert.equal(resolveModelRequest("m", bareAndBracketed, "high"), "m[high]");
  assert.equal(resolveModelRequest("m", bareAndBracketed, ""), "m");
});
