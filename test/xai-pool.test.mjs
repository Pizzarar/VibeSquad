import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { priceFor, estimateCostUsd } from "../runner/adapters/pricing.mjs";
import { familyOfProviderModel, modelLineOf, modelRows, validateModelRegistry, OPENCODE_XAI_POOL as pool,
  poolOfRun, ROLE_PROVIDER_CHAINS, routingMode } from "../server/provider-registry.mjs";
import { spawnFamily } from "../server/provider-failover.mjs";
import { reviewFamilyOf, REVIEW_FAMILIES } from "../server/review-writer.mjs";
import { Runner } from "../runner/runner.mjs";
import { checkPoolBudget } from "../server/provider-budget.mjs";
import { runGuestSeat } from "../server/council-ask.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { buildLedgerSnapshot, monthlyPoolSpend } from "../server/providers-catalog.mjs";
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

test("variant prices keep the API account and Grok lines end at a digit boundary", () => {
  for (const suffix of ["[high]", "/high", "-high"]) {
    assert.deepEqual(priceFor(model + suffix), priceFor(model));
    assert.equal(estimateCostUsd(model + suffix, { inputTokens: 100000 }), 0.2);
    assert.equal(priceFor(go + suffix), null);
    assert.equal(poolOfRun("opencode", model + suffix), pool);
  }
  for (const v of watch) {
    const id = "xai/grok-" + v;
    assert.equal(estimateCostUsd(id, { inputTokens: 199999 }), 199999 * 1.25 / 1e6);
    assert.equal(estimateCostUsd(id, { inputTokens: 200000 }), 0.5);
  }
  assert.equal(modelLineOf("grok", "xai/grok-4.30"), "");
});

test("unverified retention exception excludes active, training and unrelated rows", () => {
  const validate = patch => validateModelRegistry({ priceFor, warn() {},
    rows: modelRows().map(row => row.id === model ? { ...row, ...patch } : row),
  }).filter(s => s.includes(model) && s.includes("non-ZDR"));
  assert.deepEqual(validate({}), []);
  for (const patch of [{ status: "active" }, { training: true }, { privacyUnverified: false }, { pool: "opencode-go" }])
    assert.equal(validate(patch).length, 1);
});

function fixture(usdMonth) {
  const home = mkdtempSync(join(process.env.VIBESQUAD_HOME, "meter-"));
  const dir = join(home, "runner", "agents");
  mkdirSync(dir, { recursive: true });
  if (usdMonth !== undefined)
    writeFileSync(join(home, "profiles.json"), JSON.stringify({ providers: { budgets: { [pool]: { usdMonth } } } }));
  return { home, dir };
}

test("runner config, meta and owner config refuse before changing the model without a budget", async () => {
  const { dir } = fixture();
  const runner = new Runner({ dir, adapters: {} });
  const id = "rn-config";
  runner.store.append(id, "created", { provider: "opencode", model: go, cwd: ".", meta: {} });
  await assert.rejects(runner.setConfig(id, { model }), { reason: "xai-no-budget" });
  await assert.rejects(runner.updateMeta(id, { model }), { reason: "xai-no-budget" });
  assert.equal(runner.status(id).model, go);
  let forwarded = false;
  const result = await handleRunnerApi({ url: "/__vibesquad/runner/agents/rn-config/config", method: "POST" }, {}, {
    caller: { kind: "owner" }, readBody: async () => ({ model }), sendJson: (_, status, body) => ({ status, body }),
    backend: { setAgentConfig() { forwarded = true; } },
  });
  assert.equal(result.status, 403);
  assert.match(result.body.error, /xai-no-budget/);
  assert.equal(forwarded, false);
});

test("runner refuses unpriced metered config, meta and resume before any spend", async () => {
  const { home, dir } = fixture(10);
  const runner = new Runner({ dir, adapters: {} });
  const id = "rn-unpriced";
  const unpriced = "xai/grok-4.30";
  const reason = "xai-model-unpriced";
  runner.store.append(id, "created", { provider: "opencode", model: go, cwd: ".", meta: {} });
  await assert.rejects(runner.setConfig(id, { model: unpriced }), { reason });
  await assert.rejects(runner.updateMeta(id, { model: unpriced }), { reason });
  assert.equal(runner.status(id).model, go);
  runner.store.append(id, "meta", { patch: { model: unpriced } });
  runner.store.append(id, "parked", { sessionId: "fixture" });
  await assert.rejects(runner.resume(id), { reason });
  assert.equal(runner.live.size, 0);
  assert.equal(await checkPoolBudget(pool, home, model + "/high"), "");
  assert.equal(await monthlyPoolSpend(home, pool), 0);
});

test("runner permits unarchive but refuses resume against the effective model at 100%", async () => {
  const { dir } = fixture(1);
  const runner = new Runner({ dir, adapters: {} });
  const id = "rn-resume";
  runner.store.append(id, "created", { provider: "opencode", model: go, cwd: ".", meta: {} });
  await runner.setConfig(id, { model });
  runner.store.append(id, "session", { sessionId: "fixture", model });
  runner.store.append(id, "turn_done", { costUsd: 1 });
  runner.store.append(id, "parked", { sessionId: "fixture" });
  await assert.rejects(runner.resume(id), { reason: "xai-budget-exhausted" });
  runner.store.append(id, "archive", {});
  assert.ok(runner.status(id).archivedAt);
  await runner.unarchive(id);
  assert.ok(!runner.status(id).archivedAt);
  await assert.rejects(runner.resume(id), { reason: "xai-budget-exhausted" });
  assert.equal(runner.live.size, 0);
});

test("later priced turns cannot erase interrupted spend or an unmatched start after a restart", async () => {
  for (const interrupted of [true, false]) {
    const { home, dir } = fixture(10);
    const runner = new Runner({ dir, adapters: {} });
    const append = (type, data) => runner.store.append("rn-restart", type, data);
    append("created", { provider: "opencode", model, cwd: ".", meta: {} });
    for (let i = 1; i <= 3; i++) {
      append("meter_start", { meterId: String(i) });
      if (interrupted) append("meter_interrupted", { meterId: String(i), costUsd: i / 100 });
    }
    append("session", { model, sessionId: "new" });
    append("meter_start", { meterId: "4" });
    append("turn_done", { meterId: "4", costUsd: 0.002, costEstimated: true });
    await assert.rejects(monthlyPoolSpend(home, pool), { code: "UNPRICED_TURN" });
    await assert.rejects(checkPoolBudget(pool, home, model), { reason: "xai-spend-unknown" });
  }
});

test("unpriced turns fail closed both live and after ledger archival", async () => {
  const { home, dir } = fixture(10);
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const events = [{ type: "created", provider: "opencode", model }, { type: "turn_done", costUsd: 0 }];
  const write = () => writeFileSync(join(dir, "fixture.jsonl"), events.map(e => JSON.stringify({ ts: now, ...e }) + "\n").join(""));
  write();
  assert.equal(await checkPoolBudget(pool, home), "");
  events.push({ type: "turn_done" });
  write();
  await assert.rejects(checkPoolBudget(pool, home), { reason: "xai-spend-unknown" });
  const archived = fixture(10);
  const [row] = buildLedgerSnapshot([], [{ day, provider: "opencode", model, turns: 2, unpricedTurns: 1, costUsd: 0, inputTokens: 0, outputTokens: 0 }]);
  assert.equal(row.byPool[pool].unpricedTurns, 1);
  writeFileSync(join(archived.home, "runner", "usage-ledger.jsonl"), JSON.stringify(row) + "\n");
  await assert.rejects(checkPoolBudget(pool, archived.home), { reason: "xai-spend-unknown" });
  await assert.rejects(checkPoolBudget(pool, fixture(1e308).home), { reason: "xai-no-budget" });
});

test("a proven guest adapter cannot start a metered seat without a budget", async () => {
  const providers = { opencode: { cli: "fake", models: [{ id: model, family: "grok", status: "trial" }],
    oneShotGuest: { kind: "cli", args: ["{model}"] },
    oneShotToolsOff: { probedAt: "2026-12-13", transcriptRef: "test/fixture" },
  } };
  let launched = false;
  const result = await runGuestSeat({ provider: "opencode", model }, {
    prompt: "hello", capOpts: { providers, useDiskCaps: false }, baseHome: fixture().home,
    spawnImpl() { launched = true; throw new Error("unexpected launch"); },
  });
  assert.match(result.error, /xai-no-budget/);
  assert.equal(launched, false);
});

test("a resumed ACP process starts its own estimated total", async () => {
  const { home, dir } = fixture(1);
  const runner = new Runner({ dir, adapters: {} });
  const id = "rn-estimates";
  runner.store.append(id, "created", { provider: "opencode", model, cwd: ".", meta: {} });
  for (const suffix of ["[high]", "/high", "-high"]) {
    runner.store.append(id, "session", { sessionId: "same", model: model + suffix });
    runner.store.append(id, "turn_done", { costUsd: 0.25, costEstimated: true });
    runner.store.append(id, "turn_done", { costUsd: 0.5, costEstimated: true });
  }
  assert.equal(await monthlyPoolSpend(home, pool), 1.5);
  await assert.rejects(checkPoolBudget(pool, home), { reason: "xai-budget-exhausted" });
});
