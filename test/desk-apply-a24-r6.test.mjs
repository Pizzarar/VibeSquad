import assert from "node:assert/strict";
import test from "node:test";
import { revisionDiff } from "../src/proposalApplyLogic.ts";

const promise = { kind: "deliver", direction: "Rename \"report.csv\" only", spendingLimit: { maxUnits: 1 } };
const prop = (over = {}) => ({ id: "prop-r6", title: "T", summary: "S", status: "open", revision: 2, promise, ...over });
const dir = (d, revision = 2) => prop({ revision, promise: { ...promise, direction: d } });

test("M1: whitespace-heavy comparisons diff in linear time", () => {
  const field = (end) => `${end}${" ".repeat(3998)}${end}`;
  const mk = (e, r) => prop({ revision: r, comparisons: Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, label: "L", proposed: field(e), today: field(e) })) });
  const t0 = performance.now();
  const d = revisionDiff(mk("a", 2), mk("b", 3));
  assert.ok(performance.now() - t0 < 500, `took ${performance.now() - t0}ms`);
  assert.equal(d[0].hunks.length, 100);
});

test("m2: variation selectors and default-ignorable characters are labelled everywhere", () => {
  const d = revisionDiff(dir("Rename \"report.csv\" only"), dir("Rename \"report️.csv\" only", 3));
  const c = d.find((x) => x.field === "direction");
  assert.ok(c.hunks.some((h) => h.after.includes("⟦U+FE0F⟧")));
  assert.ok(c.fullAfter.includes("⟦U+FE0F⟧"));
  assert.equal(c.complete, false);
  for (const ch of ["­", "⁠", "︀", "ㅤ"]) {
    const e = revisionDiff(dir("a.csv"), dir(`a${ch}.csv`, 3)).find((x) => x.field === "direction");
    assert.match(e.fullAfter, /⟦U\+[0-9A-F]{4}⟧/, `U+${ch.codePointAt(0).toString(16)}`);
  }
});

test("m2: literal annotation text differs from the real character", () => {
  const c = revisionDiff(dir("file⟦U+200B⟧.csv"), dir("file​.csv", 3)).find((x) => x.field === "direction");
  assert.notEqual(c.fullBefore, c.fullAfter);
  assert.notEqual(c.hunks.map((h) => h.before).join("|"), c.hunks.map((h) => h.after).join("|"));
  assert.equal(c.complete, false);
});

test("m3: adding an empty optional field shows a presence change", () => {
  const a = prop({ comparisons: [{ id: "cmp-1", label: "L" }] });
  const b = prop({ revision: 3, comparisons: [{ id: "cmp-1", label: "L", impact: "" }] });
  const c = revisionDiff(a, b).find((x) => x.field === "comparisons");
  assert.equal(c.hunks.length, 1);
  assert.equal(c.hunks[0].label, "cmp-1 impact (field)");
  assert.equal(c.hunks[0].before, "absent");
  assert.equal(c.hunks[0].after, "present");
});
