import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blueprintMap, blueprintUrl, clampViewport, filterBlueprint, fitViewport, folderDisplayName, folderEndpointId,
  groupNodesByFolder, indexBlueprint, LARGE_MAP_THRESHOLD, layoutBlueprint, layoutBlueprintFolders, nodeFolder,
  READABLE_MIN_SCALE, readBlueprintProject, ROOT_FOLDER_KEY, shouldCollapseFoldersByDefault, shouldGroupByFolder, summarizeHealth, zoomViewport,
} from "../src/blueprintLogic.ts";
import { darkroomCloseAction, darkroomUrl } from "../src/darkroomLogic.ts";

const source = { file: "src/Main.tsx", line: 12 };
const nodes = [
  { id: "play", kind: "control", label: "Play", adapter: "react", status: "duplicate", ...source },
  { id: "pause", kind: "control", label: "Pause", adapter: "react", status: "ok", ...source },
  { id: "home", kind: "screen", label: "Home", adapter: "react", status: "dead", route: "/", ...source },
  { id: "state", kind: "system", label: "Store", adapter: "react", status: "ok", ...source },
];
const edge = { id: "go", from: "play", to: "home", kind: "nav", ...source };
const graph = {
  nodes,
  edges: [edge],
  issues: [
    { id: "w", nodeId: "play", kind: "unwired-control", ...source },
    { id: "d", nodeId: "play", kind: "duplicate", ...source },
    { id: "d2", nodeId: "play", kind: "duplicate", ...source },
  ],
};

test("Blueprint places layers deterministically with disjoint nodes and positive padding", () => {
  const layout = layoutBlueprint(nodes);
  assert.deepEqual(layout, layoutBlueprint([...nodes].reverse()));
  assert.deepEqual(layout.groups.map(({ kind }) => kind), ["screen", "system", "control"]);
  const boxes = [...layout.placements.values()];
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.x > 0 && a.y > 0 && a.x + a.width < layout.width && a.y + a.height < layout.height);
    for (const b of boxes.slice(i + 1)) {
      assert.ok(a.x + a.width < b.x || b.x + b.width < a.x || a.y + a.height < b.y || b.y + b.height < a.y);
    }
  }
});

test("Blueprint indexes issues and connections, counts nodes per diagnosis, and intersects search and health", () => {
  const index = indexBlueprint(graph);
  assert.equal(index.nodes.get("play"), nodes[0]);
  assert.deepEqual(index.incoming.get("home"), [edge]);
  assert.deepEqual(index.outgoing.get("play"), [edge]);
  assert.deepEqual(summarizeHealth(nodes, index.issues), { all: 4, dead: 1, unwired: 1, duplicate: 1 });
  assert.deepEqual(filterBlueprint(nodes, index.issues, "unwired", " MAIN  play "), [nodes[0]]);
  assert.deepEqual(filterBlueprint(nodes, index.issues, "duplicate", "home"), []);
  assert.deepEqual(filterBlueprint(nodes, index.issues, "dead", "screen"), [nodes[2]]);
  assert.deepEqual(filterBlueprint(nodes, index.issues, "all", ""), nodes);
});

test("Blueprint camera clamps zoom and pan, fits the graph, and preserves the zoom anchor", () => {
  const stage = { width: 640, height: 480 };
  const graph = { width: 1280, height: 960 };
  assert.deepEqual(clampViewport({ x: 50, y: -9999, scale: 1 }, stage, graph), { x: 0, y: -480, scale: 1 });
  const fit = fitViewport(stage, graph);
  assert.equal(fit.scale, 0.48);
  assert.ok(Math.abs(fit.x - 12.8) < 1e-6 && Math.abs(fit.y - 9.6) < 1e-6);
  const anchor = { x: 320, y: 240 };
  const view = { x: -100, y: -120, scale: 1 };
  assert.deepEqual(zoomViewport(view, 2, anchor, stage, graph), { x: -520, y: -480, scale: 2 });
  assert.equal(zoomViewport(view, 100, anchor, stage, graph).scale, 2.5);
  assert.equal(zoomViewport(view, 0.01, anchor, stage, graph).scale, 0.05);
});

test("Blueprint URLs keep workspace parameters and hashes while replacing other stations", () => {
  const page = new URL("https://test/desk?team=alpha&dr=art&sb=quest&storybook=legacy#selection");
  const open = blueprintUrl(page, "alpha & beta");
  assert.equal(open, "/desk?team=alpha&bp=alpha+%26+beta#selection");
  const entry = new URL(open, page);
  assert.equal(readBlueprintProject(entry.search), "alpha & beta");
  assert.equal(blueprintUrl(entry, null), "/desk?team=alpha#selection");
  assert.equal(darkroomUrl(entry, "art"), "/desk?team=alpha&dr=art#selection");
  assert.equal(readBlueprintProject("?bp="), null);
  assert.equal(darkroomCloseAction("alpha", "alpha", false), "back");
  assert.equal(darkroomCloseAction("alpha", undefined, false), "replace");
  assert.equal(darkroomCloseAction("alpha", "alpha", true), "replace");
});

test("Blueprint rolls controls into parent cards and keeps unwired matches actionable", () => {
  const nested = nodes.map((node) => node.kind === "control" ? { ...node, parentId: "home" } : node);
  const index = indexBlueprint({ ...graph, nodes: nested });
  assert.deepEqual(index.controls.get("home"), nested.slice(0, 2));
  const map = (health, search = "", expanded = false) => blueprintMap(nested, index, health, search, expanded);
  assert.deepEqual(map("all").nodes, nested.slice(2));
  assert.equal(map("all").endpoints.get("play"), "home");
  assert.deepEqual(map("unwired").nodes, [nested[2]]);
  assert.deepEqual(map("all", "pause").nodes, [nested[2]]);
  assert.deepEqual(map("unwired", "", true).nodes, [nested[0]]);
  assert.equal(map("all", "", true).endpoints.get("play"), "play");
});

test("Blueprint wraps 1,000 nodes into a bounded grid at readable initial zoom", () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({
    ...nodes[2], id: String(i), label: "Screen " + String(i).padStart(4, "0"),
  }));
  const layout = layoutBlueprint(many);
  const stage = { width: 1280, height: 800 };
  const columns = new Set([...layout.placements.values()].map(({ x }) => x));
  assert.equal(layout.placements.size, 1000);
  assert.ok(columns.size > 10);
  assert.ok(layout.width / layout.height > 0.5 && layout.width / layout.height < 2);
  assert.deepEqual(fitViewport(stage, layout, 1), { x: 0, y: 0, scale: 1 });
  const fitted = fitViewport(stage, layout);
  assert.ok(fitted.scale < 0.15);
  assert.ok(fitted.x >= 0 && fitted.y >= 0);
  assert.ok(fitted.x + layout.width * fitted.scale <= stage.width);
  assert.ok(fitted.y + layout.height * fitted.scale <= stage.height);
});

test("folder grouping collapses large multi-folder maps and lays out open and closed folders without overlap", () => {
  assert.equal(nodeFolder("App.tsx"), ROOT_FOLDER_KEY);
  assert.equal(nodeFolder("scenes/menus/Title.tscn"), "scenes/menus");
  assert.equal(folderDisplayName(ROOT_FOLDER_KEY), "Root folder");
  assert.equal(folderDisplayName("scenes/menus"), "scenes/menus");

  const smallSame = Array.from({ length: 5 }, (_, i) => ({
    id: `s-${i}`, kind: "screen", label: `S${i}`, adapter: "react", status: "ok", file: `src/S${i}.tsx`, line: 1,
  }));
  assert.equal(shouldGroupByFolder(smallSame), false);

  const many = Array.from({ length: LARGE_MAP_THRESHOLD + 5 }, (_, i) => ({
    id: `m-${i}`, kind: "screen", label: `M${i}`, adapter: "godot", status: i === 0 ? "dead" : "ok",
    file: `scenes/zone_${i % 5}/Screen${i}.tscn`, line: 1,
  }));
  assert.equal(shouldGroupByFolder(many), true);
  const groups = groupNodesByFolder(many);
  assert.equal(groups.length, 5);
  assert.equal(shouldCollapseFoldersByDefault(many, groups.length), true);
  assert.equal(shouldCollapseFoldersByDefault(smallSame, 1), false);

  // Closed layout: 5 folder cards, zero node placements, all nodes mapped to folder endpoints.
  const closed = layoutBlueprintFolders(groups, new Set(), new Set(["m-0"]));
  assert.equal(closed.folderBoxes.length, 5);
  assert.equal(closed.placements.size, 0);
  assert.equal(closed.folderEndpoint.get("m-0"), folderEndpointId("scenes/zone_0"));
  assert.equal(closed.folderBoxes[0].deadCount, 1);

  // Partially open layout: open folder frame and closed folder cards do not overlap.
  const partial = layoutBlueprintFolders(groups, new Set(["scenes/zone_0"]), new Set(["m-0"]));
  assert.equal(partial.placements.size, 9);
  assert.equal(partial.folderEndpoint.get("m-0"), "m-0");
  assert.equal(partial.folderEndpoint.get("m-1"), folderEndpointId("scenes/zone_1"));
  for (let i = 0; i < partial.folderBoxes.length; i++) {
    for (let j = i + 1; j < partial.folderBoxes.length; j++) {
      const a = partial.folderBoxes[i];
      const b = partial.folderBoxes[j];
      const overlap = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
      assert.equal(overlap, false, `${a.folder} overlaps ${b.folder}`);
    }
  }

  // Root folder sorts first; items inside each folder sort deterministically by label; readable floor keeps 14px names >= 12px.
  const withRoot = [
    { id: "r2", kind: "screen", label: "Zeta", adapter: "react", status: "ok", file: "Zeta.tsx", line: 1 },
    { id: "a1", kind: "screen", label: "Alpha", adapter: "react", status: "ok", file: "src/Alpha.tsx", line: 1 },
    { id: "r1", kind: "screen", label: "Beta", adapter: "react", status: "ok", file: "Beta.tsx", line: 1 },
  ];
  const rootedGroups = groupNodesByFolder(withRoot);
  assert.deepEqual(rootedGroups.map((g) => g.folder), [ROOT_FOLDER_KEY, "src"]);
  assert.deepEqual(rootedGroups[0].nodes.map((n) => n.label), ["Beta", "Zeta"]);
  assert.ok(READABLE_MIN_SCALE * 14 >= 12);
});
