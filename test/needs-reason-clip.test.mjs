import { test } from "node:test";
import assert from "node:assert/strict";
import { isReasonClipped, showReasonToggle } from "../src/reasonClip.ts";

test("clip detection: only a real overflow counts", () => {
  assert.equal(isReasonClipped(40, 40), false);
  assert.equal(isReasonClipped(41, 40), false, "1px rounding slack");
  assert.equal(isReasonClipped(60, 40), true);
  assert.equal(isReasonClipped(60, 0), false, "hidden/unmeasured element");
});
test("toggle shows when clipped, or while expanded so it can collapse", () => {
  assert.equal(showReasonToggle(false, false), false);
  assert.equal(showReasonToggle(true, false), true);
  assert.equal(showReasonToggle(false, true), true);
  assert.equal(showReasonToggle(true, true), true);
});
