import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isProviderOverQuota,
  normalizedCapKey,
  readCappedProviders,
  resolveProfileWithFailover,
  setProviderCapped,
} from "../server/provider-failover.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { quotaSnapshot, roleSpawnProfile } from "../server/spawn-route.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { modelCapKey, modelOnlyCapKey, capBlocksModel } from "../server/provider-registry.mjs";
import { capUsageList } from "../server/lead-handoff.mjs";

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
