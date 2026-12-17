import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { priceFor, estimateCostUsd } from "../runner/adapters/pricing.mjs";
import { familyOfProviderModel, modelLineOf, modelRows, OPENCODE_XAI_POOL as pool,
  poolOfRun, ROLE_PROVIDER_CHAINS, routingMode } from "../server/provider-registry.mjs";
import { spawnFamily } from "../server/provider-failover.mjs";
import { reviewFamilyOf, REVIEW_FAMILIES } from "../server/review-writer.mjs";
import { monthlyPoolSpend } from "../server/providers-catalog.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";

const trial = ["4.3", "4.5", "4.6", "4.7"];
const watch = ["4.20-0309-non-reasoning", "4.20-0309-reasoning", "4.20-multi-agent-0309"];
const model = "xai/grok-4.7";
const go = "opencode-go/grok-4.7";

test("Grok has a common lineage across two accounts and no automatic or trial Review route", () => {
  assert.ok(REVIEW_FAMILIES.includes("grok"));
  assert.equal(Object.values(ROLE_PROVIDER_CHAINS).flat().includes(pool), false);
  const rows = modelRows().filter(r => r.pool === pool);
  assert.equal(rows.length, 7);
  for (const v of [...watch, ...trial]) {
    const id = "xai/grok-" + v;
    const row = rows.find(r => r.id === id);
    assert.equal(row.status, watch.includes(v) ? "watch" : "trial");
    assert.equal(row.zdr, false);
    assert.equal(row.training, undefined);
    assert.equal(row.privacyUnverified, true);
    assert.deepEqual(row.bestRoles, []);
    assert.ok(priceFor(row.priceRef));
    assert.equal(routingMode("opencode", id), watch.includes(v) ? "off" : "manual-only");
    assert.equal(poolOfRun("opencode", id), pool);
    assert.equal(spawnFamily("opencode", id), pool);
    assert.equal(reviewFamilyOf("opencode", id), "grok");
    assert.equal(familyOfProviderModel(pool, id), "grok");
    assert.equal(modelLineOf("grok", id), v.split("-")[0]);
  }
  assert.equal(reviewFamilyOf("opencode", go), "grok");
  assert.equal(spawnFamily("opencode", go), "opencode-go");
  assert.equal(routingMode("opencode", go), "off");
  assert.equal(spawnFamily("opencode", "ollama/qwen3-coder:30b"), "opencode-qwen");
  assert.equal(spawnFamily("opencode", "deepseek/deepseek-flash"), "opencode");
  assert.equal(estimateCostUsd(model, { inputTokens: 100000, cachedReadTokens: 50000 }), 0.125);
  assert.equal(estimateCostUsd(model, { inputTokens: 200000, outputTokens: 100000 }), 2);
  const override = { provider: "opencode", model };
  assert.ok(roleSpawnProfile("Implement", { override: { provider: pool } }).refusal);
  const writer = roleSpawnProfile("Implement", { override, caps: {} });
  assert.equal(writer.profile?.model, model);
  assert.ok(roleSpawnProfile("Review", { override, caps: {} }).refusal);
  const reviewer = roleSpawnProfile("Review", { writerFamilies: ["grok"] }).profile;
  assert.ok(reviewer);
  assert.notEqual(reviewFamilyOf(reviewer.provider, reviewer.model), "grok");
  assert.equal(roleSpawnProfile("Implement", { override, caps: ["opencode", "opencode-go"] }).profile.model, model);
  assert.equal(roleSpawnProfile("Implement", { override, caps: [pool] }).explicitCapped, true);
});

test("UTC month combines closed ledger days and live cumulative deltas once", async () => {
  const home = process.env.VIBESQUAD_HOME;
  const dir = join(home, "runner");
  mkdirSync(join(dir, "agents"), { recursive: true });
  const jsonl = entries => entries.map(e => JSON.stringify(e) + "\n").join("");
  const day = (day, costUsd) => ({ kind: "day", day, byPool: { [pool]: { costUsd }, "opencode-go": { costUsd: 888 } } });
  writeFileSync(join(dir, "usage-ledger.jsonl"), jsonl([
    day("2026-11-30", 100), day("2026-12-01", 4), day("2026-12-02", 1), day("2026-12-02", 2),
    day("2027-01-01", 100), { kind: "unit", costUsd: 999, sha: "abc" },
  ]));
  const turn = (ts, costUsd) => ({ type: "turn_done", ts, costUsd });
  writeFileSync(join(dir, "agents", "fixture.jsonl"), jsonl([
    { type: "created", provider: "opencode", model },
    turn("2026-11-30T23:59:59Z", 20), turn("2026-12-02T00:00:00Z", 22),
    turn("2026-12-03T07:00:00Z", 25), turn("2026-12-03T08:00:00Z", 1),
    { type: "session", model: go }, turn("2026-12-03T10:00:00Z", 50),
  ]));
  assert.equal(await monthlyPoolSpend(home, pool, Date.parse("2026-12-03T12:00:00Z")), 10);
});
