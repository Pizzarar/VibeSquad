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
import { modelCapKey, capBlocksModel } from "../server/provider-registry.mjs";

test("idea-3161: normalizedCapKey preserves registered model ids instead of collapsing to the whole family", () => {
  assert.equal(modelCapKey("claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(modelCapKey("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(modelCapKey("gpt-6.3-astra"), "gpt-6.3-astra");
  assert.equal(modelCapKey("claude"), "");
  assert.equal(modelCapKey("anthropic"), "");
  assert.equal(modelCapKey("codex"), "");

  assert.equal(normalizedCapKey("claude-opus-5-6"), "claude-opus-5-6");
  assert.equal(normalizedCapKey("claude-sonnet-5-5"), "claude-sonnet-5-5");
  assert.equal(normalizedCapKey("claude"), "claude");
  assert.equal(normalizedCapKey("anthropic"), "claude");

  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-6"), true);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-6-high"), true);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-opus-5-5"), false);
  assert.equal(capBlocksModel("claude-opus-5-6", "claude-sonnet-5-5"), false);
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idea-3161: capping one model only blocks that model in resolveProfileWithFailover, resolveRoute, and roleSpawnProfile", () => {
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

  // Capping claude-sonnet-5-5 blocks Implement - Sonnet (fails over), while leaving Lead - Claude (Opus) unaffected.
  const sonnetBlocked = resolveProfileWithFailover("Implement - Sonnet", DEFAULT_PACK_PROFILES, [], {
    cappedProviders: ["claude-sonnet-5-5"],
    ignoreDiskCaps: true,
  });
  assert.equal(sonnetBlocked.failedOver, true);
  assert.notEqual(sonnetBlocked.profile?.model, "claude-sonnet-5-5");
});
