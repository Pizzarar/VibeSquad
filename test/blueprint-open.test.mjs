import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearBlueprintBackPending,
  isBlueprintBackPending,
  loadBlueprintSelection,
  markBlueprintBackNavigation,
  mergeWireframeScreens,
  openScreenTitle,
  resetBlueprintSelectionsForTest,
  resolveOpenScreen,
  saveBlueprintSelection,
} from "../src/blueprintOpen.ts";
import { nameScreens } from "../src/blueprintScreens.ts";

const stations = [
  { id: "try", label: "Try", hasBody: true },
  { id: "timeline", label: "Timeline", hasBody: true },
  { id: "storybook", label: "Storybook", hasBody: true },
  { id: "blueprint", label: "Blueprint", hasBody: true },
  { id: "darkroom", label: "Darkroom", hasBody: true },
  { id: "gallery", label: "Gallery", hasBody: true },
  { id: "wireframe", label: "Wireframe", hasBody: true },
  { id: "conference", label: "Conference", hasBody: true },
  { id: "release", label: "Release", hasBody: true },
  { id: "usage", label: "Usage", hasBody: true },
  { id: "playtest", label: "Playtest", hasBody: false },
  { id: "phone", label: "Phone play", hasBody: true },
  { id: "dials", label: "Dial Room", hasBody: false },
  { id: "sound", label: "Soundboard", hasBody: false },
  { id: "inbox", label: "Inbox", hasBody: true },
  { id: "squad", label: "Squad", hasBody: true },
];

const screen = (id, label, extra = {}) => ({ id, kind: "screen", label, ...extra });

test("VibeSquad's own built pages open directly in VibeSquad", () => {
  const realGraph = nameScreens({
    nodes: [
      screen("h", "BoringHome"),
      screen("d", "BoringDecisionDesk"),
      screen("r", "BoringReturnView"),
      screen("t", "ShellV2Timeline", { meta: { title: "Timeline" } }),
      screen("dr", "DarkroomStationView", { meta: { title: "Darkroom" } }),
      screen("conf", "SquadRooms", { meta: { title: "Conference" } }),
      screen("try", "ShellV2TryPanel", { meta: { title: "Try" } }),
      screen("bp", "BlueprintView", { meta: { title: "Blueprint" } }),
      screen("chat", "Timeline"),
      screen("feat", "FeatureDetailView"),
    ],
  }).nodes;
  const byId = new Map(realGraph.map((n) => [n.id, n]));
  const res = (id, wf = []) => resolveOpenScreen({ projectId: "vibesquad", node: byId.get(id), stations, wireframeScreens: wf });

  assert.deepEqual(res("h"), { ok: true, target: { kind: "home", label: "Home" } });
  assert.deepEqual(res("d"), { ok: true, target: { kind: "decide", label: "Decide" } });
  assert.deepEqual(res("r"), { ok: true, target: { kind: "return", label: "While you were away" } });
  assert.deepEqual(res("t"), { ok: true, target: { kind: "station", stationId: "timeline", label: "Timeline" } });
  assert.deepEqual(res("dr"), { ok: true, target: { kind: "station", stationId: "darkroom", label: "Darkroom" } });
  assert.deepEqual(res("conf"), { ok: true, target: { kind: "station", stationId: "conference", label: "Conference" } });
  assert.deepEqual(res("try"), { ok: true, target: { kind: "station", stationId: "try", label: "Try" } });
  assert.deepEqual(res("bp"), { ok: false, reason: "Already open" });
  // Timeline.tsx is renamed to "Chat" and must not falsely open the Timeline station.
  assert.deepEqual(res("chat"), { ok: false, reason: "No preview yet" });
  assert.deepEqual(res("feat"), { ok: false, reason: "No preview yet" });
  assert.equal(openScreenTitle(res("dr").target), "Open Darkroom");
});

test("unbuilt VibeSquad stations say Not built yet unless Wireframe can show them", () => {
  const playtest = screen("playtest", "Playtest");
  assert.deepEqual(
    resolveOpenScreen({ projectId: "vibesquad", node: playtest, stations, wireframeScreens: [] }),
    { ok: false, reason: "Not built yet" },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "vibesquad", node: playtest, stations, wireframeScreens: [{ screenId: "playtest", name: "Playtest" }] }),
    { ok: true, target: { kind: "wireframe", screenId: "playtest", label: "Playtest" } },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "vibesquad", node: screen("dials", "Dial Room"), stations, wireframeScreens: [] }),
    { ok: false, reason: "Not built yet" },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "vibesquad", node: screen("sound", "Soundboard"), stations, wireframeScreens: [] }),
    { ok: false, reason: "Not built yet" },
  );
});

test("other projects only open in Wireframe when Wireframe has that screen", () => {
  const wf = [
    { screenId: "main-menu", name: "Main Menu" },
    { screenId: "shop", name: "Shop" },
    { screenId: "audio-settings" },
  ];
  assert.deepEqual(
    resolveOpenScreen({ projectId: "my-game", node: screen("s1", "MainMenuScreen"), stations, wireframeScreens: wf }),
    { ok: true, target: { kind: "wireframe", screenId: "main-menu", label: "Main Menu" } },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "my-game", node: screen("s2", "Store", { route: "/shop" }), stations, wireframeScreens: wf }),
    { ok: true, target: { kind: "wireframe", screenId: "shop", label: "Shop" } },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "my-game", node: screen("s3", "AudioSettingsView"), stations, wireframeScreens: wf }),
    { ok: true, target: { kind: "wireframe", screenId: "audio-settings", label: "audio-settings" } },
  );
  assert.equal(openScreenTitle({ kind: "wireframe", screenId: "shop", label: "Shop" }), "Open Shop in Wireframe");
  // Even a screen named "Home" or "Settings" in another project does not open VibeSquad pages or uncaptured samples.
  assert.deepEqual(
    resolveOpenScreen({ projectId: "my-game", node: screen("home", "Home"), stations, wireframeScreens: wf }),
    { ok: false, reason: "No preview yet" },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "my-game", node: screen("settings", "Settings"), stations, wireframeScreens: wf }),
    { ok: false, reason: "No preview yet" },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "my-game", node: screen("settings", "Settings"), stations, wireframeScreens: wf, wireframeLoading: true }),
    { ok: false, reason: "Checking…" },
  );
  assert.deepEqual(
    resolveOpenScreen({ projectId: "my-game", node: { id: "btn", kind: "control", label: "Play" }, stations, wireframeScreens: wf }),
    { ok: false, reason: "Only screens can be opened" },
  );
});

test("source file fallback opens .tscn, .gd, .tsx, .jsx, .ts, .js, and .mjs at the right line while rejecting unsafe or unsupported files", () => {
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-game",
      node: screen("menu", "MainMenu", { file: "scenes/MainMenu.tscn", line: 12 }),
      stations,
      wireframeScreens: [],
    }),
    { ok: true, target: { kind: "file", path: "scenes/MainMenu.tscn", line: 12, label: "Main Menu" } },
  );
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-game",
      node: screen("hud", "HudScript", { file: "scripts/Hud.gd", line: 4 }),
      stations,
      wireframeScreens: [],
    }),
    { ok: true, target: { kind: "file", path: "scripts/Hud.gd", line: 4, label: "Hud Script" } },
  );
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "vibesquad",
      node: screen("feat", "FeatureDetailView", { file: "src/FeatureDetailView.tsx", line: 42 }),
      stations,
      wireframeScreens: [],
    }),
    { ok: true, target: { kind: "file", path: "src/FeatureDetailView.tsx", line: 42, label: "Feature Detail" } },
  );
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-app",
      node: screen("legacy", "LegacyPage", { file: "src/LegacyPage.jsx", line: 0 }),
      stations,
      wireframeScreens: [],
    }),
    { ok: true, target: { kind: "file", path: "src/LegacyPage.jsx", line: 1, label: "Legacy Page" } },
  );
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-app",
      node: screen("router", "AppRouter", { file: "src/appRouter.ts", line: 15 }),
      stations,
      wireframeScreens: [],
    }),
    { ok: true, target: { kind: "file", path: "src/appRouter.ts", line: 15, label: "App Router" } },
  );
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-app",
      node: screen("plain", "PlainPage", { file: "src/plainPage.js", line: 8 }),
      stations,
      wireframeScreens: [],
    }),
    { ok: true, target: { kind: "file", path: "src/plainPage.js", line: 8, label: "Plain Page" } },
  );
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-app",
      node: screen("mod", "ModuleView", { file: "server/moduleView.mjs", line: 22 }),
      stations,
      wireframeScreens: [],
    }),
    { ok: true, target: { kind: "file", path: "server/moduleView.mjs", line: 22, label: "Module" } },
  );
  assert.equal(openScreenTitle({ kind: "file", path: "scenes/MainMenu.tscn", line: 12, label: "MainMenu" }), "Open scenes/MainMenu.tscn:12");

  // Wireframe still wins over source file when present.
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-game",
      node: screen("shop", "Shop", { file: "scenes/Shop.tscn", line: 7 }),
      stations,
      wireframeScreens: [{ screenId: "shop", name: "Shop" }],
    }),
    { ok: true, target: { kind: "wireframe", screenId: "shop", label: "Shop" } },
  );

  // Unsafe paths and non-source extensions are rejected.
  for (const file of ["../outside.tsx", "/abs/Screen.gd", "C:\\win\\Screen.tsx", "src/banner.png", "src/data.json"]) {
    assert.deepEqual(
      resolveOpenScreen({
        projectId: "my-game",
        node: screen("bad", "Bad", { file, line: 3 }),
        stations,
        wireframeScreens: [],
      }),
      { ok: false, reason: "No preview yet" },
    );
  }
});

test("mergeWireframeScreens deduplicates, keeps names, and ignores invalid ids", () => {
  assert.deepEqual(
    mergeWireframeScreens(
      [{ screenId: "shop" }, { screenId: "BAD ID!" }],
      [{ screenId: "shop", name: "Shop" }, { screenId: "lobby", name: "Lobby" }],
    ),
    [{ screenId: "shop", name: "Shop" }, { screenId: "lobby", name: "Lobby" }],
  );
});

test("selection persistence saves, restores, and clears per project", () => {
  resetBlueprintSelectionsForTest();
  assert.equal(loadBlueprintSelection("vibesquad"), null);
  saveBlueprintSelection("vibesquad", "darkroom");
  saveBlueprintSelection("other", "shop");
  assert.equal(loadBlueprintSelection("vibesquad"), "darkroom");
  assert.equal(loadBlueprintSelection("other"), "shop");
  saveBlueprintSelection("vibesquad", null);
  assert.equal(loadBlueprintSelection("vibesquad"), null);
  assert.equal(loadBlueprintSelection("other"), "shop");
  resetBlueprintSelectionsForTest();
});

test("two Wireframe screens with the same short name resolve by exact screenId first", () => {
  const wf = mergeWireframeScreens([
    { screenId: "main-menu", name: "Menu" },
    { screenId: "pause-menu", name: "Menu" },
  ]);
  assert.equal(wf.length, 2, "mergeWireframeScreens keeps both distinct screenIds sharing a short name");
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-game",
      node: screen("pause-menu", "PauseMenu", { meta: { title: "Menu" } }),
      stations,
      wireframeScreens: wf,
    }),
    { ok: true, target: { kind: "wireframe", screenId: "pause-menu", label: "Menu" } },
  );
  assert.deepEqual(
    resolveOpenScreen({
      projectId: "my-game",
      node: screen("main-menu", "MainMenu", { meta: { title: "Menu" } }),
      stations,
      wireframeScreens: wf,
    }),
    { ok: true, target: { kind: "wireframe", screenId: "main-menu", label: "Menu" } },
  );
});

test("blueprint Back pending flag only matches the Back target URL and clears cleanly", () => {
  const prevWindow = globalThis.window;
  const href = "http://localhost/?team=vibesquad&agent=station%3Ablueprint";
  const listeners = new Map();
  globalThis.window = {
    location: { href },
    addEventListener(name, fn) { listeners.set(name, fn); },
  };
  try {
    resetBlueprintSelectionsForTest();
    assert.equal(isBlueprintBackPending(), false);
    markBlueprintBackNavigation(href);
    assert.equal(isBlueprintBackPending(), true);
    globalThis.window.location.href = "http://localhost/?view=home";
    assert.equal(isBlueprintBackPending(), false);
    globalThis.window.location.href = href;
    assert.equal(isBlueprintBackPending(), true);
    clearBlueprintBackPending();
    assert.equal(isBlueprintBackPending(), false);
  } finally {
    globalThis.window = prevWindow;
  }
});
