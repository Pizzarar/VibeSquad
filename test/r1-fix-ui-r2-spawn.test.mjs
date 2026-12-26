import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";
import { runnerProviderOf } from "../server/spawn-route.mjs";
// R1 fix UI r2: the request a New Agent / Add Buddy role row sends (src/roleSpawn.ts) resolves through the spawn hook
// (in-process, like spawn-route-hook.test.mjs) to the expected provider/model, with no legacy-name route.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ROUTE_LABEL, createPlugin } from "../server/hooks/agent-duties.ts";
import { ROLE_TABLE } from "../server/role-route.mjs";
import { routeOverrideLabel } from "../server/route-override.mjs";
import { DEFAULT_TIER_LADDER } from "../server/stakes-ladder.mjs";
import { spawnEnvFor } from "../src/spawn-env.ts";
import { STAKES_CHOICES, TIER_PROVIDER_ORDER, buildRoleSpawn, ladderPick, landingPick, overrideGroups, overrideValue, parseOverrideValue, selectedOverride, spawnLabelsWithRoute, walkOrder } from "../src/roleSpawn.ts";
import { TIER_PROVIDER_CHAINS } from "../server/provider-failover.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

const ISOLATED = join(tmpdir(), `vs-r1fixui2-missing-${process.pid}`);
process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
const KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
process.env.VIBESQUAD_HOME = ISOLATED;
process.env.VIBESQUAD_PROFILES_PATH = join(ISOLATED, "profiles.json");
process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(ISOLATED, "capped.json");
const CWD = "/projects/VibeSquad/.worktrees/r1fixui2";

const withEnv = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-r1fixui2-"));
  const home = join(dir, ".vibesquad");
  mkdirSync(home, { recursive: true });
  const teams = join(home, "teams.json");
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  writeFileSync(join(home, "profiles.json"), JSON.stringify({ profiles: USER_PROFILES }));
  const prev = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { VIBESQUAD_HOME: home, VIBESQUAD_TEAMS_FILE: teams, VIBESQUAD_PROFILES_PATH: join(home, "profiles.json"), VIBESQUAD_CAPPED_PROVIDERS_PATH: join(home, "capped.json") });
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
};

function harness() {
  const before = new Map();
  const server = { before: (n, f) => (before.set(n, f), () => before.delete(n)), on: () => () => {} };
  const stop = createPlugin({ startWatcher: false, setLabels: async () => {}, archiveAgent: async () => {}, applyAgentSettings: async () => {}, refuseAgent: async () => {} })(server);
  // What spawnTeamAgent sends to the runner: config {provider, model?, cwd, title} + labels (src/TeamActions.tsx).
  const spawn = async (req, base = {}) => {
    const labels = { team: "vibesquad", lane: "vibesquad", role: "worker", profile: req.profile, ...base, ...req.labels };
    const config = { cwd: CWD, provider: req.provider, ...(req.model ? { model: req.model } : {}) };
    if (/review/i.test(req.profile)) labels.writer = "glm";
    return inspectSpawn(routingFixture(before.get("agent.create")), { config, labels });
  };
  // Paseo: the hook gets only {config, env} (no labels). env = spawnEnvFor(labels), exactly what src/paseo.ts sends.
  const spawnEnvOnly = async (req, base = {}) => {
    const labels = { team: "vibesquad", lane: "vibesquad", role: "worker", profile: req.profile, ...base, ...req.labels };
    const config = { cwd: CWD, provider: req.provider, ...(req.model ? { model: req.model } : {}) };
    const env = { ...spawnEnvFor(labels), VS_LANE: "vibesquad", VS_TEAM: "vibesquad" };
    if (/review/i.test(req.profile)) env.VS_WRITER_FAMILY = "glm";
    return inspectSpawn(routingFixture(before.get("agent.create")), { config, env });
  };
  // idea-3382: the same request from a verified non-owner caller (runner-backend reviewCaller).
  const spawnAs = async (caller, req, base = {}) => {
    const labels = { team: "vibesquad", lane: "vibesquad", role: "worker", profile: req.profile, ...base, ...req.labels };
    const config = { cwd: CWD, provider: req.provider, ...(req.model ? { model: req.model } : {}) };
    if (/review/i.test(req.profile)) labels.writer = "glm";
    return inspectSpawn(routingFixture(before.get("agent.create"), caller), { config, labels });
  };
  return { stop, spawn, spawnEnvOnly, spawnAs };
}

const ROLES = Object.fromEntries(Object.entries(ROLE_TABLE).map(([k, r]) => [k, { name: r.name, tier: r.tier, providers: r.providers ?? [] }]));
const SEAT = (key) => (key === "lead" || key === "brainstorm" ? { role: key } : {}); // the modal's SEAT value follows the role row
const roleOf = (key) => ROLES[key];
const send = (roleKey, o = {}) => buildRoleSpawn({ roleKey, role: roleOf(roleKey), ladder: DEFAULT_TIER_LADDER, ...o });
const metric = (out) => String(out.labels?.[ROUTE_LABEL] ?? "");

async function assertModelOverride(spawn, key, provider, model, stakes = "normal") {
  const override = { provider, model };
  const out = await spawn(send(key, { stakes, override }), SEAT(key));
  assert.deepEqual([out.config.provider, out.config.model], [runnerProviderOf(provider), model], `${key} ${provider}|${model} at ${stakes}`);
}

test("role rows send the role key, no model, stakes label; no override label", () => {
  const r = send("implement");
  assert.equal(r.profile, "implement");
  assert.equal(r.model, undefined);
  assert.deepEqual(r.labels, { stakes: "normal" });
  const t = send("review", { stakes: "tierA-security" });
  assert.deepEqual(t.labels, { stakes: "tierA-security", "vs.profile-derived": "provider" });
});

test("role: every role row routes by ladder through the hook (no legacy-name, profile label = the role)", withEnv(async () => {
  const h = harness();
  try {
    for (const key of Object.keys(ROLES)) {
      for (const stakes of STAKES_CHOICES) {
        const out = await h.spawn(send(key, { stakes }), SEAT(key));
        const at = `${key} ${stakes}: ${metric(out)}`;
        assert.doesNotMatch(metric(out), /legacy-name/, at);
        assert.equal(out.labels.profile, key === "lead" || key === "brainstorm" ? key : ROLES[key].name, at); // server labels lead/brainstorm lowercase
        // the model the badge predicts (first provider x tier for stakes) is the model that lands
        const want = ladderPick(ROLES[key], DEFAULT_TIER_LADDER, stakes, key);
        assert.equal(out.config.provider, runnerProviderOf(want.provider), at);
        assert.equal(out.config.model, want.model, at);
      }
    }
  } finally {
    h.stop?.();
  }
}));

test("role+stakes: Implement tierA-invariant lands on Neon, mechanical on the cheap rung", withEnv(async () => {
  const h = harness();
  try {
    const top = await h.spawn(send("implement", { stakes: "tierA-invariant" }));
    assert.deepEqual([top.config.provider, top.config.model], ["antigravity-cli", "gemini-4-neon"]);
    assert.match(metric(top), /reason=ladder tier=top role=implement/);
    // Hydrogen leads the cheap Implement walk.
    const cheapReq = send("implement", { stakes: "mechanical" });
    assert.equal(cheapReq.provider, "antigravity-cli");
    const cheap = await h.spawn(cheapReq);
    assert.deepEqual([cheap.config.provider, cheap.config.model], ["antigravity-cli", DEFAULT_TIER_LADDER["antigravity-cli"].cheap.model]);
  } finally {
    h.stop?.();
  }
}));

test("A2 parity: src/roleSpawn.ts TIER_PROVIDER_ORDER mirrors server TIER_PROVIDER_CHAINS; walkOrder only re-orders forced tiers", () => {
  assert.deepEqual(TIER_PROVIDER_ORDER, Object.fromEntries(Object.entries(TIER_PROVIDER_CHAINS).map(([k, v]) => [k, [...v]])));
  const impl = ROLES.implement;
  assert.deepEqual(walkOrder(impl, "mechanical"), ["opencode-go", "antigravity-cli", "claude", "codex"]);
  for (const s of ["normal", "tierA-invariant", "tierA-security"]) assert.deepEqual(walkOrder(impl, s), [...impl.providers], s);
  // pre-check runs cheap by default, but only forced stakes re-order (as resolveRoute does).
  assert.deepEqual(walkOrder(ROLES["pre-check"], "normal"), [...ROLES["pre-check"].providers]);
});

test("role+override: model and provider overrides land as picked (not reverted), reason=override, label shape = spawn_worker's", withEnv(async () => {
  const h = harness();
  try {
    // The audit case: badge said Opus, agent used to run Sonnet.
    const opus = send("implement", { override: { provider: "claude", model: "claude-opus-5-5" } });
    assert.equal(opus.labels["vs.route-override"], routeOverrideLabel({ provider: "claude", model: "claude-opus-5-5" }));
    const o = await h.spawn(opus);
    assert.deepEqual([o.config.provider, o.config.model], ["claude", "claude-opus-5-5"]);
    assert.match(metric(o), /reason=override/);
    assert.doesNotMatch(metric(o), /legacy-name/);
    const model = opus.model;
    for (const key of ["review", "ux-review"]) {
      // idea-3382: the owner's own pin (this harness: the owner UI caller with a reason) is authorized at normal stakes.
      await assertModelOverride(h.spawn, key, opus.provider, model);
      await assertModelOverride(h.spawn, key, opus.provider, model, "tierA-invariant");
      // A worker caller with no owner/Overlord grant is still refused before any route is picked.
      await assert.rejects(() => h.spawnAs({ kind: "agent", id: "rn-w", role: "worker", team: "vibesquad", lane: "vibesquad" },
        send(key, { override: { provider: opus.provider, model } })), { code: "REVIEW_OVERRIDE_UNAUTHORIZED" });
    }
    // Every model offered at normal stakes, plus the provider-only top rung.
    for (const [key, role] of Object.entries(ROLES)) {
      for (const g of overrideGroups(role, DEFAULT_TIER_LADDER, "normal", key)) {
        for (const m of g.models) {
          await assertModelOverride(h.spawn, key, g.provider, m);
        }
        if (!DEFAULT_TIER_LADDER[g.provider].top) continue;
        // The modal's SEAT follows the role row (12-22: a Lead row seated as a worker would keep Opus 5.5, r3 H3).
        const rung = await h.spawn(send(key, { stakes: "tierA-invariant", override: { provider: g.provider } }), SEAT(key));
        assert.equal(rung.config.provider, runnerProviderOf(g.provider), `${key} ${g.provider} rung`);
        const expected = landingPick(role, DEFAULT_TIER_LADDER, "tierA-invariant", { roleKey: key, override: { provider: g.provider } });
        assert.equal(rung.config.model, expected.model, `${key} ${g.provider} rung model`);
      }
    }
    // Non-Claude workers, Buddies and Leads are startable again.
    for (const key of ["review", "brainstorm", "lead"]) {
      const out = await h.spawn(send(key, { override: { provider: "antigravity-cli" } }), SEAT(key));
      assert.equal(out.config.provider, "antigravity-cli", key);
    }
  } finally {
    h.stop?.();
  }
}));

test("legacy saved pick keeps the pinned-profile path (legacy-name), unchanged", withEnv(async () => {
  const h = harness();
  try {
    // src/TeamActions.tsx: a legacy row sends profile=<old name> and its pinned model, no stakes/override labels.
    const out = await h.spawn({ profile: "Implement - Sonnet", provider: "claude", model: "claude-sonnet-5-5", labels: {} });
    assert.match(metric(out), /legacy-name/);
    assert.equal(out.config.model, "claude-sonnet-5-5");
  } finally {
    h.stop?.();
  }
}));

test("override value round-trip and badge pick helper", () => {
  for (const v of ["", "claude", "claude|claude-opus-5-5"]) assert.equal(overrideValue(parseOverrideValue(v)), v);
  assert.deepEqual(ladderPick(ROLES.review, DEFAULT_TIER_LADDER, "tierA-invariant").provider, ROLES.review.providers[0]);
});

test("src wiring: ROLE/SEAT labels, role key as profile, saved-default-missing note", () => {
  const ta = readFileSync(resolve(import.meta.dirname, "..", "src", "TeamActions.tsx"), "utf8");
  assert.ok(ta.includes('<Field label="ROLE">') && ta.includes('<Field label="SEAT">'));
  assert.ok(!ta.includes('<Field label="PROFILE">') && !ta.includes("BRAINSTORM PROFILE"));
  assert.ok(ta.includes('data-testid="saved-default-missing"') && ta.includes('data-testid="stakes-select"'));
  assert.ok(ta.includes("roleSpawn ? roleSpawn.profile : profile.name"));
});

test("spawnEnvFor carries stakes + route override as VS_STAKES / VS_ROUTE_OVERRIDE (same value as the label)", () => {
  const r = send("review", { stakes: "tierA-security", override: { provider: "claude", model: "claude-opus-5-5" } });
  const env = spawnEnvFor({ role: "worker", profile: r.profile, ...r.labels });
  assert.equal(env.VS_STAKES, "tierA-security");
  assert.equal(env.VS_ROUTE_OVERRIDE, r.labels["vs.route-override"]);
  assert.equal(env.VS_PROFILE, "review");
  assert.equal(spawnEnvFor({ role: "worker", profile: "Implement - Sonnet" }).VS_STAKES, undefined);
  assert.equal(spawnEnvFor({ role: "worker" }).VS_ROUTE_OVERRIDE, undefined);
});

test("Paseo shape (config + env only, no labels): role, role+stakes, role+override (incl. non-Claude), legacy pick", withEnv(async () => {
  const h = harness();
  try {
    const role = await h.spawnEnvOnly(send("implement"));
    assert.deepEqual([role.config.provider, role.config.model], ["antigravity-cli", "gemini-helium-high"]);

    const top = await h.spawnEnvOnly(send("implement", { stakes: "tierA-invariant" }));
    assert.deepEqual([top.config.provider, top.config.model], ["antigravity-cli", "gemini-4-neon"]);
    const cheap = await h.spawnEnvOnly(send("implement", { stakes: "mechanical" }));
    assert.deepEqual([cheap.config.provider, cheap.config.model], ["antigravity-cli", DEFAULT_TIER_LADDER["antigravity-cli"].cheap.model]); // A2

    // Override survives (model, then provider ladder model under stakes, then non-Claude providers).
    const opus = await h.spawnEnvOnly(send("implement", { override: { provider: "claude", model: "claude-opus-5-5" } }));
    assert.deepEqual([opus.config.provider, opus.config.model], ["claude", "claude-opus-5-5"]);
    for (const [key, role2] of Object.entries(ROLES)) {
      for (const g of overrideGroups(role2, DEFAULT_TIER_LADDER, "normal", key)) {
        if (g.models.length) await assertModelOverride(h.spawnEnvOnly, key, g.provider, g.models[0]);
        if (!DEFAULT_TIER_LADDER[g.provider].top) continue;
        const rung = await h.spawnEnvOnly(send(key, { stakes: "tierA-invariant", override: { provider: g.provider } }), SEAT(key));
        const expected = landingPick(role2, DEFAULT_TIER_LADDER, "tierA-invariant", { roleKey: key, override: { provider: g.provider } });
        assert.deepEqual([rung.config.provider, rung.config.model], [runnerProviderOf(expected.provider), expected.model], `${key} ${g.provider} rung`);
      }
    }
    const gem = await h.spawnEnvOnly(send("review", { override: { provider: "antigravity-cli" } }));
    assert.equal(gem.config.provider, "antigravity-cli");

    // Work Order's shared pool is selectable only at mechanical stakes.
    const key = "work-order";
    const pool = "opencode-go";
    const groupsAt = (stakes) => overrideGroups(roleOf(key), DEFAULT_TIER_LADDER, stakes, key);
    const go = groupsAt("mechanical").find(({ provider }) => provider === pool);
    assert.ok(go?.providerOnly);
    assert.ok(go.models.length);
    const model = go.models[0];
    for (const spawn of [h.spawn, h.spawnEnvOnly]) {
      await assertModelOverride(spawn, key, pool, model, "mechanical");
      const out = await spawn(send(key, { stakes: "mechanical", override: { provider: pool } }));
      assert.deepEqual([out.config.provider, out.config.model], [runnerProviderOf(pool), model]);
    }
    for (const stakes of ["normal", "tierA-invariant"]) {
      const groups = groupsAt(stakes);
      assert.ok(!groups.some(({ provider }) => provider === pool));
      assert.equal(selectedOverride(pool, groups), null);
      assert.equal(selectedOverride(overrideValue({ provider: pool, model }), groups), null);
    }

    // Legacy saved pick: profile=<old name> + pinned model, no stakes/override env.
    const legacyReq = { profile: "Implement - Sonnet", provider: "claude", model: "claude-sonnet-5-5", labels: {} };
    const legacy = await h.spawnEnvOnly(legacyReq);
    assert.deepEqual([legacy.config.provider, legacy.config.model], ["claude", "claude-sonnet-5-5"]);
    // The pinned legacy profile still wins over a stakes env a role row would have sent (today's behaviour).
    const pinned = await h.spawnEnvOnly({ ...legacyReq, labels: { stakes: "tierA-invariant" } });
    assert.equal(pinned.config.provider, "claude");
  } finally {
    h.stop?.();
  }
}));

test("R31 round 3 wiring: search keyword, badge ink, Add Buddy badges, New Agent labels preview, provider display names", () => {
  const rd = (f) => readFileSync(resolve(import.meta.dirname, "..", "src", f), "utf8");
  assert.match(rd("prefs.ts"), /key: "newAgent\.profile"[^\n]*keywords: \["profile"\]/);
  assert.match(rd("boring.css"), /html\[data-vibe="boring"\] \.def-badge\.def-badge \{ color: var\(--text-1\) !important; background: var\(--surface-2\);/);
  const ta = rd("TeamActions.tsx");
  assert.ok(ta.includes('data-testid="add-buddy-badges"'));
  assert.ok(ta.includes("spawnLabelsWithRoute(baseLabels, roleSpawn, profile.model)"));
  assert.match(ta, /spawnLabelsWithRoute\([\s\S]*?role:\s*"brainstorm"[\s\S]*?roleSpawn,\s*profile\.model/);
  assert.ok(ta.includes("label={providerName(g.provider)}") && ta.includes("{providerName(g.provider)} · ladder model"));
  assert.ok(ta.includes("<option value={g.provider}>") && ta.includes("`${g.provider}|${m}`"));
});

test("spawnLabelsWithRoute: merges role-row labels or marks profile-derived model without mutating baseLabels", () => {
  const base = { team: "vibesquad", lane: "solid", role: "worker", profile: "implement" };
  const roleReq = send("implement", { stakes: "tierA-invariant", override: { provider: "claude", model: "claude-opus-5-5" } });
  const fromRole = spawnLabelsWithRoute(base, roleReq, "legacy-model");
  assert.deepEqual(fromRole, {
    ...base,
    stakes: "tierA-invariant",
    "vs.route-override": routeOverrideLabel({ provider: "claude", model: "claude-opus-5-5" }),
  });
  assert.equal("vs.profile-derived" in fromRole, false);

  const reviewReq = send("review", { stakes: "tierA-security" });
  const fromReview = spawnLabelsWithRoute(base, reviewReq, "legacy-model");
  assert.equal(fromReview["vs.profile-derived"], "provider");

  const fromProfile = spawnLabelsWithRoute(base, null, "claude-sonnet-5-5");
  assert.deepEqual(fromProfile, { ...base, "vs.profile-derived": "model" });

  const fromProfileNoModel = spawnLabelsWithRoute(base, null, "");
  assert.deepEqual(fromProfileNoModel, base);
  assert.equal("vs.profile-derived" in fromProfileNoModel, false);

  // baseLabels is never mutated.
  assert.deepEqual(base, { team: "vibesquad", lane: "solid", role: "worker", profile: "implement" });
});
