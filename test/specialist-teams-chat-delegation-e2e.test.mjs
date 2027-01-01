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
import { heldFromLogText, laneHasOpenNeedsYou, unitsHeldByQuestion } from "../server/idle-lane-kick.mjs";
import { VS_TOOLS } from "../server/mcp/tools.mjs";
import {
  addSpecialistMember,
  dispatchSpecialistTeam,
  isOneChatSpecialistScope,
  listSpecialistSyncFailures,
  listSpecialistTeams,
  reconcileSpecialistTeams,
  recordChatDelegationSpawn,
  recordSpecialistMemberOutcome,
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

  // 3. Job B fails -> real agent.turn_ended records failure durably while keeping Team B OPEN
  //    (active resumable worker B1 stays unarchived so it can resume or accept a replacement).
  const workerB1 = agents.get(spawnB.id);
  workerB1.status = "error";
  await hooks.emit("agent.turn_ended", {
    agent: workerB1,
    turnId: "turn-b-1",
    outcome: { kind: "failed", error: { message: "audio codec assertion failed" } },
  });

  const teamBAfterFail = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === spawnB.specialistTeamId);
  assert.ok(teamBAfterFail, "Team B retained in durable store after worker failure");
  assert.equal(teamBAfterFail.state, "open", "resumable failed chat worker keeps team open");
  assert.equal(teamBAfterFail.members[0].status, "failed");
  assert.equal(workerB1.archivedAt, null, "failed worker B1 is preserved unarchived");

  // 4. Lead delegates rework worker for Job B (respawnOf: workerB1.id) -> joins the open Team B
  //    superseding failed worker B1 without losing failed member history.
  const spawnBRework = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Audio pop rework",
    profile: "Implement",
    prompt: "Fix audio codec assertion in wt-audio-rework",
    cwd: wtBRework,
    labels: { job: "audio-pop", feature: "Audio pop", doing: "Reworking audio fix", respawnOf: spawnB.id },
  });
  assert.equal(spawnCalls.length, 3);
  assert.equal(spawnBRework.specialistTeamId, spawnB.specialistTeamId);
  const teamBWithRework = listSpecialistTeams(scope, { open: true }, { homeDir }).find((x) => x.id === spawnB.specialistTeamId);
  assert.equal(teamBWithRework?.members.length, 2);
  assert.equal(teamBWithRework?.members[1]?.supersedesAgentId, spawnB.id);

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

  // 9. Authoritative FAIL report -> keeps team OPEN with worker preserved LIVE for fix round (idea-3141 / H1).
  //    Once abandoned (unattended final outcome), settles closed [failed] with a metric log (never done or decision).
  const sFail = await spawnJob("fail-report", wtA);
  const wFail = agents.get(sFail.id);
  wFail.status = "idle";
  emitDoneLog(sFail.id, "FAIL 1/0/0 abcdef1: regression found");
  await hooks.flushSpecialists();
  const teamFailOpen = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sFail.specialistTeamId);
  assert.equal(teamFailOpen?.state, "open", "resumable FAIL report keeps team open for fix round");
  assert.equal(teamFailOpen?.members[0]?.status, "failed");
  assert.equal(wFail.archivedAt, null, "failed worker preserved live");

  await hooks.emit("agent.abandoned", { agentId: sFail.id });
  await hooks.flushSpecialists();
  const teamFail = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sFail.specialistTeamId);
  assert.equal(teamFail?.state, "closed", "abandoned failed worker settles team closed");
  assert.equal(teamFail?.outcome, "failed");
  assert.equal(teamFail?.members[0]?.status, "failed");
  assert.equal(wFail.archivedAt, null, "failed worker preserved live");
  const failLogs = readJsonl(logFile);
  assert.equal(
    failLogs.some((e) => e.type === "done" && String(e.text).includes(sFail.specialistTeamId)),
    false,
    "failed team settlement never writes a done history line",
  );
  assert.equal(
    failLogs.some((e) => e.type === "decision" && String(e.text).includes(sFail.specialistTeamId)),
    false,
    "failed team settlement never writes a decision line (M1: must not clear open owner asks)",
  );
  assert.equal(
    failLogs.some((e) => e.type === "metric" && String(e.text).includes(sFail.specialistTeamId) && String(e.text).includes("closed [failed]")),
    true,
    "failed team settlement records a metric history line",
  );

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

  // M1 + M4: Archived worker without done report is marked cancelled and settles the team as cancelled, NEVER completed!
  assert.equal(tArchived?.state, "closed", "all-terminal cancelled team settles closed on boot reconciliation");
  assert.equal(tArchived?.outcome, "cancelled", "archived without done report settles as cancelled");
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

test("M2 parity regression: lead, Buddy, Overlord, retired manager, and non-verdict worker done refs never close active workers or mask FAIL (live and restart)", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, wtB, agents, logFile, leadRec } = env;
  const scope = { teamId: PROJECT };

  // Register manager roles, a non-digest worker, and a real digest agent.
  const buddyRec = {
    id: "rn-buddy0000001",
    title: "Buddy",
    status: "idle",
    cwd: env.repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "brainstorm", team: PROJECT, lane: PROJECT },
  };
  const overlordRec = {
    id: "rn-overlord0001",
    title: "Overlord",
    status: "idle",
    cwd: env.repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "overlord", team: PROJECT, lane: PROJECT },
  };
  const retiredLeadRec = {
    id: "rn-oldlead00001",
    title: "Former Lead",
    status: "idle",
    cwd: env.repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "former-lead", team: PROJECT, lane: PROJECT },
  };
  const digestRec = {
    id: "rn-digest000001",
    title: "Digest",
    status: "idle",
    cwd: env.repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", digestFor: "rn-any", team: PROJECT, lane: PROJECT },
  };
  for (const rec of [buddyRec, overlordRec, retiredLeadRec, digestRec]) agents.set(rec.id, rec);

  let hooks = env.makeHooksHarness();
  t.after(() => hooks.stop());
  await hooks.flushSpecialists();
  const leadCtx = env.makeLeadCtx(() => hooks);

  const sActive = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Active worker",
    profile: "Implement",
    prompt: "Work on active task",
    cwd: wtA,
    labels: { job: "m2-active", feature: "M2", doing: "Active work" },
  });
  const sFail = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Failing worker",
    profile: "Implement",
    prompt: "Work on failing task",
    cwd: wtB,
    labels: { job: "m2-fail", feature: "M2", doing: "Fail work" },
  });
  const sOtherWorker = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Peer worker",
    profile: "Implement",
    prompt: "Peer work",
    cwd: wtA,
    labels: { job: "m2-peer", feature: "M2", doing: "Peer work" },
  });

  // Make workers idle so a bogus doneReported mark WOULD otherwise close & archive them!
  agents.get(sActive.id).status = "idle";
  agents.get(sFail.id).status = "idle";
  agents.get(sOtherWorker.id).status = "idle";

  const appendDone = (agent, text, refs) => {
    appendFileSync(
      logFile,
      JSON.stringify({ ts: new Date().toISOString(), agent, lane: PROJECT, type: "done", text, refs }) + "\n",
      "utf8",
    );
    hooks.scanLogs(false);
  };

  // 1. Lead, Buddy, Overlord, retired lead (even with PASS prefix!) and non-verdict peer worker refs must NOT close sActive.
  appendDone(leadRec.id, "PASS: milestone shipped", [sActive.id]);
  appendDone(buddyRec.id, "PASS: owner synced", [sActive.id]);
  appendDone(overlordRec.id, "PASS 0/0/0 abcdef1: hub check", [sActive.id]);
  appendDone(retiredLeadRec.id, "PASS: handoff done", [sActive.id]);
  appendDone(sOtherWorker.id, "Finished my part, see ref", [sActive.id]);
  await hooks.flushSpecialists();

  assert.equal(
    listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === sActive.specialistTeamId),
    true,
    "manager and non-verdict refs must not close active worker team",
  );
  assert.equal(agents.get(sActive.id).archivedAt, null, "active worker must stay unarchived");

  // 2. Digest FAIL for sFail -> records member failed while keeping team open and sFail unarchived.
  //    Subsequent Lead/Buddy/Overlord PASS done refs MUST NOT mask FAIL or archive sFail.
  appendDone(digestRec.id, "FAIL 1/0/0 abcdef1: regression in check", [sFail.id]);
  await hooks.flushSpecialists();
  const teamFailBefore = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sFail.specialistTeamId);
  assert.equal(teamFailBefore?.state, "open");
  assert.equal(teamFailBefore?.members[0]?.status, "failed");
  assert.equal(agents.get(sFail.id).archivedAt, null);

  appendDone(leadRec.id, "PASS: closing sprint", [sFail.id]);
  appendDone(buddyRec.id, "PASS: wrapped up", [sFail.id]);
  appendDone(overlordRec.id, "PASS 0/0/0 abcdef1: all clear", [sFail.id]);
  await hooks.flushSpecialists();
  const teamFailAfterManager = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sFail.specialistTeamId);
  assert.equal(teamFailAfterManager?.state, "open", "manager done refs must never close failed worker team");
  assert.equal(teamFailAfterManager?.members[0]?.status, "failed", "manager done refs must never mask FAIL");
  assert.equal(agents.get(sFail.id).archivedAt, null, "manager done refs must never mask FAIL or archive failed worker");

  // 3. Real digest PASS for sActive DOES close & archive sActive via guarded CAS.
  appendDone(digestRec.id, "PASS: verified active worker", [sActive.id]);
  await hooks.flushSpecialists();
  const teamActiveAfter = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === sActive.specialistTeamId);
  assert.equal(teamActiveAfter?.state, "closed");
  assert.equal(teamActiveAfter?.outcome, "completed");
  assert.ok(agents.get(sActive.id).archivedAt, "digest PASS closes and archives worker via guarded CAS");

  // 4. Restart parity: spawn a new worker, stop plugin, write Lead/Buddy/Overlord PASS refs to log.jsonl, boot plugin #2.
  const sRestart = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Restart parity worker",
    profile: "Implement",
    prompt: "Work across restart",
    cwd: wtA,
    labels: { job: "m2-restart", feature: "M2", doing: "Restart check" },
  });
  agents.get(sRestart.id).status = "idle";
  hooks.stop();

  appendFileSync(
    logFile,
    JSON.stringify({ ts: new Date().toISOString(), agent: leadRec.id, lane: PROJECT, type: "done", text: "PASS: lead summary", refs: [sRestart.id] }) + "\n"
      + JSON.stringify({ ts: new Date().toISOString(), agent: overlordRec.id, lane: PROJECT, type: "done", text: "PASS: overlord summary", refs: [sRestart.id] }) + "\n",
    "utf8",
  );

  hooks = env.makeHooksHarness();
  await hooks.flushSpecialists();

  assert.equal(
    listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === sRestart.specialistTeamId),
    true,
    "restart reconciliation matches live: manager done refs never close active worker",
  );
  assert.equal(agents.get(sRestart.id).archivedAt, null, "restart reconciliation never archives worker from manager done refs");
});

test("M4 chat team settlement: multi-worker failure, cancellation, replacement, late reports, archive guards, pending work, and restart reconciliation", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, wtB, wtBRework, agents, logFile } = env;
  const scope = { teamId: PROJECT };
  const ledgerScope = { teamId: PROJECT, laneId: PROJECT };

  const pendingCmt = (await addCommitment(
    ledgerScope,
    { kind: "ask", title: "Keep pending item untouched", sourceMsgId: "msg-m4", sourceIndex: 0 },
    { homeDir },
  )).commitment;
  await holdCommitment(ledgerScope, pendingCmt.id, { reason: "waiting" }, { homeDir });

  const dirtyCwds = new Set([wtB]);
  let hooks = env.makeHooksHarness({
    isWorktreeDirty: async (cwd) => dirtyCwds.has(cwd),
  });
  t.after(() => hooks.stop());
  await hooks.flushSpecialists();
  const leadCtx = env.makeLeadCtx(() => hooks);

  const emitDone = (agentId, text = "PASS: done") => {
    appendFileSync(
      logFile,
      JSON.stringify({ ts: new Date().toISOString(), agent: agentId, lane: PROJECT, type: "done", text, refs: [agentId] }) + "\n",
      "utf8",
    );
    hooks.scanLogs(false);
  };

  // Case 1: Multi-worker team with failure + replacement while open + late report from superseded worker.
  const w1 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Multi W1",
    profile: "Implement",
    prompt: "Part 1",
    cwd: wtA,
    labels: { job: "multi-1", feature: "Multi", doing: "Part 1" },
  });
  const w2 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Multi W2",
    profile: "Implement",
    prompt: "Part 2",
    cwd: wtA,
    labels: { job: "multi-2", feature: "Multi", doing: "Part 2", specialistTeam: w1.specialistTeamId },
  });
  assert.equal(w2.specialistTeamId, w1.specialistTeamId);

  // W1 fails while W2 is still running -> team stays OPEN!
  agents.get(w1.id).status = "error";
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(w1.id),
    turnId: "t-w1-fail",
    outcome: { kind: "failed", error: { message: "W1 crashed" } },
  });
  assert.equal(listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === w1.specialistTeamId), true);

  // Replacement W3 joins same open team (respawnOf: w1.id).
  const w3 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Multi W3 replacement",
    profile: "Implement",
    prompt: "Replace W1",
    cwd: wtBRework,
    labels: { job: "multi-1-fix", feature: "Multi", doing: "Replace W1", respawnOf: w1.id },
  });
  assert.equal(w3.specialistTeamId, w1.specialistTeamId);

  // Late report from superseded W1 must NOT close the team while W2 and W3 are still running.
  emitDone(w1.id, "PASS: late message from superseded W1");
  await hooks.flushSpecialists();
  assert.equal(listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === w1.specialistTeamId), true);

  // W2 and W3 complete -> team settles closed [completed], W2 & W3 archived via CAS, superseded W1 retained unarchived!
  agents.get(w2.id).status = "idle";
  agents.get(w3.id).status = "idle";
  emitDone(w2.id, "PASS: W2 done");
  emitDone(w3.id, "PASS: W3 done");
  await hooks.flushSpecialists();

  const team1 = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === w1.specialistTeamId);
  assert.equal(team1?.state, "closed");
  assert.equal(team1?.outcome, "completed");
  assert.equal(team1?.members.length, 3);
  assert.equal(agents.get(w1.id).archivedAt, null, "superseded/errored W1 stays unarchived");
  assert.ok(agents.get(w2.id).archivedAt, "clean W2 archived via guarded CAS");
  assert.ok(agents.get(w3.id).archivedAt, "clean W3 archived via guarded CAS");

  // Late failure event from W1 after team closed is a safe no-op (no mutation, no deletion).
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(w1.id),
    turnId: "t-w1-late",
    outcome: { kind: "failed", error: { message: "late error" } },
  });
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === w1.specialistTeamId)?.outcome, "completed");

  // Case 2: Multi-worker team where W4 finishes done (dirty worktree -> archive guard preserves live) and W5 fails turn.
  //         While W5 is still live/resumable, team stays OPEN. Once W5 is abandoned (unattended final), settles closed [failed].
  const w4 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Dirty peer W4",
    profile: "Implement",
    prompt: "Dirty peer",
    cwd: wtB,
    labels: { job: "fail-team-1", feature: "FT", doing: "Part 1" },
  });
  const w5 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Failing peer W5",
    profile: "Implement",
    prompt: "Failing peer",
    cwd: wtA,
    labels: { job: "fail-team-2", feature: "FT", doing: "Part 2", specialistTeam: w4.specialistTeamId },
  });
  agents.get(w4.id).status = "idle";
  emitDone(w4.id, "PASS: W4 done on dirty worktree");
  await hooks.flushSpecialists();
  assert.equal(listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === w4.specialistTeamId), true);

  agents.get(w5.id).status = "error";
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(w5.id),
    turnId: "t-w5-fail",
    outcome: { kind: "failed", error: { message: "W5 failed" } },
  });
  assert.equal(
    listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === w4.specialistTeamId)?.state,
    "open",
    "team stays open while failed worker W5 is still live/resumable",
  );
  await hooks.emit("agent.abandoned", { agentId: w5.id });
  await hooks.flushSpecialists();
  const team2 = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === w4.specialistTeamId);
  assert.equal(team2?.state, "closed", "team with [done, abandoned-failed] settles closed when no resumable work remains");
  assert.equal(team2?.outcome, "failed");
  assert.equal(agents.get(w4.id).archivedAt, null, "dirty done worker W4 preserved live by archive guard");
  assert.equal(agents.get(w5.id).archivedAt, null, "failed worker W5 preserved live");

  // Case 3: Cancelled chat worker stays open while live/resumable; archiving it without done settles closed [cancelled] with metric log.
  const w6 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Cancelled W6",
    profile: "Implement",
    prompt: "Cancelled work",
    cwd: wtA,
    labels: { job: "cancel-job", feature: "Cancel", doing: "Cancelled" },
  });
  agents.get(w6.id).status = "cancelled";
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(w6.id),
    turnId: "t-w6-cancel",
    outcome: { kind: "cancelled" },
  });
  assert.equal(
    listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === w6.specialistTeamId)?.state,
    "open",
    "cancelled turn on live resumable worker never closes team prematurely",
  );
  agents.get(w6.id).archivedAt = new Date().toISOString();
  await hooks.emit("agent.archived", { agent: agents.get(w6.id), agentId: w6.id });
  await hooks.flushSpecialists();
  const team3 = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === w6.specialistTeamId);
  assert.equal(team3?.state, "closed");
  assert.equal(team3?.outcome, "cancelled");

  // Case 4: Restart reconciliation settles pre-existing open all-terminal team on disk (e.g. from prior version/crash).
  hooks.stop();
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  store.teams.push({
    id: "stm_legacy_abcdef",
    teamId: PROJECT,
    laneId: PROJECT,
    name: "Legacy stuck failed team",
    goal: "Should settle on boot",
    dispatchKey: "chat:rn-legacyfail01",
    commitmentIds: [pendingCmt.id],
    state: "open",
    outcome: null,
    closeReason: null,
    summary: "",
    members: [
      {
        memberId: "rn-legacyfail01",
        role: "implementer",
        profile: "Implement",
        title: "Legacy failed",
        agentId: "rn-legacyfail01",
        status: "failed",
        summary: "failed before upgrade",
        sha: null,
        refs: [],
        verdict: null,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        archivedAt: null,
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    closedAt: null,
  });
  writeFileSync(storePath, JSON.stringify(store, null, 2) + "\n", "utf8");

  hooks = env.makeHooksHarness();
  await hooks.flushSpecialists();

  const legacyAfter = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === "stm_legacy_abcdef");
  assert.equal(legacyAfter?.state, "closed", "pre-existing open all-terminal team settles on boot");
  assert.equal(legacyAfter?.outcome, "failed");
  assert.equal(summarizeSpecialistTeams(scope, { homeDir }).openCount, 0);
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).length, 4, "no teams deleted; full history retained");
  assert.equal(listCommitments(ledgerScope, { open: true }, { homeDir }).length, 1, "pending work preserved");
});

test("H1/M1/L1-L4 regression (rn-e98536b59e4c): resumable turns preserve later done, failed/cancelled closes preserve open owner asks, boot cancelled archives done peers, cached digest author, createdAt sort, and owner verdict refs", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, agents, logFile, leadRec } = env;
  const scope = { teamId: PROJECT };
  const laneLogFile = join(homeDir, "logs", `${PROJECT}--${PROJECT}.jsonl`);
  mkdirSync(join(homeDir, "logs"), { recursive: true });
  mkdirSync(join(homeDir, "teams", PROJECT), { recursive: true });

  // Seed open owner asks (lane-wide + idea-4699 + unit-alpha) BEFORE any specialist-team closes.
  const askTs = new Date(Date.now() - 1000).toISOString();
  const seedAsk = JSON.stringify({
    ts: askTs,
    agent: leadRec.id,
    lane: PROJECT,
    team: PROJECT,
    type: "needs-you",
    text: "Need owner approval for idea-4699 on unit-alpha before release",
    refs: ["idea-4699"],
  }) + "\n" + JSON.stringify({
    ts: askTs,
    agent: leadRec.id,
    lane: PROJECT,
    team: PROJECT,
    type: "needs-you",
    text: "General lane direction question for owner",
    refs: [],
  }) + "\n";
  appendFileSync(laneLogFile, seedAsk, "utf8");
  appendFileSync(logFile, seedAsk, "utf8");

  let hooks = env.makeHooksHarness();
  t.after(() => hooks.stop());
  await hooks.flushSpecialists();
  const leadCtx = env.makeLeadCtx(() => hooks);

  const emitDone = (agentId, text = "PASS: done", refs = [agentId]) => {
    appendFileSync(
      logFile,
      JSON.stringify({ ts: new Date().toISOString(), agent: agentId, lane: PROJECT, type: "done", text, refs }) + "\n",
      "utf8",
    );
    hooks.scanLogs(false);
  };

  // --- H1a: Failed turn on resumable 1-worker team keeps team OPEN; later done on same worker closes [completed] ---
  const wFailResume = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Resumable failed worker",
    profile: "Implement",
    prompt: "Attempt 1",
    cwd: wtA,
    labels: { job: "h1-fail-resume", feature: "H1", doing: "Fail then resume" },
  });
  agents.get(wFailResume.id).status = "error";
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wFailResume.id),
    turnId: "t-fail-1",
    outcome: { kind: "failed", error: { message: "transient compile failure" } },
  });
  const afterFailTurn = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wFailResume.specialistTeamId);
  assert.equal(afterFailTurn?.state, "open", "H1: failed turn on resumable worker must not close team");
  assert.equal(afterFailTurn?.members[0]?.status, "failed");

  // Same worker resumed and completes -> team transitions to closed [completed] and archives via CAS.
  agents.get(wFailResume.id).status = "idle";
  emitDone(wFailResume.id, "PASS: fixed after resume");
  await hooks.flushSpecialists();
  const afterFailDone = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wFailResume.specialistTeamId);
  assert.equal(afterFailDone?.state, "closed", "H1: later done on resumed worker closes team");
  assert.equal(afterFailDone?.outcome, "completed");
  assert.equal(afterFailDone?.members[0]?.status, "done");
  assert.ok(agents.get(wFailResume.id).archivedAt, "H1: resumed worker archived via guarded CAS after done");

  // --- H1b: Cancelled turn on resumable 1-worker team keeps team OPEN; later done on same worker closes [completed] ---
  const wCancelResume = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Resumable cancelled worker",
    profile: "Implement",
    prompt: "Attempt 1",
    cwd: wtA,
    labels: { job: "h1-cancel-resume", feature: "H1", doing: "Cancel then resume" },
  });
  agents.get(wCancelResume.id).status = "cancelled";
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wCancelResume.id),
    turnId: "t-cancel-1",
    outcome: { kind: "cancelled" },
  });
  const afterCancelTurn = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wCancelResume.specialistTeamId);
  assert.equal(afterCancelTurn?.state, "open", "H1: cancelled turn on resumable worker must not close team");
  assert.equal(afterCancelTurn?.members[0]?.status, "cancelled");

  agents.get(wCancelResume.id).status = "idle";
  emitDone(wCancelResume.id, "PASS: completed after cancel+steer");
  await hooks.flushSpecialists();
  const afterCancelDone = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wCancelResume.specialistTeamId);
  assert.equal(afterCancelDone?.state, "closed");
  assert.equal(afterCancelDone?.outcome, "completed");
  assert.ok(agents.get(wCancelResume.id).archivedAt);

  // --- H1c: FAIL report keeps team OPEN for fix round; later PASS on same worker closes [completed] ---
  const wFailReport = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "FAIL then PASS worker",
    profile: "Implement",
    prompt: "Attempt 1",
    cwd: wtA,
    labels: { job: "h1-fail-report", feature: "H1", doing: "FAIL report then PASS" },
  });
  agents.get(wFailReport.id).status = "idle";
  emitDone(wFailReport.id, "FAIL 1/0/0 abcdef1: first pass failed");
  await hooks.flushSpecialists();
  assert.equal(
    listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wFailReport.specialistTeamId)?.state,
    "open",
    "H1: FAIL report keeps team open for fix round",
  );
  emitDone(wFailReport.id, "PASS 0/0/0 abcdef2: fix verified");
  await hooks.flushSpecialists();
  const afterFailPass = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wFailReport.specialistTeamId);
  assert.equal(afterFailPass?.state, "closed");
  assert.equal(afterFailPass?.outcome, "completed");
  assert.ok(agents.get(wFailReport.id).archivedAt);

  // --- M1: Failed (abandoned) and cancelled (archived) closes write metric, NEVER decision, preserving open owner asks ---
  const wAbandoned = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Abandoned worker",
    profile: "Implement",
    prompt: "Will be abandoned",
    cwd: wtA,
    labels: { job: "m1-abandoned", feature: "M1", doing: "Abandoned" },
  });
  await hooks.emit("agent.abandoned", { agentId: wAbandoned.id });
  await hooks.flushSpecialists();
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wAbandoned.specialistTeamId)?.outcome, "failed");

  const wArchived = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Archived worker",
    profile: "Implement",
    prompt: "Will be archived",
    cwd: wtA,
    labels: { job: "m1-archived", feature: "M1", doing: "Archived" },
  });
  agents.get(wArchived.id).archivedAt = new Date().toISOString();
  await hooks.emit("agent.archived", { agent: agents.get(wArchived.id), agentId: wArchived.id });
  await hooks.flushSpecialists();
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wArchived.specialistTeamId)?.outcome, "cancelled");

  // Verify no specialist-team close wrote a decision line and all open owner asks remain open in idle-lane-kick.
  const laneLogText = readFileSync(laneLogFile, "utf8");
  const allTeamLogs = readJsonl(logFile);
  assert.equal(
    allTeamLogs.some((e) => e.type === "decision" && String(e.text).includes("specialist-team")),
    false,
    "M1: specialist-team closes must never write decision lines",
  );
  assert.equal(
    await laneHasOpenNeedsYou({ teamId: PROJECT, laneId: PROJECT, baseHome: homeDir, nowMs: Date.now() }),
    true,
    "M1: lane-wide open owner ask remains open after failed/cancelled specialist-team closes",
  );
  assert.equal(
    heldFromLogText(laneLogText, Date.now()).has("idea-4699"),
    true,
    "M1: idea-4699 card hold remains open after failed/cancelled specialist-team closes",
  );
  assert.equal(
    unitsHeldByQuestion(laneLogText, [{ id: "unit-alpha", title: "Unit Alpha" }], Date.now()).has("unit-alpha"),
    true,
    "M1: unit-alpha question hold remains open after failed/cancelled specialist-team closes",
  );

  // --- L4: Owner ("you") done lines with verdict credit refs both live and on restart; non-verdict does not ---
  const wOwnerLive = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Owner verdict live",
    profile: "Implement",
    prompt: "Owner live check",
    cwd: wtA,
    labels: { job: "l4-live", feature: "L4", doing: "Live owner verdict" },
  });
  agents.get(wOwnerLive.id).status = "idle";
  emitDone("you", "Non-verdict owner note", [wOwnerLive.id]);
  await hooks.flushSpecialists();
  assert.equal(
    listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wOwnerLive.specialistTeamId)?.state,
    "open",
    "L4: non-verdict owner done line does not credit ref",
  );
  emitDone("you", "PASS 0/0/0 abcdef3: owner verified", [wOwnerLive.id]);
  await hooks.flushSpecialists();
  const teamOwnerLive = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wOwnerLive.specialistTeamId);
  assert.equal(teamOwnerLive?.state, "closed", "L4: owner verdict done line credits ref live");
  assert.equal(teamOwnerLive?.outcome, "completed");

  // --- L1 + L4 restart + H1 restart: boot reconcile ---
  // 1) Multi-worker team [wBootDone (done, clean, unarchived), wBootArch (archived without done)] -> settles cancelled AND archives wBootDone.
  // 2) Live unarchived failed worker -> stays OPEN across restart.
  // 3) Owner ("you") verdict done line written before boot -> credits ref on restart.
  const wBootDone = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Boot done peer",
    profile: "Implement",
    prompt: "Part 1",
    cwd: wtA,
    labels: { job: "l1-boot-1", feature: "L1", doing: "Done peer" },
  });
  const wBootArch = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Boot archived peer",
    profile: "Implement",
    prompt: "Part 2",
    cwd: wtA,
    labels: { job: "l1-boot-2", feature: "L1", doing: "Archived peer", specialistTeam: wBootDone.specialistTeamId },
  });
  const wBootResumable = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Boot resumable failed",
    profile: "Implement",
    prompt: "Failed but live",
    cwd: wtA,
    labels: { job: "h1-boot-resumable", feature: "H1", doing: "Resumable across restart" },
  });
  const wOwnerBoot = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Owner verdict restart",
    profile: "Implement",
    prompt: "Owner restart check",
    cwd: wtA,
    labels: { job: "l4-boot", feature: "L4", doing: "Restart owner verdict" },
  });

  // Mark wBootDone done while wBootArch is still running (team stays open, wBootDone not yet archived).
  agents.get(wBootDone.id).status = "idle";
  emitDone(wBootDone.id, "PASS: peer done before restart");
  await hooks.flushSpecialists();
  assert.equal(listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === wBootDone.specialistTeamId), true);

  hooks.stop();
  // While server is down: wBootArch is archived without done, wBootResumable errors (still unarchived),
  // and owner ("you") writes a verdict done line for wOwnerBoot.
  agents.get(wBootArch.id).archivedAt = new Date().toISOString();
  agents.get(wBootResumable.id).status = "error";
  agents.get(wOwnerBoot.id).status = "idle";
  appendFileSync(
    logFile,
    JSON.stringify({ ts: new Date().toISOString(), agent: "you", lane: PROJECT, type: "done", text: "PASS 0/0/0 abcdef4: owner restart pass", refs: [wOwnerBoot.id] }) + "\n",
    "utf8",
  );

  hooks = env.makeHooksHarness();
  await hooks.flushSpecialists();

  const bootCancelTeam = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wBootDone.specialistTeamId);
  assert.equal(bootCancelTeam?.state, "closed", "L1: boot reconcile settles cancelled team");
  assert.equal(bootCancelTeam?.outcome, "cancelled");
  assert.ok(agents.get(wBootDone.id).archivedAt, "L1: boot reconcile archives done peer on cancelled team (parity with live)");

  const bootResumableTeam = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wBootResumable.specialistTeamId);
  assert.equal(bootResumableTeam?.state, "open", "H1: live unarchived errored worker stays open across restart");
  assert.equal(bootResumableTeam?.members[0]?.status, "failed");

  const bootOwnerTeam = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === wOwnerBoot.specialistTeamId);
  assert.equal(bootOwnerTeam?.state, "closed", "L4: owner verdict done line credits ref on restart");
  assert.equal(bootOwnerTeam?.outcome, "completed");

  // --- L3: findLatestSpecialistTeamForAgent sorts by createdAt rather than assuming array order ---
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  store.teams.push(
    {
      id: "stm_l3_newer",
      teamId: PROJECT,
      laneId: PROJECT,
      name: "Newer by createdAt",
      goal: "Newer",
      dispatchKey: "chat:rn-l3agent001-new",
      commitmentIds: ["cmt_newer"],
      state: "closed",
      outcome: "failed",
      closeReason: "explicit-failed",
      summary: "newer",
      members: [{ memberId: "rn-l3agent001", role: "implementer", profile: "Implement", title: "L3", agentId: "rn-l3agent001", status: "failed", summary: "", sha: null, refs: [], verdict: null, startedAt: "2027-01-01T02:00:00.000Z", completedAt: "2027-01-01T02:05:00.000Z", archivedAt: null }],
      createdAt: "2027-01-01T02:00:00.000Z",
      updatedAt: "2027-01-01T02:05:00.000Z",
      closedAt: "2027-01-01T02:05:00.000Z",
    },
    {
      id: "stm_l3_older",
      teamId: PROJECT,
      laneId: PROJECT,
      name: "Older by createdAt appended later",
      goal: "Older",
      dispatchKey: "chat:rn-l3agent001-old",
      commitmentIds: ["cmt_older"],
      state: "closed",
      outcome: "failed",
      closeReason: "explicit-failed",
      summary: "older",
      members: [{ memberId: "rn-l3agent001", role: "implementer", profile: "Implement", title: "L3", agentId: "rn-l3agent001", status: "failed", summary: "", sha: null, refs: [], verdict: null, startedAt: "2027-01-01T01:00:00.000Z", completedAt: "2027-01-01T01:05:00.000Z", archivedAt: null }],
      createdAt: "2027-01-01T01:00:00.000Z",
      updatedAt: "2027-01-01T01:05:00.000Z",
      closedAt: "2027-01-01T01:05:00.000Z",
    },
  );
  writeFileSync(storePath, JSON.stringify(store, null, 2) + "\n", "utf8");
  const respawnL3 = await recordChatDelegationSpawn(
    scope,
    { agentId: "rn-l3respawn01", profile: "Implement", title: "L3 respawn", respawnOf: "rn-l3agent001" },
    { homeDir },
  );
  assert.equal(respawnL3.team?.supersedesTeamId, "stm_l3_newer", "L3: respawn picks latest team by createdAt, not array position");
  assert.deepEqual(respawnL3.team?.commitmentIds, ["cmt_newer"]);
});

test("M3 regression (idea-4712/4731): boot reconcile skips scheduler-owned, mixed-ownership, and unknown-ownership teams ahead of scheduler without early archive, while preserving live chat recovery", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, wtB, agents, logFile } = env;
  const scope = { teamId: PROJECT };

  const hooks1 = env.makeHooksHarness({ reconcileSpecialistsOnStart: false });
  const leadCtx = env.makeLeadCtx(() => hooks1);

  // 1. Live chat-owned team that finishes while server is down -> MUST still reconcile, close, and archive at boot.
  const sChatLive = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Chat worker live recovery",
    profile: "Implement",
    prompt: "Chat task",
    cwd: wtA,
    labels: { job: "m3-chat-live", feature: "M3", doing: "Chat recovery" },
  });

  // 2. Mixed-ownership team: opened as chat (`dispatchKey: chat:...`) but also contains a scheduler-labeled worker.
  const sMixedChat = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Mixed chat member",
    profile: "Implement",
    prompt: "Chat part of mixed team",
    cwd: wtA,
    labels: { job: "m3-mixed-chat", feature: "M3", doing: "Mixed chat" },
  });
  hooks1.stop();

  const schedMixedId = "rn-schedmix001";
  agents.set(schedMixedId, {
    id: schedMixedId,
    title: "Mixed scheduler member",
    status: "idle",
    cwd: wtB,
    turns: 1,
    lastSeq: 1,
    archivedAt: null,
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      "vs.work-id": "w-mixed",
      "vs.scheduler-attempt": "att-mixed-1",
    },
  });
  await addSpecialistMember(
    scope,
    sMixedChat.specialistTeamId,
    { memberId: "att-mixed-1", role: "implementer", profile: "Implement", title: "Mixed scheduler member", agentId: schedMixedId },
    { homeDir },
  );

  // 3. Scheduler-owned team A (`dispatchKey: work:...`): Implement already recorded done (`autoClose: false`),
  //    awaiting scheduler to spawn Review after restart.
  const schedDoneImpId = "rn-schedimp001";
  agents.set(schedDoneImpId, {
    id: schedDoneImpId,
    title: "Scheduler done Implement",
    status: "idle",
    cwd: wtA,
    turns: 1,
    lastSeq: 1,
    archivedAt: null,
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      "vs.work-id": "w-sched-done",
      "vs.scheduler-attempt": "att-sched-done-1",
    },
  });
  const schedDoneTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/unit-sched-done`,
      goal: "Await scheduler review spawn",
      dispatchKey: "work:w-sched-done:att-sched-done-1",
      members: [{ memberId: "att-sched-done-1", role: "implement", profile: "Implement", title: "Scheduler done Implement", agentId: schedDoneImpId }],
    },
    { homeDir },
  )).team;
  await recordSpecialistMemberOutcome(
    scope,
    schedDoneTeam.id,
    "att-sched-done-1",
    { status: "done", sha: "aaaa111", summary: "Implement written; awaiting Review" },
    { homeDir, autoClose: false },
  );

  // 4. Scheduler-owned team B (`dispatchKey: work:...`): worker is still `running` in team store, idle in runner,
  //    and has an authoritative `[done]` line in log.jsonl before scheduler resumes.
  const schedRunId = "rn-schedrun001";
  agents.set(schedRunId, {
    id: schedRunId,
    title: "Scheduler running Implement",
    status: "idle",
    cwd: wtB,
    turns: 1,
    lastSeq: 1,
    archivedAt: null,
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      "vs.work-id": "w-sched-run",
      "vs.scheduler-attempt": "att-sched-run-1",
    },
  });
  const schedRunTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/unit-sched-run`,
      goal: "Scheduler waitForFinish pending",
      dispatchKey: "work:w-sched-run:att-sched-run-1",
      members: [{ memberId: "att-sched-run-1", role: "implement", profile: "Implement", title: "Scheduler running Implement", agentId: schedRunId }],
    },
    { homeDir },
  )).team;

  // 4b. Scheduler-owned team C (`dispatchKey: work:...`): worker archived without done report -> boot reconcile
  //     MUST NOT settle it as cancelled ahead of the scheduler.
  const schedArchId = "rn-schedarch01";
  agents.set(schedArchId, {
    id: schedArchId,
    title: "Scheduler archived worker",
    status: "closed",
    cwd: wtB,
    turns: 1,
    lastSeq: 1,
    archivedAt: new Date().toISOString(),
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      "vs.work-id": "w-sched-arch",
      "vs.scheduler-attempt": "att-sched-arch-1",
    },
  });
  const schedArchTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/unit-sched-arch`,
      goal: "Scheduler owns archived attempt settlement",
      dispatchKey: "work:w-sched-arch:att-sched-arch-1",
      members: [{ memberId: "att-sched-arch-1", role: "implement", profile: "Implement", title: "Scheduler archived worker", agentId: schedArchId }],
    },
    { homeDir },
  )).team;

  // 4c. Mixed-ownership team where BOTH members are already `status: "done"` before restart ->
  //     boot reconcile MUST inspect done members too and skip settling/archiving.
  const mixedDoneChatId = "rn-mixdonec001";
  const mixedDoneSchedId = "rn-mixdones001";
  agents.set(mixedDoneChatId, {
    id: mixedDoneChatId,
    title: "Mixed done chat",
    status: "idle",
    cwd: wtA,
    turns: 1,
    lastSeq: 1,
    archivedAt: null,
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement" },
  });
  agents.set(mixedDoneSchedId, {
    id: mixedDoneSchedId,
    title: "Mixed done scheduler",
    status: "idle",
    cwd: wtB,
    turns: 1,
    lastSeq: 1,
    archivedAt: null,
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      "vs.work-id": "w-mixed-done",
      "vs.scheduler-attempt": "att-mixed-done-1",
    },
  });
  const mixedDoneTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: "Mixed already-done team",
      goal: "Contains done scheduler member",
      dispatchKey: `chat:${mixedDoneChatId}`,
      members: [
        { memberId: mixedDoneChatId, role: "implementer", profile: "Implement", title: "Mixed done chat", agentId: mixedDoneChatId },
        { memberId: "att-mixed-done-1", role: "implement", profile: "Implement", title: "Mixed done scheduler", agentId: mixedDoneSchedId },
      ],
    },
    { homeDir },
  )).team;
  await recordSpecialistMemberOutcome(scope, mixedDoneTeam.id, mixedDoneChatId, { status: "done" }, { homeDir, autoClose: false });
  await recordSpecialistMemberOutcome(scope, mixedDoneTeam.id, "att-mixed-done-1", { status: "done" }, { homeDir, autoClose: false });

  // 5. Unknown-ownership team (`dispatchKey: null` and non-`chat:` custom key): worker has authoritative `[done]` line.
  const unknownNullId = "rn-unknown0001";
  const unknownCustomId = "rn-unknown0002";
  for (const id of [unknownNullId, unknownCustomId]) {
    agents.set(id, {
      id,
      title: `Unknown owner ${id}`,
      status: "idle",
      cwd: wtA,
      turns: 1,
      lastSeq: 1,
      archivedAt: null,
      labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement" },
    });
  }
  const unknownNullTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: "Unknown null dispatchKey",
      goal: "Ownership unknown",
      members: [{ memberId: unknownNullId, role: "implementer", profile: "Implement", title: "Unknown 1", agentId: unknownNullId }],
    },
    { homeDir },
  )).team;
  const unknownCustomTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: "Unknown custom dispatchKey",
      goal: "Ownership unknown",
      dispatchKey: "custom:ownerless-1",
      members: [{ memberId: unknownCustomId, role: "implementer", profile: "Implement", title: "Unknown 2", agentId: unknownCustomId }],
    },
    { homeDir },
  )).team;

  // Mark chat live worker idle and append authoritative `[done]` lines for ALL workers so that any team
  // wrongly eligible for boot reconcile would close and archive its workers.
  agents.get(sChatLive.id).status = "idle";
  agents.get(sMixedChat.id).status = "idle";
  const ts = new Date().toISOString();
  appendFileSync(
    logFile,
    [sChatLive.id, sMixedChat.id, schedMixedId, schedDoneImpId, schedRunId, unknownNullId, unknownCustomId]
      .map((id) => JSON.stringify({ ts, agent: id, lane: PROJECT, type: "done", text: `PASS: finished ${id}`, refs: [id] }))
      .join("\n") + "\n",
    "utf8",
  );

  // Boot fresh plugin #2 -> triggers real agent-duties boot reconciliation via setPaseo.
  const hooks2 = env.makeHooksHarness();
  t.after(() => hooks2.stop());
  await hooks2.flushSpecialists();

  const byId = new Map(listSpecialistTeams(scope, {}, { homeDir }).map((team) => [team.id, team]));

  // Live chat recovery MUST still succeed: closed completed + worker archived via guarded CAS.
  assert.equal(byId.get(sChatLive.specialistTeamId)?.state, "closed", "chat-owned team reconciles and closes at boot");
  assert.equal(byId.get(sChatLive.specialistTeamId)?.outcome, "completed");
  assert.ok(agents.get(sChatLive.id)?.archivedAt, "chat-owned completed worker archived via guarded CAS");

  // Scheduler-owned team A (done Implement awaiting Review) MUST stay open and unarchived.
  assert.equal(byId.get(schedDoneTeam.id)?.state, "open", "scheduler team with done Implement stays open ahead of scheduler");
  assert.equal(byId.get(schedDoneTeam.id)?.members[0]?.status, "done");
  assert.equal(agents.get(schedDoneImpId)?.archivedAt, null, "scheduler done Implement worker must not be archived early");

  // Scheduler-owned team B (running Implement with done log) MUST stay open, untouched, and unarchived.
  assert.equal(byId.get(schedRunTeam.id)?.state, "open", "scheduler team with running worker stays open ahead of scheduler");
  assert.equal(byId.get(schedRunTeam.id)?.members[0]?.status, "running", "boot reconcile must not mutate scheduler member status");
  assert.equal(agents.get(schedRunId)?.archivedAt, null, "scheduler running worker must not be archived early");

  // Mixed-ownership team MUST stay open, untouched, and neither worker archived.
  assert.equal(byId.get(sMixedChat.specialistTeamId)?.state, "open", "mixed-ownership team stays open at boot");
  assert.equal(byId.get(sMixedChat.specialistTeamId)?.members[0]?.status, "running", "mixed-ownership chat member not mutated");
  assert.equal(byId.get(sMixedChat.specialistTeamId)?.members[1]?.status, "running", "mixed-ownership scheduler member not mutated");
  assert.equal(agents.get(sMixedChat.id)?.archivedAt, null, "mixed-ownership chat worker not archived early");
  assert.equal(agents.get(schedMixedId)?.archivedAt, null, "mixed-ownership scheduler worker not archived early");

  // Scheduler-owned team C (archived worker) MUST stay open ahead of scheduler.
  assert.equal(byId.get(schedArchTeam.id)?.state, "open", "scheduler team with archived worker stays open ahead of scheduler");
  assert.equal(byId.get(schedArchTeam.id)?.members[0]?.status, "running");

  // Mixed-ownership already-done team MUST stay open and neither worker archived.
  assert.equal(byId.get(mixedDoneTeam.id)?.state, "open", "mixed-ownership already-done team is not settled at boot");
  assert.equal(agents.get(mixedDoneChatId)?.archivedAt, null, "mixed-ownership already-done chat worker not archived early");
  assert.equal(agents.get(mixedDoneSchedId)?.archivedAt, null, "mixed-ownership already-done scheduler worker not archived early");

  // Unknown-ownership teams (null and custom dispatchKey) MUST stay open, untouched, and unarchived.
  assert.equal(byId.get(unknownNullTeam.id)?.state, "open", "unknown null-dispatchKey team stays open at boot");
  assert.equal(byId.get(unknownNullTeam.id)?.members[0]?.status, "running");
  assert.equal(agents.get(unknownNullId)?.archivedAt, null, "unknown null-dispatchKey worker not archived early");

  assert.equal(byId.get(unknownCustomTeam.id)?.state, "open", "unknown custom-dispatchKey team stays open at boot");
  assert.equal(byId.get(unknownCustomTeam.id)?.members[0]?.status, "running");
  assert.equal(agents.get(unknownCustomId)?.archivedAt, null, "unknown custom-dispatchKey worker not archived early");

  // Direct reconcileSpecialistTeams check: transient getAgent failure on a chat team fails closed (unknown member ownership).
  const transientTeam = (await recordChatDelegationSpawn(
    scope,
    { agentId: "rn-transient01", profile: "Implement", title: "Transient lookup worker" },
    { homeDir },
  )).team;
  const archiveCalls = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    getAgent: async (id) => {
      if (id === "rn-transient01") throw new Error("runner temporarily unavailable");
      return agents.get(id) ?? null;
    },
    getDoneReport: async (id) => (id === "rn-transient01" ? { status: "done", summary: "PASS: done" } : null),
    archiveAgent: async (id) => {
      archiveCalls.push(id);
      return { archived: true };
    },
  });
  const transientAfter = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === transientTeam.id);
  assert.equal(transientAfter?.state, "open", "chat team with failing getAgent fails closed instead of assuming ownership");
  assert.equal(transientAfter?.members[0]?.status, "running");
  assert.deepEqual(archiveCalls, [], "no early archive when member ownership lookup fails");

  // Once getAgent recovers and confirms non-scheduler chat ownership, boot reconcile closes & archives it cleanly.
  agents.set("rn-transient01", {
    id: "rn-transient01",
    status: "idle",
    archivedAt: null,
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement" },
  });
  await reconcileSpecialistTeams(scope, {
    homeDir,
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => (id === "rn-transient01" ? { status: "done", summary: "PASS: done" } : null),
    archiveAgent: async (id) => {
      archiveCalls.push(id);
      return { archived: true };
    },
  });
  const transientRecovered = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === transientTeam.id);
  assert.equal(transientRecovered?.state, "closed", "recovered chat team closes once ownership is verified");
  assert.equal(transientRecovered?.outcome, "completed");
  assert.deepEqual(archiveCalls, ["rn-transient01"]);
});

test("idea-4731 M4 chat lifecycle: reviewer FAIL then fresh replacement PASS without respawnOf closes completed, preserves history & unfinished work, and rejects parallel/unrelated clears", async (t) => {
  const env = setupOneChatSandbox(t);
  const { homeDir, wtA, wtBRework, agents, logFile } = env;
  const scope = { teamId: PROJECT };
  const ledgerScope = { teamId: PROJECT, laneId: PROJECT };
  const pendingCmt = (await addCommitment(
    ledgerScope,
    { kind: "idea", title: "Preserve unrelated pending work", sourceMsgId: "m4-pending", sourceIndex: 0 },
    { rootDir: homeDir },
  )).commitment;
  await holdCommitment(ledgerScope, pendingCmt.id, { waitReason: "parked" }, { rootDir: homeDir });

  let hooks = env.makeHooksHarness();
  t.after(() => hooks.stop());
  await hooks.flushSpecialists();
  const leadCtx = env.makeLeadCtx(() => hooks);

  const emitDone = (agentId, text = "PASS: done", refs = [agentId]) => {
    appendFileSync(
      logFile,
      JSON.stringify({ ts: new Date().toISOString(), agent: agentId, lane: PROJECT, type: "done", text, refs }) + "\n",
      "utf8",
    );
    hooks.scanLogs(false);
  };

  // --- Case 1: Live chat lifecycle: imp1 DONE -> rev1 FAIL -> imp2 rework DONE -> fresh rev2 PASS (no respawnOf) ---
  const imp1 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Implement auth fix",
    profile: "Implement",
    prompt: "Implement auth fix",
    cwd: wtA,
    labels: { job: "auth-impl", unit: "auth-fix", feature: "Auth", doing: "Implementing auth" },
  });
  const rev1 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Review auth fix r1",
    profile: "Review",
    prompt: "Review auth fix",
    cwd: wtA,
    labels: { job: "auth-review", unit: "auth-fix", feature: "Auth", doing: "Reviewing auth", specialistTeam: imp1.specialistTeamId },
  });
  assert.equal(rev1.specialistTeamId, imp1.specialistTeamId);

  agents.get(imp1.id).status = "idle";
  emitDone(imp1.id, "PASS: implemented auth fix");
  await hooks.flushSpecialists();

  agents.get(rev1.id).status = "idle";
  emitDone(rev1.id, "FAIL 1/0/0 abcdef1: missing null check");
  await hooks.flushSpecialists();

  const afterRev1Fail = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === imp1.specialistTeamId);
  assert.equal(afterRev1Fail?.state, "open", "team stays open after reviewer FAIL");
  assert.equal(afterRev1Fail?.members.find((m) => m.agentId === rev1.id)?.status, "failed");
  assert.equal(agents.get(rev1.id).archivedAt, null, "failed reviewer preserved unarchived");

  // Rework implementer joins and completes -> team must stay open waiting for replacement review.
  const imp2 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Fix auth review finding",
    profile: "Implement",
    prompt: "Fix null check",
    cwd: wtBRework,
    labels: { job: "auth-fix-r2", unit: "auth-fix", feature: "Auth", doing: "Fixing null check", specialistTeam: imp1.specialistTeamId },
  });
  agents.get(imp2.id).status = "idle";
  emitDone(imp2.id, "PASS: added null check");
  await hooks.flushSpecialists();
  assert.equal(
    listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === imp1.specialistTeamId)?.state,
    "open",
    "rework implementer DONE must not clear reviewer FAIL",
  );

  // Fresh replacement reviewer joins WITHOUT respawnOf (positive evidence: same role + same job/unit after rev1 failure).
  const rev2 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Review auth fix r2",
    profile: "Review",
    prompt: "Re-review auth fix",
    cwd: wtBRework,
    labels: { job: "auth-review", unit: "auth-fix", feature: "Auth", doing: "Re-reviewing auth", specialistTeam: imp1.specialistTeamId },
  });
  assert.equal(rev2.specialistTeamId, imp1.specialistTeamId);
  assert.equal(agents.get(rev2.id)?.labels?.respawnOf, undefined, "fresh replacement has no respawnOf");

  // Even while rev2 is running, team remains open.
  assert.equal(listSpecialistTeams(scope, { open: true }, { homeDir }).some((x) => x.id === imp1.specialistTeamId), true);

  // rev2 PASSes -> team auto-closes [completed], archives done workers via CAS, preserves failed rev1 history & unarchived.
  agents.get(rev2.id).status = "idle";
  emitDone(rev2.id, "PASS 0/0/0 abcdef2: null check verified");
  await hooks.flushSpecialists();

  const team1Final = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === imp1.specialistTeamId);
  assert.equal(team1Final?.state, "closed", "team auto-closes after fresh replacement reviewer PASS without respawnOf");
  assert.equal(team1Final?.outcome, "completed");
  assert.equal(team1Final?.members.length, 4);
  assert.equal(team1Final?.members.find((m) => m.agentId === rev1.id)?.status, "failed", "failed reviewer history preserved");
  assert.equal(team1Final?.members.find((m) => m.agentId === rev2.id)?.status, "done");
  assert.equal(agents.get(rev1.id).archivedAt, null, "failed reviewer stays unarchived");
  assert.ok(agents.get(rev2.id).archivedAt, "passing replacement reviewer archived via guarded CAS");

  // --- Case 2: Restart reconciliation after reviewer FAIL + fresh replacement PASS without respawnOf ---
  const rBoot1 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Boot review r1",
    profile: "Review",
    prompt: "Boot review 1",
    cwd: wtA,
    labels: { job: "boot-review", unit: "boot-fix", feature: "Boot", doing: "Review 1" },
  });
  agents.get(rBoot1.id).status = "idle";
  emitDone(rBoot1.id, "FAIL 1/0/0 1111111: boot review fail");
  await hooks.flushSpecialists();

  const rBoot2 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Boot review r2",
    profile: "Review",
    prompt: "Boot review 2",
    cwd: wtA,
    labels: { job: "boot-review", unit: "boot-fix", feature: "Boot", doing: "Review 2", specialistTeam: rBoot1.specialistTeamId },
  });
  hooks.stop();
  agents.get(rBoot2.id).status = "idle";
  appendFileSync(
    logFile,
    JSON.stringify({ ts: new Date().toISOString(), agent: rBoot2.id, lane: PROJECT, type: "done", text: "PASS 0/0/0 2222222: boot review pass", refs: [rBoot2.id] }) + "\n",
    "utf8",
  );
  hooks = env.makeHooksHarness();
  await hooks.flushSpecialists();

  const bootTeamFinal = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === rBoot1.specialistTeamId);
  assert.equal(bootTeamFinal?.state, "closed", "restart reconciliation closes team [completed] after fresh replacement PASS");
  assert.equal(bootTeamFinal?.outcome, "completed");
  assert.equal(bootTeamFinal?.members.find((m) => m.agentId === rBoot1.id)?.status, "failed");
  assert.equal(agents.get(rBoot1.id).archivedAt, null);
  assert.ok(agents.get(rBoot2.id).archivedAt);

  // --- Case 3: Parallel unrelated reviewer PASS MUST NOT clear another reviewer's FAIL ---
  const pRev1 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Security review",
    profile: "Review",
    prompt: "Security review",
    cwd: wtA,
    labels: { job: "sec-review", unit: "sec-fix", feature: "Sec", doing: "Security review" },
  });
  const pRev2 = await VS_TOOLS.spawn_worker.run(leadCtx, {
    title: "Perf review",
    profile: "Review",
    prompt: "Perf review",
    cwd: wtA,
    labels: { job: "perf-review", unit: "sec-fix", feature: "Sec", doing: "Perf review", specialistTeam: pRev1.specialistTeamId },
  });
  agents.get(pRev1.id).status = "idle";
  agents.get(pRev2.id).status = "idle";
  emitDone(pRev1.id, "FAIL 1/0/0 3333333: security issue");
  emitDone(pRev2.id, "PASS 0/0/0 3333333: perf looks good");
  await hooks.flushSpecialists();

  const parallelTeam = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.id === pRev1.specialistTeamId);
  assert.equal(parallelTeam?.state, "open", "parallel unrelated reviewer PASS must not clear security reviewer FAIL");
  assert.equal(listCommitments(ledgerScope, { open: true }, { homeDir }).length, 1, "pending work preserved");
});
