// idea-3408: the wave opens its own feature-wave lane (lane-scoped one-chat) at create/start and closes it when done.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waveFixture, WAVE_PROJECT } from "../scripts/wave-loop-scenario.mjs";
import { createWave, removeWave, wavePath, waveStatus, WAVE_LANE } from "../server/wave-loop.mjs";
import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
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
  assert.deepEqual(plan({ laneId: "w", controller: "one-chat", open: true }).noop.lane,
    { created: false, reopened: false, prev: "one-chat", adopted: true }, "already open: no write, adopted close token");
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

// --- r1 (rn-f9ce20a358ed) ------------------------------------------------------------------------------------------

test("r1 M2: a lane already one-chat at create is adopted and retired once at wave end", async t => {
  const f = fixture(t, { units: 1 }); // fixture lane is already { controller: "one-chat" }
  const rev = teamsRevision(teamsFile(f));
  await f.create();
  assert.equal(teamsRevision(teamsFile(f)), rev, "noop open writes nothing");
  assert.deepEqual({ adopted: f.wave().laneOpen.adopted, prev: f.wave().laneOpen.prev }, { adopted: true, prev: "one-chat" });
  await okAndStart(f);
  const out = await f.tick();
  assert.equal(out.idle, "wave-done", JSON.stringify(out));
  assert.equal(waveLane(f).controller, "classic");
  assert.equal(waveLane(f).state, "removed");
  assert.ok(f.wave().laneOpen.closedAt);
  assert.equal(runId(f), null);
  const rev2 = teamsRevision(teamsFile(f));
  assert.equal((await f.tick()).idle, "wave-done");
  assert.equal(teamsRevision(teamsFile(f)), rev2, "closed once");
});

test("r1 M1: a failed lane open after the wave-file write is finished by a retry (no WAVE_EXISTS)", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f);
  // Unreadable registry (bad JSON): the open fails after the wave file is written.
  const good = readFileSync(teamsFile(f), "utf8");
  writeFileSync(teamsFile(f), "{ not json");
  await assert.rejects(createWave({ wave: "w1", project: WAVE_PROJECT, lane: WAVE_LANE, base: f.master,
    integrationBranch: f.integration, units: f.unitDefs.slice(0, 1) }, f.opts));
  assert.equal(f.wave().laneOpenPending, true, "half-created wave is marked");
  writeFileSync(teamsFile(f), good);
  await f.create();
  assert.equal(f.wave().laneOpenPending, undefined);
  assert.equal(waveLane(f).controller, "one-chat");
  assert.equal(f.wave().laneOpen.created, true);
  // A started wave is never replaced.
  await okAndStart(f);
  await assert.rejects(f.create(), { code: "WAVE_EXISTS" });
});

test("r1 M3: start refuses while a tick holds the tick lock; the close then lands once", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f);
  await f.create();
  await okAndStart(f);
  let startErr = null;
  f.hooks.afterDispatch = async () => { try { await f.start(); } catch (e) { startErr = e; } };
  const out = await f.tick();
  assert.equal(startErr?.code, "TICK_BUSY", "start overlapping a tick is refused, not interleaved");
  assert.equal(out.idle, "wave-done", JSON.stringify(out));
  assert.equal(waveLane(f).state, "removed");
  assert.ok(f.wave().laneOpen.closedAt);
  // After the close a start reopens with a fresh token, and the next done closes it again.
  await f.start();
  assert.equal(waveLane(f).controller, "one-chat");
  assert.equal(f.wave().laneOpen.closedAt, null);
  assert.equal(f.wave().laneOpen.reopened, true);
});

test("r1 L2: owner removing an unfinished wave closes the auto-opened lane and keeps the file aside", async t => {
  const f = fixture(t, { units: 2 });
  noWaveLane(f);
  await f.create();
  await okAndStart(f);
  f.behavior.set("u1", "fail");
  await f.tick({ maxUnits: 1 });
  assert.equal(waveLane(f).controller, "one-chat");
  const out = await removeWave(WAVE_PROJECT, f.opts);
  assert.equal(out.laneClosed, true);
  assert.equal(waveLane(f).state, "removed");
  assert.equal(waveLane(f).controller, "classic");
  assert.equal(f.wave(), null);
  assert.ok(existsSync(out.kept));
  assert.ok(readdirSync(dirname(wavePath(WAVE_PROJECT, f.opts))).some(n => n.startsWith(WAVE_PROJECT + ".removed-")));
  await assert.rejects(removeWave(WAVE_PROJECT, f.opts), { code: "NO_WAVE" });
  await assert.rejects(removeWave(WAVE_PROJECT, { ...f.opts, env: { VS_AGENT_ID: "a1" } }), { code: "OWNER_ONLY" });
  // A fresh wave can be created after removal.
  await f.create();
  assert.equal(waveLane(f).controller, "one-chat");
});

// --- idea-3418 / idea-3410 (Tier A rn-7735430768e2) ----------------------------------------------------------------

test("idea-3418: a wave whose lane was never opened stops LANE_NOT_OPEN with the start hint; tick never opens it", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f);
  await f.create();
  await okAndStart(f);
  // A wave created + started before idea-3408: no laneOpen token, and the lane is classic.
  const stateFile = join(f.homeDir, "studio-scheduler", "state.json");
  const st0 = JSON.parse(readFileSync(stateFile, "utf8"));
  delete st0.waves[WAVE_PROJECT].laneOpen;
  writeFileSync(stateFile, JSON.stringify(st0));
  await patchTeamsRegistryAsync({ op: "setLaneController", teamId: WAVE_PROJECT, laneId: WAVE_LANE, controller: "classic" },
    f.repo, teamsFile(f));
  const rev = teamsRevision(teamsFile(f));
  const out = await f.tick();
  assert.equal(out.code, "LANE_NOT_OPEN", JSON.stringify(out));
  assert.match(out.hint, /run vs scheduler wave start /);
  assert.equal(f.calls.length, 0);
  assert.equal(teamsRevision(teamsFile(f)), rev, "tick never opens (or closes) the lane");
  assert.equal(waveLane(f).controller, "classic");
  const st = waveStatus(WAVE_PROJECT, f.opts);
  assert.equal(st.lastStop.code, "LANE_NOT_OPEN");
  assert.match(st.lastStop.hint, /vs scheduler wave start/);
  // The hinted fix works: start opens the lane, the next tick runs.
  await f.start();
  assert.equal(waveLane(f).controller, "one-chat");
  assert.equal(waveStatus(WAVE_PROJECT, f.opts).lastStop, null, "a start clears the shown stop");
  assert.equal((await f.tick()).idle, "wave-done");
});

test("idea-3418: an external flip after the lane opened is still CONTROLLER_CHANGED, not LANE_NOT_OPEN", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f);
  await f.create();
  await okAndStart(f);
  await patchTeamsRegistryAsync({ op: "setLaneController", teamId: WAVE_PROJECT, laneId: WAVE_LANE, controller: "classic" },
    f.repo, teamsFile(f), { controllerRun: (action, teamId) => setControllerRun(teamId, action, f.opts) });
  const out = await f.tick();
  assert.equal(out.code, "CONTROLLER_CHANGED");
  assert.match(out.hint, /reopen/);
});

test("idea-3410 M1: createWave holds the tick lock; a wave removed mid-create is never recreated as a stub", async t => {
  const f = fixture(t, { units: 1 });
  noWaveLane(f);
  let removeErr = null;
  const stateFile = join(f.homeDir, "studio-scheduler", "state.json");
  let savedWave = null;
  f.opts.waveHooks = { afterCreateLaneOpen: async () => {
    try { await removeWave(WAVE_PROJECT, f.opts); } catch (e) { removeErr = e; }
    // An unlocked removal moving the wave out of state in this window must not lead to a stub write.
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    savedWave = st.waves[WAVE_PROJECT];
    delete st.waves[WAVE_PROJECT];
    writeFileSync(stateFile, JSON.stringify(st));
  } };
  await assert.rejects(f.create(), { code: "WAVE_CHANGED" });
  assert.equal(removeErr?.code, "TICK_BUSY", "removeWave overlapping a create is refused");
  assert.equal(f.wave(), null, "no stub wave recreated");
  // A tick overlapping a create is refused the same way.
  {
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    st.waves[WAVE_PROJECT] = savedWave;
    writeFileSync(stateFile, JSON.stringify(st));
  }
  let tickOut = null;
  f.opts.waveHooks = { afterCreateLaneOpen: async () => { try { tickOut = await f.tick(); } catch (e) { tickOut = e; } } };
  await f.create();
  assert.equal(tickOut?.skipped, "busy", JSON.stringify(tickOut));
  assert.equal(f.calls.length, 0);
});

test("idea-3410 M2: flip lands but the record fails; the retry restores, not adopts, the classic row at wave end", async t => {
  const f = fixture(t, { units: 1, controller: "classic" });
  f.opts.waveHooks = { afterCreateLaneOpen: () => { throw Object.assign(new Error("record write failed"), { code: "EIO" }); } };
  await assert.rejects(f.create(), { code: "EIO" });
  assert.equal(waveLane(f).controller, "one-chat", "the flip landed");
  assert.deepEqual(f.wave().laneOpenPre, { created: false, reopened: false, prev: "classic", adopted: false });
  delete f.opts.waveHooks;
  await f.create();
  assert.deepEqual({ adopted: f.wave().laneOpen.adopted, prev: f.wave().laneOpen.prev, created: f.wave().laneOpen.created },
    { adopted: false, prev: "classic", created: false }, "our own earlier flip, not an adoption");
  assert.equal(f.wave().laneOpenPre, undefined);
  await okAndStart(f);
  assert.equal((await f.tick()).idle, "wave-done");
  assert.deepEqual(waveLane(f), { id: WAVE_LANE, controller: "classic" }, "pre-wave classic row restored, not retired");
});

test("idea-3410 M2: removeWave in the flip/record window closes from the pre-flip token", async t => {
  const f = fixture(t, { units: 1, controller: "classic" });
  f.opts.waveHooks = { afterCreateLaneOpen: () => { throw new Error("record write failed"); } };
  await assert.rejects(f.create());
  delete f.opts.waveHooks;
  assert.equal(waveLane(f).controller, "one-chat");
  const out = await removeWave(WAVE_PROJECT, f.opts);
  assert.equal(out.laneClosed, true);
  assert.deepEqual(waveLane(f), { id: WAVE_LANE, controller: "classic" });
  const kept = JSON.parse(readFileSync(out.kept, "utf8"));
  assert.ok(kept.laneOpen.closedAt);
  assert.equal(kept.laneOpenPre, undefined);
});

test("idea-3410 M2: start retries a failed record the same way (pending token from create)", async t => {
  const f = fixture(t, { units: 1, controller: "classic" });
  f.opts.waveHooks = { afterCreateLaneOpen: () => { throw new Error("record write failed"); } };
  await assert.rejects(f.create());
  delete f.opts.waveHooks;
  await okAndStart(f);
  assert.deepEqual({ adopted: f.wave().laneOpen.adopted, prev: f.wave().laneOpen.prev }, { adopted: false, prev: "classic" });
  assert.equal((await f.tick()).idle, "wave-done");
  assert.deepEqual(waveLane(f), { id: WAVE_LANE, controller: "classic" });
});

test("idea-3410 L1: wave usage names remove", () => {
  const src = readFileSync(new URL("../cli/vs.mjs", import.meta.url), "utf8");
  assert.match(src, /usage: vs scheduler wave status\|create\|start\|tick\|remove <project>/);
});

test("Stu16 M1: a concurrent one-chat set-lane before the flip is adopted from the locked open, not the unlocked pre token", async t => {
  const f = fixture(t, { units: 1, controller: "classic" });
  f.opts.waveHooks = { beforeLaneFlip: async () => {
    const r = await patchTeamsRegistryAsync({ op: "setLaneController", teamId: WAVE_PROJECT, laneId: WAVE_LANE, controller: "one-chat" },
      f.opts.rootDir, teamsFile(f), { controllerRun: (action, id) => setControllerRun(id, action, { ...f.opts, reason: "owner" }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  } };
  await f.create();
  const open = f.wave().laneOpen;
  assert.equal(open.adopted, true, "the locked open adopted the owner's one-chat lane");
  assert.equal(open.prev, "one-chat", "the close token is the locked result, not the pre token (prev classic)");
  assert.equal(f.wave().laneOpenPre, undefined);
});

test("Stu16 L1: a wave file that vanishes during the close is never recreated as a stub", async t => {
  const f = fixture(t, { units: 1, controller: "classic" });
  await f.create();
  const stateFile = join(f.homeDir, "studio-scheduler", "state.json");
  f.opts.waveHooks = { afterLaneClose: () => {
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    delete st.waves[WAVE_PROJECT];
    writeFileSync(stateFile, JSON.stringify(st));
  } };
  await assert.rejects(removeWave(WAVE_PROJECT, f.opts), { code: "WAVE_CHANGED" });
  assert.equal(f.wave(), null, "no stub written");
  assert.deepEqual(waveLane(f), { id: WAVE_LANE, controller: "classic" }, "the registry close itself landed");
});

test("Stu16 L2: a WAVE_CHANGED record refusal after a successful flip closes the flip before refusing", async t => {
  const f = fixture(t, { units: 1, controller: "classic" });
  const stateFile = join(f.homeDir, "studio-scheduler", "state.json");
  f.opts.waveHooks = { afterCreateLaneOpen: () => {
    const st = JSON.parse(readFileSync(stateFile, "utf8"));
    delete st.waves[WAVE_PROJECT];
    writeFileSync(stateFile, JSON.stringify(st));
  } };
  await assert.rejects(f.create(), { code: "WAVE_CHANGED" });
  assert.deepEqual(waveLane(f), { id: WAVE_LANE, controller: "classic" }, "our flip was undone");
  assert.equal(f.wave(), null);
});
