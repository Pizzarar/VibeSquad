// idea-3408: the wave opens its own feature-wave lane (lane-scoped one-chat) at create/start and closes it when done.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waveFixture, WAVE_PROJECT } from "../scripts/wave-loop-scenario.mjs";
import { createWave, WAVE_LANE } from "../server/wave-loop.mjs";
import { setControllerRun, storedRunId } from "../server/studio-scheduler.mjs";
import { patchTeamsRegistryAsync, planTeamsPatch, teamsRevision } from "../server/teams-file.mjs";

const fixture = (t, init) => { const f = waveFixture(init); t.after(f.cleanup); return f; };
const teamsFile = f => join(f.homeDir, "teams.json");
const team = f => JSON.parse(readFileSync(teamsFile(f), "utf8")).teams.find(x => x.id === WAVE_PROJECT);
const waveLane = f => team(f).lanes.find(l => l.id === WAVE_LANE);
const runId = f => storedRunId(f.state(), WAVE_PROJECT);
/** The registry as the owner left it before idea-3408: no feature-wave lane at all. */
const noWaveLane = (f, extra = {}) => writeFileSync(teamsFile(f), JSON.stringify({ teams: [{ id: WAVE_PROJECT,
  paths: [f.repo], lanes: [{ id: WAVE_PROJECT, hub: true }, { id: "other" }], ...extra }] }));
const okAndStart = async f => { await f.okAll(); return f.start(); };

test("no feature-wave lane: create adds it one-chat (lane-scoped), start binds the one minted run id, done closes it", async t => {
  const f = fixture(t);
  noWaveLane(f);
  await f.create();
  assert.deepEqual(waveLane(f), { id: WAVE_LANE, controller: "one-chat" });
  assert.equal(team(f).controller, undefined, "team default untouched");
  assert.deepEqual(team(f).lanes.filter(l => l.id !== WAVE_LANE), [{ id: WAVE_PROJECT, hub: true }, { id: "other" }], "other lanes untouched");
  const minted = runId(f);
  assert.ok(minted, "the open minted the project's run id");
  assert.deepEqual(f.wave().laneOpen && { created: f.wave().laneOpen.created, prev: f.wave().laneOpen.prev }, { created: true, prev: null });

  const rev = teamsRevision(teamsFile(f));
  await okAndStart(f);
  assert.equal(teamsRevision(teamsFile(f)), rev, "start on an open lane writes nothing");
  assert.equal(runId(f), minted, "no second mint");
  assert.equal(f.wave().runId, minted, "F2: wave bound to the controller-run id");

  const out = await f.tick();
  assert.equal(out.idle, "wave-done", JSON.stringify(out));
  assert.ok(f.wave().units.every(u => u.status === "merged"));
  const closed = waveLane(f);
  assert.equal(closed.state, "removed");
  assert.equal(closed.controller, "classic");
  assert.ok(f.wave().laneOpen.closedAt);
  assert.equal(runId(f), null, "the last one-chat lane leaving clears the run id");
  assert.equal(f.wave().events.filter(e => e.event === "lane-closed").length, 1);

  const rev2 = teamsRevision(teamsFile(f));
  const again = await f.tick();
  assert.equal(again.idle, "wave-done");
  assert.equal(again.ok, true);
  assert.equal(teamsRevision(teamsFile(f)), rev2, "close runs once");
  assert.equal(f.wave().events.filter(e => e.event === "lane-closed").length, 1);
});

test("an existing classic wave lane is flipped and restored to classic on done, not removed", async t => {
  const f = fixture(t, { units: 1, controller: "classic" });
  await f.create();
  assert.equal(waveLane(f).controller, "one-chat");
  assert.deepEqual({ created: f.wave().laneOpen.created, prev: f.wave().laneOpen.prev }, { created: false, prev: "classic" });
  await okAndStart(f);
  const out = await f.tick();
  assert.equal(out.idle, "wave-done");
  assert.deepEqual(waveLane(f), { id: WAVE_LANE, controller: "classic" });
});

test("a team default of one-chat is never touched: open adds only the missing lane row", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f, { controller: "one-chat" });
  // Lane missing under a one-chat default: open adds only the lane row, the default stays.
  await f.create();
  assert.equal(team(f).controller, "one-chat");
  assert.equal(waveLane(f).controller, "one-chat");
});

test("parked unit: the wave is not done, the lane stays open", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f);
  await f.create();
  await okAndStart(f);
  f.behavior.set("u1", "fail");
  const out = await f.tick();
  assert.equal(f.unit("u1").status, "parked");
  assert.equal(out.idle, "no-runnable-unit");
  assert.equal(waveLane(f).controller, "one-chat");
  assert.equal(f.wave().laneOpen.closedAt, null);
});

test("external revert-all still stops the tick; tick never re-opens; a new start reopens with a fresh run id", async t => {
  const f = fixture(t);
  noWaveLane(f);
  await f.create();
  await okAndStart(f);
  const first = f.wave().runId;
  const r = await patchTeamsRegistryAsync({ op: "revertAllControllers", teamId: WAVE_PROJECT }, f.repo, teamsFile(f),
    { controllerRun: (action, teamId) => setControllerRun(teamId, action, f.opts) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const out = await f.tick();
  assert.equal(out.code, "CONTROLLER_CHANGED");
  assert.equal(f.calls.length, 0);
  assert.equal(waveLane(f).state, "removed", "the row the wave added is retired");
  assert.equal(waveLane(f).controller, "classic", "tick never flips it back");
  const again = await f.tick();
  assert.equal(again.code, "CONTROLLER_CHANGED");
  assert.equal(f.calls.length, 0);

  await f.start();
  assert.equal(waveLane(f).controller, "one-chat");
  assert.equal(waveLane(f).state, undefined, "reopened");
  assert.notEqual(f.wave().runId, first);
  assert.equal(f.wave().runId, runId(f));
  assert.equal(f.wave().laneOpen.reopened, true);
  const done = await f.tick();
  assert.equal(done.idle, "wave-done");
  assert.equal(waveLane(f).state, "removed");
});

test("a refused create (WAVE_EXISTS) never flips the lane or mints", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f);
  await f.create();
  await okAndStart(f);
  const id = runId(f);
  await setControllerRun(WAVE_PROJECT, "clear", f.opts);
  await patchTeamsRegistryAsync({ op: "setLaneController", teamId: WAVE_PROJECT, laneId: WAVE_LANE, controller: "classic" },
    f.repo, teamsFile(f));
  await assert.rejects(f.create(), { code: "WAVE_EXISTS" });
  assert.equal(waveLane(f).controller, "classic");
  assert.equal(runId(f), null);
  assert.ok(id);
});

test("in-memory registry without a one-chat wave lane refuses create with WAVE_LANE_FAILED", async t => {
  const f = fixture(t, { units: 1 });
  const teamsConfig = { teams: [{ id: WAVE_PROJECT, paths: [f.repo], lanes: [{ id: WAVE_PROJECT, hub: true }] }] };
  await assert.rejects(createWave({ wave: "w1", project: WAVE_PROJECT, lane: WAVE_LANE, base: f.master,
    integrationBranch: f.integration, units: f.unitDefs }, { ...f.opts, teamsConfig }), { code: "WAVE_LANE_FAILED" });
});

test("planTeamsPatch setLaneController open/close: validation and noops", () => {
  const cur = { teams: [{ id: "p", lanes: [{ id: "p", hub: true }, { id: "w", controller: "one-chat" }, { id: "gone", state: "removed", removedAt: "x" }] }] };
  const plan = op => planTeamsPatch({ op: "setLaneController", teamId: "p", ...op }, cur);
  assert.equal(plan({ laneId: "w", controller: "one-chat", open: true, close: true }).status, 400);
  assert.equal(plan({ laneId: "w", controller: "classic", open: true }).status, 400);
  assert.equal(plan({ laneId: "bad id", controller: "one-chat", open: true }).status, 400);
  assert.equal(planTeamsPatch({ op: "setLaneController", teamId: "nope", laneId: "w", controller: "one-chat", open: true }, cur).status, 404);
  assert.deepEqual(plan({ laneId: "w", controller: "one-chat", open: true }).noop.lane, null, "already open");
  assert.ok(plan({ laneId: "missing", controller: null, close: true }).noop, "close of a missing lane is a noop");
  const reopen = plan({ laneId: "gone", controller: "one-chat", open: true });
  assert.deepEqual(reopen.extra.lane, { created: false, reopened: true, prev: null });
  assert.deepEqual(reopen.teams[0].lanes[2], { id: "gone", controller: "one-chat" });
  const closed = plan({ laneId: "w", controller: "classic", close: true, removed: true, at: "t" });
  assert.deepEqual(closed.teams[0].lanes[1], { id: "w", controller: "classic", state: "removed", removedAt: "t" });
  assert.equal(closed.teams[0].controller, undefined);
  // Plain setLaneController keeps its old contract: an unknown lane is still a 404.
  assert.equal(plan({ laneId: "missing", controller: "one-chat" }).status, 404);
});
