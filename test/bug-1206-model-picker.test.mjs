import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(resolve(ROOT, "src", "DrawerHeader.tsx"), "utf8");
function slice(from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `slice ${from}`);
  return src.slice(a, b);
}
async function load() {
  const js = `import { customProviders, DEFAULT_TIER_LADDER, lineageOfModel, PROVIDERS, registryRow, ROUTE_POOLS, splitThinkingSuffix } from ${JSON.stringify(new URL("../server/provider-registry.mjs", import.meta.url).href)};
import { coordinatorProviderId } from ${JSON.stringify(new URL("../src/coordinatorChoices.ts", import.meta.url).href)};
${stripTypeScriptTypes(slice("export function thinkingLevelsFor", "export function nextModeInCycle"))}
${stripTypeScriptTypes(slice("export function normalizeProviderId", "export const providerModelsCache"))}
${stripTypeScriptTypes(slice("export function effectiveStagedSwitch", "export function resolveProviderSwitchTarget").replace(/export type ProviderSwitchTarget[^\n]*\n/, ""))}`;
  return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(js)}`);
}

const OFFERED = ["gemini-4-neon-high", "gemini-4-neon-low", "claude-opus-5-5-high", "claude-sonnet-5-5-low"];

const REAL_AGY_MODELS = [
  "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
  "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
  "gemini-helium-high", "gemini-helium-xhigh", "gemini-helium-medium", "gemini-helium-low",
  "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
  "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator",
  "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
  "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
];

for (const prov of ["antigravity-cli", "gemini", "antigravity"]) {
  test(`a. ${prov} model list collapses effort suffixes to 4 base lines and excludes Claude + watch/drift rows`, async () => {
    const { buildProviderModelOptions } = await load();
    const out = buildProviderModelOptions(prov, "gemini-4-neon-high", REAL_AGY_MODELS.map((id) => ({ id })), REAL_AGY_MODELS);
    assert.deepEqual(out, ["gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen"]);
    assert.deepEqual(out.filter((m) => /^claude/i.test(m)), []);
    assert.deepEqual(out.filter((m) => /orchestrator/i.test(m)), []);
  });
}

test("a. an agent's own current agy-claude model stays listed (collapsed); Claude provider unaffected", async () => {
  const { buildProviderModelOptions } = await load();
  assert.ok(buildProviderModelOptions("antigravity-cli", "claude-opus-5-5-high", null, OFFERED).includes("claude-opus-5-5"));
  assert.ok(buildProviderModelOptions("claude", "claude-opus-5-5").includes("claude-sonnet-5-5"));
});

test("b. one effort control: Gemini exposes per-line effort levels in the single Think picker; Claude keeps Think; other ACP providers have none", async () => {
  const { thinkingLevelsFor } = await load();
  const live = REAL_AGY_MODELS.map((id) => ({ id }));
  assert.deepEqual(thinkingLevelsFor({}, true, "antigravity-cli"), ["low", "medium", "high", "xhigh"], "staged/fallback Gemini: default effort levels");
  assert.deepEqual(thinkingLevelsFor({ offered: { models: REAL_AGY_MODELS } }, false, "antigravity-cli", "gemini-4-neon-medium", live), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(thinkingLevelsFor({ offered: { models: REAL_AGY_MODELS } }, false, "antigravity-cli", "gemini-4-carbon-medium", live), ["low", "medium", "high"], "Carbon omits xhigh");
  assert.deepEqual(thinkingLevelsFor({ thinkingOptions: [] }, false, "codex"), []);
  assert.deepEqual(thinkingLevelsFor({ thinkingOptions: [] }, false, "opencode"), []);
  assert.deepEqual(thinkingLevelsFor({ thinkingOptions: [] }, false, "grok"), []);
  assert.deepEqual(thinkingLevelsFor({}, true, "claude"), ["low", "medium", "high"]);
  assert.deepEqual(thinkingLevelsFor({ thinkingOptions: [{ id: "high" }] }, false, "claude"), ["high"]);
});

test("c. no staged switch when staged provider equals current (alias-normalized)", async () => {
  const { effectiveStagedSwitch } = await load();
  const t = (provider) => ({ provider, model: "m", modeId: "x" });
  assert.equal(effectiveStagedSwitch(t("antigravity-cli"), "gemini"), null);
  assert.equal(effectiveStagedSwitch(t("gemini"), "antigravity-cli/gemini-4-neon-high"), null);
  assert.equal(effectiveStagedSwitch(null, "claude"), null);
  assert.deepEqual(effectiveStagedSwitch(t("antigravity-cli"), "claude"), t("antigravity-cli"));
});

test("a. gemini-cli / gemini-* provider ids also get the Gemini-only list", async () => {
  const { buildProviderModelOptions } = await load();
  const out = buildProviderModelOptions("gemini-cli", "gemini-4-neon-high", null, OFFERED);
  assert.deepEqual(out.filter((m) => /^claude/i.test(m)), []);
});

test("c. ⇄ button hidden while a switch is staged, shown otherwise", async () => {
  const { showProviderSwitchBtn } = await load();
  const toGemini = { provider: "antigravity-cli" };
  const staged = { provider: "antigravity-cli", model: "m", modeId: "x" };
  // Claude agent, Gemini staged: header shows Gemini, so no "Switch to Gemini".
  assert.equal(showProviderSwitchBtn(toGemini, staged, "antigravity-cli", false), false);
  assert.equal(showProviderSwitchBtn(toGemini, null, "antigravity-cli", false), false, "even without staged object, target == shown provider");
  assert.equal(showProviderSwitchBtn(toGemini, null, "claude", false), true, "plain Claude agent keeps the button");
  assert.equal(showProviderSwitchBtn(toGemini, null, "claude", true), false, "archived");
  assert.equal(showProviderSwitchBtn(null, null, "claude", false), false);
});
