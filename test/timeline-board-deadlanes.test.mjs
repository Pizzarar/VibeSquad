// Dead lanes (owner 11:06 PM ET 12-22): a hidden bakeoff lane held on the board only by errored idle agents must drop off.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildTimelineBoard, keepsHiddenLane } from "../src/timelineBoardLogic.ts";

const P = "site";
const agent = (id, over = {}) => ({ id, status: "idle", title: `T-${id}`, labels: {}, ...over });
const member = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
const view = lanes => ({ team: { id: P, lanes: lanes.map(l => l.lane) }, lanes: lanes.map(l => ({ lane: l.lane, members: l.members ?? [] })) });
const run = (status, views, pending = []) => buildTimelineBoard({ status, projectId: P, pending, views });
const lane = (b, id) => b.lanes.find(l => l.laneId === id);
const dead = id => member(agent(id, { status: "error", lastError: "worktree removed" }), { attention: { tone: "error", reason: "worktree removed" } });
const bk = (members = [dead("d1"), dead("d2")]) => ({ lane: { id: "bk-a", name: "bk-a", hidden: true }, members });
const vis = { lane: { id: "main", name: "main" }, members: [] };
const status = over => ({ projects: {}, work: [], ...over });

test("hidden lane of idle errored worktree-removed agents is not on the board", () => {
  const b = run(status(), [view([vis, bk()])]);
  assert.equal(lane(b, "bk-a"), undefined);
  assert.equal(b.totals.blocked, 0);
});

test("same hidden lane with an open owner decision is on the board", () => {
  const owner = member(agent("o1"), { attention: { tone: "permission", reason: "Pick one" } });
  const b = run(status(), [view([vis, bk([dead("d1"), owner])])]);
  const l = lane(b, "bk-a");
  assert.ok(l && l.hidden);
  assert.deepEqual(l.blocked.map(i => i.agentId), ["o1"], "the dead agent is dropped, the ask stays");
});

test("same hidden lane with queued or active scheduler work is on the board", () => {
  const queued = run(status({ work: [{ workId: "q1", project: P, lane: "bk-a", state: "queued" }] }), [view([vis, bk()])]);
  assert.ok(lane(queued, "bk-a")?.coming.length, "queued work keeps it");
  const active = run(status({ work: [{ workId: "a1", project: P, lane: "bk-a", state: "active" }] }), [view([vis, bk()])]);
  assert.ok(lane(active, "bk-a")?.active.length, "active work keeps it");
});

test("blockedMore does not revive a hidden lane, and a stale lane-unit blocked row does not hold it", () => {
  const b = run(status({ laneBlockedTotal: { [`${P}/bk-a`]: 4 }, laneBlocked: { [`${P}/bk-a`]: [{ id: "u1", goal: "old", reason: "x" }] },
  }), [view([vis, bk()])]);
  assert.equal(lane(b, "bk-a"), undefined);
  assert.equal(b.totals.blocked, 0);
  // a visible lane still shows the overflow count
  const v = run(status({ laneBlockedTotal: { [`${P}/main`]: 3 } }), [view([vis, bk()])]);
  assert.equal(lane(v, "main").blockedMore, 3);
  assert.equal(keepsHiddenLane({ bucket: "blocked", source: "agent", waitsOn: "other" }), false);
});

test("blocked reason comes from the agent's last message, clipped, full text kept", () => {
  const long = "Tests fail because the fixture store is missing. ".repeat(6);
  const m = member(agent("e1", { status: "error", lastMessage: long }), { attention: { tone: "error", reason: "error" } });
  const none = member(agent("e2", { status: "error" }), { attention: { tone: "error", reason: "error" } });
  const real = member(agent("e3", { status: "error", lastMessage: "ignored" }), { attention: { tone: "error", reason: "Out of budget" } });
  const b = run(status(), [view([{ lane: { id: "main", name: "main" }, members: [m, none, real] }])]);
  const by = id => lane(b, "main").blocked.find(i => i.agentId === id);
  assert.ok(by("e1").reason.startsWith("Tests fail"));
  assert.ok(by("e1").reason.length <= 110 && by("e1").reason.endsWith("…"));
  assert.equal(by("e1").rawReason, long.trim().replace(/\s+/g, " "));
  assert.equal(by("e2").reason, "error", "no last message on the roster: best available field");
  assert.equal(by("e3").reason, "Out of budget", "a recorded reason wins");
});
