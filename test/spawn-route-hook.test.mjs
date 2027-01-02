import "./setup/hermetic.mjs";
import { probeModelLists, clearModelProbeCache } from "../server/providers-catalog.mjs";
import { modelProbeCache } from "../server/model-advertisements.mjs";
import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";
import { checkPoolBudget } from "../server/provider-budget.mjs";
import { OPENCODE_GO_POOL } from "../server/provider-registry.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
// P5c (docs/PLAN_PROFILES_ROLE_ONLY.md, idea-77): the spawn hook routes role names through resolveRoute and keeps
// today's walk for old names/aliases (resolveRoute only as a shadow). Golden end-to-end: every old name and alias, under
// every cap set and every stakes value, routes through the hook exactly as the `today()` oracle does.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ROUTE_LABEL, createPlugin } from "../server/hooks/agent-duties.ts";
import { spinUpOverlord } from "../src/skyZonesLogic.ts";
import { spawnEnvFor } from "../src/spawn-env.ts";
import { performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";
import { resolveLeadProfile } from "../server/lead-handoff.mjs";
import { LEGACY_PROFILE_ALIASES, legacyProfileRole } from "../server/profiles.mjs";
import { ROLE_TABLE } from "../server/role-route.mjs";
import { saveRoles } from "../server/roles-api.mjs";
import {
  LEGACY_DEEPSEEK_PIN_ROUTES,
  ROUTE_OVERRIDE_LABEL,
  cappedFamilies,
  legacyDeepSeekReroute,
  legacyRouteMeta,
  legacyShadowMismatch,
  roleNameHit,
  roleProfileLabel,
  roleSpawnConfig,
  roleSpawnProfile,
  reviewPinCovers,
  roleMcpExtras,
  routeMetricText,
} from "../server/spawn-route.mjs";
import { DEFAULT_TIER_LADDER, normalizeStakes, STAKES_VALUES } from "../server/stakes-ladder.mjs";
import { ROUTE_OVERRIDE_ENV, isForeignModel } from "../server/route-override.mjs";
import { A, AGY, C, CAP_SETS, GOLDEN, O, USER_PROFILES, a2Rerouted, row, today, todayHook } from "./helpers/route-golden.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
// P5d: live spawns read stored v2 roles from profiles.json, so tests outside withEnv must never see the host's
// ~/.vibesquad. Point the home and profiles path at a temp dir that does not exist (= v1 defaults, nothing capped).
const ISOLATED_HOME = join(tmpdir(), `vs-spawn-route-missing-${process.pid}-${Date.now()}`);
process.env.VIBESQUAD_HOME = ISOLATED_HOME;
process.env.VIBESQUAD_PROFILES_PATH = join(ISOLATED_HOME, "profiles.json");
process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(ISOLATED_HOME, "capped-providers.json");
delete process.env.VIBESQUAD_TEAMS_FILE;

const CWD = "/projects/VibeSquad/.worktrees/spawn-route-test";
const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];

function withEnv(fn, profiles = USER_PROFILES) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-spawn-route-"));
    const vsHome = join(dir, ".vibesquad");
    mkdirSync(vsHome, { recursive: true });
    const teamsFile = join(vsHome, "teams.json");
    writeFileSync(
      teamsFile,
      JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
      "utf8",
    );
    const profilesPath = join(vsHome, "profiles.json");
    writeFileSync(profilesPath, JSON.stringify({ profiles }), "utf8");
    const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
    // Never the host's capped-providers.json: a file that does not exist = nothing capped on disk.
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(vsHome, "capped-providers.json");
    try {
      await fn({ dir, vsHome, profilesPath });
    } finally {
      for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function harness(overrides = {}) {
  const before = new Map();
  const on = new Map();
  const calls = { refused: [], settings: [] };
  const server = {
    before: (name, fn) => (before.set(name, fn), () => before.delete(name)),
    on: (name, fn) => (on.set(name, fn), () => on.delete(name)),
  };
  // Each golden row represents an independent dispatch, beyond the previous lease.
  let now = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => now, ttlMs: 1 }),
    startWatcher: false,
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async (agentId, patch) => calls.settings.push({ agentId, patch }),
    refuseAgent: async (agentId) => calls.refused.push(agentId),
    ...overrides,
  })(server);
  const spawn = async (config = {}, extra = {}) => {
    now++;
    const req = { config: { cwd: CWD, ...config }, ...extra };
    // These routing fixtures have no repo or runner history. Supply an independent writer.
    if (/review/i.test(req.labels?.profile || req.env?.VS_PROFILE)) req.env = { VS_WRITER_FAMILY: "glm", ...req.env };
    return (await routingFixture(before.get("agent.create"))({ request: req })) ?? req;
  };
  // idea-3109 r16 H1: the hook as an agent caller reaches it (runner-backend reviewCaller), not the owner fixture path.
  const spawnAs = async (caller, config = {}, extra = {}) => {
    now++;
    const req = { config: { cwd: CWD, ...config }, ...extra };
    return (await inspectSpawn((ctx) => before.get("agent.create")({ ...ctx, reviewCaller: async () => caller }), req)) ?? req;
  };
  return { stop, spawn, spawnAs, onCreated: on.get("agent.created"), calls };
}

const LABELS = (profile, extra = {}) => ({ profile, team: "vibesquad", lane: "vibesquad", role: "worker", ...extra });
const capMap = (caps) => Object.fromEntries(caps.map((f) => [f, { capped: true }]));
const pm = (out) => `${out.config.provider}/${out.config.model}`;
const tryPm = (p) => p.then(pm, (e) => `refused:${e.code ?? e.message}`);
const landed = (out) => ({
  provider: out.config.provider,
  model: out.config.model,
  effort: out.config.thinkingOptionId,
  modeId: out.config.modeId,
});

test(
  "golden e2e: every old name + alias x every cap set x every stakes value routes through the hook as today()",
  withEnv(async () => {
    const names = [...GOLDEN.map((g) => g.name), ...Object.keys(LEGACY_PROFILE_ALIASES)];
    const stakesList = [...STAKES_VALUES, undefined, "bogus"];
    let n = 0;
    for (const caps of CAP_SETS) {
      const h = harness({ cappedProviders: capMap(caps) });
      try {
        for (const name of names) {
          for (const s of stakesList) {
            const at = `${name} caps=[${caps}] stakes=${s}`;
            const expected = todayHook(name, caps, s);
            const pending = h.spawn({ provider: C }, { labels: LABELS(name, s ? { stakes: s } : {}) });
            // The old Art Director fallback was a top-only model. Its normal route now refuses.
            const topOnlyFallback = legacyProfileRole(name)?.role === "art-director" && caps.includes(A)
              && expected.provider === C && normalizeStakes(s) === "normal";
            if (topOnlyFallback || (caps.includes(expected.provider) && !a2Rerouted(name, caps))) {
              if (/review/i.test(name) && normalizeStakes(s) !== "tierA-security") {
                // idea-2951: a capped old Review name takes the unpinned Review role route (idea-3379: tierA-invariant too;
                // only tierA-security waits for an independent family).
                const out = await pending.catch(e => assert.fail(`${at}: ${e.message}`));
                const pool = String(out.labels[ROUTE_LABEL]).match(/\bfamily=(\S+)/)?.[1] ?? out.config.provider;
                assert.ok(!caps.includes(pool), `${at}: ${pool} ${out.labels[ROUTE_LABEL]}`);
                n++;
                continue;
              }
              await assert.rejects(pending, { code: /review/i.test(name) ? "REVIEW_WAITS_WRITER_FAMILY" : "NO_ELIGIBLE_POOL" }, at);
              n++;
              continue;
            }
            const out = await pending;
            assert.deepEqual(landed(out), expected, at);
            const metric = String(out.labels?.[ROUTE_LABEL] ?? "");
            assert.match(metric, /reason=\S*legacy-name/, `${at}: ${metric}`);
            if (expected.provider === "codex" && !a2Rerouted(name, caps)) {
              const role = legacyProfileRole(name).role;
              if (role === "lead") {
                // idea-3109 r3 M1: legacy Lead diagnostic follows Opus -> Sol -> Neon, so no shadow mismatch.
                assert.doesNotMatch(metric, /shadow=/, `${at}: ${metric}`);
              } else {
                // Brainstorm legacy shadow still replays the historical two-provider coordinator walk.
                assert.match(metric, /shadow=provider:codex!=/, `${at}: ${metric}`);
              }
              assert.equal(out.labels.profile, role === "lead" ? "Lead - Codex" : "Brainstorm - Codex", at);
              n++;
              continue;
            }
            assert.doesNotMatch(metric, /shadow=/, `${at}: ${metric}`);
            if (a2Rerouted(name, caps)) {
              // A2: a DeepSeek-pinned old name with opencode capped runs (and is labelled) as Implement.
              assert.equal(out.labels.profile, "Implement", `${at}: label`);
              n++;
              continue;
            }
            // The remaining old names retain an old profile label after failover.
            assert.ok(legacyProfileRole(out.labels.profile), `${at}: label ${out.labels.profile}`);
            if (!caps.length) assert.equal(legacyProfileRole(out.labels.profile).name, legacyProfileRole(name).name === "Work Order - DSP" ? "Implement - Sonnet" : legacyProfileRole(name).name, at);
            n++;
          }
        }
      } finally {
        h.stop?.();
      }
    }
    assert.equal(n, names.length * CAP_SETS.length * stakesList.length);
  }),
);

test(
  "role rows: Implement normal/tierA-invariant, Review normal; label stamps",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      const impl = await h.spawn({ provider: "claude" }, { labels: LABELS("Implement") });
      assert.deepEqual(landed(impl), { provider: A, model: "gemini-helium-high", effort: "high", modeId: "accept-edits" });
      assert.equal(impl.labels.profile, "Implement");
      assert.deepEqual(
        [impl.labels.provider, impl.labels.model, impl.labels.tier, impl.labels.stakes],
        [A, "gemini-helium-high", "mid", "normal"],
      );
      assert.match(impl.labels[ROUTE_LABEL], /reason=default tier=mid role=implement why=ladder$/);
      assert.doesNotMatch(impl.labels[ROUTE_LABEL], /legacy-name/);

      const top = await h.spawn({ provider: "claude" }, { labels: LABELS("Implement", { stakes: "tierA-invariant" }) });
      assert.deepEqual(landed(top), row(A, "gemini-4-neon", "medium", "accept-edits"));
      assert.deepEqual([top.labels.tier, top.labels.stakes], ["top", "tierA-invariant"]);
      assert.equal(top.labels[ROUTE_LABEL], "stakes=tierA-invariant model=gemini-4-neon effort=medium reason=ladder tier=top role=implement why=ladder");

      // config.provider alone is a filled-in default (every spawn carries one), not the caller's choice: the role routes.
      // A caller-given provider comes with spawn_worker's ROUTE_OVERRIDE_LABEL (H1): see the "H1 override" tests below.
      const rev = await h.spawn({ provider: "claude" }, { labels: LABELS("Review") });
      assert.equal(rev.config.provider, A);
      assert.equal(rev.config.model, "gemini-4-neon");
      assert.deepEqual([rev.labels.profile, rev.labels.provider, rev.labels.tier], ["Review", A, "mid"]);

      // Stakes label is normalized on the stamp (lead ruling: OK).
      const bogus = await h.spawn({ provider: "claude" }, { labels: LABELS("Implement", { stakes: "bogus" }) });
      assert.equal(bogus.labels.stakes, "normal");
      // Old names carry the stamps too.
      const old = await h.spawn({ provider: "claude" }, { labels: LABELS("Implement - Sonnet") });
      assert.deepEqual([old.labels.provider, old.labels.model, old.labels.tier, old.labels.stakes], [C, "claude-sonnet-5-5", "mid", "normal"]);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "R2: mechanical text routes through Helium Medium, Go Flash, then a Haiku writer admitted via the mid-tier Review step-up (idea-2951)",
  withEnv(async () => {
    const cases = [
      [[], row(A, "gemini-helium-medium", "medium", "accept-edits"), "reason=ladder tier=cheap role=implement why=ladder"],
      [[A], row(O, "opencode-go/deepseek-v4.1-flash", "low", "build"), "reason=ladder tier=cheap role=implement why=failover"],
      [["opencode-go", A], row(C, "claude-haiku-5-5", "low", "auto"), "reason=ladder tier=cheap role=implement why=failover"],
    ];
    for (const [caps, want, metric] of cases) {
      const h = harness({ cappedProviders: capMap(caps) });
      try {
        const out = await h.spawn({ provider: "claude" }, { labels: LABELS("Implement", { stakes: "mechanical" }) });
        assert.deepEqual(landed(out), want, `caps=[${caps}]`);
        assert.deepEqual([out.labels.profile, out.labels.tier, out.labels.stakes], ["Implement", "cheap", "mechanical"], `caps=[${caps}]`);
        assert.match(out.labels[ROUTE_LABEL], new RegExp(`^stakes=mechanical model=${want.model} effort=${want.effort} ${metric}$`), `caps=[${caps}]`);
      } finally {
        h.stop?.();
      }
    }
  }),
);

test(
  "A2: Work Order - DSP / Coder / Mechanical - DSF with opencode capped land on Hydrogen as Implement, reason=legacy-name; uncapped = today",
  withEnv(async () => {
    const h = harness({ cappedProviders: capMap([O]) });
    try {
      for (const name of ["Work Order - DSP", "Coder", "Mechanical - DSF"]) {
        const out = await h.spawn({ provider: "claude", title: `A2-${name}` }, { labels: LABELS(name) });
        assert.deepEqual(landed(out), row(A, "gemini-helium-medium", "medium", "accept-edits"), name);
        assert.equal(out.labels.profile, "Implement", name);
        // The stakes label keeps the caller's stakes; tier=cheap shows the reroute (lead ruling 11-25).
        assert.deepEqual([out.labels.stakes, out.labels.tier], ["normal", "cheap"], name);
        assert.match(out.labels[ROUTE_LABEL], /^stakes=normal model=gemini-helium-medium effort=medium reason=\S*legacy-name tier=cheap role=implement why=legacy-name$/, name);
        // A label that still reads the old name at agent.created is relabelled, not refused.
        const agent = { id: `a2-${name}`, title: `A2-${name}`, cwd: CWD, provider: out.config.provider, model: out.config.model, labels: LABELS(name) };
        const paseo = { getAgent: async () => agent, agents: { ref: () => ({ refresh: async () => ({ agent }), archive: async () => {} }), list: async () => ({ entries: [{ agent }] }) } };
        await h.onCreated({ agent }, { paseo });
        assert.deepEqual(h.calls.refused, [], name);
      }
      // A Tier A request through a DeepSeek name keeps tierA and takes the top Implement rung.
      const top = await h.spawn({ provider: "claude" }, { labels: LABELS("Work Order - DSP", { stakes: "tierA-invariant" }) });
      assert.deepEqual(landed(top), row(A, "gemini-4-neon", "medium", "accept-edits"));
      assert.deepEqual([top.labels.profile, top.labels.stakes, top.labels.tier], ["Implement", "tierA-invariant", "top"]);
      assert.match(top.labels[ROUTE_LABEL], /legacy-name/);
    } finally {
      h.stop?.();
    }
    // Uncapped retired first hops must use an active counterpart or refuse.
    for (const caps of [[], [A], [C, A]]) {
      const u = harness({ cappedProviders: capMap(caps) });
      try {
        const pending = u.spawn({ provider: "claude" }, { labels: LABELS("Work Order - DSP") });
        if (caps.includes(C)) {
          await assert.rejects(pending, { code: "NO_ELIGIBLE_POOL" });
          continue;
        }
        const out = await pending;
        assert.deepEqual(landed(out), today("Work Order - DSP", caps, undefined), `caps=[${caps}]`);
        assert.equal(out.config.provider, C, `caps=[${caps}]`);
        assert.equal(legacyProfileRole(out.labels.profile).name, "Implement - Sonnet", `caps=[${caps}]`);
      } finally {
        u.stop?.();
      }
    }
  }, [...USER_PROFILES, { name: "Mechanical - DSF", role: "worker", provider: O, model: "deepseek/deepseek-flash", modeId: "build", thinkingOptionId: "high" }]),
);

test("A2 units: legacyDeepSeekReroute fires only for DeepSeek-pinned old names, opencode capped in the cap map, profile still on opencode", () => {
  const dsp = { provider: O, model: "deepseek/deepseek-v4-pro" };
  const capped = { opencode: { capped: true } };
  assert.deepEqual(legacyDeepSeekReroute("Work Order - DSP", { capped, profile: dsp }), { name: "Work Order - DSP", alias: null, role: "implement", stakes: "mechanical" });
  assert.deepEqual(legacyDeepSeekReroute("Coder", { capped, profile: dsp }), { name: "Work Order - DSP", alias: "Coder", role: "implement", stakes: "mechanical" });
  assert.equal(legacyDeepSeekReroute("Mechanical - DSF", { capped, profile: { provider: O } }).stakes, "mechanical");
  for (const s of ["tierA-invariant", "tierA-security"]) assert.equal(legacyDeepSeekReroute("Work Order - DSP", { capped, profile: dsp, stakes: s }).stakes, s);
  for (const s of ["normal", "mechanical", "bogus", undefined]) assert.equal(legacyDeepSeekReroute("Work Order - DSP", { capped, profile: dsp, stakes: s }).stakes, "mechanical");
  assert.equal(legacyDeepSeekReroute("Work Order - DSP", { capped: {}, profile: dsp }), null, "opencode not capped");
  assert.equal(legacyDeepSeekReroute("Work Order - DSP", { capped: { claude: { capped: true } }, profile: dsp }), null, "other family capped");
  assert.equal(legacyDeepSeekReroute("Work Order - DSP", { capped, profile: { provider: C, model: "claude-sonnet-5-5" } }), null, "owner-edited profile off opencode");
  for (const n of ["Implement - Sonnet", "Implement", "Senior Reasoning - DSP", "Lead - Claude", "nope"]) assert.equal(legacyDeepSeekReroute(n, { capped, profile: dsp }), null, n);
  assert.deepEqual(Object.keys(LEGACY_DEEPSEEK_PIN_ROUTES), ["Work Order - DSP", "Mechanical - DSF"]);
});

// H1 (R1 fix, idea-974; live case 13:01Z: Review provider=claude model=claude-sonnet-5-5 tierA-invariant ran gemini-4-neon
// reason=ladder). A role-name spawn's caller provider/model (spawn_worker's ROUTE_OVERRIDE_LABEL) win; stakes pick the
// rung of THAT provider's ladder unless a model is given; a cap still hops; the metric says reason=override.
const OV = (provider, model) => ({ [ROUTE_OVERRIDE_LABEL]: [provider && `provider=${provider}`, model && `model=${model}`].filter(Boolean).join(" ") });

test(
  "H1 override: the 13:01Z case (Review provider=claude model=claude-sonnet-5-5 tierA-invariant) lands on Claude Sonnet",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      const out = await h.spawn(
        { provider: "claude", model: "claude-sonnet-5-5" },
        { labels: LABELS("Review", { stakes: "tierA-invariant", ...OV("claude", "claude-sonnet-5-5") }) },
      );
      assert.deepEqual(landed(out), { provider: C, model: "claude-sonnet-5-5", effort: "high", modeId: "auto" });
      assert.equal(out.labels.profile, "Review");
      assert.deepEqual([out.labels.provider, out.labels.model, out.labels.tier], [C, "claude-sonnet-5-5", "top"]);
      assert.match(out.labels[ROUTE_LABEL], /^stakes=tierA-invariant model=claude-sonnet-5-5 effort=high reason=override tier=top role=review review-writer=label:glm why=override$/);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "H1 override: provider-only under every stakes value picks that provider's rung; provider+model keeps the model",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    // Review's default tier is mid; stakes force top (tierA-*) / cheap (mechanical) on the CALLER's provider's ladder.
    const rung = { normal: ["claude-sonnet-5-5", "medium"], mechanical: ["claude-haiku-5-5", "low"] /* A2 idea-986 */, "tierA-invariant": ["claude-opus-5-5", "high"], "tierA-security": ["claude-opus-5-5", "high"] };
    try {
      for (const s of STAKES_VALUES) {
        const [model, effort] = rung[s];
        // spawn_worker pre-fills the role's rung for the caller's provider and marks it derived.
        const only = await h.spawn(
          { provider: "claude", model, thinkingOptionId: effort },
          { labels: LABELS("Review", { stakes: s, "vs.profile-derived": "model,thinking", ...OV("claude") }) },
        );
        assert.deepEqual(landed(only), { provider: C, model, effort, modeId: "auto" }, `provider-only ${s}`);
        assert.match(only.labels[ROUTE_LABEL], new RegExp(`^stakes=${s} model=${model} effort=${effort} reason=override `), `provider-only ${s}`);
        // A config without the pre-fill (direct create) lands the same: the hook routes the rung itself.
        const bare = await h.spawn({ provider: "claude" }, { labels: LABELS("Review", { stakes: s, ...OV("claude") }) });
        assert.deepEqual(landed(bare), { provider: C, model, effort, modeId: "auto" }, `provider-only bare ${s}`);

        const both = await h.spawn(
          { provider: "claude", model: "claude-sonnet-5-5" },
          { labels: LABELS("Review", { stakes: s, "vs.profile-derived": "thinking", ...OV("claude", "claude-sonnet-5-5") }) },
        );
        assert.deepEqual(landed(both), { provider: C, model: "claude-sonnet-5-5", effort, modeId: "auto" }, `provider+model ${s}`);
        assert.match(both.labels[ROUTE_LABEL], /reason=override tier=\S+ role=review review-writer=label:glm why=override$/, `provider+model ${s}`);

        // Model only: the model's family is the provider.
        const m = await h.spawn({ provider: A, model: "claude-sonnet-5-5" }, { labels: LABELS("Review", { stakes: s, ...OV("", "claude-sonnet-5-5") }) });
        assert.deepEqual(landed(m), { provider: C, model: "claude-sonnet-5-5", effort, modeId: "auto" }, `model-only ${s}`);
        assert.match(m.labels[ROUTE_LABEL], /reason=override /, `model-only ${s}`);
      }
      // Implement (Claude first) overridden onto Gemini: Gemini's ladder, Gemini's mode.
      const g = await h.spawn({ provider: A }, { labels: LABELS("Implement", { stakes: "tierA-invariant", ...OV(A) }) });
      assert.deepEqual([g.config.provider, g.config.model, g.config.thinkingOptionId], [A, "gemini-4-neon", "medium"]);
      assert.equal(g.labels.profile, "Implement");
      // A caller thinking value still beats the rung's effort; the reason stays override.
      const t = await h.spawn({ provider: "claude", thinkingOptionId: "low" }, { labels: LABELS("Review", { stakes: "tierA-invariant", ...OV("claude") }) });
      assert.deepEqual([t.config.provider, t.config.model, t.config.thinkingOptionId], [C, "claude-opus-5-5", "low"]);
      assert.match(t.labels[ROUTE_LABEL], /reason=override /);
    } finally {
      h.stop?.();
    }
  }),
);

test("agy spawn overrides keep Gemini and R10 Claude models and drop GPT models", withEnv(async () => {
  const h = harness({ cappedProviders: {} });
  try {
    for (const [model, expectedModel, dropped] of [
      ["gemini-4-carbon-high", "gemini-4-carbon-high", false],
      ["claude-opus-5-5", DEFAULT_TIER_LADDER[AGY].top.model, false],
      ["gpt-6.2-sol", DEFAULT_TIER_LADDER[A].top.model, true],
    ]) {
      const override = { provider: "agy", model };
      const routed = roleSpawnProfile("Review", { stakes: "tierA-invariant", override });
      assert.equal(routed.override.modelDropped, dropped, model);
      assert.equal(routed.route.provider, model === "claude-opus-5-5" ? AGY : A, model);
      const out = await h.spawn(override, { labels: LABELS("Review", { stakes: "tierA-invariant", ...OV("agy", model) }) });
      assert.deepEqual([out.config.provider, out.config.model], [A, expectedModel], model);
      assert.equal(out.labels[ROUTE_LABEL].includes("model-dropped=family"), dropped, model);
    }
    for (const [model, expected] of [
      ["gemini-4-carbon-high", "gemini-4-carbon-high"],
      ["gpt-6.2-sol", DEFAULT_TIER_LADDER[A].top.model],
    ]) {
      const caller = await h.spawn({ provider: "agy", model }, { labels: LABELS("Review", { stakes: "tierA-invariant" }) });
      assert.deepEqual([caller.config.provider, caller.config.model], [A, expected], model);
      assert.equal(caller.labels[ROUTE_LABEL].includes("reason=explicit+ladder"), model === expected, model);
    }
  } finally {
    h.stop?.();
  }
}));

// r2 (rn-a5cd265243b5 L1): provider + a model of another family must not launch e.g. claude/gemini-4-neon. The foreign
// model is dropped, the provider kept with its own rung, and the metric says model-dropped=family.
test("r2 isForeignModel checks registry lineage and preserves supported vendor ids", () => {
  const rows = [
    ["claude", "gemini-4-neon", true],
    ["claude", "deepseek/deepseek-flash", true],
    ["claude", "gpt-6.2-sol", true],
    ["claude", "qwen/qwen3-coder-plus", true],
    ["claude", "meta-llama/llama-4-maverick", true],
    ["claude", "ollama/qwen3-coder:30b", true],
    ["opencode", "claude-opus-5-5", true],
    ["opencode", "gpt-6.2-sol", true],
    // R10: agy serves Claude opus/sonnet (agy-claude), so those ids are not foreign on antigravity-cli; Haiku still is.
    ["antigravity-cli", "claude-sonnet-5-5", false],
    ["antigravity-cli", "claude-opus-5-5-high", false],
    ["antigravity-cli", "claude-haiku-5-5", true],
    [AGY, "claude-sonnet-5-5-medium", false],
    [AGY, "claude-opus-5-5", false],
    [AGY, "claude-haiku-5-5", true],
    [AGY, "gemini-4-neon", true],
    [AGY, "gpt-6.2-sol", true],
    ["opencode", "gemini-4-neon", true],
    ["claude", "claude-sonnet-5-5", false],
    ["antigravity-cli", "gemini-helium-medium", false],
    ["agy", "gemini-4-carbon-high", false],
    ["agy", "claude-opus-5-5", false],
    ["agy", "gpt-6.2-sol", true],
    ["antigravity-cli", "gpt-6.2-sol", true],
    ...["agy", "antigravity-cli"].flatMap((provider) => [
      "qwen/qwen3-coder-plus",
      "meta-llama/llama-4-maverick",
      "ollama/qwen3-coder:30b",
      "fable",
    ].map((model) => [provider, model, true])),
    ["codex", "gpt-6.2-sol", false],
    ["opencode-qwen", "qwen/qwen3-coder-plus", false],
    ["opencode-llama", "meta-llama/llama-4-maverick", false],
    ["opencode", "deepseek/deepseek-flash", false],
    ["opencode", "anthropic/claude-opus-5-5", false],
    ["claude", "some-unknown-model", false],
    ["claude", "", false],
    ["", "gemini-4-neon", false],
  ];
  for (const [p, m, want] of rows) assert.equal(isForeignModel(p, m), want, `${p} + ${m}`);
});

test(
  "r2 override: provider + a foreign-family model drops the model, keeps the provider's rung, logs model-dropped=family",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    const top = (fam) => DEFAULT_TIER_LADDER[fam]?.top ?? { effort: "high" };
    try {
      for (const [prov, model, fam, mode] of [
        ["claude", "gemini-4-neon", C, "auto"],
        ["claude", "deepseek/deepseek-flash", C, "auto"],
        ["opencode", "claude-opus-5-5", O, "build"],
        // R10: a Claude id agy can't serve (Haiku) is still foreign on antigravity-cli (opus/sonnet are agy-claude now).
        [A, "claude-haiku-5-5", A, "default"],
      ]) {
        const at = `${prov} + ${model}`;
        // The caller's model rides in the config too (not profile-derived): it must not come back as an explicit model.
        const out = await h.spawn({ provider: prov, model }, { labels: LABELS("Review", { stakes: "tierA-invariant", ...OV(prov, model) }) });
        assert.deepEqual(landed(out), { provider: fam, model: top(fam).model, effort: top(fam).effort, modeId: mode }, at);
        assert.match(out.labels[ROUTE_LABEL], /reason=override tier=top role=review model-dropped=family review-writer=label:glm why=override$/, at);
      }
      // Same family, and opencode's own vendor/model ids, are kept (no model-dropped).
      const same = await h.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Review", { stakes: "tierA-invariant", ...OV("claude", "claude-sonnet-5-5") }) });
      assert.equal(same.config.model, "claude-sonnet-5-5");
      assert.doesNotMatch(same.labels[ROUTE_LABEL], /model-dropped/);
      const vendor = await h.spawn({ provider: "opencode", model: "anthropic/claude-opus-5-5" }, { labels: LABELS("Review", { stakes: "tierA-invariant", ...OV("opencode", "anthropic/claude-opus-5-5") }) });
      assert.deepEqual([vendor.config.provider, vendor.config.model], [O, "anthropic/claude-opus-5-5"]);
      assert.doesNotMatch(vendor.labels[ROUTE_LABEL], /model-dropped/);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "r2 app create path: Paseo hands the hook only {config, env}: the VS_ROUTE_OVERRIDE env twin carries the override",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      // The New Agent modal's shape on Paseo: no request labels reach before(agent.create); profile/stakes/override in env.
      const env = { VS_ROLE: "worker", VS_PROFILE: "Review", VS_STAKES: "tierA-invariant", [ROUTE_OVERRIDE_ENV]: "provider=claude model=claude-sonnet-5-5" };
      const out = await h.spawn({ provider: "claude", model: "claude-sonnet-5-5", title: "app review" }, { env });
      assert.deepEqual(landed(out), { provider: C, model: "claude-sonnet-5-5", effort: "high", modeId: "auto" });
      // Provider-only from the app: the claude rung for the stakes.
      const only = await h.spawn({ provider: "claude", title: "app review 2" }, { env: { ...env, [ROUTE_OVERRIDE_ENV]: "provider=claude" } });
      assert.deepEqual(landed(only), { provider: C, model: "claude-opus-5-5", effort: "high", modeId: "auto" });
      // Without the env twin the same request is a filled-in default: the Review role routes to Gemini.
      const { [ROUTE_OVERRIDE_ENV]: _drop, ...plainEnv } = env;
      const plain = await h.spawn({ provider: "claude", title: "app review 3" }, { env: plainEnv });
      assert.equal(plain.config.provider, A);
      // The runner path (labels do reach the hook): the label alone works, and wins over a stale env twin.
      const viaLabel = await h.spawn(
        { provider: "claude", title: "app review 4" },
        { labels: LABELS("Review", { stakes: "tierA-invariant", ...OV("claude") }), env: { [ROUTE_OVERRIDE_ENV]: `provider=${A}` } },
      );
      assert.deepEqual([viaLabel.config.provider, viaLabel.config.model], [C, "claude-opus-5-5"]);
      assert.match(viaLabel.labels[ROUTE_LABEL], /reason=override /);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "H1 override: a capped caller provider on a non-review role still hops along the role's list, logged as override+failover",
  withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C, AGY]) });
    try {
      const out = await h.spawn(
        { provider: "claude", model: "claude-sonnet-5-5" },
        { labels: LABELS("Implement", { stakes: "tierA-invariant", ...OV("claude", "claude-sonnet-5-5") }) },
      );
      assert.deepEqual([out.config.provider, out.config.model, out.config.thinkingOptionId], [A, "gemini-4-neon", "medium"]);
      assert.match(out.labels[ROUTE_LABEL], /reason=override\+failover tier=top role=implement explicit-capped=dropped why=failover$/);
    } finally {
      h.stop?.();
    }
    // Every provider capped, including the requested override.
    const all = harness({ cappedProviders: capMap([C, A, O, AGY, "codex", OPENCODE_GO_POOL]) });
    try {
      await assert.rejects(all.spawn({ provider: C }, { labels: LABELS("Implement", OV(C)) }), { code: "NO_ELIGIBLE_POOL" });
    } finally {
      all.stop?.();
    }
  }),
);

test(
  "H1 override: old names + aliases ignore the override label (today's walk, unchanged); bare Lead/Brainstorm honor it (idea-2980/2981)",
  withEnv(async () => {
    const bareCoordinators = new Set(["Lead", "Brainstorm"]);
    const names = [...GOLDEN.map((g) => g.name), ...Object.keys(LEGACY_PROFILE_ALIASES)].filter((n) => !bareCoordinators.has(n));
    for (const caps of [[], [C]]) {
      const h = harness({ cappedProviders: capMap(caps) });
      try {
        for (const name of names) {
          for (const s of STAKES_VALUES) {
            const pending = h.spawn({ provider: "claude" }, { labels: LABELS(name, { stakes: s, ...OV(A, "gemini-4-neon") }) });
            // idea-2951: a mechanical old-name writer pin with the other cheap Review family capped is no longer
            // stranded (NO_ELIGIBLE_REVIEWER): its Review steps up to the mid tier, so it runs today's walk.
            const out = await pending;
            assert.deepEqual(landed(out), todayHook(name, caps, s), `${name} caps=[${caps}] stakes=${s}`);
            assert.doesNotMatch(String(out.labels[ROUTE_LABEL]), /reason=override/, name);
          }
        }
        // idea-2980/2981: bare Lead / Brainstorm with an explicit override honor the pin (not dropped to legacy walk).
        for (const name of bareCoordinators) {
          const out = await h.spawn({ provider: "claude" }, { labels: LABELS(name, { stakes: "normal", ...OV(A, "gemini-4-neon") }) });
          assert.equal(landed(out).provider, A, `${name} caps=[${caps}] honors override provider`);
          assert.equal(landed(out).model, "gemini-4-neon", `${name} caps=[${caps}] honors override model`);
          assert.match(String(out.labels[ROUTE_LABEL]), /reason=override/, `${name} caps=[${caps}] stamps reason=override`);
        }
      } finally {
        h.stop?.();
      }
    }
  }),
);

test(
  "W2: agent.created refuses a label-only Review override without a verified before hook",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      // Label-only arrival (no tier stamp, not before()-configured): the override has no authenticated grant.
      const agent = {
        id: "rev-ov",
        title: "REV",
        cwd: CWD,
        provider: "claude",
        model: "claude-opus-5-5",
        thinkingOptionId: "high",
        modeId: "auto",
        labels: { ...LABELS("Review", { stakes: "tierA-invariant", ...OV("claude") }) },
      };
      const paseo = { getAgent: async () => agent, agents: { ref: () => ({ refresh: async () => ({ agent }), archive: async () => {} }), list: async () => ({ entries: [{ agent }] }) } };
      await h.onCreated({ agent }, { paseo });
      assert.deepEqual(h.calls.refused, ["rev-ov"]);
      // Same spawn without the override is refused (Review routes to Gemini), as before.
      const plain = { ...agent, id: "rev-plain", title: "REV2", labels: LABELS("Review", { stakes: "tierA-invariant" }) };
      const paseo2 = { getAgent: async () => plain, agents: { ref: () => ({ refresh: async () => ({ agent: plain }), archive: async () => {} }), list: async () => ({ entries: [{ agent: plain }] }) } };
      await h.onCreated({ agent: plain }, { paseo: paseo2 });
      assert.deepEqual(h.calls.refused, ["rev-ov", "rev-plain"]);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "role row: lowercase lead with claude capped -> codex Sol top rung, reason=failover, label lead, not refused after spawn",
  withEnv(async () => {
    const h = harness({ cappedProviders: { claude: { capped: true } } });
    try {
      const out = await h.spawn({ provider: "claude" }, { labels: LABELS("lead", { role: "lead" }) });
      assert.equal(out.config.provider, "codex");
      assert.equal(out.config.model, "gpt-6.2-sol");
      assert.equal(out.config.thinkingOptionId, "medium");
      assert.equal(out.labels.profile, "lead");
      assert.equal(out.labels.tier, "top");
      assert.match(out.labels[ROUTE_LABEL], /reason=failover tier=top role=lead/);

      const agent = { id: "lead-1", title: "LEAD", cwd: CWD, provider: out.config.provider, model: out.config.model, labels: { ...out.labels } };
      const paseo = { getAgent: async () => agent, agents: { ref: () => ({ refresh: async () => ({ agent }), archive: async () => {} }), list: async () => ({ entries: [{ agent }] }) } };
      await h.onCreated({ agent }, { paseo });
      assert.deepEqual(h.calls.refused, [], "a role spawn labelled lead must not read back as Lead - Claude and be refused");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "label-only role spawn on a provider that does not match its route is refused (lead ruling: same as named profiles)",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      // Review routes to antigravity-cli; this agent came up on claude with only the label (no hook-routed tier stamp).
      const agent = {
        id: "rev-1",
        title: "review worker",
        cwd: CWD,
        provider: "claude",
        model: "claude-sonnet-5-5",
        labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review" },
      };
      const paseo = { getAgent: async () => agent, agents: { ref: () => ({ refresh: async () => ({ agent }), archive: async () => {} }), list: async () => ({ entries: [{ agent }] }) } };
      await h.onCreated({ agent }, { paseo });
      assert.deepEqual(h.calls.refused, ["rev-1"]);
    } finally {
      h.stop?.();
    }
  }),
);

test("spawn-route units: roleNameHit, roleProfileLabel, cappedFamilies", () => {
  assert.equal(roleNameHit("Lead"), null, "bare Lead is the named Claude default");
  assert.equal(roleNameHit("Lead - Claude"), null);
  assert.equal(roleNameHit("lead")?.key, "lead");
  assert.equal(roleNameHit("work order")?.key, "work-order");
  assert.equal(roleNameHit("Implement")?.key, "implement");
  assert.equal(roleNameHit("No Such Thing"), null);

  const labels = Object.keys(ROLE_TABLE).map((k) => roleProfileLabel(k));
  assert.deepEqual(labels, ["lead", "brainstorm", "Planner", "Implement", "Work Order", "Review", "UX Review", "Pre-check", "Art Director", "Art Painter"]);
  for (const [i, k] of Object.keys(ROLE_TABLE).entries()) assert.equal(roleNameHit(labels[i])?.key, k, `label ${labels[i]} reads back as ${k}`);

  assert.deepEqual(cappedFamilies([]), []);
  assert.deepEqual(cappedFamilies([{ id: "claude", status: "exhausted", usedPct: 100 }], [], { ignoreDiskCaps: true }), [C]);
  assert.deepEqual(
    cappedFamilies([{ id: "opencode", status: "exhausted", usedPct: 100 }, { id: "antigravity-cli", usedPct: 99 }], [], { ignoreDiskCaps: true }).sort(),
    [A, O].sort(),
  );
  assert.deepEqual(cappedFamilies([{ id: "claude", usedPct: 10 }], [], { ignoreDiskCaps: true }), []);
});

test("spawn-route units: legacyShadowMismatch (incl. skip flags), routeMetricText", () => {
  const meta = legacyRouteMeta("Implement - Sonnet", { stakes: "normal", caps: [], stakesLadder: {} });
  assert.equal(meta.route.provider, C);
  assert.equal(legacyShadowMismatch(meta, { provider: C, model: "claude-sonnet-5-5", effort: "medium" }), "");
  assert.equal(legacyShadowMismatch(meta, { provider: "claude/claude-sonnet-5-5", model: "claude-sonnet-5-5", effort: "medium" }), "");
  assert.equal(
    legacyShadowMismatch(meta, { provider: O, model: "x", effort: "low" }),
    "provider:opencode!=claude,model:x!=claude-sonnet-5-5,effort:low!=medium",
  );
  assert.equal(legacyShadowMismatch(meta, { provider: C, model: "x", effort: "low" }, { skipModel: true, skipEffort: true }), "");
  assert.equal(legacyShadowMismatch(meta, { provider: C, model: "x", effort: "low" }, { skipModel: true }), "effort:low!=medium");
  assert.equal(legacyShadowMismatch(meta, O), "provider:opencode!=claude", "string form compares the provider only");
  assert.equal(legacyShadowMismatch(null, { provider: O }), "");
  assert.equal(legacyRouteMeta("Implement"), null, "a role name is not an old name");

  assert.equal(
    routeMetricText({ stakes: undefined, model: "m", effort: "e", reason: "default", legacyName: true, tier: "mid", role: "implement" }),
    "stakes=normal model=m effort=e reason=legacy-name tier=mid role=implement",
  );
  assert.equal(
    routeMetricText({ stakes: "tierA-security", model: "", effort: "", reason: "ladder", legacyName: true, explicitCapped: true, shadow: "provider:a!=b" }),
    "stakes=tierA-security model=- effort=- reason=ladder+legacy-name tier=- role=- explicit-capped=dropped shadow=provider:a!=b",
  );
  assert.equal(routeMetricText({ stakes: "normal", model: "m", effort: "", reason: "failover", tier: "top", role: "lead" }), "stakes=normal model=m effort=- reason=failover tier=top role=lead");
});

test("spawn-route units: roleSpawnConfig (role names only; caps walk the provider list)", () => {
  assert.equal(roleSpawnConfig("Lead - Claude", { profiles: USER_PROFILES }), null);
  assert.equal(roleSpawnConfig("Lead", { profiles: USER_PROFILES }), null, "bare Lead stays the old alias");
  const lead = roleSpawnConfig("lead", { profiles: USER_PROFILES });
  assert.equal(lead.profileName, "lead");
  assert.deepEqual([lead.spawnCfg.provider, lead.spawnCfg.model, lead.spawnCfg.thinkingOptionId], [C, "claude-opus-5-6", "medium"]);
  assert.equal(lead.profile.role, "lead");
  const capped = roleSpawnConfig("lead", { profiles: USER_PROFILES, usageList: [{ id: "claude", status: "exhausted", usedPct: 100 }] });
  assert.deepEqual([capped.spawnCfg.provider, capped.spawnCfg.model, capped.spawnCfg.thinkingOptionId], ["codex", "gpt-6.2-sol", "medium"]);
  // A2 (idea-986): mechanical work orders use Hydrogen.
  const wo = roleSpawnConfig("Work Order", { profiles: USER_PROFILES, stakes: "mechanical" });
  assert.deepEqual([wo.spawnCfg.provider, wo.spawnCfg.model], [A, "gemini-helium-medium"]);
  assert.equal(wo.route.tier, "cheap");
  assert.equal(wo.profile.role, "worker");
});

test(
  "lead-handoff resolveLeadProfile: role label respawns from the role route; stored names keep the profile path",
  withEnv(async ({ profilesPath, vsHome }) => {
    const noDisk = { cappedProvidersPath: join(vsHome, "none.json") };
    const fresh = resolveLeadProfile({ provider: "claude", labels: { profile: "lead" } }, profilesPath, { ...noDisk, cappedProviders: [] });
    assert.equal(fresh.profileName, "lead");
    assert.deepEqual([fresh.spawnCfg.provider, fresh.spawnCfg.model, fresh.spawnCfg.thinkingOptionId], [C, "claude-opus-5-6", "medium"]);

    const capped = resolveLeadProfile({ provider: "claude", labels: { profile: "lead" } }, profilesPath, { ...noDisk, cappedProviders: ["claude"] });
    assert.equal(capped.profileName, "lead");
    assert.deepEqual([capped.spawnCfg.provider, capped.spawnCfg.model, capped.spawnCfg.thinkingOptionId], ["codex", "gpt-6.2-sol", "medium"]);

    const old = resolveLeadProfile({ provider: "claude", labels: { profile: "Lead - Claude" } }, profilesPath, { ...noDisk, cappedProviders: ["claude"] });
    // @per G2 L1 + idea-3109: a stored name with its provider capped fails over here (Opus -> Sol -> Neon), so prompt + labels match.
    assert.equal(old.profileName, "Lead - Codex");
    assert.equal(old.spawnCfg.provider, "codex", "stored names: a `vs cap` fails over on the successor path, not only in the hook");
    assert.equal(old.failover?.from, "Lead - Claude");
  }),
);

test(
  "brainstorm restart: role label respawns from the role route (claude capped -> antigravity top rung)",
  withEnv(async ({ dir, vsHome, profilesPath }) => {
    mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
    writeFileSync(join(dir, "docs", "brainstorm", "bug-chaser.md"), "# Brief\n\n## Open\n- x\n", "utf8");
    // The lane's lastProfile is the role label a role-name spawn left behind (teams file = VIBESQUAD_TEAMS_FILE).
    writeFileSync(
      process.env.VIBESQUAD_TEAMS_FILE,
      JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", paths: ["vibesquad"], lanes: [{ id: "bug-chaser", name: "Bug Chaser", lastProfile: "brainstorm" }] }] }),
      "utf8",
    );
    resetBrainstormRestartState();
    const created = [];
    const agentClient = {
      fetchAgents: async () => [],
      createAgent: async (req) => (created.push(req), { id: `bs-${created.length}`, labels: req.labels }),
      archiveAgent: async () => {},
      updateAgent: async () => {},
      cancelAgent: async () => {},
    };
    await performBrainstormRestart(
      {
        reason: "start-brainstorm",
        mode: "quick-start",
        teamId: "vibesquad",
        laneId: "bug-chaser",
        laneName: "Bug Chaser",
        agentClient,
        profilesPath,
        cappedProviders: ["claude"],
        cappedProvidersPath: join(vsHome, "none.json"),
        backstopDelayMs: 60000,
      },
      dir,
    );
    assert.equal(created.length, 1);
    assert.equal(created[0].labels.profile, "brainstorm");
    assert.equal(created[0].config.provider, A);
    assert.equal(created[0].config.model, "gemini-4-neon");
    assert.equal(created[0].config.thinkingOptionId, "medium");
  }),
);

// ---- P5c fix-round pins (idea-77): Gemini L2 (env relabel, all-capped), Sonnet L1 (routed tier stamp), Sonnet L2 (skip) ----

const paseoFor = (agent) => ({
  getAgent: async () => agent,
  agents: { ref: () => ({ refresh: async () => ({ agent }), archive: async () => {} }), list: async () => ({ entries: [{ agent }] }) },
});

test(
  "env-only role spawn: VS_PROFILE relabels to the role label; agent.created stamps the tier before() routed, not the stakes label's (Gemini L2, Sonnet L1)",
  withEnv(async () => {
    const stamped = [];
    const h = harness({ cappedProviders: {}, setLabels: async (id, labels) => stamped.push({ id, labels }) });
    try {
      // UI spawnEnvFor / MCP create_agent: the profile comes by env only, no labels, no stakes -> routed at normal.
      const out = await h.spawn({ provider: "claude", title: "impl env" }, { env: { VS_PROFILE: "implement" } });
      assert.deepEqual(landed(out), { provider: A, model: "gemini-helium-high", effort: "high", modeId: "accept-edits" });
      assert.equal(out.env.VS_PROFILE, "Implement", "env carrier names the role label, as labels do");

      // The stakes label lands later (tierA-invariant would be tier=top); the agent really runs the mid rung.
      const agent = {
        id: "impl-env-1",
        title: "impl env",
        cwd: CWD,
        provider: out.config.provider,
        model: out.config.model,
        labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Implement", stakes: "tierA-invariant" },
      };
      await h.onCreated({ agent }, { paseo: paseoFor(agent) });
      assert.deepEqual(h.calls.refused, []);
      const last = stamped.filter((s) => s.id === "impl-env-1").at(-1);
      assert.ok(last, "agent.created stamped labels");
      assert.equal(last.labels.tier, "mid", "tier = the rung before() routed (normal), not top from the stakes label");
      assert.equal(last.labels.model, "gemini-helium-high");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "label-only role spawn with no before() routing still takes its tier from the labels (Sonnet L1 fallback)",
  withEnv(async () => {
    const stamped = [];
    const h = harness({ cappedProviders: {}, setLabels: async (id, labels) => stamped.push({ id, labels }) });
    try {
      const agent = {
        id: "impl-lbl-1",
        title: "impl label only",
        cwd: CWD,
        provider: A,
        model: "gemini-4-neon",
        labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Implement", stakes: "tierA-invariant" },
      };
      await h.onCreated({ agent }, { paseo: paseoFor(agent) });
      const last = stamped.filter((s) => s.id === "impl-lbl-1").at(-1);
      assert.ok(last, "agent.created stamped labels");
      assert.equal(last.labels.tier, "top");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "before()-configured env-only role spawn is not refused when a quota report flips before agent.created (Sonnet L2)",
  withEnv(async () => {
    let usage = [];
    const h = harness({ cappedProviders: {}, usageProviders: () => usage });
    try {
      const out = await h.spawn({ provider: "claude", title: "review env" }, { env: { VS_PROFILE: "Review" } });
      assert.equal(out.config.provider, A);
      // antigravity goes over quota between before() and agent.created: the role route would now say claude.
      usage = [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }];
      const agent = {
        id: "rev-env-1",
        title: "review env",
        cwd: CWD,
        provider: out.config.provider,
        model: out.config.model,
        labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review" },
      };
      await h.onCreated({ agent }, { paseo: paseoFor(agent) });
      assert.deepEqual(h.calls.refused, [], "a spawn before() routed correctly is not re-routed after the fact");

      // Control: the same label-only agent that before() never saw is held to the (now flipped) route and refused.
      const other = { ...agent, id: "rev-env-2", title: "review label only" };
      await h.onCreated({ agent: other }, { paseo: paseoFor(other) });
      assert.deepEqual(h.calls.refused, ["rev-env-2"]);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "role spawn with every provider capped refuses dispatch",
  withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C, A, O, AGY, "codex", OPENCODE_GO_POOL]) });
    try {
      await assert.rejects(h.spawn({ provider: C }, { labels: LABELS("Implement") }),
        { code: "NO_ELIGIBLE_POOL", reason: "all-capped", spawnRefused: true });
    } finally {
      h.stop?.();
    }
  }),
);

test("spawn-route units: roleMcpExtras (Gemini M2: role-name spawns take the role's tools for the landed provider)", () => {
  // Role names: the role's per-provider extras, else its own.
  for (const name of ["Implement", "Review", "Art Director", "Art Painter"]) assert.deepEqual(roleMcpExtras(name, USER_PROFILES, C), ["playwright"], name);
  assert.deepEqual(roleMcpExtras("Review", USER_PROFILES, A), ["playwright"]);
  // Implement on antigravity runs as the user file's "Implement - Gemini (trial)" mode, which has no extras.
  assert.deepEqual(roleMcpExtras("Implement", USER_PROFILES, A), []);
  assert.deepEqual(roleMcpExtras("Implement", undefined, A), ["playwright"], "no stored profiles: the shipped pack's modes");
  assert.deepEqual(roleMcpExtras("lead", USER_PROFILES, C), []);
  assert.deepEqual(roleMcpExtras("Pre-check", USER_PROFILES, A), []);
  // Not a role name: null (callers keep profileMcpExtras for old names).
  for (const name of ["Lead - Claude", "Implement - Sonnet", "Lead", "No Such Thing", ""]) assert.equal(roleMcpExtras(name, USER_PROFILES, C), null, name);
  // A copy: callers may mutate it.
  const a = roleMcpExtras("Review", USER_PROFILES, C);
  a.push("x");
  assert.deepEqual(roleMcpExtras("Review", USER_PROFILES, C), ["playwright"]);
});

test(
  "lead-handoff resolveLeadProfile: only the lead role respawns by role; usageProviders over quota are skipped (Gemini L1)",
  withEnv(async ({ profilesPath, vsHome }) => {
    const noDisk = { cappedProvidersPath: join(vsHome, "none.json"), cappedProviders: [] };
    // A worker role label on a lead falls back like any unknown profile name (not the Implement route).
    const impl = resolveLeadProfile({ provider: "claude", labels: { profile: "Implement" } }, profilesPath, noDisk);
    assert.notEqual(impl.profileName, "Implement");
    assert.equal(impl.profile.role, "lead");
    const bs = resolveLeadProfile({ provider: "claude", labels: { profile: "brainstorm" } }, profilesPath, noDisk);
    // "brainstorm" on a lead is not the lead role: no role route; findProfile's alias lookup decides, as for old names.
    assert.notEqual(bs.profileName, "brainstorm");
    assert.ok(legacyProfileRole(bs.profileName), `stored/old profile, got ${bs.profileName}`);
    // Quota reports (>=95%) skip the provider like a cap does.
    const over = resolveLeadProfile({ provider: "claude", labels: { profile: "lead" } }, profilesPath, {
      ...noDisk,
      usageProviders: [{ id: "claude", usedPct: 99 }],
    });
    assert.equal(over.profileName, "lead");
    assert.deepEqual([over.spawnCfg.provider, over.spawnCfg.model, over.spawnCfg.thinkingOptionId], ["codex", "gpt-6.2-sol", "medium"]);
  }),
);

test(
  "brainstorm restart: a worker role label (lastProfile Implement) falls back, not the Implement route (Gemini L1)",
  withEnv(async ({ dir, vsHome, profilesPath }) => {
    mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
    writeFileSync(join(dir, "docs", "brainstorm", "bug-chaser.md"), "# Brief\n\n## Open\n- x\n", "utf8");
    writeFileSync(
      process.env.VIBESQUAD_TEAMS_FILE,
      JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", paths: ["vibesquad"], lanes: [{ id: "bug-chaser", name: "Bug Chaser", lastProfile: "Implement" }] }] }),
      "utf8",
    );
    resetBrainstormRestartState();
    const created = [];
    const agentClient = {
      fetchAgents: async () => [],
      createAgent: async (req) => (created.push(req), { id: `bs-${created.length}`, labels: req.labels }),
      archiveAgent: async () => {},
      updateAgent: async () => {},
      cancelAgent: async () => {},
    };
    await performBrainstormRestart(
      {
        reason: "start-brainstorm",
        mode: "quick-start",
        teamId: "vibesquad",
        laneId: "bug-chaser",
        laneName: "Bug Chaser",
        agentClient,
        profilesPath,
        cappedProviders: [],
        cappedProvidersPath: join(vsHome, "none.json"),
        backstopDelayMs: 60000,
      },
      dir,
    );
    assert.equal(created.length, 1);
    assert.notEqual(created[0].labels.profile, "Implement");
    assert.notEqual(created[0].config.model, "claude-sonnet-5-5", "not the Implement mid rung");
    assert.equal(created[0].labels.role, "brainstorm");
  }),
);

// ---- P5c Sonnet r2 lows (idea-77): leftover before() keys (L1), Gemini M1 hook pins (L2) ----

test(
  "agent.created consumes before()'s title::cwd keys: a second label-only role spawn with the same title::cwd is still enforced (Sonnet r2 L1)",
  withEnv(async () => {
    // Keep the default Implement route on Gemini for the same-provider model patch below.
    const h = harness({ cappedProviders: capMap([AGY, "codex", OPENCODE_GO_POOL]) });
    try {
      // Refusal path: before() routed an env-only Review spawn (beforeConfiguredSpawns title::cwd key set).
      const out = await h.spawn({ provider: "claude", title: "dup review" }, { env: { VS_PROFILE: "Review" } });
      assert.equal(out.config.provider, A);
      const first = { id: "dup-rev-1", title: "dup review", cwd: CWD, provider: out.config.provider, model: out.config.model, labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review" } };
      await h.onCreated({ agent: first }, { paseo: paseoFor(first) });
      assert.deepEqual(h.calls.refused, []);
      // Same title::cwd, label-only, wrong provider, never seen by before(): must be held to the route and refused.
      const second = { ...first, id: "dup-rev-2", provider: "claude", model: "claude-sonnet-5-5" };
      await h.onCreated({ agent: second }, { paseo: paseoFor(second) });
      assert.deepEqual(h.calls.refused, ["dup-rev-2"]);

      // Settings path: an explicit caller model at normal sets both the configured and the ladder title::cwd keys.
      const out2 = await h.spawn({ provider: A, title: "dup impl", model: "gemini-4-neon" }, { env: { VS_PROFILE: "Implement" } });
      assert.equal(out2.config.model, "gemini-4-neon", "explicit caller model kept");
      const a1 = { id: "dup-impl-1", title: "dup impl", cwd: CWD, provider: A, model: "gemini-4-neon", thinkingOptionId: "medium", modeId: "accept-edits", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Implement" } };
      await h.onCreated({ agent: a1 }, { paseo: paseoFor(a1) });
      assert.deepEqual(h.calls.settings.filter((c) => c.agentId === "dup-impl-1"), [], "before()-configured explicit model is kept");
      // Same title::cwd, label-only, off-route model: neither the configured nor the ladder key may exempt it.
      const a2 = { ...a1, provider: A, model: "gemini-4-hydrogen-low", id: "dup-impl-2" };
      await h.onCreated({ agent: a2 }, { paseo: paseoFor(a2) });
      const fix = h.calls.settings.filter((c) => c.agentId === "dup-impl-2");
      assert.equal(fix.length, 1, "second spawn is enforced");
      assert.equal(fix[0].patch.model, "gemini-helium-high");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "role route at normal stakes: a caller model/effort that differs from the route's pick is kept (reason=explicit / explicit+ladder) (Gemini M1)",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      // Implement at normal routes to claude-sonnet-5-5 / medium.
      const both = await h.spawn({ provider: "claude", model: "claude-opus-5-5", thinkingOptionId: "high" }, { labels: LABELS("Implement") });
      assert.deepEqual(landed(both), { provider: C, model: "claude-opus-5-5", effort: "high", modeId: "auto" });
      assert.match(String(both.labels[ROUTE_LABEL]), /stakes=normal .*reason=explicit tier=mid role=implement/);

      const modelOnly = await h.spawn({ provider: "claude", model: "claude-opus-5-5" }, { labels: LABELS("Implement") });
      assert.deepEqual(landed(modelOnly), { provider: C, model: "claude-opus-5-5", effort: "medium", modeId: "auto" });
      assert.match(String(modelOnly.labels[ROUTE_LABEL]), /reason=explicit\+ladder tier=mid role=implement/);

      const effortOnly = await h.spawn({ provider: "claude", thinkingOptionId: "low" }, { labels: LABELS("Implement") });
      assert.deepEqual(landed(effortOnly), { provider: C, model: "claude-sonnet-5-5", effort: "low", modeId: "auto" });
      assert.match(String(effortOnly.labels[ROUTE_LABEL]), /reason=explicit\+ladder tier=mid role=implement/);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "role route at normal stakes: a caller model/effort equal to the route's pick is not explicit (reason=default, not laddered) (Gemini M1)",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      const same = await h.spawn(
        { provider: A, title: "same pick", model: "gemini-helium-high", thinkingOptionId: "high" },
        { labels: LABELS("Implement") },
      );
      // The caller already matches the normal Implement rung.
      assert.deepEqual(landed(same), { provider: A, model: "gemini-helium-high", effort: "high", modeId: "accept-edits" });
      assert.match(String(same.labels[ROUTE_LABEL]), /reason=default tier=mid role=implement why=ladder$/);
      assert.doesNotMatch(String(same.labels[ROUTE_LABEL]), /explicit/);
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "P5d C1: a saved v2 role changes where an Implement spawn lands (tier + provider order); the old name keeps today()",
  withEnv(async ({ profilesPath }) => {
    const h = harness({ cappedProviders: {} });
    try {
      const before = await h.spawn({ provider: "claude" }, { labels: LABELS("Implement") });
      assert.deepEqual(landed(before), { provider: A, model: "gemini-helium-high", effort: "high", modeId: "accept-edits" });
      // Owner saves Implement as a top-tier role that prefers Gemini first, with a cleared Gemini effort.
      const impl = structuredClone(ROLE_TABLE.implement);
      saveRoles(
        {
          implement: {
            ...impl,
            tier: "top",
            providers: [A, C, O],
            modes: { ...impl.modes, [A]: { modeId: "accept-edits", effort: null } },
          },
        },
        profilesPath,
      );
      const after = await h.spawn({ provider: "claude" }, { labels: LABELS("Implement") });
      assert.equal(after.config.provider, A, JSON.stringify(landed(after)));
      assert.equal(after.config.modeId, "accept-edits");
      assert.equal(after.labels.tier, "top");
      assert.match(String(after.labels[ROUTE_LABEL]), /tier=top role=implement/);
      // A cap on the first provider walks the saved order directly to claude (idea-3039: Implement never walks agy-claude).
      const capped = harness({ cappedProviders: capMap([A]) });
      try {
        const walked = await capped.spawn({ provider: "claude" }, { labels: LABELS("Implement") });
        assert.equal(walked.config.provider, C);
        assert.equal(walked.config.model, "claude-opus-5-5");
      } finally {
        capped.stop?.();
      }
    } finally {
      h.stop?.();
    }
  }),
);

test("R1 spawn-route units: roleSpawnProfile/roleSpawnConfig prefer = the arm's provider first, model from the ladder rung", () => {
  const neon = roleSpawnConfig("Implement", { profiles: USER_PROFILES, prefer: "antigravity-cli" });
  assert.deepEqual([neon.profileName, neon.spawnCfg.provider, neon.spawnCfg.model, neon.spawnCfg.modeId, neon.route.reason], ["Implement", A, "gemini-helium-high", "accept-edits", "default"]);
  // idea-3039: the Sonnet arm runs on direct claude (never agy-claude). Plain Implement uses Helium High.
  const sonnet = roleSpawnConfig("Implement", { profiles: USER_PROFILES, prefer: "claude" });
  assert.deepEqual([sonnet.spawnCfg.provider, sonnet.spawnCfg.model], [C, "claude-sonnet-5-5"]);
  for (const prefer of [undefined, "", "codex", "bogus"]) {
    const r = roleSpawnConfig("Implement", { profiles: USER_PROFILES, prefer });
    assert.deepEqual([r.spawnCfg.provider, r.spawnCfg.model], prefer === "codex" ? ["codex", "gpt-6.2-sol"] : [A, "gemini-helium-high"], String(prefer));
  }
  // A capped preferred family fails over along the role's own list (opencode-go Kimi first; never agy-claude), reason says so.
  const capped = roleSpawnProfile("Implement", { prefer: A, caps: [A] });
  assert.deepEqual([capped.profile.provider, capped.profile.model, capped.route.provider, capped.route.reason], [O, "opencode-go/kimi-k3.1-pro", OPENCODE_GO_POOL, "failover"]);
  // idea-2951: no independent Review family left -> an ordinary writer is admitted for a marked self-review;
  // tierA-security still refuses (hard gate: Tier A security review independence); idea-3379: tierA-invariant is admitted.
  const stranded = [A, AGY, "codex", OPENCODE_GO_POOL];
  for (const stakes of [undefined, "tierA-invariant"]) {
    const capped2 = roleSpawnProfile("Implement", { prefer: A, caps: stranded, stakes });
    assert.deepEqual([capped2.refusal, capped2.profile.provider, capped2.route.reviewAdmission], [undefined, C, "self-review"], String(stakes));
  }
  assert.equal(roleSpawnProfile("Implement", { prefer: A, caps: stranded, stakes: "tierA-security" }).refusal.code, "NO_ELIGIBLE_REVIEWER");
  // Stakes still pick the tier on the preferred family; the shared ROLE_TABLE is never mutated.
  assert.equal(roleSpawnProfile("Implement", { prefer: A, stakes: "tierA-invariant" }).profile.thinkingOptionId, "medium");
  assert.deepEqual(ROLE_TABLE.implement.providers, [A, C, "opencode-go", "codex"]);
  assert.equal(roleSpawnProfile("Implement - Sonnet", { prefer: A }), null, "old names never take a prefer");
});

test(
  "R1 hook: a role-name Implement spawn carrying vs.arm=neon runs on Gemini (ladder model), vs.arm=sonnet on Claude, plain on Helium High",
  withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      const run = (extra) => h.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { labels: LABELS("Implement", { stakes: "normal", "vs.profile-derived": "model,thinking", ...extra }) });
      const n = await run({ "vs.arm": "neon", "vs.model": "gemini-4-neon" });
      assert.deepEqual([n.config.provider, n.config.model, n.labels.profile], [A, "gemini-helium-high", "Implement"]);
      // idea-3039: the Sonnet arm uses direct claude. Plain Implement uses Helium High.
      for (const extra of [{ "vs.arm": "sonnet" }, {}]) {
        const s = await run(extra);
        assert.deepEqual([s.config.provider, s.config.model, s.labels.profile], extra["vs.arm"] ? [C, "claude-sonnet-5-5", "Implement"] : [A, "gemini-helium-high", "Implement"], JSON.stringify(extra));
      }
      // tierA stakes on the neon arm: top rung of the preferred family (arms only exist at normal, but the hook is pure routing).
      const t = await run({ "vs.arm": "neon", stakes: "tierA-invariant" });
      assert.equal(t.config.provider, A);
      // R8: vs.arm=flash routes a role-name Implement spawn onto the antigravity-cli cheap rung (gemini-helium-medium).
      const f = await run({ "vs.arm": "flash", "vs.model": "gemini-helium-medium" });
      assert.deepEqual([f.config.provider, f.config.model, f.labels.profile], [A, "gemini-helium-medium", "Implement"]);
      // X2: vs.arm=carbon runs gemini-4-carbon on antigravity-cli at normal; tierA keeps the top rung (never Carbon).
      const cb = await run({ "vs.arm": "carbon", "vs.model": "gemini-4-carbon" });
      assert.deepEqual([cb.config.provider, cb.config.model, cb.labels.profile], [A, "gemini-4-carbon", "Implement"]);
      for (const stakes of ["tierA-invariant", "tierA-security"]) {
        const ct = await run({ "vs.arm": "carbon", stakes });
        assert.doesNotMatch(String(ct.config.model), /carbon/, stakes);
      }
      // armtier-gate: a non-implementer role that merely carries vs.arm gets neither the arm's provider nor the cheap tier.
      const rv = (arm) => h.spawn({ provider: "claude" }, { labels: LABELS("Review", { stakes: "normal", "vs.arm": arm }) });
      const base = await h.spawn({ provider: "claude" }, { labels: LABELS("Review", { stakes: "normal" }) });
      for (const arm of ["flash", "neon", "carbon"]) {
        const r = await rv(arm);
        assert.deepEqual([r.config.provider, r.config.model], [base.config.provider, base.config.model], `Review + vs.arm=${arm} routes like plain Review`);
      }
    } finally {
      h.stop?.();
    }
    const hc = harness({ cappedProviders: capMap([A]) });
    try {
      // idea-3039: Implement never walks agy-claude; next eligible provider is opencode-go Kimi.
      const c = await hc.spawn({ provider: "claude" }, { labels: LABELS("Implement", { stakes: "normal", "vs.arm": "neon" }) });
      assert.deepEqual([c.config.provider, c.config.model], [O, "opencode-go/kimi-k3.1-pro"], "a capped arm provider fails over along the role list");
      const cf = await hc.spawn({ provider: "claude" }, { labels: LABELS("Implement", { stakes: "normal", "vs.arm": "flash" }) });
      assert.deepEqual([cf.config.provider, cf.config.model], [O, "opencode-go/kimi-k3.1-pro"], "a capped flash arm fails over along the role list");
      const cc = await hc.spawn({ provider: "claude" }, { labels: LABELS("Implement", { stakes: "normal", "vs.arm": "carbon" }) });
      assert.deepEqual([cc.config.provider, cc.config.model], [O, "opencode-go/kimi-k3.1-pro"], "a capped carbon arm fails over like neon");
    } finally {
      hc.stop?.();
    }
  }),
);

test("Claude coordinator spawns use the lane tier and honor named Opus profiles", withEnv(async () => {
  const h = harness({ cappedProviders: capMap([A, "codex"]) });
  try {
    for (const role of ["lead", "brainstorm"]) {
      for (const [lane, bsModel, bsTier] of [
        ["usage", "claude-sonnet-5-5", "mid"],
        ["release-desk", "claude-opus-5-5", "top"],
      ]) {
        const model = role === "lead" ? "claude-opus-5-6" : bsModel;
        const tier = role === "lead" ? "top" : bsTier;
        const out = await h.spawn({ provider: C }, { labels: LABELS(role, { role, lane }) });
        assert.equal(out.config.model, model, `${role}/${lane}`);
        assert.equal(out.labels.tier, tier);
        assert.equal(roleSpawnConfig(role, { profiles: USER_PROFILES, lane, override: { provider: C } }).spawnCfg.model, model);
      }
      const opusProfile = role === "lead" ? "Lead - Claude" : "Brainstorm - Claude";
      const pinned = await h.spawn({ provider: C }, { labels: LABELS(opusProfile, { role, lane: "usage" }) });
      assert.equal(pinned.config.model, role === "lead" ? "claude-opus-5-6" : "claude-opus-5-5");
    }
  } finally {
    h.stop?.();
  }
}));

test("lead handoff migrates inherited Claude labels and honors named Opus overrides", withEnv(async ({ profilesPath }) => {
  for (const lane of ["usage", "bug-chaser"]) {
    const opts = { cappedProviders: [] };
    const expected = "Lead - Claude";
    const old = { provider: "claude", labels: { lane, profile: "Lead - Claude" } };
    const failedOver = { provider: A, labels: { lane, profile: "Lead - Gemini", "vs.failover-from": "Lead - Claude" } };
    assert.equal(resolveLeadProfile(old, profilesPath, opts).profileName, expected);
    assert.equal(resolveLeadProfile(failedOver, profilesPath, opts).profileName, expected);
    assert.equal(resolveLeadProfile(old, profilesPath, { ...opts, requestedProfile: "Lead - Claude" }).profileName, "Lead - Claude");
  }
}));

test("Review ceiling refuses unauthorized explicit model pins, admits authorized ones and preserves Tier A overrides", withEnv(async () => {
  const h = harness({ cappedProviders: {} });
  // idea-3382: only the hook's own grant lifts the ceiling below tierA; a worker caller with a reason has none.
  const refused = { code: "REVIEW_OVERRIDE_UNAUTHORIZED" };
  const worker = { kind: "agent", id: "rn-w", role: "worker", team: "vibesquad", lane: "vibesquad" };
  try {
    for (const name of ["Review", "UX Review", "UX Reviewer - Opus"]) {
      for (const stakes of ["normal", "mechanical"]) {
        for (const [provider, model] of [[C, "opus"], [A, "claude-opus-5-5-high"], [C, "claude-fable-5-2"]]) {
          const reasonLabels = { "vs.override-reason": "check", "vs.writer-family": "glm" };
          await assert.rejects(() => h.spawnAs(worker, { provider, model }, { labels: LABELS(name, { stakes, ...reasonLabels }) }), refused);
          await assert.rejects(() => h.spawnAs(worker, { provider }, {
            env: { VS_PROFILE: name, VS_STAKES: stakes, VS_OVERRIDE_REASON: "check", VS_WRITER_FAMILY: "glm", [ROUTE_OVERRIDE_ENV]: `provider=${provider} model=${model}` },
          }), refused);
          // The owner's authorized pin runs on the pinned provider + model (the old name too), and the attested model the
          // writer/reviewer family checks read names that launch model.
          const out = await h.spawn({ provider }, {
            env: { VS_PROFILE: name, VS_STAKES: stakes, [ROUTE_OVERRIDE_ENV]: `provider=${provider} model=${model}` },
          });
          const at = `${name} ${stakes} ${provider}/${model}`;
          assert.equal(out.config.model.split("/").at(-1), model.split("/").at(-1), at);
          assert.equal(out.config.provider, provider, at);
          assert.equal(out.labels["vs.attested-model"], out.config.model, at);
        }
      }
    }
    for (const stakes of ["tierA-security", "tierA-invariant"]) {
      const model = "claude-fable-5-2";
      const out = await h.spawn({ provider: C, model }, { labels: LABELS("UX Review", { stakes, ...OV(C, model) }) });
      assert.equal(out.config.model, model);
    }
  } finally {
    h.stop();
  }
}));

test("legacy UX Opus profile lowers to Sonnet and retains the Tier A Opus route", withEnv(async () => {
  const h = harness({ cappedProviders: {} });
  try {
    for (const stakes of STAKES_VALUES) {
      const out = await h.spawn({ provider: C, model: "claude-opus-5-5" }, {
        labels: LABELS("UX Reviewer - Opus", { stakes, "vs.profile-derived": "model" }),
      });
      const tierA = stakes.startsWith("tierA");
      assert.equal(out.config.model, tierA ? "claude-opus-5-5" : "claude-sonnet-5-5", stakes);
      assert.match(out.labels[ROUTE_LABEL], new RegExp(`tier=${tierA ? "top" : "mid"} role=ux-review`));
      assert.doesNotMatch(out.labels[ROUTE_LABEL], /shadow=/);
    }
  } finally {
    h.stop();
  }
}));

test("OpenCode vendor-prefixed Opus and Fable review pins need Tier A or the hook's own grant", withEnv(async () => {
  const h = harness({ cappedProviders: {} });
  const refused = { code: "REVIEW_OVERRIDE_UNAUTHORIZED" };
  const worker = { kind: "agent", id: "rn-w", role: "worker", team: "vibesquad", lane: "vibesquad" };
  try {
    for (const model of ["anthropic/claude-opus-5-5", "claude/claude-opus-5-5", "anthropic/claude-fable-5-2"]) {
      for (const stakes of ["normal", "mechanical"]) {
        const extra = { stakes, "vs.override-reason": "check", "vs.writer-family": "glm" };
        await assert.rejects(() => h.spawnAs(worker, { provider: O, model }, { labels: LABELS("Review", extra) }), refused);
        await assert.rejects(() => h.spawnAs(worker, { provider: O }, { labels: LABELS("Review", { ...extra, ...OV(O, model) }) }), refused);
        // idea-3382: the owner's authorized pin (this fixture's caller) runs as pinned below tierA.
        const out = await h.spawn({ provider: O }, { labels: LABELS("Review", { stakes, ...OV(O, model) }) });
        assert.deepEqual([out.config.provider, out.config.model], [O, model], `${model} ${stakes}`);
      }
      const out = await h.spawn({ provider: O, model }, {
        labels: LABELS("Review", { stakes: "tierA-invariant", ...OV(O, model) }),
      });
      assert.deepEqual([out.config.provider, out.config.model], [O, model]);
    }
  } finally {
    h.stop();
  }
}));

test("stored legacy UX Review on Antigravity uses the Antigravity Sonnet model below Tier A", withEnv(async () => {
  const h = harness({ cappedProviders: {} });
  try {
    for (const stakes of ["normal", "mechanical"]) {
      const out = await h.spawn({ provider: A, model: "claude-opus-5-5-high" }, {
        labels: LABELS("UX Reviewer - Opus", { stakes, "vs.profile-derived": "model" }),
      });
      assert.deepEqual([out.config.provider, out.config.model], [A, "claude-sonnet-5-5-medium"]);
    }
  } finally {
    h.stop();
  }
}, [...USER_PROFILES, {
  name: "UX Reviewer - Opus",
  role: "worker",
  provider: A,
  model: "claude-opus-5-5-high",
  modeId: "accept-edits",
  thinkingOptionId: "high",
}]));

test("fuzzy failover applies the same provider and model that admission reserves", withEnv(async () => {
  const source = USER_PROFILES.find(p => p.name === "Lead - Gemini");
  const target = DEFAULT_TIER_LADDER[C].top;
  const slots = createDispatchSlots();
  let create;
  const stop = createPlugin({
    startWatcher: false, dispatchSlots: slots, cappedProviders: capMap([A]),
    usageProviders: [{ id: C, usedPct: 5 }],
  })({
    before(name, fn) { if (name === "agent.create") create = fn; return () => {}; },
    on() { return () => {}; },
  });
  try {
    const result = await create({ request: {
      config: { cwd: CWD, provider: source.provider, model: source.model, title: source.name + " inferred" },
      labels: { role: "lead" },
    } });
    assert.equal(result.config.provider, C);
    // 12-22 owner Lead 5.6 default: a Lead failing over onto Claude runs the Lead rung head (Opus 5.6), not the tier rung.
    assert.equal(target.model, "claude-opus-5-5");
    assert.equal(result.config.model, "claude-opus-5-6");
    assert.equal(slots.state(C, "lead", true).count, 1);
    assert.equal(slots.state(A, "lead", true).count, 0);
  } finally { stop(); }
}));

test("W1: move a writer off the last Review family; idea-2951 admits a pin and a stranded chain for self-review (Tier A refuses)", withEnv(async ({ profilesPath, vsHome }) => {
  const h = harness({ cappedProviders: {} });
  const selfReview = (out, at) => {
    assert.equal(out.config.provider, "codex", at);
    assert.equal(out.labels["vs.review-admission"], "self-review", at);
  };
  try {
    const review = { ...ROLE_TABLE.review, providers: ["codex"] };
    saveRoles({ review, implement: { ...ROLE_TABLE.implement, providers: ["codex", A] } }, profilesPath);
    const out = await h.spawn({ provider: C }, { labels: LABELS("Implement") });
    assert.notEqual(out.config.provider, "codex");
    assert.match(out.labels[ROUTE_LABEL], /reason=review-coverage/);
    selfReview(await h.spawn({ provider: C }, { labels: LABELS("Implement", OV("codex")) }), "pin");
    saveRoles({ review, implement: { ...ROLE_TABLE.implement, providers: ["codex"] } }, profilesPath);
    selfReview(await h.spawn({ provider: C }, { labels: LABELS("Implement") }), "stranded chain");
    // tierA-security keeps the refusal (hard gate: Tier A security review independence); idea-3379: tierA-invariant is
    // admitted for the binding same-family review like normal stakes.
    selfReview(await h.spawn({ provider: C }, { labels: LABELS("Implement", { stakes: "tierA-invariant" }) }), "tierA-invariant");
    await assert.rejects(h.spawn({ provider: C }, { labels: LABELS("Implement", { stakes: "tierA-security" }) }), { code: "NO_ELIGIBLE_REVIEWER", writerFamily: "codex" });

    // A legacy profile with a caller override bypasses role routing; the final admission admits it too.
    selfReview(await h.spawn({
      provider: "codex", model: DEFAULT_TIER_LADDER.codex.mid.model,
    }, { labels: LABELS("Work Order - DSP", { "profile-override": "1" }) }), "legacy override");

    const lines = readFileSync(join(vsHome, "teams", "vibesquad", "log.jsonl"), "utf8")
      .trim().split("\n").map(JSON.parse).filter(entry => entry.type === "metric").map(entry => entry.text);
    assert.deepEqual(lines.filter(t => t.startsWith("reviewer-ineligible=")), [
      "reviewer-ineligible=codex action=rerouted",
      "reviewer-ineligible=codex action=refused",
    ]);
    const admitted = lines.filter(t => t.startsWith("review-admission: admitted writer=codex"));
    assert.equal(admitted.length, 4, lines.join("\n"));
    for (const t of admitted) assert.match(t, /reason=no-independent-reviewer mode=self-review spot-check=after-merge$/);
  } finally {
    h.stop?.();
  }
}));

test("beforeAgentCreate stamps the studio work id and refuses workers at the cap", withEnv(async () => {
  const { setStudioCaps, recordWorkSpend } = await import("../server/studio-allocator.mjs");
  const { createWork } = await import("../server/studio-scheduler.mjs");
  const opts = { homeDir: process.env.VIBESQUAD_HOME, appendLog() {} };
  const h = harness({ cappedProviders: {} });
  try {
    await setStudioCaps({ spendCapUsd: 2 }, opts);
    const w = await createWork({ project: "vibesquad", lane: "vibesquad", kind: "deliver" }, opts);
    const spawn = () => h.spawn({ provider: C }, { labels: LABELS("Implement") });
    const out = await spawn();
    assert.equal(out.labels["vs.work-id"], w.workId);
    await recordWorkSpend(w.workId, { usd: 2 }, opts);
    await assert.rejects(spawn(), { code: "SPEND_CAP", spawnRefused: true });
    await assert.rejects(h.spawn({ provider: C }, { labels: LABELS("Implement", { kind: "idea" }) }),
      { code: "SPEND_CAP", spawnRefused: true });
  } finally {
    await h.stop();
  }
}));

test("Implement keeps the caller's advertised Carbon model when Antigravity omits its default rung", withEnv(async ({ profilesPath }) => {
  const provider = "antigravity-cli";
  const model = "gemini-4-carbon";
  saveRoles({ implement: { ...ROLE_TABLE.implement, providers: [provider, "codex"] } }, profilesPath);
  const h = harness({ cappedProviders: {} });
  try {
    await probeModelLists({
      refresh: true,
      resolveImpl: command => ({ file: command, args: [] }),
      execImpl: (_file, _args, _options, callback) => callback(null, `${model}\tCarbon\n`),
    });
    const defaults = await h.spawn({ provider }, { labels: LABELS("Implement") });
    assert.deepEqual([defaults.config.provider, defaults.config.model], ["codex", "gpt-6.2-sol"]);
    const caller = await h.spawn({ provider, model }, { labels: LABELS("Implement") });
    assert.deepEqual([caller.config.provider, caller.config.model], [provider, model]);
    const qualified = await h.spawn({ provider: `${provider}/${model}` }, { labels: LABELS("Implement") });
    assert.deepEqual([qualified.config.provider, qualified.config.model], [provider, model]);
  } finally {
    clearModelProbeCache();
    await h.stop();
  }
}));

test("role routing skips a provider when its cached CLI list omits the rung", async t => {
  const provider = "antigravity-cli";
  t.after(clearModelProbeCache);
  const opts = { prefer: provider };
  const initial = roleSpawnProfile("Implement", opts).profile;
  assert.equal(initial.provider, provider);

  async function advertise(model) {
    await probeModelLists({
      refresh: true,
      resolveImpl: command => ({ file: command, args: [] }),
      execImpl: (_file, _args, _options, callback) => callback(null, `${model}\tModel\n`),
    });
  }
  await advertise(initial.model);
  assert.equal(roleSpawnProfile("Implement", opts).profile.model, initial.model);
  await advertise("gemini-4-neon");
  assert.equal(roleSpawnProfile("Implement", opts).profile.model, "gemini-4-neon");
  await advertise("gemini-unrelated");
  assert.notEqual(roleSpawnProfile("Implement", opts).profile.provider, provider);
  const pinned = roleSpawnProfile("Implement", { ...opts, override: { provider, model: initial.model } });
  assert.notEqual(pinned.profile.provider, provider);
  assert.equal(pinned.override.hopped, true);

  const h = harness();
  try {
    const req = await h.spawn({ provider, model: initial.model }, { labels: LABELS("Implement") });
    assert.notEqual(req.config.provider, provider);
    assert.notEqual(req.config.model, initial.model);
  } finally {
    h.stop();
  }
});

test("W1 admits a Codex writer while an independent Review pool has temporary headroom", t => withEnv(async ({ profilesPath }) => {
  let now = Date.parse("2026-12-17T06:59:59.999Z");
  t.mock.method(Date, "now", () => now);
  saveRoles({
    implement: { ...ROLE_TABLE.implement, providers: ["codex"] },
    review: { ...ROLE_TABLE.review, providers: [C, A] },
  }, profilesPath);
  const h = harness({
    cappedProviders: { [AGY]: { capped: true } },
    usageProviders: [{ id: "codex", usedPct: 10 }, { id: C, usedPct: 96 }, { id: A, usedPct: 97 }],
  });
  try {
    const spawn = () => h.spawn({ provider: "codex" }, { labels: LABELS("Implement") });
    assert.equal((await spawn()).config.provider, "codex");
    now = Date.parse("2026-12-17T07:00:00.000Z");
    assert.equal((await spawn()).config.provider, "codex");
    now = Date.parse("2026-12-19T22:32:05.000Z");
    // idea-2951: headroom gone -> admitted for a marked self-review, not refused; tierA-security still refuses
    // (idea-3379: tierA-invariant is admitted like normal stakes).
    const out = await spawn();
    assert.deepEqual([out.config.provider, out.labels["vs.review-admission"]], ["codex", "self-review"]);
    const inv = await h.spawn({ provider: "codex" }, { labels: LABELS("Implement", { stakes: "tierA-invariant" }) });
    assert.deepEqual([inv.config.provider, inv.labels["vs.review-admission"]], ["codex", "self-review"]);
    await assert.rejects(h.spawn({ provider: "codex" }, { labels: LABELS("Implement", { stakes: "tierA-security" }) }),
      { code: "NO_ELIGIBLE_REVIEWER", writerFamily: "codex" });
  } finally {
    h.stop();
  }
})());

test("explicit xAI spawn fails closed, warns at 80%, stops at 100%", withEnv(async ({ vsHome, profilesPath }) => {
  const h = harness({ cappedProviders: {} });
  const model = "xai/grok-4.7";
  const spawn = () => h.spawn({ provider: O, model }, { labels: { role: "worker" } });
  try {
    await assert.rejects(h.spawn({ provider: O, model }, { labels: LABELS("Implement", OV(O, model)) }),
      { reason: "model-disabled", spawnRefused: true });
    await assert.rejects(spawn, { reason: "xai-no-budget", spawnRefused: true });
    await assert.rejects(h.spawn({ provider: O + "/" + model }), { reason: "xai-no-budget" });
    writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { budgets: { "opencode-xai": { usdMonth: 10 } } } }));
    await assert.rejects(h.spawn({ provider: O, model: "xai/grok-4.30" }, { labels: { role: "worker" } }),
      { reason: "xai-model-unpriced", spawnRefused: true });
    const dir = join(vsHome, "runner", "agents");
    mkdirSync(dir, { recursive: true });
    const run = join(dir, "fixture.jsonl");
    const turn = costUsd => JSON.stringify({ type: "turn_done", ts: Date.now(), costUsd }) + "\n";
    writeFileSync(run, JSON.stringify({ type: "created", provider: O, model }) + "\n" + turn(7));
    // Budget warnings still apply to metered runs, but a budget cannot enable an off row.
    const warning = () => checkPoolBudget("opencode-xai", vsHome, model);
    assert.equal(await warning(), "");
    // idea-3109 r8 M1: a pin of an off row refuses as off (MODEL_DISABLED) ahead of catalog availability.
    await assert.rejects(spawn, { reason: "model-disabled", code: "MODEL_DISABLED", spawnRefused: true });
    writeFileSync(run, turn(8), { flag: "a" });
    assert.match(await warning(), /budget-warning=80%/);
    writeFileSync(run, turn(10), { flag: "a" });
    await assert.rejects(spawn, { reason: "xai-budget-exhausted", spawnRefused: true });
    writeFileSync(join(vsHome, "runner", "usage-ledger.jsonl"), "{broken");
    await assert.rejects(spawn, { reason: "xai-usage-unavailable", spawnRefused: true });
  } finally {
    h.stop();
  }
}));

test("idea-3109 r3 H1: named Lead - Claude at Tier A stakes with Claude capped lands on codex/gpt-6.2-sol even when Astra is off or manual-only", withEnv(async ({ profilesPath }) => {
  for (const astraMode of [null, "off", "manual-only"]) {
    writeFileSync(profilesPath, JSON.stringify({
      profiles: USER_PROFILES,
      ...(astraMode ? { providers: { modelModes: { "gpt-6.3-astra": astraMode } } } : {}),
    }), "utf8");
    const h = harness({ cappedProviders: capMap([C]) });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const out = await h.spawn({ provider: C }, { labels: LABELS("Lead - Claude", { stakes }) });
        assert.deepEqual(landed(out), row("codex", "gpt-6.2-sol", "medium", "default"), `astra=${astraMode} stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Codex", `astra=${astraMode} stakes=${stakes}`);
        assert.doesNotMatch(String(out.labels?.[ROUTE_LABEL] ?? ""), /shadow=/, `astra=${astraMode} stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }
}));

test("idea-3109 r3 H2: saved Lead - Gemini pinned to Hydrogen falls back to Neon when Claude and Codex are capped", withEnv(async () => {
  const h = harness({ cappedProviders: capMap([C, "codex"]) });
  try {
    const out = await h.spawn({ provider: C }, { labels: LABELS("Lead - Claude") });
    assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"));
    assert.equal(out.labels.profile, "Lead - Gemini");
  } finally {
    h.stop();
  }
}, USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-hydrogen-medium" } : p))));

test("idea-3109 r4 H1: saved Lead - Codex pinned to Astra fails over to Neon at Tier A when Claude is capped and Sol is off or manual-only", withEnv(async ({ profilesPath }) => {
  const savedProfiles = [
    ...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"),
    { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "medium", notes: "Pinned to Astra" },
  ];
  for (const solMode of ["off", "manual-only"]) {
    writeFileSync(profilesPath, JSON.stringify({
      profiles: savedProfiles,
      providers: { modelModes: { "gpt-6.2-sol": solMode } },
    }), "utf8");
    const h = harness({ cappedProviders: capMap([C]) });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const out = await h.spawn({ provider: "codex" }, { labels: LABELS("Lead - Codex", { role: "lead", stakes }) });
        assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"), `sol=${solMode} stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Gemini", `sol=${solMode} stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }
}));

test("idea-3109 r4 M1: legacy Lead - Claude with Claude capped, no Codex quota sample, and Gemini at 20% launches Sol with no shadow mismatch", withEnv(async () => {
  const h = harness({
    cappedProviders: {},
    usageProviders: [
      { id: C, status: "exhausted", usedPct: 100 },
      { id: A, status: "ok", usedPct: 20, remainingPct: 80 },
    ],
  });
  try {
    for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
      const out = await h.spawn({ provider: C }, { labels: LABELS("Lead - Claude", { role: "lead", stakes }) });
      assert.deepEqual(landed(out), row("codex", "gpt-6.2-sol", "medium", "default"), `stakes=${stakes}`);
      assert.equal(out.labels.profile, "Lead - Codex", `stakes=${stakes}`);
      assert.doesNotMatch(String(out.labels?.[ROUTE_LABEL] ?? ""), /shadow=/, `stakes=${stakes}: ${out.labels?.[ROUTE_LABEL]}`);
    }
  } finally {
    h.stop();
  }
}));

test("idea-3109 r5 M1: explicit Lead/Brainstorm - Sonnet omitted from saved profiles still resolves the shipped Sonnet profile", withEnv(async () => {
  const h = harness();
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.error = (...a) => logs.push(a.join(" "));
  try {
    for (const [name, role] of [["Lead - Sonnet", "lead"], ["Brainstorm - Sonnet", "brainstorm"]]) {
      logs.length = 0;
      const out = await h.spawn({ provider: C }, { labels: LABELS(name, { role }) });
      assert.equal(out.config.provider, C, name);
      assert.equal(out.config.model, "claude-sonnet-5-5", name);
      assert.ok(!logs.some((l) => l.includes("caller settings kept")), `${name}: ${logs.join("\n")}`);
    }
  } finally {
    console.log = origLog;
    console.error = origErr;
    h.stop();
  }
}, USER_PROFILES.filter((p) => !/^(Lead|Brainstorm) - Sonnet$/.test(p.name))));

test("idea-3109 r6 H1: saved Lead - Codex pinned to Astra (off or manual-only) launches codex/Sol at Tier A with Claude and Gemini capped", withEnv(async ({ profilesPath }) => {
  const savedProfiles = [
    ...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"),
    { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "medium", notes: "Pinned to Astra" },
  ];
  for (const astraMode of ["off", "manual-only"]) {
    writeFileSync(profilesPath, JSON.stringify({ profiles: savedProfiles, providers: { modelModes: { "gpt-6.3-astra": astraMode } } }), "utf8");
    const h = harness({ cappedProviders: capMap([C, A]) });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const out = await h.spawn({ provider: "codex" }, { labels: LABELS("Lead - Codex", { role: "lead", stakes }) });
        assert.equal(out.config.provider, "codex", `astra=${astraMode} stakes=${stakes}`);
        assert.equal(out.config.model, "gpt-6.2-sol", `astra=${astraMode} stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Codex", `astra=${astraMode} stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }
}));

// r15 H2: the pin differs from the saved (shipped Sol) Lead - Codex model; an echo of a saved Astra is no pin (r15 echo test).
test("idea-3109 r6 M1: explicit gpt-6.3-astra on Lead - Codex (saved Sol) at Tier A stays on codex/Astra when Sol is off or manual-only", withEnv(async ({ profilesPath }) => {
  const savedProfiles = USER_PROFILES;
  for (const solMode of ["off", "manual-only"]) {
    writeFileSync(profilesPath, JSON.stringify({ profiles: savedProfiles, providers: { modelModes: { "gpt-6.2-sol": solMode } } }), "utf8");
    const h = harness({ cappedProviders: {} });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const out = await h.spawn({ provider: "codex", model: "gpt-6.3-astra" }, { labels: LABELS("Lead - Codex", { role: "lead", stakes }) });
        assert.equal(out.config.provider, "codex", `sol=${solMode} stakes=${stakes}`);
        assert.equal(out.config.model, "gpt-6.3-astra", `sol=${solMode} stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Codex", `sol=${solMode} stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }
}));

test("idea-3109 r7 H1: Lead handoff with Claude+Gemini capped and saved Lead - Codex on an off Astra launches the shipped codex/Sol through before.agent.create", withEnv(async ({ profilesPath }) => {
  const savedProfiles = [
    ...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"),
    { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "medium", notes: "Pinned to Astra" },
  ];
  writeFileSync(profilesPath, JSON.stringify({ profiles: savedProfiles, providers: { modelModes: { "gpt-6.3-astra": "off" } } }), "utf8");
  const caps = [C, A];
  const noDisk = { cappedProvidersPath: join(profilesPath, "..", "no-caps.json") };
  const oldLead = { provider: "codex", model: "gpt-6.3-astra", labels: { profile: "Lead - Codex", role: "lead", lane: "vibesquad" } };
  const { profileName, spawnCfg } = resolveLeadProfile(oldLead, profilesPath, { ...noDisk, cappedProviders: caps });
  assert.deepEqual([profileName, spawnCfg.provider, spawnCfg.model], ["Lead - Codex", "codex", "gpt-6.2-sol"]);
  const h = harness({ cappedProviders: capMap(caps) });
  try {
    for (const stakes of [undefined, "tierA-invariant"]) {
      const env = { VS_ROLE: "lead", VS_PROFILE: profileName, ...(stakes ? { VS_STAKES: stakes } : {}) };
      const out = await h.spawn(
        { provider: spawnCfg.provider, model: spawnCfg.model, modeId: spawnCfg.modeId, thinkingOptionId: spawnCfg.thinkingOptionId, title: "Lead successor" },
        { env, labels: LABELS(profileName, { role: "lead", ...(stakes ? { stakes } : {}) }) },
      );
      assert.equal(out.config.provider, "codex", `stakes=${stakes}`);
      assert.equal(out.config.model, "gpt-6.2-sol", `stakes=${stakes}`);
    }
  } finally {
    h.stop();
  }
}));

const SAVED_ASTRA_CODEX = [
  ...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"),
  { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "medium", notes: "Pinned to Astra" },
];

test("idea-3109 r7 M1: explicit gpt-6.3-astra pin on named Tier A Lead - Codex passes final admission when Astra is manual-only and Sol is off; Astra off still refuses", withEnv(async ({ profilesPath }) => {
  for (const astraMode of ["manual-only", "off"]) {
   // r15 H2: only a pin that differs from the saved model is explicit (SAVED_ASTRA_CODEX echoes: r15 echo test below).
   for (const saved of [USER_PROFILES]) {
    writeFileSync(profilesPath, JSON.stringify({ profiles: saved, providers: { modelModes: { "gpt-6.2-sol": "off", "gpt-6.3-astra": astraMode } } }), "utf8");
    const h = harness({ cappedProviders: {} });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const spawn = h.spawn({ provider: "codex", model: "gpt-6.3-astra" }, { labels: LABELS("Lead - Codex", { role: "lead", stakes }) });
        if (astraMode === "off") {
          const err = await spawn.then((o) => ({ code: "LAUNCHED", message: `launched ${o.config.provider}/${o.config.model}` }), (e) => e);
          assert.equal(err.code, "MODEL_DISABLED", `astra=off saved=${saved === SAVED_ASTRA_CODEX} stakes=${stakes}: ${err.message}`);
          continue;
        }
        const out = await spawn;
        assert.equal(out.config.provider, "codex", `astra=${astraMode} stakes=${stakes}`);
        assert.equal(out.config.model, "gpt-6.3-astra", `astra=${astraMode} stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Codex", `astra=${astraMode} stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
    }
  }
}));

test("idea-3109 r8 H1: Lead handoff with Claude+Gemini capped and active saved Lead - Codex on Astra launches resolved codex/Sol at normal stakes", withEnv(async ({ profilesPath }) => {
  writeFileSync(profilesPath, JSON.stringify({ profiles: SAVED_ASTRA_CODEX, providers: { modelModes: { "gpt-6.3-astra": "active" } } }), "utf8");
  const caps = [C, A];
  const noDisk = { cappedProvidersPath: join(profilesPath, "..", "no-caps.json") };
  const oldLead = { provider: C, model: "claude-opus-5-5", labels: { profile: "Lead - Claude", role: "lead", lane: "vibesquad" } };
  const { profileName, spawnCfg } = resolveLeadProfile(oldLead, profilesPath, { ...noDisk, cappedProviders: caps });
  assert.deepEqual([profileName, spawnCfg.provider, spawnCfg.model], ["Lead - Codex", "codex", "gpt-6.2-sol"]);
  const h = harness({ cappedProviders: capMap(caps) });
  try {
    const out = await h.spawn(
      { provider: spawnCfg.provider, model: spawnCfg.model, modeId: spawnCfg.modeId, thinkingOptionId: spawnCfg.thinkingOptionId, title: "Lead successor" },
      { env: { VS_ROLE: "lead", VS_PROFILE: profileName }, labels: LABELS(profileName, { role: "lead" }) },
    );
    assert.equal(out.config.provider, "codex");
    assert.equal(out.config.model, "gpt-6.2-sol");
    assert.equal(out.labels.profile, "Lead - Codex");
  } finally {
    h.stop();
  }
}));

test("idea-3109 r8 M1: explicit gpt-6.3-astra pin on Lead - Codex (saved Sol) refuses MODEL_DISABLED when Astra is off even with a Sol-only Codex catalog", withEnv(async ({ profilesPath }) => {
  writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { "gpt-6.3-astra": "off" } } }), "utf8");
  modelProbeCache.set("codex", { at: Date.now(), value: { models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol" }], source: "probe", at: Date.now() } });
  const h = harness({ cappedProviders: {} });
  try {
    for (const stakes of [undefined, "tierA-security", "tierA-invariant"]) {
      const err = await h.spawn(
        { provider: "codex", model: "gpt-6.3-astra" },
        { labels: LABELS("Lead - Codex", { role: "lead", ...(stakes ? { stakes } : {}) }) },
      ).then((o) => ({ code: "LAUNCHED", message: `launched ${o.config.provider}/${o.config.model}` }), (e) => e);
      assert.equal(err.code, "MODEL_DISABLED", `stakes=${stakes}: ${err.message}`);
    }
  } finally {
    clearModelProbeCache();
    h.stop();
  }
}));

test("idea-3109 r10b M1: named Worker - Opus with a Sonnet caller model launches Opus (field=model audit) and ignores Sonnet off", withEnv(async ({ profilesPath, vsHome }) => {
  const savedProfiles = [
    ...USER_PROFILES.filter((p) => p.name !== "Worker - Opus"),
    { name: "Worker - Opus", role: "worker", provider: C, model: "claude-opus-5-5", modeId: "bypassPermissions", thinkingOptionId: "high" },
  ];
  const modelMetrics = () => readFileSync(join(vsHome, "teams", "vibesquad", "log.jsonl"), "utf8")
    .trim().split("\n").map(JSON.parse)
    .filter((e) => e.type === "metric" && e.text.startsWith("profile-override") && e.text.includes("field=model"))
    .map((e) => e.text);
  for (const sonnetMode of ["active", "off"]) {
    const providers = sonnetMode === "off" ? { modelModes: { "claude-sonnet-5-5": "off" } } : {};
    writeFileSync(profilesPath, JSON.stringify({ profiles: savedProfiles, providers }), "utf8");
    const h = harness({ cappedProviders: {} });
    try {
      const out = await h.spawn(
        { provider: C, model: "claude-sonnet-5-5", title: `opus worker ${sonnetMode}` },
        { labels: LABELS("Worker - Opus") },
      ).catch((e) => assert.fail(`sonnet=${sonnetMode}: ${e.code} ${e.message}`));
      assert.equal(out.config.provider, C, `sonnet=${sonnetMode}`);
      assert.equal(out.config.model, "claude-opus-5-5", `sonnet=${sonnetMode}`);
      assert.ok(
        modelMetrics().some((t) => t.includes(`agent=opus worker ${sonnetMode}`) && t.includes("caller=claude-sonnet-5-5") && t.includes("profile=claude-opus-5-5")),
        `sonnet=${sonnetMode}: ${modelMetrics().join("\n")}`,
      );
    } finally {
      h.stop();
    }
  }
}));

test("idea-3109 r11 H1: UI default Overlord launch (skyZonesLogic Lead - Claude + Opus) fails over through before.agent.create when Opus is off or manual-only", withEnv(async ({ profilesPath }) => {
  const leadClaude = USER_PROFILES.find((p) => p.name === "Lead - Claude");
  assert.equal(leadClaude?.model, "claude-opus-5-5");
  const hubView = {
    team: { id: "vibesquad", name: "VibeSquad", color: "#fff", lanes: [] },
    lanes: [],
    members: [{
      agent: { id: "buddy", title: "buddy", status: "idle", updatedAt: "2026-12-21T00:00:00Z", archivedAt: null, labels: { lane: "vibesquad" }, createdAt: "2026-12-21T00:00:00Z", cwd: CWD },
      attention: null, kind: "brainstorm", agentType: "brainstorm", laneId: "vibesquad",
    }],
  };
  const cases = [
    // 12-22 owner Lead 5.6 default: with only Opus 5.5 off the Lead runs Opus 5.6; with both Opus lines off it fails over.
    [{ "claude-opus-5-5": "off" }, C, "claude-opus-5-6"],
    [{ "claude-opus-5-5": "manual-only" }, C, "claude-opus-5-6"],
    [{ "claude-opus-5-5": "off", "claude-opus-5-6": "off" }, "codex", "gpt-6.2-sol"],
    [{ "claude-opus-5-5": "manual-only", "claude-opus-5-6": "manual-only" }, "codex", "gpt-6.2-sol"],
    [{ "claude-opus-5-5": "off", "claude-opus-5-6": "off", "gpt-6.2-sol": "off" }, A, "gemini-4-neon"],
  ];
  for (const [modelModes, wantProvider, wantModel] of cases) {
    writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes } }), "utf8");
    const h = harness({ cappedProviders: {} });
    const tag = JSON.stringify(modelModes);
    try {
      let out;
      await spinUpOverlord(hubView, {
        profile: leadClaude,
        spawn: async (req) => {
          assert.equal(req.model, "claude-opus-5-5", tag);
          assert.equal(req.labels["vs.profile-derived"], leadClaude.thinkingOptionId ? "model,thinking" : "model", tag);
          const { labels, prompt: _p, approvalPolicy: _a, sandbox: _s, shareMcp: _m, ...config } = req;
          out = await h.spawn(config, { labels, env: spawnEnvFor(labels, req.provider) })
            .catch((e) => assert.fail(`${tag}: ${e.code} ${e.message}`));
          return { id: "overlord" };
        },
      });
      assert.equal(out.config.provider, wantProvider, tag);
      assert.equal(out.config.model, wantModel, tag);
    } finally {
      h.stop();
    }
  }
}));

// r15 H2 supersedes r11: a caller model equal to the saved profile model is an echo and resolves like omission; only a
// caller model that differs from the saved one (or a route override) is an explicit pin.
test("idea-3109 r11 H1 guard + r15 H2: an unmarked echo of Lead - Claude's Opus resolves like omission; a differing off pin refuses MODEL_DISABLED", withEnv(async ({ profilesPath }) => {
  writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { "claude-opus-5-5": "off", "claude-sonnet-5-5": "off" } } }), "utf8");
  const h = harness({ cappedProviders: {} });
  try {
    const omitted = await tryPm(h.spawn({ provider: C, title: "Overlord" }, { labels: LABELS("Lead - Claude", { role: "lead" }) }));
    const echoed = await tryPm(h.spawn({ provider: C, model: "claude-opus-5-5", title: "Overlord" }, { labels: LABELS("Lead - Claude", { role: "lead" }) }));
    assert.equal(echoed, omitted);
    const err = await h.spawn({ provider: C, model: "claude-sonnet-5-5", title: "Overlord" }, { labels: LABELS("Lead - Claude", { role: "lead" }) })
      .then((o) => ({ code: "LAUNCHED", message: `launched ${o.config.provider}/${o.config.model}` }), (e) => e);
    assert.equal(err.code, "MODEL_DISABLED", err.message);
  } finally {
    h.stop();
  }
}));

test("idea-3109 r12 M1: Lead - Sonnet with Sonnet off and Opus active dispatches claude/claude-opus-5-6 (12-22 Lead default) with no shadow mismatch at normal and Tier A", withEnv(async ({ profilesPath }) => {
  writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { "claude-sonnet-5-5": "off", "claude-opus-5-5": "active" } } }), "utf8");
  const h = harness({ cappedProviders: {} });
  try {
    for (const stakes of ["normal", "tierA-security"]) {
      const out = await h.spawn({ provider: C }, { labels: LABELS("Lead - Sonnet", { role: "lead", stakes }) });
      assert.equal(`${out.config.provider}/${out.config.model}`, `${C}/claude-opus-5-6`, `stakes=${stakes}`);
      assert.doesNotMatch(String(out.labels?.[ROUTE_LABEL] ?? ""), /shadow=/, `stakes=${stakes}: ${out.labels?.[ROUTE_LABEL]}`);
    }
  } finally {
    h.stop();
  }
}));

test("idea-3109 r13 H2: Lead with stakes=mechanical and no pin never lands on gemini-4-hydrogen-* (hydrogen-only Gemini catalog)", withEnv(async () => {
  const hydrogenOnly = ["low", "medium", "high"].map((e) => ({ id: `gemini-4-hydrogen-${e}`, label: `Gemini Hydrogen (${e})` }));
  modelProbeCache.set(A, { at: Date.now(), value: { models: hydrogenOnly, source: "probe", at: Date.now() } });
  try {
    for (const caps of [[], [C], [C, "codex"]]) {
      const h = harness({ cappedProviders: capMap(caps) });
      try {
        for (const profile of ["lead", "Lead", "Lead - Claude", "Lead - Gemini"]) {
          const out = await h.spawn({}, { labels: LABELS(profile, { role: "lead", stakes: "mechanical" }) })
            .catch((e) => ({ config: { provider: "refused", model: e.code ?? e.message } }));
          assert.doesNotMatch(String(out.config.model), /hydrogen|helium|haiku/, `${profile} caps=${caps}: ${out.config.provider}/${out.config.model}`);
        }
      } finally {
        h.stop();
      }
    }
  } finally {
    clearModelProbeCache();
  }
}));

// idea-3109 r14 H1: one resolver guard keeps Lead / One Chat off gemini-4-hydrogen-* whatever the saved profile carries.
// The saved Lead - Gemini below differs from the shipped one in modeId, so the cosmetic profile migration skips it
// (r12/r13/r14 leaks: notes, mode, name case); only the resolver guard keeps the launch on Neon.
const HYDROGEN_LEAD_GEMINI = { name: "Lead - Gemini", role: "lead", provider: A, model: "gemini-4-hydrogen-medium", modeId: "default", thinkingOptionId: "medium", notes: "my notes" };
const HYDROGEN_PROFILES = [...USER_PROFILES.filter((p) => p.name !== "Lead - Gemini"), HYDROGEN_LEAD_GEMINI];
const GUARD_CAPS = [C, "codex"];
const guardHubView = (members = []) => ({
  team: { id: "vibesquad", name: "VibeSquad", color: "#fff", lanes: [] },
  lanes: [],
  members: [{
    agent: { id: "buddy", title: "buddy", status: "idle", updatedAt: "2026-12-21T00:00:00Z", archivedAt: null, labels: { lane: "vibesquad" }, createdAt: "2026-12-21T00:00:00Z", cwd: CWD },
    attention: null, kind: "brainstorm", agentType: "brainstorm", laneId: "vibesquad",
  }, ...members],
});
const guardState = async (disabledIds = []) => {
  const { COORDINATOR_PROVIDERS } = await import("../server/coordinator-profiles.mjs");
  return { profiles: HYDROGEN_PROFILES, providers: COORDINATOR_PROVIDERS.map((p) => ({ ...p, status: "active", disabled: disabledIds.includes(p.id) })) };
};
async function overlordLaunch(h, view, profile) {
  let out;
  await spinUpOverlord(view, {
    profile,
    spawn: async (req) => {
      const { labels, prompt: _p, approvalPolicy: _a, sandbox: _s, shareMcp: _m, ...config } = req;
      out = await h.spawn(config, { labels, env: spawnEnvFor(labels, req.provider) });
      return { id: "overlord" };
    },
  });
  return out;
}

test("idea-3109 r14 guard: desktop Start Overlord on a saved Hydrogen Lead - Gemini launches gemini-4-neon", withEnv(async () => {
  const { overlordProfile } = await import("../src/skyZonesLogic.ts");
  const view = guardHubView();
  const profile = overlordProfile(view, await guardState(GUARD_CAPS));
  assert.equal(profile?.model, "gemini-4-hydrogen-medium", "desktop picks the saved Gemini Lead");
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    const out = await overlordLaunch(h, view, profile);
    assert.equal(`${out.config.provider}/${out.config.model}`, `${A}/gemini-4-neon`);
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

test("idea-3109 r14 guard: phone Start Overlord (onSpinUpOverlord(view), shared overlordProfile) on a saved Hydrogen Lead - Gemini launches gemini-4-neon", withEnv(async () => {
  const { overlordProfile } = await import("../src/skyZonesLogic.ts");
  const { coordinatorSwitchChoices, selectCoordinator } = await import("../src/coordinatorChoices.ts");
  const state = await guardState(GUARD_CAPS);
  const view = guardHubView();
  // The phone's old Buddy-provider pick (coordinatorChoices) lands on the same saved Hydrogen profile.
  assert.equal(selectCoordinator(coordinatorSwitchChoices(state, "lead", "vibesquad"), undefined, A)?.profile.model, "gemini-4-hydrogen-medium");
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    const out = await overlordLaunch(h, view, overlordProfile(view, state));
    assert.equal(`${out.config.provider}/${out.config.model}`, `${A}/gemini-4-neon`);
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

for (const [name, lane] of [["One Chat successor", "vibesquad"], ["lead handoff", "site-polish"]]) {
  test(`idea-3109 r14 guard: ${name} from a saved Hydrogen Lead - Gemini launches gemini-4-neon`, withEnv(async ({ profilesPath }) => {
    const noDisk = { cappedProvidersPath: join(profilesPath, "..", "no-caps.json") };
    const oldLead = { provider: A, model: "gemini-4-hydrogen-medium", labels: { profile: "Lead - Gemini", role: "lead", lane } };
    const { profileName, spawnCfg } = resolveLeadProfile(oldLead, profilesPath, { ...noDisk, cappedProviders: GUARD_CAPS, lane });
    const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
    try {
      const env = { VS_ROLE: "lead", VS_PROFILE: profileName };
      const out = await h.spawn(
        { provider: spawnCfg.provider, model: spawnCfg.model, modeId: spawnCfg.modeId, thinkingOptionId: spawnCfg.thinkingOptionId, title: "★ Successor" },
        { env, labels: LABELS(profileName, { role: "lead", lane }) },
      );
      assert.equal(`${out.config.provider}/${out.config.model}`, `${A}/gemini-4-neon`);
    } finally {
      h.stop();
    }
  }, HYDROGEN_PROFILES));
}

test("idea-3109 r14 guard: Lead with stakes=mechanical on a saved Hydrogen Lead - Gemini launches gemini-4-neon", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    for (const profile of ["Lead - Gemini", "Lead - Claude", "lead"]) {
      const out = await h.spawn({}, { labels: LABELS(profile, { role: "lead", stakes: "mechanical" }) });
      assert.equal(`${out.config.provider}/${out.config.model}`, `${A}/gemini-4-neon`, profile);
    }
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

test("idea-3109 r14 guard: an explicit owner Hydrogen pin on a Lead keeps Hydrogen; Pre-check keeps hydrogen-low", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    const pinned = await h.spawn({ provider: A, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium" },
      { labels: LABELS("Lead - Gemini", { role: "lead", [ROUTE_OVERRIDE_LABEL]: `provider=${A} model=gemini-4-hydrogen-medium` }) });
    assert.equal(pinned.config.model, "gemini-4-hydrogen-medium");
    const pre = await h.spawn({}, { labels: LABELS("Pre-check", { stakes: "normal" }) });
    assert.equal(`${pre.config.provider}/${pre.config.model}`, `${A}/gemini-4-hydrogen-low`);
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

// idea-3109 r15 (Review r1 rn-26016496b471): the guard is the last word on every Lead model write.
const NOTES_ONLY_HYDROGEN_PROFILES = USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium", notes: "my notes" } : p));
const ECHO = { provider: A, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium" };

test("idea-3109 r15 H2: a caller echo of a notes-only saved Hydrogen Lead - Gemini is not an owner pin (launches gemini-4-neon)", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    const out = await h.spawn(ECHO, { labels: LABELS("Lead - Gemini", { role: "lead" }) });
    assert.equal(pm(out), `${A}/gemini-4-neon`);
    assert.match(String(out.labels?.[ROUTE_LABEL] ?? ""), /model=gemini-4-neon\b/);
  } finally {
    h.stop();
  }
}, NOTES_ONLY_HYDROGEN_PROFILES));

test("idea-3109 r15 H2: an echo of the saved model on a mode-edited Hydrogen Lead - Gemini resolves like omission (never refused, never Hydrogen)", withEnv(async ({ profilesPath }) => {
  // Hydrogen medium `off` in Settings (the r1 repro): the echo used to hit the explicit-pin refusal (MODEL_DISABLED).
  writeFileSync(profilesPath, JSON.stringify({ profiles: HYDROGEN_PROFILES, providers: { modelModes: { "gemini-4-hydrogen-medium": "off" } } }), "utf8");
  for (const caps of [[], [C], GUARD_CAPS]) {
    const h = harness({ cappedProviders: capMap(caps) });
    try {
      const omitted = await tryPm(h.spawn({}, { labels: LABELS("Lead - Gemini", { role: "lead" }) }));
      const echoed = await tryPm(h.spawn(ECHO, { labels: LABELS("Lead - Gemini", { role: "lead" }) }));
      assert.equal(echoed, omitted, `caps=${caps}`);
      assert.doesNotMatch(echoed, /hydrogen|refused/, `caps=${caps}`);
    } finally {
      h.stop();
    }
  }
}, HYDROGEN_PROFILES));

test("idea-3109 r15 H2: an echo of a saved Astra Lead - Codex resolves like omission at Tier A (Sol off / manual-only / Astra off)", withEnv(async ({ profilesPath }) => {
  for (const modes of [{ "gpt-6.2-sol": "off" }, { "gpt-6.2-sol": "manual-only" }, { "gpt-6.2-sol": "off", "gpt-6.3-astra": "off" }]) {
    writeFileSync(profilesPath, JSON.stringify({ profiles: SAVED_ASTRA_CODEX, providers: { modelModes: modes } }), "utf8");
    const h = harness({ cappedProviders: {} });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const labels = LABELS("Lead - Codex", { role: "lead", stakes });
        const omitted = await tryPm(h.spawn({ provider: "codex" }, { labels }));
        const echoed = await tryPm(h.spawn({ provider: "codex", model: "gpt-6.3-astra" }, { labels }));
        assert.equal(echoed, omitted, `${JSON.stringify(modes)} stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }
}));

test("idea-3109 r15 H3: label-only agent.created never patches an idle Lead on Neon back to a saved Hydrogen model", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    const agent = {
      id: "lead-neon", title: "★ LEAD", cwd: CWD, provider: A, model: "gemini-4-neon", thinkingOptionId: "medium", modeId: "default",
      status: "idle", labels: LABELS("Lead - Gemini", { role: "lead" }),
    };
    const paseo = { getAgent: async () => agent, agents: { ref: () => ({ refresh: async () => ({ agent }), archive: async () => {} }), list: async () => ({ entries: [{ agent }] }) } };
    await h.onCreated({ agent }, { paseo });
    assert.deepEqual(h.calls.refused, []);
    assert.deepEqual(h.calls.settings.filter((s) => /hydrogen/.test(String(s.patch.model ?? ""))), []);
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

test("idea-3109 r15 M1: an owner route override to hydrogen-low launches exactly hydrogen-low on a named Lead and the lead role", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    for (const profile of ["Lead - Gemini", "lead"]) {
      for (const config of [{}, { provider: A }, { provider: A, model: "gemini-4-hydrogen-low", thinkingOptionId: "low" }]) {
        const out = await h.spawn(config,
          { labels: LABELS(profile, { role: "lead", [ROUTE_OVERRIDE_LABEL]: `provider=${A} model=gemini-4-hydrogen-low` }) });
        assert.equal(pm(out), `${A}/gemini-4-hydrogen-low`, `${profile} ${JSON.stringify(config)}`);
      }
    }
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

test("idea-3109 r15 M2: the route stamp names the model the guard launched", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    for (const profile of ["Lead - Gemini", "Lead - Claude"]) {
      const out = await h.spawn({}, { labels: LABELS(profile, { role: "lead" }) });
      assert.equal(pm(out), `${A}/gemini-4-neon`, profile);
      const stamp = String(out.labels?.[ROUTE_LABEL] ?? "");
      assert.match(stamp, /model=gemini-4-neon\b/, `${profile}: ${stamp}`);
      assert.doesNotMatch(stamp, /hydrogen/, `${profile}: ${stamp}`);
    }
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

// H4: an automatic Start / Resume / successor pick (providers off at the time) is not sticky; an owner pick is.
const { DEFAULT_PACK_PROFILES } = await import("../server/profiles.mjs");
const AUTO_PROFILES = [...USER_PROFILES, ...DEFAULT_PACK_PROFILES.filter((p) => p.name === "Lead - Codex")];
const autoState = async (disabledIds = []) => {
  const { COORDINATOR_PROVIDERS } = await import("../server/coordinator-profiles.mjs");
  return { profiles: AUTO_PROFILES, providers: COORDINATOR_PROVIDERS.map((p) => ({ ...p, status: "active", disabled: disabledIds.includes(p.id) })) };
};
const closedOverlord = (labels, provider) => ({
  agent: { id: "old-ov", title: "Overlord", status: "closed", provider, updatedAt: "2026-12-21T01:00:00Z", archivedAt: null, labels, createdAt: "2026-12-21T00:00:00Z", cwd: CWD },
  attention: null, kind: "lead", agentType: "lead", laneId: "vibesquad",
});

for (const [off, firstName, firstProvider] of [[[C], "Lead - Codex", "codex"], [[C, "codex"], "Lead - Gemini", A]]) {
  test(`idea-3109 r15 H4: Start Overlord with ${off} off picks ${firstName}; Resume after restoring re-resolves Opus; an owner pick stays`, withEnv(async () => {
    const { overlordProfile } = await import("../src/skyZonesLogic.ts");
    const h = harness({ cappedProviders: {} });
    try {
      const start = await overlordLaunch(h, guardHubView(), overlordProfile(guardHubView(), await autoState(off)));
      assert.deepEqual([start.labels.profile, start.config.provider], [firstName, firstProvider]);
      const resumeView = guardHubView([closedOverlord(start.labels, firstProvider)]);
      const resumed = await overlordLaunch(h, resumeView, overlordProfile(resumeView, await autoState()));
      assert.deepEqual([resumed.labels.profile, pm(resumed)], ["Lead - Claude", `${C}/claude-opus-5-6`]);
      // Owner-chosen profile (explicit override at Start) stays sticky on Resume.
      const owned = await overlordLaunch(h, guardHubView(), overlordProfile(guardHubView(), await autoState(), firstName));
      const ownedView = guardHubView([closedOverlord(owned.labels, firstProvider)]);
      const ownedResume = await overlordLaunch(h, ownedView, overlordProfile(ownedView, await autoState()));
      assert.equal(ownedResume.labels.profile, firstName);
    } finally {
      h.stop();
    }
  }, AUTO_PROFILES));

  test(`idea-3109 r15 H4: successor of an automatic ${firstName} Lead (${off} off at Start) re-resolves the default chain once providers are back`, withEnv(async ({ profilesPath }) => {
    const { overlordProfile } = await import("../src/skyZonesLogic.ts");
    const h = harness({ cappedProviders: {} });
    try {
      const start = await overlordLaunch(h, guardHubView(), overlordProfile(guardHubView(), await autoState(off)));
      const noDisk = { cappedProvidersPath: join(profilesPath, "..", "no-caps.json"), cappedProviders: [], lane: "vibesquad" };
      const auto = resolveLeadProfile({ provider: firstProvider, labels: start.labels }, profilesPath, noDisk);
      assert.equal(auto.profileName, "Lead - Claude");
      assert.equal(auto.auto, true);
      // r18 H2: with the marker gone and no owner marker it is a legacy record: still the default chain.
      const legacy = resolveLeadProfile({ provider: firstProvider, labels: { ...start.labels, "vs.profile-auto": undefined } }, profilesPath, noDisk);
      assert.deepEqual([legacy.profileName, legacy.auto], ["Lead - Claude", true]);
      const owner = resolveLeadProfile({ provider: firstProvider, labels: { ...start.labels, "vs.profile-auto": undefined, "vs.profile-owner": "1" } }, profilesPath, noDisk);
      assert.equal(owner.profileName, firstName);
      assert.equal(owner.auto, false);
    } finally {
      h.stop();
    }
  }, AUTO_PROFILES));
}

// idea-3109 r16 (Review r2 rn-1dbbe3048c31): one final Lead chokepoint after catalog / registry fallback; trusted pins only.
const HYDROGEN_OVERRIDE = `provider=${A} model=gemini-4-hydrogen-medium`;
const stampModel = (out) => String(out.labels?.[ROUTE_LABEL] ?? "").match(/\bmodel=(\S+)/)?.[1];
const bareModel = (out) => String(out.config.model ?? "").split("/").pop();

test("idea-3109 r16 H1: a Buddy-supplied Hydrogen route override or caller model on a Lead is no owner pin; the owner's and the Overlord's are", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  const buddy = { kind: "agent", id: "rn-buddy", role: "brainstorm", team: "vibesquad", lane: "vibesquad" };
  const overlord = { kind: "agent", id: "rn-ov", role: "lead", overlord: true, team: "vibesquad", lane: "vibesquad" };
  try {
    for (const [config, extra] of [
      [{}, { [ROUTE_OVERRIDE_LABEL]: HYDROGEN_OVERRIDE }],
      [{ provider: A, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium" }, {}],
    ]) {
      const labels = LABELS("Lead - Gemini", { role: "lead", "vs.override-reason": "x", ...extra });
      const asBuddy = await h.spawnAs(buddy, config, { labels });
      assert.doesNotMatch(pm(asBuddy), /hydrogen/, JSON.stringify(config));
      assert.equal(asBuddy.labels?.["vs.lead-pin"], undefined);
      const asOverlord = await h.spawnAs(overlord, config, { labels });
      assert.equal(pm(asOverlord), `${A}/gemini-4-hydrogen-medium`, JSON.stringify(config));
      assert.equal(asOverlord.labels?.["vs.lead-pin"], "gemini-4-hydrogen-medium");
      const asOwner = await h.spawn(config, { labels });
      assert.equal(pm(asOwner), `${A}/gemini-4-hydrogen-medium`);
    }
  } finally {
    h.stop();
  }
}));

test("idea-3109 r16 H4: catalog / registry fallback never lands a Lead on Hydrogen after the guard; the stamp names the launch model", withEnv(async () => {
  // No Helium in the catalog: gemini-helium-medium's registered fallback is gemini-4-hydrogen-low.
  const noHelium = ["gemini-4-neon-medium", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium"].map((id) => ({ id, label: id }));
  modelProbeCache.set(A, { at: Date.now(), value: { models: noHelium, source: "probe", at: Date.now() } });
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    for (const config of [{ provider: A, model: "gemini-helium-medium" }, { provider: A, model: "gemini-helium", thinkingOptionId: "medium" }]) {
      for (const profile of ["Lead - Gemini", "lead"]) {
        const out = await tryPm(h.spawn(config, { labels: LABELS(profile, { role: "lead" }) }));
        assert.doesNotMatch(out, /hydrogen/, `${profile} ${JSON.stringify(config)}`);
        if (out.startsWith("refused")) continue;
        const full = await h.spawn(config, { labels: LABELS(profile, { role: "lead" }) });
        assert.equal(stampModel(full), bareModel(full), `${profile} stamp`);
        assert.equal(full.labels?.["vs.model"] ?? bareModel(full), bareModel(full));
      }
    }
  } finally {
    h.stop();
    modelProbeCache.delete(A);
  }
}));

test("idea-3109 r16 H5: an owner Hydrogen pin launches exactly the pinned model and effort (label-only on shipped Neon Lead - Gemini; conflicting low effort)", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    const labelOnly = await h.spawn({}, { labels: LABELS("Lead - Gemini", { role: "lead", [ROUTE_OVERRIDE_LABEL]: HYDROGEN_OVERRIDE }) });
    assert.deepEqual([pm(labelOnly), labelOnly.config.thinkingOptionId], [`${A}/gemini-4-hydrogen-medium`, "medium"]);
    const conflicting = await h.spawn({ provider: A, model: "gemini-4-hydrogen-medium", thinkingOptionId: "low" },
      { labels: LABELS("Lead - Gemini", { role: "lead", [ROUTE_OVERRIDE_LABEL]: HYDROGEN_OVERRIDE }) });
    assert.deepEqual([pm(conflicting), conflicting.config.thinkingOptionId], [`${A}/gemini-4-hydrogen-medium`, "medium"]);
    assert.equal(stampModel(conflicting), "gemini-4-hydrogen-medium");
    assert.equal(conflicting.labels?.["vs.lead-pin"], "gemini-4-hydrogen-medium");
  } finally {
    h.stop();
  }
}));

test("idea-3109 r16 H3: a live Lead failover records vs.failover-from (the original choice, or an existing value) and vs.profile-auto; a Buddy's forged values are dropped", withEnv(async () => {
  const h = harness({ cappedProviders: capMap([C]) });
  const buddy = { kind: "agent", id: "rn-buddy", role: "brainstorm", team: "vibesquad", lane: "vibesquad" };
  try {
    const fresh = await h.spawn({ provider: C }, { labels: LABELS("Lead - Claude", { role: "lead" }) });
    assert.equal(fresh.labels.profile, "Lead - Codex");
    assert.equal(fresh.labels["vs.failover-from"], "Lead - Claude");
    assert.equal(fresh.labels["vs.profile-auto"], "1");
    // A successor that already stands in for an owner choice keeps it.
    const kept = await h.spawn({ provider: C }, { labels: LABELS("Lead - Claude", { role: "lead", "vs.failover-from": "Lead - Gemini" }) });
    assert.equal(kept.labels["vs.failover-from"], "Lead - Gemini");
    // An automatic default-chain pick that fails over stays automatic with no owner choice invented.
    const auto = await h.spawn({ provider: C }, { labels: LABELS("Lead - Claude", { role: "lead", "vs.profile-auto": "1" }) });
    assert.deepEqual([auto.labels["vs.profile-auto"], auto.labels["vs.failover-from"]], ["1", undefined]);
    // No failover: an owner-path request keeps its own labels untouched.
    const h2 = harness({ cappedProviders: {} });
    try {
      const none = await h2.spawn({ provider: C }, { labels: LABELS("Lead - Claude", { role: "lead" }) });
      assert.deepEqual([none.labels["vs.failover-from"], none.labels["vs.profile-auto"]], [undefined, undefined]);
      const forgedNoFo = await h2.spawnAs(buddy, { provider: C }, { labels: LABELS("Lead - Claude", { role: "lead", "vs.failover-from": "Lead - Gemini", "vs.profile-auto": "1", "vs.lead-model-pick": "claude-opus-5-5" }) });
      assert.deepEqual([forgedNoFo.labels?.["vs.failover-from"], forgedNoFo.labels?.["vs.profile-auto"], forgedNoFo.labels?.["vs.lead-model-pick"]], [undefined, undefined, undefined]);
    } finally {
      h2.stop();
    }
    const forged = await h.spawnAs(buddy, { provider: C }, { labels: LABELS("Lead - Claude", { role: "lead", "vs.failover-from": "Lead - Gemini", "vs.lead-model-pick": "claude-opus-5-5" }) });
    assert.equal(forged.labels["vs.failover-from"], "Lead - Claude");
    assert.equal(forged.labels["vs.profile-auto"], "1");
    assert.equal(forged.labels["vs.lead-model-pick"], undefined);
  } finally {
    h.stop();
  }
}));

test("idea-3109 r16 gap 4a: a title-only (MCP create, no labels) Lead with an owner Hydrogen pin gets vs.lead-pin, so the runner keeps the pin", withEnv(async () => {
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  try {
    const out = await h.spawn({ provider: A, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium", title: "★ VibeSquad Lead" });
    assert.equal(pm(out), `${A}/gemini-4-hydrogen-medium`);
    assert.equal(out.labels?.["vs.lead-pin"], "gemini-4-hydrogen-medium");
    const { leadLaunchGuard } = await import("../server/lead-model-guard.mjs");
    assert.equal(leadLaunchGuard({ meta: { role: "lead", labels: out.labels, thinkingOptionId: "medium" }, model: out.config.model }), null);
  } finally {
    h.stop();
  }
}));

// idea-3109 r16 M1: the stakes ladder judges the echo-filtered caller model. An effort-edited Astra Lead - Codex is NOT
// migrated to Sol (upgradeLeadCodexDefault skips it), so its echo used to count as an explicit Astra keep at Tier A.
const EDITED_ASTRA_CODEX = [
  ...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"),
  { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "high", notes: "Pinned to Astra" },
];
test("idea-3109 r16 M1: an echo of an effort-edited (unmigrated) Astra Lead - Codex resolves like omission at Tier A (both Sol)", withEnv(async ({ profilesPath }) => {
  const { upgradeLeadCodexDefault } = await import("../server/profiles.mjs");
  const copy = structuredClone(EDITED_ASTRA_CODEX);
  assert.equal(upgradeLeadCodexDefault(copy), false, "fixture is not migration-eligible");
  for (const modes of [{}, { "gpt-6.3-astra": "manual-only" }]) {
    writeFileSync(profilesPath, JSON.stringify({ profiles: EDITED_ASTRA_CODEX, providers: { modelModes: modes } }), "utf8");
    const h = harness({ cappedProviders: {} });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const labels = LABELS("Lead - Codex", { role: "lead", stakes });
        const omitted = await tryPm(h.spawn({ provider: "codex" }, { labels }));
        const echoed = await tryPm(h.spawn({ provider: "codex", model: "gpt-6.3-astra" }, { labels }));
        assert.equal(omitted, "codex/gpt-6.2-sol", `omitted ${JSON.stringify(modes)} stakes=${stakes}`);
        assert.equal(echoed, omitted, `echo ${JSON.stringify(modes)} stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }
}));

// idea-3109 r17 H4 (Review r3 rn-193aed36c613): a staged picker choice is an owner pin. The fixture's Lead - Gemini differs
// from the shipped one in modeId (upgradeLeadGeminiDefault skips it), so only the guard decides the launch.
const r17HandoffRequest = async (draft) => {
  const { successorSpawnRequest } = await import("../src/handoffDraft.ts");
  const { runnerSpawnRequest } = await import("../src/spawn-env.ts");
  const req = successorSpawnRequest({
    profile: HYDROGEN_LEAD_GEMINI, defaults: { modeId: "default" }, draft, initialProfileName: "Lead - Gemini",
    labels: { profile: "Lead - Gemini", role: "lead", team: "vibesquad", lane: "vibesquad", ord: "2" },
    title: "★ VibeSquad Lead 2", prompt: "take over", cwd: CWD,
  });
  const body = runnerSpawnRequest(req);
  return { config: body.config, extra: { labels: body.labels, env: body.env } };
};
test("idea-3109 r17 H4: a staged picker Hydrogen Medium choice through the real handoff request launches exactly that pin; an echo still resolves to Neon", withEnv(async () => {
  const { upgradeLeadGeminiDefault } = await import("../server/profiles.mjs");
  assert.equal(upgradeLeadGeminiDefault([structuredClone(HYDROGEN_LEAD_GEMINI)]), false, "fixture is not migration-eligible");
  const h = harness({ cappedProviders: capMap(GUARD_CAPS) });
  const buddy = { kind: "agent", id: "rn-buddy", role: "brainstorm", team: "vibesquad", lane: "vibesquad" };
  try {
    const picked = await r17HandoffRequest({ text: "hi", onSpawned() {}, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium", ownerPick: true });
    const owner = await h.spawn(picked.config, picked.extra);
    assert.deepEqual([pm(owner), owner.config.thinkingOptionId], [`${A}/gemini-4-hydrogen-medium`, "medium"]);
    assert.equal(owner.labels?.["vs.lead-pin"], "gemini-4-hydrogen-medium");
    // The same request from an agent caller (a Buddy) is no owner pin.
    const asBuddy = await h.spawnAs(buddy, picked.config, picked.extra);
    assert.doesNotMatch(pm(asBuddy), /hydrogen/);
    // Prefilled profile model (no picker choice) stays an ordinary saved-profile echo.
    const echo = await r17HandoffRequest({ text: "hi", onSpawned() {}, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium" });
    assert.equal(echo.extra.labels["vs.route-override"], undefined);
    const echoed = await h.spawn(echo.config, echo.extra);
    assert.equal(pm(echoed), `${A}/gemini-4-neon`);
    assert.equal(echoed.labels?.["vs.lead-pin"], undefined);
  } finally {
    h.stop();
  }
}, HYDROGEN_PROFILES));

// idea-3109 r18 H1 (Review r4 rn-83731d320799): the staged picker's owner pin (vs.route-override) is admitted before the
// failover decision. Hydrogen Medium saved on Lead - Gemini, all providers active: picking that same model launches it when
// active or manual-only (explicit picks allowed) and refuses MODEL_DISABLED when off, never a silent Opus.
test("idea-3109 r18 H1: a staged Hydrogen pick survives failover: active + manual-only launch it, off refuses MODEL_DISABLED", withEnv(async ({ profilesPath }) => {
  for (const [mode, want] of [["active", `${A}/gemini-4-hydrogen-medium`], ["manual-only", `${A}/gemini-4-hydrogen-medium`], ["off", "refused:MODEL_DISABLED"]]) {
    const modelModes = mode === "active" ? {} : { "gemini-4-hydrogen-medium": mode };
    writeFileSync(profilesPath, JSON.stringify({ profiles: HYDROGEN_PROFILES, providers: { modelModes } }), "utf8");
    const h = harness({ cappedProviders: {} });
    try {
      const picked = await r17HandoffRequest({ text: "hi", onSpawned() {}, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium", ownerPick: true });
      assert.equal(await tryPm(h.spawn(picked.config, picked.extra)), want, `mode=${mode}`);
      // A Buddy caller's same request is no owner pin: never Hydrogen.
      const buddy = { kind: "agent", id: "rn-buddy", role: "brainstorm", team: "vibesquad", lane: "vibesquad" };
      assert.doesNotMatch(await tryPm(h.spawnAs(buddy, picked.config, picked.extra)), /hydrogen/, `buddy mode=${mode}`);
    } finally {
      h.stop();
    }
  }
}, HYDROGEN_PROFILES));

// idea-3109 r17 H2: the final Lead guard's rewrite is re-checked against Settings. Claude + Codex off, saved Lead - Gemini
// on Helium (absent from the catalog: its registered fallback is Hydrogen), Neon off: never launch the off Neon.
const HELIUM_LEAD_GEMINI = { ...HYDROGEN_LEAD_GEMINI, model: "gemini-helium-medium" };
test("idea-3109 r17 H2: a Lead the final guard rewrites onto a model turned off in Settings is refused, never launched", withEnv(async ({ profilesPath }) => {
  const { upgradeLeadGeminiDefault } = await import("../server/profiles.mjs");
  assert.equal(upgradeLeadGeminiDefault([structuredClone(HELIUM_LEAD_GEMINI)]), false, "fixture is not migration-eligible");
  const profiles = [...USER_PROFILES.filter((p) => p.name !== "Lead - Gemini"), HELIUM_LEAD_GEMINI];
  writeFileSync(profilesPath, JSON.stringify({ profiles, providers: { modes: { [C]: "off", codex: "off" }, modelModes: { "gemini-4-neon": "off" } } }), "utf8");
  const noHelium = ["gemini-4-neon-medium", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium"].map((id) => ({ id, label: id }));
  modelProbeCache.set(A, { at: Date.now(), value: { models: noHelium, source: "probe", at: Date.now() } });
  const { effectiveModelMode } = await import("../server/provider-failover.mjs");
  assert.equal(effectiveModelMode(A, "gemini-4-neon"), "off");
  const h = harness({ cappedProviders: {} });
  try {
    const out = await tryPm(h.spawn({ provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead" }) }));
    assert.doesNotMatch(out, /hydrogen/, out);
    assert.doesNotMatch(out, /gemini-4-neon/, `never the off Neon: ${out}`);
  } finally {
    h.stop();
    modelProbeCache.delete(A);
  }
}));

// idea-3109 r5 H1: an automatic pick (Claude off) of a legacy shipped Lead profile whose only edit is the effort must still
// re-resolve to the current shipped model (Sol), keeping the edited effort. The saved profile is never migrated (the
// migration skips an effort-edited record), so the pick itself carries the fix.
{
  const { DEFAULT_PACK_PROFILES: PACK } = await import("../server/profiles.mjs");
  const legacyCodex = (effort, extra = {}) => ({ ...PACK.find((p) => p.name === "Lead - Codex"), model: "gpt-6.3-astra", thinkingOptionId: effort, ...extra });
  for (const effort of ["medium", "high"]) {
    test(`idea-3109 r5 H1: Claude off + legacy Lead - Codex (Astra, effort ${effort}) auto-picks Sol and keeps the effort`, withEnv(async () => {
      const { overlordProfile } = await import("../src/skyZonesLogic.ts");
      const { COORDINATOR_PROVIDERS } = await import("../server/coordinator-profiles.mjs");
      const state = {
        profiles: [...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"), legacyCodex(effort)],
        providers: COORDINATOR_PROVIDERS.map((p) => ({ ...p, status: "active", disabled: p.id === C })),
      };
      const profile = overlordProfile(guardHubView(), state);
      assert.deepEqual([profile.name, profile.auto, profile.model, profile.thinkingOptionId], ["Lead - Codex", true, "gpt-6.2-sol", effort], "client pick");
      const h = harness({ cappedProviders: {} });
      try {
        const out = await overlordLaunch(h, guardHubView(), profile);
        assert.deepEqual([out.config.provider, out.config.model, out.config.thinkingOptionId], ["codex", "gpt-6.2-sol", effort], "launch");
        // Same record straight at the hook: automatic label, no owner marker, the saved profile still carries Astra.
        const hook = await h.spawn({ provider: "codex" }, { labels: LABELS("Lead - Codex", { role: "lead", "vs.profile-auto": "1" }) });
        assert.deepEqual([hook.config.provider, hook.config.model, hook.config.thinkingOptionId], ["codex", "gpt-6.2-sol", effort], "hook");
      } finally {
        h.stop();
      }
    }, [...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"), legacyCodex(effort)]));
  }

  test("idea-3109 r5 H1: the owner's own Astra pick (vs.profile-owner) and a custom-named profile stay on Astra", withEnv(async () => {
    const h = harness({ cappedProviders: {} });
    try {
      const owner = await h.spawn({ provider: "codex" }, { labels: LABELS("Lead - Codex", { role: "lead", "vs.profile-owner": "1" }) });
      assert.equal(owner.config.model, "gpt-6.3-astra", "owner marker");
    } finally {
      h.stop();
    }
  }, [...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"), legacyCodex("high")]));
}

// idea-3109 r6 H1: failover eligibility judges the automatic pick as the current shipped model, not the legacy saved one.
{
  const { DEFAULT_PACK_PROFILES: PACK6 } = await import("../server/profiles.mjs");
  const legacyAstra = { ...PACK6.find((p) => p.name === "Lead - Codex"), model: "gpt-6.3-astra", thinkingOptionId: "high" };
  const legacyHydrogen = { ...PACK6.find((p) => p.name === "Lead - Gemini"), model: "gemini-4-hydrogen-medium", thinkingOptionId: "high" };
  const run = async (profileName, profile, providers, labels) => {
    const profilesPath = process.env.VS_PROFILES_PATH ?? "";
    void profilesPath;
    const h = harness({ cappedProviders: {} });
    try {
      return await tryPm(h.spawn({ provider: profile.provider }, { labels: LABELS(profileName, { role: "lead", ...labels }) }));
    } finally { h.stop(); }
  };
  test("idea-3109 r6 H1: Claude off + effort-edited Astra, Sol off -> Neon (not MODEL_DISABLED); Sol manual-only -> Neon; owner Astra stays", withEnv(async ({ profilesPath }) => {
    const profiles = [...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"), legacyAstra];
    for (const solMode of ["off", "manual-only"]) {
      writeFileSync(profilesPath, JSON.stringify({ profiles, providers: { modes: { [C]: "off" }, modelModes: { "gpt-6.2-sol": solMode } } }), "utf8");
      const out = await run("Lead - Codex", legacyAstra, null, { "vs.profile-auto": "1" });
      assert.match(out, /gemini-4-neon/, `sol ${solMode}: ${out}`);
      assert.doesNotMatch(out, /MODEL_DISABLED/, out);
    }
    writeFileSync(profilesPath, JSON.stringify({ profiles, providers: { modes: { [C]: "off" } } }), "utf8");
    assert.match(await run("Lead - Codex", legacyAstra, null, { "vs.profile-owner": "1" }), /gpt-6.3-astra/, "owner marked Astra stays");
  }, [...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"), legacyAstra]));
  test("idea-3109 r6 H1: Claude off + legacy Lead - Gemini, Neon off, Sol available -> Sol", withEnv(async ({ profilesPath }) => {
    const profiles = [...USER_PROFILES.filter((p) => p.name !== "Lead - Gemini"), legacyHydrogen];
    writeFileSync(profilesPath, JSON.stringify({ profiles, providers: { modes: { [C]: "off" }, modelModes: { "gemini-4-neon": "off" } } }), "utf8");
    const out = await run("Lead - Gemini", legacyHydrogen, null, { "vs.profile-auto": "1" });
    assert.match(out, /gpt-6.2-sol/, out);
  }, [...USER_PROFILES.filter((p) => p.name !== "Lead - Gemini"), legacyHydrogen]));
}

test("idea-3109 r5 H1: resolveLeadProfile re-resolves an effort-edited legacy Lead - Codex; the sibling Gemini and Claude records keep their effort", withEnv(async ({ profilesPath }) => {
  const noDisk = { cappedProvidersPath: join(profilesPath, "..", "no-caps.json"), cappedProviders: [], lane: "vibesquad" };
  const auto = resolveLeadProfile({ provider: "codex", labels: { profile: "Lead - Codex", "vs.profile-auto": "1" } }, profilesPath, { ...noDisk, requestedProfile: "" });
  assert.equal(auto.profileName, "Lead - Claude", "default chain");
  const { currentShippedLeadModel } = await import("../server/coordinator-profiles.mjs");
  assert.equal(currentShippedLeadModel({ name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "high" }), "gpt-6.2-sol");
  assert.equal(currentShippedLeadModel({ name: "Lead - Gemini", role: "lead", provider: A, model: "gemini-4-hydrogen-medium", thinkingOptionId: "high" }), "gemini-4-neon");
  // 12-22 owner Lead 5.6 default: currentShippedLeadModel leaves Lead - Claude alone; the Lead-request resolver
  // (lead-handoff currentLeadModel) runs Opus 5.6 for the stock Opus 5.5 row, any effort, and never for Lead - Sonnet.
  const { currentLeadModel } = await import("../server/lead-handoff.mjs");
  assert.equal(currentShippedLeadModel({ name: "Lead - Claude", role: "lead", provider: C, model: "claude-opus-5-5", thinkingOptionId: "high" }), "");
  assert.equal(currentLeadModel({ name: "Lead - Claude", role: "lead", provider: C, model: "claude-opus-5-5", thinkingOptionId: "high" }), "claude-opus-5-6");
  assert.equal(currentLeadModel({ name: "Lead - Sonnet", role: "lead", provider: C, model: "claude-sonnet-5-5" }), "");
  assert.equal(currentLeadModel({ name: "Lead - Claude", role: "worker", provider: C, model: "claude-opus-5-5" }), "");
  for (const p of [
    { name: "Lead - Sonnet", role: "lead", provider: C, model: "claude-sonnet-5-5", thinkingOptionId: "high" },
    { name: "My Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra" },
    { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "custom" },
  ]) assert.equal(currentShippedLeadModel(p), "", p.name);
}));

test("Solid91 L1: reviewPinCovers never treats two unknown-line models of one family as the same line", () => {
  assert.equal(reviewPinCovers(["claude-foo-99"], "claude-bar-99"), false);
  assert.equal(reviewPinCovers(["gemini-foo-99"], "gemini-bar-99"), false);
  assert.equal(reviewPinCovers(["grok-foo-99"], "grok-bar-99"), false);
  assert.equal(reviewPinCovers(["claude-foo-99"], "claude-foo-99"), true);
  assert.equal(reviewPinCovers(["claude-opus-5-5"], "claude-opus-5-5-high"), true);
  assert.equal(reviewPinCovers(["anthropic/claude-opus-5-5"], "claude-opus-5-5-high"), true);
});

test("custom worker route stamps its resolved profile roleKey", withEnv(async () => {
  const h = harness();
  try {
    const out = await h.spawn({ provider: C }, { labels: LABELS("Custom Builder") });
    assert.match(out.labels[ROUTE_LABEL], /\brole=implement\b/);
  } finally { h.stop(); }
}, [{ name: "Custom Builder", provider: C, role: "worker", roleKey: "implement", model: "claude-sonnet-5-5" }]));

test("M1 regression (rn-42805ebb2c1a): legacy Tier A Lead - Gemini spawn preserves saved low and medium profile effort", async () => {
  for (const savedEffort of ["low", "medium"]) {
    const profiles = USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? { ...p, thinkingOptionId: savedEffort } : p));
    await withEnv(async ({ profilesPath }) => {
      const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
      writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
      const h = harness();
      try {
        for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
          const out = await h.spawn({ provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
          assert.deepEqual(landed(out), row(A, "gemini-4-neon", savedEffort, "accept-edits"), `saved=${savedEffort} stakes=${stakes}`);
        }
      } finally {
        h.stop();
      }
    }, profiles)();
  }
});

test("H1 regression (rn-51980ef62570): live v1 role spawn honors leadGeminiEffortPolicy for stamped medium Lead - Gemini", async () => {
  const { DEFAULT_PACK_PROFILES } = await import("../server/profiles.mjs");
  const builtin = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const profiles = USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? { ...builtin, model: "gemini-4-neon", thinkingOptionId: "medium" } : p));
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const out = await h.spawn({ provider: A }, { labels: LABELS("lead", { role: "lead", stakes }) });
        assert.deepEqual(landed(out), row(A, "gemini-4-neon", "medium", "accept-edits"), `stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, profiles)();
});

test("M1 regression (rn-51980ef62570): legacy spawn migrates unstamped Argon Lead - Gemini to Neon high and preserves stamped medium", async () => {
  const { DEFAULT_PACK_PROFILES } = await import("../server/profiles.mjs");
  const builtin = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const argonLead = { ...builtin, model: "gemini-4-argon", thinkingOptionId: "medium" };
  const profiles = USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? argonLead : p));

  await withEnv(async ({ profilesPath }) => {
    const raw = JSON.parse(readFileSync(profilesPath, "utf8"));
    delete raw.leadGeminiEffortPolicy;
    delete raw.roleEffortPolicy;
    writeFileSync(profilesPath, JSON.stringify(raw), "utf8");
    const h = harness();
    try {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const out = await h.spawn({ provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"), `unstamped stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, profiles)();

  await withEnv(async ({ profilesPath }) => {
    const raw = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...raw, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness();
    try {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const out = await h.spawn({ provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.deepEqual(landed(out), row(A, "gemini-4-neon", "medium", "accept-edits"), `stamped stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, profiles)();
});

test("M2 regression (rn-51980ef62570): legacy Lead - Gemini with explicit gemini-4-carbon pin resolves medium (not Neon high)", async () => {
  const profiles = USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "high" } : p));
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness();
    try {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const carbon = await h.spawn({ provider: A, model: "gemini-4-carbon" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.deepEqual(landed(carbon), row(A, "gemini-4-carbon", "medium", "accept-edits"), `carbon stakes=${stakes}`);
        const neon = await h.spawn({ provider: A, model: "gemini-4-neon" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.deepEqual(landed(neon), row(A, "gemini-4-neon", "high", "accept-edits"), `neon stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, profiles)();
});

test("M1 regression (rn-bffe73a090fd): direct owner gemini-4-carbon pin with no caller effort launches at medium on both lead role and legacy Lead - Gemini (shipped and unset effort)", async () => {
  // 1) Role route ("lead") with shipped Neon high default + direct owner gemini-4-carbon pin (no caller effort).
  const shippedProfiles = USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "high" } : p));
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const carbon = await h.spawn({ provider: A, model: "gemini-4-carbon" }, { labels: LABELS("lead", { role: "lead", stakes }) });
        assert.deepEqual(landed(carbon), row(A, "gemini-4-carbon", "medium", "accept-edits"), `lead role carbon stakes=${stakes}`);
        const neon = await h.spawn({ provider: A, model: "gemini-4-neon" }, { labels: LABELS("lead", { role: "lead", stakes }) });
        assert.deepEqual(landed(neon), row(A, "gemini-4-neon", "high", "accept-edits"), `lead role neon stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, shippedProfiles)();

  // 2) Legacy ("Lead - Gemini") AND role route ("lead") with NO saved profile effort + direct owner gemini-4-carbon pin.
  const unsetProfiles = USER_PROFILES.map((p) => {
    if (p.name !== "Lead - Gemini") return p;
    const { thinkingOptionId: _omit, ...rest } = p;
    return { ...rest, model: "gemini-4-neon" };
  });
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const legacyCarbon = await h.spawn({ provider: A, model: "gemini-4-carbon" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.deepEqual(landed(legacyCarbon), row(A, "gemini-4-carbon", "medium", "accept-edits"), `legacy unset carbon stakes=${stakes}`);
        const roleCarbon = await h.spawn({ provider: A, model: "gemini-4-carbon" }, { labels: LABELS("lead", { role: "lead", stakes }) });
        assert.deepEqual(landed(roleCarbon), row(A, "gemini-4-carbon", "medium", "accept-edits"), `role unset carbon stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, unsetProfiles)();
});

test("H1 regression (rn-bdfd6526b0f3): legacy Lead - Gemini with unset effort fails over cleanly when only gemini-4-neon-medium is advertised", async (t) => {
  t.after(clearModelProbeCache);
  async function advertise(models) {
    await probeModelLists({
      refresh: true,
      resolveImpl: (command) => ({ file: command, args: [] }),
      execImpl: (file, _args, _options, callback) => {
        if (String(file).includes("agy") || String(file).includes("antigravity")) {
          return callback(null, models.map((m) => `${m}\tModel`).join("\n") + "\n");
        }
        return callback(null, "");
      },
    });
  }
  const unsetProfiles = USER_PROFILES.map((p) => {
    if (p.name !== "Lead - Gemini") return p;
    const { thinkingOptionId: _omit, ...rest } = p;
    return { ...rest, model: "gemini-4-neon" };
  });
  const savedMedProfiles = USER_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "medium" } : p,
  );
  const stakesList = ["normal", "mechanical", "tierA-security", "tierA-invariant"];

  // 1) Unset profile effort + ONLY gemini-4-neon-medium advertised => fails over cleanly (never crashes with model-unavailable).
  await advertise(["gemini-4-neon-medium"]);
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: {} });
    try {
      for (const stakes of stakesList) {
        const out = await h.spawn({ provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.notEqual(out.config.provider, A, `legacy unset med-only should fail over stakes=${stakes}`);
        assert.notEqual(out.labels.profile, "Lead - Gemini", `legacy unset med-only profile stakes=${stakes}`);

        const roleOut = await h.spawn({ provider: A }, { labels: LABELS("lead", { role: "lead", stakes }) });
        assert.notEqual(roleOut.config.provider, A, `lead role med-only should skip gemini stakes=${stakes}`);
      }
      // Explicit caller effort=medium on unset-effort Lead - Gemini keeps Gemini and launches at medium.
      const explicitMed = await h.spawn(
        { provider: A, thinkingOptionId: "medium" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }) },
      );
      assert.deepEqual(landed(explicitMed), row(A, "gemini-4-neon", "medium", "accept-edits"));
      assert.equal(explicitMed.labels.profile, "Lead - Gemini");
    } finally {
      h.stop();
    }
  }, unsetProfiles)();

  // 2) Unset profile effort + gemini-4-neon-high advertised => keeps Lead - Gemini and launches at high.
  await advertise(["gemini-4-neon-medium", "gemini-4-neon-high"]);
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of stakesList) {
        const out = await h.spawn({ provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"), `legacy unset high stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Gemini", `legacy unset high stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, unsetProfiles)();

  // 3) Saved profile effort=medium + ONLY gemini-4-neon-medium advertised => keeps Lead - Gemini and launches at medium.
  await advertise(["gemini-4-neon-medium"]);
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of stakesList) {
        const out = await h.spawn({ provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) });
        assert.deepEqual(landed(out), row(A, "gemini-4-neon", "medium", "accept-edits"), `saved med stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Gemini", `saved med stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, savedMedProfiles)();

  // 4) Non-Neon gemini-4-carbon pin with derived high profile effort checks medium (does not crash when only high is advertised).
  await advertise(["gemini-4-carbon-high", "gemini-4-neon-high"]);
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      const out = await h.spawn(
        { provider: A, model: "gemini-4-carbon", thinkingOptionId: "high" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "vs.profile-derived": "thinking" }) },
      );
      assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"));
      assert.equal(out.labels.profile, "Lead - Gemini");
    } finally {
      h.stop();
    }
  }, USER_PROFILES.map((p) => (p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "high" } : p)))();
});

test("H1 regression (rn-934ed9735b76): explicit caller medium effort beats stock and saved-high Lead - Gemini profile at all stakes", async (t) => {
  t.after(clearModelProbeCache);
  async function advertise(models) {
    await probeModelLists({
      refresh: true,
      resolveImpl: (command) => ({ file: command, args: [] }),
      execImpl: (file, _args, _options, callback) => {
        if (String(file).includes("agy") || String(file).includes("antigravity")) {
          return callback(null, models.map((m) => `${m}\tModel`).join("\n") + "\n");
        }
        return callback(null, "");
      },
    });
  }
  const savedHighProfiles = USER_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "high", notes: "Pinned high" } : p,
  );
  const stakesList = ["normal", "mechanical", "tierA-security", "tierA-invariant"];
  const profileVariants = [
    ["stock", USER_PROFILES],
    ["saved-high", savedHighProfiles],
  ];

  // 1) ONLY gemini-4-neon-medium advertised: explicit caller medium passes failover and launches at medium (no NO_ELIGIBLE_POOL);
  //    unset caller effort still fails over cleanly across all stakes.
  await advertise(["gemini-4-neon-medium"]);
  for (const [label, profiles] of profileVariants) {
    await withEnv(async ({ profilesPath }) => {
      const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
      writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
      const h = harness({ cappedProviders: {} });
      try {
        for (const stakes of stakesList) {
          const out = await h.spawn(
            { provider: A, thinkingOptionId: "medium" },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
          );
          assert.deepEqual(landed(out), row(A, "gemini-4-neon", "medium", "accept-edits"), `${label} med-only explicit medium stakes=${stakes}`);
          assert.equal(out.labels.profile, "Lead - Gemini", `${label} med-only explicit medium profile stakes=${stakes}`);

          // Omitting provider still matches Lead - Gemini and must keep explicit medium effort through launch.
          const noProv = await h.spawn(
            { thinkingOptionId: "medium" },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
          );
          assert.deepEqual(landed(noProv), row(A, "gemini-4-neon", "medium", "accept-edits"), `${label} med-only no-provider explicit medium stakes=${stakes}`);
          assert.equal(noProv.labels.profile, "Lead - Gemini", `${label} med-only no-provider profile stakes=${stakes}`);

          // Echoing the saved model while explicitly requesting medium effort still launches at medium.
          const echoModel = await h.spawn(
            { provider: A, model: "gemini-4-neon", thinkingOptionId: "medium" },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
          );
          assert.deepEqual(landed(echoModel), row(A, "gemini-4-neon", "medium", "accept-edits"), `${label} med-only echo model explicit medium stakes=${stakes}`);
          assert.equal(echoModel.labels.profile, "Lead - Gemini", `${label} med-only echo model profile stakes=${stakes}`);

          // Unset caller effort still defaults to high and fails over when only medium is advertised.
          const unset = await h.spawn(
            { provider: A },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
          );
          assert.notEqual(unset.config.provider, A, `${label} med-only unset effort should fail over stakes=${stakes}`);
          assert.notEqual(unset.labels.profile, "Lead - Gemini", `${label} med-only unset effort profile stakes=${stakes}`);
        }
      } finally {
        h.stop();
      }
    }, profiles)();
  }

  // 2) Both gemini-4-neon-medium and gemini-4-neon-high advertised: explicit caller medium selects medium (not high),
  //    while unset caller effort defaults to high and untrusted worker caller cannot force medium.
  await advertise(["gemini-4-neon-medium", "gemini-4-neon-high"]);
  const untrustedWorker = { kind: "agent", id: "rn-w-untrusted", role: "worker", team: "vibesquad", lane: "vibesquad" };
  for (const [label, profiles] of profileVariants) {
    await withEnv(async ({ profilesPath }) => {
      const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
      writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
      const h = harness({ cappedProviders: capMap([C, "codex"]) });
      try {
        for (const stakes of stakesList) {
          const out = await h.spawn(
            { provider: A, thinkingOptionId: "medium" },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
          );
          assert.deepEqual(landed(out), row(A, "gemini-4-neon", "medium", "accept-edits"), `${label} both explicit medium stakes=${stakes}`);
          assert.equal(out.labels.profile, "Lead - Gemini", `${label} both explicit medium profile stakes=${stakes}`);

          const unset = await h.spawn(
            { provider: A },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
          );
          assert.deepEqual(landed(unset), row(A, "gemini-4-neon", "high", "accept-edits"), `${label} both unset high stakes=${stakes}`);
          assert.equal(unset.labels.profile, "Lead - Gemini", `${label} both unset high profile stakes=${stakes}`);
        }

        // Untrusted caller cannot override Lead - Gemini high effort down to medium.
        const untrusted = await h.spawnAs(
          untrustedWorker,
          { provider: A, thinkingOptionId: "medium" },
          { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }) },
        );
        assert.deepEqual(landed(untrusted), row(A, "gemini-4-neon", "high", "accept-edits"), `${label} untrusted keeps high`);
      } finally {
        h.stop();
      }
    }, profiles)();
  }

  // 3) ONLY gemini-4-neon-high advertised: explicit caller medium fails over cleanly instead of launching high.
  await advertise(["gemini-4-neon-high"]);
  for (const [label, profiles] of profileVariants) {
    await withEnv(async ({ profilesPath }) => {
      const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
      writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
      const h = harness({ cappedProviders: {} });
      try {
        for (const stakes of ["normal", "mechanical"]) {
          const out = await h.spawn(
            { provider: A, thinkingOptionId: "medium" },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
          );
          assert.notEqual(out.config.provider, A, `${label} high-only explicit medium fails over stakes=${stakes}`);
          assert.notEqual(out.labels.profile, "Lead - Gemini", `${label} high-only explicit medium profile stakes=${stakes}`);
        }
      } finally {
        h.stop();
      }
    }, profiles)();
  }
});

test("H1 regression (rn-eac8b88d8fb9): same-provider Carbon medium -> Neon high failover does not reapply caller medium at Tier A", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-neon-high\tGemini 4 Neon High\n");
      }
      return callback(null, "");
    },
  });
  const savedCarbonProfiles = USER_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-carbon", thinkingOptionId: "medium", notes: "Saved Carbon" } : p,
  );
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["normal", "mechanical", "tierA-security", "tierA-invariant"]) {
        const out = await h.spawn(
          { provider: A, thinkingOptionId: "medium" },
          { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
        );
        assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"), `carbon->neon high stakes=${stakes}`);
        assert.equal(out.labels.profile, "Lead - Gemini", `carbon->neon profile stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, savedCarbonProfiles)();
});

test("M1 regression (rn-eac8b88d8fb9): Start Overlord marks cached profile effort as profile-derived so server-saved high wins", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-neon-medium\tGemini 4 Neon Medium\ngemini-4-neon-high\tGemini 4 Neon High\n");
      }
      return callback(null, "");
    },
  });
  const savedHighProfiles = USER_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-neon", thinkingOptionId: "high", notes: "Saved high" } : p,
  );
  const cachedMediumProfile = {
    name: "Lead - Gemini",
    provider: A,
    model: "gemini-4-neon",
    modeId: "accept-edits",
    thinkingOptionId: "medium",
    owner: true,
  };
  const hubView = {
    team: { id: "vibesquad", name: "VibeSquad", color: "#fff", lanes: [] },
    lanes: [],
    members: [{
      agent: { id: "buddy", title: "buddy", status: "idle", updatedAt: "2026-12-21T00:00:00Z", archivedAt: null, labels: { lane: "vibesquad" }, createdAt: "2026-12-21T00:00:00Z", cwd: CWD },
      attention: null, kind: "brainstorm", agentType: "brainstorm", laneId: "vibesquad",
    }],
  };
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      let out;
      await spinUpOverlord(hubView, {
        profile: cachedMediumProfile,
        spawn: async (req) => {
          assert.equal(req.thinkingOptionId, "medium");
          assert.equal(req.labels["vs.profile-derived"], "model,thinking");
          const { labels, prompt: _p, approvalPolicy: _a, sandbox: _s, shareMcp: _m, ...config } = req;
          out = await h.spawn(config, { labels, env: spawnEnvFor(labels, req.provider) });
          return { id: "overlord-m1" };
        },
      });
      assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"));
      assert.equal(out.labels.profile, "Lead - Gemini");

      // Genuine explicit caller medium (without thinking in vs.profile-derived) is still respected.
      const explicit = await h.spawn(
        { provider: A, model: "gemini-4-neon", thinkingOptionId: "medium", title: "Overlord" },
        { labels: LABELS("Lead - Gemini", { role: "lead", "vs.profile-derived": "model" }) },
      );
      assert.deepEqual(landed(explicit), row(A, "gemini-4-neon", "medium", "accept-edits"));
      assert.equal(explicit.labels.profile, "Lead - Gemini");
    } finally {
      h.stop();
    }
  }, savedHighProfiles)();
});

test("H1 regression (rn-4bbf132ef73d): provider-switch profile-override applies same-provider Carbon medium -> Neon high failover", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-neon-high\tGemini 4 Neon High\n");
      }
      return callback(null, "");
    },
  });
  const savedCarbonProfiles = USER_PROFILES.map((p) =>
    p.name === "Lead - Gemini" ? { ...p, model: "gemini-4-carbon", thinkingOptionId: "medium", notes: "Saved Carbon" } : p,
  );
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        // Label profile-override=1 with saved Carbon medium + explicit medium (with and without explicit Carbon model)
        for (const extraConfig of [{}, { model: "gemini-4-carbon" }]) {
          const out = await h.spawn(
            { provider: A, thinkingOptionId: "medium", ...extraConfig },
            { labels: LABELS("Lead - Gemini", { role: "lead", stakes, "profile-override": "1" }) },
          );
          assert.deepEqual(landed(out), row(A, "gemini-4-neon", "high", "accept-edits"), `label override stakes=${stakes} model=${extraConfig.model ?? "(saved)"}`);
          assert.equal(out.labels.profile, "Lead - Gemini");
        }
        // Env VS_PROFILE_OVERRIDE=1 (exact AgentDrawer provider-switch carrier)
        const drawerOut = await h.spawn(
          { provider: A, model: "gemini-4-carbon", thinkingOptionId: "medium" },
          { labels: LABELS("Lead - Gemini", { role: "lead", stakes }), env: { VS_PROFILE_OVERRIDE: "1" } },
        );
        assert.deepEqual(landed(drawerOut), row(A, "gemini-4-neon", "high", "accept-edits"), `env override stakes=${stakes}`);
        assert.equal(drawerOut.labels.profile, "Lead - Gemini");
      }
    } finally {
      h.stop();
    }
  }, savedCarbonProfiles)();

  // Non-failover profile-override=1 still keeps an available explicit drawer override untouched.
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-carbon-medium\tGemini 4 Carbon Medium\ngemini-4-neon-high\tGemini 4 Neon High\n");
      }
      return callback(null, "");
    },
  });
  await withEnv(async ({ profilesPath }) => {
    const existing = JSON.parse(readFileSync(profilesPath, "utf8"));
    writeFileSync(profilesPath, JSON.stringify({ ...existing, leadGeminiEffortPolicy: "neon-lead-high-0102" }), "utf8");
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      const kept = await h.spawn(
        { provider: A, model: "gemini-4-carbon", thinkingOptionId: "medium" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "tierA-security", "profile-override": "1" }) },
      );
      assert.deepEqual(landed(kept), row(A, "gemini-4-carbon", "medium", "accept-edits"));
      assert.equal(kept.labels.profile, "Lead - Gemini");
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("H2 regression (rn-4bbf132ef73d): Tier A Review - Gemini with explicit medium is admitted when only Neon medium is advertised", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-neon-medium\tGemini 4 Neon Medium\n");
      }
      return callback(null, "");
    },
  });
  await withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const out = await h.spawn(
          { provider: A, thinkingOptionId: "medium" },
          { labels: LABELS("Review - Gemini", { role: "worker", stakes, "vs.writer-family": "claude" }) },
        );
        assert.equal(out.config.provider, A, `review-gemini admitted stakes=${stakes}`);
        assert.equal(out.config.model, "gemini-4-neon", `review-gemini model stakes=${stakes}`);
        assert.equal(out.config.thinkingOptionId, "medium", `review-gemini effort stakes=${stakes}`);
        assert.equal(out.labels.profile, "Review - Gemini", `review-gemini profile stakes=${stakes}`);
      }
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("H1 regression (rn-61578dbcda83): Art Director - Gemini and Brainstorm - Gemini admit and launch Carbon/low overrides together", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-carbon-low\tGemini 4 Carbon Low\ngemini-4-neon-medium\tGemini 4 Neon Medium\n");
      }
      return callback(null, "");
    },
  });
  await withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C, "codex", O]) });
    try {
      const targets = [
        { profile: "Art Director - Gemini", role: "worker" },
        { profile: "Brainstorm - Gemini", role: "brainstorm" },
      ];
      for (const { profile, role } of targets) {
        // Case 1: Tier A stakes without profile-override=1 (both with explicit provider and with provider omitted)
        for (const stakes of ["tierA-security", "tierA-invariant"]) {
          for (const cfg of [
            { provider: A, model: "gemini-4-carbon", thinkingOptionId: "low" },
            { model: "gemini-4-carbon", thinkingOptionId: "low" },
          ]) {
            const out = await h.spawn(cfg, { labels: LABELS(profile, { role, stakes }) });
            assert.equal(out.config.provider, A, `${profile} tierA provider stakes=${stakes} prov=${cfg.provider ?? "(omitted)"}`);
            assert.equal(out.config.model, "gemini-4-carbon", `${profile} tierA model stakes=${stakes} prov=${cfg.provider ?? "(omitted)"}`);
            assert.equal(out.config.thinkingOptionId, "low", `${profile} tierA effort stakes=${stakes} prov=${cfg.provider ?? "(omitted)"}`);
            assert.equal(out.labels.profile, profile, `${profile} tierA profile stakes=${stakes}`);
          }
        }
        // Case 2: Normal stakes with profile-override=1 (both label and env carrier)
        const labelOverride = await h.spawn(
          { provider: A, model: "gemini-4-carbon", thinkingOptionId: "low" },
          { labels: LABELS(profile, { role, stakes: "normal", "profile-override": "1" }) },
        );
        assert.equal(labelOverride.config.provider, A, `${profile} normal label override provider`);
        assert.equal(labelOverride.config.model, "gemini-4-carbon", `${profile} normal label override model`);
        assert.equal(labelOverride.config.thinkingOptionId, "low", `${profile} normal label override effort`);
        assert.equal(labelOverride.labels.profile, profile, `${profile} normal label override profile`);

        const envOverride = await h.spawn(
          { provider: A, model: "gemini-4-carbon", thinkingOptionId: "low" },
          { labels: LABELS(profile, { role, stakes: "normal" }), env: { VS_PROFILE_OVERRIDE: "1" } },
        );
        assert.equal(envOverride.config.provider, A, `${profile} normal env override provider`);
        assert.equal(envOverride.config.model, "gemini-4-carbon", `${profile} normal env override model`);
        assert.equal(envOverride.config.thinkingOptionId, "low", `${profile} normal env override effort`);
        assert.equal(envOverride.labels.profile, profile, `${profile} normal env override profile`);
      }
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("M1 regression (rn-61578dbcda83): Review - Gemini with explicit medium and omitted provider launches medium when only Neon medium is advertised", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-neon-medium\tGemini 4 Neon Medium\n");
      }
      return callback(null, "");
    },
  });
  await withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        // Explicit medium with omitted provider -> admitted and launches medium
        const out = await h.spawn(
          { thinkingOptionId: "medium" },
          { labels: LABELS("Review - Gemini", { role: "worker", stakes, "vs.writer-family": "claude" }) },
        );
        assert.equal(out.config.provider, A, `review-gemini omitted provider stakes=${stakes}`);
        assert.equal(out.config.model, "gemini-4-neon", `review-gemini omitted provider model stakes=${stakes}`);
        assert.equal(out.config.thinkingOptionId, "medium", `review-gemini omitted provider effort stakes=${stakes}`);
        assert.equal(out.labels.profile, "Review - Gemini", `review-gemini omitted provider profile stakes=${stakes}`);

        // Omitted effort still defaults to high (refused when only Neon medium is advertised)
        await assert.rejects(
          () => h.spawn({}, { labels: LABELS("Review - Gemini", { role: "worker", stakes, "vs.writer-family": "claude" }) }),
          (err) => err?.code === "NO_ELIGIBLE_POOL",
          `review-gemini default effort still requires high stakes=${stakes}`,
        );
      }
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("H1 regression (rn-cea5645ed553): Lead - Gemini with profile-override=1 applies cross-provider Codex fallback when only Neon medium is advertised", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-neon-medium\tGemini 4 Neon Medium\n");
      }
      if (String(file).includes("codex")) {
        return callback(null, "gpt-6.2-sol\tGPT 6.2 Sol\n");
      }
      return callback(null, "");
    },
  });
  await withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C]) });
    try {
      const baseline = await h.spawn(
        { provider: A, model: "gemini-4-neon", thinkingOptionId: "high" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }) },
      );
      assert.equal(baseline.config.provider, "codex");
      assert.equal(baseline.config.model, "gpt-6.2-sol");
      assert.equal(baseline.labels.profile, "Lead - Codex");

      for (const [label, cfg, extra] of [
        ["explicit agy provider", { provider: A }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["explicit agy neon high", { provider: A, model: "gemini-4-neon", thinkingOptionId: "high" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["omitted provider", {}, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["env VS_PROFILE_OVERRIDE=1", { provider: A, model: "gemini-4-neon", thinkingOptionId: "high" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }), env: { VS_PROFILE_OVERRIDE: "1" } }],
      ]) {
        const out = await h.spawn(cfg, extra);
        assert.equal(out.config.provider, "codex", `${label}: provider`);
        assert.equal(out.config.model, baseline.config.model, `${label}: model`);
        assert.equal(out.config.thinkingOptionId, baseline.config.thinkingOptionId, `${label}: effort`);
        assert.equal(out.labels.profile, "Lead - Codex", `${label}: profile`);
      }

      // Explicit healthy foreign provider with profile-override=1 is still preserved untouched.
      const foreign = await h.spawn(
        { provider: "codex", model: "gpt-6.2-sol", thinkingOptionId: "medium" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) },
      );
      assert.equal(foreign.config.provider, "codex");
      assert.equal(foreign.config.model, "gpt-6.2-sol");
      assert.equal(foreign.config.thinkingOptionId, "medium");
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("M1 regression (rn-cea5645ed553): Tier A Lead - Gemini requesting Carbon with omitted provider admits and launches Carbon medium", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-carbon-medium\tGemini 4 Carbon Medium\n");
      }
      return callback(null, "");
    },
  });
  await withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const explicitProv = await h.spawn(
          { provider: A, model: "gemini-4-carbon" },
          { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
        );
        assert.deepEqual(landed(explicitProv), row(A, "gemini-4-carbon", "medium", "accept-edits"), `explicit provider stakes=${stakes}`);
        assert.equal(explicitProv.labels.profile, "Lead - Gemini");

        const omittedProv = await h.spawn(
          { model: "gemini-4-carbon" },
          { labels: LABELS("Lead - Gemini", { role: "lead", stakes }) },
        );
        assert.deepEqual(landed(omittedProv), landed(explicitProv), `omitted provider matches explicit provider stakes=${stakes}`);
        assert.equal(omittedProv.labels.profile, "Lead - Gemini");
      }
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("H1 regression (rn-6df058b4314b) Scenario A: Tier A Lead - Gemini requesting Carbon with omitted provider and profile-override=1 resolves provider and passes runner validation", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-carbon-medium\tGemini 4 Carbon Medium\n");
      }
      return callback(null, "");
    },
  });
  const { Runner } = await import("../runner/runner.mjs");
  await withEnv(async ({ dir }) => {
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    const runnerDir = join(dir, "runner");
    mkdirSync(runnerDir, { recursive: true });
    const stubAdapter = {
      name: A,
      spawn() {
        return {
          pid: 12345,
          send() {},
          kill() {},
          on() {},
          done: new Promise(() => {}),
        };
      },
    };
    const runner = new Runner({ dir: runnerDir, adapters: { [A]: stubAdapter }, pollAgy: false });
    try {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        for (const [carrier, extra] of [
          ["label", { labels: LABELS("Lead - Gemini", { role: "lead", stakes, "profile-override": "1" }) }],
          ["env", { labels: LABELS("Lead - Gemini", { role: "lead", stakes }), env: { VS_PROFILE_OVERRIDE: "1" } }],
        ]) {
          const out = await h.spawn({ model: "gemini-4-carbon" }, extra);
          assert.deepEqual(landed(out), row(A, "gemini-4-carbon", "medium", "accept-edits"), `${carrier} stakes=${stakes}`);
          assert.equal(out.labels.profile, "Lead - Gemini");

          const createdId = runner.create({
            provider: out.config.provider,
            model: out.config.model,
            cwd: dir,
            prompt: "ping",
            meta: {
              thinkingOptionId: out.config.thinkingOptionId,
              modeId: out.config.modeId,
              labels: out.labels,
            },
          });
          const status = runner.status(createdId);
          assert.equal(status.provider, A, `runner accepted provider (${carrier} stakes=${stakes})`);
          assert.equal(status.model, "gemini-4-carbon", `runner accepted model (${carrier} stakes=${stakes})`);
          assert.equal(status.meta.thinkingOptionId, "medium", `runner accepted effort (${carrier} stakes=${stakes})`);
        }
      }
    } finally {
      await runner.shutdown?.();
      h.stop();
    }
  }, USER_PROFILES)();
});

test("H1 regression (rn-6df058b4314b) Scenario B: normal-stakes Lead - Gemini requesting Carbon without explicit effort under profile-override=1 honors admitted Neon/high when Carbon/medium is unavailable", async (t) => {
  t.after(clearModelProbeCache);
  await probeModelLists({
    refresh: true,
    resolveImpl: (command) => ({ file: command, args: [] }),
    execImpl: (file, _args, _options, callback) => {
      if (String(file).includes("agy") || String(file).includes("antigravity")) {
        return callback(null, "gemini-4-neon-high\tGemini 4 Neon High\ngemini-4-carbon-high\tGemini 4 Carbon High\n");
      }
      return callback(null, "");
    },
  });
  await withEnv(async () => {
    const h = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      const baseline = await h.spawn(
        { provider: A, model: "gemini-4-carbon" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }) },
      );
      assert.deepEqual(landed(baseline), row(A, "gemini-4-neon", "high", "accept-edits"), "baseline without profile-override");

      for (const [label, cfg, extra] of [
        ["explicit provider + label override", { provider: A, model: "gemini-4-carbon" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["omitted provider + label override", { model: "gemini-4-carbon" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["explicit provider + env override", { provider: A, model: "gemini-4-carbon" }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }), env: { VS_PROFILE_OVERRIDE: "1" } }],
      ]) {
        const out = await h.spawn(cfg, extra);
        assert.deepEqual(landed(out), landed(baseline), `${label} launches the exact route selected at admission`);
        assert.equal(out.labels.profile, "Lead - Gemini", `${label} profile`);
      }

      // Control: when the caller explicitly passes thinkingOptionId=high (which IS advertised for Carbon), Carbon/high is admitted and launched.
      const explicitHigh = await h.spawn(
        { provider: A, model: "gemini-4-carbon", thinkingOptionId: "high" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) },
      );
      assert.deepEqual(landed(explicitHigh), row(A, "gemini-4-carbon", "high", "accept-edits"), "explicit Carbon/high effort is honored");
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("H1 regression (rn-b766da504ea8): Lead - Claude with omitted provider and profile-override=1 preserves explicit plan mode", async () => {
  await withEnv(async () => {
    const h = harness();
    try {
      const explicitProvider = await h.spawn(
        { provider: C, modeId: "plan" },
        { labels: LABELS("Lead - Claude", { role: "lead", stakes: "normal", "profile-override": "1" }) },
      );
      assert.equal(explicitProvider.config.provider, C, "explicit provider stays claude");
      assert.equal(explicitProvider.config.modeId, "plan", "explicit provider retains plan mode");

      for (const [carrier, extra] of [
        ["label", { labels: LABELS("Lead - Claude", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["env", { labels: LABELS("Lead - Claude", { role: "lead", stakes: "normal" }), env: { VS_PROFILE_OVERRIDE: "1" } }],
      ]) {
        const omittedProvider = await h.spawn({ modeId: "plan" }, extra);
        assert.equal(omittedProvider.config.provider, C, `${carrier}: omitted provider resolves to claude`);
        assert.equal(omittedProvider.config.modeId, "plan", `${carrier}: omitted provider retains read-only plan mode`);
      }
    } finally {
      h.stop();
    }

    // Control: cross-provider failover from Lead - Claude to Lead - Gemini still drops Claude's plan mode.
    const hFailover = harness({ cappedProviders: capMap([C, "codex"]) });
    try {
      const failedOver = await hFailover.spawn(
        { modeId: "plan" },
        { labels: LABELS("Lead - Claude", { role: "lead", stakes: "normal", "profile-override": "1" }) },
      );
      assert.equal(failedOver.config.provider, A, "failover moves to antigravity-cli");
      assert.equal(failedOver.config.modeId, "accept-edits", "cross-provider failover replaces Claude plan mode with Gemini mode");
    } finally {
      hFailover.stop();
    }
  }, USER_PROFILES)();
});

test("M1 regression (rn-b766da504ea8): empty catalog cache with Lead - Gemini, profile-override=1, and omitted provider never pairs antigravity-cli with foreign claude-haiku-5-5", async (t) => {
  t.after(clearModelProbeCache);
  clearModelProbeCache();
  await withEnv(async () => {
    const h = harness();
    try {
      for (const [carrier, extra] of [
        ["label", { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["env", { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }), env: { VS_PROFILE_OVERRIDE: "1" } }],
      ]) {
        const out = await h.spawn({ model: "claude-haiku-5-5" }, extra);
        assert.notEqual(out.config.provider, A, `${carrier}: must not stamp antigravity-cli onto foreign claude-haiku-5-5`);
        assert.equal(isForeignModel(out.config.provider, out.config.model), false, `${carrier}: resulting provider/model pair must not be foreign`);
        assert.equal(out.config.model, "claude-haiku-5-5", `${carrier}: caller model preserved`);
        assert.equal(out.config.thinkingOptionId, undefined, `${carrier}: must not inherit Gemini Neon high effort`);
        assert.equal(out.config.modeId, undefined, `${carrier}: must not inherit Gemini accept-edits mode`);
      }
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});

test("M2 regression (rn-b766da504ea8): same-provider profile-override=1 preserves explicit caller featureValues such as shareMcp=off", async () => {
  const profilesWithFeatures = USER_PROFILES.map((p) =>
    p.name === "Lead - Gemini" || p.name === "Lead - Claude"
      ? { ...p, featureValues: { shareMcp: "on", keepDefault: "yes" } }
      : p,
  );
  await withEnv(async () => {
    const h = harness();
    try {
      for (const [label, cfg, extra] of [
        ["Lead - Gemini explicit provider", { provider: A, featureValues: { shareMcp: "off" } }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["Lead - Gemini omitted provider", { featureValues: { shareMcp: "off" } }, { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["Lead - Claude explicit provider", { provider: C, featureValues: { shareMcp: "off" } }, { labels: LABELS("Lead - Claude", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["Lead - Claude omitted provider + env", { featureValues: { shareMcp: "off" } }, { labels: LABELS("Lead - Claude", { role: "lead", stakes: "normal" }), env: { VS_PROFILE_OVERRIDE: "1" } }],
      ]) {
        const out = await h.spawn(cfg, extra);
        assert.equal(out.config.featureValues?.shareMcp, "off", `${label}: explicit shareMcp=off preserved`);
        assert.equal(out.config.featureValues?.keepDefault, "yes", `${label}: unspecified profile feature default still applied`);
      }

      // Control: without profile-override=1, the explicit profile's featureValues win.
      const normal = await h.spawn(
        { provider: A, featureValues: { shareMcp: "off" } },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }) },
      );
      assert.equal(normal.config.featureValues?.shareMcp, "on", "without profile-override, profile shareMcp=on wins");
    } finally {
      h.stop();
    }
  }, profilesWithFeatures)();
});

test("M3 regression (rn-b766da504ea8): Lead - Gemini with profile-override=1 and codex/gpt-6.2-sol without caller effort does not inherit Gemini Neon high", async () => {
  await withEnv(async () => {
    const h = harness();
    try {
      for (const [carrier, extra] of [
        ["label", { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) }],
        ["env", { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal" }), env: { VS_PROFILE_OVERRIDE: "1" } }],
      ]) {
        const out = await h.spawn({ provider: "codex", model: "gpt-6.2-sol" }, extra);
        assert.equal(out.config.provider, "codex", `${carrier}: codex provider preserved`);
        assert.equal(out.config.model, "gpt-6.2-sol", `${carrier}: gpt-6.2-sol model preserved`);
        assert.equal(out.config.thinkingOptionId, undefined, `${carrier}: must not inherit Gemini Neon high default`);
        assert.equal(out.config.modeId, undefined, `${carrier}: must not inherit Gemini accept-edits mode`);
      }

      // Control: explicit medium effort is preserved.
      const explicitMedium = await h.spawn(
        { provider: "codex", model: "gpt-6.2-sol", thinkingOptionId: "medium" },
        { labels: LABELS("Lead - Gemini", { role: "lead", stakes: "normal", "profile-override": "1" }) },
      );
      assert.equal(explicitMedium.config.provider, "codex");
      assert.equal(explicitMedium.config.model, "gpt-6.2-sol");
      assert.equal(explicitMedium.config.thinkingOptionId, "medium");
    } finally {
      h.stop();
    }
  }, USER_PROFILES)();
});
