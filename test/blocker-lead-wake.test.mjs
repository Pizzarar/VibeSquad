// idea-4630 L3: verify each automatic non-gate blocker wakes a live idle lead through the real agent-duties wake path
// (scanLogs -> noteEntry -> queueWake -> dispatchWakes -> flushWake -> paseo.agents.ref(lead).send).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { poolIds } from "../server/headroom-spill.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { createRestartRequest, createRestartRequestLoop } from "../server/restart-request.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { openDecisions } from "../server/decisions.mjs";
import { noteLaneSpawnOutcome, spawnStreakPath } from "../server/spawn-streak.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

const TEST_TMP_ROOT = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 4000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(20);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function withSandbox(fn) {
  return async () => {
    mkdirSync(TEST_TMP_ROOT, { recursive: true });
    const dir = mkdtempSync(path.join(TEST_TMP_ROOT, "vs-blocker-wake-"));
    const home = path.join(dir, "home");
    const repo = path.join(dir, "VibeSquad");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const teamsFile = path.join(home, "teams.json");
    const teams = [{
      id: "vibesquad",
      name: "VibeSquad",
      hub: "vibesquad",
      paths: [repo],
      lanes: [
        { id: "vibesquad", name: "Hub", paths: [repo] },
        { id: "bug-chaser", name: "Bug", paths: [repo] },
        { id: "usage", code: "usa", name: "Usage", paths: [repo] },
      ],
    }];
    writeFileSync(teamsFile, JSON.stringify({ teams }), "utf8");
    writeFileSync(path.join(home, "settings.json"), JSON.stringify({ runner: { quietHours: { enabled: false } } }), "utf8");
    const prev = {
      VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
      VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
    };
    process.env.VIBESQUAD_HOME = home;
    process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
    try {
      await fn({ dir, home, repo, teams });
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function appendTeamLog(home, team, entry) {
  const dir = path.join(home, "teams", team);
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "log.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

function makeLead(id, repo, lane, extra = {}) {
  return {
    id,
    title: `Lead ${lane}`,
    cwd: repo,
    status: "idle",
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { team: "vibesquad", lane, role: "lead", ord: "1", ...(extra.labels ?? {}) },
  };
}

function makeHarness(sb, agents, pluginOverrides = {}) {
  const sent = [];
  let createHook = null;
  const server = {
    before: (name, fn) => {
      if (name === "agent.create") createHook = fn;
      return () => {};
    },
    on: () => () => {},
  };
  const stop = createPlugin({
    startWatcher: false,
    briefRoot: sb.repo,
    debounceMs: 10,
    retryBaseMs: 10,
    leadWakeCooldownMs: 0,
    leadWakeRetryBaseMs: 20,
    leadWakeMaxRetries: 2,
    firstPromptRedeliverMs: 60_000,
    setLabels: async () => {},
    archiveAgent: async () => {},
    isWorktreeDirty: async () => false,
    watchSets: false,
    ...pluginOverrides,
  })(server);
  const paseo = {
    agents: {
      ref: (id) => ({
        refresh: async () => (agents.has(id) ? { agent: agents.get(id) } : null),
        send: async (text, opts) => { sent.push({ to: id, text, opts }); },
        archive: async () => {},
        detach: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
    },
  };
  stop.setPaseo(paseo);
  return { stop, sent, scanLogs: stop.scanLogs, createHook: () => createHook };
}

test("L3: spawn hold blocker from Buddy caller wakes the live lane lead", withSandbox(async (sb) => {
  const lead = makeLead("rn-bug-lead", sb.repo, "bug-chaser");
  const buddy = {
    id: "rn-bug-buddy",
    title: "Buddy bug-chaser",
    cwd: sb.repo,
    status: "idle",
    role: "brainstorm",
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { team: "vibesquad", lane: "bug-chaser", role: "brainstorm" },
  };
  const h = makeHarness(sb, new Map([[lead.id, lead], [buddy.id, buddy]]));
  try {
    h.scanLogs(true);
    const file = spawnStreakPath({ VIBESQUAD_HOME: sb.home });
    for (let i = 1; i <= 3; i++) {
      await noteLaneSpawnOutcome({ team: "vibesquad", lane: "bug-chaser", agentId: `rn-dead${i}`, outcome: "failed", error: "boom" }, { file });
    }
    const backend = {
      createAgent: async () => assert.fail("held lane must refuse worker spawn"),
      sendAgentPrompt: async () => {},
      fetchAgents: async () => ({ entries: [] }),
    };
    const ctx = createContext({
      env: { VIBESQUAD_HOME: sb.home, VS_EXP6_END: "2999-01-01T00:00:00Z" },
      ...verifiedIdentity({ agentId: "rn-bug-buddy", team: "vibesquad", lane: "bug-chaser", role: "brainstorm" }, { backend, teams: sb.teams }),
      cwd: sb.repo,
      teams: sb.teams,
      loadProfiles: async () => USER_PROFILES,
      withBackend: async (_t, fn) => fn(backend),
      findLiveLeads: async () => [],
      writeLog: async (entry) => {
        appendTeamLog(sb.home, "vibesquad", { agent: "rn-bug-buddy", lane: "bug-chaser", ...entry });
        return entry;
      },
    });
    await assert.rejects(() => callTool(ctx, "spawn_worker", { title: "w", prompt: "go", profile: "Implement", labels: { ab: "pin" } }), /SPAWN HOLD lane bug-chaser/);
    h.scanLogs(false);
    const wake = await until(() => h.sent.find((s) => s.to === lead.id), 4000, "spawn-hold buddy wake");
    assert.match(wake.text, /lane bug-chaser: \[blocker\] SPAWN HOLD lane bug-chaser:/);
    assert.equal(wake.opts?.serverPing, true);
  } finally {
    h.stop();
  }
}));

test("L3: spawn hold blocker from owner caller wakes the live lane lead", withSandbox(async (sb) => {
  const lead = makeLead("rn-bug-lead", sb.repo, "bug-chaser");
  const h = makeHarness(sb, new Map([[lead.id, lead]]));
  try {
    h.scanLogs(true);
    const file = spawnStreakPath({ VIBESQUAD_HOME: sb.home });
    for (let i = 1; i <= 3; i++) {
      await noteLaneSpawnOutcome({ team: "vibesquad", lane: "bug-chaser", agentId: `rn-dead${i}`, outcome: "failed", error: "boom" }, { file });
    }
    const backend = {
      createAgent: async () => assert.fail("held lane must refuse worker spawn"),
      sendAgentPrompt: async () => {},
      fetchAgents: async () => ({ entries: [] }),
    };
    const ctx = createContext({
      env: { VIBESQUAD_HOME: sb.home, VS_EXP6_END: "2999-01-01T00:00:00Z" },
      identity: { team: "vibesquad", lane: "bug-chaser" },
      cwd: sb.repo,
      teams: sb.teams,
      loadProfiles: async () => USER_PROFILES,
      withBackend: async (_t, fn) => fn(backend),
      findLiveLeads: async () => [],
      writeLog: async (entry) => {
        assert.equal(entry.type, "blocker");
        assert.equal(entry.team, "vibesquad");
        assert.equal(entry.lane, "bug-chaser");
        appendTeamLog(sb.home, entry.team, { agent: "you", lane: entry.lane, type: entry.type, text: entry.text });
        return entry;
      },
    });
    await assert.rejects(() => callTool(ctx, "spawn_worker", { title: "w", prompt: "go", profile: "Implement", labels: { ab: "pin" }, team: "vibesquad", lane: "bug-chaser" }), /SPAWN HOLD lane bug-chaser/);
    h.scanLogs(false);
    const wake = await until(() => h.sent.find((s) => s.to === lead.id), 4000, "spawn-hold owner wake");
    assert.match(wake.text, /lane bug-chaser: \[blocker\] SPAWN HOLD lane bug-chaser:/);
    assert.equal(wake.opts?.serverPing, true);
  } finally {
    h.stop();
  }
}));

test("L3: restart sync-refused blocker wakes the live hub lead", withSandbox(async (sb) => {
  const ove = makeLead("rn-ove", sb.repo, "vibesquad");
  const h = makeHarness(sb, new Map([[ove.id, ove]]));
  try {
    h.scanLogs(true);
    let now = Date.parse("2026-12-31T22:00:00.000Z");
    createRestartRequest(sb.home, { tip: "abc1234def", requestedBy: ove.id, team: "vibesquad", lane: "vibesquad", needs: "build", now });
    const loop = createRestartRequestLoop({
      home: sb.home,
      env: { VIBESQUAD_HOME: sb.home, VIBESQUAD_TEST_LOCK_DIR: sb.dir },
      teams: () => sb.teams,
      now: () => now,
      listAgents: async () => [ove],
      heldList: async () => null,
      runtimeLag: async () => ({ sha: "1111111aaaabbbb", behind: 3 }),
      sync: async () => ({ ok: false, reason: "refused: dirty tree" }),
      fire: async () => assert.fail("must not fire when sync refuses"),
      runVs: async (args) => {
        if (args[0] === "log") {
          const teamIdx = args.indexOf("--team");
          const laneIdx = args.indexOf("--lane");
          const team = teamIdx >= 0 ? args[teamIdx + 1] : "vibesquad";
          const lane = laneIdx >= 0 ? args[laneIdx + 1] : "vibesquad";
          appendTeamLog(sb.home, team, { agent: "vibesquad-server", lane, type: args[1], text: args[2] });
        }
        return { ok: true };
      },
    });
    await loop.tick(); // requested -> ready -> sync refused -> abort + log blocker
    now += 60_000;
    await loop.tick();
    h.scanLogs(false);
    const wake = await until(() => h.sent.find((s) => s.to === ove.id), 4000, "sync-refused wake");
    assert.match(wake.text, /lane vibesquad: \[blocker\] .*runtime NOT updated/);
    assert.equal(wake.opts?.serverPing, true);
  } finally {
    h.stop();
  }
}));

test("L3: no-eligible-pool blocker wakes the live lane lead", withSandbox(async (sb) => {
  const lead = makeLead("rn-bug-lead", sb.repo, "bug-chaser");
  const h = makeHarness(sb, new Map([[lead.id, lead]]), {
    usageProviders: poolIds().map((id) => ({ id, usedPct: 100 })),
  });
  try {
    h.scanLogs(true);
    const request = { config: { cwd: sb.repo }, labels: { team: "vibesquad", lane: "bug-chaser", profile: "Implement", role: "worker" } };
    await assert.rejects(h.createHook()({ request }), { code: "NO_ELIGIBLE_POOL", spawnRefused: true });
    h.scanLogs(false);
    const wake = await until(() => h.sent.find((s) => s.to === lead.id), 4000, "no-eligible-pool wake");
    assert.match(wake.text, /lane bug-chaser: \[blocker\] No eligible pool for implement\./);
    assert.equal(wake.opts?.serverPing, true);
  } finally {
    h.stop();
  }
}));

test("L3: model-drift blocker routes to hub lane vibesquad and wakes the Overlord (no model-agnostic-ops lead)", withSandbox(async (sb) => {
  const ove = makeLead("rn-ove", sb.repo, "vibesquad");
  const h = makeHarness(sb, new Map([[ove.id, ove]]), {
    startWatcher: true,
    watchIntervalMs: 20,
    modelDrift: {
      file: path.join(sb.home, "model-drift.json"),
      bootDelayMs: 0,
      team: "vibesquad",
      probe: async () => ({ opencode: { loaded: true, cached: true, ids: ["zzz/new-drift-model"] } }),
    },
  });
  try {
    const wake = await until(() => h.sent.find((s) => s.to === ove.id), 4000, "model-drift Overlord wake");
    assert.match(wake.text, /lane vibesquad: \[blocker\] Model drift: opencode lists zzz\/new-drift-model/);
    assert.equal(wake.opts?.serverPing, true);
  } finally {
    h.stop();
  }
}));

test("idea-4638 L3: billing spawn hold logs money needs-you (no blocker wake) and closes it when a worker completes", withSandbox(async (sb) => {
  const lead = makeLead("rn-bug-lead", sb.repo, "bug-chaser");
  const h = makeHarness(sb, new Map([[lead.id, lead]]));
  try {
    h.scanLogs(true);
    const file = spawnStreakPath({ VIBESQUAD_HOME: sb.home });
    for (let i = 1; i <= 3; i++) {
      await noteLaneSpawnOutcome({
        team: "vibesquad",
        lane: "bug-chaser",
        agentId: `rn-dead${i}`,
        outcome: "failed",
        error: "Insufficient credits. This account never purchased credits.",
      }, { file });
    }
    const backend = {
      createAgent: async () => assert.fail("held lane must refuse worker spawn"),
      sendAgentPrompt: async () => {},
      fetchAgents: async () => ({ entries: [] }),
    };
    const ctx = createContext({
      env: { VIBESQUAD_HOME: sb.home, VS_EXP6_END: "2999-01-01T00:00:00Z" },
      ...verifiedIdentity({ agentId: lead.id, team: "vibesquad", lane: "bug-chaser", role: "lead" }, { backend, teams: sb.teams }),
      cwd: sb.repo,
      teams: sb.teams,
      loadProfiles: async () => USER_PROFILES,
      withBackend: async (_t, fn) => fn(backend),
      findLiveLeads: async () => [],
      writeLog: async (entry) => {
        const res = appendVsLogEntry({ teamId: "vibesquad", laneId: "bug-chaser", agent: lead.id, ...entry }, { homeDir: sb.home });
        return res.entry;
      },
    });
    await assert.rejects(() => callTool(ctx, "spawn_worker", { title: "w", prompt: "go", profile: "Implement", labels: { ab: "pin" } }), /SPAWN HOLD lane bug-chaser/);
    h.scanLogs(false);
    await wait(80);
    assert.equal(h.sent.filter((s) => s.to === lead.id).length, 0, "money needs-you must not emit a blocker lead wake");

    const logFile = path.join(sb.home, "teams", "vibesquad", "log.jsonl");
    const readEntries = () => readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const before = openDecisions({ squads: [{ id: "vibesquad", name: "VibeSquad", entries: readEntries() }], agents: [lead], teams: sb.teams });
    assert.equal(before.length, 1);
    assert.equal(before[0].gate, "money");

    const rb = new RunnerBackend({ client: { home: path.join(sb.home, "runner") }, hooks: false, buildPrefix: async () => "" });
    rb.spawnStreakFile = file;
    rb.homeDir = sb.home;
    await rb._noteSpawnOutcome({ team: "vibesquad", lane: "bug-chaser", agentId: "rn-ok", outcome: "completed" });

    const after = openDecisions({ squads: [{ id: "vibesquad", name: "VibeSquad", entries: readEntries() }], agents: [lead], teams: sb.teams });
    assert.equal(after.length, 0, "money needs-you must close once the hold clears");
  } finally {
    h.stop();
  }
}));

test("idea-4649: refused wake logs one concise line per unique refusal (agent, reason, origin)", withSandbox(async (sb) => {
  const lead = makeLead("rn-log-lead", sb.repo, "bug-chaser");
  // Missing wakeVersion/wakeOrigins simulates a stripped/unverified runner snapshot.
  const unstamped = {
    id: "rn-unstamped-worker",
    title: "Worker",
    cwd: sb.repo,
    status: "idle",
    labels: { team: "vibesquad", lane: "bug-chaser", role: "worker" },
  };
  const h = makeHarness(sb, new Map([[lead.id, lead], [unstamped.id, unstamped]]));
  const lines = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => lines.push(args.join(" "));
  console.error = (...args) => lines.push(args.join(" "));
  try {
    h.scanLogs(true);
    const entry = {
      lane: "bug-chaser",
      type: "blocker",
      agent: unstamped.id,
      text: "blocked",
      refs: [unstamped.id],
    };
    appendTeamLog(sb.home, "vibesquad", entry);
    appendTeamLog(sb.home, "vibesquad", entry);
    h.scanLogs(false);
    await wait(80);
    assert.equal(h.sent.length, 0, "unstamped snapshot must still refuse wake");
    const wakeLines = lines.filter((l) => l.includes("wake refused:"));
    assert.equal(wakeLines.length, 1, `expected deduped single log line, got: ${JSON.stringify(wakeLines)}`);
    assert.match(wakeLines[0], /agent=rn-unstamped-worker/);
    assert.match(wakeLines[0], /reason=missing-wake-version/);
    assert.match(wakeLines[0], /origin=none/);
  } finally {
    console.log = origLog;
    console.error = origErr;
    h.stop();
  }
}));
