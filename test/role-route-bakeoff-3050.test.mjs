// Regression tests for idea-3050 (owner GO 12-20, based on LEAD_BAKEOFF_1219.md):
// 1. Gemini Lead default rung -> gemini-4-hydrogen-medium (medium effort), dropping hydrogen-high/helium-high as defaults.
// 2. Default Implement / rework spawns -> medium effort across providers (explicit thinking: "high" still escalates; Tier A Review keeps high).
// 3. Tier A Review Pre-check rule sync across docs/profiles/LEAD_PACK + non-blocking advisory in before("agent.create").
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { COORDINATOR_PROFILES } from "../server/coordinator-profiles.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { createPlugin, leadFallbackPack } from "../server/hooks/agent-duties.ts";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { DEFAULT_PACK_PROFILES, TIER_A_PRECHECK_RULE, loadProfiles } from "../server/profiles.mjs";
import { resolveProfileWithFailover } from "../server/provider-failover.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

const HERMETIC = { routingModes: {}, caps: [], advertisedModels: {} };
const TMP = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp");
mkdirSync(TMP, { recursive: true });

test("Lever 1: Gemini Lead defaults to gemini-4-hydrogen-medium (medium), keeping explicit overrides and other roles intact", () => {
  for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
    const def = resolveRoute({ role: "lead", stakes, ...HERMETIC });
    assert.deepEqual([def.provider, def.model, def.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"], `default lead/${stakes}`);
    const agy = resolveRoute({ role: "lead", stakes, explicit: { provider: "antigravity-cli" }, ...HERMETIC });
    assert.deepEqual([agy.provider, agy.model, agy.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"], `agy lead/${stakes}`);
  }

  // Coordinator profile uses gemini-4-hydrogen-medium; Brainstorm stays gemini-4-neon.
  const leadGem = COORDINATOR_PROFILES.find((p) => p.name === "Lead - Gemini");
  const bsGem = COORDINATOR_PROFILES.find((p) => p.name === "Brainstorm - Gemini");
  assert.deepEqual([leadGem.model, leadGem.thinkingOptionId], ["gemini-4-hydrogen-medium", "medium"]);
  assert.deepEqual([bsGem.model, bsGem.thinkingOptionId], ["gemini-4-neon", "medium"]);

  // Explicit overrides to hydrogen-high and helium-high remain reachable.
  const highHyd = resolveRoute({ role: "lead", explicit: { provider: "antigravity-cli", model: "gemini-4-hydrogen-high", effort: "high" }, ...HERMETIC });
  assert.deepEqual([highHyd.provider, highHyd.model, highHyd.effort], ["antigravity-cli", "gemini-4-hydrogen-high", "high"]);
  const highHel = resolveRoute({ role: "lead", explicit: { provider: "antigravity-cli", model: "gemini-helium-high", effort: "high" }, ...HERMETIC });
  assert.deepEqual([highHel.provider, highHel.model, highHel.effort], ["antigravity-cli", "gemini-helium-high", "high"]);

  // Implement and Review keep gemini-4-neon; Pre-check and Pre-check - Flash default to gemini-4-hydrogen-low.
  assert.equal(resolveRoute({ role: "implement", explicit: { provider: "antigravity-cli" }, ...HERMETIC }).model, "gemini-4-neon");
  assert.equal(resolveRoute({ role: "review", explicit: { provider: "antigravity-cli" }, ...HERMETIC }).model, "gemini-4-neon");
  const pc = resolveRoute({ role: "pre-check", explicit: { provider: "antigravity-cli" }, ...HERMETIC });
  assert.deepEqual([pc.provider, pc.model, pc.effort], ["antigravity-cli", "gemini-4-hydrogen-low", "low"]);
  const pcDef = resolveRoute({ role: "pre-check", ...HERMETIC });
  assert.deepEqual([pcDef.provider, pcDef.model, pcDef.effort], ["antigravity-cli", "gemini-4-hydrogen-low", "low"]);
  const pcFlash = resolveRoute({ role: "Pre-check - Flash", ...HERMETIC });
  assert.deepEqual([pcFlash.provider, pcFlash.model, pcFlash.effort], ["antigravity-cli", "gemini-4-hydrogen-low", "low"]);

  // Legacy Tier A Lead routes on antigravity-cli also select gemini-4-hydrogen-medium while preserving explicit model pins.
  for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
    const leg = resolveRoute({ role: "Lead - Gemini", stakes, ...HERMETIC });
    assert.deepEqual([leg.provider, leg.model, leg.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"], `legacy Lead - Gemini/${stakes}`);
    const fo = resolveRoute({ ...HERMETIC, role: "Lead - Claude", stakes, caps: ["claude"] });
    assert.deepEqual([fo.provider, fo.model, fo.effort], ["antigravity-cli", "gemini-4-hydrogen-medium", "medium"], `legacy Lead - Claude failover/${stakes}`);
  }
  const legPin = resolveRoute({ role: "Lead - Gemini", stakes: "tierA-security", explicit: { model: "gemini-4-neon" }, ...HERMETIC });
  assert.deepEqual([legPin.provider, legPin.model], ["antigravity-cli", "gemini-4-neon"], "legacy Lead explicit model pin preserved");
});

test("M1 regression: loadProfiles upgrades unmodified previous shipped Lead - Gemini (gemini-4-neon -> gemini-4-hydrogen-medium) and preserves deliberate pins", (t) => {
  const dir = mkdtempSync(join(TMP, "bakeoff-lead-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profilesPath = join(dir, "profiles.json");
  const shippedLead = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  const prevShipped = { ...shippedLead, model: "gemini-4-neon", thinkingOptionId: "medium" };
  const customNoteLead = { ...shippedLead, id: "custom-lead-note", name: "Lead - Gemini", model: "gemini-4-neon", notes: "Custom lead instructions" };
  const pinnedModelLead = { ...shippedLead, id: "custom-lead-pin", name: "Lead - Gemini", model: "gemini-4-hydrogen-high", thinkingOptionId: "high" };
  writeFileSync(profilesPath, JSON.stringify({ profiles: [prevShipped, customNoteLead, pinnedModelLead] }), "utf8");

  const loaded = loadProfiles(profilesPath, { paseoProfiles: [], autoSeed: false }).profiles;
  assert.deepEqual([loaded[0].model, loaded[0].thinkingOptionId], ["gemini-4-hydrogen-medium", "medium"], "unmodified previous shipped Lead - Gemini upgraded");
  assert.equal(loaded[1].model, "gemini-4-neon", "user-edited note Lead - Gemini preserved");
  assert.deepEqual([loaded[2].model, loaded[2].thinkingOptionId], ["gemini-4-hydrogen-high", "high"], "deliberate model pin preserved");

  const persisted = JSON.parse(readFileSync(profilesPath, "utf8")).profiles;
  assert.equal(persisted[0].model, "gemini-4-hydrogen-medium", "upgraded model persisted");
});

test("M3 regression: Implement/Planner/Spec/Work Order/Senior Reasoning failover preserves worker role and prompt (never Buddy)", async (t) => {
  const claudeCapped = [
    { id: "claude", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 },
  ];
  for (const name of ["Implement - Sonnet", "Implement - Opus", "Planner - Sonnet", "Spec - Opus", "Senior Reasoning - DSP"]) {
    const usage = name.endsWith("- DSP")
      ? [{ id: "opencode", status: "ok", usedPct: 99, remainingPct: 1 }, { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 }]
      : claudeCapped;
    const orig = DEFAULT_PACK_PROFILES.find((p) => p.name === name);
    const fo = resolveProfileWithFailover(name, DEFAULT_PACK_PROFILES, usage);
    assert.equal(fo.failedOver, true, `${name} fails over`);
    assert.equal(fo.toProfile, "Implement - Gemini", `${name} -> Implement - Gemini`);
    assert.equal(fo.profile.provider, "antigravity-cli", `${name} provider`);
    assert.equal(fo.profile.model, "gemini-4-neon", `${name} model`);
    assert.equal(fo.profile.role, "worker", `${name} stays worker`);
    assert.equal(fo.profile.notes, orig.notes, `${name} preserves own prompt notes`);
    assert.ok(!/brainstorm on gemini|you are.*buddy/i.test(fo.profile.notes || ""), `${name} has no Buddy prompt`);
    if (name !== "Planner - Sonnet" && name !== "Spec - Opus") {
      assert.ok(!/never edit source/i.test(fo.profile.notes || ""), `${name} has no never-edit-source`);
    }
  }
  const woFo = resolveProfileWithFailover("Work Order - DSP", DEFAULT_PACK_PROFILES, [
    { id: "opencode", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "claude", status: "ok", usedPct: 99, remainingPct: 1 },
    { id: "antigravity-cli", status: "ok", usedPct: 20, remainingPct: 80 },
  ]);
  assert.equal(woFo.toProfile, "Implement - Gemini");
  assert.equal(woFo.profile.role, "worker");
  assert.ok(!/never edit source/i.test(woFo.profile.notes || ""));

  // End-to-end through before("agent.create") with Claude capped: both omitted role and explicit role=worker.
  const dir = mkdtempSync(join(TMP, "bakeoff-impl-fo-"));
  const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });
  const teams = join(dir, "teams.json");
  const profilesFile = join(dir, "profiles.json");
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  writeFileSync(profilesFile, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  Object.assign(process.env, {
    VIBESQUAD_HOME: dir,
    VIBESQUAD_TEAMS_FILE: teams,
    VIBESQUAD_PROFILES_PATH: profilesFile,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json"),
  });

  const before = new Map();
  const server = { before: (n, fn) => (before.set(n, fn), () => before.delete(n)), on: () => () => {} };
  let tNow = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => (tNow += 10), ttlMs: 1 }),
    startWatcher: false,
    cappedProviders: { claude: { until: "2999-01-01T00:00:00Z", reason: "capped" } },
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
  })(server);
  t.after(() => stop?.());

  const runHook = routingFixture(before.get("agent.create"));
  for (const explicitRole of [undefined, "worker"]) {
    const labels = { profile: "Implement - Sonnet", team: "vibesquad", lane: "vibesquad", ...(explicitRole ? { role: explicitRole } : {}) };
    const out = await runHook({
      request: {
        config: { cwd: "/projects/VibeSquad/.worktrees/bakeoff-m3", provider: "claude" },
        labels,
      },
    });
    assert.equal(out.config.provider, "antigravity-cli", `role=${explicitRole} provider`);
    assert.equal(out.config.model, "gemini-4-neon", `role=${explicitRole} model`);
    assert.equal(out.labels.role, "worker", `role=${explicitRole} stays worker`);
    assert.notEqual(out.labels.profile, "Brainstorm - Gemini", `role=${explicitRole} never Brainstorm - Gemini`);
    const sys = String(out.config.systemPrompt ?? "");
    assert.ok(!/never edit source/i.test(sys), `role=${explicitRole} prompt has no Buddy never-edit-source`);
    assert.ok(sys.includes("Role: worker."), `role=${explicitRole} gets worker prompt`);
  }
});

test("Lever 2: Implement defaults to medium at normal, rework, and tierA-* across providers; explicit high escalates; Tier A Review keeps high", async () => {
  for (const pool of ["claude", "antigravity-cli", "codex"]) {
    for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
      const r = resolveRoute({ role: "implement", stakes, explicit: { provider: pool }, ...HERMETIC });
      assert.equal(r.effort, "medium", `implement/${stakes}/${pool}`);
    }
    const esc = resolveRoute({ role: "implement", stakes: "tierA-security", explicit: { provider: pool, effort: "high" }, ...HERMETIC });
    assert.equal(esc.effort, "high", `explicit high implement/${pool}`);
  }

  // Even a custom ladder rung with high effort on Implement drops to medium unless caller explicitly escalates.
  const customLadder = { claude: { mid: { model: "claude-sonnet-5-5", effort: "high" }, top: { model: "claude-opus-5-5", effort: "high" } } };
  assert.equal(resolveRoute({ role: "implement", stakes: "normal", ladder: customLadder, explicit: { provider: "claude" }, ...HERMETIC }).effort, "medium");
  assert.equal(resolveRoute({ role: "implement", stakes: "normal", ladder: customLadder, explicit: { provider: "claude", effort: "high" }, ...HERMETIC }).effort, "high");

  // Tier A Review and UX Review preserve high effort.
  for (const pool of ["claude", "antigravity-cli", "codex"]) {
    for (const stakes of ["tierA-invariant", "tierA-security"]) {
      for (const role of ["review", "ux-review"]) {
        assert.equal(resolveRoute({ role, stakes, explicit: { provider: pool }, ...HERMETIC }).effort, "high", `${role}/${stakes}/${pool}`);
      }
    }
  }

  // Rework spawns via spawn_worker default to medium (both normal and explicit tierA with stakesReason).
  const dir = mkdtempSync(join(TMP, "bakeoff-rework-"));
  const teams = [{ id: "mx", name: "Matrix", paths: ["matrix"], lanes: [{ id: "feat", name: "Feat" }] }];
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevProf = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_HOME = dir;
  process.env.VIBESQUAD_PROFILES_PATH = join(dir, "profiles.json");
  try {
    const creates = [];
    const backend = {
      createAgent: async (req) => { creates.push(req); return { id: `rn-${creates.length}`, title: req.config.title }; },
      sendAgentPrompt: async () => {},
      fetchAgents: async () => ({ entries: [] }),
    };
    const ctx = createContext({
      env: { VIBESQUAD_HOME: dir, VS_EXP6_END: "2999-01-01T00:00:00Z" },
      ...verifiedIdentity({ agentId: "rn-lead", team: "mx", lane: "feat", role: "lead" }, { backend, teams }),
      cwd: "/w",
      teams,
      loadProfiles: async () => USER_PROFILES,
      withBackend: async (_t, fn) => fn(backend),
      findLiveLeads: async () => [],
      writeLog: async () => {},
    });
    await callTool(ctx, "spawn_worker", { title: "Fixer 1", profile: "Implement", prompt: "fix it", rework: true, provider: "claude" });
    await callTool(ctx, "spawn_worker", { title: "Fixer 2", profile: "Implement", prompt: "fix tierA", rework: true, stakes: "tierA-invariant", stakesReason: "state-machine lock fix", provider: "claude" });
    await callTool(ctx, "spawn_worker", { title: "Fixer 3", profile: "Implement", prompt: "escalate", rework: true, provider: "claude", thinking: "high" });
    assert.equal(creates[0].config.thinkingOptionId, "medium", "rework normal -> medium");
    assert.equal(creates[1].config.thinkingOptionId, "medium", "rework tierA -> medium");
    assert.equal(creates[2].config.thinkingOptionId, "high", "rework explicit thinking=high -> high");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevProf === undefined) delete process.env.VIBESQUAD_PROFILES_PATH; else process.env.VIBESQUAD_PROFILES_PATH = prevProf;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Lever 3: Tier A Review Pre-check rule is synced across LEAD_PACK, profiles, pack JSON, and docs", () => {
  assert.ok(leadFallbackPack().includes(TIER_A_PRECHECK_RULE), "leadFallbackPack has TIER_A_PRECHECK_RULE");
  const leadProfile = DEFAULT_PACK_PROFILES.find((p) => p.name === "Lead - Gemini");
  assert.ok(leadProfile.notes.includes(TIER_A_PRECHECK_RULE), "DEFAULT_PACK_PROFILES Lead note has TIER_A_PRECHECK_RULE");

  const srcProfiles = readFileSync(new URL("../src/profiles.ts", import.meta.url), "utf8");
  assert.ok(srcProfiles.includes(TIER_A_PRECHECK_RULE), "src/profiles.ts has TIER_A_PRECHECK_RULE");

  const packJson = JSON.parse(readFileSync(new URL("../docs/profiles/vibesquad-profiles-pack.json", import.meta.url), "utf8"));
  for (const p of packJson.profiles.filter((x) => x.role === "lead")) {
    assert.ok(p.notes.includes(TIER_A_PRECHECK_RULE), `pack JSON ${p.name} has TIER_A_PRECHECK_RULE`);
  }

  const defaultPackMd = readFileSync(new URL("../docs/profiles/DEFAULT_PACK.md", import.meta.url), "utf8");
  assert.ok(defaultPackMd.includes("Tier A Review Pre-check") && defaultPackMd.includes("claude-haiku-5-5"), "DEFAULT_PACK.md documents Tier A Pre-check");

  const leadRulesMd = readFileSync(new URL("../guide/Setup/templates/LEAD_RULES.md", import.meta.url), "utf8");
  assert.ok(leadRulesMd.includes("Tier A Review Pre-check") && leadRulesMd.includes("claude-haiku-5-5"), "LEAD_RULES.md documents Tier A Pre-check");
});

test("Lever 3 / M4: Tier A Review advisory is scoped to a COMPLETED Pre-check in the same cwd (and matching tip), always non-blocking", async (t) => {
  const dir = mkdtempSync(join(TMP, "bakeoff-precheck-adv-"));
  const ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  });
  const teams = join(dir, "teams.json");
  const profilesFile = join(dir, "profiles.json");
  writeFileSync(teams, JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }));
  writeFileSync(profilesFile, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");
  Object.assign(process.env, {
    VIBESQUAD_HOME: dir,
    VIBESQUAD_TEAMS_FILE: teams,
    VIBESQUAD_PROFILES_PATH: profilesFile,
    VIBESQUAD_CAPPED_PROVIDERS_PATH: join(dir, "capped.json"),
  });

  const before = new Map();
  const listeners = new Map();
  const server = {
    before: (n, fn) => (before.set(n, fn), () => before.delete(n)),
    on: (n, fn) => {
      const list = listeners.get(n) ?? [];
      list.push(fn);
      listeners.set(n, list);
      return () => {};
    },
  };
  let tNow = 0;
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({ clock: () => (tNow += 10), ttlMs: 1 }),
    startWatcher: false,
    cappedProviders: {},
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
  })(server);
  t.after(() => stop?.());

  const runHook = routingFixture(before.get("agent.create"));
  const emitTurnEnded = async (agent, outcome = { kind: "completed" }) => {
    const fakePaseo = {
      agents: {
        ref: () => ({ refresh: async () => ({ agent }) }),
      },
    };
    for (const fn of listeners.get("agent.turn_ended") ?? []) {
      await fn({ agent, turnId: "t1", outcome }, { paseo: fakePaseo });
    }
  };
  const cwdA = "/projects/VibeSquad/.worktrees/bakeoff-3050-a";
  const cwdB = "/projects/VibeSquad/.worktrees/bakeoff-3050-b";

  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.error = (...a) => logs.push(a.join(" "));
  try {
    // 1. Tier A Review with NO prior Pre-check -> allowed (non-blocking), stamps vs.precheck-gate=advisory.
    const rev1 = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-security", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(rev1, "Tier A Review spawn must not be refused");
    assert.equal(rev1.labels["vs.precheck-gate"], "advisory");
    assert.ok(logs.some((l) => l.includes("[vibesquad]") && l.includes("tierA-precheck-advisory")), "emits [vibesquad] advisory warning");

    // 2. Spawn an in-flight Pre-check in cwdA (not yet completed) -> MUST NOT suppress advisory.
    await runHook({
      request: {
        config: { cwd: cwdA, provider: "antigravity-cli" },
        labels: { profile: "Pre-check", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "normal" },
      },
    });
    logs.length = 0;
    const revInFlight = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revInFlight, "non-blocking while Pre-check is in-flight");
    assert.equal(revInFlight.labels["vs.precheck-gate"], "advisory", "in-flight Pre-check does not suppress advisory");

    // 3. Complete Pre-check in cwdA on tip-111 -> MUST NOT suppress advisory in cwdB (different worktree on same lane)!
    await emitTurnEnded({
      id: "rn-pc-a",
      cwd: cwdA,
      labels: { profile: "Pre-check", team: "vibesquad", lane: "vibesquad", role: "worker", "vs.tip": "tip-111" },
    });
    logs.length = 0;
    const revOtherCwd = await runHook({
      request: {
        config: { cwd: cwdB, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revOtherCwd, "non-blocking in different cwd");
    assert.equal(revOtherCwd.labels["vs.precheck-gate"], "advisory", "Pre-check in cwdA does not suppress advisory in cwdB");

    // 4. Tier A Review in cwdA on a NEW tip (tip-222 != tip-111) -> advisory still emitted (non-blocking).
    logs.length = 0;
    const revNewTip = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-222" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revNewTip, "non-blocking on stale tip");
    assert.equal(revNewTip.labels["vs.precheck-gate"], "advisory", "Pre-check on old tip does not suppress advisory for new tip");

    // 5. Tier A Review in cwdA on matching tip-111 -> advisory IS suppressed!
    logs.length = 0;
    const revMatched = await runHook({
      request: {
        config: { cwd: cwdA, provider: "claude" },
        labels: { profile: "Review - Gemini", team: "vibesquad", lane: "vibesquad", role: "worker", stakes: "tierA-invariant", "vs.review-tip": "tip-111" },
        env: { VS_WRITER_FAMILY: "glm" },
      },
    });
    assert.ok(revMatched);
    assert.equal(revMatched.labels["vs.precheck-gate"], undefined, "completed Pre-check in same cwd + matching tip suppresses advisory");
    assert.ok(!logs.some((l) => l.includes("tierA-precheck-advisory")), "no advisory warning once matching Pre-check completed");
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});
