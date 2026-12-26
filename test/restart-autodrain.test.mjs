// idea-402: restart request auto-drain (a lead whose lane the runner holds no work for is drained by the server, never
// prompted during drain). idea-1407: after the restart finishes (or aborts/fails), every live drained lead — including
// auto-drained leads — gets the wake/close notice so lanes do not sit idle. idea-604: a lane whose only holders have no
// shell listed yet (held until their first probe) does not prompt its lead at once. Temp VIBESQUAD_HOME only; fire() and every vs call are fakes.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  abortRestartRequest,
  autoDrainVerdicts,
  createRestartRequest,
  createRestartRequestLoop,
  dropAsleepLeads,
  formatRequestStatus,
  heldByLead,
  heldListFromHealth,
  liveLeads,
  readRestartRequest,
  liveHolderIds,
  stepRequest,
  UNPROBED_ASK_GRACE_MS,
} from "../server/restart-request.mjs";
import * as slots from "../scripts/suite-lock.mjs";
import { drainedLogRefusal, heldShells, laneHolders } from "../server/restart-coord.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-rad-")); dirs.push(d); return d; };

const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }, { id: "ui" }] }];
const T0 = Date.parse("2026-11-19T10:00:00.000Z");
const MIN = 60_000;
const TIP = "abc1234def";
const ag = (id, lane, role, extra = {}) => ({ id, title: `${id} · t`, status: "idle", cwd: "", labels: { team: "vibesquad", lane, role, ...extra }, createdAt: "2026-11-19T00:00:00Z" });
const OVE = ag("rn-ove", "vibesquad", "lead");
const BUG = ag("rn-bug", "bug-chaser", "lead");
const UI = ag("rn-ui", "ui", "lead");
const W1 = ag("rn-w1", "ui", "worker", { "vs.parent": "rn-ui" });
const NO_HELD = () => ({ ids: [], work: {} });
const SUITE = { "rn-w1": [{ pid: 4242, cmd: "bash tools/run_suite.sh --full" }] };

function logLine(home, agent, text, ms) {
  const dir = path.join(home, "teams", "vibesquad");
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "log.jsonl"), JSON.stringify({ ts: new Date(ms).toISOString(), agent, lane: "x", type: "metric", text: `restart-feedback: ${text}` }) + "\n");
}
function writeResult(home, startMs, rec) {
  const at = new Date(startMs).toISOString();
  writeFileSync(path.join(home, `restart-${at.replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: at, finishedAt: at, dryRun: false, errors: [], ...rec }));
}
function world(home, { lockDir = home, drain = null, agents = [OVE, BUG, UI], held = null, heldList = null, listAgentsWithArchived = undefined } = {}) {
  const w = { now: T0, agents, held, calls: [], fires: 0 };
  w.loop = () => createRestartRequestLoop({
    home, drain, env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: lockDir },
    teams: () => TEAMS,
    now: () => w.now,
    listAgents: async () => w.agents,
    heldList: heldList ?? (async () => w.held),
    ...(listAgentsWithArchived !== undefined ? { listAgentsWithArchived } : {}),
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    fire: async () => { w.fires++; return { ok: true }; },
  });
  w.sends = () => w.calls.filter((c) => c[0] === "send");
  w.logs = () => w.calls.filter((c) => c[0] === "log").map((c) => c[2]);
  return w;
}
const request = (home, extra = {}) => createRestartRequest(home, { tip: TIP, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", now: T0, ...extra });

test("idea-402 / idea-1856: leads whose lanes hold nothing are auto-drained without a prompt, and get no restart-done prompt (log line only)", async () => {
  const home = tmp();
  const w = world(home, { held: NO_HELD() });
  const { id } = request(home);
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "firing", "every lead auto-drained: fires on the first tick");
  assert.equal(w.fires, 1);
  assert.equal(w.sends().length, 0, "no drain ask went out");
  const req = readRestartRequest(home);
  assert.ok(req.asked["rn-bug"].auto && req.asked["rn-bug"].quiet && req.drained["rn-bug"]);
  assert.ok(w.logs().some((t) => /auto-drained 2 lead\(s\), the runner holds no work in their lanes \(no prompt\): bug-chaser rn-bug, ui rn-ui/.test(t)), w.logs().join("\n"));
  assert.match(formatRequestStatus(req, w.now), /bug-chaser lead rn-bug \(rn-bug\): drained .* \(auto: runner holds no work in its lane, not prompted\)/);
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ove"], "idea-1856: never-prompted auto-drained leads get no prompt; only the requester is told");
  assert.doesNotMatch(w.sends()[0][2], /Lift your/);
  assert.ok(w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 0, skipped 2: 2 not asked]`), w.logs().join("\n"));
});

test("idea-402 / idea-1856: an aborted request wakes only the prompted lead (the requester aborted it itself)", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: SUITE } });
  request(home);
  const loop = w.loop();
  await loop.tick();
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ui"], "only the lane holding a suite is asked");
  assert.match(w.sends()[0][2], /rn-w1 \(pid 4242: bash tools\/run_suite\.sh --full\)/, "the ask names the held work");
  abortRestartRequest(home, { by: "rn-ove", reason: "superseded", now: T0 + MIN });
  await loop.tick();
  assert.deepEqual(w.sends().slice(1).map((c) => c[1]), ["rn-ui"], "the abort notice wakes the prompted lead only");
  assert.ok(w.logs().some((t) => /aborted: aborted by rn-ove.*\[woken 1, skipped 1: 1 not asked\]/.test(t)), w.logs().join("\n"));
});

test("idea-402 fail safe: an unreadable held list auto-drains nobody (every lead asked)", async () => {
  for (const heldList of [async () => null, async () => { throw new Error("runner down"); }]) {
    const home = tmp();
    const w = world(home, { heldList });
    request(home);
    assert.equal((await w.loop().tick()).state, "draining");
    assert.deepEqual(w.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ui"]);
    const req = readRestartRequest(home);
    assert.deepEqual(req.drained, {});
    assert.ok(!req.asked["rn-bug"].quiet && !req.asked["rn-bug"].auto);
  }
  const L = [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }];
  const fresh = () => ({ id: "rr-x", tip: TIP, requestedBy: "rn-ove", createdAt: new Date(T0).toISOString(), deadline: new Date(T0 + 30 * MIN).toISOString(), state: "requested" });
  // No verdict for the lead (laneHolders refused: agent list unreadable): asked. (idea-2945: the runner still holds work
  // somewhere; with nothing held at all the request is ready on the holders, see the idea-2945 tests below.)
  const HELD_UI = { byLead: { "rn-ui": [{ agentId: "rn-w1", work: [] }] }, unresolved: [] };
  assert.deepEqual(stepRequest(fresh(), { now: T0, leads: L, held: HELD_UI, verdicts: {} }).map((a) => a.kind), ["ask"]);
  // A verdict without this tick's held list is ignored.
  assert.deepEqual(stepRequest(fresh(), { now: T0, leads: L, held: null, verdicts: { "rn-bug": { ok: true } } }).map((a) => a.kind), ["ask"]);
  assert.deepEqual(stepRequest(fresh(), { now: T0, leads: L, verdicts: { "rn-bug": { ok: true } } }).map((a) => a.kind), ["ask"]);
  // autoDrainVerdicts: no held list or agent list -> null; holders of the lane named; unprobedOnly when no shell is listed.
  assert.equal(autoDrainVerdicts(L, null, [OVE, BUG], TEAMS), null);
  assert.equal(autoDrainVerdicts(L, NO_HELD(), null, TEAMS), null);
  const BW = ag("rn-bw", "bug-chaser", "worker");
  assert.deepEqual(autoDrainVerdicts(L, { ids: ["rn-bw"], work: { "rn-bw": [] } }, [OVE, BUG, BW], TEAMS), { "rn-bug": { ok: false, ids: ["rn-bw"], unprobedOnly: true } });
  assert.deepEqual(autoDrainVerdicts(L, { ids: ["rn-w1"], work: SUITE }, [OVE, BUG, UI, W1], TEAMS), { "rn-bug": { ok: true } }, "another lane's suite does not hold this lead");
  // idea-604: no heldWork map (or no entry for the holder) is "shells unknown", never unprobed: the ask is not held off.
  assert.deepEqual(autoDrainVerdicts(L, { ids: ["rn-bw"], work: null }, [OVE, BUG, BW], TEAMS), { "rn-bug": { ok: false, ids: ["rn-bw"], unprobedOnly: false } });
  assert.deepEqual(autoDrainVerdicts(L, { ids: ["rn-bw"], work: {} }, [OVE, BUG, BW], TEAMS), { "rn-bug": { ok: false, ids: ["rn-bw"], unprobedOnly: false } });
});

test("idea-604: heldShells is the one held reading shared by the restart request and the vs restart deferral", () => {
  assert.equal(heldShells(null), null);
  assert.equal(heldShells({ work: {} }), null, "no id list: unknown");
  assert.deepEqual(heldShells({ ids: [], work: {} }), { shells: [], unprobed: [], unprobedOnly: false });
  assert.deepEqual(heldShells({ ids: ["a"], work: { a: [] } }), { shells: [], unprobed: ["a"], unprobedOnly: true });
  assert.deepEqual(heldShells({ ids: ["a", "b"], work: { a: [], b: [{ pid: 1, cmd: "npm test" }] } }), { shells: ["b"], unprobed: ["a"], unprobedOnly: false });
  assert.deepEqual(heldShells({ ids: ["a"], work: null }), { shells: ["a"], unprobed: [], unprobedOnly: false }, "no work map: held");
  assert.deepEqual(heldShells({ ids: ["a"], work: {} }), { shells: ["a"], unprobed: [], unprobedOnly: false }, "no entry: held");
  assert.deepEqual(heldShells({ ids: ["a"], work: { a: "x" } }), { shells: ["a"], unprobed: [], unprobedOnly: false }, "malformed entry: held");
  assert.deepEqual(heldShells({ ids: ["a", "b"], work: { a: [], b: [] } }, ["b"]), { shells: [], unprobed: ["b"], unprobedOnly: true }, "limited to `of`");
});

test("idea-402: laneHolders is the drainedLogRefusal check as data (one primitive for self-report and auto-drain)", () => {
  const agents = [OVE, BUG, UI, W1];
  assert.deepEqual(laneHolders("rn-ui", { held: { ids: ["rn-w1"], work: SUITE }, agents, teams: TEAMS }), { ids: ["rn-w1"] });
  assert.deepEqual(laneHolders("rn-bug", { held: { ids: ["rn-w1"], work: SUITE }, agents, teams: TEAMS }), { ids: [] });
  assert.ok(laneHolders("rn-ui", { held: null, agents, teams: TEAMS }).refusal);
  assert.ok(laneHolders("rn-ui", { held: { ids: ["rn-w1"], work: {} }, agents: null, teams: TEAMS }).refusal);
  assert.match(drainedLogRefusal("rn-ui", { held: { ids: ["rn-w1"], work: SUITE }, agents, teams: TEAMS }), /still holds background work in your lane: rn-w1 \(pid 4242: bash tools\/run_suite\.sh --full\)\. .*vs stop rn-w1 --background/);
  assert.equal(drainedLogRefusal("rn-bug", { held: { ids: ["rn-w1"], work: SUITE }, agents, teams: TEAMS }), null);
  assert.match(drainedLogRefusal("rn-bug", { held: null, agents, teams: TEAMS }), /could not be read/);
});

test("idea-402: a prompted lead whose work finishes is auto-drained without a turn, and still gets restart-done", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: SUITE } });
  request(home);
  const loop = w.loop();
  await loop.tick();
  w.now = T0 + 5 * MIN;
  assert.equal((await loop.tick()).state, "draining", "the suite still runs");
  w.held = NO_HELD();
  w.now = T0 + 6 * MIN;
  assert.equal((await loop.tick()).state, "firing", "the suite finished: rn-ui is drained by the server");
  const req = readRestartRequest(home);
  assert.ok(req.asked["rn-ui"].auto && !req.asked["rn-ui"].quiet);
  assert.equal(req.readyReason, "holders-drained", "idea-2945 r2 L1: an empty held list is the reason, even with every lead auto-drained");
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  await loop.tick();
  assert.deepEqual(w.sends().slice(1).map((c) => c[1]).sort(), ["rn-ove", "rn-ui"], "restart-done wakes prompted rn-ui (and the requester), not never-prompted rn-bug");
  assert.match(w.sends()[1][2], /^restart-done: .*Lift your background-suite hold/);
});

test("idea-402: auto drains need this tick's held list to fire; an auto-drained lane that gains real shells is asked", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: SUITE } });
  request(home, { deadlineMin: 10 });
  const loop = w.loop();
  await loop.tick(); // rn-bug auto, rn-ui asked
  w.now = T0 + MIN;
  logLine(home, "rn-ui", `drained restart ${TIP}`, w.now);
  w.held = null; // /health stops answering: rn-bug's auto drain is unconfirmed
  assert.equal((await loop.tick()).state, "draining", "no fire on an unconfirmed auto drain");
  assert.equal(w.fires, 0);
  w.held = NO_HELD();
  w.now = T0 + 2 * MIN;
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);

  // The deadline still fires with the held list unknown (existing behavior), saying why.
  const home3 = tmp();
  const w3 = world(home3, { held: NO_HELD() });
  w3.agents = [OVE, BUG, UI, W1];
  w3.held = { ids: ["rn-w1"], work: SUITE };
  request(home3, { deadlineMin: 10 });
  const l3 = w3.loop();
  await l3.tick();
  logLine(home3, "rn-ui", `drained restart ${TIP}`, T0 + MIN);
  w3.held = null;
  w3.now = T0 + 10 * MIN;
  assert.equal((await l3.tick()).state, "firing");
  assert.ok(w3.logs().some((t) => /deadline passed.*auto-drains unconfirmed/.test(t)), w3.logs().join("\n"));

  const home2 = tmp();
  const BW = ag("rn-bw", "bug-chaser", "worker", { "vs.parent": "rn-bug" });
  const w2 = world(home2, { agents: [OVE, BUG, UI, W1, BW], held: { ids: ["rn-w1"], work: SUITE } });
  request(home2);
  const l2 = w2.loop();
  await l2.tick();
  assert.ok(readRestartRequest(home2).drained["rn-bug"]);
  w2.held = { ids: ["rn-w1", "rn-bw"], work: { ...SUITE, "rn-bw": [{ pid: 77, cmd: "npm run build" }] } };
  w2.now = T0 + MIN;
  await l2.tick();
  const req = readRestartRequest(home2);
  assert.ok(!req.drained["rn-bug"] && !req.asked["rn-bug"].quiet, "auto drain withdrawn, lead prompted");
  assert.match(w2.sends().find((c) => c[1] === "rn-bug")[2], /rn-bw \(pid 77: npm run build\)/);
  assert.ok(req.events.some((e) => /auto-drain withdrawn, the runner holds rn-bw/.test(e.text)));
});

test("idea-604: a lane whose only holder has no shell listed yet is not asked at once; a clean first probe auto-drains it", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: { "rn-w1": [] } } });
  request(home);
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "draining", "rn-ui pending, not asked, not drained");
  assert.equal(w.sends().length, 0);
  let req = readRestartRequest(home);
  assert.ok(req.asked["rn-ui"].holdoff && !req.drained["rn-ui"]);
  assert.match(formatRequestStatus(req, w.now), /ui lead rn-ui \(rn-ui\): NOT drained \(ask held since .*first probe\)/);
  w.held = NO_HELD(); // the probe came back clean
  w.now = T0 + 15_000;
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.sends().length, 0, "nobody took a turn");
  req = readRestartRequest(home);
  assert.ok(req.asked["rn-ui"].auto && req.asked["rn-ui"].quiet && !req.asked["rn-ui"].holdoff);

  // Still unprobed past the grace: asked (the runner may hold a suite started in the turn that just ended).
  const home2 = tmp();
  const w2 = world(home2, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: { "rn-w1": [] } } });
  request(home2);
  const l2 = w2.loop();
  await l2.tick();
  w2.now = T0 + UNPROBED_ASK_GRACE_MS - 15_000;
  await l2.tick();
  assert.equal(w2.sends().length, 0, "inside the grace");
  w2.now = T0 + UNPROBED_ASK_GRACE_MS;
  await l2.tick();
  assert.deepEqual(w2.sends().map((c) => c[1]), ["rn-ui"]);
  assert.ok(!readRestartRequest(home2).asked["rn-ui"].quiet);
  w2.held = { ids: ["rn-w1"], work: SUITE }; // the probe then finds a real suite: still pending, named
  w2.now += 15_000;
  assert.equal((await l2.tick()).state, "draining");
  assert.match(formatRequestStatus(readRestartRequest(home2), w2.now), /NOT drained; runner holds rn-w1 \(pid 4242/);
  assert.equal(w2.sends().length, 1, "asked once");

  // A held-off lead that logs its own drain gets the close notice (it took a turn on it).
  const home3 = tmp();
  const w3 = world(home3, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: { "rn-w1": [] } } });
  request(home3);
  const l3 = w3.loop();
  await l3.tick();
  w3.now = T0 + 10_000;
  logLine(home3, "rn-ui", `drained restart ${TIP}`, w3.now);
  w3.held = NO_HELD();
  assert.equal((await l3.tick()).state, "firing");
  writeResult(home3, w3.now, { ok: true });
  w3.now += MIN;
  await l3.tick();
  assert.deepEqual(w3.sends().map((c) => c[1]).sort(), ["rn-ove", "rn-ui"], "restart-done wakes the self-drained lead (and the requester), not never-prompted rn-bug; no ask");
});

// Bug36 M1: a held shell whose owner is in no agent list (spawned since the list, or the archived list failed) is of unknown
// lane. laneHolders would read it as nobody's, so every lead (its own lane's included) would be auto-drained and the
// request fire at once. Fail closed: no verdicts, every lead asked.
test("Bug36 M1: a held id missing from the agent list auto-drains nobody", async () => {
  const NEW = ag("rn-new", "ui", "worker");
  const SHELL = { "rn-new": [{ pid: 777, cmd: "npm test" }] };
  assert.equal(autoDrainVerdicts([{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }], { ids: ["rn-new"], work: SHELL }, [OVE, BUG, UI], TEAMS), null);
  for (const listAgentsWithArchived of [null, async () => { throw new Error("runner busy"); }, async () => [OVE, BUG, UI]]) {
    const home = tmp();
    const w = world(home, { held: { ids: ["rn-new"], work: SHELL }, listAgentsWithArchived });
    request(home);
    const r = await w.loop().tick();
    assert.equal(r.state, "draining", String(listAgentsWithArchived));
    assert.equal(w.fires, 0, "nothing fired");
    const req = readRestartRequest(home);
    assert.deepEqual(req.drained, {}, "nobody auto-drained");
    assert.deepEqual(w.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ui"], "every lead asked");
  }
  // The archived list resolves the holder: verdicts apply again (only its own lane's lead is asked).
  const home = tmp();
  const w = world(home, { held: { ids: ["rn-new"], work: SHELL }, listAgentsWithArchived: async () => [OVE, BUG, UI, { ...NEW, archivedAt: null }] });
  request(home);
  await w.loop().tick();
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ui"]);
  assert.ok(readRestartRequest(home).asked["rn-bug"].auto);
});

// Bug36 L1: an auto drain stands only on THIS tick's ok verdict for that lead, not on "some verdicts exist".
test("Bug36 L1: an auto-drained lead without an ok verdict this tick keeps the request from firing", () => {
  const L = [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }];
  const at = new Date(T0).toISOString();
  const autoReq = () => ({ id: "rr-x", tip: TIP, requestedBy: "rn-ove", createdAt: at, deadline: new Date(T0 + 30 * MIN).toISOString(), state: "draining", drainingAt: at,
    asked: { "rn-bug": { team: "vibesquad", lane: "bug-chaser", title: null, askedAt: at, quiet: true, auto: at } }, drained: { "rn-bug": at }, gone: {} });
  // idea-2945: the runner holds rn-c this tick (a held list with nothing in it is ready on the holders alone).
  const HELD = { byLead: { "rn-bug": [{ agentId: "rn-c", work: [] }] }, unresolved: [] };
  const step = (verdicts, held = HELD) => { const req = autoReq(); const actions = stepRequest(req, { now: T0 + MIN, leads: L, held, verdicts }); return { req, actions }; };
  for (const verdicts of [{ "rn-bug": { ok: false, ids: ["rn-c"], unprobedOnly: true } }, {}, { "rn-other": { ok: true } }]) {
    const { req, actions } = step(verdicts);
    assert.equal(req.state, "draining", JSON.stringify(verdicts));
    assert.ok(!actions.some((a) => a.kind === "fire"), JSON.stringify(verdicts));
  }
  assert.notEqual(step({ "rn-bug": { ok: true } }, { byLead: {}, unresolved: [] }).req.state, "draining", "an ok verdict this tick lets it go on");
});

// Bug36 L2: the loop's /health reader rejects what restart-runtime healthHeldTruth rejects.
test("Bug36 L2: heldListFromHealth rejects a held count the ids do not match", () => {
  assert.equal(heldListFromHealth({ held: 2, heldAgents: [] }), null, "count without ids: unknown, never clean");
  assert.equal(heldListFromHealth({ held: 1, heldAgents: ["a", "b"] }), null);
  assert.equal(heldListFromHealth({ running: 0 }), null, "no held list");
  assert.equal(heldListFromHealth(null), null);
  assert.deepEqual(heldListFromHealth({ held: 1, heldAgents: ["a"], heldWork: { a: [] } }), { ids: ["a"], work: { a: [] } });
  assert.deepEqual(heldListFromHealth({ heldAgents: ["a"] }), { ids: ["a"], work: null }, "no held count: ids stand, unreported heldWork stays null");
  assert.deepEqual(heldListFromHealth({ held: 0, heldAgents: [], heldWork: [] }), { ids: [], work: null }, "a non-object heldWork is unreported");
});

test("idea-674 x idea-402/604: a queued request gets no auto-drain, no hold-off and no ask before windowAt; both act from the window on", async () => {
  const home = tmp();
  // rn-bug's lane holds nothing (would auto-drain), rn-ui's only holder is unprobed (would get a 60s ask hold-off).
  const w = world(home, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: { "rn-w1": [] } } });
  let listed = 0;
  let heldReads = 0;
  const loop = createRestartRequestLoop({
    home, teams: () => TEAMS, now: () => w.now,
    listAgents: async () => { listed++; return w.agents; },
    heldList: async () => { heldReads++; return w.held; },
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    fire: async () => { w.fires++; return { ok: true }; },
  });
  const q = request(home, { window: true });
  assert.equal(q.state, "queued");
  const win = Date.parse(q.windowAt);
  assert.equal(q.windowAt, "2026-11-19T13:00:00.000Z");
  for (const t of [T0, T0 + 30 * MIN, win - 1]) {
    w.now = t;
    assert.equal((await loop.tick()).state, "queued");
  }
  let req = readRestartRequest(home);
  assert.deepEqual([req.asked, req.drained], [{}, {}], "no auto-drain and no held-off ask recorded before the window");
  assert.equal(req.held, null, "no held list kept while queued");
  assert.deepEqual([w.calls.length, w.fires, listed, heldReads], [0, 0, 0, 0], "no ask, log, fire, agent list or held list before windowAt");
  w.now = win;
  assert.equal((await loop.tick()).state, "draining");
  req = readRestartRequest(home);
  assert.ok(req.asked["rn-bug"].auto && req.asked["rn-bug"].quiet && req.drained["rn-bug"], "402 auto-drain acts at the window");
  assert.ok(req.asked["rn-ui"].holdoff && !req.drained["rn-ui"], "604 hold-off starts at the window");
  assert.equal(w.sends().length, 0, "neither is prompted");
  assert.ok(w.logs().some((t) => /window 2026-11-19T13:00:00\.000Z open: draining for abc1234def/.test(t)), w.logs().join("\n"));
  w.held = { ids: [], work: {} };
  w.now = win + MIN;
  assert.equal((await loop.tick()).state, "firing", "a clean first probe auto-drains rn-ui: fires without one ask");
  assert.equal(w.sends().length, 0);
});

test("idea-2626: foreground full suite blocks auto-ready machine-wide, then fires once on release", async () => {
  const home = tmp(), lockDir = tmp(), paths = slots.suitePaths(lockDir);
  const w = world(home, { lockDir, held: NO_HELD() });
  const slot = slots.tryAcquireSlot(paths, { full: true, agentId: "rn-outside" });
  request(home, { scope: "team" });
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "draining");
  assert.match(formatRequestStatus(readRestartRequest(home)), new RegExp(`full suite.*pid ${slot.pid}.*rn-outside`, "i"));
  w.now += 1000;
  await loop.tick();
  assert.equal(w.logs().filter((l) => /full suite/i.test(l)).length, 1);
  assert.equal(w.fires, 0);
  slots.finishSlot(paths, slot);
  assert.equal((await loop.tick()).state, "firing");
  await loop.tick();
  assert.equal(w.fires, 1);
  assert.equal(readRestartRequest(home).suite, undefined);
});

test("idea-2626: deadline aborts and clears the drain without firing or touching the live lock", async () => {
  const home = tmp(), paths = slots.suitePaths(home), cleared = [];
  const w = world(home, { held: NO_HELD(), drain: { set() {}, clear(id) { cleared.push(id); } } });
  const slot = slots.tryAcquireSlot(paths, { full: true });
  const { id } = request(home, { deadlineMin: 1 });
  const loop = w.loop();
  await loop.tick();
  w.now += MIN;
  assert.equal((await loop.tick()).state, "aborted");
  assert.match(readRestartRequest(home).abortReason, /deadline.*full suite.*pid/i);
  assert.deepEqual(cleared, [id]);
  assert.equal(w.fires, 0);
  assert.equal(slots.slotHolder(paths).pid, slot.pid);
  assert.equal(slots.readLast(paths), null);
});

test("idea-2626: FIFO waiter, targeted, dead and stale locks do not block or get reaped by restart", async () => {
  for (const kind of ["waiter", "targeted", "dead", "stale"]) {
    const home = tmp(), paths = slots.suitePaths(home);
    const w = world(home, { held: NO_HELD() });
    if (kind === "waiter") {
      writeFileSync(paths.queue, JSON.stringify({ op: "join", id: "w", pid: process.pid, at: Date.now() }) + "\n");
    } else {
      slots.tryAcquireSlot(paths, { full: kind !== "targeted", pid: kind === "dead" ? 2147483647 : process.pid });
      if (kind === "stale") utimesSync(paths.lock, new Date(T0), new Date(T0 - slots.SUITE_STALE_MS));
    }
    const before = slots.slotHolder(paths);
    request(home);
    assert.equal((await w.loop().tick()).state, "firing", kind);
    assert.deepEqual(slots.slotHolder(paths), before);
    assert.equal(slots.readLast(paths), null);
  }
});

test("idea-2626: a dead primary cannot mask a live full suite in the legacy directory", () => {
  const paths = slots.suitePaths(tmp(), { legacyDir: tmp() });
  writeFileSync(paths.lock, JSON.stringify({ full: true, pid: 101 }));
  writeFileSync(paths.legacyLock, JSON.stringify({ full: true, pid: 102 }));
  assert.equal(slots.liveFullSuite({ paths, alive: (pid) => pid === 102 }).pid, 102);
});

test("idea-2546: normal requests fold during a fixed cooldown measured from finishedAt", async () => {
  const home = tmp(), holds = [];
  const w = world(home, { held: NO_HELD(), drain: { set(req) { holds.push(req.id); }, clear() {} } });
  const loop = w.loop();
  assert.equal(request(home).state, "requested");
  assert.equal((await loop.tick()).state, "firing", "first drain fires immediately");
  const finishedAt = T0 + 4 * MIN;
  const due = finishedAt + 15 * MIN;
  writeResult(home, T0, { ok: true, finishedAt: new Date(finishedAt).toISOString() });
  w.now = finishedAt + 3 * MIN;
  assert.equal((await loop.tick()).state, "done");

  const first = request(home, { now: w.now, tip: "second" });
  assert.equal(first.state, "queued");
  assert.equal(first.cooldownUntil, new Date(due).toISOString());
  assert.equal(first.requestedAt, undefined);
  const folded = request(home, { now: due - 1, tip: "third", needs: "runner-restart" });
  assert.equal(folded.id, first.id);
  assert.equal(folded.cooldownUntil, first.cooldownUntil);
  assert.equal(folded.state, "queued");
  assert.equal(folded.needs, "server-restart,runner-restart");
  assert.deepEqual(folded.tips, ["second", "third"]);
  const before = [w.calls.length, w.fires, holds.length];
  w.now = due - 1;
  const newLoop = w.loop();
  assert.equal((await newLoop.tick()).state, "queued");
  assert.deepEqual([w.calls.length, w.fires, holds.length], before);

  w.now = due;
  assert.equal((await newLoop.tick()).state, "firing");
  assert.equal(w.fires, 2);
  const active = readRestartRequest(home);
  assert.equal(active.requestedAt, new Date(due).toISOString());
  assert.equal(active.deadline, new Date(due + 30 * MIN).toISOString());
});

test("idea-2546: after a success, --window stays opt-in and a request at the cooldown boundary starts immediately", async () => {
  const home = tmp();
  const w = world(home, { held: NO_HELD() });
  const loop = w.loop();
  request(home);
  await loop.tick();
  writeResult(home, T0, { ok: true });
  assert.equal((await loop.tick()).state, "done");
  const windowed = request(home, { window: true, windows: ["10:45"], now: T0 + MIN });
  assert.equal(windowed.state, "queued");
  assert.equal(windowed.windowAt, "2026-11-19T10:45:00.000Z");
  assert.equal(windowed.cooldownUntil, undefined);
  abortRestartRequest(home, { now: T0 + 2 * MIN });
  const stillCooling = request(home, { now: T0 + 14 * MIN });
  assert.equal(stillCooling.cooldownUntil, new Date(T0 + 15 * MIN).toISOString(), "an abort does not erase the last success");
  abortRestartRequest(home, { now: T0 + 14 * MIN });
  assert.equal(request(home, { now: T0 + 15 * MIN }).state, "requested");
});

test("idea-2546: a chained request waits through the cooldown and a full suite, then establishes its own cooldown", async () => {
  const home = tmp(), paths = slots.suitePaths(home);
  const w = world(home, { held: NO_HELD() });
  const loop = w.loop();
  request(home);
  assert.equal((await loop.tick()).state, "firing");
  const next = request(home, { tip: "second", now: T0 + MIN });
  assert.equal(next.state, "chained");
  w.now = T0 + 2 * MIN;
  writeResult(home, T0, { ok: true, finishedAt: new Date(w.now).toISOString() });
  assert.equal((await loop.tick()).state, "queued");
  const cooldown = T0 + 17 * MIN;
  assert.equal(readRestartRequest(home).cooldownUntil, new Date(cooldown).toISOString());
  assert.equal(request(home, { tip: "third", needs: "runner-restart", now: T0 + 3 * MIN }).id, next.id);

  const slot = slots.tryAcquireSlot(paths, { full: true });
  assert.ok(slot);
  w.now = cooldown;
  assert.equal((await loop.tick()).state, "draining");
  assert.match(formatRequestStatus(readRestartRequest(home), w.now), /waiting for .*full suite/i);
  assert.equal(w.fires, 1);
  const folded = request(home, { tip: "fourth", needs: "frontend-reload", now: w.now });
  assert.equal(folded.id, next.id, "new work can still fold into the activated drain");
  assert.equal(folded.needs, "server-restart,runner-restart,frontend-reload");
  slots.finishSlot(paths, slot);
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 2);
  assert.equal((await loop.tick()).state, "firing");

  w.now += 3 * MIN;
  writeResult(home, cooldown, { ok: true, finishedAt: new Date(w.now).toISOString() });
  assert.equal((await loop.tick()).state, "done");
  assert.equal(request(home, { now: w.now }).cooldownUntil, new Date(w.now + 15 * MIN).toISOString());
});

test("idea-2546: a failed restart finishes without starting a cooldown", async () => {
  const home = tmp();
  const w = world(home, { held: NO_HELD() });
  const loop = w.loop();
  request(home);
  assert.equal((await loop.tick()).state, "firing");
  w.now = T0 + MIN;
  writeResult(home, T0, { ok: false, finishedAt: new Date(w.now).toISOString(), errors: ["failed to start server"] });
  assert.equal((await loop.tick()).state, "aborted");
  assert.equal(request(home, { now: w.now }).state, "requested");
});

test("idea-2546: an urgent request folded into a chain bypasses cooldown and waits for the full suite", async () => {
  const home = tmp(), paths = slots.suitePaths(home);
  const w = world(home, { held: NO_HELD() });
  const loop = w.loop();
  request(home);
  assert.equal((await loop.tick()).state, "firing");
  const next = request(home, { tip: "second", now: T0 + MIN });
  assert.equal(request(home, { tip: "urgent", urgent: true, now: T0 + MIN }).id, next.id);
  assert.equal(request(home, { tip: "latest", now: T0 + MIN }).id, next.id);
  const slot = slots.tryAcquireSlot(paths, { full: true });
  assert.ok(slot);
  w.now = T0 + 2 * MIN;
  writeResult(home, T0, { ok: true, finishedAt: new Date(w.now).toISOString() });
  assert.equal((await loop.tick()).state, "requested");
  assert.equal((await loop.tick()).state, "draining");
  assert.equal(w.fires, 1);
  slots.finishSlot(paths, slot);
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 2);
});

// ---- idea-2945: readiness follows the actual holders, not idle leads ----

test("idea-2945: a busy holder blocks, then the request fires on the tick its work drains (no 'drained' log from the lead)", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: SUITE } });
  request(home);
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "draining");
  assert.equal(w.fires, 0, "held work blocks");
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ui"], "only the holder's lead is asked");
  w.now += MIN;
  assert.equal((await loop.tick()).state, "draining", "still held: still blocks");
  assert.equal(w.fires, 0);
  w.held = NO_HELD();
  w.now += 15_000;
  assert.equal((await loop.tick()).state, "firing", "the holder drained: fires at once, long before the deadline");
  assert.equal(w.fires, 1);
});

test("idea-2945: an idle lead that never logs 'drained' does not block once the runner holds nothing (requester's own work not waited on)", async () => {
  // The requester is a ui worker holding its own shell: vs restart never waits on it (idea-695), so the ui lead holds nothing.
  const REQ = ag("rn-req", "ui", "worker", { "vs.parent": "rn-ui" });
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, REQ], held: { ids: ["rn-req"], work: { "rn-req": [{ pid: 9, cmd: "npm test -- x" }] } } });
  request(home, { requestedBy: "rn-req" });
  const r = await w.loop().tick();
  assert.equal(r.state, "firing", "fired on the first tick: no idle lead waited on");
  assert.equal(w.fires, 1);
  const req = readRestartRequest(home);
  assert.equal(req.readyReason, "holders-drained");
  assert.ok(!req.drained["rn-ui"], "the ui lead never drained and was not needed");
  assert.ok(req.events.some((e) => /ready: the runner holds no live background work; not waiting on 1 idle lead\(s\): ui lead rn-ui/.test(e.text)), JSON.stringify(req.events));
  assert.ok(w.logs().some((t) => /ready: the runner holds no live background work \(1 lead\(s\) not drained hold nothing\)/.test(t)), w.logs().join("\n"));
});

test("idea-2945: stepRequest: a prompted lead without a drain or verdict is not waited on when nothing is held; unknown held list still waits", () => {
  const L = [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }];
  const at = new Date(T0).toISOString();
  const prompted = () => ({ id: "rr-x", tip: TIP, requestedBy: "rn-ove", createdAt: at, deadline: new Date(T0 + 30 * MIN).toISOString(), state: "draining", drainingAt: at,
    asked: { "rn-bug": { team: "vibesquad", lane: "bug-chaser", title: null, askedAt: at, promptedAt: at } }, drained: {}, gone: {} });
  // Nothing held (verdicts failed to compute: null): ready on the holders.
  let req = prompted();
  let kinds = stepRequest(req, { now: T0 + MIN, leads: L, held: { byLead: {}, unresolved: [], gone: [] }, verdicts: null }).map((a) => a.kind);
  assert.equal(req.readyReason, "holders-drained");
  assert.ok(kinds.includes("fire"), kinds.join());
  // An archived/exited owner's shell holds nothing (idea-475).
  req = prompted();
  stepRequest(req, { now: T0 + MIN, leads: L, held: { byLead: {}, unresolved: [], gone: [{ agentId: "rn-dead", work: [], reason: "owner archived" }] }, verdicts: null });
  assert.equal(req.state, "firing");
  // Unknown held list (null, or not read this tick): the lead rule stands until the deadline (fail closed).
  for (const held of [null, undefined]) {
    req = prompted();
    kinds = stepRequest(req, { now: T0 + MIN, leads: L, held, verdicts: null }).map((a) => a.kind);
    assert.equal(req.state, "draining", String(held));
    assert.ok(!kinds.includes("fire"));
  }
  // No lead list this tick (runner agent list failed): never ready on the holders.
  req = prompted();
  stepRequest(req, { now: T0 + MIN, leads: null, held: { byLead: {}, unresolved: [] }, verdicts: null });
  assert.equal(req.state, "draining");
  // An unresolved holder (no owner record / no lane) is held: blocks.
  req = prompted();
  stepRequest(req, { now: T0 + MIN, leads: L, held: { byLead: {}, unresolved: [{ agentId: "rn-x", work: [], reason: "not in the runner's agent list" }] }, verdicts: null });
  assert.equal(req.state, "draining");
  // A live full suite still blocks (idea-2626), with no holders at all.
  req = prompted();
  stepRequest(req, { now: T0 + MIN, leads: L, held: { byLead: {}, unresolved: [] }, verdicts: null, suite: { pid: 1, startedAt: at, agentId: "rn-s" } });
  assert.equal(req.state, "draining");
});

test("idea-2945 r2 M1: a known live holder blocks the all-drained path too (unowned holder, zero or drained leads) until the deadline", () => {
  const at = new Date(T0).toISOString();
  const base = (asked = {}, drained = {}) => ({ id: "rr-m1", tip: TIP, requestedBy: "rn-ove", createdAt: at, deadline: new Date(T0 + 30 * MIN).toISOString(), state: "draining", drainingAt: at, asked, drained, gone: {} });
  const unowned = { byLead: {}, unresolved: [{ agentId: "rn-x", work: [{ pid: 7, cmd: "bash tools/run_suite.sh" }], reason: "not in the runner's agent list" }], gone: [] };
  // Zero live leads, one unowned holder (the reviewer's case): was state=firing via all-drained.
  let req = base();
  let kinds = stepRequest(req, { now: T0 + MIN, leads: [], held: unowned, verdicts: {} }).map((a) => a.kind);
  assert.equal(req.state, "draining");
  assert.ok(!kinds.includes("fire"), kinds.join());
  // Every asked lead self-reported 'drained', but a holder under a live lead is still on this tick's list: waits.
  const L = [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }];
  req = base({ "rn-bug": { team: "vibesquad", lane: "bug-chaser", title: null, askedAt: at, promptedAt: at } }, { "rn-bug": at });
  stepRequest(req, { now: T0 + MIN, leads: L, held: { byLead: { "rn-bug": [{ agentId: "rn-w1", work: [] }] }, unresolved: [], gone: [] }, verdicts: { "rn-bug": { ok: false, ids: ["rn-w1"] } } });
  assert.equal(req.state, "draining");
  // No lead list this tick but a known held list: the holder still blocks the lead rule.
  req = base();
  stepRequest(req, { now: T0 + MIN, leads: null, held: unowned, verdicts: null });
  assert.equal(req.state, "draining");
  // The deadline still fires, naming the holder.
  req = base();
  stepRequest(req, { now: T0 + 31 * MIN, leads: [], held: unowned, verdicts: {} });
  assert.equal(req.state, "firing");
  assert.equal(req.readyReason, "deadline");
  assert.ok(req.events.some((e) => /deadline passed; not drained: none; live holder\(s\): rn-x/.test(e.text)), JSON.stringify(req.events));
  // The requester's own shell never blocks (idea-695): zero leads, only it held -> ready on the holders.
  req = base();
  stepRequest(req, { now: T0 + MIN, leads: [], held: { byLead: {}, unresolved: [{ agentId: "rn-ove", work: [], reason: "x" }], gone: [] }, verdicts: {} });
  assert.equal(req.readyReason, "holders-drained");
});

test("idea-2945: liveHolderIds: byLead + unresolved, requester and duplicates dropped, null when unknown", () => {
  assert.equal(liveHolderIds(null), null);
  assert.equal(liveHolderIds({}), null);
  assert.deepEqual(liveHolderIds({ byLead: {}, unresolved: [] }), []);
  assert.deepEqual(liveHolderIds({ byLead: { a: [{ agentId: "rn-1" }, { agentId: "rn-req" }], b: [{ agentId: "rn-1" }] }, unresolved: [{ agentId: "rn-2" }], gone: [{ agentId: "rn-3" }] }, "rn-req"), ["rn-1", "rn-2"]);
});

// ---- w38-autodrain-held-bug: active running turns & former-lead runs count as held work ----

test("w38-autodrain-held-bug Case 1: non-requester lane with a running worker is held and NOT auto-drained when /health heldAgents is empty", async () => {
  const home = tmp();
  const BW_RUN = { ...ag("rn-bw", "bug-chaser", "worker", { "vs.parent": "rn-bug" }), status: "running" };
  const w = world(home, { agents: [OVE, BUG, UI, BW_RUN], held: NO_HELD() });
  request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "draining", "running worker in non-requester lane blocks firing");
  assert.equal(w.fires, 0);
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-bug"], "only the lane with the running worker is asked");
  assert.match(w.sends()[0][2], /rn-bw \(active turn \(running\)\)/, "drain ask names the running worker");

  const req = readRestartRequest(home);
  assert.equal(req.asked["rn-bug"].auto, undefined, "bug-chaser lead must NOT be auto-drained");
  assert.equal(req.drained["rn-bug"], undefined);
  assert.equal(req.asked["rn-bug"].wasActive, true);
  assert.ok(req.asked["rn-ui"].auto && req.asked["rn-ui"].quiet && req.drained["rn-ui"], "genuinely idle ui lane still auto-drains quietly");
  assert.deepEqual(req.held.byLead["rn-bug"], [{ agentId: "rn-bw", work: [{ cmd: "active turn (running)" }] }]);

  // Once the worker finishes its turn, bug-chaser drains and the restart fires.
  w.agents = [OVE, BUG, UI, { ...BW_RUN, status: "idle" }];
  w.now += MIN;
  assert.equal((await loop.tick()).state, "firing", "fires once the running worker becomes idle");
  assert.equal(w.fires, 1);
  assert.deepEqual(readRestartRequest(home).held.byLead, {});
});

test("w38-autodrain-held-bug Case 1b: non-requester lead mid-turn is held and NOT auto-drained; requester's own running turn does not block", async () => {
  const home = tmp();
  const BUG_RUN = { ...BUG, status: "running" };
  const w = world(home, { agents: [OVE, BUG_RUN, UI], held: NO_HELD() });
  request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "draining", "mid-turn non-requester lead blocks firing");
  assert.equal(w.fires, 0);
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-bug"], "mid-turn lead is asked, idle ui is auto-drained");
  const req = readRestartRequest(home);
  assert.equal(req.asked["rn-bug"].auto, undefined);
  assert.equal(req.drained["rn-bug"], undefined);
  assert.deepEqual(req.held.byLead["rn-bug"], [{ agentId: "rn-bug", work: [{ cmd: "active turn (running)" }] }]);
  assert.ok(req.asked["rn-ui"].auto && req.asked["rn-ui"].quiet);

  // Raw inflight > 0 and queued turns also count in heldByLead / autoDrainVerdicts.
  const rawInflight = { id: "rn-bug", status: "idle", inflight: 1, meta: { team: "vibesquad", lane: "bug-chaser", role: "lead" } };
  const queuedUi = { ...UI, status: "idle", queued: { ahead: 0 } };
  const v = autoDrainVerdicts(
    [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }, { leadId: "rn-ui", team: "vibesquad", lane: "ui" }],
    NO_HELD(),
    [OVE, rawInflight, queuedUi],
    TEAMS,
  );
  assert.deepEqual(v["rn-bug"], { ok: false, ids: ["rn-bug"], unprobedOnly: false });
  assert.deepEqual(v["rn-ui"], { ok: false, ids: ["rn-ui"], unprobedOnly: false });

  // Requester's own active turn does NOT block when all non-requester lanes are genuinely idle.
  const home2 = tmp();
  const OVE_RUN = { ...OVE, status: "running" };
  const w2 = world(home2, { agents: [OVE_RUN, BUG, UI], held: NO_HELD() });
  request(home2);
  assert.equal((await w2.loop().tick()).state, "firing", "requester's own running turn does not block idle non-requester lanes");
  assert.equal(w2.sends().length, 0);
});

test("w38-autodrain-held-bug Case 2: still-running role=former-lead counts as held work for its lane and blocks auto-drain", async () => {
  const EFI_TEAMS = [
    ...TEAMS,
    { id: "efi", name: "EFI", hub: "efi", lanes: [{ id: "efi" }] },
  ];
  const EFI_LEAD = { id: "rn-efi-new", title: "★ Rif8 · t", status: "idle", cwd: "", labels: { team: "efi", lane: "efi", role: "lead" }, createdAt: "2026-11-19T01:00:00Z" };
  const EFI_FORMER_RUN = { id: "rn-efi-old", title: "(old) Rif7 · t", status: "running", cwd: "", labels: { team: "efi", lane: "efi", role: "former-lead" }, createdAt: "2026-11-19T00:00:00Z" };

  const home = tmp();
  const w = { now: T0, agents: [OVE, UI, EFI_LEAD, EFI_FORMER_RUN], held: NO_HELD(), calls: [], fires: 0 };
  const loop = createRestartRequestLoop({
    home,
    teams: () => EFI_TEAMS,
    now: () => w.now,
    listAgents: async () => w.agents,
    heldList: async () => w.held,
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    fire: async () => { w.fires++; return { ok: true }; },
  });
  const sends = () => w.calls.filter((c) => c[0] === "send");
  request(home);

  assert.equal((await loop.tick()).state, "draining", "running former-lead blocks auto-drain and firing");
  assert.equal(w.fires, 0);
  assert.deepEqual(sends().map((c) => c[1]), ["rn-efi-new"], "current live lead of efi/efi is asked");
  assert.match(sends()[0][2], /rn-efi-old \(active turn \(former-lead, running\)\)/);

  const req = readRestartRequest(home);
  assert.equal(req.asked["rn-efi-new"].auto, undefined, "efi/efi must NOT be auto-drained while former-lead runs");
  assert.equal(req.drained["rn-efi-new"], undefined);
  assert.equal(req.asked["rn-efi-new"].wasActive, true, "liveLeads marks lane active for running former-lead");
  assert.deepEqual(req.held.byLead["rn-efi-new"], [{ agentId: "rn-efi-old", work: [{ cmd: "active turn (former-lead, running)" }] }]);
  assert.ok(req.asked["rn-ui"].auto && req.asked["rn-ui"].quiet, "genuinely idle ui lane still auto-drains");

  // dropAsleepLeads also keeps an asleep Squad's lead when a former-lead is still running.
  const leadsNow = liveLeads(w.agents, EFI_TEAMS);
  assert.equal(leadsNow.find((l) => l.leadId === "rn-efi-new")?.active, true);
  assert.equal(leadsNow.some((l) => l.leadId === "rn-efi-old"), false, "former-lead is not itself a live lead candidate");
  assert.ok(dropAsleepLeads(leadsNow, w.agents, EFI_TEAMS, new Set(["efi"]), req.held).some((l) => l.leadId === "rn-efi-new"));

  // Once the former-lead finishes its turn, efi/efi drains and the restart fires.
  w.agents = [OVE, UI, EFI_LEAD, { ...EFI_FORMER_RUN, status: "idle" }];
  w.now += MIN;
  assert.equal((await loop.tick()).state, "firing", "idle former-lead no longer blocks");
  assert.equal(w.fires, 1);

  // An idle or archived former-lead in a genuinely idle lane auto-drains cleanly on tick 1.
  const home2 = tmp();
  const EFI_FORMER_IDLE = { ...EFI_FORMER_RUN, status: "idle" };
  const EFI_FORMER_ARCH = { ...EFI_FORMER_RUN, id: "rn-efi-arch", archivedAt: "2026-11-19T02:00:00Z" };
  const w2 = { now: T0, agents: [OVE, UI, EFI_LEAD, EFI_FORMER_IDLE, EFI_FORMER_ARCH], held: NO_HELD(), calls: [], fires: 0 };
  const loop2 = createRestartRequestLoop({
    home: home2,
    teams: () => EFI_TEAMS,
    now: () => w2.now,
    listAgents: async () => w2.agents,
    heldList: async () => w2.held,
    runVs: async (args) => { w2.calls.push(args); return { ok: true }; },
    fire: async () => { w2.fires++; return { ok: true }; },
  });
  request(home2);
  assert.equal((await loop2.tick()).state, "firing", "idle and archived former-leads auto-drain cleanly");
  assert.equal(w2.calls.filter((c) => c[0] === "send").length, 0);

  // A running former-lead in a lane with NO live lead lands in held.unresolved and still blocks firing.
  const groupedNoLead = heldByLead(NO_HELD(), [OVE, UI, EFI_FORMER_RUN], EFI_TEAMS);
  assert.equal(groupedNoLead.unresolved.length, 1);
  assert.equal(groupedNoLead.unresolved[0].agentId, "rn-efi-old");
  assert.deepEqual(liveHolderIds(groupedNoLead, "rn-ove"), ["rn-efi-old"]);
});
