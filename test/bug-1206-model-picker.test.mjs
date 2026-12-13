import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GEMINI_CHEAP_MODEL, GEMINI_TOP_MODEL } from "../server/model-ids.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(resolve(ROOT, "src", "DrawerHeader.tsx"), "utf8");
function slice(from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `slice ${from}`);
  return src.slice(a, b);
}
async function load() {
  const js = `import { CODEX_LISTED_FALLBACK } from ${JSON.stringify(new URL("../server/provider-registry.mjs", import.meta.url).href)};
import { coordinatorProviderId } from ${JSON.stringify(new URL("../src/coordinatorChoices.ts", import.meta.url).href)};
const GEMINI_TOP_MODEL = ${JSON.stringify(GEMINI_TOP_MODEL)};
const GEMINI_CHEAP_MODEL = ${JSON.stringify(GEMINI_CHEAP_MODEL)};
${stripTypeScriptTypes(slice("export function thinkingLevelsFor", "export function nextModeInCycle"))}
${stripTypeScriptTypes(slice("export const PROVIDER_MODEL_HINTS", "export const providerModelsCache"))}
${stripTypeScriptTypes(slice("export function effectiveStagedSwitch", "export function resolveProviderSwitchTarget").replace(/export type ProviderSwitchTarget[^\n]*\n/, ""))}`;
  return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(js)}`);
}

const OFFERED = ["gemini-4-neon-high", "gemini-4-neon-low", "claude-opus-5-5-high", "claude-sonnet-5-5-low"];

for (const prov of ["antigravity-cli", "gemini", "antigravity"]) {
  test(`a. ${prov} model list holds no Claude ids`, async () => {
    const { buildProviderModelOptions } = await load();
    const out = buildProviderModelOptions(prov, "gemini-4-neon-high", [{ id: "claude-opus-5-5" }], OFFERED);
    assert.deepEqual(out.filter((m) => /^claude/i.test(m)), []);
    assert.ok(out.includes("gemini-4-neon-high") && out.includes("gemini-4-neon-low"));
  });
}

test("a. an agent's own current agy-claude model stays listed; Claude provider unaffected", async () => {
  const { buildProviderModelOptions } = await load();
  assert.ok(buildProviderModelOptions("antigravity-cli", "claude-opus-5-5-high", null, OFFERED).includes("claude-opus-5-5-high"));
  assert.ok(buildProviderModelOptions("claude", "claude-opus-5-5").includes("claude-sonnet-5-5"));
});

test("b. one effort control: Gemini gets no Think picker (effort is in the model id), Claude keeps Think", async () => {
  const { thinkingLevelsFor } = await load();
  assert.deepEqual(thinkingLevelsFor({}, true, "antigravity-cli"), [], "staged/fallback Gemini: no Think");
  assert.deepEqual(thinkingLevelsFor({ thinkingOptions: [] }, false, "antigravity-cli"), []);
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
