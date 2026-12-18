// R1 (docs/PLAN_MODEL_REGISTRY_1212.md): the model registry rows (provider-registry.mjs PROVIDERS[*].models, widened) and the
// model-ids.mjs constants that read them.
import assert from "node:assert/strict";
import test from "node:test";
import { priceFor } from "../runner/adapters/pricing.mjs";
import { CODEX_LISTED_FALLBACK } from "../server/codex-models.mjs";
import * as ids from "../server/model-ids.mjs";
import { MODEL_ROW_FIELDS, ROUTE_POOLS, DEFAULT_TIER_LADDER, automaticRung, isRegionGated, rungModels, modelRowOf, modelRows, validateModelRegistry } from "../server/provider-registry.mjs";

test("the shipped registry passes the validator (pool, family, priceRef or plan, unique ids, no trial ladder slot)", () => {
  assert.deepEqual(validateModelRegistry({ priceFor }), []);
  for (const r of modelRows()) for (const f of MODEL_ROW_FIELDS) assert.ok(f in r, `${r.id} lacks ${f}`);
});

test("validator catches each rule", () => {
  const good = modelRows().find((r) => r.id === "claude-opus-5-5");
  const run = (patch, extra = []) => validateModelRegistry({ priceFor, ladder: {}, chains: {}, tiers: {}, rows: [{ ...good, ...patch }, ...extra] });
  assert.match(run({ pool: "" }).join("\n"), /pool/);
  assert.match(run({ pool: "nowhere" }).join("\n"), /pool/);
  assert.match(run({ family: "" }).join("\n"), /family/);
  assert.match(run({ priceRef: "no-such-model" }).join("\n"), /priceRef/);
  assert.match(run({ priceRef: undefined }).join("\n"), /priceRef/);
  assert.match(run({}, [good]).join("\n"), /duplicate id/);
  assert.match(run({ status: "maybe" }).join("\n"), /status/);
  assert.match(run({ retireDate: "12/23" }).join("\n"), /retireDate/);
  assert.match(run({ status: "trial" }).join("\n"), /ladder slot/); // opus carries bestRoles
  assert.deepEqual(run({ status: "off", bestRoles: [], pool: "", family: "", priceRef: "" }), []); // off rows are not held to pool/family/price
});

test("trial and off rows retain their catalog policies", () => {
  const by = (s) => modelRows().filter((r) => r.status === s).map((r) => r.id);
  const trial = by("trial");
  const codexActive = ["gpt-6.2-sol", "gpt-6.3-astra"];
  assert.deepEqual(CODEX_LISTED_FALLBACK.filter((id) => !trial.includes(id)), codexActive);
  assert.ok(codexActive.every((id) => by("active").includes(id)));
  assert.ok(trial.includes("ollama/qwen3-coder:30b"));
  const { status, source } = modelRowOf("opencode-go/deepseek-v4-pro");
  assert.equal(status, "off");
  assert.equal(source, "China-hosted; account region gate off (owner call)");
  assert.deepEqual(modelRowOf("opencode-go/deepseek-v4-pro").bestRoles, []);
  assert.ok(trial.every((id) => !id.startsWith(ids.OPENCODE_GO_PREFIX)));
  assert.ok(trial.every((id) => modelRowOf(id).bestRoles.length === 0), "trial rows never sit on the ladder");
  for (const id of ["ollama/llama3.3:70b", "deepseek/deepseek-v4-pro", "deepseek/deepseek-flash", "deepseek/deepseek-v4-flash"]) assert.ok(by("off").includes(id), id);
  assert.ok(modelRows().filter((r) => r.pool === "opencode-go").every((r) => r.priceRef === "plan" && ROUTE_POOLS["opencode-go"]));
  assert.equal(modelRowOf("opencode-go/kimi-k3").replacedBy, "opencode-go/kimi-k3.1-pro");
  assert.equal(modelRowOf("opencode-go/qwen3.8-max").status, "off");
  assert.equal(modelRows().find(({ id }) => id === "opencode-go/qwen4-max").status, "watch");
  const luna = modelRowOf("gpt-5.6-luna");
  assert.equal(luna.status, "off");
  assert.equal(luna.retireDate, "2026-12-23");
  assert.deepEqual(luna.bestRoles, []);
  assert.equal(CODEX_LISTED_FALLBACK.includes(luna.id), false);
  assert.equal(modelRowOf("gpt-6.2-astra").status, "off");
  assert.equal(CODEX_LISTED_FALLBACK.includes("gpt-6.2-astra"), false);
  for (const id of ["gemini-4-argon", "opencode-go/gemini-4-argon"]) {
    const { status, retireDate, replacedBy } = modelRowOf(id);
    assert.deepEqual({ status, retireDate, replacedBy }, { status: "off", retireDate: "2026-12-15", replacedBy: "gemini-4-carbon" });
  }
  assert.equal(modelRowOf("claude-fable-5-1").status, "off");
  assert.equal(modelRowOf("claude-fable-5-1").storedReplacement, "claude-fable-5-2");
});

test("model-ids.mjs constants read the registry with promoted values", () => {
  assert.deepEqual(
    {
      GEMINI_TOP_MODEL: ids.GEMINI_TOP_MODEL, GEMINI_CARBON_MODEL: ids.GEMINI_CARBON_MODEL, GEMINI_CHEAP_MODEL: ids.GEMINI_CHEAP_MODEL,
      DEEPSEEK_TOP_MODEL: ids.DEEPSEEK_TOP_MODEL, DEEPSEEK_CHEAP_MODEL: ids.DEEPSEEK_CHEAP_MODEL,
      AGY_CLAUDE_TOP_MODEL: ids.AGY_CLAUDE_TOP_MODEL, AGY_CLAUDE_MID_MODEL: ids.AGY_CLAUDE_MID_MODEL,
      QWEN_MID_MODEL: ids.QWEN_MID_MODEL, QWEN_LOCAL_MODEL: ids.QWEN_LOCAL_MODEL, LLAMA_MID_MODEL: ids.LLAMA_MID_MODEL, LLAMA_LOCAL_MODEL: ids.LLAMA_LOCAL_MODEL,
    },
    {
      GEMINI_TOP_MODEL: "gemini-4-neon", GEMINI_CARBON_MODEL: "gemini-4-carbon", GEMINI_CHEAP_MODEL: "gemini-4-hydrogen-low",
      DEEPSEEK_TOP_MODEL: "deepseek/deepseek-v4-pro", DEEPSEEK_CHEAP_MODEL: "deepseek/deepseek-flash",
      AGY_CLAUDE_TOP_MODEL: "claude-opus-5-5-high", AGY_CLAUDE_MID_MODEL: "claude-sonnet-5-5-medium",
      QWEN_MID_MODEL: "qwen/qwen3-coder-plus", QWEN_LOCAL_MODEL: "ollama/qwen3-coder:30b", LLAMA_MID_MODEL: "meta-llama/llama-4-maverick", LLAMA_LOCAL_MODEL: "ollama/llama3.3:70b",
    },
  );
  assert.deepEqual({ ...ids.RETIRED_MODEL_IDS }, { "claude-fable-5-1": "claude-fable-5-2", "gpt-5.6-luna": "gpt-6.2-sol", "gemini-4-argon": "gemini-4-neon", "opencode-go/kimi-k3": "opencode-go/kimi-k3.1-pro" });
  assert.deepEqual([...ids.RETIRED_FLASH_MODEL_IDS], ["gemini-3.8-flash", "gemini-3.8-flash-low", "gemini-3.8-flash-medium", "gemini-3.8-flash-high"]);
  assert.deepEqual([ids.AGY_CLAUDE_FAMILY, ids.OPENCODE_QWEN_POOL, ids.OPENCODE_LLAMA_POOL, ids.OPENCODE_GO_POOL, ids.OPENCODE_GO_PREFIX], ["agy-claude", "opencode-qwen", "opencode-llama", "opencode-go", "opencode-go/"]);
});

test("watch rows and separate Go-pool rows never widen what a provider serves (B3 fail-closed family stays \"\")", async () => {
  const { familyOfProviderModel, servedFamilies } = await import("../server/provider-registry.mjs");
  assert.equal(familyOfProviderModel("opencode", "claude-sonnet-5-5"), "");
  assert.equal(familyOfProviderModel("opencode", "gemini-4-neon"), "");
  assert.ok(!servedFamilies("opencode").includes("claude"));
  assert.equal(familyOfProviderModel("opencode", "opencode-go/gemini-4-argon"), "gemini");
  assert.equal(modelRowOf("opencode-go/gpt-5.6-luna"), null);
  assert.ok(modelRows().some((r) => r.id === "opencode-go/gpt-5.6-luna" && r.status === "watch"), "the watch row stays in modelRows()");
});

test("Go DeepSeek Flash Fast stays on watch and out of cheap Pre-check routing", () => {
  const row = modelRows().find(r => r.id === "opencode-go/deepseek-v4.1-flash-fast");
  assert.equal(row.status, "watch");
  assert.deepEqual(row.bestRoles, []);
  assert.equal(modelRowOf(row.id), null);
  assert.equal(automaticRung(row.pool, "cheap", "pre-check", row.id), false);
});

test("real automatic tables are checked independently of bestRoles on inactive rows", async () => {
  const { DEFAULT_TIER_LADDER } = await import("../server/stakes-ladder.mjs");
  const { ROLE_PROVIDER_CHAINS } = await import("../server/provider-failover.mjs");
  const { roleSpawnProfile } = await import("../server/spawn-route.mjs");
  for (const row of modelRows().filter(r => r.status !== "active")) {
    const pool = row.pool ?? row.provider;
    const ladder = { ...DEFAULT_TIER_LADDER, [pool]: { ...DEFAULT_TIER_LADDER[pool], cheap: { model: row.id } } };
    const chains = { ...ROLE_PROVIDER_CHAINS, review: [...ROLE_PROVIDER_CHAINS.review, pool] };
    assert.ok(validateModelRegistry({ priceFor, ladder, chains }).some(m => m.includes("no active ladder slot")), row.id);
    assert.notEqual(roleSpawnProfile("Pre-check", { ladder }).profile.model, row.id);
  }
  assert.match(validateModelRegistry({ priceFor, chains: { lead: ["opencode-go"] } }).join(), /no active role slot/);
  for (const id of ["ollama/qwen3-coder:30b", "gpt-6.3-astra"]) {
    const { provider, pool } = modelRowOf(id);
    const r = roleSpawnProfile("Implement", { kind: "spike", override: { provider, model: id } });
    assert.deepEqual([r.route.provider, r.profile.provider, r.profile.model], [pool, provider, id]);
  }
});

test("the observed Go China gate excludes the model independently of status", () => {
  const id = "opencode-go/deepseek-v4-pro";
  const row = modelRowOf(id);
  assert.equal(row.regionGated, "china");
  assert.equal(isRegionGated(row), true);
  assert.equal(isRegionGated(id), true);
  assert.equal(isRegionGated("unknown-model"), false);
  assert.deepEqual(modelRows().filter(isRegionGated).map(r => r.id), [id]);
  assert.ok(Object.values(DEFAULT_TIER_LADDER[row.pool]).flatMap(rungModels).every(r => r.model !== id));

  const bestRoles = [{ role: "implement", stakes: "mid", thinking: "medium" }];
  assert.equal(automaticRung(row.pool, "mid", "implement", id, "mid", { ...row, regionGated: undefined, status: "active", bestRoles }), true);
  assert.equal(automaticRung(row.pool, "mid", "implement", id, "mid", { ...row, status: "active", bestRoles }), false);
  for (const patch of [{ status: "active" }, { status: "trial" }, { bestRoles }]) {
    const errors = validateModelRegistry({ rows: [{ ...row, ...patch }], ladder: {}, chains: {}, tiers: {}, modelIdsSource: "" });
    assert.match(errors.join("\n"), /region-gated row cannot be active, trial, or have a ladder slot/);
  }
});

test("default role priors have offline row anchors and do not claim a priced cohort", () => {
  const rows = modelRows();
  for (const row of rows.filter(r => r.status === "active" && r.bestRoles.length)) {
    assert.ok(Object.keys(row.roleScores).length, row.id);
    for (const entry of Object.values(row.roleScores)) {
      assert.deepEqual([entry.basis, entry.n], ["web", 0], row.id);
    }
  }
  const warnings = [];
  assert.deepEqual(validateModelRegistry({ priceFor, now: Date.parse("2026-12-16"), warn: w => warnings.push(w) }), []);
  assert.equal(warnings.length, 81);
  assert.equal(warnings.filter(w => w.startsWith("xai/")).length, 10);
  assert.equal(warnings.filter(w => w.startsWith("grok-sub/grok-4.7")).length, 1);
  assert.ok(warnings.every(w => w.includes("stale research asOf")));
});

test("score shape, calendar days, measured threshold, exact model anchor and legacy row compatibility", () => {
  const row = modelRowOf("gpt-6.2-sol");
  const entry = { ...row.roleScores.implement, asOf: "2026-12-13" };
  const warnings = [];
  const run = (patch, now = "2027-01-12T23:59:59Z") => validateModelRegistry({
    rows: [{ ...row, ...patch }], priceFor, ladder: {}, tiers: {}, chains: {}, disabledProviders: [],
    modelIdsSource: "", now: Date.parse(now), warn: message => warnings.push(message),
  });
  const withEntry = (patch, role = "implement") => ({ roleScores: { [role]: { ...entry, ...patch } } });
  for (const score of [0, 0.5, 100]) assert.deepEqual(run(withEntry({ score })), []);
  assert.deepEqual(run(withEntry({ basis: "measured", n: 20 })), []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(run(withEntry({}), "2027-01-13"), []);
  assert.match(warnings.join(), /stale.*2026-12-13/);
  for (const patch of [
    { score: -1 }, { score: 101 }, { score: Infinity }, { score: NaN }, { score: "1" },
    { n: 1 }, { basis: "measured", n: 19 }, { basis: "measured", n: 20.1 },
    { asOf: "2026-02-29" }, { asOf: "12-13" }, { basis: "guess" }, { n: undefined },
  ]) assert.match(run(withEntry(patch)).join(), /roleScores/, JSON.stringify(patch));
  for (const roleScores of [[], null, {}, { review: null }, { unknown: entry }]) {
    assert.match(run({ roleScores }).join(), /roleScores/);
  }
  for (const scoreSource of [undefined, "ROLE_FIT_MAP.md", row.scoreSource.split("#")[0],
    modelRowOf("gpt-6.3-astra").scoreSource, row.scoreSource + "0000", "../" + row.scoreSource]) {
    assert.match(run({ scoreSource }).join(), /scoreSource/, scoreSource);
  }
  const { roleScores, scoreSource, ...legacy } = row;
  assert.deepEqual(validateModelRegistry({ rows: [legacy], priceFor, ladder: {}, tiers: {}, chains: {} }), []);
});

test("default-tier coverage counts distinct enabled lineages and requires reasons for missing generalists", async () => {
  const { ROLE_PROVIDER_CHAINS } = await import("../server/provider-registry.mjs");
  const check = (patch = {}) => validateModelRegistry({ priceFor, disabledProviders: [], ...patch });
  const lead = ROLE_PROVIDER_CHAINS.lead.filter(p => p !== "codex");
  const chains = { ...ROLE_PROVIDER_CHAINS, lead };
  assert.match(check({ chains }).join(), /lead: missing enabled family codex/);
  assert.match(check({ chains, familyExclusions: { lead: { codex: " " } } }).join(), /missing enabled/);
  const familyExclusions = { lead: { codex: "test an explicit role exception" } };
  assert.deepEqual(check({ chains, familyExclusions }), []);
  assert.doesNotMatch(check({ chains, disabledProviders: ["codex"] }).join(), /missing enabled family codex/);
  assert.match(check({ chains, familyExclusions, disabledProviders: ["claude"] }).join(), /lead: fewer than two/);
  const { lead: omitted, ...missing } = chains;
  assert.match(check({ chains: missing }).join(), /lead: fewer than two/);
  assert.match(check({ routingModes: { modes: { claude: "manual-only", codex: "off" } } }).join(), /planner: fewer than two/);
  assert.match(check({ chains: { ...chains, planner: ["claude", "agy-claude"] } }).join(), /planner: fewer than two/);
});
