// T2b rework: one test per reviewed item (rn-25612c6f1620 M1-M5/L2, rn-65d30b0110f5 UX 1-3). Each fails on 46cbe7bb.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildTimelineBoard } from "../src/timelineBoardLogic.ts";
import { cockpitTrack, parseSchedulerStatus, resolveSelectedWork } from "../src/shellV2Logic.ts";
import { countNotes, feedStatus, layoutBoard, FIRST_LOAD_MS, STALE_MS, visibleItemKeys } from "../src/timelineBoardLayout.ts";

const P = "site";
const agent = (id, over = {}) => ({ id, status: "running", title: `T-${id}`, labels: {}, ...over });
const member = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
const L = (id, over = {}) => ({ id, name: id, ...over });
const view = (lanes) => ({ team: { id: P, lanes: lanes.map(l => l.lane) }, lanes: lanes.map(l => ({ lane: l.lane, members: l.members ?? [] })) });
const w = (workId, lane, state, over = {}) => ({ workId, project: P, lane, state, ...over });
const run = (status, views, pending = []) => buildTimelineBoard({ status, projectId: P, pending, views });
const open = id => ({ dispatch: { attempts: [{ profile: "Implement", agentId: id }] } });
const lane = (b, id) => b.lanes.find(l => l.laneId === id);

test("M1: one running agent with two open rows counts once in the total, the role counts and the tile number", () => {
  const v = view([{ lane: L("a"), members: [member(agent("w1"))] }]);
  const b = run({ projects: {}, work: [w("k1", "a", "active", open("w1")), w("k2", "a", "active", open("w1"))] }, [v]);
  assert.equal(lane(b, "a").active.length, 2, "both rows stay visible");
  assert.equal(b.totals.active, 1);
  const n = countNotes(b);
  assert.equal(n.building, 1);
  assert.equal(b.totals.active - n.noAgent, 1);
});

test("M2: workIds present (even empty) is the server's answer; an older live row does not hide a new revision, reference matching only without workIds", () => {
  const old = w("old", "a", "active", { promiseRef: "proposal:pa" });
  const entry = { project: P, lane: "a", proposalId: "pa", title: "Rev 2" };
  const keys = promises => cockpitTrack({ projects: {}, work: [old], promises }, P, []).slots.map(s => s.key);
  assert.deepEqual(keys([{ ...entry, workIds: [] }]), ["work:old", "work:promise:pa"], "empty workIds: nothing started on this revision");
  assert.deepEqual(keys([{ ...entry, workIds: ["old"] }]), ["work:old"], "workIds names the live row");
  assert.deepEqual(keys([entry]), ["work:old"], "no workIds field: reference match");
  const parsed = parseSchedulerStatus({ work: [], promises: [{ ...entry, workIds: [] }, { ...entry, proposalId: "pb" }] });
  assert.deepEqual(parsed.promises.map(p => p.workIds), [[], undefined], "the parser keeps empty versus missing");
});

test("M3: wrong-typed optional fields never reach the Timeline; the title falls back to the proposal id", () => {
  const bad = { project: P, lane: "a", proposalId: "pa", title: 42, revision: "2", kind: 7, state: {}, workIds: "x", authorizedAt: 5, spendingLimit: "no" };
  const s = parseSchedulerStatus({ projects: {}, work: [], promises: [bad], laneNext: { [`${P}/a`]: [{ id: "n1", goal: "Next", status: 5 }] } });
  assert.doesNotThrow(() => cockpitTrack(s, P, []));
  const b = run(s, [view([{ lane: L("a") }])]);
  assert.deepEqual(lane(b, "a").coming.map(i => i.title), ["pa", "Next"]);
  assert.equal(s.laneNext[`${P}/a`][0].status, "todo");
});

test("M4: a hidden lane with a held row or an owner ask shows on the board, tagged hidden; _other members go to No lane", () => {
  const hiddenLane = L("sec", { hidden: true });
  const v = view([
    { lane: L("a") },
    { lane: hiddenLane, members: [member(agent("hw")), member(agent("ask", { status: "idle" }), { attention: { reason: "Pick one", tone: "permission" } })] },
    { lane: L("_other"), members: [member(agent("loose"))] },
  ]);
  const pending = [{ teamId: P, laneId: "sec", authorizationState: "unauthorized", proposal: { id: "pp", title: "Idea", status: "open", promise: {} } }];
  const b = run({ projects: {}, work: [w("held1", "sec", "held", { heldAt: "t" })] }, [v], pending);
  const sec = lane(b, "sec");
  assert.ok(sec, "the hidden lane is on the board");
  assert.equal(sec.hidden, true);
  assert.deepEqual(sec.blocked.map(i => i.workId ?? i.agentId).sort(), ["ask", "held1"], "held row and owner ask kept");
  assert.equal(sec.coming.length, 1, "the pending approval stays");
  assert.equal(sec.active.length, 0, "its ordinary running agent stays hidden");
  assert.deepEqual([b.agents.total, b.agents.visibleLanes, b.agents.hiddenLanes], [2, 1, 1], "but the board counts it: project total 2, one in a visible lane, one in a hidden lane");
  const notes = countNotes(b);
  assert.deepEqual([notes.agents, notes.visibleLanes, notes.hiddenAgents], [2, 1, 1], "A: the tile line reads 1 in visible lanes · 1 in hidden lanes");
  assert.equal(lane(b, "_nolane").active[0].agentId, "loose");
  assert.equal(b.totals.blocked, 2);
});

test("M5: a missing, stale or failed feed never claims nothing; the two feeds are judged apart", () => {
  const now = 10_000_000;
  const ok = { loadedAt: now - 1000, failed: false, loading: false };
  const fresh = feedStatus({ scheduler: ok, proposals: ok }, now);
  assert.deepEqual(fresh.known, { active: true, blocked: true, coming: true });
  assert.deepEqual(fresh.problems, []);
  const down = feedStatus({ scheduler: { loadedAt: null, failed: true, loading: false }, proposals: ok }, now);
  assert.equal(down.partial, true);
  assert.deepEqual(down.known, { active: false, blocked: false, coming: false });
  assert.match(down.problems.join(" "), /Active and Blocked counts may be incomplete/);
  const noProposals = feedStatus({ scheduler: ok, proposals: { loadedAt: null, failed: true } }, now);
  assert.deepEqual(noProposals.known, { active: true, blocked: true, coming: false });
  assert.match(noProposals.problems.join(" "), /proposals couldn't load/);
  const stalled = feedStatus({ scheduler: { loadedAt: now - STALE_MS - 1000, failed: false, loading: false }, proposals: ok }, now);
  assert.equal(stalled.known.active, false);
  assert.match(stalled.problems.join(" "), /Couldn't refresh\. Showing the last available work data\./);
  assert.doesNotMatch(stalled.problems.join(" "), /out of date|loaded/, "never out of date beside a loaded time");
  const first = feedStatus({ scheduler: { loadedAt: null, failed: false, loading: true }, proposals: ok }, now);
  assert.equal(first.waiting, true);
  // B: a first attempt with no answer is "loading" for 20 s, then the partial board with Retry.
  const cold = (age) => feedStatus({ scheduler: { loadedAt: null, failed: false, loading: true, startedAt: now - age }, proposals: ok }, now);
  assert.equal(FIRST_LOAD_MS, 20_000);
  assert.equal(cold(FIRST_LOAD_MS - 1000).waiting, true, "19 s: still loading");
  assert.equal(cold(FIRST_LOAD_MS + 1000).partial, true, "21 s: partial board");
  // A refresh after a good load keeps the 120 s age limit: 60 s old is still fine.
  assert.equal(feedStatus({ scheduler: { loadedAt: now - 60_000, failed: false, loading: false, startedAt: now - 60_000 }, proposals: ok }, now).partial, false);
  assert.equal(feedStatus({ scheduler: { loadedAt: now - 60_000, failed: false, loading: false }, proposals: ok }, now).known.active, true, "60 s old refresh is not stale");
});

test("L2: laneNext status is lower-cased on read", () => {
  const s = parseSchedulerStatus({ work: [], laneNext: { [`${P}/a`]: [{ id: "n1", goal: "G", status: "RUNNING" }] } });
  assert.equal(s.laneNext[`${P}/a`][0].status, "running");
});

test("UX2: a filter or a fold that hides the selected card is detectable, and clearing leaves nothing selected", () => {
  const v = view([{ lane: L("a"), members: [member(agent("w1"))] }]);
  const b = run({ projects: {}, work: [], laneBlocked: { [`${P}/a`]: [{ id: "b1", goal: "Blocked one", reason: "x" }] } }, [v]);
  const lanes = layoutBoard(b, null).lanes;
  const all = visibleItemKeys(lanes, null, new Set());
  assert.ok(all.has("blocked:a:b1"));
  assert.equal(visibleItemKeys(layoutBoard(b, "active").lanes, "active", new Set()).has("blocked:a:b1"), false, "the Active filter hides it");
  const crowd = view([{ lane: L("c"), members: Array.from({ length: 6 }, (_, i) => member(agent(`c${i}`))) }]);
  const cb = run({ projects: {}, work: [] }, [crowd]);
  const lastKey = lane(cb, "c").active.at(-1).key;
  assert.equal(visibleItemKeys(cb.lanes, null, new Set()).has(lastKey), false, "a fold hides it");
  assert.equal(visibleItemKeys(cb.lanes, null, new Set(["c|active"])).has(lastKey), true, "opening the fold shows it");
  // An explicit selection that cannot be resolved stays unresolved: the fallback only applies when nothing is selected.
  const st = { projects: {}, work: [w("k", "a", "blocked")] };
  assert.equal(resolveSelectedWork(st, P, null, true), null);
  assert.equal(resolveSelectedWork(st, P, "gone", true), null);
  assert.equal(resolveSelectedWork(st, P, undefined, true)?.workId, "k");
});
