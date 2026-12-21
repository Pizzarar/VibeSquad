import { parseSync } from "vite";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// Add data before the registry builds its frozen indexes. The same module
// instance reaches the router, review rule, limits reader and runner.
const fixture = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/server/provider-registry.mjs")) return result;
    const source = String(result.source)
      .replace("export const MODEL_FAMILIES = deepFreeze({", `$&
        forge: { label: "Forge", lines: ["one", "two"], tierAOnlyReviewLines: ["two"], routes: ["acme"], match: /^forge-/ },`)
      .replace("const providerEntries = {", `$&
        acme: {
          family: "forge", label: "Acme", adapter: "acp", cli: "acme", turnCap: 7,
          modes: [["safe", "Safe", ""]],
          oneShotToolsOff: { probedAt: "2026-12-13", transcriptRef: "fixture/acme" },
          oneShotGuest: { kind: "cli", args: ["--no-tools", "{model}"] },
          preambleTokens: 12_000, leanTools: true,
          needsToolOutputBudget: false, quotaAlertWindows: ["weekly"],
          process: { aliases: ["acme-run"], requiredArgs: /--agent/ },
          usageTable: {
            args: ["quota"], stateDirectory: [".acme"], signInFiles: ["sign-in"],
            pools: { "Acme Models": "acme" },
          },
          models: [{ id: "forge-one", family: "forge", pool: "acme", priceRef: "plan",
            retireDate: null, status: "active", source: "fixture", bestRoles: roles(["*", "mid", "medium"]) },
            { id: "forge-cheap", family: "forge", pool: "acme", priceRef: "plan",
              retireDate: null, status: "active", source: "fixture", bestRoles: roles(["*", "cheap", "low"]) }],
        },`)
      .replace("export const ROUTE_POOLS = deepFreeze({", `$&
        "acme-extra": { runner: "acme", family: "forge", keys: ["acme/extra"] },`);
    return { ...result, source };
  },
});
const { PROVIDER_IDS, DEFAULT_TIER_LADDER, modelRows, validateModelRegistry } = await import("../server/provider-registry.mjs");
fixture.deregister();
const { legacyRouteMeta, roleSpawnProfile, roleSpawnConfig, runnerProviderOf } = await import("../server/spawn-route.mjs");
const { ROLE_TABLE, LEGACY_ROUTES, routeProviderFamily } = await import("../server/role-route.mjs");
const { usageFromLimits } = await import("../server/limits-read.mjs");
const { PROVIDER_DISPLAY_NAME } = await import("../server/spawn-reason.mjs");
const { Runner, configPatch, providerFamily, DEFAULT_TURN_CAPS } = await import("../runner/runner.mjs");
const { matchProviderProcess } = await import("../runner/health-diag.mjs");
const dir = mkdtempSync(join(tmpdir(), "router-registry-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const profilesPath = join(dir, "empty.json");
const ladder = DEFAULT_TIER_LADDER;
const pools = Object.keys(ladder);

test("a new active registry family spawns, reviews, spills in both directions and reports pool usage", () => {
  const spawn = roleSpawnConfig("implement", { profilesPath, prefer: "acme" });
  assert.equal(spawn.spawnCfg.provider, "acme");
  assert.equal(spawn.spawnCfg.model, "forge-one");
  assert.equal(spawn.spawnCfg.modeId, "safe");
  const caps = pools.filter(id => id !== "acme");
  const via = roleSpawnProfile("review", { profilesPath, ladder, caps, writerFamilies: ["codex"] });
  assert.equal(via.route.provider, "acme");
  assert.equal(via.route.reason, "failover");
  assert.equal(via.reviewWaits, undefined);
  const own = roleSpawnProfile("review", { profilesPath, ladder, writerFamilies: ["forge"] });
  assert.ok(own.profile);
  assert.ok(!own.route.walk.includes("acme"));
  for (const pressure of [{ caps: ["acme"] }, { softCaps: ["acme"] }]) {
    const out = roleSpawnProfile("implement", { profilesPath, ladder, prefer: "acme", ...pressure });
    assert.notEqual(out.route.provider, "acme");
    assert.deepEqual(out.route.skipped, ["acme"]);
  }
  assert.equal(providerFamily("acme"), "forge");
  assert.equal(DEFAULT_TURN_CAPS.forge, 7);
  assert.equal(PROVIDER_DISPLAY_NAME.acme, "Acme");
  assert.equal(PROVIDER_DISPLAY_NAME.codex, "Codex");
  assert.equal(usageFromLimits([{ provider: "acme/extra", usedPct: 51, at: new Date().toISOString() }])[0].id, "acme-extra");
});

test("one-shot tools, lead context and quota alerts use Acme's registry capabilities", async () => {
  const { guestSeats } = await import("../server/council-ask.mjs");
  const { createDecisionAssistant } = await import("../server/decision-assistant.mjs");
  const { isNonClaudeProvider, providerPreambleTokens } = await import("../server/lead-handoff.mjs");
  const { leanApplies } = await import("../server/lean-tools.mjs");
  const { windowWatched } = await import("../server/quota-alert.mjs");
  const opts = { profilesPath, disabledProviders: ["claude"], ignoreDiskCaps: true };
  assert.equal(guestSeats(opts).find(seat => seat.provider === "acme").available, true);

  const calls = [];
  const assistant = createDecisionAssistant({
    providerOptions: opts,
    hasKey: provider => provider === "acme",
    runModel: async ({ provider, model }) => {
      calls.push({ provider, model });
      return { ok: true, text: JSON.stringify({ items: [{ id: "ny-1" }] }) };
    },
  });
  await assistant.enrich([{ id: "ny-1", rawText: "Ask", ask: "Ask", structured: true }]);
  assert.deepEqual(calls, [{ provider: "acme", model: "forge-cheap" }]);
  assert.equal(providerPreambleTokens({ provider: "acme" }), 12_000);
  assert.equal(isNonClaudeProvider("acme"), false);
  assert.equal(leanApplies("acme", {}), true);
  assert.equal(leanApplies("acme", { VS_LEAN: "off" }), false);
  assert.equal(windowWatched("acme", "weekly"), true);
  assert.equal(windowWatched("acme", "daily"), false);
});

test("an Acme-only Squad can seed and run daily audits", async () => {
  const { createSchedulesStore } = await import("../server/schedules.mjs");
  const configs = [];
  const backend = {
    async createAgent({ config }) {
      configs.push(config);
      return { id: "rn-audit" };
    },
  };
  const disabledProviders = PROVIDER_IDS.filter(id => id !== "acme");
  const store = createSchedulesStore({ home: dir, backend, providerOptions: { profilesPath, disabledProviders } });
  const teams = [{ id: "forge", paths: [dir], lanes: [{ id: "audit", kind: "audit" }] }];
  const [id] = store.seedAuditSchedules(teams, dir);
  assert.ok(id);
  assert.equal(store.get(id).target.config.model, "forge-one");
  await store.runOnce(id);
  assert.equal(configs[0].provider, "acme");
  assert.equal(configs[0].model, "forge-one");
  assert.equal(configs[0].modeId, "safe");
});

test("a fixture provider uses its process and quota metadata through the runner", async (t) => {
  assert.equal(matchProviderProcess({ name: "acme-run.exe", cmd: "acme-run.exe --agent" }), "acme");
  assert.equal(matchProviderProcess({ name: "acme-run.exe", cmd: "acme-run.exe quota" }), null);
  assert.deepEqual(configPatch("acme", { modeId: "safe" }), { acpMode: "safe" });

  let emit;
  const adapter = {
    start(args) {
      emit = args.emit;
      return { send() {}, cancel() {}, kill() {} };
    },
  };
  const runner = new Runner({
    dir: join(dir, "acme-run", "agents"), adapters: { acme: adapter }, pollAgy: true,
    agyUsage: async ({ usageProvider }) => {
      assert.equal(usageProvider.cli, "acme");
      return "Acme Models\tFive Hour Limit Remaining\t40%\t";
    },
  });
  t.after(() => runner.shutdown());
  const id = runner.create({ provider: "acme", cwd: dir });
  emit("turn_done", {});
  await new Promise((resolve) => setImmediate(resolve));
  const reading = JSON.parse(readFileSync(join(dir, "acme-run", "limits.jsonl"), "utf8"));
  assert.equal(reading.agentId, id);
  assert.equal(reading.provider, "acme");
  assert.equal(reading.usedPct, 60);
});

test("disabling each runner excludes it and its hosted pools even from all-capped walks", () => {
  for (const id of PROVIDER_IDS) {
    const path = join(dir, id + ".json");
    writeFileSync(path, JSON.stringify({ providers: { disabled: [id] } }));
    for (const role of Object.keys(ROLE_TABLE)) {
      for (const stakes of ["normal", "mechanical", "tierA-invariant", "tierA-security"]) {
        for (const caps of [[], pools]) {
          const hit = roleSpawnProfile(role, { profilesPath: path, ladder, prefer: id, stakes, caps });
          if (!hit?.route) continue;
          if (hit.refusal) assert.equal(hit.profile, null);
          else assert.notEqual(hit.profile.provider, id);
          assert.ok(hit.route.walk.every(p => runnerProviderOf(p) !== id), JSON.stringify(hit.route));
          if (id === "claude") assert.ok(!hit.route.walk.includes("agy-claude"));
        }
      }
    }
    for (const name of Object.keys(LEGACY_ROUTES)) {
      const { route } = legacyRouteMeta(name, { profilesPath: path, stakesLadder: {} });
      assert.ok(route.walk.every(p => runnerProviderOf(p) !== id), name);
    }
    const fallback = roleSpawnConfig("implement", { profilesPath: path, prefer: id });
    assert.ok(fallback);
    assert.notEqual(fallback.spawnCfg.provider, id);
  }
});

test("an entirely disabled independent chain still allows an eligible Tier A cross-line review", () => {
  const path = join(dir, "cross.json");
  writeFileSync(path, JSON.stringify({ providers: { disabled: PROVIDER_IDS.filter(p => p !== "claude") } }));
  const options = { profilesPath: path, ladder, writerFamilies: ["claude"], stakes: "tierA-invariant" };
  const wait = roleSpawnProfile("review", options);
  assert.equal(wait.reviewWaits.kind, "disabled");
  assert.equal(wait.profile, null);
  const cross = roleSpawnProfile("review", {
    ...options, crossLines: { claude: { models: ["sonnet"], modelsKnown: true, records: [["sonnet"]] } },
  });
  assert.equal(cross.route.crossLine.reviewer, "opus");
  assert.equal(cross.route.crossLine.mode, "cross");
});

test("model-only GPT override is explicit and keeps the review pin when capped", () => {
  assert.equal(routeProviderFamily("claude-sonnet-5-5-low"), "agy-claude");
  const override = { model: "gpt-6.2-sol" };
  const active = roleSpawnProfile("review", { profilesPath, ladder, override });
  assert.equal(active.route.provider, "codex");
  assert.equal(active.route.reason, "explicit");
  const hit = roleSpawnProfile("review", { profilesPath, ladder, override, caps: ["codex"] });
  assert.equal(hit.route.provider, "codex");
  assert.equal(hit.route.model, override.model);
  assert.equal(hit.override.refused, true);
});

function disabledOptions(name, disabled, provider = "codex") {
  const path = join(dir, name + ".json");
  writeFileSync(path, JSON.stringify({ providers: { disabled } }));
  return { profilesPath: path, override: { provider } };
}

for (const provider of ["codex", "acme"]) {
  test(`disabled ${provider} hops even when every enabled pool is capped`, () => {
    const opts = disabledOptions(provider + "-all-capped", [provider], provider);
    const hit = roleSpawnProfile("implement", { ...opts, caps: pools });
    assert.equal(hit.override.hopped, true);
    assert.equal(hit.explicitCapped, false);
    assert.equal(hit.route.capped, true);
    const walk = roleSpawnProfile("implement", { profilesPath: opts.profilesPath, caps: pools });
    assert.equal(hit.route.provider, walk.route.provider);
    assert.equal(hit.profile, null);
    assert.equal(hit.refusal.code, "NO_ELIGIBLE_POOL");
  });

  test(`disabled ${provider} refuses when all runners are disabled`, () => {
    const opts = disabledOptions(provider + "-none", PROVIDER_IDS, provider);
    for (const role of ["implement", "review"]) {
      const hit = roleSpawnProfile(role, opts);
      assert.equal(hit.override.refused, true);
      assert.equal(hit.route.reason, "provider-disabled");
      assert.equal(hit.route.provider, undefined);
      assert.equal(hit.route.capped, false);
      assert.equal(hit.profile, null);
      assert.equal(roleSpawnConfig(role, opts), null);
    }
  });

  test(`disabled ${provider} review pin hops before building spawnCfg`, () => {
    const opts = disabledOptions(provider + "-review", [provider], provider);
    const config = roleSpawnConfig("review", opts);
    assert.notEqual(config.spawnCfg.provider, provider);
    assert.equal(config.spawnCfg.provider, runnerProviderOf(config.route.provider));
    assert.equal(roleSpawnProfile("review", opts).override.hopped, true);
  });

  test(`quota-only ${provider} retains the all-capped override and refuses pinned reviews`, () => {
    const opts = { profilesPath, override: { provider }, caps: pools };
    const hit = roleSpawnProfile("implement", opts);
    assert.equal(hit.route.provider, provider);
    assert.equal(hit.override.hopped, false);
    const review = roleSpawnProfile("review", opts);
    assert.equal(review.route.reason, "explicit-capped");
    assert.equal(review.override.refused, true);
  });
}

test("runner disables also exclude explicit hosted pools and model-only pins", () => {
  const opts = disabledOptions("hosted", ["antigravity-cli", "codex"]);
  for (const override of [{ provider: "agy-claude" }, { model: "gpt-6.2-sol" }]) {
    const hit = roleSpawnProfile("implement", { ...opts, override, caps: pools });
    assert.equal(hit.override.hopped, true);
    assert.ok(!["antigravity-cli", "codex"].includes(runnerProviderOf(hit.route.provider)));
    assert.equal(hit.profile, null);
  }
});

test("disabling just a hosted pool drops the matching runner and model pin", () => {
  const opts = disabledOptions("pool", ["agy-claude"]);
  const override = { provider: "antigravity-cli", model: "claude-sonnet-5-5-low" };
  const hit = roleSpawnProfile("implement", { ...opts, override, caps: pools });
  assert.equal(hit.override.hopped, true);
  assert.notEqual(hit.route.provider, "agy-claude");
  assert.equal(hit.profile, null);
  assert.equal(hit.refusal.code, "NO_ELIGIBLE_POOL");
});

test("registry line policy governs review stakes even for prefixed ids", async () => {
  const { reviewModelRequiresTierA } = await import("../server/stakes-ladder.mjs");
  for (const model of ["forge-two", "host/forge-two", "opus", "host/claude-fable-5-2"]) {
    assert.equal(reviewModelRequiresTierA(model, "normal"), true, model);
    assert.equal(reviewModelRequiresTierA(model, "tierA-invariant"), false, model);
  }
  assert.equal(reviewModelRequiresTierA("sonnet", "normal"), false);
});

// Audit production ids only. The fixture family "forge" also names an unrelated git workflow.
const production = await import("../server/provider-registry.mjs?production");
const names = ["agy", "antigravity", ...production.PROVIDER_IDS, ...production.REVIEW_FAMILY_IDS];
const exactProviderIds = new Set([
  ...names,
  ...Object.entries(production.ROUTE_POOLS).flatMap(([id, pool]) => [id, ...pool.keys]),
  "agy-gpt", // Historical spelling for the shared AGY pool.
  ...Object.entries(production.MODEL_FAMILIES).flatMap(([id, family]) =>
    [id, family.workflow?.usageFamily ?? id].map(name => `${name}-review`)),
]);
const legacyProfileRoles = "Lead|Brainstorm|Implement|Review|Pre-check|Check|Mechanical|Plan|Art Director|Art Painter"
  + "|Spec|Planner|Senior Reasoning|Work Order|Audit|Scout|UX Reviewer";
const legacyProfileSuffixes = "Claude|Gemini|Sonnet|Opus|Haiku|Flash|DSP|DSF|Codex|GPT|Qwen|Llama|Cursor|Copilot";
const legacyProfileLabel = new RegExp(`\\b(?:${legacyProfileRoles}) - (?:${legacyProfileSuffixes})\\b`, "gi");
const providerName = new RegExp("\\b(?:" + names.join("|") + ")\\b", "i");

function stringLiterals(code, file) {
  const { program, errors } = parseSync(file, code);
  assert.deepEqual(errors, [], file);
  const hits = [];
  function visit(node) {
    if (!node || typeof node !== "object") return;
    const value = node.type === "Literal" ? node.value
      : node.type === "TemplateElement" ? node.value.cooked
      : node.type === "Property" && !node.computed ? node.key.name : null;
    if (typeof value === "string") hits.push(value);
    for (const child of Object.values(node)) visit(child);
  }
  visit(program);
  return hits;
}

function providerLiterals(code, file = "router.mjs") {
  return stringLiterals(code, file).filter(value => providerName.test(value));
}

test("provider gate catches arguments, cases, keys, comparisons and default strings", () => {
  const code = 'pick("claude"); switch (p) { case "codex": break } const map = { gemini: 1 }; p === "agy"; p ?? `(opencode default)`;';
  assert.deepEqual(providerLiterals(code), ["claude", "codex", "gemini", "agy", "(opencode default)"]);
});

test("P2 routing code uses registry provider names", () => {
  // Only the exact legacy profile identifiers may name a provider.
  const allowed = {
    // idea-3109: the Lead legacy walk names the Opus and Sol Lead profiles (Opus -> Sol -> Neon).
    "server/role-route": ["Lead - Codex", "Lead - Claude", "Implement - Gemini", "Implement - Gemini (trial)"],
  };
  for (const file of ["server/role-route", "server/spawn-route", "server/stakes-ladder", "server/route-override",
    "server/spawn-reason", "server/limits-read", "server/council-ask", "runner/measure", "runner/runner"]) {
    let code = readFileSync(new URL("../" + file + ".mjs", import.meta.url), "utf8");
    if (file === "runner/runner") {
      // P2 covers queue defaults and family accounting. Adapter setup and usage polling are separate.
      code = code.match(/const turnProviders =[^]*?function turnCapsFromEnv[^]*?\n}/)[0] +
        "\n" + code.match(/function providerFamily[^]*?\n}/)[0];
    }
    assert.deepEqual(providerLiterals(code), allowed[file] ?? [], file);
  }
});

test("P3 recognizes pool keys, review buckets and legacy profile labels", () => {
  const ids = [
    "agy-claude", "agy-gpt", "antigravity-cli/claude-gpt", "opencode-go", "opencode-qwen", "opencode-llama",
    "gemini-review", "claude-review", "dsp-review", "codex-review",
  ];
  const labels = [
    "Spec - Opus", "Planner - Sonnet", "Senior Reasoning - DSP", "Work Order - DSP",
    "Audit - DSF", "Scout - Flash", "UX Reviewer - Opus",
    "Lead - Codex", "Brainstorm - GPT", "Implement - Qwen", "Review - Llama", "Plan - Cursor", "Check - Copilot",
  ];
  const code = `const labels = ${JSON.stringify(labels)}; const pools = { ${ids.map(id => `"${id}": true`).join(", ")} }; const profile = \`Implement - Gemini (trial)\`;`;
  const strings = stringLiterals(code, "router.mjs");
  assert.deepEqual(strings.filter(value => exactProviderIds.has(value)), ids);
  assert.deepEqual(strings.flatMap(value => [...value.matchAll(legacyProfileLabel)].map(([label]) => label)), [...labels, "Implement - Gemini"]);
});

test("workflow and spawn consumers use the shared registry lookups", async () => {
  const failover = await import("../server/provider-failover.mjs");
  const registry = await import("../server/provider-registry.mjs");
  assert.equal(failover.normalizeProviderFamily, registry.normalizeProviderFamily);
  const consumers = [
    ["server/wf-label.mjs", /\bnormalizeProviderFamily\(key\)/, /\b(?:familyOf|providerOfRouteName|poolOfKey)\b/],
    ["server/providers-catalog.mjs", /\busageWorkflowFamily\(reviewer.provider, reviewer.model\)/, /\bfunction providerFamily\b|\busageProviderAlias\b/],
    ["src/roleSpawn.ts", /\bof HOSTED_POOLS\b/, /\bAGY_CLAUDE_(?:FAMILY|EXCLUDED_ROLES)\b|\bObject.entries[^\n]*\(ROUTE_POOLS\)/],
  ];
  for (const [file, sharedLookup, duplicate] of consumers) {
    const code = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    assert.match(code, sharedLookup, file);
    assert.doesNotMatch(code, duplicate, file);
  }
});

// Keep separate counts for each spelling so another literal cannot use an unrelated allowance.
function routingLiteralCounts() {
  const providerIds = {};
  const profileLabels = {};
  const root = new URL("../", import.meta.url);
  for (const dir of ["cli", "runner", "scripts", "server", "src"]) {
    for (const entry of readdirSync(new URL(dir, root), { recursive: true })) {
      const file = dir + "/" + entry.replaceAll("\\", "/");
      if (!/\.[cm]?[jt]sx?$/.test(file) || file.includes("/node_modules/") || file.includes(".test.")) continue;
      if (file === "server/provider-registry.mjs" || file.startsWith("runner/adapters/")) continue;
      const code = readFileSync(new URL(file, root), "utf8");
      for (const value of stringLiterals(code, file)) {
        const id = value.trim().toLowerCase();
        if (exactProviderIds.has(id)) {
          const row = providerIds[file] ??= {};
          row[id] = (row[id] ?? 0) + 1;
        }
        for (const [label] of value.matchAll(legacyProfileLabel)) {
          const row = profileLabels[file] ??= {};
          row[label] = (row[label] ?? 0) + 1;
        }
      }
    }
  }
  return { providerIds, profileLabels };
}

test("routing literals outside the registry and adapters stay within the P3 allowlists", () => {
  const allowed = JSON.parse(readFileSync(new URL("./fixtures/provider-literals.json", import.meta.url), "utf8"));
  assert.deepEqual(allowed, {});
  const { providerIds, profileLabels } = routingLiteralCounts();
  const allowedProfiles = JSON.parse(readFileSync(new URL("./fixtures/legacy-profile-labels.json", import.meta.url), "utf8"));
  assert.deepEqual(providerIds, allowed);
  assert.deepEqual(profileLabels, Object.fromEntries(
    Object.entries(allowedProfiles).map(([file, { counts }]) => [file, counts]),
  ));
});

test("replacement targets must exist, be usable, and belong to an enabled provider", () => {
  const row = modelRows().find(({ id }) => id === "gpt-6-luna");
  const target = modelRows().find(({ id }) => id === "claude-fable-5-2");
  const options = { priceFor: () => true, ladder: {}, chains: {}, tiers: {}, modelIdsSource: "" };
  const validate = (replacedBy, replacement, disabledProviders) => validateModelRegistry({
    ...options, rows: [{ ...row, replacedBy }, replacement], disabledProviders,
  });
  assert.equal(row.status, "off");
  assert.equal(row.replacedBy, undefined);
  assert.deepEqual(validate(target.id, target, []), []);
  assert.deepEqual(validate(target.id, { ...target, status: "active" }, []), []);
  assert.match(validate("missing", target, []).join(), /target missing does not exist/);
  for (const status of ["off", "watch"]) {
    assert.match(validate(target.id, { ...target, status }, []).join(), /must be active or trial/);
  }
  assert.match(validate(target.id, target, ["claude"]).join(), /belongs to disabled provider claude/);
  assert.deepEqual(validateModelRegistry({ priceFor: () => true, disabledProviders: ["claude"] }), []);
});

test("replacement validation reads the configured disabled providers by default", (t) => {
  const path = join(dir, "disabled-providers.json");
  writeFileSync(path, JSON.stringify({ providers: { disabled: ["claude"] } }));
  const previous = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_PROFILES_PATH = path;
  t.after(() => {
    if (previous === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
    else process.env.VIBESQUAD_PROFILES_PATH = previous;
  });
  const rows = modelRows().map((row) => row.id === "gpt-6-luna"
    ? { ...row, replacedBy: "claude-fable-5-2" }
    : row);
  assert.match(validateModelRegistry({ priceFor: () => true, rows }).join(), /belongs to disabled provider claude/);
  assert.deepEqual(validateModelRegistry({ priceFor: () => true, rows, disabledProviders: [] }), []);
});
