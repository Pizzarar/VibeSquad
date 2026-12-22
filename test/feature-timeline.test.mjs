import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimeline, featureName, managedWorktree, DONE_WINDOW, NO_REASON } from "../src/featureTimelineLogic.ts";

const P = "site";
const NOW = 2_000_000_000_000;
const agent = (id, over = {}) => ({ id, status: "running", title: null, createdAt: "2026-12-21T10:00:00Z", updatedAt: "2026-12-22T10:00:00Z", labels: {}, cwd: "/x", ...over });
const member = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
const L = (id, over = {}) => ({ id, name: id, ...over });
const view = (lanes, teamLanes) => ({ team: { id: P, lanes: teamLanes ?? lanes.map(l => l.lane) }, lanes: lanes.map(l => ({ lane: l.lane, members: l.members ?? [] })) });
const status = (over = {}) => ({ projects: {}, work: [], ...over });
const w = (workId, lane, state, over = {}) => ({ workId, project: P, lane, state, ...over });
const run = (s, views, pending = []) => buildFeatureTimeline({ status: s, projectId: P, pending, views, now: NOW });
const WT = (unit) => `/home/u/.vibesquad/worktrees/${P}/${unit}`;
const attn = (tone, reason) => ({ tone, reason });

test("names: slug is humanized, ids/branches/worker names are never shown", () => {
  assert.equal(featureName("close-shared-draft"), "Close shared draft");
  assert.equal(featureName("Desk160 · Timeline feature data"), "Timeline feature data");
  assert.equal(featureName("Shell v2 (Carbon U1/U3/U4)"), "Shell v2 (Carbon U1/U3/U4)", "a title with spaces may contain slashes");
  assert.ok(featureName("x ".repeat(100)).length <= 80);
  for (const bad of ["Desk160", "rn-051b6ec79eca", "work-1234", "proposal:abc", "feat/x-y", "8f3a2c9d1e7b4a"]) assert.equal(featureName(bad), "", bad);
});

test("managedWorktree parses project and unit", () => {
  assert.deepEqual(managedWorktree(`${WT("My-Unit")}/src`), { project: "site", unit: "my-unit" });
  assert.equal(managedWorktree("/home/u/projects/site"), null);
});

test("name order: work title, promise, proposal, unit, job, lane", () => {
  const v = view([{ lane: L("a", { name: "Alpha lane" }), members: [member(agent("w1", { labels: { job: "job-name" } }))] }]);
  const s = (over, wk) => status({ work: [w("w-1", "a", "active", { dispatch: { attempts: [{ agentId: "w1" }] }, ...wk })], ...over });
  assert.deepEqual(run(s({}, { nextAction: "Ship it" }), [v]).shown[0].nameSource, "work");
  const p = { project: P, lane: "a", proposalId: "p1", title: "Promise title" };
  const r2 = run(s({ promises: [p] }, { promiseRef: "proposal:p1" }), [v]).shown[0];
  assert.deepEqual([r2.name, r2.nameSource], ["Promise title", "promise"]);
  const pend = [{ teamId: P, laneId: "a", proposal: { id: "p2", title: "Proposal title", status: "open", promise: {} } }];
  const r3 = run(s({}, { promiseRef: "proposal:p2" }), [v], pend).shown[0];
  assert.deepEqual([r3.name, r3.nameSource], ["Proposal title", "proposal"]);
  const r4 = run(s({ laneNext: { [`${P}/a`]: [{ id: "w-1", goal: "Unit goal", status: "open" }] } }, {}), [v]).shown[0];
  assert.deepEqual([r4.name, r4.nameSource], ["Unit goal", "unit"]);
  const r5 = run(s({}, {}), [v]).shown[0];
  assert.deepEqual([r5.name, r5.nameSource], ["Job name", "job"]);
  const v2 = view([{ lane: L("a", { name: "Alpha lane" }), members: [member(agent("w1"))] }]);
  const r6 = run(s({}, {}), [v2]).shown[0];
  assert.deepEqual([r6.name, r6.nameSource], ["Alpha lane", "lane"]);
});

test("grouping 1: the work item naming the agent owns it", () => {
  const v = view([{ lane: L("a"), members: [member(agent("w1")), member(agent("r1"), { agentType: "review" })] }]);
  const wk = w("w-1", "a", "active", { nextAction: "Do it", dispatch: { attempts: [{ agentId: "w1", outcome: "written" }, { profile: "Review", agentId: "r1" }] } });
  const t = run(status({ work: [wk] }), [v]);
  assert.equal(t.shown.length, 1);
  assert.deepEqual(t.shown[0].agentIds.sort(), ["r1", "w1"]);
});

test("grouping 2: labels.unit matching a recorded unit", () => {
  const ln = { [`${P}/a`]: [{ id: "u-1", goal: "recorded goal", status: "open" }] };
  const v = view([{ lane: L("a"), members: [member(agent("w1", { labels: { unit: "u-1" } })), member(agent("w2", { labels: { unit: "U-1" } })), member(agent("w3", { labels: { unit: "other" } }))] }]);
  const t = run(status({ laneNext: ln }), [v]);
  const unitRow = t.shown.find(r => r.nameSource === "unit");
  assert.deepEqual(unitRow.agentIds.sort(), ["w1", "w2"]);
  assert.equal(unitRow.name, "Recorded goal");
  assert.equal(t.shown.length, 2);
  assert.equal(t.coming.length, 0, "a recorded unit already running is not also coming");
});

test("grouping 3: shared managed worktree, reviewer included", () => {
  const v = view([{ lane: L("a"), members: [
    member(agent("w1", { cwd: WT("close-shared-draft"), labels: { job: "Close shared draft" } })),
    member(agent("r1", { cwd: `${WT("close-shared-draft")}/src` }), { agentType: "review" }),
    member(agent("w2", { cwd: WT("other-thing") })),
  ] }]);
  const t = run(status(), [v]);
  assert.equal(t.shown.length, 2);
  const f = t.shown.find(r => r.agentIds.includes("w1"));
  assert.deepEqual(f.agentIds.sort(), ["r1", "w1"]);
  assert.deepEqual([f.name, f.nameSource], ["Close shared draft", "job"]);
});

test("grouping 4 + lead rule: lane row only for plain workers; a lead joins an existing row, never adds one", () => {
  const v = view([{ lane: L("a", { name: "Alpha" }), members: [
    member(agent("l1"), { kind: "lead", agentType: "lead" }),
    member(agent("b1"), { kind: "brainstorm", agentType: "brainstorm" }),
    member(agent("w1")), member(agent("w2")),
  ] }]);
  const t = run(status(), [v]);
  assert.equal(t.shown.length, 1);
  assert.equal(t.shown[0].key, "lane:a");
  assert.deepEqual(t.shown[0].agentIds.sort(), ["b1", "l1", "w1", "w2"]);
  // a lead alone with nothing else in its lane is its own lane row
  const only = run(status(), [view([{ lane: L("a"), members: [member(agent("l1"), { kind: "lead", agentType: "lead" })] }])]);
  assert.equal(only.shown.length, 1);
  assert.equal(only.shown[0].nameSource, "lane");
});

test("lead needs-you escalates the lane's feature to needs-owner with the ask", () => {
  const v = view([{ lane: L("a"), members: [
    member(agent("l1", { status: "idle" }), { kind: "lead", agentType: "lead", attention: attn("needs-you", "Approve the plan?") }),
    member(agent("w1", { cwd: WT("x-y") })),
  ] }]);
  const t = run(status(), [v]);
  assert.equal(t.shown.length, 1);
  assert.equal(t.shown[0].state, "needs-owner");
  assert.deepEqual(t.shown[0].ask, { id: "l1", text: "Approve the plan?" });
  assert.equal(t.counts.needsYou, 1);
});

test("order: needs-owner, running, errored with dismiss; errored without one is quiet; needs-owner never folds", () => {
  const v = view([{ lane: L("a"), members: [
    member(agent("run", { cwd: WT("run-a") })),
    member(agent("ask", { cwd: WT("ask-a"), status: "idle" }), { attention: attn("permission", "Allow Bash?") }),
    member(agent("err", { cwd: WT("err-a"), status: "error", lastError: "boom" }), { attention: attn("error", "boom") }),
    member(agent("rel", { cwd: WT("rel-a"), status: "error", lastError: "bad", labels: { "vs.err-relayed": "t1" }, errorTurnId: "t1" }), { attention: attn("error", "bad") }),
    member(agent("lead"), { kind: "lead", agentType: "lead" }),
  ] }]);
  const t = run(status(), [v]);
  assert.deepEqual(t.shown.map(r => r.state), ["needs-owner", "running", "errored"]);
  const err = t.shown[2];
  assert.deepEqual(err.dismissAgent, { id: "err", reason: "boom" });
  assert.equal(t.quiet.length, 1);
  assert.deepEqual([t.quiet[0].state, t.quiet[0].dismissAgent], ["errored", null]);
  assert.deepEqual(t.counts, { now: 1, needsYou: 1, coming: 0, done: null });
});

test("a worker error goes to its live lead, not the owner; without a lead the owner can dismiss it", () => {
  const errAgent = { cwd: WT("e"), status: "error", lastError: "x", labels: { "vs.err-relayed": "t9" }, errorTurnId: "t9" };
  const withLead = view([{ lane: L("a"), members: [member(agent("e1", errAgent), { attention: attn("error", "x") }), member(agent("l", { status: "idle" }), { kind: "lead", agentType: "lead" })] }]);
  const a = run(status(), [withLead]);
  assert.equal(a.shown.length, 0);
  assert.equal(a.quiet[0].dismissAgent, null);
  const noLead = view([{ lane: L("a"), members: [member(agent("e1", errAgent), { attention: attn("error", "x") })] }]);
  assert.deepEqual(run(status(), [noLead]).shown[0].dismissAgent, { id: "e1", reason: "x" });
});

test("tool clock from the open tool call", () => {
  const v = view([{ lane: L("a"), members: [member(agent("w1", { openToolSince: NOW - 90_000, openToolName: "Bash" })), member(agent("w2", { cwd: WT("z-z") }))] }]);
  const t = run(status(), [v]);
  assert.deepEqual(t.shown.find(r => r.agentIds.includes("w1")).tool, { name: "Bash", since: NOW - 90_000 });
  assert.equal(t.shown.find(r => r.agentIds.includes("w2")).tool, null);
});

test("hidden or removed lanes never appear anywhere", () => {
  const hidden = L("h", { hidden: true });
  const v = view([
    { lane: hidden, members: [member(agent("wh")), member(agent("ph", { status: "idle" }), { attention: attn("permission", "ask") })] },
    { lane: L("rm", { state: "removed" }), members: [member(agent("wr"))] },
  ]);
  const s = status({ work: [w("x1", "h", "blocked", { blockReason: "stuck" }), w("x2", "h", "queued"), w("x3", "h", "done")], laneNext: { [`${P}/h`]: [{ id: "n1", goal: "hidden next", status: "open" }] } });
  const t = run(s, [v]);
  assert.deepEqual([t.shown.length, t.quiet.length, t.coming.length, t.counts.done], [0, 0, 0, null]);
});

test("work: blocked on owner shows needs-owner; held too; blocked on other is quiet errored with reason", () => {
  const v = view([{ lane: L("a") }]);
  const s = status({ work: [
    w("held-1", "a", "held", { nextAction: "Held thing", heldAt: "t1", checkpoints: [{ ts: "t1", actor: "scheduler", summary: "waiting for OK" }] }),
    w("blk-1", "a", "blocked", { nextAction: "Blocked thing", blockReason: "needs a decision from planning" }),
  ] });
  const t = run(s, [v]);
  assert.deepEqual(t.shown.map(r => [r.name, r.state, r.reason]), [["Held thing", "needs-owner", "waiting for OK"]]);
  assert.deepEqual(t.quiet.map(r => [r.name, r.state, r.reason]), [["Blocked thing", "errored", "needs a decision from planning"]]);
  assert.deepEqual(t.shown[0].ask, { id: null, text: "waiting for OK" });
});

test("idea-3420: parked work retired needs-owner PROMISE_UNAUTHORIZED, no blockReason: code shown, waits on owner", () => {
  const v = view([{ lane: L("a") }]);
  const s = status({ work: [w("w-p", "a", "parked", { nextAction: "Wave unit", parkedAt: "t9", retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" } })] });
  const t = run(s, [v]);
  assert.equal(t.shown.length, 1);
  const r = t.shown[0];
  assert.equal(r.state, "needs-owner");
  assert.equal(r.reasonCode, "PROMISE_UNAUTHORIZED");
  assert.match(r.reason, /^PROMISE_UNAUTHORIZED · the Promise has no owner authorization/);
  assert.equal(r.ask.text, r.reason);
  assert.equal(t.counts.needsYou, 1);
});

test("idea-3420: nothing recorded keeps 'No reason recorded' and does not wait on the owner", () => {
  const v = view([{ lane: L("a") }]);
  const t = run(status({ work: [w("w-p", "a", "parked", { nextAction: "Mystery", parkedAt: "t9" })] }), [v]);
  assert.equal(t.shown.length, 0);
  assert.deepEqual([t.quiet[0].reason, t.quiet[0].reasonCode, t.quiet[0].state], [NO_REASON, null, "errored"]);
});

test("idea-3420: retired on finished or cancelled work is never a needs-owner row", () => {
  const v = view([{ lane: L("a") }]);
  const ret = { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" };
  const t = run(status({ work: [w("d1", "a", "done", { nextAction: "Finished", retired: ret }), w("c1", "a", "cancelled", { nextAction: "Cancelled", retired: ret })] }), [v]);
  assert.deepEqual([t.shown.length, t.quiet.length, t.counts.needsYou], [0, 0, 0]);
  assert.equal(t.coming.length, 0, "cancelled work is not coming");
  assert.equal(t.counts.done, 1);
  assert.equal(t.doneWindow, DONE_WINDOW);
});

test("active work with no confirmed agent is quiet idle, not running", () => {
  const t = run(status({ work: [w("a1", "a", "active", { nextAction: "Lonely" })] }), [view([{ lane: L("a") }])]);
  assert.deepEqual(t.shown, []);
  assert.deepEqual([t.quiet[0].state, t.quiet[0].reason], ["idle", "No running agent confirmed"]);
  assert.equal(t.counts.now, 0);
});

test("coming: promise, work, proposal, laneNext; recorded order within; duplicates removed; count matches", () => {
  const v = view([{ lane: L("a") }, { lane: L("b") }]);
  const pend = [{ teamId: P, laneId: "a", proposal: { id: "pp", title: "Prop one", status: "open", promise: {} } }];
  const s = status({
    promises: [{ project: P, lane: "a", proposalId: "pr1", title: "Promise one" }, { project: P, lane: "b", proposalId: "pr2", title: "Promise two" }],
    work: [w("q1", "a", "queued", { nextAction: "queued-thing" }), w("q2", "b", "queued", { nextAction: "Second queued" })],
    laneNext: { [`${P}/a`]: [{ id: "n1", goal: "Next one", status: "open" }, { id: "n2", goal: "Queued thing", status: "open" }], [`${P}/b`]: [{ id: "n3", goal: "Next three", status: "open" }] },
  });
  const t = run(s, [v], pend);
  assert.deepEqual(t.coming.map(c => [c.source, c.name]), [
    ["promise", "Promise one"], ["promise", "Promise two"], ["work", "Queued thing"], ["work", "Second queued"], ["proposal", "Prop one"], ["laneNext", "Next one"], ["laneNext", "Next three"],
  ]);
  assert.equal(t.counts.coming, t.coming.length);
  assert.equal(t.coming.find(c => c.source === "proposal").awaitingOwnerOk, true);
  assert.equal(t.coming.find(c => c.source === "promise").awaitingOwnerOk, false);
});

test("unknown stays unknown: null counts, known=false, no invented items", () => {
  const v = view([{ lane: L("a"), members: [member(agent("w1"))] }]);
  const noStatus = run(null, [v]);
  assert.equal(noStatus.known, false);
  assert.deepEqual(noStatus.counts, { now: null, needsYou: null, coming: null, done: null });
  assert.deepEqual(noStatus.coming, []);
  const noTree = run(status(), []);
  assert.equal(noTree.known, false);
  assert.deepEqual(noTree.counts, { now: null, needsYou: null, coming: null, done: null });
  const ok = run(status(), [view([{ lane: L("a") }])]);
  assert.equal(ok.known, true);
  assert.deepEqual(ok.counts, { now: 0, needsYou: 0, coming: 0, done: null }, "no landed row recorded: done is unknown, not 0");
});

test("client without cwd or labels still works", () => {
  const a = agent("w1"); delete a.cwd; delete a.labels;
  const t = run(status(), [view([{ lane: L("a", { name: "Alpha" }), members: [member(a)] }])]);
  assert.equal(t.shown[0].name, "Alpha");
});
