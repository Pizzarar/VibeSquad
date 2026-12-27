import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { shouldConfirmSlide, slideProgress } from "../src/phoneActionConfirmationLogic.ts";

const read = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
const source = read("PhoneActionConfirmation.tsx");

test("slide progress clamps and confirmation requires an 85% drag", () => {
  assert.equal(slideProgress(-20, 100), 0);
  assert.equal(slideProgress(120, 100), 1);
  assert.equal(slideProgress(100, 0), 0);
  assert.equal(shouldConfirmSlide(slideProgress(84, 100), true, false), false);
  assert.equal(shouldConfirmSlide(slideProgress(85, 100), true, false), true);
});

test("cancel, lost capture, and disabled gestures cannot confirm", () => {
  assert.equal(shouldConfirmSlide(1, false, false), false);
  assert.equal(shouldConfirmSlide(1, true, true), false);
  assert.match(source, /onPointerCancel=\{finish\} onLostPointerCapture=\{finish\}/);
  assert.match(source, /event.type === "pointerup"/);
  assert.match(source, /onSlideActiveChange\?: \(active: boolean\) => void/);
  assert.match(source, /if \(disabled && drag\.current\)/);
});

test("phone Decide supplies a separate native keyboard confirmation after review", () => {
  assert.match(read("PhoneCockpit.tsx"), /<PhoneOwnerActions slideConfirm=\{vibe === "boring"\}/);
  const desk = read("BoringDecisionDesk.tsx");
  assert.match(desk, /const phoneConfirm = slideConfirm && confirm && ready/);
  assert.match(desk, /onConfirm=\{\(\) => submit\("run"\)\}/);
  assert.match(source, /<button type="button"[^>]*disabled=\{disabled\} onClick=\{onConfirm\}>\{label\}<\/button>/);
  assert.match(source, /<section[^>]*aria-labelledby=\{heading\}/);
});

test("phone confirmation styles are scoped to Normal mode and track the pointer without animation", () => {
  const css = read("boring.css").split("/* Phone Decide confirmation")[1];
  for (const selector of css.matchAll(/^([^\n]+)\s*\{/gm)) {
    assert.match(selector[1], /^html\[data-vibe="boring"\] \.phone-action-/);
  }
  assert.match(css, /min-height: 44px/);
  assert.match(css, /touch-action: none/);
  assert.doesNotMatch(css, /@media|transition:|animation:/);
});
