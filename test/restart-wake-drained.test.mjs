// idea-1407: after a machine-wide restart (done or failed/refused), every lead drained for that request — logged
// drained, auto-drained leads that are alive after the restart, and deadline laggards — gets an idempotent wake.
// Dead/archived leads are not resurrected; they are reported in restart-done's woken/skipped counts with reasons.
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

test("idea-1407: auto-drained leads alive after restart are woken (including other Squads); archived after restart are skipped", async () => {
  const home = tmp();
  // BUG, OPS, OTH have no held work -> auto-drained (quiet: true).
  const w = world(home, { agents: [OVE, BUG, OPS, OTH], held: NO_HELD() });
  const { id } = request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "firing");
  assert.equal(w.fires, 1);
  assert.equal(w.sends().length, 0, "auto-drained leads got no drain prompt");

  // After restart, OPS was archived (no longer in live agents), while BUG and OTH are alive.
  w.agents = [OVE, BUG, OTH];
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  const wakes = w.sends();
  assert.deepEqual(wakes.map((c) => c[1]).sort(), ["rn-bug", "rn-oth"], "alive auto-drained leads across Squads are woken; archived OPS is not");
  assert.ok(wakes.every((c) => /^restart-done: /.test(c[2])));
  assert.ok(
    w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 2, skipped 1: 1 archived]`),
    w.logs().join("\n"),
  );
  const req = readRestartRequest(home);
  assert.deepEqual(req.wake.woken.sort(), ["rn-bug", "rn-oth"]);
  assert.deepEqual(req.wake.skipped, [{ leadId: "rn-ops", reason: "archived" }]);
  assert.match(formatRequestStatus(req, w.now), /wake: 2 woken, 1 skipped \(1 archived\)/);
});

test("idea-1407: deadline laggards (both prompted and unprobed-holdoff) are woken after a successful restart", async () => {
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

  // Deadline passes before UI drains and while ADE is still in holdoff (both are deadline laggards).
  // Advance to T0 + 30s with ADE still inside UNPROBED_ASK_GRACE_MS (60s) by shifting ADE's holdoff or checking asks before done.
  w.now = T0 + 2 * MIN;
  assert.equal((await loop.tick()).state, "firing");
  assert.equal(readRestartRequest(home).readyReason, "deadline");
  const asksCount = w.sends().length;

  // Restart succeeds; all three leads are alive after the restart.
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  const wakes = w.sends().slice(asksCount);
  assert.deepEqual(wakes.map((c) => c[1]).sort(), ["rn-ade", "rn-bug", "rn-ui"], "logged/auto-drained and both laggards get woken");
  assert.ok(wakes.every((c) => /^restart-done: /.test(c[2])));
  assert.ok(
    w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 3, skipped 0]`),
    w.logs().join("\n"),
  );

  // Also verify a holdoff laggard that STILL has quiet:true at done time (never prompted) is woken.
  const at = new Date(T0).toISOString();
  const holdoffReq = {
    id: "rr-holdoff-lag",
    tip: TIP,
    requestedBy: "rn-ove",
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
  assert.deepEqual(hActs.filter((a) => a.kind === "send").map((a) => a.leadId), ["rn-ade"], "quiet holdoff laggard is woken");
});

test("idea-1407: lead dead before the restart and still archived after it is not resurrected, only reported", async () => {
  const home = tmp();
  const w = world(home, {
    agents: [OVE, BUG, UI, W_UI],
    held: { ids: ["rn-w-ui"], work: { "rn-w-ui": [{ pid: 202, cmd: "npm test" }] } },
  });
  const { id } = request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "draining");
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

  const wakes = w.sends().slice(1);
  assert.deepEqual(wakes.map((c) => c[1]), ["rn-ui"], "dead-and-archived rn-bug is NOT resurrected");
  assert.ok(
    w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 1, skipped 1: 1 gone]`),
    w.logs().join("\n"),
  );
  const req = readRestartRequest(home);
  assert.deepEqual(req.wake.skipped, [{ leadId: "rn-bug", reason: "gone" }]);
});

test("idea-1407: wake is idempotent across repeated ticks, stepRequest re-calls, and handoff deduplication (no double wake)", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI], held: NO_HELD() });
  request(home);
  const loop = w.loop();

  assert.equal((await loop.tick()).state, "firing");
  // BUG hands off to BUG2 during the restart (BUG2 was not in req.asked; BUG was).
  const BUG2 = ag("rn-bug2", "vibesquad", "bug-chaser");
  w.agents = [OVE, BUG2, UI];
  writeResult(home, w.now, { ok: true });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");

  assert.deepEqual(w.sends().map((c) => c[1]).sort(), ["rn-bug2", "rn-ui"], "BUG routed to live successor BUG2 once");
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
    requestedBy: "rn-ove",
    createdAt: at,
    deadline: new Date(T0 + 30 * MIN).toISOString(),
    state: "done",
    asked: {
      "rn-bug": { team: "vibesquad", lane: "bug-chaser", askedAt: at, auto: at, quiet: true },
      "rn-bug2": { team: "vibesquad", lane: "bug-chaser", askedAt: at, auto: at, quiet: true },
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

test("idea-1407: failed or refused restart wakes all live drained/auto-drained leads with a FAILED note", async () => {
  // 1) Launch refused
  const home1 = tmp();
  const w1 = world(home1, { agents: [OVE, BUG, UI], held: NO_HELD(), fireResult: { ok: false, error: "refused: drain guard" } });
  request(home1);
  const l1 = w1.loop();
  assert.equal((await l1.tick()).state, "firing");
  w1.now += MIN;
  assert.equal((await l1.tick()).state, "aborted");
  assert.deepEqual(w1.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ui"], "auto-drained leads woken on refused launch");
  assert.ok(w1.sends().every((c) => /FAILED/.test(c[2]) && /lift your background-suite hold/.test(c[2])), JSON.stringify(w1.sends()));

  // 2) Restart result ok:false (failed)
  const home2 = tmp();
  const w2 = world(home2, { agents: [OVE, BUG, UI], held: NO_HELD() });
  request(home2);
  const l2 = w2.loop();
  assert.equal((await l2.tick()).state, "firing");
  writeResult(home2, w2.now, { ok: false, errors: ["runner did not come back"] });
  w2.now += MIN;
  assert.equal((await l2.tick()).state, "aborted");
  assert.deepEqual(w2.sends().map((c) => c[1]).sort(), ["rn-bug", "rn-ui"], "auto-drained leads woken on failed restart");
  assert.ok(w2.sends().every((c) => /FAILED/.test(c[2]) && /runner did not come back/.test(c[2])), JSON.stringify(w2.sends()));

  // 3) Pre-fire sync refused (--needs build)
  const home3 = tmp();
  const w3 = world(home3, {
    agents: [OVE, BUG, UI],
    held: NO_HELD(),
    syncResult: { ok: false, reason: "dirty working tree" },
    stamp: { commit: "11111112222222" },
  });
  request(home3, { needs: "build,server-restart" });
  const l3 = w3.loop();
  assert.equal((await l3.tick()).state, "firing"); // stepRequest -> firing, then sync refusal aborts inside the same tick
  assert.equal(readRestartRequest(home3).state, "aborted");
  const leadSends = w3.sends().filter((c) => c[1] !== "rn-ove");
  assert.deepEqual(leadSends.map((c) => c[1]).sort(), ["rn-bug", "rn-ui"], "auto-drained leads woken on sync refusal");
  assert.ok(leadSends.every((c) => /restart-done FAILED/.test(c[2])), JSON.stringify(leadSends));
});

test("idea-1407: old-format on-disk request docs (queued and firing with quiet:true) still parse and wake live leads", async () => {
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
      },
      drained: { "rn-bug": at, "rn-ops": at },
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

  // After restart: rn-bug is alive, rn-ops is archived.
  const w = world(home, { agents: [OVE, BUG] });
  w.now = Date.parse("2026-12-01T10:03:00.000Z");
  writeResult(home, Date.parse("2026-12-01T10:02:00.000Z"), { ok: true });
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "done");
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-bug"], "old-format quiet:true auto-drained lead woken when alive; archived skipped");
  assert.ok(w.logs().includes(`restart-done ${TIP} (restart-request rr-20261201100000-old1) [woken 1, skipped 1: 1 archived]`));
});
