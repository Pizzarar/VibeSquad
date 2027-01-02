// Feature waves F2 (docs/PLAN_FEATURE_WAVES_1222.md): a controller-run id per project. A flip to one-chat mints it,
// revert-all clears it, and dispatchGrant refuses CONTROLLER_STALE at dispatch, retry and the receipt update.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateSlots, checkStudioSpawnGate } from "../server/studio-allocator.mjs";
import { assertRunId, createWork, dispatchUnit, getWork, readSchedulerState, setControllerRun } from "../server/studio-scheduler.mjs";
import { upsertProposal, authorizeProposalBuild } from "../server/proposals.mjs";
import { controllerRunAction, patchTeamsRegistryAsync, putControllerEdits, writeTeamsRegistryAsync } from "../server/teams-file.mjs";
import { createServer } from "node:http";
import { once } from "node:events";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { withFileLock } from "../server/file-lock.mjs";

const project = "studio", lane = "draw";
const owner = { kind: "owner", id: "owner" };
const promise = { kind: "deliver", direction: "Draw menu", accountableLead: "lead",
  acceptanceScene: "Open", completionCondition: "Renders", spendingLimit: { maxTokens: 10 } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function fixture() {
  const homeDir = mkdtempSync(join(tmpdir(), "runid-"));
  const cwd = mkdtempSync(join(tmpdir(), "repo-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Unit", "-c", "user.email=unit@example.org",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "feature");
  writeFileSync(join(cwd, ".git/info/exclude"), "/docs/lanes/\n");
  const commit = () => git("commit", "-qm", "unit", "--allow-empty");
  commit();
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "unit-draw");
  const teamsFile = join(homeDir, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: project, paths: [cwd], lanes: [{ id: lane, controller: "one-chat" }, { id: "other" }] }] }));
  const opts = { homeDir, rootDir: cwd, appendLog() {}, releaseWorkersFn() {} };
  upsertProposal(project, lane, { id: "menu", title: "Menu", promise }, owner, cwd);
  authorizeProposalBuild(project, lane, { proposalId: "menu", revision: 1, targetSha: base }, owner, cwd);
  const { workId } = await createWork({ project, lane, kind: "deliver", promiseRef: "proposal:menu",
    nextAction: "Add a menu", directionRef: "decision-123" }, opts);
  await allocateSlots(opts);
  const agents = new Map(), calls = [];
  const hook = { controllerRun: (action, teamId) => setControllerRun(teamId, action, opts) };
  const f = { workId, opts, calls, git, base, commit, cwd, agents, homeDir,
    patch: op => patchTeamsRegistryAsync(op, homeDir, teamsFile, hook),
    flip: async () => {
      await f.patch({ op: "setLaneController", teamId: project, laneId: lane, controller: "classic" });
      return (await f.patch({ op: "setLaneController", teamId: project, laneId: lane, controller: "one-chat" })).body.runId;
    },
    stored: () => readSchedulerState(opts).projects[project]?.controllerRun?.runId ?? null,
    work: () => getWork(workId, opts), answer: () => "PASS 0/0/0 " + f.range(),
    range: () => base + ".." + git("rev-parse", "HEAD"),
    dispatch: input => dispatchUnit(workId, { cwd, targetBranch: "feature", ...input }, opts) };
  opts.spawnWorker = async args => {
    calls.push(args);
    const { profile, labels } = args;
    // The grant committed under the state lock; the runner's hook runs later, outside it (agent-duties.ts).
    await f.beforeSpawn?.(args);
    const gate = checkStudioSpawnGate({ ...opts, role: "worker", team: project, lane, profile, workId,
      dispatchAttempt: labels["vs.scheduler-attempt"], controllerRun: labels["vs.controller-run"] ?? null });
    // Like the production hook: a gate refusal is a pre-launch refusal (nothing ran).
    if (!gate.allowed) throw Object.assign(new Error(gate.code), { code: gate.code, status: 409, spawnRefused: true });
    const id = "rn-" + calls.length;
    const writer = profile === "Implement";
    if (writer) commit();
    agents.set(id, { id, labels: { ...labels, profile, role: "worker" },
      provider: writer ? "codex" : "claude", model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false } });
    return { id };
  };
  opts.backend = {
    listAgents: async () => [...agents.values()].map(a => ({ status: "idle", ...a })),
    waitForFinish: async id => {
      const agent = agents.get(id);
      await f.finished?.(agent);
      return { status: "idle", agent };
    },
    fetchAgentTimeline: async id => ({ entries: [{ item: { type: "assistant_message", text: f.answer(id) } }] }),
  };
  return f;
}

test("(1) a flip to one-chat mints a server-side UUID run id; project default flips mint too; no hook mints nothing", async () => {
  const f = await fixture();
  assert.equal(f.stored(), null);
  const runId = await f.flip();
  assert.match(runId, UUID);
  assert.equal(f.stored(), runId);
  assert.equal(assertRunId(project, runId, f.opts), true);
  // Another lane joining one-chat is a flip too: a new run, the old one is stale.
  const r = await f.patch({ op: "setProjectController", teamId: project, controller: "one-chat" });
  assert.match(r.body.runId, UUID);
  assert.notEqual(r.body.runId, runId);
  assert.throws(() => assertRunId(project, runId, f.opts), { code: "CONTROLLER_STALE", status: 409 });
  // Idempotent re-set of an already one-chat lane does not rotate the run.
  const same = await f.patch({ op: "setLaneController", teamId: project, laneId: lane, controller: "one-chat" });
  assert.equal(same.body.runId, undefined);
  assert.equal(f.stored(), r.body.runId);
  // Callers without the hook (existing tests, CLI-side registry writes) never touch scheduler state.
  await patchTeamsRegistryAsync({ op: "setLaneController", teamId: project, laneId: "other", controller: "classic" }, f.homeDir, join(f.homeDir, "teams.json"));
  assert.equal(f.stored(), r.body.runId);
});

test("(2) dispatch with the right run id passes", async () => {
  const f = await fixture();
  const runId = await f.flip();
  const receipt = await f.dispatch({ runId });
  assert.equal(receipt.ok, true);
  assert.deepEqual(f.calls.map(a => a.profile), ["Implement", "Review"]);
});

test("(3a) a stale run id is refused at dispatch before any spawn", async () => {
  const f = await fixture();
  const old = await f.flip();
  await f.flip();
  await assert.rejects(f.dispatch({ runId: old }), { code: "CONTROLLER_STALE", status: 409 });
  assert.equal(f.calls.length, 0);
  assert.equal(f.work().dispatch, undefined);
});

test("(3b) a run rotated after a failed review is refused at the retry grant", async () => {
  const f = await fixture();
  const runId = await f.flip();
  f.answer = id => (id === "rn-2" ? "FAIL 1/0/0 " + f.range() + "\nMissing menu" : "PASS 0/0/0 " + f.range());
  // appendLog runs after the failed-review receipt commits and before the loop's next grant.
  f.opts.appendLog = e => { if (/event=dispatch-failed/.test(e.text)) setControllerRun(project, "mint", f.opts); };
  await assert.rejects(f.dispatch({ runId, retryCap: 1 }), { code: "CONTROLLER_STALE" });
  assert.deepEqual(f.calls.map(a => a.profile), ["Implement", "Review"]);
  assert.equal(f.work().dispatch.attempts.at(-1).outcome, "failed");
});

test("(3c) a run rotated while the worker runs is refused at the receipt update", async () => {
  const f = await fixture();
  const runId = await f.flip();
  f.finished = async agent => { if (agent.id === "rn-1") await f.flip(); };
  await assert.rejects(f.dispatch({ runId }), { code: "CONTROLLER_STALE" });
  assert.equal(f.calls.length, 1);
  const last = f.work().dispatch.attempts.at(-1);
  assert.equal(last.outcome, undefined); // no receipt recorded for the stale run
  assert.equal(f.work().verificationSha ?? null, null);
});

test("(4) a missing run id is refused when one is stored; a non-string is a 400", async () => {
  const f = await fixture();
  await f.flip();
  await assert.rejects(f.dispatch(), { code: "CONTROLLER_STALE" });
  await assert.rejects(f.dispatch({ runId: 42 }), { status: 400, message: "invalid runId" });
  assert.equal(f.calls.length, 0);
});

test("(5) revert-all clears the run id; the old id is then refused", async () => {
  const f = await fixture();
  const runId = await f.flip();
  const r = await f.patch({ op: "revertAllControllers", teamId: project });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.reverted, [lane]);
  assert.equal(f.stored(), null);
  await assert.rejects(f.dispatch({ runId }), { code: "CONTROLLER_STALE" });
  // An idempotent (no-write) revert-all still clears a stored id, e.g. one a wave start minted.
  await setControllerRun(project, "mint", f.opts);
  const noop = await f.patch({ op: "revertAllControllers", teamId: project });
  assert.equal(noop.body.reverted.length, 0);
  assert.equal(f.stored(), null);
});

test("(6) a re-flip mints a NEW id; the old one is stale and the new one dispatches", async () => {
  const f = await fixture();
  const first = await f.flip();
  await f.patch({ op: "revertAllControllers", teamId: project });
  const second = await f.flip();
  assert.match(second, UUID);
  assert.notEqual(second, first);
  await assert.rejects(f.dispatch({ runId: first }), { code: "CONTROLLER_STALE" });
  assert.equal((await f.dispatch({ runId: second })).ok, true);
});

test("(7) the run id is read under the state lock with the grant, never a separate earlier read", async () => {
  const f = await fixture();
  const runId = await f.flip();
  const file = join(f.homeDir, "studio-scheduler", "state.json");
  let pending;
  await withFileLock(file, async () => {
    // dispatch starts while the lock is held: its grant must wait, then see the flip written under this lock.
    pending = f.dispatch({ runId });
    pending.catch(() => {});
    await new Promise(r => setTimeout(r, 150));
    const s = JSON.parse(readFileSync(file, "utf8"));
    s.projects[project].controllerRun.runId = "rotated-under-lock";
    writeFileSync(file, JSON.stringify(s));
  });
  await assert.rejects(pending, { code: "CONTROLLER_STALE" });
  assert.equal(f.calls.length, 0);
  // Racing a real mint against dispatch: whichever lands first, the old run never gets a receipt.
  const g = await fixture();
  const old = await g.flip();
  const [d] = await Promise.allSettled([g.dispatch({ runId: old }), setControllerRun(project, "mint", g.opts)]);
  assert.equal(d.status, "rejected");
  assert.equal(d.reason.code, "CONTROLLER_STALE");
});

test("(8) a project with no stored run id keeps today's behavior", async () => {
  const f = await fixture();
  assert.equal((await f.dispatch()).ok, true);
  assert.equal(assertRunId(project, undefined, f.opts), true);
  // A supplied id with nothing stored is a stale controller (e.g. after revert-all).
  await assert.rejects((await fixture()).dispatch({ runId: "made-up" }), { code: "CONTROLLER_STALE" });
});

test("controllerRunAction is pure and ignores non-controller ops", () => {
  const prev = [{ id: "a", lanes: [{ id: "x" }] }];
  assert.equal(controllerRunAction({ op: "setDirection" }, prev, { teams: prev }), null);
  assert.deepEqual(controllerRunAction({ op: "setLaneController" }, prev, { teams: [{ id: "a", lanes: [{ id: "x", controller: "one-chat" }] }] }),
    { action: "mint", teamId: "a" });
  assert.deepEqual(controllerRunAction({ op: "setLaneController" }, [{ id: "a", lanes: [{ id: "x", controller: "one-chat" }] }], { teams: prev }),
    { action: "clear", teamId: "a" });
});

// ---- F2 r1 ---------------------------------------------------------------------------------------------------------

test("(r1 H1a) a re-flip between the grant and the spawn refuses CONTROLLER_STALE before launch", async () => {
  const f = await fixture();
  const runId = await f.flip();
  let rotated;
  f.beforeSpawn = async args => {
    assert.equal(args.labels["vs.controller-run"], runId, "the granted run id rides on the spawn labels");
    assert.equal(f.work().dispatch.attempts.at(-1).runId, runId, "and on the attempt");
    if (!rotated) rotated = await f.flip();
  };
  await assert.rejects(f.dispatch({ runId }), { code: "CONTROLLER_STALE" });
  assert.notEqual(rotated, runId);
  assert.equal(f.agents.size, 0, "the stale dispatch never launched");
  assert.equal(f.work().dispatch, undefined, "the pre-launch refusal retires the attempt");
  // The fresh run then dispatches normally.
  f.beforeSpawn = null;
  assert.equal((await f.dispatch({ runId: rotated })).ok, true);
});

test("(r1 H1b) revert-all between the grant and the spawn refuses; a pre-F2 attempt (no id) still spawns", async () => {
  const f = await fixture();
  const runId = await f.flip();
  f.beforeSpawn = async () => {
    // Clear the run only (the lanes stay one-chat), the way a wave end or a no-op revert-all clears it.
    await setControllerRun(project, "clear", f.opts);
  };
  await assert.rejects(f.dispatch({ runId }), { code: "CONTROLLER_STALE" });
  assert.equal(f.agents.size, 0);
  f.beforeSpawn = null;
  assert.equal((await f.dispatch()).ok, true, "no stored id + none granted = pre-F2 behavior");
});

test("(r1 H1c) the gate refuses a spawn label that disagrees with the recorded attempt", async () => {
  const f = await fixture();
  const runId = await f.flip();
  f.beforeSpawn = async args => {
    const base = { ...f.opts, role: "worker", team: project, lane, profile: args.profile, workId: f.workId,
      dispatchAttempt: args.labels["vs.scheduler-attempt"] };
    assert.equal(checkStudioSpawnGate({ ...base, controllerRun: "forged" }).code, "CONTROLLER_STALE");
    assert.equal(checkStudioSpawnGate({ ...base, controllerRun: null }).code, "CONTROLLER_STALE");
    assert.equal(checkStudioSpawnGate({ ...base, controllerRun: runId }).allowed, true);
    f.beforeSpawn = null;
  };
  assert.equal((await f.dispatch({ runId })).ok, true);
});

test("(r1 H1d) resuming a pending attempt after a re-flip refuses, even with the new run id", async () => {
  const f = await fixture();
  const runId = await f.flip();
  let fresh;
  f.finished = async agent => {
    if (agent.id === "rn-1" && !fresh) {
      fresh = await f.flip();
      throw Object.assign(new Error("runner wait interrupted"), { code: "WAIT_INTERRUPTED" });
    }
  };
  await assert.rejects(f.dispatch({ runId }), { message: "runner wait interrupted" });
  const pending = f.work().dispatch.attempts.at(-1);
  assert.equal(pending.agentId, "rn-1");
  assert.equal(pending.runId, runId);
  await assert.rejects(f.dispatch({ runId: fresh }), { code: "CONTROLLER_STALE" });
  assert.equal(f.work().dispatch.attempts.at(-1).outcome, undefined, "no receipt for the old run's worker");
});

test("(r1 M1) a full-registry PUT that edits a controller is refused 409 CONTROLLER_VIA_PATCH; other edits pass", async () => {
  const f = await fixture();
  const runId = await f.flip();
  const file = join(f.homeDir, "teams.json");
  const prev = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = file;
  try {
    const doc = () => JSON.parse(readFileSync(file, "utf8"));
    const before = readFileSync(file, "utf8");
    for (const edit of [
      d => { d.teams[0].lanes[0].controller = "classic"; },           // lane leaves one-chat
      d => { d.teams[0].lanes[1].controller = "one-chat"; },          // lane joins one-chat
      d => { d.teams[0].controller = "one-chat"; },                   // project default
      d => { delete d.teams[0].lanes[0].controller; },                // override dropped
      d => { d.teams[0].lanes.push({ id: "fresh", controller: "one-chat" }); },
      d => { d.teams.push({ id: "newsquad", controller: "one-chat", lanes: [{ id: "a" }] }); },
    ]) {
      const d = doc();
      edit(d);
      const r = await writeTeamsRegistryAsync(d, f.homeDir);
      assert.equal(r.status, 409, JSON.stringify(r.body?.controllerEdits));
      assert.equal(r.body.code, "CONTROLLER_VIA_PATCH");
      assert.equal(readFileSync(file, "utf8"), before, "nothing written");
    }
    assert.equal(f.stored(), runId, "the run was not rotated behind the owner's back");
    // Non-controller edits, new lanes inheriting the default, and removed lanes still write.
    const d = doc();
    d.teams[0].lanes.push({ id: "docs" }, { id: "plain", controller: "classic" });
    d.teams[0].lanes = d.teams[0].lanes.filter(l => l.id !== "other");
    d.teams[0].name = "Studio";
    assert.equal((await writeTeamsRegistryAsync(d, f.homeDir)).status, 200);
  } finally {
    if (prev === undefined) delete process.env.VIBESQUAD_TEAMS_FILE; else process.env.VIBESQUAD_TEAMS_FILE = prev;
  }
  assert.deepEqual(putControllerEdits([{ id: "a", lanes: [{ id: "x" }] }], [{ id: "a", lanes: [{ id: "x", controller: null }] }]), []);
  assert.deepEqual(putControllerEdits([{ id: "a", lanes: [{ id: "x" }] }], [{ id: "a", controller: "classic", lanes: [{ id: "x" }] }]), ["a"]);
});

test("(r1 M2) PATCH /api/teams mints into the server's opts.homeDir, not VIBESQUAD_HOME", async t => {
  const teamsHome = mkdtempSync(join(tmpdir(), "runid-teams-"));
  const schedHome = mkdtempSync(join(tmpdir(), "runid-sched-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = teamsHome;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  writeFileSync(join(teamsHome, "teams.json"), JSON.stringify({ teams: [{ id: "site", lanes: [{ id: "art" }] }] }));
  const api = createVibesquadMiddleware(teamsHome, { homeDir: schedHome, rootDir: teamsHome, appendLog() {},
    backend: { listAgents: async () => [] } });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const send = body => fetch(`http://127.0.0.1:${server.address().port}/api/teams`, { method: "PATCH",
    headers: { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" }, body: JSON.stringify(body) });
  const r = await send({ op: "setLaneController", teamId: "site", laneId: "art", controller: "one-chat" });
  assert.equal(r.status, 200);
  const { runId } = await r.json();
  assert.match(runId, UUID);
  assert.equal(readSchedulerState({ homeDir: schedHome }).projects.site?.controllerRun?.runId, runId);
  assert.equal(readSchedulerState({ homeDir: teamsHome }).projects.site?.controllerRun, undefined);
  const back = await send({ op: "revertAllControllers", teamId: "site" });
  assert.equal(back.status, 200);
  assert.equal((await back.json()).controllerRunWarning, undefined);
  assert.equal(readSchedulerState({ homeDir: schedHome }).projects.site?.controllerRun, undefined);
});

test("(r1 L2) a failed clear still answers 200 but logs and returns controllerRunWarning", async () => {
  const f = await fixture();
  await f.flip();
  const warn = console.warn, seen = [];
  console.warn = m => seen.push(String(m));
  try {
    const r = await patchTeamsRegistryAsync({ op: "revertAllControllers", teamId: project }, f.homeDir, join(f.homeDir, "teams.json"),
      { controllerRun: async action => { if (action === "clear") throw new Error("state locked"); } });
    assert.equal(r.status, 200);
    assert.match(r.body.controllerRunWarning, /controller run clear failed for studio: state locked/);
    assert.ok(seen.some(m => /state locked/.test(m)));
  } finally { console.warn = warn; }
});
