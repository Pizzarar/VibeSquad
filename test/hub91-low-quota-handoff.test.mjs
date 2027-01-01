// Early lead quota-exit handoff (< flagTokens) across lead-handoff.mjs and token-watch.mjs:
// - genuinely capped lead on an actual quota exit resumes ONCE on the next eligible role rung, even early in One Chat
// - preserves the One Chat conversation (same handoffMountKey, vs.handoff-from link) and ordinary compaction
// - avoids idle handoffs (capped below flagTokens with no quota exit) and duplicates (concurrent / repeated events)
// - handles all-capped cleanly (no successor, un-stamped, cooldown respected) and uncapped / soft-quota / mismatched exits
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CAPPED_HANDOFF_AT_LABEL,
  CAPPED_HANDOFF_LABEL,
  CAPPED_RETRY_AT_LABEL,
  CAPPED_RETRY_COUNT_LABEL,
  CAPPED_RETRY_MAX_ATTEMPTS,
  CAPPED_RETRY_MS,
  CAPPED_RETRY_NEXT_LABEL,
  CAPPED_RETRY_RESET_BUFFER_MS,
  CAPPED_RETRY_SLOW_MS,
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  createLeadHandoffCoordinator,
  getHandoffPacketPath,
  isAllCappedSpawnError,
  isRunnerTransportError,
  resetLeadHandoffState,
} from "../server/lead-handoff.mjs";
import { OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { seedDefaultPack } from "../server/vibesquad-api.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { quotaBoundaryState } from "../server/provider-failover.mjs";
import { handoffMountKey, handoffPredecessorIdOf } from "../src/oneChatHandoff.ts";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const EARLY_TOKENS = 4_500;
const ALL_CAPPED = ["claude", "codex", "antigravity-cli", "agy-claude", "opencode", "opencode-go", "grok", "grok-sub"];
const tick = () => new Promise((r) => setTimeout(r, 35));
const flush = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
};
const waitUntil = async (pred, maxRealMs = 2_000) => {
  const start = performance.now();
  while (!pred() && performance.now() - start < maxRealMs) {
    await new Promise((r) => setImmediate(r));
  }
  await flush();
};

function makeCapsFile(providers, nowMs = Date.now()) {
  const capped = {};
  const ts = new Date(nowMs).toISOString();
  for (const p of providers) capped[p] = { reason: "limit hit", updatedAt: ts };
  return JSON.stringify({ capped });
}

function makeMockRunner(h) {
  const snapshot = (a) => ({ wakeVersion: 1, wakeOrigins: [], ...a, labels: { ...(a?.labels ?? {}) } });
  const listeners = new Set();
  return {
    subscribeEvents(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    emit(ev) {
      if (ev.agent) ev = { ...ev, agent: snapshot(ev.agent) };
      if (Array.isArray(ev.agents)) ev = { ...ev, agents: ev.agents.map(snapshot) };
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
}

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

test("all lead providers capped on early quota exit retains durable recovery intent, respects cooldown, and shifts to bounded slow fallback after fast budget", async (t) => {
  let fakeNow = Date.parse("2027-01-01T05:00:00.000Z");
  const h = makeHarness(t, {
    oneChat: true,
    extraDeps: { cappedProviders: ALL_CAPPED, now: () => fakeNow, cappedRetryMaxAttempts: 3 },
  });
  const coordinator = h.makeCoordinator();
  const lead = h.addLead("rn-lead-all-capped");
  const qe = quotaBoundaryState(lead);

  const first = await coordinator.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe });
  assert.equal(first.stage, "capped-retry");
  assert.equal(first.triggered, false);
  assert.equal(first.cappedRetryPending, true);
  assert.equal(first.recheckInMs, CAPPED_RETRY_MS);
  assert.equal(first.retryAttempt, 1);
  assert.equal(h.created.length, 0, "no successor when every lead provider is capped");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_HANDOFF_LABEL], "", "failed capped spawn un-stamps cleanly");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], new Date(fakeNow).toISOString(), "durable retry timestamp retained");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "1");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], new Date(fakeNow + CAPPED_RETRY_MS).toISOString());
  assert.equal(h.agents.get(lead.id).labels["handoff-flagged"], undefined);
  assert.deepEqual(h.compactCalls, []);

  // Immediate repeat within CAPPED_RETRY_MS respects cooldown, spawns nothing, and reports remaining window.
  fakeNow += 60_000;
  const second = await coordinator.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe });
  assert.equal(second.stage, "capped-retry");
  assert.equal(second.triggered, false);
  assert.equal(second.cappedRetryPending, true);
  assert.equal(second.recheckInMs, CAPPED_RETRY_MS - 60_000);
  assert.equal(h.created.length, 0);

  // After cooldown (attempt 2, no new quota event): still all capped -> increments count and re-arms fast cooldown.
  fakeNow += CAPPED_RETRY_MS;
  const third = await coordinator.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS });
  assert.equal(third.stage, "capped-retry");
  assert.equal(third.cappedRetryPending, true);
  assert.equal(third.recheckInMs, CAPPED_RETRY_MS);
  assert.equal(third.retryAttempt, 2);
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "2");

  // After next cooldown (attempt 3 == fast retry budget): NEVER drops durable recovery; shifts to bounded slow fallback.
  fakeNow += CAPPED_RETRY_MS;
  const fourth = await coordinator.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS });
  assert.equal(fourth.stage, "capped-retry");
  assert.equal(fourth.cappedRetryExhausted, undefined);
  assert.equal(fourth.cappedRetryPending, true);
  assert.equal(fourth.cappedRetrySlow, true);
  assert.equal(fourth.recheckInMs, CAPPED_RETRY_SLOW_MS);
  assert.equal(fourth.retryAttempt, 3);
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], new Date(fakeNow).toISOString());
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "3");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], new Date(fakeNow + CAPPED_RETRY_SLOW_MS).toISOString());
  assert.equal(h.created.length, 0);

  // Within slow cooldown (e.g. 20m later): respects slow fallback window without re-attempting.
  fakeNow += 20 * 60 * 1000;
  const fifth = await coordinator.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS });
  assert.equal(fifth.stage, "capped-retry");
  assert.equal(fifth.cappedRetryPending, true);
  assert.equal(fifth.cappedRetrySlow, true);
  assert.equal(fifth.recheckInMs, CAPPED_RETRY_SLOW_MS - 20 * 60 * 1000);
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "3");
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

test("L1: intentionally closed lead with orphan handoff-capped stamp alone is never revived, nor retired/archived/superseded leads", async (t) => {
  const h = makeHarness(t, { oneChat: true, extraDeps: { cappedProviders: ["claude"] } });
  const coordinator = h.makeCoordinator();

  // 1) Intentionally closed lead carrying an orphan handoff-capped=1 stamp (expired claim timestamp, no retry intent).
  const orphanClosed = h.addLead("rn-lead-closed-orphan", {
    status: "closed",
    labels: {
      [CAPPED_HANDOFF_LABEL]: "1",
      [CAPPED_HANDOFF_AT_LABEL]: new Date(Date.now() - CAPPED_RETRY_MS - 60_000).toISOString(),
    },
  });
  const orphanRes = await coordinator.evaluateLead(orphanClosed, { usedTokens: LEAD_FLAG_DEFAULT + 5_000 });
  assert.equal(orphanRes.stage, "retired");
  assert.equal(orphanRes.triggered, false);
  assert.equal(h.created.length, 0, "closed lead with orphan handoff-capped stamp alone must never be revived");

  // Also verify token-watch ignores it on agent upsert, roster replay, and when its dead successor is removed.
  writeFileSync(h.capsPath, makeCapsFile(["claude"]), "utf8");
  const runner = makeMockRunner(h);
  const w = startTokenWatcher({
    runner,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
  });
  t.after(() => w.stop());
  const deadSucc = {
    id: "rn-dead-succ",
    provider: "codex",
    model: "gpt-6.3-astra",
    status: "closed",
    cwd: h.dir,
    labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "2", "vs.handoff-from": orphanClosed.id },
  };
  h.agents.set(deadSucc.id, deadSucc);
  runner.emit({ kind: "roster", agents: [orphanClosed, deadSucc] });
  runner.emit({ kind: "agent", agent: orphanClosed });
  runner.emit({ kind: "remove", agentId: deadSucc.id });
  await tick();
  assert.equal(h.created.length, 0, "token-watch must not revive intentionally closed lead with orphan stamp");

  // 2) Retired role or archivedAt even when carrying durable retry intent -> never revived.
  const retryLabels = {
    [CAPPED_RETRY_AT_LABEL]: new Date(Date.now() - CAPPED_RETRY_MS - 1_000).toISOString(),
    [CAPPED_RETRY_COUNT_LABEL]: "1",
  };
  const retiredLead = h.addLead("rn-lead-retired-retry", { status: "error", labels: { role: "former-lead", ...retryLabels } });
  const retiredRes = await coordinator.evaluateLead(retiredLead, { usedTokens: EARLY_TOKENS });
  assert.equal(retiredRes.stage, "retired");
  assert.equal(retiredRes.triggered, false);

  const archivedLead = h.addLead("rn-lead-archived-retry", { status: "closed", labels: retryLabels });
  archivedLead.archivedAt = new Date().toISOString();
  const archivedRes = await coordinator.evaluateLead(archivedLead, { usedTokens: EARLY_TOKENS });
  assert.equal(archivedRes.stage, "retired");
  assert.equal(archivedRes.triggered, false);

  // 3) Superseded lead (another live lead already owns the lane) -> never revived and clears durable retry intent.
  const supersededLead = h.addLead("rn-lead-superseded", { status: "closed", labels: retryLabels });
  const replacementLead = h.addLead("rn-lead-replacement", { provider: "codex", model: "gpt-6.3-astra", status: "idle", labels: { ord: "2" } });
  const supRes = await coordinator.evaluateLead(supersededLead, { usedTokens: EARLY_TOKENS });
  assert.equal(supRes.triggered, false);
  assert.equal(supRes.supersededBy, replacementLead.id);
  assert.equal(h.agents.get(supersededLead.id).labels[CAPPED_RETRY_AT_LABEL], "", "superseded lead clears durable retry intent");
  assert.equal(h.created.length, 0);
});

test("L3: quota-closed and error leads at or above hardCapTokens hand off on quota exit and recover after all-capped cooldown", async (t) => {
  for (const exitStatus of ["closed", "error"]) {
    await t.test(`exitStatus=${exitStatus}`, async (st) => {
      // Immediate handoff when another route is free at >= hardCapTokens.
      const hImmediate = makeHarness(st, { oneChat: true, extraDeps: { cappedProviders: ["claude"] } });
      const leadImm = hImmediate.addLead(`rn-lead-hc-imm-${exitStatus}`, { status: exitStatus });
      leadImm.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 15_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 15_000 };
      const resImm = await hImmediate.makeCoordinator().evaluateLead(leadImm, {
        usedTokens: LEAD_HARD_CAP_DEFAULT + 15_000,
        quotaExit: true,
        quotaExhausted: quotaBoundaryState(leadImm),
      });
      assert.equal(resImm.stage, "capped");
      assert.equal(resImm.triggered, true);
      assert.equal(hImmediate.created.length, 1);
      assert.notEqual(hImmediate.agents.get(hImmediate.created[0].id).provider, "claude");

      // All capped at >= hardCapTokens -> retains durable retry intent, then recovers after cooldown when a route clears.
      let fakeNow = Date.parse("2027-01-01T06:00:00.000Z");
      const hRetry = makeHarness(st, { oneChat: true, extraDeps: { now: () => fakeNow } });
      writeFileSync(hRetry.capsPath, makeCapsFile(ALL_CAPPED, fakeNow), "utf8");
      const lead = hRetry.addLead(`rn-lead-hc-retry-${exitStatus}`, { status: exitStatus });
      lead.lastUsage = { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 20_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 20_000 };
      const coord = hRetry.makeCoordinator();

      const first = await coord.evaluateLead(lead, {
        usedTokens: LEAD_HARD_CAP_DEFAULT + 20_000,
        quotaExit: true,
        quotaExhausted: quotaBoundaryState(lead),
      });
      assert.equal(first.stage, "capped-retry");
      assert.equal(first.cappedRetryPending, true);
      assert.equal(hRetry.created.length, 0);
      assert.equal(hRetry.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], new Date(fakeNow).toISOString());

      // One route clears and cooldown elapses -> hands off without a new quota event.
      writeFileSync(hRetry.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== "codex"), fakeNow), "utf8");
      fakeNow += CAPPED_RETRY_MS + 1_000;
      const recovered = await coord.evaluateLead(hRetry.agents.get(lead.id), { usedTokens: LEAD_HARD_CAP_DEFAULT + 20_000 });
      assert.equal(recovered.stage, "capped");
      assert.equal(recovered.triggered, true);
      assert.equal(hRetry.created.length, 1);
      const succ = hRetry.agents.get(hRetry.created[0].id);
      assert.equal(succ.provider, "codex");
      assert.equal(handoffPredecessorIdOf(succ), lead.id);
      assert.equal(handoffMountKey(succ), handoffMountKey(lead));
      assert.equal(hRetry.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "");
    });
  }
});

test("M1 fake-clock: token-watch automatically retries after all-capped cooldown when one route clears (error, closed, and >= hardCapTokens)", async (t) => {
  const cases = [
    { name: "error-early", status: "error", tokens: EARLY_TOKENS },
    { name: "closed-early", status: "closed", tokens: EARLY_TOKENS },
    { name: "closed-hardCap", status: "closed", tokens: LEAD_HARD_CAP_DEFAULT + 12_000 },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async (st) => {
      st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T07:00:00.000Z") });
      const h = makeHarness(st, { oneChat: true });
      writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
      const lead = h.addLead(`rn-lead-fc-${tc.name}`, { status: tc.status });
      lead.lastUsage = { contextWindowUsedTokens: tc.tokens, inputTokens: tc.tokens };
      const runner = makeMockRunner(h);

      const w = startTokenWatcher({
        runner,
        rootDir: h.dir,
        baseHome: h.vsHome,
        profilesPath: h.profilesPath,
        readEvents: () => [],
      });
      st.after(() => w.stop());

      // Verified quota failure with all routes capped -> no successor, durable retry intent saved.
      const qe = quotaBoundaryState(lead);
      runner.emit({
        kind: "turn_ended",
        agentId: lead.id,
        agent: lead,
        outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: qe } },
      });
      await waitUntil(() => Boolean(h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL]));
      assert.equal(h.created.length, 0);
      assert.ok(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "durable retry timestamp persisted");
      assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "1");

      // Just before cooldown expires -> still no retry.
      st.mock.timers.tick(CAPPED_RETRY_MS - 1_000);
      await flush();
      assert.equal(h.created.length, 0);

      // One route clears (NO new quota event, NO agent upsert, NO owner action).
      writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== "codex"), Date.now()), "utf8");

      // Advance past cooldown -> token-watch timer automatically re-evaluates and spawns exactly one successor.
      st.mock.timers.tick(2_000);
      await waitUntil(() => h.created.length >= 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
      assert.equal(h.created.length, 1, "automatic retry spawned exactly one successor after cooldown");
      const succ = h.agents.get(h.created[0].id);
      assert.equal(succ.provider, "codex");
      assert.equal(succ.labels["vs.handoff-trigger"], "capped");
      assert.equal(handoffPredecessorIdOf(succ), lead.id);
      assert.equal(handoffMountKey(succ), handoffMountKey(lead));
      assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "", "durable retry cleared after recovery");

      // Further clock advancement never spawns duplicates.
      st.mock.timers.tick(CAPPED_RETRY_MS * 2);
      await flush();
      assert.equal(h.created.length, 1);
    });
  }
});

test("M1 fake-clock: restart and concurrent watchers recover exactly once after cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T08:00:00.000Z") });
  const h = makeHarness(t, { oneChat: true });
  writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
  const lead = h.addLead("rn-lead-restart", { status: "closed" });
  const runner1 = makeMockRunner(h);

  // Watcher 1 records the verified quota failure while all routes are capped.
  const w1 = startTokenWatcher({
    runner: runner1,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
  });
  runner1.emit({
    kind: "turn_ended",
    agentId: lead.id,
    agent: lead,
    outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
  });
  await waitUntil(() => Boolean(h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL]));
  assert.equal(h.created.length, 0);
  assert.ok(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL]);

  // Simulate process restart partway through cooldown.
  w1.stop();
  resetLeadHandoffState();
  t.mock.timers.tick(4 * 60 * 1000);

  // Two concurrent watchers boot and receive roster replay (no new quota event).
  const runner2 = makeMockRunner(h);
  const runner3 = makeMockRunner(h);
  const w2 = startTokenWatcher({ runner: runner2, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
  const w3 = startTokenWatcher({ runner: runner3, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
  t.after(() => { w2.stop(); w3.stop(); });

  const persisted = h.agents.get(lead.id);
  runner2.emit({ kind: "roster", agents: [persisted] });
  runner3.emit({ kind: "roster", agents: [persisted] });
  await flush();
  assert.equal(h.created.length, 0, "still in remaining cooldown after restart");

  // Clear one route and advance past the remaining 6 minutes -> exactly one successor across both watchers.
  writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== "codex"), Date.now()), "utf8");
  t.mock.timers.tick(6 * 60 * 1000 + 2_000);
  await waitUntil(() => h.created.length >= 1);
  assert.equal(h.created.length, 1, "restart + concurrent watchers spawn exactly one successor");
  assert.equal(h.agents.get(h.created[0].id).provider, "codex");
  assert.equal(handoffMountKey(h.agents.get(h.created[0].id)), handoffMountKey(lead));
});

test("M1 fake-clock: cancellation (archived, retired, superseded, asleep gate) and manual stop cancel pending automatic retry", async (t) => {
  const cancelCases = ["archived", "retired", "superseded", "asleep", "manual-stop"];
  for (const mode of cancelCases) {
    await t.test(mode, async (st) => {
      st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T09:00:00.000Z") });
      const h = makeHarness(st, { oneChat: true });
      writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
      const lead = h.addLead(`rn-lead-cancel-${mode}`, { status: "error" });
      const runner = makeMockRunner(h);
      let asleep = false;

      const w = startTokenWatcher({
        runner,
        rootDir: h.dir,
        baseHome: h.vsHome,
        profilesPath: h.profilesPath,
        readEvents: () => [],
        isAsleep: () => asleep,
      });
      st.after(() => w.stop());

      runner.emit({
        kind: "turn_ended",
        agentId: lead.id,
        agent: lead,
        outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
      });
      await waitUntil(() => Boolean(h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL]));
      assert.equal(h.created.length, 0);
      assert.ok(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL]);

      // Apply cancellation condition before cooldown expires, then clear a route and advance fake clock past cooldown.
      if (mode === "archived") {
        h.agents.get(lead.id).archivedAt = new Date(Date.now()).toISOString();
      } else if (mode === "retired") {
        h.agents.get(lead.id).labels.role = "former-lead";
      } else if (mode === "superseded") {
        h.addLead(`rn-lead-new-${mode}`, { provider: "codex", model: "gpt-6.3-astra", status: "idle", labels: { ord: "2" } });
      } else if (mode === "asleep") {
        asleep = true;
      } else if (mode === "manual-stop") {
        w.stop();
      }

      writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== "codex"), Date.now()), "utf8");
      st.mock.timers.tick(CAPPED_RETRY_MS + 5_000);
      await flush();

      assert.equal(h.created.length, 0, `${mode} must cancel pending automatic retry`);
      if (mode === "superseded") {
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "", "superseded cancellation clears durable retry intent");
      }
    });
  }
});

function makeTimedCapsFile(providers, resetsByProvider, nowMs = Date.now()) {
  const capped = {};
  const ts = new Date(nowMs).toISOString();
  for (const p of providers) {
    const resetsAt = resetsByProvider[p];
    capped[p] = { reason: "limit hit", updatedAt: ts, ...(resetsAt !== undefined ? { resetsAt } : {}) };
  }
  return JSON.stringify({ capped });
}

test("idea-4689: prefers existing cap reset signal (nextResetAt) over fixed interval and resumes promptly on expiry or cap-file clear", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T10:00:00.000Z") });
  const h = makeHarness(t, { oneChat: true });
  const startNow = Date.now();
  const codexResetAt = startNow + 150_000; // 2m30s (sooner than 10m fast retry and 1h slow fallback)
  writeFileSync(
    h.capsPath,
    makeTimedCapsFile(ALL_CAPPED, {
      claude: startNow + 8 * 60 * 60 * 1000,
      codex: codexResetAt,
      "antigravity-cli": startNow + 12 * 60 * 60 * 1000,
    }, startNow),
    "utf8",
  );
  const lead = h.addLead("rn-lead-reset-signal", { status: "closed" });
  const runner = makeMockRunner(h);

  const w = startTokenWatcher({
    runner,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
  });
  t.after(() => w.stop());

  runner.emit({
    kind: "turn_ended",
    agentId: lead.id,
    agent: lead,
    outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
  });
  await waitUntil(() => Boolean(h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_NEXT_LABEL]));
  assert.equal(h.created.length, 0);
  const plannedNext = Date.parse(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL]);
  assert.equal(plannedNext, codexResetAt + CAPPED_RETRY_RESET_BUFFER_MS, "scheduled right after earliest cap reset");

  // Just before reset -> still waiting.
  t.mock.timers.tick(149_000);
  await flush();
  assert.equal(h.created.length, 0);

  // Advance 2.5s past reset (NO file write, NO owner event, NO new quota event) -> cap expires and lead resumes promptly.
  t.mock.timers.tick(2_500);
  await waitUntil(() => h.created.length >= 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
  assert.equal(h.created.length, 1, "resumed promptly once cap resetAt elapsed");
  assert.equal(h.agents.get(h.created[0].id).provider, "codex");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "");
});

test("idea-4689 fake-clock: 24h unavailable past 36 intervals, restart, then eligible without owner event recovers exactly once", async (t) => {
  const startMs = Date.parse("2027-01-01T12:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
  const h = makeHarness(t, { oneChat: true });
  writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
  const lead = h.addLead("rn-lead-24h", { status: "closed" });
  const runner1 = makeMockRunner(h);

  const w1 = startTokenWatcher({
    runner: runner1,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
  });

  runner1.emit({
    kind: "turn_ended",
    agentId: lead.id,
    agent: lead,
    outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
  });
  await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");
  assert.equal(h.created.length, 0);

  // Advance fake clock 24 full hours in 10-minute increments while all routes remain unavailable.
  const totalSteps = 24 * 6; // 144 * 10m = 24h
  for (let i = 0; i < totalSteps; i++) {
    t.mock.timers.tick(CAPPED_RETRY_MS);
    await flush();
  }

  // Must NEVER have dropped durable recovery, must NEVER have spawned, and must have slowed down after 36 fast intervals.
  const after24h = h.agents.get(lead.id);
  const attemptsAfter24h = Number(after24h.labels[CAPPED_RETRY_COUNT_LABEL]);
  assert.equal(h.created.length, 0, "no spawns while all providers unavailable for 24h");
  assert.ok(after24h.labels[CAPPED_RETRY_AT_LABEL], "durable retry timestamp still retained after 24h");
  assert.ok(after24h.labels[CAPPED_RETRY_NEXT_LABEL], "next retry timestamp still retained after 24h");
  assert.ok(attemptsAfter24h > CAPPED_RETRY_MAX_ATTEMPTS, `survived past ${CAPPED_RETRY_MAX_ATTEMPTS} fast intervals (attempts=${attemptsAfter24h})`);
  // 36 fast attempts (~6h) + ~18 hourly slow attempts (~18h) = ~54 attempts (bounded, far below 144 busy-interval checks).
  assert.ok(attemptsAfter24h <= 60, `bounded low-frequency fallback after fast budget (attempts=${attemptsAfter24h})`);

  // Simulate process restart at hour 24 while still in slow fallback cooldown.
  w1.stop();
  resetLeadHandoffState();
  t.mock.timers.tick(15 * 60 * 1000); // 15m downtime

  // Two concurrent watchers boot and receive roster replay (NO new quota event, NO owner event).
  const runner2 = makeMockRunner(h);
  const runner3 = makeMockRunner(h);
  const w2 = startTokenWatcher({ runner: runner2, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
  const w3 = startTokenWatcher({ runner: runner3, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
  t.after(() => { w2.stop(); w3.stop(); });

  const persisted = h.agents.get(lead.id);
  runner2.emit({ kind: "roster", agents: [persisted] });
  runner3.emit({ kind: "roster", agents: [persisted] });
  await flush();
  assert.equal(h.created.length, 0, "still all capped on boot after 24h restart");

  // Now one route becomes eligible (no owner event, no agent upsert, no new quota event).
  writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== "codex"), Date.now()), "utf8");
  // Advance past cap-signal debounce / slow fallback -> recovers promptly and exactly once across both watchers.
  t.mock.timers.tick(CAPPED_RETRY_SLOW_MS + 2_000);
  await waitUntil(() => h.created.length >= 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
  assert.equal(h.created.length, 1, "exactly one successor spawned after 24h + restart");
  const succ = h.agents.get(h.created[0].id);
  assert.equal(succ.provider, "codex");
  assert.equal(succ.labels["vs.handoff-trigger"], "capped");
  assert.equal(handoffPredecessorIdOf(succ), lead.id);
  assert.equal(handoffMountKey(succ), handoffMountKey(lead));
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "");

  // Further clock advancement never spawns duplicates.
  t.mock.timers.tick(CAPPED_RETRY_SLOW_MS * 3);
  await flush();
  assert.equal(h.created.length, 1);
});

test("idea-4689 fake-clock: route becomes eligible during restart after 24h -> resumes promptly on roster replay without waiting full slow interval", async (t) => {
  const startMs = Date.parse("2027-01-01T14:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
  const h = makeHarness(t, { oneChat: true });
  writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
  const lead = h.addLead("rn-lead-24h-boot-eligible", { status: "error" });
  const runner1 = makeMockRunner(h);

  const w1 = startTokenWatcher({
    runner: runner1,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
  });

  runner1.emit({
    kind: "turn_ended",
    agentId: lead.id,
    agent: lead,
    outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
  });
  await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");

  // Run past 36 intervals into slow fallback (24h).
  for (let i = 0; i < 24 * 6; i++) {
    t.mock.timers.tick(CAPPED_RETRY_MS);
    await flush();
  }
  assert.equal(h.created.length, 0);
  assert.ok(Number(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL]) > CAPPED_RETRY_MAX_ATTEMPTS);

  // Stop watcher, clear one route during downtime (only 5m into the 1h slow interval), then restart.
  w1.stop();
  resetLeadHandoffState();
  t.mock.timers.tick(5 * 60 * 1000);
  writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== "codex"), Date.now()), "utf8");

  const runner2 = makeMockRunner(h);
  const w2 = startTokenWatcher({ runner: runner2, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
  t.after(() => w2.stop());

  runner2.emit({ kind: "roster", agents: [h.agents.get(lead.id)] });
  await waitUntil(() => h.created.length >= 1);
  assert.equal(h.created.length, 1, "resumed immediately on restart roster replay without waiting remaining slow cooldown");
  assert.equal(h.agents.get(h.created[0].id).provider, "codex");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "");
});

test("idea-4689 fake-clock: cancellation after 24h in slow fallback (archived, retired, superseded, asleep, manual-stop) never resumes", async (t) => {
  const cancelCases = ["archived", "retired", "superseded", "asleep", "manual-stop"];
  for (const mode of cancelCases) {
    await t.test(mode, async (st) => {
      st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T16:00:00.000Z") });
      const h = makeHarness(st, { oneChat: true });
      writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
      const lead = h.addLead(`rn-lead-24h-cancel-${mode}`, { status: "closed" });
      const runner = makeMockRunner(h);
      let asleep = false;

      const w = startTokenWatcher({
        runner,
        rootDir: h.dir,
        baseHome: h.vsHome,
        profilesPath: h.profilesPath,
        readEvents: () => [],
        isAsleep: () => asleep,
        cappedRetryMaxAttempts: 3,
      });
      st.after(() => w.stop());

      runner.emit({
        kind: "turn_ended",
        agentId: lead.id,
        agent: lead,
        outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
      });
      await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");

      // Advance 24h so lead is deep in slow fallback.
      for (let i = 0; i < 24 * 2; i++) {
        st.mock.timers.tick(30 * 60 * 1000);
        await flush();
      }
      assert.equal(h.created.length, 0);
      assert.ok(Number(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL]) >= 3);

      // Apply cancellation condition, then make all routes eligible and advance clock.
      if (mode === "archived") {
        h.agents.get(lead.id).archivedAt = new Date(Date.now()).toISOString();
      } else if (mode === "retired") {
        h.agents.get(lead.id).labels.role = "former-lead";
      } else if (mode === "superseded") {
        h.addLead(`rn-lead-24h-new-${mode}`, { provider: "codex", model: "gpt-6.3-astra", status: "idle", labels: { ord: "2" } });
      } else if (mode === "asleep") {
        asleep = true;
      } else if (mode === "manual-stop") {
        w.stop();
      }

      writeFileSync(h.capsPath, makeCapsFile([], Date.now()), "utf8");
      st.mock.timers.tick(CAPPED_RETRY_SLOW_MS + 5_000);
      await flush();

      assert.equal(h.created.length, 0, `${mode} must cancel slow-fallback recovery`);
      if (mode === "superseded") {
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "");
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "");
      }
    });
  }
});

test("idea-4692 L3: isAllCappedSpawnError distinguishes quota all-capped from non-quota spawn refusals", async (t) => {
  assert.equal(isAllCappedSpawnError(Object.assign(new Error("No eligible pool for lead"), { code: "NO_ELIGIBLE_POOL", spawnRefused: true, reason: "all-capped" })), true);
  assert.equal(isAllCappedSpawnError(Object.assign(new Error("No eligible pool for lead"), { code: "NO_ELIGIBLE_POOL", spawnRefused: true })), true);
  assert.equal(isAllCappedSpawnError(new Error("all lead providers capped")), true);

  const nonQuotaRefusals = [
    Object.assign(new Error("TEAM_ASLEEP: team is sleeping"), { code: "TEAM_ASLEEP", status: 409, spawnRefused: true }),
    Object.assign(new Error("quiet hours active"), { code: "QUIET_HOURS", status: 409, spawnRefused: true }),
    Object.assign(new Error("provider budget refused"), { code: "PROVIDER_BUDGET_REFUSED", status: 403, spawnRefused: true }),
    Object.assign(new Error("provider disabled"), { code: "PROVIDER_DISABLED", status: 403, spawnRefused: true }),
    Object.assign(new Error("model disabled"), { code: "MODEL_DISABLED", status: 403, spawnRefused: true }),
    Object.assign(new Error("region blocked"), { code: "NO_ELIGIBLE_POOL", reason: "region-blocked", spawnRefused: true }),
    Object.assign(new Error("model unavailable"), { code: "NO_ELIGIBLE_POOL", reason: "model-unavailable", spawnRefused: true }),
    new Error("no enabled Lead provider is available"),
  ];
  for (const err of nonQuotaRefusals) {
    assert.equal(isAllCappedSpawnError(err), false, `must not classify ${err.code || err.message} as all-capped`);
    assert.equal(isRunnerTransportError(err), false, `must not classify ${err.code || err.message} as transport error`);
  }

  // Coordinator must NOT persist durable capped-retry intent or arm cappedRetryPending on non-quota refusals.
  for (const refusal of nonQuotaRefusals.slice(0, 4)) {
    const h = makeHarness(t, {
      oneChat: true,
      extraDeps: {
        cappedProviders: ["claude"],
        createAgent: async () => { throw refusal; },
      },
    });
    const coordinator = h.makeCoordinator();
    const lead = h.addLead(`rn-lead-l3-${refusal.code}`, { status: "closed" });
    const res = await coordinator.evaluateLead(lead, {
      usedTokens: EARLY_TOKENS,
      quotaExit: true,
      quotaExhausted: quotaBoundaryState(lead),
    });
    assert.equal(res.stage, "capped-refused", `${refusal.code} returns capped-refused`);
    assert.equal(res.cappedRetryPending, undefined, `${refusal.code} must not arm cappedRetryPending`);
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL] ?? "", "", `${refusal.code} must not write durable retry intent`);
    assert.equal(h.agents.get(lead.id).labels[CAPPED_HANDOFF_LABEL] ?? "", "", `${refusal.code} un-stamps handoff-capped`);
  }
});

test("idea-4692 M2: runner transport failures preserve bounded recheck without duplicate successors (including partial create and concurrent watchers)", async (t) => {
  await t.test("ECONNRESET on createAgent + un-stamp preserves bounded recheck and recovers once", async (st) => {
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T18:00:00.000Z") });
    const h = makeHarness(st, { oneChat: true });
    writeFileSync(h.capsPath, makeCapsFile(["claude"], Date.now()), "utf8");
    const lead = h.addLead("rn-lead-m2-econnreset", { status: "closed" });
    const baseRunner = makeMockRunner(h);
    let runnerDown = true;
    const econnreset = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

    const runner = {
      ...baseRunner,
      async fetchAgent(id) {
        if (runnerDown && h.agents.get(id)?.labels?.[CAPPED_HANDOFF_LABEL] === "1") throw econnreset();
        return baseRunner.fetchAgent(id);
      },
      async updateLabelsIf(id, op) {
        // First stamp succeeds, then runner drops on createAgent + un-stamp.
        if (runnerDown && op.labels?.[CAPPED_HANDOFF_LABEL] === "") throw econnreset();
        return baseRunner.updateLabelsIf(id, op);
      },
      async createAgent(p) {
        if (runnerDown) throw econnreset();
        return baseRunner.createAgent(p);
      },
    };

    const w = startTokenWatcher({
      runner,
      rootDir: h.dir,
      baseHome: h.vsHome,
      profilesPath: h.profilesPath,
      readEvents: () => [],
    });
    st.after(() => w.stop());

    baseRunner.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
    });
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_HANDOFF_LABEL] === "1");
    await flush();
    assert.equal(h.created.length, 0);

    // Advance one retry interval while runner is still down -> fetchAgent throws ECONNRESET, timer must stay armed.
    st.mock.timers.tick(CAPPED_RETRY_MS + 1_000);
    await flush();
    assert.equal(h.created.length, 0);

    // Runner comes back -> next bounded recheck clears orphaned stamp and spawns exactly one successor.
    runnerDown = false;
    st.mock.timers.tick(CAPPED_RETRY_MS + 1_000);
    await waitUntil(() => h.created.length >= 1);
    assert.equal(h.created.length, 1, "recovered once after runner transport outage");
    assert.equal(h.agents.get(h.created[0].id).provider, "codex");

    // Further ticks never spawn duplicates.
    st.mock.timers.tick(CAPPED_RETRY_MS * 3);
    await flush();
    assert.equal(h.created.length, 1);
  });

  await t.test("ECONNRESET after runner already created successor deduplicates without creating a second successor", async (st) => {
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T19:00:00.000Z") });
    const h = makeHarness(st, { oneChat: true });
    writeFileSync(h.capsPath, makeCapsFile(["claude"], Date.now()), "utf8");
    const lead = h.addLead("rn-lead-m2-partial", { status: "closed" });
    const baseRunner = makeMockRunner(h);
    let droppedOnce = false;

    const runner = {
      ...baseRunner,
      async createAgent(p) {
        const created = await baseRunner.createAgent(p);
        if (!droppedOnce) {
          droppedOnce = true;
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        return created;
      },
    };

    const w1 = startTokenWatcher({ runner, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
    const w2 = startTokenWatcher({ runner, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
    st.after(() => { w1.stop(); w2.stop(); });

    baseRunner.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
    });
    await waitUntil(() => h.created.length >= 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");
    assert.equal(h.created.length, 1, "initial createAgent persisted one successor before socket drop");

    // Next bounded recheck sees the existing successor, clears durable retry intent, and spawns ZERO duplicates.
    st.mock.timers.tick(CAPPED_RETRY_MS + 1_000);
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
    assert.equal(h.created.length, 1, "no duplicate successor after transport drop");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "");
  });
});

test("idea-4692 L1: explicit owner stop cancels durable retry intent across restarts (distinct from watcher.stop)", async (t) => {
  await t.test("explicit turn_ended cancelled after 24h cancels durable intent even across restart", async (st) => {
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T20:00:00.000Z") });
    const h = makeHarness(st, { oneChat: true });
    writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
    const lead = h.addLead("rn-lead-l1-cancel-restart", { status: "error" });
    const runner1 = makeMockRunner(h);

    const w1 = startTokenWatcher({
      runner: runner1,
      rootDir: h.dir,
      baseHome: h.vsHome,
      profilesPath: h.profilesPath,
      readEvents: () => [],
      cappedRetryMaxAttempts: 3,
    });

    runner1.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
    });
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");

    // Advance 24h into slow fallback.
    for (let i = 0; i < 24 * 2; i++) {
      st.mock.timers.tick(30 * 60 * 1000);
      await flush();
    }
    assert.ok(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "durable retry intent active after 24h");

    // Explicit owner stop of the lead (NOT watcher.stop!).
    runner1.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: { ...h.agents.get(lead.id), status: "closed" },
      outcome: { kind: "cancelled" },
    });
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "", "durable retry-at cleared on explicit stop");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "", "durable retry-count cleared on explicit stop");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "", "durable retry-next cleared on explicit stop");

    // Now simulate server restart + routes becoming eligible -> stopped lead must NEVER revive.
    w1.stop();
    resetLeadHandoffState();
    writeFileSync(h.capsPath, makeCapsFile([], Date.now()), "utf8");
    const runner2 = makeMockRunner(h);
    const w2 = startTokenWatcher({ runner: runner2, rootDir: h.dir, baseHome: h.vsHome, profilesPath: h.profilesPath, readEvents: () => [] });
    st.after(() => w2.stop());
    runner2.emit({ kind: "roster", agents: [h.agents.get(lead.id)] });
    st.mock.timers.tick(CAPPED_RETRY_SLOW_MS + 5_000);
    await flush();
    assert.equal(h.created.length, 0, "explicitly stopped lead must never revive across restart");
  });

  await t.test("RunnerBackend.cancelAgent clears durable retry intent for owner stop on closed lead, preserves 403 for unauthorized agent", async () => {
    const stored = {
      id: "rn-lead-l1-backend",
      status: "closed",
      labels: {
        role: "lead",
        team: "vibesquad",
        lane: "vibesquad",
        [CAPPED_RETRY_AT_LABEL]: "2027-01-01T20:00:00.000Z",
        [CAPPED_RETRY_COUNT_LABEL]: "4",
        [CAPPED_RETRY_NEXT_LABEL]: "2027-01-01T20:10:00.000Z",
      },
    };
    const backend = Object.create(RunnerBackend.prototype);
    backend.fetchAgent = async () => ({ agent: { ...stored, labels: { ...stored.labels } } });
    backend.updateLabelsIf = async (_id, { labels, ifLabels }) => {
      for (const [k, allowed] of Object.entries(ifLabels)) {
        if (!allowed.includes(String(stored.labels[k] ?? "").trim())) return { applied: false };
      }
      stored.labels = { ...stored.labels, ...labels };
      return { applied: true };
    };
    backend.rc = {
      async request(_method, _path, _body, headers) {
        if (headers?.caller?.kind === "agent") {
          throw Object.assign(new Error("forbidden"), { status: 403 });
        }
        throw new Error("agent rn-lead-l1-backend is not running");
      },
    };

    // Unauthorized agent caller must be rejected and MUST NOT clear durable retry intent.
    await assert.rejects(
      () => backend.cancelAgent(stored.id, { caller: { kind: "agent", id: "rn-other" } }),
      /forbidden/,
    );
    assert.equal(stored.labels[CAPPED_RETRY_AT_LABEL], "2027-01-01T20:00:00.000Z");

    // Explicit owner stop on closed lead clears durable retry intent cleanly.
    await backend.cancelAgent(stored.id, { caller: { kind: "owner" } });
    assert.equal(stored.labels[CAPPED_RETRY_AT_LABEL], "");
    assert.equal(stored.labels[CAPPED_RETRY_COUNT_LABEL], "");
    assert.equal(stored.labels[CAPPED_RETRY_NEXT_LABEL], "");
  });
});

test("idea-4692 L2: asleep Squad pauses capped retry without spawning and re-arms automatically on wake (24h + concurrency)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T21:00:00.000Z") });
  const h = makeHarness(t, { oneChat: true });
  writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
  const lead = h.addLead("rn-lead-l2-sleep-wake", { status: "closed" });
  let asleep = false;
  const runner1 = makeMockRunner(h);
  const runner2 = makeMockRunner(h);

  const w1 = startTokenWatcher({
    runner: runner1,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
    isAsleep: () => asleep,
    watchCapSignals: false,
  });
  const w2 = startTokenWatcher({
    runner: runner2,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
    isAsleep: () => asleep,
    watchCapSignals: false,
  });
  t.after(() => { w1.stop(); w2.stop(); });

  runner1.emit({
    kind: "turn_ended",
    agentId: lead.id,
    agent: lead,
    outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
  });
  runner2.emit({ kind: "roster", agents: [h.agents.get(lead.id)] });
  await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");
  assert.equal(h.created.length, 0);

  // Squad goes to Sleep, then all providers become eligible while asleep, and 24h passes -> ZERO spawns while asleep.
  asleep = true;
  writeFileSync(h.capsPath, makeCapsFile([], Date.now()), "utf8");
  for (let i = 0; i < 24; i++) {
    t.mock.timers.tick(60 * 60 * 1000);
    await flush();
  }
  assert.equal(h.created.length, 0, "no spawns while Squad is asleep for 24h");
  assert.ok(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "durable retry intent preserved across sleep");

  // Squad wakes up (closed lead sends NO events, NO server restart!) -> bounded wake check re-arms and recovers once.
  asleep = false;
  t.mock.timers.tick(CAPPED_RETRY_MS + 1_000);
  await waitUntil(() => h.created.length >= 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
  assert.equal(h.created.length, 1, "exactly one successor spawned on wake across concurrent watchers");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "");
});

test("idea-4692 L4: resumed lead clears stale retry intent promptly during cooldown and runs normal handoff checks in the same evaluation", async (t) => {
  const startMs = Date.parse("2027-01-01T22:00:00.000Z");
  let clock = startMs;
  const h = makeHarness(t, {
    oneChat: true,
    extraDeps: {
      now: () => clock,
      cappedProviders: [],
      usageProviders: () => [],
    },
  });
  const coordinator = h.makeCoordinator();
  const lead = h.addLead("rn-lead-l4-resumed", {
    status: "running",
    labels: {
      [CAPPED_RETRY_AT_LABEL]: new Date(startMs).toISOString(),
      [CAPPED_RETRY_COUNT_LABEL]: "3",
      [CAPPED_RETRY_NEXT_LABEL]: new Date(startMs + CAPPED_RETRY_MS).toISOString(),
    },
  });

  // Still inside cooldown (only 5s elapsed of 10m), lead has actively resumed (status=running):
  // must clear retry intent IMMEDIATELY without remaining in capped-retry cooldown.
  clock += 5_000;
  const res = await coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 5_000 });
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "", "retry-at cleared immediately on resumed lead");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "", "retry-count cleared immediately on resumed lead");
  assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "", "retry-next cleared immediately on resumed lead");
  assert.equal(res.cappedRetryPending, undefined, "must not remain in capped-retry cooldown");

  // Also test resumed lead at >= hardCapTokens during cooldown -> Stage 4 hard-300 runs immediately in the SAME evaluation.
  const leadHard = h.addLead("rn-lead-l4-resumed-hard", {
    status: "running",
    labels: {
      [CAPPED_RETRY_AT_LABEL]: new Date(startMs).toISOString(),
      [CAPPED_RETRY_COUNT_LABEL]: "2",
      [CAPPED_RETRY_NEXT_LABEL]: new Date(startMs + CAPPED_RETRY_MS).toISOString(),
    },
  });
  const resHard = await coordinator.evaluateLead(leadHard, { usedTokens: LEAD_HARD_CAP_DEFAULT + 10_000 });
  assert.equal(h.agents.get(leadHard.id).labels[CAPPED_RETRY_AT_LABEL], "", "retry-at cleared immediately at hardCap");
  assert.equal(resHard.stage, "hard-300", "normal hard-300 handoff ran in the SAME evaluation");
  assert.equal(resHard.triggered, true);
  assert.equal(h.created.length, 1);

  // And via token-watch: turn_ended completed on idle lead at flagTokens clears durable retry intent promptly and runs compaction.
  const runner = makeMockRunner(h);
  const leadDone = h.addLead("rn-lead-l4-completed", {
    status: "idle",
    labels: {
      [CAPPED_RETRY_AT_LABEL]: new Date(startMs).toISOString(),
      [CAPPED_RETRY_COUNT_LABEL]: "2",
      [CAPPED_RETRY_NEXT_LABEL]: new Date(startMs + CAPPED_RETRY_MS).toISOString(),
    },
  });
  leadDone.lastUsage = { contextWindowUsedTokens: LEAD_FLAG_DEFAULT + 5_000, inputTokens: LEAD_FLAG_DEFAULT + 5_000 };
  const compactRan = [];
  const w = startTokenWatcher({
    runner,
    rootDir: h.dir,
    baseHome: h.vsHome,
    profilesPath: h.profilesPath,
    readEvents: () => [],
    compactor: {
      run: async (agent, opts) => {
        compactRan.push({ id: agent.id, cap: opts.cap });
        return { outcome: "ok", before: opts.cap, after: 40_000 };
      },
    },
  });
  t.after(() => w.stop());
  runner.emit({ kind: "turn_ended", agentId: leadDone.id, agent: leadDone, outcome: { kind: "completed" } });
  await waitUntil(() => h.agents.get(leadDone.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "" && compactRan.length >= 1);
  assert.equal(h.agents.get(leadDone.id).labels[CAPPED_RETRY_AT_LABEL], "", "turn completed cleared durable retry intent");
  assert.equal(compactRan.length, 1, "normal compaction ran after completed turn cleared retry intent");
});

test("rn-610e29c3485f L1 + L3: owner Stop cancels in-memory transportRetryLeads on closed lead and aborts mid-spawn quota-exit handoff, preserving normal quota fallback after resume", async (t) => {
  // Part A (L1): retry state lives ONLY in memory (transport error before retry labels were written).
  await t.test("L1: owner Stop on closed lead with in-memory transportRetryLeads stamps vs.owner-stopped and prevents revival", async (st) => {
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-01T23:00:00.000Z") });
    const h = makeHarness(st, { oneChat: true });
    writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
    const lead = h.addLead("rn-lead-l1-mem-only", { status: "closed" });

    let failTransport = true;
    const runner = makeMockRunner(h);
    const origUpdateAgent = runner.updateAgent.bind(runner);
    const origUpdateLabelsIf = runner.updateLabelsIf.bind(runner);
    runner.updateAgent = async (id, patch) => {
      if (failTransport) throw Object.assign(new Error("runner ECONNRESET"), { code: "ECONNRESET" });
      return origUpdateAgent(id, patch);
    };
    runner.updateLabelsIf = async (id, op) => {
      if (failTransport) throw Object.assign(new Error("runner ECONNRESET"), { code: "ECONNRESET" });
      return origUpdateLabelsIf(id, op);
    };

    const w = startTokenWatcher({
      runner,
      rootDir: h.dir,
      baseHome: h.vsHome,
      profilesPath: h.profilesPath,
      readEvents: () => [],
      watchCapSignals: false,
    });
    st.after(() => w.stop());

    // Quota exit hits transport error before retry labels can be written -> state is ONLY in memory (transportRetryLeads).
    const qe = quotaBoundaryState(lead);
    runner.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "limit hit", quota: true, quotaExhausted: qe } },
    });
    await flush();
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], undefined, "no retry label written due to transport error");
    assert.equal(h.created.length, 0);

    // Runner recovers; owner clicks Stop on the closed lead via RunnerBackend.cancelAgent.
    failTransport = false;
    const backend = Object.create(RunnerBackend.prototype);
    backend.fetchAgent = (id) => runner.fetchAgent(id);
    backend.updateLabelsIf = async (id, op) => {
      const res = await runner.updateLabelsIf(id, op);
      if (res?.applied) runner.emit({ kind: "agent", agent: h.agents.get(id) });
      return res;
    };
    backend.rc = {
      async request(_method, _path, _body, headers) {
        if (headers?.caller?.kind === "agent") throw Object.assign(new Error("forbidden"), { status: 403 });
        throw new Error(`agent ${lead.id} is not running`);
      },
    };

    // Unauthorized agent still gets 403 and cannot stamp vs.owner-stopped.
    await assert.rejects(() => backend.cancelAgent(lead.id, { caller: { kind: "agent", id: "rn-worker" } }), /forbidden/);
    assert.equal(h.agents.get(lead.id).labels[OWNER_STOPPED_LABEL], undefined);

    // Owner Stop succeeds cleanly without throwing 'is not running' and stamps vs.owner-stopped.
    await backend.cancelAgent(lead.id, { caller: { kind: "owner" } });
    assert.ok(h.agents.get(lead.id).labels[OWNER_STOPPED_LABEL], "vs.owner-stopped stamped durably");
    await flush();

    // Clear provider caps and advance clock past retry window -> in-memory retry was cleared, 0 successors spawned!
    writeFileSync(h.capsPath, makeCapsFile([], Date.now()), "utf8");
    st.mock.timers.tick(CAPPED_RETRY_MS + 5_000);
    await flush();
    assert.equal(h.created.length, 0, "owner-stopped lead with in-memory retry must never revive");
  });

  // Part B (L3): owner Stop lands mid-spawn while quota-exit evaluation is already in-flight.
  await t.test("L3: owner Stop landing mid-spawn aborts in-flight quota-exit handoff in leadAction; quota fallback still works after explicit resume", async (st) => {
    const h = makeHarness(st, { oneChat: true });
    writeFileSync(h.capsPath, makeCapsFile(["claude"], Date.now()), "utf8");
    const lead = h.addLead("rn-lead-l3-mid-spawn", { status: "closed" });

    let releaseStamp;
    const stampGate = new Promise((r) => { releaseStamp = r; });
    let stampReached;
    const stampReachedP = new Promise((r) => { stampReached = r; });
    let gateArmed = true;

    const runner = makeMockRunner(h);
    const origUpdateLabelsIf = runner.updateLabelsIf.bind(runner);
    runner.updateLabelsIf = async (id, op) => {
      const res = await origUpdateLabelsIf(id, op);
      if (gateArmed && op?.labels?.[CAPPED_HANDOFF_LABEL] === "1") {
        gateArmed = false;
        stampReached();
        await stampGate;
      }
      return res;
    };

    const w = startTokenWatcher({
      runner,
      rootDir: h.dir,
      baseHome: h.vsHome,
      profilesPath: h.profilesPath,
      readEvents: () => [],
      watchCapSignals: false,
    });
    st.after(() => w.stop());

    // Start quota-exit evaluation (quotaExit: true is now in-flight in leadSource).
    const qe = quotaBoundaryState(lead);
    runner.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "limit hit", quota: true, quotaExhausted: qe } },
    });
    await stampReachedP;

    // Owner clicks Stop mid-spawn (before createAgent runs) -> stamps vs.owner-stopped on the runner record.
    h.agents.get(lead.id).labels[OWNER_STOPPED_LABEL] = new Date().toISOString();
    releaseStamp();
    await flush();

    assert.equal(h.created.length, 0, "mid-spawn owner Stop aborts successor creation in leadAction");

    // Explicit owner resume clears vs.owner-stopped -> subsequent quota exit hands off normally!
    h.agents.get(lead.id).labels[OWNER_STOPPED_LABEL] = "";
    h.agents.get(lead.id).labels[CAPPED_HANDOFF_LABEL] = "";
    h.agents.get(lead.id).labels[CAPPED_HANDOFF_AT_LABEL] = "";
    runner.emit({ kind: "agent", agent: h.agents.get(lead.id) });
    runner.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: h.agents.get(lead.id),
      outcome: { kind: "failed", error: { message: "limit hit", quota: true, quotaExhausted: qe } },
    });
    await waitUntil(() => h.created.length >= 1);
    assert.equal(h.created.length, 1, "quota fallback works normally after explicit owner resume");
  });
});

test("idea-4729 rn-f1cf1d1644db M1: idle lead preserves durable capped retry until eligible retry or legitimate cancellation (owner Stop, successor, sleep)", async (t) => {
  await t.test("idle lead preserves durable retry across upserts and recovers once when another provider OR its own provider clears", async (st) => {
    for (const clearedProvider of ["codex", "claude"]) {
      await st.test(`cleared=${clearedProvider}`, async (sst) => {
        sst.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-02T00:00:00.000Z") });
        const h = makeHarness(sst, { oneChat: true });
        writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
        const lead = h.addLead(`rn-lead-idle-retry-${clearedProvider}`, { status: "idle" });
        const runner = makeMockRunner(h);

        const w = startTokenWatcher({
          runner,
          rootDir: h.dir,
          baseHome: h.vsHome,
          profilesPath: h.profilesPath,
          readEvents: () => [],
          watchCapSignals: false,
        });
        sst.after(() => w.stop());

        // Quota-failed turn on persistent idle lead when all providers are capped -> writes durable retry intent.
        runner.emit({
          kind: "turn_ended",
          agentId: lead.id,
          agent: lead,
          outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
        });
        await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");
        const savedAt = h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL];
        assert.ok(savedAt, "durable retry-at persisted on idle lead");
        assert.equal(h.created.length, 0);

        // Subsequent idle agent upserts during cooldown MUST NOT wipe durable retry intent.
        sst.mock.timers.tick(5_000);
        runner.emit({ kind: "agent", agent: h.agents.get(lead.id) });
        await flush();
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], savedAt, "idle upsert preserves retry-at");
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "1", "idle upsert preserves retry-count");
        assert.equal(h.created.length, 0);

        // Clear one provider (either alternate codex or lead's own claude) and advance past cooldown -> recovers ONCE.
        writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== clearedProvider), Date.now()), "utf8");
        sst.mock.timers.tick(CAPPED_RETRY_MS + 1_000);
        await waitUntil(() => h.created.length >= 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
        assert.equal(h.created.length, 1, `idle lead recovered once when ${clearedProvider} became eligible`);
        assert.equal(h.agents.get(h.created[0].id).provider, clearedProvider);
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "", "retry-at cleared after eligible recovery");
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "");
        assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL], "");
      });
    }
  });

  await t.test("idle lead with durable capped retry respects owner Stop, existing successor, and Squad sleep", async (st) => {
    // 1) Owner Stop (both direct evaluateLead and token-watch) clears durable retry and never revives.
    const startMs = Date.parse("2027-01-02T01:00:00.000Z");
    const hStop = makeHarness(st, {
      oneChat: true,
      extraDeps: { now: () => startMs + CAPPED_RETRY_MS + 5_000, cappedProviders: [] },
    });
    const coordStop = hStop.makeCoordinator();
    const stoppedIdle = hStop.addLead("rn-lead-idle-owner-stop", {
      status: "idle",
      labels: {
        [OWNER_STOPPED_LABEL]: new Date(startMs + 1_000).toISOString(),
        [CAPPED_RETRY_AT_LABEL]: new Date(startMs).toISOString(),
        [CAPPED_RETRY_COUNT_LABEL]: "2",
        [CAPPED_RETRY_NEXT_LABEL]: new Date(startMs + CAPPED_RETRY_MS).toISOString(),
      },
    });
    const stopRes = await coordStop.evaluateLead(stoppedIdle, { usedTokens: EARLY_TOKENS });
    assert.equal(stopRes.stage, "stopped");
    assert.equal(stopRes.triggered, false);
    assert.equal(hStop.created.length, 0, "owner-stopped idle lead must never spawn");
    assert.equal(hStop.agents.get(stoppedIdle.id).labels[CAPPED_RETRY_AT_LABEL], "", "owner Stop cleared durable retry-at");
    assert.equal(hStop.agents.get(stoppedIdle.id).labels[CAPPED_RETRY_COUNT_LABEL], "");
    assert.equal(hStop.agents.get(stoppedIdle.id).labels[CAPPED_RETRY_NEXT_LABEL], "");

    // 2) Existing live successor / superseded lane lead clears durable retry on idle lead without spawning.
    const hSucc = makeHarness(st, {
      oneChat: true,
      extraDeps: { now: () => startMs + CAPPED_RETRY_MS + 5_000, cappedProviders: [] },
    });
    const coordSucc = hSucc.makeCoordinator();
    const supersededIdle = hSucc.addLead("rn-lead-idle-superseded", {
      status: "idle",
      labels: {
        [CAPPED_RETRY_AT_LABEL]: new Date(startMs).toISOString(),
        [CAPPED_RETRY_COUNT_LABEL]: "2",
        [CAPPED_RETRY_NEXT_LABEL]: new Date(startMs + CAPPED_RETRY_MS).toISOString(),
      },
    });
    const succLead = hSucc.addLead("rn-lead-idle-successor", {
      provider: "codex",
      model: "gpt-6.3-astra",
      status: "idle",
      labels: { ord: "2", "vs.handoff-from": supersededIdle.id },
    });
    const succRes = await coordSucc.evaluateLead(supersededIdle, { usedTokens: EARLY_TOKENS });
    assert.equal(succRes.stage, "capped");
    assert.equal(succRes.triggered, false);
    assert.equal(succRes.supersededBy, succLead.id);
    assert.equal(hSucc.created.length, 0, "idle lead with existing successor must never spawn duplicate");
    assert.equal(hSucc.agents.get(supersededIdle.id).labels[CAPPED_RETRY_AT_LABEL], "", "superseded idle lead cleared durable retry");

    // 3) Squad sleep pauses idle lead retry without spawning, preserves durable retry, and recovers once on wake.
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2027-01-02T02:00:00.000Z") });
    const hSleep = makeHarness(st, { oneChat: true });
    writeFileSync(hSleep.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
    const sleepIdle = hSleep.addLead("rn-lead-idle-sleep", { status: "idle" });
    let asleep = false;
    const runner = makeMockRunner(hSleep);
    const w = startTokenWatcher({
      runner,
      rootDir: hSleep.dir,
      baseHome: hSleep.vsHome,
      profilesPath: hSleep.profilesPath,
      readEvents: () => [],
      isAsleep: () => asleep,
      watchCapSignals: false,
    });
    st.after(() => w.stop());

    runner.emit({
      kind: "turn_ended",
      agentId: sleepIdle.id,
      agent: sleepIdle,
      outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(sleepIdle) } },
    });
    await waitUntil(() => hSleep.agents.get(sleepIdle.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");

    asleep = true;
    writeFileSync(hSleep.capsPath, makeCapsFile([], Date.now()), "utf8");
    st.mock.timers.tick(CAPPED_RETRY_MS * 3);
    await flush();
    assert.equal(hSleep.created.length, 0, "idle lead must not spawn while Squad is asleep");
    assert.ok(hSleep.agents.get(sleepIdle.id).labels[CAPPED_RETRY_AT_LABEL], "durable retry preserved across sleep on idle lead");

    asleep = false;
    st.mock.timers.tick(CAPPED_RETRY_MS + 1_000);
    await waitUntil(() => hSleep.created.length >= 1 && hSleep.agents.get(sleepIdle.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
    assert.equal(hSleep.created.length, 1, "idle lead recovered once after Squad woke");
    assert.equal(hSleep.agents.get(sleepIdle.id).labels[CAPPED_RETRY_AT_LABEL], "");
  });
});

test("rn-3ac6cee3bc37 M3: route probe honors dispatch slots (no churn on repeated limits writes), recovers when slot frees, and preserves Stop and real cooldown", async (t) => {
  await t.test("repeated limits writes while codex slot is blocked produce zero stamp/packet/log churn and recover once when dispatch-slots.json frees", async (st) => {
    const h = makeHarness(st, { oneChat: false });
    const runnerDir = join(h.vsHome, "runner");
    const slotsPath = join(h.vsHome, "dispatch-slots.json");
    mkdirSync(runnerDir, { recursive: true });
    const now = Date.now();
    // Cap every lead pool except codex; codex has unknown quota + an active canary-in-flight lease.
    const nonCodex = ALL_CAPPED.filter((p) => p !== "codex");
    writeFileSync(h.capsPath, makeCapsFile(nonCodex, now), "utf8");
    writeFileSync(slotsPath, JSON.stringify({
      leases: [{ token: "tok-m3-1", pool: "codex", role: "lead", unknown: true, until: now + 30 * 60_000, id: "rn-other-lead" }],
      stopped: [],
      notices: [],
    }), "utf8");
    writeFileSync(join(runnerDir, "limits.jsonl"), "", "utf8");

    const lead = h.addLead("rn-lead-m3-slot-churn", { status: "error" });
    let stampWrites = 0;
    const baseRunner = makeMockRunner(h);
    const runner = {
      ...baseRunner,
      async updateAgent(id, patch) {
        stampWrites++;
        return baseRunner.updateAgent(id, patch);
      },
      async updateLabelsIf(id, op) {
        stampWrites++;
        return baseRunner.updateLabelsIf(id, op);
      },
    };

    const w = startTokenWatcher({
      runner,
      rootDir: h.dir,
      baseHome: h.vsHome,
      profilesPath: h.profilesPath,
      watchCapSignals: true,
      capSignalDebounceMs: 20,
      cappedRetryMs: 600_000,
      cappedRetryMaxAttempts: 3,
      readEvents: () => [],
    });
    st.after(() => w.stop());

    runner.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
    });
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");
    assert.equal(h.created.length, 0);

    const packetPath = getHandoffPacketPath("vibesquad", "vibesquad", h.vsHome);
    const logPath = join(h.vsHome, "teams", "vibesquad", "log.jsonl");
    const countLogLines = () => {
      try { return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).length; } catch { return 0; }
    };
    const initStampWrites = stampWrites;
    const initLogLines = countLogLines();
    const initPacketMtime = statSync(packetPath).mtimeMs;

    // Repeated limits writes during cooldown while no slot is free must NOT bypass cooldown or churn stamps/packet/log.
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(runnerDir, "limits.jsonl"), JSON.stringify({ ts: Date.now(), i }) + "\n", { flag: "a" });
      await new Promise((r) => setTimeout(r, 70));
    }
    assert.equal(stampWrites - initStampWrites, 0, "no stamp/retry label churn during slot-blocked cooldown");
    assert.equal(countLogLines() - initLogLines, 0, "no log churn during slot-blocked cooldown");
    assert.equal(statSync(packetPath).mtimeMs, initPacketMtime, "no handoff packet rewrite churn during slot-blocked cooldown");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "1", "retry attempt count unchanged");
    assert.equal(h.created.length, 0);

    // Free the dispatch slot on disk -> watcher wakes promptly and recovers once on codex.
    writeFileSync(slotsPath, JSON.stringify({ leases: [], stopped: [], notices: [] }), "utf8");
    await waitUntil(() => h.created.length >= 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "", 3_000);
    assert.equal(h.created.length, 1, "recovered exactly once when slot freed");
    assert.equal(h.agents.get(h.created[0].id).provider, "codex");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "");
  });

  await t.test("known-quota reserved slot blocks probe during cooldown, bounded timer recovers after lease expiry, and real cooldown + Stop are preserved", async (st) => {
    const startMs = Date.parse("2027-01-02T04:00:00.000Z");
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
    const h = makeHarness(st, { oneChat: true });
    const slotsPath = join(h.vsHome, "dispatch-slots.json");
    const nonCodex = ALL_CAPPED.filter((p) => p !== "codex");
    writeFileSync(h.capsPath, makeCapsFile(nonCodex, startMs), "utf8");
    // Codex has 94% used (hard=95 -> margin 1) + 1 active lease => margin 0 => excluded as "reserved".
    const leaseUntil = startMs + 60_000;
    writeFileSync(slotsPath, JSON.stringify({
      leases: [{ token: "tok-m3-res", pool: "codex", role: "lead", unknown: false, until: leaseUntil, id: "rn-other-res" }],
      stopped: [],
      notices: [],
    }), "utf8");

    const usageProviders = () => [{ id: "codex", usedPct: 94, status: "ok", checkedAt: Date.now() }];
    let labelWrites = 0;
    const coord = h.makeCoordinator({
      usageProviders,
      now: () => Date.now(),
      cappedRetryMs: 120_000,
      setLabels: async (id, labels) => {
        labelWrites++;
        const a = h.agents.get(id);
        if (a) a.labels = { ...a.labels, ...labels };
      },
      clearLabelsIf: async (id, op) => {
        labelWrites++;
        return casLabelsOn((aid) => h.agents.get(aid))(id, op);
      },
    });
    const lead = h.addLead("rn-lead-m3-reserved", { status: "error" });
    const qe = quotaBoundaryState(lead);

    const first = await coord.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: qe });
    assert.equal(first.stage, "capped-retry");
    assert.equal(first.retryAttempt, 1);
    assert.equal(h.created.length, 0);
    const writesAfterFirst = labelWrites;

    // Mid-cooldown with capSignal=true while reserved slot is still active -> stays in cooldown with zero label writes.
    st.mock.timers.tick(30_000);
    const mid = await coord.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS, capSignal: true });
    assert.equal(mid.stage, "capped-retry");
    assert.equal(mid.triggered, false);
    assert.equal(mid.retryAttempt, 1);
    assert.equal(labelWrites, writesAfterFirst, "reserved slot keeps probe in cooldown with zero label writes");

    // Advance past lease expiry AND past cappedRetryMs (no file write) -> bounded recovery succeeds once.
    st.mock.timers.tick(95_000);
    const recovered = await coord.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS });
    assert.equal(recovered.stage, "capped");
    assert.equal(recovered.triggered, true);
    assert.equal(h.created.length, 1);
    assert.equal(h.agents.get(h.created[0].id).provider, "codex");

    // Real cooldown preserved when all routes remain capped even if dispatch-slots.json is empty.
    const hCap = makeHarness(st, { oneChat: true });
    writeFileSync(hCap.capsPath, makeCapsFile(ALL_CAPPED, Date.now()), "utf8");
    writeFileSync(join(hCap.vsHome, "dispatch-slots.json"), JSON.stringify({ leases: [], stopped: [], notices: [] }), "utf8");
    const capCoord = hCap.makeCoordinator({ now: () => Date.now(), cappedRetryMs: 120_000 });
    const capLead = hCap.addLead("rn-lead-m3-real-cooldown", { status: "error" });
    const capFirst = await capCoord.evaluateLead(capLead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: quotaBoundaryState(capLead) });
    assert.equal(capFirst.stage, "capped-retry");
    st.mock.timers.tick(20_000);
    const capMid = await capCoord.evaluateLead(hCap.agents.get(capLead.id), { usedTokens: EARLY_TOKENS, capSignal: true });
    assert.equal(capMid.stage, "capped-retry");
    assert.equal(capMid.retryAttempt, 1, "real cooldown preserved when all pools are still capped");
    assert.ok(capMid.recheckInMs >= 95_000 && capMid.recheckInMs <= 105_000, `remaining cooldown preserved: ${capMid.recheckInMs}`);

    // Owner Stop while waiting on a slot cancels durable retry and never spawns even after slot frees.
    const hStop = makeHarness(st, { oneChat: true });
    const stopSlotsPath = join(hStop.vsHome, "dispatch-slots.json");
    writeFileSync(hStop.capsPath, makeCapsFile(nonCodex, Date.now()), "utf8");
    writeFileSync(stopSlotsPath, JSON.stringify({
      leases: [{ token: "tok-m3-stop", pool: "codex", role: "lead", unknown: true, until: Date.now() + 30 * 60_000, id: "rn-other-stop" }],
      stopped: [],
      notices: [],
    }), "utf8");
    const stopLead = hStop.addLead("rn-lead-m3-stop", { status: "error" });
    const stopRunner = makeMockRunner(hStop);
    const wStop = startTokenWatcher({
      runner: stopRunner,
      rootDir: hStop.dir,
      baseHome: hStop.vsHome,
      profilesPath: hStop.profilesPath,
      watchCapSignals: false,
      cappedRetryMs: 120_000,
      readEvents: () => [],
    });
    st.after(() => wStop.stop());

    stopRunner.emit({
      kind: "turn_ended",
      agentId: stopLead.id,
      agent: stopLead,
      outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(stopLead) } },
    });
    await waitUntil(() => hStop.agents.get(stopLead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");

    // Owner stops the lead.
    hStop.agents.get(stopLead.id).labels[OWNER_STOPPED_LABEL] = new Date(Date.now()).toISOString();
    stopRunner.emit({ kind: "agent", agent: hStop.agents.get(stopLead.id) });
    await waitUntil(() => hStop.agents.get(stopLead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");

    // Free slot and advance well past cooldown -> must never spawn.
    writeFileSync(stopSlotsPath, JSON.stringify({ leases: [], stopped: [], notices: [] }), "utf8");
    st.mock.timers.tick(300_000);
    await flush();
    assert.equal(hStop.created.length, 0, "owner Stop prevents revival even after slot frees and cooldown elapses");
  });
});

test("rn-abc539a540a5 M1: non-quota refusal during durable capped retry preserves bounded timer and recovers without bypassing caps", async (t) => {
  await t.test("MODEL_DISABLED on retry advances bounded durable retry (fast -> slow) and recovers automatically once re-enabled", async (st) => {
    const startMs = Date.parse("2027-01-02T06:00:00.000Z");
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
    const h = makeHarness(st, { oneChat: true });
    writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, startMs), "utf8");
    const lead = h.addLead("rn-lead-m1-refused-retry", { status: "idle" });
    const baseRunner = makeMockRunner(h);
    let modelDisabled = false;
    let createCalls = 0;

    const runner = {
      ...baseRunner,
      async createAgent(p) {
        createCalls++;
        if (modelDisabled) {
          throw Object.assign(new Error("model disabled"), { code: "MODEL_DISABLED", status: 403, spawnRefused: true });
        }
        return baseRunner.createAgent(p);
      },
    };

    const w = startTokenWatcher({
      runner,
      rootDir: h.dir,
      baseHome: h.vsHome,
      profilesPath: h.profilesPath,
      watchCapSignals: false,
      cappedRetryMs: 60_000,
      cappedRetryMaxAttempts: 3,
      cappedRetrySlowMs: 300_000,
      now: () => Date.now(),
      readEvents: () => [],
    });
    st.after(() => w.stop());

    // 1. Initial verified quota exit while all providers are capped -> durable retry count=1.
    runner.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "You've hit your limit", quota: true, quotaExhausted: quotaBoundaryState(lead) } },
    });
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "1");
    assert.equal(h.created.length, 0);

    // 2. Codex cap clears, but model is temporarily disabled -> retry hits MODEL_DISABLED.
    const nonCodex = ALL_CAPPED.filter((p) => p !== "codex");
    writeFileSync(h.capsPath, makeCapsFile(nonCodex, Date.now()), "utf8");
    modelDisabled = true;

    st.mock.timers.tick(61_000);
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "2");
    assert.equal(h.created.length, 0, "MODEL_DISABLED must not bypass refusal");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_HANDOFF_LABEL] ?? "", "", "handoff-capped un-stamped after refusal");
    const nextAfterAttempt2 = Date.parse(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL]);
    assert.ok(Number.isFinite(nextAfterAttempt2) && nextAfterAttempt2 > Date.now(), "durable next retry timestamp advanced");

    // 3. Another refusal reaches cappedRetryMaxAttempts=3 -> transitions to bounded slow interval (300_000ms).
    st.mock.timers.tick(61_000);
    await waitUntil(() => h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_COUNT_LABEL] === "3");
    assert.equal(h.created.length, 0);
    const nextAfterAttempt3 = Date.parse(h.agents.get(lead.id).labels[CAPPED_RETRY_NEXT_LABEL]);
    assert.ok(nextAfterAttempt3 - Date.now() >= 295_000, `slow mode interval persisted: ${nextAfterAttempt3 - Date.now()}ms`);

    // 4. Re-enable model; inside slow cooldown nothing spins, and once slow timer elapses it recovers automatically.
    modelDisabled = false;
    const callsBeforeSlowWait = createCalls;
    st.mock.timers.tick(61_000);
    await flush();
    assert.equal(createCalls, callsBeforeSlowWait, "slow retry cooldown respected (no fast spin)");
    assert.equal(h.created.length, 0);

    st.mock.timers.tick(245_000);
    await waitUntil(() => h.created.length === 1 && h.agents.get(lead.id)?.labels?.[CAPPED_RETRY_AT_LABEL] === "");
    assert.equal(h.created.length, 1, "recovered once automatically after slow retry timer fired");
    assert.equal(h.agents.get(h.created[0].id).provider, "codex");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "");
  });

  await t.test("coordinator returns capped-refused with cappedRetryPending=true on durable retry, respects owner Stop, and token-watch never drops timer while durable retry labels remain", async (st) => {
    const startMs = Date.parse("2027-01-02T07:00:00.000Z");
    st.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
    const h = makeHarness(st, { oneChat: true });
    writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED, startMs), "utf8");
    let refuseModel = false;
    const coord = h.makeCoordinator({
      now: () => Date.now(),
      cappedRetryMs: 60_000,
      cappedRetryMaxAttempts: 2,
      cappedRetrySlowMs: 180_000,
      createAgent: async (p) => {
        if (refuseModel) {
          throw Object.assign(new Error("model disabled"), { code: "MODEL_DISABLED", status: 403, spawnRefused: true });
        }
        return h.defaultCreateAgent(p);
      },
    });
    const lead = h.addLead("rn-lead-m1-coord", { status: "closed" });

    // Initial all-capped quota exit -> durable retry count=1.
    const r1 = await coord.evaluateLead(lead, { usedTokens: EARLY_TOKENS, quotaExit: true, quotaExhausted: quotaBoundaryState(lead) });
    assert.equal(r1.stage, "capped-retry");
    assert.equal(r1.cappedRetryPending, true);
    assert.equal(r1.retryAttempt, 1);

    // Clear codex cap, enable MODEL_DISABLED refusal, advance past cooldown -> capped-refused with cappedRetryPending=true.
    writeFileSync(h.capsPath, makeCapsFile(ALL_CAPPED.filter((p) => p !== "codex"), Date.now()), "utf8");
    refuseModel = true;
    st.mock.timers.tick(61_000);
    const r2 = await coord.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS });
    assert.equal(r2.stage, "capped-refused");
    assert.equal(r2.code, "MODEL_DISABLED");
    assert.equal(r2.cappedRetryPending, true, "existing durable retry stays pending on non-quota refusal");
    assert.equal(r2.cappedRetrySlow, true, "bounded slow mode engages at cappedRetryMaxAttempts");
    assert.equal(r2.recheckInMs, 180_000);
    assert.equal(r2.retryAttempt, 2);
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_COUNT_LABEL], "2");
    assert.equal(h.created.length, 0);

    // Owner Stop clears durable retry intent and blocks further retries.
    h.agents.get(lead.id).labels[OWNER_STOPPED_LABEL] = new Date(Date.now()).toISOString();
    refuseModel = false;
    st.mock.timers.tick(200_000);
    const rStopped = await coord.evaluateLead(h.agents.get(lead.id), { usedTokens: EARLY_TOKENS });
    assert.equal(rStopped.stage, "stopped");
    assert.equal(h.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "");
    assert.equal(h.created.length, 0);

    // token-watch defense-in-depth: if evaluateLead returns capped-refused without cappedRetryPending while
    // durable retry labels are still present, token-watch preserves a bounded timer instead of stranding the lead.
    const hDef = makeHarness(st, { oneChat: true });
    const defLead = hDef.addLead("rn-lead-m1-defense", {
      status: "idle",
      labels: {
        [CAPPED_RETRY_AT_LABEL]: new Date(Date.now() - 60_000).toISOString(),
        [CAPPED_RETRY_COUNT_LABEL]: "1",
        [CAPPED_RETRY_NEXT_LABEL]: new Date(Date.now() + 45_000).toISOString(),
      },
    });
    const defRunner = makeMockRunner(hDef);
    let evalCalls = 0;
    const stubCoord = {
      async evaluateLead() {
        evalCalls++;
        if (evalCalls === 1) {
          return { stage: "capped-refused", triggered: false, code: "MODEL_DISABLED", reason: "model disabled" };
        }
        return {
          stage: "capped",
          triggered: true,
          successorId: "rn-succ-def",
          retryLabels: { [CAPPED_RETRY_AT_LABEL]: "", [CAPPED_RETRY_COUNT_LABEL]: "", [CAPPED_RETRY_NEXT_LABEL]: "" },
        };
      },
    };
    const wDef = startTokenWatcher({
      runner: defRunner,
      rootDir: hDef.dir,
      baseHome: hDef.vsHome,
      profilesPath: hDef.profilesPath,
      coordinator: stubCoord,
      watchCapSignals: false,
      cappedRetryMs: 60_000,
      now: () => Date.now(),
      readEvents: () => [],
    });
    st.after(() => wDef.stop());

    defRunner.emit({ kind: "agent", agent: defLead });
    await waitUntil(() => evalCalls === 1);
    // Timer must still be armed for the remaining ~45s from CAPPED_RETRY_NEXT_LABEL.
    st.mock.timers.tick(46_000);
    await waitUntil(() => evalCalls === 2);
    assert.equal(evalCalls, 2, "token-watch preserved timer while durable retry labels remained and re-evaluated on schedule");
    // After recovery cleared retryLabels, no further timer fires.
    st.mock.timers.tick(120_000);
    await flush();
    assert.equal(evalCalls, 2, "timer cleared once durable retry intent cleared");
  });
});
