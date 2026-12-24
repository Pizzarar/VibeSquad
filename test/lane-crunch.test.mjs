import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { transformSync } from "rolldown/utils";
import {
  createCrunchSetter,
  createLaneCrunchSetter,
  createTeamWriteQueue,
  crunchLanePaletteItems,
  crunchOverrideCount,
  crunchOverrideSuffix,
  effectiveCrunch,
  isLaneRemoved,
  laneCrunchDiffers,
  laneCrunchState,
  nextLaneCrunch,
  patchLaneCrunch,
} from "../src/crunchMode.ts";
import { mergeTeams } from "../src/teamsMerge.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("effectiveCrunch truth table: lane unset/on/off × Squad off/on, plus aliases and removed lanes", () => {
  const mk = (vibeMode, crunch, extra = {}) => ({
    id: "vs",
    vibeMode,
    lanes: [{ id: "bug-chaser", name: "Bug Chaser", aliases: ["bug"], ...(crunch === undefined ? {} : { crunch }), ...extra }],
  });
  // 6-cell table: effective = lane.crunch ?? team.vibeMode === true
  assert.equal(effectiveCrunch(mk(false, undefined), "bug-chaser"), false, "unset + Squad off -> off");
  assert.equal(effectiveCrunch(mk(true, undefined), "bug-chaser"), true, "unset + Squad on -> on");
  assert.equal(effectiveCrunch(mk(false, true), "bug-chaser"), true, "On + Squad off -> on (@bug alone)");
  assert.equal(effectiveCrunch(mk(true, true), "bug-chaser"), true, "On + Squad on -> on");
  assert.equal(effectiveCrunch(mk(false, false), "bug-chaser"), false, "Off + Squad off -> off");
  assert.equal(effectiveCrunch(mk(true, false), "bug-chaser"), false, "Off + Squad on -> off (lane override wins)");

  // Missing vibeMode on team = off
  assert.equal(effectiveCrunch(mk(undefined, undefined), "bug-chaser"), false);
  assert.equal(effectiveCrunch(mk(undefined, true), "bug-chaser"), true);

  // Alias + case-insensitive lookup
  assert.equal(effectiveCrunch(mk(false, true), "bug"), true);
  assert.equal(effectiveCrunch(mk(false, true), "BUG-CHASER"), true);

  // Unknown lane or omitted laneId inherits Squad
  assert.equal(effectiveCrunch(mk(true, false), "other-lane"), true);
  assert.equal(effectiveCrunch(mk(true, false), undefined), true);
  assert.equal(effectiveCrunch(null, "bug-chaser"), false);

  // Removed lane is ignored (inherits Squad)
  assert.equal(effectiveCrunch(mk(false, true, { state: "removed" }), "bug-chaser"), false);
  assert.equal(laneCrunchState(mk(false, undefined), "bug-chaser"), "inherit");
  assert.equal(laneCrunchState(mk(false, true), "bug-chaser"), "on");
  assert.equal(laneCrunchState(mk(true, false), "bug-chaser"), "off");
});

test("laneCrunchDiffers: sidebar row mark appears ONLY when effective differs from Squad", () => {
  const mk = (vibeMode, crunch) => ({
    id: "vs",
    vibeMode,
    lanes: [{ id: "ui-bois", name: "UI Bois", ...(crunch === undefined ? {} : { crunch }) }],
  });
  assert.equal(laneCrunchDiffers(mk(false, undefined), "ui-bois"), false, "Squad off + Inherit");
  assert.equal(laneCrunchDiffers(mk(false, false), "ui-bois"), false, "Squad off + explicit Off (same effective)");
  assert.equal(laneCrunchDiffers(mk(false, true), "ui-bois"), true, "Squad off + On -> differs");
  assert.equal(laneCrunchDiffers(mk(true, undefined), "ui-bois"), false, "Squad on + Inherit");
  assert.equal(laneCrunchDiffers(mk(true, true), "ui-bois"), false, "Squad on + explicit On (same effective)");
  assert.equal(laneCrunchDiffers(mk(true, false), "ui-bois"), true, "Squad on + Off -> differs");
});

test("crunchOverrideCount + CrunchToggle topbar label and tooltip include override count only when explicit flags exist", async () => {
  const mk = (lanes) => ({ id: "vs", name: "VibeSquad", vibeMode: false, lanes });
  assert.equal(crunchOverrideCount(mk([{ id: "a" }, { id: "b" }])), 0);
  assert.equal(crunchOverrideSuffix(0), "");
  assert.equal(crunchOverrideCount(mk([{ id: "bug", crunch: true }, { id: "ui" }])), 1);
  assert.equal(crunchOverrideSuffix(1), "(1 lane overrides)");
  assert.equal(crunchOverrideCount(mk([{ id: "bug", crunch: true }, { id: "ui", crunch: true }, { id: "old", crunch: true, state: "removed" }])), 2);
  assert.equal(crunchOverrideCount(mk([{ id: "bug", crunch: true }, { id: "same", crunch: false }])), 1, "M1: a pin equal to the Squad is not an override (no mark)");
  assert.equal(crunchOverrideSuffix(2), "(2 lanes override)");

  // Render real <CrunchToggle> across 0, 1, and 2 overrides
  const reactUrl = import.meta.resolve("react");
  let mockTeam = { id: "vs", name: "VibeSquad", vibeMode: false, lanes: [{ id: "bug" }, { id: "ui" }] };
  globalThis.__ctMock = { getTeams: () => [mockTeam] };
  const hooksData = `data:text/javascript;base64,${Buffer.from(
    `export * from ${JSON.stringify(reactUrl)};
export const useState = (i) => [typeof i === "function" ? i() : i, () => {}];
export const useRef = (i) => ({ current: i });
export const useEffect = () => {};
export const useCallback = (fn) => fn;`,
  ).toString("base64")}`;
  const teamsData = `data:text/javascript;base64,${Buffer.from(
    `export const getTeams = () => globalThis.__ctMock.getTeams();
export const useTeams = () => globalThis.__ctMock.getTeams();
export const saveTeams = async () => ({ disk: true });
export const resetTeamsToDisk = () => {};`,
  ).toString("base64")}`;
  const cmUrl = new URL("../src/crunchMode.ts", import.meta.url).href;
  const ctCode = transformSync("CrunchToggle.tsx", readFileSync(resolve(ROOT, "src/CrunchToggle.tsx"), "utf8"), {
    lang: "tsx",
    jsx: { runtime: "classic" },
  })
    .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "react"/, `from ${JSON.stringify(hooksData)}`)
    .replace(/from "\.\/crunchMode"/, `from ${JSON.stringify(cmUrl)}`)
    .replace(/from "\.\/useSkin"/, `from "data:text/javascript,export const useSkin = () => false;"`)
    .replace(/from "\.\/teams"/, `from ${JSON.stringify(teamsData)}`);
  const { CrunchToggle } = await import(`data:text/javascript;base64,${Buffer.from(ctCode).toString("base64")}`);

  let el = CrunchToggle({ teamId: "vs", variant: "boring" });
  assert.equal(el.props.children, "Crunch all lanes off");
  assert.match(el.props.title, /^Crunch all lanes · VibeSquad: Lanes act on their leans/);

  mockTeam = { id: "vs", name: "VibeSquad", vibeMode: false, lanes: [{ id: "bug", crunch: true }, { id: "ui" }] };
  el = CrunchToggle({ teamId: "vs", variant: "boring" });
  assert.equal(el.props.children, "Crunch all lanes off (1 lane overrides)");
  assert.match(el.props.title, /^Crunch all lanes \(1 lane overrides\) · VibeSquad: /);

  mockTeam = { id: "vs", name: "VibeSquad", vibeMode: true, lanes: [{ id: "bug", crunch: false }, { id: "ui", crunch: false }] };
  el = CrunchToggle({ teamId: "vs", variant: "boring" });
  assert.equal(el.props.children, "Crunch all lanes on (2 lanes override)");
  assert.match(el.props.title, /^Crunch all lanes \(2 lanes override\) · VibeSquad: /);

  assert.equal(el.props["aria-label"], "Crunch all lanes on (2 lanes override) · VibeSquad", "M2: aria-label names the Squad");
  const psycho = CrunchToggle({ teamId: "vs", variant: "psycho" });
  assert.equal(psycho.props.children, "Crunch all lanes on (2 lanes override)");
  delete globalThis.__ctMock;
});

test("laneCtxItems: single compact Crunch item with 3-choice submenu sets On/Off and clears back to Inherit (persisting via patchLaneCrunch + mergeTeams)", async () => {
  // Compile the real laneCtxItems out of src/CommandPalette.tsx
  const cpSrc = readFileSync(resolve(ROOT, "src/CommandPalette.tsx"), "utf8");
  const start = cpSrc.indexOf("export function laneCtxItems");
  const end = cpSrc.indexOf("// ---- shortcut cheat sheet");
  const cmUrl = new URL("../src/crunchMode.ts", import.meta.url).href;
  const opsUrl = new URL("../src/paseoAgentOpsLogic.ts", import.meta.url).href;
  const snippet = `import { isLaneRemoved, laneCrunchValue, nextLaneCrunch } from ${JSON.stringify(cmUrl)};
import { bulkStopTargets } from ${JSON.stringify(opsUrl)};
const UNASSIGNED = { id: "__unassigned__" };
const requestAgentOp = () => {};
const setLaneCrunchMode = () => {};
type CtxItem = { label: string; run: () => void; submenu?: CtxItem[]; disabled?: boolean; danger?: boolean; separatorBefore?: boolean };
type TeamView = any;
type Pin = any;
${cpSrc.slice(start, end)}`;
  const js = transformSync("laneCtxItems.ts", snippet, { lang: "ts" }).code;
  const { laneCtxItems } = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

  let teams = [
    {
      id: "vs",
      name: "VibeSquad",
      vibeMode: false,
      lanes: [
        { id: "vibesquad", name: "VibeSquad", hub: true },
        { id: "bug-chaser", name: "Bug Chaser", code: "@bug", bug: true },
        { id: "ui-bois", name: "UI Bois", code: "@ui-bois" },
      ],
    },
  ];
  const write = (teamId, laneId, val, fallbackName) => {
    teams = patchLaneCrunch(teams, teamId, laneId, val, fallbackName);
  };
  const viewFor = (laneId) => {
    const team = teams[0];
    const lane = team.lanes.find((l) => l.id === laneId) ?? { id: laneId, name: laneId, dynamic: true };
    return {
      view: { team, members: [] },
      pin: { squad: team, lane },
    };
  };

  // 1. Default state: one compact Crunch row showing Inherit (Squad off), 3 submenu choices
  let { view, pin } = viewFor("bug-chaser");
  let items = laneCtxItems(view, pin, { displayName: "Bugs", setLaneCrunch: write });
  assert.equal(items.filter((i) => i.label.startsWith("Crunch:")).length, 1, "compact: exactly one Crunch row in lane menu");
  let crunchItem = items.find((i) => i.label.startsWith("Crunch:"));
  assert.equal(crunchItem.label, "Crunch: Inherit (Squad off)");
  assert.deepEqual(
    crunchItem.submenu.map((s) => [s.label, Boolean(s.disabled)]),
    [
      ["Crunch for Bugs", true],
      ["✓ Inherit (Squad off)", true],
      ["On", false],
      ["Off", false],
    ],
  );

  // 2. Submenu -> On sets crunch: true on the lane
  crunchItem.submenu[2].run();
  assert.equal(teams[0].lanes.find((l) => l.id === "bug-chaser").crunch, true);
  ({ view, pin } = viewFor("bug-chaser"));
  crunchItem = laneCtxItems(view, pin, { displayName: "Bugs", setLaneCrunch: write }).find((i) => i.label.startsWith("Crunch:"));
  assert.equal(crunchItem.label, "Crunch: On");
  assert.equal(crunchItem.submenu[2].disabled, true);

  // 3. Submenu -> Off sets crunch: false on the lane
  crunchItem.submenu[3].run();
  assert.equal(teams[0].lanes.find((l) => l.id === "bug-chaser").crunch, false);
  ({ view, pin } = viewFor("bug-chaser"));
  crunchItem = laneCtxItems(view, pin, { displayName: "Bugs", setLaneCrunch: write }).find((i) => i.label.startsWith("Crunch:"));
  assert.equal(crunchItem.label, "Crunch: Off");

  // 4. Submenu -> Inherit clears the crunch key (absent in teams.json, survives 409 mergeTeams)
  const beforeClear = structuredClone(teams);
  crunchItem.submenu[1].run();
  const clearedLane = teams[0].lanes.find((l) => l.id === "bug-chaser");
  assert.equal("crunch" in clearedLane, false, "clearing to Inherit removes the crunch key");
  const merged = mergeTeams(beforeClear, teams, beforeClear);
  assert.equal("crunch" in merged[0].lanes.find((l) => l.id === "bug-chaser"), false, "cleared key stays absent across 409 merge");

  // 5. With Squad on, Inherit reflects Squad on, and cycle run() is two-way: Inherit -> Off (opposite of Squad) -> Inherit
  teams[0] = { ...teams[0], vibeMode: true };
  ({ view, pin } = viewFor("ui-bois"));
  crunchItem = laneCtxItems(view, pin, { displayName: "UI Bois", setLaneCrunch: write }).find((i) => i.label.startsWith("Crunch:"));
  assert.equal(crunchItem.label, "Crunch: Inherit (Squad on)");
  crunchItem.run();
  assert.equal(teams[0].lanes.find((l) => l.id === "ui-bois").crunch, false);
  ({ view, pin } = viewFor("ui-bois"));
  laneCtxItems(view, pin, { displayName: "UI Bois", setLaneCrunch: write }).find((i) => i.label.startsWith("Crunch:")).run();
  assert.equal("crunch" in teams[0].lanes.find((l) => l.id === "ui-bois"), false);

  // 6. M3: removed lane (either state:"removed" on pin or dynamic pin whose id/alias is removed in team.lanes) gets NO Crunch menu item
  teams[0] = {
    ...teams[0],
    lanes: [...teams[0].lanes, { id: "main-game", name: "Main Game", aliases: ["mg"], state: "removed" }],
  };
  const removedPin = { squad: teams[0], lane: { id: "main-game", name: "Main Game", state: "removed" } };
  const dynamicRemovedPin = { squad: teams[0], lane: { id: "main-game", name: "Main Game", dynamic: true } };
  const aliasRemovedPin = { squad: teams[0], lane: { id: "MG", name: "Main Game", dynamic: true } };
  assert.equal(laneCtxItems({ team: teams[0], members: [] }, removedPin, { setLaneCrunch: write }).some((i) => i.label.startsWith("Crunch:")), false, "removed lane gets no Crunch item");
  assert.equal(laneCtxItems({ team: teams[0], members: [] }, dynamicRemovedPin, { setLaneCrunch: write }).some((i) => i.label.startsWith("Crunch:")), false, "dynamic pin for removed lane gets no Crunch item");
  assert.equal(laneCtxItems({ team: teams[0], members: [] }, aliasRemovedPin, { setLaneCrunch: write }).some((i) => i.label.startsWith("Crunch:")), false, "dynamic pin matching removed lane alias gets no Crunch item");

  // 7. m8: live lane whose alias took over a removed record's id keeps its Crunch offer (and an agent on the old alias resolves to the live lane)
  teams[0] = {
    ...teams[0],
    lanes: [
      ...teams[0].lanes,
      { id: "perfection", name: "Workflows", state: "pinned", aliases: ["perfection-2", "perf"] },
      { id: "perfection-2", name: "Perfection 2", state: "removed" },
    ],
  };
  const liveAliasPin = { squad: teams[0], lane: teams[0].lanes.find((l) => l.id === "perfection") };
  const oldAliasDynPin = { squad: teams[0], lane: { id: "perfection-2", name: "Workflows", dynamic: true } };
  const removedAliasRecordPin = { squad: teams[0], lane: { id: "perfection-2", name: "Perfection 2", state: "removed" } };
  assert.equal(laneCtxItems({ team: teams[0], members: [] }, liveAliasPin, { setLaneCrunch: write }).some((i) => i.label.startsWith("Crunch:")), true, "live lane with alias == removed id keeps Crunch item");
  const dynAliasCrunch = laneCtxItems({ team: teams[0], members: [] }, oldAliasDynPin, { displayName: "Workflows", setLaneCrunch: write }).find((i) => i.label.startsWith("Crunch:"));
  assert.ok(dynAliasCrunch, "dynamic pin using taken-over alias still resolves to live lane's Crunch item");
  assert.equal(laneCtxItems({ team: teams[0], members: [] }, removedAliasRecordPin, { setLaneCrunch: write }).some((i) => i.label.startsWith("Crunch:")), false, "removed record itself still gets no Crunch item");
  const countBefore = teams[0].lanes.length;
  dynAliasCrunch.submenu[2].run(); // On
  assert.equal(teams[0].lanes.length, countBefore, "no duplicate lane pushed");
  assert.equal(teams[0].lanes.find((l) => l.id === "perfection").crunch, true, "writes onto live lane");
  assert.equal("crunch" in teams[0].lanes.find((l) => l.id === "perfection-2"), false, "removed record stays untouched");
});

test("crunchLanePaletteItems: offers 'Crunch lane: <lane>' for @bug and feature lanes, excludes hub and removed", () => {
  const team = {
    id: "vs",
    name: "VibeSquad",
    vibeMode: false,
    lanes: [
      { id: "vibesquad", name: "VibeSquad", hub: true },
      { id: "bug-chaser", name: "Bug Chaser", code: "@bug", bug: true },
      { id: "ui-bois", name: "UI Bois", code: "@ui-bois", crunch: true },
      { id: "old-lane", name: "Old", state: "removed" },
      { id: "perf", name: "Perfection", hidden: true },
    ],
  };
  const items = crunchLanePaletteItems(team);
  assert.deepEqual(
    items.map((i) => [i.id, i.label]),
    [
      ["action:crunch-lane:vs:bug-chaser", "Crunch lane: Bug Chaser · Inherit (Squad off) → On"],
      ["action:crunch-lane:vs:ui-bois", "Crunch lane: UI Bois · On → Inherit (Squad off)"],
    ],
  );
  // Search by @bug handle finds Bug Chaser
  const matchBug = items.filter((it) => ["crunch", "@bug"].every((t) => `${it.label} ${it.hint}`.toLowerCase().includes(t)));
  assert.deepEqual(matchBug.map((i) => i.id), ["action:crunch-lane:vs:bug-chaser"]);
  assert.equal(nextLaneCrunch(team, "bug-chaser"), true);
  assert.equal(nextLaneCrunch(team, "ui-bois"), undefined, "two-way: any explicit value returns to Inherit");
});

test("M3: removed lane + dynamic duplicate yields no palette row and patchLaneCrunch never pushes a duplicate", () => {
  const team = {
    id: "proj-a",
    name: "Project A",
    vibeMode: true,
    lanes: [
      { id: "proj-a", name: "Project A", hub: true },
      { id: "sim-core", name: "Sim Core" },
      { id: "main-game", name: "Main Game", aliases: ["mg"], state: "removed" },
      { id: "main-game", name: "Main Game", dynamic: true },
      { id: "MG", name: "Main Game Alias", dynamic: true },
    ],
  };
  assert.equal(isLaneRemoved(team, "main-game"), true);
  assert.equal(isLaneRemoved(team, "MAIN-GAME"), true);
  assert.equal(isLaneRemoved(team, "mg"), true);
  assert.equal(isLaneRemoved(team, "sim-core"), false);

  const items = crunchLanePaletteItems(team);
  assert.deepEqual(items.map((i) => i.id), ["action:crunch-lane:proj-a:sim-core"], "removed lane and its dynamic/alias duplicates are excluded from palette");

  const baseTeams = [
    {
      id: "proj-a",
      name: "Project A",
      vibeMode: true,
      lanes: [
        { id: "sim-core", name: "Sim Core" },
        { id: "main-game", name: "Main Game", aliases: ["mg"], state: "removed" },
      ],
    },
  ];
  for (const laneId of ["main-game", "MAIN-GAME", "mg"]) {
    for (const val of [false, true, undefined]) {
      const next = patchLaneCrunch(baseTeams, "proj-a", laneId, val, "Main Game");
      assert.equal(next[0].lanes.length, 2, `no duplicate record pushed for ${laneId} (${String(val)})`);
      assert.deepEqual(next[0].lanes[1], baseTeams[0].lanes[1], `removed record untouched for ${laneId} (${String(val)})`);
    }
  }
});

test("m8: live lane whose alias matches a removed record's id is offered, while a removed-only lane is not", () => {
  const team = {
    id: "vibesquad",
    name: "VibeSquad",
    vibeMode: false,
    lanes: [
      { id: "vibesquad", name: "VibeSquad", hub: true },
      { id: "perfection", name: "Workflows", state: "pinned", aliases: ["perfection-2", "perf"] },
      { id: "perfection-2", name: "Perfection 2", state: "removed" },
      { id: "main-game", name: "Main Game", aliases: ["mg"], state: "removed" },
      { id: "main-game", name: "Main Game", dynamic: true },
      { id: "perfection-2", name: "Workflows", dynamic: true },
    ],
  };
  assert.equal(isLaneRemoved(team, "perfection"), false, "live lane id is not removed");
  assert.equal(isLaneRemoved(team, "perfection-2"), false, "alias owned by live lane resolves to live record, not removed");
  assert.equal(isLaneRemoved(team, "perf"), false);
  assert.equal(isLaneRemoved(team, "main-game"), true, "removed-only lane with dynamic agents is still removed");
  assert.equal(isLaneRemoved(team, "mg"), true, "removed-only alias is still removed");

  const items = crunchLanePaletteItems(team);
  assert.deepEqual(
    items.map((i) => [i.id, i.label]),
    [["action:crunch-lane:vibesquad:perfection", "Crunch lane: Workflows · Inherit (Squad off) → On"]],
    "live lane with alias == removed id is offered once; removed-only lane is excluded",
  );

  const regTeams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      vibeMode: false,
      lanes: [
        { id: "perfection", name: "Workflows", state: "pinned", aliases: ["perfection-2", "perf"] },
        { id: "perfection-2", name: "Perfection 2", state: "removed" },
        { id: "main-game", name: "Main Game", aliases: ["mg"], state: "removed" },
      ],
    },
  ];
  const patchedLive = patchLaneCrunch(regTeams, "vibesquad", "perfection", true, "Workflows");
  assert.equal(patchedLive[0].lanes.length, 3);
  assert.equal(patchedLive[0].lanes[0].crunch, true);
  assert.deepEqual(patchedLive[0].lanes[1], regTeams[0].lanes[1]);

  const patchedViaAlias = patchLaneCrunch(regTeams, "vibesquad", "perfection-2", true, "Workflows");
  assert.equal(patchedViaAlias[0].lanes.length, 3);
  assert.equal(patchedViaAlias[0].lanes[0].crunch, true, "alias write lands on live record");
  assert.deepEqual(patchedViaAlias[0].lanes[1], regTeams[0].lanes[1], "removed record untouched");

  const patchedRemovedOnly = patchLaneCrunch(regTeams, "vibesquad", "main-game", true, "Main Game");
  assert.deepEqual(patchedRemovedOnly, regTeams, "removed-only lane never gets a duplicate record");
});

test("shared TeamWriteQueue serializes Squad and lane Crunch writes on the same Squad", async () => {
  const q = createTeamWriteQueue();
  const order = [];
  const gates = [];
  const setSquad = createCrunchSetter({
    save: (tid, on) => new Promise((r) => { order.push(["start:squad", tid, on]); gates.push(() => { order.push(["end:squad", tid, on]); r({ disk: true }); }); }),
    rollback: () => {},
  }, q);
  const setLane = createLaneCrunchSetter({
    save: (tid, lid, val) => new Promise((r) => { order.push(["start:lane", tid, lid, val]); gates.push(() => { order.push(["end:lane", tid, lid, val]); r({ disk: true }); }); }),
    rollback: () => {},
  }, q);
  const p1 = setSquad("vs", true);
  const p2 = setLane("vs", "bug-chaser", false);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, [["start:squad", "vs", true]], "lane write waits for in-flight Squad write on same team");
  gates.shift()();
  await p1;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order.map((x) => x[0]), ["start:squad", "end:squad", "start:lane"]);
  gates.shift()();
  await p2;
  assert.deepEqual(order.map((x) => x[0]), ["start:squad", "end:squad", "start:lane", "end:lane"]);
});

// ---- idea-1352 / idea-1353 polish ----
test("m3: bare 'crunch' lists no lane rows; lane rows need a lane name/alias/@code or the word 'lane'", () => {
  const team = {
    id: "vs", name: "VibeSquad", vibeMode: false,
    lanes: [
      { id: "vibesquad", name: "VibeSquad", hub: true },
      { id: "bug-chaser", name: "Bug Chaser", code: "@bug", aliases: ["bugs"] },
      { id: "ui-bois", name: "UI Bois", code: "@ui-bois" },
      { id: "old-lane", name: "Old", state: "removed" },
    ],
  };
  const ids = (q) => crunchLanePaletteItems(team, q).map((i) => i.id.split(":").pop());
  assert.deepEqual(ids(undefined), ["bug-chaser", "ui-bois"], "no query arg: unfiltered");
  assert.deepEqual(ids(""), ["bug-chaser", "ui-bois"], "empty palette still browses lanes");
  for (const q of ["crunch", "crunch on", "crunch mode"]) assert.deepEqual(ids(q), [], q);
  assert.deepEqual(ids("crunch lane"), ["bug-chaser", "ui-bois"]);
  assert.deepEqual(ids("crunch @bug"), ["bug-chaser"]);
  assert.deepEqual(ids("crunch bugs"), ["bug-chaser"], "alias");
  assert.deepEqual(ids("crunch ui"), ["ui-bois"]);
  assert.deepEqual(ids("crunch old"), [], "removed lane stays out");
});

test("m5/n4: marked lane row renders a bolt glyph + word, narrow project card container query hides the word, aria/title kept", () => {
  const tsx = readFileSync(resolve("src/BoringAde.tsx"), "utf8");
  const css = readFileSync(resolve("src/boring.css"), "utf8");
  assert.match(tsx, /boring-lane-crunch-glyph/);
  assert.match(tsx, /aria-label=\{full\}/);
  assert.match(tsx, /title=\{effOn \? "Crunch on for this lane/);
  assert.match(tsx, /\{!effOn && <path/, "off variant is struck");
  assert.match(css, /\.boring-project-lane \{ container: boring-crunch-card \/ inline-size; \}/);
  assert.match(css, /@container boring-crunch-card \(max-width: 340px\) \{[\s\S]*?\.boring-lane-crunch\.mini \.boring-lane-crunch-word \{ display: none; \}/);
  for (const line of css.split("\n").filter((l) => /^html\[data-vibe="boring"\] \.boring-lane-crunch/.test(l))) assert.doesNotMatch(line, /opacity: 0?\.\d/, "dim by colour, never opacity");
});

test("idea-1353: ctx menu restores focus on Escape regardless of kbd and hover never steals from an outside input", () => {
  const src = readFileSync(resolve("src/CommandPalette.tsx"), "utf8");
  assert.match(src, /prevFocus = useRef/);
  assert.match(src, /restoreFocus\(\);/);
  assert.doesNotMatch(src, /if \(s\.kbd && s\.anchor instanceof HTMLElement\) s\.anchor\.focus\(\)/);
  assert.match(src, /function hoverFocus/);
  assert.match(src, /if \(editable\) return;/);
});
