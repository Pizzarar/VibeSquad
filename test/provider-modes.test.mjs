import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_TIER_LADDER, HOSTED_POOLS, PROVIDER_IDS, modelRows, registryModeCeiling, registryRow, rungModels } from "../server/provider-registry.mjs";
import { effectiveModelMode, isModelAutoDisabled, isModelHardDisabled, resolveProfileWithFailover } from "../server/provider-failover.mjs";
import { readProviderModes, writeProviderModes, readDisabledProviders, writeDisabledProviders } from "../server/profiles.mjs";
import { findSeat } from "../server/council-ask.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { roleSpawnConfig, roleSpawnProfile } from "../server/spawn-route.mjs";

const [hosted, { direct, runner }] = HOSTED_POOLS[0];
const { top, mid, cheap } = DEFAULT_TIER_LADDER[direct];
const pin = { provider: direct, model: top.model };
const manual = "manual-only";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "provider-modes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profilesPath = join(dir, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify({ providers: { disabled: [direct], other: 1 }, profiles: [] }));
  return { profilesPath, ignoreDiskCaps: true };
}

test("region gates cap model modes and refuse explicit pins despite active overrides", () => {
  const model = "opencode-go/deepseek-v4-pro";
  const routingModes = { modes: { opencode: "active", "opencode-go": "active" }, modelModes: { [model]: "active" } };
  for (const status of ["active", "trial", "off"]) {
    assert.equal(registryModeCeiling({ ...registryRow(model), status }), "off");
  }
  assert.equal(effectiveModelMode("opencode", model, routingModes), "off");
  const route = resolveRoute({ role: "implement", explicit: { provider: "opencode", model }, routingModes });
  assert.equal(route.reason, "region-blocked");
});

test("minimal and max effort suffixes inherit the registered model mode", () => {
  for (const suffix of ["minimal", "max"]) {
    const variant = top.model + "-" + suffix;
    assert.equal(registryRow(variant).id, top.model);
    for (const provider of [direct, runner]) {
      assert.equal(effectiveModelMode(provider, variant, { modelModes: { [top.model]: manual } }), manual);
    }
  }
});

test("legacy and mode writers synchronize off, preserve manual switches and canonicalize aliases", t => {
  const opts = fixture(t);
  const path = opts.profilesPath;
  assert.deepEqual(readProviderModes(path), { modes: { [direct]: "off" }, modelModes: {} });
  assert.equal(effectiveModelMode(direct, top.model, opts), "off");
  const settings = writeProviderModes({ modes: { [direct.toUpperCase()]: manual, [hosted]: "off" },
    modelModes: { [mid.model + "[high]"]: manual } }, path);
  assert.deepEqual(readDisabledProviders(path), [hosted]);
  assert.deepEqual(settings.modelModes, { [mid.model]: manual });
  assert.equal(effectiveModelMode(runner, DEFAULT_TIER_LADDER[hosted].mid.model, opts), "off");
  writeDisabledProviders([runner], path);
  assert.deepEqual(readProviderModes(path), { modes: { [direct]: manual, [runner]: "off" }, modelModes: settings.modelModes });
  writeDisabledProviders([], path);
  assert.deepEqual(readDisabledProviders(path), []);
  assert.equal(JSON.parse(readFileSync(path)).providers.other, 1);
  assert.equal(effectiveModelMode(direct, mid.model, opts), manual);
});

test("unknown switches, invalid modes and losing the last automatic rung fail before writing", t => {
  const { profilesPath: path } = fixture(t);
  const all = Object.fromEntries(PROVIDER_IDS.map(id => [id, manual]));
  const models = Object.fromEntries(modelRows().map(row => [row.id, manual]));
  models[top.model] = "active";
  writeProviderModes({ modes: {}, modelModes: models }, path);
  const before = readFileSync(path, "utf8");
  for (const patch of [{ modes: all }, { modes: { [direct]: manual } }, { modelModes: { ...models, [top.model]: "off" } },
    { modes: { bogus: "off" } }, { modelModes: { bogus: manual } }, { modes: { [direct]: "trial" } }]) {
    assert.throws(() => writeProviderModes(patch, path), { status: 400 });
  }
  assert.throws(() => writeDisabledProviders([direct], path), /auto-routable/);
  assert.throws(() => writeDisabledProviders(["bogus"], path), /Unknown/);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("provider manual-only filters legacy, direct and hosted automatic picks but preserves pins and proven seats", t => {
  const opts = fixture(t);
  writeProviderModes({ modes: { [direct]: manual } }, opts.profilesPath);
  assert.equal(isModelAutoDisabled(runner, DEFAULT_TIER_LADDER[hosted].top.model, opts), true);
  assert.equal(isModelHardDisabled(direct, top.model, opts), false);
  const legacy = resolveProfileWithFailover("Implement - Sonnet", [], [], opts);
  assert.equal(legacy.failedOver, true);
  assert.notEqual(legacy.profile.provider, direct);
  for (const role of ["implement", "review", "lead", "brainstorm"]) {
    const hit = roleSpawnProfile(role, { ...opts, prefer: direct });
    assert.ok(hit.profile);
    assert.ok(![direct, hosted].includes(hit.route.provider));
  }
  for (const override of [pin, { provider: direct }, { model: top.model }]) {
    const hit = roleSpawnProfile("implement", { ...opts, stakes: "tierA-invariant", override });
    assert.equal(hit.profile.provider, direct);
    assert.equal(hit.profile.model, top.model);
  }
  assert.equal(findSeat(pin, opts).available, true);
  assert.equal(findSeat(pin, { ...opts, cappedProviders: [direct] }).reason, "capped");
});

test("a manual top model skips both transports and coordinator defaults without suppressing mid or cheap", t => {
  const opts = fixture(t);
  writeProviderModes({ modes: { [direct]: "active" }, modelModes: { [top.model]: manual } }, opts.profilesPath);
  for (const role of ["implement", "lead", "brainstorm"]) {
    const hit = roleSpawnProfile(role, { ...opts, prefer: direct, stakes: "tierA-invariant" });
    assert.ok(hit.profile);
    // 12-22 owner Lead 5.6 default: a Lead stays on Claude Opus 5.6 while only the Opus 5.5 top rung is manual-only.
    if (role === "lead") assert.notEqual(hit.route.model, top.model);
    else assert.ok(![direct, hosted].includes(hit.route.provider));
  }
  const pick = tier => roleSpawnProfile("implement", { ...opts, tier, directClaude: true, prefer: direct });
  assert.equal(pick("mid").profile.model, mid.model);
  assert.equal(pick("cheap").profile.model, cheap.model);
  assert.equal(resolveRoute({ ...opts, role: "implement", explicit: pin }).model, top.model);
  assert.equal(findSeat(pin, opts).available, true);
});

test("off rejects provider and model pins and disables guest seats even with a less restrictive child", t => {
  const opts = fixture(t);
  for (const target of ["provider", "model"]) {
    const modes = { [direct]: target === "provider" ? "off" : "active" };
    const modelModes = { [top.model]: target === "model" ? "off" : "active" };
    writeProviderModes({ modes, modelModes }, opts.profilesPath);
    const hit = roleSpawnProfile("implement", { ...opts, override: pin });
    assert.equal(hit.profile, null);
    assert.equal(hit.override.reason, target + "-disabled");
    assert.throws(() => roleSpawnConfig("implement", { ...opts, override: pin }), {
      spawnRefused: true, reason: target + "-disabled",
    });
    assert.equal(findSeat(pin, opts).reason, "disabled");
    assert.notEqual(roleSpawnProfile("implement", { ...opts, prefer: direct, stakes: "tierA-security" }).profile.model, top.model);
  }
});

test("registry ceilings survive active overrides and shared pools retain active alternatives", t => {
  const opts = fixture(t);
  writeProviderModes({ modes: {}, modelModes: Object.fromEntries(modelRows().map(r => [r.id, "active"])) }, opts.profilesPath);
  for (const { provider, id, status } of modelRows().filter(r => r.status !== "active")) {
    assert.equal(effectiveModelMode(provider, id, opts), status === "trial" ? manual : "off", id);
  }
  const [pool, levels] = Object.entries(DEFAULT_TIER_LADDER).find(([, l]) => l.mid?.alternatives);
  const first = roleSpawnProfile("implement", { ...opts, prefer: pool }).profile.model;
  writeProviderModes({ modelModes: { [first]: manual } }, opts.profilesPath);
  const next = roleSpawnProfile("implement", { ...opts, prefer: pool }).profile.model;
  assert.notEqual(first, next);
  assert.ok(rungModels(levels.mid).some(r => r.model === next));
});
