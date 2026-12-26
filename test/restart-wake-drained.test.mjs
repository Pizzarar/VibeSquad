// idea-1407: after a machine-wide restart (done or failed/refused), every lead the request asked to hold that is still alive
// gets an idempotent wake (prompted leads, laggards that were prompted, leads that logged their own drain). Dead/archived
// leads are not resurrected; they are reported in restart-done's woken/skipped counts with reasons.
// idea-1856: a lead auto-drained or held off without ever being prompted (quiet) held nothing: no prompt, the log line only
// (counted "not asked"). The requester is told the outcome once, without "lift your hold".
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createRestartRequest,
  createRestartRequestLoop,
  formatRequestStatus,
  liveLeads,
  readRestartRequest,
  requestPath,
  stepRequest,
} from "../server/restart-request.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-1407-")); dirs.push(d); return d; };

const TEAMS = [
  { id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }, { id: "ui" }, { id: "ade" }, { id: "ops" }] },
  { id: "other", name: "Other", hub: "other", lanes: [{ id: "other" }] },
];
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const MIN = 60_000;
const TIP = "abc1234def";
const ag = (id, team, lane, role = "lead", extra = {}) => ({
  id,
  title: `${id} · t`,
  status: "idle",
  cwd: "",
  labels: { team, lane, role, ...extra },
  createdAt: "2026-12-01T00:00:00Z",
});
const OVE = ag("rn-ove", "vibesquad", "vibesquad");
const BUG = ag("rn-bug", "vibesquad", "bug-chaser");
const UI = ag("rn-ui", "vibesquad", "ui");
const ADE = ag("rn-ade", "vibesquad", "ade");
const OPS = ag("rn-ops", "vibesquad", "ops");
const OTH = ag("rn-oth", "other", "other");
const W_UI = ag("rn-w-ui", "vibesquad", "ui", "worker", { "vs.parent": "rn-ui" });
const W_ADE = ag("rn-w-ade", "vibesquad", "ade", "worker", { "vs.parent": "rn-ade" });
const W_BUG = ag("rn-w-bug", "vibesquad", "bug-chaser", "worker", { "vs.parent": "rn-bug" });
const W_OPS = ag("rn-w-ops", "vibesquad", "ops", "worker", { "vs.parent": "rn-ops" });
const W_OTH = ag("rn-w-oth", "other", "other", "worker", { "vs.parent": "rn-oth" });
const shells = (...ids) => ({ ids, work: Object.fromEntries(ids.map((id, n) => [id, [{ pid: 300 + n, cmd: "npm test" }]])) });
const NO_HELD = () => ({ ids: [], work: {} });

function logLine(home, team, agent, text, ms) {
  const dir = path.join(home, "teams", team);
  mkdirSync(dir, { recursive: true });
  appendFileSync(
    path.join(dir, "log.jsonl"),
    JSON.stringify({ ts: new Date(ms).toISOString(), agent, lane: "x", type: "metric", text: `restart-feedback: ${text}` }) + "\n",
  );
}

function writeResult(home, startMs, rec) {
  const at = new Date(startMs).toISOString();
  writeFileSync(
    path.join(home, `restart-${at.replace(/[:.]/g, "-")}.json`),
    JSON.stringify({ startedAt: at, finishedAt: at, dryRun: false, errors: [], ...rec }),
  );
}

function world(home, { agents = [OVE, BUG, UI], held = NO_HELD(), fireResult = { ok: true }, syncResult = null, stamp = null } = {}) {
  const w = { now: T0, agents, held, calls: [], fires: 0, stamp };
  w.loop = () => createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => w.now,
    listAgents: async () => w.agents,
    heldList: async () => w.held,
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    fire: async () => { w.fires++; return typeof fireResult === "function" ? fireResult() : fireResult; },
    ...(syncResult ? { sync: async () => (typeof syncResult === "function" ? syncResult() : syncResult) } : {}),
    stampOf: () => w.stamp,
  });
  w.sends = () => w.calls.filter((c) => c[0] === "send");
  w.logs = () => w.calls.filter((c) => c[0] === "log").map((c) => c[2]);
  return w;
}

const request = (home, extra = {}) => createRestartRequest(home, {
  tip: TIP,
  requestedBy: "rn-ove",
  team: "vibesquad",
  lane: "vibesquad",
  needs: "server-restart",
  urgent: true,
  now: T0,
  ...extra,
});

test("idea-1407 x idea-1856: prompted leads alive after restart are woken (including other Squads); archived skipped; never-prompted not woken", async () => {
  const home = tmp();
  // BUG, OPS, OTH hold a suite -> prompted; UI holds nothing -> auto-drained without a prompt (quiet).
  const w = world(home, { agents: [OVE, BUG, UI, OPS, OTH, W_BUG, W_OPS, W_OTH], held: shells("rn-w-bug", "rn-w-ops", "rn-w-oth") });
  const { id } = request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "draining");
  assert.deepEqual(w.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ops", "rn-oth"], "only the holding lanes are asked");
  w.held = NO_HELD(); // the suites finish: the prompted leads are auto-drained without a turn
  w.now += MIN;
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);
  assert.ok(w.sends().every((c) => c[3] === "--server-ping"));
  const asks = w.sends().length;

  // After restart, OPS was archived (no longer in live agents), while BUG, UI and OTH are alive.
  w.agents = [OVE, BUG, UI, OTH];
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  const wakes = w.sends().slice(asks).filter((c) => c[1] !== "rn-ove");
  assert.deepEqual(wakes.map((c) => c[1]).sort(), ["rn-bug", "rn-oth"], "alive prompted leads across Squads are woken; archived OPS and never-prompted UI are not");
  assert.ok(wakes.every((c) => /^restart-done: .*Lift your background-suite hold/.test(c[2]) && c[3] === "--server-ping"));
  assert.ok(
    w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 2, skipped 2: 1 not asked, 1 archived]`),
    w.logs().join("\n"),
  );
  const req = readRestartRequest(home);
  assert.deepEqual(req.wake.woken.sort(), ["rn-bug", "rn-oth"]);
  assert.deepEqual(req.wake.skipped, [{ leadId: "rn-ui", reason: "not asked" }, { leadId: "rn-ops", reason: "archived" }]);
  assert.match(formatRequestStatus(req, w.now), /wake: 2 woken, 2 skipped \(1 not asked, 1 archived\)/);
});

test("idea-1407 x idea-1856: prompted deadline laggards are woken (the held-off one is asked past its grace); never-prompted leads are not", async () => {
  const home = tmp();
  // UI has a real shell (prompted), ADE has an unprobed holder (holdoff + quiet: true), BUG is auto-drained.
  const w = world(home, {
    agents: [OVE, BUG, UI, ADE, W_UI, W_ADE],
    held: {
      ids: ["rn-w-ui", "rn-w-ade"],
      work: { "rn-w-ui": [{ pid: 101, cmd: "npm test" }], "rn-w-ade": [] },
    },
  });
  const { id } = request(home, { deadlineMin: 1 });
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "draining");
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ui"], "only UI was prompted; BUG auto-drained, ADE held off");
  assert.ok(readRestartRequest(home).asked["rn-ade"].holdoff && readRestartRequest(home).asked["rn-ade"].quiet);

  // The deadline passes before UI drains and while ADE is still held off (both are deadline laggards).
  w.now = T0 + 2 * MIN;
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(readRestartRequest(home).readyReason, "deadline");
  const asksCount = w.sends().length;
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ui", "rn-ade"], "ADE's ask went out once its probe grace ran out");

  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  const wakes = w.sends().slice(asksCount);
  assert.deepEqual(wakes.map((c) => c[1]), ["rn-ui", "rn-ade", "rn-ove"], "both prompted laggards, then the requester; auto-drained BUG not woken");
  assert.ok(wakes.slice(0, 2).every((c) => /^restart-done: .*Lift your background-suite hold/.test(c[2])));
  assert.ok(
    w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 2, skipped 1: 1 not asked]`),
    w.logs().join("\n"),
  );

  // A holdoff laggard that STILL has quiet:true at done time (never prompted) gets no prompt.
  const at = new Date(T0).toISOString();
  const holdoffReq = {
    id: "rr-holdoff-lag",
    tip: TIP,
    requestedBy: "owner",
    createdAt: at,
    deadline: new Date(T0 + 30_000).toISOString(),
    state: "done",
    asked: { "rn-ade": { team: "vibesquad", lane: "ade", askedAt: at, quiet: true, holdoff: at } },
    drained: {},
    gone: {},
  };
  const hActs = stepRequest(holdoffReq, {
    now: T0 + MIN,
    leads: [{ leadId: "rn-ade", team: "vibesquad", lane: "ade" }],
  });
  assert.deepEqual(hActs.filter((a) => a.kind === "send"), [], "quiet holdoff laggard is not woken (owner requested: no requester send)");
  assert.equal(hActs.filter((a) => a.kind === "log").length, 1, "the team-log line stays");
});

test("idea-1407: lead dead before the restart and still archived after it is not resurrected, only reported", async () => {
  const home = tmp();
  const w = world(home, {
    agents: [OVE, BUG, UI, W_UI, W_BUG],
    held: shells("rn-w-ui", "rn-w-bug"),
  });
  const { id } = request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "draining");
  assert.deepEqual(w.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ui"]);
  // BUG dies/is archived before the restart fires; UI logs drained and finishes its suite.
  w.agents = [OVE, UI, W_UI];
  w.held = NO_HELD();
  w.now = T0 + MIN;
  logLine(home, "vibesquad", "rn-ui", `drained restart ${TIP}`, w.now);
  assert.equal((await loop.tick()).state, "firing");
  assert.ok(readRestartRequest(home).gone["rn-bug"], "rn-bug marked gone before restart");

  // Restart succeeds; rn-bug is still archived (absent from live agents).
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  const wakes = w.sends().slice(2);
  assert.deepEqual(wakes.map((c) => c[1]), ["rn-ui", "rn-ove"], "dead-and-archived rn-bug is NOT resurrected");
  assert.ok(
    w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 1, skipped 1: 1 gone]`),
    w.logs().join("\n"),
  );
  const req = readRestartRequest(home);
  assert.deepEqual(req.wake.skipped, [{ leadId: "rn-bug", reason: "gone" }]);
});

test("idea-1407: wake is idempotent across repeated ticks, stepRequest re-calls, and handoff deduplication (no double wake)", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W_BUG], held: shells("rn-w-bug") });
  request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "draining");
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-bug"]);
  w.held = NO_HELD();
  w.now += MIN;
  assert.equal((await loop.tick()).state, "firing");
  // BUG hands off to BUG2 during the restart (BUG2 was not in req.asked; BUG was).
  const BUG2 = ag("rn-bug2", "vibesquad", "bug-chaser");
  w.agents = [OVE, BUG2, UI];
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  assert.deepEqual(w.sends().slice(1).map((c) => c[1]).sort(), ["rn-bug2", "rn-ove"], "BUG routed to live successor BUG2 once; never-prompted UI not woken");
  const afterDoneCalls = w.calls.length;

  // Repeated ticks and direct stepRequest re-calls never double-wake.
  w.now += MIN;
  await loop.tick();
  await loop.tick();
  assert.equal(w.calls.length, afterDoneCalls, "no double wake on subsequent ticks");

  const req = readRestartRequest(home);
  assert.deepEqual(stepRequest(req, { now: w.now, leads: [{ leadId: "rn-bug2", team: "vibesquad", lane: "bug-chaser" }] }), []);

  // Even when BOTH old lead and successor are in req.asked (old lead archived after restart), successor is woken strictly once.
  const at = new Date(T0).toISOString();
  const handoffReq = {
    id: "rr-dedup",
    tip: TIP,
    requestedBy: "owner",
    createdAt: at,
    deadline: new Date(T0 + 30 * MIN).toISOString(),
    state: "done",
    asked: {
      "rn-bug": { team: "vibesquad", lane: "bug-chaser", askedAt: at, promptedAt: at, auto: at },
      "rn-bug2": { team: "vibesquad", lane: "bug-chaser", askedAt: at, promptedAt: at, auto: at },
    },
    drained: { "rn-bug": at, "rn-bug2": at },
    gone: {},
  };
  const acts = stepRequest(handoffReq, {
    now: T0 + MIN,
    leads: [{ leadId: "rn-bug2", team: "vibesquad", lane: "bug-chaser" }],
  });
  assert.deepEqual(acts.filter((a) => a.kind === "send").map((a) => a.leadId), ["rn-bug2"], "successor woken strictly once");
  assert.deepEqual(handoffReq.wake.skipped, [{ leadId: "rn-bug", reason: "superseded" }]);
});

test("idea-1407 x idea-1856: failed or refused restart wakes the prompted leads with a FAILED note, never the never-prompted ones", async () => {
  const start = async (w) => {
    request(w.home, w.extra);
    const l = w.loop();
    assert.equal((await l.tick()).state, "draining");
    w.held = NO_HELD();
    w.now += MIN;
    return l;
  };
  // 1) Launch refused
  const home1 = tmp();
  const w1 = Object.assign(world(home1, { agents: [OVE, BUG, UI, W_UI], held: shells("rn-w-ui"), fireResult: { ok: false, error: "refused: drain guard" } }), { home: home1 });
  const l1 = await start(w1);
  assert.equal((await l1.tick()).state, "firing");
  w1.now += MIN;
  assert.equal((await l1.tick()).state, "aborted");
  const s1 = w1.sends().slice(1);
  assert.deepEqual(s1.map((c) => c[1]), ["rn-ui", "rn-ove"], "prompted UI and the requester; auto-drained BUG not woken");
  assert.match(s1[0][2], /FAILED.*lift your background-suite hold/);
  assert.match(s1[1][2], /^Restart request rr-\S+ \(tip [^)]+\), which you requested, FAILED: vs restart did not launch.*No restart is pending from it\.$/);
  assert.doesNotMatch(s1[1][2], /lift/i);

  // 2) Restart result ok:false (failed)
  const home2 = tmp();
  const w2 = Object.assign(world(home2, { agents: [OVE, BUG, UI, W_UI], held: shells("rn-w-ui") }), { home: home2 });
  const l2 = await start(w2);
  assert.equal((await l2.tick()).state, "firing");
  writeResult(home2, w2.now, { ok: false, errors: ["runner did not come back"] });
  w2.now += MIN;
  assert.equal((await l2.tick()).state, "aborted");
  const s2 = w2.sends().slice(1);
  assert.deepEqual(s2.map((c) => c[1]), ["rn-ui", "rn-ove"], "prompted UI and the requester on a failed restart");
  assert.ok(s2.every((c) => /FAILED/.test(c[2]) && /runner did not come back/.test(c[2])), JSON.stringify(s2));

  // 3) Pre-fire sync refused (--needs build): the requester gets its needs-you, not a second close notice.
  const home3 = tmp();
  const w3 = Object.assign(world(home3, {
    agents: [OVE, BUG, UI, W_UI],
    held: shells("rn-w-ui"),
    syncResult: { ok: false, reason: "dirty working tree" },
    stamp: { commit: "11111112222222" },
  }), { home: home3, extra: { needs: "build,server-restart" } });
  const l3 = await start(w3);
  assert.equal((await l3.tick()).state, "firing"); // stepRequest -> firing, then sync refusal aborts inside the same tick
  assert.equal(readRestartRequest(home3).state, "aborted");
  const s3 = w3.sends().slice(1);
  assert.deepEqual(s3.filter((c) => c[1] !== "rn-ove").map((c) => c[1]), ["rn-ui"], "only the prompted lead gets the FAILED note");
  assert.ok(/restart-done FAILED/.test(s3.find((c) => c[1] === "rn-ui")[2]));
  assert.equal(s3.filter((c) => c[1] === "rn-ove").length, 1, "the requester is told once (its needs-you)");
});

test("idea-1407 x idea-1856: old-format on-disk request docs (firing with quiet:true) still parse; only prompted live leads are woken", async () => {
  const home = tmp();
  const at = "2026-12-01T10:00:00.000Z";
  const oldFiring = {
    version: 1,
    current: {
      id: "rr-20261201100000-old1",
      tip: TIP,
      tips: [TIP],
      requestedBy: "rn-ove",
      team: "vibesquad",
      lane: "vibesquad",
      needs: "server-restart",
      scope: "all",
      createdAt: at,
      requestedAt: at,
      deadlineMin: 30,
      urgent: true,
      deadline: "2026-12-01T10:30:00.000Z",
      state: "firing",
      firedAt: "2026-12-01T10:01:00.000Z",
      launch: { ok: true, at: "2026-12-01T10:01:02.000Z", out: "launched" },
      asked: {
        "rn-bug": { team: "vibesquad", lane: "bug-chaser", title: "bug", askedAt: at, quiet: true, auto: at },
        "rn-ops": { team: "vibesquad", lane: "ops", title: "ops", askedAt: at, quiet: true, auto: at },
        "rn-ui": { team: "vibesquad", lane: "ui", title: "ui", askedAt: at, sentAt: at },
      },
      drained: { "rn-bug": at, "rn-ops": at, "rn-ui": at },
      gone: {},
      held: { at, byLead: {}, unresolved: [], gone: [] },
      events: [],
    },
    history: [],
  };
  writeFileSync(requestPath(home), JSON.stringify(oldFiring, null, 2) + "\n");

  const parsed = readRestartRequest(home);
  assert.equal(parsed.id, "rr-20261201100000-old1");
  assert.equal(parsed.wake, undefined);

  // After restart: rn-bug and rn-ui are alive, rn-ops is archived.
  const w = world(home, { agents: [OVE, BUG, UI] });
  w.now = Date.parse("2026-12-01T10:03:00.000Z");
  writeResult(home, Date.parse("2026-12-01T10:02:00.000Z"), { ok: true });
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "done");
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-ui", "rn-ove"], "old-format prompted lead woken; quiet auto-drained leads are not");
  assert.ok(w.logs().includes(`restart-done ${TIP} (restart-request rr-20261201100000-old1) [woken 1, skipped 2: 2 not asked]`), w.logs().join("\n"));
});

test("idea-2632: restart-done wakes active leads once (both prompted-then-drained and quiet wasActive auto-drained); skips already-idle, paused/asleep, archived, and already-told leads", async () => {
  const home = tmp();
  const BUG_RUN = { ...BUG, status: "running" }; // active lead mid-turn -> held until idle
  const UI_IDLE = { ...UI, status: "idle" }; // idle lead, but its lane has a running worker -> active lane
  const W_UI_RUN = { ...W_UI, status: "running" };
  const ADE_IDLE = { ...ADE, status: "idle" }; // already idle before restart -> auto-drained quietly, not woken
  const OPS_RUN = { ...OPS, status: "running" }; // active, archived after restart -> not woken
  const OTH_RUN = { ...OTH, status: "running" }; // asleep Squad with running lead -> held until idle, not woken once asleep

  const w = world(home, {
    agents: [OVE, BUG_RUN, UI_IDLE, W_UI_RUN, ADE_IDLE, OPS_RUN, OTH_RUN],
    held: NO_HELD(),
  });
  const loop = createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    asleepTeams: () => new Set(["other"]),
    now: () => w.now,
    listAgents: async () => w.agents,
    heldList: async () => w.held,
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    fire: async () => { w.fires++; return { ok: true }; },
    stampOf: () => w.stamp,
  });

  const { id } = request(home);
  // Active running lanes are NOT silently auto-drained; only genuinely idle ADE auto-drains quietly.
  assert.equal((await loop.tick()).state, "draining", "active running lanes block auto-drain");
  assert.deepEqual(w.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ops", "rn-oth", "rn-ui"], "only active lanes asked; idle ADE auto-drained");
  const asksCount = w.sends().length;

  // Running turns finish -> all prompted leads auto-drain and restart fires.
  w.agents = [OVE, BUG, UI, ADE, OPS, OTH];
  w.now += MIN;
  assert.equal((await loop.tick()).state, "firing", "fires once active turns finish");

  // After restart: BUG and UI are alive (idle after restart), ADE is alive, OPS is archived, OTH is asleep.
  w.agents = [OVE, BUG, UI, ADE, OTH];
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  const wakes = w.sends().slice(asksCount).filter((c) => c[1] !== "rn-ove");
  assert.deepEqual(
    wakes.map((c) => c[1]).sort(),
    ["rn-bug", "rn-ui"],
    "active leads woken; already-idle ADE, archived OPS, and asleep OTH skipped",
  );
  assert.ok(wakes.every((c) => /^restart-done:/.test(c[2]) && c[3] === "--server-ping"));
  const req = readRestartRequest(home);
  assert.deepEqual(req.wake.woken.sort(), ["rn-bug", "rn-ui"]);
  assert.deepEqual(
    req.wake.skipped,
    [
      { leadId: "rn-ade", reason: "not asked" },
      { leadId: "rn-oth", reason: "gone" },
      { leadId: "rn-ops", reason: "archived" },
    ],
  );
  assert.ok(
    w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 2, skipped 3: 1 not asked, 1 gone, 1 archived]`),
    w.logs().join("\n"),
  );

  // Idempotent: repeated ticks do not double-wake.
  const callsBefore = w.calls.length;
  w.now += MIN;
  await loop.tick();
  assert.equal(w.calls.length, callsBefore, "no double wake on subsequent ticks");

  // Direct quiet+auto+wasActive wake path (e.g. deferred active lane that drained before ask, or legacy on-disk request):
  const at = new Date(T0).toISOString();
  const quietActiveReq = {
    id: "rr-2632-quiet",
    tip: TIP,
    requestedBy: "owner",
    createdAt: at,
    deadline: new Date(T0 + 30 * MIN).toISOString(),
    state: "done",
    firedAt: at,
    asked: {
      "rn-bug": { team: "vibesquad", lane: "bug-chaser", askedAt: at, quiet: true, auto: at, wasActive: true },
      "rn-ade": { team: "vibesquad", lane: "ade", askedAt: at, quiet: true, auto: at },
      "rn-ops": { team: "vibesquad", lane: "ops", askedAt: at, quiet: true, auto: at, wasActive: true },
      "rn-oth": { team: "other", lane: "other", askedAt: at, quiet: true, auto: at, wasActive: true },
    },
    drained: { "rn-bug": at, "rn-ade": at, "rn-ops": at, "rn-oth": at },
    gone: {},
  };
  const qActs = stepRequest(quietActiveReq, {
    now: T0 + MIN,
    asleep: new Set(["other"]),
    leads: [
      { leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" },
      { leadId: "rn-ade", team: "vibesquad", lane: "ade" },
      { leadId: "rn-oth", team: "other", lane: "other" },
    ],
  });
  assert.deepEqual(qActs.filter((a) => a.kind === "send").map((a) => a.leadId), ["rn-bug"], "quiet+auto+wasActive live lead woken; idle/archived/asleep skipped");

  // Deduplication with doneBroadcast: an active lead already told by vs restart is not woken twice.
  const home2 = tmp();
  const w2 = world(home2, { agents: [OVE, BUG_RUN], held: NO_HELD() });
  request(home2);
  const loop2 = w2.loop();
  assert.equal((await loop2.tick()).state, "draining");
  const asks2 = w2.sends().length;
  w2.agents = [OVE, BUG];
  w2.now += MIN;
  assert.equal((await loop2.tick()).state, "firing");
  writeResult(home2, w2.now, { ok: true, doneBroadcast: { sent: [{ leadId: "rn-bug", ok: true }] } });
  w2.now += MIN;
  assert.equal((await loop2.tick()).state, "done");
  assert.deepEqual(w2.sends().slice(asks2).filter((c) => c[1] !== "rn-ove"), [], "already told by doneBroadcast -> not woken twice");
});

test("u11-followups L1: liveLeads marks lanes active for inflight raw records, queued, bgHeld, and case-insensitive lane keys", () => {
  // Raw runner record with lagging status 'idle' but inflight: 1 (toAgent drops inflight, so liveLeads must inspect raw).
  const rawInflightBug = {
    id: "rn-bug",
    provider: "claude",
    status: "idle",
    inflight: 1,
    meta: { title: "rn-bug · t", team: "vibesquad", lane: "bug-chaser", role: "lead" },
  };
  const queuedUi = { ...UI, status: "idle", queued: { ahead: 0 } };
  const bgHeldAde = { ...ADE, status: "idle", bgHeld: true };
  const idleOps = { ...OPS, status: "idle" };
  const casedWorker = { ...W_UI, id: "rn-w-ops", status: "running", labels: { team: "VibeSquad", lane: "OPS", role: "worker" } };
  const trulyIdleOther = { ...OTH, status: "idle" };

  const leads = liveLeads([rawInflightBug, queuedUi, bgHeldAde, idleOps, casedWorker, trulyIdleOther], TEAMS);
  const byId = new Map(leads.map((l) => [l.leadId, l]));

  assert.equal(byId.get("rn-bug")?.active, true, "raw record with inflight > 0 marks lead active");
  assert.equal(byId.get("rn-ui")?.active, true, "queued turn marks lead active");
  assert.equal(byId.get("rn-ade")?.active, true, "bgHeld marks lead active");
  assert.equal(byId.get("rn-ops")?.active, true, "running worker with different team/lane casing marks lane lead active");
  assert.equal(byId.get("rn-oth")?.active, undefined, "truly idle lead has no active flag");
});
