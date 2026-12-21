import assert from "node:assert/strict";
import test from "node:test";
import { hasRecordedSpend } from "../src/shellV2Logic.ts";
import { attentionBadges } from "../src/shellV2AttentionCounts.ts";

const card = (workId, fields = {}) => ({ workId, project: "Studio", lane: "desk", state: "active", ...fields });

test("scheduler work with no recorded spend is no data, not $0 / 0 tok", () => {
  assert.equal(hasRecordedSpend({ projects: {}, work: [card("a")] }, "studio"), false);
  assert.equal(hasRecordedSpend({ projects: {}, work: [card("a", { spend: {} })] }, "studio"), false);
  assert.equal(hasRecordedSpend({ projects: {}, work: [card("a", { spend: { usd: -1 } })] }, "studio"), false);
  assert.equal(hasRecordedSpend(null, "studio"), false);
});

test("reported zero and other-project spend are scoped correctly", () => {
  const status = { projects: {}, work: [card("a", { spend: { usd: 0 } }), card("b", { project: "Other" })] };
  assert.equal(hasRecordedSpend(status, "studio"), true);
  assert.equal(hasRecordedSpend(status, "other"), false);
});

test("Decide is one portfolio number and Direction queue is its project subset, so surfaces cannot disagree", () => {
  const snapshot = { total: 22, counts: new Map([["vibesquad", 8], ["site", 14]]) };
  const badges = attentionBadges(snapshot, "vibesquad");
  assert.deepEqual(badges, { decide: 22, direction: 8 });
  assert.equal(attentionBadges(snapshot, null).decide, badges.decide);
  assert.equal(attentionBadges(snapshot, "missing").direction, 0);
  assert.ok(badges.direction <= badges.decide);
  assert.equal(attentionBadges(null, "vibesquad"), null);
});

