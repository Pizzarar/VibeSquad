import { failedCompactRetry } from "./helpers/compact-retry.mjs";
import "./setup/hermetic.mjs";
// idea-3138: claude-opus-5-6 catalog row, spatial-role first rung, trial line beside opus-5-5 on the top/tierA rungs.
import assert from "node:assert/strict";
import test from "node:test";
import { ROLE_PROVIDER_CHAINS, DEFAULT_STAKES_LADDER, DEFAULT_TIER_LADDER, SPATIAL_ROLE_MODELS, isUiPhaseLabel, modelIdByKey, registryRow, automaticRung } from "../server/provider-registry.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { resolveProfileWithFailover } from "../server/provider-failover.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { performLeadHandoffHttp, resetLeadHandoffState, resolveLeadProfile } from "../server/lead-handoff.mjs";
import { RunnerBackend, toAgent } from "../server/backend/runner-backend.mjs";
import { Runner, spawnMetaForAgent } from "../runner/runner.mjs";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";
import { COORDINATOR_PROFILES, COORDINATOR_PROVIDERS, LEAD_MODEL_PICK_LABEL } from "../server/coordinator-profiles.mjs";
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
    await fn({ spawn, profilesPath });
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

// ---- idea-3947 round 9: stock Lead - Claude lifts to Opus 5.6 despite vs.profile-owner unless 5.5 was picked ----
async function withRunnerHandoff({ profiles = USER_PROFILES, providers, cappedProviders = {}, oldLead = {}, onAdmission, extraLanes = [], extraAgents = [] } = {}, fn) {
  resetLeadHandoffState();
  const dir = mkdtempSync(join(tmpdir(), "vs-opus56-r9-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(vsHome, { recursive: true });
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }, ...extraLanes], paths: ["VibeSquad"] }] }));
  const profilesPath = join(vsHome, "profiles.json");
  const cappedProvidersPath = join(vsHome, "capped-providers.json");
  writeFileSync(profilesPath, JSON.stringify({ profiles, ...(providers ? { providers } : {}) }));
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
    const oldId = oldRest.id || "lead-1";
    const agents = new Map([
      [oldId, {
        id: oldId, title: `★ ${oldId}`, provider: "claude", model: O55, modeId: "auto", cwd: HOOK_CWD,
        status: "idle", createdAt: "2026-12-22T00:00:00.000Z",
        ...oldRest,
        labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", profile: "Lead - Claude", "vs.profile-owner": "1", ...oldLabels },
      }],
      ["buddy", {
        id: "buddy", title: "buddy", provider: "claude", model: O55, modeId: "auto", cwd: HOOK_CWD,
        status: "idle", createdAt: "2026-12-22T00:00:00.000Z",
        labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
      }],
      ...extraAgents.map((a) => [a.id, a]),
    ]);
    const posted = [];
    const seenLabels = [];
    const configs = [];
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
        if (method === "POST" && /^\/agents\/[^/]+\/config$/.test(path)) {
          const id = path.split("/")[2];
          configs.push({ id, body });
          const a = agents.get(id);
          if (a && body.model !== undefined) a.model = body.model;
          return { appliesFrom: "next-turn", busy: false };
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
      async before(_name, ctx) {
        now += 10;
        seenLabels.push({ ...(ctx.request?.labels ?? {}) });
        if (onAdmission) await onAdmission({ ctx, profilesPath, cappedProvidersPath, cappedProviders, agents, index: seenLabels.length - 1 });
        return before(ctx);
      },
    });
    const handoff = (extra = {}) => performLeadHandoffHttp(
      { agentId: oldId, trigger: "buddy", callerId: "buddy", agentClient: backend, profilesPath, cappedProvidersPath, force: true, ...extra },
      dir,
      { baseHome: vsHome },
    );
    await fn({ handoff, posted, seenLabels, configs, backend, profilesPath, cappedProvidersPath, cappedProviders, agents, vsHome });
  } finally {
    stop();
    clearModelProbeCache();
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("idea-3947 r9: bug-stuck stock Lead - Claude (vs.profile-owner=1, no pick) launches 5.6 across two handoffs", async () => {
  await withRunnerHandoff({}, async ({ handoff, posted, seenLabels }) => {
    const r1 = await handoff({ agentId: "lead-1" });
    assert.ok(r1.successorId);
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`);
    assert.equal(seenLabels[0]?.["vs.profile-auto"], "1");
    assert.equal(seenLabels[0]?.["vs.profile-owner"], undefined);
    assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], undefined);
    assert.equal(seenLabels[0]?.["vs.route-override"], undefined);
    assert.equal(seenLabels[0]?.["vs.profile-derived"], undefined);
    const r2 = await handoff({ agentId: r1.successorId });
    assert.ok(r2.successorId);
    assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O56}`);
    assert.equal(seenLabels[1]?.["vs.profile-auto"], "1");
    assert.equal(seenLabels[1]?.["vs.profile-owner"], undefined);
    assert.equal(seenLabels[1]?.[LEAD_MODEL_PICK_LABEL], undefined);
    assert.equal(seenLabels[1]?.["vs.route-override"], undefined);
    assert.equal(seenLabels[1]?.["vs.profile-derived"], undefined);
  });
});

test("idea-3947 r9/r14: saved 5.5 note launches 5.5 across two handoffs; bare vs.route-override without note hands off to 5.6", async () => {
  await withRunnerHandoff({
    oldLead: { model: O55, labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
  }, async ({ handoff, posted, seenLabels, agents }) => {
    const r1 = await handoff({ agentId: "lead-1" });
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`, "note: first handoff");
    assert.equal(seenLabels[0]?.["vs.profile-owner"], "1", "note: owner mark kept");
    assert.equal(seenLabels[0]?.["vs.profile-auto"], undefined, "note: not auto");
    assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], O55, "note: pick carried as note");
    assert.equal(seenLabels[0]?.["vs.route-override"], undefined, "note: never carries vs.route-override");
    assert.equal(posted[0].meta?.labels?.[LEAD_MODEL_PICK_LABEL], O55, "note: runner keeps pick label");
    assert.equal(agents.get(r1.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], O55, "note: successor retains pick label");

    const r2 = await handoff({ agentId: r1.successorId });
    assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O55}`, "note: second handoff");
    assert.equal(seenLabels[1]?.["vs.profile-owner"], "1");
    assert.equal(seenLabels[1]?.[LEAD_MODEL_PICK_LABEL], O55);
    assert.equal(seenLabels[1]?.["vs.route-override"], undefined);
    assert.equal(posted[1].meta?.labels?.["vs.route-override"], undefined);
  });

  // Requesting Lead - Claude by name is not a model pick and ignores an older pick.
  for (const oldLabels of [{ "vs.route-override": `provider=claude model=${O55}` }, { [LEAD_MODEL_PICK_LABEL]: O55 }]) {
    await withRunnerHandoff({
      oldLead: { model: O55, labels: oldLabels },
    }, async ({ handoff, posted, seenLabels }) => {
      const r = await handoff({ agentId: "lead-1", profile: "Lead - Claude" });
      assert.ok(r.successorId);
      assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`);
      assert.equal(seenLabels[0]?.["vs.profile-auto"], "1");
      assert.equal(seenLabels[0]?.["vs.profile-owner"], undefined);
      assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], undefined);
      assert.equal(seenLabels[0]?.["vs.route-override"], undefined);
    });
  }

  // r14 M2: no route override (5.5, model-only, foreign provider, or 5.6) counts as an owner pick without vs.lead-model-pick.
  for (const override of [`provider=claude model=${O55}`, `model=${O55}`, `provider=codex model=${O55}`, `provider=claude model=${O56}`]) {
    await withRunnerHandoff({
      oldLead: { model: O55, labels: { "vs.route-override": override } },
    }, async ({ handoff, posted, seenLabels }) => {
      await handoff({ agentId: "lead-1" });
      assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`, override);
      assert.equal(seenLabels[0]?.["vs.profile-auto"], "1", override);
      assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], undefined, override);
      assert.equal(seenLabels[0]?.["vs.route-override"], undefined, override);
    });
  }
});

for (const mode of ["off", "manual-only"]) {
  test(`idea-3947 r9: picked 5.5 with 5.5 changed to ${mode} before admission matches base`, async () => {
    const runCase = async (oldLabels) => {
      let result;
      await withRunnerHandoff({
        oldLead: { model: O55, labels: oldLabels },
        onAdmission({ profilesPath }) {
          writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O55]: mode } } }));
        },
      }, async ({ handoff, posted, agents }) => {
        const r = await handoff({ agentId: "lead-1" });
        const a = agents.get(r.successorId);
        result = {
          model: `${posted[0].provider}/${posted[0].model}`,
          profile: a?.labels?.profile,
          auto: a?.labels?.["vs.profile-auto"],
          owner: a?.labels?.["vs.profile-owner"],
          failoverFrom: a?.labels?.["vs.failover-from"],
          override: a?.labels?.["vs.route-override"],
          pick: a?.labels?.[LEAD_MODEL_PICK_LABEL],
        };
      });
      return result;
    };
    const picked = await runCase({ [LEAD_MODEL_PICK_LABEL]: O55 });
    assert.equal(picked.model, "codex/gpt-6.2-sol");
    assert.equal(picked.profile, "Lead - Codex");
    assert.equal(picked.auto, "1");
    assert.equal(picked.owner, undefined);
    assert.equal(picked.failoverFrom, "Lead - Claude");
    assert.equal(picked.override, undefined);
    assert.equal(picked.pick, O55);
    // Same admission payload as base (vs.profile-owner=1, model=5.5, no vs.route-override) gives identical admission result.
    await withHook(USER_PROFILES, async ({ spawn }) => {
      const baseOut = await spawn(
        { provider: "claude", model: O55 },
        { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "4", profile: "Lead - Claude", "vs.profile-owner": "1", "vs.handoff-from": "lead-1", "vs.handoff-trigger": "buddy" },
        undefined,
        CALLERS.owner,
      );
      assert.equal(landedOn(baseOut), picked.model);
      assert.equal(baseOut.labels?.profile, picked.profile);
      assert.equal(baseOut.labels?.["vs.profile-auto"], picked.auto);
      assert.equal(baseOut.labels?.["vs.profile-owner"], picked.owner);
      assert.equal(baseOut.labels?.["vs.failover-from"], picked.failoverFrom);
      assert.equal(baseOut.labels?.["vs.route-override"], picked.override);
    }, { modelModes: { [O55]: mode } });
  });
}

test("idea-3947 r9: picked 5.5 with Claude capped after resolution lands on Codex without vs.route-override and restores 5.5 back on Claude", async () => {
  await withRunnerHandoff({
    oldLead: { model: O55, labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
    onAdmission({ cappedProvidersPath, cappedProviders, index }) {
      if (index === 0) {
        cappedProviders.claude = { reason: "test cap" };
        writeFileSync(cappedProvidersPath, JSON.stringify({ claude: { reason: "test cap" } }));
      }
    },
  }, async ({ handoff, posted, agents, cappedProvidersPath, cappedProviders }) => {
    const r1 = await handoff({ agentId: "lead-1" });
    const s1 = agents.get(r1.successorId);
    assert.equal(`${posted[0].provider}/${posted[0].model}`, "codex/gpt-6.2-sol");
    assert.equal(s1?.labels?.profile, "Lead - Codex");
    assert.equal(s1?.labels?.["vs.route-override"], undefined);
    assert.equal(s1?.labels?.["vs.failover-from"], "Lead - Claude");
    assert.equal(s1?.labels?.[LEAD_MODEL_PICK_LABEL], O55);

    delete cappedProviders.claude;
    writeFileSync(cappedProvidersPath, JSON.stringify({}));
    const r2 = await handoff({ agentId: r1.successorId });
    const s2 = agents.get(r2.successorId);
    assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O55}`);
    assert.equal(s2?.labels?.profile, "Lead - Claude");
    assert.equal(s2?.labels?.["vs.profile-owner"], "1");
    assert.equal(s2?.labels?.[LEAD_MODEL_PICK_LABEL], O55);
    assert.equal(s2?.labels?.["vs.route-override"], undefined);
  });
});

test("idea-3947 r9: 5.6 off before coordinator resolves launches 5.5; switched off after returns MODEL_DISABLED with zero successors and one attempt", async () => {
  await withRunnerHandoff({
    providers: { modelModes: { [O56]: "off" } },
  }, async ({ handoff, posted, seenLabels }) => {
    const r = await handoff({ agentId: "lead-1" });
    assert.ok(r.successorId);
    assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`);
    assert.equal(seenLabels[0]?.["vs.profile-auto"], "1");
    assert.equal(seenLabels[0]?.["vs.profile-owner"], undefined);
  });

  await withRunnerHandoff({
    onAdmission({ profilesPath }) {
      writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes: { [O56]: "off" } } }));
    },
  }, async ({ handoff, posted, seenLabels, agents }) => {
    await assert.rejects(() => handoff({ agentId: "lead-1" }), (e) => e.code === "MODEL_DISABLED");
    assert.equal(seenLabels.length, 1, "one attempt only (no retry)");
    assert.equal(posted.length, 0, "zero successors created");
    assert.equal([...agents.values()].filter((a) => a.id.startsWith("succ-")).length, 0);
    assert.equal(agents.get("lead-1")?.labels?.role, "lead", "old lead keeps the lane");
  });
});

test("idea-3947 r9: non-stock rows and non-head default chain keep base successor and labels", async () => {
  const customClaude = { name: "Lead - Custom", role: "lead", provider: "claude", model: O55, modeId: "auto", thinkingOptionId: "high" };
  const editedMode = { name: "Lead - Claude", role: "lead", provider: "claude", model: O55, modeId: "plan", thinkingOptionId: "high" };
  const editedModel = { name: "Lead - Claude", role: "lead", provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", thinkingOptionId: "high" };
  const editedProvider = { name: "Lead - Claude", role: "lead", provider: "codex", model: "gpt-6.2-sol", modeId: "default", thinkingOptionId: "high" };
  const legacyCodex = { name: "Lead - Codex", role: "lead", provider: "codex", model: "gpt-6.3-astra", modeId: "default", thinkingOptionId: "high" };
  const legacyGemini = { name: "Lead - Gemini", role: "lead", provider: "antigravity-cli", model: "gemini-4-hydrogen-medium", modeId: "accept-edits", thinkingOptionId: "high" };

  const cases = [
    { name: "Lead - Sonnet", profiles: [...USER_PROFILES, SONNET_LEAD], oldLead: { model: "claude-sonnet-5-5", labels: { profile: "Lead - Sonnet" } }, want: "claude/claude-sonnet-5-5", wantProfile: "Lead - Sonnet", wantOwner: "1" },
    { name: "Lead - Custom", profiles: [...USER_PROFILES, customClaude], oldLead: { model: O55, labels: { profile: "Lead - Custom" } }, want: `claude/${O55}`, wantProfile: "Lead - Custom", wantOwner: "1" },
    { name: "edited mode", profiles: [editedMode, ...USER_PROFILES.filter((p) => p.name !== "Lead - Claude")], oldLead: { model: O55, labels: { profile: "Lead - Claude" } }, want: `claude/${O55}`, wantProfile: "Lead - Claude", wantOwner: "1" },
    { name: "edited model", profiles: [editedModel, ...USER_PROFILES.filter((p) => p.name !== "Lead - Claude")], oldLead: { model: "claude-sonnet-5-5", labels: { profile: "Lead - Claude" } }, want: "claude/claude-sonnet-5-5", wantProfile: "Lead - Claude", wantOwner: "1" },
    { name: "edited provider", profiles: [editedProvider, ...USER_PROFILES.filter((p) => p.name !== "Lead - Claude")], oldLead: { provider: "codex", model: "gpt-6.2-sol", labels: { profile: "Lead - Claude" } }, want: "codex/gpt-6.2-sol", wantProfile: "Lead - Claude", wantOwner: "1" },
    { name: "Lead - Codex (legacy)", profiles: [legacyCodex, ...USER_PROFILES.filter((p) => p.name !== "Lead - Codex")], oldLead: { provider: "codex", model: "gpt-6.3-astra", labels: { profile: "Lead - Codex" } }, want: "codex/gpt-6.3-astra", wantProfile: "Lead - Codex", wantOwner: "1" },
    { name: "Lead - Gemini (legacy)", profiles: [legacyGemini, ...USER_PROFILES.filter((p) => p.name !== "Lead - Gemini")], oldLead: { provider: "antigravity-cli", model: "gemini-4-hydrogen-medium", labels: { profile: "Lead - Gemini" } }, want: "antigravity-cli/gemini-4-neon", wantProfile: "Lead - Gemini", wantOwner: "1" },
    // With 5.5 set to manual-only, defaultCoordinatorProfile("lead") heads on Lead - Codex (not Lead - Claude).
    // On base, coordinator failover from an owner-marked Lead - Claude sets vs.failover-from and omits both profile-owner and profile-auto.
    { name: "chain head not Lead - Claude", profiles: USER_PROFILES, providers: { modelModes: { [O55]: "manual-only" } }, oldLead: { model: O55, labels: { profile: "Lead - Claude" } }, want: "codex/gpt-6.2-sol", wantProfile: "Lead - Codex", wantOwner: undefined, wantAuto: undefined, wantFailoverFrom: "Lead - Claude" },
  ];

  for (const c of cases) {
    await withRunnerHandoff({ profiles: c.profiles, providers: c.providers, oldLead: c.oldLead }, async ({ handoff, posted, agents }) => {
      const r = await handoff({ agentId: "lead-1" });
      const s = agents.get(r.successorId);
      assert.equal(`${posted[0].provider}/${posted[0].model}`, c.want, `${c.name}: model`);
      assert.equal(s?.labels?.profile, c.wantProfile, `${c.name}: profile`);
      assert.equal(s?.labels?.["vs.profile-owner"], c.wantOwner, `${c.name}: vs.profile-owner`);
      assert.equal(s?.labels?.["vs.profile-auto"], c.wantAuto, `${c.name}: vs.profile-auto`);
      assert.equal(s?.labels?.["vs.failover-from"], c.wantFailoverFrom, `${c.name}: vs.failover-from`);
      assert.equal(s?.labels?.[LEAD_MODEL_PICK_LABEL], undefined, `${c.name}: no vs.lead-model-pick`);
      assert.equal(s?.labels?.["vs.route-override"], undefined, `${c.name}: no vs.route-override`);
    });
  }
});

test("idea-3947 r10: picked 5.5 keeps vs.lead-model-pick across a second handoff while 5.5 is off and returns to 5.5 when re-enabled; requested profile drops it", async () => {
  const writeModelModes = (profilesPath, modelModes) => {
    writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes } }));
  };
  await withRunnerHandoff({
    oldLead: { model: O55, labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
    onAdmission({ profilesPath, index }) {
      if (index === 0) writeModelModes(profilesPath, { [O55]: "off" });
    },
  }, async ({ handoff, posted, seenLabels, agents, profilesPath }) => {
    const r1 = await handoff({ agentId: "lead-1" });
    const s1 = agents.get(r1.successorId);
    assert.equal(`${posted[0].provider}/${posted[0].model}`, "codex/gpt-6.2-sol");
    assert.equal(s1?.labels?.profile, "Lead - Codex");
    assert.equal(s1?.labels?.["vs.failover-from"], "Lead - Claude");
    assert.equal(s1?.labels?.[LEAD_MODEL_PICK_LABEL], O55);

    const r2 = await handoff({ agentId: r1.successorId });
    const s2 = agents.get(r2.successorId);
    assert.equal(`${posted[1].provider}/${posted[1].model}`, "codex/gpt-6.2-sol");
    assert.equal(s2?.labels?.profile, "Lead - Codex");
    assert.equal(s2?.labels?.["vs.failover-from"], "Lead - Claude");
    assert.equal(seenLabels[1]?.[LEAD_MODEL_PICK_LABEL], O55);
    assert.equal(s2?.labels?.[LEAD_MODEL_PICK_LABEL], O55);

    writeModelModes(profilesPath, {});
    const r3 = await handoff({ agentId: r2.successorId });
    const s3 = agents.get(r3.successorId);
    assert.equal(`${posted[2].provider}/${posted[2].model}`, `claude/${O55}`);
    assert.equal(s3?.labels?.profile, "Lead - Claude");
    assert.equal(s3?.labels?.["vs.profile-owner"], "1");
    assert.equal(s3?.labels?.[LEAD_MODEL_PICK_LABEL], O55);
    assert.equal(s3?.labels?.["vs.route-override"], undefined);
  });

  await withRunnerHandoff({
    oldLead: { model: O55, labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
    onAdmission({ profilesPath, index }) {
      if (index === 0) writeModelModes(profilesPath, { [O55]: "off" });
    },
  }, async ({ handoff, posted, seenLabels, agents }) => {
    const r1 = await handoff({ agentId: "lead-1" });
    const s1 = agents.get(r1.successorId);
    assert.equal(`${posted[0].provider}/${posted[0].model}`, "codex/gpt-6.2-sol");
    assert.equal(s1?.labels?.[LEAD_MODEL_PICK_LABEL], O55);

    const r2 = await handoff({ agentId: r1.successorId, profile: "Lead - Codex" });
    const s2 = agents.get(r2.successorId);
    assert.equal(`${posted[1].provider}/${posted[1].model}`, "codex/gpt-6.2-sol");
    assert.equal(s2?.labels?.profile, "Lead - Codex");
    assert.equal(seenLabels[1]?.[LEAD_MODEL_PICK_LABEL], undefined);
    assert.equal(s2?.labels?.[LEAD_MODEL_PICK_LABEL], undefined);
  });
});

test("idea-3947 r11: vs.lead-model-pick rule table (live model, override, malformed notes, failover, requested, owner-marked stock)", async () => {
  const writeModelModes = (profilesPath, modelModes) => {
    writeFileSync(profilesPath, JSON.stringify({ profiles: USER_PROFILES, providers: { modelModes } }));
  };
  const makeRunnerLead = async (opts = {}) => {
    const {
      startModel = O55,
      labels = { "vs.profile-owner": "1", [LEAD_MODEL_PICK_LABEL]: O55 },
      switchTo = O56,
      setConfigOpts = { source: "ui-picker" },
      expectNote = "expectNote" in opts ? opts.expectNote : O55,
      refuseSwitch = false,
    } = opts;
    const dir = mkdtempSync(join(tmpdir(), "vs-opus56-r11-runner-"));
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 0; child.emit("exit", 0, null); };
    const spawnImpl = () => {
      setImmediate(() => child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s-r11", model: startModel }) + "\n"));
      return child;
    };
    const runner = new Runner({
      dir: join(dir, "agents"),
      adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
      parkGraceMs: 60_000,
      turnCaps: { claude: 2 },
      bgProbe: null,
    });
    const cleanup = () => {
      runner.shutdown();
      rmSync(dir, { recursive: true, force: true });
    };
    try {
      const id = runner.create({
        provider: "claude",
        model: startModel,
        cwd: dir,
        prompt: "hi",
        meta: {
          permissionMode: "auto",
          team: "vibesquad",
          lane: "vibesquad",
          role: "lead",
          ord: 3,
          profile: "Lead - Claude",
          labels,
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
      await new Promise((r) => setTimeout(r, 25));
      if (switchTo !== undefined) {
        if (refuseSwitch) {
          assert.throws(() => runner.setConfig(id, { model: switchTo, ...setConfigOpts }));
        } else {
          const res = runner.setConfig(id, { model: switchTo, ...setConfigOpts });
          assert.deepEqual(res, { appliesFrom: "next-turn", busy: false });
        }
      }
      const rec = runner.status(id);
      assert.equal(rec.provider, "claude");
      assert.equal(rec.model, refuseSwitch ? startModel : (switchTo ?? startModel));
      const oldLead = toAgent(rec);
      assert.equal(oldLead.labels?.[LEAD_MODEL_PICK_LABEL], expectNote, "runner lead note after setConfig");
      return { oldLead, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  };

  const rows = [
    {
      // r13: owner switches to 5.6 (note becomes 5.6, no longer relying on live model); non-owner switch is covered below.
      name: "note 5.5 + owner switch to 5.6 (via runner.setConfig)",
      setup: () => makeRunnerLead({ setConfigOpts: { source: "ui-picker", ownerPin: true }, expectNote: O56 }),
      steps: [{ wantModel: `claude/${O56}`, wantNote: undefined }],
    },
    {
      // r13: owner switches to 5.6, recording 5.6 note which supersedes the spawn-time 5.5 route override.
      name: "route override 5.5 + owner switch to 5.6 (via runner.setConfig)",
      setup: () => makeRunnerLead({ labels: { "vs.profile-owner": "1", [LEAD_MODEL_PICK_LABEL]: O55, "vs.route-override": `provider=claude model=${O55}` }, setConfigOpts: { source: "ui-picker", ownerPin: true }, expectNote: O56 }),
      steps: [{ wantModel: `claude/${O56}`, wantNote: undefined }],
    },
    {
      // r13: saved note alone decides; live model and route override are ignored when a note is present.
      name: "note 5.5 + Claude route override 5.6",
      oldLead: { provider: "claude", model: O56, labels: { [LEAD_MODEL_PICK_LABEL]: O55, "vs.route-override": `provider=claude model=${O56}` } },
      steps: [{ wantModel: `claude/${O55}`, wantNote: O55 }],
    },
    {
      name: "note 5.5 + live model 5.5",
      oldLead: { provider: "claude", model: O55, labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
      steps: [{ wantModel: `claude/${O55}`, wantNote: O55 }],
    },
    {
      // r14 M2: saved note alone proves an owner pick; a bare route override is ignored.
      name: "no note + route override 5.5 -> 5.6",
      oldLead: { provider: "claude", model: O55, labels: { "vs.route-override": `provider=claude model=${O55}` } },
      steps: [{ wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined }],
    },
    ...["garbage/claude-opus-5-5", "codex/claude-opus-5-5", "garbage", O56].map((badNote) => ({
      name: `malformed note ${JSON.stringify(badNote)}`,
      oldLead: { provider: "claude", model: O55, labels: { [LEAD_MODEL_PICK_LABEL]: badNote } },
      steps: [{ wantModel: `claude/${O56}`, wantNote: undefined }],
    })),
    {
      name: "Codex lead with valid note, 5.5 off then back on",
      providers: { modelModes: { [O55]: "off" } },
      oldLead: {
        provider: "codex",
        model: "gpt-6.2-sol",
        labels: {
          profile: "Lead - Codex",
          "vs.failover-from": "Lead - Claude",
          "vs.profile-owner": undefined,
          "vs.route-override": "provider=codex model=gpt-6.2-sol",
          [LEAD_MODEL_PICK_LABEL]: O55,
        },
      },
      steps: [
        { wantModel: SOL, wantNote: O55 },
        { beforeStep: ({ profilesPath }) => writeModelModes(profilesPath, {}), wantModel: `claude/${O55}`, wantNote: O55 },
      ],
    },
    {
      name: "requested profile drops note",
      oldLead: { provider: "claude", model: O55, labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
      steps: [{ requestedProfile: "Lead - Claude", wantModel: `claude/${O56}`, wantNote: undefined }],
    },
    {
      name: "no note, vs.profile-owner=1, stock row -> 5.6 twice",
      oldLead: { provider: "claude", model: O55, labels: { "vs.profile-owner": "1" } },
      steps: [
        { wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined },
        { wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined },
      ],
    },
    {
      name: "no note, vs.profile-auto=1, stock row -> 5.6 twice",
      oldLead: { provider: "claude", model: O55, labels: { "vs.profile-auto": "1" } },
      steps: [
        { wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined },
        { wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined },
      ],
    },
    {
      name: "owner-marked stock lead, live 5.6 -> 5.5 by owner caller -> 5.5 twice",
      setup: () => makeRunnerLead({
        startModel: O56,
        labels: { "vs.profile-owner": "1" },
        switchTo: O55,
        setConfigOpts: { source: "ui-picker", ownerPin: true },
        expectNote: O55,
      }),
      steps: [
        { wantModel: `claude/${O55}`, wantNote: O55, wantAuto: undefined, wantOwner: "1" },
        { wantModel: `claude/${O55}`, wantNote: O55, wantAuto: undefined, wantOwner: "1" },
      ],
    },
    {
      name: "owner-marked stock lead with spawn-time 5.6 override, live 5.6 -> 5.5 by owner caller -> 5.5 twice",
      setup: () => makeRunnerLead({
        startModel: O56,
        labels: { "vs.profile-owner": "1", "vs.route-override": `provider=claude model=${O56}` },
        switchTo: O55,
        setConfigOpts: { source: "ui-picker", ownerPin: true },
        expectNote: O55,
      }),
      steps: [
        { wantModel: `claude/${O55}`, wantNote: O55, wantAuto: undefined, wantOwner: "1" },
        { wantModel: `claude/${O55}`, wantNote: O55, wantAuto: undefined, wantOwner: "1" },
      ],
    },
    {
      name: "automatic lead, live 5.6 -> 5.5 by owner caller -> 5.5 twice, then live 5.6 -> 5.6 no note",
      setup: () => makeRunnerLead({
        startModel: O56,
        labels: { "vs.profile-auto": "1" },
        switchTo: O55,
        setConfigOpts: { source: "ui-picker", ownerPin: true },
        expectNote: O55,
      }),
      steps: [
        { wantModel: `claude/${O55}`, wantNote: O55, wantAuto: undefined, wantOwner: "1" },
        { wantModel: `claude/${O55}`, wantNote: O55, wantAuto: undefined, wantOwner: "1" },
        {
          beforeStep: async ({ currentId, agents }) => {
            const cur = agents.get(currentId);
            // r13: owner switching to 5.6 replaces the saved note with 5.6.
            const switched = await makeRunnerLead({
              startModel: cur.model,
              labels: { ...cur.labels },
              switchTo: O56,
              setConfigOpts: { source: "ui-picker", ownerPin: true },
              expectNote: O56,
            });
            try {
              cur.model = switched.oldLead.model;
              cur.labels = { ...cur.labels, ...switched.oldLead.labels };
            } finally {
              switched.cleanup();
            }
          },
          wantModel: `claude/${O56}`,
          wantNote: undefined,
          wantAuto: "1",
          wantOwner: undefined,
        },
      ],
    },
    {
      name: "live 5.6 -> 5.5 by agent caller records no note -> 5.6",
      setup: () => makeRunnerLead({
        startModel: O56,
        labels: { "vs.profile-owner": "1" },
        switchTo: O55,
        setConfigOpts: { source: "rn-lead", ownerPin: false },
        expectNote: undefined,
      }),
      steps: [{ wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined }],
    },
    {
      name: "live 5.6 -> 5.5 by profile-enforce records no note -> 5.6",
      setup: () => makeRunnerLead({
        startModel: O56,
        labels: { "vs.profile-owner": "1" },
        switchTo: O55,
        setConfigOpts: { source: "profile-enforce", ownerPin: false },
        expectNote: undefined,
      }),
      steps: [{ wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined }],
    },
    {
      name: "refused model change to 5.5 writes no note -> 5.6",
      setup: () => makeRunnerLead({
        startModel: O56,
        labels: { "vs.profile-owner": "1" },
        switchTo: O55,
        setConfigOpts: { modeId: "yolo", source: "ui-picker", ownerPin: true },
        expectNote: undefined,
        refuseSwitch: true,
      }),
      steps: [{ wantModel: `claude/${O56}`, wantNote: undefined, wantAuto: "1", wantOwner: undefined }],
    },
  ];

  const failures = [];
  for (const row of rows) {
    const built = row.setup ? await row.setup() : { oldLead: row.oldLead, cleanup: () => {} };
    try {
      await withRunnerHandoff({ oldLead: built.oldLead, providers: row.providers }, async ({ handoff, posted, seenLabels, agents, profilesPath }) => {
        let currentId = built.oldLead.id || "lead-1";
        for (let i = 0; i < row.steps.length; i++) {
          const step = row.steps[i];
          await step.beforeStep?.({ profilesPath, currentId, agents });
          const r = await handoff({ agentId: currentId, ...(step.requestedProfile ? { profile: step.requestedProfile } : {}) });
          assert.ok(r.successorId, `${row.name} step ${i + 1}: successorId`);
          assert.equal(`${posted[i].provider}/${posted[i].model}`, step.wantModel, `${row.name} step ${i + 1}: model`);
          assert.equal(seenLabels[i]?.[LEAD_MODEL_PICK_LABEL], step.wantNote, `${row.name} step ${i + 1}: seen note`);
          assert.equal(agents.get(r.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], step.wantNote, `${row.name} step ${i + 1}: stored note`);
          if (Object.hasOwn(step, "wantAuto")) assert.equal(seenLabels[i]?.["vs.profile-auto"], step.wantAuto, `${row.name} step ${i + 1}: auto`);
          if (Object.hasOwn(step, "wantOwner")) assert.equal(seenLabels[i]?.["vs.profile-owner"], step.wantOwner, `${row.name} step ${i + 1}: owner`);
          currentId = r.successorId;
        }
      });
    } catch (err) {
      failures.push(`${row.name}: ${err.message}`);
    } finally {
      built.cleanup();
    }
  }
  assert.deepEqual(failures, []);
});

test("idea-3947 r13: saved note alone decides; owner records every claude-* model; non-owner and direct spawns never steer handoffs", async () => {
  const SONNET = "claude-sonnet-5-5";
  const makeAgentRunner = async ({ provider = "claude", startModel = O56, role = "lead", labels = {} } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "vs-opus56-r13-runner-"));
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 0; child.emit("exit", 0, null); };
    const adapters = provider === "claude"
      ? { claude: createClaudeAdapter({ spawnImpl: () => { setImmediate(() => child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s-r13", model: startModel }) + "\n")); return child; }, mcp: false }) }
      : { codex: { name: "codex", start() { return { send() {}, cancel() {}, kill() {}, close() {} }; } } };
    const runner = new Runner({
      dir: join(dir, "agents"),
      adapters,
      parkGraceMs: 60_000,
      turnCaps: { claude: 2, codex: 2 },
      bgProbe: null,
    });
    const id = runner.create({
      provider,
      model: startModel,
      cwd: dir,
      prompt: "hi",
      meta: {
        ...(provider === "claude" ? { permissionMode: "auto" } : {}),
        team: "vibesquad",
        lane: "vibesquad",
        role,
        ord: 3,
        profile: provider === "claude" ? "Lead - Claude" : "Lead - Codex",
        labels,
      },
    });
    if (provider === "claude") {
      await new Promise((r) => setTimeout(r, 25));
      child.stdout.write(JSON.stringify({ type: "result", subtype: "success" }) + "\n");
      await new Promise((r) => setTimeout(r, 25));
    }
    return {
      id,
      setConfig: (opts) => runner.setConfig(id, opts),
      agent: () => toAgent(runner.status(id)),
      cleanup: () => {
        runner.shutdown();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  };

  // 1. Owner picks 5.5, then the lead (agent caller) switches itself to 5.6: next two handoffs 5.5, note kept.
  {
    const r = await makeAgentRunner({ startModel: O56, labels: { "vs.profile-owner": "1" } });
    try {
      await r.setConfig({ model: O55, source: "ui-picker", ownerPin: true });
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O55);
      await r.setConfig({ model: O56, source: r.id, ownerPin: false });
      assert.equal(r.agent().model, O56);
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O55);
      await withRunnerHandoff({ oldLead: r.agent() }, async ({ handoff, posted, seenLabels, agents }) => {
        const h1 = await handoff({ agentId: r.id });
        assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`);
        assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], O55);
        assert.equal(agents.get(h1.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], O55);
        const h2 = await handoff({ agentId: h1.successorId });
        assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O55}`);
        assert.equal(seenLabels[1]?.[LEAD_MODEL_PICK_LABEL], O55);
        assert.equal(agents.get(h2.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], O55);
      });
    } finally {
      r.cleanup();
    }
  }

  // 2. Owner picks 5.5, then owner picks 5.6, then an agent or profile-enforce goes back to 5.5: next two handoffs 5.6.
  for (const backOpts of [{ source: "rn-lead", ownerPin: false }, { source: "profile-enforce", ownerPin: false }, { source: "profile-enforce", ownerPin: true }]) {
    const r = await makeAgentRunner({ startModel: O56, labels: { "vs.profile-owner": "1", "vs.route-override": `provider=claude model=${O55}` } });
    try {
      await r.setConfig({ model: O55, source: "ui-picker", ownerPin: true });
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O55);
      await r.setConfig({ model: O56, source: "ui-picker", ownerPin: true });
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O56);
      await r.setConfig({ model: O55, ...backOpts });
      assert.equal(r.agent().model, O55);
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O56, `note stays 5.6 after ${JSON.stringify(backOpts)}`);
      await withRunnerHandoff({ oldLead: r.agent() }, async ({ handoff, posted, seenLabels, agents }) => {
        const h1 = await handoff({ agentId: r.id });
        assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`, `h1 ${JSON.stringify(backOpts)}`);
        assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], undefined);
        assert.equal(agents.get(h1.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], undefined);
        const h2 = await handoff({ agentId: h1.successorId });
        assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O56}`, `h2 ${JSON.stringify(backOpts)}`);
        assert.equal(seenLabels[1]?.[LEAD_MODEL_PICK_LABEL], undefined);
        assert.equal(agents.get(h2.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], undefined);
      });
    } finally {
      r.cleanup();
    }
  }

  // 3. Owner picks 5.5, then Sonnet 5.5: note is Sonnet, next handoff 5.6.
  {
    const r = await makeAgentRunner({ startModel: O56, labels: { "vs.profile-owner": "1", "vs.route-override": `provider=claude model=${O55}` } });
    try {
      await r.setConfig({ model: O55, source: "ui-picker", ownerPin: true });
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O55);
      await r.setConfig({ model: SONNET, source: "ui-picker", ownerPin: true });
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], SONNET);
      await withRunnerHandoff({ oldLead: r.agent() }, async ({ handoff, posted, seenLabels, agents }) => {
        const h1 = await handoff({ agentId: r.id });
        assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`);
        assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], undefined);
        assert.equal(agents.get(h1.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], undefined);
      });
    } finally {
      r.cleanup();
    }
  }

  // 4. Failed-over lead on GPT with a 5.5 note, owner switches it to another GPT model: note kept, return to Claude runs 5.5.
  {
    const r = await makeAgentRunner({
      provider: "codex",
      startModel: "gpt-6.2-sol",
      labels: { "vs.failover-from": "Lead - Claude", [LEAD_MODEL_PICK_LABEL]: O55 },
    });
    try {
      await r.setConfig({ model: "gpt-6.3-astra", source: "ui-picker", ownerPin: true });
      assert.equal(r.agent().model, "gpt-6.3-astra");
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O55);
      await withRunnerHandoff({ oldLead: r.agent() }, async ({ handoff, posted, seenLabels, agents }) => {
        const h1 = await handoff({ agentId: r.id });
        assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`);
        assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], O55);
        assert.equal(agents.get(h1.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], O55);
      });
    } finally {
      r.cleanup();
    }
  }

  // 5. Overlord, Buddy, and worker direct spawns supplying vs.lead-model-pick: dropped; Overlord's automatic lead hands off to 5.6.
  {
    const ov = spawnMetaForAgent(
      { id: "rn-ov", role: "lead", overlord: true, team: "vibesquad", lane: "vibesquad" },
      { role: "lead", lane: "art", labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
    );
    assert.equal(ov.labels[LEAD_MODEL_PICK_LABEL], undefined, "Overlord direct spawn drops note");
    const bu = spawnMetaForAgent(
      { id: "rn-buddy", role: "brainstorm", team: "vibesquad", lane: "art" },
      { role: "lead", lane: "art", labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
    );
    assert.equal(bu.labels[LEAD_MODEL_PICK_LABEL], undefined, "Buddy direct spawn drops note");
    const wk = spawnMetaForAgent(
      { id: "rn-worker", role: "worker", profile: "Implement", team: "vibesquad", lane: "art" },
      { role: "worker", lane: "art", labels: { [LEAD_MODEL_PICK_LABEL]: O55 } },
    );
    assert.equal(wk.labels[LEAD_MODEL_PICK_LABEL], undefined, "worker direct spawn drops note");
    await withRunnerHandoff({
      oldLead: { provider: "claude", model: O55, labels: { "vs.profile-auto": "1", ...ov.labels, lane: "vibesquad" } },
    }, async ({ handoff, posted, seenLabels }) => {
      await handoff({ agentId: "lead-1" });
      assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`);
      assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], undefined);
    });
  }

  // 6. Real handoffs from each trigger (self, buddy, overlord, auto-250, hard-300, capped) still carry the 5.5 note.
  for (const trigger of ["self", "buddy", "overlord", "auto-250", "hard-300", "capped"]) {
    const isOverlord = trigger === "overlord";
    const isCapped = trigger === "capped";
    const extraLanes = isOverlord ? [{ id: "art", paths: ["VibeSquad"] }] : [];
    const extraAgents = isOverlord ? [{
      id: "art-lead", title: "★ art-lead", provider: "claude", model: O55, modeId: "auto", cwd: HOOK_CWD,
      status: "idle", createdAt: "2026-12-22T00:00:00.000Z",
      labels: { team: "vibesquad", lane: "art", role: "lead", ord: "1", profile: "Lead - Claude", "vs.profile-owner": "1", [LEAD_MODEL_PICK_LABEL]: O55 },
    }] : [];
    const usedTokens = trigger === "auto-250" ? 260_000 : trigger === "hard-300" ? 310_000 : isCapped ? 160_000 : undefined;
    await withRunnerHandoff({
      oldLead: {
        model: O56,
        ...(usedTokens ? { lastUsage: { contextWindowUsedTokens: usedTokens } } : {}),
        labels: {
          "vs.profile-owner": "1",
          [LEAD_MODEL_PICK_LABEL]: O55,
          ...(trigger === "auto-250" ? failedCompactRetry : {}),
        },
      },
      cappedProviders: isCapped ? { claude: true } : {},
      extraLanes,
      extraAgents,
    }, async ({ handoff, posted, seenLabels, agents, vsHome }) => {
      if (trigger === "auto-250") {
        const pktDir = join(vsHome, "teams", "vibesquad");
        mkdirSync(pktDir, { recursive: true });
        writeFileSync(join(pktDir, "packet-vibesquad.md"), "# packet\n");
      }
      const targetId = isOverlord ? "art-lead" : "lead-1";
      const callerProps = trigger === "self" ? { callerId: "lead-1", reason: "owner asked for a handoff" }
        : trigger === "buddy" ? { callerId: "buddy" }
        : isOverlord ? { callerId: "lead-1" }
        : { callerId: undefined, usedTokens };
      const r = await handoff({ agentId: targetId, trigger, ...callerProps });
      assert.ok(r.successorId, `${trigger}: successorId (got ${JSON.stringify(r)})`);
      assert.equal(`${posted[0].provider}/${posted[0].model}`, isCapped ? SOL : `claude/${O55}`, `${trigger}: model`);
      assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], O55, `${trigger}: seen note`);
      assert.equal(agents.get(r.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], O55, `${trigger}: stored note`);
    });
  }

  // r14 M1: owner pick made during successor creation reaches the successor (labels + profile-enforce model) and the next handoff.
  {
    const r = await makeAgentRunner({ startModel: O56, labels: { "vs.profile-owner": "1" } });
    try {
      await withRunnerHandoff({
        oldLead: r.agent(),
        async onAdmission({ index, agents }) {
          if (index === 0) {
            const before = agents.get(r.id);
            assert.equal(before.model, O56);
            await r.setConfig({ model: O55, source: "ui-picker", ownerPin: true });
            agents.set(r.id, { ...before, ...r.agent() });
            assert.equal(agents.get(r.id).model, O55);
          }
        },
      }, async ({ handoff, posted, configs, agents }) => {
        const res = await handoff({ agentId: r.id, trigger: "self", callerId: undefined, retireImmediately: true });
        assert.ok(res.successorId);
        const successor = agents.get(res.successorId);
        assert.equal(successor?.model, O55, "successor updated to 5.5");
        assert.equal(successor?.labels?.[LEAD_MODEL_PICK_LABEL], O55, "successor carries 5.5 note");
        assert.equal(successor?.labels?.["vs.profile-auto"], "", "successor clears vs.profile-auto");
        assert.equal(successor?.labels?.["vs.profile-owner"], "1", "successor sets vs.profile-owner");
        assert.equal(configs.length, 1, "setAgentConfig called once");
        assert.equal(configs[0].id, res.successorId);
        assert.deepEqual(configs[0].body, { model: O55, source: "profile-enforce" });
        const again = await handoff({ agentId: res.successorId, trigger: "self", callerId: undefined, retireImmediately: true });
        assert.ok(again.successorId);
        assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O55}`, "second handoff keeps 5.5");
        assert.equal(agents.get(again.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], O55);
      });
    } finally {
      r.cleanup();
    }
  }

  // r14 M1: owner switches 5.5 -> 5.6 during successor creation clears note and lifts successor and next handoff to 5.6.
  {
    const r = await makeAgentRunner({ startModel: O55, labels: { "vs.profile-owner": "1", [LEAD_MODEL_PICK_LABEL]: O55 } });
    try {
      await withRunnerHandoff({
        oldLead: r.agent(),
        async onAdmission({ index, agents }) {
          if (index === 0) {
            const before = agents.get(r.id);
            await r.setConfig({ model: O56, source: "ui-picker", ownerPin: true });
            agents.set(r.id, { ...before, ...r.agent() });
          }
        },
      }, async ({ handoff, posted, configs, agents }) => {
        const res = await handoff({ agentId: r.id, trigger: "self", callerId: undefined, retireImmediately: true });
        const successor = agents.get(res.successorId);
        assert.equal(successor?.model, O56);
        assert.equal(successor?.labels?.[LEAD_MODEL_PICK_LABEL], "");
        assert.equal(successor?.labels?.["vs.profile-auto"], "1");
        assert.equal(successor?.labels?.["vs.profile-owner"], "");
        assert.deepEqual(configs[0].body, { model: O56, source: "profile-enforce" });
        const again = await handoff({ agentId: res.successorId, trigger: "self", callerId: undefined, retireImmediately: true });
        assert.equal(`${posted[1].provider}/${posted[1].model}`, `claude/${O56}`);
        assert.equal(agents.get(again.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], undefined);
      });
    } finally {
      r.cleanup();
    }
  }

  // r14 M1: a failed post-create re-read warns and still completes the handoff.
  {
    const r = await makeAgentRunner({ startModel: O56, labels: { "vs.profile-owner": "1" } });
    try {
      await withRunnerHandoff({ oldLead: r.agent() }, async ({ handoff, backend, agents }) => {
        const origFetch = backend.fetchAgent;
        let reads = 0;
        backend.fetchAgent = async (id) => {
          if (id === r.id && ++reads >= 2) throw new Error("transient runner error");
          return origFetch(id);
        };
        const res = await handoff({ agentId: r.id, trigger: "self", callerId: undefined, retireImmediately: true });
        assert.ok(res.successorId, "handoff completed despite failed re-read");
        assert.ok(agents.get(res.successorId), "successor exists");
      });
    } finally {
      r.cleanup();
    }
  }

  // r14 M2: Overlord 5.5 route override without a note hands off to 5.6 and leaves no note.
  {
    const caller = { kind: "agent", id: "rn-overlord", team: "vibesquad", lane: "vibesquad", role: "lead", overlord: true };
    const meta = spawnMetaForAgent(caller, { role: "lead", lane: "vibesquad", labels: { profile: "Lead - Claude", "vs.route-override": `provider=claude model=${O55}` } });
    assert.equal(meta.labels?.["vs.route-override"], `provider=claude model=${O55}`);
    assert.equal(meta.labels?.[LEAD_MODEL_PICK_LABEL], undefined);
    await withRunnerHandoff({
      oldLead: { provider: "claude", model: O55, labels: { "vs.profile-owner": undefined, ...meta.labels } },
    }, async ({ handoff, posted, seenLabels, agents }) => {
      const res = await handoff();
      assert.ok(res.successorId);
      assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O56}`);
      assert.equal(seenLabels[0]?.[LEAD_MODEL_PICK_LABEL], undefined);
      assert.equal(agents.get(res.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], undefined);
    });
  }

  // r14 M3: role "Lead" records the owner's 5.5 pick and hands off to 5.5.
  {
    const r = await makeAgentRunner({ startModel: O56, role: "Lead", labels: { "vs.profile-owner": "1" } });
    try {
      await r.setConfig({ model: O55, source: "ui-picker", ownerPin: true });
      assert.equal(r.agent().labels?.[LEAD_MODEL_PICK_LABEL], O55, "role Lead records pick");
      await withRunnerHandoff({ oldLead: r.agent() }, async ({ handoff, posted, agents }) => {
        const res = await handoff({ agentId: r.id, trigger: "self", callerId: undefined, retireImmediately: true });
        assert.ok(res.successorId);
        assert.equal(`${posted[0].provider}/${posted[0].model}`, `claude/${O55}`);
        assert.equal(agents.get(res.successorId)?.labels?.[LEAD_MODEL_PICK_LABEL], O55);
      });
    } finally {
      r.cleanup();
    }
  }
});
