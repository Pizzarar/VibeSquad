import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { MAX_DEPTH, MAX_FILES, scanBlueprint } from "../server/blueprint/scanner.mjs";
import { scanGodot } from "../server/blueprint/adapters/godot.mjs";
import { scanReact } from "../server/blueprint/adapters/react.mjs";
import { validateGraph } from "../server/blueprint/schema.mjs";

function fixture(t) {
  const root = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "blueprint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    put(file, content) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    },
  };
}

test("React finds screens, static navigation, systems, unwired controls and duplicates", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", [
    'import Detail from "./DetailView";',
    'import { useStore } from "./store";',
    'import { Routed as Settings } from "./Settings";',
    'export default function App() {',
    '  const noop = () => undefined;',
    '  return <><Route path="/" element={<Detail />} />',
    '    <Route path="/settings" element={<Settings />} />',
    '    <Route path="/settings/" element={<Settings />} />',
    '    <Link to="/settings">Settings</Link>',
    '    <button onClick={() => setTab("detail")}>Detail</button>',
    '    <button onClick={() => { /* TODO */ }}>Empty</button>',
    '    <button onClick={noop}>No-op</button>',
    '    <button>Unwired</button>',
    '    <button onClick={() => navigate("/settings")}>Go</button>',
    '    <form action="/save"><button type="submit">Submit</button></form></>;',
    '}',
  ].join("\n"));
  put("src/DetailView.tsx", 'export default function DetailView() { return <main />; }');
  put("src/Settings.tsx", 'export function Routed() { return <main />; }');
  put("src/LostPage.tsx", 'export const LostPage = () => <main />;');
  put("src/other/LostPage.tsx", 'export const LostPage = () => <main />;');
  put("src/store.ts", 'export const useStore = () => ({});');
  put("src/routes.tsx", 'import Detail from "./DetailView";\nexport const routes = [{ path: "/other", element: <Detail /> }];');
  const graph = scanBlueprint(root, { now: 100 });
  assert.equal(validateGraph(graph), graph);
  assert.deepEqual(graph.adapters, ["react"]);
  const byLabel = (label) => graph.nodes.find((node) => node.label === label && !node.meta?.routeDeclaration);
  assert.equal(byLabel("DetailView").status, "ok");
  assert.equal(byLabel("store").kind, "system");
  assert.equal(byLabel("Unwired").line, 13);
  assert.deepEqual(graph.issues.filter(({ kind }) => kind === "unwired-control").map(({ label }) => label).sort(),
    ["Empty", "No-op", "Unwired"]);
  assert.equal(graph.summary.deadScreens, 3, JSON.stringify(graph.issues.filter(({ kind }) => kind === "dead-screen").map(({ label }) => label)));
  assert.equal(graph.summary.duplicates, 4);
  const detailButton = graph.nodes.find(({ kind, label }) => kind === "control" && label === "Detail");
  assert.ok(graph.edges.some(({ from, to, kind }) => from === detailButton.id && to === byLabel("DetailView").id && kind === "state"));
  assert.ok(graph.edges.some(({ from, kind }) => from === byLabel("Go").id && kind === "nav"));
  assert.ok(graph.nodes.some(({ route }) => route === "/other"));
  assert.deepEqual(scanBlueprint(root, { refresh: true, now: 100 }), graph);
  assert.throws(() => validateGraph({ ...graph, summary: {} }), /summary/);
});

test("React treats named fragments as destinations and an empty fragment as a placeholder", (t) => {
  const { root, put } = fixture(t);
  put("App.tsx", 'export const App = () => <><a href="#details">Details</a><a href="#">Placeholder</a><section id="details" /></>;');
  const graph = scanBlueprint(root);
  assert.equal(graph.nodes.find(({ label }) => label === "Details")?.status, "ok");
  assert.deepEqual(graph.issues.filter(({ kind }) => kind === "unwired-control").map(({ label }) => label), ["Placeholder"]);
});

test("React resolves nested JSX and object route paths and entry renders", (t) => {
  const { root, put } = fixture(t);
  put("src/main.tsx", 'import { Shell } from "./Shell"; render(<Shell />);');
  put("src/Shell.tsx", [
    'import { Home } from "./Home";',
    'export const Shell = () => <Routes><Route path="/account" element={<Home />}>',
    '  <Route index element={<Home />} /><Route path="prefs" element={<Home />} />',
    '</Route><Link to="/account/prefs">Preferences</Link></Routes>;',
  ].join("\n"));
  put("src/Home.tsx", 'export const Home = () => <main />;');
  put("src/router.tsx", [
    'import { Home } from "./Home";',
    'export const routes = [{ path: "/shop", children: [{ path: "cart", Component: Home }] }];',
  ].join("\n"));
  const graph = scanBlueprint(root);
  const node = graph.nodes.find(({ route }) => route === "/account/prefs");
  const button = graph.nodes.find(({ label }) => label === "Preferences");
  assert.ok(graph.edges.some(({ from, to }) => from === button.id && to === node.id));
  assert.ok(graph.nodes.some(({ route }) => route === "/shop/cart"));
  assert.equal(graph.nodes.find(({ label }) => label === "Shell").status, "ok");
  assert.equal(graph.summary.duplicates, 0);
});

for (const comparator of ["areEqual", "() => true"]) {
  test(`React recognizes a memo default export with comparator ${comparator}`, (t) => {
    const { root, put } = fixture(t);
    put("src/Timeline.tsx", [
      'function DiffView() { return <button>Diff control</button>; }',
      'function Timeline() { return <DiffView />; }',
      'const areEqual = () => true;',
      `export default memo(Timeline, ${comparator});`,
    ].join("\n"));

    const screens = scanBlueprint(root).nodes.filter(({ kind }) => kind === "screen");
    assert.deepEqual(screens.map(({ label }) => label), ["Timeline"]);
  });
}

test("Godot reads scenes, attached scripts, connections, instantiation, UID entry and autoloads", (t) => {
  const { root, put } = fixture(t);
  put("project.godot", '[application]\nrun/main_scene="uid://main"\n[autoload]\nShared="*res://main.gd"\nCopy="*res://main.gd"');
  put("main.tscn", [
    '[gd_scene load_steps=3 format=3 uid="uid://main"]',
    '[ext_resource type="Script" path="res://main.gd" id="1"]',
    '[ext_resource type="PackedScene" path="res://Child.tscn" id="2"]',
    '[node name="Main" type="Control"]',
    'script = ExtResource("1")',
    '[node name="Static" type="Button" parent="."]',
    '[node name="ViaScript" type="TextureButton" parent="."]',
    '[node name="Legacy" type="CheckButton" parent="."]',
    '[node name="Idle" type="LinkButton" parent="."]',
    '[node name="Child" parent="." instance=ExtResource("2")]',
    '[connection signal="pressed" from="Static" to="." method="_open"]',
  ].join("\n"));
  put("main.gd", [
    'extends Control',
    'const PACKED = preload("res://Packed.tscn")',
    '@onready var legacy = $Legacy',
    'func _ready():',
    '    $ViaScript.pressed.connect(_open)',
    '    legacy.connect("pressed", Callable(self, "_open"))',
    '    add_child(PACKED.instantiate())',
    'func _open():',
    '    get_tree().change_scene_to_file("res://Next.tscn")',
    '    get_tree().change_scene_to_packed(load("res://Other.tscn"))',
    '    # get_tree().change_scene_to_file("res://Lost.tscn")',
  ].join("\n"));
  for (const file of ["Child", "Packed", "Next", "Other", "Lost", "a/Repeated", "b/Repeated"]) {
    put(file + ".tscn", "[gd_scene format=3]");
  }
  const graph = scanBlueprint(root, { now: 100 });
  assert.deepEqual(graph.adapters, ["godot"]);
  assert.equal(graph.summary.deadScreens, 3, JSON.stringify(graph.issues.filter(({ kind }) => kind === "dead-screen").map(({ label }) => label)));
  assert.equal(graph.summary.duplicates, 4);
  assert.deepEqual(graph.issues.filter(({ kind }) => kind === "unwired-control").map(({ label }) => label), ["Idle"]);
  assert.deepEqual(graph.edges.filter(({ kind }) => kind === "signal").map(({ line }) => line).sort((a, b) => a - b), [5, 6, 11]);
  assert.ok(graph.edges.some(({ line, label }) => line === 7 && label === "instantiate"));
  assert.deepEqual(scanBlueprint(root, { refresh: true, now: 100 }), graph);
});

test("Godot suppresses unwired findings when truncation skips a connecting script", (t) => {
  const { root, put } = fixture(t);
  put("a.tscn", [
    '[gd_scene format=3]',
    '[ext_resource type="Script" path="res://z.gd" id="1"]',
    '[node name="Main" type="Control"]',
    'script = ExtResource("1")',
    '[node name="Buy" type="Button" parent="."]',
    '[node name="Static" type="Button" parent="."]',
    '[connection signal="pressed" from="Static" to="." method="_buy"]',
  ].join("\n"));
  put("z.gd", "extends Control\nfunc _ready():\n    $Buy.pressed.connect(_buy)\nfunc _buy():\n    pass");
  const truncated = scanBlueprint(root, { maxFiles: 1 });
  assert.equal(truncated.truncated, true);
  assert.deepEqual(truncated.truncationReasons, ["File cap hit (limit: 1)."]);
  assert.ok(truncated.nodes.some(({ label }) => label === "Buy"));
  assert.ok(truncated.nodes.every(({ file }) => file !== "z.gd"));
  assert.deepEqual(truncated.issues, []);
  const signals = (graph) => graph.edges.filter(({ kind }) => kind === "signal").map(({ label }) => label);
  assert.deepEqual(signals(truncated), ["pressed → _buy"]);
  assert.deepEqual(signals(scanBlueprint(root)), ["pressed → _buy", "pressed → _buy"]);
});

test("Godot reports missing scene and script handlers without adding signal edges", (t) => {
  const { root, put } = fixture(t);
  put("Main.tscn", [
    '[gd_scene format=3]',
    '[ext_resource type="Script" path="res://Main.gd" id="1"]',
    '[node name="Main" type="Control"]',
    'script = ExtResource("1")',
    '[node name="Static" type="Button" parent="."]',
    '[node name="ViaScript" type="Button" parent="."]',
    '[node name="Close" type="Button" parent="."]',
    '[connection signal="pressed" from="Static" to="." method="_missing"]',
    '[connection signal="pressed" from="Close" to="." method="hide"]',
  ].join("\n"));
  put("Main.gd", 'extends Control\nfunc _ready():\n    $ViaScript.pressed.connect(Callable(self, "_missing"))');
  const graph = scanBlueprint(root);
  const unwired = graph.issues.filter(({ kind }) => kind === "unwired-control");
  assert.deepEqual(unwired.map(({ label, message }) => [label, message]), [
    ["Static", 'Missing handler "_missing"'],
    ["ViaScript", 'Missing handler "_missing"'],
  ]);
  assert.deepEqual(graph.edges.filter(({ kind }) => kind === "signal").map(({ label }) => label), ["pressed → hide"]);
});

test("Godot accepts only native handlers on scriptless scene targets", (t) => {
  const { root, put } = fixture(t);
  put("Main.tscn", [
    '[gd_scene format=3]',
    '[node name="Main" type="Control"]',
    '[node name="Broken" type="Button" parent="."]',
    '[node name="Close" type="Button" parent="."]',
    '[connection signal="pressed" from="Broken" to="." method="_missing"]',
    '[connection signal="pressed" from="Close" to="." method="queue_free"]',
  ].join("\n"));

  const graph = scanBlueprint(root);
  const unwired = graph.issues.filter(({ kind }) => kind === "unwired-control");
  assert.deepEqual(unwired.map(({ label, message }) => [label, message]), [
    ["Broken", 'Missing handler "_missing"'],
  ]);
  assert.deepEqual(graph.edges.filter(({ kind }) => kind === "signal").map(({ label }) => label), [
    "pressed → queue_free",
  ]);
});

test("walk limits and cache options preserve bounded results and support refresh and expiration", (t) => {
  const { root, put } = fixture(t);
  put("App.tsx", "export function App() { return <main />; }");
  put("a/OtherView.tsx", "export const OtherView = () => <main />;");
  put("node_modules/HiddenView.tsx", "export const HiddenView = () => <main />;");
  for (const options of [{ maxFiles: 1 }, { maxDepth: 0 }, { maxVisits: 1 }, { maxFileBytes: 1 }]) {
    const graph = scanBlueprint(root, { ...options, now: 100 });
    assert.equal(graph.truncated, true);
    assert.equal(graph.cached, false);
  }
  const first = scanBlueprint(root, { now: 100 });
  assert.equal(first.limits.maxFiles, MAX_FILES);
  assert.equal(first.limits.maxDepth, MAX_DEPTH);
  assert.equal(first.summary.screens, 2);
  put("NewScreen.tsx", "export const NewScreen = () => <main />;");
  assert.deepEqual(scanBlueprint(root, { now: 101 }), { ...first, cached: true });
  assert.equal(scanBlueprint(root, { now: 102, refresh: true }).summary.screens, 3);
  assert.equal(scanBlueprint(root, { now: 30_102 }).cached, false);
});

test("scanner skips external and internal file and directory links", (t) => {
  const { root, put } = fixture(t);
  const outside = fixture(t);
  outside.put("ExternalPage.tsx", "export const ExternalPage = () => <main />;");
  put("App.tsx", "export function App() { return <main />; }");
  symlinkSync(outside.root, join(root, "directory"), "junction");
  symlinkSync(join(outside.root, "ExternalPage.tsx"), join(root, "ExternalPage.tsx"), "file");
  symlinkSync(join(root, "App.tsx"), join(root, "InternalPage.tsx"), "file");
  assert.deepEqual(scanBlueprint(root).nodes.map(({ file }) => file), ["App.tsx"]);
  assert.throws(() => scanBlueprint(join(root, "directory")), /Invalid Blueprint root/);
});

test("React diagnoses only real unwired JSX controls and uses their enclosing component", (t) => {
  const { root, put } = fixture(t);
  put("src/Timeline.tsx", [
    'function DiffView() { return <button>Diff control</button>; }',
    'export function Timeline() {',
    '  const [tab] = useState<Tab>("home");',
    '  const ref = useRef<Link>(null);',
    '  const index = new Map<string, Button>();',
    '  const nested = new Map<string, Map<Link, Button>>();',
    '  const generic = <Link,>(value: Link) => value;',
    '  return <><DiffView /><CopyMsgButton title="Custom" /><div role="button">Custom role</div>',
    '    <form onSubmit={save}><section>',
    '      <button>Default submit</button>',
    '      <input type="submit" aria-label="Explicit submit" />',
    '      <button type="button">Explicit button</button>',
    '    </section></form>',
    '    <button>Outside form</button>',
    '    <form onSubmit={() => {}}><button>No-op form</button></form>',
    '    <button title="Forwarded" {...props} />',
    '    <NavLink title="Forwarded router link" {...rest} />',
    '    <Link to="/settings">Working router link</Link>',
    '    <NavLink>Missing router target</NavLink>',
    '    <input type="button" aria-label="Unwired input" />',
    '    <input type="text" aria-label="Text input" />',
    '    <a href="#">Placeholder</a></>;',
    '}',
    'export const Toolbar = () => <button>Toolbar control</button>;',
  ].join("\n"));
  const graph = scanBlueprint(root);
  const controls = graph.nodes.filter(({ kind }) => kind === "control");
  assert.deepEqual(controls.map(({ label }) => label).sort(), [
    "Default submit", "Diff control", "Explicit button", "Explicit submit", "Forwarded", "Forwarded router link",
    "Missing router target", "No-op form", "Outside form", "Placeholder", "Toolbar control",
    "Unwired input", "Working router link",
  ]);
  assert.deepEqual(graph.issues.filter(({ kind }) => kind === "unwired-control").map(({ label }) => label).sort(), [
    "Diff control", "Explicit button", "Missing router target", "No-op form", "Outside form", "Placeholder", "Toolbar control", "Unwired input",
  ]);
  for (const control of controls) {
    const owner = graph.nodes.find(({ id }) => id === control.parentId);
    assert.equal(owner?.label, "Timeline", control.label);
  }
});

test("React validates explicit submit controls and recognizes form actions", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", [
    'export const App = () => <>',
    '  <form action="/save"><button>Default action</button></form>',
    '  <button type="submit">Outside submit</button>',
    '  <form onSubmit={() => {}}><input type="submit" aria-label="No-op submit" /></form>',
    '  <form action=" "><button type="submit">Empty action</button></form>',
    '  <button type="submit" formAction="/save">Control action</button>',
    '  <input type="submit" onClick={save} aria-label="Clicked submit" />',
    '  <button type="button" aria-haspopup="menu">More actions</button>',
    '</>;',
  ].join("\n"));
  const graph = scanBlueprint(root);
  assert.deepEqual(graph.issues.filter(({ kind }) => kind === "unwired-control").map(({ label }) => label).sort(),
    ["Empty action", "No-op submit", "Outside submit"]);
});

test("React links with href navigate to the route when to is absent", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", [
    'export const App = () => <>',
    '  <Route path="/settings" element={<Settings />} />',
    '  <Link href="/settings">Settings link</Link>',
    '  <NavLink to={null} href="/settings">Settings nav link</NavLink>',
    '</>;',
    'function Settings() { return <main />; }',
  ].join("\n"));
  const graph = scanBlueprint(root);
  const route = graph.nodes.find(({ route }) => route === "/settings");
  for (const label of ["Settings link", "Settings nav link"]) {
    const link = graph.nodes.find((node) => node.label === label);
    assert.equal(link.status, "ok");
    assert.ok(graph.edges.some(({ from, to, kind }) => from === link.id && to === route.id && kind === "nav"));
  }
});

test("React rolls private helpers into their primary screen without duplicate issues", (t) => {
  const { root, put } = fixture(t);
  put("src/Timeline.tsx", [
    'function DiffView() { return <Row />; }',
    'function Row() { return <button>Timeline row</button>; }',
    'export function Timeline() { return <><DiffView /><button>Timeline control</button></>; }',
  ].join("\n"));
  put("src/HistoryView.tsx", [
    'function Row() { return <button>History row</button>; }',
    'export function HistoryView() { return <Row />; }',
  ].join("\n"));
  const graph = scanBlueprint(root);
  const screens = graph.nodes.filter(({ kind }) => kind === "screen");
  assert.deepEqual(screens.map(({ label }) => label).sort(), ["HistoryView", "Timeline"]);
  assert.equal(graph.summary.duplicates, 0);
  for (const [label, owner] of [["Timeline row", "Timeline"], ["History row", "HistoryView"]]) {
    assert.equal(graph.nodes.find((node) => node.label === label)?.parentId, screens.find((node) => node.label === owner).id);
  }
});

test("React recognizes components exported by identifier and keeps private helpers off the screen list", (t) => {
  const { root, put } = fixture(t);
  for (const [name, exports, file = name] of [
    ["Timeline", "export default Timeline;"],
    ["History", "export { History };"],
    ["Changes", "export { DiffView as RemoteDiff } from './remote';\nexport { type DiffView, Changes as ChangesScreen };"],
    ["Activity", "export default React.memo(Activity);", "Feed"],
    ["Updates", "export default memo(Updates);"],
    ["Events", "export default forwardRef(Events)\nexport type Props = {};"],
  ]) {
    put(`src/${file}.tsx`, [
      'function DiffView() { return <button>Diff control</button>; }',
      `function ${name}() { return <DiffView />; }`,
      exports,
    ].join("\n"));
  }
  const graph = scanBlueprint(root);
  const screens = graph.nodes.filter(({ kind }) => kind === "screen");
  assert.deepEqual(screens.map(({ label }) => label).sort(), ["Activity", "Changes", "Events", "History", "Timeline", "Updates"]);
  assert.equal(graph.summary.duplicates, 0);
});

test("React follows plain components and lookup tables between screens, and only calls unmentioned screens dead", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", 'import { Shell } from "./Shell";\nexport default function App() { return <Shell />; }');
  put("src/Shell.tsx", [
    'import { tabs } from "./tabs";',
    'import { HelpView } from "./HelpView";',
    'export function Shell() { const Body = tabs.map; return <><Body /><HelpView /></>; }',
  ].join("\n"));
  put("src/tabs.ts", 'import { MapView } from "./MapView";\nexport const tabs = { map: MapView };');
  put("src/MapView.tsx", "export function MapView() { return <p>Map</p>; }");
  put("src/HelpView.tsx", "export function HelpView() { return <p><button disabled>Later</button><button disabled={busy}>Lost</button></p>; }");
  put("src/LostView.tsx", "export function LostView() { return <p>Lost</p>; }\nexport { LostView as OldView };");
  put("src/UnusedView.tsx", "export function UnusedView() { return <p>Unused</p>; }");
  put("src/unused.ts", 'import { UnusedView } from "./UnusedView";');
  put("src/LostView.test.tsx", 'import { LostView } from "./LostView";\ntest("x", () => render(<LostView />));');
  put("test/FakeView.tsx", "export function FakeView() { return <p>Fake</p>; }");
  const graph = scanBlueprint(root);
  validateGraph(graph);
  const label = (id) => graph.nodes.find((node) => node.id === id).label;
  assert.deepEqual(graph.nodes.map((node) => node.label).sort(), ["App", "HelpView", "Later", "Lost", "LostView", "MapView", "UnusedView"]);
  assert.deepEqual(graph.issues.filter(({ kind }) => kind === "unwired-control").map((issue) => issue.label), ["Lost"]);
  assert.deepEqual(graph.edges.map((edge) => `${label(edge.from)}>${label(edge.to)}`).sort(), ["App>HelpView", "App>MapView"]);
  assert.deepEqual(graph.nodes.filter(({ status }) => status === "dead").map((node) => node.label).sort(), ["LostView", "UnusedView"]);
});

test("React reads past templates in templates, regular expressions and apostrophes", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", [
    'import { TryView } from "./TryView";',
    'import { MoreView } from "./MoreView";',
    'export default function App({ cap, open }) {',
    '  const quotes = open.replace(/["\'`]/g, "");',
    '  return <><p>Don\'t stop</p>',
    '    <b title={`spent${cap == null ? "" : `, of a ${format({ cap })} limit`}`}>{quotes}</b>',
    '    {open && <TryView />}<MoreView label="two',
    '      lines" /></>;',
    '}',
  ].join("\n"));
  put("src/TryView.tsx", "export function TryView() { return <p>Try</p>; }");
  put("src/MoreView.tsx", "export function MoreView() { return <p>More</p>; }");
  const graph = scanBlueprint(root);
  const label = (id) => graph.nodes.find((node) => node.id === id).label;
  assert.deepEqual(graph.edges.map((edge) => `${label(edge.from)}>${label(edge.to)}`).sort(), ["App>MoreView", "App>TryView"]);
  assert.equal(graph.summary.deadScreens, 0);
});

test("A screen mentioned where the scan cannot follow is unsure, not a dead end", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", 'const Lazy = lazy(() => import("./LazyView"));\nexport default function App() { return <Lazy />; }');
  put("src/LazyView.tsx", "export default function LazyView() { return <p>Lazy</p>; }");
  put("src/LostView.tsx", "export function LostView() { return <p>Lost</p>; }");
  put("src/broken.ts", "// LostView was here\nconst open = { ready: true };");
  const graph = scanBlueprint(root);
  validateGraph(graph);
  const node = (name) => graph.nodes.find((item) => item.label === name);
  assert.equal(node("LazyView").status, "ok");
  assert.equal(node("LazyView").meta?.unsure, true);
  assert.equal(node("LostView").status, "dead");
  assert.equal(graph.summary.deadScreens, 1);
});

test("Test scenes, tooling, samples and demos are left out, and do not make the map partial", (t) => {
  const { root, put } = fixture(t);
  put("project.godot", '[application]\nrun/main_scene="res://scenes/title.tscn"\n');
  put("scenes/title.tscn", '[gd_scene format=3]\n[node name="Title" type="Control"]\n');
  put("scenes/smoke_playthrough.tscn", '[gd_scene format=3]\n[node name="Smoke" type="Node"]\n');
  put("scenes/contest.tscn", '[gd_scene format=3]\n[node name="Contest" type="Node"]\n');
  put("tools/eyeball_tour.tscn", '[gd_scene format=3]\n[node name="Tour" type="Node"]\n');
  put("tools/headless_tests.gd", "#".repeat(1024 * 1024 + 1));
  put("game/sample/main.tscn", '[gd_scene format=3]\n[node name="Sample" type="Node"]\n');
  put("tools/PanelView.tsx", "export function PanelView() { return <p>Panel</p>; }");
  put("src/demo.tsx", "export function DemoView() { return <p>Demo</p>; }");
  const graph = scanBlueprint(root);
  assert.equal(graph.truncated, false);
  assert.deepEqual(graph.nodes.filter(({ kind }) => kind === "screen").map(({ label }) => label).sort(), ["PanelView", "contest", "title"]);
});

test("React takes a screen's name from the tab table that opens it, and links it to the page that loads the table", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", 'import { Strip } from "./Strip";\nexport default function App() { return <Strip />; }');
  put("src/Strip.tsx", 'import "./tabs/all";\nexport function Strip() { return <nav>{getTabs()}</nav>; }');
  put("src/tabs/all.ts", 'import { usageTab } from "./usage";\nimport { mapTab } from "./map";\n[usageTab, mapTab].forEach(registerTab);');
  put("src/tabs/usage.ts", 'import { Spend } from "../Spend";\nexport const usageTab = { id: "usage", label: "Usage", Body: ({ project }) => createElement(Spend, { project }) };');
  put("src/tabs/map.ts", 'import { MapView } from "../MapView";\nexport const mapTab = { id: "map", label: "City map", Body({ project }) { const view = useIt(project); return createElement(MapView, { view }); } };');
  put("src/Spend.tsx", "export function Spend() { return <p>Spend</p>; }");
  put("src/MapView.tsx", "export function MapView() { return <p>Map</p>; }");
  put("src/RootErrorBoundary.tsx", "export class RootErrorBoundary extends Component { render() { return <p />; } }");
  const graph = scanBlueprint(root);
  validateGraph(graph);
  const label = (id) => graph.nodes.find((node) => node.id === id).label;
  assert.deepEqual(graph.nodes.filter(({ kind }) => kind === "screen").map((node) => [node.label, node.meta?.title]).sort(),
    [["App", undefined], ["MapView", "City map"], ["Spend", "Usage"]]);
  assert.deepEqual(graph.edges.map((edge) => `${label(edge.from)}>${label(edge.to)}`).sort(), ["App>MapView", "App>Spend"]);
});

test("Buttons that open a popover are connected", (t) => {
  const { root, put } = fixture(t);
  put("src/HomeView.tsx", 'export function HomeView() { return <p><button type="button" popoverTarget="more">More</button><button type="button">Lost</button></p>; }');
  assert.deepEqual(scanBlueprint(root).issues.filter(({ kind }) => kind === "unwired-control").map((issue) => issue.label), ["Lost"]);
});

test("Godot follows a menu table of scene paths, takes its names, and is unsure about scenes only named in code", (t) => {
  const { root, put } = fixture(t);
  const scene = (extra = "") => `[gd_scene format=3]\n${extra}`;
  put("project.godot", '[application]\nrun/main_scene="res://scenes/shell.tscn"\n');
  put("scenes/shell.tscn", scene('[ext_resource type="Script" path="res://scenes/shell.gd" id="1"]\n[node name="Shell" type="Control"]\nscript = ExtResource("1")\n'));
  put("scenes/shell.gd", [
    "const VIEWS = [",
    '\t{"id": "raids", "label": "Raids", "path": "res://scenes/raids_view.tscn"},',
    '\t{"label": "One", "a": "res://scenes/pair_a.tscn", "b": "res://scenes/pair_b.tscn"},',
    "]",
    'const BONUS = "bonus_room"',
    "var checks = { $Quiet: 1 }",
  ].join("\n"));
  put("scenes/raids_view.tscn", scene('[node name="Raids" type="Control"]\n'));
  for (const name of ["pair_a", "pair_b", "bonus_room", "lost_room"]) put(`scenes/${name}.tscn`, scene(`[node name="X" type="Control"]\n`));
  const graph = scanBlueprint(root);
  validateGraph(graph);
  const node = (name) => graph.nodes.find((item) => item.kind === "screen" && item.label === name);
  const into = (name) => graph.edges.filter(({ to }) => to === node(name).id).length;
  assert.equal(node("raids_view").meta.title, "Raids");
  assert.equal(node("pair_a").meta?.title, undefined);
  assert.deepEqual(["raids_view", "pair_a", "pair_b", "bonus_room"].map(into), [1, 1, 1, 0]);
  assert.equal(node("bonus_room").meta?.unsure, true);
  assert.deepEqual(graph.issues.filter(({ kind }) => kind === "dead-screen").map((issue) => issue.label), ["lost_room"]);
});

test("React reads a full-size file of openings that never close in one pass", () => {
  const size = 1024 * 1024;
  for (const shape of ["/[", "/", "=/a", "/[/\\", "`${", '"', "'", '\\"', "='", '="\\', "/*", "`${/[", "`${/*", '`${\\"', "<a>", "let a ", "function a "]) {
    const source = shape.repeat(Math.floor(size / shape.length));
    const start = performance.now();
    scanReact(new Map([["src/App.tsx", source]]), false);
    const took = performance.now() - start;
    assert.ok(took < 5000, JSON.stringify(shape) + " took " + Math.round(took) + " ms");
  }
});

test("React reads a full-size file of tab tables nested in each other in one pass", () => {
  // Small first: slow code fails here in seconds instead of holding the suite for minutes.
  for (const [size, limit] of [[128 * 1024, 1500], [1024 * 1024, 8000]]) {
    for (const [open, close] of [
      ['{title:"x",body:', "}"], ['{id:"x",label:"x",Body:', "}"], ['{label:"x",Body:', ',id:"x"}'], ['{id:"x",label:"x",Body:[', "]}"],
      ['{id:"x",label:"x",Body(){return ', "}}"], ["{id(){return ", "}}"], ['{id:"x",label:"x",Body:[A,{id:"y",label:"y",Body:B},', "]}"],
    ]) {
      const depth = Math.floor(size / (open.length + close.length));
      const source = "const A = 1, B = 2;" + open.repeat(depth) + "A" + close.repeat(depth);
      const start = performance.now();
      scanReact(new Map([["src/App.tsx", source]]), false);
      const took = performance.now() - start;
      assert.ok(took < limit, open + " at " + size + " bytes took " + Math.round(took) + " ms");
    }
  }
});

test("React finds the screen of a tab whose body holds other components and tabs of its own", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", 'import { Row } from "ui";\nimport { UsageView } from "./UsageView";\nimport { SpendView } from "./SpendView";\nimport { Plain } from "./Plain";\n' +
    'const tabs = [\n  { id: "usage", label: "Usage", Body: () => <Row>' + "<Row />".repeat(300) + "<Plain /><UsageView /></Row> },\n" +
    '  { id: "money", label: "Money", tabs: [{ id: "spend", label: "Spend", Body: SpendView }] },\n  { id: "none", label: "None", Body: Row },\n];\n' +
    "export default function App() { return tabs; }");
  put("src/Plain.tsx", "export function Plain() { return <p>Plain</p>; }");
  put("src/UsageView.tsx", "export function UsageView() { return <p>Usage</p>; }");
  put("src/SpendView.tsx", "export function SpendView() { return <p>Spend</p>; }");
  assert.deepEqual(scanBlueprint(root).nodes.filter(({ kind }) => kind === "screen").map((node) => [node.label, node.meta?.title]).sort(),
    [["App", undefined], ["SpendView", "Spend"], ["UsageView", "Usage"]]);
});

test("React reads past comments and regular expressions inside a template", (t) => {
  for (const part of ["cap // use `here\n", "cap.replace(/`/g, '')", "cap.replace(/[}/`]/g, '')", 'cap === "\\"`"', "cap /* ` */"]) {
    const { root, put } = fixture(t);
    put("src/App.tsx", 'import { RealView } from "./RealView";\nexport default function App({ cap }) {\n  const a = `x ${' + part + '}`;\n  return <RealView />;\n}\nconst b = `later`;');
    put("src/RealView.tsx", "export function RealView() { return <p>Real</p>; }");
    const graph = scanBlueprint(root);
    assert.equal(graph.edges.length, 1, part);
    assert.equal(graph.nodes.find(({ label }) => label === "RealView").meta?.unsure, undefined, part);
  }
});

test("Godot keeps reporting a button its script only decorates, and is unsure about one it may reach another way", (t) => {
  const nodes = [["List", "VBoxContainer", "."], ["Save", "Button", "."], ["Broken", "Button", "List"]];
  const scan = (...script) => {
    const { root, put } = fixture(t);
    put("menu.tscn", '[gd_scene format=3]\n[ext_resource type="Script" path="res://menu.gd" id="1"]\n[node name="Menu" type="Control"]\nscript = ExtResource("1")\n' +
      nodes.map(([name, type, parent]) => `[node name="${name}" type="${type}" parent="${parent}"]\n`).join(""));
    put("menu.gd", script.join("\n"));
    const graph = scanBlueprint(root);
    validateGraph(graph);
    const state = (name) => graph.nodes.filter(({ label, kind }) => kind === "control" && label === name)
      .map(({ status, meta }) => status === "unwired" ? "unwired" : meta?.unsure ? "unsure" : "wired")[0];
    return [state("Save"), state("Broken")].join(" ");
  };
  const cases = [
    // Decoration and clean-up do not connect anything.
    [["func _ready():", '\t$Save.text = "Save"', "\t$Save.grab_focus()", '\t($Save as Button).text = tr("Save")'], "unwired unwired"],
    [["@onready var save: Button = $Save", "func _ready():", "\tif save:", "\t\tsave.disabled = true"], "unwired unwired"],
    [["func _ready():", "\tfor c in $List.get_children():", "\t\tc.queue_free()"], "unwired unwired"],
    [["# Save and Broken come later", "func Save():", "\tpass", "func _ready():", "\tprint($List.get_children().size())"], "unwired unwired"],
    [["func _ready():", "\t$Other/Save.pressed.connect(go)"], "unwired unwired"],
    // The script may reach these; the scan cannot follow how.
    [["func _ready():", "\tfor b: Button in [$Save]:", "\t\tb.pressed.connect(go)"], "unsure unwired"],
    [["@onready var save: Button = $Save", "func _ready():", "\t_wire(save, go)"], "unsure unwired"],
    [["var save: Button", "func _ready():", "\tsave = $Save as Button", "\tsave.pressed.connect(go)"], "unsure unwired"],
    [["func _ready():", '\twire("Save", go)'], "unsure unwired"],
    [["func _ready():", "\tfor b in $List.get_children():", "\t\tb.pressed.connect(go)"], "unwired unsure"],
    [["@onready var list = $List", "func _ready():", "\tlist.get_child(0).pressed.connect(go)"], "unwired unsure"],
    [["func _ready():", "\tfor b in find_children(\"*\", \"Button\"):", "\t\tb.pressed.connect(go)"], "unsure unsure"],
    [["func _ready():", "\tfor id in IDS:", '\t\tget_node("%" + id).pressed.connect(go)'], "unsure unsure"],
    [["func go():", "\tpass", "func _ready():", "\t$Save.pressed.connect(go)"], "wired unwired"],
  ];
  for (const [script, expected] of cases) assert.equal(scan(...script), expected, script.join("\n"));
});

test("Godot reads a full-size script of lookups in one pass", () => {
  const scene = '[gd_scene format=3]\n[ext_resource type="Script" path="res://a.gd" id="1"]\n[node name="A" type="Control"]\nscript = ExtResource("1")\n[node name="Save" type="Button" parent="."]\n';
  for (const shape of ["$Save ", "x.get_children() ", '"res://a" ', '"Save" ', "%Save.", "a.", "find_child(", "for a in $List.get_children():\n"]) {
    const start = performance.now();
    scanGodot(new Map([["a.tscn", scene], ["a.gd", shape.repeat(Math.floor(1024 * 1024 / shape.length))]]), false);
    const took = performance.now() - start;
    assert.ok(took < 5000, JSON.stringify(shape) + " took " + Math.round(took) + " ms");
  }
});

test("React does not take any object with a title and content for a tab", (t) => {
  const { root, put } = fixture(t);
  put("src/App.tsx", 'import { Icon } from "./Icon";\nconst info = { title: "Info", content: <Icon /> };\nexport default function App() { return <p>{info.content}</p>; }');
  put("src/Icon.tsx", "export function Icon() { return <i />; }");
  assert.deepEqual(scanBlueprint(root).nodes.filter(({ kind }) => kind === "screen").map(({ label }) => label), ["App"]);
});

test("folder-scoped scanning keeps project-relative paths, re-enables dead-end checks, and rejects unsafe folders", (t) => {
  const { root, put } = fixture(t);
  const outside = fixture(t);
  outside.put("Outside.tsx", "export const Outside = () => <main />;");
  put("alpha/AlphaScreen.tsx", "export const AlphaScreen = () => <main />;");
  put("alpha/OtherView.tsx", "export const OtherView = () => <main />;");
  put("beta/MenuScreen.tsx", "export const MenuScreen = () => <main />;");
  put("beta/sub/SubMenuScreen.tsx", "export const SubMenuScreen = () => <main />;");
  symlinkSync(outside.root, join(root, "escape"), "junction");

  // Truncated whole-project scan lists top-level folders (skipping symlinks) and disables dead-end checks.
  const whole = scanBlueprint(root, { maxFiles: 2, now: 100 });
  assert.equal(whole.truncated, true);
  assert.equal(whole.scopedFolder, undefined);
  assert.deepEqual(whole.folders, ["alpha", "beta"]);
  assert.deepEqual(whole.issues.filter(({ kind }) => kind === "dead-screen"), []);

  // Scoped folder scan stays under the same cap, marks unlinked screens as folder-only, and keeps project-relative paths.
  const alpha = scanBlueprint(root, { maxFiles: 2, folder: "alpha", now: 100 });
  assert.equal(alpha.truncated, false);
  assert.equal(alpha.scopedFolder, "alpha");
  assert.equal(alpha.scopedLinks, "folder");
  assert.equal(alpha.summary.screens, 2);
  assert.equal(alpha.summary.deadScreens, 2);
  assert.ok(alpha.issues.every((issue) => issue.message === "No link from inside this folder"));
  assert.ok(alpha.nodes.every((node) => node.file.startsWith("alpha/")));

  // "." resolves to the project root (no scopedFolder).
  const rootDot = scanBlueprint(root, { folder: ".", now: 100 });
  assert.equal(rootDot.scopedFolder, undefined);
  assert.equal(rootDot.summary.screens, 4);

  // Separate cache entries per folder and whole project (refreshing folder must not clobber whole cache).
  assert.equal(scanBlueprint(root, { maxFiles: 2, folder: "alpha", now: 101 }).cached, true);
  assert.equal(scanBlueprint(root, { maxFiles: 2, now: 101 }).cached, true);
  put("alpha/ThirdScreen.tsx", "export const ThirdScreen = () => <main />;");
  const alphaRefreshed = scanBlueprint(root, { maxFiles: 2, folder: "alpha", refresh: true, now: 102 });
  assert.equal(alphaRefreshed.cached, false);
  assert.equal(alphaRefreshed.truncated, true);
  assert.equal(scanBlueprint(root, { maxFiles: 2, now: 102 }).cached, true);
  const beta = scanBlueprint(root, { maxFiles: 2, folder: "beta", now: 102 });
  assert.equal(beta.cached, false);
  assert.equal(beta.scopedFolder, "beta");
  assert.equal(beta.scopedLinks, "folder");
  assert.deepEqual(beta.folders, ["beta/sub"]);

  for (const bad of ["../outside", "/etc", "escape", "alpha/AlphaScreen.tsx", ".git", "alpha/.git", "alpha\0bad", "C:/Windows", "C:\\Windows"]) {
    assert.throws(() => scanBlueprint(root, { folder: bad }), JSON.stringify(bad));
  }
});

test("cross-folder links prevent false dead ends when whole-project links fit under the cap", (t) => {
  const { root, put } = fixture(t);
  put("entry/App.tsx", 'import { TargetScreen } from "../target/TargetScreen";\nexport default function App() { return <TargetScreen />; }');
  put("target/TargetScreen.tsx", "export function TargetScreen() { return <main />; }");
  put("extra/One.tsx", "export function One() { return <main />; }");
  put("extra/Two.tsx", "export function Two() { return <main />; }");

  // Full cap: whole project fits, so TargetScreen is linked from entry/App.tsx and is NOT a dead end.
  const checked = scanBlueprint(root, { folder: "target", now: 200 });
  validateGraph(checked);
  assert.equal(checked.scopedFolder, "target");
  assert.equal(checked.scopedLinks, "project");
  assert.equal(checked.summary.screens, 1);
  assert.equal(checked.summary.deadScreens, 0);
  const target = checked.nodes.find((node) => node.label === "TargetScreen");
  assert.equal(target.status, "ok");
  assert.equal(target.meta?.externalIncoming, true);
  assert.deepEqual(target.meta?.externalFrom, ["App"]);

  // Tight cap: whole project is truncated, so target/ only checks links inside target/ and marks scopedLinks="folder".
  const folderOnly = scanBlueprint(root, { maxFiles: 2, folder: "target", now: 200 });
  validateGraph(folderOnly);
  assert.equal(folderOnly.scopedFolder, "target");
  assert.equal(folderOnly.scopedLinks, "folder");
  assert.equal(folderOnly.summary.deadScreens, 1);
  assert.equal(folderOnly.issues[0].message, "No link from inside this folder");
});
