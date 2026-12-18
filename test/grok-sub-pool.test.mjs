import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateCostUsd, priceFor } from "../runner/adapters/pricing.mjs";
import { capFamilyOf } from "../server/backend/runner-backend.mjs";
import { budgetPool, checkPoolBudget } from "../server/provider-budget.mjs";
import {
  availableSpawnModel, capKin, effectiveModelMode, effectiveProviderMode, isProviderDisabled,
  isProviderOverQuota, spawnFamily,
} from "../server/provider-failover.mjs";
import {
  GROK_SUB_POOL as sub, OPENCODE_XAI_POOL as xai, grokBuildModelId, isPlanBilledModel,
  modelRows, poolOfRun, quotaMatcherFamilies, registryRow, routesOfFamily, routingMode,
  servedFamilies, validateModelRegistry,
} from "../server/provider-registry.mjs";
import { subAccountOfRun } from "../server/providers-catalog.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { cappedFamilies, disabledRoutes } from "../server/spawn-route.mjs";

const models = ["grok-4.7", "grok-4.6", "grok-4.5"];
const validate = rows => validateModelRegistry({ rows, priceFor, warn() {} });

test("Grok Build lists the active Review row and two trial models", () => {
  const rows = modelRows().filter(r => r.pool === sub);
  assert.deepEqual(rows.map(r => r.id), models.map(id => "grok-sub/" + id));
  for (const row of rows) {
    const active = row.routeId === "grok-4.7";
    assert.equal(row.provider, "grok");
    assert.equal(row.family, "grok");
    assert.equal(row.routeId, grokBuildModelId(row.id));
    assert.equal(registryRow(row.routeId).id, row.id);
    assert.equal(row.status, active ? "active" : "trial");
    assert.equal(row.listed, true);
    assert.equal(row.priceRef, "plan");
    assert.equal(row.privacyUnverified, true);
    assert.equal(row.zdr, false);
    assert.deepEqual(row.bestRoles.map(({ role, stakes, thinking }) => [role, stakes, thinking]), active ? [
      ["review", "mid", "medium"], ["review", "normal", "medium"], ["review", "top", "high"],
      ["review", "tierA-security", "high"], ["review", "tierA-invariant", "high"],
    ] : []);
    assert.equal(routingMode("grok", row.id), active ? "active" : "manual-only");
    assert.equal(routingMode("grok", row.routeId), active ? "active" : "manual-only");
  }
  assert.deepEqual(validate(modelRows()), []);
});

test("cached Grok advertisements accept a qualified pin only for an exact CLI id", () => {
  const catalog = { grok: { models: [{ id: "grok-4.7" }, { modelId: "grok-4.6-preview" }, { id: "auto" }] } };
  for (const provider of ["grok", sub]) {
    for (const id of ["grok-4.7", "grok-sub/grok-4.7"])
      assert.equal(availableSpawnModel(provider, id, "high", catalog), id);
    for (const id of ["grok-4.6", "grok-sub/grok-4.5", "xai/grok-4.7", "auto"])
      assert.equal(availableSpawnModel(provider, id, "high", catalog), null);
  }
});

test("Grok Build and metered xAI charge separate pools for the same model line", async () => {
  for (const model of models) {
    const plan = "grok-sub/" + model;
    const api = "xai/" + model;
    assert.equal(poolOfRun("opencode", plan), "");
    assert.equal(poolOfRun("grok", api), "");
    assert.equal(budgetPool("", plan), undefined);
    for (const id of [plan, model]) {
      assert.equal(poolOfRun("grok", id), sub);
      assert.equal(spawnFamily("grok", id), sub);
      assert.equal(subAccountOfRun("grok", "grok", id)?.id, sub);
      assert.equal(budgetPool("grok", id), undefined);
      assert.equal(await checkPoolBudget(sub, process.env.VIBESQUAD_HOME, id), "");
    }
    assert.equal(poolOfRun("opencode", api), xai);
    assert.equal(spawnFamily("opencode", api), xai);
    assert.equal(budgetPool("opencode", api), xai);
    await assert.rejects(checkPoolBudget(xai, process.env.VIBESQUAD_HOME, api), { reason: "xai-no-budget" });
  }
});

// Use an unlisted xAI line for cap checks. All listed lines are disabled before cap evaluation.
test("Grok routes share lineage but pool caps and usage stay independent", () => {
  assert.deepEqual(routesOfFamily("grok"), [xai, sub]);
  assert.deepEqual(quotaMatcherFamilies(sub), [sub]);
  for (const [capped, other] of [[sub, xai], [xai, sub]]) {
    assert.deepEqual(servedFamilies(capped), ["grok"]);
    assert.ok(!capKin(capped).includes(other));
    const opts = { cappedProviders: [capped], ignoreDiskCaps: true };
    assert.equal(isProviderOverQuota(capped, [], undefined, opts).overQuota, true);
    assert.equal(isProviderOverQuota(other, [{ id: other, usedPct: 10, checkedAt: Date.now() }], undefined, opts).overQuota, false);
    const usage = [{ id: capped, usedPct: 100 }];
    assert.equal(isProviderOverQuota(capped, usage).overQuota, true);
    assert.equal(isProviderOverQuota(other, usage).hasRow, false);
    const caps = cappedFamilies([...usage, { id: other, usedPct: 10, checkedAt: Date.now() }]);
    for (const [provider, model, pool] of [["grok", "grok-sub/grok-4.7", sub], ["opencode", "xai/grok-9.9", xai]]) {
      const route = resolveRoute({ role: "worker", explicit: { provider, model }, caps,
        advertisedModels: { grok: { models: [{ id: "grok-4.7" }] } } });
      assert.equal(route.provider, pool);
      assert.equal(route.capped, pool === capped);
    }
  }
});

test("a model-less Grok Build fault and a raw grok cap affect only the subscription", () => {
  assert.equal(capFamilyOf({ provider: "grok" }), sub);
  assert.equal(capFamilyOf({ provider: "opencode", model: "xai/grok-4.7" }), xai);
  for (const key of ["grok", sub, xai]) {
    const availableSub = [{ id: sub, usedPct: 10, checkedAt: Date.now() }];
    const usage = key === xai ? [{ id: key, usedPct: 100 }, ...availableSub] : [{ id: key, usedPct: 100 }];
    const caps = cappedFamilies(usage);
    for (const target of ["grok", sub, xai]) {
      const expected = (target === xai) === (key === xai);
      const label = `${key} cap on ${target}`;
      assert.equal(capKin(target).includes(key), expected, label);
      assert.equal(isProviderOverQuota(target, availableSub, undefined, { cappedProviders: [key] }).overQuota, expected, label);
      assert.equal(caps.includes(target), expected, label);
    }
    for (const [provider, model] of [["grok", "grok-sub/grok-4.7"], ["opencode", "xai/grok-9.9"]]) {
      const route = resolveRoute({ role: "worker", explicit: { provider, model }, caps: [key] });
      assert.equal(route.capped, (provider === "opencode") === (key === xai), key + " -> " + provider);
    }
  }
});

for (const mode of ["off", "manual-only"]) {
  test(`Grok Build and metered xAI keep ${mode} switches separate in both directions`, () => {
    for (const key of ["grok", sub, xai]) {
      const profilesPath = join(mkdtempSync(join(tmpdir(), "grok-modes-")), "profiles.json");
      writeFileSync(profilesPath, JSON.stringify({ providers: { modes: { [key]: mode } } }));
      const opts = { profilesPath };
      const disabled = disabledRoutes(profilesPath);
      for (const target of ["grok", sub, xai]) {
        const same = (target === xai) === (key === xai);
        const off = same && mode === "off";
        const label = `${key} ${mode} on ${target}`;
        assert.equal(isProviderDisabled(target, opts), off, label);
        assert.equal(disabled.has(target), off, label);
        assert.equal(isProviderOverQuota(target, [], undefined, opts).overQuota, off, label);
        assert.equal(effectiveProviderMode(target, opts), same ? mode : "active", label);
        const [runner, prefix] = target === xai ? ["opencode", "xai/"] : ["grok", "grok-sub/"];
        assert.equal(effectiveModelMode(runner, prefix + "grok-4.7", opts), target === xai ? "off" : same ? mode : "active", label);
        // Use an unlisted line to detect leaked modes independently of the registry ceiling.
        assert.equal(effectiveModelMode(runner, prefix + "grok-9.9", opts), same ? mode : "active", label);
      }
    }
  });
}

test("Go and Grok Build skip price estimates while xAI remains metered", () => {
  assert.equal(isPlanBilledModel("opencode-go/grok-4.7"), true);
  assert.equal(isPlanBilledModel("opencode-go/unlisted"), true);
  assert.equal(isPlanBilledModel("grok-sub/grok-4.7"), true);
  assert.equal(isPlanBilledModel("grok-4.7", "grok"), true);
  assert.equal(isPlanBilledModel("grok-4.7", "opencode"), false);
  assert.equal(isPlanBilledModel("xai/grok-4.7"), false);
  assert.equal(isPlanBilledModel("xai/grok-4.7[high]", "opencode"), false);
  assert.equal(estimateCostUsd("xai/grok-4.7", { inputTokens: 100000, outputTokens: 100000 }), 0.8);
});

test("unverified Grok trial and watch rows retain their privacy checks", () => {
  const errors = patch => validate(modelRows().map(row => row.id === "grok-sub/grok-4.6" ? { ...row, ...patch } : row));
  assert.deepEqual(errors({ status: "watch" }), []);
  for (const patch of [{ training: true }, { privacyUnverified: false }, { pool: xai }, { status: "active" }]) {
    assert.ok(errors(patch).some(message => message.includes("non-ZDR")));
  }
});

test("privacyUnverified blocks active rows across pools without the owner decision even with zdr true", () => {
  const rows = modelRows().map(row => [sub, xai, "opencode-go"].includes(row.pool) && row.id.endsWith("/grok-4.7")
    ? { ...row, status: "active", privacyDecision: undefined, privacyUnverified: true, zdr: true } : row);
  const errors = validate(rows);
  for (const prefix of ["grok-sub", "xai", "opencode-go"]) {
    assert.ok(errors.some(e => e.includes(prefix + "/grok-4.7") && e.includes("privacyUnverified")));
  }
});
