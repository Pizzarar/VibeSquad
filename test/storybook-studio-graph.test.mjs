import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loadStudioIndex } from "../server/storybook/adapters/studio.mjs";
import { runChecks } from "../server/storybook/checks/index.mjs";
import {
  buildDialogueGraph,
  buildQuestGraph,
  dialogueRootsFor,
  EMPTY_STUDIO_GRAPH_FILTERS,
  ledgerHighlightForFlag,
  studioSceneHighlight,
  studioDeepLink,
  studioFilterOptions,
  studioBackEdgePath,
  studioGraphAllowed,
  studioNodeMatchesFilters,
  storybookProjectFromSearch,
  storybookUrlWithProject,
} from "../src/storybook/studioGraphModel.ts";
import { layoutStudioGraph } from "../src/storybook/studioGraphLayout.ts";

const loaded = await loadStudioIndex({ repo: "godot/sample", squad: "pr22-sample", studioDir: "studio", localWorktree: true });
const fixture = {
  symbols: loaded.symbols,
  flags: loaded.flags,
  edges: loaded.edges,
  errors: loaded.errors,
};
const fixtureFindings = await runChecks(loaded, { id: "studio" });

function syntheticIndex() {
  const symbols = {};
  const edges = [];
  const findings = [];
  for (let chain = 0; chain < 15; chain++) {
    for (let row = 0; row < 10; row++) {
      const n = chain * 10 + row;
      const id = `quest.s${String(n).padStart(3, "0")}`;
      symbols[id] = {
        id, kind: "quest", parent: null, deleted: false,
        data: {
          title: `Quest ${n}`,
          act: String(chain % 3 + 1),
          faction: chain % 2 ? "fac.tide" : "fac.beacon",
          area: row % 2 ? "loc.cove" : "loc.beacon",
          speaker: chain % 2 ? "npc.ada" : "npc.keeper",
          steps: [{ id: "find", text: `Find the hidden token ${n}` }],
        },
        location: { file: `studio/narrative/quests/s${n}.yaml`, pointer: "" },
      };
      const addQuestEdge = (target, relation = "requires-quest") => edges.push({
        source: { kind: "quest", id }, target: { kind: "quest", id: target }, ref: target,
        relation, status: "resolved", location: { file: "x", pointer: `/${edges.length}` },
      });
      if (row < 9) addQuestEdge(`quest.s${String(n + 1).padStart(3, "0")}`);
      if (row === 0 && chain < 15) addQuestEdge(`quest.s${String(((chain + 1) % 15) * 10).padStart(3, "0")}`, "unlocks");
      if (n < 47) edges.push({
        source: { kind: "quest", id }, target: { kind: "flag", id: "story.quest_gate" }, ref: "quest_gate",
        relation: "flag-read", status: "resolved", location: { file: "x", pointer: `/flags/${n}` },
      });
    }
  }
  for (let n = 0; n < 30; n++) {
    const id = `quest.s${String(n % 22).padStart(3, "0")}`;
    findings.push({
      id: `finding-${n}`, rule: "NAR003", severity: "warn", message: "planted", dismissed: null,
      subject: { kind: "quest", id }, location: null,
    });
  }
  return {
    index: { symbols, flags: {}, edges, errors: [] },
    findings,
  };
}

const positionMap = model => Object.fromEntries(model.nodes.map(node => [node.id, node.position]));

describe("Studio quest and dialogue graph model", () => {
  test("PR22 quest web has quest edges, drill targets and aggregated finding badges", () => {
    const graph = buildQuestGraph(fixture, fixtureFindings);
    assert.equal(graph.nodes.length, 4);
    assert.equal(graph.edges.length, 2);
    assert.ok(graph.edges.every(edge => edge.relation === "requires-quest"));
    const byId = Object.fromEntries(graph.nodes.map(node => [node.id, node]));
    assert.equal(byId["quest.collect_shells"].findingCount, 1);
    assert.equal(byId["quest.light_beacon"].findingCount, 1, "outcome finding rolls up to its quest");
    assert.equal(byId["quest.repair_lens"].findingCount, 1);
    assert.equal(byId["quest.light_beacon"].canDrill, true);
    assert.deepEqual(dialogueRootsFor(fixture, "quest.light_beacon"), ["dlg.workshop"]);
    assert.deepEqual(dialogueRootsFor(fixture, "quest.light_beacon#inspect"), ["dlg.workshop"]);
    assert.deepEqual(dialogueRootsFor(fixture, "quest.light_beacon#lit"), [], "outcomes do not inherit step dialogue");
    assert.deepEqual(dialogueRootsFor(fixture, "dlg.log#missing"), [], "unresolved placeholders cannot drill or open cards");
  });

  test("dialogue drill includes linked trees, broken targets and node badges", () => {
    const graph = buildDialogueGraph(fixture, ["dlg.workshop"], fixtureFindings);
    assert.deepEqual(graph.nodes.map(node => node.id).sort(), [
      "dlg.lens#start", "dlg.log#missing", "dlg.log#start", "dlg.workshop#lit", "dlg.workshop#start",
    ]);
    // B7 added the oil-gated "Light the beacon." choice (dlg.workshop#start -> dlg.workshop#lit).
    assert.equal(graph.edges.length, 4);
    assert.equal(graph.nodes.find(node => node.id === "dlg.log#missing").missing, true);
    assert.equal(graph.nodes.find(node => node.id === "dlg.workshop#start").findingCount, 1);
    assert.equal(graph.nodes.find(node => node.id === "dlg.log#start").findingCount, 1);
    const inherited = buildDialogueGraph(fixture, ["dlg.workshop"], fixtureFindings, {
      ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.ada",
    });
    assert.ok(inherited.nodes.some(node => node.id === "dlg.workshop#start"), "children inherit the dialogue root speaker");
    const otherSpeaker = buildDialogueGraph(fixture, ["dlg.workshop"], fixtureFindings, {
      ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.nobody",
    });
    assert.equal(otherSpeaker.nodes.length, 0);
  });

  test("broken-only and full-text search filter graph nodes", () => {
    const broken = buildQuestGraph(fixture, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, brokenOnly: true });
    assert.deepEqual(broken.nodes.map(node => node.id).sort(), [
      "quest.collect_shells", "quest.light_beacon", "quest.repair_lens",
    ]);
    const search = buildQuestGraph(fixture, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, query: "Inspect the beacon" });
    assert.deepEqual(search.nodes.map(node => node.id), ["quest.light_beacon"]);
  });

  test("a quest's giver counts as its speaker (godot/sample quests carry giver: npc.ada)", () => {
    const sampleQuests = Object.values(fixture.symbols)
      .filter(node => node.kind === "quest" && !node.parent && !node.deleted && node.data.giver === "npc.ada")
      .map(node => node.id).sort();
    assert.deepEqual(sampleQuests, ["quest.calibrate_lens", "quest.light_beacon", "quest.repair_lens"]);
    assert.ok(sampleQuests.every(id => fixture.symbols[id].data.speaker === undefined), "sample quests have no speaker field");
    assert.ok(studioFilterOptions(fixture, "speaker").includes("npc.ada"));
    const ada = buildQuestGraph(fixture, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.ada" });
    const shown = ada.nodes.filter(node => !node.missing).map(node => node.id).sort();
    assert.deepEqual(shown, sampleQuests);
    for (const id of sampleQuests) {
      assert.equal(studioNodeMatchesFilters(fixture.symbols[id], { ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.ada" }, fixtureFindings), true, id);
      assert.equal(studioNodeMatchesFilters(fixture.symbols[id], { ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.keeper" }, fixtureFindings), false, id);
    }
  });

  test("delta M1: text search on a dialogue node also matches its parent dialogue (godot/sample dlg.log#start under ada's dlg.log)", () => {
    const own = fixture.symbols["dlg.log#start"];
    assert.equal(own.data.speaker, "npc.keeper");
    assert.ok(!JSON.stringify(own.data).includes("npc.ada") && !own.id.includes("npc.ada"), "the child itself never names npc.ada");
    assert.equal(fixture.symbols["dlg.log"].data.speaker, "npc.ada");
    const query = { ...EMPTY_STUDIO_GRAPH_FILTERS, query: "npc.ada" };
    assert.equal(studioNodeMatchesFilters(own, query, fixtureFindings), false, "no parent: no match");
    assert.equal(studioNodeMatchesFilters(own, query, fixtureFindings, fixture.symbols["dlg.log"]), true, "parent dialogue text matches");
    const graph = buildDialogueGraph(fixture, dialogueRootsFor(fixture, "quest.light_beacon"), fixtureFindings, query);
    assert.ok(graph.nodes.some(node => node.id === "dlg.log#start"), graph.nodes.map(node => node.id).join());
    const none = buildDialogueGraph(fixture, ["dlg.workshop"], fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, query: "no-such-text" });
    assert.equal(none.nodes.length, 0, "a query nothing in the chain carries still filters everything (placeholders too)");
  });

  test("delta M2: Speaker npc.ada drill of quest.light_beacon keeps dlg.log#missing and its edge", () => {
    const roots = dialogueRootsFor(fixture, "quest.light_beacon");
    assert.deepEqual(roots, ["dlg.workshop"]);
    const ada = buildDialogueGraph(fixture, roots, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.ada" });
    assert.deepEqual(ada.nodes.map(node => node.id + (node.missing ? " (missing)" : "")).sort(),
      ["dlg.lens#start", "dlg.log#missing (missing)", "dlg.workshop#lit", "dlg.workshop#start"]);
    assert.ok(ada.edges.some(edge => edge.source === "dlg.workshop#start" && edge.target === "dlg.log#missing" && edge.unresolved));
    // dlg.log#start speaks as npc.keeper on its own, so the ada drill drops it; keeper keeps it but not workshop's placeholder.
    const keeper = buildDialogueGraph(fixture, roots, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.keeper" });
    assert.deepEqual(keeper.nodes.map(node => node.id), ["dlg.log#start"]);
  });

  test("delta M2: a missing quest ref inherits its source quest's facets (godot/sample + injected unresolved refs)", () => {
    const unresolved = (source, ref) => ({
      source: { kind: "quest", id: source }, target: null, ref, relation: "requires-quest", status: "unresolved",
      location: { file: `studio/narrative/quests/${source}.yaml`, pointer: "/requires/quests/9" },
    });
    const index = { ...fixture, edges: [...fixture.edges, unresolved("quest.light_beacon", "quest.gone"), unresolved("quest.collect_shells", "quest.lost")] };
    const ada = buildQuestGraph(index, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, speaker: "npc.ada" });
    const missing = ada.nodes.filter(node => node.missing).map(node => node.id);
    assert.deepEqual(missing, ["quest.gone"], "the giver-less collect_shells (hidden) does not leak its ref");
    assert.ok(ada.edges.some(edge => edge.source === "quest.light_beacon" && edge.target === "quest.gone" && edge.unresolved));
    const search = buildQuestGraph(index, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, query: "Inspect the beacon" });
    assert.deepEqual(search.nodes.map(node => node.id).sort(), ["quest.gone", "quest.light_beacon"]);
    const area = buildQuestGraph(index, fixtureFindings, { ...EMPTY_STUDIO_GRAPH_FILTERS, area: "loc.cove" });
    assert.equal(area.nodes.length, 0, "a facet the source lacks still hides its placeholder");
  });

  test("facet options and filters are deterministic", () => {
    const { index, findings } = syntheticIndex();
    assert.deepEqual(studioFilterOptions(index, "act"), ["1", "2", "3"]);
    const graph = buildQuestGraph(index, findings, {
      ...EMPTY_STUDIO_GRAPH_FILTERS, act: "2", faction: "fac.beacon", area: "loc.beacon", speaker: "npc.keeper",
    });
    assert.ok(graph.nodes.length > 0);
    assert.ok(graph.nodes.every(node => {
      const data = index.symbols[node.id].data;
      return data.act === "2" && data.faction === "fac.beacon" && data.area === "loc.beacon" && data.speaker === "npc.keeper";
    }));
  });
});

describe("Studio fixed-size Dagre layout", () => {
  test("150 nodes and 150 quest edges render with 22 badge-bearing nodes", () => {
    const { index, findings } = syntheticIndex();
    const graph = buildQuestGraph(index, findings);
    assert.equal(graph.nodes.length, 150);
    assert.equal(graph.edges.length, 150);
    assert.equal(graph.nodes.filter(node => node.findingCount).length, 22);
    assert.equal(graph.nodes.reduce((sum, node) => sum + node.findingCount, 0), 30);
    const positioned = layoutStudioGraph(graph);
    assert.ok(positioned.nodes.every(node => Number.isFinite(node.position.x) && Number.isFinite(node.position.y)));
  });

  test("a title-only edit moves none of the other 149 nodes", () => {
    const { index, findings } = syntheticIndex();
    const before = layoutStudioGraph(buildQuestGraph(index, findings));
    const edited = {
      ...index,
      symbols: {
        ...index.symbols,
        "quest.s037": {
          ...index.symbols["quest.s037"],
          data: { ...index.symbols["quest.s037"].data, title: "A much longer revised title that still has fixed geometry" },
        },
      },
    };
    const after = layoutStudioGraph(buildQuestGraph(edited, findings));
    const a = positionMap(before);
    const b = positionMap(after);
    for (const id of Object.keys(a)) {
      if (id !== "quest.s037") assert.deepEqual(b[id], a[id], id);
    }
    assert.deepEqual(b["quest.s037"], a["quest.s037"], "the edited node also keeps its position");
  });

  test("flag ledger highlight identifies 47 set/read subjects without entering graph layout", () => {
    const { index } = syntheticIndex();
    const highlight = ledgerHighlightForFlag(index, "story.quest_gate");
    assert.equal(highlight.nodeIds.size, 47);
    assert.equal(highlight.edgeIds.size, 0, "requirement-only flag reads highlight nodes, not unrelated edges");
    assert.ok(highlight.nodeIds.has("quest.s000"));
    assert.ok(highlight.nodeIds.has("quest.s046"));
    assert.ok(!highlight.nodeIds.has("quest.s047"));
  });
});

test("TB back-edge leaves the source bottom, passes right of both nodes and enters the target top", () => {
  // Dialogue drill (TB): source below target, handles at bottom/top centres.
  const { path, labelX } = studioBackEdgePath({ sourceX: 300, sourceY: 400, targetX: 200, targetY: 100 }, 96, 18, "TB", 220);
  assert.equal(path, "M 300 400 V 418 H 428 V 82 H 200 V 100");
  assert.ok(labelX > 300 + 110, "the route stays clear of both node bodies");
  const lr = studioBackEdgePath({ sourceX: 300, sourceY: 100, targetX: 100, targetY: 100 }, 96);
  assert.equal(lr.path, "M 300 100 H 318 V 34 H 82 V 100 H 100", "LR route unchanged");
});

test("flag highlight maps a choice flag-set to its visible transition", () => {
  const highlight = ledgerHighlightForFlag(fixture, "beacon.inspected_bench");
  assert.deepEqual([...highlight.nodeIds], ["dlg.workshop#start"]);
  assert.equal(highlight.edgeIds.size, 1);
  const graph = buildDialogueGraph(fixture, ["dlg.workshop"], fixtureFindings);
  assert.ok(graph.edges.some(edge => highlight.edgeIds.has(edge.id) && edge.target === "dlg.lens#start"));
});

test("ledger highlights roll dialogue-node setters/readers up to the quests the quest web shows", () => {
  const quests = buildQuestGraph(fixture, fixtureFindings).nodes.map(node => node.id);
  const lit = (flag, kind, visible) => [...studioSceneHighlight(fixture, ledgerHighlightForFlag(fixture, flag), kind, visible)].sort();
  // inspected_bench is only set on dlg.workshop#start: the quest web lights quest.light_beacon (step dialogue dlg.workshop).
  assert.ok(!quests.includes("dlg.workshop#start"));
  assert.deepEqual(lit("beacon.inspected_bench", "quests", quests), ["quest.light_beacon"]);
  // has_oil is read by the quest itself and by the workshop choice.
  assert.deepEqual(lit("beacon.has_oil", "quests", quests), ["quest.light_beacon"]);
  // Inside the drill-in the raw node lights up.
  const workshop = buildDialogueGraph(fixture, ["dlg.workshop"], fixtureFindings).nodes.map(node => node.id);
  assert.deepEqual(lit("beacon.inspected_bench", "dialogue", workshop), ["dlg.workshop#start"]);
  // A flag nothing sets or reads, or no highlight at all, lights nothing.
  assert.deepEqual(lit("beacon.tide_level", "quests", quests), []);
  assert.equal(studioSceneHighlight(fixture, null, "quests", quests).size, 0);
});

test("desktop-only graph gate excludes phone widths and Android even on wide viewports", () => {
  assert.equal(studioGraphAllowed(1440, "Mozilla/5.0 X11"), true);
  assert.equal(studioGraphAllowed(390, "Mozilla/5.0 iPhone"), false);
  assert.equal(studioGraphAllowed(1440, "Mozilla/5.0 Linux; Android 16"), false);
});

test("Studio deep links preserve the current route and encode the selected node", () => {
  const link = new URL(studioDeepLink("https://example.test/work?demo=1#card", "squad/a", "dlg.workshop#start"));
  assert.equal(link.pathname, "/work");
  assert.equal(link.searchParams.get("demo"), "1");
  assert.equal(link.searchParams.get("squad"), "squad/a");
  assert.equal(link.searchParams.get("ws"), "storybook");
  assert.equal(link.searchParams.get("node"), "dlg.workshop#start");
  assert.equal(link.hash, "#card");
});

test("Storybook query parsing accepts legacy and workspace links with legacy precedence", () => {
  assert.equal(storybookProjectFromSearch("?sb=legacy-project"), "legacy-project");
  assert.equal(storybookProjectFromSearch("?ws=storybook&squad=studio-project"), "studio-project");
  assert.equal(storybookProjectFromSearch("?sb=legacy-project&ws=storybook&squad=studio-project"), "legacy-project");
  assert.equal(storybookProjectFromSearch("?sb=&ws=storybook&squad=studio-project"), "studio-project");
  assert.equal(storybookProjectFromSearch("?ws=code&squad=studio-project"), null);
});

test("raw finding links open the takeover and close removes only Storybook state", () => {
  const raw = "https://example.test/cockpit?squad=pr22-sample&ws=storybook&node=dlg.workshop%23start&demo=1#top";
  assert.equal(storybookProjectFromSearch(new URL(raw).search), "pr22-sample");
  const withLegacy = storybookUrlWithProject(raw, "pr22-sample");
  assert.equal(storybookProjectFromSearch(new URL(withLegacy, "https://example.test").search), "pr22-sample");
  const closed = new URL(storybookUrlWithProject(new URL(withLegacy, "https://example.test").toString(), null), "https://example.test");
  assert.equal(closed.searchParams.get("squad"), "pr22-sample");
  assert.equal(closed.searchParams.get("demo"), "1");
  assert.equal(closed.searchParams.get("sb"), null);
  assert.equal(closed.searchParams.get("ws"), null);
  assert.equal(closed.searchParams.get("node"), null);
  assert.equal(storybookProjectFromSearch(closed.search), null);
  assert.equal(closed.hash, "#top");
});

test("shared Storybook URL helpers keep master's legacy ?storybook= and exclusive takeovers", () => {
  assert.equal(storybookProjectFromSearch("?storybook=old-link"), "old-link");
  assert.equal(storybookProjectFromSearch("?sb=new&storybook=old"), "new");
  const opened = new URL(storybookUrlWithProject("https://example.test/?dr=art&bp=plan&storybook=old&team=a", "game"), "https://example.test");
  assert.deepEqual([opened.searchParams.get("sb"), opened.searchParams.get("dr"), opened.searchParams.get("bp"), opened.searchParams.get("storybook")], ["game", null, null, null]);
  assert.equal(opened.searchParams.get("team"), "a");
  const closed = new URL(storybookUrlWithProject("https://example.test/?storybook=old&dr=art", null), "https://example.test");
  assert.equal(closed.searchParams.get("storybook"), null);
  assert.equal(closed.searchParams.get("dr"), "art", "closing Storybook leaves other stations alone");
});
