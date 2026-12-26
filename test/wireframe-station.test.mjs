// @Dra U2: Wireframe station: pure logic (grid math, snap, pockets, undo, export/import, storage) + server-render of the real Body.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const dir = mkdtempSync(path.join(tmpRoot, "wf-station-"));
const src = (n) => fileURLToPath(new URL(`../src/${n}`, import.meta.url));
const reactUrl = JSON.stringify(import.meta.resolve("react"));
const NAMES = ["wireframeGrid", "wireframeSamples", "wireframeStationLogic", "wireframeApi", "wireframeDiff", "WireframeCanvas", "WireframeStation", "stations/wireframe", "mockStationLogic", "stations/wireframeMockTab"];
const compile = (rel) => {
  const ext = ["WireframeCanvas", "WireframeStation"].includes(rel) ? "tsx" : "ts";
  const srcPath = rel === "wireframeGrid" ? fileURLToPath(new URL("../server/wireframe-grid.ts", import.meta.url)) : src(`${rel}.${ext}`);
  let code = transformSync(`${rel}.${ext}`, readFileSync(srcPath, "utf8"), { lang: ext, jsx: { runtime: "classic" } }).code;
  code = `import React from ${reactUrl};\n` + code.replace(/import "\.\/wireframeStation\.css";\n?/, "").replace(/from "react"/g, `from ${reactUrl}`);
  for (const n of NAMES) code = code.replace(new RegExp(`from "(\\.\\.?/)${n.split("/").pop()}(?:\\.ts)?"`, "g"), `from "./${n.split("/").pop()}.mjs"`);
  code = code.replace(/from "\.\/WireframeBody"/g, 'from "./WireframeBody.mjs"'); // descriptor Body wrapper (mock routing is covered by wireframe-body-route)
  writeFileSync(path.join(dir, `${rel.split("/").pop()}.mjs`), code);
};
NAMES.forEach(compile);
writeFileSync(path.join(dir, "WireframeBody.mjs"), 'export { default } from "./WireframeStation.mjs";\n');
const imp = (n) => import(pathToFileURL(path.join(dir, `${n}.mjs`)).href);
const L = await imp("wireframeStationLogic"), G = await imp("wireframeGrid"), S = await imp("wireframeSamples"), Station = await imp("WireframeStation"), Body = Station.default, Desc = await imp("wireframe");
const Canvas = (await imp("WireframeCanvas")).default;
rmSync(dir, { recursive: true, force: true });

const fixture = (n) => JSON.parse(readFileSync(new URL(`./fixtures/wireframe-grid/${n}.json`, import.meta.url), "utf8"));
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, v), m }; };
const R = (x, y, w, h) => ({ x, y, w, h });
const box = (id, x, y, w, h, extra = {}) => ({ id, title: id, kind: "rough", x, y, w, h, intent: "", steer: [], ...extra });

test("samples mirror the fixtures and validate; Blank validates", () => {
  for (const [id, f] of [["settings", "settings"], ["cockpit", "cockpit"], ["mobile", "phone"]]) assert.deepEqual(S.sampleById(id).grid, fixture(f));
  for (const s of S.WIREFRAME_SAMPLES) assert.equal(G.validateWireframeGrid(s.grid).ok, true, s.id);
  assert.deepEqual(S.WIREFRAME_SAMPLES.map((s) => s.id), ["settings", "cockpit", "mobile", "blank"]);
});
test("ARCH covers the 12 grid kinds in order; STEER is the 8 tags", () => {
  assert.deepEqual(L.ARCH.map((a) => a[0]), [...G.GRID_KINDS]); assert.deepEqual([...L.STEER], [...G.GRID_STEER]);
});
test("cellAt snaps to cells and clamps; degenerate rect gives 0,0", () => {
  const r = { left: 100, top: 50, width: 240, height: 160 };
  assert.deepEqual(L.cellAt(100, 50, r, 24, 16), [0, 0]);
  assert.deepEqual(L.cellAt(100 + 10 * 4, 50 + 10 * 5, r, 24, 16), [4, 5]);
  assert.deepEqual(L.cellAt(9999, 9999, r, 24, 16), [23, 15]);
  assert.deepEqual(L.cellAt(-5, -5, r, 24, 16), [0, 0]);
  assert.deepEqual(L.cellAt(5, 5, { left: 0, top: 0, width: 0, height: 0 }, 24, 16), [0, 0]);
});
test("dragRect: move clamps in grid, resize clamps min 2 and edge, draw is corner-agnostic", () => {
  const o = R(4, 4, 6, 4);
  assert.deepEqual(L.dragRect("move", o, [5, 5], [7, 6], 24, 16), R(6, 5, 6, 4));
  assert.deepEqual(L.dragRect("move", o, [5, 5], [0, 0], 24, 16), R(0, 0, 6, 4));
  assert.deepEqual(L.dragRect("move", o, [0, 0], [23, 15], 24, 16), R(18, 12, 6, 4));
  assert.deepEqual(L.dragRect("size", o, [9, 7], [3, 0], 24, 16), R(4, 4, 2, 2));
  assert.deepEqual(L.dragRect("size", o, [9, 7], [23, 15], 24, 16), R(4, 4, 20, 12));
  assert.deepEqual(L.dragRect("draw", o, [5, 6], [2, 3], 24, 16), R(2, 3, 4, 4));
  assert.equal(L.drawOk(L.dragRect("draw", o, [5, 6], [5, 6], 24, 16)), false);
  assert.equal(L.drawOk(R(1, 1, 2, 2)), true);
});
test("keyEdit: arrows move, shift resizes, edges hold, Delete deletes, other keys ignored", () => {
  const o = R(0, 0, 4, 4);
  assert.deepEqual(L.keyEdit("ArrowRight", false, o, 24, 16), { type: "rect", rect: R(1, 0, 4, 4) });
  assert.deepEqual(L.keyEdit("ArrowLeft", false, o, 24, 16), { type: "rect", rect: o });
  assert.deepEqual(L.keyEdit("ArrowDown", true, o, 24, 16), { type: "rect", rect: R(0, 0, 4, 5) });
  assert.deepEqual(L.keyEdit("ArrowUp", true, R(0, 0, 4, 2), 24, 16), { type: "rect", rect: R(0, 0, 4, 2) });
  assert.deepEqual(L.keyEdit("Delete", false, o, 24, 16), { type: "delete" });
  assert.equal(L.keyEdit("a", false, o, 24, 16), null);
});
test("fitSize keeps the aspect ratio inside the wrapper, with a floor", () => {
  assert.deepEqual(L.fitSize(816, 316, 24, 16), { width: 450, height: 300 });
  assert.deepEqual(L.fitSize(416, 1016, 24, 16), { width: 400, height: 266 });
  assert.deepEqual(L.fitSize(10, 10, 24, 16), { width: 120, height: 80 });
});
test("pockets: empty rects >=3x2, capped at 4; full grid has none; overlap detection", () => {
  assert.deepEqual(L.pockets(24, 16, []), [R(0, 0, 24, 16)]);
  assert.deepEqual(L.pockets(24, 16, [R(0, 0, 24, 16)]), []);
  assert.deepEqual(L.pockets(24, 16, [R(0, 0, 24, 14), R(0, 14, 22, 2)]), []); // 2x2 left over is below 3 wide
  assert.deepEqual(L.pockets(24, 16, [R(0, 0, 24, 14)]), [R(0, 14, 24, 2)]);
  const many = [box("a", 3, 0, 1, 16), box("b", 7, 0, 1, 16), box("c", 11, 0, 1, 16), box("d", 15, 0, 1, 16), box("e", 19, 0, 1, 16)];
  assert.equal(L.pockets(24, 16, many).length, 4);
  assert.deepEqual([...L.overlapIds([box("a", 0, 0, 4, 4), box("b", 3, 3, 4, 4), box("c", 10, 10, 2, 2)])].sort(), ["a", "b"]);
  assert.equal(L.overlapIds([box("a", 0, 0, 4, 4), box("b", 4, 0, 4, 4)]).size, 0);
  assert.equal(L.usedPct(24, 16, [R(0, 0, 24, 16), R(0, 0, 24, 16)]), 100);
});
test("firstFit finds a free slot, clamps to the grid, falls back to origin when full", () => {
  assert.deepEqual(L.firstFit(24, 16, [box("a", 0, 0, 4, 16)], 6, 4), R(4, 0, 6, 4));
  assert.deepEqual(L.firstFit(12, 20, [], 24, 2), R(0, 0, 12, 2));
  assert.deepEqual(L.firstFit(24, 16, [box("a", 0, 0, 24, 16)], 6, 4), R(0, 0, 6, 4));
});
test("pullInto stretches the touching box; null when nothing lines up", () => {
  const bs = [box("a", 0, 0, 10, 16)];
  const t = L.pullInto(bs, R(10, 0, 14, 16)); assert.equal(t.id, "a"); assert.equal(bs[0].w, 24);
  assert.equal(L.pullInto([box("a", 0, 0, 2, 2)], R(10, 10, 5, 5)), null);
});

const fresh = (id = "settings") => L.initState(L.sampleData(id));
test("reducer: add/draw/move/resize/edit/tag/delete each undo exactly", () => {
  let s = fresh(); const base = s.data;
  s = L.reduce(s, { type: "add", kind: "chat", id: "n1" }); assert.equal(s.data.boxes.length, 8); assert.equal(s.sel, "n1"); assert.match(s.toast.msg, /chat box/);
  s = L.reduce(s, { type: "undo" }); assert.deepEqual(s.data, base); assert.equal(s.past.length, 0);
  s = L.reduce(s, { type: "draw", id: "d1", rect: R(1, 1, 1, 5) }); assert.equal(s.data.boxes.length, 7, "1-wide draw is rejected");
  s = L.reduce(s, { type: "draw", id: "d1", rect: R(1, 1, 3, 3) }); assert.equal(s.data.boxes.at(-1).kind, "rough");
  s = L.reduce(s, { type: "setRect", id: "d1", rect: R(30, 30, 3, 3), verb: "Moved" }); const m = s.data.boxes.at(-1); assert.deepEqual([m.x, m.y], [21, 13]);
  s = L.reduce(s, { type: "title", id: "d1", value: "Hi" }); s = L.reduce(s, { type: "kind", id: "d1", value: "list" }); s = L.reduce(s, { type: "intent", id: "d1", value: "why" });
  s = L.reduce(s, { type: "tag", id: "d1", tag: "Dense" }); assert.deepEqual(s.data.boxes.at(-1).steer, ["Dense"]);
  s = L.reduce(s, { type: "tag", id: "d1", tag: "Dense" }); assert.deepEqual(s.data.boxes.at(-1).steer, []);
  s = L.reduce(s, { type: "delete", id: "d1" }); assert.equal(s.sel === "d1", false);
  while (s.past.length) s = L.reduce(s, { type: "undo" });
  assert.deepEqual(s.data, base);
});
test("reducer: no-op edits leave history alone; undo with empty history is a no-op; missing ids ignored", () => {
  let s = fresh(); const b = s.data.boxes[0];
  assert.equal(L.reduce(s, { type: "title", id: b.id, value: b.title }), s);
  assert.equal(L.reduce(s, { type: "setRect", id: b.id, rect: R(b.x, b.y, b.w, b.h), verb: "Moved" }).past.length, 0);
  assert.equal(L.reduce(s, { type: "undo" }), s);
  assert.equal(L.reduce(s, { type: "delete", id: "nope" }), s);
  assert.equal(L.reduce(s, { type: "version", v: 9 }), s);
  assert.equal(L.reduce(s, { type: "adopt", riffId: "x" }), s);
  assert.equal(L.reduce(s, { type: "title", id: b.id, value: "" }).data.boxes[0].title, "Box");
});
test("reducer: history is capped at 50", () => {
  let s = fresh(); for (let i = 0; i < 70; i++) s = L.reduce(s, { type: "pin" }); assert.equal(s.past.length, 50);
});
test("reducer: pockets fill/pull, versions, riff adopt, pin", () => {
  let s = fresh("blank");
  s = L.reduce(s, { type: "fill", index: 0, id: "f1" }); assert.equal(s.data.boxes.length, 2);
  s = L.reduce(s, { type: "save" }); assert.equal(s.data.versions.length, 1); assert.equal(s.data.ver, 1);
  s = L.reduce(s, { type: "delete", id: "f1" }); s = L.reduce(s, { type: "version", v: 1 }); assert.equal(s.data.boxes.length, 2);
  const riffBoxes = [box("r1", 0, 0, 24, 16)];
  s = { ...s, data: { ...s.data, riffs: [{ id: "rf", model: "Claude", name: "Packed", note: "n", boxes: riffBoxes }] } };
  s = L.reduce(s, { type: "adopt", riffId: "rf" }); assert.deepEqual(s.data.boxes.map((b) => b.id), ["r1"]); assert.match(s.data.versions.at(-1).label, /Before Claude/);
  s = L.reduce(s, { type: "undo" }); assert.equal(s.data.boxes.length, 2);
  s = L.reduce(s, { type: "pin" }); assert.equal(s.data.pinned, true);
  const none = L.reduce(L.initState({ ...L.sampleData("blank"), boxes: [box("a", 0, 0, 24, 16)] }), { type: "pull", index: 0 });
  assert.equal(none.toast, null);
});
test("freshId never collides", () => { assert.equal(L.freshId([box("u2", 0, 0, 1, 1), box("u1", 0, 0, 1, 1)]), "u3"); });

test("export: every sample + edited screen passes validateWireframeGrid; JSON is the mock shape", () => {
  for (const id of ["settings", "cockpit", "mobile", "blank"]) {
    const d = L.sampleData(id), j = L.exportJSON(d.name, d.cols, d.rows, d.boxes);
    assert.equal(G.validateWireframeGrid(j).ok, true, id);
    assert.deepEqual(Object.keys(JSON.parse(j)), ["screen", "grid", "boxes"]);
    assert.deepEqual(Object.keys(JSON.parse(j).boxes[0]), ["title", "kind", "x", "y", "w", "h", "intent", "steer"]);
  }
  let s = fresh(); s = L.reduce(s, { type: "title", id: "b1", value: "  " });
  assert.equal(G.validateWireframeGrid(L.exportJSON("S", 24, 16, s.data.boxes)).ok, true);
  assert.equal(L.exportJSON("S", 24, 16, [box("a", 0, 0, 1, 1, { title: "   " })]).includes('"Box"'), true);
});
test("brief text: sorted, 1-based inclusive columns/rows, steer, pockets", () => {
  const t = L.exportBrief("Settings", 24, 16, [box("b", 4, 2, 10, 7, { title: "B", kind: "form", intent: "Do it.", steer: ["Hero focus", "No scroll"] }), box("a", 0, 0, 4, 16, { title: "A", kind: "nav" })]);
  assert.match(t, /^Screen: Settings \(desktop, 24 × 16 grid\)/);
  assert.match(t, /1\. A \(nav rail\): columns 1–4, rows 1–16\.\n2\. B \(form, toggles\): columns 5–14, rows 3–9\. Do it\. Steer: hero focus, no scroll\./);
  assert.match(t, /Empty space to use or explain: /);
  assert.match(L.exportBrief("P", 12, 20, [box("a", 0, 0, 12, 20)]), /\(phone, 12 × 20 grid\)[\s\S]*No empty space left\.$/);
});
test("import: round-trips an export; rejects bad JSON, wrong shape, unknown kind, off-grid; applies nothing on failure", () => {
  const d = L.sampleData("cockpit"), ok = L.parseImport(L.exportJSON(d.name, d.cols, d.rows, d.boxes));
  assert.equal(ok.ok, true); assert.equal(ok.boxes.length, d.boxes.length); assert.deepEqual(ok.boxes.map((b) => b.id), d.boxes.map((_, i) => `b${i + 1}`));
  for (const bad of ["{nope", "[]", '{"screen":"x","grid":[24,16],"boxes":[]}', JSON.stringify({ screen: "x", grid: [24, 16], boxes: [{ title: "t", kind: "banana", x: 0, y: 0, w: 1, h: 1, intent: "", steer: [] }] }), JSON.stringify({ screen: "x", grid: [24, 16], boxes: [{ title: "t", kind: "nav", x: 20, y: 0, w: 9, h: 1, intent: "", steer: [] }] })]) {
    const r = L.parseImport(bad); assert.equal(r.ok, false, bad); assert.ok(r.errors.length);
  }
  let s = fresh(); s = L.reduce(s, { type: "import", name: ok.name, cols: ok.cols, rows: ok.rows, boxes: ok.boxes });
  assert.equal(s.data.name, "Cockpit"); assert.equal(s.data.versions.length, 1); s = L.reduce(s, { type: "undo" }); assert.equal(s.data.name, "Settings");
  const phone = L.parseImport(JSON.stringify(fixture("phone"))); assert.equal(phone.cols, 12);
});

test("storage: round trip per project+screen, namespaced + versioned key", () => {
  const st = mem(); let s = fresh(); s = L.reduce(s, { type: "save" });
  assert.equal(L.saveScreen("p1", "settings", s.data, st), true);
  assert.deepEqual([...st.m.keys()], ["vibesquad.wireframe.v1:p1:settings"]);
  assert.deepEqual(L.loadScreen("p1", "settings", st), s.data);
  assert.deepEqual(L.loadScreen("p2", "settings", st), L.sampleData("settings"), "other project is untouched");
  assert.deepEqual(L.loadScreen("p1", "cockpit", st), L.sampleData("cockpit"));
});
test("storage: bad data is ignored and falls back to the sample (never throws)", () => {
  const good = JSON.parse(JSON.stringify({ v: 1, data: L.sampleData("settings") }));
  const variants = [
    "", "{", "null", "[]", '"x"', JSON.stringify({ v: 2, data: good.data }), JSON.stringify({ data: good.data }), JSON.stringify({ v: 1 }),
    ...[(g) => (g.data.cols = 7), (g) => (g.data.boxes[0].kind = "banana"), (g) => (g.data.boxes[0].x = 99), (g) => (g.data.boxes[1].id = g.data.boxes[0].id), (g) => (g.data.boxes[0].steer = ["Nope"]),
      (g) => (g.data.boxes = "x"), (g) => (g.data.pinned = "yes"), (g) => (g.data.versions = [{ v: "1", label: "a", boxes: [] }]), (g) => (g.data.riffs = [{ id: "r" }]), (g) => (g.data.name = ""), (g) => (g.data.ver = "1"),
      (g) => (g.data.riffs = [{ id: "r", model: "m", name: "n", note: "x", boxes: [{ id: "q", title: "t", kind: "nav", x: 0, y: 0, w: 99, h: 1, intent: "", steer: [] }] }])]
      .map((f) => { const g = JSON.parse(JSON.stringify(good)); f(g); return JSON.stringify(g); }),
  ];
  for (const v of variants) { const st = mem(); st.setItem(L.storageKey("p", "settings"), v); assert.deepEqual(L.loadScreen("p", "settings", st), L.sampleData("settings"), v.slice(0, 60)); }
  const throwing = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } };
  assert.deepEqual(L.loadScreen("p", "settings", throwing), L.sampleData("settings")); assert.equal(L.saveScreen("p", "settings", L.sampleData("settings"), throwing), false);
  assert.equal(L.saveScreen("p", "settings", L.sampleData("settings"), null), false);
  assert.deepEqual(L.loadScreen("p", "settings", null), L.sampleData("settings"));
});
test("storage: an unknown screen id loads an empty screen with that id; stored empty boxes are valid", () => {
  const u = L.loadScreen("p", "custom-one", mem()); assert.equal(u.boxes.length, 0); assert.equal(u.name, "custom-one");
  const st = mem(); L.saveScreen("p", "blank", { ...L.sampleData("blank"), boxes: [] }, st); assert.equal(L.loadScreen("p", "blank", st).boxes.length, 0);
});
test("seam helpers: project and screen from the query string", () => {
  assert.equal(L.wireframeProjectFromSearch("?wireframe"), "vibesquad"); assert.equal(L.wireframeProjectFromSearch("?wireframe=abc-1"), "abc-1");
  assert.equal(L.wireframeProjectFromSearch("?wireframe=../x"), "vibesquad"); assert.equal(L.wireframeScreenFromSearch("?wireframe&screen=cockpit"), "cockpit");
  assert.equal(L.wireframeScreenFromSearch("?screen=BAD/x"), undefined); assert.equal(L.wireframeScreenFromSearch("?wireframe"), undefined);
});
test("descriptor + tab ids round trip", () => {
  const d = Desc.wireframeStation; assert.deepEqual([d.id, d.n, d.label, typeof d.forLine, typeof d.Body], ["wireframe", 5, "Wireframe", "string", "function"]);
  assert.equal(Desc.wireframeTabId("cockpit"), "wireframe:cockpit"); assert.equal(Desc.wireframeMockTabId("m1"), "wireframe:mock:m1");
  assert.deepEqual(Desc.parseWireframeTab("wireframe:cockpit"), { kind: "screen", screenId: "cockpit" });
  assert.deepEqual(Desc.parseWireframeTab("wireframe:mock:m1"), { kind: "mock", artifactId: "m1" });
  for (const bad of ["wireframe:", "wireframe:mock:", "blueprint:x", "", "wireframe"]) assert.equal(Desc.parseWireframeTab(bad), null, bad);
});

// ---- render (server-render, as the repo's other component tests do; no DOM library is installed) ----
const html = (p) => renderToStaticMarkup(React.createElement(Body, { project: "t", ...p }));
test("Fresh Settings draft is empty and keeps editing, diff, and Blueprint controls", () => {
  const h = html({ screenId: "settings" });
  assert.match(h, /data-testid="wireframe-station"/);
  assert.match(h, /Desktop frame · 24 × 16/);
  assert.equal((h.match(/class="wf-stamp"/g) || []).length, 12);
  assert.doesNotMatch(h, /data-box=|Section rail|Provider limits|Hero focus/);
  assert.match(h, /Nothing selected/);
  assert.match(h, /<button[^>]*aria-pressed="false"[^>]*data-testid="wf-diff"/);
  assert.match(h, /data-testid="wf-blueprint"/);
  assert.match(h, /Empty space 100%/);
  assert.match(h, /No riffs yet/);
});

test("Wireframe renders a saved draft and starts empty when the stored draft is invalid", (t) => {
  let saved = JSON.stringify({ v: 1, data: { ...L.sampleData("custom"), name: "Inbox layout", boxes: [box("saved", 0, 0, 5, 3)] } });
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => saved } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  });
  assert.match(html({ screenId: "settings" }), /data-box="saved"/);
  saved = "malformed";
  assert.doesNotMatch(html({ screenId: "settings" }), /data-box=/);
});

test("Body: phone screen uses the phone frame; unknown screen id gets an empty canvas and its own option", () => {
  const p = html({ screenId: "mobile" }); assert.match(p, /Phone frame · 12 × 20/); assert.match(p, /wf-grid phone/); assert.doesNotMatch(p, /data-box=/);
  const u = html({ screenId: "my-screen" }); assert.equal((u.match(/data-box="/g) || []).length, 0); assert.match(u, /Nothing selected/); assert.match(u, /<option value="my-screen"/);
  assert.match(html({}), /data-screen="settings"/);
  assert.match(html({ screenId: "blank", artifactId: "a9" }), /data-artifact="a9"/);
});
test("Canvas: read-only drops edit affordances; pockets overlay and overlap flag render", () => {
  const props = { cols: 24, rows: 16, boxes: [box("a", 0, 0, 6, 4), box("b", 3, 2, 6, 4)], selId: "a", readOnly: false, overlaps: new Set(["a", "b"]), pockets: [R(10, 10, 5, 3)], onSelect() {}, onDelete() {}, onRect() {}, onDraw() {}, onDrop() {}, onFill() {}, onPull() {} };
  const h = renderToStaticMarkup(React.createElement(Canvas, props));
  assert.equal((h.match(/wf-box on ovl|wf-box ovl|wf-box on/g) || []).length, 2); assert.match(h, /data-testid="wf-pocket"/); assert.match(h, /\+ Box here/); assert.match(h, /Pull neighbour/);
  assert.match(h, /left:41\.6+7%/); // 10/24
  const ro = renderToStaticMarkup(React.createElement(Canvas, { ...props, readOnly: true, pockets: [] }));
  assert.match(ro, /wf-grid ro/); assert.doesNotMatch(ro, /wf-rh|class="wf-x"|role="button"|Delete a/);
});

// ---- @Dra U2 fix: regressions for the Sol review (H1, M1-M5, L1, L2) and the UX pass ----
test("H1: a phone-grid import into Settings survives save + reload (versions carry name and dims)", () => {
  const store = mem();
  let s = L.initState(L.loadScreen("p", "settings", store));
  const imp = L.parseImport(fixture("phone")); assert.equal(imp.ok, true);
  s = L.reduce(s, { type: "import", name: imp.name, cols: imp.cols, rows: imp.rows, boxes: imp.boxes });
  assert.equal(L.saveScreen("p", "settings", s.data, store), true);
  const back = L.loadScreen("p", "settings", store);
  assert.deepEqual(back, s.data, "reload restores the imported phone layout, not the sample");
  assert.equal(back.cols, 12);
  const old = back.versions.find((v) => v.label === "Before import");
  assert.deepEqual([old.name, old.cols, old.rows], ["Settings", 24, 16]);
  const r = L.reduce(L.initState(back), { type: "version", v: old.v });
  assert.deepEqual([r.data.name, r.data.cols, r.data.rows, r.data.boxes.length], ["Settings", 24, 16, 7], "flipping back restores the old grid");
  // older saves (no per-version dims) still load, taking the screen's grid
  const legacy = JSON.parse(store.getItem(L.storageKey("p", "settings")));
  for (const v of legacy.data.versions) { delete v.name; delete v.cols; delete v.rows; }
  legacy.data.cols = 24; legacy.data.rows = 16; legacy.data.boxes = L.sampleData("settings").boxes; legacy.data.versions[0].boxes = L.sampleData("settings").boxes;
  assert.notEqual(L.parseStored(JSON.stringify(legacy)), null);
});
test("M1: spec JSON copy is gated by the validator (zero boxes is invalid)", () => {
  assert.deepEqual(L.specErrors("Settings", 24, 16, L.sampleData("settings").boxes), []);
  const e = L.specErrors("Blank", 24, 16, []); assert.ok(e.some((m) => /must not be empty/.test(m)), e.join());
  assert.deepEqual(L.specErrors("", 24, 16, [box("a", 0, 0, 3, 3)]), [], "an empty name exports as Screen");
  assert.ok(L.specErrors("x", 24, 16, [box("a", 0, 0, 30, 3)]).length > 0, "off-grid boxes are caught");
});
test("M2: only ARCH kinds are accepted as dropped stamps", () => {
  assert.equal(L.stampKind("stamp:chat"), "chat"); assert.equal(L.stampKind("stamp:evil"), null); assert.equal(L.stampKind("stamp:"), null); assert.equal(L.stampKind("chat"), null);
  assert.equal(L.stampKind("stamp:__proto__"), null);
});
test("M3: deep or hostile values never throw the validator or the loader", () => {
  let deep = "x"; for (let i = 0; i < 200000; i++) deep = [deep];
  const g = { screen: "s", grid: [24, 16], boxes: [{ title: "a", kind: deep, x: 0, y: 0, w: 3, h: 3, intent: "", steer: [deep] }] };
  let r; assert.doesNotThrow(() => { r = G.validateWireframeGrid(g); }); assert.equal(r.ok, false);
  const cyc = { title: "a", kind: "rough", x: 0, y: 0, w: 3, h: 3, intent: "", steer: [] }; cyc.kind = cyc;
  assert.doesNotThrow(() => G.validateWireframeGrid({ screen: "s", grid: [24, 16], boxes: [cyc] }));
  const store = mem(); store.setItem(L.storageKey("p", "settings"), JSON.stringify({ v: 1, data: { name: "S", cols: 24, rows: 16, boxes: [{ id: "a", title: "a", kind: "nope".repeat(10), x: 0, y: 0, w: 3, h: 3, intent: "", steer: [] }], versions: [], riffs: [], pinned: false, ver: null } }));
  let d; assert.doesNotThrow(() => { d = L.loadScreen("p", "settings", store); }); assert.equal(d.boxes.length, 7, "falls back to the sample");
  const throwing = { getItem() { throw new Error("denied"); }, setItem() {} };
  assert.doesNotThrow(() => L.loadScreen("p", "settings", throwing));
});
test("M4: a box screenId survives import, persist and export", () => {
  const g = fixture("settings"); g.boxes[0].screenId = "my-detail";
  const r = L.parseImport(g); assert.equal(r.ok, true); assert.equal(r.boxes[0].screenId, "my-detail");
  assert.equal(JSON.parse(L.exportJSON(r.name, r.cols, r.rows, r.boxes)).boxes[0].screenId, "my-detail");
  assert.equal("screenId" in JSON.parse(L.exportJSON(r.name, r.cols, r.rows, r.boxes)).boxes[1], false, "absent stays absent");
  const store = mem(); L.saveScreen("p", "x", { name: "S", cols: r.cols, rows: r.rows, boxes: r.boxes, versions: [], riffs: [], pinned: false, ver: null }, store);
  assert.equal(L.loadScreen("p", "x", store).boxes[0].screenId, "my-detail");
  assert.equal(L.parseImport({ ...g, boxes: [{ ...g.boxes[0], screenId: "Bad Id" }] }).ok, false);
});
test("M5: resizing a one-cell box on the right/bottom edge never moves its origin", () => {
  const o = R(23, 15, 1, 1);
  const dr = L.dragRect("size", o, [0, 0], [1, 1], 24, 16); assert.deepEqual(dr, R(23, 15, 1, 1));
  let s = L.initState({ ...L.sampleData("blank"), boxes: [box("e", 23, 15, 1, 1)] });
  s = L.reduce(s, { type: "setRect", id: "e", rect: R(23, 15, 2, 2), verb: "Resized" });
  assert.deepEqual([s.data.boxes[0].x, s.data.boxes[0].y, s.data.boxes[0].w, s.data.boxes[0].h], [23, 15, 1, 1]);
  const k = L.keyEdit("ArrowRight", true, o, 24, 16); assert.deepEqual(k.rect, R(23, 15, 1, 1));
  s = L.reduce(s, { type: "setRect", id: "e", rect: R(30, 30, 1, 1), verb: "Moved" }); assert.equal(s.data.boxes[0].x, 23);
});
test("L1: pointer snapping uses the border-excluded rect", () => {
  const ir = L.innerRect({ left: 100, top: 50, width: 134, height: 234 }, { clientLeft: 7, clientTop: 7, clientWidth: 120, clientHeight: 220 });
  assert.deepEqual(ir, { left: 107, top: 57, width: 120, height: 220 });
  assert.deepEqual(L.cellAt(107, 57, ir, 12, 20), [0, 0], "first inner pixel is cell 0,0");
  assert.deepEqual(L.cellAt(106, 56, ir, 12, 20), [0, 0], "border pixel clamps");
  assert.deepEqual(L.cellAt(107 + 10, 57 + 11, ir, 12, 20), [1, 1]);
  assert.deepEqual(L.innerRect({ left: 1, top: 2, width: 30, height: 40 }, { clientLeft: 0, clientTop: 0, clientWidth: 0, clientHeight: 0 }), { left: 1, top: 2, width: 30, height: 40 });
});
test("L2 + UX CSS: .dim is station-scoped; import textarea does not collapse; rail is wide enough; short boxes hide notes", () => {
  const css = readFileSync(new URL("../src/wireframeStation.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /(^|[,\n])\s*\.dim\b/, "no unscoped .dim");
  assert.match(css, /\.wf-station \.dim/);
  assert.match(css, /\.wf-import textarea\s*\{[^}]*flex:\s*none/);
  assert.match(css, /grid-template-columns:\s*150px/);
  assert.match(css, /@container wfbox \(max-height: \d+px\)\s*\{[^}]*\.wf-note/);
  assert.match(css, /\.wf-toast\.top/);
});
test("UX: plural label, stamp labels ellipsis-safe, brief panel renders valid for samples", () => {
  assert.equal(L.boxesLabel(1), "1 box"); assert.equal(L.boxesLabel(0), "0 boxes"); assert.equal(L.boxesLabel(7), "7 boxes");
  const h = html({ screenId: "my-empty" }); assert.match(h, /<em>0 boxes<\/em>/);
  assert.match(html({ screenId: "settings" }), /<span class="wf-ell">Form, toggles<\/span>/);
});

// ---- @Dra U2 fix 2: Sol re-review (H1 legacy cross-grid, M1 containment, M2 riffs in snapshot, M3 version ids) ----
const legacyRecord = (versions, extra = {}) => JSON.stringify({ v: 1, data: { name: "Phone", cols: 12, rows: 20, boxes: L.sampleData("settings").boxes.length ? [box("a", 0, 0, 12, 4)] : [], versions, riffs: [], pinned: false, ver: 1, ...extra } });
test("H1b: legacy mixed-grid record (12x20 screen, dimless 24-col 'Before import' snapshot) recovers, not the sample", () => {
  const desk = L.sampleData("settings").boxes; // 24x16 layout, includes a 24-column row
  assert.ok(desk.some((b) => b.w === 24) || desk.some((b) => b.x + b.w > 12), "fixture really is wider than 12 columns");
  const store = mem();
  store.setItem(L.storageKey("p", "x"), legacyRecord([{ v: 1, label: "Before import", boxes: desk }, { v: 2, label: "Junk", boxes: [{ id: "z" }] }]));
  const d = L.loadScreen("p", "x", store);
  assert.equal(d.name, "Phone", "whole record kept");
  assert.equal(d.versions.length, 1, "only the unrecoverable snapshot is dropped");
  assert.deepEqual([d.versions[0].cols, d.versions[0].rows, d.versions[0].boxes.length], [24, 16, desk.length]);
});
test("M1b: inStation only accepts targets inside the station root", () => {
  const inside = {}, root = { contains: (n) => n === inside };
  assert.equal(L.inStation(root, inside), true);
  assert.equal(L.inStation(root, {}), false); assert.equal(L.inStation(root, null), false); assert.equal(L.inStation(null, inside), false);
});
test("M2b: 'Before import' keeps riffs across a cross-grid import and restore, including after reload", () => {
  const base = L.sampleData("settings"); base.riffs = [{ id: "r1", model: "M", name: "n", note: "", boxes: [box("a", 0, 0, 3, 3)] }];
  let s = L.reduce(L.initState(base), { type: "import", name: "P", cols: 12, rows: 20, boxes: [box("a", 0, 0, 12, 4)] });
  assert.equal(s.data.riffs.length, 0);
  const store = mem(); L.saveScreen("p", "x", s.data, store);
  const back = L.loadScreen("p", "settings", { getItem: () => store.getItem(L.storageKey("p", "x")) });
  const old = back.versions.find((v) => v.label === "Before import");
  const r = L.reduce(L.initState(back), { type: "version", v: old.v });
  assert.deepEqual([r.data.cols, r.data.riffs.length], [24, 1]);
});
test("M3b: duplicate/unsafe stored version ids are dropped and allocation stays safe", () => {
  const b = [box("a", 0, 0, 12, 4)], mk = (v) => ({ v, label: "L", boxes: b, name: "Phone", cols: 12, rows: 20 });
  const store = mem();
  store.setItem(L.storageKey("p", "x"), legacyRecord([mk(1), mk(1), mk(2 ** 53), mk(Number.MAX_SAFE_INTEGER), mk(0), mk(-3), mk(7)], { ver: null }));
  const d = L.loadScreen("p", "x", store);
  assert.deepEqual(d.versions.map((v) => v.v), [1, 7]);
  const s = L.reduce(L.initState(d), { type: "save" });
  assert.deepEqual(s.data.versions.map((v) => v.v), [1, 7, 8]);
});
test("U2 followup: flipping versions across grid sizes never leaves old-grid riffs on the new grid", () => {
  const base = L.sampleData("settings"); base.riffs = [{ id: "r1", model: "M", name: "n", note: "", boxes: [box("a", 20, 10, 3, 3)] }];
  let s = L.reduce(L.initState(base), { type: "import", name: "P", cols: 12, rows: 20, boxes: [box("a", 0, 0, 12, 4)] });
  s = L.reduce(s, { type: "save" });
  const v1 = s.data.versions.find((v) => v.label === "Before import").v, v2 = s.data.versions.find((v) => v.label === "Saved by you").v;
  s = L.reduce(s, { type: "version", v: v1 }); s = L.reduce(s, { type: "version", v: v2 });
  assert.deepEqual([s.data.cols, s.data.rows, s.data.riffs.length], [12, 20, 0]);
  const store = mem(); L.saveScreen("p", "x", s.data, store);
  const back = L.loadScreen("p", "x", store);
  assert.deepEqual([back.cols, back.rows], [12, 20]);
});
test("U2 followup: stored version ids within 1000 of MAX_SAFE_INTEGER are dropped; allocation stops at the limit", () => {
  const b = [box("a", 0, 0, 12, 4)], mk = (v) => ({ v, label: "L", boxes: b, name: "Phone", cols: 12, rows: 20 });
  const store = mem();
  store.setItem(L.storageKey("p", "x"), legacyRecord([mk(Number.MAX_SAFE_INTEGER - 1000), mk(Number.MAX_SAFE_INTEGER - 1001), mk(3)], { ver: null }));
  const d = L.loadScreen("p", "x", store);
  assert.deepEqual(d.versions.map((v) => v.v), [Number.MAX_SAFE_INTEGER - 1001, 3]);
  const full = { ...d, versions: [{ ...d.versions[0], v: Number.MAX_SAFE_INTEGER - 1 }] };
  const s0 = L.initState(full);
  assert.equal(L.reduce(s0, { type: "save" }), s0);
});
test("wireframe station uses D-6's shared StationDescriptor type and is registered in builtins (@Dra U2 register)", () => {
  const wf = readFileSync(new URL("../src/stations/wireframe.ts", import.meta.url), "utf8");
  const builtins = readFileSync(new URL("../src/stations/builtins.ts", import.meta.url), "utf8");
  assert.match(wf, /import type \{ StationDescriptor \} from "\.\/types";/);
  assert.doesNotMatch(wf, /export type StationDescriptor/);
  assert.match(builtins, /import \{ wireframeStation \} from "\.\/wireframe";/);
  assert.match(builtins, /\.forEach\(registerStation\)/); assert.match(builtins.split("forEach")[0], /\bwireframeStation\b/);
  const d = Desc.wireframeStation; assert.equal(d.id, "wireframe"); assert.equal(d.n, 5);
});

test("@Dra U3 fixes: Canvas with a populated diffs map shows .dif and wf-diff-note", () => {
  const props = { cols: 24, rows: 16, boxes: [box("a", 0, 0, 6, 4), box("b", 8, 8, 6, 4)], selId: null, readOnly: false, overlaps: new Set(), pockets: [], diffs: new Map([["a", "Build shows a list, not a form"]]), onSelect() {}, onDelete() {}, onRect() {}, onDraw() {}, onDrop() {}, onFill() {}, onPull() {} };
  const h = renderToStaticMarkup(React.createElement(Canvas, props));
  assert.equal((h.match(/class="wf-box[^"]*\bdif\b/g) || []).length, 1);
  assert.match(h, /data-testid="wf-diff-note"[^>]*>≠<span class="wf-dt"> Build shows a list, not a form<\/span>/);
  const none = renderToStaticMarkup(React.createElement(Canvas, { ...props, diffs: undefined }));
  assert.doesNotMatch(none, /wf-diff-note| dif/);
});

test("@Dra U3 ux fixes: badge title carries every note; compact chip keeps text in .wf-dt; CSS rules", () => {
  const props = { cols: 24, rows: 16, boxes: [box("a", 0, 0, 6, 4)], selId: null, readOnly: false, overlaps: new Set(), pockets: [], diffs: new Map([["a", "A is wider (+1 more)"]]), diffNotes: new Map([["a", ["A is wider", "A sits 1 row down"]]]), onSelect() {}, onDelete() {}, onRect() {}, onDraw() {}, onDrop() {}, onFill() {}, onPull() {} };
  const h = renderToStaticMarkup(React.createElement(Canvas, props));
  assert.match(h, /data-testid="wf-diff-note" title="A is wider; A sits 1 row down"/);
  assert.match(h, /<span class="wf-dt">/);
  const fb = renderToStaticMarkup(React.createElement(Canvas, { ...props, diffNotes: undefined }));
  assert.match(fb, /title="A is wider \(\+1 more\)"/);
  const css = readFileSync(new URL("../src/wireframeStation.css", import.meta.url), "utf8");
  assert.match(css, /\.wf-diff \.wf-dt \{ display: none; \}/);
  assert.match(css, /\.wf-box\.dif\s*\{\s*outline:\s*2px dashed var\(--wf-coral\);\s*outline-offset:\s*-4px/);
  assert.match(css, /\.wf-btn\.danger\[aria-pressed="true"\]\s*\{[^}]*background:\s*var\(--wf-coral-bg\)/);
  assert.match(css, /@container wfst \(max-width: 480px\)[\s\S]*min-height: 44px/);
  assert.match(css, /@media \(pointer: coarse\)[^}]*min-height: 44px/);
  assert.doesNotMatch(css, /\.wf-dban\s*\{[^}]*position:\s*absolute/);
});

test("@Dra U3 round3: banner in flow with a cap, badge in header flow, focus ring on .dif, compact pocket buttons, pane-host detection", () => {
  const css = readFileSync(new URL("../src/wireframeStation.css", import.meta.url), "utf8");
  const rule = (sel) => css.split("\n").find((l) => l.startsWith(sel + " {")) ?? "";
  assert.match(rule(".wf-dban"), /flex: none/); assert.match(rule(".wf-dban"), /max-height: 72px/);
  assert.doesNotMatch(rule(".wf-dban"), /absolute|transform/);
  assert.match(rule(".wf-dbt"), /overflow-y: auto/);
  assert.doesNotMatch(rule(".wf-diff"), /absolute/);
  assert.ok(css.indexOf(".wf-box.dif:focus-visible") > css.indexOf(".wf-box.dif {"), "focus ring rule after .dif");
  assert.match(css, /\.wf-box\.dif:focus-visible \{ outline: 2px solid/);
  assert.ok(css.lastIndexOf(".wf-pkt .wf-btn { min-height: 0; }") > css.lastIndexOf("min-height: 44px"), "pocket compact rule wins by order");
  // the badge renders inside .wf-bh, before the size label
  const props = { cols: 24, rows: 16, boxes: [box("a", 0, 0, 6, 4)], selId: null, readOnly: false, overlaps: new Set(), pockets: [], diffs: new Map([["a", "x"]]), onSelect() {}, onDelete() {}, onRect() {}, onDraw() {}, onDrop() {}, onFill() {}, onPull() {} };
  const h = renderToStaticMarkup(React.createElement(Canvas, props));
  assert.match(h, /class="wf-bh">.*data-testid="wf-diff-note".*wf-sz">6×4/);
  // pane host detection: tab strip present = host; none (standalone ?wireframe) = toast path
  assert.equal(Station.paneHostMounted({ querySelector: (q) => (q.includes("pane-tabs") ? {} : null) }), true);
  assert.equal(Station.paneHostMounted({ querySelector: () => null }), false);
  assert.equal(Station.paneHostMounted(null), false);
  const ssrDiffOff = renderToStaticMarkup(React.createElement(Body, { project: "p", screenId: "settings" }));
  assert.doesNotMatch(ssrDiffOff, /wf-dban/);
  const st = readFileSync(new URL("../src/WireframeStation.tsx", import.meta.url), "utf8");
  assert.match(st, /const diffNote = !yours \|\| diff\.dismissed \? null/); // live count, hidden in riff view
  assert.doesNotMatch(st, /note: diffToast/); // no snapshot at toggle time
  assert.match(st, /key=\{`\$\{i\}:\$\{n\}`\}/);
});

test("live captures and last-open survive a round trip and drop damaged entries", async () => {
  const m = L;
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const cap = { artifactId: "ma_1", name: "Usage", at: "2026-12-23T01:00:00.000Z", regions: [{ id: "p1", title: "Limits", kind: "cards", x: 0, y: 0, w: 10, h: 10 }], viewport: { width: 1440, height: 900 } };
  assert.equal(m.saveLiveCapture("vibesquad", "usage", cap, store), true);
  assert.equal(m.saveLiveCapture("vibesquad", "../x", cap, store), false);
  assert.deepEqual(m.loadLiveCaptures("vibesquad", store), { usage: cap });
  const key = [...mem.keys()][0];
  mem.set(key, JSON.stringify({ usage: { ...cap, artifactId: "../etc" }, decide: { ...cap, regions: [null, { id: 1 }] } }));
  assert.deepEqual(Object.keys(m.loadLiveCaptures("vibesquad", store)), ["decide"]);
  assert.deepEqual(m.loadLiveCaptures("vibesquad", store).decide.regions, []);
  mem.set(key, "{not json");
  assert.deepEqual(m.loadLiveCaptures("vibesquad", store), {});
  assert.equal(m.saveLiveCapture("vibesquad", "usage", cap, { ...store, setItem() { throw new Error("full"); } }), false);
  assert.equal(m.loadLastOpen("vibesquad", store), null);
  m.saveLastOpen("vibesquad", { screenId: "usage", view: "boxes", step: "make" }, store);
  const last = m.loadLastOpen("vibesquad", store);
  assert.deepEqual([last.screenId, last.view, last.step, last.at > 0], ["usage", "boxes", "make", true]);
});
test("a layout instruction reads as plain words in the version list", async () => {
  const m = L;
  const text = m.boxesInstruction("Usage", 24, 16, [{ id: "a", title: "Limits", kind: "cards", x: 0, y: 0, w: 12, h: 4, intent: "", steer: [] }]);
  assert.match(text, /Limits \(cards\): columns 1–12, rows 1–4/);
  assert.equal(m.shortNote(text), "Rearranged to match your boxes");
  assert.equal(m.shortNote("Bigger numbers"), "“Bigger numbers”");
  assert.equal(m.shortNote("x".repeat(300)).length, 142);
  assert.ok(m.buildRequestText({ screenName: "Usage", version: 2, note: text, artifactId: "ma_1" }).split("\n").length <= 5, "the build request does not carry the whole box list");
});

test("build reviews persist, validate, isolate projects, and draft undo safely", () => {
  const m = L;
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };

  // afterBuild flag is ignored/removed on LiveCapture
  const baseCap = { artifactId: "ma_1", name: "Usage", at: "2026-12-23T01:00:00.000Z", regions: [], viewport: { width: 1440, height: 900 } };
  assert.equal(m.saveLiveCapture("vibesquad", "usage", baseCap, store), true);
  assert.equal("afterBuild" in m.loadLiveCaptures("vibesquad", store).usage, false);
  const rawCapKey = [...mem.keys()].find((k) => k.includes("captures"));
  mem.set(rawCapKey, JSON.stringify({ usage: { ...baseCap, artifactId: "ma_2", afterBuild: true } }));
  assert.equal("afterBuild" in m.loadLiveCaptures("vibesquad", store).usage, false);

  // build review round trip (accepted and undo-requested)
  const accepted = { status: "accepted", version: 3, at: "2026-12-25T06:00:00.000Z", builtArtifactId: "ma_2" };
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", accepted, store), true);
  assert.deepEqual(m.loadBuildReviews("vibesquad", store), { ma_1: accepted });
  assert.deepEqual(m.loadBuildReviews("other", store), {}, "per-project isolation");

  const undo = { status: "undo-requested", version: 3, at: "2026-12-25T06:05:00.000Z", builtArtifactId: "ma_2" };
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", undo, store), true);
  assert.deepEqual(m.loadBuildReviews("vibesquad", store), { ma_1: undo });

  // invalid inputs refused
  assert.equal(m.saveBuildReview("vibesquad", "../bad", accepted, store), false);
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", { ...accepted, version: 0 }, store), false);
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", { ...accepted, at: "not-a-date" }, store), false);
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", { ...accepted, builtArtifactId: "../bad" }, store), false);
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", { ...accepted, status: "done" }, store), false);
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", accepted, { ...store, setItem() { throw new Error("full"); } }), false);

  // null clears one entry
  assert.equal(m.saveBuildReview("vibesquad", "ma_1", null, store), true);
  assert.deepEqual(m.loadBuildReviews("vibesquad", store), {});

  // damaged storage entries are dropped without throwing
  const reviewKey = [...mem.keys()].find((k) => k.includes("buildReview"));
  mem.set(reviewKey, JSON.stringify({
    v: 1,
    reviews: {
      ma_good: accepted,
      "../bad": accepted,
      ma_badstatus: { ...accepted, status: "merged" },
      ma_badver: { ...accepted, version: -1 },
      ma_baddate: { ...accepted, at: "nope" },
      ma_badbuilt: { ...accepted, builtArtifactId: "../x" },
    },
  }));
  assert.deepEqual(Object.keys(m.loadBuildReviews("vibesquad", store)), ["ma_good"]);
  mem.set(reviewKey, "{not json");
  assert.deepEqual(m.loadBuildReviews("vibesquad", store), {});

  // undo request text is plain, names screen/version/mock, and stays compact
  const req = m.undoRequestText({ screenName: "Usage", screenId: "usage", version: 3, note: "Bigger numbers", file: "/data/mock-artifacts/ma_1/v3.html", artifactId: "ma_1" });
  assert.match(req, /Undo the build for Usage, version 3/);
  assert.match(req, /Screen: usage/);
  assert.match(req, /\/data\/mock-artifacts\/ma_1\/v3\.html/);
  assert.match(req, /do not delete anything without asking/i);
  assert.ok(req.split("\n").length <= 5);
});

test("build requests persist, validate, isolate projects, and gate captureAfterBuildRequest", () => {
  const m = L;
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  const reqV1 = { version: 1, at: "2026-12-25T06:00:00.000Z" };

  assert.equal(m.saveBuildRequest("vibesquad", "ma_1", reqV1, store), true);
  assert.deepEqual(m.loadBuildRequests("vibesquad", store), { ma_1: reqV1 });
  assert.deepEqual(m.loadBuildRequests("other", store), {}, "per-project isolation");

  // invalid inputs refused
  assert.equal(m.saveBuildRequest("vibesquad", "../bad", reqV1, store), false);
  assert.equal(m.saveBuildRequest("vibesquad", "ma_1", { version: 0, at: reqV1.at }, store), false);
  assert.equal(m.saveBuildRequest("vibesquad", "ma_1", { version: 1.5, at: reqV1.at }, store), false);
  assert.equal(m.saveBuildRequest("vibesquad", "ma_1", { version: 1, at: "not-a-date" }, store), false);
  assert.equal(m.saveBuildRequest("vibesquad", "ma_1", reqV1, { ...store, setItem() { throw new Error("full"); } }), false);

  // null clears one entry
  assert.equal(m.saveBuildRequest("vibesquad", "ma_1", null, store), true);
  assert.deepEqual(m.loadBuildRequests("vibesquad", store), {});

  // damaged storage entries are dropped without throwing
  const reqKey = [...mem.keys()].find((k) => k.includes("buildRequest"));
  mem.set(reqKey, JSON.stringify({
    v: 1,
    requests: {
      ma_good: reqV1,
      "../bad": reqV1,
      ma_badver: { version: 0, at: reqV1.at },
      ma_baddate: { version: 1, at: "nope" },
    },
  }));
  assert.deepEqual(Object.keys(m.loadBuildRequests("vibesquad", store)), ["ma_good"]);
  mem.set(reqKey, "{not json");
  assert.deepEqual(m.loadBuildRequests("vibesquad", store), {});

  const beforeCap = { artifactId: "ma_2", at: "2026-12-25T05:59:59.000Z" };
  const sameTimeCap = { artifactId: "ma_2", at: "2026-12-25T06:00:00.000Z" };
  const afterCap = { artifactId: "ma_2", at: "2026-12-25T06:00:01.000Z" };
  const selfCap = { artifactId: "ma_1", at: "2026-12-25T06:00:01.000Z" };

  // false case 1: picture taken with no build request
  assert.equal(m.captureAfterBuildRequest(afterCap, undefined, "ma_1", 1), false);
  // false case 2: asked to build v1, picture taken after v1, now looking at v2
  assert.equal(m.captureAfterBuildRequest(afterCap, reqV1, "ma_1", 2), false);
  // picture before or equal to request time, or same artifact as mock
  assert.equal(m.captureAfterBuildRequest(beforeCap, reqV1, "ma_1", 1), false);
  assert.equal(m.captureAfterBuildRequest(sameTimeCap, reqV1, "ma_1", 1), false);
  assert.equal(m.captureAfterBuildRequest(selfCap, reqV1, "ma_1", 1), false);
  assert.equal(m.captureAfterBuildRequest(undefined, reqV1, "ma_1", 1), false);
  assert.equal(m.captureAfterBuildRequest(afterCap, reqV1, null, 1), false);
  // valid: picture strictly after build request for current artifact and version
  assert.equal(m.captureAfterBuildRequest(afterCap, reqV1, "ma_1", 1), true);
});

test("pending build requests are only recorded when matching text is sent to the drafted target", () => {
  const m = L;
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  m.resetPendingBuildRequestsForTest();

  const text = m.buildRequestText({ screenName: "Usage", screenId: "usage", version: 2, artifactId: "ma_usage" });
  const match = text.split("\n")[0];
  m.stagePendingBuildRequest({ project: "vibesquad", artifactId: "ma_usage", version: 2, targetId: "rn-lead", match });

  // Unsent draft does not record anything
  assert.deepEqual(m.loadBuildRequests("vibesquad", store), {});

  // Unrelated message or wrong target does not record it
  assert.deepEqual(m.commitPendingBuildRequests("rn-lead", "hello there", store, "2026-12-26T10:00:00.000Z"), []);
  assert.deepEqual(m.commitPendingBuildRequests("rn-other", text, store, "2026-12-26T10:00:00.000Z"), []);
  assert.deepEqual(m.loadBuildRequests("vibesquad", store), {});

  // Matching send (with minor owner edit appended) records it once
  const sent = `${text}\nUse slightly bigger buttons.`;
  assert.deepEqual(
    m.commitPendingBuildRequests("rn-lead", sent, store, "2026-12-26T10:01:00.000Z"),
    [{ project: "vibesquad", artifactId: "ma_usage", version: 2, saved: true }],
  );
  assert.deepEqual(m.loadBuildRequests("vibesquad", store), {
    ma_usage: { version: 2, at: "2026-12-26T10:01:00.000Z" },
  });

  // Subsequent send does not re-record
  assert.deepEqual(m.commitPendingBuildRequests("rn-lead", text, store, "2026-12-26T10:02:00.000Z"), []);
  assert.deepEqual(m.loadBuildRequests("vibesquad", store), {
    ma_usage: { version: 2, at: "2026-12-26T10:01:00.000Z" },
  });
  m.resetPendingBuildRequestsForTest();
});
