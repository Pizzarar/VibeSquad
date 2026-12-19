import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { validateWireframeSpec } from "../src/wireframeSpec.ts";

const ok = () => ({ version: 1, screen: "demo", sourceFiles: ["src/a.tsx"], root: { id: "root", kind: "column", children: [{ id: "a", kind: "text" }] } });
const errs = (s) => validateWireframeSpec(s).errors.join("\n");

test("accepts a minimal spec, object or JSON string", () => {
  assert.deepEqual(validateWireframeSpec(ok()), { ok: true, errors: [] });
  assert.equal(validateWireframeSpec(JSON.stringify(ok())).ok, true);
});

test("rejects bad JSON, non-objects, wrong version, missing root", () => {
  assert.match(errs("{nope"), /invalid JSON/);
  assert.equal(validateWireframeSpec(null).ok, false);
  assert.equal(validateWireframeSpec([]).ok, false);
  const s = ok(); s.version = 2; delete s.root; s.sourceFiles = [];
  const e = errs(s);
  assert.match(e, /version/); assert.match(e, /root: missing/); assert.match(e, /sourceFiles/);
});

test("duplicate ids, non-kebab ids and unknown kinds are named", () => {
  const s = ok(); s.root.children.push({ id: "a", kind: "blob" }, { id: "Bad_Id", kind: "row" });
  const e = errs(s);
  assert.match(e, /duplicate id "a"/); assert.match(e, /unknown kind "blob"/); assert.match(e, /kebab-case/);
});

test("size shape: negative, bad dim, min>max, unknown field", () => {
  const s = ok(); s.root.size = { w: -1, h: "wide", minW: 50, maxW: 10, z: 1 };
  const e = errs(s);
  assert.match(e, /root\.size\.w/); assert.match(e, /root\.size\.h/); assert.match(e, /minW exceeds maxW/); assert.match(e, /unknown size field "z"/);
  const good = ok(); good.root.size = { w: "fill", h: { css: "min(20rem, 50vh)" }, minH: 32 };
  assert.equal(validateWireframeSpec(good).ok, true);
});

test("tokens must be CSS variables; raw colors need the flag", () => {
  const s = ok(); s.root.tokens = ["--border", "red", "#fff"];
  const e = errs(s);
  assert.match(e, /"red" is not a CSS variable/); assert.match(e, /raw color "#fff"/);
  s.root.tokens = ["--border", "#fff"]; s.root.rawColors = true;
  assert.equal(validateWireframeSpec(s).ok, true);
});

test("anchor, leaf children, cycles and nesting depth", () => {
  const s = ok(); s.root.anchor = { mode: "pin" }; s.root.children[0].children = [{ id: "x", kind: "row" }];
  assert.match(errs(s), /anchor\.mode/); assert.match(errs(s), /text block cannot have children/);
  const c = ok(); c.root.children.push(c.root);
  assert.match(errs(c), /cycle/);
  let deep = { id: "d0", kind: "row" }; const top = deep;
  for (let i = 1; i < 70; i++) { const n = { id: `d${i}`, kind: "row" }; deep.children = [n]; deep = n; }
  assert.match(errs({ ...ok(), root: top }), /deeper than 64/);
});

test("state patches must name a declared state; patch ids stay unique", () => {
  const s = ok(); s.states = { empty: "no work" };
  s.root.children[0].states = { empty: { hidden: true }, bogus: { hidden: true } };
  assert.match(errs(s), /"bogus" is not declared/);
  const t = ok(); t.states = { empty: "x" };
  t.root.children[0].states = { empty: { children: [{ id: "a", kind: "text" }] } };
  assert.match(errs(t), /duplicate id "a"/);
});

test("every committed spec under docs/lanes/drawing-board/specs validates", () => {
  const dir = new URL("../docs/lanes/drawing-board/specs/", import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith(".json"));
  assert.ok(files.length > 0, "no specs found");
  for (const f of files) {
    const r = validateWireframeSpec(readFileSync(new URL(f, dir), "utf8"));
    assert.deepEqual(r.errors, [], f);
  }
});

test("layout fields are type-checked on blocks and state patches", () => {
  const s = ok(); s.root.layout = { gap: "8px", padding: "wide" };
  assert.match(errs(s), /root\.layout\.gap/); assert.match(errs(s), /root\.layout\.padding/);
  const t = ok(); t.states = { empty: "x" };
  t.root.children[0].states = { empty: { hidden: "yes", layout: 3, text: 5 } };
  const e = errs(t);
  assert.match(e, /hidden: must be a boolean/); assert.match(e, /layout: layout must be an object/); assert.match(e, /text: must be a string/);
  const good = ok(); good.root.hidden = true; good.root.layout = { gap: 8, padding: [0, 80, 0, 0], align: "center" };
  assert.equal(validateWireframeSpec(good).ok, true);
  good.root.hidden = "no";
  assert.match(errs(good), /root\.hidden/);
});

test("spec numbers match the live CSS text (fidelity spot-check)", () => {
  const css = readFileSync(new URL("../src/boringShellV2.css", import.meta.url), "utf8");
  const spec = JSON.parse(readFileSync(new URL("../docs/lanes/drawing-board/specs/shell-v2-promise-track.json", import.meta.url), "utf8"));
  const find = (b, id) => { if (b.id === id) return b; for (const c of b.children ?? []) { const r = find(c, id); if (r) return r; } };
  const rule = (sel) => { const i = css.indexOf(sel + " {"); assert.ok(i >= 0, sel); return css.slice(i, css.indexOf("}", i)); };
  const row = rule(".shell-v2-track-row"), seg = rule(".shell-v2-frame .shell-v2-segment"), track = rule(".shell-v2-track");
  // the live U1 band is kept (hidden) under u1-live-track; the mock pane is the new root
  const u1 = find(spec.root, "u1-live-track");
  const r = find(u1, "track-row"), sg = find(u1, "segment"), fold = find(u1, "segment-fold");
  assert.match(row, /gap: 8px/); assert.equal(r.layout.gap, 8);
  assert.match(row, /min-height: 32px/); assert.equal(r.size.minH, 32);
  assert.match(row, /padding-inline-end: 80px/); assert.deepEqual(r.layout.padding, [0, 80, 0, 0]);
  assert.match(seg, /min-width: 10px/); assert.equal(sg.size.minW, 10);
  assert.match(seg, /height: 24px/); assert.equal(sg.size.h, 24);
  assert.match(seg, /padding: 5px 0/); assert.deepEqual(sg.layout.padding, [5, 0]);
  assert.match(track, /padding: 0 12px 4px/); assert.deepEqual(u1.layout.padding, [0, 12, 4, 12]);
  // fold chip: the segment rule wins the cascade, so it has the segment box
  assert.deepEqual(fold.layout.padding, [5, 0]); assert.equal(fold.size.h, 24); assert.equal(fold.attrs.class, "shell-v2-segment shell-v2-segment-fold");
  assert.match(fold.notes, /border-radius 3px/);
});

test("attrs must be an object of string values", () => {
  const s = ok(); s.root.children[0].attrs = { "data-x": "1" };
  assert.equal(validateWireframeSpec(s).ok, true);
  s.root.children[0].attrs = { "data-x": 1 };
  assert.match(errs(s), /attrs\.data-x: must be a string/);
  s.root.children[0].attrs = "nope";
  assert.match(errs(s), /attrs: must be an object/);
  s.root.children[0].attrs = ["x"];
  assert.match(errs(s), /attrs: must be an object/);
});
