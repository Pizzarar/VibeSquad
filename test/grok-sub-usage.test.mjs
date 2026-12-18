import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGrokUsagePoller, fetchGrokUsage, parseGrokUsage, GrokUsageStateStore, LimitStore,
  GROK_USAGE_POLL_INTERVAL_MS as interval, GROK_USAGE_STATE_FILE,
} from "../runner/limits.mjs";
import { readGrokUsageState, readLimits, liveQuotaUsage } from "../server/limits-read.mjs";
import { noteGrokRunEnded, startGrokUsageWatcher } from "../server/grok-usage-guard.mjs";
import { GROK_SUB_POOL as sub, OPENCODE_XAI_POOL as xai, PROVIDERS, DEFAULT_TIER_LADDER } from "../server/provider-registry.mjs";
import { isProviderOverQuota } from "../server/provider-failover.mjs";
import { eligibleReviewersForWriter } from "../server/review-eligibility.mjs";
import { quotaSnapshot } from "../server/spawn-route.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { capFamilyOf, capProviderOnUpstreamExit, GROK_SUB_QUOTA_FAMILIES, providerFaultOf } from "../server/backend/runner-backend.mjs";
import { clearUsageCache, getUsage } from "../server/providers-catalog.mjs";
import { accountSub } from "../src/usageHelpers.ts";

const fixture = fileURLToPath(new URL("./helpers/fake-grok-usage.mjs", import.meta.url));
const NOW = Date.parse("2026-12-17T12:00:00Z");
const fake = scenario => (command, args, options) => {
  assert.equal(command, PROVIDERS.grok.cli);
  assert.equal(options.shell, false);
  return spawn(process.execPath, [fixture, scenario, ...args], options);
};
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  GROK_API_KEY: "PRIVATE_TOKEN", GROK_TOKEN: "PRIVATE_TOKEN", VS_GROK_SUB_TOKEN: "PRIVATE_TOKEN",
  grok_token: "PRIVATE_TOKEN", OPENAI_API_KEY: "PRIVATE_TOKEN", NODE_OPTIONS: "PRIVATE_TOKEN",
};
const missing = () => { throw new Error("missing PRIVATE_TOKEN"); };
const failures = {
  missing: "bad-shape", partial: "bad-shape", malformed: "bad-shape", huge: "bad-shape",
  login: "not-logged-in", expired: "not-logged-in", error: "http-error", timeout: "timeout", absent: "no-binary",
};
function harness() {
  const home = mkdtempSync(join(tmpdir(), "grok-sub-"));
  const dir = join(home, "runner");
  mkdirSync(join(dir, "agents"), { recursive: true });
  const file = join(dir, GROK_USAGE_STATE_FILE);
  const limits = join(dir, "limits.jsonl");
  const stateStore = new GrokUsageStateStore(file);
  const limitStore = new LimitStore(limits);
  const f = { home, file, limits, stateStore, time: NOW, scenario: "ok", calls: 0 };
  const opts = { stateStore, limitStore, now: () => f.time, env, spawnImpl(...args) {
    f.calls++;
    return f.scenario === "absent" ? missing() : fake(f.scenario)(...args);
  } };
  f.poll = createGrokUsagePoller(opts);
  f.restart = () => createGrokUsagePoller(opts);
  f.usage = () => liveQuotaUsage({ home, now: f.time });
  f.state = () => readGrokUsageState(home, { now: f.time });
  f.chip = () => {
    clearUsageCache();
    const u = getUsage({ home, now: opts.now, git: () => "", usageReview: { suppressSchedule: true } });
    return u.providers.find(p => p.id === "grok").subAccounts.find(s => s.id === sub);
  };
  return f;
}

test("CLI accepts only numeric, complete subscription readings and keeps env credentials out", async () => {
  const body = { status: "ok", period: "weekly", usedPercent: 0 };
  assert.equal(parseGrokUsage(JSON.stringify(body))[0].usedPct, 0);
  for (const bad of [{ usedPercent: null }, { usedPercent: -1 }, { usedPercent: "5" }, { status: "expired" }, { period: "PRIVATE_TOKEN" }, { resetsAt: "bad" }])
    assert.equal(parseGrokUsage({ ...body, ...bad }), null);
  const ok = await fetchGrokUsage({ env, spawnImpl: fake("ok") });
  assert.deepEqual(ok, { status: "ok", plan: "SuperGrok", windows: [
    { window: "weekly", usedPct: 22.5, resetsAt: "2027-01-01T00:00:00.000Z", rateLimited: false },
  ] });
  assert.equal(env.GROK_TOKEN, "PRIVATE_TOKEN");
  const over = await fetchGrokUsage({ env, spawnImpl: fake("over") });
  assert.deepEqual(over.windows, [{ ...ok.windows[0], window: "monthly", usedPct: 100, rateLimited: true }]);
  for (const [scenario, status] of Object.entries(failures)) {
    const result = await fetchGrokUsage({ env, spawnImpl: scenario === "absent" ? missing : fake(scenario), timeoutMs: scenario === "timeout" ? 50 : 5000 });
    assert.deepEqual(result, { status, windows: [] }, scenario);
  }
});

test("atomic state and numeric samples exclude identities and reject untrusted fields on read", async () => {
  const f = harness();
  f.scenario = "private";
  await f.poll();
  const checkedAt = new Date(NOW).toISOString();
  const expected = { status: "ok", checkedAt, window: "weekly", usedPct: 22.5, resetsAt: "2027-01-01T00:00:00.000Z" };
  assert.deepEqual(f.state(), expected);
  const injected = { ...expected, plan: "private@example.com", userId: "PRIVATE_ID", token: "PRIVATE_TOKEN", reason: "PRIVATE_TOKEN" };
  f.stateStore.record(injected);
  assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")), { provider: sub, ...expected });
  assert.doesNotMatch(readFileSync(f.limits, "utf8"), /PRIVATE|private@/);
  writeFileSync(f.file, JSON.stringify({ provider: sub, ...injected }));
  assert.deepEqual(f.state(), expected);
  assert.equal(readLimits(f.home, { now: NOW })[0].provider, sub);
  assert.equal(f.chip().limits[0].usedPct, 22.5);
});

// Inject a future test-only Review rung without changing any trial model or production ladder.
const roles = { review: { providers: [sub, "codex"], tier: "mid" } };
const model = "grok-sub/grok-9.9";
const customRow = { id: model, pool: sub, status: "active", bestRoles: [{ role: "review", stakes: "mid" }] };
const ladder = { [sub]: { mid: { model, customRow } }, codex: DEFAULT_TIER_LADDER.codex };
function reviewers(usageList, now) {
  return eligibleReviewersForWriter("claude", { caps: [], roles, ladder, usageList, now }).eligible.map(r => r.pool);
}
const quota = (pool, usage, now, opts) => isProviderOverQuota(pool, usage, undefined, { now, ignoreDiskCaps: true, ...opts });
function checkUnknown(f) {
  const usage = f.usage();
  assert.equal(f.state().status, "unknown");
  assert.equal(quota(sub, usage, f.time).status, "unknown");
  assert.equal(quota(sub, usage, f.time).overQuota, true);
  assert.equal(quota(sub, usage, f.time, { explicitPick: true }).overQuota, false);
  assert.equal(quota(xai, usage, f.time).overQuota, false);
  assert.deepEqual(reviewers(usage, f.time), ["codex"]);
  const snapshot = quotaSnapshot(usage, [], { now: f.time });
  const pin = resolveRoute({ role: "worker", explicit: { provider: "grok", model: "grok-sub/grok-4.7" }, ...snapshot });
  assert.equal(pin.provider, sub);
  assert.equal(pin.capped, false);
}

test("automatic role walk moves on from unknown Grok headroom, while known usage can win", () => {
  const route = usage => resolveRoute({
    role: "review", ladder, now: NOW, ...quotaSnapshot(usage, [], { role: "review", now: NOW }),
  }, { roles });
  const good = { id: sub, usedPct: 10, checkedAt: NOW };
  assert.equal(route([good]).provider, sub);
  for (const usage of [[], [{ ...good, usedPct: null }], [{ ...good, status: "unknown" }],
    [{ ...good, checkedAt: NOW - 2 * interval - 1 }], [{ ...good, resetsAt: new Date(NOW).toISOString() }]]) {
    assert.equal(route(usage).provider, "codex");
    assert.equal(quota(sub, usage, NOW).status, "unknown");
  }
});

test("failed poll invalidates a fresh cache immediately, then a deduped success restores eligibility", async () => {
  const f = harness();
  checkUnknown(f);
  for (const [scenario, reason] of Object.entries(failures)) {
    f.scenario = "ok";
    await f.poll({ force: true });
    assert.deepEqual(reviewers(f.usage(), f.time), [sub, "codex"]);
    f.scenario = scenario;
    f.time++;
    const poll = scenario === "timeout" ? createGrokUsagePoller({
      stateStore: f.stateStore, now: () => f.time, env, spawnImpl: fake("timeout"), timeoutMs: 50,
    }) : f.poll;
    await poll({ force: true });
    assert.equal(f.state().reason, reason);
    checkUnknown(f);
    f.time++;
  }
  assert.equal(readFileSync(f.limits, "utf8").trim().split("\n").length, 1);
  const chip = f.chip();
  assert.equal(chip.status, "no data");
  assert.match(accountSub(chip, f.time).account.noLimitText, /CLI missing/);
});

test("two poll periods expire even a weekly sample with a future reset, including cached snapshots", async () => {
  const f = harness();
  await f.poll();
  const old = f.usage();
  f.time += 2 * interval;
  assert.equal(quota(sub, f.usage(), f.time).overQuota, false);
  f.time++;
  checkUnknown(f);
  assert.equal(quota(sub, old, f.time).overQuota, true);
  assert.equal(f.chip().limitStatus, "stale");
  f.scenario = "over";
  await f.poll();
  assert.equal(f.chip().status, "capped");
  assert.equal(quota(sub, f.usage(), f.time, { explicitPick: true }).overQuota, true);
  assert.equal(quota(xai, f.usage(), f.time).overQuota, false);
  const capped = f.usage();
  f.time += 2 * interval + 1;
  assert.equal(quota(sub, capped, f.time).status, "unknown");
  assert.equal(quota(sub, capped, f.time, { explicitPick: true }).overQuota, false);
});

test("watcher throttles periodic checks across restart and samples again after a running check on exit", async t => {
  const f = harness();
  const watcher = startGrokUsageWatcher({ poller: f.poll });
  t.after(() => watcher.stop());
  await noteGrokRunEnded();
  assert.equal(f.calls, 2);
  await watcher.tick();
  await f.restart()();
  assert.equal(f.calls, 2);
  await noteGrokRunEnded();
  assert.equal(f.calls, 3);
  f.time += interval;
  await watcher.tick();
  assert.equal(f.calls, 4);
  watcher.stop();
  await noteGrokRunEnded();
  assert.equal(f.calls, 4);
});

test("Grok Build notices and metered xAI faults cap only the originating billing pool", () => {
  const notices = ["You've hit the weekly limit.", "You've hit the credit limit for your plan.", "You've hit your spending cap.",
    "You've hit the rate limit for your plan.", "You hit your free usage limit."];
  assert.deepEqual(GROK_SUB_QUOTA_FAMILIES, [sub]);
  assert.equal(capFamilyOf({ provider: "grok", model: "grok-4.7" }), sub);
  assert.equal(capFamilyOf({ provider: "opencode", model: "xai/grok-4.7" }), xai);
  const caps = [];
  const cap = (pool, error) => capProviderOnUpstreamExit(pool, { type: "exit", error }, { cap: id => { caps.push(id); }, log() {} });
  for (const message of notices) {
    assert.deepEqual(providerFaultOf({ type: "error", message }, { family: sub }).families, [sub]);
    assert.equal(providerFaultOf({ type: "output", text: message }, { family: sub }), null);
    assert.equal(cap(xai, message), null);
    assert.equal(cap(xai, message + " Resets in 2h"), null);
    assert.equal(cap(sub, message).provider, sub);
  }
  assert.deepEqual(caps, notices.map(() => sub));
  assert.equal(cap(sub, notices[0] + " Resets in 2h").ttlMs, 7200000);
  assert.equal(cap(xai, "insufficient_quota").provider, xai);
  const fresh = [{ id: sub, checkedAt: NOW, usedPct: 10 }];
  for (const [capped, other] of [[xai, sub], [sub, xai]]) {
    const opts = { cappedProviders: [capped], explicitPick: true };
    assert.equal(quota(capped, fresh, NOW, opts).overQuota, true);
    assert.equal(quota(other, fresh, NOW, opts).overQuota, false);
  }
});
