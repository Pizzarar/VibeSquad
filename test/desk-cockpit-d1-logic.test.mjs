import assert from "node:assert/strict";
import test from "node:test";
import { cockpitTrack } from "../src/shellV2Logic.ts";

const item = (workId, state, extra = {}) => ({ workId, state, project: "Studio", lane: "art", ...extra });
const proposal = (id, laneId = "art", teamId = "Studio") => ({
  teamId, laneId, authorizationState: "none",
  proposal: { id, title: id, status: "open", revision: 1, promise: { spendingLimit: { maxUsd: 3.5 } } },
});

test("projects scheduled and proposed slots without hiding stale approvals or counting pending proposals as built", () => {
  const work = [
    item("a", "done"), item("b", "active", { dispatch: { attempts: [{ profile: "Review", agentId: "agent-b" }] } }),
    item("c", "queued", { promiseRef: "proposal:p1" }), item("d", "parked"),
    item("e", "queued", { project: "other" }),
  ];
  const track = cockpitTrack({ work, projects: {} }, "studio", [proposal("p1"), proposal("p2"), proposal("p1", "code"), proposal("p3", "art", "other")]);
  assert.deepEqual(track.slots.map(s => s.state), ["landed", "active", "queued", "parked", "proposed", "proposed", "proposed"]);
  assert.equal(track.slots[1].label, "In review");
  assert.deepEqual(track.slots[1].now, [{ agent: "agent-b", text: "In review" }]);
  assert.equal(track.slots[4].cost, 3.5);
  assert.deepEqual([track.done, track.accepted, track.active], [1, 4, 1]);
});

test("unavailable or malformed details stay unknown and an explicit future wave is distinguishable from parked work", () => {
  assert.deepEqual(cockpitTrack(null, null, []).slots, []);
  const track = cockpitTrack({ projects: { studio: { waveNumber: 2, kickoffCount: 1 } }, work: [
    item("a", "done"), item("b", "queued"), item("c", "queued", { waveNumber: 3 }),
    item("d", "blocked", { dispatch: { attempts: null } }),
  ] }, "Studio", []);
  assert.deepEqual(track.slots.map(s => s.state), ["landed", "queued", "later", "blocked"]);
  assert.equal(track.slots[2].label, "Wave 3");
  assert.equal(track.growth, 2);
  assert.equal(track.kickoffAfter, "work:a");
  assert.equal(track.usd, null);
});
