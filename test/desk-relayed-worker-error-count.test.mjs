import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildTimelineBoard } from "../src/timelineBoardLogic.ts";
import { countsAsNeedsYou } from "../src/teams.ts";

// idea-3391: a worker error relayed to its live lead (vs.err-relayed) is the lead's, not the owner's. Every Timeline surface passes the
// lane roster to countsAsNeedsYou, the same call shape pins.ts uses; a bare `.filter(countsAsNeedsYou)` would count it.
const P = "site";
const team = { id: P, lanes: [{ id: "a" }] };
const agent = (id, over = {}) => ({ id, status: "idle", title: `T-${id}`, createdAt: "2026-12-21T10:00:00Z", labels: {}, ...over });
const errTone = { tone: "error", reason: "turn failed" };
const worker = (relayed) => ({ agent: agent("w", { status: "error", labels: relayed ? { "vs.err-relayed": "2026-12-21T11:00:00Z" } : {}, attentionTimestamp: "2026-12-21T11:00:00Z" }), kind: "worker", agentType: "implement", attention: errTone, team, laneId: "a" });
const lead = { agent: agent("l"), kind: "lead", agentType: "lead", attention: null, team, laneId: "a" };
const view = (members) => ({ team, lanes: [{ lane: { id: "a", name: "a" }, members }] });
const board = (members) => buildTimelineBoard({ status: { projects: {}, work: [] }, projectId: P, pending: [], views: [view(members)] });
const blockedIds = (b) => b.lanes.flatMap((l) => l.blocked.map((i) => i.agentId));

test("timelineBoardLogic: a relayed worker error is not a Blocked item; unrelayed or leadless still is", () => {
  assert.deepEqual(blockedIds(board([worker(true), lead])), []);
  assert.deepEqual(blockedIds(board([worker(false), lead])), ["w"], "no delivery label: owner row stays");
  assert.deepEqual(blockedIds(board([worker(true)])), ["w"], "no live lead: owner row stays");
});

test("countsAsNeedsYou with the lane roster: relayed skipped, bare filter (index peer) still counts", () => {
  const roster = [worker(true), lead];
  assert.equal(roster.filter((m) => countsAsNeedsYou(m, roster)).length, 0);
  assert.equal([worker(false), lead].filter((m, _i, all) => countsAsNeedsYou(m, all)).length, 1);
  assert.equal([worker(true)].filter(countsAsNeedsYou).length, 1);
});

test("every Timeline surface passes the roster (no bare countsAsNeedsYou callback)", () => {
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const sites = {
    "timelineBoardLogic.ts": /countsAsNeedsYou\(m, rosterMembers\)/,
    "ShellV2Timeline.tsx": /live\.filter\(member => countsAsNeedsYou\(member, members\)\)/,
    "ShellV2BuildTimelineStrip.tsx": /countsAsNeedsYou\(member, laneView\.members\)/,
    "ShellV2PromiseTrack.tsx": /live\.some\(\(member\) => countsAsNeedsYou\(member, members\)\)[\s\S]*live\.filter\(\(member\) => countsAsNeedsYou\(member, members\)\)/,
    "PinGrid.tsx": /members\.filter\(\(m\) => countsAsNeedsYou\(m, members\)\)/,
  };
  for (const [file, re] of Object.entries(sites)) {
    assert.match(src(file), re, file);
    assert.doesNotMatch(src(file), /\.(filter|some)\(countsAsNeedsYou\)|countsAsNeedsYou\((m|member)\)(?!,)/, `${file} bare call`);
  }
});
