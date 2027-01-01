// Disposable end-to-end & regression tests proving the REAL ordinary One Chat project conversation
// lead delegation path (VS_TOOLS.spawn_worker -> agent-duties agent.created / agent.turn_ended /
// authoritative log.jsonl [done] -> noteWorkerDone -> guarded closeFinishedWorker / archiveDeliveredWorker)
// wires to self-closing specialist teams WITHOUT calling any scheduler API or module:
// - zero manual lanes in teams.json (project-only One Chat scope)
// - H1: never infer success from turn end / text / idle; require authoritative completion report;
//   separate team record closure from guarded archive; reuse closeFinishedWorker/archiveDeliveredWorker
//   with all existing guards (dirty, open ask, active, pending permissions, error, follow-up/CAS, live art duet)
// - M1: archived worker without done report reconciles as cancelled, never done/completed
// - L1: synthetic project-only scope limited to teams with zero manual lanes
// - L2: boot reconciliation runs via setPaseo without any new spawn and is safe before first turn
// - normal successful auto-close with zero duplicate events
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { addCommitment, holdCommitment, listCommitments } from "../server/commitments.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { VS_TOOLS } from "../server/mcp/tools.mjs";
import {
  isOneChatSpecialistScope,
  listSpecialistSyncFailures,
  listSpecialistTeams,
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

function setupOneChatSandbox(t, { lanes = [] } = {}) {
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

  runGit(sandbox, "init", "-q", "-b", "feature", repoDir);
  runGit(repoDir, "commit", "-qm", "initial base", "--allow-empty");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-shop", wtA, "feature");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-audio", wtB, "feature");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-audio-rework", wtBRework, "feature");

  const teamsFile = join(homeDir, "teams.json");
  const profilesFile = join(homeDir, "profiles.json");
  const initialRegistry = {
    teams: [{ id: PROJECT, name: "Demo", controller: "one-chat", paths: [repoDir], lanes }],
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

  const agents = new Map();
  const timelines = new Map();
  const leadSends = [];
  const spawnCalls = [];
  let seq = 0;

  const leadRec = {
    id: "rn-lead00000001",
    title: "Demo Lead",
    status: "idle",
    cwd: repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "lead", team: PROJECT, lane: lanes.length === 0 ? PROJECT : lanes[0].id },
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
        refresh: async () => {
          const a = agents.get(id);
          return a ? { agent: { ...a, labels: { ...(a.labels ?? {}) } } } : null;
        },
        send: async (text) => {
          leadSends.push({ id, text });
          return { delivered: true };
        },
        timeline: {
          refetch: async () => ({ entries: timelines.get(id) ?? [] }),
        },
      }),
    },
  });

  const makeHooksHarness = (extraDeps = {}) => {
    const onHandlers = new Map();
    const paseo = makePaseo();
    const casArchiveCalls = [];
    const rawArchiveCalls = [];
    const stop = createPlugin({
      startWatcher: false,
      doneSweepOnStart: false,
      briefRoot,
      setLabels: async (id, nextLabels) => {
        const a = agents.get(id);
        if (a) a.labels = { ...(a.labels ?? {}), ...nextLabels };
      },
      archiveAgentIf: async (id, cond) => {
        casArchiveCalls.push({ id, cond });
        if (typeof extraDeps.onArchiveIf === "function") {
          const custom = await extraDeps.onArchiveIf(id, cond);
          if (custom !== undefined) return custom;
        }
        const a = agents.get(id);
        if (!a) return { applied: false };
        if (cond?.ifTurns !== undefined && a.turns !== cond.ifTurns) return { applied: false };
        if (cond?.ifLastSeq !== undefined && a.lastSeq !== cond.ifLastSeq) return { applied: false };
        a.archivedAt = new Date().toISOString();
        a.status = "closed";
        return { applied: true };
      },
      archiveAgent: async (id) => {
        rawArchiveCalls.push(id);
        const a = agents.get(id);
        if (a) {
          a.archivedAt = new Date().toISOString();
          a.status = "closed";
        }
      },
      ...extraDeps,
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
    stop.setPaseo(paseo);
    const emit = async (event, payload) => {
      for (const fn of onHandlers.get(event) ?? []) {
        await fn(payload, { paseo });
      }
    };
    return {
      stop,
      emit,
      paseo,
      casArchiveCalls,
      rawArchiveCalls,
      scanLogs: (baseline = false) => stop.scanLogs(baseline),
      flushSpecialists: () => stop.flushSpecialists(),
      reconcileSpecialistTeams: () => stop.reconcileSpecialistTeams(),
    };
  };

  const makeLeadCtx = (getHooks, { lane = "" } = {}) => ({
    cwd: repoDir,
    rootDir: repoDir,
    teams: initialRegistry.teams,
    env: {
      VIBESQUAD_HOME: homeDir,
      VS_AGENT_ID: leadRec.id,
      VS_AGENT_TOKEN: "lead-tok",
      VS_ROLE: "lead",
      VS_TEAM: PROJECT,
      ...(lane ? { VS_LANE: lane } : {}),
    },
    identity: {
      agentId: leadRec.id,
      token: "lead-tok",
      role: "lead",
      team: PROJECT,
      lane,
    },
    verifyAgent: async () => ({ id: leadRec.id, role: "lead", team: PROJECT, lane }),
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
          turns: 1,
          lastSeq: 1,
          lastPromptAt: Date.now(),
          archivedAt: null,
          wakeVersion: 1,
          wakeOrigins: [],
          parentAgentId: leadRec.id,
          labels: { ...(spawnBody.labels ?? {}) },
        };
        spawnCalls.push(spawnBody);
        agents.set(id, rec);
        timelines.set(id, []);
        await getHooks().emit("agent.created", { agent: rec });
        return { agent: rec };
      },
    }),
  });

  return {
    sandbox,
    homeDir,
    briefRoot,
    repoDir,
    wtA,
    wtB,
    wtBRework,
    teamsFile,
    initialRegistry,
    initialRegistryRaw,
    agents,
    timelines,
    leadSends,
    spawnCalls,
    leadRec,
    makeHooksHarness,
    makeLeadCtx,
    logFile: join(homeDir, "teams", PROJECT, "log.jsonl"),
  };
}

test("ordinary One Chat project lead spawn_worker + authoritative done report hooks drive parallel specialist teams, durable recovery, boot reconciliation, and zero manual lanes", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, wtB, wtBRework, teamsFile, initialRegistryRaw, agents, timelines, spawnCalls, logFile } = env;

  const scope = { teamId: PROJECT };
  const ledgerScope = { teamId: PROJECT, laneId: PROJECT };
  const cmtPending = (await addCommitment(
    ledgerScope,
    { kind: "ask", title: "Hold seasonal theme until after launch", sourceMsgId: "msg-owner-1", sourceIndex: 0 },
    { homeDir },
  )).commitment;
  await holdCommitment(ledgerScope, cmtPending.id, { reason: "owner parked" }, { homeDir });

  let failArchiveOnceFor = null;
  let hooks = env.makeHooksHarness({
    onArchiveIf: async (id) => {
      if (failArchiveOnceFor && id === failArchiveOnceFor) {
        failArchiveOnceFor = null;
        throw new Error("transient runner archive outage");
      }
      return undefined;
    },
  });
  t.after(() => hooks.stop());
  await hooks.flushSpecialists();

  const leadCtx = env.makeLeadCtx(() => hooks);

  // 1. Lead delegates TWO PARALLEL JOBS from the single project conversation via real spawn_worker.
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
  assert.ok(spawnA.specialistTeamId);
  assert.ok(spawnB.specialistTeamId);
  assert.notEqual(spawnA.specialistTeamId, spawnB.specialistTeamId);
  assert.equal(agents.get(spawnA.id)?.labels?.orphan, undefined);
  assert.equal(agents.get(spawnB.id)?.labels?.orphan, undefined);
  assert.equal(listSpecialistTeams(scope, { open: true }, { homeDir }).length, 2);
  assert.equal(readFileSync(teamsFile, "utf8"), initialRegistryRaw);

  // 2. Job A ends turn -> inline digest writes authoritative [done] to log.jsonl.
  //    Before log processing, turn_ended alone MUST NOT close Team A or archive worker A!
  failArchiveOnceFor = spawnA.id;
  const workerA = agents.get(spawnA.id);
  workerA.status = "idle";
  timelines.set(spawnA.id, [
    { item: { type: "assistant_message", text: "PASS: Completed shop pacing curves and verified unit tests." } },
  ]);
  await hooks.emit("agent.turn_ended", { agent: workerA, turnId: "turn-a-1", outcome: { kind: "completed" } });
  assert.equal(summarizeSpecialistTeams(scope, { homeDir }).openCount, 2, "turn_ended alone does not close Team A before authoritative done report");

  // Process the authoritative [done] report via scanLogs -> noteEntry -> noteWorkerDone -> closeFinishedWorker (CAS).
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  const afterA = summarizeSpecialistTeams(scope, { homeDir });
  assert.equal(afterA.closedCount, 1, "Team A auto-closed on authoritative done report");
  assert.equal(afterA.openCount, 1, "Team B stayed open while Job B is still running");
  assert.equal(afterA.recentClosed[0].id, spawnA.specialistTeamId);
  assert.equal(afterA.recentClosed[0].outcome, "completed");
  assert.equal(hooks.rawArchiveCalls.length, 0, "no direct raw archive fallback used");
  assert.ok(hooks.casArchiveCalls.some((c) => c.id === spawnA.id), "guarded CAS archiveAgentIf was invoked");

  // Durable, observable archive failure recorded in recovery.json AND VS log.
  const pendingFailuresAfterA = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  assert.equal(pendingFailuresAfterA.length, 1);
  assert.equal(pendingFailuresAfterA[0].op, "archive");
  assert.equal(pendingFailuresAfterA[0].agentId, spawnA.id);
  assert.match(pendingFailuresAfterA[0].error, /transient runner archive outage/);
  assert.ok(readFileSync(specialistTeamsRecoveryPath(scope, { homeDir }), "utf8").includes(spawnA.id));

  // Rescanning log.jsonl after Team A's silent [done] summary must NOT emit duplicate events or duplicate archive attempts.
  const casCountBeforeRescan = hooks.casArchiveCalls.length;
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  assert.equal(hooks.casArchiveCalls.length, casCountBeforeRescan, "silent team-close [done] summary triggers zero duplicate events");

  // 3. Job B fails -> real agent.turn_ended records failure durably and keeps Team B OPEN for rework.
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

  // 4. Lead delegates rework worker for Job B (respawnOf: workerB1.id) -> joins Team B.
  const spawnBRework = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Audio pop rework",
    profile: "Implement",
    prompt: "Fix audio codec assertion in wt-audio-rework",
    cwd: wtBRework,
    labels: { job: "audio-pop", feature: "Audio pop", doing: "Reworking audio fix", respawnOf: spawnB.id },
  });
  assert.equal(spawnCalls.length, 3);
  assert.equal(spawnBRework.specialistTeamId, spawnB.specialistTeamId);

  // 5. Simulate server restart mid-run: worker B2 completes with an authoritative [done] report in log.jsonl
  //    while server is down. Boot plugin #2 (setPaseo triggers boot reconciliation WITHOUT any new spawn!).
  hooks.stop();
  const workerB2 = agents.get(spawnBRework.id);
  workerB2.status = "idle";
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date().toISOString(),
      agent: spawnBRework.id,
      lane: PROJECT,
      type: "done",
      text: "PASS: Rework fixed audio codec assertion and passed tests.",
      refs: [spawnBRework.id],
    }) + "\n",
    "utf8",
  );

  hooks = env.makeHooksHarness();
  await hooks.flushSpecialists();

  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0, "pending archive recovery replayed at boot without new spawn");
  assert.ok(agents.get(spawnA.id)?.archivedAt, "worker A archived via guarded CAS on boot recovery");
  assert.equal(hooks.rawArchiveCalls.length, 0, "boot reconciliation used guarded CAS, never raw archive");

  const finalSummary = summarizeSpecialistTeams(scope, { homeDir });
  assert.equal(finalSummary.openCount, 0, "all temporary specialist teams closed after boot reconciliation");
  assert.equal(finalSummary.closedCount, 2);
  const finalTeamB = finalSummary.recentClosed.find((x) => x.id === spawnB.specialistTeamId);
  assert.equal(finalTeamB.outcome, "completed");
  assert.equal(finalTeamB.members.length, 2);
  assert.equal(finalTeamB.members[0].status, "failed");
  assert.equal(finalTeamB.members[1].status, "done");
  assert.equal(agents.get(spawnB.id)?.archivedAt, null, "failed worker B1 is preserved unarchived (idea-3141 / H1)");
  assert.ok(agents.get(spawnBRework.id)?.archivedAt, "completed rework worker B2 archived via guarded CAS");

  // 6. Scheduler non-duplication.
  const schedSpawn = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Scheduler-owned worker",
    profile: "Implement",
    prompt: "Managed by scheduler",
    cwd: wtA,
    labels: { job: "sched-job", feature: "Sched", doing: "Sched work", "vs.scheduler-attempt": "att-1" },
  });
  assert.equal(schedSpawn.specialistTeamId, undefined);
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).length, 2);

  // 7. Durable store, VS log history, zero manual lanes, preserved pending commitment.
  assert.equal(JSON.parse(readFileSync(specialistTeamsStorePath(scope, { homeDir }), "utf8")).teams.length, 2);
  assert.equal(readFileSync(teamsFile, "utf8"), initialRegistryRaw);
  const logsFinal = readJsonl(logFile);
  assert.ok(logsFinal.some((e) => e.type === "metric" && String(e.text).includes("specialist-team-sync-recovered")));
  assert.ok(logsFinal.filter((e) => e.type === "done" && String(e.text).includes("specialist-team")).length >= 2);
  const openCommitments = listCommitments(ledgerScope, { open: true }, { homeDir });
  assert.equal(openCommitments.length, 1);
  assert.equal(openCommitments[0].id, cmtPending.id);
  assert.equal(openCommitments[0].state, "held");
});

test("H1 regression (actual hook paths): turn end without done report never closes, and guarded archive preserves dirty, open ask, active, pending permissions, error, follow-up/CAS, live art partner, and FAIL reports", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, wtB, agents, timelines, logFile } = env;
  const scope = { teamId: PROJECT };

  let dirtyCwds = new Set();
  let forceCasStaleFor = null;
  const hooks = env.makeHooksHarness({
    isWorktreeDirty: async (cwd) => dirtyCwds.has(cwd),
    onArchiveIf: async (id) => {
      if (forceCasStaleFor && id === forceCasStaleFor) return { applied: false };
      return undefined;
    },
  });
  t.after(() => hooks.stop());
  await hooks.flushSpecialists();

  const leadCtx = env.makeLeadCtx(() => hooks);

  const spawnJob = async (job, cwd, extraLabels = {}) =>
    VS_TOOLS.spawn_worker.run(leadCtx, {
      title: `Job ${job}`,
      profile: extraLabels.profile || "Implement",
      prompt: `Work on ${job}`,
      cwd,
      labels: { job, feature: job, doing: `Working on ${job}`, ...extraLabels },
    });

  const emitDoneLog = (agentId, text = "PASS: finished work") => {
    appendFileSync(
      logFile,
      JSON.stringify({ ts: new Date().toISOString(), agent: agentId, lane: PROJECT, type: "done", text, refs: [agentId] }) + "\n",
      "utf8",
    );
    hooks.scanLogs(false);
  };

  // 1. Turn end with no authoritative done report (suppressed/empty text) -> team stays OPEN, worker stays LIVE.
  const sNoReport = await spawnJob("no-report", wtA);
  const wNoReport = agents.get(sNoReport.id);
  wNoReport.status = "idle";
  timelines.set(sNoReport.id, []);
  await hooks.emit("agent.turn_ended", { agent: wNoReport, turnId: "t-empty", outcome: { kind: "completed" } });
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  assert.equal(listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === sNoReport.specialistTeamId), true);
  assert.equal(wNoReport.archivedAt, null, "no-report idle worker preserved live");

  // 2. Dirty worktree -> team record closes completed, but dirty worker is preserved LIVE.
  const sDirty = await spawnJob("dirty-wt", wtB);
  const wDirty = agents.get(sDirty.id);
  wDirty.status = "idle";
  dirtyCwds.add(wtB);
  emitDoneLog(sDirty.id);
  await hooks.flushSpecialists();
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sDirty.specialistTeamId)?.state, "closed");
  assert.equal(wDirty.archivedAt, null, "dirty worktree worker preserved live");
  dirtyCwds.delete(wtB);

  // 3. Open ask (needs-you) -> team record closes completed, but worker with open ask is preserved LIVE.
  const sAsk = await spawnJob("open-ask", wtA);
  const wAsk = agents.get(sAsk.id);
  wAsk.status = "idle";
  appendFileSync(
    logFile,
    JSON.stringify({ ts: new Date().toISOString(), agent: sAsk.id, lane: PROJECT, type: "needs-you", text: "Need owner input", refs: [sAsk.id] }) + "\n",
    "utf8",
  );
  emitDoneLog(sAsk.id);
  await hooks.flushSpecialists();
  assert.equal(wAsk.archivedAt, null, "worker with open ask preserved live");

  // 4. Active / bgHeld worker -> preserved LIVE.
  const sActive = await spawnJob("active-bg", wtA);
  const wActive = agents.get(sActive.id);
  wActive.status = "running";
  emitDoneLog(sActive.id);
  await hooks.flushSpecialists();
  assert.equal(wActive.archivedAt, null, "active running worker preserved live");

  // 5. Pending permissions / requiresAttention -> preserved LIVE.
  const sPerm = await spawnJob("pending-perm", wtA);
  const wPerm = agents.get(sPerm.id);
  wPerm.status = "idle";
  wPerm.pendingPermissions = [{ id: "perm-1" }];
  emitDoneLog(sPerm.id);
  await hooks.flushSpecialists();
  assert.equal(wPerm.archivedAt, null, "worker with pending permissions preserved live");

  // 6. Error status -> preserved LIVE.
  const sErr = await spawnJob("err-status", wtA);
  const wErr = agents.get(sErr.id);
  wErr.status = "error";
  emitDoneLog(sErr.id);
  await hooks.flushSpecialists();
  assert.equal(wErr.archivedAt, null, "error-status worker preserved live");

  // 7. Fast follow-up / CAS stale (archiveAgentIf returns { applied: false }) -> preserved LIVE.
  const sCas = await spawnJob("cas-stale", wtA);
  const wCas = agents.get(sCas.id);
  wCas.status = "idle";
  forceCasStaleFor = sCas.id;
  emitDoneLog(sCas.id);
  await hooks.flushSpecialists();
  assert.equal(wCas.archivedAt, null, "worker with stale CAS snapshot (follow-up send) preserved live");
  forceCasStaleFor = null;

  // 8. Live Art Director / Painter duet partner -> Director preserved LIVE while Painter is live.
  const painterRec = {
    id: "rn-painter0001",
    title: "Art Painter",
    status: "running",
    cwd: wtA,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Art Painter", job: "boss-sprite" },
  };
  agents.set(painterRec.id, painterRec);
  const sDir = await spawnJob("boss-sprite", wtA, { profile: "Art Director" });
  const wDir = agents.get(sDir.id);
  wDir.status = "idle";
  wDir.labels.profile = "Art Director";
  emitDoneLog(sDir.id);
  await hooks.flushSpecialists();
  assert.equal(wDir.archivedAt, null, "Art Director with live Painter partner preserved live");

  // 9. Authoritative FAIL report -> team stays OPEN with status=failed, worker preserved LIVE.
  const sFail = await spawnJob("fail-report", wtA);
  const wFail = agents.get(sFail.id);
  wFail.status = "idle";
  emitDoneLog(sFail.id, "FAIL 1/0/0 abcdef1: regression found");
  await hooks.flushSpecialists();
  const teamFail = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sFail.specialistTeamId);
  assert.equal(teamFail?.state, "open", "FAIL report keeps specialist team open");
  assert.equal(teamFail?.members[0]?.status, "failed");
  assert.equal(wFail.archivedAt, null, "failed worker preserved live");

  // 10. Normal clean idle worker -> auto-closes team AND archives cleanly via CAS with zero raw archive fallback.
  const sClean = await spawnJob("clean-ok", wtA);
  const wClean = agents.get(sClean.id);
  wClean.status = "idle";
  emitDoneLog(sClean.id, "PASS: clean work verified");
  await hooks.flushSpecialists();
  const teamClean = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sClean.specialistTeamId);
  assert.equal(teamClean?.state, "closed");
  assert.equal(teamClean?.outcome, "completed");
  assert.ok(wClean.archivedAt, "clean idle worker auto-archived via guarded CAS");
  assert.equal(hooks.rawArchiveCalls.length, 0, "never used unguarded raw archive");
});

test("M1 & L2 regression: boot reconciliation runs without new spawn, marks archived-without-done-report as cancelled (never completed), and leaves pre-first-turn idle workers untouched", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, wtB, agents, logFile } = env;
  const scope = { teamId: PROJECT };

  // Create three open specialist teams via plugin #1, then stop plugin #1 (simulate server shutdown).
  const hooks1 = env.makeHooksHarness({ reconcileSpecialistsOnStart: false });
  const leadCtx = env.makeLeadCtx(() => hooks1);

  const sDone = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Finished before restart",
    profile: "Implement",
    prompt: "Finish work",
    cwd: wtA,
    labels: { job: "done-before-restart", feature: "F1", doing: "D1" },
  });
  const sArchivedNoReport = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Archived without report",
    profile: "Implement",
    prompt: "Cancelled while down",
    cwd: wtA,
    labels: { job: "archived-no-report", feature: "F2", doing: "D2" },
  });
  const sBeforeFirstTurn = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Not started yet",
    profile: "Implement",
    prompt: "Waiting for first turn",
    cwd: wtB,
    labels: { job: "pre-first-turn", feature: "F3", doing: "D3" },
  });
  hooks1.stop();

  // State while server is down:
  // - sDone: idle + authoritative [done] report in log.jsonl
  agents.get(sDone.id).status = "idle";
  appendFileSync(
    logFile,
    JSON.stringify({ ts: new Date().toISOString(), agent: sDone.id, lane: PROJECT, type: "done", text: "PASS: finished before restart", refs: [sDone.id] }) + "\n",
    "utf8",
  );
  // - sArchivedNoReport: archived by owner/external action with NO done report (M1)
  agents.get(sArchivedNoReport.id).status = "closed";
  agents.get(sArchivedNoReport.id).archivedAt = new Date().toISOString();
  // - sBeforeFirstTurn: idle before its first turn (turns=0), NO done report (L2)
  agents.get(sBeforeFirstTurn.id).status = "idle";
  agents.get(sBeforeFirstTurn.id).turns = 0;

  // Boot fresh plugin #2 -> setPaseo runs boot reconciliation WITHOUT emitting any agent.created spawn!
  const hooks2 = env.makeHooksHarness();
  t.after(() => hooks2.stop());
  await hooks2.flushSpecialists();

  const all = listSpecialistTeams(scope, {}, { homeDir });
  const tDone = all.find((x) => x.id === sDone.specialistTeamId);
  const tArchived = all.find((x) => x.id === sArchivedNoReport.specialistTeamId);
  const tPreTurn = all.find((x) => x.id === sBeforeFirstTurn.specialistTeamId);

  // L2: Team with done report reconciled & closed at boot without needing any new spawn.
  assert.equal(tDone?.state, "closed");
  assert.equal(tDone?.outcome, "completed");
  assert.ok(agents.get(sDone.id)?.archivedAt, "completed worker archived via guarded CAS at boot");

  // M1: Archived worker without done report is marked cancelled, NEVER done/completed!
  assert.equal(tArchived?.members[0]?.status, "cancelled", "archived without done report must be cancelled, not done");
  assert.notEqual(tArchived?.outcome, "completed", "archived without done report must never close as completed");
  const logs = readJsonl(logFile);
  assert.equal(
    logs.some((e) => e.type === "done" && String(e.text).includes(sArchivedNoReport.specialistTeamId)),
    false,
    "no false done history log for archived-without-report team",
  );

  // L2: Pre-first-turn idle worker stays running/open and unarchived!
  assert.equal(tPreTurn?.state, "open", "pre-first-turn idle worker team stays open");
  assert.equal(tPreTurn?.members[0]?.status, "running");
  assert.equal(agents.get(sBeforeFirstTurn.id)?.archivedAt, null, "pre-first-turn idle worker is not archived");
});

test("L1 regression: synthetic project-only scope is limited to zero-lane One Chat teams in both isOneChatSpecialistScope and spawn_worker", async (t) => {
  const cfgWithLanes = {
    teams: [{ id: "proj", controller: "one-chat", lanes: [{ id: "main", controller: "one-chat" }] }],
  };
  const cfgZeroLanes = {
    teams: [{ id: "proj", controller: "one-chat", lanes: [] }],
  };
  assert.equal(isOneChatSpecialistScope("proj", "", cfgWithLanes), false, "team with manual lanes does not accept empty lane");
  assert.equal(isOneChatSpecialistScope("proj", "proj", cfgWithLanes), false, "team with manual lanes does not accept synthetic team-id lane");
  assert.equal(isOneChatSpecialistScope("proj", "main", cfgWithLanes), true, "registered one-chat lane is accepted");
  assert.equal(isOneChatSpecialistScope("proj", "", cfgZeroLanes), true, "zero-lane one-chat team accepts empty lane");
  assert.equal(isOneChatSpecialistScope("proj", "proj", cfgZeroLanes), true, "zero-lane one-chat team accepts project-id lane");

  // Actual spawn_worker path: lead with empty lane on a One Chat team that HAS manual lanes must NOT stamp lane=<team>.
  const env = setupOneChatSandbox(t, { lanes: [{ id: "main", name: "Main", controller: "one-chat" }] });
  const hooks = env.makeHooksHarness();
  t.after(() => hooks.stop());
  const leadCtxNoLane = env.makeLeadCtx(() => hooks, { lane: "" });

  const spawned = await VS_TOOLS.spawn_worker.run(leadCtxNoLane, {
    title: "Worker without lane",
    profile: "Implement",
    prompt: "Do work",
    cwd: env.wtA,
    labels: { job: "no-lane", feature: "F", doing: "D" },
  });
  assert.equal(env.spawnCalls.length, 1);
  assert.notEqual(env.spawnCalls[0].labels.lane, PROJECT, "spawn_worker must not stamp synthetic lane=<team> when team has manual lanes");
  assert.equal(spawned.specialistTeamId, undefined, "no specialist team opened under unregistered synthetic lane");
});
