// Targeted routing & mid-job quota failover tests for role-only lead and specialist spawns
// when Gemini Neon is preferred and Gemini is capped, including disabled/unavailable next models,
// explicit pins, spend controls, Tier A independence, honest all-unavailable behavior, and no duplicate work.
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
const tmp = (prefix = "vs-hub91-routing-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

const VS_HOME = tmp("vs-hub91-home-");
const ROOT_DIR = tmp("vs-hub91-root-");
const CAPS_PATH = path.join(VS_HOME, "capped-providers.json");
const PROFILES_PATH = path.join(VS_HOME, "profiles.json");
const TEAMS_PATH = path.join(VS_HOME, "teams.json");
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = ROOT_DIR;
process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = CAPS_PATH;
process.env.VIBESQUAD_PROFILES_PATH = PROFILES_PATH;
process.env.VIBESQUAD_TEAMS_FILE = TEAMS_PATH;

const REPO_PARENT = tmp("vs-hub91-repo-");
const MAIN_REPO = path.join(REPO_PARENT, "DemoRepo");
mkdirSync(MAIN_REPO, { recursive: true });
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(["init", "-b", "master"], MAIN_REPO);
git(["config", "user.name", "Test Bot"], MAIN_REPO);
git(["config", "user.email", "test@example.com"], MAIN_REPO);
writeFileSync(path.join(MAIN_REPO, "app.js"), "export const v = 1;\n");
git(["add", "app.js"], MAIN_REPO);
git(["commit", "-m", "initial commit"], MAIN_REPO);

const WORKTREE_ROOT = path.join(VS_HOME, "worktrees", "DemoRepo");
mkdirSync(WORKTREE_ROOT, { recursive: true });
const LINKED_WT = path.join(WORKTREE_ROOT, "unit-hub91-routing");
git(["worktree", "add", "-b", "unit-hub91-routing", LINKED_WT, "master"], MAIN_REPO);
writeFileSync(path.join(LINKED_WT, "app.js"), "export const v = 2;\n");
git(["add", "app.js"], LINKED_WT);
git(["commit", "-m", "wip: step 1"], LINKED_WT);
writeFileSync(path.join(LINKED_WT, "app.js"), "export const v = 3;\n// uncommitted step 2\n");

writeFileSync(
  TEAMS_PATH,
  JSON.stringify({
    teams: [{
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [{ id: "vibesquad", paths: ["DemoRepo", "unit-hub91-routing"] }],
      paths: ["DemoRepo", "unit-hub91-routing"],
    }],
  }),
);
writeFileSync(CAPS_PATH, JSON.stringify({ capped: {} }));

const { ROLE_TABLE } = await import("../server/role-route.mjs");
const { roleSpawnProfile, roleSpawnConfig } = await import("../server/spawn-route.mjs");
const { createLeadHandoffCoordinator, leadProviderCapped, resolveLeadProfile, resetLeadHandoffState, LEAD_FLAG_DEFAULT } = await import("../server/lead-handoff.mjs");
const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
const { RESPAWN_OF_LABEL, RESPAWNED_AS_LABEL, RESUME_MODE_LABEL } = await import("../server/hooks/agent-duties.ts");
const { spawnFamily } = await import("../server/provider-failover.mjs");

const writeProfiles = (doc) => writeFileSync(PROFILES_PATH, JSON.stringify(doc));
const LOG_PATH = path.join(VS_HOME, "teams", "vibesquad", "log.jsonl");
const teamLog = () => (existsSync(LOG_PATH) ? readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const GEMINI_QUOTA = "You have exhausted your capacity on this model. Your quota will reset after 2h15m.";
const MIDRUN_TIMELINE = [
  { item: { type: "user_message", text: "Unit hub91: finish app.js step 2.\nSetup: vs worktree create unit-hub91-routing" } },
  { item: { type: "tool_call", name: "Edit app.js", detail: { kind: "edit" } } },
  { item: { type: "assistant_message", text: "Step 1 done." }, turnEnd: true },
  { item: { type: "user_message", text: "Continue with step 2" } },
  { item: { type: "tool_call", name: "Edit app.js", detail: { kind: "edit" } } },
  { item: { type: "assistant_message", text: GEMINI_QUOTA }, turnEnd: true },
];

// ---- 1. Role-only lead spawn: Neon preferred, Gemini capped ----

test("role-only lead with explicit Neon-first order fails over to next eligible model (codex), skipping disabled/unavailable, and reports cap reason", () => {
  writeProfiles({
    schemaVersion: 2,
    profiles: [],
    roles: {
      lead: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true },
    },
  });

  // Uncapped: lands on Gemini Neon.
  const uncapped = roleSpawnConfig("lead", { profilesPath: PROFILES_PATH });
  assert.equal(uncapped.spawnCfg.provider, "antigravity-cli");
  assert.equal(uncapped.spawnCfg.model, "gemini-4-neon");

  // Gemini pool capped -> honors explicit saved order and picks codex/gpt-6.2-sol (not claude).
  const capped = roleSpawnConfig("lead", {
    profilesPath: PROFILES_PATH,
    usageList: [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }],
  });
  assert.equal(capped.spawnCfg.provider, "codex");
  assert.equal(capped.spawnCfg.model, "gpt-6.2-sol");
  assert.equal(capped.route.reason, "failover");

  // rn-7c05806bd9fb M2: Gemini unavailable with live headroom readings where Claude has more headroom than Codex ->
  // explicit order still picks next eligible explicit rung (codex), not higher-headroom claude.
  const cappedWithHeadroom = roleSpawnConfig("lead", {
    profilesPath: PROFILES_PATH,
    usageList: [
      { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
      { id: "codex", status: "ok", usedPct: 55, remainingPct: 45 },
      { id: "claude", status: "ok", usedPct: 10, remainingPct: 90 },
    ],
  });
  assert.equal(cappedWithHeadroom.spawnCfg.provider, "codex");
  assert.equal(cappedWithHeadroom.spawnCfg.model, "gpt-6.2-sol");
  assert.equal(cappedWithHeadroom.route.reason, "failover");

  // Model id cap ("gemini-4-neon") caps the Gemini pool and fails over to codex.
  const modelCap = roleSpawnProfile("lead", {
    profilesPath: PROFILES_PATH,
    roles: { ...ROLE_TABLE, lead: { ...ROLE_TABLE.lead, providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true } },
    caps: ["gemini-4-neon"],
  });
  assert.equal(modelCap.profile.provider, "codex");
  assert.equal(modelCap.profile.model, "gpt-6.2-sol");

  // resolveLeadProfile uses walked order so failover.reason names antigravity-cli, not generic fallback.
  const leadRes = resolveLeadProfile(
    { labels: { profile: "lead", lane: "vibesquad" } },
    PROFILES_PATH,
    { cappedProviders: [], usageProviders: [{ id: "antigravity-cli", status: "ok", usedPct: 96, remainingPct: 4 }], ignoreDiskCaps: true },
  );
  assert.equal(leadRes.spawnCfg.provider, "codex");
  assert.equal(leadRes.spawnCfg.model, "gpt-6.2-sol");
  assert.match(leadRes.failover?.reason ?? "", /antigravity-cli usage 96% >= 95%/);

  // Next provider model unavailable (no top codex model advertised) -> skips codex, lands on claude.
  const unavail = roleSpawnProfile("lead", {
    profilesPath: PROFILES_PATH,
    roles: { ...ROLE_TABLE, lead: { ...ROLE_TABLE.lead, providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true } },
    caps: ["antigravity-cli"],
    advertisedModels: {
      codex: { models: [{ id: "unlisted-codex-model" }] },
      claude: { models: [{ id: "claude-opus-5-5" }, { id: "claude-opus-5-6" }] },
    },
  });
  assert.equal(unavail.profile.provider, "claude");
  assert.equal(unavail.profile.model, "claude-opus-5-6");

  // Next provider disabled (codex off / manual-only) -> skips codex, lands on claude.
  for (const mode of ["off", "manual-only"]) {
    writeProfiles({
      schemaVersion: 2,
      profiles: [],
      providers: { modes: { codex: mode }, ...(mode === "off" ? { disabled: ["codex"] } : {}) },
      roles: { lead: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true } },
    });
    const skipped = roleSpawnConfig("lead", {
      profilesPath: PROFILES_PATH,
      usageList: [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }],
    });
    assert.equal(skipped.spawnCfg.provider, "claude", `codex ${mode}`);
    assert.match(skipped.spawnCfg.model, /^claude-opus-5-[56]$/, `codex ${mode}`);
  }

  // Honest all-unavailable: antigravity-cli + claude capped while codex is off/manual-only -> NO_ELIGIBLE_POOL.
  assert.throws(
    () => roleSpawnConfig("lead", {
      profilesPath: PROFILES_PATH,
      usageList: [
        { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
        { id: "claude", status: "exhausted", usedPct: 100 },
      ],
    }),
    (err) => err?.code === "NO_ELIGIBLE_POOL" && err?.spawnRefused === true,
  );

  // prefer="antigravity-cli" on default chain: uncapped -> Neon, capped -> default chain head (claude).
  const prefUncapped = roleSpawnProfile("lead", { prefer: "antigravity-cli" });
  assert.equal(prefUncapped.profile.provider, "antigravity-cli");
  assert.equal(prefUncapped.profile.model, "gemini-4-neon");
  const prefCapped = roleSpawnProfile("lead", { prefer: "antigravity-cli", caps: ["antigravity-cli"] });
  assert.equal(prefCapped.profile.provider, "claude");
  assert.match(prefCapped.profile.model, /^claude-opus-5-[56]$/);
});

// ---- 2. Role-only specialist spawns: Neon preferred, Gemini capped, pins, Tier A, spend controls ----

test("role-only specialists with explicit Neon-first order respect next eligible model, disabled/unavailable, pins, Tier A independence, and spend controls", () => {
  writeProfiles({
    schemaVersion: 2,
    profiles: [],
    roles: {
      planner: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true },
      implement: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true },
      review: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true },
      "ux-review": { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true },
    },
  });

  // Planner & UX Review with explicit [agy, codex, claude] + Gemini capped -> codex/gpt-6.2-sol (not agy-claude),
  // even when Claude has significantly higher live headroom than Codex.
  for (const role of ["Planner", "Implement", "Review", "UX Review"]) {
    const res = roleSpawnConfig(role, {
      profilesPath: PROFILES_PATH,
      usageList: [
        { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
        { id: "codex", status: "ok", usedPct: 55, remainingPct: 45 },
        { id: "claude", status: "ok", usedPct: 10, remainingPct: 90 },
      ],
    });
    assert.equal(res.spawnCfg.provider, "codex", role);
    assert.equal(res.spawnCfg.model, "gpt-6.2-sol", role);
  }

  // Soft-cap eligibility still applies on explicit chains: soft-capped codex (80% >= 70%) spills to healthy claude (10%).
  const softSpill = roleSpawnConfig("Implement", {
    profilesPath: PROFILES_PATH,
    usageList: [
      { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
      { id: "codex", status: "ok", usedPct: 80, remainingPct: 20 },
      { id: "claude", status: "ok", usedPct: 10, remainingPct: 90 },
    ],
  });
  assert.equal(softSpill.spawnCfg.provider, "claude");

  // Tier A independence preserved: Claude-written Review at tierA-security with Gemini capped -> codex,
  // and if codex is also capped, waits (never falls back to agy-claude or claude).
  const tierACodex = roleSpawnConfig("Review", {
    profilesPath: PROFILES_PATH,
    stakes: "tierA-security",
    writerFamilies: ["claude"],
    usageList: [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }],
  });
  assert.equal(tierACodex.spawnCfg.provider, "codex");
  assert.throws(
    () => roleSpawnConfig("Review", {
      profilesPath: PROFILES_PATH,
      stakes: "tierA-security",
      writerFamilies: ["claude"],
      usageList: [
        { id: "antigravity-cli", status: "exhausted", usedPct: 100 },
        { id: "codex", status: "exhausted", usedPct: 100 },
      ],
    }),
    (err) => err?.code === "REVIEW_WAITS_WRITER_FAMILY" && err?.spawnRefused === true,
  );

  // Explicit Review pin on capped Gemini refuses instead of hopping across families.
  assert.throws(
    () => roleSpawnConfig("Review", {
      profilesPath: PROFILES_PATH,
      override: { provider: "antigravity-cli", model: "gemini-4-neon" },
      usageList: [{ id: "antigravity-cli", status: "exhausted", usedPct: 100 }],
    }),
    (err) => err?.code === "PINNED_REVIEW_CAPPED" && err?.spawnRefused === true,
  );

  // Explicit pin on disabled provider refuses honestly.
  writeProfiles({
    schemaVersion: 2,
    profiles: [],
    providers: { modes: { codex: "off" }, disabled: ["codex"] },
    roles: {
      planner: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true },
    },
  });
  assert.throws(
    () => roleSpawnConfig("Planner", {
      profilesPath: PROFILES_PATH,
      override: { provider: "codex" },
    }),
    (err) => err?.code === "PROVIDER_DISABLED" && err?.spawnRefused === true,
  );

  // Spend controls / studio spawn gate still run before provider walk and refuse unauthorized studio spawn.
  assert.throws(
    () => roleSpawnProfile("Implement", {
      profilesPath: PROFILES_PATH,
      team: "vibesquad",
      lane: "vibesquad",
      callerRole: "worker",
      workId: "missing-work-id",
      homeDir: VS_HOME,
      rootDir: ROOT_DIR,
    }),
    (err) => err?.spawnRefused === true && err?.status === 409,
  );
});

// ---- 3. Mid-job quota failure: role-only specialist (next eligible, disabled skip, all-unavailable, no duplicate work) ----

test("mid-job Gemini quota failure for role-only specialist resumes once on next eligible model, skips disabled, refuses all-unavailable, and prevents duplicate work", async () => {
  async function runMidJob({ id, profile, roles, providers, cappedProviders, emitTwice = false }) {
    writeProfiles({ schemaVersion: 2, profiles: [], ...(providers ? { providers } : {}), roles });
    writeFileSync(CAPS_PATH, JSON.stringify({ capped: {} }));
    const agents = new Map();
    const created = [];
    const labels = {
      team: "vibesquad",
      lane: "vibesquad",
      role: "worker",
      profile,
      job: id,
      ord: "1",
      stakes: "normal",
      "vs.parent": "rn-lead1",
      provider: "antigravity-cli",
      model: "gemini-4-neon",
    };
    agents.set(id, { id, title: id, cwd: LINKED_WT, provider: "antigravity-cli", model: "gemini-4-neon", status: "idle", labels, archivedAt: null });
    const backend = {
      async getAgent(aid) { const a = agents.get(aid); return { ...a, labels: { ...a.labels } }; },
      async fetchAgentTimeline() { return { entries: MIDRUN_TIMELINE.map((r, i) => ({ ...r, seqStart: i + 1, seqEnd: i + 1 })) }; },
      async listAgents(opts) { return [...agents.values()].filter((a) => opts?.filter?.includeArchived || !a.archivedAt); },
      async createAgent({ config, cwd: spawnCwd, prompt, labels: l }) {
        const nid = `rn-next-${id}-${created.length + 1}`;
        const a = { id: nid, cwd: spawnCwd ?? config.cwd, provider: config.provider, model: config.model, status: "running", labels: { ...l }, archivedAt: null };
        agents.set(nid, a);
        created.push({ ...a, prompt });
        return a;
      },
      async sendAgentPrompt() { return { queued: false }; },
      async archiveAgent(aid) { const a = agents.get(aid); if (a) a.archivedAt = new Date().toISOString(); },
      async updateAgent(aid, { labels: l } = {}) { const a = agents.get(aid); if (a && l) a.labels = { ...a.labels, ...l }; },
      async cancelAgent() {},
      async deleteHeartbeat() {},
    };
    const host = await createRunnerHookHost(backend, { startWatcher: false, deps: { cappedProviders, retryBaseMs: 30, watchSets: false }, pollMs: 20 });
    try {
      const a = await backend.getAgent(id);
      await host.emit("agent.upstream_exit", { agent: a, error: GEMINI_QUOTA, ts: Date.now(), quota: true });
      if (emitTwice) {
        // Replay both with stale snapshot and updated snapshot to ensure zero duplicate spawns.
        await host.emit("agent.upstream_exit", { agent: a, error: GEMINI_QUOTA, ts: Date.now(), quota: true });
        await host.emit("agent.upstream_exit", { agent: await backend.getAgent(id), error: GEMINI_QUOTA, ts: Date.now(), quota: true });
      }
    } finally {
      host.dispose();
    }
    return { agents, created };
  }

  // Case A: Planner with [antigravity-cli, codex, claude] -> resumes once on codex/gpt-6.2-sol even when exit fires multiple times.
  const a = await runMidJob({
    id: "rn-hub91-planner",
    profile: "Planner",
    roles: { planner: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true } },
    cappedProviders: ["antigravity-cli"],
    emitTwice: true,
  });
  assert.equal(a.created.length, 1, "no duplicate successor on repeated quota exit");
  assert.equal(a.created[0].provider, "codex");
  assert.equal(a.created[0].model, "gpt-6.2-sol");
  assert.equal(a.created[0].cwd, LINKED_WT);
  assert.equal(a.created[0].labels[RESPAWN_OF_LABEL], "rn-hub91-planner");
  assert.equal(a.created[0].labels[RESUME_MODE_LABEL], "midrun");
  assert.equal(a.agents.get("rn-hub91-planner").labels[RESPAWNED_AS_LABEL], a.created[0].id);

  // Case B: Implement with codex disabled -> skips codex, resumes on claude.
  const b = await runMidJob({
    id: "rn-hub91-impl-disabled",
    profile: "Implement",
    roles: { implement: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true } },
    providers: { modes: { codex: "off" }, disabled: ["codex"] },
    cappedProviders: ["antigravity-cli"],
  });
  assert.equal(b.created.length, 1);
  assert.equal(spawnFamily(b.created[0].provider, b.created[0].model), "claude");

  // Case C: Honest all-unavailable -> all remaining alternates capped/disabled -> 0 created, reason=no-alternate.
  const c = await runMidJob({
    id: "rn-hub91-impl-all-unavail",
    profile: "Implement",
    roles: { implement: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true } },
    providers: { modes: { codex: "off" }, disabled: ["codex"] },
    cappedProviders: ["antigravity-cli", "claude"],
  });
  assert.equal(c.created.length, 0);
  const metric = teamLog().filter((e) => e.type === "metric" && e.text.includes("agent=rn-hub91-impl-all-unavail")).at(-1);
  assert.match(metric?.text ?? "", /reason=no-alternate/);
});

// ---- 4. Mid-job quota failure: role-only lead capped handoff (next eligible, disabled skip, no duplicate work) ----

test("mid-job Gemini quota failure for role-only lead hands off once to next eligible provider without duplicate successors", async (t) => {
  resetLeadHandoffState();
  t.after(() => resetLeadHandoffState());
  writeProfiles({
    schemaVersion: 2,
    profiles: [],
    roles: {
      lead: { providers: ["antigravity-cli", "codex", "claude"], providersExplicit: true },
    },
  });

  const leadId = "rn-lead-neon";
  const agents = new Map();
  const created = [];
  const lead = {
    id: leadId,
    title: "Hub1",
    cwd: MAIN_REPO,
    provider: "antigravity-cli",
    model: "gemini-4-neon",
    status: "idle",
    archivedAt: null,
    labels: {
      team: "vibesquad",
      lane: "vibesquad",
      role: "lead",
      ord: "1",
      profile: "lead",
      provider: "antigravity-cli",
      model: "gemini-4-neon",
    },
  };
  agents.set(leadId, lead);

  assert.equal(
    leadProviderCapped(lead, { cappedProviders: ["antigravity-cli"], ignoreDiskCaps: true }, PROFILES_PATH).capped,
    true,
  );

  const coord = createLeadHandoffCoordinator({
    rootDir: ROOT_DIR,
    baseHome: VS_HOME,
    profilesPath: PROFILES_PATH,
    cappedProviders: ["antigravity-cli"],
    cappedProvidersPath: CAPS_PATH,
    usageProviders: () => [],
    setLabels: async (id, labels) => { const a = agents.get(id); if (a) a.labels = { ...a.labels, ...labels }; },
    clearLabelsIf: async (id, { labels, ifLabels }) => {
      const a = agents.get(id);
      if (!a) return { applied: false };
      for (const [k, allowed] of Object.entries(ifLabels ?? {})) {
        if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
      }
      a.labels = { ...(a.labels ?? {}), ...labels };
      return { applied: true };
    },
    sendMessage: async () => {},
    createAgent: async (p) => {
      const nid = `rn-lead-next-${created.length + 1}`;
      const a = { id: nid, cwd: p.cwd ?? p.config?.cwd, provider: p.config?.provider, model: p.config?.model, status: "running", labels: { ...p.labels }, archivedAt: null };
      agents.set(nid, a);
      created.push(a);
      return a;
    },
    listAgents: async () => [...agents.values()].map((a) => ({ ...a, labels: { ...a.labels } })),
    getAgent: async (id) => { const a = agents.get(id); return a ? { ...a, labels: { ...a.labels } } : null; },
    deleteHeartbeat: async () => {},
  });

  // Evaluate twice concurrently: must spawn exactly one successor (codex/gpt-6.2-sol), no duplicate work.
  const [r1, r2] = await Promise.all([
    coord.evaluateLead(agents.get(leadId), { usedTokens: LEAD_FLAG_DEFAULT + 5 }),
    coord.evaluateLead(agents.get(leadId), { usedTokens: LEAD_FLAG_DEFAULT + 5 }),
  ]);
  assert.equal(created.length, 1, "concurrent capped lead evaluations spawn at most one successor");
  assert.equal(created[0].provider, "codex");
  assert.equal(created[0].model, "gpt-6.2-sol");
  assert.ok(r1.triggered || r2.triggered);
  assert.ok(!(r1.triggered && r2.triggered), "only one evaluation triggers the handoff");
});
