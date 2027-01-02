import "./setup/hermetic.mjs";
import { GEMINI_CHEAP_MODEL } from "../server/model-ids.mjs";
import { COORDINATOR_PROFILES, COORDINATOR_PROVIDERS } from "../server/coordinator-profiles.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COUNTERPART_PROFILES,
  QUOTA_FAILOVER_THRESHOLD,
  ROLE_FAILOVER_CHAINS,
  activeCoordinatorProviderIds,
  coordinatorProfileForProvider,
  counterpartProfileName,
  isProviderOverQuota,
  pickRoleProfile,
  poolQuota,
  readCappedProviders,
  resolveCappedProvidersPath,
  resolveProfileWithFailover,
  setProviderCapped,
} from "../server/provider-failover.mjs";
import {
  DEFAULT_PACK_PROFILES,
  LEGACY_PROFILE_ALIASES,
  findProfile,
  toPaseoSpawnConfig,
} from "../server/profiles.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { spawnEnvFor } from "../src/spawn-env.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("1. QUOTA_FAILOVER_THRESHOLD and COUNTERPART_PROFILES mappings", () => {
  assert.equal(QUOTA_FAILOVER_THRESHOLD, 95);
  assert.equal(counterpartProfileName("Lead - Claude"), "Lead - Gemini");
  assert.equal(counterpartProfileName("Lead - Gemini"), "Lead - Claude");
  assert.equal(counterpartProfileName("Brainstorm - Claude"), "Brainstorm - Gemini");
  assert.equal(counterpartProfileName("Brainstorm - Gemini"), "Brainstorm - Claude");
  assert.equal(counterpartProfileName("Review - Sonnet"), "Review - Gemini");
  assert.equal(counterpartProfileName("Review - Gemini"), "Review - Sonnet");
  assert.equal(counterpartProfileName("Check - Haiku"), "Pre-check - Flash");
  assert.equal(counterpartProfileName("Pre-check - Flash"), "Check - Haiku");
  assert.equal(counterpartProfileName("Art Painter - Opus"), "Art Director - Gemini");
  assert.equal(counterpartProfileName("Art Director - Gemini"), "Art Painter - Opus");
  assert.equal(counterpartProfileName("Implement - Sonnet"), "Implement - Gemini");
  assert.equal(counterpartProfileName("Implement - Opus"), "Implement - Gemini");
  assert.equal(counterpartProfileName("Planner - Sonnet"), "Implement - Gemini");
  assert.equal(counterpartProfileName("Spec - Opus"), "Implement - Gemini");

  // Generic suffix replacement
  assert.equal(counterpartProfileName("Custom - Claude"), "Custom - Gemini");
  assert.equal(counterpartProfileName("Custom - Gemini"), "Custom - Claude");
  assert.equal(counterpartProfileName("Custom-Claude"), "Custom-Gemini");
  assert.equal(counterpartProfileName("Custom-Gemini"), "Custom-Claude");
  assert.ok(COUNTERPART_PROFILES["Lead - Claude"]);
});

test("2. isProviderOverQuota at 94%, 95%, 99% (remainingPct: 1), and status: unavailable", () => {
  // 94% -> not over quota
  const at94 = isProviderOverQuota("claude", [{ id: "claude", status: "ok", usedPct: 94, remainingPct: 6 }]);
  assert.equal(at94.overQuota, false);
  assert.equal(at94.reason, null);
  assert.equal(at94.usedPct, 94);

  // 95% -> over quota
  const at95 = isProviderOverQuota("claude", [{ id: "claude", status: "ok", usedPct: 95, remainingPct: 5 }]);
  assert.equal(at95.overQuota, true);
  assert.equal(at95.usedPct, 95);
  assert.match(at95.reason, /95%/);

  // 99% via remainingPct: 1 -> over quota
  const at99 = isProviderOverQuota("claude/claude-opus-5-5", [{ id: "claude", status: "ok", remainingPct: 1 }]);
  assert.equal(at99.overQuota, true);
  assert.equal(at99.usedPct, 99);

  // UsageReportLike window shape at 96% -> over quota
  const win96 = isProviderOverQuota("antigravity-cli", [
    { id: "gemini", report: { status: "ok", windows: [{ usedPct: 96, remainingPct: 4 }] } },
  ]);
  assert.equal(win96.overQuota, true);
  assert.equal(win96.usedPct, 96);

  // status: "unavailable" -> over quota even when usedPct is null/low
  const unavail = isProviderOverQuota("claude", [{ id: "claude", status: "unavailable", usedPct: null }]);
  assert.equal(unavail.overQuota, true);
  assert.match(unavail.reason, /unavailable/);
});

test("3. resolveProfileWithFailover auto-switches Claude <-> Gemini when usage >= 95%", () => {
  const claudeOver = [
    { id: "claude", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 },
  ];

  const leadRes = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, claudeOver);
  assert.equal(leadRes.failedOver, true);
  assert.equal(leadRes.fromProfile, "Lead - Claude");
  assert.equal(leadRes.toProfile, "Lead - Codex");
  assert.equal(leadRes.profile.name, "Lead - Codex");
  assert.equal(leadRes.profile.provider, "codex");
  assert.equal(leadRes.profile.model, "gpt-6.2-sol");

  const bsRes = resolveProfileWithFailover("Brainstorm - Claude", DEFAULT_PACK_PROFILES, claudeOver);
  assert.equal(bsRes.failedOver, true);
  assert.equal(bsRes.fromProfile, "Brainstorm - Claude");
  assert.equal(bsRes.toProfile, "Brainstorm - Gemini");
  assert.equal(bsRes.profile.name, "Brainstorm - Gemini");

  const revRes = resolveProfileWithFailover("Review - Sonnet", DEFAULT_PACK_PROFILES, claudeOver);
  assert.equal(revRes.failedOver, true);
  assert.equal(revRes.fromProfile, "Review - Sonnet");
  assert.equal(revRes.toProfile, "Review - Gemini");
  assert.equal(revRes.profile.name, "Review - Gemini");

  const impRes = resolveProfileWithFailover("Implement - Sonnet", DEFAULT_PACK_PROFILES, claudeOver);
  assert.equal(impRes.failedOver, true);
  assert.equal(impRes.fromProfile, "Implement - Sonnet");
  assert.equal(impRes.toProfile, "Implement - Gemini");
  assert.equal(impRes.profile.name, "Implement - Gemini");
  assert.equal(impRes.profile.role, "worker");

  // Vice-versa when Gemini is >= 95% and Claude has headroom
  const geminiOver = [
    { id: "claude", status: "ok", usedPct: 30, remainingPct: 70 },
    { id: "gemini", status: "ok", usedPct: 96, remainingPct: 4 },
  ];

  const leadRev = resolveProfileWithFailover("Lead - Gemini", DEFAULT_PACK_PROFILES, geminiOver);
  assert.equal(leadRev.failedOver, true);
  assert.equal(leadRev.fromProfile, "Lead - Gemini");
  assert.equal(leadRev.toProfile, "Lead - Claude");
  assert.equal(leadRev.profile.name, "Lead - Claude");
  assert.equal(leadRev.profile.provider, "claude");

  const bsRev = resolveProfileWithFailover("Brainstorm - Gemini", DEFAULT_PACK_PROFILES, geminiOver);
  assert.equal(bsRev.failedOver, true);
  assert.equal(bsRev.toProfile, "Brainstorm - Claude");

  const revRev = resolveProfileWithFailover("Review - Gemini", DEFAULT_PACK_PROFILES, geminiOver);
  assert.equal(revRev.failedOver, true);
  assert.equal(revRev.toProfile, "Review - Sonnet");

});

test("named Lead and Buddy profiles fall back to Codex when Gemini and Claude are capped or disabled", () => {
  const blocked = ["claude", "antigravity-cli"];
  const capped = blocked.map(id => ({ id, status: "ok", usedPct: 99 }));
  for (const role of ["lead", "brainstorm"]) {
    const forRole = provider => COORDINATOR_PROFILES.find(p => p.role === role && p.provider === provider);
    const codex = forRole("codex");
    const manual = forRole("opencode");
    assert.equal(pickRoleProfile([manual], role), null);
    assert.equal(pickRoleProfile([manual], role, manual.provider), manual);
    assert.equal(pickRoleProfile([manual, codex], role), codex);
    for (const [usage, opts] of [[capped, {}], [[], { disabledProviders: blocked }]]) {
      const result = resolveProfileWithFailover(forRole("claude").name, COORDINATOR_PROFILES, usage, {
        ...opts, ignoreDiskCaps: true, advertisedModels: {},
      });
      assert.equal(result.failedOver, true);
      const { provider, model, thinkingOptionId } = result.profile;
      assert.deepEqual([provider, model, thinkingOptionId], ["codex", role === "lead" ? "gpt-6.2-sol" : "gpt-6.3-astra", "medium"]);
    }
  }
});

test("4. toPaseoSpawnConfig with usageProviders fails over automatically and preserves default profiles + aliases", () => {
  assert.equal(DEFAULT_PACK_PROFILES.length, 16 + COORDINATOR_PROFILES.length);
  assert.equal(LEGACY_PROFILE_ALIASES["Builder - Gemini"], "Lead - Gemini");
  assert.equal(LEGACY_PROFILE_ALIASES["Reviewer - Gemini"], "Review - Gemini");
  assert.equal(findProfile("Builder - Gemini", DEFAULT_PACK_PROFILES)?.name, "Lead - Gemini");
  assert.equal(findProfile("Reviewer - Gemini", DEFAULT_PACK_PROFILES)?.name, "Review - Gemini");

  const usageProviders = [
    { id: "claude", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "antigravity-cli", status: "ok", usedPct: 15, remainingPct: 85 },
  ];
  const cfg = toPaseoSpawnConfig("Lead - Claude", { usageProviders }, DEFAULT_PACK_PROFILES);
  assert.equal(cfg.provider, "codex");
  assert.equal(cfg.model, "gpt-6.2-sol");
  assert.equal(cfg.modeId, "default");
  assert.deepEqual(cfg.failover, {
    failedOver: true,
    fromProfile: "Lead - Claude",
    toProfile: "Lead - Codex",
    reason: "claude usage 99% >= 95%",
  });

  // When under quota, no failover metadata is attached
  const okUsage = [{ id: "claude", status: "ok", usedPct: 50, remainingPct: 50 }];
  const normalCfg = toPaseoSpawnConfig("Lead - Claude", { usageProviders: okUsage }, DEFAULT_PACK_PROFILES);
  assert.equal(normalCfg.provider, "claude");
  assert.equal(normalCfg.model, "claude-opus-5-5");
  assert.equal(normalCfg.failover, undefined);
});

test("5. spawnEnvFor injects CLAUDE_CODE_ENTRYPOINT=Paseo for Claude provider while keeping label-only behavior intact", () => {
  assert.deepEqual(
    spawnEnvFor({ role: "brainstorm", lane: "x", profile: "Brainstorm - Claude" }),
    { VS_ROLE: "brainstorm", VS_PROFILE: "Brainstorm - Claude" },
  );
  assert.deepEqual(
    spawnEnvFor({ role: "lead", profile: "Lead - Claude" }, "claude/claude-opus-5-5"),
    { VS_ROLE: "lead", VS_PROFILE: "Lead - Claude", CLAUDE_CODE_ENTRYPOINT: "Paseo" },
  );
  assert.deepEqual(
    spawnEnvFor({ role: "worker", provider: "claude" }),
    { VS_ROLE: "worker", CLAUDE_CODE_ENTRYPOINT: "Paseo" },
  );
  assert.deepEqual(
    spawnEnvFor({ role: "lead", profile: "Lead - Gemini" }, "antigravity-cli/gemini-4-neon"),
    { VS_ROLE: "lead", VS_PROFILE: "Lead - Gemini" },
  );
  assert.deepEqual(spawnEnvFor({ role: "worker" }, "acme/acme-chat"), { VS_ROLE: "worker" });
});

test("6. drawer switches and Lead handoffs use the active provider choices", async () => {
  const drawerSrc = readFileSync(resolve(ROOT, "src", "useAgentConfig.tsx"), "utf8");
  const handoffSrc = readFileSync(resolve(ROOT, "src", "HandoffModal.tsx"), "utf8");
  const appSrc = readFileSync(resolve(ROOT, "src", "App.tsx"), "utf8");
  assert.match(drawerSrc, /data-testid="drawer-switch-provider-btn"/);
  assert.match(drawerSrc, /nextProviderSwitchTarget\(providerOptions, agent\.provider\)/);
  assert.match(drawerSrc, /onSuccessor\(nextProfile\)/);
  assert.match(appSrc, /initialProfileName=\{successor\?\.profileName\}/);
  assert.match(handoffSrc, /data-testid="handoff-switch-provider-btn"/);
  // idea-3109 r17 H3: the modal takes its choices from the shared successor pick, which is built on the active provider
  // choices (coordinatorSwitchChoices for role lead); prove both links and the behavior (a disabled provider never appears).
  assert.match(handoffSrc, /const \{ choices, picked: chainPick \} = successorCoordinatorChoice\(profilesState, laneId, preferred\)/);
  assert.doesNotMatch(handoffSrc, /choices = [^;]*\[\]/, "choices are never replaced by a static list");
  const choicesSrc = readFileSync(resolve(ROOT, "src", "coordinatorChoices.ts"), "utf8");
  assert.match(choicesSrc, /export function successorCoordinatorChoice[\s\S]*?coordinatorSwitchChoices\(state, "lead", lane, preferred \?\? ""\)/);
  const { successorCoordinatorChoice } = await import("../src/coordinatorChoices.ts");
  const providers = COORDINATOR_PROVIDERS.map((p) => ({ ...p, status: "active", disabled: p.id === "codex" }));
  const { choices } = successorCoordinatorChoice({ profiles: COORDINATOR_PROFILES, providers }, "vibesquad", "Lead - Codex");
  assert.ok(choices.length > 0);
  assert.ok(choices.every((c) => c.profile.provider !== "codex"), "a disabled provider is not a handoff choice");
  assert.match(handoffSrc, /setPreferred\(nextChoice\.name\)/);
});

test("7. canonical role/tier names resolve to their primary profiles", () => {
  assert.equal(resolveProfileWithFailover("Lead", DEFAULT_PACK_PROFILES, []).profile.name, "Lead - Claude");
  assert.equal(resolveProfileWithFailover("Brainstorm", DEFAULT_PACK_PROFILES, []).profile.name, "Brainstorm - Gemini");
  assert.equal(resolveProfileWithFailover("Worker", DEFAULT_PACK_PROFILES, []).profile.name, "Implement - Sonnet");
  assert.equal(resolveProfileWithFailover("Buddy", DEFAULT_PACK_PROFILES, []).profile.name, "Brainstorm - Gemini");
  assert.equal(resolveProfileWithFailover("RiffBot", DEFAULT_PACK_PROFILES, []).profile.name, "Brainstorm - Claude");
  assert.equal(resolveProfileWithFailover("Reviewer", DEFAULT_PACK_PROFILES, []).profile.name, "Review - Gemini");
  assert.equal(resolveProfileWithFailover("Fast", DEFAULT_PACK_PROFILES, []).profile.name, "Pre-check - Flash");
  assert.equal(resolveProfileWithFailover("Coder", DEFAULT_PACK_PROFILES, []).profile.name, "Implement - Sonnet");

  // Also via findProfile in server/profiles.mjs and when stored profiles list is trimmed
  assert.equal(findProfile("Lead", DEFAULT_PACK_PROFILES)?.name, "Lead - Claude");
  assert.equal(findProfile("Worker", DEFAULT_PACK_PROFILES)?.name, "Implement - Sonnet");
  assert.equal(findProfile("Reviewer", DEFAULT_PACK_PROFILES)?.name, "Review - Gemini");
  const trimmedList = DEFAULT_PACK_PROFILES.filter((p) => p.name === "Lead - Claude");
  const failoverFromTrimmed = resolveProfileWithFailover("Lead - Claude", trimmedList, [
    { id: "claude", status: "ok", usedPct: 99 },
    { id: "antigravity-cli", status: "ok", usedPct: 10 },
  ]);
  assert.equal(failoverFromTrimmed.failedOver, true);
  assert.equal(failoverFromTrimmed.toProfile, "Lead - Codex");
});

test("8. no automatic direct DeepSeek hop when both claude and gemini are over quota", () => {
  const bothCapped = [
    { id: "claude", status: "ok", usedPct: 99 },
    { id: "antigravity-cli", status: "ok", usedPct: 98 },
  ];

  const imp = resolveProfileWithFailover("Implement - Sonnet", DEFAULT_PACK_PROFILES, bothCapped);
  assert.equal(imp.failedOver, false);
  assert.equal(imp.profile.name, "Implement - Sonnet");
});

test("9. setProviderCapped / readCappedProviders mark claude capped and fail over to Gemini", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-caps-"));
  const cappedProvidersPath = join(dir, "capped-providers.json");

  const updated = setProviderCapped("claude", true, { reason: "test cap", cappedProvidersPath });
  assert.ok(updated.claude, "claude should be in the returned cap map");
  assert.equal(updated.claude.reason, "test cap");

  const read = readCappedProviders({ cappedProvidersPath, useDiskCaps: true });
  assert.ok(read.claude, "claude should be read back from disk");
  assert.equal(read.claude.reason, "test cap");

  // claude is capped on disk; Brainstorm - Claude should fail over to Brainstorm - Gemini
  const res = resolveProfileWithFailover("Brainstorm - Claude", DEFAULT_PACK_PROFILES, [], {
    cappedProvidersPath,
    useDiskCaps: true,
  });
  assert.equal(res.failedOver, true);
  assert.equal(res.fromProfile, "Brainstorm - Claude");
  assert.equal(res.toProfile, "Brainstorm - Gemini");
  assert.equal(res.profile.provider, "antigravity-cli");

  // Uncap claude and confirm the failover no longer happens
  setProviderCapped("claude", false, { cappedProvidersPath });
  const res2 = resolveProfileWithFailover("Brainstorm - Claude", DEFAULT_PACK_PROFILES, [], {
    cappedProvidersPath,
    useDiskCaps: true,
  });
  assert.equal(res2.failedOver, false);
  assert.equal(res2.profile.name, "Brainstorm - Claude");

  rmSync(dir, { recursive: true, force: true });
});

test("10. setProviderCapped throws on corrupt capped-providers.json without overwriting", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vs-caps-corrupt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cappedProvidersPath = join(dir, "capped-providers.json");

  writeFileSync(cappedProvidersPath, "{corrupt json", "utf8");
  assert.throws(() => setProviderCapped("claude", true, { cappedProvidersPath }), SyntaxError);
  assert.equal(readFileSync(cappedProvidersPath, "utf8"), "{corrupt json");
  assert.equal(existsSync(`${cappedProvidersPath}.lock`), false);
});

test("11. multi-process race: concurrent server setProviderCapped and vs cap CLI preserve all caps", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vs-caps-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  const cappedProvidersPath = join(vsHome, "capped-providers.json");

  const modUrl = pathToFileURL(fileURLToPath(new URL("../server/provider-failover.mjs", import.meta.url))).href;
  const vsCli = resolve(ROOT, "cli", "vs.mjs");
  const env = { ...process.env, VIBESQUAD_HOME: vsHome };
  delete env.VIBESQUAD_CAPPED_PROVIDERS_PATH;

  const providers = ["claude", "antigravity-cli", "opencode", "openai", "mistral", "cohere"];
  const runChild = (args) =>
    new Promise((resolveProc, rejectProc) => {
      const c = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      c.stderr.on("data", (d) => { stderr += d.toString(); });
      c.on("exit", (rc) => (rc === 0 ? resolveProc() : rejectProc(new Error(`child exit ${rc}: ${stderr.trim()}`))));
      c.on("error", rejectProc);
    });

  await Promise.all(
    providers.map((prov, idx) => {
      if (idx % 2 === 0) {
        const code = `import(${JSON.stringify(modUrl)}).then(m=>{for(let i=0;i<15;i++){m.setProviderCapped(${JSON.stringify(prov)},false,{timeoutMs:20000});m.setProviderCapped(${JSON.stringify(prov)},true,{reason:"race-"+i,timeoutMs:20000});}})`;
        return runChild(["-e", code]);
      }
      return runChild([vsCli, "cap", "add", prov]);
    }),
  );

  const doc = JSON.parse(readFileSync(cappedProvidersPath, "utf8"));
  for (const prov of providers) {
    assert.ok(doc.capped[prov], `expected ${prov} cap to be present after concurrent writes`);
  }
  assert.equal(existsSync(`${cappedProvidersPath}.lock`), false);
});

test("idea-705: a deepseek-keyed cap stops provider opencode (and the reverse), in memory and on disk", async () => {
  const { isProviderOverQuota } = await import("../server/provider-failover.mjs");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  assert.equal(isProviderOverQuota("opencode", [], 90, { cappedProviders: ["deepseek"] }).overQuota, true);
  assert.equal(isProviderOverQuota("opencode/deepseek-v4-pro", [], 90, { cappedProviders: { deepseek: true } }).overQuota, true);
  assert.equal(isProviderOverQuota("deepseek", [], 90, { cappedProviders: ["opencode"] }).overQuota, true);
  assert.equal(isProviderOverQuota("claude", [], 90, { cappedProviders: ["deepseek"] }).overQuota, false);
  const dir = mkdtempSync(join(tmpdir(), "cap705-"));
  const path = join(dir, "capped-providers.json");
  writeFileSync(path, JSON.stringify({ capped: { deepseek: { reason: "Insufficient Balance", updatedAt: new Date().toISOString() } } }));
  assert.equal(isProviderOverQuota("opencode", [], 90, { useDiskCaps: true, cappedProvidersPath: path }).overQuota, true);
});

test("review Bug3 (idea-705): usageProviders entries keyed deepseek stop opencode (the agent-duties/spawn-route/brainstorm shape), and the reverse", async () => {
  const { isProviderOverQuota, normalizeProviderFamily } = await import("../server/provider-failover.mjs");
  const ex = (id) => [{ id, status: "exhausted", usedPct: 100 }];
  assert.equal(isProviderOverQuota("opencode", ex("deepseek")).overQuota, true);
  assert.equal(isProviderOverQuota("opencode/deepseek-v4-pro", ex("deepseek")).overQuota, true);
  assert.equal(isProviderOverQuota("deepseek", ex("opencode")).overQuota, true);
  assert.equal(isProviderOverQuota("claude", ex("deepseek")).overQuota, false);
  assert.equal(isProviderOverQuota("antigravity-cli", ex("deepseek")).overQuota, false);
  assert.equal(isProviderOverQuota("opencode", [{ id: "deepseek", status: "ok", usedPct: 10 }]).overQuota, false, "a healthy kin entry is not a cap");
  assert.equal(normalizeProviderFamily("deepseek"), "deepseek", "stored keys are not rewritten");
  assert.equal(isProviderOverQuota("constructor", []).overQuota, false, "prototype keys are not families");
  assert.equal(isProviderOverQuota("toString", [], 90, { cappedProviders: ["x"] }).overQuota, false);
});

test("active providers without coordinator profiles are unavailable for handoff", t => {
  const id = "worker-only";
  const size = COORDINATOR_PROVIDERS.length;
  COORDINATOR_PROVIDERS.push({ id, status: "active" });
  t.after(() => COORDINATOR_PROVIDERS.splice(size));
  assert.ok(!activeCoordinatorProviderIds().includes(id));
  for (const role of ["lead", "brainstorm"]) assert.equal(coordinatorProfileForProvider(role, id), null);
});

test("Sonnet coordinator profiles fail over in role chain order (Lead -> Codex, Brainstorm -> Gemini)", () => {
  for (const [role, expected] of [["Lead", "Lead - Codex"], ["Brainstorm", "Brainstorm - Gemini"]]) {
    const result = resolveProfileWithFailover(`${role} - Sonnet`, DEFAULT_PACK_PROFILES, [
      { id: "claude", status: "exhausted", usedPct: 100 },
    ], { ignoreDiskCaps: true });
    assert.equal(result.failedOver, true);
    assert.equal(result.profile.name, expected);
  }
});

test("idea-3109 H2: Lead - Claude failover with Claude exhausted and Codex/Gemini at 20% picks codex/gpt-6.2-sol before Neon", () => {
  const usage = [
    { id: "claude", status: "exhausted", usedPct: 100 },
    { id: "codex", status: "ok", usedPct: 20, remainingPct: 80 },
    { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 },
  ];
  const res = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, usage, { ignoreDiskCaps: true });
  assert.equal(res.failedOver, true);
  assert.equal(res.toProfile, "Lead - Codex");
  assert.equal(res.profile.provider, "codex");
  assert.equal(res.profile.model, "gpt-6.2-sol");
});

test("idea-3109 r2 H2: Lead - Claude failover with Claude exhausted, Gemini at 20% (known), and Codex with no quota sample picks codex/gpt-6.2-sol", () => {
  const usage = [
    { id: "claude", status: "exhausted", usedPct: 100 },
    { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 },
  ];
  const res = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, usage, { ignoreDiskCaps: true });
  assert.equal(res.failedOver, true);
  assert.equal(res.toProfile, "Lead - Codex");
  assert.equal(res.profile.provider, "codex");
  assert.equal(res.profile.model, "gpt-6.2-sol");
});

test("region-blocked primary fails over to a healthy model on the same runner", () => {
  const primary = { name: "Region primary", role: "implement", provider: "opencode", model: "opencode-go/deepseek-v4-pro" };
  const blocked = { ...primary, name: "Region candidate" };
  const healthy = { ...primary, name: "Go Flash candidate", model: "opencode-go/deepseek-v4.1-flash" };
  const opts = { ignoreDiskCaps: true };
  const result = resolveProfileWithFailover(primary.name, [primary, blocked, healthy], [], opts);
  assert.equal(result.profile, healthy);
  assert.equal(result.failedOver, true);
  assert.match(result.reason, /region-blocked/);
  assert.equal(result.spill.exclusions[blocked.name], "region-blocked");
  assert.equal(result.spill.exclusions[primary.name], "region-blocked");
  assert.equal(result.spill.exclusions["opencode-go"], undefined);

  const refused = resolveProfileWithFailover(primary, [blocked], [], opts);
  assert.equal(refused.profile, null);
  assert.equal(refused.refusal.reason, "region-blocked");
  assert.match(refused.refusal.message, /region-blocked/);
});

test("legacy spawn migrates retired models and skips models absent from a known advertisement", () => {
  const retired = { name: "Lead - Gemini", role: "lead", provider: "antigravity-cli", model: "gemini-3.8-flash-medium" };
  const alternate = DEFAULT_PACK_PROFILES.find(p => p.name === "Lead - Claude");
  const profiles = [retired, alternate];
  const route = models => resolveProfileWithFailover(retired, profiles, [], {
    advertisedModels: models === undefined ? {} : { "antigravity-cli": { models } },
  });
  for (const models of [undefined, [], [{ id: GEMINI_CHEAP_MODEL }]]) {
    assert.equal(route(models).profile?.model, GEMINI_CHEAP_MODEL);
    assert.equal(route(models).failedOver, false);
  }
  const missing = route([{ id: "gemini-unrelated" }]);
  assert.equal(missing.profile?.provider, alternate.provider);
  assert.equal(missing.failedOver, true);
  assert.match(missing.reason, /model-unavailable/);
});

test("temporary hard lines apply only to Review profiles and expire per pool", () => {
  const resets = {
    claude: Date.parse("2026-12-17T07:00:00.000Z"),
    "antigravity-cli": Date.parse("2026-12-19T22:32:05.000Z"),
  };
  const usage = [{ id: "claude", usedPct: 96 }, { id: "antigravity-cli", usedPct: 97 }];
  for (const { id } of usage) {
    for (const role of ["review", "Review", "ux-review", "UX Review", "Review - Sonnet", "UX Reviewer - Opus"]) {
      for (const now of [resets.claude - 1, resets.claude, resets["antigravity-cli"]]) {
        const beforeReset = now < resets[id];
        const q = poolQuota(id, usage, { role, now });
        assert.equal(q.hard, beforeReset ? 99 : 95, `${id} ${role} ${now}`);
        assert.equal(q.overQuota, !beforeReset);
        assert.equal(q.softOverQuota, beforeReset);
      }
      const now = resets[id] - 1;
      const windows = [{ window: "weekly", usedPct: 98 }, { window: "5h", remainingPct: 1 }];
      const atLine = [{ id, windows }];
      const capped = isProviderOverQuota(id, atLine, 95, { role, now });
      assert.equal(capped.overQuota, true);
      assert.match(capped.capDetail, /5h window 99%/);
      assert.equal(isProviderOverQuota(id, atLine, 100, { role, now }).overQuota, false);
      assert.equal(isProviderOverQuota(id, [{ id, status: "exhausted" }], 95, { role, now }).overQuota, true);
    }
    for (const role of ["Implement", "Lead", "Brainstorm", "Planner", "Pre-check", "Art Director", "Art Painter"]) {
      const q = poolQuota(id, usage, { role, now: resets.claude - 1 });
      assert.equal(q.hard, 95, role);
      assert.equal(q.overQuota, true, role);
    }
  }
  const opts = { role: "Review", now: resets.claude - 1 };
  assert.equal(poolQuota("codex", [{ id: "codex", usedPct: 95 }], opts).overQuota, true);
  assert.equal(poolQuota("agy-claude", [], opts).hard, 85);
});

test("idea-3109 r3 H2: saved Lead - Gemini pinned to Hydrogen falls back to built-in Neon when Claude and Codex are capped", () => {
  const savedProfiles = DEFAULT_PACK_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-hydrogen-medium" } : p,
  );
  const res = resolveProfileWithFailover("Lead - Claude", savedProfiles, [], {
    cappedProviders: { claude: { capped: true }, codex: { capped: true } },
    ignoreDiskCaps: true,
  });
  assert.equal(res.refusal, undefined);
  assert.equal(res.failedOver, true);
  assert.equal(res.toProfile, "Lead - Gemini");
  assert.equal(res.profile?.provider, "antigravity-cli");
  assert.equal(res.profile?.model, "gemini-4-neon");
});

test("idea-3109 r6 H1: saved Lead - Codex pinned to Astra (off or manual-only) launches Sol on codex at Tier A with Claude and Gemini capped", () => {
  const savedProfiles = DEFAULT_PACK_PROFILES.map((p) => (p.name === "Lead - Codex" ? { ...p, model: "gpt-6.3-astra" } : p));
  for (const astraMode of ["off", "manual-only"]) {
    for (const stakes of ["tierA-security", "tierA-invariant"]) {
      const res = resolveProfileWithFailover("Lead - Codex", savedProfiles, [], {
        cappedProviders: { claude: { capped: true }, "antigravity-cli": { capped: true } },
        ignoreDiskCaps: true,
        modelModes: { "gpt-6.3-astra": astraMode },
        stakes,
      });
      assert.equal(res.refusal, undefined, `astra=${astraMode} stakes=${stakes}`);
      assert.equal(res.profile?.provider, "codex", `astra=${astraMode} stakes=${stakes}`);
      assert.equal(res.profile?.name, "Lead - Codex", `astra=${astraMode} stakes=${stakes}`);
    }
  }
});

test("idea-3109 r6 H1: an ineligible saved primary does not hide the shipped same-name profile on its own runner", () => {
  const savedProfiles = DEFAULT_PACK_PROFILES.map((p) => (p.name === "Lead - Codex" ? { ...p, model: "gpt-6.3-astra" } : p));
  for (const astraMode of ["off", "manual-only"]) {
    const res = resolveProfileWithFailover("Lead - Codex", savedProfiles, [], {
      cappedProviders: { claude: { capped: true }, "antigravity-cli": { capped: true } },
      ignoreDiskCaps: true,
      modelModes: { "gpt-6.3-astra": astraMode },
    });
    assert.equal(res.refusal, undefined, `astra=${astraMode}`);
    assert.equal(res.profile?.provider, "codex", `astra=${astraMode}`);
    assert.equal(res.profile?.model, "gpt-6.2-sol", `astra=${astraMode}`);
  }
});

test("H1 regression (rn-bdfd6526b0f3): failover checks effective routed lead effort before catalog availability", () => {
  const unsetProfiles = DEFAULT_PACK_PROFILES.map((p) => {
    if (p.name !== "Lead - Gemini") return p;
    const { thinkingOptionId: _omit, ...rest } = p;
    return { ...rest, model: "gemini-4-neon" };
  });
  const savedMedProfiles = DEFAULT_PACK_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "medium" } : p,
  );
  const savedHighProfiles = DEFAULT_PACK_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "high" } : p,
  );
  const medOnly = {
    "antigravity-cli": { models: [{ id: "gemini-4-neon-medium" }] },
    claude: { models: [{ id: "claude-opus-5-6" }] },
  };
  const withHigh = {
    "antigravity-cli": { models: [{ id: "gemini-4-neon-medium" }, { id: "gemini-4-neon-high" }] },
    claude: { models: [{ id: "claude-opus-5-6" }] },
  };
  const carbonHighOnly = {
    "antigravity-cli": { models: [{ id: "gemini-4-carbon-high" }, { id: "gemini-4-neon-high" }] },
    claude: { models: [{ id: "claude-opus-5-6" }] },
  };
  const carbonMedOnly = {
    "antigravity-cli": { models: [{ id: "gemini-4-carbon-medium" }, { id: "gemini-4-neon-high" }] },
    claude: { models: [{ id: "claude-opus-5-6" }] },
  };
  const stakesList = ["normal", "mechanical", "tierA-security", "tierA-invariant"];
  for (const stakes of stakesList) {
    // 1) Unset profile effort + only gemini-4-neon-medium advertised => effective effort is high => fails over cleanly.
    const failed = resolveProfileWithFailover("Lead - Gemini", unsetProfiles, [], {
      stakes,
      ignoreDiskCaps: true,
      advertisedModels: medOnly,
    });
    assert.equal(failed.failedOver, true, `unset med-only stakes=${stakes}`);
    assert.equal(failed.reason, "model-unavailable: gemini-4-neon", `unset med-only stakes=${stakes}`);
    assert.notEqual(failed.profile?.provider, "antigravity-cli", `unset med-only stakes=${stakes}`);

    // Lead role route agrees: antigravity-cli is excluded when only gemini-4-neon-medium is advertised.
    const roleRoute = resolveRoute({
      role: "lead",
      stakes,
      advertisedModels: medOnly,
      caps: ["claude", "agy-claude", "codex", "opencode", "grok-sub"],
    });
    assert.equal(roleRoute.spill?.exclusions?.["antigravity-cli"], "inactive-or-role-tier", `role route stakes=${stakes}`);
    const legacyRoleRoute = resolveRoute({ role: "Lead - Gemini", stakes, advertisedModels: medOnly });
    assert.equal(legacyRoleRoute.spill?.exclusions?.["antigravity-cli"], "model-unavailable", `legacy role route stakes=${stakes}`);

    // 2) Failover into Lead - Gemini also excludes it when only gemini-4-neon-medium is advertised.
    const intoGemini = resolveProfileWithFailover("Lead - Claude", unsetProfiles, [], {
      stakes,
      ignoreDiskCaps: true,
      cappedProviders: { claude: { capped: true } },
      advertisedModels: medOnly,
    });
    assert.equal(intoGemini.failedOver, true, `into gemini stakes=${stakes}`);
    assert.equal(intoGemini.spill?.exclusions?.["Lead - Gemini"], "model-unavailable", `into gemini stakes=${stakes}`);

    // 3) Unset profile effort + gemini-4-neon-high advertised => no failover.
    const keptHigh = resolveProfileWithFailover("Lead - Gemini", unsetProfiles, [], {
      stakes,
      ignoreDiskCaps: true,
      advertisedModels: withHigh,
    });
    assert.equal(keptHigh.failedOver, false, `unset high advertised stakes=${stakes}`);
    assert.equal(keptHigh.profile?.name, "Lead - Gemini", `unset high advertised stakes=${stakes}`);

    // 4) Explicitly saved medium profile effort + only gemini-4-neon-medium advertised => no failover.
    const keptMed = resolveProfileWithFailover("Lead - Gemini", savedMedProfiles, [], {
      stakes,
      ignoreDiskCaps: true,
      advertisedModels: medOnly,
    });
    assert.equal(keptMed.failedOver, false, `saved medium stakes=${stakes}`);
    assert.equal(keptMed.profile?.name, "Lead - Gemini", `saved medium stakes=${stakes}`);

    // 5) Explicit caller effort=medium on unset-effort profile + only gemini-4-neon-medium advertised => no failover.
    const keptExplicitMed = resolveProfileWithFailover("Lead - Gemini", unsetProfiles, [], {
      stakes,
      explicitEffort: "medium",
      ignoreDiskCaps: true,
      advertisedModels: medOnly,
    });
    assert.equal(keptExplicitMed.failedOver, false, `explicit effort medium stakes=${stakes}`);
    assert.equal(keptExplicitMed.profile?.name, "Lead - Gemini", `explicit effort medium stakes=${stakes}`);

    // 6) Explicit non-Neon gemini-4-carbon pin resolves medium (even when profile is unset or saved high).
    for (const [label, profs] of [["unset", unsetProfiles], ["high", savedHighProfiles]]) {
      const carbonFail = resolveProfileWithFailover("Lead - Gemini", profs, [], {
        stakes,
        explicitModel: "gemini-4-carbon",
        ignoreDiskCaps: true,
        advertisedModels: carbonHighOnly,
      });
      assert.equal(carbonFail.failedOver, true, `carbon high-only ${label} stakes=${stakes}`);
      assert.equal(carbonFail.reason, "model-unavailable: gemini-4-carbon", `carbon high-only ${label} stakes=${stakes}`);

      const carbonKeep = resolveProfileWithFailover("Lead - Gemini", profs, [], {
        stakes,
        explicitModel: "gemini-4-carbon",
        ignoreDiskCaps: true,
        advertisedModels: carbonMedOnly,
      });
      assert.equal(carbonKeep.failedOver, false, `carbon med-only ${label} stakes=${stakes}`);
      assert.equal(carbonKeep.profile?.name, "Lead - Gemini", `carbon med-only ${label} stakes=${stakes}`);
    }
  }
});

test("H2 regression (rn-4bbf132ef73d): Tier A Review - Gemini admits explicit medium when only Neon medium is advertised", () => {
  const medOnly = {
    "antigravity-cli": { models: [{ id: "gemini-4-neon-medium" }] },
    claude: { models: [{ id: "claude-opus-5-6" }] },
    codex: { models: [{ id: "gpt-6.2-sol" }] },
  };
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const res = resolveProfileWithFailover("Review - Gemini", DEFAULT_PACK_PROFILES, [], {
      stakes,
      explicitEffort: "medium",
      ignoreDiskCaps: true,
      cappedProviders: { claude: { capped: true }, codex: { capped: true } },
      advertisedModels: medOnly,
    });
    assert.equal(res.failedOver, false, `review-gemini explicit medium stakes=${stakes}`);
    assert.equal(res.profile?.name, "Review - Gemini", `review-gemini profile stakes=${stakes}`);
  }
});
