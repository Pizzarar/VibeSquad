// opencode-go G1 (@mod PLAN_OPENCODE_GO_1212): `opencode-go/<model>` ids on the opencode runner are their own pool and cap
// key; a Go cap never stops the direct DeepSeek key and the reverse; the review family is the model's own lineage; and
// providers.disabled=["claude"] also blocks `opencode-go/claude-*`.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BALANCE_ERROR_RE, capFamilyOf, capProviderOnUpstreamExit, providerFaultOf } from "../server/backend/runner-backend.mjs";
import { isProfileDisabled, isProviderOverQuota, normalizeProviderFamily, readCappedProviders, setProviderCapped, spawnFamily } from "../server/provider-failover.mjs";
import { familyOfProviderModel, lineageOfModel, poolOfRun } from "../server/provider-registry.mjs";
import { reviewFamilyOf } from "../server/review-writer.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { cappedFamilies } from "../server/spawn-route.mjs";

const GO = "opencode-go";
const FLASH = "opencode-go/deepseek-v4.1-flash";
const tmp = join(homedir(), ".cache", "vs-test-tmp", "mod-go-pool");
mkdirSync(tmp, { recursive: true });
const capPath = join(tmp, "capped-providers.json");
const disk = { cappedProvidersPath: capPath, useDiskCaps: true };
const exhausted = (id) => ({ id, status: "exhausted", usedPct: 100 });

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
