// qwen-llama-pool-caps (@mod PLAN_MODEL_AGNOSTIC_1211, B6 deferred L1/#1/#2): a Qwen / Llama run caps its own pool
// (opencode-qwen / opencode-llama), never the DeepSeek key; a pinned run sees the pool's cap; Qwen / Llama get a same-family
// cross-line fallback on their lineage-strict pool, under the idea-2217 invariants.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadPoolCapRegistry } from "./helpers/pool-cap-registry.mjs";

const { GROK_SUB_POOL, OPENCODE_GO_POOL, crossLineProviderOf, poolOfRun } = await loadPoolCapRegistry();
const { capFamilyOf, capProviderOnUpstreamExit } = await import("../server/backend/runner-backend.mjs");
const { DEEPSEEK_CHEAP_MODEL, DEEPSEEK_TOP_MODEL, LLAMA_LOCAL_MODEL, LLAMA_MID_MODEL, QWEN_LOCAL_MODEL, QWEN_MID_MODEL } = await import("../server/model-ids.mjs");
const { isProviderOverQuota, readCappedProviders, setProviderCapped, spawnFamily } = await import("../server/provider-failover.mjs");
const { crossLineVerdict, reviewFamilyOf } = await import("../server/review-writer.mjs");
const { resolveRoute } = await import("../server/role-route.mjs");
const { cappedFamilies, roleSpawnProfile } = await import("../server/spawn-route.mjs");

const POOLS = [
  { family: "qwen", pool: "opencode-qwen", mid: QWEN_MID_MODEL, local: QWEN_LOCAL_MODEL, midLine: "plus" },
  { family: "llama", pool: "opencode-llama", mid: LLAMA_MID_MODEL, local: LLAMA_LOCAL_MODEL, midLine: "maverick" },
];
const CHAIN_CAPS = ["antigravity-cli", "claude", "agy-claude", "opencode", "codex", OPENCODE_GO_POOL, GROK_SUB_POOL];
const exhausted = (id) => ({ id, status: "exhausted", usedPct: 100 });

test("#1 spawnFamily / capFamilyOf: opencode + a Qwen / Llama id is its pool; DeepSeek, bare and agy-claude unchanged", () => {
  for (const { pool, mid, local } of POOLS) {
    for (const m of [mid, local, `openrouter/${mid}`]) {
      assert.equal(spawnFamily("opencode", m), pool, m);
      assert.equal(capFamilyOf({ provider: "opencode", model: m }), pool, m);
      assert.equal(poolOfRun("opencode", m), pool, m);
    }
    assert.equal(spawnFamily(`opencode/${mid}`), pool, "a provider/model string carries the model");
    assert.equal(poolOfRun("antigravity-cli", mid), "", "only the pool's own runner");
    assert.equal(poolOfRun(pool, mid), "", "a pool id is not a runner");
  }
  for (const m of [DEEPSEEK_TOP_MODEL, DEEPSEEK_CHEAP_MODEL, "", "ollama/mistral:7b", "gpt-6", "claude-opus-5-5"]) {
    assert.equal(spawnFamily("opencode", m), "opencode", `opencode + ${m || "(bare)"} stays the DeepSeek key`);
  }
  assert.equal(spawnFamily("antigravity-cli", "claude-opus-5-5"), "agy-claude");
  assert.equal(spawnFamily("antigravity-cli", "gemini-4-neon"), "antigravity-cli");
  assert.equal(spawnFamily("claude", "claude-sonnet-5-5"), "claude");
});

test("#1 an upstream failure on a Qwen / Llama run writes the pool's cap key; DeepSeek's run writes opencode", () => {
  const e = { type: "exit", upstream: true, error: "Internal error: Internal service failure" };
  for (const { pool, mid } of POOLS) {
    const wrote = [];
    // The stub's doc has no entry for the key (as a fresh real write would carry this exit's own reason / resetsAt), so
    // capProviderOnUpstreamExit does not read it as "a longer cap won the race".
    const cap = (provider) => {
      wrote.push(provider);
      return {};
    };
    const out = capProviderOnUpstreamExit(capFamilyOf({ provider: "opencode", model: mid }), e, { cap, readCaps: () => ({}), log() {}, now: 1 });
    assert.equal(out?.kind, "upstream");
    assert.deepEqual(wrote, [pool]);
  }
  const wrote = [];
  capProviderOnUpstreamExit(capFamilyOf({ provider: "opencode", model: DEEPSEEK_TOP_MODEL }), e, {
    cap: (p) => (wrote.push(p), {}),
    readCaps: () => ({}),
    log() {},
    now: 1,
  });
  assert.deepEqual(wrote, ["opencode"]);
});

test("independence: a DeepSeek cap and a Qwen / Llama cap never stop each other (disk caps, usage list, pins)", () => {
  const capPath = join(mkdtempSync(join(tmpdir(), "pool-caps-")), "capped-providers.json");
  const disk = { cappedProvidersPath: capPath, useDiskCaps: true };
  for (const { pool, mid } of POOLS) {
    for (const [capKey, stops, free] of [
      [pool, pool, "opencode"],
      ["opencode", "opencode", pool],
      ["deepseek", "opencode", pool],
    ]) {
      setProviderCapped(capKey, true, { cappedProvidersPath: capPath, reason: "test" });
      assert.ok(readCappedProviders(disk)[capKey], `${capKey} written under its own key`);
      assert.equal(isProviderOverQuota(stops, [], 95, disk).overQuota, true, `${capKey} cap stops ${stops}`);
      assert.equal(isProviderOverQuota(free, [], 95, disk).overQuota, false, `${capKey} cap leaves ${free} free`);
      const usage = [exhausted(capKey)];
      const caps = cappedFamilies(usage, ["opencode"], { ignoreDiskCaps: true });
      assert.ok(caps.includes(stops) && !caps.includes(free), `cappedFamilies(${capKey}) = ${caps}`);
      // Pins: opencode + the pool's id vs opencode + DeepSeek's id.
      const qPin = resolveRoute({ role: "implement", explicit: { provider: "opencode", model: mid }, caps });
      const dPin = resolveRoute({ role: "implement", explicit: { provider: "opencode", model: DEEPSEEK_TOP_MODEL }, caps });
      assert.equal(qPin.provider, pool);
      assert.equal(dPin.provider, "opencode");
      assert.equal(qPin.capped, stops === pool, `${capKey}: pool pin capped iff the pool is`);
      assert.equal(dPin.capped, stops === "opencode", `${capKey}: DeepSeek pin capped iff opencode is`);
      setProviderCapped(capKey, false, { cappedProvidersPath: capPath });
    }
  }
});

test("#2 a pinned Qwen / Llama run sees its pool cap: a worker hops, a Review pin is refused, uncapped runs on opencode", () => {
  for (const { pool, mid } of POOLS) {
    const free = roleSpawnProfile("implement", { override: { provider: "opencode", model: mid }, caps: ["opencode"] });
    assert.equal(free.profile.provider, "opencode", "runner provider");
    assert.equal(free.profile.model, mid);
    assert.equal(free.profile.modeId, "build", "the pool takes the runner's role mode");
    assert.equal(free.route.provider, pool);
    assert.equal(free.explicitCapped, false, "a DeepSeek cap does not stop the pool pin");

    const hop = roleSpawnProfile("implement", { override: { provider: "opencode", model: mid }, caps: [pool] });
    assert.equal(hop.explicitCapped, true);
    assert.equal(hop.override.hopped, true, "the capped pool pin hops along the role chain (no respawn loop)");
    assert.notEqual(hop.route.provider, pool);
    assert.notEqual(hop.profile.model, mid);

    const pinnedReview = roleSpawnProfile("Review", { override: { provider: "opencode", model: mid }, caps: [pool] });
    assert.equal(pinnedReview.override.refused, true, "a Review pin never fails over");
    assert.equal(pinnedReview.route.capped, true);
    // The pool id itself as the pinned provider sees the same cap.
    assert.equal(resolveRoute({ role: "implement", explicit: { provider: pool, model: mid }, caps: [pool] }).capped, true);
  }
});

test("#3 crossLineProviderOf: provider routes unchanged; Qwen / Llama fall back to their lineage-strict pool", () => {
  assert.deepEqual(
    ["claude", "gemini", "deepseek", "codex", "qwen", "llama"].map(crossLineProviderOf),
    ["claude", "antigravity-cli", "opencode", "codex", "opencode-qwen", "opencode-llama"],
  );
  assert.equal(crossLineProviderOf("nope"), "");
  for (const { family, pool, mid } of POOLS) {
    assert.equal(reviewFamilyOf(pool, mid), family);
    // lineageStrict: another lineage's id on the pool is unknown, so it is never this family's reviewer.
    for (const m of ["claude-opus-5-5", "gemini-4-neon", DEEPSEEK_TOP_MODEL, "gpt-6"]) assert.equal(reviewFamilyOf(pool, m), "", `${pool} + ${m}`);
  }
});

test("#3 same-family fallback: Qwen / Llama work needs an explicit model once every Review-chain family is capped (idea-2217 invariants)", () => {
  for (const { family, pool, mid, local, midLine } of POOLS) {
    const lines = (models, records) => ({ [family]: { models, records, modelsKnown: true } });
    const review = (opts) => roleSpawnProfile("Review", { writerFamilies: [family], override: { provider: "opencode", model: mid }, ...opts });
    for (const stakes of ["normal", "mechanical", "tierA-security"]) {
      const auto = review({ override: null, stakes, crossLines: lines(["local"], [["local"]]), caps: CHAIN_CAPS });
      assert.ok(auto.reviewWaits, family);
    }

    // Cross: a local-written scope reviews on the hosted line, on the opencode runner, at normal and tierA.
    for (const stakes of [undefined, "tierA-invariant", "tierA-security"]) {
      const r = review({ stakes, crossLines: lines(["local"], [["local"]]), caps: CHAIN_CAPS });
      assert.equal(r.reviewWaits, undefined, `${family} ${stakes}`);
      assert.equal(r.profile.provider, "opencode");
      assert.equal(r.profile.model, mid);
      assert.deepEqual([r.route.provider, r.route.crossLine.mode, r.route.crossLine.reviewer], [pool, "cross", midLine]);
    }
    // A mid-written scope at normal stakes: the free local line is a cross review.
    const toLocal = review({ override: { provider: "opencode", model: local }, crossLines: lines([midLine], [[midLine]]), caps: CHAIN_CAPS });
    assert.deepEqual([toLocal.profile.model, toLocal.route.crossLine.mode], [local, "cross"]);

    // No tierA on the weakest line: a scope written on both lines at tierA self-reviews on the hosted line, never local.
    for (const stakes of ["tierA-invariant", "tierA-security"]) {
      const r = review({ stakes, crossLines: lines([midLine, "local"], [[midLine, "local"]]), caps: CHAIN_CAPS });
      assert.equal(r.profile.model, mid);
      assert.equal(r.route.crossLine.mode, "self");
      assert.equal(crossLineVerdict({ family, reviewerModel: local, stakes, writers: [family], writerModels: [], caps: CHAIN_CAPS }).reason, "tierA-no-local");
    }

    // Self only when each record alone covers every review line; disagreeing records wait.
    const covered = review({ crossLines: lines([midLine, "local"], [[midLine, "local"]]), caps: CHAIN_CAPS });
    assert.equal(covered.route.crossLine.mode, "self");
    const split = review({ crossLines: lines([midLine, "local"], [[midLine], ["local"]]), caps: CHAIN_CAPS });
    assert.ok(split.reviewWaits, "records that disagree wait");
    assert.match(split.reviewWaits.crossReason, /^ambiguous-scope/);

    // Labels never grant: a label-only line with no record self-reviews only when no line is free.
    const noRecord = { [family]: { models: [midLine, "local"], records: [], modelsKnown: true } };
    const v = crossLineVerdict({ family, reviewerModel: mid, writers: [family], writerModels: [midLine, "local"], records: [], writerModelsKnown: true, caps: CHAIN_CAPS });
    assert.equal(v.mode, "self", "every review line is in the labels: a binding self-review, never a cross grant");
    assert.ok(review({ crossLines: noRecord, caps: CHAIN_CAPS }).route.crossLine.mode === "self");

    // Waits: an uncapped chain family, the pool's own cap, an unresolved writer.
    for (const [why, opts] of [
      ["codex uncapped", { caps: ["antigravity-cli", "claude", "agy-claude"] }],
      ["gemini uncapped", { caps: ["claude", "agy-claude", "codex"] }],
      ["unreadable caps = uncapped", { caps: [] }],
    ]) {
      const r = review({ override: null, crossLines: lines(["local"], [["local"]]), ...opts });
      assert.ok(r.reviewWaits || r.route.provider !== pool, `${family}: ${why} never lands on the pool`);
      assert.equal(r.route?.crossLine, undefined, `${family}: ${why} no cross-line grant`);
    }
    const poolCapped = review({ crossLines: lines(["local"], [["local"]]), caps: [...CHAIN_CAPS, pool] });
    assert.ok(poolCapped.reviewWaits, "a capped pool waits");
    const unresolved = review({ writersUnresolved: true, crossLines: lines(["local"], [["local"]]), caps: CHAIN_CAPS });
    assert.ok(unresolved.reviewWaits, "an unresolved writer waits");

    // A pin onto the pool with another lineage's model is not this family's reviewer: no grant.
    const foreign = review({ crossLines: lines(["local"], [["local"]]), caps: CHAIN_CAPS, override: { provider: "opencode", model: DEEPSEEK_TOP_MODEL } });
    assert.ok(foreign.reviewWaits || !foreign.route.crossLine, "a DeepSeek pin is never a Qwen / Llama cross-line review");
  }
});
