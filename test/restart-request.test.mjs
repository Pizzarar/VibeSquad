// idea-347: the server-side restart request state machine (server/restart-request.mjs). Temp VIBESQUAD_HOME only: nothing
// here touches the real runner, server or ~/.vibesquad, and fire() is a fake (the real one runs `vs restart`).
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const rtEnv = (lad) => ({ LOCALAPPDATA: lad, VIBESQUAD_RUNTIME_DIR: path.join(lad, "VibeSquad", "runtime") }); // pins the runtime dir on every OS
import os from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  abortRestartRequest,
  createRestartRequest,
  createRestartRequestLoop,
  foldedAncestors,
  formatRequestStatus,
  readRestartRequest,
  needsBuild,
  requestAskText,
  requestPath,
  notUpdatedNote,
  notUpdatedNeedsYouText,
  fitLog,
  LOG_MAX,
  runSyncAsync,
  runVsAsync,
  runtimeLagAsync,
  syncFeedbackText,
  syncRepoRoot,
  stepRequest,
  tipMatches,
} from "../server/restart-request.mjs";
import { createWork } from "../server/studio-scheduler.mjs";
import { commandRestartRequest } from "../cli/vs.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-rr-")); dirs.push(d); return d; };

const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }, { id: "ui" }] }];
const T0 = Date.parse("2026-11-19T10:00:00.000Z");
const MIN = 60_000;
const TIP = "abc1234def";
const ag = (id, lane, role, extra = {}) => ({ id, title: `${id} · t`, status: "idle", cwd: "", labels: { team: "vibesquad", lane, role, ...extra }, createdAt: "2026-11-19T00:00:00Z" });
const OVE = ag("rn-ove", "vibesquad", "lead");
const BUG = ag("rn-bug", "bug-chaser", "lead");
const UI = ag("rn-ui", "ui", "lead");
const W1 = ag("rn-w1", "ui", "worker", { "vs.parent": "rn-ui" });

function logLine(home, agent, text, ms) {
  const dir = path.join(home, "teams", "vibesquad");
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "log.jsonl"), JSON.stringify({ ts: new Date(ms).toISOString(), agent, lane: "x", type: "metric", text: `restart-feedback: ${text}` }) + "\n");
}
function writeResult(home, startMs, rec) {
  const at = new Date(startMs).toISOString();
  writeFileSync(path.join(home, `restart-${at.replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: at, finishedAt: at, dryRun: false, errors: [], ...rec }));
}

/** A loop on `home` with a settable clock, agent list and held list; records every vs call and fire. */
function world(home, { agents = [OVE, BUG, UI], held = null, fireResult = { ok: true } } = {}) {
  const w = { now: T0, agents, held, calls: [], fires: 0, fireResult };
  w.loop = () => createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => w.now,
    listAgents: async () => w.agents,
    heldList: async () => w.held,
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    sync: async (req) => ({ ok: true, commit: req?.tip ?? null, built: true }),
    fire: async () => { w.fires++; return w.fireResult; },
  });
  w.sends = () => w.calls.filter((c) => c[0] === "send");
  w.logs = () => w.calls.filter((c) => c[0] === "log").map((c) => c[2]);
  return w;
}
const request = (home, extra = {}) => createRestartRequest(home, { tip: TIP, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", now: T0, ...extra });

test("all leads drain -> fires exactly once -> restart-done logged and sent", async () => {
  const home = tmp();
  const w = world(home);
  request(home);
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "draining");
  const asks = w.sends();
  assert.deepEqual(asks.map((c) => c[1]).sort(), ["rn-bug", "rn-ui"], "every live lead but the requesting Overlord is asked");
  assert.match(asks[0][2], new RegExp(`vs log restart-feedback 'drained restart ${TIP}'`));
  assert.ok(!/["`]/.test(asks[0][2]), "the ask pastes into a shell");
  let req = readRestartRequest(home);
  assert.ok(req.asked["rn-bug"].sentAt && req.asked["rn-ui"].sentAt);

  w.now = T0 + 2 * MIN;
  logLine(home, "rn-bug", `drained restart ${TIP.slice(0, 7)}`, w.now); // short hash matches
  assert.equal((await loop.tick()).state, "draining", "one lead still out");
  assert.equal(w.fires, 0);
  assert.equal(w.sends().length, 2, "asks are never re-sent");

  w.now = T0 + 3 * MIN;
  logLine(home, "rn-ui", "drained restart", w.now); // a bare drain after the request counts
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);
  req = readRestartRequest(home);
  assert.equal(req.readyReason, "all-drained");
  assert.equal(req.launch.ok, true);
  assert.ok(w.logs().some((t) => /ready: all 2 asked lead\(s\) drained/.test(t)));

  for (let i = 0; i < 3; i++) { w.now += MIN; await loop.tick(); }
  assert.equal(w.fires, 1, "firing waits for the result; never fires twice");
  assert.equal(readRestartRequest(home).state, "firing");

  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");
  assert.ok(w.logs().some((t) => t === `restart-done ${TIP} (restart-request ${req.id}) [woken 2, skipped 0]`));
  const done = w.sends().slice(2);
  assert.deepEqual(done.map((c) => c[1]).sort(), ["rn-bug", "rn-ove", "rn-ui"], "idea-1856: both prompted leads, plus the requester");
  assert.match(done[0][2], /^restart-done: .*Lift your background-suite hold/);
  assert.match(done.find((c) => c[1] === "rn-ove")[2], /^restart-done: the VS restart finished .*You requested it; there is no hold to lift\.$/);
  const n = w.calls.length;
  await loop.tick();
  await loop.tick();
  assert.equal(w.calls.length, n, "a finished request notifies once");
  assert.equal(w.fires, 1);
  assert.ok(w.calls.filter((c) => c[0] === "log").every((c) => c.includes("--team") && c.includes("vibesquad")), "logged in the requester's lane");
});

test("idea-4065: only the current completed restart patches lead wake labels", async (t) => {
  for (const replaced of [false, true]) {
    await t.test(replaced ? "successor promoted at completion" : "completed request remains current", async () => {
      const home = tmp();
      writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: TEAMS }));
      const work = await createWork({ project: "vibesquad", lane: "ui", kind: "deliver", state: "active", verificationSha: TIP }, { homeDir: home, rootDir: home });
      const lead = ag(UI.id, "ui", "lead", { "vs.idle-min": "75" });
      const reqA = request(home, { requestedBy: lead.id, lane: "ui" });
      const at = new Date(T0).toISOString();
      writeFileSync(requestPath(home), JSON.stringify({ current: { ...reqA, state: "firing", firedAt: at } }));
      const reqB = replaced ? request(home, { tip: "bbbb2222", now: T0 + 1 }) : null;
      if (reqB) assert.equal(reqB.state, "chained");
      writeResult(home, T0, { ok: true });

      const patches = [];
      const notices = [];
      const loop = createRestartRequestLoop({
        home,
        rootDir: home,
        now: () => T0 + MIN,
        teams: () => TEAMS,
        listAgents: async () => [lead],
        stampOf: () => ({ commit: TIP }),
        requesterWatch: () => false,
        updateLeadLabels: async (id, labels) => patches.push([readRestartRequest(home).id, id, labels]),
        runVs: async (args) => {
          if (args[0] === "send") notices.push(args[2]);
          return { ok: true };
        },
      });

      assert.equal((await loop.tick()).state, replaced ? "queued" : "done");
      assert.equal(readRestartRequest(home).id, reqB?.id ?? reqA.id);
      assert.equal(notices.length, 1);
      assert.match(notices[0], new RegExp(`^restart-done: .*${reqA.id}`));
      assert.deepEqual(patches, replaced ? [] : [[reqA.id, lead.id, {
        "vs.work-id": work.workId, "vs.warm": "fallback", "vs.idle-min": "",
      }]]);
    });
  }
});

test("deadline passes -> fires once with the laggards logged", async () => {
  const home = tmp();
  const w = world(home);
  request(home, { deadlineMin: 10 });
  const loop = w.loop();
  await loop.tick();
  w.now = T0 + MIN;
  logLine(home, "rn-bug", `drained restart ${TIP}`, w.now);
  await loop.tick();
  w.now = T0 + 9 * MIN;
  assert.equal((await loop.tick()).state, "draining");
  w.now = T0 + 10 * MIN;
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);
  const req = readRestartRequest(home);
  assert.equal(req.readyReason, "deadline");
  assert.deepEqual(req.laggards.map((l) => l.leadId), ["rn-ui"]);
  assert.ok(w.logs().some((t) => /deadline passed; firing vs restart for abc1234def anyway.*not drained: ui lead rn-ui/.test(t)), w.logs().join("\n"));
  w.now += MIN;
  await loop.tick();
  assert.equal(w.fires, 1);
  assert.match(formatRequestStatus(readRestartRequest(home), w.now), /fired at the deadline without: ui lead rn-ui/);
});

test("duplicate drained entries, other tips and non-asked agents change nothing", async () => {
  const home = tmp();
  const w = world(home);
  const { id } = request(home);
  const loop = w.loop();
  await loop.tick();
  logLine(home, "rn-ui", `drained restart ${TIP}`, T0 - 10 * MIN); // before the request (append-only log: written first)
  w.now = T0 + MIN;
  logLine(home, "rn-bug", `drained restart ${TIP}`, w.now);
  logLine(home, "rn-bug", `drained restart ${TIP}`, w.now + 1000);
  logLine(home, "rn-ui", "drained restart 9999999fff", w.now); // another tip: not this request
  logLine(home, "rn-w1", `drained restart ${TIP}`, w.now); // a worker was never asked
  await loop.tick();
  await loop.tick();
  const req = readRestartRequest(home);
  assert.deepEqual(Object.keys(req.drained), ["rn-bug"]);
  assert.equal(req.drained["rn-bug"], new Date(T0 + MIN).toISOString(), "first drain wins");
  assert.equal(req.events.filter((e) => /rn-bug.*drained/.test(e.text)).length, 1);
  assert.equal(req.state, "draining");
  assert.equal(w.fires, 0);
  assert.equal(req.id, id);
  assert.equal(tipMatches("abc1234", "abc1234def"), true);
  assert.equal(tipMatches("abc12", "abc1234def"), false, "under 7 chars is not a hash prefix");
});

test("server restart mid-draining: a new loop resumes from the file, no re-asks, earlier drains count", async () => {
  const home = tmp();
  const w = world(home);
  request(home);
  await w.loop().tick();
  w.now = T0 + MIN;
  logLine(home, "rn-bug", `drained restart ${TIP}`, w.now);
  // The server dies here (before any tick saw rn-bug's drain); a fresh process builds a new loop.
  w.now = T0 + 2 * MIN;
  logLine(home, "rn-ui", `drained restart ${TIP}`, w.now);
  w.now = T0 + 3 * MIN;
  const loop2 = w.loop();
  assert.equal((await loop2.tick()).state, "firing");
  assert.equal(w.sends().length, 2, "the two asks of the first process only");
  assert.equal(w.fires, 1);
  // ...and dies again right after the fire was persisted: the next process never fires again.
  w.now += MIN;
  await w.loop().tick();
  await w.loop().tick();
  assert.equal(w.fires, 1);
  assert.equal(readRestartRequest(home).state, "firing");
});

test("dead leads count as drained; a new lead is asked; held background work blocks and is named (idea-369)", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W1], held: { ids: ["rn-w1"], work: { "rn-w1": [{ pid: 4242, cmd: "bash tools/run_suite.sh --full" }] } } });
  request(home);
  const loop = w.loop();
  await loop.tick();
  const uiAsk = w.sends().find((c) => c[1] === "rn-ui")[2];
  assert.match(uiAsk, /runner holds background work in your lane right now: rn-w1 \(pid 4242: bash tools\/run_suite\.sh --full\)/);
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ui"], "idea-402: rn-bug's lane holds nothing: auto-drained, not prompted");
  // rn-bug dies; a successor lead in bug-chaser appears: its lane holds nothing either, so it is auto-drained too.
  const BUG2 = ag("rn-bug2", "bug-chaser", "lead");
  w.agents = [OVE, BUG2, UI, W1];
  w.now = T0 + MIN;
  logLine(home, "rn-ui", `drained restart ${TIP}`, w.now);
  await loop.tick();
  let req = readRestartRequest(home);
  assert.ok(req.gone["rn-bug"], "the dead lead counts as drained");
  assert.ok(req.asked["rn-bug2"]?.auto && req.drained["rn-bug2"], "the successor is auto-drained");
  assert.match(formatRequestStatus(req, w.now), /ui lead rn-ui \(rn-ui\): drained .*; runner holds rn-w1/);
  w.now = T0 + 2 * MIN;
  assert.equal((await loop.tick()).state, "draining", "rn-ui drained but the runner still holds rn-w1's suite");
  w.held = { ids: [], work: {} };
  w.now = T0 + 3 * MIN;
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  await loop.tick();
  req = readRestartRequest(home);
  assert.equal(req.state, "done");
  assert.deepEqual(w.sends().slice(1).map((c) => c[1]).sort(), ["rn-ove", "rn-ui"], "idea-1856: done wakes the prompted lead and the requester; never-prompted rn-bug/rn-bug2 get no prompt");
  assert.ok(w.logs().some((t) => /restart-done .* \[woken 1, skipped 2: 2 not asked\]/.test(t)), w.logs().join("\n"));
});

test("a refused launch or a deferred restart aborts the request; it is never fired again", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE], fireResult: { ok: false, error: "vs restart: refused: drain guard" } });
  request(home);
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "firing", "no other lead: ready at once");
  assert.equal(w.fires, 1);
  w.now += MIN;
  assert.equal((await loop.tick()).state, "aborted");
  assert.match(readRestartRequest(home).abortReason, /did not launch: vs restart: refused/);
  await loop.tick();
  assert.equal(w.fires, 1);

  const home2 = tmp();
  const w2 = world(home2, { agents: [OVE] });
  request(home2);
  const l2 = w2.loop();
  await l2.tick();
  writeResult(home2, w2.now - 5 * MIN, { ok: true }); // an older restart is not this request's result
  writeResult(home2, w2.now, { ok: false, deferred: { held: 1 }, errors: ["deferred: 1 agent(s) still hold background work"] });
  w2.now += MIN;
  assert.equal((await l2.tick()).state, "aborted");
  assert.match(readRestartRequest(home2).abortReason, /deferred on background work/);
  assert.ok(w2.logs().some((t) => /aborted: the restart deferred/.test(t)));
});

test("abort: an open request ends, the asked leads are told once; a new request may follow", async () => {
  const home = tmp();
  const w = world(home);
  request(home);
  const loop = w.loop();
  await loop.tick();
  assert.equal(request(home).state, "draining");
  abortRestartRequest(home, { by: "rn-ove", reason: "tip superseded", now: T0 + MIN });
  await loop.tick();
  await loop.tick();
  const notes = w.sends().slice(2);
  assert.deepEqual(notes.map((c) => c[1]).sort(), ["rn-bug", "rn-ui"]);
  assert.match(notes[0][2], /was aborted: aborted by rn-ove: tip superseded/);
  assert.equal(w.fires, 0);
  assert.throws(() => abortRestartRequest(home), /no open restart request/);
  const next = request(home, { tip: "fff0000aaa" });
  assert.equal(next.state, "requested");
  assert.equal(JSON.parse(readFileSync(requestPath(home), "utf8")).history.length, 1);
});

test("requested with the runner unreachable until the deadline aborts without firing", () => {
  const req = { id: "rr-x", tip: TIP, requestedBy: "owner", createdAt: new Date(T0).toISOString(), deadline: new Date(T0 + 5 * MIN).toISOString(), state: "requested" };
  assert.deepEqual(stepRequest(req, { now: T0 + MIN, leads: null }), []);
  const acts = stepRequest(req, { now: T0 + 5 * MIN, leads: null });
  assert.equal(req.state, "aborted");
  assert.deepEqual(acts.map((a) => a.kind), ["log"]);
});

test("vs restart request/abort: Overlord or owner only; status is read-only for anyone", async () => {
  const home = tmp();
  const env = { VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-abcdef123456" };
  const as = (role, lane) => ({ role, lane, team: { id: "vibesquad" } });
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => { out.push(String(s)); return true; };
  try {
    await assert.rejects(commandRestartRequest({ _: ["request", TIP] }, { identity: as("worker", "ui"), teams: TEAMS, env }), /only the owner or the Overlord/);
    await assert.rejects(commandRestartRequest({ _: ["request", TIP] }, { identity: as("lead", "bug-chaser"), teams: TEAMS, env }), /only the owner or the Overlord/, "a lane lead is not the Overlord");
    await assert.rejects(commandRestartRequest({ _: ["request", TIP] }, { identity: as("brainstorm", "vibesquad"), teams: TEAMS, env }), /only the owner/);
    await assert.rejects(commandRestartRequest({ _: ["request", TIP] }, { teams: TEAMS, env: { VIBESQUAD_HOME: home }, hasOwnerProof: () => false }), /no owner proof/);
    assert.equal(readRestartRequest(home), null, "nothing recorded by a refused caller");
    await assert.rejects(commandRestartRequest({ _: ["request", "bad\"tip"] }, { identity: as("lead", "vibesquad"), teams: TEAMS, env }), /<tip> must be/);
    await assert.rejects(commandRestartRequest({ _: ["request", TIP], deadline: "0" }, { identity: as("lead", "vibesquad"), teams: TEAMS, env }), /--deadline/);
    assert.equal(await commandRestartRequest({ _: ["request", TIP], deadline: "45", needs: "server-restart" }, { identity: as("lead", "vibesquad"), teams: TEAMS, env, now: () => T0 }), 0);
    const req = readRestartRequest(home);
    assert.equal(req.requestedBy, "rn-abcdef123456");
    assert.deepEqual([req.team, req.lane, req.deadlineMin, req.needs], ["vibesquad", "vibesquad", 45, "server-restart"]);
    assert.equal(await commandRestartRequest({ _: ["status"] }, { teams: TEAMS, env: { VIBESQUAD_HOME: home, VS_AGENT_ID: "rn-worker000001" }, now: () => T0 }), 0, "a worker may read status");
    assert.match(out.join(""), /restart request rr-\S+: requested \(tip abc1234def, needs server-restart/);
    await assert.rejects(commandRestartRequest({ _: ["abort"] }, { identity: as("worker", "ui"), teams: TEAMS, env }), /only the owner or the Overlord/);
    assert.equal(await commandRestartRequest({ _: ["abort"] }, { teams: TEAMS, env: { VIBESQUAD_HOME: home }, hasOwnerProof: () => true }), 0, "the owner may abort");
    assert.equal(readRestartRequest(home).state, "aborted");
    assert.match(readRestartRequest(home).abortReason, /aborted by owner/);
  } finally {
    process.stdout.write = write;
  }
});

// ---- idea-370 / idea-371 ----------------------------------------------------------------------------------------------

test("idea-370: a plain vs restart warns (stderr, not blocking) while a request is requested/draining/ready, and is silent otherwise", async () => {
  const { commandRestart } = await import("../cli/vs.mjs");
  const home = tmp();
  const base = { env: { VIBESQUAD_HOME: home }, teams: TEAMS, hasOwnerProof: () => true, drainGuard: () => ({ pending: [] }), heldList: async () => null, spawnFn: () => 4321, confirmStart: null };
  const run = async () => {
    const err = [];
    const e0 = process.stderr.write; const o0 = process.stdout.write;
    process.stderr.write = (s) => { err.push(String(s)); return true; };
    process.stdout.write = () => true;
    try { await commandRestart({}, base); } finally { process.stderr.write = e0; process.stdout.write = o0; }
    return err.join("");
  };
  assert.doesNotMatch(await run(), /restart request/, "no request: no warning");
  const req = request(home);
  const warned = await run();
  assert.ok(warned.includes(`warning: restart request ${req.id} (tip ${TIP}) is requested`), warned);
  assert.match(warned, /goes ahead anyway/, "not blocking");
  abortRestartRequest(home, { by: "owner", now: T0 });
  assert.doesNotMatch(await run(), /restart request/, "a finished request does not warn");
});

test("idea-371 L2: the ask states the minutes LEFT at ask time, not the initial duration", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG] });
  request(home, { deadlineMin: 30 });
  const loop = w.loop();
  w.now = T0 + 20 * MIN;
  await loop.tick();
  assert.match(w.sends()[0][2], /\(~10 min\)/, "asked 20 min into a 30 min window");
  assert.doesNotMatch(w.sends()[0][2], /~30 min/);
  assert.match(readRestartRequest(home).events.map((e) => e.text).join("|"), /drain asks/);
});

test("idea-371 L2: a lead that appears mid-window is asked once, with the remaining time", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG] });
  request(home, { deadlineMin: 30 });
  const loop = w.loop();
  await loop.tick();
  w.agents = [OVE, BUG, UI];
  w.now = T0 + 25 * MIN;
  await loop.tick();
  const ui = w.sends().filter((c) => c[1] === "rn-ui");
  assert.equal(ui.length, 1);
  assert.match(ui[0][2], /\(~5 min\)/);
  w.now = T0 + 26 * MIN;
  await loop.tick();
  assert.equal(w.sends().filter((c) => c[1] === "rn-ui").length, 1, "never re-sent");
});

test("idea-371 L1: scope=all (default) asks every Squad and says so; --team-only asks only the requester's Squad", async () => {
  const other = { ...ag("rn-oth", "x", "lead"), labels: { team: "other", lane: "x", role: "lead" } };
  const teams2 = [...TEAMS, { id: "other", name: "Other", hub: "x", lanes: [{ id: "x" }] }];
  const mk = (home) => {
    const w = world(home, { agents: [OVE, BUG, other] });
    const loop = createRestartRequestLoop({ home, teams: () => teams2, now: () => w.now, listAgents: async () => w.agents, heldList: async () => null, runVs: async (a) => { w.calls.push(a); return { ok: true }; }, fire: async () => ({ ok: true }) });
    return { w, loop };
  };
  const h1 = tmp();
  const a = mk(h1);
  const r1 = request(h1);
  assert.equal(r1.scope, "all");
  await a.loop.tick();
  assert.deepEqual(a.w.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-oth"], "all Squads asked by default");
  assert.match(a.w.sends()[0][2], /all Squads are asked: the restart is machine-wide/);
  assert.match(formatRequestStatus(readRestartRequest(h1), T0), /all Squads/);

  const h2 = tmp();
  const b = mk(h2);
  const r2 = request(h2, { scope: "team" });
  await b.loop.tick();
  assert.deepEqual(b.w.sends().map((c) => c[1]), ["rn-bug"], "only the requester's Squad");
  assert.match(b.w.sends()[0][2], /Squad vibesquad only/);
  assert.match(formatRequestStatus(readRestartRequest(h2), T0), /vibesquad Squad only/);
  assert.equal(Object.keys(readRestartRequest(h2).asked).includes("rn-oth"), false, "an out-of-scope lead is never asked, so never a laggard");
  assert.throws(() => request(tmp(), { scope: "bogus" }), /scope must be/);
  assert.equal(r2.scope, "team");
});

test("idea-371 L1: vs restart request --team-only records scope=team", async () => {
  const home = tmp();
  const out = process.stdout.write;
  process.stdout.write = () => true;
  try {
    await commandRestartRequest({ _: ["request", TIP], teamOnly: true }, { teams: TEAMS, env: { VIBESQUAD_HOME: home }, hasOwnerProof: () => true, now: () => T0 });
  } finally { process.stdout.write = out; }
  assert.equal(readRestartRequest(home).scope, "team");
});

// idea-398 (PLAN_INBOX_TOP3_1120 T2): --needs build syncs (and rebuilds) right before the fire, or logs sync-skipped visibly.
function buildWorld(home, syncResult) {
  const w = { now: T0, order: [], calls: [], syncs: 0 };
  w.loop = createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => w.now,
    listAgents: async () => [OVE, BUG],
    heldList: async () => null,
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    sync: async () => { w.syncs++; w.order.push("sync"); if (syncResult instanceof Error) throw syncResult; return syncResult; },
    fire: async () => { w.order.push("fire"); return { ok: true }; },
    runtimeLag: async () => ({ sha: "1111111aaaabbbb", behind: 3 }),
  });
  w.logs = () => w.calls.filter((c) => c[0] === "log").map((c) => c[2]);
  return w;
}
async function driveToFire(home, w) {
  await w.loop.tick();
  w.now = T0 + MIN;
  logLine(home, "rn-bug", `drained restart ${TIP}`, w.now);
  await w.loop.tick();
}

test("idea-398: --needs build syncs once, after the drain and right before the fire, and logs it", async () => {
  const home = tmp();
  const w = buildWorld(home, { ok: true, commit: `${TIP}0000`, built: true });
  request(home, { needs: "build, server-restart" });
  await w.loop.tick();
  assert.equal(w.syncs, 0, "no sync while leads are still draining");
  await driveToFire(home, w);
  assert.deepEqual(w.order, ["sync", "fire"]);
  const req = readRestartRequest(home);
  assert.equal(req.state, "firing");
  assert.equal(req.sync.ok, true);
  assert.equal(req.sync.built, true);
  const line = w.logs().find((t) => /synced the runtime/.test(t));
  assert.ok(line.startsWith(`restart-request ${req.id} synced the runtime to ${TIP.slice(0, 7)} (dist rebuilt) before vs restart (needs build)`), line);
  assert.ok(!/not the requested tip/.test(line));
  assert.match(formatRequestStatus(req, w.now), /synced .*runtime at abc1234 \(dist rebuilt\)/);
  w.now += MIN;
  await w.loop.tick();
  assert.equal(w.syncs, 1, "never synced twice");
});

test("idea-398 / Hub4 #4: a sync refusal logs loudly, aborts with restart-done FAILED + both shas, and NEVER fires", async () => {
  for (const [res, why] of [
    [{ ok: false, reason: "refused: working tree not clean (server/a.mjs)" }, /^sync-refused .*reason refused: working tree not clean \(server\/a\.mjs\)$/],
    [new Error("spawn EPERM"), /^sync-refused .*reason spawn EPERM$/],
  ]) {
    const home = tmp();
    const w = buildWorld(home, res);
    request(home, { needs: "build" });
    await driveToFire(home, w);
    assert.deepEqual(w.order, ["sync"], "Hub4 #4: fire is NEVER called when sync refuses (no half restart)");
    const line = w.logs().find((t) => /sync-refused/.test(t));
    assert.match(line ?? "", why);
    assert.match(line, /restart aborted: runtime NOT updated: still 1111111, 3 behind abc1234def, reason /);
    const doneFail = w.logs().find((t) => t.startsWith("restart-done FAILED"));
    assert.ok(doneFail, w.logs().join("\n"));
    assert.match(doneFail, /1111111/);
    assert.match(doneFail, /abc1234/);
    const req = readRestartRequest(home);
    assert.equal(req.state, "aborted");
    assert.equal(req.sync.ok, false);
    assert.equal(req.result.ok, false);
    assert.equal(req.launch, undefined, "vs restart never launched");
  }
});

// Hub13 + Hub4 #4: a refused sync logs needs-you to the Overlord, aborts without firing, and logs restart-done FAILED with both shas.
test("idea-398 / Hub4 #4: a refused sync -> needs-you to the Overlord, restart-done FAILED with both shas, and leads told to lift hold", async () => {
  const home = tmp();
  const w = buildWorld(home, { ok: false, reason: "refused: earlier folded tip not ancestor" });
  request(home, { needs: "build,server-restart" });
  await driveToFire(home, w);
  assert.deepEqual(w.order, ["sync"], "never fires after sync refusal");
  const note = "runtime NOT updated: still 1111111, 3 behind abc1234def, reason refused: earlier folded tip not ancestor";
  const req = readRestartRequest(home);
  assert.equal(req.state, "aborted");
  assert.equal(req.sync.note, note);
  const ny = w.calls.filter((c) => c[0] === "log" && c[1] === "blocker");
  assert.equal(ny.length, 1, "one blocker");
  assert.equal(w.calls.filter((c) => c[0] === "log" && c[1] === "needs-you").length, 0, "no owner needs-you");
  assert.ok(ny[0][2].includes(note), ny[0][2]);
  assert.deepEqual(ny[0].slice(3), ["--team", "vibesquad", "--lane", "vibesquad"], "logged in the requesting Overlord's lane");
  const toOve = w.calls.filter((c) => c[0] === "send" && c[1] === "rn-ove");
  assert.equal(toOve.length, 1, "the requesting Overlord is told directly");
  assert.ok(toOve[0][2].includes(note));
  assert.ok(w.logs().find((t) => /sync-refused/.test(t)).includes(note));
  assert.ok(formatRequestStatus(req, w.now).includes(note));
  const doneFail = w.logs().find((t) => t.startsWith("restart-done FAILED"));
  assert.ok(doneFail && doneFail.includes("1111111") && doneFail.includes("abc1234"), doneFail);
  const leadNotice = w.calls.filter((c) => c[0] === "send" && c[1] === "rn-bug").at(-1);
  assert.ok(leadNotice[2].includes("restart-done FAILED") && leadNotice[2].includes("1111111") && leadNotice[2].includes("abc1234"), leadNotice[2]);
  assert.equal(w.calls.filter((c) => c[0] === "log" && c[1] === "blocker").length, 1, "blocker is not repeated");
});

test("idea-398 / Hub4 #4: a long refusal reason still fits vs log's 240-char limit, so neither needs-you nor restart-done FAILED is lost", async () => {
  const home = tmp();
  const reason = `refused: working tree not clean (${Array.from({ length: 30 }, (_, i) => `server/file-${i}.mjs`).join(", ")})`;
  const w = buildWorld(home, { ok: false, reason });
  request(home, { needs: "build" });
  await driveToFire(home, w);
  const logs = w.calls.filter((c) => c[0] === "log");
  for (const c of logs) {
    const stored = c[1] === "restart-feedback" ? `restart-feedback: ${c[2]}` : c[2];
    assert.ok(stored.length <= LOG_MAX, `${stored.length}: ${stored}`);
  }
  const head = "runtime NOT updated: still 1111111, 3 behind abc1234def, reason refused: working tree not clean (server/file-0.mjs";
  assert.equal(logs.filter((c) => c[1] === "needs-you").length, 0);
  assert.ok(logs.find((c) => c[1] === "blocker")[2].includes(head));
  const doneFail = w.logs().find((t) => t.startsWith("restart-done FAILED"));
  assert.ok(doneFail && doneFail.includes("1111111") && doneFail.includes("abc1234"), doneFail);
  assert.ok(w.logs().find((t) => t.startsWith("sync-refused")).includes(head));
  assert.equal(fitLog("x".repeat(300)).length, LOG_MAX);
  assert.equal(fitLog("short"), "short");
});

test("idea-3055: notUpdatedNeedsYouText budgets long notes at a word boundary and never chops the trailing action", () => {
  const req = { id: "rr-20261220123456-abcd", tip: "abc1234def" };
  const longReason = "refused: working tree has uncommitted changes across server/restart-request.mjs server/decisions.mjs cli/vs.mjs and more files";
  const note = notUpdatedNote({ sha: "1111111aaaa", behind: 3, tip: req.tip, reason: longReason });
  const text = notUpdatedNeedsYouText(req, note);
  assert.ok(text.length <= LOG_MAX, `length ${text.length} > ${LOG_MAX}: ${text}`);
  assert.ok(text.startsWith(`restart-request ${req.id} refused before restart (old runtime kept): `), text);
  assert.ok(text.endsWith("Fix the reason, request again."), `trailing action was chopped: ${text}`);
  assert.ok(!text.includes("...."), `double ellipsis/period: ${text}`);
  // The cut before "..." must land on a whole word from the note (never mid-word like "ch..." or "Fix the rea...").
  const beforeEllipsis = text.slice(text.indexOf("runtime NOT updated:"), text.indexOf("..."));
  assert.ok(note.startsWith(beforeEllipsis), `expected prefix of note: ${beforeEllipsis}`);
  const nextChar = note[beforeEllipsis.length];
  assert.ok(nextChar === undefined || /[\s,;:.]/.test(nextChar), `cut mid-word before "${nextChar}" in: ${text}`);

  // Boundary case: rawNote without trailing period that would be LOG_MAX + 1 with ". " still stays <= LOG_MAX.
  const prefix = `restart-request ${req.id} refused before restart (old runtime kept): `;
  const action = "Fix the reason, request again.";
  const exactBudget = LOG_MAX - prefix.length - 1 - action.length;
  const edgeNote = ("word ".repeat(40)).slice(0, exactBudget).trimEnd().padEnd(exactBudget, "x");
  const edgeText = notUpdatedNeedsYouText(req, edgeNote);
  assert.ok(edgeText.length <= LOG_MAX, `edge length ${edgeText.length} > ${LOG_MAX}: ${edgeText}`);
  assert.ok(edgeText.endsWith(action), edgeText);
});

test("idea-398: a clean sync adds no NOT-updated note and no needs-you; the owner as requester gets no send", async () => {
  const home = tmp();
  const w = buildWorld(home, { ok: true, commit: TIP, built: false });
  request(home, { needs: "build", requestedBy: "owner" });
  await driveToFire(home, w);
  w.now = T0 + 3 * MIN;
  writeResult(home, T0 + 2 * MIN, { ok: true });
  await w.loop.tick();
  assert.ok(!w.calls.some((c) => c[1] === "needs-you"));
  assert.ok(!w.calls.some((c) => c[1] === "blocker"));
  assert.ok(!w.calls.some((c) => JSON.stringify(c).includes("NOT updated")));
  assert.equal(notUpdatedNote({ tip: "master", reason: "x" }), "runtime NOT updated: still ?, ? behind master, reason x");
});

test("idea-398: runtimeLagAsync counts the commits between the runtime build-stamp and the tip", async () => {
  const { execFileSync } = await import("node:child_process");
  const repo = tmp();
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "master");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  for (const n of [1, 2, 3, 4]) { writeFileSync(path.join(repo, "f.txt"), String(n)); git("add", "."); git("commit", "-qm", `c${n}`); }
  const old = git("rev-parse", "HEAD~3");
  const lad = tmp();
  mkdirSync(path.join(lad, "VibeSquad", "runtime"), { recursive: true });
  writeFileSync(path.join(lad, "VibeSquad", "runtime", "build-stamp.json"), JSON.stringify({ commit: old, repo: path.join(repo, ".git") }));
  assert.deepEqual(await runtimeLagAsync({ tip: "master" }, { env: rtEnv(lad) }), { sha: old, behind: 3 });
  assert.deepEqual(await runtimeLagAsync({ tip: "nope-branch" }, { env: rtEnv(lad) }), { sha: old, behind: null });
  assert.deepEqual(await runtimeLagAsync({ tip: "master" }, { env: rtEnv(tmp()) }), { sha: null, behind: null });
});

test("idea-398: without the build token no sync runs; a synced HEAD that is not the requested tip is named", async () => {
  const home = tmp();
  const w = buildWorld(home, { ok: true, commit: "fffffff1234", built: false });
  request(home, { needs: "server-restart,runner-restart" });
  await driveToFire(home, w);
  assert.deepEqual(w.order, ["fire"]);
  assert.equal(readRestartRequest(home).sync, undefined);
  assert.equal(needsBuild("server-restart build"), true);
  assert.equal(needsBuild("rebuild,frontend-reload"), false);
  const req = { id: "rr-x", tip: TIP };
  assert.match(syncFeedbackText(req, { ok: true, commit: "fffffff1234" }), /HEAD fffffff is not the requested tip abc1234def/);
  assert.ok(!/not the requested tip/.test(syncFeedbackText({ id: "rr-x", tip: "master" }, { ok: true, commit: "fffffff1234" })), "a branch tip is not compared");
});

test("idea-398: runSyncAsync reads the real sync-runtime outcome; syncRepoRoot comes from the runtime build-stamp", async () => {
  const lad = tmp();
  assert.equal(syncRepoRoot(rtEnv(lad)), null);
  assert.match((await runSyncAsync({ env: rtEnv(lad) })).reason, /no build-stamp\.json/);
  const runtime = path.join(lad, "VibeSquad", "runtime");
  mkdirSync(runtime, { recursive: true });
  const repo = path.resolve(import.meta.dirname, "..");
  writeFileSync(path.join(runtime, "build-stamp.json"), JSON.stringify({ commit: TIP, repo: path.join(repo, ".git") }));
  assert.equal(syncRepoRoot(rtEnv(lad)), repo);
  // The real script, run as a child. Sync now creates a missing runtime dir (first sync on a fresh machine), so it must never
  // run against a real checkout here: a copy of server/ + runner/ in a temp repo on a unit branch hits the skip guard on any branch,
  // and VIBESQUAD_RUNTIME_DIR pins any runtime it could touch to a temp dir (LOCALAPPDATA alone is ignored off win32).
  const copy = tmp();
  for (const d of ["server", "runner"]) cpSync(path.join(repo, d), path.join(copy, d), { recursive: true });
  execFileSync("git", ["-C", copy, "init", "-q", "-b", "unit-x"]);
  const env = { ...process.env, LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: path.join(tmp(), "runtime"), npm_lifecycle_event: "" };
  const r = await runSyncAsync({ env, repoRoot: copy });
  assert.equal(r.ok, false);
  assert.match(r.reason, /^skipped: .+/);
  assert.ok(!existsSync(env.VIBESQUAD_RUNTIME_DIR), "a skipped sync creates no runtime dir");
});

test("idea-477: the ask text says the runner already refuses new background shells until restart-done", () => {
  const req = { id: "rr-1", tip: "abc1234", requestedBy: "lead", deadline: new Date(Date.now() + 600000).toISOString() };
  assert.match(requestAskText(req, { leadId: "l1" }, []), /runner already refuses new background shells until the restart is done/);
});

test("idea-572: runVsAsync runs `node vs.mjs` through the off-loop exec with agent identity stripped; same result contract", async () => {
  const seen = [];
  const exec = async (file, args, opts) => {
    seen.push({ file, args, opts });
    return seen.length === 1 ? { ok: true, out: "  sent\n", err: "", code: 0 } : seen.length === 2 ? { ok: false, out: "", err: "boom", code: 2 } : seen.length === 3 ? { ok: false, out: "", err: "", code: null, msg: "spawn EPERM" } : Promise.reject(new Error("worker gone"));
  };
  const env = { PATH: "x", VS_AGENT_ID: "a1", PASEO_AGENT_ID: "p1", VS_AGENT_TOKEN: "t", VS_ROLE: "lead", KEEP: "1" };
  assert.deepEqual(await runVsAsync(["send", "lead-1", "hi"], { env, exec }), { ok: true, out: "sent" });
  assert.equal(seen[0].file, process.execPath);
  assert.equal(path.basename(seen[0].args[0]), "vs.mjs");
  assert.deepEqual(seen[0].args.slice(1), ["send", "lead-1", "hi"]);
  assert.equal(seen[0].opts.timeoutMs, 60_000);
  assert.deepEqual(Object.keys(seen[0].opts.env).sort(), ["KEEP", "PATH"], "agent identity stripped, the rest kept");
  assert.equal(env.VS_AGENT_ID, "a1", "caller env untouched");
  assert.deepEqual(await runVsAsync(["log"], { env, exec, timeoutMs: 5 }), { ok: false, error: "boom" });
  assert.equal(seen[1].opts.timeoutMs, 5);
  assert.deepEqual(await runVsAsync(["log"], { env, exec }), { ok: false, error: "spawn EPERM" });
  assert.deepEqual(await runVsAsync(["log"], { env, exec }), { ok: false, error: "worker gone" }, "never rejects");
});

// ---- idea-674: restart windows (queued state, coalescing, --urgent) ------------------------------------------------------

import {
  DEFAULT_WINDOWS_UTC,
  mergeNeeds,
  nextRestartWindow,
  parseRestartWindows,
  requestHoldsDrain,
  restartWindows,
} from "../server/restart-request.mjs";

const W13 = Date.parse("2026-11-19T13:00:00.000Z"); // T0 is 10:00Z: the next default window
const queue = (home, extra = {}) => request(home, { window: true, ...extra });
/** world() plus a recording runner drain and an agent-list counter. */
function windowWorld(home) {
  const w = world(home);
  w.drainSets = [];
  w.drainClears = [];
  w.listed = 0;
  w.loop = () => createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => w.now,
    listAgents: async () => { w.listed++; return w.agents; },
    heldList: async () => w.held,
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    sync: async (req) => ({ ok: true, commit: req?.tip ?? null, built: true }),
    fire: async () => { w.fires++; return w.fireResult; },
    drain: { set: async (req) => { w.drainSets.push(req.id); }, clear: async (id) => { w.drainClears.push(id); } },
  });
  return w;
}

test("idea-674: windows parse strictly (garbage -> default), VS_RESTART_WINDOWS overrides, nextRestartWindow is strictly future", () => {
  assert.deepEqual([...DEFAULT_WINDOWS_UTC], ["13:00", "21:00"]);
  assert.deepEqual(parseRestartWindows("21:00, 9:30,09:30"), ["09:30", "21:00"], "sorted, zero-padded, de-duplicated");
  for (const bad of ["", " , ", "25:00", "12:60", "noon", "13:00,x", "1300", "13:00:00", "-1:00"]) assert.equal(parseRestartWindows(bad), null, bad);
  assert.deepEqual(restartWindows({}), ["13:00", "21:00"]);
  assert.deepEqual(restartWindows({ VS_RESTART_WINDOWS: "06:15,18:45" }), ["06:15", "18:45"]);
  assert.deepEqual(restartWindows({ VS_RESTART_WINDOWS: "13:00,garbage" }), ["13:00", "21:00"], "one bad entry: the whole default");
  const at = (s) => Date.parse(`2026-11-19T${s}Z`);
  const next = (ms, w) => new Date(nextRestartWindow(ms, w)).toISOString();
  assert.equal(next(at("10:00:00.000")), "2026-11-19T13:00:00.000Z");
  assert.equal(next(at("12:59:59.999")), "2026-11-19T13:00:00.000Z");
  assert.equal(next(at("13:00:00.000")), "2026-11-19T21:00:00.000Z", "a window exactly now is not 'next'");
  assert.equal(next(at("21:00:00.000")), "2026-11-20T13:00:00.000Z", "past the last window: tomorrow's first");
  assert.equal(next(at("23:59:00.000")), "2026-11-20T13:00:00.000Z");
  assert.equal(next(Date.parse("2026-12-31T22:00:00Z")), "2027-01-01T13:00:00.000Z", "month/year roll");
  assert.equal(next(at("07:00:00.000"), ["06:15", "18:45"]), "2026-11-19T18:45:00.000Z");
  assert.equal(next(at("07:00:00.000"), ["bogus"]), "2026-11-19T13:00:00.000Z", "invalid list: default windows");
  assert.equal(mergeNeeds("server-restart", "Server-Restart"), "server-restart", "nothing new: unchanged");
  assert.equal(mergeNeeds("build, server-restart", "runner-restart build"), "build,server-restart,runner-restart");
  assert.equal(mergeNeeds("", "build"), "build");
});

test("idea-674 DC1/DC5: --window -> queued for the next window; before it: no drain hold, no agent list, no ask; abort sends nothing", async () => {
  const home = tmp();
  const w = windowWorld(home);
  const req = queue(home, { deadlineMin: 20 });
  assert.equal(req.state, "queued");
  assert.equal(req.windowAt, new Date(W13).toISOString());
  assert.equal(req.urgent, false);
  assert.deepEqual(req.tips, [TIP]);
  assert.equal(req.deadline, new Date(W13 + 20 * MIN).toISOString(), "projected only");
  assert.equal(requestHoldsDrain(req, T0), false);
  assert.equal(requestHoldsDrain(req, W13 + MIN), false, "even past the window until the loop steps it");
  const loop = w.loop();
  for (const t of [T0, T0 + 60 * MIN, W13 - 1]) {
    w.now = t;
    assert.equal((await loop.tick()).state, "queued");
  }
  assert.equal(w.calls.length, 0, "no ask, log or send before the window");
  assert.equal(w.drainSets.length, 0, "no POST /drain/request before windowAt");
  assert.equal(w.listed, 0, "a queued request does not even read the agent list");
  // A stray bare drain before the window (from another request) must not pre-drain a lead of this one.
  logLine(home, "rn-bug", "drained restart", T0 + 30 * MIN);
  const status = formatRequestStatus(readRestartRequest(home), T0);
  assert.match(status, /: queued \(tip abc1234def, needs server-restart, .*window 2026-11-19T13:00:00\.000Z \(in 3h 00m\), drain deadline 20 min after the window opens\)/);
  assert.match(status, /queued: no lead is asked/);
  assert.doesNotMatch(status, /runner held list/, "review L1: held is null by design while queued: no runner-unknown warning");
  const req0 = readRestartRequest(home);
  assert.match(formatRequestStatus({ ...req0, state: "requested" }, T0), /runner held list: unknown/, "an open request with no held list still warns");
  abortRestartRequest(home, { by: "rn-ove", reason: "not needed", now: T0 + 70 * MIN });
  w.now = T0 + 71 * MIN;
  assert.equal((await loop.tick()).state, "aborted");
  await loop.tick();
  assert.equal(w.sends().length, 0, "abort on queued: 0 lead messages");
  assert.deepEqual(w.logs().length, 1, "one team-log abort line");
  assert.match(w.logs()[0], /aborted: aborted by rn-ove: not needed/);
  assert.equal(w.drainSets.length, 0);
  assert.equal(w.fires, 0);
});

test("idea-674 DC2: a second --window request coalesces (tip latest, tips[], needs union, scope widens, deadline max)", () => {
  const home = tmp();
  const a = queue(home, { scope: "team", deadlineMin: 20 });
  const b = queue(home, { tip: "fff0000aaa", needs: "build, server-restart", now: T0 + MIN, deadlineMin: 10 });
  assert.equal(b.id, a.id, "same request, never refused");
  assert.equal(b.state, "queued");
  assert.equal(b.tip, "fff0000aaa");
  assert.deepEqual(b.tips, [TIP, "fff0000aaa"]);
  assert.equal(b.needs, "server-restart,build");
  assert.equal(b.scope, "all", "team + all -> all");
  assert.equal(b.deadlineMin, 20, "the longer drain wins");
  assert.equal(b.windowAt, a.windowAt, "the window does not move");
  const c = queue(home, { tip: TIP, now: T0 + 2 * MIN });
  assert.deepEqual(c.tips, [TIP, "fff0000aaa"], "a repeated tip is recorded once");
  assert.equal(c.tip, TIP, "tip = latest requested");
  assert.match(c.events.at(-1).text, /tip abc1234def folded in by rn-ove \(was fff0000aaa\)/);
  const h2 = tmp();
  queue(h2, { scope: "team" });
  assert.equal(queue(h2, { scope: "team", team: "other" }).scope, "all", "two Squads' team requests widen to all");
  const h3 = tmp();
  queue(h3, { scope: "team" });
  assert.equal(queue(h3, { scope: "team" }).scope, "team", "same Squad stays team");
  assert.match(formatRequestStatus(readRestartRequest(home), T0), /batched tips: abc1234def, fff0000aaa \(restarting to abc1234def\)/);
});

test("idea-674 DC3: at windowAt the loop steps queued -> requested -> draining in one tick, deadline = now + deadlineMin, asks go out", async () => {
  const home = tmp();
  const w = windowWorld(home);
  queue(home, { deadlineMin: 25 });
  queue(home, { tip: "fff0000aaa", needs: "build", deadlineMin: 10, now: T0 + MIN }); // max(25, 10) = 25
  const loop = w.loop();
  await loop.tick();
  assert.equal(w.calls.length, 0);
  logLine(home, "rn-bug", "drained restart", W13 - 5 * MIN); // before the window: not this request's drain
  const open = W13 + 7 * MIN; // the server was down at 13:00 sharp: the drain still gets its full window from now
  w.now = open;
  assert.equal((await loop.tick()).state, "draining");
  const req = readRestartRequest(home);
  assert.equal(req.requestedAt, new Date(open).toISOString());
  assert.equal(req.deadline, new Date(open + 25 * MIN).toISOString());
  assert.deepEqual(w.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ui"]);
  assert.match(w.sends()[0][2], /tip fff0000aaa, needs server-restart,build/);
  assert.match(w.sends()[0][2], /~25 min/);
  assert.ok(w.logs().some((t) => /window 2026-11-19T13:00:00\.000Z open: draining for fff0000aaa \(batched tips abc1234def, fff0000aaa\)/.test(t)));
  assert.deepEqual(w.drainSets, [req.id], "the runner drain is held from the window on");
  assert.equal(req.drained["rn-bug"], undefined, "a drain logged before the window does not count");
  assert.match(formatRequestStatus(req, open), /window 2026-11-19T13:00:00\.000Z; drain started 2026-11-19T13:07:00\.000Z/);
  w.now = open + MIN;
  logLine(home, "rn-bug", "drained restart fff0000aaa", w.now);
  logLine(home, "rn-ui", "drained restart", w.now);
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);
});

test("idea-674 DC4: --urgent drains at once; it promotes an open queued request (tips folded, fresh deadline); reason optional", async () => {
  const home = tmp();
  assert.equal(readRestartRequest(home), null);
  const u = request(home, { urgent: true, reason: "security fix", deadlineMin: 5 });
  assert.equal(u.state, "requested");
  assert.equal(u.urgent, true);
  assert.equal(u.urgentReason, "security fix");
  assert.equal(u.deadline, new Date(T0 + 5 * MIN).toISOString());
  assert.equal(requestHoldsDrain(u, T0), true);
  assert.match(formatRequestStatus(u, T0), /requested .*\n {2}reason: security fix/);

  const h2 = tmp();
  const w = windowWorld(h2);
  const q = queue(h2, { needs: "server-restart" });
  const p = request(h2, { tip: "fff0000aaa", needs: "build", reason: "server broken", deadlineMin: 10, now: T0 + 30 * MIN });
  assert.equal(p.id, q.id, "promoted, not a second request");
  assert.equal(p.state, "requested");
  assert.deepEqual(p.tips, [TIP, "fff0000aaa"]);
  assert.equal(p.tip, "fff0000aaa");
  assert.equal(p.needs, "server-restart,build");
  assert.equal(p.urgentReason, "server broken");
  assert.equal(p.deadline, new Date(T0 + 40 * MIN).toISOString());
  assert.equal(p.requestedAt, new Date(T0 + 30 * MIN).toISOString());
  assert.match(formatRequestStatus(p, T0 + 30 * MIN), /promoted from the 2026-11-19T13:00:00\.000Z window at 2026-11-19T10:30:00\.000Z/);
  w.now = T0 + 30 * MIN;
  assert.equal((await w.loop().tick()).state, "draining", "drains immediately, not at the window");
  assert.equal(w.sends().length, 2);
  assert.equal(w.drainSets.length, 1);
});

test("immediate requests fold while requested and draining; logs for any folded tip count", async () => {
  const home = tmp();
  const w = windowWorld(home);
  const loop = w.loop();
  const first = request(home, { scope: "team" });
  assert.equal(first.state, "requested");
  assert.equal(first.deadlineMin, 30);
  assert.throws(() => queue(home), /cannot schedule --window/);
  const second = request(home, { tip: "second", needs: "build", reason: "ship it", deadlineMin: 45 });
  assert.equal(second.id, first.id);
  assert.equal(second.deadline, first.deadline);
  assert.equal(second.scope, "all");
  assert.equal((await loop.tick()).state, "draining");
  assert.throws(() => queue(home), /cannot schedule --window/);
  w.now += MIN;
  logLine(home, "rn-bug", "drained restart second", w.now);
  logLine(home, "rn-ui", "drained restart unrelated", w.now);
  const third = request(home, { tip: "third", needs: "runner-restart", deadlineMin: 5, now: w.now });
  assert.equal(third.state, "draining");
  assert.equal(third.deadline, new Date(w.now + 5 * MIN).toISOString());
  assert.equal(third.needs, "server-restart,build,runner-restart");
  assert.equal(third.tip, "third");
  assert.deepEqual(request(home, { tip: "third", now: w.now }).tips, [TIP, "second", "third"]);
  assert.match(formatRequestStatus(third), /ship it/);
  assert.equal((await loop.tick()).state, "draining");
  assert.ok(readRestartRequest(home).drained["rn-bug"]);
  logLine(home, "rn-ui", `drained restart ${TIP}`, w.now);
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);
  assert.equal(w.sends().length, 2);
});

test("ready and firing freeze the parent and chain a single durable successor with a fresh deadline after cooldown", async () => {
  const home = tmp();
  const w = windowWorld(home);
  const parent = request(home);
  writeFileSync(requestPath(home), JSON.stringify({ current: { ...parent, state: "ready" } }));
  assert.throws(() => queue(home), /cannot schedule --window/);
  const next = request(home, { tip: "second", deadlineMin: 10 });
  assert.equal(next.state, "chained");
  assert.equal(requestHoldsDrain(next), false);
  assert.equal(next.deadline, undefined);
  assert.equal(next.afterId, parent.id);
  assert.match(formatRequestStatus(next), /drains after rr-/);
  assert.equal((await w.loop().tick()).state, "firing");
  assert.throws(() => queue(home), /cannot schedule --window/);
  w.now += MIN;
  const folded = request(home, { tip: "third", needs: "build", reason: "latest", now: w.now });
  assert.equal(folded.id, next.id);
  assert.deepEqual(folded.tips, ["second", "third"]);
  assert.equal(folded.needs, "server-restart,build");
  assert.equal(folded.reason, "latest");
  assert.equal(readRestartRequest(home).tip, TIP);
  assert.match(formatRequestStatus(readRestartRequest(home)), /next: .*tip third/);
  w.now += 15 * MIN;
  writeResult(home, w.now, { ok: true });
  assert.equal((await w.loop().tick()).state, "queued");
  const doc = JSON.parse(readFileSync(requestPath(home), "utf8"));
  assert.deepEqual(doc.history.map((r) => [r.id, r.state, r.next]), [[parent.id, "done", undefined]]);
  assert.equal(doc.current.id, next.id);
  assert.equal(doc.current.tip, "third");
  assert.equal(doc.current.cooldownUntil, new Date(w.now + 15 * MIN).toISOString());
  assert.equal(doc.current.deadline, new Date(w.now + 25 * MIN).toISOString());
  assert.ok(!w.drainSets.includes(next.id));
  w.agents = [OVE];
  w.now += 15 * MIN + 1000;
  assert.equal((await w.loop().tick()).state, "firing");
  assert.equal(readRestartRequest(home).deadline, new Date(w.now + 10 * MIN).toISOString());
  assert.equal(w.drainSets.at(-1), next.id);
  assert.equal((await w.loop().tick()).state, "firing", "old result must not finish the new fire");
  writeResult(home, w.now, { ok: true });
  assert.equal((await w.loop().tick()).state, "done");
  assert.equal(w.fires, 2);
});

test("abort or failed fire cancels the chain", async () => {
  for (const manual of [true, false]) {
    const home = tmp();
    const w = world(home, { agents: [OVE], fireResult: { ok: false, error: "failed" } });
    const parent = request(home);
    writeFileSync(requestPath(home), JSON.stringify({ current: { ...parent, state: "ready" } }));
    request(home, { tip: "second" });
    if (manual) abortRestartRequest(home);
    else await w.loop().tick();
    assert.equal((await w.loop().tick()).state, "aborted");
    assert.equal(readRestartRequest(home).next.state, "aborted");
    assert.equal(w.fires, manual ? 0 : 1);
  }
});

test("idea-674: a queued request with no valid windowAt aborts on its first step (no ask, no drain), never drains early", () => {
  const req = { id: "rr-x", tip: TIP, requestedBy: "owner", createdAt: new Date(T0).toISOString(), state: "queued", deadlineMin: 30, asked: {} };
  const acts = stepRequest(req, { now: T0, leads: [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }] });
  assert.equal(req.state, "aborted");
  assert.deepEqual(acts.map((a) => a.kind), ["log"]);
  const q = { id: "rr-y", tip: TIP, requestedBy: "owner", createdAt: new Date(T0).toISOString(), state: "queued", windowAt: new Date(W13).toISOString(), deadlineMin: 30 };
  assert.deepEqual(stepRequest(q, { now: W13 - 1, leads: [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }] }), [], "leads passed in anyway: still no ask");
  assert.equal(q.state, "queued");
  assert.deepEqual(q.asked, {});
});

// ---- idea-674 RW2: the CLI (--urgent / --reason, output, help) -----------------------------------------------------------

test("idea-674 RW2: --window opts in, --urgent is optional, reasons work in either mode", async () => {
  const { parseArgs, commandRestart } = await import("../cli/vs.mjs");
  const f = parseArgs(["restart", "request", TIP, "--urgent", "--reason", "security fix"]);
  assert.equal(f.urgent, true);
  assert.equal(f.reason, "security fix");
  const home = tmp();
  const env = { VIBESQUAD_HOME: home };
  const opts = (extra = {}) => ({ teams: TEAMS, env, hasOwnerProof: () => true, now: () => T0, ...extra });
  const cap = async (fn) => {
    const out = []; const err = [];
    const o = process.stdout.write; const e = process.stderr.write;
    process.stdout.write = (s) => { out.push(String(s)); return true; };
    process.stderr.write = (s) => { err.push(String(s)); return true; };
    try { await fn(); } finally { process.stdout.write = o; process.stderr.write = e; }
    return { out: out.join(""), err: err.join("") };
  };
  assert.equal(parseArgs(["restart", "request", "--window", TIP]).window, true);
  await assert.rejects(commandRestartRequest({ _: ["request", TIP], urgent: true, reason: "  " }, opts()), /--reason needs text/);
  assert.equal(readRestartRequest(home), null, "a refused --reason records nothing");

  let r = await cap(() => commandRestartRequest({ _: ["request", TIP], needs: "server-restart", window: true, reason: "later" }, opts()));
  assert.match(r.out, /restart request rr-\S+: queued \(tip abc1234def, needs server-restart,.*window 2026-11-19T13:00:00\.000Z \(in 3h 00m\)/);
  assert.match(r.out, /queued: no lead is asked and the runner holds nothing until the window opens/);
  assert.equal(readRestartRequest(home).reason, "later");
  r = await cap(() => commandRestartRequest({ _: ["request", "fff0000aaa"], needs: "build", window: true }, opts()));
  assert.match(r.out, /restart request rr-\S+: queued \(tip fff0000aaa, needs server-restart,build,/);
  assert.match(r.out, /batched tips: abc1234def, fff0000aaa/);
  r = await cap(() => commandRestartRequest({ _: ["status"] }, opts()));
  assert.match(r.out, /: queued \(tip fff0000aaa.*window 2026-11-19T13:00:00\.000Z \(in 3h 00m\)/);
  assert.match(r.out, /batched tips: abc1234def, fff0000aaa/);
  // A manual vs restart while queued warns that the window still fires.
  r = await cap(() => commandRestart({}, { env, teams: TEAMS, hasOwnerProof: () => true, drainGuard: () => ({ pending: [] }), heldList: async () => null, spawnFn: () => 4321, confirmStart: null }));
  assert.match(r.err, /is queued for the restart window 2026-11-19T13:00:00\.000Z; this manual restart goes ahead now, and the window will still drain/);

  r = await cap(() => commandRestartRequest({ _: ["request", "abc9999"], urgent: true, reason: "server broken" }, opts()));
  assert.match(r.out, /restart request rr-\S+: requested \(tip abc9999, needs server-restart,build,.*deadline 2026-11-19T10:30:00\.000Z/);
  assert.match(r.out, /promoted from the 2026-11-19T13:00:00\.000Z window/);
  assert.match(r.out, /reason: server broken/);
  const req = readRestartRequest(home);
  assert.deepEqual([req.state, req.urgent, req.urgentReason], ["requested", true, "server broken"]);
  r = await cap(() => commandRestartRequest({ _: ["request", TIP], reason: "merged" }, opts()));
  assert.match(r.out, /restart request rr-\S+: requested \(tip abc1234def,/);
  assert.match(r.out, /reason: merged/);
  assert.match(r.out, /tip abc1234def folded in by owner/);

  const doc = JSON.parse(readFileSync(requestPath(home), "utf8"));
  doc.current.state = "firing";
  writeFileSync(requestPath(home), JSON.stringify(doc));
  r = await cap(() => commandRestartRequest({ _: ["request", "next"] }, opts()));
  assert.match(r.out, /chained .*drains after rr-/);
  assert.doesNotMatch(r.out, /draining NOW|undefined|NaN/);
  assert.equal(readRestartRequest(home).next.tip, "next");

  const h2 = tmp();
  r = await cap(() => commandRestartRequest({ _: ["request", TIP] }, opts({ env: { VIBESQUAD_HOME: h2, VS_RESTART_WINDOWS: "nope" } })));
  assert.match(r.out, /restart request rr-\S+: requested \(tip abc1234def,.*deadline 2026-11-19T10:30:00\.000Z/);
  assert.equal(r.err, "");
  assert.doesNotMatch(r.out, /queued/);
  r = await cap(() => commandRestartRequest({ _: ["request", TIP], window: true }, opts({ env: { VIBESQUAD_HOME: tmp(), VS_RESTART_WINDOWS: "nope" } })));
  assert.match(r.err, /VS_RESTART_WINDOWS="nope" is not a comma list of HH:MM UTC times; using the default windows 13:00, 21:00Z/);

  const h3 = tmp();
  await cap(() => commandRestartRequest({ _: ["request", TIP], window: true }, opts({ env: { VIBESQUAD_HOME: h3, VS_RESTART_WINDOWS: "10:30" } })));
  assert.equal(readRestartRequest(h3).windowAt, "2026-11-19T10:30:00.000Z", "VS_RESTART_WINDOWS steers the window");
  r = await cap(() => commandRestartRequest({ _: ["abort"] }, opts({ env: { VIBESQUAD_HOME: h3 } })));
  assert.match(r.out, /restart request rr-\S+: aborted/);
  assert.match(r.out, /no lead had been asked yet, so none is messaged/);

  const h4 = tmp();
  const cooledOpts = opts({ env: { VIBESQUAD_HOME: h4 }, now: () => T0 + MIN });
  // A pre-upgrade document with a successful request and no top-level finish time.
  writeFileSync(requestPath(h4), JSON.stringify({ current: { state: "done", result: { ok: true, finishedAt: new Date(T0).toISOString() } } }));
  r = await cap(() => commandRestartRequest(parseArgs(["request", TIP, "--needs", "server-restart"]), cooledOpts));
  assert.match(r.out, /queued .*cooldown until 2026-11-19T10:15:00\.000Z/);
  const queued = readRestartRequest(h4);
  r = await cap(() => commandRestartRequest(parseArgs(["request", "urgent-tip", "--urgent", "--needs", "runner-restart"]), cooledOpts));
  assert.match(r.out, /restart request rr-\S+: requested \(tip urgent-tip, needs server-restart,runner-restart,/);
  assert.match(r.out, /promoted from cooldown until 2026-11-19T10:15:00\.000Z/);
  const urgent = readRestartRequest(h4);
  assert.deepEqual([urgent.id, urgent.state, urgent.tip, urgent.needs], [queued.id, "requested", "urgent-tip", "server-restart,runner-restart"]);
});

test("idea-674 RW2: vs --help documents --urgent/--reason and the windows", () => {
  const src = readFileSync(new URL("../cli/vs.mjs", import.meta.url), "utf8");
  assert.match(src, /vs restart request <tip> \[--deadline <min, default 30>\] \[--needs <Live-Needs tokens>\] \[--team-only\] \[--window\] \[--reason "<why>"\] \[--urgent\]/);
  assert.match(src, /--window queues for the next fixed UTC window \(13:00Z \/ 21:00Z; VS_RESTART_WINDOWS/);
});

test("idea-1370 / idea-1406: no-build request with a stale build-stamp auto-adds build and runs sync", async () => {
  const home = tmp();
  const lad = tmp();
  const env = rtEnv(lad);
  mkdirSync(env.VIBESQUAD_RUNTIME_DIR, { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"), JSON.stringify({ commit: "dbe0206911112222333344445555666677778888" }));

  // 1) createRestartRequest marks `autoBuild: true` when stamp != tip without mutating `req.needs` (S3 RC1).
  const req = createRestartRequest(home, { tip: "42c0e32d", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, env });
  assert.equal(req.autoBuild, true, "expected autoBuild: true on stale build-stamp");
  assert.equal(req.needs, "server-restart", `req.needs must not be mutated, got ${req.needs}`);
  assert.equal(needsBuild(req.needs), false);
  assert.ok(req.events.some((e) => /marked autoBuild/.test(e.text)));

  // 2) Even if a request was created without `build` (e.g. stamp matched or absent at creation, then stale at fire),
  // the loop marks `autoBuild: true` before firing without mutating `req.needs` and invokes sync(req).
  const home2 = tmp();
  const calls = [];
  let syncs = 0;
  createRestartRequest(home2, { tip: "42c0e32d", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, stamp: null });
  assert.equal(needsBuild(readRestartRequest(home2).needs), false);
  let now = T0;
  const loop = createRestartRequestLoop({
    home: home2,
    env,
    teams: () => TEAMS,
    now: () => now,
    listAgents: async () => [OVE, BUG],
    heldList: async () => null,
    runVs: async (args) => { calls.push(args); return { ok: true }; },
    sync: async (r) => { syncs++; return { ok: true, commit: `${r.tip}0000`, built: true }; },
    fire: async () => ({ ok: true }),
    stampOf: () => ({ commit: "dbe0206911112222333344445555666677778888" }),
  });
  await loop.tick();
  now = T0 + MIN;
  logLine(home2, "rn-bug", "drained restart 42c0e32d", now);
  await loop.tick();
  assert.equal(syncs, 1, "loop marked autoBuild and ran sync before firing");
  assert.equal(readRestartRequest(home2).autoBuild, true);
  assert.equal(readRestartRequest(home2).needs, "server-restart");
});

test("idea-1406: restart completion compares build-stamp.commit to requested tip; mismatch is restart-done FAILED with both shas, never ok", async () => {
  const home = tmp();
  const calls = [];
  let now = T0;
  let currentStamp = { commit: "dbe0206911112222333344445555666677778888" };
  const loop = createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => now,
    listAgents: async () => [OVE, BUG],
    heldList: async () => null,
    runVs: async (args) => { calls.push(args); return { ok: true }; },
    // Simulate a sync that claimed ok (e.g. external bug) so fire runs, then build-stamp on disk still mismatches.
    sync: async () => ({ ok: true, commit: "42c0e32d11112222333344445555666677778888", built: true }),
    fire: async () => ({ ok: true }),
    stampOf: () => currentStamp,
  });
  createRestartRequest(home, { tip: "42c0e32d", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build,server-restart", urgent: true, now: T0, stamp: currentStamp });
  await loop.tick();
  now = T0 + MIN;
  logLine(home, "rn-bug", "drained restart 42c0e32d", now);
  await loop.tick();
  assert.equal(readRestartRequest(home).state, "firing");

  // Restart script reports ok:true, but runtime build-stamp is STILL at dbe02069 instead of 42c0e32d!
  now = T0 + 3 * MIN;
  writeResult(home, T0 + 2 * MIN, { ok: true });
  const step = await loop.tick();
  assert.equal(step.state, "aborted", "must never report done/ok on build-stamp mismatch");
  const req = readRestartRequest(home);
  assert.equal(req.result.ok, false);
  assert.equal(req.result.degraded, true);
  assert.match(req.abortReason, /restart-done FAILED/);
  assert.match(req.abortReason, /dbe0206/);
  assert.match(req.abortReason, /42c0e32/);
  const logs = calls.filter((c) => c[0] === "log" && c[1] === "restart-feedback").map((c) => c[2]);
  assert.ok(!logs.some((l) => /^restart-done\s+42c0e32d/.test(l)), `must not log ok restart-done: ${logs.join("\n")}`);
  assert.ok(logs.some((l) => l.startsWith("restart-done FAILED") && l.includes("dbe0206") && l.includes("42c0e32")), logs.join("\n"));

  // Now verify matching stamp DOES complete as done + ok:true.
  const homeOk = tmp();
  const matchStamp = { commit: "42c0e32d11112222333344445555666677778888" };
  let now2 = T0;
  const loopOk = createRestartRequestLoop({
    home: homeOk,
    teams: () => TEAMS,
    now: () => now2,
    listAgents: async () => [OVE, BUG],
    heldList: async () => null,
    runVs: async () => ({ ok: true }),
    sync: async () => ({ ok: true, commit: matchStamp.commit, built: false }),
    fire: async () => ({ ok: true }),
    stampOf: () => matchStamp,
  });
  createRestartRequest(homeOk, { tip: "42c0e32d", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", urgent: true, now: T0, stamp: matchStamp });
  await loopOk.tick();
  now2 = T0 + MIN;
  logLine(homeOk, "rn-bug", "drained restart 42c0e32d", now2);
  await loopOk.tick();
  now2 = T0 + 3 * MIN;
  writeResult(homeOk, T0 + 2 * MIN, { ok: true });
  assert.equal((await loopOk.tick()).state, "done");
  assert.equal(readRestartRequest(homeOk).result.ok, true);
});

test("ideas 1406/2615: runSyncAsync guards folded tips, runs the selected sync and bootstraps from a stale checkout", async () => {
  const repo = tmp();
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "master");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  const srcRoot = path.resolve(import.meta.dirname, "..");
  for (const d of ["server", "runner", "cli"]) cpSync(path.join(srcRoot, d), path.join(repo, d), { recursive: true, filter: (p) => !p.includes("node_modules") });
  const bootstrap = path.join(repo, "server", "restart-sync.mjs");
  rmSync(bootstrap);
  writeFileSync(path.join(repo, "server", "marker.txt"), "old");
  git("add", ".");
  git("commit", "-qm", "base");
  const oldSha = git("rev-parse", "HEAD");

  // Create a newer commit on branch `ahead` and a diverged commit on `diverged`, while `master` stays behind AND dirty.
  git("checkout", "-qb", "ahead");
  writeFileSync(path.join(repo, "server", "marker.txt"), "new-at-tip");
  cpSync(path.join(srcRoot, "server", "restart-sync.mjs"), bootstrap);
  // idea-2615: neither the stale checkout nor the running server knows this entry or dependency hook.
  const script = path.join(repo, "server", "sync-runtime.mjs");
  writeFileSync(script, readFileSync(script, "utf8").replace("TRACKED_ENTRIES = Object.freeze([",
    'TRACKED_ENTRIES = Object.freeze(["scripts/tip-only.mjs",'));
  mkdirSync(path.join(repo, "scripts"));
  writeFileSync(path.join(repo, "scripts", "tip-only.mjs"), "tip-only");
  const deps = path.join(repo, "server", "deps-sync.mjs");
  writeFileSync(deps, `
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    export const DEPS_INCOMPLETE_MARKER = ".vs-deps-incomplete";
    export const MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS = 30_000;
    export function withMainDepsLock(_repoRoot, fn) { return fn(null); }
    export async function withMainDepsLockAsync(_repoRoot, fn) { return fn(null); }
    export function installedLockMatches() { return true; }
    export function ensureMainNodeModules({ repoRoot, commit, env }) {
      if (!existsSync(join(env.VIBESQUAD_RUNTIME_DIR, "sync.lock"))) throw new Error("missing runtime lock");
      writeFileSync(join(env.VIBESQUAD_HOME, "deps-ran"), JSON.stringify({ repoRoot, commit }));
    }
  `);
  git("add", ".");
  git("commit", "-qm", "tip");
  const tipSha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/master", tipSha);

  git("checkout", "-qb", "diverged", oldSha);
  writeFileSync(path.join(repo, "server", "marker.txt"), "diverged");
  appendFileSync(script, '\nthrow new Error("unmerged sync code executed");\n');
  git("add", ".");
  git("commit", "-qm", "diverged");
  const divergedSha = git("rev-parse", "HEAD");
  git("checkout", "-q", "master");

  // Dirty the shared main checkout (simulating other lanes' dirty docs/files).
  writeFileSync(path.join(repo, "server", "marker.txt"), "dirty-main-checkout");
  const desktop = path.join(repo, "src-tauri", "runtime");
  mkdirSync(desktop, { recursive: true });
  writeFileSync(path.join(desktop, "build-stamp.json"), "other-lane-build");

  const lad = tmp();
  const env = { ...process.env, ...rtEnv(lad), VIBESQUAD_HOME: tmp(), XDG_CACHE_HOME: tmp() };
  mkdirSync(env.VIBESQUAD_RUNTIME_DIR, { recursive: true });
  mkdirSync(path.join(env.VIBESQUAD_HOME, "runner", "agents"), { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"), JSON.stringify({ commit: oldSha, repo: path.join(repo, ".git") }));

  const depMarker = path.join(env.VIBESQUAD_HOME, "deps-ran");
  env.VIBESQUAD_SYNC_FORCE = env.VIBESQUAD_IGNORE_DRAIN = "1";
  const unmerged = await runSyncAsync({ env, tip: divergedSha });
  assert.match(unmerged.reason, /not an ancestor of refs/);
  const unknown = await runSyncAsync({ env, tip: tipSha, ancestors: ["bad-ref"] });
  assert.match(unknown.reason, /earlier folded tip bad-ref is not a known commit/);
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  const record = path.join(env.VIBESQUAD_HOME, `restart-${startedAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(record, JSON.stringify({ startedAt, finishedAt: startedAt, ok: false, deferred: { held: 1, leads: [] } }));
  const drain = await runSyncAsync({ env, tip: tipSha });
  assert.match(drain.reason, /coordinated drain/);
  rmSync(record);

  // 1) Folded request with diverged earlier tip -> refused loudly, old runtime stamp preserved.
  const badFold = await runSyncAsync({ env, tip: tipSha.slice(0, 8), ancestors: [divergedSha.slice(0, 8)] });
  assert.equal(badFold.ok, false);
  assert.match(badFold.reason, /folded tips diverge/);
  assert.equal(JSON.parse(readFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"), "utf8")).commit, oldSha);

  assert.equal(existsSync(depMarker), false, "guard refusals never run tip dependencies");

  // 2) Valid folded request [oldSha -> tipSha] with dirty main checkout -> builds in clean ~/.cache worktree, main checkout untouched!
  const okFold = await runSyncAsync({ env, tip: tipSha.slice(0, 8), ancestors: [oldSha.slice(0, 8)] });
  assert.equal(okFold.ok, true, okFold.reason);
  assert.equal(okFold.commit, tipSha);
  assert.equal(git("rev-parse", "HEAD"), oldSha, "main checkout HEAD never fast-forwarded");
  assert.equal(readFileSync(path.join(repo, "server", "marker.txt"), "utf8"), "dirty-main-checkout", "main checkout dirty file untouched");
  assert.equal(readFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "server", "marker.txt"), "utf8"), "new-at-tip");
  assert.equal(JSON.parse(readFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"), "utf8")).commit, tipSha);

  const extra = path.join(env.VIBESQUAD_RUNTIME_DIR, "scripts", "tip-only.mjs");
  assert.equal(readFileSync(extra, "utf8"), "tip-only");
  assert.deepEqual(JSON.parse(readFileSync(depMarker)), { repoRoot: repo, commit: tipSha });
  rmSync(extra);
  rmSync(depMarker);

  // 3) M2: Reverse fold order (descendant tipSha requested first, ancestor oldSha folded second) -> picks descendant tipSha!
  const homeRev = tmp();
  createRestartRequest(homeRev, { tip: tipSha.slice(0, 8), requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build", now: T0 });
  const foldedRev = createRestartRequest(homeRev, { tip: oldSha.slice(0, 8), requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", now: T0 + MIN });
  assert.equal(foldedRev.tip, oldSha.slice(0, 8));
  assert.deepEqual(foldedAncestors(foldedRev), [tipSha.slice(0, 8)]);
  const okRev = await runSyncAsync({ env, tip: foldedRev.tip, ancestors: foldedAncestors(foldedRev) });
  assert.equal(okRev.ok, true, okRev.reason);
  assert.equal(okRev.commit, tipSha, "reverse-order fold still builds the descendant tip");
  assert.equal(readFileSync(extra, "utf8"), "tip-only");
  assert.equal(JSON.parse(readFileSync(depMarker)).commit, tipSha);
  // The pre-upgrade server still invokes its checkout CLI. Its old list copies server/ (including
  // the bootstrap), but misses the new script. A build request after that restart repairs the same SHA.
  const fresh = { ...env, ...rtEnv(tmp()), VIBESQUAD_HOME: tmp(), VIBESQUAD_SYNC_FORCE: "", VIBESQUAD_IGNORE_DRAIN: "" };
  mkdirSync(path.join(fresh.VIBESQUAD_HOME, "runner", "agents"), { recursive: true });
  execFileSync(process.execPath, [script, "--tip", tipSha], { cwd: repo, env: fresh });
  const installed = fresh.VIBESQUAD_RUNTIME_DIR;
  const missing = path.join(installed, "scripts", "tip-only.mjs");
  assert.equal(existsSync(missing), false);
  assert.equal(existsSync(path.join(fresh.VIBESQUAD_HOME, "deps-ran")), false);
  const restarted = await import(pathToFileURL(path.join(installed, "server", "restart-request.mjs")).href);
  const repair = await restarted.runSyncAsync({ env: fresh, tip: tipSha });
  assert.equal(repair.ok, true, repair.reason);
  assert.equal(readFileSync(missing, "utf8"), "tip-only");
  assert.equal(JSON.parse(readFileSync(path.join(fresh.VIBESQUAD_HOME, "deps-ran"))).commit, tipSha);
  assert.equal(readFileSync(path.join(desktop, "build-stamp.json"), "utf8"), "other-lane-build");
  // A trusted commit whose module fails to load must never fall back to the working tree's sync.
  git("update-ref", "refs/remotes/origin/master", divergedSha);
  const broken = await runSyncAsync({ env, tip: divergedSha });
  assert.match(broken.reason, /unmerged sync code executed/);
  assert.equal(JSON.parse(readFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"))).commit, tipSha);
  assert.deepEqual(readdirSync(path.join(env.XDG_CACHE_HOME, "vibesquad-sync-worktrees")), []);
});

test("idea-1406 (Hub4 #5): explicit --needs build works unchanged; auto-add only adds and never removes needs", async () => {
  const matchStamp = { commit: "42c0e32d11112222333344445555666677778888" };
  const staleStamp = { commit: "dbe0206911112222333344445555666677778888" };

  // Explicit --needs build with matching stamp keeps `build` and still runs sync.
  const home1 = tmp();
  const r1 = createRestartRequest(home1, { tip: "42c0e32d", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build,runner-restart", urgent: true, now: T0, stamp: matchStamp });
  assert.equal(r1.needs, "build,runner-restart");

  // Stale stamp with multiple existing needs sets `autoBuild: true` and never mutates `req.needs` (S3 RC1).
  const home2 = tmp();
  const r2 = createRestartRequest(home2, { tip: "42c0e32d", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart,runner-restart,frontend-reload", urgent: true, now: T0, stamp: staleStamp });
  assert.equal(r2.needs, "server-restart,runner-restart,frontend-reload");
  assert.equal(r2.autoBuild, true);

  // Explicit --needs build with stale stamp stays unchanged (no duplicate build).
  const home3 = tmp();
  const r3 = createRestartRequest(home3, { tip: "42c0e32d", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build,server-restart", urgent: true, now: T0, stamp: staleStamp });
  assert.equal(r3.needs, "build,server-restart");
});

test("idea-1406 (Hub4 #6): back-compat with already-queued on-disk request file (rr-03a9 format with tip 7b4ed5a5)", async () => {
  const home = tmp();
  const tip = "7b4ed5a5";
  const oldStamp = { commit: "dbe0206911112222333344445555666677778888" };
  const newStamp = { commit: "7b4ed5a5aab501a25e3ee7ad1c92f19aefa1e2df" };
  // Write the exact current on-disk JSON schema produced by pre-deploy code (queued rr-03a9 without `build` in needs).
  const onDisk = {
    version: 1,
    current: {
      id: "rr-20261201000000-03a9",
      tip,
      tips: [tip],
      requestedBy: "rn-ove",
      team: "vibesquad",
      lane: "vibesquad",
      needs: "server-restart",
      scope: "all",
      createdAt: "2026-12-01T00:00:00.000Z",
      deadlineMin: 30,
      urgent: false,
      windowAt: "2026-12-01T13:00:00.000Z",
      deadline: "2026-12-01T13:30:00.000Z",
      state: "queued",
      asked: {},
      drained: {},
      gone: {},
      held: null,
      events: [{ at: "2026-12-01T00:00:00.000Z", text: "queued by rn-ove for the restart window 2026-12-01T13:00:00.000Z (drain deadline 30 min after it)" }],
    },
    history: [],
  };
  writeFileSync(requestPath(home), JSON.stringify(onDisk, null, 2) + "\n");

  let now = Date.parse("2026-12-01T12:00:00.000Z");
  let activeStamp = oldStamp;
  const order = [];
  const loop = createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => now,
    listAgents: async () => [OVE, BUG],
    heldList: async () => null,
    runVs: async () => ({ ok: true }),
    sync: async (r) => { order.push(["sync", r.tip]); activeStamp = newStamp; return { ok: true, commit: newStamp.commit, built: true }; },
    fire: async (r) => { order.push(["fire", r.tip]); return { ok: true }; },
    stampOf: () => activeStamp,
  });

  // Parses cleanly and stays queued before windowAt.
  assert.equal(readRestartRequest(home).id, "rr-20261201000000-03a9");
  assert.equal((await loop.tick()).state, "queued");

  // Window opens -> drains -> marks autoBuild -> syncs 7b4ed5a5 -> fires -> completes done.
  now = Date.parse("2026-12-01T13:00:00.000Z");
  assert.equal((await loop.tick()).state, "draining");
  now = Date.parse("2026-12-01T13:02:00.000Z");
  logLine(home, "rn-bug", `drained restart ${tip}`, now);
  assert.equal((await loop.tick()).state, "firing");
  assert.deepEqual(order, [["sync", tip], ["fire", tip]]);
  assert.equal(readRestartRequest(home).autoBuild, true);
  assert.equal(needsBuild(readRestartRequest(home).needs), false);

  now = Date.parse("2026-12-01T13:05:00.000Z");
  writeResult(home, Date.parse("2026-12-01T13:03:00.000Z"), { ok: true });
  assert.equal((await loop.tick()).state, "done");
  assert.equal(readRestartRequest(home).result.ok, true);
});

test("idea-1406 L3: branch-name tip compares build-stamp against req.sync.commit instead of re-resolving local refs at done", async () => {
  const repo = tmp();
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "master");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(repo, "a.txt"), "v1");
  git("add", ".");
  git("commit", "-qm", "c1");
  const c1 = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/master", c1);

  writeFileSync(path.join(repo, "a.txt"), "v2");
  git("add", ".");
  git("commit", "-qm", "c2");
  const c2 = git("rev-parse", "HEAD");

  // 1) Sync resolved origin/master -> c1, then origin/master moved to c2 before done -> still done/ok (no false FAILED).
  const home1 = tmp();
  let t1 = T0;
  const stamp1 = { commit: c1, repo: path.join(repo, ".git") };
  const loop1 = createRestartRequestLoop({
    home: home1,
    listAgents: async () => [BUG],
    teams: () => TEAMS,
    runVs: async () => ({ ok: true }),
    fire: async () => ({ ok: true, out: "launched" }),
    sync: async () => ({ ok: true, commit: c1, built: true }),
    stampOf: () => stamp1,
    now: () => t1,
  });
  createRestartRequest(home1, { tip: "origin/master", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build", urgent: true, now: T0 });
  await loop1.tick();
  t1 = T0 + MIN;
  logLine(home1, "rn-bug", "drained restart origin/master", t1);
  await loop1.tick(); // syncs to c1 and fires
  assert.equal(readRestartRequest(home1).sync.commit, c1);

  // Move origin/master to c2 before restart completes.
  git("update-ref", "refs/remotes/origin/master", c2);
  t1 = T0 + 3 * MIN;
  writeResult(home1, T0 + 2 * MIN, { ok: true });
  assert.equal((await loop1.tick()).state, "done", "moved origin/master ref must not cause false FAILED");
  assert.equal(readRestartRequest(home1).result.ok, true);

  // 2) If runtime stamp is c2 (matching moved ref) while req.sync.commit was c1 -> FAILED because stamp != req.sync.commit.
  const home2 = tmp();
  let t2 = T0;
  const loop2 = createRestartRequestLoop({
    home: home2,
    listAgents: async () => [BUG],
    teams: () => TEAMS,
    runVs: async () => ({ ok: true }),
    fire: async () => ({ ok: true, out: "launched" }),
    sync: async () => ({ ok: true, commit: c1, built: true }),
    stampOf: () => ({ commit: c2, repo: path.join(repo, ".git") }),
    now: () => t2,
  });
  createRestartRequest(home2, { tip: "origin/master", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build", urgent: true, now: T0 });
  await loop2.tick();
  t2 = T0 + MIN;
  logLine(home2, "rn-bug", "drained restart origin/master", t2);
  await loop2.tick();
  t2 = T0 + 3 * MIN;
  writeResult(home2, T0 + 2 * MIN, { ok: true });
  assert.equal((await loop2.tick()).state, "aborted");
  const failed = readRestartRequest(home2);
  assert.equal(failed.result.ok, false);
  assert.match(failed.abortReason, /FAILED \(build-stamp mismatch/);
  assert.equal(failed.result.expectedTip, c1);
});

test("idea-1420 L-b & L-c: runSyncAsync forwards res.warnings into restart state/events and checks tip on mixed sha+branch folds", async () => {
  const repo = tmp();
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "master");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  mkdirSync(path.join(repo, "server"), { recursive: true });
  writeFileSync(path.join(repo, "server", "marker.txt"), "base");
  git("add", ".");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");

  writeFileSync(path.join(repo, "server", "sync-runtime.mjs"), `
    export function runSync({ env = process.env } = {}) {
      const mode = env.TEST_SYNC_MODE || "warn";
      if (mode === "wrong-commit") {
        return { synced: true, commit: "1111111111111111111111111111111111111111", built: false };
      }
      return {
        synced: true,
        commit: env.TEST_SYNC_COMMIT,
        built: false,
        warnings: ["package-lock.json at tip differs from installed shared node_modules"],
      };
    }
  `);
  git("add", ".");
  git("commit", "-qm", "tip");
  const tipSha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/master", tipSha);

  const env = { ...process.env, ...rtEnv(tmp()), VIBESQUAD_HOME: tmp(), XDG_CACHE_HOME: tmp(), TEST_SYNC_COMMIT: tipSha };
  mkdirSync(env.VIBESQUAD_RUNTIME_DIR, { recursive: true });
  mkdirSync(path.join(env.VIBESQUAD_HOME, "runner", "agents"), { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"), JSON.stringify({ commit: baseSha, repo: path.join(repo, ".git") }));

  // L-b: runSyncAsync passes res.warnings through on a successful sync.
  const warned = await runSyncAsync({ env, tip: tipSha });
  assert.equal(warned.ok, true, warned.reason);
  assert.deepEqual(warned.warnings, ["package-lock.json at tip differs from installed shared node_modules"]);

  // L-b: restart loop records sync warnings in doc.current.sync.warnings and restart events.
  const home = tmp();
  let t = T0;
  const loop = createRestartRequestLoop({
    home,
    listAgents: async () => [BUG],
    teams: () => TEAMS,
    runVs: async () => ({ ok: true }),
    fire: async () => ({ ok: true, out: "launched" }),
    sync: async () => warned,
    stampOf: () => ({ commit: baseSha, repo: path.join(repo, ".git") }),
    now: () => t,
  });
  createRestartRequest(home, { tip: tipSha, requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build", urgent: true, now: T0 });
  await loop.tick();
  t = T0 + MIN;
  logLine(home, "rn-bug", `drained restart ${tipSha}`, t);
  await loop.tick();
  const afterSync = readRestartRequest(home);
  assert.deepEqual(afterSync.sync.warnings, warned.warnings);
  assert.ok(
    afterSync.events.some((e) => e.text.includes("package-lock.json at tip differs")),
    `expected sync warning in restart events, got: ${JSON.stringify(afterSync.events)}`,
  );

  // L-c: mixed fold (branch name + sha) still rejects a mismatched synced commit.
  const badMixed = await runSyncAsync({
    env: { ...env, TEST_SYNC_MODE: "wrong-commit" },
    tip: "master",
    ancestors: [baseSha.slice(0, 8)],
  });
  assert.equal(badMixed.ok, false, "mixed branch+sha fold must reject mismatched synced commit");
  assert.match(badMixed.reason, /does not match requested tip/);

  // L-c: mixed fold (branch name + sha) accepts when synced commit matches the resolved branch tip.
  const okMixed = await runSyncAsync({
    env,
    tip: "master",
    ancestors: [baseSha.slice(0, 8)],
  });
  assert.equal(okMixed.ok, true, okMixed.reason);
  assert.equal(okMixed.commit, tipSha);
});

test("idea-1420 M1 & L2: runSyncAsync pins branch names before sync (survives mid-sync branch move, rejects wrong commit and unknown refs)", async () => {
  const repo = tmp();
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "master");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  mkdirSync(path.join(repo, "server"), { recursive: true });
  writeFileSync(path.join(repo, "server", "sync-runtime.mjs"), `
    import { execFileSync } from "node:child_process";
    import { writeFileSync } from "node:fs";
    export function runSync({ repoRoot, tip, env = process.env } = {}) {
      if (env.TEST_RAN_MARKER) writeFileSync(env.TEST_RAN_MARKER, String(tip ?? ""));
      if (env.TEST_MOVE_BRANCH_TO) {
        execFileSync("git", ["-C", repoRoot, "update-ref", "refs/heads/master", env.TEST_MOVE_BRANCH_TO], { stdio: "ignore" });
      }
      return {
        synced: true,
        commit: env.TEST_SYNC_RETURN || tip,
        built: false,
      };
    }
  `);
  git("add", ".");
  git("commit", "-qm", "tip1");
  const tip1Sha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/master", tip1Sha);

  // Create a newer commit on a side branch that will be moved onto `master` mid-sync.
  git("checkout", "-qb", "next");
  writeFileSync(path.join(repo, "server", "later.txt"), "later");
  git("add", ".");
  git("commit", "-qm", "tip2");
  const tip2Sha = git("rev-parse", "HEAD");
  git("checkout", "-q", "master");

  const env = { ...process.env, ...rtEnv(tmp()), VIBESQUAD_HOME: tmp(), XDG_CACHE_HOME: tmp() };
  mkdirSync(env.VIBESQUAD_RUNTIME_DIR, { recursive: true });
  mkdirSync(path.join(env.VIBESQUAD_HOME, "runner", "agents"), { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"), JSON.stringify({ commit: tip1Sha, repo: path.join(repo, ".git") }));

  // M1: branch moves while sync is running -> restart still accepted with the original pinned commit.
  const moved = await runSyncAsync({
    env: { ...env, TEST_MOVE_BRANCH_TO: tip2Sha },
    tip: "master",
  });
  assert.equal(git("rev-parse", "master"), tip2Sha, "fake sync moved master during the run");
  assert.equal(moved.ok, true, moved.reason);
  assert.equal(moved.commit, tip1Sha);

  // Reset master back to tip1Sha and verify a sync returning a genuinely different commit is still refused.
  git("update-ref", "refs/heads/master", tip1Sha);
  const wrong = await runSyncAsync({
    env: { ...env, TEST_SYNC_RETURN: tip2Sha },
    tip: "master",
  });
  assert.equal(wrong.ok, false, "sync returning a different commit must be refused");
  assert.match(wrong.reason, /does not match requested tip/);

  // L2: unresolvable ref is refused before the sync child starts, naming the ref.
  const marker = path.join(tmp(), "sync-ran");
  const badTip = await runSyncAsync({
    env: { ...env, TEST_RAN_MARKER: marker },
    tip: "no-such-branch-xyz",
  });
  assert.equal(badTip.ok, false);
  assert.match(badTip.reason, /no-such-branch-xyz/);
  assert.equal(existsSync(marker), false, "unresolvable tip must refuse before starting sync child");

  const badAnc = await runSyncAsync({
    env: { ...env, TEST_RAN_MARKER: marker },
    tip: "master",
    ancestors: ["no-such-ancestor-xyz"],
  });
  assert.equal(badAnc.ok, false);
  assert.match(badAnc.reason, /no-such-ancestor-xyz/);
  assert.equal(existsSync(marker), false, "unresolvable ancestor must refuse before starting sync child");
});

test("idea-2631: duplicate restart request for same target commit joins in-flight request and reports result to both requesters; different commit or extra needs is not swallowed", async () => {
  // 1) Same target commit while firing -> joins first request (no chained second drain), reports done to both requesters.
  const home = tmp();
  const w = world(home, { agents: [OVE] });
  const r1 = request(home, { tip: "ccf82785abc123", requestedBy: "rn-ove", needs: "server-restart", now: T0 });
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);

  const r2 = createRestartRequest(home, {
    tip: "ccf82785", // short sha prefix of the same commit
    requestedBy: "rn-ove2",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: T0 + 10_000,
  });
  assert.equal(r2.id, r1.id, "duplicate request for same commit joins the firing request");
  assert.equal(readRestartRequest(home).next, undefined, "no chained second drain created");

  writeResult(home, T0 + 20_000, { ok: true });
  w.now = T0 + 30_000;
  assert.equal((await loop.tick()).state, "done");
  assert.equal(w.fires, 1, "only one restart fired");
  const sends = w.sends().map((c) => c[1]);
  assert.ok(sends.includes("rn-ove"), "first requester notified");
  assert.ok(sends.includes("rn-ove2"), "joined second requester also notified");

  // 2) Same target commit during firing, but needing MORE (build or runner-restart) -> NOT swallowed, chains normally.
  const home2 = tmp();
  const w2 = world(home2, { agents: [OVE] });
  const f1 = request(home2, { tip: "ccf82785", requestedBy: "rn-ove", needs: "server-restart", now: T0 });
  assert.equal((await w2.loop().tick()).state, "firing");
  const fMore = createRestartRequest(home2, {
    tip: "ccf82785",
    requestedBy: "rn-ove2",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart,runner-restart",
    urgent: true,
    now: T0 + 10_000,
  });
  assert.notEqual(fMore.id, f1.id, "request needing runner-restart must not be swallowed");
  assert.equal(fMore.state, "chained");

  // 3) Different commit during firing -> NOT swallowed, chains normally.
  const home3 = tmp();
  const w3 = world(home3, { agents: [OVE] });
  const d1 = request(home3, { tip: "ccf82785", requestedBy: "rn-ove", needs: "server-restart", now: T0 });
  assert.equal((await w3.loop().tick()).state, "firing");
  const dDiff = createRestartRequest(home3, {
    tip: "deadbeef1234",
    requestedBy: "rn-ove2",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: T0 + 10_000,
  });
  assert.notEqual(dDiff.id, d1.id, "request for different commit must not be swallowed");
  assert.equal(dDiff.state, "chained");

  // 4) Same commit folded while draining -> second requester also notified when done.
  const home4 = tmp();
  const w4 = world(home4, { agents: [OVE, BUG] });
  const p1 = request(home4, { tip: "ccf82785", requestedBy: "rn-ove", needs: "server-restart", now: T0 });
  const loop4 = w4.loop();
  assert.equal((await loop4.tick()).state, "draining");
  const p2 = createRestartRequest(home4, {
    tip: "ccf82785",
    requestedBy: "rn-ove2",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: T0 + 10_000,
  });
  assert.equal(p2.id, p1.id);
  logLine(home4, "rn-bug", "drained restart ccf82785", T0 + 20_000);
  w4.now = T0 + 30_000;
  assert.equal((await loop4.tick()).state, "firing");
  writeResult(home4, T0 + 40_000, { ok: true });
  w4.now = T0 + 50_000;
  assert.equal((await loop4.tick()).state, "done");
  assert.ok(w4.sends().some((c) => c[1] === "rn-ove2" && /restart-done/.test(c[2])), "folded second requester notified");
});

test("idea-2631 M1: branch-name tips (e.g. 'master') do not join an in-flight request; they chain normally", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE] });
  const r1 = request(home, { tip: "master", requestedBy: "rn-ove", needs: "server-restart", now: T0 });
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "firing");

  const r2 = createRestartRequest(home, {
    tip: "master",
    requestedBy: "rn-ove2",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: T0 + 10 * MIN,
  });
  assert.notEqual(r2.id, r1.id, "branch-name tip must not join an in-flight request");
  assert.equal(r2.state, "chained", "branch-name tip chains a successor request");
  assert.equal(readRestartRequest(home).next?.id, r2.id);
});

test("idea-2631 M2: when sync is refused or a request aborts, every joined/folded requester is told once", async () => {
  // 1) Sync refused with a folded/joined second requester -> both rn-ove and rn-ove2 get the refusal notice once.
  const home = tmp();
  const w = buildWorld(home, { ok: false, reason: "refused: working tree not clean" });
  const r1 = request(home, { tip: "abc1234def", requestedBy: "rn-ove", needs: "build,server-restart", now: T0 });
  assert.equal((await w.loop.tick()).state, "draining");
  const r2 = createRestartRequest(home, {
    tip: "abc1234def",
    requestedBy: "rn-ove2",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "build,server-restart",
    urgent: true,
    now: T0 + 5_000,
  });
  assert.equal(r2.id, r1.id);
  logLine(home, "rn-bug", "drained restart abc1234def", T0 + 10_000);
  w.now = T0 + 20_000;
  await w.loop.tick();
  assert.equal(readRestartRequest(home).state, "aborted");
  const toOve = w.calls.filter((c) => c[0] === "send" && c[1] === "rn-ove");
  const toOve2 = w.calls.filter((c) => c[0] === "send" && c[1] === "rn-ove2");
  assert.equal(toOve.length, 1, "primary requester told once on sync refusal");
  assert.equal(toOve2.length, 1, "joined/folded second requester told once on sync refusal");
  assert.match(toOve2[0][2], /runtime NOT updated/);

  // 2) Sync refused when a prompted lead (rn-bug) ALSO folded as a requester -> rn-bug is told once, not twice.
  const home2 = tmp();
  const w2 = buildWorld(home2, { ok: false, reason: "refused: dirty tree" });
  request(home2, { tip: "abc1234def", requestedBy: "rn-ove", needs: "build,server-restart", now: T0 });
  assert.equal((await w2.loop.tick()).state, "draining");
  createRestartRequest(home2, {
    tip: "abc1234def",
    requestedBy: "rn-bug",
    team: "vibesquad",
    lane: "bug",
    needs: "build,server-restart",
    urgent: true,
    now: T0 + 5_000,
  });
  logLine(home2, "rn-bug", "drained restart abc1234def", T0 + 10_000);
  w2.now = T0 + 20_000;
  await w2.loop.tick();
  // rn-bug received 1 ask when draining started, and must receive exactly 1 close/refusal send (not 2).
  const bugCloseSends = w2.calls.filter((c) => c[0] === "send" && c[1] === "rn-bug" && !/draining|please drain|Restart request .* from rn-ove/.test(c[2]));
  assert.equal(bugCloseSends.length, 1, `prompted lead that also joined must be told once on sync refusal, got ${bugCloseSends.length}`);

  // 3) Request aborted by owner -> both primary and joined/folded requesters are told once.
  const home3 = tmp();
  const w3 = world(home3, { agents: [OVE, BUG] });
  request(home3, { tip: "ccf82785", requestedBy: "rn-ove", needs: "server-restart", now: T0 });
  const loop3 = w3.loop();
  assert.equal((await loop3.tick()).state, "draining");
  createRestartRequest(home3, {
    tip: "ccf82785",
    requestedBy: "rn-ove2",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    urgent: true,
    now: T0 + 5_000,
  });
  abortRestartRequest(home3, { by: "owner", reason: "cancelled", now: T0 + 10_000 });
  w3.now = T0 + 15_000;
  await loop3.tick();
  assert.equal(w3.sends().filter((c) => c[1] === "rn-ove").length, 1, "primary requester told once on abort");
  assert.equal(w3.sends().filter((c) => c[1] === "rn-ove2").length, 1, "joined/folded requester told once on abort");
});

test("u10-followups: runSyncAsync resolves hex-looking branch names via refs/heads/ for tip and ancestors", async () => {
  const repo = tmp();
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "master");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  mkdirSync(path.join(repo, "server"), { recursive: true });
  writeFileSync(path.join(repo, "server", "sync-runtime.mjs"), `
    import { execFileSync } from "node:child_process";
    import { writeFileSync } from "node:fs";
    export function runSync({ repoRoot, tip, ancestors = [], env = process.env } = {}) {
      if (env.TEST_CAPTURED_ARGS) {
        writeFileSync(env.TEST_CAPTURED_ARGS, JSON.stringify({ tip, ancestors }));
      }
      if (env.TEST_MOVE_HEX_BRANCH_TO) {
        execFileSync("git", ["-C", repoRoot, "update-ref", "refs/heads/deadbeef", env.TEST_MOVE_HEX_BRANCH_TO], { stdio: "ignore" });
      }
      return {
        synced: true,
        commit: tip,
        built: false,
      };
    }
  `);
  git("add", ".");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  git("branch", "cafebabe", baseSha);

  writeFileSync(path.join(repo, "server", "tip1.txt"), "tip1");
  git("add", ".");
  git("commit", "-qm", "tip1");
  const tip1Sha = git("rev-parse", "HEAD");
  git("branch", "deadbeef", tip1Sha);
  git("update-ref", "refs/remotes/origin/master", tip1Sha);

  git("checkout", "-qb", "next");
  writeFileSync(path.join(repo, "server", "tip2.txt"), "tip2");
  git("add", ".");
  git("commit", "-qm", "tip2");
  const tip2Sha = git("rev-parse", "HEAD");
  git("checkout", "-q", "master");

  const env = { ...process.env, ...rtEnv(tmp()), VIBESQUAD_HOME: tmp(), XDG_CACHE_HOME: tmp() };
  mkdirSync(env.VIBESQUAD_RUNTIME_DIR, { recursive: true });
  mkdirSync(path.join(env.VIBESQUAD_HOME, "runner", "agents"), { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_RUNTIME_DIR, "build-stamp.json"), JSON.stringify({ commit: baseSha, repo: path.join(repo, ".git") }));

  // Hex-looking branch names ("deadbeef" tip, "cafebabe" ancestor) must resolve via refs/heads/ to their commit SHAs
  // before spawning sync, so mid-sync branch movement still matches the pinned SHA.
  const capturedPath = path.join(tmp(), "captured.json");
  const hexBranch = await runSyncAsync({
    env: { ...env, TEST_CAPTURED_ARGS: capturedPath, TEST_MOVE_HEX_BRANCH_TO: tip2Sha },
    tip: "deadbeef",
    ancestors: ["cafebabe"],
  });
  assert.equal(hexBranch.ok, true, hexBranch.reason);
  assert.equal(hexBranch.commit, tip1Sha);
  assert.equal(git("rev-parse", "refs/heads/deadbeef"), tip2Sha, "fake sync advanced deadbeef mid-run");
  const captured = JSON.parse(readFileSync(capturedPath, "utf8"));
  assert.equal(captured.tip, tip1Sha, "hex-looking tip branch was pinned to its commit SHA");
  assert.deepEqual(captured.ancestors, [baseSha], "hex-looking ancestor branch was pinned to its commit SHA");

  // A genuine hex commit SHA (not a branch name) still passes through and succeeds.
  const literalSha = await runSyncAsync({ env, tip: tip1Sha.slice(0, 10) });
  assert.equal(literalSha.ok, true, literalSha.reason);
  assert.equal(literalSha.commit, tip1Sha);
});

test("idea-4011 M1: cancelled request A replaced by B never retries drain.set(A) or sends drain ask for A", async () => {
  // Case 1: drain.set(A) returns 409, A is cancelled and B is queued before retry -> no second set(A), no send(A).
  {
    const home = tmp();
    const events = [];
    const reqA = request(home, { tip: "aaaa1111" });
    let reqB = null;
    const loop = createRestartRequestLoop({
      home,
      teams: () => TEAMS,
      now: () => T0,
      sleep: async () => {},
      drainAdmitTimeoutMs: 5000,
      drainAdmitIntervalMs: 10,
      listAgents: async () => [OVE, BUG, UI],
      heldList: async () => null,
      runVs: async (args) => {
        if (args[0] === "send") events.push(`send(${args[2].includes(reqA.id) ? "A" : "B"})`);
        return { ok: true };
      },
      drain: {
        set: async (r) => {
          events.push(`set(${r.id === reqA.id ? "A" : "B"})`);
          if (r.id === reqA.id && !reqB) {
            abortRestartRequest(home, { by: "owner", reason: "superseded", now: T0 + 100 });
            reqB = createRestartRequest(home, { tip: "bbbb2222", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", window: true, now: T0 + 200 });
            events.push("B queued");
          }
          return { status: 409, body: { error: "restart gate closed", until: T0 + 30_000 } };
        },
        clear: async (id) => { events.push(`clear(${id === reqA.id ? "A" : id})`); },
      },
    });
    const res = await loop.tick();
    assert.equal(res.dropped, true);
    assert.deepEqual(events, ["set(A)", "B queued"], "no retry set(A) and no send(A) after B takes over");
    assert.equal(readRestartRequest(home).id, reqB.id);
    assert.equal(readRestartRequest(home).state, "queued");
  }

  // Case 2: drain.set(A) returns 200 while A is cancelled and B is queued in-flight -> clear(A) runs, no send(A).
  {
    const home = tmp();
    const events = [];
    const reqA = request(home, { tip: "aaaa1111" });
    let reqB = null;
    const loop = createRestartRequestLoop({
      home,
      teams: () => TEAMS,
      now: () => T0,
      sleep: async () => {},
      listAgents: async () => [OVE, BUG, UI],
      heldList: async () => null,
      runVs: async (args) => {
        if (args[0] === "send") events.push(`send(${args[2].includes(reqA.id) ? "A" : "B"})`);
        return { ok: true };
      },
      drain: {
        set: async (r) => {
          events.push(`set(${r.id === reqA.id ? "A" : "B"})`);
          if (r.id === reqA.id && !reqB) {
            abortRestartRequest(home, { by: "owner", reason: "superseded", now: T0 + 100 });
            reqB = createRestartRequest(home, { tip: "bbbb2222", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", window: true, now: T0 + 200 });
            events.push("B queued");
          }
          return { status: 200 };
        },
        clear: async (id) => { events.push(`clear(${id === reqA.id ? "A" : id})`); },
      },
    });
    const res = await loop.tick();
    assert.equal(res.dropped, true);
    assert.deepEqual(events, ["set(A)", "B queued", "clear(A)"], "stale accepted drain is cleared and no send(A) is emitted");
  }

  // Case 3: A is cancelled and B queued between two queued drain asks -> second send(A) is dropped.
  {
    const home = tmp();
    const events = [];
    const reqA = request(home, { tip: "aaaa1111" });
    let reqB = null;
    let firstSend = true;
    const loop = createRestartRequestLoop({
      home,
      teams: () => TEAMS,
      now: () => T0,
      listAgents: async () => [OVE, BUG, UI],
      heldList: async () => null,
      runVs: async (args) => {
        if (args[0] === "send") {
          events.push(`send(${args[2].includes(reqA.id) ? "A" : "B"})`);
          if (firstSend) {
            firstSend = false;
            abortRestartRequest(home, { by: "owner", reason: "superseded", now: T0 + 100 });
            reqB = createRestartRequest(home, { tip: "bbbb2222", requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "server-restart", window: true, now: T0 + 200 });
            events.push("B queued");
          }
        }
        return { ok: true };
      },
    });
    await loop.tick();
    assert.deepEqual(events, ["send(A)", "B queued"], "queued drain ask send(A) is dropped after B replaces A");
    assert.equal(readRestartRequest(home).id, reqB.id);
  }
});
