import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_WEEKLY_QUOTA_THRESHOLD,
  bindingQuotaWindows,
  isProviderOverQuota,
  nextQuotaResetAt,
  poolQuota,
  quotaWindowCaps,
  readCappedProviders,
  resolveProfileWithFailover,
} from "../server/provider-failover.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { quotaSnapshot, roleSpawnProfile } from "../server/spawn-route.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const HOUR = 3600_000;

test("idea-2750: fallback pool at >= 90% weekly is skipped during failover, while primary at 93% stays eligible", () => {
  assert.equal(FALLBACK_WEEKLY_QUOTA_THRESHOLD, 90);
  const resetSoon = new Date(NOW + 2 * HOUR).toISOString();
  const usage = [
    { id: "claude", windows: [{ window: "weekly", usedPct: 100, resetsAt: resetSoon }] },
    { id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 93, resetsAt: resetSoon }] },
    { id: "codex", windows: [{ window: "weekly", usedPct: 30, resetsAt: resetSoon }] },
  ];

  // Primary antigravity-cli at 93% weekly is still under the 95% hard line.
  assert.equal(isProviderOverQuota("antigravity-cli", usage, 95, { now: NOW }).overQuota, false);
  // As a fallback candidate, 93% weekly >= 90% is over quota.
  const fb = isProviderOverQuota("antigravity-cli", usage, 95, { now: NOW, fallback: true });
  assert.equal(fb.overQuota, true);
  assert.match(String(fb.reason), /weekly/i);

  // resolveProfileWithFailover: Lead - Claude (claude 100%) skips antigravity-cli (93% weekly) and picks codex.
  const fo = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, usage, { now: NOW, ignoreDiskCaps: true });
  assert.equal(fo.failedOver, true);
  assert.equal(fo.profile?.provider, "codex");

  // resolveRoute: Implement (claude 100%, antigravity-cli 93% weekly, codex 30% weekly) skips antigravity-cli and picks codex.
  const snap = quotaSnapshot(usage, [], { now: NOW, stakes: "normal", role: "implement" });
  const route = resolveRoute({
    role: "implement",
    caps: snap.caps,
    quota: snap.quota,
    now: NOW,
    advertisedModels: {},
  });
  assert.equal(route.provider, "codex");
});

test("idea-2281 + expiry/staleness: 100% weekly skips pre-spawn, lifts after resetsAt, and stale/missing readings never cap", () => {
  const pastReset = new Date(NOW - 60_000).toISOString();
  const futureReset = new Date(NOW + 4 * HOUR).toISOString();

  // 100% weekly with future reset caps antigravity-cli pre-spawn (even for explicit picks).
  const active100 = [{ id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 100, resetsAt: futureReset }] }];
  const q100 = isProviderOverQuota("antigravity-cli", active100, 95, { now: NOW, ignoreDiskCaps: true });
  assert.equal(q100.overQuota, true);
  assert.equal(q100.resetsAt, futureReset);

  // Once resetsAt has passed, the same reading no longer caps.
  const expired100 = [{ id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 100, resetsAt: pastReset }] }];
  assert.equal(isProviderOverQuota("antigravity-cli", expired100, 95, { now: NOW, ignoreDiskCaps: true }).overQuota, false);
  assert.equal(bindingQuotaWindows(expired100[0], 95, NOW), null);
  assert.deepEqual(quotaWindowCaps(expired100, NOW), []);

  // In-memory cap with passed resetsAt lifts automatically.
  const expiredCap = { claude: { reason: "provider quota: limit", resetsAt: pastReset } };
  assert.equal(isProviderOverQuota("claude", [], 95, { cappedProviders: expiredCap, now: NOW, ignoreDiskCaps: true }).overQuota, false);
  assert.deepEqual(readCappedProviders({ cappedProviders: expiredCap, now: NOW, ignoreDiskCaps: true }), {});

  // Stale reading (older than 5h with no future weekly reset) does not count as capped.
  const stale = [{ id: "antigravity-cli", windows: [{ window: "5h", usedPct: 100, checkedAt: new Date(NOW - 6 * HOUR).toISOString() }] }];
  assert.equal(isProviderOverQuota("antigravity-cli", stale, 95, { now: NOW, ignoreDiskCaps: true }).overQuota, false);

  // Missing reading does not count as capped.
  assert.equal(isProviderOverQuota("antigravity-cli", [], 95, { now: NOW, ignoreDiskCaps: true }).overQuota, false);
});

test("auto-fault cap clears when a later healthy reading shows room, while manual owner cap stays", () => {
  const t1 = new Date(NOW - 10 * 60_000).toISOString();
  const t2 = new Date(NOW - 2 * 60_000).toISOString();
  const resetLater = new Date(NOW + 20 * 60_000).toISOString();

  const laterHealthy = [{ id: "antigravity-cli", status: "ok", usedPct: 25, checkedAt: t2 }];

  // Auto-fault cap set at t1 is superseded by healthy reading at t2 > t1.
  const autoCap = { "antigravity-cli": { reason: "provider quota: RESOURCE_EXHAUSTED", updatedAt: t1, resetsAt: resetLater } };
  assert.equal(
    isProviderOverQuota("antigravity-cli", laterHealthy, 95, { cappedProviders: autoCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    false,
  );

  // Auto-fault cap in usageProviders list is also superseded by a later healthy reading.
  const mixedUsage = [
    { id: "antigravity-cli", status: "exhausted", reason: "provider quota: RESOURCE_EXHAUSTED", updatedAt: t1, resetsAt: resetLater },
    { id: "antigravity-cli", status: "ok", usedPct: 25, checkedAt: t2 },
  ];
  assert.equal(isProviderOverQuota("antigravity-cli", mixedUsage, 95, { now: NOW, ignoreDiskCaps: true }).overQuota, false);

  // Manual owner cap (cli cap) is NEVER overridden by a healthy usage reading.
  const manualCap = { "antigravity-cli": { reason: "cli cap", updatedAt: t1 } };
  assert.equal(
    isProviderOverQuota("antigravity-cli", laterHealthy, 95, { cappedProviders: manualCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    true,
  );
});

test("all-capped spawn refusal includes a clear reason with the earliest next reset time", () => {
  const r1 = new Date(NOW + 30 * 60_000).toISOString();
  const r2 = new Date(NOW + 2 * HOUR).toISOString();
  const r3 = new Date(NOW + 5 * HOUR).toISOString();

  assert.equal(nextQuotaResetAt([{ resetsAt: r3 }, { resetsAt: r1 }, { resetsAt: r2 }], NOW), r1);

  const usage = [
    { id: "claude", windows: [{ window: "5h", usedPct: 100, resetsAt: r2 }] },
    { id: "agy-claude", windows: [{ window: "5h", usedPct: 100, resetsAt: r3 }] },
    { id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 100, resetsAt: r1 }] },
    { id: "codex", windows: [{ window: "5h", usedPct: 100, resetsAt: r3 }] },
    { id: "opencode", windows: [{ window: "weekly", usedPct: 100, resetsAt: r3 }] },
    { id: "opencode-go", windows: [{ window: "monthly", usedPct: 100, resetsAt: r3 }] },
  ];

  // resolveProfileWithFailover refusal names the earliest next reset (r1).
  const fo = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, usage, { now: NOW, ignoreDiskCaps: true });
  assert.equal(fo.failedOver, false);
  assert.equal(fo.refusal?.code, "NO_ELIGIBLE_POOL");
  assert.equal(fo.refusal?.nextResetAt, r1);
  assert.match(fo.refusal?.message ?? "", new RegExp(`next reset: ${r1.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  // roleSpawnProfile refusal also names the earliest next reset (r1).
  const snap = quotaSnapshot(usage, [], { now: NOW, role: "lead" });
  const spawned = roleSpawnProfile("lead", {
    caps: snap.caps,
    quota: snap.quota,
    usageList: usage,
    now: NOW,
    advertisedModels: {},
  });
  assert.equal(spawned?.profile, null);
  assert.equal(spawned?.refusal?.code, "NO_ELIGIBLE_POOL");
  assert.equal(spawned?.refusal?.nextResetAt, r1);
  assert.match(spawned?.refusal?.message ?? "", new RegExp(`next reset: ${r1.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});
