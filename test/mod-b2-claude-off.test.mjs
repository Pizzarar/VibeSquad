// B2 (docs/PLAN_MODEL_AGNOSTIC_1211.md): `providers.disabled` in profiles.json is the permanent Claude-off switch. A disabled
// provider is skipped like a capped one by every chain walk (lead handoff, buddy restart, role=implement, pre-check);
// clearing the setting restores today's order. Temp homes under ~/.cache/vs-test-tmp/mod-b2 only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";
import { createLeadHandoffCoordinator, resolveLeadProfile } from "../server/lead-handoff.mjs";
import { isProviderDisabled, isProviderOverQuota, pickRoleProfile } from "../server/provider-failover.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";
import { roleSpawnConfig } from "../server/spawn-route.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const TMP_BASE = join(homedir(), ".cache", "vs-test-tmp", "mod-b2");

function env(fn) {
  return async () => {
    mkdirSync(TMP_BASE, { recursive: true });
    const dir = mkdtempSync(join(TMP_BASE, "t-"));
    const vsHome = join(dir, ".vibesquad");
    const profilesPath = join(vsHome, "profiles.json");
    const capFile = join(vsHome, "capped-providers.json");
    mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
    writeFileSync(join(dir, "docs", "brainstorm", "site-polish.md"), "# Brief\n\n## Open\n- polish\n");
    writeFileSync(
      join(dir, "teams.json"),
      JSON.stringify({ teams: [{ id: "site", name: "example.dev", paths: ["example.dev"], lanes: [{ id: "site-polish", name: "Site Polish", lastProfile: "Brainstorm - Claude" }] }] }),
    );
    seedDefaultPack(profilesPath);
    const saved = { h: process.env.VIBESQUAD_HOME, c: process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH, p: process.env.VIBESQUAD_PROFILES_PATH };
    process.env.VIBESQUAD_HOME = vsHome;
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = capFile;
    process.env.VIBESQUAD_PROFILES_PATH = profilesPath; // opt in: providers.disabled is never read from an implicit home under test
    const setDisabled = (list) => {
      const doc = JSON.parse(readFileSync(profilesPath, "utf8"));
      const providers = { ...(doc.providers ?? {}) };
      if (list) providers.disabled = list;
      else delete providers.disabled;
      writeFileSync(profilesPath, JSON.stringify({ ...doc, providers }, null, 2));
    };
    try {
      await fn({ dir, vsHome, profilesPath, capFile, setDisabled });
    } finally {
      for (const [k, v] of [["VIBESQUAD_HOME", saved.h], ["VIBESQUAD_CAPPED_PROVIDERS_PATH", saved.c], ["VIBESQUAD_PROFILES_PATH", saved.p]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function runHandoff({ dir, vsHome, profilesPath, capFile }) {
  const oldLead = {
    id: "lead-old",
    title: "★ SITE POLISH ord5",
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: dir,
    status: "idle",
    createdAt: "2026-11-01T00:00:00.000Z",
    labels: { team: "site", lane: "site-polish", role: "lead", ord: "5", profile: "Lead - Claude" },
  };
  const agents = new Map([[oldLead.id, oldLead]]);
  const payloads = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: dir,
    baseHome: vsHome,
    profilesPath,
    cappedProvidersPath: capFile,
    usageProviders: [],
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async (id, labels) => {
      const cur = agents.get(id);
      if (cur) cur.labels = { ...(cur.labels ?? {}), ...labels };
    },
    sendMessage: async () => {},
    createAgent: async (payload) => {
      payloads.push(payload);
      const created = { id: `succ-${payloads.length}`, title: payload.title, provider: payload.config.provider, model: payload.config.model, cwd: payload.cwd, status: "running", labels: { ...payload.labels } };
      agents.set(created.id, created);
      return created;
    },
    deleteHeartbeat: async () => {},
    appendLog: () => {},
    reownWatches: async () => [],
  });
  const res = await coordinator.triggerSelfHandoff(oldLead);
  assert.equal(res?.ok, true, JSON.stringify(res));
  return payloads[0];
}

async function restartBuddy(e, created, extra = {}) {
  resetBrainstormRestartState();
  const agentClient = {
    async fetchAgents() { return []; },
    async createAgent(req) { created.push(req); return { id: `bs-${created.length}`, labels: req.labels }; },
    async archiveAgent() {},
    async updateAgent() {},
    async cancelAgent() {},
  };
  return performBrainstormRestart(
    { reason: "start-brainstorm", mode: "quick-start", teamId: "site", laneId: "site-polish", laneName: "Site Polish", agentClient, profilesPath: e.profilesPath, backstopDelayMs: 60000, forceNew: true, ...extra },
    e.dir,
  );
}

test("B2: providers.disabled reads through profiles.json; claude disables the whole Claude family (claude + agy-claude)", env(async (e) => {
  assert.equal(isProviderDisabled("claude"), false);
  e.setDisabled(["claude"]);
  assert.equal(isProviderDisabled("claude"), true);
  assert.equal(isProviderDisabled("claude/opus"), true);
  assert.equal(isProviderDisabled("agy-claude"), true);
  assert.equal(isProviderDisabled("antigravity-cli"), false);
  assert.equal(isProviderOverQuota("claude", [], 95, { ignoreDiskCaps: true, profilesPath: e.profilesPath }).overQuota, true);
  assert.equal(isProviderOverQuota("antigravity-cli", [], 95, { ignoreDiskCaps: true, profilesPath: e.profilesPath }).overQuota, false);
  e.setDisabled(null);
  assert.equal(isProviderDisabled("claude"), false);
}));

test("B2: pickRoleProfile skips a disabled provider", env(async (e) => {
  const profiles = JSON.parse(readFileSync(e.profilesPath, "utf8")).profiles;
  assert.equal(pickRoleProfile(profiles, "lead")?.provider, "antigravity-cli");
  e.setDisabled(["claude"]);
  assert.notEqual(pickRoleProfile(profiles, "lead")?.provider, "claude");
  assert.notEqual(pickRoleProfile(profiles, "lead", "claude/opus")?.provider, "claude", "even the caller's own provider");
}));

test("B2: lead handoff picks a non-Claude provider, keeps the brief/handoff packet; cleared = today's Claude", env(async (e) => {
  const base = await runHandoff(e);
  assert.equal(base.config.provider, "claude");
  e.setDisabled(["claude"]);
  const off = await runHandoff(e);
  assert.notEqual(off.config.provider, "claude");
  assert.ok(off.initialPrompt.length > 0);
  // The successor's first packet still carries the brief + handoff read instructions the Claude packet has.
  const strip = (s) => s.replace(/\bClaude\b/g, "X");
  for (const needle of ["docs/brainstorm/site-polish.md", "handoff"]) {
    assert.equal(base.initialPrompt.includes(needle), true, `baseline has ${needle}`);
    assert.equal(off.initialPrompt.includes(needle), true, `successor keeps ${needle}`);
  }
  assert.ok(strip(off.initialPrompt).length > 200);
  // Role-name / no-history lead takes the role chain, not the literal "Lead - Claude".
  const bare = resolveLeadProfile({ labels: {} }, e.profilesPath);
  assert.notEqual(bare.spawnCfg.provider, "claude");
  e.setDisabled(null);
  const back = await runHandoff(e);
  assert.equal(back.config.provider, "claude");
  assert.equal(back.labels.profile, "Lead - Sonnet");
}));

test("B2: buddy restart picks a non-Claude provider; cleared = today's Claude", env(async (e) => {
  const created = [];
  const base = await restartBuddy(e, created);
  assert.equal(base.profile, "Brainstorm - Sonnet");
  assert.equal(created[0].config.provider, "claude");
  e.setDisabled(["claude"]);
  await restartBuddy(e, created);
  assert.notEqual(created[1].config.provider, "claude");
  assert.ok(created[1].initialPrompt || created[1].prompt || created[1].config, "successor packet built");
  e.setDisabled(null);
  await restartBuddy(e, created);
  assert.equal(created[2].config.provider, "claude");
}));

test("B2: role=implement and pre-check spawns walk past disabled claude; cleared order equals no-setting order", env(async (e) => {
  const profiles = JSON.parse(readFileSync(e.profilesPath, "utf8")).profiles;
  const pick = (role) => roleSpawnConfig(role, { profiles, profilesPath: e.profilesPath, usageList: [] })?.spawnCfg.provider;
  const before = { implement: pick("implement"), preCheck: pick("pre-check"), lead: pick("lead") };
  assert.equal(before.lead, "antigravity-cli", "lead chain starts at Gemini");
  assert.equal(before.preCheck, "antigravity-cli", "pre-check starts on Helium");
  e.setDisabled(["claude"]);
  assert.notEqual(pick("implement"), "claude");
  assert.notEqual(pick("pre-check"), "claude");
  // The hop after a disabled Claude is the next chain provider, never a Claude-routed one, even with gemini capped too.
  const noGem = roleSpawnConfig("pre-check", { profiles, profilesPath: e.profilesPath, usageList: [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }] })?.spawnCfg.provider;
  assert.equal(noGem, "opencode", "claude disabled + gemini capped -> deepseek");
  assert.notEqual(pick("lead"), "claude");
  e.setDisabled(null);
  assert.deepEqual({ implement: pick("implement"), preCheck: pick("pre-check"), lead: pick("lead") }, before);
}));

test("B2: write/read round-trip of providers.disabled keeps the other profiles.json keys", env(async (e) => {
  const { writeDisabledProviders, readDisabledProviders, loadProfiles } = await import("../server/profiles.mjs");
  const before = loadProfiles(e.profilesPath, { autoSeed: false }).profiles.length;
  assert.deepEqual(writeDisabledProviders(["Claude", "bad value!", "claude"], e.profilesPath), ["claude"]);
  assert.deepEqual(readDisabledProviders(e.profilesPath), ["claude"]);
  assert.equal(isProviderDisabled("claude"), true, "router sees the write at once");
  assert.equal(loadProfiles(e.profilesPath, { autoSeed: false }).profiles.length, before);
  writeDisabledProviders([], e.profilesPath);
  assert.deepEqual(readDisabledProviders(e.profilesPath), []);
  assert.equal(isProviderDisabled("claude"), false);
}));

test("manual-only skips inherited Lead and Buddy profiles", env(async e => {
  const { writeProviderModes } = await import("../server/profiles.mjs");
  writeProviderModes({ modes: { claude: "manual-only" } }, e.profilesPath);
  assert.notEqual((await runHandoff(e)).config.provider, "claude");
  const created = [];
  await restartBuddy(e, created);
  assert.notEqual(created[0].config.provider, "claude");
}));
