// T2b round 3 (rn-3691f696076f M1-M2, rn-1ace6d63b265 Major 2): lane visibility, placement, role and counts as RULES, over every combination
// of lane state x scheduler row x roster agent x agent lane. Each case is judged by an oracle written from the rules, not from the implementation.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildTimelineBoard } from "../src/timelineBoardLogic.ts";
import { countNotes } from "../src/timelineBoardLayout.ts";

const P = "site";
const LANES = ["visible", "hidden", "removed"];
const ROWS = ["active", "queued", "held", "finished", "none"];
const AGENTS = ["builder", "lead", "none"];
const AGENT_LANES = ["same", "different"];

function fixture(laneKind, row, agentKind, agentLane) {
  const L = laneKind === "hidden" ? { id: "L", name: "Lane L", hidden: true } : laneKind === "removed" ? { id: "L", name: "Lane L", state: "removed" } : { id: "L", name: "Lane L" };
  const other = { id: "other", name: "Other" };
  const agent = agentKind === "none" ? null : {
    agent: { id: "ag", status: "running", title: "Agent job", labels: {} },
    kind: agentKind === "lead" ? "lead" : "worker", agentType: "implement", attention: null,
  };
  const inL = agent && agentLane === "same";
  // A removed lane is absent from the roster view unless an agent is still filed under it.
  const viewLanes = [
    ...(laneKind === "removed" && !inL ? [] : [{ lane: L, members: inL ? [agent] : [] }]),
    { lane: other, members: agent && !inL ? [agent] : [] },
  ];
  const view = { team: { id: P, lanes: [L, other] }, lanes: viewLanes };
  const work = row === "none" ? [] : [{
    workId: "r1", project: P, lane: "L",
    state: row === "active" ? "active" : row === "queued" ? "queued" : row === "held" ? "held" : "done",
    ...(row === "held" ? { heldAt: "t" } : {}),
    ...(row === "active" && agent ? { dispatch: { attempts: [{ profile: "Implement", agentId: "ag" }] } } : {}),
    ...(row === "finished" ? { updatedAt: "2026-12-21T00:00:00Z" } : {}),
  }];
  return buildTimelineBoard({ status: { projects: {}, work }, projectId: P, pending: [], views: [view] });
}

function oracle(laneKind, row, agentKind, agentLane) {
  const hiddenLane = laneKind !== "visible";
  const role = agentKind === "lead" ? "lead" : agentKind === "builder" ? "building" : null;
  const exp = { L: { active: [], blocked: [], coming: [], finished: [] }, other: { active: [], blocked: [], coming: [], finished: [] } };
  // M4: an attempt confirms its row only while the agent runs in that row's lane.
  const confirms = row === "active" && !!role && agentLane === "same";
  const rowShown = row === "active" || row === "queued" || row === "held";
  if (rowShown) {
    const bucket = row === "active" ? "active" : row === "queued" ? "coming" : "blocked";
    exp.L[bucket].push({ id: "r1", role: bucket === "active" ? (confirms ? role : "building") : undefined, noAgent: bucket === "active" && !confirms });
  }
  if (row === "finished" && !hiddenLane) exp.L.finished.push("r1");
  // A running agent with no active row of its own: listed in its own lane when that lane is visible, only counted when hidden.
  const ownItem = role && !confirms;
  const agentHome = agentLane === "same" ? "L" : "other";
  const agentHomeHidden = agentHome === "L" && hiddenLane;
  if (ownItem && !agentHomeHidden) exp[agentHome].active.push({ id: "ag", role, noAgent: false });
  const total = role ? 1 : 0;
  const inHidden = role && agentHomeHidden ? 1 : 0;
  return {
    exp, hiddenLane,
    agents: { total, building: role === "building" ? 1 : 0, review: 0, working: role === "lead" ? 1 : 0, visibleLanes: total - inHidden, hiddenLanes: inHidden },
    noAgentRows: row === "active" && !confirms ? 1 : 0,
  };
}

const idOf = i => i.workId ?? i.agentId;
let cases = 0;
for (const laneKind of LANES) for (const row of ROWS) for (const agentKind of AGENTS) for (const agentLane of AGENT_LANES) {
  if (agentKind === "none" && agentLane === "different") continue; // no agent: the lane choice means nothing
  cases++;
  test(`rules: lane ${laneKind} · row ${row} · agent ${agentKind} · agent lane ${agentLane}`, () => {
    const b = fixture(laneKind, row, agentKind, agentLane);
    const o = oracle(laneKind, row, agentKind, agentLane);
    for (const id of ["L", "other"]) {
      const lane = b.lanes.find(l => l.laneId === id);
      const want = o.exp[id];
      const wantItems = want.active.length + want.blocked.length + want.coming.length;
      if (id === "L" && o.hiddenLane && !wantItems) assert.equal(lane, undefined, "a hidden or removed lane with nothing to show is not on the board");
      if (!lane) { assert.equal(wantItems + want.finished.length, 0, `lane ${id} missing but expected content`); continue; }
      // R1: tag, and nothing outside the allowed set in a hidden lane.
      assert.equal(lane.hidden, id === "L" && o.hiddenLane, `lane ${id} hidden tag`);
      for (const bucket of ["active", "blocked", "coming"]) {
        assert.deepEqual(lane[bucket].map(idOf), want[bucket].map(x => x.id), `lane ${id} ${bucket}`);
        // R2: role is the roster's role on every row for that agent; scheduler rows keep scheduler identity.
        lane[bucket].forEach((item, k) => {
          if (bucket !== "active") return;
          assert.equal(item.role, want[bucket][k].role, `lane ${id} ${item.key} role`);
          assert.equal(!!item.noConfirmedAgent, want[bucket][k].noAgent, `${item.key} noConfirmedAgent`);
          assert.equal(item.source, item.workId ? "work" : "agent", `${item.key} keeps its source`);
        });
      }
      assert.deepEqual(lane.recentlyFinished.map(f => f.workId), want.finished, `lane ${id} finished rows`);
    }
    // R3: one distinct set of agent ids; tile, roles line and hidden-lane line agree.
    assert.deepEqual(b.agents, o.agents, "agent counts");
    const n = countNotes(b);
    assert.equal(n.agents, o.agents.total);
    assert.equal(n.building + n.review + n.working, n.agents, "the roles line adds up to the tile");
    assert.equal(n.visibleLanes + n.hiddenAgents, n.agents, "in visible lanes + in hidden lanes is the tile");
    assert.equal(b.totals.active, o.agents.total + o.noAgentRows);
    assert.equal(n.noAgent, o.noAgentRows);
  });
}
test("rules: the table covers every lane x row x agent x agent-lane combination", () => {
  assert.equal(cases, 3 * 5 * (2 * 2 + 1));
});

test("R2/R3: a lead on five open rows is one agent, one role (lead) on every row, and Waves never counts it as building", () => {
  const lead = { agent: { id: "ld", status: "running", title: "Lead", labels: {} }, kind: "lead", agentType: "implement", attention: null };
  const view = { team: { id: P, lanes: [{ id: "a", name: "A" }] }, lanes: [{ lane: { id: "a", name: "A" }, members: [lead] }] };
  const work = Array.from({ length: 5 }, (_, i) => ({ workId: `k${i}`, project: P, lane: "a", state: "active", dispatch: { attempts: [{ profile: "Implement", agentId: "ld" }] } }));
  const b = buildTimelineBoard({ status: { projects: {}, work }, projectId: P, pending: [], views: [view] });
  assert.deepEqual(b.lanes[0].active.map(i => i.role), ["lead", "lead", "lead", "lead", "lead"]);
  assert.deepEqual(b.agents, { total: 1, building: 0, review: 0, working: 1, visibleLanes: 1, hiddenLanes: 0 });
  assert.deepEqual(b.agentRoles, { ld: "lead" });
});

test("R2/M4: a stale attempt keeps its scheduler row, but the agent pulses only in its current lane", () => {
  const w1 = { agent: { id: "w1", status: "running", title: "J", labels: {} }, kind: "worker", agentType: "implement", attention: null };
  const view = { team: { id: P, lanes: [{ id: "A", name: "A" }, { id: "B", name: "B" }] }, lanes: [{ lane: { id: "A", name: "A" }, members: [w1] }, { lane: { id: "B", name: "B" }, members: [] }] };
  const work = [{ workId: "k1", project: P, lane: "B", state: "active", dispatch: { attempts: [{ profile: "Implement", agentId: "w1" }] } }];
  const b = buildTimelineBoard({ status: { projects: {}, work }, projectId: P, pending: [], views: [view] });
  const rowB = b.lanes.find(l => l.laneId === "B").active;
  assert.deepEqual(rowB.map(i => [i.workId, i.agentId, i.noConfirmedAgent]), [["k1", undefined, true]], "the old lane keeps its row, unconfirmed");
  assert.deepEqual(b.lanes.find(l => l.laneId === "A").active.map(i => i.agentId), ["w1"], "the agent shows in its current lane");
  assert.equal(b.totals.active, 2);
});

test("R1: a hidden lane keeps its owner ask, held row and pending approval, but never a finished row or a lane unit", () => {
  const ask = { agent: { id: "q", status: "idle", title: "Ask", labels: {} }, kind: "worker", agentType: "implement", attention: { reason: "Pick one", tone: "permission" } };
  const H = { id: "H", name: "Hidden", hidden: true };
  const view = { team: { id: P, lanes: [H] }, lanes: [{ lane: H, members: [ask] }] };
  const work = [{ workId: "h1", project: P, lane: "H", state: "held", heldAt: "t" }, { workId: "d1", project: P, lane: "H", state: "done" }];
  const pending = [{ teamId: P, laneId: "H", authorizationState: "unauthorized", proposal: { id: "pp", title: "Idea", status: "open", promise: {} } }];
  const b = buildTimelineBoard({ status: { projects: {}, work, laneNext: { [`${P}/H`]: [{ id: "n1", goal: "Unit", status: "todo" }] } }, projectId: P, pending, views: [view] });
  const h = b.lanes.find(l => l.laneId === "H");
  assert.equal(h.hidden, true);
  assert.deepEqual(h.blocked.map(idOf).sort(), ["h1", "q"]);
  assert.deepEqual(h.coming.map(i => i.source), ["proposal"], "approval stays; the lane unit does not");
  assert.deepEqual(h.recentlyFinished, []);
});

// T2b r5 M1 (rn-f4928a2fd0f5): in a hidden lane, Coming holds only an authorized Promise waiting to start and genuinely queued rows.
// evidence-ready is stopped work and never counts as coming.
test("hidden lane Coming: every scheduler state, plus an authorized Promise", () => {
  const L = { id: "L", name: "Lane L", hidden: true };
  const view = { team: { id: P, lanes: [L] }, lanes: [{ lane: L, members: [] }] };
  const states = ["done", "active", "queued", "blocked", "held", "parked", "evidence-ready", "weird-new-state"];
  const work = states.map(state => ({ workId: `w-${state}`, project: P, lane: "L", state, updatedAt: "2026-12-21T00:00:00Z",
    ...(state === "held" ? { heldAt: "t" } : {}), ...(state === "blocked" ? { blockReason: "needs a thing" } : {}) }));
  const pending = [{ project: P, lane: "L", proposalId: "p1", title: "A promise", revision: 1, authorizedAt: "2026-12-17T11:49:51.915Z",
    kind: "deliver", spendingLimit: { maxUnits: 2 }, deadlineAt: null, state: "awaiting-start", workIds: [] }];
  const board = buildTimelineBoard({ status: { projects: {}, work, promises: pending }, projectId: P, pending, views: [view] });
  const lane = board.lanes.find(l => l.laneId === "L");
  assert.ok(lane, "the hidden lane stays on the board");
  const ids = bucket => lane[bucket].map(i => i.workId ?? i.key).sort();
  assert.deepEqual(lane.coming.map(i => i.workId ?? i.key).filter(Boolean).sort(), ["promise:p1", "w-queued"], "only the Promise and the queued row are coming");
  assert.ok(!lane.coming.some(i => i.workId === "w-evidence-ready"), "evidence-ready is not coming");
  assert.ok(ids("blocked").includes("w-blocked") && ids("blocked").includes("w-held") && ids("blocked").includes("w-parked"));
  assert.equal(lane.recentlyFinished.length, 0, "finished rows never show in a hidden lane");
});

// idea-3479: a lead-stamped landed Promise drops out of Coming; a part-landed one stays, marked.
test("Coming: landed Promise drops out, part-landed stays with Part landed label (idea-3657)", () => {
  const L = { id: "L", name: "Lane L" };
  const view = { team: { id: P, lanes: [L] }, lanes: [{ lane: L, members: [] }] };
  const row = (id, state) => ({ project: P, lane: "L", proposalId: id, title: id, revision: 1, kind: "deliver", state, workIds: [],
    ...(state !== "awaiting-start" && { landing: state, landedSha: "a".repeat(40), landedAt: "2026-12-17T12:00:00Z" }) });
  const pending = [row("done1", "landed"), row("half", "part-landed"), row("next", "awaiting-start")];
  const board = buildTimelineBoard({ status: { projects: {}, work: [], promises: pending }, projectId: P, pending, views: [view] });
  const laneComing = board.lanes.find(l => l.laneId === "L").coming;
  assert.deepEqual(laneComing.map(i => i.workId ?? i.key).filter(Boolean).sort(), ["promise:half", "promise:next"]);
  assert.equal(laneComing.find(i => i.workId === "promise:half")?.label, "Part landed");
  assert.equal(laneComing.find(i => i.workId === "promise:next")?.label, "Authorized");
});
