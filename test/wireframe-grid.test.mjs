import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateWireframeGrid, GRID_KINDS, GRID_STEER } from "../src/wireframeGrid.ts";

const load = (n) => JSON.parse(readFileSync(new URL(`./fixtures/wireframe-grid/${n}.json`, import.meta.url), "utf8"));
const errs = (g) => validateWireframeGrid(g).errors.join("\n");
const bad = (mut, re) => { const g = load("settings"); mut(g); const r = validateWireframeGrid(g); assert.equal(r.ok, false); assert.match(r.errors.join("\n"), re); };

test("mock vocabulary: 12 kinds, 8 steer tags", () => {
  assert.equal(GRID_KINDS.length, 12); assert.equal(GRID_STEER.length, 8);
});

test("Settings, Cockpit and Phone fixtures validate", () => {
  for (const [n, dims, count] of [["settings", [24, 16], 7], ["cockpit", [24, 16], 6], ["phone", [12, 20], 5]]) {
    const g = load(n);
    assert.deepEqual(validateWireframeGrid(g), { ok: true, errors: [] }, n);
    assert.deepEqual(g.grid, dims); assert.equal(g.boxes.length, count);
    assert.deepEqual(Object.keys(g.boxes[0]), ["title", "kind", "x", "y", "w", "h", "intent", "steer"]);
  }
  assert.equal(load("phone").screen, "Phone · 4 tabs");
});

test("accepts JSON string and optional screenId; rejects bad JSON and non-objects", () => {
  const g = load("settings"); g.boxes[0].screenId = "shell-v2-promise-track";
  assert.equal(validateWireframeGrid(JSON.stringify(g)).ok, true);
  assert.match(errs("{nope"), /invalid JSON/);
  assert.equal(validateWireframeGrid(null).ok, false);
  assert.equal(validateWireframeGrid([]).ok, false);
});

test("bounds, size and integer failures name the box", () => {
  bad(g => { g.boxes[2].x = 20; }, /boxes\[2\]: x\+w \(30\) exceeds 24 columns/);
  bad(g => { g.boxes[0].h = 17; }, /boxes\[0\]: y\+h \(17\) exceeds 16 rows/);
  bad(g => { g.boxes[1].w = 0; }, /boxes\[1\]\.w: must be positive/);
  bad(g => { g.boxes[1].h = -2; }, /boxes\[1\]\.h: must be positive/);
  bad(g => { g.boxes[1].x = -1; }, /boxes\[1\]\.x: must not be negative/);
  bad(g => { g.boxes[1].y = 1.5; }, /boxes\[1\]\.y: must be an integer/);
  bad(g => { g.boxes[1].w = "4"; }, /boxes\[1\]\.w: must be an integer/);
});

test("phone grid bounds use 12x20", () => {
  const g = load("phone"); g.boxes[0].w = 13;
  assert.match(errs(g), /exceeds 12 columns/);
});

test("unknown kind, steer, duplicate steer, and unknown fields fail", () => {
  bad(g => { g.boxes[0].kind = "blob"; }, /kind: unknown kind "blob"/);
  bad(g => { g.boxes[0].steer = ["Hero focus", "Loud"]; }, /unknown tag "Loud"/);
  bad(g => { g.boxes[0].steer = ["Dense", "Dense"]; }, /duplicate tag "Dense"/);
  bad(g => { g.boxes[0].steer = "Dense"; }, /steer: must be an array/);
  bad(g => { g.boxes[0].id = "b1"; }, /unknown field "id"/);
  bad(g => { g.extra = 1; }, /unknown field "extra"/);
  bad(g => { g.boxes[0].screenId = "Bad_Id"; }, /screenId: must be a kebab-case/);
  bad(g => { g.boxes[0].title = ""; }, /title: must be a non-empty/);
  bad(g => { delete g.boxes[0].intent; }, /intent: must be a string/);
});

test("grid dims and boxes shape", () => {
  bad(g => { g.grid = [24]; }, /grid: must be \[cols, rows\]/);
  bad(g => { g.grid = [24.5, 16]; }, /grid: must be \[cols, rows\]/);
  bad(g => { g.grid = [100, 100]; }, /not a known size/);
  bad(g => { g.grid = [0, 0]; }, /not a known size/);
  bad(g => { g.boxes = []; }, /boxes: must not be empty/);
  bad(g => { g.boxes = {}; }, /boxes: must be an array/);
  bad(g => { g.boxes = [3]; }, /boxes\[0\]: must be an object/);
  bad(g => { g.screen = ""; }, /screen: must be a non-empty/);
});

test("overlapping boxes are allowed (the mock flags, not forbids)", () => {
  const g = load("settings"); g.boxes[1].y = 0; g.boxes[1].x = 0;
  assert.equal(validateWireframeGrid(g).ok, true);
});
