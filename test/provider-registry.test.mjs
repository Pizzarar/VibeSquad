// B1 (docs/PLAN_MODEL_AGNOSTIC_1211.md): the provider/family registry is the one source of review families.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_FAMILIES,
  PROVIDERS,
  PROBE_COMMANDS,
  ROLE_PROVIDER_CHAINS,
  canonicalFamily,
  capAliasRoute,
  providerModelRows,
} from "../server/providers-catalog.mjs";
import { modelRows, validateModelRegistry } from "../server/provider-registry.mjs";
import { priceFor } from "../runner/adapters/pricing.mjs";
import { REVIEW_FAMILIES, parseWriterFamilies, reviewFamilyOf, routeFamiliesOf, writerFamiliesFromAgents } from "../server/review-writer.mjs";
import { capKin, normalizeProviderFamily, pickRoleProfile } from "../server/provider-failover.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";

test("reviewFamilyOf: every provider x model row in the registry resolves to the row's family", () => {
  const rows = providerModelRows();
  assert.ok(rows.length >= Object.keys(PROVIDERS).length);
  for (const id of Object.keys(PROVIDERS)) assert.ok(rows.some((r) => r.provider === id), `${id} has a model row`);
  for (const { provider, model, family } of rows) {
    assert.ok(MODEL_FAMILIES[family], `${provider}/${model}: ${family} is a registry family`);
    assert.equal(reviewFamilyOf(provider, model), family, `${provider} x ${model}`);
    assert.equal(reviewFamilyOf(`${provider}/${model}`), family, `${provider}/${model} as one string`);
    assert.equal(reviewFamilyOf("", model), family, `bare ${model}`);
  }
  // A bare provider id = its own family.
  for (const [id, p] of Object.entries(PROVIDERS)) assert.equal(reviewFamilyOf(id), p.family, id);
});

test("review family = model lineage, not the CLI (Decided)", () => {
  assert.equal(reviewFamilyOf("codex", "gpt-5.4"), "codex", "GPT on codex");
  assert.equal(reviewFamilyOf("codex"), "codex");
  assert.equal(reviewFamilyOf("openai"), "codex", "openai alias");
  assert.equal(reviewFamilyOf("opencode", "deepseek/deepseek-v4-pro"), "deepseek");
  assert.equal(reviewFamilyOf("opencode"), "deepseek");
  assert.equal(reviewFamilyOf("antigravity-cli", "claude-opus-5-5-high"), "claude", "agy-claude is claude");
  assert.equal(reviewFamilyOf("agy-claude"), "claude");
  assert.equal(reviewFamilyOf("antigravity-cli/claude-opus-5-5"), "claude");
  // r4 (rn-ffa6be89bd26 H1): an id naming two lineages (claude + gpt) is a partial match, unknown (was claude by prefix).
  assert.equal(reviewFamilyOf("antigravity-cli/claude-gpt"), "");
  assert.equal(reviewFamilyOf("antigravity-cli", "gemini-4-neon"), "gemini");
  assert.equal(reviewFamilyOf("antigravity-cli", "gpt-6"), "codex", "agy GPT pool is codex by lineage (agy-gpt-codex-family, B6)");
  assert.equal(reviewFamilyOf("", "qwen/qwen3-coder"), "qwen");
  assert.equal(reviewFamilyOf("", "llama-4-scout"), "llama");
  assert.equal(reviewFamilyOf("nonsense-provider"), "");
});

test("old family string `opencode` is an alias of deepseek wherever records and labels are read", () => {
  assert.equal(canonicalFamily("opencode"), "deepseek");
  assert.equal(canonicalFamily("deepseek"), "deepseek");
  assert.deepEqual(parseWriterFamilies("opencode"), ["deepseek"]);
  assert.deepEqual(parseWriterFamilies("claude+opencode"), ["claude", "deepseek"]);
  assert.deepEqual(routeFamiliesOf("opencode"), ["opencode"]);
  assert.deepEqual(routeFamiliesOf("deepseek"), ["opencode"]);
  assert.deepEqual(routeFamiliesOf("codex"), ["codex"]);
  // A Review on an old `opencode` writer still skips the opencode route, same as a `deepseek` writer.
  const a = roleSpawnProfile("Review", { writerFamilies: ["opencode"] });
  const b = roleSpawnProfile("Review", { writerFamilies: ["deepseek"] });
  assert.equal(a.route.provider, b.route.provider);
  assert.deepEqual(a.route.writerFamilies, ["deepseek"]);
  assert.ok(!a.route.order?.includes?.("opencode"));
});

test("a GPT-written branch has writer family codex (census 2b)", () => {
  const unit = "gpt-unit";
  const run = { id: "g1", provider: "codex", model: "gpt-5.4", cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`, title: "Implement", labels: { role: "worker", profile: "Implement" } };
  assert.deepEqual(writerFamiliesFromAgents(unit, [run]), ["codex"]);
});

test("registry tables feed the catalog, chains and cap kin unchanged", () => {
  assert.deepEqual(REVIEW_FAMILIES, Object.keys(MODEL_FAMILIES));
  assert.deepEqual(PROBE_COMMANDS, { claude: "claude", codex: "codex-acp", "antigravity-cli": "agy", opencode: "opencode" });
  assert.deepEqual(ROLE_PROVIDER_CHAINS.review, ["antigravity-cli", "claude", "codex"]);
  assert.deepEqual(capKin("opencode"), ["opencode", "deepseek"]);
  assert.deepEqual(capKin("deepseek"), ["deepseek", "opencode"]);
  assert.equal(capAliasRoute("deepseek/deepseek-v4-pro"), "opencode");
  for (const [raw, want] of [["anthropic", "claude"], ["sonnet", "claude"], ["claude-opus-5-5", "claude"], ["gemini", "antigravity-cli"], ["gemini-4-neon", "antigravity-cli"], ["antigravity", "antigravity-cli"], ["agy", "antigravity-cli"], ["antigravity-cli/claude-gpt", "agy-claude"], ["claude-sonnet-5-5-medium", "agy-claude"], ["codex", "codex"], ["deepseek", "deepseek"]]) {
    assert.equal(normalizeProviderFamily(raw), want, raw);
  }
});

test("pickRoleProfile: by role, caller's provider first, else the role chain order (no provider-named first pick)", () => {
  const P = (name, role, provider) => ({ name, role, provider, model: "m" });
  const list = [P("Senior - DSP", "lead", "opencode"), P("Lead - Gemini", "lead", "antigravity-cli"), P("Lead - Claude", "lead", "claude"), P("Brainstorm - Gemini", "brainstorm", "antigravity-cli")];
  assert.equal(pickRoleProfile(list, "lead").name, "Lead - Gemini", "chain order: Gemini first");
  assert.equal(pickRoleProfile(list, "lead", "antigravity-cli").name, "Lead - Gemini", "caller's own provider");
  assert.equal(pickRoleProfile(list, "lead", "antigravity-cli/claude-opus-5-5-high").name, "Lead - Gemini", "agy runner");
  assert.equal(pickRoleProfile(list, "lead", "codex").name, "Lead - Gemini", "no codex lead -> chain");
  assert.equal(pickRoleProfile(list.filter((p) => p.provider !== "claude"), "lead").name, "Lead - Gemini", "Claude gone -> next in chain");
  assert.equal(pickRoleProfile(list, "brainstorm").name, "Brainstorm - Gemini");
  assert.equal(pickRoleProfile(list, "worker"), null, "no chain for worker");
  assert.equal(pickRoleProfile([], "lead"), null);
});

test("Claude coordinator profiles and allowlist are shared across the default pack and routing", async () => {
  const { COORDINATOR_PROFILES, defaultClaudeCoordinatorProfile, isOpusCoordinatorLane } = await import("../server/coordinator-profiles.mjs");
  const { DEFAULT_PACK_PROFILES } = await import("../server/profiles.mjs");
  const { resolveRoute } = await import("../server/role-route.mjs");
  for (const [lane, opus] of [
    ["vibesquad", true], ["bug-chaser", true], ["release-desk", true],
    ["model-agnostic-ops", false], ["usage", false], ["art-direction", false], ["", false],
  ]) {
    assert.equal(isOpusCoordinatorLane(lane), opus, lane);
    for (const role of ["lead", "brainstorm"]) {
      const profile = COORDINATOR_PROFILES.find(p => p.name === defaultClaudeCoordinatorProfile(role, lane));
      assert.deepEqual([profile.provider, profile.model, profile.modeId, profile.thinkingOptionId],
        ["claude", opus ? "claude-opus-5-5" : "claude-sonnet-5-5", "auto", "medium"]);
      assert.equal(DEFAULT_PACK_PROFILES.find(p => p.id === profile.id)?.name, profile.name);
      assert.equal(resolveRoute({ role, lane }).provider, "antigravity-cli");
      const route = resolveRoute({ role, lane, explicit: { provider: "claude" } });
      assert.deepEqual([route.provider, route.model, route.tier], [profile.provider, profile.model, opus ? "top" : "mid"]);
    }
  }
});

test("Go privacy flags force off status regardless of model name", () => {
  const options = { priceFor, ladder: {}, chains: {}, tiers: {}, modelIdsSource: "" };
  const row = modelRows().find(({ id }) => id === "opencode-go/glm-5.3");
  for (const flags of [{ training: true }, { zdr: false }]) {
    for (const status of ["active", "trial", "watch"]) {
      assert.match(validateModelRegistry({ ...options, rows: [{ ...row, ...flags, status }] }).join(), /training or non-ZDR rows must be off/);
    }
    assert.deepEqual(validateModelRegistry({ ...options, rows: [{ ...row, ...flags, status: "off" }] }), []);
  }
  assert.match(validateModelRegistry({ ...options, rows: [{ ...row, zdr: "false" }] }).join(), /zdr must be boolean/);

  const blocked = modelRows().filter(({ id, training, zdr }) => id.startsWith("opencode-go/") && (training === true || zdr === false));
  assert.deepEqual(blocked.map(({ id }) => id).sort(), [
    "opencode-go/beam-contributor", "opencode-go/grok-4.7", "opencode-go/iceman-contributor-free",
    "opencode-go/muse-spark-1.2-contributor", "opencode-go/muse-spark-1.3-contributor",
  ]);
  assert.ok(blocked.every(({ status }) => status === "off"));
});
