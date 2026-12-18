// opencode-go G1 (@mod PLAN_OPENCODE_GO_1212): `opencode-go/<model>` ids on the opencode runner are their own pool and cap
// key; a Go cap never stops the direct DeepSeek key and the reverse; the review family is the model's own lineage; and
// providers.disabled=["claude"] also blocks `opencode-go/claude-*`.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BALANCE_ERROR_RE, RunnerBackend, capFamilyOf, capProviderOnUpstreamExit, providerFaultOf } from "../server/backend/runner-backend.mjs";
import { isProfileDisabled, isProviderOverQuota, normalizeProviderFamily, readCappedProviders, setProviderCapped, spawnFamily } from "../server/provider-failover.mjs";
import { RETIRED_MODEL_IDS } from "../server/model-ids.mjs";
import {
  automaticRung, rungModels, DEFAULT_TIER_LADDER, familyOfProviderModel, GROK_SUB_POOL, HOSTED_POOLS, lineageOfModel,
  modelRowOf, OPENCODE_GO_POOL, OPENCODE_GO_PREFIX, poolOfRun, ROLE_PROVIDER_CHAINS, TIERS,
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

const kimi = RETIRED_MODEL_IDS["opencode-go/kimi-k3"];
const mini = "opencode-go/minimax-m3";
const glm = "opencode-go/glm-5.3";
const glmFlash = "opencode-go/glm-5.3-flash";

test("Go mid uses capability scores for Implement and Pre-check, then independent lineages for Review", () => {
  const caps = otherPools;
  assert.deepEqual(rungModels(DEFAULT_TIER_LADDER[GO].mid).map(r => r.model), [kimi, glm, mini]);
  assert.deepEqual(rungModels(DEFAULT_TIER_LADDER[GO].cheap).map(r => r.model), [FLASH, glmFlash]);
  for (const [role, expected] of [["implement", kimi], ["pre-check", kimi], ["review", kimi]]) {
    assert.ok(ROLE_PROVIDER_CHAINS[role].includes(GO));
    const hit = roleSpawnProfile(role, { caps, tier: "mid" });
    assert.deepEqual([hit.route.provider, hit.profile.model, hit.route.spill.model], [GO, expected, expected]);
  }
  assert.deepEqual(REVIEW_CHAIN.filter(pool => [GO, "codex", GROK_SUB_POOL].includes(pool)), [GO, "codex", GROK_SUB_POOL]);
  for (const [writer, expected] of [[kimi, mini], [mini, kimi], [glm, kimi], [glmFlash, kimi]]) {
    const hit = roleSpawnProfile("review", { caps, writerFamilies: [writer] });
    assert.equal(hit.reviewWaits, undefined);
    assert.equal(hit.profile.model, expected);
    assert.ok(!hit.route.spill.exclusions[GO]);
  }
  assert.ok(!reviewRuleFor(["kimi", "minimax"]).order.includes(GO));
  assert.ok(roleSpawnProfile("review", { caps, writerFamilies: [kimi, mini] }).reviewWaits);
});

test("mechanical Planner cannot pin an Implement model from either shared tier", () => {
  for (const model of [glm, glmFlash]) {
    const explicit = { provider: GO, model };
    const stakes = "mechanical";
    assert.equal(resolveRoute({ role: "planner", stakes, explicit }).reason, "inactive-or-role-tier");
    assert.ok(roleSpawnProfile("Planner", { stakes, override: explicit }).refusal);
  }
  assert.ok(roleSpawnProfile("Implement", { stakes: "mechanical", override: { provider: GO, model: glm } }).refusal);
});

test("GLM is never eligible for review, even via pins, all-capped diagnostics or a stored rung", () => {
  for (const role of ["review", "ux-review"]) for (const model of [glm, glmFlash]) {
    assert.equal(modelRowOf(model).status, "active");
    assert.ok(TIERS.every(tier => !automaticRung(GO, tier, role, model)));
    for (const stakes of ["normal", "mechanical", "tierA-security", "tierA-invariant"]) {
      for (const caps of [[], otherPools, [...otherPools, GO]]) {
        const ladder = { ...DEFAULT_TIER_LADDER, [GO]: Object.fromEntries(TIERS.map(t => [t, { model }])) };
        for (const opts of [{}, { ladder }, { override: { provider: GO, model } }, { explicitModel: model }]) {
          const hit = roleSpawnProfile(role, { stakes, caps, ...opts });
          assert.notEqual(hit.profile?.model, model);
          assert.notEqual(hit.route?.model, model);
          if (opts.override || opts.explicitModel) assert.ok(hit.refusal);
        }
      }
    }
  }
});

test("automatic Tier A and coordinator routes exclude Go even when competing pools are disabled", () => {
  const disabled = new Set(otherPools);
  for (const role of Object.keys(ROLE_TABLE)) {
    const stakesList = role === "lead" || role === "brainstorm"
      ? ["normal", "mechanical", "tierA-security", "tierA-invariant"]
      : ["tierA-security", "tierA-invariant"];
    for (const stakes of stakesList) {
      for (const model of [kimi, mini, glm, glmFlash, FLASH]) {
        const explicit = { provider: GO, model };
        assert.equal(resolveRoute({ role, stakes, explicit }).provider, undefined);
        const hit = roleSpawnProfile(role, { stakes, override: explicit });
        assert.equal(hit.profile, null);
        assert.ok(hit.refusal);
      }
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

const REGION_ERROR = 'Internal error: This OpenCode Go model is hosted outside Europe and the United States. Turn on "Allow models hosted in China" to use it.';

test("Go region errors take precedence over upstream and balance faults and write no cap", () => {
  const message = `${REGION_ERROR} Insufficient Balance`;
  for (const e of [
    { type: "error", message },
    { type: "exit", upstream: true, error: message },
    { type: "exit", upstream: true, regionBlocked: true, error: "HTTP 503" },
  ]) {
    assert.deepEqual(providerFaultOf(e, { family: GO }), { kind: "region", msg: e.message ?? e.error });
    assert.equal(capProviderOnUpstreamExit(GO, e, { cap: () => assert.fail("region error wrote a cap") }), null);
  }
});

test("Go region exit stays terminal even with an old upstream flag", async () => {
  const backend = new RunnerBackend({ client: { request: async () => { throw new Error("unused"); } } });
  const agent = { id: "rn-go-region", provider: "opencode", model: "opencode-go/deepseek-v4-pro", status: "running", labels: {} };
  const events = [];
  backend.fetchAgent = async () => ({ agent });
  backend.emitEvent = event => events.push(event);
  backend.refreshLaneWhosHere = async () => {};
  backend.capOnProviderError = async () => assert.fail("region error entered the error-event cap path");
  for (const [seq, event] of [
    { type: "status", status: "running" },
    { type: "error", message: REGION_ERROR },
    { type: "exit", code: 1, upstream: true, error: REGION_ERROR },
  ].entries()) await backend.handleLogEvent({ id: agent.id, event: { ...event, seq } });
  assert.equal(events.find(event => event.kind === "turn_ended")?.outcome.error.message, REGION_ERROR);
  assert.ok(!events.some(event => event.kind === "upstream_exit"));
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
    const goPin = resolveRoute({ role: "implement", stakes: "mechanical", explicit: { provider: "opencode", model: FLASH }, caps });
    const dPin = resolveRoute({ role: "implement", explicit: { provider: "opencode", model: "deepseek/test-model" }, caps });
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
  for (const msg of [FREE, "Go usage limit reached", "subscription_sharing_usage_limit_exceeded", "OpenCode Go usage is unavailable: timeout"]) {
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
  for (const msg of ["meter status: rate-limited", "HTTP 429 Too Many Requests", "OpenCode Go usage is unavailable: HTTP 429"]) {
    assert.equal(providerFaultOf(errEv(msg), { family: GO }).kind, "transient-rate-limit");
    assert.deepEqual(capsOf("opencode", FLASH, { type: "exit", upstream: true, error: msg }).wrote, []);
  }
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
