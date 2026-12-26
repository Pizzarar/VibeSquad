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

test("idea-2750 + H1: >=90% weekly fallbacks are ordered last (lowest first), healthy pools win first, and only >=95% refuses", () => {
  assert.equal(FALLBACK_WEEKLY_QUOTA_THRESHOLD, 90);
  const resetSoon = new Date(NOW + 2 * HOUR).toISOString();

  // 1) One healthy pool among >=90% fallbacks is chosen first.
  const usageWithHealthy = [
    { id: "claude", windows: [{ window: "weekly", usedPct: 100, resetsAt: resetSoon }] },
    { id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 93, resetsAt: resetSoon }] },
    { id: "codex", windows: [{ window: "weekly", usedPct: 30, resetsAt: resetSoon }] },
  ];
  assert.equal(isProviderOverQuota("antigravity-cli", usageWithHealthy, 95, { now: NOW }).overQuota, false);
  const fb = isProviderOverQuota("antigravity-cli", usageWithHealthy, 95, { now: NOW, fallback: true });
  assert.equal(fb.overQuota, false, "93% weekly fallback is deprioritized, not hard overQuota");
  assert.equal(fb.fallbackWeeklyOverQuota, true);
  assert.equal(fb.fallbackWeeklyUsedPct, 93);

  const foHealthy = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, usageWithHealthy, { now: NOW, ignoreDiskCaps: true });
  assert.equal(foHealthy.failedOver, true);
  assert.equal(foHealthy.profile?.provider, "codex");

  const snapHealthy = quotaSnapshot(usageWithHealthy, [], { now: NOW, stakes: "normal", role: "implement" });
  const routeHealthy = resolveRoute({
    role: "implement",
    caps: snapHealthy.caps,
    quota: snapHealthy.quota,
    now: NOW,
    advertisedModels: {},
  });
  assert.equal(routeHealthy.provider, "codex");

  // 2) H1: every fallback at 90-94% still routes (lowest weekly % first), never refuses.
  const allHigh90s = [
    { id: "claude", windows: [{ window: "weekly", usedPct: 100, resetsAt: resetSoon }] },
    { id: "codex", windows: [{ window: "weekly", usedPct: 91, resetsAt: resetSoon }] },
    { id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 93, resetsAt: resetSoon }] },
    { id: "agy-claude", windows: [{ window: "weekly", usedPct: 92, resetsAt: resetSoon }] },
    { id: "opencode-go", windows: [{ window: "weekly", usedPct: 91, resetsAt: resetSoon }] },
  ];
  const foAll90s = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, allHigh90s, { now: NOW, ignoreDiskCaps: true });
  assert.equal(foAll90s.refusal, undefined, "must not refuse when fallbacks are 91-93%");
  assert.equal(foAll90s.failedOver, true);
  assert.equal(foAll90s.profile?.provider, "codex");

  const snapLead90s = quotaSnapshot(allHigh90s, [], { now: NOW, stakes: "normal", role: "lead" });
  const routeLead90s = resolveRoute({
    role: "lead",
    caps: snapLead90s.caps,
    softCaps: snapLead90s.softCaps,
    quota: snapLead90s.quota,
    now: NOW,
    advertisedModels: {},
  });
  assert.equal(routeLead90s.capped, false);
  assert.equal(routeLead90s.provider, "codex");

  // Lowest weekly % wins even when it is later in chain order (antigravity-cli 91% beats codex 93%).
  const agyLowest = [
    { id: "claude", windows: [{ window: "weekly", usedPct: 100, resetsAt: resetSoon }] },
    { id: "codex", windows: [{ window: "weekly", usedPct: 93, resetsAt: resetSoon }] },
    { id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 91, resetsAt: resetSoon }] },
    { id: "agy-claude", windows: [{ window: "weekly", usedPct: 92, resetsAt: resetSoon }] },
    { id: "opencode-go", windows: [{ window: "weekly", usedPct: 94, resetsAt: resetSoon }] },
  ];
  const foLowest = resolveProfileWithFailover("Lead - Claude", DEFAULT_PACK_PROFILES, agyLowest, { now: NOW, ignoreDiskCaps: true });
  assert.equal(foLowest.refusal, undefined);
  assert.equal(foLowest.profile?.provider, "antigravity-cli");

  const snapLowest = quotaSnapshot(agyLowest, [], { now: NOW, stakes: "normal", role: "lead" });
  const routeLowest = resolveRoute({
    role: "lead",
    caps: snapLowest.caps,
    softCaps: snapLowest.softCaps,
    quota: snapLowest.quota,
    now: NOW,
    advertisedModels: {},
  });
  assert.equal(routeLowest.capped, false);
  assert.equal(routeLowest.provider, "antigravity-cli");

  // Review exemption stays: review role still takes the first chain pool at 91% weekly (not deprioritized behind 80% weekly pools).
  const reviewUsage = [
    { id: "antigravity-cli", windows: [{ window: "weekly", usedPct: 91, resetsAt: resetSoon }] },
    { id: "agy-claude", windows: [{ window: "weekly", usedPct: 100, resetsAt: resetSoon }] },
    { id: "claude", windows: [{ window: "weekly", usedPct: 100, resetsAt: resetSoon }] },
    { id: "opencode-go", windows: [{ window: "weekly", usedPct: 80, resetsAt: resetSoon }] },
    { id: "codex", windows: [{ window: "weekly", usedPct: 80, resetsAt: resetSoon }] },
    { id: "grok-sub", windows: [{ window: "weekly", usedPct: 100, resetsAt: resetSoon }] },
  ];
  const reviewSnap = quotaSnapshot(reviewUsage, [], { now: NOW, stakes: "normal", role: "review" });
  const reviewRoute = resolveRoute({
    role: "review",
    caps: reviewSnap.caps,
    quota: reviewSnap.quota,
    now: NOW,
    advertisedModels: {},
  });
  assert.equal(reviewRoute.capped, false);
  assert.equal(reviewRoute.provider, reviewRoute.walk[0], "review still takes the first chain pool at 91% weekly");
  assert.equal(reviewRoute.provider, "antigravity-cli");
});

test("idea-2281 + expiry/staleness + L2: 100% weekly skips pre-spawn, lifts after resetsAt, and stale/missing readings never cap even without explicit now", () => {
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

  // L2: callers of poolQuota / isProviderOverQuota / quotaWindowCaps that omit `now` still reject stale readings.
  const staleLive = [{ id: "antigravity-cli", windows: [{ window: "5h", usedPct: 100, checkedAt: new Date(Date.now() - 6 * HOUR).toISOString() }] }];
  assert.equal(poolQuota("antigravity-cli", staleLive, { ignoreDiskCaps: true }).overQuota, false);
  assert.equal(isProviderOverQuota("antigravity-cli", staleLive, 95, { ignoreDiskCaps: true }).overQuota, false);
  assert.deepEqual(quotaWindowCaps(staleLive), []);

  // Missing reading does not count as capped.
  assert.equal(isProviderOverQuota("antigravity-cli", [], 95, { now: NOW, ignoreDiskCaps: true }).overQuota, false);
});

test("M3: auto-fault cap clears early only on same-pool, same-window, real-number recovery under hysteresis with non-future checkedAt", () => {
  const t1 = new Date(NOW - 10 * 60_000).toISOString();
  const t2 = new Date(NOW - 2 * 60_000).toISOString();
  const futureCheck = new Date(NOW + 48 * HOUR).toISOString();
  const resetLater = new Date(NOW + 72 * HOUR).toISOString();

  const weeklyAutoCap = {
    "antigravity-cli": { reason: "provider quota: weekly limit", updatedAt: t1, resetsAt: resetLater },
  };

  // Valid recovery: same pool, same window ("weekly"), real number well under 95%, t1 < checkedAt <= NOW.
  const validRecovery = [
    { id: "antigravity-cli", status: "ok", checkedAt: t2, windows: [{ window: "weekly", usedPct: 25, checkedAt: t2 }] },
  ];
  assert.equal(
    isProviderOverQuota("antigravity-cli", validRecovery, 95, { cappedProviders: weeklyAutoCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    false,
  );

  // Auto-fault cap in usageProviders list is also superseded by a valid recovery reading.
  const mixedUsage = [
    { id: "antigravity-cli", status: "exhausted", reason: "provider quota: weekly limit", updatedAt: t1, resetsAt: resetLater },
    ...validRecovery,
  ];
  assert.equal(isProviderOverQuota("antigravity-cli", mixedUsage, 95, { now: NOW, ignoreDiskCaps: true }).overQuota, false);

  // 1) Status "ok" with no numbers clears nothing.
  assert.equal(
    isProviderOverQuota("antigravity-cli", [{ id: "antigravity-cli", status: "ok", checkedAt: t2 }], 95, { cappedProviders: weeklyAutoCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    true,
  );

  // 2) Another window (5h at 10%) clears nothing for a weekly cap.
  assert.equal(
    isProviderOverQuota("antigravity-cli", [{ id: "antigravity-cli", status: "ok", checkedAt: t2, windows: [{ window: "5h", usedPct: 10, checkedAt: t2 }] }], 95, { cappedProviders: weeklyAutoCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    true,
  );

  // 3) Future checkedAt clears nothing.
  assert.equal(
    isProviderOverQuota("antigravity-cli", [{ id: "antigravity-cli", status: "ok", checkedAt: futureCheck, windows: [{ window: "weekly", usedPct: 10, checkedAt: futureCheck }] }], 95, { cappedProviders: weeklyAutoCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    true,
  );

  // 4) Sibling model (gemini-helium) clears nothing for the antigravity-cli pool cap.
  assert.equal(
    isProviderOverQuota("antigravity-cli", [{ id: "gemini-helium", status: "ok", checkedAt: t2, windows: [{ window: "weekly", usedPct: 5, checkedAt: t2 }] }], 95, { cappedProviders: weeklyAutoCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    true,
  );

  // 5) Cap with unknown window runs until its reset (never clears early).
  const unknownWindowCap = {
    "antigravity-cli": { reason: "provider quota: RESOURCE_EXHAUSTED", updatedAt: t1, resetsAt: resetLater },
  };
  assert.equal(
    isProviderOverQuota("antigravity-cli", validRecovery, 95, { cappedProviders: unknownWindowCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    true,
  );

  // 6) Flapping guard: a reading just under 95% (94%) must NOT clear the cap.
  const justUnder = [
    { id: "antigravity-cli", status: "ok", checkedAt: t2, windows: [{ window: "weekly", usedPct: 94, checkedAt: t2 }] },
  ];
  assert.equal(
    isProviderOverQuota("antigravity-cli", justUnder, 95, { cappedProviders: weeklyAutoCap, now: NOW, ignoreDiskCaps: true }).overQuota,
    true,
  );

  // 7) Manual owner cap (cli cap) is NEVER overridden by a healthy usage reading.
  const manualCap = { "antigravity-cli": { reason: "cli cap", window: "weekly", updatedAt: t1 } };
  assert.equal(
    isProviderOverQuota("antigravity-cli", validRecovery, 95, { cappedProviders: manualCap, now: NOW, ignoreDiskCaps: true }).overQuota,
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
