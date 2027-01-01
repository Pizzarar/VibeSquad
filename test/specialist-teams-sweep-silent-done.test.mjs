// Focused reproduction & regression tests for M3 (rn-2e92247613af):
// Older recoverable [done] reports written `silent: true` during sweepDoneWorkersReport
// must preserve valid One Chat specialist-team completion exactly once BEFORE archive
// (so agent.archived / boot reconcile never closes the team as `cancelled`), without wake
// spam, while enforcing strict author, project/scope, age/freshness, and scheduler boundaries.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  addSpecialistMember,
  dispatchSpecialistTeam,
  getSpecialistTeam,
  recordChatDelegationOutcome,
  recordChatDelegationSpawn,
} from "../server/specialist-teams.mjs";

const PROJECT = "demo";
const HOUR_MS = 60 * 60_000;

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

function setupSweepSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-sweep-silent-done-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const homeDir = join(sandbox, "home");
  const briefRoot = join(sandbox, "briefs");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(briefRoot, { recursive: true });

  const repoDir = join(sandbox, "repo");
  const wtClean = join(sandbox, "wt-clean");
  const wtUnmerged = join(sandbox, "wt-unmerged");

  runGit(sandbox, "init", "-q", "-b", "main", repoDir);
  runGit(repoDir, "commit", "-qm", "initial base", "--allow-empty");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-clean", wtClean, "main");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-unmerged", wtUnmerged, "main");
  writeFileSync(join(wtUnmerged, "unmerged.txt"), "unmerged change\n", "utf8");
  runGit(wtUnmerged, "add", "unmerged.txt");
  runGit(wtUnmerged, "commit", "-qm", "unmerged commit");

  const teamsFile = join(homeDir, "teams.json");
  const profilesFile = join(homeDir, "profiles.json");
  writeFileSync(
    teamsFile,
    JSON.stringify({
      teams: [{ id: PROJECT, name: "Demo", controller: "one-chat", paths: [repoDir], lanes: [] }],
    }, null, 2) + "\n",
    "utf8",
  );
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
  const logFile = join(homeDir, "teams", PROJECT, "log.jsonl");
  mkdirSync(join(homeDir, "teams", PROJECT), { recursive: true });
  writeFileSync(logFile, "", "utf8");

  const leadRec = {
    id: "rn-lead00000001",
    title: "Demo Lead",
    status: "idle",
    cwd: repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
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

  const makeHooks = (extraDeps = {}) => {
    const onHandlers = new Map();
    const paseo = makePaseo();
    const archivedIds = [];
    const emit = async (event, payload) => {
      for (const fn of onHandlers.get(event) ?? []) {
        await fn(payload, { paseo });
      }
    };
    const stop = createPlugin({
      startWatcher: false,
      doneSweepOnStart: false,
      briefRoot,
      debounceMs: 5,
      setLabels: async (id, nextLabels) => {
        const a = agents.get(id);
        if (a) a.labels = { ...(a.labels ?? {}), ...nextLabels };
      },
      archiveAgent: async (id) => {
        archivedIds.push(id);
        const a = agents.get(id);
        if (a) {
          a.archivedAt = new Date().toISOString();
          a.status = "closed";
        }
        // Mirror real runner behavior: archiving emits agent.archived synchronously/immediately.
        await emit("agent.archived", { agentId: id, agent: a });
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
    return {
      stop,
      emit,
      paseo,
      archivedIds,
      sweepDoneWorkersReport: (opts) => stop.sweepDoneWorkersReport(opts),
      scanLogs: (baseline = false) => stop.scanLogs(baseline),
      flushSpecialists: () => stop.flushSpecialists(),
      reconcileSpecialistTeams: () => stop.reconcileSpecialistTeams(),
    };
  };

  return { homeDir, repoDir, wtClean, wtUnmerged, logFile, agents, timelines, leadSends, makeHooks };
}

test("M3 repro: older recoverable done report written silent on sweep preserves completed outcome exactly once before archive, with zero wake spam", async (t) => {
  const { homeDir, wtClean, logFile, agents, timelines, leadSends, makeHooks } = setupSweepSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const now = Date.parse("2027-01-01T12:00:00.000Z");
  const startedAt = now - 6 * HOUR_MS;
  const completedAt = now - 5 * HOUR_MS; // > 4h RECOVER_WAKE_MAX_AGE_MS -> written silent: true, < 7d cutoff

  const workerId = "rn-wrk00000001";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: workerId, profile: "Implement", title: "Worker 1" },
    { homeDir, now: () => startedAt },
  );
  const teamId = spawned.team.id;

  agents.set(workerId, {
    id: workerId,
    title: "Worker 1",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(startedAt).toISOString(),
    updatedAt: new Date(completedAt).toISOString(),
    lastPromptAt: new Date(startedAt + 1000).toISOString(),
    lastProgressAt: new Date(completedAt).toISOString(),
    turns: 1,
    lastSeq: 4,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      specialistTeam: teamId,
    },
  });
  timelines.set(workerId, [
    { item: { type: "user_message", text: "Implement the feature cleanly." } },
    { item: { type: "assistant_message", text: "PASS: implemented feature cleanly on unit-clean." }, turnEnd: true },
  ]);

  const hooks = makeHooks();
  t.after(() => hooks.stop());

  const rep = await hooks.sweepDoneWorkersReport({ apply: true, now });
  await hooks.flushSpecialists();

  assert.deepEqual(rep.archive.map((x) => x.id), [workerId], "sweep archives the finished clean worker");
  assert.equal(leadSends.length, 0, "silent recovered done report must not spam lead wakes");

  const afterSweep = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterSweep?.state, "closed", "specialist team closes");
  assert.equal(afterSweep?.outcome, "completed", "valid older recovered completion must close completed, NOT cancelled");
  assert.equal(afterSweep?.members[0]?.status, "done", "member status preserved as done");

  // Re-scanning log.jsonl, reconciling on boot, and running a second sweep must be idempotent (exactly once, no wake spam).
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  await hooks.reconcileSpecialistTeams();
  await hooks.flushSpecialists();
  const rep2 = await hooks.sweepDoneWorkersReport({ apply: true, now: now + 60_000 });
  await hooks.flushSpecialists();

  assert.deepEqual(rep2.archive, [], "second sweep does not re-archive");
  assert.equal(leadSends.length, 0, "still zero lead wake spam after rescan/reconcile/resweep");

  const logEntries = readJsonl(logFile);
  const silentWorkerDone = logEntries.filter((e) => e.type === "done" && e.agent === workerId && e.silent === true);
  assert.equal(silentWorkerDone.length, 1, "exactly one silent recovered [done] entry written");
  const pluginCloseLogs = logEntries.filter((e) => e.agent === "plugin" && String(e.text ?? "").includes(teamId));
  assert.equal(pluginCloseLogs.length, 1, "specialist team closed exactly once");
});

test("M3 boot reconcile: silent sweep-recovered done report on unarchived or archived worker reconciles as completed (never cancelled)", async (t) => {
  const { homeDir, wtUnmerged, logFile, agents, timelines, leadSends, makeHooks } = setupSweepSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const now = Date.parse("2027-01-01T12:00:00.000Z");
  const startedAt = now - 6 * HOUR_MS;
  const completedAt = now - 5 * HOUR_MS;

  const workerId = "rn-wrk00000002";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: workerId, profile: "Implement", title: "Worker unmerged" },
    { homeDir, now: () => startedAt },
  );
  const teamId = spawned.team.id;

  // Simulate an already-archived worker whose silent [done] was written by an earlier sweep before restart.
  agents.set(workerId, {
    id: workerId,
    title: "Worker unmerged",
    status: "closed",
    cwd: wtUnmerged,
    archivedAt: new Date(now - 60_000).toISOString(),
    createdAt: new Date(startedAt).toISOString(),
    updatedAt: new Date(completedAt).toISOString(),
    lastPromptAt: new Date(startedAt + 1000).toISOString(),
    lastProgressAt: new Date(completedAt).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      specialistTeam: teamId,
    },
  });
  timelines.set(workerId, []);
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(now - 120_000).toISOString(),
      completedAt: new Date(completedAt).toISOString(),
      agent: workerId,
      lane: PROJECT,
      type: "done",
      text: "PASS: completed before restart",
      refs: [workerId],
      silent: true,
    }) + "\n",
    "utf8",
  );

  const hooks = makeHooks();
  t.after(() => hooks.stop());

  await hooks.reconcileSpecialistTeams();
  await hooks.flushSpecialists();

  const after = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(after?.state, "closed");
  assert.equal(after?.outcome, "completed", "boot reconcile preserves valid silent sweep-recovered done as completed, not cancelled");
  assert.equal(after?.members[0]?.status, "done");
  assert.equal(leadSends.length, 0, "no wake spam on boot reconcile");
});

test("M3 boundaries: strict author, project/scope, age/freshness, FAIL preservation, and scheduler exclusions", async (t) => {
  const { homeDir, wtClean, wtUnmerged, logFile, agents, timelines, leadSends, makeHooks } = setupSweepSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const now = Date.parse("2027-01-01T12:00:00.000Z");
  const tStart = now - 6 * HOUR_MS;
  const tOldPass = now - 5 * HOUR_MS;
  const tNewerFail = now - 4.5 * HOUR_MS;

  // 1. Author boundary: plugin, lead, and another worker writing silent [done] referencing target must NOT close team as completed.
  const wBadAuthor = "rn-wrk00000010";
  const tBadAuthor = (await recordChatDelegationSpawn(
    scope,
    { agentId: wBadAuthor, profile: "Implement", title: "Bad author target" },
    { homeDir, now: () => tStart },
  )).team.id;
  agents.set(wBadAuthor, {
    id: wBadAuthor,
    title: "Bad author target",
    status: "idle",
    cwd: wtUnmerged,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tBadAuthor },
  });
  for (const forged of [
    { agent: "plugin", text: "PASS: team summary", refs: [wBadAuthor] },
    { agent: "rn-lead00000001", text: "PASS: lead ref", refs: [wBadAuthor] },
    { agent: "rn-wrk99999999", text: "PASS: other worker ref", refs: [wBadAuthor] },
  ]) {
    appendFileSync(
      logFile,
      JSON.stringify({
        ts: new Date(now - 60_000).toISOString(),
        completedAt: new Date(tOldPass).toISOString(),
        lane: PROJECT,
        type: "done",
        silent: true,
        ...forged,
      }) + "\n",
      "utf8",
    );
  }

  // 1b. Denied wake origin on silent [done] must fail closed.
  const wDeniedOrigin = "rn-wrk00000017";
  const tDeniedOrigin = (await recordChatDelegationSpawn(
    scope,
    { agentId: wDeniedOrigin, profile: "Implement", title: "Denied origin target" },
    { homeDir, now: () => tStart },
  )).team.id;
  agents.set(wDeniedOrigin, {
    id: wDeniedOrigin,
    title: "Denied origin target",
    status: "idle",
    cwd: wtUnmerged,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tDeniedOrigin },
  });
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(now - 60_000).toISOString(),
      completedAt: new Date(tOldPass).toISOString(),
      agent: wDeniedOrigin,
      lane: PROJECT,
      type: "done",
      text: "PASS: denied origin",
      refs: [wDeniedOrigin],
      wakeOrigins: [null],
      silent: true,
    }) + "\n",
    "utf8",
  );

  // 2. Project/scope boundary: silent [done] logged under a different lane must NOT close PROJECT's specialist team.
  const wWrongLane = "rn-wrk00000011";
  const tWrongLane = (await recordChatDelegationSpawn(
    scope,
    { agentId: wWrongLane, profile: "Implement", title: "Wrong lane target" },
    { homeDir, now: () => tStart },
  )).team.id;
  agents.set(wWrongLane, {
    id: wWrongLane,
    title: "Wrong lane target",
    status: "idle",
    cwd: wtUnmerged,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tWrongLane },
  });
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(now - 60_000).toISOString(),
      completedAt: new Date(tOldPass).toISOString(),
      agent: wWrongLane,
      lane: "other-lane",
      type: "done",
      text: "PASS: wrong lane",
      refs: [wWrongLane],
      silent: true,
    }) + "\n",
    "utf8",
  );

  // 3. Age boundary: older recovered silent PASS (tOldPass) must NEVER override a newer failure (tNewerFail) on sweep OR boot reconcile.
  const wOlderThanFail = "rn-wrk00000012";
  const tOlderThanFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: wOlderThanFail, profile: "Implement", title: "Older than fail" },
    { homeDir, now: () => tStart },
  )).team.id;
  await recordChatDelegationOutcome(
    scope,
    wOlderThanFail,
    { status: "failed", summary: "newer failure after turn 1" },
    { homeDir, specialistTeamId: tOlderThanFail, now: () => tNewerFail },
  );
  agents.set(wOlderThanFail, {
    id: wOlderThanFail,
    title: "Older than fail",
    status: "idle",
    cwd: wtUnmerged,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    lastPromptAt: new Date(tStart + 1000).toISOString(),
    lastProgressAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tOlderThanFail },
  });
  timelines.set(wOlderThanFail, [
    { item: { type: "user_message", text: "Turn 1" } },
    { item: { type: "assistant_message", text: "PASS: old turn 1 output" }, turnEnd: true },
  ]);

  // 3b. Age boundary: silent PASS predating member.startedAt or predating a newer lastPromptAt must NEVER close the team.
  const wNewerPrompt = "rn-wrk00000018";
  const tNewerPrompt = (await recordChatDelegationSpawn(
    scope,
    { agentId: wNewerPrompt, profile: "Implement", title: "Newer prompt target" },
    { homeDir, now: () => tStart },
  )).team.id;
  agents.set(wNewerPrompt, {
    id: wNewerPrompt,
    title: "Newer prompt target",
    status: "idle",
    cwd: wtUnmerged,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    lastPromptAt: new Date(tOldPass + 60_000).toISOString(),
    lastProgressAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tNewerPrompt },
  });
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(now - 60_000).toISOString(),
      completedAt: new Date(tOldPass).toISOString(),
      agent: wNewerPrompt,
      lane: PROJECT,
      type: "done",
      text: "PASS: stale before follow-up prompt",
      refs: [wNewerPrompt],
      silent: true,
    }) + "\n",
    "utf8",
  );

  // 4. FAIL recovered silently on sweep keeps team open/failed and does NOT archive the worker.
  const wSilentFail = "rn-wrk00000013";
  const tSilentFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: wSilentFail, profile: "Implement", title: "Silent fail worker" },
    { homeDir, now: () => tStart },
  )).team.id;
  agents.set(wSilentFail, {
    id: wSilentFail,
    title: "Silent fail worker",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    lastPromptAt: new Date(tStart + 1000).toISOString(),
    lastProgressAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tSilentFail },
  });
  timelines.set(wSilentFail, [
    { item: { type: "user_message", text: "Check build" } },
    { item: { type: "assistant_message", text: "FAIL: tests broke on unit-clean" }, turnEnd: true },
  ]);

  // 5. Scheduler boundary: scheduler-owned worker and mixed-ownership team must NEVER be closed by sweep silent done recovery.
  const wSched = "rn-wrk00000014";
  const tSched = (await dispatchSpecialistTeam(
    scope,
    {
      name: "Scheduler team",
      goal: "Owned by scheduler",
      dispatchKey: "work:w-m3-1:att-m3-1",
      members: [{ memberId: "att-m3-1", role: "implement", profile: "Implement", title: "Sched worker", agentId: wSched }],
    },
    { homeDir, now: () => tStart },
  )).team.id;
  agents.set(wSched, {
    id: wSched,
    title: "Sched worker",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    lastPromptAt: new Date(tStart + 1000).toISOString(),
    lastProgressAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      specialistTeam: tSched,
      "vs.work-id": "w-m3-1",
      "vs.scheduler-attempt": "att-m3-1",
    },
  });
  timelines.set(wSched, [
    { item: { type: "user_message", text: "Scheduler task" } },
    { item: { type: "assistant_message", text: "PASS: scheduler done" }, turnEnd: true },
  ]);

  const wMixChat = "rn-wrk00000015";
  const wMixSched = "rn-wrk00000016";
  const tMixed = (await recordChatDelegationSpawn(
    scope,
    { agentId: wMixChat, profile: "Implement", title: "Mixed chat" },
    { homeDir, now: () => tStart },
  )).team.id;
  await addSpecialistMember(
    scope,
    tMixed,
    { memberId: "att-m3-2", role: "implement", profile: "Implement", title: "Mixed sched", agentId: wMixSched },
    { homeDir, now: () => tStart },
  );
  agents.set(wMixChat, {
    id: wMixChat,
    title: "Mixed chat",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    lastPromptAt: new Date(tStart + 1000).toISOString(),
    lastProgressAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tMixed },
  });
  agents.set(wMixSched, {
    id: wMixSched,
    title: "Mixed sched",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldPass).toISOString(),
    wakeVersion: 1,
    wakeOrigins: [],
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      specialistTeam: tMixed,
      "vs.work-id": "w-m3-2",
      "vs.scheduler-attempt": "att-m3-2",
    },
  });
  timelines.set(wMixChat, [
    { item: { type: "user_message", text: "Mixed task" } },
    { item: { type: "assistant_message", text: "PASS: mixed chat done" }, turnEnd: true },
  ]);

  const hooks = makeHooks();
  t.after(() => hooks.stop());

  await hooks.sweepDoneWorkersReport({ apply: true, now });
  await hooks.flushSpecialists();
  await hooks.reconcileSpecialistTeams();
  await hooks.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, tBadAuthor, { homeDir })?.state, "open", "forged/non-self silent authors stay open");
  assert.equal(getSpecialistTeam(scope, tBadAuthor, { homeDir })?.members[0]?.status, "running");

  assert.equal(getSpecialistTeam(scope, tDeniedOrigin, { homeDir })?.state, "open", "denied-origin silent done stays open");
  assert.equal(getSpecialistTeam(scope, tDeniedOrigin, { homeDir })?.members[0]?.status, "running");

  assert.equal(getSpecialistTeam(scope, tWrongLane, { homeDir })?.state, "open", "wrong-lane silent done stays open");
  assert.equal(getSpecialistTeam(scope, tWrongLane, { homeDir })?.members[0]?.status, "running");

  const afterOlder = getSpecialistTeam(scope, tOlderThanFail, { homeDir });
  assert.equal(afterOlder?.state, "open", "older silent PASS must never override newer failure");
  assert.equal(afterOlder?.members[0]?.status, "failed");

  assert.equal(getSpecialistTeam(scope, tNewerPrompt, { homeDir })?.state, "open", "silent PASS predating newer lastPromptAt stays open");
  assert.equal(getSpecialistTeam(scope, tNewerPrompt, { homeDir })?.members[0]?.status, "running");

  const afterFail = getSpecialistTeam(scope, tSilentFail, { homeDir });
  assert.equal(afterFail?.state, "open", "silent FAIL keeps specialist team open");
  assert.equal(afterFail?.members[0]?.status, "failed");
  assert.equal(agents.get(wSilentFail)?.archivedAt, null, "silent FAIL worker is not archived");

  const afterSched = getSpecialistTeam(scope, tSched, { homeDir });
  assert.equal(afterSched?.state, "open", "scheduler-owned team stays untouched");
  assert.equal(afterSched?.members[0]?.status, "running");

  const afterMixed = getSpecialistTeam(scope, tMixed, { homeDir });
  assert.equal(afterMixed?.state, "open", "mixed-ownership team stays untouched");
  assert.equal(afterMixed?.members.find((m) => m.agentId === wMixChat)?.status, "running");

  assert.equal(leadSends.length, 0, "no wake spam across boundary checks");
});
