import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildTimelineBoard, NO_REASON_RECORDED } from "../src/timelineBoardLogic.ts";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";
import { countNotes, itemContext } from "../src/timelineBoardLayout.ts";

const P = "site";
const agent = (id, over = {}) => ({ id, status: "running", title: `T-${id}`, createdAt: "2026-12-21T10:00:00Z", labels: {}, ...over });
const member = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
const view = (lanes) => ({
  team: { id: P, lanes: lanes.map(l => l.lane) },
  lanes: lanes.map(l => ({ lane: l.lane, members: l.members ?? [] })),
});
const L = (id, over = {}) => ({ id, name: id, ...over });
const status = (over = {}) => ({ projects: {}, work: [], ...over });
const w = (workId, lane, state, over = {}) => ({ workId, project: P, lane, state, ...over });
const run = (s, views, pending = []) => buildTimelineBoard({ status: s, projectId: P, pending, views, });
const byLane = (b, id) => b.lanes.find(l => l.laneId === id);
const sum = (b) => ["active", "blocked", "coming"].map(k => b.lanes.reduce((n, l) => n + l[k].length, 0));

test("works with no optional fields and an empty roster", () => {
  const b = run(status(), []);
  assert.deepEqual(b.totals, { active: 0, blocked: 0, coming: 0 });
  assert.deepEqual(b.lanes, []);
  assert.deepEqual(run(null, []).totals, { active: 0, blocked: 0, coming: 0 });
});

test("running agents are active, roles distinguished, quiet flag", () => {
  const v = view([{ lane: L("a"), members: [
    member(agent("w1", { labels: { job: "build x" } })),
    member(agent("r1"), { agentType: "review" }),
    member(agent("l1"), { kind: "lead", agentType: "lead" }),
    member(agent("b1"), { kind: "brainstorm", agentType: "brainstorm" }),
    member(agent("i1", { status: "idle" })),
  ] }, { lane: L("b") }]);
  const b = run(status(), [v]);
  const a = byLane(b, "a");
  assert.deepEqual(a.active.map(i => [i.agentId, i.role]), [["w1", "building"], ["r1", "review"], ["l1", "lead"], ["b1", "buddy"]]);
  assert.equal(a.active[0].title, "build x");
  assert.equal(a.active[0].createdAt, "2026-12-21T10:00:00Z");
  assert.equal(a.active[0].startedAt, undefined, "creation time is not a start-of-turn time");
  assert.equal(a.quiet, false);
  assert.equal(byLane(b, "b").quiet, true);
  assert.equal(b.totals.active, 4);
});

test("agent merges with the scheduler card that names it", () => {
  const v = view([{ lane: L("a"), members: [member(agent("w1"))] }]);
  const work = w("w-1", "a", "active", { nextAction: "Ship it", dispatch: { attempts: [{ profile: "Implement", agentId: "w1" }] } });
  const b = run(status({ work: [work] }), [v]);
  assert.equal(byLane(b, "a").active.length, 1);
  assert.equal(byLane(b, "a").active[0].workId, "w-1");
  assert.equal(byLane(b, "a").active[0].agentId, "w1");
  assert.equal(b.totals.active, 1);
});

test("active card without a roster agent still shows once", () => {
  const b = run(status({ work: [w("w-2", "a", "active", { nextAction: "Solo" })] }), [view([{ lane: L("a") }])]);
  assert.equal(byLane(b, "a").active.length, 1);
  assert.equal(byLane(b, "a").active[0].source, "work");
});

test("blocked: reasons, placeholder, waitsOn", () => {
  const b = run(status({ work: [
    w("b1", "a", "blocked", { blockReason: "needs API key" }),
    w("b2", "a", "blocked", { blockReason: "  " }),
    w("h1", "a", "held"),
    w("p1", "a", "parked", { blockReason: null }),
  ] }), [view([{ lane: L("a") }])]);
  const [b1, b2, h1, p1] = ["b1", "b2", "h1", "p1"].map(id => byLane(b, "a").blocked.find(i => i.workId === id));
  assert.deepEqual([b1.reason, b1.reasonRecorded, b1.waitsOn], ["needs API key", true, "other"]);
  assert.deepEqual([b2.reason, b2.reasonRecorded], [NO_REASON_RECORDED, false]);
  assert.equal(h1.waitsOn, "owner");
  assert.equal(h1.reason, NO_REASON_RECORDED);
  assert.equal(p1.waitsOn, "other");
  assert.equal(b.totals.blocked, 4);
});

test("needs-you agent and errored lead are blocked, and Blocked beats Active", () => {
  const needs = member(agent("n1"), { attention: { tone: "needs-you", reason: "Pick a colour" } });
  const err = member(agent("e1", { status: "error", lastError: "boom" }), { kind: "lead", agentType: "lead", attention: { tone: "error", reason: "boom" } });
  const silentErr = member(agent("e2", { status: "error" }), { kind: "lead", agentType: "lead" });
  const v = view([{ lane: L("a"), members: [needs, err, silentErr] }]);
  const work = w("w-1", "a", "active", { dispatch: { attempts: [{ agentId: "n1" }] } });
  const b = run(status({ work: [work] }), [v]);
  const a = byLane(b, "a");
  // The Active scheduler row stays visible (e84dac15) but is flagged: the agent needs you, so no agent is confirmed running.
  assert.deepEqual(a.active.map(i => [i.workId, i.noConfirmedAgent]), [["w-1", true]]);
  const n1 = a.blocked.find(i => i.agentId === "n1");
  assert.deepEqual([n1.reason, n1.waitsOn, n1.workId], ["Pick a colour", "owner", undefined]);
  assert.equal(a.blocked.find(i => i.agentId === "e1").waitsOn, "other");
  const e2 = a.blocked.find(i => i.agentId === "e2");
  assert.deepEqual([e2.reason, e2.reasonRecorded], [NO_REASON_RECORDED, false]);
  assert.equal(b.totals.blocked, 3);
});

test("coming order: promises, queued/ready, proposals, laneNext", () => {
  const pending = [{ teamId: P, laneId: "a", authorizationState: "unauthorized", proposal: { id: "prop-1", title: "Idea", status: "open", promise: {} } }];
  const s = status({
    work: [w("q1", "a", "queued", { nextAction: "Queued thing" }), w("r1", "a", "evidence-ready", { nextAction: "Ready thing" })],
    promises: [{ project: P, lane: "a", proposalId: "pa", title: "Promised", workIds: [] }],
    laneNext: { [`${P}/a`]: [{ id: "u1", goal: "Unit one", status: "todo" }] },
  });
  const b = run(s, [view([{ lane: L("a") }])], pending);
  const c = byLane(b, "a").coming;
  assert.deepEqual(c.map(i => i.source), ["promise", "work", "work", "proposal", "laneNext"]);
  assert.equal(c[3].awaitingOwnerOk, true);
  assert.equal(b.totals.coming, 5);
});

test("a promise with a live row appears once, as that row", () => {
  const s = status({
    work: [w("w-1", "a", "queued", { promiseRef: "proposal:pa", nextAction: "Row" })],
    promises: [{ project: P, lane: "a", proposalId: "pa", title: "Promised", workIds: ["w-1"] }],
  });
  const b = run(s, [view([{ lane: L("a") }])]);
  assert.deepEqual(byLane(b, "a").coming.map(i => i.source), ["work"]);
});

test("laneNext: only the current project's key, case-insensitive, no bare fallback", () => {
  const s = status({ laneNext: {
    "SITE/Art": [{ id: "mine", goal: "Mine", status: "todo" }],
    "other/art": [{ id: "theirs", goal: "Theirs", status: "todo" }],
    art: [{ id: "bare", goal: "Bare", status: "todo" }],
  } });
  const b = run(s, [view([{ lane: L("art") }])]);
  assert.deepEqual(byLane(b, "art").coming.map(i => i.workId ?? i.title), ["Mine"]);
  assert.equal(b.totals.coming, 1);
});

test("hidden and removed lanes are dropped; unknown lanes are kept; totals match lists", () => {
  const v = view([
    { lane: L("a"), members: [member(agent("w1"))] },
    { lane: L("h", { hidden: true }), members: [member(agent("w2"))] },
    { lane: L("gone", { state: "removed" }), members: [member(agent("w3"))] },
  ]);
  const s = status({ work: [w("x1", "ghost", "queued"), w("x2", "ghost", "blocked"), w("x3", "h", "queued")] });
  const b = run(s, [v]);
  // A hidden lane shows only for work that is queued or active in the scheduler: x3 is queued, so "h" appears, tagged, with that row only.
  assert.equal(byLane(b, "h").hidden, true);
  assert.deepEqual(byLane(b, "h").coming.map(i => i.workId), ["x3"]);
  assert.equal(byLane(b, "h").active.length, 0, "its running roster agent is counted, not listed");
  assert.equal(byLane(b, "gone"), undefined);
  assert.equal(byLane(b, "ghost").coming.length, 1);
  assert.equal(byLane(b, "ghost").blocked.length, 1);
  assert.deepEqual([b.totals.active, b.totals.blocked, b.totals.coming], [3, 1, 2], "active is the project's 3 distinct running agents");
  assert.deepEqual(sum(b), [1, 1, 2]);
  assert.deepEqual(b.agents, { total: 3, building: 3, review: 0, working: 0, visibleLanes: 1, hiddenLanes: 2 });
});

test("recently finished from landed rows, newest first", () => {
  const s = status({ work: [
    w("d1", "a", "done", { nextAction: "Old", updatedAt: "2026-12-20T00:00:00Z" }),
    w("d2", "a", "done", { nextAction: "New", publish: { finishedAt: "2026-12-21T00:00:00Z" } }),
  ] });
  const b = run(s, [view([{ lane: L("a") }])]);
  assert.deepEqual(byLane(b, "a").recentlyFinished.map(f => f.workId), ["d2", "d1"]);
  assert.equal(byLane(b, "a").quiet, true);
});

test("parseSchedulerStatus keeps promises and laneNext, tolerates absence", () => {
  const p = parseSchedulerStatus({ work: [], projects: {},
    promises: [{ project: P, lane: "a", proposalId: "x" }],
    laneNext: { "site/a": [{ id: "u", goal: "g", status: "todo" }, { nope: 1 }], "site/b": "bad" } });
  assert.equal(p.promises.length, 1);
  assert.deepEqual(p.laneNext, { "site/a": [{ id: "u", goal: "g", status: "todo" }] });
  const bare = parseSchedulerStatus({ work: [], projects: {} });
  assert.equal("promises" in bare, false);
  assert.equal("laneNext" in bare, false);
});

test("held and parked reasons come from the checkpoint that hold/park wrote, never another", () => {
  const cp = (ts, summary, actor = "scheduler") => ({ ts, summary, actor });
  const b = run(status({ work: [
    w("h1", "a", "held", { heldAt: "T2", checkpoints: [cp("T1", "Reset dispatch 1"), cp("T2", "Waiting on legal"), cp("T3", "Reviewer passed", "scheduler")] }),
    w("p1", "a", "parked", { parkedAt: "T5", checkpoints: [cp("T4", "Unrelated"), cp("T5", "Owner parked the project")] }),
    w("h2", "a", "held", { heldAt: "T9", checkpoints: [cp("T1", "Old unrelated note")] }),
    w("h3", "a", "held", { heldAt: "T2", checkpoints: [cp("T2", "hold")] }),
    w("h4", "a", "held", { heldAt: "T2", checkpoints: [cp("T2", "Owner note", "owner")] }),
    w("h5", "a", "held"),
  ] }), [view([{ lane: L("a") }])]);
  const get = id => byLane(b, "a").blocked.find(i => i.workId === id);
  assert.deepEqual([get("h1").reason, get("h1").reasonRecorded], ["Waiting on legal", true]);
  assert.equal(get("p1").reason, "Owner parked the project");
  for (const id of ["h2", "h3", "h4", "h5"]) assert.deepEqual([get(id).reason, get(id).reasonRecorded], [NO_REASON_RECORDED, false], id);
});

test("work with no lane lands in a No lane group and counts in the totals", () => {
  const s = status({ work: [w("n1", "", "queued", { nextAction: "Loose" }), w("n2", "", "blocked", { blockReason: "x" }), w("n3", "", "active"),
    w("n4", "", "done", { nextAction: "Loose done" })] });
  const b = run(s, [view([{ lane: L("a") }])]);
  const none = byLane(b, "_nolane");
  assert.equal(none.name, "No lane");
  assert.deepEqual([none.active.length, none.blocked.length, none.coming.length, none.recentlyFinished.length], [1, 1, 1, 1]);
  assert.equal(none.coming[0].lane, "_nolane");
  assert.deepEqual([b.totals.active, b.totals.blocked, b.totals.coming], [1, 1, 1]);
  assert.equal(byLane(b, ""), undefined);
});

test("startedAt is the current turn start when the roster has it, else absent", () => {
  const v = view([{ lane: L("a"), members: [
    member(agent("t1", { activeTurn: { turnId: "x", startedAt: "2026-12-21T11:30:00Z" } })),
    member(agent("t2", { activeTurn: { turnId: "y", startedAt: null } })),
    member(agent("t3")),
  ] }]);
  const items = byLane(run(status(), [v]), "a").active;
  assert.equal(items.find(i => i.agentId === "t1").startedAt, "2026-12-21T11:30:00Z");
  assert.equal(items.find(i => i.agentId === "t2").startedAt, undefined);
  assert.equal(items.find(i => i.agentId === "t3").startedAt, undefined);
  assert.equal(items.find(i => i.agentId === "t3").createdAt, "2026-12-21T10:00:00Z");
});

test("a finished row does not hide a newly authorized revision of the same promise", () => {
  const s = status({
    work: [w("old", "a", "done", { promiseRef: "proposal:pa", nextAction: "Rev 1" })],
    promises: [{ project: P, lane: "a", proposalId: "pa", title: "Rev 2", revision: 2, workIds: ["old"] }],
  });
  const a = byLane(run(s, [view([{ lane: L("a") }])]), "a");
  assert.deepEqual(a.coming.map(i => [i.source, i.title]), [["promise", "Rev 2"]]);
  assert.deepEqual(a.recentlyFinished.map(f => f.workId), ["old"]);
});

test("an open dispatch attempt never makes an agent count: idle, missing and running agents (M1)", () => {
  const open = id => ({ dispatch: { attempts: [{ profile: "Implement", agentId: id }] } });
  const v = view([{ lane: L("a"), members: [member(agent("idle1", { status: "idle" })), member(agent("run1"))] }]);
  const b = run(status({ work: [
    w("k-idle", "a", "active", open("idle1")), w("k-miss", "a", "active", open("ghost")), w("k-run", "a", "active", open("run1")),
  ] }), [v]);
  const a = byLane(b, "a");
  const get = id => a.active.find(i => i.workId === id);
  // All three rows stay Active, and the roster-running agent is the only one that counts.
  assert.equal(a.active.length, 3);
  assert.equal(b.totals.active, 3);
  assert.deepEqual([get("k-idle").agentId, get("k-idle").noConfirmedAgent], [undefined, true]);
  assert.deepEqual([get("k-miss").agentId, get("k-miss").noConfirmedAgent], [undefined, true]);
  assert.deepEqual([get("k-run").agentId, get("k-run").noConfirmedAgent], ["run1", undefined]);
  assert.deepEqual(a.active.filter(i => i.agentId).map(i => i.agentId), ["run1"]);
});

test("parked, held and blocked belong under Blocked with their reason in the current and a future wave (M2)", () => {
  const cp = (ts, summary) => ({ ts, summary, actor: "scheduler" });
  const rows = [];
  for (const [wave, tag] of [[3, "now"], [4, "future"]]) {
    rows.push(
      w(`p-${tag}`, "a", "parked", { waveNumber: wave, parkedAt: "T1", checkpoints: [cp("T1", "Wait for parts")] }),
      w(`h-${tag}`, "a", "held", { waveNumber: wave, heldAt: "T2", checkpoints: [cp("T2", "Waiting on legal")] }),
      w(`b-${tag}`, "a", "blocked", { waveNumber: wave, blockReason: "Needs API key" }),
    );
  }
  const b = run(status({ projects: { [P]: { waveNumber: 3 } }, work: rows }), [view([{ lane: L("a") }])]);
  const a = byLane(b, "a");
  const get = id => a.blocked.find(i => i.workId === id);
  const want = { p: "Wait for parts", h: "Waiting on legal", b: "Needs API key" };
  for (const tag of ["now", "future"]) for (const k of ["p", "h", "b"]) {
    assert.equal(get(`${k}-${tag}`)?.reason, want[k], `${k}-${tag}`);
    assert.equal(get(`${k}-${tag}`).reasonRecorded, true, `${k}-${tag}`);
  }
  assert.deepEqual([a.blocked.length, a.coming.length, b.totals.blocked, b.totals.coming], [6, 0, 6, 0]);
  assert.equal(get("h-future").waitsOn, "owner");
  assert.equal(get("p-future").waitsOn, "other");
});

test("a stale attempt never pulses the old lane: the agent now runs in another lane (M4)", () => {
  const v = view([{ lane: L("old") }, { lane: L("new"), members: [member(agent("mover"))] }]);
  const b = run(status({ work: [w("k-old", "old", "active", { dispatch: { attempts: [{ profile: "Implement", agentId: "mover" }] } })] }), [v]);
  const old = byLane(b, "old"), now = byLane(b, "new");
  assert.deepEqual(old.active.map(i => [i.agentId, i.noConfirmedAgent]), [[undefined, true]]);
  assert.deepEqual(now.active.map(i => i.agentId), ["mover"]);
});

test("itemContext: live=false says last known and never claims no agent confirmed running", () => {
  const item = { key: "k", workId: "w", title: "Do it", bucket: "active", noConfirmedAgent: true };
  const live = itemContext(item, "desk", "site", Date.now(), true);
  assert.match(live, /Active, no agent confirmed running/);
  const stale = itemContext(item, "desk", "site", Date.now(), false);
  assert.match(stale, /Active \(last known\)/);
  assert.doesNotMatch(stale, /no agent confirmed running/);
  assert.match(itemContext({ ...item, bucket: "blocked" }, "desk", "site", Date.now(), false), /Blocked \(last known\)/);
  assert.match(itemContext({ ...item, bucket: "coming" }, "desk", "site", Date.now(), false), /Coming \(last known\)/);
});

test("M4: stopped work (retired needs-owner, not held) is not 'needs you' on the Board", () => {
  const b = run(status({ work: [
    w("s1", "a", "blocked", { retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" } }),
    w("s2", "a", "parked", { dispatch: { status: "needs-owner", reason: "PROMISE_UNAUTHORIZED" } }),
    w("h1", "a", "held", { retired: { outcome: "needs-owner", reason: "X_Y" } }),
  ] }), [view([{ lane: L("a") }])]);
  const get = id => byLane(b, "a").blocked.find(i => i.workId === id);
  assert.deepEqual([get("s1").waitsOn, get("s1").stopped, get("s1").reasonCode], ["other", true, "PROMISE_UNAUTHORIZED"]);
  assert.deepEqual([get("s2").waitsOn, get("s2").stopped], ["other", true]);
  assert.deepEqual([get("h1").waitsOn, get("h1").stopped], ["owner", undefined]);
  assert.equal(countNotes(b).needYou, 1);
});
