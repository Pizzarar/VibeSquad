import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "rolldown/utils";
import { buildTimelineBoard } from "../src/timelineBoardLogic.ts";
import { countsAsNeedsYou } from "../src/teams.ts";
import { isActivePinWorker, pinsForSquad } from "../src/pins.ts";

// idea-3391: a worker error relayed to its live lead (vs.err-relayed) is the lead's, not the owner's. Every Timeline surface passes the
// lane roster to countsAsNeedsYou, the same call shape pins.ts uses; a bare `.filter(countsAsNeedsYou)` would count it.
const P = "site";
const team = { id: P, lanes: [{ id: "a" }] };
const agent = (id, over = {}) => ({ id, status: "idle", title: `T-${id}`, createdAt: "2026-12-21T10:00:00Z", labels: {}, ...over });
const errTone = { tone: "error", reason: "turn failed" };
const worker = (relayed) => ({ agent: agent("w", { status: "error", errorTurnId: "41", labels: relayed ? { "vs.err-relayed": "41" } : {}, attentionTimestamp: "2026-12-21T11:00:00Z" }), kind: "worker", agentType: "implement", attention: errTone, team, laneId: "a" });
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
    // The track column is gone (12-22); its lane-state helper (Selected card, BoringAde) still counts with the roster.
    "ShellV2PromiseTrack.tsx": /live\.some\(\(member\) => countsAsNeedsYou\(member, members\)\)/,
    "PinGrid.tsx": /members\.filter\(\(m\) => countsAsNeedsYou\(m, members\)\)/,
  };
  for (const [file, re] of Object.entries(sites)) {
    assert.match(src(file), re, file);
    assert.doesNotMatch(src(file), /\.(filter|some)\(countsAsNeedsYou\)|countsAsNeedsYou\((m|member)\)(?!,)/, `${file} bare call`);
  }
});

// rn-34151678335c M1: drive the real Timeline surfaces (not source regexes). The TSX module loads with the REAL ./teams (the rule under
// test) plus a few pure .ts helpers; every other import is an auto stub of the names it imports.
const REAL = new Set(["./teams", "./shellV2Logic", "./workingSignalLogic", "./timelineBoardLogic", "./timelineBoardLayout", "./tabReturn"]);
async function loadSurface(file) {
  const moduleUrl = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
  const { code } = transformSync(file, readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), { lang: "tsx", jsx: { runtime: "automatic" } });
  const stub = (names) => moduleUrl(names.map((n) => `export const ${n} = () => null;`).join("\n") || "export {};");
  const resolve = (id, names) => {
    if (!id.startsWith(".")) return import.meta.resolve(id);
    if (REAL.has(id) && existsSync(new URL(`../src/${id}.ts`, import.meta.url))) return new URL(`../src/${id}.ts`, import.meta.url).href;
    return stub(names);
  };
  const rewritten = code
    .replace(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)";/g, (_m, list, id) => {
      const names = list.split(",").map((x) => x.trim()).filter((x) => x && !x.startsWith("type ")).map((x) => x.split(/\s+as\s+/)[0]);
      return `import { ${list} } from ${JSON.stringify(resolve(id, names))};`;
    })
    .replace(/import\s+"([^"]+)";/g, (_m, id) => (id.startsWith(".") ? "" : `import ${JSON.stringify(import.meta.resolve(id))};`));
  return import(moduleUrl(rewritten));
}
const laneView = (members) => ({ lane: { id: "a", name: "a" }, members, lead: members.find((m) => m.kind === "lead") ?? null });
const teamView = (members) => ({ team, lanes: [laneView(members)] });
const cases = [
  ["relayed + live lead", () => [worker(true), lead], 0],
  ["unrelayed + live lead", () => [worker(false), lead], 1],
  ["relayed, no live lead", () => [worker(true)], 1],
];

test("ShellV2Timeline buildTimelineModel: lane needsCount matches pins.ts for a relayed worker error", async () => {
  const { buildTimelineModel } = await loadSurface("ShellV2Timeline.tsx");
  for (const [name, members, want] of cases) {
    const model = buildTimelineModel({ status: { projects: {}, work: [] }, projectId: P, pending: [], views: [teamView(members())] });
    const space = model.spaces.find((x) => x.id === "a");
    assert.equal(space.needsCount, want, name);
    assert.equal(pinsForSquad(teamView(members())).pinned.find((p) => p.lane.id === "a").needsYou, want, `${name} (pins.ts)`);
  }
});

test("ShellV2BuildTimelineStrip modelFor: a relayed worker error does not gate the lane", async () => {
  const { modelFor } = await loadSurface("ShellV2BuildTimelineStrip.tsx");
  for (const [name, members, want] of cases) {
    const model = modelFor({ projectId: P, owner: true, status: { projects: {}, work: [] }, lanes: [{ id: "a", name: "a" }] }, teamView(members()), [], []);
    assert.equal(model.nodes.filter((n) => n.id === "gate:a").length, want, name);
  }
});

test("ShellV2PromiseTrack liveLaneState: a relayed worker error is Error, not Needs you", async () => {
  const { liveLaneState } = await loadSurface("ShellV2PromiseTrack.tsx");
  assert.equal(liveLaneState([worker(true), lead]), "Error");
  assert.equal(liveLaneState([worker(false), lead]), "Needs you");
  assert.equal(liveLaneState([worker(true)]), "Needs you");
});

test("pins.ts isActivePinWorker (PinGrid PinTeamRows) keeps an errored worker visible; the pin count is roster-aware", () => {
  const roster = [worker(true), lead];
  assert.equal(isActivePinWorker(roster[0], roster), true, "error status keeps the row out of Completed");
  const done = { ...lead, agent: agent("d", { status: "idle" }), kind: "worker", attention: { tone: "finished" } };
  assert.equal(isActivePinWorker(done, [done, lead]), false, "finished worker folds into Completed");
  const p = pinsForSquad(teamView(roster)).pinned.find((x) => x.lane.id === "a");
  assert.equal(p.needsYou, 0, "pin needsYou: relayed error is the lead's");
  assert.doesNotMatch(readFileSync(new URL("../src/PinGrid.tsx", import.meta.url), "utf8"), /countsAsNeedsYou\(\w+\)/, "no roster-less call left in PinGrid");
});
