// opencode-go G1 (@mod PLAN_OPENCODE_GO_1212): `opencode-go/<model>` ids on the opencode runner are their own pool and cap
// key; a Go cap never stops the direct DeepSeek key and the reverse; the review family is the model's own lineage; and
// providers.disabled=["claude"] also blocks `opencode-go/claude-*`.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BALANCE_ERROR_RE, capFamilyOf, capProviderOnUpstreamExit, providerFaultOf } from "../server/backend/runner-backend.mjs";
import { isProfileDisabled, isProviderOverQuota, normalizeProviderFamily, readCappedProviders, setProviderCapped, spawnFamily } from "../server/provider-failover.mjs";
import { RETIRED_MODEL_IDS } from "../server/model-ids.mjs";
import {
  automaticRung, DEFAULT_STAKES_LADDER, DEFAULT_TIER_LADDER, familyOfProviderModel, HOSTED_POOLS, lineageOfModel,
  modelRowOf, modelRows, OPENCODE_GO_POOL, OPENCODE_GO_PREFIX, poolOfRun, ROLE_PROVIDER_CHAINS, TIERS,
} from "../server/provider-registry.mjs";
import { REVIEW_CHAIN, reviewRuleFor } from "../server/review-rule.mjs";
import { reviewFamilyOf } from "../server/review-writer.mjs";
import { resolveRoute, ROLE_TABLE } from "../server/role-route.mjs";
import { cappedFamilies, roleSpawnProfile } from "../server/spawn-route.mjs";

const GO = OPENCODE_GO_POOL;
const FLASH = "opencode-go/deepseek-v4.1-flash";
const capPath = join(tmpdir(), "go-capped-providers.json");
const disk = { cappedProvidersPath: capPath, useDiskCaps: true };
const exhausted = (id) => ({ id, status: "exhausted", usedPct: 100 });
const otherPools = [...new Set([...Object.keys(DEFAULT_TIER_LADDER), ...HOSTED_POOLS.map(([pool]) => pool)])]
  .filter(pool => pool !== GO);

test("the promoted Go replacement owns the shared mid rung and reviews other families", () => {
  const model = Object.values(RETIRED_MODEL_IDS).find(id => id.startsWith(OPENCODE_GO_PREFIX));
  const row = modelRowOf(model);
  assert.equal(row.pool, GO);
  assert.equal(row.status, "active");
  assert.equal(DEFAULT_TIER_LADDER[GO].mid.model, model);
  assert.equal(DEFAULT_TIER_LADDER[GO].cheap.model, FLASH);
  for (const role of ["implement", "pre-check", "review"]) {
    const writerFamilies = role === "review" ? [modelRowOf(FLASH).family] : [];
    assert.ok(ROLE_PROVIDER_CHAINS[role].includes(GO), role);
    // Pre-check defaults to cheap. Exercise its mid fit through the supported tier option.
    const tier = role === "pre-check" ? "mid" : undefined;
    const { profile, route, reviewWaits } = roleSpawnProfile(role, { stakes: "normal", tier, caps: otherPools, writerFamilies });
    assert.equal(reviewWaits, undefined, role);
    assert.deepEqual([route.provider, route.tier, profile.model], [GO, "mid", model], role);
  }
  assert.ok(REVIEW_CHAIN.includes(GO));
  assert.ok(!reviewRuleFor(row.family).order.includes(GO));
  const sameFamily = roleSpawnProfile("review", {
    writerFamilies: [model], caps: otherPools,
  });
  assert.notEqual(sameFamily.route?.provider, GO);
  assert.ok(sameFamily.reviewWaits);
});

test("the three pin-only promotions never enter automatic ladders or Review", () => {
  const pins = modelRows().filter(row => row.pool === GO && row.source.includes("pin-only stopgap"));
  assert.equal(pins.length, 3);
  const automaticModels = [...Object.values(DEFAULT_STAKES_LADDER), ...Object.values(DEFAULT_TIER_LADDER)]
    .flatMap(pool => Object.values(pool).map(rung => rung.model));
  for (const row of pins) {
    assert.equal(row.status, "active", row.id);
    assert.deepEqual(row.bestRoles, [], row.id);
    assert.match(row.source, /GO_BAKEOFF_1213/);
    assert.ok(!automaticModels.includes(row.id), row.id);
    for (const role of Object.keys(ROLE_TABLE)) {
      assert.ok(TIERS.every(tier => !automaticRung(GO, tier, role, row.id)), `${row.id}/${role}`);
    }
    assert.ok(!reviewRuleFor([]).reviewers.includes(row.family), row.id);
    const review = roleSpawnProfile("review", { stakes: "normal", caps: otherPools, writerFamilies: [row.id] });
    assert.equal(review.reviewWaits, undefined, row.id);
    assert.equal(review.profile?.model, DEFAULT_TIER_LADDER[GO].mid.model, row.id);
    const pinned = roleSpawnProfile("implement", { override: { provider: row.provider, model: row.id } });
    assert.equal(pinned.profile?.model, row.id);
  }
});

test("automatic Tier A and coordinator routes exclude Go even when competing pools are disabled", () => {
  const disabled = new Set(otherPools);
  for (const role of Object.keys(ROLE_TABLE)) {
    const stakesList = role === "lead" || role === "brainstorm"
      ? ["normal", "mechanical", "tierA-security", "tierA-invariant"]
      : ["tierA-security", "tierA-invariant"];
    for (const stakes of stakesList) {
      for (const limits of [{}, { disabled }, { caps: otherPools }]) {
        const hit = resolveRoute({ role, stakes, ...limits });
        assert.ok(!hit.walk.includes(GO), `${role}/${stakes}`);
        assert.notEqual(hit.provider, GO, `${role}/${stakes}`);
        assert.ok(!hit.model?.startsWith(OPENCODE_GO_PREFIX), `${role}/${stakes}`);
      }
    }
  }
});

test("spawnFamily / poolOfRun / capFamilyOf of an opencode-go id = opencode-go; direct ids stay opencode", () => {
  for (const m of [FLASH, "opencode-go/claude-opus-5-5", "opencode-go/gpt-5.5", "opencode-go/qwen3-coder"]) {
    assert.equal(spawnFamily("opencode", m), GO, m);
    assert.equal(poolOfRun("opencode", m), GO, m);
    assert.equal(capFamilyOf({ provider: "opencode", model: m }), GO, m);
  }
  assert.equal(spawnFamily(`opencode/${FLASH}`), GO, "a provider/model string carries the model");
  assert.equal(spawnFamily(GO), GO, "the pool id itself");
  assert.equal(poolOfRun("antigravity-cli", FLASH), "", "only the runner's own pool");
  for (const m of ["deepseek/deepseek-v4-flash", "", "deepseek-v4-pro"]) assert.equal(spawnFamily("opencode", m), "opencode", m);
});

test("a Go upstream failure caps opencode-go only", () => {
  const e = { type: "exit", upstream: true, error: "Internal error: Internal service failure" };
  const wrote = [];
  const out = capProviderOnUpstreamExit(capFamilyOf({ provider: "opencode", model: FLASH }), e, { cap: (p) => (wrote.push(p), {}), readCaps: () => ({}), log() {}, now: 1 });
  assert.equal(out?.kind, "upstream");
  assert.deepEqual(wrote, [GO]);
});

test("a Go cap and a direct deepseek / opencode cap never stop each other (disk caps, usage list, pins)", () => {
  for (const [capKey, stops, free] of [
    [GO, GO, "opencode"],
    ["opencode", "opencode", GO],
    ["deepseek", "opencode", GO], // `vs cap set deepseek` keeps meaning the direct key
  ]) {
    setProviderCapped(capKey, true, { cappedProvidersPath: capPath, reason: "test" });
    assert.ok(readCappedProviders(disk)[capKey], `${capKey} written under its own key`);
    assert.equal(isProviderOverQuota(stops, [], 95, disk).overQuota, true, `${capKey} cap stops ${stops}`);
    assert.equal(isProviderOverQuota(free, [], 95, disk).overQuota, false, `${capKey} cap leaves ${free} free`);
    const caps = cappedFamilies([exhausted(capKey)], ["opencode"], { ignoreDiskCaps: true });
    assert.ok(caps.includes(stops) && !caps.includes(free), `cappedFamilies(${capKey}) = ${caps}`);
    const goPin = resolveRoute({ role: "implement", explicit: { provider: "opencode", model: FLASH }, caps });
    const dPin = resolveRoute({ role: "implement", explicit: { provider: "opencode", model: "deepseek/deepseek-v4-flash" }, caps });
    assert.equal(goPin.provider, GO);
    assert.equal(dPin.provider, "opencode");
    assert.equal(goPin.capped, stops === GO, `${capKey}: Go pin capped iff the Go pool is`);
    assert.equal(dPin.capped, stops === "opencode", `${capKey}: direct pin capped iff opencode is`);
    setProviderCapped(capKey, false, { cappedProvidersPath: capPath });
  }
});

test("review family = model lineage behind the prefix", () => {
  const cases = [
    ["opencode-go/deepseek-v4.1-flash", "deepseek"],
    ["opencode-go/claude-opus-5-5", "claude"],
    ["opencode-go/gpt-5.5", "codex"],
    ["opencode-go/gemini-3.8-flash", "gemini"],
  ];
  for (const [m, fam] of cases) {
    assert.equal(lineageOfModel(m), fam, m);
    assert.equal(familyOfProviderModel("opencode", m), fam, `opencode + ${m}`);
    assert.equal(familyOfProviderModel(GO, m), fam, `${GO} + ${m}`);
    assert.equal(reviewFamilyOf(m), fam, `reviewFamilyOf ${m}`);
  }
  assert.equal(familyOfProviderModel(GO, "opencode-go/mystery-1"), "", "an unknown id fails closed");
});

test("providers.disabled=[claude] blocks opencode-go/claude-*, not opencode-go/deepseek-*", () => {
  const opts = { disabledProviders: ["claude"] };
  assert.equal(isProfileDisabled({ provider: "opencode", model: "opencode-go/claude-opus-5-5" }, opts), true);
  assert.equal(isProfileDisabled({ provider: GO, model: "opencode-go/claude-sonnet-5-5" }, opts), true);
  assert.equal(isProfileDisabled({ provider: "opencode", model: FLASH }, opts), false);
  assert.equal(isProfileDisabled({ provider: "opencode", model: FLASH }, { disabledProviders: ["opencode-go"] }), true, "the pool itself can be disabled");
  assert.equal(normalizeProviderFamily(GO), GO);
});

// G1 r2: limit text. The quota detectors are scoped by the run's family; a Go run's limit text caps the Go pool only (workaround).
const FREE = "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.";
const capsOf = (provider, model, e) => {
  const wrote = [];
  const out = capProviderOnUpstreamExit(capFamilyOf({ provider, model }), e, { cap: (p) => (wrote.push(p), {}), readCaps: () => ({}), log() {}, now: 1 });
  return { out, wrote };
};
const errEv = (message) => ({ type: "error", message });

test("r2: Free-tier / Go limit strings on an opencode-go run cap opencode-go only, never claude / opencode / deepseek", () => {
  for (const msg of [FREE, "Go usage limit reached", "subscription_sharing_usage_limit_exceeded", "meter status: rate-limited", "HTTP 429 Too Many Requests", "OpenCode Go usage is unavailable: timeout"]) {
    for (const e of [errEv(msg), { type: "exit", error: msg, code: 1 }]) {
      const { out, wrote } = capsOf("opencode", FLASH, e);
      assert.equal(out?.kind, "quota", msg);
      assert.deepEqual(wrote, [GO], msg);
    }
  }
  assert.equal(providerFaultOf(errEv(FREE), { family: GO }).families.join(), GO);
});

test("r2: the same text on a direct deepseek run, a claude-less claude detector scope, and other families does not cap claude", () => {
  for (const [prov, model] of [["opencode", "deepseek/deepseek-v4-flash"], ["opencode", ""], ["antigravity-cli", "gemini-3.8-flash"]]) {
    const { wrote } = capsOf(prov, model, errEv(FREE));
    assert.deepEqual(wrote, [], `${prov}/${model}`);
    assert.equal(providerFaultOf(errEv(FREE), { family: spawnFamily(prov, model) })?.kind ?? null, null, `${prov}/${model} reads no quota fault`);
  }
  // 429 / rate-limited are Go-pool words only: no cap on a direct opencode run.
  assert.deepEqual(capsOf("opencode", "deepseek/deepseek-v4-flash", errEv("HTTP 429")).wrote, []);
});

test("r2: every existing claude case still caps claude on a claude run (and an unscoped read still sees it)", () => {
  for (const msg of ["You've hit your limit · resets 5pm (America/New_York)", "Claude usage limit reached. Your limit will reset in 2h.", "You have reached your 5-hour limit"]) {
    assert.equal(providerFaultOf(errEv(msg), { family: "claude" })?.families?.join(), "claude", msg);
    assert.equal(providerFaultOf(errEv(msg))?.families?.join(), "claude", `${msg} (no family)`);
    assert.ok(!(providerFaultOf(errEv(msg), { family: GO })?.families ?? []).includes("claude"), `${msg} on a Go run is not Claude's`);
    assert.equal(providerFaultOf(errEv(msg), { family: "opencode" }), null, `${msg} on a direct opencode run is not Claude's`);
  }
});

test("r2: 403 'OpenCode Go subscription required.' is a balance/entitlement fault, not a timed quota", () => {
  const msg = "403 OpenCode Go subscription required.";
  assert.ok(BALANCE_ERROR_RE.test(msg));
  const f = providerFaultOf(errEv(msg), { family: GO });
  assert.equal(f?.kind, "balance");
  assert.deepEqual(capsOf("opencode", FLASH, errEv(msg)).wrote, [GO]);
});
