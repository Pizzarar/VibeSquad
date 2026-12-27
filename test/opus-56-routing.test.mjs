import "./setup/hermetic.mjs";
// idea-3138: claude-opus-5-6 catalog row, spatial-role first rung, trial line beside opus-5-5 on the top/tierA rungs.
import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_PROVIDER_CHAINS, DEFAULT_STAKES_LADDER, DEFAULT_TIER_LADDER, SPATIAL_ROLE_MODELS, isUiPhaseLabel, modelIdByKey, registryRow, automaticRung } from "../server/provider-registry.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { buildRolesFromProfiles } from "../server/profiles-v2.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { resolveProfileWithFailover } from "../server/provider-failover.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { LEAD_HARD_CAP_DEFAULT, createLeadHandoffCoordinator, performLeadHandoffHttp, resetLeadHandoffState, resolveLeadProfile } from "../server/lead-handoff.mjs";
import { createRunnerHookHost } from "../server/backend/runner-hooks.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { RunnerBackend, spawnViaVsServer, toAgent } from "../server/backend/runner-backend.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { COORDINATOR_PROFILES, COORDINATOR_PROVIDERS } from "../server/coordinator-profiles.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { clearModelProbeCache } from "../server/providers-catalog.mjs";
import { modelProbeCache } from "../server/model-advertisements.mjs";
import { overlordProfile, spinUpOverlord } from "../src/skyZonesLogic.ts";
import { spawnEnvFor } from "../src/spawn-env.ts";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

const O56 = "claude-opus-5-6";
const route = (hint, stakes, extra = {}) => roleSpawnProfile(hint, { stakes, team: "t", lane: "l", callerRole: "lead", ...extra })?.route;

test("catalog: opus-5-6 is an active claude row keyed CLAUDE_OPUS_56_MODEL", () => {
  assert.equal(modelIdByKey("CLAUDE_OPUS_56_MODEL"), O56);
  const r = registryRow(O56);
  assert.equal(r.status, "active");
  assert.equal(r.family, "claude");
  assert.equal(r.pool, "claude");
});

test("ladder: opus-5-5 stays the first rung, 5-6 is the trial alternative (the Lead default moved via the Lead role rung, not the ladder)", () => {
  for (const rung of [DEFAULT_TIER_LADDER.claude.top, DEFAULT_STAKES_LADDER.claude["tierA-invariant"], DEFAULT_STAKES_LADDER.claude["tierA-security"]]) {
    assert.equal(rung.model, "claude-opus-5-5");
    assert.deepEqual(rung.alternatives.map(a => a.model), [O56]);
  }
  assert.deepEqual(ROLE_PROVIDER_CHAINS.lead, ["claude", "codex", "antigravity-cli"]);
});

test("spatial roles map to opus-5-6; other roles do not", () => {
  assert.deepEqual(Object.keys(SPATIAL_ROLE_MODELS).sort(), ["art-director", "art-painter", "ux-review"]);
  assert.equal(SPATIAL_ROLE_MODELS.implement, undefined);
});

test("spawn route: Art Painter / Art Director on claude get opus-5-6 high; an explicit model pin and Implement are left alone", () => {
  for (const role of ["Art Painter", "Art Director"]) {
    const r = route(role, "normal", { prefer: "claude" });
    assert.equal(r?.provider, "claude", role);
    assert.equal(r.model, O56, role);
    assert.equal(r.effort, "high", role);
  }
  const painter = route("Art Painter", "normal", { prefer: "claude" });
  assert.equal(painter.provider, "claude");
  assert.equal(painter.model, O56);
  const pinned = route("Art Painter", "normal", { prefer: "claude", explicitModel: "claude-sonnet-5-5" });
  assert.notEqual(pinned?.model, O56);
  const impl = route("Implement", "normal", { prefer: "claude" });
  assert.equal(impl.provider, "claude");
  assert.equal(impl.model, "claude-sonnet-5-5");
});

const adv = (ids) => ({ claude: { models: ids.map((id) => ({ id })) } });
const R = (hint, o = {}) => roleSpawnProfile(hint, { team: "t", lane: "l", callerRole: "lead", caps: [], advertisedModels: {}, ...o });

test("M1 fallback: UX Review with the other chains capped keeps a Sonnet route (no tierA-only wait from the 5-6 pin)", () => {
  const r = R("UX Review", { stakes: "normal", caps: ["antigravity-cli", "agy-claude"] });
  assert.notEqual(r?.reviewWaits?.kind, "tierA-only", JSON.stringify(r?.reviewWaits ?? r?.refusal));
  assert.ok(r?.profile, "dispatches");
  assert.equal(r.route.provider, "claude");
  assert.equal(r.route.model, "claude-sonnet-5-5");
});

test("M2 automatic: 5-6 advertised without 5-5 -> Tier A Implement never auto-picks 5-6; Lead does (12-22 owner Lead default)", () => {
  const advertisedModels = adv([O56, "claude-sonnet-5-5"]);
  const lead = R("lead", { stakes: "normal", prefer: "claude", advertisedModels: adv([O56]) });
  assert.ok(lead?.route, "lead routes");
  assert.equal(lead.route.model, O56, "Lead");
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    const impl = R("Implement", { stakes, prefer: "claude", advertisedModels });
    assert.ok(impl?.route, stakes);
    assert.notEqual(impl?.route?.model, O56, stakes);
  }
});

test("automaticRung rejects 5-6 for every non-Lead role; explicit and spatial pins stay available", () => {
  // 12-22 owner ("new leads should be spawning 5.6 not 5.5 opus"): role=lead only.
  assert.equal(automaticRung("claude", "top", "lead", O56), true, "lead");
  for (const role of ["implement", "review", "brainstorm", "planner", "pre-check"]) assert.equal(automaticRung("claude", "top", role, O56), false, role);
  assert.equal(registryRow(O56).status, "active");
  const art = R("Art Director", { stakes: "normal", prefer: "claude", advertisedModels: adv([O56, "claude-sonnet-5-5"]) });
  assert.equal(art?.route?.provider, "claude");
  assert.equal(art.route.model, O56);
});

// idea-3138 fu2: UI-phase normal Implement. Signal = explicit opt-in label vs.ui-phase=1 (uiPhase), never prompt text.
test("fu2: uiPhase normal Implement on claude pins opus-5-6 high; no signal stays Sonnet", () => {
  const ui = R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, advertisedModels: adv([O56, "claude-sonnet-5-5"]) });
  assert.equal(ui?.route?.provider, "claude");
  assert.equal(ui.route.model, O56);
  assert.equal(ui.route.effort, "high");
  const plain = R("Implement", { stakes: "normal", prefer: "claude", advertisedModels: adv([O56, "claude-sonnet-5-5"]) });
  assert.equal(plain.route.model, "claude-sonnet-5-5");
  assert.equal(isUiPhaseLabel("1"), true);
  assert.equal(isUiPhaseLabel("0"), false);
  assert.equal(isUiPhaseLabel(undefined), false);
});

test("fu2: uiPhase never pins explicit model, override, tierA, a capped claude, or a missing 5-6; Lead untouched", () => {
  const a = adv([O56, "claude-sonnet-5-5"]);
  assert.notEqual(R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, explicitModel: "claude-sonnet-5-5", advertisedModels: a })?.route?.model, O56, "explicit");
  assert.notEqual(R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, override: { provider: "claude", model: "claude-sonnet-5-5" }, advertisedModels: a })?.route?.model, O56, "override");
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    assert.notEqual(R("Implement", { stakes, prefer: "claude", uiPhase: true, advertisedModels: a })?.route?.model, O56, stakes);
  }
  assert.notEqual(R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, advertisedModels: adv(["claude-sonnet-5-5"]) })?.route?.model, O56, "5-6 not advertised");
  const capped = R("Implement", { stakes: "normal", prefer: "claude", uiPhase: true, caps: ["claude"], advertisedModels: a });
  assert.notEqual(capped?.route?.model, O56, "capped");
  // Lead untouched by uiPhase: it runs its own Lead default (Opus 5.6 since 12-22), same as without the signal.
  assert.equal(R("lead", { stakes: "normal", prefer: "claude", uiPhase: true, advertisedModels: a })?.route?.model,
    R("lead", { stakes: "normal", prefer: "claude", advertisedModels: a })?.route?.model, "lead");
  assert.notEqual(R("Review", { stakes: "normal", uiPhase: true, advertisedModels: a })?.route?.model, O56, "review");
});

// ---- 12-22 owner ("new leads should be spawning 5.6 not 5.5 opus"): Lead / Overlord default through the REAL spawn hook ----
process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
const HOOK_ENV = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
const HOOK_CWD = "/projects/VibeSquad/.worktrees/opus56-test";
const O55 = "claude-opus-5-5";
/** Saved = profiles.json carries the stock Lead - Claude row on Opus 5.5 (an old install); none = shipped pack rows only. */
const PROFILE_SETS = { saved: USER_PROFILES, none: [] };
/** seeded = profiles.json holds the shipped pack Lead - Claude row verbatim (first-run import). */
const SEEDED = DEFAULT_PACK_PROFILES.filter((p) => p.name === "Lead - Claude");
const SOL = "codex/gpt-6.2-sol";
/** The reviewCaller identity the hook sees: owner (UI), Buddy, Lead and worker agents. */
const CALLERS = { owner: { kind: "owner" }, buddy: { kind: "agent", role: "brainstorm" }, lead: { kind: "agent", role: "lead" }, worker: { kind: "agent", role: "worker" } };

async function withHook(profiles, fn, { modelModes, stakesLadder, advertised, cappedProviders = {}, usageProviders, dispatchSlots } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vs-opus56-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  const profilesPath = join(vsHome, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify({ profiles, ...(modelModes ? { providers: { modelModes } } : {}) }));
  if (stakesLadder) writeFileSync(join(vsHome, "stakes-ladder.json"), JSON.stringify(stakesLadder));
  if (advertised) modelProbeCache.set("claude", { at: Date.now(), value: { models: advertised.map((id) => ({ id, label: id })), source: "probe", at: Date.now() } });
  const prev = Object.fromEntries(HOOK_ENV.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { VIBESQUAD_HOME: vsHome, VIBESQUAD_TEAMS_FILE: teamsFile, VIBESQUAD_PROFILES_PATH: profilesPath,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(vsHome, "capped-providers.json") });
  let before;
  let now = 0;
  const stop = createPlugin({
    dispatchSlots: dispatchSlots ?? createDispatchSlots({ clock: () => now, ttlMs: 1 }), startWatcher: false, cappedProviders,
    ...(usageProviders !== undefined ? { usageProviders } : {}),
    setLabels: async () => {}, archiveAgent: async () => {}, applyAgentSettings: async () => {}, refuseAgent: async () => {},
  })({ before: (name, f) => { if (name === "agent.create") before = f; return () => {}; }, on: () => () => {} });
  const spawn = async (config, labels, env, caller) => {
    now++;
    const req = { config: { cwd: HOOK_CWD, ...config }, labels: { team: "vibesquad", lane: "vibesquad", ...labels }, ...(env ? { env } : {}) };
    if (/review/i.test(labels.profile)) req.env = { VS_WRITER_FAMILY: "glm", ...req.env };
    return (await routingFixture(before, caller)({ request: req })) ?? req;
  };
  try {
    await fn({ spawn, profilesPath, vsHome, cappedProvidersPath: process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH });
  } finally {
    stop();
    clearModelProbeCache();
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
}
const landedOn = (out) => `${out.config.provider}/${out.config.model}`;
const tryLand = (p) => p.then(landedOn, (e) => `refused:${e.code ?? e.message}`);
const hubView = (members = []) => ({
  team: { id: "vibesquad", name: "VibeSquad", color: "#fff", lanes: [] }, lanes: [],
  members: [{
    agent: { id: "buddy", title: "buddy", status: "idle", updatedAt: "2026-12-22T00:00:00Z", archivedAt: null, labels: { lane: "vibesquad" }, createdAt: "2026-12-22T00:00:00Z", cwd: HOOK_CWD },
    attention: null, kind: "brainstorm", agentType: "brainstorm", laneId: "vibesquad",
  }, ...members],
});
const closedOverlord = (labels, provider) => ({
  agent: { id: "old-ov", title: "Overlord", status: "closed", provider, updatedAt: "2026-12-22T01:00:00Z", archivedAt: null, labels, createdAt: "2026-12-22T00:00:00Z", cwd: HOOK_CWD },
  attention: null, kind: "lead", agentType: "lead", laneId: "vibesquad",
});
async function overlordLaunch(spawn, view, profiles) {
  const profile = overlordProfile(view, { profiles: profiles.length ? profiles : COORDINATOR_PROFILES, providers: COORDINATOR_PROVIDERS.map((p) => ({ ...p, status: "active", disabled: false })) });
  let out;
  await spinUpOverlord(view, {
    profile,
    spawn: async (req) => {
      const { labels, prompt: _p, approvalPolicy: _a, sandbox: _s, shareMcp: _m, ...config } = req;
      out = await spawn(config, labels, spawnEnvFor(labels, req.provider));
      return { id: "overlord" };
    },
  });
  return out;
}

test("hook: a Lead by name, alias or role name lands Opus 5.6 at normal and Tier A (saved 5.5 row and no saved rows)", async () => {
  for (const [set, profiles] of Object.entries(PROFILE_SETS)) {
    await withHook(profiles, async ({ spawn }) => {
      for (const profile of ["Lead - Claude", "Lead", "lead"]) {
        for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
          const at = `${set} ${profile} ${stakes}`;
          assert.equal(await tryLand(spawn({}, { profile, role: "lead", stakes })), `claude/${O56}`, at);
          assert.equal(await tryLand(spawn({ provider: "claude" }, { profile, role: "lead", stakes })), `claude/${O56}`, `${at} provider=claude`);
        }
      }
    });
  }
});

test("hook: Start Overlord and Resume Overlord land Opus 5.6 (saved 5.5 row and no saved rows)", async () => {
  for (const [set, profiles] of Object.entries(PROFILE_SETS)) {
    await withHook(profiles, async ({ spawn }) => {
      const start = await overlordLaunch(spawn, hubView(), profiles);
      assert.equal(landedOn(start), `claude/${O56}`, `${set} start`);
      const resumeView = hubView([closedOverlord(start.labels, "claude")]);
      const resumed = await overlordLaunch(spawn, resumeView, profiles);
      assert.equal(landedOn(resumed), `claude/${O56}`, `${set} resume`);
    });
  }
});

test("hook: a lead successor (resolveLeadProfile) launches Opus 5.6", async () => {
  for (const [set, profiles] of Object.entries(PROFILE_SETS)) {
    await withHook(profiles, async ({ profilesPath }) => {
      const noDisk = { cappedProviders: [], cappedProvidersPath: join(profilesPath, "..", "no-caps.json") };
      for (const labels of [{ role: "lead", profile: "lead" }, { role: "lead", "vs.profile-auto": "1", profile: "Lead - Claude" }]) {
        const { spawnCfg } = resolveLeadProfile({ provider: "claude", labels }, profilesPath, noDisk);
        assert.equal(`${spawnCfg.provider}/${spawnCfg.model}`, `claude/${O56}`, `${set} ${JSON.stringify(labels)}`);
      }
    });
  }
});

test("hook r3 H3: a worker or Buddy naming Lead - Claude keeps the base model (Opus 5.5), any caller, saved/seeded row or not", async () => {
  for (const [set, profiles] of Object.entries({ ...PROFILE_SETS, seeded: SEEDED })) {
    await withHook(profiles, async ({ spawn }) => {
      for (const role of ["worker", "brainstorm"]) {
        for (const [cn, caller] of Object.entries(CALLERS)) {
          for (const stakes of ["normal", "tierA-security"]) {
            for (const config of [{}, { provider: "claude" }]) {
              const at = `${set} ${role} ${cn} ${stakes} ${JSON.stringify(config)}`;
              assert.equal(await tryLand(spawn(config, { profile: "Lead - Claude", role, stakes }, undefined, caller)), `claude/${O55}`, at);
            }
          }
        }
      }
    });
  }
});

test("hook: Lead - Sonnet stays on Sonnet; an owner-marked saved 5.5 Lead row stays 5.5", async () => {
  await withHook([...USER_PROFILES, { name: "Lead - Sonnet", role: "lead", provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", thinkingOptionId: "medium" }], async ({ spawn }) => {
    assert.equal(await tryLand(spawn({}, { profile: "Lead - Sonnet", role: "lead" })), "claude/claude-sonnet-5-5");
    assert.equal(await tryLand(spawn({}, { profile: "Lead - Claude", role: "lead", "vs.profile-owner": "1" })), `claude/${O55}`);
  });
});

// Exact base (14b00a93d) landings, from the mod69 base probe (probe2 base2.clean.json): any change or refusal fails.
const NEON = "antigravity-cli/gemini-4-neon";
const NON_LEAD_BASE = {
  Implement: { normal: "antigravity-cli/gemini-helium-high", tierA: NEON },
  Review: { normal: NEON, tierA: NEON },
  "Pre-check": { normal: "antigravity-cli/gemini-4-hydrogen-low", tierA: NEON },
  Planner: { normal: NEON, tierA: NEON },
  "Work Order": { normal: NEON, tierA: NEON },
  Brainstorm: { normal: NEON, tierA: NEON },
  "Brainstorm - Claude": { normal: `claude/${O55}`, tierA: `claude/${O55}` },
};
test("hook: no non-Lead role gets Opus 5.6 automatically; every caller lands the exact base route (normal and Tier A, Opus 5.6 on or off)", async () => {
  for (const [tag, opts] of [["both on", {}], ["5.6 off", { modelModes: { [O56]: "off" } }]]) {
    await withHook(USER_PROFILES, async ({ spawn }) => {
      for (const [profile, want] of Object.entries(NON_LEAD_BASE)) {
        const role = profile.startsWith("Brainstorm") ? "brainstorm" : "worker";
        for (const [cn, caller] of Object.entries(CALLERS)) {
          for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
            for (const config of [{}, { provider: "claude" }]) {
              const got = await tryLand(spawn(config, { profile, role, stakes }, undefined, caller));
              assert.equal(got, stakes === "normal" ? want.normal : want.tierA, `${tag} ${profile} ${cn} ${stakes} ${JSON.stringify(config)}`);
            }
          }
        }
      }
    }, opts);
  }
});

test("hook: a customised claude Tier A rung is left alone for a Lead", async () => {
  const stakesLadder = { claude: { "tierA-security": { model: O55, effort: "medium" } } };
  await withHook([], async ({ spawn }) => {
    const out = await spawn({ provider: "claude" }, { profile: "lead", role: "lead", stakes: "tierA-security" });
    assert.equal(landedOn(out), `claude/${O55}`);
    // A per-stakes key customises the whole claude top tier (loadTierLadder), and a Lead runs the top tier at every stakes
    // value: the owner's rung wins everywhere.
    for (const stakes of ["tierA-invariant", "normal"]) {
      assert.equal(await tryLand(spawn({ provider: "claude" }, { profile: "lead", role: "lead", stakes })), `claude/${O55}`, stakes);
    }
  }, { stakesLadder });
});

test("hook: Opus 5.6 off / manual-only / unadvertised: a Lead never errors (Opus 5.5 or Sol/Neon), normal and Tier A", async () => {
  const cases = [
    ["off", { modelModes: { [O56]: "off" } }],
    ["manual-only", { modelModes: { [O56]: "manual-only" } }],
    ["unadvertised", { advertised: [O55, "claude-sonnet-5-5", "claude-haiku-5-5"] }],
  ];
  const ok = new Set([`claude/${O55}`, "codex/gpt-6.2-sol", "antigravity-cli/gemini-4-neon"]);
  for (const [tag, opts] of cases) {
    for (const [set, profiles] of Object.entries(PROFILE_SETS)) {
      await withHook(profiles, async ({ spawn }) => {
        for (const profile of ["Lead - Claude", "Lead", "lead"]) {
          for (const stakes of ["normal", "tierA-security"]) {
            const got = await tryLand(spawn({}, { profile, role: "lead", stakes }));
            assert.ok(ok.has(got), `${tag} ${set} ${profile} ${stakes}: ${got}`);
          }
        }
        const start = await overlordLaunch(spawn, hubView(), profiles);
        assert.ok(ok.has(landedOn(start)), `${tag} ${set} Overlord: ${landedOn(start)}`);
      }, opts);
    }
  }
});

// ---- r1 regression rows (Sol review of Mod68): one test per repro. Base = 14b00a93d result. ----
const lead = (extra = {}) => ({ profile: "Lead - Claude", role: "lead", ...extra });

test("r1 H1a: a worker naming the seeded saved Lead - Claude row (normal) stays Opus 5.5", async () => {
  await withHook(SEEDED, async ({ spawn }) => {
    for (const [cn, caller] of Object.entries(CALLERS)) {
      assert.equal(await tryLand(spawn({}, { profile: "Lead - Claude", role: "worker", stakes: "normal" }, undefined, caller)), `claude/${O55}`, cn);
    }
  });
});

test("r1 H1b: a worker on pack rows only lands Sol with 5.5 off and Opus 5.5 with 5.6 off", async () => {
  for (const [mode, want] of [[O55, SOL], [O56, `claude/${O55}`]]) {
    await withHook([], async ({ spawn }) => {
      for (const [cn, caller] of Object.entries(CALLERS)) {
        assert.equal(await tryLand(spawn({}, { profile: "Lead - Claude", role: "worker", stakes: "normal" }, undefined, caller)), want, `${mode} off ${cn}`);
      }
    }, { modelModes: { [mode]: "off" } });
  }
});

test("r1 H1c: a Buddy request naming the pack Lead - Claude row stays Opus 5.5", async () => {
  await withHook([], async ({ spawn }) => {
    for (const [cn, caller] of Object.entries(CALLERS)) {
      assert.equal(await tryLand(spawn({}, { profile: "Lead - Claude", role: "brainstorm", stakes: "normal" }, undefined, caller)), `claude/${O55}`, cn);
    }
  });
});

test("r1 H2: Tier A Lead keeps Opus 5.5 when owner-marked (saved row) or under a trusted owner override", async () => {
  await withHook(USER_PROFILES, async ({ spawn }) => {
    for (const [cn, caller] of Object.entries(CALLERS)) {
      assert.equal(await tryLand(spawn({}, lead({ stakes: "tierA-security", "vs.profile-owner": "1" }), undefined, caller)), `claude/${O55}`, `owner-marked ${cn}`);
    }
    const override = lead({ stakes: "tierA-security", "vs.route-override": `provider=claude model=${O55}` });
    assert.equal(await tryLand(spawn({}, override, undefined, CALLERS.owner)), `claude/${O55}`, "trusted owner override");
    // Changed on purpose: an untrusted (non-owner) override does not block the Lead default.
    for (const cn of ["buddy", "lead", "worker"]) assert.equal(await tryLand(spawn({}, override, undefined, CALLERS[cn])), `claude/${O56}`, `untrusted ${cn}`);
  });
});

test("r1 H3: 5.6 unadvertised + Sol/Neon off: resolveLeadProfile auto and a hook Lead request land Opus 5.5", async () => {
  const opts = { modelModes: { "gpt-6.2-sol": "off", "gemini-4-neon": "off" }, advertised: [O55, "claude-sonnet-5-5"] };
  for (const [set, profiles] of Object.entries({ ...PROFILE_SETS, seeded: SEEDED })) {
    await withHook(profiles, async ({ spawn, profilesPath }) => {
      const noDisk = { cappedProviders: [], cappedProvidersPath: join(profilesPath, "..", "no-caps.json") };
      const { spawnCfg } = resolveLeadProfile({ provider: "claude", labels: { role: "lead", "vs.profile-auto": "1", profile: "Lead - Claude" } }, profilesPath, noDisk);
      assert.equal(`${spawnCfg.provider}/${spawnCfg.model}`, `claude/${O55}`, `${set} resolveLeadProfile`);
      for (const [cn, caller] of Object.entries(CALLERS)) {
        for (const stakes of ["normal", "tierA-security"]) {
          assert.equal(await tryLand(spawn({}, lead({ stakes }), undefined, caller)), `claude/${O55}`, `${set} hook ${cn} ${stakes}`);
        }
      }
    }, opts);
  }
});

test("r1 H3: 5.6 off: a normal and Tier A Lead - Claude Lead request lands Opus 5.5 for every caller", async () => {
  for (const [set, profiles] of Object.entries({ ...PROFILE_SETS, seeded: SEEDED })) {
    await withHook(profiles, async ({ spawn }) => {
      for (const [cn, caller] of Object.entries(CALLERS)) {
        for (const stakes of ["normal", "tierA-security"]) {
          assert.equal(await tryLand(spawn({}, lead({ stakes }), undefined, caller)), `claude/${O55}`, `${set} ${cn} ${stakes}`);
        }
      }
    }, { modelModes: { [O56]: "off" } });
  }
});

test("r1 H4: a Buddy or Lead caller spawning a Lead by the saved name (normal) lands Opus 5.6", async () => {
  await withHook(USER_PROFILES, async ({ spawn }) => {
    for (const cn of ["buddy", "lead"]) {
      assert.equal(await tryLand(spawn({}, lead({ stakes: "normal" }), undefined, CALLERS[cn])), `claude/${O56}`, cn);
    }
  });
});

test("r1 M1: a saved tierA-security rung (Opus 5.5 high) wins for a Tier A named Lead", async () => {
  const stakesLadder = { claude: { "tierA-security": { model: O55, effort: "high" } } };
  for (const [set, profiles] of Object.entries(PROFILE_SETS)) {
    await withHook(profiles, async ({ spawn }) => {
      for (const [cn, caller] of Object.entries(CALLERS)) {
        assert.equal(await tryLand(spawn({}, lead({ stakes: "tierA-security" }), undefined, caller)), `claude/${O55}`, `${set} ${cn}`);
      }
    }, { stakesLadder });
  }
});

test("r1 M2 (intended): Lead - Sonnet lands Opus 5.6 at Tier A and stays Sonnet at normal", async () => {
  const sonnet = { name: "Lead - Sonnet", role: "lead", provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", thinkingOptionId: "medium" };
  await withHook([...USER_PROFILES, sonnet], async ({ spawn }) => {
    for (const [cn, caller] of Object.entries(CALLERS)) {
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        assert.equal(await tryLand(spawn({}, { profile: "Lead - Sonnet", role: "lead", stakes }, undefined, caller)), `claude/${O56}`, `${cn} ${stakes}`);
      }
      assert.equal(await tryLand(spawn({}, { profile: "Lead - Sonnet", role: "lead", stakes: "normal" }, undefined, caller)), "claude/claude-sonnet-5-5", `${cn} normal`);
    }
  });
});

test("r1 changed on purpose: 5.5 off -> a normal Lead lands Opus 5.6 (Tier A Sol); a trusted 5.5 override stays MODEL_DISABLED", async () => {
  await withHook(USER_PROFILES, async ({ spawn }) => {
    for (const [cn, caller] of Object.entries(CALLERS)) {
      assert.equal(await tryLand(spawn({}, lead({ stakes: "normal" }), undefined, caller)), `claude/${O56}`, `${cn} normal`);
      assert.equal(await tryLand(spawn({}, lead({ stakes: "tierA-security" }), undefined, caller)), SOL, `${cn} tierA`);
    }
    const override = lead({ stakes: "normal", "vs.route-override": `provider=claude model=${O55}` });
    assert.equal(await tryLand(spawn({}, override, undefined, CALLERS.owner)), "refused:MODEL_DISABLED");
  }, { modelModes: { [O55]: "off" } });
});

// ---- r3 H2 + M1 regression (rn-f4709abf6ea3): same-pool Opus 5.5 fallback runs inside candidate ranking ----
const SAVED_56_LEAD = [...USER_PROFILES.filter((p) => p.name !== "Lead - Claude"), { name: "Lead - Claude", role: "lead", provider: "claude", model: O56, modeId: "auto", thinkingOptionId: "medium" }];
const SONNET_LEAD = { name: "Lead - Sonnet", role: "lead", provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", thinkingOptionId: "medium" };
const GEMINI_LEAD = { name: "Lead - Gemini", role: "lead", provider: "antigravity-cli", model: "gemini-4-neon", modeId: "accept-edits", thinkingOptionId: "medium" };

test("r3 H2: 5.6 off/manual-only/unadvertised + Lead - Sonnet (Sonnet off) or Lead - Gemini (Gemini capped) dispatches Opus 5.5 and matches replay", async () => {
  const modeCases = [
    ["5.6 off", { modelModes: { [O56]: "off", "claude-sonnet-5-5": "off" } }, { modelModes: { [O56]: "off" } }],
    ["5.6 manual-only", { modelModes: { [O56]: "manual-only", "claude-sonnet-5-5": "off" } }, { modelModes: { [O56]: "manual-only" } }],
    ["5.6 unadvertised", { modelModes: { "claude-sonnet-5-5": "off" }, advertised: [O55, "claude-sonnet-5-5"] }, { advertised: [O55, "claude-sonnet-5-5"] }],
  ];
  for (const [modeTag, sonnetOpts, geminiOpts] of modeCases) {
    for (const [setTag, base] of [["saved-5.5", USER_PROFILES], ["saved-5.6", SAVED_56_LEAD]]) {
      for (const stakes of ["normal", "tierA-security"]) {
        const sonnetProfiles = [...base, SONNET_LEAD];
        await withHook(sonnetProfiles, async ({ spawn, profilesPath }) => {
          const at = `${modeTag} ${setTag} Lead - Sonnet ${stakes}`;
          const out = await spawn({}, { profile: "Lead - Sonnet", role: "lead", stakes });
          const replay = resolveRoute({ role: "Lead - Sonnet", lane: "vibesquad", stakes, profilesPath });
          assert.equal(landedOn(out), `claude/${O55}`, at);
          assert.equal(`${replay.provider}/${replay.model}`, landedOn(out), `${at} replay`);
          assert.doesNotMatch(out.labels?.["vs.route"] ?? "", /shadow=/, `${at} shadow`);
          if (stakes === "normal") {
            const fo = resolveProfileWithFailover("Lead - Sonnet", sonnetProfiles, [], { lane: "vibesquad", stakes, profilesPath });
            assert.equal(`${fo.profile?.provider}/${fo.profile?.model}`, `claude/${O55}`, `${at} failover`);
          }
        }, sonnetOpts);

        const geminiProfiles = [...base.filter((p) => p.name !== "Lead - Gemini"), GEMINI_LEAD];
        const usageProviders = [{ id: "antigravity-cli", usedPct: 100, status: "limit_reached" }];
        await withHook(geminiProfiles, async ({ spawn, profilesPath }) => {
          const at = `${modeTag} ${setTag} Lead - Gemini ${stakes}`;
          const out = await spawn({}, { profile: "Lead - Gemini", role: "lead", stakes });
          const replay = resolveRoute({ role: "Lead - Gemini", lane: "vibesquad", stakes, profilesPath, caps: ["antigravity-cli"] });
          assert.equal(landedOn(out), `claude/${O55}`, at);
          assert.equal(`${replay.provider}/${replay.model}`, landedOn(out), `${at} replay`);
          assert.doesNotMatch(out.labels?.["vs.route"] ?? "", /shadow=/, `${at} shadow`);
          if (stakes === "normal") {
            const fo = resolveProfileWithFailover("Lead - Gemini", geminiProfiles, usageProviders, { lane: "vibesquad", stakes, profilesPath });
            assert.equal(`${fo.profile?.provider}/${fo.profile?.model}`, `claude/${O55}`, `${at} failover`);
          }
        }, { ...geminiOpts, cappedProviders: { "antigravity-cli": true }, usageProviders });
      }
    }
  }
});

test("r3 M1: 5.6 off respects soft quota line (Claude 90% >= soft 70% -> Sol, matching normal and replay)", async () => {
  const usageProviders = [
    { id: "claude", usedPct: 90 },
    { id: "codex", usedPct: 10 },
    { id: "antigravity-cli", usedPct: 10 },
  ];
  const quota = { claude: { usedPct: 90, hard: 95, softOverQuota: true }, codex: { usedPct: 10, hard: 95 }, "antigravity-cli": { usedPct: 10, hard: 95 } };
  const softCaps = { claude: "90% >= soft 70%" };
  for (const [tag, profiles, modelModes] of [
    ["5.6-on baseline", USER_PROFILES, {}],
    ["5.6-off saved-5.5", USER_PROFILES, { [O56]: "off" }],
    ["5.6-off saved-5.6", SAVED_56_LEAD, { [O56]: "off" }],
  ]) {
    for (const stakes of ["normal", "tierA-security"]) {
      await withHook(profiles, async ({ spawn, profilesPath }) => {
        const at = `${tag} ${stakes}`;
        const out = await spawn({}, lead({ stakes }));
        const replay = resolveRoute({ role: "Lead - Claude", lane: "vibesquad", stakes, profilesPath, softCaps, quota });
        const fo = resolveProfileWithFailover("Lead - Claude", profiles, usageProviders, { lane: "vibesquad", stakes, profilesPath });
        assert.equal(landedOn(out), SOL, at);
        assert.equal(`${replay.provider}/${replay.model}`, landedOn(out), `${at} replay`);
        assert.equal(`${fo.profile?.provider}/${fo.profile?.model}`, SOL, `${at} failover`);
        assert.doesNotMatch(out.labels?.["vs.route"] ?? "", /shadow=/, `${at} shadow`);
      }, { modelModes, usageProviders });
    }
  }
});

test("r3 M1: 5.6 off respects last reserved Claude slot (94% + 1 lease >= 95% -> Sol, or refused when others capped)", async () => {
  const prevSoft = process.env.VS_QUOTA_SOFT_PCT;
  process.env.VS_QUOTA_SOFT_PCT = "99";
  try {
    const usage = [
      { id: "claude", usedPct: 94 },
      { id: "codex", usedPct: 10 },
      { id: "antigravity-cli", usedPct: 10 },
    ];
    const quota = { claude: { usedPct: 94, hard: 95 }, codex: { usedPct: 10, hard: 95 }, "antigravity-cli": { usedPct: 10, hard: 95 } };
    for (const [setTag, profiles] of [["saved-5.5", USER_PROFILES], ["saved-5.6", SAVED_56_LEAD]]) {
      const hookSlots = createDispatchSlots({ ttlMs: 60_000 });
      await hookSlots.reserve("claude", "lead", { usedPct: 94, hard: 95 }, "existing-lead", "k1");
      const foSlots = createDispatchSlots({ ttlMs: 60_000 });
      await foSlots.reserve("claude", "lead", { usedPct: 94, hard: 95 }, "existing-lead", "k1");
      await withHook(profiles, async ({ spawn, profilesPath }) => {
        const out = await spawn({}, lead({ stakes: "normal" }));
        const replay = resolveRoute({ role: "Lead - Claude", lane: "vibesquad", stakes: "normal", profilesPath, slots: foSlots, quota });
        const fo = resolveProfileWithFailover("Lead - Claude", profiles, usage, { lane: "vibesquad", stakes: "normal", profilesPath, slots: foSlots });
        assert.equal(landedOn(out), SOL, setTag);
        assert.equal(`${replay.provider}/${replay.model}`, landedOn(out), `${setTag} replay`);
        assert.equal(`${fo.profile?.provider}/${fo.profile?.model}`, SOL, `${setTag} failover`);
      }, { modelModes: { [O56]: "off" }, usageProviders: usage, dispatchSlots: hookSlots });

      const allCappedSlots = createDispatchSlots({ ttlMs: 60_000 });
      await allCappedSlots.reserve("claude", "lead", { usedPct: 94, hard: 95 }, "existing-lead", "k1");
      const allCappedUsage = [
        { id: "claude", usedPct: 94 },
        { id: "codex", usedPct: 100 },
        { id: "antigravity-cli", usedPct: 100 },
      ];
      await withHook(profiles, async ({ spawn }) => {
        await assert.rejects(
          () => spawn({}, lead({ stakes: "normal" })),
          (err) => err?.code === "NO_ELIGIBLE_POOL" && err?.exclusions?.claude === "reserved",
          `${setTag} all others capped`,
        );
      }, {
        modelModes: { [O56]: "off" },
        cappedProviders: { codex: true, "antigravity-cli": true },
        usageProviders: allCappedUsage,
        dispatchSlots: allCappedSlots,
      });
    }
  } finally {
    prevSoft === undefined ? delete process.env.VS_QUOTA_SOFT_PCT : (process.env.VS_QUOTA_SOFT_PCT = prevSoft);
  }
});

// ---- idea-3947: handoffs start on Opus 5.6 even when the row/profile carries vs.profile-owner ----
async function withHandoffHost(profiles, fn, hookOpts = {}) {
  resetLeadHandoffState();
  await withHook(profiles, async ({ spawn, profilesPath, vsHome, cappedProvidersPath }) => {
    const dir = join(vsHome, "..");
    mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
    const agents = new Map();
    const mk = (id, role, over = {}) => {
      const { labels: overLabels, ...rest } = over;
      const a = {
        id,
        title: role === "lead" ? `★ ${id}` : id,
        provider: "claude",
        model: O55,
        modeId: "auto",
        cwd: HOOK_CWD,
        status: "idle",
        createdAt: "2026-12-22T00:00:00.000Z",
        ...rest,
        labels: { team: "vibesquad", lane: "vibesquad", role, ...(role === "lead" ? { ord: "3", profile: "Lead - Claude" } : {}), ...overLabels },
      };
      agents.set(id, a);
      return a;
    };
    mk("buddy", "brainstorm");
    let seq = 0;
    const records = [];
    const backend = {
      async fetchAgents() { return { entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } }; },
      async fetchAgent(id) { return { agent: agents.get(id) ?? null }; },
      async updateAgent(id, { name, labels }) {
        const a = agents.get(id);
        if (a) { a.labels = { ...a.labels, ...labels }; if (name) a.title = name; }
      },
      async sendAgentPrompt() {},
      async deleteHeartbeat() {},
      async createAgent(req) {
        const { labels, prompt: _p, ...rest } = req;
        // Real runner admission (runner-backend.mjs:1681) has no caller on performLeadHandoffHttp -> { kind: "owner" }.
        const out = await spawn(rest.config, labels, req.env, CALLERS.owner);
        const id = `succ-${++seq}`;
        const a = {
          id,
          title: out.config.title ?? id,
          provider: out.config.provider,
          model: out.config.model,
          modeId: out.config.modeId,
          cwd: out.config.cwd ?? HOOK_CWD,
          status: "running",
          createdAt: new Date().toISOString(),
          labels: { ...(out.labels ?? labels) },
        };
        agents.set(id, a);
        records.push({ req, out, agent: a });
        return a;
      },
    };
    const handoff = (agentId, extra = {}) => performLeadHandoffHttp(
      { agentId, trigger: "buddy", callerId: "buddy", agentClient: backend, profilesPath, cappedProvidersPath, force: true, ...extra },
      dir,
      { baseHome: vsHome },
    );
    await fn({ spawn, mk, agents, records, handoff, profilesPath, cappedProvidersPath });
  }, hookOpts);
}

test("idea-3947 A: owner picked 5.6, capped handoff to GPT, handoff back -> 5.6", async () => {
  const cappedProviders = {};
  await withHandoffHost(USER_PROFILES, async ({ mk, records, handoff, cappedProvidersPath }) => {
    mk("lead-1", "lead", { model: O56, labels: { profile: "Lead - Claude", "vs.profile-owner": "1" } });
    // Cap Claude -> handoff fails over to GPT (Codex), recording vs.failover-from: Lead - Claude.
    cappedProviders.claude = { reason: "test cap" };
    writeFileSync(cappedProvidersPath, JSON.stringify({ claude: { reason: "test cap" } }));
    const toGpt = await handoff("lead-1");
    const rec1 = records.at(-1);
    assert.ok(toGpt.successorId, "toGpt.successorId");
    assert.equal(rec1.req.config.provider, "codex", "capped handoff request provider");
    assert.equal(rec1.out.config.provider, "codex", "capped handoff hook provider");
    assert.equal(rec1.agent.labels["vs.failover-from"], "Lead - Claude");
    // Lift cap -> handoff back returns to Lead - Claude on Opus 5.6.
    delete cappedProviders.claude;
    writeFileSync(cappedProvidersPath, JSON.stringify({}));
    const back = await handoff(toGpt.successorId);
    assert.equal(records.length, 2, "handoff back spawned a second successor");
    assert.ok(back.successorId, "back.successorId");
    const rec2 = records.at(-1);
    assert.equal(`${rec2.req.config.provider}/${rec2.req.config.model}`, `claude/${O56}`, "handoff back request");
    assert.equal(`${rec2.out.config.provider}/${rec2.out.config.model}`, `claude/${O56}`, "handoff back hook");
  }, { cappedProviders });
});

test("idea-3947 B: automatic lead, then handoff naming 'lead' and one naming 'Lead - Claude' with owner mark -> 5.6", async () => {
  await withHandoffHost(USER_PROFILES, async ({ mk, records, handoff }) => {
    mk("lead-auto", "lead", { model: O56, labels: { profile: "Lead - Claude", "vs.profile-auto": "1" } });
    const rRole = await handoff("lead-auto", { profile: "lead" });
    assert.ok(rRole.successorId, "rRole.successorId");
    const recRole = records.at(-1);
    assert.equal(`${recRole.req.config.provider}/${recRole.req.config.model}`, `claude/${O56}`, "handoff naming lead request");
    assert.equal(`${recRole.out.config.provider}/${recRole.out.config.model}`, `claude/${O56}`, "handoff naming lead hook");
    const rNamed = await handoff(rRole.successorId, { profile: "Lead - Claude" });
    assert.equal(records.length, 2, "named handoff spawned a second successor");
    assert.ok(rNamed.successorId, "rNamed.successorId");
    const recNamed = records.at(-1);
    assert.equal(recNamed.req.labels["vs.profile-owner"], "1", "named Lead - Claude carries owner mark");
    assert.equal(`${recNamed.req.config.provider}/${recNamed.req.config.model}`, `claude/${O56}`, "handoff naming Lead - Claude request");
    assert.equal(`${recNamed.out.config.provider}/${recNamed.out.config.model}`, `claude/${O56}`, "handoff naming Lead - Claude hook");
  });
});

test("idea-3947 C: two handoffs in a row stay on 5.6", async () => {
  await withHandoffHost(USER_PROFILES, async ({ mk, records, handoff }) => {
    mk("lead-1", "lead", { model: O56, labels: { profile: "Lead - Claude", "vs.profile-owner": "1" } });
    const r1 = await handoff("lead-1");
    assert.ok(r1.successorId, "r1.successorId");
    const rec1 = records.at(-1);
    assert.equal(`${rec1.req.config.provider}/${rec1.req.config.model}`, `claude/${O56}`, "first handoff request");
    assert.equal(`${rec1.out.config.provider}/${rec1.out.config.model}`, `claude/${O56}`, "first handoff hook");
    assert.equal(rec1.req.labels["vs.profile-owner"], "1");
    const r2 = await handoff(r1.successorId);
    assert.equal(records.length, 2, "second handoff spawned a second successor");
    assert.ok(r2.successorId, "r2.successorId");
    const rec2 = records.at(-1);
    assert.equal(`${rec2.req.config.provider}/${rec2.req.config.model}`, `claude/${O56}`, "second handoff request");
    assert.equal(`${rec2.out.config.provider}/${rec2.out.config.model}`, `claude/${O56}`, "second handoff hook");
  });
});

test("idea-3947 D: owner launch with explicit Opus 5.5 model still launches on 5.5", async () => {
  await withHook(USER_PROFILES, async ({ spawn }) => {
    // Route override on Lead - Claude (normal and tierA-security) and role route 'lead'.
    for (const profile of ["Lead - Claude", "lead"]) {
      for (const stakes of ["normal", "tierA-security"]) {
        const out = await spawn({}, { profile, role: "lead", stakes, "vs.route-override": `provider=claude model=${O55}` }, undefined, CALLERS.owner);
        assert.equal(landedOn(out), `claude/${O55}`, `owner override ${profile} ${stakes}`);
      }
    }
  });
});

test("idea-3947 E: owner-marked Lead - Sonnet, custom profile, and legacy Codex/Gemini rows resolve the same as on master", async () => {
  const customClaude = { name: "Lead - Custom", role: "lead", provider: "claude", model: O55, modeId: "auto", thinkingOptionId: "high" };
  const legacyCodex = { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "high" };
  const legacyGemini = { name: "Lead - Gemini", role: "lead", provider: "antigravity-cli", model: "gemini-4-hydrogen-medium", modeId: "accept-edits", thinkingOptionId: "high" };
  const profiles = [
    ...USER_PROFILES.filter((p) => !["Lead - Codex", "Lead - Gemini"].includes(p.name)),
    SONNET_LEAD,
    customClaude,
    legacyCodex,
    legacyGemini,
  ];
  await withHandoffHost(profiles, async ({ mk, records, handoff, spawn }) => {
    const cases = [
      // [profile, provider, handoffRequestModel, hookModel] — legacy Lead - Gemini stays hydrogen in handoff request,
      // and matches master's leadHydrogenGuard -> neon through the hook.
      ["Lead - Sonnet", "claude", "claude-sonnet-5-5", "claude-sonnet-5-5"],
      ["Lead - Custom", "claude", O55, O55],
      ["Lead - Codex", "codex", "gpt-6.3-astra", "gpt-6.3-astra"],
      ["Lead - Gemini", "antigravity-cli", "gemini-4-hydrogen-medium", "gemini-4-neon"],
    ];
    for (const [profileName, provider, reqModel, hookModel] of cases) {
      const id = `old-${profileName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      mk(id, "lead", { provider, model: reqModel, labels: { profile: profileName, "vs.profile-owner": "1" } });
      await handoff(id);
      const rec = records.at(-1);
      assert.equal(`${rec.req.config.provider}/${rec.req.config.model}`, `${provider}/${reqModel}`, `${profileName} handoff request`);
      assert.equal(`${rec.out.config.provider}/${rec.out.config.model}`, `${provider}/${hookModel}`, `${profileName} handoff hook`);
      const direct = await spawn({ provider }, { profile: profileName, role: "lead", "vs.profile-owner": "1" }, undefined, CALLERS.owner);
      assert.equal(landedOn(direct), `${provider}/${hookModel}`, `${profileName} direct hook`);
    }
  });
});

test("idea-3947 M1: owner-marked Lead - Sonnet, custom Claude row, and Lead - Claude with customised mode stay on base at Tier A and normal", async () => {
  const customClaude = { name: "Lead - Custom", role: "lead", provider: "claude", model: O55, modeId: "auto", thinkingOptionId: "high" };
  const customModeStock = { name: "Lead - Claude", role: "lead", provider: "claude", model: O55, modeId: "plan", thinkingOptionId: "medium" };
  const cases = [
    ["Lead - Sonnet", [...USER_PROFILES, SONNET_LEAD], "claude-sonnet-5-5"],
    ["Lead - Custom", [...USER_PROFILES, customClaude], O55],
    ["Lead - Claude (custom mode)", [customModeStock, ...USER_PROFILES.filter((p) => p.name !== "Lead - Claude")], O55, "Lead - Claude"],
  ];
  for (const [label, profiles, normalModel, profileName = label] of cases) {
    await withHook(profiles, async ({ spawn }) => {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const want = stakes === "normal" ? normalModel : O55;
        const out = await spawn({ provider: "claude" }, { profile: profileName, role: "lead", stakes, "vs.profile-owner": "1" }, undefined, CALLERS.owner);
        assert.equal(landedOn(out), `claude/${want}`, `${label} ${stakes}`);
      }
    });
  }
  // Sanity: bare owner-marked stock Lead - Claude stays on 5.5 (same as 0dbdd0bab); coordinator handoff with
  // vs.handoff-from + vs.profile-derived=model lifts to 5.6 at normal and both Tier A stakes.
  await withHook(USER_PROFILES, async ({ spawn }) => {
    for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
      const bare = await spawn({ provider: "claude" }, { profile: "Lead - Claude", role: "lead", stakes, "vs.profile-owner": "1" }, undefined, CALLERS.owner);
      assert.equal(landedOn(bare), `claude/${O55}`, `bare stock Lead - Claude ${stakes}`);
      const handoff = await spawn(
        { provider: "claude", model: O56 },
        { profile: "Lead - Claude", role: "lead", stakes, "vs.profile-owner": "1", "vs.handoff-from": "lead-1", "vs.profile-derived": "model" },
        undefined,
        CALLERS.owner,
      );
      assert.equal(landedOn(handoff), `claude/${O56}`, `handoff-lifted stock Lead - Claude ${stakes}`);
    }
  });
});

async function withRunnerHandoff({ profiles = USER_PROFILES, cappedProviders = {}, oldLead = {}, onAdmission } = {}, fn) {
  resetLeadHandoffState();
  const dir = mkdtempSync(join(tmpdir(), "vs-opus56-r3-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  const profilesPath = join(vsHome, "profiles.json");
  const cappedProvidersPath = join(vsHome, "capped-providers.json");
  writeFileSync(profilesPath, JSON.stringify({ profiles }));
  writeFileSync(cappedProvidersPath, JSON.stringify(cappedProviders));
  const prev = Object.fromEntries(HOOK_ENV.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    VIBESQUAD_HOME: vsHome, VIBESQUAD_TEAMS_FILE: teamsFile,
    VIBESQUAD_PROFILES_PATH: profilesPath, VIBESQUAD_CAPPED_PROVIDERS_PATH: cappedProvidersPath,
  });
  let before;
  let now = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => now, ttlMs: 1 }), startWatcher: false, cappedProviders,
    setLabels: async () => {}, archiveAgent: async () => {}, applyAgentSettings: async () => {}, refuseAgent: async () => {},
  })({ before: (name, f) => { if (name === "agent.create") before = f; return () => {}; }, on: () => () => {} });
  try {
    const { labels: oldLabels = {}, ...oldRest } = oldLead;
    const agents = new Map([
      ["lead-1", {
        id: "lead-1", title: "★ lead-1", provider: "claude", model: O56, modeId: "auto", cwd: HOOK_CWD,
        status: "idle", createdAt: "2026-12-22T00:00:00.000Z",
        ...oldRest,
        labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", profile: "Lead - Claude", "vs.profile-owner": "1", ...oldLabels },
      }],
      ["buddy", {
        id: "buddy", title: "buddy", provider: "claude", model: O55, modeId: "auto", cwd: HOOK_CWD,
        status: "idle", createdAt: "2026-12-22T00:00:00.000Z",
        labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      }],
    ]);
    const posted = [];
    const seenLabels = [];
    const rc = {
      vs: vsHome,
      home: join(vsHome, "runner"),
      requireRunning: async () => {},
      async request(method, path, body) {
        if (method === "POST" && path === "/agents") {
          posted.push(body);
          const a = {
            ...toAgent({ id: `succ-${posted.length}`, provider: body.provider, model: body.model, cwd: body.cwd, status: "running", meta: body.meta }),
            modeId: body.meta?.permissionMode ?? body.meta?.acpMode,
            createdAt: new Date().toISOString(),
          };
          agents.set(a.id, a);
          return { id: a.id, agent: a };
        }
        if (method === "POST" && /^\/agents\/[^/]+\/labels-if$/.test(path)) {
          const id = path.split("/")[2];
          const a = agents.get(id);
          if (!a) return { applied: false };
          for (const [k, allowed] of Object.entries(body.ifLabels ?? {})) {
            if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
          }
          a.labels = { ...a.labels, ...(body.labels ?? {}) };
          return { applied: true };
        }
        throw new Error(`unexpected runner request: ${method} ${path}`);
      },
      stream: () => ({ close() {} }),
    };
    const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", whosHere: async () => {} });
    backend.fetchAgents = async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } });
    backend.fetchAgent = async (id) => ({ agent: agents.get(id) ?? null });
    backend.updateAgent = async (id, { name, labels }) => {
      const a = agents.get(id);
      if (a) { a.labels = { ...a.labels, ...labels }; if (name) a.title = name; }
    };
    backend.sendAgentPrompt = async () => {};
    backend.deleteHeartbeat = async () => {};
    backend.hookHost = async () => ({
      async before(name, ctx) {
        now += 10;
        seenLabels.push({ ...(ctx.request?.labels ?? {}) });
        if (onAdmission) onAdmission({ ctx, profilesPath, index: seenLabels.length - 1 });
        return before(ctx);
      },
    });
    const handoff = () => performLeadHandoffHttp(
      { agentId: "lead-1", trigger: "buddy", callerId: "buddy", agentClient: backend, profilesPath, cappedProvidersPath, force: true },
      dir,
      { baseHome: vsHome },
    );
    const tokenWatchHandoff = async (agentId = "lead-1") => {
      const listeners = new Set();
      backend.subscribeEvents = (l) => { listeners.add(l); return () => listeners.delete(l); };
      backend.listAgents = async () => [...agents.values()];
      const watcher = startTokenWatcher({
        runner: backend, rootDir: dir, baseHome: vsHome, profilesPath,
        isAsleep: () => false,
        hardCapCompactWaitMs: 0,
      });
      try {
        const origEval = watcher.coordinator.evaluateLead.bind(watcher.coordinator);
        let evalPromise;
        watcher.coordinator.evaluateLead = (...args) => (evalPromise = origEval(...args));
        const a = agents.get(agentId);
        a.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 1, inputTokens: LEAD_HARD_CAP_DEFAULT + 1 };
        const ev = { kind: "agent", agent: { ...a, labels: { ...a.labels } } };
        for (const l of listeners) l(ev);
        assert.ok(evalPromise, "token watcher invoked evaluateLead");
        return await evalPromise;
      } finally {
        watcher.stop();
      }
    };
    await fn({ handoff, tokenWatchHandoff, backend, posted, seenLabels, profilesPath, agents });
  } finally {
    stop();
    clearModelProbeCache();
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
}

function runM2ModeChange(mode) {
  let mutateOnAdmission = true;
  return withRunnerHandoff({
    onAdmission({ profilesPath }) {
      if (mutateOnAdmission) {
        mutateOnAdmission = false;
        writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: mode } } }));
      }
    },
  }, async ({ handoff, backend, posted, seenLabels, profilesPath }) => {
    const res = await handoff();
    assert.ok(res.successorId, `${mode}: successor created`);
    assert.equal(posted.length, 1, `${mode}: one runner POST /agents`);
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`, `${mode}: mode change restores 5.5`);
    assert.equal(seenLabels[0]?.["vs.profile-derived"], "model", `${mode}: handoff marks generated model profile-derived`);

    // Direct explicit 5.5 pick (even while 5.6 is active) stays unmarked and launches 5.5.
    writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES }));
    await backend.createAgent({
      config: { provider: "claude", model: O55, cwd: HOOK_CWD, title: "★ explicit-55" },
      initialPrompt: "hi",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", profile: "Lead - Claude", "vs.route-override": `provider=claude model=${O55}` },
    });
    assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O55}`, `${mode}: explicit 5.5 pick launches 5.5`);
    assert.equal(seenLabels[1]?.["vs.profile-derived"], undefined, `${mode}: explicit 5.5 pick is never marked profile-derived`);
    assert.equal(posted[1].meta?.labels?.["vs.profile-derived"], undefined, `${mode}: explicit 5.5 POST never marked profile-derived`);
  });
}

test("idea-3947 M2 (manual-only): mode change between handoff pick and runner admission restores 5.5; explicit 5.5 pick stays 5.5", () => runM2ModeChange("manual-only"));
test("idea-3947 M2 (off): mode change between handoff pick and runner admission restores 5.5; explicit 5.5 pick stays 5.5", () => runM2ModeChange("off"));

test("idea-3947 r3 M1 (codex failover): effort-edited legacy Lead - Codex is not marked profile-derived and launches Sol", async () => {
  const legacyCodex = { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "low" };
  const profiles = [...USER_PROFILES.filter((p) => p.name !== "Lead - Codex"), legacyCodex];
  await withRunnerHandoff({
    profiles,
    cappedProviders: { claude: { reason: "test cap" } },
  }, async ({ handoff, posted, seenLabels }) => {
    const res = await handoff();
    assert.ok(res.successorId, "successor created");
    assert.equal(posted.length, 1, "one runner POST /agents");
    assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, "codex failover must not mark model profile-derived");
    assert.equal(`${posted[0].provider}/${posted[0].model}`, "codex/gpt-6.2-sol", "codex failover launches Sol");
  });
});

test("idea-3947 r3 M1 (gemini failover): effort-edited legacy Lead - Gemini is not marked profile-derived and launches Neon", async () => {
  const legacyGemini = { name: "Lead - Gemini", role: "lead", provider: "antigravity-cli", model: "gemini-4-hydrogen-medium", modeId: "accept-edits", thinkingOptionId: "low" };
  const profiles = [...USER_PROFILES.filter((p) => p.name !== "Lead - Gemini"), legacyGemini];
  await withRunnerHandoff({
    profiles,
    cappedProviders: { claude: { reason: "test cap" }, codex: { reason: "test cap" } },
  }, async ({ handoff, posted, seenLabels }) => {
    const res = await handoff();
    assert.ok(res.successorId, "successor created");
    assert.equal(posted.length, 1, "one runner POST /agents");
    assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, "gemini failover must not mark model profile-derived");
    assert.equal(`${posted[0].provider}/${posted[0].model}`, "antigravity-cli/gemini-4-neon", "gemini failover launches Neon");
  });
});

// ---- idea-3947 round 4 ----
function runTokenWatchMode(mode) {
  let mutateOnAdmission = mode !== "active";
  return withRunnerHandoff({
    onAdmission({ profilesPath }) {
      if (mutateOnAdmission) {
        mutateOnAdmission = false;
        writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: mode } } }));
      }
    },
  }, async ({ tokenWatchHandoff, posted, seenLabels }) => {
    await tokenWatchHandoff();
    assert.equal(posted.length, 1, `${mode}: one runner POST /agents`);
    assert.equal(seenLabels[0]?.["vs.profile-derived"], "model", `${mode}: token-watch handoff marks lifted model profile-derived`);
    const want = mode === "active" ? O56 : O55;
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${want}`, `${mode}: token-watch hard-cap handoff launches ${want}`);
  });
}

test("idea-3947 r4 M1 (token-watch active): hard-cap handoff marks vs.profile-derived and launches 5.6", () => runTokenWatchMode("active"));
test("idea-3947 r4 M1 (token-watch manual-only): mode change before admission launches 5.5", () => runTokenWatchMode("manual-only"));
test("idea-3947 r4 M1 (token-watch off): mode change before admission launches 5.5", () => runTokenWatchMode("off"));

test("idea-3947 r4 M2: owner-marked request with explicit config.model=claude-opus-5-5 keeps 5.5 (saved and pack, normal and Tier A)", async () => {
  for (const [setTag, profiles] of Object.entries(PROFILE_SETS)) {
    await withHook(profiles, async ({ spawn }) => {
      for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
        const out = await spawn(
          { provider: "claude", model: O55 },
          { profile: "Lead - Claude", role: "lead", stakes, "vs.profile-owner": "1" },
          undefined,
          CALLERS.owner,
        );
        assert.equal(landedOn(out), `claude/${O55}`, `${setTag} ${stakes}`);
      }
    });
  }
});

test("idea-3947 r4 M3: owner-marked Resume Overlord (skyZonesLogic shape) keeps 5.5 (same as 0dbdd0bab)", async () => {
  for (const [setTag, profiles] of Object.entries(PROFILE_SETS)) {
    await withHook(profiles, async ({ spawn }) => {
      const resumeView = hubView([closedOverlord({
        team: "vibesquad", lane: "vibesquad", lead: "vibesquad", role: "lead",
        profile: "Lead - Claude", "vs.profile-owner": "1",
      }, "claude")]);
      const resumed = await overlordLaunch(spawn, resumeView, profiles);
      assert.equal(resumed.labels?.["vs.profile-owner"], "1", `${setTag} keeps owner mark`);
      assert.equal(resumed.labels?.["vs.profile-derived"], "model", `${setTag} skyZonesLogic derived label`);
      assert.equal(resumed.labels?.["vs.handoff-from"], undefined, `${setTag} no handoff-from`);
      assert.equal(landedOn(resumed), `claude/${O55}`, `${setTag} owner-marked Resume Overlord`);
    });
  }
});

test("idea-3947 r4: lifted lead handing off to Codex carries no vs.profile-derived marker (failover and explicit)", async () => {
  // Via cap failover from a lifted lead carrying vs.profile-derived: model.
  await withRunnerHandoff({
    oldLead: { model: O56, labels: { "vs.profile-derived": "model" } },
    cappedProviders: { claude: { reason: "test cap" } },
  }, async ({ handoff, posted, seenLabels }) => {
    const res = await handoff();
    assert.ok(res.successorId, "failover successor created");
    assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, "failover to Codex drops vs.profile-derived");
    assert.equal(posted[0].meta?.labels?.["vs.profile-derived"], undefined, "failover POST has no vs.profile-derived");
  });
  // Via explicit profile: Lead - Codex from a lifted lead carrying vs.profile-derived: model.
  await withRunnerHandoff({
    oldLead: { model: O56, labels: { "vs.profile-derived": "model" } },
  }, async ({ backend, profilesPath, cappedProvidersPath, posted, seenLabels }) => {
    const vsHome = join(profilesPath, "..");
    const dir = join(vsHome, "..");
    const res = await performLeadHandoffHttp(
      { agentId: "lead-1", trigger: "buddy", callerId: "buddy", profile: "Lead - Codex", agentClient: backend, profilesPath, cappedProvidersPath, force: true },
      dir,
      { baseHome: vsHome },
    );
    assert.ok(res.successorId, "explicit Codex successor created");
    assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, "explicit Codex handoff drops vs.profile-derived");
    assert.equal(posted[0].meta?.labels?.["vs.profile-derived"], undefined, "explicit Codex POST has no vs.profile-derived");
  });
});

// ---- idea-3947 round 5 ----
async function withRaceHandoff({ profiles = USER_PROFILES, profilesFile, stakesLadder, oldLead = {}, onReviewCaller, onRefusal } = {}, fn) {
  resetLeadHandoffState();
  const dir = mkdtempSync(join(tmpdir(), "vs-opus56-r5-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  const profilesPath = join(vsHome, "profiles.json");
  const cappedProvidersPath = join(vsHome, "capped-providers.json");
  writeFileSync(profilesPath, JSON.stringify(profilesFile ?? { profiles }));
  writeFileSync(cappedProvidersPath, JSON.stringify({}));
  if (stakesLadder) writeFileSync(join(vsHome, "stakes-ladder.json"), JSON.stringify(stakesLadder));
  const prev = Object.fromEntries(HOOK_ENV.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    VIBESQUAD_HOME: vsHome, VIBESQUAD_TEAMS_FILE: teamsFile,
    VIBESQUAD_PROFILES_PATH: profilesPath, VIBESQUAD_CAPPED_PROVIDERS_PATH: cappedProvidersPath,
  });
  let now = 0;
  let reserveCalls = 0;
  const rawSlots = createDispatchSlots({ clock: () => now, ttlMs: 1 });
  const dispatchSlots = Object.assign(Object.create(rawSlots), rawSlots, {
    reserve: async (...args) => { reserveCalls++; return rawSlots.reserve(...args); },
  });
  let before;
  const stop = createPlugin({
    dispatchSlots, startWatcher: false, cappedProviders: {},
    setLabels: async () => {}, archiveAgent: async () => {}, applyAgentSettings: async () => {}, refuseAgent: async () => {},
  })({ before: (name, f) => { if (name === "agent.create") before = f; return () => {}; }, on: () => () => {} });
  let pluginHost = null;
  try {
    const { labels: oldLabels = {}, ...oldRest } = oldLead;
    const agents = new Map([
      ["lead-1", {
        id: "lead-1", title: "★ lead-1", provider: "claude", model: O56, modeId: "auto", cwd: HOOK_CWD,
        status: "idle", createdAt: "2026-12-22T00:00:00.000Z",
        ...oldRest,
        labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", profile: "Lead - Claude", "vs.profile-owner": "1", ...oldLabels },
      }],
      ["buddy", {
        id: "buddy", title: "buddy", provider: "claude", model: O55, modeId: "auto", cwd: HOOK_CWD,
        status: "idle", createdAt: "2026-12-22T00:00:00.000Z",
        labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      }],
    ]);
    const posted = [];
    const seenLabels = [];
    const attempts = [];
    const rc = {
      vs: vsHome,
      home: join(vsHome, "runner"),
      requireRunning: async () => {},
      async request(method, path, body) {
        if (method === "POST" && path === "/agents") {
          posted.push(body);
          const a = {
            ...toAgent({ id: `succ-${posted.length}`, provider: body.provider, model: body.model, cwd: body.cwd, status: "running", meta: body.meta }),
            modeId: body.meta?.permissionMode ?? body.meta?.acpMode,
            createdAt: new Date().toISOString(),
          };
          agents.set(a.id, a);
          return { id: a.id, agent: a };
        }
        if (method === "POST" && /^\/agents\/[^/]+\/labels-if$/.test(path)) {
          const id = path.split("/")[2];
          const a = agents.get(id);
          if (!a) return { applied: false };
          for (const [k, allowed] of Object.entries(body.ifLabels ?? {})) {
            if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
          }
          a.labels = { ...a.labels, ...(body.labels ?? {}) };
          return { applied: true };
        }
        throw new Error(`unexpected runner request: ${method} ${path}`);
      },
      stream: () => ({ close() {} }),
    };
    const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", whosHere: async () => {} });
    backend.fetchAgents = async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } });
    backend.listAgents = async () => [...agents.values()];
    backend.fetchAgent = async (id) => ({ agent: agents.get(id) ?? null });
    backend.getAgent = async (id) => agents.get(id) ?? null;
    backend.updateAgent = async (id, { name, labels }) => {
      const a = agents.get(id);
      if (a) { a.labels = { ...a.labels, ...labels }; if (name) a.title = name; }
    };
    backend.sendAgentPrompt = async () => {};
    backend.deleteHeartbeat = async () => {};
    backend.subscribeEvents = () => () => {};
    let reviewCallerCalls = 0;
    backend.hookHost = async () => ({
      async before(name, ctx) {
        now += 10;
        const idx = attempts.length;
        seenLabels.push({ ...(ctx.request?.labels ?? {}) });
        const wrappedCtx = {
          ...ctx,
          reviewCaller: async () => {
            reviewCallerCalls++;
            if (onReviewCaller) onReviewCaller({ profilesPath, call: reviewCallerCalls, attempt: idx, ctx });
            return ctx.reviewCaller ? ctx.reviewCaller() : { kind: "owner" };
          },
        };
        try {
          const out = await before(wrappedCtx);
          attempts.push({ ok: true, model: out?.config?.model });
          return out;
        } catch (err) {
          attempts.push({ ok: false, code: err?.code, spawnRefused: err?.spawnRefused, refusedTarget: err?.refusedTarget, message: err?.message });
          if (onRefusal) onRefusal({ profilesPath, attempt: idx, err });
          throw err;
        }
      },
    });
    const httpHandoff = (extra = {}) => performLeadHandoffHttp(
      { agentId: "lead-1", trigger: "buddy", callerId: "buddy", agentClient: backend, profilesPath, cappedProvidersPath, force: true, ...extra },
      dir,
      { baseHome: vsHome },
    );
    const tokenWatchHandoff = async () => {
      const listeners = new Set();
      backend.subscribeEvents = (l) => { listeners.add(l); return () => listeners.delete(l); };
      const watcher = startTokenWatcher({
        runner: backend, rootDir: dir, baseHome: vsHome, profilesPath,
        isAsleep: () => false, hardCapCompactWaitMs: 0,
      });
      try {
        const origEval = watcher.coordinator.evaluateLead.bind(watcher.coordinator);
        let evalPromise;
        watcher.coordinator.evaluateLead = (...args) => (evalPromise = origEval(...args));
        const a = agents.get("lead-1");
        a.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 1, inputTokens: LEAD_HARD_CAP_DEFAULT + 1 };
        for (const l of listeners) l({ kind: "agent", agent: { ...a, labels: { ...a.labels } } });
        assert.ok(evalPromise, "token watcher invoked evaluateLead");
        return await evalPromise;
      } finally {
        watcher.stop();
      }
    };
    const pluginHostHandoff = async (opts = {}) => {
      pluginHost = await createRunnerHookHost(backend, {
        startWatcher: false,
        deps: {
          dispatchSlots, cappedProviders: {},
          setLabels: async () => {}, archiveAgent: async () => {}, applyAgentSettings: async () => {}, refuseAgent: async () => {},
        },
      });
      const old = agents.get("lead-1");
      return await pluginHost.dispose.handoffCoordinator.triggerSelfHandoff(old, {
        trigger: "buddy", callerId: "buddy", force: true, ...opts,
      });
    };
    const readMetricRows = () => {
      const file = join(vsHome, "teams", "vibesquad", "log.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "metric");
    };
    await fn({
      httpHandoff, tokenWatchHandoff, pluginHostHandoff, backend, posted, seenLabels, attempts,
      profilesPath, agents, vsHome, dir, getReserveCalls: () => reserveCalls, dispatchSlots, readMetricRows,
    });
  } finally {
    pluginHost?.dispose?.();
    stop();
    clearModelProbeCache();
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const adapter of ["http", "token-watch", "plugin-host"]) {
  for (const mode of ["manual-only", "off"]) {
    test(`idea-3947 r5 M1 (${adapter}, ${mode}): race between admission and final mode check retries once and launches 5.5`, async () => {
      let flipped = false;
      await withRaceHandoff({
        onReviewCaller({ profilesPath, call }) {
          if (!flipped && call === 2) {
            flipped = true;
            writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: mode } } }));
          }
        },
      }, async ({ httpHandoff, tokenWatchHandoff, pluginHostHandoff, posted, seenLabels, attempts, agents, getReserveCalls, readMetricRows }) => {
        if (adapter === "http") {
          const res = await httpHandoff();
          assert.ok(res.successorId, `${adapter}/${mode}: successor created`);
        } else if (adapter === "token-watch") {
          await tokenWatchHandoff();
        } else {
          const res = await pluginHostHandoff();
          assert.ok(res.successorId, `${adapter}/${mode}: successor created`);
        }
        assert.equal(attempts.length, 2, `${adapter}/${mode}: first attempt refused, second admitted`);
        assert.equal(attempts[0].ok, false);
        assert.equal(attempts[0].code, "MODEL_DISABLED");
        assert.equal(attempts[0].spawnRefused, true);
        assert.equal(attempts[0].refusedTarget, `claude/${O56}`);
        assert.equal(attempts[1].ok, true);
        assert.equal(posted.length, 1, `${adapter}/${mode}: exactly one runner POST /agents`);
        assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`, `${adapter}/${mode}: successor runs 5.5`);
        assert.equal(seenLabels[0]?.["vs.profile-derived"], "model");
        assert.equal(seenLabels[1]?.["vs.profile-derived"], undefined);
        const succs = [...agents.values()].filter((a) => a.id.startsWith("succ-"));
        assert.equal(succs.length, 1, `${adapter}/${mode}: exactly one successor agent`);
        assert.equal(getReserveCalls(), 1, `${adapter}/${mode}: exactly one dispatch-slot lease reserved`);
        const metrics = readMetricRows().map((m) => m.text);
        const routeRows = metrics.filter((t) => t.startsWith("route: "));
        const piRows = metrics.filter((t) => t.startsWith("prompt-injection "));
        assert.ok(routeRows.length >= 1 && routeRows.length <= 2, `${adapter}/${mode}: expected 1-2 route metric rows (refused 5.6 + launched 5.5), got ${JSON.stringify(routeRows)}`);
        assert.match(routeRows.at(-1), new RegExp(`\\bmodel=${O55}\\b`), `${adapter}/${mode}: final route metric records 5.5`);
        if (routeRows.length === 2) assert.match(routeRows[0], new RegExp(`\\bmodel=${O56}\\b`), `${adapter}/${mode}: refused attempt route metric records 5.6`);
        assert.ok(piRows.length >= 1 && piRows.length <= 2, `${adapter}/${mode}: expected 1-2 prompt-injection metric rows (refused + launched), got ${JSON.stringify(piRows)}`);
      });
    });
  }
}

test("idea-3947 r8 M2 (HTTP spawnViaVsServer): MODEL_DISABLED refusal preserves code and refusedTarget across /__vibesquad/runner/spawn", async () => {
  const err = Object.assign(new Error('refused lead spawn: "claude/claude-opus-5-6" is off'), {
    spawnRefused: true, reason: "model-disabled", code: "MODEL_DISABLED", refusedTarget: `claude/${O56}`,
  });
  const backend = { createAgent: async () => { throw err; } };
  await assert.rejects(
    () => spawnViaVsServer(
      { config: { provider: "claude", model: O56, cwd: HOOK_CWD }, labels: { role: "lead" } },
      { id: "rn-a", token: "t" },
      {
        env: { VIBESQUAD_PORT: "4999" },
        fetchImpl: async (_url, req) => {
          let code = 200;
          let json = null;
          await handleRunnerApi(
            { url: "/__vibesquad/runner/spawn", method: req.method, on() {} },
            {},
            { readBody: async () => JSON.parse(req.body), sendJson: (_r, c, j) => { code = c; json = j; }, backend },
          );
          return new Response(JSON.stringify(json), { status: code, headers: { "content-type": "application/json" } });
        },
      },
    ),
    (e) => e.code === "MODEL_DISABLED" && e.refusedTarget === `claude/${O56}` && e.spawnRefused === undefined,
  );
});

for (const mode of ["manual-only", "off"]) {
  test(`idea-3947 r5 M2 (lead alias, ${mode}, before admission): unmarked, returns MODEL_DISABLED, zero successors`, async () => {
    let mutated = false;
    await withRunnerHandoff({
      oldLead: { labels: { profile: "lead", "vs.profile-owner": "1" } },
      onAdmission({ profilesPath }) {
        if (!mutated) {
          mutated = true;
          writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: mode } } }));
        }
      },
    }, async ({ handoff, posted, seenLabels }) => {
      await assert.rejects(() => handoff(), (e) => e.code === "MODEL_DISABLED");
      assert.equal(seenLabels.length, 1, `lead alias ${mode} before admission: no retry`);
      assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, `lead alias ${mode} must stay unmarked`);
      assert.equal(posted.length, 0, `lead alias ${mode} before admission: zero successors`);
    });
  });

  test(`idea-3947 r5 M2 (lead alias, ${mode}, race before final check): unmarked, returns MODEL_DISABLED, zero successors`, async () => {
    let flipped = false;
    await withRaceHandoff({
      oldLead: { labels: { profile: "lead", "vs.profile-owner": "1" } },
      onReviewCaller({ profilesPath, call }) {
        if (!flipped && call === 2) {
          flipped = true;
          writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: mode } } }));
        }
      },
    }, async ({ httpHandoff, posted, seenLabels, attempts, agents }) => {
      await assert.rejects(() => httpHandoff(), (e) => e.code === "MODEL_DISABLED" && e.spawnRefused === true);
      assert.equal(seenLabels.length, 1, `lead alias ${mode} race: no retry`);
      assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, `lead alias ${mode} race: must stay unmarked`);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].code, "MODEL_DISABLED");
      assert.equal(posted.length, 0);
      assert.equal([...agents.values()].filter((a) => a.id.startsWith("succ-")).length, 0);
    });
  });
}

test("idea-3947 r5 M1 (retry bounds): second refusal, other code, and unmarked handoffs are never retried", async () => {
  const mkCoord = (vsHome, dir, profilesPath, createAgent, extraProfiles = []) => {
    const oldLead = {
      id: "lead-1", title: "★ lead-1", provider: "claude", model: O56, modeId: "auto", cwd: HOOK_CWD, status: "idle",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", profile: "Lead - Claude", "vs.profile-owner": "1" },
    };
    const coord = createLeadHandoffCoordinator({
      rootDir: dir, baseHome: vsHome, profilesPath, cappedProviders: {},
      listAgents: async () => [oldLead], getAgent: async (id) => (id === "lead-1" ? oldLead : null),
      setLabels: async () => {}, sendMessage: async () => {}, deleteHeartbeat: async () => {},
      createAgent,
    });
    return { coord, oldLead };
  };
  const dir = mkdtempSync(join(tmpdir(), "vs-opus56-r5-bounds-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  const profilesPath = join(vsHome, "profiles.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  writeFileSync(profilesPath, JSON.stringify({ profiles: [...USER_PROFILES, SONNET_LEAD] }));
  const prev = Object.fromEntries(HOOK_ENV.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    VIBESQUAD_HOME: vsHome, VIBESQUAD_TEAMS_FILE: teamsFile,
    VIBESQUAD_PROFILES_PATH: profilesPath, VIBESQUAD_CAPPED_PROVIDERS_PATH: join(vsHome, "capped-providers.json"),
  });
  try {
    // 1. Second MODEL_DISABLED refusal is NOT retried again (2 calls total).
    let n1 = 0;
    const c1 = mkCoord(vsHome, dir, profilesPath, async () => {
      n1++;
      throw Object.assign(new Error("disabled"), { spawnRefused: true, code: "MODEL_DISABLED", refusedTarget: `claude/${O56}` });
    });
    await assert.rejects(() => c1.coord.triggerSelfHandoff(c1.oldLead, { trigger: "buddy", force: true }), (e) => e.code === "MODEL_DISABLED");
    assert.equal(n1, 2, "exactly one retry on repeated MODEL_DISABLED");

    // 1b. MODEL_DISABLED for 5.5 or with no refusedTarget is NOT retried (1 call total).
    for (const [label, extra] of [["5.5", { refusedTarget: `claude/${O55}` }], ["missing-target", {}]]) {
      let n = 0;
      const c = mkCoord(vsHome, dir, profilesPath, async () => {
        n++;
        throw Object.assign(new Error("disabled"), { spawnRefused: true, code: "MODEL_DISABLED", ...extra });
      });
      await assert.rejects(() => c.coord.triggerSelfHandoff(c.oldLead, { trigger: "buddy", force: true }), (e) => e.code === "MODEL_DISABLED");
      assert.equal(n, 1, `${label}: MODEL_DISABLED must not retry`);
    }

    // 2. Refusal with another code is NOT retried (1 call total).
    let n2 = 0;
    const c2 = mkCoord(vsHome, dir, profilesPath, async () => {
      n2++;
      throw Object.assign(new Error("provider off"), { spawnRefused: true, code: "PROVIDER_DISABLED" });
    });
    await assert.rejects(() => c2.coord.triggerSelfHandoff(c2.oldLead, { trigger: "buddy", force: true }), (e) => e.code === "PROVIDER_DISABLED");
    assert.equal(n2, 1, "no retry on non-MODEL_DISABLED code");

    // 3. Unmarked handoffs (Codex, Gemini, explicit Lead - Sonnet / 5.5) are NOT retried (1 call each).
    for (const [label, profileName] of [["Codex", "Lead - Codex"], ["Gemini", "Lead - Gemini"], ["Sonnet", "Lead - Sonnet"]]) {
      let n = 0;
      const c = mkCoord(vsHome, dir, profilesPath, async (payload) => {
        n++;
        assert.equal(payload.labels?.["vs.profile-derived"], undefined, `${label} must stay unmarked`);
        throw Object.assign(new Error("disabled"), { spawnRefused: true, code: "MODEL_DISABLED" });
      });
      await assert.rejects(() => c.coord.triggerSelfHandoff(c.oldLead, { trigger: "buddy", force: true, profile: profileName }), (e) => e.code === "MODEL_DISABLED");
      assert.equal(n, 1, `${label}: unmarked handoff must not retry`);
    }
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- idea-3947 round 6 ----
for (const mode of ["manual-only", "off"]) {
  test(`idea-3947 r6 M1 (lead alias, custom v2 role in plan mode, ${mode}): unmarked, returns MODEL_DISABLED, zero successors`, async () => {
    const baseRoles = buildRolesFromProfiles(USER_PROFILES).roles;
    const customV2 = {
      schemaVersion: 2,
      profiles: USER_PROFILES,
      roles: {
        ...baseRoles,
        lead: {
          ...baseRoles.lead,
          modes: {
            ...baseRoles.lead.modes,
            claude: { ...baseRoles.lead.modes.claude, modeId: "plan" },
          },
        },
      },
    };
    let flipped = false;
    await withRaceHandoff({
      profilesFile: customV2,
      oldLead: { labels: { profile: "lead", "vs.profile-owner": "1" } },
      onReviewCaller({ profilesPath, call }) {
        if (!flipped && call === 2) {
          flipped = true;
          writeFileSync(profilesPath, JSON.stringify({ ...customV2, providers: { modelModes: { [O56]: mode } } }));
        }
      },
    }, async ({ httpHandoff, posted, seenLabels, attempts, agents }) => {
      await assert.rejects(() => httpHandoff(), (e) => e.code === "MODEL_DISABLED" && e.spawnRefused === true);
      assert.equal(seenLabels.length, 1, "no retry for custom v2 role");
      assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, "custom v2 role must not be marked profile-derived");
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].code, "MODEL_DISABLED");
      assert.equal(posted.length, 0);
      assert.equal([...agents.values()].filter((a) => a.id.startsWith("succ-")).length, 0);
    });
  });

  test(`idea-3947 r6 M1 (lead alias, explicit 5.6 tier model, ${mode}): unmarked, returns MODEL_DISABLED, zero successors`, async () => {
    const stakesLadder = { claude: { top: { model: O56 } } };
    let flipped = false;
    await withRaceHandoff({
      stakesLadder,
      oldLead: { labels: { profile: "lead", "vs.profile-owner": "1" } },
      onReviewCaller({ profilesPath, call }) {
        if (!flipped && call === 2) {
          flipped = true;
          writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: mode } } }));
        }
      },
    }, async ({ httpHandoff, posted, seenLabels, attempts, agents }) => {
      await assert.rejects(() => httpHandoff(), (e) => e.code === "MODEL_DISABLED" && e.spawnRefused === true);
      assert.equal(seenLabels.length, 1, "no retry for explicit 5.6 tier model");
      assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined, "explicit 5.6 tier model must not be marked profile-derived");
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].code, "MODEL_DISABLED");
      assert.equal(posted.length, 0);
      assert.equal([...agents.values()].filter((a) => a.id.startsWith("succ-")).length, 0);
    });
  });
}

// ---- idea-3947 round 8 ----
test("idea-3947 r8 M1: explicit vs.route-override for Opus 5.5 keeps 5.5 across two handoffs; without it both launch 5.6", async () => {
  // With explicit 5.5 route-override label: both consecutive handoffs launch 5.5 and preserve the label.
  await withRaceHandoff({
    oldLead: { model: O55, labels: { "vs.route-override": `provider=claude model=${O55}` } },
  }, async ({ httpHandoff, posted, seenLabels }) => {
    const r1 = await httpHandoff({ agentId: "lead-1" });
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`, "first handoff keeps picked 5.5");
    assert.equal(seenLabels[0]?.["vs.route-override"], `provider=claude model=${O55}`);
    assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined);
    const r2 = await httpHandoff({ agentId: r1.successorId });
    assert.ok(r2.successorId);
    assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O55}`, "second handoff keeps picked 5.5");
    assert.equal(seenLabels[1]?.["vs.route-override"], `provider=claude model=${O55}`);
    assert.equal(seenLabels[1]?.["vs.profile-derived"], undefined);
  });

  // Model-only vs.route-override also keeps 5.5 across two handoffs.
  await withRaceHandoff({
    oldLead: { model: O55, labels: { "vs.route-override": `model=${O55}` } },
  }, async ({ httpHandoff, posted, seenLabels }) => {
    const r1 = await httpHandoff({ agentId: "lead-1" });
    const r2 = await httpHandoff({ agentId: r1.successorId });
    assert.ok(r2.successorId);
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`);
    assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O55}`);
    assert.equal(seenLabels[1]?.["vs.route-override"], `model=${O55}`);
  });

  // Same lead without vs.route-override: both consecutive handoffs launch 5.6.
  await withRaceHandoff({
    oldLead: { model: O55 },
  }, async ({ httpHandoff, posted, seenLabels }) => {
    const r1 = await httpHandoff({ agentId: "lead-1" });
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`, "first handoff without override lifts to 5.6");
    assert.equal(seenLabels[0]?.["vs.route-override"], undefined);
    assert.equal(seenLabels[0]?.["vs.profile-derived"], "model");
    const r2 = await httpHandoff({ agentId: r1.successorId });
    assert.ok(r2.successorId);
    assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O56}`, "second handoff without override launches 5.6");
    assert.equal(seenLabels[1]?.["vs.route-override"], undefined);
    assert.equal(seenLabels[1]?.["vs.profile-derived"], "model");
  });

  // Non-carry cases: other model, foreign provider, requested profile, and failover drop vs.route-override.
  for (const [label, oldLabels, extra] of [
    ["other-model", { "vs.route-override": `provider=claude model=${O56}` }, {}],
    ["foreign-provider", { "vs.route-override": `provider=codex model=${O55}` }, {}],
    ["requested-profile", { "vs.route-override": `provider=claude model=${O55}` }, { profile: "Lead - Claude" }],
    ["failover", { "vs.route-override": `provider=claude model=${O55}` }, { cappedProviders: { claude: { reason: "test cap" } } }],
  ]) {
    await withRunnerHandoff({
      oldLead: { model: O55, labels: oldLabels },
      ...(extra.cappedProviders ? { cappedProviders: extra.cappedProviders } : {}),
    }, async ({ handoff, backend, profilesPath, cappedProvidersPath, seenLabels }) => {
      const vsHome = join(profilesPath, "..");
      const dir = join(vsHome, "..");
      const res = extra.profile
        ? await performLeadHandoffHttp({ agentId: "lead-1", trigger: "buddy", callerId: "buddy", profile: extra.profile, agentClient: backend, profilesPath, cappedProvidersPath, force: true }, dir, { baseHome: vsHome })
        : await handoff();
      assert.ok(res.successorId, `${label}: successor created`);
      assert.equal(seenLabels[0]?.["vs.route-override"], undefined, `${label}: must not carry vs.route-override`);
    });
  }
});

test("idea-3947 r8 M2: 5.6 off before admission and 5.5 off before final check returns MODEL_DISABLED with zero successors and one attempt", async () => {
  await withRaceHandoff({
    onReviewCaller({ profilesPath, call }) {
      if (call === 1) {
        writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: "off" } } }));
      } else if (call === 2) {
        writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: "off", [O55]: "off" } } }));
      }
    },
  }, async ({ httpHandoff, posted, attempts, agents }) => {
    await assert.rejects(
      () => httpHandoff(),
      (e) => e.code === "MODEL_DISABLED" && e.refusedTarget === `claude/${O55}`,
    );
    assert.equal(attempts.length, 1, "refusal of 5.5 must not be retried");
    assert.equal(attempts[0].code, "MODEL_DISABLED");
    assert.equal(attempts[0].refusedTarget, `claude/${O55}`);
    assert.equal(posted.length, 0, "zero runner POST /agents");
    assert.equal([...agents.values()].filter((a) => a.id.startsWith("succ-")).length, 0, "zero successors");
  });
});

test("idea-3947 r8 M2: 5.6 refused then re-enabled before retry launches one 5.5 successor with one slot lease", async () => {
  let flipped = false;
  await withRaceHandoff({
    onReviewCaller({ profilesPath, call }) {
      if (!flipped && call === 2) {
        flipped = true;
        writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: "off" } } }));
      }
    },
    onRefusal({ profilesPath, attempt }) {
      if (attempt === 0) {
        writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES }));
      }
    },
  }, async ({ httpHandoff, posted, seenLabels, attempts, agents, getReserveCalls }) => {
    const res = await httpHandoff();
    assert.ok(res.successorId, "successor created");
    assert.equal(attempts.length, 2, "first attempt refused, second admitted");
    assert.equal(attempts[0].ok, false);
    assert.equal(attempts[0].code, "MODEL_DISABLED");
    assert.equal(attempts[0].refusedTarget, `claude/${O56}`);
    assert.equal(attempts[1].ok, true);
    assert.equal(seenLabels[0]?.["vs.profile-derived"], "model");
    assert.equal(seenLabels[1]?.["vs.profile-derived"], undefined, "retry payload drops vs.profile-derived");
    assert.equal(posted.length, 1, "exactly one runner POST /agents");
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`, "re-enabled 5.6 must not come back on retry");
    assert.equal([...agents.values()].filter((a) => a.id.startsWith("succ-")).length, 1, "exactly one successor");
    assert.equal(getReserveCalls(), 1, "exactly one dispatch-slot lease reserved");
  });
});
