// Disposable end-to-end test proving the REAL One Chat HTTP scheduler entrypoint
// (POST /__vibesquad/scheduler/work, /allocate, /work/:id/dispatch, /reset-dispatch, /close)
// wires directly to server/specialist-teams.mjs:
// - zero manual lanes in teams.json (project-only One Chat scope, lane omitted on work creation)
// - two concurrent specialist teams from one project conversation
// - independent auto-closure with durable VS log history (team record closure separated from archive; no raw backend.archiveAgent fallback)
// - preserved unrelated pending/held work and commitments
// - review failure -> rework -> simulated server restart mid-wait -> resume -> closure
// - terminal dispatch failure (NO_UNIT_COMMIT) & retireWork(needs-owner) -> failed specialist team closure while RETAINING failed writers live
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getLocalToken } from "../server/auth.mjs";
import { addCommitment, holdCommitment, listCommitments } from "../server/commitments.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { listSpecialistTeams, specialistTeamsStorePath } from "../server/specialist-teams.mjs";
import { checkStudioSpawnGate } from "../server/studio-allocator.mjs";
import { isOneChatWorkScope, retireWork } from "../server/studio-scheduler.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { makeNo4180Fetch } from "./fixtures/no-4180-fetch.mjs";

const PROJECT = "demo";
const OWNER = { kind: "owner", id: "owner" };

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

async function startDisposableServer(t, { rootDir, homeDir, backend, spawnWorker }) {
  const token = getLocalToken();
  writeFileSync(join(homeDir, "local-token"), token + "\n", { mode: 0o600 });
  const api = createVibesquadMiddleware(rootDir, {
    homeDir,
    backend,
    spawnWorker,
    releaseWorkersFn: () => {},
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const close = () => new Promise((resolve) => server.close(resolve));
  t.after(() => { if (server.listening) server.close(); });
  const guardedFetch = makeNo4180Fetch(port);
  const headers = { "x-vibesquad-token": token, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/__vibesquad/scheduler`;
  return {
    port,
    close,
    post: async (route, body) => {
      const res = await guardedFetch(base + route, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    },
    get: async (route) => {
      const res = await guardedFetch(base + route, { method: "GET", headers });
      return { status: res.status, json: await res.json() };
    },
  };
}

function readJsonl(filePath) {
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("real One Chat HTTP scheduler entrypoint drives two concurrent specialist teams, failure/restart recovery, auto-closure, durable history, pending work, and zero manual lanes", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-specialist-dispatch-e2e-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const homeDir = join(sandbox, "home");
  mkdirSync(homeDir, { recursive: true });
  const repoDir = join(sandbox, "repo");
  const wtA = join(sandbox, "wt-shop");
  const wtB = join(sandbox, "wt-audio");
  const wtFail = join(sandbox, "wt-fail");

  // 1. Initialize disposable git repo + 3 linked worktrees (one per concurrent job).
  runGit(sandbox, "init", "-q", "-b", "feature", repoDir);
  writeFileSync(join(repoDir, ".git/info/exclude"), "/docs/lanes/\n");
  runGit(repoDir, "commit", "-qm", "initial base", "--allow-empty");
  const baseSha = runGit(repoDir, "rev-parse", "HEAD");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-shop", wtA, "feature");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-audio", wtB, "feature");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-fail", wtFail, "feature");

  // 2. Project-only One Chat teams.json with ZERO manual lanes.
  const teamsFile = join(homeDir, "teams.json");
  const initialRegistry = {
    teams: [{ id: PROJECT, controller: "one-chat", paths: [repoDir], lanes: [] }],
  };
  const initialRegistryRaw = JSON.stringify(initialRegistry, null, 2) + "\n";
  writeFileSync(teamsFile, initialRegistryRaw, "utf8");

  // 3. Authorize proposals under project-only scope (no manual lanes) + add a held commitment.
  const makePromise = (direction) => ({
    kind: "deliver",
    direction,
    accountableLead: "lead",
    acceptanceScene: "Verified",
    completionCondition: "Passes tests",
    spendingLimit: { maxTokens: 10 },
  });
  for (const [id, title, dir] of [
    ["shop-pacing", "Shop Pacing", "Tune shop pacing"],
    ["audio-pop", "Audio Pop", "Stop audio pop"],
    ["broken-unit", "Broken Unit", "Fails without commit"],
  ]) {
    upsertProposal(PROJECT, PROJECT, { id, title, promise: makePromise(dir) }, OWNER, repoDir);
    authorizeProposalBuild(PROJECT, PROJECT, { proposalId: id, revision: 1, targetSha: baseSha }, OWNER, repoDir);
  }
  const heldCmt = (await addCommitment(
    { teamId: PROJECT, laneId: PROJECT },
    { kind: "idea", title: "Seasonal shop theme later", sourceMsgId: "msg-1", sourceIndex: 0 },
    { rootDir: homeDir },
  )).commitment;
  await holdCommitment({ teamId: PROJECT, laneId: PROJECT }, heldCmt.id, { waitReason: "parked for next milestone" }, { rootDir: homeDir });

  // 4. Disposable runner backend with synchronization barrier so Team A and Team B run truly concurrently,
  //    plus review failure -> rework -> simulated server restart mid-wait on Team B.
  let seq = 0;
  const agents = new Map();
  const archived = [];
  const spawnLog = [];
  const answers = new Map();

  let releaseTeamBFirstImp;
  const teamBFirstImpGate = new Promise((resolve) => { releaseTeamBFirstImp = resolve; });
  let teamBReviewCount = 0;
  let injectedRestartOnTeamBReview2 = false;
  let bothTeamsOpenObserved = false;

  const spawnWorker = async (args) => {
    const { profile, labels, cwd } = args;
    const gate = checkStudioSpawnGate({
      homeDir,
      rootDir: repoDir,
      role: "worker",
      team: labels.team,
      lane: labels.lane,
      profile,
      workId: labels["vs.work-id"],
      dispatchAttempt: labels["vs.scheduler-attempt"],
    });
    assert.equal(gate.allowed, true, `spawn gate refused: ${gate.code}`);
    const id = `rn-${++seq}`;
    const writer = profile === "Implement";
    spawnLog.push({ id, profile, branch: labels.branch, workId: labels["vs.work-id"] });

    if (writer && labels.branch !== "unit-fail") {
      runGit(cwd, "commit", "-qm", `${labels.branch} ${id}`, "--allow-empty");
    }

    const tip = runGit(cwd, "rev-parse", "HEAD");
    if (!writer) {
      if (labels.branch === "unit-audio") {
        teamBReviewCount += 1;
        answers.set(
          id,
          teamBReviewCount === 1
            ? `FAIL 1/0/0 ${baseSha}..${tip}\n- H1: missing fade clamp`
            : `PASS 0/0/0 ${baseSha}..${tip}`,
        );
      } else {
        answers.set(id, `PASS 0/0/0 ${baseSha}..${tip}`);
      }
    }

    agents.set(id, {
      id,
      status: "running",
      archivedAt: null,
      labels: { ...labels, profile, role: "worker" },
      provider: writer ? "codex" : "claude",
      model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: {
        createdRespawnOf: null,
        respawnOfMalformed: false,
        respawnOfMutated: false,
        createdRespawnedAs: false,
        respawnedAsMutated: false,
        targetStampSeen: false,
      },
    });
    return { id };
  };

  const backend = {
    hookHost: async () => true,
    listAgents: async () => [...agents.values()].map((a) => ({ ...a })),
    archiveAgent: async (id) => {
      const a = agents.get(id);
      assert.ok(a, `archiveAgent called for unknown agent ${id}`);
      if (!a.archivedAt) {
        a.status = "archived";
        a.archivedAt = new Date().toISOString();
        archived.push(id);
      }
    },
    waitForFinish: async (id) => {
      const a = agents.get(id);
      assert.ok(a, `waitForFinish called for unknown agent ${id}`);
      // Hold Team B's first Implement until Team A is also open so both specialist teams are live concurrently.
      if (a.labels.branch === "unit-audio" && a.labels.profile === "Implement" && teamBReviewCount === 0) {
        await teamBFirstImpGate;
      }
      if (a.labels.branch === "unit-shop" && a.labels.profile === "Implement") {
        // Wait briefly until Team B has opened its specialist team too.
        for (let i = 0; i < 40; i++) {
          const openNow = listSpecialistTeams({ teamId: PROJECT }, { open: true }, { homeDir });
          if (openNow.length === 2) {
            bothTeamsOpenObserved = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        releaseTeamBFirstImp();
      }
      // Simulate server restart mid-wait on Team B's second Review attempt!
      if (a.labels.branch === "unit-audio" && a.labels.profile === "Review" && teamBReviewCount === 2 && !injectedRestartOnTeamBReview2) {
        injectedRestartOnTeamBReview2 = true;
        throw Object.assign(new Error("simulated server restart while waiting"), { code: "WAIT_INTERRUPTED" });
      }
      a.status = "idle";
      return { status: "idle", agent: { ...a } };
    },
    fetchAgentTimeline: async (id) => ({
      entries: [{ item: { type: "assistant_message", text: answers.get(id) ?? "" } }],
    }),
  };

  // 5. Boot real HTTP server #1 and create 3 jobs + 1 held pending job WITHOUT passing `lane`.
  const srv1 = await startDisposableServer(t, { rootDir: repoDir, homeDir, backend, spawnWorker });
  assert.equal((await srv1.post("/caps", { maxDeliverPerProject: 2 })).status, 200);

  const wA = (await srv1.post("/work", { project: PROJECT, kind: "deliver", promiseRef: "proposal:shop-pacing", nextAction: "Tune shop pacing" }));
  const wB = (await srv1.post("/work", { project: PROJECT, kind: "deliver", promiseRef: "proposal:audio-pop", nextAction: "Stop audio pop" }));
  const wPending = (await srv1.post("/work", { project: PROJECT, kind: "explore", state: "held", nextAction: "Seasonal theme later" }));
  assert.equal(wA.status, 200);
  assert.equal(wB.status, 200);
  assert.equal(wPending.status, 200);
  assert.equal(wA.json.work.lane, PROJECT, "omitted lane defaults to project-only One Chat scope");
  assert.equal(wB.json.work.lane, PROJECT);
  assert.equal(wPending.json.work.lane, PROJECT);

  assert.equal((await srv1.post("/allocate", {})).status, 200);

  // 6. Dispatch Team A and Team B CONCURRENTLY through the real HTTP endpoint.
  const [resA, resB1] = await Promise.all([
    srv1.post(`/work/${wA.json.work.workId}/dispatch`, { cwd: wtA, targetBranch: "feature", retryCap: 1 }),
    srv1.post(`/work/${wB.json.work.workId}/dispatch`, { cwd: wtB, targetBranch: "feature", retryCap: 1 }),
  ]);

  assert.equal(bothTeamsOpenObserved, true, "both specialist teams were open concurrently");

  // Team A completed cleanly and auto-closed!
  assert.equal(resA.status, 200, JSON.stringify(resA.json));
  assert.equal(resA.json.ok, true);
  const workAData = (await srv1.get(`/work/${wA.json.work.workId}`)).json.work;
  const teamAId = workAData.dispatch.specialistTeamId;
  assert.ok(teamAId, "work A records its specialistTeamId");

  // Team B failed mid-wait with simulated restart -> HTTP 500, NOT needs-owner, specialist team stays OPEN on disk!
  assert.equal(resB1.status, 500);
  assert.equal(injectedRestartOnTeamBReview2, true);

  const openAfterRestartInterrupt = listSpecialistTeams({ teamId: PROJECT }, { open: true }, { homeDir });
  const closedAfterA = listSpecialistTeams({ teamId: PROJECT }, { open: false }, { homeDir });
  assert.equal(closedAfterA.length, 1, "Team A auto-closed on completion");
  assert.equal(closedAfterA[0].id, teamAId);
  assert.equal(closedAfterA[0].outcome, "completed");
  assert.equal(closedAfterA[0].members.length, 2, "Team A had Implement + Review");
  assert.ok(closedAfterA[0].members.every((m) => m.status === "done" && m.archivedAt === null), "team closure separated from direct raw archive");

  assert.equal(openAfterRestartInterrupt.length, 1, "Team B stays open across restart interruption");
  const teamBId = openAfterRestartInterrupt[0].id;
  assert.notEqual(teamBId, teamAId);
  assert.equal(openAfterRestartInterrupt[0].members.length, 4, "Team B has Imp1 + failed Rev1 + rework Imp2 + pending Rev2");
  assert.equal(openAfterRestartInterrupt[0].members[1].status, "failed", "failed review recorded in Team B history");
  assert.equal(openAfterRestartInterrupt[0].members[3].status, "running", "pending review preserved across restart");

  // Scheduler never calls raw backend.archiveAgent directly (archiving belongs to guarded archiveDeliveredWorker).
  assert.deepEqual(archived, [], "scheduler did not invoke raw backend.archiveAgent");

  // 7. Shut down server #1 and boot a FRESH server #2 (real restart) to resume Team B!
  await srv1.close();
  const spawnCountBeforeRestart = spawnLog.length;
  const srv2 = await startDisposableServer(t, { rootDir: repoDir, homeDir, backend, spawnWorker });

  const resB2 = await srv2.post(`/work/${wB.json.work.workId}/dispatch`, { cwd: wtB, targetBranch: "feature", retryCap: 1 });
  assert.equal(resB2.status, 200, JSON.stringify(resB2.json));
  assert.equal(resB2.json.ok, true);
  assert.equal(spawnLog.length, spawnCountBeforeRestart, "resumed pending Review agent after restart with zero duplicate spawns");

  // Both Team A and Team B are now closed; zero open teams remain; scheduler never bypassed guarded archive.
  assert.equal(listSpecialistTeams({ teamId: PROJECT }, { open: true }, { homeDir }).length, 0);
  const closedBoth = listSpecialistTeams({ teamId: PROJECT }, { open: false }, { homeDir });
  assert.equal(closedBoth.length, 2);
  const teamBFinal = closedBoth.find((row) => row.id === teamBId);
  assert.equal(teamBFinal.state, "closed");
  assert.equal(teamBFinal.outcome, "completed");
  assert.ok(teamBFinal.closedAt);
  assert.equal(teamBFinal.members.length, 4);
  assert.deepEqual(archived, [], "scheduler never calls raw backend.archiveAgent on completion");

  // 8. Close completed work A/B cleanly, then prove terminal dispatch failure (NO_UNIT_COMMIT) closes its specialist team
  //    as failed while RETAINING the failed writer live for owner inspection (M2 / idea-3141).
  assert.equal((await srv2.post(`/work/${wA.json.work.workId}/close`, { reason: "delivered" })).status, 200);
  assert.equal((await srv2.post(`/work/${wB.json.work.workId}/close`, { reason: "delivered" })).status, 200);

  const wFail = await srv2.post("/work", { project: PROJECT, kind: "deliver", promiseRef: "proposal:broken-unit", nextAction: "Fails without commit" });
  assert.equal(wFail.status, 200);
  assert.equal((await srv2.post("/allocate", {})).status, 200);
  const resFail = await srv2.post(`/work/${wFail.json.work.workId}/dispatch`, { cwd: wtFail, targetBranch: "feature", retryCap: 0 });
  assert.equal(resFail.status, 409);
  assert.equal(resFail.json.code, "NO_UNIT_COMMIT");

  assert.equal(listSpecialistTeams({ teamId: PROJECT }, { open: true }, { homeDir }).length, 0);
  const allTeams = listSpecialistTeams({ teamId: PROJECT }, {}, { homeDir });
  assert.equal(allTeams.length, 3);
  const teamFail = allTeams[2];
  assert.equal(teamFail.state, "closed");
  assert.equal(teamFail.outcome, "failed");
  assert.equal(teamFail.closeReason, "NO_UNIT_COMMIT");
  assert.equal(teamFail.members[0].status, "failed");
  assert.equal(teamFail.members[0].archivedAt, null, "failed NO_UNIT_COMMIT writer is retained live (not archived)");
  assert.equal(agents.get(teamFail.members[0].agentId)?.archivedAt, null, "failed writer agent remains unarchived");
  assert.deepEqual(archived, [], "backend.archiveAgent was never invoked for failed writer");

  // 9. Verify durable invariants:
  //    a) Zero manual lanes: teams.json byte-identical to initial empty-lanes registry.
  assert.equal(readFileSync(teamsFile, "utf8"), initialRegistryRaw, "teams.json untouched: zero persistent lanes created");

  //    b) Durable VS conversation log has specialist-team opened + closed history for all teams,
  //       and completed-team [done] history lines are marked silent: true so agent-duties never double-wakes (M3).
  const logFile = join(homeDir, "logs", `${PROJECT}--${PROJECT}.jsonl`);
  const teamLogFile = join(homeDir, "teams", PROJECT, "log.jsonl");
  const logRows = readJsonl(logFile);
  const teamLogRows = readJsonl(teamLogFile);
  assert.ok(logRows.some((r) => r.text.includes(teamAId) && r.text.includes("opened")));
  const doneA = logRows.find((r) => r.type === "done" && r.text.includes(teamAId) && r.text.includes("closed [completed]"));
  assert.ok(doneA, "Team A completion history logged");
  assert.equal(doneA.silent, true, "scheduler Team A completion history [done] line must be silent: true (M3)");
  assert.ok(logRows.some((r) => r.text.includes(teamBId) && r.text.includes("opened")));
  const doneB = logRows.find((r) => r.type === "done" && r.text.includes(teamBId) && r.text.includes("closed [completed]"));
  assert.ok(doneB, "Team B completion history logged");
  assert.equal(doneB.silent, true, "scheduler Team B completion history [done] line must be silent: true (M3)");
  assert.ok(logRows.some((r) => r.type === "metric" && r.text.includes(teamFail.id) && r.text.includes("closed [failed]")));
  assert.equal(logRows.some((r) => r.type === "decision" && r.text.includes(teamFail.id)), false, "failed team close must never emit decision (M1)");
  assert.ok(
    teamLogRows.filter((r) => r.type === "done" && r.agent === "scheduler").every((r) => r.silent === true),
    "team log mirrors silent: true on scheduler team completion history lines",
  );

  //    M3 runtime check: scanning the scheduler's team log in agent-duties triggers ZERO wakes and ZERO archives.
  const leadSends = [];
  const casArchives = [];
  const leadAgent = {
    id: "rn-lead-m3",
    title: "Demo Lead",
    status: "idle",
    cwd: repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "lead", team: PROJECT, lane: PROJECT },
  };
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  try {
    const pluginStop = createPlugin({
      startWatcher: false,
      doneSweepOnStart: false,
      reconcileSpecialistsOnStart: false,
      archiveAgentIf: async (id) => {
        casArchives.push(id);
        return { applied: true };
      },
    })({
      before: () => () => {},
      on: () => () => {},
    });
    const m3Paseo = {
      agents: {
        list: async () => ({ entries: [{ agent: leadAgent }, ...[...agents.values()].map((agent) => ({ agent }))] }),
        ref: (id) => ({
          get: async () => (id === leadAgent.id ? leadAgent : agents.get(id) ?? null),
          snapshot: async () => (id === leadAgent.id ? leadAgent : agents.get(id) ?? null),
          refresh: async () => {
            const a = id === leadAgent.id ? leadAgent : agents.get(id);
            return a ? { agent: { ...a, labels: { ...(a.labels ?? {}) } } } : null;
          },
          send: async (text) => {
            leadSends.push({ id, text });
            return { delivered: true };
          },
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    };
    pluginStop.setPaseo(m3Paseo);
    pluginStop.scanLogs(false);
    await pluginStop.flushSpecialists();
    pluginStop();
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
  }
  assert.equal(leadSends.length, 0, "scheduler silent team-completion [done] lines must trigger zero duplicate lead wakes");
  assert.equal(casArchives.length, 0, "scheduler silent team-completion [done] lines must trigger zero worker archives");

  //    c) Specialist store file exists on disk with all 3 closed teams.
  const storePath = specialistTeamsStorePath({ teamId: PROJECT }, { homeDir });
  const persisted = JSON.parse(readFileSync(storePath, "utf8"));
  assert.equal(persisted.teams.length, 3);

  //    d) Unrelated pending/held work and held commitment are completely preserved.
  const pendingWorkAfter = (await srv2.get(`/work/${wPending.json.work.workId}`)).json.work;
  assert.equal(pendingWorkAfter.state, "held");
  assert.equal(pendingWorkAfter.nextAction, "Seasonal theme later");
  const heldAfter = listCommitments({ teamId: PROJECT, laneId: PROJECT }, { status: "held" }, { rootDir: homeDir });
  assert.equal(heldAfter.length, 1);
  assert.equal(heldAfter[0].id, heldCmt.id);
});

test("M2/L1 regression: retireWork(needs-owner) retains failed/dirty writers live and isOneChatWorkScope limits synthetic scope to zero lanes", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-specialist-m2-l1-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  // L1: synthetic project-only scope (lane === project) only allowed when lanes.length === 0.
  const cfgWithLanes = { teams: [{ id: "demo", controller: "one-chat", lanes: [{ id: "main" }] }] };
  const cfgZeroLanes = { teams: [{ id: "demo", controller: "one-chat", lanes: [] }] };
  assert.equal(isOneChatWorkScope("demo", "demo", cfgWithLanes), false, "team with manual lanes rejects synthetic project-id scope");
  assert.equal(isOneChatWorkScope("demo", "main", cfgWithLanes), true, "registered lane under one-chat team is valid");
  assert.equal(isOneChatWorkScope("demo", "demo", cfgZeroLanes), true, "zero-lane one-chat team accepts project-id scope");

  // M2: retireWork(needs-owner) closes specialist team record as failed without archiving writers (even if guardedArchiveAgent or backend.archiveAgent is supplied).
  const homeDir = join(sandbox, "home");
  mkdirSync(homeDir, { recursive: true });
  const repoDir = join(sandbox, "repo");
  const wtDirty = join(sandbox, "wt-dirty");
  runGit(sandbox, "init", "-q", "-b", "feature", repoDir);
  writeFileSync(join(repoDir, ".git/info/exclude"), "/docs/lanes/\n");
  runGit(repoDir, "commit", "-qm", "base", "--allow-empty");
  const baseSha = runGit(repoDir, "rev-parse", "HEAD");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-dirty", wtDirty, "feature");
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify({ teams: [{ id: PROJECT, controller: "one-chat", paths: [repoDir], lanes: [] }] }, null, 2) + "\n");

  upsertProposal(PROJECT, PROJECT, {
    id: "dirty-unit",
    title: "Dirty Unit",
    promise: {
      kind: "deliver",
      direction: "Leaves dirty checkout",
      accountableLead: "lead",
      acceptanceScene: "Verified",
      completionCondition: "Passes tests",
      spendingLimit: { maxTokens: 10 },
    },
  }, OWNER, repoDir);
  authorizeProposalBuild(PROJECT, PROJECT, { proposalId: "dirty-unit", revision: 1, targetSha: baseSha }, OWNER, repoDir);

  const archived = [];
  const agents = new Map();
  const spawnWorker = async ({ profile, labels, cwd }) => {
    const id = "rn-dirty-1";
    // Writer leaves an uncommitted dirty file!
    writeFileSync(join(cwd, "uncommitted.txt"), "wip\n");
    agents.set(id, { id, status: "running", archivedAt: null, labels: { ...labels, profile, role: "worker" }, provider: "codex", model: "gpt-5.4" });
    return { id };
  };
  const backend = {
    hookHost: async () => true,
    listAgents: async () => [...agents.values()],
    archiveAgent: async (id) => { archived.push(id); },
    waitForFinish: async (id) => {
      const a = agents.get(id);
      a.status = "idle";
      return { status: "idle", agent: { ...a } };
    },
    fetchAgentTimeline: async () => ({ entries: [] }),
  };

  const srv = await startDisposableServer(t, { rootDir: repoDir, homeDir, backend, spawnWorker });
  const w = await srv.post("/work", { project: PROJECT, kind: "deliver", promiseRef: "proposal:dirty-unit", nextAction: "Fix dirty unit" });
  assert.equal((await srv.post("/allocate", {})).status, 200);
  const resDirty = await srv.post(`/work/${w.json.work.workId}/dispatch`, { cwd: wtDirty, targetBranch: "feature", retryCap: 0 });
  assert.equal(resDirty.status, 409);
  assert.equal(resDirty.json.code, "DIRTY_CHECKOUT");
  assert.deepEqual(archived, [], "DIRTY_CHECKOUT retains failed writer live");

  // Also test retireWork(needs-owner) explicitly with a guardedArchiveAgent spy.
  let guardedCalled = 0;
  await retireWork(w.json.work.workId, { outcome: "needs-owner", reason: "DIRTY_CHECKOUT: owner inspection needed" }, {
    homeDir,
    rootDir: repoDir,
    backend,
    guardedArchiveAgent: async () => { guardedCalled += 1; return { archived: true }; },
  });
  assert.equal(guardedCalled, 0, "retireWork(needs-owner) closes record without archiving writers");
  assert.deepEqual(archived, [], "retireWork(needs-owner) never calls backend.archiveAgent");
});
