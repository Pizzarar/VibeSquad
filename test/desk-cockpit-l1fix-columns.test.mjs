import assert from "node:assert/strict";
import test from "node:test";
import { CHAT_FRACTION, CHAT_MIN, resolveColumns } from "../src/shellV2Columns.ts";

// No Promise track column since 12-22 (idea-3140): rail · center · splitter · chat.
const centerOf = (grid, l) => grid - (66 + 12 + 12 + 3 * 6) - l.chat;

test("M3: chat is never wider than the center column, at any saved width or window size", () => {
  for (const grid of [1100, 1440, 1920, 2560, 3840]) {
    for (const chat of [null, 300, 5000, 1e100, Infinity]) {
      const l = resolveColumns(grid, { chat });
      assert.ok(l.chat <= Math.max(CHAT_MIN, centerOf(grid, l)), `${grid} ${chat}: chat ${l.chat} center ${centerOf(grid, l)}`);
      assert.ok(l.chat >= CHAT_MIN && l.chat <= l.chatMax && l.chat >= l.chatMin, "aria range holds the rendered value");
    }
  }
  assert.ok(resolveColumns(2560, { chat: 1764 }).chatMax < 1764, "End cannot reach 1764 at 2560");
});

test("M3: saved widths that are huge, NaN, negative or zero clamp or fall back to the default", () => {
  const def = resolveColumns(1440, { chat: null });
  for (const bad of [NaN, -40, 0, -Infinity, "wide", undefined]) {
    const l = resolveColumns(1440, { chat: bad });
    assert.equal(l.chat, def.chat, `chat ${bad}`);
  }
  const huge = resolveColumns(1440, { chat: 1e100 });
  assert.ok(Number.isFinite(huge.chat) && huge.chat >= CHAT_MIN && huge.chat <= huge.chatMax, "huge chat 1 px rail is gone");
  assert.ok(huge.chat + 360 <= 1440);
});

test("default chat is a quarter of the cockpit (owner 12-22: about 1/4 to 1/5), floored at CHAT_MIN", () => {
  assert.equal(CHAT_FRACTION, 0.25);
  for (const grid of [1440, 1920, 2560, 3840]) assert.equal(resolveColumns(grid, { chat: null }).chat, Math.max(CHAT_MIN, Math.round(grid * 0.25)), `${grid}`);
  assert.equal(resolveColumns(1000, { chat: null }).chat, CHAT_MIN);
});

test("an old prefs object that still carries a track width resolves the same as one without it (no gap)", () => {
  for (const grid of [1440, 1920]) {
    assert.deepEqual(resolveColumns(grid, { track: 304, chat: null }), resolveColumns(grid, { chat: null }));
    assert.deepEqual(resolveColumns(grid, { track: 304, chat: 400 }), resolveColumns(grid, { chat: 400 }));
  }
});
