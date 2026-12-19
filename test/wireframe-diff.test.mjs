import assert from "node:assert/strict";
import { test } from "node:test";
import { builtLayoutFor, builtLayoutFromSpec, clearBuiltSpecs, diffLayouts, diffToast, registerBuiltSpec } from "../src/wireframeDiff.ts";

const B = (id, title, kind, x, y, w, h) => ({ id, title, kind, x, y, w, h });
const built = (boxes) => ({ cols: 24, rows: 16, boxes });

test("identical layouts: no mismatches", () => {
  const m = [B("b1", "Chat", "chat", 0, 0, 12, 8)];
  assert.deepEqual(diffLayouts(m, built([B("x", "chat", "chat", 0, 0, 12, 8)])), []);
});
test("resized, moved, kind, missing and extra each get a plain note", () => {
  const mine = [B("b1", "Chat", "chat", 0, 0, 12, 8), B("b2", "Nav", "nav", 12, 0, 6, 8), B("b3", "Form", "form", 0, 8, 6, 4), B("b4", "Gone", "list", 0, 12, 4, 4)];
  const r = diffLayouts(mine, built([B("c1", "Chat", "chat", 0, 0, 12, 10), B("c2", "Nav", "nav", 14, 1, 6, 8), B("c3", "Form", "list", 0, 8, 6, 4), B("c9", "Extra", "list", 0, 0, 1, 1)]));
  const by = Object.fromEntries(r.map((x) => [x.boxId, x.note]));
  assert.equal(by.b1, "Chat is 2 rows taller in the build");
  assert.equal(by.b2, "Nav sits 2 columns right and 1 row down in the build");
  assert.equal(by.b3, "Build shows a list, not a form");
  assert.equal(by.b4, "Not in the build yet");
  assert.equal(by["built:c9"], "Extra is in the build but not in your boxes");
  assert.equal(r.length, 5);
});
test("multiple differences on one box add a +N more suffix; a built box pairs only once", () => {
  const r = diffLayouts([B("a", "Chat", "chat", 0, 0, 4, 4), B("b", "Chat", "chat", 4, 0, 4, 4)], built([B("c", "Chat", "chat", 0, 0, 6, 5)]));
  assert.equal(r[0].note, "Chat is 2 columns wider in the build (+1 more)");
  assert.equal(r[1].note, "Not in the build yet");
});
test("toast wording, singular and unknown", () => {
  assert.equal(diffToast("Settings", [{ boxId: "a", note: "" }]), "Laid your boxes over the built Settings page: 1 mismatch.");
  assert.equal(diffToast("Settings", []), "Laid your boxes over the built Settings page: 0 mismatches.");
  assert.match(diffToast("Settings", null), /^No built layout is known for Settings yet/);
});
const spec = (root, viewport = { width: 240, height: 160 }) => ({ version: 1, screen: "s", sourceFiles: [], viewport, root });
test("spec provider: column of fixed + fill children maps onto cells", () => {
  const l = builtLayoutFromSpec(spec({ id: "r", kind: "column", children: [
    { id: "top-bar", kind: "row", size: { w: "fill", h: 20 } },
    { id: "body", kind: "column", size: { w: 120, h: "fill" } },
  ] }), 24, 16);
  assert.deepEqual(l.boxes, [B("top-bar", "top bar", "tabs", 0, 0, 24, 2), B("body", "body", "list", 0, 2, 12, 14)]);
});
test("spec provider: row root lays left to right", () => {
  const l = builtLayoutFromSpec(spec({ id: "r", kind: "row", children: [{ id: "a", kind: "text", size: { w: 60, h: "fill" } }, { id: "b", kind: "text", size: { w: "fill", h: "fill" } }] }), 24, 16);
  assert.deepEqual(l.boxes.map((b) => [b.x, b.w]), [[0, 6], [6, 18]]);
});
test("spec provider: null when geometry cannot be known (never faked)", () => {
  const kid = (size, extra) => spec({ id: "r", kind: "column", children: [{ id: "a", kind: "text", size, ...extra }] });
  assert.equal(builtLayoutFromSpec(kid({ w: "fill", h: "hug" }), 24, 16), null);
  assert.equal(builtLayoutFromSpec(kid({ w: { css: "10rem" }, h: 10 }), 24, 16), null);
  assert.equal(builtLayoutFromSpec(kid({ w: "fill", h: 10 }, { anchor: { mode: "edge", edge: "top" } }), 24, 16), null);
  assert.equal(builtLayoutFromSpec(spec({ id: "r", kind: "column", children: [{ id: "a", kind: "text", size: { w: "fill", h: 10 } }] }, { width: 304 }), 24, 16), null);
  assert.equal(builtLayoutFromSpec(spec({ id: "r", kind: "column" }), 24, 16), null);
  assert.equal(builtLayoutFromSpec(spec({ id: "r", kind: "column", children: [{ id: "a", kind: "text", hidden: true }] }), 24, 16), null);
});
test("spec provider clamps oversize children into the grid", () => {
  const l = builtLayoutFromSpec(spec({ id: "r", kind: "column", children: [{ id: "a", kind: "text", size: { w: 9999, h: 9999 } }] }), 24, 16);
  assert.deepEqual(l.boxes[0], B("a", "a", "rough", 0, 0, 24, 16));
});
test("builtLayoutFor: unregistered screen is null; registered via screen or box screenId", () => {
  clearBuiltSpecs();
  assert.equal(builtLayoutFor("settings", [], 24, 16), null);
  registerBuiltSpec("promise-track", spec({ id: "r", kind: "column", children: [{ id: "a", kind: "text", size: { w: "fill", h: "fill" } }] }));
  assert.equal(builtLayoutFor("settings", [{}], 24, 16), null);
  assert.equal(builtLayoutFor("promise-track", [], 24, 16).boxes.length, 1);
  assert.equal(builtLayoutFor("settings", [{ screenId: "promise-track" }], 24, 16).boxes.length, 1);
  clearBuiltSpecs();
});
