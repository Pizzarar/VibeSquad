import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GEMINI_CHEAP_MODEL } from "../server/model-ids.mjs";

import { CODEX_LISTED_FALLBACK, registerCustomProvider, clearCustomProviders } from "../server/provider-registry.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

async function loadDrawerModelHelpers() {
  const drawerSrc = readFileSync(resolve(ROOT, "src", "DrawerHeader.tsx"), "utf8");
  const startIdx = drawerSrc.indexOf("export function normalizeProviderId");
  const endIdx = drawerSrc.indexOf("export const providerModelsCache");
  assert.ok(startIdx >= 0 && endIdx > startIdx, "Could not locate buildProviderModelOptions in DrawerHeader.tsx");
  const tsSnippet = drawerSrc.slice(startIdx, endIdx);
  const jsSnippet = `import { customProviders, lineageOfModel, PROVIDERS, registryRow, ROUTE_POOLS, splitThinkingSuffix } from ${JSON.stringify(new URL("../server/provider-registry.mjs", import.meta.url).href)};
import { coordinatorProviderId } from ${JSON.stringify(new URL("../src/coordinatorChoices.ts", import.meta.url).href)};
${stripTypeScriptTypes(tsSnippet)}`;
  const mod = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(jsSnippet)}`);
  return { mod, drawerSrc };
}

test("fallback options follow the registry for aliases and newly registered providers", async (t) => {
  const { mod } = await loadDrawerModelHelpers();
  const { buildProviderModelOptions } = mod;
  assert.deepEqual(buildProviderModelOptions("openai"), CODEX_LISTED_FALLBACK);
  assert.deepEqual(buildProviderModelOptions("acme"), []);
  registerCustomProvider({ id: "acme", label: "Acme", models: ["acme-preview", "acme-small"] });
  t.after(clearCustomProviders);
  assert.deepEqual(buildProviderModelOptions("acme", "acme-current", [{ id: "acme-preview" }]),
    ["acme-current", "acme-preview", "acme-small"]);
});

test("2. buildProviderModelOptions returns multiple options for claude, antigravity-cli, codex, opencode even when currentModel is set", async () => {
  const { mod } = await loadDrawerModelHelpers();
  const { buildProviderModelOptions } = mod;

  const claudeOpts = buildProviderModelOptions("claude", "claude-opus-5-5");
  assert.ok(claudeOpts.length >= 3, `Expected >= 3 claude options, got ${claudeOpts.length}`);
  assert.equal(claudeOpts[0], "claude-opus-5-5");
  assert.ok(claudeOpts.includes("claude-sonnet-5-5"));
  assert.ok(claudeOpts.includes("claude-haiku-5-5"));

  const agyOpts = buildProviderModelOptions("antigravity-cli", "gemini-4-argon");
  assert.deepEqual(agyOpts, ["gemini-4-argon", "gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen"]);
  assert.deepEqual(buildProviderModelOptions("agy", "gemini-4-argon", [{ id: "claude-opus-5-5" }, { id: "gemini-pro-orchestrator-neon" }]), agyOpts);

  const codexOpts = buildProviderModelOptions("codex", "gpt-5.4");
  assert.ok(codexOpts.length >= 4, `Expected >= 4 codex options, got ${codexOpts.length}`);
  assert.ok(codexOpts.includes("gpt-6.2-sol") && !codexOpts.includes("gpt-4o"), "codex fallback = the census-listed gpt-6.x ids");

  const opencodeOpts = buildProviderModelOptions("opencode", "deepseek/deepseek-v4-pro");
  assert.ok(opencodeOpts.length >= 2, `Expected >= 2 opencode options, got ${opencodeOpts.length}`);
  assert.ok(!opencodeOpts.includes("deepseek/deepseek-flash"), "off rows are not suggested");
  assert.ok(opencodeOpts.includes("opencode-go/deepseek-v4.1-flash"));
});

test("3. buildProviderModelOptions merges and deduplicates currentModel, liveModels, and registry models in order", async () => {
  const { mod } = await loadDrawerModelHelpers();
  const { buildProviderModelOptions } = mod;

  const merged = buildProviderModelOptions(
    "claude",
    " custom-claude-exp ",
    [
      { id: "claude-live-1" },
      { id: "claude-opus-5-5" },
      { id: "custom-claude-exp" },
      { id: "  " },
    ],
  );

  assert.equal(merged[0], "custom-claude-exp", "currentModel should come first");
  assert.equal(merged[1], "claude-live-1", "unique live model should follow currentModel");
  assert.equal(merged[2], "claude-opus-5-5", "live model matching a hint is deduplicated");
  assert.equal(new Set(merged).size, merged.length, "options must be deduplicated");
  assert.ok(merged.includes("claude-sonnet-5-5"), "fallback hints must still be included");
});

test("4. DrawerHeader renders drawer-model-select, fetches listProviderModels, and avoids static global drawer-model-list id", async () => {
  const { drawerSrc: headerSrc } = await loadDrawerModelHelpers();
  const drawerSrc = headerSrc + readFileSync(resolve(ROOT, "src", "useAgentConfig.tsx"), "utf8"); // the model controls now live in the shared hook

  assert.match(drawerSrc, /data-testid="drawer-model-select"/, "Should render <select data-testid=\"drawer-model-select\">");
  assert.match(drawerSrc, /data-testid="drawer-model-input"/, "Should support custom model input mode");
  assert.match(drawerSrc, /listProviderModels\((?:agent\.provider|effectiveProvider)(?:, isRunnerId\(agent\.id\))?\)/, "Should fetch live provider models for agent.provider");
  assert.match(drawerSrc, /aria-label="Model"/, "Model control should include aria-label=\"Model\"");
  assert.doesNotMatch(drawerSrc, /id="drawer-model-list"/, "Must not use static global datalist id=\"drawer-model-list\"");
  assert.doesNotMatch(drawerSrc, /list="drawer-model-list"/, "Must not bind input to static global list=\"drawer-model-list\"");
  assert.match(drawerSrc, /drawer-model-list-\$\{agent\.id\}/, "Datalist ID should be scoped per agent.id");
});

test("idea-3240 D1: DrawerHeader no longer carries the duplicate idea-park box (/idea in One Chat replaces it)", () => {
  const src = readFileSync(resolve(ROOT, "src", "DrawerHeader.tsx"), "utf8");
  assert.ok(!src.includes("brainstorm-inbox-popover"));
  assert.ok(!src.includes("brainstorm-park-inbox-btn"));
  assert.ok(!src.includes("One idea per line"));
  assert.ok(!src.includes("shouldComposerSubmit"));
  assert.ok(src.includes("btn-brainstorm-summary"), "summary doc button stays");
});
