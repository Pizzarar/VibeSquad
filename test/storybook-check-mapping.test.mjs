import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CHECK_IDS } from "../server/registry/schema.mjs";
import { CHECK_SIGNALS } from "../server/registry/audit.mjs";
import * as L from "../src/storybookLogic.ts";
import { codeBreakReason } from "../src/storybookBreakFixLogic.ts";

describe("storybook check mapping (#20-#22, exhaustiveness, unknown fallback, currency)", () => {
  test("every id in CHECK_IDS has a category, a plain name, and an audit signal", () => {
    assert.ok(CHECK_IDS.length >= 22);
    for (const id of CHECK_IDS) {
      const cat = L.findingCategory(id);
      assert.ok(cat !== null && L.SB_CATEGORIES.includes(cat), `findingCategory(${id}) missing or invalid: ${String(cat)}`);
      assert.equal(typeof L.CHECK_NAME[id], "string", `CHECK_NAME[${id}] missing`);
      assert.ok(L.CHECK_NAME[id].trim().length > 0, `CHECK_NAME[${id}] is empty`);
      assert.equal(L.checkLabel(id), L.CHECK_NAME[id], `checkLabel(${id}) mismatch`);
      assert.ok(Object.hasOwn(CHECK_SIGNALS, id), `CHECK_SIGNALS[${id}] missing`);
    }
  });

  test("#20, #21, and #22 map to expected categories, plain names, and scopes", () => {
    assert.equal(L.findingCategory("#20"), "inconsistent");
    assert.equal(L.findingCategory("#21"), "inconsistent");
    assert.equal(L.findingCategory("#22"), "missing");

    assert.equal(L.CHECK_NAME["#20"], "the same request from two characters");
    assert.equal(L.CHECK_NAME["#21"], "questlines that start or run the same way");
    assert.equal(L.CHECK_NAME["#22"], "places or skills no quest uses");

    const items = L.buildListItems({
      entities: [],
      findings: [
        { check: "#20", severity: "warn", entityRef: { kind: "item", id: "bandage" }, msg: "dup ask", source: null },
        { check: "#21", severity: "warn", entityRef: null, msg: "same opener", source: null },
        { check: "#22", severity: "info", entityRef: { kind: "location", id: "old_mill" }, msg: "no quest", source: null },
      ],
    });
    assert.equal(items.length, 3);
    assert.deepEqual(items.map((it) => it.category), ["inconsistent", "inconsistent", "missing"]);
    assert.deepEqual(L.scopeItems(items, "other").map((it) => it.check), ["#20", "#21"]);
    assert.deepEqual(L.scopeItems(items, "coverage").map((it) => it.check), ["#22"]);
    assert.equal(L.problemCount(items), 0);
  });

  test("unknown check ids still appear as inconsistent with their id as label, while dev TODOs stay distinct", () => {
    assert.equal(L.findingCategory("#99"), null);
    assert.equal(L.checkLabel("#99"), "#99");
    assert.equal(L.checkLabel("#999"), "#999");

    const items = L.buildListItems({
      entities: [],
      findings: [
        { check: "#99", severity: "warn", entityRef: null, msg: "future check finding", source: null },
        { check: "#8", severity: "info", entityRef: null, msg: "STORY-TODO in code", source: null },
      ],
    });
    assert.equal(items.length, 2);

    const unknown = items[0];
    assert.equal(unknown.check, "#99");
    assert.equal(unknown.category, "inconsistent");
    assert.equal(unknown.dev, undefined);
    assert.equal(L.isOtherCheck(unknown), true);
    assert.equal(L.isDevTodo(unknown), false);

    const devTodo = items[1];
    assert.equal(devTodo.check, "#8");
    assert.equal(devTodo.category, "missing");
    assert.equal(devTodo.dev, true);
    assert.equal(L.isDevTodo(devTodo), true);
    assert.equal(L.isCoverage(devTodo), false);
  });

  test("currency kind uses proper plural label", () => {
    assert.equal(L.kindLabel("currency"), "Currencies");
    const counts = L.kindCounts([
      { id: "rub", kind: "currency", display: "Rub", aliases: [], source: { path: "a", line: 1 }, links: [], production: null, data: {} },
    ]);
    assert.deepEqual(counts, [{ kind: "currency", label: "Currencies", n: 1 }]);
  });

  test("Home Cohesion signal card accounts for #20 and #21 instead of lumping them into other", () => {
    const items = L.buildListItems({
      entities: [],
      findings: [
        { check: "#20", severity: "warn", entityRef: null, msg: "dup", source: null },
        { check: "#21", severity: "warn", entityRef: null, msg: "shape", source: null },
      ],
    });
    const card = L.signalCard("cohesion", items, { coverage: 0, integrity: 0, cohesion: 2, signoff: 0 });
    assert.equal(card.n, 0);
    assert.equal(card.rest, 2);
    assert.equal(card.note, "+2 more: 1 duplicate asks, 1 questline shapes");
  });

  test("codeBreakReason gives plain explanations for #20-#22", () => {
    for (const id of ["#20", "#21", "#22"]) {
      const reason = codeBreakReason(id, null);
      assert.ok(reason.length > 0);
      assert.notEqual(reason, "This issue needs a code or multi-file change that cannot be fixed with this inline picker.");
    }
  });
});
