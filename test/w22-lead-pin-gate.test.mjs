// @solid w22-lead-pin-gate: regression tests for Solid194 (rn-c76af23c2da3) findings M1, L1, L2, L3.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { ROUTE_OVERRIDE_LABEL } from "../server/spawn-route.mjs";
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
