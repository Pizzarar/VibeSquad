// idea-1856: who a finished restart request tells. (a) a requester with a `vs watch --restart` set that reports THIS request
// (H1b: bound to it, or unbound with a record to read; armed, or fired since the request fired) gets no close notice: the watch pings it. (b) leads the restart script's own done broadcast reached
// (doneBroadcast.sent in restart-<ts>.json -> req.result.doneBroadcastLeads) are not told twice. (c) a requester that
// aborted the request itself is not told about its own abort. (d) a quiet (never prompted) lead gets nothing at all, while
// a prompted lead on the same request gets exactly one close line.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  abortRestartRequest,
  createRestartRequest,
  createRestartRequestLoop,
  readRestartRequest,
  requesterHasRestartWatch,
  stepRequest,
} from "../server/restart-request.mjs";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-1856-")); dirs.push(d); return d; };

const TEAMS = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }, { id: "ui" }] }];
const T0 = Date.parse("2026-12-11T10:00:00.000Z");
const MIN = 60_000;
const TIP = "abc1234def";
const ag = (id, lane, role = "lead", extra = {}) => ({
  id,
  title: `${id} · t`,
  status: "idle",
  cwd: "",
  labels: { team: "vibesquad", lane, role, ...extra },
  createdAt: "2026-12-11T00:00:00Z",
});
const OVE = ag("rn-ove", "vibesquad");
const BUG = ag("rn-bug", "bug-chaser");
const UI = ag("rn-ui", "ui");
const W_BUG = ag("rn-w-bug", "bug-chaser", "worker", { "vs.parent": "rn-bug" });
const W_UI = ag("rn-w-ui", "ui", "worker", { "vs.parent": "rn-ui" });
const shells = (...ids) => ({ ids, work: Object.fromEntries(ids.map((id, n) => [id, [{ pid: 500 + n, cmd: "npm test" }]])) });
const NO_HELD = () => ({ ids: [], work: {} });

function writeResult(home, startMs, rec) {
  const at = new Date(startMs).toISOString();
  writeFileSync(path.join(home, `restart-${at.replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: at, finishedAt: at, dryRun: false, errors: [], ...rec }));
}

function writeWatches(home, sets) {
  writeFileSync(path.join(home, "watches.json"), JSON.stringify({ version: 1, sets }));
}
const restartSet = (owner, extra = {}) => ({
  id: `ws-${owner}-${Math.random().toString(36).slice(2, 8)}`,
  owner,
  team: "vibesquad",
  lane: "vibesquad",
  createdAt: new Date(T0).toISOString(),
  stallMin: 15,
  // A no-ref `vs watch --restart` item armed with no request open (unbound); H1b cases set `request`/`ref` explicitly.
  items: [{ kind: "restart", ref: "", state: "waiting", since: new Date(T0).toISOString() }],
  pings: [],
  ...extra,
});

/** A server loop over `home` with fake runner/vs calls. `requesterWatch` left undefined uses the real watches.json reader. */
function world(home, { agents = [OVE, BUG, UI, W_BUG], held = shells("rn-w-bug"), requesterWatch } = {}) {
  const w = { now: T0, agents, held, calls: [], fires: 0 };
  w.loop = () => createRestartRequestLoop({
    home,
    teams: () => TEAMS,
    now: () => w.now,
    listAgents: async () => w.agents,
    heldList: async () => w.held,
    runVs: async (args) => { w.calls.push(args); return { ok: true }; },
    fire: async () => { w.fires++; return { ok: true }; },
    stampOf: () => null,
    ...(requesterWatch ? { requesterWatch } : {}),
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

/** Drive a request with BUG prompted (it holds a suite) to firing, then to done with `result`. Returns the sends after the asks. */
async function runToDone(w, home, result = {}) {
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "draining");
  w.held = NO_HELD(); // the suite finishes: BUG is auto-drained after its prompt
  w.now += MIN;
  assert.equal((await loop.tick()).state, "firing");
  const asks = w.sends().length;
  writeResult(home, w.now, { ok: true, ...result });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "done");
  w.now += MIN;
  await loop.tick(); // idempotent: a later tick sends nothing more
  return w.sends().slice(asks);
}

// ---- (a) requester with a --restart watch ----------------------------------------------------------------------------

test("idea-1856 (a): requesterHasRestartWatch: armed or fired-since-request restart sets count; old, cancelled, other-owner and non-restart sets do not", () => {
  const home = tmp();
  // The request as notifyClosed sees it: done, with its restart record (finished after the watch was armed).
  const req = { id: "rr-20261211100000-aaaa", requestedBy: "rn-ove", createdAt: new Date(T0).toISOString(), state: "done", firedAt: new Date(T0 + MIN).toISOString(), result: { file: "/h/restart-x.json", ok: true, finishedAt: new Date(T0 + 4 * MIN).toISOString() } };
  assert.equal(requesterHasRestartWatch(req, { home }), false, "no watches.json");

  writeWatches(home, [restartSet("rn-ove")]);
  assert.equal(requesterHasRestartWatch(req, { home }), true, "armed restart watch");

  // A fired set is frozen: its restart item finished done on this request's record (H1c: a fired set's item carries its verdict).
  writeWatches(home, [restartSet("rn-ove", { firedAt: new Date(T0 + 5 * MIN).toISOString(), items: [{ kind: "restart", ref: "", state: "done", since: new Date(T0 + 5 * MIN).toISOString() }] })]);
  assert.equal(requesterHasRestartWatch(req, { home }), true, "fired after the request's restart finished");

  writeWatches(home, [restartSet("rn-ove", { firedAt: new Date(T0 - 5 * MIN).toISOString() })]);
  assert.equal(requesterHasRestartWatch(req, { home }), false, "fired for an earlier restart");

  writeWatches(home, [restartSet("rn-ove", { cancelledAt: new Date(T0 + MIN).toISOString() })]);
  assert.equal(requesterHasRestartWatch(req, { home }), false, "cancelled");

  writeWatches(home, [restartSet("rn-bug")]);
  assert.equal(requesterHasRestartWatch(req, { home }), false, "someone else's watch");

  writeWatches(home, [restartSet("rn-ove", { items: [{ kind: "agent", ref: "rn-w-bug", state: "pending", since: new Date(T0).toISOString() }] })]);
  assert.equal(requesterHasRestartWatch(req, { home }), false, "no restart item");

  writeWatches(home, [restartSet("owner")]);
  assert.equal(requesterHasRestartWatch({ ...req, requestedBy: "owner" }, { home }), false, "the owner is never an agent requester");

  writeFileSync(path.join(home, "watches.json"), "{not json");
  assert.equal(requesterHasRestartWatch(req, { home }), false, "unreadable registry fails open to 'not watched'");
});

test("idea-1856 (a): a requester with an armed --restart watch (real watches.json) gets no close notice; the prompted lead still gets one", async () => {
  const home = tmp();
  writeWatches(home, [restartSet("rn-ove")]);
  const w = world(home);
  request(home);
  const closes = await runToDone(w, home);
  assert.deepEqual(closes.map((c) => c[1]), ["rn-bug"], "requester skipped: its watch pings it");
  assert.equal(readRestartRequest(home).wake.requester, undefined);
});

test("idea-1856 (a): a requester whose --restart watch already fired for this request gets no close notice (injected requesterWatch)", async () => {
  const home = tmp();
  const seen = [];
  const w = world(home, { requesterWatch: (req) => { seen.push(req.requestedBy); return true; } });
  request(home);
  const closes = await runToDone(w, home);
  assert.deepEqual(closes.map((c) => c[1]), ["rn-bug"]);
  assert.deepEqual(seen, ["rn-ove"], "read once, at close");
});

test("idea-1856 (a) control: with no restart watch the requester gets its own outcome line, without 'lift your hold'", async () => {
  const home = tmp();
  writeWatches(home, [restartSet("rn-ove", { firedAt: new Date(T0 - MIN).toISOString() })]); // an old restart's watch
  const w = world(home);
  request(home);
  const closes = await runToDone(w, home);
  assert.deepEqual(closes.map((c) => c[1]), ["rn-bug", "rn-ove"]);
  assert.match(closes[1][2], /^restart-done: the VS restart finished .*You requested it; there is no hold to lift\.$/);
  assert.doesNotMatch(closes[1][2], /Lift your/i);
  assert.equal(readRestartRequest(home).wake.requester, "rn-ove");
});

// ---- H1b (PLAN_INBOX_1212H, idea-2268, Gemini rn-c5c368a94b2a M1): only a watch that will report THIS request counts ---

const RID = "rr-20261211100000-aaaa";
const iso = (ms) => new Date(ms).toISOString();
const doneReq = (over = {}) => ({ id: RID, requestedBy: "rn-ove", createdAt: iso(T0), state: "done", firedAt: iso(T0 + 10 * MIN), result: { file: "/h/restart-r.json", ok: true, finishedAt: iso(T0 + 14 * MIN) }, ...over });
const restartItem = (over = {}) => ({ kind: "restart", ref: "", state: "waiting", since: iso(T0), ...over });

test("H1b (1): a restart item bound to another request, or with an explicit ref, never reports this request", () => {
  const home = tmp();
  writeWatches(home, [restartSet("rn-ove", { items: [restartItem({ request: "rr-20261211090000-bbbb", requestAt: iso(T0 - 60 * MIN) })] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), false, "bound to an older request");
  writeWatches(home, [restartSet("rn-ove", { items: [restartItem({ ref: "restart-2026-12-11T09-00-00-000Z.json" })] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), false, "an explicit ref to another restart record");
  writeWatches(home, [restartSet("rn-ove", { items: [restartItem({ request: RID, requestAt: iso(T0) })] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), true, "bound to this request");
});

test("H1b (2): a watch that fired after the request was queued but before it fired reported something else", () => {
  const home = tmp();
  // Queued at T0 for a window; an unrelated restart watch fired at T0+5m; the request fired at T0+10m.
  writeWatches(home, [restartSet("rn-ove", { firedAt: iso(T0 + 5 * MIN), items: [restartItem({ state: "done", doneAt: iso(T0 + 5 * MIN) })] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), false);
  writeWatches(home, [restartSet("rn-ove", { firedAt: iso(T0 + 14 * MIN), items: [restartItem({ state: "done", doneAt: iso(T0 + 14 * MIN) })] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), true, "fired after this request fired: its record");
});

test("H1b (3): an unbound restart watch never reports an abort with no restart record, nor a build-stamp abort it reads as ok", () => {
  const home = tmp();
  writeWatches(home, [restartSet("rn-ove")]);
  const noResult = doneReq({ state: "aborted", abortReason: "no restart result within 3h of the fire", result: undefined });
  assert.equal(requesterHasRestartWatch(noResult, { home }), false, "aborted with no restart record: the unbound item waits on");
  const preFire = doneReq({ state: "aborted", abortReason: "aborted by owner", firedAt: undefined, result: undefined });
  assert.equal(requesterHasRestartWatch(preFire, { home }), false, "aborted before firing");
  const stamp = doneReq({ state: "aborted", abortReason: "restart-done FAILED (build-stamp mismatch; runtime 9ca3c0c != tip 10351c0)", result: { file: "/h/restart-r.json", ok: false, degraded: true, finishedAt: iso(T0 + 14 * MIN) } });
  assert.equal(requesterHasRestartWatch(stamp, { home }), false, "the unbound item reads the ok:true record as restart ok");
  const failed = doneReq({ state: "aborted", abortReason: "the restart failed: boom", result: { file: "/h/restart-r.json", ok: false, finishedAt: iso(T0 + 14 * MIN) } });
  assert.equal(requesterHasRestartWatch(failed, { home }), true, "a failed record: the unbound item reports restart-failed");
  // A watch bound to this request reports every outcome (H1: request-aborted / restart-failed / restart ok).
  writeWatches(home, [restartSet("rn-ove", { items: [restartItem({ request: RID, requestAt: iso(T0) })] })]);
  for (const r of [noResult, preFire, stamp, failed]) assert.equal(requesterHasRestartWatch(r, { home }), true, r.abortReason);
  // An unbound item that already finished on an earlier restart (set still armed on other items) reports nothing new.
  writeWatches(home, [restartSet("rn-ove", { items: [restartItem({ state: "done", doneAt: iso(T0 - MIN) }), { kind: "agent", ref: "rn-x", state: "waiting", since: iso(T0) }] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), false);
});

test("H1c M2: a fired unbound watch that fired after the request fired but before its restart finished did not report it", () => {
  const home = tmp();
  writeWatches(home, [restartSet("rn-ove", { firedAt: iso(T0 + 12 * MIN), items: [restartItem({ state: "done", doneAt: iso(T0 + 12 * MIN) })] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), false, "fired 12m (a direct restart), the request's record finished 14m");
  writeWatches(home, [restartSet("rn-ove", { firedAt: iso(T0 + 14 * MIN + 5000), items: [restartItem({ state: "done", doneAt: iso(T0 + 14 * MIN + 5000) })] })]);
  assert.equal(requesterHasRestartWatch(doneReq(), { home }), true);
});

test("H1c H1: an aborted request is reported only by an item that can still ping it, or whose frozen ping was the abort", () => {
  const home = tmp();
  const failed = doneReq({ state: "aborted", abortReason: "the restart failed: boom", result: { file: "/h/restart-r.json", ok: false, finishedAt: iso(T0 + 14 * MIN) } });
  const bound = (over) => restartItem({ request: RID, requestAt: iso(T0), ...over });
  // (b) the watch raced ahead and closed done (restart ok) before the request aborted.
  writeWatches(home, [restartSet("rn-ove", { firedAt: iso(T0 + 15 * MIN), items: [bound({ state: "done", doneAt: iso(T0 + 15 * MIN) })] })]);
  assert.equal(requesterHasRestartWatch(failed, { home }), false, "fired set: its ping said done");
  writeWatches(home, [restartSet("rn-ove", { items: [bound({ state: "done", doneAt: iso(T0 + 15 * MIN) }), { kind: "agent", ref: "rn-x", state: "waiting", since: iso(T0) }] })]);
  assert.equal(requesterHasRestartWatch(failed, { home }), false, "armed set, item already done: it will say done");
  // A fired set whose restart item stalled no-result: frozen, it never pings the abort.
  writeWatches(home, [restartSet("rn-ove", { firedAt: iso(T0 + 15 * MIN), items: [bound({ state: "stalled", reason: "no-result", stallFiredAt: iso(T0 + 5 * MIN) }), { kind: "agent", ref: "rn-x", state: "done", since: iso(T0) }] })]);
  assert.equal(requesterHasRestartWatch(failed, { home }), false, "fired set, restart item stalled no-result");
  // Armed, stalled no-result with its stall ping spent: the abort re-pings it (stepSet), so it counts.
  writeWatches(home, [restartSet("rn-ove", { items: [bound({ state: "stalled", reason: "no-result", stallFiredAt: iso(T0 + 5 * MIN) })] })]);
  assert.equal(requesterHasRestartWatch(failed, { home }), true);
});

test("H1b (3) loop: a request that aborts with no restart record still tells a requester whose only watch is an unbound --restart", async () => {
  const home = tmp();
  writeWatches(home, [restartSet("rn-ove", { createdAt: iso(T0 - MIN), items: [restartItem({ since: iso(T0 - MIN) })] })]);
  const w = world(home);
  request(home);
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "draining");
  w.held = NO_HELD();
  w.now += MIN;
  assert.equal((await loop.tick()).state, "firing");
  const asks = w.sends().length;
  w.now += 3 * 3600_000 + MIN; // no restart record ever lands: the firing timeout aborts it
  assert.equal((await loop.tick()).state, "aborted");
  const closes = w.sends().slice(asks);
  assert.deepEqual(closes.map((c) => c[1]), ["rn-bug", "rn-ove"], closes.map((c) => c.join(" ")).join("\n"));
  assert.match(closes[1][2], /which you requested, (?:FAILED|was aborted).*no restart result within 3h/);
});

// ---- (b) doneBroadcastLeads dedupe ------------------------------------------------------------------------------------

test("idea-1856 (b): leads the restart script's done broadcast reached are skipped 'told by vs restart'; the others are woken once", async () => {
  const home = tmp();
  const w = world(home, { agents: [OVE, BUG, UI, W_BUG, W_UI], held: shells("rn-w-bug", "rn-w-ui") });
  const { id } = request(home, { requestedBy: "owner" });
  const closes = await runToDone(w, home, {
    doneBroadcast: { sent: [{ leadId: "rn-bug", ok: true }, { leadId: "rn-ui", ok: false, error: "busy" }, { ok: true }] },
  });
  assert.deepEqual(closes.map((c) => c[1]), ["rn-ui"], "BUG was told by vs restart; UI's broadcast send failed so the request tells it");
  assert.match(closes[0][2], /^restart-done: .*Lift your background-suite hold/);
  const req = readRestartRequest(home);
  assert.deepEqual(req.result.doneBroadcastLeads, ["rn-bug"], "only ok sends with a leadId are kept");
  assert.deepEqual(req.wake.woken, ["rn-ui"]);
  // OVE is a lead too here (the owner requested): asked, auto-drained without a prompt.
  assert.deepEqual(req.wake.skipped, [{ leadId: "rn-ove", reason: "not asked" }, { leadId: "rn-bug", reason: "told by vs restart" }]);
  assert.ok(w.logs().includes(`restart-done ${TIP} (restart-request ${id}) [woken 1, skipped 2: 1 not asked, 1 told by vs restart]`), w.logs().join("\n"));
});

test("idea-1856 (b): a requester the done broadcast already reached is not told again", async () => {
  const home = tmp();
  const w = world(home, { requesterWatch: () => false });
  request(home);
  const closes = await runToDone(w, home, { doneBroadcast: { sent: [{ leadId: "rn-ove", ok: true }] } });
  assert.deepEqual(closes.map((c) => c[1]), ["rn-bug"]);
});

// ---- (c) requester self-abort -----------------------------------------------------------------------------------------

test("idea-1856 (c): a requester that aborted its own request is not told; the prompted lead is", async () => {
  const home = tmp();
  const w = world(home, { requesterWatch: () => false });
  request(home);
  const loop = w.loop();
  assert.equal((await loop.tick()).state, "draining");
  assert.deepEqual(w.sends().map((c) => c[1]), ["rn-bug"]);
  abortRestartRequest(home, { by: "rn-ove", reason: "superseded", now: w.now + MIN });
  w.now += MIN;
  assert.equal((await loop.tick()).state, "aborted");
  assert.deepEqual(w.sends().slice(1).map((c) => c[1]), ["rn-bug"], "no self-notice to rn-ove");
  assert.equal(readRestartRequest(home).wake.requester, undefined);
});

test("idea-1856 (c): self-abort forms (manual, bare, script control) skip the requester; another aborter or a lookalike id does not", () => {
  const at = new Date(T0).toISOString();
  const close = (abortReason) => stepRequest({
    id: "rr-c",
    tip: TIP,
    requestedBy: "rn-ove",
    createdAt: at,
    state: "aborted",
    abortReason,
    asked: { "rn-bug": { team: "vibesquad", lane: "bug-chaser", askedAt: at, promptedAt: at } },
    drained: {},
    gone: {},
  }, { now: T0 + MIN, leads: [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }] }).filter((a) => a.kind === "send").map((a) => a.leadId);

  assert.deepEqual(close("aborted by rn-ove"), ["rn-bug"]);
  assert.deepEqual(close("aborted by rn-ove: superseded"), ["rn-bug"]);
  assert.deepEqual(close("vs restart abort by rn-ove while the restart waited for runner idle; nothing was stopped"), ["rn-bug"]);
  assert.deepEqual(close("aborted by owner: not now"), ["rn-bug", "rn-ove"], "someone else aborted: the requester is told");
  assert.deepEqual(close("aborted by rn-ove2"), ["rn-bug", "rn-ove"], "a different agent whose id starts with the requester's");
  assert.deepEqual(close("the restart failed: boom"), ["rn-bug", "rn-ove"], "a failure is news to the requester");
});

// ---- (d) quiet vs prompted on one request -----------------------------------------------------------------------------

test("idea-1856 (d): a quiet lead gets nothing for the whole request; the prompted lead gets its ask and exactly one close line", async () => {
  for (const outcome of ["done", "aborted"]) {
    const home = tmp();
    const w = world(home); // UI holds nothing (quiet, auto-drained); BUG holds a suite (prompted)
    const { id } = request(home, { requestedBy: "owner" });
    const loop = w.loop();
    assert.equal((await loop.tick()).state, "draining");
    assert.ok(readRestartRequest(home).asked["rn-ui"].quiet, "UI was never prompted");
    if (outcome === "done") {
      w.held = NO_HELD();
      w.now += MIN;
      assert.equal((await loop.tick()).state, "firing");
      writeResult(home, w.now, { ok: true });
    } else {
      abortRestartRequest(home, { by: "owner", reason: "not now", now: w.now + MIN });
    }
    w.now += MIN;
    assert.equal((await loop.tick()).state, outcome);
    w.now += MIN;
    await loop.tick();

    // OVE is a quiet lead too here (the owner requested, OVE's lane holds nothing).
    assert.ok(readRestartRequest(home).asked["rn-ove"].quiet);
    for (const q of ["rn-ui", "rn-ove"]) assert.deepEqual(w.sends().filter((c) => c[1] === q), [], `${outcome}: quiet ${q} is never sent anything`);
    const bug = w.sends().filter((c) => c[1] === "rn-bug").map((c) => c[2]);
    assert.equal(bug.length, 2, `${outcome}: BUG gets the ask and one close line: ${bug.join(" | ")}`);
    assert.match(bug[1], outcome === "done" ? /^restart-done: / : /was aborted: aborted by owner: not now/);
    assert.equal(w.sends().length, 2, "nothing else was sent (owner requested)");
    const tag = "[woken 1, skipped 2: 2 not asked]";
    assert.ok(w.logs().some((t) => t.includes(id) && t.includes(tag)), w.logs().join("\n"));
  }
});
