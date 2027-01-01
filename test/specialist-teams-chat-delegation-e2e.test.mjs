// Disposable end-to-end test proving the REAL ordinary One Chat project conversation
// lead delegation path (VS_TOOLS.spawn_worker -> agent-duties agent.created / agent.turn_ended)
// wires to self-closing specialist teams WITHOUT calling any scheduler API or module:
// - zero manual lanes in teams.json (project-only One Chat scope)
// - two parallel jobs delegated by the project lead -> two concurrent temporary teams
// - zero duplicate spawns, zero duplicate teams
// - independent auto-closure with worker archiving and durable VS log history
// - failure -> durable open state -> rework join via respawnOf -> simulated restart recovery -> auto-closure
// - durable, observable sync-failure recovery journal (never console.warn only)
// - unrelated pending/held commitments preserved
// - scheduler-managed spawns (vs.scheduler-attempt) are never duplicated
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { addCommitment, holdCommitment, listCommitments } from "../server/commitments.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { VS_TOOLS } from "../server/mcp/tools.mjs";
import {
  listSpecialistSyncFailures,
  listSpecialistTeams,
  reconcileSpecialistTeams,
  specialistTeamsRecoveryPath,
  specialistTeamsStorePath,
  summarizeSpecialistTeams,
} from "../server/specialist-teams.mjs";

const PROJECT = "demo";

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function readJsonl(filePath) {
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("ordinary One Chat project lead spawn_worker + completion hooks drive parallel specialist teams, durable failure/restart recovery, and zero manual lanes", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-chat-delegation-e2e-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const homeDir = join(sandbox, "home");
  const briefRoot = join(sandbox, "briefs");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(briefRoot, { recursive: true });

  const repoDir = join(sandbox, "repo");
  const wtA = join(sandbox, "wt-shop");
  const wtB = join(sandbox, "wt-audio");
  const wtBRework = join(sandbox, "wt-audio-rework");

  // 1. Disposable git repo + linked worktrees (no main checkout edits).
  runGit(sandbox, "init", "-q", "-b", "feature", repoDir);
  runGit(repoDir, "commit", "-qm", "initial base", "--allow-empty");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-shop", wtA, "feature");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-audio", wtB, "feature");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-audio-rework", wtBRework, "feature");

  // 2. Project-only One Chat teams.json with ZERO manual lanes.
  const teamsFile = join(homeDir, "teams.json");
  const profilesFile = join(homeDir, "profiles.json");
  const initialRegistry = {
    teams: [{ id: PROJECT, name: "Demo", controller: "one-chat", paths: [repoDir], lanes: [] }],
  };
  const initialRegistryRaw = JSON.stringify(initialRegistry, null, 2) + "\n";
  writeFileSync(teamsFile, initialRegistryRaw, "utf8");
  writeFileSync(
    profilesFile,
    JSON.stringify({
      profiles: [{ id: "implement", name: "Implement", roleKey: "implement", provider: "claude", model: "claude-sonnet-4-6" }],
    }),
    "utf8",
  );

  const prevEnv = {
    VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
    VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
    VIBESQUAD_PROFILES_PATH: process.env.VIBESQUAD_PROFILES_PATH,
  };
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VIBESQUAD_PROFILES_PATH = profilesFile;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // 3. Unrelated pending/held commitment in project-only scope — must remain preserved throughout.
  const scope = { teamId: PROJECT };
  const ledgerScope = { teamId: PROJECT, laneId: PROJECT };
  const cmtPending = (await addCommitment(
    ledgerScope,
    { kind: "ask", title: "Hold seasonal theme until after launch", sourceMsgId: "msg-owner-1", sourceIndex: 0 },
    { homeDir },
  )).commitment;
  await holdCommitment(ledgerScope, cmtPending.id, { reason: "owner parked" }, { homeDir });

  // 4. In-memory runner/paseo facade wired to REAL createPlugin hooks (agent.created + agent.turn_ended).
  const agents = new Map();
  const timelines = new Map();
  const spawnCalls = [];
  let seq = 0;
  let failArchiveOnceFor = null;

  const leadRec = {
    id: "rn-lead00000001",
    title: "Demo Lead",
    status: "running",
    cwd: repoDir,
    archivedAt: null,
    labels: { role: "lead", team: PROJECT, lane: PROJECT },
  };
  agents.set(leadRec.id, leadRec);

  const makePaseo = () => ({
    agents: {
      list: async ({ filter } = {}) => ({
        entries: [...agents.values()]
          .filter((a) => filter?.includeArchived || !a.archivedAt)
          .map((agent) => ({ agent })),
      }),
      ref: (id) => ({
        get: async () => agents.get(id) ?? null,
        snapshot: async () => agents.get(id) ?? null,
        send: async () => ({ delivered: true }),
        timeline: {
          refetch: async () => ({ entries: timelines.get(id) ?? [] }),
        },
      }),
    },
  });

  const makeHooksHarness = () => {
    const onHandlers = new Map();
    const paseo = makePaseo();
    const stop = createPlugin({
      startWatcher: false,
      doneSweepOnStart: false,
      briefRoot,
      setLabels: async (id, nextLabels) => {
        const a = agents.get(id);
        if (a) a.labels = { ...(a.labels ?? {}), ...nextLabels };
      },
      archiveAgent: async (id) => {
        if (failArchiveOnceFor && id === failArchiveOnceFor) {
          failArchiveOnceFor = null;
          throw new Error("transient runner archive outage");
        }
        const a = agents.get(id);
        if (a) {
          a.archivedAt = new Date().toISOString();
          a.status = "closed";
        }
      },
    })({
      before: () => () => {},
      on: (name, fn) => {
        const list = onHandlers.get(name) ?? [];
        list.push(fn);
        onHandlers.set(name, list);
        return () => {
          const cur = onHandlers.get(name) ?? [];
          onHandlers.set(name, cur.filter((x) => x !== fn));
        };
      },
    });
    const emit = async (event, payload) => {
      for (const fn of onHandlers.get(event) ?? []) {
        await fn(payload, { paseo });
      }
    };
    return { stop, emit, paseo };
  };

  let hooks = makeHooksHarness();
  t.after(() => hooks.stop());

  // 5. Real authorized One Chat project lead context for VS_TOOLS.spawn_worker.
  const leadCtx = {
    cwd: repoDir,
    rootDir: repoDir,
    teams: initialRegistry.teams,
    env: {
      VIBESQUAD_HOME: homeDir,
      VS_AGENT_ID: leadRec.id,
      VS_AGENT_TOKEN: "lead-tok",
      VS_ROLE: "lead",
      VS_TEAM: PROJECT,
      // Omit VS_LANE intentionally to prove project-only One Chat needs zero manual lanes.
    },
    identity: {
      agentId: leadRec.id,
      token: "lead-tok",
      role: "lead",
      team: PROJECT,
      lane: "",
    },
    verifyAgent: async () => ({ id: leadRec.id, role: "lead", team: PROJECT, lane: "" }),
    loadProfiles: async () => [
      { name: "Implement", roleKey: "implement", provider: "claude", model: "claude-sonnet-4-6" },
    ],
    resolveProfile: async (name) => ({
      profile: { name, roleKey: "implement" },
      spawn: { provider: "claude", model: "claude-sonnet-4-6" },
    }),
    implementerArms: [],
    readCaps: () => ({}),
    writeLog: async () => {},
    withBackend: async (_opts, fn) => fn({
      fetchAgents: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
      listAgents: async () => [...agents.values()],
      createAgent: async (spawnBody) => {
        seq += 1;
        const id = `rn-wrk${String(seq).padStart(8, "0")}`;
        const rec = {
          id,
          title: spawnBody.config.title,
          cwd: spawnBody.config.cwd,
          provider: spawnBody.config.provider,
          model: spawnBody.config.model,
          status: "running",
          archivedAt: null,
          parentAgentId: leadRec.id,
          labels: { ...(spawnBody.labels ?? {}) },
        };
        spawnCalls.push(spawnBody);
        agents.set(id, rec);
        timelines.set(id, []);
        // Real runner emits agent.created right after createAgent succeeds.
        await hooks.emit("agent.created", { agent: rec });
        return { agent: rec };
      },
    }),
  };

  // 6. Lead delegates TWO PARALLEL JOBS from the single project conversation via real spawn_worker.
  const spawnA = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Shop pacing pass",
    profile: "Implement",
    prompt: "Tune shop pacing curves in wt-shop",
    cwd: wtA,
    labels: { job: "shop-pacing", feature: "Shop pacing", doing: "Tuning shop pacing curves" },
  });
  const spawnB = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Audio pop fix",
    profile: "Implement",
    prompt: "Fix audio pop in wt-audio",
    cwd: wtB,
    labels: { job: "audio-pop", feature: "Audio pop", doing: "Fixing audio pop" },
  });

  assert.equal(spawnCalls.length, 2, "exactly 2 workers spawned (zero duplicate spawns)");
  assert.ok(spawnA.specialistTeamId, "spawn A returned its temporary specialistTeamId");
  assert.ok(spawnB.specialistTeamId, "spawn B returned its temporary specialistTeamId");
  assert.notEqual(spawnA.specialistTeamId, spawnB.specialistTeamId, "two parallel jobs opened two distinct temporary teams");
  assert.equal(agents.get(spawnA.id)?.labels?.orphan, undefined, "project-only One Chat worker is not marked orphan");
  assert.equal(agents.get(spawnB.id)?.labels?.orphan, undefined, "project-only One Chat worker is not marked orphan");

  const openNow = listSpecialistTeams(scope, { open: true }, { homeDir });
  assert.equal(openNow.length, 2, "both temporary specialist teams are open concurrently");
  assert.equal(readFileSync(teamsFile, "utf8"), initialRegistryRaw, "teams.json untouched (zero manual lanes)");

  // 7. Job A completes -> real agent.turn_ended auto-closes Team A, archives worker A, preserves Team B.
  // Inject a one-time archive outage on worker A to prove failure recovery is DURABLE and OBSERVABLE (not console.warn only).
  failArchiveOnceFor = spawnA.id;
  const workerA = agents.get(spawnA.id);
  workerA.status = "idle";
  timelines.set(spawnA.id, [
    { type: "assistant_message", text: "Completed shop pacing curves and verified unit tests." },
  ]);
  await hooks.emit("agent.turn_ended", { agent: workerA, turnId: "turn-a-1", outcome: { kind: "completed" } });

  const afterA = summarizeSpecialistTeams(scope, { homeDir });
  assert.equal(afterA.closedCount, 1, "Team A auto-closed on completion");
  assert.equal(afterA.openCount, 1, "Team B stayed open while Job B is still running");
  assert.equal(afterA.recentClosed[0].id, spawnA.specialistTeamId);
  assert.equal(afterA.recentClosed[0].outcome, "completed");

  // Durable, observable archive failure recorded in recovery.json AND VS log!
  const pendingFailuresAfterA = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  assert.equal(pendingFailuresAfterA.length, 1, "archive failure durably persisted in recovery journal");
  assert.equal(pendingFailuresAfterA[0].op, "archive");
  assert.equal(pendingFailuresAfterA[0].agentId, spawnA.id);
  assert.match(pendingFailuresAfterA[0].error, /transient runner archive outage/);
  assert.ok(readFileSync(specialistTeamsRecoveryPath(scope, { homeDir }), "utf8").includes(spawnA.id));

  const logFile = join(homeDir, "teams", PROJECT, "log.jsonl");
  const logsMid = readJsonl(logFile);
  assert.ok(
    logsMid.some((e) => e.type === "metric" && String(e.text).includes("specialist-team-sync-error")),
    "sync failure is observable in durable VS team log",
  );

  // 8. Job B fails -> real agent.turn_ended records failure durably and keeps Team B OPEN for rework.
  const workerB1 = agents.get(spawnB.id);
  workerB1.status = "error";
  await hooks.emit("agent.turn_ended", {
    agent: workerB1,
    turnId: "turn-b-1",
    outcome: { kind: "failed", error: { message: "audio codec assertion failed" } },
  });

  const teamBAfterFail = listSpecialistTeams(scope, { open: true }, { homeDir }).find((x) => x.id === spawnB.specialistTeamId);
  assert.ok(teamBAfterFail, "Team B remains open after worker failure");
  assert.equal(teamBAfterFail.members[0].status, "failed");

  // 9. Lead delegates rework worker for Job B (respawnOf: workerB1.id) -> joins Team B (no duplicate team!).
  const spawnBRework = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Audio pop rework",
    profile: "Implement",
    prompt: "Fix audio codec assertion in wt-audio-rework",
    cwd: wtBRework,
    labels: { job: "audio-pop", feature: "Audio pop", doing: "Reworking audio fix", respawnOf: spawnB.id },
  });
  assert.equal(spawnCalls.length, 3, "exactly 1 rework worker spawned");
  assert.equal(spawnBRework.specialistTeamId, spawnB.specialistTeamId, "rework worker joined existing open Team B");
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).length, 2, "still exactly 2 temporary teams total");

  // 10. Simulate server restart mid-run: stop plugin 1, worker B2 completes while server is down,
  //     start fresh plugin 2 + reconcileSpecialistTeams -> replays durable recovery + auto-closes Team B!
  hooks.stop();
  const workerB2 = agents.get(spawnBRework.id);
  workerB2.status = "idle";
  workerB2.lastSummary = "Rework fixed audio codec assertion and passed tests.";

  hooks = makeHooksHarness();
  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    getAgent: async (id) => agents.get(id) ?? null,
    archiveAgent: async (id) => {
      const a = agents.get(id);
      if (a) {
        a.archivedAt = new Date().toISOString();
        a.status = "closed";
      }
    },
    appendLog: async (entry) => {
      const { appendVsLogEntry } = await import("../server/brainstorm.mjs");
      await appendVsLogEntry(
        {
          teamId: entry.team,
          laneId: entry.lane,
          agent: "plugin",
          type: entry.type === "specialist-team-opened" ? "metric" : entry.type,
          text: entry.text,
          refs: entry.refs ?? [],
        },
        { homeDir },
      );
    },
  });

  assert.equal(rec.recovered.length, 1, "pending archive recovery replayed and marked recovered after restart");
  assert.equal(rec.stillPending.length, 0, "zero pending recovery failures remain");
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);
  assert.ok(agents.get(spawnA.id)?.archivedAt, "worker A archived by restart recovery");

  const finalSummary = summarizeSpecialistTeams(scope, { homeDir });
  assert.equal(finalSummary.openCount, 0, "all temporary specialist teams closed after restart reconciliation");
  assert.equal(finalSummary.closedCount, 2, "both teams closed with durable history");
  const finalTeamB = finalSummary.recentClosed.find((x) => x.id === spawnB.specialistTeamId);
  assert.equal(finalTeamB.outcome, "completed");
  assert.equal(finalTeamB.members.length, 2, "Team B preserves both failed attempt and rework attempt in history");
  assert.equal(finalTeamB.members[0].status, "failed");
  assert.equal(finalTeamB.members[1].status, "done");
  assert.ok(agents.get(spawnB.id)?.archivedAt, "failed worker B1 archived on Team B closure");
  assert.ok(agents.get(spawnBRework.id)?.archivedAt, "rework worker B2 archived on Team B closure");

  // 11. Scheduler non-duplication: a worker carrying vs.scheduler-attempt is skipped by chat delegation hooks.
  const schedSpawn = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Scheduler-owned worker",
    profile: "Implement",
    prompt: "Managed by scheduler",
    cwd: wtA,
    labels: { job: "sched-job", feature: "Sched", doing: "Sched work", "vs.scheduler-attempt": "att-1" },
  });
  assert.equal(schedSpawn.specialistTeamId, undefined, "scheduler-managed spawn does not open a duplicate chat team");
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).length, 2, "team count unchanged after scheduler-marked spawn");

  // 12. Durable store, VS log history, zero manual lanes, and preserved pending commitment.
  const persisted = JSON.parse(readFileSync(specialistTeamsStorePath(scope, { homeDir }), "utf8"));
  assert.equal(persisted.teams.length, 2);
  assert.equal(readFileSync(teamsFile, "utf8"), initialRegistryRaw, "teams.json byte-for-byte unchanged (zero manual lanes)");
  const logsFinal = readJsonl(logFile);
  assert.ok(logsFinal.some((e) => e.type === "metric" && String(e.text).includes("specialist-team-sync-recovered")));
  assert.ok(logsFinal.filter((e) => e.type === "done" && String(e.text).includes("specialist-team")).length >= 2);
  const openCommitments = listCommitments(ledgerScope, { open: true }, { homeDir });
  assert.equal(openCommitments.length, 1);
  assert.equal(openCommitments[0].id, cmtPending.id);
  assert.equal(openCommitments[0].state, "held");
});
