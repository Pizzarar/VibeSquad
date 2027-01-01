// Early lead quota-exit handoff (< flagTokens) across lead-handoff.mjs and token-watch.mjs:
// - genuinely capped lead on an actual quota exit resumes ONCE on the next eligible role rung, even early in One Chat
// - preserves the One Chat conversation (same handoffMountKey, vs.handoff-from link) and ordinary compaction
// - avoids idle handoffs (capped below flagTokens with no quota exit) and duplicates (concurrent / repeated events)
// - handles all-capped cleanly (no successor, un-stamped, cooldown respected) and uncapped / soft-quota / mismatched exits
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CAPPED_HANDOFF_LABEL,
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  createLeadHandoffCoordinator,
  resetLeadHandoffState,
} from "../server/lead-handoff.mjs";
import { seedDefaultPack } from "../server/vibesquad-api.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { quotaBoundaryState } from "../server/provider-failover.mjs";
import { handoffMountKey, handoffPredecessorIdOf } from "../src/oneChatHandoff.ts";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const EARLY_TOKENS = 4_500;
const tick = () => new Promise((r) => setTimeout(r, 35));

const casLabelsOn = (agentOf) => async (id, { labels, ifLabels }) => {
  const a = agentOf(id);
  if (!a) throw new Error(`no such agent ${id}`);
  for (const [k, allowed] of Object.entries(ifLabels)) {
    if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
  }
  a.labels = { ...(a.labels ?? {}), ...labels };
  return { applied: true };
};

function makeHarness(t, { oneChat = true, extraDeps = {}, createDelayMs = 0 } = {}) {
  resetLeadHandoffState();
  t.after(() => resetLeadHandoffState());
  const dir = mkdtempSync(join(tmpdir(), "vs-hub91-low-quota-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  const capsPath = join(vsHome, "capped-providers.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "docs", "PLAN_LEAD_HANDOFF.md"), "# Plan Lead Handoff\n", "utf8");
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify({
      teams: [{
        id: "vibesquad",
        name: "VibeSquad",
        lanes: [{ id: "vibesquad", name: "VibeSquad", ...(oneChat ? { controller: "one-chat" } : {}) }],
        paths: ["VibeSquad"],
      }],
    }),
    "utf8",
  );
  seedDefaultPack(profilesPath);
  writeFileSync(capsPath, JSON.stringify({ capped: {} }), "utf8");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevCaps = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  const prevProfiles = process.env.VIBESQUAD_PROFILES_PATH;
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = capsPath;
  process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevCaps === undefined) delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH; else process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = prevCaps;
    if (prevProfiles === undefined) delete process.env.VIBESQUAD_PROFILES_PATH; else process.env.VIBESQUAD_PROFILES_PATH = prevProfiles;
    rmSync(dir, { recursive: true, force: true });
  });

  const agents = new Map();
  const created = [];
  const compactCalls = [];
  const messages = [];

  const makeCoordinator = (more = {}) => createLeadHandoffCoordinator({
    rootDir: dir,
    baseHome: vsHome,
    profilesPath,
    usageProviders: () => [],
    cappedProvidersPath: capsPath,
    compactStep: async (lead, opts) => {
      compactCalls.push({ id: lead.id, opts });
      return { outcome: "ok", before: opts.cap, after: 40_000 };
    },
    getThresholds: () => ({
      flagTokens: LEAD_FLAG_DEFAULT,
      autoHandoffTokens: LEAD_AUTO_HANDOFF_DEFAULT,
      hardCapTokens: LEAD_HARD_CAP_DEFAULT,
    }),
    setLabels: async (id, labels) => {
      const a = agents.get(id);
      if (a) a.labels = { ...a.labels, ...labels };
    },
    clearLabelsIf: casLabelsOn((id) => agents.get(id)),
    sendMessage: async (id, text) => { messages.push({ id, text }); },
    createAgent: async (p) => {
      if (createDelayMs > 0) await new Promise((r) => setTimeout(r, createDelayMs));
      const id = `rn-succ-${created.length}`;
      created.push({ id, ...p });
      agents.set(id, {
        id,
        provider: p.config?.provider,
        model: p.config?.model,
        title: p.title,
        status: "idle",
        cwd: dir,
        labels: { ...p.labels },
      });
      return { id, provider: p.config?.provider, model: p.config?.model, labels: p.labels, status: "idle" };
    },
    listAgents: async () => [...agents.values()],
    listRosterAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
    ...extraDeps,
    ...more,
  });

  const addLead = (id, { provider = "claude", model = "claude-opus-5-5", status = "error", labels = {} } = {}) => {
    const a = {
      id,
      provider,
      model,
      title: "★ VIBESQUAD ord1",
      status,
      cwd: dir,
      lastUsage: { contextWindowUsedTokens: EARLY_TOKENS, inputTokens: EARLY_TOKENS },
      labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1", profile: "lead", ...labels },
    };
    agents.set(id, a);
    return a;
  };

  return { dir, vsHome, profilesPath, capsPath, agents, created, compactCalls, messages, makeCoordinator, addLead };
}

test("early quota exit before flagTokens in One Chat resumes once on next eligible role rung without changing conversation", async (t) => {
  const h = makeHarness(t, { oneChat: true, extraDeps: { cappedProviders: ["claude"] } });
  const coordinator = h.makeCoordinator();
  const lead = h.addLead("rn-lead-early");

  // Idle evaluation below flagTokens with no quota exit MUST NOT hand off.
  const idle = await coordinator.evaluateLead(lead, { usedTokens: EARLY_TOKENS });
  assert.equal(idle.stage, "none");
  assert.equal(idle.triggered, false);
  assert.equal(h.created.length, 0, "idle lead below flagTokens must not hand off");

  // Actual quota exit below flagTokens resumes once on the next eligible role rung.
  const qe = quotaBoundaryState(lead);
  const res = await coordinator.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe });
  assert.equal(res.stage, "capped");
  assert.equal(res.triggered, true);
  assert.equal(h.created.length, 1);
  assert.deepEqual(h.compactCalls, [], "no compaction attempted on capped provider");

  const succ = h.agents.get(h.created[0].id);
  assert.notEqual(succ.provider, "claude", "moved off capped claude to next eligible role rung");
  assert.equal(succ.labels["vs.handoff-trigger"], "capped");
  assert.equal(handoffPredecessorIdOf(succ), lead.id, "linked to predecessor for One Chat continuity");
  assert.equal(handoffMountKey(succ), handoffMountKey(lead), "same One Chat conversation mount key");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_HANDOFF_LABEL], "1");
  assert.equal(h.agents.get(lead.id).labels["handoff-flagged"], undefined, "below flagTokens does not stamp handoff-flagged");

  // Repeat quota exit or follow-up evaluation must not spawn a duplicate successor.
  const again = await coordinator.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe });
  assert.equal(again.stage, "capped");
  assert.equal(again.triggered, false);
  assert.equal(again.successorId, succ.id);
  assert.equal(h.created.length, 1, "no duplicate successor");
});

test("concurrent early quota exits (same and independent coordinators) spawn exactly one successor", async (t) => {
  for (const sharedSlots of [true, false]) {
    await t.test(`sharedSlots=${sharedSlots}`, async (st) => {
      const h = makeHarness(st, { oneChat: true, extraDeps: { cappedProviders: ["claude"], sharedSlots }, createDelayMs: 25 });
      const c1 = h.makeCoordinator();
      const c2 = h.makeCoordinator();
      const lead = h.addLead("rn-lead-race");
      const qe = quotaBoundaryState(lead);

      const [r1, r2, r3] = await Promise.all([
        c1.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe }),
        c1.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe }),
        c2.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe }),
      ]);
      const triggered = [r1, r2, r3].filter((r) => r.triggered === true);
      assert.equal(triggered.length, 1, "exactly one concurrent evaluation triggers handoff");
      assert.equal(h.created.length, 1, "exactly one successor created");
      assert.equal(h.created[0].labels["vs.handoff-trigger"], "capped");
    });
  }
});

test("all lead providers capped on early quota exit refuses cleanly without successor, leftover stamp, or thrash", async (t) => {
  const allCapped = ["claude", "codex", "antigravity-cli", "agy-claude", "opencode", "opencode-go", "grok", "grok-sub"];
  const h = makeHarness(t, { oneChat: true, extraDeps: { cappedProviders: allCapped } });
  const coordinator = h.makeCoordinator();
  const lead = h.addLead("rn-lead-all-capped");
  const qe = quotaBoundaryState(lead);

  const first = await coordinator.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe });
  assert.equal(first.stage, "none");
  assert.equal(first.triggered, false);
  assert.equal(h.created.length, 0, "no successor when every lead provider is capped");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_HANDOFF_LABEL], "", "failed capped spawn un-stamps cleanly");
  assert.equal(h.agents.get(lead.id).labels["handoff-flagged"], undefined);
  assert.deepEqual(h.compactCalls, []);

  // Immediate repeat within CAPPED_RETRY_MS respects cooldown and spawns nothing.
  const second = await coordinator.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe });
  assert.equal(second.stage, "none");
  assert.equal(second.triggered, false);
  assert.equal(h.created.length, 0);
});

test("uncapped lead (or soft-quota / mismatched quotaExhausted) does not hand off early and keeps ordinary compaction at flagTokens", async (t) => {
  // 1) Completely uncapped provider on early quotaExit -> no handoff.
  const h = makeHarness(t, { oneChat: true, extraDeps: { cappedProviders: [] } });
  const coordinator = h.makeCoordinator();
  const lead = h.addLead("rn-lead-uncapped");
  const early = await coordinator.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: quotaBoundaryState(lead) });
  assert.equal(early.stage, "none");
  assert.equal(early.triggered, false);
  assert.equal(h.created.length, 0);
  assert.equal(h.agents.get(lead.id).labels[CAPPED_HANDOFF_LABEL], undefined);

  // 2) Soft-quota only (under hard line) -> not genuinely capped, no early handoff.
  const hSoft = makeHarness(t, { oneChat: true, extraDeps: { cappedProviders: [], usageProviders: () => [{ id: "claude", status: "ok", usedPct: 85 }] } });
  const softLead = hSoft.addLead("rn-lead-soft");
  const softRes = await hSoft.makeCoordinator().evaluateLead(softLead, { usedTokens: EARLY_TOKENS, quotaExit: true });
  assert.equal(softRes.stage, "none");
  assert.equal(softRes.triggered, false);
  assert.equal(hSoft.created.length, 0);

  // 3) Mismatched quotaExhausted pool/agentId on a capped lead below flagTokens -> ignored (no spurious handoff).
  const hMis = makeHarness(t, { oneChat: true, extraDeps: { cappedProviders: ["claude"] } });
  const misLead = hMis.addLead("rn-lead-mis");
  const misRes = await hMis.makeCoordinator().evaluateLead(misLead, {
    usedTokens: EARLY_TOKENS,
    quotaExhausted: { kind: "confirmed-quota-exhausted", agentId: misLead.id, pool: "codex", family: "codex" },
  });
  assert.equal(misRes.stage, "none");
  assert.equal(hMis.created.length, 0);

  // 4) Ordinary compaction at flagTokens is preserved for uncapped leads.
  const idleLead = h.addLead("rn-lead-uncapped-idle", { status: "idle" });
  const atFlag = await coordinator.evaluateLead(idleLead, { usedTokens: LEAD_FLAG_DEFAULT + 10 });
  assert.equal(atFlag.stage, "compact");
  assert.equal(atFlag.triggered, true);
  assert.equal(h.compactCalls.length, 1);
  assert.equal(h.created.length, 0);
});

test("token-watch coalesces back-to-back agent + failed quota turn_ended (even when closed) and resumes once without duplicates", async (t) => {
  for (const exitStatus of ["error", "closed"]) {
    await t.test(`exitStatus=${exitStatus}`, async (st) => {
      const h = makeHarness(st, { oneChat: true });
      writeFileSync(h.capsPath, JSON.stringify({ capped: { claude: { reason: "limit hit", updatedAt: new Date().toISOString() } } }), "utf8");
      const lead = h.addLead(`rn-lead-tw-${exitStatus}`, { status: exitStatus });

      const snapshot = (a) => ({ wakeVersion: 1, wakeOrigins: [], ...a, labels: { ...(a?.labels ?? {}) } });
      const listeners = new Set();
      const runner = {
        subscribeEvents(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        emit(ev) {
          if (ev.agent) ev = { ...ev, agent: snapshot(ev.agent) };
          for (const fn of listeners) fn(ev);
        },
        async fetchAgent(id) {
          const a = h.agents.get(id);
          return a ? { agent: snapshot(a) } : null;
        },
        async listAgents() { return [...h.agents.values()].map(snapshot); },
        async updateAgent(id, { labels } = {}) {
          const a = h.agents.get(id);
          if (a && labels) a.labels = { ...a.labels, ...labels };
        },
        async updateLabelsIf(id, op) { return casLabelsOn((aid) => h.agents.get(aid))(id, op); },
        async createAgent(p) {
          const id = `rn-tw-succ-${h.created.length}`;
          h.created.push({ id, ...p });
          const next = {
            id,
            provider: p.config?.provider,
            model: p.config?.model,
            title: p.config?.title,
            status: "idle",
            cwd: h.dir,
            labels: { ...p.labels },
          };
          h.agents.set(id, next);
          return next;
        },
        async sendAgentPrompt(id, text) { h.messages.push({ id, text }); return { ok: true }; },
        async deleteHeartbeat() {},
      };

      const w = startTokenWatcher({
        runner,
        rootDir: h.dir,
        baseHome: h.vsHome,
        profilesPath: h.profilesPath,
        readEvents: () => [],
      });
      st.after(() => w.stop());

      // First: an idle agent upsert below flagTokens (no quota turn_ended) -> MUST NOT hand off.
      runner.emit({ kind: "agent", agent: { ...lead, status: "idle" } });
      await tick();
      assert.equal(h.created.length, 0, "idle capped lead below flagTokens must not hand off");

      // Now simulate RunnerBackend emitting agent upsert + failed quota turn_ended + duplicate turn_ended synchronously.
      const qe = quotaBoundaryState(lead);
      runner.emit({ kind: "agent", agent: { ...lead, status: exitStatus } });
      runner.emit({
        kind: "turn_ended",
        agentId: lead.id,
        agent: { ...lead, status: exitStatus },
        outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: qe } },
      });
      runner.emit({
        kind: "turn_ended",
        agentId: lead.id,
        agent: { ...lead, status: exitStatus },
        outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: qe } },
      });

      await tick();
      await tick();
      assert.equal(h.created.length, 1, "exactly one successor spawned across back-to-back agent + duplicate quota turn_ended");
      const succ = h.agents.get(h.created[0].id);
      assert.notEqual(succ.provider, "claude");
      assert.equal(succ.labels["vs.handoff-trigger"], "capped");
      assert.equal(handoffPredecessorIdOf(succ), lead.id);
      assert.equal(handoffMountKey(succ), handoffMountKey(lead));
    });
  }
});
