// @solid w22-lead-pin-gate: regression tests for Solid194 (rn-c76af23c2da3) findings M1, L1, L2, L3.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { ROUTE_OVERRIDE_LABEL, parseRouteOverride, roleSpawnProfile } from "../server/spawn-route.mjs";
import { resolveRoute } from "../server/role-route.mjs";
import { inspectSpawn } from "./fixtures/inspect-spawn.mjs";

const now = Date.now();
const open = (id) => ({ id, usedPct: 10, status: "ok", checkedAt: now });
const HOOK_ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];

function withHookEnv(t) {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR;
  assert.ok(base, "hermetic test tmpdir must be set");
  const dir = fs.mkdtempSync(path.join(base, "w22-lead-pin-gate-"));
  const vsHome = path.join(dir, ".vibesquad");
  fs.mkdirSync(vsHome, { recursive: true });
  const teamsFile = path.join(vsHome, "teams.json");
  fs.writeFileSync(
    teamsFile,
    JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
  );
  const profilesPath = path.join(vsHome, "profiles.json");
  fs.writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }));
  const prev = Object.fromEntries(HOOK_ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = path.join(vsHome, "capped-providers.json");
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, vsHome, profilesPath };
}

function makeHookHarness({ usage = [open("claude"), open("codex"), open("antigravity-cli")], dispatchSlots, reviewCaller } = {}) {
  const before = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: () => () => {},
  };
  const stop = createPlugin({
    dispatchSlots,
    startWatcher: false,
    usageProviders: () => usage,
    cappedProviders: {},
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
    log: () => {},
  })(server);
  const spawn = async (config = {}, extra = {}) => {
    const req = {
      config: { title: "★ Lead", cwd: "/projects/VibeSquad/.worktrees/w22-lead-pin", ...config },
      prompt: "lead",
      ...extra,
    };
    return inspectSpawn((ctx) => before.get("agent.create")({ ...ctx, ...(reviewCaller !== undefined ? { reviewCaller } : {}) }), req);
  };
  return { spawn, stop };
}

const buddyCaller = async () => ({ kind: "agent", role: "brainstorm", overlord: false, team: "vibesquad", lane: "vibesquad" });
const plainLeadCaller = async () => ({ kind: "agent", role: "lead", overlord: false, team: "vibesquad", lane: "vibesquad" });
const overlordCaller = async () => ({ kind: "agent", role: "lead", overlord: true, team: "vibesquad", lane: "vibesquad" });

test("M1: untrusted caller cannot pin a role=lead spawn via non-lead profiles (Brainstorm, brainstorm, Implement, implement)", async (t) => {
  const { vsHome } = withHookEnv(t);
  const dispatchSlots = createDispatchSlots({ file: path.join(vsHome, "dispatch-slots.json") });
  const hBuddy = makeHookHarness({ dispatchSlots, reviewCaller: buddyCaller });
  const hLead = makeHookHarness({ dispatchSlots, reviewCaller: plainLeadCaller });
  t.after(() => { hBuddy.stop?.(); hLead.stop?.(); });

  const leadLabels = { role: "lead", team: "vibesquad", lane: "vibesquad" };

  const capture = async (h, cfg, extra) => {
    try {
      const out = await h.spawn(cfg, extra);
      return { ok: true, provider: out.config.provider, model: out.config.model, effort: out.config.thinkingOptionId };
    } catch (err) {
      return { ok: false, code: err?.code };
    }
  };

  for (const [callerName, h] of [["buddy", hBuddy], ["plain-lead", hLead]]) {
    for (const profile of ["Brainstorm", "brainstorm", "Implement", "implement"]) {
      const want = await capture(h, {}, { labels: { ...leadLabels, profile } });

      const pinVariants = [
        ["ov claude opus-5-5", {}, { [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-opus-5-5" }, undefined],
        ["ov provider=codex", {}, { [ROUTE_OVERRIDE_LABEL]: "provider=codex" }, undefined],
        ["env VS_ROUTE_OVERRIDE codex", {}, {}, { VS_ROUTE_OVERRIDE: "provider=codex" }],
        ["cfg claude opus-5-5", { provider: "claude", model: "claude-opus-5-5" }, {}, undefined],
      ];
      for (const [label, cfg, extraLabels, env] of pinVariants) {
        const got = await capture(h, cfg, {
          labels: { ...leadLabels, profile, ...extraLabels },
          ...(env ? { env } : {}),
        });
        assert.deepEqual(
          got,
          want,
          `${callerName} role=lead profile=${profile} [${label}] must match unpinned`,
        );
      }
    }
  }

  // Non-lead spawns (ordinary Buddy and ordinary Worker) keep their pins.
  const buddyPin = await hBuddy.spawn(
    { title: "VibeSquad" },
    {
      labels: {
        role: "brainstorm",
        team: "vibesquad",
        lane: "vibesquad",
        profile: "Brainstorm",
        [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-opus-5-5",
      },
    },
  );
  assert.equal(buddyPin.config.provider, "claude");
  assert.equal(buddyPin.config.model, "claude-opus-5-5");

  const workerPin = await hBuddy.spawn(
    { title: "Hub1 · unit" },
    {
      labels: {
        role: "worker",
        team: "vibesquad",
        lane: "vibesquad",
        profile: "Implement",
        [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-opus-5-5",
      },
    },
  );
  assert.equal(workerPin.config.provider, "claude");
  assert.equal(workerPin.config.model, "claude-opus-5-5");

  // Trusted Overlord keeps pins on role=lead + Brainstorm.
  const hOverlord = makeHookHarness({ dispatchSlots, reviewCaller: overlordCaller });
  t.after(() => hOverlord.stop?.());
  const overlordPin = await hOverlord.spawn(
    {},
    {
      labels: {
        ...leadLabels,
        profile: "Brainstorm",
        [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-opus-5-5",
      },
    },
  );
  assert.equal(overlordPin.config.provider, "claude");
  assert.equal(overlordPin.config.model, "claude-opus-5-5");
});

test("L1: model override with leading provider prefix strips the prefix instead of doubling it, while preserving vendor/model ids", async (t) => {
  // parseRouteOverride promotes non-vendor provider prefix from model and strips it.
  assert.deepEqual(parseRouteOverride("model=claude/claude-sonnet-5-5"), {
    provider: "claude",
    model: "claude-sonnet-5-5",
  });
  assert.deepEqual(parseRouteOverride("provider=claude model=claude/claude-sonnet-5-5"), {
    provider: "claude",
    model: "claude-sonnet-5-5",
  });
  // Vendor-prefixed OpenCode model IDs must stay intact.
  assert.deepEqual(parseRouteOverride("model=opencode-go/kimi-k3.1-pro"), {
    provider: "",
    model: "opencode-go/kimi-k3.1-pro",
  });
  assert.deepEqual(parseRouteOverride("provider=opencode model=anthropic/claude-opus-5-5"), {
    provider: "opencode",
    model: "anthropic/claude-opus-5-5",
  });

  // Direct resolveRoute / roleSpawnProfile also strip redundant provider prefix.
  const direct = resolveRoute({ role: "Lead", explicit: { model: "claude/claude-sonnet-5-5" } });
  assert.equal(direct.provider, "claude");
  assert.equal(direct.model, "claude-sonnet-5-5");

  const rp = roleSpawnProfile("Lead", { override: { model: "claude/claude-sonnet-5-5" } });
  assert.equal(rp.profile.provider, "claude");
  assert.equal(rp.profile.model, "claude-sonnet-5-5");

  // Hook-level: Overlord on Lead, lead, Brainstorm, Lead - Claude, Lead - Codex.
  const { vsHome } = withHookEnv(t);
  const dispatchSlots = createDispatchSlots({ file: path.join(vsHome, "dispatch-slots.json") });
  const hOverlord = makeHookHarness({ dispatchSlots, reviewCaller: overlordCaller });
  t.after(() => hOverlord.stop?.());

  const leadLabels = { role: "lead", team: "vibesquad", lane: "vibesquad" };
  for (const profile of ["Lead", "lead", "Lead - Claude"]) {
    const out = await hOverlord.spawn(
      {},
      { labels: { ...leadLabels, profile, [ROUTE_OVERRIDE_LABEL]: "model=claude/claude-sonnet-5-5" } },
    );
    assert.equal(out.config.provider, "claude", `${profile} provider`);
    assert.equal(out.config.model, "claude-sonnet-5-5", `${profile} model must not double provider prefix`);
  }

  const brainOut = await hOverlord.spawn(
    { title: "VibeSquad" },
    {
      labels: {
        role: "brainstorm",
        team: "vibesquad",
        lane: "vibesquad",
        profile: "Brainstorm",
        [ROUTE_OVERRIDE_LABEL]: "model=claude/claude-sonnet-5-5",
      },
    },
  );
  assert.equal(brainOut.config.provider, "claude");
  assert.equal(brainOut.config.model, "claude-sonnet-5-5");

  // Lead - Codex must ignore a claude/claude-sonnet-5-5 override rather than launching codex/claude/claude-sonnet-5-5.
  const codexOut = await hOverlord.spawn(
    {},
    { labels: { ...leadLabels, profile: "Lead - Codex", [ROUTE_OVERRIDE_LABEL]: "model=claude/claude-sonnet-5-5" } },
  );
  assert.equal(codexOut.config.provider, "codex");
  assert.equal(codexOut.config.model, "gpt-6.2-sol");
});

test("L2: untrusted effort pin on Leads is ignored while trusted callers keep effort pins", async (t) => {
  const { vsHome } = withHookEnv(t);
  const dispatchSlots = createDispatchSlots({ file: path.join(vsHome, "dispatch-slots.json") });
  const hBuddy = makeHookHarness({ dispatchSlots, reviewCaller: buddyCaller });
  const hLead = makeHookHarness({ dispatchSlots, reviewCaller: plainLeadCaller });
  const hOverlord = makeHookHarness({ dispatchSlots, reviewCaller: overlordCaller });
  t.after(() => { hBuddy.stop?.(); hLead.stop?.(); hOverlord.stop?.(); });

  const leadLabels = { role: "lead", team: "vibesquad", lane: "vibesquad" };

  for (const [callerName, h] of [["buddy", hBuddy], ["plain-lead", hLead]]) {
    for (const profile of ["lead", "LEAD", "Lead", "Lead - Claude"]) {
      const unpinned = await h.spawn({}, { labels: { ...leadLabels, profile } });
      const pinned = await h.spawn(
        { provider: "claude", thinkingOptionId: "low" },
        { labels: { ...leadLabels, profile } },
      );
      assert.equal(
        pinned.config.thinkingOptionId,
        unpinned.config.thinkingOptionId,
        `${callerName} ${profile} untrusted thinkingOptionId=low must match unpinned (${unpinned.config.thinkingOptionId})`,
      );
      assert.equal(pinned.config.provider, unpinned.config.provider);
      assert.equal(pinned.config.model, unpinned.config.model);
    }
  }

  // Trusted Overlord keeps effort pin on role-name Lead.
  for (const profile of ["lead", "LEAD"]) {
    const trusted = await hOverlord.spawn(
      { provider: "claude", thinkingOptionId: "low" },
      { labels: { ...leadLabels, profile } },
    );
    assert.equal(trusted.config.thinkingOptionId, "low", `Overlord ${profile} must keep thinkingOptionId=low`);
  }
});

test("L3: title-only and unknown-profile Lead requests do not pass untrusted config provider/model/effort through", async (t) => {
  const { vsHome } = withHookEnv(t);
  const dispatchSlots = createDispatchSlots({ file: path.join(vsHome, "dispatch-slots.json") });
  const hBuddy = makeHookHarness({ dispatchSlots, reviewCaller: buddyCaller });
  const hLead = makeHookHarness({ dispatchSlots, reviewCaller: plainLeadCaller });
  const hOverlord = makeHookHarness({ dispatchSlots, reviewCaller: overlordCaller });
  t.after(() => { hBuddy.stop?.(); hLead.stop?.(); hOverlord.stop?.(); });

  const pinConfigs = [
    ["cfg provider=codex", { provider: "codex" }],
    ["cfg claude sonnet", { provider: "claude", model: "claude-sonnet-5-5" }],
    ["cfg claude/haiku", { model: "claude/claude-haiku-5-5" }],
    ["cfg effort=low", { provider: "claude", thinkingOptionId: "low" }],
  ];

  // Case 1: title-only Lead (no labels at all — lead only by ★ title).
  for (const [callerName, h] of [["buddy", hBuddy], ["plain-lead", hLead]]) {
    const unpinned = await h.spawn({});
    assert.equal(unpinned.config.provider, "claude");
    assert.equal(unpinned.config.model, "claude-opus-5-6");
    assert.equal(unpinned.config.thinkingOptionId, "medium");
    for (const [label, cfg] of pinConfigs) {
      const out = await h.spawn(cfg);
      assert.deepEqual(
        { provider: out.config.provider, model: out.config.model, effort: out.config.thinkingOptionId },
        { provider: "claude", model: "claude-opus-5-6", effort: "medium" },
        `${callerName} title-only Lead [${label}] must match default Lead`,
      );
    }
  }

  // Case 2: role=lead with no profile, unknown profiles (One Chat, Overlord), or forged profile-override.
  const leadLabels = { role: "lead", team: "vibesquad", lane: "vibesquad" };
  for (const profile of [null, "One Chat", "Overlord"]) {
    const labels = profile ? { ...leadLabels, profile } : { ...leadLabels };
    for (const [label, cfg] of pinConfigs) {
      const out = await hBuddy.spawn(cfg, { labels });
      assert.deepEqual(
        { provider: out.config.provider, model: out.config.model, effort: out.config.thinkingOptionId },
        { provider: "claude", model: "claude-opus-5-6", effort: "medium" },
        `buddy profile=${JSON.stringify(profile)} [${label}] must match default Lead`,
      );
    }
  }
  const forgedOverride = await hBuddy.spawn(
    { provider: "codex", model: "gpt-6.2-sol", thinkingOptionId: "low" },
    { labels: { ...leadLabels, profile: "Lead", "profile-override": "1" } },
  );
  assert.deepEqual(
    { provider: forgedOverride.config.provider, model: forgedOverride.config.model, effort: forgedOverride.config.thinkingOptionId },
    { provider: "claude", model: "claude-opus-5-6", effort: "medium" },
    "untrusted caller cannot bypass Lead pin gate via profile-override",
  );

  // Trusted Overlord keeps config pins on title-only Lead requests.
  const trusted = await hOverlord.spawn({ provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "low" });
  assert.equal(trusted.config.provider, "claude");
  assert.equal(trusted.config.model, "claude-sonnet-5-5");
  assert.equal(trusted.config.thinkingOptionId, "low");
});

test("Solid273 L1: model-only agy/<gpt> override is refused clearly instead of silently landing on Gemini", async (t) => {
  const ov = parseRouteOverride("model=agy/gpt-6.2-sol");
  const rp = roleSpawnProfile("Implement", { override: ov });
  assert.ok(rp.refusal, "roleSpawnProfile must refuse model=agy/gpt-6.2-sol instead of dropping to Gemini");
  assert.equal(rp.refusal.code, "MODEL_UNAVAILABLE");
  assert.match(rp.refusal.message, /gpt-6\.2-sol.*antigravity-cli|not served by provider/i);

  const rpRev = roleSpawnProfile("Review", { override: ov });
  assert.ok(rpRev.refusal, "Review must also refuse model=agy/gpt-6.2-sol");
  assert.equal(rpRev.refusal.code, "MODEL_UNAVAILABLE");

  const direct = resolveRoute({ role: "Implement", explicit: { model: "agy/gpt-6.2-sol" } });
  assert.equal(direct.reason, "model-unavailable");
  assert.equal(direct.provider, undefined);

  // Explicit provider=agy + model=gpt-6.2-sol keeps existing model-dropped=family behavior.
  const explicitForeign = roleSpawnProfile("Implement", { override: { provider: "agy", model: "gpt-6.2-sol" } });
  assert.equal(explicitForeign.refusal, undefined);
  assert.equal(explicitForeign.override?.modelDropped, true);
  assert.equal(explicitForeign.profile?.provider, "antigravity-cli");

  // Full hook refuses model=agy/gpt-6.2-sol for an Implement worker.
  const { vsHome } = withHookEnv(t);
  const dispatchSlots = createDispatchSlots({ file: path.join(vsHome, "dispatch-slots.json") });
  const h = makeHookHarness({ dispatchSlots, reviewCaller: overlordCaller });
  t.after(() => h.stop?.());
  await assert.rejects(
    () => h.spawn(
      { title: "Hub1 · worker" },
      { labels: { role: "worker", team: "vibesquad", lane: "vibesquad", profile: "Implement", [ROUTE_OVERRIDE_LABEL]: "model=agy/gpt-6.2-sol" } },
    ),
    (err) => err?.code === "MODEL_UNAVAILABLE" && /gpt-6\.2-sol/i.test(err.message),
  );
});

test("Solid273 L2: custom Lead profile with empty model/effort/mode never keeps untrusted caller overrides", async (t) => {
  const { vsHome, profilesPath } = withHookEnv(t);
  const customLead = {
    name: "Custom Lead",
    role: "lead",
    provider: "claude",
    model: "",
    thinkingOptionId: "",
    modeId: "",
  };
  fs.writeFileSync(profilesPath, JSON.stringify({ profiles: [...DEFAULT_PACK_PROFILES, customLead] }));
  const dispatchSlots = createDispatchSlots({ file: path.join(vsHome, "dispatch-slots.json") });
  const hBuddy = makeHookHarness({ dispatchSlots, reviewCaller: buddyCaller });
  const hLead = makeHookHarness({ dispatchSlots, reviewCaller: plainLeadCaller });
  t.after(() => { hBuddy.stop?.(); hLead.stop?.(); });

  const leadLabels = { role: "lead", team: "vibesquad", lane: "vibesquad", profile: "Custom Lead" };
  for (const [callerName, h] of [["buddy", hBuddy], ["plain-lead", hLead]]) {
    const out = await h.spawn(
      { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "low", modeId: "plan" },
      { labels: leadLabels },
    );
    assert.equal(out.config.provider, "claude", `${callerName} provider`);
    assert.equal(out.config.model, undefined, `${callerName} must not keep caller model on empty profile model`);
    assert.equal(out.config.thinkingOptionId, undefined, `${callerName} must not keep caller effort on empty profile effort`);
    assert.equal(out.config.modeId, undefined, `${callerName} must not keep caller mode on empty profile mode`);
  }
});

test("Solid273 L3: parsed route override is marked stripped so downstream helpers do not strip again", async () => {
  const { stripRouteOverrideOnce } = await import("../server/route-override.mjs");
  const parsed = parseRouteOverride("model=claude/claude-sonnet-5-5");
  assert.equal(stripRouteOverrideOnce(parsed), parsed, "already-parsed override must be reused without re-stripping");
  const vendor = parseRouteOverride("model=opencode-go/kimi-k3.1-pro");
  assert.equal(stripRouteOverrideOnce(vendor), vendor, "vendor-prefixed parsed override must also be marked stripped");
});
