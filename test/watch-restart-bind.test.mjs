// idea-2430 / idea-2437 (PLAN_INBOX_1212E E1): a no-ref restart watch binds at arm time to the open restart request and only
// a restart that request fired (or one started after it was requested) finishes it. Fixtures are the real 12-12 records
// (~/.vibesquad restart-2026-12-12T20-21-49-450Z.json for rr-45a3, restart-2026-12-12T20-33-00-364Z.json for rr-dd6c,
// restart-request.json current + history) trimmed to the fields the watcher reads.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { addWatch, addWatchAsync, createWatchEngine, watchesPath } from "../server/watch-sets.mjs";
import { abortRestartRequest, createRestartRequest, createRestartRequestLoop, readRestartRequest } from "../server/restart-request.mjs";

const MIN = 60_000;
const at = (s) => Date.parse(`2026-12-12T${s}Z`);

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "vs-watch-rr-"));
  const home = join(dir, "home");
  const tmp = join(dir, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  return { home, tmp, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function engineFor(sb, t0) {
  const delivered = [];
  const clock = { t: t0 };
  const engine = createWatchEngine({
    getAgent: id => ({ id, wakeVersion: 1, wakeOrigins: [] }),
    home: sb.home,
    tmpdir: sb.tmp,
    now: () => clock.t,
    alive: () => false,
    deliver: (d) => {
      delivered.push(d);
      engine.markAttempted([d.key], d.owner);
    },
    retryMs: 0,
  });
  engine.start();
  return { engine, delivered, clock };
}

const REC_45A3 = "restart-2026-12-12T20-21-49-450Z.json";
const REC_DD6C = "restart-2026-12-12T20-33-00-364Z.json";
const writeRec = (sb, name, rec) => writeFileSync(join(sb.home, name), JSON.stringify(rec));
const rec45a3 = { startedAt: "2026-12-12T20:21:49.450Z", finishedAt: "2026-12-12T20:31:54.945Z", ok: true, dryRun: false, cutAgents: ["a", "b", "c", "d"], resumedAgents: ["a", "b", "c", "d"], newHash: "d7bea136abc05ab7e35de091d106035391c9fa4e" };
const recDd6c = { startedAt: "2026-12-12T20:33:00.364Z", finishedAt: "2026-12-12T20:43:07.562Z", ok: true, dryRun: false, cutAgents: ["a", "b", "c", "d", "e", "f", "g"], resumedAgents: ["a", "b", "c", "d", "e", "f"], newHash: "44212b4e88f51d417684b1c9d3a6f1a3532c2867" };

const req45a3 = (over = {}) => ({
  id: "rr-20261212182516-45a3",
  createdAt: "2026-12-12T18:25:16.545Z",
  windowAt: "2026-12-12T21:00:00.000Z",
  urgent: true,
  promotedAt: "2026-12-12T20:17:22.428Z",
  requestedAt: "2026-12-12T20:17:22.428Z",
  deadline: "2026-12-12T20:47:22.428Z",
  state: "requested",
  ...over,
});
const req45a3Done = () =>
  req45a3({ state: "done", firedAt: "2026-12-12T20:21:41.765Z", sync: { ok: true }, doneAt: "2026-12-12T20:32:08.456Z", result: { file: `/h/.vibesquad/${REC_45A3}`, ok: true, finishedAt: rec45a3.finishedAt } });
const reqDd6c = (over = {}) => ({
  id: "rr-20261212203224-dd6c",
  createdAt: "2026-12-12T20:32:24.663Z",
  requestedAt: "2026-12-12T20:32:24.663Z",
  deadline: "2026-12-12T21:02:24.663Z",
  urgent: true,
  state: "requested",
  ...over,
});
const reqDd6cDone = () =>
  reqDd6c({ state: "done", firedAt: "2026-12-12T20:32:53.082Z", sync: { ok: true }, doneAt: "2026-12-12T20:43:22.074Z", result: { file: `/h/.vibesquad/${REC_DD6C}`, ok: true, finishedAt: recDd6c.finishedAt } });
const reqD7f6 = (over = {}) => ({
  id: "rr-20261212204334-d7f6",
  createdAt: "2026-12-12T20:43:34.303Z",
  windowAt: "2026-12-12T21:00:00.000Z",
  deadline: "2026-12-12T21:30:00.000Z",
  urgent: false,
  state: "queued",
  ...over,
});
const writeReqs = (sb, current, history = []) => writeFileSync(join(sb.home, "restart-request.json"), JSON.stringify({ version: 1, current, history }));
const itemsOf = (sb, id) => JSON.parse(readFileSync(watchesPath({ home: sb.home }), "utf8")).sets.find((s) => s.id === id).items;

test("idea-2430: a watch armed right after urgent rr-dd6c binds to it; rr-45a3's record never finishes it, dd6c's does; each ping names its request", async () => {
  const sb = sandbox();
  try {
    // 20:17:23 the Overlord armed a watch for the just-promoted rr-45a3 (the real w-d34e36ec).
    writeReqs(sb, req45a3());
    const older = addWatch({ owner: "rn-ove", items: [{ kind: "restart", ref: "" }] }, { home: sb.home, now: at("20:17:23.860") });
    assert.equal(itemsOf(sb, older.id)[0].request, "rr-20261212182516-45a3");
    const { engine, delivered, clock } = engineFor(sb, at("20:17:24"));
    // 45a3 fires, restarts, finishes; the server marks it done; 20:32:24 urgent dd6c is requested.
    writeReqs(sb, req45a3({ state: "firing", firedAt: "2026-12-12T20:21:41.765Z" }));
    writeRec(sb, REC_45A3, rec45a3);
    writeReqs(sb, reqDd6c(), [req45a3Done()]);
    // 20:32:28 the Overlord arms a new watch (the real w-cbb00d2a) BEFORE the server's tick fired the older set.
    const fresh = addWatch({ owner: "rn-ove", items: [{ kind: "restart", ref: "" }] }, { home: sb.home, now: at("20:32:28.927") });
    assert.deepEqual(itemsOf(sb, fresh.id).map((i) => [i.request, i.requestAt]), [["rr-20261212203224-dd6c", "2026-12-12T20:32:24.663Z"]]);
    clock.t = at("20:32:34");
    await engine.tick();
    // The older set fires with 45a3's result: this is the ping the Overlord read as "the new watch fired at once".
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].setId, older.id);
    assert.match(delivered[0].text, /restart: done — restart ok: cut 4, resumed 4, runner hash d7bea136abc0 \(rr-20261212182516-45a3, finished 20:31:54Z\)/);
    assert.equal(engine.get(fresh.id).items[0].state, "waiting", "45a3's record (started before dd6c was requested) is not dd6c's");

    // dd6c fires and restarts: the fresh set finishes on dd6c's record, naming dd6c.
    writeReqs(sb, reqDd6c({ state: "firing", firedAt: "2026-12-12T20:32:53.082Z" }), [req45a3Done()]);
    writeRec(sb, REC_DD6C, recDd6c);
    clock.t = at("20:43:10");
    await engine.tick();
    // H1c: dd6c's record is ok:true but dd6c is still firing (build-stamp unchecked): the item waits for the server's verdict.
    assert.equal(delivered.length, 1);
    assert.equal(engine.get(fresh.id).items[0].phase, "verifying");
    writeReqs(sb, reqDd6cDone(), [req45a3Done()]);
    clock.t = at("20:43:22");
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].setId, fresh.id);
    assert.match(delivered[1].text, /restart ok: cut 7, resumed 6, runner hash 44212b4e88f5 \(rr-20261212203224-dd6c, finished 20:43:07Z\)/);
  } finally {
    sb.cleanup();
  }
});

test("idea-2437: a watch armed while rr-d7f6 is queued for 21:00Z stays waiting past dd6c's record and the window opening; d7f6's restart finishes it", async () => {
  const sb = sandbox();
  try {
    writeRec(sb, REC_45A3, rec45a3);
    writeRec(sb, REC_DD6C, recDd6c);
    writeReqs(sb, reqD7f6(), [reqDd6cDone(), req45a3Done()]);
    const w = addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: at("20:43:36.649") });
    assert.equal(itemsOf(sb, w.id)[0].request, "rr-20261212204334-d7f6");
    const { engine, delivered, clock } = engineFor(sb, at("20:43:37"));
    for (const t of ["20:43:40", "20:59:00", "21:10:00"]) {
      clock.t = at(t);
      await engine.tick();
    }
    assert.equal(delivered.length, 0, "no ping before d7f6 restarted (idea-996: the stall clock starts at the 21:00Z window)");
    writeReqs(sb, reqD7f6({ state: "firing", requestedAt: "2026-12-12T21:00:03.000Z", firedAt: "2026-12-12T21:00:10.000Z" }), [reqDd6cDone(), req45a3Done()]);
    writeRec(sb, "restart-2026-12-12T21-00-17-000Z.json", { startedAt: "2026-12-12T21:00:17.000Z", finishedAt: "2026-12-12T21:10:30.000Z", ok: true, cutAgents: ["a"], resumedAgents: ["a"], newHash: "89039738aaaabbbbcccc" });
    clock.t = at("21:10:35");
    await engine.tick();
    assert.equal(delivered.length, 0, "H1c: verifying until the server confirms d7f6");
    writeReqs(sb, reqD7f6({ state: "done", requestedAt: "2026-12-12T21:00:03.000Z", firedAt: "2026-12-12T21:00:10.000Z", result: { file: "/h/restart-2026-12-12T21-00-17-000Z.json", ok: true } }), [reqDd6cDone(), req45a3Done()]);
    clock.t = at("21:10:40");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart ok: cut 1, resumed 1, runner hash 89039738aaaa \(rr-20261212204334-d7f6, finished 21:10:30Z\)/);
  } finally {
    sb.cleanup();
  }
});

test("idea-2430: a watch armed after the request's restart finished but before the server marked it done still finishes once the server confirms (old rule missed it and stalled)", async () => {
  const sb = sandbox();
  try {
    writeRec(sb, REC_45A3, rec45a3); // finished 20:31:54.945
    writeReqs(sb, req45a3({ state: "firing", firedAt: "2026-12-12T20:21:41.765Z" })); // done only at 20:32:08
    const w = addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: at("20:32:00") });
    const { engine, delivered, clock } = engineFor(sb, at("20:32:01"));
    clock.t = at("20:32:05");
    await engine.tick();
    assert.equal(delivered.length, 0, "H1c: verifying while 45a3 is firing");
    writeReqs(sb, req45a3Done());
    clock.t = at("20:32:10");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].setId, w.id);
    assert.match(delivered[0].text, /restart: done — restart ok: cut 4, resumed 4/);
  } finally {
    sb.cleanup();
  }
});

test("idea-2430: a restart already running when the bound request was queued (finishes after arming) is not the bound request's", async () => {
  const sb = sandbox();
  try {
    writeReqs(sb, reqD7f6());
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: at("20:43:36") });
    const { engine, delivered, clock } = engineFor(sb, at("20:43:37"));
    // A direct `vs restart` that started 20:40 (before d7f6 was queued) and finished 20:45 (after arming): the old rule took it.
    writeRec(sb, "restart-2026-12-12T20-40-00-000Z.json", { startedAt: "2026-12-12T20:40:00.000Z", finishedAt: "2026-12-12T20:45:00.000Z", ok: true, cutAgents: [] });
    clock.t = at("20:46:00");
    await engine.tick();
    assert.equal(delivered.length, 0);
    // One started after d7f6 was queued (and finished after arming) counts, fired by d7f6 or not.
    writeRec(sb, "restart-2026-12-12T20-47-00-000Z.json", { startedAt: "2026-12-12T20:47:00.000Z", finishedAt: "2026-12-12T20:50:00.000Z", ok: true, cutAgents: ["x"] });
    clock.t = at("20:51:00");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart ok: cut 1, resumed 0 \(rr-20261212204334-d7f6, finished 20:50:00Z\)/);
  } finally {
    sb.cleanup();
  }
});

test("bound request done: exactly its result record, not a later restart; no open request at arm time keeps the unbound rule", async () => {
  const sb = sandbox();
  try {
    writeReqs(sb, reqDd6c());
    addWatch({ owner: "rn-ove", items: [{ kind: "restart" }] }, { home: sb.home, now: at("20:32:28") });
    // The engine was down through dd6c and a later restart; on reload both records exist.
    writeRec(sb, REC_DD6C, recDd6c);
    writeRec(sb, "restart-2026-12-12T21-00-17-000Z.json", { startedAt: "2026-12-12T21:00:17.000Z", finishedAt: "2026-12-12T21:10:30.000Z", ok: false, errors: ["later boom"] });
    writeReqs(sb, reqD7f6({ state: "done", firedAt: "2026-12-12T21:00:10.000Z" }), [reqDd6cDone()]);
    const { engine, delivered } = engineFor(sb, at("21:11:00"));
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart: done — restart ok: cut 7, resumed 6, runner hash 44212b4e88f5 \(rr-20261212203224-dd6c/);
  } finally {
    sb.cleanup();
  }
  const sb2 = sandbox();
  try {
    writeReqs(sb2, reqDd6cDone()); // nothing open: no binding, the old rule (finished after arming)
    const w = addWatch({ owner: "rn-ove", items: [{ kind: "restart" }] }, { home: sb2.home, now: at("20:44:00") });
    assert.equal(itemsOf(sb2, w.id)[0].request, undefined);
    writeRec(sb2, REC_DD6C, recDd6c);
    writeRec(sb2, "restart-2026-12-12T20-50-00-000Z.json", { startedAt: "2026-12-12T20:50:00.000Z", finishedAt: "2026-12-12T20:55:00.000Z", ok: true, cutAgents: ["x", "y"] });
    const { engine, delivered } = engineFor(sb2, at("20:56:00"));
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart: done — restart ok: cut 2, resumed 0\n/, "unbound report carries no request suffix");
  } finally {
    sb2.cleanup();
  }
});

test("bound request aborted before firing: stalled request-aborted at once; a later restart still finishes the item", async () => {
  const sb = sandbox();
  try {
    writeReqs(sb, reqD7f6());
    const w = addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: at("20:43:36") });
    const { engine, delivered, clock } = engineFor(sb, at("20:43:37"));
    writeReqs(sb, null, [reqD7f6({ state: "aborted", abortedAt: "2026-12-12T20:50:00.000Z", abortReason: "aborted by owner: not needed" })]);
    clock.t = at("20:50:05");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart stalled \(request-aborted\)/);
    assert.match(delivered[0].text, /restart request rr-20261212204334-d7f6 aborted: aborted by owner: not needed/);
    writeRec(sb, "restart-2026-12-12T21-00-17-000Z.json", { startedAt: "2026-12-12T21:00:17.000Z", finishedAt: "2026-12-12T21:10:30.000Z", ok: true, cutAgents: ["a"] });
    clock.t = at("21:11:00");
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].setId, w.id);
    assert.match(delivered[1].text, /restart: done — restart ok: cut 1/);
  } finally {
    sb.cleanup();
  }
});

test("bound request aborted after a deferred fire: restart-failed from its record; a later good restart ends the watch", async () => {
  const sb = sandbox();
  try {
    writeReqs(sb, reqDd6c());
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: at("20:32:28") });
    const { engine, delivered, clock } = engineFor(sb, at("20:32:30"));
    writeRec(sb, REC_DD6C, { startedAt: recDd6c.startedAt, finishedAt: recDd6c.finishedAt, ok: false, deferred: true, errors: ["deferred: background work"] });
    writeReqs(sb, null, [reqDd6c({ state: "aborted", firedAt: "2026-12-12T20:32:53.082Z", abortReason: "the restart deferred on background work", result: { file: `/h/${REC_DD6C}`, ok: false } })]);
    clock.t = at("20:43:30");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart stalled \(restart-failed\)/);
    assert.match(delivered[0].text, /deferred: background work \(rr-20261212203224-dd6c, finished 20:43:07Z\)/);
    writeRec(sb, "restart-2026-12-12T21-00-17-000Z.json", { startedAt: "2026-12-12T21:00:17.000Z", finishedAt: "2026-12-12T21:10:30.000Z", ok: true, cutAgents: [] });
    clock.t = at("21:11:00");
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.match(delivered[1].text, /restart: done — restart ok: cut 0/);
  } finally {
    sb.cleanup();
  }
});

test("bound request missing from restart-request.json (pruned or mid-write): the arm-time request floor still rejects the previous restart", async () => {
  const sb = sandbox();
  try {
    writeReqs(sb, reqD7f6());
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: at("20:43:36") });
    writeFileSync(join(sb.home, "restart-request.json"), "{\"current\": "); // mid-write
    writeRec(sb, "restart-2026-12-12T20-40-00-000Z.json", { startedAt: "2026-12-12T20:40:00.000Z", finishedAt: "2026-12-12T20:45:00.000Z", ok: true, cutAgents: [] });
    const { engine, delivered, clock } = engineFor(sb, at("20:46:00"));
    await engine.tick();
    assert.equal(delivered.length, 0);
    clock.t = at("20:50:00");
    await engine.tick();
    assert.equal(delivered.length, 0);
  } finally {
    sb.cleanup();
  }
});

test("addWatchAsync (MCP path) binds the same way; a ref'd restart item is never bound", async () => {
  const sb = sandbox();
  try {
    writeReqs(sb, reqD7f6());
    const a = await addWatchAsync({ owner: "rn-ove", items: [{ kind: "restart", ref: "" }, { kind: "agent", ref: "rn-x" }] }, { home: sb.home, now: at("20:43:36") });
    assert.equal(itemsOf(sb, a.id).find((i) => i.kind === "restart").request, "rr-20261212204334-d7f6");
    assert.equal(itemsOf(sb, a.id).find((i) => i.kind === "agent").request, undefined);
    const b = addWatch({ owner: "rn-ove", items: [{ kind: "restart", ref: "rr-7560" }] }, { home: sb.home, now: at("20:43:36") });
    assert.equal(itemsOf(sb, b.id)[0].request, undefined);
    const c = addWatch({ owner: "rn-ove", items: [{ kind: "agent", ref: "rn-x" }] }, { home: sb.home, now: at("20:43:36") });
    assert.equal(itemsOf(sb, c.id)[0].request, undefined);
  } finally {
    sb.cleanup();
  }
});

// PLAN_INBOX_1212H H1 (Gemini rn-66e559453479 on 4b3c915f): the request state machine below is the real one
// (createRestartRequestLoop on the same home), so the request json the watcher reads is what the server writes.
const OVE = { id: "rn-ove", title: "rn-ove · t", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" }, createdAt: "2026-12-12T00:00:00Z" };
const BUG = { id: "rn-bug", title: "rn-bug · t", status: "idle", cwd: "", labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" }, createdAt: "2026-12-12T00:00:00Z" };
const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }] }];
const STALE = "9ca3c0c611112222333344445555666677778888";
const TIP = "10351c0711112222333344445555666677778888";
function drainLog(home, agent, tip, ms) {
  const dir = join(home, "teams", "vibesquad");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "log.jsonl"), JSON.stringify({ ts: new Date(ms).toISOString(), agent, lane: "x", type: "metric", text: `restart-feedback: drained restart ${tip}` }) + "\n", { flag: "a" });
}
function requestLoop(sb, clock, stamp, counts = { listAgents: 0 }) {
  return createRestartRequestLoop({
    home: sb.home,
    teams: () => TEAMS,
    now: () => clock.t,
    listAgents: async () => { counts.listAgents++; return [OVE, BUG]; },
    heldList: async () => null,
    runVs: async () => ({ ok: true }),
    sync: async (req) => ({ ok: true, commit: TIP, built: true, tip: req?.tip }),
    fire: async () => ({ ok: true }),
    stampOf: () => stamp.commit && stamp,
  });
}
const restartName = (ms) => `restart-${new Date(ms).toISOString().replace(/[:.]/g, "-")}.json`;

test("H1 M1: the bound request aborts on a build-stamp mismatch after an ok:true restart record: request-aborted, never `restart ok`; a replacement restart ends the watch and says so", async () => {
  const sb = sandbox();
  try {
    const t0 = at("20:32:24");
    const stamp = { commit: STALE };
    const { engine, delivered, clock } = engineFor(sb, t0);
    const loop = requestLoop(sb, clock, stamp);
    const first = createRestartRequest(sb.home, { tip: TIP.slice(0, 8), requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build,server-restart", urgent: true, now: t0, stamp });
    const w = addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: t0 + 4000 });
    assert.equal(itemsOf(sb, w.id)[0].request, first.id);
    await loop.tick();
    clock.t = t0 + MIN;
    drainLog(sb.home, "rn-bug", TIP.slice(0, 8), clock.t);
    await loop.tick();
    assert.equal(readRestartRequest(sb.home).state, "firing");
    // The restart script reports ok:true, but the runtime build-stamp is still the old commit.
    const s1 = t0 + MIN + 7000;
    writeRec(sb, restartName(s1), { startedAt: new Date(s1).toISOString(), finishedAt: new Date(t0 + 11 * MIN).toISOString(), ok: true, dryRun: false, errors: [], cutAgents: ["a"], resumedAgents: ["a"], newHash: STALE });
    clock.t = t0 + 11 * MIN + 10_000;
    await loop.tick();
    const doc = JSON.parse(readFileSync(join(sb.home, "restart-request.json"), "utf8"));
    const req1 = [doc.current, ...(doc.history ?? [])].find((r) => r?.id === first.id);
    assert.equal(req1?.state, "aborted");
    assert.equal(req1.result.ok, false);
    assert.match(req1.abortReason, /build-stamp mismatch/);
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.doesNotMatch(delivered[0].text, /restart ok/, delivered[0].text);
    assert.match(delivered[0].text, /restart stalled \(request-aborted\)/);
    assert.match(delivered[0].text, new RegExp(`restart request ${first.id} aborted: restart-done FAILED \\(build-stamp mismatch; runtime 9ca3c0c != tip 10351c0\\)`));
    assert.equal(engine.get(w.id).items[0].state, "stalled");

    // Hub re-requests; this time the build lands. The replacement finishes the watch, named as the new request (L2).
    stamp.commit = TIP;
    clock.t = t0 + 13 * MIN;
    const second = createRestartRequest(sb.home, { tip: TIP.slice(0, 8), requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build,server-restart", urgent: true, now: clock.t, stamp });
    await loop.tick();
    clock.t = t0 + 14 * MIN;
    drainLog(sb.home, "rn-bug", TIP.slice(0, 8), clock.t);
    await loop.tick();
    const s2 = t0 + 14 * MIN + 5000;
    writeRec(sb, restartName(s2), { startedAt: new Date(s2).toISOString(), finishedAt: new Date(t0 + 20 * MIN).toISOString(), ok: true, dryRun: false, errors: [], cutAgents: ["a", "b"], resumedAgents: ["a", "b"], newHash: TIP });
    clock.t = t0 + 20 * MIN + 10_000;
    await loop.tick();
    assert.equal(readRestartRequest(sb.home)?.state ?? "done", "done");
    await engine.tick();
    assert.equal(delivered.length, 2);
    assert.match(delivered[1].text, /restart: done — restart ok: cut 2, resumed 2, commit 10351c071, runner hash 10351c071111/);
    assert.match(delivered[1].text, new RegExp(`\\(${second.id}, after ${first.id} aborted, finished 20:52:24Z\\)`));
  } finally {
    sb.cleanup();
  }
});

test("H1 M2: while the bound request is firing, a direct restart that started before the request existed (inside the fire slack) is not its restart", async () => {
  const sb = sandbox();
  try {
    const t0 = at("20:40:00");
    const stamp = { commit: TIP };
    const { engine, delivered, clock } = engineFor(sb, t0);
    const loop = requestLoop(sb, clock, stamp);
    // A direct `vs restart` started 30s before the request was created.
    const s0 = t0 - 30_000;
    const req = createRestartRequest(sb.home, { tip: TIP.slice(0, 8), requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build,server-restart", urgent: true, now: t0, stamp });
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: t0 + 2000 });
    await loop.tick();
    clock.t = t0 + 10_000;
    drainLog(sb.home, "rn-bug", TIP.slice(0, 8), clock.t);
    clock.t = t0 + 20_000;
    await loop.tick();
    assert.equal(readRestartRequest(sb.home).state, "firing");
    // The direct restart finishes after the fire (and after arming): fired - slack (20:39:20) is before its start (20:39:30).
    writeRec(sb, restartName(s0), { startedAt: new Date(s0).toISOString(), finishedAt: new Date(t0 + 40_000).toISOString(), ok: true, dryRun: false, errors: [], cutAgents: ["old"], resumedAgents: [], newHash: STALE });
    clock.t = t0 + 45_000;
    await engine.tick();
    assert.equal(delivered.length, 0, delivered.map((d) => d.text).join("\n"));
    await loop.tick();
    const cur = readRestartRequest(sb.home);
    assert.equal(cur?.state, "firing", "the request must not claim the direct restart's record either");
    // The request's own restart starts after the fire and finishes it.
    const s1 = t0 + 50_000;
    writeRec(sb, restartName(s1), { startedAt: new Date(s1).toISOString(), finishedAt: new Date(t0 + 5 * MIN).toISOString(), ok: true, dryRun: false, errors: [], cutAgents: ["a", "b", "c"], resumedAgents: ["a", "b", "c"], newHash: TIP });
    clock.t = t0 + 5 * MIN + 5000;
    await loop.tick(); // the server confirms (build-stamp matches) before the watch reads it as done (H1c)
    assert.equal(readRestartRequest(sb.home)?.state ?? "done", "done");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, new RegExp(`restart ok: cut 3, resumed 3, commit 10351c071, runner hash 10351c071111 \\(${req.id}, finished 20:45:00Z\\)`));
  } finally {
    sb.cleanup();
  }
});

// ---- H1c (Gemini rn-4a097b6c4d27 FAIL 1/2/1 on 8dec99a9) ------------------------------------------------------------------

const createReq = (sb, t, stamp) => createRestartRequest(sb.home, { tip: TIP.slice(0, 8), requestedBy: "rn-ove", team: "vibesquad", lane: "vibesquad", needs: "build,server-restart", urgent: true, now: t, stamp });
/** Drive the open request to firing (BUG drains), from clock.t; leaves clock.t at the fire. */
async function toFiring(sb, loop, clock) {
  await loop.tick();
  clock.t += MIN;
  drainLog(sb.home, "rn-bug", TIP.slice(0, 8), clock.t);
  await loop.tick();
  assert.equal(readRestartRequest(sb.home).state, "firing");
}
const okRec = (sb, startMs, finMs, hash, cut = ["a"]) =>
  writeRec(sb, restartName(startMs), { startedAt: new Date(startMs).toISOString(), finishedAt: new Date(finMs).toISOString(), ok: true, dryRun: false, errors: [], cutAgents: cut, resumedAgents: cut, newHash: hash });

test("H1c H1(b): the watch ticks after an ok:true record lands but before the server checks the build-stamp: it waits (verifying), then reads the abort", async () => {
  const sb = sandbox();
  try {
    const t0 = at("20:32:24");
    const stamp = { commit: STALE };
    const { engine, delivered, clock } = engineFor(sb, t0);
    const loop = requestLoop(sb, clock, stamp);
    const r = createReq(sb, t0, stamp);
    const w = addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: t0 + 4000 });
    await toFiring(sb, loop, clock);
    okRec(sb, clock.t + 7000, clock.t + 10 * MIN, STALE);
    clock.t += 10 * MIN + 5000;
    await engine.tick(); // the watch engine ticks first: the request is still firing, its build-stamp unchecked
    assert.equal(delivered.length, 0, delivered.map((d) => d.text).join("\n"));
    assert.equal(engine.get(w.id).items[0].state, "waiting");
    assert.equal(engine.get(w.id).items[0].phase, "verifying");
    clock.t += 5000;
    await loop.tick();
    const doc = JSON.parse(readFileSync(join(sb.home, "restart-request.json"), "utf8"));
    assert.equal([doc.current, ...(doc.history ?? [])].find((x) => x?.id === r.id)?.state, "aborted");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, new RegExp(`restart stalled \\(request-aborted\\)[\\s\\S]*restart request ${r.id} aborted: restart-done FAILED \\(build-stamp mismatch`));
    assert.doesNotMatch(delivered[0].text, /restart ok/);
  } finally {
    sb.cleanup();
  }
});

test("H1c M1: bound request aborted, then the replacement request also aborts on a build-stamp mismatch with an ok:true record: request-aborted naming the replacement, never restart ok", async () => {
  const sb = sandbox();
  try {
    const t0 = at("20:32:24");
    const stamp = { commit: STALE };
    const { engine, delivered, clock } = engineFor(sb, t0);
    const loop = requestLoop(sb, clock, stamp);
    const first = createReq(sb, t0, stamp);
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: t0 + 4000 });
    clock.t = t0 + MIN;
    abortRestartRequest(sb.home, { by: "owner", reason: "wrong tip", now: clock.t });
    await loop.tick();
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, new RegExp(`restart request ${first.id} aborted: aborted by owner: wrong tip`));
    clock.t = t0 + 2 * MIN;
    const second = createReq(sb, clock.t, stamp);
    await toFiring(sb, loop, clock);
    okRec(sb, clock.t + 5000, clock.t + 6 * MIN, STALE, ["a", "b"]);
    clock.t += 6 * MIN + 10_000;
    await loop.tick(); // the replacement aborts: runtime build-stamp is still the old commit
    await engine.tick();
    const texts = delivered.map((d) => d.text).join("\n---\n");
    assert.doesNotMatch(texts, /restart ok/, texts);
    assert.equal(delivered.length, 2, texts);
    assert.match(delivered[1].text, new RegExp(`restart request ${second.id} aborted: restart-done FAILED \\(build-stamp mismatch[^\\n]*\\(${second.id}, after ${first.id} aborted, finished`));
  } finally {
    sb.cleanup();
  }
});

test("H1c H1(a): a bound item that already pinged its no-result stall pings again when the request aborts (stall reason changes)", async () => {
  const sb = sandbox();
  try {
    const t0 = at("20:00:00");
    const stamp = { commit: TIP };
    const { engine, delivered, clock } = engineFor(sb, t0);
    const loop = requestLoop(sb, clock, stamp);
    const r = createReq(sb, t0, stamp);
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb.home, now: t0 + 4000 });
    await toFiring(sb, loop, clock);
    const fired = clock.t;
    clock.t = fired + 2 * 3600_000; // past the deadline + stall window: the restart script still waits for runner idle
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /restart stalled \(no-result\)/);
    clock.t = fired + 3 * 3600_000 + MIN;
    await loop.tick(); // no record within 3h of the fire: aborted
    await engine.tick();
    assert.equal(delivered.length, 2, "the abort is pinged, not silently written over the spent stall ping");
    assert.match(delivered[1].text, new RegExp(`restart stalled \\(request-aborted\\)[\\s\\S]*restart request ${r.id} aborted: no restart result within 3h`));
  } finally {
    sb.cleanup();
  }
});

test("H1c L1: while firing, a record that started before the request existed does not make the loop read agents for a close", async () => {
  const sb = sandbox();
  try {
    const t0 = at("20:40:00");
    const stamp = { commit: TIP };
    const counts = { listAgents: 0 };
    const clock = { t: t0 };
    const loop = requestLoop(sb, clock, stamp, counts);
    createReq(sb, t0, stamp);
    await loop.tick();
    clock.t = t0 + 10_000;
    drainLog(sb.home, "rn-bug", TIP.slice(0, 8), clock.t);
    clock.t = t0 + 20_000;
    await loop.tick();
    assert.equal(readRestartRequest(sb.home).state, "firing");
    okRec(sb, t0 - 30_000, t0 + 40_000, STALE, ["old"]);
    const before = counts.listAgents;
    clock.t = t0 + 45_000;
    await loop.tick();
    assert.equal(readRestartRequest(sb.home).state, "firing");
    assert.equal(counts.listAgents, before, "willClose must use stepRequest's createdAt floor");
  } finally {
    sb.cleanup();
  }
});

test("idea-3752: finished restart watch labels runner hash explicitly (not bare 'now <id>') and shows the live build commit when known", async () => {
  const sb = sandbox();
  try {
    const t0 = at("20:00:00");
    const runnerHash = "9bd229843d34abcdef0123456789";
    const buildSha = "5688a2a349999999999999999999999999999999";
    const req = {
      id: "rr-20261225160045-c077",
      tip: buildSha.slice(0, 9),
      state: "done",
      createdAt: new Date(t0).toISOString(),
      firedAt: new Date(t0 + 10_000).toISOString(),
      sync: { ok: true, commit: buildSha },
      result: { ok: true, file: join(sb.home, restartName(t0 + 15_000)), finishedAt: new Date(t0 + 60_000).toISOString() },
    };
    writeFileSync(join(sb.home, "restart-request.json"), JSON.stringify({ version: 1, current: req, history: [] }));
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart", request: req.id }] }, { home: sb.home, now: t0 + 5_000 });
    writeRec(sb, restartName(t0 + 15_000), {
      startedAt: new Date(t0 + 15_000).toISOString(),
      finishedAt: new Date(t0 + 60_000).toISOString(),
      ok: true,
      dryRun: false,
      errors: [],
      cutAgents: ["a"],
      resumedAgents: ["a"],
      newHash: runnerHash,
    });
    const { engine, delivered } = engineFor(sb, t0 + 70_000);
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.doesNotMatch(delivered[0].text, /\bnow 9bd229843d34\b/, "runner hash must not be labeled as bare 'now <id>'");
    assert.match(delivered[0].text, /commit 5688a2a34/, "live build commit is shown");
    assert.match(delivered[0].text, /runner hash 9bd229843d34/, "runner hash is labeled for what it is");
  } finally {
    sb.cleanup();
  }

  // L4: dead fallbacks (last.buildCommit / ctx.buildCommit) are removed and not used when owner has no verified commit.
  const sb2 = sandbox();
  try {
    const t0 = at("20:00:00");
    addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart" }] }, { home: sb2.home, now: t0 + 5_000 });
    writeRec(sb2, restartName(t0 + 15_000), {
      startedAt: new Date(t0 + 15_000).toISOString(),
      finishedAt: new Date(t0 + 60_000).toISOString(),
      ok: true,
      dryRun: false,
      errors: [],
      cutAgents: [],
      resumedAgents: [],
      newHash: "9bd229843d34abcdef0123456789",
      buildCommit: "deadbeef1234",
    });
    const { engine, delivered } = engineFor(sb2, t0 + 70_000);
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.doesNotMatch(delivered[0].text, /deadbeef1/, "dead last.buildCommit fallback must not be used");
    assert.match(delivered[0].text, /runner hash 9bd229843d34/);
  } finally {
    sb2.cleanup();
  }
});

test("idea-2529 L1: vs watch add --restart binds to real chained doc.current.next, stays bound after promotion, and sees abort", async () => {
  // 1. Chained successor created by real createRestartRequest while parent is firing; watch binds to successor,
  //    ignores parent's restart record, stays bound after real promotion to doc.current, and completes on successor's record.
  const sb = sandbox();
  try {
    const t0 = at("20:20:00");
    const stamp = { commit: TIP };
    const { engine, delivered, clock } = engineFor(sb, t0);
    const loop = requestLoop(sb, clock, stamp);
    const parent = createRestartRequest(sb.home, {
      tip: STALE.slice(0, 8),
      requestedBy: "rn-ove",
      team: "vibesquad",
      lane: "vibesquad",
      needs: "server-restart",
      urgent: true,
      now: t0,
      stamp,
    });
    await loop.tick();
    clock.t = t0 + MIN;
    drainLog(sb.home, "rn-bug", STALE.slice(0, 8), clock.t);
    await loop.tick();
    assert.equal(readRestartRequest(sb.home).state, "firing");

    clock.t = t0 + 2 * MIN;
    const successor = createRestartRequest(sb.home, {
      tip: TIP.slice(0, 8),
      requestedBy: "rn-ove",
      team: "vibesquad",
      lane: "vibesquad",
      needs: "build,server-restart",
      urgent: true,
      now: clock.t,
      stamp,
    });
    assert.equal(successor.state, "chained", "real createRestartRequest writes next with state 'chained'");
    assert.equal(readRestartRequest(sb.home).next?.id, successor.id);

    const { id } = addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart", ref: "" }] }, { home: sb.home, now: clock.t + 5_000 });
    assert.deepEqual(
      itemsOf(sb, id).map((i) => [i.request, i.requestAt]),
      [[successor.id, successor.createdAt]],
      "chained watch must bind to real doc.current.next (state 'chained'), not doc.current",
    );

    // Parent finishes: loop promotes successor from current.next to current.
    const parentStart = t0 + MIN + 5_000;
    const parentFin = t0 + 3 * MIN;
    okRec(sb, parentStart, parentFin, STALE);
    clock.t = parentFin + 5_000;
    await engine.tick();
    assert.equal(delivered.length, 0, "parent's restart record must not finish a watch bound to chained successor");
    assert.equal(engine.get(id).items[0].state, "waiting");

    await loop.tick();
    const promoted = readRestartRequest(sb.home);
    assert.equal(promoted.id, successor.id, "successor is promoted to doc.current");
    assert.equal(promoted.next, undefined);
    assert.notEqual(promoted.state, "chained");

    // Still bound after promotion; parent finishing does not trigger it.
    await engine.tick();
    assert.equal(delivered.length, 0, "watch bound to promoted successor must stay waiting");
    assert.equal(engine.get(id).items[0].state, "waiting");
    assert.equal(engine.get(id).items[0].request, successor.id);

    // Drive promoted successor through drain -> firing -> done.
    clock.t += MIN;
    drainLog(sb.home, "rn-bug", TIP.slice(0, 8), clock.t);
    await loop.tick();
    assert.equal(readRestartRequest(sb.home).state, "firing");
    const succStart = clock.t + 5_000;
    const succFin = clock.t + 2 * MIN;
    okRec(sb, succStart, succFin, TIP);
    clock.t = succFin + 5_000;
    await loop.tick();
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, new RegExp(successor.id));
    assert.doesNotMatch(delivered[0].text, new RegExp(parent.id));
  } finally {
    sb.cleanup();
  }

  // 2. Bound chained id is still found after abort (parent abort cascades to next).
  const sb2 = sandbox();
  try {
    const t0 = at("20:20:00");
    const stamp = { commit: STALE };
    const { engine, delivered, clock } = engineFor(sb2, t0);
    const loop = requestLoop(sb2, clock, stamp);
    const parent = createRestartRequest(sb2.home, {
      tip: STALE.slice(0, 8),
      requestedBy: "rn-ove",
      team: "vibesquad",
      lane: "vibesquad",
      needs: "server-restart",
      urgent: true,
      now: t0,
      stamp,
    });
    await loop.tick();
    clock.t = t0 + MIN;
    drainLog(sb2.home, "rn-bug", STALE.slice(0, 8), clock.t);
    await loop.tick();
    assert.equal(readRestartRequest(sb2.home).state, "firing");

    clock.t = t0 + 2 * MIN;
    const successor = createRestartRequest(sb2.home, {
      tip: TIP.slice(0, 8),
      requestedBy: "rn-ove",
      team: "vibesquad",
      lane: "vibesquad",
      needs: "build,server-restart",
      urgent: true,
      now: clock.t,
      stamp,
    });
    assert.equal(successor.state, "chained");
    const { id } = addWatch({ owner: "rn-ove", stallMin: 15, items: [{ kind: "restart", ref: "" }] }, { home: sb2.home, now: clock.t + 5_000 });
    assert.equal(itemsOf(sb2, id)[0].request, successor.id);

    // Parent fails -> loop aborts parent and cascades abort to chained successor.
    const parentStart = t0 + MIN + 5_000;
    const parentFin = t0 + 3 * MIN;
    writeRec(sb2, restartName(parentStart), {
      startedAt: new Date(parentStart).toISOString(),
      finishedAt: new Date(parentFin).toISOString(),
      ok: false,
      dryRun: false,
      errors: ["boom"],
      cutAgents: [],
      resumedAgents: [],
      newHash: STALE,
    });
    clock.t = parentFin + 5_000;
    await loop.tick();
    assert.equal(readRestartRequest(sb2.home).state, "aborted");
    assert.equal(readRestartRequest(sb2.home).next?.state, "aborted");
    await engine.tick();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, new RegExp(`restart request ${successor.id} aborted`));
    assert.match(delivered[0].text, new RegExp(`cancelled because ${parent.id} aborted`));
  } finally {
    sb2.cleanup();
  }

  // 3. "chained" is accepted only on the next hop, never on doc.current itself.
  const sb3 = sandbox();
  try {
    writeReqs(sb3, req45a3({ state: "chained" }));
    const { id } = addWatch({ owner: "rn-ove", items: [{ kind: "restart", ref: "" }] }, { home: sb3.home, now: at("20:40:05") });
    assert.equal(itemsOf(sb3, id)[0].request, undefined, "doc.current with state 'chained' must not bind");
  } finally {
    sb3.cleanup();
  }
});
