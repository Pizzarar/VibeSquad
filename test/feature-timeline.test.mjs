import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimeline, comingStateLabel, featureName, managedWorktree, ownerText, profileRoleKey, workerWrites, DONE_WINDOW, NO_REASON } from "../src/featureTimelineLogic.ts";
import { ROLE_TABLE } from "../server/role-route.mjs";
import { DEFAULT_PACK_PROFILES, LEGACY_PROFILE_ALIASES, LEGACY_PROFILE_ROLES } from "../server/profiles.mjs";
import { COORDINATOR_PROFILES } from "../server/coordinator-profiles.mjs";

const P = "site";
const NOW = 2_000_000_000_000;
const agent = (id, over = {}) => ({ id, status: "running", title: null, createdAt: "2026-12-21T10:00:00Z", updatedAt: "2026-12-22T10:00:00Z", labels: {}, cwd: "/x",
  // A crash is recent unless the test says otherwise: one older than three days leaves the page.
  ...(over.status === "error" && { updatedAt: new Date(NOW - 60_000).toISOString() }), ...over });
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
  // a running lead or Buddy alone with nothing else in its lane is not a feature: no row
  const only = run(status(), [view([{ lane: L("a"), members: [member(agent("l1"), { kind: "lead", agentType: "lead" }), member(agent("b1"), { kind: "brainstorm", agentType: "brainstorm" })] }])]);
  assert.equal(only.shown.length + only.quiet.length, 0);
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

test("idea-3420 + stopped: parked work retired needs-owner PROMISE_UNAUTHORIZED has no open ask: stopped, quiet, code kept", () => {
  const v = view([{ lane: L("a") }]);
  const s = status({ work: [w("w-p", "a", "parked", { nextAction: "Wave unit", parkedAt: "t9", retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" } })] });
  const t = run(s, [v]);
  assert.equal(t.shown.length, 0);
  const r = t.quiet[0];
  assert.deepEqual([r.state, r.stopped, r.ask, r.dismissAgent, r.reasonCode], ["errored", true, null, null, "PROMISE_UNAUTHORIZED"]);
  assert.match(r.reason, /^PROMISE_UNAUTHORIZED · the Promise has no owner authorization/);
  assert.equal(t.counts.needsYou, 0);
});

test("stopped: a held row (the owner can resume it) is a real ask and stays needs-owner, stopped false", () => {
  const t = run(status({ work: [w("h1", "a", "held", { nextAction: "Held", heldAt: "t1", retired: { outcome: "needs-owner", reason: "X_Y" } })] }), [view([{ lane: L("a") }])]);
  assert.deepEqual([t.shown[0].state, t.shown[0].stopped, t.counts.needsYou], ["needs-owner", false, 1]);
  assert.ok(t.shown[0].ask);
});

test("stopped is false on a running row", () => {
  const t = run(status(), [view([{ lane: L("a"), members: [member(agent("w1"))] }])]);
  assert.equal(t.shown[0].stopped, false);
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
    ["promise", "Promise one"], ["promise", "Promise two"], ["work", "Queued thing"], ["work", "Second queued"], ["proposal", "Prop one"], ["laneNext", "Next one"], ["laneNext", "Queued thing"], ["laneNext", "Next three"],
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

const dl = L("desk-redesign", { code: "Desk", name: "Desk" });
const longTitle = "Feature-based Timeline (features and work state, lanes as plumbing) per Desk mock: src/ShellV2Timeline.tsx and a lot more words here";

test("rule 4: a long work title is not a name; promise title, then unit id, then head phrase, then lane", () => {
  const long = { nextAction: longTitle };
  const p = { project: P, lane: "a", proposalId: "p1", title: "Promise name" };
  let r = run(status({ work: [w("wrk_abc_123", "a", "parked", { ...long, promiseRef: "proposal:p1", parkedAt: "t" })], promises: [p] }), [view([{ lane: L("a") }])]).quiet[0];
  assert.deepEqual([r.name, r.nameSource], ["Promise name", "promise"]);
  r = run(status({ work: [w("bug-3453-watch-stale", "a", "parked", { ...long, parkedAt: "t" })] }), [view([{ lane: L("a") }])]).quiet[0];
  assert.deepEqual([r.name, r.nameSource], ["Bug 3453 watch stale", "unit"]);
  r = run(status({ work: [w("wrk_abc_123", "a", "parked", { ...long, parkedAt: "t" })] }), [view([{ lane: L("a", { name: "Feature wave" }) }])]).quiet[0];
  assert.deepEqual([r.name, r.nameSource], ["Feature-based Timeline", "work"]);
  assert.ok(r.next.startsWith("Feature-based Timeline"));
  r = run(status({ work: [w("wrk_abc_123", "a", "parked", { nextAction: "Short title.", parkedAt: "t" })] }), [view([{ lane: L("a") }])]).quiet[0];
  assert.deepEqual([r.name, r.next], ["Short title", null]);
});

test("rule 1: worktree name drops the lane prefix and -rN; reviewer and other jobs never rename it", () => {
  const v = view([{ lane: dl, members: [
    member(agent("r1", { cwd: WT("desk-decide-inline-r2"), labels: { job: "review-decide-inline" } }), { agentType: "review" }),
    member(agent("w1", { cwd: WT("desk-feature-timeline"), labels: { job: "timeline-feature-names" } })),
    member(agent("w2", { cwd: WT("desk-feature-timeline"), labels: { job: "timeline-ui-finish" } })),
    member(agent("w3", { cwd: WT("plain-thing") })),
  ] }]);
  const t = run(status(), [v]);
  const byAgent = id => t.shown.find(r => r.agentIds.includes(id));
  assert.deepEqual([byAgent("r1").name, byAgent("r1").nameSource], ["Decide inline", "job"]);
  assert.deepEqual([byAgent("w1").name, byAgent("w1").nameSource], ["Feature timeline", "job"]);
  assert.equal(byAgent("w2"), byAgent("w1"));
  assert.equal(byAgent("w3").name, "Plain thing");
});

test("rule 2: labels.feature joins agents across worktrees, ranks before the worktree, after a unit; reviewer joins", () => {
  const v = view([{ lane: dl, members: [
    member(agent("w1", { cwd: WT("desk-alpha"), labels: { feature: "Decide inline" } })),
    member(agent("w2", { cwd: WT("desk-beta-r2"), labels: { feature: "decide inline" } })),
    member(agent("r1", { cwd: WT("desk-alpha") }), { agentType: "review" }),
    member(agent("w4", { cwd: WT("desk-other"), labels: { feature: "Other thing" } })),
  ] }]);
  const t = run(status(), [v]);
  assert.equal(t.shown.length, 2);
  const f = t.shown.find(r => r.agentIds.includes("w1"));
  assert.deepEqual([f.agentIds.sort(), f.name, f.nameSource], [["r1", "w1", "w2"], "Decide inline", "job"]);
  // a unit match outranks the feature label
  const ln = { [`${P}/desk-redesign`]: [{ id: "u-1", goal: "Unit goal", status: "open" }] };
  const t2 = run(status({ laneNext: ln }), [view([{ lane: dl, members: [member(agent("w1", { labels: { feature: "Decide inline", unit: "u-1" } }))] }])]);
  assert.deepEqual([t2.shown[0].name, t2.shown[0].nameSource], ["Unit goal", "unit"]);
});

test("rule 3: a reviewer's job names a row only when nothing else can", () => {
  const v = view([{ lane: dl, members: [member(agent("r1", { labels: { job: "review-thing" } }), { agentType: "review" }), member(agent("w1", { labels: { job: "write-thing" } }))] }]);
  assert.equal(run(status(), [v]).shown[0].name, "Write thing");
});

test("rule 5: next clips on a word boundary near 110, null when empty, a bare slug, or only the name", () => {
  const mk = na => run(status({ work: [w("wrk_x_1", "a", "parked", { nextAction: na, parkedAt: "t" })] }), [view([{ lane: L("a") }])]).quiet[0];
  const words = "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon";
  const r = mk(`${words} more. Second sentence.`);
  assert.ok(r.next.length <= 111 && r.next.endsWith("…"), r.next);
  assert.ok(!/\s…$/.test(r.next) && words.startsWith(r.next.slice(0, -1)), "ends on a word boundary");
  assert.equal(mk("").next, null);
  assert.equal(mk("close-shared-draft").next, null);
  assert.equal(mk("rn-051b6ec79eca").next, null);
});

test("rule 6: a lead alone makes a row only when it asks or errored, named by the lane's own name", () => {
  const lead = (over, m = {}) => run(status(), [view([{ lane: L("a", { name: "Alpha" }), members: [member(agent("l1", over), { kind: "lead", agentType: "lead", ...m })] }])]);
  assert.equal(lead({}).shown.length, 0);
  const ask = lead({ status: "idle" }, { attention: attn("needs-you", "Pick a colour?") });
  assert.deepEqual([ask.shown[0].name, ask.shown[0].nameSource, ask.shown[0].state], ["Alpha", "lane", "needs-owner"]);
  const err = lead({ status: "error", lastError: "boom" }, { attention: attn("error", "boom") });
  assert.deepEqual([err.shown[0].name, err.shown[0].state], ["Alpha", "errored"]);
});

test("a title is never the project name, a lane code or an agent id", () => {
  const hub = L("site-hub", { name: "Site", code: "sit" });
  const lead = (over = {}, m = {}) => member(agent("l1", { title: "Hub12 · Site", ...over }), { kind: "lead", agentType: "lead", ...m });
  const go = (...members) => run(status(), [{ team: { id: P, name: "Site", lanes: [hub] }, lanes: [{ lane: hub, members }] }]);
  assert.equal(go(lead()).shown.length, 0, "a running hub lead is not a feature");
  const names = t => [...t.shown, ...t.quiet].map(r => r.name);
  assert.deepEqual(names(go(lead(), member(agent("w1", { title: "Hub13 · Fix the login page" })))), ["Fix the login page"]);
  assert.deepEqual(names(go(member(agent("w1", { title: "Fix the login page" })))), ["Fix the login page"], "a recorded title without a worker name counts");
  assert.deepEqual(names(go(member(agent("w1", { title: "Header polish · Site" })))), ["Header polish"], "the project after the dot is not the name");
  assert.deepEqual(names(go(member(agent("w1", { title: "Hub14 · Site" })))), ["Unnamed work"]);
  assert.deepEqual(names(go(member(agent("w1", { labels: { feature: "Site", job: "sit" }, title: "Hub15" })))), ["Unnamed work"]);
  assert.deepEqual(names(go(lead({ status: "idle" }, { attention: attn("needs-you", "Pick a colour?") }))), ["Question for you"]);
  assert.deepEqual(names(go(lead({ status: "error", lastError: "boom" }, { attention: attn("error", "boom") }))), ["Coordinator stopped on an error"]);
});

test("approved: awaiting-start promises leave coming, keep order; landed is done; in-progress and others per rule", () => {
  const v = view([{ lane: L("a") }]);
  const pend = [{ teamId: P, laneId: "a", proposal: { id: "pp", title: "Prop one", status: "open", promise: {} } }];
  const s = status({
    promises: [
      { project: P, lane: "a", proposalId: "p1", title: "First", state: "awaiting-start" },
      { project: P, lane: "a", proposalId: "p2", title: "Gone", state: "landed" },
      { project: P, lane: "a", proposalId: "p3", title: "Running", state: "in-progress" },
      { project: P, lane: "a", proposalId: "p4", title: "Second", state: "awaiting-start" },
      { project: P, lane: "a", proposalId: "p5", title: "No state", },
    ],
    work: [w("q1", "a", "queued", { nextAction: "Queued thing" })],
    laneNext: { [`${P}/a`]: [{ id: "n1", goal: "Next one", status: "open" }] },
  });
  const t = run(s, [v], pend);
  // p3 is in-progress with no feature row carrying it: it must not vanish, so it is listed with the approved group.
  assert.deepEqual(t.approved.map(c => [c.name, c.source]), [["First", "promise"], ["Running", "promise"], ["Second", "promise"]]);
  assert.deepEqual(t.coming.map(c => c.name), ["No state", "Queued thing", "Prop one", "Next one"]);
  assert.equal(t.counts.coming, t.coming.length);
  assert.equal(t.counts.done, 1, "the landed promise counts as done");
  assert.equal(run(null, [v]).approved.length, 0);
  // Once a running row carries the promise (its promise:<id> work row), it is that row and not an approved entry.
  const carried = run(status({ ...s, work: [...s.work, w("promise:p3", "a", "active", { nextAction: "Running" })] }), [v], pend);
  assert.ok([...carried.shown, ...carried.quiet].some(r => r.key === "work:promise:p3"), "the promise work row is a feature row");
  assert.deepEqual(carried.approved.map(c => c.name), ["First", "Second"]);
});

test("running laneNext units: not coming, no invented row, name a running row by labels.unit", () => {
  const ln = { [`${P}/a`]: [{ id: "u-run", goal: "Running goal", status: "running" }, { id: "u-open", goal: "Open goal", status: "open" }] };
  const none = run(status({ laneNext: ln }), [view([{ lane: L("a") }])]);
  assert.deepEqual(none.coming.map(c => c.name), ["Open goal"]);
  assert.equal(none.shown.length + none.quiet.length, 0);
  const named = run(status({ laneNext: ln }), [view([{ lane: L("a"), members: [member(agent("w1", { labels: { unit: "u-run" } }))] }])]);
  assert.deepEqual([named.shown[0].name, named.shown[0].nameSource], ["Running goal", "unit"]);
});

test("coming state: plain words only, never the raw lane status", () => {
  for (const raw of ["todo", "TODO", "queued", "ready", "proposed", "awaiting-start", "", undefined, "weird_enum"]) assert.equal(comingStateLabel(raw), "", String(raw));
  assert.equal(comingStateLabel("blocked"), "Blocked");
  assert.equal(comingStateLabel("evidence-ready"), "Ready for review");
  assert.equal(comingStateLabel(" In-Progress "), "Started");
});

// Round-2 fixes (Desk174 M1-M4, L1).
const errM = (id, extra = {}) => member(agent(id, { status: "error", lastError: `${id} broke`, ...extra }), { attention: attn("error", `${id} broke`) });

test("M1: a running agent keeps the row running and its errored agent still shows, with its own Dismiss", () => {
  const v = view([{ lane: L("a"), members: [
    member(agent("r1", { labels: { feature: "Shared feature" } })),
    errM("e1", { labels: { feature: "Shared feature" } }),
  ] }]);
  const t = run(status(), [v]);
  assert.equal(t.shown.length, 1);
  const r = t.shown[0];
  assert.equal(r.state, "running");
  assert.deepEqual(r.errors, [{ id: "e1", reason: "e1 broke", name: "" }]);
  assert.equal(r.onlyErrors, false, "the running agent is left when the error is dismissed");
  // An errored lead absorbed into a lane row with a running worker shows too.
  const lead = view([{ lane: L("b"), members: [member(agent("w1", { cwd: WT("b-x") })), member(agent("l1", { status: "error", lastError: "lead died" }), { kind: "lead", agentType: "lead" })] }]);
  const t2 = run(status(), [lead]);
  assert.deepEqual([t2.shown.length, t2.shown[0].state, t2.shown[0].errors.map(e => e.id)], [1, "running", ["l1"]]);
});

test("M2: two errored agents in one row are two dismiss records; the row is only errors", () => {
  const v = view([{ lane: L("a"), members: [errM("e1", { labels: { feature: "F" } }), errM("e2", { labels: { feature: "F" } })] }]);
  const r = run(status(), [v]).shown[0];
  assert.equal(r.state, "errored");
  assert.deepEqual(r.errors.map(e => e.id), ["e1", "e2"]);
  assert.equal(r.onlyErrors, true);
  // A blocked work row with an errored agent on it keeps the work's own error after the agent is dismissed.
  const wv = view([{ lane: L("a"), members: [errM("e3")] }]);
  const wr = run(status({ work: [w("w-b", "a", "blocked", { nextAction: "Blocked thing", blockReason: "disk full", dispatch: { attempts: [{ agentId: "e3" }] } })] }), [wv]);
  const row = [...wr.shown, ...wr.quiet].find(x => x.key === "work:w-b");
  assert.deepEqual([row.errors.map(e => e.id), row.onlyErrors], [["e3"], false]);
});

test("M3: a reviewer joins the work row of a writer in its worktree; writers on different rows keep it apart", () => {
  const wk = w("w1", "a", "active", { nextAction: "Build the foo thing", dispatch: { attempts: [{ agentId: "wr1" }] } });
  const v = view([{ lane: L("a"), members: [
    member(agent("wr1", { cwd: WT("a-desk-foo-r1") })),
    member(agent("rv1", { cwd: WT("a-desk-foo-r1") }), { agentType: "review" }),
  ] }]);
  const t = run(status({ work: [wk] }), [v]);
  assert.equal(t.shown.length, 1);
  assert.deepEqual([t.shown[0].key, t.shown[0].agentIds.sort()], ["work:w1", ["rv1", "wr1"]]);
  // Two writers in one worktree on two different work items: the reviewer cannot tell which it reviews, so it keeps its own row.
  const w2 = w("w2", "a", "active", { nextAction: "Other thing", dispatch: { attempts: [{ agentId: "wr2" }] } });
  const v2 = view([{ lane: L("a"), members: [
    member(agent("wr1", { cwd: WT("shared") })), member(agent("wr2", { cwd: WT("shared") })),
    member(agent("rv1", { cwd: WT("shared") }), { agentType: "review" }),
  ] }]);
  const t2 = run(status({ work: [wk, w2] }), [v2]);
  assert.deepEqual(t2.shown.map(r => [r.key, r.agentIds]).sort(), [["work:w1", ["wr1"]], ["work:w2", ["wr2"]], ["wt:site/shared", ["rv1"]]]);
  // Two writers in one worktree on the same row: the reviewer joins it.
  const v3 = view([{ lane: L("a"), members: [
    member(agent("wr1", { cwd: WT("shared") })), member(agent("wr3", { cwd: WT("shared") })),
    member(agent("rv1", { cwd: WT("shared") }), { agentType: "review" }),
  ] }]);
  const wk3 = w("w1", "a", "active", { nextAction: "Build the foo thing", dispatch: { attempts: [{ agentId: "wr1" }, { agentId: "wr3" }] } });
  assert.deepEqual(run(status({ work: [wk3] }), [v3]).shown.map(r => [r.key, r.agentIds.sort()]), [["work:w1", ["rv1", "wr1", "wr3"]]]);
});

test("Desk188 low: a reviewer stays on the worktree row when another writer in that worktree names no row", () => {
  const wk = w("w1", "a", "active", { nextAction: "Build the foo thing", dispatch: { attempts: [{ agentId: "wr1" }] } });
  const v = view([{ lane: L("a"), members: [
    member(agent("wr1", { cwd: WT("shared") })), member(agent("wr9", { cwd: WT("shared") })),
    member(agent("rv1", { cwd: WT("shared") }), { agentType: "review" }),
  ] }]);
  const t = run(status({ work: [wk] }), [v]);
  assert.deepEqual(t.shown.map(r => [r.key, r.agentIds.sort()]).sort(), [["work:w1", ["wr1"]], ["wt:site/shared", ["rv1", "wr9"]]]);
});

test("Desk189 item 6: an Implement writer whose job reads like a review ('gate ...') keeps its labels.feature over the worktree name", () => {
  // Live rn-14469eaf913f: profile Implement, job "gate answer store", feature "Decide inline", cwd desk-answer-store; classifyAgent guessed "review".
  const v = view([{ lane: L("desk-redesign"), members: [
    member(agent("w1", { cwd: WT("desk-answer-store"), labels: { profile: "Implement", job: "gate answer store", feature: "Decide inline" } }), { agentType: "review" }),
  ] }]);
  const r = run(status(), [v]).shown[0];
  assert.deepEqual([r.key, r.name], ["feat:decide inline", "Decide inline"]);
  // A real Review profile still never names the row while a worktree can.
  const v2 = view([{ lane: L("desk-redesign"), members: [
    member(agent("r1", { cwd: WT("desk-answer-store"), labels: { profile: "Review", feature: "Decide inline" } }), { agentType: "implement" }),
  ] }]);
  assert.equal(run(status(), [v2]).shown[0].name, "Answer store");
});

// Desk196 H1: every shipped role, profile and alias name, with whether a worker under it writes the feature. A new shipped name that is
// not listed here fails, so it gets a deliberate answer instead of slipping in as a writer.
const WRITES_BY_ROLE = { lead: false, brainstorm: false, planner: true, implement: true, "work-order": true, review: false, "ux-review": false, "pre-check": false, "art-director": false, "art-painter": true };
const SHIPPED_PROFILE_ROLE = {
  lead: "lead", brainstorm: "brainstorm", planner: "planner", implement: "implement", "work-order": "work-order", review: "review",
  "ux-review": "ux-review", "pre-check": "pre-check", "art-director": "art-director", "art-painter": "art-painter",
  Lead: "lead", Brainstorm: "brainstorm", Planner: "planner", Implement: "implement", "Work Order": "work-order", Review: "review",
  "UX Review": "ux-review", "Pre-check": "pre-check", "Art Director": "art-director", "Art Painter": "art-painter",
  "Lead - Claude": "lead", "Lead - Sonnet": "lead", "Lead - Gemini": "lead", "Lead - Opus": "lead", "Lead - Codex": "lead", "Lead - OpenCode": "lead", "Builder - Gemini": "lead",
  "Brainstorm - Claude": "brainstorm", "Brainstorm - Sonnet": "brainstorm", "Brainstorm - Gemini": "brainstorm", "Brainstorm - Opus": "brainstorm",
  "Brainstorm - Codex": "brainstorm", "Brainstorm - OpenCode": "brainstorm", Buddy: "brainstorm", RiffBot: "brainstorm",
  "Implement - Sonnet": "implement", "Implement - Opus": "implement", "Implement - Gemini": "implement", "Implement - Gemini (trial)": "implement",
  "Senior Reasoning - DSP": "implement", Worker: "implement",
  "Spec - Opus": "planner", "Planner - Sonnet": "planner",
  "Work Order - DSP": "work-order", "Mechanical - DSF": "work-order", Coder: "work-order",
  "Review - Gemini": "review", "Review - Sonnet": "review", "Reviewer - Gemini": "review", Reviewer: "review",
  "UX Reviewer - Opus": "ux-review",
  "Pre-check - Flash": "pre-check", "Check - Haiku": "pre-check", "Audit - DSF": "pre-check", "Scout - Flash": "pre-check", Fast: "pre-check",
  "Art Director - Gemini": "art-director", "Art - Gemini": "art-director", "Art Painter - Opus": "art-painter", "Art - Opus": "art-painter",
};

test("Desk196 H1: every shipped profile name resolves to its role; only Implement, Work Order, Art Painter and Planner write", () => {
  const shipped = new Set([
    ...Object.keys(ROLE_TABLE), ...Object.values(ROLE_TABLE).map(r => r.name), ...Object.keys(LEGACY_PROFILE_ROLES),
    ...Object.keys(LEGACY_PROFILE_ALIASES), ...DEFAULT_PACK_PROFILES.map(p => p.name), ...COORDINATOR_PROFILES.map(p => p.name),
  ]);
  assert.deepEqual(Object.keys(WRITES_BY_ROLE).sort(), Object.keys(ROLE_TABLE).sort(), "a new shipped role needs a writes answer");
  for (const name of shipped) {
    assert.ok(Object.hasOwn(SHIPPED_PROFILE_ROLE, name), `new shipped profile name ${JSON.stringify(name)}: add it to SHIPPED_PROFILE_ROLE`);
    assert.equal(profileRoleKey(name), SHIPPED_PROFILE_ROLE[name], name);
    // The profile decides over any word guess.
    for (const guess of ["implement", "review", "unknown"]) assert.equal(workerWrites(name, guess), WRITES_BY_ROLE[SHIPPED_PROFILE_ROLE[name]], `${name} / ${guess}`);
  }
  // A custom profile no role claims, or none: the word guess decides; review and audit never write.
  for (const name of ["Security Review", "My Helper", ""]) assert.equal(profileRoleKey(name), null, name);
  assert.deepEqual(["implement", "mechanical", "spec", "art", "unknown", "review", "audit"].map(g => workerWrites("Security Review", g)), [true, true, true, true, true, false, false]);
});

test("Desk196 H1: a UX Review never names the row; a Pre-check with no feature never splits a Review off its writer's row", () => {
  const v = view([{ lane: L("desk-redesign"), members: [
    member(agent("ux1", { cwd: WT("desk-answer-store"), labels: { profile: "UX Review", feature: "Review findings" } }), { agentType: "implement" }),
  ] }]);
  assert.equal(run(status(), [v]).shown[0].name, "Answer store");
  const wk = w("w1", "a", "active", { nextAction: "Do it", dispatch: { attempts: [{ agentId: "wr1", outcome: "written" }] } });
  const v2 = view([{ lane: L("a"), members: [
    member(agent("wr1", { cwd: WT("shared") })),
    member(agent("pc1", { cwd: WT("shared"), labels: { profile: "Pre-check" } }), { agentType: "implement" }),
    member(agent("rv1", { cwd: WT("shared"), labels: { profile: "Review" } }), { agentType: "review" }),
  ] }]);
  const t = run(status({ work: [wk] }), [v2]);
  assert.deepEqual(t.shown.map(r => [r.key, r.agentIds.sort()]), [["work:w1", ["pc1", "rv1", "wr1"]]]);
});

test("M4: stopped work with nothing to answer never needs you (features)", () => {
  const s = status({ work: [w("w-s", "a", "blocked", { nextAction: "Wave unit", retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" } })] });
  const t = run(s, [view([{ lane: L("a") }])]);
  assert.deepEqual([t.shown.length, t.counts.needsYou, t.quiet[0].stopped, t.quiet[0].ask], [0, 0, true, null]);
});

test("L1: two units with the same goal in one lane are two Coming rows", () => {
  const ln = { [`${P}/a`]: [{ id: "u-1", goal: "Same goal", status: "open" }, { id: "u-2", goal: "Same goal", status: "open" }] };
  const t = run(status({ laneNext: ln }), [view([{ lane: L("a") }])]);
  assert.deepEqual(t.coming.map(c => c.name), ["Same goal", "Same goal"]);
  assert.equal(t.counts.coming, 2);
});

test("H2: running 'Same title' in lane A never hides a stopped PROMISE_UNAUTHORIZED row in lane B", () => {
  const s = status({
    work: [
      w("w-run", "lane-a", "active", { nextAction: "Same title", dispatch: { attempts: [{ agentId: "a1" }] } }),
      w("w-stop", "lane-b", "parked", {
        nextAction: "Same title",
        parkedAt: "2026-12-23T01:00:00Z",
        retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", ts: "2026-12-23T01:00:00Z" },
      }),
    ],
  });
  const v = view([
    { lane: L("lane-a"), members: [member(agent("a1", { status: "running", labels: { profile: "Implement" } }))] },
    { lane: L("lane-b"), members: [] },
  ]);
  const t = run(s, [v]);
  assert.equal(t.shown.some(r => r.key === "work:w-run"), true);
  const stopped = t.quiet.find(r => r.key === "work:w-stop");
  assert.ok(stopped, "stopped PROMISE_UNAUTHORIZED in lane B must remain visible in quiet");
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.reasonCode, "PROMISE_UNAUTHORIZED");
});

test("a crashed agent on its own leaves the page three days after it last moved; recorded work keeps its row", () => {
  const DAY = 86_400_000;
  const crashed = (id, days) => member(agent(id, { cwd: WT(`${id}-unit`), status: "error", lastError: "529", updatedAt: new Date(NOW - days * DAY).toISOString() }), { attention: attn("error", "529") });
  const shownIds = (s, members) => { const t = run(s, [view([{ lane: L("a"), members }])]); return [...t.shown, ...t.quiet].flatMap(r => r.agentIds); };
  assert.deepEqual(shownIds(status(), [crashed("old", 28), crashed("fresh", 2.9)]), ["fresh"]);
  // No recorded time says nothing about its age: it stays.
  const undated = member(agent("undated", { cwd: WT("undated-unit"), status: "error", lastError: "529", updatedAt: null }), { attention: attn("error", "529") });
  assert.deepEqual(shownIds(status(), [undated]), ["undated"]);
  const worked = status({ work: [w("w-old", "a", "active", { nextAction: "Recorded thing", dispatch: { attempts: [{ agentId: "old" }] } })] });
  assert.deepEqual(shownIds(worked, [crashed("old", 28)]), ["old"]);
});

test("names and ideas never show record ids or source paths", () => {
  assert.equal(featureName("Feature-based Timeline (features instead of lanes): src/FeatureTimelineView.tsx"), "Feature-based Timeline (features instead of lanes)");
  assert.equal(ownerText("Conference 7a0e2532 (12-21, owner-authorized prop-09954ade rev3) tab"), "Conference tab");
  assert.equal(ownerText("One Chat conference ac340802 (12-21) leftovers"), "One Chat conference (12-21) leftovers");
  assert.equal(ownerText("Fix the retry (idea-1302)"), "Fix the retry");
  // Plain words and numbers stay, and text that is only ids is left alone rather than blanked.
  assert.equal(ownerText("Revamp 20261224 plan (conference 12-21)"), "Revamp 20261224 plan (conference 12-21)");
  assert.equal(ownerText("prop-09954ade"), "prop-09954ade");
});
