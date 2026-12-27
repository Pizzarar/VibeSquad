import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";
import {
  PROVIDERS,
  providerUsesThinkingSuffixes,
  resolveModelRequest,
  resolveSuffixedModelId,
  splitThinkingSuffix,
} from "../server/provider-registry.mjs";
import {
  buildCatalog,
  clearModelProbeCache,
  probeModelLists,
} from "../server/providers-catalog.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const drawerSrc = readFileSync(resolve(ROOT, "src", "DrawerHeader.tsx"), "utf8");

function sliceDrawer(from, to) {
  const a = drawerSrc.indexOf(from);
  const b = drawerSrc.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `slice ${from} .. ${to}`);
  return drawerSrc.slice(a, b);
}

async function loadDrawerHelpers() {
  const js = `import { customProviders, DEFAULT_TIER_LADDER, lineageOfModel, PROVIDERS, registryRow, ROUTE_POOLS } from ${JSON.stringify(new URL("../server/provider-registry.mjs", import.meta.url).href)};
import { coordinatorProviderId } from ${JSON.stringify(new URL("../src/coordinatorChoices.ts", import.meta.url).href)};
${stripTypeScriptTypes(sliceDrawer("export function thinkingLevelsFor", "export function nextModeInCycle"))}
${stripTypeScriptTypes(sliceDrawer("export function normalizeProviderId", "export const providerModelsCache"))}`;
  return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(js)}`);
}

// Real `agy models` CLI output including all effort-suffixed lines, drift-seed watch rows, and routed Claude rows.
const REAL_AGY_CLI_OUTPUT = [
  "Fetching available models...",
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
  "gemini-4-neon-medium\tGemini Neon (Medium)",
  "gemini-4-neon-low\tGemini Neon (Low)",
  "gemini-4-carbon-medium\tGemini Carbon (Medium)",
  "gemini-4-carbon-high\tGemini Carbon (High)",
  "gemini-4-carbon-low\tGemini Carbon (Low)",
  "gemini-helium-high\tGemini Helium (High)",
  "gemini-helium-xhigh\tGemini Helium (XHigh)",
  "gemini-helium-medium\tGemini Helium (Medium)",
  "gemini-helium-low\tGemini Helium (Low)",
  "gemini-4-hydrogen-high\tGemini Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)",
  "gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)",
  "gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
  "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
].join("\n") + "\n";

const REAL_AGY_IDS = REAL_AGY_CLI_OUTPUT
  .split("\n")
  .filter((line) => line.includes("\t"))
  .map((line) => line.split("\t")[0]);

test("1. buildCatalog excludes drift-seed watch rows from real agy probe output", async () => {
  clearModelProbeCache();
  try {
    await probeModelLists({
      now: 1000,
      resolveImpl: (cmd) => ({ file: `/bin/${cmd}`, args: [] }),
      execImpl: (_file, _args, _opts, cb) => cb(null, REAL_AGY_CLI_OUTPUT),
    });
    const catalog = buildCatalog({ home: ROOT });
    const ids = catalog["antigravity-cli"].models.map((m) => m.id);
    assert.ok(ids.includes("gemini-4-neon-high"), "active probed ids stay available for effort discovery");
    const watchIds = PROVIDERS["antigravity-cli"].models.filter((r) => r.status === "watch").map((r) => r.id);
    assert.ok(watchIds.length >= 3, "real registry has agy watch rows");
    for (const w of watchIds) {
      assert.equal(ids.includes(w), false, `watch row ${w} must be excluded from catalog`);
    }
  } finally {
    clearModelProbeCache();
  }
});

test("2. buildProviderModelOptions over real agy registry + CLI output yields exactly 4 base lines", async () => {
  const { buildProviderModelOptions } = await loadDrawerHelpers();
  const liveModels = REAL_AGY_IDS.map((id) => ({ id }));
  const opts = buildProviderModelOptions("antigravity-cli", "gemini-4-neon-medium", liveModels, REAL_AGY_IDS);
  assert.deepEqual(opts, [
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-helium",
    "gemini-4-hydrogen",
  ]);
  for (const id of opts) {
    assert.equal(splitThinkingSuffix(id).effort, null, `${id} must have no effort suffix`);
  }
  assert.equal(opts.some((id) => /orchestrator/i.test(id)), false, "no drift-seed watch rows");
  assert.equal(opts.some((id) => /^claude/i.test(id)), false, "no routed Claude rows");
});

test("3. thinkingLevelsFor uses provider-specific live and staged effort levels", async () => {
  const { thinkingLevelsFor } = await loadDrawerHelpers();
  const liveModels = REAL_AGY_IDS.map((id) => ({ id }));
  assert.deepEqual(
    thinkingLevelsFor({ offered: { models: REAL_AGY_IDS } }, false, "antigravity-cli", "gemini-4-neon-high", liveModels),
    ["low", "medium", "high", "xhigh"],
  );
  assert.deepEqual(
    thinkingLevelsFor({ offered: { models: REAL_AGY_IDS } }, false, "antigravity-cli", "gemini-4-carbon-medium", liveModels),
    ["low", "medium", "high"],
  );
  assert.deepEqual(
    thinkingLevelsFor({ offered: { models: REAL_AGY_IDS } }, false, "antigravity-cli", "gemini-helium-low", liveModels),
    ["low", "medium", "high", "xhigh"],
  );
  assert.deepEqual(
    thinkingLevelsFor({ offered: { models: REAL_AGY_IDS } }, false, "antigravity-cli", "gemini-4-hydrogen-low", liveModels),
    ["low", "medium", "high", "xhigh"],
  );
  assert.deepEqual(thinkingLevelsFor({}, true, "antigravity-cli"), ["low", "medium", "high", "xhigh"]);
  // Other providers unchanged:
  assert.deepEqual(thinkingLevelsFor({ thinkingOptions: [{ id: "low" }, { id: "high" }] }, false, "claude"), ["low", "high"]);
  assert.deepEqual(thinkingLevelsFor({}, true, "claude"), ["low", "medium", "high"]);
  const codex = { provider: "codex", thinkingOptions: [{ id: "medium" }, { id: "max" }] };
  assert.deepEqual(thinkingLevelsFor(codex, false), ["medium", "max"]);
  assert.deepEqual(thinkingLevelsFor({}, true, "codex"), ["low", "medium", "high"]);
  // idea-3086: staged Codex Thinking uses per-model thinkingOptions from liveModels when present.
  const codexLive = [
    { id: "gpt-6.3-astra", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] },
    { id: "gpt-6-luna", thinkingOptions: [{ id: "minimal" }, { id: "low" }, { id: "medium" }] },
  ];
  assert.deepEqual(thinkingLevelsFor({}, true, "codex", "gpt-6.3-astra", codexLive), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(thinkingLevelsFor({}, true, "codex", "gpt-6-luna", codexLive), ["minimal", "low", "medium"]);
  assert.deepEqual(thinkingLevelsFor({}, true, "codex", "unknown-codex", codexLive), ["low", "medium", "high"]);
  assert.deepEqual(thinkingLevelsFor({}, false, "codex"), []);
  assert.deepEqual(thinkingLevelsFor({}, false, "grok"), []);
  assert.deepEqual(thinkingLevelsFor({}, false, "opencode"), []);
  assert.deepEqual(thinkingLevelsFor({}, true, "grok"), []);
  assert.deepEqual(thinkingLevelsFor({}, true, "opencode"), []);
});

test("4. line + effort resolves to concrete suffixed id for spawn, switch, and live edits", () => {
  assert.equal(resolveSuffixedModelId("gemini-4-neon", "xhigh", REAL_AGY_IDS), "gemini-4-neon-xhigh");
  assert.equal(resolveSuffixedModelId("gemini-4-carbon", "high", REAL_AGY_IDS), "gemini-4-carbon-high");
  assert.equal(resolveSuffixedModelId("gemini-4-carbon", "xhigh", REAL_AGY_IDS), "gemini-4-carbon-medium");
  assert.equal(resolveSuffixedModelId("gemini-helium", "low", REAL_AGY_IDS), "gemini-helium-low");
  assert.equal(resolveSuffixedModelId("gemini-4-hydrogen", "low", REAL_AGY_IDS), "gemini-4-hydrogen-low");

  // Server/runner spawn resolution via resolveModelRequest:
  const offered = REAL_AGY_IDS.map((modelId) => ({ modelId }));
  assert.equal(resolveModelRequest("gemini-4-neon", offered, "high"), "gemini-4-neon-high");
  assert.equal(resolveModelRequest("gemini-4-neon", offered, "xhigh"), "gemini-4-neon-xhigh");
  assert.equal(resolveModelRequest("gemini-4-carbon", offered, "low"), "gemini-4-carbon-low");
  // medium-all r2 H1: an effort Carbon does not advertise is unavailable (null), never another effort's variant.
  assert.equal(resolveModelRequest("gemini-4-carbon", offered, "xhigh"), null);
  assert.equal(resolveModelRequest("gemini-helium", offered, "low"), "gemini-helium-low");
  assert.equal(resolveModelRequest("gemini-4-hydrogen", offered, "medium"), "gemini-4-hydrogen-medium");
});

test("5. M1: filters and dash-suffixed effort resolver are scoped to Gemini; OpenCode keeps its models intact", async () => {
  const { buildProviderModelOptions } = await loadDrawerHelpers();
  assert.ok(buildProviderModelOptions("claude", "claude-opus-5-5").includes("claude-sonnet-5-5"));
  assert.ok(buildProviderModelOptions("codex", "gpt-6.2-sol").includes("gpt-6.3-astra"));
  assert.ok(buildProviderModelOptions("grok", "grok-4.7").includes("grok-4.6"));
  const ocOffered = ["opencode-go/deepseek-v4.1-flash", "opencode-go/qwen4-max", "opencode-go/qwen3.7-plus"];
  const oc = buildProviderModelOptions("opencode", "opencode-go/deepseek-v4.1-flash", ocOffered.map((id) => ({ id })), ocOffered);
  assert.ok(oc.includes("opencode-go/deepseek-v4.1-flash"));
  assert.ok(oc.includes("opencode-go/qwen4-max"), "OpenCode watch rows must stay visible in picker");
  assert.ok(oc.includes("opencode-go/qwen3.7-plus"), "OpenCode watch rows must stay visible in picker");

  // buildCatalog must keep OpenCode watch rows (e.g. from settings/profiles), while filtering Gemini watch rows:
  const catDir = mkdtempSync(join(tmpdir(), "bug2995-cat-"));
  try {
    writeFileSync(join(catDir, "settings.json"), JSON.stringify({
      runner: {
        providers: {
          opencode: { models: ["opencode-go/qwen4-max", "opencode-go/qwen3.7-plus"] },
        },
      },
    }));
    const catalog = buildCatalog({ home: catDir });
    const ocIds = catalog.opencode.models.map((m) => m.id);
    assert.ok(ocIds.includes("opencode-go/qwen4-max"), "buildCatalog keeps OpenCode watch row opencode-go/qwen4-max");
    assert.ok(ocIds.includes("opencode-go/qwen3.7-plus"), "buildCatalog keeps OpenCode watch row opencode-go/qwen3.7-plus");
  } finally {
    rmSync(catDir, { recursive: true, force: true });
  }

  // resolveModelRequest must NOT honor dash-suffixed effort for non-Gemini ACP providers:
  const ocDashVariants = [
    { modelId: "opencode-go/custom-low" },
    { modelId: "opencode-go/custom-medium" },
    { modelId: "opencode-go/custom-high" },
  ];
  assert.equal(
    resolveModelRequest("opencode-go/custom", ocDashVariants, "low", "opencode"),
    "opencode-go/custom-medium",
    "non-Gemini ACP provider ignores dash-suffixed effort and falls back to medium",
  );
  assert.equal(
    resolveModelRequest("opencode-go/custom", ocDashVariants, "high"),
    "opencode-go/custom-medium",
    "unregistered non-Gemini model ignores dash-suffixed effort",
  );
});

test("6. useAgentConfig submits Gemini model suffixes and Codex effort selections", async (t) => {
  const { buildProviderModelOptions, normalizeProviderId, thinkingLevelsFor } = await loadDrawerHelpers();
  const dir = mkdtempSync(join(tmpdir(), "bug2995-hook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const hookSrc = transformSync("useAgentConfig.tsx", readFileSync(resolve(ROOT, "src", "useAgentConfig.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^import type .*$/gm, "")
    .replace(/^import \{[^}]*\} from "react";$/m, "const { useState, useRef, useEffect } = globalThis.__shim2995;")
    .replace(/^import \{[^\n]*\} from "\.\/DrawerHeader";$/m, "const { providerSwitchOptions, buildProviderModelOptions, effectiveStagedSwitch, showProviderSwitchBtn, configNote, modesFor, nextModeInCycle, normalizeProviderId, nextProviderSwitchTarget, providerModelsCache, providerUsesThinkingSuffixes, resolveProviderSwitchTarget, resolveSuffixedModelId, setModeHelper, setModelHelper, setThinkingHelper, splitThinkingSuffix, thinkingLevelsFor } = globalThis.__dh2995;")
    .replace(/^import \{[^}]*\} from "\.\/(paseo|demoFlag|paseoProviders|runnerBridge|pixel|teams|panes|pinActions|profiles)";$/gm, (m, mod) => `const { ${m.match(/\{([^}]*)\}/)[1]} } = globalThis.__stubs2995.${mod};`);
  writeFileSync(join(dir, "Hook.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + hookSrc);

  const submittedModels = [];
  const submittedEfforts = [];
  const stagedCalls = [];
  const liveCache = new Map([["antigravity-cli", REAL_AGY_IDS.map((id) => ({ id }))]]);

  globalThis.__stubs2995 = {
    paseo: { updateAgent() {}, upsertLocalAgent() {} },
    demoFlag: { DEMO: false },
    paseoProviders: { listProviderModels: () => Promise.resolve({ models: liveCache.get("antigravity-cli") }) },
    runnerBridge: { runnerSpawn() {} },
    pixel: { providerSpec: () => ({ name: "Gemini", color: "#00f0ff", symbol: "◆" }) },
    profiles: { useProfiles: () => ({}) },
    teams: { kindOf: () => "worker" },
    panes: { openAgentInTab() {} },
    pinActions: { setLastBrainstormProfile() {} },
  };
  globalThis.__dh2995 = {
    providerSwitchOptions: () => [
      { provider: "antigravity-cli", label: "Antigravity (Gemini)", model: "gemini-4-neon", thinkingOptionId: "medium" },
      { provider: "codex", label: "Codex", model: "gpt-6.2-sol", thinkingOptionId: "medium" },
    ],
    buildProviderModelOptions,
    configNote: () => "",
    effectiveStagedSwitch: (s) => s,
    showProviderSwitchBtn: () => false,
    modesFor: () => [{ id: "accept-edits", label: "Accept edits" }],
    nextModeInCycle: () => "accept-edits",
    normalizeProviderId,
    nextProviderSwitchTarget: () => null,
    providerModelsCache: liveCache,
    providerUsesThinkingSuffixes,
    resolveProviderSwitchTarget: () => null,
    resolveSuffixedModelId,
    setModeHelper: async () => {},
    setModelHelper: async (_agent, m) => { submittedModels.push(m); },
    setThinkingHelper: async (agent, effort) => { submittedEfforts.push([agent.id, effort]); },
    splitThinkingSuffix,
    thinkingLevelsFor,
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.__shim2995 = { useState: (i) => [typeof i === "function" ? i() : i, () => {}], useRef: (v) => ({ current: v }), useEffect: () => {} };

  const { useAgentConfig } = await import(pathToFileURL(join(dir, "Hook.mjs")).href);

  // Live Gemini agent on gemini-4-neon-high:
  const cfg = useAgentConfig({
    agent: { id: "rn-gem", provider: "antigravity-cli", model: "gemini-4-neon-high", currentModeId: "accept-edits", labels: {}, offered: { models: REAL_AGY_IDS } },
    active: true,
    isBs: false,
    doRestart: async () => {},
  });
  const modelOptionValues = cfg.modelControl.props.children.flat().filter(Boolean).map((o) => o.props.value);
  assert.deepEqual(modelOptionValues, ["gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen", "__custom__"]);
  assert.equal(cfg.modelControl.props.value, "gemini-4-neon");
  assert.equal(cfg.thinkingSelect.props.value, "high");
  const thinkValues = cfg.thinkingSelect.props.children.flat().filter(Boolean).map((o) => o.props.value);
  assert.deepEqual(thinkValues, ["low", "medium", "high", "xhigh"]);

  // Switching model line to Carbon preserves effort "high" -> "gemini-4-carbon-high":
  cfg.modelControl.props.onChange({ target: { value: "gemini-4-carbon" } });
  assert.equal(submittedModels.at(-1), "gemini-4-carbon-high");

  // Switching effort to "low" on Neon -> "gemini-4-neon-low":
  cfg.thinkingSelect.props.onChange({ target: { value: "low" } });
  assert.equal(submittedModels.at(-1), "gemini-4-neon-low");

  // Staged switch to Gemini resolves concrete model + thinkingOptionId:
  const stagedCfg = useAgentConfig({
    agent: { id: "rn-cl", provider: "claude", model: "claude-opus-5-5", currentModeId: "auto", labels: {} },
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "antigravity-cli", model: "gemini-4-neon", thinkingOptionId: "medium" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  stagedCfg.modelControl.props.onChange({ target: { value: "gemini-helium" } });
  assert.equal(stagedCalls.at(-1).model, "gemini-helium-medium");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "medium");
  stagedCfg.thinkingSelect.props.onChange({ target: { value: "xhigh" } });
  assert.equal(stagedCalls.at(-1).model, "gemini-4-neon-xhigh");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "xhigh");

  assert.deepEqual(submittedEfforts, []);
  const codex = { id: "rn-sol", provider: "codex", model: "gpt-6.2-sol", labels: {}, thinkingOptionId: "high",
    thinkingOptions: [{ id: "medium" }, { id: "high" }, { id: "max" }] };
  const liveCodex = useAgentConfig({ agent: codex, active: true, isBs: false, doRestart: async () => {} });
  assert.equal(liveCodex.modelControl.props.value, "gpt-6.2-sol");
  assert.equal(liveCodex.thinkingSelect.props.value, "high");
  liveCodex.thinkingSelect.props.onChange({ target: { value: "max" } });
  assert.deepEqual(submittedEfforts, [["rn-sol", "max"]]);

  const target = { provider: "codex", model: "gpt-6.2-sol", thinkingOptionId: "medium" };
  const stagedCodex = useAgentConfig({
    agent: { ...codex, provider: "opencode", thinkingOptions: [] }, active: true, isBs: false, doRestart: async () => {},
    stagedSwitch: target, onStageSwitch: (next) => stagedCalls.push(next),
  });
  assert.equal(stagedCodex.thinkingSelect.props.value, "medium");
  stagedCodex.thinkingSelect.props.onChange({ target: { value: "low" } });
  assert.deepEqual(stagedCalls.at(-1), { ...target, thinkingOptionId: "low" });
  assert.deepEqual(submittedEfforts, [["rn-sol", "max"]]);
});

test("7. M2: live Think prefers session offered models over cached CLI list", async (t) => {
  const { buildProviderModelOptions, normalizeProviderId, thinkingLevelsFor } = await loadDrawerHelpers();
  const sessionOffered = [
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-high",
  ];
  const cachedCli = REAL_AGY_IDS.map((id) => ({ id })); // includes gemini-4-carbon-low

  assert.deepEqual(
    thinkingLevelsFor({ offered: { models: sessionOffered } }, false, "antigravity-cli", "gemini-4-carbon-medium", cachedCli),
    ["medium", "high"],
    "thinkingLevelsFor must not offer low from cached CLI list when session only offers medium+high",
  );

  const dir = mkdtempSync(join(tmpdir(), "bug2995-m2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hookSrc = transformSync("useAgentConfig.tsx", readFileSync(resolve(ROOT, "src", "useAgentConfig.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^import type .*$/gm, "")
    .replace(/^import \{[^}]*\} from "react";$/m, "const { useState, useRef, useEffect } = globalThis.__shim2995m2;")
    .replace(/^import \{[^\n]*\} from "\.\/DrawerHeader";$/m, "const { providerSwitchOptions, buildProviderModelOptions, effectiveStagedSwitch, showProviderSwitchBtn, configNote, modesFor, nextModeInCycle, normalizeProviderId, nextProviderSwitchTarget, providerModelsCache, providerUsesThinkingSuffixes, resolveProviderSwitchTarget, resolveSuffixedModelId, setModeHelper, setModelHelper, setThinkingHelper, splitThinkingSuffix, thinkingLevelsFor } = globalThis.__dh2995m2;")
    .replace(/^import \{[^}]*\} from "\.\/(paseo|demoFlag|paseoProviders|runnerBridge|pixel|teams|panes|pinActions|profiles)";$/gm, (m, mod) => `const { ${m.match(/\{([^}]*)\}/)[1]} } = globalThis.__stubs2995m2.${mod};`);
  writeFileSync(join(dir, "Hook.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + hookSrc);

  const submittedModels = [];
  const liveCache = new Map([["antigravity-cli", cachedCli]]);
  globalThis.__stubs2995m2 = {
    paseo: { updateAgent() {}, upsertLocalAgent() {} },
    demoFlag: { DEMO: false },
    paseoProviders: { listProviderModels: () => Promise.resolve({ models: cachedCli }) },
    runnerBridge: { runnerSpawn() {} },
    pixel: { providerSpec: () => ({ name: "Gemini", color: "#00f0ff", symbol: "◆" }) },
    profiles: { useProfiles: () => ({}) },
    teams: { kindOf: () => "worker" },
    panes: { openAgentInTab() {} },
    pinActions: { setLastBrainstormProfile() {} },
  };
  globalThis.__dh2995m2 = {
    providerSwitchOptions: () => [{ provider: "antigravity-cli", label: "Antigravity (Gemini)", model: "gemini-4-neon", thinkingOptionId: "medium" }],
    buildProviderModelOptions,
    configNote: () => "",
    effectiveStagedSwitch: (s) => s,
    showProviderSwitchBtn: () => false,
    modesFor: () => [{ id: "accept-edits", label: "Accept edits" }],
    nextModeInCycle: () => "accept-edits",
    normalizeProviderId,
    nextProviderSwitchTarget: () => null,
    providerModelsCache: liveCache,
    providerUsesThinkingSuffixes,
    resolveProviderSwitchTarget: () => null,
    resolveSuffixedModelId,
    setModeHelper: async () => {},
    setModelHelper: async (_agent, m) => { submittedModels.push(m); },
    setThinkingHelper: async () => {},
    splitThinkingSuffix,
    thinkingLevelsFor,
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.__shim2995m2 = { useState: (i) => [typeof i === "function" ? i() : i, () => {}], useRef: (v) => ({ current: v }), useEffect: () => {} };

  const { useAgentConfig } = await import(pathToFileURL(join(dir, "Hook.mjs")).href);

  // Live Carbon agent with medium+high offered (low only in cached CLI):
  const carbonCfg = useAgentConfig({
    agent: { id: "rn-c", provider: "antigravity-cli", model: "gemini-4-carbon-medium", currentModeId: "accept-edits", labels: {}, offered: { models: sessionOffered } },
    active: true,
    isBs: false,
    doRestart: async () => {},
  });
  const carbonThinkValues = carbonCfg.thinkingSelect.props.children.flat().filter(Boolean).map((o) => o.props.value);
  assert.deepEqual(carbonThinkValues, ["medium", "high"]);

  // Live Neon (low) switching to Carbon must resolve to offered gemini-4-carbon-medium, NOT cached gemini-4-carbon-low:
  const neonCfg = useAgentConfig({
    agent: { id: "rn-n", provider: "antigravity-cli", model: "gemini-4-neon-low", currentModeId: "accept-edits", labels: {}, offered: { models: sessionOffered } },
    active: true,
    isBs: false,
    doRestart: async () => {},
  });
  neonCfg.modelControl.props.onChange({ target: { value: "gemini-4-carbon" } });
  assert.equal(submittedModels.at(-1), "gemini-4-carbon-medium");
});

test("8. M3: cold catalog keeps base model and effort separate in staged switch so spawn resolves to offered variant", async (t) => {
  const { buildProviderModelOptions, normalizeProviderId, thinkingLevelsFor } = await loadDrawerHelpers();
  // Before probe returns (available = []), resolveSuffixedModelId must NOT synthesize unverified suffix ids:
  assert.equal(resolveSuffixedModelId("gemini-4-carbon", "xhigh", []), "gemini-4-carbon");
  assert.equal(resolveSuffixedModelId("gemini-helium", "xhigh", []), "gemini-helium");

  const dir = mkdtempSync(join(tmpdir(), "bug2995-m3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hookSrc = transformSync("useAgentConfig.tsx", readFileSync(resolve(ROOT, "src", "useAgentConfig.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^import type .*$/gm, "")
    .replace(/^import \{[^}]*\} from "react";$/m, "const { useState, useRef, useEffect } = globalThis.__shim2995m3;")
    .replace(/^import \{[^\n]*\} from "\.\/DrawerHeader";$/m, "const { providerSwitchOptions, buildProviderModelOptions, effectiveStagedSwitch, showProviderSwitchBtn, configNote, modesFor, nextModeInCycle, normalizeProviderId, nextProviderSwitchTarget, providerModelsCache, providerUsesThinkingSuffixes, resolveProviderSwitchTarget, resolveSuffixedModelId, setModeHelper, setModelHelper, setThinkingHelper, splitThinkingSuffix, thinkingLevelsFor } = globalThis.__dh2995m3;")
    .replace(/^import \{[^}]*\} from "\.\/(paseo|demoFlag|paseoProviders|runnerBridge|pixel|teams|panes|pinActions|profiles)";$/gm, (m, mod) => `const { ${m.match(/\{([^}]*)\}/)[1]} } = globalThis.__stubs2995m3.${mod};`);
  writeFileSync(join(dir, "Hook.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + hookSrc);

  const stagedCalls = [];
  const coldCache = new Map(); // cold catalog: probe has not returned yet
  globalThis.__stubs2995m3 = {
    paseo: { updateAgent() {}, upsertLocalAgent() {} },
    demoFlag: { DEMO: false },
    paseoProviders: { listProviderModels: () => Promise.resolve({ models: [] }) },
    runnerBridge: { runnerSpawn() {} },
    pixel: { providerSpec: () => ({ name: "Gemini", color: "#00f0ff", symbol: "◆" }) },
    profiles: { useProfiles: () => ({}) },
    teams: { kindOf: () => "worker" },
    panes: { openAgentInTab() {} },
    pinActions: { setLastBrainstormProfile() {} },
  };
  globalThis.__dh2995m3 = {
    providerSwitchOptions: () => [{ provider: "antigravity-cli", label: "Antigravity (Gemini)", model: "gemini-4-neon", thinkingOptionId: "medium" }],
    buildProviderModelOptions,
    configNote: () => "",
    effectiveStagedSwitch: (s) => s,
    showProviderSwitchBtn: () => false,
    modesFor: () => [{ id: "accept-edits", label: "Accept edits" }],
    nextModeInCycle: () => "accept-edits",
    normalizeProviderId,
    nextProviderSwitchTarget: () => null,
    providerModelsCache: coldCache,
    providerUsesThinkingSuffixes,
    resolveProviderSwitchTarget: () => null,
    resolveSuffixedModelId,
    setModeHelper: async () => {},
    setModelHelper: async () => {},
    setThinkingHelper: async () => {},
    splitThinkingSuffix,
    thinkingLevelsFor,
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.__shim2995m3 = { useState: (i) => [typeof i === "function" ? i() : i, () => {}], useRef: (v) => ({ current: v }), useEffect: () => {} };

  const { useAgentConfig } = await import(pathToFileURL(join(dir, "Hook.mjs")).href);

  // Cold staged switch on Carbon, selecting xhigh before probe returns:
  const coldCfg = useAgentConfig({
    agent: { id: "rn-cl", provider: "claude", model: "claude-opus-5-5", currentModeId: "auto", labels: {} },
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "antigravity-cli", model: "gemini-4-carbon", thinkingOptionId: "medium" },
    onStageSwitch: (target) => stagedCalls.push(target),
  });
  coldCfg.thinkingSelect.props.onChange({ target: { value: "xhigh" } });
  const staged = stagedCalls.at(-1);
  assert.equal(staged.model, "gemini-4-carbon", "cold catalog keeps bare base model in staged switch");
  assert.equal(staged.thinkingOptionId, "xhigh", "cold catalog keeps requested effort in thinkingOptionId");

  // At spawn, resolveModelRequest resolves base + effort against the destination's advertised ids. medium-all r2 H1:
  // xhigh is not advertised for Carbon, so it is unavailable (null; the ACP launch names the catalog), never -medium.
  const advertised = REAL_AGY_IDS.map((modelId) => ({ modelId }));
  assert.equal(resolveModelRequest(staged.model, advertised, staged.thinkingOptionId, "antigravity-cli"), null);
  assert.equal(resolveModelRequest(staged.model, advertised, "high", "antigravity-cli"), "gemini-4-carbon-high");
});

test("9. M4: Lead staged provider switch carries selected model and Think level through handoff to spawn", async () => {
  const handoffDraft = await import("../src/handoffDraft.ts");
  assert.equal(typeof handoffDraft.handoffSpawnOverrides, "function", "handoffSpawnOverrides helper exists");

  const leadProfile = { name: "Lead - Gemini", model: "gemini-4-neon", modeId: "accept-edits", thinkingOptionId: "medium" };
  const otherProfile = { name: "Lead - Codex", model: "gpt-6.2-sol", modeId: "default", thinkingOptionId: "high" };
  const draft = {
    text: "take over",
    onSpawned() {},
    model: "gemini-4-carbon",
    thinkingOptionId: "high",
    modeId: "plan",
  };

  // Matching profile preserves staged model, effort, and mode:
  assert.deepEqual(
    handoffDraft.handoffSpawnOverrides(leadProfile, "default", draft, "Lead - Gemini"),
    { model: "gemini-4-carbon", modeId: "plan", thinkingOptionId: "high", labels: {} },
  );

  // Switching to a different profile inside HandoffModal drops the previous profile's staged model/effort:
  assert.deepEqual(
    handoffDraft.handoffSpawnOverrides(otherProfile, "default", draft, "Lead - Gemini"),
    { model: "gpt-6.2-sol", modeId: "default", thinkingOptionId: "high", labels: {} },
  );

  // Verify AgentDrawer, HandoffModal, and paseo.ts wire model + thinkingOptionId end-to-end:
  const agentDrawerSrc = readFileSync(resolve(ROOT, "src", "AgentDrawer.tsx"), "utf8");
  assert.match(
    agentDrawerSrc,
    /openHandoff\(switchTarget\.profile,\s*\{[\s\S]*?switchTarget\.model[\s\S]*?switchTarget\.thinkingOptionId/,
    "AgentDrawer openHandoff carries staged model and thinkingOptionId",
  );
  const handoffModalSrc = readFileSync(resolve(ROOT, "src", "HandoffModal.tsx"), "utf8");
  assert.match(handoffModalSrc, /handoffSpawnOverrides\(/, "HandoffModal applies handoffSpawnOverrides");
  const paseoSrc = readFileSync(resolve(ROOT, "src", "paseo.ts"), "utf8");
  assert.match(paseoSrc, /runnerSpawn\(runnerSpawnRequest\(req\)\)/, "spawnTeamAgent sends the shared runner spawn body");
  const { runnerSpawnRequest } = await import("../src/spawn-env.ts");
  assert.equal(runnerSpawnRequest({ provider: "gemini", thinkingOptionId: "high" }).config.thinkingOptionId, "high",
    "runnerSpawnRequest forwards req.thinkingOptionId to runnerSpawn");
});

test("10. Solid756 M2: staged Codex picker clamps unsupported effort when switching models", async (t) => {
  const { buildProviderModelOptions, normalizeProviderId, thinkingLevelsFor } = await loadDrawerHelpers();
  const codexLive = [
    { id: "gpt-6.3-astra", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] },
    { id: "gpt-6-luna", thinkingOptions: [{ id: "low" }, { id: "medium" }] },
  ];

  const dir = mkdtempSync(join(tmpdir(), "bug2995-solid756-m2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hookSrc = transformSync("useAgentConfig.tsx", readFileSync(resolve(ROOT, "src", "useAgentConfig.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^import type .*$/gm, "")
    .replace(/^import \{[^}]*\} from "react";$/m, "const { useState, useRef, useEffect } = globalThis.__shim756m2;")
    .replace(/^import \{[^\n]*\} from "\.\/DrawerHeader";$/m, "const { providerSwitchOptions, buildProviderModelOptions, effectiveStagedSwitch, showProviderSwitchBtn, configNote, modesFor, nextModeInCycle, normalizeProviderId, nextProviderSwitchTarget, providerModelsCache, providerUsesThinkingSuffixes, resolveProviderSwitchTarget, resolveSuffixedModelId, setModeHelper, setModelHelper, setThinkingHelper, splitThinkingSuffix, thinkingLevelsFor } = globalThis.__dh756m2;")
    .replace(/^import \{[^}]*\} from "\.\/(paseo|demoFlag|paseoProviders|runnerBridge|pixel|teams|panes|pinActions|profiles)";$/gm, (m, mod) => `const { ${m.match(/\{([^}]*)\}/)[1]} } = globalThis.__stubs756m2.${mod};`);
  writeFileSync(join(dir, "Hook.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + hookSrc);

  const stagedCalls = [];
  const liveCache = new Map([["codex", codexLive]]);
  globalThis.__stubs756m2 = {
    paseo: { updateAgent() {}, upsertLocalAgent() {} },
    demoFlag: { DEMO: false },
    paseoProviders: { listProviderModels: () => Promise.resolve({ models: codexLive }) },
    runnerBridge: { runnerSpawn() {} },
    pixel: { providerSpec: () => ({ name: "Codex", color: "#00f0ff", symbol: "◆" }) },
    profiles: { useProfiles: () => ({}) },
    teams: { kindOf: () => "worker" },
    panes: { openAgentInTab() {} },
    pinActions: { setLastBrainstormProfile() {} },
  };
  globalThis.__dh756m2 = {
    providerSwitchOptions: () => [{ provider: "codex", label: "Codex", model: "gpt-6.3-astra", thinkingOptionId: "medium" }],
    buildProviderModelOptions,
    configNote: () => "",
    effectiveStagedSwitch: (s) => s,
    showProviderSwitchBtn: () => false,
    modesFor: () => [{ id: "default", label: "Default" }],
    nextModeInCycle: () => "default",
    normalizeProviderId,
    nextProviderSwitchTarget: () => null,
    providerModelsCache: liveCache,
    providerUsesThinkingSuffixes,
    resolveProviderSwitchTarget: () => null,
    resolveSuffixedModelId,
    setModeHelper: async () => {},
    setModelHelper: async () => {},
    setThinkingHelper: async () => {},
    splitThinkingSuffix,
    thinkingLevelsFor,
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.__shim756m2 = { useState: (i) => [typeof i === "function" ? i() : i, () => {}], useRef: (v) => ({ current: v }), useEffect: () => {} };

  const { useAgentConfig } = await import(pathToFileURL(join(dir, "Hook.mjs")).href);

  const agent = { id: "rn-cl", provider: "claude", model: "claude-opus-5-5", currentModeId: "auto", labels: {} };
  const astraCfg = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  assert.equal(astraCfg.thinkingSelect.props.value, "xhigh");
  assert.deepEqual(
    astraCfg.thinkingSelect.props.children.flat().filter(Boolean).map((o) => o.props.value),
    ["low", "medium", "high", "xhigh"],
  );

  // Switching from Astra (xhigh) to Luna (low/medium only) must clamp staged thinkingOptionId.
  astraCfg.modelControl.props.onChange({ target: { value: "gpt-6-luna" } });
  assert.equal(stagedCalls.at(-1).model, "gpt-6-luna");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "medium");

  // Even if a stale xhigh arrives on Luna, the picker must clamp display and not offer xhigh.
  const staleLunaCfg = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6-luna", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  assert.equal(staleLunaCfg.thinkingSelect.props.value, "medium");
  assert.deepEqual(
    staleLunaCfg.thinkingSelect.props.children.flat().filter(Boolean).map((o) => o.props.value),
    ["low", "medium"],
  );
});

test("11. staged Codex effort is not clamped until the catalog loads", async (t) => {
  const { buildProviderModelOptions, normalizeProviderId, thinkingLevelsFor } = await loadDrawerHelpers();
  const codexLive = [
    { id: "gpt-6.3-astra", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] },
    { id: "gpt-6-luna", thinkingOptions: [{ id: "low" }, { id: "medium" }] },
  ];

  const dir = mkdtempSync(join(tmpdir(), "bug2995-loading-clamp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hookSrc = transformSync("useAgentConfig.tsx", readFileSync(resolve(ROOT, "src", "useAgentConfig.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^import type .*$/gm, "")
    .replace(/^import \{[^}]*\} from "react";$/m, "const { useState, useRef, useEffect } = globalThis.__shimLoading;")
    .replace(/^import \{[^\n]*\} from "\.\/DrawerHeader";$/m, "const { providerSwitchOptions, buildProviderModelOptions, effectiveStagedSwitch, showProviderSwitchBtn, configNote, modesFor, nextModeInCycle, normalizeProviderId, nextProviderSwitchTarget, providerModelsCache, providerUsesThinkingSuffixes, resolveProviderSwitchTarget, resolveSuffixedModelId, setModeHelper, setModelHelper, setThinkingHelper, splitThinkingSuffix, thinkingLevelsFor } = globalThis.__dhLoading;")
    .replace(/^import \{[^}]*\} from "\.\/(paseo|demoFlag|paseoProviders|runnerBridge|pixel|teams|panes|pinActions|profiles)";$/gm, (m, mod) => `const { ${m.match(/\{([^}]*)\}/)[1]} } = globalThis.__stubsLoading.${mod};`);
  writeFileSync(join(dir, "Hook.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + hookSrc);

  const liveCache = new Map();
  let resolveCatalog;
  const catalogPromise = new Promise((r) => { resolveCatalog = r; });
  globalThis.__stubsLoading = {
    paseo: { updateAgent() {}, upsertLocalAgent() {} },
    demoFlag: { DEMO: false },
    paseoProviders: { listProviderModels: () => catalogPromise },
    runnerBridge: { runnerSpawn() {} },
    pixel: { providerSpec: () => ({ name: "Codex", color: "#00f0ff", symbol: "◆" }) },
    profiles: { useProfiles: () => ({}) },
    teams: { kindOf: () => "worker" },
    panes: { openAgentInTab() {} },
    pinActions: { setLastBrainstormProfile() {} },
  };
  globalThis.__dhLoading = {
    providerSwitchOptions: () => [{ provider: "codex", label: "Codex", model: "gpt-6.3-astra", thinkingOptionId: "medium" }],
    buildProviderModelOptions,
    configNote: () => "",
    effectiveStagedSwitch: (s) => s,
    showProviderSwitchBtn: () => false,
    modesFor: () => [{ id: "default", label: "Default" }],
    nextModeInCycle: () => "default",
    normalizeProviderId,
    nextProviderSwitchTarget: () => null,
    providerModelsCache: liveCache,
    providerUsesThinkingSuffixes,
    resolveProviderSwitchTarget: () => null,
    resolveSuffixedModelId,
    setModeHelper: async () => {},
    setModelHelper: async () => {},
    setThinkingHelper: async () => {},
    splitThinkingSuffix,
    thinkingLevelsFor,
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };

  const effects = [];
  globalThis.__shimLoading = {
    useState: (i) => [typeof i === "function" ? i() : i, () => {}],
    useRef: (v) => ({ current: v }),
    useEffect: (fn) => { effects.push(fn); },
  };

  const { useAgentConfig } = await import(pathToFileURL(join(dir, "Hook.mjs")).href);
  const agent = { id: "rn-cl", provider: "claude", model: "claude-opus-5-5", currentModeId: "auto", labels: {} };
  const stagedCalls = [];

  // While catalog is still loading (cache empty), staged xhigh on Astra must NOT be clamped to medium.
  const loadingCfg = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  for (const fn of effects.splice(0)) fn();
  assert.equal(loadingCfg.thinkingSelect.props.value, "xhigh");
  assert.deepEqual(stagedCalls, [], "must not clamp staged xhigh while Codex catalog is loading");

  // Submitting a model while catalog is still loading must also not clamp xhigh.
  loadingCfg.modelControl.props.onChange({ target: { value: "gpt-6-luna" } });
  assert.equal(stagedCalls.at(-1).model, "gpt-6-luna");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "xhigh", "must not overwrite thinkingOptionId while catalog is loading");

  // Once catalog loads and contains other models (but not the selected one), clamp to thinkingLevelsFor's fallback.
  liveCache.set("codex", [{ id: "gpt-6-luna", thinkingOptions: [{ id: "low" }, { id: "medium" }] }]);
  stagedCalls.length = 0;
  const missingModelCfg = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  for (const fn of effects.splice(0)) fn();
  assert.equal(missingModelCfg.thinkingSelect.props.value, "medium", "loaded catalog without selected model clamps display to fallback default");
  assert.deepEqual(
    missingModelCfg.thinkingSelect.props.children.flat().filter(Boolean).map((o) => o.props.value),
    ["low", "medium", "high"],
    "loaded catalog without selected model offers fallback levels only",
  );
  assert.equal(stagedCalls.at(-1)?.thinkingOptionId, "medium", "loaded catalog without selected model clamps staged effort via effect");

  // Reviewer probe: loaded catalog has Astra (xhigh) but not settings-only Luna.
  liveCache.set("codex", [{ id: "gpt-6.3-astra", thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] }]);
  stagedCalls.length = 0;
  const astraOnlyCfg = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  for (const fn of effects.splice(0)) fn();
  assert.equal(astraOnlyCfg.thinkingSelect.props.value, "xhigh");
  assert.deepEqual(
    astraOnlyCfg.thinkingSelect.props.children.flat().filter(Boolean).map((o) => o.props.value),
    ["low", "medium", "high", "xhigh"],
  );
  astraOnlyCfg.modelControl.props.onChange({ target: { value: "gpt-6-luna" } });
  assert.equal(stagedCalls.at(-1).model, "gpt-6-luna");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "medium", "switching from Astra xhigh to settings-only Luna clamps to medium");

  // Stale xhigh on settings-only Luna with loaded catalog clamps display, options, and staged switch.
  stagedCalls.length = 0;
  const staleSettingsLuna = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6-luna", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  for (const fn of effects.splice(0)) fn();
  assert.equal(staleSettingsLuna.thinkingSelect.props.value, "medium");
  assert.deepEqual(
    staleSettingsLuna.thinkingSelect.props.children.flat().filter(Boolean).map((o) => o.props.value),
    ["low", "medium", "high"],
  );
  assert.equal(stagedCalls.at(-1)?.thinkingOptionId, "medium");

  // Low is preserved when switching Astra low -> settings-only Luna.
  stagedCalls.length = 0;
  const astraOnlyLow = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "low" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  astraOnlyLow.modelControl.props.onChange({ target: { value: "gpt-6-luna" } });
  assert.equal(stagedCalls.at(-1).model, "gpt-6-luna");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "low");

  // Once catalog loads with Astra advertising xhigh and Luna advertising low/medium:
  liveCache.set("codex", codexLive);
  stagedCalls.length = 0;
  const astraLoaded = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  for (const fn of effects.splice(0)) fn();
  assert.equal(astraLoaded.thinkingSelect.props.value, "xhigh");
  assert.deepEqual(stagedCalls, []);

  // Switching Astra xhigh -> Luna resets to medium.
  astraLoaded.modelControl.props.onChange({ target: { value: "gpt-6-luna" } });
  assert.equal(stagedCalls.at(-1).model, "gpt-6-luna");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "medium");

  // Supported low is preserved when switching Astra low -> Luna.
  stagedCalls.length = 0;
  const astraLow = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "low" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  astraLow.modelControl.props.onChange({ target: { value: "gpt-6-luna" } });
  assert.equal(stagedCalls.at(-1).model, "gpt-6-luna");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "low");

  // Stale xhigh on Luna with catalog loaded clamps via useEffect too.
  stagedCalls.length = 0;
  const staleLuna = useAgentConfig({
    agent,
    active: true,
    isBs: false,
    doRestart: async () => {},
    stagedSwitch: { provider: "codex", model: "gpt-6-luna", thinkingOptionId: "xhigh" },
    onStageSwitch: (t) => stagedCalls.push(t),
  });
  for (const fn of effects.splice(0)) fn();
  assert.equal(staleLuna.thinkingSelect.props.value, "medium");
  assert.equal(stagedCalls.at(-1).thinkingOptionId, "medium");

  resolveCatalog({ models: codexLive });
});
