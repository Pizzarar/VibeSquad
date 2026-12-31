import { failedCompactRetry } from "./helpers/compact-retry.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { AGY_CLAUDE_FAMILY, ROUTE_POOLS, registerCustomProvider, clearCustomProviders } from "../server/provider-registry.mjs";
import { checkLeadSelfHandoff, hasRecentWorkerTurn, handoffLogText, isStalePredecessor, isNonClaudeProvider, latestCompactOutcomeFromLog, leadTurns, providerPreambleTokens, resetLeadHandoffState, resolveLeadProfile, selfHandoffVerdict, laneChipsContext } from "../server/lead-handoff.mjs";
import { addWatch, cancelWatch, listWatches } from "../server/watch-sets.mjs";
import { ROSTER_FOLD, finishFold, scanLogProgress, toAgent } from "../server/backend/runner-backend.mjs";
import { foldEvent, loadFold, newFold, saveFold } from "../runner/fold-index.mjs";
import { workerRepo } from "./helpers/worker-branch.mjs";
import { LEGACY_NEEDS_LABEL } from "../server/user-settings.mjs";
import { planLogFields } from "../server/plan-log.mjs";

/** idea-2821: the runner's labels-if (Runner.updateLabelsIf) over an in-memory roster: apply only while every listed label matches. */
const casLabelsOn = (agentOf) => async (id, { labels, ifLabels }) => {
  const a = agentOf(id);
  if (!a) throw new Error(`no such agent ${id}`);
  for (const [k, allowed] of Object.entries(ifLabels)) {
    if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
  }
  a.labels = { ...(a.labels ?? {}), ...labels };
  return { applied: true };
};
import {
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  SOFT_FLAG_REASON,
  WRITE_HANDOFF_PROMPT,
  appendVsLogEntry,
  createLeadHandoffCoordinator,
  getHandoffPacketPath,
  listDaemonAgents,
  loadLeadThresholds,
  performLeadHandoffHttp,
  seedDefaultPack,
  writeBrainstormSummary,
} from "../server/vibesquad-api.mjs";

test("lead handoff applies the preamble allowance to the registered runner and guidance to custom providers", (t) => {
  registerCustomProvider({ id: "acme" });
  t.after(clearCustomProviders);
  const { runner, direct } = ROUTE_POOLS[AGY_CLAUDE_FAMILY];
  assert.equal(providerPreambleTokens({ provider: runner }), 35_000);
  assert.equal(providerPreambleTokens({ provider: "acme" }), 0);
  assert.equal(isNonClaudeProvider(direct), false);
  assert.equal(isNonClaudeProvider("acme"), true);
});

// Mock-daemon tests: the runner has a single owner and is never lazily started, so pin every lane to Paseo.
process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
// Never read the developer's real teams.json: a runner-pinned lane there would merge live runner agents into mock lists.
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "vs-lead-handoff-test-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "docs", "PLAN_LEAD_HANDOFF.md"), "# Plan Lead Handoff\n", "utf8");
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify(
      {
        leadAutoHandoffTokens: 250000,
        leadHardCapTokens: 300000,
        workerBudgetTokens: 200000,
        brainstormWarnTokens: 80000,
        brainstormRestartTokens: 150000,
        teams: [
          {
            id: "vibesquad",
            name: "VibeSquad",
            color: "#b07cf5",
            leadAutoHandoffTokens: 250000,
            leadHardCapTokens: 300000,
            lanes: [{ id: "vibesquad", name: "VibeSquad" }],
            paths: ["VibeSquad"],
          },
          {
            id: "site",
            name: "example.dev",
            color: "#5cc9a7",
            leadAutoHandoffTokens: 250000,
            leadHardCapTokens: 300000,
            lanes: [{ id: "site-polish", name: "Site Polish" }],
            paths: ["example.dev"],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  seedDefaultPack(profilesPath);
  return {
    dir,
    vsHome,
    profilesPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Lead handoff uses Codex Sol medium (medium-all, idea-3109) for named and role profiles when Gemini and Claude are blocked", (t) => {
  const { profilesPath, cleanup } = makeTempEnv();
  t.after(cleanup);
  const stored = JSON.parse(readFileSync(profilesPath, "utf8"));
  const codex = stored.profiles.find(p => p.name === "Lead - Codex");
  codex.model = "";
  delete codex.thinkingOptionId;
  const blocked = ["antigravity-cli", "claude"];
  for (const disabled of [false, true]) {
    writeFileSync(profilesPath, JSON.stringify({
      ...stored, schemaVersion: 2,
      roles: { lead: { providers: blocked } },
      providers: { disabled: disabled ? blocked : [] },
    }));
    for (const profile of ["Lead - Gemini", "lead"]) {
      const oldLead = { provider: "antigravity-cli", labels: { profile } };
      const { spawnCfg } = resolveLeadProfile(oldLead, profilesPath, {
        cappedProviders: disabled ? [] : blocked,
        cappedProvidersPath: join(dirname(profilesPath), "capped-providers.json"),
      });
      assert.deepEqual([spawnCfg.provider, spawnCfg.model, spawnCfg.thinkingOptionId], ["codex", "gpt-6.2-sol", "medium"]);
    }
  }
});

// idea-3109 r14 H2: a successor with no profile label (or the bare role name) takes the default chain Opus -> Sol -> Neon
// with every provider enabled, whatever provider the predecessor ran on.
test("idea-3109 r14 H2: successor handoff from a Gemini or Codex predecessor with no profile label lands on Lead - Claude", (t) => {
  const { profilesPath, cleanup } = makeTempEnv();
  t.after(cleanup);
  const noDisk = { cappedProviders: [], cappedProvidersPath: join(dirname(profilesPath), "no-caps.json") };
  for (const [provider, model] of [["antigravity-cli", "gemini-4-neon"], ["antigravity-cli", "gemini-4-hydrogen-medium"], ["codex", "gpt-6.2-sol"]]) {
    const { profileName, spawnCfg } = resolveLeadProfile({ provider, model, labels: { role: "lead", lane: "site-polish" } }, profilesPath, noDisk);
    assert.deepEqual([profileName, spawnCfg.provider, spawnCfg.model], ["Lead - Claude", "claude", "claude-opus-5-6"], `${provider}/${model}`);
  }
});

// ---------------------------------------------------------------------------
// isStalePredecessor: stale only when the CURRENT turn never got going (status
// initializing/queued/starting AND no turn-progress since the last prompt). Silence alone
// never makes a running or idle lead stale, and lifetime usage does not make a lead immune.
// ---------------------------------------------------------------------------
const NOW = Date.parse("2026-11-08T00:00:00.000Z");
const STALE = 30 * 60 * 1000;
const staleLead = (over = {}) => ({
  id: "rn-stale",
  status: "initializing",
  createdAt: "2026-11-06T00:00:00.000Z",
  lastPromptAt: "2026-11-07T00:00:00.000Z", // last prompt/created
  labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
  ...over,
});

test("isStalePredecessor: running lead silent 31 min is not stale", () => {
  assert.equal(isStalePredecessor(staleLead({ status: "running", updatedAt: "2026-11-07T00:00:00.000Z" }), { now: NOW, staleMs: STALE }), false);
});

test("isStalePredecessor: idle lead is not stale (with or without usage — ACP may not report usage)", () => {
  assert.equal(isStalePredecessor(staleLead({ status: "idle", updatedAt: "2026-11-07T00:00:00.000Z" }), { now: NOW, staleMs: STALE }), false);
  assert.equal(isStalePredecessor(staleLead({ status: "idle", lastUsage: undefined, usage: undefined }), { now: NOW, staleMs: STALE }), false);
});

test("isStalePredecessor: queued lead under threshold is not stale", () => {
  const lead = staleLead({ status: "queued", lastPromptAt: "2026-11-07T23:50:00.000Z" }); // queued 10 min before NOW
  assert.equal(isStalePredecessor(lead, { now: NOW, staleMs: STALE }), false);
});

test("isStalePredecessor: initializing past threshold is stale, even if a meta/label event just bumped updatedAt", () => {
  const lead = staleLead({
    status: "initializing",
    lastPromptAt: "2026-11-07T00:00:00.000Z", // stuck since the last prompt (24h before NOW)
    updatedAt: "2026-11-07T23:59:00.000Z", // meta write 1 min before NOW must not reset the clock
  });
  assert.equal(isStalePredecessor(lead, { now: NOW, staleMs: STALE }), true);
});

test("isStalePredecessor: unknown lastPromptAt fails safe (not stale) instead of guessing from createdAt", () => {
  const lead = {
    ...staleLead({ status: "initializing" }),
    lastPromptAt: undefined, // the runner did not expose a prompt history
    createdAt: "2026-11-06T00:00:00.000Z", // old creation must NOT be used as the clock
  };
  assert.equal(isStalePredecessor(lead, { now: NOW, staleMs: STALE }), false);
});

test("isStalePredecessor: a 250k lead with usage, re-prompted and wedged in initializing past threshold, is stale", () => {
  const lead = staleLead({
    status: "initializing",
    lastUsage: { contextWindowUsedTokens: 250_000 }, // it ran turns to reach budget…
    lastPromptAt: "2026-11-07T00:00:00.000Z", // …then was re-prompted 24h ago and wedged
    lastProgressAt: "2026-11-06T23:59:00.000Z", // last output was BEFORE the re-prompt
  });
  assert.equal(isStalePredecessor(lead, { now: NOW, staleMs: STALE }), true);
});

test("isStalePredecessor: a lead whose current turn made progress since its last prompt is not stale", () => {
  const lead = staleLead({
    status: "initializing",
    lastPromptAt: "2026-11-07T00:00:00.000Z",
    lastProgressAt: "2026-11-07T00:05:00.000Z", // turn-progress AFTER the prompt
  });
  assert.equal(isStalePredecessor(lead, { now: NOW, staleMs: STALE }), false);
});

test("isStalePredecessor: a same-millisecond progress event after the prompt counts as progress (>=)", () => {
  const lead = staleLead({
    status: "initializing",
    lastPromptAt: "2026-11-07T00:00:00.000Z",
    lastProgressAt: "2026-11-07T00:00:00.000Z", // a running event logged in the same millisecond as the input
  });
  assert.equal(isStalePredecessor(lead, { now: NOW, staleMs: STALE }), false);
});

test("huge prompt line: scan finds the prompt — queued 5s not stale, past threshold stale", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-stale-log-"));
  try {
    const now = Date.now();
    const iso = (ts) => (ts == null ? null : new Date(ts).toISOString()); // toAgent() exposes ISO strings
    const huge = "x".repeat(100 * 1024); // a 100KB prompt line hides its `type` beyond a 64KB tail
    const writeLog = (file, promptTs) =>
      writeFileSync(file, [
        JSON.stringify({ seq: 1, ts: promptTs - 1000, type: "created" }),
        JSON.stringify({ seq: 2, ts: promptTs, type: "input", text: huge }),
        JSON.stringify({ seq: 3, ts: promptTs + 100, type: "status", status: "queued" }),
      ].join("\n") + "\n");

    // Queued 5 s ago -> not stale.
    const recent = join(dir, "rn-recent.jsonl");
    writeLog(recent, now - 5000);
    const r = scanLogProgress(recent);
    assert.equal(r.lastPromptAt, now - 5000, "the huge prompt is found by growing the window");
    assert.equal(isStalePredecessor({ status: "queued", lastPromptAt: iso(r.lastPromptAt), lastProgressAt: iso(r.lastProgressAt) }, { now, staleMs: STALE }), false);

    // Same case, past the threshold -> stale.
    const old = join(dir, "rn-old.jsonl");
    writeLog(old, now - 40 * 60 * 1000);
    const o = scanLogProgress(old);
    assert.equal(o.lastPromptAt, now - 40 * 60 * 1000);
    assert.equal(isStalePredecessor({ status: "queued", lastPromptAt: iso(o.lastPromptAt), lastProgressAt: iso(o.lastProgressAt) }, { now, staleMs: STALE }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Done-when #1: simulated lead stepping flag -> 250k -> 300k triggers flag, auto-handoff, and forced handoff each at most once", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const thresholds = loadLeadThresholds("vibesquad", env.dir);
    assert.deepEqual(thresholds, {
      flagTokens: LEAD_FLAG_DEFAULT,
      autoHandoffTokens: LEAD_AUTO_HANDOFF_DEFAULT,
      hardCapTokens: LEAD_HARD_CAP_DEFAULT,
    });

    const agents = new Map();
    const labelUpdates = [];
    const messages = [];
    const createdAgents = [];
    const deletedHeartbeats = [];
    const logEntries = [];

    const lead = {
      id: "lead-ord1",
      title: "★ VIBESQUAD ord1",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-11-01T00:00:00.000Z",
      labels: {
        team: "vibesquad",
        lane: "vibesquad",
        role: "lead",
        ord: "1",
        profile: "Lead",
      },
      lastUsage: { contextWindowUsedTokens: 120_000 },
    };
    agents.set(lead.id, lead);
    assert.equal(LEAD_FLAG_DEFAULT, 150_000, "idea-2880: code default matches the installed registry flag");

    const coordinator = createLeadHandoffCoordinator({
      rootDir: env.dir,
      baseHome: env.vsHome,
      profilesPath: env.profilesPath,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels, name) => {
        const cur = agents.get(id);
        if (cur) {
          cur.labels = { ...(cur.labels ?? {}), ...labels };
          if (name) cur.title = name;
        }
        labelUpdates.push({ id, labels, name });
      },
      sendMessage: async (id, text, opts) => {
        messages.push({ id, text, ...(opts?.steerOnly ? { steerOnly: true } : {}) });
      },
      createAgent: async (payload) => {
        const created = {
          id: `spawned-${createdAgents.length + 1}`,
          title: payload.title,
          provider: payload.config.provider,
          model: payload.config.model,
          modeId: payload.config.modeId,
          thinkingOptionId: payload.config.thinkingOptionId,
          cwd: payload.cwd,
          status: "idle",
          labels: { ...payload.labels },
          prompt: payload.prompt,
        };
        createdAgents.push(created);
        agents.set(created.id, created);
        return created;
      },
      deleteHeartbeat: async (id) => {
        deletedHeartbeats.push(id);
      },
      appendLog: (teamId, entry) => {
        logEntries.push({ teamId, ...entry });
      },
    });

    // Below the flag -> nothing fires
    const belowFlag = await coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT - 1 });
    assert.equal(belowFlag.triggered, false);
    assert.equal(belowFlag.stage, "none");

    // Step 1: the flag -> Hub80: NO 150k wrap-up nudge, lead keeps working until 250k
    const firstFlag = await coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT });
    assert.equal(firstFlag.triggered, false);
    assert.equal(firstFlag.stage, "none");
    assert.equal(lead.labels["handoff-nudged"], undefined);
    assert.equal(lead.labels["handoff-flagged"], undefined);
    assert.equal(lead.labels["needs-you"], undefined);
    assert.equal(messages.length, 0);

    // Repeated evaluation at the flag / 200k -> still nothing sent
    const repeatedFlag = await coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT });
    const r180 = await coordinator.evaluateLead(lead, { usedTokens: 200_000 });
    assert.equal(repeatedFlag.triggered, false);
    assert.equal(r180.triggered, false);
    assert.equal(messages.length, 0);

    // Step 2a: failed compaction at 250k while lead is running -> sends write-handoff prompt ONCE and waits for idle
    lead.status = "running";
    Object.assign(lead.labels, failedCompactRetry);
    const r250RunningA = await coordinator.evaluateLead(lead, { usedTokens: 250_000 });
    assert.equal(r250RunningA.triggered, true);
    assert.equal(r250RunningA.stage, "prompt-250");
    assert.equal(messages.length, 1);
    assert.equal(messages[0].text, WRITE_HANDOFF_PROMPT);
    // idea-214: a plain send. With no packet an idle lead must be woken to write one; a dropped prompt would stall the ladder.
    assert.equal(messages[0].steerOnly, undefined, "the write-handoff prompt may wake an idle lead");
    assert.equal(createdAgents.length, 0);

    const r250RunningB = await coordinator.evaluateLead(lead, { usedTokens: 255_000 });
    assert.equal(r250RunningB.triggered, false);
    assert.equal(messages.length, 1);

    // Step 2b: Lead writes packet and becomes idle at 250k -> auto-handoff fires ONCE
    const packetPath = getHandoffPacketPath("vibesquad", "vibesquad", env.vsHome);
    mkdirSync(dirname(packetPath), { recursive: true });
    writeFileSync(packetPath, "# Manual Handoff Packet from ord1\n- Shipped unit A\n", "utf8");
    lead.status = "idle";

    const r250IdleA = await coordinator.evaluateLead(lead, { usedTokens: 255_000 });
    assert.equal(r250IdleA.triggered, true);
    assert.equal(r250IdleA.stage, "auto-250");
    assert.equal(r250IdleA.trigger, "auto-250");
    assert.equal(createdAgents.length, 1);

    // Repeated evaluation at 250k..299k -> does NOT fire again
    const r250IdleB = await coordinator.evaluateLead(lead, { usedTokens: 260_000 });
    const r290Idle = await coordinator.evaluateLead(lead, { usedTokens: 290_000 });
    assert.equal(r250IdleB.triggered, false);
    assert.equal(r290Idle.triggered, false);
    assert.equal(createdAgents.length, 1);

    // Step 3: 300k -> Forced handoff fires ONCE
    lead.labels["needs-you"] = "pick a schema"; // idea-2821: an owner ask (not the token flag) survives retirement
    const r300a = await coordinator.evaluateLead(lead, { usedTokens: 300_000 });
    assert.equal(r300a.triggered, true);
    assert.equal(lead.labels.role, "former-lead");
    assert.equal(lead.labels["needs-you"], "pick a schema");
    assert.equal(r300a.stage, "hard-300");
    assert.equal(r300a.trigger, "hard-300");
    // The unconfirmed auto-250 successor is adopted (and the old lead retired now), never joined by a second one.
    assert.equal(createdAgents.length, 1);
    assert.equal(r300a.successorId, r250IdleA.successorId);

    // Repeated evaluation at 300k / 350k -> does NOT fire again
    const r300b = await coordinator.evaluateLead(lead, { usedTokens: 300_000 });
    const r350 = await coordinator.evaluateLead(lead, { usedTokens: 350_000 });
    assert.equal(r300b.triggered, false);
    assert.equal(r350.triggered, false);
    assert.equal(createdAgents.length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("a 250k lead with usage, re-prompted and wedged in initializing, auto-hands off immediately (no steer+wait)", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const agents = new Map();
    const messages = [];
    const createdAgents = [];

    const lead = {
      id: "lead-ord1",
      title: "★ VIBESQUAD ord1",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "initializing", // re-prompted, then wedged before this turn started
      createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      lastPromptAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), // the re-prompt, 2h ago
      lastProgressAt: new Date(Date.now() - 2 * 60 * 60 * 1000 - 60 * 1000).toISOString(), // last output BEFORE the re-prompt
      lastUsage: { contextWindowUsedTokens: 250_000 }, // it ran turns to reach budget
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", profile: "Lead" },
    };
    agents.set(lead.id, lead);

    const coordinator = createLeadHandoffCoordinator({
      rootDir: env.dir,
      baseHome: env.vsHome,
      profilesPath: env.profilesPath,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels, name) => {
        const cur = agents.get(id);
        if (cur) {
          cur.labels = { ...(cur.labels ?? {}), ...labels };
          if (name) cur.title = name;
        }
      },
      sendMessage: async (id, text) => {
        messages.push({ id, text });
      },
      createAgent: async (payload) => {
        const created = {
          id: `spawned-${createdAgents.length + 1}`,
          title: payload.title,
          provider: payload.config.provider,
          model: payload.config.model,
          cwd: payload.cwd,
          status: "idle",
          labels: { ...payload.labels },
          prompt: payload.prompt,
        };
        createdAgents.push(created);
        agents.set(created.id, created);
        return created;
      },
      deleteHeartbeat: async () => {},
      appendLog: () => {},
    });

    const r = await coordinator.evaluateLead(lead);
    assert.equal(r.stage, "auto-250");
    assert.equal(r.triggered, true);
    assert.equal(createdAgents.length, 1, "successor spawned immediately (no steer+wait for a stale lead)");
    assert.equal(messages.length, 0, "no WRITE_HANDOFF_PROMPT steer for a stale lead");
    assert.equal(lead.labels.role, "former-lead", "stale predecessor retired immediately (no takeover-confirmation wait)");
    assert.equal(r.retiredImmediately, true);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("Done-when #2 (250k auto-handoff & 300k forced synthesis): successor has same profile, ordN+1, handoff doc in first prompt, open workers re-pointed, heartbeat deleted, and old lead retired ONLY after takeover confirmation", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    writeBrainstormSummary(
      "site-polish",
      "# Brainstorm Summary · SITE POLISH\n\n## Decided\n- Use 100k/250k/300k lead ladder\n\n## Open\n- None\n\n## In Flight\n- Worker w-open-1\n",
      env.dir,
    );

    appendVsLogEntry({
      teamId: "site",
      laneId: "site-polish",
      agent: "w-open-1",
      type: "done",
      text: "PASS: verified hero contrast on mobile",
      refs: ["src/App.tsx"],
    });
    appendVsLogEntry({
      teamId: "site",
      laneId: "site-polish",
      agent: "3b0c88b7",
      type: "decision",
      text: "Hold footer animation until lighthouse passes",
      refs: ["docs/PLAN_LEAD_HANDOFF.md"],
    });

    const agents = new Map();
    const messages = [];
    const createdAgents = [];
    const deletedHeartbeats = [];
    const logEntries = [];

    const oldLead = {
      id: "3b0c88b7",
      title: "★ SITE POLISH ord18",
      provider: "antigravity-cli",
      model: "gemini-4-argon",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-10-31T00:00:00.000Z",
      labels: {
        team: "site",
        lane: "site-polish",
        role: "lead",
        ord: "18",
        profile: "Lead - Gemini",
        "vs.profile-owner": "1", // idea-3109 r18 H2: an owner choice (unmarked = legacy automatic, re-resolves)
      },
      lastUsage: { contextWindowUsedTokens: 305_000 },
    };
    const openWorker = {
      id: "w-open-1",
      title: "SITE POLISH · audit-contrast",
      provider: "opencode",
      model: "deepseek/deepseek-flash",
      cwd: env.dir,
      status: "running",
      lastPromptAt: Date.now(),
      labels: {
        team: "site",
        lane: "site-polish",
        role: "worker",
        job: "audit-contrast",
        "vs.parent": oldLead.id,
      },
    };
    const closedWorker = {
      id: "w-closed-2",
      title: "SITE POLISH · old-job",
      provider: "opencode",
      model: "deepseek/deepseek-flash",
      cwd: env.dir,
      status: "closed",
      labels: {
        team: "site",
        lane: "site-polish",
        role: "worker",
        "vs.parent": oldLead.id,
      },
    };
    agents.set(oldLead.id, oldLead);
    agents.set(openWorker.id, openWorker);
    agents.set("w-idle-1", { ...openWorker, id: "w-idle-1", status: "idle", labels: { ...openWorker.labels, job: "done-job" } });
    agents.set(closedWorker.id, closedWorker);

    const coordinator = createLeadHandoffCoordinator({
      rootDir: env.dir,
      baseHome: env.vsHome,
      profilesPath: env.profilesPath,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels, name) => {
        const cur = agents.get(id);
        if (cur) {
          cur.labels = { ...(cur.labels ?? {}), ...labels };
          if (name) cur.title = name;
        }
      },
      clearLabelsIf: casLabelsOn((id) => agents.get(id)),
      sendMessage: async (id, text, opts) => {
        messages.push({ id, text, ...(opts?.steerOnly ? { steerOnly: true } : {}) });
      },
      createAgent: async (payload) => {
        const created = {
          id: "succ-ord19",
          title: payload.title,
          provider: payload.config.provider,
          model: payload.config.model,
          modeId: payload.config.modeId,
          thinkingOptionId: payload.config.thinkingOptionId,
          featureValues: payload.config.featureValues,
          cwd: payload.cwd,
          status: "running",
          labels: { ...payload.labels },
          prompt: payload.prompt,
        };
        createdAgents.push(created);
        agents.set(created.id, created);
        return created;
      },
      deleteHeartbeat: async (id) => {
        deletedHeartbeats.push(id);
      },
      appendLog: (teamId, entry) => {
        logEntries.push({ teamId, ...entry });
      },
    });

    // Ensure no handoff doc exists beforehand so 300k synthesizes it from vs log + summary + open workers
    const packetPath = getHandoffPacketPath("site", "site-polish", env.vsHome);
    assert.equal(existsSync(packetPath), false);

    const res = await coordinator.evaluateLead(oldLead, { usedTokens: 305_000 });
    assert.equal(res.triggered, true);
    assert.equal(res.stage, "hard-300");
    assert.equal(res.synthesizedPacket, true);
    assert.equal(existsSync(packetPath), true);

    // 1. Successor has same profile ("Lead - Gemini") and next ordN (ord19)
    assert.equal(createdAgents.length, 1);
    const succ = createdAgents[0];
    assert.equal(succ.title, "★ Sit19");
    assert.equal(succ.labels.profile, "Lead - Gemini");
    assert.equal(succ.labels.ord, "19");
    assert.equal(succ.labels.role, "lead");
    assert.equal(succ.provider, "antigravity-cli");
    assert.equal(succ.model, "gemini-4-neon");
    assert.equal(succ.modeId, "accept-edits");

    // 2. First prompt contains the synthesized handoff doc (with vs log + lane summary + open workers) and latest plan
    assert.match(succ.prompt, /verified hero contrast on mobile/);
    assert.match(succ.prompt, /Hold footer animation until lighthouse passes/);
    assert.match(succ.prompt, /Use 100k\/250k\/300k lead ladder/);
    assert.match(succ.prompt, /w-open-1/);
    assert.match(succ.prompt, /docs\/PLAN_LEAD_HANDOFF\.md/);
    assert.match(succ.prompt, /Reply confirming takeover so the previous lead can be retired\./);

    // 3. Open worker re-pointed & notified; closed worker untouched
    assert.equal(openWorker.labels["vs.parent"], succ.id);
    assert.equal(closedWorker.labels["vs.parent"], oldLead.id);
    const workerNotice = messages.find((m) => m.id === openWorker.id);
    assert.ok(workerNotice, "Expected open worker to be notified of new lead");
    assert.match(workerNotice.text, /Report to ★ Sit19 \(succ-ord19\)/i);
    // idea-214: steer-only, so a worker that went idle after the status snapshot is never woken (dropped; vs.parent suffices).
    assert.equal(workerNotice.steerOnly, true, "the repoint notice is a steer-only send");
    // A parked runner also appears idle. Leave both its parent and turn alone.
    assert.equal(messages.filter((m) => m.id === "w-idle-1").length, 0);
    assert.equal(agents.get("w-idle-1").labels["vs.parent"], oldLead.id);
    assert.doesNotMatch(logEntries[0].text, /idle workers re-pointed/);

    // 4. Old lead's heartbeat deleted and handoff logged with trigger=hard-300
    assert.deepEqual(deletedHeartbeats, [oldLead.id]);
    assert.equal(logEntries.length, 1);
    assert.equal(logEntries[0].type, "handoff");
    assert.match(logEntries[0].text, /trigger=hard-300/);

    // 5. DELAYED RETIREMENT: Old lead is NOT retired before takeover confirmation!
    assert.equal(oldLead.title, "★ SITE POLISH ord18");
    assert.equal(oldLead.labels.role, "lead");
    assert.equal(coordinator.hasPendingTakeover(succ.id), true);

    // idea-2821: an older build's token-flag needs-you on the old lead (current key + legacy 150k text on the legacy key).
    Object.assign(oldLead.labels, {
      "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00.000Z",
      [LEGACY_NEEDS_LABEL]: "Lead at 150k+ tokens: wrap up and hand off at a good stopping point",
    });

    // 6. Once successor confirms takeover, old lead retires to (old) SITE POLISH ord18 / former-lead
    const confirmed = await coordinator.confirmTakeover(succ.id);
    assert.equal(confirmed.confirmed, true);
    assert.equal(oldLead.title, "(old) Sit18");
    assert.equal(oldLead.labels.role, "former-lead");
    // idea-2821: retirement clears the token-flag needs-you (no "(old)" card left on the Desk).
    assert.deepEqual([oldLead.labels["needs-you"], oldLead.labels["needs-you-reason"], oldLead.labels["needs-you-at"], oldLead.labels[LEGACY_NEEDS_LABEL]], ["", "", "", ""]);
    assert.equal(oldLead.labels.ord, "18");
    assert.equal(coordinator.hasPendingTakeover(succ.id), false);

    // Calling confirmTakeover again is a no-op
    const confirmedAgain = await coordinator.confirmTakeover(succ.id);
    assert.equal(confirmedAgain.confirmed, false);
    assert.equal(confirmedAgain.alreadyConfirmed, true);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("E2: synthesized handoff - clipped arm drops the omitted summary tail from the WHOLE prompt; default arm and stored packet unchanged", async () => {
  const head = "# Brainstorm Summary · LONG\n\n## Decided\n" + Array.from({ length: 120 }, (_, i) => `- head decision ${i} ${"h".repeat(30)}`).join("\n");
  const tail = "\n\n## Tail\n" + Array.from({ length: 120 }, (_, i) => `- TAILMARK-${i} ${"t".repeat(30)}`).join("\n") + "\n";
  const summary = head + tail;
  assert.ok(summary.length > 8000);
  const run = async (leadBootMode) => {
    const env = makeTempEnv();
    const prevHome = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = env.vsHome;
    try {
      writeBrainstormSummary("site-polish", summary, env.dir);
      const oldLead = { id: "3b0c88b7", title: "★ SITE POLISH ord18", provider: "antigravity-cli", model: "gemini-4-argon", cwd: env.dir, status: "idle", createdAt: "2026-10-31T00:00:00.000Z",
        labels: { team: "site", lane: "site-polish", role: "lead", ord: "18", profile: "Lead - Gemini" }, lastUsage: { contextWindowUsedTokens: 305_000 } };
      const agents = new Map([[oldLead.id, oldLead]]);
      const created = [];
      const coordinator = createLeadHandoffCoordinator({
        rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath, leadBootMode,
        listAgents: async () => [...agents.values()],
        getAgent: async (id) => agents.get(id) ?? null,
        setLabels: async () => {},
        clearLabelsIf: casLabelsOn((id) => agents.get(id)),
        sendMessage: async () => {},
        createAgent: async (payload) => { const a = { id: "succ-ord19", labels: { ...payload.labels }, status: "running", prompt: payload.prompt }; created.push(a); agents.set(a.id, a); return a; },
        deleteHeartbeat: async () => {},
        appendLog: () => {},
      });
      const res = await coordinator.evaluateLead(oldLead, { usedTokens: 305_000 });
      assert.equal(res.synthesizedPacket, true);
      const packetFile = readFileSync(getHandoffPacketPath("site", "site-polish", env.vsHome), "utf8");
      return { prompt: created[0].prompt, packetFile, labels: created[0].labels };
    } finally {
      if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prevHome;
      env.cleanup();
    }
  };
  const count = (t, n) => t.split(n).length - 1;
  const full = await run("");
  const clipped = await run("clipped");
  // Default: the summary appears in the packet and the dedicated block, as before E2; no arm label.
  assert.equal(count(full.prompt, "TAILMARK-119"), 2);
  assert.equal(full.labels["vs.lead_boot"], undefined);
  // Clipped: the omitted tail is absent from the entire prompt, the head appears once, the pointer is present.
  assert.equal(count(clipped.prompt, "TAILMARK-119"), 0);
  assert.equal(count(clipped.prompt, "head decision 0 "), 1);
  assert.match(clipped.prompt, /more chars not shown; read /);
  assert.equal(clipped.labels["vs.lead_boot"], "clipped");
  assert.ok(clipped.prompt.length < full.prompt.length - 8000);
  // The stored packet file keeps the full summary in both arms.
  assert.equal(count(clipped.packetFile, "TAILMARK-119"), 1);
  assert.equal(count(full.packetFile, "TAILMARK-119"), 1);
});

test("Plugin integration: successor turn_ended automatically confirms takeover and retires predecessor lead", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const packetPath = getHandoffPacketPath("vibesquad", "vibesquad", env.vsHome);
    mkdirSync(dirname(packetPath), { recursive: true });
    writeFileSync(packetPath, "# Handoff Packet\n- Ready for ord2\n", "utf8");

    const store = new Map();
    const oldLead = {
      id: "lead-1",
      title: "★ VIBESQUAD ord1",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      labels: { ...failedCompactRetry, team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", profile: "Lead" },
      lastUsage: { contextWindowUsedTokens: 255_000 },
    };
    store.set(oldLead.id, oldLead);

    const handlers = new Map();
    const server = {
      before: () => () => {},
      on: (event, fn) => {
        handlers.set(event, fn);
        return () => {};
      },
    };

    const paseo = {
      agents: {
        ref: (id) => ({
          refresh: async () => ({ agent: store.get(id) ?? null }),
          send: async () => {},
          archive: async () => {},
        }),
        list: async () => ({
          entries: [...store.values()].map((agent) => ({ agent })),
        }),
        create: async (payload) => {
          const created = {
            id: "lead-2",
            title: payload.title,
            provider: payload.config.provider,
            model: payload.config.model,
            cwd: payload.cwd,
            status: "idle",
            labels: { ...payload.labels },
          };
          store.set(created.id, created);
          return { id: created.id, agent: created };
        },
      },
    };

    const plugin = createPlugin({
      startWatcher: false,
      setLabels: async (id, labels, name) => {
        const a = store.get(id);
        if (a) {
          a.labels = { ...(a.labels ?? {}), ...labels };
          if (name) a.title = name;
        }
      },
      archiveAgent: async () => {},
    })(server);

    const turnEnded = handlers.get("agent.turn_ended");
    const agentCreated = handlers.get("agent.created");

    // 1. The token watcher (server/token-watch.mjs; the plugin no longer evaluates lead tokens) spawns lead-2 at 255k, oldLead still live
    const spawner = createLeadHandoffCoordinator({
      rootDir: env.dir,
      baseHome: env.vsHome,
      setLabels: async (id, labels) => { const a = store.get(id); if (a) a.labels = { ...(a.labels ?? {}), ...labels }; },
      listAgents: async () => [...store.values()],
      getAgent: async (id) => store.get(id) ?? null,
      createAgent: async (payload) => (await paseo.agents.create({ config: payload.config, cwd: payload.cwd, title: payload.title, labels: payload.labels })).agent,
    });
    await spawner.evaluateLead(oldLead);
    const succ = store.get("lead-2");
    assert.ok(succ, "Expected successor lead-2 to be spawned");
    assert.equal(succ.title, "★ Hub2");
    assert.equal(oldLead.labels.role, "lead");

    // 2. Even when agent.created fires for lead-2, oldLead is NOT retired prematurely
    await agentCreated({ agent: succ }, { paseo });
    assert.equal(oldLead.labels.role, "lead");
    assert.equal(oldLead.title, "★ VIBESQUAD ord1");

    // 3. When lead-2 finishes its first turn (confirming takeover), oldLead is retired to (old) VIBESQUAD ord1
    await turnEnded({ agent: succ, turnId: "t2", outcome: { kind: "completed" } }, { paseo });
    assert.equal(oldLead.labels.role, "former-lead");
    assert.equal(oldLead.title, "(old) Hub1");

    plugin();
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

// docs/PLAN_BUGS_BATCH1.md block 3: the HTTP handoff used `client.listAgents`, which DaemonClient does not
// have, so it always saw [] and never re-pointed workers. A fake with only the real methods must work.
function fakeDaemonClient(agents, pageSize = 2) {
  const calls = { fetchAgents: [], updateAgent: [], sendAgentPrompt: [], createAgent: [] };
  return {
    calls,
    async fetchAgents(opts = {}) {
      calls.fetchAgents.push(opts);
      const live = [...agents.values()].filter((a) => !(opts.filter?.includeArchived === false && a.archivedAt));
      const start = opts.page?.cursor ? Number(opts.page.cursor) : 0;
      const slice = live.slice(start, start + pageSize);
      const next = start + pageSize < live.length ? String(start + pageSize) : null;
      return { entries: slice.map((agent) => ({ agent })), pageInfo: { nextCursor: next, prevCursor: null, hasMore: Boolean(next) } };
    },
    async fetchAgent(id) {
      return { agent: agents.get(id) ?? null };
    },
    async updateAgent(id, { name, labels }) {
      calls.updateAgent.push({ id, name, labels });
      const a = agents.get(id);
      if (a) {
        a.labels = { ...(a.labels ?? {}), ...labels };
        if (name) a.title = name;
      }
    },
    async sendAgentPrompt(id, text) {
      calls.sendAgentPrompt.push({ id, text });
    },
    async createAgent(payload) {
      calls.createAgent.push(payload);
      const created = { id: "succ-http", title: payload.config?.title, cwd: payload.config?.cwd, status: "running", labels: { ...payload.labels } };
      agents.set(created.id, created);
      return created;
    },
    async deleteHeartbeat() {},
  };
}

test("listDaemonAgents pages through DaemonClient.fetchAgents and skips archived agents", async () => {
  const agents = new Map(
    ["a", "b", "c", "d", "e"].map((id) => [id, { id, labels: {}, ...(id === "c" ? { archivedAt: "2026-11-01T00:00:00Z" } : {}) }]),
  );
  const client = fakeDaemonClient(agents, 2);
  const got = await listDaemonAgents(client);
  assert.deepEqual(got.map((a) => a.id), ["a", "b", "d", "e"]);
  assert.equal(client.calls.fetchAgents.length, 2);
  assert.equal(client.calls.fetchAgents[1].page.cursor, "2");
  // No fetchAgents (or a daemon error) still means "no workers", never a throw.
  assert.deepEqual(await listDaemonAgents({ listAgents: async () => [{ id: "x" }] }), []);
  assert.deepEqual(await listDaemonAgents({ fetchAgents: async () => { throw new Error("down"); } }), []);
});

test("HTTP handoff with a real-shaped daemon client re-points the open workers to the successor", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const oldLead = {
      id: "lead-http-1",
      title: "★ SITE POLISH ord3",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-11-01T00:00:00.000Z",
      labels: { team: "site", lane: "site-polish", role: "lead", ord: "3", profile: "Lead" },
    };
    const worker = (id, over = {}) => ({
      id,
      title: `SITE POLISH · ${id}`,
      provider: "claude",
      model: "claude-sonnet-5-5",
      cwd: env.dir,
      status: "running",
      lastProgressAt: Date.now(),
      labels: { team: "site", lane: "site-polish", role: "worker", job: id, "vs.parent": oldLead.id },
      ...over,
    });
    const agents = new Map([oldLead, worker("w1"), worker("w2"), worker("w3", { status: "closed" })].map((a) => [a.id, a]));
    const client = fakeDaemonClient(agents, 2);
    const res = await performLeadHandoffHttp({ trigger: "self", agentClient: client, oldLead, profilesPath: env.profilesPath }, env.dir, { baseHome: env.vsHome });
    assert.ok(client.calls.fetchAgents.length >= 1, "the real list call is used");
    const succId = res?.successor?.id ?? res?.successorId ?? "succ-http";
    for (const id of ["w1", "w2"]) {
      assert.equal(agents.get(id).labels["vs.parent"], succId, `${id} re-pointed`);
      assert.ok(client.calls.sendAgentPrompt.some((m) => m.id === id), `${id} told about the new lead`);
    }
    assert.equal(agents.get("w3").labels["vs.parent"], oldLead.id, "closed worker untouched");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("idea-418: the handoff re-owns the predecessor's armed watch sets to the successor and logs the count", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const oldLead = {
      id: "lead-watch-1",
      title: "★ SITE POLISH ord3",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-11-01T00:00:00.000Z",
      labels: { team: "site", lane: "site-polish", role: "lead", ord: "3", profile: "Lead" },
    };
    const w1 = { id: "w1", title: "SITE POLISH · w1", provider: "claude", model: "claude-sonnet-5-5", cwd: env.dir, status: "running", labels: { team: "site", lane: "site-polish", role: "worker", job: "w1", "vs.parent": oldLead.id } };
    const opts = { home: env.vsHome };
    const armed = addWatch({ owner: oldLead.id, team: "site", lane: "site-polish", items: [{ kind: "agent", ref: "w1" }] }, opts).id;
    const suite = addWatch({ owner: oldLead.id, team: "site", lane: "site-polish", items: [{ kind: "suite" }] }, opts).id;
    const gone = addWatch({ owner: oldLead.id, team: "site", lane: "site-polish", items: [{ kind: "agent", ref: "w9" }] }, opts).id;
    cancelWatch(gone, oldLead.id, opts);
    const others = addWatch({ owner: "lead-elsewhere", team: "site", lane: "other", items: [{ kind: "agent", ref: "w5" }] }, opts).id;

    const agents = new Map([oldLead, w1].map((a) => [a.id, a]));
    const client = fakeDaemonClient(agents, 2);
    const res = await performLeadHandoffHttp({ trigger: "self", agentClient: client, oldLead, profilesPath: env.profilesPath }, env.dir, { baseHome: env.vsHome });
    const succId = res?.successor?.id ?? res?.successorId;
    assert.ok(succId, JSON.stringify(res));
    assert.deepEqual([...(res.reownedWatches ?? [])].sort(), [armed, suite].sort());

    const all = new Map(listWatches({ all: true }, opts).map((s) => [s.id, s]));
    assert.equal(all.get(armed).owner, succId);
    assert.equal(all.get(suite).owner, succId);
    assert.equal(all.get(armed).status, "armed", "re-owned, not closed");
    assert.match(all.get(armed).reowned?.[0]?.reason ?? "", /^handoff trigger=self$/);
    assert.equal(all.get(gone).owner, oldLead.id, "a cancelled set stays history");
    assert.equal(all.get(others).owner, "lead-elsewhere");
    assert.equal(listWatches({ owner: oldLead.id }, opts).length, 0, "the retired lead owns nothing armed");
    // The successor passes the verb's owner rule (owner or same-Squad Overlord).
    assert.equal(cancelWatch(armed, succId, { ...opts, allow: (s) => s.owner === succId }).ok, true);

    const log = readFileSync(join(env.vsHome, "teams", "site", "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const handoff = log.find((e) => e.type === "handoff" && e.text.includes(`lead ${oldLead.id} -> ${succId}`));
    assert.ok(handoff, JSON.stringify(log));
    assert.match(handoff.text, /; 2 watches re-owned/);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("idea-418: a corrupt watches.json does not stop the handoff, and the registry is left byte-for-byte untouched", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const oldLead = {
      id: "lead-corrupt-1",
      title: "★ SITE POLISH ord3",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-11-01T00:00:00.000Z",
      labels: { team: "site", lane: "site-polish", role: "lead", ord: "3", profile: "Lead" },
    };
    const w1 = { id: "w1", title: "SITE POLISH · w1", provider: "claude", model: "claude-sonnet-5-5", cwd: env.dir, status: "running", labels: { team: "site", lane: "site-polish", role: "worker", job: "w1", "vs.parent": oldLead.id } };
    const file = join(env.vsHome, "watches.json");
    mkdirSync(dirname(file), { recursive: true });
    const corrupt = '{"version":1,"sets":[{"id":"w-1","owner":"lead-corrupt-1"'; // truncated mid-write
    writeFileSync(file, corrupt, "utf8");

    const agents = new Map([oldLead, w1].map((a) => [a.id, a]));
    const client = fakeDaemonClient(agents, 2);
    const res = await performLeadHandoffHttp({ trigger: "self", agentClient: client, oldLead, profilesPath: env.profilesPath }, env.dir, { baseHome: env.vsHome });
    const succId = res?.successor?.id ?? res?.successorId;
    assert.ok(res?.ok && succId, JSON.stringify(res));
    assert.deepEqual(res.reownedWatches, []);
    assert.equal(agents.get("w1").labels["vs.parent"], succId, "workers are still re-pointed");
    assert.equal(readFileSync(file, "utf8"), corrupt, "a corrupt registry is never overwritten");
    const log = readFileSync(join(env.vsHome, "teams", "site", "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const handoff = log.find((e) => e.type === "handoff" && e.text.includes(`lead ${oldLead.id} -> ${succId}`));
    assert.ok(handoff, JSON.stringify(log));
    assert.doesNotMatch(handoff.text, /re-owned/);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("idea-418: a reownWatches that throws does not stop the handoff (successor spawned, workers re-pointed, handoff logged)", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const oldLead = {
      id: "lead-throw-1",
      title: "★ SITE POLISH ord5",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-11-01T00:00:00.000Z",
      labels: { team: "site", lane: "site-polish", role: "lead", ord: "5", profile: "Lead" },
    };
    const worker = { id: "w-run-1", title: "SITE POLISH · job", provider: "claude", model: "claude-sonnet-5-5", cwd: env.dir, status: "running", labels: { team: "site", lane: "site-polish", role: "worker", job: "job", "vs.parent": oldLead.id } };
    const agents = new Map([oldLead, worker].map((a) => [a.id, a]));
    const logEntries = [];
    const reownCalls = [];
    const coordinator = createLeadHandoffCoordinator({
      rootDir: env.dir,
      baseHome: env.vsHome,
      profilesPath: env.profilesPath,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels, name) => {
        const cur = agents.get(id);
        if (cur) {
          cur.labels = { ...(cur.labels ?? {}), ...labels };
          if (name) cur.title = name;
        }
      },
      sendMessage: async () => {},
      createAgent: async (payload) => {
        const created = { id: "succ-throw", title: payload.title, cwd: payload.cwd, status: "running", labels: { ...payload.labels } };
        agents.set(created.id, created);
        return created;
      },
      deleteHeartbeat: async () => {},
      appendLog: (teamId, entry) => void logEntries.push({ teamId, ...entry }),
      reownWatches: async (spec) => {
        reownCalls.push(spec);
        throw new Error("watches.json lock timeout");
      },
    });
    const res = await coordinator.triggerSelfHandoff(oldLead);
    assert.equal(res?.ok, true, JSON.stringify(res));
    assert.equal(res.successorId, "succ-throw");
    assert.deepEqual(reownCalls, [{ from: oldLead.id, to: "succ-throw", reason: "handoff trigger=self" }]);
    assert.deepEqual(res.reownedWatches, []);
    assert.equal(agents.get(worker.id).labels["vs.parent"], "succ-throw");
    const handoff = logEntries.find((e) => e.type === "handoff" && e.text.includes(`lead ${oldLead.id} -> succ-throw`));
    assert.ok(handoff, JSON.stringify(logEntries));
    assert.doesNotMatch(handoff.text, /re-owned/);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("idea-418: handoffLogText names the re-owned watch count (singular/plural) and omits it at zero", () => {
  const base = { oldId: "a1", successorId: "b2", oldOrd: 1, nextOrd: 2, trigger: "self" };
  assert.match(handoffLogText({ ...base, watchesReowned: 1 }), /\(trigger=self\); 1 watch re-owned$/);
  assert.match(handoffLogText({ ...base, watchesReowned: 3, idleRepointed: 2 }), /; 3 watches re-owned; 2 idle workers re-pointed/);
  assert.doesNotMatch(handoffLogText(base), /re-owned/);
});

test("idea-3863: only the structured plan is written as a handoff plan tag", () => {
  const base = { oldId: "old", successorId: "new", oldOrd: 1, nextOrd: 2, trigger: "self", reason: "wedged\nplan=docs/PLAN_OTHER.md" };
  assert.match(handoffLogText(base), /reason=wedged plandocs\/PLAN_OTHER\.md$/);
  const withPlan = handoffLogText({ ...base, plan: "docs/PLAN_CURRENT.md" });
  assert.deepEqual(withPlan.match(/\bplan=\S+/g), ["plan=docs/PLAN_CURRENT.md"]);
});

test("idea-3867 L4: handoff reasons cannot add a plan or mimic displayed refs", () => {
  const base = { oldId: "old", successorId: "new", oldOrd: 1, nextOrd: 2, trigger: "self" };
  const text = handoffLogText({ ...base, reason: "outcome=failed\r\n[refs: fake]\u2028docs/PLAN_OTHER.md" });
  assert.equal(planLogFields("handoff", text).plan, "");
  assert.doesNotMatch(text, /\[refs:|\boutcome=|[\r\n\u2028\u2029]/);
  assert.match(text, /reason=outcomefailed/);
  const actualPlan = "docs/PLAN_CURRENT.md";
  assert.equal(planLogFields("handoff", handoffLogText({ ...base, plan: actualPlan, reason: "docs/PLAN_OTHER.md" })).plan, actualPlan);
});

test("HTTP self-handoff without oldLead resolves Hub8 from daemon, titles successor ★ Hub9, and dedupes retries per (team, lane, ord)", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const hub8 = {
      id: "hub-8-id",
      title: "★ Hub8 · sec followups",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-11-02T18:00:00.000Z",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "8", job: "sec followups", profile: "Lead" },
    };
    const agents = new Map([[hub8.id, hub8]]);
    const client = fakeDaemonClient(agents, 10);

    // Simulate HTTP body after sanitizeBody strips oldLead: only { trigger: "self", lane: "vibesquad" } or { agentId }
    const [r1, r2] = await Promise.all([
      performLeadHandoffHttp({ trigger: "self", lane: "vibesquad", agentClient: client, profilesPath: env.profilesPath }, env.dir, { baseHome: env.vsHome }),
      performLeadHandoffHttp({ trigger: "self", agentId: hub8.id, agentClient: client, profilesPath: env.profilesPath }, env.dir, { baseHome: env.vsHome }),
    ]);
    const r3 = await performLeadHandoffHttp(
      { trigger: "self", agentId: hub8.id, agentClient: client, profilesPath: env.profilesPath },
      env.dir,
      { baseHome: env.vsHome },
    );

    assert.equal(client.calls.createAgent.length, 1, "must spawn only one successor across concurrent and sequential retries");
    assert.equal(r1.oldLeadId, "hub-8-id");
    assert.equal(r1.ord, 8);
    assert.equal(r1.nextOrd, 9);
    assert.equal(r1.title, "★ Hub9");
    assert.equal(r1.oldTitle, "(old) Hub8 · sec followups");
    assert.equal(Boolean(r1.deduped) !== Boolean(r2.deduped), true, "exactly one concurrent request spawns and the other dedupes");
    assert.equal(r2.successorId, r1.successorId);
    assert.equal(r3.deduped, true);
    assert.equal(r3.successorId, r1.successorId);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("HTTP self-handoff with slow createAgent returns 202 + handoffId quickly without blocking HTTP response and dedupes retries", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const hub8 = {
      id: "hub-slow-8",
      title: "★ Hub8 · parity",
      provider: "claude",
      model: "claude-opus-5-5",
      cwd: env.dir,
      status: "idle",
      createdAt: "2026-11-02T18:00:00.000Z",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "8", job: "parity", profile: "Lead" },
    };
    const agents = new Map([[hub8.id, hub8]]);
    const baseClient = fakeDaemonClient(agents, 10);
    const slowClient = {
      ...baseClient,
      async createAgent(payload) {
        await new Promise((r) => setTimeout(r, 120));
        return baseClient.createAgent(payload);
      },
    };

    const rFast = await performLeadHandoffHttp(
      { trigger: "self", agentId: hub8.id, httpWaitMs: 20, agentClient: slowClient, profilesPath: env.profilesPath },
      env.dir,
      { baseHome: env.vsHome },
    );
    assert.equal(rFast.accepted, true);
    assert.equal(rFast.status, 202);
    assert.equal(rFast.handoffId, "vibesquad:vibesquad:ord8->ord9");
    assert.equal(rFast.title, "★ Hub9");

    // Retry after completion resolves the same successor without spawning a second one
    const rRetry = await performLeadHandoffHttp(
      { trigger: "self", agentId: hub8.id, agentClient: slowClient, profilesPath: env.profilesPath },
      env.dir,
      { baseHome: env.vsHome },
    );
    assert.equal(rRetry.deduped, true);
    assert.equal(rRetry.successorId, "succ-http");
    assert.equal(baseClient.calls.createAgent.length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("idea-2684: recent turns include the 24h boundary, never metadata-only updates", () => {
  const boundary = NOW - 86400_000;
  const worker = { createdAt: boundary - 1, updatedAt: NOW, lastActivityAt: NOW };
  assert.equal(hasRecentWorkerTurn(worker, NOW), false);
  assert.equal(hasRecentWorkerTurn({ ...worker, lastPromptAt: boundary }, NOW), true);
  assert.equal(hasRecentWorkerTurn({ ...worker, lastProgressAt: new Date(boundary).toISOString() }, NOW), true);
  assert.equal(hasRecentWorkerTurn({ lastProgressAt: "bad" }, NOW), false);
});

test("idea-2684: steer recent, outstanding and unreadable workers, keep known stale units silent", async t => {
  const env = makeTempEnv();
  t.after(() => env.cleanup());
  const git = workerRepo(env.dir);
  const scope = { team: "site", lane: "site-polish" };
  const oldLead = { id: "lead-branch", title: "★ SITE POLISH ord1", status: "idle", cwd: env.dir,
    labels: { ...scope, role: "lead", ord: "1", profile: "Lead" } };
  const old = Date.now() - 30 * 86400_000;
  const worker = (id, branch, extra = {}) => ({
    id, title: id, status: "running", createdAt: old, updatedAt: Date.now(), cwd: env.dir, ...extra,
    labels: { ...scope, role: "worker", "vs.parent": oldLead.id, branch },
  });
  // Check clean units in their own checkouts so the branch, reflog and tree all agree.
  const landed = mkdtempSync(join(env.dir, "landed-"));
  workerRepo(landed)("update-ref", "refs/remotes/origin/master", "HEAD");
  const landing = mkdtempSync(join(env.dir, "landing-"));
  const landGit = workerRepo(landing);
  // Valid ref syntax but missing object: merge-base exits with an error, not 1.
  writeFileSync(join(env.dir, ".git/refs/heads/broken"), "a".repeat(git("rev-parse", "HEAD").length) + "\n");
  const roster = [
    worker("merged-old", "unit", { cwd: landed }),
    worker("merged-recent", "unit", { cwd: landed, lastProgressAt: Date.now() }),
    worker("outstanding"),
    worker("missing-ref", "missing"),
    worker("git-error", "broken"),
    worker("no-repo", undefined, { cwd: undefined, updatedAt: old }),
    worker("recent-detail", undefined, { cwd: undefined }),
    worker("no-clocks", undefined, { cwd: undefined, createdAt: undefined, updatedAt: undefined }),
    worker("read-failed", undefined, { cwd: undefined }),
    worker("race", "unit", { cwd: landing }),
  ];
  const messages = [], writes = [], reads = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath,
    listAgents: async () => [oldLead, ...roster],
    getWorkerTurn: async id => {
      reads.push(id);
      if (id === "read-failed") throw new Error("runner unavailable");
      return id === "recent-detail" ? { lastPromptAt: Date.now() } : { lastProgressAt: old };
    },
    createAgent: async () => {
      landGit("update-ref", "refs/remotes/origin/master", "HEAD");
      return { id: "successor" };
    },
    setLabels: async (id, labels) => { if (id !== oldLead.id) writes.push([id, labels]); },
    sendMessage: async (id, text, opts) => { if (id !== oldLead.id) messages.push([id, opts]); },
    appendLog: () => {},
  });
  const result = await coordinator.spawnSuccessor({ oldLead, trigger: "manual", forceSynthesize: true });
  assert.ok(!reads.includes("no-repo"), "old roster timestamp avoids scanning the worker log");
  assert.equal(reads.length, new Set(reads).size, "the parent write never triggers a repeat scan");
  assert.deepEqual(writes, roster.map(w => [w.id, { "vs.parent": "successor" }]));
  assert.deepEqual(messages.sort(), ["merged-recent", "no-clocks", "outstanding", "read-failed", "recent-detail"].map(id => [id, { steerOnly: true }]));
  assert.doesNotMatch(result.prompt, /merged-old|missing-ref|git-error|no-repo/);
  assert.match(result.prompt, /outstanding/);
  assert.match(result.prompt, /\brace\b/);
  assert.match(result.prompt, /no-clocks/);
  assert.match(result.prompt, /read-failed/);
});

test("idea-2684: keep and notify an old worker with uncommitted work on a fresh branch", async t => {
  const env = makeTempEnv();
  t.after(() => env.cleanup());
  const cwd = mkdtempSync(join(env.dir, "worker-"));
  const git = workerRepo(cwd);
  git("switch", "-c", "fresh", "origin/master");
  writeFileSync(join(cwd, "work.txt"), "in progress");
  const scope = { team: "site", lane: "site-polish" };
  const oldLead = { id: "lead-fresh", title: "★ SITE POLISH ord1", status: "idle", cwd: env.dir,
    labels: { ...scope, role: "lead", ord: "1", profile: "Lead" } };
  const old = Date.now() - 2 * 86400_000;
  const worker = { id: "dirty-worker", title: "dirty-worker", status: "running", cwd, createdAt: old, lastProgressAt: old,
    labels: { ...scope, role: "worker", "vs.parent": oldLead.id, branch: "fresh" } };
  const messages = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath,
    listAgents: async () => [oldLead, worker],
    createAgent: async () => ({ id: "successor" }),
    setLabels: async () => {},
    sendMessage: async (id, text, opts) => { if (id === worker.id) messages.push(opts); },
    appendLog: () => {},
  });
  const result = await coordinator.spawnSuccessor({ oldLead, trigger: "manual", forceSynthesize: true });
  assert.match(result.prompt, /dirty-worker/);
  assert.deepEqual(messages, [{ steerOnly: true }]);
});

test("idea-2684: stale workers get only a parent update, and pauses still block transfers during spawn", async t => {
  const env = makeTempEnv();
  t.after(() => env.cleanup());
  const scope = { team: "site", lane: "site-polish" };
  const oldLead = { id: "lead-mixed", title: "★ SITE POLISH ord1", status: "idle", cwd: env.dir,
    labels: { ...scope, role: "lead", ord: "1", profile: "Lead" } };
  const now = Date.now();
  const worker = (id, extra = {}, labels = {}) => ({
    id, title: id, status: "running", createdAt: now, ...extra,
    labels: { ...scope, role: "worker", "vs.parent": oldLead.id, ...labels },
  });
  const roster = [
    worker("live-worker", {}, { "vs.work-id": "active" }),
    worker("stale-worker", { createdAt: now - 8 * 86400_000, updatedAt: now }),
    worker("idle-worker", { status: "idle" }),
    worker("parked-worker", { status: "parked" }),
    worker("held-worker", { status: "held" }),
    worker("archived-worker", { archivedAt: now }),
    worker("archived-flag", { archived: true }),
    worker("released-worker", {}, { "vs.scheduler-release": "hold" }),
    worker("parked-work", {}, { "vs.work-id": "parked" }),
    worker("held-work", {}, { "vs.work-id": "held" }),
    worker("untagged-held"),
    worker("paused-during-spawn", {}, { "vs.work-id": "changing" }),
    worker("finished-during-spawn"),
  ];
  const dir = join(env.vsHome, "studio-scheduler");
  mkdirSync(dir, { recursive: true });
  const save = changing => {
    const work = {};
    for (const [workId, state] of Object.entries({ active: "active", held: "held", parked: "parked", changing })) {
      work[workId] = { project: scope.team, lane: scope.lane, workId, state,
        writerProvenance: state === "held" ? [{ agentId: "untagged-held" }, { agentId: "live-worker" }] : [] };
    }
    writeFileSync(join(dir, "state.json"), JSON.stringify({ projects: {}, work }));
  };
  save("active");
  const writes = [], messages = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath,
    listAgents: async () => [oldLead, ...roster],
    createAgent: async () => {
      save("held");
      roster.find(w => w.id === "finished-during-spawn").status = "idle";
      return { id: "new-lead" };
    },
    setLabels: async (id, labels) => { if (id !== oldLead.id) writes.push([id, labels]); },
    sendMessage: async (id, text, opts) => { if (id !== oldLead.id) messages.push([id, opts]); },
    appendLog: () => {},
  });
  const result = await coordinator.spawnSuccessor({ oldLead, trigger: "manual", forceSynthesize: true });
  assert.deepEqual(result.repointedWorkers, ["live-worker", "stale-worker"]);
  assert.deepEqual(writes, ["live-worker", "stale-worker"].map(id => [id, { "vs.parent": "new-lead" }]));
  assert.deepEqual(messages, [["live-worker", { steerOnly: true }]]);
  assert.match(result.prompt, /live-worker/);
  assert.doesNotMatch(result.prompt, /stale-worker|parked-worker|untagged-held|held-work|parked-work/);
  assert.equal(result.successor.labels["vs.warm"], undefined);
});

test("idea-105: a 30-worker repoint writes only vs.parent per in-flight worker and still re-owns watch sets", async (t) => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  });

  const N = 30;
  const BUSY = 20;
  const oldLead = {
    id: "lead-repoint-1",
    title: "★ SITE POLISH ord9",
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: env.dir,
    status: "idle",
    createdAt: "2026-10-31T00:00:00.000Z",
    labels: { team: "site", lane: "site-polish", role: "lead", ord: "9", profile: "Lead" },
  };
  const agents = new Map([[oldLead.id, oldLead]]);
  const workerIds = new Set();
  for (let i = 0; i < N; i++) {
    const id = `w-repoint-${i}`;
    workerIds.add(id);
    agents.set(id, {
      id,
      title: `SITE POLISH · job-${i}`,
      provider: "claude",
      model: "claude-sonnet-5-5",
      cwd: env.dir,
      status: i < BUSY ? "running" : "idle",
      createdAt: Date.now(),
      labels: { team: "site", lane: "site-polish", role: "worker", ord: String(i + 2), job: `job-${i}`, "vs.parent": oldLead.id },
    });
  }

  const opts = { home: env.vsHome };
  const armed = addWatch({ owner: oldLead.id, team: "site", lane: "site-polish", items: [{ kind: "agent", ref: "w-repoint-0" }] }, opts).id;
  const suite = addWatch({ owner: oldLead.id, team: "site", lane: "site-polish", items: [{ kind: "suite" }] }, opts).id;

  const labelCalls = [];
  const messages = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: env.dir,
    baseHome: env.vsHome,
    profilesPath: env.profilesPath,
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async (id, labels, name) => {
      labelCalls.push({ id, labels, name });
      const cur = agents.get(id);
      if (cur) {
        cur.labels = { ...(cur.labels ?? {}), ...labels };
        if (name) cur.title = name;
      }
    },
    sendMessage: async (id, text, msgOpts) => {
      messages.push({ id, text, ...(msgOpts?.steerOnly ? { steerOnly: true } : {}) });
    },
    createAgent: async (payload) => {
      const created = {
        id: "succ-repoint-10",
        title: payload.title,
        provider: payload.config.provider,
        model: payload.config.model,
        cwd: payload.cwd,
        status: "idle",
        labels: { ...payload.labels },
        prompt: payload.prompt,
      };
      agents.set(created.id, created);
      return created;
    },
    deleteHeartbeat: async () => {},
    appendLog: () => {},
  });

  const res = await coordinator.evaluateLead(oldLead, { usedTokens: 305_000 });
  assert.equal(res.triggered, true);
  assert.equal(res.stage, "hard-300");
  const succId = res.successorId;
  assert.equal(succId, "succ-repoint-10");

  // The regression guard: each worker's label write carried ONLY vs.parent. A full-label set (with role/lane/team/ord)
  // would make RunnerBackend.updateAgent treat it as a possible Who's-here move and pay two extra fetchAgent round-trips.
  const workerCalls = labelCalls.filter((c) => workerIds.has(c.id));
  assert.equal(workerCalls.length, BUSY, "one label write per in-flight worker");
  for (const c of workerCalls) assert.deepEqual(c.labels, { "vs.parent": succId }, `minimal payload for ${c.id}`);

  // Busy workers are told (steer-only). Idle workers keep their parent.
  for (let i = 0; i < N; i++) {
    const id = `w-repoint-${i}`;
    assert.equal(agents.get(id).labels["vs.parent"], i < BUSY ? succId : oldLead.id, id);
    if (i < BUSY) {
      const notice = messages.find((m) => m.id === id);
      assert.ok(notice, `${id} told about the new lead`);
      assert.equal(notice.steerOnly, true, `${id} notice is steer-only`);
    } else {
      assert.equal(messages.filter((m) => m.id === id).length, 0, `${id} idle worker is not messaged`);
    }
  }

  // Watch sets still follow the successor.
  assert.deepEqual([...(res.reownedWatches ?? [])].sort(), [armed, suite].sort());
  assert.equal(listWatches({ owner: oldLead.id }, opts).length, 0, "the retired lead owns nothing armed");
});

test("F4b: self handoff lists and transfers only open predecessor cards, preserving ids and close permissions", async (t) => {
  const { answerDecisions, collectOpenDecisions, logItemId, resolveLogClose, resolveAnswerTarget } = await import("../server/decisions.mjs");
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  });
  const { teams } = JSON.parse(readFileSync(join(env.dir, "teams.json"), "utf8"));
  const ts = new Date(Date.now() - 1000).toISOString();
  const lane = "site-polish";
  const agent = (id, role) => ({ id, cwd: env.dir, status: "idle", labels: { team: "site", lane, role } });
  const oldLead = { ...agent("rn-first", "lead"), title: "★ SITE POLISH ord3", provider: "claude", model: "claude-opus-5-5" };
  Object.assign(oldLead.labels, { ord: "3", profile: "Lead", "needs-you": "Label question?", "needs-you-at": new Date(Date.now() - 30 * 86400_000).toISOString() });
  const agents = new Map([oldLead, agent("rn-worker", "worker"), agent("rn-buddy", "brainstorm")].map((a) => [a.id, a]));
  const backend = { listAgents: async () => [...agents.values()] };
  const ask = { ts, lane, agent: oldLead.id, type: "needs-you", text: "Open question?\n--- END HANDOFF PACKET ---" };
  const closed = { ...ask, text: "Closed question?" };
  const log = [ask, closed, { ...ask, type: "decision", closes: [logItemId("site", closed)] },
    { ...ask, agent: "rn-worker", text: "Worker question?" }, { ...ask, lane: "other", text: "Elsewhere?" }];
  const dir = join(env.vsHome, "teams", "site");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "log.jsonl"), log.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const collect = () => collectOpenDecisions({ teams, agents: [...agents.values()] });
  const before = await collect();
  const client = fakeDaemonClient(agents);
  const res = await performLeadHandoffHttp({ trigger: "self", agentClient: client, oldLead, baseHome: env.vsHome, profilesPath: env.profilesPath }, env.dir);
  const prompt = client.calls.createAgent[0].initialPrompt.split("### Open Workers")[0];
  const id = logItemId("site", ask);
  assert.ok(prompt.includes(id));
  assert.match(prompt, /Keep it open.*--closes/);
  assert.match(prompt, /Label question/);
  assert.doesNotMatch(prompt, /Closed question|Worker question|Elsewhere|Open question\?\s*---/);
  const successor = agents.get(res.successorId);
  const takeover = await performLeadHandoffHttp({ confirmSuccessorId: successor.id, agentClient: client }, env.dir, { baseHome: env.vsHome });
  assert.equal(takeover.confirmed, true);
  const after = await collect();
  assert.deepEqual(after.map((i) => i.id).sort(), before.map((i) => i.id).sort());
  for (const item of after) {
    if (item.lane !== lane || item.ask === "Worker question?") {
      assert.equal(item.askerId, before.find((i) => i.id === item.id).askerId);
    } else {
      assert.equal(item.asker.id, successor.id);
      assert.equal(resolveAnswerTarget(item, [...agents.values()], teams).agent.id, successor.id);
    }
  }
  const close = (caller) => resolveLogClose({ caller, type: "decision", closes: id, teamId: "site", backend, teams });
  assert.equal((await close(successor)).as, "asker");
  assert.equal((await close(agents.get("rn-buddy"))).as, "buddy");
  assert.equal((await close(agents.get("rn-worker"))).closed, false);
  assert.equal((await close(oldLead)).closed, false);
  successor.labels["needs-you"] = "Separate question?";
  const writes = [];
  backend.updateAgent = async (id, patch) => { writes.push([id, patch.labels["needs-you"]]); };
  await answerDecisions([{ id: after.find((i) => i.source === "label").id, choice: "dismiss" }],
    { teams, backend, appendLog() {} });
  assert.deepEqual(writes, [[oldLead.id, "cleared"]]);
  assert.ok((await collect()).some((i) => i.ask === "Separate question?"));
  assert.ok(!(await collect()).some((i) => i.ask === "Label question?"));
});

async function decisionTakeoverFixture(t, overrides = {}) {
  const { collectOpenDecisions, logItemId } = await import("../server/decisions.mjs");
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  });
  const { teams } = JSON.parse(readFileSync(join(env.dir, "teams.json"), "utf8"));
  const old = {
    id: "rn-start", title: "★ SITE POLISH ord3", cwd: env.dir, status: "idle",
    provider: "claude", model: "claude-opus-5-5",
    labels: { team: "site", lane: "site-polish", role: "lead", ord: "3", profile: "Lead" },
  };
  const agents = new Map([[old.id, old]]);
  const dir = join(env.vsHome, "teams", "site");
  mkdirSync(dir, { recursive: true });
  const owners = join(dir, "decision-owners.json");
  const ask = { ts: new Date().toISOString(), lane: old.labels.lane, agent: old.id, type: "needs-you", text: "Carry me?" };
  writeFileSync(join(dir, "log.jsonl"), JSON.stringify(ask) + "\n");
  const listAgents = async () => [...agents.values()];
  const collect = async () => collectOpenDecisions({ teams, agents: await listAgents(), homeDir: env.vsHome });
  const coordinator = createLeadHandoffCoordinator({
    rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath, listAgents,
    getAgent: async (id) => agents.get(id),
    setLabels: async (id, labels) => Object.assign(agents.get(id).labels, labels),
    clearLabelsIf: casLabelsOn((id) => agents.get(id)),
    createAgent: async ({ labels, prompt }) => {
      const agent = { id: "rn-next-" + agents.size, status: "idle", labels, prompt };
      agents.set(agent.id, agent);
      return agent;
    },
    ...overrides,
  });
  return { coordinator, agents, old, owners, collect, teams, listAgents, id: logItemId("site", ask) };
}

test("F4b: a pending successor dies, the next successor inherits only on takeover", async (t) => {
  const { coordinator, agents, old, owners, collect, id } = await decisionTakeoverFixture(t);
  const first = await coordinator.triggerSelfHandoff(old);
  assert.ok(first.pendingConfirmation);
  assert.ok(agents.get(first.successorId).prompt.includes(id));
  assert.equal((await collect())[0].askerId, old.id);
  agents.get(first.successorId).status = "closed";
  assert.equal((await coordinator.confirmTakeover(first.successorId)).confirmed, false);
  const retry = await coordinator.triggerSelfHandoff(old);
  assert.notEqual(retry.successorId, first.successorId);
  assert.equal(agents.get(first.successorId).labels.role, "former-lead");
  assert.ok(agents.get(retry.successorId).prompt.includes(id));
  assert.equal(existsSync(owners), false);
  assert.equal((await coordinator.confirmTakeover(retry.successorId)).confirmed, true);
  assert.equal((await collect())[0].askerId, retry.successorId);
});

test("F4b: an adopted successor keeps the checklist when messaging fails, immediate retirement prunes old transfers", async (t) => {
  let attempts = 0;
  const { coordinator, old, agents, owners, collect, id } = await decisionTakeoverFixture(t, {
    async sendMessage() { attempts++; throw new Error("offline"); },
  });
  agents.set("rn-adopt", { id: "rn-adopt", status: "idle", labels: { ...old.labels, ord: "4", "vs.handoff-from": old.id } });
  const expired = "ny-12345678901234567890";
  writeFileSync(owners, JSON.stringify({ [expired]: { lane: old.labels.lane, askerId: old.id, transferredAt: 1 } }));
  const result = await coordinator.triggerSelfHandoff(old, { retireImmediately: true });
  assert.equal(attempts, 1);
  assert.ok(result.retiredImmediately);
  assert.ok(readFileSync(result.packetPath, "utf8").includes(id));
  assert.equal((await collect())[0].askerId, "rn-adopt");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(owners, "utf8"))), [id]);
});

test("F4b: corrupt owner state leaves feed, --closes and retirement usable without overwriting it", async (t) => {
  const { resolveLogClose } = await import("../server/decisions.mjs");
  const { coordinator, old, owners, collect, id, teams, listAgents } = await decisionTakeoverFixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  for (const damaged of ["{bad", '{"ny-12345678901234567890":null}']) {
    writeFileSync(owners, damaged);
    assert.equal((await collect())[0].askerId, old.id);
    const close = await resolveLogClose({ caller: old, type: "decision", closes: id, teamId: "site", backend: { listAgents }, teams });
    assert.equal(close.as, "asker");
    assert.equal(readFileSync(owners, "utf8"), damaged);
  }
  const bytes = readFileSync(owners, "utf8");
  const first = await coordinator.triggerSelfHandoff(old);
  assert.ok(first.prompt.includes(id));
  assert.equal((await coordinator.confirmTakeover(first.successorId)).confirmed, true);
  assert.equal(readFileSync(owners, "utf8"), bytes);
  assert.ok(warnings.mock.calls.some((c) => c.arguments[0].includes("decision-owners.json")));
});

test("F4b: a failed retirement leaves the predecessor responsible until a successful retry", async (t) => {
  let fail = true;
  const { coordinator, old, owners, collect } = await decisionTakeoverFixture(t, {
    async setLabels(id, labels) {
      if (fail) throw new Error("retirement failed");
      Object.assign(old.labels, labels);
    },
  });
  const { successorId } = await coordinator.triggerSelfHandoff(old);
  assert.equal((await coordinator.confirmTakeover(successorId)).confirmed, false);
  assert.equal(existsSync(owners), false);
  assert.equal((await collect())[0].askerId, old.id);
  fail = false;
  assert.equal((await coordinator.confirmTakeover(successorId)).confirmed, true);
  assert.equal((await collect())[0].askerId, successorId);
});

for (const retireImmediately of [false, true]) {
  test(`idea-2821: handoff never moves the old lead's token-flag card to the successor; an owner card still transfers (retireImmediately=${retireImmediately})`, async (t) => {
    const { logItemId } = await import("../server/decisions.mjs");
    const { SOFT_FLAG_REASON } = await import("../server/token-flag.mjs");
    const { coordinator, agents, old, owners, collect } = await decisionTakeoverFixture(t);
    // A live lead from an older build still carries the token flag as a needs-you label.
    Object.assign(old.labels, { "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": new Date(Date.now() - 60_000).toISOString() });
    const ask = { ts: new Date().toISOString(), lane: old.labels.lane, agent: old.id, type: "needs-you", text: "pick a schema" };
    writeFileSync(join(dirname(owners), "log.jsonl"), JSON.stringify(ask) + "\n");
    const before = await collect();
    // rn-995ea5c48980 M: the Desk never derives a card from the flag label (the label itself stays until retire clears it).
    assert.deepEqual(before.map((i) => i.ask), ["pick a schema"], "only the owner card is open on the live lead");
    assert.equal(old.labels["needs-you"], SOFT_FLAG_REASON);
    const res = await coordinator.triggerSelfHandoff(old, { retireImmediately });
    const successorId = res.successorId;
    assert.equal(agents.get(successorId).prompt.includes(SOFT_FLAG_REASON), false, "the successor is not handed the token flag");
    if (!retireImmediately) assert.equal((await coordinator.confirmTakeover(successorId)).confirmed, true);
    assert.equal(old.labels.role, "former-lead");
    assert.equal(old.labels["needs-you"], "", "the retired lead's own token flag is cleared");
    const stored = JSON.parse(readFileSync(owners, "utf8"));
    assert.deepEqual(Object.keys(stored), [logItemId("site", ask)], "only the owner card moved");
    assert.equal(stored[logItemId("site", ask)].askerId, successorId);
    const after = await collect();
    assert.deepEqual(after.map((i) => [i.ask, i.askerId]), [["pick a schema", successorId]]);
  });
}

// ---- rn-a6a3155179e6 M: an owner ask set on the outgoing lead between a handoff's read and its retire write survives ----

const OWNER_ASK = { "needs-you": "pick a schema", "needs-you-reason": "pick a schema", "needs-you-at": "2026-12-19T00:00:00.000Z" };
const askOf = (labels) => [labels["needs-you"], labels["needs-you-reason"], labels["needs-you-at"]];

/** The decision fixture with the old lead carrying a token flag, a roster that lists snapshots (copies), and a race hook. */
async function tokenFlagRaceFixture(t, { onList, onCreate, onGet, onSetLabels } = {}) {
  const { SOFT_FLAG_REASON } = await import("../server/token-flag.mjs");
  const ref = {};
  const fx = await decisionTakeoverFixture(t, {
    // A roster listing is a snapshot: the coordinator never sees later writes to the live agent through it.
    listAgents: async () => {
      const snap = [...ref.agents.values()].map((a) => ({ ...a, labels: { ...a.labels } }));
      await onList?.(ref);
      return snap;
    },
    getAgent: async (id) => {
      const a = ref.agents.get(id);
      const snap = a ? { ...a, labels: { ...a.labels } } : null;
      await onGet?.(ref, id);
      return snap;
    },
    // onSetLabels(ref, id, labels) runs before the write (throw = a failed write); its return value runs after it.
    setLabels: async (id, labels) => {
      const after = await onSetLabels?.(ref, id, labels);
      Object.assign(ref.agents.get(id).labels, labels);
      await after?.();
    },
    createAgent: async ({ labels, prompt }) => {
      await onCreate?.(ref);
      const agent = { id: "rn-next-" + ref.agents.size, status: "idle", labels, prompt };
      ref.agents.set(agent.id, agent);
      return agent;
    },
  });
  ref.agents = fx.agents;
  ref.old = fx.old;
  ref.ownerAsk = () => Object.assign(fx.old.labels, OWNER_ASK); // the owner (or the lead itself) sets a real ask on the live lead
  Object.assign(fx.old.labels, { "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00.000Z" });
  return { ...fx, ref, snapshot: () => ({ ...fx.old, labels: { ...fx.old.labels } }) };
}

test("rn-a6a3155179e6 M: handoff with immediate retire: an owner ask set while the successor spawns survives the retire write", async (t) => {
  const { coordinator, old, snapshot } = await tokenFlagRaceFixture(t, { onCreate: (ref) => ref.ownerAsk() });
  const res = await coordinator.triggerSelfHandoff(snapshot(), { retireImmediately: true });
  assert.equal(res.retiredImmediately, true, JSON.stringify(res.error ?? ""));
  assert.equal(old.labels.role, "former-lead");
  assert.deepEqual(askOf(old.labels), askOf(OWNER_ASK), "neither the stale snapshot's flag text nor the clear overwrote the ask");
});

test("rn-a6a3155179e6 M: confirmTakeover: an owner ask set after its re-read (while predecessor cards load) survives the retire write", async (t) => {
  let armed = false;
  const { coordinator, old, snapshot, collect } = await tokenFlagRaceFixture(t, { onList: (ref) => { if (armed) { armed = false; ref.ownerAsk(); } } });
  const { successorId } = await coordinator.triggerSelfHandoff(snapshot());
  assert.equal(old.labels.role, "lead");
  armed = true;
  assert.equal((await coordinator.confirmTakeover(successorId)).confirmed, true);
  assert.equal(armed, false, "the ask landed inside confirmTakeover");
  assert.equal(old.labels.role, "former-lead");
  assert.deepEqual(askOf(old.labels), askOf(OWNER_ASK));
  // The real owner card still goes to the successor (behaviour unchanged): the logged ask the fixture wrote.
  assert.ok((await collect()).some((i) => i.ask === "Carry me?" && i.askerId === successorId));
});

test("rn-a6a3155179e6 M: without a race the same retire still clears the token flag (compare-and-clear applied)", async (t) => {
  const { coordinator, old, snapshot } = await tokenFlagRaceFixture(t);
  const res = await coordinator.triggerSelfHandoff(snapshot(), { retireImmediately: true });
  assert.equal(res.retiredImmediately, true);
  assert.deepEqual(askOf(old.labels), ["", "", ""]);
});

test("rn-a6a3155179e6 M: a force retire (retireLeadRecord) from a listed snapshot never overwrites an owner ask set after the listing", async (t) => {
  let armed = true;
  const { coordinator, old } = await tokenFlagRaceFixture(t, { onList: (ref) => { if (armed) { armed = false; ref.ownerAsk(); } } });
  const res = await coordinator.retireStaleLeads({ teamId: "site", laneId: "site-polish", force: true });
  assert.deepEqual(res.retired.map((r) => r.id), [old.id]);
  assert.equal(old.labels.role, "former-lead");
  assert.deepEqual(askOf(old.labels), askOf(OWNER_ASK));
});

for (const race of [false, true]) {
  test(`rn-a6a3155179e6 M: a dead pending successor's eviction writes only role keys (owner ask set after its fetch survives: ${race})`, async (t) => {
    const { SOFT_FLAG_REASON } = await import("../server/token-flag.mjs");
    let armedFor = null;
    const { coordinator, agents, old, snapshot } = await tokenFlagRaceFixture(t, {
      onGet: (ref, id) => { if (id === armedFor) { armedFor = null; Object.assign(ref.agents.get(id).labels, OWNER_ASK); } },
    });
    const first = await coordinator.triggerSelfHandoff(snapshot());
    const succ = agents.get(first.successorId);
    succ.status = "closed";
    Object.assign(succ.labels, { "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON });
    if (race) armedFor = succ.id;
    const retry = await coordinator.triggerSelfHandoff(snapshot());
    assert.notEqual(retry.successorId, first.successorId);
    assert.equal(armedFor, null);
    assert.equal(succ.labels.role, "former-lead");
    assert.deepEqual(askOf(succ.labels), race ? askOf(OWNER_ASK) : ["", "", ""]);
    assert.equal(old.labels.role, "lead", "the old lead stays pending on the new successor");
  });
}

// ---- rn-08e4ba642d0b L: retire / evict clears pin the retired role; a failed eviction role write skips the clear ----

const NEWER_FLAG = (reason) => ({ role: "lead", "needs-you": reason, "needs-you-reason": reason, "needs-you-at": "2026-12-19T05:00:00.000Z" });

for (const mode of ["evict-race", "evict-role-write-fails"]) {
  test(`rn-08e4ba642d0b L: a dead pending successor's eviction clear (${mode})`, async (t) => {
    const { SOFT_FLAG_REASON } = await import("../server/token-flag.mjs");
    let armedFor = null;
    const { coordinator, agents, snapshot } = await tokenFlagRaceFixture(t, {
      onSetLabels: (ref, id, labels) => {
        if (id !== armedFor || labels.role !== "former-lead") return undefined;
        armedFor = null;
        if (mode === "evict-role-write-fails") throw new Error("runner 500");
        // Landed; then, before the clear: re-adopted as lead with a newer flag stamp.
        return () => Object.assign(ref.agents.get(id).labels, NEWER_FLAG(SOFT_FLAG_REASON));
      },
    });
    const first = await coordinator.triggerSelfHandoff(snapshot());
    const succ = agents.get(first.successorId);
    succ.status = "closed";
    Object.assign(succ.labels, { "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00.000Z" });
    armedFor = succ.id;
    const retry = await coordinator.triggerSelfHandoff(snapshot());
    assert.notEqual(retry.successorId, first.successorId);
    assert.equal(armedFor, null, "the hook fired");
    assert.equal(succ.labels.role, "lead");
    const want = mode === "evict-race" ? askOf(NEWER_FLAG(SOFT_FLAG_REASON)) : [SOFT_FLAG_REASON, SOFT_FLAG_REASON, "2026-12-01T00:00:00.000Z"];
    assert.deepEqual(askOf(succ.labels), want, "no clear erased the flag");
  });
}

for (const path of ["immediate-retire", "confirm-takeover", "force-retire"]) {
  test(`rn-08e4ba642d0b L: a retire clear (${path}) never erases a newer flag on a lead re-adopted between the retire write and the clear`, async (t) => {
    const { SOFT_FLAG_REASON } = await import("../server/token-flag.mjs");
    let armed = false;
    const { coordinator, old, snapshot } = await tokenFlagRaceFixture(t, {
      onSetLabels: (ref, id, labels) => {
        if (!armed || id !== ref.old.id || labels.role !== "former-lead") return undefined;
        armed = false;
        return () => Object.assign(ref.old.labels, NEWER_FLAG(SOFT_FLAG_REASON));
      },
    });
    if (path === "immediate-retire") {
      armed = true;
      assert.equal((await coordinator.triggerSelfHandoff(snapshot(), { retireImmediately: true })).retiredImmediately, true);
    } else if (path === "confirm-takeover") {
      const { successorId } = await coordinator.triggerSelfHandoff(snapshot());
      armed = true;
      assert.equal((await coordinator.confirmTakeover(successorId)).confirmed, true);
    } else {
      armed = true;
      assert.deepEqual((await coordinator.retireStaleLeads({ teamId: "site", laneId: "site-polish", force: true })).retired.map((r) => r.id), [old.id]);
    }
    assert.equal(armed, false, "the race fired");
    assert.equal(old.labels.role, "lead");
    assert.deepEqual(askOf(old.labels), askOf(NEWER_FLAG(SOFT_FLAG_REASON)));
  });
}

test("B7: classic lanes keep the prose handoff packet; chips are not used for them", async () => {
  const { usesContextChips } = await import("../server/context-chips.mjs");
  const cfg = { teams: [{ id: "t", lanes: [{ id: "classic-lane" }, { id: "pilot", controller: "one-chat" }] }] };
  assert.equal(usesContextChips("t", "classic-lane", cfg), false);
  assert.equal(usesContextChips("t", "pilot", cfg), true);
  const { buildSuccessorPrompt } = await import("../server/lead-handoff.mjs");
  const prompt = buildSuccessorPrompt({ laneId: "classic-lane", packetPath: "/p.md", packetContent: "PROSE PACKET BODY", summaryPath: "/s.md", summaryContent: "s" });
  assert.match(prompt, /PROSE PACKET BODY/);
  assert.doesNotMatch(prompt, /Context chips/);
});

test("B7 M3: chipsRoster prompt omits the uncapped worker roster; classic keeps it", async () => {
  const { buildSuccessorPrompt } = await import("../server/lead-handoff.mjs");
  const openWorkers = Array.from({ length: 30 }, (_, i) => ({ id: `wk${i}`, title: "x".repeat(400), status: "running" }));
  const base = { laneId: "pilot", packetPath: "/p.md", packetContent: "CHIPS", summaryPath: "/s.md", summaryContent: "s" };
  const pilot = buildSuccessorPrompt({ ...base, openWorkers: [], chipsRoster: true });
  assert.doesNotMatch(pilot, /wk\d/);
  assert.match(pilot, /context chips/);
  assert.match(buildSuccessorPrompt({ ...base, openWorkers }), /wk29/);
});

test("B7 L1/M1: laneChipsContext reads records only and is capped", async () => {
  const { laneChipsContext } = await import("../server/lead-handoff.mjs");
  const openWorkers = Array.from({ length: 30 }, (_, i) => ({ id: `wk${i}`, title: "x".repeat(400), status: "running" }));
  const out = laneChipsContext({ teamId: "t", laneId: "pilot", openWorkers, baseHome: "/nonexistent-b7" });
  assert.ok((out.match(/^- worker /gm) ?? []).length <= 12);
  assert.ok(out.length <= 6000);
});

function pilotEnv() {
  const env = makeTempEnv();
  const cfgPath = join(env.dir, "teams.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.teams[0].lanes = [{ id: "vibesquad", name: "VibeSquad", controller: "one-chat" }];
  writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");
  return env;
}

test("B7 L1/Low: pilot 250k handoff with no packet file hands off from chips, no write-prompt", async () => {
  const env = pilotEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const agents = new Map();
    const messages = [];
    const createdAgents = [];
    const lead = { id: "lead-p", title: "★ VIBESQUAD ord1", provider: "claude", model: "claude-opus-5-5", cwd: env.dir, status: "errored", createdAt: "2026-11-01T00:00:00.000Z",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", profile: "Lead" } };
    agents.set(lead.id, lead);
    const priorChat = "An owner message for the original coordinator only.";
    await acceptedChat(lead, [], priorChat, { rootDir: env.dir, baseHome: env.vsHome });
    const chips = laneChipsContext({ teamId: "vibesquad", laneId: "vibesquad", baseHome: env.vsHome, commitments: [
      { id: "cmt-1", kind: "ask", origin: "owner-intake", state: "open", title: priorChat },
    ] });
    assert.match(chips, /cmt-1 \[ask\/open\] r1 Owner message/);
    assert.ok(!chips.includes(priorChat));
    const coordinator = createLeadHandoffCoordinator({
      rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath,
      listAgents: async () => [...agents.values()], getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels) => { const c = agents.get(id); if (c) c.labels = { ...c.labels, ...labels }; },
      sendMessage: async (id, text) => { messages.push({ id, text }); },
      createAgent: async (payload) => {
        const created = { id: `spawned-${createdAgents.length + 1}`, title: payload.title, provider: payload.config.provider, model: payload.config.model, cwd: payload.cwd, status: "idle", labels: { ...payload.labels }, prompt: payload.prompt };
        createdAgents.push(created); agents.set(created.id, created); return created;
      },
      deleteHeartbeat: async () => {}, appendLog: () => {},
    });
    const packetPath = getHandoffPacketPath("vibesquad", "vibesquad", env.vsHome);
    assert.equal(existsSync(packetPath), false);
    const r = await coordinator.evaluateLead(lead, { usedTokens: 255_000 });
    assert.equal(r.stage, "auto-250");
    assert.equal(r.triggered, true);
    assert.equal(createdAgents.length, 1);
    assert.match(createdAgents[0].prompt, /Context chips/);
    assert.ok(!createdAgents[0].prompt.includes(priorChat));
    const successor = createdAgents[0];
    assert.equal((await coordinator.confirmTakeover(successor.id)).confirmed, true);
    assert.ok(!messages.some(message => message.id === successor.id && message.text.includes(priorChat)));
    const newChat = await acceptedChat(successor, [], "Message for the successor.", { rootDir: env.dir, baseHome: env.vsHome });
    assert.ok(!newChat.includes(priorChat));
    assert.ok(!messages.some((m) => m.text === WRITE_HANDOFF_PROMPT), "no prose write prompt for a pilot lane");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

async function acceptedChat(agent, workers, text, opts) {
  const { isPilotLead, sendPilotChat } = await import("../server/lead-handoff.mjs");
  if (!isPilotLead(agent, opts)) return text;
  let sent;
  await sendPilotChat(agent, () => [agent, ...workers], text, message => {
    sent = message;
    return { ok: true };
  }, opts);
  return sent;
}

test("B7 M1: pilot chat input gets chips once per change; classic lead and non-lead are untouched", async () => {
  const env = pilotEnv();
  try {
    const opts = { rootDir: env.dir, baseHome: env.vsHome };
    const pilot = { id: "lead-chat", createdAt: "2026-11-01T00:00:00.000Z", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } };
    const first = await acceptedChat(pilot, [], "hello", opts);
    assert.match(first, /^# Context chips/);
    assert.match(first, /\n\nhello$/);
    assert.equal(await acceptedChat(pilot, [], "again", opts), "again", "unchanged chips are not re-sent");
    const worker = [{ id: "rn-w1", status: "running", title: "w", labels: { team: "vibesquad", lane: "vibesquad", role: "worker" } }];
    assert.match(await acceptedChat(pilot, worker, "third", opts), /worker rn-w1/);
    const classic = { id: "lead-cl", labels: { team: "site", lane: "site-polish", role: "lead" } };
    assert.equal(await acceptedChat(classic, [], "hi", opts), "hi");
    assert.equal(await acceptedChat({ ...pilot, id: "w", labels: { ...pilot.labels, role: "worker" } }, [], "hi", opts), "hi");
  } finally { env.cleanup(); }
});

test("B7 r3: adopted pilot successor gets one plain send with zero inherited decisions", async () => {
  const env = pilotEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const agents = new Map();
    const messages = [];
    const createdAgents = [];
    const lead = { id: "lead-r3", title: "★ VIBESQUAD ord1", provider: "claude", model: "claude-opus-5-5", cwd: env.dir, status: "errored", createdAt: "2026-11-01T00:00:00.000Z",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", profile: "Lead" } };
    agents.set(lead.id, lead);
    const coordinator = createLeadHandoffCoordinator({
      rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath,
      listAgents: async () => [...agents.values()], getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels) => { const c = agents.get(id); if (c) c.labels = { ...c.labels, ...labels }; },
      sendMessage: async (...args) => { messages.push(args); return { ok: true }; },
      createAgent: async (payload) => {
        const created = { id: `spawned-${createdAgents.length + 1}`, title: payload.title, provider: payload.config.provider, model: payload.config.model, cwd: payload.cwd, status: "idle", labels: { ...payload.labels }, prompt: payload.prompt };
        createdAgents.push(created); agents.set(created.id, created); return created;
      },
      deleteHeartbeat: async () => {}, appendLog: () => {},
    });
    await coordinator.evaluateLead(lead, { usedTokens: 255_000 });
    assert.match(createdAgents[0].prompt, /Context chips/);
    // 300k adopts the unconfirmed successor: no new prompt, no inherited cards, still gets the chips once.
    const r = await coordinator.evaluateLead(lead, { usedTokens: 300_000 });
    assert.equal(r.successorId, "spawned-1");
    const rerun = await coordinator.triggerSelfHandoff(lead);
    assert.equal(rerun.deduped, true);
    assert.equal((await coordinator.evaluateLead(lead, { usedTokens: 300_000 })).stage, "retired");
    const toSucc = messages.filter(([id]) => id === "spawned-1");
    assert.equal(toSucc.length, 1);
    assert.ok(toSucc[0][2].pilotDelivery.seq > 0);
    assert.match(toSucc[0][1], /^# Context chips/);
    assert.doesNotMatch(toSucc[0][1], /Inherited needs-you/);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});


test("B7 r6 M1: pilot chips exclude sibling-lane handoff and metric, keep shared decisions", async () => {
  const env = pilotEnv();
  try {
    const { readLaneLogEntries } = await import("../server/lead-handoff.mjs");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    mkdirSync(join(env.vsHome, "teams", "vibesquad"), { recursive: true });
    const row = (o) => JSON.stringify({ ts: "2026-11-02T00:00:00.000Z", ...o });
    writeFileSync(join(env.vsHome, "teams", "vibesquad", "log.jsonl"), [
      row({ lane: "other", type: "handoff", text: "SIB-HANDOFF" }),
      row({ lane: "other", type: "metric", text: "SIB-METRIC" }),
      row({ lane: "other", type: "decision", text: "SHARED-DECISION" }),
      row({ lane: "vibesquad", type: "handoff", text: "OWN-HANDOFF" }),
    ].join("\n"));
    const args = { teamId: "vibesquad", laneId: "vibesquad", baseHome: env.vsHome };
    const chips = readLaneLogEntries({ ...args, ownLaneHandoffOnly: true }).map((e) => e.text);
    assert.deepEqual(chips.sort(), ["OWN-HANDOFF", "SHARED-DECISION"]);
    assert.ok(readLaneLogEntries(args).some((e) => e.text === "SIB-HANDOFF"), "prose reader keeps the sibling handoff");
  } finally { env.cleanup(); }
});

test("B7: a thrown adoption send waits for owner chat without replaying on handoff retry", async (t) => {
  const env = pilotEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const warn = t.mock.method(console, "warn", () => {});
    const lead = {
      id: "lead-adoption-failure", title: "★ VIBESQUAD ord1", provider: "claude",
      model: "claude-opus-5-5", cwd: env.dir, status: "errored", createdAt: "2026-11-01T00:00:00.000Z",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", profile: "Lead" },
    };
    const agents = new Map([[lead.id, lead]]);
    const sends = [];
    const logPath = join(env.vsHome, "teams", "vibesquad", "log.jsonl");
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, JSON.stringify({
      ts: new Date().toISOString(), lane: "vibesquad", agent: lead.id,
      type: "needs-you", text: "PREDECESSOR-DECISION",
    }) + "\n");
    const coordinator = createLeadHandoffCoordinator({
      rootDir: env.dir, baseHome: env.vsHome, profilesPath: env.profilesPath,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      // Labels merge per key, as in the runner (lead-evaluation and retire writes send only their own keys).
      setLabels: async (id, labels) => { agents.get(id).labels = { ...agents.get(id).labels, ...labels }; },
      sendMessage: async (...args) => {
        sends.push(args);
        throw new Error("transport down");
      },
      createAgent: async (p) => {
        const successor = { id: "adopted-after-throw", ...p, status: "idle" };
        agents.set(successor.id, successor);
        return successor;
      },
      deleteHeartbeat: async () => {},
      appendLog: () => {},
    });

    await coordinator.evaluateLead(lead, { usedTokens: 255_000 });
    const handoff = await coordinator.evaluateLead(lead, { usedTokens: 300_000 });
    const successor = agents.get(handoff.successorId);
    assert.equal(successor?.id, "adopted-after-throw");
    assert.equal(sends.length, 1);
    assert.equal(sends[0][0], successor.id);
    assert.match(sends[0][1], /PREDECESSOR-DECISION/);
    assert.ok(warn.mock.calls.some(({ arguments: [message] }) =>
      message.includes(`checklist notification failed for ${successor.id}: transport down`)));

    assert.equal((await coordinator.triggerSelfHandoff(lead)).deduped, true);
    assert.equal((await coordinator.evaluateLead(lead, { usedTokens: 300_000 })).stage, "retired");
    assert.equal(sends.length, 1);

    writeFileSync(logPath, "");
    const opts = { rootDir: env.dir, baseHome: env.vsHome };
    const chat = await acceptedChat(successor, [], "hi", opts);
    assert.match(chat, /^# Context chips/);
    assert.match(chat, /PREDECESSOR-DECISION/);
    assert.doesNotMatch(await acceptedChat(successor, [], "next", opts), /PREDECESSOR-DECISION/);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

// ---- idea-2880 (owner Dec 19): compact-first back on for leads; the handoff ladder is the fallback ----
import { LEAD_COMPACT_LIFE_CAP } from "../server/lead-handoff.mjs";
import { COMPACTED_AT, COMPACT_COUNT_LABEL, COMPACT_LIFE_CAP, COMPACT_OUTCOME_LABEL, COMPACT_STAGE_LABEL } from "../server/compact-crossing.mjs";

function compactFirstCoordinator(env, compactStep, now) {
  const agents = new Map();
  const messages = [];
  const created = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: env.dir,
    baseHome: env.vsHome,
    profilesPath: env.profilesPath,
    usageProviders: () => [],
    // No compactCrossing injected: the coordinator's own default tracker (LEAD_COMPACT_LIFE_CAP) is under test.
    compactStep,
    now,
    getThresholds: () => ({ flagTokens: LEAD_FLAG_DEFAULT, autoHandoffTokens: LEAD_AUTO_HANDOFF_DEFAULT, hardCapTokens: LEAD_HARD_CAP_DEFAULT }),
    setLabels: async (id, labels) => { const a = agents.get(id); if (a) a.labels = { ...a.labels, ...labels }; },
    clearLabelsIf: casLabelsOn((id) => agents.get(id)),
    sendMessage: async (id, text) => { messages.push({ id, text }); },
    createAgent: async (p) => { const id = `succ-${created.length}`; created.push({ id, ...p }); return { id, labels: p.labels, status: "idle" }; },
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
  });
  const addLead = (id, extra = {}, provider = "claude") => {
    const a = { id, provider, title: "★ VIBESQUAD ord1", status: "idle", cwd: env.dir, labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1", ...extra } };
    agents.set(id, a);
    return a;
  };
  return { coordinator, agents, messages, created, addLead };
}

test("idea-3867 L1: Stage 3 resumes when the post-compaction grace expires mid-turn", async (t) => {
  const env = makeTempEnv();
  t.after(env.cleanup);
  const compactedAt = Date.now();
  let now = compactedAt + 1;
  const h = compactFirstCoordinator(env, undefined, () => now);
  const lead = h.addLead("lead-post-compact", {
    [COMPACTED_AT]: new Date(compactedAt).toISOString(),
    [COMPACT_STAGE_LABEL]: String(LEAD_AUTO_HANDOFF_DEFAULT),
    [COMPACT_OUTCOME_LABEL]: "ok",
  });
  lead.status = "running";
  const evaluate = () => h.coordinator.evaluateLead(lead, { usedTokens: LEAD_AUTO_HANDOFF_DEFAULT });

  const early = await evaluate();
  assert.equal(early.stage, "compact-deferred");
  assert.equal(early.postCompactWaiting, true);
  assert.equal(early.recheckInMs, 120_000);
  assert.deepEqual(h.messages, []);
  now += 120_000;
  // idea-3937 N1-amend: once grace expires, a healthy compactable lead stays in place at 250k (compact-pending, no 250k prompt).
  const afterGrace = await evaluate();
  assert.equal(afterGrace.stage, "compact-pending");
  assert.equal(afterGrace.triggered, false);
  assert.deepEqual(h.messages, []);
});

for (const [lane, makeEnv, stamp] of [
  ["classic", makeTempEnv, (now) => new Date(now - 180_000).toISOString()],
  ["pilot", pilotEnv, (now) => new Date(now - 180_000).toISOString()],
  ["classic with no success timestamp", makeTempEnv, () => ""],
  ["classic with an invalid success timestamp", makeTempEnv, () => "invalid"],
]) {
  test(`idea-3867 L1: ${lane} starts its grace on the first mid-turn deferral`, async (t) => {
    const env = makeEnv();
    t.after(env.cleanup);
    let now = Date.now();
    const h = compactFirstCoordinator(env, undefined, () => now);
    const lead = h.addLead("lead-resumed-after-compaction", {
      [COMPACTED_AT]: stamp(now),
      [COMPACT_STAGE_LABEL]: String(LEAD_AUTO_HANDOFF_DEFAULT),
      [COMPACT_OUTCOME_LABEL]: "ok",
    });
    lead.status = "running";
    const evaluate = () => h.coordinator.evaluateLead(lead, { usedTokens: LEAD_AUTO_HANDOFF_DEFAULT });

    assert.equal((await evaluate()).recheckInMs, 120_000);
    now -= 500;
    assert.equal((await evaluate()).recheckInMs, 120_000, "a backward clock step starts a fresh grace");
    now += 119_999;
    const waiting = await evaluate();
    assert.equal(waiting.stage, "compact-deferred");
    assert.equal(waiting.recheckInMs, 1);
    assert.deepEqual(h.messages, []);
    assert.deepEqual(h.created, []);
  });
}

test("idea-2880 / idea-3849: lead coordinator default tracker is on (no life cap): compact-first at the flag, no nudge on ok", async () => {
  assert.equal(LEAD_COMPACT_LIFE_CAP, Infinity);
  assert.equal(COMPACT_LIFE_CAP, 5);
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const calls = [];
    const h = compactFirstCoordinator(env, async (lead, opts) => { calls.push(opts); return { outcome: "ok", before: LEAD_FLAG_DEFAULT, after: 40_000 }; });
    const lead = h.addLead("lead-cf");
    const below = await h.coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT - 1 });
    assert.equal(below.stage, "none");
    assert.equal(calls.length, 0);
    const res = await h.coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT });
    assert.equal(res.stage, "compact");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "lead");
    assert.equal(calls[0].cap, LEAD_FLAG_DEFAULT);
    assert.equal(calls[0].armed, true);
    assert.deepEqual(h.messages, [], "no wrap-up nudge after an ok compaction");
    assert.equal(h.created.length, 0, "the lead keeps its id: no successor");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

for (const [kind, res] of [
  ["failed", { outcome: "failed", reason: "turn-failed" }],
  ["timed out", { outcome: "timeout", reason: "turn" }],
  ["no-boundary", { outcome: "failed", reason: "no-boundary" }],
  ["still over", { outcome: "still-over", after: LEAD_FLAG_DEFAULT + 5 }],
  ["thrown", null],
]) {
  test(`Hub80: a ${kind} lead compaction sends no 150k nudge; retries on a later idle for transient failures`, async () => {
    const env = makeTempEnv();
    const prevHome = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = env.vsHome;
    try {
      let calls = 0;
      const h = compactFirstCoordinator(env, async () => { calls += 1; if (!res) throw new Error("compact-step crashed"); return res; });
      const lead = h.addLead("lead-ft");
      const first = await h.coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 5 });
      assert.equal(first.stage, "none");
      assert.equal(first.triggered, false);
      assert.deepEqual(h.messages, []);
      // Same idle: never spins
      const sameIdle = await h.coordinator.evaluateLead(h.agents.get("lead-ft"), { usedTokens: LEAD_FLAG_DEFAULT + 9 });
      assert.equal(sameIdle.triggered, false);
      assert.equal(calls, 1, "does not spin on the same idle");
      assert.equal(h.created.length, 0);
      // Within 10 minutes (even after running->idle): does not retry early
      const cur = h.agents.get("lead-ft");
      await h.coordinator.evaluateLead({ ...cur, status: "running" }, { usedTokens: LEAD_FLAG_DEFAULT + 12 });
      await h.coordinator.evaluateLead({ ...cur, status: "idle" }, { usedTokens: LEAD_FLAG_DEFAULT + 13 });
      assert.equal(calls, 1, `kind=${kind} must wait for 10-min cooldown`);
      // Once more than 10 minutes have passed since the last attempt: plain M1 rule retries compaction even after still-over
      const aged = {
        ...h.agents.get("lead-ft"),
        status: "idle",
        labels: {
          ...h.agents.get("lead-ft").labels,
          "vs.compact-attempt-at": new Date(Date.now() - 11 * 60_000).toISOString(),
        },
      };
      await h.coordinator.evaluateLead(aged, { usedTokens: LEAD_FLAG_DEFAULT + 15 });
      assert.equal(calls, 2, `kind=${kind}`);
      assert.deepEqual(h.messages, []);
    } finally {
      if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
      env.cleanup();
    }
  });
}

test("idea-3849: a lead past 5 compactions keeps compacting in place (no life cap), no wrap-up nudge", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    let calls = 0;
    const h = compactFirstCoordinator(env, async () => { calls += 1; return { outcome: "ok", after: 40_000 }; });
    const lead = h.addLead("lead-cap", { [COMPACT_COUNT_LABEL]: String(COMPACT_LIFE_CAP) });
    const res = await h.coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 5 });
    assert.equal(calls, 1);
    assert.equal(res.stage, "compact");
    assert.deepEqual(h.messages, []);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("Hub80: a non-Claude lead with no compact path (no-compact skip) sends no 150k nudge and keeps working", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const h = compactFirstCoordinator(env, async () => ({ outcome: "skipped", reason: "no-compact" }));
    const lead = h.addLead("lead-gem", {}, "gemini");
    const res = await h.coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 5 });
    assert.equal(res.stage, "none");
    assert.equal(res.triggered, false);
    assert.deepEqual(h.messages, []);
    assert.equal(h.agents.get("lead-gem").labels[COMPACT_COUNT_LABEL], undefined, "no attempt counted");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});

test("r5 M5: leftover leadTurnHandoff setting is ignored without error and never rotates a lead", async (t) => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTurns = process.env.VS_LEAD_TURN_HANDOFF;
  process.env.VIBESQUAD_HOME = env.vsHome;
  process.env.VS_LEAD_TURN_HANDOFF = "80";
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTurns === undefined) delete process.env.VS_LEAD_TURN_HANDOFF; else process.env.VS_LEAD_TURN_HANDOFF = prevTurns;
    env.cleanup();
  });
  const teamsFile = join(env.dir, "teams.json");
  const baseCfg = JSON.parse(readFileSync(teamsFile, "utf8"));
  writeFileSync(teamsFile, JSON.stringify({ ...baseCfg, leadTurnHandoff: 80 }), "utf8");
  assert.equal(loadLeadThresholds("vibesquad", env.dir).turnHandoff, undefined);
  assert.equal(leadTurns({ turns: 79 }), 79);
  assert.equal(leadTurns({ turns: 12, labels: { "vs.mock-turns": "82" } }), 82);
  assert.equal(leadTurns({ turns: 12 }, 90), 90);
  const h = compactFirstCoordinator(env, async () => ({ outcome: "ok", after: 40_000 }));
  const lead = h.addLead("lead-turn-removed", {}, "claude");
  lead.status = "running";
  lead.turns = 200;
  const r = await h.coordinator.evaluateLead(lead, { usedTokens: 45_000 });
  assert.equal(r.stage, "none");
  assert.equal(r.triggered, false);
  assert.equal(h.messages.length, 0);
  assert.equal(h.created.length, 0);
});

test("idea-3850: classic lead at 80+ turns does NOT rotate when leadTurnHandoff is unset (default 0)", async (t) => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTurns = process.env.VS_LEAD_TURN_HANDOFF;
  process.env.VIBESQUAD_HOME = env.vsHome;
  delete process.env.VS_LEAD_TURN_HANDOFF;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTurns === undefined) delete process.env.VS_LEAD_TURN_HANDOFF; else process.env.VS_LEAD_TURN_HANDOFF = prevTurns;
    env.cleanup();
  });

  const h = compactFirstCoordinator(env, async () => ({ outcome: "ok", after: 40_000 }));
  const lead = h.addLead("lead-turn-default-off", {}, "claude");
  lead.status = "idle";
  lead.turns = 200;

  const r = await h.coordinator.evaluateLead(lead, { usedTokens: 45_000 });
  assert.equal(r.stage, "none");
  assert.equal(r.triggered, false);
  assert.equal(h.messages.length, 0);
  assert.equal(h.created.length, 0);
});

test("r5 M5: classic lead with explicit leadTurnHandoff=80 does NOT rotate at 80+ turns (removed)", async (t) => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTurns = process.env.VS_LEAD_TURN_HANDOFF;
  process.env.VIBESQUAD_HOME = env.vsHome;
  process.env.VS_LEAD_TURN_HANDOFF = "80";
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTurns === undefined) delete process.env.VS_LEAD_TURN_HANDOFF; else process.env.VS_LEAD_TURN_HANDOFF = prevTurns;
    env.cleanup();
  });

  const h = compactFirstCoordinator(env, async () => ({ outcome: "ok", after: 40_000 }));
  const lead = h.addLead("lead-turn-1", {}, "claude");
  lead.status = "running";
  lead.turns = 80;
  const r80 = await h.coordinator.evaluateLead(lead, { usedTokens: 45_000 });
  assert.equal(r80.stage, "none");
  assert.equal(r80.triggered, false);
  assert.equal(h.messages.length, 0);
  assert.equal(h.created.length, 0);
});

test("idea-3051: runner fold and ROSTER_FOLD / toAgent track completed turns from turn_done events", () => {
  const st = newFold();
  foldEvent(st, { seq: 1, ts: 1000, type: "created", provider: "claude", model: "claude-opus-5-5", cwd: "/x", meta: { labels: { role: "lead" } } });
  foldEvent(st, { seq: 2, ts: 1100, type: "status", status: "running" });
  foldEvent(st, { seq: 3, ts: 1200, type: "turn_done", stopReason: "end_turn" });
  foldEvent(st, { seq: 4, ts: 1300, type: "status", status: "idle" });
  foldEvent(st, { seq: 5, ts: 1400, type: "turn_done", stopReason: "end_turn" });
  st.offset = 128;
  assert.equal(st.turns, 2);

  const reloaded = loadFold(saveFold(st));
  assert.equal(reloaded.turns, 2);
  assert.throws(() => loadFold({ ...saveFold(st), turns: undefined }), /bad fold turns/);

  const rf = ROSTER_FOLD.init();
  ROSTER_FOLD.feed(rf, JSON.stringify({ seq: 1, ts: 1000, type: "created", provider: "claude", model: "claude-opus-5-5", cwd: "/x", meta: { labels: { role: "lead" } } }));
  ROSTER_FOLD.feed(rf, JSON.stringify({ seq: 2, ts: 1200, type: "turn_done" }));
  ROSTER_FOLD.feed(rf, JSON.stringify({ seq: 3, ts: 1300, type: "turn_done" }));
  ROSTER_FOLD.feed(rf, JSON.stringify({ seq: 4, ts: 1400, type: "status", status: "idle" }));
  const snap = finishFold("rn-turns-test", rf, undefined, undefined, { alive: true, startedAt: 500 });
  assert.equal(snap.turns, 2);
  assert.equal(toAgent({ id: "rn-x", provider: "claude", cwd: "/x", status: "idle", turns: 80 }).turns, 80);
});

test("idea-3109 r13 H1: notes-only edit on the old shipped Lead - Gemini (Hydrogen) still migrates; Start Overlord and One Chat successor never land on Hydrogen", async (t) => {
  const { profilesPath, cleanup } = makeTempEnv();
  t.after(cleanup);
  const { loadProfiles } = await import("../server/profiles.mjs");
  const { COORDINATOR_PROVIDERS } = await import("../server/coordinator-profiles.mjs");
  const { coordinatorChoices } = await import("../src/coordinatorChoices.ts");
  const stored = JSON.parse(readFileSync(profilesPath, "utf8"));
  const blocked = ["claude", "codex"];
  for (const notes of ["My own lead notes", ""]) {
    const profiles = stored.profiles.map((p) => p.name === "Lead - Gemini"
      ? { ...p, model: "gemini-4-hydrogen-medium", thinkingOptionId: "medium", notes }
      : p.name === "Lead - Codex" ? { ...p, model: "gpt-6.3-astra", thinkingOptionId: "medium", notes } : p);
    writeFileSync(profilesPath, JSON.stringify({ ...stored, profiles, providers: { disabled: blocked } }));
    const loaded = loadProfiles(profilesPath, { autoSeed: false }).profiles;
    const gem = loaded.find((p) => p.name === "Lead - Gemini");
    assert.deepEqual([gem.model, gem.notes], ["gemini-4-neon", notes], `notes=${JSON.stringify(notes)}: model migrates, notes kept`);
    assert.equal(loaded.find((p) => p.name === "Lead - Codex").model, "gpt-6.2-sol");
    const providers = COORDINATOR_PROVIDERS.map((p) => ({ ...p, disabled: blocked.includes(p.id) }));
    for (const lane of [undefined, "vibesquad", "model-agnostic-ops"]) {
      const { selected } = coordinatorChoices({ profiles: loaded, providers }, "lead", "", lane);
      assert.deepEqual([selected?.profile.provider, selected?.profile.model], ["antigravity-cli", "gemini-4-neon"], `Start Overlord lane=${lane}`);
    }
    for (const profile of ["Lead - Gemini", "Lead - Claude", "lead"]) {
      const { spawnCfg } = resolveLeadProfile({ provider: "antigravity-cli", labels: { profile } }, profilesPath, { lane: "model-agnostic-ops", cappedProviders: [] });
      assert.doesNotMatch(String(spawnCfg.model), /hydrogen/, `successor ${profile}: ${spawnCfg.provider}/${spawnCfg.model}`);
      assert.equal(spawnCfg.model, "gemini-4-neon", `successor ${profile}`);
    }
  }
});

// idea-3109 r18 H2 (Review r4 rn-83731d320799): a legacy Lead record (profile label, no provenance marker) came from an
// automatic Start on the base; it re-resolves the default chain (Opus with all providers active). An owner-marked choice
// (vs.profile-owner) stays sticky; a custom profile the owner could only have picked explicitly stays sticky unmarked.
test("idea-3109 r18 H2: legacy unmarked coordinator profiles re-resolve the default chain; owner-marked choices stay sticky", async (t) => {
  const { ownerCoordinatorChoice, COORDINATOR_PROFILES, COORDINATOR_PROVIDERS } = await import("../server/coordinator-profiles.mjs");
  const { successorPreferredProfile, successorCoordinatorChoice } = await import("../src/coordinatorChoices.ts");
  for (const profile of ["Lead - Gemini", "Lead - Codex", "lead - gemini"]) {
    assert.equal(ownerCoordinatorChoice({ profile, role: "lead" }), "", `legacy ${profile}`);
    assert.equal(ownerCoordinatorChoice({ profile, "vs.profile-owner": "1" }), profile, `owner ${profile}`);
  }
  assert.equal(ownerCoordinatorChoice({ profile: "Lead - My Custom" }), "Lead - My Custom");
  // Successor dialog (HandoffModal: successorPreferredProfile -> successorCoordinatorChoice), all providers active.
  const all = { profiles: COORDINATOR_PROFILES, providers: COORDINATOR_PROVIDERS.map((p) => ({ ...p, status: "active", disabled: false })) };
  const dialog = (labels) => successorCoordinatorChoice(all, "model-agnostic-ops", successorPreferredProfile("model-agnostic-ops", labels) || undefined).picked;
  const legacy = dialog({ profile: "Lead - Gemini", role: "lead" });
  assert.deepEqual([legacy?.name, legacy?.provider, legacy?.model], ["Lead - Claude", "claude", "claude-opus-5-5"]);
  assert.equal(dialog({ profile: "Lead - Gemini", role: "lead", "vs.profile-owner": "1" })?.name, "Lead - Gemini");
  // Server successor (lead-handoff resolveLeadProfile) reads the same rule and marks what it launches.
  const { profilesPath, cleanup } = makeTempEnv();
  t.after(cleanup);
  const legacyCfg = resolveLeadProfile({ provider: "antigravity-cli", labels: { profile: "Lead - Gemini" } }, profilesPath, { lane: "model-agnostic-ops", cappedProviders: [] });
  assert.deepEqual([legacyCfg.spawnCfg.provider, legacyCfg.auto], ["claude", true]);
  const ownedCfg = resolveLeadProfile({ provider: "antigravity-cli", labels: { profile: "Lead - Gemini", "vs.profile-owner": "1" } }, profilesPath, { lane: "model-agnostic-ops", cappedProviders: [] });
  assert.deepEqual([ownedCfg.profileName, ownedCfg.spawnCfg.provider, ownedCfg.auto], ["Lead - Gemini", "antigravity-cli", false]);
  const src = readFileSync(new URL("../server/lead-handoff.mjs", import.meta.url), "utf8");
  assert.match(src, /ownerCoordinatorChoice\(oldLabels\)/, "server successor shares the provenance rule");
  assert.match(src, /\[LEAD_PROFILE_OWNER_LABEL\]: "1"/, "server successor marks an owner choice");
  const modal = readFileSync(new URL("../src/HandoffModal.tsx", import.meta.url), "utf8");
  assert.match(modal, /pickProvider \? \{ \[LEAD_PROFILE_OWNER_LABEL\]: "1" \}/, "a staged provider pick is marked as the owner's");
});

// idea-3109 r16 H3 (Review r2 rn-1dbbe3048c31): a Lead successor (HandoffModal) inherits only an owner choice. An automatic
// pick (vs.profile-auto=1) re-resolves the default chain, or the owner choice it stood in for (vs.failover-from); the
// successor's own automatic pick carries both labels forward.
test("idea-3109 r16 H3: Lead successor inherits the owner choice, never an automatic pick", async () => {
  const { ownerCoordinatorChoice, automaticPickLabels } = await import("../server/coordinator-profiles.mjs");
  // r18 H2: only a positively marked owner choice (vs.profile-owner) of a default-chain profile is sticky.
  assert.equal(ownerCoordinatorChoice({ profile: "Lead - Gemini", "vs.profile-owner": "1" }), "Lead - Gemini");
  assert.equal(ownerCoordinatorChoice({ profile: "Lead - Gemini", "vs.profile-auto": "1" }), "");
  assert.equal(ownerCoordinatorChoice({ profile: "Lead - Gemini", "vs.profile-auto": "1", "vs.failover-from": "Lead - Claude" }), "Lead - Claude");
  assert.equal(ownerCoordinatorChoice({ profile: "Lead - Codex", "vs.failover-from": "Lead - Claude" }), "Lead - Claude");
  assert.equal(ownerCoordinatorChoice(undefined), "");
  assert.deepEqual(automaticPickLabels("Lead - Claude", "Lead - Claude"), { "vs.profile-owner": "1" });
  assert.deepEqual(automaticPickLabels("lead - claude", "Lead - Claude"), { "vs.profile-owner": "1" });
  assert.deepEqual(automaticPickLabels("Lead - Codex", ""), { "vs.profile-auto": "1" });
  assert.deepEqual(automaticPickLabels("Lead - Codex", "Lead - Claude"), { "vs.profile-auto": "1", "vs.failover-from": "Lead - Claude" });
  const modal = readFileSync(new URL("../src/HandoffModal.tsx", import.meta.url), "utf8");
  assert.match(modal, /successorPreferredProfile\(laneId, oldLabels\)/, "reads vs.profile-auto / vs.failover-from like overlordProfile (r17 H3 shared helper)");
  assert.doesNotMatch(modal, /oldLabels\["vs\.failover-from"\] \|\| oldLabels\.profile/, "old sticky read is gone");
  assert.match(modal, /automaticPickLabels\(/, "the successor spawn marks an automatic pick");
  assert.match(modal, /labels: \{ \.\.\.next\.labels, \.\.\.pickLabels \}/);
  // An automatic predecessor's provider never steers the default chain (same as Resume Overlord, r14 H2).
  // r17 H3: one pick shared with Resume Overlord (successorCoordinatorChoice); no predecessor-provider argument.
  assert.match(modal, /successorCoordinatorChoice\(profilesState, laneId, preferred\)/);
});

test("idea-3849: HTTP trigger=self gate refuses healthy lead and allows failed/still-over compaction, VS-requested, wedged reason, unreadable state, and owner-started", async () => {
  const mkCase = (leadLabels = {}) => {
    const env = makeTempEnv();
    const prevHome = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = env.vsHome;
    resetLeadHandoffState();
    const lead = {
      id: "rn-lead-self",
      title: "★ SITE POLISH ord2",
      cwd: env.dir,
      status: "idle",
      provider: "claude",
      model: "claude-opus-5-5",
      labels: { team: "site", lane: "site-polish", role: "lead", ord: "2", profile: "Lead", ...leadLabels },
    };
    const agents = new Map([[lead.id, lead]]);
    let seq = 0;
    const client = {
      listAgents: async () => [...agents.values()],
      fetchAgents: async () => ({ agents: [...agents.values()] }),
      fetchAgent: async (id) => ({ agent: agents.get(id) ?? null }),
      createAgent: async (p) => {
        const a = { id: `rn-succ-${++seq}`, status: "idle", title: p.title, labels: { ...p.labels }, prompt: p.initialPrompt };
        agents.set(a.id, a);
        return { ...a, agent: a };
      },
      updateAgent: async (id, patch) => {
        const a = agents.get(id);
        if (a && patch?.labels) a.labels = { ...a.labels, ...patch.labels };
        if (a && patch?.name) a.title = patch.name;
        return { agent: a };
      },
      sendAgentPrompt: async () => ({ ok: true }),
    };
    const logPath = join(env.vsHome, "teams", "site", "log.jsonl");
    const readLog = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
    const run = (body, opts = {}) =>
      performLeadHandoffHttp(
        { trigger: "self", agentId: lead.id, agentClient: client, profilesPath: env.profilesPath, ...body },
        env.dir,
        { agentsForTest: [...agents.values()], baseHome: env.vsHome, ...opts },
      );
    const cleanup = () => {
      if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prevHome;
      env.cleanup();
    };
    return { env: { ...env, cleanup }, lead, agents, logPath, readLog, run };
  };

  // 1. Healthy lead with callerId and no reason -> 409 refused
  {
    const c = mkCase();
    try {
      await assert.rejects(
        c.run({ callerId: c.lead.id }),
        (e) => e.status === 409 && /compacts.*in place/i.test(e.message) && /keep working/i.test(e.message),
      );
      await assert.rejects(
        c.run({ callerId: c.lead.id, force: true }),
        (e) => e.status === 409 && /reason/i.test(e.message),
      );
      await assert.rejects(
        c.run({ callerId: c.lead.id, reason: "Context >111k at clean stopping point" }),
        (e) => e.status === 409 && /context size.*do not qualify/i.test(e.message),
      );
    } finally { c.env.cleanup(); }
  }

  // 2. Latest compaction failed or stayed over (via label) -> allowed, reason logged
  for (const outcome of ["failed", "still-over", "timeout"]) {
    const c = mkCase({ "vs.compact-outcome": outcome });
    try {
      const r = await c.run({ callerId: c.lead.id });
      assert.equal(r.ok, true, outcome);
      assert.match(c.readLog(), new RegExp(`reason=compact-${outcome}`));
    } finally { c.env.cleanup(); }
  }

  // 3. Latest compaction failed (via lane log fallback when label is absent) -> allowed, reason logged
  {
    const c = mkCase();
    try {
      mkdirSync(join(c.env.vsHome, "teams", "site"), { recursive: true });
      writeFileSync(
        c.logPath,
        JSON.stringify({ ts: new Date().toISOString(), lane: "site-polish", agent: c.lead.id, type: "metric", text: `compact-step lead agent=${c.lead.id} outcome=still-over before=160000 after=155000 cap=150000 ms=1000 attempts=1` }) + "\n",
      );
      const r = await c.run({ callerId: c.lead.id });
      assert.equal(r.ok, true);
      assert.match(c.readLog(), /reason=compact-still-over/);
    } finally { c.env.cleanup(); }
  }

  {
    const c = mkCase({ "handoff-auto-250": "1" });
    try {
      await assert.rejects(() => c.run({ callerId: c.lead.id }), /VS compacts you in place/);
    } finally { c.env.cleanup(); }
  }

  // 4. VS itself asked for the handoff (handoff-write-prompted) -> allowed, reason logged; legacy handoff-nudged no longer authorises self-handoff
  {
    const c = mkCase({ "handoff-write-prompted": "1" });
    try {
      const r = await c.run({ callerId: c.lead.id });
      assert.equal(r.ok, true, "handoff-write-prompted");
      assert.match(c.readLog(), /reason=vs-requested/);
    } finally { c.env.cleanup(); }
  }
  {
    const c = mkCase({ "handoff-nudged": "1" });
    try {
      await assert.rejects(() => c.run({ callerId: c.lead.id }), /self-handoff refused/);
    } finally { c.env.cleanup(); }
  }

  // 5. The lead is wedged or the owner requested the handoff -> allowed, reason logged
  for (const reason of ["wedged on circular tool error", "owner asked for a handoff"]) {
    const c = mkCase();
    try {
      const r = await c.run({ callerId: c.lead.id, reason });
      assert.equal(r.ok, true);
      assert.ok(c.readLog().includes(`reason=${reason}`));
    } finally { c.env.cleanup(); }
  }

  // 6. Owner-started (no callerId) always works even when healthy
  {
    const c = mkCase();
    try {
      const r = await c.run({});
      assert.equal(r.ok, true);
    } finally { c.env.cleanup(); }
  }

  // 7. Unreadable state -> fails open (allowed) and logs state-unreadable
  {
    const c = mkCase();
    try {
      const r = await c.run({ callerId: c.lead.id }, { readCompactOutcome: () => { throw new Error("EACCES"); } });
      assert.equal(r.ok, true);
      assert.match(c.readLog(), /reason=state-unreadable/);
    } finally { c.env.cleanup(); }
  }
});

test("idea-3939: healthy leads cannot self-handoff for routine reasons", () => {
  const lead = { id: "rn-healthy", status: "idle", labels: { role: "lead" } };
  for (const reason of [
    "Context >111k at clean stopping point",
    "Context window is nearly full",
    "Reached 140,000 tokens",
    "At a clean stopping point",
    "Routine handoff after completion",
    "Approaching the compaction threshold",
    "Not wedged, just at a clean stopping point",
    "Owner asked me to keep working",
  ]) {
    for (const force of [false, true]) {
      const verdict = selfHandoffVerdict(lead, { reason, force });
      assert.equal(verdict.refuse, true, reason);
      assert.match(verdict.message, /context size.*token count.*stopping point.*routine handoff.*compaction threshold/i);
      assert.match(verdict.message, /wedged.*owner asked/i);
    }
  }
});

test("idea-3939: a declared wedge or owner request still permits self-handoff", () => {
  const lead = { id: "rn-healthy", status: "idle", labels: { role: "lead" } };
  for (const reason of [
    "wedged on circular tool error",
    "I'm stuck in a tool loop after compaction",
    "Owner asked",
    "The owner asked me to hand off at this stopping point",
    "Owner-requested handoff",
  ]) {
    const verdict = selfHandoffVerdict(lead, { reason, force: true });
    assert.equal(verdict.refuse, false, reason);
    assert.equal(verdict.logReason, reason);
  }
});

test("idea-3939: a routine reason still checks for an independent handoff condition", () => {
  const lead = { id: "rn-healthy", status: "idle", labels: { role: "lead" } };
  const reason = "Reached the compaction threshold";
  const verdict = checkLeadSelfHandoff(lead, { reason, readCompactOutcome: () => "timeout" });
  assert.equal(verdict.allowReason, "compact-failed");
  assert.equal(selfHandoffVerdict(lead, { reason, stateUnreadable: true }).allowReason, "state-unreadable");
  const promptedLead = { ...lead, labels: { ...lead.labels, "handoff-write-prompted": "1" } };
  assert.equal(selfHandoffVerdict(promptedLead, { reason }).allowReason, "vs-requested");
});

test("Bug736 L1-L3: explicit cleared outcome prevents stale log fallback, bounded tail read, and owner-asked hint", async (t) => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  });

  // L3: refusal hint mentions "the owner asked" for both normal and --force paths.
  const healthyLead = { id: "rn-hint-1", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" } };
  const vNormal = selfHandoffVerdict(healthyLead);
  assert.equal(vNormal.refuse, true);
  assert.match(vNormal.message, /the owner asked/i);
  const vForce = selfHandoffVerdict(healthyLead, { force: true });
  assert.equal(vForce.refuse, true);
  assert.match(vForce.message, /the owner asked/i);

  // L1: after a failed compaction is logged, re-arming writes an explicit cleared outcome so checkLeadSelfHandoff
  // does NOT fall back to the old log entry and allow a healthy lead's handoff.
  const logPath = join(env.vsHome, "teams", "vibesquad", "log.jsonl");
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(
    logPath,
    JSON.stringify({
      ts: new Date().toISOString(),
      lane: "vibesquad",
      agent: "lead-rearm-l1",
      type: "metric",
      text: "compact-step lead agent=lead-rearm-l1 outcome=failed before=160000 after=? cap=150000 ms=500 attempts=1",
    }) + "\n",
    "utf8",
  );
  const h = compactFirstCoordinator(env, async () => ({ outcome: "failed" }));
  const lead = h.addLead("lead-rearm-l1", {}, "claude");
  lead.status = "idle";

  // Crossing triggers failed compaction -> stamps vs.compact-outcome="failed"
  await h.coordinator.evaluateLead(lead, { usedTokens: LEAD_FLAG_DEFAULT + 10_000 });
  assert.equal(h.agents.get(lead.id).labels["vs.compact-outcome"], "failed");

  // Drop below re-arm line -> re-arms and writes an explicit cleared outcome (not "")
  await h.coordinator.evaluateLead(h.agents.get(lead.id), { usedTokens: 40_000 });
  const afterRearm = h.agents.get(lead.id);
  assert.ok(afterRearm.labels["vs.compact-outcome"] && afterRearm.labels["vs.compact-outcome"] !== "failed", "cleared outcome must be explicit non-empty value");
  const verdictAfterRearm = checkLeadSelfHandoff(afterRearm, { rootDir: env.dir, baseHome: env.vsHome });
  assert.equal(verdictAfterRearm.refuse, true, "re-armed healthy lead must be refused despite old outcome=failed in log");

  // L1b: ok compaction also overwrites a prior failed outcome explicitly (not "").
  const hOk = compactFirstCoordinator(env, async () => ({ outcome: "ok", after: 45_000 }));
  const leadOk = hOk.addLead("lead-ok-l1", { "vs.compact-outcome": "failed" }, "claude");
  leadOk.status = "idle";
  writeFileSync(
    logPath,
    JSON.stringify({
      ts: new Date().toISOString(),
      lane: "vibesquad",
      agent: "lead-ok-l1",
      type: "metric",
      text: "compact-step lead agent=lead-ok-l1 outcome=failed before=160000 after=? cap=150000 ms=500 attempts=1",
    }) + "\n",
    { flag: "a", encoding: "utf8" },
  );
  await hOk.coordinator.evaluateLead(leadOk, { usedTokens: LEAD_FLAG_DEFAULT + 10_000 });
  const afterOk = hOk.agents.get(leadOk.id);
  assert.equal(afterOk.labels["vs.compact-outcome"], "ok");
  assert.equal(checkLeadSelfHandoff(afterOk, { rootDir: env.dir, baseHome: env.vsHome }).refuse, true);

  // L2: latestCompactOutcomeFromLog reads a bounded tail instead of the whole file.
  const bigLog = join(env.vsHome, "teams", "bigteam", "log.jsonl");
  mkdirSync(dirname(bigLog), { recursive: true });
  const oldFailed = JSON.stringify({
    ts: "2026-12-01T00:00:00.000Z",
    lane: "biglane",
    agent: "rn-tail-1",
    type: "metric",
    text: "compact-step lead agent=rn-tail-1 outcome=failed before=160000 after=? cap=150000 ms=500 attempts=1",
  }) + "\n";
  const noiseLine = JSON.stringify({ ts: "2026-12-26T00:00:00.000Z", lane: "biglane", agent: "rn-other", type: "note", text: "x".repeat(200) }) + "\n";
  // > 2500 lines of noise after the ancient failed entry pushes it outside the bounded tail.
  writeFileSync(bigLog, oldFailed + noiseLine.repeat(3000), "utf8");
  assert.equal(
    latestCompactOutcomeFromLog({ leadId: "rn-tail-1", teamId: "bigteam", laneId: "biglane", baseHome: env.vsHome }),
    null,
    "ancient entry outside bounded tail should not be read",
  );
  // Appending a recent entry in the tail is found immediately.
  const recentStillOver = JSON.stringify({
    ts: "2026-12-26T12:00:00.000Z",
    lane: "biglane",
    agent: "rn-tail-1",
    type: "metric",
    text: "compact-step lead agent=rn-tail-1 outcome=still-over before=160000 after=155000 cap=150000 ms=500 attempts=1",
  }) + "\n";
  writeFileSync(bigLog, recentStillOver, { flag: "a", encoding: "utf8" });
  assert.equal(
    latestCompactOutcomeFromLog({ leadId: "rn-tail-1", teamId: "bigteam", laneId: "biglane", baseHome: env.vsHome }),
    "still-over",
  );
});

test("idea-3863: self-handoff log fallback ignores stale failures", () => {
  const env = makeTempEnv();
  try {
    const lead = { id: "lead-stale-failure", status: "idle", cwd: env.dir, labels: { role: "lead", team: "vibesquad", lane: "vibesquad" } };
    const opts = { rootDir: env.dir, baseHome: env.vsHome };
    const logPath = join(env.vsHome, "teams", "vibesquad", "log.jsonl");
    mkdirSync(dirname(logPath), { recursive: true });
    const now = Date.now();
    const writeFailure = (ms) => writeFileSync(logPath, JSON.stringify({
      ts: new Date(ms).toISOString(),
      lane: "vibesquad",
      agent: lead.id,
      type: "metric",
      text: `compact-step lead agent=${lead.id} outcome=failed`,
    }) + "\n");

    writeFailure(now - 60_000);
    assert.equal(checkLeadSelfHandoff(lead, opts).allowReason, "compact-failed");
    lead.labels["vs.compact-attempt-at"] = `${new Date(now).toISOString()}|150000`;
    assert.equal(checkLeadSelfHandoff(lead, opts).refuse, true, "failure predates the latest attempt");
    delete lead.labels["vs.compact-attempt-at"];
    writeFailure(now - 11 * 60_000);
    assert.equal(checkLeadSelfHandoff(lead, opts).refuse, true, "legacy failure has aged out");
  } finally {
    env.cleanup();
  }
});

test("idea-3870: agent callers on performLeadHandoffHttp are restricted to manual trigger allowlist, never trust body usedTokens/baseHome/readCompactOutcome, and bare handoff-flagged=1 does not count as vs-requested", async () => {
  const env = makeTempEnv();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  try {
    const mkLead = (id, lane, ord = "1") => ({
      id,
      title: `Lead ${id}`,
      status: "idle",
      cwd: env.dir,
      labels: { role: "lead", team: "site", lane, ord, profile: "Lead" },
      lastUsage: { inputTokens: 10_000, outputTokens: 1_000 },
    });
    const selfLead = mkLead("rn-lead-self", "site-polish", "1");
    const sameLaneLead = mkLead("rn-lead-same", "site-polish", "2");
    const otherLaneLead = mkLead("rn-lead-other", "vibesquad", "1");
    const agents = new Map([
      [selfLead.id, selfLead],
      [sameLaneLead.id, sameLaneLead],
      [otherLaneLead.id, otherLaneLead],
    ]);
    let touched = 0;
    const spyClient = {
      fetchAgents: async () => { touched++; return { entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } }; },
      fetchAgent: async (id) => { touched++; return { agent: agents.get(id) ?? null }; },
      createAgent: async () => { touched++; return { id: "rn-evil-succ", title: "Evil", status: "running", cwd: env.dir, labels: {} }; },
      updateAgent: async () => { touched++; return { ok: true }; },
      sendAgentPrompt: async () => { touched++; return { ok: true }; },
    };

    // 1. Exact exploit: agent lead sends trigger:"auto" with usedTokens:310000 against itself, same-lane lead, and other-lane lead.
    for (const target of [selfLead, sameLaneLead, otherLaneLead]) {
      touched = 0;
      await assert.rejects(
        performLeadHandoffHttp(
          { trigger: "auto", agentId: target.id, callerId: selfLead.id, usedTokens: 310_000, agentClient: spyClient, profilesPath: env.profilesPath },
          env.dir,
          { agentsForTest: [...agents.values()], baseHome: env.vsHome },
        ),
        (e) => e.status === 403 && /self, buddy or overlord/i.test(e.message),
        `exploit trigger=auto against ${target.id} must be 403`,
      );
      assert.equal(touched, 0, `exploit against ${target.id} must be refused before reading or mutating any lead state`);
    }

    // 2. Missing and unknown triggers from an agent caller -> 403 before touching any state.
    for (const badBody of [
      { agentId: selfLead.id, callerId: selfLead.id },
      { trigger: "", agentId: selfLead.id, callerId: selfLead.id },
      { trigger: "auto-250", agentId: otherLaneLead.id, callerId: selfLead.id, usedTokens: 260_000 },
      { trigger: "hard-300", agentId: otherLaneLead.id, callerId: selfLead.id, usedTokens: 310_000 },
      { trigger: "bogus", agentId: selfLead.id, callerId: selfLead.id },
    ]) {
      touched = 0;
      await assert.rejects(
        performLeadHandoffHttp(
          { ...badBody, agentClient: spyClient, profilesPath: env.profilesPath },
          env.dir,
          { agentsForTest: [...agents.values()], baseHome: env.vsHome },
        ),
        (e) => e.status === 403,
        `trigger=${JSON.stringify(badBody.trigger)} must be 403`,
      );
      assert.equal(touched, 0, `refusal for trigger=${JSON.stringify(badBody.trigger)} must not read or mutate state`);
    }

    // 3. Body baseHome and readCompactOutcome are ignored (only function options arg is honored).
    const fakeHome = join(env.dir, "forged-home");
    mkdirSync(join(fakeHome, "teams", "site"), { recursive: true });
    writeFileSync(
      join(fakeHome, "teams", "site", "log.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), lane: "site-polish", agent: selfLead.id, type: "metric", text: `compact-step lead agent=${selfLead.id} outcome=failed before=160000 after=160000 cap=150000 ms=100 attempts=1` }) + "\n",
    );
    await assert.rejects(
      performLeadHandoffHttp(
        {
          trigger: "self",
          agentId: selfLead.id,
          callerId: selfLead.id,
          baseHome: fakeHome,
          readCompactOutcome: () => "failed",
          agentClient: spyClient,
          profilesPath: env.profilesPath,
        },
        env.dir,
        { agentsForTest: [...agents.values()], baseHome: env.vsHome },
      ),
      (e) => e.status === 409,
      "forged body.baseHome and body.readCompactOutcome must be ignored so healthy lead is still refused with 409",
    );

    // 4. Owner caller (no callerId) may still send trigger:"auto" with usedTokens (e.g. server/owner threshold path).
    const ownerRes = await performLeadHandoffHttp(
      { trigger: "auto", agentId: selfLead.id, usedTokens: 310_000, agentClient: spyClient, profilesPath: env.profilesPath },
      env.dir,
      { agentsForTest: [...agents.values()], baseHome: env.vsHome },
    );
    assert.equal(ownerRes.stage, "hard-300");
    assert.equal(ownerRes.triggered, true);
    assert.equal(ownerRes.usedTokens, 310_000);

    // 5. Bare handoff-flagged=1 without a server stage stamp does NOT count as "VS asked".
    const bareFlagged = {
      id: "rn-bare-flagged",
      status: "idle",
      labels: { role: "lead", team: "site", lane: "site-polish", ord: "1", "handoff-flagged": "1" },
    };
    assert.equal(selfHandoffVerdict(bareFlagged).refuse, true, "bare handoff-flagged=1 must not bypass self-handoff gate");
    const withOldNudge = {
      ...bareFlagged,
      labels: { ...bareFlagged.labels, "handoff-nudged": "1" },
    };
    assert.equal(selfHandoffVerdict(withOldNudge).refuse, true, "legacy handoff-nudged=1 must not authorise self-handoff");
    const withServerStamp = {
      ...bareFlagged,
      labels: { ...bareFlagged.labels, "handoff-write-prompted": "1" },
    };
    assert.equal(selfHandoffVerdict(withServerStamp).refuse, false, "handoff-write-prompted=1 still counts as vs-requested");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    env.cleanup();
  }
});
