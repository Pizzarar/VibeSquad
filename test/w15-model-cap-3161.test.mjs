import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
import {
  isProviderOverQuota,
  normalizedCapKey,
  quotaWindowCaps,
  readCappedProviders,
  resolveProfileWithFailover,
  setProviderCapped,
} from "../server/provider-failover.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { quotaSnapshot, roleSpawnProfile } from "../server/spawn-route.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { modelCapKey, modelOnlyCapKey, capBlocksModel } from "../server/provider-registry.mjs";
import { capUsageList, currentLeadModel, leadProviderCapped, resolveLeadProfile } from "../server/lead-handoff.mjs";
import { resolveStakesRoute } from "../server/stakes-ladder.mjs";
import { crossLineBlocker } from "../server/review-writer.mjs";
import { eligibleReviewersForWriter } from "../server/review-eligibility.mjs";

test("idea-3161 + M1 + L1: only capScope:model rows (claude-opus-5-6) and cheap Gemini models cap a single model; other model ids cap their whole pool", () => {
  // capScope: "model" row
  assert.equal(modelOnlyCapKey("claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(modelCapKey("claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(normalizedCapKey("claude-opus-5-6"), "claude-opus-5-6");

  // Non-capScope:model rows keep pool-wide cap semantics (M1)
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-neon", "gpt-6.3-astra", "claude", "anthropic", "codex"]) {
    assert.equal(modelOnlyCapKey(id), "", `modelOnlyCapKey(${id})`);
    assert.equal(modelCapKey(id), "", `modelCapKey(${id})`);
  }
  assert.equal(normalizedCapKey("gemini-4-neon"), "antigravity-cli");
  assert.equal(normalizedCapKey("claude-opus-5-5"), "claude");
  assert.equal(normalizedCapKey("claude-sonnet-5-5"), "claude");
  assert.equal(normalizedCapKey("claude"), "claude");
  assert.equal(normalizedCapKey("anthropic"), "claude");

  // L1: grok-sub/grok-4.7 normalizes back to grok-sub
  assert.equal(normalizedCapKey("grok-sub/grok-4.7"), "grok-sub");

  // Capping gemini-4-neon or claude-opus-5-5 caps the whole pool
  assert.equal(
    isProviderOverQuota("antigravity-cli", [{ id: "gemini-4-neon", status: "exhausted", usedPct: 100 }], 95, { ignoreDiskCaps: true }).overQuota,
    true,
  );
  assert.equal(
    isProviderOverQuota("antigravity-cli", [], 95, { cappedProviders: ["gemini-4-neon"], ignoreDiskCaps: true }).overQuota,
    true,
  );
  assert.equal(
    isProviderOverQuota("claude", [], 95, { cappedProviders: ["claude-opus-5-5"], ignoreDiskCaps: true }).overQuota,
    true,
  );
  assert.notEqual(
    resolveRoute({ role: "lead", caps: ["claude-opus-5-5"], advertisedModels: {} }).provider,
    "claude",
  );
  assert.notEqual(
    resolveRoute({ role: "implement", caps: ["gemini-4-neon"], advertisedModels: {} }).provider,
    "antigravity-cli",
  );
});

test("M2: capBlocksModel compares pool so native claude caps never block agy-claude variants or vice versa", () => {
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-6"), true);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-6", "claude"), true);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-6-high", "claude"), true);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-6-high", "agy-claude"), false);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-5"), false);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-sonnet-5-5"), false);
  assert.equal(capBlocksModel("claude-opus-5-5", "claude-opus-5-5-high"), false);
  assert.equal(capBlocksModel("claude-opus-5-5-high", "claude-opus-5-5"), false);
});

test("idea-3161: capping claude-opus-5-6 does not cap the whole claude family in isProviderOverQuota or disk caps", () => {
  assert.equal(
    isProviderOverQuota("claude", [], 95, { cappedProviders: ["claude-opus-5-6"], ignoreDiskCaps: true }).overQuota,
    false,
  );
  assert.equal(
    isProviderOverQuota("claude", [{ id: "claude-opus-5-6", status: "exhausted", usedPct: 100 }], 95, { ignoreDiskCaps: true }).overQuota,
    false,
  );

  const dir = mkdtempSync(join(tmpdir(), "w15-model-cap-"));
  try {
    const capPath = join(dir, "capped-providers.json");
    setProviderCapped("claude-opus-5-6", true, { reason: "cli cap", cappedProvidersPath: capPath });
    const caps = readCappedProviders({ useDiskCaps: true, cappedProvidersPath: capPath });
    assert.ok(caps["claude-opus-5-6"], "model cap stored under its model id");
    assert.equal(caps.claude, undefined, "claude family is not capped");
    assert.equal(
      isProviderOverQuota("claude", [], 95, { useDiskCaps: true, cappedProvidersPath: capPath }).overQuota,
      false,
    );
    assert.equal(
      isProviderOverQuota("claude-opus-5-6", [{ id: "claude", status: "ok", usedPct: 20 }], 95, {
        useDiskCaps: true,
        cappedProvidersPath: capPath,
      }).overQuota,
      true,
    );

    setProviderCapped("claude", true, { cappedProvidersPath: capPath });
    setProviderCapped("claude-opus-5-6", false, { normalizeKey: false, cappedProvidersPath: capPath });
    const afterClear = readCappedProviders({ useDiskCaps: true, cappedProvidersPath: capPath });
    assert.equal(afterClear["claude-opus-5-6"], undefined);
    assert.ok(afterClear.claude, "clearing a model cap preserves an independent family cap");

    // Non-capScope:model id stored via vs cap add (normalizeKey: false) still caps its whole pool when read.
    setProviderCapped("gemini-4-neon", true, { reason: "cli cap", normalizeKey: false, cappedProvidersPath: capPath });
    const caps2 = readCappedProviders({ useDiskCaps: true, cappedProvidersPath: capPath });
    assert.ok(caps2["antigravity-cli"], "gemini-4-neon normalizes to antigravity-cli pool cap");
    assert.equal(
      isProviderOverQuota("antigravity-cli", [], 95, { useDiskCaps: true, cappedProvidersPath: capPath }).overQuota,
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idea-3161: quota checks match a model cap only for that model and still honor family caps", () => {
  const opus = "claude-opus-5-6";
  const sibling = "claude-opus-5-5";
  const now = Date.now();
  const overQuota = (id, cappedProviders) =>
    isProviderOverQuota(id, [], 95, { cappedProviders, ignoreDiskCaps: true, now }).overQuota;
  for (const caps of [[opus], new Set([opus]), { [opus]: { resetsAt: now + 60_000 } }]) {
    assert.equal(overQuota("claude", caps), false);
    assert.equal(overQuota("agy-claude", caps), false);
    assert.equal(overQuota(sibling, caps), false);
    assert.equal(overQuota(opus, caps), true);
    assert.equal(overQuota(`${opus}-high`, caps), true);
  }
  assert.equal(overQuota(opus, { [opus]: { resetsAt: now } }), false);
  assert.equal(overQuota(opus, ["claude"]), true);
  assert.equal(overQuota(sibling, ["claude"]), true);
});

test("idea-3161: model-scoped usage cannot be counted as a Claude pool reading", () => {
  const opus = "claude-opus-5-6";
  const exhausted = { id: opus, provider: "claude", status: "exhausted", usedPct: 100 };
  const windows = { id: opus, provider: "claude", status: "ok", windows: [{ window: "weekly", usedPct: 100 }] };
  const overQuota = (id, usage) => isProviderOverQuota(id, usage, 95, { ignoreDiskCaps: true }).overQuota;
  for (const entry of [exhausted, windows, { id: opus, provider: "claude", status: "error" }]) {
    assert.equal(overQuota("claude", [entry]), false, entry.status);
  }
  assert.equal(overQuota(opus, [exhausted]), true);
  assert.deepEqual(quotaWindowCaps([windows]), []);
  assert.equal(overQuota(opus, [{ ...exhausted, id: "claude" }]), true);
});

test("idea-3161: capping claude-opus-5-6 only blocks that model in resolveProfileWithFailover, resolveRoute, and roleSpawnProfile", () => {
  // Implement - Sonnet (claude-sonnet-5-5) stays on claude when only claude-opus-5-6 is capped.
  const sonnet = resolveProfileWithFailover("Implement - Sonnet", DEFAULT_PACK_PROFILES, [], {
    cappedProviders: ["claude-opus-5-6"],
    ignoreDiskCaps: true,
  });
  assert.equal(sonnet.failedOver, false);
  assert.equal(sonnet.profile?.provider, "claude");
  assert.equal(sonnet.profile?.model, "claude-sonnet-5-5");

  // resolveRoute for lead with claude-opus-5-6 capped falls back to claude-opus-5-5 on claude, not off claude.
  const leadRoute = resolveRoute({
    role: "lead",
    caps: ["claude-opus-5-6"],
    advertisedModels: {},
  });
  assert.equal(leadRoute.provider, "claude");
  assert.equal(leadRoute.model, "claude-opus-5-5");
  assert.equal(leadRoute.capped, false);

  // Explicit pin to claude-opus-5-6 IS marked explicit-capped.
  const pinnedRoute = resolveRoute({
    role: "lead",
    caps: ["claude-opus-5-6"],
    explicit: { provider: "claude", model: "claude-opus-5-6" },
    advertisedModels: {},
  });
  assert.equal(pinnedRoute.capped, true);
  assert.equal(pinnedRoute.reason, "explicit-capped");

  // quotaSnapshot keeps model cap separate from family caps.
  const snap = quotaSnapshot([{ id: "claude-opus-5-6", status: "exhausted", usedPct: 100 }], []);
  assert.ok(snap.caps.includes("claude-opus-5-6"));
  assert.ok(!snap.caps.includes("claude"));

  // roleSpawnProfile with claude-opus-5-6 capped still routes Lead to claude / claude-opus-5-5.
  const leadSpawn = roleSpawnProfile("lead", {
    caps: ["claude-opus-5-6"],
    advertisedModels: {},
  });
  assert.equal(leadSpawn?.profile?.provider, "claude");
  assert.equal(leadSpawn?.profile?.model, "claude-opus-5-5");

  // lead-handoff capUsageList agrees: gemini-4-neon caps antigravity-cli pool, claude-opus-5-6 stays model-scoped.
  const handoffList = capUsageList({ ignoreDiskCaps: true, cappedProviders: { "gemini-4-neon": { reason: "cli cap" }, "claude-opus-5-6": { reason: "cli cap" } } });
  assert.ok(handoffList.some(e => e.id === "antigravity-cli"), "gemini-4-neon normalizes to antigravity-cli in capUsageList");
  assert.ok(handoffList.some(e => e.id === "claude-opus-5-6"), "claude-opus-5-6 stays model-scoped in capUsageList");
  assert.ok(!handoffList.some(e => e.id === "claude"), "claude-opus-5-6 does not cap claude pool in capUsageList");
});

test("H1: spatial pin and UI-phase Implement skip claude-opus-5-6 when capped", () => {
  // Spatial role (ux-review, art-director, art-painter) landing on claude must not rewrite back to capped 5.6.
  for (const role of ["art-director", "art-painter"]) {
    const res = roleSpawnProfile(role, {
      caps: ["claude-opus-5-6", "agy-claude", "antigravity-cli", "codex"],
      advertisedModels: {},
    });
    assert.equal(res?.profile?.provider, "claude", role);
    assert.notEqual(res?.profile?.model, "claude-opus-5-6", `${role} must not pin capped 5.6`);
    assert.equal(res?.route?.spatialPin, undefined, `${role} spatialPin skipped`);
  }
  const ux = roleSpawnProfile("ux-review", {
    stakes: "tierA-invariant",
    caps: ["claude-opus-5-6", "agy-claude", "antigravity-cli", "codex"],
    advertisedModels: {},
  });
  assert.equal(ux?.profile?.provider, "claude");
  assert.notEqual(ux?.profile?.model, "claude-opus-5-6", "ux-review must not pin capped 5.6");
  assert.equal(ux?.route?.spatialPin, undefined);

  // UI-phase normal Implement landing on claude must not rewrite back to capped 5.6.
  const uiImpl = roleSpawnProfile("implement", {
    stakes: "normal",
    uiPhase: true,
    prefer: "claude",
    caps: ["claude-opus-5-6"],
    advertisedModels: {},
  });
  assert.equal(uiImpl?.profile?.provider, "claude");
  assert.notEqual(uiImpl?.profile?.model, "claude-opus-5-6", "UI-phase Implement must not pin capped 5.6");
  assert.equal(uiImpl?.route?.spatialPin, undefined);
});

test("H2: currentLeadModel and resolveStakesRoute treat model-capped claude-opus-5-6 as unavailable", () => {
  const leadClaude = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Claude");
  assert.ok(leadClaude);
  // Uncapped: currentLeadModel upgrades 5.5 -> 5.6 (when active and advertised/default).
  assert.equal(currentLeadModel(leadClaude, { caps: [] }), "claude-opus-5-6");
  // Model-capped: returns "" so Lead stays on 5.5.
  assert.equal(currentLeadModel(leadClaude, { caps: ["claude-opus-5-6"] }), "");
  assert.equal(
    currentLeadModel(leadClaude, { ignoreDiskCaps: true, cappedProviders: { "claude-opus-5-6": { reason: "cli cap" } } }),
    "",
  );
  // resolveStakesRoute with leadDefault: true respects caps.
  const srUncapped = resolveStakesRoute("claude", leadClaude, "tierA-invariant", false, {
    role: "lead",
    leadDefault: true,
    caps: [],
  });
  assert.equal(srUncapped.model, "claude-opus-5-6");
  const srCapped = resolveStakesRoute("claude", leadClaude, "tierA-invariant", false, {
    role: "lead",
    leadDefault: true,
    caps: ["claude-opus-5-6"],
  });
  assert.equal(srCapped.model, "claude-opus-5-5");
});

test("H3: leadProviderCapped and resolveLeadProfile detect model-capped lead and fail over", () => {
  const capOpts = { ignoreDiskCaps: true, cappedProviders: { "claude-opus-5-6": { reason: "cli cap" } } };
  const cap56 = leadProviderCapped({ provider: "claude", model: "claude-opus-5-6" }, capOpts);
  assert.equal(cap56.capped, true);
  assert.ok(cap56.reason);
  const cap55 = leadProviderCapped({ provider: "claude", model: "claude-opus-5-5" }, capOpts);
  assert.equal(cap55.capped, false);

  const dir = mkdtempSync(join(tmpdir(), "w15-h3-lead-"));
  try {
    const profilesPath = join(dir, "profiles.json");
    const customLead56 = {
      id: "lead-claude-56",
      name: "Lead - Claude",
      role: "lead",
      provider: "claude",
      model: "claude-opus-5-6",
      thinkingOptionId: "medium",
    };
    writeFileSync(profilesPath, JSON.stringify({ profiles: [customLead56, ...DEFAULT_PACK_PROFILES.filter((p) => p.name !== "Lead - Claude")] }));
    const res = resolveLeadProfile(
      { provider: "claude", model: "claude-opus-5-6", labels: { profile: "Lead - Claude", lane: "test" } },
      profilesPath,
      capOpts,
    );
    assert.ok(res.failover, "resolveLeadProfile must fail over a model-capped Lead");
    assert.notEqual(res.profile.model, "claude-opus-5-6", "successor must not stay on capped 5.6");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1: cross-line caps filter out model caps and capRouteFamilies does not map claude-opus-5-6 to claude", () => {
  // With only claude-opus-5-6 capped (and codex writing), claude family is still uncapped -> blocker names uncapped:claude.
  const blocker = crossLineBlocker({
    family: "codex",
    writers: ["codex"],
    caps: ["claude-opus-5-6", "antigravity-cli", "opencode", "opencode-go", "grok-sub", "agy-claude"],
    stakes: "normal",
    role: "review",
  });
  assert.match(blocker, /^uncapped:.*claude/);
});

test("M2: explicit override pin to capped claude-opus-5-6 hops to claude-opus-5-5", () => {
  const res = roleSpawnProfile("lead", {
    caps: ["claude-opus-5-6"],
    override: { provider: "claude", model: "claude-opus-5-6" },
    advertisedModels: {},
  });
  assert.equal(res?.override?.hopped, true);
  assert.equal(res?.explicitCapped, true);
  assert.equal(res?.profile?.provider, "claude");
  assert.equal(res?.profile?.model, "claude-opus-5-5");
});

test("M3: eligibleReviewersForWriter skips models blocked by capBlocksModel", () => {
  const res = eligibleReviewersForWriter("codex", {
    stakes: "tierA-security",
    caps: { "claude-opus-5-6": { reason: "cli cap" } },
  });
  assert.equal(res.reason, "");
  assert.ok(!res.eligible.some((c) => c.pool === "claude" && c.model === "claude-opus-5-6"), "capped 5.6 excluded from claude pool");
  assert.ok(res.eligible.some((c) => c.pool === "claude" && c.model === "claude-opus-5-5"), "uncapped 5.5 remains eligible");
});

test("L4: pinned-rung path in resolveRoute passes pool to modelCapped", () => {
  const direct = resolveRoute({
    role: "lead",
    caps: ["claude-opus-5-6"],
    explicit: { provider: "claude" },
    advertisedModels: {},
  });
  assert.equal(direct.provider, "claude");
  assert.equal(direct.model, "claude-opus-5-5");
});

test("H1 + L2: legacy spawn-hook keepModel and last-word launch never launch model-capped claude-opus-5-6", async () => {
  const dir = mkdtempSync(join(tmpdir(), "w15-legacy-hook-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  const profilesPath = join(vsHome, "profiles.json");
  const capPath = join(vsHome, "capped-providers.json");
  const cwd = "/projects/VibeSquad/.worktrees/w15-legacy-hook";
  writeFileSync(
    teamsFile,
    JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
    "utf8",
  );
  writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  const envKeys = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = capPath;

  const makeHarness = (overrides = {}) => {
    const before = new Map();
    const server = {
      before: (name, fn) => (before.set(name, fn), () => before.delete(name)),
      on: () => () => {},
    };
    let now = 0;
    const stop = createPlugin({
      dispatchSlots: createDispatchSlots({ clock: () => now, ttlMs: 1 }),
      startWatcher: false,
      setLabels: async () => {},
      archiveAgent: async () => {},
      applyAgentSettings: async () => {},
      refuseAgent: async () => {},
      ...overrides,
    })(server);
    const spawn = async (config, labels, env = {}) => {
      now++;
      const req = { config: { cwd, ...config }, labels, env };
      return (await routingFixture(before.get("agent.create"))({ request: req })) ?? req;
    };
    return { stop, spawn };
  };

  try {
    // 1. Disk/vs cap on claude-opus-5-6: legacy Lead and legacy Worker at non-normal stakes with explicit 5.6 pin.
    const hCap = makeHarness({ cappedProviders: { "claude-opus-5-6": { reason: "cli cap" } } });
    try {
      const leadOut = await hCap.spawn(
        { title: "★ Solid", provider: "claude", model: "claude-opus-5-6" },
        { profile: "Lead - Claude", team: "vibesquad", lane: "vibesquad", role: "lead", stakes: "tierA-invariant" },
      );
      assert.equal(leadOut.config.provider, "claude");
      assert.equal(leadOut.config.model, "claude-opus-5-5", "legacy Lead with explicit 5.6 pin hops to 5.5 when 5.6 is capped");

      const workerOut = await hCap.spawn(
        { title: "Solid worker", provider: "claude", model: "claude-opus-5-6" },
        { profile: "Implement - Sonnet", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant" },
      );
      assert.equal(workerOut.config.provider, "claude");
      assert.equal(workerOut.config.model, "claude-opus-5-5", "legacy Worker with explicit 5.6 pin hops to 5.5 when 5.6 is capped");

      // Last-word launch path: profile-override keeps caller's 5.6 past profile/stakes, last-word rewrites to uncapped claude model.
      const keepCallerOut = await hCap.spawn(
        { title: "Solid override", provider: "claude", model: "claude-opus-5-6" },
        { profile: "Implement - Sonnet", team: "vibesquad", lane: "vibesquad", role: "worker", "profile-override": "1" },
      );
      assert.equal(keepCallerOut.config.provider, "claude");
      assert.notEqual(keepCallerOut.config.model, "claude-opus-5-6", "last-word launch rewrites model-capped 5.6");
    } finally {
      hCap.stop?.();
    }

    // 2. Usage-reported exhaustion on claude-opus-5-6 (no disk cap): same protection on keepModel and last-word launch.
    const hUsage = makeHarness({
      cappedProviders: {},
      usageProviders: [{ id: "claude-opus-5-6", status: "exhausted", usedPct: 100 }],
    });
    try {
      const leadUsage = await hUsage.spawn(
        { title: "★ Solid usage", provider: "claude", model: "claude-opus-5-6" },
        { profile: "Lead - Claude", team: "vibesquad", lane: "vibesquad", role: "lead", stakes: "tierA-security" },
      );
      assert.equal(leadUsage.config.provider, "claude");
      assert.equal(leadUsage.config.model, "claude-opus-5-5", "usage cap on 5.6 hops legacy Lead to 5.5");

      const keepUsage = await hUsage.spawn(
        { title: "Solid usage override", provider: "claude", model: "claude-opus-5-6" },
        { profile: "Implement - Sonnet", team: "vibesquad", lane: "vibesquad", role: "worker", "profile-override": "1" },
      );
      assert.equal(keepUsage.config.provider, "claude");
      assert.notEqual(keepUsage.config.model, "claude-opus-5-6", "last-word launch respects usage-based model cap");
    } finally {
      hUsage.stop?.();
    }

    // 3. Last-word launch refuses when claude-opus-5-6 is capped and no uncapped active model remains in claude.
    writeFileSync(
      profilesPath,
      JSON.stringify({
        profiles: DEFAULT_PACK_PROFILES,
        providers: {
          modelModes: {
            "claude-opus-5-5": "off",
            "claude-sonnet-5-5": "off",
            "claude-haiku-5-5": "off",
          },
        },
      }),
      "utf8",
    );
    const hRefuse = makeHarness({ cappedProviders: { "claude-opus-5-6": { reason: "cli cap" } } });
    try {
      await assert.rejects(
        () =>
          hRefuse.spawn(
            { title: "Solid none left", provider: "claude", model: "claude-opus-5-6" },
            { profile: "Implement - Sonnet", team: "vibesquad", lane: "vibesquad", role: "worker", "profile-override": "1" },
          ),
        (err) => Boolean(err?.spawnRefused),
        "last-word launch refuses when no uncapped active model exists in the family",
      );
    } finally {
      hRefuse.stop?.();
    }
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
});
