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
